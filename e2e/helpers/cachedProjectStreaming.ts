import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import {
  parseSamplerOutput,
  type ProcessSample,
  type SamplerSnapshot,
} from "../../electron/services/idleHarnessMeasurement";
import type { VmmapSummary } from "./emptyProjectViewMemory";
import { pct } from "./switchRotation";

// Measurement arithmetic for the cached-project streaming benchmark
// (e2e/perf/cached-project-streaming-perf.spec.ts) and its A-vs-A / before-after
// compare (scripts/perf/cached-project-streaming-compare.ts). Everything here is
// pure or a thin subprocess wrapper, so each number the harness reports can be
// checked in a unit test.

export interface RateTier {
  name: string;
  framesPerSec: number;
  linesPerFrame: number;
}

/**
 * `fleet` is a working agent's TUI as Daintree sees it at fleet scale: a
 * transcript row and a status redraw 20 times a second. `saturation` is ten
 * rows a frame at 100 frames a second, enough to fill a cached view's hidden
 * delivery budget. `<fps>x<lines>` names a custom tier.
 */
export const RATE_TIERS: Record<string, RateTier> = {
  fleet: { name: "fleet", framesPerSec: 20, linesPerFrame: 1 },
  saturation: { name: "saturation", framesPerSec: 100, linesPerFrame: 10 },
};

export function parseRateTiers(spec: string): RateTier[] {
  const tokens = spec
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) throw new Error("no rate tier named");
  if (new Set(tokens).size !== tokens.length) throw new Error(`rate tier named twice: ${spec}`);
  return tokens.map((token) => {
    const named = Object.hasOwn(RATE_TIERS, token) ? RATE_TIERS[token] : undefined;
    if (named) return named;
    const custom = /^(\d+)x(\d+)$/.exec(token);
    if (!custom)
      throw new Error(`unknown rate tier "${token}" (fleet, saturation or <fps>x<lines>)`);
    const framesPerSec = Number(custom[1]);
    const linesPerFrame = Number(custom[2]);
    if (framesPerSec < 1 || framesPerSec > 1000 || linesPerFrame < 1 || linesPerFrame > 500) {
      throw new Error(`rate tier "${token}" is out of range`);
    }
    return { name: token, framesPerSec, linesPerFrame };
  });
}

export function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}, got ${raw}`);
  }
  return value;
}

/**
 * One `monitorEventLoopDelay` percentile as delay beyond the sampling period:
 * every sample records the whole gap between timer callbacks, so an idle loop
 * reads as the period itself (the convention of electron/utils/eventLoopDelay.ts).
 */
export function excessDelayMs(ns: number, resolutionMs: number): number | null {
  const ms = ns / 1_000_000 - resolutionMs;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/** GPU-process IOSurface resident size from `vmmap -summary`, null when vmmap shows none. */
export function ioSurfaceResidentKb(summary: VmmapSummary): number | null {
  const rows = summary.regions.filter((row) => row.region.startsWith("IOSurface"));
  const resident = rows
    .map((row) => row.columns.resident)
    .filter((kb): kb is number => typeof kb === "number" && Number.isFinite(kb));
  return resident.length === 0 ? null : resident.reduce((sum, kb) => sum + kb, 0);
}

export interface ProcessWindowReading {
  pid: number;
  /** Own CPU inside the window as a percent of one core. */
  cpuPercentOfCore: number;
  idleWakeupsPerSec: number;
  interruptWakeupsPerSec: number;
}

/**
 * Per-process CPU and wakeups between two sampler snapshots. A pid whose start
 * time changed is a different process that reused the number, so it has no
 * reading rather than a negative or inflated one.
 */
export function processWindow(
  before: SamplerSnapshot,
  after: SamplerSnapshot,
  pid: number
): ProcessWindowReading | null {
  const a: ProcessSample | undefined = before.processes.get(pid);
  const b: ProcessSample | undefined = after.processes.get(pid);
  if (!a || !b || a.startUs !== b.startUs) return null;
  const elapsedUs = after.atUs - before.atUs;
  if (!(elapsedUs > 0)) return null;
  const seconds = elapsedUs / 1e6;
  return {
    pid,
    cpuPercentOfCore: (100 * (b.selfNs - a.selfNs)) / (elapsedUs * 1000),
    idleWakeupsPerSec: (b.idleWakeups - a.idleWakeups) / seconds,
    interruptWakeupsPerSec: (b.interruptWakeups - a.interruptWakeups) / seconds,
  };
}

/** Ordinary least-squares slope of y against t; null with fewer than two distinct t. */
export function olsSlope(points: ReadonlyArray<{ t: number; y: number }>): number | null {
  const valid = points.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.y));
  if (valid.length < 2) return null;
  const meanT = valid.reduce((s, p) => s + p.t, 0) / valid.length;
  const meanY = valid.reduce((s, p) => s + p.y, 0) / valid.length;
  let num = 0;
  let den = 0;
  for (const p of valid) {
    num += (p.t - meanT) * (p.y - meanY);
    den += (p.t - meanT) ** 2;
  }
  return den === 0 ? null : num / den;
}

export interface LatencySummary {
  n: number;
  p50: number | null;
  p95: number | null;
}

export function latencySummary(values: readonly number[]): LatencySummary {
  const finite = values.filter((v) => Number.isFinite(v));
  const nn = (v: number) => (Number.isFinite(v) ? v : null);
  return { n: finite.length, p50: nn(pct(finite, 50)), p95: nn(pct(finite, 95)) };
}

/**
 * Builds the process sampler once per run (macOS: needs the Xcode command line
 * tools, as `npm run idle-harness` does).
 */
export function compileSampler(outDir: string): string {
  const source = path.join(process.cwd(), "scripts", "idle-harness-sampler.c");
  const output = path.join(outDir, "idle-harness-sampler");
  const result = spawnSync("xcrun", ["clang", "-O2", "-o", output, source], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(
      `could not compile ${source}: ${result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`}`
    );
  }
  return output;
}

