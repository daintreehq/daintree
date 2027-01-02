// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assistantSlotKey } from "@shared/config/assistantSlots";

const {
  mockMcpOnTierNotPermitted,
  mockMcpOnToolCallStarted,
  mockMcpOnToolCallSettled,
  mockMcpOnDisplayImage,
  mockMcpOnSessionRevoked,
  mockMcpOnGrantLifecycle,
  mockMcpOnTurnOutcomeAlert,
  mockMcpSetSessionTier,
  mockMcpIssueGrant,
  mockMcpResetDenialCounts,
  mockMcpRevokeGrant,
  mockSystemSleepOnSuspend,
  mockSystemSleepOnWake,
  systemSleepListeners,
  tierListeners,
  toolStartedListeners,
  toolSettledListeners,
  displayImageListeners,
  sessionRevokedListeners,
  grantLifecycleListeners,
  outcomeAlertListeners,
  helpPanelState,
  panelStoreState,
  panelStoreListeners,
  projectStoreState,
} = vi.hoisted(() => ({
  mockMcpOnTierNotPermitted: vi.fn(),
  mockMcpOnToolCallStarted: vi.fn(),
  mockMcpOnToolCallSettled: vi.fn(),
  mockMcpOnDisplayImage: vi.fn(),
  mockMcpOnSessionRevoked: vi.fn(),
  mockMcpOnGrantLifecycle: vi.fn(),
  mockMcpOnTurnOutcomeAlert: vi.fn(),
  mockMcpSetSessionTier: vi.fn().mockResolvedValue(undefined),
  mockMcpIssueGrant: vi.fn().mockResolvedValue({
    sessionId: "",
    toolId: "",
    ttlMs: 900_000,
    expiresAt: Date.now() + 900_000,
  }),
  mockMcpResetDenialCounts: vi.fn().mockResolvedValue(undefined),
  mockMcpRevokeGrant: vi.fn().mockResolvedValue({ sessionId: "", toolId: "", revoked: true }),
  mockSystemSleepOnSuspend: vi.fn(),
  mockSystemSleepOnWake: vi.fn(),
  systemSleepListeners: {
    suspend: [] as Array<() => void>,
    wake: [] as Array<() => void>,
  },
  tierListeners: [] as Array<(payload: unknown) => void>,
  toolStartedListeners: [] as Array<(payload: unknown) => void>,
  toolSettledListeners: [] as Array<(payload: unknown) => void>,
  displayImageListeners: [] as Array<(payload: unknown) => void>,
  sessionRevokedListeners: [] as Array<(payload: unknown) => void>,
  grantLifecycleListeners: [] as Array<(payload: unknown) => void>,
  outcomeAlertListeners: [] as Array<(payload: unknown) => void>,
  helpPanelState: {
    clearDroppedPreferredAgent: vi.fn(),
    dismissIntro: vi.fn(),
    setAutoLaunchEnabled: vi.fn(),
    setWidth: vi.fn(),
    requestFocus: vi.fn(),
    setActiveFigureNumber: vi.fn(),
    addFigure: vi.fn(),
    markConversationStarted: vi.fn(),
    setActiveSlot: vi.fn(),
    closeSlot: vi.fn(),
    openSlot: vi.fn(),
    // #12108: the panel reads its lane pointer; the mocked selectors
    // above project this same flat object as that lane.
    activeSlot: 0,
    sessions: {} as Record<number, unknown>,
    // What `selectOpenSlots` reports. The flat fixture above is slot 0; a test
    // that wants a sibling lane behind the tab strip adds it here.
    openSlots: [0] as number[],
    isOpen: false,
    terminalId: null as string | null,
    agentId: null as string | null,
    preferredAgentId: null as string | null,
    sessionId: null as string | null,
    hibernateSessions: {} as Record<string, unknown>,
    setOpen: vi.fn(),
    setTerminal: vi.fn(),
    clearTerminal: vi.fn(),
    clearFigures: vi.fn(),
    setHibernateSession: vi.fn(),
    clearHibernateSession: vi.fn(),
  },
  panelStoreListeners: new Set<(s: unknown) => void>(),
  panelStoreState: {
    panelIds: [] as string[],
    panelsById: {} as Record<string, unknown>,
    removePanel: vi.fn(),
    addPanel: vi.fn().mockResolvedValue(""),
  },
  projectStoreState: {
    currentProject: null as { id: string; path: string } | null,
  },
}));

// The launch executable comes from this view's CLI detection, which these tests
// don't load: the registry command stands.
const planner = vi.hoisted(() => ({ planRecordedResume: vi.fn(), viewHoldsPreset: vi.fn() }));
vi.mock("../recordedResumePlan", () => planner);
vi.mock("@/utils/agentLaunchCommand", () => ({
  resolveCurrentAgentLaunchBaseCommand: vi.fn(async () => undefined),
  getCurrentLaunchCliDetail: vi.fn(async () => undefined),
  resolveAgentLaunchBaseCommand: vi.fn((registryCommand: string) => registryCommand),
}));

vi.mock("@/config/agents", () => ({
  getAgentConfig: (id: string) =>
    ({
      claude: { name: "Claude", assistantMinVersion: "1.0.0" },
    })[id],
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn(), getContext: vi.fn() },
}));

vi.mock("@/store/helpPanelStore", () => {
  const store = (selector?: (s: typeof helpPanelState) => unknown) =>
    selector ? selector(helpPanelState) : helpPanelState;
  store.getState = () => helpPanelState;
  return {
    useHelpPanelStore: store,
    // #12108 selectors. The fixtures below stay FLAT (terminalId/agentId/…)
    // and these project that same object as the lane, so every existing
    // assertion keeps driving the controller unchanged.
    selectSlot: (s: typeof helpPanelState) => s,
    selectActiveSlot: (s: typeof helpPanelState) => s,
    selectOpenSlots: () => helpPanelState.openSlots,
    selectSlotTerminalIds: (s: typeof helpPanelState) => (s.terminalId ? [s.terminalId] : []),
    selectSlotForTerminal: (s: typeof helpPanelState, id: string) =>
      s.terminalId === id && id ? 0 : null,
  };
});

vi.mock("@/store", () => {
  const panelStore = (selector?: (s: typeof panelStoreState) => unknown) =>
    selector ? selector(panelStoreState) : panelStoreState;
  panelStore.getState = () => panelStoreState;
  panelStore.subscribe = (listener: (s: unknown) => void) => {
    panelStoreListeners.add(listener);
    return () => panelStoreListeners.delete(listener);
  };

  const projectStore = (selector?: (s: typeof projectStoreState) => unknown) =>
    selector ? selector(projectStoreState) : projectStoreState;
  projectStore.getState = () => projectStoreState;

  return { usePanelStore: panelStore, useProjectStore: projectStore };
});

