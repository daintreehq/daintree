import type { TerminalPaddingPaint } from "./terminalPaddingPaint";
import type { HistoryBackfillJob } from "./TerminalHistoryBackfillController";
import type { Terminal, IDisposable, IMarker, ILink } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { ImageAddon } from "@xterm/addon-image";
import type { SearchAddon } from "@xterm/addon-search";
import type { WebLinksAddon } from "@xterm/addon-web-links";

import { TerminalRefreshTier, PanelKind, AgentState } from "@/types";
import type { TerminalScrollbackRestoreError } from "@shared/types/panel";
import type { TerminalGeometry } from "@shared/types/terminal";
import type { TerminalResizeResult } from "@shared/types/pty-host";
import type { PartialEscapeTracker } from "@shared/utils/terminalPartialEscapeTail";
import type { StreamRange } from "./streamFence";
import type { ParserReplySource } from "./parserReplies";
import type { SuggestedCommandLinks } from "./SuggestedCommandLinksAddon";

export type RefreshTierProvider = () => TerminalRefreshTier;

/**
 * A hovered terminal link, tagged with a structural discriminant so the
 * right-click context menu can tell a resolved file-path link (`kind: "file"`,
 * carrying the resolved `absolutePath`) from a plain URL / OSC 8 link
 * (`kind: "url"`). Avoids an `instanceof FileLink` check across the addon/service
 * module boundary. `hoveredLink` is polymorphic — real `FileLink` instances from
 * FileLinksAddon and synthetic link objects for URLs both land here.
 */
export interface TerminalLink extends ILink {
  kind: "file" | "directory" | "url";
  /** Resolved absolute path — present for `kind === "file"` and `"directory"`. */
  absolutePath?: string;
}

export type AgentStateCallback = (state: AgentState) => void;

export type PostCompleteHook = (output: string) => void | Promise<void>;

/**
 * Intent marker for a renderer/geometry resync (#11638). `force` means the user
 * explicitly asked for this repair — the Redraw action or its bulk per-worktree
 * variant — and it bypasses EXACTLY ONE guard: #10863's write-quiescence
 * deferral ({@link https://github.com/daintreehq/daintree/issues/10863}), which
 * exists to stop an AUTOMATIC out-of-band re-wrap from landing under a live
 * cursor-relative repaint. A user staring at a garbled pane has already made
 * that call, and a busy agent never opens the 300ms gap the guard waits for, so
 * without the bypass the one load-bearing step of Redraw is dead on exactly the
 * terminals it exists for.
 *
 * For an alt-screen pane the guard it bypasses is the twin of that one: the
 * wait for in-flight output to reach xterm (#16359).
 *
 * Still enforced under `force`: an alt-screen pane's wait for an open
 * synchronized-output block to close (#10805), host visibility, the
 * >=50px box floor, cell-metric availability, the serialized-restore parking,
 * and the pre-resize drain of held ingest bytes.
 *
 * Also note what `force` implies beyond the stream gate: it routes the repair
 * through the lock-exempt atomic reconcile rather than `fit()`, so it can land
 * during a resize lock (a divider drag, DnD, the project-switch suppression
 * window). That is deliberate — the lock is how the pane got stale in the
 * first place, and deferring to the end-of-transition pass is the same
 * hand-off-to-something-that-never-runs that made Redraw a no-op.
 *
 * Deliberately absent from `TerminalRevealController` and the watchdog's dep
 * signatures so no automatic path can even ask for it. The two actions that do
 * ask gate it on `isForegroundDispatch` — an agent or plugin driving Redraw on
 * a timer IS the automatic writer #10863 was written for.
 */
export interface TerminalResyncOptions {
  force?: boolean;
}

