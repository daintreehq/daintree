import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorktreeCreateProgress } from "../../../shared/types/git.js";
import {
  CREATE_PROGRESS_INTERVAL_MS,
  createCheckoutProgressReader,
} from "../worktreeCreateProgress.js";

describe("createCheckoutProgressReader", () => {
  let reported: WorktreeCreateProgress[];
  let read: (chunk: Buffer | string) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    read = createCheckoutProgressReader((progress) => reported.push(progress));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads git's checkout percentage and ignores its other output", () => {
    read("Preparing worktree (new branch 'topic')\n");
    expect(reported).toEqual([]);
    read(Buffer.from("Updating files:  11% (6987/60000)\r"));
    expect(reported).toEqual([{ stage: "checkout", percent: 11 }]);
  });

  it("waits for a line split across chunks instead of misreading its start", () => {
    read("Updating files:   4% (2400/60000)\rUpdating fi");
    vi.advanceTimersByTime(CREATE_PROGRESS_INTERVAL_MS);
    read("les:  5");
    read("7% (34200/60000)");
    expect(reported.map((p) => p.percent)).toEqual([4]);
    read("\r");
    expect(reported.map((p) => p.percent)).toEqual([4, 57]);
  });

  it("reports only the newest of several lines in one chunk", () => {
    read("Updating files:   1% (1/100)\rUpdating files:   2% (2/100)\rwarning: other output\n");
    expect(reported.map((p) => p.percent)).toEqual([2]);
  });

  it("limits how often it reports, but never holds back the end", () => {
    for (let percent = 0; percent < 100; percent++) {
      read(`Updating files: ${String(percent).padStart(3)}% (${percent}/100)\r`);
    }
    expect(reported.map((p) => p.percent)).toEqual([0]);
    vi.advanceTimersByTime(CREATE_PROGRESS_INTERVAL_MS);
    read("Updating files:  99% (995/1000)\r");
    read("Updating files: 100% (1000/1000)\r");
    read("Updating files: 100% (1000/1000), done.\n");
    expect(reported.map((p) => p.percent)).toEqual([0, 99, 100]);
  });

  it("moves to the filter stage at once, percentage starting over", () => {
    read("Updating files: 100% (10/10), done.\n");
    read("Filtering content:  20% (1/5), 12.00 MiB | 3.10 MiB/s\r");
    expect(reported).toEqual([
      { stage: "checkout", percent: 100 },
      { stage: "filtering", percent: 20 },
    ]);
  });
});
