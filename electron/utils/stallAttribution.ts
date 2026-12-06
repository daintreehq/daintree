import { performance, PerformanceObserver } from "node:perf_hooks";

/**
 * Names what ran during a main-process stall (#18371). The lag monitor only
 * learns of a stall after it, when its timer fires late, so the work that
 * blocked it has to leave a trace first: instrumented task boundaries (IPC
 * listeners, host message ingress, config writes, SQLite statements, GC) record
 * a span here when they ran long. The monitor then asks which spans overlapped
 * the window between its missed deadline and the late tick.
 *
 * Steady-state cost is two clock reads per instrumented call; spans under the
 * floor are dropped without allocating, and nothing is logged per call. Spans
 * carry fixed source labels and registered IPC channel names only, never keys,
 * payloads, paths or terminal data.
 */

export interface StallCause {
  source: string;
  ms: number;
}

export interface StallAttribution {
  causes: StallCause[];
  attributedMs: number;
  unattributedMs: number;
}

const DEFAULT_FLOOR_MS = 20;
const RING_SIZE = 256;
const MAX_CAUSES = 3;

const kinds: string[] = new Array<string>(RING_SIZE).fill("");
const names: string[] = new Array<string>(RING_SIZE).fill("");
const starts = new Float64Array(RING_SIZE);
const ends = new Float64Array(RING_SIZE);
let nextSlot = 0;
let filled = 0;
let active = false;
let floorMs = DEFAULT_FLOOR_MS;
let gcObserver: PerformanceObserver | null = null;
let session = 0;
// A span or GC entry that began before this session belongs to an earlier one.
let sessionStartedAt = 0;

// `perf_hooks.constants` values, inlined: many tests mock node:perf_hooks
// without them, and every module importing this one would fail to load.
const GC_KIND_NAMES = new Map<number, string>([
  [4, "major"],
  [1, "minor"],
  [8, "incremental"],
  [16, "weakcb"],
]);
const GC_FLAGS_FORCED = 4;

function record(kind: string, name: string, startedAt: number, endedAt: number): void {
  kinds[nextSlot] = kind;
  names[nextSlot] = name;
  starts[nextSlot] = startedAt;
  ends[nextSlot] = endedAt;
  nextSlot = (nextSlot + 1) % RING_SIZE;
  if (filled < RING_SIZE) filled++;
}

/** Start of a timed section, or -1 when attribution is off. Pair with {@link spanEnd}. */
export function spanStart(): number {
  return active ? performance.now() : -1;
}

/** Close a section opened by {@link spanStart}; kept only when it ran past the floor. */
export function spanEnd(startedAt: number, kind: string, name: string): void {
  if (startedAt < sessionStartedAt || !active) return;
  const endedAt = performance.now();
  if (endedAt - startedAt < floorMs) return;
  record(kind, name, startedAt, endedAt);
}

/**
 * Time each synchronous call of `fn`. An async function is timed until it
 * returns its promise, which is the part that holds the event loop. Returns
 * `fn` itself when attribution is off, so a per-call wrap costs nothing then.
 */
export function attributeCall<A extends unknown[], R>(
  kind: string,
  name: string,
  fn: (...args: A) => R
): (...args: A) => R {
  if (!active) return fn;
  return (...args: A): R => {
    const startedAt = performance.now();
    try {
      return fn(...args);
    } finally {
      spanEnd(startedAt, kind, name);
    }
  };
}

// Protocol message types are short kebab-case literals. Anything else, such as
// a malformed message carrying text in `type`, is reported as unknown.
const PROTOCOL_LABEL = /^[a-z][a-z0-9]*(?:[-:][a-z0-9]+)*$/;
const MAX_LABEL_LENGTH = 48;

/** A utility-process message's protocol type, the only part of it a span may carry. */
export function hostMessageLabel(message: unknown): string {
  const type = (message as { type?: unknown } | null)?.type;
  return typeof type === "string" && type.length <= MAX_LABEL_LENGTH && PROTOCOL_LABEL.test(type)
    ? type
    : "unknown";
}

