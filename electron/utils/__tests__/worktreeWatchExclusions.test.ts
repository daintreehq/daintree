import { beforeEach, describe, expect, it, vi } from "vitest";
import { listDirectoriesHoldingTrackedPaths, listIgnoredDirectories } from "../gitCheckIgnore.js";
import { resolveParcelWatcherExclusions } from "../parcelWatcherBackend.js";
import {
  getHotDirectories,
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
}));

const signal = new AbortController().signal;

beforeEach(() => {
  vi.clearAllMocks();
  resetHotDirectoriesForTests();
  vi.mocked(listIgnoredDirectories).mockResolvedValue([]);
  vi.mocked(listDirectoriesHoldingTrackedPaths).mockResolvedValue(new Set());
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
    vi.mocked(listIgnoredDirectories).mockResolvedValue([".tmp"]);
    vi.mocked(listDirectoriesHoldingTrackedPaths).mockRejectedValue(new Error("timed out"));

    const plan = await resolveWorktreeIgnorePlan("/repo", "/repo", signal);

    expect(plan.excludedDirs).toEqual([".git"]);
  });

  it("skips the cross-check when git ignores no directory", async () => {
    await resolveWorktreeIgnorePlan("/repo", "/repo", signal);
    expect(listDirectoriesHoldingTrackedPaths).not.toHaveBeenCalled();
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
