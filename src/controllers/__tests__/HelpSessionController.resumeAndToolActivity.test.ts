// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    // What `selectOpenSlots` reports; a test that wants a sibling lane adds it.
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
const planner = vi.hoisted(() => ({
  planRecordedResume: vi.fn(),
  viewHoldsPreset: vi.fn(async () => true),
}));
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
vi.mock("@/utils/logger", () => ({ logError: vi.fn() }));
vi.mock("@/utils/safeFireAndForget", () => ({
  safeFireAndForget: (p: Promise<unknown>) => p,
}));
vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = { fetchAndRestore: vi.fn().mockResolvedValue(true) };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

import { HelpSessionController } from "../HelpSessionController";
import { createTerminalPaintPlane } from "@/services/TerminalInstanceService";
import { actionService } from "@/services/ActionService";
import { notify } from "@/lib/notify";
import { assistantSlotKey as slotKey } from "@shared/config/assistantSlots";

const terminalInstanceService = createTerminalPaintPlane();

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
        terminal: { gracefulKill: vi.fn().mockResolvedValue(null) },
      },
    },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  // Defensive: any test that didn't stop its controller would leak listeners.
});

describe("HelpSessionController — resume banner gating (#10057)", () => {
  const provisionMock = () =>
    window.electron.help.provisionSession as unknown as ReturnType<typeof vi.fn>;

  function primeResumeInputs(ctrl: HelpSessionController) {
    helpPanelState.preferredAgentId = "claude";
    ctrl["_launchGen"] = 7;
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockResolvedValue(null);
    provisionMock().mockResolvedValueOnce({
      sessionId: "sess-1",
      sessionPath: "/help",
      token: "tok-1",
      mcpUrl: null,
      windowId: 1,
    });
    panelStoreState.addPanel = vi.fn().mockResolvedValue("term-resumed");
  }

  it("starts fresh instead of resuming when the hibernation sessionId is empty (#13205)", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    primeResumeInputs(ctrl);
    // Empty sessionId: a Codex lane never captured, or main's LRU-eviction race.
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "",
      // Captured in the session directory the resume will launch in.
      cwd: "/help",
      agentId: "claude",
    };

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Recovery is by exact id only: no resume panel is spawned, so nothing can
    // run `--continue` against the directory every lane shares, and no banner
    // claims a restore that never happened.
    expect(ctrl.getSnapshot().showResumeBanner).toBe(false);
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("p1", 0);
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(helpPanelState.markConversationStarted).not.toHaveBeenCalled();
    ctrl.stop();
  });

  describe("on the assistant's preset (#18600)", () => {
    const resolveLaunchPreset = vi.fn();
    const launchKept = async (answers: unknown[], hibernated = true) => {
      const ctrl = new HelpSessionController();
      ctrl.start();
      primeResumeInputs(ctrl);
      ctrl["_lastInputs"] = { isOpen: true } as never;
      Object.assign(window.electron.help, { resolveLaunchPreset });
      resolveLaunchPreset.mockReset();
      for (const answer of answers) {
        if (answer instanceof Error) resolveLaunchPreset.mockRejectedValueOnce(answer);
        else resolveLaunchPreset.mockResolvedValueOnce(answer);
      }
      if (hibernated) {
        helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
          sessionId: "abc-123",
          cwd: "/repo",
          agentId: "claude",
        };
      }
      await ctrl["_executeLaunch"](
        7,
        { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
        { id: "p1", path: "/repo" },
        undefined
      );
      const snapshot = ctrl.getSnapshot();
      ctrl.stop();
      return snapshot;
    };

    it("reopens nothing and starts nothing else when the conversation's preset is gone", async () => {
      const snapshot = await launchKept([{ status: "refused", reason: "missing", recorded: true }]);

      expect(resolveLaunchPreset).toHaveBeenCalledExactlyOnceWith("p1", "tok-1", "abc-123");
      expect(snapshot.launchError?.kind).toBe("conversation-preset-missing");
      expect(panelStoreState.addPanel).not.toHaveBeenCalled();
      expect(actionService.dispatch).not.toHaveBeenCalled();
      expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
      expect(window.electron.help.revokeSession).toHaveBeenCalled();
    });

    it("starts a new session on the chosen preset, an explicit none included", async () => {
      await launchKept([{ status: "ok", presetId: null, recorded: false }], false);

      expect(resolveLaunchPreset).toHaveBeenCalledExactlyOnceWith("p1", "tok-1");
      expect(actionService.dispatch).toHaveBeenCalledWith(
        "agent.launch",
        expect.objectContaining({ presetId: null }),
        { source: "user" }
      );
    });

    it("starts nothing when the chosen preset is gone", async () => {
      const snapshot = await launchKept(
        [{ status: "refused", reason: "missing", recorded: false }],
        false
      );
      expect(snapshot.launchError?.kind).toBe("preset-missing");
      expect(actionService.dispatch).not.toHaveBeenCalled();
    });

    it("hands the launcher a preset only while this view holds the host's copy of it", async () => {
      const sub = { status: "ok", presetId: "sub", accountId: "acct-1", recorded: false };
      await launchKept([sub], false);
      expect(vi.mocked(actionService.dispatch).mock.calls[0]?.[1]).toMatchObject({
        presetId: "sub",
        accountId: "acct-1",
      });

      vi.mocked(actionService.dispatch).mockClear();
      planner.viewHoldsPreset.mockResolvedValueOnce(false);
      const snapshot = await launchKept([sub], false);
      expect(snapshot.launchError?.kind).toBe("spawn-failed");
      expect(actionService.dispatch).not.toHaveBeenCalled();
    });

    it("keeps the conversation when this view can't build its preset, starting nothing", async () => {
      planner.planRecordedResume.mockResolvedValueOnce(null);
      const snapshot = await launchKept([{ status: "ok", presetId: "sub", recorded: true }]);

      expect(snapshot.launchError?.kind).toBe("spawn-failed");
      expect(panelStoreState.addPanel).not.toHaveBeenCalled();
      expect(actionService.dispatch).not.toHaveBeenCalled();
      expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    });

    it("launches as before on a host that knows no assistant presets, and only then", async () => {
      for (const code of ["HOST_BUILD_SKEW", "CHANNEL_NOT_REMOTABLE"]) {
        vi.mocked(actionService.dispatch).mockClear();
        await launchKept([new Error(`[AppError|${code}] older host`)], false);
        expect(actionService.dispatch).toHaveBeenCalledOnce();
        expect(vi.mocked(actionService.dispatch).mock.calls[0]?.[1]).not.toHaveProperty("presetId");
      }

      vi.mocked(actionService.dispatch).mockClear();
      await launchKept([new Error("host went away")], false);
      expect(actionService.dispatch).not.toHaveBeenCalled();
    });
  });

  it("shows the resume banner when the hibernation sessionId is specific", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    primeResumeInputs(ctrl);
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "abc-123",
      cwd: "/repo",
      agentId: "claude",
    };

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(ctrl.getSnapshot().phase).toBe("live");
    expect(ctrl.getSnapshot().showResumeBanner).toBe(true);
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("p1", 0);
    // Resumed history counts as a used conversation from the bind, or a lane
    // resumed in the background would close with no way back.
    expect(helpPanelState.markConversationStarted).toHaveBeenCalledWith(0);
    // The resumed panel carries the id it reopened, so main re-records it at
    // spawn and the lane stays recoverable after another quit (#13205).
    expect(panelStoreState.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ agentSessionId: "abc-123" })
    );
    ctrl.stop();
  });
});

