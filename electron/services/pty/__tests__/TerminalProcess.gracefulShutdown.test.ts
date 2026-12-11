import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "../../../../shared/config/pluginAgentRegistry.js";
import { buildResumeCommand } from "../../../../shared/types/agentSettings.js";
import type { IPty } from "node-pty";
import { TerminalProcess, type TerminalProcessCallbacks } from "../TerminalProcess.js";
import { gracefulShutdown as runGracefulShutdown } from "../TerminalGracefulShutdown.js";
import type { SpawnContext } from "../terminalSpawn.js";
import {
  GRACEFUL_SHUTDOWN_BUFFER_SIZE,
  GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS,
  GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  IPC_HIGH_WATERMARK_PERCENT,
  IPC_MAX_QUEUE_BYTES,
  type TerminalInfo,
} from "../types.js";
import { SUBMIT_ENTER_DELAY_MS, OUTPUT_SETTLE_MAX_WAIT_MS } from "../terminalInput.js";
import { getAgentConfig } from "../../../../shared/config/agentRegistry.js";
import type { AgentGatedKeyEscalation } from "../../../../shared/config/agentRegistry.js";
import { logBuffer } from "../../LogBuffer.js";
import { getLogLevelOverrides, setLogLevelOverrides } from "../../../utils/logger.js";
import { headlessMirrorScheduler } from "../HeadlessMirrorScheduler.js";
import { PtyPauseCoordinator } from "../../../pty-host/PtyPauseCoordinator.js";
import { GracefulCaptureTracker } from "../../../pty-host/GracefulCaptureTracker.js";
import { IpcQueueManager } from "../../../pty-host/ipcQueue.js";

vi.mock("node-pty", () => {
  return { spawn: vi.fn() };
});

// Sizes of what the graceful teardown's matcher is asked to scan — the
// passive end-of-agent scan takes the last match, so it is filtered out.
const gracefulMatcherInputs = vi.hoisted(() => [] as number[]);

vi.mock("../sessionIdCapture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sessionIdCapture.js")>();
  return {
    ...actual,
    createSessionIdMatcher: (pattern: string | undefined) => {
      const matcher = actual.createSessionIdMatcher(pattern);
      if (!matcher) return matcher;
      const recording: typeof matcher = (raw, options) => {
        if (options.occurrence === "first") gracefulMatcherInputs.push(raw.length);
        return matcher(raw, options);
      };
      return recording;
    },
  };
});

// Built rather than written as an escape in a pattern: eslint's `no-control-regex`
// is error-level in this repo, so a raw control char must never reach a regex
// literal. Keeping the byte in one named constant also makes every assertion
// below read as "the Ctrl-C press" rather than as an opaque escape.
const CTRL_C = String.fromCharCode(3);

/**
 * What `codex-cli 0.165.0` prints, recorded from a real PTY, for a Ctrl-C that
 * interrupts a running turn: one history line inserted above the composer, and
 * nothing else that acknowledges the press (#15267).
 */
const CODEX_INTERRUPT_FRAME =
  "\x1b[39;49m\x1b[K■ Conversation interrupted - use /feedback if something went wrong\x1b[39m\x1b[49m\x1b[0m";

/** The same CLI's first frame for a Ctrl-C that quits it. Its hint follows ~0.5s later. */
const CODEX_SHUTDOWN_FRAME =
  "\x1b[?25l\x1b[20;1H\x1b[2m›\x1b[22m \x1b[2mShutting down...\x1b[21;1H\x1b[22m \x1b[39m\x1b[49m\x1b[0m\x1b[?2026l";

/**
 * Codex's declared escalation, read from the config the implementation reads.
 * Copying the numbers here instead would let an implementation that hardcoded
 * them — rather than honouring `shutdownSignal` — pass every test below.
 */
function codexShutdownSignal(): AgentGatedKeyEscalation {
  const resume = getAgentConfig("codex")?.resume;
  if (resume?.kind !== "session-id" || !resume.shutdownSignal) {
    throw new Error("codex must declare a gated shutdown signal");
  }
  return resume.shutdownSignal;
}

function antigravityShutdownSignal(): AgentGatedKeyEscalation {
  const resume = getAgentConfig("antigravity")?.resume;
  if (resume?.kind !== "session-id" || !resume.shutdownSignal) {
    throw new Error("antigravity must declare a gated shutdown signal");
  }
  return resume.shutdownSignal;
}

const CODEX_PER_PRESS_TIMEOUT_MS = codexShutdownSignal().perPressTimeoutMs;
const CODEX_MAX_PRESSES = codexShutdownSignal().maxPresses;

interface MockPtyHandles {
  pty: IPty;
  writeMock: ReturnType<typeof vi.fn<(data: string) => void>>;
  emitData: (data: string) => void;
  emitExit: (exitCode: number, signal?: number) => void;
  /**
   * Deliver an exit event to the observer even after it was disposed —
   * node-pty can hand over an already-queued exit during teardown, which is
   * exactly the re-entry `finish()`'s `resolved` guard exists to absorb.
   * `emitExit` can't reach it because dispose drops the callback first.
   */
  emitExitIgnoringDispose: (exitCode: number, signal?: number) => void;
  onDataDispose: ReturnType<typeof vi.fn>;
  onExitDispose: ReturnType<typeof vi.fn>;
}

function createMockPty(writeOverride?: (data: string) => void): MockPtyHandles {
  let dataCallback: ((data: string) => void) | null = null;
  let exitCallback: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  let undisposedExitCallback: ((event: { exitCode: number; signal?: number }) => void) | null =
    null;

  const writeMock = vi.fn<(data: string) => void>();
  const onDataDispose = vi.fn(() => {
    dataCallback = null;
  });
  const onExitDispose = vi.fn(() => {
    exitCallback = null;
  });

  const pty: Partial<IPty> = {
    // 0, not a real-looking pid: TerminalProcess.kill() routes through
    // ProcessTreeKiller, which for any pid > 0 calls process.kill(pid, ...) /
    // taskkill for real and arms a 500ms SIGKILL sweep. Every test here ends in
    // a kill, and several advance past that delay, so a plausible pid would
    // signal whatever actually owns it on this machine. `pid <= 0` takes the
    // early bail that only calls the mocked pty.kill().
    pid: 0,
    cols: 80,
    rows: 24,
    write: (data: string) => {
      writeMock(data);
      if (writeOverride) writeOverride(data);
    },
    resize: () => {},
    kill: vi.fn(),
    pause: () => {},
    resume: () => {},
    onData: (cb: (data: string) => void) => {
      dataCallback = cb;
      return { dispose: onDataDispose };
    },
    onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => {
      exitCallback = cb;
      undisposedExitCallback = cb;
      return { dispose: onExitDispose };
    },
  };

  return {
    pty: pty as IPty,
    writeMock,
    emitData: (data: string) => dataCallback?.(data),
    emitExit: (exitCode: number, signal?: number) => exitCallback?.({ exitCode, signal }),
    emitExitIgnoringDispose: (exitCode: number, signal?: number) =>
      undisposedExitCallback?.({ exitCode, signal }),
    onDataDispose,
    onExitDispose,
  };
}

function defaultSpawnContext(overrides?: Partial<SpawnContext>): SpawnContext {
  return {
    shell: "/bin/zsh",
    args: ["-l"],
    env: {},
    ...overrides,
  };
}

type TerminalProcessOptions = ConstructorParameters<typeof TerminalProcess>[1];

