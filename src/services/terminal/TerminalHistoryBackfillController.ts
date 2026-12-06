import type { IDisposable, Terminal } from "@xterm/xterm";
import type { SerializedTerminalSnapshot } from "@shared/types/terminal";
import type { ManagedTerminal } from "./types";
import { INCREMENTAL_RESTORE_CONFIG } from "./types";
import { safeChunkSlice } from "./TerminalRestoreController";
import { invalidateXtermViewportScrollCache } from "./TerminalResizeController";
import { activateUnicode11 } from "./TerminalAddonManager";
import { loadXtermCore } from "./xtermCore";
import { yieldToScheduler } from "@/lib/schedulerYield";
import { logWarn } from "@/utils/logger";

/**
 * How a backfill ended: `"filled"` when every reserved row that was still
 * owed got its history (or none was owed any more), `"restore"` when the rows
 * can't be placed exactly and the pane needs a full restore, `"cancelled"`
 * when something else took the pane or its view over first.
 */
export type HistoryBackfillOutcome = "filled" | "restore" | "cancelled";

interface LineEvent {
  index: number;
  amount: number;
}

interface BufferLineLike {
  readonly isWrapped: boolean;
}

interface BufferMarker extends IDisposable {
  readonly line: number;
  readonly isDisposed: boolean;
}

interface NormalBuffer {
  ybase: number;
  ydisp: number;
  y: number;
  savedY: number;
  lines: {
    length: number;
    readonly maxLength: number;
    get(index: number): BufferLineLike | undefined;
    set(index: number, line: BufferLineLike): void;
    splice(start: number, deleteCount: number, ...items: BufferLineLike[]): void;
    trimStart(count: number): void;
    onInsert(listener: (event: LineEvent) => void): IDisposable;
    onDelete(listener: (event: LineEvent) => void): IDisposable;
  };
  addMarker(line: number): BufferMarker;
  getBlankLine(attr: undefined, isWrapped?: boolean): BufferLineLike;
  setWrapped(row: number, value: boolean): void;
}

/**
 * xterm's normal buffer, which holds the history whichever screen is active.
 * Nothing public inserts rows above existing ones, so this reaches the same
 * private core the reflow fast path and the paint hold already do, and gives
 * up (the pane then restores in full) when its shape isn't the one expected.
 */
function normalBufferOf(terminal: Terminal): NormalBuffer | null {
  const core = (terminal as Terminal & { _core?: { buffers?: { normal?: NormalBuffer } } })._core;
  const normal = core?.buffers?.normal;
  const lines = normal?.lines;
  if (
    !normal ||
    !lines ||
    typeof normal.addMarker !== "function" ||
    typeof normal.getBlankLine !== "function" ||
    typeof normal.setWrapped !== "function" ||
    typeof lines.splice !== "function" ||
    typeof lines.set !== "function" ||
    typeof lines.trimStart !== "function" ||
    typeof lines.onInsert !== "function" ||
    typeof lines.onDelete !== "function"
  ) {
    return null;
  }
  return normal;
}

// CircularList.splice spreads its items into arguments.
const SPLICE_BATCH = 4096;

// How long a fill waits for the pane to parse as far as the host had when it
// read the rows. Output reaches the pane promptly, so this only runs out when
// delivery has stalled; the fill then goes ahead without it.
const CATCH_UP_TIMEOUT_MS = 2000;
const CATCH_UP_POLL_MS = 16;

/** The search addon's row cache, cleared when rows move under it. */
interface SearchLineCacheHolder {
  _lineCache?: { value?: { _destroyLinesCache?: () => void } };
}

/**
 * An unopened xterm that parses as `live` does: same package (so its rows are
 * the live buffer's own row type), options and Unicode widths.
 */
