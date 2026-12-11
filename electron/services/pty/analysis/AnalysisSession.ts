import type { Terminal as HeadlessTerminalType, IMarker } from "@xterm/headless";
import headless from "@xterm/headless";
const { Terminal: HeadlessTerminal } = headless;
import serialize, { type SerializeAddon as SerializeAddonType } from "@xterm/addon-serialize";
const { SerializeAddon } = serialize;
import unicode11 from "@xterm/addon-unicode11";
const { Unicode11Addon } = unicode11;

import { getEffectiveAgentConfig } from "../../../../shared/config/agentRegistry.js";
import { applyXtermReflowFastpath } from "../../../../shared/utils/xtermReflowFastpath.js";
import { PartialEscapeTracker } from "../../../../shared/utils/terminalPartialEscapeTail.js";
import type { AgentState } from "../../../../shared/types/agent.js";
import { ActivityMonitor, type ProcessStateValidator } from "../../ActivityMonitor.js";
import { buildActivityMonitorOptions, buildPatternConfig } from "../terminalActivityPatterns.js";
import { installRendererReplyParity, type RendererReplyParity } from "./rendererReplyParity.js";
import { installTitleTap, type TitleTap } from "./titleTap.js";
import { trackMouseEncoding, withMouseEncoding } from "./mouseEncoding.js";
import { withCursorAfterScrollRegion } from "./snapshotCursor.js";
import { forEachReplySegment, ReplyTagQueue, type ReplyTagSegments } from "./replyTags.js";
import { Osc94Parser } from "../Osc94Parser.js";
import { ParseBarrier, SubmissionCaptureHost } from "../SubmissionOutputCapture.js";
import { SynchronizedFrameDetector } from "../SynchronizedFrameDetector.js";
import { HistoryMarks } from "./historyMarks.js";
import {
  applySessionRestore,
  mirrorNeedsResize,
  mirrorParkedOffGrid,
  mirrorReplayInFlight,
  readSessionRestore,
  resizeMirror,
} from "../terminalSessionPersistence.js";
import {
  measureVisibleContentDelta,
  type VisibleContentSnapshot,
} from "../SustainedChangeTracker.js";
import {
  AGENT_OUTPUT_ACTIVITY_LINE_COUNT,
  AgentActivityTemperature,
} from "../AgentActivityTemperature.js";
import {
  readCursorLine,
  readLastNLines,
  readVisibleActivityLines,
  readViewportNonEmptyLines,
  ViewportSnapshotCache,
} from "./headlessViewport.js";
import { mayHaveEvictedHistory, withHistoryExtent } from "./historyEviction.js";
import type {
  AnalysisCreateSpec,
  AnalysisFinalSnapshot,
  AnalysisMonitorStartSpec,
  WorkerToHostMessage,
} from "../analysisWorkerProtocol.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
  SnapshotContinuation,
} from "../../../../shared/types/terminal.js";

// Mirrors AGENT_OUTPUT_NOTE_MIN_INTERVAL_MS in TerminalProcess: floor between
// agent-output content comparisons.
const AGENT_OUTPUT_NOTE_MIN_INTERVAL_MS = 50;
// Trailing-edge throttle on the viewport digest pushed to the host (serves
// IdentityWatcher's sync reads; its own poll cadence is 200ms). The digest is
// also this path's output-progress sample, so it mirrors
// OUTPUT_PROGRESS_SAMPLE_MS, which sizes a submission's post-Enter margin.
const VIEWPORT_DIGEST_THROTTLE_MS = 200;
// Flow-control ack batching: a `data-ack` is emitted once this much data-
// message payload has parsed, or on a trailing timer so a quiet tail still
// drains the host's outstanding counter. Exported for tests.
export const ANALYSIS_ACK_FLUSH_BYTES = 256 * 1024;
export const ANALYSIS_ACK_FLUSH_INTERVAL_MS = 100;

type Emit = (msg: WorkerToHostMessage) => void;