function createAgentTerminal(handles: MockPtyHandles, agentId = "claude"): TerminalProcess {
  const opts: TerminalProcessOptions = {
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    kind: "terminal",
    launchAgentId: agentId,
  };
  return new TerminalProcess(
    "t1",
    opts,
    { emitData: () => {}, onExit: () => {} },
    {
      agentStateService: {
        handleActivityState: () => {},
        updateAgentState: () => {},
        emitAgentKilled: () => {},
      } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    defaultSpawnContext(),
    handles.pty
  );
}

/**
 * A terminal whose session id was known at spawn (#11782) — the shape produced
 * when the launch assigned the id via `resume.assignSessionIdArgs`, or when a
 * restore relaunched into a conversation it already had the id for.
 */
function createAgentTerminalWithSession(
  handles: MockPtyHandles,
  agentId: string,
  agentSessionId: string
): TerminalProcess {
  const opts: TerminalProcessOptions = {
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    kind: "terminal",
    launchAgentId: agentId,
    agentSessionId,
  };
  return new TerminalProcess(
    "t1",
    opts,
    { emitData: () => {}, onExit: () => {} },
    {
      agentStateService: {
        handleActivityState: () => {},
        updateAgentState: () => {},
        emitAgentKilled: () => {},
      } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    defaultSpawnContext(),
    handles.pty
  );
}

describe("TerminalProcess.gracefulShutdown — input-clear prelude", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes Ctrl-E + Ctrl-U then submits Claude's /quit body and Enter as a single write", async () => {
    // Issue #6981: Claude Code (Ink TUI) requires body + Enter in one PTY
    // write — any gap between them is treated as deliberate slow typing
    // and the slash-command parser never fires, so no session-ID line is
    // ever echoed. Claude is configured with `quitSubmitMode: "single-write"`.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();

    // Let microtasks run so the async IIFE inside gracefulShutdown emits the first write.
    await Promise.resolve();
    await Promise.resolve();

    // Only the clear prelude should have been written — not the quit command yet.
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");

    // Advance past the clear delay and the combined quit+Enter write should fire.
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe("/quit\r");

    // Emit the session-ID line and the promise should resolve with the captured ID.
    handles.emitData("claude --resume abc-123\n");
    await expect(shutdownPromise).resolves.toBe("abc-123");

    // The captured ID must also be stored on the terminal for resume-later callers.
    expect(terminal.getInfo().agentSessionId).toBe("abc-123");
  });

  it("marks the terminal closing for exactly the attempt's duration (#17193)", async () => {
    // The quit can settle the agent at its prompt before the kill lands; that
    // edge has to read as the terminal closing, not the agent finishing.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);
    expect(terminal.getInfo().gracefullyClosing).toBeFalsy();

    const shutdownPromise = terminal.gracefulShutdown();
    expect(terminal.getInfo().gracefullyClosing).toBe(true);

    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    handles.emitData("claude --resume abc-123\n");
    await expect(shutdownPromise).resolves.toBe("abc-123");
    await Promise.resolve();

    // The kill has taken over the mark, and nothing is left latched for a
    // later attempt to inherit.
    expect(terminal.getInfo().wasKilled).toBe(true);
    expect(terminal.getInfo().gracefullyClosing).toBe(false);
  });

  it("captures session ID when surrounded by ANSI erase sequences from the clear prelude", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    // The CLI echoes back ANSI erase sequences in response to Ctrl-U before the real
    // session-ID line. stripAnsiCodes in the matcher should strip these cleanly.
    handles.emitData("\x1b[2K\x1b[0G");
    handles.emitData("claude --resume session-xyz\n");

    await expect(shutdownPromise).resolves.toBe("session-xyz");
  });

  it("waits for a terminator before accepting a capture that ends at the buffer tail", async () => {
    // Repro: Gemini's resume hint arrives in two PTY chunks. The first chunk
    // ends mid-UUID at "fc1c3a37-2294-4". Without a trailing-terminator guard,
    // the greedy `[\w-]+` capture matches the partial token and resume-on-
    // restart hands the agent an invalid 14-char identifier.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "gemini");

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    handles.emitData("Resume with: gemini --resume fc1c3a37-2294-4");
    // First chunk ends mid-UUID — capture must NOT resolve yet.
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData("c8d-9abc-1234567890ab\n");
    await expect(shutdownPromise).resolves.toBe("fc1c3a37-2294-4c8d-9abc-1234567890ab");
  });

  it("resolves null when no session ID is emitted before the shutdown timeout", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);

    await expect(shutdownPromise).resolves.toBeNull();
    // Prelude and combined quit+Enter must both be attempted before timeout.
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe("/quit\r");
  });

  it("skips the quit write when the PTY exits during the clear-delay window", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();

    // Wait for the prelude write, then fire onExit before the delay timer elapses.
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitExit(0);

    // Advance past the clear delay — the guarded branch should short-circuit and
    // NOT issue the quit command after the process has already exited.
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
  });

  it("resolves null when the clear-prelude write throws, without attempting the quit write", async () => {
    let firstCall = true;
    const handles = createMockPty((data: string) => {
      if (firstCall && data === "\x05\x15") {
        firstCall = false;
        throw new Error("pty dead");
      }
    });
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await expect(shutdownPromise).resolves.toBeNull();

    // Only the throwing prelude write should have been attempted.
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
  });

  it("resolves null when the quit-command write throws after a successful prelude", async () => {
    const handles = createMockPty((data: string) => {
      if (data === "/quit\r") {
        throw new Error("pty dead after prelude");
      }
    });
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
  });

  it("returns null immediately for a terminal without agent shutdown config", async () => {
    const handles = createMockPty();
    const terminal = new TerminalProcess(
      "t-no-agent",
      {
        cwd: process.cwd(),
        cols: 80,
        rows: 24,
        kind: "terminal",
      },
      { emitData: () => {}, onExit: () => {} },
      {
        agentStateService: {
          handleActivityState: () => {},
          updateAgentState: () => {},
          emitAgentKilled: () => {},
        } as never,
        ptyPool: null,
        processTreeCache: null,
      },
      defaultSpawnContext(),
      handles.pty
    );

    await expect(terminal.gracefulShutdown()).resolves.toBeNull();
    expect(handles.writeMock).not.toHaveBeenCalled();
  });

  it("skips quit injection when agent already exited via /quit (issue #6605)", async () => {
    // Repro #6605: user types /quit, terminal demotes to plain shell (agentState
    // becomes "exited", detectedAgentId clears) but launchAgentId persists. On
    // app shutdown, gracefulShutdown must NOT inject /quit into what is now a
    // plain interactive shell.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    terminal.getInfo().agentState = "exited";
    terminal.getInfo().detectedAgentId = undefined;

    await expect(terminal.gracefulShutdown()).resolves.toBeNull();
    expect(handles.writeMock).not.toHaveBeenCalled();
    // Nothing was killed here (the caller's fallback kill does that), so the
    // closing mark must not outlive the attempt (#17193).
    await Promise.resolve();
    expect(terminal.getInfo().wasKilled).toBeFalsy();
    expect(terminal.getInfo().gracefullyClosing).toBe(false);
  });

  it("skips the quit write when the agent demotes during the clear-delay window", async () => {
    // Race-guard companion to the #6605 fix: if the agent exits between the
    // prelude write and the clear-delay timeout, the post-delay write must
    // also short-circuit — otherwise /quit lands in a plain shell.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();

    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // Demote mid-flight — same mutation the demotion path performs.
    terminal.getInfo().agentState = "exited";
    terminal.getInfo().detectedAgentId = undefined;

    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
  });

  it("captures a session ID after split-submitting the quit command", async () => {
    // The split-write happy path: body, gap, Enter, then the resume hint. Claude
    // covers capture on the single-write path and Kiro covers a split write with
    // no capture, so without this nothing covers their composition. Used to be
    // Codex's test; Codex now takes the gated Ctrl-C path (#11851).
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "gemini");

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe("/quit");

    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);
    expect(handles.writeMock).toHaveBeenCalledTimes(3);
    expect(handles.writeMock.mock.calls[2]?.[0]).toBe("\r");

    handles.emitData("gemini --resume gemini-session-123\n");
    await expect(shutdownPromise).resolves.toBe("gemini-session-123");
    expect(terminal.getInfo().agentSessionId).toBe("gemini-session-123");
  });

  it("quits Cursor without scraping an id it never prints (#13847)", async () => {
    // Cursor resumes by `--continue` alone, so resume-looking output during its
    // teardown must not be taken for a captured chat id.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "cursor");

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);

    expect(handles.writeMock.mock.calls.map((c) => c[0]).join("")).toContain("/quit");

    handles.emitData("cursor-agent --resume chat-looks-like-an-id\n");
    handles.emitExit(0);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(terminal.getInfo().agentSessionId).toBeUndefined();
  });

  it("skips Enter when the split-write agent demotes during the quit-submit delay", async () => {
    // Mid-flight liveness guard for the split-write path only — a readline/
    // Ratatui CLI writes the body and Enter as separate PTY writes with a delay
    // between them. If the agent demotes during that gap, the trailing Enter
    // must be skipped so it doesn't land in a plain shell. Claude uses
    // single-write so this guard isn't reachable for it, and Codex no longer
    // writes a quit command at all (#11851) — Gemini is the split-write agent
    // that still exercises it.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "gemini");

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe("/quit");

    terminal.getInfo().agentState = "exited";
    terminal.getInfo().detectedAgentId = undefined;

    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
  });

  it("project-scoped (Kiro) skips the session-ID capture loop and resolves null", async () => {
    // Lesson #4781: agents with directory-based sessions never emit session
    // IDs. The capture regex must NOT run for `project-scoped` resume kinds
    // — otherwise a stale match against unrelated terminal output could
    // poison `terminal.agentSessionId` for the next launch.
    const handles = createMockPty();
    const opts: TerminalProcessOptions = {
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      kind: "terminal",
      launchAgentId: "kiro",
    };
    const terminal = new TerminalProcess(
      "t-kiro",
      opts,
      { emitData: () => {}, onExit: () => {} },
      {
        agentStateService: {
          handleActivityState: () => {},
          updateAgentState: () => {},
          emitAgentKilled: () => {},
        } as never,
        ptyPool: null,
        processTreeCache: null,
      },
      defaultSpawnContext(),
      handles.pty
    );

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe("\x05\x15");
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe("/quit");

    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);
    expect(handles.writeMock).toHaveBeenCalledTimes(3);
    expect(handles.writeMock.mock.calls[2]?.[0]).toBe("\r");

    // Emit a string that LOOKS like a Claude session-ID line — it must be
    // ignored (Kiro doesn't have a sessionIdPattern at all in the new schema).
    handles.emitData("claude --resume bogus-id\n");
    handles.emitExit(0);

    await expect(shutdownPromise).resolves.toBeNull();
    expect(terminal.getInfo().agentSessionId).toBeUndefined();
  });
});

describe("TerminalProcess.gracefulShutdown — agent waiting on an approval (#13842)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function waitingOn(
    terminal: TerminalProcess,
    waitingReason: NonNullable<ReturnType<TerminalProcess["getInfo"]>["waitingReason"]>
  ): TerminalProcess {
    terminal.getInfo().agentState = "waiting";
    terminal.getInfo().waitingReason = waitingReason;
    return terminal;
  }

  // One per shutdown family: split-write /quit, single-write /exit, a bare key
  // sequence, and the gated Ctrl-C of Codex and Antigravity. At a selector any
  // of them can be read as the answer.
  it.each(["gemini", "copilot", "amp", "codex", "antigravity"])(
    "writes nothing into %s and leaves the kill to the caller",
    async (agentId) => {
      const handles = createMockPty();
      const terminal = waitingOn(createAgentTerminal(handles, agentId), "approval");

      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);

      expect(handles.writeMock).not.toHaveBeenCalled();
      // `PtyManager.gracefulKill` kills a terminal that comes back unkilled.
      expect(terminal.getInfo().wasKilled).toBeFalsy();
    }
  );

  it("still returns an id assigned at launch, since that path writes nothing either", async () => {
    const handles = createMockPty();
    const terminal = waitingOn(
      createAgentTerminalWithSession(handles, "claude", "assigned-at-approval"),
      "approval"
    );

    await expect(terminal.gracefulShutdown()).resolves.toBe("assigned-at-approval");
    expect(handles.writeMock).not.toHaveBeenCalled();
  });

  it.each(["question", "error", "prompt"] as const)(
    "still quits through the composer for a %s wait",
    async (reason) => {
      const handles = createMockPty();
      const terminal = waitingOn(createAgentTerminal(handles, "gemini"), reason);

      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

      expect(handles.writeMock.mock.calls.map(([data]) => data)).toEqual(["\x05\x15", "/quit"]);
      handles.emitData("gemini --resume composer-quit\n");
      await expect(promise).resolves.toBe("composer-quit");
    }
  );

  it("refuses before taking the input lock or opening a capture window", async () => {
    // Taking the lock alone cancels queued input and drops pending submissions,
    // so a refusal that came after it would still disturb the pane.
    const acquireInputLock = vi.fn(() => () => {});
    const enterCaptureMode = vi.fn(() => () => {});
    const kill = vi.fn();
    const terminalInfo = {
      id: "t-host",
      launchAgentId: "gemini",
      agentState: "waiting",
      waitingReason: "approval",
    } as unknown as TerminalInfo;

    await expect(
      runGracefulShutdown({
        terminalInfo,
        isAgentLive: true,
        acquireInputLock,
        enterCaptureMode,
        kill,
      })
    ).resolves.toBeNull();

    expect(acquireInputLock).not.toHaveBeenCalled();
    expect(enterCaptureMode).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("holds back the quit command when an approval is seen during the clear delay", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "copilot");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    waitingOn(terminal, "approval");
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    await expect(promise).resolves.toBeNull();
    expect(handles.writeMock.mock.calls.map(([data]) => data)).toEqual(["\x05\x15"]);
    expect(terminal.getInfo().wasKilled).toBe(true);
  });

  it("holds back Enter when an approval is seen between the body and its submit", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "gemini");

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    waitingOn(terminal, "approval");
    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);

    await expect(promise).resolves.toBeNull();
    expect(handles.writeMock.mock.calls.map(([data]) => data)).toEqual(["\x05\x15", "/quit"]);
    expect(terminal.getInfo().wasKilled).toBe(true);
  });

  it("stops Codex's escalation when an approval is seen between presses", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    // Satisfy the first press's gate so the loop comes back for a second one.
    handles.emitData("  Ctrl+C again to quit\n");
    waitingOn(terminal, "approval");
    await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS);

    await expect(promise).resolves.toBeNull();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("ignores an approval reason left behind once the agent stopped waiting", async () => {
    const handles = createMockPty();
    const terminal = waitingOn(createAgentTerminal(handles, "gemini"), "approval");
    terminal.getInfo().agentState = "working";

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    expect(handles.writeMock).toHaveBeenCalledWith("/quit");
    handles.emitData("gemini --resume after-work\n");
    await expect(promise).resolves.toBe("after-work");
  });
});

