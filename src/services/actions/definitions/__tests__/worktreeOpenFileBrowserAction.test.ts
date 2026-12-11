import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AddPanelOptions } from "@shared/types/addPanelOptions";
import type { WorktreeState } from "@/types";

const openPanelDialogMock = vi.hoisted(() =>
  vi.fn<(o: AddPanelOptions) => Promise<string | null>>()
);
const worktreesMock = vi.hoisted(() => ({
  current: new Map<string, Partial<WorktreeState>>(),
  listFlags: {} as { isInitialized?: boolean; isLoading?: boolean },
}));

vi.mock("@/store/panelDialogStore", () => ({
  usePanelDialogStore: { getState: () => ({ openPanelDialog: openPanelDialogMock }) },
}));

vi.mock("@/store/createWorktreeStore", () => ({
  getCurrentViewStore: () => ({
    getState: () => ({ worktrees: worktreesMock.current, ...worktreesMock.listFlags }),
  }),
  // The palette gate uses the OrNull variant, which answers before the worktree
  // provider mounts; an explicit factory must export it or every test throws.
  getCurrentViewStoreOrNull: () => ({
    getState: () => ({ worktrees: worktreesMock.current, ...worktreesMock.listFlags }),
  }),
}));

vi.mock("@/clients", () => ({
  copyTreeClient: { generateAndCopyFile: vi.fn() },
  systemClient: { openPath: vi.fn() },
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn() },
}));

import type { ActionContext } from "@shared/types/actions";
import type { ActionRegistry, ActionCallbacks } from "../../actionTypes";
import { registerWorktreeContextActions } from "../worktreeContextActions";

function getAction() {
  const actions: ActionRegistry = new Map();
  // `ActionCallbacks` has ~30 members and this registration only ever reaches
  // `onInject`; stubbing all of them would be noise, not coverage.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial callbacks: only onInject is reachable here
  const callbacks = { onInject: vi.fn() } as unknown as ActionCallbacks;
  registerWorktreeContextActions(actions, callbacks);
  const factory = actions.get("worktree.openFileBrowser");
  if (!factory) throw new Error("worktree.openFileBrowser is not registered");
  return factory();
}

function seedWorktree(id: string, overrides: Partial<WorktreeState> = {}) {
  worktreesMock.current.set(id, { id, path: `/repo/${id}`, name: id, ...overrides });
}

/** The options the action passed to `openPanelDialog` on its only call. */
function dialogOptions() {
  expect(openPanelDialogMock).toHaveBeenCalledTimes(1);
  return openPanelDialogMock.mock.calls[0]![0];
}

beforeEach(() => {
  vi.clearAllMocks();
  worktreesMock.current = new Map();
  worktreesMock.listFlags = {};
  openPanelDialogMock.mockResolvedValue("fb-1");
});

