/**
 * Pure measurement logic for the GPU memory harness (#18370): the run
 * configuration, and parsers for macOS `footprint -j`, `vmmap -summary` and
 * Chromium MemoryInfra traces. Kept free of Electron so every number the
 * harness reports can be checked in a unit test.
 *
 * Two macOS views of the same GPU process are kept side by side and never
 * mixed: `footprint` reports what the kernel charges the process (its physical
 * footprint, and the dirty bytes of its IOSurface category), `vmmap` reports
 * the IOSurface regions mapped into it with their virtual, resident and dirty
 * sizes. MemoryInfra reports what Chromium's own allocators think they hold;
 * providers overlap there, so its figures are read beside the OS ones and
 * never added to them.
 */

export const GPU_MEMORY_HARNESS_CONFIG_ENV = "DAINTREE_GPU_MEMORY_HARNESS_CONFIG";

/** The view cap counts the active view too, and stops at five. */
export const MAX_CACHED_VIEWS = 4;
export const MAX_TERMINALS_PER_PROJECT = 12;
const MIN_CONTENT_EDGE = 400;
const MAX_CONTENT_EDGE = 8_000;
const MAX_DWELL_MS = 30 * 60_000;
const MAX_READINGS = 15;

export interface GpuMemoryHarnessConfig {
  cell: string;
  /** Projects opened and then left cached behind the active one, 0-4. */
  cachedViews: number;
  /** Grid terminals in every fixture project, the active one included. */
  terminalsPerProject: number;
  /** Window content size in DIPs, applied with `setContentSize`. */
  contentWidth: number;
  contentHeight: number;
  /** Offsets after the last switch at which the cached state is sampled, ascending. */
  dwellMs: number[];
  /** Destroy the cached views after the last dwell sample and sample again. */
  evict: boolean;
  /** Settle after eviction before its sample. */
  evictSettleMs: number;
  /** Footprint readings per sample; the median is reported. */
  readings: number;
  /** Take a detailed MemoryInfra dump at the last cached sample and after eviction. */
  memoryInfra: boolean;
  /** Where to keep the raw MemoryInfra traces; null deletes them after parsing. */
  traceDir: string | null;
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Validate the runner's JSON. Every problem is reported, not just the first. */
export function parseGpuMemoryHarnessConfig(
  raw: string | undefined
): { config: GpuMemoryHarnessConfig } | { errors: string[] } {
  if (!raw) return { errors: [`${GPU_MEMORY_HARNESS_CONFIG_ENV} is not set`] };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { errors: [`${GPU_MEMORY_HARNESS_CONFIG_ENV} is not valid JSON`] };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { errors: ["config must be an object"] };
  }
  const input = value as Record<string, unknown>;
  const errors: string[] = [];
  const need = (key: string, ok: boolean, what: string) => {
    if (!ok) errors.push(`${key} must be ${what}`);
  };
  need("cell", typeof input.cell === "string" && input.cell.length > 0, "a non-empty string");
  need(
    "cachedViews",
    isInt(input.cachedViews, 0, MAX_CACHED_VIEWS),
    `a whole number 0-${MAX_CACHED_VIEWS}`
  );
  need(
    "terminalsPerProject",
    isInt(input.terminalsPerProject, 0, MAX_TERMINALS_PER_PROJECT),
    `a whole number 0-${MAX_TERMINALS_PER_PROJECT}`
  );
  for (const key of ["contentWidth", "contentHeight"] as const) {
    need(
      key,
      isInt(input[key], MIN_CONTENT_EDGE, MAX_CONTENT_EDGE),
      `a whole number ${MIN_CONTENT_EDGE}-${MAX_CONTENT_EDGE}`
    );
  }
  const dwell = input.dwellMs;
  const dwellOk =
    Array.isArray(dwell) &&
    dwell.length > 0 &&
    dwell.every((d, i) => isInt(d, 0, MAX_DWELL_MS) && (i === 0 || d > (dwell[i - 1] as number)));
  need("dwellMs", dwellOk, "a non-empty ascending list of whole milliseconds");
  need("evict", typeof input.evict === "boolean", "a boolean");
  need("evictSettleMs", isInt(input.evictSettleMs, 0, MAX_DWELL_MS), "whole milliseconds");
  need("readings", isInt(input.readings, 1, MAX_READINGS), `a whole number 1-${MAX_READINGS}`);
  need("memoryInfra", typeof input.memoryInfra === "boolean", "a boolean");
  need(
    "traceDir",
    input.traceDir === null || (typeof input.traceDir === "string" && input.traceDir.length > 0),
    "null or a path"
  );
  if (input.evict === true && input.cachedViews === 0) {
    errors.push("evict needs at least one cached view");
  }
  if (errors.length > 0) return { errors };
  return { config: input as unknown as GpuMemoryHarnessConfig };
}