vi.mock("@/clients/projectClient", () => ({
  projectClient: {
    getSettings: vi.fn().mockResolvedValue({}),
    saveSettings: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
vi.mock("@/utils/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock("@/utils/safeFireAndForget", () => ({
  safeFireAndForget: vi.fn((p: Promise<unknown>) => p),
}));

import { HelpSessionController } from "../HelpSessionController";
import { actionService } from "@/services/ActionService";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import {
  _resetTerminalInputGateForTesting,
  setLeaseInputBlock,
} from "@/services/terminal/inputGate";
import type { HelpSessionInputs } from "../HelpSessionController";

type SpawnResultListener = (id: string, result: { success: boolean; id: string }) => void;
const spawnResultListeners = new Set<SpawnResultListener>();
const answerSpawn = (id: string, success: boolean): void => {
  for (const listener of [...spawnResultListeners]) listener(id, { success, id });
};

/**
 * Prime the controller's synced inputs with an active workspace. The controller
 * reads the workspace it acts on from these inputs — never the live project
 * store — because a scratch workspace leaves `currentProject` null by design
 * (#11068). Tests that expect workspace-scoped side effects (clearing the
 * hibernate slot, etc.) must therefore push inputs, not just seed the store.
 */
function syncWorkspaceInputs(
  ctrl: HelpSessionController,
  workspace: { id: string; path: string },
  overrides: Partial<HelpSessionInputs> = {}
): void {
  ctrl.syncInputs({
    isOpen: true,
    isReadyToLaunch: true,
    currentProject: workspace,
    terminalId: "term-1",
    preferredAgentId: null,
    supportedInstalledAgentIds: ["claude"],
    autoLaunchEnabled: false,
    visibilityEpoch: 0,
    ...overrides,
  });
}

function resetState() {
  helpPanelState.openSlots = [0];
  helpPanelState.isOpen = false;
  helpPanelState.terminalId = null;
  helpPanelState.agentId = null;
  helpPanelState.preferredAgentId = null;
  helpPanelState.sessionId = null;
  helpPanelState.hibernateSessions = {};
  helpPanelState.setOpen = vi.fn();
  helpPanelState.setTerminal = vi.fn();
  helpPanelState.clearTerminal = vi.fn();
  helpPanelState.clearFigures = vi.fn();
  helpPanelState.setHibernateSession = vi.fn();
  helpPanelState.clearHibernateSession = vi.fn();
  panelStoreState.panelIds = [];
  panelStoreState.panelsById = {};
  panelStoreState.removePanel = vi.fn();
  panelStoreState.addPanel = vi.fn().mockResolvedValue("");
  panelStoreListeners.clear();
  spawnResultListeners.clear();
  projectStoreState.currentProject = null;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetState();
  systemSleepListeners.suspend.length = 0;
  systemSleepListeners.wake.length = 0;
  tierListeners.length = 0;
  toolStartedListeners.length = 0;
  toolSettledListeners.length = 0;
  displayImageListeners.length = 0;
  sessionRevokedListeners.length = 0;
  grantLifecycleListeners.length = 0;
  outcomeAlertListeners.length = 0;

  mockMcpOnTierNotPermitted.mockReset();
  mockMcpOnTierNotPermitted.mockImplementation((cb: (payload: unknown) => void) => {
    tierListeners.push(cb);
    return () => {
      const idx = tierListeners.indexOf(cb);
      if (idx >= 0) tierListeners.splice(idx, 1);
    };
  });
  mockMcpOnToolCallStarted.mockReset();
  mockMcpOnToolCallStarted.mockImplementation((cb: (payload: unknown) => void) => {
    toolStartedListeners.push(cb);
    return () => {
      const idx = toolStartedListeners.indexOf(cb);
      if (idx >= 0) toolStartedListeners.splice(idx, 1);
    };
  });
  mockMcpOnToolCallSettled.mockReset();
  mockMcpOnToolCallSettled.mockImplementation((cb: (payload: unknown) => void) => {
    toolSettledListeners.push(cb);
    return () => {
      const idx = toolSettledListeners.indexOf(cb);
      if (idx >= 0) toolSettledListeners.splice(idx, 1);
    };
  });
  mockMcpOnDisplayImage.mockReset();
  mockMcpOnDisplayImage.mockImplementation((cb: (payload: unknown) => void) => {
    displayImageListeners.push(cb);
    return () => {
      const idx = displayImageListeners.indexOf(cb);
      if (idx >= 0) displayImageListeners.splice(idx, 1);
    };
  });
  mockMcpOnSessionRevoked.mockReset();
  mockMcpOnSessionRevoked.mockImplementation((cb: (payload: unknown) => void) => {
    sessionRevokedListeners.push(cb);
    return () => {
      const idx = sessionRevokedListeners.indexOf(cb);
      if (idx >= 0) sessionRevokedListeners.splice(idx, 1);
    };
  });
  mockMcpResetDenialCounts.mockReset();
  mockMcpResetDenialCounts.mockResolvedValue(undefined);
  mockMcpOnGrantLifecycle.mockReset();
  mockMcpOnGrantLifecycle.mockImplementation((cb: (payload: unknown) => void) => {
    grantLifecycleListeners.push(cb);
    return () => {
      const idx = grantLifecycleListeners.indexOf(cb);
      if (idx >= 0) grantLifecycleListeners.splice(idx, 1);
    };
  });
  mockMcpOnTurnOutcomeAlert.mockReset();
  mockMcpOnTurnOutcomeAlert.mockImplementation((cb: (payload: unknown) => void) => {
    outcomeAlertListeners.push(cb);
    return () => {
      const idx = outcomeAlertListeners.indexOf(cb);
      if (idx >= 0) outcomeAlertListeners.splice(idx, 1);
    };
  });
  mockMcpSetSessionTier.mockReset();
  mockMcpSetSessionTier.mockResolvedValue(undefined);
  mockMcpIssueGrant.mockReset();
  mockMcpIssueGrant.mockResolvedValue({
    sessionId: "",
    toolId: "",
    ttlMs: 900_000,
    expiresAt: Date.now() + 900_000,
  });
  mockMcpRevokeGrant.mockReset();
  mockMcpRevokeGrant.mockResolvedValue({ sessionId: "", toolId: "", revoked: true });
  mockSystemSleepOnSuspend.mockReset();
  mockSystemSleepOnSuspend.mockImplementation((cb: () => void) => {
    systemSleepListeners.suspend.push(cb);
    return () => {
      const idx = systemSleepListeners.suspend.indexOf(cb);
      if (idx >= 0) systemSleepListeners.suspend.splice(idx, 1);
    };
  });
  mockSystemSleepOnWake.mockReset();
  mockSystemSleepOnWake.mockImplementation((cb: () => void) => {
    systemSleepListeners.wake.push(cb);
    return () => {
      const idx = systemSleepListeners.wake.indexOf(cb);
      if (idx >= 0) systemSleepListeners.wake.splice(idx, 1);
    };
  });

  Object.defineProperty(globalThis, "window", {
    value: {
      electron: {
        help: {
          getFolderPath: vi.fn().mockResolvedValue("/help"),
          markTerminal: vi.fn().mockResolvedValue(undefined),
          provisionSession: vi.fn().mockResolvedValue(null),
          revokeSession: vi.fn().mockResolvedValue(undefined),
          takePendingHibernation: vi.fn().mockResolvedValue(null),
          restorePendingHibernation: vi.fn().mockResolvedValue(false),
          discardConversation: vi.fn().mockResolvedValue(undefined),
        },
        helpAssistant: {
          getSettings: vi.fn().mockResolvedValue({ idleHibernateMinutes: 30 }),
        },
        system: {
          getAgentVersion: vi
            .fn()
            .mockResolvedValue({ installedVersion: null, latestVersion: null }),
        },
        systemSleep: {
          getMetrics: vi.fn().mockResolvedValue({ isCurrentlySleeping: false }),
          onSuspend: mockSystemSleepOnSuspend,
          onWake: mockSystemSleepOnWake,
        },
        mcpServer: {
          onTierNotPermitted: mockMcpOnTierNotPermitted,
          onToolCallStarted: mockMcpOnToolCallStarted,
          onToolCallSettled: mockMcpOnToolCallSettled,
          onDisplayImage: mockMcpOnDisplayImage,
          onSessionRevoked: mockMcpOnSessionRevoked,
          onGrantLifecycle: mockMcpOnGrantLifecycle,
          onTurnOutcomeAlert: mockMcpOnTurnOutcomeAlert,
          setSessionTier: mockMcpSetSessionTier,
          issueGrant: mockMcpIssueGrant,
          resetDenialCounts: mockMcpResetDenialCounts,
          revokeGrant: mockMcpRevokeGrant,
        },
        terminal: {
          gracefulKill: vi.fn().mockResolvedValue(null),
          getInfo: vi.fn().mockRejectedValue(new Error("Terminal not found")),
          onSpawnResult: vi.fn((listener: SpawnResultListener) => {
            spawnResultListeners.add(listener);
            return () => spawnResultListeners.delete(listener);
          }),
        },
      },
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  // Defensive: any test that didn't stop its controller would leak listeners.
});

describe("HelpSessionController — lifecycle", () => {
  it("start() is idempotent across StrictMode double-mount (no duplicate listeners)", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl.start();
    ctrl.start();
    expect(mockMcpOnTierNotPermitted).toHaveBeenCalledTimes(1);
    expect(mockSystemSleepOnSuspend).toHaveBeenCalledTimes(1);
    ctrl.stop();
  });

  it("stop() unsubscribes every disposer registered by start()", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    expect(tierListeners).toHaveLength(1);
    expect(toolStartedListeners).toHaveLength(1);
    expect(toolSettledListeners).toHaveLength(1);
    expect(displayImageListeners).toHaveLength(1);
    expect(sessionRevokedListeners).toHaveLength(1);
    expect(grantLifecycleListeners).toHaveLength(1);
    expect(systemSleepListeners.suspend).toHaveLength(1);
    expect(systemSleepListeners.wake).toHaveLength(1);
    ctrl.stop();
    expect(tierListeners).toHaveLength(0);
    expect(toolStartedListeners).toHaveLength(0);
    expect(toolSettledListeners).toHaveLength(0);
    expect(displayImageListeners).toHaveLength(0);
    expect(sessionRevokedListeners).toHaveLength(0);
    expect(grantLifecycleListeners).toHaveLength(0);
    expect(systemSleepListeners.suspend).toHaveLength(0);
    expect(systemSleepListeners.wake).toHaveLength(0);
  });
});

describe("HelpSessionController — subscribe / getSnapshot", () => {
  it("returns the same snapshot reference when no state changes (Object.is stable)", () => {
    const ctrl = new HelpSessionController();
    const a = ctrl.getSnapshot();
    const b = ctrl.getSnapshot();
    expect(a).toBe(b);
  });

  it("notifies listeners when state changes via patch", () => {
    // #12108: pushes are matched against the lane's own session id.
    helpPanelState.sessionId = "s1";
    const ctrl = new HelpSessionController();
    ctrl.start();
    const listener = vi.fn();
    const unsubscribe = ctrl.subscribe(listener);

    // Simulate a tier-mismatch event firing
    const fire = tierListeners[0]!;
    fire({ sessionId: "s1", toolId: "t1", tier: "core", targetTier: "full" });
    expect(listener).toHaveBeenCalled();
    expect(ctrl.getSnapshot().tierMismatch).toEqual({
      sessionId: "s1",
      toolId: "t1",
      tier: "core",
      targetTier: "full",
      projectId: null,
    });

    listener.mockClear();
    ctrl.dismissTierMismatch();
    expect(listener).toHaveBeenCalled();
    expect(ctrl.getSnapshot().tierMismatch).toBeNull();

    unsubscribe();
    ctrl.stop();
  });

  it("subscribe returns a stable unsubscribe function that removes only that listener", () => {
    const ctrl = new HelpSessionController();
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = ctrl.subscribe(a);
    ctrl.subscribe(b);
    unsubA();
    ctrl.dismissTierMismatch(); // currently null → no notify
    ctrl["_patch"]({ showResumeBanner: true });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
  });
});

describe("HelpSessionController — turn-outcome alert pip", () => {
  function fireOutcome(payload: { helpSessionId: string; outcome: string; turnId?: string }) {
    outcomeAlertListeners[0]!(payload);
  }
  function fireToolStart(payload: { turnId?: string }) {
    toolStartedListeners[0]!({
      // Follow whichever session the lane is bound to — since #12108 a push
      // for another session is correctly ignored.
      sessionId: helpPanelState.sessionId ?? "s1",
      toolId: "agent.getState",
      argsSummary: "{}",
      startedAt: Date.now(),
      danger: false,
      ...payload,
    });
  }

  it("auto-clears the pip when a tool call from a different turn starts", () => {
    helpPanelState.sessionId = "help-1";
    const ctrl = new HelpSessionController();
    ctrl.start();
    fireOutcome({ helpSessionId: "help-1", outcome: "reasoning-loop", turnId: "turn-1" });
    expect(ctrl.getSnapshot().outcomeAlert).toBe("reasoning-loop");

    // Same-turn residual call must NOT clear the pip.
    fireToolStart({ turnId: "turn-1" });
    expect(ctrl.getSnapshot().outcomeAlert).toBe("reasoning-loop");

    // A fresh turn means the agent resumed — clear.
    fireToolStart({ turnId: "turn-2" });
    expect(ctrl.getSnapshot().outcomeAlert).toBeNull();
    ctrl.stop();
  });

  it("auto-clears an agent-stuck pip (no turn id) on the next turn-stamped call", () => {
    helpPanelState.sessionId = "help-1";
    const ctrl = new HelpSessionController();
    ctrl.start();
    fireOutcome({ helpSessionId: "help-1", outcome: "agent-stuck" });
    expect(ctrl.getSnapshot().outcomeAlert).toBe("agent-stuck");

    fireToolStart({ turnId: "turn-9" });
    expect(ctrl.getSnapshot().outcomeAlert).toBeNull();
    ctrl.stop();
  });

  it("does not clear the pip for a call with no turn id", () => {
    helpPanelState.sessionId = "help-1";
    const ctrl = new HelpSessionController();
    ctrl.start();
    fireOutcome({ helpSessionId: "help-1", outcome: "reasoning-loop", turnId: "turn-1" });
    fireToolStart({});
    expect(ctrl.getSnapshot().outcomeAlert).toBe("reasoning-loop");
    ctrl.stop();
  });
});

describe("HelpSessionController — syncInputs", () => {
  it("clears the version block when preferredAgentId changes", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_patch"]({
      assistantVersionTooOld: {
        agentId: "claude",
        agentName: "Claude",
        installedVersion: "0.9.0",
        requiredVersion: "1.0.0",
      },
    });
    expect(ctrl.getSnapshot().assistantVersionTooOld).not.toBeNull();

    ctrl.syncInputs({
      isOpen: false,
      isReadyToLaunch: false,
      currentProject: null,
      terminalId: null,
      preferredAgentId: "claude",
      supportedInstalledAgentIds: [],
      autoLaunchEnabled: true,
      visibilityEpoch: 0,
    });
    expect(ctrl.getSnapshot().assistantVersionTooOld).not.toBeNull();

    ctrl.syncInputs({
      isOpen: false,
      isReadyToLaunch: false,
      currentProject: null,
      terminalId: null,
      preferredAgentId: "codex",
      supportedInstalledAgentIds: [],
      autoLaunchEnabled: true,
      visibilityEpoch: 0,
    });
    expect(ctrl.getSnapshot().assistantVersionTooOld).toBeNull();
    ctrl.stop();
  });
});