export async function createHistoryParser(
  live: Terminal,
  grid: { cols: number; rows: number; scrollback: number }
): Promise<Terminal> {
  const { Terminal: XtermTerminal } = await loadXtermCore();
  const parser = new XtermTerminal({
    ...Object.fromEntries(Object.entries(live.options)),
    ...grid,
  });
  try {
    if (parser.unicode.activeVersion !== live.unicode.activeVersion) {
      await activateUnicode11(parser);
    }
    if (parser.unicode.activeVersion !== live.unicode.activeVersion) {
      throw new Error(`Unicode ${live.unicode.activeVersion} widths unavailable`);
    }
  } catch (error) {
    parser.dispose();
    throw error;
  }
  return parser;
}

export interface HistoryBackfillJob {
  token: number;
  terminal: Terminal;
  normal: NormalBuffer;
  /** Rows the host held above the screen at the fence. */
  historyLines: number;
  /** Blank rows reserved for them, oldest first, at the top of the buffer. */
  reserved: number;
  /** On the newest reserved row; null when none could be reserved. */
  marker: BufferMarker | null;
  cols: number;
  rows: number;
  /** Something reflowed or moved the reserved rows. */
  displaced: boolean;
  cancelled: boolean;
  /** The restore that reserved the rows; a newer one owns the pane. */
  restoreGeneration: number;
  subscriptions: IDisposable[];
}

export interface HistoryBackfillDeps {
  getInstance: (id: string) => ManagedTerminal | undefined;
  readHistory: (id: string, token: number) => Promise<SerializedTerminalSnapshot | null>;
  /** An unopened terminal that parses like `live`, at the given grid. */
  createParser: (
    live: Terminal,
    grid: { cols: number; rows: number; scrollback: number }
  ) => Promise<Terminal>;
  isViewCached: () => boolean;
  yieldToUI?: () => Promise<void>;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Back at the bottom and following output again, as the pane's own scrolling would. */
  followOutput?: (id: string) => void;
}

/**
 * Puts a skipped pane's history back behind the screen a repaint just painted
 * (#18366), without resetting the pane or holding its typing, output or paint.
 *
 * When the screen snapshot has parsed, and before any output that followed it
 * is written, `reserve` puts one blank row above the screen for each history
 * row the host held then. The buffer is then as long as a continuously fed
 * pane's, so live output scrolls, trims, clears and restores the cursor exactly
 * as it would there: a full ring evicts the oldest reserved rows first, and a
 * scrollback clear removes them all. `run` reads those rows from the host,
 * parses them in slices into a terminal of their own, and fills whichever
 * reserved rows are still there in one step. Filling a row moves nothing, so
 * the viewport, a selection and every marker stay where they are.
 *
 * A reflow would rewrap blank rows that stand for real ones, so a resize
 * before the fill gives the job up for a full restore.
 */
