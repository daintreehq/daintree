import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import { stripAnsi } from "./AgentPatternDetector.js";
import { COMPOSER_FRAME_ROW, DEFAULT_PROMPT_PATTERNS } from "./PromptDetector.js";
import { buildPromptPatterns, compilePatterns } from "./terminalActivityPatterns.js";

/** What an agent's own input row looks like, from its registry entry. */
export interface InputRowShape {
  promptPatterns: readonly RegExp[];
  /**
   * The first row of its input box as its `inputSuggestion` rule draws it
   * between rules, read only on the row a frame holds: a CLI whose prompt
   * patterns stop at a bare glyph can still be seen at a box with something in
   * it (#18315).
   */
  framedPromptPatterns: readonly RegExp[];
  /** The agent's own prompt hints, never the universal approval hints merged in beside them. */
  hintPatterns: readonly RegExp[];
  /** Text its empty input row shows in place of a draft (`inputSuggestion.placeholderPatterns`). */
  placeholderPatterns: readonly RegExp[];
  /** The agent declares its prompt; otherwise only the bare glyphs any prompt opens with are known. */
  declared: boolean;
  /** A shell prompt with the agent's own command typed after it: the line that started the run. */
  launchLine: RegExp | null;
}

/**
 * A shell prompt's glyph (never a percentage) with the agent's own command
 * after it, in the forms the launcher writes it: a bare word, a path, quoted
 * or with escaped spaces, PowerShell's `& '…'`, behind variable assignments.
 */
function launchLineFor(command: string | undefined): RegExp | null {
  if (command === undefined || command.trim() === "") return null;
  const escaped = command.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|[^\\d])[$%#❯›>]\\s+(?:&\\s+)?(?:\\w+=\\S*\\s+)*` +
      `(?:['"][^'"]*[\\\\/]|['"]|(?:\\\\.|[^\\s'"\\\\])*[\\\\/])?` +
      `${escaped}(?:\\.(?:cmd|exe|bat|com|ps1))?(?:['"\\s]|$)`,
    "i"
  );
}

/** The agent's input row as its registry entry declares it. */
export function inputRowShapeFor(agentId: string | undefined): InputRowShape {
  const config = agentId === undefined ? undefined : getEffectiveAgentConfig(agentId);
  const detection = config?.detection;
  const launchLine = launchLineFor(config?.command);
  const promptPatterns = buildPromptPatterns(detection, agentId);
  if (promptPatterns === undefined) {
    return {
      promptPatterns: DEFAULT_PROMPT_PATTERNS,
      framedPromptPatterns: [],
      hintPatterns: [],
      placeholderPatterns: [],
      declared: false,
      launchLine,
    };
  }
  const box = config?.inputSuggestion?.frame === "editor" ? undefined : config?.inputSuggestion;
  return {
    promptPatterns,
    framedPromptPatterns:
      box === undefined || box.frame === "band"
        ? []
        : compilePatterns([box.promptRowPattern], agentId, "input box"),
    hintPatterns: compilePatterns(detection?.promptHintPatterns ?? [], agentId, "prompt hint"),
    placeholderPatterns: compilePatterns(
      box?.placeholderPatterns ?? [],
      agentId,
      "input placeholder"
    ),
    declared: true,
    launchLine,
  };
}

const LEFT_BOX_EDGE = /^\s*[│┃]/;
const RIGHT_BOX_EDGE = /[│┃]\s*$/;

interface PromptRow {
  /** The row from where its prompt starts. */
  fromPrompt: string;
  /** What follows the prompt, its box edge aside. */
  typed: string;
  boxed: boolean;
}

/**
 * The prompt that opens `row`, its box edges aside, or undefined when none
 * does. A pattern that draws the edge itself is matched on the row as drawn.
 */
function promptRow(row: string, patterns: readonly RegExp[]): PromptRow | undefined {
  const inner = row.replace(LEFT_BOX_EDGE, "");
  const boxed = inner !== row;
  for (const candidate of boxed ? [row, inner] : [row]) {
    for (const pattern of patterns) {
      const match = candidate.match(pattern);
      if (match?.index === undefined || match[0].trim() === "") continue;
      if (candidate.slice(0, match.index).trim() !== "") continue;
      return {
        fromPrompt: candidate.slice(match.index).replace(RIGHT_BOX_EDGE, "").trim(),
        typed: candidate
          .slice(match.index + match[0].length)
          .replace(RIGHT_BOX_EDGE, "")
          .trim(),
        boxed,
      };
    }
  }
  return undefined;
}

/** Nothing but blank space or box edges. */
function isBlankRow(row: string | undefined): boolean {
  return row === undefined || row.replace(/[│┃]/g, "").trim() === "";
}

/**
 * How plainly a settled screen shows the agent's own input row (#18018), the
 * evidence that a run has drawn its prompt: `"empty"` when the row holds
 * nothing typed, or only its placeholder (declared, or the agent's own hint
 * taking up the whole row), with nothing under it a draft could run on to;
 * `"drawn"` when it is there with something in it (a draft, a suggestion)
 * between the agent's rules, or with the agent's own hint on its boxed row or
 * in the chrome under it; null when nothing on screen is the agent's. A CLI
 * that has drawn nothing yet leaves a blank screen, or the shell line that
 * started it (its own command after a prompt glyph) under everything else, so
 * neither is evidence, and nothing above that line is read: a bare shell
 * prompt in the history, or a frame the last agent left. Without a frame,
 * only the lowest prompt-like row is read. An agent that declares no prompt
 * is taken at anything else it draws, as a prompt it can't be read for.
 */
