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
    span("ipc", "worktree:list", 800, 2600);

    expect(describeStall(1000, 2500)).toEqual({
      causes: [{ source: "ipc:worktree:list", ms: 1500 }],
      attributedMs: 1500,
      unattributedMs: 0,
    });
  });

  it("says a stall is unattributed when no span overlaps it", () => {
    span("ipc", "app:get-state", 100, 400);
    // Ends exactly as the window opens: touching is not overlapping.
    span("ipc", "worktree:list", 900, 1000);

    expect(describeStall(1000, 1300)).toEqual({
      causes: [],
      attributedMs: 0,
      unattributedMs: 300,
    });
  });

  it("reports the uncovered remainder of a partly attributed stall", () => {
    span("pty-host", "data", 1000, 1100);

    expect(describeStall(1000, 1400)).toEqual({
      causes: [{ source: "pty-host:data", ms: 100 }],
      attributedMs: 100,
      unattributedMs: 300,
    });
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

  it("covers a nested span inside a shorter window only once", () => {
    span("config-store", "set", 1100, 1200);
    span("ipc", "settings:save", 1000, 1400);

    expect(describeStall(1000, 1500)).toMatchObject({ attributedMs: 400, unattributedMs: 100 });
  });

  it("does not inflate a source whose call re-entered itself", () => {
    // A config change listener that writes config again inside the first write.
    span("config-store", "set", 1050, 1130);
    span("config-store", "set", 1000, 1150);
    span("sqlite", "run", 1150, 1260);

    expect(describeStall(1000, 1260).causes).toEqual([
      { source: "config-store:set", ms: 150 },
      { source: "sqlite:run", ms: 110 },
    ]);
  });

  it("merges repeated spans of one source and keeps the three largest sources", () => {
    span("terminal", "data-relay", 1000, 1025);
    span("gc", "major", 1025, 1065);
    span("sqlite", "run", 1065, 1125);
    span("workspace-host", "worktree-update", 1125, 1155);
    span("workspace-host", "worktree-update", 1155, 1185);
    span("workspace-host", "worktree-update", 1185, 1215);

    const result = describeStall(1000, 1215);
    expect(result.causes).toEqual([
      { source: "workspace-host:worktree-update", ms: 90 },
      { source: "sqlite:run", ms: 60 },
      { source: "gc:major", ms: 40 },
    ]);
    // The cause list is capped, the covered time is not.
    expect(result.attributedMs).toBe(215);
  });

  it("drops spans shorter than the floor and keeps one at it", () => {
    span("ipc", "terminal:input", 1000, 1019);
    span("ipc", "terminal:resize", 1019, 1039);

    expect(describeStall(1000, 1039).causes).toEqual([{ source: "ipc:terminal:resize", ms: 20 }]);
  });

  it("records nothing once stopped, and forgets what it had", () => {
    span("ipc", "worktree:list", 1000, 1200);
    clock.now = 1200;
    const openedBeforeStop = spanStart();
    stop?.();
    stop = null;
    clock.now = 1400;
    spanEnd(openedBeforeStop, "ipc", "app:get-state");

    expect(describeStall(1000, 1400).causes).toEqual([]);
  });

  it("drops a span opened in an earlier session, and ignores a stale stop handle", () => {
    clock.now = 1000;
    const openedEarlier = spanStart();
    const staleStop = stop!;
    clock.now = 1050;
    stop = startStallAttribution();
    staleStop();
    clock.now = 1300;
    spanEnd(openedEarlier, "ipc", "worktree:list");
    span("ipc", "app:get-state", 1300, 1400);

    expect(describeStall(1000, 1400).causes).toEqual([{ source: "ipc:app:get-state", ms: 100 }]);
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
    clock.now = 2000;
    await handler(2100);

    expect(describeStall(1000, 1800).causes).toEqual([{ source: "ipc:project:switch", ms: 300 }]);
    expect(describeStall(1800, 2700).causes).toEqual([{ source: "ipc:project:switch", ms: 100 }]);
  });

  it("hands back the function itself only while attribution is off", () => {
    const fn = () => 1;
    expect(attributeCall("ipc", "x", fn)).not.toBe(fn);

    stop?.();
    stop = null;
    expect(attributeCall("ipc", "x", fn)).toBe(fn);
  });

  it("labels host messages by protocol type only", () => {
    expect(hostMessageLabel({ type: "worktree-update", worktree: { path: "/secret" } })).toBe(
      "worktree-update"
    );
    expect(hostMessageLabel({ type: "worktree-tick" })).toBe("worktree-tick");
    expect(hostMessageLabel({ type: 7 })).toBe("unknown");
    expect(hostMessageLabel(null)).toBe("unknown");
    expect(hostMessageLabel({ type: "a".repeat(48) })).toBe("a".repeat(48));
    expect(hostMessageLabel({ type: "a".repeat(49) })).toBe("unknown");
    // Text that is not a protocol literal never becomes a label.
    expect(hostMessageLabel({ type: "fix the login bug" })).toBe("unknown");
    expect(hostMessageLabel({ type: "/Users/me/project" })).toBe("unknown");
    expect(hostMessageLabel({ type: "Data" })).toBe("unknown");
  });
});
