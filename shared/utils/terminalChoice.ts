/**
 * The keys that move a CLI's highlighted option onto the one labelled
 * `label`, then confirm it, planned from the terminal's visible text.
 *
 * Agent CLIs draw a selection list as one option per row with a marker on the
 * highlighted one (`❯ No, exit`, `› 1. Trust and continue`, `> Yes, I trust
 * this folder`). Which option is highlighted differs between CLIs, so a model
 * that presses Enter on every trust dialog exits the one whose default is
 * "No". Rows indented deeper than an option are wrapped descriptions and are
 * not counted as steps.
 */

const HIGHLIGHT_MARKER = /^\s*[❯›>▶➜→●]\s*/;
const OPTION_PREFIX = /^\s*(?:[❯›>▶➜→●]\s*)?(?:\d+[.)]\s*)?/;

const BOX_LEFT = /^\s*[│┃║]/;
const BOX_RIGHT = /\s*[│┃║]\s*$/;

/** Rows within this distance of the label are searched for the highlight. */
const MAX_LIST_ROWS = 12;
/**
 * A rule or a box's corner drawn at the left edge: a dialog's frame, above
 * which its question doesn't go on. Indented, it is part of what is asked (a
 * divider inside a heredoc), so it never ends the question.
 */
const DIALOG_EDGE = /^ ?(?:[╭┌╔╰└╚]|[─━═]{8,})/;

/**
 * `question` is the dialog the keys were planned on, as text that doesn't
 * change when only its highlight moves: an answer checks it is still the same
 * question before each key it presses.
 */
export type ChoicePlan =
  | { ok: true; keys: string[]; question: string }
  | { ok: false; reason: string };

function indentOf(row: string): number {
  const marker = HIGHLIGHT_MARKER.exec(row);
  const body = marker ? row.slice(marker[0].length) : row;
  return row.length - body.trimStart().length;
}

/**
 * A row with the frame of a boxed dialog taken off — Gemini CLI draws its
 * choices inside `│ … │` — so the option text and its indent are measured
 * from inside the box, the same as an unframed list. A row framed on one side
 * only is left alone.
 */
function unframe(row: string): string {
  // Both sides, or it is not a frame: a tree or a quote can start a row with `│`.
  if (!BOX_LEFT.test(row) || !BOX_RIGHT.test(row)) return row;
  return row.replace(BOX_LEFT, "").replace(BOX_RIGHT, "");
}

/**
 * The question a list asks, from the dialog's frame (or the top of what was
 * read) through row `last`, each row as `shown` makes it. Rows are kept as
 * drawn, since a command's text and indentation are what is being approved;
 * `shown` takes off only the highlight. Moving the highlight leaves it the
 * same; a different command, prompt or option makes it differ. Rows after the
 * list's block, which a blank row ends (key hints, task lists, status), never
 * count, since they can change while the question doesn't.
 *
 * The frame is found on the rows as drawn (`raw`), not unframed `lines`: a
 * divider inside a boxed command is the box's content, never its edge.
 */
function questionText(
  raw: readonly string[],
  lines: readonly string[],
  last: number,
  shown: (row: string, i: number) => string
): string {
  let top = last;
  while (top > 0 && !DIALOG_EDGE.test(raw[top - 1]!)) top--;
  return lines
    .slice(top, last + 1)
    .map((row, k) => shown(row, top + k).trimEnd())
    .join("\n");
}

/** The highlight's marker blanked to spaces, so the row reads as its neighbours are drawn. */
function unhighlighted(row: string): string {
  return row.replace(HIGHLIGHT_MARKER, (marker) => marker.replace(/[^\s]/, " "));
}

/**
 * The options between the highlighted row and `target`, both numbered in
 * the same column of one block of rows, when the rows numbered in turn from
 * one to the other reach `target` in its turn; null otherwise. A number drawn
 * in another column, or out of turn, is wrapped or quoted text, and a row
 * past a blank one is outside the dialog, however it is numbered.
 */
