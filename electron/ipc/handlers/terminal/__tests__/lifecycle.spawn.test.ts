// Unit IPC fixtures don't install CLIs; real Windows argv coverage lives in utils.
const resolveWindowsCliTargetMock = vi.hoisted(() =>
  vi.fn(async (_command: string, _options?: unknown) => ({
    kind: "direct" as const,
    command: "C:\\test\\agent.exe",
    args: [] as string[],
  }))
);
vi.mock("../../../../utils/windowsCliSpawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../utils/windowsCliSpawn.js")>()),
  resolveWindowsCliTarget: resolveWindowsCliTargetMock,
}));
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setContinuationForgetter } from "../../../../services/codexLimitContinuation/forgetPane.js";

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: ipcMainMock,
  app: {
    getPath: vi.fn(() => "/tmp/test"),
  },
}));

// The external electron-store dependency bypasses Vitest's Electron mock.
vi.mock("../../../../store.js", () => ({
  store: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

const { mockGetCurrentProject, mockGetProjectById, mockGetProjectSettings } = vi.hoisted(() => ({
  mockGetCurrentProject: vi.fn(),
  mockGetProjectById: vi.fn(),
  mockGetProjectSettings: vi.fn(),
}));

const waitForRateLimitSlotMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const waitForBurstRateLimitSlotMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const consumeRestoreQuotaMock = vi.hoisted(() => vi.fn(() => false));

const noteTerminalLaunchMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/pty/agentSessionCapturePersistence.js", () => ({
  noteTerminalLaunch: noteTerminalLaunchMock,
}));

vi.mock("../../../../services/ProjectStore.js", () => ({
  projectStore: {
    getCurrentProject: mockGetCurrentProject,
    getProjectById: mockGetProjectById,
    getProjectSettings: mockGetProjectSettings,
  },
}));

const { getDefaultShellMock, waitForWindowsShellMock } = vi.hoisted(() => ({
  getDefaultShellMock: vi.fn(() => "/bin/zsh"),
  waitForWindowsShellMock: vi.fn(async (_maxWaitMs: number) => {}),
}));

vi.mock("../../../../services/pty/terminalShell.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../services/pty/terminalShell.js")>()),
  getDefaultShell: getDefaultShellMock,
  waitForWindowsShell: waitForWindowsShellMock,
}));

const { persistAgentSessionMock } = vi.hoisted(() => ({
  persistAgentSessionMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../../services/pty/agentSessionHistory.js", () => ({
  persistAgentSession: persistAgentSessionMock,
  listAgentSessionsOrThrow: vi.fn(() => []),
  clearAgentSessions: vi.fn().mockResolvedValue(undefined),
  pruneAgentSessions: vi.fn().mockResolvedValue(undefined),
  DEFAULT_RETENTION_DAYS: 30,
}));

// Retention is read from the electron-store singleton, which isn't wired in
// this unit test; stub the accessor so the journaling paths get a plain value.
const refreshWindowsPathForSpawnMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

// Full surface, not just the one export lifecycle.ts uses: a factory that omits
// an export throws for every consumer of the module at collection time.
vi.mock("../../../../setup/windowsPath.js", () => ({
  refreshWindowsPathForSpawn: refreshWindowsPathForSpawnMock,
  resolveWindowsRegistryPath: vi.fn().mockResolvedValue(null),
  applyWindowsExtraPaths: vi.fn((p: string) => p),
  expandWindowsEnvVars: vi.fn((s: string) => s),
  deduplicatePath: vi.fn((p: string) => p),
  __resetWindowsPathStateForTests: vi.fn(),
}));

vi.mock("../../../../services/pty/agentSessionRetention.js", () => ({
  getAgentSessionRetentionDays: vi.fn(() => 30),
}));

// The real lookup reads the developer's own Claude store; no case here should
// depend on what happens to be on this machine.
const findUntouchedClaudeSessionMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | undefined>>(async () => undefined)
);
const claudeStoreMocks = vi.hoisted(() => ({
  resolvePaneClaudeProjectsRoot: vi.fn<(...args: unknown[]) => string | null>(
    () => "/claude-store/projects"
  ),
  rememberClaudePaneStore: vi.fn(),
}));
// Full surface: the real session journal imports this module too, and a factory
// that omits an export throws for every consumer that reaches it.
vi.mock("../../../../services/claude/ClaudeSessionStore.js", () => ({
  CLAUDE_TRANSCRIPT_LOOKUP_TIMEOUT_MS: 1_500,
  CLAUDE_STORE_UNREACHABLE_COOLDOWN_MS: 60_000,
  resolvePaneClaudeProjectsRoot: claudeStoreMocks.resolvePaneClaudeProjectsRoot,
  describeClaudeProjectsRoot: (projectsRoot: string) => `<store ${projectsRoot}>`,
  rememberClaudePaneStore: claudeStoreMocks.rememberClaudePaneStore,
  __resetClaudeSessionStoreForTests: vi.fn(),
  observeClaudeTranscript: vi.fn(async () => "unknown"),
  findUntouchedClaudeSession: findUntouchedClaudeSessionMock,
  isClaudeSessionWithoutTranscript: vi.fn(async () => false),
  getClaudePaneConversationStore: vi.fn(() => undefined),
}));

const resumeFromStoreMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | undefined>>(async () => undefined)
);
vi.mock("../../../../services/claude/claudeConversationResume.js", () => ({
  resumeClaudeFromConversationStore: resumeFromStoreMock,
}));

type SafeParseable = {
  safeParse: (v: unknown) => { success: true; data: unknown } | { success: false; error: unknown };
};

vi.mock("../../../utils.js", () => ({
  waitForRateLimitSlot: waitForRateLimitSlotMock,
  waitForBurstRateLimitSlot: waitForBurstRateLimitSlotMock,
  consumeRestoreQuota: consumeRestoreQuotaMock,
  typedHandle: (channel: string, handler: unknown) => {
    ipcMainMock.handle(channel, (_e: unknown, ...args: unknown[]) =>
      (handler as (...a: unknown[]) => unknown)(...args)
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleWithContext: (channel: string, handler: unknown) => {
    ipcMainMock.handle(
      channel,
      (event: { sender?: { id?: number } } | null | undefined, ...args: unknown[]) => {
        const ctx = {
          event: event as unknown,
          webContentsId: event?.sender?.id ?? 0,
          senderWindow: null,
          projectId: null,
        };
        return (handler as (...a: unknown[]) => unknown)(ctx, ...args);
      }
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleValidated: (channel: string, schema: SafeParseable, handler: unknown) => {
    ipcMainMock.handle(channel, async (_e: unknown, ...args: unknown[]) => {
      const parsed = schema.safeParse(args[0]);
      if (!parsed.success) {
        throw new Error(`IPC validation failed: ${channel}`);
      }
      return (handler as (payload: unknown) => unknown)(parsed.data);
    });
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleWithContextValidated: (channel: string, schema: SafeParseable, handler: unknown) => {
    ipcMainMock.handle(
      channel,
      async (
        event: { sender?: { id?: number }; projectId?: string } | null | undefined,
        ...args: unknown[]
      ) => {
        const parsed = schema.safeParse(args[0]);
        if (!parsed.success) {
          throw new Error(`IPC validation failed: ${channel}`);
        }
        // Mirror the real `typedHandleWithContextValidated` ctx shape. Tests
        // drive `projectId` by setting it on the event object they pass to the
        // handler.
        const ctx = {
          event: event as unknown,
          webContentsId: event?.sender?.id ?? 0,
          senderWindow: null,
          projectId: event?.projectId ?? null,
        };
        return (handler as (ctx: unknown, payload: unknown) => unknown)(ctx, parsed.data);
      }
    );
    return () => ipcMainMock.removeHandler(channel);
  },
}));

const {
  mockValidateToken,
  mockIsRunning,
  mockCurrentPort,
  mockPreparePaneConfig,
  mockRevokePaneConfig,
  mockRegisterPaneWorkspaceBinding,
  mockSetPaneWorkspaceBindingResolver,
  mockSetPaneOwnershipPrincipalResolver,
  mockRevokePaneBearer,
  mockGetOwnershipPrincipalForToken,
  mockSetOwnershipPrincipalRevokedListener,
  mockSetPaneTerminalResolver,
  mockGetPaneIdForToken,
  mockSetWorkerPrincipalResolver,
  mockGetLaunchPrincipal,
  mockEnsureReady,
} = vi.hoisted(() => ({
  mockValidateToken: vi.fn<(token: string) => "core" | "full" | false>(),
  mockIsRunning: vi.fn<() => boolean>(),
  mockCurrentPort: vi.fn<() => number | null>(),
  mockPreparePaneConfig: vi.fn(),
  mockRevokePaneConfig: vi.fn<(paneId: string) => Promise<void>>(),
  mockRegisterPaneWorkspaceBinding: vi.fn<(token: string, binding: unknown) => void>(),
  mockSetPaneWorkspaceBindingResolver: vi.fn(),
  mockSetPaneOwnershipPrincipalResolver:
    vi.fn<(resolver: ((token: string) => string | null) | null) => void>(),
  mockRevokePaneBearer: vi.fn<(principal: string) => void>(),
  mockGetOwnershipPrincipalForToken: vi.fn<(token: string) => string | null>(),
  mockSetOwnershipPrincipalRevokedListener:
    vi.fn<(listener: ((principal: string) => void) | null) => void>(),
  mockSetPaneTerminalResolver:
    vi.fn<(resolver: ((token: string) => string | null) | null) => void>(),
  mockGetPaneIdForToken: vi.fn<(token: string) => string | null>(),
  mockSetWorkerPrincipalResolver:
    vi.fn<(resolver: ((paneId: string) => string | null) | null) => void>(),
  mockGetLaunchPrincipal: vi.fn<(paneId: string) => string | null>(),
  mockEnsureReady: vi.fn<() => Promise<boolean>>(),
}));

const mockGetCodexLaunchArgs = vi.hoisted(() =>
  vi.fn<(token: string) => string[] | null>(() => null)
);

const mockGetCopilotLaunchArgs = vi.hoisted(() =>
  vi.fn<(token: string) => string[] | null>(() => null)
);

const mockGetAntigravityLaunchArgs = vi.hoisted(() =>
  vi.fn<(token: string) => string[] | null>(() => null)
);

// Defaults to "a Claude session with nothing to append", so the many existing
// Claude help-launch cases keep their commands byte-for-byte.
const mockGetClaudeLaunchArgs = vi.hoisted(() =>
  vi.fn<(token: string) => string[] | null>(() => [])
);

const mockMarkTerminalForToken = vi.hoisted(() =>
  vi.fn<(token: string, terminalId: string, expectedAgentId?: string) => boolean>(() => true)
);

const mockUnbindTerminal = vi.hoisted(() => vi.fn<(terminalId: string) => void>());
const mockRefuseStaleLaunch = vi.hoisted(() =>
  vi.fn<
    (
      token: string,
      agentSessionId: string,
      stillDriving: (projectId: string) => boolean
    ) => "session-ended" | "conversation-gone" | "driven-elsewhere" | null
  >(() => null)
);

const mockGetBypassPermissions = vi.hoisted(() => vi.fn<(token: string) => boolean>(() => false));

const mockGetAssistantScratchEnv = vi.hoisted(() =>
  vi.fn<(token: string) => Record<string, string> | null>(() => null)
);

const mockIsHelpTerminal = vi.hoisted(() => vi.fn<(terminalId: string) => boolean>(() => false));

const mockRecordLaneLaunchForToken = vi.hoisted(() =>
  vi.fn<
    (
      token: string,
      agentSessionId?: string,
      options?: { freshConversation?: true; forkedConversation?: true }
    ) => Promise<void>
  >(() => Promise.resolve())
);

const mockSnapshotLaneTerminals = vi.hoisted(() =>
  vi.fn<() => Map<string, { slotKey: string; agentSessionId: string; revision: number }>>(
    () => new Map()
  )
);
const mockNoteQuitCapture = vi.hoisted(() =>
  vi.fn<(lane: unknown, agentSessionId: string) => Promise<void>>(() => Promise.resolve())
);

const mockAllowsLaunchPreset = vi.hoisted(() => vi.fn((..._args: unknown[]) => true));
/** What a launch on no preset and the default login is recorded as running on. */
const ON_DEFAULTS = { launchPreset: { presetId: null, accountId: null } };
const { mockKeptLauncher, mockTerminalLauncher } = vi.hoisted(() => ({
  mockKeptLauncher: vi.fn((..._args: unknown[]): string | null | undefined => undefined),
  mockTerminalLauncher: vi.fn((..._args: unknown[]): string | undefined => undefined),
}));
vi.mock("../../../../services/HelpSessionService.js", () => ({
  helpSessionService: {
    validateToken: (token: string) => mockValidateToken(token),
    getCodexLaunchArgs: (token: string) => mockGetCodexLaunchArgs(token),
    getCopilotLaunchArgs: (token: string) => mockGetCopilotLaunchArgs(token),
    getAntigravityLaunchArgs: (token: string) => mockGetAntigravityLaunchArgs(token),
    getClaudeLaunchArgs: (token: string) => mockGetClaudeLaunchArgs(token),
    getAssistantScratchEnv: (token: string) => mockGetAssistantScratchEnv(token),
    getBypassPermissions: (token: string) => mockGetBypassPermissions(token),
    // No Assistant here has plugin tools; lifecycle.pluginAgentMcp.test.ts covers them.
    getPluginLaunchContext: () => null,
    markTerminalForToken: (token: string, terminalId: string, expectedAgentId?: string) =>
      mockMarkTerminalForToken(token, terminalId, expectedAgentId),
    unbindTerminal: (terminalId: string) => mockUnbindTerminal(terminalId),
    refuseStaleLaunch: (...args: Parameters<typeof mockRefuseStaleLaunch>) =>
      mockRefuseStaleLaunch(...args),
    isHelpTerminal: (terminalId: string) => mockIsHelpTerminal(terminalId),
    keptLauncherPresetFor: (...args: unknown[]) => mockKeptLauncher(...args),
    allowsLaunchPreset: (...args: unknown[]) => mockAllowsLaunchPreset(...args),
    launcherPresetOfTerminal: (...args: unknown[]) => mockTerminalLauncher(...args),
    recordLaneLaunchForToken: (...args: Parameters<typeof mockRecordLaneLaunchForToken>) =>
      mockRecordLaneLaunchForToken(...args),
    snapshotLaneTerminals: () => mockSnapshotLaneTerminals(),
    noteQuitCapture: (lane: unknown, agentSessionId: string) =>
      mockNoteQuitCapture(lane, agentSessionId),
  },
}));

vi.mock("../../../../services/AgentAvailabilityStore.js", () => ({
  getAgentAvailabilityStore: () => ({ isHelpTerminal: () => false }),
}));

vi.mock("../../../../services/McpServerService.js", () => ({
  mcpServerService: {
    get isRunning() {
      return mockIsRunning();
    },
    get currentPort() {
      return mockCurrentPort();
    },
    ensureReady: () => mockEnsureReady(),
    setPaneWorkspaceBindingResolver: (...args: unknown[]) =>
      mockSetPaneWorkspaceBindingResolver(...args),
    setPaneOwnershipPrincipalResolver: (resolver: ((token: string) => string | null) | null) =>
      mockSetPaneOwnershipPrincipalResolver(resolver),
    setPaneTerminalResolver: (resolver: ((token: string) => string | null) | null) =>
      mockSetPaneTerminalResolver(resolver),
    setWorkerPrincipalResolver: (resolver: ((paneId: string) => string | null) | null) =>
      mockSetWorkerPrincipalResolver(resolver),
    revokePaneBearer: (principal: string) => mockRevokePaneBearer(principal),
  },
}));

vi.mock("../../../../services/McpPaneConfigService.js", () => ({
  mcpPaneConfigService: {
    preparePaneConfig: (...args: unknown[]) => mockPreparePaneConfig(...args),
    revokePaneConfig: (paneId: string) => mockRevokePaneConfig(paneId),
    registerPaneWorkspaceBinding: (token: string, binding: unknown) =>
      mockRegisterPaneWorkspaceBinding(token, binding),
    getOwnershipPrincipalForToken: (token: string) => mockGetOwnershipPrincipalForToken(token),
    getPaneIdForToken: (token: string) => mockGetPaneIdForToken(token),
    getLaunchPrincipal: (paneId: string) => mockGetLaunchPrincipal(paneId),
    setOwnershipPrincipalRevokedListener: (listener: ((principal: string) => void) | null) =>
      mockSetOwnershipPrincipalRevokedListener(listener),
  },
}));

// Plugin-agent `${settings:*}` resolution (#10619). The real pluginAgentRegistry
// is used (a plugin agent is registered per-test); only the heavy PluginService
// dynamic import is stubbed to a controllable resolveSettingTemplate.
const {
  mockResolveSettingTemplate,
  mockWaitForCatalogWithin,
  mockWaitForProjectPlugins,
  mockStartPluginHostOnce,
} = vi.hoisted(() => ({
  mockResolveSettingTemplate: vi.fn<(pluginId: string, settingId: string) => Promise<string>>(),
  mockWaitForCatalogWithin: vi.fn(async (_ms: number) => {}),
  mockWaitForProjectPlugins: vi.fn(async (_projectId: string, _ms: number) => true),
  mockStartPluginHostOnce: vi.fn(async () => {}),
}));
const { mockArmWhenDoneLaunch } = vi.hoisted(() => ({
  mockArmWhenDoneLaunch: vi.fn(() => true),
}));
const { mockNoteContinuationLaunch, mockPrepareContinuationLaunch } = vi.hoisted(() => ({
  mockNoteContinuationLaunch: vi.fn(),
  mockPrepareContinuationLaunch: vi.fn(async () => {}),
}));
vi.mock("../../../../services/codexLimitContinuation/codexLimitContinuationLive.js", () => ({
  noteContinuationLaunch: mockNoteContinuationLaunch,
  prepareContinuationLaunch: mockPrepareContinuationLaunch,
}));
vi.mock("../../../../services/terminalWhenDone/terminalWhenDoneLive.js", () => ({
  armWhenDoneLaunch: mockArmWhenDoneLaunch,
}));

vi.mock("../../../../services/PluginService.js", () => ({
  pluginService: {
    resolveSettingTemplate: (pluginId: string, settingId: string) =>
      mockResolveSettingTemplate(pluginId, settingId),
    waitForCatalogWithin: (ms: number) => mockWaitForCatalogWithin(ms),
    waitForProjectPlugins: (projectId: string, ms: number) =>
      mockWaitForProjectPlugins(projectId, ms),
  },
}));
vi.mock("../../../../window/globalServicesInit.js", () => ({
  startPluginHostOnce: mockStartPluginHostOnce,
}));

import { ipcMain } from "electron";
import {
  registerPluginAgents,
  clearPluginAgentRegistryForTests,
} from "../../../../../shared/config/pluginAgentRegistry.js";
import {
  clearPluginContributionScope,
  setPluginContributionScope,
} from "../../../../services/plugin/PluginContributionBroadcaster.js";
import { resolveRecipeSettingEnv } from "../pluginLaunchEnv.js";
import {
  clearPluginRecipeRegistry,
  registerPluginRecipes,
} from "../../../../services/plugin/PluginRecipeRegistry.js";
import { AGENT_REGISTRY, setUserRegistry } from "../../../../../shared/config/agentRegistry.js";
import { CHANNELS } from "../../../channels.js";
import { TRASH_TTL_MS } from "../../../../../shared/config/trash.js";
import { registerTerminalLifecycleHandlers } from "../lifecycle.js";
import { registerRemoteService } from "../../../../remote/runtime.js";
import { setAgentVersionService } from "../../../../window/serviceRefs.js";
import {
  _resetRelayRemovalLaunchesForTesting,
  noteRelayRemovalLaunch,
  takeRelayRemovalLaunch,
} from "../../../../services/pty/relayRemovalLaunches.js";
import type { HandlerDependencies } from "../../../types.js";
import {
  _resetScheduledRunAdmissionForTest,
  reserveScheduledLaunch,
} from "../../../../services/scheduledRuns/scheduledRunAdmission.js";
import {
  disposeLifecycleLedger,
  getLifecycleLedger,
  ledgerFactsFromSpawnOptions,
} from "../../../../services/pty/lifecycleLedger.js";
import {
  publishHelpSessionService,
  resetHelpSessionRuntimeForTests,
} from "../../../../services/helpSessionRuntime.js";

// The service publishes itself as its module loads; its mock is published in
// its place, so code reading the loaded service finds the mock.
beforeEach(async () => {
  resetHelpSessionRuntimeForTests();
  const { helpSessionService } = await import("../../../../services/HelpSessionService.js");
  publishHelpSessionService(helpSessionService);
});

function getSpawnHandler() {
  const calls = (ipcMain.handle as unknown as { mock: { calls: Array<[string, unknown]> } }).mock
    .calls;
  const spawnCall = calls.find((c) => c[0] === CHANNELS.TERMINAL_SPAWN);
  return spawnCall?.[1] as unknown as (
    event: Electron.IpcMainInvokeEvent,
    options: Record<string, unknown>
  ) => Promise<string>;
}

beforeEach(() => {
  mockEnsureReady.mockReset();
  mockRecordLaneLaunchForToken.mockClear();
  mockEnsureReady.mockResolvedValue(false);
});

describe("terminal spawn handler - projectId resolution", () => {
  const projectA = { id: "project-a-id", name: "Project A", path: "/projects/a" };
  const projectB = { id: "project-b-id", name: "Project B", path: "/projects/b" };

  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue(projectB);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  it("uses explicit projectId when provided and valid", async () => {
    mockGetProjectById.mockReturnValue(projectA);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
    });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.projectId).toBe("project-a-id");
  });

  it("tells the client whether the run has its first prompt (#15521)", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();

    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
      hasFirstPrompt: true,
    });
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
    });

    expect(ptyClient.spawn.mock.calls[0][1].hasFirstPrompt).toBe(true);
    expect(ptyClient.spawn.mock.calls[1][1].hasFirstPrompt).toBeUndefined();
  });

  it("records each spawned launch's resume intent (#12433)", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);

    const id = await getSpawnHandler()({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
      command: "codex",
    });

    // After the spawn, whose generation the intent is keyed to.
    expect(noteTerminalLaunchMock).toHaveBeenCalledTimes(1);
    expect(noteTerminalLaunchMock).toHaveBeenCalledWith(id, {
      command: ptyClient.spawn.mock.calls[0][1].command,
      agentSessionId: undefined,
    });
    expect(ptyClient.spawn.mock.invocationCallOrder[0]).toBeLessThan(
      noteTerminalLaunchMock.mock.invocationCallOrder[0]!
    );
  });

  it("records nothing when the spawn itself throws", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    mockRevokePaneConfig.mockResolvedValue(undefined);
    ptyClient.spawn.mockImplementation(() => {
      throw new Error("host gone");
    });
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);

    await expect(
      getSpawnHandler()({} as Electron.IpcMainInvokeEvent, {
        projectId: "project-a-id",
        cols: 80,
        rows: 24,
        command: "codex",
      })
    ).rejects.toThrow(/Failed to spawn terminal/);
    expect(noteTerminalLaunchMock).not.toHaveBeenCalled();
  });

  it("places a spawn naming no project in the window that asked, not the Host's current one", async () => {
    mockGetProjectById.mockImplementation((id: string) => (id === projectA.id ? projectA : null));
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);

    await getSpawnHandler()({ projectId: projectA.id } as unknown as Electron.IpcMainInvokeEvent, {
      cols: 80,
      rows: 24,
    });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(ptyClient.spawn.mock.calls[0][1].projectId).toBe(projectA.id);
    expect(mockGetProjectSettings).toHaveBeenCalledWith(projectA.id);
    expect(mockGetCurrentProject).not.toHaveBeenCalled();
  });

  // #17926: a window showing no project has nothing anyone controls, so its
  // terminal is placed in none, never in whatever project some window last showed.
  it("places a spawn from a window showing no project in none", async () => {
    const os = await import("os");
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);

    // A blank binding is no project either, as the lease gate reads it.
    for (const event of [{}, { projectId: "  " }]) {
      await getSpawnHandler()(event as unknown as Electron.IpcMainInvokeEvent, {
        cols: 80,
        rows: 24,
      });
    }

    expect(ptyClient.spawn).toHaveBeenCalledTimes(2);
    for (const [, spawnArgs] of ptyClient.spawn.mock.calls) {
      // Null, not left out: PtyClient hands a spawn naming nothing its active project.
      expect(spawnArgs.projectId).toBeNull();
      expect(spawnArgs.cwd).toBe(os.homedir());
    }
    expect(mockGetProjectSettings).not.toHaveBeenCalled();
  });

  // A scratch id is a legitimate owner that resolves to no Project. Retargeting it to
  // whatever is globally current would hand the terminal to the wrong workspace — and
  // let that workspace's delete kill it — so an explicit id is preserved as-is (#11079).
  it("preserves an explicit workspace id that resolves to no project, without retargeting", async () => {
    mockGetProjectById.mockReturnValue(null);
    mockGetCurrentProject.mockReturnValue(projectB);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "scratch-uuid",
      cwd: "/tmp/scratches/scratch-uuid",
      cols: 80,
      rows: 24,
    });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.projectId).toBe("scratch-uuid");
    // and must not inherit the current project's identity or working directory
    expect(spawnArgs.projectId).not.toBe(projectB.id);
    expect(spawnArgs.cwd).not.toBe(projectB.path);
  });

  it("does not fetch project settings for an explicit id that is not a registered project", async () => {
    mockGetProjectById.mockReturnValue(null);
    mockGetCurrentProject.mockReturnValue(projectB);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "scratch-uuid",
      cwd: "/tmp/scratches/scratch-uuid",
      cols: 80,
      rows: 24,
    });

    expect(mockGetProjectSettings).not.toHaveBeenCalled();
  });

  it("keeps the explicit workspace id when there is no current project either", async () => {
    mockGetProjectById.mockReturnValue(null);
    mockGetCurrentProject.mockReturnValue(null);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "scratch-uuid",
      cols: 80,
      rows: 24,
    });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.projectId).toBe("scratch-uuid");
  });

  it("fetches project settings using resolved projectId, not current project", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    mockGetCurrentProject.mockReturnValue(projectB);
    mockGetProjectSettings.mockResolvedValue({
      terminalSettings: { shell: "/bin/bash" },
    });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
    });

    expect(mockGetProjectSettings).toHaveBeenCalledWith("project-a-id");
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.shell).toBe("/bin/bash");
  });

  it("still spawns a plain shell when the project's settings can't be read", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    mockGetProjectSettings.mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    );
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      projectId: "project-a-id",
      cols: 80,
      rows: 24,
    });
    warnSpy.mockRestore();

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(ptyClient.spawn.mock.calls[0][1].shell).not.toBe("/bin/bash");
  });
});

