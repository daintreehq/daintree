import type { ApprovalKind, WaitingReason } from "../../../shared/types/agent.js";
import { stripAnsi } from "./AgentPatternDetector.js";
import {
  endsOnChoiceDialog,
  endsOnDrawnChoiceDialog,
  endsOnFooteredChoice,
  endsOnFooteredList,
  endsOnNotedChoice,
} from "../../../shared/utils/terminalChoice.js";
import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import { UNIVERSAL_APPROVAL_HINT_PATTERNS } from "./terminalActivityPatterns.js";
import { trustPromptFormsFor } from "./trustPromptWording.js";

/**
 * Number of trailing visible lines the classifier wants to see. Wider than
 * promptScanLineCount (6) because approval dialogs are multi-row: the
 * question sits above 2-4 selector rows, and the input-box chrome below can
 * push it out of a 6-line window.
 */
export const WAITING_REASON_SCAN_LINE_COUNT = 12;

/**
 * Rows Claude Code's task checklist can take under an open dialog — its
 * summary, up to ten items and a fold. A reader adds them to its window, so a
 * checklist is set aside rather than pushing the dialog out of view.
 */
export const WAITING_REASON_CHECKLIST_ROWS = 12;

/**
 * Claude Code's task checklist, drawn at the very bottom under whatever the
 * agent is doing: its "4 tasks (3 done, 1 open)" summary, ✔/◼/◻ items and the
 * "… +2 completed" fold. Only that trailing block is set aside, so a checklist
 * never pushes an open dialog out of view — and a dialog's own ☐ rows, or an
 * old one higher up, are never mistaken for it.
 */
const CHECKLIST_SUMMARY = /^\s*\d+ tasks? \(\d+ done/;
const CHECKLIST_ITEM =
  /^\s*(?:⎿\s*)?(?:✔|◼|◻)\s+\S|^\s*…\s*\+\d+\s+(?:completed|pending|open|in progress)\b/;

/**
 * `lines` without a checklist block at the bottom (and the blank rows under
 * it), cut to `rows`: a dialog above the checklist is seen exactly as it was
 * before Claude drew a checklist under it, and nothing older comes into view.
 * With no checklist, the bottom `rows` are read as drawn, blank rows included.
 */
function withoutTrailingChecklist(lines: string[], rows: number): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  let start = end;
  while (start > 0 && CHECKLIST_ITEM.test(lines[start - 1]!)) start--;
  const hasSummary = start > 0 && CHECKLIST_SUMMARY.test(lines[start - 1]!);
  if (hasSummary) start--;
  // A checklist is its summary line plus items, or at least two items.
  const isChecklist = start < end && (hasSummary || end - start >= 2);
  return (isChecklist ? lines.slice(0, start) : lines).slice(-rows);
}

// Universal hints that are too weak to *classify* on: they appear in ordinary
// agent prose ("I'll suggest changes to the API"), so they stay useful for
// prompt-visibility detection but must not relabel a wait as "approval".
const WEAK_APPROVAL_HINTS = new Set(["suggest\\s+changes", "don['’]t\\s+ask\\s+again"]);