export function readInputRow(
  lines: readonly string[],
  shape: InputRowShape
): "empty" | "drawn" | null {
  const clean = lines.map((line) => stripAnsi(line));
  let end = clean.length;
  while (end > 0 && clean[end - 1]!.trim() === "") end--;
  if (end === 0) return null;

  const isWholeHint = (text: string) =>
    text !== "" &&
    shape.hintPatterns.some((pattern) => {
      const match = text.match(pattern);
      return match?.index === 0 && match[0].length === text.length;
    });
  const holdsNothing = (prompt: PromptRow) =>
    prompt.typed === "" ||
    shape.placeholderPatterns.some((pattern) => pattern.test(prompt.typed)) ||
    isWholeHint(prompt.typed) ||
    isWholeHint(prompt.fromPrompt);
  const hasHint = (text: string) => shape.hintPatterns.some((pattern) => pattern.test(text));

  // The agent's own rules above and below a single row: no shell line is framed.
  let framed: "empty" | "drawn" | null = null;
  let bottom = end - 1;
  while (bottom >= 0 && !COMPOSER_FRAME_ROW.test(clean[bottom]!)) bottom--;
  if (bottom >= 2 && COMPOSER_FRAME_ROW.test(clean[bottom - 2]!)) {
    const row = clean[bottom - 1]!;
    const prompt =
      promptRow(row, shape.promptPatterns) ?? promptRow(row, shape.framedPromptPatterns);
    if (prompt !== undefined) framed = holdsNothing(prompt) ? "empty" : "drawn";
  }

  for (let row = end - 1; row >= 0; row--) {
    const text = clean[row]!;
    if (shape.launchLine?.test(text)) return null;
    // Under its frame lies its own footer, a status line among it.
    if (framed !== null) {
      if (row === bottom - 1) return framed;
      continue;
    }
    const prompt = promptRow(text, shape.promptPatterns);
    if (prompt === undefined) continue;
    if (holdsNothing(prompt)) return isBlankRow(clean[row + 1]) ? "empty" : "drawn";
    if (!shape.declared) return null;
    // Its own hint on its boxed row, or in its chrome past a blank row under
    // it: a launch line that wraps runs straight on.
    let chrome = row + 1;
    while (chrome < end && !isBlankRow(clean[chrome])) chrome++;
    const hinted =
      (prompt.boxed && hasHint(text)) || clean.slice(chrome, end).some((under) => hasHint(under));
    return hinted ? "drawn" : null;
  }
  return framed ?? (shape.declared ? null : "drawn");
}

/** The most rows a band's footer runs to under its bottom pad row. */
const BAND_FOOTER_ROWS = 3;
/** A selector's row: a highlighted one or a numbered or lettered option, as a footer row never is. */
export const SELECTOR_ROW = /^\s*(?:[❯›▶➜→●>]\s*\S|(?:\d+|[A-Za-z])[.)]\s)/;

/**
 * Whether the last thing drawn is the empty input row of an agent whose input
 * box is a band with no rules around it (#18502), the composer Codex draws:
 * its prompt row holding the placeholder it always shows when empty, a blank
 * pad row under it, and only a short footer below that, with no question in it. A bare glyph proves
 * nothing, since such a box never draws one empty, and neither does a row
 * with a selector drawn anywhere under it. Plain text can't tell the
 * placeholder from its own words typed in, so `typedChars`, the characters
 * typed since the last Enter, must be too few to have drawn it: a selector
 * picked by its number leaves one.
 */
export function endsOnEmptyBand(
  lines: readonly string[],
  agentId: string | undefined,
  typedChars = 0
): boolean {
  const box = agentId === undefined ? undefined : getEffectiveAgentConfig(agentId)?.inputSuggestion;
  if (box?.frame !== "band" || box.emptyShowsPlaceholder !== true) return false;
  const [rowPattern] = compilePatterns([box.promptRowPattern], agentId, "input box");
  const placeholders = compilePatterns(box.placeholderPatterns ?? [], agentId, "input placeholder");
  if (rowPattern === undefined || placeholders.length === 0) return false;

  const clean = lines.map((line) => stripAnsi(line).trimEnd());
  let end = clean.length;
  while (end > 0 && clean[end - 1] === "") end--;
  // Bottom up: the footer, the blank pad row, then the prompt row above it.
  let row = end - 1;
  while (row >= 0 && clean[row] !== "") row--;
  if (row < 0 || end - 1 - row > BAND_FOOTER_ROWS) return false;
  while (row >= 0 && clean[row] === "") row--;
  if (row < 0) return false;
  const text = clean[row]!.trimStart();
  const match = text.match(rowPattern);
  if (match?.index !== 0) return false;
  const typed = text.slice(match[0].length).trim();
  if (typedChars >= typed.length || !placeholders.some((pattern) => pattern.test(typed))) {
    return false;
  }
  return !clean
    .slice(row + 1, end)
    .some((under) => SELECTOR_ROW.test(under) || under.endsWith("?"));
}