export interface FootprintCategory {
  dirty: number;
  regions: number;
}

export interface FootprintReading {
  pid: number;
  /** Physical footprint in bytes: what Activity Monitor's Memory column shows. */
  physFootprint: number;
  physFootprintPeak: number | null;
  /** Dirty bytes per footprint category, e.g. "IOSurface", "IOAccelerator". */
  categories: Record<string, FootprintCategory>;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Parse `footprint -f bytes -j <file> <pid...>`. Processes that could not be
 * read are absent from the result, never zero: a missing reading must not look
 * like a freed one.
 */
export function parseFootprintJson(text: string): Map<number, FootprintReading> {
  const out = new Map<number, FootprintReading>();
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return out;
  }
  const processes = (doc as { processes?: unknown })?.processes;
  if (!Array.isArray(processes)) return out;
  for (const entry of processes) {
    if (!entry || typeof entry !== "object") continue;
    const proc = entry as Record<string, unknown>;
    const pid = num(proc.pid);
    const aux = (proc.auxiliary ?? {}) as Record<string, unknown>;
    const phys = num(aux.phys_footprint) ?? num(proc.footprint);
    if (pid === null || phys === null || phys <= 0) continue;
    const categories: Record<string, FootprintCategory> = {};
    const rawCategories = proc.categories;
    if (rawCategories && typeof rawCategories === "object") {
      for (const [name, cat] of Object.entries(rawCategories as Record<string, unknown>)) {
        const c = (cat ?? {}) as Record<string, unknown>;
        const dirty = num(c.dirty);
        if (dirty === null) continue;
        categories[name] = { dirty, regions: num(c.regions) ?? 0 };
      }
    }
    out.set(pid, {
      pid,
      physFootprint: phys,
      physFootprintPeak: num(aux.phys_footprint_peak),
      categories,
    });
  }
  return out;
}

/** Categories holding at least `minBytes` dirty, largest first. */
export function topCategories(
  reading: FootprintReading,
  minBytes = 8 * 1024 * 1024
): Array<[string, number]> {
  return Object.entries(reading.categories)
    .filter(([, cat]) => cat.dirty >= minBytes)
    .sort((a, b) => b[1].dirty - a[1].dirty)
    .map(([name, cat]) => [name, cat.dirty]);
}

/** Dirty bytes of every category whose name starts with `prefix`, summed. */
export function categoryDirty(reading: FootprintReading, prefix: string): number {
  let total = 0;
  for (const [name, cat] of Object.entries(reading.categories)) {
    if (name.startsWith(prefix)) total += cat.dirty;
  }
  return total;
}

export interface VmmapRow {
  virtual: number;
  resident: number;
  dirty: number;
  swapped: number;
  regions: number;
}

const SIZE = String.raw`[\d.]+[KMGT]?`;
const VMMAP_ROW = new RegExp(
  String.raw`^(\S.*?)\s+(${SIZE})\s+(${SIZE})\s+(${SIZE})\s+(${SIZE})\s+(${SIZE})\s+(${SIZE})\s+(${SIZE})\s+(\d+)(?:\s.*)?$`
);
const UNIT: Record<string, number> = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** vmmap sizes: "1.7G", "400K", or a bare byte count such as "1952". */
export function parseVmmapSize(token: string): number | null {
  const match = /^([\d.]+)([KMGT]?)$/.exec(token);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  return Math.round(value * UNIT[match[2] ?? ""]!);
}

/**
 * Parse the region table of `vmmap -summary`. Keyed by region type, so
 * "IOSurface" and "IOAccelerator (graphics)" stay distinct; the TOTAL row is
 * kept under "TOTAL". Rows in other tables (the malloc zone table) are skipped
 * because they do not have a region-table shape.
 */
