// @vitest-environment jsdom
import { render, fireEvent, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Captures the live controller instance's spies so tests can assert on the
// switch path. HelpPanel instantiates exactly one controller per mount.
const { controllerSpies, handleAgentExitedMock, helpPanelState, panelStoreState } = vi.hoisted(
  () => ({
    controllerSpies: {
      selectAgent: vi.fn(),
      newSession: vi.fn(),
    },
    handleAgentExitedMock: vi.fn(),
    helpPanelState: {
      clearDroppedPreferredAgent: vi.fn(),
      setAutoLaunchEnabled: vi.fn(),
      requestFocus: vi.fn(),
      setActiveFigureNumber: vi.fn(),
      addFigure: vi.fn(),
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
      agentSwitchRequest: null as { id: number; agentId: string } | null,
      sessionId: null as string | null,
      introDismissed: true,
      conversationTouched: false,
      hibernateSessions: {} as Record<string, unknown>,
      focusRequest: 0,
      figures: [] as unknown[],
      markConversationStarted: vi.fn(),
      setWidth: vi.fn(),
      setOpen: vi.fn(),
      clearTerminal: vi.fn(),
      setPreferredAgent: vi.fn(),
      clearAgentSwitchRequest: vi.fn(),
      setTerminal: vi.fn(),
      dismissIntro: vi.fn(),
      setHibernateSession: vi.fn(),
      clearHibernateSession: vi.fn(),
    },
    panelStoreState: {
      panelIds: [] as string[],
      panelsById: {} as Record<string, { agentState?: string; cwd?: string; spawnStatus?: string }>,
      removePanel: vi.fn(),
      addPanel: vi.fn().mockResolvedValue(""),
    },
  })
);

const snapshot = {
  showResumeBanner: false,
  tierMismatch: null,
  isApprovingTier: false,
  assistantVersionTooOld: null,
  activeGrants: [],
  revokingGrantKeys: [],
};

// Pass-through dropdown mock (same shape as PanelHeader.test.tsx) — keeps the
// header's lazily-loaded Radix overflow menu (and its actionService import
// chain) out of this suite's module graph.
// Passthrough tooltips: the footer's Radix provider is incidental to these
// suites, and its unmount timers collide with their stubbed globals.
vi.mock("@/hooks/useAgentPresetIdentities", () => ({ useAgentPresetName: () => null }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: unknown }) => children,
  Tooltip: ({ children }: { children: unknown }) => children,
  TooltipTrigger: ({ children }: { children: unknown }) => children,
  TooltipContent: () => null,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  DropdownMenuTrigger: ({ children }: { children?: unknown }) => <>{children as never}</>,
  DropdownMenuContent: ({ children }: { children?: unknown }) => (
    <div data-testid="overflow-menu">{children as never}</div>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children?: unknown;
    onSelect?: (e: Event) => void;
    destructive?: boolean;
  }) => (
    <button type="button" onClick={() => onSelect?.(new Event("select"))}>
      {children as never}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuCheckboxItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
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

vi.mock("@/controllers/HelpSessionController", () => ({
  HelpSessionController: class {
    start = vi.fn();
    stop = vi.fn();
    subscribe = (_cb: () => void) => () => {};
    getSnapshot = () => snapshot;
    syncInputs = vi.fn();
    handleTerminalPanelMissing = vi.fn();
    handleAgentExited = (...args: unknown[]) => handleAgentExitedMock(...args);
    selectAgent = (...args: unknown[]) => controllerSpies.selectAgent(...args);
    newSession = (...args: unknown[]) => controllerSpies.newSession(...args);
    runAnyway = vi.fn();
    dismissResumeBanner = vi.fn();
    dismissTierMismatch = vi.fn();
    approveTierOnce = vi.fn();
    alwaysAllowTier = vi.fn();
  },
}));

vi.mock("@/lib/utils", () => ({ cn: (...args: unknown[]) => args.filter(Boolean).join(" ") }));
vi.mock("@/components/icons/DaintreeIcon", () => ({ DaintreeIcon: () => null }));
vi.mock("@/components/Panel/TerminalRedrawFlash", () => ({ TerminalRedrawFlash: () => null }));
vi.mock("@/components/Terminal/XtermAdapter", () => ({
  XtermAdapter: () => <div data-testid="xterm-adapter" />,
}));
vi.mock("@/components/Terminal/HybridInputBar", () => ({ HybridInputBar: () => null }));
vi.mock("@/components/Terminal/MissingCliGate", () => ({ MissingCliGate: () => null }));
vi.mock("@/components/Terminal/terminalFocus", async (importOriginal) => {
  // Keep the real `getTerminalFocusTarget` — the reveal effect resolves the
  // remembered target through it, and a hand-stubbed copy would drift.
  const actual = await importOriginal<typeof import("@/components/Terminal/terminalFocus")>();
  return { ...actual, shouldShowHybridInputBar: () => false };
});
vi.mock("./HelpIntroBanner", () => ({ HelpIntroBanner: () => null }));
vi.mock("./HelpPanelHeader", () => ({ HelpPanelHeader: () => null }));
vi.mock("./HelpPanelBanners", () => ({ HelpPanelBanners: () => null }));
vi.mock("./HelpPanelVersionGate", () => ({ HelpPanelVersionGate: () => null }));
vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = { focus: vi.fn(), setFocused: vi.fn(), notifyUserInput: vi.fn() };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});
vi.mock("@/clients", () => ({ terminalClient: { submit: vi.fn(), sendKey: vi.fn() } }));
vi.mock("@/components/Plugin/AssistantPluginMenuItems", () => ({
  AssistantPluginMenuItems: () => null,
}));
vi.mock("@shared/config/agentIds", () => ({
  BUILT_IN_AGENT_IDS: ["claude", "codex", "claude-code"] as const,
  isBuiltInAgentId: (v: unknown): v is string =>
    typeof v === "string" && ["claude", "codex", "claude-code"].includes(v),
}));
vi.mock("../../../shared/utils/agentAvailability", () => ({ isAgentInstalled: () => true }));
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn(), getContext: () => ({}) },
}));
vi.mock("@/lib/sidebarToggle", () => ({ suppressSidebarResizes: vi.fn() }));
vi.mock("@/hooks/useEscapeStack", () => ({ useEscapeStack: vi.fn() }));
vi.mock("@/types", () => ({ TerminalRefreshTier: { BACKGROUND: 0, ACTIVE: 1 } }));