/**
 * Worker-side per-terminal analysis stack: headless xterm mirror, serialize
 * addon, ActivityMonitor, OSC 9;4 tap, synchronized-frame detector, and the
 * agent-output temperature tracker. One instance per terminal slot; assembled
 * from the same modules the in-thread path uses so behavior stays aligned.
 */
export class AnalysisSession {
  private readonly terminalId: string;
  private readonly spawnedAt: number;
  // Slot generation this session belongs to; stamped onto every data-ack so
  // the host can discard acks from a superseded generation.
  private epoch: number;
  private readonly emit: Emit;

  private headlessTerminal: HeadlessTerminalType | null;
  private serializeAddon: SerializeAddonType | null;
  private frameDetector: SynchronizedFrameDetector | null = null;
  private replyParity: RendererReplyParity | null;
  private titleTap: TitleTap | null;
  private readonly replyTags = new ReplyTagQueue();
  private restoreBannerStart: IMarker | null = null;
  private restoreBannerEnd: IMarker | null = null;

  private monitor: ActivityMonitor | null = null;
  private readonly osc94Parser: Osc94Parser;
  // Shared by the monitor's polling cycle and noteAgentOutputActivity so the
  // full-viewport extract+hash runs once per parse, not once per consumer per
  // tick (PERF-035).
  private readonly viewportSnapshotCache = new ViewportSnapshotCache();
  // Fed from parse callbacks, so it tracks what the mirror has parsed rather
  // than what has merely been queued to it.
  private readonly parserTail = new PartialEscapeTracker();
  private readonly historyMarks = new HistoryMarks();
  // Sticky: rows a mirror dropped never come back, whatever its cap does later.
  private historyEvicted = false;
  // A freed mirror never calls a queued drain back.
  private readonly pendingHistoryReads = new Set<(value: null) => void>();

  // Host-pushed mirrors (refreshed per data chunk + on out-of-band pushes).
  private agentLive = false;
  private agentState: AgentState | undefined;
  private processState = { hasActiveChildren: true, cpuUsage: 0 };

  // Agent-output temperature tracker (mirrors TerminalProcess's
  // noteAgentOutputActivity machinery).
  private readonly agentOutputTemperature = new AgentActivityTemperature();
  private agentOutputContentSnapshot: VisibleContentSnapshot | undefined;
  private lastAgentOutputNoteAt = Number.NEGATIVE_INFINITY;
  private agentOutputNoteTimer: NodeJS.Timeout | null = null;

  private digestTimer: NodeJS.Timeout | null = null;
  private reportedBracketedPasteMode = false;
  private pendingAckBytes = 0;
  private ackTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private readonly submissionCaptures: SubmissionCaptureHost;
  private readonly parseBarrier = new ParseBarrier();
  private pendingRestore: { bracketedPasteMode: boolean } | null;

  constructor(spec: AnalysisCreateSpec, emit: Emit) {
    this.terminalId = spec.terminalId;
    this.spawnedAt = spec.spawnedAt;
    this.epoch = spec.epoch;
    this.emit = emit;
    this.submissionCaptures = new SubmissionCaptureHost((captureId, output) =>
      this.emit({ type: "submission-capture", terminalId: this.terminalId, captureId, output })
    );

    const terminal = new HeadlessTerminal({
      cols: spec.cols,
      rows: spec.rows,
      scrollback: spec.scrollback,
      allowProposedApi: true,
    });
    applyXtermReflowFastpath(terminal);
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    const serializeAddon = new SerializeAddon();
    terminal.loadAddon(serializeAddon);
    this.headlessTerminal = terminal;
    this.serializeAddon = serializeAddon;
    this.viewportSnapshotCache.attach(terminal);
    // Before anything is written, so the first query parsed has its reply.
    this.replyParity = installRendererReplyParity(
      terminal,
      (data) =>
        this.emit({
          type: "reply-candidate",
          terminalId: this.terminalId,
          data,
          epoch: this.epoch,
          spawnedAt: this.spawnedAt,
          replyTag: this.replyTags.current,
        }),
      { isOffGrid: () => mirrorParkedOffGrid(terminal) }
    );
    this.titleTap = installTitleTap(terminal, (title) =>
      this.emit({
        type: "title",
        terminalId: this.terminalId,
        title,
        epoch: this.epoch,
        spawnedAt: this.spawnedAt,
      })
    );
    trackMouseEncoding(terminal);

    this.osc94Parser = new Osc94Parser({
      onWorking: (now) => this.monitor?.onOscProgressWorking(now),
      onIdle: (now) => this.monitor?.onOscProgressIdle(now),
    });

    // A restore seeds the paste mode after its replay instead, whose parser
    // reset would otherwise clear it.
    this.pendingRestore = spec.restore ? { bracketedPasteMode: !!spec.bracketedPasteMode } : null;
    if (!spec.restore && spec.bracketedPasteMode) this.feedPrelude("\x1b[?2004h");
  }

