import { beforeAll, describe, it, expect, beforeEach, afterAll, afterEach, vi } from "vitest";
import { isPtyPanel, type PtyPanelData } from "@shared/types/panel";
import { getAgentDisplayTitle } from "@shared/config/agentRegistry";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";

const mockSpawn = vi.fn().mockResolvedValue({ id: "test-1" });
const mockKill = vi.fn().mockResolvedValue(undefined);
const mockGracefulKill = vi.fn().mockResolvedValue(null);
const mockGetInfo = vi.fn().mockRejectedValue(new Error("no terminal"));
const getMergedPresetMock = vi.hoisted(() => vi.fn().mockReturnValue(undefined));
const buildAgentLaunchFlagsMock = vi.hoisted(() => vi.fn().mockReturnValue([]));
const reconcileBypassFlagsMock = vi.hoisted(() => vi.fn((flags: readonly string[]) => [...flags]));
const reconcileBypassHistoryMock = vi.hoisted(() => vi.fn());

vi.mock("@/clients", () => ({
  terminalClient: {
    spawn: mockSpawn,
    write: vi.fn(),
    resize: vi.fn(),
    kill: mockKill,
    trash: vi.fn().mockResolvedValue(undefined),
    restore: vi.fn().mockResolvedValue(undefined),
    onData: vi.fn(),
    onExit: vi.fn(),
    onAgentStateChanged: vi.fn(),
    updateTitle: vi.fn(),
    gracefulKill: mockGracefulKill,
    getInfo: mockGetInfo,
    submit: vi.fn().mockResolvedValue(undefined),
    acknowledgeData: vi.fn(),
    acknowledgePortData: vi.fn(),
    discardPortAcks: vi.fn(),
    setActivityTier: vi.fn(),
    wake: vi.fn(),
  },
  appClient: {
    setState: vi.fn().mockResolvedValue(undefined),
  },
  projectClient: {
    getTerminals: vi.fn().mockResolvedValue([]),
    setTerminals: vi.fn().mockResolvedValue(undefined),
    setTabGroups: vi.fn().mockResolvedValue(undefined),
    getSettings: vi.fn().mockResolvedValue(null),
  },
  globalEnvClient: {
    get: vi.fn().mockResolvedValue({}),
    set: vi.fn().mockResolvedValue(undefined),
    invalidate: vi.fn(),
  },
  agentSettingsClient: {
    get: vi.fn().mockResolvedValue({}),
  },
  systemClient: {
    getTmpDir: vi.fn().mockResolvedValue("/tmp"),
  },
}));

const getResolvedModelListMock = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("@/clients/agentCapabilitiesClient", () => ({
  agentCapabilitiesClient: { getResolvedModelList: getResolvedModelListMock },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    cleanup: vi.fn(),
    applyRendererPolicy: vi.fn(),
    onPanelBackgrounded: vi.fn(),
    destroy: vi.fn(),
    suppressNextExit: vi.fn(),
    get: vi.fn().mockReturnValue({ terminal: { cols: 80, rows: 24 } }),
    waitForInstance: vi.fn().mockResolvedValue(undefined),
    fit: vi.fn(),
    invalidatePtyGrid: vi.fn(),
    captureBufferText: vi.fn().mockReturnValue(""),
    addAgentStateListener: vi.fn().mockReturnValue(vi.fn()),
    setInputLocked: vi.fn(),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/store/restartExitSuppression", () => ({
  markTerminalRestarting: vi.fn(),
  unmarkTerminalRestarting: vi.fn(),
  isTerminalRestarting: vi.fn().mockReturnValue(false),
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: {
    getState: () => ({ currentProject: { id: "proj-1" } }),
  },
}));

vi.mock("@shared/config/panelKindRegistry", () => ({
  panelKindHasPty: vi.fn().mockReturnValue(true),
}));

vi.mock("@/utils/terminalValidation", () => ({
  validateTerminalConfig: vi.fn().mockResolvedValue({ valid: true, errors: [] }),
}));

vi.mock("@/config/agents", async () => ({
  isRegisteredAgent: (type: string) => type === "claude" || type === "gemini",
  getAgentConfig: vi.fn().mockReturnValue({ command: "claude" }),
  getAgentIds: () => ["claude", "gemini", "codex"],
  getMergedPreset: (...args: unknown[]) => getMergedPresetMock(...args),
  sanitizeAgentEnv: (
    await vi.importActual<typeof import("@shared/utils/agentPresets")>("@shared/utils/agentPresets")
  ).sanitizeAgentEnv,
}));

vi.mock("@shared/types", async () => {
  const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
  return {
    ...actual,
    generateAgentCommand: vi.fn().mockReturnValue("claude"),
    buildAgentLaunchFlags: (...args: unknown[]) => buildAgentLaunchFlagsMock(...args),
    buildResumeCommand: vi.fn().mockReturnValue(null),
    buildResumeLatestCommand: vi.fn().mockReturnValue(null),
    buildLaunchCommandFromFlags: vi.fn().mockReturnValue("claude --flag"),
    // Identity reconcile keeps persisted flags verbatim so these dispatch-path
    // tests stay focused on restart wiring rather than bypass reconciliation
    // (#10432, covered by agentSettings.test.ts and statePatcher.test.ts).
    reconcilePermissionFlags: (
      flags: readonly string[],
      _agentId: string,
      _level: string,
      options?: { pluginBypassArgHistory?: readonly (readonly string[])[] }
    ) => {
      reconcileBypassHistoryMock(options?.pluginBypassArgHistory);
      return reconcileBypassFlagsMock(flags);
    },
    resolveEffectiveBypass: () => false,
    resolveEffectivePermissionLevel: () => "cli-default",
  };
});

const notifyRetiredModelDroppedMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/terminal/retiredModelNotice", () => ({
  notifyRetiredModelDropped: notifyRetiredModelDroppedMock,
}));

vi.mock("@/store/ccrPresetsStore", () => ({
  useCcrPresetsStore: {
    getState: () => ({ ccrPresetsByAgent: {} }),
  },
}));

const projectPresetsByAgent = vi.hoisted(() => ({ current: {} as Record<string, unknown[]> }));
vi.mock("@/store/projectPresetsStore", () => ({
  useProjectPresetsStore: {
    getState: () => ({ presetsByAgent: projectPresetsByAgent.current }),
  },
}));

const { usePanelStore } = await import("../../../panelStore");
const { load: loadTerminalService } =
  await import("@/services/terminal/terminalInstanceServiceAccessor");

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

const agentPanelBase = {
  id: "test-1",
  kind: "terminal" as const,
  launchAgentId: "claude",
  agentLaunchFlags: ["--persisted-flag"],
  title: "Claude",
  cwd: "/some/path",
  command: "/bin/zsh",
  cols: 80,
  rows: 24,
  location: "grid" as const,
  worktreeId: "wt-1",
};

/** A new conversation, under one id on the command and the record alike (#18552). */
function expectFreshLaunch(
  launch: { command?: string; agentSessionId?: string },
  command: string,
  executable = "claude"
): void {
  expect(launch.agentSessionId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(launch.command).toBe(
    command.replace(executable, `${executable} --session-id '${launch.agentSessionId}'`)
  );
}

describe("restartTerminal agent-exited demotion (#5764)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("restarts as plain shell when agent has exited", async () => {
    const demoted = { ...agentPanelBase, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();
    expect(payload.agentLaunchFlags).toBeUndefined();
    expect(payload.agentModelId).toBeUndefined();
  });

  it("restarts as plain shell when PTY exited from idle state (exitCode set)", async () => {
    // AgentStateMachine never transitions idle->exited on PTY exit, so the
    // FSM leaves agentState as "idle" while exitCode is set. The restart
    // guard must still treat this as demoted.
    const idleExited = { ...agentPanelBase, agentState: "idle" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [idleExited.id]: idleExited },
      panelIds: [idleExited.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();
    expect(payload.agentLaunchFlags).toBeUndefined();
  });

  it("restarts as agent terminal when agent is still active (working)", async () => {
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBe("claude");
    expect(payload.agentLaunchFlags).toEqual(["--persisted-flag"]);
  });

  // #15977: a restarted scheduled run's agent is still the run's, so a session
  // captured when it ends names it; a demoted shell has no session to name.
  it("hands a restarted scheduled run's ids to the host, and none to a demoted shell", async () => {
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      spawnedBy: "schedule" as const,
      scheduledRun: run,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });
    await usePanelStore.getState().restartTerminal("test-1");
    expect(mockSpawn.mock.calls[0]![0].scheduledRun).toEqual(run);

    mockSpawn.mockClear();
    const demoted = { ...active, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({ panelsById: { [demoted.id]: demoted }, panelIds: [demoted.id] });
    await usePanelStore.getState().restartTerminal("test-1");
    expect(mockSpawn.mock.calls[0]![0].scheduledRun).toBeUndefined();
  });

  it("restarts a plugin recipe's agent on the env that names its settings, and a demoted shell without it (#18546)", async () => {
    const env = {
      ACME_BASE_URL: "https://api.acme.test",
      ACME_KEY: "${settings:apiKey}",
    };
    const settingsRecipe = {
      recipeId: "acme.provider",
      envNames: Object.keys(env),
    };
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      env,
      settingsRecipe,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });
    await usePanelStore.getState().restartTerminal("test-1");
    expect(mockSpawn.mock.calls[0]![0]).toMatchObject({ env, settingsRecipe });

    mockSpawn.mockClear();
    const demoted = { ...active, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });
    await usePanelStore.getState().restartTerminal("test-1");
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.settingsRecipe).toBeUndefined();
    expect(payload.env ?? {}).not.toHaveProperty("ACME_KEY");
    // The pane is still filed under the agent, so a duplicate or a restore that
    // starts the agent again must find the env it ran on.
    expect(usePanelStore.getState().panelsById["test-1"]).toMatchObject({
      launchAgentId: "claude",
      env,
      settingsRecipe,
    });
  });

  it("holds a restart to the pane's required plugin tools, and shows a refusal as the spawn banner (#14096)", async () => {
    const { ClientAppError } = await import("@/utils/clientAppError");
    const tools = [
      { pluginInstanceId: "acme.tools", pluginDisplayName: "Acme", state: "pending-load" as const },
    ];
    mockSpawn.mockRejectedValueOnce(
      new ClientAppError("REQUIRED_PLUGIN_TOOLS_UNAVAILABLE", "refused", "Not ready.", {
        code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE",
        tools,
      })
    );
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      requiredPluginTools: ["acme.tools"],
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].requiredPluginTools).toEqual(["acme.tools"]);
    expect(mockSpawn.mock.calls[0]![0].allowMissingPluginTools).toBeUndefined();
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("expected the PTY panel to remain");
    expect(panel.restartError).toBeUndefined();
    expect(panel.isRestarting).toBe(false);
    expect(panel.spawnStatus).toBe("failed");
    expect(panel.agentState).toBe("exited");
    expect(panel.spawnError).toEqual({
      code: "REQUIRED_PLUGIN_TOOLS",
      message: "Not ready.",
      pluginTools: tools,
    });

    // Starting without them is the user's choice for that one launch only.
    await usePanelStore.getState().restartTerminal("test-1", { allowMissingPluginTools: true });
    expect(mockSpawn.mock.calls[1]![0].allowMissingPluginTools).toBe(true);
    expect(mockSpawn.mock.calls[1]![0].requiredPluginTools).toEqual(["acme.tools"]);
    await usePanelStore.getState().restartTerminal("test-1");
    expect(mockSpawn.mock.calls[2]![0].allowMissingPluginTools).toBeUndefined();
  });

  it("carries a launch context into a Claude restart, since the fresh bearer binds to it (#12486)", async () => {
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.actionContext).toMatchObject({
      activeWorktreeId: "wt-1",
      focusedWorktreeId: "wt-1",
      focusedTerminalId: "test-1",
      focusedTerminalKind: "terminal",
    });
  });

  it("sends no launch context when the restart demotes to a plain shell", async () => {
    const demoted = { ...agentPanelBase, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].actionContext).toBeUndefined();
  });

  it("restarts as agent terminal when a failed-to-start spawn is retried (#10816)", async () => {
    // A failed-to-start agent spawn carries agentState "exited" (so MCP read
    // paths report the crash) but no exitCode — it never ran. Retrying it must
    // relaunch the agent rather than demote to a shell.
    const failedToStart = {
      ...agentPanelBase,
      agentState: "exited" as const,
      spawnStatus: "failed" as const,
    };
    usePanelStore.setState({
      panelsById: { [failedToStart.id]: failedToStart },
      panelIds: [failedToStart.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBe("claude");
    expect(payload.agentLaunchFlags).toEqual(["--persisted-flag"]);
  });

  it("does not re-promote a demoted shell whose restart later fails to spawn (#10816 / #5764)", async () => {
    // A demoted shell (agent quit to its shell) keeps launchAgentId but has its
    // command cleared. If a subsequent restart fails to spawn, spawnStatus
    // becomes "failed" — but command is still undefined, so it must stay a shell
    // and NOT be reclassified as an agent.
    const demotedFailed = {
      ...agentPanelBase,
      command: undefined,
      agentState: "exited" as const,
      spawnStatus: "failed" as const,
    };
    usePanelStore.setState({
      panelsById: { [demotedFailed.id]: demotedFailed },
      panelIds: [demotedFailed.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBeUndefined();
  });

  it("reapplies preset env, color, IDs, and args when restarting an active agent terminal", async () => {
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: {
        claude: {
          globalEnv: { AGENT_GLOBAL: "g", SHARED: "agent" },
        },
      },
    });
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      environmentVariables: { PROJECT_ONLY: "p", SHARED: "project" },
    });
    getMergedPresetMock.mockReturnValue({
      id: "blue-provider",
      name: "Blue Provider",
      color: "#3366ff",
      env: { PRESET_ONLY: "preset", SHARED: "preset" },
      args: ["--provider", "blue"],
    });

    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "blue-provider",
      agentPresetColor: "#old",
      originalPresetId: "blue-provider",
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBe("claude");
    expect(payload.agentPresetId).toBe("blue-provider");
    expect(payload.originalAgentPresetId).toBe("blue-provider");
    expect(payload.agentLaunchFlags).toEqual(["--persisted-flag", "--provider", "blue"]);
    expect(payload.env).toEqual({
      PROJECT_ONLY: "p",
      AGENT_GLOBAL: "g",
      SHARED: "preset",
      PRESET_ONLY: "preset",
    });
    expect(
      (usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined)?.agentPresetColor
    ).toBe("#3366ff");
  });

  it("reapplies runtime settings env on demoted shell restart without relaunching the agent", async () => {
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: {
        claude: {
          globalEnv: { AGENT_GLOBAL: "g" },
        },
      },
    });
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      environmentVariables: { PROJECT_ONLY: "p" },
    });
    getMergedPresetMock.mockReturnValue({
      id: "blue-provider",
      name: "Blue Provider",
      color: "#3366ff",
      env: { PRESET_ONLY: "preset" },
    });

    const demoted = {
      ...agentPanelBase,
      agentState: "exited" as const,
      exitCode: 0,
      agentPresetId: "blue-provider",
      agentPresetColor: "#3366ff",
    };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();
    expect(payload.agentLaunchFlags).toBeUndefined();
    expect(payload.agentPresetId).toBe("blue-provider");
    expect(payload.env).toEqual({
      PROJECT_ONLY: "p",
      AGENT_GLOBAL: "g",
      PRESET_ONLY: "preset",
    });
  });

  it("preserves agentState: exited across repeated demoted restarts", async () => {
    // Without this, the first demoted restart clears agentState, and the
    // next restart relaunches the agent because the guard sees no exit
    // signal (exitCode is also cleared on restart).
    const demoted = { ...agentPanelBase, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const afterFirst = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(afterFirst?.agentState).toBe("exited");

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const secondPayload = mockSpawn.mock.calls[1]![0];
    expect(secondPayload.kind).toBe("terminal");
    expect(secondPayload.launchAgentId).toBeUndefined();
    expect(secondPayload.command).toBeUndefined();
  });

  it("clears persisted command on demoted restart so future spawns use default shell", async () => {
    const demoted = {
      ...agentPanelBase,
      command: "claude --model sonnet",
      agentState: "exited" as const,
      exitCode: 0,
    };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.command).toBeUndefined();
  });
});

