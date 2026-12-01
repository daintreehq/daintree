import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../../utils/logger.js", () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("../../utils/systemMemory.js", () => ({
  readElectronSwapUsage: vi.fn(),
}));

import { execFile } from "node:child_process";
import { logInfo, logWarn } from "../../utils/logger.js";
import { readElectronSwapUsage, type SwapUsage } from "../../utils/systemMemory.js";
import type {
  SystemMemoryPressurePayload,
  SystemMemoryWorkloads,
} from "../../../shared/types/ipc/system.js";
import {
  checkKernelPressureCritical,
  createDefaultSystemMemoryPressureMonitor,
  createSystemMemoryPressureMonitor,
  EPISODE_CLEAR_SAMPLES,
  EPISODE_OPEN_SAMPLES,
  FSEVENTSD_RSS_THRESHOLD_MB,
  KERNEL_PRESSURE_PROBE_CACHE_MS,
  parseDarwinSwapUsage,
  parseFseventsdRssMb,
  parseKernelPressureLevel,
  type KernelPressureLevel,
  SAMPLE_INTERVAL_MS,
  SWAP_CLEAR_PERCENT,
  SWAP_GROWTH_HOLD_MB_PER_MIN,
  SWAP_GROWTH_OPEN_MB_PER_MIN,
  SWAP_PRESSURE_CONFIRM_SAMPLES,
  SWAP_PRESSURE_MIN_USED_MB,
  SWAP_USED_PERCENT_THRESHOLD,
  countLiveAgentTerminals,
  summarizeSystemMemoryWorkloads,
  WORKLOADS_READ_TIMEOUT_MS,
} from "../SystemMemoryPressureMonitor.js";
import type { CompositeMemorySnapshot } from "../../../shared/types/memoryAccounting.js";
import {
  readActiveMemoryPressure,
  resetActiveMemoryPressureForTesting,
} from "../activeMemoryPressure.js";
import {
  isSwapPressureConfirmed,
  recordSwapPressure,
  SWAP_PRESSURE_STALE_MS,
} from "../systemSwapPressure.js";
import {
  isKernelPressureCritical,
  recordKernelPressureLevel,
  resetKernelPressureForTesting,
} from "../systemKernelPressure.js";
import {
  readWatchdogMemoryPressure,
  recordWatchdogMemoryPressure,
  WATCHDOG_PRESSURE_STALE_MS,
} from "../watchdogMemoryPressure.js";

const SWAP_TOTAL_MB = 4096;
const swapAt = (percent: number): SwapUsage => ({
  usedMb: (SWAP_TOTAL_MB * percent) / 100,
  totalMb: SWAP_TOTAL_MB,
});
const HEALTHY_SWAP = swapAt(20);
const FULL_SWAP = swapAt(91);

/**
 * Darwin swap growing far past the open rate each sample while macOS adds
 * swapfiles, so its occupancy holds at 91%.
 */
function growingSwap(): () => SwapUsage {
  let usedMb = SWAP_TOTAL_MB;
  return () => {
    usedMb += 1024;
    return { usedMb, totalMb: usedMb / 0.91 };
  };
}

/** Yields `readings` in order (null included), then `rest` forever. */
function sequence(readings: Array<SwapUsage | null>, rest: SwapUsage): () => SwapUsage | null {
  let i = 0;
  return () => (i < readings.length ? readings[i++]! : rest);
}

function systemHealthRecords(
  mock: typeof logWarn | typeof logInfo,
  state: "over" | "recovered" | "escalated"
) {
  return vi
    .mocked(mock)
    .mock.calls.filter(
      ([event, ctx]) =>
        event === "system-health" && (ctx as { state?: string } | undefined)?.state === state
    );
}

describe("parseDarwinSwapUsage", () => {
  it("parses encrypted swap output", () => {
    expect(
      parseDarwinSwapUsage("total = 2048.00M  used = 642.75M  free = 1405.25M  (encrypted)\n")
    ).toEqual({ totalMb: 2048, usedMb: 642.75 });
  });

  it("parses output without the encrypted tail and with mixed units", () => {
    expect(parseDarwinSwapUsage("total = 4.00G  used = 512.00K  free = 3.99G")).toEqual({
      totalMb: 4096,
      usedMb: 0.5,
    });
  });

  it("reads an empty swap file as zero of zero", () => {
    expect(parseDarwinSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M  ")).toEqual({
      totalMb: 0,
      usedMb: 0,
    });
  });

  it("rejects malformed or inconsistent output", () => {
    expect(parseDarwinSwapUsage("")).toBeNull();
    expect(parseDarwinSwapUsage("sysctl: unknown oid 'vm.swapusage'")).toBeNull();
    expect(parseDarwinSwapUsage("total = 1024.00M  free = 1024.00M")).toBeNull();
    expect(parseDarwinSwapUsage("total = 1024.00M  used = 2048.00M  free = 0.00M")).toBeNull();
  });
});

describe("parseKernelPressureLevel", () => {
  it("accepts exactly the three levels XNU defines", () => {
    expect(parseKernelPressureLevel("1\n")).toBe(1);
    expect(parseKernelPressureLevel("2\n")).toBe(2);
    expect(parseKernelPressureLevel("4\n")).toBe(4);
  });

  it("reads anything else as no reading", () => {
    expect(parseKernelPressureLevel("")).toBeNull();
    expect(parseKernelPressureLevel("3")).toBeNull();
    expect(parseKernelPressureLevel("0")).toBeNull();
    expect(parseKernelPressureLevel("sysctl: unknown oid")).toBeNull();
    expect(parseKernelPressureLevel("41")).toBeNull();
  });
});

describe("parseFseventsdRssMb", () => {
  it("matches the exact process name and converts KB to MB", () => {
    const out = [
      "  1024 launchd         ",
      " 82192 fseventsd       ",
      "204800 Google Chrome He",
      "999999 fseventsd-helper",
    ].join("\n");
    expect(parseFseventsdRssMb(out)).toBeCloseTo(82192 / 1024);
  });

  it("returns 0 when fseventsd is not running", () => {
    expect(parseFseventsdRssMb("  1024 launchd\n  2048 WindowServer\n")).toBe(0);
  });

  it("takes the largest instance when several are listed", () => {
    expect(parseFseventsdRssMb(" 1024 fseventsd\n 4096 fseventsd\n 2048 fseventsd")).toBe(4);
  });
});