describe("TerminalProcess.gracefulShutdown — gated Ctrl-C escalation (#11851)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    // Every resolved shutdown ends in TerminalProcess.kill(), which arms a
    // ~500ms SIGKILL escalation in ProcessTreeKiller. Left queued, the next
    // test's timer advance fires it and sweeps the mock's pid — a real number —
    // against the real OS.
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** One Ratatui repaint of the confirm-to-quit footer, with its usual ANSI dressing. */
  function footerFrame(): string {
    return "\x1b[2K\x1b[0G  Ctrl+C again to quit  \x1b[0m";
  }

  it("writes Ctrl-C as its very first byte, never the prelude or a quit command", async () => {
    // The whole point of the issue: `\x05\x15` assumes readline semantics
    // Codex does not have, and `/quit` mid-turn is queued as a chat message
    // that ends up in the user's transcript and in Codex's own resume picker.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    expect(handles.writeMock).toHaveBeenCalledTimes(1);
    expect(handles.writeMock.mock.calls[0]?.[0]).toBe(CTRL_C);

    handles.emitData("  codex resume gated-1\n");
    await expect(promise).resolves.toBe("gated-1");

    const written = handles.writeMock.mock.calls.map((c) => c[0]);
    expect(written.every((chunk) => chunk === CTRL_C)).toBe(true);
    expect(written.join("")).not.toContain("/quit");
  });

  it("stops at one press when that press was enough", async () => {
    // An idle session with a clean composer quits on the first press and never
    // prints a gate at all. Pressing again on a process already on its way
    // out is the fatal case, so silence must mean stop.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // The quit's own output, and the half second before its hint, must not
    // read as an acknowledgement either.
    handles.emitData(CODEX_SHUTDOWN_FRAME);
    await vi.advanceTimersByTimeAsync(500);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("  codex resume single-press\n");
    await expect(promise).resolves.toBe("single-press");
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("presses again once a mid-turn press is acknowledged by the interrupt notice (#15267)", async () => {
    // Mid-turn, the first press only interrupts the turn, and current Codex
    // acknowledges it with the interrupt notice alone — no confirm-to-quit
    // footer. Waiting for the footer stopped every busy pane at one press, so
    // the budget ran out with the session still up and nothing captured.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("\r\n\r\n");
    handles.emitData(CODEX_INTERRUPT_FRAME);
    await vi.advanceTimersByTimeAsync(1);
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe(CTRL_C);

    handles.emitData(CODEX_SHUTDOWN_FRAME);
    await vi.advanceTimersByTimeAsync(500);
    handles.emitData("To continue this session, run:\r\n  codex resume mid-turn-1\r\n");
    await expect(promise).resolves.toBe("mid-turn-1");
    expect(terminal.getInfo().agentSessionId).toBe("mid-turn-1");
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
  });

  it("presses no more once the press is seen quitting, even beside a gate", async () => {
    // Held-back reads resume as one burst (#12432), so an interrupt notice
    // printed BEFORE the press can arrive together with the shutdown that press
    // started. The notice is stale and the shutdown is not: a second press here
    // lands after raw mode is gone.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData(`${CODEX_INTERRUPT_FRAME}\r\n${CODEX_SHUTDOWN_FRAME}`);
    await vi.advanceTimersByTimeAsync(500);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("  codex resume quit-beside-gate\n");
    await expect(promise).resolves.toBe("quit-beside-gate");
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("still presses when the interrupted command itself printed a shutdown line", async () => {
    // The interrupt stops whatever the turn was running, and a dev server's
    // last words are often exactly this. Only the composer's own shutdown
    // rendering means Codex is quitting; vetoing on the command's output would
    // put every such pane back at one press.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData(`  └ Shutting down...\r\n${CODEX_INTERRUPT_FRAME}`);
    await vi.advanceTimersByTimeAsync(1);
    expect(handles.writeMock).toHaveBeenCalledTimes(2);

    handles.emitData("  codex resume server-said-it\n");
    await expect(promise).resolves.toBe("server-said-it");
  });

  it("presses no more when a gate arrives after the press was seen quitting", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData(CODEX_SHUTDOWN_FRAME);
    await vi.advanceTimersByTimeAsync(1);
    handles.emitData(CODEX_INTERRUPT_FRAME);
    await vi.advanceTimersByTimeAsync(500);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("  codex resume quit-then-gate\n");
    await expect(promise).resolves.toBe("quit-then-gate");
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("sends the next press only after a fresh gate match", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // Most of the per-press window passes with no footer: still one press.
    await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS - 50);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData(footerFrame());
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
    expect(handles.writeMock.mock.calls[1]?.[0]).toBe(CTRL_C);

    handles.emitData("  codex resume two-press\n");
    await expect(promise).resolves.toBe("two-press");
  });

  it("spends one press per gate arm no matter how often the footer repaints", async () => {
    // Ratatui repaints the whole frame every tick, so one absorbed press
    // produces the footer text over and over. Counting matches instead of
    // latching per arm would burn the press budget on a single confirmation and
    // walk straight into the third press that measured as fatal.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // Five repaints of the same confirmation, all landing before the loop gets
    // a chance to arm its next press.
    for (let i = 0; i < 5; i++) {
      handles.emitData(footerFrame());
    }
    await Promise.resolve();
    await Promise.resolve();

    expect(handles.writeMock).toHaveBeenCalledTimes(2);

    handles.emitData("  codex resume no-double-fire\n");
    await expect(promise).resolves.toBe("no-double-fire");
    expect(handles.writeMock).toHaveBeenCalledTimes(2);
  });

  it("still presses when a resume-looking line follows the gate in the same turn", async () => {
    // Codex settles nothing between presses, so output between its gate and
    // its next press is not read for a quit, as before #18328: a quoted
    // command with no boundary yet must not cost the press.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData(CODEX_INTERRUPT_FRAME);
    handles.emitData("  run codex resume quoted-in-output");
    await vi.advanceTimersByTimeAsync(1);
    expect(handles.writeMock).toHaveBeenCalledTimes(2);

    handles.emitData("\r\n");
    await expect(promise).resolves.toBe("quoted-in-output");
  });

  it("matches a gate string split across two PTY chunks", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData("  Ctrl+C ag");
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("ain to quit  ");
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(2);

    handles.emitData("  codex resume split-gate\n");
    await expect(promise).resolves.toBe("split-gate");
  });

  it("keeps listening for the whole budget after the gate goes quiet", async () => {
    // The measured resume hint lands 0.76-1.16s after the first press. Treating
    // an unanswered gate as a reason to finish would kill the terminal while its
    // hint was still in flight — worse than the code this replaces.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // Gate never matches: the escalation gives up after one press...
    await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS + 10);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // ...but the terminal is still alive and still scraping.
    handles.emitData("  codex resume late-hint\n");
    await expect(promise).resolves.toBe("late-hint");
    expect(terminal.getInfo().agentSessionId).toBe("late-hint");
  });

  it("never exceeds the configured press cap, and still waits out the budget", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // Answer every gate, so only the cap can stop the escalation.
    for (let i = 0; i < CODEX_MAX_PRESSES + 2; i++) {
      handles.emitData(footerFrame());
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);

    handles.emitData("  codex resume capped\n");
    await expect(promise).resolves.toBe("capped");
    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);
  });

  it("sends no further press once the process has exited", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitData("  codex resume on-exit-capture");
    handles.emitExit(0);

    await expect(promise).resolves.toBe("on-exit-capture");

    // A footer racing in behind the exit must not resurrect the escalation.
    handles.emitData(footerFrame());
    await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS * 2);
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("stops pressing when the capture wins between two presses", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // One frame carrying both the footer and the resume hint: the capture has
    // to win, or the escalation presses again on an agent already quitting.
    handles.emitData(`${footerFrame()}\n  codex resume same-frame\n`);
    await expect(promise).resolves.toBe("same-frame");
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("stops at the cap when repaints keep arriving in separate frames", async () => {
    // The repaint test above emits its frames back to back, so the loop never
    // gets a turn between them. node-pty delivers real frames in separate
    // callbacks with microtasks in between, which is the sequence that can walk
    // the escalation forward one press per repaint. Ratatui redraws the whole
    // frame, so a repaint emitted while a press is already tearing the TUI down
    // is indistinguishable from a genuine re-arm — the cap is the only thing
    // standing between that and the press count measured as unrecoverable.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    for (let frame = 0; frame < 6; frame++) {
      handles.emitData(footerFrame());
      // Yield fully between frames so each one meets a freshly armed press.
      await vi.advanceTimersByTimeAsync(1);
    }

    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);

    handles.emitData("  codex resume capped-across-frames\n");
    await expect(promise).resolves.toBe("capped-across-frames");
    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);
  });

  it("never presses again off a frame that already carries a session id", async () => {
    // PTY chunk boundaries are arbitrary. A chunk ending exactly after the id
    // has no trailing boundary yet, so the capture is held as provisional — but
    // the agent is plainly quitting, and letting that same chunk satisfy the
    // gate would fire the next press at the exact moment the hint is printing.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // Footer and an unterminated resume hint in one chunk.
    handles.emitData(`${footerFrame()}\n  codex resume boundary-id`);
    await vi.advanceTimersByTimeAsync(1);

    // Provisional capture, so not resolved yet — but no press either.
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData("\n");
    await expect(promise).resolves.toBe("boundary-id");
    expect(handles.writeMock).toHaveBeenCalledTimes(1);
  });

  it("shares one escalation between concurrent teardown callers", async () => {
    // Neither `isExited` nor `wasKilled` is set until a teardown finishes, so
    // two callers arriving together both clear the entry gates. Each loop
    // counts only its own presses, so without single-flighting the aggregate
    // sails past the cap the config exists to enforce.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const first = terminal.gracefulShutdown();
    const second = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    handles.emitData(footerFrame());
    await vi.advanceTimersByTimeAsync(1);
    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);

    handles.emitData("  codex resume shared-teardown\n");
    await expect(first).resolves.toBe("shared-teardown");
    await expect(second).resolves.toBe("shared-teardown");
    expect(handles.writeMock).toHaveBeenCalledTimes(CODEX_MAX_PRESSES);
  });

  it("writes no press once the wall-clock budget is spent, even if a gate answers late", async () => {
    // The overall timer only fires when the loop gets a turn. An onData that
    // began before the deadline can settle a gate and have its continuation run
    // after it, which on a loaded machine mid-app-quit is a real ordering.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    // Freeze the loop's view of the clock past the deadline WITHOUT letting the
    // overall timer run — the exact interleaving the write-site check exists for.
    vi.setSystemTime(Date.now() + GRACEFUL_SHUTDOWN_TIMEOUT_MS + 1);
    handles.emitData(footerFrame());
    await Promise.resolve();
    await Promise.resolve();

    expect(handles.writeMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    await expect(promise).resolves.toBeNull();
  });

  it("leaves room to hear the resume hint even when a press stalls", async () => {
    // A press whose gate never answers costs a full `perPressTimeoutMs` and
    // then ends the escalation — but that press may well be the one that quit
    // the agent, whose hint was measured arriving up to 1160ms later. So the
    // stall plus the hint has to fit the per-terminal budget, and the whole
    // escalation must not be able to consume it outright. Read from the real
    // config so a retune has to face both numbers.
    const MEASURED_HINT_LATENCY_MS = 1160;
    const signal = codexShutdownSignal();
    // Worst case is every gate but the last one answering at its deadline, then
    // the final press printing its hint at the slowest measured latency. Both
    // halves have to fit, so neither term may be checked on its own.
    const worstCaseMs =
      (signal.maxPresses - 1) * signal.perPressTimeoutMs + MEASURED_HINT_LATENCY_MS;
    expect(worstCaseMs).toBeLessThan(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
  });
});

