import { describe, expect, it } from "vitest";
import { grantSegments, intersectRanges, OutstandingGrants, readAnswered } from "../replyGrants";

describe("reply grant ranges (#18367)", () => {
  it("reads only well-formed grant pairs", () => {
    expect(readAnswered([0, 4, 6, 9])).toEqual([0, 4, 6, 9]);
    expect(readAnswered([])).toEqual([]);
    expect(readAnswered(undefined)).toBeUndefined();
    expect(readAnswered([0, 4, 6])).toBeUndefined();
    expect(readAnswered([0, "4"])).toBeUndefined();
    expect(readAnswered([0, 1.5])).toBeUndefined();
    expect(readAnswered(new Array(8194).fill(0))).toBeUndefined();
  });

  it("cuts a batch at the edges of its grants", () => {
    expect(grantSegments(100, 110, [102, 106])).toEqual([
      { start: 100, end: 102, granted: false },
      { start: 102, end: 106, granted: true },
      { start: 106, end: 110, granted: false },
    ]);
    expect(grantSegments(100, 110, [100, 110])).toEqual([{ start: 100, end: 110, granted: true }]);
    expect(grantSegments(100, 110, [])).toEqual([{ start: 100, end: 110, granted: false }]);
    // Grants wholly outside the batch cut nothing.
    expect(grantSegments(100, 110, [80, 90, 104, 106, 120, 130])).toEqual([
      { start: 100, end: 104, granted: false },
      { start: 104, end: 106, granted: true },
      { start: 106, end: 110, granted: false },
    ]);
    // A grant reaching past the batch is clipped to it.
    expect(grantSegments(100, 110, [90, 104, 108, 120])).toEqual([
      { start: 100, end: 104, granted: true },
      { start: 104, end: 108, granted: false },
      { start: 108, end: 110, granted: true },
    ]);
  });

  it("intersects ranges, merging what touches", () => {
    expect(intersectRanges([0, 10, 20, 30], [5, 25])).toEqual([5, 10, 20, 25]);
    expect(intersectRanges([0, 10, 10, 20], [0, 20])).toEqual([0, 20]);
    expect(intersectRanges([0, 10], [10, 20])).toEqual([]);
    // Every window counts, not only the first.
    expect(intersectRanges([0, 30], [0, 5, 10, 15, 25, 40])).toEqual([0, 5, 10, 15, 25, 30]);
  });

  it("takes outstanding grants by range, leaving the rest", () => {
    const grants = new OutstandingGrants();
    grants.add("t", 0, 10);
    grants.add("t", 10, 20);
    grants.add("t", 30, 40);

    expect(grants.take("t", 5, 35)).toEqual([5, 20, 30, 35]);
    expect(grants.take("t", 5, 35)).toEqual([]);
    expect(grants.take("t", 40, 30)).toEqual([]);
    expect(grants.takeAll("t")).toEqual([0, 5, 35, 40]);
    expect(grants.takeAll("t")).toEqual([]);
  });

  it("keeps grants that arrive out of order in stream order", () => {
    const grants = new OutstandingGrants();
    grants.add("t", 20, 30);
    grants.add("t", 0, 10);
    grants.add("t", 10, 20);
    expect(grants.takeAll("t")).toEqual([0, 30]);

    // A late grant fills in place, and the holes around it stay holes.
    grants.add("t", 40, 50);
    grants.add("t", 0, 10);
    grants.add("t", 20, 30);
    expect(grants.takeAll("t")).toEqual([0, 10, 20, 30, 40, 50]);
  });

  it("keeps each terminal's grants apart", () => {
    const grants = new OutstandingGrants();
    grants.add("a", 0, 10);
    grants.add("b", 0, 10);
    grants.add("c", 0, 10);
    grants.delete("b");

    expect(grants.take("b", 0, 10)).toEqual([]);
    expect(grants.take("a", 0, 10)).toEqual([0, 10]);
    expect(grants.take("c", 0, 10)).toEqual([0, 10]);
  });
});