describe("createSystemMemoryPressureMonitor", () => {
  let now: number;
  let publish: Mock<(payload: SystemMemoryPressurePayload) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    now = 0;
    publish = vi.fn();
  });

  function makeMonitor(opts: {
    isDarwin?: boolean;
    swap: () => SwapUsage | null;
    fseventsdRssMb?: () => number | null;
    kernelPressureLevel?: () => KernelPressureLevel | null;
    onSwapPressure?: (confirmed: boolean) => void;
    onWatchdogPressure?: (elevated: boolean | null, sampledAt: number) => void;
    onActivePressure?: (active: boolean | null, sampledAt: number) => void;
    readWorkloads?: () => Promise<SystemMemoryWorkloads | null>;
  }) {
    const readSwap = vi.fn(async () => opts.swap());
    const readFseventsdRssMb = vi.fn(async () => (opts.fseventsdRssMb ?? (() => 100))());
    const readKernelPressureLevel = vi.fn(async () =>
      (opts.kernelPressureLevel ?? ((): KernelPressureLevel | null => 1))()
    );
    const monitor = createSystemMemoryPressureMonitor({
      isDarwin: opts.isDarwin ?? true,
      swapKind: "swap",
      readSwap,
      readFseventsdRssMb,
      readKernelPressureLevel,
      publish,
      onSwapPressure: opts.onSwapPressure,
      onWatchdogPressure: opts.onWatchdogPressure,
      onActivePressure: opts.onActivePressure,
      readWorkloads: opts.readWorkloads,
      now: () => now,
      wallNow: () => now,
    });
    const tick = async (count = 1) => {
      for (let i = 0; i < count; i++) {
        await monitor.sample();
        now += SAMPLE_INTERVAL_MS;
      }
    };
    return { monitor, readSwap, readFseventsdRssMb, readKernelPressureLevel, tick };
  }

  describe("pressure reading for the main-process watchdog (#13528)", () => {
    const BIG_SWAP_TOTAL_MB = 20 * 1024;
    const bigSwapAt = (percent: number): SwapUsage => ({
      usedMb: (BIG_SWAP_TOTAL_MB * percent) / 100,
      totalMb: BIG_SWAP_TOTAL_MB,
    });

    async function verdictFor(opts: {
      isDarwin?: boolean;
      swap: SwapUsage | null;
      kernelPressureLevel?: KernelPressureLevel | null;
      fseventsdRssMb?: number;
    }) {
      const onWatchdogPressure = vi.fn();
      const { tick } = makeMonitor({
        isDarwin: opts.isDarwin,
        swap: () => opts.swap,
        kernelPressureLevel: () =>
          opts.kernelPressureLevel === undefined ? 1 : opts.kernelPressureLevel,
        fseventsdRssMb: () => opts.fseventsdRssMb ?? 100,
        onWatchdogPressure,
      });
      await tick();
      expect(onWatchdogPressure).toHaveBeenCalledTimes(1);
      return onWatchdogPressure.mock.calls[0]![0] as boolean | null;
    }

    it("reads one kernel warning as elevated, with no confirmation run", async () => {
      expect(await verdictFor({ swap: HEALTHY_SWAP, kernelPressureLevel: 2 })).toBe(true);
      expect(await verdictFor({ swap: HEALTHY_SWAP, kernelPressureLevel: 4 })).toBe(true);
    });

    it("needs heavy swap on Darwin, where a single small swapfile reads nearly full", async () => {
      expect(FULL_SWAP.usedMb).toBeLessThan(SWAP_PRESSURE_MIN_USED_MB);
      expect(await verdictFor({ swap: FULL_SWAP })).toBe(false);
      expect(await verdictFor({ swap: bigSwapAt(91) })).toBe(true);
      expect(await verdictFor({ swap: bigSwapAt(50) })).toBe(false);
      expect(await verdictFor({ isDarwin: false, swap: FULL_SWAP })).toBe(true);
      expect(await verdictFor({ isDarwin: false, swap: swapAt(SWAP_USED_PERCENT_THRESHOLD) })).toBe(
        false
      );
    });

    it("clears only once every reading that applies came back, and ignores fseventsd", async () => {
      expect(await verdictFor({ swap: HEALTHY_SWAP })).toBe(false);
      expect(await verdictFor({ swap: HEALTHY_SWAP, kernelPressureLevel: null })).toBeNull();
      expect(await verdictFor({ swap: null })).toBeNull();
      expect(await verdictFor({ swap: null, kernelPressureLevel: 4 })).toBe(true);
      expect(await verdictFor({ swap: bigSwapAt(91), kernelPressureLevel: null })).toBe(true);
      expect(await verdictFor({ isDarwin: false, swap: null })).toBeNull();
      expect(
        await verdictFor({ swap: HEALTHY_SWAP, fseventsdRssMb: FSEVENTSD_RSS_THRESHOLD_MB * 2 })
      ).toBe(false);
    });

    it("stamps the reading with the time the sample started, not when its probes finished", async () => {
      const onWatchdogPressure = vi.fn();
      const { tick } = makeMonitor({
        swap: () => {
          now += 4_000;
          return HEALTHY_SWAP;
        },
        kernelPressureLevel: () => 2,
        onWatchdogPressure,
      });
      const startedAt = now;
      await tick();
      expect(onWatchdogPressure).toHaveBeenCalledWith(true, startedAt);
    });

    it("reports every sample of a running monitor, each stamped with its own start", async () => {
      const onWatchdogPressure = vi.fn();
      const levels: Array<KernelPressureLevel | null> = [1, 2, null, 1];
      let sampled = 0;
      const { tick } = makeMonitor({
        swap: () => HEALTHY_SWAP,
        kernelPressureLevel: () => levels[sampled++] ?? null,
        onWatchdogPressure,
      });
      const startedAt: number[] = [];
      for (let i = 0; i < levels.length; i++) {
        startedAt.push(now);
        await tick();
      }
      expect(onWatchdogPressure.mock.calls).toEqual([
        [false, startedAt[0]],
        [true, startedAt[1]],
        [null, startedAt[2]],
        [false, startedAt[3]],
      ]);
    });
  });

  describe("kernel-plus-swap pressure for cached-view reclaim (#13223)", () => {
    const BIG_SWAP_TOTAL_MB = 20 * 1024;
    const bigSwapAt = (percent: number): SwapUsage => ({
      usedMb: (BIG_SWAP_TOTAL_MB * percent) / 100,
      totalMb: BIG_SWAP_TOTAL_MB,
    });

    it("confirms after two samples of a kernel warning with heavy swap", async () => {
      const onSwapPressure = vi.fn();
      const { tick } = makeMonitor({
        swap: () => bigSwapAt(94),
        kernelPressureLevel: () => 2,
        onSwapPressure,
      });
      await tick(SWAP_PRESSURE_CONFIRM_SAMPLES);
      expect(onSwapPressure.mock.calls.map(([confirmed]) => confirmed)).toEqual([false, true]);
      expect(
        vi.mocked(logInfo).mock.calls.filter(([event]) => event === "system-health-swap-pressure")
      ).toEqual([
        [
          "system-health-swap-pressure",
          expect.objectContaining({
            state: "confirmed",
            kernelPressureLevel: 2,
            swapUsedPercent: 94,
          }),
        ],
      ]);
    });

    it("never confirms on the kernel warning alone (#12815)", async () => {
      const onSwapPressure = vi.fn();
      const { tick } = makeMonitor({
        swap: () => bigSwapAt(20),
        kernelPressureLevel: () => 4,
        onSwapPressure,
      });
      await tick(4);
      expect(onSwapPressure).not.toHaveBeenCalledWith(true);
    });

    it("never confirms on swap alone, or on a small swapfile however full", async () => {
      const onSwapPressure = vi.fn();
      const normal = makeMonitor({
        swap: () => bigSwapAt(94),
        kernelPressureLevel: () => 1,
        onSwapPressure,
      });
      await normal.tick(4);
      // 91% of 4 GB is under the absolute floor.
      const small = makeMonitor({
        swap: () => swapAt(91),
        kernelPressureLevel: () => 2,
        onSwapPressure,
      });
      await small.tick(4);
      expect(FULL_SWAP.usedMb).toBeLessThan(SWAP_PRESSURE_MIN_USED_MB);
      expect(onSwapPressure).not.toHaveBeenCalledWith(true);
    });

    it("does not count two samples a long sleep apart as consecutive", async () => {
      const onSwapPressure = vi.fn();
      const { tick } = makeMonitor({
        swap: () => bigSwapAt(94),
        kernelPressureLevel: () => 2,
        onSwapPressure,
      });
      await tick();
      now += SWAP_PRESSURE_STALE_MS;
      await tick();
      expect(onSwapPressure).not.toHaveBeenCalledWith(true);
      await tick();
      expect(onSwapPressure).toHaveBeenLastCalledWith(true);
    });

    it("does not count across a wall clock that stepped backwards", async () => {
      const onSwapPressure = vi.fn();
      let wall = 1_000_000;
      const monitor = createSystemMemoryPressureMonitor({
        isDarwin: true,
        swapKind: "swap",
        readSwap: async () => bigSwapAt(94),
        readFseventsdRssMb: async () => 100,
        readKernelPressureLevel: async () => 2,
        publish,
        onSwapPressure,
        now: () => now,
        wallNow: () => wall,
      });
      await monitor.sample();
      now += SAMPLE_INTERVAL_MS;
      wall -= 10 * 60_000;
      await monitor.sample();
      expect(onSwapPressure).not.toHaveBeenCalledWith(true);
      now += SAMPLE_INTERVAL_MS;
      wall += SAMPLE_INTERVAL_MS;
      await monitor.sample();
      expect(onSwapPressure).toHaveBeenLastCalledWith(true);
    });

    it("discards a sample whose probes straddled a sleep", async () => {
      const onSwapPressure = vi.fn();
      const { tick } = makeMonitor({
        swap: () => bigSwapAt(94),
        kernelPressureLevel: () => {
          // The machine slept while this probe was in flight.
          now += 60 * 60_000;
          return 2;
        },
        onSwapPressure,
      });
      await tick(3);
      expect(onSwapPressure).not.toHaveBeenCalledWith(true);
    });

    it("clears on the first sample that fails the test, or fails to read", async () => {
      const onSwapPressure = vi.fn();
      let swap: SwapUsage | null = bigSwapAt(94);
      const { tick } = makeMonitor({
        swap: () => swap,
        kernelPressureLevel: () => 2,
        onSwapPressure,
      });
      await tick(2);
      swap = null;
      await tick();
      expect(onSwapPressure).toHaveBeenLastCalledWith(false);
      swap = bigSwapAt(94);
      await tick();
      expect(onSwapPressure).toHaveBeenLastCalledWith(false);
      await tick();
      expect(onSwapPressure).toHaveBeenLastCalledWith(true);
    });
  });

  it("samples at most once per interval however often the poll calls it", async () => {
    const { monitor, readSwap } = makeMonitor({ swap: () => HEALTHY_SWAP });

    await monitor.sample();
    now += SAMPLE_INTERVAL_MS / 2;
    await monitor.sample();
    expect(readSwap).toHaveBeenCalledTimes(1);

    now += SAMPLE_INTERVAL_MS / 2;
    await monitor.sample();
    expect(readSwap).toHaveBeenCalledTimes(2);
  });

  it("never starts a second sample while one is still in flight", async () => {
    let release!: (value: SwapUsage) => void;
    const readSwap = vi.fn(
      () =>
        new Promise<SwapUsage>((resolve) => {
          release = resolve;
        })
    );
    const monitor = createSystemMemoryPressureMonitor({
      isDarwin: false,
      swapKind: "swap",
      readSwap,
      readFseventsdRssMb: vi.fn(),
      readKernelPressureLevel: vi.fn(),
      publish,
      now: () => now,
    });

    const first = monitor.sample();
    now += 10 * SAMPLE_INTERVAL_MS;
    void monitor.sample();
    expect(readSwap).toHaveBeenCalledTimes(1);

    release(HEALTHY_SWAP);
    await first;
    const second = monitor.sample();
    expect(readSwap).toHaveBeenCalledTimes(2);
    release(HEALTHY_SWAP);
    await second;
  });

  it("logs the first over-threshold sample and the episode opening, and publishes once", async () => {
    const { tick } = makeMonitor({ isDarwin: false, swap: () => FULL_SWAP });

    await tick(EPISODE_OPEN_SAMPLES - 1);
    expect(publish).not.toHaveBeenCalled();

    await tick(3);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({
      status: "degraded",
      swapUsedPercent: 91,
      swapKind: "swap",
      fseventsdRssMb: null,
      kernelPressureLevel: null,
      escalated: false,
      workloads: null,
    });

    const records = systemHealthRecords(logWarn, "over");
    expect(
      records.map(([, ctx]) => (ctx as { consecutiveSamples: number }).consecutiveSamples)
    ).toEqual([1, EPISODE_OPEN_SAMPLES]);
    expect(records[0]![1]).toEqual({
      state: "over",
      swapUsedPercent: 91,
      swapUsedMb: Math.round(FULL_SWAP.usedMb),
      swapTotalMb: SWAP_TOTAL_MB,
      swapKind: "swap",
      fseventsdRssMb: null,
      kernelPressureLevel: null,
      consecutiveSamples: 1,
    });
  });

  it("stays quiet while only the figures move within an open episode (#12888)", async () => {
    let percent = 85;
    const { tick } = makeMonitor({ isDarwin: false, swap: () => swapAt(percent) });

    await tick(EPISODE_OPEN_SAMPLES);
    for (let i = 0; i < 20; i++) {
      percent = 85 + (i % 10);
      await tick(1);
    }

    expect(systemHealthRecords(logWarn, "over")).toHaveLength(2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("logs again when the cause or the kernel level changes", async () => {
    let fseventsd = 100;
    let level: KernelPressureLevel = 1;
    const { tick } = makeMonitor({
      swap: growingSwap(),
      fseventsdRssMb: () => fseventsd,
      kernelPressureLevel: () => level,
    });

    await tick(EPISODE_OPEN_SAMPLES + 2);
    expect(systemHealthRecords(logWarn, "over")).toHaveLength(2);

    fseventsd = FSEVENTSD_RSS_THRESHOLD_MB + 1;
    await tick(3);
    expect(systemHealthRecords(logWarn, "over")).toHaveLength(3);

    level = 2;
    await tick(1);
    level = 4;
    await tick(3);
    const records = systemHealthRecords(logWarn, "over");
    expect(records).toHaveLength(5);
    expect(records[4]![1]).toEqual(expect.objectContaining({ kernelPressureLevel: 4 }));
  });

  describe("escalation within an open episode (#13529)", () => {
    it("publishes again on each higher kernel level, never on the way back down", async () => {
      let level: KernelPressureLevel = 2;
      const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, kernelPressureLevel: () => level });

      await tick(EPISODE_OPEN_SAMPLES);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ kernelPressureLevel: "warn", escalated: false })
      );

      level = 4;
      await tick(1);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ kernelPressureLevel: "critical", escalated: true })
      );
      expect(systemHealthRecords(logWarn, "escalated")).toHaveLength(1);

      level = 2;
      await tick(3);
      level = 4;
      await tick(3);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it("publishes again when a threshold is newly crossed, and only once for it", async () => {
      let fseventsd = 100;
      let stalled = false;
      const grow = growingSwap();
      const { tick } = makeMonitor({
        swap: () => (stalled ? HEALTHY_SWAP : grow()),
        fseventsdRssMb: () => fseventsd,
      });

      // The first sample only sets the baseline swap growth is measured from.
      await tick(EPISODE_OPEN_SAMPLES + 1);
      fseventsd = FSEVENTSD_RSS_THRESHOLD_MB + 1;
      await tick(1);
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({
          swapUsedPercent: 91,
          fseventsdRssMb: FSEVENTSD_RSS_THRESHOLD_MB + 1,
          escalated: true,
        })
      );

      // Swap stalling and growing again is the same threshold, not a new one.
      stalled = true;
      await tick(1);
      stalled = false;
      await tick(3);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it("keeps the episode's worst in every publish, and alternating readings cannot re-arm it", async () => {
      let level: KernelPressureLevel = 4;
      let fseventsd = 100;
      const { tick } = makeMonitor({
        swap: () => HEALTHY_SWAP,
        kernelPressureLevel: () => level,
        fseventsdRssMb: () => fseventsd,
      });

      await tick(EPISODE_OPEN_SAMPLES);
      for (let i = 0; i < 40; i++) {
        const even = i % 2 === 0;
        level = even ? 2 : 4;
        fseventsd = even ? FSEVENTSD_RSS_THRESHOLD_MB + 1 : 100;
        await tick(1);
      }

      expect(publish.mock.calls.map(([p]) => [p.kernelPressureLevel, p.fseventsdRssMb])).toEqual([
        ["critical", null],
        ["critical", FSEVENTSD_RSS_THRESHOLD_MB + 1],
      ]);
    });

    it("keeps a published cause whose reading failed on the escalating sample", async () => {
      let failed = false;
      let level: KernelPressureLevel = 1;
      const grow = growingSwap();
      const { tick } = makeMonitor({
        swap: () => (failed ? null : grow()),
        kernelPressureLevel: () => level,
      });

      await tick(EPISODE_OPEN_SAMPLES + 1);
      failed = true;
      level = 4;
      await tick(1);
      failed = false;
      await tick(3);

      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ swapUsedPercent: 91, kernelPressureLevel: "critical" })
      );
    });

    it("starts the next episode from nothing after a recovery", async () => {
      let level: KernelPressureLevel = 4;
      const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, kernelPressureLevel: () => level });

      await tick(EPISODE_OPEN_SAMPLES);
      level = 1;
      await tick(EPISODE_CLEAR_SAMPLES);
      level = 2;
      await tick(EPISODE_OPEN_SAMPLES);
      level = 4;
      await tick(1);

      expect(
        publish.mock.calls.map(([p]) => [p.status, p.kernelPressureLevel, p.escalated])
      ).toEqual([
        ["degraded", "critical", false],
        ["normal", null, false],
        ["degraded", "warn", false],
        ["degraded", "critical", true],
      ]);
    });

    it("attaches the workloads to each degraded publish but never to recovery", async () => {
      const workloads: SystemMemoryWorkloads = {
        appMemoryMb: 1800,
        projects: [{ projectId: "p1", projectName: "App", terminalCount: 4, memoryMb: 9000 }],
        agentsRunning: 3,
        memoryTotalMb: 36864,
      };
      const readWorkloads = vi.fn(async () => workloads);
      let level: KernelPressureLevel = 2;
      const { tick } = makeMonitor({
        swap: () => HEALTHY_SWAP,
        kernelPressureLevel: () => level,
        readWorkloads,
      });

      await tick(EPISODE_OPEN_SAMPLES + 2);
      expect(readWorkloads).toHaveBeenCalledTimes(1);
      level = 4;
      await tick(1);
      level = 1;
      await tick(EPISODE_CLEAR_SAMPLES);

      expect(readWorkloads).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls.map(([p]) => p.workloads)).toEqual([workloads, workloads, null]);
    });

    it("publishes without workloads when reading them fails or stalls", async () => {
      vi.useFakeTimers();
      try {
        let read: () => Promise<SystemMemoryWorkloads | null> = () =>
          Promise.reject(new Error("pty host gone"));
        let level: KernelPressureLevel = 2;
        const { monitor } = makeMonitor({
          swap: () => HEALTHY_SWAP,
          kernelPressureLevel: () => level,
          readWorkloads: () => read(),
        });
        for (let i = 0; i < EPISODE_OPEN_SAMPLES; i++) {
          await monitor.sample();
          now += SAMPLE_INTERVAL_MS;
        }
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ workloads: null }));

        read = () => new Promise(() => {});
        level = 4;
        const pending = monitor.sample();
        await vi.advanceTimersByTimeAsync(WORKLOADS_READ_TIMEOUT_MS);
        await pending;
        expect(publish).toHaveBeenCalledTimes(2);
        expect(publish).toHaveBeenLastCalledWith(
          expect.objectContaining({ kernelPressureLevel: "critical", workloads: null })
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("does not re-log when a failed reading interrupts an elevated run", async () => {
    let level: KernelPressureLevel | null = 1;
    const { tick } = makeMonitor({ swap: growingSwap(), kernelPressureLevel: () => level });

    await tick(EPISODE_OPEN_SAMPLES + 1);
    level = null;
    await tick(2);
    level = 1;
    await tick(2);

    expect(systemHealthRecords(logWarn, "over")).toHaveLength(2);
  });

  it("logs a kernel change seen while an unrelated reading fails", async () => {
    let fseventsd: number | null = 100;
    let level: KernelPressureLevel = 1;
    const { tick } = makeMonitor({
      swap: growingSwap(),
      fseventsdRssMb: () => fseventsd,
      kernelPressureLevel: () => level,
    });

    await tick(EPISODE_OPEN_SAMPLES + 1);
    fseventsd = null;
    level = 4;
    await tick(1);

    const records = systemHealthRecords(logWarn, "over");
    expect(records).toHaveLength(3);
    expect(records[2]![1]).toEqual(expect.objectContaining({ kernelPressureLevel: 4 }));
  });

  it("does not re-log when a reading that failed on the first sample comes back healthy", async () => {
    let level: KernelPressureLevel | null = 1;
    const { tick } = makeMonitor({ swap: growingSwap(), kernelPressureLevel: () => level });

    // Sets the baseline swap growth is measured from.
    await tick(1);
    level = null;
    await tick(1);
    level = 1;
    await tick(1);

    expect(systemHealthRecords(logWarn, "over")).toHaveLength(1);
  });

  it("does not re-log a reading that flaps around the threshold without recovering", async () => {
    const readings = [FULL_SWAP, HEALTHY_SWAP, FULL_SWAP, HEALTHY_SWAP, FULL_SWAP, HEALTHY_SWAP];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(readings.length);
    expect(systemHealthRecords(logWarn, "over")).toHaveLength(1);
  });

  it("logs the first sample of a new spike after a recovery", async () => {
    let swap = FULL_SWAP;
    const { tick } = makeMonitor({ isDarwin: false, swap: () => swap });

    await tick(1);
    swap = HEALTHY_SWAP;
    await tick(EPISODE_CLEAR_SAMPLES);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(1);
    swap = FULL_SWAP;
    await tick(1);

    expect(systemHealthRecords(logWarn, "over")).toHaveLength(2);
  });

  it("requires the over-threshold samples to be consecutive", async () => {
    const readings = [FULL_SWAP, FULL_SWAP, HEALTHY_SWAP, FULL_SWAP, FULL_SWAP];
    const { tick } = makeMonitor({ isDarwin: false, swap: () => readings.shift()! });

    await tick(5);
    expect(publish).not.toHaveBeenCalled();
  });

  it("opens on an fseventsd footprint over threshold and reports only that figure", async () => {
    const rssMb = 36 * 1024;
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, fseventsdRssMb: () => rssMb });

    await tick(EPISODE_OPEN_SAMPLES);
    expect(publish).toHaveBeenCalledWith({
      status: "degraded",
      swapUsedPercent: null,
      swapKind: "swap",
      fseventsdRssMb: rssMb,
      kernelPressureLevel: null,
      escalated: false,
      workloads: null,
    });
  });

  it("opens on a kernel warning alone and reports the level macOS gave (#12799)", async () => {
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, kernelPressureLevel: () => 2 });

    await tick(EPISODE_OPEN_SAMPLES);
    expect(publish).toHaveBeenCalledWith({
      status: "degraded",
      swapUsedPercent: null,
      swapKind: "swap",
      fseventsdRssMb: null,
      kernelPressureLevel: "warn",
      escalated: false,
      workloads: null,
    });
  });

  it("reports a critical level and closes once the kernel reads normal", async () => {
    let level: KernelPressureLevel = 4;
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, kernelPressureLevel: () => level });

    await tick(EPISODE_OPEN_SAMPLES);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "degraded", kernelPressureLevel: "critical" })
    );
    level = 1;
    await tick(EPISODE_CLEAR_SAMPLES);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "normal", kernelPressureLevel: null })
    );
  });

  it("never proves recovery on Darwin without a kernel reading", async () => {
    let level: KernelPressureLevel | null = 4;
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, kernelPressureLevel: () => level });

    await tick(EPISODE_OPEN_SAMPLES);
    level = null;
    await tick(EPISODE_CLEAR_SAMPLES + 2);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("does not trip on an fseventsd footprint exactly at the threshold", async () => {
    const { tick } = makeMonitor({
      swap: () => HEALTHY_SWAP,
      fseventsdRssMb: () => FSEVENTSD_RSS_THRESHOLD_MB,
    });

    await tick(EPISODE_OPEN_SAMPLES);
    expect(publish).not.toHaveBeenCalled();
    expect(systemHealthRecords(logWarn, "over")).toHaveLength(0);
  });

  it("closes after consecutive clear samples with one recovery record and one publish", async () => {
    let swap = FULL_SWAP;
    const { tick } = makeMonitor({ isDarwin: false, swap: () => swap });

    await tick(EPISODE_OPEN_SAMPLES);
    swap = HEALTHY_SWAP;
    await tick(EPISODE_CLEAR_SAMPLES - 1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(0);

    await tick(5);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith({
      status: "normal",
      swapUsedPercent: null,
      swapKind: "swap",
      fseventsdRssMb: null,
      kernelPressureLevel: null,
      escalated: false,
      workloads: null,
    });
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(1);
  });

  it("opens a fresh episode after a recovery", async () => {
    let swap = FULL_SWAP;
    const { tick } = makeMonitor({ isDarwin: false, swap: () => swap });

    await tick(EPISODE_OPEN_SAMPLES);
    swap = HEALTHY_SWAP;
    await tick(EPISODE_CLEAR_SAMPLES);
    swap = FULL_SWAP;
    await tick(EPISODE_OPEN_SAMPLES);

    expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal", "degraded"]);
  });

  it("logs the recovery of a blip that never opened an episode without publishing", async () => {
    const readings = [FULL_SWAP, HEALTHY_SWAP, HEALTHY_SWAP, HEALTHY_SWAP];
    const { tick } = makeMonitor({ isDarwin: false, swap: () => readings.shift()! });

    await tick(readings.length);
    expect(systemHealthRecords(logWarn, "over")).toHaveLength(1);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it("stays silent while everything is clear", async () => {
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP });

    await tick(10);
    expect(logWarn).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("lets a failed reading break an over-threshold run", async () => {
    const { tick } = makeMonitor({
      isDarwin: false,
      swap: sequence([FULL_SWAP, FULL_SWAP, null, FULL_SWAP, FULL_SWAP], FULL_SWAP),
    });

    await tick(5);
    expect(publish).not.toHaveBeenCalled();
    await tick(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("lets a failed reading break a recovery run without closing the episode", async () => {
    const readings: Array<SwapUsage | null> = [
      ...Array<SwapUsage>(EPISODE_OPEN_SAMPLES).fill(FULL_SWAP),
      HEALTHY_SWAP,
      HEALTHY_SWAP,
      null,
      HEALTHY_SWAP,
      HEALTHY_SWAP,
    ];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(EPISODE_OPEN_SAMPLES + 5);
    expect(publish).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: "normal" }));
  });

  it("lets a new over-threshold sample restart a partial recovery", async () => {
    const readings: SwapUsage[] = [
      ...Array<SwapUsage>(EPISODE_OPEN_SAMPLES).fill(FULL_SWAP),
      HEALTHY_SWAP,
      HEALTHY_SWAP,
      FULL_SWAP,
      HEALTHY_SWAP,
      HEALTHY_SWAP,
    ];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(EPISODE_OPEN_SAMPLES + 5);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(0);
    await tick(1);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("trips on swap just over the threshold but not exactly at it", async () => {
    const atThreshold = makeMonitor({
      isDarwin: false,
      swap: () => swapAt(SWAP_USED_PERCENT_THRESHOLD),
    });
    await atThreshold.tick(EPISODE_OPEN_SAMPLES);
    expect(publish).not.toHaveBeenCalled();

    const justOver = makeMonitor({
      isDarwin: false,
      swap: () => swapAt(SWAP_USED_PERCENT_THRESHOLD + 1),
    });
    await justOver.tick(EPISODE_OPEN_SAMPLES);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("never proves recovery from samples with a failed reading", async () => {
    let fseventsd: number | null = 36 * 1024;
    const { tick } = makeMonitor({ swap: () => HEALTHY_SWAP, fseventsdRssMb: () => fseventsd });

    await tick(EPISODE_OPEN_SAMPLES);
    fseventsd = null;
    await tick(10);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(0);
  });

  it("survives a reader that throws synchronously and samples again next time", async () => {
    const readSwap = vi
      .fn<() => Promise<SwapUsage | null>>()
      .mockImplementationOnce(() => {
        throw new Error("not a promise");
      })
      .mockResolvedValue(HEALTHY_SWAP);
    const monitor = createSystemMemoryPressureMonitor({
      isDarwin: false,
      swapKind: "swap",
      readSwap,
      readFseventsdRssMb: vi.fn(),
      readKernelPressureLevel: vi.fn(),
      publish,
      now: () => now,
    });

    await expect(monitor.sample()).resolves.toBeUndefined();
    now += SAMPLE_INTERVAL_MS;
    await monitor.sample();
    expect(readSwap).toHaveBeenCalledTimes(2);
  });

  it("treats a rejected reader as a failed reading", async () => {
    const monitor = createSystemMemoryPressureMonitor({
      isDarwin: false,
      swapKind: "swap",
      readSwap: vi.fn().mockRejectedValue(new Error("sysctl timed out")),
      readFseventsdRssMb: vi.fn(),
      readKernelPressureLevel: vi.fn(),
      publish,
      now: () => now,
    });

    await expect(monitor.sample()).resolves.toBeUndefined();
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("never reads fseventsd off Darwin and treats swap alone as a full observation", async () => {
    let swap = FULL_SWAP;
    const { tick, readFseventsdRssMb, readKernelPressureLevel } = makeMonitor({
      isDarwin: false,
      swap: () => swap,
    });

    await tick(EPISODE_OPEN_SAMPLES);
    swap = HEALTHY_SWAP;
    await tick(EPISODE_CLEAR_SAMPLES);

    expect(readFseventsdRssMb).not.toHaveBeenCalled();
    expect(readKernelPressureLevel).not.toHaveBeenCalled();
    expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);
  });

  describe("active pressure for a workspace host given up during an episode (#18295)", () => {
    const BIG_SWAP_TOTAL_MB = 20 * 1024;

    async function verdicts(opts: {
      isDarwin?: boolean;
      swap: () => SwapUsage | null;
      kernelPressureLevel?: () => KernelPressureLevel | null;
      fseventsdRssMb?: () => number | null;
      samples: number;
    }) {
      const onActivePressure = vi.fn();
      const onWatchdogPressure = vi.fn();
      const { tick } = makeMonitor({
        isDarwin: opts.isDarwin,
        swap: opts.swap,
        kernelPressureLevel: opts.kernelPressureLevel,
        fseventsdRssMb: opts.fseventsdRssMb,
        onActivePressure,
        onWatchdogPressure,
      });
      const startedAt: number[] = [];
      for (let i = 0; i < opts.samples; i++) {
        startedAt.push(now);
        await tick();
      }
      return {
        active: onActivePressure.mock.calls.map(([active]) => active as boolean | null),
        watchdog: onWatchdogPressure.mock.calls.map(([elevated]) => elevated as boolean | null),
        stamps: onActivePressure.mock.calls.map(([, sampledAt]) => sampledAt as number),
        startedAt,
      };
    }

    it("reads a Mac carrying old swap at normal kernel pressure as clear, though the watchdog stays elevated", async () => {
      const { active, watchdog } = await verdicts({
        swap: () => ({ usedMb: BIG_SWAP_TOTAL_MB * 0.96, totalMb: BIG_SWAP_TOTAL_MB }),
        fseventsdRssMb: () => FSEVENTSD_RSS_THRESHOLD_MB * 2,
        samples: 3,
      });
      expect(watchdog).toEqual([true, true, true]);
      // The first sample has no growth to measure, so it decides nothing.
      expect(active).toEqual([null, false, false]);
    });

    it("reads a kernel warning as active on any sample, measured growth or not", async () => {
      const levels: Array<KernelPressureLevel | null> = [2, 1, 4, 1];
      let read = 0;
      const { active } = await verdicts({
        swap: () => HEALTHY_SWAP,
        kernelPressureLevel: () => levels[read++] ?? 1,
        samples: levels.length,
      });
      expect(active).toEqual([true, false, true, false]);
    });

    it("reads growing swap as active once there is a baseline, even when the kernel probe fails", async () => {
      for (const kernelPressureLevel of [() => 1 as const, () => null]) {
        let usedMb = 1024;
        const { active } = await verdicts({
          swap: () => {
            usedMb += SWAP_GROWTH_HOLD_MB_PER_MIN;
            return { usedMb, totalMb: 16 * 1024 };
          },
          kernelPressureLevel,
          samples: 3,
        });
        expect(active).toEqual([null, true, true]);
      }
    });

    it("leaves a sample undecided when a reading it needs failed or growth went unmeasured", async () => {
      const kernelFailed = await verdicts({
        swap: () => HEALTHY_SWAP,
        kernelPressureLevel: () => null,
        samples: 3,
      });
      expect(kernelFailed.active).toEqual([null, null, null]);

      const swapFailed = await verdicts({ swap: () => null, samples: 2 });
      expect(swapFailed.active).toEqual([null, null]);

      const swapFailedUnderWarning = await verdicts({
        swap: () => null,
        kernelPressureLevel: () => 2,
        samples: 1,
      });
      expect(swapFailedUnderWarning.active).toEqual([true]);

      // A swap reading after a failed one only rebaselines.
      const readings: Array<SwapUsage | null> = [HEALTHY_SWAP, null, HEALTHY_SWAP, HEALTHY_SWAP];
      const gap = await verdicts({ swap: sequence(readings, HEALTHY_SWAP), samples: 4 });
      expect(gap.active).toEqual([null, null, null, false]);
    });

    it("reads a probe that outlived its timeout (it spanned a sleep) as undecided", async () => {
      let read = 0;
      const { active } = await verdicts({
        swap: () => {
          read++;
          if (read === 2) now += 60_000;
          return HEALTHY_SWAP;
        },
        samples: 3,
      });
      expect(active).toEqual([null, null, null]);
    });

    it("uses growth, not occupancy, off Darwin too", async () => {
      const flat = await verdicts({
        isDarwin: false,
        swap: () => swapAt(SWAP_USED_PERCENT_THRESHOLD + 10),
        kernelPressureLevel: () => null,
        samples: 3,
      });
      expect(flat.active).toEqual([null, false, false]);

      const totalMb = 16 * 1024;
      let usedMb = totalMb * 0.85;
      const growing = await verdicts({
        isDarwin: false,
        swap: () => {
          usedMb += SWAP_GROWTH_HOLD_MB_PER_MIN;
          return { usedMb, totalMb };
        },
        kernelPressureLevel: () => null,
        samples: 3,
      });
      expect(growing.active).toEqual([null, true, true]);
    });

    it("off Darwin, growth with headroom left is not pressure (Windows reports commit charge)", async () => {
      let usedMb = 1024;
      const { active } = await verdicts({
        isDarwin: false,
        swap: () => {
          usedMb += SWAP_GROWTH_HOLD_MB_PER_MIN * 4;
          return { usedMb, totalMb: 32 * 1024 };
        },
        kernelPressureLevel: () => null,
        samples: 3,
      });
      expect(active).toEqual([null, false, false]);
    });

    it("stamps each verdict with the start of its own sample", async () => {
      const { stamps, startedAt } = await verdicts({ swap: () => HEALTHY_SWAP, samples: 3 });
      expect(stamps).toEqual(startedAt);
    });
  });

  describe("swap on Darwin counts only while it grows (#18273)", () => {
    it("opens nothing at normal pressure on old swap that reads nearly full", async () => {
      // macOS resizes the swapfile set under a flat swap in use.
      const readings: SwapUsage[] = [
        { usedMb: 6031, totalMb: 7168 },
        { usedMb: 6040, totalMb: 8192 },
        { usedMb: 6040, totalMb: 6144 },
        { usedMb: 6052, totalMb: 7168 },
        { usedMb: 6052, totalMb: 6144 },
      ];
      const { tick } = makeMonitor({ swap: sequence(readings, { usedMb: 6052, totalMb: 7168 }) });

      await tick(20);
      expect(publish).not.toHaveBeenCalled();
      expect(systemHealthRecords(logWarn, "over")).toHaveLength(0);
    });

    it("does not open on a single jump in swap used", async () => {
      const readings: SwapUsage[] = [
        { usedMb: 4331, totalMb: 5120 },
        { usedMb: 6544, totalMb: 8192 },
      ];
      const { tick } = makeMonitor({ swap: sequence(readings, { usedMb: 6544, totalMb: 8192 }) });

      await tick(20);
      expect(publish).not.toHaveBeenCalled();
    });

    it("opens on sustained growth at normal kernel pressure, whatever the occupancy", async () => {
      let usedMb = 1024;
      const { tick } = makeMonitor({
        swap: () => {
          usedMb += SWAP_GROWTH_OPEN_MB_PER_MIN;
          return { usedMb, totalMb: 16 * 1024 };
        },
      });

      // The first sample only sets the baseline.
      await tick(EPISODE_OPEN_SAMPLES);
      expect(publish).not.toHaveBeenCalled();
      await tick(1);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "degraded",
          swapUsedPercent: Math.round(
            ((1024 + 4 * SWAP_GROWTH_OPEN_MB_PER_MIN) / (16 * 1024)) * 100
          ),
          kernelPressureLevel: null,
        })
      );
    });

    it("measures growth per minute, so a stretched poll needs the same rate", async () => {
      let usedMb = 1024;
      let stepMb = SWAP_GROWTH_OPEN_MB_PER_MIN;
      const { monitor } = makeMonitor({
        swap: () => {
          usedMb += stepMb;
          return { usedMb, totalMb: 16 * 1024 };
        },
      });
      // 150s apart, as the focus-throttled poll runs.
      const tickEvery = async (count: number) => {
        for (let i = 0; i < count; i++) {
          await monitor.sample();
          now += 150_000;
        }
      };

      await tickEvery(EPISODE_OPEN_SAMPLES + 3);
      expect(publish).not.toHaveBeenCalled();
      stepMb = SWAP_GROWTH_OPEN_MB_PER_MIN * 2.5;
      await tickEvery(EPISODE_OPEN_SAMPLES);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it("holds an open episode at the lower rate and closes once growth stalls", async () => {
      let usedMb = 1024;
      let stepMb = SWAP_GROWTH_OPEN_MB_PER_MIN;
      const { tick } = makeMonitor({
        swap: () => {
          usedMb += stepMb;
          return { usedMb, totalMb: usedMb };
        },
      });

      await tick(EPISODE_OPEN_SAMPLES + 1);
      expect(publish).toHaveBeenCalledTimes(1);
      stepMb = SWAP_GROWTH_HOLD_MB_PER_MIN;
      await tick(EPISODE_CLEAR_SAMPLES + 2);
      expect(publish).toHaveBeenCalledTimes(1);
      stepMb = SWAP_GROWTH_HOLD_MB_PER_MIN - 1;
      await tick(EPISODE_CLEAR_SAMPLES);
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);

      // Back below the open rate, the hold no longer applies.
      stepMb = SWAP_GROWTH_HOLD_MB_PER_MIN;
      await tick(EPISODE_OPEN_SAMPLES + 2);
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it("does not count growth across a gap too long for consecutive samples", async () => {
      let usedMb = 1024;
      const { monitor } = makeMonitor({
        swap: () => {
          usedMb += 8 * 1024;
          return { usedMb, totalMb: usedMb };
        },
      });

      for (let i = 0; i < EPISODE_OPEN_SAMPLES + 2; i++) {
        await monitor.sample();
        now += SWAP_PRESSURE_STALE_MS + 1;
      }
      expect(publish).not.toHaveBeenCalled();
      expect(systemHealthRecords(logWarn, "over")).toHaveLength(0);
    });

    it("rebaselines after a failed swap reading", async () => {
      let usedMb = 1024;
      const readings: Array<SwapUsage | null> = [];
      const next = () => {
        usedMb += 1024;
        return { usedMb, totalMb: usedMb };
      };
      // Each failure leaves the reading after it unpaired, so no run of three.
      for (let i = 0; i < 4; i++) readings.push(next(), next(), next(), null);
      const { tick } = makeMonitor({ swap: sequence(readings, HEALTHY_SWAP) });

      await tick(readings.length);
      expect(publish).not.toHaveBeenCalled();
    });

    it("closes a kernel episode while old swap still reads nearly full", async () => {
      let level: KernelPressureLevel = 2;
      const { tick } = makeMonitor({ swap: () => FULL_SWAP, kernelPressureLevel: () => level });

      await tick(EPISODE_OPEN_SAMPLES);
      expect(publish).toHaveBeenLastCalledWith(
        expect.objectContaining({ kernelPressureLevel: "warn", swapUsedPercent: null })
      );
      level = 1;
      await tick(EPISODE_CLEAR_SAMPLES);
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);
    });

    it("leaves the watchdog's heavy-swap reading on the percentage", async () => {
      const onWatchdogPressure = vi.fn();
      let totalMb = 6400;
      const { tick } = makeMonitor({
        swap: () => ({ usedMb: 6000, totalMb }),
        onWatchdogPressure,
      });

      await tick(EPISODE_OPEN_SAMPLES);
      totalMb = 8192;
      await tick(1);
      expect(onWatchdogPressure.mock.calls.map(([elevated]) => elevated)).toEqual([
        ...Array<boolean>(EPISODE_OPEN_SAMPLES).fill(true),
        false,
      ]);
      expect(publish).not.toHaveBeenCalled();
    });

    /** Swap used grows by `rate()` MB per one-minute sample. */
    function swapGrowingAt(rate: () => number): () => SwapUsage {
      let usedMb = 1024;
      return () => {
        usedMb += rate();
        return { usedMb, totalMb: usedMb };
      };
    }

    it("keeps the hold through one easing sample until the episode recovers", async () => {
      const rates = [
        ...Array<number>(EPISODE_OPEN_SAMPLES + 1).fill(SWAP_GROWTH_OPEN_MB_PER_MIN),
        SWAP_GROWTH_HOLD_MB_PER_MIN - 1,
        90,
        90,
        90,
      ];
      const { tick } = makeMonitor({ swap: swapGrowingAt(() => rates.shift() ?? 90) });

      await tick(EPISODE_OPEN_SAMPLES + 6);
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded"]);
    });

    it("keeps the hold while another cause carries a sample swap eased on", async () => {
      let level: KernelPressureLevel = 1;
      const rates = [
        ...Array<number>(EPISODE_OPEN_SAMPLES + 1).fill(SWAP_GROWTH_OPEN_MB_PER_MIN),
        0,
      ];
      const { tick } = makeMonitor({
        swap: swapGrowingAt(() => rates.shift() ?? 90),
        kernelPressureLevel: () => level,
      });

      await tick(EPISODE_OPEN_SAMPLES + 1);
      level = 2;
      await tick(1);
      level = 1;
      await tick(EPISODE_CLEAR_SAMPLES + 1);
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "degraded"]);
    });

    it("does not read a wall clock stepping back as faster growth", async () => {
      let mono = 0;
      let wall = 1_000_000;
      let usedMb = 1024;
      const monitor = createSystemMemoryPressureMonitor({
        isDarwin: true,
        swapKind: "swap",
        readSwap: async () => {
          usedMb += 80;
          return { usedMb, totalMb: usedMb };
        },
        readFseventsdRssMb: async () => 100,
        readKernelPressureLevel: async () => 1,
        publish,
        now: () => mono,
        wallNow: () => wall,
      });

      // 80 MB a minute; each minute the wall clock is corrected back 30s.
      for (let i = 0; i < EPISODE_OPEN_SAMPLES + 3; i++) {
        await monitor.sample();
        mono += 60_000;
        wall += 30_000;
      }
      expect(publish).not.toHaveBeenCalled();
    });

    it("never lets readings across long gaps close an episode swap holds", async () => {
      let rate = SWAP_GROWTH_OPEN_MB_PER_MIN;
      const { monitor, tick } = makeMonitor({ swap: swapGrowingAt(() => rate) });

      await tick(EPISODE_OPEN_SAMPLES + 1);
      rate = 0;
      await tick(EPISODE_CLEAR_SAMPLES - 1);
      rate = 90;
      for (let i = 0; i < EPISODE_CLEAR_SAMPLES; i++) {
        now += SWAP_PRESSURE_STALE_MS + 1;
        await monitor.sample();
      }
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded"]);

      // Paired readings again show whether growth stopped.
      rate = 0;
      now += SAMPLE_INTERVAL_MS;
      await tick(EPISODE_CLEAR_SAMPLES + 1);
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);
    });

    it("does not let a kernel episode hold swap to the lower rate", async () => {
      let level: KernelPressureLevel = 2;
      const { tick } = makeMonitor({
        swap: swapGrowingAt(() => SWAP_GROWTH_HOLD_MB_PER_MIN),
        kernelPressureLevel: () => level,
      });

      await tick(EPISODE_OPEN_SAMPLES + 1);
      level = 1;
      await tick(EPISODE_CLEAR_SAMPLES);
      expect(publish.mock.calls.map(([p]) => [p.status, p.swapUsedPercent])).toEqual([
        ["degraded", null],
        ["normal", null],
      ]);
    });

    it("escalates an fseventsd episode once swap starts growing", async () => {
      let rate = 0;
      const { tick } = makeMonitor({
        swap: swapGrowingAt(() => rate),
        fseventsdRssMb: () => FSEVENTSD_RSS_THRESHOLD_MB + 1,
      });

      await tick(EPISODE_OPEN_SAMPLES);
      rate = SWAP_GROWTH_OPEN_MB_PER_MIN;
      await tick(3);
      expect(publish.mock.calls.map(([p]) => [p.swapUsedPercent, p.escalated])).toEqual([
        [null, false],
        [100, true],
      ]);
    });

    it("ignores growth across a probe that straddled a sleep, the first one included", async () => {
      const grow = swapGrowingAt(() => 1024);
      const delayed = new Set([0]);
      let call = 0;
      const { tick } = makeMonitor({
        swap: () => {
          // The wall clock jumps while this probe is out, as across a sleep.
          if (delayed.has(call++)) now += 10_001;
          return grow();
        },
      });

      // Sample 0 is delayed and sample 1 has no baseline, so the run starts at 2.
      await tick(EPISODE_OPEN_SAMPLES + 1);
      expect(publish).not.toHaveBeenCalled();
      await tick(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(systemHealthRecords(logWarn, "over")).toHaveLength(2);
    });

    it("does not hold a recovery back over long gaps or a reading with no baseline", async () => {
      let level: KernelPressureLevel = 2;
      const readings: Array<SwapUsage | null> = [];
      const { monitor, tick } = makeMonitor({
        swap: () => (readings.length > 0 ? readings.shift()! : FULL_SWAP),
        kernelPressureLevel: () => level,
      });

      await tick(EPISODE_OPEN_SAMPLES);
      level = 1;
      readings.push(null);
      await tick(1);
      for (let i = 0; i < EPISODE_CLEAR_SAMPLES; i++) {
        await monitor.sample();
        now += SWAP_PRESSURE_STALE_MS + 1;
      }
      expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);
    });
  });

  it("does not flap off Darwin while swap hovers on the line (#18273)", async () => {
    const readings: SwapUsage[] = [
      ...Array<SwapUsage>(EPISODE_OPEN_SAMPLES).fill(swapAt(SWAP_USED_PERCENT_THRESHOLD + 1)),
      ...Array<SwapUsage>(EPISODE_CLEAR_SAMPLES).fill(swapAt(SWAP_USED_PERCENT_THRESHOLD - 1)),
      ...Array<SwapUsage>(EPISODE_OPEN_SAMPLES).fill(swapAt(SWAP_USED_PERCENT_THRESHOLD + 1)),
      ...Array<SwapUsage>(EPISODE_CLEAR_SAMPLES).fill(swapAt(SWAP_CLEAR_PERCENT + 1)),
      ...Array<SwapUsage>(EPISODE_CLEAR_SAMPLES).fill(swapAt(SWAP_CLEAR_PERCENT)),
    ];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(readings.length);
    expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded", "normal"]);
    expect(systemHealthRecords(logInfo, "recovered")).toHaveLength(1);
  });

  it("keeps the hold off Darwin through one sample at the hold line (#18273)", async () => {
    const readings: SwapUsage[] = [
      ...Array<SwapUsage>(EPISODE_OPEN_SAMPLES).fill(swapAt(SWAP_USED_PERCENT_THRESHOLD + 1)),
      swapAt(SWAP_CLEAR_PERCENT),
      swapAt(SWAP_CLEAR_PERCENT + 9),
      swapAt(SWAP_CLEAR_PERCENT + 9),
    ];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(readings.length);
    expect(publish.mock.calls.map(([p]) => p.status)).toEqual(["degraded"]);
  });

  it("needs the full threshold off Darwin to open, not the hold line", async () => {
    const readings: SwapUsage[] = [
      swapAt(SWAP_USED_PERCENT_THRESHOLD + 1),
      swapAt(SWAP_USED_PERCENT_THRESHOLD - 1),
      swapAt(SWAP_USED_PERCENT_THRESHOLD - 1),
    ];
    const { tick } = makeMonitor({ isDarwin: false, swap: sequence(readings, HEALTHY_SWAP) });

    await tick(readings.length);
    expect(publish).not.toHaveBeenCalled();
  });

  it("reads a machine with no swap as clear rather than failed", async () => {
    let swap: SwapUsage = FULL_SWAP;
    const { tick } = makeMonitor({ isDarwin: false, swap: () => swap });

    await tick(EPISODE_OPEN_SAMPLES);
    swap = { usedMb: 0, totalMb: 0 };
    await tick(EPISODE_CLEAR_SAMPLES);

    expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ status: "normal" }));
  });
});

