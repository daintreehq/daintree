import { describe, it, expect, vi, beforeEach } from "vitest";
import { Terminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon } from "@xterm/addon-search";
import type { Terminal as XtermTerminal } from "@xterm/xterm";
import { HistoryMarks } from "../../../../electron/services/pty/analysis/historyMarks";
import {
  TerminalHistoryBackfillController,
  type HistoryBackfillOutcome,
} from "../TerminalHistoryBackfillController";
import type { ManagedTerminal } from "../types";
import type { SerializedTerminalSnapshot } from "@shared/types/terminal";

vi.mock("@/utils/logger", () => ({
  logWarn: vi.fn(),
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
}));

vi.mock("../TerminalResizeController", () => ({
  invalidateXtermViewportScrollCache: vi.fn(),
}));

interface Mirror {
  terminal: Terminal;
  serialize: SerializeAddon;
}

function mirror(cols: number, rows: number, scrollback = 1000): Mirror {
  const terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  const serialize = new SerializeAddon();
  terminal.loadAddon(serialize);
  return { terminal, serialize };
}

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

interface NormalView {
  ybase: number;
  y: number;
  x: number;
  lines: {
    length: number;
    get(i: number): { isWrapped: boolean; translateToString(trim: boolean): string };
  };
}

function normalOf(terminal: Terminal): NormalView {
  return (terminal as unknown as { _core: { buffers: { normal: NormalView } } })._core.buffers
    .normal;
}

/** Every normal-buffer row with its wrap flag, plus the cursor and the active screen. */
function state(terminal: Terminal) {
  const normal = normalOf(terminal);
  const rows: string[] = [];
  for (let i = 0; i < normal.lines.length; i++) {
    const line = normal.lines.get(i);
    rows.push(`${line.isWrapped ? "~" : " "}${line.translateToString(true)}`);
  }
  const active = terminal.buffer.active;
  return {
    rows,
    ybase: normal.ybase,
    cursor: [active.cursorX, active.cursorY],
    active: active.type,
    screen: Array.from({ length: terminal.rows }, (_, i) =>
      active.getLine(active.baseY + i)?.translateToString(true)
    ),
  };
}

function managedFor(terminal: Terminal): ManagedTerminal {
  return {
    terminal: terminal as unknown as XtermTerminal,
    pendingRestoreGeometry: undefined,
    searchAddon: null,
    restoreGeneration: 0,
  } as unknown as ManagedTerminal;
}

interface Scenario {
  cols: number;
  rows: number;
  scrollback?: number;
  /** Everything before the screen read (the fence). */
  before: string;
  /** Rows the host and the continuous pane shrink to once `before` is written. */
  rowsAfter?: number;
  /** Reaches the host and the pane after the fence, before the history read. */
  beforeRead?: string;
  /** Reaches the pane after the history read, before its rows are filled. */
  beforeFill?: string;
  /** Reaches the pane once the backfill is done. */
  after?: string;
  /** Runs against the pane after the history read, before its rows are filled. */
  meddle?: (pane: Terminal) => void | Promise<void>;
  viewCached?: () => boolean;
  /** Runs against the pane once its rows are reserved, before the backfill starts. */
  reserved?: (managed: ManagedTerminal) => void;
  /** The pane parses `beforeRead` only once the backfill is done. */
  paneLags?: boolean;
  /** Runs against the host after its `beforeRead`, before it reads the rows. */
  hostMeddle?: (host: Terminal) => void;
}

