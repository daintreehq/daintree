// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const projectClientMock = {
  getAll: vi.fn().mockResolvedValue([]),
  getCurrent: vi.fn().mockResolvedValue(null),
  add: vi.fn(),
  remove: vi.fn(),
  update: vi.fn(),
  switch: vi.fn().mockResolvedValue(undefined),
  reopen: vi.fn().mockResolvedValue(undefined),
  openDialog: vi.fn(),
  onSwitch: vi.fn(() => () => {}),
  onWorktreeLoadStatus:
    vi.fn<
      (cb: (p: { projectId: string; worktreeLoadError: string | null }) => void) => () => void
    >(),
  getSettings: vi.fn(),
  saveSettings: vi.fn(),
  detectRunners: vi.fn(),
  close: vi.fn(),
  getStats: vi.fn(),
  setTerminals: vi.fn(),
  setTerminalSizes: vi.fn(),
  createFolder: vi.fn(),
};

vi.mock("@/clients", () => ({
  projectClient: projectClientMock,
}));

vi.mock("../resetStores", () => ({
  resetAllStoresForProjectSwitch: vi.fn().mockResolvedValue(undefined),
}));

let mockActiveWorktreeId: string | null = null;
vi.mock("../worktreeStore", () => ({
  useWorktreeSelectionStore: {
    getState: () => ({
      activeWorktreeId: mockActiveWorktreeId,
    }),
  },
}));

vi.mock("../panelStore", () => ({
  usePanelStore: {
    getState: () => ({
      terminals: [],
      panelsById: {},
      panelIds: [],
      tabGroups: new Map(),
    }),
  },
}));

vi.mock("../projectSettingsStore", () => ({
  useProjectSettingsStore: {
    getState: () => ({
      reset: vi.fn(),
      loadSettings: vi.fn().mockResolvedValue(undefined),
    }),
  },
  snapshotProjectSettings: vi.fn(),
  prePopulateProjectSettings: vi.fn(),
}));

vi.mock("../slices", () => ({
  flushPanelPersistence: vi.fn(),
}));

vi.mock("../persistence/panelPersistence", () => ({
  panelPersistence: {
    setProjectIdGetter: vi.fn(),
    getPreviousSnapshotMap: vi.fn(() => undefined),
    computeTerminalDelta: vi.fn(() => ({ changedIds: [], removedIds: [] })),
    computeTabGroupDelta: vi.fn(() => ({ changedIds: [], removedIds: [] })),
    flush: vi.fn(),
    whenIdle: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(),
  },
  panelToSnapshot: vi.fn((t: { id: string; kind: string }) => ({
    id: t.id,
    kind: t.kind,
  })),
}));

vi.mock("../persistence/draftInputPersistence", () => ({
  draftInputPersistence: {
    computeDelta: vi.fn(() => ({ changedIds: ["terminal-1"], removedIds: [] })),
    noteOutgoingSave: vi.fn(),
    forgetOutgoingSave: vi.fn(),
    flushAll: vi.fn(),
    primeProject: vi.fn(),
    whenIdle: vi.fn(() => Promise.resolve()),
    clearProject: vi.fn(),
  },
}));

vi.mock("@/lib/notify", () => ({
  notify: vi.fn(),
}));

vi.mock("@/utils/errorContext", () => ({
  logErrorWithContext: vi.fn(),
}));

vi.mock("@shared/utils/smokeTestTerminals", () => ({
  isSmokeTestTerminalId: vi.fn((id: string) => id.startsWith("smoke-test-")),
}));

vi.mock("@/services/projectSwitchRendererCache", () => ({
  prepareProjectSwitchRendererCache: vi.fn().mockReturnValue(null),
  cancelPreparedProjectSwitchRendererCache: vi.fn(),
}));

// Grids the outgoing-state builder should read, keyed by panel id. Absent =
// non-PTY panel (or one whose xterm is gone), which `get()` reports as null.
const mockTerminalGrids = new Map<string, { cols: number; rows: number }>();
vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    get: (id: string) => {
      const grid = mockTerminalGrids.get(id);
      return grid ? { terminal: grid } : null;
    },
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

const projectA = {
  id: "project-a",
  name: "Project A",
  path: "/tmp/project-a",
  emoji: "folder",
  lastOpened: Date.now(),
};

const projectB = {
  id: "project-b",
  name: "Project B",
  path: "/tmp/project-b",
  emoji: "folder",
  lastOpened: Date.now(),
};

