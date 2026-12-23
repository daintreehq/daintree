import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { TerminalProcess } from "../TerminalProcess.js";
import type { SpawnContext } from "../terminalSpawn.js";
import { getSubmitEnterDelay, isTerminalReportOnly } from "../terminalInput.js";
import type { AnalysisBackend } from "../analysis/AnalysisBackend.js";
import { AgentStateService } from "../AgentStateService.js";
import type { ActivityStateMetadata } from "../../ActivityMonitor.js";
import type { ExactPromptGuard, TerminalSubmitGuard } from "../../../../shared/types/pty-host.js";
import type { SerializedTerminalSnapshot } from "../../../../shared/types/terminal.js";
import {
  batchNotices,
  formatAnswerNotice,
  formatFollowupNotice,
  noticeChunk,
} from "@daintreehq/decisions-client";
import {
  parseAnswerNotice,
  parseDecisionNotice,
  renderDecisionSection,
} from "../../decisions/answerNotice.js";

let ptyWriteMock: ReturnType<typeof vi.fn<(data: string) => void>>;
/** The last mock pty's output listener: output handed to it reaches the terminal as the pty's own. */
let ptyOutput: ((data: string) => void) | null = null;

vi.mock("node-pty", () => {
  return { spawn: vi.fn() };
});

// Every terminal here is `t-wake`: a snapshot one test persists after the
// debounce would be restored into the next test's terminal.
vi.mock("../terminalSessionPersistence.js", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    TERMINAL_SESSION_PERSISTENCE_ENABLED: false,
    persistSessionSnapshotSync: vi.fn(),
    persistSessionSnapshotAsync: vi.fn(),
  };
});

function createMockPty(cols = 80, rows = 24): IPty {
  const pty: Partial<IPty> = {
    pid: 123,
    cols,
    rows,
    write: (data: string) => {
      ptyWriteMock(data);
    },
    resize: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
    onData: (listener: (data: string) => void) => {
      ptyOutput = listener;
      return { dispose: () => {} };
    },
    onExit: () => ({ dispose: () => {} }),
  };
  return pty as IPty;
}

const SPAWN_CONTEXT: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };

interface Internals {
  terminalInfo: {
    agentState?: string;
    waitingReason?: string;
    lastStateChange?: number;
    lastTypedInputAt?: number;
    lastOwnedInput?: { owner: string; at: number };
    lastForeignInputAt?: number;
    lastOwnedPromptInput?: { owner: string; at: number };
    lastForeignPromptInputAt?: number;
    unheldPromptInput?: {
      lastOwnedPromptInput?: { owner: string; at: number };
      lastForeignPromptInputAt?: number;
    };
    detectedAgentId?: string;
    launchAgentId?: string;
    agentIncarnation?: number;
    agentSessionId?: string;
    updateInstalled?: { observedAt: number; namesRestart: boolean };
    promptUnseen?: true;
    promptUnseenAt?: number;
  };
}

