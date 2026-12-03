import { describe, expect, it } from "vitest";
import {
  GREETING_WAIT_MS,
  READY_POLL_MS,
  untilAssistantReady,
  type AssistantReadinessIo,
} from "../assistantReadiness.js";

// Screens below are agy 1.5.23 at 120 columns, rendered from its own output.
const BANNER = [
  "      ▄▀▀▄        Antigravity CLI 1.5.23",
  "     ▀▀▀▀▀▀       Gemini API key",
  "    ▀▀▀▀▀▀▀▀      Gemini 3.1 Pro (Low)",
  "   ▄▀▀    ▀▀▄     /Users/me/Library/Application Support/Daintree/help-sessions/9630935fa5c2fbb7",
  "  ▄▀▀      ▀▀▄",
  "",
  "────────────────────────────────────────────────────────────",
];
const ECHO = [
  "> Daintree started you so the user's main assistant, on another machine, can hand you work on this one. Nothing to do",
  "  yet: reply with one short sentence saying you're ready.",
];
const RULE = "─".repeat(120);
const COMPOSER = [RULE, ">", RULE];
const IDLE = `? for shortcuts${" ".repeat(85)}Gemini 3.1 Pro · low`;
const BUSY = `esc to cancel${" ".repeat(87)}Gemini 3.1 Pro · low`;

const agyScreen = (body: string[], footer = IDLE, banner = BANNER) =>
  [...banner, ...ECHO, ...body, ...COMPOSER, footer].join("\n");

const ANSWERED = agyScreen(["", "  I'm ready to take on work whenever you send it over.", ""]);
const GENERATING = agyScreen(["⣷  Generating..."], BUSY);
const BAD_KEY = agyScreen([
  "",
  "⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key.,",
  "Status: INVALID_ARGUMENT, Details: []",
  "Error ID: 3731103e-17d1-4d78-9363-12245d2f2515-1",
  "",
]);
const QUOTA = agyScreen([
  "",
  "⚠ agent executor error: generating and executing: Error 429, Message: Resource has been exhausted (e.g. check quota).,",
  "Status: RESOURCE_EXHAUSTED, Details: []",
  "Error ID: 9464325a-de5b-46db-a9a3-4a30a3f865bf-9",
  "",
]);
const SIGNED_OUT = [
  "     ▄▀▀▄",
  "    ▀▀▀▀▀▀",
  "   ▀▀▀▀▀▀▀▀",
  "  ▄▀▀    ▀▀▄",
  " ▄▀▀      ▀▀▄",
  "",
  " Welcome to the Antigravity CLI. You are currently not signed in.",
  "",
  " Select login method:",
  " > 1. Google OAuth",
  "   2. Use a Google Cloud project",
  "",
  "   ↑/↓ Navigate · enter Select",
].join("\n");

/** Each look at the screen takes the next one, then stays on the last. */
function run(screens: string[], options: Partial<AssistantReadinessIo> = {}) {
  let clock = 0;
  const queue = [...screens];
  const io: AssistantReadinessIo = {
    agentId: "antigravity",
    cwd: "/Users/me/Library/Application Support/Daintree/help-sessions/9630935fa5c2fbb7",
    screen: async () => (queue.length > 1 ? queue.shift()! : queue[0]!),
    answerTrust: async () => {},
    authorized: () => true,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...options,
  };
  return untilAssistantReady(io).then((result) => ({ result, elapsed: clock }));
}

describe("untilAssistantReady with Antigravity (#18329)", () => {
  it("is ready on the look that shows agy's answer, not after the greeting timeout", async () => {
    const { result, elapsed } = await run([GENERATING, GENERATING, ANSWERED]);
    expect(result).toBe("ready");
    expect(elapsed).toBe(2 * READY_POLL_MS);
  });

  it("never reads the echoed greeting's wrapped row as the answer", async () => {
    const echoOnly = agyScreen([""]);
    const { result, elapsed } = await run([echoOnly, ANSWERED]);
    expect(result).toBe("ready");
    expect(elapsed).toBe(READY_POLL_MS);
    // At its prompt with nothing under the greeting, it waits out the greeting.
    const waited = await run([echoOnly]);
    expect(waited.result).toBe("ready");
    expect(waited.elapsed).toBeGreaterThanOrEqual(GREETING_WAIT_MS);
  });

  it("reads past a thought block to the answer, but not a thought alone", async () => {
    const thought = agyScreen([
      "",
      "▸ Thought Process",
      "",
      "  I'm ready to take on work whenever you send it over.",
      "",
    ]);
    await expect(run([thought])).resolves.toEqual({ result: "ready", elapsed: 0 });
    const thoughtOnly = await run([agyScreen(["", "▸ Thought Process", ""])]);
    expect(thoughtOnly.elapsed).toBeGreaterThanOrEqual(GREETING_WAIT_MS);
  });

  it("reports a bad key or exhausted quota as the agent's error at once", async () => {
    await expect(run([BAD_KEY])).resolves.toEqual({ result: "agent-error", elapsed: 0 });
    await expect(run([QUOTA])).resolves.toEqual({ result: "agent-error", elapsed: 0 });
  });

  it("keeps waiting while agy retries a refused model call", async () => {
    const retrying = agyScreen(["⣽  Model unavailable (attempt 1/9), retrying in 4s..."], BUSY);
    const { result, elapsed } = await run([retrying, retrying, QUOTA]);
    expect(result).toBe("agent-error");
    expect(elapsed).toBe(2 * READY_POLL_MS);
  });

  it("reports the login picker of a signed-out agy as the agent's error", async () => {
    await expect(run([SIGNED_OUT])).resolves.toEqual({ result: "agent-error", elapsed: 0 });
  });

  it("ignores a not-signed-in banner above the greeting, and errors that aren't about access", async () => {
    const oauthBanner = [" Welcome to the Antigravity CLI. You are currently not signed in.", ""];
    await expect(run([agyScreen(["", "  Ready.", ""], IDLE, oauthBanner)])).resolves.toEqual({
      result: "ready",
      elapsed: 0,
    });
    const dropped = agyScreen([
      "",
      "⚠ agent executor error: generating and executing: connection reset by peer",
      "",
    ]);
    const { result, elapsed } = await run([dropped]);
    expect(result).toBe("ready");
    expect(elapsed).toBeGreaterThanOrEqual(GREETING_WAIT_MS);
  });

  it("counts nothing under a greeting scrolled partly off the screen it reads", async () => {
    const clipped = [ECHO[1]!, "", "  I'm ready.", "", ...COMPOSER, IDLE].join("\n");
    const { elapsed } = await run([clipped]);
    expect(elapsed).toBeGreaterThanOrEqual(GREETING_WAIT_MS);
  });

  it("is ready at its prompt with no answer to wait for when it started on work of its own", async () => {
    await expect(run([agyScreen([""])], { greeted: false })).resolves.toEqual({
      result: "ready",
      elapsed: 0,
    });
  });

  it("reads Codex's screens as before, leaving agy's plain prose to agy", async () => {
    const codex = ANSWERED.replace(IDLE, "› Ask Codex to do anything");
    const { elapsed } = await run([codex], { agentId: "codex" });
    expect(elapsed).toBeGreaterThanOrEqual(GREETING_WAIT_MS);
    await expect(
      run([BAD_KEY.replace(IDLE, "context left")], { agentId: "codex" })
    ).resolves.toMatchObject({ result: "ready" });
  });
});
