import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import headless, { type Terminal as HeadlessTerminal } from "@xterm/headless";
import serialize from "@xterm/addon-serialize";
import {
  RESTORE_PARSER_RESET_PREAMBLE,
  SESSION_SNAPSHOT_MAX_BYTES,
  getSessionPath,
  persistSessionSnapshotAsync,
  persistSessionSnapshotSync,
  mirrorNeedsResize,
  mirrorParkedOffGrid,
  resizeMirror,
  restoreSessionFromFile,
  readSessionRestore,
  applySessionRestore,
  deleteSessionFile,
  evictSessionFiles,
  writeHibernatedMarker,
  readAndDeleteHibernatedMarker,
  getHibernatedMarkerPath,
  claimSessionWrite,
  flushPendingSessionWritesSync,
  releaseSessionWrite,
  setSessionPersistSuppressed,
} from "../terminalSessionPersistence.js";
import {
  DECISIONS_DEPLOY_TERMINAL_PREFIX,
  DECISIONS_REMOVE_TERMINAL_PREFIX,
} from "../../../../shared/config/terminalScreenPersistence.js";
import { HOST_THROWAWAY_TERMINAL_PREFIX } from "../../../../shared/config/hostThrowaway.js";

// Pass-through by default. A test fails the sync writer before its rename
// (a full disk), or lets the rename land and then throws, the way a failed
// parent-directory fsync does.
const syncWriter = vi.hoisted(() => ({
  beforeWrite: null as null | (() => void),
  afterWrite: null as null | (() => void),
}));
// Every async read of a session file, a one-shot failure for one path, and a
// one-shot hold on the next directory sync of a given directory. `afterStat`
// runs once, after the first stat of one path has its answer; `unlinkFault`
// fails every unlink of one path until cleared.
const sessionReads = vi.hoisted(() => {
  const state = {
    paths: [] as string[],
    fault: null as null | { path: string; code: string },
    dirSyncHold: null as null | { dir: string; until: Promise<void>; reached: () => void },
    afterStat: null as null | { path: string; run: () => Promise<void> },
    unlinkFault: null as null | { path: string; code: string },
  };
  const wrap = (actual: typeof import("node:fs/promises")) => ({
    ...actual,
    default: actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      const [target] = args;
      if (typeof target === "string") state.paths.push(target);
      const fault = state.fault;
      if (fault && fault.path === target) {
        state.fault = null;
        return Promise.reject(Object.assign(new Error(fault.code), { code: fault.code }));
      }
      return actual.readFile(...args);
    },
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const fault = state.unlinkFault;
      if (fault && fault.path === args[0]) {
        throw Object.assign(new Error(fault.code), { code: fault.code });
      }
      return actual.unlink(...args);
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const [target] = args;
      const result = await actual.stat(...args);
      const hook = state.afterStat;
      if (hook && hook.path === target) {
        state.afterStat = null;
        await hook.run();
      }
      return result;
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const hold = state.dirSyncHold;
      if (hold && hold.dir === args[0]) {
        state.dirSyncHold = null;
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          hold.reached();
          await hold.until;
          return sync();
        };
      }
      return handle;
    },
  });
  return Object.assign(state, { wrap });
});
// utils/fs.ts imports the bare specifier; this module the node: one.
vi.mock("node:fs/promises", async (importOriginal) =>
  sessionReads.wrap(await importOriginal<typeof import("node:fs/promises")>())
);
vi.mock("fs/promises", async (importOriginal) =>
  sessionReads.wrap(await importOriginal<typeof import("node:fs/promises")>())
);

// The options each async atomic write was given, by destination.
const asyncWrites = vi.hoisted(() => [] as Array<{ path: string; durable: unknown }>);

// Records the shutdown flush of background writes, passing through to the real fs.
const shutdownFlush = vi.hoisted(() => ({
  files: [] as string[],
  // The file each directory sync was asked to cover.
  dirs: [] as string[],
}));
vi.mock("../../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/fs.js")>();
  return {
    ...actual,
    resilientAtomicWriteFileSync: (
      ...args: Parameters<typeof actual.resilientAtomicWriteFileSync>
    ) => {
      syncWriter.beforeWrite?.();
      actual.resilientAtomicWriteFileSync(...args);
      syncWriter.afterWrite?.();
    },
    resilientAtomicWriteFile: (...args: Parameters<typeof actual.resilientAtomicWriteFile>) => {
      asyncWrites.push({ path: args[0], durable: args[3]?.durable });
      return actual.resilientAtomicWriteFile(...args);
    },
    syncFileSync: (filePath: string) => {
      shutdownFlush.files.push(filePath);
      return actual.syncFileSync(filePath);
    },
    syncParentDirectorySync: (filePath: string) => {
      shutdownFlush.dirs.push(filePath);
      actual.syncParentDirectorySync(filePath);
    },
  };
});

const { Terminal } = headless;
const { SerializeAddon } = serialize;

function createMockHeadless(bufferType: "normal" | "alternate" = "normal", cols = 80, rows = 24) {
  let currentType = bufferType;
  let markerLine = 0;
  const pendingWriteCallbacks: Array<() => void> = [];
  const writeFn = vi.fn().mockImplementation((data: string, callback?: () => void) => {
    if (data === "\x1b[?1049l") currentType = "normal";
    const newlines = (data.match(/\r\n/g) || []).length;
    markerLine += newlines;
    if (callback) pendingWriteCallbacks.push(callback);
  });
  const headless = {
    cols,
    rows,
    options: { reflowCursorLine: false } as { reflowCursorLine?: boolean },
    resize: vi.fn().mockImplementation((nextCols: number, nextRows: number) => {
      headless.cols = nextCols;
      headless.rows = nextRows;
    }),
    write: writeFn,
    buffer: {
      get active() {
        return { type: currentType, length: 100 };
      },
      normal: { baseY: 0, cursorY: 0, length: 100 },
    },
    registerMarker: vi.fn().mockImplementation(() => ({
      line: markerLine,
      dispose: vi.fn(),
    })),
    /**
     * Drain the queued write callbacks the way xterm's parser would, then let
     * the microtask the restore defers its reflow into actually run.
     */
    drainWrites: async () => {
      const callbacks = pendingWriteCallbacks.splice(0, pendingWriteCallbacks.length);
      callbacks.forEach((cb) => cb());
      await Promise.resolve();
      await Promise.resolve();
    },
  };
  return headless;
}

