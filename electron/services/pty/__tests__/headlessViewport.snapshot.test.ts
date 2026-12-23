// PERF-035 safety proofs for the fused viewport snapshot pipeline.
//
// 1. Parity: the fused single-pass builder inside readVisibleActivitySnapshot
//    must produce the same OBSERVABLE results as the legacy
//    readVisibleActivityCells → createVisibleCellContentSnapshot pipeline.
//    Unit keys/hash/text are internal — the observable contract is
//    measureVisibleContentDelta's (changed, changedChars) across snapshot
//    pairs, which feeds AgentActivityTemperature and every busy/idle
//    decision. The legacy pipeline is reconstructed here verbatim and both
//    are run over the same real xterm buffers.
// 2. ViewportSnapshotCache: identical object until a parse or resize lands,
//    fresh extraction afterward.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { IBufferCell, Terminal as HeadlessTerminalType } from "@xterm/headless";
import headless from "@xterm/headless";
const { Terminal: HeadlessTerminal } = headless;
import unicode11 from "@xterm/addon-unicode11";
const { Unicode11Addon } = unicode11;

import {
  readCursorLine,
  readLastTextRows,
  readVisibleActivitySnapshot,
  ViewportSnapshotCache,
} from "../analysis/headlessViewport.js";
import { createPatternDetector } from "../AgentPatternDetector.js";
import {
  createVisibleCellContentSnapshot,
  measureVisibleContentDelta,
  type VisibleContentCell,
  type VisibleContentSnapshot,
} from "../SustainedChangeTracker.js";

function createTerminal(cols = 60, rows = 8): HeadlessTerminalType {
  const term = new HeadlessTerminal({ cols, rows, scrollback: 200, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  return term;
}

function write(term: HeadlessTerminalType, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, () => resolve()));
}

function createDefaultCell(chars: string): IBufferCell {
  const code = chars.codePointAt(0)!;
  return {
    getWidth: () => 1,
    getChars: () => chars,
    getCode: () => code,
    isBold: () => false,
    isItalic: () => false,
    isDim: () => false,
    isUnderline: () => false,
    isBlink: () => false,
    isInvisible: () => false,
    isStrikethrough: () => false,
    isOverline: () => false,
    getFgColorMode: () => 0,
    getFgColor: () => -1,
  } as unknown as IBufferCell;
}

function createSingleCellTerminal(chars: string, useRawBuffer: boolean): HeadlessTerminalType {
  const cell = createDefaultCell(chars);
  const code = chars.codePointAt(0)!;
  const line = {
    translateToString: () => chars,
    getCell: () => cell,
    ...(useRawBuffer
      ? {
          _line: {
            _data: new Uint32Array([code | (1 << 22), 0, 0]),
            _combined: {},
            _extendedAttrs: {},
            length: 1,
          },
        }
      : {}),
  };
  return {
    rows: 1,
    cols: 1,
    buffer: {
      active: {
        baseY: 0,
        getNullCell: () => cell,
        getLine: () => line,
      },
    },
  } as unknown as HeadlessTerminalType;
}

// The pre-fusion pipeline, verbatim: full-viewport cell extraction with the
// original per-cell blank checks and 9-bit attribute capture, fed through the
// still-exported createVisibleCellContentSnapshot.
function legacySnapshot(term: HeadlessTerminalType): VisibleContentSnapshot {
  const buffer = term.buffer.active;
  const reusableCell = buffer.getNullCell();
  const rows: VisibleContentCell[][] = [];
  for (let y = buffer.baseY; y < buffer.baseY + term.rows; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const row: VisibleContentCell[] = [];
    for (let x = 0; x < term.cols; x += 1) {
      const cell = line.getCell(x, reusableCell) as IBufferCell | undefined;
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars();
      if (chars.length === 0 || /^\s*$/u.test(chars)) continue;
      row.push({
        chars,
        code: cell.getCode(),
        width,
        fgColorMode: cell.getFgColorMode(),
        fgColor: cell.getFgColor(),
        attributes:
          (cell.isBold() ? 1 : 0) |
          (cell.isItalic() ? 1 << 1 : 0) |
          (cell.isDim() ? 1 << 2 : 0) |
          (cell.isUnderline() ? 1 << 3 : 0) |
          (cell.isBlink() ? 1 << 4 : 0) |
          (cell.isInverse() ? 1 << 5 : 0) |
          (cell.isInvisible() ? 1 << 6 : 0) |
          (cell.isStrikethrough() ? 1 << 7 : 0) |
          (cell.isOverline() ? 1 << 8 : 0),
      });
    }
    rows.push(row);
  }
  return createVisibleCellContentSnapshot(rows);
}

