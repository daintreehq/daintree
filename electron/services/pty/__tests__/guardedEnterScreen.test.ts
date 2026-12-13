import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  composerHoldsExactly,
  composerShowsEmpty,
  showsSelectorAtEnter,
} from "../guardedEnterScreen.js";
import {
  registerPluginAgents,
  unregisterPluginAgents,
} from "../../../../shared/config/pluginAgentRegistry.js";
import { endsOnChoiceSelector } from "../WaitingReasonClassifier.js";
import {
  captureTerminalTail,
  inputSuggestionRuleFor,
  readInputBoxScreen,
} from "../../../../shared/utils/terminalInputLine.js";
import { serializeCastAt, serializeOutput } from "../../__tests__/replay/serializedScreen.js";
import {
  AGY_DIALOGS,
  AGY_IDLE_AFTER_ANSWER,
} from "../../../../shared/utils/__tests__/fixtures/antigravityDialogs.js";

const FIXTURES = fileURLToPath(new URL("../../__tests__/fixtures/input-line/", import.meta.url));
/** Claude Code 2.1.329: `/restart` over its slash-command list, then `/effort ` beside its argument hint. */
const CLAUDE_SLASH = `${FIXTURES}claude-slash-command.cast`;
const CODEX_APPROVAL = `${FIXTURES}codex-approval.cast`;
const CODEX_COMPOSER = `${FIXTURES}codex-composer.cast`;
/** Pi 1.10.0, a plugin-contributed agent whose editor has no prompt glyph (#18476). */
const PI_EDITOR = `${FIXTURES}pi-editor.cast`;

const RULE = "─".repeat(60);

/** `rows` drawn top to bottom and serialized as the pty-host serializes a mirror. */
function frame(rows: readonly string[]): Promise<string> {
  return serializeOutput(rows.join("\r\n"), 80, 24);
}

/** Whether the whole screen, down to its last row drawn, ends on a selector. */
function wholeScreenSelector(serialized: string, agentId: string): boolean {
  const { rows } = readInputBoxScreen(serialized, inputSuggestionRuleFor(agentId));
  while (rows.length > 0 && rows.at(-1)!.trim() === "") rows.pop();
  return endsOnChoiceSelector(rows, undefined, agentId);
}