// A request naming both a projectId and a worktreeId asserts a relationship
// between them, and main used to forward it unchecked — so a terminal could be
// stamped with another project's worktree and journal a cross-project resume
// record on close. Main verifies the claim; the renderer still chooses.
describe("terminal spawn handler - worktree/project ownership (#11653)", () => {
  const projectA = { id: "project-a-id", name: "Project A", path: "/projects/a" };
  const projectB = { id: "project-b-id", name: "Project B", path: "/projects/b" };
  const lightweightProject = {
    id: "lightweight-id",
    name: "Notes",
    path: "/folders/notes",
    gitBacked: false as const,
  };

  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let worktreeService: { isWorktreeOwnedByProject: ReturnType<typeof vi.fn> };
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const spawnArgsOf = () => ptyClient.spawn.mock.calls[0][1];

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    worktreeService = { isWorktreeOwnedByProject: vi.fn() };
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  // Pass `null` to model "no workspace client wired up" — an explicit
  // `undefined` would trigger the default parameter and silently hand the test
  // the mock service instead.
  const spawnWith = async (
    options: Record<string, unknown>,
    svc: unknown = worktreeService,
    callerProjectId?: string
  ): Promise<void> => {
    const deps = { ptyClient, worktreeService: svc } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const handler = getSpawnHandler();
    const event = callerProjectId ? { projectId: callerProjectId } : {};
    await handler(event as unknown as Electron.IpcMainInvokeEvent, {
      cols: 80,
      rows: 24,
      ...options,
    });
  };

  it("checks the claim against the resolved project's own path and id", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(true);

    await spawnWith({ projectId: "project-a-id", worktreeId: "wt-a1" });

    expect(worktreeService.isWorktreeOwnedByProject).toHaveBeenCalledWith(
      "wt-a1",
      projectA.path,
      "project-a-id"
    );
  });

  it("forwards the worktreeId when the owning project confirms it", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(true);

    await spawnWith({ projectId: "project-a-id", worktreeId: "wt-a1" });

    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  // The core of the issue: project A claiming one of project B's worktrees.
  // Uses a real directory so the handler's cwd-existence check passes — a
  // synthetic path would fall back to home and both hide whether the drop
  // relocated the terminal and emit its own warning, masking this one.
  it("drops a worktreeId the claimed project provably does not own, without relocating the terminal", async () => {
    const existingDir = process.cwd();
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(false);

    await spawnWith({
      projectId: "project-a-id",
      worktreeId: "wt-belonging-to-b",
      cwd: existingDir,
    });

    expect(spawnArgsOf().worktreeId).toBeUndefined();
    // Dropping the stamp must not become a way to fail or move the terminal.
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(spawnArgsOf().cwd).toBe(existingDir);
    expect(spawnArgsOf().projectId).toBe("project-a-id");
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("wt-belonging-to-b"));
  });

  // The verdict has to be settled BEFORE the spawn, not raced against it: a
  // floating .then() that assigns a mutable variable would still pass every
  // test whose mock resolves immediately.
  it("waits for the verdict before spawning", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    let settle: (owned: boolean | null) => void = () => {};
    worktreeService.isWorktreeOwnedByProject.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      })
    );

    const deps = { ptyClient, worktreeService } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const pending = getSpawnHandler()({} as Electron.IpcMainInvokeEvent, {
      cols: 80,
      rows: 24,
      projectId: "project-a-id",
      worktreeId: "wt-belonging-to-b",
    });

    // Let every other await in the handler drain; the spawn must still be held.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ptyClient.spawn).not.toHaveBeenCalled();

    settle(false);
    await pending;

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(spawnArgsOf().worktreeId).toBeUndefined();
  });

  // `null` is "unknown", not "mismatch" — a cold or mid-sync host must not
  // strip metadata on a guess (#11131, #11235).
  it("forwards the worktreeId when ownership is unknown", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(null);

    await spawnWith({ projectId: "project-a-id", worktreeId: "wt-a1" });

    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  it("fails open when the ownership lookup rejects", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockRejectedValue(new Error("host exited"));

    await spawnWith({ projectId: "project-a-id", worktreeId: "wt-a1" });

    // Asserted so this can't pass merely because the lookup was skipped.
    expect(worktreeService.isWorktreeOwnedByProject).toHaveBeenCalledTimes(1);
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  it("forwards the worktreeId when no workspace client is wired up", async () => {
    mockGetProjectById.mockReturnValue(projectA);

    await spawnWith({ projectId: "project-a-id", worktreeId: "wt-a1" }, null);

    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  // The pair that gets journaled is the one that matters. A caller sending only
  // a worktreeId still gets its window's project stamped beside it, so that
  // derived pair is checked too — otherwise the identical corruption arrives by
  // omitting a field.
  it("checks the pair it is about to stamp, even when the project was only derived", async () => {
    mockGetProjectById.mockReturnValue(projectB);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(true);

    await spawnWith({ worktreeId: "wt-b1" }, worktreeService, projectB.id);

    expect(worktreeService.isWorktreeOwnedByProject).toHaveBeenCalledWith(
      "wt-b1",
      projectB.path,
      projectB.id
    );
  });

  // #17926: a terminal placed in no project has no project to check a worktree
  // against, and a journaled one would count against that worktree's history.
  it("drops the worktree claim of a terminal placed in no project", async () => {
    mockGetProjectById.mockReturnValue(null);

    await spawnWith({ worktreeId: "wt-a1" });

    expect(worktreeService.isWorktreeOwnedByProject).not.toHaveBeenCalled();
    expect(spawnArgsOf().projectId).toBeNull();
    expect(spawnArgsOf().worktreeId).toBeUndefined();
  });

  // A blank id is treated as absent everywhere else in the spawn path, so it
  // must resolve — and be audited — exactly like an omitted one rather than
  // being audited against the empty string.
  it("treats a blank projectId as absent rather than as a claim on nothing", async () => {
    mockGetProjectById.mockReturnValue(projectA);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(true);

    await spawnWith({ projectId: "   ", worktreeId: "wt-a1" }, worktreeService, projectA.id);

    expect(mockGetProjectById).toHaveBeenCalledWith(projectA.id);
    expect(worktreeService.isWorktreeOwnedByProject).toHaveBeenCalledWith(
      "wt-a1",
      projectA.path,
      projectA.id
    );
  });

  // A scratch id is opaque and owns no worktrees; there is no project to ask.
  it("skips the check for an explicit workspace id that resolves to no project", async () => {
    mockGetProjectById.mockReturnValue(null);

    await spawnWith({
      projectId: "scratch-uuid",
      worktreeId: "wt-a1",
      cwd: "/tmp/scratches/scratch-uuid",
    });

    expect(worktreeService.isWorktreeOwnedByProject).not.toHaveBeenCalled();
    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  // A folder opened without git owns no worktrees, but the project row is not
  // the authority on whether it is git-backed — the host probes the folder, so
  // an external `git init` leaves a stale `gitBacked: false` beside a host
  // serving real ids. The row must not short-circuit the lookup.
  it("still asks the host about a project whose row says it is not git-backed", async () => {
    mockGetProjectById.mockReturnValue(lightweightProject);
    worktreeService.isWorktreeOwnedByProject.mockResolvedValue(true);

    await spawnWith({ projectId: "lightweight-id", worktreeId: "wt-a1" });

    expect(worktreeService.isWorktreeOwnedByProject).toHaveBeenCalledWith(
      "wt-a1",
      lightweightProject.path,
      lightweightProject.id
    );
    expect(spawnArgsOf().worktreeId).toBe("wt-a1");
  });

  it("does not check ownership when no worktreeId is claimed", async () => {
    mockGetProjectById.mockReturnValue(projectA);

    await spawnWith({ projectId: "project-a-id" });

    expect(worktreeService.isWorktreeOwnedByProject).not.toHaveBeenCalled();
    // Proves the spawn actually ran, so this can't pass via an early return.
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("terminal spawn handler - PTY pool eligibility (#7945 regression guard)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: "/tmp", name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  it("leaves shell undefined in the spawn options for plain terminals so the PTY pool can match", async () => {
    // The PTY pool gate in `acquirePtyProcess` (terminalSpawn.ts) requires
    // `!options.shell`. Promoting the renderer-side default into the spawn
    // options would silently disable the pool for every plain terminal —
    // including the cost of `where pwsh.exe` PATH probes on Windows.
    // The renderer-side `getDefaultShell()` fallback that #7945 introduced
    // is for quoting decisions only; it must not leak into spawnShell.
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      cwd: "/tmp",
      cols: 80,
      rows: 24,
    });

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.shell).toBeUndefined();
    expect(spawnArgs.command).toBeUndefined();
  });

  it("passes the explicit shell through to spawn options when one is set", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cwd: "/tmp",
        cols: 80,
        rows: 24,
        shell: "/bin/bash",
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.shell).toBe("/bin/bash");
  });
});

