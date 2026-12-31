import { describe, it, expect, beforeEach, vi } from "vitest";
import type { HydrationOptions } from "../stateHydration";
import { setWorktreeSelectionAccessor } from "@/store/storeAccessors";
import { isPanelAdoptionHeld } from "../stateHydration/panelRestoreGate";

const appClientMock = {
  hydrate: vi.fn(),
};

const getTmpDirMock = vi.fn().mockResolvedValue("/tmp");

const terminalClientMock = {
  getForProject: vi.fn(),
  reconnect: vi.fn(),
  reconnectBulk: vi.fn(),
  getSerializedStates: vi.fn(),
};

const worktreeClientMock = {
  getAll: vi.fn(),
  getAllWithStatus: vi.fn(),
};

const projectClientMock = {
  getTabGroups: vi.fn(),
  getTerminalSizes: vi.fn(),
  getDraftInputs: vi.fn(),
  setDraftInputs: vi.fn(),
  getInRepoPresets: vi.fn(),
};

const terminalConfigClientMock = {
  setScrollback: vi.fn(),
};

const layoutConfigState = { setLayoutConfig: vi.fn() };
const scrollbackState = { setScrollbackLines: vi.fn() };
const performanceState = { setPerformanceMode: vi.fn() };
const terminalInputState = {
  setHybridInputEnabled: vi.fn(),
  setHybridInputAutoFocus: vi.fn(),
};
const terminalStoreState = { setSpawnError: vi.fn() };
const projectStoreSetStateMock = vi.fn();
const loadScratchesMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@/clients", () => ({
  appClient: appClientMock,
  terminalClient: terminalClientMock,
  worktreeClient: worktreeClientMock,
  projectClient: projectClientMock,
  systemClient: { getTmpDir: getTmpDirMock },
}));

vi.mock("@/clients/terminalConfigClient", () => ({
  terminalConfigClient: terminalConfigClientMock,
}));

vi.mock("@/store", () => ({
  useLayoutConfigStore: { getState: () => layoutConfigState },
  useScrollbackStore: { getState: () => scrollbackState },
  usePerformanceModeStore: { getState: () => performanceState },
  useTerminalInputStore: { getState: () => terminalInputState },
  usePanelStore: { getState: () => terminalStoreState },
}));

const adoptUnassignedGridPanels = vi.fn();
vi.mock("@/store/adoptUnassignedGridPanels", () => ({
  adoptUnassignedGridPanels: (id: string) => adoptUnassignedGridPanels(id),
}));

// The view's own list, which a replaced host can fill while panels restore.
let liveWorktrees: unknown[] = [];
let selectedWorktreeId: string | null = null;
vi.mock("@/store/createWorktreeStore", () => ({
  cleanupOrphanedTerminals: vi.fn(),
  getCurrentViewStoreOrNull: () => ({
    getState: () => ({
      isInitialized: liveWorktrees.length > 0,
      worktrees: new Map(liveWorktrees.map((wt, i) => [i, wt])),
    }),
  }),
}));

vi.mock("@/store/projectStore", () => ({
  useProjectStore: { setState: projectStoreSetStateMock },
}));

vi.mock("@/store/scratchStore", () => ({
  useScratchStore: { getState: () => ({ loadScratches: loadScratchesMock }) },
}));

vi.mock("@/store/userAgentRegistryStore", () => ({
  useUserAgentRegistryStore: {
    getState: () => ({ initialize: vi.fn().mockResolvedValue(undefined) }),
  },
}));

