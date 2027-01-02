import type { PromptInputProvenance } from "../../../shared/utils/terminalInputProvenance.js";
import type * as pty from "node-pty";
import type { Terminal as HeadlessTerminal } from "@xterm/headless";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type {
  AgentState,
  AgentId,
  ApprovalKind,
  WaitingReason,
} from "../../../shared/types/agent.js";
import type { TerminalCheckResult } from "../../../shared/types/checkResult.js";
import type { TerminalHandback } from "../../../shared/types/handback.js";
import type { PanelKind, PanelTitleMode, ScheduledRunRef } from "../../../shared/types/panel.js";
import type {
  OwnedTypedInput,
  PtyHostSpawnOptions,
  TerminalResizeResult,
} from "../../../shared/types/pty-host.js";
import type { SerializedTerminalSnapshot } from "../../../shared/types/terminal.js";
import { PTY_MIRROR_SCROLLBACK } from "../../../shared/config/scrollback.js";
import type { ProcessDetector } from "../ProcessDetector.js";
import type { HandbackTracker } from "./HandbackTracker.js";
import type { UpdateInstalledObservation } from "../../../shared/types/ipc/agent.js";
import type { UpdateFooterSighting } from "./claudeUpdateObservation.js";

// Re-export PtyHostSpawnOptions as PtySpawnOptions for backward compatibility/internal usage
export type PtySpawnOptions = PtyHostSpawnOptions;

/**
 * TerminalPublicState - JSON-serializable state that can safely cross IPC boundaries.
 * Contains all the "identity" and "observable state" of a terminal, but NO runtime resources.
 * This type should be used for:
 * - State persistence
 * - IPC payloads
 * - External APIs
 *
 * Identity fields follow the canonical model in
 * `docs/architecture/terminal-identity.md`: `detectedAgentId` is live
 * detection, while `launchAgentId` is durable launch affinity until a strong
 * exit signal (`agentState: "exited"` / terminal exit) demotes the terminal.
 */
