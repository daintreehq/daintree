import type { AgentState } from "../../../../shared/types/agent.js";
import type { ActivityStateMetadata } from "../../ActivityMonitor.js";
import type { PatternDetectionConfig } from "../AgentPatternDetector.js";
import type { SubmissionCapturePublish } from "../SubmissionOutputCapture.js";
import type { TerminalSubmissionOutput } from "../../../../shared/types/terminalSubmission.js";
import type {
  AnalysisBackend,
  AnalysisFinalCapture,
  MonitorStartOptions,
} from "./AnalysisBackend.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
} from "../../../../shared/types/terminal.js";
import type {
  AnalysisChunkFlags,
  AnalysisFinalSnapshot,
  AnalysisRequestOp,
  AnalysisRequestResult,
  HostToWorkerMessage,
  WorkerToHostMessage,
} from "../analysisWorkerProtocol.js";
import { appendReplySegment, singleReplySegment } from "./replyTags.js";

// Flow control on the analysis feed (worker_threads postMessage queues
// unbounded in the receiver, so a saturated worker would otherwise accumulate
// data messages without limit). Units are string length — the same measure the
// worker acks. Above HIGH, chunks coalesce into one host-side pending string;
// acks dropping outstanding to LOW flush it as a single data message
// (hysteresis, one alloc). HOLD_HARD_CAP bounds the host-side hold: past it
// the held data is dropped and the slot is rebuilt fresh (analysis-only
// degradation; the renderer path is untouched). Exported for tests.
export const ANALYSIS_FEED_HIGH_WATERMARK = 4 * 1024 * 1024;
export const ANALYSIS_FEED_LOW_WATERMARK = 1024 * 1024;
export const ANALYSIS_FEED_HOLD_HARD_CAP = 32 * 1024 * 1024;

export interface AnalysisFeedFlowControl {
  highWatermark: number;
  lowWatermark: number;
  holdHardCap: number;
}

/**
 * Narrow a request reply to a single serialization, geometry included.
 *
 * The grid is the worker's to report, never the host's to infer (#11552): the
 * mirror parks at a restored snapshot's capture grid with no host-posted resize
 * to observe, so anything derived from `lastCols`/`lastRows` can tag
 * capture-grid data with the spawn grid — which makes every replay site skip
 * the alignment it needs. A timed-out or dead-worker reply is `null` here.
 */
function asSnapshot(result: AnalysisRequestResult): SerializedTerminalSnapshot | null {
  if (result === null || typeof result !== "object" || !("data" in result)) return null;
  return result;
}

/** A reread of an approval dialog, which ends an approval hold. */
function readsDialog(metadata: ActivityStateMetadata | undefined): boolean {
  return metadata?.rereadAt !== undefined && metadata.waitingReason === "approval";
}

function asFinalSnapshot(result: AnalysisRequestResult): AnalysisFinalSnapshot | null {
  if (result === null || typeof result !== "object" || !("snapshot" in result)) return null;
  return result;
}

export interface WorkerAnalysisDelegate {
  onActivityState(
    spawnedAt: number,
    state: "busy" | "idle" | "completed",
    metadata?: ActivityStateMetadata
  ): void;
  onWaitingTimeout(spawnedAt: number): void;
  onBootComplete(timestamp: number): void;
  /**
   * A reply the renderer's xterm would give, for every query the mirror parses
   * (#18364), with the tag of the chunk the query ended in (#18367).
   */
  onReplyCandidate?(data: string, replyTag: number | undefined): void;
  /** Every title the program set, as the mirror parsed it (#18369). */
  onTitleChange?(title: string): void;
  getProcessState(): { hasActiveChildren: boolean; cpuUsage: number } | null;
  /**
   * Called after each census refresh, the only time process state can change;
   * returns the unsubscribe.
   */
  onProcessTreeRefresh(listener: () => void): () => void;
  getAgentContext(): { agentLive: boolean; agentState?: AgentState };
  /** The grid the worker's mirror reported for this terminal (#11719). */
  onMirrorGeometry(cols: number, rows: number, replayInFlight: boolean): void;
  /** The mirror's non-empty viewport lines, from each throttled digest (#12428). */
  onViewport(lines: string[]): void;
  /**
   * A fresh monitor now watches a slot rebuilt at `since` under the host's
   * record: what the record says it read, no monitor running now has seen
   * (#18538). Only a read after `since` is the fresh monitor's own.
   */
  onMonitorReseeded?(since: number): void;
}

export interface WorkerBackendSpec {
  terminalId: string;
  cols: number;
  rows: number;
  scrollback: number;
  restore: boolean;
  spawnedAt: number;
  /** Test hook: override the feed flow-control watermarks. */
  flowControl?: AnalysisFeedFlowControl;
}

