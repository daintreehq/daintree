import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PtyPanelData } from "@shared/types/panel";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

vi.mock("@/clients", () => ({
  terminalClient: { resize: vi.fn(), updateWorktreeId: vi.fn() },
  agentSettingsClient: { get: vi.fn().mockResolvedValue(null) },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const service = {
    applyRendererPolicy: vi.fn(),
    onPanelBackgrounded: vi.fn(),
    resize: vi.fn().mockReturnValue(null),
  };
  return { createTerminalPaintPlane: () => service };
});

vi.mock("../persistence/panelPersistence", () => ({
  panelPersistence: {
    setProjectIdGetter: vi.fn(),
    save: vi.fn(),
    saveTabGroups: vi.fn(),
    load: vi.fn().mockReturnValue([]),
  },
}));

const { usePanelStore } = await import("../panelStore");
const { useWorktreeSelectionStore } = await import("../worktreeStore");
const { buildWorktreeIndex } = await import("../slices/panelRegistry/worktreeIndex");
const { adoptUnassignedGridPanels } = await import("../adoptUnassignedGridPanels");
const { terminalClient } = await import("@/clients");

const MAIN = "/folder";

function panel(id: string, overrides: Partial<PtyPanelData> = {}): PtyPanelData {
  return {
    id,
    title: id,
    kind: "terminal",
    cwd: MAIN,
    cols: 80,
    rows: 24,
    location: "grid",
    isVisible: true,
    ...overrides,
  };
}

function seed(panels: PtyPanelData[]) {
  const panelsById = Object.fromEntries(panels.map((p) => [p.id, p]));
  const panelIds = panels.map((p) => p.id);
  usePanelStore.setState({
    panelsById,
    panelIds,
    panelIdsByWorktreeId: buildWorktreeIndex(panelIds, panelsById),
  });
}

beforeAll(async () => {
  await loadTerminalService();
});

describe("adoptUnassignedGridPanels (#18591)", () => {
  beforeEach(() => {
    usePanelStore.getState().reset();
    usePanelStore.setState({
      tabGroups: new Map(),
      focusedId: null,
      maximizedId: null,
    });
    useWorktreeSelectionStore.setState({
      activeWorktreeId: null,
      maximizeByWorktree: new Map(),
    });
    vi.clearAllMocks();
  });

  it("files grid panels in order, with their tab group, and tells the pty host", () => {
    seed([panel("a"), panel("b"), panel("c")]);
    const group = usePanelStore.getState().createTabGroup("grid", undefined, ["b", "c"], "c");
    usePanelStore.setState({ focusedId: "b" });

    adoptUnassignedGridPanels(MAIN);

    const state = usePanelStore.getState();
    expect(state.panelIdsByWorktreeId).toEqual({ [MAIN]: ["a", "b", "c"] });
    expect(state.panelIds).toEqual(["a", "b", "c"]);
    expect(state.tabGroups.get(group)).toMatchObject({
      worktreeId: MAIN,
      panelIds: ["b", "c"],
      activeTabId: "c",
    });
    expect(state.focusedId).toBe("b");
    for (const id of ["a", "b", "c"]) {
      expect(terminalClient.updateWorktreeId).toHaveBeenCalledWith(id, MAIN);
    }
  });

  it("leaves docked, trashed, waiting and already filed panels alone", () => {
    const panels = [
      panel("dock", { location: "dock" }),
      panel("trash", { location: "trash" }),
      panel("waiting", { pendingDockWorktreeId: null }),
      panel("filed", { worktreeId: "/other" }),
    ];
    seed(panels);

    adoptUnassignedGridPanels(MAIN);

    for (const p of panels) expect(usePanelStore.getState().panelsById[p.id]).toEqual(p);
  });

  it("keeps a maximized panel maximized through the selection that follows", () => {
    seed([panel("a"), panel("b")]);
    usePanelStore.setState({
      maximizedId: "a",
      maximizeTarget: { type: "panel", id: "a" },
    });

    adoptUnassignedGridPanels(MAIN);
    useWorktreeSelectionStore.getState().selectWorktree(MAIN);

    expect(usePanelStore.getState().maximizedId).toBe("a");
  });
});
