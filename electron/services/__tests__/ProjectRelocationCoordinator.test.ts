import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getPath: (name: string) => `/mock/${name}` } }));

// --- Mocks (hoisted so vi.mock factories can reference them) ---------------

const fsState = vi.hoisted(() => ({
  existing: new Set<string>(),
  devByPath: new Map<string, number>(),
  inoByPath: new Map<string, number>(),
  renameReject: null as Error | null,
  renameCalls: [] as Array<{ from: string; to: string }>,
}));

vi.mock("fs", () => {
  const statImpl = (p: string) => {
    if (!fsState.existing.has(p)) {
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      dev: fsState.devByPath.get(p) ?? 1,
      ino: fsState.inoByPath.get(p),
      isDirectory: () => true,
    };
  };
  return {
    existsSync: (p: string) => fsState.existing.has(p),
    statSync: statImpl,
    lstatSync: statImpl,
  };
});

const mockListWorktrees = vi.hoisted(() =>
  vi.fn(
    async () =>
      [] as Array<{ path: string; branch: string; bare: boolean; isMainWorktree: boolean }>
  )
);
vi.mock("../GitService.js", () => ({
  GitService: class {
    listWorktrees = mockListWorktrees;
  },
}));

vi.mock("fs/promises", () => ({
  rename: async (from: string, to: string) => {
    fsState.renameCalls.push({ from, to });
    if (fsState.renameReject) throw fsState.renameReject;
    fsState.existing.delete(from);
    fsState.existing.add(to);
  },
}));

const mockProjectStore = vi.hoisted(() => ({
  getProjectById: vi.fn(),
  getProjectByPath: vi.fn(async () => null as { id: string; name: string } | null),
  getCurrentProjectId: vi.fn(() => null as string | null),
  finalizeRelocatedPath: vi.fn(),
  relocateProject: vi.fn(),
  beginRelocationRewrite: vi.fn(),
  endRelocationRewrite: vi.fn(),
  countRebasedPanels: vi.fn(async () => 0),
}));

vi.mock("../ProjectStore.js", () => ({
  projectStore: mockProjectStore,
  normalizeProjectPath: (p: string) => p.normalize("NFC"),
}));

const mockBroadcast = vi.hoisted(() => vi.fn());
vi.mock("../../ipc/utils.js", () => ({ broadcastToRenderer: mockBroadcast }));

const mockAssistant = vi.hoisted(() => ({
  getAssistantBackends: vi.fn(
    () => [] as Array<{ terminalId: string; webContentsId: number; slot: number }>
  ),
}));
vi.mock("../HelpSessionService.js", () => ({ helpSessionService: mockAssistant }));

const mockWriteHibernatedMarker = vi.hoisted(() => vi.fn());
vi.mock("../pty/terminalSessionPersistence.js", () => ({
  writeHibernatedMarker: mockWriteHibernatedMarker,
}));

vi.mock("../../utils/logger.js", () => ({
  logError: vi.fn(),
  logInfo: vi.fn(),
}));

import { CHANNELS } from "../../ipc/channels.js";
import {
  ProjectRelocationCoordinator,
  ProjectRelocationError,
} from "../ProjectRelocationCoordinator.js";
import { CONVERSATION_CONTINUITY_TIERS } from "../../../shared/config/agentRegistry.js";
import { CONTINUITY_TIER_ORDER } from "../../../shared/types/projectRelocation.js";

// --- Fixtures --------------------------------------------------------------

const PROJECT_ID = "abc123";
const OLD_ROOT = "/vol/projects/proj";
const NEW_ROOT = "/vol/projects/proj-renamed";

function makeProject(overrides: Record<string, unknown> = {}) {
  return { id: PROJECT_ID, path: OLD_ROOT, name: "Proj", status: "active", ...overrides };
}