describe("TerminalProcess.gracefulShutdown — Antigravity's gated Ctrl-C (#18328)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // Frames recorded from `agy 1.5.23` in a real PTY. A press at the composer,
  // idle or with a draft, only arms the exit with this footer.
  const AGY_ARMED_FRAME =
    "\x1b[?2026h\r\n\n\x1b[90mpress ctrl+c again to exit\x1b[m\x1b[2A\x1b[24D\x1b[?2026l";
  // A press mid-turn interrupts the turn and redraws an empty composer.
  const AGY_INTERRUPT_FRAME =
    "\x1b[?2026h\r\n\n\x1b[J\x1b[5A\x1b[90m  ⎿  Interrupted · What should Antigravity CLI do instead?\x1b[m\r\n";

  /**
   * The press that quits: the hint first, then a repaint of the whole screen
   * that carries the transcript (and so any interrupt notice) and the armed
   * footer again, and the hint once more.
   */
  function exitFrames(id: string): [string, string] {
    const hint = `Resume with -c (or command below):\x1b[K\r\nagy --conversation=${id}\x1b[K\r\n`;
    return [
      `\x1b[?2026h\r\x1b[12A\x1b[K\r\n${hint}\x1b[K\r\n`,
      `> hi\r\n\x1b[90m  ⎿  Interrupted · What should Antigravity CLI do instead?\x1b[m\r\n` +
        `\x1b[90mpress ctrl+c again to exit\x1b[m\r\n${hint}`,
    ];
  }

  /** Past the wait agy needs between acknowledging a press and taking the next. */
  async function afterSettle(): Promise<void> {
    await vi.advanceTimersByTimeAsync(antigravityShutdownSignal().pressSettleMs ?? 0);
  }

  /** Past a settle and a whole press window: any press the runner meant to send is out. */
  async function afterSettleAndPress(): Promise<void> {
    const signal = antigravityShutdownSignal();
    await vi.advanceTimersByTimeAsync((signal.pressSettleMs ?? 0) + signal.perPressTimeoutMs);
  }

  function written(handles: MockPtyHandles): string[] {
    return handles.writeMock.mock.calls.map(([data]) => data);
  }

  async function startShutdown(
    handles: MockPtyHandles,
    agentState: TerminalInfo["agentState"] = "idle"
  ) {
    const terminal = createAgentTerminal(handles, "antigravity");
    terminal.getInfo().agentState = agentState;
    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    return { terminal, promise };
  }

  it("quits an idle agy with two presses and captures its `=` hint", async () => {
    const handles = createMockPty();
    const { terminal, promise } = await startShutdown(handles);
    expect(written(handles)).toEqual([CTRL_C]);

    handles.emitData(AGY_ARMED_FRAME);
    await afterSettle();
    expect(written(handles)).toEqual([CTRL_C, CTRL_C]);

    const [first, repaint] = exitFrames("dc9dc386-efa0-41f1-9fa8-8bd565b16fed");
    handles.emitData(first);
    handles.emitData(repaint);
    handles.emitExit(0);

    await expect(promise).resolves.toBe("dc9dc386-efa0-41f1-9fa8-8bd565b16fed");
    expect(terminal.getInfo().agentSessionId).toBe("dc9dc386-efa0-41f1-9fa8-8bd565b16fed");
    expect(written(handles)).toEqual([CTRL_C, CTRL_C]);
  });

  it("interrupts a turn, arms the exit, then quits: Ctrl-C only, never `/quit`", async () => {
    // `/quit` typed mid-turn is queued as a message, so the teardown ran out of
    // budget with no hint and the conversation was lost.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles, "working");

    handles.emitData(AGY_INTERRUPT_FRAME);
    await afterSettle();
    expect(written(handles)).toEqual([CTRL_C, CTRL_C]);

    handles.emitData(AGY_ARMED_FRAME);
    await afterSettle();
    expect(written(handles)).toEqual([CTRL_C, CTRL_C, CTRL_C]);

    const [first, repaint] = exitFrames("6973e002-ce1e-4600-89de-24782e2997ca");
    handles.emitData(first);
    handles.emitData(repaint);
    await expect(promise).resolves.toBe("6973e002-ce1e-4600-89de-24782e2997ca");

    expect(written(handles)).toEqual([CTRL_C, CTRL_C, CTRL_C]);
    expect(written(handles).join("")).not.toContain("/quit");
  });

  it("presses no more once the hint starts arriving, though its repaint repeats both gates", async () => {
    // The exit's repaint draws the armed footer and the transcript's interrupt
    // notice again. Read as fresh gates, they would send a press into a
    // process that is already on its way out.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    await afterSettle();
    expect(written(handles)).toHaveLength(2);

    // The banner and half the id with a stale gate in the same read, and the
    // rest of the id only after any press would long since have gone out.
    handles.emitData(
      "\x1b[?2026h\r\x1b[12A\x1b[K\r\nResume with -c (or command below):\x1b[K\r\n" +
        "\x1b[90mpress ctrl+c again to exit\x1b[m\r\nagy --conversa"
    );
    await afterSettleAndPress();
    expect(written(handles)).toHaveLength(2);

    handles.emitData(`tion=split-${"a".repeat(8)}\x1b[K\r\n${exitFrames("x")[1]}`);
    await expect(promise).resolves.toBe(`split-${"a".repeat(8)}`);
    expect(written(handles)).toHaveLength(2);
  });

  it("stays stopped once the banner is seen, through a repaint that repeats the gate", async () => {
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    await afterSettle();
    expect(written(handles)).toHaveLength(2);

    // The banner on its own, then the repaint's footer, and only then the id.
    handles.emitData("\x1b[?2026h\r\x1b[12A\x1b[K\r\nResume with -c (or command below):\x1b[K\r\n");
    await vi.advanceTimersByTimeAsync(1);
    handles.emitData("\x1b[90mpress ctrl+c again to exit\x1b[m\r\n");
    await afterSettleAndPress();
    expect(written(handles)).toHaveLength(2);

    handles.emitData("agy --conversation=banner-first\x1b[K\r\n");
    await expect(promise).resolves.toBe("banner-first");
    expect(written(handles)).toHaveLength(2);
  });

  it("presses once and captures nothing when the press lands before agy takes raw mode", async () => {
    // agy's first ~50ms: the terminal echoes `^C` and the SIGINT ends it.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData("^C");
    handles.emitExit(130);

    await expect(promise).resolves.toBeNull();
    expect(written(handles)).toEqual([CTRL_C]);
  });

  it("waits out the settle after the interrupt notice before pressing again", async () => {
    // agy draws the notice before it takes keys again: a press sent at once
    // was dropped in 3 of 18 live runs, leaving the turn interrupted and the
    // escalation waiting on a gate that never came.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles, "working");
    const settleMs = antigravityShutdownSignal().pressSettleMs ?? 0;
    // 50ms was the shortest wait measured clean (10 of 10).
    expect(settleMs).toBeGreaterThanOrEqual(50);

    handles.emitData(AGY_INTERRUPT_FRAME);
    await vi.advanceTimersByTimeAsync(settleMs - 1);
    expect(written(handles)).toEqual([CTRL_C]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written(handles)).toEqual([CTRL_C, CTRL_C]);

    handles.emitData("agy --conversation=after-settle\r\n");
    await expect(promise).resolves.toBe("after-settle");
  });

  it("sends no press when the quit starts during the settle", async () => {
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    const settleMs = antigravityShutdownSignal().pressSettleMs ?? 0;
    handles.emitData(AGY_ARMED_FRAME);
    await vi.advanceTimersByTimeAsync(settleMs - 1);
    expect(written(handles)).toEqual([CTRL_C]);
    // The banner lands inside the wait, a millisecond before the press was due:
    // the press that armed was also read as the quit.
    handles.emitData("\x1b[?2026h\r\x1b[12A\x1b[K\r\nResume with -c (or command below):\x1b[K\r\n");
    await afterSettleAndPress();
    expect(written(handles)).toEqual([CTRL_C]);

    handles.emitData("agy --conversation=quit-in-settle\r\n");
    await expect(promise).resolves.toBe("quit-in-settle");
    expect(written(handles)).toEqual([CTRL_C]);
  });

  it("sends no press when the banner lands before the settle has begun", async () => {
    // The gate and the banner in two reads handled back to back: the arm is
    // gone and the wait not yet started when the banner is read.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    handles.emitData("\x1b[?2026h\r\x1b[12A\x1b[K\r\nResume with -c (or command below):\x1b[K\r\n");
    await afterSettleAndPress();
    expect(written(handles)).toEqual([CTRL_C]);

    handles.emitData("agy --conversation=banner-before-wait\r\n");
    await expect(promise).resolves.toBe("banner-before-wait");
  });

  it("sends no press when part of the hint arrives during the settle", async () => {
    // Without the banner, an id still missing its boundary is the only sign
    // agy is leaving, and the press must not cut it short.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    await vi.advanceTimersByTimeAsync(1);
    handles.emitData("agy --conversation=partial-hint");
    await afterSettleAndPress();
    expect(written(handles)).toEqual([CTRL_C]);

    handles.emitData("-tail\r\n");
    await expect(promise).resolves.toBe("partial-hint-tail");
    expect(written(handles)).toEqual([CTRL_C]);
  });

  it("sends no press after the terminal is killed during the settle", async () => {
    // A kill sets `wasKilled` before its exit arrives, and the agent still
    // reads as live until then.
    const handles = createMockPty();
    const { terminal, promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    await vi.advanceTimersByTimeAsync(1);
    terminal.getInfo().wasKilled = true;
    await afterSettleAndPress();
    expect(written(handles)).toEqual([CTRL_C]);

    handles.emitExit(0);
    await expect(promise).resolves.toBeNull();
  });

  it("sends no press when an approval appears during the settle", async () => {
    const handles = createMockPty();
    const { terminal, promise } = await startShutdown(handles, "working");

    handles.emitData(AGY_INTERRUPT_FRAME);
    await vi.advanceTimersByTimeAsync(1);
    terminal.getInfo().agentState = "waiting";
    terminal.getInfo().waitingReason = "approval";
    await afterSettle();

    await expect(promise).resolves.toBeNull();
    expect(written(handles)).toEqual([CTRL_C]);
  });

  it("stops pressing when an empty conversation exits silently on the second press", async () => {
    // A session with nothing in it quits without a hint at all.
    const handles = createMockPty();
    const { promise } = await startShutdown(handles);

    handles.emitData(AGY_ARMED_FRAME);
    await afterSettle();
    expect(written(handles)).toHaveLength(2);

    await afterSettleAndPress();
    expect(written(handles)).toHaveLength(2);

    handles.emitExit(0);
    await expect(promise).resolves.toBeNull();
  });

  it("ignores the space-form `--conversation` that agy never prints", async () => {
    // The shape #11851 proved agy does not emit. Keeping it unmatched is what
    // stops a ghost regex from burning the shutdown budget on unrelated output.
    const handles = createMockPty();
    const { terminal, promise } = await startShutdown(handles);

    handles.emitData("Run agy --conversation not-a-real-capture\n");
    handles.emitExit(0);

    await expect(promise).resolves.toBeNull();
    expect(terminal.getInfo().agentSessionId).toBeUndefined();
  });

  it("leaves room to hear the hint after a mid-turn escalation", async () => {
    // Mid-turn takes every press, each after a settle, and the last one's hint
    // has to land inside the same per-terminal budget. The measured hint
    // arrived within 20ms of the press; allow the same loaded-machine margin
    // Codex's check uses.
    const HINT_ALLOWANCE_MS = 1160;
    const signal = antigravityShutdownSignal();
    const worstCaseMs =
      (signal.maxPresses - 1) * (signal.perPressTimeoutMs + (signal.pressSettleMs ?? 0)) +
      HINT_ALLOWANCE_MS;
    expect(worstCaseMs).toBeLessThan(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
  });
});

describe("TerminalProcess.gracefulShutdown — input lock (#11851)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("refuses user input for the duration and releases it when the teardown ends", async () => {
    // Teardown writes bypass TerminalInputController entirely, so without the
    // lock a keystroke on the <=512-byte fast path lands between two presses —
    // in the agent's composer, and in the middle of the press economics the
    // gate depends on.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    const writesBefore = handles.writeMock.mock.calls.length;
    terminal.write("hello");
    terminal.submit("some prompt");
    terminal.stage("staged text");
    expect(handles.writeMock.mock.calls.length).toBe(writesBefore);
    expect(terminal.tryWrite("x").ok).toBe(false);

    handles.emitData("  codex resume locked\n");
    await expect(promise).resolves.toBe("locked");
  });

  it("leaves no application-paced remainder to leak into the shutdown exchange", async () => {
    // This used to assert that a chunked paste stopped dripping once the lock
    // engaged. There is no chunk queue any more (#11875) — a large write goes
    // to node-pty in one call — so the guarantee is now stronger and simpler:
    // nothing of ours is left pending to interleave with the Ctrl-C exchange.
    // Written as a timer-advance rather than a one-shot count so a
    // reintroduced pacing lane would fail here.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    const paste = "x".repeat(4096);
    terminal.write(paste);

    const pasteWrites = handles.writeMock.mock.calls.filter((c) => c[0] === paste);
    expect(pasteWrites).toHaveLength(1);
    const writesBefore = handles.writeMock.mock.calls.length;

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // Only the Ctrl-C press was added.
    expect(handles.writeMock.mock.calls.length).toBe(writesBefore + 1);
    await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS);

    // No further fragment of the payload arrived on any timer.
    const written = handles.writeMock.mock.calls.map((c) => c[0]);
    expect(written.filter((chunk) => chunk.startsWith("x"))).toHaveLength(1);

    handles.emitData("  codex resume paste-dropped\n");
    await expect(promise).resolves.toBe("paste-dropped");
  });

  it("abandons the Enter of a submit that was already in flight", async () => {
    // The entry guards catch input that STARTS after the lock. This is the other
    // half: performSubmit writes the body, awaits its pre-Enter gap, then writes
    // Enter. A teardown beginning inside that gap must leave the Enter unsent,
    // or it submits whatever the shutdown signal left in the composer.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");

    terminal.submit("half-typed prompt");
    await vi.advanceTimersByTimeAsync(1);
    const afterBody = handles.writeMock.mock.calls.map((c) => c[0]).join("");
    expect(afterBody).toContain("half-typed prompt");
    expect(afterBody).not.toContain("\r");

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    // Let the submit's pre-Enter wait elapse inside the teardown. The gated
    // path writes only Ctrl-C, so any "\r" in the log can only be that Enter.
    await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS + OUTPUT_SETTLE_MAX_WAIT_MS);

    expect(handles.writeMock.mock.calls.map((c) => c[0]).join("")).not.toContain("\r");

    handles.emitData("  codex resume submit-abandoned\n");
    await expect(promise).resolves.toBe("submit-abandoned");
  });

  it("releases the lock even when the kill on the way out throws", async () => {
    // finish() calls host.kill() from inside the onData listener, so a throw
    // there unwinds into node-pty's emitter rather than this promise — leaving
    // it forever pending and the input lock forever held. The captured id has
    // to come back regardless of whether the kill succeeded.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles, "codex");
    vi.spyOn(terminal, "kill").mockImplementation(() => {
      throw new Error("kill exploded");
    });

    const promise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();
    handles.emitData("  codex resume kill-throws\n");

    await expect(promise).resolves.toBe("kill-throws");

    // Input works again despite the throw.
    const writesBefore = handles.writeMock.mock.calls.length;
    terminal.write("after");
    expect(handles.writeMock.mock.calls.length).toBe(writesBefore + 1);
  });
});