export interface TerminalPublicState {
  id: string;
  projectId?: string;
  cwd: string;
  shell: string;
  kind?: PanelKind;
  /**
   * Durable launch affinity — the agent this terminal was launched to run.
   * Used to key agent-specific settings, auto-inject commands, and keep
   * restored agent terminals branded until explicit exit.
   */
  launchAgentId?: AgentId;
  /**
   * This PTY backs the Daintree Assistant overlay, not a grid pane. Sealed at
   * spawn so a teardown path can still recognise it from a pre-kill snapshot.
   * See `isAssistantTerminalRecord`.
   */
  isAssistantTerminal?: boolean;
  title?: string;
  titleMode?: PanelTitleMode;
  /** Command submitted immediately after shell spawn, if any. */
  command?: string;
  spawnedAt: number;
  /** Wall-clock timestamp of the first PTY data byte after spawn. */
  firstByteAt?: number;
  /** Wall-clock timestamp when BootDetector first declared boot complete. */
  bootCompleteAt?: number;
  wasKilled?: boolean;
  /**
   * A graceful shutdown is quitting this terminal's agent ahead of the kill
   * that ends it. Set for the attempt's duration only: `wasKilled` takes over
   * once the kill lands.
   */
  gracefullyClosing?: boolean;
  isExited?: boolean;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  /**
   * An agent run started in this PTY and hasn't yet been observed waiting at
   * its prompt or a question (#18014): what it shows may be a startup screen
   * such as a trust prompt, not a turn. Absent once that wait is published.
   */
  promptUnseen?: true;
  /**
   * When `promptUnseen` was last set (#18018). Only an input row read off the
   * screen after this clears it, so a reading made for the run before, however
   * late it arrives, never does.
   */
  promptUnseenAt?: number;
  /**
   * The working agent's screen ends on a menu its CLI opens over a turn it
   * keeps running (#18167), such as Codex's safety-buffering picker. Not a
   * wait, but a line typed now would pick an option, so sends are held.
   * Absent whenever the agent isn't working.
   */
  workingDialogVisible?: true;
  /**
   * Since when the `approval` reading has been held over a screen no running
   * monitor reads as a dialog, such as one closed onto a draft, or one a
   * rebuilt monitor never saw (#18538). Sends stay held, but an Enter now
   * isn't reported as one on a dialog. Cleared by a dialog read after it, or
   * when the reading moves.
   */
  approvalHeldSince?: number;
  /**
   * When the visible content last changed, ignoring recognised spinner and
   * timer redraws (#12428). Absent until a change has been observed.
   */
  lastOutputChangeAt?: number;
  traceId?: string;
  analysisEnabled: boolean;
  lastInputTime: number;
  /**
   * Last raw input that could have put text in the composer (#12491): typing,
   * pasting, staging, or a submitted body left there when its send was
   * withdrawn before the Enter. Unlike `lastInputTime` it ignores the submit
   * lane's own completed writes and the focus, mouse and query reports xterm
   * sends by itself, so a click on the pane does not read as a draft.
   */
  lastTypedInputAt?: number;
  /**
   * The last of that input written for an assistant, and whose (#16094), so
   * its own keys needn't read as a person's on its next call.
   */
  lastOwnedInput?: OwnedTypedInput;
  /**
   * The last of that input anyone but `lastOwnedInput`'s owner wrote: a
   * person's, or another assistant's once a different one wrote after it.
   * Kept apart rather than inferred from the owner's stamp, so a key typed
   * between an assistant's check and its write is never filed under its own.
   */
  lastForeignInputAt?: number;
  /**
   * The last input the agent could have taken as a prompt written for an
   * assistant, and whose (#16187): typed anywhere but an approval dialog, or
   * a submission. Filed when it arrives, from the state then.
   */
  lastOwnedPromptInput?: OwnedTypedInput;
  /** The last of that input anyone but `lastOwnedPromptInput`'s owner wrote. */
  lastForeignPromptInputAt?: number;
  /** The same two, leaving out prompts an assistant had held for the agent (#18554). */
  unheldPromptInput?: PromptInputProvenance;
  lastOutputTime: number;
  lastCheckTime: number;
  /**
   * Live detected identity — the agent currently running in this PTY. The ONE
   * field that drives chrome. Cleared when the detected agent exits.
   * Not persisted. See `docs/architecture/terminal-identity.md`.
   */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, python, etc.). Cleared when the process exits. */
  detectedProcessIconId?: string;
  /**
   * Sticky live-session flag. True once runtime detection fires in this session,
   * even if no agent is currently detected. Not persisted.
   */
  everDetectedAgent?: boolean;
  /**
   * How many times a new agent session has been observed taking over this PTY
   * after a prior one exited — the `respawn` the detector already fires when a
   * user relaunches a CLI in the shell their last agent left behind (#12535).
   *
   * `spawnedAt` is the PTY generation, so it cannot move for a relaunch inside
   * an unchanged PTY; neither can `ptyPid` or `restartCount`. This counts the
   * boundaries the detector did see, which is what lets a queued request tell
   * the session it bound to from its successor. It is an observation, not proof
   * of process identity: a relaunch the detector never classified is still
   * invisible here. Zero is a real reading — no respawn observed in this PTY
   * generation — not "unknown". Reset with the record when the PTY is replaced.
   */
  agentIncarnation: number;
  restartCount: number;
  isTrashed?: boolean;
  trashExpiresAt?: number;
  /** Current activity tier: "active" (foreground) or "background" (project switched away) */
  activityTier?: "active" | "background";
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /** Captured agent session ID from graceful shutdown */
  agentSessionId?: string;
  /**
   * `agentSessionId` was written by a graceful-shutdown scrape, not carried in
   * from launch. A restored `codex resume <id>` pane holds its id from the
   * start, so the id alone can't say the teardown observed anything (#13226).
   */
  sessionIdCapturedAtTeardown?: boolean;
  /**
   * The Claude Code store this terminal's launch env names, resolved once at
   * spawn (#16269). Absent when the env names one that can't be resolved.
   */
  claudeConfigDir?: string;
  /**
   * The Codex home this terminal's launch env names, resolved once at spawn
   * (#17318). Absent when the env names one that can't be resolved.
   */
  codexHome?: string;
  /** Process-level flags captured at launch time (e.g. --dangerously-skip-permissions) */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /** The scheduled run this terminal was launched for (#15977). */
  scheduledRun?: ScheduledRunRef;
  /** Resolved argv passed to pty.spawn() at launch time (for diagnostics) */
  spawnArgs?: string[];
  /** Exit code from the PTY process (set on any exit, preserved or not) */
  exitCode?: number;
  /** Raw OS signal number that terminated the PTY process, when applicable. */
  exitSignal?: number;
  /**
   * Parsed test/lint/build result from the most recently observed check
   * summary (issue #10682). Best-effort, not an authoritative exit code — see
   * `TerminalCheckResult`. Updated in `AgentStateService` on settling
   * transitions; ephemeral (not persisted).
   */
  lastCheckResult?: TerminalCheckResult;
  /**
   * The most recent handback marker seen for a request this terminal held
   * (#12488). Set in `AgentStateService` at a settle out of `working`; cleared
   * on respawn and when a later submission reaches the pty (#13128);
   * ephemeral (not persisted). An observation of printed text, not
   * a completion verdict — see `TerminalHandback`.
   */
  lastHandback?: TerminalHandback;
  /**
   * `lastHandback` was observed from output before any state change carried
   * it, so the next settle publishes it to the renderer.
   */
  lastHandbackUnpublished?: boolean;
  /**
   * When this pane last showed an agent's usage-limit banner, kept until its
   * agent works again (#16136): work that lasts past a hold after the banner
   * and doesn't end on an error. The rate-limit chip forgets after a window;
   * this is what an account switch lists. Set in `TerminalProcess` on each
   * appearance, cleared in `AgentStateService`; ephemeral (not persisted).
   */
  usageLimitObservedAt?: number;
  /**
   * Claude Code's "Update installed" footer as this pane showed it (#17905).
   * Kept while its run lives, on screen or not, and cleared when the run ends
   * or changes; set and cleared only through `claudeUpdateObservation.ts`.
   * Ephemeral (not persisted).
   */
  updateInstalled?: UpdateInstalledObservation;
  /** Worktree the terminal was spawned in; used when persisting agent session history */
  worktreeId?: string;
  /** Last non-useless title observed from xterm OSC updates (renderer-synced) */
  lastObservedTitle?: string;
  /** Currently active preset ID (updated on each fallback hop). */
  agentPresetId?: string;
  /** Preset brand color captured at launch time. */
  agentPresetColor?: string;
  /** User-originally-selected preset ID; immutable across fallback hops. */
  originalAgentPresetId?: string;
  /** The account the launch runs on (#16040), named by a session the run captures (#18191). */
  agentAccountId?: string;
  /** The folder that account's launch env named, set only beside `agentAccountId` (#18598). */
  agentAccountDir?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Fallback hops taken from the original preset, as the launch said (#17909). */
  fallbackChainIndex?: number;
  /**
   * Launch generation adopted from Main's lifecycle ledger at spawn. Echoed on
   * `agent-session-captured` so Main can journal exactly-once per incarnation.
   */
  launchGeneration?: number;
}

