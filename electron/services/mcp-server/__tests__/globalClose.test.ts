import { describe, expect, it, vi } from "vitest";
import type { GlobalLiveCloseTarget } from "../../assistants/GlobalWorkerSteer.js";
import {
  globalCloseBatchQuestion,
  globalCloseQuestion,
  heldCloseTargetOf,
  readGlobalCloseWorktrees,
  sameGlobalCloseTarget,
  settleGlobalCloseAnswer,
  type GlobalHeldCloseTarget,
} from "../globalClose.js";

/** What the relay carries of one question line (#13501). */
const RELAY_LINE_MAX_CHARS = 1_000;

const TARGET: GlobalLiveCloseTarget = {
  kind: "live",
  generation: 4,
  closeClass: "handback",
  agentId: "claude",
  agentState: "waiting",
  waitingReason: "prompt",
  lastStateChange: 1_000,
  lastTypedInputAt: 900,
  title: "Fix the flaky test",
};

describe("the global close's worktree read (#18151)", () => {
  const signal = new AbortController().signal;
  const clean = {
    kind: "observed",
    unpushedCommits: 0,
    changedEntries: 0,
    hiddenFromStatus: 0,
  } as const;

  it("reads nothing when no panel sits in a worktree", async () => {
    const read = vi.fn(async () => [clean]);
    expect(await readGlobalCloseWorktrees(read, "p", [{}], signal)).toEqual([
      { kind: "not-applicable" },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves each panel in a worktree unreadable when the read fails, is missing, or comes back short", async () => {
    const targets = [{ worktreeId: "/wt/a" }, {}, { worktreeId: "/wt/b" }];
    const unreadable = [{ kind: "unreadable" }, { kind: "not-applicable" }, { kind: "unreadable" }];
    expect(await readGlobalCloseWorktrees(undefined, "p", targets, signal)).toEqual(unreadable);
    expect(
      await readGlobalCloseWorktrees(
        async () => {
          throw new Error("no git");
        },
        "p",
        targets,
        signal
      )
    ).toEqual(unreadable);
    const read = vi.fn(async () => [clean]);
    expect(await readGlobalCloseWorktrees(read, "p", targets, signal)).toEqual([
      clean,
      { kind: "not-applicable" },
      { kind: "unreadable" },
    ]);
    expect(read).toHaveBeenCalledWith("p", ["/wt/a", undefined, "/wt/b"], signal);
  });

  it("puts what only this machine holds on the panel's line, and nothing for a clean one", () => {
    const line = (worktree: Parameters<typeof globalCloseQuestion>[2]) =>
      globalCloseQuestion("t-1", TARGET, worktree).lines[1];
    expect(line(clean)).not.toContain("—");
    expect(line({ ...clean, unpushedCommits: 72, changedEntries: 1 })).toMatch(
      / — 72 commits on no remote, 1 changed or untracked path$/
    );
    expect(line({ kind: "unreadable" })).toMatch(/ — Worktree state unreadable$/);
    expect(line({ ...clean, unpushedCommits: null, hiddenFromStatus: 2 })).toMatch(
      / — Branch has no commits yet, 2 tracked files git doesn't check$/
    );
  });
});

describe("the global close's question (#16750)", () => {
  it("keeps every line inside what the relay carries, whatever the id or title", () => {
    const longId = `terminal-${"x".repeat(1_500)}`;
    const target = { ...TARGET, title: "t".repeat(2_000) };
    const single = globalCloseQuestion(longId, target);
    const batch = globalCloseBatchQuestion([{ terminalId: longId, target }], 2);

    for (const line of [...single.lines, ...batch.lines]) {
      expect(line.length).toBeLessThanOrEqual(RELAY_LINE_MAX_CHARS);
    }
    // The stop is never cut off, and the id keeps its end.
    const errorStop = globalCloseBatchQuestion(
      [{ terminalId: longId, target: { ...target, closeClass: "requires-person" } }],
      0
    );
    expect(errorStop.lines[0]).toContain("may pick up again");
    expect(errorStop.lines[0]).toContain(longId.slice(-20));
    expect(single.subject.length).toBeLessThanOrEqual(256);
  });

  it("names an agent stopped on an error as one that may pick up again", () => {
    const question = globalCloseQuestion("t-1", {
      ...TARGET,
      closeClass: "requires-person",
      waitingReason: "error",
    });
    expect(question.lines.join("\n")).toContain("may pick up again");
  });

  it("says how many of the call's own panels close with the batch", () => {
    const lines = (own: number) =>
      globalCloseBatchQuestion([{ terminalId: "t-1", target: TARGET }], own).lines.join("\n");
    expect(lines(0)).not.toContain("also closes");
    expect(lines(3)).toContain("also closes up to 3 panels");
  });
});

describe("sameGlobalCloseTarget (#16750)", () => {
  it.each([
    ["generation", { generation: 5 }],
    ["close class", { closeClass: "requires-person" as const }],
    ["agent", { agentId: "codex" }],
    ["state", { agentState: "completed" as const }],
    ["waiting reason", { waitingReason: undefined }],
    ["typed input", { lastTypedInputAt: 950 }],
    ["state change", { lastStateChange: 1_200 }],
  ])("tells a changed %s apart", (_what, change) => {
    expect(sameGlobalCloseTarget(TARGET, { ...TARGET, ...change })).toBe(false);
  });

  it("takes an unchanged run as the same, and no run as not", () => {
    expect(sameGlobalCloseTarget(TARGET, { ...TARGET })).toBe(true);
    expect(sameGlobalCloseTarget(TARGET, null)).toBe(false);
  });
});

describe("settleGlobalCloseAnswer (#16750)", () => {
  it("carries an answer's deadline, and tells a person's yes from a skip", () => {
    expect(settleGlobalCloseAnswer({ decision: "approved", deadline: 9 }, false, "'t'")).toEqual({
      kind: "approved",
      deadline: 9,
    });
    expect(
      settleGlobalCloseAnswer(
        { decision: "approved", deadline: 9, authorization: "skip-preference" },
        false,
        "'t'"
      )
    ).toEqual({ kind: "skipped", deadline: 9 });
  });

  it("takes no skip for a close only the person may approve", () => {
    const settled = settleGlobalCloseAnswer(
      { decision: "approved", deadline: 9, authorization: "skip-preference" },
      true,
      "'t'"
    );
    expect(settled).toMatchObject({ kind: "refused", error: { code: "CONFIRMATION_REQUIRED" } });
  });
});

const HELD: GlobalHeldCloseTarget = {
  kind: "held",
  closeClass: "requires-person",
  agentId: "claude",
  heldReason: "host-ended-uncleanly",
  restoredAt: 5_000,
  lastSeen: { agentState: "working", at: Date.UTC(2026, 11, 8, 14, 32) },
  title: "Review the auth change",
};

describe("heldCloseTargetOf (#18406)", () => {
  const row = (extra: Record<string, unknown> = {}, restored: Record<string, unknown> = {}) => ({
    id: "t-1",
    kind: "terminal",
    worktreeId: "/wt/a",
    title: "  Review the auth change ",
    location: "grid",
    agentId: "claude",
    agentState: null,
    restored: {
      at: 5_000,
      disposition: "held",
      heldReason: "host-ended-uncleanly",
      lastSeen: { agentState: "working", at: 4_000 },
      ...restored,
    },
    ...extra,
  });
  const listing = (...rows: unknown[]) => ({ terminals: rows, panelLimit: {} });

  it("reads a held pane's hold, last sight, title and worktree off its listing", () => {
    expect(heldCloseTargetOf(listing(row()), "t-1")).toEqual({
      kind: "held",
      closeClass: "requires-person",
      agentId: "claude",
      heldReason: "host-ended-uncleanly",
      restoredAt: 5_000,
      lastSeen: { agentState: "working", at: 4_000 },
      title: "Review the auth change",
      worktreeId: "/wt/a",
    });
  });

  it("reads one with nothing seen before the hold, no title and no worktree", () => {
    const bare = row({ title: null, worktreeId: null }, { lastSeen: undefined });
    expect(heldCloseTargetOf(listing(bare), "t-1")).toEqual({
      kind: "held",
      closeClass: "requires-person",
      agentId: "claude",
      heldReason: "host-ended-uncleanly",
      restoredAt: 5_000,
    });
  });

  it.each([
    ["no row for the id", listing(row({ id: "t-2" }))],
    ["two rows for it", listing(row(), row())],
    ["a pane in the trash", listing(row({ location: "trash" }))],
    ["a pane restore resumed", listing(row({}, { disposition: "resume", heldReason: undefined }))],
    ["a row resumed that still names a reason", listing(row({}, { disposition: "resume" }))],
    ["a hold with no reason", listing(row({}, { heldReason: "" }))],
    ["a pane no agent was launched in", listing(row({ agentId: null }))],
    ["a pane restore never rebuilt", listing(row({ restored: undefined }))],
    ["a malformed listing", { terminals: "nope" }],
    ["no listing", null],
  ])("reads nothing held in %s", (_what, answer) => {
    expect(heldCloseTargetOf(answer, "t-1")).toBeNull();
  });
});

describe("the global close's question about a held pane (#18406)", () => {
  it("says it's held, why, what was last seen and when, and that nothing runs there", () => {
    const question = globalCloseQuestion("t-1", HELD);
    expect(question.subject).toBe("Review the auth change");
    expect(question.lines[1]).toMatch(
      /^Agent: [^,]+, held on restart: Daintree ended uncleanly while it ran; last seen working since 2026-12-08 14:32 UTC$/
    );
    expect(question.lines.join("\n")).not.toContain("input box");
    expect(question.lines.join("\n")).toContain("no process behind it");
  });

  it("says a held pane may leave its saved layout outright, past the trash", () => {
    const heldLast = globalCloseQuestion("t-1", HELD).lines.at(-1)!;
    const liveLast = globalCloseQuestion("t-1", TARGET).lines.at(-1)!;
    expect(heldLast).toMatch(
      /^A closed panel goes to the trash, .*removed from its project's saved layout outright, leaving nothing to recover\.$/
    );
    expect(liveLast).not.toContain("saved layout");
    const mixed = globalCloseBatchQuestion(
      [
        { terminalId: "t-1", target: TARGET },
        { terminalId: "t-2", target: HELD },
      ],
      0
    ).lines.at(-1);
    expect(mixed).toBe(heldLast);
  });

  it("says when nothing was seen before the hold, or not when", () => {
    const line = (target: GlobalHeldCloseTarget) => globalCloseQuestion("t-1", target).lines[1];
    expect(line({ ...HELD, lastSeen: undefined })).toMatch(
      /nothing was recorded of it before the hold$/
    );
    expect(line({ ...HELD, lastSeen: { agentState: "completed" } })).toMatch(
      /last seen completed before the hold$/
    );
  });

  it("names a reason it has no words for, clipped", () => {
    const line = globalCloseQuestion("t-1", { ...HELD, heldReason: "r".repeat(500) }).lines[1]!;
    expect(line).toContain("its hold says rrr");
    expect(line.length).toBeLessThan(250);
  });

  it("keeps every line inside what the relay carries, whatever the id, title or state", () => {
    const longId = `terminal-${"x".repeat(1_500)}`;
    const target: GlobalHeldCloseTarget = {
      ...HELD,
      title: "t".repeat(2_000),
      heldReason: "r".repeat(2_000),
      lastSeen: { agentState: "s".repeat(2_000), at: 1 },
    };
    const single = globalCloseQuestion(longId, target);
    const batch = globalCloseBatchQuestion([{ terminalId: longId, target }], 2);
    for (const line of [...single.lines, ...batch.lines]) {
      expect(line.length).toBeLessThanOrEqual(RELAY_LINE_MAX_CHARS);
    }
  });

  it("says what a batch's panels hold in common, by which kinds it asks about", () => {
    const last = (targets: Array<typeof TARGET | GlobalHeldCloseTarget>) =>
      globalCloseBatchQuestion(
        targets.map((target, index) => ({ terminalId: `t-${index}`, target })),
        0
      ).lines.at(-2);
    expect(last([TARGET, TARGET])).toBe("None of their input boxes holds anything typed.");
    expect(last([HELD, HELD])).toBe("None of them has a process behind it.");
    expect(last([TARGET, HELD])).toMatch(/^The held ones have no process behind them, and none/);
  });
});

describe("sameGlobalCloseTarget for a held pane (#18406)", () => {
  it.each([
    ["reason", { heldReason: "held-by-plugin" }],
    ["restore", { restoredAt: 6_000 }],
    ["last state", { lastSeen: { agentState: "completed", at: HELD.lastSeen!.at } }],
    ["last sight's time", { lastSeen: { agentState: "working" } }],
    ["agent", { agentId: "codex" }],
    ["worktree", { worktreeId: "/wt/b" }],
  ])("tells a changed %s apart", (_what, change) => {
    expect(sameGlobalCloseTarget(HELD, { ...HELD, ...change })).toBe(false);
  });

  it("takes an unchanged hold as the same, and never a live run for it", () => {
    expect(sameGlobalCloseTarget(HELD, { ...HELD })).toBe(true);
    expect(sameGlobalCloseTarget(HELD, TARGET)).toBe(false);
    expect(sameGlobalCloseTarget(TARGET, HELD)).toBe(false);
  });
});
