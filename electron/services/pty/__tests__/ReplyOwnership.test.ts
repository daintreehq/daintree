import { describe, expect, it } from "vitest";
import { ReplyOwnership } from "../ReplyOwnership.js";

const R = "\x1b[1;1R";

describe("ReplyOwnership (#18367)", () => {
  it("leaves a query to the view that was handed its chunk and the rest to the host", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(10, 20);
    const answered = [10, 11, 15, 20, 21, 30].map((tag) => owner.hostAnswers(tag, R, 0));

    expect(answered).toEqual([true, false, false, false, true, true]);
  });

  it("gives each side exactly the chunks on its side of a transition", () => {
    // Before, at and after a view starts parsing at 40 and stops at 60.
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(40, 50);
    owner.noteViewAnswers(50, 60);
    const answered = [39, 40, 41, 50, 59, 60, 61].map((tag) => owner.hostAnswers(tag, R, 0));

    expect(answered).toEqual([true, true, false, false, false, false, true]);
  });

  it("follows rapid flapping chunk by chunk", () => {
    const owner = new ReplyOwnership(0);
    const expected: boolean[] = [];
    for (let i = 0; i < 2000; i++) {
      const viewAnswers = i % 3 !== 0;
      if (viewAnswers) owner.noteViewAnswers(i * 10, i * 10 + 10);
      expected.push(!viewAnswers);
    }
    // A tag inside each chunk as well as at its end.
    const answered = Array.from({ length: 2000 }, (_, i) => [
      owner.hostAnswers(i * 10 + 5, R, 0),
      owner.hostAnswers(i * 10 + 10, R, 0),
    ]);

    expect(answered).toEqual(expected.map((host) => [host, host]));
  });

  it("keeps the latest chunks a view was handed when it has to forget old ones", () => {
    const owner = new ReplyOwnership(0);
    // 1,100 runs with gaps between them, so none merge.
    for (let i = 0; i < 1100; i++) owner.noteViewAnswers(i * 20, i * 20 + 10);

    expect(owner.hostAnswers(1098 * 20 + 5, R, 0)).toBe(false);
    expect(owner.hostAnswers(1098 * 20 + 15, R, 0)).toBe(true);
    expect(owner.hostAnswers(1099 * 20 + 10, R, 0)).toBe(false);
  });

  it("ignores chunks from before its stream began, and not after", () => {
    const owner = new ReplyOwnership(100);
    owner.noteViewAnswers(99, 105);
    owner.noteViewAnswers(90, 110);
    expect(owner.hostAnswers(105, R, 0)).toBe(true);
    expect(owner.hostAnswers(110, R, 0)).toBe(true);

    owner.noteViewAnswers(110, 120);
    expect(owner.hostAnswers(120, R, 0)).toBe(false);
  });

  it("hands the host a view's replies for chunks it will never parse, once each", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(0, 30);
    expect(owner.hostAnswers(10, "a", 0)).toBe(false);
    expect(owner.hostAnswers(20, "b", 0)).toBe(false);
    expect(owner.hostAnswers(30, "c", 0)).toBe(false);

    // Parsed through 10, restored from a snapshot of everything up to 25.
    expect(owner.revoke(10, 25, 0)).toEqual(["b"]);
    expect(owner.revoke(0, 30, 0)).toEqual(["a", "c"]);
    expect(owner.revoke(0, 30, 0)).toEqual([]);
  });

  it("gives the host the queries in a revoked chunk the mirror has yet to parse", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(0, 100);

    expect(owner.revoke(20, 40, 0)).toEqual([]);
    const answered = [10, 20, 21, 30, 40, 41, 100].map((tag) => owner.hostAnswers(tag, R, 0));
    expect(answered).toEqual([false, false, true, true, true, false, false]);
  });

  it("revokes nothing for a view that parsed through the snapshot", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(0, 10);
    owner.hostAnswers(10, "a", 0);

    expect(owner.revoke(10, 10, 0)).toEqual([]);
    expect(owner.revoke(0, 10, 0)).toEqual(["a"]);
  });

  it("keeps a view's replies for five seconds", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(0, 1000);
    owner.hostAnswers(1, "kept", 0);
    owner.hostAnswers(2, "expired", 0);

    expect(owner.revoke(0, 1, 5_000)).toEqual(["kept"]);
    expect(owner.revoke(1, 2, 5_001)).toEqual([]);
  });

  it("keeps only a view's latest 64 replies", () => {
    const owner = new ReplyOwnership(0);
    owner.noteViewAnswers(0, 1000);
    for (let i = 0; i < 70; i++) owner.hostAnswers(1 + i, `r${i}`, 0);

    const revoked = owner.revoke(0, 1000, 0);
    expect(revoked).toHaveLength(64);
    expect(revoked[0]).toBe("r6");
    expect(revoked.at(-1)).toBe("r69");
  });
});