describe("createDefaultSystemMemoryPressureMonitor", () => {
  const originalPlatform = process.platform;
  let clock: number;

  function setPlatform(platform: NodeJS.Platform) {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clock = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    vi.restoreAllMocks();
    recordWatchdogMemoryPressure(false);
    resetActiveMemoryPressureForTesting();
  });

  it("feeds the watchdog's pressure reading from each Darwin sample's kernel level", async () => {
    setPlatform("darwin");
    // Swap growth divides by the wall gap too, so it runs on the same clock.
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const kernelLevels = ["2\n", null, "1\n"];
    let kernelReads = 0;
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void
    ) => {
      if (file === "/usr/sbin/sysctl" && args.includes("kern.memorystatus_vm_pressure_level")) {
        const level = kernelLevels[kernelReads++];
        if (level == null) cb(Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }), "");
        else cb(null, level);
        return;
      }
      cb(
        null,
        file !== "/usr/sbin/sysctl"
          ? "  1024 launchd\n"
          : "total = 2048.00M  used = 64.00M  free = 1984.00M  (encrypted)"
      );
    }) as unknown as typeof execFile);
    const monitor = createDefaultSystemMemoryPressureMonitor(vi.fn());

    const readings: Array<boolean | null> = [];
    const active: Array<boolean | null> = [];
    for (let i = 0; i < kernelLevels.length; i++) {
      await monitor.sample();
      readings.push(readWatchdogMemoryPressure());
      active.push(readActiveMemoryPressure()?.active ?? null);
      clock += SAMPLE_INTERVAL_MS;
    }
    // A failed kernel read leaves the elevated reading standing.
    expect(readings).toEqual([true, true, false]);
    // A workspace host waiting to retry must not count it as clear (#18295).
    expect(active).toEqual([true, null, false]);
    expect(readActiveMemoryPressure()?.sampledAt).toBe(clock - SAMPLE_INTERVAL_MS);
  });

  it("probes Darwin with sysctl and an rss-first ucomm ps, and publishes what they show", async () => {
    setPlatform("darwin");
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void
    ) => {
      cb(
        null,
        file !== "/usr/sbin/sysctl"
          ? `  1024 launchd\n${36 * 1024 * 1024} fseventsd\n`
          : args.includes("vm.swapusage")
            ? "total = 2048.00M  used = 1966.08M  free = 81.92M  (encrypted)"
            : "4\n"
      );
    }) as unknown as typeof execFile);
    const publish = vi.fn();
    const monitor = createDefaultSystemMemoryPressureMonitor(publish);

    for (let i = 0; i < EPISODE_OPEN_SAMPLES; i++) {
      await monitor.sample();
      clock += SAMPLE_INTERVAL_MS;
    }

    const calls = vi.mocked(execFile).mock.calls.map(([file, args]) => [file, args]);
    expect(calls).toContainEqual(["/usr/sbin/sysctl", ["-n", "vm.swapusage"]]);
    expect(calls).toContainEqual(["/bin/ps", ["-axo", "rss=,ucomm="]]);
    expect(calls).toContainEqual([
      "/usr/sbin/sysctl",
      ["-n", "kern.memorystatus_vm_pressure_level"],
    ]);
    expect(readElectronSwapUsage).not.toHaveBeenCalled();
    // Swap 96% full but not growing is not a cause on Darwin (#18273).
    expect(publish).toHaveBeenCalledWith({
      status: "degraded",
      swapUsedPercent: null,
      swapKind: "swap",
      fseventsdRssMb: 36 * 1024,
      kernelPressureLevel: "critical",
      escalated: false,
      workloads: null,
    });
  });

  it("runs the Darwin probes under the C locale and reads a failed spawn as missing", async () => {
    setPlatform("darwin");
    vi.mocked(execFile).mockImplementation(((
      _file: string,
      _args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void
    ) => {
      cb(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }), "");
    }) as unknown as typeof execFile);
    const publish = vi.fn();
    const monitor = createDefaultSystemMemoryPressureMonitor(publish);

    await expect(monitor.sample()).resolves.toBeUndefined();

    const options = vi
      .mocked(execFile)
      .mock.calls.map((call) => (call as unknown[])[2] as { env?: NodeJS.ProcessEnv });
    expect(options).toHaveLength(3);
    for (const opts of options) expect(opts.env?.LC_ALL).toBe("C");
    expect(logWarn).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("spawns nothing on Windows and labels its swap figure as commit", async () => {
    setPlatform("win32");
    vi.mocked(readElectronSwapUsage).mockReturnValue({ usedMb: 950, totalMb: 1000 });
    const publish = vi.fn();
    const monitor = createDefaultSystemMemoryPressureMonitor(publish);

    for (let i = 0; i < EPISODE_OPEN_SAMPLES; i++) {
      await monitor.sample();
      clock += SAMPLE_INTERVAL_MS;
    }

    expect(execFile).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith({
      status: "degraded",
      swapUsedPercent: 95,
      swapKind: "commit",
      fseventsdRssMb: null,
      kernelPressureLevel: null,
      escalated: false,
      workloads: null,
    });
  });
});

