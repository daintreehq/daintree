import { afterEach, describe, expect, it, vi } from "vitest";
import headless from "@xterm/headless";
import { AnalysisSession } from "../analysis/AnalysisSession.js";

const { Terminal } = headless;

const sessions: AnalysisSession[] = [];

function makeSession(cols = 20, rows = 4, scrollback = 5000): AnalysisSession {
  const session = new AnalysisSession(
    {
      terminalId: "history",
      cols,
      rows,
      scrollback,
      restore: false,
      spawnedAt: 1,
      epoch: 1,
    },
    () => {}
  );
  sessions.push(session);
  return session;
}

function feed(session: AnalysisSession, data: string): void {
  session.feedChunk(data, { agentLive: false });
}

interface MirrorLines {
  splice(start: number, deleteCount: number, ...items: unknown[]): void;
}

/** The mirror's normal buffer, to move rows the way no escape sequence can. */
function mirrorNormal(session: AnalysisSession): {
  lines: MirrorLines;
  getBlankLine(attr: undefined): unknown;
} {
  return (
    session as unknown as {
      headlessTerminal: {
        _core: {
          buffers: { normal: { lines: MirrorLines; getBlankLine(attr: undefined): unknown } };
        };
      };
    }
  ).headlessTerminal._core.buffers.normal;
}

function numbered(from: number, to: number): string {
  let text = "";
  for (let i = from; i < to; i++) text += `row ${i}\r\n`;
  return text;
}

/** The rows a history payload parses to, at the grid it was read at. */
async function parseRows(data: string, cols: number, rows: number, count: number) {
  const terminal = new Terminal({ cols, rows, scrollback: count + rows, allowProposedApi: true });
  await new Promise<void>((resolve) => terminal.write(data, resolve));
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(terminal.buffer.normal.getLine(i)?.translateToString(true) ?? "");
  }
  terminal.dispose();
  return out;
}

afterEach(() => {
  vi.useRealTimers();
  while (sessions.length) sessions.pop()?.free();
});

