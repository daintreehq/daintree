import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import type { HostMetricsSummary } from "../../../../shared/types/remoteHosts.js";
import { SummaryLoop } from "../../metrics/summaryLoop.js";
import type { SummaryReceipt } from "../../metrics/summaryReceipt.js";
import type { LaneWake } from "../../../services/mcp-server/terminalNotify.js";
import { buildToolCallResult } from "../../../services/mcp-server/toolCallResult.js";
import { AGENT_DIRECTORY_BYTES_MAX } from "../../../../shared/types/agentDirectory.js";
import {
  HOST_LIST_PROJECTS_MAX,
  HostCallResultSchema,
  HostListResultSchema,
} from "../../../../shared/types/hostControl.js";
import {
  HostCallRuntime,
  type LocalReading,
  type ObservedHost,
  type OpenRun,
  type RelayApprovalQuestion,
} from "../HostCallRuntime.js";
import {
  createLocalMcpRelay,
  LOCAL_RELAY_SENDER_ID,
  type LocalMcpRelay,
} from "../localMcpRelay.js";
import type { RelayMcpSession, RelayMcpSessionSpec } from "../mcpRelayExecutor.js";
import { RelayPluginActionUnsupportedError } from "../linkMethods.js";
import { setPluginAssistantReachSource } from "../../../services/plugin/pluginAssistantReach.js";

const RUN_A: OpenRun = {
  projectId: "proj-1",
  slot: 0,
  sessionId: "a",
  terminalId: "t-a",
  launchGeneration: 1,
};

const STUDIO: ObservedHost = {
  hostId: "studio",
  name: "studio-01",
  connection: {
    status: "connected",
    rttMs: 12,
    handshake: {
      version: "1.0.0",
      commit: "abc1234",
      protocolVersion: 12,
      platform: "linux",
      arch: "x64",
    },
  },
  lastSeenAt: 900,
  summary: null,
};

const LIST = { hostId: "local", projectId: "proj-2", tool: "terminal.list", args: { owned: true } };

interface OpenedSession {
  spec: RelayMcpSessionSpec;
  closed: boolean;
  calls: Array<{ tool: string; args: Record<string, unknown>; callId: string }>;
  /** Each call's own stop, which a cancel pulls (#17985). */
  signals: Array<AbortSignal | undefined>;
}

