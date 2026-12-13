import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ElapsedStamp } from "../../link/elapsed.js";
import { LOCAL_SAMPLE_BUDGET_MS, LOCAL_SAMPLE_GAP_MS, sampleLocalOnce } from "../localSample.js";
import type { HostSampleSources } from "../sampler.js";

const clock = (): ElapsedStamp => ({ wall: Date.now(), mono: Date.now() });

function sources(overrides: Partial<HostSampleSources> = {}): HostSampleSources {
  let tick = 0;
  return {
    platform: "darwin",
    // Busy three parts in four between readings, though not since boot: only
    // the change between two readings says 75.
    cpus: () => {
      tick += 1;
      return [{ user: 300 * tick - 200, nice: 0, sys: 0, idle: 100 * tick + 800, irq: 0 }];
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
    expect(sample?.summary.cpuPercent).toBe(75);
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
    expect((await read)?.summary).toMatchObject({ cpuPercent: 75, memoryPressure: null });
  });

  it("starts no read once it has answered, however long one before it stalled", async () => {
    const startedAt: number[] = [];
    let answeredAt = Number.POSITIVE_INFINITY;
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
    ).then((sample) => {
      answeredAt = Date.now();
      return sample;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await read;

    expect(answeredAt).toBeLessThanOrEqual(10_000 + LOCAL_SAMPLE_BUDGET_MS);
    expect(startedAt.length).toBeGreaterThan(0);
    expect(Math.max(...startedAt)).toBeLessThanOrEqual(answeredAt);
  });

  it("answers null when this machine can't be read, on either reading", async () => {
    const failing = (failOn: number) => {
      let calls = 0;
      const base = sources();
      return () => {
        calls += 1;
        if (calls === failOn) throw new Error("no cores");
        return base.cpus();
      };
    };
    for (const failOn of [1, 2]) {
      const read = sampleLocalOnce(sources({ cpus: failing(failOn) }), { clock });
      await vi.advanceTimersByTimeAsync(LOCAL_SAMPLE_GAP_MS);
      await expect(read).resolves.toBeNull();
    }
  });
});