describe("showsSelectorAtEnter (#17984)", () => {
  it("sees a permission dialog drawn in the composer's place", async () => {
    const screen = await frame([
      "⏺ Bash(rm -rf build)",
      "",
      RULE,
      " Bash command",
      "",
      "   rm -rf build",
      "   Remove the build output",
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for rm commands in /repo",
      "   3. No, and tell Claude what to do differently (esc)",
      "",
      " Esc to cancel · Tab to amend",
    ]);
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("claude")).belowBox).toBeNull();
    expect(showsSelectorAtEnter(screen, "claude")).toBe(true);
  });

  it("sees a dialog drawn high on a screen left blank below it", async () => {
    const dialog = [" Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"];
    // A row painted in a background of its own at the foot of the screen, as
    // a tinted TUI paints them, keeps the empty rows between in the read.
    const footer = "\x1b[24;1H\x1b[48;5;236m\x1b[K\x1b[0m";
    const screen = await serializeOutput(dialog.join("\r\n") + footer, 80, 24);
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("claude")).rows.length).toBe(24);
    expect(showsSelectorAtEnter(screen, "claude")).toBe(true);
  });

  it.each([
    ["a numbered selector", [" ❯ 1. Allow", "   2. Deny"]],
    [
      "an unnumbered selector under Claude's own footer",
      [" ❯ Keep auto (1m tokens)", "   Switch to Sonnet", " ↑/↓ to navigate · enter to confirm"],
    ],
  ])("sees %s drawn right under a composer still holding the line", async (_, selector) => {
    // A tinted row at the foot keeps the blank rows above it in the read.
    const foot = "\x1b[24;1H\x1b[48;5;236m\x1b[K\x1b[0m";
    const screen = await frame(["⏺ Done.", RULE, "❯ wake up", RULE, ...selector, foot]);
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("claude")).belowBox).not.toBeNull();
    // Read as one block with the box's rule, the screen looks like a composer.
    expect(wholeScreenSelector(screen, "claude")).toBe(false);
    expect(showsSelectorAtEnter(screen, "claude")).toBe(true);
  });

  it("passes a captured line over Claude Code's slash-command list", async () => {
    const screen = await serializeCastAt(CLAUDE_SLASH, "slash-list");
    const { rows, belowBox } = readInputBoxScreen(screen, inputSuggestionRuleFor("claude"));
    // The list sits under the box, its selected row marked with the prompt glyph.
    expect(belowBox).not.toBeNull();
    expect(rows.slice(belowBox!).some((row) => /^\s*❯ \/restart\b/.test(row))).toBe(true);
    expect(showsSelectorAtEnter(screen, "claude")).toBe(false);
  });

  it("passes a captured line beside its argument hint", async () => {
    const screen = await serializeCastAt(CLAUDE_SLASH, "argument-hint");
    const { rows } = readInputBoxScreen(screen, inputSuggestionRuleFor("claude"));
    expect(rows.some((row) => /^❯\s\/effort\s+\[low\|medium\|/.test(row))).toBe(true);
    expect(showsSelectorAtEnter(screen, "claude")).toBe(false);
  });

  it.each([
    ["a numbered list", ["❯ 1. Yes, ship it", "  2. Then tag the release"]],
    ["an approval phrase", ["❯ Do you want to proceed? Say yes if so."]],
  ])("passes the line's own text when it holds %s", async (_, box) => {
    const screen = await frame(["⏺ Done.", RULE, ...box, RULE, "  ? for shortcuts"]);
    expect(showsSelectorAtEnter(screen, "claude")).toBe(false);
  });

  it("passes a layout the box rule can't read, such as the older boxed composer", async () => {
    const screen = await frame([
      "⏺ Done.",
      "╭" + "─".repeat(40) + "╮",
      "│ > /restart" + " ".repeat(29) + "│",
      "╰" + "─".repeat(40) + "╯",
      "  ? for shortcuts",
    ]);
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("claude")).belowBox).toBeNull();
    expect(showsSelectorAtEnter(screen, "claude")).toBe(false);
  });

  it("passes a numbered list typed into Codex's tinted composer", async () => {
    const captured = await serializeCastAt(CODEX_COMPOSER, "multiline");
    // The second row is serialized with a cursor move between its words.
    const screen = captured.replace("first line", "1. add tests").replace("second", "2. run the");
    expect(screen).not.toBe(captured);
    // With the tint gone, the draft's rows are a numbered list under a highlight.
    expect(wholeScreenSelector(screen, "codex")).toBe(true);
    expect(showsSelectorAtEnter(screen, "codex")).toBe(false);
  });

  it("sees Codex's captured approval and passes its captured draft", async () => {
    expect(showsSelectorAtEnter(await serializeCastAt(CODEX_APPROVAL, "approval"), "codex")).toBe(
      true
    );
    expect(
      showsSelectorAtEnter(await serializeCastAt(CODEX_COMPOSER, "numbered-draft"), "codex")
    ).toBe(false);
  });
});

describe("showsSelectorAtEnter on Antigravity's dialogs (#18324)", () => {
  /** A 120-column pane, as the dialogs were captured in. */
  const agyFrame = (rows: readonly string[]) => serializeOutput(rows.join("\r\n"), 120, 40);

  for (const [name, dialog] of Object.entries(AGY_DIALOGS)) {
    it(`holds an Enter over the ${name} dialog`, async () => {
      expect(showsSelectorAtEnter(await agyFrame(dialog), "antigravity")).toBe(true);
    });
  }

  it("holds an Enter over a dialog whose highlight is more than twelve rows up", async () => {
    const command = [...AGY_DIALOGS.command];
    const at = command.indexOf("settings.json)") + 1;
    const tall = [
      ...command.slice(0, at),
      ...Array.from({ length: 8 }, (_, i) => `continued description ${i}`),
      ...command.slice(at),
    ];
    expect(showsSelectorAtEnter(await agyFrame(tall), "antigravity")).toBe(true);
  });

  it("holds an Enter over a dialog whose wrapped option starts a row with a number", async () => {
    const wrapped = AGY_DIALOGS.command.map((row) =>
      row === "settings.json)" ? "9. artifacts)" : row
    );
    expect(showsSelectorAtEnter(await agyFrame(wrapped), "antigravity")).toBe(true);
  });

  it("reads the dialogs by Antigravity's footer alone", async () => {
    for (const dialog of Object.values(AGY_DIALOGS)) {
      expect(showsSelectorAtEnter(await agyFrame(dialog), "codex")).toBe(false);
    }
  });

  it("passes an Enter at the input box once the dialog is answered", async () => {
    expect(showsSelectorAtEnter(await agyFrame(AGY_IDLE_AFTER_ANSWER), "antigravity")).toBe(false);
  });
});

