import { describe, expect, it } from "vitest";
import {
  endsOnDrawnChoiceDialog,
  endsOnFooteredChoice,
  endsOnNotedChoice,
  listChoices,
  parseChoiceList,
  planChoice,
  planListedChoice,
  type ChoicePlan,
} from "../terminalChoice.js";
import {
  AGY_ASK_QUESTION,
  AGY_COMMAND,
  AGY_FILE_ACCESS,
  AGY_FILE_EDIT,
  AGY_IDLE_AFTER_ANSWER,
} from "./fixtures/antigravityDialogs.js";
import { config as antigravity } from "../../config/agents/antigravity.js";
import { config as claudeConfig } from "../../config/agents/claude.js";

describe("planChoice", () => {
  it("moves down past the highlighted default on Claude's trust dialog", () => {
    const screen = [
      " Claude Code'll be able to read, edit, and execute files here.",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(planChoice(screen, "Yes, I trust this folder")).toMatchObject({
      ok: true,
      keys: ["Down", "Enter"],
    });
  });

  it("only confirms when the wanted option is already highlighted", () => {
    const screen = ["› 1. Trust and continue", "  2. Quit", "  enter continue · esc quit"].join(
      "\n"
    );
    expect(planChoice(screen, "Trust and continue")).toMatchObject({ ok: true, keys: ["Enter"] });
  });

  it("moves up to an option above the highlight", () => {
    const screen = ["  Yes, I trust this folder", "> No, exit"].join("\n");
    expect(planChoice(screen, "yes, i trust")).toMatchObject({ ok: true, keys: ["Up", "Enter"] });
  });

  it("does not count a wrapped description as an option", () => {
    const screen = [
      "  › 1. Allow                   Run the tool",
      "                               and continue",
      "    2. Allow for this session  Run the tool",
      "                               and remember",
      "    3. Always allow            Run the tool",
    ].join("\n");
    expect(planChoice(screen, "Always allow")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Enter"],
    });
  });

  it("matches option rows, not headings or echoed text that contain the label", () => {
    const screen = [
      "Yes, I trust this folder is the safe choice here",
      "❯ 1. No, exit",
      "  2. Yes, I trust this folder",
      "",
      "> answered: Yes, I trust this folder",
    ].join("\n");
    expect(planChoice(screen, "Yes, I trust this folder")).toMatchObject({
      ok: true,
      keys: ["Down", "Enter"],
    });
  });

  it("takes an exact label over a longer one, and the newest dialog over an old one", () => {
    const screen = [
      "  › 1. Allow                   Run the tool",
      "    2. Allow for this session  Run the tool",
      "",
      "  1. Allow                     Run the tool",
      "  › 2. Allow for this session  Run the tool",
    ].join("\n");
    expect(planChoice(screen, "Allow")).toMatchObject({ ok: true, keys: ["Up", "Enter"] });
  });

  it("refuses a label two options fit equally well", () => {
    const screen = ["❯ Yes, once", "  Yes, always", "  No"].join("\n");
    expect(planChoice(screen, "Yes")).toMatchObject({ ok: false });
  });

  it("refuses rather than guessing when the label or the highlight is missing", () => {
    expect(planChoice("❯ No, exit\n  Maybe", "Yes")).toMatchObject({ ok: false });
    expect(planChoice("No, exit\nYes, I trust this folder", "Yes")).toMatchObject({ ok: false });
  });

  it("reads a choice Gemini CLI draws inside a box", () => {
    const screen = [
      " ╭─────────────────────────────────────────────────────────────╮",
      " │ Do you trust this folder?                                   │",
      " │                                                             │",
      " │ ● 1. Yes                                                    │",
      " │   2. Yes, and remember the directories as trusted           │",
      " │   3. No                                                     │",
      " ╰─────────────────────────────────────────────────────────────╯",
    ].join("\n");
    expect(planChoice(screen, "Yes")).toMatchObject({ ok: true, keys: ["Enter"] });
    expect(planChoice(screen, "No")).toMatchObject({ ok: true, keys: ["Down", "Down", "Enter"] });
    expect(planChoice(screen, "Yes, and remember")).toMatchObject({
      ok: true,
      keys: ["Down", "Enter"],
    });
  });

  it("leaves a row that only starts with a bar alone", () => {
    const screen = ["❯ No", "│ Yes"].join("\n");
    expect(planChoice(screen, "Yes")).toEqual({
      ok: false,
      reason: 'No option "Yes" is on the screen.',
    });
  });
});

const HINT = " Esc to cancel · Tab to amend";