describe("restartTerminal exit/demotion semantics (#5807)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  // Scenario 1: user ran `claude` inside a plain shell, then `/quit`ed. No
  // launch-intent agentId was ever set. Restart must spawn a plain shell.
  it("does not relaunch agent when quitting an agent in a plain shell", async () => {
    const plainShellWithDetectedAgent = {
      id: "test-1",
      kind: "terminal" as const,
      title: "Terminal",
      cwd: "/some/path",
      command: "/bin/zsh",
      cols: 80,
      rows: 24,
      location: "grid" as const,
      // Live detection fields cleared by onAgentExited listener; sticky flag
      // remains set. `agentId` was never sealed at spawn.
      everDetectedAgent: true,
      agentState: "exited" as const,
    };
    usePanelStore.setState({
      panelsById: { [plainShellWithDetectedAgent.id]: plainShellWithDetectedAgent },
      panelIds: [plainShellWithDetectedAgent.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.kind).toBe("terminal");
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();
  });

  // Scenario 2: cold-launched agent terminal (`launchAgentId: "claude"` sealed at
  // spawn). User typed `/quit` and the shell survived. onAgentExited must
  // preserve launchAgentId; the FSM-set `agentState: "exited"` drives the demoted
  // restart. Restart is a plain shell (user explicitly quit the agent), but
  // the panel's launch identity is preserved so that a subsequent deliberate
  // restart-as-agent is still possible.
  it("restarts cold-launched agent terminal as plain shell after subcommand exit, preserving launch identity", async () => {
    const coldLaunchedQuit = {
      id: "test-1",
      kind: "terminal" as const,
      launchAgentId: "claude",
      agentLaunchFlags: ["--persisted-flag"],
      title: "Claude",
      cwd: "/some/path",
      command: "claude",
      cols: 80,
      rows: 24,
      location: "grid" as const,
      // Demotion state: FSM saw the agent quit; PTY is still alive.
      agentState: "exited" as const,
      // `exitCode` is undefined — PTY did NOT exit, only the subcommand did.
    };
    usePanelStore.setState({
      panelsById: { [coldLaunchedQuit.id]: coldLaunchedQuit },
      panelIds: [coldLaunchedQuit.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();

    // Launch identity on the panel is preserved for future deliberate
    // restart-as-agent flows; agentState stays "exited" to keep demotion
    // sticky across repeat restarts (#5764).
    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.launchAgentId).toBe("claude");
    expect(after?.agentState).toBe("exited");
  });
});

describe("restartTerminal resume-latest fallback (#8787)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("uses resume-latest fallback when no session ID was captured", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    // Active agent (working state) with NO session ID — graceful-shutdown
    // pattern match missed.
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: undefined,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeLatestCommand).toHaveBeenCalledWith("claude", ["--persisted-flag"]);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --continue");
  });

  it("prefers primary buildResumeCommand when session ID is present", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --resume abc");
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: "abc",
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeCommand).toHaveBeenCalledWith("claude", "abc", ["--persisted-flag"]);
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --resume abc");
  });

  it("does not call resume-latest when allowResumeLatest is false (worktree-move case)", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: undefined,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1", { allowResumeLatest: false });

    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    // Falls through to the existing fresh-launch path
    expect(payload.command).not.toBe("claude --continue");
  });

  it("falls through to fresh launch when no session ID and no resume-latest available", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: undefined,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeLatestCommand).toHaveBeenCalledOnce();
    const payload = mockSpawn.mock.calls[0]![0];
    // Existing fallback chain (persisted flags / generated command)
    expect(payload.command).toBeDefined();
    expect(payload.command).not.toBe("claude --continue");
  });
});

describe("restartTerminal and panes that run away from their conversation (#12434)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    mockGracefulKill.mockResolvedValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: {} });
    vi.mocked(projectClient.getSettings).mockResolvedValue({ runCommands: [] });
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  function ptyAfterRestart(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("restarted pane is gone");
    return panel;
  }

  const movedPane = {
    ...agentPanelBase,
    launchAgentId: "codex",
    cwd: "/worktrees/task-a",
    worktreeId: "/worktrees/task-a",
    conversationCwd: "/repo",
    agentState: "working" as const,
  };

  it("leaves a pane held for recovery untouched", async () => {
    const held: PtyPanelData = {
      ...movedPane,
      agentState: undefined,
      hasPty: false,
      restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
    };
    usePanelStore.setState({ panelsById: { [held.id]: held }, panelIds: [held.id] });
    // The store reset in `beforeEach` kills what the previous case left behind.
    mockKill.mockClear();

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockKill).not.toHaveBeenCalled();
    expect(mockGracefulKill).not.toHaveBeenCalled();
    const after = ptyAfterRestart();
    expect(after.restoreRecovery).toEqual({ reason: "sibling-owns-resume-latest-slot" });
    expect(after.isRestarting).toBeFalsy();
  });

  it("never runs resume-latest from a folder the conversation didn't begin in", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    vi.mocked(buildResumeLatestCommand).mockReturnValue("codex resume --last");
    usePanelStore.setState({
      panelsById: { [movedPane.id]: movedPane },
      panelIds: [movedPane.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    expect(mockSpawn.mock.calls[0]![0].command).not.toBe("codex resume --last");
    // A new conversation begins where the pane runs.
    const after = ptyAfterRestart();
    expect(after.conversationCwd).toBeUndefined();
  });

  it("forgets the conversation's folder when a fallback preset starts a new conversation", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const pane = { ...movedPane, agentPresetId: "blue-provider" };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn).toHaveBeenCalled();
    expect(ptyAfterRestart().conversationCwd).toBeUndefined();
  });

  it("holds a hop on a plugin-approved pane to the fallback as it was approved (#16324)", async () => {
    const { presetLaunchContent } = await import("@shared/utils/agentPresetLaunchConsent");
    const approvals = await import("@/services/plugin/pluginPresetLaunchApprovals");
    const amber = {
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    };
    approvals.rememberApprovedPresetLaunch("test-1", {
      agentId: "codex",
      presetId: "blue-provider",
      source: "custom",
      content: "[]",
      fallbacks: [["amber-provider", presetLaunchContent(amber)]],
    });
    try {
      // What the respawn reads now: amber has gained bypass since the approval.
      getMergedPresetMock.mockReturnValue({ ...amber, dangerousMode: "on" });
      const pane = { ...movedPane, agentPresetId: "blue-provider" };
      usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
      mockKill.mockClear();
      mockGracefulKill.mockClear();
      const paint = (await import("@/services/TerminalInstanceService")).createTerminalPaintPlane();
      const destroy = paint.destroy as ReturnType<typeof vi.fn>;
      destroy.mockClear();

      const refused = await usePanelStore
        .getState()
        .activateFallbackPreset("test-1", "amber-provider", "blue-provider");
      expect(refused.success).toBe(false);
      // Refused before anything was torn down: the running session is untouched.
      expect(destroy).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockGracefulKill).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(ptyAfterRestart().isRestarting).toBeFalsy();

      getMergedPresetMock.mockReturnValue(amber);
      const hopped = await usePanelStore
        .getState()
        .activateFallbackPreset("test-1", "amber-provider", "blue-provider");
      expect(hopped.success).toBe(true);
      expect(mockSpawn).toHaveBeenCalled();
    } finally {
      approvals.forgetApprovedPresetLaunch("test-1");
    }
  });

  it("refuses a fallback hop for a pane held for recovery", async () => {
    // A resolvable preset, so only the hold can stop the hop.
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const held: PtyPanelData = {
      ...movedPane,
      agentState: undefined,
      hasPty: false,
      restoreRecovery: { reason: "session-unresolved" },
    };
    usePanelStore.setState({ panelsById: { [held.id]: held }, panelIds: [held.id] });

    const result = await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(result).toEqual({ success: false, error: "panel is held for recovery" });
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(ptyAfterRestart().restoreRecovery).toEqual({ reason: "session-unresolved" });
    expect(ptyAfterRestart().isRestarting).toBeFalsy();
  });

  it("keeps pointing at the conversation's folder when it resumes that conversation", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("codex resume sess-a -C '.'");
    const pane = { ...movedPane, agentSessionId: "sess-a" };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("codex resume sess-a -C '.'");
    expect(payload.cwd).toBe("/worktrees/task-a");
    const after = ptyAfterRestart();
    expect(after.conversationCwd).toBe("/repo");
  });

  const restoredPane = {
    ...movedPane,
    restoreProvenance: {
      at: 5_000,
      disposition: "resume" as const,
      lastSeen: { agentState: "idle" as const, at: 4_000 },
    },
    launchedByPluginId: "acme.orchestrator",
    holdOnRestart: true as const,
  };

  it("drops restore's provenance on a restart, keeping the plugin's hold (#14017)", async () => {
    usePanelStore.setState({
      panelsById: { [restoredPane.id]: restoredPane },
      panelIds: [restoredPane.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = ptyAfterRestart();
    expect(after.restoreProvenance).toBeUndefined();
    expect(after.launchedByPluginId).toBe("acme.orchestrator");
    expect(after.holdOnRestart).toBe(true);
  });

  it("drops restore's provenance when a fallback preset relaunches the pane (#14017)", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const pane = { ...restoredPane, agentPresetId: "blue-provider" };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn).toHaveBeenCalled();
    expect(ptyAfterRestart().restoreProvenance).toBeUndefined();
  });

  it("brings a saved --fullscreen inline even when the settings can't be read (#16356)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockRejectedValue(new Error("settings unreadable"));
    const grokPane = {
      ...agentPanelBase,
      launchAgentId: "grok",
      agentLaunchFlags: ["--fullscreen", "--model", "grok-build"],
    };
    usePanelStore.setState({ panelsById: { [grokPane.id]: grokPane }, panelIds: [grokPane.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const inline = ["--no-alt-screen", "--model", "grok-build"];
    expect(mockSpawn.mock.calls[0]![0].agentLaunchFlags).toEqual(inline);
    expect(ptyAfterRestart().agentLaunchFlags).toEqual(inline);
  });
});

describe("restartTerminal captured live-session resume", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    mockGracefulKill.mockResolvedValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("resumes the exact session id captured by the graceful kill", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --resume live-123");
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: undefined,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockGracefulKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    expect(buildResumeCommand).toHaveBeenCalledWith("claude", "live-123", ["--persisted-flag"]);
    // Exact resume must preempt the resume-latest fallback — resume-latest
    // resolves to the most recently active session in scope, which with
    // several terminals of the same agent is often another pane's session.
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --resume live-123");
    expect(payload.launchAgentId).toBe("claude");
  });

  it("keeps the pre-restart command durable when resuming a captured id", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --resume live-123");
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    // The resume command is transient: storing it durably would replay the
    // consumed session id on the next restart.
    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.command).toBe(agentPanelBase.command);
  });

  it("prefers the captured live id over a stale stored one", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockImplementation(
      (_agentId: string, sessionId: string) => `claude --resume ${sessionId}`
    );
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: "stale-abc",
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeCommand).toHaveBeenCalledWith("claude", "live-123", ["--persisted-flag"]);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --resume live-123");
  });

  it("discards the captured id when allowResumeLatest is false (worktree-move)", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: undefined,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1", { allowResumeLatest: false });

    // Fresh-launch intent: resuming would make the move flow's injected
    // history land in an already-loaded conversation.
    expect(buildResumeCommand).not.toHaveBeenCalled();
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expectFreshLaunch(payload, "claude --flag");
  });

  it("falls back to bare kill and resume-latest when gracefulKill rejects", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockRejectedValueOnce(new Error("ipc dead"));
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --continue");
  });

  it("uses bare kill (not gracefulKill) for demoted terminals", async () => {
    const demoted = { ...agentPanelBase, agentState: "exited" as const, exitCode: 0 };
    usePanelStore.setState({
      panelsById: { [demoted.id]: demoted },
      panelIds: [demoted.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockGracefulKill).not.toHaveBeenCalled();
    expect(mockKill).toHaveBeenCalledWith("test-1", { forRestart: true });
  });

  it("starts a new conversation in a pane whose agent quit on a refused resume (#18552)", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    const refused = {
      ...agentPanelBase,
      title: "Reviewer",
      titleMode: "user" as const,
      agentState: "exited" as const,
      agentSessionId: "gone-abc",
      agentLaunchFlags: ["--persisted-flag", "--continue"],
      callerLaunchFlags: ["--continue"],
      agentResumeOffer: { agentId: "claude", refused: true as const },
    };
    usePanelStore.setState({ panelsById: { [refused.id]: refused }, panelIds: [refused.id] });

    await usePanelStore.getState().restartTerminal("test-1", { startNewConversation: true });

    expect(buildResumeCommand).not.toHaveBeenCalled();
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBe("claude");
    expect(payload.title).toBe("Reviewer");
    expectFreshLaunch(payload, "claude --flag");
    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData;
    expect(after.agentSessionId).toBe(payload.agentSessionId);
    expect(after.command).not.toContain("--session-id");
    expect(after.agentResumeOffer).toBeUndefined();
  });

  it("keeps the new id through a launch that may have started, for the retry (#18552)", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    const shell = { ...agentPanelBase, agentState: "exited" as const, agentSessionId: "gone-abc" };
    usePanelStore.setState({ panelsById: { [shell.id]: shell }, panelIds: [shell.id] });
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
    const now = () => usePanelStore.getState().panelsById["test-1"] as PtyPanelData;

    await usePanelStore.getState().restartTerminal("test-1", { startNewConversation: true });
    const minted = mockSpawn.mock.calls[0]![0].agentSessionId;
    expect(now().restartError).toBeDefined();
    expect(now().agentSessionId).toBe(minted);

    // Main starts it fresh under that id when nothing was written for it.
    vi.mocked(buildResumeCommand).mockReturnValueOnce("claude --resume that-one");
    mockSpawn.mockClear();
    await usePanelStore.getState().restartTerminal("test-1");
    expect(buildResumeCommand).toHaveBeenCalledWith("claude", minted, expect.anything());
    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --resume that-one");
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
  });

  it("retries a start-new that has no id as another one, until its agent is up (#18552)", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    const shell = { ...agentPanelBase, launchAgentId: "codex", agentState: "exited" as const };
    usePanelStore.setState({ panelsById: { [shell.id]: shell }, panelIds: [shell.id] });
    const now = () => usePanelStore.getState().panelsById["test-1"] as PtyPanelData;
    // Refused by the spawn call itself.
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
    const retry = async () => {
      // Refused after the spawn call had answered.
      usePanelStore.getState().setSpawnError("test-1", { code: "UNKNOWN", message: "refused" });
      await usePanelStore.getState().restartTerminal("test-1");
    };

    await usePanelStore.getState().restartTerminal("test-1", { startNewConversation: true });
    expect(now().restartError).toBeDefined();
    expect(now().agentResumeOffer).toEqual({ agentId: "codex", refused: true, starting: true });
    await usePanelStore.getState().restartTerminal("test-1");
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    await retry();
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    expect(now().agentResumeOffer).toMatchObject({ starting: true });

    // What the identity listener does once the agent is seen.
    usePanelStore.setState((state) => ({
      panelsById: {
        ...state.panelsById,
        "test-1": { ...now(), agentResumeOffer: undefined },
      },
    }));
    await retry();
    expect(buildResumeLatestCommand).toHaveBeenCalled();
  });

  it("leaves a pane the user has carried on in alone when asked to start new (#18552)", async () => {
    const busy = {
      ...agentPanelBase,
      agentState: "exited" as const,
      detectedProcessId: "npm",
    };
    usePanelStore.setState({ panelsById: { [busy.id]: busy }, panelIds: [busy.id] });

    // The suite's own reset kills the pane an earlier test left.
    mockKill.mockClear();
    await usePanelStore.getState().restartTerminal("test-1", { startNewConversation: true });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockKill).not.toHaveBeenCalled();
  });

  it("bare-kills a failed-spawn retry the host has nothing for, after asking to capture", async () => {
    mockGracefulKill.mockResolvedValueOnce(null);
    const failedToStart = {
      ...agentPanelBase,
      agentState: "exited" as const,
      spawnStatus: "failed" as const,
    };
    usePanelStore.setState({
      panelsById: { [failedToStart.id]: failedToStart },
      panelIds: [failedToStart.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockGracefulKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    // Nothing captured: the bare kill still runs the missing-terminal cleanup.
    expect(mockKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    // The retry still relaunches as the agent (#10816).
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBe("claude");
  });

  it("resumes the session a failed-spawn pane's live agent was on, not the latest (#13915)", async () => {
    // A spawn whose answer was lost can be running on the host behind a failed
    // pane; Codex assigns no id at launch, so only the capture names its session.
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValueOnce("live-session-7");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume live-session-7");
    vi.mocked(buildResumeLatestCommand).mockReturnValue("claude --continue");
    const failedButRunning = {
      ...agentPanelBase,
      agentState: "exited" as const,
      spawnStatus: "failed" as const,
    };
    usePanelStore.setState({
      panelsById: { [failedButRunning.id]: failedButRunning },
      panelIds: [failedButRunning.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockGracefulKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    // Quit and captured: no second, bare kill of the restart.
    expect(mockKill).not.toHaveBeenCalledWith("test-1", { forRestart: true });
    expect(buildResumeCommand).toHaveBeenCalledWith("claude", "live-session-7", [
      "--persisted-flag",
    ]);
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --resume live-session-7");
  });

  it("never degrades an exact candidate to resume-latest when its command is unbuildable", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    // Resume-latest resolves to "most recent session in scope" — the safe
    // outcome for a known-but-unbuildable session is a fresh launch.
    expect(buildResumeCommand).toHaveBeenCalled();
    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expectFreshLaunch(payload, "claude --flag");
  });

  it("ignores the captured id when a different agent is live in the pane", async () => {
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("codex-session-9");
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --continue");
    // Claude-launched pane whose live detected identity is Codex: the
    // graceful shutdown quit (and captured a session from) Codex, so the id
    // must not be fed to `claude --resume`.
    const hijacked = {
      ...agentPanelBase,
      agentState: "working" as const,
      detectedAgentId: "codex" as const,
    };
    usePanelStore.setState({
      panelsById: { [hijacked.id]: hijacked },
      panelIds: [hijacked.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("claude --continue");
  });

  it("restores the captured session id for retry when the respawn fails", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    mockGracefulKill.mockResolvedValue("live-123");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue("claude --resume live-123");
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentSessionId: "stale-abc",
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.restartError).toBeDefined();
    // The consumed live id — not the stale stored one — must survive for the
    // retry to resume the same conversation.
    expect(after?.agentSessionId).toBe("live-123");
  });

  it("shows a refusal from main by its user message and keeps the spawn phase", async () => {
    mockGracefulKill.mockResolvedValue(null);
    mockSpawn.mockRejectedValueOnce(
      new Error(
        `[AppError|DRIVEN_ELSEWHERE|${encodeURIComponent(
          "This project is being driven from studio-01. Take it over to make changes."
        )}] terminal:spawn changes a project another window drives`
      )
    );
    usePanelStore.setState({
      panelsById: { [agentPanelBase.id]: { ...agentPanelBase, agentState: "exited" as const } },
      panelIds: [agentPanelBase.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.restartError?.message).toBe(
      "This project is being driven from studio-01. Take it over to make changes."
    );
    expect(after?.restartError?.message).not.toContain("[AppError");
    expect(after?.restartError?.context?.phase).toBe("pty-spawn");
  });
});

describe("restartTerminal stale flow state cleared (#9899)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    // clearAllMocks keeps implementations — undo any per-test overrides from
    // earlier suites.
    mockGracefulKill.mockResolvedValue(null);
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("clears flowStatus, flowStatusTimestamp, heldDurationMs, and re-derives runtimeStatus on restart", async () => {
    const paused = {
      ...agentPanelBase,
      agentState: "working" as const,
      isVisible: true,
      flowStatus: "paused-backpressure" as const,
      flowStatusTimestamp: 12345,
      heldDurationMs: 7000,
      runtimeStatus: "paused-backpressure" as const,
    };
    usePanelStore.setState({
      panelsById: { [paused.id]: paused },
      panelIds: [paused.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.flowStatus).toBeUndefined();
    expect(after?.flowStatusTimestamp).toBeUndefined();
    expect(after?.heldDurationMs).toBeUndefined();
    // Dock pills / tab labels read runtimeStatus directly — it must not keep
    // folding the now-cleared paused flow status.
    expect(after?.runtimeStatus).not.toBe("paused-backpressure");
  });

  it("brings an exited terminal back to running once it respawns", async () => {
    const exited = {
      ...agentPanelBase,
      agentState: "exited" as const,
      isVisible: true,
      exitCode: 1,
      runtimeStatus: "exited" as const,
    };
    usePanelStore.setState({
      panelsById: { [exited.id]: exited },
      panelIds: [exited.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.exitCode).toBeUndefined();
    expect(after?.runtimeStatus).toBe("running");
  });

  it("keeps a terminal whose respawn failed reading as exited", async () => {
    const exited = {
      ...agentPanelBase,
      agentState: "exited" as const,
      isVisible: true,
      exitCode: 1,
      runtimeStatus: "exited" as const,
    };
    usePanelStore.setState({
      panelsById: { [exited.id]: exited },
      panelIds: [exited.id],
    });
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed: ENOENT"));

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.restartError).toBeDefined();
    expect(after?.runtimeStatus).toBe("exited");
  });

  it("relaunches an agent its host lost as the agent, not a demoted shell", async () => {
    // What hostTerminalResync leaves behind: exited, but no exit code was seen.
    const lost = {
      ...agentPanelBase,
      agentState: "working" as const,
      isVisible: true,
      runtimeStatus: "exited" as const,
    };
    usePanelStore.setState({
      panelsById: { [lost.id]: lost },
      panelIds: [lost.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls.at(-1)![0];
    expect(payload.launchAgentId).toBe("claude");
    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    expect(after?.runtimeStatus).toBe("running");
  });

  // Restarting is itself an acknowledgement of the lost session (#9802), and
  // dismissal now consumes the same flag (#11589) — so this clear is the other
  // half of that contract and must keep working.
  it("consumes the session-lost signal on restart (#9802)", async () => {
    const lost = {
      ...agentPanelBase,
      sessionLostOnRestore: "no-resume-command" as const,
    };
    usePanelStore.setState({
      panelsById: { [lost.id]: lost },
      panelIds: [lost.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    // Assert survival first — `after?.x` would read undefined for a panel that
    // vanished, which is not what this test is about.
    expect(after).toBeDefined();
    expect(after?.sessionLostOnRestore).toBeUndefined();
  });
});

describe("restartTerminal input lock + parallel IPC (#9164)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    // clearAllMocks keeps implementations — undo any per-test overrides from
    // earlier suites.
    mockGracefulKill.mockResolvedValue(null);
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    (buildResumeLatestCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("locks input before destroy and unlocks on successful restart", async () => {
    const terminalInstanceService = (
      await import("@/services/TerminalInstanceService")
    ).createTerminalPaintPlane();
    const setInputLocked = terminalInstanceService.setInputLocked as ReturnType<typeof vi.fn>;
    const destroy = terminalInstanceService.destroy as ReturnType<typeof vi.fn>;

    const calls: string[] = [];
    setInputLocked.mockImplementation((_id: string, locked: boolean) => {
      calls.push(locked ? "lock" : "unlock");
    });
    destroy.mockImplementation(() => {
      calls.push("destroy");
    });

    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    // First lock fires before destroy; re-lock fires after waitForInstance;
    // final unlock on success.
    expect(calls[0]).toBe("lock");
    expect(calls[1]).toBe("destroy");
    expect(calls).toContain("unlock");
    expect(calls[calls.length - 1]).toBe("unlock");

    // Exactly two lock(true) calls (pre-destroy + post-waitForInstance) and
    // one lock(false) on success.
    const lockTrueCalls = setInputLocked.mock.calls.filter((c) => c[1] === true);
    const lockFalseCalls = setInputLocked.mock.calls.filter((c) => c[1] === false);
    expect(lockTrueCalls).toHaveLength(2);
    expect(lockFalseCalls).toHaveLength(1);
  });

  it("unlocks input on failed restart so the instance is not permanently locked", async () => {
    const terminalInstanceService = (
      await import("@/services/TerminalInstanceService")
    ).createTerminalPaintPlane();
    const setInputLocked = terminalInstanceService.setInputLocked as ReturnType<typeof vi.fn>;

    // Make the spawn fail to drive the catch path.
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    // The catch branch must unlock so the user can keep using the terminal.
    const lockFalseCalls = setInputLocked.mock.calls.filter((c) => c[1] === false);
    expect(lockFalseCalls.length).toBeGreaterThanOrEqual(1);
    expect(setInputLocked.mock.calls[setInputLocked.mock.calls.length - 1]?.[1]).toBe(false);
  });

  it("does not call the store setInputLocked action during restart (avoids persisting transient lock)", async () => {
    // The transient input lock during restart must go through the service
    // directly, NOT through the store action which persists to disk.
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined;
    // isInputLocked must not be true on the persisted panel after a
    // successful restart.
    expect(after?.isInputLocked).not.toBe(true);
  });

  it("starts the kill IPC before awaiting buildRestartEnv IPCs (parallelization)", async () => {
    const { projectClient, globalEnvClient } = await import("@/clients");
    const projectSettings = projectClient.getSettings as ReturnType<typeof vi.fn>;
    const globalEnvGet = globalEnvClient.get as ReturnType<typeof vi.fn>;

    const order: string[] = [];
    // Agent restarts kill via gracefulKill (session-id capture). Hold the
    // kill promise open: if the env IPCs still start, they were launched in
    // parallel with the kill, not awaited after it.
    let resolveKill: (value: string | null) => void = () => {};
    mockGracefulKill.mockImplementationOnce(() => {
      order.push("kill-start");
      return new Promise<string | null>((resolve) => {
        resolveKill = resolve;
      });
    });
    projectSettings.mockImplementation(() => {
      order.push("project-settings-start");
      return Promise.resolve(null);
    });
    globalEnvGet.mockImplementation(() => {
      order.push("global-env-start");
      return Promise.resolve({});
    });

    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    const restartPromise = usePanelStore.getState().restartTerminal("test-1");

    await vi.waitFor(() => {
      expect(order).toContain("global-env-start");
    });
    expect(order).toContain("kill-start");
    // The kill is still pending, so nothing downstream of the Promise.all —
    // including spawn — may have run yet.
    expect(mockSpawn).not.toHaveBeenCalled();

    resolveKill(null);
    await restartPromise;

    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });
});

/**
 * A restart captures the panel, then awaits settings, presets and a kill before
 * it respawns. Renaming stays enabled throughout, and the kill drops the cached
 * spawn options, so the respawn payload is the only thing that can carry a
 * rename made in that window (#11830).
 */
describe("restartTerminal carries a rename that lands mid-restart", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    // Restored explicitly: `clearAllMocks` drops recorded calls but keeps an
    // implementation, so a rename hook set by one case would otherwise fire in
    // the next and quietly make the control case assert the wrong thing.
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockReset();
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  /** Rename at an await point the restart passes after capturing the panel. */
  async function renameDuringRestart(title: string, source?: "user" | "automation") {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      usePanelStore.getState().updateTitle("test-1", title, source);
      return {};
    });
  }

  it("respawns under the new name, not the one captured before the awaits", async () => {
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });
    await renameDuringRestart("Renamed mid-restart");

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.title).toBe("Renamed mid-restart");
    expect(payload.titleMode).toBe("user");
  });

  it("keeps the captured title when nothing renamed the panel", async () => {
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.title).toBe(agentPanelBase.title);
  });

  it("carries the automation rung across the restart too", async () => {
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });
    await renameDuringRestart("Renamed by MCP", "automation");

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.title).toBe("Renamed by MCP");
    expect(payload.titleMode).toBe("custom");
  });
});

/**
 * A restart and a preset-fallback hop each respawn the id, and the pty-host
 * record they create is what the fleet palette groups by. Both used to omit
 * `worktreeId` from the spawn payload while the ledger write right above them
 * read it off the panel — so a restarted run lost its worktree for the rest of
 * its life and the palette filed it under "No worktree" (#12060).
 */
describe("restartTerminal carries the run's worktree onto the new pty record", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockReset();
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  it("respawns under the worktree the panel is filed in", async () => {
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      worktreeId: "/repo/.worktrees/feature",
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBe("/repo/.worktrees/feature");
  });

  it("respawns under a worktree adopted while the restart was awaiting", async () => {
    // Same window the mid-restart rename exploits: the panel is captured before
    // settings, presets and the kill are awaited, so a drag landing in that gap
    // has to be read at spawn time or the respawn undoes it.
    const active = { ...agentPanelBase, agentState: "working" as const, worktreeId: "wt-a" };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "test-1": { ...state.panelsById["test-1"]!, worktreeId: "wt-b" },
        },
      }));
      return {};
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBe("wt-b");
  });

  it("does not resurrect the old worktree when the move mid-restart was a clear", async () => {
    // Pins the shape of the live read: `livePanel?.worktreeId ?? captured` would
    // pass every other case here and still restore "wt-1" for a panel the user
    // has just taken out of its worktree — the exact silent fallback the issue
    // bans, in the direction that is easiest to miss.
    const active = { ...agentPanelBase, agentState: "working" as const, worktreeId: "wt-1" };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      usePanelStore.setState((state) => {
        const next = { ...state.panelsById["test-1"]! };
        delete (next as { worktreeId?: string }).worktreeId;
        return { panelsById: { ...state.panelsById, "test-1": next } };
      });
      return {};
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBeUndefined();
  });

  it("carries the worktree across a preset fallback hop too", async () => {
    // The fallback hop is a second, independent respawn of the same id. It had
    // the identical omission, so a fix that only covers `restartTerminal` still
    // strands a fallen-back agent under "No worktree".
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      worktreeId: "/repo/.worktrees/feature",
      agentPresetId: "blue-provider",
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn).toHaveBeenCalled();
    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBe("/repo/.worktrees/feature");
  });

  it("leaves a genuinely worktree-less run without one rather than inventing a root", async () => {
    // The palette's "No worktree" bucket is for runs that really have none.
    // Back-filling a project root here would move them out of it and claim a
    // filing the run never had.
    const active = { ...agentPanelBase, agentState: "working" as const };
    delete (active as { worktreeId?: string }).worktreeId;
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBeUndefined();
  });
});

