import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionContext } from "@shared/types/actions";
import type { ActionCallbacks, ActionRegistry, AnyActionDefinition } from "../../actionTypes";

const projectClientMock = vi.hoisted(() => ({
  getCurrent: vi.fn(),
  getSettings: vi.fn(),
}));
const panelStoreMock = vi.hoisted(() => ({ getState: vi.fn() }));
const projectStoreMock = vi.hoisted(() => ({ getState: vi.fn() }));
const getCurrentViewStoreMock = vi.hoisted(() => vi.fn());

vi.mock("@/clients", () => ({ projectClient: projectClientMock }));
vi.mock("@/store/panelStore", () => ({ usePanelStore: panelStoreMock }));
vi.mock("@/store/projectStore", () => ({ useProjectStore: projectStoreMock }));
vi.mock("@/store/createWorktreeStore", () => ({ getCurrentViewStore: getCurrentViewStoreMock }));

import { registerDevServerActions } from "../devServerActions";
import { resetStoreAccessorsForTesting, setLaunchRedirectAccessor } from "@/store/storeAccessors";

function setupActions() {
  const actions: ActionRegistry = new Map();
  const callbacks: ActionCallbacks = {} as unknown as ActionCallbacks;
  registerDevServerActions(actions, callbacks);
  return async (id: string, ctx: Partial<ActionContext> = {}, args?: unknown): Promise<unknown> => {
    const factory = actions.get(id);
    if (!factory) throw new Error(`missing ${id}`);
    const def = factory() as AnyActionDefinition;
    // Parse like ActionService does, so a field the schema doesn't declare is
    // dropped here exactly as it would be at dispatch.
    const parsed = def.argsSchema ? def.argsSchema.parse(args) : args;
    return def.run(parsed, ctx as ActionContext);
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  panelStoreMock.getState.mockReturnValue({ addPanel: vi.fn().mockResolvedValue("dev-1") });
  projectStoreMock.getState.mockReturnValue({
    currentProject: { id: "project-1", path: "/repo" },
  });
  projectClientMock.getCurrent.mockResolvedValue(null);
  projectClientMock.getSettings.mockResolvedValue({ devServerCommand: " npm run dev " });
  getCurrentViewStoreMock.mockReturnValue({
    getState: () => ({ worktrees: new Map() }),
  });
});

describe("devServerActions", () => {
  it("uses the current project path when the action context has no path", async () => {
    const run = setupActions();

    await run("devServer.start", { projectId: "project-1" });

    expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "dev-preview",
        cwd: "/repo",
        devCommand: "npm run dev",
      })
    );
  });

  it("opens the preview without a command when the project's settings can't be read", async () => {
    projectClientMock.getSettings.mockRejectedValue(new Error("EACCES: permission denied"));
    const run = setupActions();

    await run("devServer.start", { projectId: "project-1" });

    expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "dev-preview", cwd: "/repo", devCommand: undefined })
    );
  });

  it("uses the active worktree path from the view store when context path is missing", async () => {
    getCurrentViewStoreMock.mockReturnValue({
      getState: () => ({
        worktrees: new Map([["wt-1", { id: "wt-1", path: "/repo/worktrees/feature" }]]),
      }),
    });
    const run = setupActions();

    await run("devServer.start", { projectId: "project-1", activeWorktreeId: "wt-1" });

    expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/repo/worktrees/feature",
        worktreeId: "wt-1",
      })
    );
  });

  describe("from a deleted worktree (#18436)", () => {
    const redirect = vi.fn((_follow: boolean, id?: string | null) =>
      id === "wt-gone" ? { worktreeId: "wt-main", path: "/repo/main" } : null
    );
    beforeEach(() => {
      redirect.mockClear();
      setLaunchRedirectAccessor({ redirect, follow: vi.fn() });
    });
    afterEach(() => resetStoreAccessorsForTesting());

    it("opens an agent's preview in the live worktree without taking focus", async () => {
      const run = setupActions();

      await run("devServer.start", {
        projectId: "project-1",
        activeWorktreeId: "wt-gone",
        dispatchSource: "agent",
      });

      expect(redirect).toHaveBeenCalledWith(false, "wt-gone");
      expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: "/repo/main",
          worktreeId: "wt-main",
          focusPolicy: "preserve",
        })
      );
    });

    it("keeps a captured live worktree over the selection", async () => {
      getCurrentViewStoreMock.mockReturnValue({
        getState: () => ({
          worktrees: new Map([["wt-1", { id: "wt-1", path: "/repo/worktrees/feature" }]]),
        }),
      });
      const run = setupActions();

      await run("devServer.start", { projectId: "project-1", activeWorktreeId: "wt-1" });

      expect(redirect).toHaveBeenCalledWith(false, "wt-1");
      expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/repo/worktrees/feature", worktreeId: "wt-1" })
      );
    });
  });

  it("falls back to the scratch path when no project is open", async () => {
    projectStoreMock.getState.mockReturnValue({ currentProject: null });
    const run = setupActions();

    await run("devServer.start", { scratchPath: "/scratch/workspace" });

    expect(projectClientMock.getSettings).not.toHaveBeenCalled();
    expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "dev-preview",
        cwd: "/scratch/workspace",
        devCommand: undefined,
      })
    );
  });

  it("rejects launch when no absolute cwd can be resolved", async () => {
    projectStoreMock.getState.mockReturnValue({
      currentProject: { id: "project-1", path: "relative" },
    });
    const run = setupActions();

    await expect(run("devServer.start", { projectId: "project-1" })).rejects.toThrow(
      "No absolute project path is available for Dev Preview"
    );
  });

  it("opens in the grid by default without activating the dock", async () => {
    const run = setupActions();

    await run("devServer.start", { projectId: "project-1" });

    const call = panelStoreMock.getState().addPanel.mock.calls[0]![0];
    expect(call.location).toBe("grid");
    expect(call).not.toHaveProperty("activateDockOnCreate");
  });

  it("honours the dock placement the dock launcher dispatches with (#12397)", async () => {
    const run = setupActions();

    await run(
      "devServer.start",
      { projectId: "project-1" },
      { agentId: "dev-preview", location: "dock", cwd: "/elsewhere", activateDockOnCreate: true }
    );

    expect(panelStoreMock.getState().addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "dev-preview",
        location: "dock",
        activateDockOnCreate: true,
        cwd: "/repo",
        devCommand: "npm run dev",
      })
    );
  });

  it("ignores activateDockOnCreate for a grid launch", async () => {
    const run = setupActions();

    await run(
      "devServer.start",
      { projectId: "project-1" },
      { location: "grid", activateDockOnCreate: true }
    );

    const call = panelStoreMock.getState().addPanel.mock.calls[0]![0];
    expect(call.location).toBe("grid");
    expect(call).not.toHaveProperty("activateDockOnCreate");
  });
});