export interface ManagedTerminal {
  /** Stable terminal id — the key this instance is registered under. */
  id: string;
  terminal: Terminal;
  kind?: PanelKind;
  /** Launch hint — agent this terminal was launched to run. Not identity. */
  launchAgentId?: string;
  /** Live runtime agent identity. Set by detector promotion, cleared on demotion. */
  runtimeAgentId?: string;
  agentState?: AgentState;
  agentStateSubscribers: Set<AgentStateCallback>;
  fitAddon: FitAddon;
  /**
   * Whether this pane renders with WebGL when it's on screen, so its grid is
   * counted in that renderer's cell whichever one is attached now
   * (terminalGridMetrics). Absent, the grid follows the live renderer.
   */
  rendersWithWebGLWhenShown?: () => boolean;
  /**
   * The cell this pane's grid is counted in changed since it was last
   * measured, so no pixel dedup may skip the next measurement.
   */
  gridCellDirty?: boolean;
  /** Whether the pane's last measurement counted WebGL cells. */
  measuredForWebGL?: boolean;
  serializeAddon: SerializeAddon;
  imageAddon: ImageAddon | null;
  searchAddon: SearchAddon | null;
  searchAddonPromise?: Promise<SearchAddon | null>;
  fileLinksDisposable: IDisposable | null;
  imageLinksDisposable: IDisposable | null;
  commandLinksDisposable: SuggestedCommandLinks | null;
  /** Plugin pattern matchers (#13798), registered after every built-in provider. */
  pluginLinksDisposable: IDisposable | null;
  webLinksAddon: WebLinksAddon | null;
  // Currently-hovered link (tracked via xterm addon hover/leave callbacks).
  // Read synchronously by the right-click context menu so it reflects the
  // same detection xterm uses for plain URLs, file paths, and OSC 8 links.
  hoveredLink: TerminalLink | null;
  hostElement: HTMLDivElement;
  isOpened: boolean;
  listeners: Array<() => void>;
  /**
   * Brings the cached selection up to date before a read. Set by the listener
   * installer, which defers extracting selection text while a drag is live.
   */
  syncCachedSelection?: () => void;
  exitSubscribers: Set<(exitCode: number | null) => void>;
  parserHandler?: { dispose: () => void };
  getRefreshTier: RefreshTierProvider;
  keyHandlerInstalled: boolean;
  lastAttachAt: number;
  lastDetachAt: number;
  // Last time TerminalReflowController issued a renderer-unpause repair for this
  // terminal — throttles the repair across write/heartbeat/focus triggers.
  lastReflowAt?: number;
  // Last time the reconciliation watchdog issued a repair for this terminal —
  // per-terminal cooldown so a persistently-diverging layer never repair-loops.
  lastWatchdogRepairAt?: number;
  // Circuit breaker for the watchdog's geometry-convergence repair (#10909).
  // The cooldown only SPACES repairs; it doesn't CAP them, so a pane whose
  // proposeDimensions() never converges (e.g. a stable off-by-one column) would
  // re-wrap its full scrollback every cooldown window forever. These fields bound
  // that: count consecutive issued geometry repairs, trip after
  // WATCHDOG_MAX_GEOMETRY_REPAIR_ATTEMPTS, and log the give-up exactly once.
  geometryRepairAttempts?: number;
  // Once tripped, the geometry branch stops issuing repairs (other repair layers
  // still run). Cleared when the grid converges again or the terminal re-attaches.
  geometryRepairGaveUp?: boolean;
  // The attachGeneration the counter accrued under — a fresh incarnation reusing
  // the same id must not inherit a prior instance's give-up state (mirrors the
  // revealPendingGeneration guard).
  geometryRepairGeneration?: number;
  // Circuit breaker for the watchdog's renderer-unpause repair (#11800). xterm's
  // `_isPaused` is written only by its own IntersectionObserver callback, so the
  // repair has to force the flag and repaint; if something re-pauses the pane
  // every sweep, these bound the retry instead of forcing a repaint forever.
  rendererUnpauseAttempts?: number;
  // Once tripped, the paused-renderer branch stops issuing repairs — the WebGL
  // layer below it still reconciles. Cleared when a later sweep observes the
  // renderer unpaused, or when the terminal re-attaches.
  rendererUnpauseGaveUp?: boolean;
  // The attachGeneration the counter accrued under — mirrors geometryRepairGeneration.
  rendererUnpauseGeneration?: number;
  // When the last unpause repair was issued. Recovery is only believable once
  // real frames have had a chance since then: the reflow controller and the
  // watchdog both listen for visibilitychange/reveal and run in the SAME event
  // turn, so without this the watchdog would read its sibling's just-written
  // `false` as durable recovery and re-arm the breaker on a renderer that
  // nothing has actually fixed.
  rendererUnpauseAttemptedAt?: number;
  // Geometry the PTY reported holding after its last resize (#11641). The only
  // view the renderer has of the backend grid — everything else here describes
  // xterm's side.
  lastPtyResizeResult?: TerminalResizeResult;
  /**
   * Whether `lastPtyResizeResult` answers the last grid this renderer sent:
   * false from a send or an invalidation until the next reply.
   */
  ptyReplyCurrent?: boolean;
  /** The PTY/xterm split the watchdog is repairing, and how often it has tried. */
  gridSplitRepairSignature?: string;
  gridSplitRepairAttempts?: number;
  // Divergence episodes seen between the applied PTY grid and xterm's grid.
  // Counts episodes, not watchdog ticks: it advances only when the divergence
  // signature changes, so it stays in step with what was logged.
  ptyGeometryDivergenceCount?: number;
  // The PTY launchGeneration the count accrued under. Scoped to the PTY
  // incarnation, NOT attachGeneration — detaching and reattaching a pane leaves
  // the same PTY running, so its divergence history is still the pane's own.
  ptyGeometryDivergenceGeneration?: number;
  // Signature of the divergence currently being reported, so a persistently
  // split pane logs once per episode instead of once per sweep. Cleared only on
  // observed agreement.
  ptyGeometryDivergenceSignature?: string;
  // Same episode-dedup for the container-vs-xterm fit diagnostic.
  fitGeometryDivergenceSignature?: string;
  // Same episode-dedup for refused implausible grids (#12442). A hidden pane
  // whose box keeps measuring zero is asked for the same impossible grid on
  // every observer tick, and the log has to name the caller without becoming
  // the flood it exists to explain.
  implausibleGridSignature?: string;
  // Visibility tracking
  isVisible: boolean;
  lastActiveTime: number;
  // Geometry caching for resize optimization
  lastWidth: number;
  lastHeight: number;
  // Renderer policy hysteresis state
  lastAppliedTier?: TerminalRefreshTier; // The tier currently in effect
  pendingTier?: TerminalRefreshTier; // Target tier for scheduled downgrade
  tierChangeTimer?: number;
  // Resize scheduling state
  resizeJob?: AbortController;
  resizeDebounceTimer?: number;
  latestCols: number;
  latestRows: number;
  /**
   * The grid this renderer last sent the PTY, or undefined when unknown. Lets
   * `fit()` skip a commit only when the PTY is known to be on the grid already;
   * `invalidatePtyGrid` clears it wherever the PTY may have been replaced or
   * moved out of sight (host restart, pane restart, wake).
   */
  ptyCols?: number;
  ptyRows?: number;
  /**
   * Another frontend sized the PTY while this pane watched (#13282), so the
   * next resize must reach it even when xterm already holds the pane's grid.
   * Cleared by the send.
   */
  reassertPtyGrid?: boolean;
  latestWasAtBottom: boolean;
  isUserScrolledBack: boolean;

