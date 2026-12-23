import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { TerminalProcess } from "../TerminalProcess.js";
import type { SpawnContext } from "../terminalSpawn.js";
import type { ProcessTreeCache } from "../../ProcessTreeCache.js";
import type { DetectionResult } from "../../ProcessDetector.js";
import { makeAgentResult, makeNoAgentResult } from "../../ProcessDetector.js";
import { events } from "../../events.js";
import type { DaintreeEventMap } from "../../events.js";
import { getAgentConfig } from "../../../../shared/config/agentRegistry.js";
import { getGitBranch } from "../../../utils/gitUtils.js";
import { createSessionIdMatcher } from "../sessionIdCapture.js";
import {
  finishAgentSessionCaptures,
  resetAgentSessionCaptureDeliveryForTests,
} from "../agentSessionCaptureDelivery.js";

vi.mock("node-pty", () => {
  return { spawn: vi.fn() };
});

vi.mock("../terminalSessionPersistence.js", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    TERMINAL_SESSION_PERSISTENCE_ENABLED: false,
    persistSessionSnapshotSync: vi.fn(),
    persistSessionSnapshotAsync: vi.fn(),
  };
});

// The capture stamps a best-effort branch by shelling out to git. Never let a
// unit test spawn a real process — and pin the value so the record assertions
// below can prove the stamp actually rides along.
vi.mock("../../../utils/gitUtils.js", () => ({
  getGitBranch: vi.fn(async () => "feature/passive-capture"),
}));

const SESSION_ID = "0199f8c1-2b4d-7e3a-9f10-5c6d7e8f9a0b";
const OTHER_SESSION_ID = "0199f8c1-2b4d-7e3a-9f10-5c6d7e8f9a0c";

/** Codex's real hint line, so a pattern change upstream fails these tests. */
function codexHint(id: string): string {
  const resume = getAgentConfig("codex")?.resume;
  if (resume?.kind !== "session-id" || !resume.sessionIdPattern) {
    throw new Error("codex must declare a sessionIdPattern");
  }
  const line = `  To continue this session, run codex resume ${id}`;
  if (!new RegExp(resume.sessionIdPattern).test(line)) {
    throw new Error("fixture no longer matches codex's declared sessionIdPattern");
  }
  return line;
}

/**
 * Claude Code's exit farewell as 2.1.319 writes it — each line dimmed, then a
 * dimmed empty line — checked against the registry so a pattern change fails
 * these tests.
 */
function claudeFarewell(id: string): string {
  const resume = getAgentConfig("claude")?.resume;
  if (resume?.kind !== "session-id" || !resume.sessionIdPattern) {
    throw new Error("claude must declare a sessionIdPattern");
  }
  const line = `claude --resume ${id}`;
  if (new RegExp(resume.sessionIdPattern).exec(line)?.[1] !== id) {
    throw new Error("fixture no longer matches claude's declared sessionIdPattern");
  }
  const dim = (text: string) => `\x1b[2m${text}\x1b[22m`;
  return `${dim("Resume this session with:")}\r\n${dim(line)}\r\n${dim("")}`;
}

type MockPty = IPty & {
  __emitData: (data: string) => void;
  __emitExit: (exitCode?: number, signal?: number) => void;
};

function createMockPty(): MockPty {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();

  const pty: Partial<MockPty> = {
    // 0, not a plausible pid: kill paths route through ProcessTreeKiller, which
    // signals a real process for any pid > 0.
    pid: 0,
    cols: 80,
    rows: 24,
    write: () => {},
    resize: () => {},
    kill: vi.fn(),
    pause: () => {},
    resume: () => {},
    onData: (callback: (data: string) => void) => {
      dataListeners.add(callback);
      return { dispose: () => dataListeners.delete(callback) };
    },
    onExit: (callback: (event: { exitCode: number; signal?: number }) => void) => {
      exitListeners.add(callback);
      return { dispose: () => exitListeners.delete(callback) };
    },
    __emitData: (data: string) => {
      for (const listener of dataListeners) listener(data);
    },
    __emitExit: (exitCode = 0, signal = 0) => {
      for (const listener of [...exitListeners]) listener({ exitCode, signal });
    },
  };
  return pty as MockPty;
}

function createMockProcessTreeCache(): ProcessTreeCache {
  return {
    getDescendantPids: vi.fn().mockReturnValue([]),
    getChildPids: vi.fn().mockReturnValue([]),
    getChildren: vi.fn().mockReturnValue([]),
    getProcess: vi.fn(),
    hasChildren: vi.fn().mockReturnValue(false),
    start: vi.fn(),
    stop: vi.fn(),
    onRefresh: vi.fn().mockReturnValue(() => {}),
    refresh: vi.fn(),
    getLastRefreshTime: vi.fn().mockReturnValue(0),
    getLastSweepStartedAt: vi.fn().mockReturnValue(0),
    requestRefresh: vi.fn(),
    getLastError: vi.fn().mockReturnValue(null),
    getCacheSize: vi.fn().mockReturnValue(0),
  } as unknown as ProcessTreeCache;
}

type TerminalProcessOptions = ConstructorParameters<typeof TerminalProcess>[1];
type TerminalProcessDeps = ConstructorParameters<typeof TerminalProcess>[3];