/**
 * TerminalRuntime - Internal runtime resources that should NEVER cross IPC boundaries.
 * These are Node.js/native objects that cannot be serialized.
 * This type is private to the PTY host layer.
 */
export interface TerminalRuntime {
  ptyProcess: pty.IPty;
  headlessTerminal?: HeadlessTerminal;
  serializeAddon?: SerializeAddon;
  processDetector?: ProcessDetector;
  semanticBuffer: string[];
}

/**
 * TerminalInfo - Combined interface for backward compatibility.
 * New code should prefer using TerminalPublicState + TerminalRuntime separately.
 *
 * @deprecated Access public state via TerminalProcess.getPublicState() and
 * runtime resources via TerminalProcess methods (getPid(), write(), etc.)
 */
export interface TerminalInfo extends TerminalPublicState {
  /** Placed in no project on purpose (#17926): its cwd never makes it a project's. */
  unplaced?: true;
  /**
   * An agent detected here had its views drop display modes the host mirror
   * keeps (#18369), so the mirror may not match them for the rest of the PTY.
   */
  everBlockedDisplayModes?: true;
  // Runtime resources - access via TerminalProcess methods instead
  /** @deprecated Use TerminalProcess.getPtyProcess() internally */
  ptyProcess: pty.IPty;
  /** @deprecated Use TerminalProcess.getHeadlessTerminal() */
  headlessTerminal?: HeadlessTerminal;
  /** @deprecated Use TerminalProcess.getSerializeAddon() */
  serializeAddon?: SerializeAddon;
  /** @deprecated Internal to TerminalProcess */
  processDetector?: ProcessDetector;
  /** @deprecated Use TerminalProcess.getSemanticBuffer() */
  semanticBuffer: string[];
  /**
   * Runtime-only hysteresis bookkeeping. Timestamp (`performance.now()`) until which
   * opposite-direction low-confidence transitions are suppressed after a
   * recent high-confidence transition. Not persisted, not crossed over IPC.
   * See `AgentStateService` for the suppression policy.
   */
  hysteresisLockedUntil?: number;
  /**
   * Runtime-only handback requests (#12488), absent until something on this
   * terminal asks for one. Not persisted, not crossed over IPC.
   */
  handbackTracker?: HandbackTracker;
  /**
   * What the update-footer observer remembers between frames (#17905).
   * Runtime-only; not persisted, not crossed over IPC.
   */
  updateFooterSighting?: UpdateFooterSighting;
  /**
   * Final serialized buffer captured when a preserved terminal exits and its
   * headless xterm is disposed to reclaim memory. Served by
   * `serializeTerminal`/`serializeTerminalAsync` in place of the live buffer.
   * Carries the grid it was captured at, because the headless mirror that could
   * otherwise answer that question is disposed the moment this is assigned and
   * replaying at the wrong width is unrepairable (#11552). Runtime-only; not
   * persisted, not crossed over IPC.
   */
  preservedSnapshot?: SerializedTerminalSnapshot;
  /**
   * Wall-clock timestamp (`Date.now()`) captured when `preservedSnapshot` is
   * assigned. Drives oldest-first eviction in
   * `TerminalRegistry.evictPreservedSnapshots` (issue #10839). Runtime-only;
   * not persisted, not crossed over IPC.
   */
  preservedAt?: number;
  /**
   * Wall-clock timestamp (`Date.now()`) of the last time `preservedSnapshot`
   * was served by `serializeTerminal`/`serializeTerminalAsync`. Set/updated only
   * on an actual serve (a real view) — deliberately NOT seeded at capture, so a
   * just-exited snapshot stays `undefined` until something serializes it. That
   * fresh ≠ viewed distinction is what stops a burst of freshly-captured
   * snapshots from masquerading as recently-accessed and evading eviction.
   * Guards a currently-viewed snapshot from eviction within
   * `PRESERVED_SNAPSHOT_RECENT_ACCESS_GUARD_MS`. Runtime-only; not persisted,
   * not crossed over IPC.
   */
  preservedSnapshotLastAccessedAt?: number;
  /**
   * Monotonic count of buffer mutations: PTY output chunks (bumped at the
   * pty-host routing site), resize reflows, and the preserved-snapshot
   * capture. Runtime-only; not persisted, not crossed over IPC. Read by
   * SessionSnapshotter (via SessionSnapshotterHost.contentEpoch) as the dirty
   * check that skips re-serializing an unchanged buffer on event-driven flush.
   */
  contentEpoch: number;
  /**
   * Headless xterm writes issued but whose parse callback hasn't fired yet.
   * Runtime-only. Vestigial: the only reader was the wake serialize path,
   * removed with the hibernation/wake teardown — kept as a write-only counter
   * (the same write callback also drives `noteAgentOutputActivity`).
   */
  pendingHeadlessWrites?: number;
}

