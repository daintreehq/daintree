// Ranges are flat `[start, end, ...]` pairs of UTF-8 stream offsets, each pair
// the half-open-at-start range (start, end], ascending and disjoint.

const MAX_ANSWERED_PAIRS = 4096;

/** The `answered` field of a port data message: flat grant pairs, or undefined when absent or malformed. */
export function readAnswered(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length % 2 !== 0 || value.length > MAX_ANSWERED_PAIRS * 2) {
    return undefined;
  }
  for (const n of value) if (!Number.isSafeInteger(n)) return undefined;
  return value as number[];
}

export interface GrantSegment {
  start: number;
  end: number;
  granted: boolean;
}

/** `(start, end]` cut at the edges of the grants in `answered`. */
export function grantSegments(
  start: number,
  end: number,
  answered: readonly number[]
): GrantSegment[] {
  const segments: GrantSegment[] = [];
  let at = start;
  for (let i = 0; i + 1 < answered.length; i += 2) {
    const from = Math.max(answered[i]!, at);
    const to = Math.min(answered[i + 1]!, end);
    if (to <= from) continue;
    if (from > at) segments.push({ start: at, end: from, granted: false });
    segments.push({ start: from, end: to, granted: true });
    at = to;
  }
  if (at < end) segments.push({ start: at, end, granted: false });
  return segments;
}

/** The parts of `ranges` inside `within`. */
export function intersectRanges(ranges: readonly number[], within: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    for (let j = 0; j + 1 < within.length; j += 2) {
      const from = Math.max(ranges[i]!, within[j]!);
      const to = Math.min(ranges[i + 1]!, within[j + 1]!);
      if (to > from) appendRange(out, from, to);
    }
  }
  return out;
}

function appendRange(out: number[], start: number, end: number): void {
  if (out.length > 0 && out[out.length - 1] === start) out[out.length - 1] = end;
  else out.push(start, end);
}

/**
 * What the host granted this view and the view has neither answered nor
 * handed back yet, per terminal (#18367).
 */
export class OutstandingGrants {
  private byId = new Map<string, number[]>();

  add(id: string, start: number, end: number): void {
    if (end <= start) return;
    let ranges = this.byId.get(id);
    if (!ranges) {
      ranges = [];
      this.byId.set(id, ranges);
    }
    // Grants arrive in stream order; anything else is merged in place.
    if (ranges.length === 0 || ranges[ranges.length - 1]! <= start) {
      appendRange(ranges, start, end);
      return;
    }
    const merged: number[] = [];
    let added = false;
    for (let i = 0; i + 1 < ranges.length; i += 2) {
      if (!added && start < ranges[i]!) {
        appendRange(merged, start, end);
        added = true;
      }
      appendRange(merged, ranges[i]!, ranges[i + 1]!);
    }
    if (!added) appendRange(merged, start, end);
    this.byId.set(id, merged);
  }

  /** Remove and return the outstanding grants inside `(start, end]`. */
  take(id: string, start: number, end: number): number[] {
    const ranges = this.byId.get(id);
    if (!ranges || end <= start) return [];
    const taken: number[] = [];
    const kept: number[] = [];
    for (let i = 0; i + 1 < ranges.length; i += 2) {
      const from = ranges[i]!;
      const to = ranges[i + 1]!;
      if (to <= start || from >= end) {
        appendRange(kept, from, to);
        continue;
      }
      if (from < start) appendRange(kept, from, start);
      appendRange(taken, Math.max(from, start), Math.min(to, end));
      if (to > end) appendRange(kept, end, to);
    }
    if (kept.length > 0) this.byId.set(id, kept);
    else this.byId.delete(id);
    return taken;
  }

  /** Remove and return every outstanding grant of `id`. */
  takeAll(id: string): number[] {
    const ranges = this.byId.get(id) ?? [];
    this.byId.delete(id);
    return ranges;
  }

  delete(id: string): void {
    this.byId.delete(id);
  }

  clear(): void {
    this.byId.clear();
  }
}
