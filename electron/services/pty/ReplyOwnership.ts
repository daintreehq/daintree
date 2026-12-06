const MAX_RUNS = 4096;
const MAX_RETAINED_REPLIES = 1024;

interface Run {
  start: number;
  end: number;
  owner: number;
  // The owner has the chunk and answers its queries; until then they are held.
  settled: boolean;
}

/**
 * Who answers each query in one terminal's output (#18367): whoever was handed
 * the chunk the query ended in. The output router grants each chunk to at most
 * one view that answers queries; any other chunk is the host's, and the host
 * writes the mirror's reply to queries ending in it.
 *
 * A grant is held until its owner settles it: a local view reports, in the
 * acknowledgement of the batch it parsed, which granted ranges it answered and
 * which it returns (parsed from a broken stream, dropped under a restore
 * fence, never parsed); any other owner settles once the batch is posted. The
 * mirror's replies for a held grant wait for that, so a view that goes away
 * before parsing what it was granted leaves those queries to the host, and a
 * reply is never written by both.
 *
 * Offsets are UTF-8 bytes of the renderer-bound stream, and a chunk is named by
 * the offset just past it, the tag its mirror feed and replies carry.
 */
export class ReplyOwnership {
  // Granted ranges (start, end], ascending and disjoint.
  private runs: Run[] = [];
  // Mirror replies for held grants, in stream order.
  private retained: Array<{ tag: number; data: string; owner: number }> = [];
  private warnedRetainedCap = false;
  // The latest chunk the mirror has replied for: replies come in stream order,
  // so a settled run ending before it is never asked about again.
  private mirrorAt = -Infinity;

  /** `streamBase` is where this process's stream starts; earlier chunks belong to a predecessor. */
  constructor(private readonly streamBase: number) {}

  /** The chunk covering (start, end] was granted to `owner`. */
  grant(start: number, end: number, owner: number): void {
    if (end <= start || start < this.streamBase) return;
    const last = this.runs[this.runs.length - 1];
    if (last) {
      if (start < last.end) return;
      if (start === last.end && last.owner === owner && !last.settled) {
        last.end = end;
        return;
      }
    }
    this.runs.push({ start, end, owner, settled: false });
    if (this.runs.length > MAX_RUNS) this.trimRuns();
  }

  /** The grant of (start, end] just made to `owner` was refused by its port. */
  withdraw(start: number, end: number, owner: number): void {
    const last = this.runs[this.runs.length - 1];
    if (!last || last.owner !== owner || last.end !== end || last.start > start) return;
    if (last.start === start) this.runs.pop();
    else last.end = start;
  }

  /**
   * Whether the host writes `reply`, the mirror's answer to a query that ended
   * in the chunk tagged `tag`. Replies arrive in stream order, so a settled
   * grant that ends before this one will never be asked about again.
   */
  hostAnswers(tag: number, reply: string): boolean {
    if (tag > this.mirrorAt) this.mirrorAt = tag;
    let passed = 0;
    while (
      passed < this.runs.length &&
      this.runs[passed]!.end < tag &&
      this.runs[passed]!.settled
    ) {
      passed++;
    }
    if (passed > 0) this.runs.splice(0, passed);
    const run = this.find(tag);
    if (!run) return true;
    if (run.settled) return false;
    this.retained.push({ tag, data: reply, owner: run.owner });
    if (this.retained.length > MAX_RETAINED_REPLIES) {
      this.retained.shift();
      if (!this.warnedRetainedCap) {
        this.warnedRetainedCap = true;
        console.warn(
          "[ReplyOwnership] A view left too many queries unsettled; dropping the oldest"
        );
      }
    }
    return false;
  }

  /**
   * `owner` has the ranges in `confirmed` (flat `[start, end, ...]` pairs) and
   * answers their queries, except the parts in `returned`, which fall to the
   * host. Returns the held replies the host now writes, in stream order.
   */
  settle(owner: number, confirmed: readonly number[], returned: readonly number[] = []): string[] {
    for (let i = 0; i + 1 < returned.length; i += 2) {
      this.reassign(owner, returned[i]!, returned[i + 1]!, false);
    }
    for (let i = 0; i + 1 < confirmed.length; i += 2) {
      this.reassign(owner, confirmed[i]!, confirmed[i + 1]!, true);
    }
    return this.release((entry) => entry.owner === owner && !this.isHeldFor(entry.tag, owner));
  }

  /**
   * `owner`'s connection is gone, and its acknowledgements with it. What it
   * was posted stays its own to answer: a view keeps parsing what reached it
   * after its port is replaced.
   */
  settleOwner(owner: number): void {
    for (const run of this.runs) if (run.owner === owner) run.settled = true;
    this.runs = mergeRuns(this.runs);
    this.retained = this.retained.filter((entry) => entry.owner !== owner);
  }

  /**
   * `owner`'s renderer died: nothing it held will be parsed, so its held
   * grants fall to the host. Returns the held replies the host now writes.
   */
  returnOwner(owner: number): string[] {
    this.runs = mergeRuns(this.runs.filter((run) => run.owner !== owner || run.settled));
    return this.release((entry) => entry.owner === owner);
  }

  private find(tag: number): Run | undefined {
    for (const run of this.runs) {
      if (run.start >= tag) return undefined;
      if (tag <= run.end) return run;
    }
    return undefined;
  }

  private isHeldFor(tag: number, owner: number): boolean {
    const run = this.find(tag);
    return run !== undefined && run.owner === owner && !run.settled;
  }

  // The held part of `owner`'s grants inside (from, to] becomes settled (it
  // keeps them) or is removed (the host takes it).
  private reassign(owner: number, from: number, to: number, keep: boolean): void {
    if (to <= from) return;
    const next: Run[] = [];
    for (const run of this.runs) {
      if (run.owner !== owner || run.settled || run.end <= from || run.start >= to) {
        next.push(run);
        continue;
      }
      if (run.start < from) next.push({ ...run, end: from });
      if (keep)
        next.push({
          ...run,
          start: Math.max(run.start, from),
          end: Math.min(run.end, to),
          settled: true,
        });
      if (run.end > to) next.push({ ...run, start: to });
    }
    this.runs = mergeRuns(next);
  }

  // Takes the held replies that `taken` picks: the host writes those whose
  // range it now holds, and drops those their view answered.
  private release(taken: (entry: { tag: number; owner: number }) => boolean): string[] {
    const written: string[] = [];
    this.retained = this.retained.filter((entry) => {
      if (!taken(entry)) return true;
      const run = this.find(entry.tag);
      if (!run) written.push(entry.data);
      return false;
    });
    return written;
  }

  // Settled runs the mirror has passed go first, as they are never asked
  // about again; then the oldest settled runs, which only a mirror far behind
  // still needs. A held run that old belongs to a view that stopped settling.
  private trimRuns(): void {
    this.runs = this.runs.filter((run) => !run.settled || run.end >= this.mirrorAt);
    if (this.runs.length <= MAX_RUNS) return;
    const excess = this.runs.length - MAX_RUNS / 2;
    let dropped = 0;
    this.runs = this.runs.filter((run) => {
      if (dropped >= excess || !run.settled) return true;
      dropped++;
      return false;
    });
    if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS / 2);
  }
}

function mergeRuns(runs: Run[]): Run[] {
  const merged: Run[] = [];
  for (const run of runs) {
    if (run.end <= run.start) continue;
    const last = merged[merged.length - 1];
    if (
      last &&
      last.end === run.start &&
      last.owner === run.owner &&
      last.settled === run.settled
    ) {
      last.end = run.end;
    } else {
      merged.push({ ...run });
    }
  }
  return merged;
}