describe("systemSwapPressure", () => {
  afterEach(() => recordSwapPressure(false));

  it("refuses a verdict the clock has stepped back past, and keeps refusing it", () => {
    recordSwapPressure(true, 10_000);
    expect(isSwapPressureConfirmed(9_999)).toBe(false);
    expect(isSwapPressureConfirmed(10_000)).toBe(false);
  });

  it("holds a confirmation only until it goes stale, and drops it when cleared", () => {
    recordSwapPressure(true, 1_000);
    expect(isSwapPressureConfirmed(1_000 + SWAP_PRESSURE_STALE_MS)).toBe(true);
    expect(isSwapPressureConfirmed(1_000 + SWAP_PRESSURE_STALE_MS + 1)).toBe(false);
    recordSwapPressure(false, 2_000);
    expect(isSwapPressureConfirmed(2_000)).toBe(false);
  });
});

describe("kernel critical pressure for launch admission (#13530)", () => {
  const originalPlatform = process.platform;
  let clock: number;

  beforeEach(() => {
    vi.clearAllMocks();
    resetKernelPressureForTesting();
    clock = 1_000_000;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
    vi.restoreAllMocks();
    resetKernelPressureForTesting();
  });

  it("hands every sample's kernel level to the monitor's caller, failed readings included", async () => {
    const levels: Array<KernelPressureLevel | null> = [];
    const readings: Array<KernelPressureLevel | null> = [4, null, 2];
    let sampleIndex = 0;
    let now = 0;
    const monitor = createSystemMemoryPressureMonitor({
      isDarwin: true,
      swapKind: "swap",
      readSwap: async () => HEALTHY_SWAP,
      readFseventsdRssMb: async () => 100,
      readKernelPressureLevel: async () => {
        const level = readings[sampleIndex++];
        return level === undefined ? 1 : level;
      },
      publish: vi.fn(),
      onKernelPressureLevel: (level) => levels.push(level),
      now: () => now,
      wallNow: () => now,
    });
    for (let i = 0; i < 3; i++) {
      await monitor.sample();
      now += SAMPLE_INTERVAL_MS;
    }
    expect(levels).toEqual([4, null, 2]);
  });

  it("feeds the default monitor's sysctl reading into the latch", async () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.mocked(execFile).mockImplementation(((
      file: string,
      args: string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string) => void
    ) => {
      cb(
        null,
        file !== "/usr/sbin/sysctl"
          ? "  1024 launchd\n"
          : args.includes("vm.swapusage")
            ? "total = 2048.00M  used = 64.00M  free = 1984.00M  (encrypted)"
            : "4\n"
      );
    }) as unknown as typeof execFile);

    await createDefaultSystemMemoryPressureMonitor(vi.fn()).sample();

    expect(isKernelPressureCritical()).toBe(true);
  });

  it("is false off Darwin without probing", async () => {
    const readLevel = vi.fn(async (): Promise<KernelPressureLevel | null> => 4);
    await expect(
      checkKernelPressureCritical({ readLevel, isDarwin: false, now: () => clock })
    ).resolves.toBe(false);
    expect(readLevel).not.toHaveBeenCalled();
  });

  it("probes live and answers a burst from one reading", async () => {
    const readLevel = vi.fn(async (): Promise<KernelPressureLevel | null> => 4);
    const probe = { readLevel, isDarwin: true, now: () => clock };

    const burst = await Promise.all([
      checkKernelPressureCritical(probe),
      checkKernelPressureCritical(probe),
    ]);
    clock += KERNEL_PRESSURE_PROBE_CACHE_MS - 1;
    const cached = await checkKernelPressureCritical(probe);

    expect([...burst, cached]).toEqual([true, true, true]);
    expect(readLevel).toHaveBeenCalledTimes(1);
  });

  it("reads again once the last reading is older than the cache, and clears with the latch", async () => {
    const levels: KernelPressureLevel[] = [4, 1, 1];
    const readLevel = vi.fn(async (): Promise<KernelPressureLevel | null> => levels.shift() ?? 1);
    const probe = { readLevel, isDarwin: true, now: () => clock };

    const verdicts: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      verdicts.push(await checkKernelPressureCritical(probe));
      clock += KERNEL_PRESSURE_PROBE_CACHE_MS;
    }

    expect(verdicts).toEqual([true, true, false]);
    expect(readLevel).toHaveBeenCalledTimes(3);
  });

  it("keeps the verdict it had when a probe fails, and never rejects", async () => {
    recordKernelPressureLevel(4, clock);
    clock += KERNEL_PRESSURE_PROBE_CACHE_MS;
    const readLevel = vi.fn(async (): Promise<KernelPressureLevel | null> => {
      throw new Error("spawn failed");
    });

    await expect(
      checkKernelPressureCritical({ readLevel, isDarwin: true, now: () => clock })
    ).resolves.toBe(true);
  });
});

