import { describe, it, expect } from "vitest";
import {
  getWorktreeHeadline,
  getWorktreeBranchLabel,
  getWorktreeQualifier,
  isMainWorktreeOnStandardBranch,
} from "../worktreeHeadline";
import type { Worktree } from "@shared/types/worktree";

const createWorktree = (overrides: Partial<Worktree> = {}): Worktree => ({
  id: "test-id",
  path: "/home/user/project",
  name: "project",
  branch: "feature/thing",
  isCurrent: false,
  isMainWorktree: false,
  ...overrides,
});

/** A linked PR as the forge cache stores it, with or without a fetched title. */
const withLinkedPr = (number: number, title?: string): Partial<Worktree> => ({
  linked: {
    providerId: "github",
    pr: {
      ref: { providerId: "github", owner: "test", repo: "test", number, rawData: {} },
      state: "open",
      url: `https://github.com/test/test/pull/${number}`,
      ...(title !== undefined ? { title } : {}),
    },
  },
});

describe("getWorktreeHeadline — PR-originated", () => {
  it("leads with the linked PR title", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 123, ...withLinkedPr(123, "Fix the thing") })
    );
    expect(headline).toEqual({
      kind: "pr",
      number: 123,
      title: "Fix the thing",
      label: "#123 Fix the thing",
    });
  });

  it("falls back to the flat prTitle when there is no linked PR yet", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 123, prTitle: "Cached title" })
    );
    expect(headline).toEqual({
      kind: "pr",
      number: 123,
      title: "Cached title",
      label: "#123 Cached title",
    });
  });

  it("renders the bare number while the title is still cold", () => {
    const headline = getWorktreeHeadline(createWorktree({ sourcePrNumber: 123 }));
    expect(headline).toEqual({ kind: "pr", number: 123, title: undefined, label: "#123" });
  });

  it("lets an explicitly empty linked title suppress the flat prTitle", () => {
    // `??` only falls through on null/undefined, so an empty linked title is a
    // deliberate "no title", not a miss.
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 123, prTitle: "Stale", ...withLinkedPr(123, "") })
    );
    expect(headline).toEqual({ kind: "pr", number: 123, title: "", label: "#123" });
  });

  it("treats sourcePrNumber 0 as no PR at all", () => {
    // Truthiness, not `!= null`: PR #0 does not exist, and a `!= null` check
    // here would hijack the headline of a worktree that has a real issue.
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 0, issueNumber: 42, issueTitle: "Issue" })
    );
    expect(headline).toEqual({ kind: "issue", number: 42, title: "Issue", label: "#42 Issue" });
  });

  it("wins over an issue even while its own title is still cold", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 7, issueNumber: 42, issueTitle: "Issue" })
    );
    expect(headline).toEqual({ kind: "pr", number: 7, title: undefined, label: "#7" });
  });

  it("wins over the main-on-standard-branch layout", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 7, isMainWorktree: true, name: "daintree", branch: "main" })
    );
    expect(headline.kind).toBe("pr");
  });

  it("uses the flat prTitle when the linked PR has no title field", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 123, prTitle: "Flat title", ...withLinkedPr(123) })
    );
    expect(headline).toEqual({
      kind: "pr",
      number: 123,
      title: "Flat title",
      label: "#123 Flat title",
    });
  });

  it("does not treat a merely linked PR as PR-originated", () => {
    // `sourcePrNumber` is the discriminator, not the presence of a linked PR.
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 42, issueTitle: "Issue", ...withLinkedPr(99, "Some PR") })
    );
    expect(headline).toEqual({ kind: "issue", number: 42, title: "Issue", label: "#42 Issue" });
  });
});