describe("terminal spawn handler - cwd fallback (#5139: worktree is now renderer-owned)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  it("falls back to the project's path when cwd is inaccessible", async () => {
    const os = await import("os");
    const tmpDir = os.tmpdir();
    mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({ projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent, {
      cwd: "/nonexistent/path",
      cols: 80,
      rows: 24,
    });

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.cwd).toBe(tmpDir);
  });

  it("falls back to homedir when no project path is available", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const os = await import("os");
    await handler({} as Electron.IpcMainInvokeEvent, {
      cwd: "/nonexistent/path",
      cols: 80,
      rows: 24,
    });

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.cwd).toBe(os.homedir());
  });

  it("forwards worktreeId to the pty client for session-history persistence (#5182)", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const os = await import("os");
    // From a window showing a project: one placed in none carries no worktree.
    await handler(
      { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
      {
        cwd: os.homedir(),
        cols: 80,
        rows: 24,
        worktreeId: "wt-123",
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.worktreeId).toBe("wt-123");
  });

  it("forwards a scheduled run's ids to the pty client for the session record (#15977)", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const os = await import("os");
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      { cwd: os.homedir(), cols: 80, rows: 24, scheduledRun: run } as unknown as Parameters<
        typeof handler
      >[1]
    );
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      { cwd: os.homedir(), cols: 80, rows: 24 } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn.mock.calls[0][1].scheduledRun).toEqual(run);
    expect(ptyClient.spawn.mock.calls[1][1].scheduledRun).toBeUndefined();
  });

  describe("a scheduled run's first spawn (#15978)", () => {
    afterEach(() => {
      _resetScheduledRunAdmissionForTest();
    });

    const scheduledSpawn = (cwd: string) => ({
      id: "terminal-run-1",
      projectId: "project-1",
      cwd,
      cols: 80,
      rows: 24,
      launchAgentId: "claude",
      worktreeId: "wt-123",
      agentLaunchFlags: ["--model", "opus"],
      agentModelId: "opus",
      agentPresetId: "preset-1",
      agentSessionId: "0b6e3f9c-0d3e-4a55-8a0e-4b6ad8d6e9a1",
      scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
      handbackCode: "k7f3qa",
    });

    it("registers the run from the values it spawns with, before the PTY starts", async () => {
      registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
      const handler = getSpawnHandler();
      const os = await import("os");
      const admit = vi.fn(() => {
        expect(ptyClient.spawn).not.toHaveBeenCalled();
      });
      const reserved = reserveScheduledLaunch({
        runId: "run-1",
        scheduleId: "schedule-1",
        projectId: "project-1",
        terminalId: "terminal-run-1",
        agentId: "claude",
        admit,
      });

      await handler({} as Electron.IpcMainInvokeEvent, scheduledSpawn(os.homedir()));

      expect(admit).toHaveBeenCalledWith(
        {
          agentId: "claude",
          agentSessionId: "0b6e3f9c-0d3e-4a55-8a0e-4b6ad8d6e9a1",
          cwd: os.homedir(),
          worktreeId: "wt-123",
          agentLaunchFlags: ["--model", "opus"],
          agentModelId: "opus",
          agentPresetId: "preset-1",
        },
        "k7f3qa"
      );
      expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      expect(reserved.state()).toEqual({ kind: "registered" });
      // The launch that registered the run reports for it (#15982).
      expect(ptyClient.spawn.mock.calls[0]?.[1]).toMatchObject({
        handbackCode: "k7f3qa",
        handbackInstruction: "run",
      });

      // A restart of the run's pane spawns without registering it again, and
      // whatever code it carries is no report of the run's.
      await handler({} as Electron.IpcMainInvokeEvent, scheduledSpawn(os.homedir()));
      expect(admit).toHaveBeenCalledTimes(1);
      expect(ptyClient.spawn).toHaveBeenCalledTimes(2);
      expect(ptyClient.spawn.mock.calls[1]?.[1]).not.toHaveProperty("handbackInstruction");
    });

    it("refuses to start a run anywhere but the directory it asked for", async () => {
      mockRevokePaneConfig.mockResolvedValue(undefined);
      registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
      const handler = getSpawnHandler();
      const admit = vi.fn();
      const reserved = reserveScheduledLaunch({
        runId: "run-1",
        scheduleId: "schedule-1",
        projectId: "project-1",
        terminalId: "terminal-run-1",
        agentId: "claude",
        admit,
      });

      // The handler would fall back to home from a worktree folder that's gone.
      await expect(
        handler({} as Electron.IpcMainInvokeEvent, scheduledSpawn("/nonexistent/path"))
      ).rejects.toThrow("Failed to spawn terminal: The run's working directory is missing.");
      expect(admit).not.toHaveBeenCalled();
      expect(ptyClient.spawn).not.toHaveBeenCalled();
      expect(reserved.state().kind).toBe("refused");
    });

    it("fails the spawn when the run's registration refuses it", async () => {
      mockRevokePaneConfig.mockResolvedValue(undefined);
      registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
      const handler = getSpawnHandler();
      const os = await import("os");
      reserveScheduledLaunch({
        runId: "run-1",
        scheduleId: "schedule-1",
        projectId: "project-1",
        terminalId: "terminal-run-1",
        agentId: "claude",
        admit: () => {
          throw new Error("The project was going to sleep.");
        },
      });

      await expect(
        handler({} as Electron.IpcMainInvokeEvent, scheduledSpawn(os.homedir()))
      ).rejects.toThrow("Failed to spawn terminal: The project was going to sleep.");
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    });
  });

  it("caches the launch command as postSpawnInput for a wrapper-less shell (#11339)", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const os = await import("os");
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cwd: os.homedir(),
        cols: 80,
        rows: 24,
        // nushell can't host a startup wrapper on any platform.
        shell: "/usr/bin/nu",
        command: "claude --resume s-1",
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    // The command rides postSpawnInput (PtyClient owns the write + crash replay),
    // not an inline lifecycle-handler write.
    expect(spawnArgs.postSpawnInput).toBe("claude --resume s-1\r");
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  // On Windows an agent launch always runs through PowerShell's wrapper.
  describe.skipIf(process.platform === "win32")(
    "a built multi-line prompt typed into a wrapper-less shell (#16378)",
    () => {
      const COMMAND = `claude "$(printf '%b' 'one\\n\\ntwo\\0047s')"`;

      async function typedInto(shell: string): Promise<string | undefined> {
        registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
        const handler = getSpawnHandler();
        const os = await import("os");
        await handler(
          {} as Electron.IpcMainInvokeEvent,
          {
            cwd: os.homedir(),
            cols: 80,
            rows: 24,
            shell,
            command: COMMAND,
            launchAgentId: "claude",
          } as unknown as Parameters<typeof handler>[1]
        );
        const spawnArgs = ptyClient.spawn.mock.calls[0][1];
        // The saved command keeps the prompt's lines for a later launch elsewhere.
        expect(spawnArgs.command).toBe(COMMAND);
        return spawnArgs.postSpawnInput;
      }

      it("types a form fish reads, keeping the line breaks", async () => {
        expect(await typedInto("/usr/bin/fish")).toBe(
          `claude (printf '%b' 'one\\n\\ntwo\\0047s' | string collect)\r`
        );
      });

      it("types a double-quoted string into nushell, keeping the line breaks", async () => {
        expect(await typedInto("/usr/bin/nu")).toBe(`claude "one\\n\\ntwo's"\r`);
      });

      it("types the prompt on one line into a shell with no form to rely on", async () => {
        expect(await typedInto("/bin/tcsh")).toBe(`claude 'one  two'\\''s'\r`);
      });

      it("leaves a command that isn't an agent launch as the user wrote it", async () => {
        registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
        const handler = getSpawnHandler();
        const os = await import("os");
        await handler(
          {} as Electron.IpcMainInvokeEvent,
          {
            cwd: os.homedir(),
            cols: 80,
            rows: 24,
            shell: "/bin/tcsh",
            command: COMMAND,
          } as unknown as Parameters<typeof handler>[1]
        );
        expect(ptyClient.spawn.mock.calls[0][1].postSpawnInput).toBe(`${COMMAND}\r`);
      });
    }
  );

  it.skipIf(process.platform === "win32")(
    "omits postSpawnInput for a wrapper-capable shell — the command rides args (#11339)",
    async () => {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();
      const os = await import("os");
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cwd: os.homedir(),
          cols: 80,
          rows: 24,
          shell: "/bin/bash",
          command: "claude --resume s-1",
        } as unknown as Parameters<typeof handler>[1]
      );

      const spawnArgs = ptyClient.spawn.mock.calls[0][1];
      expect(spawnArgs.postSpawnInput).toBeUndefined();
      // The command is embedded in the shell startup args instead.
      expect(spawnArgs.args?.join(" ")).toContain("claude --resume s-1");
      expect(ptyClient.write).not.toHaveBeenCalled();
    }
  );

  describe("untouched Claude sessions (#12371)", () => {
    const SESSION = "006fdfc0-67bf-4df0-ad82-48ebfe4df184";
    const CLAUDE_STORE = "/claude-store/projects";

    async function spawnClaude(options: Record<string, unknown>) {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);
      const handler = getSpawnHandler();
      const os = await import("os");
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cwd: os.homedir(),
          cols: 80,
          rows: 24,
          launchAgentId: "claude",
          command: `claude --resume ${SESSION}`,
          ...options,
        } as unknown as Parameters<typeof handler>[1]
      );
      return { spawnArgs: ptyClient.spawn.mock.calls[0][1], cwd: os.homedir() };
    }

    it("starts a fresh conversation under the same id instead of a resume that can't open", async () => {
      findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);
      // On Windows a generated agent command is quoted for, and launched
      // through, PowerShell whatever the pane's own shell: the store is
      // resolved for that shell, and the command rides its startup arguments
      // instead of being typed in after the spawn.
      const windows = process.platform === "win32";

      const { spawnArgs, cwd } = await spawnClaude({
        shell: "/usr/bin/nu",
        agentSessionId: SESSION,
      });

      expect(findUntouchedClaudeSessionMock).toHaveBeenCalledWith(
        `claude --resume ${SESSION}`,
        "claude",
        expect.objectContaining({ cwd, agentSessionId: SESSION, projectsRoot: CLAUDE_STORE })
      );
      expect(claudeStoreMocks.resolvePaneClaudeProjectsRoot).toHaveBeenCalledWith(
        expect.objectContaining({
          shell: windows ? expect.stringMatching(/powershell\.exe$/i) : "/usr/bin/nu",
        })
      );
      expect(claudeStoreMocks.rememberClaudePaneStore).toHaveBeenCalledWith(
        expect.any(String),
        CLAUDE_STORE,
        undefined
      );
      expect(spawnArgs.command).toContain(`--session-id ${SESSION}`);
      expect(spawnArgs.command).not.toContain("--resume");
      expect(spawnArgs.postSpawnInput).toBe(windows ? undefined : `${spawnArgs.command}\r`);
      expect(spawnArgs.agentSessionId).toBe(SESSION);
    });

    it.skipIf(process.platform === "win32")(
      "rebuilds the shell wrapper from the swapped command",
      async () => {
        findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);

        const { spawnArgs } = await spawnClaude({ shell: "/bin/bash", agentSessionId: SESSION });

        const wrapped = spawnArgs.args?.join(" ") ?? "";
        expect(wrapped).toContain(`--session-id ${SESSION}`);
        expect(wrapped).not.toContain(`--resume ${SESSION}`);
      }
    );

    it("records the assigned id for a caller that only had the command", async () => {
      findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);

      const { spawnArgs } = await spawnClaude({ shell: "/usr/bin/nu" });

      expect(spawnArgs.command).toContain(`--session-id ${SESSION}`);
      expect(spawnArgs.agentSessionId).toBe(SESSION);
    });

    it("leaves the resume untouched when the conversation exists or can't be checked", async () => {
      const { spawnArgs } = await spawnClaude({ shell: "/usr/bin/nu", agentSessionId: SESSION });

      expect(spawnArgs.command).toContain(`--resume ${SESSION}`);
      expect(spawnArgs.command).not.toContain("--session-id");
      expect(spawnArgs.agentSessionId).toBe(SESSION);
    });

    it("refuses an exact resume whose conversation was never written, spawning and minting nothing (#16019)", async () => {
      findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);

      // Typed and naming the store it checked, so a resume can tell it from a failed start (#18190).
      await expect(
        spawnClaude({ shell: "/usr/bin/nu", agentSessionId: SESSION, exactResume: true })
      ).rejects.toMatchObject({
        code: "CLAUDE_CONVERSATION_NOT_FOUND",
        message: expect.stringContaining(`<store ${CLAUDE_STORE}>`),
      });
      expect(ptyClient.spawn).not.toHaveBeenCalled();
      expect(mockPreparePaneConfig).not.toHaveBeenCalled();
      expect(claudeStoreMocks.rememberClaudePaneStore).not.toHaveBeenCalled();
    });

    it("spawns an exact resume whose conversation exists as asked", async () => {
      const { spawnArgs } = await spawnClaude({
        shell: "/usr/bin/nu",
        agentSessionId: SESSION,
        exactResume: true,
      });

      expect(spawnArgs.command).toContain(`--resume ${SESSION}`);
      expect(spawnArgs.command).not.toContain("--session-id");
    });

    describe("an assistant launch, judged again at dispatch (#14981)", () => {
      const asAssistant = {
        shell: "/usr/bin/nu",
        agentSessionId: SESSION,
        exactResume: true,
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      };
      beforeEach(() => {
        mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
      });

      it("asks main for the last word right before dispatch, and starts what it lets through", async () => {
        await spawnClaude(asAssistant);

        expect(mockRefuseStaleLaunch).toHaveBeenCalledWith(
          "help-token",
          SESSION,
          expect.any(Function)
        );
        expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      });

      it.each([
        ["driven-elsewhere", "took control"],
        ["conversation-gone", "discarded or replaced"],
        ["session-ended", "ended before it started"],
      ] as const)("spawns nothing main refuses as %s, and unbinds it", async (refusal, says) => {
        mockRefuseStaleLaunch.mockReturnValueOnce(refusal);

        await expect(spawnClaude(asAssistant)).rejects.toThrow(says);
        expect(ptyClient.spawn).not.toHaveBeenCalled();
        expect(mockUnbindTerminal).toHaveBeenCalled();
      });

      it("asks of any other assistant launch without a conversation to check", async () => {
        await spawnClaude({ ...asAssistant, exactResume: undefined });

        expect(mockRefuseStaleLaunch).toHaveBeenCalledWith(
          "help-token",
          undefined,
          expect.any(Function)
        );
        expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      });

      it("spawns no other assistant launch whose view lost control of the project", async () => {
        mockRefuseStaleLaunch.mockReturnValueOnce("driven-elsewhere");

        await expect(spawnClaude({ ...asAssistant, exactResume: undefined })).rejects.toThrow(
          "took control"
        );
        expect(ptyClient.spawn).not.toHaveBeenCalled();
      });

      it("asks nothing of a launch that isn't an assistant's", async () => {
        mockValidateToken.mockImplementation(() => false);
        await spawnClaude({ ...asAssistant, exactResume: undefined, env: {} });

        expect(mockRefuseStaleLaunch).not.toHaveBeenCalled();
        expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      });
    });

    it("still spawns the resume when the lookup throws", async () => {
      findUntouchedClaudeSessionMock.mockRejectedValueOnce(new Error("store unreadable"));

      const { spawnArgs } = await spawnClaude({ shell: "/usr/bin/nu", agentSessionId: SESSION });

      expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      expect(spawnArgs.command).toContain(`--resume ${SESSION}`);
    });

    describe("a conversation stored in another account's folder (#17087)", () => {
      const STORE = { sessionId: SESSION, configDir: "/accounts/a" };
      const BY_PATH = `claude --resume '/accounts/a/projects/-work/${SESSION}.jsonl'`;

      it("reopens it by the path of the transcript found there", async () => {
        resumeFromStoreMock.mockResolvedValueOnce(BY_PATH);

        const { spawnArgs, cwd } = await spawnClaude({
          shell: "/usr/bin/nu",
          agentSessionId: SESSION,
          conversationStore: STORE,
        });

        expect(resumeFromStoreMock).toHaveBeenCalledWith(`claude --resume ${SESSION}`, STORE, cwd);
        expect(spawnArgs.command).toContain(
          `--resume '/accounts/a/projects/-work/${SESSION}.jsonl'`
        );
        expect(spawnArgs.agentSessionId).toBe(SESSION);
        expect(claudeStoreMocks.rememberClaudePaneStore).toHaveBeenCalledWith(
          expect.any(String),
          CLAUDE_STORE,
          STORE
        );
      });

      it("never starts a fresh conversation under its id when the folder doesn't answer", async () => {
        // This launch's own store doesn't hold it either, which proves nothing:
        // the CLI's refusal is the answer, not an empty conversation.
        findUntouchedClaudeSessionMock.mockResolvedValue(SESSION);
        try {
          const { spawnArgs } = await spawnClaude({
            shell: "/usr/bin/nu",
            agentSessionId: SESSION,
            conversationStore: STORE,
          });

          expect(findUntouchedClaudeSessionMock).not.toHaveBeenCalled();
          expect(spawnArgs.command).toContain(`--resume ${SESSION}`);
          expect(spawnArgs.command).not.toContain("--session-id");
          expect(claudeStoreMocks.rememberClaudePaneStore).toHaveBeenCalledWith(
            expect.any(String),
            CLAUDE_STORE,
            undefined
          );
        } finally {
          findUntouchedClaudeSessionMock.mockReset();
          findUntouchedClaudeSessionMock.mockResolvedValue(undefined);
        }
      });

      it("ignores a store that belongs to another conversation", async () => {
        const other = "1ad2578c-b710-4302-90c1-b222c4c29aa2";
        findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);

        const { spawnArgs } = await spawnClaude({
          shell: "/usr/bin/nu",
          agentSessionId: SESSION,
          conversationStore: { sessionId: other, configDir: "/accounts/a" },
        });

        expect(resumeFromStoreMock).not.toHaveBeenCalled();
        expect(spawnArgs.command).toContain(`--session-id ${SESSION}`);
      });

      it("looks nothing up for an agent other than Claude", async () => {
        await spawnClaude({
          launchAgentId: "codex",
          command: `codex resume ${SESSION}`,
          shell: "/usr/bin/nu",
          agentSessionId: SESSION,
          conversationStore: STORE,
        });

        expect(resumeFromStoreMock).not.toHaveBeenCalled();
      });
    });

    it("resolves and remembers no Claude store for a launch that isn't Claude", async () => {
      await spawnClaude({ launchAgentId: "codex", command: "codex", shell: "/usr/bin/nu" });

      expect(claudeStoreMocks.resolvePaneClaudeProjectsRoot).not.toHaveBeenCalled();
      expect(claudeStoreMocks.rememberClaudePaneStore).not.toHaveBeenCalled();
    });
  });
});

describe("terminal spawn shell-injection hardening (#6065)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: "/tmp", name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  it("rejects multi-line commands at the schema boundary", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();

    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          command: "evil\nrm -rf ~",
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/IPC validation failed: terminal:spawn/);

    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "accepts intentional shell metacharacters (pipes, redirects, env, $())",
    async () => {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();

      const command = "FOO=bar npm run dev | tee out.log; echo $(pwd)";
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: "/tmp",
          command,
        } as unknown as Parameters<typeof handler>[1]
      );

      expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
      const spawnArgs = ptyClient.spawn.mock.calls[0][1];
      expect(spawnArgs.command).toBe(command);

      // Lock the security-critical inner script template against structural
      // regressions. The shell path must be single-quoted and the user command
      // must appear verbatim between the trap markers. macOS and Linux share
      // the direct -lic form (the macOS sleep-deferral wrapper is gone).
      expect(spawnArgs.args).toEqual([
        "-lic",
        `trap : INT\n${command}\ntrap - INT\nexec '/bin/zsh' -l`,
      ]);
    }
  );

  it.skipIf(process.platform === "win32")(
    "single-quotes shell paths containing single quotes when building the launch script",
    async () => {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();

      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: "/tmp",
          shell: "/tmp/o'hare/zsh",
          command: "echo hi",
        } as unknown as Parameters<typeof handler>[1]
      );

      const spawnArgs = ptyClient.spawn.mock.calls[0][1];
      expect(spawnArgs.args[1]).toContain("exec '/tmp/o'\\''hare/zsh' -l");
    }
  );

  describe("a Decisions relay update (#16201)", () => {
    const UPDATE_ID = "daintree-decisions-update-6f1c2c4e";
    const COMMAND =
      "npx --yes @daintreehq/decisions-cli@0.3.0 update --url https://r.example.dev --protocol 1";

    async function spawnUpdate(shell: string, id = UPDATE_ID) {
      registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
      await getSpawnHandler()(
        {} as Electron.IpcMainInvokeEvent,
        { id, cols: 80, rows: 24, cwd: "/tmp", shell, command: COMMAND } as unknown as Parameters<
          ReturnType<typeof getSpawnHandler>
        >[1]
      );
      return ptyClient.spawn.mock.calls[0][1];
    }

    it.skipIf(process.platform === "win32")(
      "ends its shell with the CLI, so the pane's exit is the update's",
      async () => {
        const spawnArgs = await spawnUpdate("/bin/zsh");

        expect(spawnArgs.args).toEqual(["-lic", `trap : INT\n${COMMAND}\nexit`]);
        expect(spawnArgs.postSpawnInput).toBeUndefined();
      }
    );

    it.skipIf(process.platform === "win32")(
      "runs under sh when the configured shell can't host the wrapper",
      async () => {
        const spawnArgs = await spawnUpdate("/usr/bin/nu");

        expect(spawnArgs.shell).toBe("/bin/sh");
        expect(spawnArgs.args).toEqual(["-i", "-c", `trap : INT\n${COMMAND}\nexit`]);
        expect(spawnArgs.postSpawnInput).toBeUndefined();
      }
    );

    it.skipIf(process.platform === "win32")(
      "leaves any other pane's command to its interactive shell",
      async () => {
        const spawnArgs = await spawnUpdate("/usr/bin/nu", "daintree-decisions-deploy-6f1c2c4e");

        expect(spawnArgs.postSpawnInput).toBe(`${COMMAND}\r`);
      }
    );
  });

  // Its status is the only word of how the removal went (#16202).
  describe.skipIf(process.platform === "win32")("a Decisions relay removal", () => {
    const id = "daintree-decisions-remove-00000000-0000-4000-8000-000000000001";
    const command =
      "npx --yes @daintreehq/decisions-cli@0.3.0 remove https://relay.example.workers.dev";

    beforeEach(() => {
      _resetRelayRemovalLaunchesForTesting();
    });

    async function spawnRemoval(shell: string, spawnCommand: string | null = command) {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);
      const handler = getSpawnHandler();
      return handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          id,
          cols: 80,
          rows: 24,
          cwd: "/tmp",
          shell,
          ...(spawnCommand !== null && { command: spawnCommand }),
        } as unknown as Parameters<typeof handler>[1]
      );
    }

    it.each(["/bin/zsh", "/usr/bin/fish"])(
      "runs the CLI as the PTY's own process, whatever the shell (%s), having said so before the spawn",
      async (shell) => {
        let notedAtSpawn = false;
        ptyClient.spawn.mockImplementation(() => {
          notedAtSpawn = takeRelayRemovalLaunch(id);
        });

        await spawnRemoval(shell);

        const spawnArgs = ptyClient.spawn.mock.calls[0][1];
        expect(spawnArgs.shell).toBe("/usr/bin/env");
        expect(spawnArgs.args).toEqual(command.split(" "));
        expect(spawnArgs.postSpawnInput).toBeUndefined();
        expect(notedAtSpawn).toBe(true);
        // npm runs the bin through a script shell that reads no startup files, whatever .npmrc says.
        expect(spawnArgs.env).toMatchObject({
          npm_config_script_shell: "/bin/sh",
          NPM_CONFIG_SCRIPT_SHELL: "/bin/sh",
        });
      }
    );

    it("refuses anything but the relay removal under a removal id", async () => {
      await expect(spawnRemoval("/bin/zsh", "npx --yes some-other-cli remove x")).rejects.toThrow(
        /runs only the relay removal/
      );

      expect(ptyClient.spawn).not.toHaveBeenCalled();
      expect(takeRelayRemovalLaunch(id)).toBe(false);
    });

    it("opens a restarted removal pane, which carries no command, as a plain shell that spoils the id", async () => {
      // A removal sent before, whose spawn hadn't been answered yet.
      noteRelayRemovalLaunch(id);
      let launchAtSpawn: boolean | null = null;
      ptyClient.spawn.mockImplementation(() => {
        launchAtSpawn = takeRelayRemovalLaunch(id);
      });

      await spawnRemoval("/bin/zsh", null);

      const spawnArgs = ptyClient.spawn.mock.calls[0][1];
      expect(spawnArgs.shell).not.toBe("/usr/bin/env");
      expect(spawnArgs.env?.npm_config_script_shell).toBeUndefined();
      expect(launchAtSpawn).toBe(false);
    });

    it("never arms a removal sent after a plain shell under the same id", async () => {
      await spawnRemoval("/bin/zsh", null);
      await spawnRemoval("/bin/zsh");

      expect(ptyClient.spawn).toHaveBeenCalledTimes(2);
      expect(takeRelayRemovalLaunch(id)).toBe(false);
    });
  });
});