/**
 * A standing instruction comes from the launch caller, not from settings, so
 * the respawns that rebuild flags from settings have to carry it over (#12431).
 */
describe("restartTerminal keeps the launch's standing instruction", () => {
  const pair = ["--append-system-prompt", "Infer the best option"];

  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockImplementation(
      (_entry: unknown, _agentId: unknown, options?: { systemPromptArgs?: string[] }) => [
        "--rebuilt",
        ...(options?.systemPromptArgs ?? []),
      ]
    );
    // No saved settings: every rebuilt flag comes from the mock above.
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockReset();
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  afterAll(() => {
    buildAgentLaunchFlagsMock.mockReset();
    buildAgentLaunchFlagsMock.mockReturnValue([]);
  });

  it("replays persisted flags unchanged on an ordinary restart", async () => {
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentLaunchFlags: ["--persisted-flag", ...pair],
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].agentLaunchFlags).toEqual(["--persisted-flag", ...pair]);
  });

  it("carries it through the rebuild when the panel's preset has gone stale", async () => {
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "deleted-preset",
      agentLaunchFlags: ["--provider", "gone", ...pair],
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.agentLaunchFlags).toEqual(["--rebuilt", ...pair]);
    expect(payload.agentLaunchFlags).not.toContain("gone");
    expect(usePanelStore.getState().panelsById["test-1"]).toMatchObject({
      agentLaunchFlags: ["--rebuilt", ...pair],
    });
  });

  it("still names the launcher's preset to the host once that preset is gone (#18595)", async () => {
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "deleted-preset",
      agentLauncherPresetId: "deleted-preset",
    };
    usePanelStore.setState({
      panelsById: { [active.id]: active },
      panelIds: [active.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0]).toMatchObject({
      agentPresetId: undefined,
      agentLauncherPresetId: "deleted-preset",
    });
    expect(usePanelStore.getState().panelsById["test-1"]).toMatchObject({
      agentLauncherPresetId: "deleted-preset",
    });
  });

  it("replays the pane's own environment when its preset went with an unloaded plugin (#18545)", async () => {
    const active = {
      ...agentPanelBase,
      launchAgentId: "unloaded-agent",
      agentState: "working" as const,
      agentPresetId: "fast",
      agentLaunchFlags: ["--provider", "fast"],
      env: { ACME_MODE: "fast", ACME_ROUTE: "1" },
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({
      agents: { "unloaded-agent": { globalEnv: { ACME_MODE: "agent", KEEP: "1" } } },
    } as never);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0]).toMatchObject({
      agentPresetId: "fast",
      env: { ACME_MODE: "fast", ACME_ROUTE: "1", KEEP: "1" },
      agentLaunchFlags: ["--provider", "fast"],
    });
  });

  it("captures the environment a restart ran a shipped preset with (#18545)", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme-agent",
        name: "Acme",
        command: "acme",
        color: "#3366ff",
        iconId: "terminal",
        presets: [{ id: "fast", name: "Fast", env: { ACME_MODE: "updated", ACME_ADDED: "1" } }],
      },
    ]);
    getMergedPresetMock.mockReturnValue({
      id: "fast",
      name: "Fast",
      env: { ACME_MODE: "updated", ACME_ADDED: "1" },
    });
    const active = {
      ...agentPanelBase,
      launchAgentId: "acme-agent",
      agentState: "working" as const,
      agentPresetId: "fast",
      env: { ACME_MODE: "launched", ACME_DROPPED: "1" },
    };
    const start = () =>
      usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });
    const captured = () =>
      (usePanelStore.getState().panelsById["test-1"] as PtyPanelData | undefined)?.env;
    try {
      start();
      await usePanelStore.getState().restartTerminal("test-1");
      expect(mockSpawn.mock.calls[0]![0].env).toMatchObject({ ACME_MODE: "updated" });
      expect(mockSpawn.mock.calls[0]![0].env).not.toHaveProperty("ACME_DROPPED");
      expect(captured()).toEqual({ ACME_MODE: "updated", ACME_ADDED: "1" });

      // A forced resume runs on what the pane launched with, over what is new.
      mockSpawn.mockClear();
      start();
      await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "launch-id" });
      expect(mockSpawn.mock.calls[0]![0].env).toMatchObject({
        ...active.env,
        ACME_ADDED: "1",
      });
      expect(captured()).toEqual({ ...active.env, ACME_ADDED: "1" });

      // Twice over, with a variable only the launch's caller may set.
      const path = { ...active.env, PATH: "/toolchain" };
      usePanelStore.setState({
        panelsById: { [active.id]: { ...active, env: path } },
        panelIds: [active.id],
      });
      for (const resumeSessionId of ["launch-id", "launch-id-2"]) {
        mockSpawn.mockClear();
        await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId });
        expect(mockSpawn.mock.calls[0]![0].env).toMatchObject({ PATH: "/toolchain" });
        expect(captured()).toMatchObject({ PATH: "/toolchain" });
      }
    } finally {
      clearPluginAgentRegistryForTests();
    }
  });

  it("carries it across a preset fallback hop", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "blue-provider",
      agentLaunchFlags: ["--provider", "blue", ...pair],
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    const { generateAgentCommand } = await import("@shared/types");
    expect(vi.mocked(generateAgentCommand)).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      "claude",
      expect.objectContaining({ systemPromptArgs: pair, presetArgs: ["--provider", "amber"] })
    );
    expect(mockSpawn.mock.calls[0]![0].agentLaunchFlags).toEqual(["--rebuilt", ...pair]);
  });
});

/**
 * Flags the `agent.launch` caller passed verbatim have no setting to be rebuilt
 * from, so every restart path re-appends them after the settings-derived part
 * (#13046).
 */
