import { describe, expect, it } from "vitest";
import type {
  ProcessSample,
  SamplerSnapshot,
} from "../../../electron/services/idleHarnessMeasurement";
import { parseVmmapSummary } from "../emptyProjectViewMemory";
import {
  excessDelayMs,
  headlineMetrics,
  ioSurfaceResidentKb,
  latencySummary,
  olsSlope,
  parseRateTiers,
  parseWorkload,
  processWindow,
  RESULT_SCHEMA,
  spread,
  type CachedStreamingResult,
  type WindowResult,
} from "../cachedProjectStreaming";

function sample(pid: number, overrides: Partial<ProcessSample> = {}): ProcessSample {
  return {
    pid,
    ppid: 1,
    startUs: 1_000,
    selfNs: 0,
    childNs: 0,
    idleWakeups: 0,
    interruptWakeups: 0,
    childIdleWakeups: 0,
    childInterruptWakeups: 0,
    name: "Daintree",
    ...overrides,
  };
}

function snapshot(atUs: number, rows: ProcessSample[]): SamplerSnapshot {
  return { atUs, processes: new Map(rows.map((row) => [row.pid, row])) };
}

describe("parseWorkload", () => {
  it("defaults to agents, takes plain, and refuses anything else", () => {
    expect(parseWorkload(undefined)).toBe("agent");
    expect(parseWorkload(" ")).toBe("agent");
    expect(parseWorkload("plain")).toBe("plain");
    expect(() => parseWorkload("shell")).toThrow(/agent or plain/);
  });
});

describe("parseRateTiers", () => {
  it("resolves named and custom tiers in order", () => {
    const tiers = parseRateTiers("saturation, 60x3 ,fleet");
    expect(tiers.map((t) => t.name)).toEqual(["saturation", "60x3", "fleet"]);
    expect(tiers[1]).toMatchObject({ framesPerSec: 60, linesPerFrame: 3 });
  });

  it("accepts custom tiers at both ends of the range", () => {
    expect(parseRateTiers("1x1, 1000x500")).toEqual([
      { name: "1x1", framesPerSec: 1, linesPerFrame: 1 },
      { name: "1000x500", framesPerSec: 1000, linesPerFrame: 500 },
    ]);
  });

  it("rejects unknown, malformed and out-of-range tiers", () => {
    expect(() => parseRateTiers("turbo")).toThrow(/unknown rate tier/);
    expect(() => parseRateTiers("constructor")).toThrow(/unknown rate tier/);
    expect(() => parseRateTiers("x60x3")).toThrow(/unknown rate tier/);
    expect(() => parseRateTiers("60x3x")).toThrow(/unknown rate tier/);
    expect(() => parseRateTiers("0x4")).toThrow(/out of range/);
    expect(() => parseRateTiers("20x0")).toThrow(/out of range/);
    expect(() => parseRateTiers("1001x1")).toThrow(/out of range/);
    expect(() => parseRateTiers("20x501")).toThrow(/out of range/);
  });

  it("rejects an empty list and a tier named twice", () => {
    expect(() => parseRateTiers(" , ")).toThrow(/no rate tier/);
    expect(() => parseRateTiers("fleet, fleet")).toThrow(/named twice/);
    expect(() => parseRateTiers("60x3,60x3")).toThrow(/named twice/);
  });
});

describe("excessDelayMs", () => {
  it("subtracts the sampling period and floors at zero", () => {
    expect(excessDelayMs(62_500_000, 50)).toBeCloseTo(12.5);
    expect(excessDelayMs(40_000_000, 50)).toBe(0);
    expect(excessDelayMs(20_000_000, 16)).toBeCloseTo(4);
  });

  it("reads a non-finite percentile as missing, never as zero", () => {
    expect(excessDelayMs(NaN, 50)).toBeNull();
    expect(excessDelayMs(Infinity, 50)).toBeNull();
    expect(excessDelayMs(-Infinity, 50)).toBeNull();
  });
});

describe("ioSurfaceResidentKb", () => {
  const vmmap = (rows: string) => `Physical footprint:         212.4M
----

                                VIRTUAL RESIDENT    DIRTY  SWAPPED VOLATILE   NONVOL    EMPTY   REGION
REGION TYPE                        SIZE     SIZE     SIZE     SIZE     SIZE     SIZE     SIZE    COUNT (non-coalesced)
===========                     ======= ========    =====  ======= ========   ======    =====  =======
${rows}
===========                     ======= ========    =====  ======= ========   ======    =====  =======
TOTAL                              2.1G   201.7M    11.3M       0K       0K       0K       0K     1640
`;

  it("sums the resident column of every IOSurface row, not the dirty column", () => {
    const summary = parseVmmapSummary(
      vmmap(`IOSurface                         96.0M    64.0M     8.0M       0K       0K       0K       0K        3
IOSurface (nonvolatile)           16.0M     2.0M       0K       0K       0K       0K       0K        1
MALLOC_SMALL                      24.0M     112K     112K       0K       0K       0K       0K        3`)
    );
    expect(ioSurfaceResidentKb(summary)).toBe(66 * 1024);
  });

  it("is null when the GPU process shows no IOSurface region", () => {
    const summary = parseVmmapSummary(
      vmmap(
        `MALLOC_SMALL                      24.0M     112K     112K       0K       0K       0K       0K        3`
      )
    );
    expect(ioSurfaceResidentKb(summary)).toBeNull();
  });
});