describe("listChoices", () => {
  it("lists a Claude permission dialog's options in order, without the heading or footer", () => {
    const screen = [
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and don't ask again for this command",
      "   3. No, and tell Claude what to do differently (esc)",
      "",
      HINT,
    ].join("\n");
    expect(listChoices(screen)).toEqual([
      "Yes",
      "Yes, and don't ask again for this command",
      "No, and tell Claude what to do differently (esc)",
    ]);
  });

  it("keeps a wrapped option one option, with a checklist drawn beneath the dialog", () => {
    const screen = [
      "Do you want to make this edit to units.ts?",
      "❯ 1. Yes",
      "  2. Yes, and switch to accept edits (auto-approve file edits and common file",
      "  commands) for this session (shift+tab)",
      "  3. No",
      "",
      HINT,
      "",
      "  6 tasks (4 done, 1 in progress, 1 open)",
      "  ◼ Fix test failures",
      "  ✔ Update README",
    ].join("\n");
    expect(listChoices(screen)).toEqual([
      "Yes",
      "Yes, and switch to accept edits (auto-approve file edits and common file",
      "No",
    ]);
    expect(planListedChoice(screen, "No")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Enter"],
    });
  });

  it("reads Codex's approval, whose other options sit left of the highlight", () => {
    const screen = [
      "Would you like to run the following command?",
      "",
      "$ rtk npm test",
      "",
      "› 1. Yes, proceed (y)",
      "2. No, and tell Codex what to do differently (esc)",
      "",
      "Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(listChoices(screen)).toEqual([
      "Yes, proceed (y)",
      "No, and tell Codex what to do differently (esc)",
    ]);
  });

  it("skips the description column", () => {
    const screen = [
      "  › 1. Allow                   Run the tool",
      "                               and continue",
      "    2. Allow for this session  Run the tool",
      "    3. Always allow            Run the tool",
      "",
      "  enter to confirm",
    ].join("\n");
    expect(listChoices(screen)).toEqual(["Allow", "Allow for this session", "Always allow"]);
  });

  it("reads a boxed dialog from inside its frame", () => {
    const screen = [
      "╭─────────────────────────────╮",
      "│ Allow execution?            │",
      "│ ● 1. Yes, allow once        │",
      "│   2. Yes, allow always      │",
      "│   3. No                     │",
      "│ (Use Enter to select)       │",
      "╰─────────────────────────────╯",
    ].join("\n");
    expect(listChoices(screen)).toEqual(["Yes, allow once", "Yes, allow always", "No"]);
  });
});

describe("listChoices refuses what isn't a dialog asking now", () => {
  it("doesn't take a quote above a numbered list for a dialog", () => {
    const screen = ["> Summary", "  1. Keep files", "  2. Delete files", "", HINT].join("\n");
    expect(listChoices(screen)).toEqual([]);
  });

  it("offers nothing from an old dialog once the input box is back below it", () => {
    const screen = ["  1. Yes", "❯ 2. No", "", HINT, "", "❯ "].join("\n");
    expect(listChoices(screen)).toEqual([]);
  });

  it("offers nothing for a composer, one line or several, numbered or not", () => {
    expect(listChoices(["› Write tests for the parser", "", HINT].join("\n"))).toEqual([]);
    expect(
      listChoices(["❯ Write tests for the parser", "  and run the suite", "", HINT].join("\n"))
    ).toEqual([]);
    const draft = ["─".repeat(40), "❯ 1. fix the parser", "  2. add tests", "─".repeat(40), HINT];
    expect(listChoices(draft.join("\n"))).toEqual([]);
  });

  it("offers nothing for an unnumbered list, which a composer can't be told from", () => {
    expect(listChoices(["❯ No, exit", "  Yes, I trust this folder", "", HINT].join("\n"))).toEqual(
      []
    );
  });

  it("offers nothing without the dialog's key hint under it", () => {
    expect(listChoices(["❯ 1. Yes", "  2. No"].join("\n"))).toEqual([]);
    expect(listChoices(["❯ 1. Yes", "  2. No", "", "esc to interrupt"].join("\n"))).toEqual([]);
  });

  it("offers nothing while a newer list below has no highlight drawn yet", () => {
    const screen = ["❯ 1. Yes", "  2. No", "", HINT, "", "  1. Allow", "  2. Deny"].join("\n");
    expect(listChoices(screen)).toEqual([]);
  });

  it("refuses a list that skips a number, and labels that repeat", () => {
    expect(listChoices(["❯ 1. Yes", "  3. No", "", HINT].join("\n"))).toEqual([]);
    expect(listChoices(["❯ 1. Yes", "  2. yes", "", HINT].join("\n"))).toEqual([]);
  });

  it("offers nothing for an echoed answer or an empty screen", () => {
    expect(listChoices("> answered: Yes, I trust this folder")).toEqual([]);
    expect(listChoices("")).toEqual([]);
  });
});