describe("HelpSessionController — endSession (Stop assistant, #10989)", () => {
  function bindLiveSession(
    ctrl: HelpSessionController,
    workspace = { id: "proj-1", path: "/repo" }
  ) {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-bound";
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", cwd: "/help" },
    };
    // Deliberately leaves `projectStoreState.currentProject` null: the workspace
    // reaches the controller through synced inputs only (#11068).
    syncWorkspaceInputs(ctrl, workspace);
  }

  it("discards the lane's durable conversation pointer in main (#13205)", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.endSession();

    expect(window.electron.help.discardConversation).toHaveBeenCalledWith("proj-1", 0);
  });

  it("tears the bound session down without relaunching, then closes the panel", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.endSession();

    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.clearFigures).toHaveBeenCalled();
    // Stop is destructive, not pause: the persisted hibernate slot is dropped so
    // the discarded conversation can't resume on next open.
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    // No fresh terminal is reserved — unlike newSession(), stop does not relaunch.
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    // #11833: Stop slides the sidebar out rather than lingering on the empty
    // state — the same close the self-exit paths already perform.
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
    expect(ctrl.getSnapshot().phase).toBe("idle");
  });

  // #11068: in a scratch workspace `currentProject` is null by design. Stop must
  // still drop the hibernate slot — keyed on the scratch id — or the discarded
  // conversation resurrects on the next open.
  it("drops the hibernate slot under the scratch id when a scratch is the active workspace", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl, { id: "scratch-1", path: "/scratches/scratch-1" });
    expect(projectStoreState.currentProject).toBeNull();

    ctrl.endSession();

    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("scratch-1", 0);
  });

  it("revokes the bearer before killing the PTY (revoke-before-kill, #7522)", () => {
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);

    ctrl.endSession();

    // removePanel fires the PTY kill IPC; the revoke must be dispatched first so
    // an in-flight MCP call 401s before teardown reaches the host. `?? -1` keeps
    // both operands `number`: a missing (never-called) order fails the guards below.
    const revokeOrder =
      (window.electron.help.revokeSession as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0] ?? -1;
    const removeOrder =
      (panelStoreState.removePanel as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0] ?? -1;
    expect(revokeOrder).toBeGreaterThanOrEqual(0);
    expect(removeOrder).toBeGreaterThan(revokeOrder);
  });

  it("revokes a reserved-but-uncommitted bearer even when no terminal is bound", () => {
    const ctrl = new HelpSessionController();
    ctrl["_pendingSessionId"] = "sess-pending";

    ctrl.endSession();

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-pending");
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(ctrl["_pendingSessionId"]).toBeNull();
  });

  it("aborts an in-flight launch by bumping the gen and clearing the guard", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "provisioning" });
    ctrl["_isLaunching"] = true;
    const genBefore = ctrl["_launchGen"] as number;

    ctrl.endSession();

    expect(ctrl["_launchGen"]).toBe(genBefore + 1);
    expect(ctrl["_isLaunching"]).toBe(false);
    expect(ctrl.getSnapshot().phase).toBe("idle");
  });

  it("is a no-op teardown when no terminal is bound", () => {
    const ctrl = new HelpSessionController();

    ctrl.endSession();

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("idle");
  });

  it("suppresses an immediate consented auto-relaunch in the same open cycle", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    bindLiveSession(ctrl);

    ctrl.endSession();
    expect(ctrl["_hasAutoLaunched"]).toBe(true);

    // clearTerminal ran — the store now reports no bound terminal.
    helpPanelState.terminalId = null;
    // A synthetic still-open sync with the terminal already cleared. The real
    // Stop path can't commit this pair — `isOpen` and `terminalId` clear in the
    // same batch — but splitting them isolates the auto-launch budget from the
    // `isOpen` gate, so a regression in the budget guard alone stays visible.
    ctrl.syncInputs({
      isOpen: true,
      isReadyToLaunch: true,
      currentProject: { id: "proj-1", path: "/repo" },
      terminalId: null,
      preferredAgentId: null,
      supportedInstalledAgentIds: ["claude"],
      autoLaunchEnabled: true,
      visibilityEpoch: 0,
    });

    expect(ctrl.getSnapshot().phase).toBe("idle");
    ctrl.stop();
  });

  it("re-arms auto-launch after the panel closes and reopens", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    bindLiveSession(ctrl);
    ctrl.endSession();
    expect(ctrl["_hasAutoLaunched"]).toBe(true);
    helpPanelState.terminalId = null;

    // Closing the panel resets the per-open-cycle auto-launch budget.
    ctrl.syncInputs({
      isOpen: false,
      isReadyToLaunch: true,
      currentProject: { id: "proj-1", path: "/repo" },
      terminalId: null,
      preferredAgentId: null,
      supportedInstalledAgentIds: ["claude"],
      autoLaunchEnabled: true,
      visibilityEpoch: 0,
    });

    expect(ctrl["_hasAutoLaunched"]).toBe(false);
    ctrl.stop();
  });
});