vi.mock("@/services/KeybindingService", () => ({
  keybindingService: { loadOverrides: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    fetchAndRestore: vi.fn().mockResolvedValue(undefined),
    restoreFetchedState: vi.fn().mockResolvedValue(undefined),
    initializeBackendTier: vi.fn(),
    get: vi.fn().mockReturnValue(null),
    setGPUHardwareAvailable: vi.fn(),
    setTargetSize: vi.fn(),
    notifyScrollbackRestoreListeners: vi.fn(),
    addInstanceDestroyedListener: vi.fn(() => () => {}),
    notifyRestoreSettledWaiters: vi.fn(),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/lib/notify", () => ({ notify: vi.fn().mockReturnValue("notification-id") }));

const { hydrateAppState } = await import("../stateHydration");
// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock so restore reaches it through the accessor.
const { load: loadTerminalService } =
  await import("@/services/terminal/terminalInstanceServiceAccessor");
await loadTerminalService();

const terminalConfig = { scrollbackLines: 1000, performanceMode: false };
const agentSettings = { agents: {} };

const gitProject = {
  id: "project-1",
  path: "/project",
  name: "project-1",
  lastOpened: 0,
};

/** The host's answer for a workspace it has classified as having a repository. */
function hostReports(worktrees: unknown[], gitBacked: boolean | null = null) {
  return { worktrees, gitBacked };
}

async function hydrateWith(payload: {
  project: unknown;
  workspaceId?: string;
  activeWorktreeId?: string;
  terminals?: unknown[];
  addPanel?: HydrationOptions["addPanel"];
}): Promise<{ setActiveWorktree: ReturnType<typeof vi.fn> }> {
  appClientMock.hydrate.mockResolvedValue({
    appState: { terminals: payload.terminals ?? [], activeWorktreeId: payload.activeWorktreeId },
    terminalConfig,
    project: payload.project,
    workspaceId: payload.workspaceId,
    agentSettings,
  });

  const setActiveWorktree = vi.fn((id: string | null) => {
    selectedWorktreeId = id;
  });
  await hydrateAppState({
    addPanel: payload.addPanel ?? vi.fn().mockResolvedValue("panel-id"),
    setActiveWorktree,
    loadRecipes: vi.fn().mockResolvedValue(undefined),
    openDiagnosticsDock: vi.fn(),
  });
  return { setActiveWorktree };
}

describe("hydrateAppState active-worktree selection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    liveWorktrees = [];
    selectedWorktreeId = null;
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: selectedWorktreeId,
      restoreWorktreeId: null,
    }));
    terminalClientMock.getForProject.mockResolvedValue([]);
    terminalClientMock.reconnect.mockResolvedValue({ exists: false });
    terminalClientMock.reconnectBulk.mockResolvedValue({});
    terminalClientMock.getSerializedStates.mockRejectedValue(new Error("unavailable"));
    worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([]));
    projectClientMock.getTabGroups.mockResolvedValue([]);
    projectClientMock.getTerminalSizes.mockResolvedValue({});
    projectClientMock.getDraftInputs.mockResolvedValue({});
    projectClientMock.getInRepoPresets.mockResolvedValue({});
  });

  // A scratch owns a workspace but no project row, and `activeWorktreeId` is one
  // app-global value: adopting the last git-backed project's worktree here leaves
  // the grid rendering a bucket nothing can land in, and every worktree-resolving
  // action refusing with "Worktree not found".
  it("leaves the selection unset in a scratch workspace", async () => {
    const { setActiveWorktree } = await hydrateWith({
      project: null,
      workspaceId: "scratch-uuid",
      activeWorktreeId: "/other/project/worktree",
    });
    expect(setActiveWorktree).not.toHaveBeenCalled();
  });

  // The worktree list is authoritative for a project and irrelevant here: a
  // workspace that cannot have worktrees must ignore one even when it arrives
  // populated (a stale or cross-workspace answer).
  it("leaves the selection unset in a scratch workspace even when a worktree list arrives", async () => {
    worktreeClientMock.getAllWithStatus.mockResolvedValue(
      hostReports([{ id: "wt-foreign", name: "main", isMainWorktree: true }], true)
    );
    const { setActiveWorktree } = await hydrateWith({
      project: null,
      workspaceId: "scratch-uuid",
      activeWorktreeId: "wt-foreign",
    });
    expect(setActiveWorktree).not.toHaveBeenCalled();
    expect(adoptUnassignedGridPanels).not.toHaveBeenCalled();
  });

  it.each([{ gitBacked: false }, {}])(
    "files restored panels under main once the folder has a repository (row: %o, #18591)",
    async (row) => {
      worktreeClientMock.getAllWithStatus.mockResolvedValue(
        hostReports([{ id: "/project", name: "main", isMainWorktree: true }], true)
      );
      await hydrateWith({
        project: { ...gitProject, ...row },
        workspaceId: gitProject.id,
      });
      expect(adoptUnassignedGridPanels).toHaveBeenCalledExactlyOnceWith("/project");
    }
  );

  it("files panels still restoring when the repository arrives, after the last one (#18591)", async () => {
    const order: string[] = [];
    adoptUnassignedGridPanels.mockImplementationOnce(() => order.push("adopt"));
    // The list prefetched at the start answers "no repository"; the replacement
    // host reports main while the panel is still being added.
    worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], false));
    const addPanel = vi.fn(async () => {
      liveWorktrees = [{ id: "/project", isMainWorktree: true }];
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("restored");
      return "browser-1";
    });

    await hydrateWith({
      project: { ...gitProject, gitBacked: false },
      workspaceId: gitProject.id,
      terminals: [{ id: "browser-1", kind: "browser", title: "Docs", location: "grid" }],
      addPanel,
    });

    expect(order).toEqual(["restored", "adopt"]);
    expect(adoptUnassignedGridPanels).toHaveBeenCalledExactlyOnceWith("/project");
  });

  it.each([
    ["its saved selection", {}, "wt-feature", "wt-feature"],
    ["main when the saved selection is another project's", {}, "/other/project", "/project"],
    [
      "main when the row still says there is no git",
      { gitBacked: false },
      "wt-feature",
      "/project",
    ],
  ])(
    "files unassigned panels under %s when the list comes late (#18591)",
    async (_name, row, activeWorktreeId, expected) => {
      worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], null));
      let heldDuringRestore = false;
      let heldAtAdoption = true;
      adoptUnassignedGridPanels.mockImplementationOnce(() => {
        heldAtAdoption = isPanelAdoptionHeld();
      });

      await hydrateWith({
        project: { ...gitProject, ...row },
        workspaceId: gitProject.id,
        activeWorktreeId,
        terminals: [{ id: "browser-1", kind: "browser", title: "Docs", location: "grid" }],
        addPanel: async () => {
          heldDuringRestore = isPanelAdoptionHeld();
          liveWorktrees = [
            { id: "wt-feature", isMainWorktree: false },
            { id: "/project", isMainWorktree: true },
          ];
          return "browser-1";
        },
      });

      expect(adoptUnassignedGridPanels).toHaveBeenCalledExactlyOnceWith(expected);
      expect({ heldDuringRestore, heldAtAdoption }).toEqual({
        heldDuringRestore: true,
        heldAtAdoption: false,
      });
    }
  );

  it.each([
    ["the worktree another screen selected meanwhile", "wt-feature"],
    ["main when nothing is selected", null],
  ])("files unassigned panels under %s, with no saved selection (#18591)", async (_name, live) => {
    worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], null));

    const { setActiveWorktree } = await hydrateWith({
      project: gitProject,
      workspaceId: gitProject.id,
      terminals: [{ id: "browser-1", kind: "browser", title: "Docs", location: "grid" }],
      addPanel: async () => {
        liveWorktrees = [
          { id: "/project", isMainWorktree: true },
          { id: "wt-feature", isMainWorktree: false },
        ];
        selectedWorktreeId = live;
        return "browser-1";
      },
    });

    expect(setActiveWorktree).not.toHaveBeenCalled();
    expect(adoptUnassignedGridPanels).toHaveBeenCalledExactlyOnceWith(live ?? "/project");
  });

  it("never files panels under a worktree deleted since the prefetch (#18591)", async () => {
    worktreeClientMock.getAllWithStatus.mockResolvedValue(
      hostReports(
        [
          { id: "wt-deleted", name: "gone", isMainWorktree: false },
          { id: "/project", name: "main", isMainWorktree: true },
        ],
        true
      )
    );
    // Its row stays selected while a terminal survives it.
    liveWorktrees = [
      { id: "wt-other", isMainWorktree: false },
      { id: "/project", isMainWorktree: true },
    ];

    await hydrateWith({
      project: gitProject,
      workspaceId: gitProject.id,
      activeWorktreeId: "wt-deleted",
    });

    expect(selectedWorktreeId).toBe("wt-deleted");
    expect(adoptUnassignedGridPanels).toHaveBeenCalledExactlyOnceWith("/project");
  });

  it("hands panel adoption back when the restore fails (#18591)", async () => {
    appClientMock.hydrate.mockRejectedValueOnce(new Error("no answer"));
    await hydrateAppState({
      addPanel: vi.fn(),
      setActiveWorktree: vi.fn(),
      loadRecipes: vi.fn(),
      openDiagnosticsDock: vi.fn(),
    }).catch(() => {});
    expect(isPanelAdoptionHeld()).toBe(false);
  });

  describe("a row that predates its promotion (#18591)", () => {
    type Row = { id: string; gitBacked?: boolean };
    type Slice = { projects: Row[]; currentProject: Row | null };

    // Replays the store writes over a store that already heard the promotion.
    const storeAfterHydration = async (gitBacked: boolean | null) => {
      worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], gitBacked));
      const other = { id: "other", gitBacked: false };
      let store: Slice = { projects: [gitProject, other], currentProject: gitProject };
      projectStoreSetStateMock.mockImplementation((update: (state: Slice) => Partial<Slice>) => {
        store = { ...store, ...update(store) };
      });
      try {
        await hydrateWith({
          project: { ...gitProject, gitBacked: false },
          workspaceId: gitProject.id,
        });
      } finally {
        projectStoreSetStateMock.mockReset();
      }
      return store;
    };

    it("doesn't undo the promotion once the host lists a repository", async () => {
      const store = await storeAfterHydration(true);
      expect(store.currentProject?.gitBacked).toBeUndefined();
      expect(store.projects.map((p) => p.gitBacked)).toEqual([undefined, false]);
    });

    it.each([false, null])("stays as it is while the host answers %s", async (verdict) => {
      const store = await storeAfterHydration(verdict);
      expect(store.currentProject?.gitBacked).toBe(false);
    });
  });

  it("leaves the selection unset in a project opened without git", async () => {
    const { setActiveWorktree } = await hydrateWith({
      project: { ...gitProject, gitBacked: false },
      workspaceId: gitProject.id,
      activeWorktreeId: "/other/project/worktree",
    });
    expect(setActiveWorktree).not.toHaveBeenCalled();
  });

  // A rejected `worktree:get-all-with-status` resolves to the `null` sentinel,
  // which is the other spelling of "unknown" — same outcome as the empty list
  // in the #11650 cases below. The host never answered, so it never said "no repository" either.
  it("keeps the saved selection when the worktree fetch fails outright", async () => {
    worktreeClientMock.getAllWithStatus.mockRejectedValue(new Error("host unavailable"));
    const { setActiveWorktree } = await hydrateWith({
      project: gitProject,
      workspaceId: gitProject.id,
      activeWorktreeId: "wt-saved",
    });
    expect(setActiveWorktree).toHaveBeenCalledExactlyOnceWith("wt-saved");
  });

  it("restores the saved selection when it is present in a known worktree list", async () => {
    worktreeClientMock.getAllWithStatus.mockResolvedValue(
      hostReports(
        [
          { id: "wt-main", name: "main", isMainWorktree: true },
          { id: "wt-feature", name: "feature", isMainWorktree: false },
        ],
        true
      )
    );
    const { setActiveWorktree } = await hydrateWith({
      project: gitProject,
      workspaceId: gitProject.id,
      activeWorktreeId: "wt-feature",
    });
    expect(setActiveWorktree).toHaveBeenCalledExactlyOnceWith("wt-feature");
  });

  it("falls back to the main worktree when the saved selection is gone", async () => {
    worktreeClientMock.getAllWithStatus.mockResolvedValue(
      hostReports(
        [
          { id: "wt-feature", name: "feature", isMainWorktree: false },
          { id: "wt-main", name: "main", isMainWorktree: true },
        ],
        true
      )
    );
    const { setActiveWorktree } = await hydrateWith({
      project: gitProject,
      workspaceId: gitProject.id,
      activeWorktreeId: "wt-deleted",
    });
    expect(setActiveWorktree).toHaveBeenCalledExactlyOnceWith("wt-main");
  });

  // #11650. The row's discriminator cannot tell these two apart — both carry no
  // `gitBacked` field, which `isGitBackedProject` reads as git-backed — so the
  // pair only diverges on what the host reports. Asserting them together is the
  // point: the fix must split them, and must not do it by making the unknown
  // case conservative (that would resurrect #11234).
  describe("a project row with no gitBacked discriminator", () => {
    it("keeps the saved selection while the host has not classified the folder", async () => {
      worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], null));
      const { setActiveWorktree } = await hydrateWith({
        project: gitProject,
        workspaceId: gitProject.id,
        activeWorktreeId: "wt-foreign",
      });
      expect(setActiveWorktree).toHaveBeenCalledExactlyOnceWith("wt-foreign");
    });

    it("ignores the saved selection once the host reports no repository", async () => {
      worktreeClientMock.getAllWithStatus.mockResolvedValue(hostReports([], false));
      const { setActiveWorktree } = await hydrateWith({
        project: gitProject,
        workspaceId: gitProject.id,
        activeWorktreeId: "wt-foreign",
      });
      expect(setActiveWorktree).not.toHaveBeenCalled();
    });
  });
});