describe("terminalSessionPersistence", () => {
  let userDataDir: string;
  const previousUserData = process.env.DAINTREE_USER_DATA;

  beforeEach(async () => {
    userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "daintree-session-persist-"));
    process.env.DAINTREE_USER_DATA = userDataDir;
  });

  afterEach(async () => {
    process.env.DAINTREE_USER_DATA = previousUserData;
    await fsp.rm(userDataDir, { recursive: true, force: true });
  });

  it("rejects traversal-style terminal IDs when building session path", () => {
    expect(getSessionPath("../escape")).toBeNull();
    expect(getSessionPath("nested/term")).toBeNull();
    expect(getSessionPath("nested\\term")).toBeNull();
    expect(getSessionPath("/absolute")).toBeNull();
    expect(getSessionPath("")).toBeNull();
  });

  it("does not persist snapshots larger than max bytes and warns", async () => {
    const oversized = "x".repeat(SESSION_SNAPSHOT_MAX_BYTES + 1);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    persistSessionSnapshotSync("term-sync", { data: oversized, cols: 80, rows: 24 });
    await persistSessionSnapshotAsync("term-async", { data: oversized, cols: 80, rows: 24 });

    const syncPath = path.join(userDataDir, "terminal-sessions", "term-sync.restore");
    const asyncPath = path.join(userDataDir, "terminal-sessions", "term-async.restore");
    expect(fs.existsSync(syncPath)).toBe(false);
    expect(fs.existsSync(asyncPath)).toBe(false);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0][0]).toMatch(/term-sync/);
    expect(warnSpy.mock.calls[0][0]).toMatch(/exceeds cap/);
    expect(warnSpy.mock.calls[1][0]).toMatch(/term-async/);

    warnSpy.mockRestore();
  });

  it.each([
    ["a relay deploy", `${DECISIONS_DEPLOY_TERMINAL_PREFIX}1`],
    ["a relay removal", `${DECISIONS_REMOVE_TERMINAL_PREFIX}1`],
    ["a throwaway run", `${HOST_THROWAWAY_TERMINAL_PREFIX}1`],
  ])("never writes %s's screen, by either writer", async (_label, id) => {
    const screen = { data: "  Claim secret  0123456789abcdef0123456789abcdef", cols: 80, rows: 24 };
    const sessionDir = path.join(userDataDir, "terminal-sessions");

    persistSessionSnapshotSync(id, screen);
    await persistSessionSnapshotAsync(id, screen);
    // Not even the directory: the gate runs before any filesystem work.
    expect(fs.existsSync(sessionDir)).toBe(false);

    persistSessionSnapshotSync("term-ordinary", screen);
    expect(fs.readdirSync(sessionDir)).toEqual(["term-ordinary.restore"]);
  });

  // chmod is a POSIX no-op on Windows, so the mode-bit assertions only run there.
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("writes the session directory, snapshots, and marker owner-only", async () => {
    persistSessionSnapshotSync("term-perm-sync", { data: "sync payload", cols: 80, rows: 24 });
    await persistSessionSnapshotAsync("term-perm-async", {
      data: "async payload",
      cols: 80,
      rows: 24,
    });
    await writeHibernatedMarker("term-perm-sync");

    const sessionDir = path.join(userDataDir, "terminal-sessions");
    expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(sessionDir, "term-perm-sync.restore")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(sessionDir, "term-perm-async.restore")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(getHibernatedMarkerPath("term-perm-sync")!).mode & 0o777).toBe(0o600);
  });

  posixIt("tightens a pre-existing world-readable session directory (async path)", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.chmodSync(sessionDir, 0o755);

    await persistSessionSnapshotAsync("term-upgrade", { data: "payload", cols: 80, rows: 24 });

    expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);
  });

  posixIt("tightens a pre-existing world-readable session directory (sync path)", () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.chmodSync(sessionDir, 0o755);

    persistSessionSnapshotSync("term-upgrade-sync", { data: "payload", cols: 80, rows: 24 });

    expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);
  });

  it("persists and restores snapshots via the atomic write helpers", async () => {
    persistSessionSnapshotSync("term-rt-sync", { data: "sync payload", cols: 80, rows: 24 });
    await persistSessionSnapshotAsync("term-rt-async", {
      data: "async payload",
      cols: 132,
      rows: 43,
    });

    const sessionDir = path.join(userDataDir, "terminal-sessions");
    const syncPath = path.join(sessionDir, "term-rt-sync.restore");
    const asyncPath = path.join(sessionDir, "term-rt-async.restore");

    // The capture grid rides in the header so replay can size to it (#11552).
    expect(fs.readFileSync(syncPath, "utf8")).toBe("DAINTREE_SESSION_v2\n80x24\nsync payload");
    expect(fs.readFileSync(asyncPath, "utf8")).toBe("DAINTREE_SESSION_v2\n132x43\nasync payload");

    // The atomic helpers must not leave temp files behind
    const stragglers = fs.readdirSync(sessionDir).filter((name) => name.endsWith(".tmp"));
    expect(stragglers).toEqual([]);

    const headless = createMockHeadless();
    const result = restoreSessionFromFile(headless as never, "term-rt-sync");
    expect(result.restored).toBe(true);
    // Parser-reset preamble must precede the serialized content so leaked modes
    // from a prior session (mouse/paste/focus/Kitty/cursor) get cleared first.
    expect(headless.write).toHaveBeenNthCalledWith(1, RESTORE_PARSER_RESET_PREAMBLE);
    expect(headless.write).toHaveBeenNthCalledWith(2, "sync payload");
  });

  it("rejects a future schema version header", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const futurePath = path.join(sessionDir, "term-future.restore");
    await fsp.writeFile(futurePath, "DAINTREE_SESSION_v9\ncontent", "utf8");

    const headless = createMockHeadless();
    const result = restoreSessionFromFile(headless as never, "term-future");

    expect(result.restored).toBe(false);
    expect(headless.write).not.toHaveBeenCalled();
  });

  it("rejects a truncated header prefix", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const truncatedPath = path.join(sessionDir, "term-truncated.restore");
    await fsp.writeFile(truncatedPath, "DAINTREE_SES", "utf8");

    const headless = createMockHeadless();
    const result = restoreSessionFromFile(headless as never, "term-truncated");

    expect(result.restored).toBe(false);
    expect(headless.write).not.toHaveBeenCalled();
  });

  describe("capture-geometry round-trip (#11552)", () => {
    // A session file is replayed into a mirror built at the NEW spawn size, so
    // the width the payload was written at has to travel with it. Without that,
    // SerializeAddon's wrap encoding decodes against the wrong grid and commits
    // broken line breaks into the buffer before any output has even arrived.
    async function writeSessionFile(id: string, contents: string): Promise<void> {
      const sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
      await fsp.writeFile(path.join(sessionDir, `${id}.restore`), contents, "utf8");
    }

    it("replays at the capture grid and reflows back to the spawn grid", async () => {
      persistSessionSnapshotSync("term-geo", { data: "captured payload", cols: 80, rows: 24 });

      // The process respawned wider than the session was captured at.
      const headless = createMockHeadless("normal", 170, 40);
      const result = restoreSessionFromFile(headless as never, "term-geo");

      expect(result.restored).toBe(true);
      // Alignment must precede the writes: xterm parses asynchronously, so a
      // grid corrected afterwards would arrive too late to affect the layout.
      expect(headless.resize).toHaveBeenNthCalledWith(1, 80, 24);
      expect(headless.resize.mock.invocationCallOrder[0]).toBeLessThan(
        headless.write.mock.invocationCallOrder[0]
      );
      expect(headless.cols).toBe(80);

      // The reflow home is queued behind the replay, not fired eagerly.
      expect(headless.resize).toHaveBeenCalledTimes(1);
      await headless.drainWrites();
      expect(headless.resize).toHaveBeenNthCalledWith(2, 170, 40);
      expect(headless.cols).toBe(170);
      expect(headless.rows).toBe(40);
      expect(headless.options.reflowCursorLine).toBe(false);
    });

    it("writes no capture header for a grid no pane could have been showing", async () => {
      // A mirror that collapsed while hidden serializes at 2x1. Recording that
      // as the capture grid makes every later restore park a real xterm on it
      // (#12442), so the header is dropped and the file degrades to v1 — the
      // format that already means "replay verbatim". The payload is kept either
      // way: geometry and data are indivisible, so it cannot be relabelled with
      // a healthier grid.
      persistSessionSnapshotSync("term-geo-collapsed", { data: "payload", cols: 2, rows: 1 });

      // Read the bytes rather than only the replay behaviour: a reader that
      // salvages a poisoned header makes the round trip look correct even when
      // the WRITER is still emitting one, and the file outlives this process.
      const written = await fsp.readFile(
        path.join(userDataDir, "terminal-sessions", "term-geo-collapsed.restore"),
        "utf8"
      );
      expect(written).toBe("DAINTREE_SESSION_v1\npayload");
      expect(written).not.toContain("2x1");

      const headless = createMockHeadless("normal", 170, 40);
      const result = restoreSessionFromFile(headless as never, "term-geo-collapsed");
      await headless.drainWrites();

      expect(result.restored).toBe(true);
      expect(headless.write).toHaveBeenCalledWith("payload");
      expect(headless.resize).not.toHaveBeenCalled();
      expect(headless.cols).toBe(170);
      expect(headless.rows).toBe(40);
    });

    it("still records a capture header for the smallest workable grid", async () => {
      // The counterweight: the writer must drop the header only for a grid it
      // could not honestly describe. Degrading a valid small capture to v1 would
      // silently cost every such session its width alignment.
      persistSessionSnapshotSync("term-geo-small", { data: "small payload", cols: 20, rows: 5 });

      const written = await fsp.readFile(
        path.join(userDataDir, "terminal-sessions", "term-geo-small.restore"),
        "utf8"
      );
      expect(written).toBe("DAINTREE_SESSION_v2\n20x5\nsmall payload");

      const headless = createMockHeadless("normal", 170, 40);
      expect(restoreSessionFromFile(headless as never, "term-geo-small").restored).toBe(true);
      expect(headless.resize).toHaveBeenNthCalledWith(1, 20, 5);
      await headless.drainWrites();
      expect(headless.cols).toBe(170);
      expect(headless.rows).toBe(40);
    });

    it("leaves the grid alone when the spawn size matches the capture", async () => {
      persistSessionSnapshotSync("term-geo-same", { data: "payload", cols: 100, rows: 30 });

      const headless = createMockHeadless("normal", 100, 30);
      restoreSessionFromFile(headless as never, "term-geo-same");
      await headless.drainWrites();

      expect(headless.resize).not.toHaveBeenCalled();
    });

    it("replays a v1 file verbatim rather than dropping the session", async () => {
      await writeSessionFile("term-v1", "DAINTREE_SESSION_v1\nlegacy payload");

      const headless = createMockHeadless("normal", 170, 40);
      const result = restoreSessionFromFile(headless as never, "term-v1");
      await headless.drainWrites();

      expect(result.restored).toBe(true);
      expect(headless.write).toHaveBeenCalledWith("legacy payload");
      expect(headless.resize).not.toHaveBeenCalled();
    });

    it("replays a v2 file with an unusable geometry line instead of dropping it", async () => {
      // A grid we cannot read costs the ALIGNMENT, never the scrollback:
      // replaying unaligned is exactly what v1 did, while refusing the file
      // throws away a session the user can never get back.
      const cases: Record<string, string> = {
        "term-v2-garbage": "DAINTREE_SESSION_v2\nnot-a-grid\npayload",
        "term-v2-zero": "DAINTREE_SESSION_v2\n0x24\npayload",
        "term-v2-huge": "DAINTREE_SESSION_v2\n9999x9999\npayload",
        // The files #12442 left on disk: five of the reporter's seven snapshots
        // recorded a 2x1 capture grid. Honouring that header parks the mirror on
        // it at every restore, which is how the collapse outlived the panes.
        // Both axes, since a one-row mirror corrupts a frame just as a
        // two-column one does.
        "term-v2-collapsed": "DAINTREE_SESSION_v2\n2x1\npayload",
        "term-v2-one-row": "DAINTREE_SESSION_v2\n80x1\npayload",
      };
      for (const [id, contents] of Object.entries(cases)) {
        await writeSessionFile(id, contents);
        const headless = createMockHeadless("normal", 170, 40);
        expect(restoreSessionFromFile(headless as never, id).restored).toBe(true);
        expect(headless.write).toHaveBeenCalledWith("payload");
        await headless.drainWrites();
        expect(headless.resize).not.toHaveBeenCalled();
      }
    });

    it("rejects a v2 file whose preamble is truncated", async () => {
      // No newline anywhere after the version marker: the writer always emits a
      // geometry line, so there is no way to tell where a payload would start —
      // and at that length there is no payload to save either.
      await writeSessionFile("term-v2-missing", "DAINTREE_SESSION_v2\npayload-no-newline");

      const headless = createMockHeadless();
      expect(restoreSessionFromFile(headless as never, "term-v2-missing").restored).toBe(false);
      expect(headless.write).not.toHaveBeenCalled();
    });

    it.each([
      { label: "a grid too small for any pane", cols: 1, rows: 1 },
      { label: "the smallest grid a pane could be showing", cols: 20, rows: 5 },
      { label: "an ordinary grid", cols: 80, rows: 24 },
      { label: "the largest representable grid", cols: 2000, rows: 2000 },
      { label: "a grid past the representable bound", cols: 2001, rows: 24 },
      { label: "an absurd grid", cols: 12000, rows: 9000 },
    ])("round-trips a session written at $label", async ({ cols, rows }) => {
      // The writer must never emit a file its own reader refuses — that would
      // make a wide grid strictly WORSE than v1, which at least restored the
      // scrollback. Alignment is allowed to drop out; the session is not.
      const id = `term-rt-${cols}x${rows}`;
      persistSessionSnapshotSync(id, { data: `payload ${cols}x${rows}`, cols, rows });

      const headless = createMockHeadless("normal", 170, 40);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let restored: boolean;
      try {
        restored = restoreSessionFromFile(headless as never, id).restored;
      } finally {
        warn.mockRestore();
      }

      expect(restored).toBe(true);
      expect(headless.write).toHaveBeenCalledWith(`payload ${cols}x${rows}`);
      // The two ends agree on one bound, so a file we wrote never sends the
      // reader down its salvage path — a grid we cannot record is recorded as
      // absent rather than as a line the reader has to reject.
      expect(warn).not.toHaveBeenCalled();

      // Alignment happens only for a grid the format can carry; either way the
      // mirror ends up back on the grid it started from.
      await headless.drainWrites();
      expect(headless.cols).toBe(170);
      expect(headless.rows).toBe(40);
    });

    it("still exits the alternate screen when the replay was width-aligned", async () => {
      persistSessionSnapshotSync("term-geo-alt", { data: "alt payload", cols: 80, rows: 24 });

      const headless = createMockHeadless("alternate", 170, 40);
      const result = restoreSessionFromFile(headless as never, "term-geo-alt");
      await headless.drainWrites();

      expect(result.restored).toBe(true);
      expect(headless.write).toHaveBeenCalledWith("\x1b[?1049l");
      expect(headless.cols).toBe(170);
    });
  });

  /**
   * Real `@xterm/headless` buffers, because the thing under test is what the
   * grid does to cell data — a mock cannot show that.
   *
   * A replay parks the mirror at the snapshot's capture width, so for that
   * window `terminal.cols` describes the payload rather than the PTY. A resize
   * arriving inside it has to WIN: reverting to the grid pinned before it
   * arrived leaves the mirror on a size the PTY has already moved off, and
   * nothing re-syncs it — `TerminalProcess.resize` early-returns as soon as the
   * pty dims match, so the mirror stays stale until the next real resize.
   */
  describe("replay window vs. concurrent resize (#11552)", () => {
    const drain = (terminal: HeadlessTerminal): Promise<void> =>
      new Promise<void>((resolve) => terminal.write("", () => resolve()));

    it.each([10, 20])(
      "keeps restored history through ConPTY's first %i-row frame",
      async (rows) => {
        const id = `term-conpty-${rows}`;
        const marker = "PREVIOUS_SESSION_OUTPUT";
        persistSessionSnapshotSync(id, { data: marker, cols: 80, rows: 10 });
        const mirror = new Terminal({ cols: 80, rows, scrollback: 200, allowProposedApi: true });
        const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
        try {
          Object.defineProperty(process, "platform", { value: "win32" });
          expect(restoreSessionFromFile(mirror, id).restored).toBe(true);
        } finally {
          Object.defineProperty(process, "platform", platform);
        }
        try {
          await drain(mirror);
          const prompt = "PS C:\\repo> ";
          // ConPTY clears every row and homes its first prompt to its own empty console.
          mirror.write(
            `\x1b[?25l\x1b[H${"\x1b[K\r\n".repeat(rows - 1)}\x1b[K\x1b[H${prompt}\x1b[?25h`
          );
          await drain(mirror);
          const buffer = mirror.buffer.active;
          const text = Array.from(
            { length: buffer.length },
            (_, i) => buffer.getLine(i)?.translateToString(true) ?? ""
          ).join("\n");
          expect(text).toContain(marker);
          expect(text).toContain("Session restored");
          expect(buffer.getLine(buffer.baseY)?.translateToString(true)).toBe(prompt);
          expect([buffer.cursorX, buffer.cursorY]).toEqual([prompt.length, 0]);
        } finally {
          mirror.dispose();
        }
      }
    );

    // Written without a trailing newline so the cursor is parked inside a
    // wrapped group — where an agent leaves it between repaints.
    const WRAPPED_LINE = "Tip: press enter and the result will display beneath the input box";

    /** Rows the replayed payload occupies, stopping at the restore banner. */
    function payloadRows(terminal: HeadlessTerminal): string[] {
      const buffer = terminal.buffer.active;
      const rows: string[] = [];
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text.length === 0) continue;
        if (text.includes("───")) break;
        rows.push(`${line.isWrapped ? "W" : "H"}${text}`);
      }
      return rows;
    }

    async function captureAt(cols: number, rows: number, content: string) {
      const source = new Terminal({ cols, rows, scrollback: 200, allowProposedApi: true });
      const addon = new SerializeAddon();
      source.loadAddon(addon);
      await new Promise<void>((resolve) => source.write(content, () => resolve()));
      return { source, snapshot: { data: addon.serialize(), cols, rows } };
    }

    it("reflows to the resize that landed mid-replay, not to the pre-replay grid", async () => {
      const { source, snapshot } = await captureAt(40, 10, WRAPPED_LINE);
      persistSessionSnapshotSync("term-mid-resize", snapshot);

      const mirror = new Terminal({ cols: 100, rows: 10, scrollback: 200, allowProposedApi: true });
      expect(restoreSessionFromFile(mirror, "term-mid-resize").restored).toBe(true);
      // Parked at the capture width for as long as the payload is parsing.
      expect(mirror.cols).toBe(40);

      // The user resized the pane while the replay was still in flight. The
      // mirror must not move yet — the tail of the payload is still decoding
      // against the capture width.
      expect(resizeMirror(mirror, 132, 20)).toBe(false);
      expect([mirror.cols, mirror.rows]).toEqual([40, 10]);

      await drain(mirror);
      expect([mirror.cols, mirror.rows]).toEqual([132, 20]);

      // The window is closed, so the mirror tracks the PTY directly again.
      expect(resizeMirror(mirror, 90, 30)).toBe(true);
      expect([mirror.cols, mirror.rows]).toEqual([90, 30]);

      // And the payload survived both hops: identical to the capture buffer
      // simply reflowed to the same grid, which is what a replay owes.
      source.options.reflowCursorLine = true;
      source.resize(132, 20);
      source.resize(90, 30);
      source.options.reflowCursorLine = false;
      await drain(source);
      expect(payloadRows(mirror)).toEqual(payloadRows(source));
    });

    it("reports a stale parked target as needing a resize (#11719)", async () => {
      const { snapshot } = await captureAt(40, 10, WRAPPED_LINE);
      persistSessionSnapshotSync("term-parked-target", snapshot);

      const mirror = new Terminal({ cols: 100, rows: 10, scrollback: 200, allowProposedApi: true });
      expect(restoreSessionFromFile(mirror, "term-parked-target").restored).toBe(true);

      // Parked at the capture grid: the live grid is 40x10, but what the mirror
      // will actually end up on is the replay TARGET. A geometry check that
      // only compares the live grid would call this converged and skip the
      // re-assert, and the replay would then reflow to the stale target.
      resizeMirror(mirror, 132, 20);
      expect([mirror.cols, mirror.rows]).toEqual([40, 10]);
      expect(mirrorNeedsResize(mirror, 132, 20)).toBe(false);
      expect(mirrorNeedsResize(mirror, 90, 30)).toBe(true);
      // The live grid matching is not enough while a window is open.
      expect(mirrorNeedsResize(mirror, 40, 10)).toBe(true);

      await drain(mirror);
      // Window closed: the live grid is the answer again.
      expect(mirrorNeedsResize(mirror, 132, 20)).toBe(false);
      expect(mirrorNeedsResize(mirror, 132, 21)).toBe(true);
      expect(mirrorNeedsResize(mirror, 133, 20)).toBe(true);
    });

    it("reports the parked grid until the closing resize applies (#18364)", async () => {
      const { snapshot } = await captureAt(40, 10, WRAPPED_LINE);
      persistSessionSnapshotSync("term-parked-closing", snapshot);
      const mirror = new Terminal({ cols: 100, rows: 10, scrollback: 200, allowProposedApi: true });
      try {
        expect(restoreSessionFromFile(mirror, "term-parked-closing").restored).toBe(true);
        expect(mirrorParkedOffGrid(mirror)).toBe(true);

        // xterm parses the writes still queued before a resize applies, so live
        // output can reach the parser inside the closing resize.
        const parkedDuringResize: boolean[] = [];
        const resize = mirror.resize.bind(mirror);
        mirror.resize = (cols: number, rows: number) => {
          parkedDuringResize.push(mirrorParkedOffGrid(mirror));
          resize(cols, rows);
        };
        await drain(mirror);

        expect(parkedDuringResize).toEqual([true]);
        expect([mirror.cols, mirror.rows]).toEqual([100, 10]);
        expect(mirrorParkedOffGrid(mirror)).toBe(false);
      } finally {
        mirror.dispose();
      }
    });

    it("applies a resize immediately once no replay is in flight", async () => {
      const mirror = new Terminal({ cols: 100, rows: 10, scrollback: 200, allowProposedApi: true });
      expect(resizeMirror(mirror, 120, 30)).toBe(true);
      expect([mirror.cols, mirror.rows]).toEqual([120, 30]);

      // A restore that finds no file must not leave a window behind either.
      expect(restoreSessionFromFile(mirror, "term-never-persisted").restored).toBe(false);
      expect(resizeMirror(mirror, 60, 15)).toBe(true);
      expect([mirror.cols, mirror.rows]).toEqual([60, 15]);
    });
  });

  it("restores empty file as empty content", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const emptyPath = path.join(sessionDir, "term-empty.restore");
    await fsp.writeFile(emptyPath, "", "utf8");

    const headless = createMockHeadless();
    const result = restoreSessionFromFile(headless as never, "term-empty");

    expect(result.restored).toBe(true);
    expect(headless.write).toHaveBeenCalledWith("");
  });

  it("restores valid snapshot and injects separator banner", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const validPath = path.join(sessionDir, "term-valid.restore");
    await fsp.writeFile(validPath, "hello world", "utf8");

    const headless = createMockHeadless();
    const result = restoreSessionFromFile(headless as never, "term-valid");

    expect(result.restored).toBe(true);
    expect(result.bannerStartMarker).not.toBeNull();
    expect(result.bannerEndMarker).not.toBeNull();

    expect(headless.write).toHaveBeenCalledWith("hello world");
    const bannerCall = headless.write.mock.calls.find((c: string[]) =>
      c[0].includes("Session restored")
    );
    expect(bannerCall).toBeDefined();

    // Start marker should be on the banner row (after the \r\n separator),
    // not on the last historical content line
    expect(result.bannerStartMarker!.line).toBeGreaterThan(0);
    expect(result.bannerEndMarker!.line).toBeGreaterThan(result.bannerStartMarker!.line);
  });

  it("ignores oversized snapshots and warns without restoring", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const hugePath = path.join(sessionDir, "term-huge.restore");
    await fsp.writeFile(hugePath, "y".repeat(SESSION_SNAPSHOT_MAX_BYTES + 100), "utf8");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const headless = createMockHeadless();
      const result = restoreSessionFromFile(headless as never, "term-huge");

      expect(result.restored).toBe(false);
      // No bytes replayed into the parser — the oversize gate fires before the read.
      expect(headless.write).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain("[terminalSessionPersistence]");
      expect(warnSpy.mock.calls[0][0]).toContain("term-huge");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("returns not restored when no session file exists, without warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const headless = createMockHeadless();
      const result = restoreSessionFromFile(headless as never, "nonexistent");

      expect(result.restored).toBe(false);
      expect(result.bannerStartMarker).toBeNull();
      expect(result.bannerEndMarker).toBeNull();
      expect(headless.write).not.toHaveBeenCalled();
      // ENOENT is the normal "no prior session" path — must stay quiet.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("handles alternate screen by exiting and showing TUI explanation", async () => {
    const sessionDir = path.join(userDataDir, "terminal-sessions");
    await fsp.mkdir(sessionDir, { recursive: true });

    const sessionPath = path.join(sessionDir, "term-alt.restore");
    await fsp.writeFile(sessionPath, "alt-screen-content", "utf8");

    const headless = createMockHeadless("alternate");
    const result = restoreSessionFromFile(headless as never, "term-alt");

    expect(result.restored).toBe(true);

    const writeArgs = headless.write.mock.calls.map((c: string[]) => c[0]);
    expect(writeArgs).toContain("\x1b[?1049l");
    const tuiBanner = writeArgs.find((a: string) => a.includes("full-screen app"));
    expect(tuiBanner).toBeDefined();
  });

  describe("deleteSessionFile", () => {
    it("deletes an existing .restore file", async () => {
      const sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
      const filePath = path.join(sessionDir, "term-1.restore");
      await fsp.writeFile(filePath, "data", "utf8");

      await deleteSessionFile("term-1");

      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("no-ops on a missing file (ENOENT-safe)", async () => {
      await expect(deleteSessionFile("nonexistent-term")).resolves.toBeUndefined();
    });
  });

  describe("late async writes (#16806)", () => {
    const sessionDir = () => path.join(userDataDir, "terminal-sessions");
    const readSession = (id: string) => fs.readFileSync(getSessionPath(id)!, "utf8");
    const stragglers = () =>
      fs.existsSync(sessionDir())
        ? fs.readdirSync(sessionDir()).filter((name) => name.endsWith(".tmp"))
        : [];

    afterEach(() => {
      syncWriter.beforeWrite = null;
      syncWriter.afterWrite = null;
      setSessionPersistSuppressed(false);
      flushPendingSessionWritesSync();
    });

    it("leaves a session deleted when the delete lands while its write is in flight", async () => {
      const write = persistSessionSnapshotAsync("term-del-race", {
        data: "late screen",
        cols: 80,
        rows: 24,
      });
      await deleteSessionFile("term-del-race");
      await write;

      expect(fs.existsSync(getSessionPath("term-del-race")!)).toBe(false);
      expect(stragglers()).toEqual([]);
    });

    it("writes nothing for a claim a delete voided before its payload arrived", async () => {
      const claim = claimSessionWrite("term-claimed")!;
      await deleteSessionFile("term-claimed");

      await persistSessionSnapshotAsync(
        "term-claimed",
        { data: "exit screen", cols: 80, rows: 24 },
        claim
      );

      expect(fs.existsSync(getSessionPath("term-claimed")!)).toBe(false);
    });

    it("keeps a sync write over an async write that was already in flight", async () => {
      const write = persistSessionSnapshotAsync("term-sync-wins", {
        data: "older",
        cols: 80,
        rows: 24,
      });
      persistSessionSnapshotSync("term-sync-wins", { data: "newer", cols: 80, rows: 24 });
      await write;

      expect(readSession("term-sync-wins")).toBe("DAINTREE_SESSION_v2\n80x24\nnewer");
      expect(stragglers()).toEqual([]);
    });

    it("keeps a sync write that renamed before its directory fsync threw", async () => {
      const write = persistSessionSnapshotAsync("term-fsync", {
        data: "older",
        cols: 80,
        rows: 24,
      });
      syncWriter.afterWrite = () => {
        throw Object.assign(new Error("fsync failed"), { code: "EIO" });
      };
      expect(() =>
        persistSessionSnapshotSync("term-fsync", { data: "newer", cols: 80, rows: 24 })
      ).toThrow("fsync failed");
      await write;

      expect(readSession("term-fsync")).toBe("DAINTREE_SESSION_v2\n80x24\nnewer");
    });

    it("leaves an in-flight async write standing when the sync write fails before its rename", async () => {
      const write = persistSessionSnapshotAsync("term-enospc", {
        data: "older",
        cols: 80,
        rows: 24,
      });
      syncWriter.beforeWrite = () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      };
      expect(() =>
        persistSessionSnapshotSync("term-enospc", { data: "newer", cols: 80, rows: 24 })
      ).toThrow("disk full");
      await write;

      expect(readSession("term-enospc")).toBe("DAINTREE_SESSION_v2\n80x24\nolder");
    });

    it("drops the superseded write's screen when persistence is suppressed by release", async () => {
      const periodic = persistSessionSnapshotAsync("term-quiet", {
        data: "periodic",
        cols: 80,
        rows: 24,
      });
      const exitClaim = claimSessionWrite("term-quiet")!;
      await periodic;
      setSessionPersistSuppressed(true);

      releaseSessionWrite(exitClaim);
      // A fallback write started by the release would still be pending here,
      // and teardown would land it.
      setSessionPersistSuppressed(false);
      flushPendingSessionWritesSync();

      expect(fs.existsSync(getSessionPath("term-quiet")!)).toBe(false);
    });

    it("lets a write superseded mid-flight neither land nor give up the newer claim", async () => {
      const earlier = persistSessionSnapshotAsync("term-order", {
        data: "earlier",
        cols: 80,
        rows: 24,
      });
      const later = claimSessionWrite("term-order")!;
      await earlier;

      expect(fs.existsSync(getSessionPath("term-order")!)).toBe(false);
      await persistSessionSnapshotAsync("term-order", { data: "later", cols: 80, rows: 24 }, later);
      expect(readSession("term-order")).toBe("DAINTREE_SESSION_v2\n80x24\nlater");
    });

    it("lands the superseded write's screen when the newer claim writes nothing", async () => {
      const periodic = persistSessionSnapshotAsync("term-fallback", {
        data: "periodic",
        cols: 80,
        rows: 24,
      });
      const exitClaim = claimSessionWrite("term-fallback")!;
      await periodic;
      expect(fs.existsSync(getSessionPath("term-fallback")!)).toBe(false);

      releaseSessionWrite(exitClaim);

      await vi.waitFor(() => {
        expect(readSession("term-fallback")).toBe("DAINTREE_SESSION_v2\n80x24\nperiodic");
      });
    });

    it("lands the superseded write's screen when the claimed payload is over the cap", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const periodic = persistSessionSnapshotAsync("term-over", {
        data: "periodic",
        cols: 80,
        rows: 24,
      });
      const exitClaim = claimSessionWrite("term-over")!;
      await periodic;

      await persistSessionSnapshotAsync(
        "term-over",
        { data: "x".repeat(SESSION_SNAPSHOT_MAX_BYTES + 1), cols: 80, rows: 24 },
        exitClaim
      );

      await vi.waitFor(() => {
        expect(readSession("term-over")).toBe("DAINTREE_SESSION_v2\n80x24\nperiodic");
      });
      warnSpy.mockRestore();
    });

    it("does not let an over-cap write void the one already in flight", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const small = persistSessionSnapshotAsync("term-cap", { data: "small", cols: 80, rows: 24 });
      await persistSessionSnapshotAsync("term-cap", {
        data: "x".repeat(SESSION_SNAPSHOT_MAX_BYTES + 1),
        cols: 80,
        rows: 24,
      });
      await small;

      expect(readSession("term-cap")).toBe("DAINTREE_SESSION_v2\n80x24\nsmall");
      warnSpy.mockRestore();
    });

    it("drops the superseded write's screen too when the file is deleted", async () => {
      const periodic = persistSessionSnapshotAsync("term-gone", {
        data: "periodic",
        cols: 80,
        rows: 24,
      });
      const exitClaim = claimSessionWrite("term-gone")!;
      await periodic;
      await deleteSessionFile("term-gone");

      releaseSessionWrite(exitClaim);
      flushPendingSessionWritesSync();

      expect(fs.existsSync(getSessionPath("term-gone")!)).toBe(false);
    });

    it("lands the superseded write's screen at teardown when the newer claim has none yet", async () => {
      const periodic = persistSessionSnapshotAsync("term-drain-fallback", {
        data: "periodic",
        cols: 80,
        rows: 24,
      });
      claimSessionWrite("term-drain-fallback");
      await periodic;

      flushPendingSessionWritesSync();

      expect(readSession("term-drain-fallback")).toBe("DAINTREE_SESSION_v2\n80x24\nperiodic");
    });

    it("lands an in-flight write synchronously at teardown, and the async one stands down", async () => {
      const write = persistSessionSnapshotAsync("term-drain", {
        data: "final screen",
        cols: 100,
        rows: 30,
      });
      const unpaid = claimSessionWrite("term-unpaid")!;

      flushPendingSessionWritesSync();

      expect(readSession("term-drain")).toBe("DAINTREE_SESSION_v2\n100x30\nfinal screen");
      // A claim with no payload yet has nothing to land, and is void afterwards.
      expect(fs.existsSync(getSessionPath("term-unpaid")!)).toBe(false);
      await persistSessionSnapshotAsync(
        "term-unpaid",
        { data: "too late", cols: 80, rows: 24 },
        unpaid
      );
      expect(fs.existsSync(getSessionPath("term-unpaid")!)).toBe(false);

      await write;
      expect(readSession("term-drain")).toBe("DAINTREE_SESSION_v2\n100x30\nfinal screen");
      expect(stragglers()).toEqual([]);
    });

    it("lands nothing at teardown while persistence is suppressed", async () => {
      const write = persistSessionSnapshotAsync("term-suppressed", {
        data: "screen",
        cols: 80,
        rows: 24,
      });
      setSessionPersistSuppressed(true);

      flushPendingSessionWritesSync();
      await write;

      expect(fs.existsSync(getSessionPath("term-suppressed")!)).toBe(false);
    });

    it("does not let one terminal's delete void another terminal's write", async () => {
      const write = persistSessionSnapshotAsync("term-keep", { data: "kept", cols: 80, rows: 24 });
      await deleteSessionFile("term-other");
      await write;

      expect(readSession("term-keep")).toBe("DAINTREE_SESSION_v2\n80x24\nkept");
    });
  });

  describe("evictSessionFiles", () => {
    let sessionDir: string;

    beforeEach(async () => {
      sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
    });

    async function createFile(name: string, content: string, ageMs: number = 0) {
      const filePath = path.join(sessionDir, name);
      await fsp.writeFile(filePath, content, "utf8");
      if (ageMs > 0) {
        const mtime = new Date(Date.now() - ageMs);
        await fsp.utimes(filePath, mtime, mtime);
      }
    }

    it("returns zeros when session directory does not exist", async () => {
      await fsp.rm(sessionDir, { recursive: true, force: true });
      const result = await evictSessionFiles({ ttlMs: 1000, maxBytes: 1024 });
      expect(result).toEqual({ deleted: 0, bytesFreed: 0, failed: 0 });
    });

    it("ignores .tmp files and non-.restore files", async () => {
      // All past the TTL, and the first still inside a .tmp file's own grace.
      await createFile("term-1.restore.tmp", "atomic write in progress", 60_000);
      await createFile("term-2.tmp", "other temporary data", 60_000);
      await createFile("term-3.txt", "text data", 60_000);
      await createFile("term-4.restore", "valid data");

      const result = await evictSessionFiles({
        ttlMs: 1000,
        maxBytes: 1024 * 1024,
      });

      expect(result.deleted).toBe(0);
      expect(fs.existsSync(path.join(sessionDir, "term-1.restore.tmp"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "term-2.tmp"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "term-3.txt"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "term-4.restore"))).toBe(true);
    });

    it("sweeps stale orphaned .restore.*.tmp files past the grace period", async () => {
      const tmpName = "term-9.restore.1700000000000-abc123.tmp";
      const sixMinutesMs = 6 * 60 * 1000;
      await createFile(tmpName, "x".repeat(50), sixMinutesMs);
      // Unrelated .tmp must not be touched even when stale
      await createFile("unrelated.tmp", "leave me alone", sixMinutesMs);

      const result = await evictSessionFiles({
        ttlMs: 30 * 24 * 60 * 60 * 1000,
        maxBytes: 1024 * 1024,
      });

      expect(result.deleted).toBe(1);
      expect(result.bytesFreed).toBe(50);
      expect(fs.existsSync(path.join(sessionDir, tmpName))).toBe(false);
      expect(fs.existsSync(path.join(sessionDir, "unrelated.tmp"))).toBe(true);
    });

    it("sweeps a stale orphaned .hibernated.*.tmp from an interrupted marker write", async () => {
      const tmpName = "term-11.hibernated.1700000000000-abc123.tmp";
      await createFile(tmpName, "", 6 * 60 * 1000);

      await evictSessionFiles({ ttlMs: 30 * 24 * 60 * 60 * 1000, maxBytes: 1024 * 1024 });

      expect(fs.existsSync(path.join(sessionDir, tmpName))).toBe(false);
    });

    it("preserves recent .restore.*.tmp files within the grace period", async () => {
      const tmpName = "term-10.restore.1700000000000-def456.tmp";
      // Within the 5-minute grace window — write may still be in progress
      await createFile(tmpName, "in-flight write", 60_000);

      const result = await evictSessionFiles({
        ttlMs: 30 * 24 * 60 * 60 * 1000,
        maxBytes: 1024 * 1024,
      });

      expect(result.deleted).toBe(0);
      expect(fs.existsSync(path.join(sessionDir, tmpName))).toBe(true);
    });

    it("applies TTL with 30s buffer correctly at boundary", async () => {
      const ttlMs = 60_000; // 1 minute TTL
      // File at ttlMs + 15_000ms old (well within 30s buffer) should be kept
      await createFile("kept.restore", "data", ttlMs + 15_000);
      // File at ttlMs + 60_000ms old (well past buffer) should be deleted
      await createFile("deleted.restore", "data", ttlMs + 60_000);

      const result = await evictSessionFiles({
        ttlMs,
        maxBytes: 1024 * 1024,
      });

      expect(result.deleted).toBe(1);
      expect(fs.existsSync(path.join(sessionDir, "kept.restore"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "deleted.restore"))).toBe(false);
    });

    it("enforces maxBytes by deleting oldest files first", async () => {
      // Create 3 files of 100 bytes each, with different ages
      const content = "x".repeat(100);
      await createFile("oldest.restore", content, 3000);
      await createFile("middle.restore", content, 2000);
      await createFile("newest.restore", content, 1000);

      const result = await evictSessionFiles({
        ttlMs: 30 * 24 * 60 * 60 * 1000,
        maxBytes: 200, // only room for 2 files
      });

      expect(result.deleted).toBe(1);
      expect(fs.existsSync(path.join(sessionDir, "oldest.restore"))).toBe(false);
      expect(fs.existsSync(path.join(sessionDir, "middle.restore"))).toBe(true);
      expect(fs.existsSync(path.join(sessionDir, "newest.restore"))).toBe(true);
    });

    it("counts what the TTL and the size cap each deleted", async () => {
      const ttlMs = 60_000;
      await createFile("expired.restore", "x".repeat(50), ttlMs + 60_000);
      await createFile("over-cap.restore", "x".repeat(100), 2000);
      await createFile("kept.restore", "x".repeat(100), 1000);

      const result = await evictSessionFiles({ ttlMs, maxBytes: 100 });

      expect(result).toEqual({ deleted: 2, bytesFreed: 150, failed: 0 });
    });

    it("takes the hibernation marker along with its snapshot", async () => {
      const ttlMs = 60_000;
      await createFile("expired.restore", "old", ttlMs + 60_000);
      await createFile("expired.hibernated", "", ttlMs + 60_000);
      await createFile("kept.restore", "new");
      await createFile("kept.hibernated", "");

      await evictSessionFiles({ ttlMs, maxBytes: 1024 });

      expect((await fsp.readdir(sessionDir)).sort()).toEqual(["kept.hibernated", "kept.restore"]);
    });

    it.each([
      { change: "only its mtime moved", content: "new", mtimeMoves: true },
      { change: "only its size changed", content: "longer", mtimeMoves: false },
    ])("keeps a snapshot replaced after the scan when $change", async ({ content, mtimeMoves }) => {
      const ttlMs = 60_000;
      await createFile("rewritten.restore", "old", ttlMs + 60_000);
      const filePath = path.join(sessionDir, "rewritten.restore");
      const before = await fsp.stat(filePath);
      // The scan reads the old file; the fresh one lands before the unlink.
      sessionReads.afterStat = {
        path: filePath,
        run: async () => {
          await fsp.writeFile(filePath, content, "utf8");
          if (!mtimeMoves) await fsp.utimes(filePath, before.atime, before.mtime);
        },
      };

      const result = await evictSessionFiles({ ttlMs, maxBytes: 1024 });

      expect(result).toEqual({ deleted: 0, bytesFreed: 0, failed: 0 });
      expect(await fsp.readFile(filePath, "utf8")).toBe(content);
    });

    it.each([
      { pass: "TTL", ageMs: 120_000, newSize: 100, left: ["newer", "rewritten"] },
      { pass: "TTL", ageMs: 120_000, newSize: 10, left: ["newer", "older", "rewritten"] },
      { pass: "size cap", ageMs: 3000, newSize: 100, left: ["newer", "rewritten"] },
      { pass: "size cap", ageMs: 3000, newSize: 10, left: ["newer", "older", "rewritten"] },
    ])(
      "charges a snapshot the $pass pass kept at its new size ($newSize bytes)",
      async ({ ageMs, newSize, left }) => {
        await createFile("rewritten.restore", "x".repeat(100), ageMs);
        await createFile("older.restore", "x".repeat(100), 2000);
        await createFile("newer.restore", "x".repeat(100), 1000);
        const filePath = path.join(sessionDir, "rewritten.restore");
        sessionReads.afterStat = {
          path: filePath,
          run: () => fsp.writeFile(filePath, "y".repeat(newSize), "utf8"),
        };

        await evictSessionFiles({ ttlMs: 60_000, maxBytes: 210 });

        expect((await fsp.readdir(sessionDir)).sort()).toEqual(left.map((id) => `${id}.restore`));
      }
    );

    it("frees the room of a snapshot its terminal deleted after the scan", async () => {
      await createFile("closed.restore", "x".repeat(100), 3000);
      await createFile("older.restore", "x".repeat(100), 2000);
      await createFile("newer.restore", "x".repeat(100), 1000);
      const filePath = path.join(sessionDir, "closed.restore");
      sessionReads.afterStat = { path: filePath, run: () => fsp.rm(filePath) };

      const result = await evictSessionFiles({ ttlMs: 60_000, maxBytes: 200 });

      expect(result).toEqual({ deleted: 0, bytesFreed: 0, failed: 0 });
      expect((await fsp.readdir(sessionDir)).sort()).toEqual(["newer.restore", "older.restore"]);
    });

    it.each([
      // Too small for the stuck file and the newest one together.
      { pass: "TTL", ageMs: 120_000, maxBytes: 150 },
      { pass: "size cap", ageMs: 3000, maxBytes: 200 },
    ])("counts a file the $pass pass can't delete, and carries on", async ({ ageMs, maxBytes }) => {
      await createFile("stuck.restore", "x".repeat(100), ageMs);
      await createFile("stuck.hibernated", "");
      await createFile("next.restore", "x".repeat(100), ageMs - 1000);
      await createFile("newest.restore", "x".repeat(100));
      sessionReads.unlinkFault = { path: path.join(sessionDir, "stuck.restore"), code: "EACCES" };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const result = await evictSessionFiles({ ttlMs: 60_000, maxBytes });
        expect(result).toEqual({ deleted: 1, bytesFreed: 100, failed: 1 });
      } finally {
        sessionReads.unlinkFault = null;
        warn.mockRestore();
      }

      expect((await fsp.readdir(sessionDir)).sort()).toEqual([
        "newest.restore",
        "stuck.hibernated",
        "stuck.restore",
      ]);
    });

    it("sweeps the directory it is handed rather than the environment's", async () => {
      const other = await fsp.mkdtemp(path.join(os.tmpdir(), "daintree-eviction-other-"));
      try {
        const otherDir = path.join(other, "terminal-sessions");
        await fsp.mkdir(otherDir);
        await fsp.writeFile(path.join(otherDir, "theirs.restore"), "data");
        await createFile("ours.restore", "data");

        await evictSessionFiles({ ttlMs: 60_000, maxBytes: 0, userData: other });

        expect(await fsp.readdir(otherDir)).toEqual([]);
        expect(await fsp.readdir(sessionDir)).toEqual(["ours.restore"]);
      } finally {
        await fsp.rm(other, { recursive: true, force: true });
      }
    });
  });

  describe("hibernation markers", () => {
    it("writes and reads a hibernation marker", async () => {
      await writeHibernatedMarker("term-hibernate-1");

      const markerPath = getHibernatedMarkerPath("term-hibernate-1");
      expect(markerPath).not.toBeNull();
      expect(fs.existsSync(markerPath!)).toBe(true);

      const result = readAndDeleteHibernatedMarker("term-hibernate-1");
      expect(result).toBe(true);
      expect(fs.existsSync(markerPath!)).toBe(false);
    });

    it("writes the marker where the pty-host looks when main hands over userData", async () => {
      const markerPath = getHibernatedMarkerPath("term-main")!;
      vi.stubEnv("DAINTREE_USER_DATA", undefined);
      try {
        await writeHibernatedMarker("term-main", userDataDir);
      } finally {
        vi.unstubAllEnvs();
      }

      expect(fs.existsSync(markerPath)).toBe(true);
    });

    it("returns false when no marker exists", () => {
      expect(readAndDeleteHibernatedMarker("nonexistent")).toBe(false);
    });

    it("deleteSessionFile also removes the hibernation marker", async () => {
      const sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
      await fsp.writeFile(path.join(sessionDir, "term-del.restore"), "data", "utf8");
      await writeHibernatedMarker("term-del");

      expect(fs.existsSync(path.join(sessionDir, "term-del.hibernated"))).toBe(true);

      await deleteSessionFile("term-del");

      expect(fs.existsSync(path.join(sessionDir, "term-del.restore"))).toBe(false);
      expect(fs.existsSync(path.join(sessionDir, "term-del.hibernated"))).toBe(false);
    });

    it("restoreSessionFromFile shows hibernation banner when marker exists", async () => {
      const sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
      await fsp.writeFile(path.join(sessionDir, "term-hib.restore"), "content", "utf8");
      await writeHibernatedMarker("term-hib");

      const headless = createMockHeadless();
      const result = restoreSessionFromFile(headless as never, "term-hib");

      expect(result.restored).toBe(true);

      // Control: same restore, no marker. Asserting the BRANCH rather than the
      // wording — matching a substring of the banner couples this test to copy
      // that is free to change (it has), and a test that must be edited
      // alongside the string it mirrors proves nothing.
      await fsp.writeFile(path.join(sessionDir, "term-plain.restore"), "content", "utf8");
      const plainHeadless = createMockHeadless();
      restoreSessionFromFile(plainHeadless as never, "term-plain");

      // The banner is the framed line; the frame is structure, not copy.
      const bannerOf = (h: ReturnType<typeof createMockHeadless>) =>
        h.write.mock.calls
          .map(([arg]: unknown[]) => arg)
          .find((arg): arg is string => typeof arg === "string" && arg.includes("───"));

      expect(bannerOf(headless)).toBeDefined();
      expect(bannerOf(headless)).not.toBe(bannerOf(plainHeadless));
      // Marker should be cleaned up
      expect(fs.existsSync(path.join(sessionDir, "term-hib.hibernated"))).toBe(false);
    });

    it("writes the marker without the flushes a power cut would need", async () => {
      asyncWrites.length = 0;
      await writeHibernatedMarker("term-cheap");

      expect(asyncWrites).toEqual([
        { path: getHibernatedMarkerPath("term-cheap"), durable: false },
      ]);
    });

    it("never rejects, even when the session directory can't be made", async () => {
      // A file where the directory should be makes mkdir fail.
      await fsp.writeFile(path.join(userDataDir, "terminal-sessions"), "not a directory");

      await expect(writeHibernatedMarker("term-blocked")).resolves.toBeUndefined();
    });
  });

  describe("async restore", () => {
    let sessionDir: string;

    beforeEach(async () => {
      sessionDir = path.join(userDataDir, "terminal-sessions");
      await fsp.mkdir(sessionDir, { recursive: true });
    });

    async function seedSession(id: string, raw: string, hibernated: boolean): Promise<void> {
      const filePath = path.join(sessionDir, `${id}.restore`);
      await fsp.writeFile(filePath, raw, "utf8");
      // Same mtime for every seeded file, so banners built from it can be compared.
      const mtime = new Date(2026, 0, 2, 3, 4);
      await fsp.utimes(filePath, mtime, mtime);
      if (hibernated) await writeHibernatedMarker(id);
    }

    it("replays exactly what the synchronous restore replays, consuming the marker", async () => {
      const raw = "DAINTREE_SESSION_v2\n40x12\nprevious screen";
      await seedSession("term-async", raw, true);
      await seedSession("term-sync", raw, true);

      const payload = await readSessionRestore("term-async");
      expect(payload).toMatchObject({
        captureGeometry: { cols: 40, rows: 12 },
        wasHibernated: true,
      });
      expect(fs.existsSync(getHibernatedMarkerPath("term-async")!)).toBe(false);

      const asyncHeadless = createMockHeadless();
      const syncHeadless = createMockHeadless();
      const asyncResult = applySessionRestore(asyncHeadless as never, "term-async", payload!);
      const syncResult = restoreSessionFromFile(syncHeadless as never, "term-sync");

      expect(asyncResult.restored).toBe(true);
      expect(syncResult.restored).toBe(true);
      expect(asyncHeadless.write).toHaveBeenCalledWith("previous screen");
      expect(asyncHeadless.write.mock.calls.map(([data]) => data)).toEqual(
        syncHeadless.write.mock.calls.map(([data]) => data)
      );
      expect(asyncHeadless.resize.mock.calls).toEqual(syncHeadless.resize.mock.calls);
    });

    it("replays a saved screen without the cursor a live read puts back after its scroll region (#18369)", async () => {
      await seedSession(
        "term-region",
        "DAINTREE_SESSION_v2\n40x12\nscreen\x1b[2;5r\x1b[4;7H",
        false
      );
      const payload = await readSessionRestore("term-region");
      const mirror = createMockHeadless();

      expect(applySessionRestore(mirror as never, "term-region", payload!).restored).toBe(true);
      const written = mirror.write.mock.calls.map(([data]) => data);
      expect(written).toContain("screen\x1b[2;5r");
      expect(written.some((data) => String(data).includes("\x1b[4;7H"))).toBe(false);
    });

    it("reads nothing for a missing or unsupported session, leaving its marker", async () => {
      expect(await readSessionRestore("term-missing")).toBeNull();

      await seedSession("term-future", "DAINTREE_SESSION_v9\npayload", true);
      expect(await readSessionRestore("term-future")).toBeNull();
      expect(fs.existsSync(getHibernatedMarkerPath("term-future")!)).toBe(true);
    });

    it("reads nothing when the file can't be read, leaving its marker", async () => {
      await seedSession("term-locked", "DAINTREE_SESSION_v2\n80x24\nscreen", true);
      sessionReads.fault = { path: getSessionPath("term-locked")!, code: "EACCES" };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(await readSessionRestore("term-locked")).toBeNull();
      expect(fs.existsSync(getHibernatedMarkerPath("term-locked")!)).toBe(true);
      warn.mockRestore();
    });

    it("skips a session file past the size cap without reading it", async () => {
      await seedSession("term-small", "DAINTREE_SESSION_v2\n80x24\nscreen", false);
      await seedSession("term-huge", "x".repeat(SESSION_SNAPSHOT_MAX_BYTES + 64), false);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      sessionReads.paths.length = 0;

      expect(await readSessionRestore("term-small")).not.toBeNull();
      expect(await readSessionRestore("term-huge")).toBeNull();
      expect(sessionReads.paths).toEqual([getSessionPath("term-small")]);
      warn.mockRestore();
    });

    it("still restores the screen when its marker can't be consumed", async () => {
      await seedSession("term-stuck", "DAINTREE_SESSION_v2\n80x24\nscreen", false);
      await seedSession("term-stuck-sync", "DAINTREE_SESSION_v2\n80x24\nscreen", false);
      // A directory where the marker should be: unlinking it fails, and not with ENOENT.
      fs.mkdirSync(path.join(getHibernatedMarkerPath("term-stuck")!, "pin"), { recursive: true });
      fs.mkdirSync(path.join(getHibernatedMarkerPath("term-stuck-sync")!, "pin"), {
        recursive: true,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const payload = await readSessionRestore("term-stuck");
      const headless = createMockHeadless();
      const sync = restoreSessionFromFile(headless as never, "term-stuck-sync");

      expect(payload).toMatchObject({ content: "screen", wasHibernated: false });
      expect(sync.restored).toBe(true);
      expect(headless.write).toHaveBeenCalledWith("screen");
      warn.mockRestore();
    });
  });

  describe("background writes at shutdown", () => {
    const screen = { data: "screen", cols: 80, rows: 24 };

    beforeEach(() => {
      shutdownFlush.files.length = 0;
      shutdownFlush.dirs.length = 0;
    });

    it("flushes a file whose newest write skipped its fsyncs", async () => {
      await persistSessionSnapshotAsync("term-bg", screen, undefined, { durable: false });

      flushPendingSessionWritesSync();

      expect(shutdownFlush.files).toEqual([getSessionPath("term-bg")]);
      expect(shutdownFlush.dirs.map((covered) => path.dirname(covered))).toEqual([
        path.join(userDataDir, "terminal-sessions"),
      ]);
    });

    it("flushes each file once, and nothing on a second shutdown", async () => {
      await persistSessionSnapshotAsync("term-a", screen, undefined, { durable: false });
      await persistSessionSnapshotAsync("term-a", screen, undefined, { durable: false });
      await persistSessionSnapshotAsync("term-b", screen, undefined, { durable: false });

      flushPendingSessionWritesSync();
      flushPendingSessionWritesSync();

      expect(shutdownFlush.files.sort()).toEqual(
        [getSessionPath("term-a"), getSessionPath("term-b")].sort()
      );
      expect(shutdownFlush.dirs).toHaveLength(1);
    });

    // Windows has no directory sync to hold the durable write in.
    posixIt("flushes a background write that overtakes a durable one's sync", async () => {
      const sessionPath = getSessionPath("term-overtaken")!;
      let release!: () => void;
      let reached!: () => void;
      const durableRenamed = new Promise<void>((resolve) => (reached = resolve));
      sessionReads.dirSyncHold = {
        dir: path.dirname(sessionPath),
        until: new Promise<void>((resolve) => (release = resolve)),
        reached,
      };

      const durable = persistSessionSnapshotAsync("term-overtaken", {
        data: "older",
        cols: 80,
        rows: 24,
      });
      await durableRenamed;
      await persistSessionSnapshotAsync(
        "term-overtaken",
        { data: "newer", cols: 80, rows: 24 },
        undefined,
        { durable: false }
      );
      release();
      await durable;

      flushPendingSessionWritesSync();

      expect(fs.readFileSync(sessionPath, "utf8")).toBe("DAINTREE_SESSION_v2\n80x24\nnewer");
      expect(shutdownFlush.files).toEqual([sessionPath]);
    });

    it("leaves alone a file a durable write has since replaced", async () => {
      await persistSessionSnapshotAsync("term-async-durable", screen, undefined, {
        durable: false,
      });
      await persistSessionSnapshotAsync("term-async-durable", screen);
      await persistSessionSnapshotAsync("term-sync-durable", screen, undefined, { durable: false });
      persistSessionSnapshotSync("term-sync-durable", screen);

      flushPendingSessionWritesSync();

      expect(shutdownFlush.files).toEqual([]);
      expect(shutdownFlush.dirs).toEqual([]);
    });

    it("forgets a deleted session's file", async () => {
      await persistSessionSnapshotAsync("term-gone", screen, undefined, { durable: false });
      await deleteSessionFile("term-gone");

      flushPendingSessionWritesSync();

      expect(shutdownFlush.files).toEqual([]);
    });

    it("forgets every file when persistence is suppressed at shutdown", async () => {
      await persistSessionSnapshotAsync("term-suppressed", screen, undefined, { durable: false });
      setSessionPersistSuppressed(true);
      try {
        flushPendingSessionWritesSync();
      } finally {
        setSessionPersistSuppressed(false);
      }
      flushPendingSessionWritesSync();

      expect(shutdownFlush.files).toEqual([]);
    });
  });
});