beforeEach(async () => {
  mockActiveWorktreeId = null;
  mockTerminalGrids.clear();
  vi.resetModules();
  vi.clearAllMocks();
  // Fresh after the reset and the service mock never registers itself, so
  // load it before projectStore's peek() reads the terminal sizes.
  const { load } = await import("@/services/terminal/terminalInstanceServiceAccessor");
  await load();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("buildOutgoingState draft propagation (#4985)", () => {
  it("sends empty draftInputs when drafts were cleared before switch", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { useTerminalInputStore } = await import("../terminalInputStore");

    // Set up current project
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    // Set a draft then clear it (simulates typing + submitting)
    useTerminalInputStore.getState().setDraftInput("terminal-1", "hello", projectA.id);
    useTerminalInputStore.getState().clearDraftInput("terminal-1", projectA.id);

    // Switch away — the cleared draft state should still be sent as {}
    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectB.id,
      expect.objectContaining({ draftInputs: {} }),
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });

  it("sends non-empty draftInputs when drafts exist", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { useTerminalInputStore } = await import("../terminalInputStore");

    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    useTerminalInputStore.getState().setDraftInput("terminal-1", "hello world", projectA.id);

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectB.id,
      expect.objectContaining({ draftInputs: { "terminal-1": "hello world" } }),
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });

  it("threads draftDelta through the outgoing switch state (#11352)", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { useTerminalInputStore } = await import("../terminalInputStore");
    const { draftInputPersistence } = await import("../persistence/draftInputPersistence");

    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
    useTerminalInputStore.getState().setDraftInput("terminal-1", "hello", projectA.id);

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    // computeDelta receives the outgoing project's id and its live draft
    // snapshot (not a hand-fed fixture) — proving the real capture flows in.
    expect(draftInputPersistence.computeDelta).toHaveBeenCalledWith(projectA.id, {
      "terminal-1": "hello",
    });
    // What the switch saves is held as possibly saved, so a send that clears it
    // afterwards still removes it from the saved record (#18161).
    expect(draftInputPersistence.noteOutgoingSave).toHaveBeenCalledWith(
      projectA.id,
      { "terminal-1": "hello" },
      ["terminal-1"]
    );
    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectB.id,
      expect.objectContaining({ draftDelta: { changedIds: ["terminal-1"], removedIds: [] } }),
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });

  it("forgets the drafts a switch carried once it is answered (#18161)", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { useTerminalInputStore } = await import("../terminalInputStore");
    const { draftInputPersistence } = await import("../persistence/draftInputPersistence");

    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
    useTerminalInputStore.getState().setDraftInput("terminal-1", "hello", projectA.id);
    projectClientMock.switch.mockResolvedValueOnce({
      outcome: "focused-elsewhere",
      project: projectB,
      targetWindowId: 2,
    });

    await useProjectStore.getState().switchProject(projectB.id);
    await vi.waitFor(() =>
      expect(draftInputPersistence.forgetOutgoingSave).toHaveBeenCalledWith(projectA.id, {
        "terminal-1": "hello",
      })
    );
  });

  it("forgets the drafts a failed switch carried (#18161)", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { useTerminalInputStore } = await import("../terminalInputStore");
    const { draftInputPersistence } = await import("../persistence/draftInputPersistence");

    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
    useTerminalInputStore.getState().setDraftInput("terminal-1", "hello", projectA.id);
    projectClientMock.switch.mockRejectedValueOnce(new Error("refused"));

    await useProjectStore.getState().switchProject(projectB.id);
    await vi.waitFor(() =>
      expect(draftInputPersistence.forgetOutgoingSave).toHaveBeenCalledWith(projectA.id, {
        "terminal-1": "hello",
      })
    );
  });

  it("sends undefined outgoingState when no current project", async () => {
    const { useProjectStore } = await import("../projectStore");

    // No currentProject set
    useProjectStore.setState({ projects: [projectB], currentProject: null });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectB.id,
      undefined,
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });
});

describe("instant switch feedback: deferred snapshot + IPC", () => {
  const projectC = {
    id: "project-c",
    name: "Project C",
    path: "/tmp/project-c",
    emoji: "folder",
    lastOpened: Date.now(),
  };

  it("flips isSwitching synchronously but defers the snapshot + IPC to a later task", async () => {
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    // Call without awaiting: the busy flag must be set synchronously (so switch
    // feedback is immediate) while buildOutgoingState + the switch IPC are
    // deferred past the paint yield — the whole point of the reorder.
    const pending = useProjectStore.getState().switchProject(projectB.id);
    expect(useProjectStore.getState().isSwitching).toBe(true);
    expect(useProjectStore.getState().switchingToProjectId).toBe(projectB.id);
    expect(projectClientMock.switch).not.toHaveBeenCalled();

    await pending;
    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectB.id,
      expect.any(Object),
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });

  it("fires the IPC only for the last of two rapid non-awaited switches", async () => {
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB, projectC],
      currentProject: projectA,
    });

    // Both start before either resumes from the yield; the first must supersede
    // out at the post-yield requestId guard without firing a stale IPC.
    void useProjectStore.getState().switchProject(projectB.id);
    await useProjectStore.getState().switchProject(projectC.id);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(projectClientMock.switch).toHaveBeenCalledTimes(1);
    expect(projectClientMock.switch).toHaveBeenCalledWith(
      projectC.id,
      expect.any(Object),
      expect.objectContaining({
        trace: expect.objectContaining({ switchId: expect.any(String), entryPoint: "api" }),
      })
    );
  });

  it("keeps feedback instant even when the outgoing project is huge (snapshot deferred, not blocking)", async () => {
    const { setPanelStoreAccessor, getPanelStoreSnapshot } = await import("../storeAccessors");

    // Simulate a heavy project: a large panel graph so the outgoing-state
    // snapshot (buildOutgoingState maps/filters/serializes every panel) does
    // real, measurable work — the work that, before this change, ran on the
    // click BEFORE the busy flag was ever set.
    const N = 8000;
    const panelsById: Record<string, unknown> = {};
    const panelIds: string[] = [];
    for (let i = 0; i < N; i++) {
      const id = `panel-${i}`;
      panelsById[id] = {
        id,
        kind: "browser",
        location: "grid",
        browserUrl: `https://example.com/${i}`,
      };
      panelIds.push(id);
    }
    let snapshotCalls = 0;
    setPanelStoreAccessor(() => {
      snapshotCalls++;
      return { panelsById: panelsById as never, panelIds, tabGroups: new Map() };
    });

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    // Click → time to the busy flag being set (synchronous switch feedback).
    const t0 = performance.now();
    const pending = useProjectStore.getState().switchProject(projectB.id);
    const timeToFeedbackMs = performance.now() - t0;

    // PROOF (deterministic): the busy flag is up, but the heavy snapshot and the
    // IPC have NOT run yet — both are deferred past the paint yield.
    expect(useProjectStore.getState().isSwitching).toBe(true);
    expect(snapshotCalls).toBe(0);
    expect(projectClientMock.switch).not.toHaveBeenCalled();

    await pending;

    // The heavy snapshot ran (deferred) and produced the full payload.
    expect(snapshotCalls).toBeGreaterThan(0);
    expect(projectClientMock.switch).toHaveBeenCalledTimes(1);
    expect(projectClientMock.switch.mock.calls[0]![1].terminals).toHaveLength(N);

    // Quantify the traversal cost that no longer blocks first feedback.
    const snap = getPanelStoreSnapshot()!;
    const t1 = performance.now();
    const rebuilt = snap.panelIds
      .map((id) => snap.panelsById[id as keyof typeof snap.panelsById])
      .filter(Boolean)
      .map((p) => ({ id: (p as { id: string }).id, kind: (p as { kind: string }).kind }));
    const snapshotWorkMs = performance.now() - t1;
    expect(rebuilt).toHaveLength(N);

    // eslint-disable-next-line no-console -- intentional demonstration metric
    console.log(
      `[switch-responsiveness] N=${N} panels | time-to-feedback=${timeToFeedbackMs.toFixed(2)}ms | outgoing-snapshot work~${snapshotWorkMs.toFixed(2)}ms (now deferred past paint; pre-fix it ran BEFORE any feedback)`
    );

    // The deterministic assertions above prove the click's feedback did not
    // pay the snapshot cost. Avoid comparing sub-millisecond timings here:
    // on fast local runs the synthetic traversal can be cheaper than the
    // store update itself.
  });
});