describe("TerminalProcess.gracefulShutdown — listener disposal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("disposes both onData and onExit observers when the timeout fires", async () => {
    // Pre-fix the timeout path leaked both listeners — `finish()` only
    // cleared the timer and called host.kill(). Now disposal is centralized
    // in `finish()` so every resolution path frees the observers.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);

    await expect(shutdownPromise).resolves.toBeNull();

    expect(handles.onDataDispose).toHaveBeenCalled();
    expect(handles.onExitDispose).toHaveBeenCalled();
  });

  it("disposes both observers when the session-ID pattern matches", async () => {
    // Pre-fix the pattern-match path disposed only `origOnData`; `origOnExit`
    // remained registered until the PTY was GC'd. The centralized
    // `finish()` now disposes both.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    handles.emitData("claude --resume captured-session\n");
    await expect(shutdownPromise).resolves.toBe("captured-session");

    expect(handles.onDataDispose).toHaveBeenCalled();
    expect(handles.onExitDispose).toHaveBeenCalled();
  });

  it("disposes both observers when the PTY exits naturally", async () => {
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await Promise.resolve();
    await Promise.resolve();

    handles.emitExit(0);
    await expect(shutdownPromise).resolves.toBeNull();

    expect(handles.onDataDispose).toHaveBeenCalled();
    expect(handles.onExitDispose).toHaveBeenCalled();
  });
});

