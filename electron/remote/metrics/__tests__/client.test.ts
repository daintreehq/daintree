import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HostAttentionEvent,
  HostMetricsEvent,
  HostWorktreeReport,
} from "../../../../shared/types/ipc/hostMetrics.js";
import type {
  HostConnectionState,
  HostDescriptor,
  HostMetricsSummary,
} from "../../../../shared/types/remoteHosts.js";
import type { ProcessInventorySnapshot } from "../../../../shared/types/processes.js";
import { Lane } from "../../link/frames.js";
import { ControlKind } from "../../link/messages.js";
import type { LinkSession } from "../../link/session.js";
import {
  makeTempDir,
  openSessionPair,
  removeTempDir,
  waitFor,
} from "../../link/__tests__/linkTestUtils.js";
import {
  HOST_STOP_MAX_AGE_MS,
  HostMetricsClient,
  MAX_LIVE_STOPS_PER_HOST,
  type HostMetricsClientOptions,
} from "../client.js";
import { MetricsLinkMethod, type AgentStopChangePayload } from "../linkMethods.js";
import type { ElapsedStamp } from "../../link/elapsed.js";
import type { HeardAgentStop } from "../agentStops.js";
import type { AgentWaitingHeard } from "../agentWaiting.js";
import { resetHostNoticeBudget } from "../../hybrid/hostNoticeBudget.js";

let dir: string;
const open: LinkSession[] = [];

beforeEach(async () => {
  resetHostNoticeBudget();
  dir = await makeTempDir();
});

afterEach(async () => {
  for (const session of open.splice(0)) session.close("test done");
  await removeTempDir(dir);
});

function descriptor(id: string, notificationsEnabled = false): HostDescriptor {
  return {
    id,
    name: `name-${id}`,
    connection: { kind: "ssh", target: id },
    platform: "linux",
    arch: "x64",
    lastHandshake: null,
    lastSeenAt: null,
    addedAt: 0,
    notificationsEnabled,
    assistantControlEnabled: false,
  };
}

function summary(sampledAt: number, working = 0): HostMetricsSummary {
  return {
    hostId: "local",
    sampledAt,
    platform: "linux",
    cpuPercent: null,
    memoryPressure: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    swapUsedBytes: null,
    swapTotalBytes: null,
    thermal: null,
    cpuPressure: null,
    agentsObserved: { working, waiting: 0, idle: 0 },
    projectCount: 0,
    worktreeCount: 0,
    driver: null,
    agentClis: [],
  };
}

function inventoryAnswer() {
  return {
    terminals: [],
    closedTerminalProcesses: [],
    cleanup: null,
    plugins: [],
    complete: true,
    samplesAvailable: true,
    sampledAt: 9,
    truncated: false,
  };
}

