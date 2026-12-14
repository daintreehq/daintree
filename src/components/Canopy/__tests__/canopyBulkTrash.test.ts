// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { AgentState } from "@shared/types/agent";
import { isolatedComposerScope, makeDraftKey } from "@/lib/draftKey";
import { ALL_HOSTS_ID } from "@/store/canopyStore";
import { allHostsKey } from "../canopyAllHosts";
import {
  bulkTrashHold,
  bulkTrashWorktree,
  handedRunBlocked,
  handedRunChange,
  handedRunTyped,
  rekeyHeld,
  hasReplyDraft,
} from "../canopyBulkTrash";
import { hostRefusal, refusedOutcomes } from "../canopyHostSource";
import type { CanopyItem } from "../canopyModel";
import type { CanopyInputMark } from "@shared/types/ipc/canopy";

function item(
  runId: string,
  agentState?: AgentState,
  workspaceId = "p1",
  counts: { answerAttention?: number; questionAttention?: number } = {}
): CanopyItem {
  return { runId, workspaceId, row: { run: { agentState, ...counts } } } as unknown as CanopyItem;
}

describe("bulkTrashHold", () => {
  it("holds back a run seen working, or with typed text, or a reply drafted here", () => {
    expect(bulkTrashHold(item("a", "working"), "empty", false)).toBe("working");
    expect(bulkTrashHold(item("a", "directing"), undefined, false)).toBe("working");
    expect(bulkTrashHold(item("a", "waiting"), "typed", false)).toBe("typed");
    expect(bulkTrashHold(item("a", "idle"), "empty", true)).toBe("reply");
    // Working is said first: it is what the person would weigh first.
    expect(bulkTrashHold(item("a", "working"), "typed", true)).toBe("working");
  });

  it("holds back a run Decisions holds an answer or a question for, after working", () => {
    expect(
      bulkTrashHold(item("a", "completed", "p1", { questionAttention: 1 }), "empty", false)
    ).toBe("question");
    expect(
      bulkTrashHold(
        item("a", "waiting", "p1", { answerAttention: 1, questionAttention: 1 }),
        "typed",
        true
      )
    ).toBe("answer");
    expect(
      bulkTrashHold(
        item("a", "working", "p1", { answerAttention: 1, questionAttention: 1 }),
        "empty",
        false
      )
    ).toBe("working");
    expect(
      bulkTrashHold(item("a", "completed", "p1", { answerAttention: 0 }), "empty", false)
    ).toBeNull();
    expect(bulkTrashHold(item("a", "waiting", "p1", { questionAttention: 1 }), "typed", true)).toBe(
      "question"
    );
  });

  it("holds back a run whose worktree has work only on this machine, after everything seen in its terminal", () => {
    const observed = (unpushedCommits: number | null, changedEntries = 0, hiddenFromStatus = 0) =>
      ({ kind: "observed", unpushedCommits, changedEntries, hiddenFromStatus }) as const;
    const done = item("a", "completed");
    expect(bulkTrashHold(done, "empty", false, observed(0))).toBeNull();
    expect(bulkTrashHold(done, "empty", false, { kind: "not-applicable" })).toBeNull();
    expect(bulkTrashHold(done, "empty", false, observed(72))).toBe("unpushed");
    expect(bulkTrashHold(done, "empty", false, observed(null))).toBe("unpushed");
    expect(bulkTrashHold(done, "empty", false, observed(0, 3))).toBe("uncommitted");
    expect(bulkTrashHold(done, "empty", false, observed(0, 0, 1))).toBe("uncommitted");
    expect(bulkTrashHold(done, "empty", false, observed(2, 3))).toBe("unpushed");
    expect(bulkTrashHold(done, "empty", false, { kind: "unreadable" })).toBe("unreadable");
    expect(bulkTrashHold(done, "typed", false, observed(72))).toBe("typed");
    expect(bulkTrashHold(done, "empty", true, observed(0, 3))).toBe("reply");
  });

  it("reads a run in a worktree that no host answered for as unreadable, and one in none as nothing to read", () => {
    const inTree = {
      runId: "a",
      workspaceId: "p1",
      row: { run: { agentState: "completed", worktreeId: "/wt/a" } },
    } as unknown as CanopyItem;
    expect(bulkTrashWorktree(inTree, undefined)).toEqual({ kind: "unreadable" });
    expect(bulkTrashWorktree(item("b", "completed"), undefined)).toEqual({
      kind: "not-applicable",
    });
    const clean = {
      kind: "observed",
      unpushedCommits: 0,
      changedEntries: 0,
      hiddenFromStatus: 0,
    } as const;
    expect(bulkTrashWorktree(inTree, clean)).toBe(clean);
    // Its host said it is the main checkout: nothing to hold it for.
    expect(bulkTrashWorktree(inTree, { kind: "not-applicable" })).toEqual({
      kind: "not-applicable",
    });
  });

  it("never holds back for the agent's own suggestion, or for an input nobody could read", () => {
    expect(bulkTrashHold(item("a", "waiting"), "suggestion", false)).toBeNull();
    expect(bulkTrashHold(item("a", "completed"), "unknown", false)).toBeNull();
    expect(bulkTrashHold(item("a", "exited"), undefined, false)).toBeNull();
  });
});