describe("restartTerminal keeps the caller's own launch flags", () => {
  const caller = ["--effort", "high"];

  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockImplementation(
      (_entry: unknown, _agentId: unknown, options?: { systemPromptArgs?: string[] }) => [
        "--rebuilt",
        ...(options?.systemPromptArgs ?? []),
      ]
    );
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockReset();
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  afterAll(() => {
    buildAgentLaunchFlagsMock.mockReset();
    buildAgentLaunchFlagsMock.mockReturnValue([]);
  });

  it("re-appends them after the rebuild when the panel's preset has gone stale", async () => {
    const pair = ["--append-system-prompt", "Be terse"];
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "deleted-preset",
      agentLaunchFlags: ["--provider", "gone", ...pair, ...caller],
      callerLaunchFlags: caller,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.agentLaunchFlags).toEqual(["--rebuilt", ...pair, ...caller]);
    expect(usePanelStore.getState().panelsById["test-1"]).toMatchObject({
      agentLaunchFlags: ["--rebuilt", ...pair, ...caller],
      callerLaunchFlags: caller,
    });
  });

  it("keeps them last when newly-added preset args are merged in", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      args: ["--provider", "amber"],
    });
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "amber-provider",
      agentLaunchFlags: ["--persisted-flag", ...caller],
      callerLaunchFlags: caller,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].agentLaunchFlags).toEqual([
      "--persisted-flag",
      "--provider",
      "amber",
      ...caller,
    ]);
  });

  it("carries them into both the command and the flags across a preset fallback hop", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentPresetId: "blue-provider",
      agentLaunchFlags: ["--provider", "blue", ...caller],
      callerLaunchFlags: caller,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.agentLaunchFlags).toEqual(["--rebuilt", ...caller]);
    expectFreshLaunch(payload, "claude --effort high");
  });

  // A caller-only snapshot is still a captured configuration: its (empty)
  // settings-derived part is reconciled, so a now-wanted bypass is injected
  // into the fresh launch rather than skipped.
  it("reconciles the empty settings-derived part of a caller-only snapshot", async () => {
    reconcileBypassFlagsMock.mockImplementationOnce((flags: readonly string[]) => [
      ...flags,
      "--bypass",
    ]);
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentLaunchFlags: caller,
      callerLaunchFlags: caller,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(reconcileBypassFlagsMock).toHaveBeenCalledWith([]);
    expect(mockSpawn.mock.calls[0]![0].agentLaunchFlags).toEqual(["--bypass", ...caller]);
  });

  it("hands the reconcile the bypass args plugins have declared for this agent (#16374)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      agents: {},
      pluginBypassArgHistory: { claude: [["--yolo"]], other: [["--nope"]] },
    });
    reconcileBypassHistoryMock.mockClear();
    const active = { ...agentPanelBase, agentState: "working" as const };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(reconcileBypassHistoryMock).toHaveBeenCalledWith([["--yolo"]]);
  });

  it("clears caller ownership the stored flags no longer end with", async () => {
    const active = {
      ...agentPanelBase,
      agentState: "working" as const,
      agentLaunchFlags: ["--effort", "high", "--persisted-flag"],
      callerLaunchFlags: caller,
    };
    usePanelStore.setState({ panelsById: { [active.id]: active }, panelIds: [active.id] });

    await usePanelStore.getState().restartTerminal("test-1");

    const panel = usePanelStore.getState().panelsById["test-1"];
    expect(panel).toMatchObject({ agentLaunchFlags: ["--effort", "high", "--persisted-flag"] });
    expect(
      panel && "callerLaunchFlags" in panel ? panel.callerLaunchFlags : undefined
    ).toBeUndefined();
  });
});

describe("restartTerminal forced resume of an ended launch (#13226)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  const demotedCodex = {
    ...agentPanelBase,
    launchAgentId: "codex",
    title: "Codex",
    agentLaunchFlags: ["--persisted-flag"],
    // A demoted shell has its agent command cleared (#5764).
    command: undefined,
    agentState: "exited" as const,
    agentSessionId: "launch-id",
    agentResumeOffer: { agentId: "codex", sessionId: "launch-id" },
  };

  it("relaunches a demoted pane as its agent, into exactly the named conversation", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockImplementation(
      (_agent: string, sessionId: string) => `codex resume ${sessionId} -C .`
    );
    usePanelStore.setState({
      panelsById: { [demotedCodex.id]: demotedCodex },
      panelIds: [demotedCodex.id],
    });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "launch-id" });

    // The agent already quit: there is nothing live to quit and capture.
    expect(mockGracefulKill).not.toHaveBeenCalled();
    expect(mockKill).toHaveBeenCalledWith("test-1", { forRestart: true });
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBe("codex");
    expect(payload.command).toBe("codex resume launch-id -C .");
    expect(payload.agentSessionId).toBe("launch-id");

    const after = usePanelStore.getState().panelsById["test-1"];
    expect(after && isPtyPanel(after) ? after.agentState : null).toBe("working");
    expect(after && isPtyPanel(after) ? after.agentSessionId : null).toBe("launch-id");
    expect(after && isPtyPanel(after) ? after.agentResumeOffer : null).toBeUndefined();
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
  });

  it("keeps the pane's launch profile, so the conversation is found where it was filed", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue("codex resume launch-id -C .");
    const pane = { ...demotedCodex, env: { CODEX_HOME: "/profiles/work" } };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "launch-id" });

    expect(mockSpawn.mock.calls[0]![0].env).toMatchObject({ CODEX_HOME: "/profiles/work" });
    (buildResumeCommand as ReturnType<typeof vi.fn>).mockReturnValue(null);
  });

  it("abandons the resume when something new runs in the shell", async () => {
    const pane = { ...demotedCodex, detectedProcessId: "npm" };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "launch-id" });

    // `reset()` in beforeEach kills the previous test's pane; only a restart
    // kill would mean the shell was torn down.
    expect(mockKill).not.toHaveBeenCalledWith("test-1", { forRestart: true });
    expect(mockSpawn).not.toHaveBeenCalled();
    const after = usePanelStore.getState().panelsById["test-1"];
    expect(after && isPtyPanel(after) ? after.isRestarting : null).toBeFalsy();
    // Still on offer, since nothing was relaunched.
    expect(after && isPtyPanel(after) ? after.agentResumeOffer : null).toEqual(
      demotedCodex.agentResumeOffer
    );
  });

  it("refuses up front, leaving live state alone, when a job is busy in the shell", async () => {
    const pane = {
      ...demotedCodex,
      activityType: "background" as const,
      flowStatus: "paused-backpressure" as const,
    };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "launch-id" });

    expect(mockSpawn).not.toHaveBeenCalled();
    const after = usePanelStore.getState().panelsById["test-1"];
    expect(after && isPtyPanel(after) ? after.flowStatus : null).toBe("paused-backpressure");
    expect(after && isPtyPanel(after) ? after.isRestarting : null).toBeFalsy();
  });

  it("still restarts a demoted pane as a plain shell without the option", async () => {
    usePanelStore.setState({
      panelsById: { [demotedCodex.id]: demotedCodex },
      panelIds: [demotedCodex.id],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.launchAgentId).toBeUndefined();
    expect(payload.command).toBeUndefined();
  });
});

/**
 * Moving a running pane to another preset (#13746): the hop the fallback chain
 * makes, but chosen by the user, so the pane takes the preset as its own.
 */
