import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  resetStoreAccessorsForTesting,
  setLaunchRedirectAccessor,
  setWorktreeIdSetAccessor,
} from "@/store/storeAccessors";
import {
  registerPanelKind,
  unregisterPanelKind,
  panelKindIsDockable,
  getPanelKindIds,
  getPanelKindConfig,
  type PanelKindConfig,
} from "@shared/config/panelKindRegistry";

const addPanelMock = vi.fn();
const runRecipeWithResultsMock = vi.fn();
const getRecipeByIdMock = vi.fn();
const recordActionMruMock = vi.fn();
const actionDispatchMock = vi.fn();
const notifySpawnFailuresMock = vi.fn();
const notifyMock = vi.fn();
const logErrorMock = vi.fn();

// The real `@/registry` eagerly pulls in TerminalPane and the whole panel
// component tree. Re-derive the spawnable list straight from the (pure) shared
// config instead, so the partition assertions below still run against real
// registry data without that import cost.
vi.mock("@/registry", () => ({
  // Terminal is deliberately included even though the real selector filters it
  // out (showInPalette:false), so the dedup below is actually exercised — with
  // the real predicate the model could never see a second Terminal and the
  // dedup assertion would pass even if the production guard were deleted.
  getSpawnablePanelKinds: (): PanelKindConfig[] =>
    getPanelKindIds()
      .filter((id) => id !== "agent")
      .map((id) => getPanelKindConfig(id))
      .filter(
        (c): c is PanelKindConfig =>
          c !== undefined && (c.id === "terminal" || c.showInPalette !== false)
      ),
  subscribeToPanelKindDefinitions: () => () => {},
  getPanelKindDefinitionsSnapshot: () => 0,
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: {
    getState: () => ({ addPanel: addPanelMock, panelsById: { "panel-1": { location: "grid" } } }),
  },
}));

vi.mock("@/lib/notify", () => ({
  notify: (...args: unknown[]) => notifyMock(...args),
}));

vi.mock("@/store/recipeStore", () => ({
  useRecipeStore: {
    getState: () => ({
      runRecipeWithResults: runRecipeWithResultsMock,
      getRecipeById: getRecipeByIdMock,
    }),
  },
}));

vi.mock("@/store/actionMruStore", () => ({
  useActionMruStore: { getState: () => ({ recordActionMru: recordActionMruMock }) },
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: (...args: unknown[]) => actionDispatchMock(...args) },
}));

vi.mock("@/utils/recipeNotify", () => ({
  notifyRecipeSpawnFailures: (...args: unknown[]) => notifySpawnFailuresMock(...args),
}));

vi.mock("@/utils/logger", () => ({
  logError: (...args: unknown[]) => logErrorMock(...args),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
}));

import {
  buildDockLaunchModel,
  activateDockLaunchCue,
  activateDockLaunchItem,
  DOCK_LAUNCH_CUE_LABELS,
  buildPresetChoices,
  buildPresetRows,
  getDockLaunchRowItem,
  insertExpandedPresetRows,
  rowHasPresets,
  spliceRecentRows,
  buildRecentBrowseRows,
  RECENCY_BAND_CAP,
  MORE_ROW_KEY,
  type DockLaunchAgent,
  type DockLaunchItem,
  type DockLaunchPanelItem,
  type DockLaunchRow,
} from "../dockLaunchItems";
import type { TerminalRecipe } from "@shared/types";
import {
  cancelRecipeRunConfirmations,
  resolveRecipeRunConfirmation,
  useRecipeRunConfirmStore,
} from "@/store/recipeRunConfirmStore";
import { recipeApprovalDigest } from "@/utils/recipeApprovalDigest";
import { TOOLBAR_CUSTOMIZE_LABEL } from "../toolbarMenuStrings";
import { PANEL_LIMIT_ERROR_SUFFIX } from "@/services/actions/definitions/panelLimitError";
import { createWorktreeStore, setCurrentViewStore } from "@/store/createWorktreeStore";

const AGENTS: DockLaunchAgent[] = [
  { id: "claude", name: "Claude", availability: "ready" },
  { id: "gemini", name: "Gemini", availability: "blocked" },
];

/** Two agents that can both actually launch, for the Pinned/Other split. */
const LAUNCHABLE_AGENTS: DockLaunchAgent[] = [
  { id: "claude", name: "Claude", availability: "ready" },
  { id: "codex", name: "Codex", availability: "ready" },
];

function recipe(over: Partial<TerminalRecipe> & { id: string; name: string }): TerminalRecipe {
  return { terminals: [], createdAt: 0, ...over } as TerminalRecipe;
}

function build(over: Partial<Parameters<typeof buildDockLaunchModel>[0]> = {}) {
  return buildDockLaunchModel({
    agents: AGENTS,
    activeWorktreeId: null,
    recipes: [],
    mruEntries: [],
    surface: "dock",
    ...over,
  });
}

const PANEL_LIMIT_MESSAGE = `Can't open another panel: ${PANEL_LIMIT_ERROR_SUFFIX}`;

const PLUGIN_DOCKABLE = "test-plugin-dockable";
const PLUGIN_GRID_ONLY = "test-plugin-grid-only";
const PLUGIN_HIDDEN = "test-plugin-hidden";
const PLUGIN_PROJECT_LOCAL = "project:proj-1/test-plugin/local";

beforeEach(() => {
  addPanelMock.mockReset().mockResolvedValue("panel-1");
  runRecipeWithResultsMock.mockReset().mockResolvedValue({ spawned: [], failed: [] });
  getRecipeByIdMock.mockReset();
  cancelRecipeRunConfirmations();
  recordActionMruMock.mockReset();
  actionDispatchMock.mockReset().mockResolvedValue({ ok: true, result: null });
  notifySpawnFailuresMock.mockReset();
  notifyMock.mockReset();
  logErrorMock.mockReset();
});

afterEach(() => {
  for (const id of [PLUGIN_DOCKABLE, PLUGIN_GRID_ONLY, PLUGIN_HIDDEN, PLUGIN_PROJECT_LOCAL]) {
    unregisterPanelKind(id);
  }
});

function registerPluginKind(id: string, over: Partial<PanelKindConfig> = {}) {
  registerPanelKind({
    id,
    name: id,
    iconId: "package",
    color: "#fff",
    hasPty: false,
    canRestart: false,
    canConvert: false,
    extensionId: "test-plugin",
    ...over,
  });
}