function createTerminal(overrides: Partial<Record<string, unknown>> = {}): TerminalProcess {
  const options = {
    cwd: "/tmp/passive-capture",
    cols: 80,
    rows: 24,
    kind: "terminal",
    launchAgentId: "codex",
    projectId: "proj-1",
    worktreeId: "wt-1",
    agentLaunchFlags: ["--yolo"],
    agentModelId: "gpt-5",
    launchGeneration: 7,
    ...overrides,
  } as TerminalProcessOptions;
  const ctx: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };
  const terminal = new TerminalProcess(
    "t-passive",
    options,
    { emitData: () => {}, onExit: () => {} },
    {
      agentStateService: {
        handleActivityState: () => {},
        updateAgentState: () => {},
        emitAgentKilled: () => {},
        emitAgentCompleted: () => {},
      } as unknown as TerminalProcessDeps["agentStateService"],
      ptyPool: null,
      processTreeCache: createMockProcessTreeCache(),
    } as TerminalProcessDeps,
    ctx,
    createMockPty()
  );
  // The production foreground probe is an async stale-while-revalidate cache
  // whose pre-first-probe sentinel would hold the demotion gate closed here.
  (
    terminal as unknown as { readForegroundProcessGroupSnapshot: () => null }
  ).readForegroundProcessGroupSnapshot = () => null;
  return terminal;
}

function spawnedAt(terminal: TerminalProcess): number {
  return (terminal as unknown as { terminalInfo: { spawnedAt: number } }).terminalInfo.spawnedAt;
}

function detect(
  terminal: TerminalProcess,
  result: DetectionResult,
  at = spawnedAt(terminal)
): void {
  (
    terminal as unknown as { handleAgentDetection: (r: DetectionResult, s: number) => void }
  ).handleAgentDetection(result, at);
}

function mockPty(terminal: TerminalProcess): MockPty {
  return terminal.getInfo().ptyProcess as MockPty;
}

/** Promote to a live Codex identity, the state both boundaries start from. */
function promoteCodex(terminal: TerminalProcess): void {
  detect(terminal, makeAgentResult({ agentType: "codex", processIconId: "codex" }));
}

/** Prompt-return is the evidence that clears a launch-anchored agent. */
function demote(terminal: TerminalProcess): void {
  detect(terminal, makeNoAgentResult({ evidenceSource: "shell_command" }));
}