async function runScenario(scenario: Scenario): Promise<{
  outcome: HistoryBackfillOutcome;
  pane: Terminal;
  continuous: Terminal;
  managed: ManagedTerminal;
}> {
  const { cols, scrollback = 1000 } = scenario;
  const rows = scenario.rowsAfter ?? scenario.rows;
  const beforeRead = scenario.beforeRead ?? "";
  const beforeFill = scenario.beforeFill ?? "";
  const after = scenario.after ?? "";

  const continuous = mirror(cols, scenario.rows, scrollback);
  await write(continuous.terminal, scenario.before);
  continuous.terminal.resize(cols, rows);
  await write(continuous.terminal, beforeRead + beforeFill + after);

  const host = mirror(cols, scenario.rows, scrollback);
  await write(host.terminal, scenario.before);
  host.terminal.resize(cols, rows);
  const marks = new HistoryMarks();
  const data = host.serialize.serialize({ scrollback: 0 });
  const historyMark = marks.mark(host.terminal);
  expect(historyMark, "the host marked the rows above its screen").not.toBeNull();
  const snapshot: SerializedTerminalSnapshot = { data, cols, rows, historyMark: historyMark! };

  const pane = mirror(cols, rows, scrollback);
  await write(pane.terminal, data);
  const managed = managedFor(pane.terminal);
  let readHistory = false;
  let filled = false;
  const controller = new TerminalHistoryBackfillController({
    getInstance: () => managed,
    readHistory: async (_id, token) => {
      await write(host.terminal, beforeRead);
      scenario.hostMeddle?.(host.terminal);
      readHistory = true;
      return marks.read(host.terminal, host.serialize, token);
    },
    createParser: async (_live, grid) =>
      new Terminal({ ...grid, allowProposedApi: true }) as unknown as XtermTerminal,
    isViewCached: () => scenario.viewCached?.() ?? false,
    yieldToUI: async () => {
      // Live output and typing land between parse slices, as in the renderer.
      if (readHistory && !filled) {
        filled = true;
        await write(pane.terminal, beforeFill);
        await scenario.meddle?.(pane.terminal);
      }
    },
  });
  controller.reserve(managed, snapshot);
  expect(managed.historyBackfill, "the pane reserved rows for its history").toBeDefined();
  scenario.reserved?.(managed);
  if (!scenario.paneLags) await write(pane.terminal, beforeRead);
  const outcome = await controller.run("t", managed);
  if (scenario.paneLags) await write(pane.terminal, beforeRead);
  if (!filled) {
    await write(pane.terminal, beforeFill);
    await scenario.meddle?.(pane.terminal);
  }
  await write(pane.terminal, after);
  await write(host.terminal, after);
  return { outcome, pane: pane.terminal, continuous: continuous.terminal, managed };
}

function lines(count: number, label: string, wrapEvery = 0, width = 0): string {
  let out = "";
  for (let i = 0; i < count; i++) {
    const long = wrapEvery > 0 && i % wrapEvery === 0;
    out += `${label}${i}${long ? "-" + "x".repeat(width) : ""}\r\n`;
  }
  return out;
}