describe("TerminalProcess.gracefulShutdown — outcome logging", () => {
  const SOURCE = "pty:TerminalGracefulShutdown";
  let savedOverrides: Record<string, string>;

  beforeEach(() => {
    vi.useFakeTimers();
    savedOverrides = getLogLevelOverrides();
    // Vitest runs with NODE_ENV=development, which floors the logger at
    // "debug". Pin it to production's "info" floor: these lines only earn
    // their keep if they reach daintree.log on a user's machine, so an
    // implementation that emitted them at debug must fail here rather than
    // pass on the looser dev floor.
    setLogLevelOverrides({ "*": "info" });
    logBuffer.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    setLogLevelOverrides(savedOverrides);
    logBuffer.clear();
  });

  function shutdownEntries() {
    return logBuffer.getFiltered({ sources: [SOURCE] });
  }

  function contextOf(entry: { context?: unknown } | undefined) {
    return entry?.context as
      | {
          terminalId?: string;
          projectId?: string | null;
          agentId?: string;
          outcome?: string;
          captured?: boolean;
          pressesSent?: number;
          elapsedMs?: number;
        }
      | undefined;
  }

  /**
   * The outcome of the single entry logged so far, asserting there is exactly
   * one and that it actually names something. Returning `undefined` on a
   * missing outcome would let a branch that logs nothing useful slip past the
   * distinctness checks below.
   */
  function soleOutcome(): string {
    const entries = shutdownEntries();
    expect(entries).toHaveLength(1);
    const outcome = contextOf(entries[0])?.outcome;
    expect(typeof outcome).toBe("string");
    expect(outcome).not.toBe("");
    logBuffer.clear();
    return outcome as string;
  }

  function createPlainTerminal(handles: MockPtyHandles): TerminalProcess {
    return new TerminalProcess(
      "t-plain",
      { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal" },
      { emitData: () => {}, onExit: () => {} },
      {
        agentStateService: {
          handleActivityState: () => {},
          updateAgentState: () => {},
          emitAgentKilled: () => {},
        } as never,
        ptyPool: null,
        processTreeCache: null,
      },
      defaultSpawnContext(),
      handles.pty
    );
  }

  it("logs how many presses actually went out (#15267)", async () => {
    // The press count is what showed the second press had never once been
    // sent, so it has to follow the writes rather than any one path's value.
    const loggedPresses = async (
      agentId: string,
      drive: (handles: MockPtyHandles) => Promise<void>
    ): Promise<{ written: number; logged: number | undefined }> => {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, agentId);
      const promise = terminal.gracefulShutdown();
      await Promise.resolve();
      await Promise.resolve();
      await drive(handles);
      await promise;
      const entries = shutdownEntries();
      expect(entries).toHaveLength(1);
      expect(contextOf(entries[0])?.outcome).toBe("captured");
      logBuffer.clear();
      const written = handles.writeMock.mock.calls.filter(([data]) => data === CTRL_C).length;
      return { written, logged: contextOf(entries[0])?.pressesSent };
    };

    const midTurn = await loggedPresses("codex", async (handles) => {
      handles.emitData(CODEX_INTERRUPT_FRAME);
      await vi.advanceTimersByTimeAsync(1);
      handles.emitData("  codex resume logged-mid-turn\n");
    });
    expect(midTurn).toEqual({ written: 2, logged: 2 });

    const idle = await loggedPresses("codex", async (handles) => {
      handles.emitData(CODEX_SHUTDOWN_FRAME);
      await vi.advanceTimersByTimeAsync(500);
      handles.emitData("  codex resume logged-idle\n");
    });
    expect(idle).toEqual({ written: 1, logged: 1 });

    // The quit-command path presses nothing.
    const quitCommand = await loggedPresses("gemini", async (handles) => {
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);
      handles.emitData("gemini --resume logged-quit-command\n");
    });
    expect(quitCommand).toEqual({ written: 0, logged: 0 });
  });

  it("stays silent for a terminal that never had an agent", async () => {
    // The scope gate. A plain shell fails `isAgentLive` for lack of any agent
    // id, so without the gate every non-agent pane would report
    // "agent-not-live" on each quit and bury the agent lines that matter.
    const handles = createMockPty();
    const terminal = createPlainTerminal(handles);

    await expect(terminal.gracefulShutdown()).resolves.toBeNull();

    expect(shutdownEntries()).toHaveLength(0);
  });

  // Every branch that is reachable without mocking the agent registry, each
  // driven to completion and reduced to the outcome it logged. `no-quit-signal`
  // is absent on purpose: no agent in the roster ships a resume config lacking
  // both a quitCommand and a shutdownKeySequence, so it is defensive-only.
  const BRANCHES: Record<string, () => Promise<string>> = {
    async alreadyExited() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      terminal.getInfo().isExited = true;
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    // `wasKilled` is set when a kill is *requested*; the process may still be
    // running. Distinct from having already exited.
    async alreadyKilled() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      terminal.getInfo().wasKilled = true;
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    // Demoted to a plain shell via /quit — launchAgentId persists for
    // identity, so this still counts as an agent terminal (issue #6605).
    async agentNotLive() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      terminal.getInfo().agentState = "exited";
      terminal.getInfo().detectedAgentId = undefined;
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    async awaitingApproval() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "gemini");
      terminal.getInfo().agentState = "waiting";
      terminal.getInfo().waitingReason = "approval";
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    // Crush is registered but ships no resume config at all.
    async noResumeConfig() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "crush");
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    async capturedOnData() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      handles.emitData("claude --resume mid-stream\n");
      await expect(promise).resolves.toBe("mid-stream");
      return soleOutcome();
    },

    // No trailing boundary, so onData must decline and only the last-chance
    // match at exit can capture it.
    async capturedAtExit() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      handles.emitData("claude --resume at-exit");
      // If onData wrongly accepted the buffer-tail capture it would resolve
      // here, dispose the exit listener, and make the emitExit below a no-op —
      // the outcome would still look right. Pin the interim state.
      expect(shutdownEntries()).toHaveLength(0);
      handles.emitExit(0);
      await expect(promise).resolves.toBe("at-exit");
      return soleOutcome();
    },

    async timeout() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    // Kiro is project-scoped: null is the designed result, not a failure.
    // Folding it into the pattern-miss bucket would send someone hunting a
    // sessionIdPattern bug for an agent that has no pattern at all (#4781).
    async exitedNoPattern() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "kiro");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);
      handles.emitExit(0);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    async exitedNoMatch() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      handles.emitData("goodbye, nothing resumable here\n");
      handles.emitExit(0);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    async preludeWriteFailed() {
      let pending = true;
      const handles = createMockPty((data: string) => {
        if (pending && data === "\x05\x15") {
          pending = false;
          throw new Error("pty dead");
        }
      });
      const terminal = createAgentTerminal(handles);
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },

    async quitSignalWriteFailed() {
      const handles = createMockPty((data: string) => {
        if (data === "/quit\r") throw new Error("pty dead after prelude");
      });
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    // No quit signal has gone out yet at this point...
    async demotedDuringClearDelay() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles);
      const promise = terminal.gracefulShutdown();
      await Promise.resolve();
      await Promise.resolve();
      terminal.getInfo().agentState = "exited";
      terminal.getInfo().detectedAgentId = undefined;
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    // ...whereas here the split-write body landed and only Enter is missing.
    // Gemini splits body and Enter, so it reaches this gate; Codex takes the
    // gated-escalation path below instead and never writes a quit command.
    async demotedDuringSubmitDelay() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "gemini");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      terminal.getInfo().agentState = "exited";
      terminal.getInfo().detectedAgentId = undefined;
      await vi.advanceTimersByTimeAsync(SUBMIT_ENTER_DELAY_MS);
      await expect(promise).resolves.toBeNull();
      return soleOutcome();
    },

    // The gated escalation's own demotion guard (#11851). Codex's presses are
    // separated by a gate wait, so the agent can exit between them just as it
    // can between a split-write body and its Enter — and the next press would
    // land in whatever replaced it.
    async demotedDuringGatedSignal() {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "codex");
      const promise = terminal.gracefulShutdown();
      await Promise.resolve();
      await Promise.resolve();
      // Satisfy the first press's gate so the loop comes back for a second one.
      handles.emitData("  Ctrl+C again to quit\n");
      terminal.getInfo().agentState = "exited";
      terminal.getInfo().detectedAgentId = undefined;
      await vi.advanceTimersByTimeAsync(CODEX_PER_PRESS_TIMEOUT_MS);
      await expect(promise).resolves.toBeNull();
      // Logging the right outcome is not enough: the point of the guard is that
      // the press never went out, and an implementation that wrote first and
      // logged after would satisfy the outcome check alone.
      expect(handles.writeMock).toHaveBeenCalledTimes(1);
      return soleOutcome();
    },

    // Distinct from `quit-signal-write-failed`: a dead PTY on the gated path
    // has written no slash command to be half-submitted, so the two failures
    // point at different suspects.
    async gatedSignalWriteFailed() {
      const handles = createMockPty((data: string) => {
        if (data === CTRL_C) throw new Error("pty dead");
      });
      const terminal = createAgentTerminal(handles, "codex");
      await expect(terminal.gracefulShutdown()).resolves.toBeNull();
      return soleOutcome();
    },
  };

  it("gives every branch its own outcome, and both capture paths the same one", async () => {
    // The point of the whole feature: a reader of daintree.log can tell which
    // branch fired. That only holds if no two branches share a label —
    // checking pairs in isolation would miss a label reused across pairs.
    // The two capture paths are the one deliberate collision: both succeeded,
    // so neither explains a restore fallthrough.
    const results: Record<string, string> = {};
    for (const [name, run] of Object.entries(BRANCHES)) {
      results[name] = await run();
      // Every resolved shutdown ends in TerminalProcess.kill(), which leaves a
      // pending SIGKILL escalation (ProcessTreeKiller). Queued across runners,
      // the next scenario's timer advance would fire the earlier ones and
      // sigkillSweep the mock's pid — a real number — against the real OS.
      vi.clearAllTimers();
    }

    expect(results.capturedAtExit).toBe(results.capturedOnData);

    const distinct = Object.entries(results)
      .filter(([name]) => name !== "capturedAtExit")
      .map(([, outcome]) => outcome);
    expect(new Set(distinct).size).toBe(distinct.length);
  });

  it("reports captured only when an id actually came back", async () => {
    // `captured` is the field the issue asked for — it must track the returned
    // value, not the branch's optimism.
    const hitHandles = createMockPty();
    const hitTerminal = createAgentTerminal(hitHandles);
    const hitPromise = hitTerminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    hitHandles.emitData("claude --resume landed\n");
    const hitResult = await hitPromise;
    expect(contextOf(shutdownEntries()[0])?.captured).toBe(hitResult !== null);
    expect(hitResult).not.toBeNull();
    logBuffer.clear();

    const missHandles = createMockPty();
    const missTerminal = createAgentTerminal(missHandles);
    const missPromise = missTerminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    missHandles.emitData("goodbye, nothing resumable here\n");
    missHandles.emitExit(0);
    const missResult = await missPromise;
    expect(contextOf(shutdownEntries()[0])?.captured).toBe(missResult !== null);
    expect(missResult).toBeNull();
  });

  it("never lets the captured session id reach the log", async () => {
    // A captured id is a resume credential (`--resume <id>`) and logs.getAll
    // serves this buffer to agents verbatim, so leaking one would let any
    // agent with log access resume another terminal's session. `captured`
    // answers the diagnostic question without carrying the secret.
    //
    // The sentinel is deliberately plain: the logger's redaction is keyed on
    // field names, so a leak under a name like `capturedId` would sail
    // through it. Absence here has to come from never passing the id at all.
    const sentinel = "zzz-sentinel-zzz";
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    handles.emitData(`claude --resume ${sentinel}\n`);

    await expect(shutdownPromise).resolves.toBe(sentinel);
    expect(terminal.getInfo().agentSessionId).toBe(sentinel);

    // Positive control first: an empty buffer trivially "contains no secret",
    // so without this the test would stay green if logging were deleted.
    const entries = shutdownEntries();
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(sentinel);

    // Whitelist the context rather than just scanning for this one value: a
    // leak under a brand-new key would slip a substring scan, and the logger's
    // redaction only covers key names it already knows about.
    expect(Object.keys(contextOf(entries[0]) ?? {}).sort()).toEqual([
      "agentId",
      "captured",
      "elapsedMs",
      "outcome",
      "pressesSent",
      "projectId",
      "terminalId",
    ]);
  });

  it("emits at info — loud enough for daintree.log, not louder", async () => {
    // The info floor above proves it isn't debug, but warn would clear that bar
    // too. Raising the floor to warn must silence it, which pins the level from
    // both sides without asserting the literal "info" the implementation uses.
    setLogLevelOverrides({ "*": "warn" });

    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);
    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    await expect(promise).resolves.toBeNull();

    expect(shutdownEntries()).toHaveLength(0);
  });

  it("logs once when a late exit event races the capture that already won", async () => {
    // `finish()` is re-entrant by design — the timer, onData and onExit can
    // all reach it. The log sits behind the same `resolved` guard as the
    // resolve itself, so a losing racer must add nothing.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    handles.emitData("claude --resume winner\n");
    await expect(shutdownPromise).resolves.toBe("winner");

    // An exit already queued inside node-pty when the listeners were disposed.
    handles.emitExitIgnoringDispose(0);

    expect(shutdownEntries()).toHaveLength(1);
  });

  it("carries the terminal's identity and a real elapsed measurement", async () => {
    // The issue's complaint was not being able to tell two panes of the same
    // project apart, so every identity field has to survive the trip.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);
    terminal.getInfo().projectId = "proj-11591";

    const shutdownPromise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    await expect(shutdownPromise).resolves.toBeNull();

    const context = contextOf(shutdownEntries()[0]);

    expect(context?.terminalId).toBe(terminal.getInfo().id);
    expect(context?.projectId).toBe(terminal.getInfo().projectId);
    expect(context?.agentId).toBe(terminal.getInfo().launchAgentId);
    expect(context?.captured).toBe(false);
    // Elapsed has to be measured, not stamped. Bounded on both sides: a
    // hardcoded 0 fails the lower bound, and a sentinel like Infinity or a raw
    // Date.now() stamp fails the upper one.
    expect(context?.elapsedMs).toBeGreaterThanOrEqual(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    expect(context?.elapsedMs).toBeLessThan(GRACEFUL_SHUTDOWN_TIMEOUT_MS * 10);
  });

  it("measures elapsed from the start of the shutdown, not the whole session", async () => {
    // A capture that lands early must report a small elapsed — that is what
    // makes "timeout points at the 2.5s budget" actionable rather than noise.
    const handles = createMockPty();
    const terminal = createAgentTerminal(handles);

    // Age the terminal well past the upper bound first. Without this the
    // terminal is born at the same instant the shutdown starts, so an
    // implementation measuring from spawn time instead of from the shutdown
    // would report the same small number and pass.
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS * 20);

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    handles.emitData("claude --resume quick\n");
    await expect(promise).resolves.toBe("quick");

    const elapsed = contextOf(shutdownEntries()[0])?.elapsedMs ?? -1;
    expect(elapsed).toBeGreaterThanOrEqual(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    expect(elapsed).toBeLessThan(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
  });

  describe("plugin sessionIdPattern that never matches (#18450)", () => {
    const registerPi = (sessionIdPattern: string) =>
      registerPluginAgents("digitalfrontier.agents", [
        {
          id: "pi",
          name: "Pi",
          command: "pi",
          color: "#3366ff",
          iconId: "terminal",
          resume: {
            kind: "session-id",
            args: ["--session", "{sessionId}"],
            sessionIdPattern,
            quitCommand: "/quit",
          },
        },
      ]);

    const warnings = () => shutdownEntries().filter((entry) => entry.level === "warn");

    afterEach(() => clearPluginAgentRegistryForTests());

    it("warns when an anchored pattern misses the teardown output", async () => {
      registerPi("^pi\\b.*? --session (\\S+)");
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "pi");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);
      handles.emitData("redraw\npi --session abc-123\n");
      handles.emitExit(0);
      await expect(promise).resolves.toBeNull();

      const [warning] = warnings();
      expect(warnings()).toHaveLength(1);
      expect(warning?.message).toContain("sessionIdPattern");
      expect(contextOf(warning)?.agentId).toBe("pi");
      expect(contextOf(warning)?.outcome).toBe("exited-no-match");
    });

    it("stays quiet when the unanchored pattern captures", async () => {
      registerPi("pi --session (\\S+)");
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "pi");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);
      handles.emitData("redraw\npi --session abc-123\n");
      await expect(promise).resolves.toBe("abc-123");
      expect(warnings()).toHaveLength(0);
    });

    it("stays quiet when the timeout hits a match still waiting for its boundary", async () => {
      registerPi("pi --session (\\S+)");
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "pi");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);
      handles.emitData("pi --session abc-123");
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS + 1);
      await expect(promise).resolves.toBeNull();
      expect(warnings()).toHaveLength(0);
    });

    it("never warns for a built-in agent that misses", async () => {
      const handles = createMockPty();
      const terminal = createAgentTerminal(handles, "claude");
      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS + 1);
      await expect(promise).resolves.toBeNull();
      expect(warnings()).toHaveLength(0);
    });
  });

  describe("session id assigned at launch (#11782)", () => {
    it("returns the assigned id without writing anything into the PTY", async () => {
      // The whole point of assigning the id up front: the quit signal that the
      // scrape depends on is what a mid-turn agent swallows as chat text and a
      // modal eats outright. Writing nothing means none of that can happen —
      // and nothing is left in the user's transcript either.
      const handles = createMockPty();
      const terminal = createAgentTerminalWithSession(handles, "claude", "assigned-abc");

      await expect(terminal.gracefulShutdown()).resolves.toBe("assigned-abc");

      expect(handles.writeMock).not.toHaveBeenCalled();
      expect(terminal.getInfo().agentSessionId).toBe("assigned-abc");
    });

    it("logs its own outcome rather than inflating the scrape's capture rate", async () => {
      const handles = createMockPty();
      const terminal = createAgentTerminalWithSession(handles, "claude", "assigned-log");

      await terminal.gracefulShutdown();

      const context = contextOf(shutdownEntries()[0]);
      expect(context?.outcome).toBe("preassigned");
      expect(context?.captured).toBe(true);
    });

    it("hands back a plugin agent's assigned id without sending its quit command (#16470)", async () => {
      registerPluginAgents("digitalfrontier.agents", [
        {
          id: "pi",
          name: "Pi",
          command: "pi",
          color: "#3366ff",
          iconId: "terminal",
          resume: {
            kind: "session-id",
            args: ["--session-id", "{sessionId}"],
            assignSessionIdArgs: ["--session-id", "{sessionId}"],
            quitCommand: "/quit",
          },
        },
      ]);
      try {
        const handles = createMockPty();
        const left = createAgentTerminalWithSession(handles, "pi", "pane-left");
        const right = createAgentTerminalWithSession(createMockPty(), "pi", "pane-right");

        const leftId = await left.gracefulShutdown();
        const rightId = await right.gracefulShutdown();

        expect(handles.writeMock).not.toHaveBeenCalled();
        // What each pane's restore runs: two panes, two sessions, after a graceful exit.
        expect(buildResumeCommand("pi", leftId ?? "")).toBe("pi --session-id pane-left");
        expect(buildResumeCommand("pi", rightId ?? "")).toBe("pi --session-id pane-right");
      } finally {
        clearPluginAgentRegistryForTests();
      }
    });

    it("does not hand one agent's stored id to a different live agent", async () => {
      // A pane that launched codex and now hosts a hand-started claude still
      // carries codex's id. Claude declares the capability, so a gate that
      // checked only the capability would file codex's conversation as
      // claude's and restore would resume the wrong one.
      const handles = createMockPty();
      const terminal = createAgentTerminalWithSession(handles, "codex", "codex-owned-id");
      terminal.getInfo().detectedAgentId = "claude";

      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);

      // Falls through to the scrape rather than returning the borrowed id.
      expect(handles.writeMock).toHaveBeenCalled();
      handles.emitData("claude --resume claude-owned-id\n");
      await expect(promise).resolves.toBe("claude-owned-id");
    });

    it("still scrapes for an agent that mints its own id, even when one is stored", async () => {
      // Codex declares no `assignSessionIdArgs`, so a stored id is a PREVIOUS
      // session's, not a promise about this one. Skipping the scrape for it
      // would drop the id only teardown can observe.
      const handles = createMockPty();
      const terminal = createAgentTerminalWithSession(handles, "codex", "stale-codex-id");

      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS + SUBMIT_ENTER_DELAY_MS);

      expect(handles.writeMock).toHaveBeenCalled();

      handles.emitData("codex resume fresh-codex-id\n");
      await expect(promise).resolves.toBe("fresh-codex-id");
    });
  });
});