describe("processWindow", () => {
  it("reports own CPU as a percent of one core and wakeups per second", () => {
    const sibling = sample(8, { selfNs: 9e9, idleWakeups: 9_000, interruptWakeups: 900 });
    const before = snapshot(5_000_000, [
      sibling,
      sample(7, { selfNs: 1e9, idleWakeups: 100, interruptWakeups: 4, childNs: 1e9 }),
    ]);
    const after = snapshot(7_000_000, [
      { ...sibling, selfNs: 19e9, idleWakeups: 19_000 },
      sample(7, {
        selfNs: 1.5e9,
        idleWakeups: 300,
        interruptWakeups: 10,
        childNs: 5e9,
        childIdleWakeups: 700,
      }),
    ]);
    expect(processWindow(before, after, 7)).toEqual({
      pid: 7,
      cpuPercentOfCore: 25,
      idleWakeupsPerSec: 100,
      interruptWakeupsPerSec: 3,
    });
  });

  it("has no reading for a pid reused by a different process", () => {
    const before = snapshot(0, [sample(7, { startUs: 1, selfNs: 1e6 })]);
    // The newcomer has more CPU than the original, so only the start time tells them apart.
    const reused = snapshot(1_000_000, [sample(7, { startUs: 2, selfNs: 5e9 })]);
    expect(processWindow(before, reused, 7)).toBeNull();
  });

  it("has no reading for a pid missing at either edge or a window that does not move forward", () => {
    const at = (atUs: number, rows: ProcessSample[]) => snapshot(atUs, rows);
    expect(processWindow(at(0, [sample(7)]), at(1_000_000, []), 7)).toBeNull();
    expect(processWindow(at(0, []), at(1_000_000, [sample(7)]), 7)).toBeNull();
    expect(processWindow(at(1_000_000, [sample(7)]), at(1_000_000, [sample(7)]), 7)).toBeNull();
    expect(processWindow(at(2_000_000, [sample(7)]), at(1_000_000, [sample(7)]), 7)).toBeNull();
  });
});

describe("olsSlope", () => {
  it("fits a least-squares line through scattered points, not their endpoints", () => {
    // Endpoints alone give 0.75 and no adjacent pair gives 0.4.
    expect(
      olsSlope([
        { t: 0, y: 1 },
        { t: 1, y: 3 },
        { t: 2, y: 3 },
        { t: 3, y: 1 },
        { t: 4, y: 4 },
        { t: Number.NaN, y: 100 },
      ])
    ).toBeCloseTo(0.4);
    expect(
      olsSlope([
        { t: 0, y: 1 },
        { t: 2, y: 5 },
      ])
    ).toBe(2);
  });

  it("fits uneven timestamps", () => {
    expect(
      olsSlope([
        { t: 0, y: 100 },
        { t: 0.1, y: 102 },
        { t: 0.45, y: 109 },
        { t: 1, y: 120 },
      ])
    ).toBeCloseTo(20);
  });

  it("is null without two distinct timestamps", () => {
    expect(olsSlope([{ t: 0, y: 1 }])).toBeNull();
    expect(
      olsSlope([
        { t: 1, y: 1 },
        { t: 1, y: 5 },
      ])
    ).toBeNull();
  });
});

describe("latencySummary", () => {
  it("drops failed samples and reads nearest-rank percentiles", () => {
    expect(latencySummary([NaN, 30, 10, Infinity, 50, 20, 40])).toEqual({ n: 5, p50: 30, p95: 50 });
    expect(latencySummary([NaN])).toEqual({ n: 0, p50: null, p95: null });
  });

  it("reads p95 below the maximum once there are twenty samples", () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(latencySummary(values)).toEqual({ n: 20, p50: 10, p95: 19 });
  });
});