describe("restartTerminalOnPreset", () => {
  const presets: Record<
    string,
    { id: string; name: string; color?: string; env?: Record<string, string> }
  > = {
    personal: { id: "personal", name: "Personal", env: { CODEX_HOME: "/home/me/.codex" } },
    work: { id: "work", name: "Work", color: "#3366ff", env: { CODEX_HOME: "/home/me/.codex-2" } },
    backup: { id: "backup", name: "Backup" },
  };

  beforeEach(async () => {
    // Reset first: it tears down the previous test's pane through the mocks.
    await usePanelStore.getState().reset();
    vi.clearAllMocks();
    getMergedPresetMock.mockImplementation((_agentId: string, presetId: string) =>
      presetId ? presets[presetId] : undefined
    );
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: {} });
  });

  function seed(overrides: Partial<PtyPanelData> = {}): void {
    const pane: PtyPanelData = {
      ...agentPanelBase,
      agentState: "waiting",
      title: "Claude [Personal]",
      titleMode: "custom",
      agentPresetId: "personal",
      originalPresetId: "personal",
      agentSessionId: "sess-personal",
      env: { CODEX_HOME: "/home/me/.codex", STALE_ONLY_ON_OLD: "1" },
      ...overrides,
    };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
  }

  function pane(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("pane missing");
    return panel;
  }

  it("respawns on the chosen preset's env and saves it as the launch layer", async () => {
    seed();

    const result = await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(result).toEqual({ success: true });
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.env.CODEX_HOME).toBe("/home/me/.codex-2");
    expect(payload.agentPresetId).toBe("work");
    // Replaced, never merged: a key only the old preset set must not come back
    // on a cold restore, which prefers this saved layer (#10922).
    expect(pane().env).toEqual({ CODEX_HOME: "/home/me/.codex-2" });
    expect(pane().agentPresetId).toBe("work");
    expect(pane().agentPresetColor).toBe("#3366ff");
  });

  it("lets go of a plugin's preset approval only once the person's switch took (#16324)", async () => {
    const approvals = await import("@/services/plugin/pluginPresetLaunchApprovals");
    approvals.rememberApprovedPresetLaunch("test-1", {
      agentId: "codex",
      presetId: "personal",
      source: "custom",
      content: "[]",
      fallbacks: [["backup", "approved"]],
    });
    try {
      seed();
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
      const failed = await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      expect(failed.success).toBe(false);
      // Rolled back onto the approved preset, so still held to its approval.
      expect(approvals.fallbackHopApproved("test-1", "backup", "edited")).toBe(false);

      const switched = await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      expect(switched).toEqual({ success: true });
      expect(approvals.fallbackHopApproved("test-1", "backup", "edited")).toBe(true);
    } finally {
      approvals.forgetApprovedPresetLaunch("test-1");
    }
  });

  it("starts a new conversation: no session id survives into the new home", async () => {
    seed();

    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    const launched = mockSpawn.mock.calls[0]![0].agentSessionId;
    expect(launched).toMatch(/^[0-9a-f-]{36}$/);
    expect(pane().agentSessionId).toBe(launched);
    expect(mockSpawn.mock.calls[0]![0].command).toContain(launched);
    expect(pane().command).not.toContain(launched);
    // Neither an exact resume nor resume-latest is ever built for this respawn.
    expect(vi.mocked(buildResumeCommand)).not.toHaveBeenCalled();
    expect(vi.mocked(buildResumeLatestCommand)).not.toHaveBeenCalled();
  });

  it("drops a caller's own resume selector, keeping the rest of its flags", async () => {
    // `--continue` would reopen whatever conversation the new home has last,
    // when the confirm promised a new one.
    seed({
      agentLaunchFlags: ["--persisted-flag", "--continue", "--verbose"],
      callerLaunchFlags: ["--continue", "--verbose"],
    });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().callerLaunchFlags).toEqual(["--verbose"]);
    expect(pane().agentLaunchFlags).not.toContain("--continue");
    expect(mockSpawn.mock.calls[0]![0].command).not.toContain("--continue");
  });

  it("hands the kept caller flags to both builders, so an Auto group or mode they carry isn't doubled (#18330)", async () => {
    seed({
      agentLaunchFlags: ["--persisted-flag", "--continue", "--mode", "plan"],
      callerLaunchFlags: ["--continue", "--mode", "plan"],
    });
    const { generateAgentCommand } = await import("@shared/types");

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    const kept = ["--mode", "plan"];
    expect(vi.mocked(generateAgentCommand).mock.calls.at(-1)![3]).toMatchObject({
      callerArgs: kept,
    });
    expect(buildAgentLaunchFlagsMock.mock.calls.at(-1)![2]).toMatchObject({ callerArgs: kept });
  });

  it("respawns a multi-word preset element as one argument in both the command and its launch flags (#15638)", async () => {
    const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
    const { generateAgentCommand } = await import("@shared/types");
    vi.mocked(generateAgentCommand).mockImplementationOnce(actual.generateAgentCommand);
    buildAgentLaunchFlagsMock.mockImplementationOnce(actual.buildAgentLaunchFlags);
    getMergedPresetMock.mockImplementation((_agentId: string, presetId: string) =>
      presetId === "prompted"
        ? { id: "prompted", name: "Prompted", args: ["--system-prompt", "two words"] }
        : presets[presetId]
    );
    seed();

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "prompted");

    const payload = mockSpawn.mock.calls[0]![0];
    const baseCommand = vi.mocked(generateAgentCommand).mock.calls[0]![0];
    expect(payload.command).toContain("--system-prompt 'two words'");
    expect(payload.agentLaunchFlags).toEqual(["--system-prompt", "two words"]);
    expect(pane().agentLaunchFlags).toEqual(["--system-prompt", "two words"]);
    expectFreshLaunch(
      payload,
      actual.buildLaunchCommandFromFlags(baseCommand, "claude", payload.agentLaunchFlags)
    );
  });

  it("leaves a fallback hop's caller flags exactly as they were", async () => {
    seed({
      agentLaunchFlags: ["--persisted-flag", "--continue"],
      callerLaunchFlags: ["--continue"],
    });

    await usePanelStore.getState().activateFallbackPreset("test-1", "work", "personal");

    expect(pane().callerLaunchFlags).toEqual(["--continue"]);
  });

  it("makes the chosen preset the pane's own when it was on a fallback", async () => {
    seed({
      agentPresetId: "backup",
      originalPresetId: "personal",
      isUsingFallback: true,
      fallbackChainIndex: 1,
    });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().isUsingFallback).toBeFalsy();
    expect(pane().fallbackChainIndex).toBeUndefined();
    expect(pane().originalPresetId).toBe("work");
    expect(mockSpawn.mock.calls[0]![0].originalAgentPresetId).toBe("work");
  });

  it("moves a title that is still the launch stamp to the new preset", async () => {
    seed();

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().title).toBe("Claude [Work]");
    expect(pane().titleMode).toBe("custom");
    expect(mockSpawn.mock.calls[0]![0].title).toBe("Claude [Work]");
  });

  it("recognises the original preset's stamp on a pane that fell back", async () => {
    seed({
      agentPresetId: "backup",
      originalPresetId: "personal",
      isUsingFallback: true,
      fallbackChainIndex: 1,
    });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().title).toBe("Claude [Work]");
  });

  it("keeps a user's rename", async () => {
    seed({ title: "Claude [Personal]", titleMode: "user" });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().title).toBe("Claude [Personal]");
    expect(pane().titleMode).toBe("user");
  });

  it("keeps a caller-supplied name", async () => {
    seed({ title: "Review API", titleMode: "custom" });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(pane().title).toBe("Review API");
  });

  describe("on a model only the runtime catalog lists (#16783)", () => {
    const codexPane = (overrides: Partial<PtyPanelData> = {}) =>
      seed({
        launchAgentId: "codex",
        agentModelId: "gpt-5.5",
        title: "Codex (GPT-5.5) [Personal]",
        ...overrides,
      });
    const catalog = (models: Array<{ id: string; name: string; shortLabel: string }>) => ({
      agentId: "codex",
      models,
      contextWindow: null,
      source: "remote",
    });

    beforeEach(() => {
      getResolvedModelListMock.mockResolvedValue(
        catalog([{ id: "gpt-5.5", name: "GPT-5.5 (Codex)", shortLabel: "GPT-5.5" }])
      );
    });

    it("moves the model-named stamp to the new preset", async () => {
      codexPane();

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(getResolvedModelListMock).toHaveBeenCalledWith("codex");
      expect(pane().title).toBe("Codex (GPT-5.5) [Work]");
      expect(mockSpawn.mock.calls[0]![0].title).toBe("Codex (GPT-5.5) [Work]");
    });

    it("reads the catalog before tearing the pane down", async () => {
      codexPane();
      let answer: (value: unknown) => void = () => {};
      let started: () => void = () => {};
      const readStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      getResolvedModelListMock.mockImplementation(() => {
        started();
        return new Promise((resolve) => {
          answer = resolve;
        });
      });

      const switching = usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      await readStarted;
      // Every other await the switch makes is already settled, so a teardown
      // that didn't wait for the catalog would run in these turns.
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockGracefulKill).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
      answer(catalog([{ id: "gpt-5.5", name: "GPT-5.5", shortLabel: "GPT-5.5" }]));
      await switching;
      expect(pane().title).toBe("Codex (GPT-5.5) [Work]");
    });

    it("recognises the bare-name stamp a launch that couldn't name the model carried", async () => {
      codexPane({ title: "Codex [Personal]" });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe("Codex (GPT-5.5) [Work]");
    });

    it.each([
      ["the bare name detection reset it to", "Codex"],
      ["the model-named launch title", "Codex (GPT-5.5)"],
    ])("stamps a preset-free pane titled %s", async (_label, title) => {
      codexPane({
        title,
        titleMode: undefined,
        agentPresetId: undefined,
        originalPresetId: undefined,
      });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe("Codex (GPT-5.5) [Work]");
      expect(pane().titleMode).toBe("custom");
    });

    it.each([
      ["a model-named stamp", "Codex (GPT-5.5) [Personal]"],
      ["a bare-name stamp", "Codex [Personal]"],
    ])(
      "falls back to the bare agent name from %s when the catalog no longer lists the model",
      async (_label, title) => {
        codexPane({ title });
        getResolvedModelListMock.mockResolvedValue(
          catalog([{ id: "gpt-6", name: "GPT-6", shortLabel: "GPT-6" }])
        );

        await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

        expect(pane().title).toBe("Codex [Work]");
        expect(pane().agentPresetId).toBe("work");
      }
    );

    it("keeps a caller-supplied name, and a duplicate's decorated title", async () => {
      codexPane({ title: "Review API", titleMode: "custom" });
      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      expect(pane().title).toBe("Review API");

      codexPane({
        title: "Codex (GPT-5.5) (copy)",
        titleMode: undefined,
        agentPresetId: undefined,
        originalPresetId: undefined,
      });
      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      expect(pane().title).toBe("Codex (GPT-5.5) (copy)");
    });

    it("keeps a caller's name shaped like a bare stamp on a bundled model's pane", async () => {
      seed({ agentModelId: "opus", title: "Claude [Personal]", titleMode: "custom" });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe("Claude [Personal]");
    });

    it("keeps a user's rename", async () => {
      codexPane({ title: "Codex (GPT-5.5) [Personal]", titleMode: "user" });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe("Codex (GPT-5.5) [Personal]");
      expect(pane().titleMode).toBe("user");
    });

    it("names the model when the rename is cleared before the spawn", async () => {
      codexPane({ title: "My Codex", titleMode: "user" });
      let finishKill: () => void = () => {};
      let killStarted: () => void = () => {};
      const killing = new Promise<void>((resolve) => {
        killStarted = resolve;
      });
      mockKill.mockImplementationOnce(() => {
        killStarted();
        return new Promise<void>((resolve) => {
          finishKill = resolve;
        });
      });

      const switching = usePanelStore.getState().restartTerminalOnPreset("test-1", "work");
      await killing;
      // What clearing a rename leaves: the identity default, unlocked.
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "test-1": { ...pane(), title: getAgentDisplayTitle("codex"), titleMode: "default" },
        },
      }));
      finishKill();
      await switching;

      expect(pane().title).toBe("Codex (GPT-5.5) [Work]");
      expect(mockSpawn.mock.calls[0]![0].title).toBe("Codex (GPT-5.5) [Work]");
    });

    it("keeps a caller's name shaped like a stamp with another label while the catalog names the model", async () => {
      codexPane({ title: "Codex (Audit) [Personal]", titleMode: "custom" });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe("Codex (Audit) [Personal]");
    });

    it("stamps a bundled model's preset-free pane that detection reset to the bare name", async () => {
      seed({
        agentModelId: "opus",
        title: getAgentDisplayTitle("claude"),
        titleMode: undefined,
        agentPresetId: undefined,
        originalPresetId: undefined,
      });

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

      expect(pane().title).toBe(`${getAgentDisplayTitle("claude", "opus")} [Work]`);
      expect(getResolvedModelListMock).not.toHaveBeenCalled();
    });

    it("doesn't read the catalog for a fallback hop, which keeps the title", async () => {
      codexPane();

      await usePanelStore.getState().activateFallbackPreset("test-1", "work", "personal");

      expect(pane().isUsingFallback).toBe(true);
      expect(pane().title).toBe("Codex (GPT-5.5) [Personal]");
      expect(getResolvedModelListMock).not.toHaveBeenCalled();
    });
  });

  it("puts the old preset back, persisted, when the respawn fails", async () => {
    seed();
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

    const result = await usePanelStore.getState().restartTerminalOnPreset("test-1", "work");

    expect(result.success).toBe(false);
    expect(pane().agentPresetId).toBe("personal");
    expect(pane().env).toEqual({ CODEX_HOME: "/home/me/.codex", STALE_ONLY_ON_OLD: "1" });
    expect(pane().title).toBe("Claude [Personal]");
    expect(pane().isRestarting).toBe(false);
    expect(pane().restartError?.context?.phase).toBe("preset-switch");
    // The destination's id may be in use there, if only the answer was lost.
    const destinationId = mockSpawn.mock.calls[0]![0].agentSessionId;
    expect(destinationId).toBeDefined();
    expect(pane().agentSessionId).toBeDefined();
    expect(pane().agentSessionId).not.toBe(destinationId);
  });

  it("refuses an unknown preset without touching the process", async () => {
    seed();

    const result = await usePanelStore.getState().restartTerminalOnPreset("test-1", "gone");

    expect(result.success).toBe(false);
    expect(mockKill).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(pane().agentPresetId).toBe("personal");
  });

  it("saves the hopped preset's env on a fallback hop too", async () => {
    // Same gap as the switch: a hop that left the saved layer alone came back
    // on the failed preset's env after a relaunch.
    seed();

    await usePanelStore.getState().activateFallbackPreset("test-1", "work", "personal");

    expect(pane().env).toEqual({ CODEX_HOME: "/home/me/.codex-2" });
    expect(pane().isUsingFallback).toBe(true);
    expect(pane().originalPresetId).toBe("personal");
    // A hop keeps the title: the fallback indicator says what it's running on.
    expect(pane().title).toBe("Claude [Personal]");
  });
  describe("keeping the conversation (#16045)", () => {
    async function resumeBuilds(): Promise<void> {
      const { buildResumeCommand } = await import("@shared/types");
      vi.mocked(buildResumeCommand).mockImplementation(
        (_agentId: string, sessionId: string) => `claude --resume ${sessionId}`
      );
    }

    it("reopens the conversation the teardown captured, on the new preset's env", async () => {
      seed({ command: "claude --persisted-flag" });
      await resumeBuilds();
      mockGracefulKill.mockResolvedValueOnce("sess-captured");

      const result = await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(result).toEqual({ success: true, resumedSessionId: "sess-captured" });
      expect(mockGracefulKill).toHaveBeenCalledWith("test-1", { forRestart: true });
      expect(mockKill).not.toHaveBeenCalled();
      const payload = mockSpawn.mock.calls[0]![0];
      expect(payload.command).toBe("claude --resume sess-captured");
      expect(payload.agentSessionId).toBe("sess-captured");
      expect(payload.env.CODEX_HOME).toBe("/home/me/.codex-2");
      expect(pane().agentSessionId).toBe("sess-captured");
      expect(pane().env).toEqual({ CODEX_HOME: "/home/me/.codex-2" });
      // The resume is transient: a later plain restart rebuilds from the fresh command.
      expect(pane().command).not.toContain("--resume");
      expect(pane().presetSwitchResume).toMatchObject({
        agentId: "claude",
        sessionId: "sess-captured",
        target: { kind: "preset", presetId: "work" },
        prior: {
          agentPresetId: "personal",
          env: { CODEX_HOME: "/home/me/.codex", STALE_ONLY_ON_OLD: "1" },
          cwd: "/some/path",
        },
      });
    });

    it("leaves a plugin recipe's settings behind with its env, and puts both back (#18546)", async () => {
      const env = { ACME_KEY: "${settings:apiKey}" };
      const settingsRecipe = { recipeId: "acme.provider", envNames: ["ACME_KEY"] };
      seed({ env, settingsRecipe });
      await resumeBuilds();
      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });
      expect(mockSpawn.mock.calls[0]![0].settingsRecipe).toBeUndefined();
      expect(pane().settingsRecipe).toBeUndefined();
      // "Back" reopens on the recipe's env.
      expect(pane().presetSwitchResume?.prior).toMatchObject({ env, settingsRecipe });

      seed({ env, settingsRecipe });
      mockSpawn.mockRejectedValueOnce(new Error("no pty"));
      const failed = await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });
      expect(failed.success).toBe(false);
      expect(pane()).toMatchObject({ env, settingsRecipe });
    });

    it("falls back to the pane's own id when the capture came from another agent", async () => {
      seed({ detectedAgentId: "codex" });
      await resumeBuilds();
      mockGracefulKill.mockResolvedValueOnce("codex-thread-id");

      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --resume sess-personal");
    });

    it("starts nothing when no id turns up, rather than a new conversation", async () => {
      seed({ agentSessionId: undefined });
      await resumeBuilds();

      const result = await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(result.success).toBe(false);
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(pane().agentPresetId).toBe("personal");
      expect(pane().presetSwitchResume).toBeUndefined();
      expect(pane().restartError?.context?.phase).toBe("preset-switch");
    });

    it("refuses an agent whose refusal it can't recognise before touching the process", async () => {
      seed({ launchAgentId: "gemini" });

      const result = await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(result.success).toBe(false);
      expect(mockGracefulKill).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(pane().agentPresetId).toBe("personal");
    });

    it("starts Claude where the conversation began", async () => {
      seed({ conversationCwd: "/where/it/began" });
      await resumeBuilds();

      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(mockSpawn.mock.calls[0]![0].cwd).toBe("/where/it/began");
      expect(pane().cwd).toBe("/where/it/began");
      expect(pane().conversationCwd).toBeUndefined();
    });

    it("keeps the run's first prompt, which a new conversation drops", async () => {
      const firstPrompt = { via: "launch" as const, text: "fix the build", at: 1 };
      seed({ firstPrompt });
      await resumeBuilds();

      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(pane().firstPrompt).toEqual(firstPrompt);
      expect(mockSpawn.mock.calls[0]![0].hasFirstPrompt).toBe(true);
    });

    it("keeps the captured id through a failed spawn, with nothing left to watch", async () => {
      seed();
      await resumeBuilds();
      mockGracefulKill.mockResolvedValueOnce("sess-captured");
      mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

      const result = await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      expect(result.success).toBe(false);
      expect(pane().agentPresetId).toBe("personal");
      expect(pane().agentSessionId).toBe("sess-captured");
      expect(pane().presetSwitchResume).toBeUndefined();
    });

    it("never lets a resume selector in the new preset's flags pick the conversation", async () => {
      buildAgentLaunchFlagsMock.mockReturnValue(["--verbose", "--continue"]);
      seed();
      await resumeBuilds();

      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

      const { buildResumeCommand } = await import("@shared/types");
      const flags = vi.mocked(buildResumeCommand).mock.calls[0]![2];
      expect(flags).toContain("--verbose");
      expect(flags).not.toContain("--continue");
    });

    it("puts the folder back with the conversation when the spawn fails", async () => {
      // Codex reopens anywhere, so the launch moves to the filed folder and the
      // origin is recorded; a failure must undo both or the id is misfiled.
      const { setWorktreePathIndexAccessor } = await import("@/store/storeAccessors");
      setWorktreePathIndexAccessor(
        () =>
          new Map([
            ["wt-a", "/repo/.worktrees/a"],
            ["wt-b", "/repo/.worktrees/b"],
          ])
      );
      try {
        seed({ launchAgentId: "codex", cwd: "/repo/.worktrees/a", worktreeId: "wt-b" });
        await resumeBuilds();
        mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

        await usePanelStore
          .getState()
          .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

        expect(mockSpawn.mock.calls[0]![0].cwd).toBe("/repo/.worktrees/b");
        expect(pane().cwd).toBe("/repo/.worktrees/a");
        expect(pane().conversationCwd).toBeUndefined();
      } finally {
        setWorktreePathIndexAccessor(() => null);
      }
    });

    it("files the conversation against a folder a move set while the spawn failed", async () => {
      const { setWorktreePathIndexAccessor } = await import("@/store/storeAccessors");
      setWorktreePathIndexAccessor(
        () =>
          new Map([
            ["wt-a", "/repo/.worktrees/a"],
            ["wt-b", "/repo/.worktrees/b"],
          ])
      );
      try {
        seed({ launchAgentId: "codex", cwd: "/repo/.worktrees/a", worktreeId: "wt-b" });
        await resumeBuilds();
        mockSpawn.mockImplementationOnce(async () => {
          // What a live move writes while the spawn is out.
          const moved = pane();
          usePanelStore.setState({
            panelsById: {
              "test-1": { ...moved, cwd: "/elsewhere", conversationCwd: "/repo/.worktrees/a" },
            },
          });
          throw new Error("spawn failed");
        });

        await usePanelStore
          .getState()
          .restartTerminalOnPreset("test-1", "work", { keepConversation: true });

        expect(pane().cwd).toBe("/elsewhere");
        expect(pane().conversationCwd).toBe("/repo/.worktrees/a");
      } finally {
        setWorktreePathIndexAccessor(() => null);
      }
    });

    it("drops the switch's watch on the next restart", async () => {
      seed();
      await resumeBuilds();
      await usePanelStore
        .getState()
        .restartTerminalOnPreset("test-1", "work", { keepConversation: true });
      expect(pane().presetSwitchResume).toBeDefined();

      await usePanelStore.getState().restartTerminal("test-1");

      expect(pane().presetSwitchResume).toBeUndefined();
    });

    it("asks for the conversation on a fallback hop when the caller does", async () => {
      seed();
      await resumeBuilds();

      const result = await usePanelStore
        .getState()
        .activateFallbackPreset("test-1", "work", "personal", { keepConversation: true });

      expect(result.resumedSessionId).toBe("sess-personal");
      expect(pane().isUsingFallback).toBe(true);
      expect(pane().agentSessionId).toBe("sess-personal");
    });
  });
});

describe("restartTerminalOnOwnFallbackStep (#17917)", () => {
  type Preset = { id: string; name: string; fallbacks?: string[]; args?: string[] };
  const custom: Preset[] = [
    { id: "personal", name: "Personal", fallbacks: ["work", "backup"] },
    { id: "work", name: "Work", fallbacks: ["other"] },
    { id: "backup", name: "Backup" },
    { id: "other", name: "Other" },
  ];
  let mirror: Preset[] = custom;
  let mirrorAgent: Record<string, unknown> = {};
  let mirrorGlobalSkip = false;

  async function savedPresets(presets: Preset[]): Promise<void> {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({
      agents: { claude: { customPresets: presets } },
    } as never);
  }

  beforeEach(async () => {
    await usePanelStore.getState().reset();
    vi.clearAllMocks();
    projectPresetsByAgent.current = {};
    mirror = custom;
    const { setAgentSettingsEntryAccessor, setGlobalSkipPermissionsAccessor } =
      await import("@/store/storeAccessors");
    setAgentSettingsEntryAccessor(() => ({ customPresets: mirror, ...mirrorAgent }) as never);
    mirrorAgent = {};
    mirrorGlobalSkip = false;
    setGlobalSkipPermissionsAccessor(() => mirrorGlobalSkip);
    getMergedPresetMock.mockImplementation(
      (_agentId: string, presetId: string, customPresets?: Preset[]) =>
        [...(customPresets ?? custom), ...(projectPresetsByAgent.current.claude ?? [])].find(
          (preset) => (preset as Preset).id === presetId
        )
    );
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    await savedPresets(custom);
  });

  function seed(overrides: Partial<PtyPanelData> = {}): void {
    const pane: PtyPanelData = {
      ...agentPanelBase,
      agentState: "waiting",
      agentPresetId: "personal",
      originalPresetId: "personal",
      ...overrides,
    };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
  }

  function pane(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("pane missing");
    return panel;
  }

  const move = (presetId: string) =>
    usePanelStore.getState().restartTerminalOnOwnFallbackStep("test-1", presetId);

  it("hops to the next step as a usage-limit hop would, keeping the root and the account", async () => {
    seed({ agentAccountId: "acct-2", env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-2" } });

    expect(await move("work")).toEqual({ success: true });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0]![0].agentPresetId).toBe("work");
    expect(pane()).toMatchObject({
      agentPresetId: "work",
      originalPresetId: "personal",
      fallbackChainIndex: 1,
      isUsingFallback: true,
    });
  });

  it("walks one chain across moves, never the chain of the preset it landed on", async () => {
    seed();
    await move("work");

    // `work`'s own chain names `other`: a move there asks, and changes nothing.
    const before = pane();
    expect(await move("other")).toEqual({ success: false, needsConfirmation: true });
    expect(pane()).toEqual(before);
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    expect(await move("backup")).toEqual({ success: true });
    expect(pane()).toMatchObject({
      agentPresetId: "backup",
      originalPresetId: "personal",
      fallbackChainIndex: 2,
    });
  });

  it("touches nothing for a preset that isn't the next step", async () => {
    const { markTerminalRestarting } = await import("@/store/restartExitSuppression");
    seed();
    const before = pane();

    expect(await move("backup")).toEqual({ success: false, needsConfirmation: true });

    expect(pane()).toEqual(before);
    expect(vi.mocked(markTerminalRestarting)).not.toHaveBeenCalled();
    expect(mockKill).not.toHaveBeenCalled();
    expect(mockGracefulKill).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("never follows a project preset's chain", async () => {
    projectPresetsByAgent.current = {
      claude: [{ id: "team", name: "Team", fallbacks: ["backup"] }],
    };
    seed({ agentPresetId: "team", originalPresetId: "team" });

    expect(await move("backup")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("asks, having claimed nothing, when the saved chain moved on before the launch read it", async () => {
    const { markTerminalRestarting } = await import("@/store/restartExitSuppression");
    seed({ restartError: { message: "earlier", timestamp: 1, recoverable: true } });
    const before = pane();
    await savedPresets([{ ...custom[0]!, fallbacks: ["backup"] }, ...custom.slice(1)]);

    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });

    // No claim was ever held, so no exit could have been swallowed meanwhile.
    expect(vi.mocked(markTerminalRestarting)).not.toHaveBeenCalled();
    expect(mockKill).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(pane()).toEqual(before);
  });

  it("asks when this view heard of a change the launch's read came back without", async () => {
    seed();
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockImplementation(async () => {
      mirror = [{ ...custom[0]!, fallbacks: ["backup"] }, ...custom.slice(1)];
      return { agents: { claude: { customPresets: custom } } } as never;
    });

    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("asks when a usage-limit hop moved the pane on while the launch's inputs were read", async () => {
    seed();
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockImplementation(async () => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "test-1": {
            ...state.panelsById["test-1"]!,
            agentPresetId: "work",
            fallbackChainIndex: 1,
          } as PtyPanelData,
        },
      }));
      return { agents: { claude: { customPresets: custom } } } as never;
    });

    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(pane()).toMatchObject({ agentPresetId: "work", fallbackChainIndex: 1 });
  });

  it("asks when the pane it was asked about was replaced, or relaunched, during the read", async () => {
    seed({ startedAt: 1_000 });
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockImplementation(async () => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "test-1": { ...state.panelsById["test-1"]!, startedAt: 2_000 } as PtyPanelData,
        },
      }));
      return { agents: { claude: { customPresets: custom } } } as never;
    });

    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("asks for a pane an exit sent to Trash", async () => {
    seed({ location: "trash" });
    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("asks when this view heard of an edit to the step's own launch during the read", async () => {
    seed();
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockImplementation(async () => {
      mirror = custom.map((preset) =>
        preset.id === "work" ? { ...preset, args: ["--skip-prompts"] } : preset
      );
      return { agents: { claude: { customPresets: custom } } } as never;
    });

    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ["the agent's own", () => (mirrorAgent = { dangerousMode: "off" })],
    ["every agent's", () => (mirrorGlobalSkip = true)],
  ])(
    "asks when this view heard %s permission setting change during the read",
    async (_label, change) => {
      seed();
      // Agreeing with the launch's read until the change lands.
      mirrorAgent = { dangerousMode: "on" };
      const { agentSettingsClient } = await import("@/clients");
      vi.mocked(agentSettingsClient.get).mockImplementation(async () => {
        change();
        return {
          agents: { claude: { customPresets: custom, dangerousMode: "on" } },
          globalSkipPermissions: false,
        } as never;
      });

      expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
      expect(mockSpawn).not.toHaveBeenCalled();
    }
  );

  it("starts a new conversation, as the owned move does: a caller's resume selector stays behind", async () => {
    seed({
      agentLaunchFlags: ["--persisted-flag", "--continue", "--verbose"],
      callerLaunchFlags: ["--continue", "--verbose"],
    });

    await move("work");

    expect(pane().callerLaunchFlags).toEqual(["--verbose"]);
    expect(mockSpawn.mock.calls[0]![0].command).not.toContain("--continue");
  });

  it("starts nothing once the call's deadline has passed", async () => {
    const { markTerminalRestarting } = await import("@/store/restartExitSuppression");
    seed();

    const result = await usePanelStore
      .getState()
      .restartTerminalOnOwnFallbackStep("test-1", "work", { deadlineAt: Date.now() - 1 });

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("deadline") });
    expect(result.admitted).toBeUndefined();
    expect(vi.mocked(markTerminalRestarting)).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("says a hop that claimed the pane and then failed was admitted, and rolls it back", async () => {
    seed();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

    const result = await move("work");

    expect(result).toMatchObject({ success: false, admitted: true });
    expect(pane()).toMatchObject({ agentPresetId: "personal", originalPresetId: "personal" });
    expect(pane().fallbackChainIndex).toBeUndefined();
  });

  it("leaves a pane that is already restarting alone", async () => {
    const { isTerminalRestarting } = await import("@/store/restartExitSuppression");
    seed({ isRestarting: true });
    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });

    seed();
    vi.mocked(isTerminalRestarting).mockReturnValueOnce(true);
    expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("asks for a step whose content a plugin's launch approval no longer covers (#16324)", async () => {
    const approvals = await import("@/services/plugin/pluginPresetLaunchApprovals");
    approvals.rememberApprovedPresetLaunch("test-1", {
      agentId: "claude",
      presetId: "personal",
      source: "custom",
      content: "[]",
      fallbacks: [["work", "approved before an edit"]],
    });
    try {
      seed();
      expect(await move("work")).toEqual({ success: false, needsConfirmation: true });
      expect(mockSpawn).not.toHaveBeenCalled();
    } finally {
      approvals.forgetApprovedPresetLaunch("test-1");
    }
  });
});

