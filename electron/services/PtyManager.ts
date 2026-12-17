import { EventEmitter } from "events";
import type { IPty } from "node-pty";
import type { AgentEvent } from "./AgentStateMachine.js";
import type { AgentStateChangeTrigger } from "../schemas/agent.js";
import type { PtyPool } from "./PtyPool.js";
import type { ProcessTreeCache } from "./ProcessTreeCache.js";
import type { LineageKillSource } from "./pty/ProcessTreeKiller.js";
import type { DetectionResult } from "./ProcessDetector.js";
import type { ImagePathProbe } from "./pty/ImagePathProbe.js";
import type { AnalysisWorkerPool } from "./pty/analysis/AnalysisWorkerPool.js";
import type { PanelTitleMode } from "../../shared/types/panel.js";
import type { PtyHostDriveLease } from "../../shared/types/pty-host.js";
import type { TerminalSubmissionRecord } from "../../shared/types/terminalSubmission.js";
import type { CodexLimitAnswer, CodexLimitQuery } from "../../shared/types/codexLimitReset.js";
import type {
  CodexLimitContinueResult,
  CodexLimitContinueSkipReason,
  CodexLimitStopRef,
} from "../../shared/types/codexLimitContinuation.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("pty-host:PtyManager");
const logDebug = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.debug(msg, ctx) : logger.debug(msg);
const logInfo = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.info(msg, ctx) : logger.info(msg);
const logWarn = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.warn(msg, ctx) : logger.warn(msg);
const logError = (msg: string, error?: unknown, ctx?: Record<string, unknown>) =>
  ctx ? logger.error(msg, error, ctx) : logger.error(msg, error);

import {
  TerminalRegistry,
  AgentStateService,
  TerminalProcess,
  type PtySpawnOptions,
  type TerminalInfo,
  TerminalSnapshot,
  type PtyManagerEvents,
  MAX_PRESERVED_TERMINAL_SNAPSHOTS,
} from "./pty/index.js";
// From ./pty/types.js rather than the ./pty/index.js barrel above: the
// PtyManager unit tests mock that barrel wholesale, which would leave this
// undefined and fire the budget timer on the next tick.
import { GRACEFUL_KILL_TERMINAL_BUDGET_MS, type GracefulCaptureHost } from "./pty/types.js";
import { computeSpawnContext, acquirePtyProcess } from "./pty/terminalSpawn.js";
import { disposeTerminalSerializerService } from "./pty/TerminalSerializerService.js";
import {
  deleteSessionFile,
  flushPendingSessionWritesSync,
} from "./pty/terminalSessionPersistence.js";
import { ledgerFactsFromSpawnOptions } from "./pty/lifecycleLedger.js";
import { attributeClose } from "./pty/closeAttribution.js";
import { AgentTerminalLifecycleLedger } from "../../shared/utils/agentLifecycleLedger.js";
import { scheduledRunForRecord } from "../../shared/utils/scheduledRunProvenance.js";
import { launchChoiceForRecord } from "../../shared/utils/sessionLaunchChoice.js";
import { events } from "./events.js";
import { keepWindowsTreeKillHelperWarm } from "../utils/windowsTreeKill.js";
import {
  resolveCaptureBranch,
  trackAgentSessionCapture,
} from "./pty/agentSessionCaptureDelivery.js";
import type {
  EndTrashGraceStatus,
  FirstPromptCandidate,
  GracefulKillResult,
  TerminalResizeResult,
  TerminalSubmitGuard,
} from "../../shared/types/pty-host.js";
import {
  isUsableTerminalGeometry,
  isValidTerminalGeometry,
  type SerializeReadOptions,
  type SerializedTerminalSnapshot,
} from "../../shared/types/terminal.js";
import type { TerminalInputWriter } from "../../shared/types/terminalInputWriter.js";
import { SCROLLBACK_MIN } from "../../shared/config/scrollback.js";

import { shouldTrimAnalysisSession } from "../../shared/utils/workerGovernancePolicy.js";

/**
 * The grid a PTY boots at when its requested geometry is unusable — xterm's own
 * default, and the same pair the Main spawn handler falls back to. A pane that
 * boots here is re-sized by its first real fit; one that boots collapsed has no
 * such correction, because nothing later disagrees with it.
 */
const DEFAULT_SPAWN_COLS = 80;
const DEFAULT_SPAWN_ROWS = 24;

/**
 * PtyManager - Facade for terminal process management.
 *
 * @pattern Factory/Accessor Methods (Pattern C)
 *
 * Orchestrates the pty subsystem by delegating to specialized services:
 * - TerminalRegistry: Terminal instance management and project filtering
 * - AgentStateService: Agent state transitions and event emission
 * - TerminalProcess: Individual terminal session handling
 *
 * Why this pattern:
 * - Has explicit dispose() method to clean up terminals and listeners
 * - Shared singleton accessed dynamically via getPtyManager() from IPC handlers and services
 * - Lifecycle paired with disposePtyManager() for clean shutdown
 * - Factory function provides control over instantiation timing
 *
 * When to use Pattern C:
 * - Service manages resources that need explicit cleanup (terminals, listeners)
 * - Service is accessed from multiple places but disposal must be coordinated
 * - Factory function provides control over instantiation timing
 * - Dispose function enables clean shutdown without import-time side effects
 */
export class PtyManager extends EventEmitter {
  private registry: TerminalRegistry;
  private agentStateService: AgentStateService;
  private ptyPool: PtyPool | null = null;
  private processTreeCache: ProcessTreeCache | null = null;
  private lineageLedger: LineageKillSource | null = null;
  private imagePathProbe: ImagePathProbe | null = null;
  private gracefulCaptureHost: GracefulCaptureHost | null = null;
  private finalScreenKeeper: ((id: string) => boolean) | null = null;
  private analysisWorkerPool: AnalysisWorkerPool | null = null;
  private activeProjectId: string | null = null;
  private sabModeEnabled = false;
  // Resize requests that arrived before the terminal was registered.
  // Applied as initial dims at spawn so the PTY boots at the correct size
  // (no SIGWINCH-after-start), avoiding the race between the renderer's
  // ResizeObserver/MessagePort resize and the slower spawn IPC round-trip.
  // Each entry is stamped with the ledger generation current at buffering
  // time (null = id never launched here): a resize buffered against a killed
  // incarnation must not become the initial dims of its successor.
  private pendingResizes = new Map<
    string,
    { cols: number; rows: number; generation: number | null }
  >();
  // Drive leases a remote client is party to, by project (pushed by Main).
  private driveLeases = new Map<string, PtyHostDriveLease>();
  private inputObserved = false;
  // Processes a session-preserving project teardown is ending. Their exits are
  // tagged so the renderer keeps the pane in the layout it will be restored
  // into, rather than treating a signal kill's code 0 as the user's own `exit`
  // (#13841). Held per instance, not per id, so a same-id respawn starts clean.
  private sessionPreservingTeardowns = new WeakSet<TerminalProcess>();
  // Output the TerminalProcess constructor emits before `registry.add` — the
  // pooled-shell prelude and any chunks the data handoff buffered while the
  // shell sat in the pool. `emitData` routes by registry entry, so without this
  // those bytes were dropped and a shell blocked on a prompt stayed blank
  // (#12753). Flushed in order right after registration.
  // Last renderer-bound stream offset per terminal id, outliving the process
  // so a respawn at the same id continues the sequence (#12791). A restarted
  // host starts from a clock-derived base instead of zero, so its output also
  // lands past any fence the renderer still holds from the host before it —
  // the renderer only clears those once it has processed the recovery event,
  // and output on the fresh port can beat that. 2 KiB per millisecond of
  // uptime is headroom no terminal's lifetime average approaches, and keeps
  // offsets far inside Number.MAX_SAFE_INTEGER.
  //
  // An entry is dropped once the registry lets go of its id, so the map tracks
  // registered terminals rather than every id this host ever spawned. Its last
  // offset folds into `retiredStreamHighWater`, which an id with no entry
  // starts from, so a respawn still lands past any fence the renderer holds
  // from an earlier incarnation. Only retired terminals feed it — they ran one
  // after another, so it stays within the same uptime headroom as the origin.
  private streamOffsets = new Map<string, number>();
  private readonly streamOffsetOrigin = Date.now() * 2048;
  private retiredStreamHighWater = 0;
  private constructionOutput: {
    id: string;
    chunks: Array<{ data: string; streamEnd: number; encoded?: Uint8Array }>;
  } | null = null;
  // Host-local lifecycle ledger. Adopts the generation Main stamped on spawn
  // options so both processes key each incarnation identically; guards the
  // pendingResizes buffer across same-id respawns and provides the audit
  // trail for stale completions inside the host.
  private lifecycleLedger = new AgentTerminalLifecycleLedger({
    onAnomaly: (anomaly) => {
      if (process.env.NODE_ENV === "production") return;
      logWarn(
        `Lifecycle invariant rejected: ${anomaly.op} on ${anomaly.terminalId} ` +
          `(gen ${anomaly.generation ?? "?"} vs current ${anomaly.currentGeneration ?? "?"}): ${anomaly.reason}`
      );
    },
  });