describe("getWorktreeHeadline — issue", () => {
  it("uses the fetched issue title", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 456, issueTitle: "Real title" })
    );
    expect(headline).toEqual({
      kind: "issue",
      number: 456,
      title: "Real title",
      label: "#456 Real title",
    });
  });

  it("falls back to the branch-derived title", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 456, branchDerivedTitle: "Derived title" })
    );
    expect(headline).toEqual({
      kind: "issue",
      number: 456,
      title: "Derived title",
      label: "#456 Derived title",
    });
  });

  it("falls through to the branch when the number has no title anywhere", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 456, branch: "feature/thing" })
    );
    expect(headline).toEqual({ kind: "branch", label: "feature/thing" });
  });

  it("falls through to the branch when a title has no issue number", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueTitle: "Orphan title", branch: "feature/thing" })
    );
    expect(headline).toEqual({ kind: "branch", label: "feature/thing" });
  });

  it("treats issueNumber 0 as no issue at all", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 0, issueTitle: "Title", branch: "feature/thing" })
    );
    expect(headline).toEqual({ kind: "branch", label: "feature/thing" });
  });

  it("lets an explicitly empty issueTitle suppress the branch-derived fallback", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ issueNumber: 456, issueTitle: "", branchDerivedTitle: "Derived" })
    );
    expect(headline).toEqual({ kind: "branch", label: "feature/thing" });
  });
});

describe("getWorktreeHeadline — main on a standard branch", () => {
  it.each(["main", "master", "develop", "dev", "MAIN", "Develop"])(
    "treats %s as a standard branch",
    (branch) => {
      expect(
        getWorktreeHeadline(createWorktree({ isMainWorktree: true, name: "daintree", branch }))
      ).toEqual({ kind: "main", label: "daintree" });
    }
  );

  it("does not treat a near miss like development as standard", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ isMainWorktree: true, name: "daintree", branch: "development" })
    );
    expect(headline).toEqual({ kind: "branch", label: "development" });
  });

  it("still yields to an issue headline", () => {
    const headline = getWorktreeHeadline(
      createWorktree({
        isMainWorktree: true,
        name: "daintree",
        branch: "main",
        issueNumber: 1,
        issueTitle: "Something",
      })
    );
    expect(headline.kind).toBe("issue");
  });

  it("falls back to the name for a detached main carrying a stale branch", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ isMainWorktree: true, name: "daintree", branch: "main", isDetached: true })
    );
    expect(headline).toEqual({ kind: "branch", label: "daintree" });
  });

  it("falls back to the name for a branchless main", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ isMainWorktree: true, name: "daintree", branch: undefined })
    );
    expect(headline).toEqual({ kind: "branch", label: "daintree" });
  });
});

describe("getWorktreeHeadline — branch", () => {
  it("uses the branch for a non-main worktree", () => {
    expect(getWorktreeHeadline(createWorktree({ branch: "bugfix/thing" }))).toEqual({
      kind: "branch",
      label: "bugfix/thing",
    });
  });

  it("falls back to the name for a branchless non-main worktree", () => {
    expect(getWorktreeHeadline(createWorktree({ name: "orphan", branch: undefined }))).toEqual({
      kind: "branch",
      label: "orphan",
    });
  });

  it("keeps the stale branch for a detached non-main worktree", () => {
    // Only main swaps to its name when detached; the rest keep what the
    // snapshot last read, matching `useWorktreeStatus`.
    expect(
      getWorktreeHeadline(createWorktree({ branch: "feature/gone", isDetached: true }))
    ).toEqual({ kind: "branch", label: "feature/gone" });
  });

  it("supplies the fallback for an empty branch while the raw label stays empty", () => {
    // The two helpers part ways here on purpose: the card renders an empty
    // BranchLabel beside the rest of the card, a one-line row cannot.
    const worktree = createWorktree({ name: "orphan", branch: "" });
    expect(getWorktreeBranchLabel(worktree)).toBe("");
    expect(getWorktreeHeadline(worktree)).toEqual({ kind: "branch", label: "Untitled worktree" });
  });

  it("supplies the Untitled worktree fallback when the label trims to nothing", () => {
    expect(getWorktreeHeadline(createWorktree({ name: "   ", branch: "  " }))).toEqual({
      kind: "branch",
      label: "Untitled worktree",
    });
  });
});