describe("hasReplyDraft", () => {
  const own = "own-host";
  const drafts = (entries: Array<[string, string]>) => new Map(entries);

  it("finds a reply drafted on the window's own host, under either name the run was shown by", () => {
    const local = makeDraftKey("r1", isolatedComposerScope());
    const viaAllHosts = makeDraftKey(allHostsKey(own, "r1"), isolatedComposerScope());
    expect(hasReplyDraft(drafts([[local, "fix it"]]), item("r1"), null, own)).toBe(true);
    expect(hasReplyDraft(drafts([[viaAllHosts, "fix it"]]), item("r1"), null, own)).toBe(true);
    expect(
      hasReplyDraft(
        drafts([[local, "fix it"]]),
        item(allHostsKey(own, "r1"), undefined, allHostsKey(own, "p1")),
        ALL_HOSTS_ID,
        own
      )
    ).toBe(true);
  });

  it("finds another host's reply only under that host's scope", () => {
    const remote = makeDraftKey("r1", isolatedComposerScope("remote"));
    const shownAllHosts = item(allHostsKey("remote", "r1"), undefined, allHostsKey("remote", "p1"));
    expect(hasReplyDraft(drafts([[remote, "go on"]]), shownAllHosts, ALL_HOSTS_ID, own)).toBe(true);
    expect(hasReplyDraft(drafts([[remote, "go on"]]), item("r1"), "remote", own)).toBe(true);
    // The same id on the window's own host is another terminal.
    expect(hasReplyDraft(drafts([[remote, "go on"]]), item("r1"), null, own)).toBe(false);
  });

  it("counts only text, not whitespace left behind", () => {
    const local = makeDraftKey("r1", isolatedComposerScope());
    expect(hasReplyDraft(drafts([[local, "  \n "]]), item("r1"), null, own)).toBe(false);
  });
});

describe("hostRefusal", () => {
  it("says a host too old for bulk trash plainly, rather than the call's name", () => {
    // Its link refuses a channel it doesn't know before its Canopy hears of it.
    const atLink = new Error("[AppError|VALIDATION] Invalid payload for canopy.invoke");
    const byName = new Error(
      "[AppError|VALIDATION] canopy:trash-batch can't be called on another host's Canopy"
    );
    expect(hostRefusal(atLink)).toMatch(/too old to trash agents together/);
    expect(hostRefusal(byName)).toMatch(/too old to trash agents together/);
    // Any other refusal is said as it is.
    expect(hostRefusal(new Error("[AppError|VALIDATION] Invalid runs"))).toBe("Invalid runs");
  });

  it("gives a host's own words for a refusal, and plain errors as they are", () => {
    const driven = new Error(
      `[AppError|DRIVEN_ELSEWHERE|${encodeURIComponent("This project is being driven from another screen.")}] project p1 is driven elsewhere`
    );
    expect(hostRefusal(driven)).toBe("This project is being driven from another screen.");
    expect(hostRefusal(new Error("offline"))).toBe("offline");
  });

  it("names every run of a refused host", () => {
    expect(
      refusedOutcomes(
        [
          { runId: "a", spawnedAt: 1 },
          { runId: "b", spawnedAt: 2 },
        ],
        new Error("offline")
      )
    ).toEqual([
      { runId: "a", error: "offline" },
      { runId: "b", error: "offline" },
    ]);
  });
});