/**
 * The switch is the ONLY thing that writes `terminalSizes`, and hydration reads
 * it to build each restored pane's xterm on the grid its PTY is already on
 * rather than xterm's 80×24 default (#11718). The writer was deleted as
 * collateral in `30ed7877f` and the map sat empty on disk for four months, so
 * these assert the payload actually carries grids — an outgoing state without
 * them is indistinguishable from the regression.
 */
describe("buildOutgoingState terminal sizes", () => {
  const switchWithPanels = async (
    panels: Record<string, { id: string; kind: string; title: string; location: string }>
  ) => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    setPanelStoreAccessor(() => ({
      panelsById: panels as never,
      panelIds: Object.keys(panels),
      tabGroups: new Map(),
    }));
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();
    return projectClientMock.switch.mock.calls[0]![1];
  };

  const terminalPanel = (id: string) => ({ id, kind: "terminal", title: id, location: "grid" });

  it("carries each live panel's current grid", async () => {
    mockTerminalGrids.set("t1", { cols: 203, rows: 51 });
    mockTerminalGrids.set("t2", { cols: 97, rows: 24 });
    const outgoing = await switchWithPanels({ t1: terminalPanel("t1"), t2: terminalPanel("t2") });
    expect(outgoing.terminalSizes).toEqual({
      t1: { cols: 203, rows: 51 },
      t2: { cols: 97, rows: 24 },
    });
  });

  it("omits panels with no live xterm rather than inventing a grid", async () => {
    // Both shapes that produce no instance: a kind that never has one (browser)
    // and a PTY panel whose instance is gone. A default invented for either
    // would restore the pane onto a grid its PTY is not on.
    mockTerminalGrids.set("t1", { cols: 203, rows: 51 });
    const outgoing = await switchWithPanels({
      t1: terminalPanel("t1"),
      t2: terminalPanel("t2"),
      "browser-1": { id: "browser-1", kind: "browser", title: "B", location: "grid" },
    });
    expect(outgoing.terminalSizes).toEqual({ t1: { cols: 203, rows: 51 } });
  });

  it("drops an implausible grid instead of persisting it", async () => {
    // A restore reads this map into xterm's constructor; a zero-column entry
    // would boot the pane on a geometry no PTY can be on.
    mockTerminalGrids.set("t1", { cols: 0, rows: 51 });
    mockTerminalGrids.set("t2", { cols: 97, rows: 24 });
    const outgoing = await switchWithPanels({ t1: terminalPanel("t1"), t2: terminalPanel("t2") });
    expect(outgoing.terminalSizes).toEqual({ t2: { cols: 97, rows: 24 } });
  });

  it("drops a collapsed grid a hidden pane reports (#12442)", async () => {
    // These grids ARE structurally valid — 2x1 is a grid xterm can hold, which
    // is why the collapse persisted through the old check and rebuilt the pane
    // at 2x1 on the next restore. What disqualifies them is that no pane was
    // ever showing them.
    mockTerminalGrids.set("t1", { cols: 2, rows: 1 });
    mockTerminalGrids.set("t2", { cols: 80, rows: 1 });
    mockTerminalGrids.set("t3", { cols: 302, rows: 90 });
    // A pane at the smallest supported size and the largest supported font.
    // Persisting it is the whole point: the map is a record of a measurement.
    mockTerminalGrids.set("t4", { cols: 23, rows: 4 });
    const outgoing = await switchWithPanels({
      t1: terminalPanel("t1"),
      t2: terminalPanel("t2"),
      t3: terminalPanel("t3"),
      t4: terminalPanel("t4"),
    });
    expect(outgoing.terminalSizes).toEqual({
      t3: { cols: 302, rows: 90 },
      t4: { cols: 23, rows: 4 },
    });
  });

  it("excludes panels the switch does not persist", async () => {
    // Same filter as `terminals`: a trashed pane is not restored, so a size for
    // it is dead weight in the map.
    mockTerminalGrids.set("t1", { cols: 203, rows: 51 });
    mockTerminalGrids.set("t-trash", { cols: 97, rows: 24 });
    const outgoing = await switchWithPanels({
      t1: terminalPanel("t1"),
      "t-trash": { id: "t-trash", kind: "terminal", title: "T", location: "trash" },
    });
    expect(outgoing.terminalSizes).toEqual({ t1: { cols: 203, rows: 51 } });
  });
});