describe("HelpSessionController — newSession on a paused lane (#14981)", () => {
  // A paused lane has no terminal: main holds its captured conversation, and the
  // panel names the agent that conversation belongs to.
  function syncPausedLane(ctrl: HelpSessionController) {
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });
  }

  async function flushLaunch() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it("discards the paused conversation and reserves a fresh terminal for the captured agent", async () => {
    const ctrl = new HelpSessionController();
    syncPausedLane(ctrl);

    ctrl.newSession("claude");

    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    // Starting the lane over keeps it running across restarts if it was (#18177).
    expect(window.electron.help.discardConversation).toHaveBeenCalledExactlyOnceWith("proj-1", 0, {
      keepRunningChoice: true,
    });
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      expect.stringMatching(/^terminal-/),
      "claude",
      null
    );
    await flushLaunch();
    // A fresh start, not a resume: the captured entry is never claimed.
    expect(window.electron.help.takePendingHibernation).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("does nothing on a lane with no terminal and no captured agent", () => {
    const ctrl = new HelpSessionController();
    syncPausedLane(ctrl);

    ctrl.newSession();

    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("restarts a running lane on its own agent, whatever agent is named", () => {
    const ctrl = new HelpSessionController();
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = { "term-1": { id: "term-1", kind: "terminal", cwd: "/help" } };
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" });

    ctrl.newSession("codex");

    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      expect.stringMatching(/^terminal-/),
      "claude",
      null
    );
    ctrl.stop();
  });

  it("checks the agent's version, and drops its reservation when the gate blocks", async () => {
    vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
      installedVersion: "0.5.0",
      latestVersion: null,
    } as never);
    const ctrl = new HelpSessionController();
    syncPausedLane(ctrl);

    ctrl.newSession("claude");
    const reservedId = vi.mocked(helpPanelState.setTerminal).mock.calls[0]?.[1];
    helpPanelState.terminalId = reservedId ?? null;
    await flushLaunch();

    expect(window.electron.system.getAgentVersion).toHaveBeenCalledWith("claude", false);
    expect(ctrl.getSnapshot().assistantVersionTooOld).toMatchObject({ agentId: "claude" });
    expect(helpPanelState.clearTerminal).toHaveBeenCalledWith(0);
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("still checks the version over a reservation a cancelled launch left behind", async () => {
    // The probe never answers, so the user cancels while the reservation still
    // holds the lane; restarting again must not take that for a vetted terminal.
    vi.mocked(window.electron.system.getAgentVersion).mockReturnValue(
      new Promise(() => {}) as never
    );
    const ctrl = new HelpSessionController();
    syncPausedLane(ctrl);
    ctrl.newSession("claude");
    helpPanelState.terminalId = vi.mocked(helpPanelState.setTerminal).mock.calls[0]?.[1] ?? null;
    helpPanelState.agentId = "claude";
    await flushLaunch();
    ctrl.cancelLaunch();

    ctrl.newSession();
    await flushLaunch();

    expect(window.electron.system.getAgentVersion).toHaveBeenCalledTimes(2);
    ctrl.stop();
  });

  it("skips the version check when restarting a running lane", async () => {
    const ctrl = new HelpSessionController();
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = { "term-1": { id: "term-1", kind: "terminal", cwd: "/help" } };
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" });

    ctrl.newSession();
    await flushLaunch();

    expect(window.electron.system.getAgentVersion).not.toHaveBeenCalled();
    ctrl.stop();
  });
});

