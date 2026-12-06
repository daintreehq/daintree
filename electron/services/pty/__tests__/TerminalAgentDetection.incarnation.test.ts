import { afterEach, describe, expect, it } from "vitest";
import {
  handleAgentDetection,
  type TerminalAgentDetectionHost,
} from "../TerminalAgentDetection.js";
import { AgentStateService } from "../AgentStateService.js";
import { events } from "../../events.js";
import type { DetectionResult } from "../../ProcessDetector.js";
import type { TerminalInfo } from "../types.js";
import { offerAgentRunArgvSession } from "../agentRunArgv.js";

/**
 * The relaunch the pty cannot see (#12535), driven through the real state
 * machine rather than a stubbed one — the count only moves on a transition the
 * service actually accepts, so a no-op stub would prove nothing.
 */

const SPAWNED_AT = 1_000;

function terminalInfo(): TerminalInfo {
  return {
    id: "term-1",
    cwd: "/repo",
    shell: "/bin/zsh",
    spawnedAt: SPAWNED_AT,
    analysisEnabled: true,
    lastInputTime: 0,
    lastOutputTime: 0,
    lastCheckTime: 0,
    agentIncarnation: 0,
    restartCount: 0,
    launchAgentId: "claude",
    agentState: "idle",
    ptyProcess: {} as never,
    semanticBuffer: [],
  } as unknown as TerminalInfo;
}

function host(terminal: TerminalInfo, titleRuns: string[] = []): TerminalAgentDetectionHost {
  return {
    id: terminal.id,
    terminalInfo: terminal,
    agentStateService: new AgentStateService(),
    headlineGenerator: {
      generate: () => ({ headline: "", status: "idle", type: "shell" }),
    } as unknown as TerminalAgentDetectionHost["headlineGenerator"],
    semanticBufferManager: {
      getLastCommand: () => undefined,
    } as unknown as TerminalAgentDetectionHost["semanticBufferManager"],
    forensicsBuffer: {
      getRecentOutput: () => "",
    } as unknown as TerminalAgentDetectionHost["forensicsBuffer"],
    hasActivityMonitor: true,
    lastDetectedProcessIconId: undefined,
    reconfigureActivityMonitor: () => {},
    startActivityMonitor: () => {},
    stopActivityMonitor: () => {},
    growScrollback: () => {},
    observedTitleRunChanged: () => titleRuns.push(`changed:${terminal.detectedAgentId}`),
    observedTitleRunEnded: () => titleRuns.push(`ended:${terminal.detectedAgentId}`),
  };
}

const claudeRunning: DetectionResult = {
  detectionState: "agent",
  detected: true,
  agentType: "claude",
  processIconId: "claude",
  processName: "claude",
};

/** The shell the agent left behind, reported by its own prompt returning. */
const backAtShell: DetectionResult = {
  detectionState: "no_agent",
  detected: false,
  evidenceSource: "shell_command",
};

