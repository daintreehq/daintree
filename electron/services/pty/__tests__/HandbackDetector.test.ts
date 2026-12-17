import { describe, expect, it } from "vitest";
import {
  detectHandback,
  findHandback,
  isProvisionalHandbackMessage,
  keepFirstObservation,
  rawHandbackText,
} from "../HandbackDetector.js";
import { buildHandbackInstruction } from "../../../../shared/utils/handback.js";
import { HANDBACK_MESSAGE_MAX_CHARS } from "../../../../shared/types/handback.js";

const CODE = "k7f3qa";

describe("detectHandback", () => {
  it("captures the message between the markers", () => {
    const text = [
      "⏺ Refactored the parser.",
      "  DAINTREE-DONE-k7f3qa: parser split into two passes END-k7f3qa",
      "> ",
    ].join("\n");
    expect(detectHandback(text, CODE)).toEqual({
      message: "parser split into two passes",
      truncated: false,
    });
  });

  it("reports a bare handback as a null message", () => {
    expect(detectHandback("DAINTREE-DONE-k7f3qa END-k7f3qa", CODE)).toEqual({
      message: null,
      truncated: false,
    });
    expect(detectHandback("DAINTREE-DONE-k7f3qa: END-k7f3qa", CODE)).toEqual({
      message: null,
      truncated: false,
    });
  });

  it("ignores the echoed instruction", () => {
    const text = `> Fix the bug\n\n${buildHandbackInstruction(CODE)}`;
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("ignores an echo whose placeholder was wrapped across rows", () => {
    const text = [
      "│ > ... (it may be empty): DAINTREE-DONE-k7f3qa: <sum   │",
      "│   mary> END-k7f3qa                                    │",
    ].join("\n");
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("ignores an echo repainted with gutter or status text around the placeholder", () => {
    // A raw stream painted by cursor addressing has no newline between rows,
    // so another row's gutter or a status line can land inside the capture.
    expect(detectHandback("DAINTREE-DONE-k7f3qa: │ ▌ <summary> END-k7f3qa", CODE)).toBeNull();
    expect(
      detectHandback("DAINTREE-DONE-k7f3qa: <summary> esc to interrupt END-k7f3qa", CODE)
    ).toBeNull();
  });

  it("ignores an echo whose placeholder's closing bracket wrapped onto a quote gutter", () => {
    // Stripping the `>` gutter would also strip the placeholder's `>`.
    expect(detectHandback("DAINTREE-DONE-k7f3qa: <summary\n  > END-k7f3qa", CODE)).toBeNull();
    expect(detectHandback("DAINTREE-DONE-k7f3qa: <sum\n  > mary> END-k7f3qa", CODE)).toBeNull();
  });

  it("ignores a capture spanning a line the semantic buffer cut short", () => {
    const text = `DAINTREE-DONE-k7f3qa: <sum... [truncated]\nmore output END-k7f3qa`;
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("ignores a marker a spinner row shows while the agent is still working", () => {
    // Antigravity 1.2.11: the spinner's model-written title was a complete
    // marker two seconds before the reply printed.
    const text = [
      "  empty): DAINTREE-DONE-k7f3qa: <summary> END-k7f3qa",
      "⣟  DAINTREE-DONE-k7f3qa: Exploring distinctive facts. END-k7f3qa...",
      "└ Tip: Press ctrl+b to send a long task to the background.",
      "esc to cancel                                  Gemini 3.8 Flash · high",
    ].join("\n");
    expect(detectHandback(text, CODE)).toBeNull();
    expect(detectHandback(text, CODE, false)).toBeNull();
  });

  it("ignores a marker cut short by an ellipsis", () => {
    expect(detectHandback("  DAINTREE-DONE-k7f3qa: Drafting END-k7f3qa…", CODE)).toBeNull();
  });

  it("finds the real reply once it prints above a spinner still showing a marker", () => {
    const text = [
      "  Runner-up: the Antarctic self-appendectomy.",
      "  DAINTREE-DONE-k7f3qa: Provided two facts. END-k7f3qa",
      "⣟  DAINTREE-DONE-k7f3qa: Exploring distinctive facts. END-k7f3qa...",
    ].join("\n");
    expect(detectHandback(text, CODE)?.message).toBe("Provided two facts.");
  });

  it("keeps a marker followed by a single full stop", () => {
    expect(detectHandback("  DAINTREE-DONE-k7f3qa: fixed it END-k7f3qa.", CODE)?.message).toBe(
      "fixed it"
    );
  });

  it("finds a marker the TUI split at a hyphen", () => {
    // Codex wraps with a hyphen splitter, so either marker can break after a dash.
    const text = [
      "• All tests pass now. DAINTREE-DONE-",
      "  k7f3qa: fixed the flaky retry test END-",
      "  k7f3qa",
    ].join("\n");
    expect(detectHandback(text, CODE)?.message).toBe("fixed the flaky retry test");
  });

  it("finds the real marker after the echoed instruction", () => {
    const text = [
      `> Fix the bug ${buildHandbackInstruction(CODE)}`,
      "⏺ Done.",
      "  DAINTREE-DONE-k7f3qa: fixed the null check END-k7f3qa",
    ].join("\n");
    expect(detectHandback(text, CODE)?.message).toBe("fixed the null check");
  });

  it("does not fire on a mid-task mention with no closing marker", () => {
    const text = "I'll print DAINTREE-DONE-k7f3qa when I finish.\nWorking on it...";
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("does not fire on a half-streamed marker", () => {
    const text = `${buildHandbackInstruction(CODE)}\n⏺ DAINTREE-DONE-k7f3qa: fixed the null ch`;
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("skips an unclosed opening marker rather than swallowing the next one", () => {
    const text = [
      "I'll end with DAINTREE-DONE-k7f3qa once the tests pass.",
      "... lots of work ...",
      "DAINTREE-DONE-k7f3qa: tests pass END-k7f3qa",
    ].join("\n");
    expect(detectHandback(text, CODE)?.message).toBe("tests pass");
  });

  it("ignores markers carrying a different code", () => {
    const text = [
      "DAINTREE-DONE-zzzzzz: an earlier turn END-zzzzzz",
      "DAINTREE-DONE-k7f3qa: mismatched END-zzzzzz",
      "cat README.md: DAINTREE-DONE-<code>: <message> END-<code>",
    ].join("\n");
    expect(detectHandback(text, CODE)).toBeNull();
  });

  it("takes the most recent pair when the marker was painted more than once", () => {
    const text = [
      "DAINTREE-DONE-k7f3qa: first paint END-k7f3qa",
      "DAINTREE-DONE-k7f3qa: second paint END-k7f3qa",
    ].join("\n");
    expect(detectHandback(text, CODE)?.message).toBe("second paint");
  });

  it("rejoins a wrapped message, stripping the gutter and collapsing whitespace", () => {
    const text = [
      "⏺ DAINTREE-DONE-k7f3qa: moved the retry loop into the client so the",
      "  │ worker no longer    double-counts timeouts",
      "  ⎿  END-k7f3qa",
    ].join("\n");
    expect(detectHandback(text, CODE)).toEqual({
      message:
        "moved the retry loop into the client so the worker no longer double-counts timeouts",
      truncated: false,
    });
  });

  it("keeps a leading dash on a continuation row", () => {
    const text = "DAINTREE-DONE-k7f3qa: renamed the\n  --force flag END-k7f3qa";
    expect(detectHandback(text, CODE)?.message).toBe("renamed the --force flag");
  });

  it("caps a long message and flags it truncated", () => {
    const long = "word ".repeat(200).trim();
    const result = detectHandback(`DAINTREE-DONE-k7f3qa: ${long} END-k7f3qa`, CODE);
    expect(result?.truncated).toBe(true);
    expect(result?.message).toHaveLength(HANDBACK_MESSAGE_MAX_CHARS);
    expect(long.startsWith(result?.message ?? "missing")).toBe(true);
  });

  it("never leaves half a surrogate pair at the cap", () => {
    const message = `${"a".repeat(HANDBACK_MESSAGE_MAX_CHARS - 1)}😀 tail`;
    const result = detectHandback(`DAINTREE-DONE-k7f3qa: ${message} END-k7f3qa`, CODE);
    expect(result?.truncated).toBe(true);
    expect(result?.message).toBe("a".repeat(HANDBACK_MESSAGE_MAX_CHARS - 1));
  });

  it("returns null for empty text", () => {
    expect(detectHandback("", CODE)).toBeNull();
  });
});

describe("isProvisionalHandbackMessage (#18508)", () => {
  it("reads an ellipsis-only capture, raw or rendered, as provisional", () => {
    const text = "DAINTREE-DONE-k7f3qa: ... END-k7f3qa";
    for (const rendered of [true, false]) {
      const message = detectHandback(text, CODE, rendered)?.message ?? null;
      expect(isProvisionalHandbackMessage(message)).toBe(true);
    }
    const rendered = detectHandback("DAINTREE-DONE-k7f3qa: \u2026 END-k7f3qa", CODE)?.message;
    expect(isProvisionalHandbackMessage(rendered ?? null)).toBe(true);
    // The row wrapped inside the dots.
    const wrapped = detectHandback("DAINTREE-DONE-k7f3qa: .\n.. END-k7f3qa", CODE)?.message;
    expect(wrapped).toBe(". ..");
    expect(isProvisionalHandbackMessage(wrapped ?? null)).toBe(true);
  });

  it("keeps real summaries, other runs of dots and the bare handback", () => {
    for (const message of [
      "Done...",
      "fixed it.",
      "...and more",
      "..",
      "",
      "....",
      ". . . .",
      "\u2026.",
    ]) {
      expect(isProvisionalHandbackMessage(message)).toBe(false);
    }
    expect(isProvisionalHandbackMessage(null)).toBe(false);
  });
});

describe("detectHandback over the raw stream", () => {
  const raw = (...rows: string[]) => detectHandback(rawHandbackText(rows), CODE, false);

  it("keeps one-cell cursor-forward gaps as spaces", () => {
    expect(raw("⏺ DAINTREE-DONE-k7f3qa:\x1b[1Cfixed\x1b[Cit END-k7f3qa")?.message).toBe("fixed it");
  });

  it("does not trust a capture a repaint skipped cells inside", () => {
    // A cell-diff repaint of the echo rewrites both markers and moves past the
    // unchanged `<summary>` between them.
    expect(raw("DAINTREE-DONE-k7f3qa:\x1b[11CEND-k7f3qa")).toBeNull();
    expect(raw("DAINTREE-DONE-k7f3qa:\x1b[5;20HEND-k7f3qa")).toBeNull();
    expect(raw("DAINTREE-DONE-k7f3qa: \x1b[2Aok END-k7f3qa")).toBeNull();
  });

  it("never rejoins a hyphen across raw rows, which may not be neighbours on screen", () => {
    expect(raw("DAINTREE-DONE-", "k7f3qa: done END-k7f3qa")).toBeNull();
  });
});

describe("rawHandbackText bound", () => {
  it("reads only the end of a buffer whose last line never breaks", () => {
    const huge = "x".repeat(200_000) + "DAINTREE-DONE-abc123: done END-abc123";
    const text = rawHandbackText(["earlier", huge]);
    expect(text.length).toBeLessThanOrEqual(32_768);
    expect(text.endsWith("DAINTREE-DONE-abc123: done END-abc123")).toBe(true);
  });
});

describe("findHandback", () => {
  const request = { code: CODE, seq: 1, delivered: true };

  it("never lets the raw stream overrule a marker the screen shows on a status line", () => {
    // The spinner repaints with a carriage return, which the raw stream keeps
    // as a row break, so the spinner glyph is gone from the marker's row there.
    const screen = "⣟  DAINTREE-DONE-k7f3qa: Exploring facts END-k7f3qa";
    const raw = "⣟\n  DAINTREE-DONE-k7f3qa: Exploring facts END-k7f3qa";
    const hit = findHandback(
      [
        { read: () => screen, rendered: true },
        { read: () => raw, rendered: false },
      ],
      [request],
      1
    );
    expect(hit).toBeUndefined();
  });

  it("still falls back to the raw stream for a screen that has not caught up", () => {
    const hit = findHandback(
      [
        { read: () => "• thinking", rendered: true },
        { read: () => "DAINTREE-DONE-k7f3qa: done END-k7f3qa", rendered: false },
      ],
      [request],
      1
    );
    expect(hit?.handback.message).toBe("done");
  });

  it("passes over an ellipsis-only summary only when asked, to an earlier one (#18508)", () => {
    const dots = "DAINTREE-DONE-k7f3qa: ... END-k7f3qa";
    const both = `DAINTREE-DONE-k7f3qa: renamed the flag END-k7f3qa\n${dots}`;
    const sources = (screen: string, raw: string) => [
      { read: () => screen, rendered: true },
      { read: () => raw, rendered: false },
    ];
    expect(findHandback(sources(both, ""), [request], 1)?.handback.message).toBe("...");
    expect(
      findHandback(sources(both, ""), [request], 1, { skipProvisional: true })?.handback.message
    ).toBe("renamed the flag");
    expect(
      findHandback(sources("", both), [request], 1, { skipProvisional: true })?.handback.message
    ).toBe("renamed the flag");
    expect(
      findHandback(sources(dots, dots), [request], 1, { skipProvisional: true })
    ).toBeUndefined();
  });

  it("never lets the raw stream overrule a screen whose only summary is an ellipsis (#18508)", () => {
    // A backspace repaint: the screen shows the dots, the raw bytes keep the overwritten cell.
    const raw = { read: () => "DAINTREE-DONE-k7f3qa: X\b... END-k7f3qa", rendered: false };
    const dotsOnScreen = { read: () => "DAINTREE-DONE-k7f3qa: ... END-k7f3qa", rendered: true };
    const options = { skipProvisional: true };
    expect(findHandback([raw], [request], 1, options)).toBeDefined();
    expect(findHandback([dotsOnScreen, raw], [request], 1, options)).toBeUndefined();
  });
});

describe("findHandback for a scheduled run's launch (#15982)", () => {
  const runRequest = { code: CODE, seq: 1, delivered: true, instruction: "run" as const };
  const screen = (text: string) => [{ read: () => text, rendered: true }];

  it("reads either report the run's instruction offered, with its summary", () => {
    const echo = `> Triage the issues ${buildHandbackInstruction(CODE, "run")}`;
    const needsYou = findHandback(
      screen(`${echo}\n⏺ DAINTREE-NEEDS-YOU-k7f3qa: two issues need a label call END-k7f3qa`),
      [runRequest],
      1
    );
    expect(needsYou).toMatchObject({
      code: CODE,
      report: "needs-you",
      run: true,
      handback: { message: "two issues need a label call", truncated: false },
    });
    const done = findHandback(
      screen(`${echo}\n⏺ DAINTREE-DONE-k7f3qa: triaged all six END-k7f3qa`),
      [runRequest],
      1
    );
    expect(done).toMatchObject({
      report: "done",
      run: true,
      handback: { message: "triaged all six" },
    });
  });

  it("never reads the echoed run instruction as either report", () => {
    const echo = `> Triage the issues ${buildHandbackInstruction(CODE, "run")}`;
    expect(findHandback(screen(echo), [runRequest], 1)).toBeUndefined();
  });

  it("finds a needs-you report for any request, and reports it to the runs only for a run's (#16190)", () => {
    const text = "⏺ DAINTREE-NEEDS-YOU-k7f3qa: approve the deploy END-k7f3qa";
    expect(findHandback(screen(text), [{ code: CODE, seq: 1, delivered: true }], 1)).toMatchObject({
      report: "needs-you",
      run: false,
      handback: { message: "approve the deploy", report: "needs-you" },
    });
    expect(findHandback(screen(text), [runRequest], 1)).toMatchObject({
      report: "needs-you",
      run: true,
    });
  });

  it("takes the latest complete report of either form", () => {
    const text = [
      "  DAINTREE-DONE-k7f3qa: first pass done END-k7f3qa",
      "  DAINTREE-NEEDS-YOU-k7f3qa: the migration needs a decision END-k7f3qa",
    ].join("\n");
    expect(findHandback(screen(text), [runRequest], 1)).toMatchObject({
      report: "needs-you",
      handback: { message: "the migration needs a decision" },
    });
  });

  it("skips an opening of either form left unclosed before the next one", () => {
    const text = [
      "I'll print DAINTREE-NEEDS-YOU-k7f3qa if I get stuck.",
      "  DAINTREE-DONE-k7f3qa: all green END-k7f3qa",
    ].join("\n");
    expect(findHandback(screen(text), [runRequest], 1)).toMatchObject({
      report: "done",
      handback: { message: "all green" },
    });
  });

  it("finds a needs-you marker the TUI split at a hyphen", () => {
    const text = [
      "• Blocked on credentials. DAINTREE-NEEDS-",
      "  YOU-k7f3qa: no API key END-k7f3qa",
    ].join("\n");
    expect(findHandback(screen(text), [runRequest], 1)).toMatchObject({
      report: "needs-you",
      handback: { message: "no API key" },
    });
  });

  it("leaves an ordinary request's hit marked as no run's", () => {
    const hit = findHandback(
      screen("DAINTREE-DONE-k7f3qa: done END-k7f3qa"),
      [{ code: CODE, seq: 1, delivered: true }],
      1
    );
    expect(hit).toMatchObject({ report: "done", run: false });
  });
});

describe("keepFirstObservation (#13128)", () => {
  const held = { message: "draft", observedAt: 1_000, submissionToken: "tok-1", truncated: false };

  it("records the fresh capture when nothing is held", () => {
    const next = { ...held, observedAt: 2_000 };
    expect(keepFirstObservation(undefined, next)).toBe(next);
  });

  it("keeps the held object for an unchanged capture", () => {
    expect(keepFirstObservation(held, { ...held, observedAt: 2_000 })).toBe(held);
  });

  it("takes a changed capture but keeps the first observation", () => {
    expect(keepFirstObservation(held, { ...held, message: "final", observedAt: 2_000 })).toEqual({
      ...held,
      message: "final",
    });
  });

  it("treats a capture for another submission as fresh", () => {
    const next = { ...held, submissionToken: "tok-2", observedAt: 2_000 };
    expect(keepFirstObservation(held, next)).toBe(next);
  });

  it("takes a capture whose report alone changed, keeping the first observation (#16190)", () => {
    const done = { ...held, report: "done" as const };
    expect(keepFirstObservation(done, { ...done, report: "needs-you", observedAt: 2_000 })).toEqual(
      { ...done, report: "needs-you" }
    );
  });
});