export function parseVmmapSummary(text: string): Map<string, VmmapRow> {
  const out = new Map<string, VmmapRow>();
  const lines = text.split("\n");
  const header = lines.findIndex((line) => line.startsWith("REGION TYPE"));
  if (header < 0) return out;
  for (const line of lines.slice(header + 1)) {
    if (line.startsWith("====")) continue;
    if (line.trim().length === 0) break;
    const match = VMMAP_ROW.exec(line.trimEnd());
    if (!match) continue;
    const sizes = match.slice(2, 9).map(parseVmmapSize);
    if (sizes.some((size) => size === null)) continue;
    const [virtual, resident, dirty, swapped] = sizes as number[];
    out.set(match[1]!.trim(), {
      virtual: virtual!,
      resident: resident!,
      dirty: dirty!,
      swapped: swapped!,
      regions: Number(match[9]),
    });
  }
  return out;
}

interface TraceEvent {
  ph?: string;
  pid?: number;
  ts?: number;
  args?: { dumps?: { level_of_detail?: string; allocators?: Record<string, unknown> } };
}

function allocatorSize(node: unknown): number | null {
  const size = (node as { attrs?: { size?: { value?: unknown; units?: unknown } } })?.attrs?.size;
  if (!size || size.units !== "bytes" || typeof size.value !== "string") return null;
  const value = Number.parseInt(size.value, 16);
  return Number.isFinite(value) ? value : null;
}

/**
 * Per process, the allocator sizes of the last detailed MemoryInfra dump,
 * keyed by allocator name truncated to `depth` path segments. Only nodes at
 * exactly that depth or shallower are read, never summed from their children,
 * because a parent's size already includes them.
 */
export function summariseMemoryInfra(
  traceText: string,
  depth = 2
): Map<number, Record<string, number>> {
  const out = new Map<number, Record<string, number>>();
  let doc: unknown;
  try {
    doc = JSON.parse(traceText);
  } catch {
    return out;
  }
  const events: TraceEvent[] = Array.isArray(doc)
    ? (doc as TraceEvent[])
    : ((doc as { traceEvents?: TraceEvent[] })?.traceEvents ?? []);
  const latest = new Map<number, { ts: number; allocators: Record<string, unknown> }>();
  for (const event of events) {
    if (event.ph !== "v" || typeof event.pid !== "number") continue;
    const dumps = event.args?.dumps;
    if (!dumps?.allocators || dumps.level_of_detail !== "detailed") continue;
    const ts = event.ts ?? 0;
    const previous = latest.get(event.pid);
    if (!previous || ts >= previous.ts) {
      latest.set(event.pid, { ts, allocators: dumps.allocators });
    }
  }
  for (const [pid, { allocators }] of latest) {
    const sizes: Record<string, number> = {};
    for (const [name, node] of Object.entries(allocators)) {
      if (name.split("/").length > depth) continue;
      const size = allocatorSize(node);
      if (size !== null) sizes[name] = size;
    }
    out.set(pid, sizes);
  }
  return out;
}

/**
 * Allocator names that reach a byte count, largest first, so a report keeps
 * what matters without carrying every zero-byte node.
 */
export function topAllocators(
  sizes: Record<string, number>,
  minBytes = 1024 * 1024
): Array<[string, number]> {
  return Object.entries(sizes)
    .filter(([, size]) => size >= minBytes)
    .sort((a, b) => b[1] - a[1]);
}

export function median(values: readonly number[]): number | null {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function toMb(bytes: number | null): number | null {
  return bytes === null ? null : Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

export interface ViewObservation {
  project: number;
  state: string;
  pid: number | null;
  visibilityState: string | null;
}

/**
 * Why a sample cannot be read as the state it claims to be, or none. A cached
 * view that its own document still reports visible was never hidden from
 * Chromium, and its GPU memory says nothing about what the app releases.
 */
export function checkViews(
  label: string,
  expected: { active: number; cached: number },
  views: readonly ViewObservation[]
): string[] {
  const failures: string[] = [];
  const active = views.filter((view) => view.state === "active");
  const cached = views.filter((view) => view.state === "cached");
  if (active.length !== expected.active) {
    failures.push(`${label}: ${active.length} active views, expected ${expected.active}`);
  }
  if (cached.length !== expected.cached) {
    failures.push(`${label}: ${cached.length} cached views, expected ${expected.cached}`);
  }
  for (const view of cached) {
    if (view.visibilityState === "visible") {
      failures.push(`${label}: cached project ${view.project}'s document reports visible`);
    }
  }
  const pids = views.map((view) => view.pid).filter((pid): pid is number => pid !== null);
  if (new Set(pids).size !== pids.length) failures.push(`${label}: views share a renderer pid`);
  return failures;
}
