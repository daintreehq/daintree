import { describe, expect, it } from "vitest";
import { snapshotCoversPaneHistory } from "../snapshotHistoryCoverage";

const pane = (scrolledOffRows: number, cols = 80) => ({ cols, scrolledOffRows });

describe("snapshotCoversPaneHistory (#18452)", () => {
  it("takes a mirror that never dropped a row as holding all the pane's history", () => {
    // The pane's extra rows are output the host never saw: the corruption.
    expect(snapshotCoversPaneHistory(pane(900), { cols: 80, historyRows: 100 })).toBe(true);
  });

  it("refuses a mirror that dropped rows the pane still has", () => {
    expect(
      snapshotCoversPaneHistory(pane(900), { cols: 80, historyRows: 100, historyEvicted: true })
    ).toBe(false);
  });

  it("accepts a mirror that dropped rows but still reaches as far back as the pane", () => {
    const snapshot = { cols: 80, historyRows: 5000, historyEvicted: true as const };
    expect(snapshotCoversPaneHistory(pane(5000), snapshot)).toBe(true);
    expect(snapshotCoversPaneHistory(pane(5001), snapshot)).toBe(false);
  });

  it("compares rows only at one width", () => {
    const snapshot = { cols: 120, historyRows: 5000, historyEvicted: true as const };
    expect(snapshotCoversPaneHistory(pane(10), snapshot)).toBe(false);
    expect(snapshotCoversPaneHistory(pane(0), snapshot)).toBe(true);
  });

  it("refuses an evicted mirror that didn't say how much it holds", () => {
    expect(snapshotCoversPaneHistory(pane(1), { cols: 80, historyEvicted: true })).toBe(false);
  });
});