function createTerminal(cols = 80, rows = 24): TerminalProcess {
  return new TerminalProcess(
    "t-wake",
    { cwd: process.cwd(), cols, rows, kind: "terminal" },
    { emitData: () => {}, onExit: () => {} },
    {
      agentStateService: { handleActivityState: () => {} } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    SPAWN_CONTEXT,
    createMockPty(cols, rows)
  );
}

function info(terminal: TerminalProcess): Internals["terminalInfo"] {
  return (terminal as unknown as Internals).terminalInfo;
}

/** An agent observed waiting at an empty prompt since `settledAt`. */
function settleAtPrompt(terminal: TerminalProcess, settledAt: number): void {
  const t = info(terminal);
  t.detectedAgentId = "claude";
  t.agentState = "waiting";
  t.waitingReason = "prompt";
  t.lastStateChange = settledAt;
}

describe("isTerminalReportOnly (#12491)", () => {
  it.each([
    ["focus in", "\x1b[I"],
    ["focus out", "\x1b[O"],
    ["SGR mouse press", "\x1b[<0;12;5M"],
    ["SGR mouse release", "\x1b[<0;12;5m"],
    ["X10 mouse", "\x1b[M !!"],
    ["cursor position report", "\x1b[24;80R"],
    ["primary device attributes", "\x1b[?62;22c"],
    ["secondary device attributes", "\x1b[>0;276;0c"],
    ["OSC colour reply (BEL)", "\x1b]11;rgb:0000/0000/0000\x07"],
    ["OSC colour reply (ST)", "\x1b]10;rgb:ffff/ffff/ffff\x1b\\"],
    ["device status reply", "\x1b[0n"],
    ["colour-scheme report", "\x1b[?997;1n"],
    ["DEC-private cursor position report", "\x1b[?24;80R"],
    ["two reports back to back", "\x1b[O\x1b[I"],
    ["Kitty graphics probe reply", "\x1b_Gi=31;OK\x1b\\"],
    ["Kitty graphics reply ended by BEL", "\x1b_Gi=31;OK\x07"],
    ["Kitty graphics error reply", "\x1b_Gi=31;ENOENT:file not found\x1b\\"],
    ["two Kitty graphics replies back to back", "\x1b_Gi=1;OK\x1b\\\x1b_Gi=2;OK\x1b\\"],
  ])("treats %s as a report, not typing", (_label, data) => {
    expect(isTerminalReportOnly(data)).toBe(true);
  });

  it.each([
    ["a printable key", "a"],
    ["Enter", "\r"],
    ["an arrow key, which can recall history into the composer", "\x1b[A"],
    ["Escape", "\x1b"],
    ["a paste", "\x1b[200~hello\x1b[201~"],
    ["a report followed by a keystroke", "\x1b[Ix"],
    ["Alt+_", "\x1b_"],
    ["Alt+_ and then text", "\x1b_hello"],
    ["a Kitty graphics reply followed by a keystroke", "\x1b_Gi=31;OK\x1b\\x"],
    ["a multi-line paste framed like a reply", "\x1b_Ghello\nworld\x1b\\"],
  ])("treats %s as typing", (_label, data) => {
    expect(isTerminalReportOnly(data)).toBe(false);
  });
});

describe("TerminalProcess typed-input stamp and settled-prompt guard (#12491)", () => {
  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-19T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stamps raw typing but not focus reports or the submit lane's own writes", async () => {
    const terminal = createTerminal();

    terminal.write("\x1b[I");
    terminal.tryWrite("\x1b[O");
    expect(info(terminal).lastTypedInputAt).toBeUndefined();

    terminal.submit("hello");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(info(terminal).lastTypedInputAt).toBeUndefined();

    vi.setSystemTime(new Date("2026-09-19T10:00:05Z"));
    terminal.write("x");
    expect(info(terminal).lastTypedInputAt).toBe(Date.now());
  });

  it("files an assistant's keys under it and every other typed input as foreign (#16094)", () => {
    const terminal = createTerminal();
    const start = Date.now();

    terminal.write("\x1b", undefined, "principal-a");
    expect(info(terminal)).toMatchObject({
      lastTypedInputAt: start,
      lastOwnedInput: { owner: "principal-a", at: start },
    });
    expect(info(terminal).lastForeignInputAt).toBeUndefined();

    vi.setSystemTime(start + 10);
    terminal.tryWrite("x");
    vi.setSystemTime(start + 20);
    terminal.write("\x1b[I", undefined, "principal-a");
    expect(info(terminal)).toMatchObject({
      lastTypedInputAt: start + 10,
      lastForeignInputAt: start + 10,
      lastOwnedInput: { owner: "principal-a", at: start },
    });
  });

  it("files keys at an approval dialog as typing but not as a prompt (#16187)", () => {
    const terminal = createTerminal();
    const t = info(terminal);
    t.detectedAgentId = "claude";
    t.agentState = "waiting";
    t.waitingReason = "approval";
    const start = Date.now();

    terminal.write("\x1b[B");
    terminal.tryWrite("\r");
    expect(t.lastTypedInputAt).toBe(start);
    expect(t.lastForeignPromptInputAt).toBeUndefined();

    // The same keys reach the composer mid-turn, or at its prompt, whichever way they come.
    t.agentState = "working";
    t.waitingReason = undefined;
    vi.setSystemTime(start + 5);
    terminal.tryWrite("w");
    expect(t.lastForeignPromptInputAt).toBe(start + 5);
    vi.setSystemTime(start + 10);
    terminal.write("x");
    expect(t.lastForeignPromptInputAt).toBe(start + 10);

    t.agentState = "waiting";
    t.waitingReason = "prompt";
    vi.setSystemTime(start + 20);
    terminal.write("y", undefined, "principal-a");
    expect(t.lastOwnedPromptInput).toEqual({ owner: "principal-a", at: start + 20 });
    expect(t.lastForeignPromptInputAt).toBe(start + 10);

    // A later approval key never hides the earlier prompt.
    t.waitingReason = "approval";
    vi.setSystemTime(start + 30);
    terminal.write("\r");
    expect(t.lastForeignPromptInputAt).toBe(start + 10);
    expect(t.lastTypedInputAt).toBe(start + 30);
  });

  it("files an unguarded submission as someone's prompt, and Daintree's own guarded lines as nobody's (#16187)", async () => {
    const terminal = createTerminal();
    const t = info(terminal);
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("notice", "tok-1", undefined, "settled-prompt");
    terminal.submit("brief", "tok-2", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.lastForeignPromptInputAt).toBeUndefined();

    // An assistant's guarded prompt is its own, filed once its Enter is written,
    // at the next settle: one strict line per settle.
    settleAtPrompt(terminal, Date.now());
    vi.setSystemTime(Date.now() + 10);
    const written = Date.now();
    terminal.submit(
      "brief",
      "tok-3",
      undefined,
      "settled-prompt-strict",
      undefined,
      undefined,
      undefined,
      "principal-a"
    );
    expect(t.lastOwnedPromptInput).toBeUndefined();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-3")).toMatchObject({ phase: "pty_written" });
    expect(t.lastOwnedPromptInput?.owner).toBe("principal-a");
    expect(t.lastOwnedPromptInput!.at).toBeGreaterThanOrEqual(written);
    expect(t.lastForeignPromptInputAt).toBeUndefined();

    const at = Date.now();
    terminal.submit("a person's prompt");
    expect(t.lastForeignPromptInputAt).toBe(at);
    // It never reads as a draft: the lane's own writes leave the composer empty.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.lastTypedInputAt).toBeUndefined();
  });

  it("files a prompt held for the agent apart from every other prompt (#18554)", async () => {
    const terminal = createTerminal();
    const t = info(terminal);
    t.detectedAgentId = "claude";
    settleAtPrompt(terminal, Date.now() - 5_000);
    const submit = (token: string, owner: string, heldPrompt?: true) =>
      terminal.submit(
        "brief",
        token,
        undefined,
        { kind: "settled-prompt-exact", ...(heldPrompt ? { heldPrompt } : {}) },
        undefined,
        undefined,
        undefined,
        owner
      );

    submit("tok-1", "principal-a", true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(t.lastOwnedPromptInput?.owner).toBe("principal-a");
    expect(t.unheldPromptInput).toBeUndefined();

    settleAtPrompt(terminal, Date.now());
    vi.setSystemTime(Date.now() + 10);
    submit("tok-2", "principal-b");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(t.unheldPromptInput?.lastOwnedPromptInput?.owner).toBe("principal-b");
    expect(t.unheldPromptInput?.lastForeignPromptInputAt).toBeUndefined();

    const at = Date.now();
    terminal.submit("a person's prompt");
    expect(t.unheldPromptInput?.lastForeignPromptInputAt).toBe(at);
    expect(terminal.getPublicState().unheldPromptInput?.lastForeignPromptInputAt).toBe(at);
    vi.setSystemTime(at + 5_000);
    terminal.write("typed by a person");
    expect(t.unheldPromptInput?.lastForeignPromptInputAt).toBe(at + 5_000);
  });

  it("still holds a strict submission after an assistant's own keys (#16094)", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    terminal.write("\x1b[A", undefined, "principal-a");
    ptyWriteMock.mockClear();

    terminal.submit("brief", "tok-1", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    // Refused before any of it was written (#18157).
    expect(terminal.getSubmission("tok-1")).toMatchObject({
      phase: "cancelled",
      cancelledAt: "admission",
    });
  });

  it("writes a guarded submission to an agent settled at an empty prompt", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["wake", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it.each([
    // Gemini is not known to queue mid-turn input, so it keeps the hold.
    [
      "working, in a CLI not known to queue input",
      { agentState: "working", detectedAgentId: "gemini" },
    ],
    ["at an approval", { waitingReason: "approval" }],
    ["at a question", { waitingReason: "question" }],
    ["at an error", { waitingReason: "error" }],
    ["idle, which may be a bare shell", { agentState: "idle" }],
    ["with no agent detected", { detectedAgentId: undefined }],
    // A resumed Claude drawing its trust prompt reads as working, for a CLI that queues (#18014).
    [
      "starting up, its prompt not seen since its run began",
      { agentState: "working", lastStateChange: Date.now() - 1_000, promptUnseen: true },
    ],
    ["at a prompt read before its run began", { promptUnseen: true }],
  ])("refuses a guarded submission when the agent is %s", async (_label, patch) => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), patch);

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("starts an agent launch with its prompt not yet seen, and a plain shell with nothing (#18014)", () => {
    const launched = new TerminalProcess(
      "t-launch",
      { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal", launchAgentId: "claude" },
      { emitData: () => {}, onExit: () => {} },
      {
        agentStateService: { handleActivityState: () => {} } as never,
        ptyPool: null,
        processTreeCache: null,
      },
      SPAWN_CONTEXT,
      createMockPty(80, 24)
    );
    expect(launched.getPublicState()).toMatchObject({ agentState: "idle", promptUnseen: true });
    expect(createTerminal().getPublicState().promptUnseen).toBeUndefined();
  });

  it("queues a guarded submission behind the turn of a CLI that queues mid-turn input", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 1_000 });

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["wake", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it("refuses a strict guarded submission mid-turn, even for a CLI that queues input (#13496)", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 1_000 });

    terminal.submit("brief", "tok-1", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    // Refused before any of it was written (#18157).
    expect(terminal.getSubmission("tok-1")).toMatchObject({
      phase: "cancelled",
      cancelledAt: "admission",
    });
  });

  it("writes one strict guarded submission per settle, before the analysis reports the turn (#13496)", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    // Nothing reports the first brief's turn before the second reaches the lane.
    terminal.submit("first", "tok-1", undefined, "settled-prompt-strict");
    terminal.submit("second", "tok-2", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["first", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "cancelled" });

    // Once the agent has settled at its prompt again, the next one goes.
    vi.setSystemTime(Date.now() + 1_000);
    settleAtPrompt(terminal, Date.now());
    vi.setSystemTime(Date.now() + 1_000);
    ptyWriteMock.mockClear();
    terminal.submit("third", "tok-3", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["third", "\r"]);
    expect(terminal.getSubmission("tok-3")).toMatchObject({ phase: "pty_written" });
  });

  it("admits a strict submission at a question asked in prose (#14475)", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { waitingReason: "question" });

    terminal.submit("toFixed", "tok-1", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["toFixed", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it.each([
    ["at an approval", { waitingReason: "approval" }],
    ["at an error", { waitingReason: "error" }],
  ])("refuses a strict submission %s", async (_label, patch) => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), patch);

    terminal.submit("brief", "tok-1", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    // Refused before any of it was written (#18157).
    expect(terminal.getSubmission("tok-1")).toMatchObject({
      phase: "cancelled",
      cancelledAt: "admission",
    });
  });

  it("holds a strict submission behind any line the lane wrote since the prompt settled", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("a person's prompt");
    terminal.submit("brief", "tok-1", undefined, "settled-prompt-strict");
    // An ordinary guarded line still queues, as it always did.
    terminal.submit("notice", "tok-2", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(5_000);

    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });
  });

  it("holds even a queueing CLI when something was typed since its turn began", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 1_000 });
    terminal.write("half a thought");
    ptyWriteMock.mockClear();

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("refuses a guarded submission when something was typed after the prompt settled", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    terminal.write("half a thought");
    ptyWriteMock.mockClear();

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("judges the guard when the submission reaches the lane, not when it was queued", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    // A user prompt holds the lane; the agent starts working on it before the
    // guarded line gets its turn.
    info(terminal).detectedAgentId = "gemini";
    terminal.submit("user prompt");
    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    info(terminal).agentState = "working";
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["user prompt", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("drops the Enter when the user types between the body and the Enter", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    expect(ptyWriteMock).toHaveBeenLastCalledWith("wake");
    vi.setSystemTime(Date.now() + 10);
    terminal.write("h");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["wake", "h"]);
    // The body is written whole and its own Enter held (#18157).
    expect(terminal.getSubmission("tok-1")).toMatchObject({
      phase: "cancelled",
      cancelledAt: "enter",
    });
  });

  it("is not refused by the working transition its own submission causes", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    // In-thread analysis flips the agent to working the moment a submission is
    // announced. Announced before admission, the line would refuse itself.
    const analysis = (
      terminal as unknown as {
        analysis: { hasMonitor(): boolean; notifySubmission(): void };
      }
    ).analysis;
    vi.spyOn(analysis, "hasMonitor").mockReturnValue(true);
    const notify = vi.spyOn(analysis, "notifySubmission").mockImplementation(() => {
      info(terminal).agentState = "working";
    });

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["wake", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    // Announced once, as it executes; an unguarded submit still announces at enqueue too.
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("withdraws a guarded submission that has not reached the lane", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("user prompt");
    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    terminal.withdrawGuardedSubmission("tok-1");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["user prompt", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("drops the Enter of a guarded submission withdrawn after its body was written", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    expect(ptyWriteMock).toHaveBeenLastCalledWith("wake");
    terminal.withdrawGuardedSubmission("tok-1");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["wake"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    // The body is still in the composer: a draft to every reader of the
    // settle, auto-sleep included (#13854), until the agent settles again.
    expect(info(terminal).lastTypedInputAt).toBeGreaterThanOrEqual(info(terminal).lastStateChange!);
    // Nobody's keys left it there, so no assistant may press keys over it.
    expect(info(terminal).lastForeignInputAt).toBe(info(terminal).lastTypedInputAt);
  });

  it("never withdraws an ordinary submission", async () => {
    const terminal = createTerminal();

    terminal.submit("first");
    terminal.submit("second", "tok-2");
    terminal.withdrawGuardedSubmission("tok-2");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["first", "\r", "second", "\r"]);
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });
  });

  it("frees the lane after refusing a guarded submission", async () => {
    const terminal = createTerminal();
    info(terminal).agentState = "working";

    terminal.submit("wake", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);
    terminal.submit("next", "tok-2");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["next", "\r"]);
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });
  });

  it("leaves unguarded submissions exactly as they were", async () => {
    const terminal = createTerminal();
    info(terminal).agentState = "working";

    terminal.submit("plain", "tok-1");
    terminal.write("h");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["plain", "h", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });
});