describe("buildOutgoingState terminal/tabGroup snapshot (#5001)", () => {
  it("includes browser panel snapshots in outgoing terminals", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    const browserPanel = {
      id: "browser-1",
      kind: "browser",
      title: "Browser",
      location: "grid",
      browserUrl: "https://example.com",
    };
    setPanelStoreAccessor(() => ({
      panelsById: { "browser-1": browserPanel } as never,
      panelIds: ["browser-1"],
      tabGroups: new Map(),
    }));

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.terminals).toEqual([{ id: "browser-1", kind: "browser" }]);
  });

  it("excludes trash, assistant, and smoke-test panels but keeps parked ones", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    const panels = {
      "t-trash": { id: "t-trash", kind: "terminal", location: "trash" },
      "t-bg": { id: "t-bg", kind: "terminal", location: "background" },
      "t-assistant": { id: "t-assistant", kind: "assistant", location: "grid" },
      "smoke-test-1": { id: "smoke-test-1", kind: "terminal", location: "grid" },
      "t-keep": { id: "t-keep", kind: "browser", location: "grid" },
    } as never;
    setPanelStoreAccessor(() => ({
      panelsById: panels,
      panelIds: Object.keys(panels),
      tabGroups: new Map(),
    }));

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    // A parked panel survives the switch (#13661): dropping it would bring its
    // live PTY back as a grid orphan. Its serialized shape is panelPersistence's.
    expect(outgoing.terminals.map((t: { id: string }) => t.id)).toEqual(["t-bg", "t-keep"]);
  });

  it("includes multi-panel tab groups, excludes single-panel groups", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    const tabGroups = new Map([
      ["g1", { id: "g1", location: "grid" as const, activeTabId: "a", panelIds: ["a", "b"] }],
      ["g2", { id: "g2", location: "grid" as const, activeTabId: "c", panelIds: ["c"] }],
    ]);
    setPanelStoreAccessor(() => ({
      panelsById: {} as never,
      panelIds: [],
      tabGroups,
    }));

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.tabGroups).toEqual([
      { id: "g1", location: "grid", activeTabId: "a", panelIds: ["a", "b"] },
    ]);
  });

  it("threads previousSnapshot into panelToSnapshot for unknown-kind preservation (#5201)", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    const { panelPersistence, panelToSnapshot } = await import("../persistence/panelPersistence");

    const extPanel = {
      id: "ext-1",
      kind: "custom-widget",
      title: "Custom",
      location: "grid",
    };
    setPanelStoreAccessor(() => ({
      panelsById: { "ext-1": extPanel } as never,
      panelIds: ["ext-1"],
      tabGroups: new Map(),
    }));

    const previousSnapshot = {
      id: "ext-1",
      kind: "custom-widget",
      title: "Custom",
      location: "grid",
      browserUrl: "https://example.com",
    };
    vi.mocked(panelPersistence.getPreviousSnapshotMap).mockReturnValueOnce(
      new Map([["ext-1", previousSnapshot as never]])
    );
    // Override panelToSnapshot for this test to exercise preservation end-to-end.
    vi.mocked(panelToSnapshot).mockImplementationOnce(((t: unknown, prev?: unknown) => ({
      ...(prev as Record<string, unknown> | undefined),
      id: (t as { id: string }).id,
      kind: (t as { kind: string }).kind,
    })) as typeof panelToSnapshot);

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    // Without the fix, outgoing terminals would be base-only. With it, the
    // preserved fragment (browserUrl) reaches the main-process pre-apply.
    expect(panelPersistence.getPreviousSnapshotMap).toHaveBeenCalledWith(projectA.id);
    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.terminals).toHaveLength(1);
    expect(outgoing.terminals[0]).toEqual(
      expect.objectContaining({
        id: "ext-1",
        kind: "custom-widget",
        browserUrl: "https://example.com",
      })
    );
  });

  it("sends empty tabGroups array to clear stale groups when none exist", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    setPanelStoreAccessor(() => ({
      panelsById: {} as never,
      panelIds: [],
      tabGroups: new Map(),
    }));

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.tabGroups).toEqual([]);
  });

  it("includes terminals in reopen outgoing state", async () => {
    const { setPanelStoreAccessor } = await import("../storeAccessors");
    const panel = { id: "b-1", kind: "browser", location: "grid" };
    setPanelStoreAccessor(() => ({
      panelsById: { "b-1": panel } as never,
      panelIds: ["b-1"],
      tabGroups: new Map(),
    }));

    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().reopenProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.reopen.mock.calls[0]![1];
    expect(outgoing.terminals).toEqual([{ id: "b-1", kind: "browser" }]);
  });
});

describe("buildOutgoingState worktree selection (#5000, #9512)", () => {
  it("persists the durable restore selection in switchProject outgoing state", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { setWorktreeSelectionAccessor } = await import("../storeAccessors");
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: "wt-feature",
      restoreWorktreeId: "wt-feature",
    }));
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.activeWorktreeId).toBe("wt-feature");
  });

  it("persists the durable selection, not an incidentally-active worktree (#9512)", async () => {
    // A batch merge left a temporary PR worktree focused/active, but the user's
    // last deliberate selection was the root worktree. The outgoing state must
    // carry the durable selection so switching back lands on root.
    const { useProjectStore } = await import("../projectStore");
    const { setWorktreeSelectionAccessor, setWorktreeIdSetAccessor } =
      await import("../storeAccessors");
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: "wt-temp-pr",
      restoreWorktreeId: "wt-root",
    }));
    setWorktreeIdSetAccessor(() => new Set(["wt-root", "wt-temp-pr"]));
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.activeWorktreeId).toBe("wt-root");
  });

  it("drops a restore target that no longer exists so hydration falls back (#9512)", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { setWorktreeSelectionAccessor, setWorktreeIdSetAccessor } =
      await import("../storeAccessors");
    setWorktreeSelectionAccessor(() => ({
      activeWorktreeId: null,
      restoreWorktreeId: "wt-removed",
    }));
    setWorktreeIdSetAccessor(() => new Set(["wt-root"]));
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.activeWorktreeId).toBeUndefined();
    expect("activeWorktreeId" in outgoing).toBe(true);
  });

  it("converts null restore selection to undefined in outgoing state", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { setWorktreeSelectionAccessor } = await import("../storeAccessors");
    setWorktreeSelectionAccessor(() => ({ activeWorktreeId: null, restoreWorktreeId: null }));
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();

    const outgoing = projectClientMock.switch.mock.calls[0]![1];
    expect(outgoing.activeWorktreeId).toBeUndefined();
    expect("activeWorktreeId" in outgoing).toBe(true);
  });
});

describe("fleet arming clear on project switch (#5298)", () => {
  it("invokes the registered fleet-arming clear callback before the IPC call", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { setFleetArmingClearAccessor: setFleetArmingClear } = await import("../storeAccessors");
    const clearSpy = vi.fn();
    setFleetArmingClear(clearSpy);

    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    // Sanity: not called before switch
    expect(clearSpy).not.toHaveBeenCalled();

    await useProjectStore.getState().switchProject(projectB.id);

    expect(clearSpy).toHaveBeenCalledTimes(1);
    // Called before the fire-and-forget IPC
    const clearOrder = clearSpy.mock.invocationCallOrder[0];
    const switchOrder = projectClientMock.switch.mock.invocationCallOrder[0];
    expect(clearOrder).toBeLessThan(switchOrder!);
  });

  it("does not invoke clear when switching to the current project (early return)", async () => {
    const { useProjectStore } = await import("../projectStore");
    const { setFleetArmingClearAccessor: setFleetArmingClear } = await import("../storeAccessors");
    const clearSpy = vi.fn();
    setFleetArmingClear(clearSpy);

    useProjectStore.setState({ projects: [projectA], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectA.id);

    expect(clearSpy).not.toHaveBeenCalled();
  });
});

