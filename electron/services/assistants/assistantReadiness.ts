/**
 * Reading a newly started assistant's screen until it is ready for work, for
 * a start with no view (#13511, #13496). Pure: the screen and the keys are
 * the caller's.
 */

import { HUB_STARTED_ASSISTANT_GREETING } from "../../../shared/config/helpAssistantGreeting.js";
import { CLAUDE_TRUST_OPTION, CODEX_TRUST_QUESTION } from "../pty/trustPromptWording.js";

export const READY_POLL_MS = 1_000;
/** How long a new assistant gets to open its prompt, its trust question answered on the way. */
export const READY_WAIT_MS = 45_000;
/** How long, once its prompt is up, a new assistant gets to answer its greeting. */
export const GREETING_WAIT_MS = 20_000;
export const READY_SCREEN_LINES = 40;

/**
 * The folder-trust question each agent CLI asks before it opens in a folder
 * it hasn't seen, and the answer that opens it. Only ever answered for the
 * assistant's own session folder (userData/help-sessions/…), which Daintree
 * made: Codex is told to trust it at launch already, and Claude Code asks
 * once per project.
 */
const TRUST_ANSWERS: Readonly<Record<string, { question: RegExp; answer: string }>> = {
  claude: { question: new RegExp(CLAUDE_TRUST_OPTION), answer: CLAUDE_TRUST_OPTION },
  codex: { question: CODEX_TRUST_QUESTION, answer: "Yes, continue" },
};

/** What a CLI's footer shows once it's at its own prompt, ready for input. */
const READY_MARKERS =
  /\? for shortcuts|bypass permissions|⏵⏵|context left|Ask Codex to do anything/;

