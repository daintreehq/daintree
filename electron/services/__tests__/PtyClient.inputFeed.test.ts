import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { EventEmitter } from "events";
import { COMPOSER_PROMPT_OWNER } from "../../../shared/utils/terminalInputProvenance.js";

const shared = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("events") as typeof import("events");
  const appEmitter = new EventEmitter();
  const appMock = Object.assign(appEmitter, {
    getPath: vi.fn().mockReturnValue("/mock/user/data"),
  });
  return {
    forkMock: vi.fn(),
    tracker: {
      removeTrashed: vi.fn(),
      persistTrashed: vi.fn(),
      clearAll: vi.fn(),
    },
    appMock,
    ingestHostLogEvent: vi.fn(),
  };
});

vi.mock("electron", () => ({
  utilityProcess: {
    fork: shared.forkMock,
  },
  UtilityProcess: EventEmitter,
  MessagePortMain: class {},
  app: shared.appMock,
}));

vi.mock("../TrashedPidTracker.js", () => ({
  getTrashedPidTracker: () => shared.tracker,
}));

vi.mock("../../utils/logger.js", () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  isValidLogOverrideLevel: vi.fn(() => true),
  ingestHostLogEvent: shared.ingestHostLogEvent,
}));

interface MockUtilityProcess extends EventEmitter {
  postMessage: Mock;
  kill: Mock;
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid?: number;
}

function createMockChild(): MockUtilityProcess {
  return Object.assign(new EventEmitter(), {
    postMessage: vi.fn(),
    kill: vi.fn(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    pid: 321,
  });
}

describe("PtyClient terminal input feed (#18528)", () => {
  let mockChild: MockUtilityProcess;
  let PtyClientClass: typeof import("../PtyClient.js").PtyClient;
  let feed: typeof import("../pty/terminalInputFeed.js");
  let client: import("../PtyClient.js").PtyClient;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    shared.appMock.removeAllListeners();
    mockChild = createMockChild();
    shared.forkMock.mockReturnValue(mockChild);
    ({ PtyClient: PtyClientClass } = await import("../PtyClient.js"));
    feed = await import("../pty/terminalInputFeed.js");
    vi.useFakeTimers();
    client = new PtyClientClass();
  });

  afterEach(() => {
    client.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const ready = () => mockChild.emit("message", { type: "ready" });
  const sent = (type: string) =>
    mockChild.postMessage.mock.calls
      .map((call: unknown[]) => call[0] as Record<string, unknown>)
      .filter((message) => message?.type === type);

  it("tells a ready host when input is first wanted and when it no longer is", () => {
    ready();
    expect(sent("set-input-observed")).toEqual([]);

    const first = feed.observeTerminalInput(vi.fn());
    const second = feed.observeTerminalInput(vi.fn());
    first();
    expect(sent("set-input-observed").map((m) => m.observed)).toEqual([true]);
    second();
    expect(sent("set-input-observed").map((m) => m.observed)).toEqual([true, false]);
  });

  it("tells a host that starts later, or starts again", () => {
    const stop = feed.observeTerminalInput(vi.fn());
    expect(sent("set-input-observed")).toEqual([]);
    ready();
    expect(sent("set-input-observed").map((m) => m.observed)).toEqual([true]);
    stop();
  });

  it("tells the host that replaces a crashed one", () => {
    const stop = feed.observeTerminalInput(vi.fn());
    ready();
    const restarted = createMockChild();
    shared.forkMock.mockReturnValue(restarted);
    vi.spyOn(Math, "random").mockReturnValue(0);
    mockChild.emit("exit", 1);
    vi.advanceTimersByTime(200);
    restarted.emit("message", { type: "ready" });

    expect(restarted.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "set-input-observed", observed: true })
    );
    stop();
  });

  it("publishes a write under the project of the run that took it, not the id's project now", () => {
    ready();
    client.spawn("t1", { cwd: "/repo", cols: 80, rows: 24, projectId: "p1" });
    client.kill("t1");
    client.spawn("t1", { cwd: "/other", cols: 80, rows: 24, projectId: "p2" });
    expect(client.getTerminalProjectId("t1")).toBe("p2");
    const listener = vi.fn();
    const stop = feed.observeTerminalInput(listener);
    const input = { kind: "submit", writer: { source: "person" }, at: 4 };

    mockChild.emit("message", { type: "input-written", id: "t1", projectId: "p1", input });

    expect(listener).toHaveBeenCalledWith({ terminalId: "t1", projectId: "p1", input });
    stop();
  });

  it("carries the dialog an Enter met, and leaves an older host's write without it (#18538)", () => {
    ready();
    const listener = vi.fn();
    const stop = feed.observeTerminalInput(listener);
    const marked = { kind: "submit", writer: { source: "person" }, dialogBeforeWrite: true, at: 4 };
    const older = { kind: "submit", writer: { source: "person" }, at: 5 };

    for (const input of [marked, older]) {
      mockChild.emit("message", { type: "input-written", id: "t1", projectId: "p1", input });
    }

    const person = { source: "person" };
    expect(listener.mock.calls).toEqual([
      [
        {
          terminalId: "t1",
          projectId: "p1",
          input: { kind: "submit", writer: person, dialogBeforeWrite: true, at: 4 },
        },
      ],
      [{ terminalId: "t1", projectId: "p1", input: { kind: "submit", writer: person, at: 5 } }],
    ]);
    stop();
  });

  it("names an owned write's assistant, a composer's person, and nobody otherwise", () => {
    ready();
    client.spawn("t1", { cwd: "/repo", cols: 80, rows: 24 });
    client.write("t1", "a");
    client.write("t1", "b", undefined, "owner-1");
    client.write("t1", "c", undefined, "owner-1", { source: "daintree" });
    expect(sent("write").map((m) => m.writer)).toEqual([
      undefined,
      feed.assistantInputWriter("owner-1"),
      { source: "daintree" },
    ]);

    const submitOwned = (owner: string | undefined) =>
      client.submit(
        "t1",
        "go",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        owner
      );
    submitOwned(undefined);
    submitOwned("owner-1");
    submitOwned(COMPOSER_PROMPT_OWNER);
    expect(sent("submit").map((m) => m.writer)).toEqual([
      undefined,
      feed.assistantInputWriter("owner-1"),
      { source: "person" },
    ]);
  });
});
