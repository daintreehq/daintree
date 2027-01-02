// @vitest-environment jsdom
import { render, act, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Regression for #10672: the Daintree Assistant terminal couldn't regain a
// WebGL context when the fleet was in DOM mode (context count at cap). The
// panel only ever called `terminalInstanceService.focus()` (xterm DOM focus),
// never `setFocused()` — the sole service path that pins the WebGL context via
// `webGLManager.pinFocus()`. These tests assert the panel now routes its focus
// state through `setFocused`, and that a closed / hidden / blurred panel never
// claims the pin.

const { setFocusedMock, focusMock, repaintForRevealMock, helpPanelState, panelStoreState } =
  vi.hoisted(() => ({
    setFocusedMock: vi.fn(),
    focusMock: vi.fn(),
    repaintForRevealMock: vi.fn(),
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
      terminalId: "t-1" as string | null,
      agentId: "claude" as string | null,
      preferredAgentId: null as string | null,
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
      setTerminal: vi.fn(),
      dismissIntro: vi.fn(),
      setHibernateSession: vi.fn(),
      clearHibernateSession: vi.fn(),
    },
    panelStoreState: {
      panelIds: ["t-1"] as string[],
      panelsById: {
        "t-1": { agentState: "idle", cwd: "/repo", spawnStatus: "ready" },
      } as Record<string, { agentState?: string; cwd?: string; spawnStatus?: string }>,
      removePanel: vi.fn(),
      addPanel: vi.fn().mockResolvedValue(""),
    },
  }));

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
    handleAgentExited = vi.fn();
    handleViewRevealed = vi.fn();
    selectAgent = vi.fn();
    newSession = vi.fn();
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
  const terminalInstanceService = {
    focus: (...args: unknown[]) => focusMock(...args),
    setFocused: (...args: unknown[]) => setFocusedMock(...args),
    notifyUserInput: vi.fn(),
    repaintForReveal: (...args: unknown[]) => repaintForRevealMock(...args),
  };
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

vi.mock("@/components/ui/ConfirmDialog", () => ({ ConfirmDialog: () => null }));
const { hidePaneTerminal, showPane } = vi.hoisted(() => {
  const showPane = vi.fn();
  return { showPane, hidePaneTerminal: vi.fn(() => showPane) };
});
vi.mock("@/services/terminal/visiblePaneTerminals", () => ({ hidePaneTerminal }));
vi.mock("../FigureRail", () => ({ FigureRail: () => null }));

import { HelpPanel } from "../HelpPanel";
import { __resetHelpSessionControllersForTests } from "@/controllers/helpSessionControllerRegistry";

import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

// The service mock never evaluates the real module, so nothing builds it.
await loadTerminalService();

function getAside(): HTMLElement {
  const aside = document.getElementById("daintree-assistant-panel");
  if (!aside) throw new Error("assistant aside not found");
  return aside;
}

// Only the `setFocused(id, true)` calls — pin acquisition — matter for the bug.
function pinCalls(): unknown[][] {
  return setFocusedMock.mock.calls.filter((c) => c[1] === true);
}