describe("HelpSessionController — a fresh start over a kept conversation (#16495)", () => {
  function freshLaunch() {
    return {
      agentId: "claude",
      replaceExisting: true,
      requestedId: `terminal-${crypto.randomUUID()}`,
      checkVersion: true,
      vacantOnly: true,
      expectKept: { agentId: "claude", agentSessionId: "kept-conv" },
    };
  }
  const expectKept = { agentId: "claude", agentSessionId: "kept-conv" };

  it("refuses an occupied lane rather than taking it, and keeps main's pointer through Retry", async () => {
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch(freshLaunch());
    helpPanelState.terminalId = vi.mocked(helpPanelState.setTerminal).mock.calls[0]?.[1] ?? null;
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
    });
    expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 0, vacantOnly: true, expectKept })
    );
    // Its own mirror goes, so nothing resumes it here; main's pointer stays until
    // a new session spawns over it.
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    expect(window.electron.help.takePendingHibernation).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(helpPanelState.clearTerminal).toHaveBeenCalledWith(0);
    });

    helpPanelState.terminalId = null;
    ctrl.retryLaunch("claude");
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(2);
    });
    // Retry names the same kept conversation, so it can't replace a newer one either.
    expect(vi.mocked(window.electron.help.provisionSession).mock.calls[1]?.[0]).toMatchObject({
      vacantOnly: true,
      expectKept,
    });
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    expect(window.electron.help.takePendingHibernation).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("retries a vacant-only resume as vacant-only, so Retry can't displace another window's run", async () => {
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true });
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
    });

    helpPanelState.terminalId = null;
    ctrl.retryLaunch("claude");
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(window.electron.help.provisionSession).mock.calls[1]?.[0]).toMatchObject({
      vacantOnly: true,
    });
    ctrl.stop();
  });

  it("starts nothing for a named Resume whose conversation is gone, rather than a blank session", async () => {
    vi.mocked(window.electron.help.provisionSession).mockResolvedValue({
      sessionId: "sess-named",
      sessionPath: "/sessions/named",
      token: "tok-named",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    } as never);
    // Forgotten in another window: main has nothing left to hand this launch.
    vi.mocked(window.electron.help.takePendingHibernation).mockResolvedValue(null);
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(ctrl.getSnapshot().launchError).toMatchObject({
        agentId: "claude",
        kind: "spawn-failed",
      });
    });

    expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ vacantOnly: true, expectKept })
    );
    // Its provisioned session is released, and no agent was launched on it.
    const { actionService } = await import("@/services/ActionService");
    expect(actionService.dispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-named");
    expect(ctrl.getSnapshot().phase).not.toBe("live");
    ctrl.stop();
  });

  function namedPauseHarness(
    take: { agentSessionId: string } | null,
    spawnAnswer: "ready" | "failed" | "spawning" | "gone" | "host-refused" | "dispatched" = "ready"
  ) {
    vi.mocked(window.electron.help.provisionSession).mockResolvedValue({
      sessionId: "sess-named",
      sessionPath: "/sessions/named",
      token: "tok-named",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    } as never);
    vi.mocked(window.electron.help.takePendingHibernation).mockResolvedValue(
      take
        ? ({
            agentId: "claude",
            agentSessionId: take.agentSessionId,
            cwd: "/help",
            claimId: "claim-1",
          } as never)
        : null
    );
    const adopt = vi.fn().mockResolvedValue({ status: "absent" });
    Object.assign(window.electron.help, { adoptDetachedSession: adopt });
    helpPanelState.setHibernateSession = vi.fn(
      (
        projectId: string,
        slot: number,
        entry: { sessionId: string; cwd: string; agentId: string }
      ) => {
        helpPanelState.hibernateSessions[assistantSlotKey(projectId, slot)] = entry;
      }
    ) as never;
    panelStoreState.addPanel = vi.fn(async () => {
      if (spawnAnswer !== "gone") {
        panelStoreState.panelsById = {
          ...panelStoreState.panelsById,
          "term-resumed": {
            id: "term-resumed",
            spawnStatus:
              spawnAnswer === "host-refused" || spawnAnswer === "dispatched"
                ? "ready"
                : spawnAnswer,
          },
        };
      }
      // The PTY host's own answer, which can arrive before the spawn's IPC returns.
      if (spawnAnswer === "ready") answerSpawn("term-resumed", true);
      if (spawnAnswer === "host-refused") answerSpawn("term-resumed", false);
      return "term-resumed";
    });
    return { adopt };
  }

  it("resumes a named pause by exact id only, without adopting whatever runs in the lane", async () => {
    const { adopt } = namedPauseHarness({ agentSessionId: "kept-conv" });
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(panelStoreState.addPanel).toHaveBeenCalled();
    });

    // Main refuses a transcript it can't find instead of starting a blank one under its id.
    expect(panelStoreState.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ agentSessionId: "kept-conv", exactResume: true })
    );
    expect(adopt).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it.each([
    // Main found no transcript for it and refused, rather than start a blank one.
    ["refused", "failed"],
    ["lost its pane before main answered", "gone"],
    // Main dispatched it, but the PTY host couldn't start it.
    ["dispatched but refused by the PTY host", "host-refused"],
  ] as const)(
    "treats a named pause whose spawn was %s as not resumed, and gives its claim back",
    async (_case, answer) => {
      namedPauseHarness({ agentSessionId: "kept-conv" }, answer);
      const ctrl = new HelpSessionController();
      syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

      ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
      await vi.waitFor(() => {
        expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
      });

      expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
        0,
        "term-resumed",
        expect.anything(),
        expect.anything()
      );
      await vi.waitFor(() => {
        expect(window.electron.help.restorePendingHibernation).toHaveBeenCalledWith(
          "proj-1",
          "claim-1",
          0
        );
      });
      ctrl.stop();
    }
  );

  it("shows a named pause only once the PTY host has started it, not when main dispatched it", async () => {
    namedPauseHarness({ agentSessionId: "kept-conv" }, "dispatched");
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(panelStoreListeners.size).toBe(1);
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
      0,
      "term-resumed",
      expect.anything(),
      expect.anything()
    );

    // Another pane's answer settles nothing.
    answerSpawn("term-other", true);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(panelStoreListeners.size).toBe(1);

    answerSpawn("term-resumed", true);
    await vi.waitFor(() => {
      expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
        0,
        "term-resumed",
        expect.anything(),
        expect.anything()
      );
    });
    expect(spawnResultListeners.size).toBe(0);
    expect(window.electron.help.restorePendingHibernation).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("hands back a named pause's session and claim as soon as it's cancelled mid-spawn", async () => {
    namedPauseHarness({ agentSessionId: "kept-conv" }, "spawning");
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    // Waiting on main's answer to the spawn.
    await vi.waitFor(() => {
      expect(panelStoreListeners.size).toBe(1);
    });
    expect(window.electron.help.restorePendingHibernation).not.toHaveBeenCalled();

    ctrl.cancelLaunch();

    await vi.waitFor(() => {
      expect(window.electron.help.restorePendingHibernation).toHaveBeenCalledWith(
        "proj-1",
        "claim-1",
        0
      );
    });
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-named");
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-resumed");
    expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
      0,
      "term-resumed",
      expect.anything(),
      expect.anything()
    );
    expect(panelStoreListeners.size).toBe(0);
    ctrl.stop();
  });

  it("doesn't wait on the spawn of a named pause superseded before it got there", async () => {
    namedPauseHarness({ agentSessionId: "kept-conv" }, "spawning");
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });
    const queue = panelStoreState.addPanel;
    // Cancelled while its pane was being queued, before any wait could register.
    panelStoreState.addPanel = vi.fn(async (...args: unknown[]) => {
      const id = await queue(...args);
      ctrl.cancelLaunch();
      return id;
    });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });

    await vi.waitFor(() => {
      expect(window.electron.help.restorePendingHibernation).toHaveBeenCalledWith(
        "proj-1",
        "claim-1",
        0
      );
    });
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-resumed");
    expect(panelStoreListeners.size).toBe(0);
    ctrl.stop();
  });

  it("leaves a named pause mid-spawn alone when its project view is revealed", async () => {
    namedPauseHarness({ agentSessionId: "kept-conv" }, "spawning");
    const ctrl = new HelpSessionController();
    const autoStart = {
      terminalId: null,
      autoLaunchEnabled: true,
      supportedInstalledAgentIds: ["claude", "codex"],
    };
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, autoStart);

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(panelStoreListeners.size).toBe(1);
    });
    // The sidebar closed and reopened meanwhile: auto-start found the claimed
    // conversation and spent its budget, though the launch in flight declined it.
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { ...autoStart, isOpen: false });
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, autoStart);

    ctrl.handleViewRevealed();
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(panelStoreListeners.size).toBe(1);
    ctrl.cancelLaunch();
    ctrl.stop();
  });

  it("fails a named pause main never answers, with Retry, rather than go live on it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      namedPauseHarness({ agentSessionId: "kept-conv" }, "spawning");
      const ctrl = new HelpSessionController();
      syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

      ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
      await vi.waitFor(() => {
        expect(panelStoreListeners.size).toBe(1);
      });
      await vi.advanceTimersByTimeAsync(60_000);

      await vi.waitFor(() => {
        expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
      });
      // Main never took it, so there's nothing for the host to be asked about.
      expect(window.electron.terminal.getInfo).not.toHaveBeenCalled();
      expect(window.electron.help.restorePendingHibernation).toHaveBeenCalledWith(
        "proj-1",
        "claim-1",
        0
      );
      expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
        0,
        "term-resumed",
        expect.anything(),
        expect.anything()
      );
      ctrl.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["shows it once the host, asked at the deadline, runs it", { hasPty: true }, true],
    ["fails it once the host, asked at the deadline, doesn't know it", null, false],
    [
      "fails it once the host, asked at the deadline, says its process is gone",
      { hasPty: false },
      false,
    ],
    [
      "fails it once the host, asked at the deadline, says its agent exited inside the shell",
      { hasPty: true, agentState: "exited" },
      false,
    ],
  ] as const)(
    "with a named pause main took but whose host answer never arrived, %s",
    async (_case, info, live) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        namedPauseHarness({ agentSessionId: "kept-conv" }, "dispatched");
        const getInfo = vi.mocked(window.electron.terminal.getInfo);
        if (info) getInfo.mockResolvedValue(info as never);
        const ctrl = new HelpSessionController();
        syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

        ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
        await vi.waitFor(() => {
          expect(panelStoreListeners.size).toBe(1);
        });
        expect(getInfo).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);

        await vi.waitFor(() => {
          if (live) {
            expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
              0,
              "term-resumed",
              expect.anything(),
              expect.anything()
            );
          } else {
            expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
          }
        });
        expect(getInfo).toHaveBeenCalledWith("term-resumed");
        expect(vi.mocked(window.electron.help.restorePendingHibernation).mock.calls.length).toBe(
          live ? 0 : 1
        );
        ctrl.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("doesn't show a named pause the host started until main has answered its spawn too", async () => {
    namedPauseHarness({ agentSessionId: "kept-conv" }, "spawning");
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(panelStoreListeners.size).toBe(1);
    });
    answerSpawn("term-resumed", true);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
      0,
      "term-resumed",
      expect.anything(),
      expect.anything()
    );

    panelStoreState.panelsById = {
      ...panelStoreState.panelsById,
      "term-resumed": { id: "term-resumed", spawnStatus: "ready" },
    };
    for (const listener of [...panelStoreListeners]) listener(panelStoreState);
    await vi.waitFor(() => {
      expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
        0,
        "term-resumed",
        expect.anything(),
        expect.anything()
      );
    });
    expect(spawnResultListeners.size).toBe(0);
    ctrl.stop();
  });

  it("won't resume a conversation other than the named one, nor a local copy main no longer holds", async () => {
    for (const take of [{ agentSessionId: "newer-conv" }, null]) {
      vi.clearAllMocks();
      resetState();
      namedPauseHarness(take);
      // A copy this window kept from before another window took or dropped the pointer.
      helpPanelState.hibernateSessions[assistantSlotKey("proj-1", 0)] = {
        sessionId: "kept-conv",
        cwd: "/help",
        agentId: "claude",
      };
      const ctrl = new HelpSessionController();
      syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

      ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
      await vi.waitFor(() => {
        expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
      });

      expect(panelStoreState.addPanel).not.toHaveBeenCalled();
      ctrl.stop();
    }
  });

  describe("an ordinary resume with a preset to go back to (#18600)", () => {
    const plan = {
      presetSource: "custom",
      preset: { id: "sub", name: "Sub" },
      env: { ANTHROPIC_BASE_URL: "https://sub" },
    };
    const reopen = (ctrl: HelpSessionController) => {
      Object.assign(window.electron.help, {
        resolveLaunchPreset: vi.fn(async () => ({ status: "ok", presetId: "sub", recorded: true })),
      });
      syncWorkspaceInputs(
        ctrl,
        { id: "proj-1", path: "/repo" },
        { terminalId: null, isOpen: true }
      );
      ctrl["_launchGen"] = 7;
      return ctrl["_executeLaunch"](
        7,
        { agentId: "claude" },
        { id: "proj-1", path: "/repo" },
        undefined
      );
    };

    it("gives the claim back and starts nothing else when the host refuses it", async () => {
      namedPauseHarness({ agentSessionId: "kept-conv" }, "failed");
      planner.planRecordedResume.mockResolvedValueOnce(plan);
      const ctrl = new HelpSessionController();
      await reopen(ctrl);

      expect(panelStoreState.addPanel).toHaveBeenCalledWith(
        expect.objectContaining({
          agentPresetId: "sub",
          agentPresetSource: "custom",
          env: plan.env,
        })
      );
      expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
      expect(actionService.dispatch).not.toHaveBeenCalled();
      expect(window.electron.help.restorePendingHibernation).toHaveBeenCalledWith(
        "proj-1",
        "claim-1",
        0
      );
      ctrl.stop();
    });

    it("starts nothing else when there is no room for its panel", async () => {
      namedPauseHarness({ agentSessionId: "kept-conv" });
      panelStoreState.addPanel = vi.fn(async () => null) as never;
      planner.planRecordedResume.mockResolvedValueOnce(plan);
      const ctrl = new HelpSessionController();
      await reopen(ctrl);

      expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
      expect(actionService.dispatch).not.toHaveBeenCalled();
      ctrl.stop();
    });

    it("sends nothing to the host once superseded while its plan is made", async () => {
      namedPauseHarness({ agentSessionId: "kept-conv" });
      const ctrl = new HelpSessionController();
      planner.planRecordedResume.mockImplementationOnce(async () => {
        ctrl["_launchGen"] = 8;
        return plan;
      });
      await reopen(ctrl);

      expect(planner.planRecordedResume).toHaveBeenCalledOnce();
      expect(panelStoreState.addPanel).not.toHaveBeenCalled();
      ctrl.stop();
    });
  });

  it("doesn't auto-start over a named Resume while its Retry is on screen", async () => {
    namedPauseHarness(null);
    const ctrl = new HelpSessionController();
    // "Start when the panel opens" is on; with two agents and none preferred,
    // opening the panel started nothing.
    const autoStart = { terminalId: null, autoLaunchEnabled: true };
    syncWorkspaceInputs(
      ctrl,
      { id: "proj-1", path: "/repo" },
      { ...autoStart, supportedInstalledAgentIds: ["claude", "codex"] }
    );
    ctrl.launch({ agentId: "claude", replaceExisting: true, vacantOnly: true, expectKept });
    await vi.waitFor(() => {
      expect(ctrl.getSnapshot().launchError).toMatchObject({ kind: "spawn-failed" });
    });
    expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);

    // With its Retry still on screen, one agent is left installed: auto-start
    // would now launch it.
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, autoStart);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(1);

    // Once the Retry is dismissed nothing is held, and the lane auto-starts as usual.
    ctrl.dismissLaunchError();
    syncWorkspaceInputs(
      ctrl,
      { id: "proj-1", path: "/repo" },
      { ...autoStart, visibilityEpoch: 1 }
    );
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledTimes(2);
    });
    ctrl.stop();
  });

  it("replays a held vacant-only Resume with its guards once the version is current", async () => {
    vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
      installedVersion: "0.5.0",
      latestVersion: null,
    } as never);
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch({
      agentId: "claude",
      replaceExisting: true,
      vacantOnly: true,
      checkVersion: true,
      expectKept,
    });
    await vi.waitFor(() => {
      expect(ctrl.getSnapshot().assistantVersionTooOld).toMatchObject({ agentId: "claude" });
    });
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();

    vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
      installedVersion: "99.0.0",
      latestVersion: null,
    } as never);
    ctrl.checkVersionAgain();
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 0, vacantOnly: true, expectKept })
      );
    });
    ctrl.stop();
  });

  it("starts afresh again, not a resume, once a version it was held back for is current", async () => {
    vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
      installedVersion: "0.5.0",
      latestVersion: null,
    } as never);
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.launch(freshLaunch());
    helpPanelState.terminalId = vi.mocked(helpPanelState.setTerminal).mock.calls[0]?.[1] ?? null;
    await vi.waitFor(() => {
      expect(ctrl.getSnapshot().assistantVersionTooOld).toMatchObject({ agentId: "claude" });
    });
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();

    helpPanelState.terminalId = null;
    vi.mocked(window.electron.system.getAgentVersion).mockResolvedValue({
      installedVersion: "99.0.0",
      latestVersion: null,
    } as never);
    ctrl.checkVersionAgain();
    await vi.waitFor(() => {
      expect(window.electron.help.provisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ slot: 0, vacantOnly: true, expectKept })
      );
    });
    // Reserved again, which never adopts or resumes, rather than a plain launch.
    const reservations = vi
      .mocked(helpPanelState.setTerminal)
      .mock.calls.map((call) => call[1])
      .filter((id) => /^terminal-/.test(String(id)));
    expect(new Set(reservations).size).toBe(2);
    expect(window.electron.help.takePendingHibernation).not.toHaveBeenCalled();
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    ctrl.stop();
  });
});

