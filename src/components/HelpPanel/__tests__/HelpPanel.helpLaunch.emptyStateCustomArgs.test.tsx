// @vitest-environment jsdom
import { render, fireEvent, act, screen, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const {
  mockDispatch,
  mockNotify,
  mockLogError,
  mockGetFolderPath,
  mockMarkTerminal,
  mockProvisionSession,
  mockRevokeSession,
  mockTakePendingHibernation,
  mockGetAssistantSupportedAgentIds,
  mockGetHelpAssistantSettings,
  mockGetAgentVersion,
  mockSystemSleepGetMetrics,
  mockSystemSleepOnSuspend,
  mockSystemSleepOnWake,
  systemSleepListeners,
  helpPanelState,
  panelStoreState,
  cliAvailabilityState,
  agentSettingsState,
  projectStoreState,
  preferencesState,
  terminalInputState,
  worktreeSelectionState,
  mockTerminalSubmit,
  mockTerminalSendKey,
  mockNotifyUserInput,
} = vi.hoisted(() => ({
  mockDispatch: vi.fn(),
  mockNotify: vi.fn().mockReturnValue(""),
  mockLogError: vi.fn(),
  mockGetFolderPath: vi.fn(),
  mockMarkTerminal: vi.fn().mockResolvedValue(undefined),
  mockProvisionSession: vi.fn().mockResolvedValue(null),
  mockRevokeSession: vi.fn().mockResolvedValue(undefined),
  mockTakePendingHibernation: vi.fn().mockResolvedValue(null),
  mockGetAssistantSupportedAgentIds: vi.fn(() => ["claude"]),
  mockGetHelpAssistantSettings: vi.fn().mockResolvedValue({
    docSearch: true,
    daintreeControl: true,
    tier: "core" as const,
    bypassPermissions: false,
    auditRetention: 7,
    modelIds: { claude: "", codex: "", gemini: "" },
    customArgs: "",
  }),
  mockGetAgentVersion: vi.fn().mockResolvedValue({
    agentId: "claude",
    installedVersion: null,
    latestVersion: null,
    updateAvailable: false,
    lastChecked: null,
  }),
  mockSystemSleepGetMetrics: vi.fn().mockResolvedValue({
    totalSleepMs: 0,
    sleepPeriods: [],
    isCurrentlySleeping: false,
    currentSleepStart: null,
  }),
  mockSystemSleepOnSuspend: vi.fn(),
  mockSystemSleepOnWake: vi.fn(),
  systemSleepListeners: {
    suspend: [] as Array<() => void>,
    wake: [] as Array<(sleepDurationMs: number) => void>,
  },
  helpPanelState: {
    clearDroppedPreferredAgent: vi.fn(),
    requestFocus: vi.fn(),
    setActiveFigureNumber: vi.fn(),
    setActiveSlot: vi.fn(),
    closeSlot: vi.fn(),
    openSlot: vi.fn(),
    // #12108: the panel reads its lane pointer; the mocked selectors
    // above project this same flat object as that lane.
    activeSlot: 0,
    sessions: {} as Record<number, unknown>,
    isOpen: true,
    width: 380,
    terminalId: null as string | null,
    agentId: null as string | null,
    preferredAgentId: null as string | null,
    // Consent granted by default (#10699) so the existing auto-launch coverage
    // exercises the downstream launch wiring; the consent gate itself is
    // unit-tested in HelpSessionController.test.ts.
    autoLaunchEnabled: true,
    sessionId: null as string | null,
    introDismissed: true,
    conversationTouched: false,
    hibernateSessions: {} as Record<string, { sessionId: string; cwd: string; agentId: string }>,
    figures: [] as unknown[],
    markConversationStarted: vi.fn(),
    setWidth: vi.fn(),
    setOpen: vi.fn(),
    setAutoLaunchEnabled: vi.fn(),
    clearTerminal: vi.fn(),
    setPreferredAgent: vi.fn(),
    setTerminal: vi.fn(),
    dismissIntro: vi.fn(),
    setHibernateSession: vi.fn(),
    clearHibernateSession: vi.fn(),
    addFigure: vi.fn(),
    clearFigures: vi.fn(),
  },
  panelStoreState: {
    panelIds: [] as string[],
    panelsById: {} as Record<string, unknown>,
    removePanel: vi.fn(),
    addPanel: vi.fn().mockResolvedValue(""),
  },
  cliAvailabilityState: {
    availability: { claude: "ready", gemini: "ready", codex: "ready", opencode: "ready" } as Record<
      string,
      string
    >,
    isInitialized: true,
    hasRealData: true,
    error: null as string | null,
    refresh: vi.fn().mockResolvedValue(undefined),
    details: {} as Record<string, unknown>,
  },
  agentSettingsState: {
    settings: { agents: {} as Record<string, unknown> },
  },
  projectStoreState: {
    currentProject: { id: "proj-default", path: "/repo" } as { id: string; path: string } | null,
  },
  preferencesState: { reduceAnimations: false },
  terminalInputState: {
    hybridInputEnabled: true,
    getDraftInput: vi.fn((): string => ""),
    setDraftInput: vi.fn(),
    bumpExternalDraftRevision: vi.fn(),
  } as {
    hybridInputEnabled: boolean;
    getDraftInput: (terminalId: string, projectId?: string) => string;
    setDraftInput: (terminalId: string, value: string, projectId?: string) => void;
    bumpExternalDraftRevision: () => void;
  },
  worktreeSelectionState: {
    activeWorktreeId: null as string | null,
    focusedWorktreeId: null as string | null,
    selectWorktree: vi.fn(),
  },
  mockTerminalSubmit: vi.fn(),
  mockTerminalSendKey: vi.fn(),
  mockNotifyUserInput: vi.fn(),
}));

// Passthrough tooltips: the footer's Radix provider is incidental to these
// suites, and its unmount timers collide with their stubbed globals.
vi.mock("@/hooks/useAgentPresetIdentities", () => ({ useAgentPresetName: () => null }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: unknown }) => children,
  Tooltip: ({ children }: { children: unknown }) => children,
  TooltipTrigger: ({ children }: { children: unknown }) => children,
  TooltipContent: () => null,
}));