describe("composerHoldsExactly (#18300)", () => {
  /** Claude Code at its prompt, its composer drawn as `composer` rows. */
  function claudePrompt(...composer: string[]): Promise<string> {
    return frame([
      "⏺ Done.",
      RULE,
      `❯ ${composer[0]}`,
      ...composer.slice(1),
      RULE,
      "  ? for shortcuts",
    ]);
  }

  it("takes the body alone in the composer", async () => {
    expect(composerHoldsExactly(await claudePrompt("wake up"), "claude", "wake up")).toBe(true);
  });

  it("takes a body over 200 characters the composer wrapped onto several rows", async () => {
    const words = Array.from({ length: 50 }, (_, i) => `word${i}`);
    const body = words.join(" ");
    expect(body.length).toBeGreaterThan(200);
    const rows = [words.slice(0, 17), words.slice(17, 34), words.slice(34)].map((w) => w.join(" "));
    const screen = await claudePrompt(rows[0]!, `  ${rows[1]}`, `  ${rows[2]}`);
    expect(composerHoldsExactly(screen, "claude", body)).toBe(true);
    expect(composerHoldsExactly(screen, "claude", `${body} more`)).toBe(false);
  });

  it("takes a body the composer wrapped mid-word", async () => {
    const screen = await claudePrompt("please review the pull reque", "  st before merging");
    expect(
      composerHoldsExactly(screen, "claude", "please review the pull request before merging")
    ).toBe(true);
  });

  it("refuses spacing inside a row that differs from the body's", async () => {
    expect(composerHoldsExactly(await claudePrompt("wakeup"), "claude", "wake up")).toBe(false);
    expect(composerHoldsExactly(await claudePrompt("wake up"), "claude", "wakeup")).toBe(false);
  });

  it.each([
    ["more text after the body", "wake up and more"],
    ["only part of the body", "wake"],
    ["other text", "stop"],
  ])("refuses %s", async (_label, shown) => {
    expect(composerHoldsExactly(await claudePrompt(shown), "claude", "wake up")).toBe(false);
  });

  it("refuses an empty composer", async () => {
    expect(composerHoldsExactly(await frame(["⏺ Done.", RULE, "❯ ", RULE]), "claude", "x")).toBe(
      false
    );
  });

  it("refuses a composer with a selector drawn under it", async () => {
    expect(
      composerHoldsExactly(await frame(["⏺ Done.", RULE, "❯ wake", RULE]), "claude", "wake")
    ).toBe(true);
    const screen = await frame(["⏺ Done.", RULE, "❯ wake", RULE, " ❯ 1. Allow", "   2. Deny"]);
    expect(composerHoldsExactly(screen, "claude", "wake")).toBe(false);
  });

  it("refuses a frame the run left above the shell line that relaunched it", async () => {
    const screen = await frame(["⏺ Done.", RULE, "❯ wake", RULE, "", "~/project % claude"]);
    expect(composerHoldsExactly(screen, "claude", "wake")).toBe(false);
  });

  it("refuses the alternate screen", async () => {
    const screen = await serializeOutput(
      "\x1b[?1049h" + ["⏺ Done.", RULE, "❯ wake", RULE].join("\r\n"),
      80,
      24
    );
    expect(composerHoldsExactly(screen, "claude", "wake")).toBe(false);
  });

  it("refuses an agent whose input box it can't find", async () => {
    expect(composerHoldsExactly(await claudePrompt("wake"), undefined, "wake")).toBe(false);
  });

  it("takes Claude Code's collapsed paste only alone and with a count that fits the body", async () => {
    const body = "one\ntwo\nthree\nfour";
    for (const [shown, holds] of [
      ["[Pasted text #1 +3 lines]", true],
      ["[Pasted text #4 +4 lines]", true],
      ["[Pasted text #1 +5 lines]", false],
      ["[Pasted text #1 +3 lines] and also", false],
    ] as const) {
      expect(composerHoldsExactly(await claudePrompt(shown), "claude", body), shown).toBe(holds);
    }
    // A one-line body is never collapsed to a line count.
    expect(
      composerHoldsExactly(await claudePrompt("[Pasted text #1 +0 lines]"), "claude", "x")
    ).toBe(false);
  });

  it("takes Codex's collapsed paste with the body's character count, in code points", async () => {
    const screen = await serializeCastAt(CODEX_COMPOSER, "pasted");
    expect(composerHoldsExactly(screen, "codex", "😀".repeat(1439))).toBe(true);
    expect(composerHoldsExactly(screen, "codex", "😀".repeat(1438))).toBe(false);
    expect(composerHoldsExactly(screen, "codex", "x".repeat(1440))).toBe(false);
  });

  it("takes a placeholder only from the CLI that draws it", async () => {
    const body = "x".repeat(1439);
    expect(
      composerHoldsExactly(await claudePrompt("[Pasted Content 1439 chars]"), "claude", body)
    ).toBe(false);
  });
});