  constructor() {
    super();
    this.registry = new TerminalRegistry(undefined, (id) => {
      // Main keeps a preserved entry's shard routing until it hears this.
      this.emit("terminal-removed", id);
      const streamEnd = this.streamOffsets.get(id);
      if (streamEnd === undefined) return;
      this.streamOffsets.delete(id);
      this.retireStreamOffset(streamEnd);
    });
    this.agentStateService = new AgentStateService();
  }

  setProcessTreeCache(cache: ProcessTreeCache): void {
    this.processTreeCache = cache;
  }

  setLineageLedger(ledger: LineageKillSource | null): void {
    this.lineageLedger = ledger;
  }

  setImagePathProbe(probe: ImagePathProbe): void {
    this.imagePathProbe = probe;
  }

  /**
   * Whether the pty-host skipped any copy of an exiting terminal's output for
   * its views (#18365). Such a terminal keeps its final screen as a preserved
   * one does: a view that missed output can only repaint it from the host.
   */
  setFinalScreenKeeper(keeper: ((id: string) => boolean) | null): void {
    this.finalScreenKeeper = keeper;
  }

  /**
   * The pty-host's pause-hold owner, which opens a terminal's graceful-shutdown
   * capture window (#12432). Without one, teardowns run under ordinary holds.
   */
  setGracefulCaptureHost(host: GracefulCaptureHost | null): void {
    this.gracefulCaptureHost = host;
  }

  /**
   * The output router granted the chunk covering (start, end] of `id`'s
   * renderer stream to `owner`, a view that answers its queries (#18367). Any
   * chunk never granted, or given back, is answered by the host's mirror.
   */
  grantReplies(id: string, start: number, end: number, owner: number): void {
    this.registry.get(id)?.grantReplies(start, end, owner);
  }

  /** The port the grant of (start, end] of terminal `id` went to refused the chunk. */
  withdrawReplies(id: string, start: number, end: number, owner: number): void {
    this.registry.get(id)?.withdrawReplies(start, end, owner);
  }

  /**
   * `owner` answers the queries in the granted ranges `confirmed` of terminal
   * `id`, except those in `returned`, which the host answers.
   */
  settleReplies(
    id: string,
    owner: number,
    confirmed: readonly number[],
    returned?: readonly number[]
  ): void {
    this.registry.get(id)?.settleReplies(owner, confirmed, returned);
  }

  /** `owner`'s connection is gone: what it was posted stays its own to answer. */
  returnReplyOwner(owner: number): void {
    for (const terminal of this.registry.getAll()) terminal.returnReplyOwner(owner);
  }

  settleReplyOwner(owner: number): void {
    for (const terminal of this.registry.getAll()) terminal.settleReplyOwner(owner);
  }

  /**
   * Route per-terminal analysis (headless mirror + ActivityMonitor) into the
   * worker pool. Terminals spawned before this is set — and all terminals when
   * it never is (tests, DAINTREE_DISABLE_ANALYSIS_WORKERS=1) — use the legacy
   * in-thread path.
   */
  setAnalysisWorkerPool(pool: AnalysisWorkerPool | null): void {
    this.analysisWorkerPool = pool;
  }

  /**
   * Enable SharedArrayBuffer mode for flow control.
   * SAB mode uses global backpressure in pty-host for flow control.
   * This is the default and recommended mode. Always enabled when buffers are initialized.
   * Propagates to all existing terminals.
   */
  setSabMode(enabled: boolean): void {
    this.sabModeEnabled = enabled;
    // Propagate to all existing terminals
    for (const terminal of this.registry.getAll()) {
      terminal.setSabModeEnabled(enabled);
    }
    if (process.env.DAINTREE_VERBOSE) {
      logDebug(`SAB mode ${enabled ? "enabled" : "disabled"}`);
    }
  }

  /**
   * Uniform, unguarded flatten of every terminal's analysis scrollback.
   *
   * Deliberately exempts nothing, and both its callers are emergencies: the
   * resource governor's `trimBuffers` fallback (`electron/pty-host.ts`) and the
   * `"all"`-scoped `trim-state` main sends after the governor has already
   * paused every PTY. On the host's fixed heap budget active agents ARE the
   * dominant consumer, so sparing them leaves nothing to reclaim and
   * self-defeats into the visible pause this exists to avoid (#10948,
   * reverted). Graduated pressure levers — which are redundant with the
   * governor and must not cost more than they reclaim — use
   * {@link trimIdleAnalysisSessions} instead (#11674).
   *
   * Counts are reported for the same reason they are on the guarded pass: the
   * caller cannot observe this trim any other way. `skipped` here means "was
   * already at or below the target", never "was protected".
   */
  trimScrollback(targetLines: number): { trimmed: number; skipped: number } {
    let trimmed = 0;
    let skipped = 0;
    for (const terminal of this.registry.getAll()) {
      const before = terminal.getCurrentScrollback();
      terminal.trimScrollback(targetLines);
      if (terminal.getCurrentScrollback() < before) {
        trimmed++;
      } else {
        skipped++;
      }
    }
    return { trimmed, skipped };
  }

  /**
   * Per-terminal scrollback dimensions for the resource governor's memory-aware
   * trim/pause ranking. Returns the current scrollback cap and column width so the
   * governor can estimate `scrollbackLines × cols × 12` bytes per terminal without
   * serializing any buffer. `cols` falls back to 80 for a freshly-spawned terminal
   * that hasn't been resized yet, so it never contributes a zero-byte estimate.
   */
  getTerminalBufferSizes(): Array<{ id: string; scrollbackLines: number; cols: number }> {
    return this.registry.getAll().map((terminal) => ({
      id: terminal.id,
      scrollbackLines: terminal.getCurrentScrollback(),
      cols: terminal.getPtyProcess().cols || 80,
    }));
  }

  /**
   * Newest input/output/spawn timestamp across all terminals plus the live
   * terminal count. The pty-host idle heap compactor polls this on a slow
   * timer instead of hooking the per-chunk data path, so idle detection adds
   * zero cost to output handling.
   */
  getActivitySignal(): { latestActivityAt: number; terminalCount: number } {
    const terminals = this.registry.getAll();
    let latest = 0;
    for (const terminal of terminals) {
      const info = terminal.getInfo();
      latest = Math.max(
        latest,
        info.lastInputTime || 0,
        info.lastOutputTime || 0,
        info.spawnedAt || 0
      );
    }
    return { latestActivityAt: latest, terminalCount: terminals.length };
  }

  /**
   * Trim a single terminal's scrollback to `targetLines`. Returns false (rather
   * than throwing) when the terminal is unknown — e.g. it was disposed between the
   * governor's `getTerminalBufferSizes()` snapshot and this call — so a stale id in
   * the targeted-trim map is a silent no-op. The bool is informational; callers may
   * ignore it. Used by the governor's targeted pre-pause reclaim.
   */
  trimTerminalScrollback(id: string, targetLines: number): boolean {
    const terminal = this.registry.get(id);
    if (!terminal) return false;
    terminal.trimScrollback(targetLines);
    return true;
  }