describe("AnalysisSession history marks (#18366)", () => {
  it("marks the rows a screen-only read left out and reads exactly those later", async () => {
    const session = makeSession();
    feed(session, numbered(0, 30));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    // 30 rows and the empty one the cursor sits on: 27 above a 4-row screen.
    expect(screen?.historyMark).toMatchObject({ lines: 27 });
    expect(screen?.historyMark?.seamWrapped).toBeUndefined();
    expect(screen?.data).toContain("row 29");
    expect(screen?.data).not.toContain("row 26");

    // Output after the fence scrolls more rows up; they are not history.
    feed(session, numbered(30, 40));
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyLines).toBe(27);
    expect(history?.continuation).toBeUndefined();
    expect(history?.historyWrapped).toBeUndefined();
    // Nothing from the screen the view already holds.
    expect(history?.data).not.toContain("row 27");
    const rows = await parseRows(history!.data, history!.cols, history!.rows, 27);
    expect(rows[0]).toBe("row 0");
    expect(rows[26]).toBe("row 26");
  });

  it("reads a mark straight after taking it", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyLines).toBe(screen!.historyMark!.lines);
  });

  it("marks only a screen-only read that asked and left rows out", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    expect((await session.serialize({ tailRows: 0 }))?.historyMark).toBeUndefined();
    expect((await session.serialize({ tailRows: 3, markHistory: true }))?.historyMark).toBe(
      undefined
    );
    const short = makeSession();
    feed(short, "one\r\ntwo");
    expect((await short.serialize({ tailRows: 0, markHistory: true }))?.historyMark).toBe(
      undefined
    );
  });

  it("spends a mark on its read, and a newer mark replaces it", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const first = await session.serialize({ tailRows: 0, markHistory: true });
    const second = await session.serialize({ tailRows: 0, markHistory: true });
    expect(await session.serializeHistory(first!.historyMark!.token)).toBeNull();
    expect(await session.serializeHistory(second!.historyMark!.token)).not.toBeNull();
    expect(await session.serializeHistory(second!.historyMark!.token)).toBeNull();
  });

  it("gives the mark up when a resize reflows the rows", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    session.resize(30, 4);
    expect(await session.serializeHistory(screen!.historyMark!.token)).toBeNull();
  });

  it("gives the mark up when a resize goes away and comes back", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    session.resize(8, 4);
    session.resize(20, 4);
    expect(await session.serializeHistory(screen!.historyMark!.token)).toBeNull();
  });

  it("keeps the mark through lines inserted, deleted and erased on the screen", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    // Insert and delete at the screen's top row, then clear the screen.
    feed(session, "\x1b[1;1H\x1b[L\x1b[M\x1b[2J\x1b[1J");
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyLines).toBe(screen!.historyMark!.lines);
    const rows = await parseRows(history!.data, history!.cols, history!.rows, 7);
    expect(rows[0]).toBe("row 0");
    expect(rows[6]).toBe("row 6");
  });

  for (const change of ["inserted", "deleted"] as const) {
    for (const at of ["above", "at"] as const) {
      it(`gives the mark up when a row is ${change} ${at} it`, async () => {
        const session = makeSession();
        feed(session, numbered(0, 10));
        const screen = await session.serialize({ tailRows: 0, markHistory: true });
        const normal = mirrorNormal(session);
        // The marked row is the newest history row, just above the screen.
        const index = at === "at" ? screen!.historyMark!.lines - 1 : 0;
        if (change === "inserted") normal.lines.splice(index, 0, normal.getBlankLine(undefined));
        else normal.lines.splice(index, 1);
        expect(await session.serializeHistory(screen!.historyMark!.token)).toBeNull();
      });
    }
  }

  it("reads no rows once a scrollback clear dropped them", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    feed(session, "\x1b[3J");
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history).toMatchObject({ data: "", historyLines: 0 });
  });

  it("reads no rows once a scrollback clear dropped them and the rows after", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    feed(session, numbered(10, 20) + "\x1b[3J");
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history).toMatchObject({ data: "", historyLines: 0 });
  });

  it("reads no rows once a reset replaced the buffer they were in", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    feed(session, "\x1bcfresh\r\n");
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history).toMatchObject({ data: "", historyLines: 0 });
  });

  it("reads only the rows a full ring kept", async () => {
    const session = makeSession(20, 4, 20);
    feed(session, numbered(0, 30));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    expect(screen?.historyMark?.lines).toBe(20);
    feed(session, numbered(30, 35));
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyLines).toBe(15);
    const rows = await parseRows(history!.data, history!.cols, history!.rows, 15);
    expect(rows[0]).toBe("row 12");
    expect(rows[14]).toBe("row 26");
  });

  it("says when the screen's first row continues the newest history row", async () => {
    const session = makeSession(4, 2);
    feed(session, "aaaabbbbcc");
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    expect(screen?.historyMark).toMatchObject({ lines: 1, seamWrapped: true });
  });

  it("says when the oldest row it holds continues a row the ring evicted", async () => {
    const session = makeSession(4, 2, 2);
    feed(session, "aaaabbbbccccddddeeee");
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyWrapped).toBe(true);
  });

  it("marks the normal buffer under an alternate-screen program", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10) + "\x1b[?1049h\x1b[Hmenu");
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    expect(screen?.historyMark?.lines).toBe(7);
    feed(session, "\x1b[2;1Hitem");
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.historyLines).toBe(7);
    expect(history?.data).not.toContain("menu");
    expect(history?.data).not.toContain("\x1b[?1049h");
  });

  it("carries no terminal modes, which the view's own screen already set", async () => {
    const session = makeSession();
    feed(session, "\x1b[?2004h\x1b[?1h" + numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    const history = await session.serializeHistory(screen!.historyMark!.token);
    expect(history?.data).toContain("row 0");
    expect(history?.data).not.toContain("\x1b[?2004h");
    expect(history?.data).not.toContain("\x1b[?1h");
  });

  it("answers a read still waiting on the mirror when the session is freed", async () => {
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await session.serialize({ tailRows: 0, markHistory: true });
    feed(session, numbered(10, 400));
    const reading = session.serializeHistory(screen!.historyMark!.token);
    session.free();
    await expect(reading).resolves.toBeNull();
  });

  it("lets an unread mark expire, and frees it with the session", async () => {
    vi.useFakeTimers();
    // xterm settles its write callbacks on timers too.
    const settle = async <T>(work: Promise<T>): Promise<T> => {
      await vi.advanceTimersByTimeAsync(10);
      return work;
    };
    const session = makeSession();
    feed(session, numbered(0, 10));
    const screen = await settle(session.serialize({ tailRows: 0, markHistory: true }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settle(session.serializeHistory(screen!.historyMark!.token))).toBeNull();

    const fresh = await settle(session.serialize({ tailRows: 0, markHistory: true }));
    const token = fresh!.historyMark!.token;
    expect(token).not.toBe(screen!.historyMark!.token);
    session.free();
    expect(await settle(session.serializeHistory(token))).toBeNull();
  });
});