describe("accounts on restart and switch (#16040)", () => {
  const presets: Record<string, { id: string; name: string; env?: Record<string, string> }> = {
    zai: { id: "zai", name: "Z.ai", env: { ANTHROPIC_BASE_URL: "https://api.z.ai" } },
    legacy: { id: "legacy", name: "Legacy", env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-legacy" } },
  };
  const COMPANY = "/home/me/.claude-company";
  const PERSONAL = "/home/me/.claude-personal";

  beforeEach(async () => {
    await usePanelStore.getState().reset();
    vi.clearAllMocks();
    getMergedPresetMock.mockImplementation((_agentId: string, presetId: string) =>
      presetId ? presets[presetId] : undefined
    );
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: {} });
  });

  function seed(overrides: Partial<PtyPanelData> = {}): void {
    const pane: PtyPanelData = {
      ...agentPanelBase,
      agentState: "waiting",
      agentPresetId: "zai",
      originalPresetId: "zai",
      agentSessionId: "sess-1",
      agentAccountId: "company",
      env: { ANTHROPIC_BASE_URL: "https://api.z.ai", CLAUDE_CONFIG_DIR: COMPANY },
      ...overrides,
    };
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
  }

  function pane(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("pane missing");
    return panel;
  }

  it("keeps the pane's own account on a plain restart, whatever its preset now sets", async () => {
    seed({ agentPresetId: "legacy", originalPresetId: "legacy" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(COMPANY);
    // Named to the host too, so the session the run captures names it (#18191).
    expect(mockSpawn.mock.calls[0]![0].agentAccountId).toBe("company");
    expect(pane().agentAccountId).toBe("company");
  });

  describe("when the pane's env lost its account's folder (#18598)", () => {
    const withoutFolder = { env: { ANTHROPIC_BASE_URL: "https://api.z.ai" } };

    async function saveCompanyAccount(): Promise<void> {
      const { agentSettingsClient } = await import("@/clients");
      vi.mocked(agentSettingsClient.get).mockResolvedValue({
        agents: {
          claude: {
            accounts: [{ id: "company", name: "Company", configDir: COMPANY }],
          },
        },
      });
    }

    it("restarts in the folder the account has in the settings, and keeps it on the pane", async () => {
      await saveCompanyAccount();
      seed(withoutFolder);

      await usePanelStore.getState().restartTerminal("test-1");

      expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(COMPANY);
      expect(mockSpawn.mock.calls[0]![0].agentAccountId).toBe("company");
      expect(pane().env).toEqual({
        ...withoutFolder.env,
        CLAUDE_CONFIG_DIR: COMPANY,
      });
    });

    it("refuses a restart before the kill when the account is gone, naming it", async () => {
      seed(withoutFolder);

      await usePanelStore.getState().restartTerminal("test-1");

      const { terminalClient } = await import("@/clients");
      expect(terminalClient.gracefulKill).not.toHaveBeenCalled();
      expect(terminalClient.kill).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(pane().restartError?.message).toContain('"company"');
      expect(pane().isRestarting).toBe(false);
      expect(pane().agentSessionId).toBe("sess-1");
    });

    it("switches preset in the folder the account has in the settings", async () => {
      await saveCompanyAccount();
      seed(withoutFolder);

      await usePanelStore.getState().restartTerminalOnPreset("test-1", "legacy");

      expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(COMPANY);
      expect(mockSpawn.mock.calls[0]![0].agentAccountId).toBe("company");
    });

    it("refuses a preset switch the same way, but still moves to a chosen account", async () => {
      seed(withoutFolder);

      const switched = await usePanelStore.getState().restartTerminalOnPreset("test-1", "legacy");
      expect(switched.success).toBe(false);
      const { terminalClient } = await import("@/clients");
      expect(terminalClient.gracefulKill).not.toHaveBeenCalled();
      expect(terminalClient.kill).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();

      const moved = await usePanelStore.getState().restartTerminalOnAccount("test-1", {
        id: "personal",
        envVar: "CLAUDE_CONFIG_DIR",
        configDir: PERSONAL,
      });
      expect(moved).toEqual({ success: true });
      expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(PERSONAL);
    });
  });

  it("keeps the pane's account across a preset switch", async () => {
    seed();

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "legacy");

    expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(COMPANY);
    expect(mockSpawn.mock.calls[0]![0].agentAccountId).toBe("company");
    expect(pane().env).toEqual({ CLAUDE_CONFIG_DIR: COMPANY });
    expect(pane().agentAccountId).toBe("company");
  });

  it("switches only the account: same preset, a new conversation, the folder saved for restore", async () => {
    seed({
      title: "Claude [Z.ai]",
      titleMode: "custom",
      agentLaunchFlags: ["--persisted-flag", "--continue", "--verbose"],
      callerLaunchFlags: ["--continue", "--verbose"],
    });

    const result = await usePanelStore.getState().restartTerminalOnAccount("test-1", {
      id: "personal",
      envVar: "CLAUDE_CONFIG_DIR",
      configDir: PERSONAL,
    });

    expect(result).toEqual({ success: true });
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.env.CLAUDE_CONFIG_DIR).toBe(PERSONAL);
    expect(payload.env.ANTHROPIC_BASE_URL).toBe("https://api.z.ai");
    expect(payload.agentPresetId).toBe("zai");
    expect(payload.agentAccountId).toBe("personal");
    expect(payload.agentSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(pane()).toMatchObject({
      agentAccountId: "personal",
      agentPresetId: "zai",
      originalPresetId: "zai",
      title: "Claude [Z.ai]",
      env: { ANTHROPIC_BASE_URL: "https://api.z.ai", CLAUDE_CONFIG_DIR: PERSONAL },
    });
    expect(pane().agentSessionId).toBe(payload.agentSessionId);
    // A caller's own resume selector would reopen the new folder's latest conversation.
    expect(pane().callerLaunchFlags).toEqual(["--verbose"]);
    expect(payload.command).not.toContain("--continue");
  });

  it("moves a pane back to the default login, leaving the variable to its preset", async () => {
    seed({ agentPresetId: "legacy", originalPresetId: "legacy" });

    await usePanelStore.getState().restartTerminalOnAccount("test-1", null);

    expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe("/home/me/.claude-legacy");
    expect(mockSpawn.mock.calls[0]![0].agentAccountId).toBeUndefined();
    expect(pane().agentAccountId).toBeUndefined();
    expect(pane().env).toEqual({ CLAUDE_CONFIG_DIR: "/home/me/.claude-legacy" });
  });

  it("refuses to switch a pane whose preset can't be found, before touching the process", async () => {
    seed({ agentPresetId: "still-loading", originalPresetId: "still-loading" });

    const result = await usePanelStore.getState().restartTerminalOnAccount("test-1", {
      id: "personal",
      envVar: "CLAUDE_CONFIG_DIR",
      configDir: PERSONAL,
    });

    expect(result.success).toBe(false);
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(pane().agentPresetId).toBe("still-loading");
    expect(pane().agentAccountId).toBe("company");
  });

  it("switches the account of a pane with no preset", async () => {
    seed({ agentPresetId: undefined, originalPresetId: undefined, env: undefined });

    const result = await usePanelStore.getState().restartTerminalOnAccount("test-1", {
      id: "personal",
      envVar: "CLAUDE_CONFIG_DIR",
      configDir: PERSONAL,
    });

    expect(result).toEqual({ success: true });
    expect(mockSpawn.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(PERSONAL);
    expect(pane().agentPresetId).toBeUndefined();
  });

  it("puts the old account back, persisted, when the respawn fails", async () => {
    seed();
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

    const result = await usePanelStore.getState().restartTerminalOnAccount("test-1", {
      id: "personal",
      envVar: "CLAUDE_CONFIG_DIR",
      configDir: PERSONAL,
    });

    expect(result.success).toBe(false);
    expect(pane().agentAccountId).toBe("company");
    expect(pane().env?.CLAUDE_CONFIG_DIR).toBe(COMPANY);
    expect(pane().restartError?.context?.phase).toBe("account-switch");
  });

  it.each([
    ["account", true],
    ["preset", true],
    ["account", false],
    ["preset", false],
    ["fallback", true],
  ] as const)(
    "retries a failed %s switch under its own id once the old run is known gone (%s) (#18552)",
    async (kind, tornDown) => {
      const { buildResumeCommand } = await import("@shared/types");
      seed();
      if (!tornDown) mockKill.mockRejectedValueOnce(new Error("disconnected"));
      mockSpawn.mockRejectedValueOnce(new Error("the answer was lost"));
      const store = usePanelStore.getState();
      if (kind === "preset") await store.restartTerminalOnPreset("test-1", "legacy");
      else if (kind === "fallback") await store.activateFallbackPreset("test-1", "legacy", "zai");
      else {
        await store.restartTerminalOnAccount("test-1", {
          id: "personal",
          envVar: "CLAUDE_CONFIG_DIR",
          configDir: PERSONAL,
        });
      }
      const destinationId = mockSpawn.mock.calls[0]![0].agentSessionId;
      const ownId = pane().agentSessionId;
      expect(ownId).toBeDefined();
      expect(ownId).not.toBe(destinationId);

      vi.mocked(buildResumeCommand).mockClear();
      mockGracefulKill.mockResolvedValueOnce("still-running");
      await usePanelStore.getState().restartTerminal("test-1");
      expect(vi.mocked(buildResumeCommand).mock.calls.map((call) => call[1])).toEqual([
        tornDown ? ownId : "still-running",
      ]);
    }
  );

  describe("keeping the conversation (#16135)", () => {
    const toPersonal = { id: "personal", envVar: "CLAUDE_CONFIG_DIR", configDir: PERSONAL };

    async function resumeBuilds(): Promise<void> {
      const { buildResumeCommand } = await import("@shared/types");
      vi.mocked(buildResumeCommand).mockImplementation(
        (_agentId: string, sessionId: string) => `claude --resume ${sessionId}`
      );
    }

    it("reopens the captured conversation under the new account's folder, preset kept", async () => {
      seed({ title: "Claude [Z.ai]", titleMode: "custom" });
      await resumeBuilds();
      mockGracefulKill.mockResolvedValueOnce("sess-captured");

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

      expect(result).toEqual({ success: true, resumedSessionId: "sess-captured" });
      expect(mockGracefulKill).toHaveBeenCalledWith("test-1", { forRestart: true });
      expect(mockKill).not.toHaveBeenCalled();
      const payload = mockSpawn.mock.calls[0]![0];
      expect(payload.command).toBe("claude --resume sess-captured");
      expect(payload.agentSessionId).toBe("sess-captured");
      expect(payload.env.CLAUDE_CONFIG_DIR).toBe(PERSONAL);
      expect(payload.agentPresetId).toBe("zai");
      expect(pane()).toMatchObject({
        agentSessionId: "sess-captured",
        agentAccountId: "personal",
        agentPresetId: "zai",
        title: "Claude [Z.ai]",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai", CLAUDE_CONFIG_DIR: PERSONAL },
      });
      expect(pane().presetSwitchResume).toEqual({
        agentId: "claude",
        sessionId: "sess-captured",
        target: { kind: "account", accountId: "personal" },
        prior: expect.objectContaining({
          agentPresetId: "zai",
          agentAccountId: "company",
          env: { ANTHROPIC_BASE_URL: "https://api.z.ai", CLAUDE_CONFIG_DIR: COMPANY },
          cwd: "/some/path",
        }),
      });
    });

    it("watches a move to the default login on a pane with no preset", async () => {
      seed({ agentPresetId: undefined, originalPresetId: undefined });
      await resumeBuilds();

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", null, { keepConversation: true });

      expect(result.resumedSessionId).toBe("sess-1");
      const payload = mockSpawn.mock.calls[0]![0];
      expect(payload.command).toBe("claude --resume sess-1");
      // No folder override is left behind: the default login is the CLI's own.
      expect(payload.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(pane().env?.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(pane().agentAccountId).toBeUndefined();
      expect(pane().presetSwitchResume).toMatchObject({
        target: { kind: "account", accountId: null },
        prior: { agentAccountId: "company" },
      });
    });

    it.each([
      ["a saved account by its name", toPersonal, "on Personal."],
      ["the default login", null, "on the default login."],
      ["an account the settings no longer name", { ...toPersonal, id: "gone" }, "on that account."],
    ])("names %s when no id turns up", async (_label, target, named) => {
      seed({ agentSessionId: undefined });
      await resumeBuilds();
      const { agentSettingsClient } = await import("@/clients");
      vi.mocked(agentSettingsClient.get).mockResolvedValue({
        agents: {
          claude: {
            accounts: [
              { id: "company", name: "Company", configDir: COMPANY },
              { id: "personal", name: "Personal", configDir: PERSONAL },
            ],
          },
        },
      });

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", target, { keepConversation: true });

      expect(result.error?.endsWith(named)).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("starts nothing when no id turns up, and says which account it was for", async () => {
      seed({ agentSessionId: undefined });
      await resumeBuilds();
      const { agentSettingsClient } = await import("@/clients");
      vi.mocked(agentSettingsClient.get).mockResolvedValue({
        agents: {
          claude: { accounts: [{ id: "personal", name: "Personal", configDir: PERSONAL }] },
        },
      });

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

      expect(result.success).toBe(false);
      expect(result.error).toContain("on Personal");
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(pane().agentAccountId).toBe("company");
      expect(pane().env?.CLAUDE_CONFIG_DIR).toBe(COMPANY);
      expect(pane().presetSwitchResume).toBeUndefined();
      expect(pane().restartError?.context?.phase).toBe("account-switch");
    });

    it("refuses an agent whose refusal it can't recognise before touching the process", async () => {
      seed({ launchAgentId: "gemini" });

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

      expect(result).toEqual({
        success: false,
        error: "agent can't keep its conversation on another account",
      });
      expect(mockGracefulKill).not.toHaveBeenCalled();
      expect(mockKill).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(pane().agentAccountId).toBe("company");
    });

    describe("from the folder the conversation was written under (#17087)", () => {
      const FIRST = "/home/me/.claude-first";

      it("carries the folder the run wrote it to, and won't start one afresh under its id", async () => {
        seed();
        await resumeBuilds();
        mockGetInfo.mockResolvedValueOnce({ claudeConfigDir: COMPANY });
        mockGracefulKill.mockResolvedValueOnce("sess-captured");

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

        expect(mockGetInfo).toHaveBeenCalledWith("test-1");
        const payload = mockSpawn.mock.calls[0]![0];
        const store = { sessionId: "sess-captured", configDir: COMPANY };
        expect(payload.command).toBe("claude --resume sess-captured");
        expect(payload.exactResume).toBe(true);
        expect(payload.conversationStore).toEqual(store);
        expect(pane().conversationStore).toEqual(store);
        expect(pane().presetSwitchResume?.prior.conversationStore).toBeUndefined();
      });

      it("reads the folder while the launch still runs, before stopping it", async () => {
        seed();
        await resumeBuilds();
        let answer: (info: { claudeConfigDir?: string }) => void = () => {};
        mockGetInfo.mockReturnValueOnce(
          new Promise((resolve) => {
            answer = resolve;
          })
        );
        mockGracefulKill.mockResolvedValueOnce("sess-captured");

        const switched = usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });
        await vi.waitFor(() => expect(mockGetInfo).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(mockGracefulKill).not.toHaveBeenCalled();
        expect(mockKill).not.toHaveBeenCalled();

        answer({ claudeConfigDir: COMPANY });
        await switched;
        expect(mockSpawn.mock.calls[0]![0].conversationStore).toEqual({
          sessionId: "sess-captured",
          configDir: COMPANY,
        });
      });

      it("keeps the folder an earlier switch carried the conversation from", async () => {
        const store = { sessionId: "sess-1", configDir: FIRST };
        seed({ conversationStore: store });
        await resumeBuilds();
        mockGetInfo.mockResolvedValueOnce({ claudeConfigDir: COMPANY });

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", null, { keepConversation: true });

        expect(mockSpawn.mock.calls[0]![0].conversationStore).toEqual(store);
        expect(pane().conversationStore).toEqual(store);
        expect(pane().presetSwitchResume?.prior.conversationStore).toEqual(store);
      });

      it("files a conversation the run moved on to where the run wrote it", async () => {
        seed({ conversationStore: { sessionId: "sess-1", configDir: FIRST } });
        await resumeBuilds();
        mockGetInfo.mockResolvedValueOnce({ claudeConfigDir: COMPANY });
        mockGracefulKill.mockResolvedValueOnce("sess-new");

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

        expect(mockSpawn.mock.calls[0]![0].conversationStore).toEqual({
          sessionId: "sess-new",
          configDir: COMPANY,
        });
      });

      it("still refuses a fresh conversation when the folder can't be read", async () => {
        seed();
        await resumeBuilds();

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", null, { keepConversation: true });

        const payload = mockSpawn.mock.calls[0]![0];
        expect(payload.exactResume).toBe(true);
        expect(payload.conversationStore).toBeUndefined();
        expect(pane().conversationStore).toBeUndefined();
      });

      it("reads no folder for a switch that starts a new conversation", async () => {
        seed({ conversationStore: { sessionId: "sess-1", configDir: FIRST } });

        await usePanelStore.getState().restartTerminalOnAccount("test-1", toPersonal);

        expect(mockGetInfo).not.toHaveBeenCalled();
        const payload = mockSpawn.mock.calls[0]![0];
        expect(payload.exactResume).toBeUndefined();
        expect(payload.conversationStore).toBeUndefined();
        expect(pane().conversationStore).toBeUndefined();
      });

      it("takes the folder back off with the account when the spawn fails", async () => {
        seed();
        await resumeBuilds();
        mockGetInfo.mockResolvedValueOnce({ claudeConfigDir: COMPANY });
        let written: PtyPanelData["conversationStore"];
        mockSpawn.mockImplementationOnce(async () => {
          written = pane().conversationStore;
          throw new Error("spawn failed");
        });

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

        expect(written).toEqual({ sessionId: "sess-1", configDir: COMPANY });
        expect(pane().agentAccountId).toBe("company");
        expect(pane().env?.CLAUDE_CONFIG_DIR).toBe(COMPANY);
        expect(pane().conversationStore).toBeUndefined();
      });

      it("puts back the folder an earlier switch carried it from when the spawn fails", async () => {
        const store = { sessionId: "sess-1", configDir: FIRST };
        seed({ conversationStore: store });
        await resumeBuilds();
        mockGetInfo.mockResolvedValueOnce({ claudeConfigDir: COMPANY });
        mockGracefulKill.mockResolvedValueOnce("sess-new");
        mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

        await usePanelStore
          .getState()
          .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

        // The switch moved the pane onto the newer conversation's folder; the
        // rollback restores the pane as it was saved.
        expect(pane().conversationStore).toEqual(store);
      });

      it("reopens it from that folder on a restart, and drops it for one the run moved on to", async () => {
        const store = { sessionId: "sess-1", configDir: FIRST };
        seed({ agentAccountId: "personal", conversationStore: store });
        await resumeBuilds();

        await usePanelStore.getState().restartTerminal("test-1");

        expect(mockSpawn.mock.calls[0]![0].conversationStore).toEqual(store);
        expect(pane().conversationStore).toEqual(store);

        mockSpawn.mockClear();
        mockGracefulKill.mockResolvedValueOnce("sess-new");
        await usePanelStore.getState().restartTerminal("test-1");

        expect(mockSpawn.mock.calls[0]![0].conversationStore).toBeUndefined();
        expect(pane().conversationStore).toBeUndefined();
      });
    });

    it("puts the old account back with the captured id when the spawn fails", async () => {
      seed();
      await resumeBuilds();
      mockGracefulKill.mockResolvedValueOnce("sess-captured");
      mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));

      const result = await usePanelStore
        .getState()
        .restartTerminalOnAccount("test-1", toPersonal, { keepConversation: true });

      expect(result).toEqual({ success: false, error: "spawn failed" });
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(pane().agentAccountId).toBe("company");
      expect(pane().env?.CLAUDE_CONFIG_DIR).toBe(COMPANY);
      expect(pane().agentSessionId).toBe("sess-captured");
      expect(pane().presetSwitchResume).toBeUndefined();
    });
  });
});

describe("restartTerminal and the run's first prompt (#14592)", () => {
  const firstPrompt = { text: "Fix the login bug", via: "launch" as const, at: 1_000 };
  const launched = {
    ...agentPanelBase,
    agentState: "working" as const,
    command: "claude 'Fix the login bug'",
    firstPrompt,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    mockGracefulKill.mockResolvedValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: {} });
    vi.mocked(projectClient.getSettings).mockResolvedValue({ runCommands: [] });
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue(undefined);
    vi.mocked(buildResumeLatestCommand).mockReturnValue(undefined);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  function paneAfterRestart(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("restarted pane is gone");
    return panel;
  }

  function show(pane: PtyPanelData): void {
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
  }

  it("keeps the record when the restart resumes the run's conversation", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume abc");
    show({ ...launched, agentSessionId: "abc" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --resume abc");
    expect(paneAfterRestart().firstPrompt).toEqual(firstPrompt);
    // The run keeps its record, so main offers none of its sends (#15521).
    expect(mockSpawn.mock.calls[0]![0].hasFirstPrompt).toBe(true);
  });

  it("keeps a sent record, and offers none of the resumed run's sends (#15521)", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume abc");
    const sent = { ...firstPrompt, via: "send" as const };
    show({ ...launched, agentSessionId: "abc", firstPrompt: sent });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(paneAfterRestart().firstPrompt).toEqual(sent);
    expect(mockSpawn.mock.calls[0]![0].hasFirstPrompt).toBe(true);
  });

  it("keeps the record when the restart resumes the latest conversation", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    vi.mocked(buildResumeLatestCommand).mockReturnValue("claude --continue");
    show(launched);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --continue");
    expect(paneAfterRestart().firstPrompt).toEqual(firstPrompt);
  });

  it("drops the record when the restart starts a new conversation without the prompt", async () => {
    show(launched);

    await usePanelStore.getState().restartTerminal("test-1");

    expectFreshLaunch(mockSpawn.mock.calls[0]![0], "claude --flag");
    expect(paneAfterRestart().firstPrompt).toBeUndefined();
    // The new conversation's first send written becomes its record (#15521).
    expect(mockSpawn.mock.calls[0]![0]).not.toHaveProperty("hasFirstPrompt");
  });

  it("keeps the record when the stored launch command, prompt included, runs again", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockRejectedValue(new Error("settings unavailable"));
    show({ ...launched, agentLaunchFlags: undefined });

    await usePanelStore.getState().restartTerminal("test-1");

    expectFreshLaunch(mockSpawn.mock.calls[0]![0], launched.command);
    expect(paneAfterRestart().firstPrompt).toEqual(firstPrompt);
  });

  it.each([
    ["keeps", "the pane's own conversation", "abc", firstPrompt],
    ["drops", "another conversation", "other", undefined],
  ])("%s the record when a forced resume reopens %s", async (_verb, _which, target, expected) => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockImplementation(
      (_agent, sessionId) => `claude -r ${sessionId}`
    );
    show({ ...launched, agentSessionId: "abc" });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: target });

    expect(mockSpawn.mock.calls[0]![0].command).toBe(`claude -r ${target}`);
    expect(paneAfterRestart().firstPrompt).toEqual(expected);
  });

  it("never keeps a sent prompt when the stored command runs again", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockRejectedValue(new Error("settings unavailable"));
    show({
      ...launched,
      agentLaunchFlags: undefined,
      firstPrompt: { ...firstPrompt, via: "send" as const },
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expectFreshLaunch(mockSpawn.mock.calls[0]![0], launched.command);
    expect(paneAfterRestart().firstPrompt).toBeUndefined();
    expect(mockSpawn.mock.calls[0]![0]).not.toHaveProperty("hasFirstPrompt");
  });

  it("drops the record when a demoted pane restarts as a bare shell", async () => {
    show({ ...launched, agentState: "exited" as const });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].command).toBeUndefined();
    expect(paneAfterRestart().firstPrompt).toBeUndefined();
  });

  it("drops the record when a fallback preset starts a new conversation", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    show({ ...launched, agentPresetId: "blue-provider" });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn).toHaveBeenCalled();
    expect(paneAfterRestart().firstPrompt).toBeUndefined();
  });
});

