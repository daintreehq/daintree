import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOST_LIST_PROJECTS_MAX,
  HostListResultSchema,
} from "../../../../shared/types/hostControl.js";
import {
  HostCallRuntime,
  type HostCallerRefusal,
  type HostCallRuntimeDeps,
  type ObservedHost,
  type OpenRun,
} from "../HostCallRuntime.js";
import type { HostWatchListener } from "../HostWatches.js";
import { HOST_CONTROL_UNAVAILABLE_MESSAGE } from "../../../services/mcp-server/hostControlTools.js";

const RUN_A: OpenRun = {
  projectId: "proj-1",
  slot: 0,
  sessionId: "a",
  terminalId: "t-a",
  launchGeneration: 1,
};

function host(overrides: Partial<ObservedHost> = {}): ObservedHost {
  return {
    hostId: "studio",
    name: "studio-01",
    connection: { status: "disconnected" },
    lastSeenAt: null,
    summary: null,
    ...overrides,
  };
}

const CONNECTED = {
  status: "connected",
  rttMs: 12,
  handshake: {
    version: "1.0.0",
    commit: "abc1234",
    protocolVersion: 12,
    platform: "linux",
    arch: "x64",
  },
} as const;

describe("HostCallRuntime (#13493, #13496)", () => {
  let hosts: ObservedHost[];
  let runs: Map<string, OpenRun>;
  let control: Set<string>;
  let listHostProjects: ReturnType<
    typeof vi.fn<(hostId: string) => Promise<Array<{ id: string; name: string; path: string }>>>
  >;
  let runtime: HostCallRuntime;
  let clock: number;

  beforeEach(() => {
    clock = 1000;
    hosts = [host()];
    runs = new Map([["a", RUN_A]]);
    control = new Set(["studio"]);
    listHostProjects = vi.fn(async (_hostId: string) => [
      {
        id: "proj-2",
        name: "website",
        path: "/repos/website",
        frontendAttached: false,
        driver: "away" as const,
      },
      { id: "proj-3", name: "api", path: "/repos/api" },
    ]);
    runtime = new HostCallRuntime({
      getSessionLane: (id) => (runs.has(id) ? { projectId: "proj-1", slot: 0 } : null),
      callerRun: (id) => runs.get(id) ?? null,
      client: () => null,
      hosts: () => hosts,
      now: () => clock,
      clock: () => ({ wall: clock, mono: clock }),
      inLocalView: () => true,
      controlEnabled: (hostId) => control.has(hostId),
      listHostProjects,
    });
  });

  describe("who may call", () => {
    it("refuses a session with no run of its own here, in words naming who may call", async () => {
      runs.clear();
      await expect(runtime.list("a")).resolves.toEqual({
        ok: false,
        code: "NOT_ELIGIBLE",
        message: expect.stringMatching(/Daintree Assistant running on this machine/),
      });
    });

    it("offers nothing once disposed", async () => {
      runtime.dispose();
      expect(runtime.isCallReachable("a")).toBe(false);
      // Its sessions are told the tools are missing here, not that they aren't assistants.
      await expect(runtime.list("a")).resolves.toEqual({
        ok: false,
        code: "NOT_ELIGIBLE",
        message: HOST_CONTROL_UNAVAILABLE_MESSAGE,
      });
      expect(runtime.callerRefusal("a")).toBe(HOST_CONTROL_UNAVAILABLE_MESSAGE);
    });

    it("tells a session what it lacks, the same before its arguments are read and at the call (#18164)", async () => {
      const lacking = new Map<string, HostCallerRefusal>();
      const told = new HostCallRuntime({
        getSessionLane: () => ({ projectId: "proj-1", slot: 0 }),
        callerRun: (id) => lacking.get(id) ?? runs.get(id) ?? null,
        client: () => null,
        hosts: () => hosts,
        inLocalView: () => true,
        listHostProjects,
      });
      const reasons: HostCallerRefusal[] = [
        "ended",
        "replaced",
        "remote-view",
        "no-window",
        "terminal-down",
      ];
      const texts = new Set<string>();
      for (const reason of reasons) {
        // The boundary found a run; by the time the call settles, the session has lost it.
        lacking.delete("a");
        expect(told.callerRefusal("a")).toBeNull();
        lacking.set("a", reason);
        expect(told.callerRefusal("a")).not.toBeNull();
        const answer = await told.list("a");
        expect(answer).toEqual({
          ok: false,
          code: "NOT_ELIGIBLE",
          message: told.callerRefusal("a"),
        });
        texts.add((answer as { message: string }).message);
      }
      // Each says what that session lacks, not who may call.
      expect(texts.size).toBe(reasons.length);
      for (const text of texts) {
        expect(text).not.toMatch(/Daintree Assistant running on this machine/);
      }
      expect(lacking.get("a")).toBe("terminal-down");
      expect(told.callerRefusal("a")).toMatch(/no running terminal/);
      lacking.set("a", "no-window");
      expect(told.callerRefusal("a")).toMatch(/window of its project on this machine/);
      expect(listHostProjects).not.toHaveBeenCalled();
    });
  });

  describe("host.list", () => {
    it("lists every host as observed, naming a connected controlled host's projects", async () => {
      hosts = [
        host({
          connection: CONNECTED,
          lastSeenAt: 900,
          summary: {
            sampledAt: 950,
            cpuPercent: 40,
            platform: "darwin",
            cpuLogicalCoreCount: 14,
            memoryTotalBytes: 32e9,
            memoryUsedBytes: 20e9,
            cpuLoadAverage1m: 6.4,
            cpuPerformanceCoreCount: 10,
            cpuEfficiencyCoreCount: 4,
            cpuPerformancePercent: 65,
            cpuEfficiencyPercent: 9.5,
            memoryPressure: null,
            thermal: "nominal",
            agentsObserved: { working: 2, waiting: 1, idle: 0 },
          } as never,
        }),
        host({ hostId: "off", name: "laptop", connection: CONNECTED }),
      ];
      const listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(HostListResultSchema.parse(listed.value)).toEqual(listed.value);
      expect(listed.value.hosts).toEqual([
        {
          hostId: "studio",
          name: "studio-01",
          connection: "connected",
          link: {
            status: "connected",
            attempt: null,
            restarting: false,
            hostModeOff: false,
            stoppedRetrying: null,
            disconnectedByPerson: false,
            quietSince: null,
            mismatch: null,
          },
          build: {
            source: "connected",
            handshake: {
              version: "1.0.0",
              commit: "abc1234",
              protocolVersion: 12,
              platform: "linux",
              arch: "x64",
            },
          },
          // The summary in this fixture names no CLIs: unknown, never "none installed".
          agentClis: { coverage: "unknown", sampledAt: 950, installed: [], omitted: 0 },
          rttMs: 12,
          lastSeenAt: 900,
          load: {
            sampledAt: 950,
            receivedAt: null,
            ageMs: 50,
            stale: false,
            staleReason: null,
            platform: "darwin",
            cpuPercent: 40,
            cpuLogicalCores: 14,
            cpuBusyCores: 5.6,
            cpuIdleCores: 8.4,
            memoryTotalBytes: 32e9,
            memoryUsedBytes: 20e9,
            memoryAvailableBytes: 12e9,
            memoryCapacityReported: true,
            memoryPressure: null,
            thermal: "nominal",
          },
          agentsObserved: { working: 2, waiting: 1, idle: 0 },
          // As the host said it; an older host that didn't is unknown, not unattached.
          // Who has control (#18355) only where the host said.
          projects: [
            { projectId: "proj-2", name: "website", frontendAttached: false, driver: "away" },
            { projectId: "proj-3", name: "api", frontendAttached: null },
          ],
          projectInventory: {
            complete: true,
            total: 2,
            offset: 0,
            omitted: 0,
            nextCursor: null,
            listChanged: false,
          },
          control: true,
        },
        {
          hostId: "off",
          name: "laptop",
          connection: "connected",
          link: {
            status: "connected",
            attempt: null,
            restarting: false,
            hostModeOff: false,
            stoppedRetrying: null,
            disconnectedByPerson: false,
            quietSince: null,
            mismatch: null,
          },
          build: {
            source: "connected",
            handshake: {
              version: "1.0.0",
              commit: "abc1234",
              protocolVersion: 12,
              platform: "linux",
              arch: "x64",
            },
          },
          agentClis: { coverage: "unknown", sampledAt: null, installed: [], omitted: 0 },
          rttMs: 12,
          lastSeenAt: null,
          load: null,
          agentsObserved: null,
          // Its switch is off, so nothing is read from it.
          projects: null,
          projectInventory: null,
          control: false,
        },
      ]);
      expect(listHostProjects).toHaveBeenCalledTimes(1);
    });

    describe("load", () => {
      const fresh = {
        sampledAt: 990,
        platform: "linux",
        cpuPercent: 50,
        cpuLogicalCoreCount: 8,
        memoryPressure: "warn",
        memoryUsedBytes: 4e9,
        memoryTotalBytes: 16e9,
        thermal: "fair",
      };

      /** A frame that arrived at `at` with its age bounded then, as the metrics client records it. */
      const receipt = (
        at: number,
        maxAgeMs: number | null,
        hostAgeMs = maxAgeMs,
        timed = true
      ) => ({
        receivedAt: at,
        at: { wall: at, mono: at },
        hostAgeMs,
        maxAgeMs,
        timed,
      });

      async function loadOf(
        summary: object,
        summaryReceipt: ReturnType<typeof receipt> | null = null
      ) {
        hosts = [host({ connection: CONNECTED, summary: summary as never, summaryReceipt })];
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(HostListResultSchema.parse(listed.value)).toEqual(listed.value);
        return listed.value.hosts[0]?.load;
      }

      it("nulls the live figures of a stale sample but keeps what hardware fixes", async () => {
        const load = await loadOf({ ...fresh, sampledAt: 1000 - 16_000 }, receipt(1000, 16_000));
        expect(load).toMatchObject({
          stale: true,
          staleReason: "age-limit",
          ageMs: 16_000,
          cpuLogicalCores: 8,
          memoryTotalBytes: 16e9,
          cpuPercent: null,
          cpuBusyCores: null,
          cpuIdleCores: null,
          memoryUsedBytes: null,
          memoryAvailableBytes: null,
          memoryPressure: null,
          thermal: null,
        });
      });

      it("treats a timestamp far from this clock, with nothing to bound it, as clock-uncertain", async () => {
        for (const sampledAt of [1000 + 60_000, 1000 - 60_000]) {
          expect(
            await loadOf({ ...fresh, sampledAt }, receipt(1000, null, null, false))
          ).toMatchObject({
            stale: true,
            staleReason: "clock-uncertain",
            ageMs: null,
            receivedAt: 1000,
            cpuPercent: null,
            memoryAvailableBytes: null,
          });
        }
      });

      it("trusts a bounded sample whatever the host's clock says (#14462)", async () => {
        for (const sampledAt of [1000 + 60_000, 1000 - 60_000]) {
          const load = await loadOf({ ...fresh, sampledAt }, receipt(1000, 2000));
          expect(load).toMatchObject({
            sampledAt,
            receivedAt: 1000,
            ageMs: 2000,
            stale: false,
            staleReason: null,
            cpuPercent: 50,
            memoryAvailableBytes: 12e9,
            memoryPressure: "warn",
          });
        }
      });

      it("keeps a cached sample stale when it arrives now, however near its timestamp looks", async () => {
        const load = await loadOf({ ...fresh, sampledAt: 990 }, receipt(1000, null, 600_000));
        expect(load).toMatchObject({
          stale: true,
          staleReason: "age-limit",
          ageMs: null,
          cpuPercent: null,
        });
      });

      it("ages a bounded sample by this Shell's clocks after it arrived, its CLIs with it", async () => {
        const agentClis = [{ agentId: "claude", version: "2.1.0" }];
        hosts = [
          host({
            connection: CONNECTED,
            summary: { ...fresh, sampledAt: 1e12, agentClis } as never,
            summaryReceipt: receipt(1000, 4000),
          }),
        ];
        let listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: false, ageMs: 4000 });
        expect(listed.value.hosts[0]?.agentClis.coverage).toBe("observed");
        clock += 12_000;
        listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]?.load).toMatchObject({ stale: true, ageMs: 16_000 });
        expect(listed.value.hosts[0]?.agentClis.coverage).toBe("stale");
      });

      it("gives no used or available memory for an older host, and no cores it never reported", async () => {
        const { cpuLogicalCoreCount: _omitted, ...older } = fresh;
        expect(await loadOf(older)).toMatchObject({
          stale: false,
          memoryCapacityReported: false,
          memoryUsedBytes: null,
          memoryAvailableBytes: null,
          memoryTotalBytes: 16e9,
          cpuLogicalCores: null,
          cpuBusyCores: null,
          cpuPercent: 50,
        });
      });

      it("keeps a measured zero apart from an unmeasured reading", async () => {
        expect(await loadOf({ ...fresh, cpuPercent: 0 })).toMatchObject({
          cpuBusyCores: 0,
          cpuIdleCores: 8,
        });
        expect(await loadOf({ ...fresh, cpuPercent: null, memoryUsedBytes: null })).toMatchObject({
          cpuBusyCores: null,
          cpuIdleCores: null,
          memoryUsedBytes: null,
          memoryAvailableBytes: null,
          memoryTotalBytes: 16e9,
        });
      });

      it("ages a sample by the time the whole answer took, not the time it was read", async () => {
        hosts = [
          host({
            connection: CONNECTED,
            summary: { ...fresh, sampledAt: 1000 - 14_000 } as never,
            summaryReceipt: receipt(1000, 14_000),
          }),
        ];
        listHostProjects.mockImplementation(async () => {
          clock += 5000;
          return [];
        });
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]?.load).toMatchObject({
          stale: true,
          ageMs: 19_000,
          cpuPercent: null,
        });
      });

      it("ages a sample's CLIs by the same clock as its load (#14461)", async () => {
        const agentClis = [{ agentId: "claude", version: "2.1.0" }];
        hosts = [
          host({
            connection: CONNECTED,
            summary: { ...fresh, sampledAt: 1000 - 14_000, agentClis } as never,
          }),
        ];
        listHostProjects.mockImplementation(async () => {
          clock += 5000;
          return [];
        });
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]?.agentClis).toEqual({
          coverage: "stale",
          sampledAt: 1000 - 14_000,
          installed: agentClis,
          omitted: 0,
        });
      });

      it("keeps a small positive load from rounding to idle-looking zero", async () => {
        expect(await loadOf({ ...fresh, cpuPercent: 0.4 })).toMatchObject({ cpuBusyCores: 0.03 });
      });

      it("lists a Linux host's raw readings and the scope they describe, with no invented bands", async () => {
        const linux = {
          ...fresh,
          memoryPressure: null,
          thermal: null,
          metricsScope: "cgroup",
          memoryPressureSomeAvg10: 2.5,
          temperatureCelsius: 55,
          temperatureZone: "x86_pkg_temp (thermal_zone0)",
        };
        expect(await loadOf(linux)).toMatchObject({
          memoryPressure: null,
          thermal: null,
          metricsScope: "cgroup",
          memoryPressureSomeAvg10: 2.5,
          temperatureCelsius: 55,
          temperatureZone: "x86_pkg_temp (thermal_zone0)",
        });
        expect(
          await loadOf({ ...linux, sampledAt: 1000 - 16_000 }, receipt(1000, 16_000))
        ).toMatchObject({
          stale: true,
          metricsScope: "cgroup",
          memoryPressureSomeAvg10: null,
          temperatureCelsius: null,
          temperatureZone: null,
        });
      });

      it("counts busy and idle cores against a cgroup's fractional quota", async () => {
        expect(await loadOf({ ...fresh, cpuPercent: 50, cpuCapacityCores: 1.5 })).toMatchObject({
          cpuLogicalCores: 8,
          cpuBusyCores: 0.75,
          cpuIdleCores: 0.75,
        });
      });

      it("omits the Linux readings a host never reported", async () => {
        const load = await loadOf(fresh);
        expect(load).not.toHaveProperty("metricsScope");
        expect(load).not.toHaveProperty("memoryPressureSomeAvg10");
        expect(load).not.toHaveProperty("temperatureCelsius");
      });
    });

    it("drops a disconnected host's agent tally and reads none of its projects", async () => {
      hosts = [host({ summary: { sampledAt: 1, agentsObserved: { working: 3 } } as never })];
      const listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]).toMatchObject({
        connection: "disconnected",
        agentsObserved: null,
        projects: null,
      });
      expect(listHostProjects).not.toHaveBeenCalled();
    });

    describe("observed link, build and CLIs (#14461)", () => {
      const HANDSHAKE = CONNECTED.handshake;
      const CLIS = [
        { agentId: "claude", version: "2.1.0" },
        { agentId: "gemini", version: null },
      ];
      const LIVE_SUMMARY = {
        sampledAt: 990,
        platform: "linux",
        memoryPressure: null,
        thermal: null,
        agentClis: CLIS,
      } as never;

      it("tells apart the ways a host is down, carrying no transport text", async () => {
        hosts = [
          host({ hostId: "manual", disconnectedByPerson: true }),
          host({
            hostId: "mode-off",
            connection: {
              status: "unreachable",
              lastSeenAt: 500,
              detail: "no discovery file at /home/greg/.daintree/host.json",
              hostModeOff: true,
              stoppedRetrying: true,
            },
          }),
          host({
            hostId: "denied",
            connection: {
              status: "unreachable",
              lastSeenAt: null,
              detail: "Permission denied (publickey)",
              stoppedRetrying: true,
            },
          }),
          host({
            hostId: "old",
            connection: {
              status: "version-mismatch",
              mismatch: { kind: "protocol", local: 12, remote: 11 },
              remote: { ...HANDSHAKE, protocolVersion: 11 },
            },
          }),
        ];
        control = new Set();
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(HostListResultSchema.parse(listed.value)).toEqual(listed.value);
        // The old projection, still there for older readers, says the same of all four.
        expect(new Set(listed.value.hosts.map((h) => h.connection))).toEqual(
          new Set(["disconnected"])
        );
        const links = listed.value.hosts.map((h) => h.link);
        expect(new Set(links.map((link) => JSON.stringify(link))).size).toBe(4);
        expect(links[0]).toMatchObject({ status: "disconnected", disconnectedByPerson: true });
        expect(links[1]).toMatchObject({ status: "unreachable", hostModeOff: true });
        expect(links[2]).toMatchObject({
          status: "unreachable",
          hostModeOff: false,
          stoppedRetrying: true,
        });
        expect(links[3]).toMatchObject({
          status: "version-mismatch",
          mismatch: { kind: "protocol", local: "12", remote: "11" },
        });
        expect(listed.value.hosts[3]?.build).toEqual({
          source: "rejected",
          handshake: { ...HANDSHAKE, protocolVersion: 11 },
        });
        const text = JSON.stringify(listed.value);
        expect(text).not.toContain("publickey");
        expect(text).not.toContain("discovery file");
      });

      it("keeps a connected host with another build connected, naming the difference", async () => {
        hosts = [
          host({
            connection: {
              ...CONNECTED,
              buildMismatch: { kind: "version", local: "1.0.1", remote: "1.0.0" },
            },
          }),
        ];
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]).toMatchObject({
          connection: "connected",
          link: {
            status: "connected",
            mismatch: { kind: "version", local: "1.0.1", remote: "1.0.0" },
          },
          build: { source: "connected", handshake: HANDSHAKE },
        });
      });

      it("lists a connected host's CLIs even when it has no projects registered", async () => {
        listHostProjects.mockResolvedValueOnce([]);
        hosts = [
          host({
            connection: CONNECTED,
            summary: LIVE_SUMMARY,
          }),
        ];
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(HostListResultSchema.parse(listed.value)).toEqual(listed.value);
        expect(listed.value.hosts[0]).toMatchObject({
          projects: [],
          agentClis: { coverage: "observed", sampledAt: 990, installed: CLIS, omitted: 0 },
        });
      });

      it("keeps a disconnected host's CLIs as stale and its build as last seen", async () => {
        hosts = [
          host({
            lastHandshake: HANDSHAKE,
            summary: { sampledAt: 999, platform: "linux", agentClis: CLIS } as never,
          }),
          host({ hostId: "never", name: "new-box" }),
        ];
        control = new Set();
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]).toMatchObject({
          build: { source: "last-seen", handshake: HANDSHAKE },
          agentClis: { coverage: "stale", installed: CLIS },
        });
        // No summary ever: unknown, never an empty inventory.
        expect(listed.value.hosts[1]).toMatchObject({
          build: { source: "unknown", handshake: null },
          agentClis: { coverage: "unknown", sampledAt: null, installed: [] },
        });
      });

      it("keeps a host's switch off: its CLIs are listed, nothing is read from it", async () => {
        control = new Set();
        hosts = [
          host({
            connection: CONNECTED,
            summary: LIVE_SUMMARY,
          }),
        ];
        const listed = await runtime.list("a");
        if (!listed.ok) throw new Error("refused");
        expect(listed.value.hosts[0]).toMatchObject({
          control: false,
          projects: null,
          agentClis: { coverage: "observed" },
        });
        expect(listHostProjects).not.toHaveBeenCalled();
      });
    });

    describe("a host this Shell holds no link to", () => {
      function dialing(
        connect: (hostId: string) => Promise<unknown>,
        extra: Partial<HostCallRuntimeDeps> = {}
      ): HostCallRuntime {
        return new HostCallRuntime({
          getSessionLane: (id) => (runs.has(id) ? { projectId: "proj-1", slot: 0 } : null),
          callerRun: (id) => runs.get(id) ?? null,
          client: () => null,
          hosts: () => hosts,
          inLocalView: () => true,
          controlEnabled: (hostId) => control.has(hostId),
          listHostProjects,
          connect,
          ...extra,
        });
      }

      it("dials one with control on, and lists it as it is once connected", async () => {
        hosts = [host({ hostId: "studio" }), host({ hostId: "off", name: "laptop" })];
        const agentClis = [{ agentId: "codex", version: "0.9.1" }];
        const connect = vi.fn(async (hostId: string) => {
          hosts = hosts.map((h) =>
            h.hostId === hostId
              ? {
                  ...h,
                  connection: CONNECTED,
                  summary: {
                    // This runtime reads the real clock.
                    sampledAt: Date.now(),
                    platform: "linux",
                    memoryPressure: null,
                    thermal: null,
                    agentClis,
                  } as never,
                }
              : h
          );
        });
        const listed = await dialing(connect).list("a");
        if (!listed.ok) throw new Error("refused");
        expect(connect.mock.calls.map(([hostId]) => hostId)).toEqual(["studio"]);
        expect(listed.value.hosts[0]).toMatchObject({
          hostId: "studio",
          connection: "connected",
          link: { status: "connected" },
          build: { source: "connected", handshake: CONNECTED.handshake },
          agentClis: { coverage: "observed", installed: agentClis },
          projects: [
            { projectId: "proj-2", name: "website" },
            { projectId: "proj-3", name: "api" },
          ],
        });
        expect(listed.value.hosts[1]).toMatchObject({ connection: "disconnected", projects: null });
      });

      describe("a summary an earlier link brought (#15736)", () => {
        // Ten milliseconds old by this runtime's clock: it would pass for live.
        const held = (agents: { working: number; waiting: number; idle: number }) =>
          ({
            sampledAt: 990,
            platform: "linux",
            cpuPercent: 80,
            cpuLogicalCoreCount: 8,
            memoryTotalBytes: 16e9,
            memoryUsedBytes: 12e9,
            memoryPressure: "warn",
            thermal: null,
            agentClis: [{ agentId: "codex", version: "0.9.1" }],
            agentsObserved: agents,
          }) as never;
        const PREVIOUS = held({ working: 3, waiting: 1, idle: 0 });
        const receipt = (receivedAt: number, maxAgeMs: number) => ({
          receivedAt,
          at: { wall: receivedAt, mono: receivedAt },
          hostAgeMs: 0,
          maxAgeMs,
          timed: true,
        });

        let listener: HostWatchListener | null;
        let unsubscribed: number;
        const watchHosts = (next: HostWatchListener) => {
          listener = next;
          return () => {
            listener = null;
            unsubscribed += 1;
          };
        };

        beforeEach(() => {
          listener = null;
          unsubscribed = 0;
          hosts = [host({ summary: PREVIOUS, summaryFromCurrentLink: false })];
        });

        /** The dial connects; the summary still held is the one an earlier link brought. */
        const reconnect = async (hostId: string) => {
          hosts = hosts.map((h) =>
            h.hostId === hostId ? { ...h, connection: CONNECTED, summaryFromCurrentLink: false } : h
          );
        };

        const listing = (
          connect: (hostId: string) => Promise<unknown>,
          extra: Partial<HostCallRuntimeDeps> = {}
        ) =>
          dialing(connect, {
            now: () => clock,
            clock: () => ({ wall: clock, mono: clock }),
            ...extra,
          });

        /** The studio's next observation: a summary the link open now brought. */
        const arrive = (summary: never, from = receipt(clock, 0)) => {
          hosts = hosts.map((h) =>
            h.hostId === "studio"
              ? { ...h, summary, summaryReceipt: from, summaryFromCurrentLink: true }
              : h
          );
        };

        it("presents neither its load nor its agents as live after a redial", async () => {
          const listed = await listing(reconnect).list("a");
          if (!listed.ok) throw new Error("refused");
          expect(HostListResultSchema.parse(listed.value)).toEqual(listed.value);
          expect(listed.value.hosts[0]).toMatchObject({
            connection: "connected",
            agentsObserved: null,
            load: {
              stale: true,
              staleReason: "earlier-link",
              cpuPercent: null,
              memoryUsedBytes: null,
              memoryPressure: null,
              // What hardware fixes is still true of the machine.
              cpuLogicalCores: 8,
              memoryTotalBytes: 16e9,
            },
            agentClis: { coverage: "stale" },
          });
        });

        it("says the same of a host already connected again, without waiting", async () => {
          hosts = [
            host({ connection: CONNECTED, summary: PREVIOUS, summaryFromCurrentLink: false }),
          ];
          const connect = vi.fn(async () => undefined);
          const listed = await listing(connect, { watchHosts }).list("a");
          if (!listed.ok) throw new Error("refused");
          expect(connect).not.toHaveBeenCalled();
          expect(unsubscribed).toBe(0);
          expect(listed.value.hosts[0]).toMatchObject({
            agentsObserved: null,
            load: { stale: true, staleReason: "earlier-link" },
          });
        });

        it("lists what the new link sends first when it comes soon after the dial", async () => {
          vi.useFakeTimers();
          try {
            hosts = [
              // Already current, and first: only the studio's own observation ends its wait.
              host({
                hostId: "elsewhere",
                name: "laptop",
                connection: CONNECTED,
                summary: held({ working: 9, waiting: 9, idle: 9 }),
                summaryFromCurrentLink: true,
              }),
              host({
                summary: PREVIOUS,
                summaryReceipt: receipt(400, 60_000),
                summaryFromCurrentLink: false,
              }),
            ];
            const pending = listing(reconnect, { watchHosts }).list("a");
            await vi.advanceTimersByTimeAsync(400);
            expect(listener).not.toBeNull();
            expect(unsubscribed).toBe(0);

            arrive(held({ working: 0, waiting: 2, idle: 1 }));
            listener?.summary("elsewhere");
            expect(unsubscribed).toBe(0);
            listener?.summary("studio");

            const listed = await pending;
            if (!listed.ok) throw new Error("refused");
            expect(listed.value.hosts.find((h) => h.hostId === "studio")).toMatchObject({
              agentsObserved: { working: 0, waiting: 2, idle: 1 },
              // Its own receipt, not the expired one the earlier link's summary had.
              load: { stale: false, staleReason: null, cpuPercent: 80, receivedAt: 1000, ageMs: 0 },
              agentClis: { coverage: "observed" },
            });
            expect(unsubscribed).toBe(1);
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it.each([
          ["already held as it subscribes", false],
          ["told synchronously as it subscribes", true],
        ])("takes a first summary %s", async (_case, tell) => {
          vi.useFakeTimers();
          try {
            const off = vi.fn();
            const subscribe = (next: HostWatchListener) => {
              arrive(held({ working: 1, waiting: 0, idle: 0 }));
              if (tell) next.summary("studio");
              return off;
            };
            let settled = false;
            const pending = listing(reconnect, { watchHosts: subscribe })
              .list("a")
              .finally(() => (settled = true));
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(true);
            const listed = await pending;
            if (!listed.ok) throw new Error("refused");
            expect(listed.value.hosts[0]?.agentsObserved).toEqual({
              working: 1,
              waiting: 0,
              idle: 0,
            });
            expect(off).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it("waits for that first summary only briefly, then says the held one predates the link", async () => {
          vi.useFakeTimers();
          try {
            let settled = false;
            const pending = listing(reconnect, { watchHosts })
              .list("a")
              .finally(() => (settled = true));
            await vi.advanceTimersByTimeAsync(1_000);
            // Another host's summary, or one more from the old link, ends nothing.
            listener?.summary("elsewhere");
            listener?.summary("studio");
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(false);

            await vi.advanceTimersByTimeAsync(600);
            const listed = await pending;
            if (!listed.ok) throw new Error("refused");
            expect(listed.value.hosts[0]).toMatchObject({
              agentsObserved: null,
              load: { stale: true, staleReason: "earlier-link" },
            });
            expect(unsubscribed).toBe(1);
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it.each([
          [
            "drops again",
            () => {
              hosts = hosts.map((h) => ({ ...h, connection: { status: "disconnected" } }));
            },
          ],
          [
            "is removed",
            () => {
              hosts = [];
            },
          ],
          [
            "has its control switched off",
            () => {
              control.delete("studio");
            },
          ],
        ])("stops waiting as soon as the host %s", async (_case, change) => {
          vi.useFakeTimers();
          try {
            let settled = false;
            const pending = listing(reconnect, { watchHosts })
              .list("a")
              .finally(() => (settled = true));
            await vi.advanceTimersByTimeAsync(100);
            expect(settled).toBe(false);
            change();
            listener?.changed();
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(true);

            const listed = await pending;
            if (!listed.ok) throw new Error("refused");
            expect(listed.value.hosts[0]).toMatchObject({ agentsObserved: null });
            expect(unsubscribed).toBe(1);
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it("says the held one predates the link when it can't listen for the next", async () => {
          vi.useFakeTimers();
          try {
            const listed = await listing(reconnect, {
              watchHosts: () => {
                throw new Error("nothing to hear with");
              },
            }).list("a");
            if (!listed.ok) throw new Error("refused");
            expect(listed.value.hosts[0]).toMatchObject({
              agentsObserved: null,
              load: { stale: true, staleReason: "earlier-link" },
            });
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });

        it("lets the wait go when the runtime is disposed", async () => {
          vi.useFakeTimers();
          try {
            const runtime = listing(reconnect, { watchHosts });
            const pending = runtime.list("a");
            await vi.advanceTimersByTimeAsync(100);
            expect(listener).not.toBeNull();
            runtime.dispose();
            await pending;
            expect(unsubscribed).toBe(1);
            expect(vi.getTimerCount()).toBe(0);
          } finally {
            vi.useRealTimers();
          }
        });
      });

      it("never redials a host whose link reported why it is down", async () => {
        hosts = [
          host({
            connection: { status: "unreachable", lastSeenAt: null, detail: "ssh: no route" },
          }),
        ];
        const connect = vi.fn(async () => undefined);
        const listed = await dialing(connect).list("a");
        if (!listed.ok) throw new Error("refused");
        expect(connect).not.toHaveBeenCalled();
        expect(listed.value.hosts[0]?.connection).toBe("disconnected");
      });

      it("waits for a dial up to its bound, then lists the host as disconnected", async () => {
        vi.useFakeTimers();
        try {
          const connect = vi.fn((_hostId: string) => new Promise<never>(() => {}));
          let settled = false;
          const pending = dialing(connect)
            .list("a")
            .finally(() => (settled = true));
          await vi.advanceTimersByTimeAsync(7_000);
          expect(connect).toHaveBeenCalledTimes(1);
          expect(settled).toBe(false);

          await vi.advanceTimersByTimeAsync(2_000);
          const listed = await pending;
          if (!listed.ok) throw new Error("refused");
          expect(listed.value.hosts[0]).toMatchObject({
            connection: "disconnected",
            projects: null,
          });
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the other hosts when one dial throws or rejects", async () => {
        hosts = [
          host({ hostId: "studio" }),
          host({ hostId: "laptop", name: "laptop" }),
          host({ hostId: "mini", name: "mini" }),
        ];
        control = new Set(["studio", "laptop", "mini"]);
        const connect = vi.fn(async (hostId: string) => {
          if (hostId === "laptop") throw new Error("no such transport");
          if (hostId === "mini") return Promise.reject(new Error("ssh refused"));
          hosts = hosts.map((h) => (h.hostId === hostId ? { ...h, connection: CONNECTED } : h));
        });
        const throwing = dialing((hostId) => {
          if (hostId === "laptop") throw new Error("thrown before a promise");
          return connect(hostId);
        });

        const listed = await throwing.list("a");

        if (!listed.ok) throw new Error(`refused: ${listed.code}`);
        expect(listed.value.hosts.map((h) => [h.hostId, h.connection])).toEqual([
          ["studio", "connected"],
          ["laptop", "disconnected"],
          ["mini", "disconnected"],
        ]);
      });
    });

    it("names no projects when the host can't say, and caps how many it names", async () => {
      hosts = [host({ connection: CONNECTED })];
      listHostProjects.mockRejectedValueOnce(new Error("link dropped"));
      let listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.projects).toBeNull();

      listHostProjects.mockResolvedValueOnce(
        Array.from({ length: HOST_LIST_PROJECTS_MAX + 5 }, (_, index) => ({
          id: `p-${index}`,
          name: `Project ${index}`,
          path: `/repos/${index}`,
        }))
      );
      listed = await runtime.list("a");
      if (!listed.ok) throw new Error("refused");
      expect(listed.value.hosts[0]?.projects).toHaveLength(HOST_LIST_PROJECTS_MAX);
    });
  });
});