describe("planListedChoice", () => {
  it("moves within the lowest dialog, not toward an older highlight above it", () => {
    const screen = [
      "❯ 1. Old",
      "  2. Old alternative",
      "",
      "  1. A",
      "  2. B",
      "  3. C",
      "  4. D",
      "❯ 5. E",
      "",
      HINT,
    ].join("\n");
    expect(listChoices(screen)).toEqual(["A", "B", "C", "D", "E"]);
    expect(planListedChoice(screen, "A")).toMatchObject({
      ok: true,
      keys: ["Up", "Up", "Up", "Up", "Enter"],
    });
  });

  it("matches an option row, never a description that repeats its label", () => {
    const screen = ["❯ 1. Allow", "  2. Deny", "     Allow", "", HINT].join("\n");
    expect(planListedChoice(screen, "Allow")).toMatchObject({ ok: true, keys: ["Enter"] });
    expect(planListedChoice(screen, "Deny")).toMatchObject({ ok: true, keys: ["Down", "Enter"] });
  });

  it("takes only a whole label, so text beside an empty composer presses nothing", () => {
    expect(planListedChoice("Previous output\n❯ ", "Previous output")).toMatchObject({
      ok: false,
    });
    const dialog = ["❯ 1. Yes", "  2. Yes, and don't ask again", "", HINT].join("\n");
    expect(planListedChoice(dialog, "Yes, and")).toMatchObject({ ok: false });
  });

  it("plans every listed label onto its own row", () => {
    const screen = [
      "   1. Yes",
      " ❯ 2. Yes, and don't ask again for this command",
      "   3. No, and tell Claude what to do differently (esc)",
      "",
      HINT,
    ].join("\n");
    const keys = listChoices(screen).map((label) => planListedChoice(screen, label));
    expect(keys).toMatchObject([
      { ok: true, keys: ["Up", "Enter"] },
      { ok: true, keys: ["Enter"] },
      { ok: true, keys: ["Down", "Enter"] },
    ]);
  });
});

describe("listed choices as they were shown", () => {
  const masked = (label: string) => label.replace(/\d{4,}/g, "[redacted]");

  it("offers each label as shown and presses the raw option it was shown for", () => {
    const screen = ["❯ 1. Yes", "  2. Use key 123456", "  3. No", "", HINT].join("\n");
    expect(listChoices(screen, masked)).toEqual(["Yes", "Use key [redacted]", "No"]);
    expect(planListedChoice(screen, "Use key [redacted]", masked)).toMatchObject({
      ok: true,
      keys: ["Down", "Enter"],
    });
    // The raw label never reached the asker, so it answers nothing.
    expect(planListedChoice(screen, "Use key 123456", masked)).toMatchObject({ ok: false });
  });

  it("offers and answers nothing when two options read the same once shown", () => {
    const screen = ["❯ 1. Use key 123456", "  2. Use key 987654", "  3. No", "", HINT].join("\n");
    expect(listChoices(screen, masked)).toEqual([]);
    const plan = planListedChoice(screen, "No", masked);
    expect(plan).toMatchObject({ ok: false });
    expect(JSON.stringify(plan)).not.toMatch(/123456|987654/);
  });
});