// Approval dialogs render a selector, not a free-text prompt. Structural
// markers only — a bare "…?" line stays a "question".
const APPROVAL_PATTERNS: RegExp[] = [
  // Cursor-marked numbered yes-no selector rows ("❯ 1. Yes", "● 1. Yes, allow
  // once"). The glyph is REQUIRED: agent prose routinely contains unmarked
  // numbered lists ("2. No changes needed") that would otherwise relabel a
  // plain prompt wait as approval. Every real approval dialog renders at
  // least one glyph-marked row (the cursor position) or a companion phrase
  // matched by the patterns below.
  /^\s*[❯›●○◉]\s*\d+[.)]\s*(?:yes\b|no\b|allow\b|deny\b|approve\b|reject\b|don['’]t\b)/i,
  // Tool/edit/command confirmation questions that precede a selector.
  /\bdo you want to (?:proceed|continue|allow|run this|make this edit|create|apply)\b/i,
  /\bpress (?:enter|y) to (?:approve|allow|confirm|continue)\b/i,
  // Antigravity phrases its two non-command approvals as statements rather
  // than "do you want to…", and renders the selector cursor as a bare ">",
  // which the glyph-marked row pattern above deliberately excludes. Without
  // these, a blocked `agy` classified as an ordinary "prompt" wait.
  //
  // Both are anchored to the start of the row (behind optional chrome) and
  // carry the trailing "?", because this array is shared by every agent:
  // unanchored fragments would relabel ordinary prose mid-sentence ("To accept
  // this file edit, pick the first option") as an approval wait.
  /^[\s>❯›●○◉]*accept this (?:file )?edit\?/i,
  /^[\s>❯›●○◉]*do you trust the contents of this (?:project|folder|directory)\b/i,
  // Shared with prompt-hint detection (allow once/always, approve once,
  // trust this directory, [y/n], proceed? [y…), minus the weak hints above.
  ...UNIVERSAL_APPROVAL_HINT_PATTERNS.filter((p) => !WEAK_APPROVAL_HINTS.has(p)).map(
    (p) => new RegExp(p, "i")
  ),
];

// Rate-limit depletion banners. Shared with the pane rate-limit observation
// (#12797), which must not fire on the auth, network and capacity failures
// the wider error list below also matches.
const RATE_LIMIT_PATTERNS: RegExp[] = [
  // A limit phrase only means "blocked" when a
  // depletion verb sits next to it. Bare "usage limit"/"rate limit" is
  // ordinary prose: agent CLIs narrate their own quota in exactly those words
  // ("You have 2 usage limit resets available", "the API rate limits at 50
  // rpm"), and those lines mean the opposite of a block.
  //
  // A verb alone is not enough either. An agent narrates the limit something
  // *else* hit ("retries when the client hit the API rate limit"), asks about
  // one ("Have you hit your usage limit?"), or negates one ("no usage limit
  // was exceeded"). So the second-person forms have to open the line the way
  // a real banner does, and only a quota window may sit between the verb and
  // the limit — "your 5-hour usage limit" is a block, "the section on rate
  // limits" is prose. Passive auxiliaries ("was exceeded", "is reached") are
  // left out for the same reason, as is "hit" after the noun, where it reads
  // as a metric ("rate limit hit count: 0") more often than as a block.
  /\b(?:usage|rate)[ -]?limits?\s+(?:has\s+been\s+)?(?:reached|exceeded|exhausted)\b/i,
  // The prefix class carries the gutter, box and pointer glyphs banners are
  // rendered behind (same chrome PROMPT_CHROME_LINE knows about); "-" stays
  // last so it reads as a literal.
  /^[\s•●■▪*>❯›⟩│┃╎╭╰─⚠⎿-]*you(?:['’]ve|['’]re|\s+(?:have|are))?\s+(?:hit|reached|exceeded|exhausted|(?:ran|run) out of)\s+(?:(?:a|the|your|our)\s+)?(?:(?:\d+[ -]?hour|hourly|daily|weekly|monthly|rolling|session)\s+){0,2}?(?:usage|rate)[ -]?limits?\b/i,
  // Claude Code names the window or model instead of saying "usage"
  // ("You've hit your weekly limit · resets Oct 2 at 9pm", "…your Opus
  // limit…"). The window word is what makes it a quota; a bare "your limit"
  // only counts with the "· resets" tail, since "you've hit your limit of 5
  // retries" is prose. A qualified limit may also end the row (a narrow pane
  // wraps the reset time) or run into "Try again"/"Upgrade", but nothing else:
  // "your session limit of 10 tool calls" is an execution budget.
  /^[\s•●■▪*>❯›⟩│┃╎╭╰─⚠⎿-]*you(?:['’]ve|\s+have)?\s+(?:hit|reached)\s+your\s+(?:(?:\d+[ -]?hour|hourly|daily|weekly|monthly|session|opus|sonnet)\s+limit(?:[.!]?\s*$|[.!]?\s+(?:resets|try again|upgrade)\b|\s*[·∙•|-]\s*resets\b)|limit\s*[·∙•|-]\s*resets\b)/i,
  // Older Claude Code builds lead with the window ("5-hour limit reached ∙
  // resets 3pm", "Session limit reached ∙ resets 6pm").
  /^[\s•●■▪*>❯›⟩│┃╎╭╰─⚠⎿-]*(?:\d+[ -]?hour|session)\s+limit\s+reached\s*[·∙•|-]\s*resets\b/i,
  /^[\s•●■▪*>❯›⟩│┃╎╭╰─⚠⎿-]*you(?:['’]ve|['’]re|\s+(?:have|are))\s+(?:being|been)\s+rate[ -]?limited\b/i,
];

// Error-line shapes of a limit that the CLI itself prints. Unanchored in the
// error list, where only the settled tail is read; the observation scans a
// working pane too, where "handle 429 Too Many Requests" is ordinary prose.
const LIMIT_ERROR_PATTERNS: RegExp[] = [
  /\bquota (?:exceeded|reached)\b/i,
  /\btoo many requests\b/i,
];
const LIMIT_ERROR_BANNER_PATTERNS: RegExp[] = [
  /^[\s•●■▪*>❯›⟩│┃╎╭╰─⚠⎿-]*(?:(?:error|warning)\s*:?\s*)?(?:\(?\d{3}\)?:?\s*)?(?:quota (?:exceeded|reached)|too many requests)\b/i,
];

// What the transcript above an agent's input row is read for (#16093): the
// depletion banners the pane observation trusts on a working screen. The broad
// markers below turn up in an agent's own summary of a finished turn
// ("Added retry handling for ECONNRESET"), and read there they would hold
// every send to that pane.
const TRANSCRIPT_ERROR_PATTERNS: RegExp[] = [
  ...RATE_LIMIT_PATTERNS,
  ...LIMIT_ERROR_BANNER_PATTERNS,
];

// Blocking-error markers. Precision over recall: only phrasings that rarely
// appear in agent prose while it is working normally. Bare "error:"/"failed"
// stay out — compiler output scrolling past a settling agent would
// misclassify an ordinary prompt wait as an error wait.
const ERROR_PATTERNS: RegExp[] = [
  ...RATE_LIMIT_PATTERNS,
  ...LIMIT_ERROR_PATTERNS,
  /\boverloaded\b/i,
  /\bcredit balance is too low\b/i,
  /\bout of credits\b/i,
  // Auth
  /\bunauthorized\b/i,
  /\b(?:not |un)authenticated\b/i,
  /\bauthentication (?:error|failed|required)\b/i,
  /\binvalid (?:api key|credentials)\b/i,
  /\bapi key (?:is )?(?:invalid|missing|expired|not set)\b/i,
  /\bplease (?:log ?in|sign ?in|authenticate)\b/i,
  // Network
  /\bnetwork error\b/i,
  /\bconnection (?:refused|reset|failed|error|timed? ?out)\b/i,
  /\bECONNREFUSED\b|\bECONNRESET\b|\bENOTFOUND\b|\bETIMEDOUT\b|\bEAI_AGAIN\b/,
  /\bfetch failed\b/i,
  // Command / environment failures that stop an agent cold
  /\bcommand not found\b/i,
  /\bis not recognized as an internal or external command\b/i,
  /\bENOENT\b/,
  // Git merge conflicts (git's own summary line)
  /^CONFLICT \(/,
  /\bmerge conflict\b/i,
];

const QUESTION_SUPPRESS_PATTERNS: RegExp[] = [
  /^usage:/i,
  /^options:/i,
  /^\s*--/,
  /\berror:/i,
  /\bexception:/i,
  /\bfailed\b/i,
];

// Sentence case only: a question opens with a capital, while a narrow pane
// wrapping prose starts rows mid-sentence ("…after both" / "are verified.").
// Read as a question, that held every notice the pane had asked for (#13392).
const QUESTION_START_WORDS = /^\s*(What|Where|Which|Why|How|Should|Would|Do|Is|Are|Can|Could)\b/;

// Bare input-box chrome (prompt glyphs, box-drawing borders) — carries no
// classification signal of its own.
const PROMPT_CHROME_LINE = /^[\s>❯›⟩$%#│╭╰─╮╯]*$/;

// Approval dialogs span several rows (question + selector + chrome); error
// banners settle right at the tail. The tighter error window keeps a stale
// error further up the screen from relabelling an ordinary prompt wait.
const APPROVAL_SCAN_LINES = 10;
const ERROR_SCAN_LINES = 4;

const footerPatternCache = new Map<string, readonly RegExp[]>();

/**
 * The footers of `kind` that `agentId`'s own config names. Kept to the agent
 * that draws them: another CLI's prose or output can carry the same words
 * without meaning a dialog is open.
 */
function footersFor(
  agentId: string | undefined,
  kind: "choiceDialogFooterPatterns" | "workingDialogFooterPatterns"
): readonly RegExp[] {
  if (agentId === undefined) return [];
  const patterns = getEffectiveAgentConfig(agentId)?.detection?.[kind] ?? [];
  const key = `${kind}\0${agentId}\0${patterns.join("\0")}`;
  let compiled = footerPatternCache.get(key);
  if (compiled === undefined) {
    compiled = patterns.flatMap((pattern) => {
      try {
        return [new RegExp(pattern, "i")];
      } catch {
        return [];
      }
    });
    footerPatternCache.set(key, compiled);
  }
  return compiled;
}

/** The select-dialog footers `agentId`'s own config names (#16209). */
export function choiceDialogFootersFor(agentId: string | undefined): readonly RegExp[] {
  return footersFor(agentId, "choiceDialogFooterPatterns");
}

/**
 * Whether the bottom of the screen is a dialog only `agentId`'s own footer
 * marks: an unnumbered list (#16209) in the `window` a reader keeps, or a
 * numbered one highlighted with a bare `>` (#18324) in all of `whole`. The
 * footer anchors that list to the bottom row, so a dialog taller than the
 * window, whose highlight is out of it, is still read.
 */
function endsOnAgentFooteredDialog(
  window: readonly string[],
  whole: readonly string[],
  agentId: string | undefined
): boolean {
  const footers = choiceDialogFootersFor(agentId);
  return endsOnFooteredChoice(window, footers) || endsOnFooteredList(whole, footers);
}

/** Whether `agentId`'s config names a menu it draws over a running turn (#18167). */
export function hasWorkingDialog(agentId: string | undefined): boolean {
  return footersFor(agentId, "workingDialogFooterPatterns").length > 0;
}

/**
 * Whether the last thing drawn in `lines`, the whole viewport, is a menu
 * `agentId`'s CLI opens over a turn it keeps running (#18167), closed by the
 * note its config names. Not a wait: the menu closes by itself.
 */
export function endsOnWorkingDialog(lines: string[], agentId: string | undefined): boolean {
  const notes = footersFor(agentId, "workingDialogFooterPatterns");
  if (notes.length === 0) return false;
  const stripped = lines.map((l) => stripAnsi(l));
  return endsOnNotedChoice(withoutTrailingChecklist(stripped, stripped.length), notes);
}

interface LiveRequestRule {
  promptRow: RegExp;
  border: RegExp;
  status: RegExp;
  footer: RegExp;
}

const liveRequestRuleCache = new Map<string, LiveRequestRule | null>();

function liveRequestRuleFor(agentId: string | undefined): LiveRequestRule | null {
  if (agentId === undefined) return null;
  const config = getEffectiveAgentConfig(agentId);
  const live = config?.liveRequestStatus;
  const box = config?.inputSuggestion;
  if (live === undefined || box === undefined || !("promptRowPattern" in box)) return null;
  const key = [
    agentId,
    live.rowPattern,
    live.interruptFooterPattern,
    box.promptRowPattern,
    box.borderPattern,
  ].join("\0");
  let rule = liveRequestRuleCache.get(key);
  if (rule === undefined) {
    try {
      rule = {
        promptRow: new RegExp(box.promptRowPattern, "u"),
        border: new RegExp(box.borderPattern, "u"),
        status: new RegExp(live.rowPattern, "iu"),
        footer: new RegExp(live.interruptFooterPattern, "iu"),
      };
    } catch {
      rule = null;
    }
    liveRequestRuleCache.set(key, rule);
  }
  return rule;
}

/** Whether `agentId`'s config names a status row for a request still in flight (#18516). */
export function hasLiveRequestStatus(agentId: string | undefined): boolean {
  return liveRequestRuleFor(agentId) !== null;
}

const MAX_LIVE_REQUEST_BOX_ROWS = 20;
// Rows the CLI draws under its box (the interrupt hint, mode and status lines),
// and rows the status can take above it once a narrow pane wraps it.
const LIVE_REQUEST_FOOTER_ROWS = 6;
const LIVE_REQUEST_SPACER_ROWS = 2;
const LIVE_REQUEST_STATUS_ROWS = 3;

/** The last input box on screen, `top` and `bottom` its borders. */
function lastPromptBox(
  rows: readonly string[],
  rule: LiveRequestRule
): { top: number; bottom: number } | null {
  candidates: for (let top = rows.length - 2; top >= 0; top--) {
    if (!rule.border.test(rows[top]!) || !rule.promptRow.test(rows[top + 1]!)) continue;
    for (let r = top + 2; r < rows.length && r <= top + 1 + MAX_LIVE_REQUEST_BOX_ROWS; r++) {
      if (rule.border.test(rows[r]!)) return { top, bottom: r };
      if (rows[r] !== "" && !/^\s/u.test(rows[r]!)) continue candidates;
    }
  }
  return null;
}

/**
 * Whether `lines`, the whole viewport, show a request `agentId`'s CLI is still
 * waiting on (#18516): its status row right above the last input box, past at
 * most two blank spacers, and its interrupt hint among the few footer rows that
 * are all there is under the box, a task checklist aside. The CLI repaints that
 * row in place, so a copy left in the transcript is never right above the live
 * box, and a turn that ended with it drops the hint. A dialog drawn under an
 * old frame's box is no footer, so it is read as the wait it is.
 */
export function showsLiveRequest(lines: string[], agentId: string | undefined): boolean {
  const rule = liveRequestRuleFor(agentId);
  if (rule === null) return false;
  const plain = lines.map((l) => stripAnsi(l).replace(/\s+$/u, ""));
  const rows = withoutTrailingChecklist(plain, plain.length);
  const box = lastPromptBox(rows, rule);
  if (box === null) return false;
  const below = rows.slice(box.bottom + 1);
  const under = below.filter((row) => row !== "");
  if (under.length > LIVE_REQUEST_FOOTER_ROWS || endsOnChoiceDialog(below)) return false;
  if (!under.some((row) => rule.footer.test(row.trim()))) return false;
  let r = box.top - 1;
  for (let blank = 0; blank < LIVE_REQUEST_SPACER_ROWS && r >= 0 && rows[r] === ""; blank++) r--;
  for (let n = 0; n < LIVE_REQUEST_STATUS_ROWS && r >= 0 && rows[r] !== ""; n++, r--) {
    if (rule.status.test(rows[r]!.trim())) return true;
  }
  return false;
}

/**
 * Whether the bottom of the screen is a selector by its structure alone
 * (#16209): a numbered option list, or an unnumbered one under the footer
 * `agentId`'s CLI draws. Phrases ("do you want to proceed") don't count, since
 * a draft in the input row can carry them.
 */
export function endsOnChoiceSelector(
  lines: string[],
  rows = WAITING_REASON_SCAN_LINE_COUNT,
  agentId?: string
): boolean {
  const plain = lines.map((l) => stripAnsi(l));
  const stripped = withoutTrailingChecklist(plain, rows);
  return (
    endsOnChoiceDialog(stripped) ||
    endsOnAgentFooteredDialog(stripped, withoutTrailingChecklist(plain, plain.length), agentId)
  );
}

/**
 * Whether what is drawn on the screen ends on a selector, wherever it stops
 * (#18014), with `lines` the whole viewport. A freshly started agent draws its
 * trust prompt or another startup selector at the top of the pane, leaving
 * only blank rows, or only the dialog's key hint, in the window
 * `classifyWaitingReason` reads. Structure only, as for `endsOnChoiceSelector`.
 */
export function endsOnDrawnSelector(lines: string[], agentId?: string): boolean {
  const stripped = lines.map((l) => stripAnsi(l));
  return endsOnDrawnChoiceDialog(
    withoutTrailingChecklist(stripped, stripped.length),
    choiceDialogFootersFor(agentId)
  );
}

/**
 * Why an agent that went idle is waiting, from the bottom `rows` of its screen
 * once a trailing task checklist is set aside; `lines` may carry the checklist's
 * rows on top of them (`WAITING_REASON_CHECKLIST_ROWS`). `composerRow`, when
 * the caller found the agent's input row in `lines`, keeps what is drawn below
 * it out of the error window (#16093): a status footer such as "Usage limit
 * reached · …" can outlive the limit it reported, and only the transcript above
 * the input row says how the turn ended. `agentId` is the agent the screen
 * belongs to, for the dialog shapes only its own config knows. `suggestionRow`
 * is the input row when its CLI's suggested prompt fills it (#18581), already
 * taken out of `lines`: the transcript above it is read for a limit too.
 */
export function classifyWaitingReason(
  lines: string[],
  isPromptDetected: boolean,
  rows = WAITING_REASON_SCAN_LINE_COUNT,
  composerRow?: number,
  agentId?: string,
  suggestionRow?: number
): WaitingReason {
  const plainLines = lines.map((l) => stripAnsi(l));
  const strippedLines = withoutTrailingChecklist(plainLines, rows);
  const nonEmpty = strippedLines.filter((l) => l.trim().length > 0);

  // Priority 1: approval selector visible. Checked before the prompt flag —
  // selector rows routinely match prompt patterns ("❯ "), and "approval"
  // is the more specific, more actionable classification.
  const approvalCandidates = nonEmpty.slice(-APPROVAL_SCAN_LINES);
  for (const line of approvalCandidates) {
    if (APPROVAL_PATTERNS.some((p) => p.test(line))) {
      return "approval";
    }
  }
  // A choice selector whose options aren't yes/no ("Which framework?" over
  // "❯ 1. React" / "  2. Vue") takes a specific choice, not free text, so it
  // is an approval wait however its question reads (#14475).
  // An unnumbered list ("❯ Keep auto (1m tokens)") is only told from a
  // composer by the footer its own CLI draws under it (#16209).
  if (
    endsOnChoiceDialog(strippedLines) ||
    endsOnAgentFooteredDialog(
      strippedLines,
      withoutTrailingChecklist(plainLines, plainLines.length),
      agentId
    )
  ) {
    return "approval";
  }
  // A CLI's own trust prompt is a selector however it is drawn (#18170), read
  // off its open options, never off its words quoted anywhere else.
  if (classifyApprovalKind(lines, agentId, rows) !== undefined) return "approval";

  // Priority 2: the agent settled right after a blocking error. With its input
  // row known, the window is the transcript above it, so the input's own frame
  // and glyph don't take rows a wrapped banner needs, read for depletion
  // banners only.
  const inputRowKnown = composerRow !== undefined && composerRow >= 0 && composerRow < lines.length;
  const limitAbove = (row: number) =>
    plainLines
      .slice(Math.max(0, row - rows), row)
      .filter((l) => l.trim().length > 0 && !PROMPT_CHROME_LINE.test(l))
      .slice(-ERROR_SCAN_LINES)
      .some((l) => TRANSCRIPT_ERROR_PATTERNS.some((p) => p.test(l)));
  const errorDrawn = inputRowKnown
    ? limitAbove(composerRow)
    : nonEmpty.slice(-ERROR_SCAN_LINES).some((l) => ERROR_PATTERNS.some((p) => p.test(l))) ||
      (suggestionRow !== undefined && limitAbove(suggestionRow));
  if (errorDrawn) return "error";

  // Priority 3: question heuristics. Checked before the prompt flag because
  // agents ask their question and then redraw the input box below it — the
  // prompt chrome is always visible, but the question is the salient signal.
  // Bare chrome rows ("> ", "❯") are ignored when picking the tail window so
  // they don't push the question out of view.
  // Suppression is scoped to the candidate lines themselves — a stale
  // "failed"/"error:" further up the (now wider) window must not veto a real
  // trailing question like "The build failed." → "How should I proceed?".
  const contentLines = nonEmpty.filter((l) => !PROMPT_CHROME_LINE.test(l));
  const questionCandidates = contentLines.slice(-3);
  const hasSuppression = questionCandidates.some((line) =>
    QUESTION_SUPPRESS_PATTERNS.some((p) => p.test(line))
  );

  if (!hasSuppression) {
    for (const line of questionCandidates) {
      if (line.trim().endsWith("?")) {
        return "question";
      }
      if (QUESTION_START_WORDS.test(line) && line.trim().length < 200) {
        return "question";
      }
    }
  }

  // Priority 4: PromptDetector saw a standard prompt.
  if (isPromptDetected) {
    return "prompt";
  }

  // Default: if we're going idle, a prompt is the safest assumption
  return "prompt";
}

/** Non-blank rows at the bottom of a screen a trust prompt's wording is looked for in. */
const TRUST_SCAN_LINES = 10;
/** Selector and frame glyphs, and an option's number, ahead of a row's text. */
const TRUST_ROW_CHROME = /^[\s>❯›▶➜→●○◉│┃║]*(?:\d+[.)]\s*)?/;
/** A row drawn with a selector's highlight: the option the cursor is on. */
const HIGHLIGHTED_ROW = /^[\s│┃║]*[❯›>▶➜→●]\s*\S/;
/** A numbered option row, highlighted or not. */
const NUMBERED_OPTION_ROW = /^[\s│┃║]*(?:[❯›>▶➜→●]\s*)?\d+[.)]\s+\S/;
/** Frame, highlight and indent ahead of an option's text, numbers left on. */
const OPTION_INDENT = /^[\s│┃║]*(?:[❯›>▶➜→●]\s*)?/;
/**
 * A rule or a box's top edge: where a newer dialog or input box starts. A
 * box's bottom edge only closes the one the wording sits in.
 */
const DIALOG_START_ROW = /^\s*(?:[╭┌╔]|[─━═]{8,})/;
/** Rows a selector's key hint can take under its options ("Enter to confirm · Esc to cancel"). */
const TRUST_HINT_ROWS = 2;

const isBlank = (row: string): boolean => row.trim().length === 0;

/**
 * Whether `row` is one of the options in the list `cursor` (its highlighted
 * row) belongs to: numbered like it, or unnumbered with its text where the
 * cursor's starts. A command or description quoted in the dialog is neither.
 */
function isOptionOf(row: string, cursor: string): boolean {
  if (row === cursor) return true;
  const numbered = NUMBERED_OPTION_ROW.test(row);
  if (numbered !== NUMBERED_OPTION_ROW.test(cursor)) return false;
  if (numbered) return true;
  const indent = (r: string) => r.length - r.replace(OPTION_INDENT, "").length;
  return indent(row) === indent(cursor);
}

/**
 * Which selector an `approval` wait shows (#18170), from the rows it was read
 * off: `trust` when the open selector is `agentId`'s own folder-trust prompt,
 * in its CLI's fixed words. The open selector is the block of rows around the
 * lowest highlighted option and at least one more, with nothing under it but
 * a key hint: no other dialog, input box, option or question. One of its
 * options must be one only the trust prompt offers,
 * and where the CLI asks a question with it, that question must sit in the
 * block above the cursor or in the block of rows just above it. So a trust
 * prompt left above a newer selector, or its words quoted in a command a tool
 * approval shows, is not read as open. Undefined for anything else, and for a
 * CLI whose wording isn't known: a field that is sometimes wrong is worse than
 * none.
 */
export function classifyApprovalKind(
  lines: string[],
  agentId: string | undefined,
  rows = lines.length
): ApprovalKind | undefined {
  const forms = trustPromptFormsFor(agentId);
  if (forms === undefined) return undefined;
  const read = withoutTrailingChecklist(
    lines.map((l) => stripAnsi(l)),
    rows
  );
  let end = read.length;
  while (end > 0 && isBlank(read[end - 1]!)) end--;
  let start = end;
  for (let seen = 0; start > 0 && seen < TRUST_SCAN_LINES;) {
    start--;
    if (!isBlank(read[start]!)) seen++;
  }
  const tail = read.slice(start, end);

  let cursor = tail.length - 1;
  while (cursor >= 0 && !HIGHLIGHTED_ROW.test(tail[cursor]!)) cursor--;
  if (cursor < 0) return undefined;
  if (tail.slice(cursor + 1).some((row) => DIALOG_START_ROW.test(row))) return undefined;
  let top = cursor;
  while (top > 0 && !isBlank(tail[top - 1]!)) top--;
  let bottom = cursor;
  while (bottom < tail.length - 1 && !isBlank(tail[bottom + 1]!)) bottom++;

  // Under the options: blank rows and a short key hint, never another dialog's rows.
  const under = tail.slice(bottom + 1).filter((row) => !isBlank(row));
  if (
    under.length > TRUST_HINT_ROWS ||
    under.some((row) => NUMBERED_OPTION_ROW.test(row) || row.trim().endsWith("?"))
  ) {
    return undefined;
  }
  const textOf = (row: string) => row.replace(TRUST_ROW_CHROME, "");
  const options = tail
    .slice(top, bottom + 1)
    .filter((row) => isOptionOf(row, tail[cursor]!))
    .map(textOf);
  // A highlighted row alone (an input row's draft, an echoed prompt) is no list.
  if (options.length < 2) return undefined;
  const asked = tail.slice(top, cursor).map(textOf);
  let headingEnd = top - 1;
  while (headingEnd >= 0 && isBlank(tail[headingEnd]!)) headingEnd--;
  let heading = headingEnd;
  while (heading > 0 && !isBlank(tail[heading - 1]!)) heading--;
  if (headingEnd >= 0) asked.push(...tail.slice(heading, headingEnd + 1).map(textOf));
  const open = forms.some(
    (form) =>
      options.some((text) => form.option.test(text)) &&
      (form.question === undefined || asked.some((text) => form.question!.test(text)))
  );
  return open ? "trust" : undefined;
}

/**
 * Trailing rows scanned for a rate-limit banner: a banner sits at the tail
 * when it lands, and one scrolled far up is old news.
 */
const RATE_LIMIT_SCAN_LINES = 12;

/** Whether the tail of a viewport shows an agent's rate-limit banner (#12797). */
export function hasRateLimitMessage(lines: readonly string[]): boolean {
  const tail = lines.slice(-RATE_LIMIT_SCAN_LINES);
  for (const line of tail) {
    const stripped = stripAnsi(line);
    if (RATE_LIMIT_PATTERNS.some((p) => p.test(stripped))) return true;
    if (LIMIT_ERROR_BANNER_PATTERNS.some((p) => p.test(stripped))) return true;
  }
  return false;
}
