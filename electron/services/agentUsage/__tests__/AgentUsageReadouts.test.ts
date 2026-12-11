import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ webContents: { fromId: vi.fn() } }));

import type {
  AgentUsageReading,
  AgentUsageSidebarClears,
  AgentUsageSnapshot,
} from "../../../../shared/types/ipc/agentUsage.js";
import { AgentUsageReadouts, type RemoteAgentUsage } from "../AgentUsageReadouts.js";
import type { AgentUsageWatch } from "../AgentUsageWatch.js";

function reading(usedPercent: number): AgentUsageReading {
  return {
    agentId: "codex",
    accountNames: [],
    isDefault: true,
    windowDurationMins: 300,
    usedPercent,
    resetsAt: null,
    observedAt: 1,
  };
}

function fakeWatch() {
  let latest: AgentUsageReading[] = [];
  const listeners = new Set<(readings: AgentUsageReading[]) => void>();
  const release = vi.fn();
  const watch = {
    acquire: vi.fn(() => release),
    latest: () => latest,
    onChange: (listener: (readings: AgentUsageReading[]) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    watch: watch as unknown as AgentUsageWatch,
    acquire: watch.acquire,
    release,
    listenerCount: () => listeners.size,
    set(next: AgentUsageReading[]) {
      latest = next;
      for (const listener of listeners) listener(next);
    },
  };
}

function fakeRemote() {
  let hosts: RemoteAgentUsage[] = [];
  let listener: (() => void) | null = null;
  return {
    source: {
      list: () => hosts,
      watch: (next: () => void) => {
        listener = next;
        return () => (listener = null);
      },
    },
    watching: () => listener !== null,
    set(next: RemoteAgentUsage[]) {
      hosts = next;
      listener?.();
    },
  };
}

describe("AgentUsageReadouts", () => {
  it("watches this machine only while some view follows, however many do", () => {
    const w = fakeWatch();
    const publish = vi.fn();
    const readouts = new AgentUsageReadouts({ watch: () => w.watch, publish });
    readouts.follow(1);
    readouts.follow(2);
    readouts.follow(2);
    expect(w.acquire).toHaveBeenCalledTimes(1);
    w.set([reading(40)]);
    // Sent to the views following, by id: never a broadcast a host would forward.
    expect([...publish.mock.calls.at(-1)![1]]).toEqual([1, 2]);
    readouts.unfollow(1);
    expect(w.release).not.toHaveBeenCalled();
    readouts.unfollow(2);
    expect(w.release).toHaveBeenCalledTimes(1);
    expect(w.listenerCount()).toBe(0);
  });

  it("takes in this machine's readings and every linked host's, publishing only on a change", () => {
    const w = fakeWatch();
    const remote = fakeRemote();
    const publish = vi.fn();
    const readouts = new AgentUsageReadouts({ watch: () => w.watch, publish });
    readouts.setRemoteSource(remote.source);
    expect(remote.watching()).toBe(false);

    const seed = readouts.follow(1);
    expect(seed.readouts).toEqual([]);
    expect(remote.watching()).toBe(true);

    w.set([reading(50)]);
    remote.set([{ hostId: "vps", hostName: "Build VPS", readings: [reading(90)] }]);
    expect(publish).toHaveBeenCalledTimes(2);
    const last = publish.mock.calls.at(-1)![0];
    expect(last.readouts).toEqual([
      { hostId: "local", hostName: null, reading: reading(50) },
      { hostId: "vps", hostName: "Build VPS", reading: reading(90) },
    ]);
    expect(last.revision).toBeGreaterThan(seed.revision);

    // A summary that says the same again publishes nothing.
    remote.set([{ hostId: "vps", hostName: "Build VPS", readings: [reading(90)] }]);
    expect(publish).toHaveBeenCalledTimes(2);

    // A host gone from the source is gone from the set.
    remote.set([]);
    expect(publish.mock.calls.at(-1)![0].readouts).toEqual([
      { hostId: "local", hostName: null, reading: reading(50) },
    ]);
  });

  it("stops listening to hosts when the last view stops following, and when the source is taken away", () => {
    const w = fakeWatch();
    const remote = fakeRemote();
    const readouts = new AgentUsageReadouts({ watch: () => w.watch, publish: vi.fn() });
    const remove = readouts.setRemoteSource(remote.source);
    readouts.follow(1);
    readouts.unfollow(1);
    expect(remote.watching()).toBe(false);
    readouts.follow(1);
    expect(remote.watching()).toBe(true);
    remove();
    expect(remote.watching()).toBe(false);
  });

  it("raises the revision on every change, takes in every host, and drops a removed source's readings", () => {
    const w = fakeWatch();
    const remote = fakeRemote();
    const publish = vi.fn();
    const readouts = new AgentUsageReadouts({ watch: () => w.watch, publish });
    const remove = readouts.setRemoteSource(remote.source);
    readouts.follow(1);
    remote.set([
      { hostId: "vps", hostName: "Build VPS", readings: [reading(90)] },
      { hostId: "mini", hostName: "Mini", readings: [reading(20)] },
    ]);
    w.set([reading(50)]);
    const revisions = publish.mock.calls.map(([snapshot]) => snapshot.revision);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);
    expect(publish.mock.calls.at(-1)![0].readouts.map((r: { hostId: string }) => r.hostId)).toEqual(
      ["local", "vps", "mini"]
    );
    remove();
    expect(publish.mock.calls.at(-1)![0].readouts.map((r: { hostId: string }) => r.hostId)).toEqual(
      ["local"]
    );
  });
});