vi.mock("@/config/agents", () => ({
  getAgentConfig: (id: string) =>
    ({
      claude: { name: "Claude", icon: () => null },
      codex: { name: "Codex", icon: () => null },
      "claude-code": { name: "Claude Code", icon: () => null },
    })[id],
  getAssistantSupportedAgentIds: () => ["claude", "codex", "claude-code"],
}));

vi.mock("@/store/helpPanelStore", () => {
  const store = (selector?: (s: typeof helpPanelState) => unknown) =>
    selector ? selector(helpPanelState) : helpPanelState;
  store.getState = () => helpPanelState;
  return {
    useHelpPanelStore: store,
    HELP_PANEL_MIN_WIDTH: 320,
    HELP_PANEL_MAX_WIDTH: 800,
    // #12108 selectors. Fixtures stay flat, so these project the same object
    // as the lane and every existing assertion keeps working.
    selectSlot: (s: typeof helpPanelState) => s,
    selectActiveSlot: (s: typeof helpPanelState) => s,
    selectOpenSlots: () => [0],
    selectHasRoomForSession: () => true,
    selectSlotTerminalIds: (s: typeof helpPanelState) => (s.terminalId ? [s.terminalId] : []),
    selectSlotForTerminal: (s: typeof helpPanelState, id: string) =>
      s.terminalId === id && id ? 0 : null,
  };
});