  // Viewport pinning: suppress scroll tracking during programmatic scrollToBottom
  _suppressScrollTracking?: boolean;
  // Daintree-owned ESC[3J writes (worker-mirror snapshot applies) still queued
  // or parsing on this terminal. The viewport anchor ignores erases while this
  // is non-zero so its own clears never read as an agent replay.
  pendingOwnClearWrites?: number;
  // Viewport pinning: set by wheel/keyboard events to distinguish user-initiated scroll
  _userScrollIntent?: boolean;
  // Timestamp of the most recent wheel event on the host element — used to
  // suppress the "new output" indicator while the user is actively scrolling.
  lastWheelAt?: number;

  // Timestamp of the most recent completed terminal.write() parse. Used by the
  // WebGL pool eviction scorer to protect terminals in an active write burst
  // even when pendingWrites has since drained to 0. Stamped on write-complete,
  // not write-enqueue, so it tracks rendered output rather than queue depth.
  lastWriteAt?: number;

  // Last activity marker for scroll-to-last-activity
  lastActivityMarker?: IMarker;

  // Post-complete hook: one-shot callback fired on working → waiting transition
  postCompleteHook?: PostCompleteHook;
  postCompleteMarker?: IMarker;

  // Project-switch resize suppression
  // Which suppressResizesDuringProjectSwitch arm owns the pending clear; a
  // re-arm or clearResizeSuppression supersedes it.
  resizeSuppressionToken?: number;
  isResizeSuppressed?: boolean;
  resizeSuppressionEndTime?: number;
  // A background resize that arrived while the resize lock was held (e.g. during
  // the project-switch suppression window). Stashed here and replayed when the
  // lock releases, so a window resize that lands mid-suppression isn't dropped.
  pendingBackgroundResize?: { width: number; height: number };
  // Reveal-pending guaranteed redraw (#10632). Set true when the project-switch
  // resize-suppression window clears while the host is NOT foreground-renderable
  // (still detached/occluded behind the warm anti-flash bridge on a long dwell):
  // the one-shot `resetRenderer` recovery can't run on a zero-box host without
  // self-skipping, so the obligation is handed to the reconciliation watchdog,
  // which runs the alt-buffer-safe atomic repair once DOM geometry proves the
  // pane on-screen. Owned by `revealPendingGeneration` (the attachGeneration at
  // arm time); cleared only by a successful reconcile or terminal destruction.
  revealPendingRepair?: boolean;
  revealPendingGeneration?: number;
  targetCols?: number;
  targetRows?: number;
  isAttaching?: boolean;

