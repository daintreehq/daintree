import { describe, expect, it } from "vitest";
import { endsOnEmptyBand, inputRowShapeFor, readInputRow } from "../inputRowEvidence.js";

const RULE = "─".repeat(60);

function read(agentId: string | undefined, screen: string[]) {
  return readInputRow(screen, inputRowShapeFor(agentId));
}

describe("readInputRow (#18018)", () => {
  it.each<[string, string, string[], "empty" | "drawn"]>([
    [
      "Claude Code's empty input row in its rules",
      "claude",
      ["● Done.", "", RULE, "❯ ", RULE, "  ? for shortcuts"],
      "empty",
    ],
    [
      "Claude Code's placeholder",
      "claude",
      [
        "╭────╮",
        "│ ✻ Welcome │",
        "╰────╯",
        "",
        RULE,
        '❯ Try "fix lint errors"',
        RULE,
        "  ? for shortcuts",
      ],
      "empty",
    ],
    [
      "Claude Code's input row drawn high on a fresh pane",
      "claude",
      [RULE, "❯ ", RULE, "  ? for shortcuts", "", "", "", ""],
      "empty",
    ],
    [
      "Claude Code's input row holding a suggestion, under its status line",
      "claude",
      [RULE, "❯ run the tests", RULE, "  ~/project · main · opus"],
      "drawn",
    ],
    [
      "Claude Code's empty input row under a status line that opens with a glyph",
      "claude",
      [RULE, "❯ ", RULE, "❯ ~/project main"],
      "empty",
    ],
    [
      "Claude Code's empty input row under a status line ending on a path to claude",
      "claude",
      [RULE, "❯ ", RULE, "  Sonnet · 0% context · ~/src/claude"],
      "empty",
    ],
    [
      "Antigravity's framed input row over a footer its prompt patterns match",
      "antigravity",
      [RULE, ">", RULE, "? for shortcuts                       Gemini 3.7 Flash · high"],
      "empty",
    ],
    // agy 1.5.22 outside its default mode draws the mode in its empty row (#18315).
    [
      "Antigravity's empty input row in auto mode",
      "antigravity",
      [
        RULE,
        "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
        RULE,
        "? for shortcuts                       auto · Gemini 4 Neon · medium",
      ],
      "empty",
    ],
    [
      "Antigravity's empty input row in plan mode",
      "antigravity",
      [
        RULE,
        "> Plan mode: research & plan only (shift+tab to cycle)",
        RULE,
        "? for shortcuts                       plan · Gemini 4 Neon · medium",
      ],
      "empty",
    ],
    [
      "Antigravity's empty input row in accept-edits mode",
      "antigravity",
      [
        RULE,
        "> Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
        RULE,
        "? for shortcuts               accept-edits · Gemini 4 Neon · medium",
      ],
      "empty",
    ],
    [
      "Antigravity's mode cut short in a narrow pane",
      "antigravity",
      [
        RULE,
        "> Auto mode: edits & safe commands auto-approv...",
        RULE,
        "? for shortcuts      auto · Gemini 4 Neon · medium",
      ],
      "empty",
    ],
    [
      "Antigravity's input row holding a draft",
      "antigravity",
      [RULE, "> hello there", RULE, "                             plan · Gemini 4 Neon · medium"],
      "drawn",
    ],
    [
      "Antigravity's input row holding a draft as short as a mode's name cut short",
      "antigravity",
      [RULE, "> Plan mode:...", RULE, "                             plan · Gemini 4 Neon · medium"],
      "drawn",
    ],
    [
      "Codex's placeholder over a footer naming a directory with a # in it",
      "codex",
      ["", "› Ask Codex to do anything", "", "  ~/Projects/Research # Notes · main"],
      "empty",
    ],
    [
      "Codex's placeholder in its band",
      "codex",
      ["", "› Ask Codex to do anything", "", "  ⏎ send   ⌃J newline"],
      "empty",
    ],
    [
      "Gemini's boxed input row and its hint",
      "gemini",
      [
        "╭──────────────────────────────────────────╮",
        "│ >   Type your message or @path/to/file   │",
        "╰──────────────────────────────────────────╯",
      ],
      "drawn",
    ],
    [
      "OpenCode's boxed input row and its hint",
      "opencode",
      ['┃  Ask anything... "Fix a TODO in the codebase"', "┃", "  enter send"],
      "drawn",
    ],
    [
      "Kimi Code's boxed input row, matched with its edge",
      "kimi",
      ["", "│ >                                        │"],
      "empty",
    ],
    ["Cursor Agent's bare arrow", "cursor", ["  Cursor Agent", "", "→ "], "empty"],
    [
      "Cursor Agent's follow-up placeholder as the last row",
      "cursor",
      ["Welcome to Cursor Agent", "→ Add a follow-up", ""],
      "empty",
    ],
    [
      "Open Interpreter's inherited placeholder",
      "interpreter",
      ["", "› Ask Codex to do anything", "", "  ? for shortcuts"],
      "empty",
    ],
    [
      "Codex's placeholder drawn in colour",
      "codex",
      ["", "\x1b[2m› Ask Codex to do anything\x1b[0m", "", "  ⏎ send"],
      "empty",
    ],
    [
      "Codex's draft under its footer hint",
      "codex",
      ["› fix the tests", "", "  100% context left"],
      "drawn",
    ],
    [
      "a draft running on under an empty first line",
      "codex",
      ["", "›", "  keep this draft", "", "  100% context left"],
      "drawn",
    ],
    ["an agent with no declared prompt, at a bare glyph", "grok", ["READY", "❯"], "empty"],
    ["an agent with no declared prompt, its glyph alone", "grok", ["❯"], "empty"],
    ["an agent with no declared prompt, at a prompt it can't read", "grok", ["  λ "], "drawn"],
    ["an agent with no declared prompt, drawing its own text", "grok", ["Starting up…"], "drawn"],
  ])("reads %s", (_label, agentId, screen, expected) => {
    expect(read(agentId, screen)).toBe(expected);
  });

  it.each<[string, string, string[]]>([
    ["a blank screen", "claude", ["", "", ""]],
    [
      "the shell line that started the run, under a prompt glyph",
      "claude",
      ["❯ claude --resume 0b1c", ""],
    ],
    ["the shell line under a plain shell prompt", "claude", ["~/project $ claude", ""]],
    [
      "the shell line under a bare shell prompt left in the history above it",
      "claude",
      ["❯ ", "❯ ls", "src  package.json", "❯ claude", ""],
    ],
    [
      "a shell line carrying the agent's own hint, with nothing drawn under it",
      "codex",
      ['❯ codex "show context left"', ""],
    ],
    [
      "a startup selector the classifier took for a prompt",
      "claude",
      [
        " Quick safety check: Is this a project you created or one you trust?",
        "",
        " ❯ 1. Yes, I trust this folder",
        "   2. No, exit",
        "",
        " Enter to confirm · Esc to exit",
      ],
    ],
    [
      "a frame the last agent left, with the line that started this run under it",
      "claude",
      [RULE, "❯ ", RULE, "❯ claude", ""],
    ],
    [
      "a wrapped shell line carrying the agent's own hint",
      "codex",
      ['❯ codex "explain context left', 'in the status bar"', ""],
    ],
    ["a blank screen, for an agent with no declared prompt", "grok", ["", ""]],
    ["its shell line under a plain prompt", "grok", ["~/repo $ grok", ""]],
    ["its shell line under a glyph", "grok", ["$ grok", ""]],
    [
      "a frame the last agent left, with this run's shell line under a plain prompt",
      "cursor",
      [RULE, "❯ ", RULE, "  ? for shortcuts", "~/repo $ cursor-agent", ""],
    ],
    [
      "a shell line whose wrapped command runs on into the agent's own hint",
      "codex",
      ['❯ codex "explain the', 'context left thing"', ""],
    ],
    ["a bare glyph in the history above a shell line", "claude", ["❯", "~/repo $ claude", ""]],
    [
      "a frame the last agent left, with this run's Bash launch line under it",
      "codex",
      [RULE, "❯ ", RULE, "  ? for shortcuts", "user@host:~/repo$ codex", ""],
    ],
    [
      "a frame the last run left, under a launch of a quoted path with a space in it",
      "claude",
      [RULE, "❯ ", RULE, "~/repo $ '/opt/Claude Tools/bin/claude'", ""],
    ],
    [
      "a frame the last run left, under a launch with an escaped space",
      "claude",
      [RULE, "❯ ", RULE, "~/repo $ /opt/Claude\\ Tools/bin/claude --resume 0b1c", ""],
    ],
    [
      "a frame the last run left, under a PowerShell launch",
      "claude",
      [
        RULE,
        "❯ ",
        RULE,
        "PS C:\\repo> & 'C:\\Program Files\\claude\\claude.exe' --resume 0b1c",
        "",
      ],
    ],
  ])("finds no input row on %s", (_label, agentId, screen) => {
    expect(read(agentId, screen)).toBeNull();
  });

  it.each<[string, string, string[]]>([
    ["a Goose draft, whose prompt is its own hint", "goose", ["🪿 fix the tests", ""]],
    [
      "a Codex draft opening with its own hint",
      "codex",
      ["› context left is wrong", "", "  ⏎ send"],
    ],
    ["a Gemini draft", "gemini", ["╭────╮", "│ > type your message here please │", "╰────╯"]],
    [
      "a Codex draft whose second line is a rule",
      "codex",
      ["›", "  ──────", "", "  ? for shortcuts"],
    ],
  ])("never reads %s as an empty input row", (_label, agentId, screen) => {
    expect(read(agentId, screen)).not.toBe("empty");
  });

  it.each<[string, string[]]>([
    [
      "an Antigravity mode line with no rule above it",
      ["  ok", "> Plan mode: research & plan only (shift+tab to cycle)", RULE],
    ],
    [
      "an Antigravity frame left above the line that started the run",
      [RULE, "> Plan mode: research & plan only (shift+tab to cycle)", RULE, "", "$ agy"],
    ],
  ])("never reads %s as its input row (#18315)", (_label, screen) => {
    expect(read("antigravity", screen)).toBeNull();
  });

  it("reads its own hints only, never the universal approval hints beside them", () => {
    expect(read("codex", ["❯ codex", "  Allow once", ""])).toBeNull();
  });
});

