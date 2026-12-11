import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/headless";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import { mayHaveEvictedHistory } from "../analysis/historyEviction.js";

const sessions: AnalysisSession[] = [];

function makeSession(scrollback: number): AnalysisSession {
  const session = new AnalysisSession(
    {
      terminalId: "eviction",
      cols: 40,
      rows: 10,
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

function lines(count: number): string {
  let text = "";
  for (let index = 0; index < count; index++) text += `line ${index}\r\n`;
  return text;
}

afterEach(() => {
  while (sessions.length) sessions.pop()?.free();
});

describe("mirror history extent (#18452)", () => {
  it("reports every row held, and no eviction, while the mirror has room", async () => {
    const session = makeSession(1000);
    session.feedChunk(lines(300), { agentLive: false });

    const snapshot = await session.serialize();

    expect(snapshot?.historyRows).toBeGreaterThanOrEqual(290);
    expect(snapshot?.historyEvicted).toBeUndefined();
  });

  it("reports eviction once the mirror's scrollback has filled", async () => {
    const session = makeSession(100);
    session.feedChunk(lines(300), { agentLive: false });

    const snapshot = await session.serialize();

    expect(snapshot?.historyRows).toBe(100);
    expect(snapshot?.historyEvicted).toBe(true);
  });

  it("keeps reporting a trim's eviction after the cap grows back", async () => {
    const session = makeSession(1000);
    session.feedChunk(lines(300), { agentLive: false });
    // An idle mirror is trimmed: everything fed has parsed.
    const before = await session.serialize();
    expect(before?.historyEvicted).toBeUndefined();
    session.setScrollback(100);
    session.setScrollback(1000);
    session.feedChunk(lines(20), { agentLive: false });

    const snapshot = await session.serialize();

    // Under the new cap again, but the rows the trim cut are gone.
    expect(snapshot?.historyRows).toBeLessThan(1000);
    expect(snapshot?.historyEvicted).toBe(true);
  });

  it("leaves screen-only reads unstamped", async () => {
    const session = makeSession(100);
    session.feedChunk(lines(300), { agentLive: false });

    const screen = await session.serialize({ tailRows: 0 });

    expect(screen?.historyRows).toBeUndefined();
    expect(screen?.historyEvicted).toBeUndefined();
  });
});

describe("mayHaveEvictedHistory", () => {
  function write(terminal: Terminal, count: number): Promise<void> {
    return new Promise((resolve) => terminal.write(lines(count), resolve));
  }

  it("sees a cap below the rows held as evicting them", async () => {
    const terminal = new Terminal({ cols: 40, rows: 10, scrollback: 1000, allowProposedApi: true });
    await write(terminal, 300);

    expect(mayHaveEvictedHistory(terminal)).toBe(false);
    expect(mayHaveEvictedHistory(terminal, 2000)).toBe(false);
    expect(mayHaveEvictedHistory(terminal, 100)).toBe(true);
    terminal.dispose();
  });
});