vi.mock("@/store", () => {
  const panelStore = (selector?: (s: typeof panelStoreState) => unknown) =>
    selector ? selector(panelStoreState) : panelStoreState;
  panelStore.getState = () => panelStoreState;

  const cliState = {
    availability: { claude: "ready", codex: "ready", "claude-code": "ready" } as Record<
      string,
      string
    >,
    isInitialized: true,
    hasRealData: true,
    details: {} as Record<string, unknown>,
  };
  const cliStore = (selector?: (s: typeof cliState) => unknown) =>
    selector ? selector(cliState) : cliState;
  cliStore.getState = () => cliState;

  const projectState = { currentProject: { id: "proj-1", path: "/repo" } };
  const projectStore = (selector?: (s: typeof projectState) => unknown) =>
    selector ? selector(projectState) : projectState;
  projectStore.getState = () => projectState;

  const worktreeState = { activeWorktreeId: null as string | null };
  const worktreeStore = (selector?: (s: typeof worktreeState) => unknown) =>
    selector ? selector(worktreeState) : worktreeState;
  worktreeStore.getState = () => worktreeState;

  const terminalInputState = { hybridInputEnabled: false };
  const terminalInputStore = (selector?: (s: typeof terminalInputState) => unknown) =>
    selector ? selector(terminalInputState) : terminalInputState;
  terminalInputStore.getState = () => terminalInputState;

  return {
    usePanelStore: panelStore,
    useCliAvailabilityStore: cliStore,
    useProjectStore: projectStore,
    useWorktreeSelectionStore: worktreeStore,
    useTerminalInputStore: terminalInputStore,
    getTerminalRefreshTier: () => 0,
  };
});

