// @vitest-environment jsdom
import { useState } from "react";
import { render, fireEvent, act, screen, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockDispatch,
  mockNotify,
  mockLogError,
  mockGetFolderPath,
  mockMarkTerminal,
  mockProvisionSession,
  mockRevokeSession,
  mockTakePendingHibernation,
  mockPeekPendingHibernation,
  mockListPastSessions,
  mockDiscardConversation,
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
  mockPeekPendingHibernation: vi.fn().mockResolvedValue(null),
  mockListPastSessions: vi.fn(),
  mockDiscardConversation: vi.fn().mockResolvedValue(undefined),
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
    sessions: {} as Record<number, Record<string, unknown>>,
    // #12108: which lanes the tab strip renders. Stays [0] for every
    // single-lane case; the parallel-lane suite below widens it.
    openSlots: [0] as number[],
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
    details: {} as Record<string, unknown>,
  },
  agentSettingsState: {
    settings: { agents: {} as Record<string, unknown> },
  },
  projectStoreState: {
    currentProject: { id: "proj-default", path: "/repo" } as { id: string; path: string } | null,
  },
  preferencesState: { reduceAnimations: false },
  terminalInputState: { hybridInputEnabled: true } as { hybridInputEnabled: boolean },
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
  DropdownMenuCheckboxItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  // The session picker's lane list: a radio item selects through its group, as Radix's
  // does. One picker renders at a time, so the group hands its handler over a global
  // (a mock factory can't import React to build a context).
  DropdownMenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children?: React.ReactNode;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => {
    (globalThis as { __pickLane?: (value: string) => void }).__pickLane = onValueChange;
    return (
      <div role="group" data-value={value}>
        {children}
      </div>
    );
  },
  DropdownMenuRadioItem: ({
    children,
    value,
    textValue,
  }: {
    children?: React.ReactNode;
    value: string;
    textValue?: string;
  }) => (
    <button
      type="button"
      role="menuitemradio"
      data-value={value}
      data-text-value={textValue}
      onClick={() => (globalThis as { __pickLane?: (value: string) => void }).__pickLane?.(value)}
    >
      {children}
    </button>
  ),
  DropdownMenuMeta: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

// The real primitive drags the keybinding graph in behind these suites' partial
// mocks, so each lane's menu renders inline, its items as plain buttons scoped
// to the lane they belong to.
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenuMeta: ({ children }: { children?: unknown }) => (
    <span aria-hidden="true">{children as never}</span>
  ),
  ContextMenu: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="tab-context-menu">{children}</div>
  ),
  ContextMenuTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="tab-context-menu-content">{children}</div>
  ),
  ContextMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children?: React.ReactNode;
    onSelect?: (e: Event) => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={() => onSelect?.(new Event("select"))}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => null,
  stopContextMenuPropagation: () => {},
}));

/**
 * The control that discards the conversation in the lane on screen and starts a fresh
 * one in the same slot.
 *
 * It used to be a "+" in the header, which sat directly above the strip's own "+" — one
 * of them opened a session and the other threw one away. It is now a named item in the
 * overflow menu, beside the other destructive action, and the tests find it by that name.
 * Scoped to that menu: each tab's own menu carries an item of the same name.
 */
function restartConversationButton(container: HTMLElement): HTMLButtonElement | null {
  const overflow = container.querySelector('[data-testid="overflow-menu"]');
  return (
    Array.from(overflow?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("Clear conversation")
    ) ?? null
  );
}

/** The panel as these suites render it, kept so a lane can be selected and redrawn. */
let currentView: ReturnType<typeof render> | null = null;
function renderPanel() {
  currentView = render(<HelpPanel width={380} />);
  return currentView;
}

/** The session picker's own menu items, rendered inline by the mocked primitives. */
function pickerItem(container: HTMLElement, name: string): HTMLButtonElement | null {
  const strip = container.querySelector("[data-session-strip]");
  return (
    Array.from(strip?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (b) => b.textContent === name
    ) ?? null
  );
}

/** The lanes the picker lists, by the title each is found under. */
function pickerLanes(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[data-session-strip] [role="menuitemradio"]')
  );
}

/**
 * Pick a lane from the picker, then redraw it as the store would have: in this harness
 * the flat fixture IS the lane on screen, so the picked lane's record becomes it.
 */
function selectLane(slot: number) {
  const radio = document.querySelector<HTMLElement>(
    `[data-session-strip] [role="menuitemradio"][data-value="${slot}"]`
  );
  if (!radio) throw new Error(`no lane ${slot} in the picker`);
  fireEvent.click(radio);
  const lane = helpPanelState.sessions[slot];
  if (lane) Object.assign(helpPanelState, lane);
  helpPanelState.activeSlot = slot;
  currentView!.rerender(<HelpPanel width={380} />);
}

/**
 * One lane's action from the picker, or null where it does not offer it. The picker
 * acts on the lane it shows, so a lane in the background is selected first.
 */
function tabMenuItem(container: HTMLElement, slot: number, name: string): HTMLButtonElement | null {
  if (slot !== helpPanelState.activeSlot) selectLane(slot);
  return pickerItem(container, name);
}

vi.mock("@/components/icons/DaintreeIcon", () => ({
  DaintreeIcon: () => null,
}));

// The terminal's own menu (#18451), down to what it hands back: a Clear conversation
// for the run it was opened on. Its rows have their own suite.
vi.mock("../AssistantTerminalContextMenu", () => ({
  AssistantTerminalContextMenu: ({
    terminalId,
    slot,
    onClearConversation,
    children,
  }: {
    terminalId: string;
    slot: number;
    onClearConversation: (slot: number, terminalId: string) => void;
    children?: React.ReactNode;
  }) => (
    <>
      {children}
      <button
        type="button"
        data-testid="terminal-menu-clear"
        onClick={() => onClearConversation(slot, terminalId)}
      />
    </>
  ),
}));

vi.mock("@/components/Panel/TerminalRedrawFlash", () => ({ TerminalRedrawFlash: () => null }));
vi.mock("@/components/Terminal/XtermAdapter", () => ({
  XtermAdapter: () => <div data-testid="xterm-adapter" />,
}));

function ComposerStub({
  terminalId,
  onSend,
  onSendKey,
  disabled,
}: {
  terminalId: string;
  onSend?: (payload: { data: string; trackerData: string; text: string }) => void;
  onSendKey?: (key: string) => void;
  disabled?: boolean;
}) {
  // The terminal this instance was mounted for, which a reused one outlives.
  const [mountedFor] = useState(terminalId);
  return (
    <div
      data-testid="hybrid-input-bar"
      data-terminal-id={terminalId}
      data-mounted-for={mountedFor}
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
  );
}