/** Per-chunk delivery hints from the pty-host; see {@link PtyManagerEvents.data}. */
export interface PtyDataRouting {
  portDeliveredWebContentsIds?: number[];
  portRecoveryWebContentsId?: number;
  /** The host answers this chunk's queries; its views only what it can't (#18367). */
  hostAnswers?: true;
}

export interface PtyManagerEvents {
  /**
   * `routing` is present only when the chunk needs more than a project-scoped
   * broadcast (#12557):
   *
   * - `portDeliveredWebContentsIds` — the host kept the IPC fallback open for a
   *   view that holds no MessagePort, so these views already have the chunk and
   *   must be dropped from the fan-out.
   * - `portRecoveryWebContentsId` — this view's port threw mid-flush and every
   *   other destination already has the chunk, so it goes to that view alone.
   *
   * Both are WebContents ids the host echoes back from the `connect-port` that
   * brokered the connection, so they name the actual recipient even when the
   * window's holder has changed since the chunk was sent.
   */
  /**
   * `streamEnd` is the chunk's end offset in the terminal's renderer-bound
   * stream (TerminalProcessCallbacks.emitData), carried to the renderer so a
   * live snapshot restore can fence off chunks it already contains (#12791).
   */
  data: (
    id: string,
    data: string | Uint8Array,
    routing?: PtyDataRouting,
    streamEnd?: number
  ) => void;
  /** A window's renderer MessagePort connection was torn down in the host (#12557). */
  "port-disconnected": (windowId: number, reason: string, holderWebContentsId?: number) => void;
  /**
   * `preserveSession` marks an exit caused by a session-preserving project
   * teardown (sleep, hibernation, idle close, quit, relocation): the pane is
   * coming back on reopen, so the renderer keeps it in the layout.
   */
  exit: (
    id: string,
    exitCode: number,
    signal?: number,
    launchGeneration?: number,
    preserveSession?: boolean,
    /** The exiting incarnation's `TerminalInfo.spawnedAt`. */
    spawnedAt?: number,
    /** The registry keeps the entry past the exit, for its final screen and scrollback. */
    preserved?: boolean
  ) => void;
  /**
   * The exit of an incarnation a same-id respawn already replaced: its facts
   * only. Nothing keyed by the id may act on it, since the id is the successor's.
   */
  "superseded-exit": (
    id: string,
    exitCode: number,
    signal: number | undefined,
    launchGeneration: number | undefined,
    spawnedAt: number
  ) => void;
  error: (id: string, error: string) => void;
  "resize-result": (id: string, result: TerminalResizeResult) => void;
  /** The registry dropped the terminal's entry, whatever removed it. */
  "terminal-removed": (id: string) => void;
}

