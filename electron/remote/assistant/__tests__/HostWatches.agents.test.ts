import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostWatchArgs } from "../../../../shared/types/hostControl.js";
import type {
  AgentDirectory,
  AgentDirectoryLiveEntry,
} from "../../../../shared/types/agentDirectory.js";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import { AGENT_DIRECTORY_ENTRIES_MAX } from "../../../../shared/types/agentDirectory.js";
import { NOTIFY_TARGET_SETTLE_MS } from "../../../../shared/types/terminalNotify.js";
import type { LaneWake } from "../../../services/mcp-server/terminalNotify.js";
import { formatHostWatchLine } from "../../../services/mcp-server/noticeFormat.js";
import type { AgentWaitingHeard, AgentWaitingListener } from "../../metrics/agentWaiting.js";
import type { ObservedHost, OpenRun } from "../HostCallRuntime.js";
import { HostWatches, type AgentWatchRead, type HostWatchListener } from "../HostWatches.js";

const RUN: OpenRun = {
  projectId: "global",
  slot: 0,
  sessionId: "a",
  terminalId: "t-assistant",
  launchGeneration: 1,
};

const CONNECTED = { status: "connected", rttMs: 9 } as ObservedHost["connection"];

function host(hostId: string, name: string, connected = true): ObservedHost {
  return {
    hostId,
    name,
    connection: connected ? CONNECTED : { status: "disconnected" },
    lastSeenAt: null,
    summary: null,
  };
}

function waiting(
  terminalId: string,
  overrides: Partial<AgentDirectoryLiveEntry> & { projectId?: string } = {}
): AgentDirectoryLiveEntry {
  const { projectId = "proj-1", ...rest } = overrides;
  return {
    state: "live",
    role: "worker",
    subject: {
      hostId: "local",
      scope: { kind: "project", projectId },
      terminalId,
      incarnation: 3,
    },
    agentId: "claude",
    agentState: "waiting",
    waitingReason: "approval",
    since: 1_000,
    label: null,
    attached: null,
    handback: null,
    ...rest,
  };
}

function directory(entries: AgentDirectoryLiveEntry[], coverage: "ok" | "stale" = "ok") {
  return { coverage, observedAt: 1, complete: true, omitted: 0, entries } as AgentDirectory;
}

function heard(terminalId: string, overrides: Partial<AgentWaitingHeard> = {}): AgentWaitingHeard {
  return {
    source: "event",
    terminalId,
    projectId: "proj-1",
    worktreeId: "/work/app",
    incarnation: 3,
    agentIncarnation: 0,
    waitingReason: "approval",
    refined: false,
    seenAt: 5_000,
    ...overrides,
  };
}