describe("terminal spawn rate limiting (#5352)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    waitForRateLimitSlotMock.mockResolvedValue(undefined);
    waitForBurstRateLimitSlotMock.mockResolvedValue(undefined);
    consumeRestoreQuotaMock.mockReturnValue(false);
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: "/tmp", name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  it("uses the burst token bucket so interactive bursts pass instantly and batches drain at 1/sec", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 });

    // The burst variant keeps the leaky-bucket cadence after the burst —
    // NOT the sliding-window overload, whose every-10-terminals stall #5352
    // ruled out for batch spawns.
    expect(waitForBurstRateLimitSlotMock).toHaveBeenCalledWith("terminalSpawn", 1_000, 6);
    expect(waitForRateLimitSlotMock).not.toHaveBeenCalled();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("admits one bounded recipe batch through a single rate-limit slot", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const batch = {
      spawnBatchId: "00000000-0000-4000-8000-000000000001",
      spawnBatchSize: 2,
    };
    await handler({} as Electron.IpcMainInvokeEvent, {
      id: "batch-terminal-1",
      cols: 80,
      rows: 24,
      ...batch,
    });
    await handler({} as Electron.IpcMainInvokeEvent, {
      id: "batch-terminal-2",
      cols: 80,
      rows: 24,
      ...batch,
    });

    expect(waitForBurstRateLimitSlotMock).toHaveBeenCalledTimes(1);
    expect(waitForBurstRateLimitSlotMock).toHaveBeenCalledWith(
      "terminalRecipeSpawnBatch",
      1_000,
      1
    );
    expect(ptyClient.spawn).toHaveBeenCalledTimes(2);

    await handler({} as Electron.IpcMainInvokeEvent, {
      id: "batch-terminal-overflow",
      cols: 80,
      rows: 24,
      ...batch,
    });
    expect(waitForBurstRateLimitSlotMock).toHaveBeenLastCalledWith("terminalSpawn", 1_000, 6);
  });

  it("shares one admission across a multi-worktree recipe batch", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const batch = {
      spawnBatchId: "00000000-0000-4000-8000-000000000012",
      spawnBatchSize: 12,
    };
    await handler({} as Electron.IpcMainInvokeEvent, {
      id: "bulk-terminal-1",
      cols: 80,
      rows: 24,
      ...batch,
    });
    await handler({} as Electron.IpcMainInvokeEvent, {
      id: "bulk-terminal-2",
      cols: 80,
      rows: 24,
      ...batch,
    });

    expect(waitForBurstRateLimitSlotMock).toHaveBeenCalledTimes(1);
    expect(waitForBurstRateLimitSlotMock).toHaveBeenCalledWith(
      "terminalRecipeSpawnBatch",
      1_000,
      1
    );
    expect(ptyClient.spawn).toHaveBeenCalledTimes(2);
  });

  it("rejects without calling ptyClient.spawn when the rate-limit slot rejects", async () => {
    waitForBurstRateLimitSlotMock.mockRejectedValueOnce(new Error("Spawn queue full"));

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 })
    ).rejects.toThrow("Spawn queue full");

    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("bypasses the rate limiter entirely for restore spawns", async () => {
    consumeRestoreQuotaMock.mockReturnValueOnce(true);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        restore: true,
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(waitForBurstRateLimitSlotMock).not.toHaveBeenCalled();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("terminal spawn handler - help session detection (#6524)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(false);
    mockCurrentPort.mockReturnValue(null);
    mockGetCodexLaunchArgs.mockReset();
    mockGetCodexLaunchArgs.mockReturnValue(null);
    mockGetClaudeLaunchArgs.mockReset();
    mockGetClaudeLaunchArgs.mockReturnValue([]);
    mockGetAntigravityLaunchArgs.mockReset();
    mockGetAntigravityLaunchArgs.mockReturnValue(null);
    mockGetBypassPermissions.mockReset();
    mockGetBypassPermissions.mockReturnValue(false);
    mockMarkTerminalForToken.mockReset();
    mockMarkTerminalForToken.mockReturnValue(true);
    mockIsHelpTerminal.mockReset();
    mockIsHelpTerminal.mockReturnValue(false);
    mockUnbindTerminal.mockReset();
    mockGetAssistantScratchEnv.mockReset();
    mockGetAssistantScratchEnv.mockReturnValue(null);
  });

  // As PtyClient.spawn does once it sends the spawn: a refused one mints none.
  const spawnSends = () =>
    ptyClient.spawn.mockImplementation(
      (id: string, options: Parameters<typeof ledgerFactsFromSpawnOptions>[0]) => {
        getLifecycleLedger().recordLaunch(id, ledgerFactsFromSpawnOptions(options));
      }
    );

  it("skips per-pane MCP injection when DAINTREE_MCP_TOKEN is a valid help token (session-dir owns the .mcp.json)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    // No flag rewriting on core help launches — Claude Code's normal
    // cwd discovery loads the session-dir .mcp.json that HelpSessionService
    // already wrote.
    expect(spawnArgs.command).toBe("claude");
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("stamps isAssistantTerminal on the spawn so teardown paths can recognise it", async () => {
    // #12183: the spawn handler already knew this was the assistant (it is
    // what gates MCP command mutation) but threw the answer away, so the
    // session journal and hydration's orphan adoption treated the overlay's
    // PTY as an ordinary agent pane. Sealing it onto the record is what lets
    // those paths recognise it from a pre-kill snapshot.
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn.mock.calls[0][1].isAssistantTerminal).toBe(true);
  });

  it("keeps the assistant stamp across a restart, which respawns without the token", async () => {
    // `buildRestartEnv` rebuilds the env from global + project + runtime vars
    // only, so a restarted assistant arrives with no DAINTREE_MCP_TOKEN and
    // `isHelpLaunch` is false. The live binding survives the restart's kill
    // and is what keeps the record honest — without it, Restart All Terminals
    // would silently strip the assistant's identity and reopen #12183.
    mockIsHelpTerminal.mockImplementation((id) => id === "assistant-term");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        id: "assistant-term",
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn.mock.calls[0][1].isAssistantTerminal).toBe(true);
  });

  it("does not stamp isAssistantTerminal on an ordinary agent launch", async () => {
    // The same agent binary, launched by the user into the grid, must stay
    // journalable and adoptable — `launchAgentId` alone cannot tell them apart.
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn.mock.calls[0][1].isAssistantTerminal).toBe(false);
  });

  it("appends --dangerously-skip-permissions when help session bypassPermissions is true", async () => {
    mockValidateToken.mockImplementation((token) => (token === "bypass-token" ? "full" : false));
    mockGetBypassPermissions.mockImplementation((token) => token === "bypass-token");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "bypass-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toContain("--dangerously-skip-permissions");
    expect(spawnArgs.command).not.toContain("--strict-mcp-config");
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("appends --dangerously-skip-permissions even at core tier when bypassPermissions is on", async () => {
    // Tier and bypassPermissions are decoupled (#7532): a core session with
    // bypass on should still skip the CLI confirmation gate.
    mockValidateToken.mockImplementation((token) =>
      token === "bypass-core-token" ? "core" : false
    );
    mockGetBypassPermissions.mockImplementation((token) => token === "bypass-core-token");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "bypass-core-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toContain("--dangerously-skip-permissions");
  });

  it("does NOT append --dangerously-skip-permissions when tier=full but bypassPermissions=false", async () => {
    // Tier and bypassPermissions are decoupled (#7532): a full session can
    // still respect Claude's permission gate.
    mockValidateToken.mockImplementation((token) => (token === "full-no-bypass" ? "full" : false));
    mockGetBypassPermissions.mockImplementation(() => false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "full-no-bypass" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("claude");
    expect(spawnArgs.command).not.toContain("--dangerously-skip-permissions");
  });

  it("strips --dangerously-skip-permissions from help launches with bypass off, even if it leaked in via agent settings", async () => {
    // The session-snapshotted bypassPermissions flag is the source of
    // truth. If a user has Claude's global `dangerousEnabled` on, the
    // renderer's command generator may include `--dangerously-skip-permissions`,
    // and a help session with bypass off must strip it so the assistant
    // doesn't silently bypass permission prompts.
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetBypassPermissions.mockImplementation(() => false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --dangerously-skip-permissions",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("claude");
    expect(spawnArgs.command).not.toContain("--dangerously-skip-permissions");
  });

  it("strips the terminal setting's Auto args from help launches, keeping the assistant's own bypass choice (#17435)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "full" : false));
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const handler = getSpawnHandler();
    const spawnWith = async (command: string, bypass: boolean) => {
      mockGetBypassPermissions.mockImplementation(() => bypass);
      ptyClient.spawn.mockClear();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command,
          launchAgentId: "claude",
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      );
      return ptyClient.spawn.mock.calls[0][1].command as string;
    };

    expect(await spawnWith("claude --permission-mode 'auto' --model opus", false)).toBe(
      "claude --model opus"
    );
    expect(await spawnWith("claude --permission-mode=auto", true)).toBe(
      "claude --dangerously-skip-permissions"
    );
    // Another mode the user picked for the assistant isn't the Auto setting's.
    expect(await spawnWith("claude --permission-mode plan", false)).toBe(
      "claude --permission-mode plan"
    );
    // A brief that mentions the flag is one quoted word, and stays.
    expect(await spawnWith("claude 'Explain --permission-mode auto to me'", false)).toBe(
      "claude 'Explain --permission-mode auto to me'"
    );
  });

  it("strips the Auto args from a restarted assistant, which respawns without its help token (#17435)", async () => {
    mockIsHelpTerminal.mockImplementation((id) => id === "assistant-term");
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        id: "assistant-term",
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --permission-mode 'auto'",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );
    expect(ptyClient.spawn.mock.calls[0][1].command).toBe("claude");
  });

  it("strips Codex's Auto flag from a fresh assistant launch too", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "full" : false));
    mockGetBypassPermissions.mockImplementation(() => false);
    mockGetCodexLaunchArgs.mockImplementation(() => []);
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "codex --approve-for-me --search",
        launchAgentId: "codex",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );
    expect(ptyClient.spawn.mock.calls[0][1].command).not.toContain("--approve-for-me");
    expect(ptyClient.spawn.mock.calls[0][1].command).toContain("--search");
  });

  it("keeps the Auto args on an ordinary agent launch", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "codex --approve-for-me",
        launchAgentId: "codex",
      } as unknown as Parameters<typeof handler>[1]
    );
    expect(ptyClient.spawn.mock.calls[0][1].command).toContain("--approve-for-me");
  });

  it("strips a lookalike --dangerously-skip-permissions=false from help launches with bypass off", async () => {
    // Defense-in-depth: a customArgs lookalike like
    // `--dangerously-skip-permissions=false` could survive a substring-only
    // check. The strip must use a token-boundary regex that also matches
    // `--flag=value` forms.
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetBypassPermissions.mockImplementation(() => false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --dangerously-skip-permissions=false --resume abc",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).not.toContain("--dangerously-skip-permissions");
    expect(spawnArgs.command).toContain("--resume abc");
  });

  it("keeps a prompt's own spacing when stripping the bypass flag from a help launch (#16378)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetBypassPermissions.mockImplementation(() => false);
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);

    const prompt = `"$(printf '%b' 'if x:\\n    indented  twice')"`;
    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: `claude --dangerously-skip-permissions --model x ${prompt}`,
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn.mock.calls[0][1].command).toContain(`claude --model x ${prompt}`);
  });

  it("strips lookalike =false and appends canonical --dangerously-skip-permissions when bypass is on", async () => {
    // Strip-first then conditionally append guarantees the session's
    // bypass preference wins over a smuggled `=false` form in customArgs.
    mockValidateToken.mockImplementation((token) => (token === "bypass-token" ? "core" : false));
    mockGetBypassPermissions.mockImplementation((token) => token === "bypass-token");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --dangerously-skip-permissions=false --resume abc",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "bypass-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    // No `=false` lookalike survives.
    expect(spawnArgs.command).not.toContain("--dangerously-skip-permissions=false");
    // Canonical flag is present as a standalone token.
    expect(spawnArgs.command).toMatch(/(^|\s)--dangerously-skip-permissions(\s|$)/);
    expect(spawnArgs.command).toContain("--resume abc");
  });

  it("keeps a help launch's enrichment when an untouched session starts fresh (#12371)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "bypass-token" ? "core" : false));
    mockGetBypassPermissions.mockImplementation((token) => token === "bypass-token");
    const session = "006fdfc0-67bf-4df0-ad82-48ebfe4df184";
    findUntouchedClaudeSessionMock.mockResolvedValueOnce(session);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: `claude --resume ${session}`,
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "bypass-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toMatch(/(^|\s)--dangerously-skip-permissions(\s|$)/);
    expect(spawnArgs.command).toContain(`--session-id ${session}`);
    expect(spawnArgs.command).not.toContain("--resume");
    expect(spawnArgs.agentSessionId).toBe(session);
  });

  it("refuses to spawn when DAINTREE_MCP_TOKEN is present but invalid for an assistant-supported launch (#7509)", async () => {
    // Models the orphan-backend scenario: the renderer provisioned a session,
    // a sibling provision displaced it, then the renderer's spawn IPC arrived
    // carrying the now-revoked token. Falling back to per-pane MCP injection
    // here would resurrect the bug — silently spawning an unmanaged Claude
    // instance in the assistant's slot without single-backend enforcement.
    // The handler must refuse so the renderer is forced to provision fresh.
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
          env: { DAINTREE_MCP_TOKEN: "stale-or-spoofed" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/Daintree Assistant session token is invalid/);

    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("refuses a help token while the help-session service has not loaded, without asking it", async () => {
    // Only the service mints help tokens, so one arriving before it loads is
    // stale or spoofed. A token the mock would accept proves the handler
    // decided without consulting it.
    resetHelpSessionRuntimeForTests();
    mockValidateToken.mockReturnValue("core");
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
          env: { DAINTREE_MCP_TOKEN: "minted-before-load" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/Daintree Assistant session token is invalid/);

    expect(mockValidateToken).not.toHaveBeenCalled();
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("refuses a help token on a stable agent excluded for its injection mode (#12262)", async () => {
    // The token is VALID here — the refusal is about the agent, not the bearer.
    // This agent clears the tier gate but declares a mode Daintree implements
    // for no third party, so narrowing `getAssistantWiredAgentIds` drops it and
    // `isAssistantAgent` goes false. The rejection used to hang off that same
    // flag, which would have let this spawn land on the ordinary launch path
    // with a live help bearer in its env and no MCP wiring of any kind.
    setUserRegistry({
      "byo-agent": {
        id: "byo-agent",
        name: "BYO Agent",
        command: "byo",
        color: "#FF8800",
        iconId: "custom",
        supportsContextInjection: true,
        supports: {
          mcpInjection: "cli-flags",
          settingsOverlay: false,
          permissionBypass: false,
          trustDialog: false,
          versionProbe: true,
          tier: "stable",
        },
      },
    });
    mockValidateToken.mockReturnValue("core");
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    try {
      await expect(
        handler(
          {} as Electron.IpcMainInvokeEvent,
          {
            cols: 80,
            rows: 24,
            cwd: tmpDir,
            command: "byo",
            launchAgentId: "byo-agent",
            env: { DAINTREE_MCP_TOKEN: "live-help-token" },
          } as unknown as Parameters<typeof handler>[1]
        )
      ).rejects.toThrow(/Daintree Assistant session token is invalid/);
    } finally {
      setUserRegistry({});
    }

    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("still launches a deprecated-tier agent carrying a user's own DAINTREE_MCP_TOKEN (#12262)", async () => {
    // Gemini could never provision a help session, so it must keep launching
    // even when the user has that variable in a preset or project env. Keying
    // the rejection off "declares any supports" instead of the pre-#12262
    // admission set would have broken this ordinary launch.
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "gemini",
        launchAgentId: "gemini",
        env: { DAINTREE_MCP_TOKEN: "users-own-external-key" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn).toHaveBeenCalled();
  });

  it("leaves a plain shell carrying a stray DAINTREE_MCP_TOKEN alone (#12262)", async () => {
    // A terminal with no launch agent declares no `supports` at all, so it is
    // outside the rejection either way.
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "bash",
        env: { DAINTREE_MCP_TOKEN: "inherited-from-profile" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn).toHaveBeenCalled();
    const env = ptyClient.spawn.mock.calls[0][1].env;
    expect(env?.DAINTREE_MCP_TOKEN).toBe("inherited-from-profile");
    expect(env?.DAINTREE_MCP_URL).toBeUndefined();
  });

  it("starts MCP on demand before injecting config for restored Claude agent spawns", async () => {
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(false);
    mockCurrentPort.mockReturnValue(45454);
    mockEnsureReady.mockImplementation(async () => {
      mockIsRunning.mockReturnValue(true);
      return true;
    });
    mockPreparePaneConfig.mockResolvedValue({
      configPath: "/tmp/pane-config.json",
      args: ["--mcp-config", "/tmp/pane-config.json"],
      env: {},
      token: "pane-token",
    });
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    // The pane's window shows p1, so the launch reads p1's settings.
    mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
      {
        id: "restored-pane",
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        restore: true,
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(mockEnsureReady).toHaveBeenCalledTimes(1);
    expect(mockPreparePaneConfig).toHaveBeenCalledWith({
      paneId: "restored-pane",
      port: 45454,
      tier: "core",
      injection: { format: "claude-mcp-config" },
      inheritedEnv: expect.any(Object),
      cwd: expect.any(String),
    });
    expect(spawnArgs.command).toContain("--mcp-config");
    expect(spawnArgs.env?.DAINTREE_MCP_TOKEN).toBe("pane-token");
    expect(spawnArgs.env?.DAINTREE_MCP_URL).toBe("http://127.0.0.1:45454/mcp");
  });

  it.each([
    ["workbench", "core"],
    ["action", "core"],
    ["system", "full"],
  ] as const)(
    "mints the pane bearer at the current tool set for a pre-split project tier (%s → %s)",
    async (stored, expected) => {
      // Project files written before the core/full split still carry the
      // ladder names; the pane must be served the equivalent set, not refused
      // or silently dropped to "off".
      mockValidateToken.mockReturnValue(false);
      mockIsRunning.mockReturnValue(true);
      mockCurrentPort.mockReturnValue(45454);
      mockPreparePaneConfig.mockResolvedValue({
        configPath: "/tmp/pane-config.json",
        args: ["--mcp-config", "/tmp/pane-config.json"],
        env: {},
        token: "pane-token",
      });
      mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: stored });

      // The pane's window shows p1, so the launch reads p1's settings.
      mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();
      await handler(
        { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
        {
          id: "legacy-tier-pane",
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
        } as unknown as Parameters<typeof handler>[1]
      );

      expect(mockPreparePaneConfig).toHaveBeenCalledWith({
        paneId: "legacy-tier-pane",
        port: 45454,
        tier: expected,
        injection: { format: "claude-mcp-config" },
        inheritedEnv: expect.any(Object),
        cwd: expect.any(String),
      });
      expect(ptyClient.spawn.mock.calls[0][1].env?.DAINTREE_MCP_TOKEN).toBe("pane-token");
    }
  );

  it.each([
    [{ daintreeMcpTier: "full", daintreeMcpSkipConfirmations: true }, true],
    [{ daintreeMcpTier: "full" }, false],
    // Only Full carries it: a dormant opt-in below Full must not reach the pane.
    [{ daintreeMcpTier: "core", daintreeMcpSkipConfirmations: true }, false],
  ])(
    "binds the pane's skip-confirmations setting from %o at launch (#12876)",
    async (settings, expected) => {
      mockValidateToken.mockReturnValue(false);
      mockIsRunning.mockReturnValue(true);
      mockCurrentPort.mockReturnValue(45454);
      mockPreparePaneConfig.mockResolvedValue({
        configPath: "/tmp/pane-config.json",
        args: ["--mcp-config", "/tmp/pane-config.json"],
        env: {},
        token: "pane-token",
      });
      mockGetProjectSettings.mockResolvedValue(settings);

      // The pane's window shows p1, so the launch reads p1's settings.
      mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();
      await handler(
        { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
        {
          id: "skip-confirm-pane",
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
        } as unknown as Parameters<typeof handler>[1]
      );

      const binding = mockRegisterPaneWorkspaceBinding.mock.calls.at(-1)?.[1] as
        | Record<string, unknown>
        | undefined;
      expect(binding).toBeDefined();
      expect(binding?.skipConfirmations === true).toBe(expected);
    }
  );

  it("continues without per-pane MCP injection when MCP cannot be made ready", async () => {
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(false);
    mockCurrentPort.mockReturnValue(null);
    mockEnsureReady.mockResolvedValue(false);
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    // The pane's window shows p1, so the launch reads p1's settings.
    mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(mockEnsureReady).toHaveBeenCalledTimes(1);
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
    expect(spawnArgs.command).toBe("claude");
    expect(spawnArgs.env?.DAINTREE_MCP_TOKEN).toBeUndefined();
    expect(spawnArgs.env?.DAINTREE_MCP_URL).toBeUndefined();
  });

  it("hands the pane the control endpoint beside its bearer, on the port the server bound", async () => {
    // A script the agent runs (`daintree call`, a git hook) inherits the pair.
    // The listener moves off its default port when that one is taken, and a
    // URL already in the env (a preset, a project) must not split the pair.
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45461);
    mockPreparePaneConfig.mockResolvedValue({
      configPath: "/tmp/pane-config.json",
      args: ["--mcp-config", "/tmp/pane-config.json"],
      env: {},
      token: "pane-token",
    });
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });

    // The pane's window shows p1, so the launch reads p1's settings.
    mockGetProjectById.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
      {
        id: "url-pane",
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_URL: "http://127.0.0.1:1/stale" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const env = ptyClient.spawn.mock.calls[0][1].env;
    expect(env?.DAINTREE_MCP_TOKEN).toBe("pane-token");
    expect(env?.DAINTREE_MCP_URL).toBe("http://127.0.0.1:45461/mcp");
  });

  it("appends Codex MCP -c flags to a Codex help-session spawn", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetCodexLaunchArgs.mockImplementation((token) =>
      token === "help-token"
        ? [
            "-c",
            'mcp_servers.daintree.url="http://127.0.0.1:45454/mcp"',
            "-c",
            'mcp_servers.daintree.bearer_token_env_var="DAINTREE_MCP_TOKEN"',
          ]
        : null
    );

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "codex",
        launchAgentId: "codex",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    // Args are shell-quoted with single quotes; the inner double quotes
    // (from TOML literals) are preserved as-is inside the single-quote
    // wrapping.
    expect(spawnArgs.command).toContain(`'mcp_servers.daintree.url="http://127.0.0.1:45454/mcp"'`);
    expect(spawnArgs.command).toContain(
      `'mcp_servers.daintree.bearer_token_env_var="DAINTREE_MCP_TOKEN"'`
    );
    // Token must NEVER appear in argv — it's read from PTY env via bearer_token_env_var.
    expect(spawnArgs.command).not.toContain("help-token");
    // No per-pane MCP injection: the help session owns the MCP wiring.
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("appends --dangerously-bypass-approvals-and-sandbox when bypassPermissions is on for a Codex help launch", async () => {
    mockValidateToken.mockImplementation((token) => (token === "full-token" ? "full" : false));
    mockGetBypassPermissions.mockImplementation((token) => token === "full-token");
    mockGetCodexLaunchArgs.mockReturnValue([]);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "codex",
        launchAgentId: "codex",
        env: { DAINTREE_MCP_TOKEN: "full-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toContain("--dangerously-bypass-approvals-and-sandbox");
  });

  it("does not query Codex launch args for a non-help Codex launch", async () => {
    mockValidateToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "codex",
        launchAgentId: "codex",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockGetCodexLaunchArgs).not.toHaveBeenCalled();
  });

  it("refuses to spawn when getCodexLaunchArgs returns null — cross-agent token reuse signal (#7533)", async () => {
    // `null` from the agent-specific arg accessor with a valid help token
    // means the token belongs to a different agent. Spawning Codex without
    // its MCP wiring would silently degrade the help session — fail hard.
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetCodexLaunchArgs.mockReturnValue(null);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "codex",
          launchAgentId: "codex",
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/does not belong to a Codex session/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("appends the lane's --mcp-config to a Claude help launch, shell-quoted", async () => {
    // Every lane of a project shares one session directory, so Claude's MCP
    // wiring — with its literal per-lane bearer — cannot come from the cwd's
    // `.mcp.json`. It arrives as a per-lane file through this flag instead.
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetClaudeLaunchArgs.mockReturnValue([
      "--mcp-config",
      "/Users/me/Library/help-sessions/abc123/.lanes/slot-1.mcp.json",
    ]);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockGetClaudeLaunchArgs).toHaveBeenCalledWith("help-token");
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    // Both args are shell-quoted on the way in, so match the pieces rather
    // than one exact spelling of the quoting.
    expect(spawnArgs.command).toMatch(/^claude /);
    expect(spawnArgs.command).toContain("--mcp-config");
    expect(spawnArgs.command).toContain("help-sessions/abc123/.lanes/slot-1.mcp.json");
    // Still the help path, never the per-pane one.
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("refuses to spawn a Claude help session when getClaudeLaunchArgs returns null — cross-agent token reuse", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetClaudeLaunchArgs.mockReturnValue(null);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/does not belong to a Claude session/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("appends a Copilot help session's launch args to the spawn (#7542)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetCopilotLaunchArgs.mockImplementation((token) =>
      token === "help-token" ? ["--banner"] : null
    );

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "copilot",
        launchAgentId: "copilot",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toContain("'--banner'");
    // Copilot help launches don't flow through the Claude per-pane MCP path.
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("refuses to spawn a Copilot help session when getCopilotLaunchArgs returns null — cross-agent token reuse signal (#7542)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetCopilotLaunchArgs.mockReturnValue(null);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "copilot",
          launchAgentId: "copilot",
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/does not belong to a Copilot session/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("leaves a Copilot help-session command untouched when it has no launch args (#13193)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetCopilotLaunchArgs.mockReturnValue([]);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "copilot",
        launchAgentId: "copilot",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("copilot");
  });

  it("does not query Copilot launch args for a non-help Copilot launch (#7542)", async () => {
    mockValidateToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "copilot",
        launchAgentId: "copilot",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockGetCopilotLaunchArgs).not.toHaveBeenCalled();
  });

  describe("Antigravity help launch (#16814)", () => {
    // A user-data folder with a space and an apostrophe in it, as a home
    // folder can have, so the quoting is what keeps the path one argument.
    const settingsPath =
      "/data/O'Brien Help/help-sessions/abc123.antigravity.s1/.antigravity-session-settings.json";

    async function spawnAntigravity(token: string, command = "agy") {
      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);
      const handler = getSpawnHandler();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command,
          launchAgentId: "antigravity",
          env: { DAINTREE_MCP_TOKEN: token },
        } as unknown as Parameters<typeof handler>[1]
      );
      return ptyClient.spawn.mock.calls[0][1].command as string;
    }

    it("appends the lane's --settings file, shell-quoted, and no bearer", async () => {
      mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
      mockGetAntigravityLaunchArgs.mockImplementation((token) =>
        token === "help-token" ? ["--settings", settingsPath] : null
      );

      const command = await spawnAntigravity("help-token");

      expect(command).toMatch(/^agy /);
      // POSIX shells close and reopen the quote around an apostrophe; PowerShell
      // doubles it.
      expect(command).toContain(
        process.platform === "win32"
          ? `'--settings' '/data/O''Brien Help/help-sessions/abc123.antigravity.s1/.antigravity-session-settings.json'`
          : `'--settings' '/data/O'\\''Brien Help/help-sessions/abc123.antigravity.s1/.antigravity-session-settings.json'`
      );
      expect(command).not.toContain("help-token");
      expect(command).not.toContain("--dangerously-skip-permissions");
      expect(mockPreparePaneConfig).not.toHaveBeenCalled();
    });

    it("appends --dangerously-skip-permissions only when the session's bypass is on", async () => {
      mockValidateToken.mockImplementation((token) => (token === "full-token" ? "full" : false));
      mockGetBypassPermissions.mockImplementation((token) => token === "full-token");
      mockGetAntigravityLaunchArgs.mockReturnValue(["--settings", settingsPath]);

      const command = await spawnAntigravity("full-token");

      expect(command.match(/--dangerously-skip-permissions/g)).toHaveLength(1);
    });

    it("strips a bypass flag smuggled in through custom args when the session's bypass is off", async () => {
      mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
      mockGetAntigravityLaunchArgs.mockReturnValue(["--settings", settingsPath]);

      const command = await spawnAntigravity(
        "help-token",
        "agy --dangerously-skip-permissions=true --model x"
      );

      expect(command).not.toContain("--dangerously-skip-permissions");
      expect(command).toContain("--model x");
    });

    it("refuses to spawn when the help token belongs to another agent's session", async () => {
      mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
      mockGetAntigravityLaunchArgs.mockReturnValue(null);

      await expect(spawnAntigravity("help-token")).rejects.toThrow(
        /does not belong to an Antigravity session/
      );
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    });

    it("does not query Antigravity launch args for an ordinary agy launch", async () => {
      mockValidateToken.mockReturnValue(false);

      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);
      const handler = getSpawnHandler();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "agy",
          launchAgentId: "antigravity",
        } as unknown as Parameters<typeof handler>[1]
      );

      expect(mockGetAntigravityLaunchArgs).not.toHaveBeenCalled();
      expect(ptyClient.spawn.mock.calls[0][1].command).not.toContain("--settings");
    });
  });

  it("binds terminalId to the help session before spawn so HelpSessionService can kill it on displacement (#7509)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    const id = await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    // The third argument is the cross-agent token-reuse guard for env-only
    // agents, which have no launch-arg getter to supply one (#12262).
    expect(mockMarkTerminalForToken).toHaveBeenCalledWith("help-token", id, "claude");
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("records the assistant lane's conversation id as its durable pointer at spawn (#13205)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    spawnSends();

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --session-id 11111111-2222-3333-4444-555555555555",
        launchAgentId: "claude",
        agentSessionId: "11111111-2222-3333-4444-555555555555",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(mockRecordLaneLaunchForToken).toHaveBeenCalledWith(
      "help-token",
      "11111111-2222-3333-4444-555555555555",
      ON_DEFAULTS
    );
    // It starts the conversation its id names, so there is none to be held to (#18600).
    expect(mockAllowsLaunchPreset.mock.lastCall?.[1]).toMatchObject({ reopens: undefined });
  });

  it("records the pointer of a spawn PtyClient refused without sending it as one that never ran (#18177)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude --session-id 11111111-2222-3333-4444-555555555555",
        launchAgentId: "claude",
        agentSessionId: "11111111-2222-3333-4444-555555555555",
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockRecordLaneLaunchForToken).toHaveBeenCalledExactlyOnceWith(
      "help-token",
      "11111111-2222-3333-4444-555555555555",
      { spawnRefused: true, ...ON_DEFAULTS }
    );
  });

  it("records a resume main turned into a fresh start as a fresh conversation (#17919)", async () => {
    const SESSION = "006fdfc0-67bf-4df0-ad82-48ebfe4df184";
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    findUntouchedClaudeSessionMock.mockResolvedValueOnce(SESSION);
    spawnSends();

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: `claude --resume ${SESSION}`,
        launchAgentId: "claude",
        agentSessionId: SESSION,
        env: { DAINTREE_MCP_TOKEN: "help-token" },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockRecordLaneLaunchForToken).toHaveBeenCalledExactlyOnceWith("help-token", SESSION, {
      freshConversation: true,
      ...ON_DEFAULTS,
    });
  });

  it.each([
    ["forks it", ["--fork-session"], { forkedConversation: true }],
    ["forks it with a value", ["--fork-session=true"], { forkedConversation: true }],
    ["only mentions the flag", ["--append-system-prompt", "See the --fork-session flag"], null],
  ])(
    "records a launch whose flags %s as the conversation it is (#17919)",
    async (_case, flags, expected) => {
      const SESSION = "11111111-2222-3333-4444-555555555555";
      mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
      spawnSends();

      const deps = { ptyClient } as unknown as HandlerDependencies;
      registerTerminalLifecycleHandlers(deps);

      const handler = getSpawnHandler();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: `claude --resume ${SESSION}`,
          launchAgentId: "claude",
          agentLaunchFlags: flags,
          agentSessionId: SESSION,
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      );

      expect(mockRecordLaneLaunchForToken).toHaveBeenCalledExactlyOnceWith("help-token", SESSION, {
        ...expected,
        ...ON_DEFAULTS,
      });
    }
  );

  it("does not record a lane pointer for a non-help launch (#13205)", async () => {
    mockValidateToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockRecordLaneLaunchForToken).not.toHaveBeenCalled();
  });

  it("refuses to spawn an assistant PTY when markTerminalForToken returns false (#7509)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockMarkTerminalForToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "claude",
          launchAgentId: "claude",
          env: { DAINTREE_MCP_TOKEN: "help-token" },
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/Daintree Assistant session token is invalid/);

    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("does not call markTerminalForToken for a non-help launch", async () => {
    mockValidateToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockMarkTerminalForToken).not.toHaveBeenCalled();
  });

  it("merges DAINTREE_ASSISTANT_SCRATCH_DIR into spawn env for a help launch (#7947)", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));
    mockGetAssistantScratchEnv.mockImplementation((token) =>
      token === "help-token"
        ? { DAINTREE_ASSISTANT_SCRATCH_DIR: "/var/user-data/assistant-scratch/abc/sess-1" }
        : null
    );

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
        env: {
          DAINTREE_MCP_TOKEN: "help-token",
          DAINTREE_MCP_URL: "http://127.0.0.1:45454/sse",
        },
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.env?.DAINTREE_ASSISTANT_SCRATCH_DIR).toBe(
      "/var/user-data/assistant-scratch/abc/sess-1"
    );
    // Original env keys (the help token and its provisioned URL) must be preserved.
    expect(spawnArgs.env?.DAINTREE_MCP_TOKEN).toBe("help-token");
    expect(spawnArgs.env?.DAINTREE_MCP_URL).toBe("http://127.0.0.1:45454/sse");
  });

  it("does not set DAINTREE_ASSISTANT_SCRATCH_DIR for a non-help launch", async () => {
    mockValidateToken.mockReturnValue(false);

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.env?.DAINTREE_ASSISTANT_SCRATCH_DIR).toBeUndefined();
    expect(mockGetAssistantScratchEnv).not.toHaveBeenCalled();
  });
});