// A progression of buffer states covering the shapes agent terminals render:
// plain text, SGR-styled spinner rewrites, one-char spinner advances, color
// changes, collapsible fill runs, wide CJK + emoji, bold toggles, inverse
// (cursor) toggles, and a full-screen clear to a boxed prompt.
const STATES: Array<{ name: string; data: string }> = [
  { name: "plain-lines", data: "first line\r\nsecond line with words\r\n" },
  {
    name: "spinner-appears",
    data: "\x1b[38;5;215m✶\x1b[0m Deliberating… (esc to interrupt · 1s)",
  },
  {
    name: "spinner-advances",
    data: "\r\x1b[2K\x1b[38;5;215m✻\x1b[0m Deliberating… (esc to interrupt · 2s)",
  },
  {
    name: "color-change",
    data: "\r\x1b[2K\x1b[38;5;33m✻\x1b[0m Deliberating… (esc to interrupt · 2s)",
  },
  { name: "fill-run-short", data: "\r\n──────────\r\n" },
  { name: "fill-run-longer", data: "\x1b[A\r────────────────────\x1b[B\r" },
  { name: "wide-and-emoji", data: "汉字 wide 🚀 emoji\r\n" },
  // "|" is the unit-key separator in the long-key scheme — a default-styled
  // pipe glyph takes the bare-chars fast path and must not collide.
  { name: "pipe-glyphs", data: "a | b | c\r\n" },
  { name: "styled-pipe", data: "\x1b[38;5;99m|\x1b[0m plain |\r\n" },
  { name: "combining-and-astral", data: "café 𝕩 👍🏻\r\n" },
  { name: "bold-toggle", data: "\x1b[1mbold text\x1b[0m\r\n" },
  { name: "inverse-only", data: "\x1b[7minverse block\x1b[0m\r\n" },
  {
    name: "clear-to-prompt",
    data: "\x1b[2J\x1b[H╭────────────────────╮\r\n│ > \x1b[7m \x1b[0m              │\r\n╰────────────────────╯\r\n  ? for shortcuts\r\n",
  },
];

