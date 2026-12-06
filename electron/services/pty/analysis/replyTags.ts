/**
 * Which chunk of a terminal's output a mirror reply answers (#18367): the one
 * whose write the mirror was parsing when the reply came out. A tag goes in as
 * each write is queued and comes out first thing in that write's callback.
 * xterm parses writes in order and calls each one's callback before parsing
 * the next, including when a resize flushes the queue synchronously, so the
 * head is always the write being parsed.
 *
 * A write that no chunk of the renderer stream carries, such as a seeded mode,
 * has no tag.
 */
export class ReplyTagQueue {
  private tags: Array<number | undefined> = [];
  private head = 0;

  get current(): number | undefined {
    return this.head < this.tags.length ? this.tags[this.head] : undefined;
  }

  push(tag: number | undefined): void {
    this.tags.push(tag);
  }

  shift(): void {
    if (this.head >= this.tags.length) return;
    this.head++;
    if (this.head === this.tags.length) {
      this.tags.length = 0;
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.tags.length) {
      this.tags = this.tags.slice(this.head);
      this.head = 0;
    }
  }
}

/**
 * Where each fed chunk ends inside one write payload, as flat pairs
 * `[end, tag, end, tag, ...]`. A payload held back under flow control joins
 * several chunks, and each must still be parsed as its own write so its replies
 * keep its tag. A negative tag stands for none.
 */
export type ReplyTagSegments = readonly number[];

export function singleReplySegment(length: number, tag: number | undefined): number[] {
  return [length, tag ?? -1];
}

/** Appends a chunk to a held payload's segments, which then end at `length`. */
export function appendReplySegment(segments: number[], length: number, tag: number | undefined) {
  const encoded = tag ?? -1;
  const last = segments.length - 2;
  if (last >= 0 && segments[last + 1] === encoded) {
    segments[last] = length;
    return;
  }
  segments.push(length, encoded);
}

/** Calls `write` once per segment, in order; `last` marks the final one. */
export function forEachReplySegment(
  data: string,
  segments: ReplyTagSegments | undefined,
  write: (slice: string, tag: number | undefined, last: boolean) => void
): void {
  if (!segments || segments.length <= 2) {
    const tag = segments?.[1];
    write(data, tag === undefined || tag < 0 ? undefined : tag, true);
    return;
  }
  let start = 0;
  for (let i = 0; i < segments.length; i += 2) {
    const last = i + 2 >= segments.length;
    const end = last ? data.length : Math.min(Math.max(segments[i]!, start), data.length);
    const tag = segments[i + 1]!;
    write(data.slice(start, end), tag < 0 ? undefined : tag, last);
    start = end;
  }
}