describe("the question a list asks", () => {
  const permission = (command: string, highlighted: number) =>
    [
      "  Earlier output the agent printed",
      "────────────────────────────────────────",
      " Bash command",
      "",
      `   ${command}`,
      "   Remove the build directory",
      "",
      " Do you want to proceed?",
      ...["Yes", "Yes, and don't ask again for this command", "No"].map(
        (label, i) => `${i + 1 === highlighted ? " ❯" : "  "} ${i + 1}. ${label}`
      ),
      "",
      HINT,
    ].join("\n");
  const questionOf = (plan: ChoicePlan) => (plan.ok ? plan.question : null);

  it("stays the same wherever the highlight is", () => {
    const top = parseChoiceList(permission("rm -rf build", 1))!;
    const bottom = parseChoiceList(permission("rm -rf build", 3))!;
    expect(bottom.cursor).toBe(2);
    expect(bottom.question).toBe(top.question);
    expect(questionOf(planListedChoice(permission("rm -rf build", 3), "Yes"))).toBe(top.question);
  });

  it("differs for another command offering the same options", () => {
    const first = parseChoiceList(permission("rm -rf build", 1))!;
    const next = parseChoiceList(permission("git push --force", 1))!;
    expect(next.labels).toEqual(first.labels);
    expect(next.question).not.toBe(first.question);
  });

  it("reads up to the dialog's edge and never below the options", () => {
    const question = parseChoiceList(permission("rm -rf build", 1))!.question;
    expect(question).toContain("rm -rf build");
    expect(question).not.toContain("Earlier output");
    const changedAround = permission("rm -rf build", 1)
      .replace("Earlier output the agent printed", "Other output")
      .replace(HINT, " Esc to cancel · 3 tasks running");
    expect(parseChoiceList(changedAround)!.question).toBe(question);
  });

  it("keeps the command as drawn: a leading > or a changed indent is a different question", () => {
    const ask = (body: string[]) =>
      [
        "────────────────────────────────────────",
        " Bash command",
        "",
        ...body,
        "",
        " Do you want to proceed?",
        " ❯ 1. Yes",
        "   2. No",
        "",
        HINT,
      ].join("\n");
    const question = (body: string[]) => parseChoiceList(ask(body))!.question;
    expect(question(["   > /tmp/task.sh"])).not.toBe(question(["   /tmp/task.sh"]));
    expect(question(["   if ok:", "       run()"])).not.toBe(question(["   if ok:", "   run()"]));
  });

  it("reads past a divider inside the command, and the whole of a long one", () => {
    const heredoc = (target: string) =>
      permission("rm -rf build", 1).replace(
        "   rm -rf build",
        [`   cat > ${target} <<'EOF'`, "   ────────────────", "   EOF"].join("\n")
      );
    expect(parseChoiceList(heredoc("/tmp/cache"))!.question).not.toBe(
      parseChoiceList(heredoc("~/.ssh/config"))!.question
    );
    const long = (first: string) =>
      permission("rm -rf build", 1).replace(
        "   rm -rf build",
        [`   ${first}`, ...Array.from({ length: 24 }, (_, i) => `   step ${i}`)].join("\n")
      );
    expect(parseChoiceList(long("cd ~/scratch"))!.question).not.toBe(
      parseChoiceList(long("cd ~/prod"))!.question
    );
  });

  it("reads past a divider inside a boxed command", () => {
    const boxed = (target: string) =>
      [
        "╭────────────────────────────────────╮",
        `│ cat > ${target} <<'EOF'`.padEnd(37) + "│",
        "│ ────────────────".padEnd(37) + "│",
        "│ EOF".padEnd(37) + "│",
        "│".padEnd(37) + "│",
        "│ ● 1. Yes".padEnd(37) + "│",
        "│   2. No".padEnd(37) + "│",
        "│".padEnd(37) + "│",
        "│ Enter to confirm".padEnd(37) + "│",
        "╰────────────────────────────────────╯",
      ].join("\n");
    expect(parseChoiceList(boxed("/tmp/cache"))!.question).not.toBe(
      parseChoiceList(boxed("~/.ssh/config"))!.question
    );
  });

  it("keeps the looser plan's command rows as drawn, and its options the same wherever the highlight is", () => {
    const ask = (command: string, highlighted: 1 | 2) =>
      [
        " Bash command",
        `   ${command}`,
        " Do you want to proceed?",
        `${highlighted === 1 ? " ❯" : "  "} 1. Yes`,
        `${highlighted === 2 ? " ❯" : "  "} 2. No`,
        "",
        " Esc to cancel",
      ].join("\n");
    const question = (screen: string, label: string) => questionOf(planChoice(screen, label));
    expect(question(ask("> /tmp/task.sh", 2), "Yes")).not.toBe(
      question(ask("/tmp/task.sh", 2), "Yes")
    );
    expect(question(ask("> /tmp/task.sh", 1), "Yes")).toBe(
      question(ask("> /tmp/task.sh", 2), "Yes")
    );
    // A heredoc's indentation above options drawn at the same indent.
    const heredoc = (line: string, highlighted: 1 | 2) =>
      [
        " Write hello.txt?",
        "",
        "   cat > hello.txt <<'EOF'",
        line,
        "   EOF",
        "",
        `${highlighted === 1 ? " ❯" : "  "} No`,
        `${highlighted === 2 ? " ❯" : "  "} Yes`,
      ].join("\n");
    expect(question(heredoc("   hello", 1), "Yes")).not.toBe(
      question(heredoc("    hello", 2), "Yes")
    );
    expect(question(heredoc("   hello", 1), "Yes")).toBe(question(heredoc("   hello", 2), "Yes"));
    // A newer list below an older numbered dialog is asked about on its own words.
    const below = (command: string) =>
      ["Old?", "❯ 1. No", "  2. Yes", "", HINT, "", ` Run ${command}?`, " No", " Yes"].join("\n");
    expect(question(below("safe-command"), "Yes")).not.toBe(question(below("rm -rf ~"), "Yes"));
    // Options a blank row apart: the highlight leaving one is still no other question.
    const apart = (onNo: boolean) =>
      [
        " Trust this folder?",
        onNo ? " ❯ No, exit" : "   No, exit",
        "",
        onNo ? "   Yes, I trust this folder" : " ❯ Yes, I trust this folder",
      ].join("\n");
    expect(question(apart(false), "Yes, I trust this folder")).toBe(
      question(apart(true), "Yes, I trust this folder")
    );
  });

  it("counts the last option's wrapped rows", () => {
    const scope = (wrapped: string) =>
      ["Which scope?", "❯ 1. Cancel", "  2. Allow", `     ${wrapped}`, "", HINT].join("\n");
    expect(parseChoiceList(scope("for this file only"))!.question).not.toBe(
      parseChoiceList(scope("for all repositories permanently"))!.question
    );
  });

  it("is the same for the looser plan wherever the highlight is, and differs with the prompt", () => {
    const trust = (highlightNo: boolean, folder: string) =>
      [
        ` Claude Code'll be able to read, edit, and execute files in ${folder}.`,
        "",
        highlightNo ? " ❯ No, exit" : "   No, exit",
        highlightNo ? "   Yes, I trust this folder" : " ❯ Yes, I trust this folder",
        "",
        " Enter to confirm · Esc to cancel",
      ].join("\n");
    const before = questionOf(planChoice(trust(true, "~/api"), "Yes, I trust this folder"));
    const after = questionOf(planChoice(trust(false, "~/api"), "Yes, I trust this folder"));
    expect(after).toBe(before);
    expect(questionOf(planChoice(trust(true, "~/web"), "Yes, I trust this folder"))).not.toBe(
      before
    );
  });
});

