import { describe, expect, it } from "vitest";
import { FrameDecoder, Lane, encodeFrame } from "../frames.js";
import {
  BulkKind,
  ControlKind,
  InteractiveKind,
  RpcKind,
  frameToMessage,
  messageToFrame,
  type GoodbyeMessage,
  type HelloMessage,
  type HostSummaryFrame,
} from "../messages.js";
import { parseInboundFrame } from "../schemas.js";
import { TEST_HANDSHAKE } from "./linkTestUtils.js";
import {
  MAX_HOST_SUMMARY_DRIVERS,
  type HostMetricsSummary,
} from "../../../../shared/types/remoteHosts.js";

const hostSummary = (extra: object) =>
  parseInboundFrame(
    messageToFrame({
      lane: Lane.CONTROL,
      kind: ControlKind.HOST_SUMMARY,
      body: {
        hostId: "local",
        sampledAt: 1,
        platform: "darwin",
        cpuPercent: null,
        memoryPressure: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        swapUsedBytes: null,
        swapTotalBytes: null,
        thermal: null,
        cpuPressure: null,
        agentsObserved: null,
        projectCount: null,
        worktreeCount: null,
        driver: null,
        agentClis: [],
        ...extra,
      },
    } as never)
  ).body as HostMetricsSummary;

