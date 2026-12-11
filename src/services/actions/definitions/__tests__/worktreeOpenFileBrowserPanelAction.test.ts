// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddPanelOptions } from "@shared/types/addPanelOptions";
import type { PanelInstance, TabGroup } from "@shared/types/panel";
import type { WorktreeState } from "@/types";

const addPanelMock = vi.hoisted(() => vi.fn<(o: AddPanelOptions) => Promise<string | null>>());
const activateTerminalMock = vi.hoisted(() => vi.fn<(id: string) => void>());
const setActiveTabMock = vi.hoisted(() => vi.fn<(groupId: string, panelId: string) => void>());
const getPanelGroupMock = vi.hoisted(() => vi.fn<(id: string) => TabGroup | undefined>());
const setFileBrowserViewMock = vi.hoisted(() =>
  vi.fn<(id: string, patch: Record<string, unknown>) => void>()
);
const openPanelDialogMock = vi.hoisted(() => vi.fn<() => Promise<string | null>>());
const selectWorktreeMock = vi.hoisted(() =>
  vi.fn<(id: string, options?: { source?: string }) => void>()
);
const activeWorktreeIdMock = vi.hoisted(() => ({ current: null as string | null }));
// `panelIds` and `panelsById` are seeded independently, not derived from one
// list: a spawn or hydration batch commits the map first and defers the id
// append, and a fixture that ties them together cannot express that state.
const panelsMock = vi.hoisted(() => ({
  byId: [] as PanelInstance[],
  /** `null` = mirror `byId` (the committed, non-batched case). */
  ids: null as string[] | null,
}));
const worktreesMock = vi.hoisted(() => ({ current: new Map<string, Partial<WorktreeState>>() }));
const followLaunchRedirectMock = vi.hoisted(() => vi.fn<(from: string, to: string) => void>());

vi.mock("@/lib/worktreeLaunchRedirect", () => ({ followLaunchRedirect: followLaunchRedirectMock }));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: {
    getState: () => ({
      panelIds: panelsMock.ids ?? panelsMock.byId.map((panel) => panel.id),
      panelsById: Object.fromEntries(panelsMock.byId.map((panel) => [panel.id, panel])),
      addPanel: addPanelMock,
      activateTerminal: activateTerminalMock,
      setActiveTab: setActiveTabMock,
      getPanelGroup: getPanelGroupMock,
      setFileBrowserView: setFileBrowserViewMock,
    }),
  },
}));

vi.mock("@/store/worktreeStore", () => ({
  useWorktreeSelectionStore: {
    getState: () => ({
      activeWorktreeId: activeWorktreeIdMock.current,
      selectWorktree: selectWorktreeMock,
    }),
  },
}));

// Reachable, not a black hole: the panel action must never present a dialog,
// and an inaccessible `vi.fn()` here would let it do so silently — `await
// undefined` is harmless, so every assertion would still pass.
vi.mock("@/store/panelDialogStore", () => ({
  usePanelDialogStore: { getState: () => ({ openPanelDialog: openPanelDialogMock }) },
}));

