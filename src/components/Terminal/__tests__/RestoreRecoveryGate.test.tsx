// @vitest-environment jsdom
/**
 * The in-pane surface of a pane restore held instead of launching (#12434).
 * Real store, the launch controller swapped for a spy — whether a choice
 * reaches the controller, and what the pane says while it waits, is what is
 * under test here; the launch itself is covered in `restoreRecoveryLaunch.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  type RenderOptions,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useHostConnectionStore } from "@/store/hostConnectionStore";
import { WorktreeStoreContext } from "@/contexts/WorktreeStoreContext";
import { isPtyPanel, type PanelInstance, type PtyPanelData } from "@shared/types/panel";

const findSessions = vi.hoisted(() => vi.fn());
const launchFromRestoreRecovery = vi.hoisted(() => vi.fn());
const resumeAllHeldForHostEnd = vi.hoisted(() => vi.fn());
const bulkOutcomes = vi.hoisted(() => {
  const outcomes = new Map<string, string>();
  const listeners = new Set<() => void>();
  return {
    outcomes,
    get: (panelId: string) => outcomes.get(panelId),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (panelId: string, outcome: string) => {
      outcomes.set(panelId, outcome);
      for (const listener of listeners) listener();
    },
  };
});

const viewObservable = vi.hoisted(() => ({ value: true }));
const remoteWindow = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/useHostPlatform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useHostPlatform")>()),
  isRemoteWindow: () => remoteWindow.value,
}));
vi.mock("@/lib/viewCacheState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/viewCacheState")>()),
  isProjectViewObservable: () => viewObservable.value,
}));

vi.mock("@/clients/codexClient", () => ({
  codexClient: { findSessions },
}));

vi.mock("@/services/terminal/restoreRecoveryLaunch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/terminal/restoreRecoveryLaunch")>()),
  launchFromRestoreRecovery,
  resumeAllHeldForHostEnd,
  getBulkResumeOutcome: bulkOutcomes.get,
  subscribeBulkResumeOutcomes: bulkOutcomes.subscribe,
}));

vi.mock("@/clients", () => ({
  terminalClient: {
    spawn: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn().mockResolvedValue(undefined),
    trash: vi.fn().mockResolvedValue(undefined),
    restore: vi.fn().mockResolvedValue(undefined),
    onData: vi.fn(),
    onExit: vi.fn(),
    onAgentStateChanged: vi.fn(),
  },
  appClient: { setState: vi.fn().mockResolvedValue(undefined) },
  projectClient: {
    getTerminals: vi.fn().mockResolvedValue([]),
    setTerminals: vi.fn().mockResolvedValue(undefined),
    setTabGroups: vi.fn().mockResolvedValue(undefined),
    getSettings: vi.fn().mockResolvedValue({}),
  },
  agentSettingsClient: { get: vi.fn().mockResolvedValue({}) },
  systemClient: { getAppMetrics: vi.fn().mockResolvedValue({ totalMemoryMB: 512 }) },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    cleanup: vi.fn(),
    applyRendererPolicy: vi.fn(),
    onPanelBackgrounded: vi.fn(),
    destroy: vi.fn(),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("../../../store/slices/panelRegistry/persistence", async () => {
  const actual = await vi.importActual<
    typeof import("../../../store/slices/panelRegistry/persistence")
  >("../../../store/slices/panelRegistry/persistence");
  return { ...actual, saveNormalized: vi.fn() };
});

const { usePanelStore } = await import("@/store/panelStore");
const { RestoreRecoveryGate, __resetRestoreRecoveryAutoResumeForTests } =
  await import("../RestoreRecoveryGate");
const { useAgentSettingsStore } = await import("@/store/agentSettingsStore");

function heldPanel(id: string, overrides: Partial<PtyPanelData> = {}): PtyPanelData {
  return {
    id,
    kind: "terminal",
    title: id,
    cwd: "/worktrees/task-a",
    conversationCwd: "/repo",
    worktreeId: "/worktrees/task-a",
    cols: 80,
    rows: 24,
    location: "grid",
    launchAgentId: "codex",
    hasPty: false,
    restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
    ...overrides,
  };
}

function seed(...panels: PanelInstance[]) {
  usePanelStore.setState({
    panelsById: Object.fromEntries(panels.map((p) => [p.id, p])),
    panelIds: panels.map((p) => p.id),
  });
}

function held(id: string): PtyPanelData {
  const panel = usePanelStore.getState().panelsById[id];
  if (!panel || !isPtyPanel(panel)) throw new Error(`${id} is not a terminal pane`);
  return panel;
}

// The app root supplies the TooltipProvider.
function render(ui: ReactElement, options?: Omit<RenderOptions, "queries">) {
  return rtlRender(ui, { wrapper: TooltipProvider, ...options });
}

beforeEach(() => {
  findSessions.mockReset();
  launchFromRestoreRecovery.mockReset();
  launchFromRestoreRecovery.mockResolvedValue("launched");
  resumeAllHeldForHostEnd.mockReset();
  resumeAllHeldForHostEnd.mockResolvedValue([]);
  bulkOutcomes.outcomes.clear();
  usePanelStore.setState({ panelsById: {}, panelIds: [] });
});

describe("RestoreRecoveryGate (#12434)", () => {
  it("says why the pane waited, where its conversation lives and where it will run", () => {
    seed(heldPanel("p-1"));

    render(<RestoreRecoveryGate panelId="p-1" />);

    expect(screen.getByRole("heading", { name: "Choose this panel's conversation" })).toBeTruthy();
    expect(screen.getByText("/repo")).toBeTruthy();
    expect(screen.getByText("/worktrees/task-a")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Find session" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start new session" })).toBeTruthy();
    // No candidate was kept, so there is nothing to offer by name.
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
  });

  it("names the pane's own folder when its conversation began where it runs", () => {
    seed(heldPanel("p-1", { cwd: "/repo", conversationCwd: undefined }));

    render(<RestoreRecoveryGate panelId="p-1" />);

    expect(screen.getAllByText("/repo")).toHaveLength(2);
  });

  it("starts a new session only when asked", async () => {
    seed(heldPanel("p-1"));

    render(<RestoreRecoveryGate panelId="p-1" />);
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start new session" }));

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", { kind: "fresh" })
    );
  });

  it("resumes the conversation restore already knew, when it kept one", async () => {
    seed(
      heldPanel("p-1", {
        restoreRecovery: { reason: "destination-unavailable", sessionId: "sess-a" },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", {
        kind: "resume",
        sessionId: "sess-a",
      })
    );
  });

  it("searches the conversation's folder and resumes the pick in place", async () => {
    findSessions.mockResolvedValue({
      status: "ok",
      sessions: [{ id: "sess-9", preview: "that task", updatedAt: 1 }],
    });
    seed(heldPanel("p-1", { env: { CODEX_HOME: "/profiles/work" } }));

    render(<RestoreRecoveryGate panelId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("that task"));

    expect(findSessions).toHaveBeenCalledWith({ cwd: "/repo", codexHome: "/profiles/work" });
    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", {
        kind: "resume",
        sessionId: "sess-9",
      })
    );
  });

  it("says so when the chosen conversation is already open somewhere else", async () => {
    launchFromRestoreRecovery.mockResolvedValue("held-elsewhere");
    seed(
      heldPanel("p-1", {
        restoreRecovery: { reason: "destination-unavailable", sessionId: "sess-a" },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

    expect(await screen.findByText("Conversation already open")).toBeTruthy();
  });

  it("asks where to run before offering anything that would launch", async () => {
    seed(
      heldPanel("p-1", {
        cwd: "/repo",
        conversationCwd: undefined,
        restoreRecovery: {
          reason: "destination-unavailable",
          sessionId: "sess-a",
          awaitingDestination: true,
        },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" />);

    expect(screen.getByRole("heading", { name: "Choose where this panel runs" })).toBeTruthy();
    // Nothing lists the worktree it is filed under, so it can't be offered.
    expect(screen.queryByRole("button", { name: "Use this worktree" })).toBeNull();
    expect(screen.queryByText("Runs in")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start new session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Keep original folder" }));
    });

    expect(held("p-1").restoreRecovery).toEqual({
      reason: "destination-unavailable",
      sessionId: "sess-a",
    });
    expect(held("p-1").cwd).toBe("/repo");
    expect(await screen.findByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(screen.getByText("Runs in")).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("offers to run a held pane in the worktree it is filed under once that is listed (#18009)", async () => {
    // Held because restore couldn't read the list: still filed where it was
    // moved, still set to start in the checkout it began in.
    seed(
      heldPanel("p-1", {
        cwd: "/repo",
        conversationCwd: undefined,
        // An id spelled otherwise than the path it lists.
        worktreeId: "wt-task-a",
        restoreRecovery: {
          reason: "destination-unavailable",
          sessionId: "sess-a",
          awaitingDestination: true,
        },
      })
    );
    const view = {
      getState: () => ({
        worktrees: new Map([
          ["/repo", { path: "/repo" }],
          ["wt-task-a", { path: "/worktrees/task-a" }],
        ]),
      }),
      subscribe: () => () => {},
    } as never;

    render(
      <WorktreeStoreContext value={view}>
        <RestoreRecoveryGate panelId="p-1" />
      </WorktreeStoreContext>
    );
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Use this worktree" }));
    });

    expect(held("p-1").cwd).toBe("/worktrees/task-a");
    // Its conversation is still looked up where it began.
    expect(held("p-1").conversationCwd).toBe("/repo");
    expect(held("p-1").restoreRecovery).toEqual({
      reason: "destination-unavailable",
      sessionId: "sess-a",
    });
    expect(await screen.findByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("offers no worktree a held pane already runs inside", () => {
    seed(
      heldPanel("p-1", {
        cwd: "/worktrees/task-a/web",
        restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
      })
    );
    const view = {
      getState: () => ({
        worktrees: new Map([["/worktrees/task-a", { path: "/worktrees/task-a" }]]),
      }),
      subscribe: () => () => {},
    } as never;

    render(
      <WorktreeStoreContext value={view}>
        <RestoreRecoveryGate panelId="p-1" />
      </WorktreeStoreContext>
    );

    expect(screen.queryByRole("button", { name: "Use this worktree" })).toBeNull();
    expect(screen.getByRole("button", { name: "Keep original folder" })).toBeTruthy();
  });

  it("still offers it to a pane in a sibling folder sharing the worktree's name", () => {
    seed(
      heldPanel("p-1", {
        cwd: "/worktrees/task-ab",
        restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
      })
    );
    const view = {
      getState: () => ({
        worktrees: new Map([["/worktrees/task-a", { path: "/worktrees/task-a" }]]),
      }),
      subscribe: () => () => {},
    } as never;

    render(
      <WorktreeStoreContext value={view}>
        <RestoreRecoveryGate panelId="p-1" />
      </WorktreeStoreContext>
    );

    expect(screen.getByRole("button", { name: "Use this worktree" })).toBeTruthy();
  });

  it("keeps the folder it shows, even when the pane last ran somewhere else", () => {
    seed(
      heldPanel("p-1", {
        cwd: "/worktrees/task-a",
        conversationCwd: "/repo",
        restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" />);
    expect(screen.getByText("/repo")).toBeTruthy();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Keep original folder" }));
    });

    expect(held("p-1").cwd).toBe("/repo");
    expect(held("p-1").conversationCwd).toBeUndefined();
    expect(held("p-1").restoreRecovery).toEqual({ reason: "destination-unavailable" });
  });

  it("opens nothing and takes no focus when several held panes appear at once", () => {
    seed(heldPanel("p-1"), heldPanel("p-2"), heldPanel("p-3"));

    render(
      <>
        <RestoreRecoveryGate panelId="p-1" />
        <RestoreRecoveryGate panelId="p-2" />
        <RestoreRecoveryGate panelId="p-3" />
      </>
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(findSessions).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    expect(screen.getAllByRole("button", { name: "Start new session" })).toHaveLength(3);
  });

  it("renders nothing for a pane that isn't held", () => {
    seed(heldPanel("p-1", { restoreRecovery: undefined }));

    const { container } = render(<RestoreRecoveryGate panelId="p-1" />);

    expect(container.innerHTML).toBe("");
  });
});

describe("RestoreRecoveryGate — held by the resume setting (#13509)", () => {
  const deferred = (sessionId?: string, id = "p-1") =>
    heldPanel(id, {
      launchAgentId: "claude",
      cwd: "/repo",
      conversationCwd: undefined,
      restoreRecovery: {
        reason: "resume-deferred",
        ...(sessionId !== undefined && { sessionId }),
      },
    });

  function setPolicy(resumeOnRestart: "always" | "on-focus" | "never" | undefined) {
    useAgentSettingsStore.setState({
      settings: { agents: {}, ...(resumeOnRestart && { resumeOnRestart }) },
      isInitialized: true,
    });
  }

  const resumeOf = (panelId: string, sessionId: string) => [panelId, { kind: "resume", sessionId }];

  let windowFocused = true;
  beforeEach(() => {
    windowFocused = true;
    viewObservable.value = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => windowFocused);
    __resetRestoreRecoveryAutoResumeForTests();
    setPolicy("on-focus");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAgentSettingsStore.setState({ settings: null, isInitialized: false });
  });

  it("resumes the conversation it kept once the pane is selected, and not before", async () => {
    seed(deferred("sess-c"));

    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    expect(screen.getByRole("heading", { name: "Resumes when you focus this panel" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();

    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith(...resumeOf("p-1", "sess-c"))
    );
  });

  it("resumes a pane that is already selected when it appears", async () => {
    seed(deferred("sess-c"));

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith(...resumeOf("p-1", "sess-c"))
    );
  });

  it("starts nothing when the setting is switched on under a selected pane", () => {
    setPolicy("never");
    seed(deferred("sess-c"));
    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    act(() => setPolicy("on-focus"));

    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Not resumed after restart" })).toBeTruthy();
  });

  it("arms from the first setting it sees once the settings load", async () => {
    useAgentSettingsStore.setState({ settings: null, isInitialized: false });
    seed(deferred("sess-c"));
    render(<RestoreRecoveryGate panelId="p-1" isFocused />);
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();

    act(() => setPolicy("on-focus"));

    await waitFor(() => expect(launchFromRestoreRecovery).toHaveBeenCalledTimes(1));
  });

  it("leaves a pressed button to its own choice", async () => {
    seed(deferred("sess-c"));
    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);

    const startNew = screen.getByRole("button", { name: "Start new session" });
    fireEvent.pointerDown(startNew);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    fireEvent.click(startNew);

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", { kind: "fresh" })
    );
    expect(launchFromRestoreRecovery).toHaveBeenCalledTimes(1);
  });

  it("resumes nothing while the view is cached behind another project", () => {
    viewObservable.value = false;
    seed(deferred("sess-c"));

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("waits for the window to have focus before resuming", async () => {
    windowFocused = false;
    seed(deferred("sess-c"));
    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);

    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();

    windowFocused = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(launchFromRestoreRecovery).toHaveBeenCalledTimes(1));
  });

  it("forgets a selection the user turned away from before the window had focus", () => {
    windowFocused = false;
    seed(deferred("sess-c"));
    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);

    windowFocused = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("tries once, even across a remount, leaving a launch that didn't happen to the buttons", async () => {
    launchFromRestoreRecovery.mockResolvedValue("held-elsewhere");
    seed(deferred("sess-c"));

    const first = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    first.rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    await waitFor(() => expect(screen.getByText("Conversation already open")).toBeTruthy());
    first.unmount();

    const second = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    second.rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(launchFromRestoreRecovery).toHaveBeenCalledTimes(1);
  });

  it("still tries another pane after one pane's attempt failed", async () => {
    launchFromRestoreRecovery.mockResolvedValue("unavailable");
    seed(deferred("sess-a", "p-1"), deferred("sess-b", "p-2"));

    const first = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    first.rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    await waitFor(() => expect(launchFromRestoreRecovery).toHaveBeenCalledTimes(1));
    first.unmount();

    const second = render(<RestoreRecoveryGate panelId="p-2" isFocused={false} />);
    second.rerender(<RestoreRecoveryGate panelId="p-2" isFocused />);

    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenLastCalledWith(...resumeOf("p-2", "sess-b"))
    );
  });

  it("resumes nothing under never", () => {
    setPolicy("never");
    seed(deferred("sess-c"));

    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(screen.getByRole("heading", { name: "Not resumed after restart" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("resumes nothing before the setting is known", () => {
    useAgentSettingsStore.setState({ settings: null, isInitialized: false });
    seed(deferred("sess-c"));

    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("offers only a new session to a pane with no conversation to resume", () => {
    seed(deferred());

    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" isFocused={false} />);
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(screen.getByRole("heading", { name: "Not resumed after restart" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("waits for an explicit choice on a pane its plugin asked to hold (#14017)", () => {
    seed(
      heldPanel("p-1", {
        launchAgentId: "claude",
        cwd: "/repo",
        conversationCwd: undefined,
        holdOnRestart: true,
        restoreRecovery: { reason: "held-by-plugin", sessionId: "sess-c" },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(screen.getByRole("heading", { name: "Not resumed after restart" })).toBeTruthy();
    expect(screen.getByText(/The plugin that started this agent asked/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("says no plugin held a pane held with no plugin behind it (#18178)", () => {
    seed(
      heldPanel("p-1", {
        launchAgentId: "claude",
        cwd: "/repo",
        conversationCwd: undefined,
        holdOnRestart: true,
        restoreRecovery: { reason: "held-on-restart", sessionId: "sess-c" },
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(screen.getByRole("heading", { name: "Not resumed after restart" })).toBeTruthy();
    expect(screen.getByText(/set to wait after a restart instead of resuming/)).toBeTruthy();
    expect(screen.queryByText(/plugin/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });

  it("doesn't resume on focus a pane the setting held once its plugin asks to hold it", () => {
    seed({ ...deferred("sess-c"), holdOnRestart: true });

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);

    expect(screen.queryByRole("heading", { name: "Resumes when you focus this panel" })).toBeNull();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
  });
});

describe("RestoreRecoveryGate — held after an unclean end (#14382)", () => {
  beforeEach(() => {
    viewObservable.value = true;
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    __resetRestoreRecoveryAutoResumeForTests();
    // The setting that would resume a deferred pane the moment it is selected.
    useAgentSettingsStore.setState({
      settings: { agents: {}, resumeOnRestart: "on-focus" },
      isInitialized: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAgentSettingsStore.setState({ settings: null, isInitialized: false });
  });

  const hostHeld = (id: string, hostEnd: NonNullable<PtyPanelData["restoreRecovery"]>["hostEnd"]) =>
    heldPanel(id, {
      cwd: "/repo",
      conversationCwd: undefined,
      restoreRecovery: { reason: "host-ended-uncleanly", sessionId: `sess-${id}`, hostEnd },
    });

  it("quotes what the watchdog recorded and keeps resuming one click away", async () => {
    seed(
      hostHeld("p-1", {
        cause: "watchdog-deadlock",
        at: Date.now() - 3 * 3_600_000,
        missedBeats: 3,
      })
    );

    render(<RestoreRecoveryGate panelId="p-1" isFocused />);
    await act(async () => {});

    expect(
      screen.getByRole("heading", { name: "Not resumed after Daintree was stopped" })
    ).toBeTruthy();
    expect(
      screen.getByText(/watchdog stopped the app 3 hours ago after 3 missed heartbeats/)
    ).toBeTruthy();
    expect(screen.getByText("watchdog-deadlock")).toBeTruthy();
    // Selecting the pane starts nothing on its own.
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Resume all/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));
    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", {
        kind: "resume",
        sessionId: "sess-p-1",
      })
    );
  });

  it("names the host whose Daintree its watchdog stopped, in a remote window (#14368)", () => {
    remoteWindow.value = true;
    useHostConnectionStore.getState().bindHost("h-3", "studio-03");
    try {
      seed(
        hostHeld("p-1", { cause: "watchdog-deadlock", at: Date.now() - 120_000 }),
        hostHeld("p-2", { cause: "external-kill", at: Date.now() - 120_000 })
      );

      const { unmount } = render(<RestoreRecoveryGate panelId="p-1" />);
      expect(screen.getByText(/studio-03's watchdog stopped Daintree 2 minutes ago/)).toBeTruthy();
      unmount();
      const remote = render(<RestoreRecoveryGate panelId="p-2" />);
      expect(
        screen.getByText(/Daintree on studio-03 was last seen running 2 minutes ago/)
      ).toBeTruthy();
      remote.unmount();
      // This machine's own window keeps its own words, whatever host the store last named.
      remoteWindow.value = false;
      render(<RestoreRecoveryGate panelId="p-1" />);
      expect(screen.getByText(/Daintree's watchdog stopped the app 2 minutes ago/)).toBeTruthy();
    } finally {
      remoteWindow.value = false;
      useHostConnectionStore.setState({ hostId: null, hostName: null });
    }
  });

  it("names an external kill as such", () => {
    seed(hostHeld("p-1", { cause: "external-kill", at: Date.now() - 120_000 }));

    render(<RestoreRecoveryGate panelId="p-1" />);

    expect(
      screen.getByText(
        /Daintree was last seen running 2 minutes ago and ended without shutting down/
      )
    ).toBeTruthy();
    expect(screen.getByText("external-kill")).toBeTruthy();
  });

  it("offers to resume every pane the same end held", async () => {
    const hostEnd = { cause: "external-kill" as const, at: Date.now() };
    seed(hostHeld("p-1", hostEnd), hostHeld("p-2", hostEnd), heldPanel("p-3"));

    render(<RestoreRecoveryGate panelId="p-1" />);

    let finish: (results: unknown[]) => void = () => {};
    resumeAllHeldForHostEnd.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const resumeButton = () =>
      screen.getByRole("button", { name: "Resume session" }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole("button", { name: "Resume all 2" }));
    expect(resumeAllHeldForHostEnd).toHaveBeenCalledTimes(1);
    expect(resumeButton().disabled).toBe(true);
    // Close all counts the held pane Resume all can't start, too.
    expect(screen.getByRole("button", { name: "Close all 3" })).toBeTruthy();
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();

    await act(async () => finish([]));
    expect(resumeButton().disabled).toBe(false);
  });

  it("says why on a pane Resume all couldn't start", () => {
    seed(hostHeld("p-2", { cause: "external-kill", at: Date.now() }));
    render(<RestoreRecoveryGate panelId="p-2" />);
    expect(screen.queryByText("Conversation already open")).toBeNull();

    act(() => bulkOutcomes.set("p-2", "held-elsewhere"));

    expect(screen.getByText("Conversation already open")).toBeTruthy();
  });
});

describe("RestoreRecoveryGate — Close all (#18408)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useAgentSettingsStore.setState({ settings: null, isInitialized: false });
    usePanelStore.setState({ trashedTerminals: new Map() });
  });

  const awaiting = () =>
    heldPanel("p-1", {
      restoreRecovery: { reason: "destination-unavailable", awaitingDestination: true },
    });
  const live = (id = "p-live"): PtyPanelData => ({
    ...heldPanel(id),
    restoreRecovery: undefined,
    hasPty: true,
  });
  const dialog = () => screen.queryByRole("alertdialog");

  it("closes every held pane with no process after one confirmation, and nothing when declined", async () => {
    seed(awaiting(), heldPanel("p-2"), live());
    render(<RestoreRecoveryGate panelId="p-1" />);

    fireEvent.click(screen.getByRole("button", { name: "Close all 2" }));
    expect(screen.getByRole("alertdialog", { name: "Close 2 held panels?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(held("p-1").location).toBe("grid");
    expect(held("p-2").location).toBe("grid");

    fireEvent.click(screen.getByRole("button", { name: "Close all 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Close panels" }));

    expect(held("p-1").location).toBe("trash");
    expect(held("p-2").location).toBe("trash");
    expect(usePanelStore.getState().panelsById["p-live"]?.location).toBe("grid");
  });

  it("closes only the panes it named: not one resumed meanwhile, nor one held since", () => {
    seed(heldPanel("p-1"), heldPanel("p-2"), heldPanel("p-3"), live("p-4"));
    render(<RestoreRecoveryGate panelId="p-1" />);

    fireEvent.click(screen.getByRole("button", { name: "Close all 3" }));
    act(() => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "p-3": live("p-3"),
          "p-4": heldPanel("p-4"),
        },
      }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Close panels" }));

    expect(held("p-1").location).toBe("trash");
    expect(held("p-2").location).toBe("trash");
    expect(held("p-3").location).toBe("grid");
    expect(held("p-4").location).toBe("grid");
  });

  it("doesn't resume the pane whose Close all a keyboard press chose", async () => {
    __resetRestoreRecoveryAutoResumeForTests();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    useAgentSettingsStore.setState({
      settings: { agents: {}, resumeOnRestart: "on-focus" },
      isInitialized: true,
    });
    seed(
      heldPanel("p-1", { restoreRecovery: { reason: "resume-deferred", sessionId: "sess-1" } }),
      heldPanel("p-2")
    );
    const { rerender } = render(<RestoreRecoveryGate panelId="p-1" />);

    // Enter on a focused button clicks it with no pointer-down; the pane is then selected.
    fireEvent.click(screen.getByRole("button", { name: "Close all 2" }));
    rerender(<RestoreRecoveryGate panelId="p-1" isFocused />);
    await act(async () => {});
    expect(launchFromRestoreRecovery).not.toHaveBeenCalled();

    // Declining gives the pane back its resume on focus.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(launchFromRestoreRecovery).toHaveBeenCalledWith("p-1", {
        kind: "resume",
        sessionId: "sess-1",
      })
    );
  });

  it("stays out of the way when this is the only held pane", () => {
    seed(awaiting(), live());
    render(<RestoreRecoveryGate panelId="p-1" />);
    expect(screen.queryByRole("button", { name: /Close all/ })).toBeNull();
  });
});