describe("watchdogMemoryPressure", () => {
  afterEach(() => recordWatchdogMemoryPressure(false));

  it("holds a reading until it goes stale, then has none; an undecided sample neither replaces nor refreshes it", () => {
    recordWatchdogMemoryPressure(true, 1_000);
    recordWatchdogMemoryPressure(null, 50_000);
    expect(readWatchdogMemoryPressure(1_000 + WATCHDOG_PRESSURE_STALE_MS)).toBe(true);
    expect(readWatchdogMemoryPressure(1_000 + WATCHDOG_PRESSURE_STALE_MS + 1)).toBeNull();
    // Once dropped it stays dropped, whatever clock reads it next.
    expect(readWatchdogMemoryPressure(1_000)).toBeNull();
  });

  it("reports a clear sample as clear, and has no reading once the clock steps back past one", () => {
    recordWatchdogMemoryPressure(true, 20_000);
    recordWatchdogMemoryPressure(false, 21_000);
    expect(readWatchdogMemoryPressure(21_000)).toBe(false);

    recordWatchdogMemoryPressure(true, 30_000);
    expect(readWatchdogMemoryPressure(29_999)).toBeNull();
    expect(readWatchdogMemoryPressure(30_000)).toBeNull();
  });
});

describe("summarizeSystemMemoryWorkloads", () => {
  function snapshot(overrides: {
    electronAvailable?: boolean;
    terminalsAvailable?: boolean;
    stale?: boolean;
    byProject?: Array<{ projectId: string | null; memoryMb: number; terminalCount?: number }>;
  }): CompositeMemorySnapshot {
    return {
      timestamp: 0,
      electron: {
        available: overrides.electronAvailable ?? true,
        totalWorkingSetMb: 1500,
        memorySource: "footprint",
        processCount: 6,
        sampledAt: 0,
      },
      terminalWorkloads: {
        available: overrides.terminalsAvailable ?? true,
        stale: overrides.stale ?? false,
        ageMs: 0,
        sampledAt: 0,
        totalMemoryMb: 0,
        memorySource: "footprint",
        processCount: 0,
        terminalCount: 0,
        byProject: (overrides.byProject ?? []).map((p) => ({
          projectId: p.projectId,
          terminalCount: p.terminalCount ?? 1,
          processCount: 1,
          memoryMb: p.memoryMb,
          topProcesses: [],
        })),
      },
    };
  }
  const names: Record<string, string> = { a: "Alpha", b: "Beta", c: "Gamma", d: "Delta" };
  const resolve = (id: string) => names[id] ?? null;

  it("keeps the heaviest projects, heaviest first, with their names", () => {
    const result = summarizeSystemMemoryWorkloads(
      snapshot({
        byProject: [
          { projectId: "a", memoryMb: 100 },
          { projectId: "b", memoryMb: 9000, terminalCount: 5 },
          { projectId: null, memoryMb: 400 },
          { projectId: "c", memoryMb: 0 },
          { projectId: "d", memoryMb: 2500 },
          { projectId: "gone", memoryMb: 50 },
        ],
      }),
      resolve
    );
    expect(result).toEqual({
      appMemoryMb: 1500,
      projects: [
        { projectId: "b", projectName: "Beta", terminalCount: 5, memoryMb: 9000 },
        { projectId: "d", projectName: "Delta", terminalCount: 1, memoryMb: 2500 },
        { projectId: null, projectName: null, terminalCount: 1, memoryMb: 400 },
      ],
      agentsRunning: null,
      memoryTotalMb: null,
    });
  });

  it("leaves out a slice that failed or went stale rather than reporting zero", () => {
    const projects = [{ projectId: "a", memoryMb: 100 }];
    expect(
      summarizeSystemMemoryWorkloads(
        snapshot({ terminalsAvailable: false, byProject: projects }),
        resolve
      )
    ).toEqual({ appMemoryMb: 1500, projects: [], agentsRunning: null, memoryTotalMb: null });
    expect(
      summarizeSystemMemoryWorkloads(snapshot({ stale: true, byProject: projects }), resolve)
    ).toEqual({ appMemoryMb: 1500, projects: [], agentsRunning: null, memoryTotalMb: null });
    expect(
      summarizeSystemMemoryWorkloads(
        snapshot({ electronAvailable: false, terminalsAvailable: false }),
        resolve
      )
    ).toBeNull();
  });

  it("carries the host's agent count and memory, even when every other slice failed", () => {
    expect(
      summarizeSystemMemoryWorkloads(
        snapshot({ electronAvailable: false, terminalsAvailable: false }),
        resolve,
        { agentsRunning: 9, memoryTotalMb: 36864 }
      )
    ).toEqual({ appMemoryMb: null, projects: [], agentsRunning: 9, memoryTotalMb: 36864 });
  });
});

describe("countLiveAgentTerminals", () => {
  it("counts agents still there, idle ones included, and nothing else", () => {
    expect(
      countLiveAgentTerminals({
        degraded: false,
        terminals: [
          { launchAgentId: "claude", agentState: "working" },
          { launchAgentId: "codex", agentState: "idle" },
          { launchAgentId: "claude", agentState: "exited" },
          { launchAgentId: "claude", isExited: true },
          { launchAgentId: "claude", hasPty: false },
          { launchAgentId: "claude", isAssistantTerminal: true },
          // Started by hand in a plain terminal, and a launched agent that has since quit to its shell.
          { detectedAgentId: "codex", agentState: "working" },
          { launchAgentId: "claude", everDetectedAgent: true },
          {},
        ],
      })
    ).toBe(3);
  });

  it("gives no count rather than a low one when a shard didn't answer", () => {
    expect(
      countLiveAgentTerminals({ degraded: true, terminals: [{ launchAgentId: "claude" }] })
    ).toBeNull();
    expect(countLiveAgentTerminals(null)).toBeNull();
  });
});
