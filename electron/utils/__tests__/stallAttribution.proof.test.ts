import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcEnvelope } from "../../../shared/types/ipc/errors.js";

// Induces real main-thread stalls of known cause and checks that the lag
// monitor's record names each one (#18371). Real timers throughout: a fake
// clock cannot show that synchronous work held a timer back.

vi.mock("electron", () => ({
  app: { getPath: () => "/fake/userData", isPackaged: false, on: () => undefined },
}));

vi.mock("electron-store", async () => {
  const { default: Conf } = await import("conf");
  class Store extends Conf {
    constructor(options: Record<string, unknown> = {}) {
      const { name, ...rest } = options;
      super({ ...rest, configName: (name as string | undefined) ?? "config" });
    }
  }
  return { default: Store };
});

interface LagMark {
  mark: string;
  meta: {
    lagMs: number;
    intervalMs: number;
    causes?: Array<{ source: string; ms: number }>;
    attributedMs?: number;
    unattributedMs?: number;
  };
}

const INTERVAL_MS = 20;
const THRESHOLD_MS = 40;

let dir: string;
let metricsFile: string;
const saved: Record<string, string | undefined> = {};
const stops: Array<() => void> = [];

function busyFor(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Holds the event loop the way a slow synchronous handler does.
  }
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function lagMarks(): LagMark[] {
  if (!fs.existsSync(metricsFile)) return [];
  return fs
    .readFileSync(metricsFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LagMark)
    .filter((record) => record.mark === "event_loop_lag");
}

async function startMonitor(intervalMs = INTERVAL_MS, thresholdMs = THRESHOLD_MS) {
  const perf = await import("../performance.js");
  const attribution = await import("../stallAttribution.js");
  stops.push(attribution.startStallAttribution({ floorMs: 5 }));
  stops.push(
    perf.startEventLoopLagMonitor(
      intervalMs,
      thresholdMs,
      undefined,
      attribution.stallAttributionSource
    )
  );
  await settle(4 * INTERVAL_MS);
  return attribution;
}

/**
 * Run `stall`, then wait (bounded, for a loaded runner) for the monitor to
 * confirm a stall record naming `source`. Setup stalls confirm before the
 * cursor is taken, so they can't be mistaken for the induced one.
 */
async function stallNaming(stall: () => unknown, source: string): Promise<LagMark | undefined> {
  await settle(5 * INTERVAL_MS);
  const before = lagMarks().length;
  await stall();
  const giveUpAt = Date.now() + 5_000;
  while (Date.now() < giveUpAt) {
    await settle(INTERVAL_MS);
    const named = lagMarks()
      .slice(before)
      .find((record) => record.meta.causes?.some((cause) => cause.source === source));
    if (named) return named;
  }
  return undefined;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "daintree-stall-proof-"));
  metricsFile = path.join(dir, "metrics.jsonl");
  for (const key of ["DAINTREE_PERF_CAPTURE", "DAINTREE_PERF_METRICS_FILE", "DAINTREE_USER_DATA"]) {
    saved[key] = process.env[key];
  }
  process.env.DAINTREE_PERF_CAPTURE = "1";
  process.env.DAINTREE_PERF_METRICS_FILE = metricsFile;
  process.env.DAINTREE_USER_DATA = dir;
  vi.resetModules();
});

afterEach(() => {
  for (const stop of stops.splice(0).reverse()) stop();
  vi.useRealTimers();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
});

describe("stall attribution proof", () => {
  it("names the IPC channel whose handler busy-looped", async () => {
    await startMonitor();
    const { IpcDispatcherImpl } = await import("../../ipc/dispatcher.js");
    const dispatcher = new IpcDispatcherImpl();
    dispatcher.setInvokeEnveloper(
      async (_channel, _args, call) => ({ ok: true, data: await call() }) as IpcEnvelope
    );

    const stall = await stallNaming(
      () =>
        dispatcher.dispatchLocalInvoke(
          "test:busy-handler",
          { sender: undefined } as unknown as Electron.IpcMainInvokeEvent,
          [],
          () => busyFor(150)
        ),
      "ipc:test:busy-handler"
    );

    expect(stall?.meta.lagMs).toBeGreaterThanOrEqual(100);
    expect(stall?.meta.causes?.[0]?.source).toBe("ipc:test:busy-handler");
    expect(stall?.meta.attributedMs).toBeGreaterThanOrEqual(100);
  });

  it("names a large synchronous config.json write", async () => {
    const { store, _resetStoreInstance } = await import("../../store.js");
    stops.push(() => _resetStoreInstance());
    store.get("windowState");
    await startMonitor();
    // Large enough that the write outlasts an interval plus the threshold.
    const payload = Array.from({ length: 600_000 }, (_, i) => `entry-${i}-${"x".repeat(40)}`);

    const stall = await stallNaming(
      () =>
        (store as unknown as { set: (key: string, value: unknown) => void }).set(
          "stallProbe",
          payload
        ),
      "config-store:set"
    );

    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toContain("entry-599999-");
    expect(stall?.meta.causes?.[0]?.source).toBe("config-store:set");
  });

  it("names a forced full GC by its kind", async () => {
    // A GC pause depends on the machine, so this one watches for shorter stalls.
    await startMonitor(5, 8);
    const { resolveExposedGc } = await import("../../services/pty/analysis/idleHeapCompactor.js");
    const gc = resolveExposedGc();
    expect(gc).not.toBeNull();
    // A large live graph makes marking, and so the pause, long enough to stall.
    const graph = Array.from({ length: 3_000_000 }, (_, i) => ({ i, next: null as unknown }));
    await settle(5 * INTERVAL_MS);

    const stall = await stallNaming(() => gc!(), "gc:major-forced");

    expect(graph.length).toBeGreaterThan(0);
    expect(stall, JSON.stringify(lagMarks())).toBeDefined();
  });

  it("names main's idle heap compaction", async () => {
    const attribution = await import("../stallAttribution.js");
    stops.push(attribution.startStallAttribution({ floorMs: 0 }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const { startMainIdleHeapCompaction } = await import("../../services/mainHeapCompaction.js");
    const from = performance.now();
    stops.push(startMainIdleHeapCompaction());

    vi.advanceTimersByTime(30_000);

    const sources = attribution
      .describeStall(from, performance.now() + 1)
      .causes.map((cause) => cause.source);
    expect(sources).toContain("gc:idle-compaction");
  });
});