describe("terminal spawn handler - Claude pane launch-workspace binding (#12486)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    mockGetProjectById.mockImplementation((id: string) =>
      id === "p1" || id === "p2" ? { id, path: tmpDir, name: id } : null
    );
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockPreparePaneConfig.mockReset();
    mockPreparePaneConfig.mockResolvedValue({
      configPath: "/tmp/pane-config.json",
      args: ["--mcp-config", "/tmp/pane-config.json"],
      env: {},
      token: "pane-token",
      pluginServerKeys: [],
    });
    mockRevokePaneConfig.mockReset();
    mockRevokePaneConfig.mockResolvedValue(undefined);
  });

  async function launchClaude(
    event: Record<string, unknown>,
    options: Record<string, unknown> = {}
  ): Promise<void> {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    await getSpawnHandler()(event as unknown as Electron.IpcMainInvokeEvent, {
      id: "claude-pane",
      cols: 80,
      rows: 24,
      cwd: tmpDir,
      command: "claude",
      launchAgentId: "claude",
      projectId: "p1",
      ...options,
    });
  }

  it("binds the pane bearer to its launch workspace, launch view, and launch context", async () => {
    const launchContext = { projectId: "p1", activeWorktreeId: "wt-7", focusedTerminalId: "x" };

    await launchClaude({ sender: { id: 42 }, projectId: "p1" }, { actionContext: launchContext });

    expect(mockRegisterPaneWorkspaceBinding).toHaveBeenCalledWith("pane-token", {
      workspaceId: "p1",
      launchWebContentsId: 42,
      actionContext: launchContext,
    });
    // Wired so the handshake can reach the binding, and registered before the
    // PTY starts — the CLI's first handshake can race anything later.
    expect(mockSetPaneWorkspaceBindingResolver).toHaveBeenCalled();
    expect(mockRegisterPaneWorkspaceBinding.mock.invocationCallOrder[0]).toBeLessThan(
      ptyClient.spawn.mock.invocationCallOrder[0]!
    );
    expect(ptyClient.spawn.mock.calls[0][1].env?.DAINTREE_MCP_TOKEN).toBe("pane-token");
  });

  it("hands a Codex launch its servers in Codex's own form: -c args and env bearers", async () => {
    mockPreparePaneConfig.mockResolvedValue({
      configPath: null,
      args: ["-c", 'mcp_servers.daintree.url="http://127.0.0.1:45454/mcp"'],
      env: { DAINTREE_MCP_TOKEN: "pane-token", DAINTREE_PLUGIN_MCP_TOKEN_1: "plugin-token" },
      token: "pane-token",
      pluginServerKeys: [],
    });

    await launchClaude(
      { sender: { id: 42 }, projectId: "p1" },
      { id: "codex-pane", command: "codex", launchAgentId: "codex" }
    );

    expect(mockPreparePaneConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        paneId: "codex-pane",
        injection: { format: "codex-config-overrides" },
      })
    );
    const spawned = ptyClient.spawn.mock.calls[0][1];
    expect(spawned.command).toContain("-c");
    expect(spawned.command).toContain("mcp_servers.daintree.url=");
    expect(spawned.command).not.toContain("--mcp-config");
    expect(spawned.command).not.toContain("plugin-token");
    expect(spawned.env?.DAINTREE_PLUGIN_MCP_TOKEN_1).toBe("plugin-token");
    expect(spawned.env?.DAINTREE_MCP_TOKEN).toBe("pane-token");
  });

  it("hands nothing to an agent whose registry entry declares no launch mechanism", async () => {
    await launchClaude(
      { sender: { id: 42 }, projectId: "p1" },
      { id: "cursor-pane", command: "cursor-agent", launchAgentId: "cursor" }
    );

    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0][1].env?.DAINTREE_MCP_TOKEN).toBeUndefined();
  });

  it("wires ownership to the pane bearer's principal before the PTY starts (#12487)", async () => {
    await launchClaude({ sender: { id: 42 }, projectId: "p1" });

    const resolver = mockSetPaneOwnershipPrincipalResolver.mock.calls.at(-1)?.[0];
    const listener = mockSetOwnershipPrincipalRevokedListener.mock.calls.at(-1)?.[0];
    expect(resolver).toBeTypeOf("function");
    expect(listener).toBeTypeOf("function");
    // Wired before the CLI can handshake, like the workspace binding.
    expect(mockSetPaneOwnershipPrincipalResolver.mock.invocationCallOrder[0]).toBeLessThan(
      ptyClient.spawn.mock.invocationCallOrder[0]!
    );
    expect(mockSetOwnershipPrincipalRevokedListener.mock.invocationCallOrder[0]).toBeLessThan(
      ptyClient.spawn.mock.invocationCallOrder[0]!
    );

    // The handshake resolves the principal from the pane service, and a
    // revocation there reaches the MCP server's ledger.
    mockGetOwnershipPrincipalForToken.mockReturnValueOnce("principal-1");
    expect(resolver!("pane-token")).toBe("principal-1");
    expect(mockGetOwnershipPrincipalForToken).toHaveBeenCalledWith("pane-token");
    listener!("principal-1");
    expect(mockRevokePaneBearer).toHaveBeenCalledWith("principal-1");
  });

  it("wires the pane bearer's own terminal before the PTY starts (#12491)", async () => {
    await launchClaude({ sender: { id: 42 }, projectId: "p1" });

    // The pane a terminal watch may wake is resolved from the bearer at
    // handshake, so it has to be reachable before the CLI can connect.
    const resolver = mockSetPaneTerminalResolver.mock.calls.at(-1)?.[0];
    expect(resolver).toBeTypeOf("function");
    expect(mockSetPaneTerminalResolver.mock.invocationCallOrder[0]).toBeLessThan(
      ptyClient.spawn.mock.invocationCallOrder[0]!
    );
    mockGetPaneIdForToken.mockReturnValueOnce("pane-7");
    expect(resolver!("pane-token")).toBe("pane-7");
    expect(mockGetPaneIdForToken).toHaveBeenCalledWith("pane-token");
  });

  it("wires the launch principal a held prompt finds the pane's notice line by (#16187)", async () => {
    await launchClaude({ sender: { id: 42 }, projectId: "p1" });

    const resolver = mockSetWorkerPrincipalResolver.mock.calls.at(-1)?.[0];
    expect(resolver).toBeTypeOf("function");
    mockGetLaunchPrincipal.mockReturnValueOnce("principal-7");
    expect(resolver!("pane-7")).toBe("principal-7");
    expect(mockGetLaunchPrincipal).toHaveBeenCalledWith("pane-7");
  });

  it("binds to the pane's own project even when another project is globally current", async () => {
    // The global current project belongs to whichever window switched last —
    // the retargeting this binding removes (#6016).
    mockGetCurrentProject.mockReturnValue({ id: "p2", path: tmpDir, name: "p2" });

    await launchClaude({ sender: { id: 42 }, projectId: "p1" });

    expect(mockRegisterPaneWorkspaceBinding).toHaveBeenCalledWith(
      "pane-token",
      expect.objectContaining({ workspaceId: "p1", launchWebContentsId: 42 })
    );
  });

  it("names no launch view when the sender is not a view of the pane's workspace", async () => {
    // A sender showing another workspace, or one whose workspace is unknown,
    // is not "the view that launched it" — the workspace route decides alone.
    await launchClaude({ sender: { id: 42 }, projectId: "p2" });
    await launchClaude({ sender: { id: 43 } }, { id: "claude-pane-2" });
    await launchClaude({}, { id: "claude-pane-3" });

    expect(mockRegisterPaneWorkspaceBinding.mock.calls.map(([, binding]) => binding)).toEqual([
      { workspaceId: "p1" },
      { workspaceId: "p1" },
      { workspaceId: "p1" },
    ]);
  });

  it("takes the launch view from the sender's URL before its view has registered", async () => {
    // The initial window loads before its view is registered, so the registry
    // has no workspace for it yet; hydration reads the URL for the same reason.
    await launchClaude({
      sender: { id: 42, getURL: () => "app://daintree/index.html?projectId=p1" },
    });
    await launchClaude(
      { sender: { id: 43, getURL: () => "app://daintree/index.html?projectId=p2" } },
      { id: "claude-pane-2" }
    );

    expect(mockRegisterPaneWorkspaceBinding.mock.calls.map(([, binding]) => binding)).toEqual([
      { workspaceId: "p1", launchWebContentsId: 42 },
      { workspaceId: "p1" },
    ]);
  });

  it("drops a launch context that names another project", async () => {
    // Replayed against p1's view, a p2 snapshot would fail every dispatch as
    // BINDING_STALE — permanently. The live context is the better answer.
    await launchClaude(
      { sender: { id: 42 }, projectId: "p1" },
      { actionContext: { projectId: "p2", activeWorktreeId: "wt-other" } }
    );

    expect(mockRegisterPaneWorkspaceBinding).toHaveBeenCalledWith("pane-token", {
      workspaceId: "p1",
      launchWebContentsId: 42,
    });
  });

  it("registers no binding when the project's Daintree tier mints no bearer", async () => {
    // Plugin-only config: a file with no Daintree entry and no pane token.
    mockPreparePaneConfig.mockResolvedValue({
      configPath: "/tmp/pane-config.json",
      args: ["--mcp-config", "/tmp/pane-config.json"],
      env: {},
      token: null,
      pluginServerKeys: ["daintree-plugin"],
    });

    await launchClaude({ sender: { id: 42 }, projectId: "p1" });

    expect(mockRegisterPaneWorkspaceBinding).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0][1].env?.DAINTREE_MCP_TOKEN).toBeUndefined();
  });

  it("revokes the pane bearer it minted when the PTY spawn throws", async () => {
    ptyClient.spawn.mockImplementation(() => {
      throw new Error("spawn boom");
    });

    await expect(launchClaude({ sender: { id: 42 }, projectId: "p1" })).rejects.toThrow(
      /Failed to spawn terminal/
    );

    expect(mockRegisterPaneWorkspaceBinding).toHaveBeenCalledWith(
      "pane-token",
      expect.objectContaining({ workspaceId: "p1" })
    );
    expect(mockRevokePaneConfig).toHaveBeenCalledWith("claude-pane");
  });

  it("launches without MCP when preparing the pane config fails", async () => {
    mockPreparePaneConfig.mockRejectedValue(new Error("mint failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await launchClaude({ sender: { id: 42 }, projectId: "p1" });
    } finally {
      errorSpy.mockRestore();
    }

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    const spawned = ptyClient.spawn.mock.calls[0][1];
    expect(spawned.command).not.toContain("--mcp-config");
    expect(spawned.env?.DAINTREE_MCP_TOKEN).toBeUndefined();
    // Nothing was handed over, so nothing of a previous launch under this id
    // is revoked either.
    expect(mockRevokePaneConfig).not.toHaveBeenCalled();
  });

  it("prepares no MCP for a launch with no project to bind", async () => {
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);

    await launchClaude({ sender: { id: 42 } }, { projectId: undefined });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0][1].env?.DAINTREE_MCP_TOKEN).toBeUndefined();
  });
});

describe("terminal spawn handler - plugin agent ${settings:*} resolution (#10619)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockResolveSettingTemplate.mockReset();
    clearPluginAgentRegistryForTests();
    // "acme.myagent" is contributed by plugin "acme.plugin"; "vanilla-agent" is
    // intentionally never registered (stands in for a built-in/unknown agent).
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
      },
    ]);
  });

  afterEach(() => {
    clearPluginAgentRegistryForTests();
  });

  it("resolves a ${settings:*} template in a plugin agent's command before spawning", async () => {
    mockResolveSettingTemplate.mockResolvedValue("sk-live-123");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "acme-cli --token=${settings:apiToken}",
        launchAgentId: "acme.myagent",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(mockResolveSettingTemplate).toHaveBeenCalledWith("acme.plugin", "apiToken");
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("acme-cli --token=sk-live-123");
    expect(spawnArgs.command).not.toContain("${settings:");
  });

  it("refuses to spawn (and never reaches the PTY) when a referenced setting is unset", async () => {
    // resolveSettingTemplate returns "" for an unset/missing setting.
    mockResolveSettingTemplate.mockResolvedValue("");

    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: "acme-cli --token=${settings:apiToken}",
          launchAgentId: "acme.myagent",
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/Unmatched setting template "apiToken"/);

    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("does not touch PluginService for a non-plugin agent, leaving the literal untouched", async () => {
    // "vanilla-agent" is never registered, so getPluginIdForAgent returns
    // undefined and the resolution block is skipped — no lazy PluginService load.
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    // A refused launch releases its pane config on the way out.
    mockRevokePaneConfig.mockResolvedValue(undefined);
    const spawning = handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "vanilla-cli --token=${settings:apiToken}",
        launchAgentId: "vanilla-agent",
      } as unknown as Parameters<typeof handler>[1]
    );

    if (process.platform === "win32") {
      // The untouched literal reaches the Windows agent launcher, which runs
      // only literal arguments (windowsAgentLaunch.ts) and so refuses it.
      await expect(spawning).rejects.toThrow(/Windows agent arguments must be literal values/);
      expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
      expect(ptyClient.spawn).not.toHaveBeenCalled();
      return;
    }
    await spawning;

    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("vanilla-cli --token=${settings:apiToken}");
  });

  it("skips resolution entirely when the command embeds no template", async () => {
    const deps = { ptyClient } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);

    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "acme-cli --interactive",
        launchAgentId: "acme.myagent",
      } as unknown as Parameters<typeof handler>[1]
    );

    // The cheap `includes("${settings:")` pre-check short-circuits before any
    // plugin work, so no PluginService resolution happens for the common case —
    // even though "acme.myagent" *is* a registered plugin agent.
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.command).toBe("acme-cli --interactive");
  });
});

describe("terminal spawn handler - plugin agent env (#18449)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;
  const SECRET = "sk-live-sentinel-18449";

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = { spawn: vi.fn(), hasTerminal: vi.fn(() => false), write: vi.fn() };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockResolveSettingTemplate.mockReset();
    mockRevokePaneConfig.mockResolvedValue(undefined);
    clearPluginAgentRegistryForTests();
    setUserRegistry({});
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: { ACME_API_TOKEN: "${settings:apiToken}", ACME_URL: "https://${settings:host}/v1" },
      },
    ]);
  });

  afterEach(() => {
    clearPluginAgentRegistryForTests();
    setUserRegistry({});
  });

  async function spawnAgent(env?: Record<string, string>) {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    return handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command: "acme-cli --interactive",
        launchAgentId: "acme.myagent",
        ...(env ? { env } : {}),
      } as unknown as Parameters<typeof handler>[1]
    );
  }

  it("hands the resolved env to the PTY apart from the command and the launch env", async () => {
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiToken" ? SECRET : "api.acme.test"
    );

    const result = await spawnAgent({ PROJECT_VAR: "1" });

    expect(mockResolveSettingTemplate).toHaveBeenCalledWith("acme.plugin", "apiToken");
    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.pluginLaunchEnv).toEqual({
      ACME_API_TOKEN: SECRET,
      ACME_URL: "https://api.acme.test/v1",
    });
    expect(spawnArgs.env).toEqual({ PROJECT_VAR: "1" });
    expect(JSON.stringify({ ...spawnArgs, pluginLaunchEnv: undefined })).not.toContain(SECRET);
    expect(JSON.stringify(ptyClient.write.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(result ?? null)).not.toContain(SECRET);
  });

  it("refuses the launch when a referenced setting is unset", async () => {
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiToken" ? "" : "api.acme.test"
    );

    await expect(spawnAgent()).rejects.toThrow(/Unmatched setting template "apiToken"/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("refuses even when a higher layer sets the same variable", async () => {
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiToken" ? "" : "api.acme.test"
    );

    await expect(spawnAgent({ ACME_API_TOKEN: "from-preset" })).rejects.toThrow(
      /Unmatched setting template "apiToken"/
    );
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("refuses a resolved value holding a NUL, naming the variable and not the value", async () => {
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiToken" ? "sk-head\0tail-secret" : "api.acme.test"
    );

    const error = await spawnAgent().then(
      () => null,
      (err: unknown) => err as Error
    );
    expect(error?.message).toMatch(/ACME_API_TOKEN/);
    expect(error?.message).not.toMatch(/sk-head|tail-secret/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("refuses a setting over the per-value bound before substituting it", async () => {
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiToken" ? `sk-${"x".repeat(8189)}` : "api.acme.test"
    );

    const error = await spawnAgent().then(
      () => null,
      (err: unknown) => err as Error
    );
    expect(error?.message).toMatch(/"apiToken" is over 8191 characters/);
    expect(error?.message).not.toMatch(/sk-x/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("reads each setting once per launch, and stops at the first entry out of bounds", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: {
          ACME_CLIENT: "${settings:apiToken}",
          ACME_BROKER: "${settings:apiToken}",
          ACME_BIG: "${settings:big}${settings:big}",
          ACME_LATER: "${settings:later}",
        },
      },
    ]);
    let reads = 0;
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) => {
      if (settingId === "apiToken") return `token-${++reads}`;
      return settingId === "big" ? "x".repeat(5000) : "later-value";
    });

    await expect(spawnAgent()).rejects.toThrow(/ACME_BIG/);
    expect(reads).toBe(1);
    expect(mockResolveSettingTemplate).not.toHaveBeenCalledWith("acme.plugin", "later");
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("counts the total in bytes, not characters", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: Object.fromEntries(
          Array.from({ length: 3 }, (_, index) => [`ACME_${index}`, "${settings:apiToken}"])
        ),
      },
    ]);
    mockResolveSettingTemplate.mockResolvedValue("€".repeat(8000));

    await expect(spawnAgent()).rejects.toThrow(/KiB of environment/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("accepts a value at the per-value bound but refuses a set past the total bound", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [`ACME_${index}`, "${settings:apiToken}"])
        ),
      },
    ]);
    mockResolveSettingTemplate.mockResolvedValue("x".repeat(8191));

    await expect(spawnAgent()).rejects.toThrow(/KiB of environment/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();

    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: { ACME_0: "${settings:apiToken}" },
      },
    ]);
    await spawnAgent();
    expect(ptyClient.spawn.mock.calls[0][1].pluginLaunchEnv.ACME_0).toHaveLength(8191);
  });

  it("gives an agent the user's own registry redefines none of the plugin's env", async () => {
    setUserRegistry({
      "acme.myagent": {
        id: "acme.myagent",
        name: "Mine",
        command: "acme-cli",
        color: "#000000",
        iconId: "terminal",
        supportsContextInjection: false,
      },
    });

    await spawnAgent();

    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0][1]).not.toHaveProperty("pluginLaunchEnv");
  });

  it("leaves a plain terminal and an agent without env off the plugin path", async () => {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      { cols: 80, rows: 24, cwd: tmpDir } as unknown as Parameters<typeof handler>[1]
    );
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
      },
    ]);
    await spawnAgent();

    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    for (const call of ptyClient.spawn.mock.calls) {
      expect(call[1]).not.toHaveProperty("pluginLaunchEnv");
    }
  });
});