function harness(hosts: HostDescriptor[], extra: Partial<HostMetricsClientOptions> = {}) {
  let list = hosts;
  const registryListeners = new Set<() => void>();
  const sessionListeners = new Set<(hostId: string, session: LinkSession) => void>();
  const states = new Map<string, HostConnectionState>();
  const stateListeners = new Set<(hostId: string, state: HostConnectionState) => void>();
  const figures = { followed: false, listeners: new Set<() => void>() };
  const calls: Array<{ hostId: string; method: string; payload: unknown }> = [];
  const connect = vi.fn();
  const emitted: HostMetricsEvent[] = [];
  const attention: HostAttentionEvent[] = [];
  const localListeners = new Set<(summary: HostMetricsSummary) => void>();
  const hook: {
    call: ((hostId: string, method: string, payload: unknown) => Promise<unknown>) | null;
    down: Set<string>;
  } = { call: null, down: new Set() };
  const local = {
    listFleetTargets: vi.fn(async () => ({ targets: [], complete: true })),
    submitFleet: vi.fn(async () => {}),
    listWorktrees: vi.fn(async (): Promise<HostWorktreeReport> => ({ entries: [], unread: [] })),
    processInventory: vi.fn(async (): Promise<ProcessInventorySnapshot> => ({
      terminals: [],
      closedTerminalProcesses: [],
      cleanup: null,
      plugins: [],
      complete: true,
      samplesAvailable: true,
      sampledAt: 5,
    })),
    worktreesHeard: null as (() => void) | null,
    onWorktreesMaybeChanged(listener: () => void) {
      local.worktreesHeard = listener;
      return () => {
        local.worktreesHeard = null;
      };
    },
    projectsHeard: null as (() => void) | null,
    onProjectsChanged(listener: () => void) {
      local.projectsHeard = listener;
      return () => {
        local.projectsHeard = null;
      };
    },
  };
  const options: HostMetricsClientOptions = {
    manager: {
      connect,
      get: (hostId) =>
        list.some((h) => h.id === hostId) && !hook.down.has(hostId)
          ? {
              callHost: async (method, payload) => {
                calls.push({ hostId, method, payload });
                if (hook.call) return hook.call(hostId, method, payload);
                return method === MetricsLinkMethod.LIST_FLEET_TARGETS
                  ? {
                      targets: [
                        {
                          terminalId: "t1",
                          title: "Claude",
                          projectId: null,
                          projectName: null,
                          agentId: "claude",
                          agentState: "working",
                        },
                      ],
                      complete: false,
                    }
                  : null;
              },
            }
          : undefined,
      connectionState: (hostId) => states.get(hostId) ?? { status: "disconnected" },
      onStateChange(listener) {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
      localClient: { clientId: "launch-me", clientName: "greg-mbp" },
      onSessionOpened(listener) {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
    },
    registry: {
      list: () => list,
      get: (hostId) => list.find((h) => h.id === hostId) ?? null,
      onChange(listener) {
        registryListeners.add(listener);
        return () => registryListeners.delete(listener);
      },
    },
    localLoop: {
      subscribe(listener) {
        localListeners.add(listener);
        return () => localListeners.delete(listener);
      },
    },
    figuresDemand: {
      followed: () => figures.followed,
      onChange(listener) {
        figures.listeners.add(listener);
        return () => figures.listeners.delete(listener);
      },
    },
    emit: (event) => emitted.push(event),
    deliverAttention: (event) => {
      attention.push(event);
      return true;
    },
    local,
    ringSize: 3,
    fleetReconcileMs: 200,
    worktreesChangedDelayMs: 5,
    ...extra,
  };
  const client = new HostMetricsClient(options);
  return {
    client,
    connect,
    emitted,
    attention,
    calls,
    local,
    states,
    localListeners,
    hook,
    setHosts(next: HostDescriptor[]) {
      list = next;
      for (const listener of registryListeners) listener();
    },
    setState(hostId: string, state: HostConnectionState) {
      states.set(hostId, state);
      for (const listener of [...stateListeners]) listener(hostId, state);
    },
    setFollowed(followed: boolean) {
      figures.followed = followed;
      for (const listener of [...figures.listeners]) listener();
    },
    stateListeners,
    figuresListeners: figures.listeners,
    openSession(hostId: string, session: LinkSession) {
      for (const listener of sessionListeners) listener(hostId, session);
    },
  };
}

function unknownMethod(): Error {
  return Object.assign(new Error("Unknown method"), { code: "UNSUPPORTED" });
}

describe("HostMetricsClient", () => {
  it("reads a host's link activity, names this launch, and shows its words as plain text", async () => {
    const h = harness([descriptor("studio")]);
    h.hook.call = async () => ({
      observedAt: 10,
      listeningSince: 1,
      version: "0.46.0",
      commit: "abc",
      events: [
        {
          kind: "link-dropped",
          at: 9,
          clientId: "launch-me",
          clientName: "greg\u202e-mbp",
          sessionId: "s1",
          reason: "socket\nclosed",
          by: "transport",
        },
      ],
      eventsTruncated: false,
      drivers: [
        {
          projectId: "p1",
          projectName: "dain\u200btree",
          holder: {
            leaseId: 1,
            endpointId: "s1:e1",
            clientId: "launch-me",
            clientName: "greg-mbp",
            isHostLocal: false,
            acquiredAt: 2,
          },
          state: "away",
          awayUntil: 25,
        },
      ],
      attached: [],
      unknownField: true,
    });
    const result = await h.client.linkActivity({ hostId: "studio" });
    expect(h.calls).toEqual([
      { hostId: "studio", method: MetricsLinkMethod.LINK_ACTIVITY, payload: null },
    ]);
    expect(result).toMatchObject({
      supported: true,
      self: { clientId: "launch-me", clientName: "greg-mbp" },
      activity: {
        events: [{ clientName: "greg-mbp", reason: "socket closed" }],
        drivers: [{ projectName: "daintree", state: "away", awayUntil: 25 }],
      },
    });
    expect(result.supported && result.activity).not.toHaveProperty("unknownField");
  });

  it("never asks this machine's own link activity over a link", async () => {
    const h = harness([descriptor("studio")]);
    await expect(h.client.linkActivity({ hostId: "local" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(h.calls).toEqual([]);
  });

  it("says a host from before link activity can't report it, and passes other failures on", async () => {
    const h = harness([descriptor("old")]);
    h.hook.call = async () => {
      throw Object.assign(new Error("Unknown method"), { code: "UNSUPPORTED" });
    };
    await expect(h.client.linkActivity({ hostId: "old" })).resolves.toEqual({ supported: false });

    h.hook.call = async () => ({ observedAt: "soon" });
    await expect(h.client.linkActivity({ hostId: "old" })).rejects.toMatchObject({
      code: "INTERNAL",
    });

    h.hook.down.add("old");
    await expect(h.client.linkActivity({ hostId: "old" })).rejects.toMatchObject({
      code: "HOST_DISCONNECTED",
    });
  });

  it("reads a host's process inventory over its link and shows its words as plain text", async () => {
    const h = harness([descriptor("studio")]);
    h.hook.call = async () => ({
      terminals: [
        {
          id: "t1",
          projectId: "p1",
          projectName: "dain\u200btree",
          kind: "terminal",
          title: "build\u202e\nwatch",
          cwd: "/srv/daintree",
          detectedAgentId: "agent-from-the-future",
          isAssistantTerminal: false,
          spawnedAt: 1,
          isTrashed: false,
          rootPid: 40,
          sample: {
            cpuPercent: 250,
            memoryKb: 10,
            processCount: 12,
            members: [{ pid: 41, comm: "no\nde", cpuPercent: 1, memoryKb: 2, argv: ["x"] }],
          },
          agentTree: "a-shape-from-the-future",
          env: { SECRET: "1" },
        },
      ],
      closedTerminalProcesses: [],
      cleanup: null,
      plugins: [],
      complete: true,
      samplesAvailable: true,
      sampledAt: 9,
      truncated: false,
    });
    const result = await h.client.processInventory({ hostId: "studio" });
    expect(h.calls).toEqual([
      { hostId: "studio", method: MetricsLinkMethod.PROCESS_INVENTORY, payload: null },
    ]);
    if (!result.supported) throw new Error("expected an inventory");
    const [terminal] = result.inventory.terminals;
    expect(terminal).toMatchObject({
      title: "build watch",
      projectName: "daintree",
      cwd: "/srv/daintree",
      agentTree: "unknown",
      sample: { cpuPercent: 250, processCount: 12, members: [{ pid: 41, comm: "no de" }] },
    });
    expect(terminal.detectedAgentId).toBeUndefined();
    expect(terminal).not.toHaveProperty("env");
    expect(terminal.sample?.members[0]).not.toHaveProperty("argv");
  });

  it("leaves out a row it can't read and says the list is incomplete", async () => {
    const h = harness([descriptor("studio")]);
    h.hook.call = async () => ({
      ...inventoryAnswer(),
      plugins: [
        {
          source: "plugin-worker",
          id: "w1",
          pluginId: "acme",
          label: null,
          pid: 7,
          spawnedAt: null,
          sample: null,
        },
        { source: "plugin-from-the-future", id: "w2" },
      ],
    });
    const result = await h.client.processInventory({ hostId: "studio" });
    expect(result).toMatchObject({
      supported: true,
      inventory: { plugins: [{ id: "w1" }], truncated: true },
    });
    if (result.supported) expect(result.inventory.plugins).toHaveLength(1);
  });

  it("answers this machine's own process inventory without a link", async () => {
    const h = harness([descriptor("studio")]);
    await expect(h.client.processInventory({ hostId: "local" })).resolves.toMatchObject({
      supported: true,
      inventory: { sampledAt: 5, truncated: false },
    });
    expect(h.local.processInventory).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual([]);
  });

  it("says a host from before process inventory can't report it, and passes other failures on", async () => {
    const h = harness([descriptor("old")]);
    h.hook.call = async () => {
      throw Object.assign(new Error("Unknown method"), { code: "UNSUPPORTED" });
    };
    await expect(h.client.processInventory({ hostId: "old" })).resolves.toEqual({
      supported: false,
    });

    h.hook.call = async () => ({ ...inventoryAnswer(), terminals: new Array(501).fill(null) });
    await expect(h.client.processInventory({ hostId: "old" })).rejects.toMatchObject({
      code: "INTERNAL",
    });
    h.hook.call = async () => ({ ...inventoryAnswer(), sampledAt: "soon" });
    await expect(h.client.processInventory({ hostId: "old" })).rejects.toMatchObject({
      code: "INTERNAL",
    });

    h.hook.down.add("old");
    await expect(h.client.processInventory({ hostId: "old" })).rejects.toMatchObject({
      code: "HOST_DISCONNECTED",
    });
    await expect(h.client.processInventory({ hostId: "nowhere" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("dials only hosts whose notifications are on, once each", () => {
    const h = harness([descriptor("studio-01", true), descriptor("studio-02")]);
    h.client.start();
    // A saved host with nothing that needs it stays not connected.
    expect(h.connect.mock.calls.map(([id]) => id)).toEqual(["studio-01"]);
    // A registry change (an observation, a rename) doesn't re-dial a host the user disconnected.
    h.setHosts([descriptor("studio-01", true), descriptor("studio-02")]);
    expect(h.connect).toHaveBeenCalledTimes(1);
    h.setHosts([descriptor("studio-01", true), descriptor("studio-02"), descriptor("studio-03")]);
    expect(h.connect).toHaveBeenCalledTimes(1);
    // Turning notifications on needs the light connection, so that dials it.
    h.setHosts([descriptor("studio-01", true), descriptor("studio-02", true)]);
    expect(h.connect).toHaveBeenLastCalledWith("studio-02");
    expect(h.connect).toHaveBeenCalledTimes(2);
    h.client.dispose();
  });

  it("leaves this machine unsampled while its saved hosts are all disconnected and no view follows", () => {
    const h = harness([descriptor("studio-01"), descriptor("studio-02")]);
    h.client.start();
    expect(h.localListeners.size).toBe(0);
    for (const status of [
      "connecting",
      "unreachable",
      "version-mismatch",
      "driven-elsewhere",
      "disconnected",
    ] as const) {
      h.setState("studio-01", { status } as HostConnectionState);
      expect(h.localListeners.size).toBe(0);
    }
    h.client.dispose();
  });

  it("samples this machine while another host is connected, and lets go when the last one drops", () => {
    const h = harness([descriptor("studio-01"), descriptor("studio-02")]);
    h.client.start();
    h.setState("studio-01", { status: "connected" } as HostConnectionState);
    expect(h.localListeners.size).toBe(1);
    for (const listener of h.localListeners) listener(summary(5));
    expect(h.client.latest("local")?.sampledAt).toBe(5);

    h.setState("studio-02", { status: "connected" } as HostConnectionState);
    h.setState("studio-01", { status: "disconnected" });
    expect(h.localListeners.size).toBe(1);

    h.setState("studio-02", { status: "disconnected" });
    expect(h.localListeners.size).toBe(0);
    // Nothing keeps it current now: the next reader waits for a fresh sample.
    expect(h.client.latest("local")).toBeNull();
    h.client.dispose();
  });

  it("samples this machine while a view follows host figures, only beside another host", () => {
    const h = harness([]);
    h.client.start();
    h.setFollowed(true);
    expect(h.localListeners.size).toBe(0);

    h.setHosts([descriptor("studio-01")]);
    expect(h.localListeners.size).toBe(1);
    h.setFollowed(false);
    expect(h.localListeners.size).toBe(0);

    h.setFollowed(true);
    expect(h.localListeners.size).toBe(1);
    h.setHosts([]);
    expect(h.localListeners.size).toBe(0);
    h.client.dispose();
  });

  it.each([
    ["the host drops first", ["drop", "release"]],
    ["the view lets go first", ["release", "drop"]],
  ] as const)(
    "keeps sampling while either a connected host or a following view still wants it (%s)",
    (_order, steps) => {
      const h = harness([descriptor("studio-01")]);
      h.client.start();
      h.setState("studio-01", { status: "connected" } as HostConnectionState);
      h.setFollowed(true);
      expect(h.localListeners.size).toBe(1);

      const [first, second] = steps.map((step) =>
        step === "drop"
          ? () => h.setState("studio-01", { status: "disconnected" })
          : () => h.setFollowed(false)
      );
      first!();
      expect(h.localListeners.size).toBe(1);
      second!();
      expect(h.localListeners.size).toBe(0);
      h.client.dispose();
    }
  );

  it("stops sampling and hearing demand on dispose", () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    h.setFollowed(true);
    expect(h.localListeners.size).toBe(1);
    h.client.dispose();
    expect(h.localListeners.size).toBe(0);
    expect(h.stateListeners.size).toBe(0);
    expect(h.figuresListeners.size).toBe(0);
  });

  it("keeps a bounded ring per host, stamped with this Shell's id for it", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    const p = await openSessionPair(dir);
    open.push(p.host, p.client);
    h.openSession("studio-01", p.client);
    for (let i = 1; i <= 5; i += 1) {
      p.host.post({ lane: Lane.CONTROL, kind: ControlKind.HOST_SUMMARY, body: summary(i, i) });
    }
    await waitFor(() => h.emitted.length === 5);
    const [snapshot] = h.client.getSnapshots();
    expect(snapshot!.hostId).toBe("studio-01");
    expect(snapshot!.history.map((s) => s.sampledAt)).toEqual([5, 4, 3]);
    expect(snapshot!.history.every((s) => s.hostId === "studio-01")).toBe(true);
    // The working count reaches the update gate only while the link is up.
    expect(h.client.observedAgents("studio-01")).toBeNull();
    h.states.set("studio-01", {
      status: "connected",
      rttMs: 3,
      handshake: { version: "1", commit: "c", protocolVersion: 1, platform: "linux", arch: "x64" },
    });
    expect(h.client.observedAgents("studio-01")).toEqual({ working: 5, waiting: 0 });
    h.client.dispose();
  });

  it("keeps a frame's timing beside its summary, bounded by the ping it followed (#14462)", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    // This Shell's pings, dated an hour back on its own clocks.
    const longAgo = { wall: Date.now() - 3_600_000, mono: performance.now() - 3_600_000 };
    const p = await openSessionPair(dir, {}, { clock: () => longAgo });
    open.push(p.host, p.client);
    h.openSession("studio-01", p.client);
    p.client.ping();
    await waitFor(() => p.host.peerPingNonce === 0);
    const post = (timing: object) =>
      p.host.post({
        lane: Lane.CONTROL,
        kind: ControlKind.HOST_SUMMARY,
        body: { ...summary(1), timing } as never,
      });

    post({ sampleAgeMs: 200, afterPing: 0 });
    await waitFor(() => h.emitted.length === 1);
    const held = h.client.latest("studio-01")!;
    expect(held).not.toHaveProperty("timing");
    expect(JSON.stringify(h.emitted)).not.toContain("timing");
    // However quick the trip looked, the frame can be as old as the ping it followed.
    const receipt = h.client.receiptOf(held)!;
    expect(receipt.hostAgeMs).toBe(200);
    expect(receipt.maxAgeMs).toBeGreaterThanOrEqual(3_600_200);

    post({ sampleAgeMs: 200, afterPing: 7 });
    await waitFor(() => h.emitted.length === 2);
    expect(h.client.receiptOf(h.client.latest("studio-01")!)).toMatchObject({
      hostAgeMs: 200,
      maxAgeMs: null,
    });
    expect(h.client.receiptOf(summary(1))).toBeNull();
    h.client.dispose();
  });

  it("bounds a frame after a reconnect or host restart by the new session's pings alone", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    const longAgo = { wall: Date.now() - 3_600_000, mono: performance.now() - 3_600_000 };
    const before = await openSessionPair(dir, {}, { clock: () => longAgo });
    open.push(before.host, before.client);
    h.openSession("studio-01", before.client);
    before.client.ping();
    await waitFor(() => before.host.peerPingNonce === 0);
    before.host.post({
      lane: Lane.CONTROL,
      kind: ControlKind.HOST_SUMMARY,
      body: { ...summary(500), timing: { sampleAgeMs: 0, afterPing: 0 } } as never,
    });
    await waitFor(() => h.emitted.length === 1);
    const old = h.client.latest("studio-01")!;
    before.client.close("reconnecting");

    // The restarted host numbers from zero again, and its clock reads earlier.
    const now = { wall: Date.now(), mono: performance.now() };
    const after = await openSessionPair(dir, {}, { clock: () => now });
    open.push(after.host, after.client);
    h.openSession("studio-01", after.client);
    after.client.ping();
    await waitFor(() => after.host.peerPingNonce === 0);
    after.host.post({
      lane: Lane.CONTROL,
      kind: ControlKind.HOST_SUMMARY,
      body: { ...summary(1), timing: { sampleAgeMs: 50, afterPing: 0 } } as never,
    });
    await waitFor(() => h.emitted.length === 2);
    const fresh = h.client.latest("studio-01")!;
    expect(fresh.sampledAt).toBe(1);
    const bound = h.client.receiptOf(fresh)!.maxAgeMs!;
    expect(bound).toBeGreaterThanOrEqual(50);
    expect(bound).toBeLessThan(3_600_000);
    // The summary from before keeps the bound its own session gave it.
    expect(h.client.receiptOf(old)!.maxAgeMs).toBeGreaterThanOrEqual(3_600_000);
    // And each is known by the session it came on (#15736).
    expect(h.client.cameOn(fresh, after.client)).toBe(true);
    expect(h.client.cameOn(old, after.client)).toBe(false);
    h.client.dispose();
  });

  it("gives the idle clock only from a summary that came on the asking link lately (#17923)", () => {
    let at = { wall: 1_000_000, mono: 5_000 };
    const h = harness([descriptor("studio-01")], { clock: () => at });
    const link = { pingSentAt: () => null } as unknown as LinkSession;
    const other = { pingSentAt: () => null } as unknown as LinkSession;
    const idle = { idleAfterMinutes: 30, lastWorkAt: 10, busy: false, idleEndsAt: 1_800_010 };
    expect(h.client.idleOn("studio-01", link, 60_000)).toBeNull();

    h.client.record("studio-01", { ...summary(1_900_000), idle }, link);
    expect(h.client.idleOn("studio-01", link, 60_000)).toEqual({ idle, sampledAt: 1_900_000 });
    // Another link's word, or one older than asked for by either clock, isn't the host's now.
    expect(h.client.idleOn("studio-01", other, 60_000)).toBeNull();
    at = { wall: 1_000_000 + 59_000, mono: 5_000 + 59_000 };
    expect(h.client.idleOn("studio-01", link, 60_000)).not.toBeNull();
    at = { wall: 1_000_000 - 10_000, mono: 5_000 + 60_000 };
    expect(h.client.idleOn("studio-01", link, 60_000)).toBeNull();

    // A summary without the idle clock says nothing of it.
    at = { wall: 2_000_000, mono: 100_000 };
    h.client.record("studio-01", summary(1_950_000), link);
    expect(h.client.idleOn("studio-01", link, 60_000)).toBeNull();
    h.client.dispose();
  });

  it("tells which link each summary came on, keeping the history across a reconnect (#15736)", () => {
    const h = harness([descriptor("studio-01")]);
    const before = { pingSentAt: () => null } as unknown as LinkSession;
    const after = { pingSentAt: () => null } as unknown as LinkSession;
    h.client.record("studio-01", summary(1, 3), before);
    const first = h.client.latest("studio-01")!;
    h.client.record("studio-01", summary(2, 3), before);
    const old = h.client.latest("studio-01")!;
    // Every summary one link brings is that link's.
    expect(h.client.cameOn(first, before)).toBe(true);
    expect(h.client.cameOn(old, before)).toBe(true);
    // Reconnected, or with no link open at all, it is what an earlier link brought.
    expect(h.client.cameOn(old, after)).toBe(false);
    expect(h.client.cameOn(old, null)).toBe(false);

    h.client.record("studio-01", summary(3, 1), after);
    const fresh = h.client.latest("studio-01")!;
    expect(h.client.cameOn(fresh, after)).toBe(true);
    expect(h.client.cameOn(old, after)).toBe(false);
    expect(h.client.getSnapshots()).toEqual([
      { hostId: "studio-01", history: [fresh, old, first] },
    ]);

    // One that came on no link, as this machine's own do, can't be told either way.
    h.client.record("studio-01", summary(4));
    expect(h.client.cameOn(h.client.latest("studio-01")!, after)).toBeNull();
    expect(h.client.cameOn(summary(5), after)).toBeNull();
  });

  it("presents attention only for hosts the user opted in to", async () => {
    const h = harness([descriptor("quiet"), descriptor("loud", true)]);
    h.client.start();
    const quiet = await openSessionPair(dir);
    const loud = await openSessionPair(dir);
    open.push(quiet.host, quiet.client, loud.host, loud.client);
    h.openSession("quiet", quiet.client);
    h.openSession("loud", loud.client);
    const payload = {
      kind: "waiting",
      terminalId: "t1",
      projectId: "p1",
      projectName: "app",
      agentName: "Claude",
      quiet: true,
    };
    await quiet.host.call(MetricsLinkMethod.ATTENTION, payload);
    await loud.host.call(MetricsLinkMethod.ATTENTION, payload);
    expect(h.attention).toEqual([
      {
        type: "attention",
        hostId: "loud",
        hostName: "name-loud",
        kind: "waiting",
        terminalId: "t1",
        projectId: "p1",
        projectName: "app",
        agentName: "Claude",
        quiet: true,
      },
    ]);
    h.client.dispose();
  });

  it("carries the host's project id, a null one, and none from a host that predates it", async () => {
    const h = harness([descriptor("loud", true)]);
    h.client.start();
    const loud = await openSessionPair(dir);
    open.push(loud.host, loud.client);
    h.openSession("loud", loud.client);
    const base = { kind: "waiting", projectName: "app", agentName: null, quiet: false };
    await loud.host.call(MetricsLinkMethod.ATTENTION, {
      ...base,
      terminalId: "a",
      projectId: "p9",
    });
    await loud.host.call(MetricsLinkMethod.ATTENTION, {
      ...base,
      terminalId: "b",
      projectId: null,
    });
    await loud.host.call(MetricsLinkMethod.ATTENTION, { ...base, terminalId: "c" });
    expect(h.attention.map((e) => e.projectId)).toEqual(["p9", null, null]);
    h.client.dispose();
  });

  it("hands a host's agents' waits to armed agent watches only, past every alert choice (#16188)", async () => {
    const watched = { ...descriptor("studio"), assistantControlEnabled: true };
    const h = harness([watched, descriptor("plain")], { waitingPolicy: () => "silent" });
    h.client.start();
    const studio = await openSessionPair(dir);
    const plain = await openSessionPair(dir);
    open.push(studio.host, studio.client, plain.host, plain.client);
    h.openSession("studio", studio.client);
    h.openSession("plain", plain.client);
    const wait = {
      terminalId: "t1",
      projectId: "p1",
      worktreeId: "/work/app",
      incarnation: 2,
      agentIncarnation: 0,
      waitingReason: "approval",
      refined: false,
      seenAt: 5,
    };
    // Nothing listens while no watch is armed.
    await studio.host.call(MetricsLinkMethod.AGENT_WAITING, wait);

    const heard: Array<[string, unknown]> = [];
    const off = h.client.onAgentWaiting((hostId, event) => heard.push([hostId, event]));
    await studio.host.call(MetricsLinkMethod.AGENT_WAITING, {
      ...wait,
      waitingReason: "a reason from a later build",
    });
    // A host the person hasn't given assistant control is never heard.
    await plain.host.call(MetricsLinkMethod.AGENT_WAITING, wait);
    // An older host's attention stands in, with no reason, whatever this
    // screen's alert choices and the host's notifications switch say.
    await studio.host.call(MetricsLinkMethod.ATTENTION, {
      kind: "waiting",
      terminalId: "t2",
      projectId: "p1",
      projectName: "app",
      agentName: "Claude",
      quiet: false,
    });
    expect(heard).toEqual([
      ["studio", { ...wait, waitingReason: null, source: "event" }],
      [
        "studio",
        {
          source: "attention",
          terminalId: "t2",
          projectId: "p1",
          worktreeId: null,
          incarnation: null,
          agentIncarnation: null,
          waitingReason: null,
          refined: false,
          seenAt: null,
        },
      ],
    ]);
    // None of it reached a person, nor dialled a host.
    expect(h.attention).toEqual([]);
    expect(h.connect).not.toHaveBeenCalled();

    off();
    await studio.host.call(MetricsLinkMethod.AGENT_WAITING, wait);
    expect(heard).toHaveLength(2);
    h.client.dispose();
  });

  it("passes a host's lane mark to the watches, and hears a wait it hands back as handed back (#18343)", async () => {
    const watched = { ...descriptor("studio"), assistantControlEnabled: true };
    const h = harness([watched, descriptor("plain")]);
    h.client.start();
    const studio = await openSessionPair(dir);
    const plain = await openSessionPair(dir);
    open.push(studio.host, studio.client, plain.host, plain.client);
    h.openSession("studio", studio.client);
    h.openSession("plain", plain.client);
    const wait = {
      terminalId: "t1",
      projectId: "p1",
      worktreeId: null,
      incarnation: 2,
      agentIncarnation: 0,
      waitingReason: "question",
      refined: false,
      seenAt: 5,
    };
    const heard: Array<[string, AgentWaitingHeard]> = [];
    h.client.onAgentWaiting((hostId, event) => heard.push([hostId, event]));
    await studio.host.call(MetricsLinkMethod.AGENT_WAITING, { ...wait, heldFor: "lane" });
    await studio.host.call(MetricsLinkMethod.AGENT_WAITING, {
      ...wait,
      terminalId: "t2",
      heldFor: "a mark from a later build",
    });
    // As a host sends it, and as one that marked it anyway.
    await studio.host.call(MetricsLinkMethod.AGENT_WAIT_HANDED_BACK, wait);
    await studio.host.call(MetricsLinkMethod.AGENT_WAIT_HANDED_BACK, { ...wait, heldFor: "lane" });
    // A host the person hasn't given assistant control is never heard.
    await plain.host.call(MetricsLinkMethod.AGENT_WAIT_HANDED_BACK, wait);
    expect(
      heard.map(([hostId, event]) => [hostId, event.terminalId, event.heldFor, event.handedBack])
    ).toEqual([
      ["studio", "t1", "lane", undefined],
      ["studio", "t2", undefined, undefined],
      ["studio", "t1", undefined, true],
      ["studio", "t1", undefined, true],
    ]);
    // Handed back, it carries no mark at all: a wait of the watches' own.
    expect("heldFor" in heard[3]![1]).toBe(false);
    expect(heard[2]![1]).toEqual({ ...wait, source: "event", handedBack: true });
    expect(heard[3]![1]).toEqual({ ...wait, source: "event", handedBack: true });
    expect(h.attention).toEqual([]);
    h.client.dispose();
  });

  it("hears a host's agents by the link they came on, past the person's spent notice budget", async () => {
    const watched = { ...descriptor("loud", true), assistantControlEnabled: true };
    const h = harness([watched]);
    h.client.start();
    const loud = await openSessionPair(dir);
    open.push(loud.host, loud.client);
    h.openSession("loud", loud.client);
    const page = {
      kind: "waiting",
      projectId: null,
      projectName: null,
      agentName: null,
      quiet: false,
    };
    for (let index = 0; index < 20; index += 1) {
      await loud.host.call(MetricsLinkMethod.ATTENTION, { ...page, terminalId: `p-${index}` });
    }
    // The person's share of notices from this host is spent.
    expect(h.attention.length).toBeLessThan(20);
    const heard: Array<[string, string]> = [];
    h.client.onAgentWaiting((hostId, event) => heard.push([hostId, event.terminalId]));
    await loud.host.call(MetricsLinkMethod.AGENT_WAITING, {
      hostId: "someone-else",
      terminalId: "t1",
      projectId: null,
      worktreeId: null,
      incarnation: null,
      agentIncarnation: null,
      waitingReason: "question",
      refined: false,
      seenAt: 1,
    });
    await expect(
      loud.host.call(MetricsLinkMethod.AGENT_WAITING, {
        terminalId: "x".repeat(300),
        projectId: null,
        worktreeId: null,
        incarnation: null,
        agentIncarnation: null,
        waitingReason: null,
        refined: false,
        seenAt: 1,
      })
    ).rejects.toBeDefined();
    expect(heard).toEqual([["loud", "t1"]]);
    h.client.dispose();
  });

  it("tells every view a host's worktree list changed, whether or not its notifications are on", async () => {
    const h = harness([descriptor("quiet")]);
    h.client.start();
    const quiet = await openSessionPair(dir);
    open.push(quiet.host, quiet.client);
    h.openSession("quiet", quiet.client);
    await quiet.host.call(MetricsLinkMethod.WORKTREES_CHANGED, null);
    expect(h.emitted).toContainEqual({ type: "worktrees", hostId: "quiet" });
    h.client.dispose();
  });

  it("tells every view a host's projects changed, apart from its worktrees", async () => {
    const h = harness([descriptor("quiet")]);
    h.client.start();
    const quiet = await openSessionPair(dir);
    open.push(quiet.host, quiet.client);
    h.openSession("quiet", quiet.client);
    await quiet.host.call(MetricsLinkMethod.PROJECTS_CHANGED, null);
    expect(h.emitted).toContainEqual({ type: "projects", hostId: "quiet" });
    expect(h.emitted.some((event) => event.type === "worktrees")).toBe(false);
    h.client.dispose();
  });

  it("follows this machine's projects only while another host exists", () => {
    const h = harness([]);
    h.client.start();
    expect(h.local.projectsHeard).toBeNull();

    h.setHosts([descriptor("a")]);
    h.local.projectsHeard?.();
    expect(h.emitted).toEqual([{ type: "projects", hostId: "local" }]);

    h.setHosts([]);
    expect(h.local.projectsHeard).toBeNull();

    // Followed again once another host is back, and let go on dispose.
    h.setHosts([descriptor("a")]);
    h.local.projectsHeard?.();
    expect(h.emitted).toEqual([
      { type: "projects", hostId: "local" },
      { type: "projects", hostId: "local" },
    ]);
    h.client.dispose();
    expect(h.local.projectsHeard).toBeNull();
  });

  it("follows this machine's worktree list only while another host exists", async () => {
    const h = harness([]);
    h.client.start();
    expect(h.local.worktreesHeard).toBeNull();

    h.setHosts([descriptor("a")]);
    expect(h.local.worktreesHeard).not.toBeNull();
    h.local.worktreesHeard?.();
    await waitFor(() => h.emitted.some((event) => event.type === "worktrees"));
    expect(h.emitted.filter((event) => event.type === "worktrees")).toEqual([
      { type: "worktrees", hostId: "local" },
    ]);

    h.setHosts([]);
    expect(h.local.worktreesHeard).toBeNull();
    h.client.dispose();
  });

  it("reads a host's worktrees from before observations as observing nothing, never idle", async () => {
    const h = harness([descriptor("old")]);
    h.hook.call = async (_hostId, method) => {
      if (method === MetricsLinkMethod.LIST_WORKTREE_REPORT) throw unknownMethod();
      return [
        {
          projectId: "p1",
          projectName: "app",
          worktreeId: "/srv/app",
          name: "app",
          branch: "main",
          path: "/srv/app",
          isMainWorktree: true,
          modifiedCount: null,
          lastActivityAt: null,
        },
      ];
    };
    const { entries, unread } = await h.client.listWorktrees({ hostId: "old" });
    expect(entries).toEqual([
      expect.objectContaining({ hostId: "old", worktreeId: "/srv/app", observed: null }),
    ]);
    expect(entries[0]).not.toHaveProperty("runs");
    // A host from before it could say which projects it couldn't read says none.
    expect(unread).toEqual([]);
    expect(h.calls.map((call) => call.method)).toEqual([
      MetricsLinkMethod.LIST_WORKTREE_REPORT,
      MetricsLinkMethod.LIST_WORKTREES,
    ]);
  });

  it("keeps the projects a host couldn't read, with the agents it observes there", async () => {
    const h = harness([descriptor("new")]);
    h.hook.call = async () => ({
      entries: [],
      unread: [
        {
          projectId: "p1",
          projectName: "app",
          observed: [{ band: "running", count: 8, extra: "dropped" }],
        },
      ],
    });
    expect(await h.client.listWorktrees({ hostId: "new" })).toEqual({
      entries: [],
      unread: [{ projectId: "p1", projectName: "app", observed: [{ band: "running", count: 8 }] }],
    });
    expect(h.calls.map((call) => call.method)).toEqual([MetricsLinkMethod.LIST_WORKTREE_REPORT]);
  });

  it("keeps why a host didn't list a project, and treats a host that didn't say as before", async () => {
    const h = harness([descriptor("new")]);
    h.hook.call = async () => ({
      entries: [],
      unread: [
        { projectId: "p1", projectName: "app", observed: [], reason: "failed" },
        { projectId: "p2", projectName: "site", observed: [], reason: "not-loaded" },
        { projectId: "p3", projectName: "docs", observed: [] },
      ],
    });
    const { unread } = await h.client.listWorktrees({ hostId: "new" });
    expect(unread.map((project) => [project.projectId, project.reason])).toEqual([
      ["p1", "failed"],
      ["p2", "not-loaded"],
      ["p3", undefined],
    ]);
    h.hook.call = async () => ({
      entries: [],
      unread: [{ projectId: "p1", projectName: "app", observed: [], reason: "asleep" }],
    });
    await expect(h.client.listWorktrees({ hostId: "new" })).rejects.toThrow(
      "sent an invalid worktree list"
    );
  });

  it("falls back to the older list only for a host that doesn't know the report", async () => {
    const h = harness([descriptor("new")]);
    h.hook.call = async () => ({ entries: [], unread: [{ projectId: "p1" }] });
    await expect(h.client.listWorktrees({ hostId: "new" })).rejects.toThrow(
      "sent an invalid worktree list"
    );
    // A band counted twice would be summed twice.
    h.hook.call = async () => ({
      entries: [],
      unread: [
        {
          projectId: "p1",
          projectName: "app",
          observed: [
            { band: "running", count: 1 },
            { band: "running", count: 1 },
          ],
        },
      ],
    });
    await expect(h.client.listWorktrees({ hostId: "new" })).rejects.toThrow(
      "sent an invalid worktree list"
    );
    h.hook.call = async () => {
      throw Object.assign(new Error("Link closed"), { code: "DISCONNECTED" });
    };
    await expect(h.client.listWorktrees({ hostId: "new" })).rejects.toThrow("Link closed");
    expect(h.calls.map((call) => call.method)).not.toContain(MetricsLinkMethod.LIST_WORKTREES);
  });

  it("keeps each agent a host observed in a worktree, with the terminal a switch can focus", async () => {
    const h = harness([descriptor("new")]);
    h.hook.call = async () => ({
      unread: [],
      entries: [
        {
          projectId: "p1",
          projectName: "app",
          worktreeId: "/srv/app",
          name: "app",
          branch: "main",
          path: "/srv/app",
          isMainWorktree: true,
          modifiedCount: null,
          lastActivityAt: null,
          observed: { band: "needs-you", agentState: "waiting" },
          runs: [
            { terminalId: "t2", band: "needs-you", agentState: "waiting", extra: "dropped" },
            { terminalId: "t1", band: "running", agentState: "working" },
          ],
        },
      ],
    });
    const {
      entries: [entry],
    } = await h.client.listWorktrees({ hostId: "new" });
    expect(entry?.hostId).toBe("new");
    expect(entry?.runs).toEqual([
      { terminalId: "t2", band: "needs-you", agentState: "waiting" },
      { terminalId: "t1", band: "running", agentState: "working" },
    ]);
  });

  it("holds a host's attention to its notice budget and shows its names as plain text", async () => {
    const h = harness([descriptor("loud", true)]);
    h.client.start();
    const loud = await openSessionPair(dir);
    open.push(loud.host, loud.client);
    h.openSession("loud", loud.client);
    for (let i = 0; i < 8; i++) {
      await loud.host.call(MetricsLinkMethod.ATTENTION, {
        kind: "waiting",
        terminalId: `t${i}`,
        projectName: "\u202eppa",
        agentName: null,
        quiet: false,
      });
    }
    expect(h.attention).toHaveLength(6);
    expect(h.attention[0]).toMatchObject({ projectName: "ppa", agentName: null });
    h.client.dispose();
  });

  it("judges a host's waiting agent by this machine's choices, before its notice budget (#14701)", async () => {
    let policy: "silent" | "quiet" | "announce" = "silent";
    const h = harness([descriptor("loud", true)], { waitingPolicy: () => policy });
    h.client.start();
    const loud = await openSessionPair(dir);
    open.push(loud.host, loud.client);
    h.openSession("loud", loud.client);
    const attend = (terminalId: string, quiet = false) =>
      loud.host.call(MetricsLinkMethod.ATTENTION, {
        kind: "waiting",
        terminalId,
        projectName: null,
        agentName: null,
        quiet,
      });

    // Waiting alerts off here: nothing shows, and none of the host's share is spent.
    for (let i = 0; i < 8; i++) await attend(`off-${i}`);
    expect(h.attention).toEqual([]);

    policy = "quiet";
    await attend("quiet");
    policy = "announce";
    await attend("loud");
    // An older host that judged it quiet by its own hours still can't make it loud.
    await attend("host-quiet", true);
    expect(h.attention.map((e) => [e.terminalId, e.quiet])).toEqual([
      ["quiet", true],
      ["loud", false],
      ["host-quiet", true],
    ]);
    h.client.dispose();
  });

  it("gives the update gate unknown, not zero, when the host couldn't observe every agent", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    const p = await openSessionPair(dir);
    open.push(p.host, p.client);
    h.openSession("studio-01", p.client);
    h.states.set("studio-01", {
      status: "connected",
      rttMs: 3,
      handshake: { version: "1", commit: "c", protocolVersion: 1, platform: "linux", arch: "x64" },
    });
    p.host.post({
      lane: Lane.CONTROL,
      kind: ControlKind.HOST_SUMMARY,
      body: { ...summary(1, 0), agentsObserved: null, projectCount: null, worktreeCount: null },
    });
    await waitFor(() => h.emitted.length === 1);
    expect(h.client.latest("studio-01")?.agentsObserved).toBeNull();
    expect(h.client.observedAgents("studio-01")).toBeNull();
    h.client.dispose();
  });

  it("routes fleet reads and submits to the named host, or to this machine for local", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    const list = await h.client.listFleetTargets({ hostId: "studio-01" });
    expect(list.targets).toEqual([
      expect.objectContaining({ hostId: "studio-01", terminalId: "t1" }),
    ]);
    // The host's own word on completeness crosses the link unchanged.
    expect(list.complete).toBe(false);
    const writer = { source: "person", broadcast: true } as const;
    await h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "hello", writer });
    expect(h.calls.at(-1)).toEqual({
      hostId: "studio-01",
      method: MetricsLinkMethod.SUBMIT_FLEET,
      payload: { terminalId: "t1", text: "hello", opId: null, writer },
    });
    await h.client.submitFleet({
      hostId: "local",
      terminalId: "t9",
      text: "here",
      opId: "op-9",
      writer,
    });
    expect(h.local.submitFleet).toHaveBeenCalledWith(
      "t9",
      "here",
      { kind: "local" },
      "op-9",
      writer
    );
    await expect(
      h.client.submitFleet({ hostId: "nowhere", terminalId: "t1", text: "x" })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "" })
    ).rejects.toMatchObject({ code: "VALIDATION" });
    h.client.dispose();
  });

  it("asks again under the same opId when a submit's answer is lost, once the host is back", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    let attempts = 0;
    h.hook.call = async () => {
      attempts += 1;
      if (attempts === 1) {
        // The link dropped after the request went out: the host may have run it.
        h.hook.down.add("studio-01");
        setTimeout(() => {
          h.hook.down.delete("studio-01");
          h.openSession("studio-01", {
            on: () => () => {},
            registerCallHandler: () => {},
            onClose: () => () => {},
          } as unknown as LinkSession);
        }, 10);
        throw Object.assign(new Error("Link closed"), { code: "OUTCOME_UNKNOWN" });
      }
      return null;
    };
    await h.client.submitFleet({
      hostId: "studio-01",
      terminalId: "t1",
      text: "hello",
      opId: "op-1",
    });
    const submits = h.calls.filter((c) => c.method === MetricsLinkMethod.SUBMIT_FLEET);
    expect(submits.map((c) => c.payload)).toEqual([
      { terminalId: "t1", text: "hello", opId: "op-1" },
      { terminalId: "t1", text: "hello", opId: "op-1" },
    ]);
    h.client.dispose();
  });

  it("keeps the outcome unknown when the re-ask fails on this side of the link", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    let attempts = 0;
    h.hook.call = async () => {
      attempts += 1;
      if (attempts === 1) {
        h.hook.down.add("studio-01");
        setTimeout(() => {
          h.hook.down.delete("studio-01");
          h.openSession("studio-01", {
            on: () => () => {},
            registerCallHandler: () => {},
            onClose: () => () => {},
          } as unknown as LinkSession);
        }, 10);
        throw Object.assign(new Error("Link closed"), { code: "OUTCOME_UNKNOWN" });
      }
      // A full send queue never reached the host: it says nothing about the first send.
      throw Object.assign(new Error("Link send queue is full"), { code: "RATE_LIMITED" });
    };
    await expect(
      h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "x", opId: "op-4" })
    ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(attempts).toBe(2);
    h.client.dispose();
  });

  it("reports the outcome unknown when the host doesn't come back, and never re-asks without an opId", async () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    h.hook.call = async () => {
      h.hook.down.add("studio-01");
      throw Object.assign(new Error("Link closed"), { code: "OUTCOME_UNKNOWN" });
    };
    await expect(
      h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "x", opId: "op-2" })
    ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    h.hook.down.delete("studio-01");
    h.calls.length = 0;
    await expect(
      h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "x" })
    ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(h.calls).toHaveLength(1);
    // A refusal is an answer: it is not asked again.
    h.hook.down.delete("studio-01");
    h.calls.length = 0;
    h.hook.call = async () => {
      throw Object.assign(new Error("driven"), { code: "DRIVEN_ELSEWHERE" });
    };
    await expect(
      h.client.submitFleet({ hostId: "studio-01", terminalId: "t1", text: "x", opId: "op-3" })
    ).rejects.toMatchObject({ code: "DRIVEN_ELSEWHERE" });
    expect(h.calls).toHaveLength(1);
    h.client.dispose();
  });

  it("tells summary listeners of each recorded summary without dialling anything (#14463)", () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    const heard: string[] = [];
    const off = h.client.onSummary((hostId) => heard.push(hostId));
    const offThrowing = h.client.onSummary(() => {
      throw new Error("listener broke");
    });
    h.client.record("studio-01", summary(1));
    offThrowing();
    off();
    h.client.record("studio-01", summary(2));
    expect(heard).toEqual(["studio-01"]);
    expect(h.client.latest("studio-01")?.sampledAt).toBe(2);
    expect(h.connect).not.toHaveBeenCalled();
    h.client.dispose();
  });

  it("keeps no host's usage while tracking is off, and drops what it held when turned off (#17981)", () => {
    let tracking = true;
    const h = harness([descriptor("studio-01")], { agentUsageTracking: () => tracking });
    h.client.start();
    const reading = {
      agentId: "codex" as const,
      accountNames: ["Work"],
      isDefault: false,
      windowDurationMins: 300,
      usedPercent: 40,
      resetsAt: null,
      observedAt: 1,
    };
    h.client.record("studio-01", { ...summary(0), agentUsage: [reading] });
    h.client.record("studio-01", { ...summary(1), agentUsage: [reading] });
    const held = h.client.latest("studio-01")!;
    expect(held.agentUsage).toEqual([reading]);

    tracking = false;
    h.client.forgetAgentUsage();
    expect(h.client.latest("studio-01")).toBe(held);
    expect(held).not.toHaveProperty("agentUsage");
    // Every summary held, not only the newest.
    expect(h.client.getSnapshots()[0]!.history).toHaveLength(2);
    expect(h.client.getSnapshots()[0]!.history.some((s) => "agentUsage" in s)).toBe(false);
    // A host from before the switch keeps sending it; none of it is kept or passed on.
    h.client.record("studio-01", { ...summary(2), agentUsage: [reading] });
    expect(h.client.latest("studio-01")).not.toHaveProperty("agentUsage");
    expect(
      h.client
        .getSnapshots()
        .flatMap((s) => s.history)
        .some((s) => "agentUsage" in s)
    ).toBe(false);
    const last = h.emitted.at(-1) as { summary?: object };
    expect(last.summary).not.toHaveProperty("agentUsage");

    tracking = true;
    h.client.record("studio-01", { ...summary(3), agentUsage: [reading] });
    expect(h.client.latest("studio-01")?.agentUsage).toEqual([reading]);
    h.client.dispose();
  });

  it("forgets a host's history ahead of the host list, and still drops a later address change", () => {
    const h = harness([descriptor("studio-01"), descriptor("studio-02")]);
    h.client.start();
    h.client.record("studio-01", summary(1));
    h.client.record("studio-02", summary(2));

    h.client.forgetHistory("studio-01");
    expect(h.client.latest("studio-01")).toBeNull();
    expect(h.client.getSnapshots().map((s) => s.hostId)).toEqual(["studio-02"]);

    // Recorded between the forget and the list's change, then dropped by it.
    h.client.record("studio-01", summary(3));
    h.setHosts([
      { ...descriptor("studio-01"), connection: { kind: "ssh", target: "elsewhere" } },
      descriptor("studio-02"),
    ]);
    expect(h.client.latest("studio-01")).toBeNull();
    expect(h.client.latest("studio-02")?.sampledAt).toBe(2);
    h.client.dispose();
  });

  it("drops a host's history when its SSH target changes to another machine", () => {
    const h = harness([descriptor("studio-01")]);
    h.client.start();
    h.client.record("studio-01", summary(1));
    h.setHosts([{ ...descriptor("studio-01"), name: "renamed" }]);
    expect(h.client.latest("studio-01")?.sampledAt).toBe(1);
    h.setHosts([{ ...descriptor("studio-01"), connection: { kind: "ssh", target: "elsewhere" } }]);
    expect(h.client.latest("studio-01")).toBeNull();
    // Notifications are off: nothing here dials it, before or after.
    expect(h.connect).not.toHaveBeenCalled();
    h.client.dispose();
  });
});

