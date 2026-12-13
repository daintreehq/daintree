import { describe, expect, it } from "vitest";
import {
  buildWorktreeListPage,
  WORKTREE_LIST_PAGE_MAX_BYTES,
  WorktreeListArgsSchema,
  type WorktreeListArgs,
  type WorktreeListPage,
  type WorktreeSummary,
  WorktreeListRowTooLargeError,
} from "../worktreeListPage.js";
import { MCP_RESPONSE_TEXT_MAX_BYTES } from "../../config/mcpLimits.js";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function row(index: number, overrides: Partial<WorktreeSummary> = {}): WorktreeSummary {
  const id = `wt-${String(index).padStart(5, "0")}`;
  return {
    id,
    // Long, non-ASCII and escape-heavy, so character counts would undercount the wire.
    path: `/Users/开发者/项目/"quoted"\\${"深".repeat(40)}/worktrees/${id}-🌲`,
    branch: `feature/issue-${index}-分支`,
    isActive: false,
    isMain: false,
    issueNumber: index,
    issueTitle: `Issue ${index}: “smart quotes” and \u0001 control`,
    prNumber: null,
    prTitle: null,
    prUrl: null,
    status: null,
    lastCommit: `commit ${index}`,
    setupState: "unknown",
    ...overrides,
  };
}

function rows(count: number): WorktreeSummary[] {
  return Array.from({ length: count }, (_, i) => row(i));
}

function drain(
  summaries: () => readonly WorktreeSummary[],
  base: WorktreeListArgs = {},
  maxBytes?: number
): WorktreeListPage[] {
  const pages: WorktreeListPage[] = [];
  let args: WorktreeListArgs = base;
  for (let guard = 0; guard < 10_000; guard++) {
    const page = buildWorktreeListPage(summaries(), args, maxBytes);
    pages.push(page);
    if (page.nextOffset === null) return pages;
    args = {
      ...base,
      offset: page.nextOffset,
      setFingerprint: page.setFingerprint,
    };
  }
  throw new Error("did not finish");
}