interface FakeView {
  webContents: { isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
}

/**
 * A window's view manager. `cachedIds` are the workspaces it holds a view for —
 * by default just the one it shows, so `makePvm(null)` holds nothing and
 * `makePvm("other", [PROJECT_ID, "other"])` keeps this project warm in the
 * background behind another one.
 */
function makePvm(
  activeProjectId: string | null,
  cachedIds: string[] = activeProjectId ? [activeProjectId] : []
) {
  const view: FakeView = { webContents: { isDestroyed: () => false, send: vi.fn() } };
  return {
    getActiveProjectId: () => activeProjectId,
    getOutgoingBridgeProjectId: () => null,
    rebindProjectPath: vi.fn(async () => view.webContents),
    views: new Map(cachedIds.map((id) => [id, { view }])),
    _view: view,
  };
}

function makeDeps(
  pvm: ReturnType<typeof makePvm> | null,
  opts: { liveTerminalIds?: string[]; hostPaths?: string[] } = {}
) {
  const ctx = { windowId: 1, services: { projectViewManager: pvm } };
  const windowRegistry = {
    all: () => (pvm ? [ctx] : []),
    getByWindowId: (id: number) => (pvm && id === 1 ? ctx : undefined),
  };
  // Killing a project's PTYs drops it from the tracked set, as the client does.
  const liveTerminalIds = new Set<string>(opts.liveTerminalIds ?? []);
  const ptyClient = {
    gracefulKillByProject: vi.fn(async (projectId: string, _opts?: unknown) => {
      liveTerminalIds.delete(projectId);
      return [{ id: "t1", agentSessionId: "sess-1" }];
    }),
    getLiveWorkspaceIds: vi.fn(() => new Set(liveTerminalIds)),
    onProjectSwitch: vi.fn(),
    getProjectStats: vi.fn<
      () => Promise<{ terminalCount: number; terminalTypes?: Record<string, number> }>
    >(async () => ({ terminalCount: 0 })),
  };
  // Hosts keyed by root, like the pool: evicted from the old root, spawned at
  // whichever root a reopen loads.
  const hosts = new Set<string>(opts.hostPaths ?? []);
  const worktreeService = {
    evictProjectForRelocation: vi.fn((root: string) => {
      hosts.delete(root);
    }),
    loadProject: vi.fn(async (root: string, _windowId: number) => {
      hosts.add(root);
    }),
    getHostForProject: vi.fn((root: string) => (hosts.has(root) ? {} : undefined)),
    attachDirectPort: vi.fn(),
  };
  const worktreePortBroker = { brokerPort: vi.fn(() => true) };
  return { ptyClient, worktreeService, windowRegistry, worktreePortBroker };
}

// deps use runtime-shaped fakes; the coordinator only touches the methods above.
/* eslint-disable @typescript-eslint/no-explicit-any */
function configure(coordinator: ProjectRelocationCoordinator, deps: ReturnType<typeof makeDeps>) {
  coordinator.configure(deps as any);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

beforeEach(() => {
  vi.clearAllMocks();
  fsState.existing = new Set([OLD_ROOT, "/vol/projects"]);
  fsState.devByPath = new Map([
    [OLD_ROOT, 10],
    ["/vol/projects", 10],
  ]);
  fsState.inoByPath = new Map();
  fsState.renameReject = null;
  fsState.renameCalls = [];
  mockProjectStore.getProjectById.mockReturnValue(makeProject());
  mockProjectStore.getProjectByPath.mockResolvedValue(null);
  mockProjectStore.getCurrentProjectId.mockReturnValue(null);
  mockProjectStore.finalizeRelocatedPath.mockResolvedValue(makeProject({ path: NEW_ROOT }));
  mockProjectStore.relocateProject.mockResolvedValue(makeProject({ path: NEW_ROOT }));
  mockProjectStore.countRebasedPanels.mockResolvedValue(0);
  mockListWorktrees.mockResolvedValue([]);
  mockAssistant.getAssistantBackends.mockReturnValue([]);
});

describe("ProjectRelocationCoordinator — managed move of an open project", () => {
  it("quiesces, renames once, finalizes with preserved status, rebinds and reopens", async () => {
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const result = await coordinator.relocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    // Quiesce: graceful, session-preserving PTY kill + hibernation marker + host evict.
    expect(deps.ptyClient.gracefulKillByProject).toHaveBeenCalledWith(PROJECT_ID, {
      preserveSession: true,
    });
    expect(mockWriteHibernatedMarker).toHaveBeenCalledWith("t1", "/mock/userData");
    expect(deps.worktreeService.evictProjectForRelocation).toHaveBeenCalledWith(OLD_ROOT);

    // Exactly one rename, forward-only.
    expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: NEW_ROOT }]);

    // Finalize preserves the OPEN project's status (not forced "closed").
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      expectedOldPath: OLD_ROOT,
      newPath: NEW_ROOT,
      status: "active",
    });