describe("endsOnEmptyBand (#18502)", () => {
  // Codex 0.177 as the serializer draws it: the tinted band with its pad rows, then the footer.
  const TINT = "\x1b[48;2;30;30;30m";
  const PAD = " \x1b[99X";
  const band = (
    box = "\x1b[2mAsk Codex to do anything\x1b[22m",
    footer = ["  ? for shortcuts"]
  ) => [
    "• Ran the tests.",
    "",
    `${TINT}${PAD}`,
    `\x1b[1m›\x1b[22m ${box}\x1b[50X`,
    PAD,
    ...footer.map((row) => `\x1b[0m${row}`),
    "",
    "",
  ];

  it("reads Codex's empty composer under each footer it draws", () => {
    for (const footer of [
      ["  ? for shortcuts"],
      ["  gpt-5.5 high · 62% context left · ~/proj"],
      ["  Plan mode (shift+tab to cycle)", "  100% context left"],
      ["  Goal paused (/goal resume)", "  Plan mode (shift+tab to cycle)", "  100% context left"],
    ]) {
      expect(endsOnEmptyBand(band(undefined, footer), "codex")).toBe(true);
    }
  });

  it("never reads a draft or a bare glyph as empty", () => {
    expect(endsOnEmptyBand(band("fix the flaky test"), "codex")).toBe(false);
    expect(endsOnEmptyBand(band("Ask Codex to do anything now"), "codex")).toBe(false);
    expect(endsOnEmptyBand(band(""), "codex")).toBe(false);
  });

  it("never reads a band with a selector or a question under it as empty", () => {
    for (const under of [
      ["› Allow", "  Deny"],
      ["  1. Allow", "  2. Deny"],
      ["  Approaching rate limits", "  Switch to gpt-5.5-codex-mini for lower credit usage?"],
    ]) {
      expect(endsOnEmptyBand(band(undefined, under), "codex")).toBe(false);
    }
  });

  it("never reads a band left above a newer dialog, or a footer too tall to be one", () => {
    const dialog = [
      "",
      "  Approaching rate limits",
      "  Switch to gpt-5.5-codex-mini for lower credit usage?",
      "",
      "› 1. Switch to gpt-5.5-codex-mini",
      "  2. Keep current model",
    ];
    expect(endsOnEmptyBand([...band(), ...dialog], "codex")).toBe(false);
    expect(endsOnEmptyBand(band(undefined, ["  a", "  b", "  c", "  d"]), "codex")).toBe(false);
  });

  it("never reads the placeholder as empty once enough was typed to have drawn it", () => {
    const length = "Ask Codex to do anything".length;
    expect(endsOnEmptyBand(band(), "codex", 1)).toBe(true);
    expect(endsOnEmptyBand(band(), "codex", length - 1)).toBe(true);
    expect(endsOnEmptyBand(band(), "codex", length)).toBe(false);
    expect(endsOnEmptyBand(band(), "codex", length + 6)).toBe(false);
  });

  it("reads nothing for an agent whose input box is not a band", () => {
    expect(endsOnEmptyBand(band(), "claude")).toBe(false);
    expect(endsOnEmptyBand(band(), undefined)).toBe(false);
  });
});
