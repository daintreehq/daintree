const MAX_VIEW_RANGES = 1024;
const RETAINED_REPLY_MS = 5_000;
const MAX_RETAINED_REPLIES = 64;

/**
 * Who answers each query in one terminal's output (#18367): whoever was handed
 * the chunk the query ended in. The output router records every chunk it
 * handed to a view that answers queries; any other chunk is the host's, and
 * the host writes the mirror's reply to queries ending in it.
 *
 * Offsets are UTF-8 bytes of the renderer-bound stream, and a chunk is named by
 * the offset just past it, the tag its mirror feed and replies carry.
 */
export class ReplyOwnership {
  // View-handed ranges (starts[i], ends[i]], ascending and disjoint.
  private starts: number[] = [];
  private ends: number[] = [];
  private retained: Array<{ tag: number; data: string; at: number }> = [];

  /** `streamBase` is where this process's stream starts; earlier chunks belong to a predecessor. */
  constructor(private readonly streamBase: number) {}

  /** The chunk covering (start, end] was handed to a view that answers its queries. */
  noteViewAnswers(start: number, end: number): void {
    if (end <= start || start < this.streamBase) return;
    const last = this.ends.length - 1;
    if (last >= 0) {
      if (start < this.ends[last]!) return;
      if (start === this.ends[last]) {
        this.ends[last] = end;
        return;
      }
    }
    this.starts.push(start);
    this.ends.push(end);
    if (this.starts.length > MAX_VIEW_RANGES) {
      this.starts.splice(0, MAX_VIEW_RANGES / 2);
      this.ends.splice(0, MAX_VIEW_RANGES / 2);
    }
  }

  /**
   * Whether the host writes `reply`, the mirror's answer to a query that ended
   * in the chunk tagged `tag`. Replies arrive in stream order, so every range
   * that ends before this one is settled. A reply left to a view is kept for a
   * moment, in case that view drops the chunk unparsed (see `revoke`).
   */
  hostAnswers(tag: number, reply: string, now: number): boolean {
    let settled = 0;
    while (settled < this.ends.length && this.ends[settled]! < tag) settled++;
    if (settled > 0) {
      this.starts.splice(0, settled);
      this.ends.splice(0, settled);
    }
    if (this.starts.length === 0 || this.starts[0]! >= tag) return true;
    this.pruneRetained(now);
    this.retained.push({ tag, data: reply, at: now });
    if (this.retained.length > MAX_RETAINED_REPLIES) this.retained.shift();
    return false;
  }

  /**
   * The view handed (from, to] will never parse it: it restored past those
   * chunks from a snapshot, or they died unsent with its port. Their queries
   * fall to the host, both the replies held back for them, returned in stream
   * order, and any the mirror has yet to make.
   */
  revoke(from: number, to: number, now: number): string[] {
    if (to <= from) return [];
    const starts: number[] = [];
    const ends: number[] = [];
    for (let i = 0; i < this.starts.length; i++) {
      const start = this.starts[i]!;
      const end = this.ends[i]!;
      if (end <= from || start >= to) {
        starts.push(start);
        ends.push(end);
        continue;
      }
      if (start < from) {
        starts.push(start);
        ends.push(from);
      }
      if (end > to) {
        starts.push(to);
        ends.push(end);
      }
    }
    this.starts = starts;
    this.ends = ends;

    this.pruneRetained(now);
    if (this.retained.length === 0) return [];
    const revoked: string[] = [];
    this.retained = this.retained.filter((entry) => {
      if (entry.tag <= from || entry.tag > to) return true;
      revoked.push(entry.data);
      return false;
    });
    return revoked;
  }

  private pruneRetained(now: number): void {
    let stale = 0;
    while (stale < this.retained.length && now - this.retained[stale]!.at > RETAINED_REPLY_MS) {
      stale++;
    }
    if (stale > 0) this.retained.splice(0, stale);
  }
}