    // Rebind + live-repoint + reopen at the NEW path.
    expect(pvm.rebindProjectPath).toHaveBeenCalledWith(PROJECT_ID, NEW_ROOT);
    expect(mockBroadcast).toHaveBeenCalledWith(
      CHANNELS.PROJECT_UPDATED,
      makeProject({ path: NEW_ROOT })
    );
    expect(deps.worktreeService.loadProject).toHaveBeenCalledWith(NEW_ROOT, 1);
    expect(deps.ptyClient.onProjectSwitch).toHaveBeenCalledWith(1, PROJECT_ID, NEW_ROOT);

    // The renderer view is never evicted (kept alive) — a clean worktree-load status is sent.
    expect(pvm._view.webContents.send).toHaveBeenCalledWith(CHANNELS.PROJECT_WORKTREE_LOAD_STATUS, {
      projectId: PROJECT_ID,
      worktreeLoadError: null,
    });
    expect(result.path).toBe(NEW_ROOT);
    // Reservation released synchronously (the rewrite guard is released later on
    // a grace timer, so it is not asserted here).
    expect(coordinator.isRelocating(PROJECT_ID)).toBe(false);
  });

  it("refuses a cross-volume move up front — nothing is stopped or renamed", async () => {
    // Destination parent on a different device.
    fsState.existing.add("/other");
    fsState.devByPath.set("/other", 99);
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: "/other/proj" })
    ).rejects.toMatchObject({ reason: "cross-volume" });

    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(deps.worktreeService.evictProjectForRelocation).not.toHaveBeenCalled();
    expect(fsState.renameCalls).toHaveLength(0);
    expect(mockProjectStore.finalizeRelocatedPath).not.toHaveBeenCalled();
  });

  it.each([
    ["a stale missing status", "missing"],
    ["a closed status", "closed"],
  ])("moves a project holding nothing with %s as closed", async (_label, status) => {
    mockProjectStore.getProjectById.mockReturnValue(makeProject({ status }));
    const deps = makeDeps(makePvm(null));
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT });

    expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: NEW_ROOT }]);
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith(
      expect.objectContaining({ status: "closed" })
    );
    expect(deps.worktreeService.loadProject).not.toHaveBeenCalled();
  });
});

describe("ProjectRelocationCoordinator — guard fork", () => {
  it("delegates a closed reattach to ProjectStore.relocateProject (no quiesce)", async () => {
    fsState.existing.add(NEW_ROOT);
    const pvm = makePvm(null); // not the active project in any window
    const deps = makeDeps(pvm);
    mockProjectStore.getCurrentProjectId.mockReturnValue(null);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await coordinator.relocate({ projectId: PROJECT_ID, mode: "reattach", newPath: NEW_ROOT });

    expect(mockProjectStore.relocateProject).toHaveBeenCalledWith(PROJECT_ID, NEW_ROOT);
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(mockBroadcast).toHaveBeenCalledWith(
      CHANNELS.PROJECT_UPDATED,
      makeProject({ path: NEW_ROOT })
    );
  });

  it("routes an open reattach through the coordinator pipeline", async () => {
    fsState.existing.add(NEW_ROOT);
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await coordinator.relocate({ projectId: PROJECT_ID, mode: "reattach", newPath: NEW_ROOT });

    // Reattach: folder already at newPath, so no rename, but full quiesce/rebind.
    expect(fsState.renameCalls).toHaveLength(0);
    expect(deps.ptyClient.gracefulKillByProject).toHaveBeenCalled();
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalled();
    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
  });

  it("treats a second-window (unfocused) project as open via the id union", async () => {
    // getCurrentProjectId (last-focused window) does NOT name this project, but a
    // PVM does — the union must still route it through the coordinator.
    mockProjectStore.getCurrentProjectId.mockReturnValue("some-other-project");
    fsState.existing.add(NEW_ROOT);
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await coordinator.relocate({ projectId: PROJECT_ID, mode: "reattach", newPath: NEW_ROOT });

    expect(deps.ptyClient.gracefulKillByProject).toHaveBeenCalled();
    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
    // Classified as shown, not merely held in the background.
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" })
    );
  });
});

