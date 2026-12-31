// @vitest-environment jsdom
/**
 * #11054 — the dock only renders kinds it can host (`isDockPanel`). A dock
 * request for a non-dockable kind must be redirected to the grid by
 * `addPanel`, not honored, or the panel strands invisibly (still persisted,
 * still counted, unreachable). Because state hydration funnels persisted
 * non-PTY panels through this same `addPanel` path
 * (`buildArgsForNonPtyRecreation` → `addPanel`), the redirect also rescues
 * already-stranded panels on restart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/clients", () => ({
  terminalClient: {
    spawn: vi.fn().mockResolvedValue(undefined),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn().mockResolvedValue(undefined),
    trash: vi.fn().mockResolvedValue(undefined),
    restore: vi.fn().mockResolvedValue(undefined),
    onData: vi.fn(),
    onExit: vi.fn(),
    onAgentStateChanged: vi.fn(),
  },
  appClient: {
    setState: vi.fn().mockResolvedValue(undefined),
  },
  projectClient: {
    getTerminals: vi.fn().mockResolvedValue([]),
    setTerminals: vi.fn().mockResolvedValue(undefined),
    getSettings: vi.fn().mockResolvedValue(null),
  },
  agentSettingsClient: {
    get: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    get: vi.fn(() => null),
    cleanup: vi.fn(),
    destroy: vi.fn(),
    detachForProjectSwitch: vi.fn(),
    suppressResizesDuringProjectSwitch: vi.fn(),
    applyRendererPolicy: vi.fn(),
    onPanelBackgrounded: vi.fn(),
    prewarmTerminal: vi.fn(),
    sendPtyResize: vi.fn(),
    setInputLocked: vi.fn(),
    wake: vi.fn(),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/lib/notify", () => ({
  notify: vi.fn(() => "mock-notification-id"),
}));

vi.mock("@/store/terminalInputStore", () => ({
  useTerminalInputStore: {
    getState: () => ({ clearAllDraftInputs: vi.fn() }),
  },
}));

// jsdom provides `window`; define a partial `electron` bridge via
// defineProperty (its descriptor value is untyped) so the store's clients can
// resolve without an unsafe cast on the typed global shim.
Object.defineProperty(window, "electron", {
  configurable: true,
  value: {
    terminal: {
      spawn: vi.fn().mockResolvedValue(undefined),
      trash: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      restore: vi.fn().mockResolvedValue(undefined),
    },
    globalEnv: {
      get: vi.fn().mockResolvedValue({}),
    },
  },
});

import { usePanelStore } from "../panelStore";
import { restorePendingDockPanels } from "../reconcileDockMembership";
import { buildArgsForNonPtyRecreation } from "@/utils/stateHydration/statePatcher";
import { setWorktreeSelectionAccessor } from "@/store/storeAccessors";
import {
  clearPanelKindRegistry,
  registerPanelKind,
  type PanelKindConfig,
} from "@shared/config/panelKindRegistry";

function resetState() {
  usePanelStore.setState((s) => ({
    ...s,
    panelsById: {},
    panelIds: [],
    trashedTerminals: new Map(),
    backgroundedTerminals: new Map(),
    tabGroups: new Map(),
    focusedId: null,
    previousFocusedId: null,
    maximizedId: null,
    activeDockTerminalId: null,
    pingedId: null,
    commandQueue: [],
    commandQueueCountById: {},
    mruList: [],
  }));
}

describe("panelStore.addPanel dockability guard (#11054)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
  });

  afterEach(() => {
    resetState();
  });

  it("redirects a dock request for a non-dockable kind (review) to the grid", async () => {
    const id = await usePanelStore.getState().addPanel({ kind: "review", location: "dock" });

    expect(id).toBeTruthy();
    const panel = usePanelStore.getState().panelsById[id!];
    expect(panel?.location).toBe("grid");
    // Rescued to a visible grid slot, not left with dock-flavored hidden state.
    expect(panel?.isVisible).toBe(true);
  });

  it("activates the dock for a dev-preview created there", async () => {
    const id = await usePanelStore
      .getState()
      .addPanel({ kind: "dev-preview", location: "dock", activateDockOnCreate: true });

    expect(id).toBeTruthy();
    const state = usePanelStore.getState();
    expect(state.panelsById[id!]?.location).toBe("dock");
    expect(state.activeDockTerminalId).toBe(id);
  });

  it("honors a dock request for a PTY kind (terminal)", async () => {
    const id = await usePanelStore
      .getState()
      .addPanel({ kind: "terminal", cwd: "/test", location: "dock" });

    expect(id).toBeTruthy();
    expect(usePanelStore.getState().panelsById[id!]?.location).toBe("dock");
  });

  it("does not activate the dock for a redirected (non-dockable) dock request", async () => {
    // The create-focus wrapper keys on the COMMITTED location: a review
    // requested into the dock is redirected to the grid, so it must NOT take
    // the dock-activation path — otherwise activeDockTerminalId would point at a
    // panel that isn't actually in the dock.
    const id = await usePanelStore
      .getState()
      .addPanel({ kind: "review", location: "dock", activateDockOnCreate: true });

    expect(id).toBeTruthy();
    const state = usePanelStore.getState();
    expect(state.panelsById[id!]?.location).toBe("grid");
    expect(state.activeDockTerminalId).toBeNull();
  });

  it("redirects a restore-shaped dock request (preserved id + saved dock location) to the grid", async () => {
    // This is the addPanel-contract half of the hydration rescue, not a full
    // restart. On restart, `buildArgsForNonPtyRecreation` (statePatcher.ts)
    // forwards a persisted non-PTY panel's saved `location`, and
    // `restorePanelsPhase` calls `addPanel` with the restored id/config (the
    // latter covered by the mocked-addPanel hydration tests in
    // stateHydration.panelRehydration). Here we prove the other half: given a
    // restore-shaped dock request, addPanel redirects it to the grid while
    // preserving the id — so a previously stranded panel comes back instead of
    // carrying invisible dock state forever.
    const id = await usePanelStore.getState().addPanel({
      kind: "review",
      location: "dock",
      requestedId: "stranded-review-1",
    });

    expect(id).toBe("stranded-review-1");
    expect(usePanelStore.getState().panelsById["stranded-review-1"]?.location).toBe("grid");
  });
});

describe("panelStore.addPanel dockability for plugin kinds (#11332)", () => {
  const makePluginConfig = (id: string, dockable?: boolean): PanelKindConfig => ({
    id,
    name: `Plugin ${id}`,
    iconId: "puzzle",
    color: "#123456",
    hasPty: false,
    canRestart: false,
    canConvert: false,
    extensionId: "ext-a",
    ...(dockable !== undefined ? { dockable } : {}),
  });

  // Extension kinds are intentionally excluded from the `AddPanelOptions` union
  // (a `kind: string` member would defeat discriminated-union narrowing for
  // built-in kinds). Widen at this spawn boundary, the documented pattern used
  // by `panelCoreActions.ts` for launching a custom kind.
  const spawnPluginPanel = (kind: string, location: "dock" | "grid") => {
    const addPanel = usePanelStore.getState().addPanel;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- documented extension-panel spawn boundary (mirrors panelCoreActions.ts)
    return addPanel({ kind, location } as Parameters<typeof addPanel>[0]);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
  });

  afterEach(() => {
    resetState();
    clearPanelKindRegistry();
  });

  it("honors a dock request for a plugin kind that is dockable by default", async () => {
    registerPanelKind(makePluginConfig("ext-a.viewer"));

    const id = await spawnPluginPanel("ext-a.viewer", "dock");

    expect(id).toBeTruthy();
    expect(usePanelStore.getState().panelsById[id!]?.location).toBe("dock");
  });

  it("redirects a dock request for a plugin kind that opts out (dockable:false) to the grid", async () => {
    registerPanelKind(makePluginConfig("ext-a.viewer", false));

    const id = await spawnPluginPanel("ext-a.viewer", "dock");

    expect(id).toBeTruthy();
    expect(usePanelStore.getState().panelsById[id!]?.location).toBe("grid");
  });
});

describe("panelStore.addPanel worktree adoption on dock→grid rescue (#11375 point 3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: "wt-active",
      restoreWorktreeId: null,
    }));
  });

  afterEach(() => {
    resetState();
    setWorktreeSelectionAccessor(() => ({ activeWorktreeId: null, restoreWorktreeId: null }));
  });

  it("a worktree-less dock request for a non-dockable kind adopts the active worktree", async () => {
    // Without adoption the rescued panel lands worktree-less in the global-only
    // grid bucket — invisible while a worktree is active (#11290), worse than
    // the dock stranding the rescue fixes.
    const id = await usePanelStore.getState().addPanel({ kind: "review", location: "dock" });

    expect(id).toBeTruthy();
    const panel = usePanelStore.getState().panelsById[id!];
    expect(panel?.location).toBe("grid");
    expect(panel?.worktreeId).toBe("wt-active");
    // The adopted-worktree panel is treated as in the active worktree, so it
    // renders (running), not backgrounded.
    expect(panel?.isVisible).toBe(true);
  });

  it("does not override an explicit worktree when rescuing to the grid", async () => {
    const id = await usePanelStore
      .getState()
      .addPanel({ kind: "review", location: "dock", worktreeId: "wt-explicit" });

    expect(usePanelStore.getState().panelsById[id!]?.worktreeId).toBe("wt-explicit");
  });

  it("does not adopt a worktree for a dockable kind honored in the dock", async () => {
    // No redirect happened, so no adoption — a global dock panel stays global.
    const id = await usePanelStore.getState().addPanel({ kind: "file", location: "dock" });

    const panel = usePanelStore.getState().panelsById[id!];
    expect(panel?.location).toBe("dock");
    expect(panel?.worktreeId).toBeUndefined();
  });
});

describe("docked plugin panels across a cold restart (#13907)", () => {
  const pluginConfig = (dockable?: boolean): PanelKindConfig => ({
    id: "ext-a.viewer",
    name: "Viewer",
    iconId: "puzzle",
    color: "#123456",
    hasPty: false,
    canRestart: false,
    canConvert: false,
    extensionId: "ext-a",
    ...(dockable !== undefined ? { dockable } : {}),
  });

  // Same path boot takes: the saved entry goes through the builder, then addPanel.
  const restore = (worktreeId?: string) => {
    const args = buildArgsForNonPtyRecreation(
      {
        id: "plugin-1",
        kind: "ext-a.viewer",
        title: "Viewer",
        location: "dock",
        pluginId: "ext-a",
        worktreeId,
      } as Parameters<typeof buildArgsForNonPtyRecreation>[0],
      "ext-a.viewer" as Parameters<typeof buildArgsForNonPtyRecreation>[1],
      "/project",
      "wt-active"
    );
    return usePanelStore.getState().addPanel(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- builder args are AddTerminalArgs; addPanel takes the narrower options union
      args as Parameters<ReturnType<typeof usePanelStore.getState>["addPanel"]>[0]
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetState();
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: "wt-active",
      restoreWorktreeId: null,
    }));
  });

  afterEach(() => {
    resetState();
    clearPanelKindRegistry();
    setWorktreeSelectionAccessor(() => ({ activeWorktreeId: null, restoreWorktreeId: null }));
  });

  it("returns a restored dock panel to the dock with its saved worktree once the kind registers", async () => {
    await restore("wt-saved");
    expect(usePanelStore.getState().panelsById["plugin-1"]).toMatchObject({
      location: "grid",
      pendingDockWorktreeId: "wt-saved",
    });

    registerPanelKind(pluginConfig());
    restorePendingDockPanels();

    const panel = usePanelStore.getState().panelsById["plugin-1"];
    expect(panel?.location).toBe("dock");
    expect(panel?.worktreeId).toBe("wt-saved");
    expect(panel?.pendingDockWorktreeId).toBeUndefined();
    expect(usePanelStore.getState().panelIdsByWorktreeId["wt-saved"]).toContain("plugin-1");
    expect(usePanelStore.getState().panelIdsByWorktreeId["wt-active"] ?? []).not.toContain(
      "plugin-1"
    );
  });

  it("restores a project-scoped panel with no worktree instead of the active one", async () => {
    await restore(undefined);
    expect(usePanelStore.getState().panelsById["plugin-1"]?.worktreeId).toBe("wt-active");

    registerPanelKind(pluginConfig());
    restorePendingDockPanels();

    const panel = usePanelStore.getState().panelsById["plugin-1"];
    expect(panel?.location).toBe("dock");
    expect(panel?.worktreeId).toBeUndefined();
  });

  it("keeps waiting while the kind is still unregistered", async () => {
    await restore("wt-saved");

    restorePendingDockPanels();

    expect(usePanelStore.getState().panelsById["plugin-1"]).toMatchObject({
      location: "grid",
      pendingDockWorktreeId: "wt-saved",
    });
  });

  it("leaves a panel in the grid when its kind registers as non-dockable", async () => {
    await restore("wt-saved");

    registerPanelKind(pluginConfig(false));
    restorePendingDockPanels();

    const panel = usePanelStore.getState().panelsById["plugin-1"];
    expect(panel?.location).toBe("grid");
    expect(panel?.pendingDockWorktreeId).toBeUndefined();
  });

  it("files an unassigned one under the active worktree when its kind can't dock (#18591)", async () => {
    // Restored while the folder had no repository, so with nothing selected.
    setWorktreeSelectionAccessor(() => ({ activeWorktreeId: null, restoreWorktreeId: null }));
    await restore(undefined);
    usePanelStore.setState((s) => ({
      panelsById: {
        "plugin-1": { ...s.panelsById["plugin-1"]!, worktreeId: undefined },
      },
      panelIdsByWorktreeId: { __none__: ["plugin-1"] },
    }));
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: "wt-active",
      restoreWorktreeId: null,
    }));

    registerPanelKind(pluginConfig(false));
    restorePendingDockPanels();

    expect(usePanelStore.getState().panelsById["plugin-1"]).toMatchObject({
      location: "grid",
      worktreeId: "wt-active",
    });
    expect(usePanelStore.getState().panelIdsByWorktreeId).toEqual({ "wt-active": ["plugin-1"] });
  });

  it("does not leave a maximized placeholder pointing at a panel that left the grid", async () => {
    await restore("wt-saved");
    usePanelStore.setState({ maximizedId: "plugin-1", focusedId: "plugin-1" });

    registerPanelKind(pluginConfig());
    restorePendingDockPanels();

    const state = usePanelStore.getState();
    expect(state.panelsById["plugin-1"]?.location).toBe("dock");
    expect(state.maximizedId).toBeNull();
  });

  it("does not pull a panel back after it is filed under another worktree", async () => {
    await restore("wt-saved");
    usePanelStore.getState().moveTerminalToWorktree("plugin-1", "wt-other");

    registerPanelKind(pluginConfig());
    restorePendingDockPanels();

    expect(usePanelStore.getState().panelsById["plugin-1"]?.location).toBe("grid");
    expect(usePanelStore.getState().panelsById["plugin-1"]?.worktreeId).toBe("wt-other");
  });

  it("does not move a panel the user placed after restore", async () => {
    await restore("wt-saved");
    usePanelStore.getState().moveTerminalToPosition("plugin-1", 0, "grid", "wt-active");

    registerPanelKind(pluginConfig());
    restorePendingDockPanels();

    expect(usePanelStore.getState().panelsById["plugin-1"]?.location).toBe("grid");
  });
});