vi.mock("@/components/Terminal/HybridInputBar", () => ({
  HybridInputBar: ComposerStub,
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

const assistantMenuSubjects = vi.hoisted(() => [] as unknown[]);
vi.mock("@/components/Plugin/AssistantPluginMenuItems", () => ({
  AssistantPluginMenuItems: ({ subject }: { subject: unknown }) => {
    assistantMenuSubjects.push(subject);
    return null;
  },
}));
vi.mock("@shared/config/agentIds", async (importOriginal) => {
  const ids = ["claude", "gemini", "codex"];
  return {
    ...(await importOriginal<typeof import("@shared/config/agentIds")>()),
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
    // The active lane is the flat fixture; a background lane comes from
    // `sessions[slot]`, which only the parallel-lane suite populates.
    selectSlot: (s: typeof helpPanelState, slot: number) =>
      slot === s.activeSlot ? s : ((s.sessions[slot] as typeof s) ?? s),
    selectActiveSlot: (s: typeof helpPanelState) => s,
    selectOpenSlots: (s: typeof helpPanelState) => s.openSlots,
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

// Where the open confirm would hand focus back, kept so a test can ask it.
const confirmFocus = vi.hoisted(() => ({
  restore: null as (() => HTMLElement | null) | null,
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
    restoreFocusTo,
  }: {
    isOpen: boolean;
    title: React.ReactNode;
    description?: React.ReactNode;
    confirmLabel: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onClose?: () => void;
    restoreFocusTo?: () => HTMLElement | null;
  }) => {
    if (isOpen) confirmFocus.restore = restoreFocusTo ?? null;
    return isOpen ? (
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
    ) : null;
  },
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

// Selecting the global assistant renders the lazy GlobalAssistantPane, whose graph
// reaches panelPersistence and this suite's projectClient-less @/clients mock. A
// slow runner resolves that import before the round-trip case ends and fails it.
vi.mock("../GlobalAssistantPane", () => ({ GlobalAssistantPane: () => null }));

import { HelpPanel } from "../HelpPanel";
import { useFocusStore } from "@/store/focusStore";
import {
  __resetHelpSessionControllersForTests,
  acquireHelpSessionController,
} from "@/controllers/helpSessionControllerRegistry";
import { assistantSlotKey } from "@shared/config/assistantSlots";

// The real `app:view-revealed` bridge fans out to every registered listener;
// HelpPanel registers the switch-back recovery effect against it (#10739).
let viewRevealedCbs: Array<() => void> = [];
let viewCachedCbs: Array<() => void> = [];

function resetState() {
  viewRevealedCbs = [];
  viewCachedCbs = [];
  mockPeekPendingHibernation.mockReset();
  mockPeekPendingHibernation.mockResolvedValue(null);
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
  helpPanelState.sessions = {};
  helpPanelState.openSlots = [0];
  helpPanelState.activeSlot = 0;
  helpPanelState.closeSlot = vi.fn();
  helpPanelState.openSlot = vi.fn();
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
  // Read whole and empty: a paused conversation isn't in past sessions unless a test lists it.
  mockListPastSessions.mockReset();
  mockListPastSessions.mockResolvedValue({ sessions: [], unreadable: [], truncated: false });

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
          peekPendingHibernation: mockPeekPendingHibernation,
          listPastSessions: mockListPastSessions,
          discardConversation: mockDiscardConversation,
          restorePendingHibernation: vi.fn().mockResolvedValue(false),
          getPinnedActionContext: vi.fn().mockResolvedValue({}),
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
          onViewCached: (cb: () => void) => {
            viewCachedCbs.push(cb);
            return () => {
              viewCachedCbs = viewCachedCbs.filter((c) => c !== cb);
            };
          },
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

/**
 * Ending a lane's run clears only its resume pointer; a Claude or Codex transcript
 * stays where "Resume a past session…" finds it, so the confirm says so rather than
 * calling it discarded (#14979).
 */
function expectStaysInPastSessions(description: string | null) {
  expect(description).toMatch(/^The (current )?agent stops .+\. .*stays in past sessions\.$/);
  expect(description).not.toMatch(/discard|delet/i);
}

/** An agent the picker doesn't list: its confirm says only what ends. */
function expectNoPastSessionsNote(description: string | null) {
  expect(description).toMatch(/^The (current )?agent stops /);
  expect(description).not.toMatch(/past session|discard|delet/i);
}

/**
 * Closing a working lane whose conversation can't come back names its agent and the
 * turn it cuts short, then says why it asked (#15385).
 */
function expectWorkingCloseConfirm(description: string | null, agentName: string) {
  expect(description).toMatch(
    new RegExp(
      `^${agentName} is working\\. Closing stops its current turn and closes this session\\. `
    )
  );
  expect(description).toMatch(/can't resume this conversation in Daintree\.$/);
  expect(description).not.toMatch(/discard|delet/i);
}

describe("HelpPanel — + New session destructive reset", () => {
  function setupBoundTerminal(opts: {
    agentState?: string;
    conversationTouched?: boolean;
    sessionId?: string | null;
  }) {
    projectStoreState.currentProject = { id: "proj-1", path: "/repo" };
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = opts.sessionId ?? "sess-bound";
    helpPanelState.conversationTouched = opts.conversationTouched ?? false;
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        title: "Claude",
        command: "claude",
        location: "dock",
        agentState: opts.agentState ?? "idle",
      },
    };
  }

  it("offers no restart when there is no live terminal to restart", () => {
    helpPanelState.terminalId = null;
    helpPanelState.agentId = null;
    const { container } = renderPanel();
    expect(restartConversationButton(container)).toBeNull();
  });

  it("resets immediately without a confirm when the agent is idle and conversation is untouched", async () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "terminal-fresh" } });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });

    const { container, queryByTestId } = renderPanel();
    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        agentId: "claude",
        requestedId: expect.stringMatching(/^terminal-/),
        activateDockOnCreate: true,
        excludeFromPersistence: true,
        removeOnExit: true,
      }),
      { source: "user" }
    );
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      "terminal-fresh",
      "claude",
      "sess-fresh"
    );
  });

  it("shows the confirm dialog when the agent is working", () => {
    setupBoundTerminal({ agentState: "working", conversationTouched: false });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(restartConversationButton(container)!);

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
    expect(getByTestId("dialog-confirm").textContent).toBe("Clear conversation");
    expectStaysInPastSessions(getByTestId("dialog-description").textContent);
  });

  it("promises no past session for an agent the picker doesn't list", () => {
    setupBoundTerminal({ agentState: "working" });
    helpPanelState.agentId = "gemini";

    const { container, getByTestId } = renderPanel();
    fireEvent.click(restartConversationButton(container)!);

    expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
    expectNoPastSessionsNote(getByTestId("dialog-description").textContent);
  });

  it("shows the confirm dialog when the conversation has been touched", () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: true });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(restartConversationButton(container)!);

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
  });

  it("keeps the session intact when the user cancels the confirm dialog", () => {
    setupBoundTerminal({ agentState: "working" });

    const { container, getByTestId, queryByTestId } = renderPanel();
    fireEvent.click(restartConversationButton(container)!);
    fireEvent.click(getByTestId("dialog-cancel"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(mockRevokeSession).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
  });

  it("runs the destructive teardown and relaunches when the user confirms", async () => {
    setupBoundTerminal({ agentState: "working", conversationTouched: true });
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "terminal-fresh" } });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(restartConversationButton(container)!);
    await act(async () => {
      fireEvent.click(getByTestId("dialog-confirm"));
    });

    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
      0,
      "terminal-fresh",
      "claude",
      "sess-fresh"
    );
  });

  it("reserves the new help-terminal id BEFORE dispatch resolves (race fix for #6951)", async () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });

    let resolveDispatch: (value: unknown) => void = () => {};
    mockDispatch.mockImplementation(() => {
      return new Promise((r) => {
        resolveDispatch = r;
      });
    });

    const { container } = renderPanel();
    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });

    // Pre-set already fired with the same id we passed as requestedId.
    const capturedRequestedId = (
      mockDispatch.mock.calls[0]?.[1] as { requestedId?: string } | undefined
    )?.requestedId;
    expect(capturedRequestedId).toMatch(/^terminal-/);
    expect(helpPanelState.setTerminal).toHaveBeenCalledWith(0, capturedRequestedId, "claude", null);

    await act(async () => {
      resolveDispatch({ ok: true, result: { terminalId: capturedRequestedId! } });
    });
  });

  it("reverts the reserved id when agent.launch dispatch fails (no ghost helpTerminalId)", async () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });
    mockDispatch.mockResolvedValue({ ok: false });

    const { container } = renderPanel();
    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });

    // setTerminal called once (pre-set), then clearTerminal reverted it on !ok.
    // setTerminal must NOT be called again with a session id.
    const setCalls = (helpPanelState.setTerminal as ReturnType<typeof vi.fn>).mock.calls;
    expect(setCalls.length).toBe(1);
    expect(setCalls[0]?.[3]).toBeNull();
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(screen.getByTestId("help-launch-error-banner")).toBeTruthy();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it("reverts the reserved id when provisionHelpSession returns a non-ok outcome", async () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });
    const mcpErr = new Error("MCP server not ready") as Error & { code: string };
    mcpErr.code = "MCP_NOT_READY";
    mockProvisionSession.mockRejectedValueOnce(mcpErr);

    const { container } = renderPanel();
    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });

    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    const setCalls = (helpPanelState.setTerminal as ReturnType<typeof vi.fn>).mock.calls;
    expect(setCalls.length).toBe(1);
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
  });

  it("does NOT wipe the reservation when the cleanup effect re-runs mid-launch", async () => {
    // Regression: without the pendingNewTerminalIdRef guard in the cleanup
    // effect at HelpPanel.tsx:221, a re-render fired while
    // `terminalId === newId` but `panelsById[newId]` is not yet committed
    // would observe `terminalId && !terminal` and call clearTerminal —
    // re-opening the dock-leak gap that #6951 closes. This test wires up a
    // stateful setTerminal/clearTerminal so React actually sees the
    // intermediate state (the standard mocks are vi.fn() and don't mutate).
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });

    helpPanelState.setTerminal = vi
      .fn()
      .mockImplementation((_slot: number, tId: string, aId: string, sId: string | null) => {
        helpPanelState.terminalId = tId;
        helpPanelState.agentId = aId;
        helpPanelState.sessionId = sId;
      });
    helpPanelState.clearTerminal = vi.fn().mockImplementation(() => {
      helpPanelState.terminalId = null;
      helpPanelState.agentId = null;
      helpPanelState.sessionId = null;
    });

    // Hold provisionHelpSession to keep us in the in-flight window.
    let resolveProvision: ((value: unknown) => void) | undefined;
    mockProvisionSession.mockImplementation(
      () =>
        new Promise((r) => {
          resolveProvision = r;
        })
    );

    const { container, rerender } = renderPanel();

    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });

    // We're in the in-flight window. Force a re-render so the cleanup
    // effect re-evaluates: terminalId is the reserved id, panelsById has
    // no entry for it yet. The ref guard must suppress the cleanup.
    await act(async () => {
      rerender(<HelpPanel width={380} />);
    });

    // Exactly one clearTerminal call (the explicit synchronous reset
    // before the pre-set). If the effect had fired, we'd see 2+.
    expect(helpPanelState.clearTerminal).toHaveBeenCalledTimes(1);
    expect(helpPanelState.terminalId).toMatch(/^terminal-/);

    // Drain the pending promise so vitest's act() doesn't warn.
    await act(async () => {
      resolveProvision?.(null);
    });
  });
});