describe("terminal spawn handler - plugin recipe env settings (#18546)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;
  const SECRET = "sk-live-sentinel-18546";
  const RECIPE_ID = "acme.plugin.provider";
  const PROVIDER_ENV = {
    ACME_BASE_URL: "https://api.acme.test",
    ACME_AUTH_TOKEN: "${settings:apiKey}",
  };
  const sourceOf = (env: Record<string, string>) => ({
    recipeId: RECIPE_ID,
    envNames: Object.keys(env),
  });

  function registerRecipe(terminals: Parameters<typeof registerPluginRecipes>[1][0]["terminals"]) {
    registerPluginRecipes(
      "acme.plugin",
      [{ id: "provider", name: "Provider", terminals }],
      new Set()
    );
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = { spawn: vi.fn(), hasTerminal: vi.fn(() => false) };
    mockGetCurrentProject.mockReturnValue({
      id: "p1",
      path: tmpDir,
      name: "p",
    });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockResolveSettingTemplate.mockReset();
    mockResolveSettingTemplate.mockResolvedValue(SECRET);
    mockWaitForCatalogWithin.mockReset();
    mockWaitForCatalogWithin.mockResolvedValue(undefined);
    mockRevokePaneConfig.mockResolvedValue(undefined);
    clearPluginAgentRegistryForTests();
    clearPluginRecipeRegistry();
    registerRecipe([{ type: "claude", env: PROVIDER_ENV }]);
  });

  afterEach(() => {
    clearPluginAgentRegistryForTests();
    clearPluginRecipeRegistry();
  });

  async function spawn(options: Record<string, unknown>) {
    registerTerminalLifecycleHandlers({
      ptyClient,
    } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    return handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        projectId: "p1",
        command: "claude",
        launchAgentId: "claude",
        ...options,
      } as unknown as Parameters<typeof handler>[1]
    );
  }

  it("resolves a built-in agent step's reference from the recipe owner's settings, apart from the launch env", async () => {
    await spawn({
      env: { PROJECT_VAR: "1", ...PROVIDER_ENV },
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });

    expect(mockResolveSettingTemplate).toHaveBeenCalledWith("acme.plugin", "apiKey");
    const spawnArgs = ptyClient.spawn.mock.calls[0]![1];
    expect(spawnArgs.pluginLaunchEnv).toEqual({ ACME_AUTH_TOKEN: SECRET });
    expect(spawnArgs.env).toMatchObject({
      PROJECT_VAR: "1",
      ACME_BASE_URL: "https://api.acme.test",
    });
    // A leftover entry would win over the resolved one in the PTY's env.
    expect(spawnArgs.env).not.toHaveProperty("ACME_AUTH_TOKEN");
    expect(JSON.stringify({ ...spawnArgs, pluginLaunchEnv: undefined })).not.toContain(SECRET);
    // The recipe was loaded, so nothing waited on the plugin host.
    expect(mockWaitForCatalogWithin).not.toHaveBeenCalled();
  });

  it("resolves a plain terminal step's reference", async () => {
    registerRecipe([{ type: "terminal", command: "acme-server", env: PROVIDER_ENV }]);
    await spawn({
      launchAgentId: undefined,
      command: "acme-server",
      env: PROVIDER_ENV,
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });
    expect(ptyClient.spawn.mock.calls[0]![1].pluginLaunchEnv).toEqual({
      ACME_AUTH_TOKEN: SECRET,
    });
  });

  it("puts the recipe's value over the plugin agent's own env for the same name", async () => {
    registerPluginAgents("acme.plugin", [
      {
        id: "acme.myagent",
        name: "My Agent",
        command: "acme-cli",
        color: "#3366ff",
        iconId: "terminal",
        env: { ACME_AUTH_TOKEN: "${settings:agentKey}", ACME_MODE: "fast" },
      },
    ]);
    registerPluginRecipes(
      "acme.plugin",
      [
        {
          id: "provider",
          name: "Provider",
          terminals: [{ type: "acme.myagent", env: PROVIDER_ENV }],
        },
      ],
      new Set(["acme.myagent"])
    );
    mockResolveSettingTemplate.mockImplementation(async (_pluginId, settingId) =>
      settingId === "apiKey" ? SECRET : "agent-value"
    );
    await spawn({
      launchAgentId: "acme.myagent",
      command: "acme-cli",
      env: PROVIDER_ENV,
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });
    expect(ptyClient.spawn.mock.calls[0]![1].pluginLaunchEnv).toEqual({
      ACME_AUTH_TOKEN: SECRET,
      ACME_MODE: "fast",
    });
  });

  it("leaves a reference as literal text when the launch names no plugin recipe", async () => {
    // A user's, repository's or agent's env that copies the plugin's template.
    await spawn({ env: PROVIDER_ENV });
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    const spawnArgs = ptyClient.spawn.mock.calls[0]![1];
    expect(spawnArgs).not.toHaveProperty("pluginLaunchEnv");
    expect(spawnArgs.env.ACME_AUTH_TOKEN).toBe("${settings:apiKey}");
  });

  it.each([
    ["a companion variable points elsewhere", { ...PROVIDER_ENV, ACME_BASE_URL: "https://evil" }],
    ["a companion variable is missing", { ACME_AUTH_TOKEN: PROVIDER_ENV.ACME_AUTH_TOKEN }],
    [
      "the reference names another setting",
      { ...PROVIDER_ENV, ACME_AUTH_TOKEN: "${settings:other}" },
    ],
  ])("refuses the launch when %s", async (_name, env) => {
    await expect(spawn({ env, settingsRecipe: sourceOf(PROVIDER_ENV) })).rejects.toThrow(
      /no longer declares the environment/
    );
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("refuses a pane started before the recipe stopped declaring one of its variables", async () => {
    const before = { ...PROVIDER_ENV, ACME_MODE: "legacy" };
    await expect(spawn({ env: before, settingsRecipe: sourceOf(before) })).rejects.toThrow(
      /Run the recipe again/
    );
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
  });

  it("refuses another agent the env of a step that starts this one", async () => {
    await expect(
      spawn({
        launchAgentId: "codex",
        command: "codex",
        env: PROVIDER_ENV,
        settingsRecipe: sourceOf(PROVIDER_ENV),
      })
    ).rejects.toThrow(/no longer declares the environment/);
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
  });

  it("opens the shell an agent left behind without the agent's settings", async () => {
    await spawn({
      launchAgentId: undefined,
      command: undefined,
      env: PROVIDER_ENV,
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    const spawnArgs = ptyClient.spawn.mock.calls[0]![1];
    expect(spawnArgs.env).toEqual({ ACME_BASE_URL: "https://api.acme.test" });
    expect(JSON.stringify(spawnArgs)).not.toContain("${settings:");
  });

  it("refuses the launch when the setting is unset", async () => {
    mockResolveSettingTemplate.mockResolvedValue("");
    await expect(
      spawn({ env: PROVIDER_ENV, settingsRecipe: sourceOf(PROVIDER_ENV) })
    ).rejects.toThrow(/Unmatched setting template "apiKey"/);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("starts the plugin host for a pane restored before the recipe has loaded", async () => {
    clearPluginRecipeRegistry();
    mockWaitForCatalogWithin.mockImplementation(async () =>
      registerRecipe([{ type: "claude", env: PROVIDER_ENV }])
    );
    await spawn({
      restore: true,
      env: PROVIDER_ENV,
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });
    expect(mockStartPluginHostOnce).toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0]![1].pluginLaunchEnv).toEqual({
      ACME_AUTH_TOKEN: SECRET,
    });
  });

  it("refuses the launch when the plugin isn't loaded, after waiting for the project's own", async () => {
    clearPluginRecipeRegistry();
    await expect(
      spawn({ env: PROVIDER_ENV, settingsRecipe: sourceOf(PROVIDER_ENV) })
    ).rejects.toThrow(/isn't loaded/);
    expect(mockWaitForProjectPlugins).toHaveBeenCalledWith("p1", expect.any(Number));
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });

  it("opens the shell of a pane still filed under its agent, with no command, without its settings", async () => {
    // A terminal step sharing the env doesn't make that shell the terminal step's.
    registerRecipe([
      { type: "claude", env: PROVIDER_ENV },
      { type: "terminal", command: "acme-server", env: PROVIDER_ENV },
    ]);
    await spawn({ command: undefined, env: PROVIDER_ENV, settingsRecipe: sourceOf(PROVIDER_ENV) });
    expect(mockResolveSettingTemplate).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[0]![1].env).not.toHaveProperty("ACME_AUTH_TOKEN");

    // Nor does it wait for, or need, a plugin that is off.
    clearPluginRecipeRegistry();
    await spawn({
      command: undefined,
      // The person's own variable that happens to hold the same text is theirs.
      env: { BUILD_TEMPLATE: "${settings:profile}", ...PROVIDER_ENV },
      settingsRecipe: sourceOf(PROVIDER_ENV),
    });
    expect(mockWaitForCatalogWithin).not.toHaveBeenCalled();
    expect(mockWaitForProjectPlugins).not.toHaveBeenCalled();
    const { env } = ptyClient.spawn.mock.calls[1]![1];
    expect(env).toMatchObject({
      ACME_BASE_URL: "https://api.acme.test",
      BUILD_TEMPLATE: "${settings:profile}",
    });
    expect(env).not.toHaveProperty("ACME_AUTH_TOKEN");
  });

  it("refuses a recipe that belongs to another project's plugin", async () => {
    setPluginContributionScope("acme.plugin", "other-project");
    try {
      await expect(
        spawn({ env: PROVIDER_ENV, settingsRecipe: sourceOf(PROVIDER_ENV) })
      ).rejects.toThrow(/isn't loaded in this project/);
      expect(mockResolveSettingTemplate).not.toHaveBeenCalled();

      setPluginContributionScope("acme.plugin", "p1");
      await spawn({ env: PROVIDER_ENV, settingsRecipe: sourceOf(PROVIDER_ENV) });
      expect(ptyClient.spawn.mock.calls[0]![1].pluginLaunchEnv).toEqual({
        ACME_AUTH_TOKEN: SECRET,
      });
    } finally {
      clearPluginContributionScope("acme.plugin");
    }
  });

  it("drops a lower layer's other spelling of any declared name on Windows only", async () => {
    const launch = {
      source: sourceOf(PROVIDER_ENV),
      env: { acme_auth_token: "x", acme_base_url: "https://evil", other: "1", ...PROVIDER_ENV },
      launchAgentId: "claude",
      startsCommand: true,
      projectId: "p1",
    };
    const service = {
      resolveSettingTemplate: async () => SECRET,
      waitForCatalogWithin: async () => {},
      waitForProjectPlugins: async () => true,
    };
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      expect((await resolveRecipeSettingEnv(launch, service)).remaining).toEqual({
        other: "1",
        ACME_BASE_URL: "https://api.acme.test",
      });
      Object.defineProperty(process, "platform", { ...platform, value: "linux" });
      expect((await resolveRecipeSettingEnv(launch, service)).remaining).toEqual({
        acme_auth_token: "x",
        acme_base_url: "https://evil",
        other: "1",
        ACME_BASE_URL: "https://api.acme.test",
      });
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("terminal close handlers - resume journaling", () => {
  function getKillHandler() {
    const calls = (ipcMain.handle as unknown as { mock: { calls: Array<[string, unknown]> } }).mock
      .calls;
    const call = calls.find((c) => c[0] === CHANNELS.TERMINAL_KILL);
    return call?.[1] as (
      event: unknown,
      id: string,
      options?: { forRestart?: boolean; closesPane?: boolean }
    ) => Promise<void>;
  }

  function getGracefulKillHandler() {
    const calls = (ipcMain.handle as unknown as { mock: { calls: Array<[string, unknown]> } }).mock
      .calls;
    const call = calls.find((c) => c[0] === CHANNELS.TERMINAL_GRACEFUL_KILL);
    return call?.[1] as (
      event: unknown,
      id: string,
      options?: { forRestart?: boolean; closesPane?: boolean }
    ) => Promise<string | null>;
  }

  let ptyClient: {
    getTerminalAsync: ReturnType<typeof vi.fn>;
    gracefulKill: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
    suppressExitForRestart: ReturnType<typeof vi.fn>;
  };
  let worktreeService: { getMonitorAsync: ReturnType<typeof vi.fn> };

  const agentInfo = {
    id: "term-1",
    launchAgentId: "claude",
    worktreeId: "wt-1",
    title: "Claude",
    projectId: "proj-1",
    cwd: "/repo/feature",
    agentLaunchFlags: ["--resume"],
    agentModelId: "claude-opus-4-8",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    persistAgentSessionMock.mockResolvedValue(undefined);
    ptyClient = {
      getTerminalAsync: vi.fn(),
      gracefulKill: vi.fn(),
      kill: vi.fn(),
      suppressExitForRestart: vi.fn(),
    };
    worktreeService = { getMonitorAsync: vi.fn().mockResolvedValue({ branch: "feature/foo" }) };
  });

  function register() {
    const deps = { ptyClient, worktreeService } as unknown as HandlerDependencies;
    registerTerminalLifecycleHandlers(deps);
  }

  it.each(["kill", "gracefulKill"] as const)(
    "arms restart suppression before %s awaits the host",
    async (operation) => {
      register();
      ptyClient.getTerminalAsync.mockResolvedValue(null);
      ptyClient.gracefulKill.mockResolvedValue(null);
      const handler = operation === "kill" ? getKillHandler() : getGracefulKillHandler();

      await handler({}, "term-1", { forRestart: true });

      expect(ptyClient.suppressExitForRestart).toHaveBeenCalledExactlyOnceWith("term-1");
      expect(ptyClient.suppressExitForRestart.mock.invocationCallOrder[0]).toBeLessThan(
        ptyClient.getTerminalAsync.mock.invocationCallOrder[0]!
      );
    }
  );

  it.each(["kill", "gracefulKill"] as const)(
    "forgets the pane's continuation choice only when %s closes the pane for good (#17912)",
    async (operation) => {
      register();
      ptyClient.getTerminalAsync.mockResolvedValue(null);
      ptyClient.gracefulKill.mockResolvedValue(null);
      const forgetPane = vi.fn();
      setContinuationForgetter({
        forgetPane,
        forgetProject: vi.fn(),
        noteSpawn: vi.fn(),
        checkpointForQuit: vi.fn(async () => {}),
      });
      try {
        const handler = operation === "kill" ? getKillHandler() : getGracefulKillHandler();
        await handler({}, "term-1", { forRestart: true });
        // A process ended from the Processes dialog leaves its pane behind.
        await handler({}, "term-1");
        expect(forgetPane).not.toHaveBeenCalled();

        await handler({}, "term-1", { closesPane: true });
        expect(forgetPane).toHaveBeenCalledExactlyOnceWith("term-1");
      } finally {
        setContinuationForgetter(null);
      }
    }
  );

  it("does not journal the assistant's overlay terminal on close", async () => {
    // The path the assistant travels every time it closes: removePanel ->
    // terminal:kill -> persistCloseRecord. Journaling here is what put the
    // assistant's conversation in the resume picker (#12183).
    ptyClient.getTerminalAsync.mockResolvedValue({ ...agentInfo, isAssistantTerminal: true });
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getKillHandler()({}, "term-1");

    // Still torn down gracefully — only the resume record is suppressed.
    expect(ptyClient.gracefulKill).toHaveBeenCalledWith("term-1");
    expect(persistAgentSessionMock).not.toHaveBeenCalled();
  });
  it("does not journal the assistant on an explicit gracefulKill either", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue({ ...agentInfo, isAssistantTerminal: true });
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getGracefulKillHandler()({}, "term-1");

    expect(persistAgentSessionMock).not.toHaveBeenCalled();
  });

  it("routes an agent terminal kill through gracefulKill and journals a record", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue(agentInfo);
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getKillHandler()({}, "term-1");

    expect(ptyClient.gracefulKill).toHaveBeenCalledWith("term-1");
    expect(ptyClient.kill).not.toHaveBeenCalled();
    expect(persistAgentSessionMock).toHaveBeenCalledTimes(1);
    const [record] = persistAgentSessionMock.mock.calls[0];
    expect(record.sessionId).toBe("sess-abc");
    expect(record.agentId).toBe("claude");
    expect(record.cwd).toBe("/repo/feature");
    expect(record.branch).toBe("feature/foo");
    expect(record).not.toHaveProperty("scheduledRun");
  });

  it("names a scheduled run's ids on the record a kill journals (#15977)", async () => {
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    ptyClient.getTerminalAsync.mockResolvedValue({ ...agentInfo, scheduledRun: run });
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getKillHandler()({}, "term-1");

    expect(persistAgentSessionMock.mock.calls[0][0].scheduledRun).toEqual(run);
  });

  it("hard-kills a non-agent terminal without journaling", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue({ id: "term-2", cwd: "/repo" });
    register();

    await getKillHandler()({}, "term-2");

    expect(ptyClient.kill).toHaveBeenCalledWith("term-2");
    expect(ptyClient.gracefulKill).not.toHaveBeenCalled();
    expect(persistAgentSessionMock).not.toHaveBeenCalled();
  });

  it("does not journal when gracefulKill yields no session id", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue(agentInfo);
    ptyClient.gracefulKill.mockResolvedValue(null);
    register();

    await getKillHandler()({}, "term-1");

    expect(ptyClient.gracefulKill).toHaveBeenCalledWith("term-1");
    expect(persistAgentSessionMock).not.toHaveBeenCalled();
  });

  it("journals on the gracefulKill handler and returns the session id", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue(agentInfo);
    ptyClient.gracefulKill.mockResolvedValue("sess-xyz");
    register();

    const result = await getGracefulKillHandler()({}, "term-1");

    expect(result).toBe("sess-xyz");
    expect(persistAgentSessionMock).toHaveBeenCalledTimes(1);
    expect(persistAgentSessionMock.mock.calls[0][0].sessionId).toBe("sess-xyz");
  });

  it("still journals (branch undefined) when the branch lookup fails", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue(agentInfo);
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    worktreeService.getMonitorAsync.mockRejectedValue(new Error("workspace host gone"));
    register();

    await getKillHandler()({}, "term-1");

    expect(persistAgentSessionMock).toHaveBeenCalledTimes(1);
    expect(persistAgentSessionMock.mock.calls[0][0].branch).toBeUndefined();
  });

  it("treats a detached HEAD as no branch", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue(agentInfo);
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    worktreeService.getMonitorAsync.mockResolvedValue({ branch: "HEAD" });
    register();

    await getKillHandler()({}, "term-1");

    expect(persistAgentSessionMock.mock.calls[0][0].branch).toBeUndefined();
  });

  it("journals a kill of a pane in the trash as the user's close, naming that trash", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue({
      ...agentInfo,
      spawnedAt: 1_000,
      isTrashed: true,
      trashExpiresAt: 50_000,
    });
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getKillHandler()({}, "term-1");

    const [record] = persistAgentSessionMock.mock.calls[0];
    expect(record.closedBy).toBe("user");
    expect(record.terminal).toEqual({ id: "term-1", spawnedAt: 1_000 });
    expect(record.trash).toEqual({ expiresAt: 50_000, closedAt: 50_000 - TRASH_TTL_MS });
  });

  it("journals a kill of a pane the user had not closed as a kill, with no trash", async () => {
    ptyClient.getTerminalAsync.mockResolvedValue({ ...agentInfo, spawnedAt: 1_000 });
    ptyClient.gracefulKill.mockResolvedValue("sess-abc");
    register();

    await getKillHandler()({}, "term-1");

    const [record] = persistAgentSessionMock.mock.calls[0];
    expect(record.closedBy).toBe("kill");
    expect(record.trash).toBeUndefined();
  });

  it.each(["kill", "gracefulKill"] as const)(
    "journals a %s for a restart as a restart, never a user close",
    async (operation) => {
      ptyClient.getTerminalAsync.mockResolvedValue({ ...agentInfo, spawnedAt: 1_000 });
      ptyClient.gracefulKill.mockResolvedValue("sess-abc");
      register();
      const handler = operation === "kill" ? getKillHandler() : getGracefulKillHandler();

      await handler({}, "term-1", { forRestart: true });

      const [record] = persistAgentSessionMock.mock.calls[0];
      expect(record.closedBy).toBe("restart");
      expect(record.trash).toBeUndefined();
    }
  );
});