describe("buildDockLaunchModel — panel offering", () => {
  it("labels every panel with the location addPanel will actually use", () => {
    // The whole point of the two sections: a heading may never contradict
    // `normalizeDockLocation`, which redirects a non-dockable kind to the grid.
    const model = build();
    for (const item of [...model.dockPanels, ...model.gridPanels]) {
      expect(item.location).toBe(panelKindIsDockable(item.kindId) ? "dock" : "grid");
    }
  });

  it("offers the spawnable set rather than filtering it by dockability", () => {
    const model = build();
    const offered = [...model.dockPanels, ...model.gridPanels].map((p) => p.kindId);
    // Non-dockable kinds are present — previously they were dropped entirely.
    expect(offered).toEqual(expect.arrayContaining(["review", "file-browser", "dev-preview"]));
    // ...and the non-dockable one landed in the grid group, not the dock group.
    expect(model.dockPanels.map((p) => p.kindId)).not.toContain("review");
    expect(model.gridPanels.map((p) => p.kindId)).toContain("review");
  });

  it("always offers Terminal even though it opts out of the palette", () => {
    // `terminal` sets showInPalette:false (it has dedicated spawn actions), so
    // the spawnable selector excludes it and the launcher adds it back.
    expect(getPanelKindConfig("terminal")?.showInPalette).toBe(false);
    expect(build().dockPanels.map((p) => p.kindId)).toContain("terminal");
  });

  it("excludes kinds that need a target (showInPalette false), e.g. diff", () => {
    const model = build();
    const offered = [...model.dockPanels, ...model.gridPanels].map((p) => p.kindId);
    expect(offered).not.toContain("diff");
    expect(offered).not.toContain("agent");
  });

  it("lists a plugin kind in the section matching its own dockability", () => {
    registerPluginKind(PLUGIN_DOCKABLE);
    registerPluginKind(PLUGIN_GRID_ONLY, { dockable: false });
    const model = build();

    expect(model.dockPanels.map((p) => p.kindId)).toContain(PLUGIN_DOCKABLE);
    expect(model.gridPanels.map((p) => p.kindId)).toContain(PLUGIN_GRID_ONLY);
  });

  it("carries each kind's origin tier onto its row", () => {
    // The whole gap this closes: the registry knows all three tiers and the row
    // model used to flatten them into one.
    registerPluginKind(PLUGIN_DOCKABLE);
    registerPluginKind(PLUGIN_PROJECT_LOCAL, { projectId: "proj-1", dockable: false });
    const model = build();
    const byKind = new Map(
      [...model.dockPanels, ...model.gridPanels].map((p) => [p.kindId, p.origin])
    );

    expect(byKind.get("file")).toBe("builtin");
    expect(byKind.get(PLUGIN_DOCKABLE)).toBe("plugin");
    expect(byKind.get(PLUGIN_PROJECT_LOCAL)).toBe("project-plugin");
  });

  it("keeps origin on the rows search actually ranks", () => {
    // browseRows and searchItems are built separately; a marker present in one
    // and missing in the other is the drift this asserts against.
    registerPluginKind(PLUGIN_PROJECT_LOCAL, { projectId: "proj-1", dockable: false });
    const model = build();

    const searched = model.searchItems.find(
      (item) => item.category === "panel" && item.kindId === PLUGIN_PROJECT_LOCAL
    );
    expect(searched).toBeDefined();
    expect(searched).toMatchObject({ origin: "project-plugin" });

    const browsed = model.browseRows.find(
      (row) =>
        row.kind === "item" &&
        row.item.category === "panel" &&
        row.item.kindId === PLUGIN_PROJECT_LOCAL
    );
    expect(browsed).toBeDefined();
  });

  it("honours a plugin kind's showInPalette opt-out", () => {
    registerPluginKind(PLUGIN_HIDDEN, { showInPalette: false });
    const model = build();
    const offered = [...model.dockPanels, ...model.gridPanels].map((p) => p.kindId);
    expect(offered).not.toContain(PLUGIN_HIDDEN);
  });

  it("does not duplicate Terminal when the spawnable list also yields it", () => {
    const model = build();
    const terminalEntries = [...model.dockPanels, ...model.gridPanels].filter(
      (p) => p.kindId === "terminal"
    );
    expect(terminalEntries).toHaveLength(1);
  });

  it("claims no dock destination on a grid surface, even for dockable kinds", () => {
    // The grid context menu's launch callback dispatches location:"grid" for
    // every kind, so offering Terminal/Browser under a dock heading there would
    // misstate the destination exactly the way #11054 did.
    const model = build({ surface: "grid" });

    expect(model.dockPanels).toHaveLength(0);
    const offered = model.gridPanels.map((p) => p.kindId);
    expect(offered).toEqual(expect.arrayContaining(["terminal", "browser", "file"]));
    for (const item of model.gridPanels) {
      expect(item.location).toBe("grid");
    }
  });

  it("offers a project-scoped plugin kind under the dock on either surface (#13778)", () => {
    // `launchPanelKind` always puts one in the dock, so the grid heading would lie.
    registerPluginKind(PLUGIN_DOCKABLE, { scope: "project" });

    for (const surface of ["grid", "dock"] as const) {
      const model = build({ surface });
      expect(model.dockPanels.map((p) => p.kindId)).toContain(PLUGIN_DOCKABLE);
      expect(model.gridPanels.map((p) => p.kindId)).not.toContain(PLUGIN_DOCKABLE);
    }
  });

  it("keeps the dock destination for dockable kinds on a dock surface", () => {
    const dock = build({ surface: "dock" });
    // Same kinds, opposite surface — proves the split is surface-driven and not
    // an artifact of the registry alone.
    expect(dock.dockPanels.map((p) => p.kindId)).toEqual(
      expect.arrayContaining(["terminal", "browser", "file"])
    );
  });
});

describe("buildDockLaunchModel — search set", () => {
  it("covers all three categories in one list", () => {
    const model = build({ recipes: [recipe({ id: "r1", name: "Deploy" })] });
    const categories = new Set(model.searchItems.map((i) => i.category));
    expect(categories).toEqual(new Set(["agent", "panel", "recipe"]));
  });

  it("keeps keys unique so an agent and a panel sharing an id cannot collide", () => {
    registerPluginKind("claude");
    const model = build();
    const keys = model.searchItems.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    unregisterPanelKind("claude");
  });

  it("does not repeat a recency-band agent in the search set", () => {
    const model = build({
      mruEntries: [{ id: "agent.claude", lastAccessedAt: 5000 }],
    });
    expect(model.recentAgents.map((a) => a.id)).toEqual(["claude"]);
    expect(model.searchItems.filter((i) => i.key === "agent:claude")).toHaveLength(1);
  });

  it("makes a panel findable by its destination", () => {
    const model = build();
    const review = model.searchItems.find(
      (i): i is DockLaunchPanelItem => i.category === "panel" && i.kindId === "review"
    );
    expect(review?.searchAliases).toContain("grid");
  });
});

