import { afterEach, describe, expect, it, vi } from "vitest";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import type { WorkerToHostMessage } from "../analysisWorkerProtocol.js";

const sessions: AnalysisSession[] = [];

afterEach(() => {
  while (sessions.length) sessions.pop()?.free();
});

describe("AnalysisSession titles (#18369)", () => {
  it("sends each title the worker mirror parses, stamped with its feed and pty", async () => {
    const messages: WorkerToHostMessage[] = [];
    const session = new AnalysisSession(
      {
        terminalId: "titled",
        cols: 40,
        rows: 10,
        scrollback: 100,
        restore: false,
        spawnedAt: 7,
        epoch: 3,
      },
      (message) => messages.push(message)
    );
    sessions.push(session);

    session.feedChunk("\x1b]0;Fix the", { agentLive: true });
    session.feedChunk(" login flow\x07", { agentLive: true });
    session.feedChunk("\x1b]2;Run the tests\x1b\\", { agentLive: true });

    await vi.waitFor(() =>
      expect(messages.filter((message) => message.type === "title")).toHaveLength(2)
    );
    expect(messages.filter((message) => message.type === "title")).toEqual([
      { type: "title", terminalId: "titled", title: "Fix the login flow", epoch: 3, spawnedAt: 7 },
      { type: "title", terminalId: "titled", title: "Run the tests", epoch: 3, spawnedAt: 7 },
    ]);
  });
});