vi.mock("@/store/macroFocusStore", () => {
  const state = {
    focusedRegion: null as string | null,
    refs: new Map<string, HTMLElement>(),
    setRegionRef: vi.fn(),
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

// The figure rail pulls the real AppDialog (lightbox) into the module graph,
// which drags the @/hooks → panelPersistence chain past this suite's store
// mocks. The rail isn't under test here, so stub it like the other heavy
// children (XtermAdapter, ConfirmDialog) — its own suite is FigureRail.test.tsx.
vi.mock("../FigureRail", () => ({ FigureRail: () => null }));

import { HelpPanel } from "../HelpPanel";
import { __resetHelpSessionControllersForTests } from "@/controllers/helpSessionControllerRegistry";

function resetState() {
  helpPanelState.isOpen = true;
  helpPanelState.terminalId = null;
  helpPanelState.agentId = null;
  helpPanelState.preferredAgentId = null;
  helpPanelState.agentSwitchRequest = null;
  helpPanelState.sessionId = null;
  helpPanelState.introDismissed = true;
  helpPanelState.conversationTouched = false;
  panelStoreState.panelIds = [];
  panelStoreState.panelsById = {};
}

beforeEach(() => {
  // #12108: controllers live in a per-view registry, not component
  // state, so they outlive a render and must be reset between tests.
  __resetHelpSessionControllersForTests();
  vi.clearAllMocks();
  resetState();

  Object.defineProperty(globalThis, "window", {
    value: {
      electron: {
        help: {
          getGlobalAssistantState: () => new Promise(() => {}),
          onGlobalAssistantChanged: () => () => {},
          getPinnedActionContext: vi.fn().mockResolvedValue({}),
        },
      },
    },
    writable: true,
    configurable: true,
  });
});

function bindTerminal(agentId: string, agentState = "idle") {
  helpPanelState.terminalId = "t-1";
  helpPanelState.agentId = agentId;
  panelStoreState.panelIds = ["t-1"];
  panelStoreState.panelsById = { "t-1": { agentState, cwd: "/repo" } };
}

let requestSeq = 0;

// What a Settings pick in this view does: queue a request for the live session.
function pickInSettings(agentId: string) {
  helpPanelState.preferredAgentId = agentId;
  helpPanelState.agentSwitchRequest = { id: ++requestSeq, agentId };
}

describe("HelpPanel agent switch (#8353, #13345)", () => {
  beforeEach(() => {
    helpPanelState.clearAgentSwitchRequest.mockImplementation((id: number) => {
      if (helpPanelState.agentSwitchRequest?.id === id) helpPanelState.agentSwitchRequest = null;
    });
  });

  it("switches immediately when the session is untouched and idle", async () => {
    bindTerminal("codex", "idle");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).toHaveBeenCalledWith("claude-code");
    expect(helpPanelState.agentSwitchRequest).toBeNull();
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });

  it("leaves the live session alone when the host's default changes without a pick here", async () => {
    // An import, or a pick in another window, moves the host's default under
    // every window at once — none of them may replace a session for it.
    bindTerminal("codex", "idle");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      helpPanelState.preferredAgentId = "claude-code";
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });

  it("confirms before switching when the conversation has been touched", async () => {
    bindTerminal("codex", "idle");
    helpPanelState.preferredAgentId = "codex";
    helpPanelState.conversationTouched = true;
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    const dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(document.querySelector('[data-testid="dialog-title"]')?.textContent).toBe(
      "Switch to Claude Code?"
    );

    await act(async () => {
      fireEvent.click(document.querySelector('[data-testid="dialog-confirm"]')!);
    });
    expect(controllerSpies.selectAgent).toHaveBeenCalledWith("claude-code");
    expect(helpPanelState.agentSwitchRequest).toBeNull();
  });

  // The conversation being left is the running agent's: only its store decides
  // whether "Resume a past session…" can bring it back (#14979).
  // `claude-code` stands in for an agent the picker doesn't list: this suite's
  // registry knows it, the picker's union doesn't.
  it.each([
    { from: "claude", to: "claude-code", listed: true },
    { from: "codex", to: "claude-code", listed: true },
    { from: "claude-code", to: "claude", listed: false },
    { from: "claude-code", to: "codex", listed: false },
  ])("says what holds for the conversation $from leaves behind", async ({ from, to, listed }) => {
    bindTerminal(from, "working");
    helpPanelState.preferredAgentId = from;
    const { rerender, getByTestId } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings(to);
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    const description = getByTestId("dialog-description").textContent ?? "";
    expect(description).toMatch(/^The current agent stops /);
    expect(description).not.toMatch(/discard|delet/i);
    expect(/stays in past sessions/.test(description)).toBe(listed);
  });

  it("names the picked agent in the confirm even after the host's default moves on", async () => {
    bindTerminal("codex", "working");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });
    await act(async () => {
      // A push from another window changes the default while the dialog is up.
      helpPanelState.preferredAgentId = "claude";
      rerender(<HelpPanel width={380} />);
    });

    expect(document.querySelector('[data-testid="dialog-title"]')?.textContent).toBe(
      "Switch to Claude Code?"
    );
    await act(async () => {
      fireEvent.click(document.querySelector('[data-testid="dialog-confirm"]')!);
    });
    expect(controllerSpies.selectAgent).toHaveBeenCalledWith("claude-code");
  });

  it("confirms before switching when the agent is in a close-confirm state", async () => {
    bindTerminal("codex", "working");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
  });

  it("does not switch and does not revert the preference when the confirm is cancelled", async () => {
    bindTerminal("codex", "working");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });

    await act(async () => {
      fireEvent.click(document.querySelector('[data-testid="dialog-cancel"]')!);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    expect(helpPanelState.preferredAgentId).toBe("claude-code");
    expect(helpPanelState.agentSwitchRequest).toBeNull();
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });

  it("is a no-op when the picked agent already matches the bound agent", async () => {
    bindTerminal("codex", "idle");
    pickInSettings("codex");

    await act(async () => {
      render(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    expect(helpPanelState.agentSwitchRequest).toBeNull();
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });

  it("switches when the pick was made before the terminal bound", async () => {
    // Pick made while no terminal is bound, then auto-launch binds a
    // different agent — the pick must not be silently consumed (#8353).
    helpPanelState.terminalId = null;
    helpPanelState.agentId = null;
    pickInSettings("claude-code");
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      bindTerminal("codex", "idle");
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).toHaveBeenCalledWith("claude-code");
  });

  it("closes a stale confirm when the pick reverts to the live agent", async () => {
    bindTerminal("codex", "working");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });
    expect(document.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    await act(async () => {
      pickInSettings("codex");
      rerender(<HelpPanel width={380} />);
    });

    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
  });

  it("retargets the confirm when the pick moves to a third agent", async () => {
    bindTerminal("codex", "working");
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });
    await act(async () => {
      pickInSettings("claude");
      rerender(<HelpPanel width={380} />);
    });

    expect(document.querySelector('[data-testid="dialog-title"]')?.textContent).toBe(
      "Switch to Claude?"
    );
    await act(async () => {
      fireEvent.click(document.querySelector('[data-testid="dialog-confirm"]')!);
    });
    expect(controllerSpies.selectAgent).toHaveBeenCalledWith("claude");
    expect(controllerSpies.selectAgent).not.toHaveBeenCalledWith("claude-code");
  });

  it("does not switch when no terminal is bound, and keeps the pick for one", async () => {
    helpPanelState.terminalId = null;
    helpPanelState.agentId = null;
    helpPanelState.preferredAgentId = "codex";
    const { rerender } = render(<HelpPanel width={380} />);

    await act(async () => {
      pickInSettings("claude-code");
      rerender(<HelpPanel width={380} />);
    });

    expect(controllerSpies.selectAgent).not.toHaveBeenCalled();
    expect(helpPanelState.agentSwitchRequest).toMatchObject({ agentId: "claude-code" });
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });
});

