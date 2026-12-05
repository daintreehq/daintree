import { describe, expect, it } from "vitest";
import { tickMayTouchFile, type FileChangeSignal } from "../useFileChangeCount";

const scopedTo = (dirs: string[], pollTick?: number): FileChangeSignal => ({
  tick: 200,
  gitTick: undefined,
  changedDirs: { at: 200, previousAt: 100, dirs, run: "r" },
  pollTick,
});

describe("tickMayTouchFile", () => {
  it("scopes a chained burst to the directories it names", () => {
    expect(tickMayTouchFile(scopedTo(["src"]), 100, undefined, "docs/a.md")).toBe(false);
    expect(tickMayTouchFile(scopedTo(["docs"]), 100, undefined, "docs/a.md")).toBe(true);
  });

  it("re-reads when a poll moved, whatever the burst names (#18350)", () => {
    expect(tickMayTouchFile(scopedTo(["src"], 150), 100, undefined, ".tmp/a.log", 140)).toBe(true);
    // Any move counts, even one a clock correction sent backwards.
    expect(tickMayTouchFile(scopedTo(["src"], 130), 100, undefined, ".tmp/a.log", 140)).toBe(true);
    expect(tickMayTouchFile(scopedTo(["src"], 150), 100, undefined, ".tmp/a.log", 150)).toBe(false);
  });
});