describe("fused viewport snapshot parity (PERF-035)", () => {
  let term: HeadlessTerminalType;

  beforeEach(() => {
    term = createTerminal();
  });

  afterEach(() => {
    term.dispose();
  });

  it("produces the same delta sequence as the legacy pipeline across realistic buffer states", async () => {
    let previousLegacy = legacySnapshot(term);
    let previousFused = readVisibleActivitySnapshot(term, 15)!;

    for (const state of STATES) {
      await write(term, state.data);
      const legacy = legacySnapshot(term);
      const fused = readVisibleActivitySnapshot(term, 15)!;

      const legacyDelta = measureVisibleContentDelta(previousLegacy, legacy);
      const fusedDelta = measureVisibleContentDelta(previousFused, fused);

      expect(fusedDelta, `state "${state.name}"`).toEqual(legacyDelta);

      previousLegacy = legacy;
      previousFused = fused;
    }
  });

  it("reports no change when the buffer is re-extracted without new writes", async () => {
    await write(term, "stable content\r\n✶ working (esc to interrupt)");
    const first = readVisibleActivitySnapshot(term, 15)!;
    const second = readVisibleActivitySnapshot(term, 15)!;
    expect(measureVisibleContentDelta(first, second)).toEqual({
      changed: false,
      changedChars: 0,
    });
  });

  it.each(["h", "𝕩", "─"])(
    "keeps the same unit key for raw and public-cell extraction of %s",
    (chars) => {
      const raw = readVisibleActivitySnapshot(createSingleCellTerminal(chars, true), 1)!;
      const fallback = readVisibleActivitySnapshot(createSingleCellTerminal(chars, false), 1)!;

      expect(fallback.units).toEqual(raw.units);
      expect(measureVisibleContentDelta(raw, fallback)).toEqual({
        changed: false,
        changedChars: 0,
      });
    }
  );

  it("masks the inverse attribute like the legacy key scheme (cursor toggles are not changes)", async () => {
    await write(term, "prompt ready > ");
    const before = readVisibleActivitySnapshot(term, 15)!;
    // Rewrite the same text with inverse video on the trailing cell (block
    // cursor) — foregroundContentAttributes masked this out of legacy keys.
    await write(term, "\r\x1b[2Kprompt ready \x1b[7m>\x1b[0m ");
    const after = readVisibleActivitySnapshot(term, 15)!;
    expect(measureVisibleContentDelta(before, after)).toEqual({
      changed: false,
      changedChars: 0,
    });
  });

  it("collapses repeated fill characters across cells like the legacy scheme", async () => {
    await write(term, "──────────");
    const short = readVisibleActivitySnapshot(term, 15)!;
    await write(term, "──────────");
    const longer = readVisibleActivitySnapshot(term, 15)!;
    // A pure fill-run growth collapses to a single unit in both schemes.
    expect(measureVisibleContentDelta(short, longer)).toEqual({
      changed: false,
      changedChars: 0,
    });
  });
});