describe("a plugin agent's editor reader (#18476)", () => {
  beforeAll(() => {
    registerPluginAgents("acme.pi", [
      {
        id: "pi",
        name: "Pi",
        command: "pi",
        color: "#3366ff",
        iconId: "claude",
        inputLine: { reader: "pi-editor" },
      },
    ]);
  });
  afterAll(() => unregisterPluginAgents("acme.pi"));

  // Pi 1.10.0 runs on the alternate screen, which every guarded read already
  // refuses, so these read its frames as a regular-mode Pi draws them.
  const mainBuffer = (screen: string) =>
    screen.slice(screen.lastIndexOf("\x1b[?1049h") + "\x1b[?1049h".length);
  const EDGE = "\x1b[38;5;8m" + "─".repeat(40) + "\x1b[39m";

  it("is read for status but never shows a guarded Enter an empty box", async () => {
    const blank = mainBuffer(await serializeCastAt(PI_EDITOR, "finished"));
    expect(captureTerminalTail(blank, 20, true, "pi").inputLine.state).toBe("empty");
    expect(composerShowsEmpty(blank, "pi")).toBe(false);
  });

  it("never proves a held line from the editor", async () => {
    const screen = await serializeOutput(
      `Done.\r\n${EDGE}\r\nnext, open the PR\x1b[7m \x1b[27m\r\n${EDGE}\r\n~/proj`,
      80,
      24
    );
    expect(captureTerminalTail(screen, 20, true, "pi").inputLine).toEqual({
      state: "typed",
      text: "next, open the PR",
    });
    expect(composerHoldsExactly(screen, "pi", "next, open the PR")).toBe(false);
  });

  it("finds the editor under a selector left in the transcript", async () => {
    const screen = await serializeOutput(
      `Pick one:\r\n❯ 1. Yes\r\n  2. No\r\n${EDGE}\r\n\x1b[7m \x1b[27m\r\n${EDGE}\r\n~/proj`,
      80,
      24
    );
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("pi")).belowBox).toBe(6);
  });

  it("reads options drawn right under the editor as a CLI without a rule does", async () => {
    const screen = await serializeOutput(
      `Done.\r\n${EDGE}\r\n\x1b[7m \x1b[27m\r\n${EDGE}\r\n❯ 1. Yes\r\n  2. No`,
      80,
      24
    );
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("pi")).belowBox).toBe(4);
    expect(showsSelectorAtEnter(screen, "pi")).toBe(false);
  });

  it("never takes a selector's rules for the editor", async () => {
    const screen = await serializeCastAt(PI_EDITOR, "selector");
    expect(readInputBoxScreen(screen, inputSuggestionRuleFor("pi")).belowBox).toBeNull();
  });
});