describe("HelpSessionController — resume-only auto-resume (#10815)", () => {
  const provisionMock = () =>
    window.electron.help.provisionSession as unknown as ReturnType<typeof vi.fn>;

  // #10819: a state-mutating setHibernateSession so the resume block below can
  // read the entry the early atomic take seeded. The global resetState() leaves
  // it a pure spy; this writes through to helpPanelState.hibernateSessions.
  const seedThroughSetHibernate = () => {
    helpPanelState.setHibernateSession = vi.fn(
      (
        projectId: string,
        slot: number,
        entry: { sessionId: string; cwd: string; agentId: string }
      ) => {
        helpPanelState.hibernateSessions[slotKey(projectId, slot)] = entry;
      }
    );
  };

  it("aborts a resumeOnly launch without provisioning when the atomic take returns null", async () => {
    // Cold switch-back / cross-window auto-resume. #10819: the atomic take is
    // hoisted BEFORE provisioning. A null take (another window already won it, or
    // nothing was captured) must abort before provisionHelpSession runs — that
    // call displaces the project's existing backend, which is exactly what would
    // strand the window that legitimately resumed.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockResolvedValue(null);
    helpPanelState.hibernateSessions = {};

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Never provisions, so nothing to displace and no session to revoke.
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(ctrl["_pendingSessionId"]).toBeNull();
    // NEVER fresh-launches, and never spawns a panel.
    expect(actionService.dispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    // Expected no-op: phase falls back to idle, no scary launch error.
    expect(ctrl.getSnapshot().phase).toBe("idle");
    expect(ctrl.getSnapshot().launchError).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("does not provision when the take returns null even if a stale local hibernate entry exists (#10819 secondary race)", async () => {
    // The resume decision must gate on the main-side atomic take, NOT on the
    // local persisted hibernateSessions entry. A losing window can still carry a
    // stale local entry from before; without the take gate it would provision
    // (and displace the winner) on the strength of that stale entry alone.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockResolvedValue(null);
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "stale-123",
      cwd: "/repo",
      agentId: "claude",
    };

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("idle");
    ctrl.stop();
  });

  it("resumes (never fresh-launches) on a resumeOnly launch when the atomic take returns a matching entry", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    seedThroughSetHibernate();
    helpPanelState.hibernateSessions = {};
    const takeMock = vi.fn().mockResolvedValue({
      agentId: "claude",
      agentSessionId: "abc-123",
      cwd: "/repo",
    });
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = takeMock;
    provisionMock().mockResolvedValueOnce({
      sessionId: "sess-ro2",
      sessionPath: "/help",
      token: "tok",
      mcpUrl: null,
      windowId: 1,
    });
    panelStoreState.addPanel = vi.fn().mockResolvedValue("term-ro");

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // The take is the gate, and it runs before provisioning displaces anything.
    expect(takeMock).toHaveBeenCalledWith("p1", 0);
    const takeOrder = takeMock.mock.invocationCallOrder[0];
    const provisionOrder = provisionMock().mock.invocationCallOrder[0];
    expect(takeOrder).toBeDefined();
    expect(provisionOrder).toBeDefined();
    expect(takeOrder!).toBeLessThan(provisionOrder!);
    // The taken entry seeds the local store the resume block reads.
    expect(helpPanelState.setHibernateSession).toHaveBeenCalledWith("p1", 0, {
      sessionId: "abc-123",
      cwd: "/repo",
      agentId: "claude",
    });
    expect(panelStoreState.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "terminal" })
    );
    expect(actionService.dispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("p1", 0);
    expect(ctrl.getSnapshot().phase).toBe("live");
    ctrl.stop();
  });

  it("aborts before provisioning when the early take's agentId mismatches the launch agent (#10819)", async () => {
    // The entry was captured for a different agent (the user switched the
    // preferred agent before the cold restore). The mismatched entry can't be
    // resumed, so abort before provisioning rather than displace a live backend.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    helpPanelState.hibernateSessions = {};
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockResolvedValue({
      agentId: "codex",
      agentSessionId: "codex-1",
      cwd: "/repo",
    });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("idle");
    ctrl.stop();
  });

  it("drops the early take and does not provision when the generation is superseded mid-take (#10819)", async () => {
    // A competing launch bumps _launchGen while the atomic take IPC is in flight.
    // The stale result must not seed the store or provision — the gen guard after
    // the take await abandons the launch.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    seedThroughSetHibernate();
    helpPanelState.hibernateSessions = {};
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockImplementation(async () => {
      ctrl["_launchGen"] = 8; // superseded mid-await
      return { agentId: "claude", agentSessionId: "abc-123", cwd: "/repo" };
    });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(helpPanelState.setHibernateSession).not.toHaveBeenCalled();
    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("aborts silently before provisioning when the early take IPC throws (#10819)", async () => {
    // The early take is a recovery-path credential check; an IPC failure means
    // "can't prove we won the race", so abort WITHOUT displacing — and without a
    // scary error banner, mirroring how _seedHibernateFromMain swallows its own
    // IPC failure.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    helpPanelState.hibernateSessions = {};
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = vi.fn().mockRejectedValue(new Error("ipc down"));

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(window.electron.help.provisionSession).not.toHaveBeenCalled();
    expect(window.electron.help.revokeSession).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("idle");
    expect(ctrl.getSnapshot().launchError).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("still seeds via _seedHibernateFromMain on a non-resumeOnly launch (#10819 invariant)", async () => {
    // The early-take guard must NOT swallow the normal empty-state launch: a
    // non-resumeOnly launch still pulls main's pending entry post-provision via
    // _seedHibernateFromMain and resumes from it.
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    seedThroughSetHibernate();
    helpPanelState.hibernateSessions = {};
    const takeMock = vi.fn().mockResolvedValue({
      agentId: "claude",
      agentSessionId: "abc-9",
      cwd: "/repo",
    });
    (
      window.electron.help as unknown as { takePendingHibernation: ReturnType<typeof vi.fn> }
    ).takePendingHibernation = takeMock;
    provisionMock().mockResolvedValueOnce({
      sessionId: "sess-normal",
      sessionPath: "/help",
      token: "tok",
      mcpUrl: null,
      windowId: 1,
    });
    panelStoreState.addPanel = vi.fn().mockResolvedValue("term-normal");

    await ctrl["_executeLaunch"](7, { agentId: "claude" }, { id: "p1", path: "/repo" }, undefined);

    // _seedHibernateFromMain ran (the take is its only caller on this path).
    // Named with the launch it seeds, so main ties the claim to it (#14981).
    expect(takeMock).toHaveBeenCalledWith("p1", 0, "tok");
    expect(panelStoreState.addPanel).toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("p1", 0);
    expect(ctrl.getSnapshot().phase).toBe("live");
    ctrl.stop();
  });
});

describe("HelpSessionController — picked past-session resume (#13206)", () => {
  const provisionMock = () => vi.mocked(window.electron.help.provisionSession);
  const takeMock = () => vi.mocked(window.electron.help.takePendingHibernation);

  function primeProvision() {
    provisionMock().mockResolvedValueOnce({
      sessionId: "sess-pick",
      sessionPath: "/help",
      token: "tok",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });
  }

  it("resumes the picked id exactly, records it on the panel, and ignores the lane's captured entry", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    primeProvision();
    panelStoreState.addPanel = vi.fn().mockResolvedValue("term-picked");
    // A captured entry for a different conversation must neither be resumed
    // nor taken before the spawn.
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "captured-other",
      cwd: "/help",
      agentId: "claude",
    };
    // As `launch()` records it before handing off to `_executeLaunch`.
    ctrl["_lastResumeTarget"] = { sessionId: "picked-123" };
    ctrl["_lastPinnedAgentId"] = "claude";

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", resumeTarget: { sessionId: "picked-123" } },
      { id: "p1", path: "/repo" },
      undefined
    );

    const options = panelStoreState.addPanel.mock.calls[0]![0];
    expect(options.command).toContain("picked-123");
    expect(options.command).not.toContain("captured-other");
    expect(options.agentSessionId).toBe("picked-123");
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      "term-picked",
      "claude",
      "sess-pick"
    );
    expect(ctrl.getSnapshot().phase).toBe("live");
    // Main records the picked id as the lane's pointer from the spawn's
    // `agentSessionId` (#13205), so the pick never claims the lane's old entry.
    expect(takeMock()).not.toHaveBeenCalled();
    // Live, so the lane no longer belongs to the pick.
    expect(ctrl["_lastResumeTarget"]).toBeUndefined();
    expect(ctrl["_lastPinnedAgentId"]).toBeNull();
    ctrl.stop();
  });

  it("stands a woken launch down when main's newer capture belongs to another agent (#13442)", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    primeProvision();
    panelStoreState.addPanel = vi.fn().mockResolvedValue("term-woken");
    // Auto-launch woke the lane for Codex from this view's capture, but main
    // holds a newer Claude conversation for it, which seeding mirrors here.
    takeMock().mockResolvedValueOnce({
      agentId: "claude",
      agentSessionId: "claude-newer",
      cwd: "/help",
      claimId: "claim-1",
    });
    helpPanelState.setHibernateSession = vi.fn(
      (projectId: string, slot: number, entry: unknown) => {
        helpPanelState.hibernateSessions[slotKey(projectId, slot)] = entry;
      }
    );

    await ctrl["_executeLaunch"](
      7,
      { agentId: "codex", isAutoLaunch: true, replaceExisting: true, wakeCaptured: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Nothing starts over the Claude conversation; its provision is let go.
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(actionService.dispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-pick");
    expect(ctrl.getSnapshot().phase).not.toBe("live");
    ctrl.stop();
  });

  it("never falls back to resume-latest or a fresh launch when the pick can't be resumed", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    primeProvision();
    // The spawn fails outright.
    panelStoreState.addPanel = vi.fn().mockResolvedValue(null);

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", resumeTarget: { sessionId: "picked-123" } },
      { id: "p1", path: "/repo" },
      undefined
    );

    const commands = panelStoreState.addPanel.mock.calls.map((call) => String(call[0].command));
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain("--continue");
    expect(actionService.dispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    // Surfaced, not swallowed — a toast here, since the panel is closed.
    expect(notify).toHaveBeenCalledTimes(1);
    expect(window.electron.help.revokeSession).toHaveBeenCalledWith("sess-pick");
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    expect(takeMock()).not.toHaveBeenCalled();
    ctrl.stop();
  });
});

describe("HelpSessionController — launchWhenReady (#13206)", () => {
  const readyInputs = {
    isOpen: true,
    isReadyToLaunch: true,
    currentProject: { id: "p1", path: "/repo" },
    terminalId: null,
    preferredAgentId: "claude",
    supportedInstalledAgentIds: ["claude"],
    autoLaunchEnabled: true,
    visibilityEpoch: 0,
  };

  it("holds the launch until the lane's first ready sync, and that sync skips auto-launch", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});

    ctrl.launchWhenReady({ agentId: "claude", resumeTarget: { sessionId: "picked-1" } });
    expect(launch).not.toHaveBeenCalled();

    ctrl.syncInputs({ ...readyInputs, isReadyToLaunch: false });
    expect(launch).not.toHaveBeenCalled();

    ctrl.syncInputs(readyInputs);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith({
      agentId: "claude",
      resumeTarget: { sessionId: "picked-1" },
    });

    // Consumed: a later sync never replays it. (Any auto-launch that sync
    // attempts meets the real launch's re-entrancy guard, stubbed out here.)
    ctrl.syncInputs({ ...readyInputs, visibilityEpoch: 1 });
    const replays = launch.mock.calls.filter(([options]) => options.resumeTarget !== undefined);
    expect(replays).toHaveLength(1);
  });

  it("does not auto-launch a blank session over a failed pick", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    // The pick ran and failed: the lane is idle with no terminal, consent is on.
    ctrl["_lastResumeTarget"] = { sessionId: "picked-4" };

    ctrl.syncInputs(readyInputs);
    ctrl.handleViewRevealed();
    expect(launch).not.toHaveBeenCalled();
  });

  it("leaves a stuck picked launch alone on view reveal, even in a lane that auto-launched before", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    ctrl["_hasAutoLaunched"] = true;
    ctrl["_lastResumeTarget"] = { sessionId: "picked-5" };
    ctrl["_patch"]({ phase: "provisioning" });
    const gen = ctrl["_launchGen"];

    ctrl.handleViewRevealed();
    expect(ctrl["_launchGen"]).toBe(gen);
    expect(ctrl.getSnapshot().phase).toBe("provisioning");
  });

  it("retries a failed pick with the same conversation, and a plain launch plainly", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const launch = vi.spyOn(ctrl, "launch");
    ctrl["_lastResumeTarget"] = { sessionId: "picked-3" };

    launch.mockImplementation(() => {});
    ctrl.retryLaunch("claude");
    expect(launch).toHaveBeenLastCalledWith({
      agentId: "claude",
      replaceExisting: true,
      resumeTarget: { sessionId: "picked-3" },
    });

    ctrl["_lastResumeTarget"] = undefined;
    ctrl.retryLaunch("claude");
    expect(launch).toHaveBeenLastCalledWith({ agentId: "claude" });
  });

  it("does not auto-launch the default over a failed launch of an agent picked by name (#13442)", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    // The pick ran and failed: the lane is idle with no terminal, consent is on,
    // and the default is a different agent.
    ctrl["_lastPinnedAgentId"] = "codex";

    ctrl.syncInputs(readyInputs);
    ctrl.handleViewRevealed();
    expect(launch).not.toHaveBeenCalled();
  });

  it("retries a failed pinned launch on the agent picked, and keeps it pinned", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl["_lastPinnedAgentId"] = "codex";

    ctrl.retryLaunch("codex");
    expect(launch).toHaveBeenLastCalledWith({ agentId: "codex", pinAgent: true });
  });

  it("carries a pinned launch's hand-off into its retry and version recheck (#18140)", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const recorded = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl["_lastPinnedAgentId"] = "codex";
    ctrl["_lastPinnedSeedPrompt"] = "hand-off";

    ctrl.retryLaunch("codex");
    expect(recorded).toHaveBeenLastCalledWith({
      agentId: "codex",
      pinAgent: true,
      seedPrompt: "hand-off",
    });

    ctrl["_versionGate"]["host"].maybeAutoLaunch(readyInputs);
    expect(recorded).toHaveBeenLastCalledWith({
      agentId: "codex",
      replaceExisting: true,
      pinAgent: true,
      seedPrompt: "hand-off",
    });

    ctrl["_lastVacantFresh"] = "codex";
    ctrl.retryLaunch("codex");
    expect(recorded).toHaveBeenLastCalledWith(
      expect.objectContaining({ vacantOnly: true, pinAgent: true, seedPrompt: "hand-off" })
    );
  });

  it("never hands one agent's hand-off to a retry on another", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl["_lastPinnedAgentId"] = "codex";
    ctrl["_lastPinnedSeedPrompt"] = "hand-off";

    ctrl.retryLaunch("claude");
    expect(launch).toHaveBeenLastCalledWith({ agentId: "claude" });
  });

  it("wakes a hibernated lane on the agent that held it, not the default (#13442)", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "codex-thread",
      cwd: "/help.codex",
      agentId: "codex",
    };

    ctrl.syncInputs({ ...readyInputs, supportedInstalledAgentIds: ["claude", "codex"] });

    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "codex",
        isAutoLaunch: true,
        replaceExisting: true,
        wakeCaptured: true,
      })
    );
  });

  it("lets an agent just picked in Settings for the lane beat the one that held it", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "codex-thread",
      cwd: "/help.codex",
      agentId: "codex",
    };
    Object.assign(helpPanelState, { agentSwitchRequest: { id: 3, agentId: "claude" } });
    try {
      ctrl.syncInputs({ ...readyInputs, supportedInstalledAgentIds: ["claude", "codex"] });
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agentId: "claude" }));
    } finally {
      Object.assign(helpPanelState, { agentSwitchRequest: null });
    }
  });

  it("falls back to the default when the agent that held the lane can't run here", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    helpPanelState.hibernateSessions[slotKey("p1", 0)] = {
      sessionId: "codex-thread",
      cwd: "/help.codex",
      agentId: "codex",
    };

    ctrl.syncInputs(readyInputs);

    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agentId: "claude" }));
  });

  it("goes ahead with a pinned launch once the version gate that held it clears", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl["_lastPinnedAgentId"] = "codex";

    ctrl["_versionGate"]["host"].maybeAutoLaunch(readyInputs);
    expect(launch).toHaveBeenCalledWith({
      agentId: "codex",
      replaceExisting: true,
      pinAgent: true,
    });

    // Without a pin it is the ordinary auto-launch re-evaluation.
    launch.mockClear();
    ctrl["_lastPinnedAgentId"] = null;
    ctrl["_versionGate"]["host"].maybeAutoLaunch({ ...readyInputs, autoLaunchEnabled: false });
    expect(launch).not.toHaveBeenCalled();
  });

  it("pins a launch made with pinAgent, and a launch without it lets go", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const execute = vi.fn().mockResolvedValue(undefined);
    ctrl["_executeLaunch"] = execute;

    ctrl.launch({ agentId: "codex", replaceExisting: true, pinAgent: true });
    expect(ctrl["_lastPinnedAgentId"]).toBe("codex");

    ctrl["_isLaunching"] = false;
    ctrl.launch({ agentId: "claude" });
    expect(ctrl["_lastPinnedAgentId"]).toBeNull();
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("lets a hand-off go with the next launch, even one pinned to the same agent (#18140)", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    ctrl["_executeLaunch"] = vi.fn().mockResolvedValue(undefined);

    ctrl.launch({
      agentId: "codex",
      replaceExisting: true,
      pinAgent: true,
      seedPrompt: "hand-off",
    });
    expect(ctrl["_lastPinnedSeedPrompt"]).toBe("hand-off");

    // A second conversation on the same agent, started without one.
    ctrl["_isLaunching"] = false;
    ctrl.launch({ agentId: "codex", replaceExisting: true, pinAgent: true });
    expect(ctrl["_lastPinnedSeedPrompt"]).toBeUndefined();

    const relaunch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl.retryLaunch("codex");
    expect(relaunch).toHaveBeenLastCalledWith({ agentId: "codex", pinAgent: true });
  });

  it("drops a failed hand-off's Retry once another launch binds a session into the tab", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    ctrl["_lastPinnedAgentId"] = "codex";
    ctrl["_lastPinnedSeedPrompt"] = "hand-off";
    ctrl["_lastVacantFresh"] = "codex";
    ctrl["_patch"]({ launchError: { kind: "spawn-failed", agentId: "codex" } as never });

    // The lane's own reservation is not another launch's session.
    ctrl["_pendingNewTerminalId"] = "terminal-own";
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false, terminalId: "terminal-own" });
    expect(ctrl.getSnapshot().launchError).not.toBeNull();
    expect(ctrl["_lastVacantFresh"]).toBe("codex");
    ctrl["_pendingNewTerminalId"] = null;

    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false, terminalId: "terminal-live" });

    expect(ctrl.getSnapshot().launchError).toBeNull();
    expect(ctrl["_lastPinnedAgentId"]).toBeNull();
    expect(ctrl["_lastPinnedSeedPrompt"]).toBeUndefined();
    expect(ctrl["_lastVacantFresh"]).toBeNull();
  });

  it("drops a superseded hand-off's version gate, which would hide the new session's Resume", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    ctrl["_lastPinnedAgentId"] = "codex";
    ctrl["_patch"]({
      assistantVersionTooOld: {
        agentId: "codex",
        agentName: "Codex",
        installedVersion: "0.1.0",
        requiredVersion: "0.2.0",
      } as never,
      isCheckingVersion: true,
    });

    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false, terminalId: "terminal-live" });

    expect(ctrl.getSnapshot()).toMatchObject({
      assistantVersionTooOld: null,
      isCheckingVersion: false,
    });
  });

  it("leaves a session bound while its own reserved launch waited, and offers no Retry over it", async () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    helpPanelState.setTerminal = vi.fn((_slot: number, terminalId: string) => {
      helpPanelState.terminalId = terminalId;
    });
    // Another launch wins the slot on main while this one provisions.
    window.electron.help.provisionSession = vi.fn(async () => {
      helpPanelState.terminalId = "terminal-live";
      return null;
    }) as never;

    ctrl.launch({
      agentId: "codex",
      replaceExisting: true,
      requestedId: "terminal-reserved",
      vacantOnly: true,
      pinAgent: true,
      seedPrompt: "hand-off",
    });
    await vi.waitFor(() => expect(window.electron.help.provisionSession).toHaveBeenCalled());
    await vi.waitFor(() => expect(ctrl["_isLaunching"]).toBe(false));

    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(helpPanelState.terminalId).toBe("terminal-live");
    expect(ctrl.getSnapshot().launchError).toBeNull();
    expect(ctrl["_lastPinnedSeedPrompt"]).toBeUndefined();
    expect(ctrl["_lastVacantFresh"]).toBeNull();
  });

  it("never lets a vacant-only Retry end a session another launch bound into the tab since", () => {
    const ctrl = new HelpSessionController();
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });
    const execute = vi.fn().mockResolvedValue(undefined);
    ctrl["_executeLaunch"] = execute;
    const teardown = vi.fn();
    ctrl["_teardownBoundSession"] = teardown;
    ctrl["_lastPinnedAgentId"] = "codex";
    ctrl["_lastPinnedSeedPrompt"] = "hand-off";
    ctrl["_lastVacantFresh"] = "codex";
    ctrl["_patch"]({ launchError: { kind: "spawn-failed", agentId: "codex" } as never });
    // `help.launchAgent` bound a live session here after the failed hand-off.
    helpPanelState.terminalId = "terminal-live";

    ctrl.retryLaunch("codex");

    expect(execute).not.toHaveBeenCalled();
    expect(teardown).not.toHaveBeenCalled();
    expect(helpPanelState.terminalId).toBe("terminal-live");
    expect(ctrl.getSnapshot().launchError).toBeNull();

    // With the tab empty again, the same Retry goes ahead with its hand-off.
    helpPanelState.terminalId = null;
    ctrl.retryLaunch("codex");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.lastCall?.[1]).toMatchObject({ vacantOnly: true, seedPrompt: "hand-off" });
  });

  it("launches immediately when the lane is already ready", () => {
    const ctrl = new HelpSessionController();
    const launch = vi.spyOn(ctrl, "launch").mockImplementation(() => {});
    ctrl.syncInputs({ ...readyInputs, autoLaunchEnabled: false });

    ctrl.launchWhenReady({ agentId: "claude", resumeTarget: { sessionId: "picked-2" } });
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe("HelpSessionController — MCP tool activity strip (#9759)", () => {
  function startCtrl() {
    // #12108: every MCP push is matched against the lane's own session id, and
    // the fixtures below all fire for "s1".
    helpPanelState.sessionId = "s1";
    const ctrl = new HelpSessionController();
    ctrl.start();
    return ctrl;
  }
  const fireStarted = (payload: Record<string, unknown>) => toolStartedListeners[0]!(payload);
  const fireSettled = (payload: Record<string, unknown>) => toolSettledListeners[0]!(payload);

  it("a started event populates an in-flight row", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "terminal.list",
      argsSummary: "{}",
      startedAt: 1000,
      danger: false,
    });
    const a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("in-flight");
    expect(a?.toolId).toBe("terminal.list");
    expect(a?.callCount).toBe(1);
    expect(a?.isError).toBe(false);
    ctrl.stop();
  });

  it("a settled event transitions the row to settled with duration and result", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "terminal.list",
      argsSummary: "{}",
      startedAt: 1000,
      danger: false,
    });
    fireSettled({
      sessionId: "s1",
      toolId: "terminal.list",
      durationMs: 1200,
      result: "success",
      severity: "info",
    });
    const a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("settled");
    expect(a?.durationMs).toBe(1200);
    expect(a?.result).toBe("success");
    expect(a?.isError).toBe(false);
    ctrl.stop();
  });

  it("an error-severity settle marks the row as error (red, persists)", () => {
    const ctrl = startCtrl();
    fireStarted({ sessionId: "s1", toolId: "x", argsSummary: "{}", startedAt: 1, danger: false });
    fireSettled({
      sessionId: "s1",
      toolId: "x",
      durationMs: 50,
      result: "error",
      severity: "error",
    });
    expect(ctrl.getSnapshot().mcpActivity?.isError).toBe(true);
    ctrl.stop();
  });

  it("coalesces bursts within the same turn into a single counted row", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "a",
      argsSummary: "{}",
      startedAt: 1,
      danger: false,
      turnId: "T1",
    });
    fireStarted({
      sessionId: "s1",
      toolId: "b",
      argsSummary: "{}",
      startedAt: 2,
      danger: false,
      turnId: "T1",
    });
    fireStarted({
      sessionId: "s1",
      toolId: "c",
      argsSummary: "{}",
      startedAt: 3,
      danger: false,
      turnId: "T1",
    });
    const a = ctrl.getSnapshot().mcpActivity;
    expect(a?.callCount).toBe(3);
    expect(a?.toolId).toBe("c");
    ctrl.stop();
  });

  it("a new turn starts a fresh row (no coalescing across turns)", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "a",
      argsSummary: "{}",
      startedAt: 1,
      danger: false,
      turnId: "T1",
    });
    fireStarted({
      sessionId: "s1",
      toolId: "b",
      argsSummary: "{}",
      startedAt: 2,
      danger: false,
      turnId: "T2",
    });
    expect(ctrl.getSnapshot().mcpActivity?.callCount).toBe(1);
    expect(ctrl.getSnapshot().mcpActivity?.toolId).toBe("b");
    ctrl.stop();
  });

  it("calls without a turnId never coalesce (last wins)", () => {
    const ctrl = startCtrl();
    fireStarted({ sessionId: "s1", toolId: "a", argsSummary: "{}", startedAt: 1, danger: false });
    fireStarted({ sessionId: "s1", toolId: "b", argsSummary: "{}", startedAt: 2, danger: false });
    expect(ctrl.getSnapshot().mcpActivity?.callCount).toBe(1);
    expect(ctrl.getSnapshot().mcpActivity?.toolId).toBe("b");
    ctrl.stop();
  });

  it("a new call clears a lingering errored row", () => {
    const ctrl = startCtrl();
    fireStarted({ sessionId: "s1", toolId: "x", argsSummary: "{}", startedAt: 1, danger: false });
    fireSettled({
      sessionId: "s1",
      toolId: "x",
      durationMs: 5,
      result: "error",
      severity: "error",
    });
    expect(ctrl.getSnapshot().mcpActivity?.isError).toBe(true);
    fireStarted({ sessionId: "s1", toolId: "y", argsSummary: "{}", startedAt: 2, danger: false });
    const a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("in-flight");
    expect(a?.isError).toBe(false);
    expect(a?.toolId).toBe("y");
    ctrl.stop();
  });

  it("carries danger through for an awaiting-confirmation row", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "worktree.delete",
      argsSummary: "{}",
      startedAt: 1,
      danger: true,
    });
    expect(ctrl.getSnapshot().mcpActivity?.danger).toBe(true);
    ctrl.stop();
  });

  it("a settle with no current row is ignored", () => {
    const ctrl = startCtrl();
    fireSettled({
      sessionId: "s1",
      toolId: "x",
      durationMs: 5,
      result: "success",
      severity: "info",
    });
    expect(ctrl.getSnapshot().mcpActivity).toBeNull();
    ctrl.stop();
  });

  it("a settle arriving after clearMcpActivity() does not resurrect a row", () => {
    const ctrl = startCtrl();
    fireStarted({ sessionId: "s1", toolId: "x", argsSummary: "{}", startedAt: 1, danger: false });
    ctrl.clearMcpActivity();
    expect(ctrl.getSnapshot().mcpActivity).toBeNull();
    fireSettled({
      sessionId: "s1",
      toolId: "x",
      durationMs: 5,
      result: "success",
      severity: "info",
    });
    expect(ctrl.getSnapshot().mcpActivity).toBeNull();
    ctrl.stop();
  });

  it("handleTerminalPanelMissing clears the activity row", () => {
    const ctrl = startCtrl();
    helpPanelState.terminalId = "term-1";
    fireStarted({ sessionId: "s1", toolId: "x", argsSummary: "{}", startedAt: 1, danger: false });
    expect(ctrl.getSnapshot().mcpActivity).not.toBeNull();
    ctrl.handleTerminalPanelMissing({ terminalId: "term-1", terminalExists: false });
    expect(ctrl.getSnapshot().mcpActivity).toBeNull();
    ctrl.stop();
  });

  it("ignores a settle from a different turn (late cross-turn settle cannot regress the row)", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "slow-old",
      argsSummary: "{}",
      startedAt: 1,
      danger: false,
      turnId: "T1",
    });
    fireStarted({
      sessionId: "s1",
      toolId: "fresh",
      argsSummary: "{}",
      startedAt: 2,
      danger: false,
      turnId: "T2",
    });
    fireSettled({
      sessionId: "s1",
      toolId: "slow-old",
      durationMs: 9000,
      result: "error",
      severity: "error",
      turnId: "T1",
    });
    const a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("in-flight");
    expect(a?.toolId).toBe("fresh");
    expect(a?.isError).toBe(false);
    ctrl.stop();
  });

  it("keeps a coalesced burst in-flight until every outstanding call settles", () => {
    const ctrl = startCtrl();
    fireStarted({
      sessionId: "s1",
      toolId: "a",
      argsSummary: "{}",
      startedAt: 1,
      danger: false,
      turnId: "T1",
    });
    fireStarted({
      sessionId: "s1",
      toolId: "b",
      argsSummary: "{}",
      startedAt: 2,
      danger: false,
      turnId: "T1",
    });
    // Call A settles while B is still running — the row must stay in-flight.
    fireSettled({
      sessionId: "s1",
      toolId: "a",
      durationMs: 10,
      result: "success",
      severity: "info",
      turnId: "T1",
    });
    let a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("in-flight");
    expect(a?.callCount).toBe(2);
    // The final settle completes the burst.
    fireSettled({
      sessionId: "s1",
      toolId: "b",
      durationMs: 25,
      result: "success",
      severity: "info",
      turnId: "T1",
    });
    a = ctrl.getSnapshot().mcpActivity;
    expect(a?.status).toBe("settled");
    expect(a?.toolId).toBe("b");
    expect(a?.durationMs).toBe(25);
    ctrl.stop();
  });
});