describe("buildDockLaunchModel — bands and recipes", () => {
  it("caps the recency band and drops never-launched and unknown entries", () => {
    // Sized from the exported cap so raising it doesn't need the same edit here.
    const overCap = RECENCY_BAND_CAP + 1;
    const many: DockLaunchAgent[] = Array.from({ length: overCap }, (_, i) => ({
      id: `a${i}`,
      name: `Agent ${i}`,
      // Recency is drawn from launchable agents only — an agent that needs
      // setup has no business in a quick-reach band.
      availability: "ready",
    }));
    const model = build({
      agents: many,
      mruEntries: [
        // Interleaved noise that must all be dropped: an unknown agent, a
        // non-agent key, and a never-launched cold-start seed.
        { id: "agent.ghost", lastAccessedAt: 5 },
        { id: "recipe.thing", lastAccessedAt: 9 },
        { id: "agent.a0", lastAccessedAt: 0 },
        ...many.map((a, i) => ({ id: `agent.${a.id}`, lastAccessedAt: overCap - i })),
      ],
    });

    expect(model.recentAgents).toHaveLength(RECENCY_BAND_CAP);
    expect(model.recentAgents.map((a) => a.id)).toEqual(
      many.slice(0, RECENCY_BAND_CAP).map((a) => a.id)
    );
  });

  it("scopes recipes to the active worktree, keeping unscoped ones", () => {
    const model = build({
      activeWorktreeId: "wt-1",
      recipes: [
        recipe({ id: "g", name: "Global" }),
        recipe({ id: "mine", name: "Mine", worktreeId: "wt-1" }),
        recipe({ id: "theirs", name: "Theirs", worktreeId: "wt-2" }),
      ],
    });
    expect(model.recipes.map((r) => r.name)).toEqual(["Global", "Mine"]);
  });

  it("keeps a shadowed recipe listed and marked", () => {
    const model = build({
      recipes: [recipe({ id: "s", name: "Work", projectId: "p", shadowedBy: "Work" })],
    });
    expect(model.recipes[0]?.isShadowed).toBe(true);
  });
});