describe("agent incarnation across a same-pty relaunch", () => {
  afterEach(() => {
    events.removeAllListeners();
  });

  it("counts the second claude but leaves the pty generation alone", () => {
    const terminal = terminalInfo();
    const h = host(terminal);

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.detectedAgentId).toBe("claude");
    expect(terminal.agentIncarnation).toBe(0);

    // The user quits. The pty survives as the shell it was launched from.
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    expect(terminal.detectedAgentId).toBeUndefined();
    expect(terminal.agentState).toBe("exited");
    expect(terminal.agentIncarnation).toBe(0);

    // They run `claude` again in that shell. Nothing else about the terminal
    // moves — same id, same pty, same spawn stamp, same agent.
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.detectedAgentId).toBe("claude");
    expect(terminal.spawnedAt).toBe(SPAWNED_AT);
    expect(terminal.agentIncarnation).toBe(1);
  });

  it("counts each relaunch once, and repeat detections not at all", () => {
    const terminal = terminalInfo();
    const h = host(terminal);

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.agentIncarnation).toBe(0);

    for (let i = 1; i <= 3; i++) {
      handleAgentDetection(h, backAtShell, SPAWNED_AT);
      handleAgentDetection(h, claudeRunning, SPAWNED_AT);
      handleAgentDetection(h, claudeRunning, SPAWNED_AT);
      expect(terminal.agentIncarnation).toBe(i);
    }
  });

  it("carries the new count on the detection event", () => {
    const terminal = terminalInfo();
    const h = host(terminal);
    const counts: Array<number | undefined> = [];
    events.on("agent:detected", (payload) => counts.push(payload.agentIncarnation));

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);

    expect(counts).toEqual([0, 1]);
  });

  it("does not count a detection rejected as stale", () => {
    const terminal = terminalInfo();
    const h = host(terminal);

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    // A detector left over from a previous pty under this id.
    handleAgentDetection(h, claudeRunning, SPAWNED_AT - 1);

    expect(terminal.agentIncarnation).toBe(0);
    expect(terminal.detectedAgentId).toBeUndefined();
  });

  it("does not count an unknown or ambiguous read", () => {
    const terminal = terminalInfo();
    const h = host(terminal);

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, { detectionState: "unknown", detected: false }, SPAWNED_AT);
    handleAgentDetection(h, { detectionState: "ambiguous", detected: false }, SPAWNED_AT);

    expect(terminal.agentIncarnation).toBe(0);
  });

  it("files a hand-typed resume under the run it started, not the one that quit (#15994)", () => {
    const HAND_ID = "0199f8c1-2b4d-7e3a-9f10-5c6d7e8f9a0b";
    const terminal = {
      ...terminalInfo(),
      launchAgentId: "codex",
      launchGeneration: 4,
      projectId: "proj-1",
    } as TerminalInfo;
    const h = host(terminal);
    const codexRunning: DetectionResult = {
      ...claudeRunning,
      agentType: "codex",
      processIconId: "codex",
      processName: "codex",
    };
    const observed: unknown[] = [];
    events.on("agent-session:observed", (payload) => observed.push(payload.run));

    // The launched Codex quits to the shell…
    handleAgentDetection(h, codexRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    // …and the user types `codex resume <id>` into it.
    handleAgentDetection(h, codexRunning, SPAWNED_AT);
    offerAgentRunArgvSession(terminal.id, terminal, {
      agentType: "codex",
      command: `codex resume ${HAND_ID}`,
    });

    expect(observed).toEqual([{ launchGeneration: 4, agentIncarnation: 1 }]);
  });

  it.each([
    ["not yet seen", true],
    ["already seen", undefined],
  ] as const)(
    "leaves a launched agent's first prompt as it was when detection confirms it: %s (#18014)",
    (_label, promptUnseen) => {
      const terminal: TerminalInfo = { ...terminalInfo(), promptUnseen };
      handleAgentDetection(host(terminal), claudeRunning, SPAWNED_AT);
      expect(terminal.promptUnseen).toBe(promptUnseen);
    }
  );

  it("awaits the first prompt of each new run in the same pty (#18014)", () => {
    const terminal = terminalInfo();
    const h = host(terminal);
    const codexRunning: DetectionResult = {
      ...claudeRunning,
      agentType: "codex",
      processIconId: "codex",
      processName: "codex",
    };
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.promptUnseen).toBeUndefined();

    // Another agent takes the pane: what was seen at the old prompt was the old agent's.
    handleAgentDetection(h, codexRunning, SPAWNED_AT);
    expect(terminal.promptUnseen).toBe(true);

    // Quit and relaunched in the same shell: a new run.
    delete terminal.promptUnseen;
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.promptUnseen).toBe(true);
  });

  it.each([
    ["no state yet", undefined],
    // A title report can mark the shell working before detection catches up.
    ["a state a title report set first", "working"],
  ] as const)(
    "awaits the first prompt of an agent started by hand in a plain shell, with %s (#18014)",
    (_label, agentState) => {
      const terminal = {
        ...terminalInfo(),
        launchAgentId: undefined,
        agentState,
        analysisEnabled: false,
      } as unknown as TerminalInfo;
      const h = { ...host(terminal), hasActivityMonitor: false };

      handleAgentDetection(h, claudeRunning, SPAWNED_AT);

      expect(terminal.agentState).toBe(agentState ?? "idle");
      expect(terminal.promptUnseen).toBe(true);
    }
  );

  it("tells the title observer each time a run starts or ends, and not on a repeat (#18369)", () => {
    const terminal = terminalInfo();
    const titleRuns: string[] = [];
    const h = host(terminal, titleRuns);

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);

    expect(titleRuns).toEqual(["changed:claude", "ended:undefined", "changed:claude"]);
  });

  it("remembers that a pane ran an agent whose views drop display modes, after it quits (#18369)", () => {
    const terminal = terminalInfo();
    const h = host(terminal);
    const codexRunning: DetectionResult = {
      ...claudeRunning,
      agentType: "codex",
      processIconId: "codex",
      processName: "codex",
    };

    handleAgentDetection(h, claudeRunning, SPAWNED_AT);
    expect(terminal.everBlockedDisplayModes).toBeUndefined();

    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, codexRunning, SPAWNED_AT);
    handleAgentDetection(h, backAtShell, SPAWNED_AT);
    handleAgentDetection(h, claudeRunning, SPAWNED_AT);

    expect(terminal.detectedAgentId).toBe("claude");
    expect(terminal.everBlockedDisplayModes).toBe(true);
  });
});