function numberedSteps(rows: (i: number) => string, cursor: number, target: number): number | null {
  const start = optionNumber(rows(cursor));
  const column = numberColumn(rows(cursor));
  if (start === null || numberColumn(rows(target)) !== column) return null;
  const dir = target > cursor ? 1 : -1;
  let expected = start + dir;
  let steps = 0;
  for (let i = cursor + dir; i !== target + dir; i += dir) {
    if (rows(i).trim() === "") return null;
    const n = numberAt(rows(i), column);
    if (n !== expected) {
      if (i === target) return null;
      continue;
    }
    expected += dir;
    steps++;
  }
  return steps;
}

export function planChoice(screen: string, label: string): ChoicePlan {
  const wanted = label.trim().toLowerCase();
  if (wanted.length === 0) return { ok: false, reason: "The option label is empty." };
  const raw = screen.split("\n");
  const lines = raw.map(unframe);
  const rows = (i: number): string => lines[i] ?? "";

  // An option row starts with its label, after any marker or number; a
  // heading, a description or echoed text that merely contains it does not.
  // A description column after a wide gap is not part of the label.
  const optionText = (i: number) =>
    (
      rows(i)
        .replace(OPTION_PREFIX, "")
        .trim()
        .split(/\s{2,}/)[0] ?? ""
    ).toLowerCase();
  const candidates: number[] = [];
  for (let i = 0; i < lines.length; i++) if (optionText(i).startsWith(wanted)) candidates.push(i);
  if (candidates.length === 0) {
    return { ok: false, reason: `No option "${label}" is on the screen.` };
  }
  // The newest dialog is the last one drawn, so the last exact label wins;
  // a label that only prefixes two rows of that list is ambiguous.
  const exact = candidates.filter((i) => optionText(i) === wanted);
  let target: number;
  if (exact.length > 0) {
    target = exact[exact.length - 1]!;
  } else {
    const last = candidates[candidates.length - 1]!;
    const inList = candidates.filter((i) => last - i <= MAX_LIST_ROWS);
    if (inList.length > 1) {
      return { ok: false, reason: `More than one option matches "${label}"; use its full label.` };
    }
    target = last;
  }

  let cursor = -1;
  for (let distance = 0; distance <= MAX_LIST_ROWS && cursor === -1; distance++) {
    for (const i of [target - distance, target + distance]) {
      if (i >= 0 && i < lines.length && HIGHLIGHT_MARKER.test(rows(i))) {
        cursor = i;
        break;
      }
    }
  }
  if (cursor === -1) {
    return { ok: false, reason: "No highlighted option is visible near that label." };
  }

  // Option rows start where the highlighted row's text does; deeper rows are
  // a wrapped description of the option above them.
  const optionIndent = indentOf(rows(cursor));
  const isOption = (i: number) =>
    rows(i).trim().length > 0 && indentOf(rows(i)) <= optionIndent + 1;
  const [from, to] = cursor < target ? [cursor + 1, target] : [target, cursor - 1];
  let steps = 0;
  for (let i = from; i <= to; i++) if (isOption(i)) steps++;
  // An option the CLI wrapped at the pane's edge goes on at the left margin,
  // where it reads as an option of its own (#18324). When the numbered rows
  // from the highlight to the label count by one each, they are the steps.
  steps = numberedSteps(rows, cursor, target) ?? steps;

  const move = cursor < target ? "Down" : "Up";
  let last = target;
  while (last < lines.length - 1 && rows(last + 1).trim() !== "") last++;
  // Options are the rows that start where the highlighted one's text does,
  // wherever the highlight is; a heading or a command drawn at another indent
  // is kept as drawn.
  // A dialog the strict parser reads knows its option rows; any other list
  // only has its highlighted row told apart, so only that row's marker goes.
  const strict = readChoiceList(raw, true);
  // Only when it is this very list: an older dialog above can offer the label too.
  const question =
    strict?.rows.includes(target) && strict.rows[strict.cursor] === cursor
      ? strict.question
      : questionText(raw, lines, last, (row, i) => (i === cursor ? unhighlighted(row) : row));
  return { ok: true, keys: [...Array<string>(steps).fill(move), "Enter"], question };
}