describe("HelpSessionController — taking over a running host assistant (#13360)", () => {
  const help = () => window.electron.help;
  const lane = {
    sessionId: "sess-live",
    terminalId: "terminal-live",
    agentId: "claude",
    cwd: "/host/repo",
    title: "Claude",
    agentState: "waiting",
    waitingReason: "approval",
    lastStateChange: 1234,
    cols: 120,
    rows: 40,
  };

  const commitPane = vi.fn(async (args: { existingId: string }) => {
    panelStoreState.panelsById[args.existingId] = { id: args.existingId };
    return args.existingId;
  });

  it("shows the running assistant instead of launching, before the version probe or any claim", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "adopted", lane });
    panelStoreState.addPanel = commitPane;

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().adoptDetachedSession).toHaveBeenCalledWith("p1", 0);
    // A pane on the PTY the host already runs: nothing spawned or provisioned.
    expect(panelStoreState.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        existingId: "terminal-live",
        launchAgentId: "claude",
        cwd: "/host/repo",
        location: "overlay",
        excludeFromPersistence: true,
        removeOnExit: true,
        agentState: "waiting",
        waitingReason: "approval",
        initialTerminalGeometry: { cols: 120, rows: 40 },
      })
    );
    expect(window.electron.system.getAgentVersion).not.toHaveBeenCalled();
    expect(help().takePendingHibernation).not.toHaveBeenCalled();
    expect(help().provisionSession).not.toHaveBeenCalled();
    expect(actionService.dispatch).not.toHaveBeenCalled();
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      "terminal-live",
      "claude",
      "sess-live"
    );
    expect(help().markTerminal).toHaveBeenCalledWith("terminal-live");
    // History to lose: a differing preferred agent asks before replacing it.
    expect(helpPanelState.markConversationStarted).toHaveBeenCalledWith(0);
    // The screen it already drew comes from the host's snapshot.
    await vi.waitFor(() =>
      expect(terminalInstanceService.fetchAndRestore).toHaveBeenCalledWith("terminal-live")
    );
    expect(ctrl.getSnapshot().phase).toBe("live");
    // The conversation never stopped, so there is no resume to announce.
    expect(ctrl.getSnapshot().showResumeBanner).toBe(false);
    ctrl.stop();
  });

  it("stands down an auto-launch on a lane another view holds, without re-arming it", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    ctrl["_hasAutoLaunched"] = true;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "occupied" });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Auto-launch never displaces another view's running assistant (#10699).
    expect(help().provisionSession).not.toHaveBeenCalled();
    expect(ctrl["_hasAutoLaunched"]).toBe(true);
    expect(ctrl.getSnapshot().phase).toBe("idle");
    ctrl.stop();
  });

  it("asks again after the version probe, and shows a lane that came back meanwhile instead of launching over it (#16753)", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    // Nothing runs when the launch first asks; an update restart's resume lands
    // while the version probe is out.
    help().adoptDetachedSession = vi
      .fn()
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "adopted", lane });
    panelStoreState.addPanel = commitPane;

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().adoptDetachedSession).toHaveBeenCalledTimes(2);
    expect(window.electron.system.getAgentVersion).toHaveBeenCalled();
    expect(
      vi.mocked(window.electron.system.getAgentVersion).mock.invocationCallOrder[0]
    ).toBeLessThan(vi.mocked(help().adoptDetachedSession).mock.invocationCallOrder[1]!);
    expect(help().provisionSession).not.toHaveBeenCalled();
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      "terminal-live",
      "claude",
      "sess-live"
    );
    ctrl.stop();
  });

  it("stands an auto-launch down when the lane is taken while its version probe is out (#16753)", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    ctrl["_hasAutoLaunched"] = true;
    help().adoptDetachedSession = vi
      .fn()
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "occupied" });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().provisionSession).not.toHaveBeenCalled();
    expect(ctrl["_hasAutoLaunched"]).toBe(true);
    ctrl.stop();
  });

  it("an explicit launch still replaces a lane another view holds", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "occupied" });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().provisionSession).toHaveBeenCalled();
    ctrl.stop();
  });

  /** An addPanel whose commits settle only when the test says so, in any order. */
  function deferredCommits() {
    const releases: Array<() => void> = [];
    const addPanel = vi.fn(async (args: { existingId: string }) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      panelStoreState.panelsById[args.existingId] = { id: args.existingId };
      return args.existingId;
    });
    return { addPanel, release: (n: number) => releases[n]?.() };
  }

  function adoptAt(ctrl: HelpSessionController, gen: number) {
    ctrl["_launchGen"] = gen;
    return ctrl["_executeLaunch"](
      gen,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );
  }

  it("leaves a pane a newer take-over is still committing when a superseded one unwinds", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "adopted", lane });
    helpPanelState.sessions = {};
    helpPanelState.setTerminal = vi.fn((slot: number, terminalId: string) => {
      helpPanelState.sessions[slot] = { terminalId };
    });
    const commits = deferredCommits();
    panelStoreState.addPanel = commits.addPanel;

    const first = adoptAt(ctrl, 7);
    await vi.waitFor(() => expect(commits.addPanel).toHaveBeenCalledTimes(1));
    const second = adoptAt(ctrl, 8);
    await vi.waitFor(() => expect(commits.addPanel).toHaveBeenCalledTimes(2));

    // The superseded take-over settles while the newer one is still committing.
    commits.release(0);
    await first;
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();

    commits.release(1);
    await second;
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.sessions[0]).toEqual({ terminalId: "terminal-live" });
    ctrl.stop();
  });

  it("removes the pane once, after the last superseded take-over settles", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "adopted", lane });
    helpPanelState.sessions = {};
    const commits = deferredCommits();
    panelStoreState.addPanel = commits.addPanel;

    const first = adoptAt(ctrl, 7);
    await vi.waitFor(() => expect(commits.addPanel).toHaveBeenCalledTimes(1));
    const second = adoptAt(ctrl, 8);
    await vi.waitFor(() => expect(commits.addPanel).toHaveBeenCalledTimes(2));
    // Both superseded, by a launch that takes nothing over (a cancel, say).
    ctrl["_launchGen"] = 9;

    commits.release(1);
    await second;
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    commits.release(0);
    await first;

    // Only this view's pane, and never the host's process.
    expect(panelStoreState.removePanel).toHaveBeenCalledTimes(1);
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("terminal-live", {
      backendAlreadyClosed: true,
    });
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    ctrl.stop();
  });

  it("never provisions over a running assistant another view holds on a restore-only launch", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "occupied" });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().takePendingHibernation).not.toHaveBeenCalled();
    expect(help().provisionSession).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().phase).toBe("idle");
    expect(ctrl.getSnapshot().launchError).toBeNull();
    ctrl.stop();
  });

  it("launches as before when the lane has no running assistant", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "absent" });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, resumeOnly: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Past the take-over, the restore-only flow runs its own claim as it always did.
    expect(help().takePendingHibernation).toHaveBeenCalledWith("p1", 0);
    ctrl.stop();
  });

  it("doesn't ask on a launch that means to replace the assistant", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "adopted", lane });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", replaceExisting: true, seedPrompt: "Explain this project" },
      { id: "p1", path: "/repo" },
      undefined
    );

    expect(help().adoptDetachedSession).not.toHaveBeenCalled();
    expect(help().provisionSession).toHaveBeenCalled();
    ctrl.stop();
  });

  it("leaves the assistant running when the launch is superseded mid-take-over", async () => {
    const ctrl = new HelpSessionController();
    ctrl.start();
    ctrl["_launchGen"] = 7;
    help().adoptDetachedSession = vi.fn().mockResolvedValue({ status: "adopted", lane });
    panelStoreState.addPanel = vi.fn().mockImplementation(async () => {
      ctrl["_launchGen"] = 8;
      return "terminal-live";
    });

    await ctrl["_executeLaunch"](
      7,
      { agentId: "claude", isAutoLaunch: true, preferredAgentLaunch: true },
      { id: "p1", path: "/repo" },
      undefined
    );

    // Only this view's pane goes; the PTY is the host's, never killed from here.
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("terminal-live", {
      backendAlreadyClosed: true,
    });
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    expect(help().provisionSession).not.toHaveBeenCalled();
    ctrl.stop();
  });
});