export function sampleProcesses(samplerPath: string): SamplerSnapshot {
  return parseSamplerOutput(
    execFileSync(samplerPath, [], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  );
}

// ── Result shape and headline metrics ────────────────────

export type ProcessRole = string;

export interface WindowProcess {
  role: ProcessRole;
  pid: number;
  footprintKb: number | null;
  cpuPercentOfCore: number | null;
  idleWakeupsPerSec: number | null;
  interruptWakeupsPerSec: number | null;
}

export interface WindowRenderer {
  slot: number;
  role: "visible" | "cached";
  ingressBytes: number;
  parseCallbacks: number;
  renders: number;
  taskDurationMs: number | null;
}

export interface WindowResult {
  index: number;
  /** The process sampler's own interval: the denominator of CPU and wakeups. */
  elapsedMs: number;
  /**
   * The span between each counter family's two reads, the denominator of its
   * rates. Absent in a result that predates it, where elapsedMs stands in.
   */
  spans?: { countersMs: number; cdpMs: number; mainMs: number };
  processes: WindowProcess[];
  gpu: { footprintKb: number | null; ioSurfaceResidentKb: number | null };
  renderers: WindowRenderer[];
  main: {
    lagP50Ms: number | null;
    lagP99Ms: number | null;
    lagMaxMs: number | null;
    relayBytes: number;
    relayBytesBySlot?: Record<string, number>;
  };
}

export interface SwitchKindSummary {
  reveal: LatencySummary;
  /** Excludes samples whose pane needed a focus rescue; those are counted instead. */
  nonce: LatencySummary;
  focusRescued?: number;
  revealByTarget?: Record<string, LatencySummary>;
}

export interface SwitchSummary {
  warm: SwitchKindSummary;
  cold: SwitchKindSummary;
}

export interface CachedStreamingResult {
  schema: 1;
  label: string;
  gitHead: string | null;
  config: {
    rate: RateTier;
    cachedProjects: number;
    agentsPerProject: number;
    windowMs: number;
    [knob: string]: unknown;
  };
  windows: WindowResult[];
  switches: SwitchSummary | null;
  soak: { slopeMbPerHourBySlot: Record<string, number | null> } | null;
}

/** A nearest-rank p95 from fewer samples than this is the maximum under another name. */
export const MIN_P95_SAMPLES = 20;

/**
 * The metrics a before/after or A-vs-A comparison is read on, one value per
 * measurement window (per run for switch percentiles and soak slopes). Each
 * rate is divided by the span its own counters covered. Cached renderers and
 * workspace hosts are summed, since the question is what all of them cost
 * together, and also reported per process and per view, so one view getting
 * cheaper cannot hide another getting dearer.
 */
export function headlineMetrics(result: CachedStreamingResult): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  const push = (key: string, value: number | null | undefined) => {
    if (value === null || value === undefined || !Number.isFinite(value)) return;
    (out[key] ??= []).push(value);
  };
  for (const w of result.windows) {
    const counterSeconds = (w.spans?.countersMs ?? w.elapsedMs) / 1000;
    const cdpSeconds = (w.spans?.cdpMs ?? w.elapsedMs) / 1000;
    const mainSeconds = (w.spans?.mainMs ?? w.elapsedMs) / 1000;
    const byRole = new Map<string, WindowProcess[]>();
    const add = (key: string, p: WindowProcess) => byRole.set(key, [...(byRole.get(key) ?? []), p]);
    for (const p of w.processes) {
      add(p.role, p);
      if (p.role.startsWith("renderer:cached")) add("renderer:cached", p);
      else if (p.role.startsWith("workspace-host")) add("workspace-host", p);
    }
    for (const [role, list] of byRole) {
      const sum = (pick: (p: WindowProcess) => number | null) => {
        const values = list.map(pick);
        return values.every((v) => v !== null)
          ? (values as number[]).reduce((s, v) => s + v, 0)
          : null;
      };
      const footprint = sum((p) => p.footprintKb);
      push(`footprintMb.${role}`, footprint === null ? null : footprint / 1024);
      push(
        `cpuPercent.${role}`,
        sum((p) => p.cpuPercentOfCore)
      );
      push(
        `idleWakeupsPerSec.${role}`,
        sum((p) => p.idleWakeupsPerSec)
      );
      push(
        `interruptWakeupsPerSec.${role}`,
        sum((p) => p.interruptWakeupsPerSec)
      );
    }
    push(
      "gpu.ioSurfaceResidentMb",
      w.gpu.ioSurfaceResidentKb === null ? null : w.gpu.ioSurfaceResidentKb / 1024
    );
    const cached = w.renderers.filter((r) => r.role === "cached");
    if (cached.length > 0 && counterSeconds > 0) {
      const sum = (pick: (r: WindowRenderer) => number) => cached.reduce((s, r) => s + pick(r), 0);
      push("cached.ingressKBps", sum((r) => r.ingressBytes) / 1024 / counterSeconds);
      push("cached.parsePerSec", sum((r) => r.parseCallbacks) / counterSeconds);
      push("cached.rendersPerSec", sum((r) => r.renders) / counterSeconds);
    }
    if (cached.length > 0 && cdpSeconds > 0 && cached.every((r) => r.taskDurationMs !== null)) {
      push("cached.taskMsPerSec", cached.reduce((s, r) => s + r.taskDurationMs!, 0) / cdpSeconds);
    }
    for (const r of w.renderers) {
      const view = `${r.role}-${r.slot}`;
      if (counterSeconds > 0) {
        push(`view.ingressKBps.${view}`, r.ingressBytes / 1024 / counterSeconds);
        push(`view.parsePerSec.${view}`, r.parseCallbacks / counterSeconds);
        push(`view.rendersPerSec.${view}`, r.renders / counterSeconds);
      }
      if (cdpSeconds > 0 && r.taskDurationMs !== null) {
        push(`view.taskMsPerSec.${view}`, r.taskDurationMs / cdpSeconds);
      }
    }
    if (mainSeconds > 0) {
      push("main.relayKBps", w.main.relayBytes / 1024 / mainSeconds);
      for (const [slot, bytes] of Object.entries(w.main.relayBytesBySlot ?? {})) {
        push(`main.relayKBps.slot-${slot}`, bytes / 1024 / mainSeconds);
      }
    }
    push("main.lagP50Ms", w.main.lagP50Ms);
    push("main.lagP99Ms", w.main.lagP99Ms);
    push("main.lagMaxMs", w.main.lagMaxMs);
  }
  if (result.switches) {
    const { warm, cold } = result.switches;
    const p95 = (summary: LatencySummary) => (summary.n >= MIN_P95_SAMPLES ? summary.p95 : null);
    push("switch.warmRevealP50Ms", warm.reveal.p50);
    push("switch.warmRevealP95Ms", p95(warm.reveal));
    push("switch.warmNonceP50Ms", warm.nonce.p50);
    push("switch.warmNonceP95Ms", p95(warm.nonce));
    for (const [slot, summary] of Object.entries(warm.revealByTarget ?? {})) {
      push(`switch.warmRevealP50Ms.slot-${slot}`, summary.p50);
    }
    push("switch.coldRevealMs", cold.reveal.p50);
    push("switch.coldNonceMs", cold.nonce.p50);
  }
  for (const [slot, slope] of Object.entries(result.soak?.slopeMbPerHourBySlot ?? {})) {
    push(`soak.rendererMbPerHour.${slot}`, slope);
  }
  return out;
}