  // Focus state
  isFocused: boolean;
  /**
   * `performance.now()` of the last real key press or click in this pane,
   * which opens its OSC 52 clipboard window (#17327). Never stamped by PTY
   * writes made on the user's behalf.
   */
  lastUserGestureAt?: number;

  // Render backpressure / synchronization hints
  pendingWrites?: number;
  // Retained as a permanently-false field: the wake/resync machinery was removed
  // (terminals stay fully live in the background), so nothing arms this anymore.
  // The reveal guard (wakeForFocus) and the reconciliation watchdog still read
  // it; kept false to avoid churning that read surface.
  needsWake?: boolean;

  // First-paint perf instrumentation (#9809). terminalOpenStartedAt is stamped
  // (performance.now()) just before terminal.open() in attach(); the first real
  // write reads it to emit TERMINAL_FIRST_WRITE with an open→first-byte delta.
  // hasEmittedFirstWriteMark gates that mark to once per terminal.
  terminalOpenStartedAt?: number;
  hasEmittedFirstWriteMark?: boolean;

  // Sticky receipt flag (#12754): true once any host output or restored
  // snapshot has reached this xterm. Unlike hasEmittedFirstWriteMark it is not
  // reset on re-attach — it describes the buffer, not the mount. A pane that
  // never gets it is the only candidate for missing-output recovery.
  hasReceivedOutput?: boolean;
  // Missing-output recovery bookkeeping (TerminalOutputRecovery): when the
  // watchdog first saw this pane on-screen and never-fed, when the next probe
  // may run, whether one is in flight, and how many recoveries failed.
  outputRecoveryFirstSeenAt?: number;
  outputRecoveryNextProbeAt?: number;
  outputRecoveryInFlight?: boolean;
  outputRecoveryFailures?: number;
  outputRecoveryGaveUp?: boolean;

  // One-shot flag (#9702): a fullWakeForVisibilityRestore was requested while
  // this terminal was mid-attach (isAttaching) and skipped to avoid racing the
  // attach. Consumed by notifyAttachSettledWaiters, which re-runs the wake once
  // attach has settled.
  pendingVisibilityWake?: boolean;

  // Typing burst timer
  inputBurstTimer?: number;

  // PTY write-burst decay state. `writeBurstDeadline` is a timestamp
  // (Date.now() + WRITE_BURST_DECAY_MS) refreshed on every write — used as an
  // O(1) extension instead of churning clearTimeout/setTimeout per write,
  // which would jank Chromium's timer queue under 60fps output floods. The
  // single `writeBurstTimer` self-rearms if the deadline was extended while
  // it was pending; on fire with the deadline elapsed it reverts the tier via
  // managed.getRefreshTier().
  writeBurstTimer?: number;
  writeBurstDeadline?: number;

  // Directing state: renderer-only ephemeral state for user typing into waiting agent
  canonicalAgentState?: AgentState;

  // Input lock state (read-only monitor mode)
  isInputLocked?: boolean;

  // Caller-supplied input callback (stored for reinstallation after hibernation wake)
  onInput?: (data: string) => void;