const NATIVE_READ_BYTES = 64 * 1024;

/**
 * A PTY that behaves like node-pty under flow control: while paused, what the
 * agent prints waits (in the kernel buffer, for real) and reaches listeners
 * only once reads resume. A test that merely invoked the capture callback
 * would pass against the original bug; this one has to actually unblock reads.
 *
 * The backlog is flushed synchronously on resume, which is stricter than
 * node-pty (its stream delivers on the next tick).
 */
function createPausablePty(options?: { writeThrows?: boolean }) {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
  const backlog: string[] = [];
  const events: string[] = [];
  const writes: string[] = [];
  let paused = false;

  const deliver = (data: string) => {
    for (const listener of [...dataListeners]) listener(data);
  };

  const pty: Partial<IPty> = {
    // pid 0 keeps ProcessTreeKiller from signalling a real process.
    pid: 0,
    cols: 80,
    rows: 24,
    write: (data: string) => {
      events.push("write");
      if (options?.writeThrows) throw new Error("EIO");
      writes.push(data);
    },
    resize: () => {},
    kill: vi.fn(),
    pause: () => {
      paused = true;
      events.push("pause");
    },
    resume: () => {
      paused = false;
      events.push("resume");
      while (!paused && backlog.length > 0) deliver(backlog.shift()!);
    },
    onData: (listener: (data: string) => void) => {
      dataListeners.add(listener);
      events.push("listen");
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
      exitListeners.add(listener);
      return { dispose: () => exitListeners.delete(listener) };
    },
  };

  return {
    pty: pty as IPty,
    events,
    writes,
    output(data: string) {
      if (paused) backlog.push(data);
      else deliver(data);
    },
    exit(exitCode: number) {
      for (const listener of [...exitListeners]) listener({ exitCode });
    },
    get paused() {
      return paused;
    },
    get backlog() {
      return backlog.length;
    },
  };
}

type PausablePty = ReturnType<typeof createPausablePty>;

const spawnedTerminals: TerminalProcess[] = [];

function spawnContext(): SpawnContext {
  return { shell: "/bin/zsh", args: ["-l"], env: {} };
}

/**
 * The pty-host side, as `pty-host.ts` wires it: one coordinator per terminal
 * over its raw pause/resume, and the tracker handing out capture windows.
 */