describe("HostMetricsClient agent stops (#17933)", () => {
  /** A link whose clocks the test sets: when it started, and when each ping of ours went. */
  function fakeLink(startedAt: ElapsedStamp) {
    const handlers = new Map<string, (payload: unknown) => unknown>();
    const closers: Array<() => void> = [];
    const pings = new Map<number, ElapsedStamp>();
    const link = {
      isOpen: true,
      startedAt,
      pingSentAt: (nonce: number) => pings.get(nonce) ?? null,
      on: () => () => {},
      registerCallHandler(
        method: string,
        schema: { parse(value: unknown): unknown },
        handler: (payload: unknown) => unknown
      ) {
        handlers.set(method, (payload) => handler(schema.parse(payload)));
        return () => handlers.delete(method);
      },
      onClose(listener: () => void) {
        closers.push(listener);
        return () => {};
      },
    };
    const send = (payload: Partial<AgentStopChangePayload> & { terminalId: string }) =>
      handlers.get(MetricsLinkMethod.AGENT_STOP_CHANGED)!({
        projectId: "p1",
        stopped: true,
        state: "completed",
        seenAt: 123,
        ageMs: 0,
        afterPing: null,
        ...payload,
      });
    return {
      session: link as unknown as LinkSession,
      pings,
      stop: send,
      takeBack: (terminalId: string, extra: Partial<AgentStopChangePayload> = {}) =>
        send({ terminalId, stopped: false, state: null, ...extra }),
      close() {
        link.isOpen = false;
        for (const closer of closers) closer();
      },
    };
  }

  const at = (ms: number): ElapsedStamp => ({ wall: 1_000_000 + ms, mono: ms });

  function setup() {
    let now = at(0);
    const h = harness([descriptor("studio"), descriptor("lab")], { clock: () => now });
    h.client.start();
    const heard: Array<[string, HeardAgentStop]> = [];
    const off = h.client.onAgentStopChanges((hostId, change) => heard.push([hostId, change]));
    return {
      h,
      heard,
      off,
      setNow: (ms: number) => (now = at(ms)),
    };
  }

  it("passes on a stop it can date within the bound by the ping the host names", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    link.pings.set(3, at(10_000));
    setNow(12_000);
    link.stop({ terminalId: "t1", afterPing: 3, ageMs: 500 });
    // Dated by the host's age and the time since ping 3 left: just at the bound, still taken.
    setNow(10_000 + HOST_STOP_MAX_AGE_MS - 500);
    link.stop({ terminalId: "t2", afterPing: 3, ageMs: 500 });
    expect(heard).toEqual([
      ["studio", { terminalId: "t1", stopped: true }],
      ["studio", { terminalId: "t2", stopped: true }],
    ]);
    // Nothing of it reached a person.
    expect(h.attention).toEqual([]);
    h.client.dispose();
  });

  it("drops a stop that could be older than the bound, or that it can't date at all", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    link.pings.set(3, at(10_000));
    // Held in a stalled link: the ping it names left long ago, however recent a later one.
    setNow(10_000 + HOST_STOP_MAX_AGE_MS + 1);
    link.pings.set(4, at(10_000 + HOST_STOP_MAX_AGE_MS));
    link.stop({ terminalId: "t1", afterPing: 3 });
    // The host saw it long before it posted.
    setNow(11_000);
    link.stop({ terminalId: "t2", afterPing: 3, ageMs: HOST_STOP_MAX_AGE_MS });
    // A ping this link never sent or no longer remembers.
    link.stop({ terminalId: "t3", afterPing: 99 });
    expect(heard).toEqual([]);
    h.client.dispose();
  });

  it("counts time on either clock, whichever says more has passed", () => {
    const { h, heard } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    // Asleep since the ping went: the monotonic clock stood still, the wall clock didn't.
    link.pings.set(1, { wall: 1_000_000 - HOST_STOP_MAX_AGE_MS - 1, mono: 0 });
    link.stop({ terminalId: "t1", afterPing: 1 });
    expect(heard).toEqual([]);
    h.client.dispose();
  });

  it("dates a stop sent before the host had a ping by the link's own start", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(50_000));
    h.openSession("studio", link.session);
    setNow(52_000);
    link.stop({ terminalId: "t1" });
    setNow(50_000 + HOST_STOP_MAX_AGE_MS + 1);
    link.stop({ terminalId: "t2" });
    expect(heard.map(([, change]) => change.terminalId)).toEqual(["t1"]);
    h.client.dispose();
  });

  it("passes on a stop taken back only for one it passed on, however old the word", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    setNow(1_000);
    link.stop({ terminalId: "t1" });
    // A take-back is never late: it can only stop a push.
    link.takeBack("t1", { ageMs: HOST_STOP_MAX_AGE_MS * 10, afterPing: 99 });
    // Never passed on: dropped as too old, so there's nothing to take back.
    link.stop({ terminalId: "t2", ageMs: HOST_STOP_MAX_AGE_MS });
    link.takeBack("t2");
    link.takeBack("t3");
    expect(heard).toEqual([
      ["studio", { terminalId: "t1", stopped: true }],
      ["studio", { terminalId: "t1", stopped: false }],
    ]);
    h.client.dispose();
  });

  it("takes back every stop a link passed on when it ends, but not one a newer link took", () => {
    const { h, heard, setNow } = setup();
    const first = fakeLink(at(0));
    const lab = fakeLink(at(0));
    h.openSession("studio", first.session);
    h.openSession("lab", lab.session);
    setNow(1_000);
    first.stop({ terminalId: "t1" });
    first.stop({ terminalId: "t2" });
    lab.stop({ terminalId: "t1" });
    // The host's new link reports t2 again before the old one's end is heard.
    const second = fakeLink(at(1_000));
    h.openSession("studio", second.session);
    second.stop({ terminalId: "t2" });
    heard.length = 0;

    first.close();
    expect(heard).toEqual([["studio", { terminalId: "t1", stopped: false }]]);
    // Once ended, a late frame on it passes nothing on.
    first.stop({ terminalId: "t3" });
    second.close();
    expect(heard).toEqual([
      ["studio", { terminalId: "t1", stopped: false }],
      ["studio", { terminalId: "t2", stopped: false }],
    ]);
    h.client.dispose();
  });

  it("keeps only the newest stops to take back, taking back each it lets go", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    setNow(1_000);
    for (let index = 0; index <= MAX_LIVE_STOPS_PER_HOST; index += 1) {
      link.stop({ terminalId: `t${index}` });
    }
    expect(heard.at(-2)).toEqual(["studio", { terminalId: "t0", stopped: false }]);
    // Heard again, the oldest is the newest now.
    link.stop({ terminalId: "t0" });
    expect(heard.at(-2)).toEqual(["studio", { terminalId: "t1", stopped: false }]);
    heard.length = 0;
    link.close();
    const takenBack = heard.map(([, change]) => change.terminalId);
    expect(takenBack).toHaveLength(MAX_LIVE_STOPS_PER_HOST);
    expect(takenBack).not.toContain("t1");
    expect(takenBack.at(-1)).toBe("t0");
    h.client.dispose();
  });

  it("keeps what it passed on while anyone listens, and holds nothing once no one does", () => {
    const { h, heard, off, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    const other: Array<[string, HeardAgentStop]> = [];
    const offOther = h.client.onAgentStopChanges((hostId, change) => other.push([hostId, change]));
    setNow(1_000);
    link.stop({ terminalId: "t1" });
    // One listener leaving leaves the other's stops to take back.
    offOther();
    link.takeBack("t1");
    link.stop({ terminalId: "t2" });
    off();
    link.stop({ terminalId: "t3" });
    const later: Array<[string, HeardAgentStop]> = [];
    h.client.onAgentStopChanges((hostId, change) => later.push([hostId, change]));
    // The stop heard before the last listener left is no one's to take back now.
    link.close();
    expect(heard).toEqual([
      ["studio", { terminalId: "t1", stopped: true }],
      ["studio", { terminalId: "t1", stopped: false }],
      ["studio", { terminalId: "t2", stopped: true }],
    ]);
    expect(other).toEqual([["studio", { terminalId: "t1", stopped: true }]]);
    expect(later).toEqual([]);
    h.client.dispose();
  });

  it("tells every listener though one throws, and nothing once disposed", () => {
    const { h, heard, setNow } = setup();
    const link = fakeLink(at(0));
    h.openSession("studio", link.session);
    h.client.onAgentStopChanges(() => {
      throw new Error("listener broke");
    });
    const after: Array<[string, HeardAgentStop]> = [];
    h.client.onAgentStopChanges((hostId, change) => after.push([hostId, change]));
    setNow(1_000);
    link.stop({ terminalId: "t1" });
    expect(heard).toHaveLength(1);
    expect(after).toEqual([["studio", { terminalId: "t1", stopped: true }]]);

    h.client.dispose();
    link.stop({ terminalId: "t2" });
    link.close();
    expect(heard).toHaveLength(1);
    expect(after).toHaveLength(1);
  });

  it("hears a host's stops over a real link, as the host sends them", async () => {
    const h = harness([descriptor("studio")]);
    h.client.start();
    const studio = await openSessionPair(dir);
    open.push(studio.host, studio.client);
    h.openSession("studio", studio.client);
    const heard: Array<[string, HeardAgentStop]> = [];
    h.client.onAgentStopChanges((hostId, change) => heard.push([hostId, change]));
    const stop = { terminalId: "t1", projectId: null, seenAt: 1, ageMs: 0, afterPing: null };
    // A stopped state a later host adds is still a stop, never refused.
    await studio.host.call(MetricsLinkMethod.AGENT_STOP_CHANGED, {
      ...stop,
      stopped: true,
      state: "a state from a later build",
    });
    await studio.host.call(MetricsLinkMethod.AGENT_STOP_CHANGED, {
      ...stop,
      stopped: false,
      state: null,
    });
    expect(heard).toEqual([
      ["studio", { terminalId: "t1", stopped: true }],
      ["studio", { terminalId: "t1", stopped: false }],
    ]);
    // What no host sends is refused, never read as a stop.
    for (const bad of [
      { ...stop, stopped: true, state: "exited", ageMs: -1 },
      { ...stop, stopped: true, state: "exited", afterPing: "3" },
      { ...stop, stopped: true, state: "exited", afterPing: 1.5 },
      { ...stop, state: "exited" },
    ]) {
      await expect(
        studio.host.call(MetricsLinkMethod.AGENT_STOP_CHANGED, bad)
      ).rejects.toMatchObject({ code: "VALIDATION" });
    }
    expect(heard).toHaveLength(2);
    expect(h.connect).not.toHaveBeenCalled();
    h.client.dispose();
  });
});