vi.mock("@/lib/utils", () => ({ cn: (...args: unknown[]) => args.filter(Boolean).join(" ") }));

vi.mock("@/components/ui/button", () => ({
  Button: ({ children, onClick, ...rest }: React.PropsWithChildren<{ onClick?: () => void }>) => (
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
}));

// Pass-through dropdown mock (same shape as PanelHeader.test.tsx) — the header
// hosts Stop/Docs in a lazily-loaded Radix overflow menu; render its items as
// plain buttons so tests can click them without driving Radix.
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="overflow-menu">{children}</div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
    destructive,
  }: {
    children: React.ReactNode;
    onSelect?: (e: Event) => void;
    destructive?: boolean;
  }) => (
    <button
      data-destructive={destructive || undefined}
      onClick={() => onSelect?.(new Event("select"))}
    >
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
  }: {
    children: React.ReactNode;
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <button
      role="menuitemcheckbox"
      aria-checked={checked === true}
      onClick={() => onCheckedChange?.(!checked)}
    >
      {children}
    </button>
  ),
  DropdownMenuRadioGroup: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuRadioItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuMeta: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

// The session tabs' per-lane menu is incidental here, and the real primitive
// drags the keybinding graph in behind these suites' partial mocks.
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenuMeta: ({ children }: { children?: unknown }) => (
    <span aria-hidden="true">{children as never}</span>
  ),
  ContextMenu: ({ children }: { children?: unknown }) => <>{children as never}</>,
  ContextMenuTrigger: ({ children }: { children?: unknown }) => <>{children as never}</>,
  ContextMenuContent: () => null,
  ContextMenuItem: () => null,
  ContextMenuSeparator: () => null,
  stopContextMenuPropagation: () => {},
}));

vi.mock("@/components/icons/DaintreeIcon", () => ({
  DaintreeIcon: () => null,
}));

vi.mock("@/components/Panel/TerminalRedrawFlash", () => ({ TerminalRedrawFlash: () => null }));
vi.mock("@/components/Terminal/XtermAdapter", () => ({
  XtermAdapter: () => <div data-testid="xterm-adapter" />,
}));

vi.mock("@/components/Terminal/HybridInputBar", () => ({
  HybridInputBar: ({
    terminalId,
    onSend,
    onSendKey,
    disabled,
  }: {
    terminalId: string;
    onSend?: (payload: { data: string; trackerData: string; text: string }) => void;
    onSendKey?: (key: string) => void;
    disabled?: boolean;
  }) => (
    <div
      data-testid="hybrid-input-bar"
      data-terminal-id={terminalId}
      data-disabled={disabled ? "true" : "false"}
    >
      <button
        type="button"
        data-testid="hybrid-input-send"
        onClick={() => onSend?.({ data: "hello", trackerData: "hello", text: "hello" })}
      >
        send
      </button>
      <button type="button" data-testid="hybrid-input-key" onClick={() => onSendKey?.("escape")}>
        key
      </button>
    </div>
  ),
}));

vi.mock("@/clients", () => ({
  terminalClient: {
    submit: (...args: unknown[]) => mockTerminalSubmit(...args),
    sendKey: (...args: unknown[]) => mockTerminalSendKey(...args),
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    focus: vi.fn(),
    setFocused: vi.fn(),
    notifyUserInput: (...args: unknown[]) => mockNotifyUserInput(...args),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/components/Terminal/MissingCliGate", () => ({
  MissingCliGate: ({ agentId, onRunAnyway }: { agentId: string; onRunAnyway: () => void }) => (
    <div data-testid="missing-cli-gate" data-agent={agentId}>
      <button type="button" data-testid="run-anyway" onClick={onRunAnyway}>
        Run anyway
      </button>
    </div>
  ),
}));

vi.mock("@/components/Plugin/AssistantPluginMenuItems", () => ({
  AssistantPluginMenuItems: () => null,
}));
vi.mock("@shared/config/agentIds", () => {
  const ids = ["claude", "gemini", "codex"];
  return {
    BUILT_IN_AGENT_IDS: ids,
    isBuiltInAgentId: (value: unknown): value is "claude" | "gemini" | "codex" =>
      typeof value === "string" && ids.includes(value),
  };
});

vi.mock("@/config/agents", () => ({
  AGENT_REGISTRY: {
    claude: { name: "Claude", iconId: "claude", color: "#000", icon: () => null },
    gemini: { name: "Gemini", iconId: "gemini", color: "#000", icon: () => null },
    codex: { name: "Codex", iconId: "codex", color: "#000", icon: () => null },
  },
  getAgentConfig: (id: string) =>
    ({
      claude: {
        name: "Claude",
        icon: () => null,
        models: [],
        assistantMinVersion: "1.0.0",
      },
      gemini: { name: "Gemini", icon: () => null, models: [] },
      codex: { name: "Codex", icon: () => null, models: [] },
    })[id],
  getAssistantSupportedAgentIds: () => mockGetAssistantSupportedAgentIds(),
  getAgentIds: () => ["claude", "gemini", "codex"],
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: (...args: unknown[]) => mockDispatch(...args),
    getContext: () => ({}),
  },
}));