/** The pool surface a backend needs; implemented by AnalysisWorkerPool. */
/**
 * How long a released slot waits for a capture's final (#16210). The worker
 * answers in message order behind output it had not parsed yet, so this
 * covers a backlog, not just the round trip.
 */
const CAPTURE_FINAL_GRACE_MS = 5_000;

export interface AnalysisPoolHost {
  /** Returns true when the message was actually handed to a live worker. */
  post(terminalId: string, msg: HostToWorkerMessage): boolean;
  request(
    terminalId: string,
    op: AnalysisRequestOp,
    read?: SerializeReadOptions
  ): Promise<AnalysisRequestResult>;
  /** With `backend`, only while it is still the one registered under the id. */
  unregister(terminalId: string, backend?: WorkerAnalysisBackend): void;
  /** Whether `backend` is the one registered under the id. */
  owns?(terminalId: string, backend: WorkerAnalysisBackend): boolean;
}

export class WorkerAnalysisBackend implements AnalysisBackend {
  readonly kind = "worker" as const;

  private released = false;
  /** Set between a release with captures pending and their final (#16210). */
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Submission captures the worker has yet to send a final for (#16210): the
   * open one, and one it has been told to end. Each keeps what it last
   * published, so a slot lost under it can settle it on what was read.
   */
  private readonly captures = new Map<
    number,
    { publish: SubmissionCapturePublish; last: TerminalSubmissionOutput }
  >();
  private detached = false;
  // After a worker respawn the fresh empty buffer must not clobber previously
  // persisted scrollback: persistence-oriented serialization returns null
  // until real PTY output has landed in the new buffer.
  private persistSuppressed = false;
  // Set once the mirror has lost output (overflow or worker loss rebuilt it
  // empty). Its snapshots then no longer cover the stream they would be
  // fenced against, so they go out without a continuation (#12791).
  private continuityLost = false;
  // When the mirror last lost output, or was created: what it reports covers
  // only the stream since. Moved on by every loss; see `loseContinuity`.
  private continuousSince = Date.now();
  // The latest history mark and the continuity it was taken under (#18366).
  private historyMarkContinuity: { token: number; since: number } | undefined;
  private viewportLines: string[] = [];
  private cursorLine: string | null = null;
  private bracketedPasteMode = false;
  // A rebuild whose `create` was dropped still owes the next session the mode.
  private bracketedPasteSeedPending = false;
  private monitorSpec: MonitorStartOptions | null = null;
  private pollingIntervalMs: number | undefined;
  private lastCols: number;
  private lastRows: number;
  private currentScrollback: number;
  // The worker's validator mirrors process state pushed on census refreshes,
  // and only a value that differs from the last one delivered crosses over.
  private processStateSubscription: (() => void) | null = null;
  private lastPushedProcessState: { hasActiveChildren: boolean; cpuUsage: number } | null = null;
  // Flow control: string-length units posted-but-unacked, and the coalesced
  // hold accumulated while above the high watermark.
  private outstandingFeedBytes = 0;
  private heldFeed: { data: string; flags: AnalysisChunkFlags; replyTags: number[] } | null = null;
  private readonly flowControl: AnalysisFeedFlowControl;
  // Monotonic slot generation. Bumped on every fresh-slot rebuild (worker
  // loss, feed overflow); stamped on create/data and echoed in data-ack so a
  // late ack from a superseded generation can't debit the fresh ledger.
  private feedEpoch = 0;
  // When this slot was last rebuilt, so every hold it puts on the record dates from then (#18538).
  private reseededAt = 0;
  // A geometry post that never reached the worker leaves its mirror on a grid
  // the host cannot account for. Set until a geometry-bearing post lands, so
  // the next re-assert repairs instead of short-circuiting (#11719).
  private geometryPostFailed = false;
  // The worker may have no session for this terminal at all, because a `create`
  // post was dropped. Distinct from geometryPostFailed: repairing this needs a
  // fresh `create`, not an `ensure-geometry` the worker would route nowhere.
  private sessionCreatePending = false;
  // Last grid the worker reported for this terminal's mirror, from its
  // periodic memory sample. Null until the first sample arrives.
  private observedMirrorGeometry: { cols: number; rows: number } | null = null;

  constructor(
    private readonly spec: WorkerBackendSpec,
    private readonly delegate: WorkerAnalysisDelegate,
    private readonly pool: AnalysisPoolHost
  ) {
    this.lastCols = spec.cols;
    this.lastRows = spec.rows;
    this.currentScrollback = spec.scrollback;
    this.flowControl = spec.flowControl ?? {
      highWatermark: ANALYSIS_FEED_HIGH_WATERMARK,
      lowWatermark: ANALYSIS_FEED_LOW_WATERMARK,
      holdHardCap: ANALYSIS_FEED_HOLD_HARD_CAP,
    };
  }

  get terminalId(): string {
    return this.spec.terminalId;
  }

  init(): void {
    // A dropped create leaves NO session in the worker, which no amount of
    // later `ensure-geometry` can repair — the worker routes those to a session
    // that does not exist. Remember that so a re-assert rebuilds instead.
    this.sessionCreatePending = !this.pool.post(this.spec.terminalId, {
      type: "create",
      terminalId: this.spec.terminalId,
      cols: this.spec.cols,
      rows: this.spec.rows,
      scrollback: this.spec.scrollback,
      restore: this.spec.restore,
      spawnedAt: this.spec.spawnedAt,
      epoch: this.feedEpoch,
    });
  }

  feedChunk(data: string, flags: AnalysisChunkFlags, replyTag?: number): void {
    if (this.inactive()) return;
    this.persistSuppressed = false;

    // Above the high watermark (or while a hold already exists — FIFO), stop
    // posting and coalesce host-side. Acks release the hold below the low
    // watermark; the hard cap rebuilds the slot fresh instead of growing
    // without bound.
    if (this.heldFeed !== null || this.outstandingFeedBytes >= this.flowControl.highWatermark) {
      if (this.heldFeed === null) {
        this.heldFeed = { data, flags, replyTags: singleReplySegment(data.length, replyTag) };
      } else {
        this.heldFeed.data += data;
        this.heldFeed.flags = flags;
        appendReplySegment(this.heldFeed.replyTags, this.heldFeed.data.length, replyTag);
      }
      if (this.heldFeed.data.length > this.flowControl.holdHardCap) {
        this.overflowResetSlot();
      }
      return;
    }

    this.postData(data, flags, singleReplySegment(data.length, replyTag));
  }

  // Posts a data message stamped with the current epoch, crediting outstanding
  // bytes ONLY when the worker actually received it (a no-op/failed post must
  // not leave phantom outstanding bytes that never ack).
  private postData(data: string, flags: AnalysisChunkFlags, replyTags: number[]): boolean {
    const sent = this.pool.post(this.spec.terminalId, {
      type: "data",
      terminalId: this.spec.terminalId,
      data,
      flags,
      epoch: this.feedEpoch,
      replyTags,
    });
    if (sent) {
      this.outstandingFeedBytes += data.length;
    } else {
      // The caller may keep the hold and retry, but a chunk it drops instead
      // is a hole in the mirror no later snapshot can be fenced across.
      this.loseContinuity();
      this.settleCaptures("lost");
    }
    return sent;
  }

  // Force-posts any host-side hold, regardless of the low watermark. Called
  // before every serialize request so the per-terminal barrier in the worker
  // runtime orders request-after-data — otherwise a request would overtake the
  // coalesced hold and serialize a buffer missing up to the whole hold.
  //
  // Returns whether the hold actually reached the worker. A failed post leaves
  // the data owed, so it goes back on the hold rather than being dropped — and
  // the caller must not proceed with the op it was ordering itself ahead of
  // (#11719): a resize posted after a failed flush is exactly the inversion the
  // flush exists to prevent, with the output lost on top.
  private flushHeldFeed(): boolean {
    if (this.heldFeed === null || this.inactive()) return true;
    const held = this.heldFeed;
    this.heldFeed = null;
    if (this.postData(held.data, held.flags, held.replyTags)) return true;
    // Nothing can have appended in between — postData is synchronous — so the
    // hold is restored whole, keeping later chunks behind it in FIFO order.
    this.heldFeed = held;
    return false;
  }

  feedPrelude(data: string, replyTag?: number): void {
    if (this.inactive()) return;
    this.pool.post(this.spec.terminalId, {
      type: "prelude",
      terminalId: this.spec.terminalId,
      data,
      ...(replyTag === undefined ? {} : { replyTag }),
    });
  }

  feedModeReset(data: string): boolean {
    // Detached analysis has no mirror to fall out of step with the pane.
    if (this.detached) return true;
    if (this.released) return false;
    // A prelude posts straight to the worker, past output held under flow
    // control; a held `?2004h` parsed after the reset would put back the mode
    // the user just cleared, in the mirror a remount repaints from.
    if (!this.flushHeldFeed()) return false;
    const sent = this.pool.post(this.spec.terminalId, {
      type: "prelude",
      terminalId: this.spec.terminalId,
      data,
    });
    if (!sent) return false;
    // The reset clears bracketed paste whatever the worker last reported, and a
    // slot rebuilt before its next digest must not seed the mode back.
    this.bracketedPasteMode = false;
    this.bracketedPasteSeedPending = false;
    return true;
  }

  resize(cols: number, rows: number): void {
    if (this.inactive()) return;
    this.postGeometry("resize", cols, rows);
  }

  /**
   * Repair-only geometry re-assert (#11719). The host cannot read the worker's
   * mirror grid, so convergence can only be driven by posting — but posting on
   * every routine re-assertion would force the held feed out and defeat flow
   * control. Post only when something the host CAN see says the mirror is, or
   * may be, off: a geometry post that never landed, a request that differs from
   * the last one made, or a worker-reported grid that disagrees.
   */
  resyncGeometry(cols: number, rows: number): void {
    if (this.inactive()) return;
    if (this.sessionCreatePending) {
      // There may be no session in the worker to re-assert AT. Rebuild it at
      // the requested grid instead — `ensure-geometry` would be routed to a
      // session that does not exist and silently do nothing forever.
      this.lastCols = cols;
      this.lastRows = rows;
      this.rebuildFreshSlot();
      return;
    }
    if (!this.geometryMayHaveDrifted(cols, rows)) return;
    this.postGeometry("ensure-geometry", cols, rows);
  }

  private geometryMayHaveDrifted(cols: number, rows: number): boolean {
    if (this.geometryPostFailed) return true;
    if (this.lastCols !== cols || this.lastRows !== rows) return true;
    // The worker's own periodic sample is the only ground truth available.
    const observed = this.observedMirrorGeometry;
    return observed !== null && (observed.cols !== cols || observed.rows !== rows);
  }

  private postGeometry(type: "resize" | "ensure-geometry", cols: number, rows: number): void {
    // Intent, not confirmation: a fresh-slot rebuild recreates the session at
    // these dims, so they must record what was asked for even when the post
    // below is dropped.
    this.lastCols = cols;
    this.lastRows = rows;
    // Output coalesced above the high watermark was emitted at the OLD grid.
    // Posting the resize while it is still held here lets the resize overtake
    // up to the whole hold, which the mirror then parses at the new width —
    // geometry right, buffer content corrupt. Every serialize path already
    // flushes first for the same ordering reason.
    if (!this.flushHeldFeed()) {
      // The hold is stuck on the WRONG side of a geometry boundary and cannot
      // be kept: the host coalesces held output into one string, so the
      // post-resize output that follows would concatenate onto pre-resize
      // output and the whole blob would later parse at one grid — the same
      // corruption in a new disguise. There is no ordering left to preserve,
      // so drop the analysis buffer and rebuild fresh at the new grid. Same
      // analysis-only degradation as a feed overflow: persistence stays
      // suppressed until real output dirties the new buffer, and the renderer
      // path is untouched.
      console.error(
        `[WorkerAnalysisBackend] Held output could not be flushed before a ${type} for ` +
          `${this.spec.terminalId}; rebuilding the analysis slot at ${cols}x${rows} ` +
          `rather than merging output from two grids`
      );
      this.rebuildFreshSlot();
      return;
    }
    this.geometryPostFailed = !this.pool.post(this.spec.terminalId, {
      type,
      terminalId: this.spec.terminalId,
      cols,
      rows,
    });
    if (this.geometryPostFailed) {
      console.error(
        `[WorkerAnalysisBackend] Mirror ${type} to ${cols}x${rows} was dropped for ` +
          `${this.spec.terminalId}; its grid is unconfirmed until the next re-assert`
      );
    }
  }

  /**
   * The mirror grid this terminal's worker reported in its last memory sample
   * — the host's only observation of what a worker mirror is really parsing at
   * (#11719).
   */
  noteMirrorGeometry(cols: number, rows: number, replayInFlight = false): void {
    // A replay parks the mirror on the capture grid with no host resize behind
    // it, so that geometry says nothing about whether this mirror owes the PTY
    // a resize — recording it would make `geometryMayHaveDrifted` chase a grid
    // the replay is about to reflow away from anyway.
    this.observedMirrorGeometry = replayInFlight ? null : { cols, rows };
    this.delegate.onMirrorGeometry(cols, rows, replayInFlight);
  }

  notifyInput(data: string): void {
    if (this.inactive() || !this.monitorSpec) return;
    this.pool.post(this.spec.terminalId, {
      type: "input",
      terminalId: this.spec.terminalId,
      data,
    });
  }

  notifyFocus(): void {
    if (this.inactive() || !this.monitorSpec) return;
    this.pool.post(this.spec.terminalId, { type: "focus", terminalId: this.spec.terminalId });
  }

  startSubmissionCapture(
    captureId: number,
    submittedText: string,
    publish: SubmissionCapturePublish
  ): boolean {
    // With its `create` dropped there is no session to start in, and the start
    // would be dropped with nothing ever answering it.
    if (this.inactive() || this.sessionCreatePending) return false;
    // The worker orders messages per terminal, so with the hold posted first
    // the start lands behind every byte fed before the write.
    if (!this.flushHeldFeed()) return false;
    const sent = this.pool.post(this.spec.terminalId, {
      type: "submission-capture-start",
      terminalId: this.spec.terminalId,
      captureId,
      text: submittedText,
    });
    if (!sent) return false;
    this.captures.set(captureId, {
      publish,
      last: { text: "", truncated: false, state: "capturing" },
    });
    return true;
  }

  closeSubmissionCapture(): void {
    if (this.captures.size === 0 || this.inactive()) return;
    if (!this.flushHeldFeed()) return this.settleCaptures("lost");
    const sent = this.pool.post(this.spec.terminalId, {
      type: "submission-capture-close",
      terminalId: this.spec.terminalId,
    });
    // Unclosed, the capture would take the next submission's output as its own.
    if (!sent) this.settleCaptures("lost");
  }

  private takeCaptureEvent(
    msg: Extract<WorkerToHostMessage, { type: "submission-capture" }>
  ): void {
    const capture = this.captures.get(msg.captureId);
    if (capture === undefined) return;
    capture.last = msg.output;
    if (msg.output.state !== "capturing") this.captures.delete(msg.captureId);
    capture.publish(msg.captureId, msg.output);
  }

  /** End every capture on what it last published: the worker will send no more for them. */
  private settleCaptures(state: "closed" | "lost"): void {
    const pending = [...this.captures];
    this.captures.clear();
    for (const [id, capture] of pending) capture.publish(id, { ...capture.last, state });
  }

  notifySubmission(): void {
    if (this.inactive() || !this.monitorSpec) return;
    this.pool.post(this.spec.terminalId, {
      type: "submission",
      terminalId: this.spec.terminalId,
    });
  }

  startMonitor(opts: MonitorStartOptions): void {
    if (this.inactive() || this.monitorSpec) return;
    this.monitorSpec = opts;
    this.postAgentContext();
    const processState = this.delegate.getProcessState();
    this.pool.post(this.spec.terminalId, {
      type: "monitor-start",
      terminalId: this.spec.terminalId,
      agentId: opts.agentId,
      initialState: opts.initialState,
      skipInitialStateEmit: opts.skipInitialStateEmit,
      hasProcessValidator: processState !== null,
      pollingIntervalMs: this.pollingIntervalMs,
    });
    // Without a validator in the worker there is nothing to mirror into.
    if (processState !== null) this.startProcessStatePush(processState);
  }

  stopMonitor(): void {
    if (this.released) return;
    this.stopProcessStatePush();
    if (!this.monitorSpec) return;
    this.monitorSpec = null;
    if (this.detached) return;
    this.pool.post(this.spec.terminalId, {
      type: "monitor-stop",
      terminalId: this.spec.terminalId,
    });
  }

  reconfigureMonitor(agentId: string, _patternConfig?: PatternDetectionConfig): void {
    if (this.inactive() || !this.monitorSpec) return;
    // The worker recompiles the pattern config from the (mirrored) agent
    // registry — RegExp banks never cross the thread boundary.
    this.monitorSpec = { ...this.monitorSpec, agentId };
    this.postAgentContext();
    this.pool.post(this.spec.terminalId, {
      type: "monitor-reconfigure",
      terminalId: this.spec.terminalId,
      agentId,
    });
  }

  setPollingInterval(intervalMs: number): void {
    this.pollingIntervalMs = intervalMs;
    if (this.inactive() || !this.monitorSpec) return;
    this.pool.post(this.spec.terminalId, {
      type: "set-polling-interval",
      terminalId: this.spec.terminalId,
      intervalMs,
    });
  }

  hasMonitor(): boolean {
    return this.monitorSpec !== null;
  }

  setScrollback(lines: number): boolean {
    if (this.inactive()) return false;
    this.currentScrollback = lines;
    this.pool.post(this.spec.terminalId, {
      type: "set-scrollback",
      terminalId: this.spec.terminalId,
      lines,
    });
    return true;
  }

  getViewportLines(n: number): string[] {
    return this.viewportLines.slice(-n);
  }

  getCursorLine(): string | null {
    return this.cursorLine;
  }

  isBracketedPasteMode(): boolean {
    return !this.inactive() && this.bracketedPasteMode;
  }

  async serialize(options?: SerializeReadOptions): Promise<SerializedTerminalSnapshot | null> {
    if (this.inactive()) return null;
    const flushed = this.flushHeldFeed();
    const since = this.continuousSince;
    const result = await this.pool.request(
      this.spec.terminalId,
      "serialize",
      options?.tailRows !== undefined
        ? {
            tailRows: options.tailRows,
            ...(options.markHistory ? { markHistory: true as const } : {}),
          }
        : undefined
    );
    const snapshot = asSnapshot(result);
    if (!snapshot || (flushed && !this.continuityLost)) {
      if (snapshot?.historyMark) {
        this.historyMarkContinuity = { token: snapshot.historyMark.token, since };
      }
      return snapshot;
    }
    // Held output the worker never received is missing from this snapshot,
    // and from the rows its mark would count.
    const { continuation: _dropped, historyMark: _unfenced, ...screenOnly } = snapshot;
    return screenOnly;
  }

  async serializeHistory(token: number): Promise<SerializedTerminalSnapshot | null> {
    if (this.inactive()) return null;
    const mark = this.historyMarkContinuity;
    // A superseded token leaves the newer mark for the view that holds it.
    if (mark?.token !== token) return null;
    this.historyMarkContinuity = undefined;
    const since = mark.since;
    // A mirror that lost output since the mark could have moved the cut in a
    // way the view's pane never did.
    if (since !== this.continuousSince || !this.flushHeldFeed()) return null;
    const history = asSnapshot(
      await this.pool.request(this.spec.terminalId, "serialize-history", { historyMark: token })
    );
    return history !== null && !this.inactive() && this.continuousSince === since ? history : null;
  }

  async serializeScreen(): Promise<SerializedTerminalSnapshot | null> {
    if (this.inactive()) return null;
    // A hold that can't reach the worker is output the screen would miss.
    const since = this.continuousSince;
    if (!this.flushHeldFeed()) return null;
    const snapshot = asSnapshot(await this.pool.request(this.spec.terminalId, "serialize-screen"));
    // A slot rebuilt or a chunk dropped meanwhile left a mirror that never
    // saw some of what was fed before the request.
    return snapshot !== null && !this.inactive() && this.continuousSince === since
      ? snapshot
      : null;
  }

  async serializeForPersistence(): Promise<SerializedTerminalSnapshot | null> {
    if (this.inactive() || this.persistSuppressed) return null;
    this.flushHeldFeed();
    const result = await this.pool.request(this.spec.terminalId, "serialize-persistence");
    return asSnapshot(result);
  }

  async captureFinalSnapshot(): Promise<AnalysisFinalCapture> {
    if (this.inactive()) return { snapshot: null, persistence: null };
    this.flushHeldFeed();
    const result = await this.pool.request(this.spec.terminalId, "final-snapshot");
    const wire = asFinalSnapshot(result);
    if (!wire) return { snapshot: null, persistence: null };
    return {
      snapshot: wire.snapshot,
      persistence: this.persistSuppressed
        ? null
        : wire.persistenceMatchesSnapshot
          ? wire.snapshot
          : wire.persistence,
    };
  }

  observedSince(): number | null {
    return this.inactive() ? null : this.continuousSince;
  }

  release(): void {
    if (this.released) return;
    // A capture still open gets its last frame first (#16210): the hold goes
    // to the worker, the close behind it, and the session is freed once the
    // final comes back, since freeing would close it on whatever had parsed.
    const awaitFinal =
      this.captures.size > 0 &&
      !this.detached &&
      !this.sessionCreatePending &&
      this.flushHeldFeed() &&
      this.pool.post(this.spec.terminalId, {
        type: "submission-capture-close",
        terminalId: this.spec.terminalId,
      });
    this.released = true;
    this.stopProcessStatePush();
    this.monitorSpec = null;
    // Drop any host-side hold (up to the hard cap) — no future ack will arrive
    // to flush it once the slot is freed.
    this.heldFeed = null;
    this.outstandingFeedBytes = 0;
    if (!awaitFinal) {
      this.finishRelease();
      return;
    }
    this.releaseTimer = setTimeout(() => this.finishRelease(), CAPTURE_FINAL_GRACE_MS);
    this.releaseTimer.unref?.();
  }

  private finishRelease(): void {
    if (this.releaseTimer !== undefined) clearTimeout(this.releaseTimer);
    this.releaseTimer = undefined;
    this.settleCaptures("closed");
    // A terminal registered under the same id since has replaced this
    // session with its own, which a `free` would now delete.
    if (!this.detached && (this.pool.owns?.(this.spec.terminalId, this) ?? true)) {
      this.pool.post(this.spec.terminalId, {
        type: "free",
        terminalId: this.spec.terminalId,
      });
    }
    this.pool.unregister(this.spec.terminalId, this);
  }

  handleWorkerEvent(msg: WorkerToHostMessage): void {
    if (this.released) {
      if (msg.type !== "submission-capture" || this.releaseTimer === undefined) return;
      this.takeCaptureEvent(msg);
      if (this.captures.size === 0) this.finishRelease();
      return;
    }
    switch (msg.type) {
      case "data-ack":
        this.handleDataAck(msg.epoch, msg.bytes);
        return;
      case "activity-state": {
        // A superseded generation's mirror isn't the screen now (#18538): what
        // it says only of a dialog is dropped, and its dialog reading still
        // holds sends but can't end the hold the rebuild put on the record.
        const superseded = msg.epoch !== undefined && msg.epoch !== this.feedEpoch;
        if (superseded && msg.metadata?.approvalHeld !== undefined) return;
        this.delegate.onActivityState(msg.spawnedAt, msg.state, msg.metadata);
        if (superseded && readsDialog(msg.metadata)) {
          this.delegate.onMonitorReseeded?.(this.reseededAt);
        }
        return;
      }
      case "waiting-timeout":
        this.delegate.onWaitingTimeout(msg.spawnedAt);
        return;
      case "boot-complete":
        this.delegate.onBootComplete(msg.timestamp);
        return;
      case "reply-candidate":
        // A superseded generation's mirror, or an earlier registration's under
        // the same id, parsed output this slot does not hold.
        if (msg.epoch === this.feedEpoch && msg.spawnedAt === this.spec.spawnedAt) {
          this.delegate.onReplyCandidate?.(msg.data, msg.replyTag);
        }
        return;
      case "title":
        if (msg.epoch === this.feedEpoch && msg.spawnedAt === this.spec.spawnedAt) {
          this.delegate.onTitleChange?.(msg.title);
        }
        return;
      case "submission-capture":
        this.takeCaptureEvent(msg);
        return;
      case "viewport":
        this.viewportLines = msg.lines;
        this.cursorLine = msg.cursorLine;
        this.bracketedPasteMode = msg.bracketedPasteMode;
        this.delegate.onViewport(msg.lines);
        return;
      default:
        return;
    }
  }

  /**
   * Called by the pool after the assigned worker died and a replacement is
   * available (respawn or reassignment). Rebuilds the slot with FRESH state:
   * no session restore (a phantom restore banner must not surface in wake
   * snapshots) and persistence suppressed until real output dirties the new
   * buffer, so the fresh empty buffer can't clobber a good on-disk snapshot.
   */
  handleWorkerLost(): void {
    if (this.released) {
      // A capture's final can no longer come.
      if (this.releaseTimer !== undefined) {
        this.settleCaptures("lost");
        this.finishRelease();
      }
      return;
    }
    // The dead worker's queued messages (and their acks) are gone — the ledger
    // reset and epoch bump happen in rebuildFreshSlot.
    this.rebuildFreshSlot();
  }

  private handleDataAck(epoch: number, bytes: number): void {
    // Stale ack from a superseded generation (worker loss / feed overflow
    // recreated the slot). Ignoring it keeps the fresh ledger honest —
    // otherwise a late pre-reset ack debits bytes the new generation never
    // posted, and under sustained output that skew defeats hold decisions.
    if (epoch !== this.feedEpoch) return;
    this.outstandingFeedBytes = Math.max(0, this.outstandingFeedBytes - bytes);
    if (
      this.heldFeed !== null &&
      this.outstandingFeedBytes <= this.flowControl.lowWatermark &&
      !this.inactive()
    ) {
      const held = this.heldFeed;
      this.heldFeed = null;
      this.postData(held.data, held.flags, held.replyTags);
    }
  }

  // Hard-cap escape hatch: the worker is so far behind that the host-side
  // hold has grown past the cap. Drop the hold and rebuild the slot fresh —
  // detection continues from live output with a fresh buffer instead of the
  // host accumulating unbounded memory. Analysis-only degradation (renderer
  // path unaffected); persistence stays suppressed until real output dirties
  // the fresh buffer (same machinery as worker respawn).
  private overflowResetSlot(): void {
    const heldLength = this.heldFeed?.data.length ?? 0;
    console.error(
      `[WorkerAnalysisBackend] Analysis feed overflow for ${this.spec.terminalId} ` +
        `(held ${heldLength} chars past cap ${this.flowControl.holdHardCap}); ` +
        `dropping held output and rebuilding the analysis slot fresh`
    );
    this.rebuildFreshSlot();
  }

  // Shared slot rebuild for worker-loss and feed-overflow: fresh buffer, no
  // session restore (a phantom restore banner must not surface in wake
  // snapshots), persistence suppressed until real output dirties the new
  // buffer, monitor restarted with preserve-state semantics. Bumps the feed
  // epoch and resets the flow-control ledger so acks from the old generation
  // (and the dropped hold) can't debit the new one.
  private rebuildFreshSlot(): void {
    const carriesBracketedPaste = this.bracketedPasteMode || this.bracketedPasteSeedPending;
    // The fresh slot starts with an empty mirror, so the capture lost its rows.
    this.settleCaptures("lost");
    this.loseContinuity();
    this.feedEpoch++;
    this.outstandingFeedBytes = 0;
    this.heldFeed = null;
    this.viewportLines = [];
    this.cursorLine = null;
    this.bracketedPasteMode = false;
    this.persistSuppressed = true;
    // The old mirror is gone, so its last reported grid says nothing about the
    // replacement; the `create` below carries the geometry instead, and a
    // dropped create leaves it unknown exactly like a dropped resize.
    this.observedMirrorGeometry = null;
    const created = this.pool.post(this.spec.terminalId, {
      type: "create",
      terminalId: this.spec.terminalId,
      cols: this.lastCols,
      rows: this.lastRows,
      scrollback: this.currentScrollback,
      restore: false,
      spawnedAt: this.spec.spawnedAt,
      epoch: this.feedEpoch,
      bracketedPasteMode: carriesBracketedPaste,
    });
    // The create carries the geometry, so landing it converges the mirror and
    // dropping it leaves no session at all — the two failure states this slot
    // can be in, and both are cleared by the same successful post.
    this.geometryPostFailed = !created;
    this.sessionCreatePending = !created;
    // The program set bracketed paste once and won't say so again; without
    // the carry the fresh mirror would report it off for as long as the
    // program runs, and context injection would refuse a perfectly good agent.
    // Riding on `create` makes it land with the session or not at all.
    this.bracketedPasteMode = carriesBracketedPaste && created;
    this.bracketedPasteSeedPending = carriesBracketedPaste && !created;
    if (this.monitorSpec) {
      this.postAgentContext();
      // Preserve-state semantics (mirrors the in-thread preserveState path):
      // no boot "busy" re-emit, and a host FSM mid-work seeds the fresh
      // monitor busy — the monitor's idle/completion transitions only run
      // from its internal busy state, so seeding idle would strand a quietly
      // working agent in the host's "working" state forever.
      const agentState = this.delegate.getAgentContext().agentState;
      this.pool.post(this.spec.terminalId, {
        type: "monitor-start",
        terminalId: this.spec.terminalId,
        agentId: this.monitorSpec.agentId,
        initialState: agentState === "working" ? "busy" : "idle",
        skipInitialStateEmit: true,
        hasProcessValidator: this.delegate.getProcessState() !== null,
        pollingIntervalMs: this.pollingIntervalMs,
      });
      // The fresh session starts from its own default, not what the old one held.
      this.lastPushedProcessState = null;
      this.pushProcessState();
      this.reseededAt = Date.now();
      this.delegate.onMonitorReseeded?.(this.reseededAt);
    }
  }

  /** No workers left to host this terminal — degrade to inert analysis. */
  handleDetached(): void {
    if (this.released) {
      // No worker is left to send a capture's final.
      if (this.releaseTimer !== undefined) {
        this.detached = true;
        this.settleCaptures("lost");
        this.finishRelease();
      }
      return;
    }
    this.detached = true;
    this.settleCaptures("lost");
    this.stopProcessStatePush();
    // No worker to flush a hold into — drop it and zero the ledger.
    this.heldFeed = null;
    this.outstandingFeedBytes = 0;
    console.error(
      `[WorkerAnalysisBackend] No analysis worker available for ${this.spec.terminalId}; agent-state analysis disabled for this terminal`
    );
  }

  /**
   * Mark output lost to the mirror. The stamp always moves, even for a second
   * loss in the same millisecond or a clock stepped back, so a reader that
   * compares `observedSince` across a span sees every loss inside it.
   */
  private loseContinuity(): void {
    this.continuityLost = true;
    this.continuousSince = Math.max(Date.now(), this.continuousSince + 1);
  }

  private inactive(): boolean {
    return this.released || this.detached;
  }

  private postAgentContext(): void {
    const ctx = this.delegate.getAgentContext();
    this.pool.post(this.spec.terminalId, {
      type: "agent-context",
      terminalId: this.spec.terminalId,
      agentLive: ctx.agentLive,
      agentState: ctx.agentState,
    });
  }

  private pushProcessState(
    state: { hasActiveChildren: boolean; cpuUsage: number } | null = this.delegate.getProcessState()
  ): void {
    if (!state) return;
    const last = this.lastPushedProcessState;
    if (
      last !== null &&
      last.hasActiveChildren === state.hasActiveChildren &&
      last.cpuUsage === state.cpuUsage
    ) {
      return;
    }
    const posted = this.pool.post(this.spec.terminalId, {
      type: "process-state",
      terminalId: this.spec.terminalId,
      hasActiveChildren: state.hasActiveChildren,
      cpuUsage: state.cpuUsage,
    });
    // An undelivered value is retried on the next refresh.
    if (posted) this.lastPushedProcessState = state;
  }

  private startProcessStatePush(initial: { hasActiveChildren: boolean; cpuUsage: number }): void {
    if (this.processStateSubscription) return;
    this.lastPushedProcessState = null;
    this.pushProcessState(initial);
    this.processStateSubscription = this.delegate.onProcessTreeRefresh(() => {
      if (this.inactive() || !this.monitorSpec) return;
      this.pushProcessState();
    });
  }

  private stopProcessStatePush(): void {
    this.processStateSubscription?.();
    this.processStateSubscription = null;
    this.lastPushedProcessState = null;
  }
}