describe("passive agent session capture", () => {
  let captured: DaintreeEventMap["agent-session:captured"][];
  let unsubscribe: () => void;
  let terminals: TerminalProcess[];

  beforeEach(() => {
    captured = [];
    terminals = [];
    unsubscribe = events.on("agent-session:captured", (payload) => {
      captured.push(payload);
    });
  });

  afterEach(() => {
    // Dispose before unsubscribing: a capture emitted during teardown should be
    // attributable to the test that caused it rather than silently dropped.
    for (const terminal of terminals) {
      try {
        terminal.dispose();
      } catch {
        // Already torn down by the test.
      }
    }
    unsubscribe();
    vi.clearAllMocks();
    resetAgentSessionCaptureDeliveryForTests();
  });

  function track(terminal: TerminalProcess): TerminalProcess {
    terminals.push(terminal);
    return terminal;
  }

  /**
   * Drain `emitCapture`'s unawaited branch-probe IIFE. `setImmediate` runs after
   * the whole microtask queue, so this stays sound if the emit path ever grows
   * another `await` — a single-microtask flush would silently turn every
   * "stays silent" assertion below into an unconditional pass.
   */
  async function flushCapture(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
  }

  describe("natural PTY exit", () => {
    it("captures the resume hint the agent printed on its way out", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      terminal.getInfo().lastObservedTitle = "Fixing the parser";
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].terminalId).toBe("t-passive");
      // A PTY exit is one close per incarnation, so it keeps the ledger gate.
      expect(captured[0].launchGeneration).toBe(7);
      expect(captured[0].boundary).toBe("exit");
      expect(captured[0].record).toEqual({
        sessionId: SESSION_ID,
        agentId: "codex",
        worktreeId: "wt-1",
        title: "Fixing the parser",
        projectId: "proj-1",
        agentLaunchFlags: ["--yolo"],
        agentModelId: "gpt-5",
        cwd: "/tmp/passive-capture",
        branch: "feature/passive-capture",
        // The agent ended itself; the incarnation is named so a later close of
        // its pane can take this record as the close.
        closedBy: "exit",
        terminal: { id: "t-passive", spawnedAt: terminal.getInfo().spawnedAt },
      });
    });

    it("accepts a hint delivered with no trailing newline before exit", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(codexHint(SESSION_ID));
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
    });

    it("takes the last hint when the buffer holds more than one", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint("stale-session-id")}\n`);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
    });

    it("stays silent when the graceful teardown already holds the id", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      // What gracefulShutdown's finish() does on a successful capture.
      terminal.getInfo().agentSessionId = SESSION_ID;
      terminal.getInfo().sessionIdCapturedAtTeardown = true;
      terminal.kill("graceful-shutdown");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("captures for a hand-started agent even though a launch id is on file", async () => {
      // Claude was launched with an assigned id and quit; the user ran Codex by
      // hand; Daintree closed the pane and the quit signal was swallowed. The
      // stale Claude id must not be read as "the teardown already has this one".
      const terminal = track(
        createTerminal({ launchAgentId: "claude", agentSessionId: "assigned-at-launch" })
      );
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      terminal.kill("graceful-shutdown");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
      expect(captured[0].record.agentId).toBe("codex");
    });

    it("still captures when a graceful teardown ran but captured nothing", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      // gracefulShutdown kills on EVERY outcome but writes agentSessionId only
      // on a real capture, so a swallowed quit signal lands here — the case this
      // backstop exists for. kill() tears the mirror down, leaving the raw
      // forensic tail as the only surviving evidence.
      terminal.kill("graceful-shutdown");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
    });

    it("stays silent when the agent printed no hint", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData("goodbye\n$ \n");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("stays silent for the assistant's overlay terminal", async () => {
      // Not a resumable grid pane, exactly as trash expiry treats it (#12183).
      const terminal = track(createTerminal({ isAssistantTerminal: true }));
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("stays silent for a terminal that never hosted an agent", async () => {
      const terminal = track(createTerminal({ launchAgentId: undefined }));
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });
  });

  describe("demotion to a surviving shell", () => {
    it("captures the resume hint when the agent quits but the pane lives on", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n\nuser@host project % `);
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
      // Deliberately ungated: a surviving shell can host several agent runs in
      // one generation, and gating would let the first consume the only slot.
      expect(captured[0].launchGeneration).toBeNull();
      // Named explicitly, not implied by the null above — which also means
      // "unknown" to the journal.
      expect(captured[0].boundary).toBe("demotion");
    });

    it("moves an id noted while the run went on to the one it ended in (#18552)", async () => {
      const terminal = track(createTerminal({ launchAgentId: "codex" }));
      promoteCodex(terminal);
      terminal.getInfo().agentSessionId = "noted-live";
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(terminal.getInfo().agentSessionId).toBe(SESSION_ID);
    });

    it("still clears the live identity and emits agent:exited", async () => {
      const exited: unknown[] = [];
      const off = events.on("agent:exited", (payload) => exited.push(payload));
      try {
        const terminal = track(createTerminal());
        promoteCodex(terminal);
        mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
        demote(terminal);

        await flushCapture();
        expect(terminal.getInfo().detectedAgentId).toBeUndefined();
        expect(exited).toHaveLength(1);
      } finally {
        off();
      }
    });

    it("rejects a mid-conversation mention pushed past the trailing-line window", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(
        [
          `I resumed it earlier with codex resume ${SESSION_ID} and it worked`,
          "$ npm test",
          "  ok 1 - first",
          "  ok 2 - second",
          "  ok 3 - third",
          "  ok 4 - fourth",
          "  ok 5 - fifth",
          "  ok 6 - sixth",
          "  ok 7 - seventh",
          "user@host project % ",
        ].join("\n")
      );
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("captures a hint that soft-wrapped in a narrow pane", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      // A soft wrap is a rendering artifact — the pty emits no byte for it — so
      // the id must survive intact. Scanning rendered terminal rows instead
      // would split it here and journal a truncated id.
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
      expect(captured[0].record.sessionId).toHaveLength(SESSION_ID.length);
    });

    it("holds a hint that is still mid-arrival on a live PTY", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      // No trailing character yet — the id may still be arriving, and a
      // truncated id would send restore to a session that does not exist.
      mockPty(terminal).__emitData(codexHint(SESSION_ID.slice(0, 18)));
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("captures each agent run in a shell that hosts several", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);
      await flushCapture();

      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint("second-run-session-id")}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured.map((c) => c.record.sessionId)).toEqual([
        SESSION_ID,
        "second-run-session-id",
      ]);
      expect(captured.every((c) => c.launchGeneration === null)).toBe(true);
    });

    it("stays silent when a plain process icon clears with no agent behind it", async () => {
      const terminal = track(createTerminal({ launchAgentId: undefined }));
      detect(terminal, makeAgentResult({ processIconId: "npm", processName: "npm" }));
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });

    it("stays silent for a stale detection from a previous incarnation", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      // Deliberately no prompt-shaped tail: IdentityWatcher's own prompt-return
      // heuristic drives a genuine demotion through the same entry point, which
      // would make the stale-guard assertion below vacuous. The identity check
      // proves no real demotion slipped in.
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\nthinking...\n`);
      detect(terminal, makeNoAgentResult({ evidenceSource: "shell_command" }), 1);

      await flushCapture();
      expect(terminal.getInfo().detectedAgentId).toBe("codex");
      expect(captured).toHaveLength(0);
    });
  });

  describe("quit-time delivery barrier (#12433)", () => {
    it("delivers an id still waiting on its branch stamp, without the stamp", async () => {
      // A wedged git probe: the stamp would never arrive on its own.
      vi.mocked(getGitBranch).mockImplementationOnce(() => new Promise<string | null>(() => {}));
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(0);

      const result = await finishAgentSessionCaptures(1_000);

      expect(result).toEqual({ complete: true, pending: 0 });
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
      expect(captured[0].record).not.toHaveProperty("branch");
    });

    it("skips the branch stamp entirely for a capture after the barrier", async () => {
      await finishAgentSessionCaptures(0);
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(getGitBranch).not.toHaveBeenCalled();
      expect(captured).toHaveLength(1);
      expect(captured[0].record).not.toHaveProperty("branch");
    });
  });

  describe("preassigned session ids", () => {
    it("journals the launch-assigned id without scraping", async () => {
      const terminal = track(
        createTerminal({ launchAgentId: "claude", agentSessionId: "assigned-at-launch" })
      );
      detect(terminal, makeAgentResult({ agentType: "claude", processIconId: "claude" }));
      // Deliberately no hint in the output — the assigned id needs no scrape.
      mockPty(terminal).__emitData("bye\n$ ");
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe("assigned-at-launch");
      expect(captured[0].record.agentId).toBe("claude");
    });

    describe("after a switch inside the CLI (#16377)", () => {
      const LAUNCH_ID = "b385c7f7-e72d-476d-ae70-c608446c8b81";
      const ENDED_ID = "af2ad2f5-cbb1-4eb8-a5cc-26f56d37b075";

      function promoteClaude(terminal: TerminalProcess): void {
        detect(terminal, makeAgentResult({ agentType: "claude", processIconId: "claude" }));
      }

      function launchedClaude(): TerminalProcess {
        return track(createTerminal({ launchAgentId: "claude", agentSessionId: LAUNCH_ID }));
      }

      /** The run's last output, then its end: back at the shell prompt, or the PTY gone. */
      function endRun(
        terminal: TerminalProcess,
        boundary: "exit" | "demotion",
        tail: string
      ): void {
        if (boundary === "demotion") {
          mockPty(terminal).__emitData(`${tail}user@host project % `);
          demote(terminal);
        } else {
          mockPty(terminal).__emitData(tail);
          mockPty(terminal).__emitExit(0);
        }
      }

      /** What the registry's own pattern makes of `text`, with no farewell window. */
      function claudeMatch(text: string, boundary: "stream" | "eof") {
        const resume = getAgentConfig("claude")?.resume;
        if (resume?.kind !== "session-id") throw new Error("claude must resume by session id");
        return createSessionIdMatcher(resume.sessionIdPattern)!(text, {
          occurrence: "last",
          boundary,
        });
      }

      it.each([
        ["a demotion to the shell", "demotion"],
        ["a PTY exit", "exit"],
      ] as const)("files the conversation the farewell names on %s", async (_label, boundary) => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        terminal.getInfo().lastObservedTitle = "Where the run ended";
        // `/resume` moved the run to another conversation; argv still says A.
        endRun(terminal, boundary, claudeFarewell(ENDED_ID));

        await flushCapture();
        expect(captured).toHaveLength(1);
        expect(captured[0].record.sessionId).toBe(ENDED_ID);
        expect(captured[0].record.title).toBe("Where the run ended");
        expect(captured[0].boundary).toBe(boundary);
        // Main reads the launched run from this to move the saved pane.
        expect(captured[0].run).toEqual({ launchGeneration: 7, agentIncarnation: 0 });
        // What a renderer reload and a later close read follows it too.
        expect(terminal.getInfo().agentSessionId).toBe(ENDED_ID);
      });

      it("takes the newest id when the tail names several", async () => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        mockPty(terminal).__emitData(
          `try claude --resume ${OTHER_SESSION_ID}\n${claudeFarewell(ENDED_ID)}$ `
        );
        demote(terminal);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([ENDED_ID]);
      });

      it.each([
        ["demotion", "a farewell naming it", claudeFarewell(LAUNCH_ID)],
        ["demotion", "no farewell", "bye\r\n"],
        ["exit", "a farewell naming it", claudeFarewell(LAUNCH_ID)],
        ["exit", "no farewell", "bye\r\n"],
      ] as const)("keeps the assigned id on a %s with %s", async (boundary, _label, tail) => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        terminal.getInfo().lastObservedTitle = "Same conversation";
        endRun(terminal, boundary, tail);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([LAUNCH_ID]);
        expect(captured[0].record.title).toBe("Same conversation");
        expect(terminal.getInfo().agentSessionId).toBe(LAUNCH_ID);
      });

      it.each(["exit", "demotion"] as const)(
        "keeps the assigned id when an exit with no farewell leaves prose naming another (%s)",
        async (boundary) => {
          // A double Ctrl-C prints no farewell, so the answer on screen is the tail.
          const terminal = launchedClaude();
          promoteClaude(terminal);
          const tail =
            "To pick this up later, run claude --resume abc123.\r\nPress Ctrl-C again to exit\r\n";
          expect(claudeMatch(tail, "eof")).toEqual({ kind: "match", sessionId: "abc123" });
          endRun(terminal, boundary, tail);

          await flushCapture();
          expect(captured.map((c) => c.record.sessionId)).toEqual([LAUNCH_ID]);
          expect(terminal.getInfo().agentSessionId).toBe(LAUNCH_ID);
        }
      );

      it("files nothing more when the shell the run left exits", async () => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        endRun(terminal, "demotion", claudeFarewell(ENDED_ID));
        mockPty(terminal).__emitExit(0);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([ENDED_ID]);
      });

      it("keeps the assigned id when a demotion's farewell may still be arriving", async () => {
        // Nothing has ended the id yet, so it could be a prefix of the real one.
        const terminal = launchedClaude();
        promoteClaude(terminal);
        const output = `Resume this session with:\nclaude --resume ${ENDED_ID}`;
        expect(claudeMatch(output, "stream")).toEqual({ kind: "needs-boundary" });
        mockPty(terminal).__emitData(output);
        demote(terminal);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([LAUNCH_ID]);
        expect(terminal.getInfo().agentSessionId).toBe(LAUNCH_ID);
      });

      it("keeps the assigned id when the hint scrolled out of the farewell window", async () => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        const later = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
        const output = `${claudeFarewell(ENDED_ID)}${later}\n$ `;
        expect(claudeMatch(output, "stream")).toEqual({ kind: "match", sessionId: ENDED_ID });
        mockPty(terminal).__emitData(output);
        demote(terminal);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([LAUNCH_ID]);
      });

      it("files a later run's own conversation without moving the pane's id", async () => {
        const terminal = launchedClaude();
        promoteClaude(terminal);
        mockPty(terminal).__emitData("bye\n$ ");
        demote(terminal);
        // A `claude` the user typed into the shell the launched one left.
        terminal.getInfo().agentIncarnation = 1;
        promoteClaude(terminal);
        mockPty(terminal).__emitData(`${claudeFarewell(ENDED_ID)}$ `);
        demote(terminal);

        await flushCapture();
        expect(captured.map((c) => c.record.sessionId)).toEqual([LAUNCH_ID, ENDED_ID]);
        expect(captured[1].run).toEqual({ launchGeneration: 7, agentIncarnation: 1 });
        expect(terminal.getInfo().agentSessionId).toBe(LAUNCH_ID);
      });
    });

    it("does not file the launch agent's id under a different agent", async () => {
      // Claude was launched and assigned an id; the user quit it and ran Codex
      // by hand. The assigned id belongs to the previous conversation.
      const terminal = track(
        createTerminal({ launchAgentId: "claude", agentSessionId: "assigned-at-launch" })
      );
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(SESSION_ID);
      expect(captured[0].record.agentId).toBe("codex");
    });
  });

  describe("false-positive resistance", () => {
    it("rejects a mention buried in a full-screen TUI repaint", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      // A ratatui frame positions each row with CUP instead of writing newlines.
      // stripAnsiCodes deletes those escapes with no replacement, so the whole
      // frame is ONE logical line and the line budget bounds nothing here — the
      // character budget is what rejects this.
      const rows = [
        "  Sure — you can pick that back up with:",
        `      codex resume ${SESSION_ID}`,
        "  Anything else?",
        ...Array.from(
          { length: 14 },
          (_, i) => `  and then it explained step ${i + 1} of the migration plan`
        ),
      ];
      const frame = rows.map((row, i) => `\x1b[${i + 1};1H\x1b[K${row}`).join("");
      mockPty(terminal).__emitData(frame);
      // Agent crashes without printing a hint; alt screen closes, prompt returns.
      mockPty(terminal).__emitData("\x1b[?1049l\r\n$ ");
      demote(terminal);

      await flushCapture();
      expect(captured).toHaveLength(0);
    });
  });

  describe("record construction", () => {
    it("omits launch flags and model for an agent Daintree did not launch", async () => {
      const terminal = track(createTerminal({ launchAgentId: "claude" }));
      // The user quit Claude and started Codex by hand in the same pane.
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured[0].record.agentId).toBe("codex");
      expect(captured[0].record.agentLaunchFlags).toBeUndefined();
      expect(captured[0].record.agentModelId).toBeUndefined();
    });

    // #15977: the record of a scheduled run's agent names the run, read off the
    // terminal record the spawn options built.
    it("names the scheduled run the terminal was launched for", async () => {
      const run = { scheduleId: "schedule-1", runId: "run-1" };
      const terminal = track(createTerminal({ scheduledRun: { ...run, extra: "dropped" } }));
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured[0].record.scheduledRun).toEqual(run);
    });

    // #18191: the ids a resume reads the run's account and preset back by.
    it("names the account and preset the run launched on, and neither for a later hand-started run", async () => {
      const terminal = track(createTerminal({ agentAccountId: "work", agentPresetId: "zai" }));
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);
      await flushCapture();
      expect(captured[0].record).toMatchObject({ agentAccountId: "work", agentPresetId: "zai" });

      terminal.getInfo().agentIncarnation = 1;
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(OTHER_SESSION_ID)}\n$ `);
      demote(terminal);
      await flushCapture();
      expect(captured[1].record.sessionId).toBe(OTHER_SESSION_ID);
      // It may have kept the preset's env without its arguments, or changed either.
      expect(captured[1].record).not.toHaveProperty("agentAccountId");
      expect(captured[1].record).not.toHaveProperty("agentPresetId");
    });

    it("omits the scheduled run for an agent Daintree did not launch", async () => {
      const terminal = track(
        createTerminal({
          launchAgentId: "claude",
          scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
        })
      );
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured[0].record.agentId).toBe("codex");
      expect(captured[0].record).not.toHaveProperty("scheduledRun");
    });

    it("omits the scheduled run for a later run of the same CLI the user started by hand", async () => {
      const run = { scheduleId: "schedule-1", runId: "run-1" };
      const terminal = track(createTerminal({ scheduledRun: run }));
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);
      await flushCapture();
      // Premise: the scheduled run's own session names it.
      expect(captured[0].record.scheduledRun).toEqual(run);

      // The detector sees the same CLI take over the surviving shell again.
      terminal.getInfo().agentIncarnation = 1;
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(OTHER_SESSION_ID)}\n$ `);
      demote(terminal);
      await flushCapture();
      expect(captured[1].record.sessionId).toBe(OTHER_SESSION_ID);
      expect(captured[1].record).not.toHaveProperty("scheduledRun");
    });

    it("keeps the user's locked title instead of the observed one", async () => {
      const terminal = track(createTerminal({ titleMode: "user" }));
      promoteCodex(terminal);
      const info = terminal.getInfo();
      info.title = "My pinned pane";
      info.lastObservedTitle = "Fixing the parser";
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured[0].record.title).toBe("My pinned pane");
    });

    it("prefers the observed task title when the title is not locked", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      const info = terminal.getInfo();
      info.lastObservedTitle = "Fixing the parser";
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      expect(captured[0].record.title).toBe("Fixing the parser");
    });
  });

  describe("an id Main attributed while the run was live (#15268)", () => {
    const LIVE_ID = "019a0000-0000-7000-8000-00000000live";

    it("is adopted only for the incarnation Main matched, and never over an id", () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);

      terminal.noteLiveAgentSessionId(LIVE_ID, 6);
      expect(terminal.getInfo().agentSessionId).toBeUndefined();

      terminal.noteLiveAgentSessionId(LIVE_ID, 7);
      expect(terminal.getInfo().agentSessionId).toBe(LIVE_ID);

      terminal.noteLiveAgentSessionId("another", 7);
      expect(terminal.getInfo().agentSessionId).toBe(LIVE_ID);
    });

    it("is refused once another agent session owns the pane", () => {
      const later = track(createTerminal());
      promoteCodex(later);
      later.getInfo().agentIncarnation = 1;
      later.noteLiveAgentSessionId(LIVE_ID, 7);
      expect(later.getInfo().agentSessionId).toBeUndefined();

      const other = track(createTerminal());
      detect(other, makeAgentResult({ agentType: "claude", processIconId: "claude" }));
      other.noteLiveAgentSessionId(LIVE_ID, 7);
      expect(other.getInfo().agentSessionId).toBeUndefined();
    });

    it("still journals when the run dies with no farewell", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      terminal.noteLiveAgentSessionId(LIVE_ID, 7);
      mockPty(terminal).__emitData("thinking\n");
      mockPty(terminal).__emitExit(1);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(LIVE_ID);
      expect(captured[0].launchGeneration).toBe(7);
    });

    it("still journals when Daintree's own teardown finds no farewell", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      terminal.noteLiveAgentSessionId(LIVE_ID, 7);
      // Adopted, not captured: the teardown never saw this id printed.
      expect(terminal.getInfo().sessionIdCapturedAtTeardown).toBeUndefined();
      terminal.kill("graceful-shutdown");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured.map((c) => c.record.sessionId)).toEqual([LIVE_ID]);
    });

    it("gives way to a farewell naming the conversation the run ended in", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      terminal.noteLiveAgentSessionId(LIVE_ID, 7);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n`);
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured.map((c) => c.record.sessionId)).toEqual([SESSION_ID]);
    });
  });

  describe("a launched run that ends without a farewell (#13226)", () => {
    const LAUNCH_ID = "01a124b5-0000-7000-8000-000000000001";

    /** Codex's real success line, so a registry pattern change fails these tests. */
    function updateSuccessOutput(): string {
      const pattern = getAgentConfig("codex")?.capabilities?.selfUpdateSuccessPattern;
      const line = "Update ran successfully! Please restart Codex.";
      if (!pattern || !new RegExp(pattern).test(line)) {
        throw new Error("codex must declare a selfUpdateSuccessPattern matching its output");
      }
      const npm = Array.from({ length: 20 }, (_, i) => `npm http fetch GET 200 package-${i}`);
      return [
        ...npm,
        "changed 1 package in 4s",
        `\x1b[32m${line}\x1b[0m`,
        "user@host project % ",
      ].join("\n");
    }

    function captureExited(): {
      exited: DaintreeEventMap["agent:exited"][];
      off: () => void;
    } {
      const exited: DaintreeEventMap["agent:exited"][] = [];
      const off = events.on("agent:exited", (payload) => exited.push(payload));
      return { exited, off };
    }

    it("reports a successful self-update and journals the launch id, titleless", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        terminal.getInfo().lastObservedTitle = "Some other conversation";
        mockPty(terminal).__emitData(updateSuccessOutput());
        demote(terminal);

        await flushCapture();
        expect(exited[0].agentEnd).toEqual({
          launchedRun: true,
          resumeHintSeen: false,
          selfUpdateSucceeded: true,
          resumeRefused: false,
        });
        expect(captured).toHaveLength(1);
        expect(captured[0].record.sessionId).toBe(LAUNCH_ID);
        // The pane's title may name a conversation `/resume` switched to.
        expect(captured[0].record.title).toBeNull();
        expect(captured[0].launchGeneration).toBeNull();
      } finally {
        off();
      }
    });

    it("keeps a scraped farewell authoritative over the launch id", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        terminal.getInfo().lastObservedTitle = "Switched conversation";
        mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
        demote(terminal);

        await flushCapture();
        expect(captured).toHaveLength(1);
        expect(captured[0].record.sessionId).toBe(SESSION_ID);
        expect(captured[0].record.title).toBe("Switched conversation");
        expect(exited[0].agentEnd).toMatchObject({
          resumeHintSeen: true,
          selfUpdateSucceeded: false,
          resumeRefused: false,
        });
      } finally {
        off();
      }
    });

    it("does not report an update that failed", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        mockPty(terminal).__emitData("Update failed with exit code 1\n$ ");
        demote(terminal);

        await flushCapture();
        expect(exited[0].agentEnd).toEqual({
          launchedRun: true,
          resumeHintSeen: false,
          selfUpdateSucceeded: false,
          resumeRefused: false,
        });
        // Still reachable from history.
        expect(captured[0].record.sessionId).toBe(LAUNCH_ID);
      } finally {
        off();
      }
    });

    it("treats a later agent run in the same shell as not the launched one", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        mockPty(terminal).__emitData("goodbye\n$ ");
        demote(terminal);
        // What the real AgentStateService does when a new agent takes over a
        // shell its last one left: the incarnation advances.
        terminal.getInfo().agentIncarnation = 1;
        promoteCodex(terminal);
        mockPty(terminal).__emitData(updateSuccessOutput());
        demote(terminal);

        await flushCapture();
        expect(exited[1].agentEnd).toEqual({
          launchedRun: false,
          resumeHintSeen: false,
          selfUpdateSucceeded: false,
          resumeRefused: false,
        });
        // Only the launched run journaled the launch id.
        expect(captured).toHaveLength(1);
      } finally {
        off();
      }
    });

    it("journals the launch id when a graceful close of a restored pane captured nothing", async () => {
      // A restored `codex resume <id>` holds its id from launch; a quit the
      // agent swallowed leaves nothing scraped, and the close must not lose it.
      const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
      promoteCodex(terminal);
      mockPty(terminal).__emitData("thinking…\n");
      terminal.kill("graceful-shutdown");
      mockPty(terminal).__emitExit(0);

      await flushCapture();
      expect(captured).toHaveLength(1);
      expect(captured[0].record.sessionId).toBe(LAUNCH_ID);
      expect(captured[0].record.title).toBeNull();
      expect(captured[0].boundary).toBe("exit");
    });

    it("stays silent for an anonymous launch with no id to fall back on", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal());
        promoteCodex(terminal);
        mockPty(terminal).__emitData(updateSuccessOutput());
        demote(terminal);

        await flushCapture();
        expect(captured).toHaveLength(0);
        expect(exited[0].agentEnd).toMatchObject({ launchedRun: true, selfUpdateSucceeded: true });
      } finally {
        off();
      }
    });
  });

  describe("a resume the CLI refused (#16045)", () => {
    const LAUNCH_ID = "7f3c9a12-4b6e-4d1a-9c2f-0e8b5a6d1f34";

    /** The refusal as each CLI prints it interactively, checked against the registry. */
    function refusal(agentId: "codex" | "claude", line: string): string {
      const resume = getAgentConfig(agentId)?.resume;
      if (resume?.kind !== "session-id" || !resume.refusalPattern) {
        throw new Error(`${agentId} must declare a refusalPattern`);
      }
      if (!new RegExp(resume.refusalPattern).test(line)) {
        throw new Error(`fixture no longer matches ${agentId}'s declared refusalPattern`);
      }
      return line;
    }

    function captureExited(): {
      exited: DaintreeEventMap["agent:exited"][];
      off: () => void;
    } {
      const exited: DaintreeEventMap["agent:exited"][] = [];
      const off = events.on("agent:exited", (payload) => exited.push(payload));
      return { exited, off };
    }

    it("reports Codex's interactive refusal as the run's last words", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        mockPty(terminal).__emitData(
          [
            `$ codex resume ${LAUNCH_ID} -C .`,
            "\x1b[?1049h  >_ OpenAI Codex (v0.166.0)  Resuming session…\x1b[?1049l",
            refusal(
              "codex",
              `ERROR: No saved session found with ID ${LAUNCH_ID}. Run \`codex resume\` without an ID to choose from existing sessions.`
            ),
            "user@host project % ",
          ].join("\r\n")
        );
        demote(terminal);

        await flushCapture();
        expect(exited[0].agentEnd).toMatchObject({ launchedRun: true, resumeRefused: true });
      } finally {
        off();
      }
    });

    it("reports Claude's refusal on a PTY exit too", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(
          createTerminal({ launchAgentId: "claude", agentSessionId: LAUNCH_ID })
        );
        detect(terminal, makeAgentResult({ agentType: "claude", processIconId: "claude" }));
        mockPty(terminal).__emitData(
          `${refusal("claude", `No conversation found with session ID: ${LAUNCH_ID}`)}\r\r\n`
        );
        mockPty(terminal).__emitExit(1);

        await flushCapture();
        expect(exited[0].agentEnd).toMatchObject({ launchedRun: true, resumeRefused: true });
      } finally {
        off();
      }
    });

    it.each([
      // Short lines: only the line bound keeps the refusal out of the window.
      ["more lines than the window", Array.from({ length: 12 }, (_, i) => `ok ${i}`).join("\n")],
      // One long line: only the character bound does.
      ["more characters than the window", "x".repeat(500)],
    ])("leaves a refusal followed by %s unreported", async (_label, after) => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        mockPty(terminal).__emitData(
          [`ERROR: No saved session found with ID ${LAUNCH_ID}.`, after, "$ "].join("\n")
        );
        demote(terminal);

        await flushCapture();
        expect(exited[0].agentEnd).toMatchObject({ resumeRefused: false });
      } finally {
        off();
      }
    });

    it("leaves a later run in the same shell unreported", async () => {
      const { exited, off } = captureExited();
      try {
        const terminal = track(createTerminal({ agentSessionId: LAUNCH_ID }));
        promoteCodex(terminal);
        mockPty(terminal).__emitData("goodbye\n$ ");
        demote(terminal);
        terminal.getInfo().agentIncarnation = 1;
        promoteCodex(terminal);
        mockPty(terminal).__emitData(`ERROR: No saved session found with ID ${LAUNCH_ID}.\n$ `);
        demote(terminal);

        await flushCapture();
        expect(exited[1].agentEnd).toMatchObject({ launchedRun: false, resumeRefused: false });
      } finally {
        off();
      }
    });
  });

  describe("a run's own argv (#15994)", () => {
    const HAND_ID = "0199aaaa-1111-7222-8333-444455556666";
    let observed: DaintreeEventMap["agent-session:observed"][];
    let offObserved: () => void;

    beforeEach(() => {
      observed = [];
      offObserved = events.on("agent-session:observed", (payload) => {
        observed.push(payload);
      });
    });

    afterEach(() => {
      offObserved();
    });

    function seeProcess(terminal: TerminalProcess, command: string): void {
      terminal.handleAgentProcessObservation({ agentType: "codex", command }, spawnedAt(terminal));
    }

    /** Quit to the shell and start Codex again by hand: the next run in this generation. */
    function handStartCodex(terminal: TerminalProcess, incarnation: number): void {
      demote(terminal);
      // What the real AgentStateService does when the shell hosts a new run.
      terminal.getInfo().agentIncarnation = incarnation;
      promoteCodex(terminal);
    }

    it("ships the id a hand-typed resume names, tagged with its run", () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      handStartCodex(terminal, 1);

      seeProcess(terminal, `node /opt/homebrew/bin/codex resume ${HAND_ID}`);

      expect(observed).toEqual([
        {
          terminalId: "t-passive",
          agentId: "codex",
          projectId: "proj-1",
          sessionId: HAND_ID,
          run: { launchGeneration: 7, agentIncarnation: 1 },
        },
      ]);
    });

    it("reads each run once, and every new run afresh", () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      seeProcess(terminal, "codex");
      seeProcess(terminal, `codex resume ${HAND_ID}`);
      expect(observed).toHaveLength(0);

      handStartCodex(terminal, 1);
      seeProcess(terminal, `codex resume ${HAND_ID}`);
      seeProcess(terminal, `codex resume ${HAND_ID}`);
      expect(observed.map((o) => o.run.agentIncarnation)).toEqual([1]);

      handStartCodex(terminal, 2);
      seeProcess(terminal, `codex resume ${SESSION_ID}`);
      expect(observed.map((o) => [o.sessionId, o.run.agentIncarnation])).toEqual([
        [HAND_ID, 1],
        [SESSION_ID, 2],
      ]);
    });

    it("waits until the pane has promoted the agent the process belongs to", () => {
      const terminal = track(createTerminal());
      seeProcess(terminal, `codex resume ${HAND_ID}`);
      expect(observed).toHaveLength(0);

      promoteCodex(terminal);
      seeProcess(terminal, `codex resume ${HAND_ID}`);
      expect(observed).toHaveLength(1);
    });

    it("ships nothing for an agent the pane wasn't launched as", () => {
      const plain = track(createTerminal({ launchAgentId: undefined }));
      promoteCodex(plain);
      seeProcess(plain, `codex resume ${HAND_ID}`);

      const claudePane = track(createTerminal({ launchAgentId: "claude" }));
      promoteCodex(claudePane);
      seeProcess(claudePane, `codex resume ${HAND_ID}`);

      expect(observed).toHaveLength(0);
    });

    it("ships nothing for the assistant's overlay terminal", () => {
      const terminal = track(createTerminal({ isAssistantTerminal: true }));
      promoteCodex(terminal);
      seeProcess(terminal, `codex resume ${HAND_ID}`);

      expect(observed).toHaveLength(0);
    });

    it("ignores a process from a previous PTY incarnation", () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      terminal.handleAgentProcessObservation(
        { agentType: "codex", command: `codex resume ${HAND_ID}` },
        spawnedAt(terminal) - 1
      );

      expect(observed).toHaveLength(0);
    });

    it("never logs the command line or the id", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      seeProcess(terminal, `codex -c secret_token=abc resume ${HAND_ID}`);

      const { logBuffer } = await import("../../LogBuffer.js");
      const serialized = JSON.stringify(logBuffer.getAll());
      expect(serialized).toContain("Agent run argv read");
      expect(serialized).not.toContain(HAND_ID);
      expect(serialized).not.toContain("secret_token");
    });

    it("tags a demotion's farewell with the run that ended, read before the branch stamp", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      handStartCodex(terminal, 1);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n\nuser@host project % `);
      demote(terminal);
      // A new run starting while the farewell waits on its branch lookup.
      terminal.getInfo().agentIncarnation = 2;

      await flushCapture();
      expect(captured.map((c) => c.run)).toEqual([{ launchGeneration: 7, agentIncarnation: 1 }]);
    });
  });

  describe("logging", () => {
    it("never writes the captured session id into the log context", async () => {
      const terminal = track(createTerminal());
      promoteCodex(terminal);
      mockPty(terminal).__emitData(`${codexHint(SESSION_ID)}\n$ `);
      demote(terminal);

      await flushCapture();
      const { logBuffer } = await import("../../LogBuffer.js");
      const serialized = JSON.stringify(logBuffer.getAll());
      // Positive control: without it this assertion cannot tell "the id was
      // never logged" from "nothing was logged at all".
      expect(serialized).toContain("Passive agent session capture outcome");
      expect(serialized).not.toContain(SESSION_ID);
    });
  });
});