describe("HostCallRuntime reaching this machine's other projects (#14024)", () => {
  let runs: Map<string, OpenRun>;
  let projects: Array<{ id: string; name: string; path: string; frontendAttached?: boolean }>;
  let relayCall: ReturnType<typeof vi.fn>;
  let opened: OpenedSession[];
  let answer: (session: OpenedSession) => Promise<CallToolResult>;
  let queued: Array<{
    lane: { helpSessionId: string; terminalId: string; projectId: string };
    wake: LaneWake;
  }>;
  let asked: RelayApprovalQuestion[];
  let retired: Array<[string, string]>;
  let heldEnded: string[];
  let ids: number;
  let local: LocalMcpRelay;
  let latestSummary: (() => HostMetricsSummary | null) | undefined;
  let summaryReceipt: ((summary: HostMetricsSummary) => SummaryReceipt | null) | undefined;
  let sampleLoad: ReturnType<typeof vi.fn<() => Promise<LocalReading | null>>>;
  let wallNow: number;
  /** Runs as this machine's projects are read, before they answer. */
  let readingProjects: (() => void) | undefined;
  let runtime: HostCallRuntime;

  beforeEach(() => {
    latestSummary = undefined;
    summaryReceipt = undefined;
    sampleLoad = vi.fn(async () => null);
    wallNow = 1000;
    readingProjects = undefined;
    runs = new Map([["a", { ...RUN_A }]]);
    projects = [
      { id: "proj-1", name: "daintree", path: "/repos/daintree" },
      { id: "proj-2", name: "website", path: "/repos/website" },
      { id: "proj-3", name: "api", path: "/repos/api" },
    ];
    relayCall = vi.fn();
    opened = [];
    answer = async () => ({ content: [], structuredContent: { terminals: [] } });
    queued = [];
    asked = [];
    retired = [];
    heldEnded = [];
    ids = 0;
    local = createLocalMcpRelay({
      machineName: () => "greg-mbp",
      hasProject: async (projectId) => projects.some((project) => project.id === projectId),
      openSession: async (spec) => {
        const session: OpenedSession = { spec, closed: false, calls: [], signals: [] };
        opened.push(session);
        return {
          isOpen: () => !session.closed,
          callTool: async (tool, args, { callId, signal }) => {
            session.calls.push({ tool, args, callId });
            session.signals.push(signal);
            return answer(session);
          },
          close: () => {
            session.closed = true;
          },
        } satisfies RelayMcpSession;
      },
      retirePrincipal: (senderId, helpSessionId) => retired.push([senderId, helpSessionId]),
      endHeldSends: (helpSessionId) => heldEnded.push(helpSessionId),
      receiveNotices: (payload) => runtime.receiveNotices("local", payload),
      receiveApproval: (payload) => runtime.receiveApproval("local", payload),
      newId: () => `notice-${++ids}`,
    });
    runtime = new HostCallRuntime({
      getSessionLane: (id) => {
        const run = runs.get(id);
        return run ? { projectId: run.projectId, slot: 0 } : null;
      },
      callerRun: (id) => runs.get(id) ?? null,
      client: () => ({ relayCall }) as never,
      hosts: () => [STUDIO],
      inLocalView: () => true,
      // No switch, here or in the registry, names this machine.
      controlEnabled: (hostId) => hostId === "studio",
      listHostProjects: async () => [
        { id: "host-p", name: "remote repo", path: "/r", frontendAttached: true },
      ],
      queueNotice: (lane, wake) => queued.push({ lane, wake }),
      askApproval: async (question) => {
        asked.push(question);
        return { decision: "approved" };
      },
      local: {
        name: () => "greg-mbp",
        projects: async () => {
          readingProjects?.();
          return projects;
        },
        latestSummary: () => latestSummary?.() ?? null,
        summaryReceipt: (summary) => summaryReceipt?.(summary) ?? null,
        sampleLoad: () => sampleLoad(),
        relayCall: (payload) => local.relayCall(payload),
        cancelCall: (helpSessionId, callId) => local.cancelCall(helpSessionId, callId),
      },
      now: () => wallNow,
      newId: () => `00000000-0000-4000-8000-00000000000${++ids}`,
    });
  });

  afterEach(() => {
    runtime.dispose();
    local.dispose();
  });

  describe("host.list", () => {
    it("lists this machine first as local, naming every project but the caller's own", async () => {
      const listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");

      expect(HostListResultSchema.safeParse(listed.value).success).toBe(true);
      expect(listed.value.hosts.map((host) => host.hostId)).toEqual(["local", "studio"]);
      expect(listed.value.hosts[0]).toEqual({
        hostId: "local",
        name: "greg-mbp",
        connection: "connected",
        link: {
          status: "local",
          attempt: null,
          restarting: false,
          hostModeOff: false,
          stoppedRetrying: null,
          disconnectedByPerson: false,
          quietSince: null,
          mismatch: null,
        },
        build: { source: "unknown", handshake: null },
        agentClis: { coverage: "unknown", sampledAt: null, installed: [], omitted: 0 },
        rttMs: null,
        lastSeenAt: null,
        load: null,
        agentsObserved: null,
        projects: [
          { projectId: "proj-2", name: "website", frontendAttached: null },
          { projectId: "proj-3", name: "api", frontendAttached: null },
        ],
        // The caller's own project isn't counted: it isn't reached through here.
        projectInventory: {
          complete: true,
          total: 2,
          offset: 0,
          omitted: 0,
          nextCursor: null,
          listChanged: false,
        },
        control: true,
      });
      expect(listed.value.hosts[1]?.projects).toEqual([
        { projectId: "host-p", name: "remote repo", frontendAttached: true },
      ]);
    });

    it("adds the agent inventory only when asked, local read, an unread remote host unreachable", async () => {
      const agents = vi.fn(async () => ({
        coverage: "ok" as const,
        observedAt: 42,
        complete: true,
        omitted: 0,
        entries: [],
      }));
      const withAgents = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: () => RUN_A,
        client: () => null,
        hosts: () => [STUDIO],
        controlEnabled: () => true,
        local: { name: () => "greg-mbp", projects: async () => [], relayCall: vi.fn(), agents },
      });

      const plain = await withAgents.list("a");
      if (!plain.ok) throw new Error("refused");
      expect(plain.value.hosts.every((host) => host.agents === undefined)).toBe(true);
      expect(agents).not.toHaveBeenCalled();

      const listed = await withAgents.list("a", { includeAgents: true, projectId: "proj-1" });
      if (!listed.ok) throw new Error("refused");
      expect(HostListResultSchema.safeParse(listed.value).success).toBe(true);
      expect(agents).toHaveBeenCalledWith({ projectId: "proj-1" });
      expect(listed.value.hosts[0]?.agents).toMatchObject({ coverage: "ok", observedAt: 42 });
      // A host with no client to read it through is not an empty inventory.
      expect(listed.value.hosts[1]?.agents).toMatchObject({
        coverage: "unreachable",
        complete: false,
        entries: [],
      });
      withAgents.dispose();
    });

    it("fits the agents so the whole host.list answer stays within the directory budget", async () => {
      const entry = (index: number) => ({
        state: "live" as const,
        role: "worker" as const,
        subject: {
          hostId: "local",
          scope: { kind: "project" as const, projectId: "p" },
          terminalId: `terminal-${index}`,
          incarnation: 1,
        },
        agentId: "claude",
        agentState: "idle" as const,
        waitingReason: null,
        since: null,
        label: "x".repeat(120),
        attached: null,
        handback: null,
      });
      const full = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: () => RUN_A,
        client: () => null,
        hosts: () => [],
        local: {
          name: () => "greg-mbp",
          projects: async () =>
            Array.from({ length: 50 }, (_, index) => ({
              id: `q-${index}`,
              name: `Project ${index}`,
              path: "/p",
            })),
          relayCall: vi.fn(),
          agents: async () => ({
            coverage: "ok" as const,
            observedAt: 1,
            complete: true,
            omitted: 0,
            entries: Array.from({ length: 256 }, (_, index) => entry(index)),
          }),
        },
      });
      const listed = await full.list("a", { includeAgents: true });
      if (!listed.ok) throw new Error("refused");
      expect(new TextEncoder().encode(JSON.stringify(listed.value)).length).toBeLessThanOrEqual(
        AGENT_DIRECTORY_BYTES_MAX
      );
      const agents = listed.value.hosts[0]?.agents;
      expect(agents?.omitted).toBeGreaterThan(0);
      expect(agents?.entries.length).toBeGreaterThan(0);
      full.dispose();
    });

    it("reports an unreadable local inventory as unreachable, not empty", async () => {
      const broken = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: () => RUN_A,
        client: () => null,
        hosts: () => [],
        local: {
          name: () => "greg-mbp",
          projects: async () => [],
          relayCall: vi.fn(),
          agents: async () => {
            throw new Error("boom");
          },
        },
      });
      const listed = await broken.list("a", { includeAgents: true });
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.agents).toMatchObject({ coverage: "unreachable", entries: [] });
      broken.dispose();
    });

    it("gives this machine's load from the sample it holds, and null where it holds none", async () => {
      let listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.load).toBeNull();

      latestSummary = () =>
        ({
          sampledAt: 995,
          platform: "darwin",
          cpuPercent: 25,
          cpuLogicalCoreCount: 12,
          memoryPressure: "normal",
          memoryUsedBytes: 10e9,
          memoryTotalBytes: 36e9,
          thermal: null,
        }) as HostMetricsSummary;
      listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(HostListResultSchema.safeParse(listed.value).success).toBe(true);
      expect(listed.value.hosts[0]?.load).toMatchObject({
        stale: false,
        ageMs: 5,
        cpuBusyCores: 3,
        cpuIdleCores: 9,
        memoryAvailableBytes: 26e9,
        thermal: null,
      });
    });

    it("gives no load for a Windows Shell's own sample, which the contract has no platform for", async () => {
      latestSummary = () =>
        ({
          sampledAt: 995,
          platform: "win32",
          cpuPercent: 25,
          cpuLogicalCoreCount: 12,
          cpuLoadAverage1m: null,
          memoryTotalBytes: 36e9,
        }) as HostMetricsSummary;
      const listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(HostListResultSchema.safeParse(listed.value).success).toBe(true);
      expect(listed.value.hosts[0]?.load).toBeNull();
    });

    it("ages this machine's sample from when it was read, whatever its wall clock did (#14462)", async () => {
      const loop = new SummaryLoop({
        sample: async () =>
          ({
            sampledAt: 1e12,
            platform: "darwin",
            cpuPercent: 25,
            cpuLogicalCoreCount: 12,
            memoryPressure: "normal",
            memoryUsedBytes: 10e9,
            memoryTotalBytes: 36e9,
            thermal: null,
          }) as HostMetricsSummary,
      });
      const off = loop.subscribe(() => {});
      await vi.waitFor(() => expect(loop.latest()).not.toBeNull());
      latestSummary = () => loop.latest();
      summaryReceipt = (summary) => loop.receiptOf(summary);
      const listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.load).toMatchObject({
        sampledAt: 1e12,
        stale: false,
        staleReason: null,
        cpuBusyCores: 3,
      });
      off();
    });

    it("lists this machine's CLIs as observed while its sample is fresh, stale after (#14461)", async () => {
      const clis = [{ agentId: "claude", version: "2.1.0" }];
      latestSummary = () =>
        ({
          sampledAt: 995,
          platform: "darwin",
          memoryPressure: null,
          thermal: null,
          agentClis: clis,
        }) as unknown as HostMetricsSummary;
      let listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.agentClis).toEqual({
        coverage: "observed",
        sampledAt: 995,
        installed: clis,
        omitted: 0,
      });

      latestSummary = () =>
        ({
          sampledAt: -59_000,
          platform: "darwin",
          memoryPressure: null,
          thermal: null,
          agentClis: clis,
        }) as unknown as HostMetricsSummary;
      listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.agentClis).toEqual({
        coverage: "stale",
        sampledAt: -59_000,
        installed: clis,
        omitted: 0,
      });
    });

    describe("a reading of this machine asked for (#18475)", () => {
      const TAKEN = {
        sampledAt: 1000,
        platform: "darwin",
        cpuPercent: 50,
        cpuLogicalCoreCount: 12,
        memoryPressure: "normal",
        memoryUsedBytes: 10e9,
        memoryTotalBytes: 36e9,
        thermal: null,
        agentClis: [],
      } as unknown as HostMetricsSummary;
      // Begun 400 ms before the answer goes out, on both clocks.
      const taken = (): LocalReading => ({
        summary: TAKEN,
        receipt: {
          receivedAt: 600,
          at: { wall: 600, mono: performance.now() - 400 },
          hostAgeMs: 0,
          maxAgeMs: 0,
          timed: true,
        },
      });

      it("takes one when a call scoped to this machine asks, and never otherwise", async () => {
        sampleLoad.mockImplementation(async () => taken());
        const passive = await runtime.list("a", { hostId: "local" });
        if (!passive.ok) throw new Error("refused");
        expect(passive.value.hosts[0]?.load).toBeNull();
        const declined = await runtime.list("a", { hostId: "local", sampleLocalLoad: false });
        if (!declined.ok) throw new Error("refused");
        expect(declined.value.hosts[0]?.load).toBeNull();
        expect(sampleLoad).not.toHaveBeenCalled();

        const asked = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!asked.ok) throw new Error("refused");
        expect(HostListResultSchema.safeParse(asked.value).success).toBe(true);
        expect(sampleLoad).toHaveBeenCalledTimes(1);
        expect(asked.value.hosts).toHaveLength(1);
        const load = asked.value.hosts[0]?.load;
        expect(load).toMatchObject({
          stale: false,
          cpuPercent: 50,
          cpuBusyCores: 6,
          memoryAvailableBytes: 26e9,
        });
        expect(load?.ageMs).toBeGreaterThanOrEqual(400);
        // The reading reads no CLIs, so it says nothing of them.
        expect(asked.value.hosts[0]?.agentClis).toEqual(passive.value.hosts[0]?.agentClis);
      });

      it("is refused unless the call is scoped to this machine, before anything is read", async () => {
        for (const args of [
          { sampleLocalLoad: true },
          { hostId: "studio", sampleLocalLoad: true },
        ]) {
          const listed = await runtime.list("a", args);
          expect(listed).toMatchObject({ ok: false, code: "INVALID_ARGS" });
          if (listed.ok) throw new Error("listed");
          expect(listed.message).toContain('hostId "local"');
        }
        expect(sampleLoad).not.toHaveBeenCalled();
      });

      it("answers from a fresh held sample with CPU, and reads past one without", async () => {
        sampleLoad.mockImplementation(async () => taken());
        latestSummary = () => ({ ...TAKEN, sampledAt: 995, cpuPercent: 25 });
        let listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).not.toHaveBeenCalled();
        expect(listed.value.hosts[0]?.load).toMatchObject({ cpuPercent: 25, ageMs: 5 });

        // A loop's first reading has no CPU yet: it doesn't answer a caller that asked.
        latestSummary = () => ({ ...TAKEN, sampledAt: 995, cpuPercent: null });
        listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(1);
        expect(listed.value.hosts[0]?.load).toMatchObject({ cpuPercent: 50 });

        latestSummary = () => ({ ...TAKEN, sampledAt: -59_000, cpuPercent: 25 });
        listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(2);
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, cpuPercent: 50 });

        // Fresh now, but close enough to the limit that the answer could go out stale.
        latestSummary = () => ({ ...TAKEN, sampledAt: 1000 - 13_000, cpuPercent: 25 });
        listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(3);
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, cpuPercent: 50 });
      });

      it("takes one when the held sample ages out while the projects are read, and not before", async () => {
        sampleLoad.mockImplementation(async () => taken());
        // Fresh by the margin as the call starts.
        latestSummary = () => ({ ...TAKEN, sampledAt: 1000 - 11_000, cpuPercent: 25 });
        readingProjects = () => {
          wallNow += 2_000;
        };
        let listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).not.toHaveBeenCalled();
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, cpuPercent: 25 });

        wallNow = 1000;
        readingProjects = () => {
          wallNow += 5_000;
        };
        listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(1);
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, cpuPercent: 50 });
      });

      it("keeps a held sample's fresh CPU over a reading that couldn't measure it", async () => {
        sampleLoad.mockImplementation(async () => ({
          ...taken(),
          summary: { ...TAKEN, cpuPercent: null },
        }));
        latestSummary = () => ({ ...TAKEN, sampledAt: 1000 - 13_000, cpuPercent: 25 });
        const listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(1);
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, cpuPercent: 25 });
      });

      it("keeps what it held when no reading came in time", async () => {
        latestSummary = () => ({ ...TAKEN, sampledAt: -59_000, cpuPercent: 25 });
        const listed = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!listed.ok) throw new Error("refused");
        expect(sampleLoad).toHaveBeenCalledTimes(1);
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: true, cpuPercent: null });

        latestSummary = undefined;
        sampleLoad.mockRejectedValue(new Error("sampler gone"));
        const none = await runtime.list("a", { hostId: "local", sampleLocalLoad: true });
        if (!none.ok) throw new Error("refused");
        expect(none.value.hosts[0]?.load).toBeNull();
      });
    });

    it("caps the projects it names, and names none when they can't be read", async () => {
      projects = Array.from({ length: HOST_LIST_PROJECTS_MAX + 5 }, (_, index) => ({
        id: `p-${index}`,
        name: `Project ${index}`,
        path: `/repos/${index}`,
      }));
      let listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.projects).toHaveLength(HOST_LIST_PROJECTS_MAX);

      const failing = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: () => RUN_A,
        client: () => null,
        hosts: () => [],
        local: {
          name: () => "greg-mbp",
          projects: async () => {
            throw new Error("database closed");
          },
          relayCall: vi.fn(),
        },
      });
      listed = await failing.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts).toHaveLength(1);
      expect(listed.value.hosts[0]?.projects).toBeNull();
    });
  });

  describe("host.call", () => {
    it("runs the call in a session admitted for the caller in that project, with no link", async () => {
      const settled = await runtime.call("a", LIST, { tier: "full" });

      expect(settled).toEqual({
        ok: true,
        value: {
          outcome: "ok",
          detail: null,
          retryAfterMs: null,
          callId: "00000000-0000-4000-8000-000000000001",
          result: { isError: false, structured: { terminals: [] }, text: null },
        },
      });
      if (!settled.ok) throw new Error("refused");
      expect(HostCallResultSchema.safeParse(settled.value).success).toBe(true);
      expect(relayCall).not.toHaveBeenCalled();
      expect(opened).toHaveLength(1);
      expect(opened[0]!.spec).toMatchObject({
        senderId: LOCAL_RELAY_SENDER_ID,
        helpSessionId: "a",
        projectId: "proj-2",
        tier: "full",
        shellName: "greg-mbp",
        local: true,
      });
      expect(opened[0]!.calls).toEqual([
        {
          tool: "terminal.list",
          args: { owned: true },
          callId: "00000000-0000-4000-8000-000000000001",
        },
      ]);
    });

    it("points a call this machine's MCP server couldn't take at its MCP settings here (#18187)", async () => {
      local.dispose();
      const settled = await runtime.call("a", LIST, { tier: "full" });
      if (!settled.ok) throw new Error("refused");
      expect(settled.value.outcome).toBe("unsupported");
      expect(settled.value.detail).toContain(
        "Settings → Integrations → MCP server on this machine"
      );
      expect(settled.value.detail).not.toMatch(/\bis off\b/);
    });

    it("stops the call's tool in process when its caller cancels it (#17985)", async () => {
      answer = (session) =>
        new Promise((_resolve, reject) => {
          session.signals.at(-1)?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      const controller = new AbortController();
      const pending = runtime.call("a", LIST, { tier: "full", signal: controller.signal });
      await vi.waitFor(() => expect(opened[0]?.calls).toHaveLength(1));

      controller.abort();
      const settled = await pending;

      expect(opened[0]!.signals[0]?.aborted).toBe(true);
      expect(settled).toMatchObject({
        ok: true,
        value: {
          outcome: "ambiguous",
          callId: "00000000-0000-4000-8000-000000000001",
          result: null,
        },
      });
      if (!settled.ok) throw new Error("refused");
      // The relay here took the cancel, so this is what it saw, not an unconfirmed cancel.
      expect(settled.value.detail).toMatch(/told the tool to stop/);
      // Its answer is held for a resend, which runs nothing again.
      await expect(
        runtime.call(
          "a",
          { ...LIST, callId: "00000000-0000-4000-8000-000000000001" },
          {
            tier: "full",
          }
        )
      ).resolves.toMatchObject({ ok: true, value: { outcome: "ambiguous" } });
      expect(opened[0]!.calls).toHaveLength(1);
    });

    it("takes no cancel once this machine's relay is gone (#17985)", () => {
      local.dispose();
      expect(local.cancelCall("a", "00000000-0000-4000-8000-000000000001")).toBe(false);
    });

    it("answers a tool with no output schema in its structured half (#15730)", async () => {
      const value = {
        commands: [
          {
            id: "/review",
            label: "/review",
            description: "Review the diff",
            scope: "project",
            agentId: "claude",
          },
        ],
      };
      answer = async () => buildToolCallResult(value);

      const settled = await runtime.call(
        "a",
        { ...LIST, tool: "slashCommands.list", args: {} },
        { tier: "full" }
      );

      if (!settled.ok) throw new Error("refused");
      expect(settled.value.result).toEqual({ isError: false, structured: value, text: null });
      expect(HostCallResultSchema.safeParse(settled.value).success).toBe(true);
    });

    describe("whose the call is (#14545)", () => {
      beforeEach(() => {
        runs.set("g", {
          ...RUN_A,
          projectId: GLOBAL_ASSISTANT_ID,
          sessionId: "g",
          terminalId: "t-g",
        });
        relayCall.mockResolvedValue({
          status: "done",
          result: { isError: false, structured: null, text: "ok" },
        });
      });

      it("marks the global Assistant's session global on this machine, and a project assistant's not", async () => {
        await runtime.call("g", LIST, { tier: "core" });
        await runtime.call("a", LIST, { tier: "core" });

        expect(opened.map((session) => [session.spec.helpSessionId, session.spec.global])).toEqual([
          ["g", true],
          ["a", undefined],
        ]);
      });

      it("tells a remote host the global Assistant's call is its, and a project assistant's not", async () => {
        const remote = { ...LIST, hostId: "studio", projectId: "host-p" };
        await runtime.call("g", remote, { tier: "core" });
        await runtime.call("a", remote, { tier: "core" });

        expect(relayCall.mock.calls.map(([, payload]) => payload.global)).toEqual([
          true,
          undefined,
        ]);
      });

      it("takes it from the caller's own lane, never from anything the model passes", async () => {
        const spoof = { ...LIST, global: true, args: { owned: true, global: true } };
        await runtime.call("a", spoof as typeof LIST, { tier: "core" });
        await runtime.call("g", { ...LIST, global: false } as typeof LIST, { tier: "core" });

        expect(opened.map((session) => [session.spec.helpSessionId, session.spec.global])).toEqual([
          ["a", undefined],
          ["g", true],
        ]);
        expect(opened[0]!.calls[0]!.args).toEqual({ owned: true, global: true });
      });
    });

    // #18153: the global Assistant reaches a plugin's opted-in action on this machine only.
    describe("a plugin action that opted into assistantReach (#18153)", () => {
      const REACH = "acme.stages.resume";
      const RESUME = { hostId: "local", projectId: "proj-2", tool: REACH, args: { stageId: "s1" } };
      let uninstall: () => void = () => {};

      beforeEach(() => {
        uninstall = setPluginAssistantReachSource({
          has: (id) => id === REACH,
          ids: () => [REACH],
        });
        const global = { ...RUN_A, projectId: GLOBAL_ASSISTANT_ID, terminalId: "t-g" };
        runs.set("g", { ...global, sessionId: "g" });
        runs.set("standby", { ...global, slot: 1, sessionId: "standby", standby: true });
        relayCall.mockResolvedValue({
          status: "done",
          result: { isError: false, structured: null, text: "ok" },
        });
      });

      afterEach(() => uninstall());

      it.each(["core", "full"] as const)(
        "sends the global Assistant's call into the project, marked global, at %s",
        async (tier) => {
          const settled = await runtime.call("g", RESUME, { tier });

          expect(settled).toMatchObject({ ok: true, value: { outcome: "ok" } });
          expect(opened).toHaveLength(1);
          expect(opened[0]!.spec).toMatchObject({
            projectId: "proj-2",
            tier,
            global: true,
            local: true,
          });
          expect(opened[0]!.calls.map((call) => call.tool)).toEqual([REACH]);
        }
      );

      it("reads the plugin's opt-in again at each call", async () => {
        await runtime.call("g", RESUME, { tier: "core" });
        uninstall();
        const settled = await runtime.call("g", RESUME, { tier: "core" });

        expect(settled).toMatchObject({ ok: true, value: { outcome: "policy_rejected" } });
        expect(opened.flatMap((session) => session.calls)).toHaveLength(1);
      });

      it("marks a call into this machine's project as the plugin action it was admitted as", async () => {
        const sent = vi.spyOn(local, "relayCall");
        await runtime.call("g", RESUME, { tier: "core" });
        await runtime.call("g", { ...LIST, hostId: "local" }, { tier: "core" });

        expect(opened.flatMap((session) => session.calls.map((call) => call.tool))).toEqual([
          REACH,
          LIST.tool,
        ]);
        expect(sent.mock.calls.map(([payload]) => payload.pluginAction)).toEqual([true, undefined]);
      });

      // #18255: only the host knows its plugins, so it decides, told what the call was sent as.
      it("sends it to another machine marked as a plugin action, whatever this machine's registry says", async () => {
        uninstall();
        const remote = { ...RESUME, hostId: "studio", projectId: "host-p" };
        const settled = await runtime.call("g", remote, { tier: "core" });
        await runtime.call("a", remote, { tier: "core" });
        await runtime.call(
          "g",
          { ...LIST, hostId: "studio", projectId: "host-p" },
          { tier: "core" }
        );

        expect(settled).toMatchObject({ ok: true, value: { outcome: "ok" } });
        expect(
          relayCall.mock.calls.map(([, payload]) => [
            payload.tool,
            payload.global,
            payload.pluginAction,
          ])
        ).toEqual([
          [REACH, true, true],
          // A project assistant's call was never held to the global Assistant's tools.
          [REACH, undefined, undefined],
          [LIST.tool, true, undefined],
        ]);
      });

      it("tells a host too old to take it apart from a call that may have run", async () => {
        relayCall.mockRejectedValueOnce(new RelayPluginActionUnsupportedError());
        const settled = await runtime.call(
          "g",
          { ...RESUME, hostId: "studio", projectId: "host-p" },
          { tier: "core" }
        );

        expect(settled).toMatchObject({
          ok: true,
          value: { outcome: "unsupported", callId: null },
        });
        expect(JSON.stringify(settled)).toContain("refused this send before running it");
      });

      it("never sends a built-in or host tool to another machine as a plugin action", async () => {
        const remote = { hostId: "studio", projectId: "host-p", args: {} };
        const refused = [
          // A built-in id in a plugin action's shape (#18153).
          await runtime.call(
            "g",
            { ...remote, tool: "worktree.resource.resume" },
            { tier: "core" }
          ),
          await runtime.call("g", { ...remote, tool: "host.call" }, { tier: "core" }),
          await runtime.call("g", { ...remote, tool: "NotAnId" }, { tier: "core" }),
        ];

        for (const settled of refused) {
          expect(settled).toMatchObject({ ok: true, value: { outcome: "policy_rejected" } });
        }
        expect(relayCall).not.toHaveBeenCalled();
      });

      it("refuses it from a session that isn't coordinating, and once unnamed here", async () => {
        const refused = [await runtime.call("standby", RESUME, { tier: "core" })];
        uninstall();
        refused.push(await runtime.call("g", RESUME, { tier: "core" }));

        for (const settled of refused) {
          expect(settled).toMatchObject({ ok: true, value: { outcome: "policy_rejected" } });
        }
        expect(opened).toEqual([]);
        expect(relayCall).not.toHaveBeenCalled();
      });
    });

    // #17919: what the caller's conversation makes is held under it, here and on a host.
    describe("whose conversation the call is (#17919)", () => {
      beforeEach(() => {
        runs.set("a", { ...RUN_A, conversationOwnershipId: "conv-a" });
        runs.set("b", { ...RUN_A, sessionId: "b", terminalId: "t-b" });
        relayCall.mockResolvedValue({
          status: "done",
          result: { isError: false, structured: null, text: "ok" },
        });
      });

      it("names the lane's conversation from main's own record of the run, never the model's", async () => {
        const spoof = { ...LIST, conversationId: "forged", args: { conversationId: "forged" } };
        await runtime.call("a", spoof as unknown as typeof LIST, { tier: "core" });
        await runtime.call("b", spoof as unknown as typeof LIST, { tier: "core" });
        const remote = { ...LIST, hostId: "studio", projectId: "host-p" };
        await runtime.call("a", remote, { tier: "core" });
        await runtime.call("b", remote, { tier: "core" });

        expect(
          opened.map((session) => [session.spec.helpSessionId, session.spec.conversationId])
        ).toEqual([
          ["a", "conv-a"],
          ["b", undefined],
        ]);
        expect(relayCall.mock.calls.map(([, payload]) => payload.conversationId)).toEqual([
          "conv-a",
          undefined,
        ]);
      });
    });

    // #18143: of two global sessions, only the one that coordinates acts on workers.
    describe("a global session that isn't coordinating (#18143)", () => {
      const SEND = {
        hostId: "local",
        projectId: "proj-2",
        tool: "terminal.sendCommandOwned",
        args: { terminalId: "worker-1", command: "carry on" },
      };
      const global = { ...RUN_A, projectId: GLOBAL_ASSISTANT_ID, terminalId: "t-g" };

      beforeEach(() => {
        runs.set("lead", { ...global, sessionId: "lead", conversationOwnershipId: "work" });
        runs.set("standby", { ...global, slot: 1, sessionId: "standby", standby: true });
        relayCall.mockResolvedValue({
          status: "done",
          result: { isError: false, structured: null, text: "ok" },
        });
      });

      it("refuses its acting calls here and on a host, sending and noting nothing", async () => {
        const calls = [
          SEND,
          { ...SEND, hostId: "studio", projectId: "host-p" },
          { ...SEND, tool: "agent.launch", args: { agentId: "claude" } },
          { ...SEND, tool: "terminal.readLastMessageOwned", args: { terminalId: "worker-1" } },
          // A resend is refused as the first send would be.
          { ...SEND, callId: "00000000-0000-4000-8000-0000000000aa" },
          {
            hostId: "studio",
            throwaway: true,
            tool: "throwaway.launch",
            args: { agentId: "codex" },
          },
        ];
        for (const call of calls) {
          const settled = await runtime.call("standby", call as typeof SEND, { tier: "full" });
          expect(settled).toMatchObject({
            ok: true,
            value: {
              outcome: "policy_rejected",
              detail: expect.stringContaining("Global assistant session 2 isn't coordinating"),
              result: null,
            },
          });
        }

        expect(opened).toEqual([]);
        expect(relayCall).not.toHaveBeenCalled();
        expect(asked).toEqual([]);
      });

      it("lets it read, and the session that coordinates act under the work's conversation", async () => {
        const read = await runtime.call("standby", LIST, { tier: "core" });
        const status = await runtime.call(
          "standby",
          { ...LIST, tool: "terminal.getStatus", args: { terminalId: "worker-1" } },
          { tier: "core" }
        );
        const acted = await runtime.call("lead", SEND, { tier: "full" });

        for (const settled of [read, status, acted]) {
          expect(settled).toMatchObject({ ok: true });
          if (settled.ok) expect(settled.value.outcome).not.toBe("policy_rejected");
        }
        expect(
          opened.map((session) => [session.spec.helpSessionId, session.spec.conversationId])
        ).toEqual([
          ["standby", undefined],
          ["lead", "work"],
        ]);
        expect(opened[1]!.calls.map((call) => call.tool)).toEqual(["terminal.sendCommandOwned"]);
      });

      it("cancels the acting calls a session still has in flight once coordination leaves it", async () => {
        const pending: Array<() => void> = [];
        answer = () =>
          new Promise((resolve) => pending.push(() => resolve({ content: [], isError: false })));
        const acting = runtime.call("lead", SEND, { tier: "full" });
        const reading = runtime.call("lead", LIST, { tier: "full" });
        await vi.waitFor(() => expect(opened.flatMap((session) => session.calls)).toHaveLength(2));
        const signalFor = (tool: string) => {
          for (const session of opened) {
            const at = session.calls.findIndex((call) => call.tool === tool);
            if (at >= 0) return session.signals[at];
          }
          throw new Error(`no ${tool} call`);
        };

        runtime.standDown("lead");

        expect(signalFor("terminal.sendCommandOwned")?.aborted).toBe(true);
        expect(signalFor("terminal.list")?.aborted).toBe(false);
        for (const release of pending.splice(0)) release();
        await Promise.all([acting, reading]);

        // Given coordination back, its next acting call runs unstopped.
        const again = runtime.call(
          "lead",
          { ...SEND, args: { terminalId: "worker-2", command: "go" } },
          {
            tier: "full",
          }
        );
        await vi.waitFor(() => expect(opened.flatMap((session) => session.calls)).toHaveLength(3));
        const last = opened.flatMap((session) => session.signals).at(-1);
        expect(last?.aborted).toBe(false);
        for (const release of pending.splice(0)) release();
        await again;
      });

      it("lets it read a throwaway run's status, which isn't refused as not coordinating", async () => {
        const settled = await runtime.call(
          "standby",
          { hostId: "studio", throwaway: true, tool: "throwaway.status", args: { runId: "r" } },
          { tier: "core" }
        );

        expect(settled.ok && settled.value.detail).not.toEqual(
          expect.stringContaining("isn't coordinating")
        );
      });
    });

    it("refuses the caller's own project before anything runs", async () => {
      const settled = await runtime.call("a", { ...LIST, projectId: "proj-1" }, { tier: "core" });

      expect(settled).toMatchObject({
        ok: true,
        value: {
          outcome: "policy_rejected",
          detail: expect.stringMatching(/own project/),
          callId: null,
          result: null,
        },
      });
      expect(opened).toEqual([]);
    });

    it("says it is this machine that has no project with that id", async () => {
      const settled = await runtime.call("a", { ...LIST, projectId: "gone" }, { tier: "core" });

      expect(settled).toMatchObject({
        ok: true,
        value: {
          outcome: "not_found",
          detail: expect.stringMatching(/^This machine has no project/),
        },
      });
      expect(opened).toEqual([]);
    });

    it("runs a resend once, answering it from the first send", async () => {
      const first = await runtime.call("a", LIST, { tier: "core" });
      if (!first.ok || first.value.callId === null) throw new Error("refused");
      const again = await runtime.call(
        "a",
        { ...LIST, callId: first.value.callId },
        { tier: "core" }
      );

      expect(again).toEqual(first);
      expect(opened[0]!.calls).toHaveLength(1);
    });

    describe("a first send under the caller's own id, its whole answer lost (#14240)", () => {
      const SEND = {
        hostId: "local",
        projectId: "proj-2",
        tool: "terminal.sendCommandOwned",
        args: { terminalId: "t-1", command: "npm test" },
      };
      let submissions: number;

      beforeEach(() => {
        submissions = 0;
        answer = async () => ({
          content: [],
          structuredContent: { submissionToken: `token-${++submissions}` },
        });
      });

      it("submits once, a resend under that id answering from the first send", async () => {
        const first = await runtime.call("a", { ...SEND, newCallId: "send-k" }, { tier: "core" });
        // Nothing of `first` is read: the caller holds only the id it chose.
        const resent = await runtime.call("a", { ...SEND, callId: "send-k" }, { tier: "core" });

        expect(resent).toEqual(first);
        expect(resent).toMatchObject({
          ok: true,
          value: {
            outcome: "ok",
            callId: "send-k",
            result: { structured: { submissionToken: "token-1" } },
          },
        });
        expect(submissions).toBe(1);
        expect(opened[0]!.calls.map((call) => call.callId)).toEqual(["send-k"]);
      });

      it("submits again only under a new id, and refuses the same id for another call", async () => {
        await runtime.call("a", { ...SEND, newCallId: "send-k" }, { tier: "core" });
        const repeat = await runtime.call("a", { ...SEND, newCallId: "send-k2" }, { tier: "core" });
        const reused = await runtime.call(
          "a",
          { ...SEND, args: { ...SEND.args, command: "npm run lint" }, callId: "send-k" },
          { tier: "core" }
        );

        expect(repeat).toMatchObject({ ok: true, value: { outcome: "ok", callId: "send-k2" } });
        expect(reused).toMatchObject({
          ok: true,
          value: { outcome: "conflict", callId: "send-k" },
        });
        expect(submissions).toBe(2);
      });

      it("never starts a resend under an id the host holds no record of", async () => {
        const resent = await runtime.call("a", { ...SEND, callId: "never-sent" }, { tier: "core" });

        expect(resent).toMatchObject({
          ok: true,
          value: { outcome: "expired", callId: "never-sent" },
        });
        expect(submissions).toBe(0);
      });
    });

    it("is no host at all where this machine's projects can't be reached", async () => {
      const remoteOnly = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: () => RUN_A,
        client: () => ({ relayCall }) as never,
        hosts: () => [STUDIO],
        controlEnabled: () => true,
      });

      await expect(remoteOnly.call("a", LIST, { tier: "core" })).resolves.toMatchObject({
        ok: true,
        value: { outcome: "not_found" },
      });
      const listed = await remoteOnly.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts.map((host) => host.hostId)).toEqual(["studio"]);
      expect(relayCall).not.toHaveBeenCalled();
    });
  });

  it("types a notice the call armed into the run that made it, even one fired before it answered", async () => {
    const stoppedAt = Date.parse("2026-10-18T09:59:30Z");
    answer = async (session) => {
      session.spec.deliverNotices([
        {
          helpSessionId: "a",
          callId: session.calls[0]!.callId,
          terminalId: "t-site",
          observation: {
            kind: "state",
            state: "waiting",
            waitingReason: "prompt",
            handback: false,
          },
          lastTransitionAt: stoppedAt,
        },
      ]);
      return { content: [], structuredContent: { terminalId: "t-site" } };
    };
    await runtime.call(
      "a",
      {
        ...LIST,
        tool: "agent.launch",
        args: { agentId: "claude", prompt: "fix it", notify: true },
      },
      { tier: "core" }
    );

    expect(queued).toHaveLength(1);
    expect(queued[0]!.lane).toEqual({ helpSessionId: "a", terminalId: "t-a", projectId: "proj-1" });
    expect(queued[0]!.wake).toMatchObject({
      kind: "notice",
      hostNotice: {
        hostName: "greg-mbp",
        notice: { terminalId: "t-site", lastTransitionAt: stoppedAt },
      },
    });
    expect(queued[0]!.wake.recheck()).toEqual({ kind: "ready" });

    runs.set("a", { ...RUN_A, launchGeneration: 2 });
    expect(queued[0]!.wake.recheck()).toEqual({ kind: "unavailable", reason: "relaunched" });
  });

  it("puts a confirm-gated call to the person in the caller's own window, for that call alone", async () => {
    let decision: unknown;
    answer = async (session) => {
      decision = await session.spec.requestApproval({
        callId: session.calls[0]!.callId,
        actionId: "worktree.delete",
        args: { worktreeId: "/wt/feature" },
        lines: ["No uncommitted changes."],
      });
      return { content: [], structuredContent: { deleted: true } };
    };
    await runtime.call(
      "a",
      { ...LIST, tool: "worktree.deleteOwned", args: { worktreeId: "/wt/feature" } },
      { tier: "full" }
    );

    expect(asked).toEqual([
      {
        hostId: "local",
        helpSessionId: "a",
        actionId: "worktree.delete",
        args: { worktreeId: "/wt/feature" },
        lines: ["No uncommitted changes."],
        // Asked the timed way, so the dialog ends inside the relay's wait (#15699).
        holdUntil: expect.any(Number),
      },
    ]);
    expect(decision).toMatchObject({ decision: "approved" });

    // A question about anything but the call that is out gets no approval.
    answer = async (session) => {
      decision = await session.spec.requestApproval({
        callId: session.calls.at(-1)!.callId,
        actionId: "worktree.delete",
        args: { worktreeId: "/wt/other" },
        lines: [],
      });
      return { content: [], structuredContent: {} };
    };
    await runtime.call(
      "a",
      { ...LIST, tool: "worktree.deleteOwned", args: { worktreeId: "/wt/feature" } },
      { tier: "full" }
    );
    expect(asked).toHaveLength(1);
    expect(decision).toEqual({ decision: "unavailable" });
  });

  it("lets a help session that ended go, closing its sessions and its hold on what it made", async () => {
    await runtime.call("a", LIST, { tier: "core" });
    expect(opened[0]!.closed).toBe(false);

    local.endHelpSession("a");

    expect(opened[0]!.closed).toBe(true);
    expect(retired).toEqual([[LOCAL_RELAY_SENDER_ID, "a"]]);
    // What it held for a busy agent goes at once, not when its principal retires (#16620).
    expect(heldEnded).toEqual(["a"]);
  });

  it("drops what an ended help session held at once, while another of its calls is still out", async () => {
    let release!: () => void;
    answer = () =>
      new Promise((resolve) => {
        release = () => resolve({ content: [], structuredContent: {} });
      });
    const call = runtime.call("a", LIST, { tier: "core" });
    await vi.waitFor(() => expect(opened[0]?.calls).toHaveLength(1));

    local.endHelpSession("a");

    expect(heldEnded).toEqual(["a"]);
    expect(retired).toEqual([]);
    release();
    await call;
  });
});