describe("worktreeLoadError surfacing (#8400)", () => {
  it("clears a stale worktreeLoadError atomically when a switch starts", async () => {
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB],
      currentProject: projectA,
      worktreeLoadError: "Not a git repository",
    });

    await useProjectStore.getState().switchProject(projectB.id);

    expect(useProjectStore.getState().worktreeLoadError).toBeNull();
    expect(useProjectStore.getState().error).toBeNull();
    expect(useProjectStore.getState().isLoading).toBe(true);
  });

  it("applies the worktree-load-status event, guarding on projectId", async () => {
    delete (globalThis as { __daintreeProjectStoreListenerState?: unknown })
      .__daintreeProjectStoreListenerState;
    // The module-init listener block only registers when window.electron.project
    // is present; provide a minimal stub so the listener is wired.
    (window as unknown as { electron: unknown }).electron = {
      project: { onUpdated: vi.fn(), onRemoved: vi.fn() },
    };
    const { useProjectStore } = await import("../projectStore");

    const statusCb = projectClientMock.onWorktreeLoadStatus.mock.calls[0]?.[0];
    expect(typeof statusCb).toBe("function");

    // Permissive: accepted while currentProject is still null (cold view).
    useProjectStore.setState({ currentProject: null, worktreeLoadError: null });
    statusCb!({ projectId: projectB.id, worktreeLoadError: "Not a git repository" });
    expect(useProjectStore.getState().worktreeLoadError).toBe("Not a git repository");

    // Applied when the payload's project matches this view's current project.
    useProjectStore.setState({ currentProject: projectB });
    statusCb!({ projectId: projectB.id, worktreeLoadError: null });
    expect(useProjectStore.getState().worktreeLoadError).toBeNull();

    // Ignored when the payload targets a different project (cross-view broadcast
    // contamination guard).
    useProjectStore.setState({ currentProject: projectB, worktreeLoadError: null });
    statusCb!({ projectId: projectA.id, worktreeLoadError: "Other project failed" });
    expect(useProjectStore.getState().worktreeLoadError).toBeNull();
  });
});

describe("switching to a project whose repository is gone (#11649)", () => {
  /**
   * How main reports it. The `[AppError|CODE]` prefix is what survives the
   * contextBridge — `code` as an own property does not — so a fixture that only
   * set `.code` would pass while the real thing fell through to the toast.
   */
  function notAGitRepoRejection(): Error {
    return new Error("[AppError|NOT_A_GIT_REPO] Not a git repository");
  }

  /** Settle the fire-and-forget IPC's `.catch()`. */
  async function flushCatch(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  const TRANSITIONS = [
    ["switchProject", "switch"],
    ["reopenProject", "reopen"],
  ] as const;

  describe.each(TRANSITIONS)("%s", (action, clientMethod) => {
    async function runRejectedTransition() {
      projectClientMock[clientMethod].mockRejectedValueOnce(notAGitRepoRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      await flushCatch();
      return useProjectStore;
    }

    it("opens the choice dialog instead of a dead-end error toast", async () => {
      const { notify } = await import("@/lib/notify");
      const useProjectStore = await runRejectedTransition();

      expect(useProjectStore.getState().gitInitDialogOpen).toBe(true);
      expect(useProjectStore.getState().gitInitDialogStep).toBe("choice");
      // The dialog IS the recovery, so a toast offering "Try again" would only
      // re-run the transition that just failed the same way.
      expect(notify).not.toHaveBeenCalled();
    });

    it("names the folder from the stored row rather than the error", async () => {
      // A packaged build strips the error's context and scrubs absolute paths
      // out of its message, so a path read from the error works in dev and
      // silently breaks in the builds users run.
      const useProjectStore = await runRejectedTransition();

      expect(useProjectStore.getState().gitInitDirectoryPath).toBe(projectB.path);
    });

    it("leaves the sender on its current project with the transition settled", async () => {
      const useProjectStore = await runRejectedTransition();

      // Main rejected before the swap, so cancelling the dialog has to be a
      // no-op rather than a half-finished switch.
      expect(useProjectStore.getState().currentProject).toEqual(projectA);
      expect(useProjectStore.getState().isSwitching).toBe(false);
      expect(useProjectStore.getState().switchingToProjectId).toBeNull();
      expect(useProjectStore.getState().isLoading).toBe(false);
      // The dialog carries the message; a banner underneath it would be noise.
      expect(useProjectStore.getState().error).toBeNull();
    });

    it("still toasts for every other failure", async () => {
      const { notify } = await import("@/lib/notify");
      projectClientMock[clientMethod].mockRejectedValueOnce(
        new Error("[AppError|PERMISSION] Permission denied")
      );
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      await flushCatch();

      expect(useProjectStore.getState().gitInitDialogOpen).toBe(false);
      expect(notify).toHaveBeenCalled();
    });

    it("falls back to the toast when the row is not in the list", async () => {
      // Nothing to name in the dialog, and the path can't be recovered from the
      // sanitized error — so the generic surface is the honest one.
      const { notify } = await import("@/lib/notify");
      projectClientMock[clientMethod].mockRejectedValueOnce(notAGitRepoRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      await flushCatch();

      expect(useProjectStore.getState().gitInitDialogOpen).toBe(false);
      expect(notify).toHaveBeenCalled();
    });

    it("lets a superseded transition's rejection pass without stealing the screen", async () => {
      // The staleness guard runs first, so a losing transition can't pop a modal
      // over whichever transition actually owns the renderer now.
      //
      // The rejection has to be deferred rather than pre-settled: a already-
      // rejected mock runs its `.catch` on the first await inside the transition
      // that registered it, so nothing would ever still be in flight to supersede.
      let rejectFirst: (error: Error) => void = () => {};
      projectClientMock[clientMethod].mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        })
      );
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      // A second click while the first IPC is still open. It targets a project
      // that isn't the current one, so it really does claim the transition id —
      // superseding via the *current* project would early-return and supersede
      // nothing.
      await useProjectStore.getState().switchProject(projectB.id);
      rejectFirst(notAGitRepoRejection());
      await flushCatch();

      expect(useProjectStore.getState().gitInitDialogOpen).toBe(false);
    });
  });

  it("adopts the folder without git when the user chooses that", async () => {
    // The end-to-end point of routing here: the row finally gets demoted, which
    // is what stops a repository-less folder claiming worktree capability.
    projectClientMock.switch.mockRejectedValueOnce(notAGitRepoRejection());
    projectClientMock.add.mockResolvedValue({ ...projectB, gitBacked: false });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await flushCatch();
    await useProjectStore.getState().openWithoutGit();

    expect(projectClientMock.add).toHaveBeenCalledWith(projectB.path, { gitBacked: false });
    expect(useProjectStore.getState().gitInitDialogOpen).toBe(false);
  });
});