/** The greeting's first row as the CLI echoes it, behind its prompt glyph. */
const GREETING_ROW = /^\s*[❯›>]\s*Daintree started you\b/;
/** A row Claude Code (⏺) or Codex (•) starts its answer on. */
const ANSWER_ROW = /^\s*[⏺•]\s*\S/;
/** A tool call or progress line, drawn with the same glyphs as an answer but not one. */
const TOOL_ROW =
  /^\s*[⏺•]\s*(?:[A-Za-z][\w.:-]*\(|(?:Explored|Exploring|Ran|Running|Called|Calling|Edited|Editing|Read|Reading|Searched|Searching|Waited|Waiting|Working|Thinking)\b)|\(MCP\)|esc to interrupt/;
/** Claude Code's ⎿ row: a tool's output under its call, or the CLI's own note under a prompt. */
const RESULT_ROW = /^\s*⎿/;
/**
 * Claude Code's own diagnostic in place of an answer, never the model's prose:
 * the row starts with it ("⏺ Login expired · Please run /login",
 * "⏺ API Error: Request rejected (429) · …", "⎿ You've hit your limit · resets 10am").
 */
const CLAUDE_FAILURE =
  /^\s*[⏺⎿]\s*(?:API Error\b|Login expired\b|Not logged in\b|Invalid API key\b|Credit balance is too low\b|OAuth (?:token|authentication)\b|Please run \/login\b|You(?:'|’)ve hit your (?:[\w-]+ )?limit\b|You(?:'|’)re out of (?:extra )?usage\b|(?:\d+-hour|Session|Weekly) limit reached\b)/i;
/**
 * Codex draws its own errors on ■ rows; these say it can't reach its model at
 * all. Another MCP server failing to start says nothing about Codex itself.
 */
const CODEX_FAILURE =
  /^\s*■(?!.*\bMCP\b).*\b(?:sign(?:ed)? in|log(?:ged)? ?in|unauthori[sz]ed|401|403|access token|api key|usage limit|quota|insufficient|credits?|balance)\b/i;

/**
 * agy draws its reply as plain indented prose, so its answer is read from what
 * lies between the whole echoed greeting and its composer; rows opened by one
 * of its own glyphs (a spinner, a thought, a tool call, a warning) are the
 * CLI's, not the model's, down to the next blank row.
 */
const AGY_CLI_ROW = /^\s*(?:[\u2801-\u28ff]|[▸▾●⚠✗])/;
/** A tool call: what follows it may be the tool's output, whatever it looks like. */
const AGY_TOOL_ROW = /^\s*●/;
const AGY_RULE = /^\s*─{3,}\s*$/;
const AGY_COMPOSER_ROW = /^>(?:\s|$)/;
const AGY_IDLE_FOOTER = /^\? for shortcuts\b/;
/** agy's login picker, which it draws on a screen of its own when it has no credentials. */
const AGY_SIGN_IN_HEADING = /^\s*Select login method:\s*$/m;
const AGY_SIGN_IN_KEYS = /^\s*↑\/↓ Navigate · enter Select\s*$/m;
/**
 * agy's own report, at the left edge, that a turn failed because the model
 * refused it, read with its wrapped rows joined: a bad, missing or expired
 * credential, a refused account, or quota. Other agent errors (a dropped
 * connection) say nothing about whether the next turn can be answered.
 */
const AGY_FAILURE =
  /^⚠\s*agent executor error\b.*\b(?:API key|access token|OAuth|(?:token|credentials?|key|session) (?:has |is )?expired|UNAUTHENTICATED|PERMISSION_DENIED|RESOURCE_EXHAUSTED|Error (?:401|403|429)\b|quota|sign(?:ed)? in|log(?:ged)? ?in|credentials?)/i;
const GREETING_TEXT = HUB_STARTED_ASSISTANT_GREETING.replace(/\s+/g, "");

/**
 * Whether a screen asks about the session folder itself. A wrapped path loses
 * its line breaks and indentation, so both sides are compared without spaces,
 * on the folder's last two segments (`help-sessions/<project hash>`).
 */
function namesFolder(screen: string, folder: string): boolean {
  const tail = folder.replace(/\/+$/, "").split("/").slice(-2).join("/");
  if (!tail.startsWith("help-sessions/")) return false;
  return screen.replace(/\s+/g, "").includes(tail.replace(/\s+/g, ""));
}

/** Whether the last lines of a screen are a CLI's own prompt footer. */
function atPrompt(screen: string): boolean {
  const lines = screen.split("\n").filter((line) => line.trim().length > 0);
  return READY_MARKERS.test(lines.slice(-8).join("\n"));
}

/**
 * How the new assistant answered its greeting, read from the rows under the
 * greeting: an answer, a CLI that couldn't answer at all, or nothing yet.
 * Rows above the greeting (a banner, another server's startup error) never count.
 */
function greetingAnswer(screen: string, agentId: string): "answered" | "failed" | null {
  if (agentId === "antigravity") return antigravityGreetingAnswer(screen);
  const rows = screen.split("\n");
  let greeting = -1;
  for (let index = rows.length - 1; index >= 0 && greeting < 0; index--) {
    if (GREETING_ROW.test(rows[index]!)) greeting = index;
  }
  if (greeting < 0) return null;
  let answered = false;
  // Under a tool call, a ⎿ row is that tool's output, whatever it says.
  let underTool = false;
  for (const row of rows.slice(greeting + 1)) {
    if (ANSWER_ROW.test(row)) underTool = TOOL_ROW.test(row);
    const cliOwn = !RESULT_ROW.test(row) || !underTool;
    if ((cliOwn && CLAUDE_FAILURE.test(row)) || CODEX_FAILURE.test(row)) return "failed";
    if (ANSWER_ROW.test(row) && !underTool) answered = true;
  }
  return answered ? "answered" : null;
}

/**
 * The same for agy. Its echoed greeting wraps onto indented rows that look
 * just like its answer, so the whole greeting has to be on screen before
 * anything under it counts, and failures are read before answers. A banner
 * above the greeting ("You are currently not signed in.") never counts, and an
 * answer counts only once agy is idle at its composer again.
 */
function antigravityGreetingAnswer(screen: string): "answered" | "failed" | null {
  const rows = screen.split("\n");
  const start = antigravityEcho(rows);
  if (start === null) {
    const signIn = AGY_SIGN_IN_HEADING.test(screen) && AGY_SIGN_IN_KEYS.test(screen);
    return signIn && !rows.some((row) => GREETING_ROW.test(row)) ? "failed" : null;
  }
  let composer = -1;
  for (let index = rows.length - 3; index >= start.end && composer < 0; index--) {
    if (
      AGY_RULE.test(rows[index]!) &&
      AGY_COMPOSER_ROW.test(rows[index + 1]!) &&
      AGY_RULE.test(rows[index + 2]!)
    ) {
      composer = index;
    }
  }
  const transcript = rows.slice(start.end, composer < 0 ? rows.length : composer);
  const blocks: { cli: boolean; failure: boolean; text: string }[] = [];
  for (const row of transcript) {
    const last = blocks.at(-1);
    // A rule the model drew separates prose like a blank row, and is no answer itself.
    if (row.trim().length === 0 || AGY_RULE.test(row)) {
      blocks.push({ cli: false, failure: false, text: "" });
    } else if (AGY_CLI_ROW.test(row) || !last || last.text === "") {
      const cli = AGY_CLI_ROW.test(row);
      blocks.push({ cli, failure: cli && row.startsWith("⚠"), text: row.trim() });
    } else {
      last.text += ` ${row.trim()}`;
    }
  }
  if (blocks.some((block) => block.failure && AGY_FAILURE.test(block.text))) return "failed";
  if (composer < 0 || transcript.some((row) => AGY_TOOL_ROW.test(row))) return null;
  const footer = rows.slice(composer + 3).find((row) => row.trim().length > 0);
  if (!footer || !AGY_IDLE_FOOTER.test(footer)) return null;
  return blocks.some((block) => !block.cli && block.text !== "") ? "answered" : null;
}

/** Where agy's echo of the greeting starts and ends: the latest one that is the whole greeting. */
function antigravityEcho(rows: string[]): { end: number } | null {
  for (let start = rows.length - 1; start >= 0; start--) {
    if (!GREETING_ROW.test(rows[start]!)) continue;
    let echoed = rows[start]!.replace(/^\s*[❯›>]/, "").replace(/\s+/g, "");
    let end = start + 1;
    for (; end < rows.length && echoed.length < GREETING_TEXT.length; end++) {
      echoed += rows[end]!.replace(/\s+/g, "");
    }
    if (echoed === GREETING_TEXT) return { end };
  }
  return null;
}

export type AssistantReadiness = "ready" | "timed-out" | "agent-error" | "consent-withdrawn";

export interface AssistantReadinessIo {
  agentId: string;
  /** The assistant's own session folder: the only one whose trust question is answered. */
  cwd: string;
  /** The latest screen, or null when it couldn't be read this time. */
  screen(): Promise<string | null>;
  /** Choose `answer` on the trust question now on screen. */
  answerTrust(answer: string): Promise<void>;
  /** Asked again before each look at the screen and before anything is typed; false stops the wait. */
  authorized(): boolean;
  /**
   * False when the assistant started on work of its own (a schedule's prompt,
   * #16169), not the greeting: its prompt opening is ready, with no answer to
   * wait for.
   */
  greeted?: boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/**
 * Until the new assistant has answered its greeting, answering only its own
 * folder-trust question. A CLI that answers with a failure (signed out, its
 * account refused) is no assistant to hand work to; one at its prompt that
 * hasn't answered yet is given the benefit of the doubt once its time is up.
 */
export async function untilAssistantReady(io: AssistantReadinessIo): Promise<AssistantReadiness> {
  const trust = TRUST_ANSWERS[io.agentId];
  const deadline = io.now() + READY_WAIT_MS;
  let promptAt: number | null = null;
  // Ready is what the latest screen shows, never one seen earlier.
  let atPromptNow = false;
  while (io.now() < deadline) {
    if (!io.authorized()) return "consent-withdrawn";
    const screen = await io.screen();
    atPromptNow = false;
    if (screen !== null) {
      if (trust && trust.question.test(screen) && namesFolder(screen, io.cwd)) {
        if (!io.authorized()) return "consent-withdrawn";
        await io.answerTrust(trust.answer);
      } else {
        const answer = greetingAnswer(screen, io.agentId);
        if (answer === "failed") return "agent-error";
        if (atPrompt(screen)) {
          atPromptNow = true;
          promptAt ??= io.now();
          if (io.greeted === false) return "ready";
          if (answer === "answered" || io.now() - promptAt >= GREETING_WAIT_MS) return "ready";
        }
      }
    }
    await io.sleep(READY_POLL_MS);
  }
  return atPromptNow ? "ready" : "timed-out";
}