  /**
   * Governance trim pass: shrink the analysis scrollback of terminals that have
   * been quiet past the idle floor and have no active agent
   * (ACTIVE_AGENT_STATES — the same set that protects against eviction and
   * hibernation).
   *
   * Two callers, both reaching it through a host handler: the profile-driven
   * efficiency entry, and the `idle-only` scope of main's memory-pressure
   * `trim-state`. Neither is a last-resort lever, so the per-session policy is
   * the only thing between either of them and a working agent and it must stay
   * conservative. The post-pause emergency (`trim-state` scope `all`) and the
   * governor's own fallback deliberately bypass this and use
   * {@link trimScrollback}. The buffer this shrinks is also what
   * `getSerializedStateAsync()` serializes, so an over-eager trim costs restore
   * fidelity, not just live scrollback.
   *
   * `trimmed` counts only terminals whose cap moved: the analysis backend can
   * refuse a resize, and reporting those as trimmed would be exactly the
   * unfalsifiable telemetry #11674 is about. It still describes the shrink this
   * process applied and dispatched, not a worker's confirmation of it.
   */
  /**
   * Demote every terminal whose detected agent the replaced plugin agent
   * registry no longer recognises, and drop evidence that would promote it
   * again (#16469). Runs only when main replaces that registry.
   */
  revokeUnregisteredAgents(): void {
    for (const terminal of this.registry.getAll()) {
      terminal.revokeUnregisteredAgent();
    }
  }

  trimIdleAnalysisSessions(opts?: { now?: number; targetLines?: number; idleTrimMs?: number }): {
    trimmed: number;
    skipped: number;
  } {
    const now = opts?.now ?? Date.now();
    const targetLines = opts?.targetLines ?? SCROLLBACK_MIN;
    let trimmed = 0;
    let skipped = 0;
    for (const terminal of this.registry.getAll()) {
      const info = terminal.getInfo();
      const before = terminal.getCurrentScrollback();
      const eligible = shouldTrimAnalysisSession({
        agentState: info.agentState,
        lastInputTime: info.lastInputTime,
        lastOutputTime: info.lastOutputTime,
        scrollbackLines: before,
        minScrollbackLines: targetLines,
        now,
        idleTrimMs: opts?.idleTrimMs,
      });
      if (!eligible) {
        skipped++;
        continue;
      }
      terminal.trimScrollback(targetLines);
      if (terminal.getCurrentScrollback() < before) {
        trimmed++;
      } else {
        skipped++;
      }
    }
    return { trimmed, skipped };
  }

  /**
   * Check if SAB mode is enabled.
   */
  isSabMode(): boolean {
    return this.sabModeEnabled;
  }

  /**
   * Set the active project for IPC event filtering.
   */
  setActiveProject(projectId: string | null): void {
    const previousProjectId = this.activeProjectId;
    this.activeProjectId = projectId;

    if (process.env.DAINTREE_VERBOSE) {
      logDebug(`Active project changed: ${previousProjectId || "none"} → ${projectId || "none"}`);
    }
  }

  /**
   * Get the current active project ID.
   */
  getActiveProjectId(): string | null {
    return this.activeProjectId;
  }

  private retireStreamOffset(streamEnd: number): void {
    if (streamEnd > this.retiredStreamHighWater) this.retiredStreamHighWater = streamEnd;
  }

  /**
   * Emit terminal data with project-based filtering.
   * Accepts both string and Uint8Array data for binary optimization.
   */
  private emitData(id: string, data: string, streamEnd: number, encoded?: Uint8Array): void {
    if (this.constructionOutput?.id === id) {
      this.constructionOutput.chunks.push({ data, streamEnd, encoded });
      return;
    }

    const terminalProcess = this.registry.get(id);
    if (!terminalProcess) {
      this.retireStreamOffset(streamEnd);
      return;
    }
    // Max, not overwrite: a replaced incarnation's late chunk must not pull the
    // id back below what its successor already emitted.
    const recorded = this.streamOffsets.get(id);
    if (recorded === undefined || streamEnd > recorded) this.streamOffsets.set(id, streamEnd);

    if (!this.activeProjectId) {
      this.emit("data", id, data, undefined, streamEnd, encoded);
      return;
    }

    if (this.registry.terminalBelongsToProject(terminalProcess, this.activeProjectId)) {
      this.emit("data", id, data, undefined, streamEnd, encoded);
    }
  }

  /** Reset the input modes a dead program left on, without touching the process. */
  resetTerminalModes(terminalId: string): boolean {
    return this.registry.get(terminalId)?.resetTerminalModes() ?? false;
  }

  /**
   * Replay recent terminal history.
   */
  replayHistory(terminalId: string, maxLines: number = 100): number {
    const terminal = this.registry.get(terminalId);
    if (!terminal) {
      return 0;
    }

    const replayed = terminal.replayHistory(maxLines);

    if (process.env.DAINTREE_VERBOSE && replayed > 0) {
      logDebug(`Replayed ${replayed} lines for terminal ${terminalId}`);
    }

    return replayed;
  }

  /**
   * Replay history for all terminals in a project.
   */
  replayProjectHistory(projectId: string, maxLines: number = 100): number {
    let count = 0;
    const terminalIds = this.registry.getForProject(projectId);

    for (const id of terminalIds) {
      const replayed = this.replayHistory(id, maxLines);
      if (replayed > 0) {
        count++;
      }
    }

    if (process.env.DAINTREE_VERBOSE) {
      logDebug(`Replayed history for ${count} terminals in project ${projectId}`);
    }

    return count;
  }

  /**
   * Flush an event-driven session snapshot for an agent terminal.
   */
  flushAgentSnapshot(terminalId: string): void {
    this.registry.get(terminalId)?.flushEventDrivenSnapshot();
  }

  /**
   * Set the PTY pool for terminal reuse.
   */
  setPtyPool(pool: PtyPool): void {
    this.ptyPool = pool;
  }

