import { describe, expect, it } from "vitest";
import type { PtyPanelData } from "@shared/types/panel";
import { reduceAgentDetected, reduceAgentExited } from "../identityReducer";

function makeTerminal(overrides: Partial<PtyPanelData> = {}): PtyPanelData {
  return {
    id: "term-1",
    kind: "terminal",
    title: "Terminal",
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    location: "grid",
    ...overrides,
  };
}

describe("reduceAgentDetected", () => {
  it.each([
    ["pending resume offer (#13226)", { agentId: "codex", sessionId: "s1" }],
    ["start-new in progress (#18552)", { agentId: "codex", refused: true, starting: true }],
  ] as const)("answers a %s when a new agent run starts", (_label, agentResumeOffer) => {
    const terminal = makeTerminal({
      launchAgentId: "codex",
      agentState: "exited",
      agentResumeOffer,
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "codex",
      nextDetectedProcessId: "codex",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: 1,
      timestamp: 1000,
    });
    expect(result?.patch).toHaveProperty("agentResumeOffer", undefined);
  });

  it("keeps a resume offer through a plain process detection", () => {
    const terminal = makeTerminal({ agentResumeOffer: { agentId: "codex" } });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: undefined,
      nextDetectedProcessId: "npm",
      nextEverDetectedAgent: undefined,
      nextAgentIncarnation: undefined,
      timestamp: 1000,
    });
    expect(result?.patch ?? {}).not.toHaveProperty("agentResumeOffer");
  });

  it.each([
    ["preset switch's (#16045)", { kind: "preset" as const, presetId: "company" }],
    ["account switch's (#16135)", { kind: "account" as const, accountId: null }],
  ])("answers a refused %s offer once a new agent starts", (_label, target) => {
    const attempt = {
      agentId: "codex",
      sessionId: "s1",
      target,
      prior: { cwd: "/repo" },
    };
    const detected = {
      nextDetectedAgentId: "codex",
      nextDetectedProcessId: "codex",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: 1,
      timestamp: 1000,
    } as const;

    const refused = reduceAgentDetected(
      makeTerminal({ presetSwitchResume: { ...attempt, refused: true } }),
      detected
    );
    expect(refused?.patch).toHaveProperty("presetSwitchResume", undefined);

    // Still waiting on its run, which is the agent detected first.
    const pending = reduceAgentDetected(makeTerminal({ presetSwitchResume: attempt }), detected);
    expect(pending?.patch ?? {}).not.toHaveProperty("presetSwitchResume");
  });

  it("returns null when nothing changes", () => {
    const terminal = makeTerminal({
      detectedProcessId: "npm",
      runtimeIdentity: { kind: "process", id: "npm", iconId: "npm", processId: "npm" },
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: undefined,
      nextDetectedProcessId: "npm",
      nextEverDetectedAgent: undefined,
      nextAgentIncarnation: undefined,
      timestamp: 1000,
    });
    expect(result).toBeNull();
  });

  it("applies detectedProcessId for non-agent process detections", () => {
    const terminal = makeTerminal();
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: undefined,
      nextDetectedProcessId: "npm",
      nextEverDetectedAgent: undefined,
      nextAgentIncarnation: undefined,
      timestamp: 1000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.detectedProcessId).toBe("npm");
    expect(result!.patch.runtimeIdentity).toMatchObject({ kind: "process", processId: "npm" });
    expect(result!.shouldPromoteAgentId).toBeNull();
  });

  it("applies detectedAgentId and seeds agentState=idle on first agent detection", () => {
    const terminal = makeTerminal();
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.detectedAgentId).toBe("claude");
    expect(result!.patch.everDetectedAgent).toBe(true);
    expect(result!.patch.agentState).toBe("idle");
    expect(result!.patch.lastStateChange).toBe(5000);
    expect(result!.patch.runtimeIdentity).toMatchObject({ kind: "agent", agentId: "claude" });
    expect(result!.shouldPromoteAgentId).toBe("claude");
  });

  it("sets everDetectedAgent stickily when only that flag is missing", () => {
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      agentState: "idle",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.everDetectedAgent).toBe(true);
    expect(result!.patch.detectedAgentId).toBeUndefined();
    expect(result!.shouldPromoteAgentId).toBeNull();
  });

  it("promotes from process runtime identity to agent runtime identity", () => {
    const terminal = makeTerminal({
      detectedProcessId: "npm",
      runtimeIdentity: { kind: "process", id: "npm", iconId: "npm", processId: "npm" },
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.detectedAgentId).toBe("claude");
    expect(result!.patch.detectedProcessId).toBe("claude");
    expect(result!.patch.runtimeIdentity).toMatchObject({ kind: "agent", agentId: "claude" });
    expect(result!.shouldPromoteAgentId).toBe("claude");
  });

  it("does not seed agentState when terminal already has a non-exited state", () => {
    const terminal = makeTerminal({ agentState: "working" });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.agentState).toBeUndefined();
    expect(result!.patch.lastStateChange).toBeUndefined();
  });

  it("re-seeds agentState=idle when previous agent has exited", () => {
    const terminal = makeTerminal({ agentState: "exited" });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.agentState).toBe("idle");
    expect(result!.patch.lastStateChange).toBe(5000);
  });

  it("updates title to agent name when titleMode=default and agent changes", () => {
    const terminal = makeTerminal({ title: "Terminal" });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.title).toBeDefined();
    expect(result!.patch.title).not.toBe("Terminal");
  });

  it("does not update title when titleMode=custom", () => {
    const terminal = makeTerminal({ titleMode: "custom", title: "My Terminal" });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.title).toBeUndefined();
  });

  it("clears the stale observed task title when a new agent process is detected", () => {
    const terminal = makeTerminal({
      detectedProcessId: "claude",
      lastObservedTitle: "✳ old claude task",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "codex",
      nextDetectedProcessId: "codex",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect("lastObservedTitle" in result!.patch).toBe(true);
    expect(result!.patch.lastObservedTitle).toBeUndefined();
  });

  it("clears the stale observed task title on relaunch after exit (undefined → new process)", () => {
    const terminal = makeTerminal({
      detectedProcessId: undefined,
      agentState: "exited",
      lastObservedTitle: "✳ previous session task",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).not.toBeNull();
    expect("lastObservedTitle" in result!.patch).toBe(true);
    expect(result!.patch.lastObservedTitle).toBeUndefined();
  });

  it("does not clear the observed task title when the process is unchanged", () => {
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      everDetectedAgent: true,
      agentState: "working",
      lastObservedTitle: "✳ live task",
      title: "Terminal",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    // Title recompute may patch, but the observed task must survive.
    if (result) {
      expect("lastObservedTitle" in result.patch).toBe(false);
    }
  });

  it("returns null when every dimension already matches", () => {
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      everDetectedAgent: true,
      agentState: "idle",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 5000,
    });
    expect(result).toBeNull();
  });

  it("adopts the host's session count when the panel has none", () => {
    const terminal = makeTerminal({ detectedAgentId: "claude", detectedProcessId: "claude" });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: 0,
      timestamp: 1000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.agentIncarnation).toBe(0);
  });

  it("applies a relaunch that changes nothing else about the identity", () => {
    // #12535: the same agent running again in the same pty. Every other field
    // the reducer looks at is unchanged, so the count alone has to defeat the
    // no-op check or the panel never learns the session was replaced.
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      everDetectedAgent: true,
      agentState: "waiting",
      agentIncarnation: 0,
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      title: "Claude",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: 1,
      timestamp: 2000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.agentIncarnation).toBe(1);
  });

  it("follows the host down when a replayed pty starts counting again", () => {
    // A pty-host crash replays the pty under the same terminal id against a
    // fresh record that starts over at zero. A panel that refused to follow the
    // count down would go on naming a session that no longer exists, and the
    // replacement would climb back to that number — a request bound to it would
    // then match the session that replaced the one it was for (#12535).
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      everDetectedAgent: true,
      agentState: "waiting",
      agentIncarnation: 2,
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      title: "Claude",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: 1,
      timestamp: 3000,
    });
    expect(result).not.toBeNull();
    expect(result!.patch.agentIncarnation).toBe(1);
  });

  it("leaves the count alone when the producer did not report one", () => {
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      detectedProcessId: "claude",
      everDetectedAgent: true,
      agentState: "waiting",
      agentIncarnation: 3,
      runtimeIdentity: {
        kind: "agent",
        id: "claude",
        iconId: "claude",
        agentId: "claude",
        processId: "claude",
      },
      title: "Claude",
    });
    const result = reduceAgentDetected(terminal, {
      nextDetectedAgentId: "claude",
      nextDetectedProcessId: "claude",
      nextEverDetectedAgent: true,
      nextAgentIncarnation: undefined,
      timestamp: 4000,
    });
    expect(result).toBeNull();
  });
});