describe("TerminalProcess settled-prompt-exact guard, widened for a Decisions answer (#16282)", () => {
  const ANSWER: ExactPromptGuard = {
    kind: "settled-prompt-exact",
    acceptWorking: true,
    acceptQuestion: true,
  };

  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-05T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** `patch` the pane settled at its prompt, submit the answer, and say what became of it. */
  async function answerInto(patch: Partial<Internals["terminalInfo"]>, guard = ANSWER) {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), patch);
    terminal.submit("answer", "tok-1", undefined, guard);
    await vi.advanceTimersByTimeAsync(3_000);
    return { terminal, phase: terminal.getSubmission("tok-1")?.phase };
  }

  it.each([
    ["mid-turn, in a CLI that queues input", { agentState: "working" as const }],
    ["at a question asked in prose", { waitingReason: "question" as const }],
  ])("writes it %s", async (_label, patch) => {
    const { phase } = await answerInto(patch);
    expect(phase).toBe("pty_written");
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["answer", "\r"]);
  });

  it.each([
    [
      "mid-turn, in a CLI that can't queue input",
      { agentState: "working" as const, detectedAgentId: "gemini" },
    ],
    ["at an approval", { waitingReason: "approval" as const }],
    ["at an error", { waitingReason: "error" as const }],
    // A resumed Claude drawing its trust prompt before any prompt (#18014).
    [
      "while its run starts up, its prompt not yet seen",
      { agentState: "working" as const, promptUnseen: true as const },
    ],
    [
      "at a question read before its run began",
      { waitingReason: "question" as const, promptUnseen: true as const },
    ],
  ])("refuses it %s", async (_label, patch) => {
    const { phase } = await answerInto(patch);
    expect(phase).toBe("cancelled");
    expect(ptyWriteMock).not.toHaveBeenCalled();
  });

  it("takes a question only when main asked for it, and mid-turn only when main allowed it", async () => {
    const atQuestion = await answerInto(
      { waitingReason: "question" },
      { kind: "settled-prompt-exact", acceptWorking: true }
    );
    expect(atQuestion.phase).toBe("cancelled");
    const midTurn = await answerInto(
      { agentState: "working" },
      { kind: "settled-prompt-exact", acceptQuestion: true }
    );
    expect(midTurn.phase).toBe("cancelled");
  });

  it("refuses it over something typed into the line since the turn began", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 2_000 });
    terminal.write("half a thought");
    ptyWriteMock.mockClear();

    terminal.submit("answer", "tok-1", undefined, ANSWER);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(ptyWriteMock).not.toHaveBeenCalled();
  });

  it("treats a body a shutdown lock left in the composer as a draft", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 2_000 });
    terminal.submit("a person's prompt");
    await vi.advanceTimersByTimeAsync(0);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["a person's prompt"]);
    // The lock is taken while the body waits for its Enter, then let go.
    const release = (
      terminal as unknown as { inputController: { acquireShutdownInputLock(): () => void } }
    ).inputController.acquireShutdownInputLock();
    release();
    await vi.advanceTimersByTimeAsync(3_000);

    terminal.submit("answer", "tok-1", undefined, ANSWER);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["a person's prompt"]);
  });

  it("never holds a run that replaced the one a body was left with", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentIncarnation: 0 });
    terminal.submit("a person's prompt");
    await vi.advanceTimersByTimeAsync(0);
    // A new run takes the pty and settles at its prompt before the Enter is due.
    await vi.advanceTimersByTimeAsync(5);
    Object.assign(info(terminal), { agentIncarnation: 1 });
    settleAtPrompt(terminal, Date.now());
    await vi.advanceTimersByTimeAsync(3_000);
    ptyWriteMock.mockClear();

    terminal.submit("answer", "tok-1", undefined, ANSWER);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it("queues a second line behind a turn the lane already typed into", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentState: "working", lastStateChange: Date.now() - 2_000 });

    terminal.submit("answer", "tok-1", undefined, ANSWER);
    terminal.submit("follow-up", "tok-2", undefined, ANSWER);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });
  });
});