describe("an open main holds for critical memory pressure (#13530)", () => {
  // Each test loads its own module instance (resetModules above), and a hold
  // left in one would poll on its own timer into a later test's mocks.
  afterEach(async () => {
    const { resetMemoryPressureHoldsForTesting } = await import("../memoryPressureWaitStore");
    resetMemoryPressureHoldsForTesting();
  });

  function memoryPressureRejection(): Error {
    return new Error(
      "[AppError|MEMORY_PRESSURE_CRITICAL] Kernel memory pressure is critical; cold project open held"
    );
  }

  async function flushCatch(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  const TRANSITIONS = [
    ["switchProject", "switch"],
    ["reopenProject", "reopen"],
  ] as const;

  describe.each(TRANSITIONS)("%s", (action, clientMethod) => {
    async function runHeldTransition() {
      const { notify } = await import("@/lib/notify");
      vi.mocked(notify).mockReturnValue("held-toast");
      projectClientMock[clientMethod].mockRejectedValueOnce(memoryPressureRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      await flushCatch();
      return useProjectStore;
    }

    it("leaves the sender where it was, with the transition settled and no error", async () => {
      const useProjectStore = await runHeldTransition();

      expect(useProjectStore.getState().currentProject).toEqual(projectA);
      expect(useProjectStore.getState().isSwitching).toBe(false);
      expect(useProjectStore.getState().switchingToProjectId).toBeNull();
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().error).toBeNull();
    });

    it("says what it read and offers to open anyway, instead of an error toast", async () => {
      const { notify } = await import("@/lib/notify");
      await runHeldTransition();

      expect(notify).toHaveBeenCalledTimes(1);
      const payload = vi.mocked(notify).mock.calls[0]![0];
      expect(payload.type).toBe("warning");
      expect(payload.title).toContain(projectB.name);
      expect(payload.actions?.map((action) => action.label)).toEqual(["Open anyway"]);
    });

    it("opens anyway on the action, and tells main to skip the gate", async () => {
      const { notify } = await import("@/lib/notify");
      await runHeldTransition();
      projectClientMock[clientMethod].mockResolvedValueOnce(undefined);

      void vi.mocked(notify).mock.calls[0]![0].actions![0]!.onClick();

      await vi.waitFor(() => expect(projectClientMock[clientMethod]).toHaveBeenCalledTimes(2));
      expect(projectClientMock[clientMethod].mock.calls[1]![0]).toBe(projectB.id);
      expect(projectClientMock[clientMethod].mock.calls[1]![2]).toMatchObject({
        ignoreMemoryPressure: true,
      });
    });

    it("drops the held open when the toast is dismissed", async () => {
      const { notify } = await import("@/lib/notify");
      await runHeldTransition();
      const { launchDespiteMemoryPressure, PROJECT_OPEN_HOLD_KEY } =
        await import("../memoryPressureWaitStore");

      vi.mocked(notify).mock.calls[0]![0].onDismiss!();
      launchDespiteMemoryPressure(PROJECT_OPEN_HOLD_KEY);
      await flushCatch();

      expect(projectClientMock[clientMethod]).toHaveBeenCalledTimes(1);
    });

    it("lets a newer open replace the held one, withdrawing its toast", async () => {
      const useProjectStore = await runHeldTransition();
      const { useNotificationStore } = await import("../notificationStore");
      const dismissNotification = vi.spyOn(useNotificationStore.getState(), "dismissNotification");
      const { launchDespiteMemoryPressure, PROJECT_OPEN_HOLD_KEY } =
        await import("../memoryPressureWaitStore");
      const projectC = { ...projectB, id: "project-c", name: "Project C" };
      useProjectStore.setState({ projects: [projectA, projectB, projectC] });

      await useProjectStore.getState().switchProject(projectC.id);
      launchDespiteMemoryPressure(PROJECT_OPEN_HOLD_KEY);
      await flushCatch();

      expect(dismissNotification).toHaveBeenCalledWith("held-toast");
      const opened = [
        ...projectClientMock.switch.mock.calls,
        ...projectClientMock.reopen.mock.calls,
      ].map((call) => call[0]);
      expect(opened.sort()).toEqual([projectB.id, projectC.id]);
    });
  });

  it("drops the held open when this view is shown again after the window went elsewhere", async () => {
    let revealed: () => void = () => {};
    vi.stubGlobal("electron", {
      app: {
        onViewRevealed: (callback: () => void) => {
          revealed = callback;
          return () => {};
        },
      },
    });
    try {
      projectClientMock.switch.mockRejectedValueOnce(memoryPressureRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
      await useProjectStore.getState().switchProject(projectB.id);
      await flushCatch();
      const { launchDespiteMemoryPressure, PROJECT_OPEN_HOLD_KEY } =
        await import("../memoryPressureWaitStore");

      revealed();
      launchDespiteMemoryPressure(PROJECT_OPEN_HOLD_KEY);
      await flushCatch();

      expect(projectClientMock.switch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits while this view is off screen, however far pressure has eased", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const { MEMORY_PRESSURE_POLL_MS } = await import("../memoryPressureWaitStore");
      projectClientMock.switch.mockRejectedValueOnce(memoryPressureRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
      const pending = useProjectStore.getState().switchProject(projectB.id);
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      await flushCatch();

      await vi.advanceTimersByTimeAsync(MEMORY_PRESSURE_POLL_MS * 2);
      expect(projectClientMock.switch).toHaveBeenCalledTimes(1);

      visibility.mockReturnValue("visible");
      await vi.advanceTimersByTimeAsync(MEMORY_PRESSURE_POLL_MS + 10);
      expect(projectClientMock.switch).toHaveBeenCalledTimes(2);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("opens on its own once a poll reads pressure below critical", async () => {
    vi.useFakeTimers();
    try {
      const { MEMORY_PRESSURE_POLL_MS } = await import("../memoryPressureWaitStore");
      projectClientMock.switch.mockRejectedValueOnce(memoryPressureRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      const pending = useProjectStore.getState().switchProject(projectB.id);
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      await flushCatch();
      expect(projectClientMock.switch).toHaveBeenCalledTimes(1);

      // jsdom has no pressure reading to give, which reads as below critical.
      await vi.advanceTimersByTimeAsync(MEMORY_PRESSURE_POLL_MS + 10);

      expect(projectClientMock.switch).toHaveBeenCalledTimes(2);
      expect(projectClientMock.switch.mock.calls[1]![2]).not.toMatchObject({
        ignoreMemoryPressure: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("switch busy indication (#10736)", () => {
  it("clears isSwitching when the switch IPC rejects (outgoing view stays visible)", async () => {
    projectClientMock.switch.mockRejectedValueOnce(new Error("boom"));
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    // Let the rejected promise's .catch() run.
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().isSwitching).toBe(false);
    expect(useProjectStore.getState().switchingToProjectId).toBeNull();
    expect(useProjectStore.getState().isLoading).toBe(false);
  });

  // #12596: another window owned the project, so main brought that window
  // forward instead. Nothing will detach this renderer, so the busy state
  // that a real switch leaves for the reveal has to come down here.
  it.each(["focused-elsewhere", "activated-elsewhere"] as const)(
    "clears isSwitching when main redirects the switch (%s)",
    async (outcome) => {
      projectClientMock.switch.mockResolvedValueOnce({
        outcome,
        project: projectB,
        targetWindowId: 2,
      });
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState().switchProject(projectB.id);
      await Promise.resolve();
      await Promise.resolve();

      expect(useProjectStore.getState().isSwitching).toBe(false);
      expect(useProjectStore.getState().switchingToProjectId).toBeNull();
      expect(useProjectStore.getState().isLoading).toBe(false);
      // The window stays on the project it was showing, with no error.
      expect(useProjectStore.getState().currentProject).toEqual(projectA);
      expect(useProjectStore.getState().error).toBeNull();
    }
  );

  it("puts back the banner and error a redirected switch cleared", async () => {
    projectClientMock.switch.mockResolvedValueOnce({
      outcome: "focused-elsewhere",
      project: projectB,
      targetWindowId: 2,
    });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB],
      currentProject: projectA,
      worktreeLoadError: "worktree load failed",
      error: "Failed to get current project",
    });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().worktreeLoadError).toBe("worktree load failed");
    expect(useProjectStore.getState().error).toBe("Failed to get current project");
  });

  it("does not resurrect a banner a newer status already replaced", async () => {
    let answer!: (value: unknown) => void;
    projectClientMock.switch.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB],
      currentProject: projectA,
      worktreeLoadError: "old failure",
    });

    await useProjectStore.getState().switchProject(projectB.id);
    useProjectStore.getState().setWorktreeLoadError("new failure");
    answer({ outcome: "focused-elsewhere", project: projectB, targetWindowId: 2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().worktreeLoadError).toBe("new failure");
  });

  it("puts back the worktree banner a redirected reopen cleared", async () => {
    projectClientMock.reopen.mockResolvedValueOnce({
      outcome: "focused-elsewhere",
      project: projectB,
      targetWindowId: 2,
    });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB],
      currentProject: projectA,
      worktreeLoadError: "worktree load failed",
    });

    await useProjectStore.getState().reopenProject(projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().worktreeLoadError).toBe("worktree load failed");
  });

  it("leaves the banner cleared after a real switch", async () => {
    projectClientMock.switch.mockResolvedValueOnce({ outcome: "switched", project: projectB });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({
      projects: [projectA, projectB],
      currentProject: projectA,
      worktreeLoadError: "worktree load failed",
    });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().worktreeLoadError).toBeNull();
  });

  it("keeps isSwitching set when main reports a real switch", async () => {
    projectClientMock.switch.mockResolvedValueOnce({ outcome: "switched", project: projectB });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().isSwitching).toBe(true);
  });

  it("leaves a newer transition's busy state alone when an older switch is redirected", async () => {
    let resolveFirst!: (value: unknown) => void;
    projectClientMock.switch.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve))
    );
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectB.id);
    // A later reopen owns the busy state now.
    await useProjectStore.getState().reopenProject("project-c");
    resolveFirst({ outcome: "focused-elsewhere", project: projectB, targetWindowId: 2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().isSwitching).toBe(true);
    expect(useProjectStore.getState().switchingToProjectId).toBe("project-c");
  });

  it("clears isSwitching when main redirects a reopen", async () => {
    projectClientMock.reopen.mockResolvedValueOnce({
      outcome: "activated-elsewhere",
      project: projectB,
      targetWindowId: 2,
    });
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState().reopenProject(projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(useProjectStore.getState().isSwitching).toBe(false);
    expect(useProjectStore.getState().switchingToProjectId).toBeNull();
  });

  it("does not flag isSwitching when switching to the current project (early return)", async () => {
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA], currentProject: projectA });

    await useProjectStore.getState().switchProject(projectA.id);

    expect(useProjectStore.getState().isSwitching).toBe(false);
    expect(useProjectStore.getState().switchingToProjectId).toBeNull();
  });

  it("clearSwitching resets the switch flags and the switch-owned loading state", async () => {
    const { useProjectStore } = await import("../projectStore");
    // Mirrors a parked renderer reactivated from the LRU cache: switchProject
    // left isSwitching + isLoading true and that renderer never re-rendered.
    useProjectStore.setState({
      isSwitching: true,
      switchingToProjectId: projectB.id,
      isLoading: true,
    });

    useProjectStore.getState().clearSwitching();

    expect(useProjectStore.getState().isSwitching).toBe(false);
    expect(useProjectStore.getState().switchingToProjectId).toBeNull();
    // Without this the reactivated view's ProjectSwitcher stays disabled.
    expect(useProjectStore.getState().isLoading).toBe(false);
  });

  it("clearSwitching leaves an unrelated load untouched when no switch is flagged", async () => {
    const { useProjectStore } = await import("../projectStore");
    // A plain loadProjects/addProject is in flight — no switch flag set.
    useProjectStore.setState({
      isSwitching: false,
      switchingToProjectId: null,
      isLoading: true,
    });

    useProjectStore.getState().clearSwitching();

    expect(useProjectStore.getState().isLoading).toBe(true);
  });
});

