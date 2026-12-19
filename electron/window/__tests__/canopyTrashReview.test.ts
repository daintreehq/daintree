import { afterEach, describe, expect, it } from "vitest";
import {
  CANOPY_TRASH_REVIEW_TTL_MS,
  _resetCanopyTrashReviewForTesting,
  dropCanopyTrashReview,
  holdCanopyTrashReview,
  takeCanopyTrashReview,
} from "../canopyTrashReview.js";

const run = (runId: string, spawnedAt = 1) => ({ workspaceId: "p1", runId, spawnedAt });

afterEach(() => {
  _resetCanopyTrashReviewForTesting();
});

describe("the Canopy window's Trash review hand-off (#18494)", () => {
  it("hands the held review over once, each run named once", () => {
    holdCanopyTrashReview([run("a"), run("a"), run("a", 2)], 1_000);
    const taken = takeCanopyTrashReview(1_001);
    expect(taken?.runs).toEqual([run("a"), run("a", 2)]);
    expect(takeCanopyTrashReview(1_002)).toBeNull();
  });

  it("keeps only the newest set the window hasn't taken", () => {
    const first = holdCanopyTrashReview([run("a")], 1_000);
    const second = holdCanopyTrashReview([run("b")], 1_000);
    expect(second.id).toBeGreaterThan(first.id);
    expect(takeCanopyTrashReview(1_000)).toEqual(second);
  });

  it("lets go of one no window took in time, or whose window closed", () => {
    holdCanopyTrashReview([run("a")], 1_000);
    expect(takeCanopyTrashReview(1_000 + CANOPY_TRASH_REVIEW_TTL_MS + 1)).toBeNull();
    holdCanopyTrashReview([run("a")], 1_000);
    dropCanopyTrashReview();
    expect(takeCanopyTrashReview(1_000)).toBeNull();
  });
});