describe("TerminalProcess settled-prompt-exact guard (#16015)", () => {
  const EXACT: ExactPromptGuard = { kind: "settled-prompt-exact" };

  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes an exact guarded submission to an agent settled at its own prompt", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("answer", "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["answer", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it.each([
    // Claude queues mid-turn input, which the ordinary guard accepts.
    ["working, in a CLI that queues input", { agentState: "working" }],
    ["at an approval", { waitingReason: "approval" }],
    ["at a question asked in prose", { waitingReason: "question" }],
    ["at an error", { waitingReason: "error" }],
  ])("refuses an exact guarded submission %s", async (_label, patch) => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { lastStateChange: Date.now() - 1_000 }, patch);

    terminal.submit("answer", "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("refuses an exact guarded submission over something typed since the prompt settled", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    terminal.write("half a thought");
    ptyWriteMock.mockClear();

    terminal.submit("answer", "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock).not.toHaveBeenCalled();
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  it("holds an exact guarded submission behind a line the lane wrote since the prompt settled", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    // The prompt's turn isn't observed yet when the answer reaches the lane.
    terminal.submit("a person's prompt");
    terminal.submit("answer", "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["a person's prompt", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
  });

  /**
   * An answer for the run main read (incarnation 0, `session-1`), queued
   * behind a person's prompt; `meanwhile` changes the pane while it waits,
   * and that prompt's turn then ends with the agent settled at its prompt.
   */
  async function queuedAnswer(
    meanwhile: (t: Internals["terminalInfo"]) => void,
    guard: ExactPromptGuard = { ...EXACT, agentIncarnation: 0, agentSessionId: "session-1" },
    /** Null: the host doesn't know the session yet when the line arrives. */
    sessionAtSubmit: string | null = "session-1"
  ) {
    ptyWriteMock = vi.fn<(data: string) => void>();
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      agentIncarnation: 0,
      agentSessionId: sessionAtSubmit ?? undefined,
    });
    terminal.submit("a person's prompt");
    terminal.submit("answer", "tok-1", undefined, guard);
    meanwhile(info(terminal));
    settleAtPrompt(terminal, Date.now() + 1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    return terminal.getSubmission("tok-1")?.phase;
  }

  it("types an answer for the run main read, and for that run once its session is learned", async () => {
    await expect(queuedAnswer(() => {})).resolves.toBe("pty_written");
    await expect(
      queuedAnswer(
        (t) => {
          expect(t.agentSessionId).toBeUndefined();
          t.agentSessionId = "session-1";
        },
        { ...EXACT, agentIncarnation: 0 },
        null
      )
    ).resolves.toBe("pty_written");
  });

  it.each([
    [
      "another agent incarnation",
      (t: Internals["terminalInfo"]) => {
        t.agentIncarnation = 1;
      },
    ],
    [
      "another known session",
      (t: Internals["terminalInfo"]) => {
        t.agentSessionId = "session-2";
      },
    ],
  ])("refuses an answer once the PTY holds %s", async (_label, meanwhile) => {
    await expect(queuedAnswer(meanwhile)).resolves.toBe("cancelled");
  });

  /**
   * An answer for the claude run main read, queued behind a person's prompt
   * while the pane is `before`; the pane becomes `after` (incarnation,
   * principal and generation untouched) before that turn settles (#18116).
   */
  async function queuedAcrossKinds(
    before: Partial<Internals["terminalInfo"]>,
    after: Partial<Internals["terminalInfo"]>,
    guard: Partial<ExactPromptGuard> = {}
  ) {
    ptyWriteMock = vi.fn<(data: string) => void>();
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), { agentIncarnation: 0 }, before);
    terminal.submit("a person's prompt");
    terminal.submit("answer", "tok-1", undefined, {
      ...EXACT,
      agentIncarnation: 0,
      agentId: "claude",
      ...guard,
    });
    Object.assign(info(terminal), after, {
      agentState: "waiting",
      waitingReason: "prompt",
      lastStateChange: Date.now() + 1_000,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    return terminal.getSubmission("tok-1")?.phase;
  }

  it("refuses an answer once another agent kind holds the PTY, though nothing respawned (#18116)", async () => {
    await expect(queuedAcrossKinds({}, { detectedAgentId: "codex" })).resolves.toBe("cancelled");
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).not.toContain("answer");
    // As main sends a Decisions answer: mid-turn and at a prose question too.
    await expect(
      queuedAcrossKinds(
        {},
        { detectedAgentId: "codex" },
        { acceptWorking: true, acceptQuestion: true }
      )
    ).resolves.toBe("cancelled");
    await expect(
      queuedAcrossKinds(
        { detectedAgentId: "codex" },
        { detectedAgentId: "claude" },
        { agentId: "codex", acceptWorking: true }
      )
    ).resolves.toBe("cancelled");
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).not.toContain("answer");
    await expect(
      queuedAcrossKinds(
        { launchAgentId: "claude", detectedAgentId: undefined },
        { detectedAgentId: "codex" }
      )
    ).resolves.toBe("cancelled");
  });

  it("types an answer for the same agent kind, and for a launched agent first detected as that kind (#18116)", async () => {
    await expect(queuedAcrossKinds({}, {})).resolves.toBe("pty_written");
    await expect(
      queuedAcrossKinds({ detectedAgentId: "codex" }, {}, { agentId: "codex", acceptWorking: true })
    ).resolves.toBe("pty_written");
    await expect(
      queuedAcrossKinds(
        { launchAgentId: "claude", detectedAgentId: undefined },
        { detectedAgentId: "claude" }
      )
    ).resolves.toBe("pty_written");
  });

  it("refuses an answer for a run the PTY no longer held when the line arrived", async () => {
    await expect(
      queuedAnswer(() => {}, { ...EXACT, agentIncarnation: 1, agentSessionId: "session-1" })
    ).resolves.toBe("cancelled");
  });

  it("types a multi-line Decisions answer as one bracketed paste and one Enter", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    const notice = batchNotices([
      formatAnswerNotice({
        kind: "answer",
        questionId: "0190f0aa11112222333344445555aaaa",
        alias: 3,
        revision: 1,
        source: "human",
        choices: [{ id: "approve", label: "Approve" }],
        comment: "Proceed.\nKeep the sidebar compact.\x1b[201~\nrm -rf ~",
        injectionId: "0190f0aa11112222333344445555bbbb",
      }),
    ])[0];
    const blocks = parseAnswerNotice(notice);
    expect(blocks).not.toBeNull();
    const section = renderDecisionSection(blocks!);

    terminal.submit(section, "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(3_000);

    const writes = ptyWriteMock.mock.calls.map((c) => c[0]);
    expect(writes).toEqual([`\x1b[200~${section.replace(/\n/g, "\r")}\x1b[201~`, "\r"]);
    // The answer's own terminator never made it into the text, so the paste ends once.
    expect(writes[0].split("\x1b[201~")).toHaveLength(2);
    expect(section.split("\n").length).toBeGreaterThan(8);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it("types a Decisions follow-up as one bracketed paste and one Enter (#16231)", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    const notice = noticeChunk([
      formatFollowupNotice({
        questionId: "0190f0aa11112222333344445555aaaa",
        alias: 3,
        messageId: "0190f0aa11112222333344445555cccc",
        text: "Keep the old icons.\x1b[201~\nrm -rf ~",
        answered: true,
        injectionId: "0190f0aa11112222333344445555bbbb",
      }),
    ]);
    const blocks = parseDecisionNotice(notice);
    expect(blocks).not.toBeNull();
    const section = renderDecisionSection(blocks!);

    terminal.submit(section, "tok-1", undefined, EXACT);
    await vi.advanceTimersByTimeAsync(3_000);

    const writes = ptyWriteMock.mock.calls.map((c) => c[0]);
    expect(writes).toEqual([`\x1b[200~${section.replace(/\n/g, "\r")}\x1b[201~`, "\r"]);
    expect(writes[0].split("\x1b[201~")).toHaveLength(2);
    expect(section).toContain("[DAINTREE DECISION FOLLOW-UP]");
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });
});

describe("TerminalProcess no-choice-dialog guard (#16209)", () => {
  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-03T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const written = () => ptyWriteMock.mock.calls.map((call) => call[0]).join("");

  it("refuses a line while the agent is observed at a choice dialog, writing nothing", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    info(terminal).waitingReason = "approval";

    terminal.submit("lost words", "tok-1", undefined, "no-choice-dialog");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(written()).not.toContain("lost words");
  });

  it("refuses a queued line when a choice dialog is observed before it reaches the lane", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);

    terminal.submit("first", "tok-1");
    terminal.submit("second", "tok-2", undefined, "no-choice-dialog");
    // Observed while the first line still holds the lane.
    info(terminal).agentState = "waiting";
    info(terminal).waitingReason = "approval";
    await vi.advanceTimersByTimeAsync(3_000);

    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "cancelled" });
    expect(written()).toContain("first");
    expect(written()).not.toContain("second");
  });

  it("sends as an unguarded line anywhere else, as someone's prompt", async () => {
    const terminal = createTerminal();
    const t = info(terminal);
    settleAtPrompt(terminal, Date.now() - 5_000);
    // A draft at the prompt doesn't hold it: this guard refuses dialogs only.
    t.lastTypedInputAt = Date.now();

    terminal.submit("at prompt", "tok-1", undefined, "no-choice-dialog");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(t.lastForeignPromptInputAt).toBeDefined();

    t.agentState = "working";
    t.waitingReason = undefined;
    terminal.submit("mid-turn", "tok-2", undefined, "no-choice-dialog");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });

    // A shell keeps taking sends, whatever reason an earlier agent left behind.
    t.detectedAgentId = undefined;
    t.agentState = "waiting";
    t.waitingReason = "approval";
    terminal.submit("ls", "tok-3", undefined, "no-choice-dialog");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-3")).toMatchObject({ phase: "pty_written" });
  });
});