export class TerminalHistoryBackfillController {
  private readonly yieldToUI: () => Promise<void>;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: HistoryBackfillDeps) {
    this.yieldToUI = deps.yieldToUI ?? yieldToScheduler;
    this.wait = deps.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? (() => performance.now());
  }

  /**
   * Reserve the rows a screen-only snapshot left out. Must run once that
   * snapshot has parsed at its capture grid and before the output held behind
   * it is written; a pane that can't be reserved exactly gets no job, and the
   * caller restores it in full.
   */
  reserve(managed: ManagedTerminal, snapshot: SerializedTerminalSnapshot): void {
    this.cancel(managed);
    const mark = snapshot.historyMark;
    if (!mark || mark.lines <= 0) return;
    const terminal = managed.terminal;
    const normal = normalBufferOf(terminal);
    if (!normal) return;
    // The screen must sit at the top of an otherwise empty buffer, on the grid
    // it was captured at and will stay on: a corrective resize after this would
    // reflow blank rows standing for wrapped history.
    if (terminal.cols !== snapshot.cols || terminal.rows !== snapshot.rows) return;
    const target = managed.pendingRestoreGeometry;
    if (target && (target.cols !== snapshot.cols || target.rows !== snapshot.rows)) return;
    if (normal.ybase !== 0 || normal.lines.length !== terminal.rows) return;

    const reserved = Math.min(mark.lines, normal.lines.maxLength - normal.lines.length);
    const job: HistoryBackfillJob = {
      token: mark.token,
      terminal,
      normal,
      historyLines: mark.lines,
      reserved: Math.max(0, reserved),
      marker: null,
      cols: terminal.cols,
      rows: terminal.rows,
      displaced: false,
      cancelled: false,
      restoreGeneration: managed.restoreGeneration,
      subscriptions: [],
    };
    try {
      for (let left = job.reserved; left > 0; left -= SPLICE_BATCH) {
        const batch: BufferLineLike[] = [];
        for (let i = Math.min(left, SPLICE_BATCH); i > 0; i--) {
          // Distinct rows: a full ring recycles its oldest row as the next one.
          batch.push(normal.getBlankLine(undefined));
        }
        normal.lines.splice(0, 0, ...batch);
      }
      normal.ybase += job.reserved;
      normal.ydisp += job.reserved;
      normal.savedY += job.reserved;
      normal.setWrapped(job.reserved, mark.seamWrapped === true);
      if (job.reserved > 0) {
        // Before the marker, so they see its line before xterm moves it.
        const moved = (event: LineEvent): void => {
          if (job.marker && event.index <= job.marker.line) job.displaced = true;
        };
        job.subscriptions.push(
          normal.lines.onInsert(moved),
          normal.lines.onDelete(moved),
          terminal.onResize(() => {
            job.displaced = true;
          })
        );
        job.marker = normal.addMarker(job.reserved - 1);
      }
    } catch (error) {
      logWarn("Could not reserve terminal history rows", { error });
      this.dispose(job);
      // Rows already inserted are blank rows that stand for nothing; a full
      // restore resets them away.
      return;
    }
    managed.historyBackfill = job;
    this.forgetSearchLines(managed);
    if (terminal.buffer.active.type === "normal") invalidateXtermViewportScrollCache(terminal);
  }

  /** Stop a pending backfill and drop the rows it reserved. */
  release(managed: ManagedTerminal): void {
    const job = managed.historyBackfill;
    if (!job) return;
    this.dropReserved(managed, job);
    this.cancel(managed);
  }

  /**
   * Stop a pending backfill for a reset that is about to replace its rows, or
   * a teardown. The reserved rows stay until then.
   */
  cancel(managed: ManagedTerminal): void {
    const job = managed.historyBackfill;
    if (!job) return;
    job.cancelled = true;
    managed.historyBackfill = undefined;
    this.dispose(job);
  }

  async run(id: string, managed: ManagedTerminal): Promise<HistoryBackfillOutcome> {
    const job = managed.historyBackfill;
    if (!job) return "restore";
    let parser: Terminal | null = null;
    let outcome: HistoryBackfillOutcome = "restore";
    try {
      outcome = await this.fill(id, managed, job, (created) => {
        parser = created;
      });
      return outcome;
    } catch (error) {
      logWarn("Could not backfill terminal history", { id, error });
      outcome = "restore";
      return outcome;
    } finally {
      (parser as Terminal | null)?.dispose();
      if (managed.historyBackfill === job) managed.historyBackfill = undefined;
      // Blank rows that will never hold history must not stay in scrollback.
      if (outcome !== "filled") this.dropReserved(managed, job);
      this.dispose(job);
    }
  }

  private async fill(
    id: string,
    managed: ManagedTerminal,
    job: HistoryBackfillJob,
    adopt: (parser: Terminal) => void
  ): Promise<HistoryBackfillOutcome> {
    if (job.reserved === 0) return "filled";
    const history = await this.deps.readHistory(id, job.token).catch(() => null);
    const stopped = this.stopped(id, managed, job);
    if (stopped) return stopped;
    if (managed.terminal !== job.terminal) return "restore";
    // Trimmed, cleared or reset away, as in a continuously fed pane, whatever
    // the host could still say about them.
    if (this.owed(job) === 0) return "filled";
    if (!history || history.historyLines === undefined) return "restore";
    if (!this.placeable(managed, job)) return "restore";
    const count = history.historyLines;
    if (count > 0 && history.cols !== job.cols) return "restore";

    // Parsed at the host's grid: the serializer repairs a wrapped row by
    // moving the cursor back up into the row before it, so it needs one.
    const parser =
      count > 0
        ? await this.deps.createParser(managed.terminal, {
            cols: history.cols,
            rows: Math.max(2, history.rows),
            scrollback: count + history.rows,
          })
        : null;
    if (parser) adopt(parser);
    for (let offset = 0; parser && offset < history.data.length;) {
      const slice = safeChunkSlice(history.data, offset, INCREMENTAL_RESTORE_CONFIG.chunkBytes);
      offset += slice.length;
      await new Promise<void>((resolve) => parser.write(slice, resolve));
      await this.yieldToUI();
      const late = this.stopped(id, managed, job);
      if (late) return late;
    }
    const parsed = parser && normalBufferOf(parser);
    if (
      parser &&
      (!parsed || parsed.ybase + parsed.y !== count - 1 || parsed.lines.length < count)
    ) {
      logWarn("Terminal history rows parsed to an unexpected shape", { id, count });
      return "restore";
    }
    if (parsed && history.historyWrapped) parsed.setWrapped(0, true);

    // Rows the host lost before its read, the pane loses once it has parsed
    // as far: a full ring evicts them, a scrollback clear or a reset drops
    // them. Dropping them sooner would free ring slots the continuous pane
    // never had, and its next scroll would land differently.
    const caughtUp = await this.catchUp(id, managed, job, history.historyThrough);
    if (caughtUp !== null) return caughtUp;
    if (managed.terminal !== job.terminal) return "restore";
    const owed = this.owed(job);
    if (owed === 0) return "filled";
    if (!this.placeable(managed, job)) return "restore";
    // The reserved rows still standing are the newest of those reserved, and
    // the newest `count` history rows are what the host still holds.
    const lines = job.normal.lines;
    for (let row = 0; parsed && row < owed; row++) {
      const source = count - owed + row;
      if (source >= 0) lines.set(row, parsed.lines.get(source)!);
    }
    // Only when the pane holds more history than the host does: its ring is
    // larger, or it never caught up.
    this.dropRemaining(managed, job, count);
    this.afterFill(managed, owed);
    return "filled";
  }

  /**
   * Wait until the pane has parsed the stream as far as the host had when it
   * read the rows. A stop or a cache ends the wait; a stalled stream gives up
   * on it after a while, and the fill goes ahead.
   */
  private async catchUp(
    id: string,
    managed: ManagedTerminal,
    job: HistoryBackfillJob,
    through: number | undefined
  ): Promise<HistoryBackfillOutcome | null> {
    if (through === undefined) return this.stopped(id, managed, job);
    const deadline = this.now() + CATCH_UP_TIMEOUT_MS;
    for (;;) {
      const stopped = this.stopped(id, managed, job);
      if (stopped) return stopped;
      const parsed = managed.streamParsedThrough;
      if (parsed === undefined || parsed >= through || this.now() >= deadline) return null;
      await this.wait(CATCH_UP_POLL_MS);
    }
  }

  /** Reserved rows still in the buffer. */
  private owed(job: HistoryBackfillJob): number {
    // A trim past the newest reserved row, a scrollback clear, a local clear or
    // a reset disposed it: nothing reserved is left to fill.
    if (!job.marker || job.marker.isDisposed) return 0;
    return job.marker.line + 1;
  }

  private stopped(
    id: string,
    managed: ManagedTerminal,
    job: HistoryBackfillJob
  ): HistoryBackfillOutcome | null {
    if (job.cancelled || this.deps.getInstance(id) !== managed) return "cancelled";
    if (managed.restoreGeneration !== job.restoreGeneration) return "cancelled";
    if (this.deps.isViewCached()) return "cancelled";
    return null;
  }

  private placeable(managed: ManagedTerminal, job: HistoryBackfillJob): boolean {
    if (job.displaced || managed.terminal !== job.terminal) return false;
    const terminal = job.terminal;
    if (terminal.cols !== job.cols || terminal.rows !== job.rows) return false;
    return normalBufferOf(terminal) === job.normal;
  }

  /** Drop the oldest reserved rows the host no longer holds history for. */
  private dropRemaining(managed: ManagedTerminal, job: HistoryBackfillJob, held: number): void {
    const extra = this.owed(job) - held;
    if (extra > 0) this.trimOldest(managed, job, extra);
  }

  private dropReserved(managed: ManagedTerminal, job: HistoryBackfillJob): void {
    // A reset already replaced the buffer, and with it the reserved rows.
    if (managed.terminal !== job.terminal || normalBufferOf(job.terminal) !== job.normal) return;
    const owed = this.owed(job);
    if (owed > 0) this.trimOldest(managed, job, owed);
  }

  // As a scrollback clear does it: selection and markers follow a trim.
  private trimOldest(managed: ManagedTerminal, job: HistoryBackfillJob, count: number): void {
    const normal = job.normal;
    // Never into the screen: a taller grid pulls reserved rows down into it,
    // and a full restore replaces those.
    const trim = Math.min(count, normal.ybase);
    if (trim <= 0) return;
    const scrolledBack = normal.ydisp < normal.ybase;
    try {
      normal.lines.trimStart(trim);
      normal.ybase -= trim;
      normal.ydisp = Math.max(0, normal.ydisp - trim);
      normal.savedY = Math.max(0, normal.savedY - trim);
    } catch (error) {
      logWarn("Could not drop reserved terminal history rows", { error });
      return;
    }
    this.forgetSearchLines(managed);
    if (job.terminal.buffer.active.type === "normal") {
      // A reader scrolled into the dropped rows is at the bottom now, and
      // output must follow again: no scroll event says so.
      if (scrolledBack && normal.ydisp >= normal.ybase) {
        if (this.deps.followOutput) this.deps.followOutput(managed.id);
        else job.terminal.scrollToBottom();
      }
      invalidateXtermViewportScrollCache(job.terminal);
      this.repaint(managed);
    }
  }

  /**
   * The search addon caches row text by row index, and inserting, trimming or
   * filling rows here fires none of the events (line feed, cursor move,
   * resize) that clear that cache.
   */
  private forgetSearchLines(managed: ManagedTerminal): void {
    try {
      (
        managed.searchAddon as
          (NonNullable<ManagedTerminal["searchAddon"]> & SearchLineCacheHolder) | null
      )?._lineCache?.value?._destroyLinesCache?.();
    } catch {
      // Private shape absent; the cache expires on its own.
    }
  }

  private afterFill(managed: ManagedTerminal, owed: number): void {
    const terminal = managed.terminal;
    this.forgetSearchLines(managed);
    try {
      // A search showing results runs again once a write has parsed; on a
      // quiet pane, this is that write.
      terminal.write("");
    } catch {
      // Torn down meanwhile.
    }
    if (terminal.buffer.active.type !== "normal") return;
    // Only a reader scrolled back into the reserved rows sees them change.
    if (terminal.buffer.active.viewportY < owed) this.repaint(managed);
  }

  private repaint(managed: ManagedTerminal): void {
    try {
      managed.terminal.refresh(0, managed.terminal.rows - 1);
    } catch {
      // A pane torn down meanwhile has nothing to paint.
    }
  }

  private dispose(job: HistoryBackfillJob): void {
    for (const subscription of job.subscriptions) {
      try {
        subscription.dispose();
      } catch {
        // Disposed with its buffer.
      }
    }
    job.subscriptions = [];
    try {
      job.marker?.dispose();
    } catch {
      // As above.
    }
  }
}