describe("link messages", () => {
  it("reads a reconnect ask's Disconnect number, an unknown one, and an older Shell's ask with none", () => {
    const hello = (extra: object) =>
      parseInboundFrame(
        messageToFrame({
          lane: Lane.CONTROL,
          kind: ControlKind.HELLO,
          body: {
            handshake: TEST_HANDSHAKE,
            token: "t",
            client: { clientId: "c", clientName: "n", platform: "linux" },
            resumeSessionId: null,
            reconnect: true,
            ...extra,
          },
        } as never)
      ).body as HelloMessage;
    expect(hello({ reconnectEpoch: 7 }).reconnectEpoch).toBe(7);
    expect(hello({ reconnectEpoch: null }).reconnectEpoch).toBeNull();
    expect(hello({})).not.toHaveProperty("reconnectEpoch");
    // One this side can't read names no Disconnect it knows, which isn't an older Shell's none.
    for (const unreadable of [-1, 1.5, "7", Number.MAX_SAFE_INTEGER + 1]) {
      expect(hello({ reconnectEpoch: unreadable }).reconnectEpoch).toBeNull();
    }
  });

  it("reads a GOODBYE's Disconnect number, and drops one it can't read", () => {
    const goodbye = (extra: object) =>
      parseInboundFrame(
        messageToFrame({
          lane: Lane.CONTROL,
          kind: ControlKind.GOODBYE,
          body: { reason: "disconnected by host", ...extra },
        } as never)
      ).body as GoodbyeMessage;
    expect(goodbye({ disconnectEpoch: 3 })).toEqual({
      reason: "disconnected by host",
      disconnectEpoch: 3,
    });
    expect(goodbye({})).not.toHaveProperty("disconnectEpoch");
    expect(goodbye({ disconnectEpoch: -2 }).disconnectEpoch).toBeUndefined();
    expect(goodbye({ disconnectEpoch: "3" }).disconnectEpoch).toBeUndefined();
  });

  it("frames a structured message's encoded body without copying it", () => {
    const frame = messageToFrame({
      lane: Lane.CONTROL,
      kind: ControlKind.PING,
      body: { sentAt: 12, nonce: 3 },
    });
    const wire = encodeFrame(frame);

    expect(wire.buffer).toBe(frame.payload.buffer);
    const [decoded] = new FrameDecoder().push(wire);
    expect(frameToMessage(decoded!)).toEqual({
      lane: Lane.CONTROL,
      kind: ControlKind.PING,
      body: { sentAt: 12, nonce: 3 },
    });
  });

  it("carries a summary's CPU scale and clusters, and one from a host that sends none", () => {
    const cpu = {
      cpuLogicalCoreCount: 14,
      cpuLoadAverage1m: 6.4,
      cpuPerformanceCoreCount: 10,
      cpuEfficiencyCoreCount: 4,
      cpuPerformancePercent: 65,
      cpuEfficiencyPercent: 9.5,
    };
    expect(hostSummary(cpu)).toMatchObject(cpu);
    const unknown = Object.fromEntries(Object.keys(cpu).map((key) => [key, null]));
    expect(hostSummary(unknown)).toMatchObject(unknown);
    const legacy = hostSummary({});
    for (const key of Object.keys(cpu)) expect(legacy).not.toHaveProperty(key);
    expect(() => hostSummary({ cpuLogicalCoreCount: 0 })).toThrow();
    expect(() => hostSummary({ cpuPerformancePercent: 101 })).toThrow();
    expect(() => hostSummary({ cpuLoadAverage1m: -1 })).toThrow();
  });

  it("carries a Linux host's raw observations, and one from a host that sends none", () => {
    const linux = {
      metricsScope: "cgroup",
      cpuCapacityCores: 1.5,
      memoryPressureSomeAvg10: 2.5,
      temperatureCelsius: 55,
      temperatureZone: "x86_pkg_temp (thermal_zone0)",
    };
    expect(hostSummary(linux)).toMatchObject(linux);
    const unknown = Object.fromEntries(Object.keys(linux).map((key) => [key, null]));
    expect(hostSummary(unknown)).toMatchObject(unknown);
    const capped = { cpuLogicalCoreCount: null, cpuCapacityCores: 0.5, metricsScope: "cgroup" };
    expect(hostSummary(capped)).toMatchObject(capped);
    expect(() => hostSummary({ temperatureCelsius: 251 })).toThrow();
    expect(() => hostSummary({ temperatureZone: "z".repeat(257) })).toThrow();
    const legacy = hostSummary({});
    for (const key of Object.keys(linux)) expect(legacy).not.toHaveProperty(key);
    expect(() => hostSummary({ metricsScope: "container" })).toThrow();
    expect(() => hostSummary({ cpuCapacityCores: 0 })).toThrow();
    expect(() => hostSummary({ memoryPressureSomeAvg10: 101 })).toThrow();
  });

  it("carries swap activity in bytes per second, and none from a host that sends none", () => {
    const activity = { swapInBytesPerSec: 1638.4, swapOutBytesPerSec: 0 };
    expect(hostSummary(activity)).toMatchObject(activity);
    const unknown = { swapInBytesPerSec: null, swapOutBytesPerSec: null };
    expect(hostSummary(unknown)).toMatchObject(unknown);
    const legacy = hostSummary({});
    expect(legacy).not.toHaveProperty("swapInBytesPerSec");
    expect(legacy).not.toHaveProperty("swapOutBytesPerSec");
    expect(() => hostSummary({ swapInBytesPerSec: -1 })).toThrow();
    expect(() => hostSummary({ swapOutBytesPerSec: Number.POSITIVE_INFINITY })).toThrow();
  });

  it("carries a summary's drivers, and one from a host that sends none, within its bound", () => {
    const summary = (extra: object) =>
      parseInboundFrame(
        messageToFrame({
          lane: Lane.CONTROL,
          kind: ControlKind.HOST_SUMMARY,
          body: {
            hostId: "local",
            sampledAt: 1,
            platform: "linux",
            cpuPercent: null,
            memoryPressure: null,
            memoryUsedBytes: null,
            memoryTotalBytes: null,
            swapUsedBytes: null,
            swapTotalBytes: null,
            thermal: null,
            cpuPressure: null,
            agentsObserved: null,
            projectCount: null,
            worktreeCount: null,
            driver: null,
            agentClis: [],
            ...extra,
          },
        } as never)
      ).body as { drivers?: unknown };
    const holder = {
      leaseId: 1,
      endpointId: "s1:e1",
      clientId: "c1",
      clientName: "greg-mbp",
      isHostLocal: false,
      acquiredAt: 1,
    };
    const driver = {
      projectId: "p1",
      projectName: "daintree",
      holder,
      state: "away",
      awayUntil: 9,
    };
    expect(summary({ drivers: [driver] }).drivers).toEqual([driver]);
    expect(summary({})).not.toHaveProperty("drivers");
    expect(summary({ drivers: null }).drivers).toBeNull();
    expect(() =>
      summary({ drivers: Array.from({ length: MAX_HOST_SUMMARY_DRIVERS + 1 }, () => driver) })
    ).toThrow();
  });

  it("carries a host's idle clock, one that sends none, and a later build's wider idle time (#17357)", () => {
    const idle = { idleAfterMinutes: 30, lastWorkAt: 10, busy: false, idleEndsAt: 1_800_010 };
    expect(hostSummary({ idle }).idle).toEqual(idle);
    expect(hostSummary({})).not.toHaveProperty("idle");
    const busy = { ...idle, busy: true, idleEndsAt: null };
    expect(hostSummary({ idle: busy }).idle).toEqual(busy);
    // Bounds on what a host stores never reach the wire: a later one widening them still reads.
    expect(hostSummary({ idle: { ...idle, idleAfterMinutes: 10_080 } }).idle).toMatchObject({
      idleAfterMinutes: 10_080,
    });
    // A newer host's extra fields are dropped, not refused.
    expect(hostSummary({ idle: { ...idle, heldBy: ["agents"] } }).idle).toEqual(idle);
    // Whether it stops its own machine once idle (#17361).
    expect(hostSummary({ idle: { ...idle, stopsWhenIdle: true } }).idle).toEqual({
      ...idle,
      stopsWhenIdle: true,
    });
    expect(hostSummary({ idle: { ...idle, stopsWhenIdle: false } }).idle).toEqual({
      ...idle,
      stopsWhenIdle: false,
    });
    expect(() => hostSummary({ idle: { ...idle, stopsWhenIdle: "yes" } })).toThrow();
    for (const bad of [
      { ...idle, idleAfterMinutes: 0 },
      { ...idle, busy: "no" },
      { busy: false },
    ]) {
      expect(() => hostSummary({ idle: bad })).toThrow();
    }
  });

  it("carries a host's usage readings, one that sends none, and drops a reading a later build adds (#17318)", () => {
    const codex = {
      agentId: "codex",
      accountNames: ["Work"],
      isDefault: false,
      windowDurationMins: 300,
      usedPercent: 82.5,
      resetsAt: 1_800_000,
      observedAt: 10,
    };
    const claude = {
      agentId: "claude",
      accountNames: [],
      isDefault: true,
      window: "weekly limit",
      statement: "approaching",
      usedPercent: null,
      resetsAt: null,
      observedAt: 20,
    };
    expect(hostSummary({ agentUsage: [codex, claude] }).agentUsage).toEqual([codex, claude]);
    expect(hostSummary({ agentUsage: [] }).agentUsage).toEqual([]);
    expect(hostSummary({})).not.toHaveProperty("agentUsage");
    // One bad or unknown reading is left out; the summary and the other reading stand.
    for (const bad of [
      { ...codex, agentId: "gemini" },
      { ...claude, window: "hourly limit" },
      { ...codex, usedPercent: 140 },
      { ...codex, usedPercent: null },
      { ...codex, windowDurationMins: 0 },
      { ...codex, accountNames: [42] },
      // A figure without a statement that names one, or the other way round, never ranks.
      { ...claude, statement: "used", usedPercent: null },
      { ...claude, statement: "approaching", usedPercent: 90 },
    ]) {
      expect(hostSummary({ agentUsage: [bad, claude] }).agentUsage).toEqual([claude]);
    }
    expect(() => hostSummary({ agentUsage: "none" })).toThrow();
    expect(() => hostSummary({ agentUsage: Array.from({ length: 17 }, () => codex) })).toThrow();
  });

  it("carries a host's Antigravity reading, failed or not, and drops one it can't read (#18414)", () => {
    const antigravity = {
      agentId: "antigravity",
      accountNames: [],
      isDefault: true,
      resetsAt: null,
      observedAt: 30,
      quota: {
        status: "ok",
        groups: [
          {
            name: "Gemini Models",
            windows: [
              { window: "weekly", usedPercent: 67.4, resetsAt: 1_800_000 },
              { window: "5h", usedPercent: 23.2, resetsAt: null },
            ],
          },
          {
            name: "Claude and GPT models",
            windows: [{ window: "5h", usedPercent: 0, resetsAt: null }],
          },
        ],
      },
    };
    const failed = { ...antigravity, quota: { status: "unavailable", reason: "timeout" } };
    const codex = {
      agentId: "codex",
      accountNames: [],
      isDefault: true,
      windowDurationMins: 300,
      usedPercent: 40,
      resetsAt: null,
      observedAt: 10,
    };
    expect(hostSummary({ agentUsage: [antigravity, failed, codex] }).agentUsage).toEqual([
      antigravity,
      failed,
      codex,
    ]);
    const group = antigravity.quota.groups[0]!;
    for (const bad of [
      { ...failed, quota: { status: "unavailable", reason: "exploded" } },
      { ...antigravity, resetsAt: 5 },
      { ...antigravity, quota: { status: "ok", groups: [] } },
      { ...antigravity, quota: { status: "ok", groups: [{ ...group, windows: [] }] } },
      { ...antigravity, quota: { status: "ok", groups: [{ ...group, name: "x".repeat(129) }] } },
      {
        ...antigravity,
        quota: {
          status: "ok",
          groups: [{ ...group, windows: [{ window: "5h", usedPercent: 101, resetsAt: null }] }],
        },
      },
    ]) {
      expect(hostSummary({ agentUsage: [bad, codex] }).agentUsage).toEqual([codex]);
    }
  });

  it("carries a host's name for its default login, and a reading from a host that sends none (#17080)", () => {
    const named = {
      agentId: "claude",
      accountNames: [],
      isDefault: true,
      defaultLoginName: "Work",
      window: "weekly limit",
      statement: "approaching",
      usedPercent: null,
      resetsAt: null,
      observedAt: 20,
    };
    const { defaultLoginName: _name, ...unnamed } = named;
    const codexNamed = {
      agentId: "codex",
      accountNames: [],
      isDefault: true,
      defaultLoginName: "Lab",
      windowDurationMins: 300,
      usedPercent: 40,
      resetsAt: null,
      observedAt: 10,
    };
    const { defaultLoginName: _lab, ...codexUnnamed } = codexNamed;
    expect(hostSummary({ agentUsage: [named, unnamed, codexNamed] }).agentUsage).toEqual([
      named,
      unnamed,
      codexNamed,
    ]);
    // A name this can't take is dropped, and the reading it labelled stands.
    for (const name of [7, "x".repeat(257)]) {
      const parsed = hostSummary({
        agentUsage: [
          { ...named, defaultLoginName: name },
          { ...codexNamed, defaultLoginName: name },
        ],
      }).agentUsage;
      expect(parsed).toEqual([unnamed, codexUnnamed]);
      expect(parsed?.every((reading) => reading.defaultLoginName === undefined)).toBe(true);
    }
  });

  it("carries a summary's timing, and one from a host that sends none (#14462)", () => {
    const timed = hostSummary({ timing: { sampleAgeMs: 120, afterPing: 4 } }) as HostSummaryFrame;
    expect(timed.timing).toEqual({ sampleAgeMs: 120, afterPing: 4 });
    expect(hostSummary({})).not.toHaveProperty("timing");
    for (const timing of [
      { sampleAgeMs: -1, afterPing: 4 },
      { sampleAgeMs: 1, afterPing: 1.5 },
      { sampleAgeMs: 1 },
    ]) {
      expect(() => hostSummary({ timing })).toThrow();
    }
  });

  it("carries a ping's nonce, and a ping from a peer that numbers none", () => {
    const ping = (body: object) =>
      parseInboundFrame(
        messageToFrame({ lane: Lane.CONTROL, kind: ControlKind.PING, body } as never)
      ).body;
    expect(ping({ sentAt: 1, nonce: 3 })).toEqual({ sentAt: 1, nonce: 3 });
    expect(ping({ sentAt: 1 })).toEqual({ sentAt: 1 });
    expect(() => ping({ sentAt: 1, nonce: -1 })).toThrow();
  });

  it("round-trips a structured message through frame bytes", () => {
    const frame = messageToFrame({
      lane: Lane.RPC,
      kind: RpcKind.INVOKE,
      body: {
        requestId: 3,
        endpointId: "e1",
        channel: "worktree:get-all",
        args: [{ x: new Uint8Array([1]) }],
      },
    });
    const [decoded] = new FrameDecoder().push(encodeFrame(frame));
    const msg = frameToMessage(decoded!);
    expect(msg.lane).toBe(Lane.RPC);
    expect(msg.kind).toBe(RpcKind.INVOKE);
    expect((msg.body as { channel: string }).channel).toBe("worktree:get-all");
  });

  it("carries bulk chunks as raw payload bytes with their stream id", () => {
    const bytes = new Uint8Array([5, 6, 7]);
    const frame = messageToFrame({
      lane: Lane.BULK,
      kind: BulkKind.TRANSFER_CHUNK,
      body: bytes,
      streamId: 42,
    });
    expect(frame.payload).toBe(bytes);
    const msg = frameToMessage(frame);
    expect(msg).toMatchObject({ kind: BulkKind.TRANSFER_CHUNK, streamId: 42 });
  });

  it("carries an open's openId, and takes an open from a Shell that names none", () => {
    const open = (body: object) =>
      parseInboundFrame(
        messageToFrame({ lane: Lane.CONTROL, kind: ControlKind.ENDPOINT_OPEN, body } as never)
      ).body;
    expect(open({ endpointId: "view-1", projectId: "p", openId: "o1" })).toEqual({
      endpointId: "view-1",
      projectId: "p",
      openId: "o1",
    });
    expect(open({ endpointId: "view-1", projectId: null })).toEqual({
      endpointId: "view-1",
      projectId: null,
    });
  });

  it("carries the host process a WELCOME names, and takes one from a host that names none", () => {
    const welcome = (extra: object) =>
      parseInboundFrame(
        messageToFrame({
          lane: Lane.CONTROL,
          kind: ControlKind.WELCOME,
          body: {
            handshake: TEST_HANDSHAKE,
            hostName: "h",
            sessionId: "s1",
            resumed: false,
            ...extra,
          },
        } as never)
      ).body as { hostLaunchId?: string };
    expect(welcome({ hostLaunchId: "launch-a" }).hostLaunchId).toBe("launch-a");
    expect(welcome({})).not.toHaveProperty("hostLaunchId");
    expect(() => welcome({ hostLaunchId: "" })).toThrow();
  });

  it("carries how the host's previous process ended, and drops one it can't read rather than the session (#14368)", () => {
    const welcome = (extra: object) =>
      parseInboundFrame(
        messageToFrame({
          lane: Lane.CONTROL,
          kind: ControlKind.WELCOME,
          body: {
            handshake: TEST_HANDSHAKE,
            hostName: "h",
            sessionId: "s1",
            resumed: false,
            ...extra,
          },
        } as never)
      ).body as { previousEnd?: unknown };
    const previousEnd = {
      crashCause: "external-kill",
      cause: "watchdog-deadlock",
      watchdogKillReason: "no-progress-under-external-pressure",
      missedBeats: 30,
      pressureEvidence: "main reported memory pressure",
      at: 1_000,
    };
    expect(welcome({ previousEnd }).previousEnd).toEqual(previousEnd);
    // Undated, it is dropped whole; an out-of-bounds detail drops only that detail.
    expect(welcome({ previousEnd: { ...previousEnd, at: "soon" } }).previousEnd).toBeUndefined();
    expect(
      welcome({
        previousEnd: { ...previousEnd, missedBeats: 0, pressureEvidence: "x".repeat(300) },
      }).previousEnd
    ).toEqual({ ...previousEnd, missedBeats: undefined, pressureEvidence: undefined });
    expect(welcome({}).previousEnd).toBeUndefined();
    // A cause a newer host knows and this Shell doesn't.
    expect(welcome({ previousEnd: { crashCause: "eaten-by-grue", at: 1 } }).previousEnd).toBe(
      undefined
    );
    // A watchdog reason this Shell doesn't know keeps the rest.
    expect(
      welcome({
        previousEnd: { ...previousEnd, watchdogKillReason: "something-newer" },
      }).previousEnd
    ).toEqual({ ...previousEnd, watchdogKillReason: undefined });
  });

  it("lets a host that reads opens without openId take one that names it", () => {
    // Such a host reads OPEN with the shape REBIND still has.
    const frame = messageToFrame({
      lane: Lane.CONTROL,
      kind: ControlKind.ENDPOINT_REBIND,
      body: { endpointId: "view-1", projectId: "p", openId: "o1" },
    } as never);
    expect(parseInboundFrame(frame).body).toEqual({ endpointId: "view-1", projectId: "p" });
  });

  it("keeps a terminal reset's continuation, and the reset when its continuation is unreadable", () => {
    const reset = (continuation: unknown): unknown =>
      Reflect.get(
        parseInboundFrame(
          messageToFrame({
            lane: Lane.INTERACTIVE,
            kind: InteractiveKind.TERMINAL_RESET,
            body: {
              endpointId: "e1",
              terminalId: "t1",
              incarnation: 1,
              seq: 4,
              snapshot: { data: "S", cols: 80, rows: 24, continuation },
            },
          } as never)
        ).body,
        "snapshot"
      );

    const continuation = { pendingEscapeTail: "\x1b[3", streamOffset: 42 };
    expect(reset(continuation)).toEqual({ data: "S", cols: 80, rows: 24, continuation });
    // A host build that shapes it differently must not end the session over it.
    expect(reset({ pendingEscapeTail: 7, streamOffset: "42" })).toEqual({
      data: "S",
      cols: 80,
      rows: 24,
    });
  });

  it("uses distinct kind codes within each lane", () => {
    for (const kinds of [ControlKind, RpcKind]) {
      const values = Object.values(kinds);
      expect(new Set(values).size).toBe(values.length);
    }
  });
});