  /**
   * Replay the persisted session the spec asked for, reading it off disk
   * without blocking this worker's other terminals. Undefined when no restore
   * was asked for. The runtime holds this terminal's later messages until the
   * promise settles, so live output never parses ahead of the restored screen.
   */
  restorePersistedSession(): Promise<void> | undefined {
    const pending = this.pendingRestore;
    if (!pending) return undefined;
    this.pendingRestore = null;
    return readSessionRestore(this.terminalId).then((payload) => {
      const terminal = this.headlessTerminal;
      if (this.disposed || !terminal) return;
      if (payload) {
        const restore = () => applySessionRestore(terminal, this.terminalId, payload);
        const replay = () =>
          this.replyParity ? this.replyParity.withholdDuring(restore) : restore();
        const result = this.titleTap ? this.titleTap.withholdDuring(replay) : replay();
        if (result.restored) {
          this.restoreBannerStart = result.bannerStartMarker;
          this.restoreBannerEnd = result.bannerEndMarker;
          this.scheduleDigest();
        }
      }
      if (pending.bracketedPasteMode) this.feedPrelude("\x1b[?2004h");
    });
  }

  feedChunk(
    data: string,
    flags: { agentLive: boolean; agentState?: AgentState },
    epoch?: number,
    replyTags?: ReplyTagSegments
  ): void {
    if (this.disposed || !this.headlessTerminal) return;
    // Data always belongs to this session's create-generation, but track the
    // per-message epoch defensively so acks always echo the live generation.
    if (epoch !== undefined) this.epoch = epoch;
    const now = Date.now();
    this.agentLive = flags.agentLive;
    this.agentState = flags.agentState;

    this.osc94Parser.feed(data, now);

    this.monitor?.onData(data);

    const parsed = this.parseBarrier.noteFed();
    this.writeTagged(this.headlessTerminal, data, replyTags, () => {
      this.parserTail.feed(data);
      this.monitor?.noteParsed();
      // xterm's onRender event fires before this callback and invalidates only
      // the viewport rows the parser changed, so the activity read below is
      // fresh without forcing every unchanged row through comparison again.
      this.noteProcessed(data.length);
      this.noteAgentOutputActivity();
      this.submissionCaptures.sync();
      parsed();
      this.scheduleDigest();
    });
  }

  feedPrelude(data: string, replyTag?: number): void {
    if (this.disposed || !this.headlessTerminal) return;
    const parsed = this.parseBarrier.noteFed();
    this.writeTagged(
      this.headlessTerminal,
      data,
      replyTag === undefined ? undefined : [data.length, replyTag],
      () => {
        this.parserTail.feed(data);
        this.submissionCaptures.sync();
        parsed();
        this.scheduleDigest();
      }
    );
  }

  /**
   * Start a submission's output capture (#16210) once everything fed before
   * this message has parsed, and before anything fed after it.
   */
  startSubmissionCapture(captureId: number, text: string): void {
    const terminal = this.headlessTerminal;
    if (this.disposed || !terminal) return;
    this.parseBarrier.after(() => {
      if (!this.disposed && this.headlessTerminal === terminal) {
        this.submissionCaptures.start(terminal, captureId, text);
      }
    });
  }

  closeSubmissionCapture(): void {
    if (this.disposed) return;
    this.parseBarrier.after(() => {
      if (!this.disposed) this.submissionCaptures.close();
    });
  }