describe("HelpSessionController — terminal PTY exit slides the sidebar out (#10989)", () => {
  function bindLiveSession(
    ctrl: HelpSessionController,
    workspace = { id: "proj-1", path: "/repo" }
  ) {
    helpPanelState.isOpen = true;
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-bound";
    // Workspace reaches the controller via synced inputs, not the project store.
    syncWorkspaceInputs(ctrl, workspace);
  }

  it("tears the session down and slides the sidebar out when the PTY exits on its own", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    // removeOnExit already removed the panel; the renderer reports the bound
    // terminal as no longer existing.
    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    // Full stop: the hibernate slot is dropped and the sidebar slides out.
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
    expect(ctrl.getSnapshot().phase).toBe("idle");
  });

  it("suppresses a consented auto-relaunch so a self-exit stays stopped", () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });
    // The stop consumes this open cycle's auto-launch budget so the assistant
    // the user just exited can't immediately respawn.
    expect(ctrl["_hasAutoLaunched"]).toBe(true);
    ctrl.stop();
  });

  it("defers to an in-flight hibernate: no slide-out, no hibernate clear", () => {
    const ctrl = new HelpSessionController();
    // `_fireHibernate` sets this phase before its gracefulKill; the PTY onExit
    // then removes the panel and fires this handler mid-teardown.
    ctrl["_patch"]({ phase: "hibernating" });
    bindLiveSession(ctrl);

    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });

    // Minimal cleanup still runs; the hibernate flow owns the slot and phase,
    // and this path must not touch panel visibility.
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });

  it("is a no-op while a +New-session terminal is reserved but not yet committed", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);
    ctrl["_pendingNewTerminalId"] = "term-1";

    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });

    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });

  it("does not close the panel when the missing terminal is a stale, unbound id", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    // A different terminal than the one currently bound in the store.
    ctrl.handleTerminalPanelMissing({ terminalId: "term-stale", terminalExists: false });

    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
  });
});

