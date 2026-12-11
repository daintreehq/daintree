// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MORE_AGENTS_PANEL_ID } from "../usePanelPalette";

const {
  getPanelKindIdsMock,
  getPanelKindConfigMock,
  getPanelKindDefinitionMock,
  getEffectiveAgentIdsMock,
  getEffectiveAgentConfigMock,
  cliAvailabilityState,
  worktreeState,
  projectState,
  devPreview,
  closePaletteMock,
} = vi.hoisted(() => ({
  getPanelKindIdsMock: vi.fn(),
  getPanelKindConfigMock: vi.fn(),
  getPanelKindDefinitionMock: vi.fn(),
  getEffectiveAgentIdsMock: vi.fn(),
  getEffectiveAgentConfigMock: vi.fn(),
  cliAvailabilityState: {
    availability: { claude: "ready", gemini: "missing" } as Record<string, string>,
    isInitialized: true,
    isLoading: false,
    isRefreshing: false,
    error: null,
    lastCheckedAt: Date.now(),
    initialize: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
  },
  worktreeState: { worktrees: new Map<string, { id: string; name: string; branch?: string }>() },
  projectState: { currentProject: { id: "proj-1" } as { id: string } | null },
  devPreview: { hidden: false },
  closePaletteMock: vi.fn(),
}));

vi.mock("@/hooks/useResolvedPresentation", () => ({
  useDevPreviewHidden: () => devPreview.hidden,
}));

vi.mock("@shared/config/panelKindRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/config/panelKindRegistry")>()),
  getPanelKindIds: getPanelKindIdsMock,
  getPanelKindConfig: getPanelKindConfigMock,
}));

vi.mock("@/registry", () => ({
  getPanelKindDefinition: getPanelKindDefinitionMock,
  // The spawnable-kind predicate itself is covered by
  // src/registry/__tests__/spawnablePanelKinds.test.ts; here it is driven from
  // the same registry mocks the rest of this suite uses, so each case still
  // controls which kinds reach the palette.
  getSpawnablePanelKinds: () =>
    (getPanelKindIdsMock() as string[])
      .filter((kindId) => kindId !== "agent")
      .map((kindId) => getPanelKindConfigMock(kindId) as { id: string; showInPalette?: boolean })
      .filter(
        (config) =>
          config != null &&
          config.showInPalette !== false &&
          Boolean(getPanelKindDefinitionMock(config.id))
      ),
}));

vi.mock("@shared/config/agentRegistry", () => ({
  AGENT_REGISTRY: {},
  getEffectiveAgentIds: getEffectiveAgentIdsMock,
  getEffectiveAgentConfig: getEffectiveAgentConfigMock,
}));

vi.mock("@/store/userAgentRegistryStore", () => ({
  useUserAgentRegistryStore: (
    selector: (state: { registry: Record<string, unknown> | null }) => unknown
  ) => selector({ registry: {} }),
}));

vi.mock("@/store/cliAvailabilityStore", () => {
  const store = (selector: (state: typeof cliAvailabilityState) => unknown) =>
    selector(cliAvailabilityState);
  store.getState = () => cliAvailabilityState;
  return { useCliAvailabilityStore: store };
});

const fileBrowserReason = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("@/hooks/useFileBrowserTargetReason", () => ({
  useFileBrowserTargetReason: () => fileBrowserReason.current,
}));

vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: (selector: (s: typeof worktreeState) => unknown) => selector(worktreeState),
}));

vi.mock("@/store/projectStore", () => {
  const store = (selector: (s: typeof projectState) => unknown) => selector(projectState);
  store.getState = () => projectState;
  return { useProjectStore: store };
});

// The panel palette reads its open state from the palette store; mark it active
// so the session-history fetch (now gated on `isOpen`) runs under test.
vi.mock("@/store/paletteStore", () => {
  const state = { activePaletteId: "panel" as const };
  const getState = () => ({
    ...state,
    openPalette: vi.fn(),
    closePalette: closePaletteMock,
  });
  const store = (selector: (s: typeof state) => unknown) => selector(state);
  store.getState = getState;
  return { usePaletteStore: store };
});