describe("AgentUsageReadouts sidebar clears (#18425)", () => {
  const T = 1_800_000_000_000;

  function at(observedAt: number, usedPercent = 97): AgentUsageReading {
    return { ...reading(usedPercent), observedAt };
  }

  function claudeAt(observedAt: number): AgentUsageReading {
    return {
      agentId: "claude",
      accountNames: [],
      isDefault: true,
      window: "weekly limit",
      statement: "reached",
      usedPercent: null,
      resetsAt: null,
      observedAt,
    };
  }

  function setup(stored: AgentUsageSidebarClears = {}) {
    const w = fakeWatch();
    const remote = fakeRemote();
    const publish = vi.fn();
    const writeClears = vi.fn();
    const readouts = new AgentUsageReadouts({
      watch: () => w.watch,
      publish,
      readClears: () => stored,
      writeClears,
      now: () => T,
    });
    readouts.setRemoteSource(remote.source);
    const sidebar = () =>
      (publish.mock.calls.at(-1)?.[0] as AgentUsageSnapshot | undefined)?.sidebarReadouts;
    const all = () => (publish.mock.calls.at(-1)?.[0] as AgentUsageSnapshot | undefined)?.readouts;
    return { w, remote, publish, writeClears, readouts, sidebar, all };
  }

  it("stops the sidebar showing what was seen up to the clear, in every following view, and keeps it for Settings", () => {
    const h = setup();
    h.readouts.follow(1);
    h.readouts.follow(2);
    h.w.set([at(T - 60_000), claudeAt(T - 30_000)]);
    h.readouts.clearSidebarReading("local", "codex");
    expect(h.writeClears).toHaveBeenLastCalledWith({ local: { codex: T } });
    expect([...h.publish.mock.calls.at(-1)![1]]).toEqual([1, 2]);
    expect(h.sidebar()).toEqual([
      { hostId: "local", hostName: null, reading: claudeAt(T - 30_000) },
    ]);
    expect(h.all()).toHaveLength(2);
  });

  it("never lets an older reading of the cleared agent step in, and shows one observed after", () => {
    const h = setup();
    h.readouts.follow(1);
    h.w.set([at(T - 60_000)]);
    h.readouts.clearSidebarReading("local", "codex");
    h.w.set([at(T - 120_000, 50), at(T, 60)]);
    // At the cutoff itself counts as seen.
    expect(h.sidebar()).toEqual([]);
    h.w.set([at(T + 1, 50)]);
    expect(h.sidebar()).toEqual([{ hostId: "local", hostName: null, reading: at(T + 1, 50) }]);
  });

  it("covers a reading observed after now that was already held, so nothing on screen survives the clear", () => {
    const h = setup();
    h.readouts.follow(1);
    h.w.set([at(T + 5_000)]);
    h.readouts.clearSidebarReading("local", "codex");
    expect(h.writeClears).toHaveBeenLastCalledWith({ local: { codex: T + 5_000 } });
    expect(h.sidebar()).toEqual([]);
  });

  it("holds across a restart: a fresh set seeds without what was cleared", () => {
    const h = setup({ local: { codex: T } });
    h.w.set([at(T - 60_000), claudeAt(T - 30_000)]);
    const seed = h.readouts.follow(1);
    expect(seed.sidebarReadouts).toEqual([
      { hostId: "local", hostName: null, reading: claudeAt(T - 30_000) },
    ]);
    expect(seed.readouts).toHaveLength(2);
  });

  it("judges a host's clear on the host's clock, so a new link's placement never brings a reading back", () => {
    const h = setup();
    h.readouts.follow(1);
    const native = claudeAt(T - 600_000);
    const place = (offset: number, sampledAt: number, readings: AgentUsageReading[]) =>
      h.remote.set([
        {
          hostId: "vps",
          hostName: "Build VPS",
          readings: readings.map((entry) => ({ ...entry, observedAt: entry.observedAt + offset })),
          clockOffset: offset,
          sampledAt,
        },
      ]);
    place(3_000, T - 10_000, [native]);
    h.readouts.clearSidebarReading("vps", "claude");
    // Through the host's last sample, on its own clock: it held nothing newer then.
    expect(h.writeClears).toHaveBeenLastCalledWith({ vps: { claude: T - 10_000 } });
    expect(h.sidebar()).toEqual([]);
    // Reconnected, the same reading now looks 100 seconds later on this clock.
    place(103_000, T - 5_000, [native]);
    expect(h.sidebar()).toEqual([]);
    expect(h.all()).toHaveLength(1);
    const later = claudeAt(T - 1_000);
    place(103_000, T, [native, later]);
    expect(h.sidebar()).toEqual([
      {
        hostId: "vps",
        hostName: "Build VPS",
        reading: { ...later, observedAt: later.observedAt + 103_000 },
      },
    ]);
  });

  it("keeps one machine's clear off another's readings of the same agent", () => {
    const h = setup();
    h.readouts.follow(1);
    h.w.set([at(T - 60_000)]);
    h.remote.set([{ hostId: "vps", hostName: "Build VPS", readings: [at(T - 60_000)] }]);
    h.readouts.clearSidebarReading("vps", "codex");
    expect(h.sidebar()).toEqual([{ hostId: "local", hostName: null, reading: at(T - 60_000) }]);
  });

  it("clears nothing for a host this machine isn't hearing from, and forgets a removed host's clears", () => {
    const h = setup({ local: { codex: T }, vps: { claude: T } });
    h.readouts.follow(1);
    h.readouts.clearSidebarReading("gone", "codex");
    expect(h.writeClears).not.toHaveBeenCalled();
    h.readouts.forgetHostClears("vps");
    expect(h.writeClears).toHaveBeenLastCalledWith({ local: { codex: T } });
    h.readouts.forgetHostClears("vps");
    expect(h.writeClears).toHaveBeenCalledTimes(1);
  });

  it("never moves a clear back", () => {
    const h = setup({ local: { codex: T + 60_000 } });
    h.readouts.follow(1);
    h.readouts.clearSidebarReading("local", "codex");
    expect(h.writeClears).toHaveBeenLastCalledWith({ local: { codex: T + 60_000 } });
  });
});
