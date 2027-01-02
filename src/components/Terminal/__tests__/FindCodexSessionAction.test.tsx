// @vitest-environment jsdom
/**
 * "Find session" action on the lost-session banner (issue #12182). Uses the
 * real store (matching `useSessionLostBanner.test.tsx`'s harness) with
 * `addPanel` swapped for a spy — everything else about panel state stays
 * real, only the heavy IPC-backed action is replaced. Radix renders
 * synchronously via `vitest.setup.ts`'s global priming, so no popover mock
 * is needed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PanelInstance, PtyPanelData } from "@shared/types/panel";
import type { CodexFolderSession } from "@shared/types/ipc/agentSubagents";

const findSessions = vi.hoisted(() => vi.fn());
const resolveBase = vi.hoisted(() =>
  vi.fn(async (_agentId: string) => undefined as string | undefined)
);

vi.mock("@/utils/agentLaunchCommand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/agentLaunchCommand")>()),
  resolveCurrentAgentLaunchBaseCommand: resolveBase,
}));

vi.mock("@/clients/codexClient", () => ({
  codexClient: { findSessions },
}));

// Deterministic in place of the real agent-config lookup, matching the
// pattern `statePatcher.test.ts` uses for the same function.
vi.mock("@shared/types", async () => {
  const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
  return {
    ...actual,
    buildResumeCommand: (agentId: string, sessionId: string) => `${agentId} resume ${sessionId}`,
  };
});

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
const { useRecipeStore } = await import("@/store/recipeStore");
const { FindCodexSessionAction } = await import("../FindCodexSessionAction");
const { _resetSelectorCacheForTests } = await import("@/store/slices/panelRegistry/selectors");

const addPanel = vi.fn().mockResolvedValue("new-pane-id");

function panel(id: string, overrides: Partial<PtyPanelData> = {}): PanelInstance {
  return {
    id,
    kind: "terminal",
    title: id,
    cwd: "/repo",
    cols: 80,
    rows: 24,
    location: "grid",
    launchAgentId: "codex",
    ...overrides,
  } as PanelInstance;
}

function seed(...panels: PanelInstance[]) {
  usePanelStore.setState({
    panelsById: Object.fromEntries(panels.map((p) => [p.id, p])),
    panelIds: panels.map((p) => p.id),
    addPanel,
  });
}

function ok(sessions: CodexFolderSession[]) {
  return { status: "ok" as const, sessions };
}

beforeEach(() => {
  _resetSelectorCacheForTests();
  findSessions.mockReset();
  addPanel.mockClear();
  usePanelStore.setState({ panelsById: {}, panelIds: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FindCodexSessionAction", () => {
  it("renders nothing for a pane not running Codex", () => {
    seed(panel("t-1", { launchAgentId: "gemini" }));
    render(<FindCodexSessionAction panelId="t-1" />);
    expect(screen.queryByRole("button", { name: "Find session" })).toBeNull();
  });

  it("renders nothing for an unknown panel id", () => {
    render(<FindCodexSessionAction panelId="missing" />);
    expect(screen.queryByRole("button", { name: "Find session" })).toBeNull();
  });

  it("renders the trigger for a Codex pane and fetches on open", async () => {
    findSessions.mockResolvedValue(
      ok([{ id: "sess-1", preview: "fix the flaky test", updatedAt: 1_700_000_000_000 }])
    );
    seed(panel("t-1"));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    expect(await screen.findByText("fix the flaky test")).toBeTruthy();
    expect(findSessions).toHaveBeenCalledWith({ cwd: "/repo", codexHome: undefined });
  });

  it("passes the pane's own CODEX_HOME, not main's default profile", async () => {
    findSessions.mockResolvedValue(ok([]));
    seed(panel("t-1", { env: { CODEX_HOME: "/pane/.codex" } }));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    await waitFor(() =>
      expect(findSessions).toHaveBeenCalledWith({ cwd: "/repo", codexHome: "/pane/.codex" })
    );
  });

  it("keeps a busy refresh glyph at full ink when motion is off and the spin can't show", async () => {
    document.body.dataset.performanceMode = "true";
    try {
      findSessions.mockResolvedValueOnce(
        ok([{ id: "sess-1", preview: "fix the flaky test", updatedAt: 1_700_000_000_000 }])
      );
      seed(panel("t-1"));

      render(<FindCodexSessionAction panelId="t-1" />);
      fireEvent.click(screen.getByRole("button", { name: "Find session" }));
      await screen.findByText("fix the flaky test");
      const refresh = screen.getByRole("button", { name: "Refresh sessions" });
      const glyph = () => refresh.querySelector("svg")!.getAttribute("class");
      const atRest = glyph();

      findSessions.mockReturnValueOnce(new Promise(() => {}));
      fireEvent.click(refresh);
      await waitFor(() => expect(refresh.getAttribute("aria-disabled")).toBe("true"));

      // Busy never dims: a stepped-down glyph falls under the icon contrast floor.
      expect(glyph()).toBe(atRest);
    } finally {
      delete document.body.dataset.performanceMode;
    }
  });

  it("shows an empty state when the folder has no sessions", async () => {
    findSessions.mockResolvedValue(ok([]));
    seed(panel("t-1"));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    expect(await screen.findByText("No other sessions found here")).toBeTruthy();
  });

  it("shows an error state when Codex can't be reached", async () => {
    findSessions.mockResolvedValue({ status: "unavailable", reason: "cli-missing" });
    seed(panel("t-1"));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    expect(await screen.findByText("Codex CLI isn't available")).toBeTruthy();
  });

  it("excludes a session a sibling pane already has open (#11461)", async () => {
    findSessions.mockResolvedValue(
      ok([
        { id: "held-by-sibling", preview: "already open elsewhere", updatedAt: 2 },
        { id: "still-findable", preview: "not open anywhere", updatedAt: 1 },
      ])
    );
    seed(
      panel("t-1"),
      panel("t-2", { agentSessionId: "held-by-sibling" }),
      panel("t-3", { agentSessionId: "unrelated", launchAgentId: "claude" })
    );

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    expect(await screen.findByText("not open anywhere")).toBeTruthy();
    expect(screen.queryByText("already open elsewhere")).toBeNull();
  });

  it("opens the chosen session in a new pane and closes the picker", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(panel("t-1", { agentLaunchFlags: ["--yolo"] }));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
    const call = addPanel.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      kind: "terminal",
      cwd: "/repo",
      launchAgentId: "codex",
      agentSessionId: "sess-1",
    });
    expect(typeof call.command).toBe("string");
    expect(call.command).toContain("sess-1");
    // Picking a session closes the popover — its content leaves the document.
    await waitFor(() => expect(screen.queryByText("pick me")).toBeNull());
  });

  it("reopens the session in the pane's own worktree and env", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(
      panel("t-1", {
        worktreeId: "wt-1",
        env: { CODEX_HOME: "/pane/.codex" },
        agentPresetId: "preset-1",
        agentPresetColor: "#123456",
        agentModelId: "o3",
      })
    );

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
    // Without `worktreeId` the new pane lands in the "__none__" bucket and is
    // never rendered while a worktree is active; without `env` Codex resumes
    // under main's default profile and can't find a session listed under the
    // pane's own CODEX_HOME.
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
      worktreeId: "wt-1",
      env: { CODEX_HOME: "/pane/.codex" },
      agentPresetId: "preset-1",
      agentPresetColor: "#123456",
      agentModelId: "o3",
    });
  });

  it.each([
    ["with a Codex pane's account", "codex", "personal"],
    ["without another agent's account", "claude", undefined],
  ])("reopens the session %s (#18598)", async (_name, launchAgentId, agentAccountId) => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    const env = { CODEX_HOME: "/home/me/.codex-personal" };
    const runtimeIdentity = {
      kind: "agent",
      id: "codex",
      iconId: "codex",
      agentId: "codex",
    } as const;
    seed(panel("t-1", { env, launchAgentId, runtimeIdentity, agentAccountId: "personal" }));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
    expect(addPanel.mock.calls[0]?.[0].env).toEqual(env);
    expect(addPanel.mock.calls[0]?.[0].agentAccountId).toBe(agentAccountId);
  });

  it.each([
    ["with its own step", "codex", [], true],
    ["with a Codex step on the same env", "claude", ["claude", "codex"], true],
    ["without another agent's step", "claude", ["claude"], false],
    ["without a Codex step on another env", "claude", ["claude", "codex-other"], false],
  ])(
    "reopens a plugin recipe pane's session %s (#18546)",
    async (_n, launchAgentId, steps, kept) => {
      findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
      const env = { ACME_URL: "https://api.acme.test", ACME_KEY: "${settings:apiKey}" };
      const settingsRecipe = { recipeId: "acme.provider", envNames: Object.keys(env) };
      const runtimeIdentity = {
        kind: "agent",
        id: "codex",
        iconId: "codex",
        agentId: "codex",
      } as const;
      useRecipeStore.setState({
        pluginRecipes: [
          {
            id: "acme.provider",
            name: "Provider",
            createdAt: 0,
            terminals: steps.map((type) =>
              type === "codex-other"
                ? { type: "codex", env: { ...env, ACME_URL: "https://other.test" } }
                : { type, env }
            ),
          },
        ],
      });
      seed(panel("t-1", { launchAgentId, runtimeIdentity, env, settingsRecipe }));

      render(<FindCodexSessionAction panelId="t-1" />);
      fireEvent.click(screen.getByRole("button", { name: "Find session" }));
      fireEvent.click(await screen.findByText("pick me"));

      await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
      const options = addPanel.mock.calls[0]?.[0];
      expect(options?.env).toEqual(env);
      expect(options?.settingsRecipe).toEqual(kept ? settingsRecipe : undefined);
    }
  );

  it("carries the fallback-chain state, so a fallback preset isn't presented as the original", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(
      panel("t-1", {
        originalPresetId: "preset-original",
        isUsingFallback: true,
        fallbackChainIndex: 2,
      })
    );

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
      originalPresetId: "preset-original",
      isUsingFallback: true,
      fallbackChainIndex: 2,
    });
  });

  it("re-checks for a sibling claim right before opening, even if the list is stale (#11461)", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(panel("t-1"));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    await screen.findByText("pick me");

    // A sibling claims this exact conversation after the list loaded but
    // before the user clicks it — the popover can sit open for a while.
    act(() => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "t-2": panel("t-2", { agentSessionId: "sess-1" }),
        },
        panelIds: [...state.panelIds, "t-2"],
      }));
    });

    fireEvent.click(screen.getByText("pick me"));

    // Never opened — the recheck caught the just-claimed session instead of
    // trusting the now-stale list.
    await waitFor(() => expect(screen.queryByText("pick me")).toBeNull());
    expect(addPanel).not.toHaveBeenCalled();
  });

  // Finding the executable can wait on detection; a claim made meanwhile still
  // has to stop the spawn (#16399).
  it("re-checks for a sibling claim after finding the executable to start", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(panel("t-1"));
    let found!: (base: string | undefined) => void;
    resolveBase.mockReturnValueOnce(
      new Promise((resolve) => {
        found = resolve;
      })
    );

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    await screen.findByText("pick me");
    fireEvent.click(screen.getByText("pick me"));
    await waitFor(() => expect(resolveBase).toHaveBeenCalledWith("codex"));

    act(() => {
      usePanelStore.setState((state) => ({
        panelsById: {
          ...state.panelsById,
          "t-2": panel("t-2", { agentSessionId: "sess-1" }),
        },
        panelIds: [...state.panelIds, "t-2"],
      }));
    });
    await act(async () => found("/chosen/codex"));

    await waitFor(() => expect(screen.queryByText("pick me")).toBeNull());
    expect(addPanel).not.toHaveBeenCalled();
  });

  it("searches the folder a moved pane's conversation began in, and reopens where it runs (#12434)", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(
      panel("t-1", {
        cwd: "/worktrees/task-a",
        conversationCwd: "/repo",
        worktreeId: "/worktrees/task-a",
      })
    );

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    expect(findSessions).toHaveBeenCalledWith({ cwd: "/repo", codexHome: undefined });
    await waitFor(() => expect(addPanel).toHaveBeenCalledOnce());
    expect(addPanel.mock.calls[0]?.[0]).toMatchObject({
      cwd: "/worktrees/task-a",
      conversationCwd: "/repo",
    });
  });

  it("hands the pick to the caller's own launch instead of opening a new pane (#12434)", async () => {
    findSessions.mockResolvedValue(ok([{ id: "sess-1", preview: "pick me", updatedAt: 1 }]));
    seed(panel("t-1"));
    const onOpenSession = vi.fn().mockResolvedValue("launched");

    render(<FindCodexSessionAction panelId="t-1" onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("pick me"));

    await waitFor(() => expect(onOpenSession).toHaveBeenCalledWith("sess-1"));
    expect(addPanel).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("pick me")).toBeNull());
  });

  it("drops a row the caller's launch found already open elsewhere, and keeps the list up", async () => {
    findSessions.mockResolvedValue(
      ok([
        { id: "sess-1", preview: "taken meanwhile", updatedAt: 2 },
        { id: "sess-2", preview: "still free", updatedAt: 1 },
      ])
    );
    seed(panel("t-1"));
    const onOpenSession = vi.fn().mockResolvedValue("held-elsewhere");

    render(<FindCodexSessionAction panelId="t-1" onOpenSession={onOpenSession} />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    fireEvent.click(await screen.findByText("taken meanwhile"));

    await waitFor(() => expect(screen.queryByText("taken meanwhile")).toBeNull());
    expect(screen.getByText("still free")).toBeTruthy();
  });

  it("lists again once the pane's conversation folder changes", async () => {
    findSessions.mockResolvedValue(ok([]));
    seed(panel("t-1", { cwd: "/repo-a" }));

    render(<FindCodexSessionAction panelId="t-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));
    await screen.findByText("No other sessions found here");
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    act(() => {
      usePanelStore.setState((state) => ({
        panelsById: { ...state.panelsById, "t-1": panel("t-1", { cwd: "/repo-b" }) },
      }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Find session" }));

    await waitFor(() => expect(findSessions).toHaveBeenCalledTimes(2));
    expect(findSessions).toHaveBeenLastCalledWith({ cwd: "/repo-b", codexHome: undefined });
  });
});