  // Incremental restore state
  writeChain: Promise<void>;
  restoreGeneration: number;
  isSerializedRestoreInProgress: boolean;
  /**
   * The grid this pane belongs on once the in-flight serialized restore
   * finishes (#11552).
   *
   * A snapshot only decodes at the width it was captured on, so a restore
   * temporarily resizes xterm to the capture grid before writing. That makes
   * `terminal.cols` a lie for the duration: an external resize applied against
   * it would be reflowed away by the normalization that follows, and a
   * successor restore reading it would adopt the capture width as "live".
   * Seeded from the real grid when the outermost restore opens the window,
   * overwritten by any resize that lands mid-replay
   * (`TerminalResizeController.resizeTerminal` parks instead of applying), and
   * drained by the restore that normalizes back. Undefined outside a restore.
   *
   * "The real grid" is `terminal.cols/rows` only for an OPENED pane. A pane that
   * has never been opened was never measured, so it still sits at whatever it
   * was constructed at; `TerminalRestoreController.intendedGeometry` seeds those
   * from the attach target or the snapshot's capture grid instead, so a restore
   * cannot strand a live background pane on a constructor default (#11718).
   */
  pendingRestoreGeometry?: TerminalGeometry;
  /**
   * Monotonic id for the currently-open serialized-restore window (#11552).
   *
   * Deliberately separate from `restoreGeneration`: that one CANCELS an
   * in-flight replay, so reusing it to identify a window would mean a snapshot
   * fetch had to abort whatever was replaying just to be able to tell whether
   * the window was still its own to close — and if the fetch then came back
   * null, it would release output over a half-replayed buffer. This only
   * answers "am I still the owner", never "should you stop".
   */
  restoreWindowToken: number;
  // Output that arrived mid-restore, replayed once the restore settles. Each
  // entry keeps the ingest batch's chunkCount so the replay write can settle
  // the SAME pending port-ack FIFO entries the batch owns — the entries are
  // deliberately NOT settled at defer time (see TerminalWriteController), so
  // the host's flow control keeps pacing the PTY while the restore runs.
  deferredOutput: Array<{
    data: string | Uint8Array;
    chunkCount: number;
    range?: StreamRange;
    // The port-ack generation the chunk arrived under, so a remote reset
    // during the restore can retire it (see terminalClient).
    ackGeneration?: number;
  }>;
  // Stream offset the last live snapshot restore covered (#12791): output
  // ending at or before it is already on screen, so the write path acks it
  // without painting. Offsets only grow for a host's lifetime, so it never
  // covers newer output; a host restart starts them over and clears it.
  streamFence?: number;
  // How far into the stream this pane's parser has taken output, and whether
  // it took all of it in order (see streamFence's StreamParseState). Cleared
  // with the fence.
  streamParsedThrough?: number;
  streamDirty?: boolean;
  // Tells the reports xterm makes while parsing from input, and which write
  // they came from (#18367). Null when this xterm doesn't allow it.
  parserReplies?: ParserReplySource | null;
  // Follows every write to `terminal`, so a serialize of this xterm can hand
  // over the escape sequence it is in the middle of.
  parserTail?: PartialEscapeTracker;

  // Background scrollback restore state — prevents double-restore and tracks
  // lifecycle. Restores are queued ("pending"), replay asynchronously
  // ("in-progress"), then settle to "done" (or reset to "none" on bail/failure).
  scrollbackRestoreState: "none" | "pending" | "in-progress" | "done";
  // Out-of-band failure channel set by TerminalRestoreController catch blocks
  // when the deferred restore replay fails (write timeout, parse error). The
  // scheduler reads this after fetchAndRestore() resolves to surface the
  // failure to the panel store. Cleared at the start of each restore attempt
  // and on the success path. See issue #8535.
  lastScrollbackRestoreError?: TerminalScrollbackRestoreError;

  // Alternate screen buffer state (tracked via xterm.js onBufferChange).
  // Used to adapt UI (remove padding) and resize strategy for TUI applications.
  isAltBuffer?: boolean;
  altBufferListeners: Set<(isAltBuffer: boolean) => void>;

  // App-painted edge colours for the normal-buffer padding (#13160), sampled
  // after renders by TerminalListenerInstaller. Absent until first sampled.
  paddingPaint?: TerminalPaddingPaint;
  paddingPaintListeners?: Set<(paint: TerminalPaddingPaint) => void>;

  // Project-switch detach state: instance is alive but not in any visible container
  isDetached?: boolean;

  // Attach generation: monotonic counter incremented on each attach().
  // Used to detect stale unmount cleanup from a previous mount site.
  attachGeneration: number;

  // Attach-reveal: hide terminal during reparent, reveal after render
  attachRevealToken: number;
  attachRevealTimer?: ReturnType<typeof setTimeout>;
  attachRevealDisposable?: { dispose: () => void };

  // Count of PTY-bound entries at the head of `listeners`, recorded before
  // installTerminalBoundListeners appends the xterm-bound ones. The split
  // point matters for the #11776 rebuild: the tail belongs to the disposed
  // Terminal and must be re-installed, the head belongs to the PTY and must
  // survive.
  ipcListenerCount: number;