describe("ProjectRelocationCoordinator — reattaching a background project (#17185)", () => {
  // Another project is on-screen; this one went missing while kept warm behind it.
  const OTHER_ID = "other-project";

  beforeEach(() => {
    fsState.existing.add(NEW_ROOT);
    mockProjectStore.getCurrentProjectId.mockReturnValue(OTHER_ID);
    mockProjectStore.getProjectById.mockReturnValue(makeProject({ status: "missing" }));
  });

  async function reattach(deps: ReturnType<typeof makeDeps>) {
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);
    return coordinator.relocate({ projectId: PROJECT_ID, mode: "reattach", newPath: NEW_ROOT });
  }

  function expectPipelineWithoutReopen(deps: ReturnType<typeof makeDeps>) {
    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
    expect(deps.ptyClient.gracefulKillByProject).toHaveBeenCalledWith(PROJECT_ID, {
      preserveSession: true,
    });
    expect(deps.worktreeService.evictProjectForRelocation).toHaveBeenCalledWith(OLD_ROOT);
    expect(mockProjectStore.beginRelocationRewrite).toHaveBeenCalledWith(
      PROJECT_ID,
      OLD_ROOT,
      NEW_ROOT
    );
    // Still runtime-holding, so it lands as a background project, not "missing"
    // (the status checkMissingProjects left on it) and not "closed".
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      expectedOldPath: OLD_ROOT,
      newPath: NEW_ROOT,
      status: "background",
    });
    expect(mockBroadcast).toHaveBeenCalledWith(
      CHANNELS.PROJECT_UPDATED,
      makeProject({ path: NEW_ROOT })
    );
    // No window shows it: nothing reopens the host or repoints a window's PTY
    // context. The next switch to it loads the host at the row's new path.
    expect(deps.worktreeService.loadProject).not.toHaveBeenCalled();
    expect(deps.ptyClient.onProjectSwitch).not.toHaveBeenCalled();
  }

  it("runs the pipeline for a cached background view and rebinds it to the new root", async () => {
    const pvm = makePvm(OTHER_ID, [OTHER_ID, PROJECT_ID]);
    const deps = makeDeps(pvm);

    await reattach(deps);

    expectPipelineWithoutReopen(deps);
    expect(pvm.rebindProjectPath).toHaveBeenCalledWith(PROJECT_ID, NEW_ROOT);
  });

  it("runs the pipeline when only live PTYs remain (view already evicted)", async () => {
    const deps = makeDeps(makePvm(OTHER_ID), { liveTerminalIds: [PROJECT_ID] });

    await reattach(deps);

    expectPipelineWithoutReopen(deps);
    expect(mockWriteHibernatedMarker).toHaveBeenCalledWith("t1", "/mock/userData");
  });

  it("runs the pipeline when only a paused workspace host remains at the old root", async () => {
    const deps = makeDeps(makePvm(OTHER_ID), { hostPaths: [OLD_ROOT] });

    await reattach(deps);

    expectPipelineWithoutReopen(deps);
    expect(deps.worktreeService.getHostForProject(OLD_ROOT)).toBeUndefined();
  });

  it("refuses while the background project's Assistant is running", async () => {
    mockAssistant.getAssistantBackends.mockReturnValue([
      { terminalId: "t9", webContentsId: 2, slot: 0 },
    ]);
    const deps = makeDeps(makePvm(OTHER_ID, [OTHER_ID, PROJECT_ID]));

    await expect(reattach(deps)).rejects.toMatchObject({ reason: "assistant-active" });
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
  });

  it("lands a held project as background whatever status its row was left in", async () => {
    // A row the old closed-only shortcut wrote while the project's runtimes lived on.
    mockProjectStore.getProjectById.mockReturnValue(makeProject({ status: "closed" }));
    const deps = makeDeps(makePvm(OTHER_ID, [OTHER_ID, PROJECT_ID]));

    await reattach(deps);

    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith(
      expect.objectContaining({ status: "background" })
    );
  });

  it("decides routing and status before the first await, not from what is left later", async () => {
    const deps = makeDeps(makePvm(OTHER_ID), { liveTerminalIds: [PROJECT_ID] });

    const pending = reattach(deps);
    // The project's last PTY exits as soon as the relocation first yields.
    deps.ptyClient.getLiveWorkspaceIds.mockReturnValue(new Set());
    await pending;

    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith(
      expect.objectContaining({ status: "background" })
    );
  });

  it("previews from the entry snapshot when a holding goes away mid-preview", async () => {
    const deps = makeDeps(makePvm(OTHER_ID), { liveTerminalIds: [PROJECT_ID] });
    deps.ptyClient.getProjectStats.mockResolvedValue({ terminalCount: 2 });
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const pending = coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "reattach",
      newPath: NEW_ROOT,
    });
    deps.ptyClient.getLiveWorkspaceIds.mockReturnValue(new Set());
    const preview = await pending;

    expect(preview.runningTerminalCount).toBe(2);
  });

  it("gives a missing project shown in a second window its open status back", async () => {
    const deps = makeDeps(makePvm(PROJECT_ID));

    await reattach(deps);

    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalledWith(
      expect.objectContaining({ status: "active" })
    );
    expect(deps.worktreeService.loadProject).toHaveBeenCalledWith(NEW_ROOT, 1);
  });

  it("treats an ownership source that throws as held, never as closed", async () => {
    const deps = makeDeps(makePvm(OTHER_ID));
    deps.ptyClient.getLiveWorkspaceIds.mockImplementation(() => {
      throw new Error("pty client torn down");
    });

    await reattach(deps);

    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
    expect(mockProjectStore.finalizeRelocatedPath).toHaveBeenCalled();
  });

  it("still takes the closed-only path when nothing of the project is held", async () => {
    const deps = makeDeps(makePvm(OTHER_ID), { liveTerminalIds: [OTHER_ID] });

    await reattach(deps);

    expect(mockProjectStore.relocateProject).toHaveBeenCalledWith(PROJECT_ID, NEW_ROOT);
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(deps.worktreeService.evictProjectForRelocation).not.toHaveBeenCalled();
  });

  it("previews the background project's running terminals and Assistant blocker", async () => {
    mockAssistant.getAssistantBackends.mockReturnValue([
      { terminalId: "t9", webContentsId: 2, slot: 0 },
    ]);
    const deps = makeDeps(makePvm(OTHER_ID, [OTHER_ID, PROJECT_ID]), {
      liveTerminalIds: [PROJECT_ID],
    });
    deps.ptyClient.getProjectStats.mockResolvedValue({
      terminalCount: 3,
      terminalTypes: { terminal: 1, claude: 2 },
    });
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "reattach",
      newPath: NEW_ROOT,
    });

    expect(deps.ptyClient.getProjectStats).toHaveBeenCalledWith(PROJECT_ID);
    expect(preview.runningTerminalCount).toBe(3);
    expect(preview.agentContinuity.map((a) => a.agentId)).toEqual(["claude"]);
    expect(preview.blockers.map((b) => b.reason)).toContain("assistant-active");
    // Preview stays read-only.
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(deps.worktreeService.evictProjectForRelocation).not.toHaveBeenCalled();
  });
});

