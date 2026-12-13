import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElapsedStamp } from "../../link/elapsed.js";
import { LOCAL_SAMPLE_BUDGET_MS, LOCAL_SAMPLE_GAP_MS, sampleLocalOnce } from "../localSample.js";
import type { HostSampleSources } from "../sampler.js";

const clock = (): ElapsedStamp => ({ wall: Date.now(), mono: Date.now() });

function sources(overrides: Partial<HostSampleSources> = {}): HostSampleSources {
  let tick = 0;
  return {
    platform: "darwin",
    // Each reading adds as much busy time as idle time: half the core.
    cpus: () => {
      tick += 1;
      return [{ user: tick * 100, nice: 0, sys: 0, idle: tick * 100, irq: 0 }];
    },
    totalmem: () => 8 * 1024 ** 3,
    systemMemorySnapshot: () => null,
    loadavg: () => [0, 0, 0],
    readText: async () => null,
    run: async () => null,
    listDir: async () => [],
    thermalState: () => null,
    agents: async () => null,
    projects: async () => ({ projectCount: null, worktreeCount: null }),
    driver: () => null,
    agentClis: async () => [],
    now: () => Date.now(),
    ...overrides,
  };
}

describe("sampleLocalOnce (#18475)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("measures CPU across two readings a gap apart, aged from when the second began", async () => {
    const readAt: number[] = [];
    const base = sources();
    const read = sampleLocalOnce(
      sources({
        cpus: () => {
          readAt.push(Date.now());
          return base.cpus();
        },
      }),
      { clock }
    );
    await vi.advanceTimersByTimeAsync(LOCAL_SAMPLE_GAP_MS);
    const sample = await read;

    expect(readAt).toEqual([10_000, 10_000 + LOCAL_SAMPLE_GAP_MS]);
    expect(sample?.summary.cpuPercent).toBe(50);
    expect(sample?.receipt).toMatchObject({
      receivedAt: 10_000 + LOCAL_SAMPLE_GAP_MS,
      at: { wall: 10_000 + LOCAL_SAMPLE_GAP_MS },
      hostAgeMs: 0,
      maxAgeMs: 0,
      timed: true,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers within its budget with what came, leaving a read that didn't as unknown", async () => {
    let settled = false;
    const read = sampleLocalOnce(
      // Memory never answers; CPU is read in hand.
      sources({ run: () => new Promise<string | null>(() => {}) }),
      { clock }
    ).then((sample) => {
      settled = true;
      return sample;
    });
    await vi.advanceTimersByTimeAsync(LOCAL_SAMPLE_BUDGET_MS);
    expect(settled).toBe(true);
    expect((await read)?.summary).toMatchObject({ cpuPercent: 50, memoryPressure: null });
  });

  it("starts no read once its budget has passed, however long one before it stalled", async () => {
    const startedAt: number[] = [];
    const slow = <T>(answer: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(answer), 2_500));
    const read = sampleLocalOnce(
      sources({
        platform: "linux",
        readText: (path) => {
          startedAt.push(Date.now());
          return slow(path.endsWith("cgroup") ? "0::/\n" : null);
        },
        listDir: () => {
          startedAt.push(Date.now());
          return slow([]);
        },
        run: () => {
          startedAt.push(Date.now());
          return slow(null);
        },
      }),
      { clock }
    );
    await vi.advanceTimersByTimeAsync(30_000);
    await read;

    expect(startedAt.length).toBeGreaterThan(0);
    expect(Math.max(...startedAt)).toBeLessThan(10_000 + LOCAL_SAMPLE_BUDGET_MS);
  });

  it("answers null when this machine can't be read at all", async () => {
    const cpus = () => {
      throw new Error("no cores");
    };
    await expect(sampleLocalOnce(sources({ cpus }), { clock })).resolves.toBeNull();
  });
});