describe("ViewportSnapshotCache (PERF-035)", () => {
  let term: HeadlessTerminalType;
  let cache: ViewportSnapshotCache;

  beforeEach(() => {
    term = createTerminal();
    cache = new ViewportSnapshotCache();
    cache.attach(term);
  });

  afterEach(() => {
    cache.detach();
    term.dispose();
  });

  it("returns the identical snapshot object while nothing has parsed", async () => {
    await write(term, "hello world");
    const first = cache.read(term, 15);
    const second = cache.read(term, 15);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("re-extracts after a parse lands", async () => {
    await write(term, "hello world");
    const first = cache.read(term, 15);
    await write(term, " — more");
    const second = cache.read(term, 15);
    expect(second).not.toBe(first);
    expect(measureVisibleContentDelta(first, second!).changed).toBe(true);
  });

  it("re-extracts after an explicit invalidate (write-callback ordering path)", async () => {
    await write(term, "hello world");
    const first = cache.read(term, 15);
    cache.invalidate();
    const second = cache.read(term, 15);
    expect(second).not.toBe(first);
    // Content unchanged — the fresh extraction still diffs as no change.
    expect(measureVisibleContentDelta(first!, second!)).toEqual({
      changed: false,
      changedChars: 0,
    });
  });

  it("re-extracts after a resize", async () => {
    await write(term, "hello world");
    const first = cache.read(term, 15);
    term.resize(50, 8);
    const second = cache.read(term, 15);
    expect(second).not.toBe(first);
  });

  it("keys the cache on the requested line count", async () => {
    await write(term, "hello world");
    cache.read(term, 15);
    const six = cache.read(term, 6);
    expect(six).toBeDefined();
    // Same generation, same n — served from cache.
    expect(cache.read(term, 6)).toBe(six);
    // Same generation, different n — must re-extract, not serve the n=6 object.
    expect(cache.read(term, 15)).not.toBe(six);
  });

  // Production runs DEFAULT_SCROLLBACK on long-lived agent terminals, so the
  // steady state is a FULL buffer: baseY stops advancing and read()'s baseY
  // guard never fires again, leaving the onRender dirty range as the only thing
  // that stops scrolled-up rows being served from their old viewport slot.
  // xterm covers it today (CoreTerminal wires bufferService.onScroll to
  // markRangeDirty over the whole scroll region) but that is an internal, and
  // an xterm bump could drop it without a word.
  it("re-reads rows shifted by scrolling once the scrollback buffer is full", async () => {
    const pinned = new HeadlessTerminal({
      cols: 40,
      rows: 6,
      scrollback: 3,
      allowProposedApi: true,
    });
    pinned.loadAddon(new Unicode11Addon());
    pinned.unicode.activeVersion = "11";
    const pinnedCache = new ViewportSnapshotCache();
    pinnedCache.attach(pinned);

    try {
      for (let i = 0; i < 20; i += 1) {
        await write(pinned, `row ${i} content\r\n`);
      }
      const pinnedBaseY = pinned.buffer.active.baseY;
      pinnedCache.read(pinned, 200);

      await write(pinned, "row 20 content\r\n");
      expect(pinned.buffer.active.baseY).toBe(pinnedBaseY);

      expect(
        measureVisibleContentDelta(
          pinnedCache.read(pinned, 200)!,
          readVisibleActivitySnapshot(pinned, 200)!
        )
      ).toEqual({ changed: false, changedChars: 0 });
    } finally {
      pinnedCache.detach();
      pinned.dispose();
    }
  });

  // The raw-row path falls back to per-cell reads silently when the buffer
  // shape drifts (beta.315 dropped the `_line` wrapper), so pin the shape the
  // fast path reads against the real pinned xterm.
  it("finds raw cell storage on real xterm buffer lines", async () => {
    await write(term, "hello world");
    const line = term.buffer.active.getLine(0) as unknown as {
      _line?: Record<string, unknown>;
    } & Record<string, unknown>;
    const raw = line._line ?? line;
    expect(raw._data).toBeInstanceOf(Uint32Array);
    expect(typeof raw.length).toBe("number");
    expect(typeof raw._combined).toBe("object");
    expect(typeof raw._extendedAttrs).toBe("object");
  });

  it("preserves the legacy delta sequence while unchanged raw rows are reused", async () => {
    let previousLegacy = legacySnapshot(term);
    let previousCached = cache.read(term, 15)!;

    for (const state of STATES) {
      await write(term, state.data);
      const legacy = legacySnapshot(term);
      const cached = cache.read(term, 15)!;

      expect(measureVisibleContentDelta(previousCached, cached), `state "${state.name}"`).toEqual(
        measureVisibleContentDelta(previousLegacy, legacy)
      );

      previousLegacy = legacy;
      previousCached = cached;
    }
  });
});

describe("particle density gate", () => {
  // A one-dot braille glyph in Codex's achromatic sparkle grey.
  const grey = (row: number, col: number, glyph: string) =>
    `\x1b[${row};${col}H\x1b[38;2;105;105;105;48;2;30;30;30m${glyph}\x1b[0m`;
  const field = (glyph: string) =>
    [
      [2, 10],
      [2, 30],
      [3, 5],
      [3, 44],
      [4, 20],
      [5, 50],
    ]
      .map(([r, c]) => grey(r, c, glyph))
      .join("");

  it("keeps a lone grey one-dot glyph as content", async () => {
    const term = createTerminal(60, 8);
    await write(term, grey(4, 5, "⠁"));
    const before = readVisibleActivitySnapshot(term, 8)!;
    await write(term, grey(4, 5, "⠂"));
    const after = readVisibleActivitySnapshot(term, 8)!;
    expect(measureVisibleContentDelta(before, after).changed).toBe(true);
    term.dispose();
  });

  it("drops a shimmering particle field", async () => {
    const term = createTerminal(60, 8);
    await write(term, field("⠁"));
    const before = readVisibleActivitySnapshot(term, 8)!;
    await write(term, field("⠂"));
    const after = readVisibleActivitySnapshot(term, 8)!;
    expect(measureVisibleContentDelta(before, after).changed).toBe(false);
    term.dispose();
  });

  it("rebuilds cached rows when the field thins out to a lone glyph", async () => {
    // The cache keys reusable rows on the viewport-wide decision. When the
    // field disappears, the surviving glyph's row must be re-extracted with
    // the gate open, not served from a copy built with it closed.
    const term = createTerminal(60, 8);
    const cache = new ViewportSnapshotCache();
    cache.attach(term);
    await write(term, field("⠁"));
    cache.read(term, 8);

    await write(term, "\x1b[2;1H\x1b[K\x1b[3;1H\x1b[K\x1b[5;1H\x1b[K" + grey(4, 20, "⠁"));
    const lone = cache.read(term, 8)!;
    await write(term, grey(4, 20, "⠂"));
    const ticked = cache.read(term, 8)!;
    expect(measureVisibleContentDelta(lone, ticked).changed).toBe(true);
    cache.detach();
    term.dispose();
  });
});

describe("readCursorLine", () => {
  function createTerminal(cols: number): HeadlessTerminalType {
    return new HeadlessTerminal({ cols, rows: 10, scrollback: 50, allowProposedApi: true });
  }

  const PROMPT =
    "PS C:\\Users\\greg\\AppData\\Local\\Temp\\daintree-e2e-terminal-agent-promotion-4C4C6u> ";

  it("returns a prompt that wrapped across rows in full", async () => {
    const term = createTerminal(40);
    await write(term, `FAKE_CLAUDE_EXIT\r\n${PROMPT}`);
    expect(readCursorLine(term)).toBe(PROMPT);
  });

  it("reads a long prompt in a narrow split in full", async () => {
    const term = createTerminal(20);
    const prompt = `PS C:\\${"deep\\".repeat(40)}repo> `;
    await write(term, `output\r\n${prompt}`);
    expect(readCursorLine(term)).toBe(prompt);
  });

  it("does not join a row that starts a new line", async () => {
    const term = createTerminal(40);
    await write(term, "first line of output\r\nPS C:\\repo> ");
    expect(readCursorLine(term)).toBe("PS C:\\repo> ");
  });

  it("stops after a bounded number of wrapped rows", async () => {
    const term = createTerminal(10);
    await write(term, "x".repeat(200));
    const line = readCursorLine(term) ?? "";
    expect(line.length).toBeLessThanOrEqual(10 * 33);
    expect(line.length).toBeGreaterThan(10);
  });
});

describe("readLastTextRows", () => {
  const STATUS = "[build] Verifying package checksums and running integration tests";
  const HEAD = STATUS.slice(0, 44);
  const TAIL = STATUS.slice(44);
  const detects = (term: HeadlessTerminalType, pattern: RegExp, scanLineCount = 10) =>
    createPatternDetector("wrapfixture", {
      primaryPatterns: [pattern],
      scanLineCount,
    }).detectFromRows(readLastTextRows(term, 15)).isWorking;
  const wholeStatus = /^\[build\] Verifying package checksums and running integration tests$/im;

  async function terminalWith(cols: number, rows: number, data: string) {
    const term = createTerminal(cols, rows);
    await write(term, data);
    return term;
  }

  it("rejoins a soft-wrapped status between other rows (#18566)", async () => {
    const term = await terminalWith(44, 8, `older\r\n${STATUS}\r\nnext`);
    expect(readLastTextRows(term, 15)).toEqual([
      { text: "older", line: "older" },
      { text: HEAD },
      { text: TAIL, line: STATUS },
      { text: "next", line: "next" },
    ]);
    expect(detects(term, wholeStatus)).toBe(true);
    term.dispose();
  });

  it("keeps rows the program broke itself separate", async () => {
    const term = await terminalWith(44, 8, `older\r\n${HEAD}\r\n${TAIL}\r\nnext`);
    expect(readLastTextRows(term, 15)).toEqual(
      ["older", HEAD, TAIL, "next"].map((text) => ({ text, line: text }))
    );
    expect(detects(term, wholeStatus)).toBe(false);
    term.dispose();
  });

  it("rejoins a line exactly when a space or a wide character sits at the wrap", async () => {
    const term = await terminalWith(5, 8, "abcd efg\r\nabcd界x");
    expect(readLastTextRows(term, 15)).toEqual([
      { text: "abcd " },
      { text: "efg", line: "abcd efg" },
      { text: "abcd" },
      { text: "界x", line: "abcd界x" },
    ]);
    expect(detects(term, /^abcd efg$/m)).toBe(true);
    term.dispose();
  });

  it("keeps the gap of a blank row inside a line", async () => {
    const gap = " ".repeat(26);
    const term = await terminalWith(20, 8, `[build] Verifying${gap}checksums\r\nnext`);
    expect(readLastTextRows(term, 15).map((row) => row.line)).toEqual([
      undefined,
      `[build] Verifying${gap}checksums`,
      "next",
    ]);
    term.dispose();
  });

  it("does not read a status after a blank row of its own line as a whole line", async () => {
    const term = await terminalWith(10, 8, `quoted:${" ".repeat(13)}[build] Working`);
    expect(detects(term, /^\[build\] Working$/im)).toBe(false);
    term.dispose();
  });

  it("keeps the gap left by cells erased before the wrap", async () => {
    const term = await terminalWith(20, 8, `${" ".repeat(17)}⣷  Working\r\nnext\x1b[1;19H\x1b[2X`);
    expect(readLastTextRows(term, 15)[1]).toEqual({
      text: "Working",
      line: `${" ".repeat(17)}⣷  Working`,
    });
    term.dispose();
  });

  it("reads a line that starts above the viewport or the requested rows whole", async () => {
    const term = await terminalWith(5, 3, "older\r\nabcdefghijk\r\nnext");
    expect(term.buffer.active.baseY).toBeGreaterThan(0);
    expect(readLastTextRows(term, 15)).toEqual([
      { text: "fghij" },
      { text: "k", line: "abcdefghijk" },
      { text: "next", line: "next" },
    ]);
    expect(readLastTextRows(term, 2)).toEqual([
      { text: "k", line: "abcdefghijk" },
      { text: "next", line: "next" },
    ]);
    term.dispose();
  });

  it("follows a line several rows above the viewport to its start", async () => {
    const term = await terminalWith(5, 3, "abcdefghijk\r\nnext\r\nlast");
    expect(term.buffer.active.baseY).toBe(2);
    expect(readLastTextRows(term, 15)[0]).toEqual({ text: "k", line: "abcdefghijk" });
    term.dispose();
  });

  it.each([10, 20])("keeps a written trailing space at %i columns", async (cols) => {
    const term = await terminalWith(cols, 8, "[build] Working ");
    expect(detects(term, /^\[build\] Working $/im)).toBe(true);
    expect(detects(term, /^\[build\] Working$/im)).toBe(false);
    term.dispose();
  });

  it("keeps a written space before a wide character that wrapped", async () => {
    const term = await terminalWith(5, 8, "abcd 界x");
    expect(readLastTextRows(term, 15)[1]).toEqual({ text: "界x", line: "abcd 界x" });
    term.dispose();
  });

  it("gives no line for one whose start is out of reach", async () => {
    const term = await terminalWith(5, 3, `${"x".repeat(5 * 40)}\r\nnext`);
    expect(readLastTextRows(term, 15)).toEqual([
      { text: "xxxxx" },
      { text: "xxxxx" },
      { text: "next", line: "next" },
    ]);
    term.dispose();
  });

  it("returns the last n rows with text", async () => {
    const term = await terminalWith(20, 8, "one\r\n\r\ntwo\r\nthree\r\n");
    expect(readLastTextRows(term, 2).map((row) => row.text)).toEqual(["two", "three"]);
    expect(readLastTextRows(undefined, 2)).toEqual([]);
    term.dispose();
  });
});
