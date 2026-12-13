import {
  inputSuggestionRuleFor,
  readInputBoxScreen,
  observeInputLine,
  readTypedComposer,
} from "../../../shared/utils/terminalInputLine.js";
import { endsOnChoiceSelector } from "./WaitingReasonClassifier.js";
import { inputRowShapeFor } from "./inputRowEvidence.js";

/**
 * The rule a guarded Enter reads the box by: a prompt box's only. An `editor`
 * frame (#18476) is read for status, never for the proof that releases or
 * holds an Enter, which stays as it was for a CLI without a rule.
 */
function guardRuleFor(agentId: string | undefined) {
  const rule = inputSuggestionRuleFor(agentId);
  return rule?.frame === "editor" ? undefined : rule;
}

/**
 * Whether a screen read just before a guarded line's Enter shows a choice
 * selector (#17984), which would take the Enter as a pick. Read by structure
 * only, as the published reading is: a phrase can be the line's own text.
 *
 * When the agent's input box is found, only the rows under its bottom edge
 * are read: the line's own text in the box can be shaped like a numbered
 * list, and a selector drawn right under the box would share a block with its
 * edge, which reads as a composer. Anything above the box is behind it, as
 * the lowest highlighted row is the one that takes keys. With no box found,
 * the bottom of the screen is read, so a dialog drawn in the composer's place
 * is seen, and a layout the box rule doesn't know holds nothing by itself.
 */
export function showsSelectorAtEnter(serialized: string, agentId: string | undefined): boolean {
  const { rows, belowBox } = readInputBoxScreen(serialized, guardRuleFor(agentId));
  // Down to the last row drawn: the reader narrows to the bottom of what it is
  // given, and a screen drawn only part way down would leave it blank rows.
  const from = belowBox ?? 0;
  let end = rows.length;
  while (end > from && rows[end - 1]!.trim() === "") end--;
  return end > from && endsOnChoiceSelector(rows.slice(from, end), undefined, agentId);
}

const ALT_SCREEN_ENTER = "\x1b[?1049h";

/** Claude Code's collapsed paste; whether its count is the newlines or the lines isn't documented. */
const CLAUDE_PASTE = /^\[Pasted text #\d+ \+(\d+) lines?\]$/;
/** Codex's collapsed paste, counting Unicode scalar values. */
const CODEX_PASTE = /^\[Pasted Content (\d+) chars\]$/;

/** `text` with every run of whitespace one space, trimmed. */
const collapse = (text: string) => text.replace(/\s+/gu, " ").trim();

/**
 * Whether the rows a box drew, its wrap points and indent lost, are `body`:
 * each row break stands for one space or for none, wherever the box wrapped.
 */
function drawnAs(rows: readonly string[], body: string): boolean {
  const target = collapse(body);
  const parts = rows.map(collapse).filter((row) => row.length > 0);
  if (parts.length === 0) return false;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^${parts.map(escape).join(" ?")}$`, "u").test(target);
}

/** Whether `shown` is the placeholder `agentId` collapses `body` to. */
function collapsedAs(shown: string, agentId: string | undefined, body: string): boolean {
  if (agentId === "claude") {
    const match = CLAUDE_PASTE.exec(shown);
    if (match === null) return false;
    const newlines = body.split("\n").length - 1;
    const count = Number(match[1]);
    return newlines > 0 && (count === newlines || count === newlines + 1);
  }
  if (agentId === "codex") {
    const match = CODEX_PASTE.exec(shown);
    return match !== null && Number(match[1]) === Array.from(body).length;
  }
  return false;
}

/** Whether the agent's input box on `serialized` is drawn empty, a suggestion at most. */
export function composerShowsEmpty(serialized: string, agentId: string | undefined): boolean {
  if (serialized.includes(ALT_SCREEN_ENTER)) return false;
  const state = observeInputLine(serialized, guardRuleFor(agentId)).inputLine.state;
  return state === "empty" || state === "suggestion";
}

/**
 * Whether the agent's input box on a quiet screen holds `body` and nothing
 * else (#18300): the proof a held line's Enter needs before it is written
 * after all. The box may wrap and indent the text as it draws it; nothing
 * else about its spacing may differ. A paste the CLI collapsed matches only
 * that CLI's own placeholder, alone in the box, with a count that fits
 * `body`: what is behind it can't be read, so this leans on nothing having
 * been written to the pty since the body went in. A box this agent's rule
 * can't find, one with the agent's launch line under it, a selector under
 * it, or the alternate screen proves nothing.
 */
export function composerHoldsExactly(
  serialized: string,
  agentId: string | undefined,
  body: string
): boolean {
  if (serialized.includes(ALT_SCREEN_ENTER)) return false;
  if (showsSelectorAtEnter(serialized, agentId)) return false;
  const typed = readTypedComposer(serialized, guardRuleFor(agentId));
  if (typed === null) return false;
  // A run that ended leaves its frame above the shell that relaunched it (#18018).
  const { rows, belowBox } = readInputBoxScreen(serialized, guardRuleFor(agentId));
  const launchLine = inputRowShapeFor(agentId).launchLine;
  if (launchLine !== null && rows.slice(belowBox ?? 0).some((row) => launchLine.test(row))) {
    return false;
  }
  return drawnAs(typed.split("\n"), body) || collapsedAs(typed.trim(), agentId, body);
}
