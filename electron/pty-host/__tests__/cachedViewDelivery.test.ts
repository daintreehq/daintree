import { describe, expect, it } from "vitest";
import { isProjectShownNowhere, readSkipPlainCachedViewCopies } from "../cachedViewDelivery.js";

describe("cachedViewDelivery (#18365)", () => {
  it("skips plain copies unless the rollback is set to exactly 1", () => {
    expect(readSkipPlainCachedViewCopies({})).toBe(true);
    expect(readSkipPlainCachedViewCopies({ DAINTREE_CACHED_VIEW_PLAIN_DELIVERY: "0" })).toBe(true);
    expect(readSkipPlainCachedViewCopies({ DAINTREE_CACHED_VIEW_PLAIN_DELIVERY: "1" })).toBe(false);
  });

  it("calls a project unshown only once some window shows a project, and none shows it", () => {
    expect(isProjectShownNowhere("p1", new Map())).toBe(false);
    expect(isProjectShownNowhere("p1", new Map([[1, "p2"]]))).toBe(true);
    expect(isProjectShownNowhere("p1", new Map([[1, null]]))).toBe(true);
    expect(
      isProjectShownNowhere(
        "p1",
        new Map([
          [1, "p2"],
          [2, "p1"],
        ])
      )
    ).toBe(false);
  });
});