  // Attach failure state (#11776). Deliberately NOT folded into `isOpened`:
  // that flag answers "has open() been completed", and overloading it with
  // "did open() succeed" is what let a permanently-unpaintable terminal look
  // healthy to every retry path. Message only — the Error itself would pin the
  // whole poisoned instance graph via its stack.
  lastAttachError?: string;
  // Consecutive automatic rebuild attempts. Bounds recovery so a terminal that
  // cannot be rebuilt (a host that is genuinely never renderable) degrades to a
  // banner rather than looping.
  attachRecoveryAttempts?: number;
  // In-flight rebuild, so concurrent triggers (attach, reveal, watchdog, the
  // banner's Retry) share one rebuild instead of racing several.
  attachRecoveryInFlight?: Promise<boolean>;
  // The custom key handler XtermAdapter installed on the current Terminal.
  // Recorded so a rebuild can re-attach it: `keyHandlerInstalled` would
  // otherwise stay true against a fresh Terminal that has no handler, leaving
  // the rebuilt pane unable to accept keyboard input.
  customKeyEventHandler?: (event: KeyboardEvent) => boolean;

  // Visibility-driven WebGL restore debounce. Show path waits ~100ms before
  // re-ensuring the addon, so rapid tab/panel toggles don't repeatedly
  // construct/dispose addons even when the manager-level mode flag is stable.
  webGLRestoreTimer?: number;

  // Visibility-driven WebGL release hysteresis. Hide path holds eligibility
  // for ~500ms before calling releaseContext, so rapid hide→show cycles don't
  // repeatedly drop/re-add the terminal to the manager's `wants` set.
  // Authoritative release paths (tier demotion, agent demotion, destroy,
  // hibernation) cancel this timer and release immediately. Note: while the
  // timer is armed, the terminal still counts toward the mode-switch
  // threshold — see TerminalWebGLManager for the trade-off.
  webGLHideTimer?: number;

  // Timestamp of the most recent scrollback shrink — a memory-pressure
  // reduceScrollback(), or a destructive restoreScrollback() or its clamp to
  // retained history. Shared cooldown so repeated shrinks don't re-allocate the
  // xterm CircularList back to back. Cleared on tier upgrade in onTierApplied
  // so the restore that re-derives capacity always runs.
  lastScrollbackReduceAt?: number;

  // Set when a memory-pressure reduce lowered this pane's limit while hidden.
  // Policy re-derives may not raise it until the pane is revealed.
  scrollbackPressureCapped?: boolean;

  // Long-hidden history release (#14220). While set, the xterm keeps parsing
  // at RELEASED_SCROLLBACK_LINES capacity and nothing may raise it until the
  // pane is shown again, which restores the ceiling and refills history from
  // the host mirror.
  historyReleased?: boolean;
  historyReleaseTimer?: ReturnType<typeof setTimeout>;
  // Released history still owed to the pane: set on reveal, cleared once a
  // refill lands, so a failed one is retried on the next reveal.
  historyRefillPending?: boolean;
  historyRefill?: Promise<void>;
  // The dwell of a pane whose project view is cached (#18368), beside the
  // hidden-pane one so a quick switch back leaves that deadline alone.
  cachedReleaseTimer?: ReturnType<typeof setTimeout>;
  // Released while its project view was cached (#18368). Its history comes
  // back behind a screen repaint, as a skipped pane's does, not through the
  // refill: `pending` until the pane is shown again, `queued` once the repaint
  // pass owes it, cleared when that pass puts the history back.
  cachedHistoryOwed?: "pending" | "queued";
  // Settles once a queued pane's screen has been repainted, so a search waits
  // for the rows reserved behind it rather than running over the floor.
  cachedHistoryScreen?: { settled: Promise<void>; settle: () => void };
  // A skipped pane's screen repaint is reading its snapshot. The reset it ends
  // with would replay over an exit's refill and marker, so an exit meanwhile
  // holds both until the screen has landed.
  screenRepaintPending?: boolean;
  // History rows reserved behind a skip repaint's screen, still to be filled
  // from the host mirror (#18366).
  historyBackfill?: HistoryBackfillJob;
  // While the refill replays, typing is held: `isInputLocked` is the
  // effective lock, `inputLockedByUser` the pane's own setting under it.
  historyRefilling?: boolean;
  inputLockedByUser?: boolean;
  // Holders reading history a release would drop (an open search).
  historyPins?: number;
  ptyExited?: boolean;
  // The exit marker, kept so a refill that replays over it can write it again.
  exitLine?: string;
  exitLineShown?: boolean;
}

