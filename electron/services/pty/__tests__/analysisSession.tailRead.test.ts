import { afterEach, describe, expect, it } from "vitest";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import { readTailSnapshot, tailCapturedOutput } from "../../../../shared/utils/artifactParser.js";

const sessions: AnalysisSession[] = [];

function makeSession(cols = 40): AnalysisSession {
  const session = new AnalysisSession(
    {
      terminalId: "tail",
      cols,
      rows: 10,
      scrollback: 5000,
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

afterEach(() => {
  while (sessions.length) sessions.pop()?.free();
});

describe("AnalysisSession tail reads", () => {
  it("caps the payload and marks it partial when scrollback is left out", async () => {
    const session = makeSession();
    let text = "";
    for (let i = 0; i < 500; i++) text += `\x1b[3${i % 7}mline ${i}\x1b[0m\r\n`;
    feed(session, text);
    const full = await session.serialize();
    const tail = await session.serialize({ tailRows: 20 });
    expect(full?.partial).toBeUndefined();
    expect(tail?.partial).toBe(true);
    expect(tail!.data.length).toBeLessThan(full!.data.length / 5);
    expect(tailCapturedOutput(tail!.data, 20, true)).toEqual(
      tailCapturedOutput(full!.data, 20, true)
    );
  });

  it("carries the parser continuation read with the screen (#18363)", async () => {
    const session = makeSession();
    feed(session, "first\r\nsecond\x1b[3");
    const screen = await session.serialize({ tailRows: 0 });
    expect(screen?.data).toContain("second");
    expect(screen?.continuation).toEqual({ pendingEscapeTail: "\x1b[3" });
  });

  it("says when the screen was cut inside a synchronized-output block", async () => {
    const session = makeSession();
    feed(session, "\x1b[?2026hframe");
    expect((await session.serialize({ tailRows: 0 }))?.continuation).toEqual({
      pendingEscapeTail: "",
      synchronizedOutput: true,
    });
    feed(session, "\x1b[?2026l");
    expect((await session.serialize())?.continuation).toEqual({ pendingEscapeTail: "" });
  });

  it("is not partial when the buffer already fits", async () => {
    const session = makeSession();
    feed(session, "a\r\nb\r\nc\r\n");
    const tail = await session.serialize({ tailRows: 20 });
    expect(tail?.partial).toBeUndefined();
  });

  it("matches the full read for wrapped lines", async () => {
    const session = makeSession(20);
    let text = "";
    for (let i = 0; i < 300; i++) text += `${i} ${"w".repeat(22)}\r\n`;
    feed(session, text);
    const full = await session.serialize();
    const calls: Array<number | undefined> = [];
    const tail = await readTailSnapshot((options) => {
      calls.push(options?.tailRows);
      return session.serialize(options);
    }, 30);
    expect(calls).toEqual([60]);
    expect(tail?.partial).toBe(true);
    expect(tailCapturedOutput(tail!.data, 30, true)).toEqual(
      tailCapturedOutput(full!.data, 30, true)
    );
  });

  it("falls back to a full read when the capped tail is mostly blank", async () => {
    const session = makeSession();
    let text = "";
    for (let i = 0; i < 400; i++) text += `real ${i}\r\n`;
    text += "\r\n".repeat(200);
    feed(session, text);
    const full = await session.serialize();
    const calls: Array<number | undefined> = [];
    const tail = await readTailSnapshot((options) => {
      calls.push(options?.tailRows);
      return session.serialize(options);
    }, 30);
    expect(calls).toEqual([60, undefined]);
    expect(tailCapturedOutput(tail!.data, 30, true)).toEqual(
      tailCapturedOutput(full!.data, 30, true)
    );
  });

  it("reads the newest rows while the alternate screen is active", async () => {
    const session = makeSession();
    let text = "";
    for (let i = 0; i < 300; i++) text += `main ${i}\r\n`;
    text += "\x1b[?1049hALT-SCREEN-TOP\r\nALT-SCREEN-NEXT";
    feed(session, text);
    const full = await session.serialize();
    const tail = await readTailSnapshot((options) => session.serialize(options), 10);
    expect(tailCapturedOutput(tail!.data, 10, true)).toEqual(
      tailCapturedOutput(full!.data, 10, true)
    );
    expect(tail!.data).toContain("ALT-SCREEN-NEXT");
  });

  it("puts the cursor back after a scroll region for a view, not in what it persists (#18369)", async () => {
    const session = makeSession();
    feed(session, "top\r\n\x1b[2;8r\x1b[5;4Hx");
    const region = "\x1b[2;8r";
    const cursor = "\x1b[5;5H";

    expect((await session.serialize())?.data.endsWith(region + cursor)).toBe(true);
    expect((await session.serialize({ tailRows: 0 }))?.data.endsWith(region + cursor)).toBe(true);
    expect((await session.serializeScreen())?.data.endsWith(region + cursor)).toBe(true);
    expect((await session.serializeForPersistence())?.data.endsWith(region)).toBe(true);
    expect((await session.captureFinalSnapshot()).snapshot?.data.endsWith(region)).toBe(true);
  });

  it("returns null when there is nothing to read", async () => {
    const read = async () => null;
    expect(await readTailSnapshot(read, 10)).toBeNull();
  });
});