const NUMBERED_OPTION = /^\s*(?:[❯›>▶➜→●]\s*)?(\d+)[.)]\s+/;
/** The highlight a dialog draws; `>` is left out, since quotes and composers open rows with it. */
const DIALOG_HIGHLIGHT = /^\s*[❯›▶➜→●]\s*\d+[.)]\s+/;
/** A composer sits between full-width rules; a dialog's options never touch one. */
const HORIZONTAL_RULE = /^\s*[─━]{8,}\s*$/;
/** A highlighted row with text after its marker, numbered or not. */
const DIALOG_HIGHLIGHT_ROW = /^\s*[❯›▶➜→●]\s*\S/;
/** The key hint a dialog draws under its options ("Esc to cancel", "Press enter to confirm"). */
const KEY_HINT = /\b(?:enter|esc)\b/i;
/**
 * The highlights `endsOnDrawnChoiceDialog` reads under a key hint, with the
 * ASCII `>` a Windows console draws Claude's in place of `❯`. Without a hint
 * under it, a quote or an input row can take that shape.
 */
const HINTED_HIGHLIGHT = /^\s*[❯›▶➜→●>]\s*\d+[.)]\s+/;
const HINTED_HIGHLIGHT_ROW = /^\s*[❯›▶➜→●>]\s*\S/;
const HINT_VERB = /\b(?:confirm|cancel|select)\b/i;

/** The selection list a screen is asking about right now, as `parseChoiceList` reads it. */
export interface ChoiceList {
  /** Option labels top to bottom, as drawn (the first row of a wrapped one). */
  labels: string[];
  /** Index into `labels` of the highlighted option. */
  cursor: number;
  /** What it asks, the same wherever its highlight is; see `questionText`. */
  question: string;
  /** The screen row each label is drawn on. */
  rows: number[];
}

function labelOf(row: string): string {
  return (
    row
      .replace(OPTION_PREFIX, "")
      .trim()
      .split(/\s{2,}/)[0] ?? ""
  ).trim();
}

function optionNumber(row: string): number | null {
  const match = NUMBERED_OPTION.exec(row);
  return match ? Number(match[1]) : null;
}

/** The column a numbered row's number starts in, past any highlight. */
function numberColumn(row: string): number | null {
  const match = NUMBERED_OPTION.exec(row);
  return match ? match[0].indexOf(match[1]!) : null;
}

/**
 * `row`'s option number when it is drawn in `column`, where the list's
 * options are. A CLI that wraps a long option to the left margin (#18324) can
 * start the wrapped text with a number, which is no option.
 */
function numberAt(row: string, column: number | null): number | null {
  return numberColumn(row) === column ? optionNumber(row) : null;
}

/**
 * The numbered dialog the screen ends on, or null when the screen isn't
 * plainly asking one. Stricter than `planChoice` on purpose: it backs answers
 * from a device that sends only a label, so anything that could be a
 * composer, a quote or ordinary output reads as no list at all.
 *
 * - The lowest highlighted row is the current surface, and it must be a
 *   numbered option drawn with a dialog's highlight. The input box, an
 *   unnumbered list and a quote never are, and an older dialog above them is
 *   not offered.
 * - The options are the consecutively numbered rows of the block of rows
 *   around it; rows between them are wraps or descriptions, never steps.
 * - A rule in that block means a composer, and a numbered row below it a
 *   newer list with no highlight drawn yet.
 * - A dialog says how to answer it ("Esc to cancel"); a screen without that
 *   hint under the list isn't one.
 * - Two options with the same label can't be told apart, so neither is offered.
 * - `footers`, the screen's own CLI's (`choiceDialogFooterPatterns`), also
 *   admit a list highlighted with a bare `>` that its footer closes, as
 *   `readFooteredList` reads it (#18324).
 */
export function parseChoiceList(
  screen: string,
  footers: readonly RegExp[] = []
): ChoiceList | null {
  const lines = screen.split("\n");
  return readChoiceList(lines, true) ?? readFooteredList(lines, footers);
}