describe("HelpPanel — restarting a paused lane (#14981)", () => {
  // Main captured this lane's conversation and killed its process, so the lane has
  // no terminal and the panel offers Resume. A clean start has to be reachable
  // from here without paying for the resume first.
  function setupPausedLane(capture: { agentId?: string; live?: boolean } = {}) {
    helpPanelState.autoLaunchEnabled = false;
    projectStoreState.currentProject = { id: "proj-1", path: "/repo" };
    mockPeekPendingHibernation.mockResolvedValue({
      agentId: capture.agentId ?? "claude",
      agentSessionId: capture.live ? "" : "abc-123",
      cwd: "/help",
      panelWasOpen: false,
      ...(capture.live ? { live: true } : {}),
    });
  }

  async function renderPaused() {
    const view = renderPanel();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.queryByTestId("help-resume-assistant")).not.toBeNull();
    return view;
  }

  async function flushLaunch() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("offers a restart beside Resume, in the header and in the session picker", async () => {
    setupPausedLane();

    const { container, getByTestId } = await renderPaused();

    expect(getByTestId("help-restart-paused-conversation").textContent).toBe(
      "Start new conversation"
    );
    expect(restartConversationButton(container)).not.toBeNull();
    expect(tabMenuItem(container, 0, "Clear conversation")).not.toBeNull();
    // Stop still needs something running to stop.
    expect(
      Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Stop assistant")
      )
    ).toBeUndefined();
  });

  it("asks first when past sessions don't hold the conversation, and says so", async () => {
    setupPausedLane();

    const { getByTestId, queryByText } = await renderPaused();
    await flushLaunch();
    expect(queryByText("This conversation stays in past sessions")).toBeNull();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(getByTestId("dialog-title").textContent).toBe("Start a new conversation?");
    expect(getByTestId("dialog-confirm").textContent).toBe("Start new conversation");
    expect(getByTestId("dialog-description").textContent).toBe(
      "This session starts a new conversation. The current one wasn't found in past sessions, so it may not be resumable."
    );
    expect(mockDiscardConversation).not.toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
  });

  it("asks without promising past sessions when the listing couldn't be read", async () => {
    setupPausedLane();
    mockListPastSessions.mockRejectedValue(new Error("store unreadable"));

    const { getByTestId, getByText } = await renderPaused();
    await flushLaunch();
    // Settled, not still looking: the fallback title only renders once the lookup answers.
    expect(getByText("Paused conversation")).toBeTruthy();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(getByTestId("dialog-description").textContent).toBe(
      "This session starts a new conversation. Daintree couldn't check whether the current one stays in past sessions."
    );
  });

  it.each([
    ["truncated", { truncated: true, unreadable: [] }, "couldn't check"],
    ["unreadable for this agent", { truncated: false, unreadable: ["claude"] }, "couldn't check"],
    [
      "unreadable only for another agent",
      { truncated: false, unreadable: ["codex"] },
      "wasn't found",
    ],
  ])("reads a listing that is %s as the dialog says", async (_label, listing, expected) => {
    setupPausedLane();
    mockListPastSessions.mockResolvedValue({ sessions: [], ...listing });

    const { getByTestId, getByText } = await renderPaused();
    await flushLaunch();
    expect(getByText("Paused conversation")).toBeTruthy();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(getByTestId("dialog-description").textContent).toContain(expected);
  });

  it("reads a bare-row answer from an older host as unchecked, not as missing", async () => {
    setupPausedLane();
    mockListPastSessions.mockResolvedValue([]);

    const { getByTestId, getByText } = await renderPaused();
    await flushLaunch();
    expect(getByText("Paused conversation")).toBeTruthy();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(getByTestId("dialog-description").textContent).toContain("couldn't check");
  });

  function listClaudeSession(sessionId = "abc-123", updatedAt = Date.now() - 2 * 60 * 60 * 1000) {
    mockListPastSessions.mockResolvedValue({
      sessions: [
        { agentId: "claude", sessionId, title: "Set up a recipe for new worktrees", updatedAt },
      ],
      unreadable: [],
      truncated: false,
    });
    return updatedAt;
  }

  it("never skips the confirm for a lane still running, even with its conversation listed", async () => {
    mockPeekPendingHibernation.mockResolvedValue({
      agentId: "claude",
      agentSessionId: "abc-123",
      cwd: "/help",
      panelWasOpen: false,
      live: true,
    });
    helpPanelState.autoLaunchEnabled = false;
    projectStoreState.currentProject = { id: "proj-1", path: "/repo" };
    listClaudeSession();
    const newSession = vi.spyOn(acquireHelpSessionController(0), "newSession");

    const { getByTestId, queryByText } = await renderPaused();
    await flushLaunch();
    expect(queryByText("This conversation stays in past sessions")).toBeNull();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));
    await flushLaunch();

    expectStaysInPastSessions(getByTestId("dialog-description").textContent);
    expect(newSession).not.toHaveBeenCalled();
  });

  it("has the header's Clear conversation say only what the paused screen established", async () => {
    setupPausedLane();

    const { container, getByTestId } = await renderPaused();
    await flushLaunch();
    fireEvent.click(restartConversationButton(container)!);

    expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
    expect(getByTestId("dialog-description").textContent).toBe(
      "This session starts a new conversation. The current one wasn't found in past sessions, so it may not be resumable."
    );
  });

  it("has the header's Clear conversation promise past sessions once the screen found it", async () => {
    setupPausedLane();
    listClaudeSession();
    const newSession = vi.spyOn(acquireHelpSessionController(0), "newSession");

    const { container, getByTestId } = await renderPaused();
    await flushLaunch();
    fireEvent.click(restartConversationButton(container)!);

    // The menus always ask, but now say what the listing showed.
    expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
    expect(getByTestId("dialog-description").textContent).toMatch(
      /^This session starts a new conversation\. .*stays in past sessions/
    );
    expect(newSession).not.toHaveBeenCalled();
  });

  it("reads past sessions again when the window comes back, and drops a promise it no longer holds", async () => {
    setupPausedLane();
    listClaudeSession();

    const { getByText, queryByText } = await renderPaused();
    await flushLaunch();
    expect(getByText("This conversation stays in past sessions")).toBeTruthy();

    // Archived in the agent's own app while Daintree was in the background.
    mockListPastSessions.mockResolvedValue({ sessions: [], unreadable: [], truncated: false });
    await act(async () => {
      document.defaultView?.dispatchEvent(new Event("focus"));
    });
    await flushLaunch();

    expect(queryByText("This conversation stays in past sessions")).toBeNull();
    expect(getByText("Paused conversation")).toBeTruthy();
  });

  it("tells a running lane with no recorded id that the agent stops and nothing was checked", async () => {
    setupPausedLane({ live: true });

    const { getByTestId } = await renderPaused();
    await flushLaunch();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(mockListPastSessions).not.toHaveBeenCalled();
    expect(getByTestId("dialog-description").textContent).toBe(
      "The agent stops and this session starts a new conversation. Daintree couldn't check whether the current one stays in past sessions."
    );
  });

  it("names the conversation and starts over at once when past sessions hold it", async () => {
    setupPausedLane();
    const updatedAt = listClaudeSession();
    const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

    const { container, getByTestId, getByText, queryByTestId } = await renderPaused();
    await flushLaunch();

    expect(getByText("Set up a recipe for new worktrees")).toBeTruthy();
    expect(container.querySelector("time")?.getAttribute("datetime")).toBe(
      new Date(updatedAt).toISOString()
    );
    expect(getByText("This conversation stays in past sessions")).toBeTruthy();
    expect(getByTestId("help-resume-assistant").textContent).toContain("Resume conversation");
    fireEvent.click(getByTestId("help-restart-paused-conversation"));
    await flushLaunch();

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentId: "claude", replaceExisting: true, vacantOnly: true })
    );
  });

  it.each([
    [
      "slipped out of the listing since",
      { sessions: [], truncated: false, unreadable: [] },
      "wasn't found",
    ],
    ["can't be read again", null, "couldn't check"],
  ] as const)(
    "asks after all when, read again at the click, past sessions %s",
    async (_case, listing, says) => {
      setupPausedLane();
      listClaudeSession();
      const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

      const { getByTestId, getByText } = await renderPaused();
      await flushLaunch();
      expect(getByText("This conversation stays in past sessions")).toBeTruthy();

      // Changed with no focus or visibility change to prompt the screen's re-read.
      if (listing) mockListPastSessions.mockResolvedValue(listing);
      else mockListPastSessions.mockRejectedValue(new Error("store unreadable"));
      const reads = mockListPastSessions.mock.calls.length;
      fireEvent.click(getByTestId("help-restart-paused-conversation"));
      fireEvent.click(getByTestId("help-restart-paused-conversation"));
      await flushLaunch();

      expect(mockListPastSessions.mock.calls.length).toBe(reads + 1);
      expect(getByTestId("dialog-title").textContent).toBe("Start a new conversation?");
      expect(getByTestId("dialog-description").textContent).toContain(says);
      expect(launch).not.toHaveBeenCalled();
    }
  );

  it.each(
    (
      [
        "a round trip to the global assistant",
        "the panel closing",
        "the panel hiding",
        "the view parking for another project",
        "Resume",
        "unmounting",
      ] as const
    ).flatMap((how) => (["found", "missing"] as const).map((answerIs) => [how, answerIs] as const))
  )(
    "drops a start-over's re-read of past sessions after %s, with the answer %s",
    async (how, answerIs) => {
      setupPausedLane();
      listClaudeSession();
      const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

      const view = await renderPaused();
      await flushLaunch();
      const found: unknown = await mockListPastSessions();
      let answer: (value: unknown) => void = () => {};
      mockListPastSessions.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        })
      );
      const reads = mockListPastSessions.mock.calls.length;
      fireEvent.click(view.getByTestId("help-restart-paused-conversation"));
      expect(mockListPastSessions.mock.calls.length).toBe(reads + 1);

      const state = helpPanelState as { globalSelected?: boolean; isOpen: boolean };
      const rerender = () => view.rerender(<HelpPanel width={380} />);
      try {
        if (how === "unmounting") view.unmount();
        else if (how === "Resume") fireEvent.click(view.getByTestId("help-resume-assistant"));
        else if (how === "the panel closing") {
          state.isOpen = false;
          rerender();
        } else if (how === "the view parking for another project") {
          for (const cb of [...viewCachedCbs]) cb();
        } else if (how === "the panel hiding") {
          act(() => {
            useFocusStore.setState({ gestureAssistantHidden: true });
          });
          rerender();
        } else {
          state.globalSelected = true;
          rerender();
          state.globalSelected = false;
          rerender();
        }
        const launches = launch.mock.calls.length;
        await act(async () => {
          answer(answerIs === "found" ? found : { sessions: [], truncated: false, unreadable: [] });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });

        expect(launch.mock.calls.length).toBe(launches);
        if (how !== "unmounting") expect(view.queryByTestId("confirm-dialog")).toBeNull();
      } finally {
        delete state.globalSelected;
        state.isOpen = true;
        useFocusStore.setState({ gestureAssistantHidden: false });
      }
    }
  );

  it("asks instead while a re-read of past sessions is still out", async () => {
    setupPausedLane();
    listClaudeSession();
    const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

    const { getByTestId, getByText } = await renderPaused();
    await flushLaunch();
    expect(getByText("This conversation stays in past sessions")).toBeTruthy();

    mockListPastSessions.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      document.defaultView?.dispatchEvent(new Event("focus"));
    });
    // The last answer stays on screen, but the click doesn't act on it.
    expect(getByText("Set up a recipe for new worktrees")).toBeTruthy();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));

    expect(getByTestId("dialog-title").textContent).toBe("Start a new conversation?");
    expect(getByTestId("dialog-description").textContent).toContain("couldn't check");
    expect(launch).not.toHaveBeenCalled();
  });

  it("never shows another conversation's title for the paused one", async () => {
    setupPausedLane();
    mockListPastSessions.mockResolvedValue({
      sessions: [
        { agentId: "claude", sessionId: "other-456", title: "Another chat", updatedAt: 1 },
        { agentId: "codex", sessionId: "abc-123", title: "Codex chat", updatedAt: 1 },
      ],
      unreadable: [],
      truncated: false,
    });

    const { getByText, queryByText } = await renderPaused();
    await flushLaunch();

    expect(queryByText("Another chat")).toBeNull();
    expect(queryByText("Codex chat")).toBeNull();
    expect(getByText("Paused conversation")).toBeTruthy();
  });

  it("keeps the paused conversation when the confirm is cancelled", async () => {
    setupPausedLane();

    const { getByTestId, queryByTestId } = await renderPaused();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));
    await act(async () => {
      fireEvent.click(getByTestId("dialog-cancel"));
    });

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(mockDiscardConversation).not.toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
  });

  it("starts the captured agent fresh once confirmed, refusing a lane taken since", async () => {
    // Captured on Codex while the default is Claude, with the renderer still holding
    // the capture: a resume, or a launch of the default, would both show up here.
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    cliAvailabilityState.availability = { claude: "ready", codex: "ready" };
    helpPanelState.preferredAgentId = "claude";
    setupPausedLane({ agentId: "codex" });
    helpPanelState.hibernateSessions = {
      [assistantSlotKey("proj-1", 0)]: { sessionId: "abc-123", cwd: "/help", agentId: "codex" },
    };
    mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "terminal-fresh" } });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });

    const { container, getByTestId } = await renderPaused();
    fireEvent.click(restartConversationButton(container)!);
    await act(async () => {
      fireEvent.click(getByTestId("dialog-confirm"));
    });
    await flushLaunch();

    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    // Vacant-only: main refuses the start if another window resumed the lane, so
    // nothing discards it up front; the new session replaces the pointer as it spawns.
    expect(mockDiscardConversation).not.toHaveBeenCalled();
    // Naming the pause it replaces, so main refuses if the lane moved on since.
    expect(mockProvisionSession).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        agentId: "codex",
        slot: 0,
        vacantOnly: true,
        expectKept: { agentId: "codex", agentSessionId: "abc-123" },
      })
    );
    expect(mockDispatch).toHaveBeenCalledWith(
      "agent.launch",
      expect.objectContaining({
        agentId: "codex",
        requestedId: expect.stringMatching(/^terminal-/),
      }),
      { source: "user" }
    );
    expect(helpPanelState.setTerminal).toHaveBeenLastCalledWith(
      0,
      "terminal-fresh",
      "codex",
      "sess-fresh"
    );
    // A fresh start: the captured conversation is neither claimed nor respawned.
    expect(mockTakePendingHibernation).not.toHaveBeenCalled();
    expect(panelStoreState.addPanel).not.toHaveBeenCalled();
    // Restarting is not consent to start on every open (#10699).
    expect(helpPanelState.setAutoLaunchEnabled).not.toHaveBeenCalled();
  });

  it("resumes a stopped pause only into an empty lane, so it can't displace another window's run", async () => {
    setupPausedLane();
    const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

    const { getByTestId } = await renderPaused();
    fireEvent.click(getByTestId("help-resume-assistant"));

    expect(launch).toHaveBeenCalledExactlyOnceWith({
      agentId: "claude",
      replaceExisting: true,
      vacantOnly: true,
      expectKept: { agentId: "claude", agentSessionId: "abc-123" },
    });
  });

  it("takes a running pause over as it is, which needs the lane as it stands", async () => {
    setupPausedLane({ live: true });
    const launch = vi.spyOn(acquireHelpSessionController(0), "launch");

    const { getByTestId } = await renderPaused();
    fireEvent.click(getByTestId("help-resume-assistant"));

    expect(launch).toHaveBeenCalledExactlyOnceWith({ agentId: "claude", replaceExisting: true });
  });

  it("restarts nothing when the lane picked up a terminal while the confirm was open", async () => {
    setupPausedLane();
    const controller = acquireHelpSessionController(0);
    const newSession = vi.spyOn(controller, "newSession");
    const launch = vi.spyOn(controller, "launch");

    const { getByTestId } = await renderPaused();
    fireEvent.click(getByTestId("help-restart-paused-conversation"));
    helpPanelState.terminalId = "term-resumed";
    helpPanelState.agentId = "claude";
    await act(async () => {
      fireEvent.click(getByTestId("dialog-confirm"));
    });

    expect(newSession).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(mockDiscardConversation).not.toHaveBeenCalled();
  });

  it("leaves the conversation alone when main refuses the start because another window took the lane", async () => {
    setupPausedLane();
    listClaudeSession();
    mockProvisionSession.mockRejectedValue(
      new Error("Assistant 1 of this project is already in use; it was left running.")
    );

    const { getByTestId } = await renderPaused();
    await flushLaunch();
    await act(async () => {
      fireEvent.click(getByTestId("help-restart-paused-conversation"));
    });
    await flushLaunch();

    expect(mockProvisionSession).toHaveBeenCalledWith(
      expect.objectContaining({ slot: 0, vacantOnly: true })
    );
    // Nothing was discarded and no agent was spawned over the other window's run.
    expect(mockDiscardConversation).not.toHaveBeenCalled();
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
  });

  it("drops the previous lane's pause the moment another lane is selected", async () => {
    setupPausedLane();
    const unbound = {
      terminalId: null,
      agentId: null,
      sessionId: null,
      conversationTouched: false,
      figures: [],
      activeFigureNumber: null,
    };
    helpPanelState.openSlots = [0, 1];
    helpPanelState.sessions = { 0: { ...unbound }, 1: { ...unbound } };
    const lane0Capture = await mockPeekPendingHibernation();
    // Lane 1's own peek hasn't answered yet.
    mockPeekPendingHibernation.mockImplementation((_workspaceId: string, slot: number) =>
      slot === 0 ? Promise.resolve(lane0Capture) : new Promise(() => {})
    );

    const { container, queryByTestId, rerender } = await renderPaused();
    helpPanelState.activeSlot = 1;
    rerender(<HelpPanel width={380} />);
    await flushLaunch();

    expect(queryByTestId("help-resume-assistant")).toBeNull();
    expect(queryByTestId("help-restart-paused-conversation")).toBeNull();
    expect(restartConversationButton(container)).toBeNull();
    expect(tabMenuItem(container, 1, "Clear conversation")).toBeNull();
  });

  it("offers no restart when the captured agent is no longer installed", async () => {
    // Resume can still take a running process over; a fresh start would launch an
    // agent that isn't there.
    mockGetAssistantSupportedAgentIds.mockReturnValue(["claude", "codex"]);
    cliAvailabilityState.availability = { claude: "ready", codex: "missing" };
    setupPausedLane({ agentId: "codex", live: true });

    const { container, queryByTestId } = await renderPaused();

    expect(queryByTestId("help-restart-paused-conversation")).toBeNull();
    expect(restartConversationButton(container)).toBeNull();
    expect(tabMenuItem(container, 0, "Clear conversation")).toBeNull();
  });
});