function gcName(detail: unknown): string {
  const { kind, flags } = (detail ?? {}) as { kind?: number; flags?: number };
  const base = (kind !== undefined && GC_KIND_NAMES.get(kind)) || "unknown";
  return typeof flags === "number" && (flags & GC_FLAGS_FORCED) !== 0 ? `${base}-forced` : base;
}

function unionMs(intervals: Array<[number, number]>): number {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let coveredTo = -Infinity;
  for (const [from, to] of sorted) {
    if (to <= coveredTo) continue;
    total += to - Math.max(from, coveredTo);
    coveredTo = to;
  }
  return total;
}

/**
 * Spans that overlapped `[windowStart, windowEnd]`, credited only for the part
 * inside it. Time is a union, per source and overall, so a nested span and its
 * caller, or a re-entrant call of the same source, never count twice. A stall
 * with no overlapping span reports no causes and all of its time as
 * unattributed.
 */
export function describeStall(windowStart: number, windowEnd: number): StallAttribution {
  const windowMs = Math.max(0, windowEnd - windowStart);
  const bySource = new Map<string, Array<[number, number]>>();
  const intervals: Array<[number, number]> = [];
  // Oldest first: a nested span ends, and is recorded, before its caller, so
  // on equal overlap the more specific source stays ahead after the stable sort.
  for (let i = 0; i < filled; i++) {
    const slot = (nextSlot - filled + i + RING_SIZE) % RING_SIZE;
    const from = Math.max(starts[slot]!, windowStart);
    const to = Math.min(ends[slot]!, windowEnd);
    if (to <= from) continue;
    const source = `${kinds[slot]}:${names[slot]}`;
    const own = bySource.get(source);
    if (own) own.push([from, to]);
    else bySource.set(source, [[from, to]]);
    intervals.push([from, to]);
  }
  const causes = [...bySource]
    .map(([source, own]) => ({ source, ms: unionMs(own) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, MAX_CAUSES)
    .map(({ source, ms }) => ({ source, ms: Math.round(ms) }));
  const attributedMs = Math.round(Math.min(unionMs(intervals), windowMs));
  return {
    causes,
    attributedMs,
    unattributedMs: Math.max(0, Math.round(windowMs) - attributedMs),
  };
}

export interface StallAttributionOptions {
  /** Shortest span kept. Lower only in tests. */
  floorMs?: number;
}

/**
 * Turn span recording on for this process and observe its GC pauses. Main
 * only: utility processes load the same instrumented modules and keep paying
 * nothing. Returns the stop function, which also forgets every span.
 */
export function startStallAttribution(options: StallAttributionOptions = {}): () => void {
  stopStallAttribution();
  const mine = ++session;
  floorMs = options.floorMs ?? DEFAULT_FLOOR_MS;
  sessionStartedAt = performance.now();
  active = true;
  try {
    const observer = new PerformanceObserver((list) => {
      if (!active) return;
      for (const entry of list.getEntries()) {
        if (entry.duration < floorMs || entry.startTime < sessionStartedAt) continue;
        const { detail } = entry as PerformanceEntry & { detail?: unknown };
        record("gc", gcName(detail), entry.startTime, entry.startTime + entry.duration);
      }
    });
    observer.observe({ type: "gc" });
    gcObserver = observer;
  } catch {
    // GC entries are optional evidence; spans still attribute without them.
  }
  return () => {
    // A stale stop handle must not end the session that replaced its own.
    if (session === mine) stopStallAttribution();
  };
}

function stopStallAttribution(): void {
  active = false;
  gcObserver?.disconnect();
  gcObserver = null;
  nextSlot = 0;
  filled = 0;
  floorMs = DEFAULT_FLOOR_MS;
}

/** The monitor-facing view: what {@link startEventLoopLagMonitor} asks after a stall. */
export const stallAttributionSource = {
  describe: (windowStart: number, windowEnd: number): StallAttribution =>
    describeStall(windowStart, windowEnd),
};
