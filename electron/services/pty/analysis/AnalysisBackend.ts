import type { PatternDetectionConfig } from "../AgentPatternDetector.js";
import type { AnalysisChunkFlags } from "../analysisWorkerProtocol.js";
import type { SubmissionCapturePublish } from "../SubmissionOutputCapture.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
} from "../../../../shared/types/terminal.js";

/**
 * Backend-level counterpart of the worker-wire `AnalysisFinalSnapshot`: the
 * same two serializations, each carrying the grid it was captured at. Both
 * backends read that grid off the mirror in the same synchronous step as the
 * serialize — the host cannot infer it, because a restore replay moves the
 * mirror's grid without a host-posted resize (#11552).
 */
export interface AnalysisFinalCapture {
  /** Full-buffer serialize (banner included) for the preserved snapshot. */
  snapshot: SerializedTerminalSnapshot | null;
  /** Banner-stripped serialize for on-disk session persistence. */
  persistence: SerializedTerminalSnapshot | null;
}

export interface MonitorStartOptions {
  agentId?: string;
  initialState: "busy" | "idle";
  skipInitialStateEmit: boolean;
}

/**
 * The per-terminal analysis stack (headless xterm mirror + SerializeAddon +
 * ActivityMonitor + agent-output temperature) behind a mode-agnostic seam.
 *
 * - `InThreadAnalysisBackend`: the legacy path — everything runs on the
 *   pty-host main thread (kill-switch fallback, keeps all existing tests
 *   meaningful).
 * - `WorkerAnalysisBackend`: proxies to a persistent worker_threads pool so
 *   the pty-host main thread only does I/O.
 */
export interface AnalysisBackend {
  readonly kind: "in-thread" | "worker";

  /**
   * Per-chunk pipeline: monitor onData, headless write, output temperature.
   * `replyTag` is the renderer-stream end offset of the chunk, which every
   * reply candidate to a query ending in it carries (#18367).
   */
  feedChunk(data: string, flags: AnalysisChunkFlags, replyTag?: number): void;
  /** Pooled-shell prelude replay: headless write only, no monitor feed. */
  feedPrelude(data: string, replyTag?: number): void;
  /**
   * A mode reset Daintree writes as its own output (#17328): a headless write
   * behind every chunk fed before it, with no monitor feed. False when a live
   * mirror couldn't take it in that order; nothing was written, and the caller
   * must not send the renderer bytes the mirror never saw.
   */
  feedModeReset(data: string): boolean;
  /** Headless resize + monitor resize suppression + temperature reset. */
  resize(cols: number, rows: number): void;
  /**
   * Re-assert the mirror's grid without any of `resize`'s side effects
   * (#11719).
   *
   * Called when the PTY is ALREADY at the requested size, so there is no
   * reflow to suppress and no temperature event to record — only a mirror that
   * may have drifted and can otherwise never re-converge, because every later
   * re-assertion short-circuits on the same PTY-dims check. Implementations
   * must no-op when the mirror is already at this grid: it runs on routine
   * re-assertions, and firing `notifyResize()` here would repeatedly blind
   * agent detection for 500ms at a time.
   */
  resyncGeometry(cols: number, rows: number): void;

  notifyInput(data: string): void;
  notifyFocus(): void;
  notifySubmission(): void;

  startMonitor(opts: MonitorStartOptions): void;
  stopMonitor(): void;
  reconfigureMonitor(agentId: string, patternConfig?: PatternDetectionConfig): void;
  setPollingInterval(intervalMs: number): void;
  hasMonitor(): boolean;

  /** Returns false when there is no live buffer to apply the cap to. */
  setScrollback(lines: number): boolean;

  getViewportLines(n: number): string[];
  getCursorLine(): string | null;

  /**
   * Start capturing what the mirror renders after a submission's Enter
   * (#16210), ending the capture before it. Ordered behind every byte already
   * fed, so the rows on screen at the write are told apart from what follows.
   * `publish` takes the output as it grows and once more when it ends.
   * Returns false when no mirror reads this terminal's output.
   */
  startSubmissionCapture(
    captureId: number,
    submittedText: string,
    publish: SubmissionCapturePublish
  ): boolean;
  /** End the open capture once everything already fed has parsed. */
  closeSubmissionCapture(): void;
  /**
   * Whether the program reading this PTY has turned bracketed paste on
   * (DECSET 2004), as far as the mirror has parsed. False when no mirror reads
   * the output, so a caller deciding whether multiline text is safe to write
   * fails closed.
   */
  isBracketedPasteMode(): boolean;

  /**
   * Snapshot of the mirror's buffer bundled with the grid it was captured at.
   * The geometry is not decoration: SerializeAddon output only decodes at the
   * capture width, so every replay site sizes its target to these numbers
   * before writing (#11552).
   */
  serialize(options?: SerializeReadOptions): Promise<SerializedTerminalSnapshot | null>;
  /**
   * The visible screen, read once every byte fed before the call has parsed
   * (#17984), or null when that can't be shown: no live mirror, output the
   * mirror was never handed, a mirror that lost output during the read, or a
   * read that failed. Host-internal; it never answers a view.
   */
  serializeScreen(): Promise<SerializedTerminalSnapshot | null>;
  /**
   * The normal-buffer rows above the screen a `markHistory` read marked, read
   * once every byte fed before the call has parsed (#18366). Null when the
   * mark is spent, expired or superseded, or when the mirror can no longer say
   * exactly which rows those are; the view then restores in full.
   */
  serializeHistory(token: number): Promise<SerializedTerminalSnapshot | null>;
  serializeForPersistence(): Promise<SerializedTerminalSnapshot | null>;
  /** Drain pending parses, then capture both preserved + persistence forms. */
  captureFinalSnapshot(): Promise<AnalysisFinalCapture>;

  /**
   * Since when this mirror has read every byte of the terminal's output: its
   * creation, or the last time output was lost to it (a rebuilt worker slot, a
   * dropped feed). Agent state and the visible-change stamp only cover that
   * span. Every loss moves it, even two in one millisecond. Null once nothing
   * reads the output any more.
   */
  observedSince(): number | null;

  /** Free the analysis resources (worker slot / headless instance). Idempotent. */
  release(): void;
}