  /**
   * Spawn a new terminal.
   */
  spawn(id: string, options: PtySpawnOptions): void {
    const pendingResize = this.pendingResizes.get(id);

    if (this.registry.has(id)) {
      const existing = this.registry.get(id);
      const existingInfo = existing?.getInfo();
      // A spawn for an id whose terminal is still live must NOT silently kill it
      // (#11341). Reject so the caller sees the collision instead of losing the
      // running process. Only an exited or killed-but-preserved entry (retained
      // in the registry for its scrollback snapshot) may be replaced by the
      // kill-and-respawn path below — that keeps restart/resume working.
      if (existingInfo && !existingInfo.wasKilled && !existingInfo.isExited) {
        const error = new Error(
          `Terminal ${id} already has a live owner; refusing to kill and respawn`
        ) as NodeJS.ErrnoException;
        error.code = "TERMINAL_ALREADY_LIVE";
        throw error;
      }
      logWarn(
        `Terminal ${id} already exists (projectId: ${existingInfo?.projectId?.slice(0, 8)}), killing to respawn with new projectId`
      );
      this.kill(id);
    }
    logInfo(
      `Spawning terminal ${id} (kind: ${options.kind}, launchAgentId: ${options.launchAgentId})`
    );

    // Adopt Main's generation (or mint locally for direct callers/tests) BEFORE
    // consuming any buffered resize, so the staleness check below compares the
    // buffered stamp against this incarnation.
    this.lifecycleLedger.recordLaunch(id, ledgerFactsFromSpawnOptions(options), {
      generation: options.launchGeneration,
    });

    if (pendingResize) {
      // A null stamp is the classic pre-first-spawn race (renderer resize beat
      // the spawn IPC) — apply as initial dims. A non-null stamp belongs to a
      // previous incarnation of this id; recordResize rejects it as stale so
      // it never becomes the successor's boot geometry.
      const applies =
        pendingResize.generation === null ||
        this.lifecycleLedger.recordResize(
          id,
          pendingResize.generation,
          pendingResize.cols,
          pendingResize.rows
        ).accepted;
      if (applies) {
        options = { ...options, cols: pendingResize.cols, rows: pendingResize.rows };
        // Defer the delete until spawn definitively succeeds (just before
        // registry.add) so a thrown acquirePtyProcess / TerminalProcess
        // constructor preserves the buffered dims for a caller retry.
      } else {
        this.pendingResizes.delete(id);
      }
    }

    // Boot geometry gets the same floor a resize does. A buffered resize can no
    // longer be collapsed — `resize` refuses one before it is buffered — but the
    // spawn options are a separate door: the Main handler normalizes them with
    // `Math.floor(cols) || 80`, which leaves a caller-supplied 2 intact, and
    // from here they size the native PTY, the pooled process, and both headless
    // mirrors with no resize to correct them afterwards (#12442). Replaced with
    // the ordinary default rather than refused: a spawn cannot be declined over
    // its geometry, and the first real fit re-sizes the pane either way.
    if (!isUsableTerminalGeometry({ cols: options.cols, rows: options.rows })) {
      logWarn(
        `Terminal ${id} spawn geometry ${options.cols}x${options.rows} is collapsed; booting at ${DEFAULT_SPAWN_COLS}x${DEFAULT_SPAWN_ROWS}`
      );
      options = { ...options, cols: DEFAULT_SPAWN_COLS, rows: DEFAULT_SPAWN_ROWS };
    }

    const spawnContext = computeSpawnContext(id, options);
    const acquired = acquirePtyProcess(
      id,
      options,
      spawnContext.env,
      spawnContext.shell,
      spawnContext.args,
      this.ptyPool,
      (error, context) => {
        console.error(
          `[PtyManager] PTY ${context.operation} failed for ${id} during pool acquisition`,
          error
        );
      }
    );
    const { ptyProcess, prelude, dataHandoff } = acquired;

    let terminalProcess: TerminalProcess;
    const constructionOutput = {
      id,
      chunks: [] as Array<{ data: string; streamEnd: number; encoded?: Uint8Array }>,
    };
    this.constructionOutput = constructionOutput;
    try {
      terminalProcess = new TerminalProcess(
        id,
        options,
        {
          emitData: (termId, data, streamEnd, encoded) =>
            this.emitData(termId, data, streamEnd, encoded),
          streamOffsetBase:
            this.streamOffsets.get(id) ??
            Math.max(this.streamOffsetOrigin, this.retiredStreamHighWater),
          onExit: (termId, exitCode, signal) => {
            // Guard against stale exit events from previous terminal with same ID.
            // The replaced incarnation's facts still go out on their own event,
            // with none of the per-id cleanup an exit does to the successor.
            if (this.registry.get(termId) !== terminalProcess) {
              this.emit(
                "superseded-exit",
                termId,
                exitCode,
                signal,
                options.launchGeneration,
                terminalProcess.getInfo().spawnedAt
              );
              return;
            }
            // Asked before the exit event: its listeners clear what was skipped.
            if (this.finalScreenKeeper?.(termId)) terminalProcess.keepFinalScreenOnExit();
            const preserved = terminalProcess.shouldPreserveOnExit(exitCode);
            this.emit(
              "exit",
              termId,
              exitCode,
              signal,
              options.launchGeneration,
              this.sessionPreservingTeardowns.has(terminalProcess) || undefined,
              terminalProcess.getInfo().spawnedAt,
              preserved
            );
            if (!preserved) {
              this.registry.delete(termId);
            }
            this.syncTreeKillHelperWarmth();
          },
          onSubmitStatus: (termId, state) => {
            // Same staleness guard as onExit: a submit unwinding after the
            // terminal was replaced must not report onto its successor, or a
            // late "settled" would clear a pill the new process owns.
            if (this.registry.get(termId) !== terminalProcess) {
              return;
            }
            this.emit("submit-status", termId, state);
          },
          onFirstPromptWritten: (termId, firstPrompt) => {
            // Same staleness guard: a predecessor's send written as it was
            // replaced is not the successor's first prompt.
            if (this.registry.get(termId) !== terminalProcess) {
              return;
            }
            this.emit("first-prompt-written", termId, options.launchGeneration, firstPrompt);
          },
          isInputObserved: () => this.inputObserved,
          onInputWritten: (termId, input) => {
            if (this.registry.get(termId) !== terminalProcess) return;
            this.emit("input-written", termId, options.projectId || null, input);
          },
          onObservedTitle: (termId, title) => {
            if (this.registry.get(termId) !== terminalProcess) return;
            this.emit("observed-title", termId, title);
          },
          openGracefulCapture: (termId) => {
            // Same staleness guard: a replaced incarnation must not open a
            // window on the id its successor now owns.
            if (this.registry.get(termId) !== terminalProcess) {
              return null;
            }
            return this.gracefulCaptureHost?.open(termId) ?? null;
          },
          onPreserved: (termId) => {
            // Preserved terminals retain their full scrollback snapshot in
            // memory and aren't otherwise removed until trash/kill or project
            // close. Bound the in-memory count so long-lived projects don't
            // accumulate snapshots without limit (issue #10839). Fires after the
            // snapshot is captured, so this terminal is already counted; skipId
            // keeps it (the newest entry) out of the eviction set defensively.
            this.registry.evictPreservedSnapshots(MAX_PRESERVED_TERMINAL_SNAPSHOTS, termId);
          },
        },
        {
          agentStateService: this.agentStateService,
          ptyPool: this.ptyPool,
          sabModeEnabled: this.sabModeEnabled,
          processTreeCache: this.processTreeCache,
          lineageLedger: this.lineageLedger,
          imagePathProbe: this.imagePathProbe,
          analysisWorkerPool: this.analysisWorkerPool,
        },
        spawnContext,
        ptyProcess,
        prelude,
        dataHandoff
      );
    } catch (error) {
      logError(`TerminalProcess constructor failed for ${id}, killing orphaned PTY`, error);
      try {
        dataHandoff?.dispose();
      } catch {
        // Ignore disposal errors
      }
      try {
        ptyProcess.kill();
      } catch {
        // Process may already be dead
      }
      throw error;
    } finally {
      this.constructionOutput = null;
    }

    const consumedPendingResize = this.pendingResizes.has(id);
    this.pendingResizes.delete(id);
    this.registry.add(id, terminalProcess);
    this.syncTreeKillHelperWarmth();
    for (const chunk of constructionOutput.chunks) {
      this.emitData(id, chunk.data, chunk.streamEnd, chunk.encoded);
    }

    if (consumedPendingResize) {
      // A resize that beat the spawn became this PTY's boot geometry without
      // ever passing through `resize()`, so nothing has reported it. Without
      // this the renderer holds no applied geometry at all for a terminal whose
      // very first grid came from the buffer — and if that geometry disagrees
      // with xterm, the divergence goes unseen until some later resize happens
      // to occur (#11641).
      //
      // Read back rather than echoing the request: claiming `applied` for
      // dimensions nobody confirmed is the exact failure this echo exists to
      // expose, and ConPTY can still be queueing the boot geometry here.
      const applied = terminalProcess.readPtyGeometry();
      const confirmed = applied.cols === options.cols && applied.rows === options.rows;
      this.emitResizeResult(id, {
        requestedCols: options.cols,
        requestedRows: options.rows,
        appliedCols: confirmed ? applied.cols : null,
        appliedRows: confirmed ? applied.rows : null,
        outcome: confirmed ? "applied" : "deferred",
      });
    }
  }

  /**
   * Write data to terminal stdin.
   */
  write(
    id: string,
    data: string,
    traceId?: string,
    inputOwner?: string,
    writer?: TerminalInputWriter
  ): void {
    const terminal = this.registry.get(id);
    if (!terminal) {
      logWarn(`Terminal ${id} not found, cannot write data`);
      return;
    }
    terminal.write(data, traceId, inputOwner, writer);
  }