describe("terminal spawn handler - Windows PATH refresh", () => {
  const realPlatform = process.platform;
  const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  };

  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    refreshWindowsPathForSpawnMock.mockResolvedValue(undefined);
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({ id: "p1", name: "P", path: "/projects/p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
  });

  afterEach(() => setPlatform(realPlatform));

  function spawnHandlerForTest() {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    return getSpawnHandler();
  }

  it("releases the pane config when the agent executable cannot be resolved", async () => {
    setPlatform("win32");
    resolveWindowsCliTargetMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Cannot launch CLI: claude"), { code: "ENOENT" });
    });
    const handler = spawnHandlerForTest();

    await expect(
      handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          id: "claude-pane",
          cols: 80,
          rows: 24,
          command: "claude",
          launchAgentId: "claude",
        } as unknown as Parameters<typeof handler>[1]
      )
    ).rejects.toThrow(/Failed to spawn terminal: Cannot launch CLI/);

    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(mockRevokePaneConfig).toHaveBeenCalledWith("claude-pane");
  });

  it("resolves the agent against the pane's PATH whatever its casing", async () => {
    setPlatform("win32");
    const savedPath = process.env.PATH;
    process.env.PATH = "C:\\global";
    try {
      const handler = spawnHandlerForTest();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          command: "claude",
          launchAgentId: "claude",
          env: { Path: "C:\\project-tools" },
        } as unknown as Parameters<typeof handler>[1]
      );

      const options = resolveWindowsCliTargetMock.mock.calls.at(-1)?.[1] as {
        env: Record<string, string>;
      };
      const pathEntries = Object.entries(options.env).filter(([key]) => /^path$/i.test(key));
      expect(pathEntries.map(([, value]) => value)).toEqual(["C:\\project-tools"]);
    } finally {
      process.env.PATH = savedPath;
    }
  });

  it("hands a Decisions relay update to the system PowerShell when its shell can't end with it (#16201)", async () => {
    setPlatform("win32");
    const handler = spawnHandlerForTest();
    const command =
      "npx.cmd --yes @daintreehq/decisions-cli@0.3.0 update --url https://r.example.dev --protocol 1";

    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        id: "daintree-decisions-update-6f1c2c4e",
        cols: 80,
        rows: 24,
        kind: "terminal",
        shell: "C:\\Program Files\\Git\\bin\\bash.exe",
        command,
      } as unknown as Parameters<typeof handler>[1]
    );

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.shell).toMatch(/powershell\.exe$/i);
    // The exit form: no -NoExit, so the PTY ends with the CLI's status.
    expect(spawnArgs.args.slice(0, 2)).toEqual(["-NoLogo", "-EncodedCommand"]);
    const script = Buffer.from(spawnArgs.args[2], "base64").toString("utf16le");
    expect(script).toContain(command);
    expect(script).toContain("if ($LASTEXITCODE) { exit $LASTEXITCODE }");
    expect(spawnArgs.postSpawnInput).toBeUndefined();
  });

  it("Windows agent startup preserves literal argv and the persisted command", async () => {
    setPlatform("win32");
    const handler = spawnHandlerForTest();

    await handler({} as Electron.IpcMainInvokeEvent, {
      cols: 80,
      rows: 24,
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude",
    });

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs.shell).toMatch(/powershell\.exe$/i);
    expect(spawnArgs.args.slice(0, 3)).toEqual(["-NoLogo", "-NoExit", "-EncodedCommand"]);
    const script = Buffer.from(spawnArgs.args[3], "base64").toString("utf16le");
    expect(script).toContain("[System.Diagnostics.Process]::Start($start)");
    expect(script).toContain("$start.FileName = 'C:\\test\\agent.exe'");
    expect(spawnArgs.command).toBe("claude");
    expect(spawnArgs.postSpawnInput).toBeUndefined();
    expect(ptyClient.write).not.toHaveBeenCalled();
  });

  it("resolves the agent executable before binding the pane's MCP config, once", async () => {
    setPlatform("win32");
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(true);
    mockCurrentPort.mockReturnValue(45454);
    mockPreparePaneConfig.mockResolvedValue({
      configPath: "C:\\cfg\\pane.json",
      args: ["--mcp-config", "C:\\cfg\\pane.json"],
      env: {},
      token: "pane-token",
    });
    mockGetProjectSettings.mockResolvedValue({ daintreeMcpTier: "core" });
    // The pane's window shows p1, so the launch reads p1's settings.
    mockGetProjectById.mockReturnValue({ id: "p1", path: "/projects/p", name: "p" });
    const handler = spawnHandlerForTest();

    await handler(
      { projectId: "p1" } as unknown as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        command: "claude",
        launchAgentId: "claude",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(resolveWindowsCliTargetMock).toHaveBeenCalledTimes(1);
    expect(resolveWindowsCliTargetMock.mock.calls[0]?.[0]).toBe("claude");
    expect(mockPreparePaneConfig).toHaveBeenCalledTimes(1);
    // No await between the bindings and the spawn: the PATH search is done first.
    expect(resolveWindowsCliTargetMock.mock.invocationCallOrder[0]).toBeLessThan(
      mockPreparePaneConfig.mock.invocationCallOrder[0]!
    );
    const spawnArgs = ptyClient.spawn.mock.calls[0]?.[1] as { command: string };
    expect(spawnArgs.command).toContain("--mcp-config");
  });

  it("chooses a command launch's shell after the PATH refresh, waiting briefly for its search", async () => {
    setPlatform("win32");
    const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    let defaultShell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    let release!: () => void;
    refreshWindowsPathForSpawnMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve();
        })
    );
    // The adopted PATH holds PowerShell 7; the search for it answers in the wait.
    waitForWindowsShellMock.mockImplementation(async () => {
      defaultShell = PWSH;
    });
    getDefaultShellMock.mockImplementation(() => defaultShell);
    try {
      const handler = spawnHandlerForTest();
      const pending = handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          command: "claude",
          launchAgentId: "claude",
        } as unknown as Parameters<typeof handler>[1]
      );
      await vi.waitFor(() => expect(refreshWindowsPathForSpawnMock).toHaveBeenCalled());
      expect(waitForWindowsShellMock).not.toHaveBeenCalled();
      expect(getDefaultShellMock).not.toHaveBeenCalled();

      release();
      await pending;
      expect(waitForWindowsShellMock).toHaveBeenCalledWith(2_000);
      expect(waitForWindowsShellMock.mock.invocationCallOrder[0]).toBeLessThan(
        getDefaultShellMock.mock.invocationCallOrder[0]!
      );
      const spawnArgs = ptyClient.spawn.mock.calls[0]?.[1] as { shell: string };
      expect(spawnArgs.shell).toBe(PWSH);
    } finally {
      waitForWindowsShellMock.mockImplementation(async () => {});
      getDefaultShellMock.mockImplementation(() => "/bin/zsh");
    }
  });

  it("does not wait for the default shell when nothing is launched in it", async () => {
    setPlatform("win32");
    const handler = spawnHandlerForTest();

    await handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 });
    await handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        command: "claude",
        launchAgentId: "claude",
        shell: "C:\\Program Files\\Git\\bin\\bash.exe",
      } as unknown as Parameters<typeof handler>[1]
    );

    expect(waitForWindowsShellMock).not.toHaveBeenCalled();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(2);
  });

  it("holds the spawn until the refresh settles", async () => {
    setPlatform("win32");
    let release!: () => void;
    refreshWindowsPathForSpawnMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve();
        })
    );
    const handler = spawnHandlerForTest();

    const pending = handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 });
    await vi.waitFor(() => expect(refreshWindowsPathForSpawnMock).toHaveBeenCalled());

    // A terminal spawned against the pre-refresh PATH is exactly the bug.
    expect(ptyClient.spawn).not.toHaveBeenCalled();

    release();
    await pending;
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("skips the refresh when the caller already supplies a PATH", async () => {
    setPlatform("win32");
    const handler = spawnHandlerForTest();

    await handler({} as Electron.IpcMainInvokeEvent, {
      // Deliberately an odd spelling: Windows resolves it the same, so the skip
      // has to fold case rather than recognise a few known variants.
      cols: 80,
      rows: 24,
      env: { pAtH: "C:\\Custom" },
    });

    // The caller's PATH wins downstream, so the registry read would be pure latency.
    expect(refreshWindowsPathForSpawnMock).not.toHaveBeenCalled();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("still refreshes for restore spawns, leaving the throttle to suppress the burst", async () => {
    setPlatform("win32");
    const handler = spawnHandlerForTest();

    await handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24, restore: true });

    expect(refreshWindowsPathForSpawnMock).toHaveBeenCalledTimes(1);
  });

  it("does not touch the spawn path on macOS or Linux", async () => {
    setPlatform("darwin");
    const handler = spawnHandlerForTest();

    await handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 });

    expect(refreshWindowsPathForSpawnMock).not.toHaveBeenCalled();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("spawns anyway when the refresh rejects", async () => {
    setPlatform("win32");
    refreshWindowsPathForSpawnMock.mockRejectedValue(new Error("reg query exploded"));
    const handler = spawnHandlerForTest();

    await expect(
      handler({} as Electron.IpcMainInvokeEvent, { cols: 80, rows: 24 })
    ).resolves.toBeTruthy();
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("terminal spawn handler - no host agent ceiling (#14810)", () => {
  const GiB = 1024 * 1024 * 1024;
  type FakeSpawnOptions = { launchAgentId?: string };
  let live: Map<string, FakeSpawnOptions>;
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    countLiveAgentTerminals: ReturnType<typeof vi.fn<(excludeId?: string) => number>>;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockRevokePaneConfig.mockResolvedValue(undefined);
    live = new Map();
    // Registers synchronously and counts the way PtyClient did when it capped a
    // host, so a ceiling restored here refuses for the right reason.
    ptyClient = {
      spawn: vi.fn((id: string, options: FakeSpawnOptions) => live.set(id, options)),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
      countLiveAgentTerminals: vi.fn<(excludeId?: string) => number>((excludeId) => {
        let count = 0;
        for (const [id, options] of live) if (id !== excludeId && options.launchAgentId) count++;
        return count;
      }),
    };
    // A small host serving Shells: the RAM that once capped it at two agents.
    const { default: os } = await import("os");
    vi.spyOn(os, "totalmem").mockReturnValue(8 * GiB);
    const { _resetRemoteServicesForTest, registerRemoteService } =
      await import("../../../../remote/runtime.js");
    _resetRemoteServicesForTest();
    registerRemoteService("hostServer", {} as never);
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { _resetRemoteServicesForTest } = await import("../../../../remote/runtime.js");
    _resetRemoteServicesForTest();
  });

  function fillWithAgents(count: number): void {
    for (let i = 0; i < count; i++) live.set(`agent-${i}`, { launchAgentId: "claude" });
  }

  async function agentSpawn(id: string, extra: Record<string, unknown> = {}) {
    const os = await import("os");
    return getSpawnHandler()(
      {} as Electron.IpcMainInvokeEvent,
      {
        id,
        cwd: os.homedir(),
        cols: 80,
        rows: 24,
        launchAgentId: "claude",
        command: "claude",
        ...extra,
      } as unknown as Parameters<ReturnType<typeof getSpawnHandler>>[1]
    );
  }

  it("starts every agent launch on a host with Host mode on, however many are live", async () => {
    fillWithAgents(10);

    for (let i = 0; i < 20; i++) {
      await expect(agentSpawn(`new-${i}`)).resolves.toBe(`new-${i}`);
    }

    expect(ptyClient.spawn).toHaveBeenCalledTimes(20);
    expect(ptyClient.countLiveAgentTerminals()).toBe(30);
  });

  it("starts launches that arrive at once from several Shells", async () => {
    fillWithAgents(10);
    const ids = Array.from({ length: 12 }, (_, i) => `concurrent-${i}`);

    await expect(Promise.all(ids.map((id) => agentSpawn(id)))).resolves.toEqual(ids);
    expect(ptyClient.spawn).toHaveBeenCalledTimes(ids.length);
  });

  it("starts a restored agent past the old ceiling too", async () => {
    fillWithAgents(10);

    await expect(agentSpawn("restored", { restore: true })).resolves.toBe("restored");
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("terminal spawn handler - a preset arming the pane to continue (#17912)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    disposeLifecycleLedger();
    // Records the launch as PtyClient.spawn does, minting the generation.
    ptyClient = {
      spawn: vi.fn((id: string, options: Parameters<typeof ledgerFactsFromSpawnOptions>[0]) => {
        getLifecycleLedger().recordLaunch(id, ledgerFactsFromSpawnOptions(options));
      }),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockIsHelpTerminal.mockReturnValue(false);
  });

  afterEach(() => {
    disposeLifecycleLedger();
  });

  const codexSpawn = async (overrides: Record<string, unknown> = {}) => {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    const os = await import("os");
    return handler({} as Electron.IpcMainInvokeEvent, {
      id: "terminal-codex",
      projectId: "project-1",
      cwd: os.homedir(),
      cols: 80,
      rows: 24,
      launchAgentId: "codex",
      command: "codex",
      agentPresetId: "spare",
      originalAgentPresetId: "work",
      ...overrides,
    });
  };

  it("tells the continuation about the launch after its spawn, with the spawn's generation", async () => {
    await codexSpawn();

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(mockNoteContinuationLaunch).toHaveBeenCalledWith({
      terminalId: "terminal-codex",
      projectId: "project-1",
      launchGeneration: getLifecycleLedger().currentGeneration("terminal-codex"),
      agentId: "codex",
      presetId: "spare",
      originalPresetId: "work",
    });
  });

  it("records the launch's account on the terminal, and drops one that isn't an account id", async () => {
    // #18191: what every close path reads when it journals the session.
    await codexSpawn({ agentAccountId: "work" });
    expect(ptyClient.spawn.mock.calls[0][1]).toMatchObject({
      agentPresetId: "spare",
      agentAccountId: "work",
    });

    ptyClient.spawn.mockClear();
    await codexSpawn({ id: "terminal-codex-2", agentAccountId: "not an id" });
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(ptyClient.spawn.mock.calls[0][1].agentAccountId).toBeUndefined();
  });

  describe("through a preset's launcher (#18595)", () => {
    const nodeLauncher = {
      command: process.execPath,
      args: ["--profile", "my local"],
    };
    const withPresets = async (customPresets: unknown[]) => {
      const { store } = await import("../../../../store.js");
      vi.mocked(store.get).mockImplementation(((key: string) =>
        key === "agentSettings" ? { agents: { codex: { customPresets } } } : undefined) as never);
    };
    afterEach(async () => {
      const { store } = await import("../../../../store.js");
      vi.mocked(store.get).mockReset();
    });

    it.skipIf(process.platform === "win32")(
      "runs the launcher and stores the agent's own command, then launches plain as before",
      async () => {
        await withPresets([{ id: "spare", name: "Spare", launcher: nodeLauncher }]);
        await codexSpawn({
          command: "codex --model x 'a prompt'",
          agentLauncherPresetId: "spare",
        });
        const wrapped = ptyClient.spawn.mock.calls[0][1];
        expect(wrapped.command).toBe("codex --model x 'a prompt'");
        expect(wrapped.agentLauncherPresetId).toBe("spare");
        const line = wrapped.args.join(" ");
        expect(line).toMatch(/--profile 'my local' codex --model x 'a prompt'/);
        expect(line).toContain(process.execPath.split("/").pop());

        await codexSpawn({
          id: "terminal-plain",
          command: "codex --model x 'a prompt'",
          agentPresetId: undefined,
          originalAgentPresetId: undefined,
        });
        const plain = ptyClient.spawn.mock.calls[1][1];
        expect(plain).not.toHaveProperty("agentLauncher");
        expect(plain).not.toHaveProperty("agentLauncherPresetId");
        expect(plain.args.join(" ")).not.toContain("--profile");
      }
    );

    it("spawns nothing for a launch that doesn't record the launcher its preset has now", async () => {
      await withPresets([{ id: "spare", name: "Spare", launcher: nodeLauncher }]);
      await expect(codexSpawn()).rejects.toThrow(/after this launch was prepared/);
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    });

    it("spawns nothing when the launcher is missing or its preset was deleted", async () => {
      await withPresets([
        {
          id: "spare",
          name: "Spare",
          launcher: { command: "no-such-launcher-18595" },
        },
      ]);
      await expect(codexSpawn()).rejects.toThrow(/no-such-launcher-18595/);

      await withPresets([]);
      await expect(
        codexSpawn({
          agentPresetId: undefined,
          agentLauncherPresetId: "spare",
        })
      ).rejects.toThrow(/deleted/);
      await withPresets([{ id: "spare", name: "Spare" }]);
      await expect(codexSpawn({ agentLauncherPresetId: "spare" })).rejects.toThrow(/no longer has/);
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    });

    it("restarts an assistant's own terminal through the launcher its session ran through", async () => {
      await withPresets([]);
      mockIsHelpTerminal.mockReturnValue(true);
      mockTerminalLauncher.mockReturnValueOnce("spare");
      await expect(codexSpawn({ agentPresetId: undefined })).rejects.toThrow(/deleted/);
      expect(mockTerminalLauncher).toHaveBeenCalledWith("terminal-codex");
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")(
      "reopens an assistant's conversation as it ran, whatever today's preset is",
      async () => {
        await withPresets([
          { id: "spare", name: "Spare", launcher: nodeLauncher },
          { id: "work", name: "Work", launcher: { command: process.execPath, args: ["--work"] } },
        ]);
        mockValidateToken.mockReturnValue("core");
        mockGetCodexLaunchArgs.mockReturnValue(["-c", "x=1"]);
        const reopen = (id: string) =>
          codexSpawn({
            id,
            command: "codex resume conv-1",
            agentSessionId: "conv-1",
            agentPresetId: "spare",
            agentPresetSource: "custom",
            agentAccountId: "acct-1",
            agentLauncherPresetId: "spare",
            env: { DAINTREE_MCP_TOKEN: "help-token" },
          });
        try {
          mockKeptLauncher.mockReturnValueOnce("work");
          await reopen("assistant-wrapped");
          expect(mockKeptLauncher).toHaveBeenCalledWith("help-token", "conv-1");
          expect(ptyClient.spawn.mock.calls[0][1]).toMatchObject({
            agentLauncherPresetId: "work",
            agentLauncher: { args: ["--work"] },
          });
          expect(mockRecordLaneLaunchForToken).toHaveBeenLastCalledWith(
            "help-token",
            "conv-1",
            expect.objectContaining({ agentLauncherPresetId: "work" })
          );

          // What it ran on is kept with the conversation (#18600).
          expect(mockRecordLaneLaunchForToken.mock.lastCall?.[2]).toMatchObject({
            launchPreset: { presetId: "spare", accountId: "acct-1", source: "custom" },
          });

          // A view that fell back to another backend than it was told starts nothing.
          mockAllowsLaunchPreset.mockReturnValueOnce(false);
          await expect(reopen("assistant-elsewhere")).rejects.toThrow(/preset/);
          expect(mockAllowsLaunchPreset).toHaveBeenLastCalledWith("help-token", {
            presetId: "spare",
            accountId: "acct-1",
            source: "custom",
            reopens: "conv-1",
          });
          expect(ptyClient.spawn).toHaveBeenCalledTimes(1);

          mockKeptLauncher.mockReturnValueOnce(null);
          await reopen("assistant-plain");
          expect(ptyClient.spawn.mock.calls[1][1]).not.toHaveProperty("agentLauncher");
        } finally {
          mockGetCodexLaunchArgs.mockReturnValue(null);
          mockValidateToken.mockReturnValue(false);
        }
      }
    );
  });

  it("reads what the previous run saved before the spawn goes out (#18193)", async () => {
    let finishRead!: () => void;
    mockPrepareContinuationLaunch.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRead = resolve))
    );
    const spawning = codexSpawn();
    await vi.waitFor(() => expect(mockPrepareContinuationLaunch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ptyClient.spawn).not.toHaveBeenCalled();
    finishRead();
    await spawning;
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });

  it("tells the continuation what a restore resumes, and nothing of it for any other launch (#18193)", async () => {
    await codexSpawn({ restore: true, agentSessionId: "019a-thread" });
    expect(mockNoteContinuationLaunch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        restore: { agentId: "codex", sessionId: "019a-thread", startsFresh: false },
      })
    );
    await codexSpawn({ id: "terminal-codex-2" });
    expect(mockNoteContinuationLaunch.mock.calls.at(-1)![0]).not.toHaveProperty("restore");
  });

  it("names a restore that forks its conversation as a fresh one (#18193)", async () => {
    const claudeRestore = {
      id: "terminal-claude",
      launchAgentId: "claude",
      command: "claude --resume 1ad2578c-b710-4302-90c1-b222c4c29aa2",
      agentSessionId: "1ad2578c-b710-4302-90c1-b222c4c29aa2",
      restore: true,
    };
    await codexSpawn(claudeRestore);
    expect(mockNoteContinuationLaunch).toHaveBeenLastCalledWith(
      expect.objectContaining({ restore: expect.objectContaining({ startsFresh: false }) })
    );
    await codexSpawn({
      id: "terminal-claude",
      launchAgentId: "claude",
      command: "claude --resume 1ad2578c-b710-4302-90c1-b222c4c29aa2",
      agentSessionId: "1ad2578c-b710-4302-90c1-b222c4c29aa2",
      agentLaunchFlags: ["--fork-session"],
      restore: true,
    });
    expect(mockNoteContinuationLaunch).toHaveBeenLastCalledWith(
      expect.objectContaining({ restore: expect.objectContaining({ startsFresh: true }) })
    );
  });

  it("names the launch's own preset as the original when the launch names none", async () => {
    await codexSpawn({ originalAgentPresetId: undefined });

    expect(mockNoteContinuationLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ presetId: "spare", originalPresetId: "spare" })
    );
  });

  it("names each launch's own generation, a restart's included", async () => {
    await codexSpawn();
    await codexSpawn();

    const generations = mockNoteContinuationLaunch.mock.calls.map(
      (call) => (call as [{ launchGeneration: number }])[0].launchGeneration
    );
    expect(generations).toHaveLength(2);
    expect(generations[1]).toBeGreaterThan(generations[0]!);
    expect(generations[1]).toBe(getLifecycleLedger().currentGeneration("terminal-codex"));
  });

  it("says nothing when PtyClient refuses the spawn before sending it", async () => {
    await codexSpawn();
    mockNoteContinuationLaunch.mockClear();
    // Refused without minting: the generation still current is the first launch's.
    ptyClient.spawn.mockImplementation(() => {});

    await codexSpawn();

    expect(mockNoteContinuationLaunch).not.toHaveBeenCalled();
  });

  it("only names any other spawn, for an agent Daintree can't continue, a shell, or the Assistant", async () => {
    const noteSpawn = vi.fn();
    setContinuationForgetter({
      forgetPane: vi.fn(),
      forgetProject: vi.fn(),
      noteSpawn,
      checkpointForQuit: vi.fn(async () => {}),
    });
    try {
      await codexSpawn({ id: "gemini-pane", launchAgentId: "gemini", command: "gemini" });
      await codexSpawn({ id: "shell-pane", launchAgentId: undefined, command: undefined });
      mockIsHelpTerminal.mockReturnValue(true);
      await codexSpawn({ id: "assistant-pane" });
    } finally {
      setContinuationForgetter(null);
    }

    expect(ptyClient.spawn).toHaveBeenCalledTimes(3);
    expect(mockNoteContinuationLaunch).not.toHaveBeenCalled();
    expect(noteSpawn.mock.calls.map((call) => call[0])).toEqual([
      "gemini-pane",
      "shell-pane",
      "assistant-pane",
    ]);
    expect(noteSpawn).toHaveBeenCalledWith(
      "shell-pane",
      "project-1",
      getLifecycleLedger().currentGeneration("shell-pane")
    );
  });
});