  resize(cols: number, rows: number): void {
    if (this.disposed || !this.headlessTerminal) return;
    try {
      // Parked, not applied, while a session replay owns the grid — the replay
      // reflows to this geometry instead of to the one it opened on (#11552).
      resizeMirror(this.headlessTerminal, cols, rows);
    } catch (error) {
      console.error(`[AnalysisSession] Failed to resize ${this.terminalId}:`, error);
      return;
    }
    this.monitor?.notifyResize();
    this.agentOutputTemperature.noteResize(Date.now());
    this.agentOutputContentSnapshot = undefined;
    this.scheduleDigest();
  }

  /**
   * Repair-only geometry re-assert (#11719). The host cannot see this mirror's
   * grid, so it re-asserts on every "PTY already at this size" call and relies
   * on this no-op when nothing drifted — which is why none of `resize`'s
   * monitor/temperature side effects belong here.
   */
  ensureGeometry(cols: number, rows: number): void {
    if (this.disposed || !this.headlessTerminal) return;
    if (!mirrorNeedsResize(this.headlessTerminal, cols, rows)) return;
    console.warn(
      `[AnalysisSession] Mirror grid diverged for ${this.terminalId}: ` +
        `mirror ${this.headlessTerminal.cols}x${this.headlessTerminal.rows} vs pty ${cols}x${rows}; re-asserting`
    );
    try {
      resizeMirror(this.headlessTerminal, cols, rows);
    } catch (error) {
      console.error(`[AnalysisSession] Failed to resync geometry for ${this.terminalId}:`, error);
      return;
    }
    this.scheduleDigest();
  }

  notifyInput(data: string): void {
    this.monitor?.onInput(data);
  }

  notifyFocus(): void {
    this.monitor?.notifyFocus();
    this.agentOutputTemperature.reset();
    this.agentOutputContentSnapshot = undefined;
  }

  notifySubmission(): void {
    this.monitor?.notifySubmission();
  }

  updateAgentContext(agentLive: boolean, agentState: AgentState | undefined): void {
    this.agentLive = agentLive;
    this.agentState = agentState;
  }

  updateProcessState(hasActiveChildren: boolean, cpuUsage: number): void {
    this.processState.hasActiveChildren = hasActiveChildren;
    this.processState.cpuUsage = cpuUsage;
  }

  startMonitor(spec: AnalysisMonitorStartSpec): void {
    if (this.disposed || this.monitor) return;

    const validator: ProcessStateValidator | undefined = spec.hasProcessValidator
      ? {
          hasActiveChildren: () => this.processState.hasActiveChildren,
          getDescendantsCpuUsage: () => this.processState.cpuUsage,
        }
      : undefined;

    this.monitor = new ActivityMonitor(
      this.terminalId,
      this.spawnedAt,
      (_termId, cbSpawnedAt, state, metadata) => {
        this.emit({
          type: "activity-state",
          terminalId: this.terminalId,
          spawnedAt: cbSpawnedAt,
          state,
          metadata,
        });
      },
      {
        ...buildActivityMonitorOptions(spec.agentId, {
          getVisibleLines: (n) => readVisibleActivityLines(this.headlessTerminal ?? undefined, n),
          getLastTextLines: (n) => readLastNLines(this.headlessTerminal ?? undefined, n),
          getVisibleContentSnapshot: (n) =>
            this.viewportSnapshotCache.read(this.headlessTerminal ?? undefined, n),
          getCursorLine: () => readCursorLine(this.headlessTerminal ?? undefined),
        }),
        processStateValidator: validator,
        initialState: spec.initialState,
        skipInitialStateEmit: spec.skipInitialStateEmit,
        onWaitingTimeout: (_id, cbSpawnedAt) => {
          this.emit({
            type: "waiting-timeout",
            terminalId: this.terminalId,
            spawnedAt: cbSpawnedAt,
          });
        },
        onBootComplete: (timestamp) => {
          this.emit({
            type: "boot-complete",
            terminalId: this.terminalId,
            spawnedAt: this.spawnedAt,
            timestamp,
          });
        },
      }
    );
    if (spec.pollingIntervalMs !== undefined) {
      this.monitor.setPollingInterval(spec.pollingIntervalMs);
    }
    // Only a monitor that reads frame snapshots gets the detector; for any
    // other it would arm a timer and copy the bottom rows on every DEC 2026
    // frame for nothing (#17041).
    const monitor = this.monitor;
    if (monitor.consumesSynchronizedFrames && this.headlessTerminal) {
      this.frameDetector = new SynchronizedFrameDetector(this.headlessTerminal, (snapshot) =>
        monitor.onSynchronizedFrame(snapshot)
      );
    }
    monitor.startPolling();
  }