describe("HelpPanel — Stop assistant (end session, #10989)", () => {
  function setupBoundTerminal(opts: {
    agentState?: string;
    conversationTouched?: boolean;
    sessionId?: string | null;
  }) {
    projectStoreState.currentProject = { id: "proj-1", path: "/repo" };
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = opts.sessionId ?? "sess-bound";
    helpPanelState.conversationTouched = opts.conversationTouched ?? false;
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        title: "Claude",
        command: "claude",
        location: "dock",
        agentState: opts.agentState ?? "idle",
      },
    };
  }

  // The stop control lives in the header's overflow menu (rendered flat by the
  // dropdown pass-through mock above). Scoped to the overflow container so the
  // confirm dialog's identically-worded "Stop assistant" button never matches.
  function queryStopItem(container: HTMLElement): HTMLButtonElement | null {
    return (
      [
        ...container.querySelectorAll<HTMLButtonElement>("[data-testid='overflow-menu'] button"),
      ].find((b) => b.textContent?.includes("Stop assistant")) ?? null
    );
  }

  it("hides the Stop assistant menu item when there is no live terminal", () => {
    helpPanelState.terminalId = null;
    helpPanelState.agentId = null;
    const { container } = renderPanel();
    expect(queryStopItem(container)).toBeNull();
  });

  it("ends immediately without a confirm and does NOT relaunch when idle and untouched", () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });

    const { container, queryByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);

    expect(queryByTestId("confirm-dialog")).toBeNull();
    // Teardown ran…
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.clearFigures).toHaveBeenCalled();
    // …the persisted hibernate entry is dropped so a stop can't be resumed…
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    // …and, unlike + New session, no fresh agent is launched.
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    expect(helpPanelState.setTerminal).not.toHaveBeenCalled();
    // …and the panel slides out rather than lingering on the empty state (#11833).
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
  });

  it("shows the Stop assistant confirm when the agent is working (no teardown yet)", () => {
    setupBoundTerminal({ agentState: "working", conversationTouched: false });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
    expect(getByTestId("dialog-title").textContent).toBe("Stop assistant?");
    expect(getByTestId("dialog-confirm").textContent).toBe("Stop assistant");
    expectStaysInPastSessions(getByTestId("dialog-description").textContent);
  });

  it("stops an agent the picker doesn't list without promising a past session", () => {
    setupBoundTerminal({ agentState: "working" });
    helpPanelState.agentId = "gemini";

    const { container, getByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);

    expect(getByTestId("dialog-title").textContent).toBe("Stop assistant?");
    expectNoPastSessionsNote(getByTestId("dialog-description").textContent);
  });

  it("shows the confirm when the conversation has been touched even while idle", () => {
    setupBoundTerminal({ agentState: "idle", conversationTouched: true });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);

    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(getByTestId("dialog-title").textContent).toBe("Stop assistant?");
  });

  it("keeps the session intact when the user cancels the confirm", () => {
    setupBoundTerminal({ agentState: "working" });

    const { container, getByTestId, queryByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);
    fireEvent.click(getByTestId("dialog-cancel"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(mockRevokeSession).not.toHaveBeenCalled();
    expect(helpPanelState.clearTerminal).not.toHaveBeenCalled();
  });

  it("tears down and does not relaunch when the user confirms the stop", () => {
    setupBoundTerminal({ agentState: "working", conversationTouched: true });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(queryStopItem(container)!);
    fireEvent.click(getByTestId("dialog-confirm"));

    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-1");
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-bound");
    expect(helpPanelState.clearTerminal).toHaveBeenCalled();
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 0);
    expect(mockDispatch).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
    // The same confirmation gates both the teardown and the slide-out (#11833).
    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
  });

  it("aborts a relaunch in flight so a late-settling dispatch never binds a fresh session", async () => {
    // Regression: user hits Stop while a + New session relaunch is mid-flight.
    // endSession() bumps the launch generation so the superseded _executeLaunch
    // bails at its post-dispatch gen-check instead of binding the fresh session.
    setupBoundTerminal({ agentState: "idle", conversationTouched: false });
    mockProvisionSession.mockResolvedValue({
      sessionId: "sess-fresh",
      sessionPath: "/sessions/fresh",
      token: "tok-fresh",
      tier: "core",
      mcpUrl: null,
      windowId: 1,
    });
    let resolveDispatch: (value: unknown) => void = () => {};
    mockDispatch.mockImplementation(
      () =>
        new Promise((r) => {
          resolveDispatch = r;
        })
    );

    const { container } = renderPanel();
    // Start the relaunch (idle + untouched → immediate, no confirm); dispatch hangs.
    await act(async () => {
      fireEvent.click(restartConversationButton(container)!);
    });
    const reservedId = (mockDispatch.mock.calls[0]?.[1] as { requestedId?: string } | undefined)
      ?.requestedId;
    expect(reservedId).toMatch(/^terminal-/);
    (helpPanelState.setTerminal as ReturnType<typeof vi.fn>).mockClear();

    // Stop the assistant while the relaunch is still provisioning.
    await act(async () => {
      fireEvent.click(queryStopItem(container)!);
    });

    // The hung dispatch finally resolves with the reserved terminal.
    await act(async () => {
      resolveDispatch({ ok: true, result: { terminalId: reservedId } });
    });

    // The superseded launch bailed: it never bound the fresh session and cleaned
    // up the orphaned terminal instead.
    expect(helpPanelState.setTerminal).not.toHaveBeenCalledWith(
      0,
      reservedId,
      "claude",
      "sess-fresh"
    );
    expect(panelStoreState.removePanel).toHaveBeenCalledWith(reservedId);
  });
});

