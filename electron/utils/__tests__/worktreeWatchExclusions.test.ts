import { beforeEach, describe, expect, it, vi } from "vitest";
import { listDirectoriesHoldingTrackedPaths, listIgnoredDirectories } from "../gitCheckIgnore.js";
import { parcelExclusionSlots, resolveParcelWatcherExclusions } from "../parcelWatcherBackend.js";
import {
  getHotDirectories,
  hasFreeHotSlot,
  ignorePlanExpandsCoverage,
  promoteHotDirectory,
  rankExclusionCandidates,
  resetHotDirectoriesForTests,
  resolveWorktreeIgnorePlan,
  toWatchExclusions,
} from "../worktreeWatchExclusions.js";

vi.mock("../gitCheckIgnore.js", () => ({
  listIgnoredDirectories: vi.fn(),
  listDirectoriesHoldingTrackedPaths: vi.fn(),
}));

vi.mock("../parcelWatcherBackend.js", () => ({
  resolveParcelWatcherExclusions: vi.fn(),
  parcelExclusionSlots: vi.fn(),
}));

const signal = new AbortController().signal;

beforeEach(() => {
  vi.clearAllMocks();
  resetHotDirectoriesForTests();
  vi.mocked(listIgnoredDirectories).mockResolvedValue([]);
  vi.mocked(listDirectoriesHoldingTrackedPaths).mockResolvedValue(new Set());
  vi.mocked(parcelExclusionSlots).mockReturnValue(3);
  vi.mocked(resolveParcelWatcherExclusions).mockImplementation(async (_root, candidates) =>
    candidates.slice(0, 3)
  );
});

describe("rankExclusionCandidates", () => {
  it("puts shallow directories first, then the hardest-churning names, then by name", () => {
    expect(
      rankExclusionCandidates([
        "packages/app/node_modules",
        "zeta",
        ".tmp",
        "dist",
        "node_modules",
        ".git",
        "packages/app/dist",
        "alpha",
      ])
    ).toEqual([
      "node_modules",
      ".git",
      "dist",
      ".tmp",
      "alpha",
      "zeta",
      "packages/app/node_modules",
      "packages/app/dist",
    ]);
  });

  it("ranks directories found busy ahead of everything, most recent first", () => {
    expect(
      rankExclusionCandidates(["node_modules", ".git", "a/b/.tmp", "c/out"], ["c/out", "a/b/.tmp"])
    ).toEqual(["c/out", "a/b/.tmp", "node_modules", ".git"]);
  });

  it("ignores a busy directory that is no longer a candidate", () => {
    expect(rankExclusionCandidates(["dist"], ["gone"])).toEqual(["dist"]);
  });
});

describe("promoteHotDirectory", () => {
  it("keeps the newest first, without duplicates, per worktree", () => {
    promoteHotDirectory("/a", "x");
    promoteHotDirectory("/a", "y");
    promoteHotDirectory("/a", "x");
    promoteHotDirectory("/b", "z");

    expect(getHotDirectories("/a")).toEqual(["x", "y"]);
    expect(getHotDirectories("/b")).toEqual(["z"]);
  });

  it("remembers at most as many as FSEvents has slots", () => {
    for (let index = 0; index < 12; index++) promoteHotDirectory("/a", `d${index}`);
    expect(getHotDirectories("/a")).toHaveLength(8);
    expect(getHotDirectories("/a")[0]).toBe("d11");
  });
});