describe("buildWorktreeListPage", () => {
  it("answers a small project in one page with every row", () => {
    const page = buildWorktreeListPage(rows(3), undefined);
    expect(page.worktrees.map((w) => w.id)).toEqual(["wt-00000", "wt-00001", "wt-00002"]);
    expect(page).toMatchObject({
      total: 3,
      hasMore: false,
      offset: 0,
      nextOffset: null,
      restarted: false,
    });
  });

  it("pages a list past the response cap, every page within budget and every id once", () => {
    const all = rows(600);
    expect(bytes({ worktrees: all })).toBeGreaterThan(MCP_RESPONSE_TEXT_MAX_BYTES * 3);

    const pages = drain(() => all);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const page of pages) {
      expect(bytes(page)).toBeLessThanOrEqual(WORKTREE_LIST_PAGE_MAX_BYTES);
      expect(page.restarted).toBe(false);
    }
    const seen = pages.flatMap((p) => p.worktrees.map((w) => w.id));
    expect(seen).toEqual(all.map((w) => w.id));
    expect(pages.at(-1)!.hasMore).toBe(false);
  });

  it("fills a page to within one row of the budget", () => {
    const all = rows(200);
    const budget = 10_000;
    const [first] = drain(() => all, {}, budget);
    const next = all[first!.worktrees.length]!;
    expect(bytes(first)).toBeLessThanOrEqual(budget);
    expect(bytes(first) + bytes(next) + 1).toBeGreaterThan(budget);
  });

  it("puts the main worktree first and the rest in id order, whatever order it was given", () => {
    const given = [row(2), row(0, { isMain: true, id: "zz-main" }), row(1)];
    const page = buildWorktreeListPage(given, {});
    expect(page.worktrees.map((w) => w.id)).toEqual(["zz-main", "wt-00001", "wt-00002"]);
    expect(buildWorktreeListPage([...given].reverse(), {}).setFingerprint).toBe(
      page.setFingerprint
    );
  });

  it("caps rows per page with limit", () => {
    const page = buildWorktreeListPage(rows(10), { limit: 4 });
    expect(page.worktrees).toHaveLength(4);
    expect(page.nextOffset).toBe(4);
    const second = buildWorktreeListPage(rows(10), {
      limit: 4,
      offset: 4,
      setFingerprint: page.setFingerprint,
    });
    expect(second.worktrees.map((w) => w.id)).toEqual([
      "wt-00004",
      "wt-00005",
      "wt-00006",
      "wt-00007",
    ]);
  });

  it("filters by exact branch, and answers a miss in one call", () => {
    const all = [...rows(50), row(99, { id: "wt-dup", branch: "feature/issue-7-分支" })];
    const hit = buildWorktreeListPage(all, { branch: "feature/issue-7-分支" });
    expect(hit.worktrees.map((w) => w.id)).toEqual(["wt-00007", "wt-dup"]);
    expect(hit.total).toBe(2);

    const miss = buildWorktreeListPage(all, { branch: "feature/issue-7" });
    expect(miss).toMatchObject({
      worktrees: [],
      total: 0,
      hasMore: false,
      nextOffset: null,
    });
    expect(buildWorktreeListPage(all, { branch: "FEATURE/issue-7-分支" }).total).toBe(0);
  });

  it("keeps detached worktrees out of a branch filter", () => {
    const page = buildWorktreeListPage([row(1, { branch: null })], {
      branch: "null",
    });
    expect(page.total).toBe(0);
  });

  it("restarts from the top when a row is swapped for another between pages", () => {
    let current = rows(40);
    const first = buildWorktreeListPage(current, { limit: 10 });
    // Same count: one removed before the boundary, one added after it.
    current = [...current.filter((w) => w.id !== "wt-00003"), row(500)];
    const next = buildWorktreeListPage(current, {
      limit: 10,
      offset: first.nextOffset!,
      setFingerprint: first.setFingerprint,
    });
    expect(next.restarted).toBe(true);
    expect(next.offset).toBe(0);
    expect(next.worktrees[0]!.id).toBe("wt-00000");
    expect(next.setFingerprint).not.toBe(first.setFingerprint);
  });

  it("restarts when a worktree switches branch under a branch filter's walk", () => {
    const current = rows(5).map((w) => ({ ...w, branch: "same" }));
    const first = buildWorktreeListPage(current, { branch: "same", limit: 2 });
    const changed = current.map((w, i) => (i === 0 ? { ...w, branch: "other" } : w));
    const next = buildWorktreeListPage(changed, {
      branch: "same",
      limit: 2,
      offset: 2,
      setFingerprint: first.setFingerprint,
    });
    expect(next.restarted).toBe(true);
  });

  it("carries on when only display fields change between pages", () => {
    const current = rows(20);
    const first = buildWorktreeListPage(current, { limit: 5 });
    const retitled = current.map((w): WorktreeSummary => ({
      ...w,
      prTitle: "new",
      status: "active",
      isActive: true,
    }));
    const next = buildWorktreeListPage(retitled, {
      limit: 5,
      offset: 5,
      setFingerprint: first.setFingerprint,
    });
    expect(next.restarted).toBe(false);
    expect(next.offset).toBe(5);
    expect(next.worktrees.map((w) => w.id)).toEqual(current.slice(5, 10).map((w) => w.id));
  });

  it("restarts on a fingerprint from another set", () => {
    const next = buildWorktreeListPage(rows(10), {
      offset: 3,
      setFingerprint: "stale",
    });
    expect(next).toMatchObject({ restarted: true, offset: 0 });
  });

  it("gives a row too large to share a page the next page to itself", () => {
    const big = row(1, { prTitle: "x".repeat(6_000) });
    const all = [row(0), big, row(2)];
    const budget = 7_000;
    const pages = drain(() => all, {}, budget);
    expect(pages.map((p) => p.worktrees.map((w) => w.id))).toEqual([
      ["wt-00000"],
      ["wt-00001"],
      ["wt-00002"],
    ]);
    expect(pages[1]!.worktrees[0]!.prTitle).toBe(big.prTitle);
  });

  it("drops a lone oversized row's free text, saying which, rather than overflow", () => {
    const big = row(1, {
      lastCommit: "c".repeat(3_000),
      prTitle: "p".repeat(3_000),
    });
    const page = buildWorktreeListPage([big], {}, 3_000);
    expect(bytes(page)).toBeLessThanOrEqual(3_000);
    const [only] = page.worktrees;
    expect(only).toMatchObject({
      id: big.id,
      path: big.path,
      branch: big.branch,
    });
    expect(only!.lastCommit).toBeNull();
    expect(only!.prTitle).toBeNull();
    expect(only!.omittedFields).toEqual(["lastCommit", "prTitle"]);
    expect(only!.issueTitle).toBe(big.issueTitle);
  });

  it("drops the longest free text first, so a short field never costs more than it saves", () => {
    const big = row(1, { lastCommit: "a", prTitle: "p".repeat(3_000) });
    const page = buildWorktreeListPage([big], {}, 2_000);
    expect(bytes(page)).toBeLessThanOrEqual(2_000);
    expect(page.worktrees[0]).toMatchObject({ lastCommit: "a", prTitle: null });
    expect(page.worktrees[0]!.omittedFields).toEqual(["prTitle"]);
  });

  it("fails rather than overflow when even a row's identity does not fit", () => {
    expect(() => buildWorktreeListPage([row(1, { path: "/p".repeat(2_000) })], {}, 1_000)).toThrow(
      WorktreeListRowTooLargeError
    );
  });

  it("returns an empty final page for an offset past the end of an unchanged set", () => {
    const first = buildWorktreeListPage(rows(3), {});
    const page = buildWorktreeListPage(rows(3), {
      offset: 9,
      setFingerprint: first.setFingerprint,
    });
    expect(page).toMatchObject({
      worktrees: [],
      offset: 3,
      hasMore: false,
      nextOffset: null,
    });
  });
});

describe("WorktreeListArgsSchema", () => {
  it("accepts no arguments", () => {
    expect(WorktreeListArgsSchema.safeParse(undefined).success).toBe(true);
    expect(WorktreeListArgsSchema.safeParse({}).success).toBe(true);
  });

  it("refuses an offset without the fingerprint it continues", () => {
    expect(WorktreeListArgsSchema.safeParse({ offset: 5 }).success).toBe(false);
    expect(WorktreeListArgsSchema.safeParse({ offset: 0 }).success).toBe(true);
    expect(WorktreeListArgsSchema.safeParse({ offset: 5, setFingerprint: "f" }).success).toBe(true);
  });

  it("refuses an empty branch", () => {
    expect(WorktreeListArgsSchema.safeParse({ branch: "" }).success).toBe(false);
  });
});
