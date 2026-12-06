import { afterEach, describe, expect, it, vi } from "vitest";
import { ReplyOwnership } from "../ReplyOwnership.js";

const VIEW = 1;
const OTHER = 2;

// Every reply the host writes for tags `tags`, whether at once or on a later settlement.
function hostWrites(owner: ReplyOwnership, tags: number[]): string[] {
  const written: string[] = [];
  for (const tag of tags) {
    const reply = `r${tag}`;
    if (owner.hostAnswers(tag, reply)) written.push(reply);
  }
  return written;
}

describe("ReplyOwnership (#18367)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("answers the queries in chunks no view was granted, and holds the rest", () => {
    const owner = new ReplyOwnership(0);
    owner.grant(10, 20, VIEW);

    expect(hostWrites(owner, [10, 11, 15, 20, 21, 30])).toEqual(["r10", "r21", "r30"]);
  });

  it("drops the held replies of a grant its view settles, whichever lands first", () => {
    const mirrorFirst = new ReplyOwnership(0);
    mirrorFirst.grant(0, 10, VIEW);
    expect(hostWrites(mirrorFirst, [5])).toEqual([]);
    expect(mirrorFirst.settle(VIEW, [0, 10])).toEqual([]);

    const ackFirst = new ReplyOwnership(0);
    ackFirst.grant(0, 10, VIEW);
    expect(ackFirst.settle(VIEW, [0, 10])).toEqual([]);
    // The mirror can trail the view's ack; the settled grant still covers it.
    expect(hostWrites(ackFirst, [5, 10])).toEqual([]);
  });

  it("writes the held replies of a grant its view hands back, once, whichever lands first", () => {
    const mirrorFirst = new ReplyOwnership(0);
    mirrorFirst.grant(0, 10, VIEW);
    expect(hostWrites(mirrorFirst, [4, 8])).toEqual([]);
    expect(mirrorFirst.settle(VIEW, [0, 10], [0, 10])).toEqual(["r4", "r8"]);
    expect(mirrorFirst.settle(VIEW, [0, 10], [0, 10])).toEqual([]);

    const ackFirst = new ReplyOwnership(0);
    ackFirst.grant(0, 10, VIEW);
    expect(ackFirst.settle(VIEW, [0, 10], [0, 10])).toEqual([]);
    expect(hostWrites(ackFirst, [4, 8])).toEqual(["r4", "r8"]);
  });

  it("splits a grant the view answered only part of", () => {
    // Fence-dropped up to 30, parsed and answered after it.
    const owner = new ReplyOwnership(0);
    owner.grant(0, 60, VIEW);
    expect(hostWrites(owner, [10, 30, 31, 60])).toEqual([]);

    expect(owner.settle(VIEW, [0, 60], [0, 30])).toEqual(["r10", "r30"]);
    expect(hostWrites(owner, [45])).toEqual([]);
  });

  it("gives each side exactly the chunks on its side of a transition", () => {
    // Before, at and after a view starts answering at 40 and stops at 60.
    const owner = new ReplyOwnership(0);
    owner.grant(40, 50, VIEW);
    owner.grant(50, 60, VIEW);
    owner.settle(VIEW, [40, 60]);

    expect(hostWrites(owner, [39, 40, 41, 50, 59, 60, 61])).toEqual(["r39", "r40", "r61"]);
  });

  it("follows rapid flapping between two views and the host chunk by chunk", () => {
    // Held replies stay under their cap: 300 chunks, two queries each.
    const chunks = 300;
    const holderOf = (i: number) => (i % 3 === 0 ? null : i % 3 === 1 ? VIEW : OTHER);
    const owner = new ReplyOwnership(0);
    for (let i = 0; i < chunks; i++) {
      const holder = holderOf(i);
      if (holder !== null) owner.grant(i * 10, i * 10 + 10, holder);
    }
    const repliesOf = (holder: number | null) =>
      Array.from({ length: chunks }, (_, i) => i)
        .filter((i) => holderOf(i) === holder)
        .flatMap((i) => [`r${i * 10 + 5}`, `r${i * 10 + 10}`]);
    const rangesOf = (holder: number) =>
      Array.from({ length: chunks }, (_, i) => i)
        .filter((i) => holderOf(i) === holder)
        .flatMap((i) => [i * 10, i * 10 + 10]);

    const mirror = hostWrites(
      owner,
      Array.from({ length: chunks }, (_, i) => [i * 10 + 5, i * 10 + 10]).flat()
    );
    // The other view hands back everything it was granted; the view keeps its own.
    const returned = owner.settle(OTHER, rangesOf(OTHER), rangesOf(OTHER));

    expect(owner.settle(VIEW, rangesOf(VIEW))).toEqual([]);
    expect(mirror).toEqual(repliesOf(null));
    expect(returned).toEqual(repliesOf(OTHER));
  });

  it("ignores a hand-back from a view that wasn't granted the range", () => {
    const owner = new ReplyOwnership(0);
    owner.grant(0, 10, VIEW);
    expect(hostWrites(owner, [5])).toEqual([]);

    expect(owner.settle(OTHER, [0, 10], [0, 10])).toEqual([]);
    expect(owner.settle(VIEW, [0, 10])).toEqual([]);
  });

  it("answers a chunk whose port refused it after all", () => {
    const owner = new ReplyOwnership(0);
    owner.grant(0, 10, VIEW);
    owner.grant(10, 20, VIEW);
    owner.withdraw(10, 20, VIEW);

    expect(hostWrites(owner, [5, 15])).toEqual(["r15"]);
  });

  it("ignores chunks from before its stream began", () => {
    const owner = new ReplyOwnership(100);
    owner.grant(99, 105, VIEW);
    owner.grant(90, 110, VIEW);
    expect(hostWrites(owner, [105, 110])).toEqual(["r105", "r110"]);

    owner.grant(110, 120, VIEW);
    expect(hostWrites(owner, [120])).toEqual([]);
  });

  it("leaves what a connection that went away was posted to its view", () => {
    const owner = new ReplyOwnership(0);
    owner.grant(0, 10, VIEW);
    owner.grant(10, 20, OTHER);
    expect(hostWrites(owner, [5, 15])).toEqual([]);

    owner.settleOwner(VIEW);
    expect(hostWrites(owner, [8])).toEqual([]);
    expect(owner.settle(OTHER, [10, 20], [10, 20])).toEqual(["r15"]);
  });

  it("hands the host what a crashed view held, and keeps what it settled", () => {
    const owner = new ReplyOwnership(0);
    owner.grant(0, 10, VIEW);
    owner.grant(10, 20, VIEW);
    owner.grant(20, 30, OTHER);
    owner.settle(VIEW, [0, 10]);
    expect(hostWrites(owner, [5, 15])).toEqual([]);

    expect(owner.returnOwner(VIEW)).toEqual(["r15"]);
    expect(hostWrites(owner, [18, 25])).toEqual(["r18"]);
    expect(owner.settle(OTHER, [20, 30], [20, 30])).toEqual(["r25"]);
  });

  it("drops the oldest held reply past its cap, and says so once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const owner = new ReplyOwnership(0);
    owner.grant(0, 5000, VIEW);
    for (let tag = 1; tag <= 1100; tag++) owner.hostAnswers(tag, `r${tag}`);

    const written = owner.settle(VIEW, [0, 5000], [0, 5000]);
    expect(written).toHaveLength(1024);
    expect(written[0]).toBe("r77");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("forgets first the settled grants the mirror has passed", () => {
    const owner = new ReplyOwnership(0);
    // A held grant up front keeps the settled runs behind it from passing.
    owner.grant(0, 10, OTHER);
    for (let i = 1; i <= 4095; i++) owner.grant(i * 20, i * 20 + 10, VIEW);
    const settled: number[] = [];
    for (let i = 1; i <= 4095; i++) settled.push(i * 20, i * 20 + 10);
    owner.settle(VIEW, settled);
    // The mirror has replied as far as the thousandth.
    expect(hostWrites(owner, [1000 * 20 + 5])).toEqual([]);

    owner.grant(4096 * 20, 4096 * 20 + 10, VIEW);
    // Grants ahead of the mirror survive the trim, so their replies stay the view's.
    expect(hostWrites(owner, [1500 * 20 + 5, 4095 * 20 + 5])).toEqual([]);
    expect(owner.settle(OTHER, [0, 10], [0, 10])).toEqual([]);
    expect(hostWrites(owner, [4096 * 20 + 5])).toEqual([]);
  });

  it("forgets settled grants before held ones when it has to forget", () => {
    const owner = new ReplyOwnership(0);
    // 4,096 runs with gaps between them, so none merge; the last ten held.
    for (let i = 0; i < 4096; i++) owner.grant(i * 20, i * 20 + 10, VIEW);
    const settled: number[] = [];
    for (let i = 0; i < 4086; i++) settled.push(i * 20, i * 20 + 10);
    owner.settle(VIEW, settled);
    owner.grant(4096 * 20, 4096 * 20 + 10, VIEW);

    expect(hostWrites(owner, [5, 4086 * 20 + 5, 4096 * 20 + 5])).toEqual(["r5"]);
    const held = [4086 * 20, 4096 * 20 + 10];
    expect(owner.settle(VIEW, held, held)).toEqual([`r${4086 * 20 + 5}`, `r${4096 * 20 + 5}`]);
  });
});