/**
 * Whether the bottom of a screen is a numbered selection dialog by
 * `parseChoiceList`'s structure, without its key hint: a short pane can crop
 * the hint, and a classifier that only has to keep text out of a selector
 * should not need it (#14475). Blank rows must be kept, as they bound the list.
 */
export function endsOnChoiceDialog(lines: readonly string[]): boolean {
  return readChoiceList(lines, false) !== null;
}

/**
 * Whether the bottom of a screen is a select dialog its CLI marks with a
 * footer of its own (#16209), for options that carry no numbers
 * (`❯ Keep auto (1m tokens)`), which `endsOnChoiceDialog` can't tell from a
 * composer or a quote. The footer must be the last row drawn, and the block
 * of rows it closes must hold a highlighted row and no rule, so a footer
 * quoted in prose or left above a newer composer never counts.
 */
export function endsOnFooteredChoice(
  rawLines: readonly string[],
  footers: readonly RegExp[]
): boolean {
  if (footers.length === 0) return false;
  const lines = rawLines.map(unframe);
  let bottom = lines.length - 1;
  while (bottom >= 0 && lines[bottom]!.trim() === "") bottom--;
  if (bottom < 1 || !footers.some((footer) => footer.test(lines[bottom]!))) return false;
  let top = bottom;
  while (top > 0 && lines[top - 1]!.trim() !== "") top--;
  let highlighted = false;
  for (let i = top; i < bottom; i++) {
    if (HORIZONTAL_RULE.test(lines[i]!)) return false;
    if (DIALOG_HIGHLIGHT_ROW.test(lines[i]!)) highlighted = true;
  }
  return highlighted;
}

/**
 * Whether the bottom of a screen is a numbered dialog closed by a footer of
 * its CLI's own, as `readFooteredList` reads it (#18324).
 */
export function endsOnFooteredList(
  rawLines: readonly string[],
  footers: readonly RegExp[]
): boolean {
  return readFooteredList(rawLines, footers) !== null;
}

/**
 * The numbered dialog at the bottom of a screen whose CLI closes it with a
 * footer of its own (#18324). Antigravity highlights an option with a bare
 * `>`, which a quote or an input row can open with too, so the footer is the
 * dialog's proof: it must be the last row drawn, or sit right over one
 * status row that names a key and what it does (agy's "esc to cancel"). A
 * row between them can't be told from newer output, so none may be. Blank rows may part it from the list above, whose block must reach
 * that gap and hold exactly one highlighted option. Anything else under the
 * list, such as newer output, or a footer quoted in prose or typed into a
 * composer, never counts.
 */
function readFooteredList(
  rawLines: readonly string[],
  footers: readonly RegExp[]
): ChoiceList | null {
  if (footers.length === 0) return null;
  const lines = rawLines.map(unframe);
  const isFooter = (row: string) => footers.some((footer) => footer.test(row));
  let footer = lines.length - 1;
  while (footer >= 0 && lines[footer]!.trim() === "") footer--;
  if (footer < 0) return null;
  // The footer is checked first, since one can name its keys too ("enter Select").
  if (!isFooter(lines[footer]!)) {
    const status = lines[footer]!;
    if (!KEY_HINT.test(status) || !HINT_VERB.test(status) || optionNumber(status) !== null) {
      return null;
    }
    footer--;
    if (footer < 0 || !isFooter(lines[footer]!)) return null;
  }
  let listEnd = footer;
  while (listEnd > 0 && lines[listEnd - 1]!.trim() === "") listEnd--;
  if (listEnd === 0) return null;
  const list = readChoiceList(rawLines.slice(0, listEnd), false, HINTED_HIGHLIGHT, true);
  if (list === null) return null;
  if (lines.slice(list.rows[list.cursor]!, listEnd).some((row) => row.trim() === "")) return null;
  // A quoted list marks every row; a dialog marks the one its cursor is on.
  const highlighted = list.rows.filter((i) => HIGHLIGHT_MARKER.test(lines[i]!));
  return highlighted.length === 1 ? list : null;
}