describe("getWorktreeBranchLabel", () => {
  it("uses the branch for main when it is checked out", () => {
    expect(
      getWorktreeBranchLabel(
        createWorktree({ isMainWorktree: true, name: "daintree", branch: "main" })
      )
    ).toBe("main");
  });

  it("uses the name for a detached main", () => {
    expect(
      getWorktreeBranchLabel(
        createWorktree({ isMainWorktree: true, name: "daintree", branch: "main", isDetached: true })
      )
    ).toBe("daintree");
  });

  it("uses the name for a branchless main", () => {
    expect(
      getWorktreeBranchLabel(
        createWorktree({ isMainWorktree: true, name: "daintree", branch: undefined })
      )
    ).toBe("daintree");
    // An empty branch counts as branchless too — the guard is falsiness, not
    // `=== undefined`, so main never renders a nameless row.
    expect(
      getWorktreeBranchLabel(createWorktree({ isMainWorktree: true, name: "daintree", branch: "" }))
    ).toBe("daintree");
  });

  it("uses the branch for a non-main worktree, detached or not", () => {
    expect(getWorktreeBranchLabel(createWorktree({ branch: "feature/x" }))).toBe("feature/x");
    expect(getWorktreeBranchLabel(createWorktree({ branch: "feature/x", isDetached: true }))).toBe(
      "feature/x"
    );
  });

  it("uses the name for a branchless non-main worktree", () => {
    expect(getWorktreeBranchLabel(createWorktree({ name: "orphan", branch: undefined }))).toBe(
      "orphan"
    );
  });

  it("returns the label raw, without trimming or inventing a fallback", () => {
    // The compact headline adds "Untitled worktree"; this helper must not, or
    // every caller rendering it verbatim would inherit words it never chose.
    expect(getWorktreeBranchLabel(createWorktree({ name: "orphan", branch: "  " }))).toBe("  ");
  });
});

describe("isMainWorktreeOnStandardBranch", () => {
  it("is true only for a main worktree on a checked-out standard branch", () => {
    expect(
      isMainWorktreeOnStandardBranch(createWorktree({ isMainWorktree: true, branch: "develop" }))
    ).toBe(true);
  });

  it.each([
    ["a non-main worktree", { isMainWorktree: false, branch: "main" }],
    ["a non-standard branch", { isMainWorktree: true, branch: "feature/x" }],
    ["a detached main", { isMainWorktree: true, branch: "main", isDetached: true }],
    ["a branchless main", { isMainWorktree: true, branch: undefined }],
  ])("is false for %s", (_label, overrides) => {
    expect(isMainWorktreeOnStandardBranch(createWorktree(overrides))).toBe(false);
  });
});

describe("getWorktreeHeadline — custom title", () => {
  it("replaces only the label, keeping the computed kind and its fields", () => {
    const headline = getWorktreeHeadline(
      createWorktree({ sourcePrNumber: 456, ...withLinkedPr(456, "Update dependencies") }),
      "Release prep"
    );
    expect(headline).toEqual({
      kind: "pr",
      number: 456,
      title: "Update dependencies",
      label: "Release prep",
      customTitle: "Release prep",
      computedLabel: "#456 Update dependencies",
    });
  });

  it("keeps the displaced name of every kind as the computed label", () => {
    const issue = getWorktreeHeadline(
      createWorktree({ issueNumber: 7, issueTitle: "Crash on start" }),
      "Hotfix"
    );
    const main = getWorktreeHeadline(
      createWorktree({ isMainWorktree: true, name: "daintree", branch: "main" }),
      "Integration"
    );
    const branch = getWorktreeHeadline(createWorktree({ branch: "chore/x" }), "Cleanup");

    expect([issue.kind, issue.computedLabel]).toEqual(["issue", "#7 Crash on start"]);
    expect([main.kind, main.computedLabel]).toEqual(["main", "daintree"]);
    expect([branch.kind, branch.computedLabel, branch.label]).toEqual([
      "branch",
      "chore/x",
      "Cleanup",
    ]);
  });

  it("is the computed headline, unchanged, without a title", () => {
    const worktree = createWorktree({ branch: "chore/x" });
    expect(getWorktreeHeadline(worktree, undefined)).toEqual(getWorktreeHeadline(worktree));
    expect(getWorktreeHeadline(worktree, "")).toEqual({ kind: "branch", label: "chore/x" });
  });
});