describe("a switch the paint gate cancelled (#13035)", () => {
  const USER_MESSAGE =
    "The project didn't finish displaying, so the switch was cancelled and you're still in Alpha.";

  /** The preload's encoding: code, then the urlencoded userMessage. */
  function cancelledRejection(): Error {
    return new Error(
      `[AppError|INTERNAL|${encodeURIComponent(USER_MESSAGE)}] View never painted: cached project view parked after warm paint gate timeout`
    );
  }

  it.each([
    ["switchProject", "switch", "Couldn't switch project"],
    ["reopenProject", "reopen", "Couldn't reopen project"],
  ] as const)(
    "%s toasts main's user copy, not the technical message",
    async (action, clientMethod, title) => {
      const { notify } = await import("@/lib/notify");
      projectClientMock[clientMethod].mockRejectedValueOnce(cancelledRejection());
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

      await useProjectStore.getState()[action](projectB.id);
      await Promise.resolve();
      await Promise.resolve();

      expect(notify).toHaveBeenCalledTimes(1);
      const toast = vi.mocked(notify).mock.calls[0]?.[0];
      expect(toast).toMatchObject({ type: "error", title, message: USER_MESSAGE });
      expect(toast?.actions?.map((a) => a.label)).toEqual(["Try again"]);
      expect(useProjectStore.getState().error).toBe(USER_MESSAGE);
      expect(useProjectStore.getState().isSwitching).toBe(false);
    }
  );
});

