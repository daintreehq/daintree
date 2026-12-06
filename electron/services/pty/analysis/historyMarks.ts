import type { IDisposable, Terminal as HeadlessTerminal } from "@xterm/headless";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { HistoryMark, SerializedTerminalSnapshot } from "../../../../shared/types/terminal.js";

// A view that never reads its mark (closed, recached, crashed) must not pin a
// marker and its listeners on the mirror.
const HISTORY_MARK_TTL_MS = 30_000;

interface LineEvent {
  index: number;
  amount: number;
}

interface MirrorMarker extends IDisposable {
  line: number;
  isDisposed: boolean;
}

interface MirrorBuffer {
  ybase: number;
  lines: {
    length: number;
    get(index: number): { isWrapped: boolean } | undefined;
    onInsert(listener: (event: LineEvent) => void): IDisposable;
    onDelete(listener: (event: LineEvent) => void): IDisposable;
  };
  addMarker(line: number): MirrorMarker;
}

/**
 * The headless mirror's normal buffer. xterm has no public way to place a
 * marker on a buffer that isn't active, and the screen-top row must be marked
 * on the normal buffer even while an alternate-screen program runs.
 */
function normalBufferOf(terminal: HeadlessTerminal): MirrorBuffer | null {
  const core = (terminal as unknown as { _core?: { buffers?: { normal?: MirrorBuffer } } })._core;
  const normal = core?.buffers?.normal;
  if (
    !normal ||
    typeof normal.addMarker !== "function" ||
    typeof normal.lines?.onInsert !== "function" ||
    typeof normal.lines?.onDelete !== "function"
  ) {
    return null;
  }
  return normal;
}

let nextToken = 1;

interface Mark {
  token: number;
  terminal: HeadlessTerminal;
  normal: MirrorBuffer;
  marker: MirrorMarker;
  cols: number;
  rows: number;
  valid: boolean;
  subscriptions: IDisposable[];
  timer: ReturnType<typeof setTimeout>;
}

/**
 * The rows a screen-only read left out, kept findable on the mirror until the
 * view that read the screen asks for them (#18366).
 *
 * `mark` runs in the same drain step as the screen serialize and marks the
 * newest row above that screen. Erasing, inserting or deleting screen rows
 * never reaches it (an erased row loses its markers), and the rows up to it
 * are history the mirror only ever loses from the oldest end: a full ring or a
 * scrollback clear trims them, as it would in a continuously fed pane, and a
 * reset drops them all. Anything else that could move the cut — a resize
 * (reflow), a row inserted or deleted at or above the mark — gives the mark
 * up, and the view falls back to a full restore.
 */
export class HistoryMarks {
  private current: Mark | null = null;

  mark(terminal: HeadlessTerminal): HistoryMark | null {
    this.release();
    const normal = normalBufferOf(terminal);
    if (!normal) return null;
    // The row SerializeAddon's screen read starts at; history ends just above.
    const top = normal.lines.length - terminal.rows;
    if (top <= 0) return null;
    const mark: Mark = {
      token: nextToken++,
      terminal,
      normal,
      // Set below; the listeners only read it once an event fires.
      marker: undefined as unknown as MirrorMarker,
      cols: terminal.cols,
      rows: terminal.rows,
      valid: true,
      subscriptions: [],
      timer: setTimeout(() => {
        if (this.current === mark) this.release();
      }, HISTORY_MARK_TTL_MS),
    };
    (mark.timer as { unref?: () => void }).unref?.();
    // Subscribed before the marker exists, so each listener sees the marker's
    // line before xterm shifts it for the same event.
    const moved = (event: LineEvent): void => {
      if (event.index <= mark.marker.line) mark.valid = false;
    };
    try {
      mark.subscriptions.push(normal.lines.onInsert(moved), normal.lines.onDelete(moved));
      mark.subscriptions.push(
        terminal.onResize(() => {
          mark.valid = false;
        })
      );
      mark.marker = normal.addMarker(top - 1);
    } catch {
      this.dispose(mark);
      return null;
    }
    this.current = mark;
    return normal.lines.get(top)?.isWrapped
      ? { token: mark.token, lines: top, seamWrapped: true }
      : { token: mark.token, lines: top };
  }

  /**
   * The normal-buffer rows up to the marked row, as they stand now, at the
   * mirror's grid. `null` when the mark is gone or no longer describes the cut.
   * The mark is spent either way.
   */
  read(
    terminal: HeadlessTerminal | null,
    addon: SerializeAddon | null,
    token: number
  ): SerializedTerminalSnapshot | null {
    const mark = this.current;
    if (!mark || mark.token !== token) return null;
    try {
      return this.readMark(mark, terminal, addon);
    } finally {
      this.release();
    }
  }

  private readMark(
    mark: Mark,
    terminal: HeadlessTerminal | null,
    addon: SerializeAddon | null
  ): SerializedTerminalSnapshot | null {
    if (!terminal || !addon || terminal !== mark.terminal) return null;
    const empty = { data: "", cols: terminal.cols, rows: terminal.rows, historyLines: 0 };
    // A reset replaced the buffer, and the history with it.
    if (normalBufferOf(terminal) !== mark.normal) return empty;
    if (!mark.valid) return null;
    if (terminal.cols !== mark.cols || terminal.rows !== mark.rows) return null;
    // A trim that reached the marked row disposed it at line -1: a full ring
    // or a scrollback clear left nothing up to it.
    const lines = mark.marker.line + 1;
    if (lines <= 0) return empty;
    const data = addon.serialize({
      range: { start: 0, end: lines - 1 },
      excludeAltBuffer: true,
      excludeModes: true,
    });
    const snapshot = { data, cols: terminal.cols, rows: terminal.rows, historyLines: lines };
    // A replay can't mark its first row as continuing one before it, and the
    // ring may have evicted the start of that row's line.
    return mark.normal.lines.get(0)?.isWrapped ? { ...snapshot, historyWrapped: true } : snapshot;
  }

  release(): void {
    const mark = this.current;
    if (!mark) return;
    this.current = null;
    this.dispose(mark);
  }

  private dispose(mark: Mark): void {
    clearTimeout(mark.timer);
    for (const subscription of mark.subscriptions) {
      try {
        subscription.dispose();
      } catch {
        // A disposed mirror already dropped its listeners.
      }
    }
    try {
      mark.marker?.dispose();
    } catch {
      // As above.
    }
  }
}