describe("worktree.openFileBrowser", () => {
  it("opens a worktree browser for an explicit worktreeId", async () => {
    seedWorktree("wt-1", { branch: "feature/x" });
    await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

    expect(dialogOptions()).toMatchObject({
      kind: "file-browser",
      worktreeId: "wt-1",
      title: "Files — feature/x",
    });
  });

  it("prefers the focused worktree over the active one", async () => {
    seedWorktree("wt-focus");
    seedWorktree("wt-active");
    await getAction().run(undefined, {
      focusedWorktreeId: "wt-focus",
      activeWorktreeId: "wt-active",
    } as ActionContext);

    expect(dialogOptions()).toMatchObject({ worktreeId: "wt-focus" });
  });

  describe("from a deleted worktree's row (#18436)", () => {
    beforeEach(() => {
      worktreesMock.listFlags = { isInitialized: true, isLoading: false };
      seedWorktree("wt-main", { isMainWorktree: true, branch: "main" });
    });

    it("shows a person the live worktree's files", async () => {
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        dispatchSource: "user",
      } as ActionContext);

      expect(dialogOptions()).toMatchObject({ worktreeId: "wt-main" });
    });

    it("refuses an agent, whose modal would take over the view", async () => {
      await expect(
        getAction().run(undefined, {
          focusedWorktreeId: "wt-gone",
          dispatchSource: "agent",
        } as ActionContext)
      ).rejects.toThrow("Worktree not found: wt-gone");
      expect(openPanelDialogMock).not.toHaveBeenCalled();
    });

    it("refuses an agent while focus is on the row and the active id is still live", async () => {
      await expect(
        getAction().run(undefined, {
          focusedWorktreeId: "wt-gone",
          activeWorktreeId: "wt-main",
          dispatchSource: "agent",
        } as ActionContext)
      ).rejects.toThrow("Worktree not found: wt-gone");
      expect(openPanelDialogMock).not.toHaveBeenCalled();
    });

    it("still opens a live worktree an agent names", async () => {
      await getAction().run({ worktreeId: "wt-main" }, {
        focusedWorktreeId: "wt-gone",
        dispatchSource: "agent",
      } as ActionContext);

      expect(dialogOptions()).toMatchObject({ worktreeId: "wt-main" });
    });
  });

  describe("workspace roots (#11482)", () => {
    it("opens the scratch folder when no worktree is in context", async () => {
      await getAction().run(undefined, {
        scratchId: "s-1",
        scratchName: "Scratch one",
        scratchPath: "/scratches/one",
      } as ActionContext);

      const options = dialogOptions();
      expect(options).toMatchObject({ kind: "file-browser", title: "Files — Scratch one" });
      // The absent worktreeId is the contract: it is what tells the pane and
      // main to resolve this view's own workspace folder.
      expect(options).not.toHaveProperty("worktreeId");
    });

    it("opens a worktree-less project's folder", async () => {
      await getAction().run(undefined, {
        projectId: "p-1",
        projectName: "Notes",
        projectPath: "/folders/notes",
      } as ActionContext);

      expect(dialogOptions()).toMatchObject({ title: "Files — Notes" });
      expect(dialogOptions()).not.toHaveProperty("worktreeId");
    });

    it("prefers a worktree over the workspace root when both resolve", async () => {
      seedWorktree("wt-1", { branch: "main" });
      await getAction().run(undefined, {
        activeWorktreeId: "wt-1",
        projectPath: "/folders/notes",
      } as ActionContext);

      expect(dialogOptions()).toMatchObject({ worktreeId: "wt-1" });
    });

    it("prefers the project path over a scratch path", async () => {
      // The context provider resolves both pointers from one view-scoped lookup,
      // so this state is unreachable in practice; the tie-break is defensive and
      // mirrors `resolveWorkspaceCwd` (#11076) so both sides pick one folder.
      await getAction().run(undefined, {
        projectName: "Notes",
        projectPath: "/folders/notes",
        scratchName: "Scratch one",
        scratchPath: "/scratches/one",
      } as ActionContext);

      expect(dialogOptions()).toMatchObject({ title: "Files — Notes" });
    });

    it("names the folder from its basename when the workspace has no name", async () => {
      await getAction().run(undefined, { scratchPath: "/scratches/one" } as ActionContext);
      expect(dialogOptions()).toMatchObject({ title: "Files — one" });
    });
  });

  describe("fail-loud resolution", () => {
    it("throws rather than silently no-opping with nothing to browse", async () => {
      // A bare return still reports ok from dispatch, so the palette and the
      // launcher chip would both look like they worked.
      await expect(getAction().run(undefined, {} as ActionContext)).rejects.toThrow(
        /No folder to browse/
      );
      expect(openPanelDialogMock).not.toHaveBeenCalled();
    });

    it("throws on an explicit worktreeId that does not resolve", async () => {
      await expect(
        getAction().run({ worktreeId: "ghost" }, { projectPath: "/folders/notes" } as ActionContext)
      ).rejects.toThrow(/Worktree not found/);
    });

    it("never falls back to the workspace root for an unknown explicit worktree", async () => {
      // Opening the folder *above* the one asked for would be the wrong
      // folder, not a degraded one.
      await expect(
        getAction().run({ worktreeId: "ghost" }, { projectPath: "/folders/notes" } as ActionContext)
      ).rejects.toThrow();
      expect(openPanelDialogMock).not.toHaveBeenCalled();
    });

    it("throws for a stale focused worktree instead of widening to the project root", async () => {
      // A deleted worktree can stay focused after its row is gone; falling
      // through would silently browse the folder above it.
      await expect(
        getAction().run(undefined, {
          focusedWorktreeId: "wt-deleted",
          projectPath: "/folders/notes",
        } as ActionContext)
      ).rejects.toThrow(/Worktree not found/);
      expect(openPanelDialogMock).not.toHaveBeenCalled();
    });

    it("rejects an empty worktreeId rather than treating it as absent", () => {
      // `""` is falsy, so a truthiness-based presence check would skip the
      // unknown-worktree guard and open the workspace root instead.
      expect(() => getAction().argsSchema!.parse({ worktreeId: "" })).toThrow();
    });
  });

  it("still expands ancestors for a reveal path", async () => {
    seedWorktree("wt-1");
    await getAction().run(
      { worktreeId: "wt-1", revealPath: "src/lib/app.ts" },
      {} as ActionContext
    );

    expect(dialogOptions()).toMatchObject({
      browserSelectedPath: "src/lib/app.ts",
      browserExpandedPaths: ["src", "src/lib"],
    });
  });
});