/**
 * Whether the last thing drawn on a screen is a numbered selection list with
 * a note of its CLI's own under it (#18167): the note is the last paragraph,
 * its rows joined by single spaces so any wrap width reads the same, and the
 * block right above it, past blank rows only, is the list. A note quoted in
 * prose, or one with other output between it and a list, never counts.
 */
export function endsOnNotedChoice(rawLines: readonly string[], notes: readonly RegExp[]): boolean {
  if (notes.length === 0) return false;
  const lines = rawLines.map(unframe);
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  let noteTop = end;
  while (noteTop > 0 && lines[noteTop - 1]!.trim() !== "") noteTop--;
  if (noteTop === end) return false;
  const note = lines
    .slice(noteTop, end)
    .map((row) => row.trim())
    .join(" ");
  if (!notes.some((pattern) => pattern.test(note))) return false;
  let listEnd = noteTop;
  while (listEnd > 0 && lines[listEnd - 1]!.trim() === "") listEnd--;
  if (listEnd === noteTop) return false;
  const list = readChoiceList(lines.slice(0, listEnd), false);
  if (list === null) return false;
  // The list's own block must run down to the gap over the note.
  return lines.slice(list.rows[list.cursor]!, listEnd).every((row) => row.trim() !== "");
}

/**
 * Whether the last rows drawn on a screen are a selection dialog, however
 * many blank rows lie under them (#18014). A pane whose content stops short of
 * its bottom, as a freshly started agent's trust prompt does, leaves the
 * bottom rows a classifier reads blank. Stricter than `endsOnChoiceDialog`, so
 * a dialog left above later output never counts: under the option block there
 * may be only blank rows and key hints ("Enter to confirm · Esc to cancel").
 * The block is a numbered list, an unnumbered one with a highlighted row and a
 * hint that names its keys, or one closed by a footer of its CLI's own.
 */
export function endsOnDrawnChoiceDialog(
  rawLines: readonly string[],
  footers: readonly RegExp[] = []
): boolean {
  const lines = rawLines.map(unframe);
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  if (end === 0) return false;
  if (endsOnFooteredChoice(lines.slice(0, end), footers)) return true;
  if (readFooteredList(lines.slice(0, end), footers) !== null) return true;

  let bottom = end - 1;
  let hinted = false;
  let named = false;
  // An option can name a key too ("3. No, and tell Claude what to do differently (esc)").
  const isHint = (row: string) => KEY_HINT.test(row) && optionNumber(row) === null;
  while (bottom >= 0 && (lines[bottom]!.trim() === "" || isHint(lines[bottom]!))) {
    if (lines[bottom]!.trim() !== "") hinted = true;
    if (HINT_VERB.test(lines[bottom]!)) named = true;
    bottom--;
  }
  if (bottom < 1) return false;
  let top = bottom;
  while (top > 0 && lines[top - 1]!.trim() !== "") top--;
  const block = lines.slice(top, bottom + 1);
  if (block.some((row) => HORIZONTAL_RULE.test(row))) return false;

  const above = lines.slice(0, bottom + 1);
  const numbered = readChoiceList(above, false, hinted ? HINTED_HIGHLIGHT : DIALOG_HIGHLIGHT);
  if (numbered !== null) return numbered.rows[0]! >= top;
  return named && block.length >= 2 && block.some((row) => HINTED_HIGHLIGHT_ROW.test(row));
}

/**
 * With `aligned`, only rows numbered in the highlighted option's column, in
 * turn, are options; a list whose options can start anywhere (Codex draws the
 * others left of the highlight) is read without it.
 */