vi.mock("@/lib/notify", () => ({
  notify: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock("@/utils/logger", () => ({
  logError: (...args: unknown[]) => mockLogError(...args),
  logWarn: vi.fn(),
}));

vi.mock("@/utils/safeFireAndForget", () => ({
  safeFireAndForget: (promise: Promise<unknown>) => promise,
}));

vi.mock("@/store/helpPanelStore", () => {
  const store = (selector?: (state: typeof helpPanelState) => unknown) =>
    selector ? selector(helpPanelState) : helpPanelState;
  store.getState = () => helpPanelState;
  return {
    useHelpPanelStore: store,
    // #12108 selectors. The fixtures below stay FLAT (terminalId/agentId/…)
    // and these project that same object as the lane, so every existing
    // assertion keeps driving the controller unchanged.
    selectSlot: (s: typeof helpPanelState) => s,
    selectActiveSlot: (s: typeof helpPanelState) => s,
    selectOpenSlots: () => [0],
    selectHasRoomForSession: () => true,
    selectSlotTerminalIds: (s: typeof helpPanelState) => (s.terminalId ? [s.terminalId] : []),
    selectSlotForTerminal: (s: typeof helpPanelState, id: string) =>
      s.terminalId === id && id ? 0 : null,
    HELP_PANEL_MIN_WIDTH: 320,
    HELP_PANEL_MAX_WIDTH: 800,
  };
});

vi.mock("@/store", () => {
  const panelStore = (selector?: (state: typeof panelStoreState) => unknown) =>
    selector ? selector(panelStoreState) : panelStoreState;
  panelStore.getState = () => panelStoreState;

  const cliStore = (selector?: (state: typeof cliAvailabilityState) => unknown) =>
    selector ? selector(cliAvailabilityState) : cliAvailabilityState;
  cliStore.getState = () => cliAvailabilityState;

  const agentSettingsStore = (selector?: (state: typeof agentSettingsState) => unknown) =>
    selector ? selector(agentSettingsState) : agentSettingsState;
  agentSettingsStore.getState = () => agentSettingsState;

  const projectStore = (selector?: (state: typeof projectStoreState) => unknown) =>
    selector ? selector(projectStoreState) : projectStoreState;
  projectStore.getState = () => projectStoreState;

  const preferencesStore = (selector?: (state: typeof preferencesState) => unknown) =>
    selector ? selector(preferencesState) : preferencesState;
  preferencesStore.getState = () => preferencesState;

  const worktreeSelectionStore = (selector?: (state: typeof worktreeSelectionState) => unknown) =>
    selector ? selector(worktreeSelectionState) : worktreeSelectionState;
  worktreeSelectionStore.getState = () => worktreeSelectionState;

  const terminalInputStore = (selector?: (state: typeof terminalInputState) => unknown) =>
    selector ? selector(terminalInputState) : terminalInputState;
  terminalInputStore.getState = () => terminalInputState;

  return {
    usePanelStore: panelStore,
    useCliAvailabilityStore: cliStore,
    useAgentSettingsStore: agentSettingsStore,
    useProjectStore: projectStore,
    usePreferencesStore: preferencesStore,
    useWorktreeSelectionStore: worktreeSelectionStore,
    useTerminalInputStore: terminalInputStore,
    getTerminalRefreshTier: () => 0,
  };
});

vi.mock("@/store/macroFocusStore", () => {
  const state = {
    focusedRegion: null as string | null,
    refs: new Map<string, HTMLElement>(),
    setRegionRef: vi.fn(),
    setVisibility: vi.fn(),
  };
  const store = (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state);
  store.getState = () => state;
  store.setState = (
    partial: Partial<typeof state> | ((s: typeof state) => Partial<typeof state>)
  ) => {
    const next = typeof partial === "function" ? partial(state) : partial;
    Object.assign(state, next);
  };
  return {
    useMacroFocusStore: store,
    // Mirrors the real contract (macroFocusStore.ts:94) closely enough for these
    // suites: the assistant owns focus when its macro region is selected.
    isAssistantFocused: () => state.focusedRegion === "assistant",
  };
});

vi.mock("@/lib/sidebarToggle", () => ({
  suppressSidebarResizes: vi.fn(),
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: ({
    isOpen,
    title,
    description,
    confirmLabel,
    cancelLabel = "Cancel",
    onConfirm,
    onClose,
  }: {
    isOpen: boolean;
    title: React.ReactNode;
    description?: React.ReactNode;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onClose?: () => void;
  }) =>
    isOpen ? (
      <div role="dialog" data-testid="confirm-dialog">
        <h2 data-testid="dialog-title">{title}</h2>
        <p data-testid="dialog-description">{description}</p>
        <button data-testid="dialog-cancel" onClick={onClose}>
          {cancelLabel}
        </button>
        <button data-testid="dialog-confirm" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

vi.mock("@/hooks/useEscapeStack", () => ({
  useEscapeStack: vi.fn(),
}));

vi.mock("@/types", () => ({
  TerminalRefreshTier: { BACKGROUND: 0, ACTIVE: 1 },
}));

// The figure rail pulls the real AppDialog (lightbox) into the module graph,
// which drags the @/hooks → panelPersistence chain past this suite's store
// mocks. The rail isn't under test here, so stub it like the other heavy
// children (XtermAdapter, ConfirmDialog) — its own suite is FigureRail.test.tsx.
vi.mock("../FigureRail", () => ({ FigureRail: () => null }));

import { HelpPanel } from "../HelpPanel";
import { useEscapeStack } from "@/hooks/useEscapeStack";
import {
  __resetHelpSessionControllersForTests,
  acquireHelpSessionController,
} from "@/controllers/helpSessionControllerRegistry";
import { assistantSlotKey } from "@shared/config/assistantSlots";
import { claimedHelpLaneKeys } from "@/lib/helpLaneClaims";

// The real `app:view-revealed` bridge fans out to every registered listener;
// HelpPanel registers the switch-back recovery effect against it (#10739).
let viewRevealedCbs: Array<() => void> = [];

function resetState() {
  viewRevealedCbs = [];
  helpPanelState.isOpen = true;
  helpPanelState.width = 380;
  helpPanelState.terminalId = null;
  helpPanelState.agentId = null;
  helpPanelState.preferredAgentId = null;
  helpPanelState.autoLaunchEnabled = true;
  helpPanelState.sessionId = null;
  helpPanelState.introDismissed = true;
  helpPanelState.conversationTouched = false;
  helpPanelState.hibernateSessions = {};
  helpPanelState.figures = [];
  helpPanelState.markConversationStarted = vi.fn();
  helpPanelState.setTerminal = vi.fn();
  helpPanelState.setOpen = vi.fn();
  helpPanelState.setAutoLaunchEnabled = vi.fn();
  helpPanelState.setWidth = vi.fn();
  helpPanelState.clearTerminal = vi.fn();
  helpPanelState.setPreferredAgent = vi.fn();
  helpPanelState.dismissIntro = vi.fn();
  helpPanelState.setHibernateSession = vi.fn();
  helpPanelState.clearHibernateSession = vi.fn();
  helpPanelState.addFigure = vi.fn();
  helpPanelState.clearFigures = vi.fn();

  panelStoreState.panelIds = [];
  panelStoreState.panelsById = {};
  panelStoreState.removePanel = vi.fn();
  panelStoreState.addPanel = vi.fn().mockResolvedValue("");

  cliAvailabilityState.availability = {
    claude: "ready",
    gemini: "ready",
    codex: "ready",
    opencode: "ready",
  };
  cliAvailabilityState.isInitialized = true;
  cliAvailabilityState.hasRealData = true;
  cliAvailabilityState.error = null;
  cliAvailabilityState.refresh = vi.fn().mockResolvedValue(undefined);
  cliAvailabilityState.details = {};

  agentSettingsState.settings = { agents: {} };

  projectStoreState.currentProject = { id: "proj-default", path: "/repo" };
  preferencesState.reduceAnimations = false;
  terminalInputState.hybridInputEnabled = true;
  worktreeSelectionState.activeWorktreeId = null;
  worktreeSelectionState.focusedWorktreeId = null;
  worktreeSelectionState.selectWorktree = vi.fn();
  mockTerminalSubmit.mockReset();
  mockTerminalSubmit.mockResolvedValue(undefined);
  mockTerminalSendKey.mockReset();
  mockNotifyUserInput.mockReset();
  mockProvisionSession.mockReset();
  mockProvisionSession.mockResolvedValue({
    sessionId: "sess-default",
    sessionPath: "/help",
    token: "tok-default",
    tier: "core",
    mcpUrl: null,
    windowId: 1,
  });
  mockRevokeSession.mockReset();
  mockRevokeSession.mockResolvedValue(undefined);
  mockTakePendingHibernation.mockReset();
  mockTakePendingHibernation.mockResolvedValue(null);
  mockGetAssistantSupportedAgentIds.mockReset();
  mockGetAssistantSupportedAgentIds.mockReturnValue(["claude"]);
  mockGetHelpAssistantSettings.mockReset();
  mockGetHelpAssistantSettings.mockResolvedValue({
    docSearch: true,
    daintreeControl: true,
    tier: "core" as const,
    bypassPermissions: false,
    auditRetention: 7,
    modelIds: { claude: "", codex: "", gemini: "" },
    customArgs: "",
  });
  mockGetAgentVersion.mockReset();
  mockGetAgentVersion.mockResolvedValue({
    agentId: "claude",
    installedVersion: null,
    latestVersion: null,
    updateAvailable: false,
    lastChecked: null,
  });
}

afterEach(() => {
  // Unmount any rendered HelpPanel so its controller's in-flight launch can't
  // leak fire-and-forget state updates into the next test (#8771 added phase
  // patches on the launch success/abandon paths, which surfaced this latent
  // cross-test bleed).
  cleanup();
});

beforeEach(() => {
  // #12108: controllers live in a per-view registry, not component
  // state, so they outlive a render and must be reset between tests.
  __resetHelpSessionControllersForTests();
  vi.clearAllMocks();
  resetState();

  systemSleepListeners.suspend.length = 0;
  systemSleepListeners.wake.length = 0;
  mockSystemSleepGetMetrics.mockReset();
  mockSystemSleepGetMetrics.mockResolvedValue({
    totalSleepMs: 0,
    sleepPeriods: [],
    isCurrentlySleeping: false,
    currentSleepStart: null,
  });
  mockSystemSleepOnSuspend.mockReset();
  mockSystemSleepOnSuspend.mockImplementation((cb: () => void) => {
    systemSleepListeners.suspend.push(cb);
    return () => {
      const idx = systemSleepListeners.suspend.indexOf(cb);
      if (idx >= 0) systemSleepListeners.suspend.splice(idx, 1);
    };
  });
  mockSystemSleepOnWake.mockReset();
  mockSystemSleepOnWake.mockImplementation((cb: (sleepDurationMs: number) => void) => {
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
          getGlobalAssistantState: () => new Promise(() => {}),
          onGlobalAssistantChanged: () => () => {},
          getFolderPath: mockGetFolderPath,
          markTerminal: mockMarkTerminal,
          provisionSession: mockProvisionSession,
          revokeSession: mockRevokeSession,
          takePendingHibernation: mockTakePendingHibernation,
          restorePendingHibernation: vi.fn().mockResolvedValue(false),
          getPinnedActionContext: vi.fn().mockResolvedValue({}),
          getStarterPrompts: vi.fn().mockResolvedValue([]),
        },
        helpAssistant: {
          getSettings: mockGetHelpAssistantSettings,
        },
        system: {
          getAgentVersion: mockGetAgentVersion,
        },
        systemSleep: {
          getMetrics: mockSystemSleepGetMetrics,
          onSuspend: mockSystemSleepOnSuspend,
          onWake: mockSystemSleepOnWake,
        },
        mcpServer: {
          getAuditRecords: vi.fn().mockResolvedValue([]),
          onTierNotPermitted: vi.fn(() => () => {}),
          onToolCallStarted: vi.fn(() => () => {}),
          onToolCallSettled: vi.fn(() => () => {}),
          onDisplayImage: vi.fn(() => () => {}),
          onSessionRevoked: vi.fn(() => () => {}),
          onGrantLifecycle: vi.fn(() => () => {}),
          onTurnOutcomeAlert: vi.fn(() => () => {}),
          setSessionTier: vi.fn().mockResolvedValue({ sessionId: "", tier: "core" }),
          resetDenialCounts: vi.fn().mockResolvedValue(undefined),
          issueGrant: vi.fn().mockResolvedValue({
            sessionId: "",
            toolId: "",
            ttlMs: 900_000,
            expiresAt: Date.now() + 900_000,
          }),
        },
        project: {
          getSettings: vi.fn().mockResolvedValue({}),
          saveSettings: vi.fn().mockResolvedValue(undefined),
        },
        app: {
          onViewRevealed: (cb: () => void) => {
            viewRevealedCbs.push(cb);
            return () => {
              viewRevealedCbs = viewRevealedCbs.filter((c) => c !== cb);
            };
          },
        },
      },
    },
    writable: true,
    configurable: true,
  });

  // Default: visibility is "visible"
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

describe("HelpPanel — empty state hero (Daintree-relevant entry points)", () => {
  it("'Start assistant' CTA launches without turning on auto-start, with no auto-launch beforehand (#10699, #14976)", async () => {
    // Consent off: opening the panel must show the CTA and start nothing.
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "cta-term" } });

    render(<HelpPanel width={380} />);

    expect(mockProvisionSession).not.toHaveBeenCalled();

    const cta = await screen.findByTestId("help-start-assistant");
    await act(async () => {
      fireEvent.click(cta);
    });

    // One session, not consent to every later open starting one (#14976).
    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
    expect(mockProvisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "claude" })
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ agentId: "claude" }),
      { source: "user" }
    );
  });

  it("shows auto-start in the panel menu and turns it either way from there (#14976)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    const { rerender } = render(<HelpPanel width={380} />);

    const item = screen.getByRole("menuitemcheckbox", { name: "Start when the panel opens" });
    expect(item.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(item);
    expect(helpPanelState.setAutoLaunchEnabled).toHaveBeenLastCalledWith(true);

    helpPanelState.autoLaunchEnabled = true;
    rerender(<HelpPanel width={380} />);
    const checked = screen.getByRole("menuitemcheckbox", { name: "Start when the panel opens" });
    expect(checked.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checked);
    expect(helpPanelState.setAutoLaunchEnabled).toHaveBeenLastCalledWith(false);
  });

  /** A lane on screen with a live terminal, so New session opens another beside it. */
  function bindFrontLane() {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", spawnStatus: "ready", cwd: "/help" },
    };
  }

  const newSessionItem = () => screen.getByRole("button", { name: "New session" });

  it.each([false, true])(
    "the strip's New session queues the default agent on the new lane itself (auto-start %s, #14976)",
    async (autoLaunchEnabled) => {
      helpPanelState.autoLaunchEnabled = autoLaunchEnabled;
      helpPanelState.preferredAgentId = "claude";
      helpPanelState.openSlot = vi.fn(() => 1);
      cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
      mockGetFolderPath.mockResolvedValue("/help");
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "new-term" } });
      bindFrontLane();

      render(<HelpPanel width={380} />);
      const launchesBefore = mockProvisionSession.mock.calls.length;

      await act(async () => {
        fireEvent.click(newSessionItem());
      });

      // Waiting on the new lane's first input sync, not launched through the lane on
      // screen, and never by turning auto-start on.
      expect(helpPanelState.openSlot).toHaveBeenCalled();
      expect(acquireHelpSessionController(1)["_queuedLaunch"]).toEqual({
        agentId: "claude",
        replaceExisting: true,
      });
      expect(mockProvisionSession.mock.calls.length).toBe(launchesBefore);
      expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
    }
  );

  it("starts the empty lane on screen in place rather than opening another beside it (#16329)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    helpPanelState.openSlot = vi.fn(() => 1);
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "new-term" } });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(mockProvisionSession).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "claude" })
      );
    });
    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
  });

  it("leaves a new lane that holds a captured conversation to offer its own Resume (#14976)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    helpPanelState.openSlot = vi.fn(() => 1);
    helpPanelState.hibernateSessions = {
      [assistantSlotKey("proj-default", 1)]: { sessionId: "s1", cwd: "/help", agentId: "codex" },
    };
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    bindFrontLane();

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).toHaveBeenCalled();
    expect(acquireHelpSessionController(1)["_queuedLaunch"]).toBeNull();
    expect(mockProvisionSession).not.toHaveBeenCalled();
  });

  it("treats a lane holding a captured conversation as taken, before its peek resolves", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    helpPanelState.openSlot = vi.fn(() => 1);
    helpPanelState.hibernateSessions = {
      [assistantSlotKey("proj-default", 0)]: { sessionId: "s0", cwd: "/help", agentId: "claude" },
    };
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    // A second lane, never a fresh start over the conversation waiting to resume.
    expect(helpPanelState.openSlot).toHaveBeenCalled();
    expect(acquireHelpSessionController(0)["_queuedLaunch"]).toBeNull();
  });

  /** Main keeps a conversation (or a running assistant) for each of `lanes`, by slot. */
  function keepLanes(
    lanes: Record<number, { agentId: string; agentSessionId?: string; live?: boolean }>
  ) {
    const help = (window as unknown as { electron: { help: Record<string, unknown> } }).electron
      .help;
    help.listPendingHibernationSlots = vi.fn(async () => Object.keys(lanes).map(Number));
    help.peekPendingHibernation = vi.fn(async (_projectId: string, slot: number) => {
      const lane = lanes[slot];
      return lane
        ? {
            agentId: lane.agentId,
            agentSessionId: lane.agentSessionId ?? `conv-${slot}`,
            cwd: "/help",
            panelWasOpen: false,
            ...(lane.live ? { live: true } : {}),
          }
        : null;
    });
  }

  function setUpStripNewSession() {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    helpPanelState.openSlot = vi.fn((preferred?: number) => preferred ?? 1);
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    bindFrontLane();
    // The front lane is a tab, so a new session can't open in its slot.
    helpPanelState.sessions = { 0: { terminalId: "term-1", agentId: "claude", sessionId: null } };
    onTestFinished(() => {
      helpPanelState.sessions = {};
    });
  }

  it("opens a new session where nothing is kept, past the slots earlier runs used (#16495)", async () => {
    setUpStripNewSession();
    keepLanes({ 1: { agentId: "claude" }, 2: { agentId: "codex" } });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).toHaveBeenCalledWith(3);
    expect(acquireHelpSessionController(3)["_queuedLaunch"]).toEqual({
      agentId: "claude",
      replaceExisting: true,
    });
    expect(acquireHelpSessionController(1)["_queuedLaunch"]).toBeNull();
  });

  it("starts a new conversation over one past sessions keeps when every free slot holds one (#16495)", async () => {
    setUpStripNewSession();
    keepLanes({
      1: { agentId: "claude", live: true },
      2: { agentId: "claude" },
      3: { agentId: "codex" },
      4: { agentId: "claude" },
      5: { agentId: "claude" },
    });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    // Slot 1's assistant is still running, so the lowest it may start over is 2,
    // and it starts there afresh rather than resuming what slot 2 held.
    expect(helpPanelState.openSlot).toHaveBeenCalledWith(2);
    expect(acquireHelpSessionController(2)["_queuedLaunch"]).toEqual({
      agentId: "claude",
      replaceExisting: true,
      requestedId: expect.stringMatching(/^terminal-/),
      checkVersion: true,
      vacantOnly: true,
    });
  });

  it("never starts over a conversation past sessions can't bring back (#16495)", async () => {
    setUpStripNewSession();
    keepLanes({
      1: { agentId: "gemini" },
      2: { agentId: "gemini" },
      3: { agentId: "codex", agentSessionId: "" },
      4: { agentId: "gemini" },
      5: { agentId: "claude", live: true },
    });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    // The tab still opens, launching nothing over what its slot holds.
    expect(helpPanelState.openSlot).toHaveBeenCalledWith(1);
    expect(acquireHelpSessionController(1)["_queuedLaunch"]).toBeNull();
    expect(mockProvisionSession).not.toHaveBeenCalled();
  });

  it("never starts a default that can't resume over a kept conversation (#16495)", async () => {
    setUpStripNewSession();
    helpPanelState.preferredAgentId = "crush";
    cliAvailabilityState.availability = { crush: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["crush"]);
    keepLanes({
      1: { agentId: "claude" },
      2: { agentId: "claude" },
      3: { agentId: "claude" },
      4: { agentId: "claude" },
      5: { agentId: "claude" },
    });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).toHaveBeenCalledWith(1);
    expect(acquireHelpSessionController(1)["_queuedLaunch"]).toBeNull();
  });

  it("opens nothing in a slot a launch in flight has claimed (#16495)", async () => {
    setUpStripNewSession();
    keepLanes({});
    for (const slot of [1, 2, 3, 4, 5]) {
      claimedHelpLaneKeys.add(assistantSlotKey("proj-default", slot));
    }
    onTestFinished(() => claimedHelpLaneKeys.clear());

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).not.toHaveBeenCalled();
  });

  it("opens the tab but launches nothing when main's lanes can't be read (#16495)", async () => {
    setUpStripNewSession();
    keepLanes({});
    const help = (window as unknown as { electron: { help: Record<string, unknown> } }).electron
      .help;
    help.listPendingHibernationSlots = vi.fn(async () => {
      throw new Error("ipc down");
    });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(newSessionItem());
    });

    expect(helpPanelState.openSlot).toHaveBeenCalledWith(1);
    expect(acquireHelpSessionController(1)["_queuedLaunch"]).toBeNull();
  });

  it("first-run starter-prompt chip launches without turning on auto-start (#10699, #14976)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    // No prior agent launches → the first-run starter chips render.
    panelStoreState.panelIds = [];
    panelStoreState.panelsById = {};
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "chip-term" } });

    render(<HelpPanel width={380} />);

    const chip = await screen.findByRole("button", {
      name: /How do I set up a new worktree\?/i,
    });
    await act(async () => {
      fireEvent.click(chip);
    });

    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
    expect(mockProvisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "claude" })
    );
  });

  it("still offers the stock starters to a user who has launched an agent before", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    panelStoreState.panelIds = ["old-term"];
    panelStoreState.panelsById = {
      "old-term": { id: "old-term", kind: "terminal", launchAgentId: "claude", cwd: "/repo" },
    };
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    render(<HelpPanel width={380} />);

    expect(
      await screen.findByRole("button", { name: /How do I set up a new worktree\?/i })
    ).toBeTruthy();
  });

  it("replaces the stock starters with the project's own and launches with exactly that text", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "proj-term" } });
    const getStarterPrompts = vi.fn().mockResolvedValue(["Walk me through the release process"]);
    Object.assign(window.electron.help, { getStarterPrompts });

    render(<HelpPanel width={380} />);

    const chip = await screen.findByRole("button", {
      name: /Walk me through the release process/i,
    });
    expect(getStarterPrompts).toHaveBeenCalledWith("proj-default");
    expect(screen.queryByRole("button", { name: /How do I set up a new worktree\?/i })).toBeNull();

    await act(async () => {
      fireEvent.click(chip);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({ prompt: "Walk me through the release process" }),
      { source: "user" }
    );
  });

  it("shows no starter cards until the project's prompts have loaded", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    let resolvePrompts: (prompts: string[]) => void = () => {};
    Object.assign(window.electron.help, {
      getStarterPrompts: vi.fn(
        () =>
          new Promise<string[]>((resolve) => {
            resolvePrompts = resolve;
          })
      ),
    });

    render(<HelpPanel width={380} />);

    expect(await screen.findByTestId("help-start-assistant")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /How do I set up a new worktree\?/i })).toBeNull();

    await act(async () => {
      resolvePrompts([]);
    });

    expect(
      await screen.findByRole("button", { name: /How do I set up a new worktree\?/i })
    ).toBeTruthy();
  });

  it("drafts a starter into a session that went live after the card rendered, without launching", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = "claude";
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    terminalInputState.getDraftInput = vi.fn(() => "already typed");
    terminalInputState.setDraftInput = vi.fn();
    terminalInputState.bumpExternalDraftRevision = vi.fn();

    render(<HelpPanel width={380} />);
    const chip = await screen.findByRole("button", { name: /How do I set up a new worktree\?/i });

    helpPanelState.terminalId = "live-term";
    await act(async () => {
      fireEvent.click(chip);
    });

    expect(terminalInputState.setDraftInput).toHaveBeenCalledWith(
      "live-term",
      "already typed\nHow do I set up a new worktree?",
      "proj-default"
    );
    expect(terminalInputState.bumpExternalDraftRevision).toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(mockProvisionSession).not.toHaveBeenCalled();
    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
  });

  it("asks which agent runs the assistant, instead of a Start CTA, when several could", () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    render(<HelpPanel width={380} />);

    expect(screen.getByTestId("help-choose-agent-claude")).toBeTruthy();
    expect(screen.getByTestId("help-choose-agent-codex")).toBeTruthy();
    expect(screen.queryByTestId("help-start-assistant")).toBeNull();
    expect(screen.queryByText(/Configure an assistant agent in settings/i)).toBeNull();
    expect(mockProvisionSession).not.toHaveBeenCalled();
  });

  it("stores the chosen agent as the default and starts it, leaving auto-start off (#14976)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "chosen-term" } });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("help-choose-agent-codex"));
    });

    // Launched directly, so it saves the default without queuing a session switch.
    expect(helpPanelState.setPreferredAgent).toHaveBeenCalledWith("codex", {
      switchSession: false,
    });
    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
    expect(mockProvisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "codex" })
    );
  });

  it("starts the chosen agent without another agent's saved model (#12872)", async () => {
    helpPanelState.autoLaunchEnabled = false;
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    mockGetHelpAssistantSettings.mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      modelIds: { claude: "opus", codex: "gpt-6-astra" },
      customArgs: "",
    });
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "chosen-term" } });

    render(<HelpPanel width={380} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId("help-choose-agent-codex"));
    });

    const launch = mockDispatch.mock.calls.find(([id]) => id === "agent.launch");
    expect(launch?.[1]).toMatchObject({
      agentId: "codex",
      agentLaunchFlags: ["--model", "gpt-6-astra"],
    });
  });

  it("names the agents to install when none that can run the assistant is installed", () => {
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = {};
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    render(<HelpPanel width={380} />);

    expect(screen.getByText("Install Claude or Codex to use Daintree Assistant.")).toBeTruthy();
    expect(screen.queryByText(/Configure an assistant agent/i)).toBeNull();
    expect(screen.queryByTestId("help-agent-chooser")).toBeNull();
    expect(screen.queryByTestId("help-start-assistant")).toBeNull();
  });

  it("waits quietly while agent detection runs, instead of sending people to settings (#15233)", () => {
    vi.useFakeTimers();
    try {
      helpPanelState.preferredAgentId = null;
      cliAvailabilityState.hasRealData = false;
      cliAvailabilityState.availability = {};
      mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

      render(<HelpPanel width={380} />);

      expect(screen.queryByText(/Install Claude/)).toBeNull();
      expect(screen.queryByText(/Configure an assistant agent/i)).toBeNull();
      expect(screen.queryByText("Checking installed agents…")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(screen.getByText("Checking installed agents…")).toBeTruthy();
      expect(screen.queryByTestId("help-start-assistant")).toBeNull();
      expect(mockProvisionSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Retry when agent detection failed before it had any answer", async () => {
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.hasRealData = false;
    cliAvailabilityState.error = "Failed to check CLI availability";
    cliAvailabilityState.availability = {};
    // The store records the error and rethrows: the click must not leave that unhandled.
    cliAvailabilityState.refresh = vi.fn().mockRejectedValue(new Error("still failing"));
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    render(<HelpPanel width={380} />);

    expect(screen.getByText("Couldn't check which agents are installed.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    expect(cliAvailabilityState.refresh).toHaveBeenCalledWith(true);
  });

  it("dispatches navigation actions (not agent.launch) when the empty-state links are clicked", async () => {
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "missing", codex: "missing" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    const { findByRole } = render(<HelpPanel width={380} />);

    const settings = await findByRole("button", { name: "Assistant settings" });
    const docs = await findByRole("button", { name: "Daintree Assistant guide" });

    fireEvent.click(settings);
    fireEvent.click(docs);

    expect(mockProvisionSession).not.toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "assistant" },
      { source: "user" }
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://daintree.org/docs/daintree-assistant" },
      { source: "user" }
    );
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
  });

  // Docs moved from a dedicated title-bar icon into the header overflow menu
  // (3-icon header budget); the pass-through dropdown mock renders the item as
  // a plain button labeled "Open docs".
  function queryDocsItem(container: HTMLElement): HTMLButtonElement | null {
    return (
      [
        ...container.querySelectorAll<HTMLButtonElement>("[data-testid='overflow-menu'] button"),
      ].find((b) => b.textContent?.includes("Open docs")) ?? null
    );
  }

  it("dispatches system.openExternal with the assistant docs URL from the overflow docs item", () => {
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    const { container } = render(<HelpPanel width={380} />);

    fireEvent.click(queryDocsItem(container)!);

    expect(mockDispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: "https://daintree.org/docs/daintree-assistant" },
      { source: "user" }
    );
  });

  it("keeps the overflow docs item available while a terminal session is active", () => {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", spawnStatus: "ready", cwd: "/help" },
    };

    const { container } = render(<HelpPanel width={380} />);

    expect(queryDocsItem(container)).not.toBeNull();
  });

  it("does not render a duplicate 'Assistant settings' footer link (empty state)", () => {
    helpPanelState.preferredAgentId = null;
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);

    const { queryAllByRole } = render(<HelpPanel width={380} />);

    const matches = queryAllByRole("button", { name: "Assistant settings" });
    expect(matches.length).toBe(1);
  });

  it("does not render any 'Assistant settings' button when a terminal session is active", () => {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": { id: "term-1", kind: "terminal", spawnStatus: "ready", cwd: "/help" },
    };

    const { queryAllByRole } = render(<HelpPanel width={380} />);

    const matches = queryAllByRole("button", { name: "Assistant settings" });
    expect(matches.length).toBe(0);
  });
});