beforeEach(() => {
  // #12108: controllers live in a per-view registry, not component
  // state, so they outlive a render and must be reset between tests.
  __resetHelpSessionControllersForTests();
  setFocusedMock.mockClear();
  focusMock.mockClear();

  helpPanelState.isOpen = true;
  helpPanelState.terminalId = "t-1";
  helpPanelState.agentId = "claude";
  helpPanelState.preferredAgentId = null;
  helpPanelState.conversationTouched = false;
  panelStoreState.panelIds = ["t-1"];
  panelStoreState.panelsById = {
    "t-1": { agentState: "idle", cwd: "/repo", spawnStatus: "ready" },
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

describe("HelpPanel — its pane, as Canopy's sizing sees it (#16737)", () => {
  it("hides its terminal from the pane report while hidden or closed, and shows it again", () => {
    hidePaneTerminal.mockClear();
    showPane.mockClear();
    const { rerender } = render(<HelpPanel width={380} />);
    expect(hidePaneTerminal).not.toHaveBeenCalled();

    rerender(<HelpPanel width={0} isVisible={false} />);
    expect(hidePaneTerminal.mock.calls).toEqual([["t-1"]]);
    expect(showPane).not.toHaveBeenCalled();

    rerender(<HelpPanel width={380} />);
    expect(showPane).toHaveBeenCalledTimes(1);

    helpPanelState.isOpen = false;
    rerender(<HelpPanel width={380} />);
    expect(hidePaneTerminal.mock.calls).toEqual([["t-1"], ["t-1"]]);

    // Another lane's session while hidden: the old one let go, the new one hidden.
    helpPanelState.terminalId = "t-2";
    panelStoreState.panelIds = ["t-2"];
    panelStoreState.panelsById = {
      "t-2": { agentState: "idle", cwd: "/repo", spawnStatus: "ready" },
    };
    rerender(<HelpPanel width={380} />);
    expect(showPane).toHaveBeenCalledTimes(2);
    expect(hidePaneTerminal.mock.calls.at(-1)).toEqual(["t-2"]);
  });
});

describe("HelpPanel — WebGL focus pin wiring (#10672)", () => {
  it("does not pin the assistant terminal while it lacks DOM focus", () => {
    render(<HelpPanel width={380} />);
    // Open + visible but never focused: the panel must not claim the pin.
    expect(pinCalls()).toHaveLength(0);
  });

  it("pins the assistant terminal when DOM focus lands inside the open panel", () => {
    render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(pinCalls()).toContainEqual(["t-1", true]);
  });

  it("releases the pin (setFocused false) when focus leaves the panel", () => {
    render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    setFocusedMock.mockClear();
    act(() => {
      // relatedTarget outside the aside → real blur, not an inside-panel hop.
      fireEvent.blur(getAside(), { relatedTarget: document.body });
    });
    expect(setFocusedMock).toHaveBeenCalledWith("t-1", false);
    expect(pinCalls()).toHaveLength(0);
  });

  it("does not pin a hidden-but-mounted panel even when focused", () => {
    render(<HelpPanel width={0} isVisible={false} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(pinCalls()).toHaveLength(0);
  });

  it("releases the pin when the panel closes", () => {
    const { rerender } = render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(pinCalls()).toContainEqual(["t-1", true]);

    setFocusedMock.mockClear();
    helpPanelState.isOpen = false;
    rerender(<HelpPanel width={380} />);
    expect(setFocusedMock).toHaveBeenCalledWith("t-1", false);
    expect(pinCalls()).toHaveLength(0);
  });

  it("no-ops when there is no assistant terminal", () => {
    helpPanelState.terminalId = null;
    panelStoreState.panelIds = [];
    panelStoreState.panelsById = {};
    render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(setFocusedMock).not.toHaveBeenCalled();
  });

  it("releases the pin when the panel collapses to zero width without a blur", () => {
    // A width collapse can tear down the focused descendant (xterm) without
    // firing a blur — the !isVisible guard must still drop the pin.
    const { rerender } = render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(pinCalls()).toContainEqual(["t-1", true]);

    setFocusedMock.mockClear();
    rerender(<HelpPanel width={0} isVisible={false} />);
    expect(setFocusedMock).toHaveBeenCalledWith("t-1", false);
    expect(pinCalls()).toHaveLength(0);
  });

  it("moves the pin to the new terminal when the assistant terminal id changes", () => {
    const { rerender } = render(<HelpPanel width={380} />);
    act(() => {
      fireEvent.focus(getAside());
    });
    expect(pinCalls()).toContainEqual(["t-1", true]);

    setFocusedMock.mockClear();
    helpPanelState.terminalId = "t-2";
    panelStoreState.panelIds = ["t-2"];
    panelStoreState.panelsById = {
      "t-2": { agentState: "idle", cwd: "/repo", spawnStatus: "ready" },
    };
    rerender(<HelpPanel width={380} />);
    // Cleanup releases the old id, then the rerun pins the new one.
    expect(setFocusedMock).toHaveBeenCalledWith("t-1", false);
    expect(pinCalls()).toContainEqual(["t-2", true]);
  });

  it("keeps the pin across a focus hop between controls inside the panel", () => {
    render(<HelpPanel width={380} />);
    const aside = getAside();
    act(() => {
      fireEvent.focus(aside);
    });
    expect(pinCalls()).toContainEqual(["t-1", true]);

    setFocusedMock.mockClear();
    // Focus moves to a descendant still inside the aside → not a real blur,
    // so hasDomFocus stays true and the pin is neither released nor churned.
    const child = aside.querySelector("*") ?? aside;
    act(() => {
      fireEvent.blur(aside, { relatedTarget: child });
    });
    expect(setFocusedMock).not.toHaveBeenCalledWith("t-1", false);
  });
});

// Regression guard for #10863: the Daintree Assistant must NOT run its own
// reveal-repaint cascade. The project-level reveal sweep
// (`repaintActiveWorktreeTerminals`) already folds the Assistant terminal into
// its targets (#9637) and is the sole owner of the reveal repaint. A second
// per-frame/timed cascade in HelpPanel raced the shared sweep's reconcile
// against live PTY output and corrupted xterm's line-wrap metadata (duplicated /
// garbled output on reveal). This asserts HelpPanel never calls repaintForReveal
// on `app:view-revealed` or on any timed backstop.
describe("HelpPanel — Daintree Assistant reveal (no local repaint cascade, #10863)", () => {
  // rAF mock: drive the bounded reveal poll synchronously per flushed frame.
  const rafQueue = new Map<number, FrameRequestCallback>();
  let rafIdCounter = 0;
  function flushFrame(): void {
    const pending = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of pending) cb(0);
  }

  // The real `onViewRevealed` supports multiple listeners; HelpPanel registers two
  // (the launch-recovery effect and this repaint effect), so the mock must fan out
  // to all of them rather than keep only the last-registered slot.
  let viewRevealedCbs: Array<() => void> = [];

  function setVisibilityState(state: DocumentVisibilityState): void {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    rafQueue.clear();
    rafIdCounter = 0;
    repaintForRevealMock.mockClear();
    viewRevealedCbs = [];

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      const id = ++rafIdCounter;
      rafQueue.set(id, cb);
      return id;
    }) as typeof globalThis.requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number): void => {
      rafQueue.delete(id);
    }) as typeof globalThis.cancelAnimationFrame;

    setVisibilityState("visible");

    Object.defineProperty(globalThis, "window", {
      value: {
        electron: {
          help: {
            getPinnedActionContext: vi.fn().mockResolvedValue({}),
            getGlobalAssistantState: () => new Promise(() => {}),
            onGlobalAssistantChanged: () => () => {},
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
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
    vi.useRealTimers();
  });

  // The reveal poll's tick runs on a frame; flush one frame to let the width-gated
  // repaint land.
  function fireReveal(): void {
    act(() => {
      for (const cb of viewRevealedCbs) cb();
    });
    act(() => flushFrame());
  }

  it("never arms a timed repaint backstop after reveal", () => {
    render(<HelpPanel width={380} />);
    repaintForRevealMock.mockClear();

    fireReveal();
    // Advance well past the old 1s/3s backstop cadence and flush every frame —
    // a reintroduced local cascade would fire here.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    act(() => flushFrame());
    expect(repaintForRevealMock).not.toHaveBeenCalled();
  });
});
