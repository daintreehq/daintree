import { describe, expect, it, vi } from "vitest";
import type {
  HostUnreadProject,
  HostWorktreeEntry,
  HostWorktreeReport,
} from "../../../../shared/types/ipc/hostMetrics.js";
import { WorktreeChangeWatch } from "../worktreeChanges.js";

function entry(branch: string): HostWorktreeEntry {
  return {
    hostId: "local",
    projectId: "p1",
    projectName: "app",
    worktreeId: "/repo/a",
    name: "a",
    branch,
    path: "/repo/a",
    isMainWorktree: false,
    modifiedCount: null,
    lastActivityAt: null,
    observed: null,
  };
}

function report(
  entries: HostWorktreeEntry[],
  unread: HostUnreadProject[] = []
): HostWorktreeReport {
  return { entries, unread };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("WorktreeChangeWatch", () => {
  it("reads once more after a read that a poke arrived during", async () => {
    vi.useFakeTimers();
    const first = deferred<HostWorktreeReport>();
    const list = vi
      .fn<() => Promise<HostWorktreeReport>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(report([entry("b")]));
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({ list, active: () => true, changed, delayMs: 10 });

    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(1);
    watch.poke();
    first.resolve(report([entry("a")]));
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(2);
    watch.dispose();
    vi.useRealTimers();
  });

  it("says nothing when only what the sidebar doesn't show moved", async () => {
    vi.useFakeTimers();
    let current = [entry("a")];
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({
      list: async () => report(current),
      active: () => true,
      changed,
      delayMs: 10,
    });
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    current = [{ ...entry("a"), modifiedCount: 4, lastActivityAt: 99 }];
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(1);
    current = [{ ...entry("a"), observed: { band: "blocked", agentState: "waiting" } }];
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(2);
    // A second agent behind the same top band is something the sidebar counts.
    current = [
      {
        ...current[0]!,
        runs: [
          { terminalId: "t1", band: "blocked", agentState: "waiting" },
          { terminalId: "t2", band: "running", agentState: "working" },
        ],
      },
    ];
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(3);
    // The top agent stays blocked while another starts asking: still news.
    current = [
      {
        ...current[0]!,
        runs: [
          { terminalId: "t1", band: "blocked", agentState: "waiting" },
          { terminalId: "t2", band: "needs-you", agentState: "waiting" },
        ],
      },
    ];
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(4);
    watch.dispose();
    vi.useRealTimers();
  });

  it("reads nothing while nobody listens, and tells the next listener even an unchanged list", async () => {
    vi.useFakeTimers();
    let listening = true;
    const list = vi.fn(async () => report([entry("a")]));
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({ list, active: () => listening, changed, delayMs: 10 });

    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(1);

    listening = false;
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(1);

    // Whoever attached meanwhile never heard the list: the same one is news to them.
    listening = true;
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(2);
    watch.dispose();
    vi.useRealTimers();
  });

  it("tells nobody once disposed, even of a read already running", async () => {
    vi.useFakeTimers();
    const read = deferred<HostWorktreeReport>();
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({
      list: () => read.promise,
      active: () => true,
      changed,
      delayMs: 10,
    });
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    watch.dispose();
    read.resolve(report([entry("a")]));
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("hears a project's read failing, its agents moving while it fails, and it recovering", async () => {
    vi.useFakeTimers();
    let current = report([]);
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({
      list: async () => current,
      active: () => true,
      changed,
      delayMs: 10,
    });
    const step = async (next: HostWorktreeReport) => {
      current = next;
      watch.poke();
      await vi.advanceTimersByTimeAsync(10);
    };
    const unread = (observed: HostUnreadProject["observed"]): HostUnreadProject => ({
      projectId: "p1",
      projectName: "app",
      observed,
    });
    await step(report([]));
    expect(changed).toHaveBeenCalledTimes(1);
    await step(report([], [unread([{ band: "running", count: 8 }])]));
    expect(changed).toHaveBeenCalledTimes(2);
    await step(
      report(
        [],
        [
          unread([
            { band: "needs-you", count: 1 },
            { band: "running", count: 7 },
          ]),
        ]
      )
    );
    expect(changed).toHaveBeenCalledTimes(3);
    // One more agent in a band it already had.
    await step(
      report(
        [],
        [
          unread([
            { band: "needs-you", count: 1 },
            { band: "running", count: 8 },
          ]),
        ]
      )
    );
    expect(changed).toHaveBeenCalledTimes(4);
    await step(report([]));
    expect(changed).toHaveBeenCalledTimes(5);
    // A failed read with nothing observed still differs from an empty list.
    await step(report([], [unread([])]));
    expect(changed).toHaveBeenCalledTimes(6);
    await step(report([], [unread([])]));
    expect(changed).toHaveBeenCalledTimes(6);
    // A host that said nothing of why meant a failure, so saying so changes nothing.
    await step(report([], [{ ...unread([]), reason: "failed" }]));
    expect(changed).toHaveBeenCalledTimes(6);
    // The same agents, with the workspace set aside rather than broken, is news.
    await step(report([], [{ ...unread([]), reason: "not-loaded" }]));
    expect(changed).toHaveBeenCalledTimes(7);
    watch.dispose();
    vi.useRealTimers();
  });

  it("tells of a failure only a direct read saw, so its recovery is heard too", async () => {
    vi.useFakeTimers();
    const healthy = report([entry("a")]);
    const failing = report([], [{ projectId: "p1", projectName: "app", observed: [] }]);
    const list = vi.fn(async () => healthy);
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({ list, active: () => true, changed, delayMs: 10 });
    // Nothing heard yet: the watch's own first read is news anyway.
    watch.heard(failing);
    await vi.advanceTimersByTimeAsync(10);
    expect(list).not.toHaveBeenCalled();
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(1);

    // A direct read of what the watch already heard asks nothing more.
    watch.heard(healthy);
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(1);
    // A Shell read the list mid-failure; the workspace recovered before the watch read it.
    watch.heard(failing);
    watch.heard(failing);
    expect(changed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledTimes(2);
    watch.dispose();
    vi.useRealTimers();
  });

  it("lets only its own reads set what it last heard, even with one still running", async () => {
    vi.useFakeTimers();
    const stale = deferred<HostWorktreeReport>();
    const fresh = report([entry("b")]);
    const list = vi
      .fn<() => Promise<HostWorktreeReport>>()
      .mockResolvedValueOnce(report([entry("a")]))
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(fresh);
    const changed = vi.fn();
    const watch = new WorktreeChangeWatch({ list, active: () => true, changed, delayMs: 10 });
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(1);
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    // A direct read lands the fresh list while the watch's read of the old one is out.
    watch.heard(fresh);
    stale.resolve(report([entry("a")]));
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(list).toHaveBeenCalledTimes(3);
    const told = changed.mock.calls.length;
    // Settled on the fresh list: reading it again, directly or not, tells nobody.
    watch.heard(fresh);
    watch.poke();
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledTimes(told);
    watch.dispose();
    vi.useRealTimers();
  });
});
