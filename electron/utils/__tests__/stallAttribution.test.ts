import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const clock = vi.hoisted(() => ({ now: 0 }));

vi.mock("node:perf_hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:perf_hooks")>();
  return { ...actual, performance: { now: () => clock.now } };
});

import {
  attributeCall,
  describeStall,
  hostMessageLabel,
  spanEnd,
  spanStart,
  startStallAttribution,
} from "../stallAttribution.js";

function span(kind: string, name: string, from: number, to: number): void {
  clock.now = from;
  const startedAt = spanStart();
  clock.now = to;
  spanEnd(startedAt, kind, name);
}

describe("stall attribution", () => {
  let stop: (() => void) | null = null;

  beforeEach(() => {
    clock.now = 0;
    stop = startStallAttribution();
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  it("credits only the part of a span inside the stall window", () => {
    // A task that began before the missed deadline still explains the stall
    // from the deadline on, and nothing before it.
    span("ipc", "worktree:list", 800, 2500);

    expect(describeStall(1000, 2500)).toEqual({
      causes: [{ source: "ipc:worktree:list", ms: 1500 }],
      attributedMs: 1500,
      unattributedMs: 0,
    });
  });

  it("says a stall is unattributed when no span overlaps it", () => {
    span("ipc", "app:get-state", 100, 400);

    expect(describeStall(1000, 1300)).toEqual({
      causes: [],
      attributedMs: 0,
      unattributedMs: 300,
    });
  });

  it("reports the uncovered remainder of a partly attributed stall", () => {
    span("pty-host", "data", 1000, 1100);

    expect(describeStall(1000, 1400)).toMatchObject({ attributedMs: 100, unattributedMs: 300 });
  });

  it("counts nested spans once, listing the inner one first on a tie", () => {
    // An IPC handler that writes config: the write ends, and is recorded, first.
    span("config-store", "set", 1000, 1400);
    clock.now = 1400;
    span("ipc", "settings:save", 1000, 1400);

    const result = describeStall(1000, 1400);
    expect(result.attributedMs).toBe(400);
    expect(result.causes.map((cause) => cause.source)).toEqual([
      "config-store:set",
      "ipc:settings:save",
    ]);
  });

  it("merges repeated spans of one source and keeps the three largest sources", () => {
    span("workspace-host", "worktree-update", 1000, 1030);
    span("workspace-host", "worktree-update", 1030, 1060);
    span("workspace-host", "worktree-update", 1060, 1090);
    span("sqlite", "run", 1090, 1150);
    span("gc", "major", 1150, 1190);
    span("terminal", "data-relay", 1190, 1215);

    const result = describeStall(1000, 1215);
    expect(result.causes).toEqual([
      { source: "workspace-host:worktree-update", ms: 90 },
      { source: "sqlite:run", ms: 60 },
      { source: "gc:major", ms: 40 },
    ]);
    // The cause list is capped, the covered time is not.
    expect(result.attributedMs).toBe(215);
  });

  it("drops spans shorter than the floor", () => {
    span("ipc", "terminal:input", 1000, 1019);

    expect(describeStall(1000, 1019).causes).toEqual([]);
  });

  it("records nothing once stopped, and forgets what it had", () => {
    span("ipc", "worktree:list", 1000, 1200);
    stop?.();
    stop = null;
    span("ipc", "app:get-state", 1200, 1400);

    expect(describeStall(1000, 1400).causes).toEqual([]);
  });

  it("times each synchronous call through attributeCall, async ones until they return", async () => {
    const handler = attributeCall("ipc", "project:switch", async (until: number) => {
      clock.now = until;
      await Promise.resolve();
      // Time after the first await is the continuation's, not this call's.
      clock.now = until + 500;
    });

    clock.now = 1000;
    await handler(1300);

    expect(describeStall(1000, 1800).causes).toEqual([{ source: "ipc:project:switch", ms: 300 }]);
  });

  it("hands back the function itself while attribution is off", () => {
    stop?.();
    stop = null;
    const fn = () => 1;

    expect(attributeCall("ipc", "x", fn)).toBe(fn);
  });

  it("labels host messages by protocol type only", () => {
    expect(hostMessageLabel({ type: "worktree-update", worktree: { path: "/secret" } })).toBe(
      "worktree-update"
    );
    expect(hostMessageLabel({ type: 7 })).toBe("unknown");
    expect(hostMessageLabel(null)).toBe("unknown");
    expect(hostMessageLabel({ type: "x".repeat(65) })).toBe("unknown");
  });
});