export type Resolution = "resolves-2x" | "too-noisy-for-2x" | "not-a-ratio" | "insufficient";

export interface SpreadSummary {
  n: number;
  median: number | null;
  min: number | null;
  max: number | null;
  /** Interquartile range, from four values up. */
  iqr: number | null;
  /** max / min for a strictly positive series. */
  maxOverMin: number | null;
  resolution: Resolution;
}

/**
 * The spread of one metric across same-build windows or runs. A positive
 * series resolves a 2x change only when its observed range would not overlap
 * a doubled one: `max < 2 × min`. A series that touches zero or goes negative
 * has no ratio to resolve, and fewer than two values say nothing about noise.
 */
export function spread(values: readonly number[]): SpreadSummary {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return {
      n,
      median: null,
      min: null,
      max: null,
      iqr: null,
      maxOverMin: null,
      resolution: "insufficient",
    };
  }
  const min = sorted[0]!;
  const max = sorted[n - 1]!;
  const quantile = (q: number) => {
    const pos = (n - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  };
  const positive = min > 0;
  const resolution: Resolution =
    n < 2
      ? "insufficient"
      : !positive
        ? "not-a-ratio"
        : max < 2 * min
          ? "resolves-2x"
          : "too-noisy-for-2x";
  return {
    n,
    median: quantile(0.5),
    min,
    max,
    iqr: n >= 4 ? quantile(0.75) - quantile(0.25) : null,
    maxOverMin: positive ? max / min : null,
    resolution,
  };
}
