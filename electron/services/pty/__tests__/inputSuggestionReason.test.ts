import headless, { type Terminal as HeadlessTerminal } from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inputSuggestionRuleFor,
  observeInputLine,
} from "../../../../shared/utils/terminalInputLine.js";
import type { ActivityStateMetadata } from "../../ActivityMonitor.js";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import {
  readVisibleActivityLines,
  readVisibleLinesWithoutSuggestion,
} from "../analysis/headlessViewport.js";
import { InThreadAnalysisBackend } from "../analysis/InThreadAnalysisBackend.js";
import type { TerminalInfo } from "../types.js";

const COLS = 100;
const ROWS = 24;
const RULE = "─".repeat(COLS);
/** The two rows Claude Code draws under its box: a status line and the permission mode. */
const FOOTER = ["  Opus 5.5 · main · 42% context", "  ⏵⏵ accept edits on (shift+tab to cycle)"];
const STATEMENT = "⏺ The parser handles empty input now, and its tests pass.";
const QUESTION = "⏺ The parser is fixed. Do you want the lexer changed too?";

const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
/** The suggestion as the CLI draws it when it paints its own cursor on the first cell. */
const painted = (text: string) => `\x1b[7m${text[0]}\x1b[27m${dim(text.slice(1))}`;

/** A session long enough to fill the pane, so what follows sits at its bottom. */
const HISTORY = Array.from({ length: ROWS }, (_, i) => `  ⎿  Read src/parser/part${i}.ts`);

function screen(reply: string, input: string): string {
  return [...HISTORY, reply, "", RULE, `❯\u00a0${input}`, RULE, ...FOOTER].join("\r\n");
}

type ActivityListener = (state: string, metadata: ActivityStateMetadata | undefined) => void;

interface Harness {
  feed(data: string): void;
  startMonitor(): void;
  dispose(): void;
}

function sessionHarness(onActivity: ActivityListener): Harness {
  const session = new AnalysisSession(
    {
      terminalId: "suggestion",
      cols: COLS,
      rows: ROWS,
      scrollback: 1000,
      restore: false,
      spawnedAt: 1,
      epoch: 1,
    },
    (message) => {
      if (message.type === "activity-state") onActivity(message.state, message.metadata);
    }
  );
  return {
    feed: (data) => session.feedChunk(data, { agentLive: true }),
    startMonitor: () =>
      session.startMonitor({
        agentId: "claude",
        initialState: "busy",
        skipInitialStateEmit: true,
        hasProcessValidator: false,
      }),
    dispose: () => session.free(),
  };
}

function inThreadHarness(onActivity: ActivityListener): Harness {
  const backend = new InThreadAnalysisBackend({
    terminalId: "suggestion",
    terminalInfo: {
      id: "suggestion",
      spawnedAt: 1,
      contentEpoch: 0,
      ptyProcess: { pid: 0 },
    } as unknown as TerminalInfo,
    cols: COLS,
    rows: ROWS,
    scrollback: 1000,
    restore: false,
    processTreeCache: null,
    isAgentLive: () => true,
    onActivityState: (_spawnedAt, state, metadata) => onActivity(state, metadata),
    onWaitingTimeout: () => {},
    onBootComplete: () => {},
    onViewport: () => {},
    onOutputPromotion: () => {},
  });
  return {
    feed: (data) => backend.feedChunk(data, { agentLive: true }),
    startMonitor: () =>
      backend.startMonitor({ agentId: "claude", initialState: "busy", skipInitialStateEmit: true }),
    dispose: () => {
      backend.stopMonitor();
      backend.flushOutputProgressSample();
      backend.release();
    },
  };
}