  stopMonitor(): void {
    this.frameDetector?.dispose();
    this.frameDetector = null;
    if (this.monitor) {
      this.monitor.dispose();
      this.monitor = null;
    }
    this.osc94Parser.reset();
  }

  reconfigureMonitor(agentId: string): void {
    if (!this.monitor) return;
    const detection = getEffectiveAgentConfig(agentId)?.detection;
    const patternConfig = buildPatternConfig(detection, agentId);
    this.monitor.reconfigure(agentId, patternConfig);
  }

  setPollingInterval(intervalMs: number): void {
    this.monitor?.setPollingInterval(intervalMs);
  }

  hasMonitor(): boolean {
    return this.monitor !== null;
  }

  setScrollback(lines: number): void {
    if (this.disposed || !this.headlessTerminal) return;
    if (mayHaveEvictedHistory(this.headlessTerminal, lines)) this.historyEvicted = true;
    this.headlessTerminal.options.scrollback = lines;
    // A scrollback shrink can trim the buffer; viewport-relative reads should
    // not trust a snapshot taken before the trim.
    this.viewportSnapshotCache.invalidate();
  }

  /**
   * Actual buffer occupancy — lines the mirror really holds (scrollback used +
   * viewport rows), not the configured cap. Feeds the worker memory sample so
   * the governor's targeted trim ranks by real usage. Null once freed.
   */
  bufferStats(): {
    bufferLines: number;
    cols: number;
    rows: number;
    replayInFlight: boolean;
  } | null {
    if (this.disposed || !this.headlessTerminal) return null;
    return {
      bufferLines: this.headlessTerminal.buffer.active.length,
      cols: this.headlessTerminal.cols,
      rows: this.headlessTerminal.rows,
      replayInFlight: mirrorReplayInFlight(this.headlessTerminal),
    };
  }

  serialize(options?: SerializeReadOptions): Promise<SerializedTerminalSnapshot | null> {
    const tailRows = options?.tailRows;
    return this.drainThen(() => {
      let snapshot: SerializedTerminalSnapshot | null;
      if (tailRows !== undefined) {
        const [data, partial] = this.serializeTail(tailRows);
        const tail = this.withGeometry(data);
        snapshot = tail && partial ? { ...tail, partial: true } : tail;
      } else {
        const full = this.withGeometry(this.serializeFull());
        snapshot = full && this.headlessTerminal ? this.withHistoryExtent(full) : full;
      }
      if (!snapshot) return null;
      // Read in the same drain callback as the serialize, so the tail and the
      // screen describe the same parsed prefix of the stream. A capped read is
      // fenced too: a repaint can start from the screen alone (#18363).
      const fenced = { ...snapshot, continuation: this.readContinuation() };
      const historyMark =
        options?.markHistory && tailRows === 0 && fenced.partial && this.headlessTerminal
          ? this.historyMarks.mark(this.headlessTerminal)
          : null;
      return historyMark ? { ...fenced, historyMark } : fenced;
    });
  }

  private withHistoryExtent(snapshot: SerializedTerminalSnapshot): SerializedTerminalSnapshot {
    const terminal = this.headlessTerminal;
    if (!terminal) return snapshot;
    if (mayHaveEvictedHistory(terminal)) this.historyEvicted = true;
    return withHistoryExtent(snapshot, terminal, this.historyEvicted);
  }