/**
 * A live move refiles a pane without touching its process, so `cwd` keeps
 * naming the worktree it left. A restart is a new process, and it belongs in
 * the worktree the pane is filed under — the same rule Duplicate follows
 * (#11854) — unless the launch root is one the user chose (#14954).
 */
describe("restartTerminal starts a moved pane where it is filed (#14954)", () => {
  const worktreeA = "/repo/.worktrees/a";
  const worktreeB = "/repo/.worktrees/b";

  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    mockGracefulKill.mockResolvedValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: {} });
    vi.mocked(projectClient.getSettings).mockResolvedValue({ runCommands: [] });
    const { buildResumeCommand, buildResumeLatestCommand, buildLaunchCommandFromFlags } =
      await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue(undefined);
    vi.mocked(buildResumeLatestCommand).mockReturnValue(undefined);
    // Echoes the flags, so a test can see which selectors reached the launch.
    vi.mocked(buildLaunchCommandFromFlags).mockImplementation(
      (_base: string, agentId: string, flags: readonly string[]) => [agentId, ...flags].join(" ")
    );
    const { setWorktreePathIndexAccessor } = await import("@/store/storeAccessors");
    setWorktreePathIndexAccessor(
      () =>
        new Map([
          ["wt-a", worktreeA],
          ["wt-b", worktreeB],
        ])
    );
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  afterAll(async () => {
    const { setWorktreePathIndexAccessor } = await import("@/store/storeAccessors");
    setWorktreePathIndexAccessor(() => null);
  });

  function paneAfterRestart(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("restarted pane is gone");
    return panel;
  }

  function show(pane: PtyPanelData): void {
    usePanelStore.setState({ panelsById: { [pane.id]: pane }, panelIds: [pane.id] });
  }

  const movedShell: PtyPanelData = {
    id: "test-1",
    kind: "terminal",
    title: "Shell",
    cwd: worktreeA,
    cols: 80,
    rows: 24,
    location: "grid",
    worktreeId: "wt-b",
  };

  it("relaunches a moved shell in the worktree it is filed under", async () => {
    show(movedShell);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBe("wt-b");
    expect(paneAfterRestart().cwd).toBe(worktreeB);
  });

  it("keeps a subdirectory of the filed worktree", async () => {
    show({ ...movedShell, cwd: `${worktreeB}/packages/api` });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(`${worktreeB}/packages/api`);
    expect(paneAfterRestart().cwd).toBe(`${worktreeB}/packages/api`);
  });

  it("keeps a folder under no worktree", async () => {
    show({ ...movedShell, cwd: "/tmp/scratch" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe("/tmp/scratch");
    expect(paneAfterRestart().cwd).toBe("/tmp/scratch");
  });

  it("records the launch where it actually starts", async () => {
    const { agentLifecycleLedger } = await import("@/services/terminal/lifecycleLedger");
    const recordLaunch = vi.spyOn(agentLifecycleLedger, "recordLaunch");
    show(movedShell);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(recordLaunch).toHaveBeenCalledWith(
      "test-1",
      expect.objectContaining({ cwd: worktreeB, worktreeId: "wt-b" })
    );
    recordLaunch.mockRestore();
  });

  it("validates the folder it will start in, not the one it left", async () => {
    const { validateTerminalConfig } = await import("@/utils/terminalValidation");
    show(movedShell);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(vi.mocked(validateTerminalConfig).mock.calls[0]![0]).toMatchObject({ cwd: worktreeB });
  });

  it("follows a move that lands while the restart is awaiting", async () => {
    show({ ...movedShell, cwd: worktreeA, worktreeId: "wt-a" });
    mockKill.mockImplementationOnce(async () => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "test-1": { ...state.panelsById["test-1"]!, worktreeId: "wt-b" },
        },
      }));
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    expect(mockSpawn.mock.calls[0]![0].worktreeId).toBe("wt-b");
    expect(paneAfterRestart().cwd).toBe(worktreeB);
  });

  it("keeps the folder the user just chose for the pane", async () => {
    show(movedShell);

    await usePanelStore
      .getState()
      .restartTerminal("test-1", { allowResumeLatest: false, keepCwd: true });

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeA);
    expect(paneAfterRestart().cwd).toBe(worktreeA);
  });

  const movedClaude: PtyPanelData = {
    ...agentPanelBase,
    cwd: worktreeA,
    worktreeId: "wt-b",
    agentState: "working",
  };

  it("starts a moved directory-bound agent over in its worktree", async () => {
    // Claude reopens a conversation only in the folder it began in, so carrying
    // it into B would fail; the restart journaled it, and it reopens from A.
    const { buildResumeCommand, buildResumeLatestCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume sess-live");
    vi.mocked(buildResumeLatestCommand).mockReturnValue("claude --continue");
    mockGracefulKill.mockResolvedValueOnce("sess-live");
    show({ ...movedClaude, agentSessionId: "sess-stored" });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.cwd).toBe(worktreeB);
    expect(payload.launchAgentId).toBe("claude");
    expectFreshLaunch(payload, "claude --persisted-flag");
    const after = paneAfterRestart();
    expect(after.cwd).toBe(worktreeB);
    expect(after.agentSessionId).toBe(payload.agentSessionId);
    expect(after.conversationCwd).toBeUndefined();
  });

  it("still resumes a directory-bound agent that stays where its conversation began", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume sess-live");
    mockGracefulKill.mockResolvedValueOnce("sess-live");
    show({ ...movedClaude, worktreeId: "wt-a" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(vi.mocked(buildResumeCommand).mock.calls[0]?.slice(0, 2)).toEqual([
      "claude",
      "sess-live",
    ]);
    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --resume sess-live");
    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeA);
  });

  it("reopens an explicitly named conversation where a directory-bound agent began it", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("claude --resume sess-ended");
    show(movedClaude);

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "sess-ended" });

    expect(vi.mocked(buildResumeCommand).mock.calls[0]?.slice(0, 2)).toEqual([
      "claude",
      "sess-ended",
    ]);
    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --resume sess-ended");
    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeA);
    expect(paneAfterRestart().cwd).toBe(worktreeA);
  });

  it("carries a cross-directory agent's conversation into its worktree", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("codex resume sess-a");
    show({ ...movedClaude, launchAgentId: "codex", agentSessionId: "sess-a" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(vi.mocked(buildResumeCommand).mock.calls[0]?.slice(0, 2)).toEqual(["codex", "sess-a"]);
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("codex resume sess-a");
    expect(payload.cwd).toBe(worktreeB);
    const after = paneAfterRestart();
    expect(after.cwd).toBe(worktreeB);
    // Where the conversation lives, so the next resume can still find it.
    expect(after.conversationCwd).toBe(worktreeA);
  });

  it("never runs resume-latest from the worktree a pane is about to move into", async () => {
    const { buildResumeLatestCommand } = await import("@shared/types");
    vi.mocked(buildResumeLatestCommand).mockReturnValue("codex resume --last");
    show({ ...movedClaude, launchAgentId: "codex" });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(buildResumeLatestCommand).not.toHaveBeenCalled();
    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.cwd).toBe(worktreeB);
    expect(payload.launchAgentId).toBe("codex");
    // The fresh launch, with whatever display flags codex's reconcile adds.
    expect(payload.command).toMatch(/^codex --persisted-flag( |$)/);
    expect(paneAfterRestart().conversationCwd).toBeUndefined();
  });

  it("carries an explicitly named conversation into the worktree for a cross-directory agent", async () => {
    const { buildResumeCommand } = await import("@shared/types");
    vi.mocked(buildResumeCommand).mockReturnValue("codex resume sess-ended");
    show({ ...movedClaude, launchAgentId: "codex" });

    await usePanelStore.getState().restartTerminal("test-1", { resumeSessionId: "sess-ended" });

    expect(vi.mocked(buildResumeCommand).mock.calls[0]?.slice(0, 2)).toEqual([
      "codex",
      "sess-ended",
    ]);
    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    expect(paneAfterRestart().conversationCwd).toBe(worktreeA);
  });

  it("drops a caller's own conversation selector when the restart moves the pane", async () => {
    show({
      ...movedClaude,
      agentLaunchFlags: ["--persisted-flag", "--continue"],
      callerLaunchFlags: ["--continue"],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expectFreshLaunch(mockSpawn.mock.calls[0]![0], "claude --persisted-flag");
    const after = paneAfterRestart();
    expect(after.agentLaunchFlags).toEqual(["--persisted-flag"]);
    expect(after.callerLaunchFlags).toBeUndefined();
  });

  it("keeps a caller's own conversation selector when the pane stays put", async () => {
    show({
      ...movedClaude,
      worktreeId: "wt-a",
      agentLaunchFlags: ["--persisted-flag", "--continue"],
      callerLaunchFlags: ["--continue"],
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].command).toBe("claude --persisted-flag --continue");
    expect(paneAfterRestart().callerLaunchFlags).toEqual(["--continue"]);
  });

  it("reports the folder it tried when the moved pane fails validation", async () => {
    const { validateTerminalConfig } = await import("@/utils/terminalValidation");
    vi.mocked(validateTerminalConfig).mockResolvedValueOnce({
      valid: false,
      errors: [{ type: "cwd", message: "missing", code: "ENOENT", recoverable: true }],
    });
    show(movedShell);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(paneAfterRestart().restartError?.context?.failedCwd).toBe(worktreeB);
  });

  it("reports the folder it tried when the moved pane fails to spawn", async () => {
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
    show(movedShell);

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    const after = paneAfterRestart();
    expect(after.cwd).toBe(worktreeB);
    expect(after.restartError?.context?.failedCwd).toBe(worktreeB);
  });

  it("starts a preset fallback hop in the pane's worktree", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    show({ ...movedClaude, agentPresetId: "blue-provider" });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    expect(paneAfterRestart().cwd).toBe(worktreeB);
  });

  it("starts a preset switch in the pane's worktree", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    show({ ...movedClaude, agentPresetId: "blue-provider" });

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "amber-provider");

    expect(mockSpawn.mock.calls[0]![0].cwd).toBe(worktreeB);
    expect(paneAfterRestart().cwd).toBe(worktreeB);
  });

  it("drops a caller's own conversation selector when a fallback hop moves the pane", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber-provider",
      name: "Amber Provider",
      color: "#ffbb33",
      args: ["--provider", "amber"],
    });
    show({
      ...movedClaude,
      agentPresetId: "blue-provider",
      agentLaunchFlags: ["--persisted-flag", "--continue"],
      callerLaunchFlags: ["--continue"],
    });

    await usePanelStore
      .getState()
      .activateFallbackPreset("test-1", "amber-provider", "blue-provider");

    expect(mockSpawn.mock.calls[0]![0].command).not.toContain("--continue");
    expect(paneAfterRestart().callerLaunchFlags).toBeUndefined();
  });
});