describe.each([
  ["AnalysisSession", sessionHarness],
  ["InThreadAnalysisBackend", inThreadHarness],
])("%s waiting reason over a suggested next prompt (#18581)", (_name, makeHarness) => {
  const harnesses: Harness[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    while (harnesses.length) harnesses.pop()!.dispose();
    vi.useRealTimers();
  });

  /** A busy Claude pane left to settle on `drawn`, and every idle update it has published. */
  async function settleOn(drawn: string) {
    const idle: Array<ActivityStateMetadata | undefined> = [];
    const harness = makeHarness((state, metadata) => {
      if (state === "idle") idle.push(metadata);
    });
    harnesses.push(harness);
    harness.startMonitor();
    harness.feed(drawn);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(idle).toHaveLength(1);
    return { harness, idle };
  }

  async function settledReason(reply: string, input: string) {
    return (await settleOn(screen(reply, input))).idle[0]?.waitingReason;
  }

  it.each([
    ["ending in a question mark", dim("should the lexer change too?")],
    ["under a painted cursor", painted("What about the lexer?")],
    ["wrapped onto a question mark", `${dim("change the lexer")}\r\n  ${dim("and the parser?")}`],
    [
      "wrapped onto a question word",
      `${dim("change it.")}\r\n  ${dim("Should the parser change")}`,
    ],
    ["with an approval's words", dim("proceed? and allow once")],
    ["with an error's words", dim("fix the connection refused error")],
    ["numbered like a selector's option", dim("1. Yes, fix the lexer")],
  ])("reads a statement over a suggestion %s as a prompt", async (_, input) => {
    expect(await settledReason(STATEMENT, input)).toBe("prompt");
  });

  it.each([
    ["a statement", dim("fix the lexer")],
    ["a question", dim("should the lexer change too?")],
    ["words that suppress a question", dim("see why the build failed")],
    ["two rows", `${dim("change the lexer")}\r\n  ${dim("and the parser")}`],
  ])("still reads the agent's own question over a suggestion of %s", async (_, input) => {
    expect(await settledReason(QUESTION, input)).toBe("question");
  });

  it("reaches no further up the transcript for a suggestion's wrapped row", async () => {
    // The tenth row with text from the bottom without the wrapped row, the last
    // one read for an approval, and the eleventh with it.
    const reply = [
      "Do you want to proceed?",
      "I retried the build.",
      "The lexer passed.",
      "The parser passed.",
      "All checks passed.",
    ].join("\r\n");
    const input = `${dim("fix the lexer now")}\r\n  ${dim("and the parser")}`;
    expect(await settledReason(reply, input)).toBe("prompt");
    expect(await settledReason(reply, dim("fix the lexer now"))).toBe("approval");
  });

  it("still reads a question above a suggestion as tall as the window", async () => {
    const words = ["add", "regression", "coverage", "for", "the", "parser", "too"];
    const input = words.map((word, i) => `${i === 0 ? "" : "  "}${dim(word)}`).join("\r\n");
    expect(await settledReason(QUESTION, input)).toBe("question");
  });

  it("still reads the limit that stopped the agent above a suggestion", async () => {
    const banner = "  ⎿  You've hit your weekly limit · resets Oct 2 at 9pm";
    expect(await settledReason(banner, dim("open the PR?"))).toBe("error");
    expect(await settledReason(banner, `${dim("open the PR")}\r\n  ${dim("now?")}`)).toBe("error");
  });

  it("still reads words typed in the box", async () => {
    expect(await settledReason(STATEMENT, "should the lexer change too?")).toBe("question");
  });

  it("never reports a box holding a suggestion as empty", async () => {
    const { idle } = await settleOn(screen(STATEMENT, dim("should the lexer change too?")));
    expect(idle[0]).toMatchObject({ waitingReason: "prompt", promptDrawnAt: expect.any(Number) });
    expect(idle[0]).not.toHaveProperty("inputRowEmpty");
  });

  /** Redraws what the input row holds past its glyph, three rows above the cursor. */
  const redrawInput = (input: string) => `\x1b7\x1b[3A\x1b[3G\x1b[K${input}\x1b8`;

  it("publishes nothing for a suggestion drawn after the settle, only for its clearing", async () => {
    const { harness, idle } = await settleOn(screen(STATEMENT, ""));
    expect(idle[0]).toMatchObject({ waitingReason: "prompt", inputRowEmpty: true });
    harness.feed(redrawInput(dim("should the lexer change too?")));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(idle).toHaveLength(1);

    // The empty row is news again only because the suggestion had filled it.
    harness.feed(redrawInput(""));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(idle).toHaveLength(2);
    expect(idle[1]).toMatchObject({ waitingReason: "prompt", inputRowEmpty: true });
  });

  it("sees a dialog closed into a suggestion that holds an approval's words", async () => {
    const dialog = [
      ...HISTORY,
      RULE,
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
      "",
      " esc to cancel",
    ].join("\r\n");
    const { harness, idle } = await settleOn(dialog);
    expect(idle[0]).toMatchObject({ waitingReason: "approval" });
    harness.feed(`\x1b[2J\x1b[H${screen(STATEMENT, dim("proceed? and allow once"))}`);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(idle.at(-1)).toMatchObject({ approvalHeld: true });
  });
});