describe("HelpPanel — customArgs threading", () => {
  it("passes customArgs as agentLaunchFlags in the agent.launch dispatch payload", async () => {
    mockGetHelpAssistantSettings.mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      modelIds: { claude: "", codex: "", gemini: "" },
      customArgs: "--model sonnet --verbose",
    });
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await act(async () => {
      render(<HelpPanel width={380} />);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        agentLaunchFlags: ["--model", "sonnet", "--verbose"],
      }),
      { source: "user" }
    );
  });

  it("does not include agentLaunchFlags when customArgs is empty", async () => {
    mockGetHelpAssistantSettings.mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      modelIds: { claude: "", codex: "", gemini: "" },
      customArgs: "",
    });
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await act(async () => {
      render(<HelpPanel width={380} />);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.not.objectContaining({ agentLaunchFlags: expect.anything() }),
      { source: "user" }
    );
  });

  it("treats whitespace-only customArgs as no flags (no agentLaunchFlags field)", async () => {
    mockGetHelpAssistantSettings.mockResolvedValue({
      docSearch: true,
      daintreeControl: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7,
      modelIds: { claude: "", codex: "", gemini: "" },
      customArgs: "   \t  ",
    });
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await act(async () => {
      render(<HelpPanel width={380} />);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.not.objectContaining({ agentLaunchFlags: expect.anything() }),
      { source: "user" }
    );
  });

  it("falls back to no flags when getSettings rejects", async () => {
    mockGetHelpAssistantSettings.mockRejectedValueOnce(new Error("ipc down"));
    mockGetFolderPath.mockResolvedValue("/help");
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "term-1" } });

    await act(async () => {
      render(<HelpPanel width={380} />);
    });

    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.not.objectContaining({ agentLaunchFlags: expect.anything() }),
      { source: "user" }
    );
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(0, "term-1", "claude", "sess-default");
  });
});