vi.mock("@/store/createWorktreeStore", () => ({
  getCurrentViewStore: () => ({
    getState: () => ({ worktrees: worktreesMock.current, isInitialized: true, isLoading: false }),
  }),
  getCurrentViewStoreOrNull: () => ({
    getState: () => ({ worktrees: worktreesMock.current, isInitialized: true, isLoading: false }),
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
import { formatErrorMessage } from "@shared/utils/errorMessage";
import type { ActionRegistry, ActionCallbacks } from "../../actionTypes";
import { registerWorktreeContextActions } from "../worktreeContextActions";
import { useFileDocumentStore } from "@/store/fileDocumentStore";
import { UnactionableTargetError } from "@/services/actions/unactionableTarget";
import { __resetFileBrowserNavigationForTests } from "@/panels/file-browser/guardedFileBrowserView";
import {
  __resetPanelCloseGuardsForTests,
  registerPanelCloseGuard,
} from "@/services/panelCloseGuard";

function getAction() {
  const actions: ActionRegistry = new Map();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial callbacks: only onInject is reachable here
  const callbacks = { onInject: vi.fn() } as unknown as ActionCallbacks;
  registerWorktreeContextActions(actions, callbacks);
  const factory = actions.get("worktree.openFileBrowserPanel");
  if (!factory) throw new Error("worktree.openFileBrowserPanel is not registered");
  return factory();
}

function seedWorktree(id: string, overrides: Partial<WorktreeState> = {}) {
  worktreesMock.current.set(id, { id, path: `/repo/${id}`, name: id, ...overrides });
}

/** A file-browser panel record as the registry would hold it. */
function browserPanel(id: string, fields: Partial<PanelInstance> = {}): PanelInstance {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture: only the fields the dedup scan reads
  return { id, kind: "file-browser", title: id, location: "grid", ...fields } as PanelInstance;
}

/** The options the action passed to `addPanel` on its only call. */
function addPanelOptions() {
  expect(addPanelMock).toHaveBeenCalledTimes(1);
  return addPanelMock.mock.calls[0]![0];
}

beforeEach(() => {
  vi.clearAllMocks();
  worktreesMock.current = new Map();
  panelsMock.byId = [];
  panelsMock.ids = null;
  activeWorktreeIdMock.current = null;
  getPanelGroupMock.mockReturnValue(undefined);
  addPanelMock.mockResolvedValue("fb-panel-1");
});

afterEach(() => {
  // A suite-wide invariant rather than one test: this action opens a persistent
  // panel, and the whole point of the split is that it never presents the
  // ephemeral dialog its sibling owns — on any path, including the failures.
  expect(openPanelDialogMock).not.toHaveBeenCalled();
});

describe("worktree.openFileBrowserPanel", () => {
  describe("target resolution", () => {
    it("opens a grid panel for an explicit worktreeId", async () => {
      seedWorktree("wt-1", { branch: "feature/x" });
      const result = await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      const options = addPanelOptions();
      expect(options).toMatchObject({
        kind: "file-browser",
        worktreeId: "wt-1",
        title: "Files — feature/x",
        location: "grid",
      });
      // The marker's absence is what makes this a WORKTREE browser: the
      // defaults factory treats either the marker or a missing worktreeId as
      // workspace-rooted, and the pane then ignores the worktreeId entirely —
      // so stamping it here would browse the workspace root while every other
      // assertion above still passed (#11489).
      expect(options).not.toHaveProperty("browserWorkspaceRooted");
      expect(result).toEqual({ panelId: "fb-panel-1" });
    });

    it("prefers the focused worktree over the active one", async () => {
      seedWorktree("wt-focus");
      seedWorktree("wt-active");
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-focus",
        activeWorktreeId: "wt-active",
      } as ActionContext);

      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-focus" });
    });

    it("opens the workspace root when no worktree is in context", async () => {
      await getAction().run(undefined, {
        projectName: "Notes",
        projectPath: "/folders/notes",
      } as ActionContext);

      const options = addPanelOptions();
      expect(options).toMatchObject({ title: "Files — Notes", location: "grid" });
      // Both absences are the contract: no `worktreeId` is what tells the
      // create path to resolve this view's own workspace folder, and
      // `browserWorkspaceRooted` is derived from that absence rather than
      // passed — an opener that stamped it would be deciding placement
      // metadata it has no business deciding (#11489).
      expect(options).not.toHaveProperty("worktreeId");
      expect(options).not.toHaveProperty("browserWorkspaceRooted");
    });

    it("throws rather than silently no-opping with nothing to browse", async () => {
      await expect(getAction().run(undefined, {} as ActionContext)).rejects.toThrow(
        /No folder to browse/
      );
      expect(addPanelMock).not.toHaveBeenCalled();
    });

    it("throws on an explicit worktreeId that does not resolve", async () => {
      await expect(
        getAction().run({ worktreeId: "ghost" }, { projectPath: "/folders/notes" } as ActionContext)
      ).rejects.toThrow(/Worktree not found/);
      // Never the folder *above* the one named — the wrong folder, not a
      // degraded one.
      expect(addPanelMock).not.toHaveBeenCalled();
    });

    it("throws for a stale focused worktree instead of widening to the project root", async () => {
      await expect(
        getAction().run(undefined, {
          focusedWorktreeId: "wt-deleted",
          projectPath: "/folders/notes",
        } as ActionContext)
      ).rejects.toThrow(/Worktree not found/);
      expect(addPanelMock).not.toHaveBeenCalled();
    });

    it("opens a deleted selection's files in main and takes the user there (#18436)", async () => {
      seedWorktree("wt-feature");
      seedWorktree("wt-main", { isMainWorktree: true, branch: "main" });
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        projectPath: "/repo",
        dispatchSource: "user",
      } as ActionContext);

      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-main" });
      expect(followLaunchRedirectMock).toHaveBeenCalledWith("wt-gone", "wt-main", {
        addsPanel: true,
      });
      // Moved before the panel lands: the grid backgrounds a panel outside the
      // active worktree.
      expect(followLaunchRedirectMock.mock.invocationCallOrder[0]).toBeLessThan(
        addPanelMock.mock.invocationCallOrder[0]!
      );
    });

    it("redirects an agent's dispatch too, without moving the user", async () => {
      seedWorktree("wt-main", { isMainWorktree: true });
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        dispatchSource: "agent",
      } as ActionContext);

      // Unfocused: focusing a panel selects its worktree, moving the view.
      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-main", focusPolicy: "preserve" });
      expect(followLaunchRedirectMock).not.toHaveBeenCalled();
      expect(selectWorktreeMock).not.toHaveBeenCalled();
    });

    it("follows to a browser main already has, which adds no panel", async () => {
      seedWorktree("wt-main", { isMainWorktree: true });
      panelsMock.byId = [browserPanel("fb-main", { worktreeId: "wt-main" })];
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        dispatchSource: "user",
      } as ActionContext);

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(followLaunchRedirectMock).toHaveBeenCalledWith("wt-gone", "wt-main", {
        addsPanel: false,
      });
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-main");
    });

    it("leaves a browser an agent's redirect finds unfocused", async () => {
      seedWorktree("wt-main", { isMainWorktree: true });
      panelsMock.byId = [browserPanel("fb-main", { worktreeId: "wt-main" })];
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        dispatchSource: "agent",
      } as ActionContext);

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("keeps a live active worktree when only the focus is stale", async () => {
      seedWorktree("wt-main", { isMainWorktree: true });
      seedWorktree("wt-1");
      await getAction().run(undefined, {
        focusedWorktreeId: "wt-gone",
        activeWorktreeId: "wt-1",
        dispatchSource: "user",
      } as ActionContext);

      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1" });
      expect(followLaunchRedirectMock).not.toHaveBeenCalled();
    });
  });

  describe("focus policy", () => {
    it("takes focus on a foreground dispatch", async () => {
      seedWorktree("wt-1");
      await getAction().run({ worktreeId: "wt-1" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(addPanelOptions()).toMatchObject({ focusPolicy: "take" });
    });

    it("leaves focus to the store for an agent dispatch", async () => {
      seedWorktree("wt-1");
      await getAction().run({ worktreeId: "wt-1" }, {
        dispatchSource: "agent",
      } as ActionContext);

      // Omitted entirely rather than set to a passive value: the store's own
      // "auto" vs "preserve" resolution is what keeps a background open from
      // stealing focus from a typing user.
      expect(addPanelOptions()).not.toHaveProperty("focusPolicy");
    });
  });

  describe("reuse", () => {
    it("focuses the existing browser for the same worktree instead of opening a second", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-existing", { worktreeId: "wt-1" })];

      const result = await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
      expect(result).toEqual({ panelId: "fb-existing" });
    });

    it("reuses a workspace-rooted browser for a workspace-rooted request", async () => {
      panelsMock.byId = [browserPanel("fb-workspace", { browserWorkspaceRooted: true })];

      const result = await getAction().run(undefined, {
        projectPath: "/folders/notes",
      } as ActionContext);

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(result).toEqual({ panelId: "fb-workspace" });
    });

    it("keeps a workspace-rooted browser distinct from a worktree request that shares its placement id", async () => {
      // Placement stamps the active worktree onto a workspace-rooted panel so
      // it lands in a rendered index bucket (#11489). Matching on that id would
      // hand a worktree request the workspace browser — a different folder.
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-workspace", { worktreeId: "wt-1", browserWorkspaceRooted: true }),
      ];

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1" });
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("reuses a workspace-rooted browser that carries a placement worktreeId", async () => {
      // The mirror of the case above: once promotion stamps a worktreeId on it,
      // the marker is the only thing still identifying it as the workspace
      // browser, so a workspace request must follow the marker, not the id.
      panelsMock.byId = [
        browserPanel("fb-workspace", { worktreeId: "wt-1", browserWorkspaceRooted: true }),
      ];

      const result = await getAction().run(undefined, {
        projectPath: "/folders/notes",
      } as ActionContext);

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(result).toEqual({ panelId: "fb-workspace" });
    });

    it("does not hand a workspace request a worktree browser", async () => {
      panelsMock.byId = [browserPanel("fb-worktree", { worktreeId: "wt-1" })];

      await getAction().run(undefined, { projectPath: "/folders/notes" } as ActionContext);

      expect(addPanelOptions()).not.toHaveProperty("worktreeId");
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("does not reuse a browser for a different worktree", async () => {
      seedWorktree("wt-1");
      seedWorktree("wt-2");
      panelsMock.byId = [browserPanel("fb-other", { worktreeId: "wt-2" })];

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1" });
    });

    it("does not reuse a record the panel list has not admitted", async () => {
      // `panelsById` holds more than the grid does: a superseded hydration
      // leaves its abandoned panels there deliberately, and a batch commits the
      // map before appending ids. Neither can be focused — `activateTerminal`
      // walks the same id list — so reusing one would report a panel the user
      // never sees, which is worse than a duplicate.
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-unlisted", { worktreeId: "wt-1" })];
      panelsMock.ids = [];

      const result = await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(result).toEqual({ panelId: "fb-panel-1" });
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("surfaces a reused browser that sits behind a sibling tab", async () => {
      // Activation moves `focusedId`, but a group renders its own stored active
      // tab in preference to it — so without this the browser stays hidden
      // behind whatever tab the group was showing.
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-tabbed", { worktreeId: "wt-1" })];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture: only the id is read
      getPanelGroupMock.mockReturnValue({ id: "group-1", activeTabId: "other" } as TabGroup);

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(setActiveTabMock).toHaveBeenCalledWith("group-1", "fb-tabbed");
    });

    it("does not pull a reused browser in front of a user an MCP dispatch is suppressed against", async () => {
      // The create path omits `focusPolicy` for an agent dispatch precisely so
      // the store resolves "preserve" under a live suppression lease. Reuse
      // calls `activateTerminal`, which moves `focusedId` AND leaves fullscreen
      // — so running it unconditionally lets the one dispatch the guard exists
      // for steal focus from a typing user, with the outcome turning on nothing
      // but whether a browser happened to be open already.
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-existing", { worktreeId: "wt-1" })];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture: only the id is read
      getPanelGroupMock.mockReturnValue({ id: "group-1", activeTabId: "other" } as TabGroup);
      // The real guard, held the way `useMcpBridge` holds it around every MCP
      // dispatch, rather than a mock of it that could drift.
      const { runWithMcpSpawnFocusSuppressed } = await import("@/store/mcpSpawnFocusGuard");

      const result = await runWithMcpSpawnFocusSuppressed(async () =>
        getAction().run({ worktreeId: "wt-1" }, { dispatchSource: "agent" } as ActionContext)
      );

      expect(activateTerminalMock).not.toHaveBeenCalled();
      // Swapping the group's visible tab is part of the same "show me this"
      // gesture, so it is suppressed with it — otherwise the sibling the user
      // was reading gets replaced without anything asking for it.
      expect(setActiveTabMock).not.toHaveBeenCalled();
      // Still the reuse path, not a silent refusal: the browser is found and
      // reported, it just isn't dragged in front of the user.
      expect(addPanelMock).not.toHaveBeenCalled();
      expect(result).toEqual({ panelId: "fb-existing" });
    });

    it("still surfaces a reused browser for a person acting while a lease is held", async () => {
      // The lease is a coarse time window over a whole MCP dispatch and readily
      // overlaps an unrelated human action; someone who just asked to browse is
      // not the background focus theft it guards against — the same reason the
      // create path passes an explicit `focusPolicy: "take"` that bypasses it.
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-existing", { worktreeId: "wt-1" })];
      const { runWithMcpSpawnFocusSuppressed } = await import("@/store/mcpSpawnFocusGuard");

      await runWithMcpSpawnFocusSuppressed(async () =>
        getAction().run({ worktreeId: "wt-1" }, { dispatchSource: "user" } as ActionContext)
      );

      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
    });

    it.each(["dialog", "trash", "background", "dock", "overlay"] as const)(
      "does not reuse a %s browser",
      async (location) => {
        // None of these surface anything when activated, and reusing a dialog
        // record in particular would hand the grid an uncounted, unpersisted
        // panel instead of opening a real one.
        seedWorktree("wt-1");
        panelsMock.byId = [browserPanel("fb-hidden", { worktreeId: "wt-1", location })];

        await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

        expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1" });
        expect(activateTerminalMock).not.toHaveBeenCalled();
      }
    );

    it("does not reuse a panel of another kind", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture: only the fields the dedup scan reads
        { id: "file-1", kind: "file", location: "grid", worktreeId: "wt-1" } as PanelInstance,
      ];

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(addPanelMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("placement (#11917)", () => {
    it("declares the placement fields the dock launcher forwards", () => {
      // `getAction().run()` below is called directly, so it never sees
      // `ActionService`'s parse. This is the half that would break silently:
      // an undeclared field is DROPPED, not rejected, so the launcher's "Open
      // in dock" heading would keep promising a surface the panel never
      // reaches.
      const parsed = getAction().argsSchema?.parse({
        worktreeId: "wt-1",
        location: "dock",
        activateDockOnCreate: true,
      });
      expect(parsed).toMatchObject({ location: "dock", activateDockOnCreate: true });
    });

    it("rejects a placement that is neither surface", () => {
      expect(() => getAction().argsSchema?.parse({ location: "dialog" })).toThrow();
    });

    it("defaults to the grid, so every caller predating the dock keeps its surface", async () => {
      seedWorktree("wt-1", { branch: "feature/x" });
      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      const options = addPanelOptions();
      expect(options).toMatchObject({ location: "grid" });
      expect(options.activateDockOnCreate).not.toBe(true);
    });

    it("forwards the dock placement and the activation the launcher asked for", async () => {
      seedWorktree("wt-1", { branch: "feature/x" });
      await getAction().run(
        { worktreeId: "wt-1", location: "dock", activateDockOnCreate: true },
        {} as ActionContext
      );

      expect(addPanelOptions()).toMatchObject({
        kind: "file-browser",
        location: "dock",
        activateDockOnCreate: true,
      });
    });

    it("parks a dock panel without asking for the chip when activation was not requested", async () => {
      seedWorktree("wt-1");
      await getAction().run({ worktreeId: "wt-1", location: "dock" }, {} as ActionContext);

      const options = addPanelOptions();
      expect(options).toMatchObject({ location: "dock" });
      // Truthiness is what `addPanel` reads, so this is the whole contract —
      // absent and explicitly false are the same request.
      expect(options.activateDockOnCreate).not.toBe(true);
    });

    it("reuses the docked browser for a dock request rather than opening a second", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-docked", { worktreeId: "wt-1", location: "dock" })];

      const result = await getAction().run(
        { worktreeId: "wt-1", location: "dock" },
        {} as ActionContext
      );

      expect(addPanelMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-docked");
      expect(result).toEqual({ panelId: "fb-docked" });
    });

    it("does not answer a dock request with the grid browser for the same folder", async () => {
      // Reusing across surfaces would leave the dock empty after a gesture that
      // named it — and moving the panel over instead would drag its whole tab
      // group along.
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-grid", { worktreeId: "wt-1", location: "grid" })];

      const result = await getAction().run(
        { worktreeId: "wt-1", location: "dock" },
        {} as ActionContext
      );

      expect(activateTerminalMock).not.toHaveBeenCalled();
      expect(addPanelOptions()).toMatchObject({ location: "dock" });
      expect(result).toEqual({ panelId: "fb-panel-1" });
    });

    it("does not answer a grid request with the docked browser for the same folder", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-docked", { worktreeId: "wt-1", location: "dock" })];

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(activateTerminalMock).not.toHaveBeenCalled();
      expect(addPanelOptions()).toMatchObject({ location: "grid" });
    });

    it("applies a reveal to the docked browser it reuses", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-docked", { worktreeId: "wt-1", location: "dock" })];

      await getAction().run(
        { worktreeId: "wt-1", location: "dock", revealPath: "src/app.ts" },
        {} as ActionContext
      );

      expect(setFileBrowserViewMock).toHaveBeenCalledWith(
        "fb-docked",
        expect.objectContaining({ browserSelectedPath: "src/app.ts" })
      );
    });
  });

  describe("reveal", () => {
    it("expands ancestors of a reveal path on a fresh panel", async () => {
      seedWorktree("wt-1");
      await getAction().run(
        { worktreeId: "wt-1", revealPath: "src/lib/app.ts" },
        {} as ActionContext
      );

      expect(addPanelOptions()).toMatchObject({
        browserSelectedPath: "src/lib/app.ts",
        browserExpandedPaths: ["src", "src/lib"],
      });
    });

    it("normalizes a Windows-shaped reveal path", async () => {
      // Row keys and `ancestorDirectories` both speak forward slashes, so a
      // backslash path would select nothing at all.
      seedWorktree("wt-1");
      await getAction().run(
        { worktreeId: "wt-1", revealPath: "src\\lib\\app.ts" },
        {} as ActionContext
      );

      expect(addPanelOptions()).toMatchObject({ browserSelectedPath: "src/lib/app.ts" });
    });

    it("applies a reveal to a reused panel rather than dropping it", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", {
          worktreeId: "wt-1",
          browserExpandedPaths: ["docs"],
          browserRootPath: "packages/app",
        }),
      ];

      await getAction().run(
        { worktreeId: "wt-1", revealPath: "src/lib/app.ts" },
        {} as ActionContext
      );

      expect(setFileBrowserViewMock).toHaveBeenCalledWith("fb-existing", {
        browserSelectedPath: "src/lib/app.ts",
        // The user's own expansion survives — a reveal adds to what is open.
        browserExpandedPaths: ["docs", "src", "src/lib"],
        // The target is outside the scoped root, so the scope has to go or the
        // selection would name a row the tree does not contain.
        browserRootPath: "",
        // A reveal is something to look at, so it opens a collapsed viewer (#17197).
        browserViewerCollapsed: false,
      });
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
    });

    it("keeps a scoped root when the revealed path is already inside it", async () => {
      // Dropping a scope the user chose is not part of revealing something they
      // can already see.
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "packages/app" }),
      ];

      await getAction().run(
        { worktreeId: "wt-1", revealPath: "packages/app/src/main.ts" },
        {} as ActionContext
      );

      expect(setFileBrowserViewMock.mock.calls[0]![1]).not.toHaveProperty("browserRootPath");
    });

    it("does not mistake a sibling directory for a child of the scoped root", async () => {
      // A prefix comparison would call `packages/apply/x.ts` a child of
      // `packages/app` and leave the tree scoped where the row cannot appear.
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "packages/app" }),
      ];

      await getAction().run(
        { worktreeId: "wt-1", revealPath: "packages/apply/x.ts" },
        {} as ActionContext
      );

      expect(setFileBrowserViewMock.mock.calls[0]![1]).toMatchObject({ browserRootPath: "" });
    });

    it("leaves a reused panel's view untouched when nothing is revealed", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "packages/app" }),
      ];

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);

      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
    });

    it("treats a reveal of the root as no reveal at all", async () => {
      // Revealing the root passes no path while still carrying a revealKind —
      // which is exactly why presence of a reveal cannot pick the surface.
      seedWorktree("wt-1");
      await getAction().run(
        { worktreeId: "wt-1", revealPath: "", revealKind: "directory" },
        {} as ActionContext
      );

      expect(addPanelOptions()).not.toHaveProperty("browserSelectedPath");
    });

    it("expands a revealed directory itself, not just its ancestors", async () => {
      seedWorktree("wt-1");
      await getAction().run(
        { worktreeId: "wt-1", revealPath: "src/lib", revealKind: "directory" },
        {} as ActionContext
      );

      expect(addPanelOptions()).toMatchObject({ browserExpandedPaths: ["src", "src/lib"] });
    });
  });

  describe("unsaved drafts in a reused browser (#17197)", () => {
    function seedDirtyDraft(panelId: string, dirty = true) {
      useFileDocumentStore.getState().setFileDocument(panelId, {
        identityKey: `doc:${panelId}`,
        fileName: "notes.md",
        draftText: dirty ? "edited" : null,
        dirty,
        conflict: false,
        save: vi.fn(async () => ({ status: "saved" as const })),
        discard: vi.fn(async () => {}),
      });
    }

    beforeEach(() => {
      __resetPanelCloseGuardsForTests();
      __resetFileBrowserNavigationForTests();
      useFileDocumentStore.setState({ byPanelId: {} });
    });

    it("asks before a reveal moves a dirty draft's browser off its file, and keeps it on cancel", async () => {
      seedWorktree("wt-1");
      activeWorktreeIdMock.current = "wt-other";
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => "cancel" as const);
      registerPanelCloseGuard("fb-existing", guard);

      const result = await getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(guard).toHaveBeenCalledTimes(1);
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      // Cancel leaves the person where they were: no worktree switch, no focus.
      expect(selectWorktreeMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
      // They answered the prompt themselves, so there is no failure to report.
      expect(result).toEqual({ panelId: "fb-existing" });
    });

    it("reports a cancelled prompt to an agent as a refusal rather than a reveal", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => "cancel" as const);
      registerPanelCloseGuard("fb-existing", guard);

      const error = await getAction()
        .run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
          dispatchSource: "agent",
        } as ActionContext)
        .catch((e: unknown) => e);

      // Asked first — an unsuppressed agent dispatch may prompt — and the
      // refusal says the prompt was cancelled, not that it was never shown.
      expect(guard).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(UnactionableTargetError);
      expect(formatErrorMessage(error, "")).toMatch(/prompt for 'notes\.md'.*was cancelled/);
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("refuses without prompting when the dispatch may not take focus", async () => {
      // A modal over a typing user is a bigger interruption than the focus
      // change the suppression lease holds back.
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => "proceed" as const);
      registerPanelCloseGuard("fb-existing", guard);
      const { runWithMcpSpawnFocusSuppressed } = await import("@/store/mcpSpawnFocusGuard");

      const error = await runWithMcpSpawnFocusSuppressed(async () =>
        getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
          dispatchSource: "agent",
        } as ActionContext)
      ).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnactionableTargetError);
      expect(formatErrorMessage(error, "")).toMatch(/unsaved changes to 'notes\.md'/);
      expect(guard).not.toHaveBeenCalled();
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it.each([
      ["a clean document", false, "src/app.ts"],
      ["the draft's own file", true, "docs/notes.md"],
    ] as const)(
      "still reveals under suppression when the move leaves no draft behind: %s",
      async (_label, dirty, revealPath) => {
        seedWorktree("wt-1");
        panelsMock.byId = [
          browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
        ];
        seedDirtyDraft("fb-existing", dirty);
        const guard = vi.fn(async () => "cancel" as const);
        registerPanelCloseGuard("fb-existing", guard);
        const { runWithMcpSpawnFocusSuppressed } = await import("@/store/mcpSpawnFocusGuard");

        const result = await runWithMcpSpawnFocusSuppressed(async () =>
          getAction().run({ worktreeId: "wt-1", revealPath }, {
            dispatchSource: "agent",
          } as ActionContext)
        );

        expect(guard).not.toHaveBeenCalled();
        expect(setFileBrowserViewMock).toHaveBeenCalledWith(
          "fb-existing",
          expect.objectContaining({ browserSelectedPath: revealPath })
        );
        // Suppressed as before: the browser is updated, not pulled in front.
        expect(activateTerminalMock).not.toHaveBeenCalled();
        expect(result).toEqual({ panelId: "fb-existing" });
      }
    );

    it("lets only the latest of two reveals land on one answered prompt", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      let answer: (verdict: "proceed" | "cancel") => void = () => {};
      const guard = vi.fn(
        () =>
          new Promise<"proceed" | "cancel">((resolve) => {
            answer = resolve;
          })
      );
      registerPanelCloseGuard("fb-existing", guard);
      const ctx = { dispatchSource: "user" } as ActionContext;

      const first = getAction().run({ worktreeId: "wt-1", revealPath: "src/a.ts" }, ctx);
      const second = getAction().run({ worktreeId: "wt-1", revealPath: "src/b.ts" }, ctx);
      await vi.waitFor(() => expect(guard).toHaveBeenCalled());
      answer("proceed");
      await Promise.all([first, second]);

      // One prompt for both, and the earlier target never writes over the later.
      expect(guard).toHaveBeenCalledTimes(1);
      expect(setFileBrowserViewMock).toHaveBeenCalledTimes(1);
      expect(setFileBrowserViewMock.mock.calls[0]![1]).toMatchObject({
        browserSelectedPath: "src/b.ts",
      });
      expect(activateTerminalMock).toHaveBeenCalledTimes(1);
    });

    it("builds the reveal from the browser as it stands once the prompt is answered", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", {
          worktreeId: "wt-1",
          browserSelectedPath: "docs/notes.md",
          browserExpandedPaths: ["docs"],
        }),
      ];
      seedDirtyDraft("fb-existing");
      registerPanelCloseGuard("fb-existing", async () => {
        // The user expanded another folder while the prompt was up.
        panelsMock.byId = [
          browserPanel("fb-existing", {
            worktreeId: "wt-1",
            browserSelectedPath: "docs/notes.md",
            browserExpandedPaths: ["docs", "lib"],
          }),
        ];
        return "proceed";
      });

      await getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(setFileBrowserViewMock.mock.calls[0]![1]).toMatchObject({
        browserExpandedPaths: ["docs", "lib", "src"],
      });
    });

    it("does not navigate or focus a browser trashed while the prompt was up", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => {
        // Still a file-browser record, still listed — only the reuse rules
        // the action re-checks after the wait can tell it is gone.
        panelsMock.byId = [
          browserPanel("fb-existing", {
            worktreeId: "wt-1",
            browserSelectedPath: "docs/notes.md",
            location: "trash",
          }),
        ];
        return "proceed" as const;
      });
      registerPanelCloseGuard("fb-existing", guard);

      const error = await getAction()
        .run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
          dispatchSource: "user",
        } as ActionContext)
        .catch((e: unknown) => e);

      expect(guard).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(UnactionableTargetError);
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
      expect(addPanelMock).not.toHaveBeenCalled();
    });

    it("refuses a browser whose close was approved while the reveal's prompt was up", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const { replaceClosingIds } = await import("@/services/terminal/optimisticPanelCloseIds");
      registerPanelCloseGuard("fb-existing", async () => {
        replaceClosingIds(new Set(["fb-existing"]));
        return "proceed";
      });
      const error = await getAction()
        .run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
          dispatchSource: "user",
        } as ActionContext)
        .catch((e: unknown) => e)
        .finally(() => replaceClosingIds(new Set()));

      expect(error).toBeInstanceOf(UnactionableTargetError);
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
      expect(addPanelMock).not.toHaveBeenCalled();
    });

    it("opens a fresh browser rather than revealing into one whose close is under way", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [browserPanel("fb-closing", { worktreeId: "wt-1" })];
      const { replaceClosingIds } = await import("@/services/terminal/optimisticPanelCloseIds");
      replaceClosingIds(new Set(["fb-closing"]));
      try {
        await getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
          dispatchSource: "user",
        } as ActionContext);
      } finally {
        replaceClosingIds(new Set());
      }

      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
      expect(addPanelOptions()).toMatchObject({ browserSelectedPath: "src/app.ts" });
    });

    it("applies the reveal once the prompt lets it through", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => "proceed" as const);
      registerPanelCloseGuard("fb-existing", guard);

      const result = await getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(guard).toHaveBeenCalledTimes(1);
      expect(setFileBrowserViewMock).toHaveBeenCalledWith(
        "fb-existing",
        expect.objectContaining({ browserSelectedPath: "src/app.ts" })
      );
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
      expect(result).toEqual({ panelId: "fb-existing" });
    });

    it("does not ask when the reveal names the file the draft is already on", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserSelectedPath: "docs/notes.md" }),
      ];
      seedDirtyDraft("fb-existing");
      const guard = vi.fn(async () => "cancel" as const);
      registerPanelCloseGuard("fb-existing", guard);

      await getAction().run({ worktreeId: "wt-1", revealPath: "docs/notes.md" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(guard).not.toHaveBeenCalled();
      expect(setFileBrowserViewMock).toHaveBeenCalledWith(
        "fb-existing",
        expect.objectContaining({ browserSelectedPath: "docs/notes.md" })
      );
    });

    it("opens a collapsed viewer so the revealed file is on screen", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserViewerCollapsed: true }),
      ];

      await getAction().run({ worktreeId: "wt-1", revealPath: "src/app.ts" }, {
        dispatchSource: "user",
      } as ActionContext);

      expect(setFileBrowserViewMock).toHaveBeenCalledWith(
        "fb-existing",
        expect.objectContaining({
          browserSelectedPath: "src/app.ts",
          browserViewerCollapsed: false,
        })
      );
    });
  });

  describe("visibility of the target worktree", () => {
    it("follows a person to the worktree they asked to browse", async () => {
      // The grid renders only the active worktree's bucket, so a panel created
      // for any other worktree is backgrounded on arrival — dispatch would
      // report ok with nothing on screen.
      seedWorktree("wt-other");
      activeWorktreeIdMock.current = "wt-active";

      await getAction().run({ worktreeId: "wt-other" }, {
        dispatchSource: "context-menu",
      } as ActionContext);

      expect(selectWorktreeMock).toHaveBeenCalledWith("wt-other", { source: "user" });
    });

    it("does not move the user for an agent dispatch", async () => {
      seedWorktree("wt-other");
      activeWorktreeIdMock.current = "wt-active";

      await getAction().run({ worktreeId: "wt-other" }, {
        dispatchSource: "agent",
      } as ActionContext);

      expect(selectWorktreeMock).not.toHaveBeenCalled();
    });

    it("does not re-select the worktree already showing", async () => {
      // Selecting re-persists the restore target and touches the MRU; browsing
      // the worktree you are already in is not a navigation worth recording.
      seedWorktree("wt-1");
      activeWorktreeIdMock.current = "wt-1";

      await getAction().run({ worktreeId: "wt-1" }, { dispatchSource: "user" } as ActionContext);

      expect(selectWorktreeMock).not.toHaveBeenCalled();
    });

    it("has no worktree to select for a workspace-rooted open", async () => {
      await getAction().run(undefined, {
        dispatchSource: "user",
        projectPath: "/folders/notes",
      } as ActionContext);

      expect(selectWorktreeMock).not.toHaveBeenCalled();
    });
  });

  describe("panel ceiling", () => {
    it("throws a refusal the callers can recognise as already reported", async () => {
      // Thrown, not a bare return: a silent refusal reports ok from dispatch
      // with nothing on screen. Asserted through the classifier the callers
      // actually use, so the two cannot drift apart into a message that is
      // raised but no longer suppresses the misleading follow-up toast.
      seedWorktree("wt-1");
      addPanelMock.mockResolvedValue(null);
      const { isPanelLimitError } = await import("../panelLimitError");

      const error = await getAction()
        .run({ worktreeId: "wt-1" }, {} as ActionContext)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(isPanelLimitError(formatErrorMessage(error, "not an error"))).toBe(true);
    });
  });

  describe("palette gate", () => {
    // `PaletteBehavior` is a union; only the requireContext arm carries
    // `isReady`, so narrow on the mode rather than casting.
    const isReady = (ctx: ActionContext) => {
      const palette = getAction().palette;
      return palette?.mode === "requireContext" ? palette.isReady(ctx) : false;
    };

    it("is ready for a worktree, a project or a scratch", () => {
      seedWorktree("wt-1");
      expect(isReady({ focusedWorktreeId: "wt-1" } as ActionContext)).toBe(true);
      expect(isReady({ activeWorktreeId: "wt-1" } as ActionContext)).toBe(true);
      expect(isReady({ projectPath: "/folders/notes" } as ActionContext)).toBe(true);
      expect(isReady({ scratchPath: "/scratches/one" } as ActionContext)).toBe(true);
    });

    it("is not ready with no workspace at all", () => {
      expect(isReady({} as ActionContext)).toBe(false);
    });

    it("gates the palette row rather than dispatch, so an explicit arg still runs", async () => {
      // `isEnabled` would gate dispatch from ActionContext alone and never see
      // args, refusing an explicit worktree while an empty context held focus.
      seedWorktree("wt-1");
      expect(isReady({} as ActionContext)).toBe(false);

      await getAction().run({ worktreeId: "wt-1" }, {} as ActionContext);
      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1" });
    });

    it("is not ready for a focused worktree that no longer exists", () => {
      // A stale id now makes `run` throw, so a readiness check that only tested
      // for a non-empty string would enable a row that cannot open anything.
      expect(isReady({ focusedWorktreeId: "wt-gone" } as ActionContext)).toBe(false);
    });

    it("is ready for a deleted target while a live worktree is left to open (#18436)", () => {
      seedWorktree("wt-main", { isMainWorktree: true });
      expect(isReady({ focusedWorktreeId: "wt-gone", projectPath: "/repo" } as ActionContext)).toBe(
        true
      );
    });

    it("rejects an empty worktreeId rather than treating it as absent", () => {
      // `""` is falsy, so a truthiness-based presence check would skip the
      // unknown-worktree guard and open the workspace root instead.
      expect(() => getAction().argsSchema!.parse({ worktreeId: "" })).toThrow();
    });
  });

  describe("rootPath", () => {
    const run = (args: Record<string, unknown>, ctx: Partial<ActionContext> = {}) =>
      getAction().run({ worktreeId: "wt-1", ...args }, ctx as ActionContext);

    it("opens a new panel rooted at the folder", async () => {
      seedWorktree("wt-1");
      await run({ rootPath: "content" });
      expect(addPanelOptions()).toMatchObject({ worktreeId: "wt-1", browserRootPath: "content" });
    });

    it("normalizes separators, dot segments and trailing slashes", async () => {
      seedWorktree("wt-1");
      await run({ rootPath: ".\\content\\posts//./" });
      expect(addPanelOptions()).toMatchObject({ browserRootPath: "content/posts" });
    });

    it("passes the root when docking", async () => {
      seedWorktree("wt-1");
      await run({ rootPath: "content", location: "dock" });
      expect(addPanelOptions()).toMatchObject({ location: "dock", browserRootPath: "content" });
    });

    it("sets no root on create when none, or the base folder, is named", async () => {
      seedWorktree("wt-1");
      await run({ rootPath: "." });
      expect(addPanelOptions()).not.toHaveProperty("browserRootPath");
    });

    it.each([
      "/etc",
      "\\\\server\\share",
      "C:\\repo",
      "C:content",
      "./C:/repo",
      "../other",
      "a/../../b",
      "a\\..\\b",
    ])("rejects %s before anything is selected, focused or created", async (rootPath) => {
      seedWorktree("wt-1");
      activeWorktreeIdMock.current = "wt-other";
      await expect(
        run({ rootPath }, { dispatchSource: "user" } as Partial<ActionContext>)
      ).rejects.toThrow(/Root must be inside the worktree/);
      expect(selectWorktreeMock).not.toHaveBeenCalled();
      expect(addPanelMock).not.toHaveBeenCalled();
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
      expect(activateTerminalMock).not.toHaveBeenCalled();
    });

    it("rescopes an existing panel instead of opening a second one", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", {
          worktreeId: "wt-1",
          browserRootPath: "docs",
          browserSelectedPath: "docs/a.md",
        }),
      ];

      await run({ rootPath: "content" });

      expect(addPanelMock).not.toHaveBeenCalled();
      // Root only: the user's selection and expansions are not part of it.
      expect(setFileBrowserViewMock).toHaveBeenCalledWith("fb-existing", {
        browserRootPath: "content",
      });
      expect(activateTerminalMock).toHaveBeenCalledWith("fb-existing");
    });

    it("resets a scoped panel to the base folder for an explicit empty root", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "docs" }),
      ];

      await run({ rootPath: "" });

      expect(setFileBrowserViewMock).toHaveBeenCalledWith("fb-existing", { browserRootPath: "" });
    });

    it("leaves the scope alone when no root is named", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "docs" }),
      ];

      await run({});

      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
    });

    it("applies the explicit root together with a reveal inside it", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserExpandedPaths: ["docs"] }),
      ];

      await run({ rootPath: "content", revealPath: "content/posts/a.md" });

      expect(setFileBrowserViewMock).toHaveBeenCalledTimes(1);
      expect(setFileBrowserViewMock).toHaveBeenCalledWith("fb-existing", {
        browserRootPath: "content",
        browserSelectedPath: "content/posts/a.md",
        browserExpandedPaths: ["content", "content/posts", "docs"],
        // A reveal is something to look at, so it opens a collapsed viewer (#17197).
        browserViewerCollapsed: false,
      });
    });

    it("keeps the explicit root over the outside-reveal reset when the reveal is inside", async () => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "packages/app" }),
      ];

      await run({ rootPath: "content", revealPath: "content", revealKind: "directory" });

      expect(setFileBrowserViewMock.mock.calls[0]![1]).toMatchObject({
        browserRootPath: "content",
      });
    });

    it("seeds a new panel with both the root and the reveal", async () => {
      seedWorktree("wt-1");
      await run({ rootPath: "content", revealPath: "content/a.md" });
      expect(addPanelOptions()).toMatchObject({
        browserRootPath: "content",
        browserSelectedPath: "content/a.md",
      });
    });

    it.each(["README.md", "contentx/a.md", "content/../README.md", "content\\..\\x"])(
      "rejects a reveal of %s outside the root before any side effect",
      async (revealPath) => {
        seedWorktree("wt-1");
        panelsMock.byId = [browserPanel("fb-existing", { worktreeId: "wt-1" })];
        activeWorktreeIdMock.current = "wt-other";

        await expect(
          run({ rootPath: "content", revealPath }, {
            dispatchSource: "user",
          } as Partial<ActionContext>)
        ).rejects.toThrow(/outside the root content/);

        expect(selectWorktreeMock).not.toHaveBeenCalled();
        expect(setFileBrowserViewMock).not.toHaveBeenCalled();
        expect(activateTerminalMock).not.toHaveBeenCalled();
        expect(addPanelMock).not.toHaveBeenCalled();
      }
    );

    it.each(["", "."])("rejects a traversal reveal under the base root %j", async (rootPath) => {
      seedWorktree("wt-1");
      panelsMock.byId = [
        browserPanel("fb-existing", { worktreeId: "wt-1", browserRootPath: "docs" }),
      ];

      await expect(run({ rootPath, revealPath: "../outside.txt" })).rejects.toThrow(
        /outside the root/
      );
      expect(setFileBrowserViewMock).not.toHaveBeenCalled();
    });

    it("accepts a relative root with no worktree, against the workspace folder", async () => {
      await getAction().run({ rootPath: "content" }, {
        projectPath: "/repo",
        projectName: "repo",
      } as ActionContext);
      const options = addPanelOptions();
      expect(options).toMatchObject({ browserRootPath: "content" });
      expect(options).not.toHaveProperty("worktreeId");
    });

    it("advertises the field on the schema", () => {
      expect(getAction().argsSchema!.parse({ rootPath: "content" })).toEqual({
        rootPath: "content",
      });
    });
  });
});