describe("ProjectRelocationCoordinator — rollback vs forward-fail boundary", () => {
  it("rolls back before the rename: a rename failure reopens at the ORIGINAL path and never renames backward", async () => {
    fsState.renameReject = new Error("EPERM");
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toBeInstanceOf(ProjectRelocationError);

    // Durable state untouched, reopened at the old path.
    expect(mockProjectStore.finalizeRelocatedPath).not.toHaveBeenCalled();
    expect(deps.worktreeService.loadProject).toHaveBeenCalledWith(OLD_ROOT, 1);
    // Only the forward rename was attempted — never a reverse rename.
    expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: NEW_ROOT }]);
    expect(coordinator.isRelocating(PROJECT_ID)).toBe(false);
  });

  it("forward-fails after the rename: a reopen failure surfaces the Tier-3 banner and does NOT revert", async () => {
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    deps.worktreeService.loadProject.mockRejectedValue(new Error("host spawn failed"));
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const result = await coordinator.relocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    // The move committed and is NOT reverted.
    expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: NEW_ROOT }]);
    expect(result.path).toBe(NEW_ROOT);
    // The failure surfaces as a worktree-load error banner (Retry recovers).
    expect(pvm._view.webContents.send).toHaveBeenCalledWith(
      CHANNELS.PROJECT_WORKTREE_LOAD_STATUS,
      expect.objectContaining({ projectId: PROJECT_ID, worktreeLoadError: expect.any(String) })
    );
  });
});