function readChoiceList(
  rawLines: readonly string[],
  requireHint: boolean,
  highlight: RegExp = DIALOG_HIGHLIGHT,
  aligned = false
): ChoiceList | null {
  const lines = rawLines.map(unframe);
  let cursor = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (HIGHLIGHT_MARKER.test(lines[i]!)) {
      cursor = i;
      break;
    }
  }
  if (cursor === -1 || !highlight.test(lines[cursor]!)) return null;

  let top = cursor;
  while (top > 0 && lines[top - 1]!.trim() !== "") top--;
  let bottom = cursor;
  while (bottom < lines.length - 1 && lines[bottom + 1]!.trim() !== "") bottom++;
  for (let i = top; i <= bottom; i++) if (HORIZONTAL_RULE.test(lines[i]!)) return null;

  const cursorNumber = optionNumber(lines[cursor]!)!;
  const column = numberColumn(lines[cursor]!);
  const numbered = (row: string) => (aligned ? numberAt(row, column) : optionNumber(row));
  const rows = [cursor];
  let expected = cursorNumber - 1;
  // Under a footer, a number out of turn in the options' column is an
  // option's wrapped text, not the edge of the list.
  for (let i = cursor - 1; i >= top && expected >= 0; i--) {
    const n = numbered(lines[i]!);
    if (n === null || (aligned && n !== expected)) continue;
    if (n !== expected) break;
    rows.unshift(i);
    expected--;
  }
  expected = cursorNumber + 1;
  for (let i = cursor + 1; i <= bottom; i++) {
    const n = numbered(lines[i]!);
    if (n === null || (aligned && n !== expected)) continue;
    if (n !== expected) return null;
    rows.push(i);
    expected++;
  }
  for (let i = bottom + 1; i < lines.length; i++) {
    if (numbered(lines[i]!) !== null) return null;
  }
  if (rows.length < 2) return null;

  const hinted = lines.slice(cursor + 1).some((row) => KEY_HINT.test(row) && HINT_VERB.test(row));
  if (requireHint && !hinted) return null;

  const labels = rows.map((i) => labelOf(lines[i]!));
  const folded = labels.map((label) => label.toLowerCase());
  if (labels.some((label) => label === "") || new Set(folded).size !== folded.length) return null;
  return {
    labels,
    cursor: rows.indexOf(cursor),
    // Through the block's end, so the last option's wrapped rows count too.
    question: questionText(rawLines, lines, bottom, (row, i) =>
      i >= rows[0]! ? row.replace(HIGHLIGHT_MARKER, "").trim() : row
    ),
    rows,
  };
}

/**
 * The labels as they reached the asker, after `shown`: a paired device is sent
 * them with secrets redacted. Two options that read the same once shown can't
 * be told apart by the asker, so the list is null, as for a raw duplicate.
 */
function shownLabels(list: ChoiceList, shown: (label: string) => string): string[] | null {
  const labels = list.labels.map(shown);
  const folded = labels.map((label) => label.trim().toLowerCase());
  return new Set(folded).size === folded.length ? labels : null;
}

/**
 * The labels a remote page offers as one-key answers: the current list's, or
 * none. `shown` is how each label is sent, and `footers` the screen's CLI's
 * own; `planListedChoice` must be given the same to answer them.
 */
export function listChoices(
  screen: string,
  shown: (label: string) => string = (text) => text,
  footers: readonly RegExp[] = []
): string[] {
  const list = parseChoiceList(screen, footers);
  return (list && shownLabels(list, shown)) ?? [];
}

/**
 * `planChoice` for a caller that may only pick from the current list: the
 * label must be one of `parseChoiceList`'s, whole, and the keys move from its
 * highlight to that very option. The label is matched as `shown` sent it,
 * while the keys come from the list as drawn.
 */
export function planListedChoice(
  screen: string,
  label: string,
  shown: (label: string) => string = (text) => text,
  footers: readonly RegExp[] = []
): ChoicePlan {
  const list = parseChoiceList(screen, footers);
  if (!list) return { ok: false, reason: "No list of options is on the screen." };
  const labels = shownLabels(list, shown);
  if (!labels) {
    return {
      ok: false,
      reason: "Two options on the screen read the same as shown, so neither can be picked.",
    };
  }
  const wanted = label.trim().toLowerCase();
  const index = labels.findIndex((option) => option.trim().toLowerCase() === wanted);
  if (index === -1) return { ok: false, reason: `No option "${label}" is on the screen.` };
  const steps = index - list.cursor;
  const move = steps > 0 ? "Down" : "Up";
  return {
    ok: true,
    keys: [...Array<string>(Math.abs(steps)).fill(move), "Enter"],
    question: list.question,
  };
}