describe("an open failure that carries main's own copy (#16724)", () => {
  const USER_MESSAGE = "A window for its project didn't open.";

  function failedWithCopy(): Error {
    return new Error(
      `[AppError|PROJECT_OPEN_FAILED|${encodeURIComponent(USER_MESSAGE)}] No window opened for the run's workspace`
    );
  }

  it.each([
    ["switchProject", "switch"],
    ["reopenProject", "reopen"],
  ] as const)("%s toasts that copy, not the folder fallback", async (action, clientMethod) => {
    const { notify } = await import("@/lib/notify");
    projectClientMock[clientMethod].mockRejectedValueOnce(failedWithCopy());
    const { useProjectStore } = await import("../projectStore");
    useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });

    await useProjectStore.getState()[action](projectB.id);
    await Promise.resolve();
    await Promise.resolve();

    expect(notify).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notify).mock.calls[0]?.[0]).toMatchObject({ message: USER_MESSAGE });
    expect(useProjectStore.getState().error).toBe(USER_MESSAGE);
  });
});

describe("a project another window keeps cached and can't let go of (#16724)", () => {
  /** The preload's encoding: code, urlencoded userMessage, then `#`-marked urlencoded details. */
  function heldRejection(reason: string, showable = true): Error {
    const userMessage = `"Project B" is open in another window (${reason}).`;
    const details = { code: "PROJECT_HELD_ELSEWHERE", reason, showable };
    return new Error(
      `[AppError|PROJECT_HELD_ELSEWHERE|${encodeURIComponent(userMessage)}|#${encodeURIComponent(JSON.stringify(details))}] Another window's cached view of Project B can't be released`
    );
  }

  async function flushCatch(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }

  const TRANSITIONS = [
    ["switchProject", "switch"],
    ["reopenProject", "reopen"],
  ] as const;

  describe.each(TRANSITIONS)("%s", (action, clientMethod) => {
    async function runRefused(rejection: Error) {
      const { notify } = await import("@/lib/notify");
      projectClientMock[clientMethod].mockRejectedValueOnce(rejection);
      const { useProjectStore } = await import("../projectStore");
      useProjectStore.setState({ projects: [projectA, projectB], currentProject: projectA });
      await useProjectStore.getState()[action](projectB.id);
      await flushCatch();
      return { useProjectStore, toast: vi.mocked(notify).mock.calls.at(-1)![0] };
    }

    it("says where the project is, in main's words, and offers that window instead of a retry", async () => {
      const { useProjectStore, toast } = await runRefused(heldRejection("assistant"));

      expect(toast.type).toBe("error");
      expect(toast.message).toBe('"Project B" is open in another window (assistant).');
      expect(toast.actions?.map((a) => a.label)).toEqual(["Show in other window"]);
      expect(useProjectStore.getState().isSwitching).toBe(false);
      // Nothing asked main to move the other window until the person chose it.
      expect(projectClientMock[clientMethod]).toHaveBeenCalledTimes(1);
      const firstOptions = projectClientMock[clientMethod].mock.calls[0]![2];
      expect(firstOptions).toMatchObject({ trace: expect.any(Object) });
      expect(firstOptions.showInOtherWindow).not.toBe(true);
    });

    it("asks main for that window only on the action, and says nothing more once it goes there", async () => {
      const { notify } = await import("@/lib/notify");
      const { useProjectStore, toast } = await runRefused(heldRejection("unsaved-work"));
      projectClientMock[clientMethod].mockResolvedValueOnce({
        outcome: "activated-elsewhere",
        project: projectB,
        targetWindowId: 2,
      });

      void toast.actions![0]!.onClick();

      await vi.waitFor(() => expect(projectClientMock[clientMethod]).toHaveBeenCalledTimes(2));
      expect(projectClientMock[clientMethod].mock.calls[1]![0]).toBe(projectB.id);
      expect(projectClientMock[clientMethod].mock.calls[1]![2]).toMatchObject({
        showInOtherWindow: true,
      });
      // The other window took it, so this one is left as it was, not busy.
      await vi.waitFor(() => expect(useProjectStore.getState().isSwitching).toBe(false));
      expect(useProjectStore.getState().switchingToProjectId).toBeNull();
      expect(useProjectStore.getState().isLoading).toBe(false);
      expect(useProjectStore.getState().currentProject).toEqual(projectA);
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it.each(["mcp", "flush", "dictation", "unavailable"])(
      "keeps the %s hold a retry, since it clears on its own",
      async (reason) => {
        const { toast } = await runRefused(heldRejection(reason));

        expect(toast.actions?.map((a) => a.label)).toEqual(["Try again"]);
        projectClientMock[clientMethod].mockResolvedValueOnce(undefined);
        void toast.actions![0]!.onClick();
        await vi.waitFor(() => expect(projectClientMock[clientMethod]).toHaveBeenCalledTimes(2));
        const [target, , retryOptions] = projectClientMock[clientMethod].mock.calls[1]!;
        expect(target).toBe(projectB.id);
        expect(retryOptions).toMatchObject({ trace: expect.any(Object) });
        expect(retryOptions.showInOtherWindow).not.toBe(true);
      }
    );

    it("offers nothing it can't do for a lasting hold that can't be shown from here", async () => {
      const { toast } = await runRefused(heldRejection("assistant", false));

      expect(toast.message).toBe('"Project B" is open in another window (assistant).');
      expect(toast.actions).toEqual([]);
    });
  });
});
