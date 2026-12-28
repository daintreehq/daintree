// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  readSummarizedEntryIds,
  recordSummarizedEntryIds,
} from "../summarizedEntries";

const KEY = "daintree-summarized-notifications";

describe("summarizedEntries (#18583)", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("adds to what another view recorded", () => {
    localStorage.setItem(KEY, JSON.stringify(["theirs"]));
    recordSummarizedEntryIds(["mine"]);
    expect([...readSummarizedEntryIds()]).toEqual(["theirs", "mine"]);
  });

  it("forgets the oldest ids first once full", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`);
    recordSummarizedEntryIds(ids);
    recordSummarizedEntryIds(["newest"]);

    const kept = readSummarizedEntryIds();
    expect(kept.size).toBe(ids.length);
    expect(kept.has("id-0")).toBe(false);
    expect(kept.has("id-1")).toBe(true);
    expect(kept.has("newest")).toBe(true);
  });

  it.each(["not json", '{"a":1}', "[1,null]"])(
    "reads %s as nothing recorded",
    (stored) => {
      localStorage.setItem(KEY, stored);
      expect(readSummarizedEntryIds().size).toBe(0);
    },
  );
});
