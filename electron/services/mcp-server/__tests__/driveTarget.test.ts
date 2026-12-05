import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _resetMcpDriveTargetResolverForTesting,
  describeMcpDriver,
  notifyMcpDriveTargetChange,
  onMcpDriveTargetChange,
  setMcpDriveTargetResolver,
} from "../driveTarget.js";

describe("drive target changes", () => {
  const disposers: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    _resetMcpDriveTargetResolverForTesting();
    vi.restoreAllMocks();
  });

  it("reports routing turning on and off, and nothing from a stale disposer", () => {
    const listener = vi.fn();
    disposers.push(onMcpDriveTargetChange(listener));

    const first = setMcpDriveTargetResolver(() => ({ state: "vacant" }));
    expect(listener).toHaveBeenCalledTimes(1);

    // Replaced before the first was taken down: removing it changes nothing.
    const second = setMcpDriveTargetResolver(() => ({ state: "vacant" }));
    first();
    expect(listener).toHaveBeenCalledTimes(2);

    second();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("reaches every listener when one throws, and none once disposed", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const throwing = vi.fn(() => {
      throw new Error("boom");
    });
    const listener = vi.fn();
    const offThrowing = onMcpDriveTargetChange(throwing);
    const offListener = onMcpDriveTargetChange(listener);

    notifyMcpDriveTargetChange();
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    offThrowing();
    offListener();
    notifyMcpDriveTargetChange();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("describeMcpDriver (#18355)", () => {
  afterEach(() => _resetMcpDriveTargetResolverForTesting());

  const endpoint = (kind: "local-view" | "remote-view", linkSessionId?: string, closed = false) =>
    ({ kind, linkSessionId, isClosed: () => closed }) as never;

  it("tells the asking Shell's own control from a window on the host and another Shell", () => {
    let target: Parameters<typeof setMcpDriveTargetResolver>[0] = () => ({
      state: "live",
      endpoint: endpoint("remote-view", "link-holder"),
      holderName: "greg-mbp",
    });
    setMcpDriveTargetResolver((projectId) => target!(projectId));
    expect(describeMcpDriver("p", "link-holder")).toBe("this-shell");
    expect(describeMcpDriver("p", "link-asker")).toBe("other-shell");

    target = () => ({ state: "live", endpoint: endpoint("local-view"), holderName: "studio-03" });
    expect(describeMcpDriver("p", "link-holder")).toBe("host");

    target = () => ({ state: "vacant" });
    expect(describeMcpDriver("p", "link-a")).toBe("vacant");

    // A holder whose view just went, inside the lease's grace.
    target = () => ({ state: "live", endpoint: endpoint("remote-view", "link-a", true) });
    expect(describeMcpDriver("p", "link-a")).toBe("away");
  });

  it("says nothing without Host-mode routing or when the lease can't be read", () => {
    expect(describeMcpDriver("p", "link-a")).toBeUndefined();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setMcpDriveTargetResolver(() => {
      throw new Error("boom");
    });
    expect(describeMcpDriver("p", "link-a")).toBeUndefined();
  });

  it("reads without telling the lease a change is coming", () => {
    const asked: unknown[] = [];
    setMcpDriveTargetResolver((projectId, change) => {
      asked.push([projectId, change]);
      return { state: "vacant" };
    });
    describeMcpDriver("p", "link-a");
    expect(asked).toEqual([["p", undefined]]);
  });
});