describe("ProjectRelocationCoordinator — guards", () => {
  it("refuses to relocate while the Daintree Assistant is active", async () => {
    mockAssistant.getAssistantBackends.mockReturnValue([
      { terminalId: "help-1", webContentsId: 5, slot: 0 },
    ]);
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "assistant-active" });

    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(fsState.renameCalls).toHaveLength(0);
  });

  it("fails CLOSED when the Assistant check itself throws", async () => {
    mockAssistant.getAssistantBackends.mockImplementation(() => {
      throw new Error("help service unavailable");
    });
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "assistant-active" });

    // A failed check must NOT be read as "no Assistant" — nothing is torn down.
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(fsState.renameCalls).toHaveLength(0);
  });

  it("refuses a destination already registered to a different project (before quiescing)", async () => {
    mockProjectStore.getProjectByPath.mockResolvedValue({ id: "other-proj", name: "Other" });
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "destination-exists" });

    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(fsState.renameCalls).toHaveLength(0);
    expect(mockProjectStore.finalizeRelocatedPath).not.toHaveBeenCalled();
  });

  it("rejects a concurrent relocation for the same project", async () => {
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    // Hold the first relocation open inside the reopen step.
    let releaseLoad: () => void = () => {};
    deps.worktreeService.loadProject.mockReturnValue(
      new Promise<void>((resolve) => {
        releaseLoad = resolve;
      })
    );
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const first = coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT });
    // Let the first reach its awaiting reopen.
    await Promise.resolve();
    await Promise.resolve();

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "in-progress" });

    releaseLoad();
    await first;
  });

  it("rejects an unknown project", async () => {
    mockProjectStore.getProjectById.mockReturnValue(null);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "not-found" });
  });
});

// --- Case-only folder rename (#11282, phase 4) -----------------------------
// A case-only rename on a case-insensitive volume (APFS/NTFS) resolves both
// spellings to the same inode, so a naive existsSync(newRoot) check false-blocks
// it as "destination-exists".

describe("ProjectRelocationCoordinator — case-only rename", () => {
  const CASE_ROOT = "/vol/projects/PROJ"; // same folder as OLD_ROOT, re-cased

  it("allows a case-only rename when both spellings share one inode", async () => {
    fsState.existing.add(CASE_ROOT);
    fsState.devByPath.set(CASE_ROOT, 10);
    fsState.inoByPath.set(OLD_ROOT, 555);
    fsState.inoByPath.set(CASE_ROOT, 555);
    mockProjectStore.finalizeRelocatedPath.mockResolvedValue(makeProject({ path: CASE_ROOT }));

    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    const result = await coordinator.relocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: CASE_ROOT,
    });

    expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: CASE_ROOT }]);
    expect(result.path).toBe(CASE_ROOT);
  });

  it("still blocks a case-variant destination that is a DIFFERENT inode", async () => {
    fsState.existing.add(CASE_ROOT);
    fsState.devByPath.set(CASE_ROOT, 10);
    fsState.inoByPath.set(OLD_ROOT, 555);
    fsState.inoByPath.set(CASE_ROOT, 777); // a genuinely different folder

    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: CASE_ROOT })
    ).rejects.toMatchObject({ reason: "destination-exists" });
    expect(fsState.renameCalls).toEqual([]);
  });

  describe("destination folder-name length", () => {
    const platform = process.platform;
    const setPlatform = (value: string) =>
      Object.defineProperty(process, "platform", { value, configurable: true });

    afterEach(() => {
      setPlatform(platform);
    });

    const expectRefusedBeforeQuiesce = async (newPath: string) => {
      const deps = makeDeps(makePvm(PROJECT_ID));
      const coordinator = new ProjectRelocationCoordinator();
      configure(coordinator, deps);

      await expect(
        coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath })
      ).rejects.toMatchObject({ reason: "invalid-destination" });

      const preview = await coordinator.previewRelocate({
        projectId: PROJECT_ID,
        mode: "move",
        newPath,
      });
      expect(preview.blockers.map((blocker) => blocker.reason)).toEqual(["invalid-destination"]);
      // Neither the apply nor the preview may have touched the running project.
      expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
      expect(deps.worktreeService.evictProjectForRelocation).not.toHaveBeenCalled();
      expect(fsState.renameCalls).toEqual([]);
    };

    it("rejects a name over 255 characters before anything is stopped", async () => {
      await expectRefusedBeforeQuiesce(`/vol/projects/${"a".repeat(256)}`);
    });

    it("rejects a 300-byte multibyte name on Linux before anything is stopped", async () => {
      setPlatform("linux");
      await expectRefusedBeforeQuiesce(`/vol/projects/${"あ".repeat(100)}`);
    });

    it("moves to a multibyte name that fits in 255 bytes on Linux", async () => {
      setPlatform("linux");
      const newPath = `/vol/projects/${"あ".repeat(85)}`;
      const coordinator = new ProjectRelocationCoordinator();
      configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

      await coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath });
      expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: newPath }]);
    });

    it("moves to the same 300-byte name where names are counted in characters", async () => {
      setPlatform("darwin");
      const newPath = `/vol/projects/${"あ".repeat(100)}`;
      const coordinator = new ProjectRelocationCoordinator();
      configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

      await coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath });
      expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: newPath }]);
    });

    it("leaves the rest of the naming policy alone: only length is checked", async () => {
      setPlatform("linux");
      const newPath = "/vol/projects/report:2026";
      const coordinator = new ProjectRelocationCoordinator();
      configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

      await coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath });
      expect(fsState.renameCalls).toEqual([{ from: OLD_ROOT, to: newPath }]);
    });
  });

  it("blocks an existing non-case-variant destination (unchanged behavior)", async () => {
    fsState.existing.add(NEW_ROOT);
    fsState.devByPath.set(NEW_ROOT, 10);
    // No inode data — a real different folder; the inode guard falls through to block.

    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    await expect(
      coordinator.relocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "destination-exists" });
    expect(fsState.renameCalls).toEqual([]);
  });
});