describe("getWorktreeQualifier", () => {
  it("names the branch a custom title displaced", () => {
    const worktree = createWorktree({ name: "feature/auth", branch: "feature/auth" });
    expect(getWorktreeQualifier(worktree, "Release planning")).toBe("feature/auth");
  });

  it("is empty when the title is the branch itself", () => {
    const worktree = createWorktree({ name: "feature/auth", branch: "feature/auth" });
    expect(getWorktreeQualifier(worktree, "feature/auth")).toBeNull();
  });

  it("gives main its branch beside its folder name, and nothing once the name is the branch", () => {
    const main = createWorktree({ isMainWorktree: true, name: "daintree", branch: "develop" });
    expect(getWorktreeQualifier(main, "daintree")).toBe("develop");
    expect(getWorktreeQualifier(main, "Integration")).toBe("develop");
    expect(getWorktreeQualifier(createWorktree({ name: "x", branch: "x" }), "x")).toBeNull();
  });

  it("keeps main's folder name as the qualifier when the custom title is its branch", () => {
    const main = createWorktree({ isMainWorktree: true, name: "daintree", branch: "develop" });
    expect(getWorktreeQualifier(main, "develop")).toBe("daintree");
  });

  it("falls back to the worktree's own name when there is no branch to show", () => {
    const worktree = createWorktree({ name: "scratch", branch: undefined });
    expect(getWorktreeQualifier(worktree, "Scratch pad")).toBe("scratch");
    expect(getWorktreeQualifier(worktree, "scratch")).toBeNull();
  });

  it("says detached with its commit rather than the branch the snapshot still carries", () => {
    const detached = createWorktree({
      name: "feature/auth",
      branch: "feature/auth",
      isDetached: true,
      head: "0123456789abcdef",
    });
    expect(getWorktreeQualifier(detached, "Release planning")).toBe("detached at 0123456");
    expect(getWorktreeQualifier({ ...detached, head: undefined }, "Release planning")).toBe(
      "detached"
    );
  });

  it("does not repeat a detached label the custom title already is", () => {
    const detached = createWorktree({ isDetached: true, head: "0123456789abcdef" });
    expect(getWorktreeQualifier(detached, "detached at 0123456")).toBeNull();
    expect(getWorktreeQualifier({ ...detached, head: undefined }, "detached")).toBeNull();
  });
});

describe("main named by the view's project (#18533)", () => {
  const main = (overrides: Partial<Worktree> = {}) =>
    createWorktree({ isMainWorktree: true, name: "my-app-v2", branch: "main", ...overrides });

  it("names main on a standard branch by its project", () => {
    expect(getWorktreeHeadline(main(), undefined, "My App 📱")).toEqual({
      kind: "main",
      label: "My App 📱",
    });
  });

  it.each([
    ["detached", { isDetached: true }],
    ["branchless", { branch: undefined }],
  ])("names a %s main by its project, as a name rather than a branch", (_, overrides) => {
    expect(getWorktreeHeadline(main(overrides), undefined, "My App")).toEqual({
      kind: "main",
      label: "My App",
    });
    expect(getWorktreeBranchLabel(main(overrides), "My App")).toBe("My App");
  });

  it("keeps a feature branch, issue or PR headline on main", () => {
    expect(getWorktreeHeadline(main({ branch: "feature/x" }), undefined, "My App").label).toBe(
      "feature/x"
    );
    expect(
      getWorktreeHeadline(main({ issueNumber: 4, issueTitle: "Fix it" }), undefined, "My App").label
    ).toBe("#4 Fix it");
  });

  it("puts the project where a custom title displaced the folder", () => {
    const headline = getWorktreeHeadline(main(), "Release train", "My App");
    expect(headline.label).toBe("Release train");
    expect(headline.computedLabel).toBe("My App");
  });

  it("keeps the folder without a project, and for every other worktree", () => {
    expect(getWorktreeHeadline(main()).label).toBe("my-app-v2");
    expect(getWorktreeHeadline(main({ isDetached: true })).kind).toBe("branch");
    expect(getWorktreeBranchLabel(createWorktree({ branch: undefined }), "My App")).toBe("project");
  });
});
