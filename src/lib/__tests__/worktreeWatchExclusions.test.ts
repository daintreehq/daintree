import { describe, expect, it } from "vitest";
import {
  isListingWatchExcluded,
  isWatchExcluded,
  sameWatchExclusions,
} from "../worktreeWatchExclusions";

const exclusions = { dirs: [".tmp", "packages/app/node_modules"] };

describe("isWatchExcluded", () => {
  it.each([
    [".tmp", true],
    [".tmp/run.log", true],
    ["packages/app/node_modules/pkg/index.js", true],
    [".tmp2/run.log", false],
    ["packages/app/src/index.ts", false],
    ["packages/app", false],
    ["", false],
  ])("%s → %s", (path, expected) => {
    expect(isWatchExcluded(path, exclusions)).toBe(expected);
  });

  it("excludes nothing without exclusions", () => {
    expect(isWatchExcluded(".tmp/run.log", undefined)).toBe(false);
  });
});

describe("isListingWatchExcluded", () => {
  it.each([
    // Inside an exclusion.
    [".tmp", true],
    [".tmp/a", true],
    // Holds one directly: the excluded directory's own row changes unheard.
    ["", true],
    ["packages/app", true],
    // Above, but not directly.
    ["packages", false],
    ["src", false],
  ])("%s → %s", (dir, expected) => {
    expect(isListingWatchExcluded(dir, exclusions)).toBe(expected);
  });

  it("treats no root-level exclusion as a heard root", () => {
    expect(isListingWatchExcluded("", { dirs: ["packages/app/node_modules"] })).toBe(false);
  });
});

describe("sameWatchExclusions", () => {
  it("compares by content", () => {
    expect(sameWatchExclusions({ dirs: ["a", "b"] }, { dirs: ["a", "b"] })).toBe(true);
    expect(sameWatchExclusions({ dirs: ["a", "b"] }, { dirs: ["b", "a"] })).toBe(false);
    expect(sameWatchExclusions({ dirs: ["a"] }, undefined)).toBe(false);
    expect(sameWatchExclusions({ dirs: ["a"] }, { dirs: ["a", "b"] })).toBe(false);
    expect(sameWatchExclusions({ dirs: ["a", "b"] }, { dirs: ["a"] })).toBe(false);
    expect(sameWatchExclusions(undefined, undefined)).toBe(true);
  });
});
