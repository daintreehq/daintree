import { terminalClient } from "@/clients";
import type { ManagedTerminal } from "./types";
import { INCREMENTAL_RESTORE_CONFIG } from "./types";
import { logWarn, logError } from "@/utils/logger";
import type { TerminalScrollbackRestoreError } from "@shared/types/panel";
import type {
  SerializedTerminalSnapshot,
  SnapshotContinuation,
  TerminalGeometry,
} from "@shared/types/terminal";
import { isUsableTerminalGeometry } from "@shared/types/terminal";
import { PARSER_GROUND, isOverflowStandIn } from "@shared/utils/terminalPartialEscapeTail";
import { clearStreamOffsets, type StreamRange } from "./streamFence";
import { resumeXtermRender, suspendXtermRender } from "./xtermRenderSuspension";

const SKIP_SCREEN_PAINT_HOLD = "skip-screen";

function classifyRestoreError(error: unknown): TerminalScrollbackRestoreError {
  const timestamp = Date.now();
  if (error instanceof Error) {
    if (error.message === "Write timeout") {
      return { type: "timeout", message: error.message, timestamp };
    }
    // xterm.js parser throws plain Error with messages starting with "Parser"
    // or containing "parse"; fall through to generic "error" otherwise. Keep
    // the message verbatim so the banner shows the underlying cause.
    if (/pars/i.test(error.message)) {
      return { type: "parse", message: error.message, timestamp };
    }
    return { type: "error", message: error.message, timestamp };
  }
  return { type: "error", message: String(error), timestamp };
}

// Read through a function so the checks after an await aren't narrowed by the
// entry guard: both fields change while the snapshot fetch is in flight.
function hasBeenFed(managed: ManagedTerminal): boolean {
  return managed.hasReceivedOutput === true || managed.deferredOutput.length > 0;
}

export type MissingOutputRecoveryOutcome =
  | "recovered"
  | "no-host-output"
  | "live-output"
  | "stale"
  | "failed";

/**
 * How a screen-first repaint ended: `"complete"` when the screen held the
 * whole buffer, `"history-owed"` when the history behind it still has to be
 * restored (or the screen could not be painted on its own and the full
 * restore has to do both), `"failed"` when nothing was painted.
 */
export type ScreenRepaintOutcome = "complete" | "history-owed" | "failed";

export interface FetchAndRestoreOptions {
  /**
   * Hold the reset until every write xterm already accepted has parsed. A
   * pane resynced while live output is backed up has chunks in xterm's write
   * buffer that `reset()` does not discard, so they would land on the cleared
   * grid ahead of the snapshot. The restore window stops new writes reaching
   * xterm, so one barrier write settles the backlog. If it doesn't parse in
   * time the restore is abandoned rather than painted over stale output.
   */
  settlePendingWrites?: boolean;
  /**
   * Abort to give up while the snapshot is still on its way: the window closes
   * and held output replays at once, and a late snapshot is never applied. A
   * replay already under way finishes; it is writing a snapshot that is good.
   */
  signal?: AbortSignal;
  /**
   * The host snapshot is the pane's truth and the pane may be streaming:
   * settles pending writes as `settlePendingWrites` does, and takes an empty
   * snapshot as a blank screen rather than as nothing to restore. Never
   * starts while another restore owns the pane (its writer could still queue
   * a chunk behind the barrier); the caller retries.
   */
  authoritative?: boolean;
  /**
   * Runs once the snapshot is in hand, before the pane is reset, while the
   * window still holds live output. False gives the restore up.
   */
  beforeReset?: (snapshot: SerializedTerminalSnapshot) => Promise<boolean>;
  /**
   * Runs once the snapshot has parsed at its capture grid, before the window
   * closes (and with it any corrective resize) and before the output held
   * meanwhile is written.
   */
  onParsed?: (snapshot: SerializedTerminalSnapshot) => void;
}

// Bounds the barrier `settlePendingWrites` waits on. A parser that can't get
// through the backlog in this long won't paint a snapshot either.
const PENDING_WRITES_SETTLE_TIMEOUT_MS = 5000;

const ABORTED = Symbol("aborted");

const SYNCHRONIZED_OUTPUT_BEGIN = "\x1b[?2026h";