/**
 * Why a TerminalProcess transitioned out of `alive`. Used by `teardown()` to
 * route observers (forensics, fallback classifier, agent state machine) and
 * to derive the IPC-visible `wasKilled` flag.
 *
 * - `kill`: explicit `kill()` call (user action, registry cleanup).
 * - `graceful-shutdown`: `gracefulShutdown()` finished and routed through
 *   `kill()` to capture the agent session ID before tearing down.
 * - `dispose`: `dispose()` called without a prior PTY exit — typically LRU
 *   eviction or app shutdown. SIGKILL is sent immediately.
 * - `natural`: the underlying PTY emitted `onExit` on its own (clean exit,
 *   crash, or external signal).
 */
export type ExitReason = "kill" | "graceful-shutdown" | "dispose" | "natural";

/**
 * Explicit lifecycle for a `TerminalProcess`. Replaces the previous trio of
 * implicit booleans (`wasKilled`, `isExited`, `exitCode`) with a single
 * discriminated union so every code path that gates on lifecycle state can
 * narrow on a single field.
 *
 * Transition graph:
 * ```
 *   alive ──► shutting-down ──► exited
 *     │           │               │
 *     │           ▼               ▼
 *     └───────► disposed ◄────────┘
 * ```
 *
 * `alive` is the initial state — the PTY is passed live to the constructor.
 * `shutting-down` is set the moment `teardown(reason)` begins (kill, dispose,
 * or natural exit). `exited` is the preserve-on-exit terminal state for
 * agents that exited cleanly; the headless buffer is retained so the user
 * can inspect output. `disposed` is the final state — headless buffer torn
 * down, PTY descendants killed.
 *
 * The `wasKilled` and `isExited` fields on `TerminalPublicState` remain in
 * the IPC contract for backward compatibility and are derived from this
 * state in `getPublicState()`.
 */