describe("HelpSessionController — handleAgentExited (agent /exit inside a live shell, #10989)", () => {
  function bindLiveSession(
    ctrl: HelpSessionController,
    workspace = { id: "proj-1", path: "/repo" }
  ) {
    helpPanelState.isOpen = true;
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-bound";
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", cwd: "/help" },
    };
    // Workspace reaches the controller via synced inputs, not the project store.
    syncWorkspaceInputs(ctrl, workspace);
  }

  it("keeps the lane's durable conversation pointer, so the exit stays resumable (#13205)", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.handleAgentExited("term-1");

    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
  });

  it("kills the shell PTY, revokes, and slides the sidebar out on a settled agent exit", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.handleAgentExited("term-1");

    // Unlike a PTY exit, the shell is still alive — removePanel fires the kill.
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    // Full stop, and the sidebar slides out — same as the Stop button (#11833).
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
    expect(ctrl["_hasAutoLaunched"]).toBe(true);
    expect(ctrl.getSnapshot().phase).toBe("idle");
  });

  it("revokes the bearer before killing the shell PTY (revoke-before-kill, #7522)", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    ctrl.handleAgentExited("term-1");

    const revokeOrder =
      (window.electron.help.revokeSession as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0] ?? -1;
    const removeOrder =
      (panelStoreState.removePanel as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0] ?? -1;
    expect(revokeOrder).toBeGreaterThanOrEqual(0);
    expect(removeOrder).toBeGreaterThan(revokeOrder);
  });

  it("ignores an exit signal for a terminal that is no longer the bound one", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSession(ctrl);

    // A +New session / replace already moved the store on to a different id.
    ctrl.handleAgentExited("term-stale");

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
  });

  it("defers to an in-flight hibernate rather than double-driving the teardown", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "hibernating" });
    bindLiveSession(ctrl);

    ctrl.handleAgentExited("term-1");

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });
});

