import { describe, expect, it } from "vitest";
import { changesAroundChips } from "../inputEditorExtensions/mirroredDraft";

const WORDS = ["/commit", "/codex", "@a.ts", "/commitment", "go", "co", " ", "\n"];

describe("changesAroundChips", () => {
  const chipsOf = (text: string) =>
    [...text.matchAll(/(?<!\S)(?:\/commit|\/codex|@a\.ts)(?!\S)/g)].map((match) => ({
      from: match.index,
      to: match.index + match[0].length,
    }));

  it("always ends on the new draft through changes in order", () => {
    let seed = 18601;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * below);
    };
    const draft = () =>
      Array.from({ length: random(8) }, () => WORDS[random(WORDS.length)]).join("");

    for (let round = 0; round < 3000; round++) {
      const current = draft();
      const next = draft();
      let result = "";
      let at = 0;
      for (const change of changesAroundChips(current, next, chipsOf(current))) {
        expect(change.from).toBeGreaterThanOrEqual(at);
        result += current.slice(at, change.from) + change.insert;
        at = change.to;
      }
      expect(result + current.slice(at)).toBe(next);
    }
  });

  it("returns nothing for the draft already shown", () => {
    expect(changesAroundChips("/commit", "/commit", chipsOf("/commit"))).toEqual([]);
  });

  it.each([
    ["steps off a chip's left edge", "a /commit", "a x /commit", { from: 1, to: 1, insert: " x" }],
    [
      "would rather touch a chip than make it part of a word",
      "/commit",
      "/commitment /commit",
      { from: 0, to: 0, insert: "/commitment " },
    ],
    [
      "types at the end of a chip where it was typed",
      "go /commit",
      "go /commitx",
      { from: 10, to: 10, insert: "x" },
    ],
  ])("%s", (_, current, next, change) => {
    expect(changesAroundChips(current, next, chipsOf(current))).toEqual([change]);
  });

  it("edits each side of a chip separately", () => {
    expect(changesAroundChips("a /commit b", "x /commit y", chipsOf("a /commit b"))).toEqual([
      { from: 0, to: 1, insert: "x" },
      { from: 10, to: 11, insert: "y" },
    ]);
  });
});