describe("TerminalHistoryBackfillController", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fills a streaming pane's history behind its screen as a continuous pane holds it", async () => {
    const { outcome, pane, continuous, managed } = await runScenario({
      cols: 12,
      rows: 4,
      before: lines(40, "old", 5, 20),
      beforeRead: lines(3, "mid", 2, 14),
      beforeFill: lines(6, "late", 3, 13) + "\x1b[31mred\x1b[0m",
      after: "\r\nlast",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
    expect(managed.historyBackfill).toBeUndefined();
  });

  it("never resets the pane or holds the output written while history is read", async () => {
    let paneWritesDuringRead = 0;
    const { outcome, pane, continuous } = await runScenario({
      cols: 20,
      rows: 5,
      before: lines(30, "h"),
      beforeFill: lines(4, "echo"),
      meddle: (terminal) => {
        // Output written mid-backfill is already on the pane's screen.
        paneWritesDuringRead = state(terminal).screen.filter((row) =>
          row?.startsWith("echo")
        ).length;
      },
    });
    expect(outcome).toBe("filled");
    expect(paneWritesDuringRead).toBe(4);
    expect(state(pane)).toEqual(state(continuous));
  });

  it("matches a full ring, where scrolling no longer moves a saved cursor's row", async () => {
    // With the ring full a scroll recycles its oldest row and leaves the base
    // where it is, so DECRC lands on another row than in a ring with room.
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 3,
      scrollback: 2,
      before: "P\r\nQ\r\nS\r\nT\r\nU",
      beforeRead: "\x1b7\r\nV\x1b8!",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("lines the rows up from the newest when the host's full ring evicted one before the pane did", async () => {
    // The host's ring evicted P before its read; the pane evicts its own
    // reserved row for P only once it parses the same output. Dropping it
    // sooner would leave the pane's ring a slot short of full, and its DECRC
    // would land on another row.
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 3,
      scrollback: 2,
      before: "P\r\nQ\r\nS\r\nT\r\nU",
      beforeRead: "\x1b7\r\nV\x1b8!",
      paneLags: true,
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("leaves blank the rows the host dropped on its own, keeping the pane's ring as full", async () => {
    // A host that shrinks its mirror's scrollback loses its oldest rows with
    // no output the pane will ever see.
    const { outcome, pane, continuous } = await runScenario({
      cols: 8,
      rows: 3,
      scrollback: 8,
      before: lines(12, "g"),
      hostMeddle: (host) => {
        host.options.scrollback = 5;
      },
      after: "\x1b7\r\nnext\x1b8!",
    });
    expect(outcome).toBe("filled");
    const got = state(pane);
    const want = state(continuous);
    expect({ ...got, rows: undefined }).toEqual({ ...want, rows: undefined });
    expect(got.rows.length).toBe(want.rows.length);
    const blank = got.rows.findIndex((row) => row.trim() !== "");
    expect(blank).toBeGreaterThan(0);
    expect(got.rows.slice(blank)).toEqual(want.rows.slice(blank));
  });

  it("keeps history a full ring evicted while it was read out of the pane", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 10,
      rows: 3,
      scrollback: 20,
      before: lines(30, "a"),
      beforeFill: lines(12, "b"),
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("does not bring back history a scrollback clear dropped after the read", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 2,
      before: "P\r\nS\r\nT",
      beforeFill: "\x1b[3J",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
    expect(state(pane).rows).not.toContain(" P");
  });

  it("does not bring back history a scrollback clear dropped before the read", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "p"),
      beforeRead: "\x1b[3J",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  for (const when of ["beforeRead", "beforeFill"] as const) {
    it(`leaves nothing to fill once a reset replaced the reserved rows' buffer (${when})`, async () => {
      const { outcome, pane, continuous } = await runScenario({
        cols: 8,
        rows: 3,
        before: lines(10, "z"),
        [when]: "\x1bcfresh\r\n",
        after: "next",
      });
      expect(outcome).toBe("filled");
      expect(state(pane)).toEqual(state(continuous));
    });
  }

  it("repairs a wrapped row the serializer rebuilds by moving back up", async () => {
    // SerializeAddon pads a wrapped row and erases the padding from the row
    // below, which only works when the parser has the rows to move into.
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 3,
      before: "abcdefg\x1b[1;4H\x1b[K\x1b[2;2H\r\nX\r\nY\r\nZ",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("repairs a wrapped row on a one-row grid, where the serializer has no row to move up into", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 2,
      before: "abcdefg\x1b[1;4H\x1b[K\x1b[2;2H\r\nX\r\nY",
      rowsAfter: 1,
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("joins the screen's first row to the history row it continues", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 6,
      rows: 3,
      before: "old\r\nabcdefghijklmnopqr\r\nz",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("marks the oldest row wrapped when the ring evicted the start of its line", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 4,
      rows: 2,
      scrollback: 2,
      before: "aaaabbbbccccddddeeee",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
    expect(state(pane).rows[0]).toBe("~bbbb");
  });

  it("fills normal-buffer history behind an alternate-screen program without touching it", async () => {
    const { outcome, pane, continuous } = await runScenario({
      cols: 10,
      rows: 3,
      before: lines(12, "sh") + "\x1b[?1049h\x1b[Hmenu",
      beforeFill: "\x1b[2;1Hitem",
      after: "\x1b[?1049lback",
    });
    expect(outcome).toBe("filled");
    expect(state(pane)).toEqual(state(continuous));
  });

  it("gives a resize before the fill up for a full restore and drops the reserved rows", async () => {
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "r"),
      meddle: (terminal) => terminal.resize(12, 3),
    });
    expect(outcome).toBe("restore");
    const rows = state(pane).rows;
    expect(rows.slice(0, rows.length - 3).some((row) => row.trim() === "")).toBe(false);
  });

  it("leaves the screen whole when a taller grid pulled reserved rows down into it", async () => {
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "t"),
      reserved: (managed) => managed.terminal.resize(8, 5),
    });
    expect(outcome).toBe("restore");
    // The two reserved rows the grid pulled down stay blank on screen until
    // the full restore replaces them.
    expect(normalOf(pane).ybase).toBe(0);
    expect(state(pane).screen).toEqual(["", "", "t8", "t9", ""]);
  });

  it("restores in full when a line edit removed reserved rows a taller grid pulled on screen", async () => {
    // Deleting the newest reserved row disposes its marker, which must not
    // read as history trimmed away.
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "d"),
      reserved: (managed) => managed.terminal.resize(8, 5),
      beforeRead: "\x1b[2;1H\x1b[M",
    });
    expect(outcome).toBe("restore");
    // Left for the full restore's reset: nothing says how many remain.
    const normal = normalOf(pane);
    expect(normal.lines.length - normal.ybase).toBe(pane.rows);
  });

  it("leaves nothing to fill after a local clear, even on a resized pane", async () => {
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "e"),
      meddle: (terminal) => {
        terminal.resize(8, 5);
        terminal.clear();
      },
    });
    // A full restore would bring back the history the clear removed.
    expect(outcome).toBe("filled");
    expect(state(pane).rows.some((row) => /e\d/.test(row))).toBe(false);
  });

  it("counts a showing search's matches again once the rows are filled", async () => {
    const updateMatches = vi.fn();
    const { outcome } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "q"),
      reserved: (managed) => {
        managed.searchAddon = {
          _updateMatches: updateMatches,
        } as unknown as ManagedTerminal["searchAddon"];
      },
    });
    expect(outcome).toBe("filled");
    expect(updateMatches).toHaveBeenCalledTimes(1);
  });

  it("lets output follow again once dropped rows took a reader's scroll position", async () => {
    let cached = false;
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "u"),
      viewCached: () => cached,
      reserved: (managed) => managed.terminal.scrollLines(-4),
      meddle: () => {
        cached = true;
      },
    });
    expect(outcome).toBe("cancelled");
    await write(pane, lines(6, "new"));
    expect(pane.buffer.active.viewportY).toBe(pane.buffer.active.baseY);
  });

  it("leaves nothing to fill after a local clear", async () => {
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "c"),
      meddle: (terminal) => terminal.clear(),
    });
    expect(outcome).toBe("filled");
    expect(state(pane).rows.some((row) => /c\d/.test(row))).toBe(false);
  });

  it("fills nothing once a browser clear has disposed the reserved rows' marker", async () => {
    // The browser build's clear() disposes every marker in place, without
    // the trim the headless build reports.
    const { outcome, pane } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "m"),
      meddle: (terminal) =>
        (
          terminal as unknown as { _core: { buffers: { normal: { clearAllMarkers(): void } } } }
        )._core.buffers.normal.clearAllMarkers(),
    });
    expect(outcome).toBe("filled");
    const rows = state(pane).rows;
    // Above the three screen rows: only the reserved rows, none of them filled.
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.slice(0, rows.length - 3).every((row) => row.trim() === "")).toBe(true);
  });

  it("stops when the view is cached again, dropping its reserved rows", async () => {
    let cached = false;
    const { outcome, pane, managed } = await runScenario({
      cols: 8,
      rows: 3,
      before: lines(10, "k"),
      viewCached: () => cached,
      meddle: () => {
        cached = true;
      },
    });
    expect(outcome).toBe("cancelled");
    expect(managed.historyBackfill).toBeUndefined();
    expect(normalOf(pane).ybase).toBe(0);
  });

  describe("the search addon's row cache", () => {
    interface LineCache {
      initLinesCache(): void;
      setLineInCache(row: number, entry: unknown): void;
      getLineFromCache(row: number): unknown;
    }
    const cacheOf = (managed: ManagedTerminal): LineCache =>
      (managed.searchAddon as unknown as { _lineCache: { value: LineCache } })._lineCache.value;

    /** A search ran over the blank reserved rows and cached what it read. */
    function searched(managed: ManagedTerminal): void {
      const search = new SearchAddon();
      managed.terminal.loadAddon(search);
      managed.searchAddon = search as unknown as ManagedTerminal["searchAddon"];
      cacheOf(managed).initLinesCache();
      cacheOf(managed).setLineInCache(0, ["", [0]]);
    }

    it("is cleared once the reserved rows are filled", async () => {
      const { outcome, managed } = await runScenario({
        cols: 10,
        rows: 3,
        before: lines(12, "s"),
        reserved: searched,
      });
      expect(outcome).toBe("filled");
      expect(cacheOf(managed).getLineFromCache(0)).toBeUndefined();
    });

    it("is cleared when unfilled reserved rows are dropped", async () => {
      let cached = false;
      const { outcome, managed } = await runScenario({
        cols: 10,
        rows: 3,
        before: lines(12, "s"),
        viewCached: () => cached,
        reserved: searched,
        meddle: () => {
          cached = true;
        },
      });
      expect(outcome).toBe("cancelled");
      expect(cacheOf(managed).getLineFromCache(0)).toBeUndefined();
    });
  });

  it("drops its reserved rows when released, carrying a saved cursor with them", async () => {
    const pane = mirror(8, 3);
    await write(pane.terminal, "a\r\nb\r\nc");
    const managed = managedFor(pane.terminal);
    const controller = new TerminalHistoryBackfillController({
      getInstance: () => managed,
      readHistory: vi.fn(),
      createParser: vi.fn(),
      isViewCached: () => false,
    });
    controller.reserve(managed, {
      data: "",
      cols: 8,
      rows: 3,
      historyMark: { token: 1, lines: 4 },
    });
    await write(pane.terminal, "\x1b[2;2H\x1b7\x1b[3;1H");
    controller.release(managed);
    expect(managed.historyBackfill).toBeUndefined();
    expect(normalOf(pane.terminal).ybase).toBe(0);
    await write(pane.terminal, "\x1b8!");
    expect(state(pane.terminal).screen).toEqual(["a", "b!", "c"]);
  });

  describe("a search waiting on the fill", () => {
    async function pending() {
      const pane = mirror(8, 3);
      await write(pane.terminal, "screen");
      const managed = managedFor(pane.terminal);
      let answer: (history: SerializedTerminalSnapshot | null) => void = () => {};
      const controller = new TerminalHistoryBackfillController({
        getInstance: () => managed,
        readHistory: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
        createParser: async (_live, grid) =>
          new Terminal({ ...grid, allowProposedApi: true }) as unknown as XtermTerminal,
        isViewCached: () => false,
        // Never times out on its own.
        wait: () => new Promise(() => {}),
      });
      controller.reserve(managed, {
        data: "",
        cols: 8,
        rows: 3,
        historyMark: { token: 1, lines: 1 },
      });
      return {
        pane,
        managed,
        controller,
        answer: (h: SerializedTerminalSnapshot | null) => answer(h),
      };
    }

    it("goes ahead once the reserved rows hold their history", async () => {
      const { pane, managed, controller, answer } = await pending();
      let searched = false;
      void controller.whenSettled(managed, 1000).then(() => {
        searched = true;
      });
      const running = controller.run("t", managed);
      await Promise.resolve();
      expect(searched).toBe(false);
      answer({ data: "old", cols: 8, rows: 3, historyLines: 1 });
      await expect(running).resolves.toBe("filled");
      await Promise.resolve();
      expect(searched).toBe(true);
      expect(state(pane.terminal).rows[0]).toBe(" old");
    });

    it("goes ahead once the fill is given up", async () => {
      const { managed, controller } = await pending();
      let searched = false;
      void controller.whenSettled(managed, 1000).then(() => {
        searched = true;
      });
      controller.cancel(managed);
      await Promise.resolve();
      await Promise.resolve();
      expect(searched).toBe(true);
    });
  });

  it("reserves nothing when a corrective resize is still to come", () => {
    const pane = mirror(8, 3);
    const managed = managedFor(pane.terminal);
    managed.pendingRestoreGeometry = { cols: 10, rows: 3 };
    const controller = new TerminalHistoryBackfillController({
      getInstance: () => managed,
      readHistory: vi.fn(),
      createParser: vi.fn(),
      isViewCached: () => false,
    });
    controller.reserve(managed, {
      data: "",
      cols: 8,
      rows: 3,
      historyMark: { token: 1, lines: 5 },
    });
    expect(managed.historyBackfill).toBeUndefined();
    expect(normalOf(pane.terminal).ybase).toBe(0);
  });

  it("leaves nothing to fill when a local clear came before a read the host refused", async () => {
    const pane = mirror(8, 3);
    await write(pane.terminal, "screen");
    const managed = managedFor(pane.terminal);
    const controller = new TerminalHistoryBackfillController({
      getInstance: () => managed,
      readHistory: async () => {
        pane.terminal.clear();
        return null;
      },
      createParser: vi.fn(),
      isViewCached: () => false,
    });
    controller.reserve(managed, {
      data: "",
      cols: 8,
      rows: 3,
      historyMark: { token: 1, lines: 4 },
    });
    await expect(controller.run("t", managed)).resolves.toBe("filled");
  });

  it("gives the rows up to a newer restore that started while they were read", async () => {
    const pane = mirror(8, 3);
    await write(pane.terminal, "screen");
    const managed = managedFor(pane.terminal);
    const readHistory = vi.fn(async () => {
      managed.restoreGeneration++;
      return { data: "old\r\n", cols: 8, rows: 3, historyLines: 1 };
    });
    const createParser = vi.fn();
    const controller = new TerminalHistoryBackfillController({
      getInstance: () => managed,
      readHistory,
      createParser,
      isViewCached: () => false,
    });
    controller.reserve(managed, {
      data: "",
      cols: 8,
      rows: 3,
      historyMark: { token: 1, lines: 1 },
    });
    await expect(controller.run("t", managed)).resolves.toBe("cancelled");
    expect(createParser).not.toHaveBeenCalled();
  });

  it("restores in full when the host can no longer say which rows the screen left out", async () => {
    const pane = mirror(8, 3);
    await write(pane.terminal, "screen");
    const managed = managedFor(pane.terminal);
    const controller = new TerminalHistoryBackfillController({
      getInstance: () => managed,
      readHistory: async () => null,
      createParser: vi.fn(),
      isViewCached: () => false,
    });
    controller.reserve(managed, {
      data: "",
      cols: 8,
      rows: 3,
      historyMark: { token: 1, lines: 4 },
    });
    expect(normalOf(pane.terminal).ybase).toBe(4);
    await expect(controller.run("t", managed)).resolves.toBe("restore");
    expect(normalOf(pane.terminal).ybase).toBe(0);
    expect(state(pane.terminal).screen[0]).toBe("screen");
  });
});