describe("HelpSessionController — the sidebar stays open while a sibling lane exists (#12108)", () => {
  // Every stop path used to decide the slide-out for itself, and most decided
  // wrong: Stop, the agent's own `/exit` and a PTY exit all hid the whole panel
  // while a second session was still running behind the tab strip. Only the
  // tab's close control checked. These pin the one shared guard.
  function bindLiveSessionBesideAnother(ctrl: HelpSessionController) {
    helpPanelState.isOpen = true;
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-bound";
    helpPanelState.openSlots = [0, 1];
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", cwd: "/help" },
    };
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" });
  }

  it("Stop tears this lane down but leaves the panel up for the other one", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSessionBesideAnother(ctrl);

    ctrl.endSession();

    // The stop itself is complete…
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    // …and the sidebar is still on screen.
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });

  it("an agent exiting inside its shell does not hide a sibling's conversation", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSessionBesideAnother(ctrl);

    ctrl.handleAgentExited("term-1");

    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });

  it("a PTY exit does not hide a sibling's conversation", () => {
    const ctrl = new HelpSessionController();
    ctrl["_patch"]({ phase: "live" });
    bindLiveSessionBesideAnother(ctrl);

    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
  });

  it("still slides out for the last lane, on every path", () => {
    // The guard must not over-correct: with nothing behind the strip, the
    // existing behaviour — and the reason for it — is unchanged.
    for (const trigger of ["endSession", "handleAgentExited", "handleTerminalPanelMissing"]) {
      resetState();
      const ctrl = new HelpSessionController();
      ctrl["_patch"]({ phase: "live" });
      bindLiveSessionBesideAnother(ctrl);
      helpPanelState.openSlots = [0];

      if (trigger === "endSession") ctrl.endSession();
      else if (trigger === "handleAgentExited") ctrl.handleAgentExited("term-1");
      else ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });

      expect(helpPanelState.setOpen, trigger).toHaveBeenCalledWith(false);
    }
  });
});

describe("HelpSessionController — another device has control of the project (#18396)", () => {
  const drivenElsewhere = (projectId: string) =>
    setLeaseInputBlock({
      kind: "driven-elsewhere",
      driverName: "Greg's Mac Studio",
      projectId,
      hostLocal: true,
      driverIsHostScreen: false,
      driverAway: false,
    });

  function bindLiveSession(ctrl: HelpSessionController) {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-bound";
    panelStoreState.panelsById = { "term-1": { id: "term-1", kind: "terminal", cwd: "/help" } };
    ctrl["_patch"]({ phase: "live" });
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" });
  }

  async function flushLaunch() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  afterEach(() => {
    _resetTerminalInputGateForTesting();
  });

  it("New session leaves the bound session and its conversation in place", () => {
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    drivenElsewhere("proj-1");

    ctrl.newSession();

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot()).toMatchObject({ phase: "live", launchError: null });
    ctrl.stop();
  });

  it("New session works once control arrives, without new inputs", () => {
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    drivenElsewhere("proj-1");
    ctrl.newSession();

    setLeaseInputBlock(null);
    ctrl.newSession();

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(window.electron.help.discardConversation).toHaveBeenCalledWith("proj-1", 0, {
      keepRunningChoice: true,
    });
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      expect.stringMatching(/^terminal-/),
      "claude",
      null
    );
    ctrl.stop();
  });

  it("Stop leaves the session running and the panel open", () => {
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    drivenElsewhere("proj-1");

    ctrl.endSession();

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("live");
    ctrl.stop();
  });

  it("acts as before when another project is the one driven elsewhere", () => {
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    drivenElsewhere("proj-other");

    ctrl.endSession();

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    expect(window.electron.help.discardConversation).toHaveBeenCalledWith("proj-1", 0);
    ctrl.stop();
  });

  it("holds auto-launch unspent, and launches once control arrives", async () => {
    const ctrl = new HelpSessionController();
    drivenElsewhere("proj-1");
    const inputs = {
      terminalId: null,
      preferredAgentId: "claude",
      autoLaunchEnabled: true,
      controlHeld: true,
    };
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, inputs);
    await flushLaunch();
    expect(window.electron.help.getFolderPath).not.toHaveBeenCalled();

    setLeaseInputBlock(null);
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { ...inputs, controlHeld: false });
    await flushLaunch();

    expect(window.electron.help.getFolderPath).toHaveBeenCalled();
    ctrl.stop();
  });

  it("a discard refused mid-flight settles quietly", async () => {
    vi.mocked(window.electron.help.discardConversation).mockRejectedValue(
      new Error("[AppError|DRIVEN_ELSEWHERE] help:discard-conversation changes proj-1")
    );
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);

    ctrl.endSession();

    const reported = vi
      .mocked(safeFireAndForget)
      .mock.calls.find(([, options]) => options?.context === "Help: discard conversation");
    expect(reported).toBeDefined();
    await expect(reported?.[0]).resolves.toBeUndefined();
    ctrl.stop();
  });

  it("any other discard failure still reaches the error report", async () => {
    vi.mocked(window.electron.help.discardConversation).mockRejectedValue(new Error("disk full"));
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);

    ctrl.endSession();

    const reported = vi
      .mocked(safeFireAndForget)
      .mock.calls.find(([, options]) => options?.context === "Help: discard conversation");
    await expect(reported?.[0]).rejects.toThrow("disk full");
    ctrl.stop();
  });

  it("holds while a remote view waits to hear who has control of its own project", () => {
    Object.assign(window, { __DAINTREE_INITIAL_PROJECT__: { id: "proj-1" } });
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    setLeaseInputBlock({ kind: "lease-unknown", hostName: "studio-01" });

    ctrl.newSession();
    ctrl.endSession();

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(window.electron.help.discardConversation).not.toHaveBeenCalled();
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("an unknown lease holds nothing but the project this view was opened for", () => {
    Object.assign(window, { __DAINTREE_INITIAL_PROJECT__: { id: "proj-other" } });
    const ctrl = new HelpSessionController();
    bindLiveSession(ctrl);
    setLeaseInputBlock({ kind: "lease-unknown", hostName: "studio-01" });

    ctrl.endSession();

    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-bound");
    ctrl.stop();
  });

  it("a provision refused mid-flight keeps its Retry for once control is back", async () => {
    vi.mocked(window.electron.help.provisionSession).mockRejectedValue(
      new Error("[AppError|DRIVEN_ELSEWHERE] help:provision-session changes proj-1")
    );
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.selectAgent("claude");
    // Control moves after the launch was let through, before the host answers.
    drivenElsewhere("proj-1");
    await flushLaunch();
    await flushLaunch();

    expect(window.electron.help.provisionSession).toHaveBeenCalled();
    expect(ctrl.getSnapshot()).toMatchObject({
      phase: "idle",
      launchError: { agentId: "claude", kind: "spawn-failed" },
    });
    ctrl.stop();
  });

  it("keeps the Retry banner for a refusal this window's lease doesn't explain", async () => {
    vi.mocked(window.electron.help.provisionSession).mockRejectedValue(
      new Error("[AppError|DRIVEN_ELSEWHERE] help:provision-session changes proj-1")
    );
    const ctrl = new HelpSessionController();
    syncWorkspaceInputs(ctrl, { id: "proj-1", path: "/repo" }, { terminalId: null });

    ctrl.selectAgent("claude");
    await flushLaunch();
    await flushLaunch();

    expect(ctrl.getSnapshot().launchError).toMatchObject({
      agentId: "claude",
      kind: "spawn-failed",
    });
    ctrl.stop();
  });
});