function createHost() {
  const coordinators = new Map<string, PtyPauseCoordinator>();
  const terminals = new Map<string, TerminalProcess>();
  const captureEvents: Array<[string, "open" | "close"]> = [];
  const tracker = new GracefulCaptureTracker({
    getPauseCoordinator: (id) => coordinators.get(id),
    getOrCreatePauseCoordinator: (id) => coordinators.get(id),
    isTerminalLive: (id) => {
      const info = terminals.get(id)?.getInfo();
      return info !== undefined && !info.wasKilled && !info.isExited;
    },
    emitDataLoss: vi.fn(),
  });

  function spawn(
    id: string,
    handles: PausablePty,
    options: {
      agentId?: string;
      agentSessionId?: string;
      withCapture?: boolean;
      openCapture?: TerminalProcessCallbacks["openGracefulCapture"];
      emitData?: (data: string) => void;
    } = {}
  ) {
    const coordinator = new PtyPauseCoordinator({
      pause: () => handles.pty.pause(),
      resume: () => handles.pty.resume(),
    });
    coordinators.set(id, coordinator);
    const callbacks: TerminalProcessCallbacks = {
      emitData: (_termId, data) => options.emitData?.(String(data)),
      onExit: () => {},
    };
    if (options.withCapture !== false) {
      callbacks.openGracefulCapture =
        options.openCapture ??
        ((termId) => {
          // Logged before opening: opening is what resumes reads.
          handles.events.push("capture-open");
          const lease = tracker.open(termId);
          if (!lease) {
            handles.events.pop();
            return null;
          }
          captureEvents.push([termId, "open"]);
          return {
            shouldDiscard: (data) => lease.shouldDiscard(data),
            close: () => {
              captureEvents.push([termId, "close"]);
              handles.events.push("capture-close");
              lease.close();
            },
          };
        });
    }
    const terminal = new TerminalProcess(
      id,
      {
        cwd: process.cwd(),
        cols: 80,
        rows: 24,
        kind: "terminal",
        launchAgentId: options.agentId,
        agentSessionId: options.agentSessionId,
      },
      callbacks,
      {
        agentStateService: {
          handleActivityState: () => {},
          updateAgentState: () => {},
          emitAgentKilled: () => {},
          // Reached here, unlike in the single-listener mock elsewhere: every
          // exit listener fires, TerminalProcess's own included.
          emitAgentCompleted: () => {},
        } as never,
        ptyPool: null,
        processTreeCache: null,
      },
      spawnContext(),
      handles.pty
    );
    terminals.set(id, terminal);
    spawnedTerminals.push(terminal);
    handles.events.length = 0;
    return { terminal, coordinator };
  }

  return { tracker, spawn, captureEvents };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("TerminalProcess.gracefulShutdown — capture window (#12432)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    gracefulMatcherInputs.length = 0;
  });

  afterEach(async () => {
    // Let the shared headless scheduler run its pending tick before timers are
    // cleared: a cancelled tick leaves it convinced one is still coming.
    await vi.advanceTimersByTimeAsync(0);
    for (const terminal of spawnedTerminals.splice(0)) terminal.dispose();
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("captures through a governor hold that predates the teardown", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "claude" });
    coordinator.pause("resource-governor");
    expect(handles.paused).toBe(true);

    const startedAt = Date.now();
    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    expect(handles.writes).toContain("/quit\r");

    handles.output("claude --resume held-1\n");

    await expect(promise).resolves.toBe("held-1");
    expect(Date.now() - startedAt).toBeLessThan(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    expect(coordinator.isCapturing).toBe(false);
  });

  it("times out on the same hold when nothing opens a capture window", async () => {
    // The control for the test above: the harness really does withhold output.
    const host = createHost();
    const handles = createPausablePty();
    const { terminal, coordinator } = host.spawn("t1", handles, {
      agentId: "claude",
      withCapture: false,
    });
    coordinator.pause("resource-governor");

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    handles.output("claude --resume held-2\n");
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);

    await expect(promise).resolves.toBeNull();
    expect(handles.backlog).toBe(1);
  });

  it("opens the window after its listeners exist and before the first write", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "codex" });
    coordinator.pause("port-queue-2");

    const promise = terminal.gracefulShutdown();
    await flushMicrotasks();

    const { events } = handles;
    expect(events.indexOf("listen")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("listen")).toBeLessThan(events.indexOf("capture-open"));
    expect(events.indexOf("capture-open")).toBeLessThan(events.indexOf("resume"));
    expect(events.indexOf("resume")).toBeLessThan(events.indexOf("write"));

    handles.output("  codex resume ordered-1\n");
    await expect(promise).resolves.toBe("ordered-1");
    expect(events.indexOf("capture-close")).toBeGreaterThan(events.indexOf("write"));
  });

  it("keeps draining through another pressure sample while an unrelated terminal stays paused", async () => {
    const host = createHost();
    const capturing = createPausablePty();
    const bystander = createPausablePty();
    const a = host.spawn("t1", capturing, { agentId: "codex" });
    const b = host.spawn("t2", bystander, { agentId: "codex" });
    a.coordinator.pause("resource-governor");
    b.coordinator.pause("resource-governor");

    const promise = a.terminal.gracefulShutdown();
    await flushMicrotasks();
    expect(capturing.writes).toEqual([CTRL_C]);

    // The governor disengages and re-engages mid-handshake.
    for (const { coordinator } of [a, b]) coordinator.resume("resource-governor");
    for (const { coordinator } of [a, b]) coordinator.pause("resource-governor");

    expect(capturing.paused).toBe(false);
    expect(bystander.paused).toBe(true);
    bystander.output("still held\n");
    expect(bystander.backlog).toBe(1);

    // Fresh gate output reaches the escalation, so it can continue.
    capturing.output(CODEX_INTERRUPT_FRAME);
    await flushMicrotasks();
    expect(capturing.writes).toEqual([CTRL_C, CTRL_C]);

    capturing.output("  codex resume drained-1\n");
    await expect(promise).resolves.toBe("drained-1");
    expect(bystander.paused).toBe(true);
    expect(b.coordinator.isCapturing).toBe(false);
  });

  it("keeps held output out of the rest of the pipeline", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const delivered: string[] = [];
    const { terminal, coordinator } = host.spawn("t1", handles, {
      agentId: "claude",
      emitData: (data) => delivered.push(data),
    });
    const mirrorFeeds = vi.spyOn(headlessMirrorScheduler, "enqueue");

    handles.output("history line\n");
    expect(delivered).toEqual(["history line\n"]);
    expect(mirrorFeeds).toHaveBeenCalled();

    coordinator.pause("resource-governor");
    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    delivered.length = 0;
    mirrorFeeds.mockClear();
    for (let i = 0; i < 20; i++) handles.output("x".repeat(NATIVE_READ_BYTES));
    expect(delivered).toEqual([]);
    expect(mirrorFeeds).not.toHaveBeenCalled();

    // Once nothing holds it any more, output flows everywhere as usual.
    coordinator.resume("resource-governor");
    handles.output("visible goodbye\n");
    expect(delivered).toEqual(["visible goodbye\n"]);
    expect(mirrorFeeds).toHaveBeenCalled();

    handles.output("claude --resume shed-1\n");
    await expect(promise).resolves.toBe("shed-1");
  });

  it("still answers a colour query the held output carries", async () => {
    // A TUI blocks on this reply for longer than the teardown budget, so a
    // discarded query would cost the hint it prints afterwards.
    const host = createHost();
    const handles = createPausablePty();
    const delivered: string[] = [];
    const { terminal, coordinator } = host.spawn("t1", handles, {
      agentId: "claude",
      emitData: (data) => delivered.push(data),
    });
    coordinator.pause("resource-governor");

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    const writesBefore = handles.writes.length;

    handles.output("\x1b]11;?\x07");

    const replies = handles.writes.slice(writesBefore);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.startsWith("\x1b]11;rgb:")).toBe(true);
    expect(delivered).toEqual([]);

    handles.output("claude --resume answered-1\n");
    await expect(promise).resolves.toBe("answered-1");
  });

  it("captures while a renderer that never acknowledges stays within its queue watermark", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const coordinatorRef: { current?: PtyPauseCoordinator } = {};
    const queue = new IpcQueueManager({
      getTerminal: () => undefined,
      getPauseCoordinator: () => coordinatorRef.current,
      sendEvent: vi.fn(),
      metricsEnabled: () => false,
      emitTerminalStatus: vi.fn(),
      emitReliabilityMetric: vi.fn(),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The host's IPC fallback: post, account, and let the watermark decide.
    const { terminal, coordinator } = host.spawn("t1", handles, {
      agentId: "claude",
      emitData: (data) => {
        const bytes = Buffer.byteLength(data, "utf8");
        queue.addBytes("t1", bytes);
        queue.applyBackpressure("t1", queue.getUtilization("t1"));
      },
    });
    coordinatorRef.current = coordinator;

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);

    // Several times the queue's hard cap, and not one acknowledgement.
    for (let i = 0; i < 150; i++) {
      handles.output("y".repeat(NATIVE_READ_BYTES));
      expect(handles.paused).toBe(false);
    }
    const highWatermarkBytes = (IPC_MAX_QUEUE_BYTES * IPC_HIGH_WATERMARK_PERCENT) / 100;
    expect(coordinator.hasToken("ipc-queue")).toBe(true);
    expect(queue.getQueuedBytes("t1")).toBeLessThan(highWatermarkBytes + NATIVE_READ_BYTES);

    handles.output("claude --resume unacked-1\n");
    await expect(promise).resolves.toBe("unacked-1");
    queue.dispose();
  });

  it("scans a bounded window however much the agent prints before its hint", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal } = host.spawn("t1", handles, { agentId: "claude" });

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    for (let i = 0; i < 40; i++) handles.output("z".repeat(NATIVE_READ_BYTES));
    handles.output("claude --resume frag-");
    handles.output("ment-1\n");

    await expect(promise).resolves.toBe("frag-ment-1");
    expect(gracefulMatcherInputs.length).toBeGreaterThan(40);
    expect(Math.max(...gracefulMatcherInputs)).toBeLessThanOrEqual(
      GRACEFUL_SHUTDOWN_BUFFER_SIZE + NATIVE_READ_BYTES
    );
  });

  it("reads the gate at the head of a burst larger than the capture buffer", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal } = host.spawn("t1", handles, { agentId: "codex" });

    const promise = terminal.gracefulShutdown();
    await flushMicrotasks();
    expect(handles.writes).toEqual([CTRL_C]);

    handles.output(`${CODEX_INTERRUPT_FRAME}${"\x1b[0m.".repeat(8 * 1024)}`);
    await flushMicrotasks();
    expect(handles.writes).toEqual([CTRL_C, CTRL_C]);

    handles.output("  codex resume burst-gate\n");
    await expect(promise).resolves.toBe("burst-gate");
  });

  it("settles without writing when the agent was already on its way out", async () => {
    // The hint was printed while the terminal was held — the agent was quit a
    // moment before the teardown began. Resumed reads can deliver it before a
    // single byte is written, and nothing must be sent after it.
    const host = createHost();
    const handles = createPausablePty();
    const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "claude" });
    coordinator.pause("resource-governor");
    handles.output("claude --resume already-1\n");

    const promise = terminal.gracefulShutdown();

    await expect(promise).resolves.toBe("already-1");
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    expect(handles.writes).toEqual([]);
    expect(host.captureEvents).toEqual([
      ["t1", "open"],
      ["t1", "close"],
    ]);
  });

  it("puts a surviving terminal back under its holds when its close fails", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "codex" });
    coordinator.pause("resource-governor");
    vi.spyOn(terminal, "kill").mockImplementation(() => {
      throw new Error("kill exploded");
    });

    const promise = terminal.gracefulShutdown();
    await flushMicrotasks();
    handles.output("  codex resume survivor-1\n");
    await expect(promise).resolves.toBe("survivor-1");

    expect(terminal.getInfo().wasKilled).toBeFalsy();
    expect(coordinator.isCapturing).toBe(false);
    expect(host.tracker.isCapturing("t1")).toBe(false);
    expect(handles.paused).toBe(true);

    // Output produced now waits for the governor, as it would for any terminal.
    handles.output("after the failed close\n");
    expect(handles.backlog).toBe(1);
  });

  describe("under a system-sleep hold", () => {
    it("never reads past it, so a teardown asleep through its deadline times out", async () => {
      const host = createHost();
      const handles = createPausablePty();
      const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "claude" });
      coordinator.pause("system-sleep");

      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      handles.output("claude --resume asleep-1\n");
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);

      await expect(promise).resolves.toBeNull();
      expect(handles.backlog).toBe(1);
      expect(coordinator.hasToken("system-sleep")).toBe(true);
    });

    it("captures once the machine wakes, even with other holds still recorded", async () => {
      const host = createHost();
      const handles = createPausablePty();
      const { terminal, coordinator } = host.spawn("t1", handles, { agentId: "claude" });
      coordinator.pause("system-sleep");
      coordinator.pause("resource-governor");

      const promise = terminal.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
      handles.output("claude --resume woke-1\n");
      expect(handles.backlog).toBe(1);

      coordinator.resume("system-sleep");

      await expect(promise).resolves.toBe("woke-1");
    });
  });

  describe("opens and closes the window exactly once", () => {
    async function expectOneWindow(
      run: (ctx: { terminal: TerminalProcess; handles: PausablePty }) => Promise<unknown>,
      options: { agentId?: string; writeThrows?: boolean } = {}
    ) {
      const host = createHost();
      const handles = createPausablePty({ writeThrows: options.writeThrows });
      const { terminal, coordinator } = host.spawn("t1", handles, {
        agentId: options.agentId ?? "claude",
      });
      coordinator.pause("resource-governor");

      await run({ terminal, handles });

      expect(host.captureEvents).toEqual([
        ["t1", "open"],
        ["t1", "close"],
      ]);
      expect(coordinator.isCapturing).toBe(false);
      expect(host.tracker.isCapturing("t1")).toBe(false);
    }

    it("when the agent prints nothing", async () => {
      await expectOneWindow(async ({ terminal }) => {
        const promise = terminal.gracefulShutdown();
        await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
        await expect(promise).resolves.toBeNull();
      });
    });

    it("when the process exits early", async () => {
      await expectOneWindow(async ({ terminal, handles }) => {
        const promise = terminal.gracefulShutdown();
        await flushMicrotasks();
        handles.exit(0);
        await expect(promise).resolves.toBeNull();
      });
    });

    it("when the hint arrives in fragments", async () => {
      await expectOneWindow(
        async ({ terminal, handles }) => {
          const promise = terminal.gracefulShutdown();
          await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
          handles.output("Resume with: gemini --resume fc1c3a37-2294-4");
          await flushMicrotasks();
          handles.output("c8d-9abc-1234567890ab\n");
          await expect(promise).resolves.toBe("fc1c3a37-2294-4c8d-9abc-1234567890ab");
        },
        { agentId: "gemini" }
      );
    });

    it("when the prelude write fails", async () => {
      await expectOneWindow(
        async ({ terminal }) => {
          await expect(terminal.gracefulShutdown()).resolves.toBeNull();
        },
        { writeThrows: true }
      );
    });

    it("when the gated press fails to write", async () => {
      await expectOneWindow(
        async ({ terminal }) => {
          await expect(terminal.gracefulShutdown()).resolves.toBeNull();
        },
        { agentId: "codex", writeThrows: true }
      );
    });

    it("when the kill on the way out throws", async () => {
      await expectOneWindow(
        async ({ terminal, handles }) => {
          vi.spyOn(terminal, "kill").mockImplementation(() => {
            throw new Error("kill exploded");
          });
          const promise = terminal.gracefulShutdown();
          await flushMicrotasks();
          handles.output("  codex resume kill-throws\n");
          await expect(promise).resolves.toBe("kill-throws");
        },
        { agentId: "codex" }
      );
    });

    it("when close requests overlap", async () => {
      await expectOneWindow(
        async ({ terminal, handles }) => {
          const first = terminal.gracefulShutdown();
          const second = terminal.gracefulShutdown();
          await flushMicrotasks();
          const third = terminal.gracefulShutdown();
          handles.output("  codex resume overlap-1\n");
          await expect(Promise.all([first, second, third])).resolves.toEqual([
            "overlap-1",
            "overlap-1",
            "overlap-1",
          ]);
          expect(handles.writes).toEqual([CTRL_C]);
        },
        { agentId: "codex" }
      );
    });

    it("when a burst larger than the capture buffer carries the hint at its head", async () => {
      await expectOneWindow(async ({ terminal, handles }) => {
        const promise = terminal.gracefulShutdown();
        await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
        handles.output(`claude --resume burst-1\n${"x".repeat(NATIVE_READ_BYTES)}`);
        await expect(promise).resolves.toBe("burst-1");
      });
    });
  });

  it("opens no window for a teardown that writes nothing", async () => {
    const host = createHost();
    const plain = createPausablePty();
    const assigned = createPausablePty();
    const plainTerminal = host.spawn("plain", plain).terminal;
    const assignedTerminal = host.spawn("assigned", assigned, {
      agentId: "claude",
      agentSessionId: "assigned-1",
    }).terminal;

    await expect(plainTerminal.gracefulShutdown()).resolves.toBeNull();
    await expect(assignedTerminal.gracefulShutdown()).resolves.toBe("assigned-1");

    expect(host.captureEvents).toEqual([]);
  });

  it("still tears down when the host cannot open the window", async () => {
    const host = createHost();
    const handles = createPausablePty();
    const { terminal } = host.spawn("t1", handles, {
      agentId: "claude",
      openCapture: () => {
        throw new Error("host unavailable");
      },
    });

    const promise = terminal.gracefulShutdown();
    await vi.advanceTimersByTimeAsync(GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS);
    expect(handles.writes).toContain("/quit\r");
    handles.output("claude --resume no-window\n");

    await expect(promise).resolves.toBe("no-window");
  });
});