describe("HelpPanel — closing one parallel lane (#12108)", () => {
  // Two live lanes: slot 0 on screen (the flat fixture) and slot 1 behind the
  // tab strip. `sessions` is what the close path and the per-lane state marker
  // read, so both lanes have to appear there.
  function setupTwoLanes(
    opts: {
      frontAgentState?: string;
      backgroundAgentState?: string;
      backgroundTouched?: boolean;
    } = {}
  ) {
    projectStoreState.currentProject = { id: "proj-1", path: "/repo" };
    helpPanelState.terminalId = "term-1";
    helpPanelState.agentId = "claude";
    helpPanelState.sessionId = "sess-front";
    helpPanelState.activeSlot = 0;
    helpPanelState.openSlots = [0, 1];
    helpPanelState.sessions = {
      0: {
        terminalId: "term-1",
        agentId: "claude",
        sessionId: "sess-front",
        conversationTouched: false,
        figures: [],
        activeFigureNumber: null,
      },
      1: {
        terminalId: "term-2",
        agentId: "claude",
        sessionId: "sess-back",
        conversationTouched: opts.backgroundTouched ?? false,
        figures: [],
        activeFigureNumber: null,
      },
    };
    panelStoreState.panelsById = {
      "term-1": {
        id: "term-1",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        title: "Claude",
        command: "claude",
        location: "dock",
        agentState: opts.frontAgentState ?? "idle",
      },
      "term-2": {
        id: "term-2",
        kind: "terminal",
        spawnStatus: "ready",
        cwd: "/help",
        title: "Claude",
        command: "claude",
        location: "dock",
        agentState: opts.backgroundAgentState ?? "idle",
      },
    };
  }

  /** The picker's Close for the lane named `label`, selecting that lane first. */
  function closeButtonFor(container: HTMLElement, label: string): HTMLButtonElement {
    // A lane on its own agent is named "{title} — {agent}"; its row is found by title.
    const title = label.split(" — ")[0];
    const lane = pickerLanes(container).find((r) => r.getAttribute("data-text-value") === title);
    if (!lane) throw new Error(`no close button for ${label}`);
    const slot = Number(lane.getAttribute("data-value"));
    if (slot !== helpPanelState.activeSlot) selectLane(slot);
    const button = pickerItem(container, "Close session");
    if (!button) throw new Error(`no close button for ${label}`);
    return button;
  }

  it("names the picker's plugin rows by the selected lane's workspace, slot and terminal (#18138)", () => {
    setupTwoLanes();
    helpPanelState.sessions[1] = { ...helpPanelState.sessions[1]!, agentId: "codex" };
    assistantMenuSubjects.length = 0;
    renderPanel();
    expect(assistantMenuSubjects.at(-1)).toStrictEqual({
      assistantScope: "project",
      projectId: "proj-1",
      slot: 0,
      terminalId: "term-1",
      agentId: "claude",
    });

    selectLane(1);
    expect(assistantMenuSubjects.at(-1)).toStrictEqual({
      assistantScope: "project",
      projectId: "proj-1",
      slot: 1,
      terminalId: "term-2",
      agentId: "codex",
    });
  });

  it.each([
    ["reserved with no panel yet", undefined],
    ["a spawning placeholder", "spawning"],
    ["a failed spawn", "failed"],
  ] as const)("holds back a lane's terminal id while it is %s (#18138)", (_, spawnStatus) => {
    setupTwoLanes();
    if (spawnStatus === undefined) delete panelStoreState.panelsById["term-2"];
    else
      panelStoreState.panelsById["term-2"] = {
        ...(panelStoreState.panelsById["term-2"] as Record<string, unknown>),
        spawnStatus,
      };
    assistantMenuSubjects.length = 0;
    renderPanel();
    selectLane(1);
    expect(assistantMenuSubjects.at(-1)).toMatchObject({ slot: 1, terminalId: undefined });
  });

  it("gives each session its own composer across a switch and back (#16571)", async () => {
    setupTwoLanes();
    const { findByTestId } = renderPanel();
    const composer = await findByTestId("hybrid-input-bar");
    expect(composer.getAttribute("data-mounted-for")).toBe("term-1");

    selectLane(1);
    const switched = await findByTestId("hybrid-input-bar");
    expect(switched.getAttribute("data-terminal-id")).toBe("term-2");
    expect(switched.getAttribute("data-mounted-for")).toBe("term-2");

    selectLane(0);
    const returned = await findByTestId("hybrid-input-bar");
    expect(returned.getAttribute("data-terminal-id")).toBe("term-1");
    expect(returned.getAttribute("data-mounted-for")).toBe("term-1");
  });

  it("labels lanes by durable slot and names the body after the selected lane", () => {
    // Sparse slots on purpose: lanes 0 and 2 with 1 closed. Position-based labels would
    // read "Session 1 / Session 2" here and rename a live conversation; slot-based ones
    // leave a gap that `openSlot` closes on its own. The strip's own tests build labels
    // themselves, so this is the only place HelpPanel's rule is actually exercised.
    setupTwoLanes();
    helpPanelState.openSlots = [0, 2];
    helpPanelState.sessions = {
      0: helpPanelState.sessions[0]!,
      2: { ...helpPanelState.sessions[1]!, terminalId: "term-3", sessionId: "sess-third" },
    };
    delete helpPanelState.sessions[1];
    panelStoreState.panelsById["term-3"] = {
      ...panelStoreState.panelsById["term-2"]!,
      id: "term-3",
    };

    const { container } = renderPanel();
    expect(pickerLanes(container).map((r) => r.getAttribute("data-text-value"))).toEqual([
      "Session 1",
      "Session 3",
    ]);

    // No tablist anywhere: the body is a region named by the lane the picker shows.
    expect(container.querySelector('[role="tab"], [role="tabpanel"]')).toBeNull();
    const picker = container.querySelector<HTMLElement>("[data-session-picker]")!;
    const region = Array.from(container.querySelectorAll<HTMLElement>('[role="region"]')).find(
      (el) => el.hasAttribute("aria-labelledby")
    )!;
    const label = document.getElementById(region.getAttribute("aria-labelledby")!);
    expect(label?.textContent).toBe("Session 1");
    expect(picker.contains(label)).toBe(true);

    fireEvent.click(pickerLanes(container)[1]!);
    expect(helpPanelState.setActiveSlot).toHaveBeenCalledWith(2);
  });

  it("hands the close and restart confirms back to the picker", () => {
    setupTwoLanes({ frontAgentState: "working" });
    onUnlistedAgent();
    const { container, getByTestId } = renderPanel();
    const picker = container.querySelector<HTMLElement>("[data-session-picker]")!;

    // The picker outlives every lane it closes, cancelled or confirmed.
    fireEvent.click(pickerItem(container, "Close session")!);
    expect(getByTestId("dialog-title").textContent).toBe("Close Session 1?");
    expect(confirmFocus.restore?.()).toBe(picker);
    fireEvent.click(getByTestId("dialog-cancel"));

    fireEvent.click(pickerItem(container, "Clear conversation")!);
    expect(getByTestId("dialog-confirm").textContent).toBe("Clear conversation");
    expect(confirmFocus.restore?.()).toBe(picker);
  });

  it("tears down only the closed lane and leaves the panel open on the survivor", () => {
    setupTwoLanes();
    const survivor = acquireHelpSessionController(0);
    const closing = acquireHelpSessionController(1);

    const { container } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));

    // The closed lane's backend is gone…
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-back");
    expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-2");
    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(1);
    // …its controller was released, so a later acquire mints a fresh one…
    expect(acquireHelpSessionController(1)).not.toBe(closing);
    // …while the surviving lane keeps its running session AND its controller…
    expect(mockRevokeSession).not.toHaveBeenCalledWith("sess-front");
    expect(panelStoreState.removePanel).not.toHaveBeenCalledWith("term-1");
    expect(acquireHelpSessionController(0)).toBe(survivor);
    // …and the sidebar does not slide shut on it (#12108).
    expect(helpPanelState.setOpen).not.toHaveBeenCalledWith(false);
  });

  it("slides the panel out when the last lane closes with nothing bound yet", () => {
    // #13544: the recreated slot 0 gets a fresh, live controller, so leaving the
    // panel open would let a consented auto-launch start a session straight back
    // up — `endSession`'s slide-out never runs for a lane with no terminal.
    helpPanelState.sessions = {
      0: {
        terminalId: null,
        agentId: null,
        sessionId: null,
        conversationTouched: false,
        figures: [],
        activeFigureNumber: null,
      },
    };

    const { container } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 1"));

    expect(helpPanelState.setOpen).toHaveBeenCalledWith(false);
    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(0);
  });

  it("keeps the panel open when an unbound lane closes beside another", () => {
    setupTwoLanes();
    helpPanelState.sessions[1] = {
      ...helpPanelState.sessions[1],
      terminalId: null,
      sessionId: null,
    };

    const { container } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));

    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(1);
    expect(helpPanelState.setOpen).not.toHaveBeenCalledWith(false);
  });

  /** Asserts the last toast offers `label` as the way back, and runs it. */
  function runLastToastAction(title: string, label: string) {
    let onClick: unknown;
    expect(mockNotify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title,
        action: expect.objectContaining({
          label,
          onClick: expect.toSatisfy((fn: unknown) => {
            onClick = fn;
            return typeof fn === "function";
          }),
        }),
      })
    );
    if (typeof onClick === "function") onClick();
  }

  /** Both lanes on an agent "Resume a past session…" can't list. */
  function onUnlistedAgent() {
    helpPanelState.agentId = "gemini";
    helpPanelState.sessions[0]!.agentId = "gemini";
    helpPanelState.sessions[1]!.agentId = "gemini";
  }

  it("closes a working lane at once when Reopen can bring its conversation back", () => {
    // A resumed lane's transcript redraw reads as "working", so gating on it made
    // the same close ask one time and not the next.
    setupTwoLanes({ backgroundAgentState: "working" });
    Object.assign(panelStoreState.panelsById["term-2"]!, { agentSessionId: "conv-back" });

    const { container, queryByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-back");
    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(1);
    // The way back is a toast even while other lanes keep the panel open.
    expect(helpPanelState.setOpen).not.toHaveBeenCalledWith(false);
    runLastToastAction("Session 2 closed", "Reopen");
    expect(mockDispatch).toHaveBeenCalledWith(
      "help.resumePastSession",
      { agentId: "claude", sessionId: "conv-back" },
      { source: "user" }
    );
  });

  it("offers the past-sessions picker for a lane that never learned its conversation id", () => {
    // A fresh Codex lane has no id until a capture, so Reopen couldn't keep its promise.
    setupTwoLanes({ backgroundAgentState: "working" });
    helpPanelState.sessions[1]!.agentId = "codex";

    const { container, queryByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2 — Codex"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    runLastToastAction("Session 2 closed", "Past sessions…");
    expect(mockDispatch).toHaveBeenCalledWith("help.resumePastSession", undefined, {
      source: "user",
    });
  });

  it("offers Reopen for a dormant tab's captured conversation after discarding its pointers", () => {
    setupTwoLanes();
    helpPanelState.sessions[1] = {
      ...helpPanelState.sessions[1]!,
      terminalId: null,
      agentId: null,
      sessionId: null,
    };
    helpPanelState.hibernateSessions = {
      [assistantSlotKey("proj-1", 1)]: {
        sessionId: "conv-dormant",
        cwd: "/help",
        agentId: "claude",
      },
    };

    const { container, queryByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(helpPanelState.clearHibernateSession).toHaveBeenCalledWith("proj-1", 1);
    expect(mockDiscardConversation).toHaveBeenCalledWith("proj-1", 1);
    runLastToastAction("Session 2 closed", "Reopen");
    expect(mockDispatch).toHaveBeenCalledWith(
      "help.resumePastSession",
      { agentId: "claude", sessionId: "conv-dormant" },
      { source: "user" }
    );
  });

  it("toasts the way back when the last lane closes and the panel slides away", () => {
    setupTwoLanes();
    helpPanelState.openSlots = [0];
    delete helpPanelState.sessions[1];
    // The active lane is the flat fixture in this harness.
    helpPanelState.conversationTouched = true;
    Object.assign(panelStoreState.panelsById["term-1"]!, { agentSessionId: "conv-front" });

    const { container } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 1"));

    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(0);
    runLastToastAction("Session 1 closed", "Reopen");
    expect(mockDispatch).toHaveBeenCalledWith(
      "help.resumePastSession",
      { agentId: "claude", sessionId: "conv-front" },
      { source: "user" }
    );
  });

  it("confirms before closing a working lane whose conversation can't come back", () => {
    setupTwoLanes({ backgroundAgentState: "working" });
    onUnlistedAgent();

    const { container, getByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));

    // Nothing torn down until the user answers.
    expect(mockRevokeSession).not.toHaveBeenCalled();
    expect(helpPanelState.closeSlot).not.toHaveBeenCalled();
    expect(getByTestId("dialog-title").textContent).toBe("Close Session 2?");
    expect(getByTestId("dialog-confirm").textContent).toBe("Close session");
    expectWorkingCloseConfirm(getByTestId("dialog-description").textContent, "Gemini");

    fireEvent.click(getByTestId("dialog-confirm"));
    expect(mockRevokeSession).toHaveBeenCalledWith("sess-back");
    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(1);
  });

  it("gates the close on the picked lane's agent, not the one it replaced", () => {
    setupTwoLanes({ backgroundAgentState: "working" });
    helpPanelState.sessions[1]!.agentId = "gemini";

    // Lanes on different agents name theirs in the tab.
    const first = renderPanel();
    fireEvent.click(closeButtonFor(first.container, "Session 2 — Gemini"));
    expectWorkingCloseConfirm(first.getByTestId("dialog-description").textContent, "Gemini");
    first.unmount();

    // And the other way round: an unlisted agent in front, a listed one behind. Lane 1
    // was picked above, so lane 0 goes back in front first.
    Object.assign(helpPanelState, helpPanelState.sessions[0], { activeSlot: 0 });
    helpPanelState.sessions[1]!.agentId = "codex";
    helpPanelState.agentId = "gemini";
    helpPanelState.sessions[0]!.agentId = "gemini";
    const second = renderPanel();
    fireEvent.click(closeButtonFor(second.container, "Session 2 — Codex"));
    expect(second.queryByTestId("confirm-dialog")).toBeNull();
    expect(helpPanelState.closeSlot).toHaveBeenCalledWith(1);
  });

  it("names a lane after the task its agent reports, and falls back to its number otherwise", () => {
    // Lane 1 has set a task title; lane 0 only echoes its identity, which says nothing
    // about the conversation and must not replace the number.
    setupTwoLanes();
    Object.assign(panelStoreState.panelsById["term-1"]!, {
      detectedAgentId: "claude",
      lastObservedTitle: "✳ Claude Code",
    });
    Object.assign(panelStoreState.panelsById["term-2"]!, {
      detectedAgentId: "claude",
      lastObservedTitle: "✳ fix   auth\ntests",
    });

    const { container } = renderPanel();
    expect(pickerLanes(container).map((r) => r.getAttribute("data-text-value"))).toEqual([
      "Session 1",
      "fix auth tests",
    ]);
    // Full titles reach the pointer through the app tooltip, never a native `title`.
    expect(container.querySelector("[data-session-strip] [title]")).toBeNull();
    expect(closeButtonFor(container, "fix auth tests")).toBeTruthy();
  });

  it("keeps the whole of a long task title as the lane's name", () => {
    setupTwoLanes();
    const long = "refactor the assistant session strip so every lane carries a name";
    Object.assign(panelStoreState.panelsById["term-2"]!, {
      detectedAgentId: "claude",
      lastObservedTitle: long,
    });

    const { container } = renderPanel();
    // The picker's list is where a title is read whole, and the trigger names a lane by
    // it once picked; truncation is the trigger's CSS alone.
    expect(pickerLanes(container)[1]!.getAttribute("data-text-value")).toBe(long);
    selectLane(1);
    expect(container.querySelector("[data-session-picker]")!.getAttribute("aria-label")).toBe(long);
  });

  it("drops a lane's task title once its agent exits", () => {
    setupTwoLanes({ backgroundAgentState: "exited" });
    Object.assign(panelStoreState.panelsById["term-2"]!, {
      detectedAgentId: "claude",
      lastObservedTitle: "fix auth tests",
    });

    const { container } = renderPanel();
    expect(pickerLanes(container).map((r) => r.getAttribute("data-text-value"))).toEqual([
      "Session 1",
      "Session 2",
    ]);
  });

  it("names the task in the close confirm, quoted as the entity being closed", () => {
    setupTwoLanes({ backgroundAgentState: "working" });
    onUnlistedAgent();
    Object.assign(panelStoreState.panelsById["term-2"]!, {
      detectedAgentId: "claude",
      lastObservedTitle: "fix auth tests",
    });

    const { container, getByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "fix auth tests"));

    expect(getByTestId("dialog-title").textContent).toBe("Close 'fix auth tests'?");
  });

  it("keeps the lane when the close confirm is cancelled", () => {
    setupTwoLanes({ backgroundAgentState: "working" });
    onUnlistedAgent();

    const { container, getByTestId, queryByTestId } = renderPanel();
    fireEvent.click(closeButtonFor(container, "Session 2"));
    fireEvent.click(getByTestId("dialog-cancel"));

    expect(queryByTestId("confirm-dialog")).toBeNull();
    expect(mockRevokeSession).not.toHaveBeenCalled();
    expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    expect(helpPanelState.closeSlot).not.toHaveBeenCalled();
  });

  describe("restarting a lane from the session picker (#13440)", () => {
    function primeRelaunch() {
      mockDispatch.mockResolvedValue({ ok: true, result: { terminalId: "terminal-fresh" } });
      mockProvisionSession.mockResolvedValue({
        sessionId: "sess-fresh",
        sessionPath: "/sessions/fresh",
        token: "tok-fresh",
        tier: "core",
        mcpUrl: null,
        windowId: 1,
      });
    }

    it("restarts the lane the picker shows, not the one it was showing before", async () => {
      setupTwoLanes();
      primeRelaunch();
      const front = vi.spyOn(acquireHelpSessionController(0), "newSession");
      const back = vi.spyOn(acquireHelpSessionController(1), "newSession");
      const backController = acquireHelpSessionController(1);

      const { container, queryByTestId } = renderPanel();
      // Picked outside the act: its redraw has to land before the item is read.
      const restart = tabMenuItem(container, 1, "Clear conversation")!;
      await act(async () => {
        fireEvent.click(restart);
      });

      // Idle and untouched, so nothing to confirm.
      expect(queryByTestId("confirm-dialog")).toBeNull();
      expect(back).toHaveBeenCalledTimes(1);
      expect(front).not.toHaveBeenCalled();
      // The background lane's conversation is torn down and relaunched into its own slot…
      expect(panelStoreState.removePanel).toHaveBeenCalledWith("term-2");
      expect(mockRevokeSession).toHaveBeenCalledWith("sess-back");
      expect(helpPanelState.setTerminal).toHaveBeenCalledWith(
        1,
        "terminal-fresh",
        "claude",
        "sess-fresh"
      );
      // …while the lane in front is left running.
      expect(panelStoreState.removePanel).not.toHaveBeenCalledWith("term-1");
      expect(mockRevokeSession).not.toHaveBeenCalledWith("sess-front");
      // The lane is restarted in place: still open, reached by picking it, and still run
      // by the same controller.
      expect(helpPanelState.closeSlot).not.toHaveBeenCalled();
      expect(helpPanelState.setActiveSlot).toHaveBeenCalledWith(1);
      expect(acquireHelpSessionController(1)).toBe(backController);
    });

    it("confirms with the overflow item's own wording, gated on THAT lane", async () => {
      setupTwoLanes({ backgroundAgentState: "working" });
      primeRelaunch();
      const front = vi.spyOn(acquireHelpSessionController(0), "newSession");
      const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

      const { container, getByTestId } = renderPanel();
      fireEvent.click(tabMenuItem(container, 1, "Clear conversation")!);

      expect(back).not.toHaveBeenCalled();
      expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
      expect(getByTestId("dialog-confirm").textContent).toBe("Clear conversation");
      expectStaysInPastSessions(getByTestId("dialog-description").textContent);

      await act(async () => {
        fireEvent.click(getByTestId("dialog-confirm"));
      });
      expect(back).toHaveBeenCalledTimes(1);
      expect(front).not.toHaveBeenCalled();
    });

    it.each([
      { front: "claude", back: "gemini", listed: false },
      { front: "gemini", back: "codex", listed: true },
    ])(
      "says what holds for the picked lane's agent ($back), not the one it replaced ($front)",
      ({ front, back, listed }) => {
        setupTwoLanes({ backgroundAgentState: "working" });
        helpPanelState.agentId = front;
        helpPanelState.sessions[0]!.agentId = front;
        helpPanelState.sessions[1]!.agentId = back;

        const { container, getByTestId } = renderPanel();
        fireEvent.click(tabMenuItem(container, 1, "Clear conversation")!);

        expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
        const description = getByTestId("dialog-description").textContent;
        if (listed) expectStaysInPastSessions(description);
        else expectNoPastSessionsNote(description);
      }
    );

    describe("from the terminal's own menu (#18451)", () => {
      it("asks as the header does, and clears the run it was opened on", async () => {
        setupTwoLanes({ frontAgentState: "working" });
        primeRelaunch();
        const front = vi.spyOn(acquireHelpSessionController(0), "newSession");
        const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

        const { getByTestId } = renderPanel();
        fireEvent.click(getByTestId("terminal-menu-clear"));
        expect(front).not.toHaveBeenCalled();
        expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
        expect(getByTestId("dialog-confirm").textContent).toBe("Clear conversation");

        await act(async () => {
          fireEvent.click(getByTestId("dialog-confirm"));
        });
        expect(front).toHaveBeenCalledTimes(1);
        expect(back).not.toHaveBeenCalled();
      });

      it("still clears that run once another lane is in front", async () => {
        setupTwoLanes({ frontAgentState: "working" });
        primeRelaunch();
        const front = vi.spyOn(acquireHelpSessionController(0), "newSession");
        const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

        const { getByTestId } = renderPanel();
        fireEvent.click(getByTestId("terminal-menu-clear"));
        selectLane(1);
        await act(async () => {
          fireEvent.click(getByTestId("dialog-confirm"));
        });
        expect(front).toHaveBeenCalledTimes(1);
        expect(back).not.toHaveBeenCalled();
      });

      it("clears nothing when another run took the lane while the confirm was open", async () => {
        setupTwoLanes({ frontAgentState: "working" });
        const front = vi.spyOn(acquireHelpSessionController(0), "newSession");

        const { getByTestId } = renderPanel();
        fireEvent.click(getByTestId("terminal-menu-clear"));
        helpPanelState.sessions[0]!.terminalId = "term-successor";
        helpPanelState.terminalId = "term-successor";
        await act(async () => {
          fireEvent.click(getByTestId("dialog-confirm"));
        });
        expect(front).not.toHaveBeenCalled();
      });

      it("restarts an idle, untouched run at once, as the header does", async () => {
        setupTwoLanes();
        primeRelaunch();
        const front = vi.spyOn(acquireHelpSessionController(0), "newSession");

        const { getByTestId, queryByTestId } = renderPanel();
        await act(async () => {
          fireEvent.click(getByTestId("terminal-menu-clear"));
        });
        expect(queryByTestId("confirm-dialog")).toBeNull();
        expect(front).toHaveBeenCalledTimes(1);
      });
    });

    it("confirms for a touched background lane even while it is idle and the front is untouched", () => {
      setupTwoLanes({ backgroundTouched: true });
      const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

      const { container, getByTestId } = renderPanel();
      fireEvent.click(tabMenuItem(container, 1, "Clear conversation")!);

      expect(getByTestId("dialog-title").textContent).toBe("Clear this conversation?");
      expect(back).not.toHaveBeenCalled();
      expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    });

    it("restarts an idle background lane without asking while the lane in front is working", async () => {
      setupTwoLanes({ frontAgentState: "working" });
      primeRelaunch();
      const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

      const { container, queryByTestId } = renderPanel();
      // Picked outside the act: its redraw has to land before the item is read.
      const restart = tabMenuItem(container, 1, "Clear conversation")!;
      await act(async () => {
        fireEvent.click(restart);
      });

      expect(queryByTestId("confirm-dialog")).toBeNull();
      expect(back).toHaveBeenCalledTimes(1);
    });

    it("keeps the lane when the restart confirm is cancelled", () => {
      setupTwoLanes({ backgroundAgentState: "working" });
      const back = vi.spyOn(acquireHelpSessionController(1), "newSession");

      const { container, getByTestId, queryByTestId } = renderPanel();
      fireEvent.click(tabMenuItem(container, 1, "Clear conversation")!);
      fireEvent.click(getByTestId("dialog-cancel"));

      expect(queryByTestId("confirm-dialog")).toBeNull();
      expect(back).not.toHaveBeenCalled();
      expect(mockRevokeSession).not.toHaveBeenCalled();
      expect(panelStoreState.removePanel).not.toHaveBeenCalled();
    });

    it.each([
      ["no terminal", { terminalId: null }],
      ["no agent", { agentId: null }],
    ])("offers no restart in a lane with %s, as the overflow item would not", (_, missing) => {
      setupTwoLanes();
      helpPanelState.sessions[1] = { ...helpPanelState.sessions[1]!, ...missing };

      const { container } = renderPanel();

      expect(tabMenuItem(container, 0, "Clear conversation")).not.toBeNull();
      expect(tabMenuItem(container, 1, "Clear conversation")).toBeNull();
      expect(tabMenuItem(container, 1, "Close session")).not.toBeNull();
    });

    it("restarts the lane on screen from the header overflow, whichever slot that is", async () => {
      setupTwoLanes({ backgroundAgentState: "working" });
      // Slot 1 in front: the flat fixture is the active lane in this harness.
      helpPanelState.activeSlot = 1;
      helpPanelState.terminalId = "term-2";
      helpPanelState.sessionId = "sess-back";
      primeRelaunch();
      const front = vi.spyOn(acquireHelpSessionController(1), "newSession");
      const other = vi.spyOn(acquireHelpSessionController(0), "newSession");

      const { container, getByTestId } = renderPanel();
      fireEvent.click(restartConversationButton(container)!);
      await act(async () => {
        fireEvent.click(getByTestId("dialog-confirm"));
      });

      expect(front).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
    });
  });
});
