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
  processWindow,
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

describe("parseRateTiers", () => {
  it("resolves named and custom tiers in order", () => {
    const tiers = parseRateTiers("saturation, 60x3 ,fleet");
    expect(tiers.map((t) => t.name)).toEqual(["saturation", "60x3", "fleet"]);
    expect(tiers[1]).toMatchObject({ framesPerSec: 60, linesPerFrame: 3 });
  });

  it("rejects unknown and out-of-range tiers", () => {
    expect(() => parseRateTiers("turbo")).toThrow(/unknown rate tier/);
    expect(() => parseRateTiers("0x4")).toThrow(/out of range/);
    expect(() => parseRateTiers("20x0")).toThrow(/out of range/);
  });
});

describe("excessDelayMs", () => {
  it("subtracts the sampling period and floors at zero", () => {
    expect(excessDelayMs(62_500_000, 50)).toBeCloseTo(12.5);
    expect(excessDelayMs(40_000_000, 50)).toBe(0);
  });

  it("reads a non-finite percentile as missing, never as zero", () => {
    expect(excessDelayMs(NaN, 50)).toBeNull();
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
IOSurface (reserved)              16.0M     2.0M       0K       0K       0K       0K       0K        1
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
    const before = snapshot(0, [sample(7, { selfNs: 1e9, idleWakeups: 100, interruptWakeups: 4 })]);
    const after = snapshot(2_000_000, [
      sample(7, { selfNs: 1.5e9, idleWakeups: 300, interruptWakeups: 10 }),
    ]);
    expect(processWindow(before, after, 7)).toEqual({
      pid: 7,
      cpuPercentOfCore: 25,
      idleWakeupsPerSec: 100,
      interruptWakeupsPerSec: 3,
    });
  });

  it("has no reading for a pid reused by a different process or missing at an edge", () => {
    const before = snapshot(0, [sample(7, { startUs: 1, selfNs: 5e9 })]);
    const reused = snapshot(1_000_000, [sample(7, { startUs: 2, selfNs: 1e6 })]);
    expect(processWindow(before, reused, 7)).toBeNull();
    expect(processWindow(before, snapshot(1_000_000, []), 7)).toBeNull();
    expect(processWindow(before, snapshot(0, [sample(7, { startUs: 1 })]), 7)).toBeNull();
  });
});

describe("olsSlope", () => {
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
    expect(latencySummary([NaN, 30, 10, 20, 40])).toEqual({ n: 4, p50: 20, p95: 40 });
    expect(latencySummary([NaN])).toEqual({ n: 0, p50: null, p95: null });
  });
});

describe("spread", () => {
  it("resolves 2x only when the range does not reach double its minimum", () => {
    expect(spread([10, 12, 19.9]).resolution).toBe("resolves-2x");
    expect(spread([10, 12, 20]).resolution).toBe("too-noisy-for-2x");
  });

  it("has no ratio for a series that touches zero or goes negative", () => {
    expect(spread([0, 3, 4]).resolution).toBe("not-a-ratio");
    expect(spread([-2, 3]).maxOverMin).toBeNull();
  });

  it("says nothing about noise from one value, and gives an IQR from four", () => {
    expect(spread([5]).resolution).toBe("insufficient");
    expect(spread([]).median).toBeNull();
    expect(spread([1, 2, 3]).iqr).toBeNull();
    expect(spread([1, 2, 3, 4, 100]).iqr).toBe(2);
  });
});

describe("headlineMetrics", () => {
  function window(index: number, elapsedMs: number, cachedBytes: number): WindowResult {
    return {
      index,
      elapsedMs,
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
          footprintKb: 512,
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
          taskDurationMs: 9e9,
        },
        {
          slot: 1,
          role: "cached",
          ingressBytes: cachedBytes,
          parseCallbacks: 20,
          renders: 0,
          taskDurationMs: 100,
        },
        {
          slot: 2,
          role: "cached",
          ingressBytes: cachedBytes,
          parseCallbacks: 40,
          renders: 0,
          taskDurationMs: null,
        },
      ],
      main: { lagP50Ms: 0, lagP99Ms: 3, lagMaxMs: null, relayBytes: 4096 },
    };
  }

  const result = (windows: WindowResult[]): CachedStreamingResult => ({
    schema: 1,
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
      warm: { reveal: { n: 3, p50: 40, p95: 90 }, nonce: { n: 3, p50: 60, p95: null } },
      cold: { reveal: { n: 0, p50: null, p95: null }, nonce: { n: 0, p50: null, p95: null } },
    },
    soak: { slopeMbPerHourBySlot: { "1": 4.5, "2": null } },
  });

  it("sums cached renderers and workspace hosts, normalising rates by each window's length", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024), window(1, 4000, 1024)]));
    expect(m["footprintMb.renderer:cached"]).toEqual([6, 6]);
    expect(m["footprintMb.workspace-host"]).toEqual([1, 1]);
    expect(m["cached.ingressKBps"]).toEqual([1, 0.5]);
    expect(m["cached.parsePerSec"]).toEqual([30, 15]);
    expect(m["main.relayKBps"]).toEqual([2, 1]);
    expect(m["gpu.ioSurfaceResidentMb"]).toEqual([2, 2]);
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
  });

  it("carries switch percentiles and soak slopes once per run", () => {
    const m = headlineMetrics(result([window(0, 2000, 1024), window(1, 2000, 1024)]));
    expect(m["switch.warmRevealP95Ms"]).toEqual([90]);
    expect(m["switch.warmNonceP95Ms"]).toBeUndefined();
    expect(m["switch.coldRevealMs"]).toBeUndefined();
    expect(m["soak.rendererMbPerHour.1"]).toEqual([4.5]);
    expect(m["soak.rendererMbPerHour.2"]).toBeUndefined();
  });
});