describe("resolveWorktreeIgnorePlan", () => {
  it("excludes the top-ranked ignored directories and leaves the rest promotable", async () => {
    vi.mocked(listIgnoredDirectories).mockResolvedValue(["b", "a", "node_modules", "c"]);

    const plan = await resolveWorktreeIgnorePlan("/repo", "/private/repo", signal);

    expect(resolveParcelWatcherExclusions).toHaveBeenCalledWith("/private/repo", [
      "node_modules",
      ".git",
      "a",
      "b",
      "c",
    ]);
    expect(plan.excludedDirs).toEqual(["node_modules", ".git", "a"]);
    expect(plan.promotableDirs).toEqual(["b", "c"]);
  });

  it("never offers a directory that holds a tracked path", async () => {
    vi.mocked(listIgnoredDirectories).mockResolvedValue([".tmp", "Build"]);
    vi.mocked(listDirectoriesHoldingTrackedPaths).mockResolvedValue(new Set(["Build"]));

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    expect(plan.excludedDirs).toEqual([".git", ".tmp"]);
    expect(plan.promotableDirs).toEqual([]);
  });

  it("offers nothing git found when the tracked cross-check fails", async () => {
    vi.mocked(listIgnoredDirectories).mockResolvedValue([".tmp", "a", "b", "c"]);
    vi.mocked(listDirectoriesHoldingTrackedPaths).mockRejectedValue(new Error("timed out"));

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    expect(plan).toEqual({ excludedDirs: [".git"], promotableDirs: [] });
  });

  it("checks and offers only the best-ranked 128", async () => {
    const many = Array.from({ length: 200 }, (_, index) => `d${String(index).padStart(3, "0")}`);
    vi.mocked(listIgnoredDirectories).mockResolvedValue(many);

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    const checked = vi.mocked(listDirectoriesHoldingTrackedPaths).mock.calls[0][1];
    expect(checked).toEqual(many.slice(0, 128));
    // The rest stay delivered, and can earn a slot by churn.
    expect(plan.promotableDirs).toContain("d199");
  });

  it("leaves non-ASCII names delivered rather than trust a case-folded veto", async () => {
    vi.mocked(listIgnoredDirectories).mockResolvedValue(["øut", "café", ".tmp"]);

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    expect(listDirectoriesHoldingTrackedPaths).toHaveBeenCalledWith(
      "/repo",
      [".tmp"],
      expect.anything()
    );
    expect(plan.excludedDirs).toEqual([".git", ".tmp"]);
  });

  it("discovers nothing where the backend applies no exclusions", async () => {
    vi.mocked(parcelExclusionSlots).mockReturnValue(0);
    vi.mocked(listIgnoredDirectories).mockResolvedValue([".tmp"]);

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    expect(listIgnoredDirectories).not.toHaveBeenCalled();
    expect(plan).toEqual({ excludedDirs: [], promotableDirs: [] });
  });

  it("skips the cross-check when git ignores no directory", async () => {
    await resolveWorktreeIgnorePlan("/repo", "/repo", signal);
    expect(listDirectoriesHoldingTrackedPaths).not.toHaveBeenCalled();
  });
});

describe("hasFreeHotSlot", () => {
  it("never lets a busy directory displace another busy one", () => {
    promoteHotDirectory("/repo", "a");
    promoteHotDirectory("/repo", "b");
    promoteHotDirectory("/repo", "c");
    const full = { excludedDirs: ["c", "b", "a"], promotableDirs: ["d"] };
    expect(hasFreeHotSlot("/repo", full)).toBe(false);

    // A slot held by a cold-ranked directory is fair game.
    const mixed = { excludedDirs: ["c", "b", "node_modules"], promotableDirs: ["a", "d"] };
    expect(hasFreeHotSlot("/repo", mixed)).toBe(true);
  });

  it("stops at what history can remember, even with slots to spare", () => {
    vi.mocked(parcelExclusionSlots).mockReturnValue(64);
    const hot = Array.from({ length: 8 }, (_, index) => `hot${index}`);
    for (const dir of hot) promoteHotDirectory("/repo", dir);
    expect(
      hasFreeHotSlot("/repo", { excludedDirs: [...hot, "node_modules"], promotableDirs: ["x"] })
    ).toBe(false);
  });
});

describe("ignorePlanExpandsCoverage", () => {
  it("reports a directory that stops being excluded", () => {
    expect(
      ignorePlanExpandsCoverage(
        { excludedDirs: [".tmp", "dist"], promotableDirs: [] },
        { excludedDirs: ["dist", "artifacts"], promotableDirs: [] }
      )
    ).toBe(true);
  });

  it("reports an uncovered directory even when the list grows", () => {
    expect(
      ignorePlanExpandsCoverage(
        { excludedDirs: [".tmp"], promotableDirs: [] },
        { excludedDirs: ["a", "b", "c"], promotableDirs: [] }
      )
    ).toBe(true);
  });

  it("does not report one that is still covered by a parent, or a pure addition", () => {
    expect(
      ignorePlanExpandsCoverage(
        { excludedDirs: ["out/a"], promotableDirs: [] },
        { excludedDirs: ["out", "artifacts"], promotableDirs: [] }
      )
    ).toBe(false);
  });
});

describe("toWatchExclusions", () => {
  it("publishes the excluded directories but not .git", () => {
    expect(
      toWatchExclusions({ excludedDirs: ["node_modules", ".git", ".tmp"], promotableDirs: ["x"] })
    ).toEqual({
      dirs: ["node_modules", ".tmp"],
    });
  });
});