describe("readVisibleLinesWithoutSuggestion", () => {
  const terminals: HeadlessTerminal[] = [];

  afterEach(() => {
    while (terminals.length) terminals.pop()!.dispose();
  });

  async function terminalShowing(output: string, cols = 40, rows = 10) {
    const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
    terminals.push(terminal);
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    return terminal;
  }

  const box = (input: string, cols = 40) =>
    ["⏺ Done.", "─".repeat(cols), `❯\u00a0${input}`, "─".repeat(cols), "  footer"].join("\r\n");
  const inputRow = (lines: string[]) => lines.findIndex((line) => line.startsWith("❯"));

  it.each([
    ["a dim suggestion", dim("open the PR?"), "suggestion", "open the PR?"],
    ["a painted cursor", painted("open the PR?"), "suggestion", "open the PR?"],
    // The CLI moves the cursor over the gap rather than writing a space.
    [
      "a painted one-letter word",
      `\x1b[7ma\x1b[27m\x1b[2m\x1b[1Ctest\x1b[22m`,
      "suggestion",
      "a test",
    ],
    [
      "a painted wide character",
      `\x1b[7m解\x1b[27m${dim("析器を直す?")}`,
      "suggestion",
      "解析器を直す?",
    ],
    ["a typed draft", "open the PR?", "typed", "open the PR?"],
    ["a typed character and a dim hint", `\x1b[7my\x1b[27m ${dim("[n]")}`, "typed", "y"],
    ["a placeholder", dim('Try "fix lint errors"'), "empty", ""],
    ["an empty box", "", "empty", ""],
  ])("agrees with the serialized reading of %s", async (_, input, state, text) => {
    const terminal = await terminalShowing(box(input));
    const addon = new serialize.SerializeAddon();
    terminal.loadAddon(addon);
    const rule = inputSuggestionRuleFor("claude");
    expect(observeInputLine(addon.serialize(), rule).inputLine).toEqual({ state, text });

    const drawn = readVisibleActivityLines(terminal, 10);
    const at = inputRow(drawn);
    const expected = drawn.map((line, i) =>
      i === at && state === "suggestion" ? "❯\u00a0" : line
    );
    const read = readVisibleLinesWithoutSuggestion(terminal, 10, "claude");
    expect(read.lines.map((line) => line.trimEnd())).toEqual(
      expected.map((line) => line.trimEnd())
    );
    expect(read.inputRow).toBe(state === "suggestion" ? at : undefined);
    expect(read.extraRows).toBe(0);
  });

  it("drops the words on rows the terminal itself wrapped a suggestion onto", async () => {
    const terminal = await terminalShowing(box(dim("change the parser then?"), 20), 20);
    const drawn = readVisibleActivityLines(terminal, 10);
    const at = inputRow(drawn);
    expect(terminal.buffer.active.getLine(at + 1)?.isWrapped).toBe(true);
    expect(drawn[at + 1]).toMatch(/^\S.*\?$/);

    const read = readVisibleLinesWithoutSuggestion(terminal, 10, "claude");
    expect(read.lines.slice(at, at + 2).map((line) => line.trim())).toEqual(["❯", "│"]);
    expect(read.lines).toHaveLength(drawn.length);
    expect(read).toMatchObject({ inputRow: at, extraRows: 1 });
  });

  it("finds the box in a frame the pane was narrowed under", async () => {
    const terminal = await terminalShowing(box(dim("open the PR?")));
    terminal.resize(38, 10);
    const drawn = readVisibleActivityLines(terminal, 10);
    const at = inputRow(drawn);
    expect(drawn[at - 1]).toBe("──");
    expect(readVisibleLinesWithoutSuggestion(terminal, 10, "claude").lines[at]!.trim()).toBe("❯");
  });

  it("finds a box whose top edge has scrolled off", async () => {
    const terminal = await terminalShowing(
      box(`${dim("open the PR")}\r\n  ${dim("then merge?")}`),
      40,
      4
    );
    const read = readVisibleLinesWithoutSuggestion(terminal, 4, "claude");
    expect(read.lines.map((line) => line.trim())).toEqual(["❯", "│", "─".repeat(40), "footer"]);
  });

  it("reads the active alternate screen, and a box cut by the rows asked for", async () => {
    const terminal = await terminalShowing(
      `${box("typed below")}\x1b[?1049h\x1b[H${"\r\n".repeat(5)}${box(dim("open the PR?"))}`
    );
    const read = readVisibleLinesWithoutSuggestion(terminal, 3, "claude");
    expect(read.lines.map((line) => line.trim())).toEqual(["❯", "─".repeat(40), "footer"]);
    expect(read.inputRow).toBe(0);
    // Asked for fewer rows than reach the input row, there is none to point at.
    expect(readVisibleLinesWithoutSuggestion(terminal, 2, "claude").inputRow).toBeUndefined();
  });

  it("leaves the screen of an agent with no box rule as drawn", async () => {
    const terminal = await terminalShowing(box(dim("open the PR?")));
    const drawn = { lines: readVisibleActivityLines(terminal, 10), extraRows: 0 };
    expect(readVisibleLinesWithoutSuggestion(terminal, 10, "gemini")).toEqual(drawn);
    expect(readVisibleLinesWithoutSuggestion(terminal, 10, undefined)).toEqual(drawn);
  });
});