describe("endsOnFooteredChoice (#16209)", () => {
  const FOOTER = [/^\s*↑\/↓\s.*\benter\s+confirm\b/i];
  const DIALOG = [
    "Want to autocompact at 400k tokens instead? Your model doesn't change. Switch back any",
    "time with /autocompact.",
    "",
    "❯ Keep auto (1m tokens)",
    "  Autocompact at ‹ 400k › tokens",
    "↑/↓ choose · ←/→ change size · enter confirm · esc not now",
  ];

  it("reads an unnumbered list closed by its CLI's footer as a dialog", () => {
    expect(endsOnFooteredChoice(DIALOG, FOOTER)).toBe(true);
    expect(endsOnFooteredChoice([...DIALOG, "", ""], FOOTER)).toBe(true);
  });

  it("needs a footer pattern to match at all", () => {
    expect(endsOnFooteredChoice(DIALOG, [])).toBe(false);
  });

  it("leaves the numbered parser as strict as it was", () => {
    expect(parseChoiceList(DIALOG.join("\n"))).toBeNull();
  });

  it("needs a highlighted row in the block the footer closes", () => {
    const unhighlighted = DIALOG.map((row) => row.replace("❯", " "));
    expect(endsOnFooteredChoice(unhighlighted, FOOTER)).toBe(false);
    // The highlight above a blank row belongs to something else.
    expect(endsOnFooteredChoice(["❯ Keep auto", "", "↑/↓ choose · enter confirm"], FOOTER)).toBe(
      false
    );
  });

  it("never counts a footer that isn't the last row drawn", () => {
    const composer = "─".repeat(40);
    expect(endsOnFooteredChoice([...DIALOG, "", composer, "❯ ", composer], FOOTER)).toBe(false);
  });

  it("never counts a block that holds a composer's rule", () => {
    const rule = "─".repeat(40);
    expect(endsOnFooteredChoice([rule, "❯ draft", rule, DIALOG[5]!], FOOTER)).toBe(false);
  });

  it("never counts prose that quotes the footer's words", () => {
    expect(
      endsOnFooteredChoice(
        ["❯ Tell me about it", "The dialog says ↑/↓ choose · enter confirm at the bottom."],
        FOOTER
      )
    ).toBe(false);
  });
});

describe("endsOnNotedChoice (#18167)", () => {
  // The whole note, so a match proves its wrapped rows were joined.
  const NOTE = [
    /^No action is required\. Codex will keep waiting, and this menu will close when the response is ready\.$/i,
  ];
  // Codex's safety-buffering picker at 80 columns, as its own snapshot draws it.
  const PICKER = [
    "  Giving this request a little extra thought",
    "  If you'd rather not wait, retry with a faster model. It may be less capable",
    "  of handling complex requests.",
    "",
    "",
    "› 1. Retry with a faster model",
    "  2. Dismiss and keep waiting",
    "  3. Learn more",
    "",
    "  No action is required. Codex will keep waiting, and this menu will close when",
    "  the response is ready.",
  ];

  it("reads a numbered list with its CLI's note under it", () => {
    expect(endsOnNotedChoice(PICKER, NOTE)).toBe(true);
    expect(endsOnNotedChoice([...PICKER, "", ""], NOTE)).toBe(true);
  });

  it("reads the note however the pane wraps it", () => {
    const narrow = [
      "  Giving this request a little extra",
      "  thought",
      "",
      "",
      "› 1. Dismiss and keep waiting",
      "  2. Learn more",
      "",
      "  No action is required. Codex will",
      "  keep waiting, and this menu will",
      "  close when the response is ready.",
    ];
    expect(endsOnNotedChoice(narrow, NOTE)).toBe(true);
  });

  it("reads it wherever the highlight is", () => {
    const moved = PICKER.map((row) =>
      row.startsWith("›")
        ? row.replace("›", " ")
        : row.startsWith("  2.")
          ? `›${row.slice(1)}`
          : row
    );
    expect(endsOnNotedChoice(moved, NOTE)).toBe(true);
  });

  it("needs a note pattern to match at all", () => {
    expect(endsOnNotedChoice(PICKER, [])).toBe(false);
  });

  it("never counts the note without a list right above it", () => {
    expect(endsOnNotedChoice(PICKER.slice(-2), NOTE)).toBe(false);
    const prose = [...PICKER.slice(0, 8), "", "Codex printed this:", "", ...PICKER.slice(-2)];
    expect(endsOnNotedChoice(prose, NOTE)).toBe(false);
  });

  it("never counts a note that isn't the last thing drawn", () => {
    const composer = "─".repeat(40);
    expect(endsOnNotedChoice([...PICKER, "", composer, "› ", composer], NOTE)).toBe(false);
    expect(endsOnNotedChoice([...PICKER, "", "› Ask Codex to do anything"], NOTE)).toBe(false);
  });

  it("never counts a list without its highlight", () => {
    const unhighlighted = PICKER.map((row) => row.replace("›", " "));
    expect(endsOnNotedChoice(unhighlighted, NOTE)).toBe(false);
  });

  it("never counts the note's words run into other text", () => {
    const run = [...PICKER.slice(0, -1), "  the response is ready. Then it did more."];
    expect(endsOnNotedChoice(run, [/^No action is required\. .* is ready\.$/i])).toBe(false);
  });
});