// The modes SerializeAddon appends after the content, one at a time from the
// end, behind the scroll region it writes last and the cursor the host puts
// back after it. Only those that change what a
// key or a paste sends are lifted ahead of the replay. Focus reporting answers
// its own set with a report, and mouse tracking would report clicks before the
// SGR encoding the host appends to the snapshot is set.
// eslint-disable-next-line no-control-regex -- the escapes SerializeAddon writes
const TRAILING_SERIALIZED_MODE = /\x1b\[(\?\d+[hl]|4h)$/;
// eslint-disable-next-line no-control-regex -- the escapes SerializeAddon writes
const TRAILING_SCROLL_REGION = /\x1b\[\d+;\d+r(?:\x1b\[\d+;\d+H)?$/;
const INPUT_MODES = new Set(["?1h", "?66h", "?2004h"]);
const SERIALIZED_MODES_MAX_LENGTH = 160;

/**
 * The input modes a serialized snapshot ends on, to set ahead of its content.
 * A reset clears them and the snapshot only sets them again once its last row
 * has parsed, so typing into a pane mid-replay would otherwise be encoded for
 * a terminal the program never asked for: an arrow without DECCKM, a paste
 * without its brackets.
 */
export function leadingInputModes(serializedState: string): string {
  let rest = serializedState
    .slice(-SERIALIZED_MODES_MAX_LENGTH)
    .replace(TRAILING_SCROLL_REGION, "");
  let modes = "";
  for (let match = TRAILING_SERIALIZED_MODE.exec(rest); match;) {
    if (INPUT_MODES.has(match[1]!)) modes = match[0] + modes;
    rest = rest.slice(0, match.index);
    match = TRAILING_SERIALIZED_MODE.exec(rest);
  }
  return modes;
}

// A zero-length write still runs its callback in order; an empty string would
// end xterm's sync drain and drop what is queued behind it (see streamFence).
const WRITE_BARRIER = new Uint8Array(0);

/**
 * Resets what a screen repaint replaces and leaves the history above it
 * (#18452): what a soft reset would put back, one sequence at a time, because
 * the image addon takes DECSTR and RIS as a reason to drop every image,
 * history's included. SGR, the scroll margins, insert and origin modes,
 * autowrap, the cursor, cursor-key and keypad modes, reverse wrap, bracketed
 * paste, focus reports, the charsets, the kitty keyboard flags and an open
 * hyperlink. The snapshot that follows turns back on what the host has on.
 */
const SCREEN_RESET_KEEPING_HISTORY =
  "\x1b[0m\x1b[r\x1b[4l\x1b[?6l\x1b[?7h\x1b[?25h\x1b[?1l\x1b>\x1b[?45l\x1b[?2004l\x1b[?1004l" +
  "\x1b(B\x1b)B\x1b*B\x1b+B\x0f\x1b[=0;1u\x1b]8;;\x1b\\";

// Mouse tracking and its encoding, each reset only when the host sets none
// of its group: an agent's parser handler can refuse the snapshot's attempt
// to turn one back on.
const MOUSE_TRACKING_MODES = ["9", "1000", "1002", "1003"];
const MOUSE_ENCODING_MODES = ["1005", "1006", "1015", "1016"];

function mouseReset(data: string): string {
  let reset = "";
  for (const group of [MOUSE_TRACKING_MODES, MOUSE_ENCODING_MODES]) {
    if (group.some((mode) => data.includes(`\x1b[?${mode}h`))) continue;
    for (const mode of group) reset += `\x1b[?${mode}l`;
  }
  return reset;
}

/**
 * Leaves the pane's history and clears its active screen for a repaint
 * (#18452). Row by row: ED 2 disposes the marker an image keeps on its last
 * row, and with it the whole bitmap, the rows in history included; EL leaves
 * markers alone. Neither scrolls, since Daintree never sets
 * `scrollOnEraseInDisplay`. The main screen's top row is erased with ECH,
 * which keeps its wrap flag: a line wrapping up into history stays one line
 * when it next reflows, and the screen-only snapshot can't say it was.
 */
function screenClearKeepingHistory(terminal: ManagedTerminal["terminal"], data: string): string {
  let clear = SCREEN_RESET_KEEPING_HISTORY + mouseReset(data);
  const keepsTopWrap = terminal.buffer.active.type === "normal";
  for (let row = 1; row <= terminal.rows; row++) {
    clear += `\x1b[${row};1H` + (row === 1 && keepsTopWrap ? `\x1b[${terminal.cols}X` : "\x1b[2K");
  }
  return clear + "\x1b[H";
}

// How SerializeAddon leads into the alternate screen's rows.
const SERIALIZED_ALT_SCREEN_ENTRY = "\x1b[?1049h\x1b[H";

function gridFitsPane(managed: ManagedTerminal, snapshot: SerializedTerminalSnapshot): boolean {
  return snapshot.cols === managed.terminal.cols && snapshot.rows === managed.terminal.rows;
}

/**
 * Whether the host's screen is the one the pane shows, main or alternate
 * (#18452). A repaint never switches: either way the switch resets the main
 * screen's state, its margins among it, which the snapshot only carries for
 * the active screen, and leaving runs the exit hook, which applies a resize
 * parked for the app's exit. A pane on the alternate screen takes only the
 * host's alternate frame.
 */
function sameScreenAsPane(managed: ManagedTerminal, snapshot: SerializedTerminalSnapshot): boolean {
  const paneOnAlt = managed.terminal.buffer.active.type === "alternate";
  return paneOnAlt === snapshot.data.includes(SERIALIZED_ALT_SCREEN_ENTRY);
}

/** What a repaint writes of a host screen: only the alternate frame, for a pane already on it. */
function screenToPaint(terminal: ManagedTerminal["terminal"], data: string): string {
  if (terminal.buffer.active.type !== "alternate") return data;
  const entry = data.indexOf(SERIALIZED_ALT_SCREEN_ENTRY);
  return entry < 0 ? data : data.slice(entry + SERIALIZED_ALT_SCREEN_ENTRY.length);
}

type ScreenRead = "full" | "screen" | "screen-keeping-history";

type FetchedRestore =
  | { kind: "restored"; partial: boolean }
  | { kind: "unfenced" }
  | { kind: "moved" }
  | { kind: "failed" };

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export interface RestoreControllerDeps {
  getInstance: (id: string) => ManagedTerminal | undefined;
  // chunkCount travels with each replayed deferred batch: the batch's pending
  // port-ack FIFO entries were deliberately NOT settled at defer time, so the
  // replay write must settle exactly them (see TerminalWriteController).
  writeData: (
    id: string,
    data: string | Uint8Array,
    chunkCount: number,
    range?: StreamRange,
    ackGeneration?: number
  ) => void;
}

// Slice a chunk without splitting a UTF-16 surrogate pair. xterm 6's parser
// already buffers partial ANSI/UTF-8 state across writes, so the only
// boundary we must protect is the JS string surrogate pair.
export function safeChunkSlice(serializedState: string, offset: number, chunkSize: number): string {
  const total = serializedState.length;
  let end = Math.min(offset + chunkSize, total);
  if (end < total) {
    const lastCode = serializedState.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  if (end <= offset) {
    end = Math.min(offset + 1, total);
  }
  return serializedState.substring(offset, end);
}

export class TerminalRestoreController {
  private deps: RestoreControllerDeps;

  constructor(deps: RestoreControllerDeps) {
    this.deps = deps;
  }

  /**
   * Open the restore window, remembering the grid this pane must end up on.
   *
   * Only the OUTERMOST restore seeds the target: once a replay has parked xterm
   * at a snapshot's capture width, `terminal.cols` describes the payload being
   * written, not the pane, so a nested or superseding restore that sampled it
   * would normalize to the wrong grid. Resizes that land mid-window overwrite
   * this instead of touching xterm (see
   * `TerminalResizeController.resizeTerminal`), so it always holds the newest
   * intended geometry (#11552).
   */
  private beginRestoreWindow(managed: ManagedTerminal): number {
    if (!managed.isSerializedRestoreInProgress) {
      managed.pendingRestoreGeometry = this.intendedGeometry(managed);
    }
    managed.isSerializedRestoreInProgress = true;
    return ++managed.restoreWindowToken;
  }

  /**
   * The grid this pane must end up on, or `undefined` when nothing here knows.
   *
   * `terminal.cols/rows` is evidence of the pane's real grid only once xterm has
   * been opened against a measured host. A pane that has never been opened is
   * still on whatever it was CONSTRUCTED at — xterm's 80×24 default for anything
   * the persisted size didn't reach — and seeding that made `endRestoreWindow`
   * snap a correctly-aligned replay back onto it, leaving a still-live pane
   * parsing a ~200-column agent into 80 columns until the user finally selected
   * its worktree (#11718).
   *
   * So a parked pane seeds from its attach target: the persisted grid, which is
   * where the surviving PTY already is. With no valid target we return nothing
   * rather than guess, which makes `endRestoreWindow` skip its corrective resize
   * and leave the pane on the capture grid `alignToCaptureGeometry` just put it
   * on — the grid the mirror and PTY were last agreed on, and the best evidence
   * left. Deliberately expressed as an absent target rather than as the capture
   * geometry: `fetchAndRestore` opens its window BEFORE the snapshot exists, so
   * a seed computed here could never have seen it, and the nested restore cannot
   * reseed an open window.
   *
   * Only the SEED changes. A resize landing mid-window still overwrites this via
   * `resizeTerminal`, so a parked resize continues to win, exactly as before.
   */
  private intendedGeometry(managed: ManagedTerminal): TerminalGeometry | undefined {
    if (!managed.isOpened) {
      const target = { cols: managed.targetCols, rows: managed.targetRows };
      return isUsableTerminalGeometry(target) ? target : undefined;
    }
    // An opened pane's live grid is normally the best evidence there is — but not
    // when it is collapsed. A pane already at 2x1 would otherwise seed the
    // restore with that, let `alignToCaptureGeometry` widen it to a healthy
    // capture grid, and then be resized straight back to 2x1 the moment the
    // replay closed (#12442). Absent instead, so the pane keeps the capture grid
    // and the next real fit measures it.
    const live = { cols: managed.terminal.cols, rows: managed.terminal.rows };
    return isUsableTerminalGeometry(live) ? live : undefined;
  }

  /**
   * Size xterm to the grid a snapshot was captured on, so SerializeAddon's
   * wrap encoding decodes the way it was written.
   *
   * A no-op — replay verbatim, exactly as before this fix — when the snapshot
   * carries no geometry (an older pty host across an upgrade, or a preserved
   * snapshot captured pre-#11552), when the geometry is a grid no container
   * produced, or when it already matches. That second case now covers the
   * snapshots written during a collapse: parking xterm on a 2x1 capture grid is
   * how the renderer adopted it, and `collectTerminalSizes` then persisted it as
   * the pane's real size (#12442). Losing the session would be a worse
   * compatibility policy than reproducing today's behaviour for payloads that
   * predate the contract.
   *
   * The floor stops at the collapse, deliberately. A capture grid is not an
   * estimate: it is the width the payload was ENCODED at, and the wrap markers
   * only decode against it. Refusing a small but real capture would replay
   * those bytes at the wrong width and bake the #11552 damage in.
   */
  private alignToCaptureGeometry(
    managed: ManagedTerminal,
    captureGeometry: TerminalGeometry | undefined
  ): void {
    if (!isUsableTerminalGeometry(captureGeometry)) return;
    if (
      captureGeometry.cols === managed.terminal.cols &&
      captureGeometry.rows === managed.terminal.rows
    ) {
      return;
    }
    managed.terminal.resize(captureGeometry.cols, captureGeometry.rows);
  }

  /**
   * Close the restore window: put the pane on the grid it belongs on and reopen
   * the write gate. Every exit from a restore — success, throw, supersede,
   * null snapshot — must run this exactly once, while it still owns the window.
   *
   * The target is `pendingRestoreGeometry`: seeded from the live grid when the
   * window opened, overwritten by any resize that arrived while it was open.
   * Applying it covers BOTH jobs with one resize — reflowing back from a
   * capture-width replay, and landing a resize that `resizeTerminal` parked
   * rather than applied. Gating this on "did we align?" would silently drop
   * that parked resize on every geometry-less replay, leaving xterm on the old
   * grid while the PTY had already been told the new one. It is a no-op when
   * the grid already matches, which is the common case.
   *
   * An ABSENT target is meaningful, not a bug: a never-opened pane with no
   * attach target has no grid worth returning to, so the capture grid the replay
   * just landed on stands (#11718).
   *
   * `reflowCursorLine` is off by default in xterm, which leaves the wrapped
   * group containing the cursor untouched by a resize — reflowing to a narrower
   * grid would truncate that row's tail instead of wrapping it, and to a wider
   * one would leave it split. Turn it on for this one corrective resize and put
   * the configured value straight back; it is a live-typing ergonomic, not
   * something to change globally.
   */
  private endRestoreWindow(managed: ManagedTerminal, token: number): void {
    // A later window opened over this one — it owns the gate and the pending
    // geometry now, and closing them here would reopen its deferral mid-replay.
    if (managed.restoreWindowToken !== token) return;
    const target = managed.pendingRestoreGeometry;
    managed.pendingRestoreGeometry = undefined;
    managed.isSerializedRestoreInProgress = false;
    if (!target) return;
    // Below the bookkeeping above on purpose: the write gate and the restore
    // flag must be released on every exit, so a refused grid can never leave
    // the pane frozen mid-restore. `resizeTerminal` gates what it parks here,
    // but this is a direct xterm resize and the seed reaches it without passing
    // through that (#12442).
    if (!isUsableTerminalGeometry(target)) return;
    if (target.cols === managed.terminal.cols && target.rows === managed.terminal.rows) {
      return;
    }

    const previous = managed.terminal.options.reflowCursorLine;
    managed.terminal.options.reflowCursorLine = true;
    try {
      managed.terminal.resize(target.cols, target.rows);
    } catch (error) {
      logError(`Failed to restore terminal geometry after replay`, error);
    } finally {
      managed.terminal.options.reflowCursorLine = previous;
    }
  }

  /**
   * Replay everything deferred while a restore was in progress. Deferred
   * entries carry live ledger charges (port-ack FIFO, IPC ledger, ingest
   * inFlightBytes) that only the replay write settles, so EVERY terminal
   * restore attempt must end in exactly one of: this replay (success OR
   * failure — a failed restore with a live tail beats a frozen pane), a
   * newer restore generation taking ownership of the entries, or full
   * terminal teardown (destroyTerminal discards the FIFO and ingest queue).
   * A path that drops deferredOutput outside those three strands the ingest
   * ledger: inFlightBytes stays charged, the queue stops draining at its
   * watermark, and the watchdog reads the hold as healthy (#9910 class).
   */
  private replayDeferred(id: string, managed: ManagedTerminal): void {
    if (managed.deferredOutput.length === 0) return;
    const deferred = managed.deferredOutput;
    managed.deferredOutput = [];
    for (const entry of deferred) {
      if (entry.ackGeneration !== undefined)
        this.deps.writeData(id, entry.data, entry.chunkCount, entry.range, entry.ackGeneration);
      else if (entry.range) this.deps.writeData(id, entry.data, entry.chunkCount, entry.range);
      else this.deps.writeData(id, entry.data, entry.chunkCount);
    }
  }

  /**
   * What follows the snapshot in a restore payload: the escape sequence the
   * source parser was left inside, but only when the snapshot is fenced
   * against the live stream. Without the fence the chunk after the snapshot
   * may be one it already contains, and that chunk would complete the tail
   * into a command no one sent (#12791).
   *
   * A synchronized-output block the source was inside is reopened ahead of
   * the escape, which it would otherwise interrupt, so the rest of the frame
   * after the fence lands as one paint (#18363).
   */
  private restoreTail(continuation: SnapshotContinuation | undefined): string {
    if (continuation?.streamOffset === undefined) return "";
    const sync = continuation.synchronizedOutput ? SYNCHRONIZED_OUTPUT_BEGIN : "";
    return sync + (continuation.pendingEscapeTail ?? "");
  }

  /**
   * Arm the fence right before the deferred replay: from here on, output the
   * snapshot already holds is acked without being painted a second time.
   */
  private commitStreamFence(
    managed: ManagedTerminal,
    continuation: SnapshotContinuation | undefined
  ): void {
    if (continuation?.streamOffset === undefined) {
      // Live output after an unplaced snapshot meets a parser the snapshot
      // left in ground, wherever the stream stood (#18367). A stream that
      // starts over, or one the pane has yet to parse, starts it afresh.
      managed.streamDirty = managed.streamParsedThrough !== undefined ? true : undefined;
      return;
    }
    managed.streamFence = Math.max(managed.streamFence ?? 0, continuation.streamOffset);
    // The parser now stands where the snapshot does, unless the sequence it
    // was inside outgrew the tail and a stand-in took its place.
    managed.streamParsedThrough = managed.streamFence;
    managed.streamDirty = isOverflowStandIn(continuation.pendingEscapeTail ?? "");
  }

  restoreFromSerialized(
    id: string,
    serializedState: string,
    captureGeometry?: TerminalGeometry,
    continuation?: SnapshotContinuation,
    onParsed?: () => void,
    keepHistory = false
  ): boolean {
    const managed = this.deps.getInstance(id);
    if (!managed) {
      logWarn(`Cannot restore: terminal ${id} not found`);
      return false;
    }

    // -1 until a window is actually opened: token 0 is a legitimate value on a
    // terminal that has never restored, and the catch below must not close a
    // window this call never took.
    let restoreWindow = -1;
    let wrote = false;
    try {
      if (
        !keepHistory &&
        serializedState.length > INCREMENTAL_RESTORE_CONFIG.indicatorThresholdBytes
      ) {
        void this.restoreFromSerializedIncremental(
          id,
          serializedState,
          captureGeometry,
          continuation,
          onParsed
        );
        return true;
      }

      const restoreGeneration = ++managed.restoreGeneration;
      restoreWindow = this.beginRestoreWindow(managed);
      managed.lastScrollbackRestoreError = undefined;

      const scrollBackOffset = managed.isUserScrolledBack
        ? managed.terminal.buffer.active.baseY - managed.terminal.buffer.active.viewportY
        : 0;

      // Reset first, then align: reset is cheap and leaves cols/rows alone, so
      // resizing afterwards reflows an empty buffer instead of the content the
      // replay is about to discard. xterm parses asynchronously, so the grid
      // must be correct before `write` — not after it returns.
      // CAN leads the payload because reset() leaves xterm's parser wherever
      // the last live chunk stopped (xterm.js #5019): mid-sequence, it would
      // eat the head of the snapshot.
      // A screen kept above its history is cleared by the payload instead,
      // and the caller has matched the capture grid to the pane's.
      if (!keepHistory) managed.terminal.reset();
      // Until the fence commits, the parser stands where the snapshot does,
      // not where the stream does (#18367).
      managed.streamDirty = true;
      wrote = true;
      if (!keepHistory) this.alignToCaptureGeometry(managed, captureGeometry);
      const payload =
        PARSER_GROUND +
        (keepHistory ? screenClearKeepingHistory(managed.terminal, serializedState) : "") +
        leadingInputModes(serializedState) +
        (keepHistory ? screenToPaint(managed.terminal, serializedState) : serializedState) +
        this.restoreTail(continuation);
      managed.parserTail?.feed(payload);
      managed.terminal.write(payload, () => {
        // Hop out of the write callback before touching geometry. The callback
        // runs inside xterm's parser drain, and resizing there re-applies the
        // chunk being drained against the new grid — a 4-cell write comes back
        // as 8 — and can leave a queued write's callback stranded, which in this
        // pipeline means permanently deferred output. A microtask lands after
        // the drain completes and before anything else can write.
        queueMicrotask(() => {
          const current = this.deps.getInstance(id);
          if (current !== managed || managed.restoreGeneration !== restoreGeneration) return;

          this.runParsedHook(id, onParsed);

          // A snapshot keeps no record of the widths its rows were laid out at.
          current.commandLinksDisposable?.markRowsStale();

          // Closed only now: the deferred chunks below were produced for the
          // live grid, so they must not be written while the pane is still
          // parked at the capture width.
          this.endRestoreWindow(current, restoreWindow);

          if (scrollBackOffset > 0) {
            const newBaseY = current.terminal.buffer.active.baseY;
            current.terminal.scrollToLine(Math.max(0, newBaseY - scrollBackOffset));
          }

          this.commitStreamFence(current, continuation);
          this.replayDeferred(id, current);
        });
      });
      managed.hasReceivedOutput = true;
      return true;
    } catch (error) {
      // The restore died synchronously (reset/resize/write threw). Put the pane
      // back on its live grid before releasing output — replaying live chunks
      // into a terminal parked at the capture width would corrupt them too.
      if (wrote) managed.commandLinksDisposable?.markRowsStale();
      this.endRestoreWindow(managed, restoreWindow);
      managed.lastScrollbackRestoreError = classifyRestoreError(error);
      logError(`Failed to restore terminal ${id}`, error);
      // Release anything already deferred so its ledger charges settle and live
      // output resumes.
      this.replayDeferred(id, managed);
      return false;
    }
  }

  async restoreFromSerializedIncremental(
    id: string,
    serializedState: string,
    captureGeometry?: TerminalGeometry,
    continuation?: SnapshotContinuation,
    onParsed?: () => void
  ): Promise<boolean> {
    const managed = this.deps.getInstance(id);
    if (!managed) {
      logWarn(`Cannot restore: terminal ${id} not found`);
      return false;
    }

    const restoreGeneration = ++managed.restoreGeneration;
    const restoreWindow = this.beginRestoreWindow(managed);
    managed.lastScrollbackRestoreError = undefined;

    let replayed = false;
    let wrote = false;
    const task = async (): Promise<boolean> => {
      const scrollBackOffset = managed.isUserScrolledBack
        ? managed.terminal.buffer.active.baseY - managed.terminal.buffer.active.viewportY
        : 0;
      try {
        if (
          this.deps.getInstance(id) !== managed ||
          managed.restoreGeneration !== restoreGeneration
        ) {
          return false;
        }

        managed.terminal.reset();
        managed.streamDirty = true;
        wrote = true;
        this.alignToCaptureGeometry(managed, captureGeometry);

        // CAN and the input modes ride the first chunk and the tail the last,
        // so chunking and yielding stay a function of the snapshot alone.
        const head = PARSER_GROUND + leadingInputModes(serializedState);
        const tail = this.restoreTail(continuation);
        let offset = 0;
        const total = serializedState.length;

        while (offset < total) {
          if (
            this.deps.getInstance(id) !== managed ||
            managed.restoreGeneration !== restoreGeneration
          ) {
            return false;
          }

          const slice = safeChunkSlice(
            serializedState,
            offset,
            INCREMENTAL_RESTORE_CONFIG.chunkBytes
          );
          const chunk =
            (offset === 0 ? head : "") + slice + (offset + slice.length >= total ? tail : "");
          offset += slice.length;

          let timeoutHandle!: ReturnType<typeof setTimeout>;
          try {
            await Promise.race([
              new Promise<void>((resolve, reject) => {
                try {
                  managed.parserTail?.feed(chunk);
                  managed.terminal.write(chunk, () => resolve());
                } catch (err) {
                  reject(err);
                }
              }),
              new Promise<void>((_, reject) => {
                timeoutHandle = setTimeout(() => reject(new Error("Write timeout")), 5000);
              }),
            ]);
          } finally {
            clearTimeout(timeoutHandle);
          }

          if (offset < total) {
            await this.yieldToUI();
          }
        }

        managed.hasReceivedOutput = true;
        replayed = true;
        return true;
      } catch (error) {
        // Real failure during chunked replay (write timeout, xterm parse
        // error). Stash the classified error on `managed` so the scheduler
        // can surface it to the panel store; the stale-generation early
        // returns above bypass this catch and remain silent. See #8535.
        managed.lastScrollbackRestoreError = classifyRestoreError(error);
        logError(`Incremental restore failed for ${id}`, error);
        return false;
      } finally {
        if (
          this.deps.getInstance(id) === managed &&
          managed.restoreGeneration === restoreGeneration
        ) {
          // Every chunk write was awaited to its parse callback, so the buffer
          // is fully laid out at the capture grid by now and this reflow sees
          // the whole payload. A superseded generation never reaches here — its
          // successor is mid-replay at its own capture width and owns the grid.
          if (replayed) this.runParsedHook(id, onParsed);
          // Even part of a snapshot keeps no record of the widths its rows were laid out at.
          if (wrote) managed.commandLinksDisposable?.markRowsStale();
          this.endRestoreWindow(managed, restoreWindow);

          if (scrollBackOffset > 0) {
            const newBaseY = managed.terminal.buffer.active.baseY;
            managed.terminal.scrollToLine(Math.max(0, newBaseY - scrollBackOffset));
          }

          // A partial replay holds only part of the snapshot, so nothing it
          // could fence off is safe to drop.
          if (replayed) this.commitStreamFence(managed, continuation);
          this.replayDeferred(id, managed);
        }
      }
    };

    const writePromise = managed.writeChain.then(task).catch((err) => {
      // Fires when writeChain itself was already poisoned (a prior link
      // rejected). `task` never ran, so its own catch never set the error
      // channel — surface it here so the scheduler still sees a real
      // failure instead of silently marking the restore "done".
      managed.lastScrollbackRestoreError = classifyRestoreError(err);
      logError(`Write chain error for ${id}`, err);
      // task's finally never ran either: clear the defer gate and release the
      // held output ourselves (only while this generation still owns it), or
      // every subsequent chunk defers forever behind a restore that will
      // never complete.
      if (
        this.deps.getInstance(id) === managed &&
        managed.restoreGeneration === restoreGeneration
      ) {
        this.endRestoreWindow(managed, restoreWindow);
        this.replayDeferred(id, managed);
      }
      return false;
    });

    managed.writeChain = writePromise.then(() => {});

    return writePromise;
  }

  async restoreFetchedState(
    id: string,
    serializedState: string | null,
    captureGeometry?: TerminalGeometry,
    continuation?: SnapshotContinuation,
    onParsed?: () => void
  ): Promise<boolean> {
    // An empty screen still has to land when the source is mid-sequence: the
    // tail is the only record of bytes the pane never saw.
    if (serializedState === null || (serializedState === "" && !this.restoreTail(continuation))) {
      logWarn(`No serialized state for terminal ${id}`);
      return false;
    }

    if (serializedState.length > INCREMENTAL_RESTORE_CONFIG.indicatorThresholdBytes) {
      return await this.restoreFromSerializedIncremental(
        id,
        serializedState,
        captureGeometry,
        continuation,
        onParsed
      );
    }

    return this.restoreFromSerialized(id, serializedState, captureGeometry, continuation, onParsed);
  }

  private runParsedHook(id: string, onParsed: (() => void) | undefined): void {
    if (!onParsed) return;
    try {
      onParsed();
    } catch (error) {
      logWarn(`Parsed-snapshot hook failed for ${id}`, { error });
    }
  }

  /**
   * Apply a host-side reset: repaint from `serializedState`, or clear the screen
   * when there is nothing to repaint from (null, or an empty mirror).
   *
   * Unlike `restoreFetchedState`, an empty state is a real outcome here — the
   * host said the screen is blank — so it must still supersede any restore in
   * flight and wipe what is visible. The clear is written as RIS through the
   * normal restore path rather than a bare `terminal.reset()`: that bumps the
   * generation (so a paused incremental restore stops before its next chunk),
   * owns the restore window (so output held under it is released under the new
   * generation), and queues behind any chunk xterm has already accepted, which a
   * synchronous reset would let paint on top of the cleared screen.
   */
  applyReset(
    id: string,
    serializedState: string | null,
    captureGeometry?: TerminalGeometry,
    continuation?: SnapshotContinuation
  ): Promise<boolean> {
    // A reset starts the host's stream over, so a fence from before it would
    // swallow the output that follows. A snapshot carrying its own offset sets
    // a fresh one.
    const managed = this.deps.getInstance(id);
    if (managed) clearStreamOffsets(managed);
    if (serializedState) {
      return this.restoreFetchedState(id, serializedState, captureGeometry, continuation);
    }
    // A blank screen can still be mid-sequence, and the tail lands after the clear.
    return Promise.resolve(this.restoreFromSerialized(id, "\x1bc", captureGeometry, continuation));
  }

  private settlePendingWrites(managed: ManagedTerminal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), PENDING_WRITES_SETTLE_TIMEOUT_MS);
      try {
        // An empty write parses to nothing but queues behind everything already
        // in the buffer, so its callback means the backlog has parsed.
        managed.terminal.write("", () => {
          clearTimeout(timer);
          resolve(true);
        });
      } catch {
        clearTimeout(timer);
        resolve(false);
      }
    });
  }

  async fetchAndRestore(id: string, options: FetchAndRestoreOptions = {}): Promise<boolean> {
    return (await this.fetchAndRestoreRead(id, options, "full")).kind === "restored";
  }

  /**
   * Repaint the pane's screen from the host's and keep the history the pane
   * holds (#18452). The pane's rows above its screen are never cleared, so
   * nothing the host no longer has (a trimmed mirror, a respawned session,
   * rows its parser kept differently) can be lost; only the screen, where a
   * garbled pane shows its damage, is taken from the host.
   *
   * Declined before anything is written for a snapshot without a fence, one
   * captured at another grid, whose rows wouldn't land where the host drew
   * them, or one read at another point in the stream than the pane's parser
   * stands ("moved": output was on its way, and a read may catch up).
   * `beforeWrite` runs once the snapshot is in hand and can still decline.
   * "painted" resolves once the screen has parsed and the output held
   * meanwhile has been handed back to xterm.
   */
  async repaintScreenKeepingHistory(
    id: string,
    options: {
      signal?: AbortSignal;
      beforeWrite?: (snapshot: SerializedTerminalSnapshot) => Promise<boolean>;
    } = {}
  ): Promise<"painted" | "moved" | "declined"> {
    const managed = this.deps.getInstance(id);
    if (!managed) return "declined";
    const result = await this.fetchAndRestoreRead(
      id,
      {
        authoritative: true,
        signal: options.signal,
        beforeReset: async (snapshot) =>
          options.beforeWrite ? options.beforeWrite(snapshot) : true,
      },
      "screen-keeping-history"
    );
    if (result.kind === "moved") return "moved";
    if (result.kind !== "restored") return "declined";
    if (this.deps.getInstance(id) === managed) await this.parsed(managed);
    return "painted";
  }

  /**
   * Repaint the pane from a host snapshot of just its visible screen, as the
   * authoritative `fetchAndRestore` would from the whole buffer (#18363). The
   * screen is cheap to read and replay whatever the history behind it holds,
   * so a pane that missed output shows its current screen first.
   *
   * Only a fenced snapshot is painted: output after its offset then lands
   * exactly once. One without a fence (an older host, a worker mirror that
   * lost output) is left to the full restore, which the caller runs next.
   * Resolves once the snapshot has parsed and the output held meanwhile has
   * been handed back to xterm, so a restore that follows finds the pane free.
   * `onReset` runs just before the pane is reset for the snapshot.
   */
  async repaintScreen(
    id: string,
    onParsed?: (snapshot: SerializedTerminalSnapshot) => void,
    onReset?: () => void
  ): Promise<ScreenRepaintOutcome> {
    const managed = this.deps.getInstance(id);
    let scrolledBack = false;
    let held = false;
    try {
      const result = await this.fetchAndRestoreRead(
        id,
        {
          authoritative: true,
          // A reader who scrolled back while the screen was read needs the
          // history under them, which only the full restore keeps.
          beforeReset: async () => {
            scrolledBack = managed?.isUserScrolledBack === true;
            if (scrolledBack) return false;
            // xterm draws the reset grid at once and parses the snapshot on a
            // later task, so a frame in between would show the pane blank. The
            // stale screen stays up until the new one has parsed instead.
            if (managed?.isOpened) {
              held = suspendXtermRender(managed.terminal, SKIP_SCREEN_PAINT_HOLD);
            }
            onReset?.();
            return true;
          },
          onParsed,
        },
        "screen"
      );
      if (result.kind === "unfenced" || scrolledBack) return "history-owed";
      // "moved" comes only from a read that keeps the pane's history.
      if (result.kind !== "restored") return "failed";
      if (managed && this.deps.getInstance(id) === managed) await this.parsed(managed);
      return result.partial ? "history-owed" : "complete";
    } finally {
      if (held && managed) resumeXtermRender(managed.terminal, SKIP_SCREEN_PAINT_HOLD);
    }
  }

  private parsed(managed: ManagedTerminal): Promise<void> {
    return new Promise((resolve) => {
      // A pane torn down meanwhile never runs the callback.
      const timer = setTimeout(resolve, PENDING_WRITES_SETTLE_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        // Lands behind the snapshot; the microtask hop lets its write callback
        // close the window and replay the held output first.
        managed.terminal.write(WRITE_BARRIER, () => queueMicrotask(done));
      } catch {
        done();
      }
    });
  }

  private async fetchAndRestoreRead(
    id: string,
    options: FetchAndRestoreOptions,
    read: ScreenRead
  ): Promise<FetchedRestore> {
    const screenOnly = read !== "full";
    const failed: FetchedRestore = { kind: "failed" };
    const managed = this.deps.getInstance(id);
    if (!managed) {
      logWarn(`Cannot fetch-and-restore: terminal ${id} not found`);
      return failed;
    }
    if (options.authoritative && managed.isSerializedRestoreInProgress) return failed;

    // Deliberately does NOT bump restoreGeneration: that would cancel any
    // in-flight replay, and a fetch that then came back null would have killed
    // a good restore and released output over a half-written buffer. The window
    // token below is what makes ownership unique.
    const restoreGeneration = managed.restoreGeneration;
    const restoreWindow = this.beginRestoreWindow(managed);
    managed.lastScrollbackRestoreError = undefined;

    // The window this call opened is only ours to close while no newer restore
    // has claimed the terminal. Closing it unconditionally (as this used to)
    // re-opens a successor's deferral mid-replay: its live output stops being
    // held and lands on top of the snapshot it is still writing — and with the
    // capture-width alignment, at the wrong grid.
    const releaseIfStillOwned = (): void => {
      if (this.deps.getInstance(id) !== managed) return;
      this.endRestoreWindow(managed, restoreWindow);
    };

    // Gives up before anything is written: the window closes if it's still
    // ours, and output held meanwhile replays unless a newer restore owns it.
    const abandon = (): FetchedRestore => {
      releaseIfStillOwned();
      if (
        this.deps.getInstance(id) === managed &&
        managed.restoreGeneration === restoreGeneration
      ) {
        this.replayDeferred(id, managed);
      }
      return failed;
    };

    try {
      const fetching = terminalClient.getSerializedState(
        id,
        read === "screen"
          ? { tailRows: 0, markHistory: true, forView: true }
          : screenOnly
            ? { tailRows: 0, forView: true }
            : { forView: true }
      );
      // Awaited below; this only keeps a rejection that lands while the barrier
      // is pending from being reported as unhandled.
      fetching.catch(() => undefined);

      // Queued after the window opened, so nothing new can land behind it.
      const settle = options.settlePendingWrites || options.authoritative;
      if (settle && !(await this.settlePendingWrites(managed))) {
        logWarn(`Abandoned fetch-and-restore for ${id}: accepted writes did not parse in time`);
        return abandon();
      }

      // The caller stopping waiting releases the window now rather than when a
      // slow host finally answers, and a snapshot it no longer expects must not
      // reset the pane under whatever it has done since.
      const fetched = options.signal
        ? await untilAborted(fetching, options.signal)
        : await fetching;
      if (fetched === ABORTED) return abandon();
      const snapshot = fetched;

      // Check staleness after IPC round-trip
      const current = this.deps.getInstance(id);
      if (current !== managed || managed.restoreGeneration !== restoreGeneration) {
        releaseIfStillOwned();
        return failed;
      }
      // An abort can still land between the fetch settling and this resuming.
      if (options.signal?.aborted) return abandon();
      // Without a fence nothing says which held chunks the screen already
      // shows; the full restore after it repaints with today's guarantees.
      if (screenOnly && snapshot && snapshot.continuation?.streamOffset === undefined) {
        abandon();
        return { kind: "unfenced" };
      }
      if (read === "screen-keeping-history" && snapshot) {
        if (!gridFitsPane(managed, snapshot)) return abandon();
        // The screen must stand exactly where the pane's parser does. Ahead,
        // the rows its output scrolled off the host's screen would never reach
        // the pane's history; behind, the pane would go back to an older screen.
        if (snapshot.continuation?.streamOffset !== managed.streamParsedThrough) {
          abandon();
          return { kind: "moved" };
        }
        if (!sameScreenAsPane(managed, snapshot)) return abandon();
      }
      if (options.beforeReset) {
        if (!snapshot || !(await options.beforeReset(snapshot))) return abandon();
        if (
          this.deps.getInstance(id) !== managed ||
          managed.restoreGeneration !== restoreGeneration
        ) {
          releaseIfStillOwned();
          return failed;
        }
        if (options.signal?.aborted) return abandon();
      }

      // restoreFetchedState will take over the isSerializedRestoreInProgress flag
      if (read === "screen-keeping-history" && snapshot) {
        // Again as the write goes out: the pane may have been resized while
        // the caller looked the snapshot over, or a restarted host may have
        // cleared the stream offsets the snapshot's fence would reinstall.
        if (
          !gridFitsPane(managed, snapshot) ||
          !sameScreenAsPane(managed, snapshot) ||
          snapshot.continuation?.streamOffset !== managed.streamParsedThrough
        ) {
          return abandon();
        }
        const painted = this.restoreFromSerialized(
          id,
          snapshot.data,
          undefined,
          snapshot.continuation,
          undefined,
          true
        );
        return painted ? { kind: "restored", partial: false } : failed;
      }
      const data = snapshot?.data ?? null;
      const onParsed = options.onParsed;
      const result = await this.restoreFetchedState(
        id,
        // A blank screen as RIS through the ordinary restore, as applyReset does.
        options.authoritative && data === "" ? "\x1bc" : data,
        snapshot ?? undefined,
        snapshot?.continuation,
        onParsed && snapshot ? () => onParsed(snapshot) : undefined
      );
      if (!result) {
        // The restore never ran (null state) or failed. When it ran it bumped
        // the generation and owns the gate — releaseIfStillOwned then correctly
        // declines. Release anything deferred while we awaited the snapshot;
        // replayDeferred empties the array, so a failure path that already
        // replayed makes this a no-op.
        releaseIfStillOwned();
        if (managed.restoreGeneration === restoreGeneration) {
          this.replayDeferred(id, managed);
        }
        return failed;
      }
      return { kind: "restored", partial: snapshot?.partial === true };
    } catch (error) {
      releaseIfStillOwned();
      managed.lastScrollbackRestoreError = classifyRestoreError(error);
      logError(`Failed to fetch state for terminal ${id}`, error);
      // Output deferred during the failed snapshot fetch must not stay
      // stranded — settle its ledger charges by replaying it live.
      if (
        this.deps.getInstance(id) === managed &&
        managed.restoreGeneration === restoreGeneration
      ) {
        this.replayDeferred(id, managed);
      }
      return failed;
    }
  }

  /**
   * Repaint a pane that has never received output from whatever the host
   * mirror holds (#12754). The snapshot fetch doubles as the observation: an
   * empty mirror means the host has produced nothing either, which is ordinary
   * silence and leaves the pane untouched.
   *
   * The restore window opens BEFORE the fetch so any live chunk that lands
   * meanwhile is held, not painted. If one does arrive — or the pane was fed by
   * any other path — output is flowing and the pane is not lost, so the attempt
   * is abandoned without a reset and the held chunks are released in order.
   * Resetting there would print the snapshot and then the held chunks it
   * already contains.
   */
  async recoverMissingOutput(id: string): Promise<MissingOutputRecoveryOutcome> {
    const managed = this.deps.getInstance(id);
    if (!managed) return "stale";
    if (managed.hasReceivedOutput) return "live-output";

    const restoreGeneration = managed.restoreGeneration;
    const restoreWindow = this.beginRestoreWindow(managed);
    managed.lastScrollbackRestoreError = undefined;

    const release = (): void => {
      if (this.deps.getInstance(id) !== managed) return;
      this.endRestoreWindow(managed, restoreWindow);
      if (managed.restoreGeneration === restoreGeneration) {
        this.replayDeferred(id, managed);
      }
    };

    try {
      const snapshot = await terminalClient.getSerializedState(id, { forView: true });

      if (
        this.deps.getInstance(id) !== managed ||
        managed.restoreGeneration !== restoreGeneration
      ) {
        release();
        return "stale";
      }
      if (hasBeenFed(managed)) {
        release();
        return "live-output";
      }
      if (!snapshot || (snapshot.data === "" && !this.restoreTail(snapshot.continuation))) {
        release();
        return "no-host-output";
      }

      const restored = await this.restoreFetchedState(
        id,
        snapshot.data,
        snapshot,
        snapshot.continuation
      );
      if (restored) return "recovered";
      release();
      // The replay took its own generation, so a `false` with no classified
      // error is a newer restore superseding it, not a replay that broke.
      if (this.deps.getInstance(id) !== managed || !managed.lastScrollbackRestoreError) {
        return "stale";
      }
      return "failed";
    } catch (error) {
      // Output that arrived while the fetch was failing proves the pane is
      // being fed; a failed fetch says nothing about lost output then.
      const fed = hasBeenFed(managed);
      const superseded =
        this.deps.getInstance(id) !== managed || managed.restoreGeneration !== restoreGeneration;
      if (!fed && !superseded) managed.lastScrollbackRestoreError = classifyRestoreError(error);
      logError(`Failed to fetch state to recover terminal ${id}`, error);
      release();
      if (fed) return "live-output";
      return superseded ? "stale" : "failed";
    }
  }

  /**
   * Valid ONLY inside full terminal teardown (TerminalInstanceService's
   * destroy path): dropping deferredOutput here discards entries whose ledger
   * charges are settled by the teardown that follows — discardPortAcks drains
   * the pending port-ack FIFO and resetForTerminal drops the ingest queue.
   * Calling this outside that path would strand those ledgers (see
   * replayDeferred).
   */
  destroy(id: string): void {
    const managed = this.deps.getInstance(id);
    if (!managed) return;

    managed.restoreGeneration++;
    managed.restoreWindowToken++;
    managed.isSerializedRestoreInProgress = false;
    managed.pendingRestoreGeometry = undefined;
    managed.deferredOutput = [];
  }

  dispose(): void {
    // No global state to clean up — all state lives on ManagedTerminal
  }

  private yieldToUI(): Promise<void> {
    if (typeof scheduler !== "undefined" && scheduler !== null) {
      // Prefer scheduler.yield() — its continuation runs ahead of newly-queued
      // same-priority tasks, giving a tighter inter-chunk budget than postTask,
      // which would queue behind any background work already in flight.
      if (typeof scheduler.yield === "function") {
        return scheduler.yield();
      }
      if (typeof scheduler.postTask === "function") {
        return scheduler.postTask(() => {}, { priority: "background" });
      }
    }
    return new Promise((resolve) => setTimeout(resolve, INCREMENTAL_RESTORE_CONFIG.timeBudgetMs));
  }
}