export type PtyState =
  | { readonly kind: "alive" }
  | { readonly kind: "shutting-down"; readonly reason: ExitReason }
  | {
      readonly kind: "exited";
      readonly code: number;
      readonly signal?: number;
      readonly reason: ExitReason;
    }
  | { readonly kind: "disposed"; readonly reason: ExitReason };

export interface TerminalSnapshot {
  id: string;
  lines: string[];
  lastInputTime: number;
  lastOutputTime: number;
  lastCheckTime: number;
  kind?: PanelKind;
  /** Launch hint — agent this terminal was launched to run. Not identity. */
  launchAgentId?: AgentId;
  agentState?: AgentState;
  lastStateChange?: number;
  spawnedAt: number;
}

export const OUTPUT_BUFFER_SIZE = 2000;
export const SEMANTIC_BUFFER_MAX_LINES = 50;
export const SEMANTIC_BUFFER_MAX_LINE_LENGTH = 1000;
/** Appended where a semantic-buffer line was cut; the text beyond it is gone. */
export const SEMANTIC_BUFFER_TRUNCATION_MARKER = "... [truncated]";
export const SEMANTIC_FLUSH_INTERVAL_MS = 100;

// Scrollback configuration
// Agent headless-mirror scrollback (launch hint or runtime promotion). This is
// the pty-host analysis mirror, and every renderer restore (project-view
// eviction, cold switch, app restart, poisoned-terminal rebuild) replays from
// it, so the renderer agent ceiling (AGENT_POLICY in src/utils/scrollbackConfig.ts)
// is pinned to the same shared constant: a warm terminal and a restored one show
// the same history. Plain shells start at PLAIN_SHELL_SCROLLBACK_MAX, the most
// their renderer can keep, and grow to this on promotion (#14216). Raising it
// needs a pty-host memory review (~12 bytes/cell per agent terminal) and a
// re-check of the persisted-snapshot size limit.
export const DEFAULT_SCROLLBACK = PTY_MIRROR_SCROLLBACK;

// Preserved-snapshot eviction (issue #10839)
// Agent terminals that exit cleanly retain their full serialized scrollback
// (~1–4MB each) in memory so the user can reopen and inspect the session. They
// are otherwise removed only on explicit trash/kill or project close, so within
// an open project they accumulate without bound. Cap the in-memory count and
// evict oldest-first; worst-case heap ceiling is ~20 × ~4MB ≈ 80MB.
export const MAX_PRESERVED_TERMINAL_SNAPSHOTS = 20;
// A preserved snapshot served (or freshly captured) within this window is
// treated as currently-viewed and skipped by eviction even when over the cap,
// so a snapshot the user is actively inspecting never vanishes mid-view.
export const PRESERVED_SNAPSHOT_RECENT_ACCESS_GUARD_MS = 5 * 60 * 1000; // 5 min

