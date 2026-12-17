import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { TerminalProcess } from "../TerminalProcess.js";
import type { SpawnContext } from "../terminalSpawn.js";
import type {
  TerminalInputWriter,
  TerminalInputWritten,
} from "../../../../shared/types/terminalInputWriter.js";

let ptyWriteMock: ReturnType<typeof vi.fn<(data: string) => void>>;

vi.mock("node-pty", () => {
  return { spawn: vi.fn() };
});

function createMockPty(): IPty {
  const pty: Partial<IPty> = {
    // Non-positive, so disposing a terminal never signals a real process.
    pid: 0,
    cols: 80,
    rows: 24,
    write: (data: string) => {
      ptyWriteMock(data);
    },
    resize: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
  };
  return pty as IPty;
}

const SPAWN_CONTEXT: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };

interface Internals {
  terminalInfo: {
    detectedAgentId?: string;
    isExited?: boolean;
  };
}

let observed = true;
const heard: TerminalInputWritten[] = [];
const liveTerminals: TerminalProcess[] = [];

function createAgentTerminal(agentId: string): TerminalProcess {
  const terminal = new TerminalProcess(
    "t-input",
    { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal", launchAgentId: agentId },
    {
      emitData: () => {},
      onExit: () => {},
      isInputObserved: () => observed,
      onInputWritten: (_id, input) => heard.push(input),
    },
    {
      agentStateService: { handleActivityState: () => {} } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    SPAWN_CONTEXT,
    createMockPty()
  );
  info(terminal).detectedAgentId = agentId;
  liveTerminals.push(terminal);
  return terminal;
}

function info(terminal: TerminalProcess): Internals["terminalInfo"] {
  return (terminal as unknown as Internals).terminalInfo;
}

function writes(): string[] {
  return ptyWriteMock.mock.calls.map((call) => call[0]);
}

const PERSON: TerminalInputWriter = { source: "person" };
const ASSISTANT: TerminalInputWriter = { source: "assistant", principal: "abc" };
const PLUGIN: TerminalInputWriter = { source: "plugin", principal: "acme.timer" };

/** What was heard, as `[kind, source]`. */
const seen = () => heard.map((input) => [input.kind, input.writer?.source ?? null]);

function submit(terminal: TerminalProcess, text: string, writer?: TerminalInputWriter): void {
  terminal.submit(
    text,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    writer
  );
}

describe("who sent a terminal its input (#18528)", () => {
  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    observed = true;
    heard.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-31T10:00:00Z"));
  });

  afterEach(() => {
    for (const terminal of liveTerminals.splice(0)) terminal.dispose();
    vi.useRealTimers();
  });

  it("reports typed keys, a paste and the Enter that sends them, never what they said", () => {
    const terminal = createAgentTerminal("claude");

    terminal.write("secret", undefined, undefined, PERSON);
    terminal.write("\x1b[200~a\rb\x1b[201~", undefined, undefined, PERSON);
    terminal.write("\r", undefined, undefined, PERSON);

    expect(heard).toEqual([
      { kind: "keys", writer: PERSON, at: Date.now() },
      { kind: "paste", writer: PERSON, at: Date.now() },
      { kind: "submit", writer: PERSON, at: Date.now() },
    ]);
  });

  it("keeps a paste split over several writes a paste, its carriage returns included", () => {
    const terminal = createAgentTerminal("claude");

    terminal.write("\x1b[200~one\r", undefined, undefined, PERSON);
    terminal.write("two\r", undefined, undefined, PERSON);
    terminal.write("\x1b[201~", undefined, undefined, PERSON);

    expect(heard.map((input) => input.kind)).toEqual(["paste", "paste", "paste"]);
  });

  it("names the sender on a submission's body and on its Enter", async () => {
    const terminal = createAgentTerminal("claude");

    submit(terminal, "do the thing", ASSISTANT);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(writes()).toEqual(["do the thing", "\r"]);
    expect(heard.map(({ kind, writer }) => ({ kind, writer }))).toEqual([
      { kind: "paste", writer: ASSISTANT },
      { kind: "submit", writer: ASSISTANT },
    ]);
  });

  it("keeps each queued submission's own sender", async () => {
    const terminal = createAgentTerminal("claude");

    submit(terminal, "from a person", PERSON);
    submit(terminal, "from an agent", ASSISTANT);
    submit(terminal, "from a plugin", PLUGIN);
    submit(terminal, "from nobody named");
    await vi.advanceTimersByTimeAsync(10_000);

    expect(seen()).toEqual([
      ["paste", "person"],
      ["submit", "person"],
      ["paste", "assistant"],
      ["submit", "assistant"],
      ["paste", "plugin"],
      ["submit", "plugin"],
      ["paste", null],
      ["submit", null],
    ]);
  });

  it("separates the draft a plugin left from the person who sends it", () => {
    const terminal = createAgentTerminal("claude");

    terminal.stage("a draft", PLUGIN);
    terminal.write("\r", undefined, undefined, PERSON);

    expect(seen()).toEqual([
      ["paste", "plugin"],
      ["submit", "person"],
    ]);
  });

  it("reports a fleet broadcast's keys with their sender", () => {
    const terminal = createAgentTerminal("claude");
    const broadcast: TerminalInputWriter = { source: "person", broadcast: true };

    expect(terminal.tryWrite("y", undefined, broadcast)).toEqual({ ok: true });
    expect(terminal.tryWrite("y\r", undefined, broadcast)).toEqual({ ok: true });

    expect(heard).toEqual([
      { kind: "keys", writer: broadcast, at: Date.now() },
      { kind: "submit", writer: broadcast, at: Date.now() },
    ]);
  });

  it("leaves out what a terminal sends by itself", () => {
    const terminal = createAgentTerminal("claude");

    for (const report of ["\x1b[I", "\x1b[O", "\x1b[12;4R", "\x1b[<0;10;5M"]) {
      terminal.write(report, undefined, undefined, PERSON);
    }

    expect(writes()).toHaveLength(4);
    expect(heard).toEqual([]);
  });

  it("reports no Enter for a submission dropped before it", async () => {
    const terminal = createAgentTerminal("claude");

    submit(terminal, "never sent", ASSISTANT);
    terminal.cancelPendingInput();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(seen()).toEqual([["paste", "assistant"]]);
  });

  it("reports nothing the pty refused", () => {
    const terminal = createAgentTerminal("claude");
    ptyWriteMock.mockImplementation(() => {
      throw new Error("EIO");
    });

    terminal.write("x", undefined, undefined, PERSON);
    terminal.tryWrite("x", undefined, PERSON);
    info(terminal).isExited = true;
    terminal.write("x", undefined, undefined, PERSON);

    expect(heard).toEqual([]);
  });

  it("works nothing out while nobody observes", async () => {
    observed = false;
    const terminal = createAgentTerminal("claude");

    terminal.write("x", undefined, undefined, PERSON);
    submit(terminal, "prompt", ASSISTANT);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(writes()).toEqual(["x", "prompt", "\r"]);
    expect(heard).toEqual([]);
  });
});