import { usePanelPalette } from "../usePanelPalette";
import { consumeDeferredPaletteFocusRestore } from "@/components/ui/paletteFocusRestore";

describe("usePanelPalette", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    consumeDeferredPaletteFocusRestore();

    // Ensure window.electron.agentSessionHistory is available for tests
    if (!window.electron) {
      (window as unknown as { electron: unknown }).electron = {};
    }
    const electron = window.electron as unknown as Record<string, unknown>;
    if (!electron.agentSessionHistory) {
      electron.agentSessionHistory = {
        list: vi.fn().mockResolvedValue([]),
      };
    } else {
      vi.spyOn(window.electron!.agentSessionHistory!, "list").mockResolvedValue([]);
    }

    getPanelKindIdsMock.mockReturnValue(["browser"]);
    getPanelKindConfigMock.mockImplementation((kind: string) => {
      if (kind === "browser") {
        return {
          id: "browser",
          name: "Browser",
          iconId: "browser",
          color: "#aaa",
          showInPalette: true,
          shortcut: "Cmd+B",
          hasPty: false,
          canRestart: false,
          canConvert: false,
        };
      }
      return undefined;
    });
    getPanelKindDefinitionMock.mockImplementation((kind: string) => {
      if (kind === "browser") {
        return { id: "browser", component: () => null };
      }
      return undefined;
    });
    cliAvailabilityState.availability = { claude: "ready", gemini: "missing" };
    cliAvailabilityState.isInitialized = true;
    cliAvailabilityState.lastCheckedAt = Date.now();

    worktreeState.worktrees = new Map();
    fileBrowserReason.current = undefined;
    projectState.currentProject = { id: "proj-1" };
    devPreview.hidden = false;

    getEffectiveAgentIdsMock.mockReturnValue(["claude", "claude"]);
    getEffectiveAgentConfigMock.mockReturnValue({
      name: "Claude",
      iconId: "claude",
      color: "#f80",
      tooltip: "Claude agent",
    });
  });

  it("deduplicates duplicated agent IDs from registry sources", () => {
    const { result } = renderHook(() => usePanelPalette());

    const claudeEntries = result.current.results.filter((item) => item.id === "agent:claude");
    expect(claudeEntries).toHaveLength(1);
  });

  it("leaves the dev preview out where the project hides it (#14069)", () => {
    const devPreviewConfig = {
      id: "dev-preview",
      name: "Dev preview",
      iconId: "monitor-play",
      color: "#aaa",
      showInPalette: true,
      hasPty: false,
      canRestart: false,
      canConvert: false,
    };
    const configs = new Map<string, unknown>([
      ["browser", getPanelKindConfigMock("browser")],
      ["dev-preview", devPreviewConfig],
    ]);
    getPanelKindIdsMock.mockReturnValue([...configs.keys()]);
    getPanelKindConfigMock.mockImplementation((id: string) => configs.get(id));
    getPanelKindDefinitionMock.mockImplementation((kind: string) => ({
      id: kind,
      component: () => null,
    }));
    const ids = () => renderHook(() => usePanelPalette()).result.current.results.map((i) => i.id);

    expect(ids()).toContain("dev-preview");
    devPreview.hidden = true;
    expect(ids()).not.toContain("dev-preview");
    expect(ids()).toContain("browser");
  });

  it("keeps the file browser listed but inert, with its reason, on a deleted worktree (#18436)", () => {
    const fileBrowserConfig = {
      id: "file-browser",
      name: "File browser",
      iconId: "folder-tree",
      color: "#aaa",
      showInPalette: true,
      hasPty: false,
      canRestart: false,
      canConvert: false,
    };
    getPanelKindIdsMock.mockReturnValue(["browser", "file-browser"]);
    const browserConfig = getPanelKindConfigMock("browser");
    getPanelKindConfigMock.mockImplementation((kind: string) =>
      kind === "file-browser" ? fileBrowserConfig : kind === "browser" ? browserConfig : undefined
    );
    getPanelKindDefinitionMock.mockImplementation((kind: string) => ({
      id: kind,
      component: () => null,
    }));
    fileBrowserReason.current = "Worktree deleted";

    const { result } = renderHook(() => usePanelPalette());

    const fileBrowser = result.current.results.find((item) => item.id === "file-browser");
    const browser = result.current.results.find((item) => item.id === "browser");
    expect(fileBrowser?.unavailableReason).toBe("Worktree deleted");
    expect(browser?.unavailableReason).toBeUndefined();
    let picked: unknown = "unset";
    act(() => {
      picked = result.current.handleSelect(fileBrowser!);
    });
    expect(picked).toBeNull();
  });

  it("assigns category 'tool' to panel kind items", () => {
    const { result } = renderHook(() => usePanelPalette());

    const browser = result.current.results.find((item) => item.id === "browser");
    expect(browser?.category).toBe("tool");
  });

  it("classifies each tool option's origin from the registry's ownership fields", () => {
    getPanelKindIdsMock.mockReturnValue(["browser", "vendor.kind", "project:proj-1/vendor/local"]);
    const base = {
      iconId: "package",
      color: "#aaa",
      showInPalette: true,
      hasPty: false,
      canRestart: false,
      canConvert: false,
    };
    const configs: Record<string, object> = {
      browser: { ...base, id: "browser", name: "Browser", shortcut: "Cmd+B" },
      "vendor.kind": { ...base, id: "vendor.kind", name: "Vendor", extensionId: "vendor" },
      "project:proj-1/vendor/local": {
        ...base,
        id: "project:proj-1/vendor/local",
        name: "Local",
        extensionId: "vendor",
        projectId: "proj-1",
      },
    };
    getPanelKindConfigMock.mockImplementation((kind: string) => configs[kind]);
    getPanelKindDefinitionMock.mockImplementation((kind: string) => ({
      id: kind,
      component: () => null,
    }));

    const { result } = renderHook(() => usePanelPalette());
    const originOf = (id: string) => result.current.results.find((item) => item.id === id)?.origin;

    expect(originOf("browser")).toBe("builtin");
    expect(originOf("vendor.kind")).toBe("plugin");
    expect(originOf("project:proj-1/vendor/local")).toBe("project-plugin");
  });

  it("keeps the shortcut in description rather than spending it on origin", () => {
    // The palette's second line is composed at render time; `description` stays
    // the shortcut alone so Fuse never starts matching rows on their tier.
    const { result } = renderHook(() => usePanelPalette());

    const browser = result.current.results.find((item) => item.id === "browser");
    expect(browser?.description).toBe("Cmd+B");
  });

  it("keeps origin out of the search index", async () => {
    // The tier is a marker, not a keyword: typing "plugin" must not silently
    // become a way to filter the palette by provenance, which would make the
    // result list mean something different from what the query says.
    getPanelKindIdsMock.mockReturnValue(["vendor.kind", "project:proj-1/vendor/local"]);
    const base = {
      iconId: "package",
      color: "#aaa",
      showInPalette: true,
      hasPty: false,
      canRestart: false,
      canConvert: false,
      extensionId: "vendor",
    };
    const configs: Record<string, object> = {
      "vendor.kind": { ...base, id: "vendor.kind", name: "Zephyr" },
      "project:proj-1/vendor/local": {
        ...base,
        id: "project:proj-1/vendor/local",
        name: "Quartz",
        projectId: "proj-1",
      },
    };
    getPanelKindConfigMock.mockImplementation((kind: string) => configs[kind]);
    getPanelKindDefinitionMock.mockImplementation((kind: string) => ({
      id: kind,
      component: () => null,
    }));

    const { result } = renderHook(() => usePanelPalette());

    act(() => result.current.setQuery("plugin"));
    await waitFor(() => expect(result.current.query).toBe("plugin"));
    await waitFor(() => {
      const ids = result.current.results.map((item) => item.id);
      expect(ids).not.toContain("vendor.kind");
      expect(ids).not.toContain("project:proj-1/vendor/local");
    });

    // The control: both are still findable by the thing the user actually sees.
    act(() => result.current.setQuery("quartz"));
    await waitFor(() => {
      expect(result.current.results.map((item) => item.id)).toContain(
        "project:proj-1/vendor/local"
      );
    });
  });

  it("leaves agent options without an origin, which is a panel-kind notion", () => {
    const { result } = renderHook(() => usePanelPalette());

    const claude = result.current.results.find((item) => item.id === "agent:claude");
    expect(claude?.category).toBe("agent");
    expect(claude?.origin).toBeUndefined();
  });

  it("places agents, then MORE_AGENTS, then tools in exact order", () => {
    const { result } = renderHook(() => usePanelPalette());

    const ids = result.current.results.map((item) => item.id);
    expect(ids).toEqual(["agent:claude", MORE_AGENTS_PANEL_ID, "browser"]);
  });

  it("places resume sessions after tools", async () => {
    (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        sessionId: "abc12345-6789",
        agentId: "claude",
        worktreeId: null,
        title: null,
        projectId: "proj-1",
        savedAt: Date.now() - 3600000,
        agentModelId: "claude-opus-4-5",
      },
    ]);

    const { result, rerender } = renderHook(() => usePanelPalette());
    await vi.waitFor(() => {
      rerender();
      const ids = result.current.results.map((item) => item.id);
      const browserIdx = ids.indexOf("browser");
      const resumeIdx = ids.findIndex((id) => id.startsWith("resume:"));
      expect(resumeIdx).toBeGreaterThan(browserIdx);
    });
  });

  it("filters out resume sessions with missing sessionId", async () => {
    (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        sessionId: "",
        agentId: "claude",
        worktreeId: null,
        title: "Fixing bug",
        projectId: "proj-1",
        savedAt: Date.now() - 1000,
      },
      {
        sessionId: "valid-session",
        agentId: "claude",
        worktreeId: null,
        title: null,
        projectId: "proj-1",
        savedAt: Date.now() - 2000,
      },
    ]);

    const { result, rerender } = renderHook(() => usePanelPalette());
    await vi.waitFor(() => {
      rerender();
      const resumeItems = result.current.results.filter((item) => item.id.startsWith("resume:"));
      expect(resumeItems).toHaveLength(1);
      expect(resumeItems[0]!.id).toBe("resume:valid-session");
    });
  });

  it("prefers a meaningful session title in the resume label", async () => {
    (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        sessionId: "with-title",
        agentId: "claude",
        worktreeId: null,
        title: "Fixing auth bug",
        projectId: "proj-1",
        savedAt: Date.now() - 1000,
      },
    ]);

    const { result, rerender } = renderHook(() => usePanelPalette());
    await vi.waitFor(() => {
      rerender();
      const resume = result.current.results.find((item) => item.id.startsWith("resume:"));
      expect(resume).toBeDefined();
      expect(resume!.name).toBe("Resume: Fixing auth bug");
    });
  });

  it("falls back to agent name when session title is useless", async () => {
    (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        sessionId: "useless-title",
        agentId: "claude",
        worktreeId: null,
        title: "claude",
        projectId: "proj-1",
        savedAt: Date.now() - 1000,
      },
    ]);

    const { result, rerender } = renderHook(() => usePanelPalette());
    await vi.waitFor(() => {
      rerender();
      const resume = result.current.results.find((item) => item.id.startsWith("resume:"));
      expect(resume).toBeDefined();
      expect(resume!.name).toBe("Resume Claude session");
    });
  });

  it("formats resume session description with model and time", async () => {
    (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        sessionId: "abc12345-6789",
        agentId: "claude",
        worktreeId: null,
        title: null,
        projectId: "proj-1",
        savedAt: Date.now() - 7200000,
        agentModelId: "claude-opus-4-5",
      },
    ]);

    const { result, rerender } = renderHook(() => usePanelPalette());
    await vi.waitFor(() => {
      rerender();
      const resume = result.current.results.find((item) => item.id.startsWith("resume:"));
      expect(resume).toBeDefined();
      expect(resume!.description).toContain("Opus 4.5");
      expect(resume!.description).toContain("ago");
    });
  });

  describe("browsable resume list (#10851)", () => {
    const makeSession = (overrides: Record<string, unknown>) => ({
      agentId: "claude",
      worktreeId: null,
      title: null,
      projectId: "proj-1",
      savedAt: Date.now() - 1000,
      ...overrides,
    });

    it("caps the resume shelf at the 5 most recent sessions", async () => {
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue(
        Array.from({ length: 8 }, (_, i) =>
          makeSession({ sessionId: `s-${i}`, savedAt: Date.now() - i * 1000 })
        )
      );

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const resume = result.current.results.filter((item) => item.id.startsWith("resume:"));
        expect(resume).toHaveLength(5);
        // Records arrive newest-first; the shelf keeps the head of the list.
        expect(resume.map((item) => item.id)).toEqual([
          "resume:s-0",
          "resume:s-1",
          "resume:s-2",
          "resume:s-3",
          "resume:s-4",
        ]);
      });
    });

    it("fetches sessions across all worktrees (unscoped list call)", async () => {
      const listSpy = window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>;
      renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        expect(listSpy).toHaveBeenCalled();
      });
      // No worktree-id argument — the renderer no longer scopes to the active worktree.
      expect(listSpy.mock.calls[0]?.[0]).toBeUndefined();
    });

    it("excludes sessions belonging to another project", async () => {
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
        makeSession({ sessionId: "mine", projectId: "proj-1" }),
        makeSession({ sessionId: "theirs", projectId: "other-proj" }),
      ]);

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const ids = result.current.results.map((item) => item.id);
        expect(ids).toContain("resume:mine");
        expect(ids).not.toContain("resume:theirs");
      });
    });

    it("keeps legacy null-project records only when their worktree resolves", async () => {
      worktreeState.worktrees = new Map([["wt-1", { id: "wt-1", name: "Feature X" }]]);
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
        makeSession({ sessionId: "legacy-live", projectId: null, worktreeId: "wt-1" }),
        makeSession({ sessionId: "legacy-gone", projectId: null, worktreeId: "wt-missing" }),
        makeSession({ sessionId: "legacy-none", projectId: null, worktreeId: null }),
      ]);

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const ids = result.current.results.map((item) => item.id);
        expect(ids).toContain("resume:legacy-live");
        expect(ids).not.toContain("resume:legacy-gone");
        expect(ids).not.toContain("resume:legacy-none");
      });
    });

    it("excludes a record whose worktree was removed from the shelf", async () => {
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
        makeSession({ sessionId: "orphan", worktreeId: "wt-removed", branch: "old-branch" }),
        makeSession({ sessionId: "fresh", projectId: "proj-1" }),
      ]);

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const ids = result.current.results.map((item) => item.id);
        // Stale entries can't launch, so the short shelf drops them; the
        // dedicated resume palette is where they remain visible (greyed).
        expect(ids).toContain("resume:fresh");
        expect(ids).not.toContain("resume:orphan");
      });
    });

    it("resolves live worktree name and branch", async () => {
      worktreeState.worktrees = new Map([
        ["wt-1", { id: "wt-1", name: "Feature X", branch: "feature/x" }],
      ]);
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
        makeSession({ sessionId: "live", worktreeId: "wt-1" }),
      ]);

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const resume = result.current.results.find((item) => item.id === "resume:live");
        expect(resume).toBeDefined();
        expect(resume!.isStale).toBe(false);
        expect(resume!.worktreeName).toBe("Feature X");
        expect(resume!.branchName).toBe("feature/x");
      });
    });

    it("broadens search aliases to agent, branch, and worktree name", async () => {
      worktreeState.worktrees = new Map([
        ["wt-1", { id: "wt-1", name: "Feature X", branch: "feature/x" }],
      ]);
      (window.electron!.agentSessionHistory!.list as ReturnType<typeof vi.fn>).mockResolvedValue([
        makeSession({ sessionId: "aliased", worktreeId: "wt-1", title: "Some title" }),
      ]);

      const { result, rerender } = renderHook(() => usePanelPalette());
      await vi.waitFor(() => {
        rerender();
        const resume = result.current.results.find((item) => item.id === "resume:aliased");
        expect(resume).toBeDefined();
        expect(resume!.searchAliases).toEqual(
          expect.arrayContaining(["claude", "Claude", "Feature X", "feature/x"])
        );
      });
    });
  });

  it("still includes MORE_AGENTS when all agents are hidden", () => {
    getEffectiveAgentIdsMock.mockReturnValue([]);

    const { result } = renderHook(() => usePanelPalette());

    const ids = result.current.results.map((item) => item.id);
    expect(ids).toContain(MORE_AGENTS_PANEL_ID);
    const moreAgents = result.current.results.find((item) => item.id === MORE_AGENTS_PANEL_ID);
    expect(moreAgents?.category).toBe("agent");
  });

  it("works when no tool panel kinds exist", () => {
    getPanelKindIdsMock.mockReturnValue([]);

    const { result } = renderHook(() => usePanelPalette());

    const tools = result.current.results.filter((item) => item.category === "tool");
    expect(tools).toHaveLength(0);
    const agents = result.current.results.filter((item) => item.category === "agent");
    expect(agents.length).toBeGreaterThan(0);
  });

  it("handleSelect returns option immediately for agents with models (no model phase)", () => {
    getEffectiveAgentConfigMock.mockReturnValue({
      name: "Claude",
      iconId: "claude",
      color: "#f80",
      tooltip: "Claude agent",
      models: [
        { id: "sonnet", name: "Sonnet" },
        { id: "opus", name: "Opus" },
      ],
    });

    const { result } = renderHook(() => usePanelPalette());

    const claudeOption = result.current.results.find((item) => item.id === "agent:claude");
    expect(claudeOption).toBeDefined();

    const selected = result.current.handleSelect(claudeOption!);
    expect(selected).toBe(claudeOption);
  });

  it("confirmSelection returns option immediately for agents with models", () => {
    getEffectiveAgentConfigMock.mockReturnValue({
      name: "Claude",
      iconId: "claude",
      color: "#f80",
      tooltip: "Claude agent",
      models: [{ id: "sonnet", name: "Sonnet" }],
    });

    const { result } = renderHook(() => usePanelPalette());

    const selected = result.current.confirmSelection();
    expect(selected).toBeDefined();
    expect(selected!.id).toBe("agent:claude");
  });

  it("handleSelect dispatches agent setup wizard event and returns null for MORE_AGENTS", () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    const { result } = renderHook(() => usePanelPalette());

    const moreAgents = result.current.results.find((item) => item.id === MORE_AGENTS_PANEL_ID);
    expect(moreAgents).toBeDefined();

    const selected = result.current.handleSelect(moreAgents!);
    expect(selected).toBeNull();
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "daintree:open-agent-setup-wizard",
        detail: { returnToPanelPalette: true },
      })
    );
    dispatchSpy.mockRestore();
  });

  // The launched panel or the setup wizard takes the keyboard; the palette's
  // exit-time restore ~100ms later must not hand it back to the opener (#16923).
  describe("focus restore on a pick", () => {
    function expectClosedWithHandOff(): void {
      expect(closePaletteMock).toHaveBeenCalledTimes(1);
      expect(closePaletteMock).toHaveBeenCalledWith("panel");
      const receive = consumeDeferredPaletteFocusRestore();
      expect(receive).not.toBeNull();
      // The hand-off runs the palette's guarded restore, which only refocuses
      // the opener while nothing else holds the keyboard.
      const restore = vi.fn();
      receive!(restore);
      expect(restore).toHaveBeenCalledTimes(1);
      closePaletteMock.mockClear();
    }

    it("hands the restore to a launch picked by click or by Enter", () => {
      const { result } = renderHook(() => usePanelPalette());
      const browser = result.current.results.find((item) => item.id === "browser")!;

      expect(result.current.handleSelect(browser)).toBe(browser);
      expectClosedWithHandOff();

      const selected = result.current.confirmSelection();
      expect(selected).not.toBeNull();
      expect(selected).toBe(result.current.results[result.current.selectedIndex]);
      expectClosedWithHandOff();
    });

    it("hands the restore to the setup wizard a click or Enter opens", () => {
      const dispatchSpy = vi.spyOn(window, "dispatchEvent");
      const { result } = renderHook(() => usePanelPalette());
      const moreAgentsIndex = result.current.results.findIndex(
        (item) => item.id === MORE_AGENTS_PANEL_ID
      );
      expect(moreAgentsIndex).toBeGreaterThanOrEqual(0);
      const wizardEvents = () =>
        dispatchSpy.mock.calls.filter(
          ([event]) => (event as Event).type === "daintree:open-agent-setup-wizard"
        );

      expect(result.current.handleSelect(result.current.results[moreAgentsIndex]!)).toBeNull();
      expect(wizardEvents()).toHaveLength(1);
      expectClosedWithHandOff();

      act(() => result.current.setSelectedIndex(moreAgentsIndex));
      expect(result.current.confirmSelection()).toBeNull();
      expect(wizardEvents()).toHaveLength(2);
      expectClosedWithHandOff();
      dispatchSpy.mockRestore();
    });

    it("keeps the opener restore for a dismissal and for a stale row it swallows", () => {
      const { result } = renderHook(() => usePanelPalette());
      const browser = result.current.results.find((item) => item.id === "browser")!;

      expect(result.current.handleSelect({ ...browser, isStale: true })).toBeNull();
      expect(closePaletteMock).not.toHaveBeenCalled();
      expect(consumeDeferredPaletteFocusRestore()).toBeNull();

      act(() => result.current.close());
      expect(closePaletteMock).toHaveBeenCalledTimes(1);
      expect(consumeDeferredPaletteFocusRestore()).toBeNull();
    });
  });

  describe("agent availability", () => {
    it("sets installed=true for available agents", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["claude"]);
      cliAvailabilityState.availability = { claude: "ready" };

      const { result } = renderHook(() => usePanelPalette());

      const claude = result.current.results.find((item) => item.id === "agent:claude");
      expect(claude?.installed).toBe(true);
    });

    it("omits missing agents from the palette once availability is initialized", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["gemini"]);
      getEffectiveAgentConfigMock.mockReturnValue({
        name: "Gemini",
        iconId: "gemini",
        color: "#4285f4",
        tooltip: "Gemini agent",
      });
      cliAvailabilityState.availability = { gemini: "missing" };

      const { result } = renderHook(() => usePanelPalette());

      const gemini = result.current.results.find((item) => item.id === "agent:gemini");
      expect(gemini).toBeUndefined();
    });

    it("shows a plugin agent with undefined availability as installed=false, not hidden (#10560)", () => {
      // A plugin-contributed agent that CliAvailabilityService has not probed
      // has no availability entry. It must surface greyed-out, not vanish the
      // way an uninstalled built-in does.
      getEffectiveAgentIdsMock.mockReturnValue(["acme-agent"]);
      getEffectiveAgentConfigMock.mockReturnValue({
        name: "Acme Agent",
        iconId: "terminal",
        color: "#3366ff",
        tooltip: "Acme plugin agent",
      });
      cliAvailabilityState.availability = {};

      const { result } = renderHook(() => usePanelPalette());

      const acme = result.current.results.find((item) => item.id === "agent:acme-agent");
      expect(acme).toBeDefined();
      expect(acme?.installed).toBe(false);
    });

    it("shows a plugin agent even when its command is probed as missing (#10560)", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["acme-agent"]);
      getEffectiveAgentConfigMock.mockReturnValue({
        name: "Acme Agent",
        iconId: "terminal",
        color: "#3366ff",
      });
      cliAvailabilityState.availability = { "acme-agent": "missing" };

      const { result } = renderHook(() => usePanelPalette());

      const acme = result.current.results.find((item) => item.id === "agent:acme-agent");
      expect(acme).toBeDefined();
      expect(acme?.installed).toBe(false);
    });

    it("still defensively routes handleSelect to setup wizard when installed=false is passed", () => {
      // Missing agents are now filtered out of the palette entirely (issue #5117), but the
      // handleSelect branch guarding against `installed === false` is kept as a defensive
      // fallback — e.g. for stale options held in closures or future code paths.
      const dispatchSpy = vi.spyOn(window, "dispatchEvent");
      const { result } = renderHook(() => usePanelPalette());
      const syntheticOption = {
        id: "agent:gemini",
        name: "Gemini",
        iconId: "gemini",
        color: "#4285f4",
        category: "agent" as const,
        installed: false,
      };

      const selected = result.current.handleSelect(syntheticOption);
      expect(selected).toBeNull();
      expect(dispatchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "daintree:open-agent-setup-wizard",
          detail: { returnToPanelPalette: true },
        })
      );
      dispatchSpy.mockRestore();
    });

    it("handleSelect allows selection when installed is undefined (before init)", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["claude"]);
      cliAvailabilityState.isInitialized = false;

      const { result } = renderHook(() => usePanelPalette());

      const claude = result.current.results.find((item) => item.id === "agent:claude");
      expect(claude?.installed).toBeUndefined();

      const selected = result.current.handleSelect(claude!);
      expect(selected).toBe(claude);
    });
  });

  it("names an agent row by its agent id, so the icon gets the agent treatment (#16467)", () => {
    getEffectiveAgentIdsMock.mockReturnValue(["pi"]);
    getEffectiveAgentConfigMock.mockReturnValue({
      name: "Pi",
      iconId: "plugin-icon:acme.agents:./icons/pi.svg",
      color: "#3366ff",
      tooltip: "Pi",
    });

    const { result } = renderHook(() => usePanelPalette());

    expect(result.current.results.find((item) => item.id === "agent:pi")?.iconId).toBe("pi");
  });

  describe("pin-independent visibility (issue #5117)", () => {
    it("shows installed agents regardless of pin state", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["claude", "gemini"]);
      getEffectiveAgentConfigMock.mockImplementation((id: string) => ({
        name: id.charAt(0).toUpperCase() + id.slice(1),
        iconId: id,
        color: "#000",
        tooltip: `${id} agent`,
      }));
      cliAvailabilityState.availability = { claude: "ready", gemini: "installed" };

      const { result } = renderHook(() => usePanelPalette());

      const ids = result.current.results.map((item) => item.id);
      expect(ids).toContain("agent:claude");
      expect(ids).toContain("agent:gemini");
    });

    it("shows all agents before availability initializes (no premature filter)", () => {
      getEffectiveAgentIdsMock.mockReturnValue(["claude", "gemini"]);
      getEffectiveAgentConfigMock.mockImplementation((id: string) => ({
        name: id,
        iconId: id,
        color: "#000",
        tooltip: id,
      }));
      cliAvailabilityState.isInitialized = false;
      cliAvailabilityState.availability = {};

      const { result } = renderHook(() => usePanelPalette());

      const ids = result.current.results.map((item) => item.id);
      expect(ids).toContain("agent:claude");
      expect(ids).toContain("agent:gemini");
    });
  });
});