describe("HostWatches on agents starting to wait (#16188)", () => {
  let now: number;
  let hosts: ObservedHost[];
  let control: Set<string>;
  /** The launch generations of the runs alive now. */
  let live: Set<number>;
  let listener: AgentWaitingListener | null;
  let hostListener: HostWatchListener | null;
  let agentSubscriptions: number;
  let linkSubscriptions: number;
  let reads: Map<string, AgentWatchRead | Promise<AgentWatchRead>>;
  let queued: LaneWake[];
  let ids: number;
  let watches: HostWatches;

  const make = () =>
    new HostWatches({
      hosts: () => hosts,
      controlOn: (hostId) => hostId === "local" || control.has(hostId),
      stillRunning: (run) => live.has(run.launchGeneration),
      observe: (next) => {
        hostListener = next;
        linkSubscriptions += 1;
        return () => {
          hostListener = null;
          linkSubscriptions -= 1;
        };
      },
      observeAgents: (next) => {
        listener = next;
        agentSubscriptions += 1;
        return () => {
          listener = null;
          agentSubscriptions -= 1;
        };
      },
      readAgents: async (hostId) => (await reads.get(hostId)) ?? { status: "unread" },
      localName: () => "this Mac",
      queueNotice: (_lane, wake) => queued.push(wake),
      now: () => now,
      newId: () => `id-${++ids}`,
    });

  const arm = (args: Partial<HostWatchArgs> = {}) =>
    watches.armAgents(RUN, { operation: "arm", agentsWaiting: true, ...args });

  /** Lets the reads a test just finished land, with no timer moved. */
  const settleReads = async () => {
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  };

  const advance = (ms: number) => {
    now += ms;
    vi.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = Date.parse("2026-11-03T10:00:00Z");
    hosts = [host("studio", "studio-01")];
    control = new Set(["studio"]);
    live = new Set([RUN.launchGeneration]);
    listener = null;
    hostListener = null;
    agentSubscriptions = 0;
    linkSubscriptions = 0;
    reads = new Map<string, AgentWatchRead>([
      ["local", { status: "read", directory: directory([]), waitingEvents: true }],
      ["studio", { status: "read", directory: directory([]), waitingEvents: true }],
    ]);
    queued = [];
    ids = 0;
    watches = make();
  });

  afterEach(() => {
    watches.dispose();
    vi.useRealTimers();
  });

  it("listens to no agent until one is armed, and to nothing once it fires", async () => {
    await expect(
      watches.armAgents(RUN, { operation: "arm", hostId: "studio", connection: "disconnected" })
    ).resolves.toMatchObject({ outcome: "unsupported" });
    expect(
      watches.run(RUN, { operation: "arm", hostId: "studio", connection: "disconnected" })
    ).toMatchObject({ armed: true });
    expect(agentSubscriptions).toBe(0);

    const result = await arm();
    expect(result).toMatchObject({ outcome: "ok", armed: true });
    expect(result.watches[0]).toMatchObject({ hostId: null, hostName: null, status: "armed" });
    expect(agentSubscriptions).toBe(1);

    listener?.("studio", heard("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
    expect(agentSubscriptions).toBe(0);
    // The link watch still holds its own listener and timer.
    expect(linkSubscriptions).toBe(1);
    watches.endSession("a");
    expect(watches.isActive()).toBe(false);
  });

  it("names who already waits for the reasons asked, and how each host is heard", async () => {
    hosts = [
      host("studio", "studio-01"),
      host("old", "old-box"),
      host("shy", "shy-box"),
      host("down", "down-box", false),
      host("mute", "mute-box"),
      host("off", "off-box"),
    ];
    control = new Set(["studio", "old", "shy", "down", "mute"]);
    reads.set("local", {
      status: "read",
      waitingEvents: true,
      directory: directory([
        waiting("t-local"),
        // The arming run's own pane is never named to it.
        waiting(RUN.terminalId, { role: "assistant" }),
        // The fallback reason and a working agent are not what it asked for.
        waiting("t-prompt", { waitingReason: "prompt" }),
        waiting("t-busy", { agentState: "working", waitingReason: null }),
      ]),
    });
    reads.set("studio", {
      status: "read",
      waitingEvents: true,
      directory: directory([
        waiting("t-q", {
          waitingReason: "question",
          subject: {
            hostId: "studio",
            scope: { kind: "project", projectId: "proj-2" },
            terminalId: "t-q",
            incarnation: 7,
          },
        }),
      ]),
    });
    reads.set("old", { status: "read", directory: directory([]), waitingEvents: false });
    reads.set("shy", { status: "refused" });
    reads.set("down", { status: "link-down" });
    reads.set("mute", { status: "unread" });

    const result = await arm();
    expect(result.agents?.matches).toEqual([
      expect.objectContaining({ hostId: "local", terminalId: "t-local", incarnation: 3 }),
      expect.objectContaining({
        hostId: "studio",
        projectId: "proj-2",
        terminalId: "t-q",
        incarnation: 7,
        agentIncarnation: null,
        waitingReason: "question",
        seenAt: 1_000,
      }),
    ]);
    expect(result.agents?.hosts).toEqual([
      { hostId: "local", name: "this Mac", hears: "events" },
      { hostId: "studio", name: "studio-01", hears: "events" },
      { hostId: "old", name: "old-box", hears: "older-host" },
      { hostId: "shy", name: "shy-box", hears: "host-refused" },
      { hostId: "down", name: "down-box", hears: "link-down" },
      { hostId: "mute", name: "mute-box", hears: "unread" },
    ]);
    // It armed all the same, and no notice comes for those already waiting.
    expect(result.armed).toBe(true);
    advance(NOTIFY_TARGET_SETTLE_MS * 2);
    expect(queued).toHaveLength(0);
    // The next agent to start waiting is told, while those still wait.
    listener?.("studio", heard("t-new"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual(["t-new"]);
  });

  it("names nobody from a directory read before, or a host switched off while it was read", async () => {
    reads.set("local", {
      status: "read",
      directory: directory([waiting("t-old")], "stale"),
      waitingEvents: true,
    });
    let finish!: (read: AgentWatchRead) => void;
    reads.set(
      "studio",
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const pending = arm();
    await Promise.resolve();
    control.delete("studio");
    finish({
      status: "read",
      directory: directory([waiting("t-remote")]),
      waitingEvents: true,
    });
    const result = await pending;
    expect(result.agents?.matches).toEqual([]);
    expect(result.agents?.hosts.map((entry) => entry.hostId)).toEqual(["local"]);
  });

  it("hears a wait that starts while the arm still reads", async () => {
    let finish!: (read: AgentWatchRead) => void;
    reads.set(
      "studio",
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const pending = arm();
    await Promise.resolve();
    expect(listener).not.toBeNull();
    listener?.("studio", heard("t-1"));
    finish({ status: "read", directory: directory([]), waitingEvents: true });
    await pending;
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
  });

  it("reports a prompt that becomes an approval as the approval, once the settle ends", async () => {
    await arm({ note: "cover approvals" });
    listener?.("studio", heard("t-1", { waitingReason: "prompt" }));
    advance(NOTIFY_TARGET_SETTLE_MS * 3);
    // The fallback reason alone is not what it waits for.
    expect(queued).toHaveLength(0);

    listener?.("studio", heard("t-1", { waitingReason: "approval", refined: true, seenAt: 6_000 }));
    advance(NOTIFY_TARGET_SETTLE_MS - 1);
    expect(queued).toHaveLength(0);
    advance(1);
    expect(queued).toHaveLength(1);
    const notice = queued[0]!.hostWatch!;
    expect(notice.agents?.seen).toEqual([
      expect.objectContaining({
        hostId: "studio",
        hostName: "studio-01",
        terminalId: "t-1",
        waitingReason: "approval",
        seenAt: 6_000,
      }),
    ]);
    const line = formatHostWatchLine(notice);
    expect(line).toContain('terminal t-1 on host "studio-01"');
    expect(line).toContain("waiting on an approval");
    expect(line).toContain("by that host's clock");
    expect(line).toContain('Your note: "cover approvals"');
    expect(line).toMatch(/through host\.call/);
    expect(watches.run(RUN, { operation: "list" }).watches[0]).toMatchObject({ status: "fired" });
  });

  it("hears a folder-trust prompt with the default reasons, naming it on arm and in the notice (#18170)", async () => {
    reads.set("studio", {
      status: "read",
      waitingEvents: true,
      directory: directory([waiting("t-trust", { approvalKind: "trust" }), waiting("t-tool")]),
    });
    const result = await arm();
    const matched = result.agents?.matches ?? [];
    expect(matched.find((agent) => agent.terminalId === "t-trust")).toMatchObject({
      waitingReason: "approval",
      approvalKind: "trust",
    });
    expect(matched.find((agent) => agent.terminalId === "t-tool")).not.toHaveProperty(
      "approvalKind"
    );

    listener?.("studio", heard("t-new", { waitingReason: "approval", approvalKind: "trust" }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.hostWatch!.agents?.seen).toEqual([
      expect.objectContaining({ terminalId: "t-new", approvalKind: "trust" }),
    ]);
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toContain(
      "waiting on its CLI's folder-trust prompt"
    );
  });

  it("reports the selector each agent last showed inside the settle, trust or not (#18170)", async () => {
    await arm();
    listener?.("studio", heard("t-1", { waitingReason: "approval", approvalKind: "trust" }));
    listener?.("studio", heard("t-1", { waitingReason: "approval", refined: true }));
    listener?.("studio", heard("t-2", { waitingReason: "approval" }));
    listener?.(
      "studio",
      heard("t-2", { waitingReason: "approval", approvalKind: "trust", refined: true })
    );
    advance(NOTIFY_TARGET_SETTLE_MS);
    const seen = queued[0]!.hostWatch!.agents?.seen ?? [];
    expect(seen.find((agent) => agent.terminalId === "t-1")).not.toHaveProperty("approvalKind");
    expect(seen.find((agent) => agent.terminalId === "t-2")).toMatchObject({
      approvalKind: "trust",
    });
  });

  it("puts every wait that lands in one settle in one notice, each with its latest reason", async () => {
    await arm();
    listener?.("studio", heard("t-1", { waitingReason: "question" }));
    advance(500);
    listener?.("local", heard("t-2", { waitingReason: "approval" }));
    // One the settle holds turns into a reason it doesn't watch, and drops out.
    listener?.("studio", heard("t-3", { waitingReason: "approval" }));
    listener?.("studio", heard("t-3", { waitingReason: "prompt", refined: true }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual([
      "t-1",
      "t-2",
    ]);
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toContain("2 agents start waiting");
  });

  it("keeps watching when the settle ends on nothing it asked for", async () => {
    await arm();
    listener?.("studio", heard("t-1", { waitingReason: "question" }));
    listener?.("studio", heard("t-1", { waitingReason: "prompt", refined: true }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    expect(watches.run(RUN, { operation: "list" }).watches[0]).toMatchObject({ status: "armed" });
    listener?.("studio", heard("t-2"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
  });

  it("hears only the host and project it was armed on, and never its own pane", async () => {
    await arm({ hostId: "studio", projectId: "proj-1", waitingReasons: ["approval", "error"] });
    listener?.("local", heard("t-local"));
    listener?.("studio", heard("t-other", { projectId: "proj-9" }));
    listener?.("studio", heard("t-error", { waitingReason: "error" }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual([
      "t-error",
    ]);

    queued = [];
    await watches.armAgents(RUN, { operation: "arm", agentsWaiting: true, hostId: "local" });
    listener?.("local", heard(RUN.terminalId));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    listener?.("local", heard("t-worker"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toContain(
      "terminal t-worker on this machine"
    );
  });

  it("hears an older host's attention only for any reason, and never a host that sends its own", async () => {
    hosts = [host("studio", "studio-01"), host("old", "old-box")];
    control = new Set(["studio", "old"]);
    reads.set("old", { status: "unsupported" });
    const legacy = (terminalId: string) =>
      heard(terminalId, {
        source: "attention",
        waitingReason: null,
        incarnation: null,
        agentIncarnation: null,
        worktreeId: null,
        seenAt: null,
      });

    const filtered = await arm();
    expect(filtered.agents?.hosts).toContainEqual({
      hostId: "old",
      name: "old-box",
      hears: "older-host",
    });
    listener?.("old", legacy("t-old"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    watches.run(RUN, { operation: "cancel", watchId: filtered.watches[0]!.watchId });

    const any = await arm({ waitingReasons: ["any"] });
    expect(any.watches[0]!.condition.agentsWaiting).toEqual({
      waitingReasons: ["any"],
      projectId: null,
    });
    expect(any.agents?.hosts).toContainEqual({
      hostId: "old",
      name: "old-box",
      hears: "attention",
    });
    // A host that sends its own waits is heard once, not again through the person's notice.
    listener?.("studio", legacy("t-new"));
    listener?.("old", legacy("t-old"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    const seen = queued[0]!.hostWatch!.agents!.seen;
    expect(seen.map((agent) => agent.terminalId)).toEqual(["t-old"]);
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toMatch(
      /t-old on host "old-box" \(project proj-1\) waiting\./
    );
  });

  it("holds an older host's attention while its read runs, and lets go of it once it's newer", async () => {
    hosts = [host("old", "old-box"), host("slow", "slow-box")];
    control = new Set(["old", "slow"]);
    let finishOld!: (read: AgentWatchRead) => void;
    let finishSlow!: (read: AgentWatchRead) => void;
    reads.set(
      "old",
      new Promise((resolve) => {
        finishOld = resolve;
      })
    );
    reads.set(
      "slow",
      new Promise((resolve) => {
        finishSlow = resolve;
      })
    );
    const legacy = (terminalId: string) =>
      heard(terminalId, {
        source: "attention",
        waitingReason: null,
        incarnation: null,
        agentIncarnation: null,
        worktreeId: null,
        seenAt: null,
      });
    const pending = arm({ waitingReasons: ["any"] });
    // It arrives before the host's own read says what it is, and another host is still slow.
    listener?.("old", legacy("t-early"));
    finishOld({ status: "unsupported" });
    await settleReads();
    listener?.("old", legacy("t-later"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual([
      "t-early",
      "t-later",
    ]);
    finishSlow({ status: "read", directory: directory([]), waitingEvents: true });
    await pending;

    // Armed again on the same watch: each read of a host says what it is now.
    queued = [];
    reads.set("old", { status: "unsupported" });
    reads.set("slow", { status: "read", directory: directory([]), waitingEvents: true });
    const second = await arm({ waitingReasons: ["any"] });
    reads.set("old", { status: "read", directory: directory([]), waitingEvents: true });
    const again = await arm({ waitingReasons: ["any"] });
    expect(again.watches[0]!.watchId).toBe(second.watches[0]!.watchId);
    expect(again.agents?.hosts).toContainEqual({ hostId: "old", name: "old-box", hears: "events" });
    listener?.("old", legacy("t-attention"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    // And the person's notice never replaces the host's own, fuller one.
    reads.set("old", { status: "unsupported" });
    await arm({ waitingReasons: ["any"] });
    listener?.("old", heard("t-both", { agentIncarnation: 4 }));
    listener?.("old", legacy("t-both"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents?.seen).toEqual([
      expect.objectContaining({
        terminalId: "t-both",
        waitingReason: "approval",
        agentIncarnation: 4,
      }),
    ]);
  });

  it("classifies a host by its own latest read, whatever another arm of the watch read", async () => {
    hosts = [host("old", "old-box")];
    control = new Set(["old"]);
    let finishOld!: (read: AgentWatchRead) => void;
    reads.set(
      "old",
      new Promise((resolve) => {
        finishOld = resolve;
      })
    );
    const first = arm({ waitingReasons: ["any"] });
    // Switched off, a second arm of the same watch reads only this machine.
    control.delete("old");
    await arm({ waitingReasons: ["any"] });
    control.add("old");
    finishOld({ status: "unsupported" });
    await first;
    listener?.(
      "old",
      heard("t-old", {
        source: "attention",
        waitingReason: null,
        incarnation: null,
        agentIncarnation: null,
        worktreeId: null,
        seenAt: null,
      })
    );
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual(["t-old"]);
  });

  it("counts an agent once when it moves from those counted to those kept", async () => {
    await arm();
    for (let index = 0; index < 256; index += 1) listener?.("studio", heard(`t-${index}`));
    listener?.("studio", heard("t-x"));
    // A slot opens, and the one only counted is seen again.
    listener?.("studio", heard("t-0", { waitingReason: "prompt", refined: true }));
    listener?.("studio", heard("t-x", { waitingReason: "question", refined: true }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[0]!.hostWatch!.agents).toMatchObject({ omitted: 0 });
    expect(queued[0]!.hostWatch!.agents!.seen).toHaveLength(256);
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toContain("saw 256 agents start waiting");
  });

  it("is lost with its one host's control, and on every host stops hearing the one switched off", async () => {
    const scoped = await arm({ hostId: "studio" });
    expect(scoped.watches[0]).toMatchObject({ hostId: "studio", hostName: "studio-01" });
    control.delete("studio");
    hostListener?.changed();
    expect(queued[0]!.hostWatch).toMatchObject({ event: "lost", lostReason: "control-off" });
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toMatch(/assistant control/);

    queued = [];
    control.add("studio");
    await arm();
    control.delete("studio");
    listener?.("studio", heard("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
  });

  it("types nothing a host showed once its control is turned off before the line goes", async () => {
    await arm();
    listener?.("studio", heard("t-1"));
    listener?.("local", heard("t-2"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    const wake = queued[0]!;
    control.delete("studio");
    expect(wake.recheck()).toEqual({ kind: "ready" });
    expect(wake.hostWatch!.agents?.seen.map((agent) => agent.terminalId)).toEqual(["t-2"]);

    queued = [];
    control.add("studio");
    await arm();
    listener?.("studio", heard("t-3"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    control.delete("studio");
    expect(queued[0]!.recheck()).toEqual({ kind: "unavailable", reason: "control-off" });
  });

  it("expires with a notice, and keeps one watch per scope and condition", async () => {
    const first = await arm({ expiresInSeconds: 60 });
    const again = await arm({ expiresInSeconds: 60 });
    expect(again.detail).toMatch(/already armed/);
    expect(again.watches[0]!.watchId).toBe(first.watches[0]!.watchId);
    const other = await arm({ waitingReasons: ["question", "approval", "question"] });
    expect(other.watches[0]!.watchId).toBe(first.watches[0]!.watchId);

    advance(60_000);
    expect(queued[0]!.hostWatch).toMatchObject({ event: "expired" });
    expect(formatHostWatchLine(queued[0]!.hostWatch!)).toMatch(
      /watch hw-id-1 on every host you control expired without seeing an agent start waiting on an approval or a question/
    );
    expect(watches.isActive()).toBe(false);
  });

  it("refuses an unknown host, one with control off, and a Shell that can't hear agents", async () => {
    await expect(arm({ hostId: "nope" })).resolves.toMatchObject({ outcome: "not_found" });
    control.clear();
    await expect(arm({ hostId: "studio" })).resolves.toMatchObject({ outcome: "opted_out" });
    const deaf = new HostWatches({
      hosts: () => hosts,
      controlOn: () => true,
      stillRunning: () => true,
      queueNotice: () => {},
      now: () => now,
      newId: () => "x",
    });
    await expect(
      deaf.armAgents(RUN, { operation: "arm", agentsWaiting: true })
    ).resolves.toMatchObject({ outcome: "unsupported" });
    expect(agentSubscriptions).toBe(0);
  });

  it("belongs to the run that armed it: its successor neither sees, cancels nor hears it", async () => {
    const armed = await arm();
    const successor: OpenRun = { ...RUN, launchGeneration: 2 };
    live = new Set([successor.launchGeneration]);
    expect(watches.run(successor, { operation: "list" }).watches).toEqual([]);
    expect(
      watches.run(successor, { operation: "cancel", watchId: armed.watches[0]!.watchId })
    ).toMatchObject({ outcome: "not_found" });
    listener?.("studio", heard("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    expect(agentSubscriptions).toBe(0);
  });

  it("answers an arm whose session ended while it read as unarmed, holding nothing", async () => {
    let finish!: (read: AgentWatchRead) => void;
    reads.set(
      "studio",
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const pending = arm();
    watches.endSession(RUN.sessionId);
    finish({ status: "read", directory: directory([]), waitingEvents: true });
    await expect(pending).resolves.toMatchObject({ outcome: "unsupported", armed: false });
    expect(watches.isActive()).toBe(false);
  });

  it("replaces a wait inside the settle with its latest reason, run and time", async () => {
    await arm({ waitingReasons: ["any"] });
    listener?.(
      "studio",
      heard("t-1", { waitingReason: "prompt", agentIncarnation: 0, seenAt: 5_000 })
    );
    advance(500);
    listener?.(
      "studio",
      heard("t-1", { waitingReason: "approval", refined: true, agentIncarnation: 1, seenAt: 5_500 })
    );
    advance(NOTIFY_TARGET_SETTLE_MS - 500);
    expect(queued[0]!.hostWatch!.agents?.seen).toEqual([
      expect.objectContaining({
        terminalId: "t-1",
        waitingReason: "approval",
        agentIncarnation: 1,
        seenAt: 5_500,
      }),
    ]);

    await arm();
    listener?.("studio", heard("t-2", { waitingReason: "question" }));
    listener?.("studio", heard("t-2", { waitingReason: "approval", refined: true }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued[1]!.hostWatch!.agents?.seen).toEqual([
      expect.objectContaining({ terminalId: "t-2", waitingReason: "approval" }),
    ]);
  });

  it("counts each agent past those it keeps once, and keeps every one kept through delivery", async () => {
    await arm();
    for (let index = 0; index < 256; index += 1) {
      listener?.("studio", heard(`t-${index}`));
    }
    // Past those kept: counted once each, however often their reason changes.
    listener?.("studio", heard("t-over-1"));
    listener?.("studio", heard("t-over-1", { waitingReason: "question", refined: true }));
    listener?.("studio", heard("t-over-2"));
    listener?.("local", heard("t-local"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    const wake = queued[0]!;
    expect(wake.hostWatch!.agents).toMatchObject({ omitted: 3 });
    expect(wake.hostWatch!.agents!.seen).toHaveLength(256);
    expect(formatHostWatchLine(wake.hostWatch!)).toContain("saw 259 agents start waiting");
    expect(formatHostWatchLine(wake.hostWatch!)).toContain("; and 251 more.");
  });

  it("keeps this machine's wait when the host whose agents fill the line loses its control", async () => {
    await arm();
    for (let index = 0; index < 8; index += 1) listener?.("studio", heard(`t-${index}`));
    listener?.("local", heard("t-local"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    control.delete("studio");
    const wake = queued[0]!;
    expect(wake.recheck()).toEqual({ kind: "ready" });
    expect(wake.hostWatch!.agents).toEqual({
      seen: [expect.objectContaining({ hostId: "local", terminalId: "t-local" })],
      omitted: 0,
    });
  });
});

describe("HostWatches leaving a project with its own Assistant to it (#18279)", () => {
  const GLOBAL_RUN: OpenRun = { ...RUN, projectId: GLOBAL_ASSISTANT_ID };
  const LEAD: OpenRun = {
    projectId: "proj-1",
    slot: 0,
    sessionId: "lead",
    terminalId: "t-lead",
    launchGeneration: 2,
  };
  let now: number;
  let listener: AgentWaitingListener | null;
  let reads: Map<string, AgentWatchRead>;
  let assisted: Set<string>;
  let queued: LaneWake[];
  let watches: HostWatches;

  const advance = (ms: number) => {
    now += ms;
    vi.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 10_000;
    listener = null;
    assisted = new Set();
    queued = [];
    reads = new Map([["local", { status: "read", directory: directory([]), waitingEvents: true }]]);
    let ids = 0;
    watches = new HostWatches({
      hosts: () => [host("studio", "studio-01")],
      controlOn: () => true,
      stillRunning: () => true,
      observe: () => () => {},
      observeAgents: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
      readAgents: async (hostId) => reads.get(hostId) ?? { status: "unread" },
      localProjectHasAssistant: (projectId) => assisted.has(projectId),
      queueNotice: (_lane, wake) => queued.push(wake),
      now: () => now,
      newId: () => `id-${++ids}`,
    });
  });

  afterEach(() => {
    watches.dispose();
    vi.useRealTimers();
  });

  const seen = (wake: LaneWake | undefined) =>
    wake?.hostWatch?.agents?.seen.map((agent) => `${agent.hostId}:${agent.terminalId}`);

  it("skips this machine's assisted projects in a global watch naming none, already waiting or new", async () => {
    assisted.add("proj-1");
    reads.set("local", {
      status: "read",
      waitingEvents: true,
      directory: directory([waiting("t-mine"), waiting("t-other", { projectId: "proj-2" })]),
    });
    const result = await watches.armAgents(GLOBAL_RUN, {
      operation: "arm",
      agentsWaiting: true,
      hostId: "local",
    });
    expect(result.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-other"]);
    expect(result.agents?.omitted).toBe(0);

    listener?.("local", heard("t-1"));
    listener?.("local", heard("t-2", { projectId: "proj-2" }));
    // A remote host's project of the same id is not this machine's.
    listener?.("studio", heard("t-3"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(seen(queued[0])).toEqual(["local:t-2"]);
  });

  it("drops a wait whose project starts its own Assistant before the line is typed", async () => {
    await watches.armAgents(GLOBAL_RUN, { operation: "arm", agentsWaiting: true });
    listener?.("local", heard("t-1"));
    listener?.("local", heard("t-2", { projectId: "proj-2" }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    assisted.add("proj-1");
    expect(queued[0]?.recheck()).toEqual({ kind: "ready" });
    expect(seen(queued[0])).toEqual(["local:t-2"]);
  });

  it("still tells a global watch naming the project, and a project's own watch", async () => {
    assisted.add("proj-1");
    await watches.armAgents(GLOBAL_RUN, {
      operation: "arm",
      agentsWaiting: true,
      projectId: "proj-1",
    });
    await watches.armAgents(LEAD, { operation: "arm", agentsWaiting: true });
    listener?.("local", heard("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued.map(seen)).toEqual([["local:t-1"], ["local:t-1"]]);
  });

  it("says a run's own watch may tell a wait while it gathers or holds it, and told it once written", async () => {
    await watches.armAgents(LEAD, { operation: "arm", agentsWaiting: true });
    expect(watches.coversWait(LEAD, "local", "t-1", 5_000)).toBeNull();
    listener?.("local", heard("t-1"));
    expect(watches.coversWait(LEAD, "local", "t-1", 5_000)).toBe("pending");
    expect(watches.coversWait(GLOBAL_RUN, "local", "t-1", 5_000)).toBeNull();
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
    expect(watches.coversWait(LEAD, "local", "t-1", 5_000)).toBe("pending");
    // A later wait by the same terminal isn't the one it names.
    expect(watches.coversWait(LEAD, "local", "t-1", 6_000)).toBeNull();
    queued[0]!.report({ kind: "delivered" });
    expect(watches.coversWait(LEAD, "local", "t-1", 5_000)).toBe("told");
  });

  it("says nothing of a wait its watch let go: refined away, withdrawn, or never typed", async () => {
    const armed = await watches.armAgents(LEAD, {
      operation: "arm",
      agentsWaiting: true,
      waitingReasons: ["approval"],
    });
    listener?.("local", heard("t-2"));
    expect(watches.coversWait(LEAD, "local", "t-2", 5_000)).toBe("pending");
    listener?.("local", heard("t-2", { waitingReason: "question", refined: true }));
    expect(watches.coversWait(LEAD, "local", "t-2", 5_000)).toBeNull();
    expect(armed.watches[0]?.status).toBe("armed");

    listener?.("local", heard("t-3", { waitingReason: "approval" }));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(1);
    watches.run(LEAD, { operation: "cancel", watchId: armed.watches[0]!.watchId });
    expect(watches.coversWait(LEAD, "local", "t-3", 5_000)).toBeNull();

    await watches.armAgents(LEAD, { operation: "arm", agentsWaiting: true });
    listener?.("local", heard("t-4"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    queued[1]!.report({ kind: "unavailable", reason: "control-off" });
    expect(watches.coversWait(LEAD, "local", "t-4", 5_000)).toBeNull();
  });
});

describe("HostWatches leaving a host's waits its own lanes take to them (#18343)", () => {
  const GLOBAL_RUN: OpenRun = { ...RUN, projectId: GLOBAL_ASSISTANT_ID };
  const LEAD: OpenRun = {
    projectId: "proj-1",
    slot: 0,
    sessionId: "lead",
    terminalId: "t-lead",
    launchGeneration: 2,
  };
  let now: number;
  let listener: AgentWaitingListener | null;
  let reads: Map<string, AgentWatchRead>;
  let queued: LaneWake[];
  let watches: HostWatches;

  const advance = (ms: number) => {
    now += ms;
    vi.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 10_000;
    listener = null;
    queued = [];
    reads = new Map([
      ["local", { status: "read", directory: directory([]), waitingEvents: true }],
      ["studio", { status: "read", directory: directory([]), waitingEvents: true }],
    ]);
    let ids = 0;
    watches = new HostWatches({
      hosts: () => [host("studio", "studio-01")],
      controlOn: () => true,
      stillRunning: () => true,
      observe: () => () => {},
      observeAgents: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
      readAgents: async (hostId) => reads.get(hostId) ?? { status: "unread" },
      localProjectHasAssistant: () => false,
      queueNotice: (_lane, wake) => queued.push(wake),
      now: () => now,
      newId: () => `id-${++ids}`,
    });
  });

  afterEach(() => {
    watches.dispose();
    vi.useRealTimers();
  });

  const seen = (wake: LaneWake | undefined) =>
    wake?.hostWatch?.agents?.seen.map((agent) => `${agent.hostId}:${agent.terminalId}`);
  const held = (terminalId: string, overrides: Partial<AgentWaitingHeard> = {}) =>
    heard(terminalId, { heldFor: "lane", ...overrides });

  it("leaves out what a host's route takes to a lane there, already waiting or new, on one host or all", async () => {
    reads.set("studio", {
      status: "read",
      waitingEvents: true,
      directory: directory([waiting("t-held"), waiting("t-free"), waiting("t-other-run")]),
      heldForLane: [
        { terminalId: "t-held", incarnation: 3 },
        { terminalId: "t-other-run", incarnation: 4 },
      ],
    });
    const all = await watches.armAgents(GLOBAL_RUN, { operation: "arm", agentsWaiting: true });
    expect(all.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-free", "t-other-run"]);
    const one = await watches.armAgents(
      { ...GLOBAL_RUN, sessionId: "b" },
      { operation: "arm", agentsWaiting: true, hostId: "studio" }
    );
    expect(one.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-free", "t-other-run"]);

    listener?.("studio", held("t-1"));
    listener?.("studio", heard("t-2"));
    // This machine's waits follow its own rule; nothing it sends carries the mark.
    listener?.("local", held("t-3"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued.map(seen)).toEqual([["studio:t-2", "local:t-3"], ["studio:t-2"]]);
  });

  it("still tells a lane-held wait to a watch naming its project, and to a project's own", async () => {
    reads.set("studio", {
      status: "read",
      waitingEvents: true,
      directory: directory([waiting("t-held")]),
      heldForLane: [{ terminalId: "t-held", incarnation: 3 }],
    });
    const named = await watches.armAgents(GLOBAL_RUN, {
      operation: "arm",
      agentsWaiting: true,
      projectId: "proj-1",
    });
    const lead = await watches.armAgents(LEAD, { operation: "arm", agentsWaiting: true });
    expect(named.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-held"]);
    expect(lead.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-held"]);
    listener?.("studio", held("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued.map(seen)).toEqual([["studio:t-1"], ["studio:t-1"]]);
  });

  it("drops what it gathered of an agent once its host says a lane takes the wait", async () => {
    await watches.armAgents(GLOBAL_RUN, { operation: "arm", agentsWaiting: true });
    listener?.("studio", heard("t-1"));
    expect(watches.coversWait(GLOBAL_RUN, "studio", "t-1", 5_000)).toBe("pending");
    listener?.("studio", held("t-1", { waitingReason: "question", refined: true }));
    // Nothing of it is gathered now, so the host's own offer of it isn't held back.
    expect(watches.coversWait(GLOBAL_RUN, "studio", "t-1", 5_000)).toBeNull();
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
  });

  it("drops an agent it only counted, past those it gathered in full, once a lane takes its wait", async () => {
    await watches.armAgents(GLOBAL_RUN, { operation: "arm", agentsWaiting: true });
    for (let n = 0; n <= AGENT_DIRECTORY_ENTRIES_MAX; n += 1) listener?.("studio", heard(`t-${n}`));
    const counted = `t-${AGENT_DIRECTORY_ENTRIES_MAX}`;
    expect(watches.coversWait(GLOBAL_RUN, "studio", counted, 5_000)).toBe("pending");
    listener?.("studio", held(counted, { refined: true }));
    expect(watches.coversWait(GLOBAL_RUN, "studio", counted, 5_000)).toBeNull();
  });

  it("hears a wait its host hands back after its lane couldn't take it, and covers it from then", async () => {
    await watches.armAgents(GLOBAL_RUN, { operation: "arm", agentsWaiting: true });
    listener?.("studio", held("t-1"));
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(queued).toHaveLength(0);
    expect(watches.coversWait(GLOBAL_RUN, "studio", "t-1", 5_000)).toBeNull();
    // A watch naming its project was handed it in its matches: its hand-back is nothing new there.
    reads.set("studio", {
      status: "read",
      waitingEvents: true,
      directory: directory([waiting("t-1")]),
      heldForLane: [{ terminalId: "t-1", incarnation: 3 }],
    });
    const namedRun: OpenRun = { ...GLOBAL_RUN, sessionId: "named" };
    const named = await watches.armAgents(namedRun, {
      operation: "arm",
      agentsWaiting: true,
      projectId: "proj-1",
    });
    expect(named.agents?.matches.map((agent) => agent.terminalId)).toEqual(["t-1"]);
    // As the Shell hears `host.agent-wait-handed-back`.
    listener?.("studio", heard("t-1", { handedBack: true }));
    expect(watches.coversWait(namedRun, "studio", "t-1", 5_000)).toBeNull();
    expect(watches.coversWait(GLOBAL_RUN, "studio", "t-1", 5_000)).toBe("pending");
    advance(NOTIFY_TARGET_SETTLE_MS);
    expect(seen(queued[0])).toEqual(["studio:t-1"]);
    queued[0]!.report({ kind: "delivered" });
    expect(watches.coversWait(GLOBAL_RUN, "studio", "t-1", 5_000)).toBe("told");
  });
});