describe("reduceAgentExited", () => {
  it("returns null when terminal already has nothing to clear", () => {
    const terminal = makeTerminal();
    const result = reduceAgentExited(terminal, {
      hasAgentType: false,
      exitKind: undefined,
      timestamp: 5000,
    });
    expect(result).toBeNull();
  });

  it("clears all live-detection fields and marks agentState=exited", () => {
    const terminal = makeTerminal({
      detectedProcessId: "claude",
      detectedAgentId: "claude",
      runtimeIdentity: { kind: "agent", id: "claude", iconId: "claude", agentId: "claude" },
      agentState: "working",
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: true,
      exitKind: "subcommand",
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.detectedProcessId).toBeUndefined();
    expect(result!.detectedAgentId).toBeUndefined();
    expect(result!.runtimeIdentity).toBeUndefined();
    expect(result!.agentState).toBe("exited");
    expect(result!.lastStateChange).toBe(9000);
  });

  it("treats exitKind=terminal as a strong exit signal", () => {
    const terminal = makeTerminal({
      detectedProcessId: "claude",
      detectedAgentId: "claude",
      runtimeIdentity: { kind: "agent", id: "claude", iconId: "claude", agentId: "claude" },
      agentState: "idle",
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: false,
      exitKind: "terminal",
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.agentState).toBe("exited");
  });

  it("does not re-mark agentState when already exited", () => {
    const terminal = makeTerminal({
      detectedProcessId: "claude",
      agentState: "exited",
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: true,
      exitKind: "subcommand",
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.agentState).toBeUndefined();
    expect(result!.lastStateChange).toBeUndefined();
    expect(result!.detectedProcessId).toBeUndefined();
  });

  it("clears process runtimeIdentity on plain process exit", () => {
    const terminal = makeTerminal({
      detectedProcessId: "npm",
      runtimeIdentity: { kind: "process", id: "npm", iconId: "npm", processId: "npm" },
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: false,
      exitKind: undefined,
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.detectedProcessId).toBeUndefined();
    expect(result!.runtimeIdentity).toBeUndefined();
    expect(result!.agentState).toBeUndefined();
    expect(result!.lastStateChange).toBeUndefined();
  });

  it("updates title on demotion when titleMode=default", () => {
    const terminal = makeTerminal({
      detectedAgentId: "claude",
      runtimeIdentity: { kind: "agent", id: "claude", iconId: "claude", agentId: "claude" },
      agentState: "working",
      title: "Claude",
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: true,
      exitKind: "subcommand",
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.title).toBeDefined();
    expect(result!.title).not.toBe("Claude");
  });

  it("does not update title when titleMode=custom", () => {
    const terminal = makeTerminal({
      titleMode: "custom",
      detectedAgentId: "claude",
      runtimeIdentity: { kind: "agent", id: "claude", iconId: "claude", agentId: "claude" },
      agentState: "working",
      title: "My Claude",
    });
    const result = reduceAgentExited(terminal, {
      hasAgentType: true,
      exitKind: "subcommand",
      timestamp: 9000,
    });
    expect(result).not.toBeNull();
    expect(result!.title).toBeUndefined();
  });
});
