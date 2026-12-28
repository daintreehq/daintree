import type {
  IBuffer,
  IBufferCell,
  IBufferLine,
  Terminal as HeadlessTerminal,
} from "@xterm/headless";
import {
  findSuggestionRows,
  inputSuggestionRuleFor,
  paletteFg,
  type Cell,
  type RowRead,
} from "../../../../shared/utils/terminalInputLine.js";
import type { PatternScanRow } from "../AgentPatternDetector.js";
import { isCosmeticParticleCell, MIN_PARTICLE_CELLS } from "../CosmeticParticleFilter.js";
import {
  createVisibleContentSnapshot,
  isCollapsibleFillText,
  type VisibleContentSnapshot,
  type VisibleContentUnit,
} from "../SustainedChangeTracker.js";

type CursorBufferLine = {
  isWrapped?: boolean;
  translateToString: (trimRight?: boolean) => string;
  getCell?: (index: number, cell?: IBufferCell) => IBufferCell | undefined;
  _line?: RawBufferLine;
} & Partial<RawBufferLine>;

type RawBufferLine = {
  _data: Uint32Array;
  _combined: Record<number, string | undefined>;
  _extendedAttrs: Record<number, { underlineStyle?: number } | undefined>;
  length: number;
};

interface CachedRawRow {
  data: Uint32Array;
  combined: Record<number, string | undefined>;
  underlineStyles: Record<number, number | undefined>;
  hasCombined: boolean;
  hasExtendedAttrs: boolean;
  units: VisibleContentUnit[];
  collapsible: boolean[];
  hash: number;
  // The viewport-wide particle-density decision the units were built under;
  // a row is only reusable when that decision has not flipped.
  dropParticles: boolean;
}

type CursorBuffer = {
  cursorY?: number;
  baseY: number;
  getNullCell?: () => IBufferCell;
  getLine: (index: number) => CursorBufferLine | undefined;
};

export function readLastNLines(terminal: HeadlessTerminal | undefined, n: number): string[] {
  if (!terminal) return [];

  const buffer = terminal.buffer.active;
  if (!buffer) return [];

  const viewportTop = buffer.baseY;
  const viewportBottom = buffer.baseY + terminal.rows;

  const lines: string[] = [];
  for (let i = viewportTop; i < viewportBottom; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (text.trim().length > 0) {
      lines.push(text);
    }
  }
  return lines.slice(-n);
}

// A line is followed at most this far above the viewport to find its start.
const MAX_WRAPPED_ROWS_ABOVE_VIEWPORT = 32;

/**
 * The rows `readLastNLines` reads, the last row of each line also carrying that
 * whole line. Lines are rejoined here because only the buffer still has the
 * blank rows and unwritten cells inside them.
 */
export function readLastTextRows(
  terminal: HeadlessTerminal | undefined,
  n: number
): PatternScanRow[] {
  if (!terminal) return [];

  const buffer = terminal.buffer.active;
  if (!buffer) return [];

  const viewportTop = buffer.baseY;
  const viewportBottom = buffer.baseY + terminal.rows;
  const earliest = Math.max(0, viewportTop - MAX_WRAPPED_ROWS_ABOVE_VIEWPORT);
  let start = viewportTop;
  while (start > earliest && buffer.getLine(start)?.isWrapped) start -= 1;

  const rows: PatternScanRow[] = [];
  let head: string | undefined;
  let lastTextRow: PatternScanRow | undefined;
  for (let i = start; i < viewportBottom; i++) {
    const row = buffer.getLine(i);
    if (!row) continue;
    if (!row.isWrapped) {
      head = "";
      lastTextRow = undefined;
    }
    const text = row.translateToString(true);
    if (i >= viewportTop && text.trim().length > 0) {
      lastTextRow = { text };
      rows.push(lastTextRow);
    }
    const next = i + 1 < viewportBottom ? buffer.getLine(i + 1) : undefined;
    if (next?.isWrapped) {
      if (head !== undefined) head += wrappedRowText(row, next);
    } else if (head !== undefined && lastTextRow) {
      lastTextRow.line = head + text;
    }
  }
  return rows.slice(-n);
}