  /**
   * Write data and return per-call result for the small-keystroke fast path.
   * Used by fleet broadcast so dead-pipe errors on one target don't
   * disappear into `logWriteError` but produce a per-target rejection that
   * the renderer can use to disarm the dead pane.
   */
  tryWrite(
    id: string,
    data: string,
    traceId?: string,
    writer?: TerminalInputWriter
  ): { ok: boolean; error?: NodeJS.ErrnoException } {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return {
        ok: false,
        error: Object.assign(new Error(`terminal ${id} not found`), { code: "EBADF" }),
      };
    }
    return terminal.tryWrite(data, traceId, writer);
  }

  /**
   * Submit text as a command to the terminal.
   * Handles bracketed paste and CR timing on the backend for reliable execution.
   */
  submit(
    id: string,
    text: string,
    submissionToken?: string,
    handbackCode?: string,
    guard?: TerminalSubmitGuard,
    imagePaths?: readonly string[],
    firstPrompt?: FirstPromptCandidate,
    handbackInstruction?: "run",
    promptOwner?: string,
    readsPaused?: () => boolean,
    writer?: TerminalInputWriter
  ): void {
    const terminal = this.registry.get(id);
    if (!terminal) {
      logWarn(`Terminal ${id} not found, cannot submit`);
      // Nothing to record against: the ledger is per terminal incarnation, so a
      // submit into a terminal that is not here leaves no record anywhere and
      // reads back as `unknown` (#12337). Deliberately not a global tombstone —
      // that would answer for tokens this host never accepted.
      return;
    }
    terminal.submit(
      text,
      submissionToken,
      handbackCode,
      guard,
      imagePaths,
      firstPrompt,
      handbackInstruction,
      promptOwner,
      readsPaused,
      writer
    );
  }

  /**
   * One terminal's record for a submission token (#12337). `undefined` covers
   * both "no such terminal" and "this terminal has no record" — the read
   * surfaces already distinguish those, having resolved the terminal first.
   */
  /** Withdraw a guarded submission (#12491); a terminal that is gone has nothing to withdraw. */
  cancelPendingInput(id: string): void {
    this.registry.get(id)?.cancelPendingInput();
  }

  withdrawGuardedSubmission(id: string, submissionToken: string): void {
    this.registry.get(id)?.withdrawGuardedSubmission(submissionToken);
  }

  getSubmission(id: string, submissionToken: string): TerminalSubmissionRecord | undefined {
    return this.registry.get(id)?.getSubmission(submissionToken);
  }

  /** When the terminal's spent Codex window resets (#17906); see {@link TerminalProcess.answerCodexLimit}. */
  answerCodexLimit(
    id: string,
    query: CodexLimitQuery,
    observedSince: number | null
  ): CodexLimitAnswer {
    return (
      this.registry.get(id)?.answerCodexLimit(query, observedSince) ?? {
        reset: { status: "unknown", reason: "no-banner" },
      }
    );
  }

  /**
   * Arm or disarm reporting the terminal's settled Codex stop (#17909), naming
   * the stop saved before a cold restart its restored process may redraw (#18193).
   */
  setCodexLimitContinueArmed(id: string, armed: boolean, restoreIdentity?: string | null): void {
    this.registry.get(id)?.setCodexLimitContinueArmed(armed, restoreIdentity);
  }

  /** The host wrote the terminal's own launch input, if any (#18193). */
  markLaunchInputDone(id: string): void {
    this.registry.get(id)?.markLaunchInputDone();
  }

  /**
   * Type the line that continues the terminal's Codex run at `stop` (#17909);
   * see {@link TerminalProcess.continueAtCodexLimit}. A trashed pane is no
   * longer where its user left it, asked again at every check up to the write,
   * along with whatever `hostBlocker` adds.
   */
  async continueAtCodexLimit(
    id: string,
    stop: CodexLimitStopRef,
    hostBlocker: () => CodexLimitContinueSkipReason | null = () => null
  ): Promise<CodexLimitContinueResult> {
    const terminal = this.registry.get(id);
    if (!terminal) return { status: "skipped", reason: "process-changed" };
    return terminal.continueAtCodexLimit(stop, () =>
      this.isInTrash(id) ? "agent-gone" : hostBlocker()
    );
  }

  /**
   * Whether the terminal still shows the limit stop it reported (#18510);
   * false for none, null when its screen couldn't be read just now.
   */
  async limitStopShown(id: string, stop: CodexLimitStopRef): Promise<boolean | null> {
    const terminal = this.registry.get(id);
    if (!terminal || this.isInTrash(id)) return false;
    const shown = await terminal.limitStopShown(stop);
    return this.isInTrash(id) ? false : shown;
  }

  /** Undefined when the registry holds no such terminal. */
  hasPendingSubmission(id: string): boolean | undefined {
    return this.registry.get(id)?.hasPendingSubmission();
  }

  /** Null once nothing reads the output; undefined when the registry holds no such terminal. */
  analysisObservedSince(id: string): number | null | undefined {
    return this.registry.get(id)?.analysisObservedSince();
  }

  /**
   * Stage text into a terminal's input without submitting it (no Enter). The
   * no-execute counterpart to {@link submit}; see {@link TerminalProcess.stage}.
   */
  stage(id: string, text: string, writer?: TerminalInputWriter): void {
    const terminal = this.registry.get(id);
    if (!terminal) {
      logWarn(`Terminal ${id} not found, cannot stage`);
      return;
    }
    terminal.stage(text, writer);
  }

  /** Report who sends each terminal's input while main observes it (#18528). */
  setInputObserved(observed: boolean): void {
    this.inputObserved = observed;
  }

  /**
   * Replace the drive lease table. Only projects a remote client is party to
   * appear; every other terminal keeps today's unarbitrated behaviour.
   */
  setDriveLeases(leases: Iterable<PtyHostDriveLease>): void {
    const next = new Map<string, PtyHostDriveLease>();
    for (const lease of leases) next.set(lease.projectId, lease);
    this.driveLeases = next;
  }

  /** Whether this machine's own views may drive terminal `id`: no remote endpoint holds its lease. */
  mayDriveLocally(id: string): boolean {
    const projectId = this.registry.get(id)?.getInfo().projectId;
    if (projectId === undefined || projectId === null) return true;
    return (this.driveLeases.get(projectId)?.holderConnection ?? null) === null;
  }

  /**
   * Whether input or a resize arriving on port connection `connectionId` may
   * reach terminal `id`. Checked when the message is applied, not when it was
   * sent, so work queued behind a takeover is refused.
   *
   * `leaseId` is the lease main checked a remote endpoint's message against.
   * Older than the table's, it is stale; newer, the table has yet to hear of a
   * grant main already made, so main's check stands. Without one (a local
   * window's port) the table alone decides. A terminal with no known project
   * has nothing to arbitrate.
   */
  mayDriveFrom(id: string, connectionId: number, leaseId?: number): boolean {
    if (this.driveLeases.size === 0) return true;
    const projectId = this.registry.get(id)?.getInfo().projectId;
    if (projectId === undefined || projectId === null) return true;
    const lease = this.driveLeases.get(projectId);
    if (!lease) return true;
    if (leaseId !== undefined) {
      if (leaseId < lease.leaseId) return false;
      if (leaseId > lease.leaseId) return true;
    }
    return lease.holderConnection === null
      ? connectionId > 0
      : connectionId === lease.holderConnection;
  }

  /**
   * Resize terminal.
   *
   * Emits `resize-result` for every request that reached a live terminal so the
   * renderer can compare the geometry the PTY actually holds against its own
   * xterm grid (#11641). Both resize transports — the Main IPC handler and the
   * renderer's direct MessagePort — funnel through here, so this is the one
   * place that sees every resize.
   *
   * The buffering branch emits nothing here: an unlaunched id has no generation
   * to stamp. `spawn()` emits the result when it consumes those buffered dims,
   * once an incarnation exists to attribute them to.
   *
   * This is also the geometry trust boundary. The renderer's MessagePort talks
   * to the host directly and its handler only checks `typeof number`, so bounds
   * enforcement cannot live in the Main IPC handler alone — a fractional or
   * absurd grid arriving there would otherwise be buffered as spawn dims,
   * skipping `TerminalProcess.resize`'s own validation entirely.
   *
   * Structural validity is not enough: it starts at 1x1, and a hidden pane's
   * zero-size box divides to FitAddon's 2x1 floor, which every layer then
   * records as a real measurement (#12442). A collapsed grid is refused here
   * too — the PTY keeps the size it has, which is the last grid something
   * actually measured.
   *
   * The floor is `isUsableTerminalGeometry`, not the stricter plausibility
   * one, because a request arrives here with no provenance: a genuinely small
   * visible pane's measurement is indistinguishable from an extrapolated one,
   * and refusing the former would leave xterm and the PTY split at every size
   * the renderer can legitimately reach. The renderer applies the strict floor
   * on the paths where it knows nothing measured the grid.
   *
   * `transport` names the delivery path in the rejection log; the renderer logs
   * its own call site before sending, so between the two the next occurrence
   * names its origin.
   */
  resize(id: string, cols: number, rows: number, transport = "unknown"): void {
    const terminal = this.registry.get(id);
    if (!isUsableTerminalGeometry({ cols, rows })) {
      const reason = isValidTerminalGeometry({ cols, rows })
        ? `collapsed dims ${cols}x${rows}`
        : `invalid dims ${cols}x${rows}`;
      const held = terminal?.readPtyGeometry();
      logWarn(
        `Terminal ${id} resize rejected via ${transport}: ${reason}; holding ${held ? `${held.cols}x${held.rows}` : "unspawned"}`
      );
      if (terminal) {
        this.emitResizeResult(id, {
          requestedCols: cols,
          requestedRows: rows,
          appliedCols: null,
          appliedRows: null,
          outcome: "rejected",
        });
      }
      return;
    }
    if (terminal) {
      this.emitResizeResult(id, terminal.resize(cols, rows));
    } else {
      // Buffer the dims and apply them at spawn time. Coalesces last-write-wins.
      // Stamp the current ledger generation (null = never launched) so a
      // resize buffered against a killed incarnation is dropped at the next
      // spawn instead of becoming its initial dims.
      this.pendingResizes.set(id, {
        cols,
        rows,
        generation: this.lifecycleLedger.currentGeneration(id) ?? null,
      });
      logDebug(`Terminal ${id} not yet registered, buffering resize ${cols}x${rows}`);
    }
  }

  /**
   * Stamp a resize outcome with the incarnation that produced it. Main drops
   * results whose generation is no longer current, so a late echo from a killed
   * terminal can never be attributed to a same-id successor (#10950).
   */
  private emitResizeResult(
    id: string,
    result: Omit<TerminalResizeResult, "launchGeneration">
  ): void {
    this.emit("resize-result", id, {
      ...result,
      launchGeneration: this.lifecycleLedger.currentGeneration(id) ?? null,
    } satisfies TerminalResizeResult);
  }

  /**
   * Acknowledge data processing for flow control.
   * No-op in SAB mode (which is always enabled in production).
   * Kept for backwards compatibility with IPC fallback mode.
   */
  acknowledgeData(id: string, byteCount: number): void {
    const terminal = this.registry.get(id);
    if (terminal) {
      terminal.acknowledgeData(byteCount);
    }
  }

  /**
   * Kill a terminal process.
   */
  kill(
    id: string,
    reason?: string,
    options?: { preserveSession?: boolean; escalationDelayMs?: number }
  ): void {
    this.pendingResizes.delete(id);
    this.registry.clearTrashTimeout(id);

    const terminal = this.registry.get(id);
    if (terminal) {
      const wasExited = terminal.getInfo().isExited;
      terminal.kill(reason, options?.escalationDelayMs, {
        skipFinalSessionPersist: !options?.preserveSession,
      });
      // Note: deletion handled in onExit callback
      if (wasExited) {
        this.registry.delete(id);
      }
    }

    if (!options?.preserveSession) {
      deleteSessionFile(id).catch((err) => {
        logWarn(`Failed to delete session file for terminal ${id}`, err);
      });
    }
    this.syncTreeKillHelperWarmth();
  }

  /**
   * Windows: hold the tree-kill helper warm while any terminal still has a PTY,
   * since its close — or the app's quit — is the next kill, and a cold
   * PowerShell start is most of one. The cost is one idle `powershell.exe`
   * while terminals are open. The last kill releases the hold; the helper is
   * retired once that kill and its idle period are over.
   */
  private syncTreeKillHelperWarmth(): void {
    if (process.platform !== "win32") return;
    keepWindowsTreeKillHelperWarm(this.getLivePtyCount() > 0);
  }

  /**
   * Move a terminal to the trash.
   */
  trash(id: string): void {
    this.pendingResizes.delete(id);
    this.registry.trash(id, (termId) => {
      // Capture terminal info before async kill (info may be unavailable after kill)
      const terminal = this.registry.get(termId);
      const info = terminal?.getInfo();
      // Read before the kill, which clears the trash first: the record names
      // the trash it left, so Canopy's Trash keeps the run past this window.
      const close = attributeClose(
        info
          ? {
              ...info,
              id: termId,
              isTrashed: true,
              trashExpiresAt: this.registry.getTrashExpiresAt(termId),
            }
          : null,
        "kill",
        this.registry.getTrashTtlMs()
      );
      // Read before the kill too: the info object is the live terminal's.
      const launchChoice = info ? launchChoiceForRecord(info) : {};

      // Registered with the quit barrier as a whole: the id isn't known until
      // the graceful kill returns, and a quit must still wait for it (#12433).
      const expiry = (async () => {
        try {
          const { sessionId } = await this.gracefulKill(termId);
          // The assistant's overlay terminal must never produce a resume
          // record (#12183). It cannot reach the trash today — the renderer
          // routes `removeOnExit` panels straight to removal — but that
          // invariant lives a process away from the record that states it.
          if (sessionId && info?.launchAgentId && info.isAssistantTerminal !== true) {
            // Best-effort branch stamp for resume sanity checks. The pty-host
            // has FS access but no WorkspaceClient, so resolve directly from
            // git with a short timeout; never let it block or fail the close.
            const branch = await resolveCaptureBranch(info.cwd);
            // Ship the captured record to Main rather than writing the journal
            // here — Main is the journal's single writer (two processes with
            // separate write queues doing read-modify-write on one file can
            // silently drop each other's records), and only Main can read the
            // real retention setting. Forwarded by the pty-host entry, bridged
            // onto the main bus, persisted in the terminal event handlers.
            events.emit("agent-session:captured", {
              terminalId: termId,
              launchGeneration: info.launchGeneration,
              boundary: "trash-expiry",
              record: {
                sessionId,
                agentId: info.launchAgentId,
                worktreeId: info.worktreeId ?? null,
                // Observed task title unless the user locked the title — a
                // locked record should read the same as the frozen live tab.
                title:
                  (info.titleMode === "user"
                    ? info.title
                    : (info.lastObservedTitle ?? info.title)) ?? null,
                projectId: info.projectId ?? null,
                agentLaunchFlags: info.agentLaunchFlags,
                agentModelId: info.agentModelId,
                cwd: info.cwd ?? undefined,
                branch: branch ?? undefined,
                ...scheduledRunForRecord(info),
                ...launchChoice,
                ...close,
              },
            });
          }
        } catch (err) {
          logError("[PtyManager] Failed to capture agent session on trash expiry", err);
          // Ensure the terminal is killed even if gracefulKill failed
          try {
            this.kill(termId, "trash-expired");
          } catch {
            // already dead
          }
        }
      })();
      trackAgentSessionCapture(expiry);
    });
  }

  /**
   * Restore a terminal from the trash.
   */
  restore(id: string): boolean {
    return this.registry.restore(id);
  }

  /**
   * End a trashed terminal's grace now (#15728): the expiry its timer would
   * run, graceful shutdown and kill included, only for the incarnation the
   * caller closed. A restored or relaunched terminal is left alone.
   */
  endTrashGrace(id: string, expectedGeneration: number): EndTrashGraceStatus {
    if (!this.registry.isInTrash(id)) return "not-trashed";
    if (this.registry.get(id)?.getInfo().launchGeneration !== expectedGeneration) {
      return "generation-mismatch";
    }
    return this.registry.expireTrashNow(id) ? "started" : "not-trashed";
  }

  /** A graceful shutdown is quitting this terminal's agent now. */
  isClosing(id: string): boolean {
    return this.registry.get(id)?.isGracefullyClosing() ?? false;
  }

  /**
   * Check if a terminal is in the trash.
   */
  isInTrash(id: string): boolean {
    return this.registry.isInTrash(id);
  }

  /** When a trashed terminal's grace ends; undefined for one not in the trash. */
  getTrashExpiresAt(id: string): number | undefined {
    return this.registry.getTrashExpiresAt(id);
  }

  /**
   * Get terminal info.
   */
  getTerminal(id: string): TerminalInfo | undefined {
    const info = this.registry.get(id)?.getInfo();
    if (!info) return undefined;

    const isTrashed = this.registry.isInTrash(id);
    const trashExpiresAt = isTrashed ? this.registry.getTrashExpiresAt(id) : undefined;

    return {
      ...info,
      isTrashed,
      trashExpiresAt,
    };
  }

  /**
   * Get all active terminal IDs.
   */
  getActiveTerminalIds(): string[] {
    return this.registry.getAllIds();
  }

  /**
   * Terminals whose PTY is still open. Exited terminals kept for their output
   * stay registered but hold no PTY descriptors.
   */
  getLivePtyCount(): number {
    let count = 0;
    for (const terminal of this.registry.getAll()) {
      if (terminal.getPublicState().hasPty) count++;
    }
    return count;
  }

  /**
   * Get all active terminals.
   */
  getAll(): TerminalInfo[] {
    return this.registry.getAll().map((t) => t.getInfo());
  }

  /**
   * Check if a terminal exists.
   */
  hasTerminal(id: string): boolean {
    return this.registry.has(id);
  }

  /**
   * Get terminal snapshot for external analysis.
   */
  getTerminalSnapshot(id: string): TerminalSnapshot | null {
    return this.registry.getSnapshot(id);
  }

  /**
   * Get snapshots for all active terminals.
   */
  getAllTerminalSnapshots(): TerminalSnapshot[] {
    return this.registry.getAllSnapshots();
  }

  /**
   * Get serialized terminal state (synchronous).
   */
  getSerializedState(id: string): SerializedTerminalSnapshot | null {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return null;
    }
    return terminal.getSerializedState();
  }

  /**
   * Get serialized terminal state (async, uses worker for large terminals).
   */
  async getSerializedStateAsync(
    id: string,
    options?: SerializeReadOptions
  ): Promise<SerializedTerminalSnapshot | null> {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return null;
    }
    return terminal.getSerializedStateAsync(options);
  }

  // node-pty records the slave device path at spawn, so this is a property read; probing
  // `ps` or /proc here would block the pty-host loop on every getTerminalInfo poll.
  private resolveTtyPath(ptyProcess: IPty): string | undefined {
    if (process.platform === "win32") return undefined;
    const ptsName = (ptyProcess as unknown as { ptsName?: unknown }).ptsName;
    return typeof ptsName === "string" && ptsName.length > 0 ? ptsName : undefined;
  }

  /**
   * Get terminal information for diagnostic display.
   */
  getTerminalInfo(id: string): import("../../shared/types/ipc.js").TerminalInfoPayload | null {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return null;
    }
    const terminalInfo = terminal.getInfo();
    const hasPty = !terminalInfo.wasKilled && !terminalInfo.isExited;
    const ptyProcess = hasPty ? terminalInfo.ptyProcess : undefined;

    return {
      id: terminalInfo.id,
      projectId: terminalInfo.projectId,
      worktreeId: terminalInfo.worktreeId,
      kind: terminalInfo.kind,
      launchAgentId: terminalInfo.launchAgentId,
      title: terminalInfo.title,
      titleMode: terminalInfo.titleMode,
      cwd: terminalInfo.cwd,
      shell: terminalInfo.shell,
      command: terminalInfo.command,
      agentState: terminalInfo.agentState,
      spawnedAt: terminalInfo.spawnedAt,
      lastInputTime: terminalInfo.lastInputTime,
      lastOutputTime: terminalInfo.lastOutputTime,
      lastStateChange: terminalInfo.lastStateChange,
      activityTier: terminal.getActivityTier() === "active" ? "focused" : "background",
      semanticBufferLines: terminalInfo.semanticBuffer.length,
      restartCount: terminalInfo.restartCount,
      agentIncarnation: terminalInfo.agentIncarnation,
      hasPty,
      agentSessionId: terminalInfo.agentSessionId,
      detectedAgentId: terminalInfo.detectedAgentId,
      bracketedPasteMode: hasPty && terminal.isBracketedPasteMode(),
      analysisEnabled: terminalInfo.analysisEnabled,
      resizeStrategy: terminal.getResizeStrategy(),
      ptyPid: ptyProcess?.pid,
      ptyCols: ptyProcess?.cols,
      ptyRows: ptyProcess?.rows,
      ptyForegroundProcess: ptyProcess?.process,
      ptyTty: ptyProcess ? this.resolveTtyPath(ptyProcess) : undefined,
      spawnArgs: terminalInfo.spawnArgs,
      agentLaunchFlags: terminalInfo.agentLaunchFlags,
      agentModelId: terminalInfo.agentModelId,
      agentPresetId: terminalInfo.agentPresetId,
      agentPresetColor: terminalInfo.agentPresetColor,
      originalAgentPresetId: terminalInfo.originalAgentPresetId,
      exitCode: terminalInfo.exitCode,
      everDetectedAgent: terminalInfo.everDetectedAgent,
      usageLimitObservedAt: terminalInfo.usageLimitObservedAt,
      updateInstalled: terminalInfo.updateInstalled,
    };
  }

  /**
   * Mark terminal's check time.
   */
  markChecked(id: string): void {
    this.registry.markChecked(id);
  }

  /**
   * Apply a renderer-side rename to the authoritative record so the fleet
   * snapshot, session journal and shutdown records all name the run the way
   * the user does. A rename for a terminal that has already gone is a no-op —
   * the renderer store keeps the title either way.
   */
  updateTitle(id: string, title: string, titleMode: PanelTitleMode): void {
    const terminal = this.registry.get(id);
    if (!terminal) return;
    terminal.setTitle(title, titleMode);
  }

  /** See `TerminalProcess.noteLiveAgentSessionId`; a terminal that has gone is a no-op. */
  noteLiveAgentSessionId(id: string, sessionId: string, launchGeneration: number): void {
    this.registry.get(id)?.noteLiveAgentSessionId(sessionId, launchGeneration);
  }

  /**
   * Apply a renderer-side worktree move to the authoritative record. A move for
   * a terminal that has already gone is a no-op — never a synthetic record, and
   * never a back-filled id: the renderer store keeps the attribution either way.
   */
  updateWorktreeId(id: string, worktreeId: string | null, expectedProjectId: string | null): void {
    const terminal = this.registry.get(id);
    if (!terminal) return;
    // The record is the only place both halves of the identity are known, so
    // the ownership check lands here rather than in main, where naming the
    // terminal's project would have cost an await and with it the ordering
    // that makes two rapid moves settle on the second one.
    if ((terminal.getInfo().projectId ?? null) !== expectedProjectId) return;
    // Placed in no project, nothing can vouch for a worktree (#17926).
    if (terminal.getInfo().unplaced === true && worktreeId !== null) return;
    terminal.setWorktreeId(worktreeId);
  }

  /**
   * Enable or disable semantic analysis for a terminal.
   */
  setAnalysisEnabled(id: string, enabled: boolean): void {
    const terminal = this.registry.get(id);
    if (terminal) {
      terminal.setAnalysisEnabled(enabled);
    }
  }

  /**
   * Drive the runtime agent-detection pipeline directly. In production, the
   * per-terminal ProcessDetector invokes TerminalProcess.handleAgentDetection;
   * this hook routes the same result through that method synchronously so
   * integration tests can exercise runtime promotion/demotion without depending
   * on a real agent binary being resident in the process tree.
   */
  simulateAgentDetection(id: string, result: DetectionResult): boolean {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return false;
    }
    terminal.handleAgentDetection(result, terminal.getInfo().spawnedAt);
    return true;
  }

  /**
   * Transition agent state from external observer.
   *
   * Returns `boolean` — preserved as the load-bearing contract for the
   * `Promise<boolean>` resolver on the main-side `PtyClient.transitionState`
   * and the production caller at `electron/ipc/handlers/terminal/io.ts:225`.
   *
   * The precise drop reason (hysteresis / stale-session / schema-invalid /
   * no-op) is emitted on the bus as `agent:state-transition-dropped` from
   * inside `AgentStateService`. The bus is the source of truth for
   * diagnostics; the wire carries only the boolean.
   */
  transitionState(
    id: string,
    event: AgentEvent,
    trigger: AgentStateChangeTrigger,
    confidence: number,
    spawnedAt?: number
  ): boolean {
    const terminal = this.registry.get(id);
    if (!terminal) {
      return false;
    }
    return this.agentStateService.transitionState(
      terminal.getInfo(),
      event,
      trigger,
      confidence,
      spawnedAt
    );
  }

  /**
   * Get terminals for a specific project.
   */
  getTerminalsForProject(projectId: string): string[] {
    return this.registry.getForProject(projectId);
  }

  /**
   * Get available terminals (idle or waiting for user input).
   * These terminals can potentially be reused for new tasks.
   * Excludes trashed terminals and terminals without active PTY processes.
   */
  getAvailableTerminals(): TerminalInfo[] {
    return this.registry
      .getAll()
      .filter((t) => {
        const info = t.getInfo();
        const isAvailableState = info.agentState === "idle" || info.agentState === "waiting";
        const hasActivePty = !info.wasKilled && !info.isExited;
        const notTrashed = !info.isTrashed;
        return isAvailableState && hasActivePty && notTrashed;
      })
      .map((t) => t.getInfo());
  }

  /**
   * Get terminals filtered by agent state.
   */
  getTerminalsByState(state: import("../../shared/types/agent.js").AgentState): TerminalInfo[] {
    return this.registry
      .getAll()
      .filter((t) => t.getInfo().agentState === state)
      .map((t) => t.getInfo());
  }

  /**
   * Get project statistics.
   */
  getProjectStats(projectId: string): {
    terminalCount: number;
    processIds: number[];
    terminalTypes: Record<string, number>;
  } {
    return this.registry.getProjectStats(projectId);
  }

  /**
   * Enumerate live terminals as {terminalId, projectId, rootPid} tuples for the
   * memory rollup.
   */
  getLiveTerminalRoots(): Array<{
    terminalId: string;
    projectId: string | null;
    rootPid: number;
  }> {
    return this.registry.getLiveTerminalRoots();
  }

  /**
   * Gracefully kill a terminal, capturing its session ID if it's an agent terminal.
   * Falls back to immediate kill for non-agent terminals.
   */
  async gracefulKill(
    id: string,
    options?: { preserveSession?: boolean }
  ): Promise<GracefulKillResult> {
    this.pendingResizes.delete(id);
    this.registry.clearTrashTimeout(id);

    const terminal = this.registry.get(id);
    if (!terminal) return { sessionId: null };

    const sessionId = await terminal.gracefulShutdown();

    // gracefulShutdown() calls kill() internally when it has a shutdown config.
    // For non-agent terminals (or agents without shutdown config), it returns null
    // without killing. Fall back to immediate kill in that case.
    if (!terminal.getInfo().wasKilled && !terminal.getInfo().isExited) {
      this.kill(id, "graceful-kill-fallback", options);
    } else if (
      terminal.getInfo().isExited &&
      !options?.preserveSession &&
      this.registry.get(id) === terminal
    ) {
      // An exited entry still registered was kept for its final output. Closing
      // its pane removes it, as a plain kill does, or it would outlive the pane
      // and hold its shard (#16811). A session-preserving teardown keeps it.
      this.kill(id, "graceful-kill-exited");
    }

    return { sessionId };
  }

  /**
   * Gracefully kill all terminals for a project, capturing session IDs.
   *
   * Each terminal is bounded on its own rather than the batch sharing one
   * deadline. `Promise.all` doesn't settle until the slowest member does, so a
   * pane whose teardown drifts past its internal budget used to hold every
   * sibling's already-captured id hostage until the caller gave up and threw
   * the whole project's results away (#12180). A pane that runs out of time now
   * costs its own capture and nothing else.
   *
   * `onTerminalSettled` reports each result the moment it lands. The aggregate
   * below is all-or-nothing across an IPC boundary; a caller on the far side
   * uses this to keep whatever arrived before its own deadline.
   */
  async gracefulKillByProject(
    projectId: string,
    options?: { preserveSession?: boolean },
    onTerminalSettled?: (result: { id: string; agentSessionId: string | null }) => void
  ): Promise<Array<{ id: string; agentSessionId: string | null }>> {
    const terminalIds = this.registry.getForProject(projectId);
    if (terminalIds.length === 0) return [];

    logInfo(`Gracefully killing ${terminalIds.length} terminal(s) for project ${projectId}`);

    // Marked before any shutdown starts: an agent can exit on its own partway
    // through its quit sequence, before the teardown's kill ever runs.
    if (options?.preserveSession) {
      for (const terminalId of terminalIds) {
        const terminal = this.registry.get(terminalId);
        if (terminal) this.sessionPreservingTeardowns.add(terminal);
      }
    }

    const results = await Promise.all(
      terminalIds.map(async (terminalId) => {
        const result = await this.gracefulKillWithinBudget(terminalId, options);
        try {
          onTerminalSettled?.(result);
        } catch (error) {
          // A throwing reporter must not cost the capture it was reporting.
          logError(`Graceful-kill progress report failed for terminal ${terminalId}`, error);
        }
        return result;
      })
    );

    return results;
  }

  /**
   * One terminal's slot in {@link gracefulKillByProject}, capped at
   * GRACEFUL_KILL_TERMINAL_BUDGET_MS.
   *
   * Timing out abandons the wait, not the teardown, and kills on the way out —
   * mirroring the single-terminal timeout in `PtyClient.gracefulKill`. Leaving
   * the kill to the abandoned chain would have been enough to reap the pane
   * eventually, but not before this method returned, and callers read the
   * acknowledged teardown as licence to delete a project's restoration state
   * (#11340). The kill has to have been issued for every terminal by the time
   * the aggregate resolves.
   *
   * Double-killing is not a hazard: `kill` re-reads the registry and no-ops on a
   * terminal that is already gone, and `gracefulShutdown` latches its own
   * teardown, so whichever path lands second does nothing.
   */
  private gracefulKillWithinBudget(
    terminalId: string,
    options?: { preserveSession?: boolean }
  ): Promise<{ id: string; agentSessionId: string | null }> {
    const settled: Promise<{ id: string; agentSessionId: string | null }> = this.gracefulKill(
      terminalId,
      options
    )
      .then(({ sessionId }) => ({ id: terminalId, agentSessionId: sessionId }))
      .catch((error: unknown) => {
        logError(`Failed to graceful-kill terminal ${terminalId}`, error);
        try {
          this.kill(terminalId, "graceful-kill-fallback", options);
        } catch {
          // already dead
        }
        return { id: terminalId, agentSessionId: null };
      });

    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      settled,
      new Promise<{ id: string; agentSessionId: string | null }>((resolve) => {
        timer = setTimeout(() => {
          logWarn(`Graceful kill outran its budget for terminal ${terminalId}; killing`);
          try {
            this.kill(terminalId, "graceful-kill-timeout", options);
          } catch {
            // already dead
          }
          resolve({ id: terminalId, agentSessionId: null });
        }, GRACEFUL_KILL_TERMINAL_BUDGET_MS);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Kill all terminals for a project.
   */
  killByProject(projectId: string): number {
    const terminalIds = this.registry.getForProject(projectId);

    if (terminalIds.length === 0) {
      logDebug(`No terminals to kill for project ${projectId}`);
      return 0;
    }

    logInfo(`Killing ${terminalIds.length} terminal(s) for project ${projectId}`);

    let killed = 0;
    for (const terminalId of terminalIds) {
      try {
        this.kill(terminalId, "project-closed");
        killed++;
      } catch (error) {
        logError(`Failed to kill terminal ${terminalId}`, error);
      }
    }

    logInfo(`Killed ${killed}/${terminalIds.length} terminals`);
    return killed;
  }

  /**
   * Start the process detector for a single terminal.
   * Used by the pty-host deferred-PID retry: on Windows, node-pty reports
   * `pid: 0` during the ConPTY connect() window, so detection is skipped at
   * spawn time and re-triggered here once a real PID resolves. Idempotent —
   * `startProcessDetector()` no-ops if a detector already exists.
   */
  startProcessDetectorForTerminal(id: string): void {
    this.registry.get(id)?.startProcessDetector();
  }

  /**
   * Set activity monitoring tier (active vs background).
   */
  setActivityMonitorTier(
    id: string,
    tier: "active" | "background",
    pollingIntervalMs: number
  ): void {
    const terminal = this.registry.get(id);
    if (terminal) {
      terminal.setActivityMonitorTier(tier, pollingIntervalMs);
    }
  }

  /**
   * Get the current activity tier for a terminal.
   */
  getActivityTier(id: string): "active" | "background" | undefined {
    const terminal = this.registry.get(id);
    return terminal?.getActivityTier();
  }

  /**
   * Clean up all terminals.
   */
  dispose(): void {
    try {
      for (const [_id, terminal] of this.registry.entries()) {
        const terminalInfo = terminal.getInfo();
        if (terminalInfo.launchAgentId) {
          this.agentStateService.emitAgentKilled(terminalInfo, "cleanup");
        }
        terminal.dispose();
      }
    } finally {
      // After the terminals' own dispose flushes, which supersede what they
      // cover. pty-host exits without draining promises, so a session write
      // still in flight (a terminal that exited just before shutdown) lands
      // here or not at all — including one whose terminal already left the
      // registry.
      flushPendingSessionWritesSync();
    }

    this.registry.dispose();
    this.pendingResizes.clear();
    this.streamOffsets.clear();
    this.lifecycleLedger.clear();
    this.removeAllListeners();

    disposeTerminalSerializerService();
  }
}

// Export singleton instance
let ptyManagerInstance: PtyManager | null = null;

export function getPtyManager(): PtyManager {
  if (!ptyManagerInstance) {
    ptyManagerInstance = new PtyManager();
  }
  return ptyManagerInstance;
}

export function disposePtyManager(): void {
  if (ptyManagerInstance) {
    ptyManagerInstance.dispose();
    ptyManagerInstance = null;
  }
}

// Re-export types for external consumers
export type { PtySpawnOptions, TerminalInfo, TerminalSnapshot, PtyManagerEvents };