export { TRASH_TTL_MS } from "../../../shared/config/trash.js";

// Graceful shutdown configuration
//
// Total per-terminal budget for the quit signal plus the session-id scrape.
// Raised from 2500ms for the gated Ctrl-C escalation (#11851), which spends
// part of its budget waiting for the agent's confirm-to-quit footer between
// presses before the resume hint can even arrive (measured at 0.76-1.16s).
//
// The real ceiling is PROJECT_GRACEFUL_KILL_TIMEOUT_MS (4000ms) in
// `electron/lifecycle/shutdown.ts`. A terminal that outlives it no longer costs
// its project the captures that did land — the host streams each one as it
// settles (#12180) — but it still costs its own. The host's aggregate is capped
// at GRACEFUL_KILL_TERMINAL_BUDGET_MS below, so 750ms of that 4000ms is left for
// the PtyClient RPC round-trip on either side of this window. Both layers are
// `Promise.all` (terminals within a project, projects within the quit), so this
// budget is parallel, not additive: ten terminals cost one terminal's wall
// clock, not ten. Raise it only against that 4000ms number, and only with the
// RPC round-trip still covered.
export const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 3000;

// Outer bound on one terminal's slot in `PtyManager.gracefulKillByProject`.
// `gracefulShutdown` already stops itself at the budget above, so this only
// catches a teardown that drifts past its own timer — the pty-host's event loop
// is at its most contended during a quit, when every terminal escalates at
// once. Without it one drifting pane holds the project's whole `Promise.all`
// open, and every sibling's already-captured id with it (#12180).
//
// 250ms above the inner budget: enough that a merely late scrape still lands,
// while the aggregate stays under the per-project race in `electron/lifecycle/
// shutdown.ts` with its RPC round-trip still covered.
export const GRACEFUL_KILL_TERMINAL_BUDGET_MS = GRACEFUL_SHUTDOWN_TIMEOUT_MS + 250;
export const GRACEFUL_SHUTDOWN_BUFFER_SIZE = 8 * 1024;

/**
 * One graceful-shutdown capture window (#12432), handed out by the pty-host
 * that owns the terminal's pause holds. While open, those holds no longer stop
 * the PTY's reads — the quit handshake needs the output — and `shouldDiscard`
 * names the chunks they would still have kept unread.
 */
export interface GracefulCaptureLease {
  shouldDiscard(data: string | Uint8Array): boolean;
  close(): void;
}

export interface GracefulCaptureHost {
  /** Null when there is nothing to exempt, or a window is already open. */
  open(terminalId: string): GracefulCaptureLease | null;
}
// Delay between writing the input-clear prelude and the quit command. Without this gap,
// the target CLI's async event loop can drop or corrupt the quit command bytes under load.
export const GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS = 100;

// IPC Flow Control Configuration
// 3MB ceiling gives Claude Code completions, diffs, and tool outputs comfortable
// headroom — real bursts land in the low-single-digit MB range, and a tighter cap
// triggers backpressure during normal renderer micro-stalls and produces visible
// output freezes. 67/33 hysteresis makes the drain window ~1MB (vs ~1.5MB at 75/25),
// so the PTY resumes faster after a burst. Renderer watermarks (128KB high / 32KB
// low in TerminalOutputIngestService) are a separate layer and unchanged — the IPC
// queue is the burst absorber, the renderer watermarks throttle xterm consumption.
export const IPC_MAX_QUEUE_BYTES = 3 * 1024 * 1024; // 3MB max per terminal
export const IPC_HIGH_WATERMARK_PERCENT = 67; // Pause PTY at 67% full (~2MB)
export const IPC_LOW_WATERMARK_PERCENT = 33; // Resume PTY when drops to 33% (~1MB)
// Force resume after 10s. The renderer drain loop (not PTY I/O — that runs in a
// UtilityProcess unaffected by renderer throttling) is subject to Chromium 146's
// tiered background-throttling policies the moment the document is hidden or fully
// occluded:
//   - BackgroundTimerThrottling: setTimeout/setInterval clamped to 1Hz immediately.
//   - requestAnimationFrame: suspended entirely (0Hz) while the document is hidden.
//   - IntensiveWakeUpThrottling: escalates wakeups to 1/minute. With
//     QuickIntensiveWakeUpThrottlingAfterLoading default-on in Chromium 146,
//     this engages at the 60s-hidden mark for fully-loaded pages (the baseline
//     without that flag is 5min).
// 10s keeps the forced resume comfortably below the 60s IntensiveWakeUpThrottling
// boundary: it fires the drain while still only under 1Hz BackgroundTimerThrottling,
// before the far worse 1/minute intensive throttle can engage. Without it, a paused
// PTY left untouched past 60s could go a full minute between drain ticks and freeze
// visibly. (history: #3508, #4682, #4683)
export const IPC_MAX_PAUSE_MS = 10000;