describe("HelpPanel — close hides without tearing down the agent", () => {
  it.each([
    ["working", false],
    ["waiting", true],
  ] as const)(
    "hides the panel without removing the terminal or revoking the session (%s, touched=%s)",
    (state, conversationTouched) => {
      helpPanelState.terminalId = "term-1";
      helpPanelState.agentId = "claude";
      helpPanelState.sessionId = "sess-bound";
      helpPanelState.conversationTouched = conversationTouched;
      panelStoreState.panelsById = {
        "term-1": {
          id: "term-1",
          kind: "terminal",
          spawnStatus: "ready",
          cwd: "/help",
          agentState: state,
        },
      };

      const { container, queryByTestId } = render(<HelpPanel width={380} />);
      fireEvent.click(container.querySelector('button[aria-label="Hide Daintree Assistant"]')!);

      expect(queryByTestId("confirm-dialog")).toBeNull();
      expect(panelStoreState.removePanel).not.toHaveBeenCalled();
      expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
      expect(mockRevokeSession).not.toHaveBeenCalled();
      expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
    }
  );

  it("Escape hides the panel via the same non-destructive path", () => {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        agentState: "working",
      },
    };

    render(<HelpPanel width={380} />);

    const escapeMock = vi.mocked(useEscapeStack);
    // The panel's own close is the enabled registration; the header's overflow
    // menu registers too, disabled until it opens.
    const callback = escapeMock.mock.calls.filter(([enabled]) => enabled).at(-1)?.[1];
    expect(callback).toBeTypeOf("function");

    act(() => {
      callback?.();
    });

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
  });

  it("marks conversation started when agent state leaves idle on mount", () => {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        agentState: "working",
      },
    };

    render(<HelpPanel width={380} />);

    expect(helpPanelState.markConversationStarted).toHaveBeenCalled();
  });

  it("does not mark conversation started when agent state is idle on mount", () => {
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        agentState: "idle",
      },
    };

    render(<HelpPanel width={380} />);

    expect(helpPanelState.markConversationStarted).not.toHaveBeenCalled();
  });

  it("does not mark conversation started after clearTerminal (stale guard)", () => {
    // Simulate: terminal was set but clearTerminal was called before render.
    helpPanelState.terminalId = null;
    helpPanelState.agentId = null;
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        agentState: "working",
      },
    };

    render(<HelpPanel width={380} />);

    expect(helpPanelState.markConversationStarted).not.toHaveBeenCalled();
  });
});