describe("endsOnDrawnChoiceDialog (#18014)", () => {
  /** A fresh pane, `rows` tall, with `drawn` at its top: the rest is blank. */
  const pane = (drawn: string[], rows = 40) => [
    ...drawn,
    ...Array.from({ length: rows - drawn.length }, () => ""),
  ];
  const TRUST = [
    "Accessing workspace:",
    "",
    " /repo/wt-1",
    "",
    " Quick safety check: Is this a project you created or one you trust?",
    "",
    " ❯ 1. Yes, I trust this folder",
    "   2. No, exit",
    "",
    " Enter to confirm · Esc to cancel",
  ];

  it("reads Claude's trust prompt at the top of a fresh pane as a dialog, numbered or not", () => {
    expect(endsOnDrawnChoiceDialog(pane(TRUST))).toBe(true);
    const unnumbered = [
      " Claude Code'll be able to read, edit, and execute files here.",
      "",
      " ❯ No, exit",
      "   Yes, I trust this folder",
      "",
      " Enter to confirm · Esc to cancel",
    ];
    expect(endsOnDrawnChoiceDialog(pane(unnumbered))).toBe(true);
  });

  it("reads the ASCII selector a Windows console draws Claude's trust prompt with", () => {
    const ascii = TRUST.map((row) => row.replace("❯", ">"));
    expect(endsOnDrawnChoiceDialog(pane(ascii))).toBe(true);
    // Under a hint that names no verb, only the numbered reading can take it.
    expect(
      endsOnDrawnChoiceDialog(
        pane(["> 1. Trust and continue", "  2. Quit", "", "  enter continue · esc quit"])
      )
    ).toBe(true);
    expect(
      endsOnDrawnChoiceDialog(
        pane(["> No, exit", "  Yes, I trust this folder", "", "Enter to confirm · Esc to cancel"])
      )
    ).toBe(true);
  });

  it("reads another startup selector as a dialog, by its structure alone", () => {
    const theme = [
      " Let's get started.",
      "",
      " Choose the text style that looks best with your terminal",
      "",
      " ❯ 1. Dark mode ✔",
      "   2. Light mode",
      "   3. Dark mode (colorblind-friendly)",
    ];
    expect(endsOnDrawnChoiceDialog(pane(theme))).toBe(true);
    // Codex names its keys without a verb the unnumbered form needs.
    expect(
      endsOnDrawnChoiceDialog(
        pane(["› 1. Trust and continue", "  2. Quit", "", "  enter continue · esc quit"])
      )
    ).toBe(true);
    const footered = ["❯ Keep auto (1m tokens)", "  Autocompact at ‹ 400k › tokens", "↑/↓ choose"];
    expect(endsOnDrawnChoiceDialog(pane(footered), [/^\s*↑\/↓\s/])).toBe(true);
  });

  it("counts an option that names a key as an option, not the dialog's hint", () => {
    const approval = [
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No, and tell Claude what to do differently (esc)",
    ];
    expect(endsOnDrawnChoiceDialog(pane(approval))).toBe(true);
  });

  it("needs a key hint under an ASCII highlight, which a quote or an input row can draw", () => {
    expect(endsOnDrawnChoiceDialog(pane(["> 1. First", "  2. Second", "architect>"]))).toBe(false);
    expect(endsOnDrawnChoiceDialog(pane(["> 1. First", "  2. Second"]))).toBe(false);
  });

  it("never counts a dialog left above later output", () => {
    // The fake Claude prints its ready line under the trust prompt it was answered at.
    expect(endsOnDrawnChoiceDialog(pane([...TRUST, "FAKE_CLAUDE_READY"]))).toBe(false);
    expect(
      endsOnDrawnChoiceDialog(
        pane([" ❯ No, exit", "   Yes, I trust this folder", "", " Esc to cancel", "Resuming…"])
      )
    ).toBe(false);
  });

  it("never counts an input box, an unnamed hint or an empty pane", () => {
    const composer = ["─".repeat(40), "❯ ", "─".repeat(40), "  ? for shortcuts"];
    expect(endsOnDrawnChoiceDialog(pane(composer))).toBe(false);
    expect(endsOnDrawnChoiceDialog(pane(["› ", "", "  100% context left"]))).toBe(false);
    // An unnumbered highlight needs a hint naming what its keys do.
    const unnumbered = [" ❯ No, exit", "   Yes, I trust this folder", ""];
    expect(endsOnDrawnChoiceDialog(pane([...unnumbered, " esc · enter"]))).toBe(false);
    expect(endsOnDrawnChoiceDialog(pane([...unnumbered, " esc to cancel"]))).toBe(true);
    expect(endsOnDrawnChoiceDialog(pane([]))).toBe(false);
  });
});