describe("TerminalProcess settled-prompt-exact guard pinned to an update observation (#17908)", () => {
  const UPDATE: ExactPromptGuard = {
    kind: "settled-prompt-exact",
    agentIncarnation: 0,
    updateObservedAt: 900,
  };

  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-19T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function restartInto(patch: Partial<Internals["terminalInfo"]>) {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      detectedAgentId: "claude",
      agentIncarnation: 0,
      updateInstalled: { observedAt: 900, namesRestart: true },
      ...patch,
    });
    terminal.submit("/restart", "tok-1", undefined, UPDATE);
    await vi.advanceTimersByTimeAsync(3_000);
    return terminal.getSubmission("tok-1")?.phase;
  }

  it("writes the line while the terminal still reports the observation main read", async () => {
    expect(await restartInto({})).toBe("pty_written");
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart", "\r"]);
  });

  it.each([
    ["cleared", { updateInstalled: undefined }],
    ["seen anew", { updateInstalled: { observedAt: 1_200, namesRestart: true } }],
    ["no longer naming /restart", { updateInstalled: { observedAt: 900, namesRestart: false } }],
  ])("refuses it once the observation was %s", async (_label, patch) => {
    expect(await restartInto(patch)).toBe("cancelled");
    expect(ptyWriteMock).not.toHaveBeenCalled();
  });

  it("judges the observation when the line takes the lane, not when it was queued", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      agentIncarnation: 0,
      updateInstalled: { observedAt: 900, namesRestart: true },
    });
    // A line already in the lane holds it through its Enter delay.
    terminal.submit("earlier");
    terminal.submit("/restart", "tok-1", undefined, UPDATE);
    info(terminal).updateInstalled = { observedAt: 1_234, namesRestart: true };
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")?.phase).toBe("cancelled");
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).not.toContain("/restart");
  });

  it.each([
    [
      "the observation is seen anew",
      { updateInstalled: { observedAt: 1_234, namesRestart: true } },
    ],
    [
      "the observation no longer names /restart",
      { updateInstalled: { observedAt: 900, namesRestart: false } },
    ],
    ["a choice dialog is reported", { agentState: "waiting", waitingReason: "approval" }],
  ])("holds back the Enter when %s between the line and its Enter", async (_label, patch) => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      agentIncarnation: 0,
      updateInstalled: { observedAt: 900, namesRestart: true },
    });
    terminal.submit("/restart", "tok-1", undefined, UPDATE);
    await vi.advanceTimersByTimeAsync(0);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart"]);
    Object.assign(info(terminal), patch);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart"]);
    expect(terminal.getSubmission("tok-1")?.phase).toBe("cancelled");
    // Its own hold said no, as a withdrawal would: no stop for anyone to resume.
    expect(terminal.getSubmission("tok-1")).not.toHaveProperty("cancelledAt");
  });

  it("leaves no draft on a run that replaced the one the line went to", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      agentIncarnation: 0,
      updateInstalled: { observedAt: 900, namesRestart: true },
    });
    terminal.submit("/restart", "tok-1", undefined, UPDATE);
    await vi.advanceTimersByTimeAsync(0);
    const typedBefore = info(terminal).lastTypedInputAt;
    // Claude relaunched under the body: a new run, its observation cleared.
    Object.assign(info(terminal), { agentIncarnation: 1, updateInstalled: undefined });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart"]);
    expect(info(terminal).lastTypedInputAt).toBe(typedBefore);
  });

  it("still counts the line as a draft when only the agent's detection went away", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    Object.assign(info(terminal), {
      agentIncarnation: 0,
      updateInstalled: { observedAt: 900, namesRestart: true },
    });
    terminal.submit("/restart", "tok-1", undefined, UPDATE);
    await vi.advanceTimersByTimeAsync(0);
    const typedBefore = info(terminal).lastTypedInputAt;
    // The CLI may still hold the body: the same incarnation, detection blinking.
    Object.assign(info(terminal), { detectedAgentId: undefined, updateInstalled: undefined });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart"]);
    expect(info(terminal).lastTypedInputAt).not.toBe(typedBefore);
  });
});