// --- previewRelocate (#11282, phase 4) -------------------------------------

describe("ProjectRelocationCoordinator — previewRelocate", () => {
  it("returns affected state with no blockers for a clean managed move", async () => {
    const deps = makeDeps(makePvm(PROJECT_ID));
    deps.ptyClient.getProjectStats.mockResolvedValue({ terminalCount: 3 });
    mockProjectStore.countRebasedPanels.mockResolvedValue(4);
    mockListWorktrees.mockResolvedValue([
      { path: OLD_ROOT, branch: "main", bare: false, isMainWorktree: true },
      { path: "/vol/projects/proj-feature", branch: "feat", bare: false, isMainWorktree: false },
    ]);

    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    expect(preview.mode).toBe("move");
    expect(preview.oldPath).toBe(OLD_ROOT);
    expect(preview.newPath).toBe(NEW_ROOT);
    expect(preview.runningTerminalCount).toBe(3);
    expect(preview.affectedPanelCount).toBe(4);
    // Main worktree excluded; only the linked one is listed.
    expect(preview.linkedWorktrees).toEqual(["/vol/projects/proj-feature"]);
    expect(preview.blockers).toEqual([]);
    // No per-agent breakdown when the pty-host reports no terminalTypes.
    expect(preview.agentContinuity).toEqual([]);
  });

  it("classifies running agents into continuity tiers and excludes plain terminals (#11282 phase 5)", async () => {
    const deps = makeDeps(makePvm(PROJECT_ID));
    deps.ptyClient.getProjectStats.mockResolvedValue({
      // Non-terminal counts sum to 5; the two shells bring the total to 7.
      terminalCount: 7,
      terminalTypes: { claude: 2, codex: 1, terminal: 2, "not-a-real-agent": 1, crush: 1 },
    });
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    // Plain "terminal" shells carry no conversation and are excluded; every
    // other agent type appears exactly once.
    expect(new Set(preview.agentContinuity.map((a) => a.agentId))).toEqual(
      new Set(["claude", "codex", "not-a-real-agent", "crush"])
    );
    // Ordered riskiest-first: the tier ranks are nondecreasing across the list
    // (asserts the sort invariant without pinning which agent owns which tier).
    const ranks = preview.agentContinuity.map((a) => CONTINUITY_TIER_ORDER[a.tier]);
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y));
    // Per-agent counts pass through from the pty-host breakdown.
    const byId = Object.fromEntries(preview.agentContinuity.map((a) => [a.agentId, a]));
    expect(byId.claude.count).toBe(2);
    expect(byId.codex.count).toBe(1);
    // Every entry carries a resolved display name and a structurally valid tier.
    for (const entry of preview.agentContinuity) {
      expect(entry.agentName).toBeTruthy();
      expect(CONVERSATION_CONTINUITY_TIERS).toContain(entry.tier);
    }
    // An unrecognized agent id defaults to the honest "unverified" — never a
    // false "preserved".
    expect(byId["not-a-real-agent"].tier).toBe("unverified");
    // Plain shells are still counted toward the graceful-stop line.
    expect(preview.runningTerminalCount).toBe(7);
  });

  it("never mutates — no rename, quiesce, finalize, rebind, broadcast, or reload", async () => {
    const pvm = makePvm(PROJECT_ID);
    const deps = makeDeps(pvm);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    expect(fsState.renameCalls).toEqual([]);
    expect(deps.ptyClient.gracefulKillByProject).not.toHaveBeenCalled();
    expect(deps.worktreeService.evictProjectForRelocation).not.toHaveBeenCalled();
    expect(deps.worktreeService.loadProject).not.toHaveBeenCalled();
    expect(mockProjectStore.finalizeRelocatedPath).not.toHaveBeenCalled();
    expect(mockProjectStore.relocateProject).not.toHaveBeenCalled();
    expect(mockProjectStore.beginRelocationRewrite).not.toHaveBeenCalled();
    expect(pvm.rebindProjectPath).not.toHaveBeenCalled();
    expect(mockBroadcast).not.toHaveBeenCalled();
  });

  it("surfaces a cross-volume move as a blocker, not a throw", async () => {
    fsState.existing.add("/other");
    fsState.devByPath.set("/other", 99);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: "/other/proj",
    });

    expect(preview.blockers.map((b) => b.reason)).toContain("cross-volume");
  });

  it("surfaces a destination already registered to another project", async () => {
    mockProjectStore.getProjectByPath.mockResolvedValue({ id: "other", name: "Other" });
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    expect(preview.blockers.map((b) => b.reason)).toContain("destination-exists");
  });

  it("surfaces an active Assistant as a blocker", async () => {
    mockAssistant.getAssistantBackends.mockReturnValue([
      { terminalId: "t9", webContentsId: 2, slot: 0 },
    ]);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "move",
      newPath: NEW_ROOT,
    });

    expect(preview.blockers.map((b) => b.reason)).toContain("assistant-active");
  });

  it("reattach preview lists worktrees from the destination folder", async () => {
    fsState.existing.add(NEW_ROOT);
    mockListWorktrees.mockResolvedValue([
      { path: NEW_ROOT, branch: "main", bare: false, isMainWorktree: true },
      { path: `${NEW_ROOT}/wt`, branch: "feat", bare: false, isMainWorktree: false },
    ]);
    const coordinator = new ProjectRelocationCoordinator();
    // Missing project → not open → closed-delegate reattach path.
    configure(coordinator, makeDeps(makePvm(null)));

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "reattach",
      newPath: NEW_ROOT,
    });

    expect(preview.mode).toBe("reattach");
    expect(preview.blockers).toEqual([]);
    expect(preview.linkedWorktrees).toEqual([`${NEW_ROOT}/wt`]);
  });

  it("a CLOSED reattach ignores a stale Assistant record and reports no terminals", async () => {
    fsState.existing.add(NEW_ROOT);
    // A stale Assistant record survives a natural PTY exit; a closed reattach's
    // apply path never checks it, so the preview must not block on it (fix B).
    mockAssistant.getAssistantBackends.mockReturnValue([
      { terminalId: "t9", webContentsId: 2, slot: 0 },
    ]);
    const deps = makeDeps(makePvm(null)); // project not open anywhere
    deps.ptyClient.getProjectStats.mockResolvedValue({ terminalCount: 5 });
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, deps);

    const preview = await coordinator.previewRelocate({
      projectId: PROJECT_ID,
      mode: "reattach",
      newPath: NEW_ROOT,
    });

    expect(preview.blockers.map((b) => b.reason)).not.toContain("assistant-active");
    // The closed-delegate path stops nothing, so no terminals are reported.
    expect(preview.runningTerminalCount).toBe(0);
    expect(preview.agentContinuity).toEqual([]);
    expect(deps.ptyClient.getProjectStats).not.toHaveBeenCalled();
  });

  it("rejects a preview for an unknown project", async () => {
    mockProjectStore.getProjectById.mockReturnValue(null);
    const coordinator = new ProjectRelocationCoordinator();
    configure(coordinator, makeDeps(makePvm(PROJECT_ID)));

    await expect(
      coordinator.previewRelocate({ projectId: PROJECT_ID, mode: "move", newPath: NEW_ROOT })
    ).rejects.toMatchObject({ reason: "not-found" });
  });
});
