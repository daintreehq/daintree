import { describe, it, expect } from "vitest";
import {
  clearStreamOffsets,
  dropLeadingBytes,
  noteParsedRange,
  sliceBytes,
  streamRangeOf,
  stripCoveredOutput,
  utf8Length,
  type StreamParseState,
} from "../streamFence";

const encoder = new TextEncoder();
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const painted = (paint: string | Uint8Array) => (typeof paint === "string" ? paint : decode(paint));

describe("streamFence", () => {
  it("measures strings in the UTF-8 bytes the host counts, lone surrogates included", () => {
    for (const text of [
      "ascii",
      "é",
      "日本",
      "😀",
      "a😀é日",
      "\ud83d",
      "x\ude00y",
      "\ud83d\ud83d",
    ]) {
      expect(utf8Length(text), JSON.stringify(text)).toBe(encoder.encode(text).byteLength);
    }
  });

  it("drops a leading byte count at a character boundary in strings and bytes", () => {
    const head = "é😀";
    const text = `${head}tail`;
    const cut = encoder.encode(head).byteLength;
    expect(dropLeadingBytes(text, cut)).toBe("tail");
    expect(decode(dropLeadingBytes(encoder.encode(text), cut))).toBe("tail");
  });

  it("places a chunk in the stream from its end offset alone", () => {
    expect(streamRangeOf("dé", 6)).toEqual({ start: 3, end: 6 });
    expect(streamRangeOf(encoder.encode("dé"), 6)).toEqual({ start: 3, end: 6 });
    expect(streamRangeOf("dé", undefined)).toBeUndefined();
  });

  describe("stripCoveredOutput", () => {
    it("paints nothing of a chunk the fence covers, through a truthy write entry", () => {
      // An empty string would end xterm's flushSync drain and discard every
      // write queued behind it.
      for (const data of ["abc", encoder.encode("abc")]) {
        expect(stripCoveredOutput(10, data, { start: 7, end: 10 })).toEqual(new Uint8Array(0));
      }
    });

    it("paints the suffix past the fence of a straddling chunk, strings and bytes alike", () => {
      const text = "é😀 tail";
      const cut = encoder.encode("é😀").byteLength;
      const range = streamRangeOf(text, 100 + encoder.encode(text).byteLength)!;
      const fence = range.start + cut;
      expect(painted(stripCoveredOutput(fence, text, range))).toBe(" tail");
      expect(painted(stripCoveredOutput(fence, encoder.encode(text), range))).toBe(" tail");
    });

    it("paints a chunk starting at or past the fence in full", () => {
      expect(stripCoveredOutput(5, "xyz", { start: 5, end: 8 })).toBe("xyz");
    });

    it("leaves chunks untouched without a fence or an offset", () => {
      expect(stripCoveredOutput(undefined, "abc", { start: 0, end: 3 })).toBe("abc");
      expect(stripCoveredOutput(50, "abc", undefined)).toBe("abc");
    });
  });

  describe("whether a parser took the stream in order (#18367)", () => {
    it("starts at the first range it parses and stays clean while ranges follow on", () => {
      const state: StreamParseState = {};
      expect(noteParsedRange(state, 40, 50)).toBe(true);
      expect(noteParsedRange(state, 50, 60)).toBe(true);
      expect(state.streamParsedThrough).toBe(60);
    });

    it("turns dirty at a gap or a repeat, and stays dirty", () => {
      const gap: StreamParseState = {};
      noteParsedRange(gap, 0, 10);
      expect(noteParsedRange(gap, 12, 20)).toBe(false);
      expect(noteParsedRange(gap, 20, 30)).toBe(false);
      expect(gap.streamParsedThrough).toBe(30);

      // A straggler from the other transport, behind what was already parsed.
      const repeat: StreamParseState = {};
      noteParsedRange(repeat, 0, 10);
      expect(noteParsedRange(repeat, 5, 8)).toBe(false);
      expect(repeat.streamParsedThrough).toBe(10);

      // A straggler that overlaps what was parsed and runs past it.
      const overlap: StreamParseState = {};
      noteParsedRange(overlap, 0, 10);
      expect(noteParsedRange(overlap, 6, 14)).toBe(false);
      expect(overlap.streamParsedThrough).toBe(14);
    });

    it("starts over when the stream does", () => {
      const state: StreamParseState = { streamFence: 5 };
      noteParsedRange(state, 0, 10);
      noteParsedRange(state, 20, 30);
      clearStreamOffsets(state);
      expect(state).toEqual({
        streamFence: undefined,
        streamParsedThrough: undefined,
        streamDirty: undefined,
      });
      expect(noteParsedRange(state, 100, 110)).toBe(true);
    });
  });

  it("stamps a chunk with its grant only when it has one", () => {
    expect(streamRangeOf("abc", 10, "granted")).toEqual({ start: 7, end: 10, grant: "granted" });
    expect(streamRangeOf("abc", 10)).toEqual({ start: 7, end: 10 });
    expect(streamRangeOf("abc", 10, "withheld")).toEqual({ start: 7, end: 10, grant: "withheld" });
    expect(streamRangeOf("abc", 10, "host")).toEqual({ start: 7, end: 10, grant: "host" });
    expect(streamRangeOf("abc", undefined, "withheld")).toBeUndefined();
  });

  it("cuts a chunk at byte offsets on either transport", () => {
    const text = "a\u00e9\u4e2d\ud83d\ude00z";
    // a(1) é(2) 中(3) 😀(4) z(1)
    expect(sliceBytes(text, 1, 6)).toBe("\u00e9\u4e2d");
    expect(sliceBytes(text, 6, 11)).toBe("\ud83d\ude00z");
    expect(painted(sliceBytes(encoder.encode(text), 3, 10))).toBe("\u4e2d\ud83d\ude00");
  });
});