  /** The rows above a screen read's mark, once everything fed has parsed (#18366). */
  serializeHistory(token: number): Promise<SerializedTerminalSnapshot | null> {
    return new Promise((resolve) => {
      const settle = (value: SerializedTerminalSnapshot | null): void => {
        if (this.pendingHistoryReads.delete(settle)) resolve(value);
      };
      this.pendingHistoryReads.add(settle);
      void this.drainThen(() =>
        this.historyMarks.read(this.headlessTerminal, this.serializeAddon, token)
      ).then(settle, () => settle(null));
    });
  }

  private readContinuation(): SnapshotContinuation {
    const pendingEscapeTail = this.parserTail.tail;
    return this.headlessTerminal?.modes.synchronizedOutputMode
      ? { pendingEscapeTail, synchronizedOutput: true }
      : { pendingEscapeTail };
  }

  /** The visible screen once everything fed has parsed; see `AnalysisBackend.serializeScreen`. */
  serializeScreen(): Promise<SerializedTerminalSnapshot | null> {
    return this.drainThen(() => {
      const [data, partial] = this.serializeTail(0);
      const screen = this.withGeometry(data);
      return screen && partial ? { ...screen, partial: true } : screen;
    });
  }

  serializeForPersistence(): Promise<SerializedTerminalSnapshot | null> {
    return this.drainThen(() => this.withGeometry(this.serializeBannerAware()));
  }

  captureFinalSnapshot(): Promise<AnalysisFinalSnapshot> {
    return this.drainThen(() => {
      const full = this.serializeFull();
      const snapshot = this.withGeometry(full);
      if (!this.hasRestoreBanner()) {
        // Without a banner the persistence form is byte-identical to the full
        // serialize; flag it instead of serializing and cloning it twice.
        return { snapshot, persistence: null, persistenceMatchesSnapshot: true };
      }
      return { snapshot, persistence: this.withGeometry(this.serializeBannerAware()) };
    });
  }

  private hasRestoreBanner(): boolean {
    const start = this.restoreBannerStart;
    const end = this.restoreBannerEnd;
    return !!start && !!end && start.line >= 0 && end.line >= 0;
  }

  /**
   * Stamp a payload with the grid the mirror is on RIGHT NOW (#11552).
   *
   * Only meaningful when called in the same synchronous step as the
   * `addon.serialize()` that produced `data` — which is why every caller sits
   * inside a `drainThen` callback. The pty-host cannot compute this itself: a
   * restore replay parks the mirror at the snapshot's capture grid and reflows
   * home on a later turn without any host-posted resize, so the host's view of
   * the grid can describe a layout this payload was never produced at.
   */
  private withGeometry(data: string | null): SerializedTerminalSnapshot | null {
    const terminal = this.headlessTerminal;
    if (data === null || !terminal) return null;
    const restored = withCursorAfterScrollRegion(withMouseEncoding(data, terminal), terminal);
    return { data: restored, cols: terminal.cols, rows: terminal.rows };
  }

  free(): void {
    if (this.disposed) return;
    // Final ack flush BEFORE marking disposed: parsed-but-unflushed bytes must
    // still drain the host's outstanding counter (an overflow-reset `create`
    // frees this session while its backend stays registered).
    this.flushAck();
    this.submissionCaptures.dispose();
    this.parseBarrier.reset();
    this.disposed = true;
    this.stopMonitor();
    if (this.agentOutputNoteTimer) {
      clearTimeout(this.agentOutputNoteTimer);
      this.agentOutputNoteTimer = null;
    }
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
    this.replyParity?.dispose();
    this.replyParity = null;
    this.titleTap?.dispose();
    this.titleTap = null;
    this.historyMarks.release();
    for (const settle of [...this.pendingHistoryReads]) settle(null);
    this.viewportSnapshotCache.detach();
    if (this.headlessTerminal) {
      try {
        this.headlessTerminal.dispose();
      } catch {
        // Ignore disposal errors
      }
      this.headlessTerminal = null;
      this.serializeAddon = null;
    }
  }