describe("a handed run's review (#18494)", () => {
  const stopped = (overrides: Record<string, unknown> = {}) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a run's row alone stands in for the item
    ({
      runId: "r",
      workspaceId: "p1",
      row: { run: { agentState: "waiting", spawnedAt: 10, since: 100, ...overrides } },
    }) as unknown as CanopyItem;

  it("leaves a run out on new work, an ask, a restart, any transition, or leaving the list", () => {
    const opened = stopped();
    expect(handedRunChange(opened, stopped())).toBeNull();
    expect(handedRunChange(opened, undefined)).toBe("gone");
    expect(handedRunChange(opened, stopped({ spawnedAt: 11 }))).toBe("respawned");
    expect(handedRunChange(opened, stopped({ agentState: "working", since: 200 }))).toBe("working");
    expect(handedRunChange(opened, stopped({ agentState: "directing" }))).toBe("working");
    expect(handedRunChange(opened, stopped({ waitingReason: "approval" }))).toBe("asking");
    expect(handedRunChange(opened, stopped({ waitingReason: "question" }))).toBe("asking");
    expect(handedRunChange(opened, stopped({ questionAttention: 1 }))).toBe("asking");
    expect(handedRunChange(opened, stopped({ answerAttention: 1 }))).toBe("asking");
    expect(handedRunChange(opened, stopped({ since: 300 }))).toBe("moved");
    expect(handedRunChange(opened, stopped({ agentState: "completed" }))).toBe("moved");
    // An approval it was already waiting on when handed over is no change.
    const approving = stopped({ waitingReason: "approval" });
    expect(handedRunChange(approving, stopped({ waitingReason: "approval" }))).toBeNull();
  });

  it("keeps out a run typed into since the review opened, by its screen or its host's record", () => {
    const openedAt = 55;
    const read = (mark: CanopyInputMark, state = "unknown" as const) => ({
      runId: "r",
      state,
      mark,
    });
    // Input before the review opened is the run as handed over.
    expect(handedRunTyped(read({ typedAt: 50, promptAt: 40 }), openedAt)).toBeNull();
    expect(handedRunTyped(read({}), openedAt)).toBeNull();
    // A paste or keys its screen can't show, and a prompt sent to it, after it opened.
    expect(handedRunTyped(read({ typedAt: 60 }), openedAt)).toBe("typed");
    expect(handedRunTyped(read({ typedAt: 50, promptAt: 56 }), openedAt)).toBe("typed");
    // At the very instant it opened is still before anything the person did in it.
    expect(handedRunTyped(read({ typedAt: openedAt, promptAt: openedAt }), openedAt)).toBeNull();
    // A transition since it opened, its input untouched: it worked and settled again.
    expect(handedRunTyped(read({ typedAt: 50, stateAt: 56 }), openedAt)).toBe("moved");
    expect(handedRunTyped(read({ stateAt: openedAt }), openedAt)).toBeNull();
    expect(handedRunTyped({ runId: "r", state: "typed", mark: {} }, openedAt)).toBe("typed");
    // Not read now, or read with no record behind it: it couldn't be checked, so it stays.
    expect(handedRunTyped(undefined, openedAt)).toBe("recheck");
    expect(handedRunTyped({ runId: "r", state: "unknown" }, openedAt)).toBe("recheck");
  });

  it("keeps a run seen working, asking or typed into out of reach, but not one only unread", () => {
    const waiting = stopped();
    for (const hold of ["working", "answer", "question", "typed"] as const) {
      expect(handedRunBlocked(hold, waiting)).toBe(true);
    }
    expect(handedRunBlocked(undefined, waiting)).toBe(false);
    expect(handedRunBlocked("unreadable", waiting)).toBe(false);
    expect(handedRunBlocked("uncommitted", waiting)).toBe(false);
    expect(handedRunBlocked("reply", waiting)).toBe(false);
    // At its own approval or question when handed over, with nothing in Decisions.
    expect(handedRunBlocked(undefined, stopped({ waitingReason: "approval" }))).toBe(true);
    expect(handedRunBlocked(undefined, stopped({ waitingReason: "question" }))).toBe(true);
    expect(handedRunBlocked(undefined, stopped({ waitingReason: "prompt" }))).toBe(false);
  });
});

describe("rekeyHeld (#18494)", () => {
  it("carries a review's drops between a run's row here and where it is, All hosts' keys included", () => {
    const local = item("r1");
    const listedAll = item("local\u0000r2");
    const where = (candidate: CanopyItem) => `p1\u0000${candidate.runId.split("\u0000").pop()}`;
    const byPlace = rekeyHeld(
      [local, listedAll],
      new Map([
        ["r1", "asking" as const],
        ["stray", "typed" as const],
      ]),
      (candidate) => candidate.runId,
      where
    );
    expect([...byPlace]).toEqual([["p1\u0000r1", "asking"]]);
    // The same runs listed again under All hosts find what they left out.
    const reopened = [item("local\u0000r1"), listedAll];
    expect([...rekeyHeld(reopened, byPlace, where, (candidate) => candidate.runId)]).toEqual([
      ["local\u0000r1", "asking"],
    ]);
  });
});
