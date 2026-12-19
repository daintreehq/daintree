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
    agentState?: string;
    waitingReason?: string;
    workingDialogVisible?: boolean;
    lastHandback?: unknown;
    approvalHeldSince?: number;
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

  describe("an Enter on a dialog (#18538)", () => {
    const AT_PROMPT = { agentState: "waiting", waitingReason: "prompt" };
    const AT_APPROVAL = { agentState: "waiting", waitingReason: "approval" };
    const OVER_TURN = { agentState: "working", workingDialogVisible: true };

    it.each([
      ["a prompt", AT_PROMPT, undefined],
      ["an approval dialog", AT_APPROVAL, true],
      ["a menu over the turn", OVER_TURN, true],
      ["a turn with no menu", { agentState: "working" }, undefined],
    ])("says whether the Enter on %s met a dialog", (_label, state, dialogBeforeWrite) => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), state);

      const handback = { message: null, report: "needs-you", observedAt: 1, truncated: false };
      info(terminal).lastHandback = handback;

      terminal.write("\r", undefined, undefined, PERSON);
      // Only an Enter that reaches the prompt drops the handback, as before.
      expect(info(terminal).lastHandback).toBe(dialogBeforeWrite ? handback : undefined);
      expect(terminal.tryWrite("\r", undefined, PERSON)).toEqual({ ok: true });

      const submit = {
        kind: "submit",
        writer: PERSON,
        ...(dialogBeforeWrite ? { dialogBeforeWrite } : {}),
        at: Date.now(),
      };
      expect(heard).toEqual([submit, submit]);
    });

    it("leaves it unsaid for an approval held over a screen that no longer reads as one", () => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), AT_APPROVAL, { approvalHeldSince: 1 });

      terminal.write("\r", undefined, undefined, PERSON);
      expect(terminal.tryWrite("\r", undefined, PERSON)).toEqual({ ok: true });

      expect(heard).toEqual([
        { kind: "submit", writer: PERSON, at: Date.now() },
        { kind: "submit", writer: PERSON, at: Date.now() },
      ]);
    });

    it("hands a held approval to the state service alone, flushing nothing and ending no stop", () => {
      const terminal = createAgentTerminal("claude");
      const internals = terminal as unknown as {
        terminalInfo: { spawnedAt: number };
        deps: { agentStateService: { handleActivityState: (...args: unknown[]) => void } };
        flushAgentOutput(): void;
        noteCodexStopState(): void;
        handleAnalysisActivityState(spawnedAt: number, state: "idle", metadata: object): void;
      };
      const handled = vi.spyOn(internals.deps.agentStateService, "handleActivityState");
      const flushed = vi.spyOn(internals, "flushAgentOutput");
      const stops = vi.spyOn(internals, "noteCodexStopState");
      const held = { trigger: "pattern", approvalHeld: true };

      internals.handleAnalysisActivityState(internals.terminalInfo.spawnedAt, "idle", held);
      expect(handled).toHaveBeenCalledWith(expect.anything(), "idle", held);
      expect(flushed).not.toHaveBeenCalled();
      expect(stops).not.toHaveBeenCalled();

      internals.handleAnalysisActivityState(internals.terminalInfo.spawnedAt, "idle", {
        trigger: "pattern",
      });
      expect(flushed).toHaveBeenCalledTimes(1);
      expect(stops).toHaveBeenCalledTimes(1);
    });

    it("leaves it unsaid after a rebuilt monitor inherits an approval it never read", () => {
      const terminal = createAgentTerminal("claude");
      const delegate = (
        terminal as unknown as {
          createWorkerAnalysisDelegate(): { onMonitorReseeded?(since: number): void };
        }
      ).createWorkerAnalysisDelegate();
      Object.assign(info(terminal), AT_PROMPT);
      delegate.onMonitorReseeded?.(42);
      expect(info(terminal).approvalHeldSince).toBeUndefined();

      Object.assign(info(terminal), AT_APPROVAL);
      delegate.onMonitorReseeded?.(42);
      terminal.write("\r", undefined, undefined, PERSON);

      expect(info(terminal).approvalHeldSince).toBe(42);
      expect(heard).toEqual([{ kind: "submit", writer: PERSON, at: Date.now() }]);
    });

    it("says it only of an Enter", () => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), AT_APPROVAL);

      terminal.write("2", undefined, undefined, PERSON);
      terminal.write("\x1b[200~a\rb\x1b[201~", undefined, undefined, PERSON);
      terminal.write("\x1b\r", undefined, undefined, PERSON);
      terminal.write("\x1b[200~a\x1b[201~\r", undefined, undefined, PERSON);

      expect(heard.map(({ kind, dialogBeforeWrite }) => [kind, dialogBeforeWrite])).toEqual([
        ["keys", undefined],
        ["paste", undefined],
        ["keys", undefined],
        ["submit", true],
      ]);
    });

    it("goes by what the host read before the analysis heard the keys", () => {
      const terminal = createAgentTerminal("claude");
      const analysis = (
        terminal as unknown as {
          inputController: {
            host: { analysis: { hasMonitor(): boolean; notifyInput(data: string): void } };
          };
        }
      ).inputController.host.analysis;
      let next: Record<string, unknown> = AT_PROMPT;
      // In-thread, the analysis can move the state on before the write returns.
      vi.spyOn(analysis, "hasMonitor").mockReturnValue(true);
      vi.spyOn(analysis, "notifyInput").mockImplementation(() => {
        Object.assign(info(terminal), next);
      });

      Object.assign(info(terminal), AT_APPROVAL);
      terminal.write("\r", undefined, undefined, PERSON);
      Object.assign(info(terminal), AT_APPROVAL);
      terminal.tryWrite("\r", undefined, PERSON);
      next = AT_APPROVAL;
      Object.assign(info(terminal), AT_PROMPT);
      terminal.write("\r", undefined, undefined, PERSON);

      expect(heard.map((input) => input.dialogBeforeWrite)).toEqual([true, true, undefined]);
    });

    it("marks the submit lane's Enter by the same reading", async () => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), AT_APPROVAL);

      submit(terminal, "2", PERSON);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(writes()).toEqual(["2", "\r"]);
      expect(heard.map(({ kind, dialogBeforeWrite }) => [kind, dialogBeforeWrite])).toEqual([
        ["paste", undefined],
        ["submit", true],
      ]);
    });

    it("marks a large write sent the long way round", () => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), AT_APPROVAL);

      expect(terminal.tryWrite(`${"x".repeat(600)}\r`, undefined, PERSON)).toEqual({ ok: true });

      expect(heard).toEqual([
        { kind: "submit", writer: PERSON, dialogBeforeWrite: true, at: Date.now() },
      ]);
    });

    it("reports nothing when the pty refused the Enter", () => {
      const terminal = createAgentTerminal("claude");
      Object.assign(info(terminal), AT_APPROVAL);
      ptyWriteMock.mockImplementation(() => {
        throw new Error("EIO");
      });

      terminal.write("\r", undefined, undefined, PERSON);
      expect(terminal.tryWrite("\r", undefined, PERSON)).toMatchObject({ ok: false });

      expect(ptyWriteMock).toHaveBeenCalledTimes(2);
      expect(heard).toEqual([]);
    });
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