  private noteProcessed(bytes: number): void {
    if (this.disposed || bytes <= 0) return;
    this.pendingAckBytes += bytes;
    if (this.pendingAckBytes >= ANALYSIS_ACK_FLUSH_BYTES) {
      this.flushAck();
      return;
    }
    if (!this.ackTimer) {
      this.ackTimer = setTimeout(() => {
        this.ackTimer = null;
        this.flushAck();
      }, ANALYSIS_ACK_FLUSH_INTERVAL_MS);
      this.ackTimer.unref?.();
    }
  }

  private flushAck(): void {
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    if (this.pendingAckBytes === 0) return;
    const bytes = this.pendingAckBytes;
    this.pendingAckBytes = 0;
    this.emit({ type: "data-ack", terminalId: this.terminalId, bytes, epoch: this.epoch });
  }

  // Runs `fn` after xterm's async parse queue has drained, so the tail of the
  // output is in the buffer before serialization. Falls back to immediate
  // execution when the buffer is already gone.
  private drainThen<T>(fn: () => T): Promise<T> {
    const terminal = this.headlessTerminal;
    if (this.disposed || !terminal) {
      return Promise.resolve(fn());
    }
    return new Promise<T>((resolve) => {
      terminal.write("", () => {
        resolve(fn());
      });
    });
  }

  // Newest `tailRows` scrollback rows plus the screen. `partial` is reported so
  // a caller whose tail came up short can fall back to a whole-buffer read.
  private serializeTail(tailRows: number): [string | null, boolean] {
    const addon = this.serializeAddon;
    const terminal = this.headlessTerminal;
    if (!addon || !terminal) return [null, false];
    try {
      const rows = Math.max(0, Math.floor(tailRows));
      const partial = terminal.buffer.normal.length > rows + terminal.rows;
      return [addon.serialize({ scrollback: rows }), partial];
    } catch (error) {
      console.error(`[AnalysisSession] Failed to serialize ${this.terminalId}:`, error);
      return [null, false];
    }
  }

  private serializeFull(): string | null {
    if (!this.serializeAddon) return null;
    try {
      return this.serializeAddon.serialize();
    } catch (error) {
      console.error(`[AnalysisSession] Failed to serialize ${this.terminalId}:`, error);
      return null;
    }
  }

  // Banner-stripped serialize for persistence; mirrors
  // terminalSerialization.serializeForPersistence.
  private serializeBannerAware(): string | null {
    const addon = this.serializeAddon;
    const terminal = this.headlessTerminal;
    if (!addon || !terminal) return null;

    const startMarker = this.restoreBannerStart;
    const endMarker = this.restoreBannerEnd;
    if (!startMarker || !endMarker || startMarker.line < 0 || endMarker.line < 0) {
      return this.serializeFull();
    }

    try {
      const bufLen = terminal.buffer.active.length;
      const bannerStart = startMarker.line;
      const bannerEnd = endMarker.line;

      const beforePart =
        bannerStart > 0 ? addon.serialize({ range: { start: 0, end: bannerStart - 1 } }) : "";
      const afterPart =
        bannerEnd < bufLen - 1
          ? addon.serialize({ range: { start: bannerEnd, end: bufLen - 1 } })
          : "";

      if (beforePart && afterPart) return beforePart + "\r\n" + afterPart;
      return beforePart || afterPart || null;
    } catch {
      return this.serializeFull();
    }
  }

  /**
   * Writes `data` to the mirror one tagged segment at a time, so a reply carries
   * the tag of the chunk it answers; `onParsed` runs once the whole payload has
   * parsed.
   */
  private writeTagged(
    terminal: HeadlessTerminalType,
    data: string,
    replyTags: ReplyTagSegments | undefined,
    onParsed: () => void
  ): void {
    forEachReplySegment(data, replyTags, (slice, tag, last) => {
      this.replyTags.push(tag);
      terminal.write(slice, () => {
        this.replyTags.shift();
        if (last) onParsed();
      });
    });
  }

  private getAgentOutputContentSnapshot(): VisibleContentSnapshot | undefined {
    if (!this.headlessTerminal) return undefined;
    return this.viewportSnapshotCache.read(this.headlessTerminal, AGENT_OUTPUT_ACTIVITY_LINE_COUNT);
  }