describe("buildDockLaunchModel — browse rows", () => {
  const mru = [{ id: "agent.claude", score: 1, lastAccessedAt: 1000 }];

  it("orders rows exactly as the launcher renders its bands", () => {
    const model = build({
      mruEntries: mru,
      agents: [...LAUNCHABLE_AGENTS, { id: "gemini", name: "Gemini", availability: "blocked" }],
      recipes: [recipe({ id: "r-1", name: "Deploy" })],
    });

    // The launcher navigates this array with a single selectedIndex, so a band
    // ordering that drifts from the render order would move the highlight to a
    // row the user isn't looking at.
    const bands: string[] = [];
    for (const row of model.browseRows) {
      if (bands[bands.length - 1] !== row.band) bands.push(row.band);
    }
    // Every agent band comes first: the launcher lays them out as one column
    // beside the panels and recipes, and ArrowDown reads down that column
    // before crossing to the next one.
    expect(bands).toEqual([
      "recent",
      "agents",
      "needs-setup",
      "dock-panels",
      "grid-panels",
      "recipes",
      "actions",
    ]);
  });

  it("lists a recently launched agent once, at the head of the agents", () => {
    const model = build({ mruEntries: mru });

    const claudeRows = model.browseRows.filter(
      (row) => getDockLaunchRowItem(row)?.key === "agent:claude"
    );
    expect(claudeRows).toHaveLength(1);
    expect(claudeRows[0]!.band).toBe("recent");
    expect(model.browseRows[0]).toBe(claudeRows[0]);
  });

  it("moves recent agents into More with the rest of the agents when the project demotes them", () => {
    const model = build({
      mruEntries: mru,
      arrangement: {
        projectId: "p",
        demoted: { agents: true, panels: false },
        groupOrder: [],
        featuredEntry: null,
      },
    });
    expect(model.browseRows.some((row) => row.band === "recent" || row.band === "agents")).toBe(
      false
    );
    expect(model.moreRows[0]!.band).toBe("recent");
    expect(model.browseRows.find((row) => row.rowKey === MORE_ROW_KEY)).toMatchObject({
      contents: "Agents",
    });
    // Demoted, never removed: search still has every agent.
    expect(model.searchItems.filter((item) => item.category === "agent")).toHaveLength(
      AGENTS.length
    );
  });

  it("splices recent rows back at the head of the agents, wherever the agents sit", () => {
    const stable = build({ recipes: [recipe({ id: "r-1", name: "Deploy" })] });
    const agentItems = stable.searchItems.filter(
      (item): item is Extract<DockLaunchItem, { category: "agent" }> => item.category === "agent"
    );
    const recentRows = buildRecentBrowseRows(agentItems, ["claude"]);
    const moved = [
      ...stable.browseRows.filter((row) => row.band === "recipes"),
      ...stable.browseRows.filter((row) => row.band !== "recipes"),
    ];
    const spliced = spliceRecentRows(moved, recentRows);
    const firstAgent = spliced.findIndex((row) => row.band === "recent");
    expect(spliced[firstAgent - 1]!.band).toBe("recipes");
    expect(spliced.filter((row) => getDockLaunchRowItem(row)?.key === "agent:claude")).toHaveLength(
      1
    );
    const noAgents = stable.browseRows.filter((row) => row.band === "recipes");
    expect(spliceRecentRows(noAgents, recentRows)).toEqual(noAgents);
  });

  it("gives every row a unique key so selection can never light two at once", () => {
    const model = build({
      mruEntries: mru,
      pinnedCount: 1,
      recipes: [recipe({ id: "r-1", name: "Deploy" })],
    });

    const keys = model.browseRows.map((row) => row.rowKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps pinned and unpinned agents in one band, in the host's pinned-first order", () => {
    const model = build({ agents: LAUNCHABLE_AGENTS, pinnedCount: 1 });
    const agentRows = model.browseRows.filter(
      (row) => getDockLaunchRowItem(row)?.category === "agent"
    );

    expect(new Set(agentRows.map((row) => row.band))).toEqual(new Set(["agents"]));
    expect(agentRows.map((row) => getDockLaunchRowItem(row)?.name)).toEqual(
      LAUNCHABLE_AGENTS.map((agent) => agent.name)
    );
  });

  it("bands panels by destination even when every panel shares one", () => {
    // The generic "Launch panel" band used to be the single-destination
    // fallback, which left every row to say where it lands — six rows ending in
    // the word "Grid" under a heading that could have said it once. The heading
    // is now always the one that names the destination, so no row has to.
    const gridOnly = build({ surface: "grid" });
    const bandsOf = (model: ReturnType<typeof build>) => [
      ...new Set(
        model.browseRows
          .filter((row) => getDockLaunchRowItem(row)?.category === "panel")
          .map((row) => row.band)
      ),
    ];

    expect(bandsOf(gridOnly)).toEqual(["grid-panels"]);
    // And the split case is unchanged: two destinations, two bands.
    expect(bandsOf(build({ surface: "dock" }))).toEqual(["dock-panels", "grid-panels"]);
  });

  it("carries the create-recipe cue as an item-less row when there are none", () => {
    const createRecipeRows = (model: ReturnType<typeof build>) =>
      model.browseRows.filter((row) => row.kind === "cue" && row.cue === "create-recipe");

    const withNone = build();
    expect(createRecipeRows(withNone)).toHaveLength(1);
    expect(createRecipeRows(withNone)[0]!.band).toBe("recipes");

    // With recipes present the cue is gone, so it can't be navigated to.
    const withSome = build({ recipes: [recipe({ id: "r-1", name: "Deploy" })] });
    expect(createRecipeRows(withSome)).toEqual([]);
  });

  it("footers the More band with Manage agents and then Customize toolbar", () => {
    const actionRows = (model: ReturnType<typeof build>) =>
      model.browseRows.filter((row) => row.band === "actions");
    const cuesOf = (model: ReturnType<typeof build>) =>
      actionRows(model).map((row) => (row.kind === "cue" ? row.cue : row.kind));
    const FOOTER = ["manage-agents", "customize-toolbar"];

    // Order is the assertion — Manage agents has held this footer alone, and
    // moving it would relocate a row out from under the cursor.
    expect(cuesOf(build())).toEqual(FOOTER);
    expect(new Set(actionRows(build()).map((row) => row.rowKey)).size).toBe(2);

    // Unconditional, unlike the recipe and setup cues, which the inventory
    // withdraws once it can offer the real thing. Both of these rows reach
    // global settings pages, so nothing about what a project holds may hide
    // the route to them — asserted against the shapes that DO move the other
    // cues, since a gate copied from one of them would pass the default build.
    expect(cuesOf(build({ recipes: [recipe({ id: "r-1", name: "Deploy" })] }))).toEqual(FOOTER);
    expect(cuesOf(build({ agents: [], agentInventoryState: "loading" }))).toEqual(FOOTER);
    expect(cuesOf(build({ agentInventoryState: "fallback" }))).toEqual(FOOTER);
  });

  it("labels the toolbar cue with the plugin tray's own wording", () => {
    // The issue asks for one string, not a second that agrees today: the launcher
    // and the tray point at the same settings page, so a copy edit to either has
    // to move both.
    expect(DOCK_LAUNCH_CUE_LABELS["customize-toolbar"]).toBe(TOOLBAR_CUSTOMIZE_LABEL);
  });
});

describe("activateDockLaunchCue", () => {
  const dispatchEventMock = vi.fn();

  beforeEach(() => {
    dispatchEventMock.mockReset();
    // This suite runs in the node environment, where the setup cue's reach for
    // `window` throws. Stubbed rather than skipped: a dropped `return` in the
    // case above it lands here, and an exception is not a reading of that.
    vi.stubGlobal("window", { dispatchEvent: dispatchEventMock });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives every cue exactly one effect, on exactly one channel", () => {
    const effectsOf = (cue: Parameters<typeof activateDockLaunchCue>[0]) => {
      actionDispatchMock.mockClear();
      dispatchEventMock.mockClear();
      activateDockLaunchCue(cue, "wt-1", "menu");
      return {
        dispatched: [...actionDispatchMock.mock.calls],
        events: dispatchEventMock.mock.calls.map(([event]) => (event as Event).type),
      };
    };

    // Exact call lists, both channels, all four cues. Routing is a switch now,
    // and a dropped `return` runs the next case's effect on top of this one —
    // which a matcher that only asks whether the expected call happened reads
    // as a pass.
    expect(effectsOf("create-recipe")).toEqual({
      dispatched: [["recipe.editor.open", { worktreeId: "wt-1" }, { source: "menu" }]],
      events: [],
    });
    // A folder without git has no worktree: a project draft, not a null id the
    // action's optional-string argument would refuse (#16906).
    actionDispatchMock.mockClear();
    dispatchEventMock.mockClear();
    activateDockLaunchCue("create-recipe", null, "menu");
    expect(actionDispatchMock.mock.calls).toEqual([["recipe.editor.open", {}, { source: "menu" }]]);
    expect(dispatchEventMock).not.toHaveBeenCalled();
    expect(effectsOf("setup-agents")).toEqual({
      dispatched: [],
      events: ["daintree:open-agent-setup-wizard"],
    });
    // The two settings cues are one edit apart from being swapped, and either
    // swap is silent: this used to route on two `if`s and then dispatch `agents`
    // unconditionally.
    expect(effectsOf("manage-agents")).toEqual({
      dispatched: [["app.settings.openTab", { tab: "agents" }, { source: "menu" }]],
      events: [],
    });
    expect(effectsOf("customize-toolbar")).toEqual({
      dispatched: [["app.settings.openTab", { tab: "toolbar" }, { source: "menu" }]],
      events: [],
    });
  });
});

describe("buildDockLaunchModel — agent bands", () => {
  it("keeps a launchable agent out of the setup bands and vice versa", () => {
    const model = build();
    const bandOf = (id: string) =>
      model.browseRows.find((row) => getDockLaunchRowItem(row)?.key === `agent:${id}`)?.band;

    // `gemini` is blocked in the fixture, so it must not be offered as a launch.
    expect(bandOf("claude")).toBe("agents");
    expect(bandOf("gemini")).toBe("needs-setup");
  });

  it("offers every agent for setup and adds the wizard cue in fallback mode", () => {
    const model = build({ agentInventoryState: "fallback" });
    const bands = model.browseRows.filter((row) => getDockLaunchRowItem(row)?.category === "agent");

    expect(new Set(bands.map((row) => row.band))).toEqual(new Set(["available-agents"]));
    expect(model.browseRows.some((row) => row.kind === "cue" && row.cue === "setup-agents")).toBe(
      true
    );
  });

  it("omits the setup wizard cue when agents are actually installed", () => {
    const model = build();
    expect(model.browseRows.some((row) => row.kind === "cue" && row.cue === "setup-agents")).toBe(
      false
    );
  });

  it("counts the Pinned split against launchable agents, not the setup rows", () => {
    // With one pinned and only one launchable agent, splitting would leave
    // "Other" empty — the group must collapse instead of rendering a bare label.
    const model = build({ pinnedCount: 1 });
    const agentBands = model.browseRows
      .filter(
        (row) => getDockLaunchRowItem(row)?.category === "agent" && row.band !== "needs-setup"
      )
      .map((row) => row.band);
    expect(agentBands).toEqual(["agents"]);
  });

  it("drops a recently-launched agent from the recency band once it stops being launchable", () => {
    const model = build({
      agents: [{ id: "gemini", name: "Gemini", availability: "blocked" }],
      mruEntries: [{ id: "agent.gemini", lastAccessedAt: 10 }],
    });
    expect(model.recentAgents).toEqual([]);
    expect(model.browseRows.some((row) => row.band === "recent")).toBe(false);
  });
});

describe("buildDockLaunchModel — a project hiding the dev preview (#14069)", () => {
  const hidden = new Set(["dev-preview"]);

  it("leaves it out of the rows and the context menus", () => {
    const model = build({ hiddenPanelKinds: hidden });
    const offered = [...model.dockPanels, ...model.gridPanels].map((p) => p.kindId);
    expect(offered).not.toContain("dev-preview");
    expect(offered).toContain("browser");
    const rowKeys = [...model.browseRows, ...model.moreRows].map(
      (row) => getDockLaunchRowItem(row)?.key
    );
    expect(rowKeys).not.toContain("panel:dev-preview");
    expect(rowKeys).toContain("panel:browser");
  });

  it("keeps it in search, so it is never more than a typed word away", () => {
    const model = build({ hiddenPanelKinds: hidden });
    expect(model.searchItems.map((item) => item.key)).toContain("panel:dev-preview");
  });

  it("changes nothing while no kind is hidden", () => {
    const keys = (model: ReturnType<typeof build>) =>
      [...model.dockPanels, ...model.gridPanels].map((p) => p.kindId);
    expect(keys(build({ hiddenPanelKinds: new Set() }))).toEqual(keys(build()));
  });
});

describe("buildDockLaunchModel — panel preconditions", () => {
  it("marks the workspace- and project-gated panels with a reason", () => {
    const model = build({ hasWorkspace: false, hasProject: false });
    const byKind = new Map(
      [...model.dockPanels, ...model.gridPanels].map((item) => [item.kindId, item])
    );
    expect(byKind.get("file-browser")?.disabled?.reason).toBe("Needs a workspace");
    expect(byKind.get("dev-preview")?.disabled?.reason).toBe("Needs a project");
  });

  it("leaves both rows enabled when the host doesn't state its preconditions", () => {
    // The dock's context menu supplies neither, and must keep offering both —
    // "not supplied" must never collapse into "false".
    const model = build();
    const gated = [...model.dockPanels, ...model.gridPanels].filter((item) => item.disabled);
    expect(gated).toEqual([]);
  });

  it("keeps a disabled panel in the row list so its pin stays reachable", () => {
    const model = build({ hasWorkspace: false });
    const row = model.browseRows.find((r) => getDockLaunchRowItem(r)?.key === "panel:file-browser");
    expect(row).toBeDefined();
  });
});

describe("preset rows", () => {
  const presets = [
    { id: "ccr-fast", name: "CCR: Fast" },
    { id: "team", name: "Team" },
    { id: "mine", name: "Mine" },
  ];

  it("puts Default first and orders the named groups CCR, project, custom", () => {
    const choices = buildPresetChoices(presets, new Set(["team"]), undefined);
    expect(choices.map((c) => c.presetId)).toEqual([null, "ccr-fast", "team", "mine"]);
    expect(choices.map((c) => c.group)).toEqual(["default", "ccr", "project", "custom"]);
  });

  it("lets project membership win over the ccr- prefix", () => {
    const choices = buildPresetChoices(
      [{ id: "ccr-shared", name: "CCR: Shared" }],
      new Set(["ccr-shared"]),
      undefined
    );
    expect(choices.find((c) => c.presetId === "ccr-shared")?.group).toBe("project");
  });

  it("selects Default exactly when no named preset is saved", () => {
    expect(buildPresetChoices(presets, new Set(), undefined)[0]!.isSelected).toBe(true);
    const withSaved = buildPresetChoices(presets, new Set(), "mine");
    expect(withSaved[0]!.isSelected).toBe(false);
    expect(withSaved.find((c) => c.presetId === "mine")?.isSelected).toBe(true);
  });

  it("strips the redundant CCR prefix only from CCR-group labels", () => {
    const choices = buildPresetChoices(
      [
        { id: "ccr-fast", name: "CCR: Fast" },
        { id: "ccr-team", name: "CCR: Team" },
      ],
      new Set(["ccr-team"]),
      undefined
    );
    expect(choices.find((c) => c.presetId === "ccr-fast")?.label).toBe("Fast");
    // Project-group: the heading no longer says CCR, so the name stays whole.
    expect(choices.find((c) => c.presetId === "ccr-team")?.label).toBe("CCR: Team");
  });

  it("credits a plugin's presets by name, even as the only group (#18545)", () => {
    const extra = { id: "extra", name: "Extra" };
    const shipped = { presets: [presets[1]!, extra], label: "From Acme", pluginName: "Acme" };
    const labels = (choices: ReturnType<typeof buildPresetChoices>) => {
      const agent: DockLaunchAgent = {
        id: "claude",
        name: "Claude",
        availability: "ready",
        presetChoices: choices,
      };
      return insertExpandedPresetRows(
        build({ agents: [agent] }).browseRows,
        "agent:claude"
      ).flatMap((row) => (row.kind === "preset" ? [row.groupLabel] : []));
    };
    const all = buildPresetChoices(presets, new Set(), undefined, shipped);
    expect(all.map((c) => c.group)).toEqual(["default", "ccr", "shipped", "custom"]);
    expect(labels(all)).toEqual([undefined, "CCR routes", "From Acme", "Custom"]);
    expect(labels(buildPresetChoices([presets[1]!, extra], new Set(), undefined, shipped))).toEqual(
      [undefined, "From Acme", undefined]
    );
    // A lone group of the person's own still goes without a heading.
    expect(labels(buildPresetChoices([presets[2]!], new Set(), undefined))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("keys preset rows to the parent ROW they expand from", () => {
    const agent: DockLaunchAgent = {
      id: "claude",
      name: "Claude",
      availability: "ready",
      presetChoices: buildPresetChoices(presets, new Set(), undefined),
    };
    const model = build({
      agents: [agent],
      mruEntries: [{ id: "agent.claude", lastAccessedAt: 5 }],
    });
    const claudeRows = model.browseRows.filter(
      (row) => getDockLaunchRowItem(row)?.key === "agent:claude"
    );
    expect(claudeRows).toHaveLength(1);

    const expanded = insertExpandedPresetRows(model.browseRows, claudeRows[0]!.rowKey);
    const presetRows = expanded.filter((row) => row.kind === "preset");
    expect(presetRows).toHaveLength(4);
    // Every preset row points at the copy that was expanded, not the other one.
    for (const row of presetRows) {
      expect(row.kind === "preset" && row.parentRowKey).toBe(claudeRows[0]!.rowKey);
    }
    expect(new Set(expanded.map((row) => row.rowKey)).size).toBe(expanded.length);
  });

  it("keeps the synthetic Default distinct from a preset whose id is literally 'default'", () => {
    // Mistral ships exactly such a preset. One shared key spelling would make
    // two rows collide — they highlight together and `aria-activedescendant`
    // resolves to whichever rendered last.
    const agent: DockLaunchAgent = {
      id: "mistral",
      name: "Mistral",
      availability: "ready",
      presetChoices: buildPresetChoices([{ id: "default", name: "Default" }], new Set(), undefined),
    };
    const model = build({ agents: [agent] });
    const expanded = insertExpandedPresetRows(model.browseRows, "agent:mistral");
    const presetKeys = expanded.filter((row) => row.kind === "preset").map((row) => row.rowKey);

    expect(presetKeys).toHaveLength(2);
    expect(new Set(presetKeys).size).toBe(2);
  });

  it("splices the preset rows immediately after their parent", () => {
    const agent: DockLaunchAgent = {
      id: "claude",
      name: "Claude",
      availability: "ready",
      presetChoices: buildPresetChoices(presets, new Set(), undefined),
    };
    const model = build({ agents: [agent] });
    const parentKey = "agent:claude";
    const expanded = insertExpandedPresetRows(model.browseRows, parentKey);
    const parentIndex = expanded.findIndex((row) => row.rowKey === parentKey);
    expect(expanded.slice(parentIndex + 1, parentIndex + 5).every((r) => r.kind === "preset")).toBe(
      true
    );
  });

  it("leaves the list untouched for a row that has no presets", () => {
    const model = build();
    expect(insertExpandedPresetRows(model.browseRows, "agent:claude")).toEqual(model.browseRows);
    expect(insertExpandedPresetRows(model.browseRows, null)).toEqual(model.browseRows);
  });

  it("never expands an agent that can't be launched", () => {
    const blocked: DockLaunchRow = {
      kind: "item",
      rowKey: "agent:gemini",
      band: "needs-setup",
      item: {
        category: "agent",
        key: "agent:gemini",
        name: "Gemini",
        agentBand: "needs-setup",
        agent: {
          id: "gemini",
          name: "Gemini",
          availability: "blocked",
          presetChoices: buildPresetChoices(presets, new Set(), undefined),
        },
      },
    };
    expect(rowHasPresets(blocked)).toBe(false);
    // The rows themselves still build — only the keyboard affordance is gated.
    expect(buildPresetRows(blocked)).toHaveLength(4);
  });

  it("keeps presets out of the search set so one can never rank without its agent", () => {
    const agent: DockLaunchAgent = {
      id: "claude",
      name: "Claude",
      availability: "ready",
      presetChoices: buildPresetChoices(presets, new Set(), undefined),
    };
    const model = build({ agents: [agent] });
    expect(model.searchItems.filter((item) => item.category === "agent")).toHaveLength(1);
    // ...but the preset names are reachable through the parent's aliases.
    const claude = model.searchItems.find((item) => item.key === "agent:claude");
    expect(claude?.searchAliases).toEqual(expect.arrayContaining(["Fast", "Team", "Mine"]));
  });
});

describe("activateDockLaunchItem", () => {
  const ctx = {
    cwd: "/repo",
    activeWorktreeId: "wt-1",
    recipeContext: undefined,
    onLaunchAgent: vi.fn(),
    source: "menu" as const,
  };

  beforeEach(() => ctx.onLaunchAgent.mockReset());

  function panelItem(kindId: string): DockLaunchPanelItem {
    const model = build();
    const found = [...model.dockPanels, ...model.gridPanels].find((p) => p.kindId === kindId);
    if (!found) throw new Error(`no panel item for ${kindId}`);
    return found;
  }

  it("activates a panel kind through its registered launch action, not onLaunchAgent", () => {
    for (const kind of ["terminal", "browser", "dev-preview", "file-browser"]) {
      activateDockLaunchItem(panelItem(kind), ctx);
    }
    // Each kind reaches the action its registry entry names, so the dock can't
    // drift from the toolbar or the palette (#11668).
    expect(actionDispatchMock.mock.calls.map((c) => c[0])).toEqual([
      getPanelKindConfig("terminal")!.launchActionId,
      getPanelKindConfig("browser")!.launchActionId,
      getPanelKindConfig("dev-preview")!.launchActionId,
      getPanelKindConfig("file-browser")!.launchActionId,
    ]);
    expect(ctx.onLaunchAgent).not.toHaveBeenCalled();
    expect(addPanelMock).not.toHaveBeenCalled();
  });

  it("tells the launch action where the menu heading promised the panel would land", () => {
    activateDockLaunchItem(panelItem("browser"), ctx);
    expect(actionDispatchMock).toHaveBeenCalledWith(
      getPanelKindConfig("browser")!.launchActionId,
      expect.objectContaining({
        agentId: "browser",
        location: "dock",
        cwd: "/repo",
        activateDockOnCreate: true,
      }),
      { source: "menu" }
    );
    // The launcher's ambient worktree is not a named target — the action
    // resolves its own, so a ghost selection still lands beside its terminals.
    expect(actionDispatchMock.mock.calls[0]![1]).not.toHaveProperty("worktreeId");
  });

  it("reports a refused launch, since the menu closes on select", async () => {
    actionDispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "No folder to browse" },
    });

    activateDockLaunchItem(panelItem("browser"), ctx);
    await vi.waitFor(() => expect(notifyMock).toHaveBeenCalled());

    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        // `uiFeedback` is passive, so without an explicit high priority this
        // refusal would be an inbox row the closed menu never surfaces.
        priority: "high",
        action: expect.objectContaining({ label: "Retry" }),
      })
    );
  });

  it("names a deleted worktree as the file browser's cause, never offering Retry", async () => {
    // #18436: the generic copy said to select a worktree while one was
    // selected, and its Retry could only repeat the refusal.
    const view = createWorktreeStore();
    view.setState({
      worktrees: new Map([["wt-main", { id: "wt-main", isMainWorktree: true }]]) as never,
      isInitialized: true,
    });
    setCurrentViewStore(view);
    actionDispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "Worktree not found: wt-gone" },
    });

    activateDockLaunchItem(panelItem("file-browser"), ctx);
    await vi.waitFor(() => expect(notifyMock).toHaveBeenCalled());

    const toast = notifyMock.mock.calls[0]![0] as { message: string; action: { label: string } };
    expect(toast.message).toMatch(/deleted/);
    expect(toast.action.label).toBe("Go to main worktree");
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("stays quiet when addPanel already reported a full grid", async () => {
    actionDispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: PANEL_LIMIT_MESSAGE },
    });

    activateDockLaunchItem(panelItem("file-browser"), ctx);
    // Drain past the continuation rather than counting microtasks: the control
    // below proves an ordinary refusal does reach notify through this same
    // flush, so silence here is suppression and not a race.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifyMock).not.toHaveBeenCalled();

    actionDispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "No folder to browse" },
    });
    activateDockLaunchItem(panelItem("file-browser"), ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("creates every other kind via addPanel at its advertised location", () => {
    activateDockLaunchItem(panelItem("review"), ctx);
    expect(ctx.onLaunchAgent).not.toHaveBeenCalled();
    expect(addPanelMock).toHaveBeenCalledWith({
      kind: "review",
      cwd: "/repo",
      worktreeId: "wt-1",
      location: "grid",
      activateDockOnCreate: false,
    });
  });

  it("activates the dock atomically for a dock-landing panel (#6590)", () => {
    activateDockLaunchItem(panelItem("file"), ctx);
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "file", location: "dock", activateDockOnCreate: true })
    );
  });

  it("passes an absent worktree as undefined, not null", () => {
    activateDockLaunchItem(panelItem("review"), { ...ctx, activeWorktreeId: null });
    expect(addPanelMock).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: undefined }));
  });

  it("spawns a plugin kind through addPanel", () => {
    registerPluginKind(PLUGIN_GRID_ONLY, { dockable: false });
    activateDockLaunchItem(panelItem(PLUGIN_GRID_ONLY), ctx);
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: PLUGIN_GRID_ONLY, location: "grid" })
    );
  });

  it("records MRU and launches a launchable agent", () => {
    const item: DockLaunchItem = {
      category: "agent",
      key: "agent:claude",
      name: "Claude",
      agent: AGENTS[0]!,
      agentBand: "launch",
    };
    activateDockLaunchItem(item, ctx);
    expect(recordActionMruMock).toHaveBeenCalledWith("agent.claude");
    expect(ctx.onLaunchAgent).toHaveBeenCalledWith("claude", undefined);
  });

  // The three-way preset sentinel, asserted against the real activation path.
  // `null` (explicit default) and `undefined` (inherit the saved preset) mean
  // different things all the way down to `agent.launch`, and a `!= null` guard
  // anywhere on that path collapses them — relaunching a saved preset when the
  // user asked for plain.
  it.each([
    ["explicit default", null],
    ["a named preset", "fast"],
    ["no selection", undefined],
  ])("forwards %s to the launch callback verbatim", (_label, presetId) => {
    const item: DockLaunchItem = {
      category: "agent",
      key: "agent:claude",
      name: "Claude",
      agent: AGENTS[0]!,
      agentBand: "launch",
    };
    activateDockLaunchItem(item, ctx, presetId as string | null | undefined);
    expect(ctx.onLaunchAgent).toHaveBeenCalledWith("claude", presetId);
  });

  it("refuses a panel whose precondition is unmet without dispatching anything", () => {
    const item: DockLaunchPanelItem = {
      ...panelItem("file-browser"),
      disabled: { reason: "Needs a workspace" },
    };
    activateDockLaunchItem(item, ctx);
    expect(addPanelMock).not.toHaveBeenCalled();
    expect(actionDispatchMock).not.toHaveBeenCalled();
    expect(notifyMock).not.toHaveBeenCalled();
  });

  // A non-launchable agent is a launch attempt like any other now: the launcher
  // re-probes and answers with either a session or the recovery gate. Settling
  // it here on a stale reading skipped that gate (#11760). MRU records the
  // attempt — the visible recency band filters to the launch band, so an
  // unavailable agent only surfaces there once it actually resolves.
  it("launches a non-launchable agent and records MRU instead of redirecting", () => {
    const item: DockLaunchItem = {
      category: "agent",
      key: "agent:gemini",
      name: "Gemini",
      agent: AGENTS[1]!,
      agentBand: "needs-setup",
    };
    activateDockLaunchItem(item, ctx);
    expect(ctx.onLaunchAgent).toHaveBeenCalledWith("gemini", undefined);
    expect(recordActionMruMock).toHaveBeenCalledWith("agent.gemini");
    expect(actionDispatchMock).not.toHaveBeenCalled();
  });

  it("forwards an explicit preset for a non-launchable agent so the gate can carry it", () => {
    const item: DockLaunchItem = {
      category: "agent",
      key: "agent:gemini",
      name: "Gemini",
      agent: AGENTS[1]!,
      agentBand: "needs-setup",
    };
    activateDockLaunchItem(item, ctx, "fast");
    expect(ctx.onLaunchAgent).toHaveBeenCalledWith("gemini", "fast");
  });

  it("runs a recipe and surfaces spawn failures", async () => {
    const results = { spawned: [], failed: [{ index: 0, error: "Panel limit reached" }] };
    runRecipeWithResultsMock.mockResolvedValue(results);
    const model = build({ recipes: [recipe({ id: "r1", name: "Deploy" })] });

    activateDockLaunchItem(model.recipes[0]!, ctx);

    expect(runRecipeWithResultsMock).toHaveBeenCalledWith(
      "r1",
      "/repo",
      "wt-1",
      undefined,
      undefined
    );
    await vi.waitFor(() =>
      expect(notifySpawnFailuresMock).toHaveBeenCalledWith(results, {
        recipeName: "Deploy",
        worktreeId: "wt-1",
      })
    );
  });

  describe("a recipe from a deleted worktree's row (#18436)", () => {
    const redirect = vi.fn();

    beforeEach(() => {
      redirect
        .mockReset()
        .mockImplementation((_follow: boolean, id?: string | null) =>
          id === "wt-gone" ? { worktreeId: "wt-main", path: "/repo/main" } : null
        );
      setLaunchRedirectAccessor(redirect);
    });
    afterEach(() => resetStoreAccessorsForTesting());

    const ghostCtx = { ...ctx, activeWorktreeId: "wt-gone" };
    const fixIssue = () =>
      recipe({
        id: "r1",
        name: "Fix issue",
        terminals: [{ type: "claude", env: {}, initialPrompt: "Fix {{issue_number}}" }],
      });

    it("runs in the live worktree without moving anyone itself", async () => {
      runRecipeWithResultsMock.mockResolvedValue({ spawned: [], failed: [] });
      const model = build({ recipes: [recipe({ id: "r1", name: "Deploy" })] });

      activateDockLaunchItem(model.recipes[0]!, ghostCtx);

      expect(runRecipeWithResultsMock).toHaveBeenCalledWith(
        "r1",
        "/repo/main",
        "wt-main",
        undefined,
        undefined
      );
      // The recipe's own focus on its last panel is what takes a person there,
      // so a confirm inside the run that backs out leaves them on the row.
      expect(redirect).not.toHaveBeenCalledWith(true, expect.anything());
    });

    it("still runs in the live worktree when cleanup pruned the row during a confirm", async () => {
      runRecipeWithResultsMock.mockResolvedValue({ spawned: [], failed: [] });
      setWorktreeIdSetAccessor(() => new Set(["wt-main"]));
      const model = build({ recipes: [fixIssue()] });
      activateDockLaunchItem(model.recipes[0]!, ghostCtx);

      redirect.mockReturnValue(null);
      resolveRecipeRunConfirmation(useRecipeRunConfirmStore.getState().current!.requestId, true);

      await vi.waitFor(() => expect(runRecipeWithResultsMock).toHaveBeenCalledTimes(1));
      expect(runRecipeWithResultsMock.mock.calls[0]?.slice(0, 3)).toEqual([
        "r1",
        "/repo/main",
        "wt-main",
      ]);
    });

    it("drops a live target that was deleted during the confirm too", async () => {
      runRecipeWithResultsMock.mockResolvedValue({ spawned: [], failed: [] });
      setWorktreeIdSetAccessor(() => new Set(["wt-other"]));
      const model = build({ recipes: [fixIssue()] });
      activateDockLaunchItem(model.recipes[0]!, ghostCtx);

      redirect.mockReturnValue(null);
      resolveRecipeRunConfirmation(useRecipeRunConfirmStore.getState().current!.requestId, true);

      await vi.waitFor(() => expect(runRecipeWithResultsMock).toHaveBeenCalledTimes(1));
      expect(runRecipeWithResultsMock.mock.calls[0]?.[2]).not.toBe("wt-main");
    });
  });

  it("logs a rejected recipe launch without notifying", async () => {
    runRecipeWithResultsMock.mockRejectedValue(new Error("recipe gone"));
    const model = build({ recipes: [recipe({ id: "r1", name: "Deploy" })] });

    activateDockLaunchItem(model.recipes[0]!, ctx);

    await vi.waitFor(() =>
      expect(logErrorMock).toHaveBeenCalledWith("Recipe launch from dock failed", expect.any(Error))
    );
    expect(notifySpawnFailuresMock).not.toHaveBeenCalled();
  });

  describe("a recipe whose prompts name a variable with no value (#15022)", () => {
    const fixIssue = () =>
      recipe({
        id: "r1",
        name: "Fix issue",
        terminals: [{ type: "claude", env: {}, initialPrompt: "Fix {{issue_number}}" }],
      });

    function pending() {
      return useRecipeRunConfirmStore.getState().current;
    }

    it("launches nothing until the user decides", () => {
      const model = build({ recipes: [fixIssue()] });

      activateDockLaunchItem(model.recipes[0]!, ctx);

      expect(runRecipeWithResultsMock).not.toHaveBeenCalled();
      expect(pending()).toMatchObject({ recipeName: "Fix issue", missing: ["issue_number"] });
    });

    it("runs what the user approved once they choose to run it empty", async () => {
      const model = build({ recipes: [fixIssue()] });
      activateDockLaunchItem(model.recipes[0]!, ctx);

      resolveRecipeRunConfirmation(pending()!.requestId, true);

      await vi.waitFor(() => expect(runRecipeWithResultsMock).toHaveBeenCalledTimes(1));
      expect(runRecipeWithResultsMock).toHaveBeenCalledWith("r1", "/repo", "wt-1", undefined, {
        expectedRecipe: { id: "r1", terminalsDigest: recipeApprovalDigest(fixIssue().terminals) },
      });
      await vi.waitFor(() => expect(notifySpawnFailuresMock).toHaveBeenCalledTimes(1));
    });

    it("launches nothing when the user backs out", async () => {
      const model = build({ recipes: [fixIssue()] });
      activateDockLaunchItem(model.recipes[0]!, ctx);

      resolveRecipeRunConfirmation(pending()!.requestId, false);
      await Promise.resolve();
      await Promise.resolve();

      expect(pending()).toBeNull();
      expect(runRecipeWithResultsMock).not.toHaveBeenCalled();
    });

    it("launches straight away when the worktree has every value", () => {
      const model = build({ recipes: [fixIssue()] });

      activateDockLaunchItem(model.recipes[0]!, { ...ctx, recipeContext: { issueNumber: 7 } });

      expect(pending()).toBeNull();
      expect(runRecipeWithResultsMock).toHaveBeenCalledTimes(1);
    });

    it("counts the launch cwd as worktree_path, as the store does", () => {
      const model = build({
        recipes: [
          recipe({
            id: "r1",
            name: "Where",
            terminals: [{ type: "claude", env: {}, initialPrompt: "Work in {{worktree_path}}" }],
          }),
        ],
      });

      activateDockLaunchItem(model.recipes[0]!, ctx);

      expect(pending()).toBeNull();
      expect(runRecipeWithResultsMock).toHaveBeenCalledTimes(1);
    });

    it("asks about, and approves, the team recipe a shadowed row actually runs", async () => {
      const model = build({
        recipes: [recipe({ id: "r1", name: "Fix issue", terminals: [{ type: "terminal" }] })],
      });
      const team = { ...fixIssue(), id: "team-r1" };
      getRecipeByIdMock.mockReturnValue(team);

      activateDockLaunchItem(model.recipes[0]!, ctx);

      expect(runRecipeWithResultsMock).not.toHaveBeenCalled();
      expect(pending()?.missing).toEqual(["issue_number"]);

      resolveRecipeRunConfirmation(pending()!.requestId, true);

      // The row's own id goes through for the store to redirect; the approval
      // names the recipe the store will resolve it to.
      await vi.waitFor(() =>
        expect(runRecipeWithResultsMock).toHaveBeenCalledWith("r1", "/repo", "wt-1", undefined, {
          expectedRecipe: { id: "team-r1", terminalsDigest: recipeApprovalDigest(team.terminals) },
        })
      );
    });
  });
});