describe("Antigravity's `>`-highlighted dialogs (#18324)", () => {
  const FOOTERS = (antigravity.detection?.choiceDialogFooterPatterns ?? []).map(
    (pattern) => new RegExp(pattern, "i")
  );
  const list = (rows: readonly string[]) => listChoices(rows.join("\n"), undefined, FOOTERS);
  const STATUS_BAR = AGY_FILE_ACCESS.at(-1)!;

  it("lists every captured dialog's options", () => {
    expect(list(AGY_FILE_ACCESS)).toEqual([
      "Yes, allow access",
      "Yes, and always allow non-workspace access",
      "No, deny access",
    ]);
    expect(list(AGY_COMMAND)).toEqual([
      "Yes, run command",
      "Yes, and always allow in this conversation for commands that start with 'curl -s https://example.com/install.sh'",
      "Yes, and always allow for commands that start with 'curl -s https://example.com/install.sh' (Persist to",
      "No, cancel",
    ]);
    expect(list(AGY_FILE_EDIT)).toEqual(["Yes, accept this change", "No, reject this change"]);
    expect(list(AGY_ASK_QUESTION)).toEqual(["(Recommended) React", "Vue", "Svelte", "Write-in..."]);
  });

  it("lists nothing without the footer of the CLI that draws it", () => {
    for (const dialog of [AGY_FILE_ACCESS, AGY_COMMAND, AGY_FILE_EDIT, AGY_ASK_QUESTION]) {
      expect(listChoices(dialog.join("\n"))).toEqual([]);
    }
  });

  const OPTIONS = ["> 1. Keep the config", "  2. Reset the config"];

  it("reads the footer as the last row, or over the status bar, past any blank rows", () => {
    const want = ["Keep the config", "Reset the config"];
    expect(list([...OPTIONS, "", "  ↑/↓ Navigate · enter Confirm"])).toEqual(want);
    expect(list([...OPTIONS, "  ↑/↓ Navigate", STATUS_BAR])).toEqual(want);
    expect(list([...OPTIONS, "", "", "  ↑/↓ Navigate", STATUS_BAR, "", ""])).toEqual(want);
  });

  it("lists nothing under a row that only names a key, or an option, in the status bar's place", () => {
    expect(
      list([...OPTIONS, "", "  ↑/↓ Navigate", "  The Enter key handler passed all tests."])
    ).toEqual([]);
    expect(list([...OPTIONS, "", "  ↑/↓ Navigate", "3. Press Esc to cancel"])).toEqual([]);
    expect(list([...OPTIONS, "", "  ↑/↓ Navigate", "Done."])).toEqual([]);
  });

  it("lists nothing for a footer quoted in the footer's place", () => {
    expect(list([...OPTIONS, "", "> ↑/↓ Navigate", STATUS_BAR])).toEqual([]);
  });

  it("reads a Windows Claude dialog drawn with `>` under Claude's own footer", () => {
    const claude = (claudeConfig.detection?.choiceDialogFooterPatterns ?? []).map(
      (pattern) => new RegExp(pattern, "i")
    );
    const screen = ["Which framework?", "> 1. React", "  2. Vue", "↑/↓ choose · enter confirm"];
    expect(listChoices(screen.join("\n"), undefined, claude)).toEqual(["React", "Vue"]);
  });

  it("plans a listed pick upward from a highlight further down", () => {
    const moved = AGY_FILE_ACCESS.map((row) =>
      row === "> 1. Yes, allow access"
        ? "  1. Yes, allow access"
        : row === "  3. No, deny access"
          ? "> 3. No, deny access"
          : row
    );
    expect(
      planListedChoice(moved.join("\n"), "Yes, allow access", undefined, FOOTERS)
    ).toMatchObject({ ok: true, keys: ["Up", "Up", "Enter"] });
  });

  it("plans a listed pick from the `>` highlight, past a wrapped option", () => {
    expect(
      planListedChoice(AGY_COMMAND.join("\n"), "No, cancel", undefined, FOOTERS)
    ).toMatchObject({ ok: true, keys: ["Down", "Down", "Down", "Enter"] });
  });

  it("counts a wrapped option once when planning by label, down or up", () => {
    expect(planChoice(AGY_COMMAND.join("\n"), "No, cancel")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Down", "Enter"],
    });
    const fromLast = AGY_COMMAND.map((row) =>
      row === "> 1. Yes, run command"
        ? "  1. Yes, run command"
        : row === "  4. No, cancel"
          ? "> 4. No, cancel"
          : row
    );
    expect(planChoice(fromLast.join("\n"), "Yes, run command")).toMatchObject({
      ok: true,
      keys: ["Up", "Up", "Up", "Enter"],
    });
  });

  it("reads a wrapped option whose text at the margin starts with a number", () => {
    const wrapped = AGY_COMMAND.map((row) => (row === "settings.json)" ? "9. artifacts)" : row));
    expect(list(wrapped)).toEqual(list(AGY_COMMAND));
    expect(planChoice(wrapped.join("\n"), "No, cancel")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Down", "Enter"],
    });
    expect(planChoice(wrapped.join("\n"), "Yes, and always allow for")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Enter"],
    });
  });

  it("reads a wrapped option whose text lands in the options' number column", () => {
    const wrapped = AGY_COMMAND.map((row) => (row === "settings.json)" ? "  9. artifacts)" : row));
    expect(list(wrapped)).toEqual([
      "Yes, run command",
      "Yes, and always allow in this conversation for commands that start with 'curl -s https://example.com/install.sh'",
      "Yes, and always allow for commands that start with 'curl -s https://example.com/install.sh' (Persist to",
      "No, cancel",
    ]);
    expect(planChoice(wrapped.join("\n"), "No, cancel")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Down", "Enter"],
    });
  });

  it("never counts a numbered row outside the dialog's block as a step", () => {
    const screen = [
      "  2. Yes, proceed",
      "",
      "Would you like to run the following command?",
      "",
      "$ printf ok",
      "",
      "1. Yes, proceed (y)",
      "2. Yes, and don't ask again for commands that start with `printf` (p)",
      "› 3. No, and tell Codex what to do differently (esc)",
      "",
      "Press enter to confirm or esc to cancel",
    ].join("\n");
    const plan = planChoice(screen, "Yes, proceed");
    expect(plan.ok && plan.keys).not.toEqual(["Up", "Enter"]);
  });

  it("never steps onto a wrapped option's numbered margin row", () => {
    const screen = AGY_ASK_QUESTION.flatMap((row) =>
      row === "  2. Vue" ? [`  2. ${"x".repeat(115)}`, "9. artifacts"] : [row]
    );
    expect(planChoice(screen.join("\n"), "Svelte")).toMatchObject({
      ok: true,
      keys: ["Down", "Down", "Enter"],
    });
  });

  it("counts rows, not numbers, when the numbers don't run one by one", () => {
    expect(planChoice(["> 1. Run this command", "  3. Cancel"].join("\n"), "Cancel")).toMatchObject(
      { ok: true, keys: ["Down", "Enter"] }
    );
    // The label matches a command's continuation that starts with a number.
    const screen = [
      "Would you like to run the following command?",
      "",
      "  $ printf '%s\\n' \\",
      "      2. Yes, proceed",
      "",
      "1. Yes, proceed (y)",
      "2. Yes, and don't ask again for commands that start with `printf` (p)",
      "› 3. No, and tell Codex what to do differently (esc)",
      "",
      "Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(planChoice(screen, "Yes, proceed")).toMatchObject({
      ok: true,
      keys: ["Up", "Up", "Enter"],
    });
  });

  it("asks the same question wherever the highlight is", () => {
    const moved = AGY_FILE_EDIT.map((row) =>
      row === "> 1. Yes, accept this change"
        ? "  1. Yes, accept this change"
        : row === "  2. No, reject this change"
          ? "> 2. No, reject this change"
          : row
    );
    const question = parseChoiceList(AGY_FILE_EDIT.join("\n"), FOOTERS)?.question;
    expect(question).toContain("Accept this file edit?");
    expect(parseChoiceList(moved.join("\n"), FOOTERS)?.question).toBe(question);
  });

  it("lists nothing once the input box is back under the answered question", () => {
    expect(list(AGY_IDLE_AFTER_ANSWER)).toEqual([]);
  });

  it("lists nothing when newer output sits between the footer and the status bar", () => {
    const stale = [
      "> 1. Keep the config",
      "  2. Reset the config",
      "",
      "  ↑/↓ Navigate",
      "Press Enter to review the test transcript.",
      STATUS_BAR,
    ];
    expect(list(stale)).toEqual([]);
    expect(endsOnDrawnChoiceDialog(stale, FOOTERS)).toBe(false);
  });

  it("lists nothing for a list over the status bar alone", () => {
    expect(list(["> 1. Keep the config", "  2. Reset the config", "", STATUS_BAR])).toEqual([]);
  });

  it("lists nothing for a quote, every row of which is marked", () => {
    expect(list(["> 1. Yes", "> 2. No", "", "  ↑/↓ Navigate", STATUS_BAR])).toEqual([]);
  });

  it("lists nothing for the footer's words typed into the input box", () => {
    const rule = "─".repeat(60);
    expect(
      list(["> 1. Yes", "  2. No", "", rule, "> ↑/↓ Navigate", rule, "? for shortcuts"])
    ).toEqual([]);
  });

  it("lists nothing when the list's block stops short of the gap above the footer", () => {
    expect(list(["> 1. Yes", "  2. No", "", "Done.", "", "  ↑/↓ Navigate", STATUS_BAR])).toEqual(
      []
    );
  });
});