// The /exit self-stop (#10989): when the assistant's agent CLI exits inside a
// surviving shell PTY, `agentState` settles on "exited" and HelpPanel calls
// `controller.handleAgentExited(terminalId)` after a debounce so a transient
// mis-detection flap (#10911) that bounces back via `respawn` can't tear down
// a live session. These tests cover the DEBOUNCE itself — fire on settle,
// cancel on flap, cancel on unmount — which the controller tests can't see.
describe("HelpPanel — agent self-exit debounce (/exit, #10989)", () => {
  function setAgentState(state: string): void {
    panelStoreState.panelsById = {
      "t-1": { ...panelStoreState.panelsById["t-1"], agentState: state },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    handleAgentExitedMock.mockClear();

    helpPanelState.isOpen = true;
    helpPanelState.terminalId = "t-1";
    helpPanelState.agentId = "claude";
    helpPanelState.preferredAgentId = null;
    helpPanelState.conversationTouched = false;
    panelStoreState.panelIds = ["t-1"];
    panelStoreState.panelsById = {
      "t-1": { agentState: "working", cwd: "/repo", spawnStatus: "ready" },
    };

    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: {
            getPinnedActionContext: vi.fn().mockResolvedValue({}),
            getGlobalAssistantState: () => new Promise(() => {}),
            onGlobalAssistantChanged: () => () => {},
          },
          app: { onViewRevealed: () => () => {} },
        },
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("calls handleAgentExited once agentState stays 'exited' past the settle window", () => {
    setAgentState("exited");
    render(<HelpPanel width={380} />);

    act(() => {
      vi.advanceTimersByTime(749);
    });
    expect(handleAgentExitedMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(handleAgentExitedMock).toHaveBeenCalledTimes(1);
    expect(handleAgentExitedMock).toHaveBeenCalledWith("t-1");
  });

  it("never fires when a detection flap bounces back to a live state within the window", () => {
    setAgentState("exited");
    const { rerender } = render(<HelpPanel width={380} />);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    // Respawn/mis-detection recovery: the FSM leaves "exited" before settle.
    setAgentState("working");
    rerender(<HelpPanel width={380} />);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(handleAgentExitedMock).not.toHaveBeenCalled();
  });

  it("cancels a pending stop when the panel unmounts mid-debounce", () => {
    setAgentState("exited");
    const { unmount } = render(<HelpPanel width={380} />);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(handleAgentExitedMock).not.toHaveBeenCalled();
  });

  it("arms no timer while the agent is live", () => {
    render(<HelpPanel width={380} />);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(handleAgentExitedMock).not.toHaveBeenCalled();
  });
});