describe("TerminalProcess screen read before a guarded Enter (#17984)", () => {
  const RULE = "─".repeat(60);
  const CLEAR = "\x1b[2J\x1b[H";
  const PERMISSION_DIALOG = [
    "⏺ Bash(rm -rf build)",
    "",
    RULE,
    " Bash command",
    "",
    "   rm -rf build",
    "",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No, and tell Claude what to do differently (esc)",
    "",
    " Esc to cancel",
  ].join("\r\n");
  /** Claude Code 2.1.329 drawing `/restart` over its slash-command list. */
  const CLAUDE_SLASH = fileURLToPath(
    new URL("../../__tests__/fixtures/input-line/claude-slash-command.cast", import.meta.url)
  );

  const GUARDS: Array<[string, TerminalSubmitGuard]> = [
    ["a notice line", "settled-prompt"],
    ["an assistant's line", "settled-prompt-strict"],
    ["a held steer or another exact line", { kind: "settled-prompt-exact" }],
    [
      "a Decisions answer",
      { kind: "settled-prompt-exact", acceptWorking: true, acceptQuestion: true },
    ],
  ];

  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    ptyOutput = null;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function analysisOf(terminal: TerminalProcess): AnalysisBackend {
    return (terminal as unknown as { analysis: AnalysisBackend }).analysis;
  }

  /**
   * What went to the pty, without the replies the host makes to the agent's
   * queries: its colours, and with no view here to answer, the rest (#18367).
   */
  function written(): string[] {
    const isReply = (data: string) =>
      data.startsWith("\x1b]") ||
      data.startsWith("\x1bP") ||
      (data.startsWith("\x1b[") && !data.startsWith("\x1b[200~"));
    return ptyWriteMock.mock.calls.map((c) => c[0]).filter((data) => !isReply(data));
  }

  function enterDelayOf(terminal: TerminalProcess): number {
    return getSubmitEnterDelay(info(terminal) as never);
  }

  /** The output a capture recorded before `marker`, chunk by chunk. */
  function castOutput(path: string, marker: string): string[] {
    const [, ...lines] = readFileSync(path, "utf8").trim().split("\n");
    const events = lines.map((line) => JSON.parse(line) as [number, string, string]);
    const stop = events.findIndex(([, kind, data]) => kind === "m" && data === marker);
    return events.slice(0, stop).flatMap(([, kind, data]) => (kind === "o" ? [data] : []));
  }

  /** A guarded line submitted to an agent settled at its prompt, its body already in the composer. */
  function submitGuarded(guard: TerminalSubmitGuard = "settled-prompt", text = "wake") {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    terminal.submit(text, "tok-1", undefined, guard);
    expect(written()).toEqual([text]);
    return terminal;
  }

  function expectHeld(terminal: TerminalProcess): void {
    expect(written()).toEqual(["wake"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({
      phase: "cancelled",
      cancelledAt: "enter",
    });
    // The body is left in the composer: a draft until the agent settles again.
    expect(info(terminal).lastTypedInputAt).toBeGreaterThanOrEqual(info(terminal).lastStateChange!);
  }

  it.each(GUARDS)(
    "holds the Enter of %s when a dialog is drawn while its body waits",
    async (_label, guard) => {
      const terminal = submitGuarded(guard);
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(3_000);

      // The published reading never caught up with the dialog.
      expect(info(terminal)).toMatchObject({ agentState: "waiting", waitingReason: "prompt" });
      expectHeld(terminal);
    }
  );

  it("holds the Enter when the dialog is painted just before the delay ends", async () => {
    const terminal = submitGuarded();
    await vi.advanceTimersByTimeAsync(enterDelayOf(terminal) - 5);
    expect(written()).toEqual(["wake"]);
    ptyOutput!(CLEAR + PERMISSION_DIALOG);
    await vi.advanceTimersByTimeAsync(3_000);

    expectHeld(terminal);
  });

  it("holds a guarded bare Enter at a dialog, leaving nothing typed", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    ptyOutput!(CLEAR + PERMISSION_DIALOG);
    terminal.submit("", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(written()).toEqual([]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(terminal.getSubmission("tok-1")).not.toHaveProperty("cancelledAt");
    expect(info(terminal).lastTypedInputAt ?? 0).toBeLessThan(info(terminal).lastStateChange!);
  });

  it("leaves the prompt settled for a strict line after a held bare Enter", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    vi.spyOn(analysisOf(terminal), "serializeScreen").mockResolvedValueOnce(null);
    terminal.submit("", "tok-1", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });

    terminal.submit("wake", "tok-2", undefined, "settled-prompt-strict");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(written()).toEqual(["wake", "\r"]);
    expect(terminal.getSubmission("tok-2")).toMatchObject({ phase: "pty_written" });
  });

  it("still writes a guarded bare Enter at a prompt", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    ptyOutput!(CLEAR + ["⏺ Done.", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\r\n"));
    terminal.submit("", "tok-1", undefined, "settled-prompt");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(written()).toEqual(["\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it("holds the Enter of a Claude Code update's /restart with its footer observation unchanged", async () => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    const observed = { observedAt: 900, namesRestart: true };
    Object.assign(info(terminal), { agentIncarnation: 0, updateInstalled: observed });
    terminal.submit("/restart", "tok-1", undefined, {
      kind: "settled-prompt-exact",
      agentIncarnation: 0,
      updateObservedAt: 900,
    });
    expect(written()).toEqual(["/restart"]);
    ptyOutput!(CLEAR + PERMISSION_DIALOG);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(info(terminal)).toMatchObject({ agentState: "waiting", waitingReason: "prompt" });
    expect(info(terminal).updateInstalled).toBe(observed);
    expect(written()).toEqual(["/restart"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    expect(info(terminal).lastTypedInputAt).toBeGreaterThanOrEqual(info(terminal).lastStateChange!);
  });

  it("holds the Enter when a selector is drawn under a composer still holding the line", async () => {
    const terminal = submitGuarded();
    ptyOutput!(CLEAR + ["⏺ Done.", RULE, "❯ wake", RULE, " ❯ 1. Allow", "   2. Deny"].join("\r\n"));
    await vi.advanceTimersByTimeAsync(3_000);

    expectHeld(terminal);
  });

  it.each<[string, (terminal: TerminalProcess) => void]>([
    [
      "output arrives while it reads",
      (terminal) => {
        const analysis = analysisOf(terminal);
        const read = analysis.serializeScreen.bind(analysis);
        vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
          const screen = await read();
          ptyOutput!("\x1b[1;1H.");
          return screen;
        });
      },
    ],
    [
      "a chunk answered and stripped on its way to the views arrives while it reads",
      (terminal) => {
        const analysis = analysisOf(terminal);
        const read = analysis.serializeScreen.bind(analysis);
        vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
          const screen = await read();
          ptyOutput!("\x1b]11;?\x07");
          return screen;
        });
      },
    ],
    [
      "the mirror lost output while the body waited",
      (terminal) => {
        const analysis = analysisOf(terminal);
        const since = analysis.observedSince()!;
        vi.spyOn(analysis, "observedSince").mockReturnValue(since + 1);
      },
    ],
    [
      "the mirror loses output while it reads",
      (terminal) => {
        const analysis = analysisOf(terminal);
        const read = analysis.serializeScreen.bind(analysis);
        const since = analysis.observedSince()!;
        let lost = false;
        vi.spyOn(analysis, "observedSince").mockImplementation(() => (lost ? since + 1 : since));
        vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
          const screen = await read();
          lost = true;
          return screen;
        });
      },
    ],
    [
      "nothing reads the terminal's output",
      (terminal) => {
        vi.spyOn(analysisOf(terminal), "observedSince").mockReturnValue(null);
      },
    ],
    [
      "the read can't show it covers everything received",
      (terminal) => {
        vi.spyOn(analysisOf(terminal), "serializeScreen").mockResolvedValue(null);
      },
    ],
    [
      "the read fails",
      (terminal) => {
        vi.spyOn(analysisOf(terminal), "serializeScreen").mockRejectedValue(new Error("gone"));
      },
    ],
    [
      "the read throws before it starts",
      (terminal) => {
        vi.spyOn(analysisOf(terminal), "serializeScreen").mockImplementation(() => {
          throw new Error("gone");
        });
      },
    ],
  ])("holds the Enter when %s", async (_label, arrange) => {
    const terminal = submitGuarded();
    arrange(terminal);
    await vi.advanceTimersByTimeAsync(3_000);

    expectHeld(terminal);
  });

  it("holds the Enter when the read takes too long, and ignores its late answer", async () => {
    const terminal = submitGuarded();
    let answer: (screen: SerializedTerminalSnapshot | null) => void = () => {};
    vi.spyOn(analysisOf(terminal), "serializeScreen").mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    // Given up on a second after the Enter delay, not whenever the read returns.
    await vi.advanceTimersByTimeAsync(enterDelayOf(terminal) + 900);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "writing" });
    await vi.advanceTimersByTimeAsync(150);

    expectHeld(terminal);
    expect(terminal.hasPendingSubmission()).toBe(false);
    answer({ data: "", cols: 80, rows: 24 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(written()).toEqual(["wake"]);
  });

  it("writes the Enter over a captured line drawn above Claude Code's slash-command list", async () => {
    const terminal = createTerminal(100, 30);
    settleAtPrompt(terminal, Date.now() - 5_000);
    const read = vi.spyOn(analysisOf(terminal), "serializeScreen");
    terminal.submit("/restart", "tok-1", undefined, { kind: "settled-prompt-exact" });
    for (const chunk of castOutput(CLAUDE_SLASH, "slash-list")) ptyOutput!(chunk);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(read).toHaveBeenCalledTimes(1);
    expect(written()).toEqual(["/restart", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  it("writes the Enter into a composer the box rule can't read, leaving no draft", async () => {
    const terminal = submitGuarded("settled-prompt", "/restart");
    const boxed = [
      "⏺ Done.",
      "╭" + "─".repeat(40) + "╮",
      "│ > /restart" + " ".repeat(29) + "│",
      "╰" + "─".repeat(40) + "╯",
      "  ? for shortcuts",
    ];
    ptyOutput!(CLEAR + boxed.join("\r\n"));
    await vi.advanceTimersByTimeAsync(3_000);

    expect(written()).toEqual(["/restart", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    expect(info(terminal).lastTypedInputAt ?? 0).toBeLessThan(info(terminal).lastStateChange!);
  });

  it.each<[string, TerminalSubmitGuard | undefined]>([
    ["an unguarded line", undefined],
    ["a no-choice-dialog line", "no-choice-dialog"],
  ])("never reads the screen for %s", async (_label, guard) => {
    const terminal = createTerminal();
    settleAtPrompt(terminal, Date.now() - 5_000);
    const read = vi
      .spyOn(analysisOf(terminal), "serializeScreen")
      .mockImplementation(() => new Promise(() => {}));
    terminal.submit("ls", "tok-1", undefined, guard);
    ptyOutput!(CLEAR + PERMISSION_DIALOG);
    // The Enter goes at the end of the delay, as before.
    await vi.advanceTimersByTimeAsync(enterDelayOf(terminal) - 1);
    expect(written()).toEqual(["ls"]);
    await vi.advanceTimersByTimeAsync(2);

    expect(read).not.toHaveBeenCalled();
    expect(written()).toEqual(["ls", "\r"]);
    expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
  });

  describe("a notice line whose Enter a screen check held (#18300)", () => {
    const NOTICE: TerminalSubmitGuard = "settled-prompt-notice";
    /** Claude Code at its prompt, its composer holding `composer`. */
    const prompt = (composer: string) =>
      CLEAR + ["⏺ Done.", RULE, `❯ ${composer}`, RULE, "  ? for shortcuts"].join("\r\n");

    let reads: ReturnType<typeof failFirstRead>;

    /** The first screen read comes back empty; later ones read the mirror. */
    function failFirstRead(terminal: TerminalProcess) {
      const analysis = analysisOf(terminal);
      const read = analysis.serializeScreen.bind(analysis);
      let reads = 0;
      return vi
        .spyOn(analysis, "serializeScreen")
        .mockImplementation(() => (reads++ === 0 ? Promise.resolve(null) : read()));
    }

    /** A notice line held at its Enter by a failed read, its body on screen. */
    async function heldByFailedRead(): Promise<TerminalProcess> {
      const terminal = submitGuarded(NOTICE);
      reads = failFirstRead(terminal);
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(enterDelayOf(terminal) + 10);
      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "writing" });
      return terminal;
    }

    it("writes the Enter once a quiet screen shows the body alone in the composer", async () => {
      const terminal = await heldByFailedRead();
      await vi.advanceTimersByTimeAsync(3_000);

      expect(written()).toEqual(["wake", "\r"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "pty_written",
        enterHeldBy: "screen-unreadable",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(written()).toEqual(["wake", "\r"]);
    });

    it("waits for output to stop before reading the screen for its proof", async () => {
      const terminal = await heldByFailedRead();
      for (let i = 0; i < 12; i++) {
        ptyOutput!(`\x1b[1;1H${i % 10}`);
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(written()).toEqual(["wake"]);
      // Only the read that held the Enter: none for proof while output ran.
      expect(reads).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(written()).toEqual(["wake", "\r"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "pty_written" });
    });

    it.each<[string, string[]]>([
      ["typed text", ["x"]],
      ["typed text erased again", ["x", "\x7f"]],
      ["the person's own Enter", ["\r"]],
    ])("writes nothing after %s, even with the body alone on screen", async (_label, keys) => {
      const terminal = await heldByFailedRead();
      for (const key of keys) terminal.write(key);
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake", ...keys]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "cancelled",
        cancelledAt: "enter",
        enterHeldBy: "screen-unreadable",
      });
    });

    it("types nothing into a dialog, and completes the line once the dialog closes onto its body", async () => {
      const terminal = submitGuarded(NOTICE);
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "writing" });

      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(3_000);

      expect(written()).toEqual(["wake", "\r"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "pty_written",
        enterHeldBy: "selector",
      });
    });

    it.each<[string, string, boolean]>([
      ["other text", "wake and something else", true],
      ["an empty composer", "", false],
    ])("types no Enter when the dialog closes onto %s", async (_label, composer, draft) => {
      const terminal = submitGuarded(NOTICE);
      const read = vi.spyOn(analysisOf(terminal), "serializeScreen");
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "writing" });
      const before = read.mock.calls.length;
      ptyOutput!(prompt(composer));
      // The agent published a settle while the line waited.
      info(terminal).lastStateChange = Date.now();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(read.mock.calls.length).toBeGreaterThan(before);
      expect(written()).toEqual(["wake"]);
      // Text left in the composer stays a draft to the next guarded line,
      // that settle notwithstanding; a composer seen cleared doesn't.
      expect(info(terminal).lastTypedInputAt! > info(terminal).lastStateChange!).toBe(draft);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "cancelled",
        cancelledAt: "enter",
        enterHeldBy: "selector",
      });
    });

    it("never completes a line withdrawn while it waits", async () => {
      const terminal = await heldByFailedRead();
      terminal.withdrawGuardedSubmission("tok-1");
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    });

    it("never completes a line once another run holds the pane", async () => {
      const terminal = await heldByFailedRead();
      info(terminal).agentIncarnation = (info(terminal).agentIncarnation ?? 0) + 1;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    });

    it.each<[string, string, boolean]>([
      ["its own count", "[Pasted text #1 +3 lines]", true],
      ["another count", "[Pasted text #2 +7 lines]", false],
      ["text typed beside it", "[Pasted text #1 +3 lines] and more", false],
    ])(
      "takes a paste collapsed to a placeholder with %s as the body: %s",
      async (_label, placeholder, completes) => {
        const body = "one\ntwo\nthree\nfour";
        const terminal = createTerminal();
        settleAtPrompt(terminal, Date.now() - 5_000);
        failFirstRead(terminal);
        terminal.submit(body, "tok-1", undefined, NOTICE);
        ptyOutput!(prompt(placeholder));
        await vi.advanceTimersByTimeAsync(30_000);

        const paste = `\x1b[200~${body.replace(/\n/g, "\r")}\x1b[201~`;
        expect(written()).toEqual(completes ? [paste, "\r"] : [paste]);
        expect(terminal.getSubmission("tok-1")).toMatchObject({
          phase: completes ? "pty_written" : "cancelled",
        });
      }
    );

    it("completes a line held by output during its read once the output stops", async () => {
      const terminal = submitGuarded(NOTICE);
      const analysis = analysisOf(terminal);
      const read = analysis.serializeScreen.bind(analysis);
      let calls = 0;
      vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
        const screen = await read();
        if (calls++ === 0) ptyOutput!("\x1b[1;1H.");
        return screen;
      });
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(5_000);

      expect(written()).toEqual(["wake", "\r"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "pty_written",
        enterHeldBy: "output-during-read",
      });
    });

    it.each<[string, (terminal: TerminalProcess) => void]>([
      ["a key", (terminal) => terminal.write("x")],
      ["a withdrawal", (terminal) => terminal.withdrawGuardedSubmission("tok-1")],
      [
        "another run",
        (terminal) => {
          info(terminal).agentIncarnation = (info(terminal).agentIncarnation ?? 0) + 1;
        },
      ],
    ])("writes nothing when %s lands while its proof is read", async (_label, intervene) => {
      const terminal = submitGuarded(NOTICE);
      const analysis = analysisOf(terminal);
      const read = analysis.serializeScreen.bind(analysis);
      let calls = 0;
      vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
        calls++;
        if (calls === 1) return null;
        const screen = await read();
        if (calls === 2) intervene(terminal);
        return screen;
      });
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(calls).toBeGreaterThanOrEqual(2);
      expect(written().filter((data) => data === "\r")).toEqual([]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });
    });

    it("waits out a turn that ended on a question, and completes once it is a prompt again", async () => {
      const terminal = await heldByFailedRead();
      info(terminal).waitingReason = "question";
      await vi.advanceTimersByTimeAsync(5_000);
      expect(written()).toEqual(["wake"]);

      info(terminal).waitingReason = "prompt";
      await vi.advanceTimersByTimeAsync(3_000);
      expect(written()).toEqual(["wake", "\r"]);
    });

    it("waits while the pty's reads are paused, and completes once they resume", async () => {
      const terminal = createTerminal();
      settleAtPrompt(terminal, Date.now() - 5_000);
      failFirstRead(terminal);
      let paused = true;
      terminal.submit(
        "wake",
        "tok-1",
        undefined,
        NOTICE,
        undefined,
        undefined,
        undefined,
        undefined,
        () => paused
      );
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(written()).toEqual(["wake"]);

      paused = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(written()).toEqual(["wake", "\r"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ enterHeldBy: "reads-paused" });
    });

    it("holds the Enter at the first check while the pty's reads are paused, on a screen that passes", async () => {
      const terminal = createTerminal();
      settleAtPrompt(terminal, Date.now() - 5_000);
      ptyOutput!(prompt("wake"));
      let paused = true;
      terminal.submit(
        "wake",
        "tok-1",
        undefined,
        NOTICE,
        undefined,
        undefined,
        undefined,
        undefined,
        () => paused
      );
      await vi.advanceTimersByTimeAsync(enterDelayOf(terminal) + 10);
      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "writing" });

      paused = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(written()).toEqual(["wake", "\r"]);
    });

    it("leaves no draft over a composer cleared under a question, which an answer would find held", async () => {
      const terminal = submitGuarded(NOTICE);
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(5_000);
      info(terminal).waitingReason = "question";
      ptyOutput!(prompt(""));
      info(terminal).lastStateChange = Date.now();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake"]);
      expect(info(terminal).lastTypedInputAt!).toBeLessThan(info(terminal).lastStateChange!);
    });

    it("waits while the turn is still published as working", async () => {
      const terminal = await heldByFailedRead();
      info(terminal).agentState = "working";
      await vi.advanceTimersByTimeAsync(5_000);
      expect(written()).toEqual(["wake"]);

      info(terminal).agentState = "waiting";
      await vi.advanceTimersByTimeAsync(3_000);
      expect(written()).toEqual(["wake", "\r"]);
    });

    it("leaves the body a draft when its late Enter can't be written", async () => {
      const terminal = await heldByFailedRead();
      info(terminal).lastStateChange = Date.now();
      ptyWriteMock.mockImplementation((data: string) => {
        if (data === "\r") throw new Error("pty gone");
      });
      await vi.advanceTimersByTimeAsync(3_000);

      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "failed",
        enterHeldBy: "screen-unreadable",
      });
      expect(info(terminal).lastTypedInputAt).toBeGreaterThan(info(terminal).lastStateChange!);
    });

    it("gives up 25 s after the line was queued, so its requester reads the outcome", async () => {
      const terminal = submitGuarded(NOTICE);
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(25_500);
      expect(terminal.getSubmission("tok-1")).toMatchObject({ phase: "cancelled" });

      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(written()).toEqual(["wake"]);
    });

    it("never completes a plain settled-prompt line", async () => {
      const terminal = submitGuarded("settled-prompt");
      failFirstRead(terminal);
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake"]);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "cancelled",
        enterHeldBy: "screen-unreadable",
      });
    });

    it("leaves an exact line's held Enter as it was", async () => {
      const terminal = submitGuarded({ kind: "settled-prompt-exact" });
      ptyOutput!(CLEAR + PERMISSION_DIALOG);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(terminal.getSubmission("tok-1")).toMatchObject({
        phase: "cancelled",
        cancelledAt: "enter",
        enterHeldBy: "selector",
      });
      ptyOutput!(prompt("wake"));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(written()).toEqual(["wake"]);
    });

    it.each<[string, (terminal: TerminalProcess) => void, string]>([
      ["typed input", (terminal) => terminal.write("h"), "typed-input"],
      ["a withdrawal", (terminal) => terminal.withdrawGuardedSubmission("tok-1"), "withdrawn"],
      [
        "a mirror that lost output",
        (terminal) => {
          const analysis = analysisOf(terminal);
          vi.spyOn(analysis, "observedSince").mockReturnValue(analysis.observedSince()! + 1);
        },
        "mirror-gap",
      ],
      [
        "output during the read",
        (terminal) => {
          const analysis = analysisOf(terminal);
          const read = analysis.serializeScreen.bind(analysis);
          vi.spyOn(analysis, "serializeScreen").mockImplementation(async () => {
            const screen = await read();
            ptyOutput!("\x1b[1;1H.");
            return screen;
          });
        },
        "output-during-read",
      ],
    ])("records %s as what held the Enter", async (_label, arrange, cause) => {
      const terminal = submitGuarded({ kind: "settled-prompt-exact" });
      vi.setSystemTime(Date.now() + 10);
      arrange(terminal);
      await vi.advanceTimersByTimeAsync(3_000);

      const record = terminal.getSubmission("tok-1");
      expect(record).toMatchObject({ phase: "cancelled", enterHeldBy: cause });
      // A withdrawal names its cause without becoming an `enter` stop.
      if (cause === "withdrawn") expect(record).not.toHaveProperty("cancelledAt");
    });
  });
});