describe("spread", () => {
  it("resolves 2x only when the range does not reach double its minimum", () => {
    expect(spread([19.9, 10, 12]).resolution).toBe("resolves-2x");
    expect(spread([20, 12, 10]).resolution).toBe("too-noisy-for-2x");
    expect(spread([10, 12, 25]).resolution).toBe("too-noisy-for-2x");
  });

  it("has no ratio for a series that touches zero or goes negative", () => {
    for (const values of [
      [0, 3, 4],
      [-2, 3],
    ]) {
      expect(spread(values)).toMatchObject({ resolution: "not-a-ratio", maxOverMin: null });
    }
    expect(spread([2, 3]).maxOverMin).toBe(1.5);
  });

  it("says nothing about noise from one value, and gives an IQR from four", () => {
    expect(spread([5]).resolution).toBe("insufficient");
    expect(spread([]).median).toBeNull();
    expect(spread([1, 2, 3]).iqr).toBeNull();
    expect(spread([1, 2, 3, 4, 100]).iqr).toBe(2);
    expect(spread([1, 2, 3, 4])).toMatchObject({ median: 2.5, iqr: 1.5 });
  });
});

describe("headlineMetrics", () => {
  function window(index: number, elapsedMs: number, cachedBytes: number): WindowResult {
    return {
      index,
      elapsedMs,
      mainSpanMs: elapsedMs,
      processes: [
        {
          role: "main",
          pid: 1,
          footprintKb: 1024,
          cpuPercentOfCore: 5,
          idleWakeupsPerSec: 10,
          interruptWakeupsPerSec: 2,
        },
        {
          role: "renderer:cached-1",
          pid: 2,
          footprintKb: 2048,
          cpuPercentOfCore: 2,
          idleWakeupsPerSec: 4,
          interruptWakeupsPerSec: 2,
        },
        {
          role: "renderer:cached-2",
          pid: 3,
          footprintKb: 4096,
          cpuPercentOfCore: null,
          idleWakeupsPerSec: 6,
          interruptWakeupsPerSec: 2,
        },
        {
          role: "gpu",
          pid: 6,
          footprintKb: null,
          cpuPercentOfCore: 3,
          idleWakeupsPerSec: 1,
          interruptWakeupsPerSec: 1,
        },
        {
          role: "workspace-host:a",
          pid: 4,
          footprintKb: 512,
          cpuPercentOfCore: 1,
          idleWakeupsPerSec: 1,
          interruptWakeupsPerSec: 2,
        },
        {
          role: "workspace-host:b",
          pid: 5,
          footprintKb: 1536,
          cpuPercentOfCore: 1,
          idleWakeupsPerSec: 1,
          interruptWakeupsPerSec: 2,
        },
      ],
      gpu: { footprintKb: null, ioSurfaceResidentKb: 2048 },
      renderers: [
        {
          slot: 0,
          role: "visible",
          ingressBytes: 1e9,
          parseCallbacks: 1e6,
          renders: 1e6,
          counterSpanMs: elapsedMs,
          taskDurationMs: 9e9,
          cdpSpanMs: elapsedMs,
        },
        {
          slot: 1,
          role: "cached",
          ingressBytes: cachedBytes,
          parseCallbacks: 20,
          renders: 0,
          counterSpanMs: elapsedMs,
          taskDurationMs: 100,
          cdpSpanMs: elapsedMs,
        },
        {
          slot: 2,
          role: "cached",
          ingressBytes: cachedBytes * 3,
          parseCallbacks: 40,
          renders: 6,
          counterSpanMs: elapsedMs,
          taskDurationMs: null,
          cdpSpanMs: elapsedMs,
        },
      ],
      main: {
        lagP50Ms: 0,
        lagP99Ms: 3,
        lagMaxMs: null,
        relayBytes: 4096,
        relayBytesBySlot: { "1": 1024, "2": 3072 },
      },
    };
  }

  const result = (windows: WindowResult[]): CachedStreamingResult => ({
    schema: RESULT_SCHEMA,
    label: "t",
    gitHead: null,
    config: {
      rate: { name: "fleet", framesPerSec: 20, linesPerFrame: 1 },
      cachedProjects: 2,
      agentsPerProject: 1,
      windowMs: 2000,
    },
    windows,
    switches: {
      warm: {
        reveal: { n: 20, p50: 40, p95: 90 },
        nonce: { n: 19, p50: 60, p95: 120 },
        revealByTarget: {
          "1": { n: 10, p50: 35, p95: 80 },
          "2": { n: 10, p50: 45, p95: 85 },
        },
      },
      cold: { reveal: { n: 0, p50: null, p95: null }, nonce: { n: 1, p50: 400, p95: 400 } },
    },
    soak: { slopeMbPerHourBySlot: { "1": 4.5, "2": null } },
  });

  it("sums cached renderers and workspace hosts, normalising rates by each window's length", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024), window(1, 4000, 1024)]));
    expect(m["footprintMb.renderer:cached"]).toEqual([6, 6]);
    expect(m["footprintMb.workspace-host"]).toEqual([2, 2]);
    expect(m["cached.ingressKBps"]).toEqual([2, 1]);
    expect(m["cached.parsePerSec"]).toEqual([30, 15]);
    expect(m["cached.rendersPerSec"]).toEqual([3, 1.5]);
    expect(m["main.relayKBps"]).toEqual([2, 1]);
    expect(m["gpu.ioSurfaceResidentMb"]).toEqual([2, 2]);
  });

  it("reports each cached view and process alongside the totals", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024)]));
    expect(m["footprintMb.renderer:cached-1"]).toEqual([2]);
    expect(m["footprintMb.renderer:cached-2"]).toEqual([4]);
    expect(m["view.parsePerSec.cached-2"]).toEqual([20]);
    expect(m["view.rendersPerSec.cached-2"]).toEqual([3]);
    expect(m["view.ingressKBps.cached-1"]).toEqual([0.5]);
    expect(m["view.ingressKBps.cached-2"]).toEqual([1.5]);
    expect(m["view.taskMsPerSec.cached-1"]).toEqual([50]);
    expect(m["view.taskMsPerSec.cached-2"]).toBeUndefined();
    expect(m["main.relayKBps.slot-2"]).toEqual([1.5]);
  });

  it("totals workspace hosts without a per-host series, whose names change every run", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024)]));
    expect(Object.keys(m).filter((k) => k.includes("workspace-host:"))).toEqual([]);
    expect(m["cpuPercent.workspace-host"]).toEqual([2]);
  });

  it("never counts a process twice when its role is the family name itself", () => {
    const w = window(0, 2000, 1024);
    w.processes = w.processes.map((p) =>
      p.role === "renderer:cached-1" ? { ...p, role: "renderer:cached" } : p
    );
    expect(headlineMetrics(result([w]))["footprintMb.renderer:cached"]).toEqual([6]);
  });

  it("divides each view's counters by the span its own reads covered", () => {
    const w = { ...window(0, 2000, 1024), mainSpanMs: 8000 };
    w.renderers[1] = { ...w.renderers[1]!, counterSpanMs: 1000, cdpSpanMs: 4000 };
    w.renderers[2] = {
      ...w.renderers[2]!,
      counterSpanMs: 4000,
      cdpSpanMs: 1000,
      taskDurationMs: 300,
    };
    const m = headlineMetrics(result([w]));
    expect(m["view.ingressKBps.cached-1"]).toEqual([1]);
    expect(m["view.ingressKBps.cached-2"]).toEqual([0.75]);
    expect(m["cached.ingressKBps"]).toEqual([1.75]);
    expect(m["cached.taskMsPerSec"]).toEqual([325]);
    expect(m["main.relayKBps"]).toEqual([0.5]);
    expect(m["main.relayKBps.slot-1"]).toEqual([0.125]);
  });

  it("leaves a metric out where any part of it is missing rather than reading it as zero", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024)]));
    expect(m["cpuPercent.renderer:cached"]).toBeUndefined();
    expect(m["idleWakeupsPerSec.renderer:cached"]).toEqual([10]);
    expect(m["interruptWakeupsPerSec.renderer:cached"]).toEqual([4]);
    expect(m["cached.taskMsPerSec"]).toBeUndefined();
    expect(m["main.lagMaxMs"]).toBeUndefined();
    expect(m["main.lagP50Ms"]).toEqual([0]);
    expect(m["footprintMb.gpu"]).toBeUndefined();
    expect(m["cpuPercent.gpu"]).toEqual([3]);
  });

  it("leaves out a p95 read from fewer than twenty samples, where it is the maximum", () => {
    expect(
      headlineMetrics(result([window(0, 2000, 1024)]))["switch.warmNonceP95Ms"]
    ).toBeUndefined();
  });

  it("carries switch percentiles and soak slopes once per run", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024), window(1, 2000, 1024)]));
    expect(m["switch.warmRevealP50Ms"]).toEqual([40]);
    expect(m["switch.warmRevealP95Ms"]).toEqual([90]);
    expect(m["switch.warmNonceP50Ms"]).toEqual([60]);
    expect(m["switch.warmRevealP50Ms.slot-1"]).toEqual([35]);
    expect(m["switch.warmRevealP50Ms.slot-2"]).toEqual([45]);
    expect(m["switch.coldRevealMs"]).toBeUndefined();
    expect(m["switch.coldNonceMs"]).toEqual([400]);
    expect(m["soak.rendererMbPerHour.1"]).toEqual([4.5]);
    expect(m["soak.rendererMbPerHour.2"]).toBeUndefined();
  });
});