// Aggregate (per-queue-manager) ceiling across ALL terminals. The per-terminal
// cap alone lets a simultaneous N-agent burst put N x ~2MB in flight to one
// renderer window before any PTY pauses — bytes that land in the receiving
// renderer's queues, outside the pty-host budget the ResourceGovernor watches.
// 16MB mirrors FUTURE_SAB_MAX_TOTAL_PENDING_BYTES (the dual per-terminal +
// total cap the SAB skeleton was designed with); 50% hysteresis gives a wide
// drain window so the aggregate gate doesn't flap under multi-agent load.
// Producers paused by the aggregate gate resume via the same ack-driven
// tryResume path (swept when the aggregate crosses back below the low
// watermark) and stay bounded by the IPC_MAX_PAUSE_MS safety timeout.
export const IPC_TOTAL_QUEUE_HIGH_WATERMARK_BYTES = 16 * 1024 * 1024;
export const IPC_TOTAL_QUEUE_LOW_WATERMARK_BYTES = 8 * 1024 * 1024;

// Unacked IPC bytes a terminal may have in flight to views that are all cached
// (its project is on screen in no window). These copies never pause the PTY: a
// hidden renderer drains on throttled timers or not at all, so pausing would
// hold the agent in back-to-back IPC_MAX_PAUSE_MS cycles (#16497). Past this
// budget the host skips the copy and the pane repaints from the host snapshot
// when its view returns. Tracked apart from the primary ledger and the
// aggregate gate (IpcQueueManager.addHiddenBytes), and held at the low
// watermark so a revealed view has at most ~1MB per terminal left to parse.
export const IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES = Math.floor(
  (IPC_MAX_QUEUE_BYTES * IPC_LOW_WATERMARK_PERCENT) / 100
);

// MessagePort adaptive batching configuration
export const PORT_BATCH_THRESHOLD_BYTES = 64 * 1024; // 64KB — sync-flush when buffered data exceeds this
export const PORT_BATCH_THROUGHPUT_DELAY_MS = 16; // ~60Hz frame — setTimeout window in throughput mode
// Output arriving within this window of the last renderer write is treated as
// keystroke echo: the batcher swaps its throughput timer for an immediate so
// typing into a flooding terminal isn't delayed by the 16ms batch window.
export const PORT_BATCH_INTERACTIVE_INPUT_WINDOW_MS = 50;
// Longer tail for the same signal: output within this window of the terminal's
// last input keeps the base 16ms batch window even when the resource profile
// has stretched it (efficiency: 40ms). This is the terminal-scoped form of the
// old global "no efficiency while scrolling" override — a mouse-reporting TUI's
// redraws after a wheel report often land past the 50ms echo window (#12518).
// Matches the renderer's input/wheel BURST decay, so both sides agree on when
// an interaction is over.
export const PORT_BATCH_RECENT_INPUT_WINDOW_MS = 1000;