/** A row that wrapped, at full width: its blank cells are inside the line. */
function wrappedRowText(row: IBufferLine, next: IBufferLine): string {
  const text = row.translateToString(false);
  // Except the cell a wide character left unused when it didn't fit.
  const unused = row.getCell(row.length - 1);
  return unused?.getCode() === 0 && unused.getWidth() === 1 && next.getCell(0)?.getWidth() === 2
    ? text.slice(0, -1)
    : text;
}

export function readVisibleActivityLines(
  terminal: HeadlessTerminal | undefined,
  n: number
): string[] {
  if (!terminal) return [];

  const buffer = terminal.buffer.active as CursorBuffer;
  if (!buffer || typeof buffer.getLine !== "function") return [];

  const viewportTop = buffer.baseY;
  const viewportBottom = buffer.baseY + terminal.rows;
  const end = viewportBottom;
  const start = Math.max(viewportTop, end - n);

  const lines: string[] = [];
  for (let i = start; i < end; i += 1) {
    const line = buffer.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  return lines;
}

/** A cell's background, `""` for the default. */
function cellBackground(cell: IBufferCell): string {
  if (cell.isBgDefault()) return "";
  return cell.isBgPalette() ? paletteFg(cell.getBgColor()) : `rgb:${cell.getBgColor()}`;
}

/**
 * The cells of the row drawn on buffer lines `from` up to `to`, as the input
 * box reader takes them off a serialized screen: a
 * cell never written is a blank with no text of its own, and its dim is that
 * of the cell before it.
 */
function readStyledRow(
  buffer: IBuffer,
  from: number,
  to: number,
  cols: number,
  scratch: IBufferCell
): RowRead {
  const cells: Cell[] = [];
  let bg = "";
  let tinted = false;
  let dim = false;
  for (let at = 0; at < (to - from) * cols; at++) {
    const cell = buffer.getLine(from + Math.floor(at / cols))?.getCell(at % cols, scratch);
    // The second half of a wide character.
    if (cell === undefined || cell.getWidth() === 0) continue;
    const chars = cell.getChars();
    const written = chars !== "";
    if (written) dim = cell.isDim() !== 0;
    const cellBg = cellBackground(cell);
    if (written || cellBg !== "") bg = cellBg;
    if (cellBg !== "") tinted = true;
    cells.push({
      char: written ? chars : " ",
      dim,
      inverse: written && cell.isInverse() !== 0,
      fg: cell.isFgDefault()
        ? ""
        : cell.isFgPalette()
          ? paletteFg(cell.getFgColor())
          : `rgb:${cell.getFgColor()}`,
      start: at,
      end: written ? at + 1 : at,
    });
  }
  return { cells, bg, tinted };
}

/** Rows above the viewport an input box is followed to, for its top edge in a short pane. */
const MAX_BOX_ROWS_ABOVE_VIEWPORT = 40;

/** What stands in for a row a suggestion ran on to: a box edge, which holds no words. */
const SUGGESTION_ROW = "│";

export interface LinesWithoutSuggestion {
  lines: string[];
  /** The input row the suggestion was on, when it is one of `lines`. */
  inputRow?: number;
  /** Rows of `lines` it ran on to below that one. */
  extraRows: number;
}

/**
 * The rows `readVisibleActivityLines` reads, one for one, with the next prompt
 * `agentId`'s CLI suggests in its input box left out (#18581). Only the cells
 * still tell it from words someone typed. The input row keeps its glyph, and
 * each further row becomes a bare box edge rather than a blank, so a reader
 * that counts the rows drawn from the bottom reaches no further up for it.
 */
export function readVisibleLinesWithoutSuggestion(
  terminal: HeadlessTerminal | undefined,
  n: number,
  agentId: string | undefined
): LinesWithoutSuggestion {
  const lines = readVisibleActivityLines(terminal, n);
  const rule = inputSuggestionRuleFor(agentId);
  if (!terminal || rule === undefined || lines.length === 0) return { lines, extraRows: 0 };

  const buffer = terminal.buffer.active;
  const bottom = buffer.baseY + terminal.rows;
  // Where each row starts in the buffer, one the terminal wrapped counted once.
  const starts: number[] = [];
  for (let y = Math.max(0, buffer.baseY - MAX_BOX_ROWS_ABOVE_VIEWPORT); y < bottom; y++) {
    if (starts.length === 0 || !buffer.getLine(y)?.isWrapped) starts.push(y);
  }
  const endOf = (i: number) => starts[i + 1] ?? bottom;
  const scratch = buffer.getNullCell();
  const reads = new Map<number, RowRead>();
  const suggestion = findSuggestionRows(
    {
      rowCount: starts.length,
      plain: (i) => {
        let text = "";
        for (let y = starts[i]!; y < endOf(i); y++) {
          text += buffer.getLine(y)?.translateToString(y === endOf(i) - 1) ?? "";
        }
        return text;
      },
      read: (i) => {
        let read = reads.get(i);
        if (read === undefined) {
          read = readStyledRow(buffer, starts[i]!, endOf(i), terminal.cols, scratch);
          reads.set(i, read);
        }
        return read;
      },
    },
    rule
  );
  if (suggestion === null) return { lines, extraRows: 0 };

  const top = bottom - lines.length;
  const inputRow = starts[suggestion.first]! - top;
  const end = endOf(suggestion.last) - top;
  let extraRows = 0;
  const without = lines.map((line, i) => {
    if (i === inputRow) return suggestion.inputRow;
    if (i < inputRow || i >= end || line.trim() === "") return line;
    extraRows++;
    return SUGGESTION_ROW;
  });
  return { lines: without, ...(inputRow >= 0 ? { inputRow } : {}), extraRows };
}

export function readVisibleActivitySnapshot(
  terminal: HeadlessTerminal | undefined,
  n: number
): VisibleContentSnapshot | undefined {
  return (
    buildViewportUnitsSnapshot(terminal) ??
    createVisibleContentSnapshot(readVisibleActivityLines(terminal, n))
  );
}

// FNV-1a stream, identical to SustainedChangeTracker.hashStrings: each unit's
// chars, then a LF separator byte per unit.
const FNV_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HASH_UNIT_SEPARATOR = 10;

// Mirrors the pinned xterm 6.1 buffer layout. Since upstream #6193 the public
// `getLine()` returns the internal BufferLine itself; older builds wrapped it
// in a BufferLineApiView holding `_line`. Shape checks below keep a
// public-cell fallback for drift.
const CELL_SIZE = 3;
const CONTENT_CODEPOINT_MASK = 0x1fffff;
const CONTENT_IS_COMBINED_MASK = 0x200000;
const CONTENT_HAS_CONTENT_MASK = 0x3fffff;
const CONTENT_WIDTH_SHIFT = 22;
const COLOR_MODE_MASK = 0x3000000;
const COLOR_PALETTE_16 = 0x1000000;
const COLOR_PALETTE_256 = 0x2000000;
const COLOR_RGB = 0x3000000;
const FG_BOLD = 0x8000000;
const FG_UNDERLINE = 0x10000000;
const FG_BLINK = 0x20000000;
const FG_INVISIBLE = 0x40000000;
const FG_STRIKETHROUGH = 0x80000000;
const BG_ITALIC = 0x4000000;
const BG_DIM = 0x8000000;
const BG_HAS_EXTENDED = 0x10000000;
const BG_OVERLINE = 0x40000000;

// Exactly the code points JS regex \s matches (tab through CR, space, and the
// Unicode space set). Mirrors the /^\s*$/u blank-cell test without running a
// regex per cell on the polling hot path — including its refusal to treat
// other C0 controls as blank, so parity with the legacy check is exact.
function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true;
  if (code < 0x00a0) return false;
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isBlankCellText(chars: string): boolean {
  if (chars.length === 1) {
    return isWhitespaceCode(chars.charCodeAt(0));
  }
  return /^\s*$/u.test(chars);
}

function singleCodePoint(chars: string): number | undefined {
  const code = chars.codePointAt(0);
  return code !== undefined && String.fromCodePoint(code) === chars ? code : undefined;
}

function isCollapsibleFillCode(code: number): boolean {
  return (
    code === 0x2d ||
    code === 0x5f ||
    code === 0x3d ||
    code === 0x2e ||
    code === 0x00b7 ||
    code === 0x2022 ||
    code === 0x2219 ||
    code === 0x25cf ||
    code === 0x2500 ||
    code === 0x2501 ||
    code === 0x2550 ||
    code === 0x254c ||
    code === 0x254d ||
    code === 0x23af ||
    code === 0x2581 ||
    code === 0x2594
  );
}

function rawBufferLine(line: CursorBufferLine, cols: number): RawBufferLine | undefined {
  const raw: Partial<RawBufferLine> = line._line ?? line;
  return raw._data instanceof Uint32Array &&
    raw._data.length >= cols * CELL_SIZE &&
    typeof raw.length === "number" &&
    typeof raw._combined === "object" &&
    raw._combined !== null &&
    typeof raw._extendedAttrs === "object" &&
    raw._extendedAttrs !== null
    ? (raw as RawBufferLine)
    : undefined;
}

function rawRowMatches(cache: CachedRawRow, raw: RawBufferLine, cols: number): boolean {
  const cellCount = Math.min(cols, raw.length);
  const dataLength = cellCount * CELL_SIZE;
  if (cache.data.length !== dataLength) return false;
  for (let index = 0; index < dataLength; index += 1) {
    if (cache.data[index] !== raw._data[index]) return false;
  }
  if (!cache.hasCombined && !cache.hasExtendedAttrs) return true;
  for (let x = 0; x < cellCount; x += 1) {
    const content = raw._data[x * CELL_SIZE] ?? 0;
    if (
      cache.hasCombined &&
      (content & CONTENT_IS_COMBINED_MASK) !== 0 &&
      cache.combined[x] !== raw._combined[x]
    ) {
      return false;
    }
    const bg = raw._data[x * CELL_SIZE + 2] ?? 0;
    if (
      cache.hasExtendedAttrs &&
      (bg & BG_HAS_EXTENDED) !== 0 &&
      cache.underlineStyles[x] !== (raw._extendedAttrs[x]?.underlineStyle ?? 0)
    ) {
      return false;
    }
  }
  return true;
}

function cacheRawRow(
  raw: RawBufferLine,
  cols: number,
  units: VisibleContentUnit[],
  collapsible: boolean[],
  hash: number,
  dropParticles: boolean
): CachedRawRow {
  const cellCount = Math.min(cols, raw.length);
  const combined: Record<number, string | undefined> = {};
  const underlineStyles: Record<number, number | undefined> = {};
  let hasCombined = false;
  let hasExtendedAttrs = false;
  for (let x = 0; x < cellCount; x += 1) {
    const content = raw._data[x * CELL_SIZE] ?? 0;
    if ((content & CONTENT_IS_COMBINED_MASK) !== 0) {
      hasCombined = true;
      combined[x] = raw._combined[x];
    }
    const bg = raw._data[x * CELL_SIZE + 2] ?? 0;
    if ((bg & BG_HAS_EXTENDED) !== 0) {
      hasExtendedAttrs = true;
      underlineStyles[x] = raw._extendedAttrs[x]?.underlineStyle ?? 0;
    }
  }
  return {
    data: raw._data.slice(0, cellCount * CELL_SIZE),
    combined,
    underlineStyles,
    hasCombined,
    hasExtendedAttrs,
    units,
    collapsible,
    hash,
    dropParticles,
  };
}

// Cheap pre-pass over the viewport so the per-cell particle skip below can be
// density-gated like the byte path (see MIN_PARTICLE_CELLS). Integer reads
// only on the raw path; stops as soon as the gate is met.
function countParticleCells(
  buffer: CursorBuffer,
  start: number,
  end: number,
  cols: number,
  reusableCell: IBufferCell
): number {
  let count = 0;
  for (let y = start; y < end; y += 1) {
    const line = buffer.getLine(y);
    if (!line || typeof line.getCell !== "function") continue;
    const raw = rawBufferLine(line, cols);
    const cellCount = raw ? Math.min(cols, raw.length) : cols;
    for (let x = 0; x < cellCount; x += 1) {
      let codePoint: number | undefined;
      let fgColorMode: number;
      let fgColor: number;
      if (raw) {
        const offset = x * CELL_SIZE;
        const content = raw._data[offset] ?? 0;
        if ((content & CONTENT_IS_COMBINED_MASK) !== 0 || content >>> CONTENT_WIDTH_SHIFT === 0) {
          continue;
        }
        const fg = raw._data[offset + 1] ?? 0;
        fgColorMode = fg & COLOR_MODE_MASK;
        if (fgColorMode !== COLOR_RGB) continue;
        codePoint = content & CONTENT_CODEPOINT_MASK;
        fgColor = fg & 0xffffff;
      } else {
        const cell = line.getCell(x, reusableCell);
        if (!cell || cell.getWidth() === 0) continue;
        fgColorMode = cell.getFgColorMode();
        if (fgColorMode !== COLOR_RGB) continue;
        codePoint = singleCodePoint(cell.getChars());
        fgColor = cell.getFgColor();
      }
      if (isCosmeticParticleCell(codePoint, fgColorMode, fgColor)) {
        count += 1;
        if (count >= MIN_PARTICLE_CELLS) return count;
      }
    }
  }
  return count;
}

function hashUnits(units: readonly VisibleContentUnit[]): number {
  let hash = FNV_SEED;
  for (const key of units) {
    if (typeof key === "number") {
      if (key <= 0xffff) {
        hash ^= key;
        hash = Math.imul(hash, FNV_PRIME);
      } else {
        const astral = key - 0x10000;
        hash ^= 0xd800 + (astral >> 10);
        hash = Math.imul(hash, FNV_PRIME);
        hash ^= 0xdc00 + (astral & 0x3ff);
        hash = Math.imul(hash, FNV_PRIME);
      }
    } else {
      for (let i = 0; i < key.length; i += 1) {
        hash ^= key.charCodeAt(i);
        hash = Math.imul(hash, FNV_PRIME);
      }
    }
    hash ^= HASH_UNIT_SEPARATOR;
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * Fused single-pass equivalent of the old readVisibleActivityCells →
 * normalizeCellUnits → createSnapshotFromUnits pipeline (PERF-035). Scans the
 * FULL visible viewport (not a cursor-anchored bottom-n window): TUI agents
 * stream spinner/status activity above a pinned bottom input box, and a
 * collapsed window starves the temperature model (v0.19.0 regression).
 *
 * Runs on every ActivityMonitor polling tick of every agent terminal, so it
 * avoids the per-cell allocations the old pipeline paid (a VisibleContentCell
 * object, a NormalizedVisibleUnit object, and a 6-segment template-string key
 * per visible cell, plus a second full pass to hash them):
 *
 *   * default-styled single-width cells — the overwhelming majority of real
 *     terminal content — use their numeric code point as the unit key,
 *     avoiding one string allocation per occupied cell in either extraction
 *     path. Combined cells keep a string key; styled and wide cells keep the
 *     full 6-segment key.
 *   * the FNV-1a hash is accumulated while units are built instead of in a
 *     second pass over every key char.
 *   * the inverse attribute (masked out of keys by design — see
 *     foregroundContentAttributes) is never read at all.
 */
function buildViewportUnitsSnapshot(
  terminal: HeadlessTerminal | undefined,
  rawRowCache?: Array<CachedRawRow | undefined>,
  dirtyRows?: { start: number; end: number }
): VisibleContentSnapshot | undefined {
  if (!terminal) return undefined;

  const buffer = terminal.buffer.active as CursorBuffer;
  if (!buffer || typeof buffer.getLine !== "function" || typeof buffer.getNullCell !== "function") {
    return undefined;
  }

  const start = buffer.baseY;
  const end = buffer.baseY + terminal.rows;
  const cols = terminal.cols;
  const reusableCell = buffer.getNullCell();
  if (rawRowCache && rawRowCache.length > terminal.rows) rawRowCache.length = terminal.rows;
  const dropParticles =
    countParticleCells(buffer, start, end, cols, reusableCell) >= MIN_PARTICLE_CELLS;

  const units: VisibleContentUnit[] = [];
  let hash = FNV_SEED;
  let lastKey: VisibleContentUnit | undefined;

  for (let y = start; y < end; y += 1) {
    const rowIndex = y - start;
    const line = buffer.getLine(y);
    if (!line || typeof line.getCell !== "function") {
      if (rawRowCache) rawRowCache[rowIndex] = undefined;
      continue;
    }

    const raw = rawBufferLine(line, cols);
    const cached = raw === undefined ? undefined : rawRowCache?.[rowIndex];
    let rowUnits: VisibleContentUnit[];
    let rowCollapsible: boolean[];
    let rowHash: number;
    const rowMayHaveChanged =
      dirtyRows === undefined || (rowIndex >= dirtyRows.start && rowIndex <= dirtyRows.end);
    if (
      raw !== undefined &&
      cached !== undefined &&
      cached.dropParticles === dropParticles &&
      (!rowMayHaveChanged || rawRowMatches(cached, raw, cols))
    ) {
      rowUnits = cached.units;
      rowCollapsible = cached.collapsible;
      rowHash = cached.hash;
    } else {
      rowUnits = [];
      rowCollapsible = [];
      let rowLastKey: VisibleContentUnit | undefined;
      let cellLimit = cols;
      if (raw) {
        cellLimit = 0;
        for (let x = Math.min(cols, raw.length) - 1; x >= 0; x -= 1) {
          const content = raw._data[x * CELL_SIZE] ?? 0;
          if ((content & CONTENT_HAS_CONTENT_MASK) !== 0) {
            cellLimit = Math.min(cols, x + (content >>> CONTENT_WIDTH_SHIFT));
            break;
          }
        }
      }

      for (let x = 0; x < cellLimit; x += 1) {
        let chars: string | undefined;
        let code: number;
        let width: number;
        let attributes: number;
        let fgColorMode: number;
        let fgColor: number;
        let rawCodePoint: number | undefined;

        if (raw) {
          const offset = x * CELL_SIZE;
          const content = raw._data[offset] ?? 0;
          width = content >>> CONTENT_WIDTH_SHIFT;
          if (width === 0) continue;

          const codePoint = content & CONTENT_CODEPOINT_MASK;
          if ((content & CONTENT_IS_COMBINED_MASK) !== 0) {
            chars = raw._combined[x] ?? "";
            if (chars.length === 0 || isBlankCellText(chars)) continue;
            code = chars.charCodeAt(chars.length - 1);
          } else {
            if (codePoint === 0 || isWhitespaceCode(codePoint)) continue;
            code = codePoint;
            rawCodePoint = codePoint;
          }

          const fg = raw._data[offset + 1] ?? 0;
          const bg = raw._data[offset + 2] ?? 0;
          if (fg === 0 && bg === 0) {
            attributes = 0;
            fgColorMode = 0;
            fgColor = -1;
          } else {
            const hasExtendedUnderline =
              (bg & BG_HAS_EXTENDED) !== 0 && (raw._extendedAttrs[x]?.underlineStyle ?? 0) !== 0;
            attributes =
              ((fg & FG_BOLD) !== 0 ? 1 : 0) |
              ((bg & BG_ITALIC) !== 0 ? 1 << 1 : 0) |
              ((bg & BG_DIM) !== 0 ? 1 << 2 : 0) |
              ((fg & FG_UNDERLINE) !== 0 || hasExtendedUnderline ? 1 << 3 : 0) |
              ((fg & FG_BLINK) !== 0 ? 1 << 4 : 0) |
              ((fg & FG_INVISIBLE) !== 0 ? 1 << 6 : 0) |
              ((fg & FG_STRIKETHROUGH) !== 0 ? 1 << 7 : 0) |
              ((bg & BG_OVERLINE) !== 0 ? 1 << 8 : 0);
            fgColorMode = fg & COLOR_MODE_MASK;
            fgColor =
              fgColorMode === COLOR_PALETTE_16 || fgColorMode === COLOR_PALETTE_256
                ? fg & 0xff
                : fgColorMode === COLOR_RGB
                  ? fg & 0xffffff
                  : -1;
          }
        } else {
          const cell = line.getCell(x, reusableCell);
          if (!cell) continue;
          width = cell.getWidth();
          if (width === 0) continue;
          chars = cell.getChars();
          if (chars.length === 0 || isBlankCellText(chars)) continue;
          code = cell.getCode();
          // Attribute bit layout matches the old createVisibleContentCellFrom,
          // minus inverse, which foregroundContentAttributes masks out.
          attributes =
            (cell.isBold() ? 1 : 0) |
            (cell.isItalic() ? 1 << 1 : 0) |
            (cell.isDim() ? 1 << 2 : 0) |
            (cell.isUnderline() ? 1 << 3 : 0) |
            (cell.isBlink() ? 1 << 4 : 0) |
            (cell.isInvisible() ? 1 << 6 : 0) |
            (cell.isStrikethrough() ? 1 << 7 : 0) |
            (cell.isOverline() ? 1 << 8 : 0);
          fgColorMode = cell.getFgColorMode();
          fgColor = cell.getFgColor();
        }

        // Ambient particle animations (Codex's composer sparkles) repaint dozens
        // of cells per frame at ~15 fps whether or not the agent is working.
        // Skipped only inside a particle field (the viewport-wide density
        // gate above), so a lone grey one-dot glyph that is some CLI's whole
        // indicator still registers. See CosmeticParticleFilter.
        if (dropParticles && fgColorMode === COLOR_RGB) {
          const particleCodePoint =
            rawCodePoint ?? (chars !== undefined ? singleCodePoint(chars) : undefined);
          if (isCosmeticParticleCell(particleCodePoint, fgColorMode, fgColor)) {
            continue;
          }
        }

        const defaultSingleWidth =
          attributes === 0 && fgColorMode === 0 && fgColor === -1 && width === 1;
        const defaultCodePoint =
          defaultSingleWidth && chars !== undefined ? singleCodePoint(chars) : rawCodePoint;
        let key: VisibleContentUnit;
        let collapsible: boolean;
        if (defaultSingleWidth && defaultCodePoint !== undefined) {
          key = defaultCodePoint;
          collapsible = isCollapsibleFillCode(defaultCodePoint);
        } else {
          const resolvedChars =
            chars ??
            (rawCodePoint! <= 0xffff
              ? String.fromCharCode(rawCodePoint!)
              : String.fromCodePoint(rawCodePoint!));
          key =
            defaultSingleWidth && resolvedChars.length <= 2
              ? resolvedChars
              : `${resolvedChars}|${code}|${width}|${fgColorMode}|${fgColor}|${attributes}`;
          collapsible = isCollapsibleFillText(resolvedChars);
        }

        if (rowLastKey === key && collapsible) continue;
        rowUnits.push(key);
        rowCollapsible.push(collapsible);
        rowLastKey = key;
      }
      rowHash = hashUnits(rowUnits);
      if (rawRowCache) {
        rawRowCache[rowIndex] =
          raw === undefined
            ? undefined
            : cacheRawRow(raw, cols, rowUnits, rowCollapsible, rowHash, dropParticles);
      }
    }

    // The hash is only a rejection hint: measureVisibleContentDelta confirms
    // equal hashes with exact unit comparison. Fold cached per-row hashes so
    // an invalidation does not re-hash every styled string in clean rows.
    hash ^= rowHash;
    hash = Math.imul(hash, FNV_PRIME);
    hash ^= rowUnits.length;
    hash = Math.imul(hash, FNV_PRIME);

    const skipFirst =
      rowUnits.length > 0 && lastKey === rowUnits[0] && rowCollapsible[0] === true ? 1 : 0;
    if (skipFirst === 0) {
      units.push(...rowUnits);
    } else {
      for (let index = 1; index < rowUnits.length; index += 1) units.push(rowUnits[index]!);
    }
    if (rowUnits.length > skipFirst) {
      lastKey = rowUnits[rowUnits.length - 1];
    }
  }

  return {
    units,
    hash: hash >>> 0,
    length: units.length,
  };
}

/**
 * Generation-keyed cache over readVisibleActivitySnapshot (PERF-035). The
 * viewport can only change when xterm requests rows be rendered or the
 * terminal resizes/reflows, yet the polling cycle re-extracted and re-hashed
 * the full rows×cols grid every 50ms tick per agent. Attach() subscribes to
 * onRender/onResize; onRender fires before a write callback and identifies the
 * inclusive viewport-row range that changed, so callback consumers see fresh
 * content without a second full invalidation at onWriteParsed.
 *
 * Invalidated snapshots still reuse normalized rows whose raw xterm cell
 * words, combined strings, and extended underline styles are byte-for-byte
 * unchanged. Status-line rewrites usually touch one viewport row; retaining
 * the other rows avoids repeating their cell normalization without trusting
 * a collision-prone content hash or narrowing the full-viewport contract.
 */
export class ViewportSnapshotCache {
  private generation = 0;
  private snapshotGeneration = -1;
  private snapshotN = -1;
  private snapshot: VisibleContentSnapshot | undefined;
  private rawRows: Array<CachedRawRow | undefined> = [];
  private rawRowsBaseY = -1;
  private rawRowsCols = -1;
  private rawRowsViewportRows = -1;
  private dirtyStart = 0;
  private dirtyEnd = Number.POSITIVE_INFINITY;
  private disposables: Array<{ dispose: () => void }> = [];

  attach(terminal: HeadlessTerminal): void {
    this.detach();
    this.disposables.push(
      terminal.onRender(({ start, end }) => {
        this.dirtyStart = Math.min(this.dirtyStart, start);
        this.dirtyEnd = Math.max(this.dirtyEnd, end);
        this.invalidateSnapshot();
      })
    );
    this.disposables.push(terminal.onResize(() => this.invalidate()));
  }

  detach(): void {
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // Terminal already disposed — ignore.
      }
    }
    this.disposables = [];
    this.rawRows = [];
    this.rawRowsBaseY = -1;
    this.rawRowsCols = -1;
    this.rawRowsViewportRows = -1;
    this.invalidate();
  }

  invalidate(): void {
    this.dirtyStart = 0;
    this.dirtyEnd = Number.POSITIVE_INFINITY;
    this.invalidateSnapshot();
  }

  private invalidateSnapshot(): void {
    this.generation += 1;
    this.snapshot = undefined;
  }

  read(terminal: HeadlessTerminal | undefined, n: number): VisibleContentSnapshot | undefined {
    if (
      this.snapshot !== undefined &&
      this.snapshotGeneration === this.generation &&
      this.snapshotN === n
    ) {
      return this.snapshot;
    }
    const buffer = terminal?.buffer.active;
    if (
      terminal &&
      buffer &&
      (this.rawRowsBaseY !== buffer.baseY ||
        this.rawRowsCols !== terminal.cols ||
        this.rawRowsViewportRows !== terminal.rows)
    ) {
      this.rawRows = [];
      this.dirtyStart = 0;
      this.dirtyEnd = Number.POSITIVE_INFINITY;
      this.rawRowsBaseY = buffer.baseY;
      this.rawRowsCols = terminal.cols;
      this.rawRowsViewportRows = terminal.rows;
    }
    const dirtyRows = Number.isFinite(this.dirtyEnd)
      ? { start: this.dirtyStart, end: this.dirtyEnd }
      : undefined;
    const snapshot =
      buildViewportUnitsSnapshot(terminal, this.rawRows, dirtyRows) ??
      createVisibleContentSnapshot(readVisibleActivityLines(terminal, n));
    if (snapshot !== undefined) {
      this.snapshot = snapshot;
      this.snapshotGeneration = this.generation;
      this.snapshotN = n;
      this.dirtyStart = Number.POSITIVE_INFINITY;
      this.dirtyEnd = Number.NEGATIVE_INFINITY;
    }
    return snapshot;
  }
}

// A prompt or command wider than the terminal wraps, and the cursor sits on its
// last row: `PS C:\long\path>` read row by row is just `path>`, which no prompt
// pattern recognises. That stranded agent badges on Windows, where a returning
// prompt is the only sign an agent quit. The walk back is bounded: 32 rows hold
// a 640-character prompt in a 20-column split.
const MAX_CURSOR_LINE_WRAPPED_ROWS = 32;

/** The logical line under the cursor, rejoined across wrapped rows. */
export function readCursorLine(terminal: HeadlessTerminal | undefined): string | null {
  if (!terminal) return null;

  const buffer = terminal.buffer.active as CursorBuffer;
  if (!buffer || typeof buffer.getLine !== "function") return null;
  const cursorY = buffer.cursorY ?? 0;
  let row = buffer.baseY + cursorY;
  let line = buffer.getLine(row);
  if (!line) return null;
  let text = line.translateToString(true);
  for (
    let joined = 0;
    line.isWrapped && row > 0 && joined < MAX_CURSOR_LINE_WRAPPED_ROWS;
    joined++
  ) {
    const previous = buffer.getLine(row - 1);
    if (!previous) break;
    // A row that wrapped is full width, so its trailing cells are content.
    text = previous.translateToString(false) + text;
    row--;
    line = previous;
  }
  return text;
}

// All non-empty viewport lines in order (the pre-slice list `readLastNLines`
// draws from). Used to build the host-side viewport mirror in worker mode.
export function readViewportNonEmptyLines(terminal: HeadlessTerminal | undefined): string[] {
  if (!terminal) return [];
  const buffer = terminal.buffer.active;
  if (!buffer) return [];

  const viewportTop = buffer.baseY;
  const viewportBottom = buffer.baseY + terminal.rows;
  const lines: string[] = [];
  for (let i = viewportTop; i < viewportBottom; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (text.trim().length > 0) {
      lines.push(text);
    }
  }
  return lines;
}