describe("TerminalProcess guarded lines before a run is seen at its prompt (#18018)", () => {
  /** A Decisions answer: mid-turn for a CLI that queues input, and at a question. */
  const DECISION: TerminalSubmitGuard = {
    kind: "settled-prompt-exact",
    acceptWorking: true,
    acceptQuestion: true,
  };

  beforeEach(() => {
    ptyWriteMock = vi.fn<(data: string) => void>();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A terminal whose state is the real state service's, driven by the settles its monitor reports. */
  function createObserved(): TerminalProcess {
    return new TerminalProcess(
      "t-run",
      { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal" },
      { emitData: () => {}, onExit: () => {} },
      { agentStateService: new AgentStateService(), ptyPool: null, processTreeCache: null },
      SPAWN_CONTEXT,
      createMockPty()
    );
  }

  /** What the activity monitor reports, as the pty-host receives it from the analysis worker. */
  function report(
    terminal: TerminalProcess,
    state: "busy" | "idle",
    metadata: ActivityStateMetadata
  ): void {
    (
      terminal as unknown as {
        handleAnalysisActivityState(
          spawnedAt: number,
          state: "busy" | "idle",
          metadata: ActivityStateMetadata
        ): void;
      }
    ).handleAnalysisActivityState(terminal.getInfo().spawnedAt, state, metadata);
  }

  /** A run seen at its prompt reads its own input row, read now. */
  function settleAtInputRow(terminal: TerminalProcess): void {
    report(terminal, "idle", {
      trigger: "timeout",
      waitingReason: "prompt",
      promptDrawnAt: Date.now(),
    });
  }

  async function send(terminal: TerminalProcess, token: string, guard = DECISION) {
    ptyWriteMock.mockClear();
    terminal.submit("wake", token, undefined, guard);
    await vi.advanceTimersByTimeAsync(3_000);
    return {
      written: ptyWriteMock.mock.calls.map((c) => c[0]),
      phase: terminal.getSubmission(token)?.phase,
    };
  }

  function analysisOf(terminal: TerminalProcess): AnalysisBackend {
    return (terminal as unknown as { analysis: AnalysisBackend }).analysis;
  }

  it.each<[string, ActivityStateMetadata]>([
    // A CLI still silent at the boot timeout, or a shell line whose glyph reads
    // as a prompt before the CLI draws anything: the classifier's prompt, with
    // no input row of the agent's on screen.
    ["silent through its boot timeout", { trigger: "timeout", waitingReason: "prompt" }],
    [
      "behind a shell line with a prompt glyph",
      { trigger: "pattern", patternConfidence: 0.9, waitingReason: "prompt" },
    ],
  ])(
    "holds the line for a launched run %s, and types it once its input row is read",
    async (_label, settle) => {
      const terminal = createObserved();
      Object.assign(info(terminal), {
        detectedAgentId: "claude",
        agentState: "working",
        lastStateChange: Date.now() - 20_000,
        promptUnseen: true,
        promptUnseenAt: Date.now() - 20_000,
      });

      report(terminal, "idle", settle);
      expect(info(terminal)).toMatchObject({
        agentState: "waiting",
        waitingReason: "prompt",
        promptUnseen: true,
      });
      expect(await send(terminal, "tok-1")).toEqual({ written: [], phase: "cancelled" });

      // The CLI draws its prompt without going busy: the re-read is its first sight.
      const rereadAt = Date.now();
      report(terminal, "idle", {
        trigger: "pattern",
        waitingReason: "prompt",
        rereadAt,
        promptDrawnAt: rereadAt,
      });
      expect(info(terminal).promptUnseen).toBeUndefined();
      expect(await send(terminal, "tok-2")).toEqual({
        written: ["wake", "\r"],
        phase: "pty_written",
      });
    }
  );

  it("holds the line when the last agent's settle lands after another agent took the pane", async () => {
    const terminal = createObserved();
    Object.assign(info(terminal), {
      detectedAgentId: "claude",
      agentState: "working",
      lastStateChange: Date.now() - 20_000,
    });
    vi.spyOn(analysisOf(terminal), "hasMonitor").mockReturnValue(true);
    vi.spyOn(analysisOf(terminal), "reconfigureMonitor").mockImplementation(() => {});

    // The worker reads Claude settled at its input row and posts it in the
    // same millisecond as Codex takes over the same PTY, under the same spawnedAt.
    const readForClaude = Date.now();
    terminal.handleAgentDetection(
      { detectionState: "agent", detected: true, agentType: "codex" },
      terminal.getInfo().spawnedAt
    );
    expect(info(terminal).promptUnseen).toBe(true);
    report(terminal, "idle", {
      trigger: "timeout",
      waitingReason: "prompt",
      promptDrawnAt: readForClaude,
    });

    expect(info(terminal)).toMatchObject({
      agentState: "waiting",
      waitingReason: "prompt",
      promptUnseen: true,
    });
    expect(await send(terminal, "tok-1")).toEqual({ written: [], phase: "cancelled" });

    // Codex's own input row, read after it took over.
    report(terminal, "busy", { trigger: "output" });
    await vi.advanceTimersByTimeAsync(1_000);
    settleAtInputRow(terminal);
    expect(info(terminal).promptUnseen).toBeUndefined();
    expect(await send(terminal, "tok-2")).toEqual({
      written: ["wake", "\r"],
      phase: "pty_written",
    });
  });

  it("holds lines after a Claude /restart until the new process is seen at its prompt", async () => {
    const terminal = createObserved();
    settleAtPrompt(terminal, Date.now() - 5_000);
    const readBeforeEnter = Date.now();

    terminal.submit("/restart", "tok-restart", undefined, { kind: "settled-prompt-exact" });
    // A notice queued right behind it, and a second restart.
    terminal.submit("wake", "tok-queued", undefined, "settled-prompt");
    terminal.submit("/restart", "tok-again", undefined, { kind: "settled-prompt-exact" });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual(["/restart", "\r"]);
    expect(terminal.getSubmission("tok-restart")?.phase).toBe("pty_written");
    expect(terminal.getSubmission("tok-queued")?.phase).toBe("cancelled");
    expect(terminal.getSubmission("tok-again")?.phase).toBe("cancelled");
    expect(info(terminal).promptUnseen).toBe(true);

    // The old process's settle, read before the Enter, lands after it.
    report(terminal, "busy", { trigger: "input" });
    report(terminal, "idle", {
      trigger: "timeout",
      waitingReason: "prompt",
      promptDrawnAt: readBeforeEnter,
    });
    expect(info(terminal).promptUnseen).toBe(true);
    expect(await send(terminal, "tok-1")).toEqual({ written: [], phase: "cancelled" });

    report(terminal, "busy", { trigger: "output" });
    await vi.advanceTimersByTimeAsync(1_000);
    settleAtInputRow(terminal);
    expect(await send(terminal, "tok-2")).toEqual({
      written: ["wake", "\r"],
      phase: "pty_written",
    });
  });

  it("marks a /restart padded with spaces as a new run, as its Enter is written", async () => {
    const terminal = createObserved();
    settleAtPrompt(terminal, Date.now() - 5_000);
    let enterAt: number | undefined;
    ptyWriteMock.mockImplementation((data) => {
      if (data === "\r") enterAt = Date.now();
    });

    terminal.submit("  /restart ", "tok-restart", undefined, { kind: "settled-prompt-exact" });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(enterAt).toBeDefined();
    expect(info(terminal).promptUnseen).toBe(true);
    expect(info(terminal).promptUnseenAt).toBe(enterAt);
  });

  it.each([
    ["sent to another agent", "codex", "/restart"],
    ["carrying more than the command", "claude", "/restart now"],
    ["inside a longer line", "claude", "please /restart"],
  ])("leaves the run seen at its prompt for a /restart %s", async (_label, agentId, text) => {
    const terminal = createObserved();
    settleAtPrompt(terminal, Date.now() - 5_000);
    info(terminal).detectedAgentId = agentId;

    terminal.submit(text, "tok-restart", undefined, { kind: "settled-prompt-exact" });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(ptyWriteMock.mock.calls.map((c) => c[0])).toEqual([text, "\r"]);
    expect(info(terminal).promptUnseen).toBeUndefined();
  });
});