  // Mirrors TerminalProcess.noteAgentOutputActivity: temperature-based
  // waiting→working promotion for agents whose FSM sits in a settled state.
  // Diffs against the stored baseline from the last accepted comparison
  // (per-chunk "before" viewport walks were dropped with #10919 — the second
  // full extraction per note bought only a marginally tighter diff window).
  private noteAgentOutputActivity(): void {
    if (this.disposed) return;
    if (!this.agentLive) {
      this.agentOutputTemperature.reset();
      this.agentOutputContentSnapshot = undefined;
      return;
    }

    const state = this.agentState;
    if (state !== "waiting" && state !== "idle" && state !== "completed") {
      return;
    }

    const now = Date.now();
    const sinceLastNote = now - this.lastAgentOutputNoteAt;
    if (sinceLastNote < AGENT_OUTPUT_NOTE_MIN_INTERVAL_MS) {
      if (!this.agentOutputNoteTimer) {
        this.agentOutputNoteTimer = setTimeout(() => {
          this.agentOutputNoteTimer = null;
          this.noteAgentOutputActivity();
        }, AGENT_OUTPUT_NOTE_MIN_INTERVAL_MS - sinceLastNote);
      }
      return;
    }
    this.lastAgentOutputNoteAt = now;

    const afterSnapshot = this.getAgentOutputContentSnapshot();
    if (afterSnapshot === undefined) {
      return;
    }

    const delta = measureVisibleContentDelta(this.agentOutputContentSnapshot, afterSnapshot);
    const hadFallbackBaseline = this.agentOutputContentSnapshot !== undefined;
    this.agentOutputContentSnapshot = afterSnapshot;
    if (!hadFallbackBaseline) {
      this.agentOutputTemperature.observeDelta(Date.now(), { changedChars: 0 });
      return;
    }

    const result = this.agentOutputTemperature.observeDelta(Date.now(), {
      changedChars: delta.changedChars,
    });
    // Parallel promotion path: gate on the monitor's focus-suppression (#8865)
    // and recent-user-input (#10925) windows, mirroring the in-thread
    // TerminalProcess.noteAgentOutputActivity path, so a focus repaint or a
    // mouse-report-driven redraw from scrolling a TUI can't flip a settled
    // agent to busy.
    if (this.monitor?.isFocusSuppressed() || this.monitor?.isRecentUserInput()) {
      return;
    }
    if (result.stateHint === "busy" && this.agentState === state) {
      this.emit({
        type: "activity-state",
        terminalId: this.terminalId,
        spawnedAt: this.spawnedAt,
        state: "busy",
        metadata: { trigger: "output" },
      });
      // Arm the monitor's private busy state so its idle paths can transition
      // the FSM back to waiting (#9875 — same rationale as the in-thread path).
      this.monitor?.notifyExternalPromotion();
    }
  }

  private scheduleDigest(): void {
    if (this.disposed) return;
    // A paste-mode flip skips the throttle: context injection admits its
    // destination on this mode, and a stale "on" would let it paste into a
    // program that just turned bracketed paste off.
    if (this.headlessTerminal?.modes.bracketedPasteMode !== this.reportedBracketedPasteMode) {
      if (this.digestTimer) clearTimeout(this.digestTimer);
      this.digestTimer = null;
      this.emitDigest();
      return;
    }
    if (this.digestTimer) return;
    this.digestTimer = setTimeout(() => {
      this.digestTimer = null;
      this.emitDigest();
    }, VIEWPORT_DIGEST_THROTTLE_MS);
    this.digestTimer.unref?.();
  }

  private emitDigest(): void {
    if (this.disposed || !this.headlessTerminal) return;
    this.reportedBracketedPasteMode = this.headlessTerminal.modes.bracketedPasteMode;
    this.emit({
      type: "viewport",
      terminalId: this.terminalId,
      lines: readViewportNonEmptyLines(this.headlessTerminal),
      cursorLine: readCursorLine(this.headlessTerminal),
      bracketedPasteMode: this.reportedBracketedPasteMode,
    });
  }
}