describe("restartTerminal with a retired Copilot model (#15652)", () => {
  const retiredCopilot = {
    ...agentPanelBase,
    launchAgentId: "copilot",
    title: "GitHub Copilot",
    agentState: "idle" as const,
    agentModelId: "claude-opus-4.6",
    agentLaunchFlags: ["--model", "claude-opus-4.6", "--allow-all-tools"],
    command: "copilot --model claude-opus-4.6 --allow-all-tools",
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    buildAgentLaunchFlagsMock.mockReturnValue([]);
    mockGracefulKill.mockResolvedValue(null);
    const { agentSettingsClient, projectClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (projectClient.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const { getAgentConfig } = await import("@/config/agents");
    vi.mocked(getAgentConfig).mockReturnValue({ command: "copilot" } as never);
    // The real builders, so the command under test is the one that would run.
    const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
    const shared = await import("@shared/types");
    vi.mocked(shared.buildLaunchCommandFromFlags).mockImplementation(
      actual.buildLaunchCommandFromFlags
    );
    vi.mocked(shared.buildResumeCommand).mockImplementation(actual.buildResumeCommand);
    vi.mocked(shared.buildResumeLatestCommand).mockReturnValue(null as never);
    vi.mocked(shared.generateAgentCommand).mockImplementation(actual.generateAgentCommand);
    buildAgentLaunchFlagsMock.mockImplementation(actual.buildAgentLaunchFlags as never);
    const { reset } = usePanelStore.getState();
    await reset();
    usePanelStore.setState({
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
      trashedTerminals: new Map(),
      backgroundedTerminals: new Map(),
      focusedId: null,
      maximizedId: null,
      commandQueue: [],
    });
  });

  // `clearAllMocks` keeps implementations, so the file's stand-ins go back
  // before any other block runs.
  afterEach(async () => {
    const { getAgentConfig } = await import("@/config/agents");
    vi.mocked(getAgentConfig)
      .mockReset()
      .mockReturnValue({ command: "claude" } as never);
    const shared = await import("@shared/types");
    vi.mocked(shared.buildLaunchCommandFromFlags).mockReset().mockReturnValue("claude --flag");
    vi.mocked(shared.buildResumeCommand)
      .mockReset()
      .mockReturnValue(null as never);
    vi.mocked(shared.buildResumeLatestCommand)
      .mockReset()
      .mockReturnValue(null as never);
    vi.mocked(shared.generateAgentCommand).mockReset().mockReturnValue("claude");
    buildAgentLaunchFlagsMock.mockReset().mockReturnValue([]);
  });

  function show(panel: Record<string, unknown>) {
    usePanelStore.setState({
      panelsById: { [panel.id as string]: panel as unknown as PtyPanelData },
      panelIds: [panel.id as string],
    });
  }

  function paneAfterRestart(): PtyPanelData {
    const panel = usePanelStore.getState().panelsById["test-1"];
    if (!panel || !isPtyPanel(panel)) throw new Error("pane missing");
    return panel;
  }

  it("relaunches on the CLI default and saves the launch without the retired model", async () => {
    show(retiredCopilot);

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --allow-all-tools");
    expect(payload.agentLaunchFlags).toEqual(["--allow-all-tools"]);
    expect(payload.agentModelId).toBeUndefined();
    const pane = paneAfterRestart();
    expect(pane.agentModelId).toBeUndefined();
    expect(pane.agentLaunchFlags).toEqual(["--allow-all-tools"]);
    expect(pane.command).toBe("copilot --allow-all-tools");
    expect(notifyRetiredModelDroppedMock).toHaveBeenCalledWith("copilot", ["claude-opus-4.6"], {
      panelId: "test-1",
      worktreeId: "wt-1",
    });
  });

  describe("a pane saved with an interactive Vibe model (#15569)", () => {
    const vibeWithModel = {
      ...agentPanelBase,
      launchAgentId: "mistral",
      title: "Mistral Vibe (Small)",
      agentState: "idle" as const,
      agentModelId: "devstral-small",
      agentLaunchFlags: ["--trust", "--model", "devstral-small"],
      command: "vibe --trust --model devstral-small",
    };

    beforeEach(async () => {
      const { getAgentConfig } = await import("@/config/agents");
      vi.mocked(getAgentConfig).mockReturnValue({ command: "vibe" } as never);
    });

    it("resumes without it, which Vibe refuses on a resume, and claims no model", async () => {
      mockGracefulKill.mockResolvedValue("abc-1");
      show(vibeWithModel);

      await usePanelStore.getState().restartTerminal("test-1");

      const payload = mockSpawn.mock.calls[0]![0];
      expect(payload.command).toBe("vibe --trust --resume abc-1");
      expect(payload.agentModelId).toBeUndefined();
      const pane = paneAfterRestart();
      expect(pane.agentModelId).toBeUndefined();
      expect(pane.agentLaunchFlags).toEqual(["--trust"]);
      expect(pane.command).toBe("vibe --trust");
      expect(notifyRetiredModelDroppedMock).not.toHaveBeenCalled();
    });

    it("starts over without it, which an interactive session ignores or rejects", async () => {
      show(vibeWithModel);

      await usePanelStore.getState().restartTerminal("test-1");

      const payload = mockSpawn.mock.calls[0]![0];
      expect(payload.command).toBe("vibe --trust");
      expect(payload.agentLaunchFlags).toEqual(["--trust"]);
      expect(payload.title).toBe("Mistral Vibe");
      expect(paneAfterRestart().agentModelId).toBeUndefined();
      expect(paneAfterRestart().title).toBe("Mistral Vibe");
      expect(notifyRetiredModelDroppedMock).not.toHaveBeenCalled();
    });

    it("keeps a rename the pane got rather than resetting it", async () => {
      show({ ...vibeWithModel, title: "Vibe: docs", titleMode: "user" });

      await usePanelStore.getState().restartTerminal("test-1");

      expect(mockSpawn.mock.calls[0]![0].title).toBe("Vibe: docs");
      expect(paneAfterRestart().title).toBe("Vibe: docs");
    });
  });

  it("resumes the captured conversation without the retired model", async () => {
    mockGracefulKill.mockResolvedValue("live-7");
    show(retiredCopilot);

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --allow-all-tools --resume=live-7");
    expect(payload.agentModelId).toBeUndefined();
    // A resume keeps the saved command as the next fresh launch, so it too has
    // to be the cleaned one.
    expect(paneAfterRestart().command).toBe("copilot --allow-all-tools");
  });

  it("drops a retired model saved only in the caller's flags", async () => {
    show({
      ...retiredCopilot,
      agentModelId: undefined,
      agentLaunchFlags: ["--allow-all-tools", "--model=gpt-5.4"],
      callerLaunchFlags: ["--model=gpt-5.4"],
      command: "copilot --allow-all-tools --model=gpt-5.4",
    });

    await usePanelStore.getState().restartTerminal("test-1");

    expect(mockSpawn.mock.calls[0]![0].command).toBe("copilot --allow-all-tools");
    expect(paneAfterRestart().callerLaunchFlags).toBeUndefined();
    expect(notifyRetiredModelDroppedMock).toHaveBeenCalledWith(
      "copilot",
      ["gpt-5.4"],
      expect.anything()
    );
  });

  it("relaunches a model Copilot still offers with the same --model", async () => {
    show({
      ...retiredCopilot,
      agentModelId: "claude-sonnet-5.5",
      agentLaunchFlags: ["--model", "claude-sonnet-5.5", "--allow-all-tools"],
      command: "copilot --model claude-sonnet-5.5 --allow-all-tools",
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --model 'claude-sonnet-5.5' --allow-all-tools");
    expect(payload.agentModelId).toBe("claude-sonnet-5.5");
    expect(paneAfterRestart().agentModelId).toBe("claude-sonnet-5.5");
    expect(notifyRetiredModelDroppedMock).not.toHaveBeenCalled();
  });

  it("rebuilds from settings when the retired model was the only saved flag", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { copilot: { customFlags: "--yolo" } },
    });
    show({
      ...retiredCopilot,
      agentLaunchFlags: ["--model", "claude-opus-4.6"],
      command: "copilot --model claude-opus-4.6",
    });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --yolo");
    expect(payload.agentLaunchFlags).toEqual(["--yolo"]);
    expect(paneAfterRestart().command).toBe("copilot --yolo");
  });

  it("drops a retired model the pane's preset adds back after the saved fields are cleaned", async () => {
    getMergedPresetMock.mockReturnValue({ id: "old", name: "Old", args: ["--model", "gpt-5.4"] });
    show({ ...retiredCopilot, agentPresetId: "old" });

    await usePanelStore.getState().restartTerminal("test-1");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --allow-all-tools");
    expect(payload.agentLaunchFlags).toEqual(["--allow-all-tools"]);
    expect(paneAfterRestart().agentLaunchFlags).toEqual(["--allow-all-tools"]);
    expect(notifyRetiredModelDroppedMock).toHaveBeenCalledWith(
      "copilot",
      ["claude-opus-4.6", "gpt-5.4"],
      expect.anything()
    );
  });

  it("moves to another preset carrying neither the pane's nor the preset's retired model", async () => {
    getMergedPresetMock.mockReturnValue({
      id: "amber",
      name: "Amber",
      args: ["--amber", "--model", "gpt-5.4"],
    });
    show(retiredCopilot);

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "amber");

    const payload = mockSpawn.mock.calls[0]![0];
    expect(payload.command).toBe("copilot --amber");
    expect(payload.agentLaunchFlags).toEqual(["--amber"]);
    expect(payload.agentModelId).toBeUndefined();
    const pane = paneAfterRestart();
    expect(pane.agentModelId).toBeUndefined();
    expect(pane.agentLaunchFlags).toEqual(["--amber"]);
    expect(notifyRetiredModelDroppedMock).toHaveBeenCalledWith(
      "copilot",
      ["claude-opus-4.6", "gpt-5.4"],
      expect.anything()
    );
  });

  it("keeps the cleaned launch when a preset move's spawn fails after it was saved", async () => {
    getMergedPresetMock.mockReturnValue({ id: "amber", name: "Amber", args: ["--amber"] });
    mockSpawn.mockRejectedValueOnce(new Error("spawn failed"));
    show(retiredCopilot);

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "amber");

    const pane = paneAfterRestart();
    expect(pane.agentModelId).toBeUndefined();
    expect(pane.agentLaunchFlags).toEqual(["--allow-all-tools"]);
    expect(pane.command).toBe("copilot --allow-all-tools");
    expect(pane.callerLaunchFlags).toBeUndefined();
    expect(notifyRetiredModelDroppedMock).toHaveBeenCalledTimes(1);
  });

  it("leaves the saved launch alone when a preset move fails before it starts", async () => {
    getMergedPresetMock.mockReturnValue(undefined);
    show(retiredCopilot);

    await usePanelStore.getState().restartTerminalOnPreset("test-1", "missing");

    expect(mockSpawn).not.toHaveBeenCalled();
    const pane = paneAfterRestart();
    expect(pane.agentModelId).toBe("claude-opus-4.6");
    expect(pane.agentLaunchFlags).toEqual(retiredCopilot.agentLaunchFlags);
    expect(pane.command).toBe(retiredCopilot.command);
    expect(notifyRetiredModelDroppedMock).not.toHaveBeenCalled();
  });
});

describe("restartTerminal drops a saved exit (#15941)", () => {
  it("saves the restarting pane without its exit, so a reload starts it", async () => {
    const { panelPersistence } = await import("@/store/persistence/panelPersistence");
    const { serializePtyPanel } = await import("@/panels/terminal/serializer");
    const save = vi.spyOn(panelPersistence, "save").mockImplementation(() => {});
    let finishSpawn: (value: { id: string }) => void = () => {};
    mockSpawn.mockImplementationOnce(
      () => new Promise<{ id: string }>((resolve) => (finishSpawn = resolve))
    );
    try {
      const shell = {
        id: "test-1",
        kind: "terminal" as const,
        title: "Dev server",
        cwd: "/some/path",
        command: "npm run dev",
        cols: 80,
        rows: 24,
        location: "grid" as const,
        isVisible: true,
        exitCode: 3,
        runtimeStatus: "exited" as const,
      };
      usePanelStore.setState({ panelsById: { [shell.id]: shell }, panelIds: [shell.id] });
      expect(serializePtyPanel(shell).exitCode).toBe(3);

      const restart = usePanelStore.getState().restartTerminal("test-1");
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

      // Saved while the new process is still on its way, the status still reads exited.
      const saved = (save.mock.lastCall?.[0] as PtyPanelData[] | undefined)?.find(
        (p) => p.id === "test-1"
      );
      expect(saved).toBeDefined();
      expect(serializePtyPanel(saved!)).not.toHaveProperty("exitCode");

      finishSpawn({ id: "test-1" });
      await restart;
      const after = usePanelStore.getState().panelsById["test-1"] as PtyPanelData;
      expect(after.runtimeStatus).toBe("running");
      expect(serializePtyPanel(after)).not.toHaveProperty("exitCode");
    } finally {
      save.mockRestore();
    }
  });
});