export const TIER_DOWNGRADE_HYSTERESIS_MS = 500;

// Idle window after the last PTY write before the BURST tier decays back to
// the panel's natural tier (FOCUSED/VISIBLE/...). Independent of
// TIER_DOWNGRADE_HYSTERESIS_MS — that is the policy's downgrade debounce
// inside TerminalRendererPolicy; this is the activity-window inside
// TerminalInstanceService. They are separately tunable even though they
// happen to share the same default value.
export const WRITE_BURST_DECAY_MS = 500;

// Cooldown between consecutive reduceScrollback() calls for the same terminal.
// Each call mutates `terminal.options.scrollback`, which xterm 6.0 turns into
// a BufferSet.setup() that recreates the internal CircularList — cheap once,
// but rapid repetition under tab oscillation produces GC pressure. 2000ms
// covers the typical ~1s flip cadence with margin. The 500ms tier-downgrade
// hysteresis is additive, not a replacement.
export const SCROLLBACK_REDUCE_COOLDOWN_MS = 2000;

// How long a pane must stay hidden before its renderer history is released
// (#14220). Long enough that ordinary navigation between worktrees and tabs
// never pays a restore.
export const HISTORY_RELEASE_DWELL_MS = 10 * 60 * 1000;

// How long a cached project view's panes keep their history (#18368). Nobody
// can see them, and showing the project puts the history back behind the live
// screen without holding typing or output, so this is far shorter. Long enough
// that switching straight back pays nothing.
export const CACHED_VIEW_HISTORY_RELEASE_DWELL_MS = 2 * 60 * 1000;

// Capacity a released terminal keeps. Covers the `@terminal` token's 100-line
// read while costing well under a megabyte at agent widths.
export const RELEASED_SCROLLBACK_LINES = 200;

// Recency window for classifying a terminal as "in an active write burst" in
// the WebGL pool eviction scorer. A terminal whose lastWriteAt is within this
// window is protected from eviction even after pendingWrites drains to 0, so a
// streaming agent doesn't lose its slot in the gap between output chunks.
// Mirrors SCROLLBACK_REDUCE_COOLDOWN_MS — same 2s burst-cadence assumption.
export const WRITE_BURST_RECENCY_MS = 2000;

export const INCREMENTAL_RESTORE_CONFIG = {
  chunkBytes: 32768,
  timeBudgetMs: 10,
  indicatorThresholdBytes: 262144,
} as const;

// Trailing-edge window for `scheduleBatchResize`. A burst of grid open/close
// resizes within this gap collapses into one pass — long enough to coalesce a
// rapid close stream, short enough that survivors settle promptly after it.
// Lives here (not in TerminalInstanceService) so the paint-fabric compositor
// can coalesce its cross-surface pass on identical timing without importing
// the service module it is imported by.
export const GRID_RESIZE_COALESCE_MS = 120;

/**
 * Tiers eligible for a live WebGL context: the user is actively looking at
 * the terminal (FOCUSED), it just received a typing burst (BURST), or it is
 * visible in a non-focused split (VISIBLE). BACKGROUND/HIDDEN tiers release
 * the WebGL context to free a pool slot. Centralised so the four call sites
 * (renderer policy `onTierApplied`, visibility-driven restore, attach open
 * path, agent promotion) stay in lockstep.
 *
 * VISIBLE is included because xterm's pixel-perfect block / box-drawing /
 * Powerline glyph rendering only works under the WebGL or canvas renderer —
 * the DOM renderer always falls back to the configured font, which
 * mangles glyphs like U+2584 (agent ASCII-art headers, TUI box-drawing).
 * Limiting WebGL to FOCUSED|BURST visibly degraded rendering on every
 * unfocused-but-visible pane in tiled fleets — for standard terminals as much
 * as agents (#11193), which is why eligibility is identity-neutral.
 */
export function isWebGLEligibleTier(tier: TerminalRefreshTier | undefined): boolean {
  return (
    tier === TerminalRefreshTier.FOCUSED ||
    tier === TerminalRefreshTier.BURST ||
    tier === TerminalRefreshTier.VISIBLE
  );
}