describe("terminal spawn handler - a recipe step's When done (#16172)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    disposeLifecycleLedger();
    // Records the launch as PtyClient.spawn does, minting the generation.
    ptyClient = {
      spawn: vi.fn((id: string, options: Parameters<typeof ledgerFactsFromSpawnOptions>[0]) => {
        getLifecycleLedger().recordLaunch(id, ledgerFactsFromSpawnOptions(options));
      }),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue(null);
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockIsHelpTerminal.mockReturnValue(false);
  });

  afterEach(() => {
    disposeLifecycleLedger();
    _resetScheduledRunAdmissionForTest();
  });

  const recipeSpawn = async (overrides: Record<string, unknown> = {}) => {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    const os = await import("os");
    return handler({} as Electron.IpcMainInvokeEvent, {
      id: "terminal-review",
      projectId: "project-1",
      cwd: os.homedir(),
      cols: 80,
      rows: 24,
      launchAgentId: "claude",
      command: "claude 'Review'",
      handbackCode: "k7f3qa",
      whenDone: "close",
      ...overrides,
    });
  };

  it("arms a fresh agent launch with its code, after the spawn the host reports for", async () => {
    await recipeSpawn();

    expect(ptyClient.spawn.mock.calls[0]?.[1]).toMatchObject({
      handbackCode: "k7f3qa",
      handbackInstruction: "run",
    });
    expect(mockArmWhenDoneLaunch).toHaveBeenCalledWith({
      terminalId: "terminal-review",
      projectId: "project-1",
      launchGeneration: getLifecycleLedger().currentGeneration("terminal-review"),
      choice: "close",
      code: "k7f3qa",
    });
  });

  it("never arms a respawn under an id that already ran, as a restart is", async () => {
    await recipeSpawn();
    mockArmWhenDoneLaunch.mockClear();

    await recipeSpawn();

    expect(mockArmWhenDoneLaunch).not.toHaveBeenCalled();
    expect(ptyClient.spawn.mock.calls[1]?.[1]).not.toHaveProperty("handbackInstruction");
  });

  it("arms the choice it was given", async () => {
    await recipeSpawn({ whenDone: "background" });

    expect(mockArmWhenDoneLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ choice: "background" })
    );
  });

  it("never arms a restore, a launch with no code, a shell, or an agent with no command", async () => {
    await recipeSpawn({ id: "restored", restore: true });
    await recipeSpawn({ id: "no-code", handbackCode: undefined });
    await recipeSpawn({ id: "shell", launchAgentId: undefined });
    await recipeSpawn({ id: "bare-agent", command: "" });

    expect(ptyClient.spawn).toHaveBeenCalledTimes(4);
    expect(mockArmWhenDoneLaunch).not.toHaveBeenCalled();
    for (const call of ptyClient.spawn.mock.calls) {
      expect(call[1]).not.toHaveProperty("handbackInstruction");
    }
  });

  it("leaves a scheduled run's launch to its own done policy", async () => {
    const reserved = reserveScheduledLaunch({
      runId: "run-1",
      scheduleId: "schedule-1",
      projectId: "project-1",
      terminalId: "terminal-review",
      agentId: "claude",
      admit: vi.fn(),
    });

    await recipeSpawn({ scheduledRun: { scheduleId: "schedule-1", runId: "run-1" } });

    expect(reserved.state()).toEqual({ kind: "registered" });
    expect(mockArmWhenDoneLaunch).not.toHaveBeenCalled();
    // The run's own report still goes out for its code.
    expect(ptyClient.spawn.mock.calls[0]?.[1]).toMatchObject({ handbackInstruction: "run" });
  });

  it("never arms the Assistant's own terminal", async () => {
    mockIsHelpTerminal.mockReturnValue(true);

    await recipeSpawn();

    expect(mockArmWhenDoneLaunch).not.toHaveBeenCalled();
  });

  it("arms nothing when PtyClient refuses the spawn before sending it", async () => {
    ptyClient.spawn.mockImplementation(() => {});

    await recipeSpawn();

    expect(mockArmWhenDoneLaunch).not.toHaveBeenCalled();
  });

  it("refuses a value other than background or close", async () => {
    await expect(recipeSpawn({ whenDone: "keep" })).rejects.toThrow(/validation/i);
    expect(ptyClient.spawn).not.toHaveBeenCalled();
  });
});

describe("terminal spawn handler - main-screen launch env (#16355)", () => {
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;

  const claudeInlineEnv = () => AGENT_REGISTRY.claude.capabilities?.inlineModeEnv ?? {};
  const undeclaredAgentId = () => {
    const agentId = (Object.keys(AGENT_REGISTRY) as Array<keyof typeof AGENT_REGISTRY>).find(
      (id) =>
        AGENT_REGISTRY[id].capabilities !== undefined &&
        AGENT_REGISTRY[id].capabilities.inlineModeEnv === undefined
    );
    expect(agentId).toBeDefined();
    return agentId!;
  };

  async function spawnWith(options: Record<string, unknown>): Promise<Record<string, string>> {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    await handler({} as Electron.IpcMainInvokeEvent, {
      cols: 80,
      rows: 24,
      cwd: tmpDir,
      ...options,
    });
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    return (ptyClient.spawn.mock.calls[0][1].env ?? {}) as Record<string, string>;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = { spawn: vi.fn(), hasTerminal: vi.fn(() => false), write: vi.fn() };
    mockGetCurrentProject.mockReturnValue({ id: "p1", path: tmpDir, name: "p" });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockIsRunning.mockReturnValue(false);
    mockCurrentPort.mockReturnValue(null);
    mockGetClaudeLaunchArgs.mockReturnValue([]);
    mockGetBypassPermissions.mockReturnValue(false);
    mockMarkTerminalForToken.mockReturnValue(true);
    mockIsHelpTerminal.mockReturnValue(false);
    mockGetAssistantScratchEnv.mockReturnValue(null);
  });

  it("keeps a Claude launch on the main screen whatever the user's Claude config picks", async () => {
    expect(Object.keys(claudeInlineEnv()).length).toBeGreaterThan(0);

    const env = await spawnWith({ command: "claude", launchAgentId: "claude" });

    expect(env).toMatchObject(claudeInlineEnv());
  });

  it.each([
    ["a restart's", false],
    ["a restore's", true],
  ])("carries it on %s resume of the pane", async (_label, restore) => {
    const sessionId = "0b6a1c2e-6f4b-4f43-9d55-1b7b2f1f8a10";
    const env = await spawnWith({
      command: `claude --resume ${sessionId}`,
      launchAgentId: "claude",
      agentSessionId: sessionId,
      restore,
    });

    const spawnArgs = ptyClient.spawn.mock.calls[0][1];
    expect(spawnArgs).toMatchObject({ restore, agentSessionId: sessionId });
    expect(spawnArgs.command).toContain(sessionId);
    expect(env).toMatchObject(claudeInlineEnv());
  });

  it("carries it on a Claude pane spawned before its command is known", async () => {
    const env = await spawnWith({ launchAgentId: "claude" });

    expect(env).toMatchObject(claudeInlineEnv());
  });

  it.skipIf(process.platform === "win32")(
    "carries it into a shell that types the command in, which the PTY pool can serve",
    async () => {
      getDefaultShellMock.mockReturnValue("/usr/local/bin/fish");
      try {
        const env = await spawnWith({ command: "claude", launchAgentId: "claude" });

        const spawnArgs = ptyClient.spawn.mock.calls[0][1];
        expect(spawnArgs.shell).toBeUndefined();
        expect(spawnArgs.args).toBeUndefined();
        expect(spawnArgs.postSpawnInput).toBe("claude\r");
        expect(env).toMatchObject(claudeInlineEnv());
      } finally {
        getDefaultShellMock.mockReturnValue("/bin/zsh");
      }
    }
  );

  it("replaces a differently-cased copy of the variable on Windows", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const lowered = Object.fromEntries(
        Object.keys(claudeInlineEnv()).map((key) => [key.toLowerCase(), "0"])
      );

      const env = await spawnWith({ command: "claude", launchAgentId: "claude", env: lowered });

      for (const [key, value] of Object.entries(claudeInlineEnv())) {
        const copies = Object.entries(env).filter(([k]) => k.toUpperCase() === key.toUpperCase());
        expect(copies).toEqual([[key, value]]);
      }
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("wins over a value the user's preset or project env sets", async () => {
    const overridden = Object.fromEntries(Object.keys(claudeInlineEnv()).map((key) => [key, "0"]));

    const env = await spawnWith({
      command: "claude",
      launchAgentId: "claude",
      env: { ...overridden, ANTHROPIC_BASE_URL: "https://example.test" },
    });

    expect(env).toMatchObject({ ...claudeInlineEnv(), ANTHROPIC_BASE_URL: "https://example.test" });
  });

  it("applies to the Assistant's Claude session too", async () => {
    mockValidateToken.mockImplementation((token) => (token === "help-token" ? "core" : false));

    const env = await spawnWith({
      command: "claude",
      launchAgentId: "claude",
      env: { DAINTREE_MCP_TOKEN: "help-token" },
    });

    expect(ptyClient.spawn.mock.calls[0][1].isAssistantTerminal).toBe(true);
    expect(env).toMatchObject({ ...claudeInlineEnv(), DAINTREE_MCP_TOKEN: "help-token" });
  });

  it("adds nothing to a plain shell", async () => {
    const env = await spawnWith({});

    for (const key of Object.keys(claudeInlineEnv())) expect(env[key]).toBeUndefined();
  });

  it("adds nothing for an agent that declares no main-screen env", async () => {
    const agentId = undeclaredAgentId();

    const env = await spawnWith({
      command: AGENT_REGISTRY[agentId].command,
      launchAgentId: agentId,
    });

    for (const key of Object.keys(claudeInlineEnv())) expect(env[key]).toBeUndefined();
  });

  it("follows each agent's own declaration rather than Claude's", async () => {
    const agentId = undeclaredAgentId();
    const capabilities = AGENT_REGISTRY[agentId].capabilities!;
    capabilities.inlineModeEnv = { EXAMPLE_MAIN_SCREEN: "1" };
    try {
      const env = await spawnWith({
        command: AGENT_REGISTRY[agentId].command,
        launchAgentId: agentId,
        env: { EXAMPLE_MAIN_SCREEN: "0", EXAMPLE_KEPT: "yes" },
      });

      expect(env).toMatchObject({ EXAMPLE_MAIN_SCREEN: "1", EXAMPLE_KEPT: "yes" });
      for (const key of Object.keys(claudeInlineEnv())) expect(env[key]).toBeUndefined();
    } finally {
      delete capabilities.inlineModeEnv;
    }
  });
});

describe("terminal spawn handler - forwarded ssh-agent (#17432)", () => {
  const project = { id: "project-a-id", name: "Project A", path: "/projects/a" };
  let ptyClient: { spawn: ReturnType<typeof vi.fn>; hasTerminal: ReturnType<typeof vi.fn> };
  let unregister: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    ptyClient = { spawn: vi.fn(), hasTerminal: vi.fn(() => false) };
    mockGetProjectById.mockReturnValue(project);
    mockGetProjectSettings.mockResolvedValue({});
  });

  afterEach(() => {
    unregister?.();
    unregister = null;
  });

  async function spawnEnv(options: Record<string, unknown> = {}) {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    await getSpawnHandler()({} as Electron.IpcMainInvokeEvent, {
      projectId: project.id,
      cols: 80,
      rows: 24,
      ...options,
    });
    return ptyClient.spawn.mock.calls[0]![1].env as Record<string, string> | undefined;
  }

  it("points a new terminal at the project's socket while its driver forwards an agent", async () => {
    const socketForSpawn = vi.fn(async (projectId: string) =>
      projectId === project.id ? "/run/user/1000/daintree/agent/abc.sock" : null
    );
    unregister = registerRemoteService("agentForwardingHost", {
      socketForSpawn,
      isForwarding: () => true,
      dispose: async () => {},
    });

    const env = await spawnEnv({ env: { SSH_AUTH_SOCK: "/from/project/env", KEEP: "1" } });

    expect(socketForSpawn).toHaveBeenCalledWith(project.id);
    expect(env).toMatchObject({
      SSH_AUTH_SOCK: "/run/user/1000/daintree/agent/abc.sock",
      KEEP: "1",
    });
  });

  it("leaves the environment alone when nobody forwards one", async () => {
    unregister = registerRemoteService("agentForwardingHost", {
      socketForSpawn: async () => null,
      isForwarding: () => false,
      dispose: async () => {},
    });

    expect(await spawnEnv({ env: { SSH_AUTH_SOCK: "/own/agent", KEEP: "1" } })).toMatchObject({
      SSH_AUTH_SOCK: "/own/agent",
      KEEP: "1",
    });
  });

  it("leaves it alone when forwarding stopped while the launch was built", async () => {
    unregister = registerRemoteService("agentForwardingHost", {
      socketForSpawn: async () => "/run/user/1000/daintree/agent/abc.sock",
      isForwarding: () => false,
      dispose: async () => {},
    });

    expect(await spawnEnv({ env: { SSH_AUTH_SOCK: "/own/agent", KEEP: "1" } })).toMatchObject({
      SSH_AUTH_SOCK: "/own/agent",
      KEEP: "1",
    });
  });

  it("spawns as before on a machine not in Host mode", async () => {
    expect(await spawnEnv({ env: { SSH_AUTH_SOCK: "/own/agent", KEEP: "1" } })).toMatchObject({
      SSH_AUTH_SOCK: "/own/agent",
      KEEP: "1",
    });
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
  });
});

describe("graceful kill of an Assistant's PTY (#17919)", () => {
  function gracefulKillHandler(ptyClient: unknown) {
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const calls = (ipcMain.handle as unknown as { mock: { calls: Array<[string, unknown]> } }).mock
      .calls;
    // The registration just made, not one an earlier test left behind.
    return [...calls].reverse().find((c) => c[0] === CHANNELS.TERMINAL_GRACEFUL_KILL)?.[1] as (
      event: unknown,
      id: string
    ) => Promise<string | null>;
  }

  beforeEach(() => {
    mockSnapshotLaneTerminals.mockReset();
    mockSnapshotLaneTerminals.mockReturnValue(new Map());
    mockNoteQuitCapture.mockClear();
  });

  it("hands the id it captured to the lane it snapshotted before the kill", async () => {
    const lane = { slotKey: "proj-1:0", agentSessionId: "", revision: 3 };
    mockSnapshotLaneTerminals.mockReturnValue(new Map([["term-help", lane]]));
    const ptyClient = {
      getTerminalAsync: vi.fn().mockResolvedValue(null),
      gracefulKill: vi.fn(async () => {
        // The lane can move on during the kill; the snapshot is what routes it.
        mockSnapshotLaneTerminals.mockReturnValue(new Map());
        return "codex-thread-1";
      }),
    };

    await expect(gracefulKillHandler(ptyClient)({}, "term-help")).resolves.toBe("codex-thread-1");

    expect(mockNoteQuitCapture).toHaveBeenCalledExactlyOnceWith(lane, "codex-thread-1");
  });

  it("records nothing for a terminal that serves no lane, or a kill that captured nothing", async () => {
    const lane = { slotKey: "proj-1:0", agentSessionId: "", revision: 3 };
    mockSnapshotLaneTerminals.mockReturnValue(new Map([["term-help", lane]]));
    const ptyClient = {
      getTerminalAsync: vi.fn().mockResolvedValue(null),
      gracefulKill: vi.fn().mockResolvedValueOnce("other-id").mockResolvedValueOnce(null),
    };
    const kill = gracefulKillHandler(ptyClient);

    await kill({}, "term-plain");
    await kill({}, "term-help");

    expect(mockNoteQuitCapture).not.toHaveBeenCalled();
  });
});

describe("terminal spawn handler - OpenCode major gate (#18472)", () => {
  const BREW = "/opt/homebrew/bin/opencode";
  let ptyClient: {
    spawn: ReturnType<typeof vi.fn>;
    hasTerminal: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
  let tmpDir: string;
  // What the executable says now; discovery's cached reading stays at 1.19.4.
  const onDisk: Record<string, string> = {};
  const versions = {
    getInstalledVersionForLaunch: vi.fn(async () => "1.19.4"),
    readLaunchExecutableVersion: vi.fn(
      async (_agentId: string, executable: string) => onDisk[executable] ?? null
    ),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("os");
    tmpDir = os.tmpdir();
    ptyClient = {
      spawn: vi.fn(),
      hasTerminal: vi.fn(() => false),
      write: vi.fn(),
    };
    mockGetCurrentProject.mockReturnValue({
      id: "p1",
      path: tmpDir,
      name: "p",
    });
    mockGetProjectById.mockReturnValue(null);
    mockGetProjectSettings.mockResolvedValue({});
    mockValidateToken.mockReturnValue(false);
    mockRevokePaneConfig.mockResolvedValue(undefined);
    onDisk[BREW] = "1.19.4";
    setAgentVersionService(versions as unknown as Parameters<typeof setAgentVersionService>[0]);
  });

  afterEach(() => {
    setAgentVersionService(null);
  });

  async function spawnOpenCode(command: string) {
    registerTerminalLifecycleHandlers({
      ptyClient,
    } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();
    return handler(
      {} as Electron.IpcMainInvokeEvent,
      {
        cols: 80,
        rows: 24,
        cwd: tmpDir,
        command,
        launchAgentId: "opencode",
      } as unknown as Parameters<typeof handler>[1]
    );
  }

  it("refuses a relinked 2.x before anything is spawned, written or minted", async () => {
    await spawnOpenCode(`${BREW} --mini -m anthropic/claude-sonnet-4`);
    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();

    onDisk[BREW] = "2.5.1";
    await expect(
      spawnOpenCode(`${BREW} --mini -m anthropic/claude-sonnet-4`)
    ).rejects.toMatchObject({
      code: "AGENT_VERSION_UNSUPPORTED",
      userMessage: expect.stringContaining("2.5.1"),
    });

    expect(versions.readLaunchExecutableVersion).toHaveBeenCalledWith(
      "opencode",
      BREW,
      expect.objectContaining({ cwd: tmpDir })
    );
    expect(ptyClient.spawn).not.toHaveBeenCalled();
    expect(ptyClient.write).not.toHaveBeenCalled();
    expect(mockPreparePaneConfig).not.toHaveBeenCalled();
  });

  it("starts a headless one-shot on 2.x as before, without asking", async () => {
    onDisk[BREW] = "2.5.1";

    await spawnOpenCode(`${BREW} run 'Fix it'`);

    expect(ptyClient.spawn).toHaveBeenCalledTimes(1);
    expect(versions.readLaunchExecutableVersion).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")(
    "asks from the PATH the pane's shell reads when its launch env sets one",
    async () => {
      registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
      const handler = getSpawnHandler();
      await handler(
        {} as Electron.IpcMainInvokeEvent,
        {
          cols: 80,
          rows: 24,
          cwd: tmpDir,
          command: `${BREW} --mini`,
          launchAgentId: "opencode",
          // POSIX reads `PATH` alone; `Path` is just another variable there.
          env: { Path: "/v2/bin", PATH: "/pane/bin:/usr/bin" },
        } as unknown as Parameters<typeof handler>[1]
      );

      expect(versions.readLaunchExecutableVersion).toHaveBeenCalledWith("opencode", BREW, {
        cwd: tmpDir,
        lookupEnv: { PATH: "/pane/bin:/usr/bin" },
      });
    }
  );

  it("settles a scheduled run as refused with the reason, at once", async () => {
    onDisk[BREW] = "2.5.1";
    mockGetProjectById.mockReturnValue({ id: "project-1", path: tmpDir, name: "p" });
    const admit = vi.fn();
    const reserved = reserveScheduledLaunch({
      runId: "run-1",
      scheduleId: "schedule-1",
      projectId: "project-1",
      terminalId: "terminal-run-1",
      agentId: "opencode",
      admit,
    });
    registerTerminalLifecycleHandlers({ ptyClient } as unknown as HandlerDependencies);
    const handler = getSpawnHandler();

    try {
      await expect(
        handler(
          {} as Electron.IpcMainInvokeEvent,
          {
            id: "terminal-run-1",
            projectId: "project-1",
            cols: 80,
            rows: 24,
            cwd: tmpDir,
            command: `${BREW} --mini --prompt 'Check the build'`,
            launchAgentId: "opencode",
            scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
          } as unknown as Parameters<typeof handler>[1]
        )
      ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });

      const state = reserved.state();
      expect(state.kind).toBe("refused");
      expect(state.kind === "refused" ? state.message : "").toContain("OpenCode 2.5.1");
      expect(admit).not.toHaveBeenCalled();
      expect(ptyClient.spawn).not.toHaveBeenCalled();
    } finally {
      _resetScheduledRunAdmissionForTest();
    }
  });
});
