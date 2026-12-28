import {
  getEffectiveAgentConfig,
  type AgentInputSuggestionConfig,
  type AgentPromptBoxConfig,
} from "../config/agentRegistry.js";
import type { TerminalInputLine } from "../types/terminalStatus.js";
import { expandCursorForward, stripAnsiCodes, tailCapturedOutput } from "./artifactParser.js";

/**
 * What an agent's input box holds, read off a serialized screen (#16189): the
 * suggested next prompt a CLI draws in its empty box is styled, and plain text
 * cannot tell it from words someone typed. Read as a draft or an echoed
 * request, it put replies in the user's mouth.
 *
 * Styling is weaker evidence than recorded input, so this is an observation of
 * the screen and never a verdict on who wrote what: an agent with no declared
 * rule, or a screen whose box can't be found, reads as `unknown`.
 */

const ALT_SCREEN_ENTER = "\x1b[?1049h";

// eslint-disable-next-line no-control-regex -- the serializer's own SGR sequences
const SGR = /\x1b\[([0-9;:]*)m/g;

const TOKEN =
  // eslint-disable-next-line no-control-regex -- walks the serializer's own escape sequences
  /\x1b\[([0-9;:]*)m|\x1b\[(\d*)C|\x1b\[(\d*)X|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-9;:?<=>]*[ -/]*[@-~]|\x1b[^[\]]|[^\x1b]/gu;

/** The rows the generic drop treats as an input box: any prompt glyph, then a gap. */
const GENERIC_PROMPT_ROW = /^\s*(?:❯|›|>)\s/;

/** Rows below the prompt row a box may run to before its bottom edge. */
const MAX_BOX_ROWS = 40;

/**
 * Characters of `inputLine.text` kept. The status answer splits one response
 * budget across a fleet, and its tails are what shrink: a fleet of long drafts
 * would otherwise overrun it on this field alone.
 */
export const INPUT_LINE_TEXT_MAX_CHARS = 200;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cap on CUF expansion, matching the plain-text read's own. */
const MAX_CURSOR_FORWARD = 1000;

export interface Cell {
  /** One code point, or one space a cursor-forward stands for. */
  char: string;
  dim: boolean;
  inverse: boolean;
  /** The foreground: see {@link SgrState.fg}. */
  fg: string;
  /** Where the cell's text sits in its row, as string offsets; equal for a cell never written. */
  start: number;
  end: number;
}

interface SgrState {
  dim: boolean;
  inverse: boolean;
  /** The background as its SGR parameters (`48;2;30;30;30`, `44`); `""` is the terminal's default. */
  bg: string;
  /**
   * The foreground: a palette colour as its index (`90` and `38;5;8` are both
   * `8`), a direct colour as its SGR parameters, `""` the terminal's default.
   */
  fg: string;
}

const PLAIN: SgrState = { dim: false, inverse: false, bg: "", fg: "" };

/** A foreground's palette index, as {@link SgrState.fg} keeps it. */
export function paletteFg(index: number): string {
  return String(index);
}

const BRIGHT_BLACK = paletteFg(8);

/** The foreground a `38` colour sets, from its arguments in either separator form. */
function extendedFg(args: readonly string[]): string {
  if (args[0] === "5" && args[1] !== undefined && args[1] !== "") {
    return paletteFg(Number(args[1]));
  }
  return ["38", ...args].join(";");
}

/**
 * The state after an SGR with these parameters. A colon group (`4:2` double
 * underline, `38:2::255:0:0`) is one code with sub-parameters, so only its
 * first number counts; `;`-separated colours skip their arguments, so an RGB
 * component of 2 or 7 is never read as dim or inverse.
 */
function applySgr(state: SgrState, params: string): SgrState {
  if (params === "") return PLAIN;
  let { dim, inverse, bg, fg } = state;
  const parts = params.split(";");
  for (let i = 0; i < parts.length; i++) {
    const code = Number(parts[i]!.split(":")[0]);
    if ((code === 38 || code === 48 || code === 58) && !parts[i]!.includes(":")) {
      const args = parts[i + 1] === "5" ? 2 : parts[i + 1] === "2" ? 4 : 0;
      if (code === 48) bg = parts.slice(i, i + args + 1).join(";");
      if (code === 38) fg = extendedFg(parts.slice(i + 1, i + args + 1));
      i += args;
    } else if (code === 38) {
      fg = extendedFg(parts[i]!.split(":").slice(1));
    } else if (code === 39) {
      fg = "";
    } else if (code >= 30 && code <= 37) {
      fg = paletteFg(code - 30);
    } else if (code >= 90 && code <= 97) {
      fg = paletteFg(code - 82);
    } else if (code === 48) {
      bg = parts[i]!;
    } else if (code === 49) {
      bg = "";
    } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
      bg = String(code);
    } else if (code === 0) {
      dim = false;
      inverse = false;
      bg = "";
      fg = "";
    } else if (code === 2) {
      dim = true;
    } else if (code === 22) {
      dim = false;
    } else if (code === 7) {
      inverse = true;
    } else if (code === 27) {
      inverse = false;
    }
  }
  return { dim, inverse, bg, fg };
}

export interface RowRead {
  cells: Cell[];
  /**
   * The background the row is painted in: that of its last written cell or
   * erase (`ESC[nX`). The serializer writes nothing for a row left in the
   * default background, so a row with neither is the default, whatever SGR
   * state it carries.
   */
  bg: string;
  /** Whether any cell or erase in the row is painted in a background other than the default. */
  tinted: boolean;
}

/** A row's cells and background, with the SGR state it starts in carried in. */
function rowCells(row: string, state: SgrState): RowRead {
  const cells: Cell[] = [];
  let current = state;
  let bg = "";
  let tinted = false;
  for (const match of row.matchAll(TOKEN)) {
    const token = match[0];
    const index = match.index;
    if (match[1] !== undefined) {
      current = applySgr(current, match[1]);
    } else if (match[3] !== undefined) {
      bg = current.bg;
      if (bg !== "") tinted = true;
    } else if (match[2] !== undefined) {
      const parsed = match[2] === "" ? 1 : Number.parseInt(match[2], 10);
      const count = Math.min(
        Number.isFinite(parsed) && parsed > 0 ? parsed : 1,
        MAX_CURSOR_FORWARD
      );
      for (let i = 0; i < count; i++) {
        cells.push({
          char: " ",
          dim: current.dim,
          inverse: false,
          fg: current.fg,
          start: index,
          end: index,
        });
      }
    } else if (token.codePointAt(0)! >= 0x20) {
      bg = current.bg;
      if (bg !== "") tinted = true;
      cells.push({
        char: token,
        dim: current.dim,
        inverse: current.inverse,
        fg: current.fg,
        start: index,
        end: index + token.length,
      });
    }
  }
  return { cells, bg, tinted };
}

function plainOf(cells: readonly Cell[]): string {
  return cells.map((cell) => cell.char).join("");
}

function isBlank(cell: Cell): boolean {
  return cell.char.trim() === "";
}

/** The SGR state after `text`, walking only its SGR sequences. */
function stateAfter(text: string, state: SgrState): SgrState {
  let current = state;
  for (const match of text.matchAll(SGR)) current = applySgr(current, match[1]!);
  return current;
}

/** A screen's rows, read on demand: off a serialized screen, or a live buffer's cells. */
export interface StyledScreen {
  rowCount: number;
  /** Row `i` as plain text, for matching a box's rows. */
  plain(i: number): string;
  /** Row `i`'s cells and background. */
  read(i: number): RowRead;
  /**
   * Whether the terminal itself wrapped row `i` on from the row above. A
   * serialized screen has such rows joined, so it has none.
   */
  isWrapped(i: number): boolean;
}

/**
 * The rows on view. Only what follows the serializer's own switch into the
 * alternate screen is on screen; the normal buffer beneath it is kept as
 * `prefix` so a rewrite can put it back.
 */
interface ScreenRows extends StyledScreen {
  prefix: string;
  rows: string[];
  /**
   * Row `i`'s cells and background. SGR state carries across rows, so it is
   * walked from the very top of the serialized screen, once for every row.
   */
  read(i: number): RowRead;
}

function readRows(serialized: string): ScreenRows {
  const switchAt = serialized.lastIndexOf(ALT_SCREEN_ENTER);
  const split = switchAt === -1 ? 0 : switchAt + ALT_SCREEN_ENTER.length;
  const prefix = serialized.slice(0, split);
  const rows = serialized.slice(split).split("\n");
  const plain = new Map<number, string>();
  const reads = new Map<number, RowRead>();
  const starts: SgrState[] = [stateAfter(prefix, PLAIN)];
  const startOf = (i: number): SgrState => {
    for (let r = starts.length - 1; r < i; r++) starts.push(stateAfter(rows[r]!, starts[r]!));
    return starts[i]!;
  };
  return {
    prefix,
    rows,
    rowCount: rows.length,
    isWrapped: () => false,
    plain: (i) => {
      let text = plain.get(i);
      if (text === undefined) {
        text = stripAnsiCodes(expandCursorForward(rows[i]!));
        plain.set(i, text);
      }
      return text;
    },
    read: (i) => {
      let read = reads.get(i);
      if (read === undefined) {
        read = rowCells(rows[i]!, startOf(i));
        reads.set(i, read);
      }
      return read;
    },
  };
}

type CompiledRule = CompiledPromptRule | CompiledEditorRule;

interface CompiledEditorRule {
  kind: "editor";
  border: RegExp;
}

interface CompiledPromptRule {
  kind: "prompt";
  promptRow: RegExp;
  border: RegExp;
  band: boolean;
  echoGlyphDim: boolean;
  /** Placeholders only, in SGR 90: the CLI draws no suggestion. */
  brightBlack: boolean;
  glyphColor: string | undefined;
  placeholders: RegExp[];
  emptyShowsPlaceholder: boolean;
}

const compiled = new WeakMap<AgentInputSuggestionConfig, CompiledRule>();

function compile(rule: AgentInputSuggestionConfig): CompiledRule {
  let entry = compiled.get(rule);
  if (entry === undefined) {
    entry =
      rule.frame === "editor"
        ? { kind: "editor", border: new RegExp(rule.borderPattern, "u") }
        : compilePrompt(rule);
    compiled.set(rule, entry);
  }
  return entry;
}

function compilePrompt(rule: AgentPromptBoxConfig): CompiledPromptRule {
  return {
    kind: "prompt",
    promptRow: new RegExp(rule.promptRowPattern, "u"),
    border: new RegExp(rule.borderPattern, "u"),
    band: rule.frame === "band",
    echoGlyphDim: rule.echoGlyphStyle === "dim",
    brightBlack: rule.style === "bright-black",
    glyphColor: rule.promptGlyphColor === undefined ? undefined : paletteFg(rule.promptGlyphColor),
    placeholders: (rule.placeholderPatterns ?? []).map((pattern) => new RegExp(pattern, "u")),
    emptyShowsPlaceholder: rule.emptyShowsPlaceholder === true,
  };
}

/** One box row's content cells: past the prompt glyph on the first row, past the indent on the rest. */
interface BoxRow {
  row: number;
  cells: Cell[];
}

/**
 * The input box: the last row that opens with the prompt glyph directly under
 * the box's top edge, down to its bottom edge, every row between indented or
 * blank as the box draws them. Rows that open with the glyph anywhere else are
 * echoes of messages already sent; an echo that happens to sit under a rule
 * runs into unindented transcript or a dialog before any edge, so it is no box.
 *
 * A `band` box has no rules; see {@link bandBox}.
 */
function findBox(screen: StyledScreen, rule: CompiledRule): BoxRow[] | null {
  if (rule.kind === "editor") return editorBox(screen, rule);
  candidates: for (let i = screen.rowCount - 1; i > 0; i--) {
    const match = rule.promptRow.exec(screen.plain(i));
    if (match === null) continue;
    const glyph = screen.read(i).cells.find((cell) => !isBlank(cell));
    if (rule.echoGlyphDim && glyph?.dim) continue;
    if (rule.glyphColor !== undefined && glyph?.fg !== rule.glyphColor) continue;
    const skip = Array.from(match[0]).length;
    if (rule.band) return bandBox(screen, rule, i, skip);
    if (!rule.border.test(screen.plain(i - 1))) continue;
    for (let r = i + 1; r < screen.rowCount && r <= i + MAX_BOX_ROWS; r++) {
      const row = screen.plain(r);
      if (rule.border.test(row)) return boxRows(screen, i, r - 1, skip);
      if (row.trim() !== "" && !/^\s/u.test(row) && !screen.isWrapped(r)) continue candidates;
    }
  }
  return null;
}

/**
 * The box an `editor` frame draws: every row between the lowest edge on screen
 * and the nearest edge above it. An edge matches the border and is drawn in a
 * colour or dim throughout, so a rule typed into the editor, which is drawn
 * plain, is content and never closes the box. The lowest edge decides, as with
 * a band: a frame it doesn't close is no box.
 *
 * The rows count as the editor only when they hold what it draws: plain cells
 * on the default background and exactly one inverse cell, the CLI's cursor. A
 * styled cell or a tinted row means the rules frame something else in the
 * editor's place (a selector, a dialog), and no cursor or two means the editor
 * can't be placed, so a reader of the rows under the box never mistakes a
 * selector's frame for it. An extension that draws a plain editor of its own
 * in that place can't be told from it.
 */
function editorBox(screen: StyledScreen, rule: CompiledEditorRule): BoxRow[] | null {
  const isEdge = (i: number): boolean =>
    rule.border.test(screen.plain(i)) &&
    screen.read(i).cells.every((cell) => isBlank(cell) || cell.fg !== "" || cell.dim);
  for (let bottom = screen.rowCount - 1; bottom > 0; bottom--) {
    if (!isEdge(bottom)) continue;
    for (let top = bottom - 1; top >= 0 && bottom - top - 1 <= MAX_BOX_ROWS; top--) {
      if (!isEdge(top)) continue;
      if (top === bottom - 1) return null;
      const out: BoxRow[] = [];
      for (let r = top + 1; r < bottom; r++) {
        const { cells, tinted } = screen.read(r);
        if (tinted) return null;
        out.push({ row: r, cells });
      }
      const cells = out.flatMap((row) => row.cells);
      if (cells.filter((cell) => cell.inverse).length !== 1) return null;
      if (cells.some((cell) => !isBlank(cell) && (cell.fg !== "" || cell.dim))) return null;
      return out;
    }
    return null;
  }
  return null;
}

/**
 * The box a prompt row at `i` opens in a tint of its own: from the blank row
 * of that tint above it to the blank row of that tint that closes the band,
 * so a blank line inside a draft stays inside the box. A selected option drawn
 * in a highlight of its own is not the band's tint. The lowest prompt row that
 * isn't an echo decides: a frame it doesn't close is no box, never an older
 * band further up, such as a composer frame left in scrollback.
 */
function bandBox(
  screen: StyledScreen,
  rule: CompiledPromptRule,
  i: number,
  skip: number
): BoxRow[] | null {
  const tint = screen.read(i).bg;
  if (!rule.border.test(screen.plain(i - 1))) return null;
  if (tint === "" || screen.read(i - 1).bg !== tint) return null;
  for (let r = i + 1; r < screen.rowCount && r <= i + MAX_BOX_ROWS; r++) {
    const row = screen.plain(r);
    if (screen.read(r).bg !== tint) {
      return r - 1 > i && rule.border.test(screen.plain(r - 1))
        ? boxRows(screen, i, r - 2, skip)
        : null;
    }
    if (row.trim() !== "" && !/^\s/u.test(row) && !screen.isWrapped(r)) return null;
  }
  return null;
}

function boxRows(screen: StyledScreen, from: number, to: number, skip: number): BoxRow[] {
  const out: BoxRow[] = [];
  for (let r = from; r <= to; r++) {
    const row = screen.read(r).cells;
    if (r === from) {
      out.push({ row: r, cells: row.slice(skip) });
      continue;
    }
    const indent = row.findIndex((cell) => !isBlank(cell));
    out.push({ row: r, cells: indent === -1 ? [] : row.slice(indent) });
  }
  return out;
}

/**
 * The cells drawn as suggestion. A CLI that paints its own cursor in a focused
 * pane inverts the first character and dims only the rest (`ESC[7mm ESC[27;2m
 * erge #2079`), so an inverse grapheme opening the box counts with the dim run
 * it leads into. A gap the CLI moved the cursor over rather than wrote is a
 * bare cursor move to the serializer, outside the dim run, so dim blanks and
 * those moves are passed over on the way to it; a written plain space is not,
 * which keeps a typed character the cursor sits on apart from a dim hint
 * after it. A typed gap written as a cursor move can't be told from one.
 */
function suggestionCells(box: readonly BoxRow[]): Set<Cell> {
  const dim = new Set(box.flatMap((row) => row.cells.filter((cell) => cell.dim)));
  const cells = box[0]!.cells;
  const start = cells.findIndex((cell) => !isBlank(cell) || cell.inverse);
  if (start === -1) return dim;
  let end = start;
  while (end < cells.length && cells[end]!.inverse && !cells[end]!.dim) end++;
  const cursor = cells.slice(start, end);
  const gap = (cell: Cell) => isBlank(cell) && (cell.dim || cell.start === cell.end);
  const next = cells.slice(end).find((cell) => !gap(cell));
  if (
    cursor.length > 0 &&
    next?.dim === true &&
    Array.from(graphemes.segment(plainOf(cursor))).length === 1
  ) {
    for (const cell of cursor) dim.add(cell);
  }
  return dim;
}

function boxText(box: readonly BoxRow[], keep: (cell: Cell) => boolean): string {
  return box
    .map((row) => plainOf(row.cells.filter(keep)).trimEnd())
    .join("\n")
    .trim();
}

interface Reading<S extends StyledScreen> {
  inputLine: TerminalInputLine;
  screen: S | null;
  box: BoxRow[] | null;
  /** The cells the box draws as suggestion or placeholder. */
  styled: Set<Cell>;
  /** The whole suggestion, before `inputLine.text` is bounded. */
  suggestion?: string;
}

const unknownReading = <S extends StyledScreen>(screen: S | null): Reading<S> => ({
  inputLine: { state: "unknown", text: "" },
  screen,
  box: null,
  styled: new Set(),
});

function read(
  serialized: string,
  rule: AgentInputSuggestionConfig | undefined
): Reading<ScreenRows> {
  return rule === undefined
    ? unknownReading<ScreenRows>(null)
    : readScreen(readRows(serialized), rule);
}

function readScreen<S extends StyledScreen>(
  screen: S,
  rule: AgentInputSuggestionConfig
): Reading<S> {
  const compiledRule = compile(rule);
  const box = findBox(screen, compiledRule);
  if (box === null) return unknownReading(screen);
  if (compiledRule.kind === "editor") return readEditorBox(screen, box);
  if (compiledRule.brightBlack) return readPlaceholderBox(screen, box, compiledRule);
  const styled = suggestionCells(box);
  const visible = box.flatMap((row) => row.cells.filter((cell) => !isBlank(cell)));
  const base = { screen, box, styled };
  if (visible.length === 0) {
    // A box that always shows a placeholder when empty and shows nothing holds
    // something that isn't drawn: spaces, or a draft its frame was misread around.
    if (compiledRule.emptyShowsPlaceholder) return unknownReading(screen);
    return { ...base, inputLine: { state: "empty", text: "" } };
  }
  if (visible.every((cell) => styled.has(cell))) {
    const text = boxText(box, (cell) => styled.has(cell) || isBlank(cell));
    if (compiledRule.placeholders.some((pattern) => pattern.test(text))) {
      return { ...base, inputLine: { state: "empty", text: "" } };
    }
    return { ...base, inputLine: bounded("suggestion", text), suggestion: text };
  }
  // A dim hint beside typed text (a slash command's argument hint) is not typed.
  return {
    ...base,
    inputLine: bounded(
      "typed",
      boxText(box, (cell) => !styled.has(cell))
    ),
  };
}

/**
 * What the editor `editorBox` found holds. Empty is one row holding nothing
 * but the cursor in its first column. Typed spaces with the cursor moved back
 * to the start draw exactly so, and read empty too: no text is lost by it, as
 * a prompt box whose typed spaces draw blank reads empty. A blank row with
 * the cursor further in holds typed spaces or padding, and blank rows above
 * or below it are typed lines, so those read `unknown`.
 */
function readEditorBox<S extends StyledScreen>(screen: S, box: BoxRow[]): Reading<S> {
  const base = { screen, box, styled: new Set<Cell>() };
  if (box.some((row) => row.cells.some((cell) => !isBlank(cell)))) {
    return {
      ...base,
      inputLine: bounded(
        "typed",
        boxText(box, () => true)
      ),
    };
  }
  if (box.length === 1 && box[0]!.cells[0]?.inverse === true) {
    return { ...base, inputLine: { state: "empty", text: "" } };
  }
  return unknownReading(screen);
}

/**
 * A box whose CLI draws no suggestion: empty, or holding nothing but one of
 * its placeholders drawn in SGR 90 (palette 8), and typed otherwise. Words
 * that only read like a placeholder, in any other colour, are typed.
 */
function readPlaceholderBox<S extends StyledScreen>(
  screen: S,
  box: BoxRow[],
  rule: CompiledPromptRule
): Reading<S> {
  const visible = box.flatMap((row) => row.cells.filter((cell) => !isBlank(cell)));
  if (visible.length === 0) {
    // As the dim reading has it: a box that always shows a placeholder holds something undrawn.
    return rule.emptyShowsPlaceholder
      ? unknownReading(screen)
      : { inputLine: { state: "empty", text: "" }, screen, box, styled: new Set() };
  }
  const text = boxText(box, () => true);
  if (
    visible.every((cell) => cell.fg === BRIGHT_BLACK) &&
    rule.placeholders.some((pattern) => pattern.test(text))
  ) {
    return { inputLine: { state: "empty", text: "" }, screen, box, styled: new Set(visible) };
  }
  return { inputLine: bounded("typed", text), screen, box, styled: new Set() };
}

function bounded(state: "typed" | "suggestion", text: string): TerminalInputLine {
  const chars = Array.from(text);
  return chars.length <= INPUT_LINE_TEXT_MAX_CHARS
    ? { state, text }
    : { state, text: chars.slice(0, INPUT_LINE_TEXT_MAX_CHARS).join(""), truncated: true };
}

function rebuild(screen: ScreenRows, rows: readonly string[]): string {
  return screen.prefix + rows.join("\n");
}

export interface InputLineObservation {
  inputLine: TerminalInputLine;
  /**
   * The serialized screen with a suggestion marked in place as plain text
   * (`❯ [suggested by Claude Code: open the PR]`), for a read that strips
   * ANSI; the input unchanged when the box holds none. Never for a raw read,
   * which stays byte-faithful.
   */
  marked: string;
}

/**
 * Everything typed in the input box of `serialized`, uncut (#18300), or null
 * when the box can't be found or holds nothing typed. Rows the box wrapped
 * onto are joined with a newline and lose their indent, so this is the text
 * as drawn, not the bytes that produced it.
 */
export function readTypedComposer(
  serialized: string,
  rule: AgentInputSuggestionConfig | undefined
): string | null {
  const reading = read(serialized, rule);
  if (reading.inputLine.state !== "typed" || reading.box === null) return null;
  return boxText(reading.box, (cell) => !reading.styled.has(cell));
}

/** Read the input box of `serialized` by `rule`; with no rule the box reads as `unknown`. */
export function observeInputLine(
  serialized: string,
  rule: AgentInputSuggestionConfig | undefined
): InputLineObservation {
  const reading = read(serialized, rule);
  if (reading.inputLine.state !== "suggestion" || reading.screen === null || rule === undefined) {
    return { inputLine: reading.inputLine, marked: serialized };
  }
  // The whole mark goes on the prompt row and the rows the suggestion wrapped
  // onto are emptied, so no cut of the tail can keep its words without it.
  const box = reading.box!;
  const rows = [...reading.screen.rows];
  for (const row of box.slice(1)) {
    rows[row.row] = removeCells(
      rows[row.row]!,
      row.cells.filter((cell) => reading.styled.has(cell))
    );
  }
  const first = box[0]!;
  const styled = first.cells.filter((cell) => reading.styled.has(cell));
  // Every cell taken out sits at or after the first, so its offset holds.
  const row = rows[first.row]!;
  const at = styled[0]?.start ?? row.replace(/\r$/, "").length;
  const mark = `[suggested by ${rule.label}: ${reading.suggestion!.replace(/\n/g, " ")}]`;
  const kept = removeCells(row, styled);
  rows[first.row] = kept.slice(0, at) + mark + kept.slice(at);
  return { inputLine: reading.inputLine, marked: rebuild(reading.screen, rows) };
}

export interface InputBoxScreen {
  /** The rows on view as plain text: cursor moves as spaces, styling and line ends dropped. */
  rows: string[];
  /**
   * The first row below the input box's bottom edge, or null when `rule` finds
   * no box. Rows from here on are drawn under the box, which reading the box
   * itself never looks at.
   */
  belowBox: number | null;
}

/** The rows on view of `serialized`, and where the input box `rule` finds there ends. */
export function readInputBoxScreen(
  serialized: string,
  rule: AgentInputSuggestionConfig | undefined
): InputBoxScreen {
  const screen = readRows(serialized);
  const box = rule === undefined ? null : findBox(screen, compile(rule));
  return {
    rows: screen.rows.map((_, i) => screen.plain(i).trimEnd()),
    // A box's last row is its last content row, with its closing edge under it.
    belowBox: box === null ? null : box[box.length - 1]!.row + 2,
  };
}

/**
 * The serialized screen with the input box's suggestion taken out, for a
 * reader that wants only what is on screen for certain (Canopy). By `rule`
 * when the box is found, which also takes a painted cursor's first cell;
 * otherwise every dim run on the last row that opens with a prompt glyph, the
 * generic drop every other agent keeps.
 */
export function dropInputSuggestion(serialized: string, rule?: AgentInputSuggestionConfig): string {
  // An editor draws no suggestion, so nothing on its screen is one to drop.
  if (rule?.frame === "editor") return serialized;
  const reading = read(serialized, rule);
  if (reading.box !== null && reading.screen !== null) {
    const rows = [...reading.screen.rows];
    for (const box of [...reading.box].reverse()) {
      const drop = box.cells.filter((cell) => reading.styled.has(cell));
      rows[box.row] = removeCells(rows[box.row]!, drop);
    }
    return rebuild(reading.screen, rows);
  }
  const screen = reading.screen ?? readRows(serialized);
  for (let i = screen.rows.length - 1; i >= 0; i--) {
    if (!GENERIC_PROMPT_ROW.test(screen.plain(i))) continue;
    const rows = [...screen.rows];
    rows[i] = removeCells(
      rows[i]!,
      screen.read(i).cells.filter((cell) => cell.dim)
    );
    return rebuild(screen, rows);
  }
  return serialized;
}

/** What stands in for a row a suggestion wrapped onto: a box edge, which holds no words. */
const WRAPPED_ROW = "│";

/**
 * The input row of `screen` when its box draws a suggestion, and the rows the
 * suggestion is on, by index, as plain text without it (#18581): the input row keeps its glyph, and a row it wrapped onto
 * becomes a bare box edge rather than a blank, so a reader that counts the rows
 * drawn from the bottom reaches no further up for it. Null unless the box is
 * found and holds nothing but a suggestion, so a placeholder, a draft and a
 * hint beside one stay as they are.
 */
export function rowsWithoutSuggestion(
  screen: StyledScreen,
  rule: AgentInputSuggestionConfig
): { inputRow: number; rows: Map<number, string> } | null {
  const { inputLine, box, styled } = readScreen(screen, rule);
  if (inputLine.state !== "suggestion" || box === null) return null;
  const [input, ...wrapped] = box;
  const glyph = plainOf(screen.read(input!.row).cells.filter((cell) => !styled.has(cell)));
  const rows = new Map([[input!.row, glyph]]);
  for (const { row, cells } of wrapped) {
    if (cells.some((cell) => !isBlank(cell))) rows.set(row, WRAPPED_ROW);
  }
  return { inputRow: input!.row, rows };
}

/** `row` without the text of `cells`, keeping every escape sequence around them. */
function removeCells(row: string, cells: readonly Cell[]): string {
  const sorted = cells.filter((cell) => cell.end > cell.start).sort((a, b) => b.start - a.start);
  let out = row;
  for (const cell of sorted) out = out.slice(0, cell.start) + out.slice(cell.end);
  return out;
}

/** The suggestion rule an agent declares, by the id a terminal reports for it. */
export function inputSuggestionRuleFor(
  agentId: string | null | undefined
): AgentInputSuggestionConfig | undefined {
  if (agentId === null || agentId === undefined) return undefined;
  return getEffectiveAgentConfig(agentId)?.inputSuggestion;
}

/**
 * The rule a reading that acts on the box is taken by: a prompt box's only.
 * An `editor` frame (#18476) is placed by its rules and its drawn cursor, which
 * an extension's own editor drawn under the CLI's also has, so it is published
 * for status but never releases a held Enter, delivers an answer or admits a
 * close: those read such a box as a CLI without a rule.
 */
export function promptBoxRuleFor(
  agentId: string | null | undefined
): AgentPromptBoxConfig | undefined {
  const rule = inputSuggestionRuleFor(agentId);
  return rule?.frame === "editor" ? undefined : rule;
}

/**
 * The MCP terminal reads' capture (`terminal.getOutput`, `terminal.getStatus`
 * on both surfaces): the tail as `tailCapturedOutput` gives it, with a
 * suggestion marked in place on a plain-text read, and what the input box
 * holds. The box is read off the whole screen, so it is reported even when the
 * tail is cut above it.
 */
export function captureTerminalTail(
  serialized: string,
  maxLines: number,
  stripAnsi: boolean,
  agentId: string | null | undefined
): { content: string; lineCount: number; truncated: boolean; inputLine: TerminalInputLine } {
  const { inputLine, marked } = observeInputLine(serialized, inputSuggestionRuleFor(agentId));
  return {
    ...tailCapturedOutput(stripAnsi ? marked : serialized, maxLines, stripAnsi),
    inputLine,
  };
}
