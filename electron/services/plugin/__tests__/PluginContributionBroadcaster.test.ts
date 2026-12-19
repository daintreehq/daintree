import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const ipcUtilsMock = vi.hoisted(() => ({
  broadcastToRenderer: vi.fn(),
  /** Remote views attached to this host, each bound to a project or none. */
  remoteViews: [] as Array<{ projectId: string | null; send: Mock<(...args: unknown[]) => void> }>,
  broadcastToProjectRenderers: vi.fn(),
  /** Views bound to a remote host, which hear that host's contributions instead. */
  remoteBound: new Set<number>(),
}));
const registryMock = vi.hoisted(() => ({
  getAllAppWebContents: vi.fn((): unknown[] => []),
  getProjectForWebContents: vi.fn((): string | null => null),
  getRegisteredProjectViews: vi.fn((): unknown[] => []),
}));
const contributionsMock = vi.hoisted(() => ({
  panelKinds: [] as Array<{ id: string; extensionId?: string }>,
  toolbarButtons: [] as Array<{ id: string; pluginId: string }>,
  launchEntries: [] as Array<{ id: string; pluginId: string }>,
  layouts: [] as Array<{ id: string; pluginId: string }>,
  keybindings: [] as Array<{ pluginId: string; item: { key: string } }>,
  contextMenuItems: [] as Array<{ pluginId: string; item: { label: string } }>,
  agents: {} as Record<string, unknown>,
  recipes: [] as unknown[],
  tours: [] as Array<{ id: string; pluginId: string }>,
  icons: [] as Array<{ key: string; pluginId: string }>,
  hostedViews: [] as Array<{ id: string; pluginId: string }>,
}));

vi.mock("../../../ipc/utils.js", () => ({
  broadcastToRenderer: ipcUtilsMock.broadcastToRenderer,
  broadcastToProjectRenderers: ipcUtilsMock.broadcastToProjectRenderers,
  isWithheldFromView: (webContentsId: number) => ipcUtilsMock.remoteBound.has(webContentsId),
}));
vi.mock("../../../ipc/remoteViewPush.js", () => ({
  sendToRemoteViewsByProject: (
    channel: string,
    argsFor: (projectId: string | null) => unknown[],
    skipProjects: ReadonlySet<string>
  ) => {
    for (const view of ipcUtilsMock.remoteViews) {
      if (view.projectId !== null && skipProjects.has(view.projectId)) continue;
      view.send(channel, ...argsFor(view.projectId));
    }
  },
}));
/** Views of windows that hold no project, as the Canopy window's is. */
const projectlessMock = vi.hoisted(() => ({ ids: new Set<number>() }));
vi.mock("../../../window/projectlessViews.js", () => ({
  isProjectlessAppView: (webContentsId: number) => projectlessMock.ids.has(webContentsId),
}));
vi.mock("../../../window/webContentsRegistry.js", () => ({
  getAllAppWebContents: registryMock.getAllAppWebContents,
  getProjectForWebContents: registryMock.getProjectForWebContents,
  getRegisteredProjectViews: registryMock.getRegisteredProjectViews,
}));
vi.mock("../../../../shared/config/panelKindRegistry.js", () => ({
  getPluginPanelKinds: () => contributionsMock.panelKinds,
}));
vi.mock("../../../../shared/config/toolbarButtonRegistry.js", () => ({
  getAllPluginToolbarButtonConfigs: () => contributionsMock.toolbarButtons,
}));
vi.mock("../../../../shared/config/pluginLaunchEntryRegistry.js", () => ({
  getAllPluginLaunchEntries: () => contributionsMock.launchEntries,
}));
vi.mock("../../../../shared/config/pluginLayoutRegistry.js", () => ({
  getAllPluginLayouts: () => contributionsMock.layouts,
}));
vi.mock("../../pluginKeybindingRegistry.js", () => ({
  getPluginKeybindings: () => contributionsMock.keybindings,
}));
vi.mock("../../pluginContextMenuRegistry.js", () => ({
  getPluginContextMenuItems: () => contributionsMock.contextMenuItems,
}));
vi.mock("../../../../shared/config/pluginAgentRegistry.js", () => ({
  getPluginAgentRegistry: () => contributionsMock.agents,
}));
vi.mock("../PluginRecipeRegistry.js", () => ({
  getPluginRecipes: () => contributionsMock.recipes,
}));
vi.mock("../../../../shared/config/pluginCustomIconRegistry.js", () => ({
  getPluginCustomIcons: () => contributionsMock.icons,
}));
vi.mock("../PluginHostedViewRegistry.js", () => ({
  getPluginHostedViews: () => contributionsMock.hostedViews,
}));
vi.mock("../PluginTourRegistry.js", () => ({
  getPluginTours: () => contributionsMock.tours,
  notifyPluginToursVisibilityChanged: () => {},
}));

// The visibility overlay reads electron-store; keep it in memory so the filter
// under test is exercised without a real store on disk.
const storeMock = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn((key: string) => data.get(key)),
    set: vi.fn((key: string, value: unknown) => {
      data.set(key, value);
    }),
  };
});
vi.mock("../../../store.js", () => ({ store: storeMock }));

import {
  PluginContributionBroadcaster,
  clearAllPluginContributionScopes,
  getPluginContributionScope,
  clearPluginContributionScope,
  hasProjectScopedContributions,
  selectContributionsForProject,
  setPluginContributionScope,
} from "../PluginContributionBroadcaster.js";
import {
  __resetProjectPluginVisibilityForTesting,
  setPluginVisibilityDefault,
  setProjectPluginVisibility,
} from "../projectPluginVisibility.js";
import { CHANNELS } from "../../../ipc/channels.js";
import {
  clearFileDecorationRegistry,
  registerFileDecorationProviders,
} from "../../fileDecorationRegistry.js";
import type {
  PluginActionDescriptor,
  PluginRuntimeStatus,
} from "../../../../shared/types/plugin.js";

const GLOBAL_PLUGIN = "acme.global";
const PROJECT_PLUGIN_A = "acme.local-a";
const PROJECT_PLUGIN_B = "acme.local-b";
const PROJECT_A = "project-a";
const PROJECT_B = "project-b";

let actions: PluginActionDescriptor[] = [];
let runtimeStatuses: PluginRuntimeStatus[] = [];

function makeBroadcaster(): PluginContributionBroadcaster {
  return new PluginContributionBroadcaster({
    isDisposed: () => false,
    listPluginActions: () => actions,
    catalogReady: Promise.resolve(),
    listPluginRuntimeStatuses: () => runtimeStatuses,
    isRegistryUnsettled: () => false,
  });
}

function action(pluginId: string, id: string): PluginActionDescriptor {
  return { pluginId, id, title: id, effectiveDanger: "safe" } as PluginActionDescriptor;
}

function fakeWebContents(id: number) {
  return {
    id,
    isDestroyed: () => false,
    send: vi.fn(),
  };
}

/** Drain the broadcaster's queueMicrotask coalescing. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Every payload pushed on `name`, in the order it was sent to `wc`. */
function sentPayloads(wc: ReturnType<typeof fakeWebContents>, name: string): unknown[] {
  return wc.send.mock.calls
    .filter(
      (call) => call[0] === CHANNELS.EVENTS_PUSH && (call[1] as { name: string }).name === name
    )
    .map((call) => (call[1] as { payload: unknown }).payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  projectlessMock.ids.clear();
  ipcUtilsMock.remoteViews = [];
  clearAllPluginContributionScopes();
  storeMock.data.clear();
  __resetProjectPluginVisibilityForTesting();
  registryMock.getAllAppWebContents.mockReturnValue([]);
  registryMock.getProjectForWebContents.mockReturnValue(null);
  registryMock.getRegisteredProjectViews.mockReturnValue([]);
  actions = [action(GLOBAL_PLUGIN, "acme.global.hello")];
  runtimeStatuses = [];
  contributionsMock.panelKinds = [{ id: "acme.global.panel", extensionId: GLOBAL_PLUGIN }];
  contributionsMock.toolbarButtons = [{ id: "acme.global.btn", pluginId: GLOBAL_PLUGIN }];
  contributionsMock.launchEntries = [];
  contributionsMock.layouts = [];
  contributionsMock.keybindings = [{ pluginId: GLOBAL_PLUGIN, item: { key: "Ctrl+G" } }];
  contributionsMock.contextMenuItems = [{ pluginId: GLOBAL_PLUGIN, item: { label: "Global" } }];
  contributionsMock.agents = { "acme.agent": { id: "acme.agent" } };
  contributionsMock.recipes = [{ id: "acme.recipe" }];
  contributionsMock.tours = [{ id: "acme.global.welcome", pluginId: GLOBAL_PLUGIN }];
  contributionsMock.icons = [
    { key: "plugin-icon:acme.global:./icons/a.svg", pluginId: GLOBAL_PLUGIN },
  ];
  contributionsMock.hostedViews = [
    { id: `plugin-view:${GLOBAL_PLUGIN}/prefs`, pluginId: GLOBAL_PLUGIN },
  ];
});

describe("contribution scope registry", () => {
  it("treats an unregistered plugin as global and records nothing", () => {
    expect(getPluginContributionScope(GLOBAL_PLUGIN)).toBe("global");
    expect(hasProjectScopedContributions()).toBe(false);
  });

  it("registering a plugin as global stays absent from the project index", () => {
    setPluginContributionScope(GLOBAL_PLUGIN, "global");
    expect(hasProjectScopedContributions()).toBe(false);
    expect(getPluginContributionScope(GLOBAL_PLUGIN)).toBe("global");
  });

  it("records and clears a project scope", () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    expect(getPluginContributionScope(PROJECT_PLUGIN_A)).toBe(PROJECT_A);
    expect(hasProjectScopedContributions()).toBe(true);
    clearPluginContributionScope(PROJECT_PLUGIN_A);
    expect(getPluginContributionScope(PROJECT_PLUGIN_A)).toBe("global");
    expect(hasProjectScopedContributions()).toBe(false);
  });

  it("rejects an empty project id rather than silently making it global", () => {
    expect(() => setPluginContributionScope(PROJECT_PLUGIN_A, "")).toThrow(TypeError);
    expect(hasProjectScopedContributions()).toBe(false);
  });

  it("rejects an empty plugin id", () => {
    expect(() => setPluginContributionScope("", PROJECT_A)).toThrow(TypeError);
  });
});

describe("selectContributionsForProject", () => {
  const items = [
    { pluginId: GLOBAL_PLUGIN, id: "g" },
    { pluginId: PROJECT_PLUGIN_A, id: "a" },
    { pluginId: PROJECT_PLUGIN_B, id: "b" },
  ];
  const pluginIdOf = (item: { pluginId: string }) => item.pluginId;

  it("throws when no project context is supplied at all", () => {
    expect(() => selectContributionsForProject(items, pluginIdOf, undefined)).toThrow(
      /explicit project context/
    );
  });

  it("returns the input array by reference when nothing is project-scoped", () => {
    expect(selectContributionsForProject(items, pluginIdOf, PROJECT_A)).toBe(items);
    expect(selectContributionsForProject(items, pluginIdOf, null)).toBe(items);
  });

  it("narrows to global plus the named project", () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    expect(selectContributionsForProject(items, pluginIdOf, PROJECT_A).map((i) => i.id)).toEqual([
      "g",
      "a",
    ]);
    expect(selectContributionsForProject(items, pluginIdOf, PROJECT_B).map((i) => i.id)).toEqual([
      "g",
      "b",
    ]);
  });

  it("yields global only for a sender with no project binding", () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    expect(selectContributionsForProject(items, pluginIdOf, null).map((i) => i.id)).toEqual(["g"]);
  });

  it("fails closed on an empty-string project id — it matches no project, not every one", () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    expect(selectContributionsForProject(items, pluginIdOf, "").map((i) => i.id)).toEqual(["g"]);
  });
});

describe("mutation broadcasts with nothing project-scoped", () => {
  it("emits exactly one app-wide broadcast per channel and never a project one", async () => {
    const b = makeBroadcaster();
    b.broadcastPluginActions();
    b.schedulePanelKindsBroadcast();
    b.scheduleToolbarButtonsBroadcast(true);
    b.scheduleKeybindingsBroadcast(true);
    b.scheduleContextMenuItemsBroadcast(true);
    b.scheduleAgentsBroadcast(true);
    b.scheduleRecipesBroadcast(true);
    await flush();

    expect(ipcUtilsMock.broadcastToProjectRenderers).not.toHaveBeenCalled();
    const byName = new Map(
      ipcUtilsMock.broadcastToRenderer.mock.calls.map((call) => [
        (call[1] as { name: string }).name,
        call[1] as { payload: unknown },
      ])
    );
    expect(ipcUtilsMock.broadcastToRenderer).toHaveBeenCalledTimes(7);
    expect(byName.get("plugin:actions-changed")?.payload).toEqual({ actions });
    expect(byName.get("plugin:panel-kinds-changed")?.payload).toEqual({
      kinds: contributionsMock.panelKinds,
    });
    expect(byName.get("plugin:toolbar-buttons-changed")?.payload).toEqual({
      buttons: contributionsMock.toolbarButtons,
      complete: true,
    });
    expect(byName.get("plugin:keybindings-changed")?.payload).toEqual({
      keybindings: contributionsMock.keybindings,
      complete: true,
    });
    expect(byName.get("plugin:context-menu-items-changed")?.payload).toEqual({
      items: contributionsMock.contextMenuItems,
      complete: true,
    });
    expect(byName.get("plugin:agents-changed")?.payload).toEqual({
      agents: contributionsMock.agents,
      complete: true,
    });
    expect(byName.get("plugin:recipes-changed")?.payload).toEqual({
      recipes: contributionsMock.recipes,
      complete: true,
    });
    // Registered project views are irrelevant while every plugin is global —
    // the all-global path must not start consulting the view registry.
    expect(registryMock.getRegisteredProjectViews).not.toHaveBeenCalled();
    // Reference identity, not just deep equality: the all-global path must hand
    // the renderer the registry's own array, never a filtered copy.
    expect((byName.get("plugin:actions-changed")?.payload as { actions: unknown }).actions).toBe(
      actions
    );
    expect((byName.get("plugin:panel-kinds-changed")?.payload as { kinds: unknown }).kinds).toBe(
      contributionsMock.panelKinds
    );
    expect(
      (byName.get("plugin:toolbar-buttons-changed")?.payload as { buttons: unknown }).buttons
    ).toBe(contributionsMock.toolbarButtons);
    expect(
      (byName.get("plugin:keybindings-changed")?.payload as { keybindings: unknown }).keybindings
    ).toBe(contributionsMock.keybindings);
    expect(
      (byName.get("plugin:context-menu-items-changed")?.payload as { items: unknown }).items
    ).toBe(contributionsMock.contextMenuItems);
  });

  it("does not consult the view registry for the always-global agents channel", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: fakeWebContents(11), projectId: PROJECT_A },
    ]);
    const b = makeBroadcaster();
    b.scheduleAgentsBroadcast(false);
    await flush();
    expect(ipcUtilsMock.broadcastToRenderer).toHaveBeenCalledTimes(1);
    expect(ipcUtilsMock.broadcastToProjectRenderers).not.toHaveBeenCalled();
    expect(registryMock.getRegisteredProjectViews).not.toHaveBeenCalled();
  });
});

describe("holdBroadcasts", () => {
  const names = () =>
    ipcUtilsMock.broadcastToRenderer.mock.calls.map((call) => (call[1] as { name: string }).name);

  it("parks every scheduled channel until release, then sends each once with the live snapshot", async () => {
    const b = makeBroadcaster();
    const release = b.holdBroadcasts();
    for (let i = 0; i < 3; i++) {
      b.schedulePluginActionsBroadcast();
      b.schedulePanelKindsBroadcast();
      b.scheduleToolbarButtonsBroadcast(false);
      b.scheduleKeybindingsBroadcast(false);
      b.scheduleContextMenuItemsBroadcast(false);
      b.scheduleAgentsBroadcast(false);
      b.scheduleRecipesBroadcast(false);
      b.scheduleToursBroadcast();
      b.schedulePluginIconsBroadcast();
      b.scheduleHostedViewsBroadcast();
    }
    b.scheduleToolbarButtonsBroadcast(true);
    b.scheduleRecipesBroadcast(true);
    await flush();
    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();

    actions = [...actions, action(GLOBAL_PLUGIN, "acme.global.late")];
    release();
    await flush();

    expect(names()).toEqual([
      "plugin:actions-changed",
      "plugin:panel-kinds-changed",
      "plugin:toolbar-buttons-changed",
      "plugin:keybindings-changed",
      "plugin:context-menu-items-changed",
      "plugin:agents-changed",
      "plugin:recipes-changed",
      "plugin:tours-changed",
      "plugin:icons-changed",
      "plugin:hosted-views-changed",
    ]);
    const payloads = new Map(
      ipcUtilsMock.broadcastToRenderer.mock.calls.map((call) => [
        (call[1] as { name: string }).name,
        (call[1] as { payload: Record<string, unknown> }).payload,
      ])
    );
    expect(payloads.get("plugin:actions-changed")).toEqual({ actions });
    // A `complete` requested during the hold is still owed at release, and a
    // channel that only ever saw loads stays incomplete.
    expect(payloads.get("plugin:toolbar-buttons-changed")?.complete).toBe(true);
    expect(payloads.get("plugin:recipes-changed")?.complete).toBe(true);
    expect(payloads.get("plugin:keybindings-changed")?.complete).toBe(false);
    expect(payloads.get("plugin:context-menu-items-changed")?.complete).toBe(false);
    expect(payloads.get("plugin:agents-changed")?.complete).toBe(false);
  });

  it("interruptHolds publishes parked snapshots now and stops holding later ones", async () => {
    const b = makeBroadcaster();
    const release = b.holdBroadcasts();
    b.schedulePanelKindsBroadcast();
    b.interruptHolds();
    await flush();
    expect(names()).toEqual(["plugin:panel-kinds-changed"]);

    b.schedulePluginActionsBroadcast();
    await flush();
    expect(names()).toEqual(["plugin:panel-kinds-changed", "plugin:actions-changed"]);

    release();
    await flush();
    expect(ipcUtilsMock.broadcastToRenderer).toHaveBeenCalledTimes(2);
  });

  it("drops parked snapshots when the service is disposed before release", async () => {
    let disposed = false;
    const b = new PluginContributionBroadcaster({
      isDisposed: () => disposed,
      listPluginActions: () => actions,
      catalogReady: Promise.resolve(),
      listPluginRuntimeStatuses: () => runtimeStatuses,
      isRegistryUnsettled: () => false,
    });
    const release = b.holdBroadcasts();
    b.schedulePluginActionsBroadcast();
    b.schedulePanelKindsBroadcast();
    disposed = true;
    release();
    await flush();
    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
  });

  it("releases only when the outermost hold ends, and a second release is a no-op", async () => {
    const b = makeBroadcaster();
    const outer = b.holdBroadcasts();
    const inner = b.holdBroadcasts();
    b.schedulePluginActionsBroadcast();
    inner();
    inner();
    await flush();
    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();

    outer();
    await flush();
    expect(names()).toEqual(["plugin:actions-changed"]);

    b.schedulePluginActionsBroadcast();
    await flush();
    expect(names()).toEqual(["plugin:actions-changed", "plugin:actions-changed"]);
  });
});

describe("project-scoped mutation broadcasts", () => {
  beforeEach(() => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    actions = [
      action(GLOBAL_PLUGIN, "acme.global.hello"),
      action(PROJECT_PLUGIN_A, "acme.local-a.hello"),
      action(PROJECT_PLUGIN_B, "acme.local-b.hello"),
    ];
    contributionsMock.panelKinds = [
      { id: "acme.global.panel", extensionId: GLOBAL_PLUGIN },
      { id: "acme.local-a.panel", extensionId: PROJECT_PLUGIN_A },
      { id: "acme.local-b.panel", extensionId: PROJECT_PLUGIN_B },
    ];
  });

  it("sends each project one merged snapshot and never a second message", async () => {
    const viewA = fakeWebContents(11);
    const viewB = fakeWebContents(22);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
      { webContents: viewB, projectId: PROJECT_B },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA, viewB]);

    const b = makeBroadcaster();
    b.schedulePanelKindsBroadcast();
    await flush();

    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
    expect(ipcUtilsMock.broadcastToProjectRenderers).toHaveBeenCalledTimes(2);
    const calls = ipcUtilsMock.broadcastToProjectRenderers.mock.calls;
    expect(calls.map((c) => c[0])).toEqual([PROJECT_A, PROJECT_B]);
    expect(calls[0][1]).toBe(CHANNELS.EVENTS_PUSH);
    expect(
      (calls[0][2] as { payload: { kinds: Array<{ id: string }> } }).payload.kinds.map((k) => k.id)
    ).toEqual(["acme.global.panel", "acme.local-a.panel"]);
    expect(
      (calls[1][2] as { payload: { kinds: Array<{ id: string }> } }).payload.kinds.map((k) => k.id)
    ).toEqual(["acme.global.panel", "acme.local-b.panel"]);
    // Both webContents are project views — no unscoped direct send may follow.
    expect(viewA.send).not.toHaveBeenCalled();
    expect(viewB.send).not.toHaveBeenCalled();
  });

  it("gives a webContents that is not a project view the global slice only", async () => {
    const viewA = fakeWebContents(11);
    const picker = fakeWebContents(99);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA, picker]);

    const b = makeBroadcaster();
    b.broadcastPluginActions();
    await flush();

    expect(sentPayloads(picker, "plugin:actions-changed")).toEqual([{ actions: [actions[0]] }]);
    expect(viewA.send).not.toHaveBeenCalled();
  });

  it("never sends this machine's slice to a view bound to another host", async () => {
    const viewA = fakeWebContents(11);
    const remoteView = fakeWebContents(33);
    ipcUtilsMock.remoteBound.add(33);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA, remoteView]);
    try {
      const b = makeBroadcaster();
      b.schedulePanelKindsBroadcast();
      await flush();
      expect(remoteView.send).not.toHaveBeenCalled();
    } finally {
      ipcUtilsMock.remoteBound.clear();
    }
  });

  it("gives every local view the global slice when no project view is registered", async () => {
    registryMock.getRegisteredProjectViews.mockReturnValue([]);
    const picker = fakeWebContents(99);
    registryMock.getAllAppWebContents.mockReturnValue([picker]);
    const b = makeBroadcaster();
    b.broadcastPluginActions();
    await flush();

    expect(ipcUtilsMock.broadcastToProjectRenderers).not.toHaveBeenCalled();
    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
    expect(sentPayloads(picker, "plugin:actions-changed")).toEqual([{ actions: [actions[0]] }]);
  });

  it("gives each remote view its own project's slice, with or without local views of it", async () => {
    const remoteA = { projectId: PROJECT_A, send: vi.fn<(...args: unknown[]) => void>() };
    const remoteB = { projectId: PROJECT_B, send: vi.fn<(...args: unknown[]) => void>() };
    const remoteNone = { projectId: null, send: vi.fn<(...args: unknown[]) => void>() };
    ipcUtilsMock.remoteViews = [remoteA, remoteB, remoteNone];
    const viewA = fakeWebContents(11);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA]);
    const kinds = (remote: { send: Mock<(...args: unknown[]) => void> }) =>
      remote.send.mock.calls.map((call) =>
        (call[1] as { payload: { kinds: Array<{ id: string }> } }).payload.kinds.map((k) => k.id)
      );

    const b = makeBroadcaster();
    b.schedulePanelKindsBroadcast();
    await flush();
    // Project A's remote view rides on the project send, which this mock leaves local.
    expect(kinds(remoteA)).toEqual([]);
    expect(kinds(remoteB)).toEqual([["acme.global.panel", "acme.local-b.panel"]]);
    expect(kinds(remoteNone)).toEqual([["acme.global.panel"]]);
    for (const remote of [remoteB, remoteNone]) {
      expect(remote.send.mock.calls.map((call) => call[0])).toEqual([CHANNELS.EVENTS_PUSH]);
    }

    // A windowless host: every remote view still gets its own project's slice.
    registryMock.getRegisteredProjectViews.mockReturnValue([]);
    b.schedulePanelKindsBroadcast();
    await flush();
    expect(kinds(remoteA)).toEqual([["acme.global.panel", "acme.local-a.panel"]]);
    expect(kinds(remoteB).at(-1)).toEqual(["acme.global.panel", "acme.local-b.panel"]);
    expect(kinds(remoteNone).at(-1)).toEqual(["acme.global.panel"]);
  });
});

describe("the Canopy window's custom icons (#18433)", () => {
  const CANOPY = 77;
  const globalIcon = { key: "plugin-icon:acme.global:./icons/a.svg", pluginId: GLOBAL_PLUGIN };
  const iconA = { key: "plugin-icon:acme.local-a:./icons/pi.svg", pluginId: PROJECT_PLUGIN_A };
  const iconB = { key: "plugin-icon:acme.local-b:./icons/pi.svg", pluginId: PROJECT_PLUGIN_B };

  beforeEach(() => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    contributionsMock.icons = [globalIcon, iconA, iconB];
    projectlessMock.ids.add(CANOPY);
  });

  it("sends the Canopy window every project's icons in one message, and other views their slice", async () => {
    const viewA = fakeWebContents(11);
    const canopy = fakeWebContents(CANOPY);
    const picker = fakeWebContents(99);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA, canopy, picker]);

    const b = makeBroadcaster();
    b.schedulePluginIconsBroadcast();
    await flush();

    expect(sentPayloads(canopy, "plugin:icons-changed")).toEqual([
      { icons: [globalIcon, iconA, iconB] },
    ]);
    expect(sentPayloads(picker, "plugin:icons-changed")).toEqual([{ icons: [globalIcon] }]);
    expect(ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => call[2])).toEqual([
      { name: "plugin:icons-changed", payload: { icons: [globalIcon, iconA] } },
    ]);
  });

  it("does the same with no project view registered, leaving the window out of the global fanout", async () => {
    const canopy = fakeWebContents(CANOPY);
    const picker = fakeWebContents(99);
    registryMock.getAllAppWebContents.mockReturnValue([canopy, picker]);

    const b = makeBroadcaster();
    b.schedulePluginIconsBroadcast();
    await flush();

    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
    expect(sentPayloads(canopy, "plugin:icons-changed")).toEqual([
      { icons: [globalIcon, iconA, iconB] },
    ]);
    expect(sentPayloads(picker, "plugin:icons-changed")).toEqual([{ icons: [globalIcon] }]);
  });

  it("keeps an icon hidden in every project drawable there, since its runs still list", async () => {
    contributionsMock.icons = [globalIcon, iconA];
    setPluginVisibilityDefault(GLOBAL_PLUGIN, true);
    const viewA = fakeWebContents(11);
    const canopy = fakeWebContents(CANOPY);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([viewA, canopy]);

    const b = makeBroadcaster();
    b.broadcastVisibilityChanged();
    await flush();

    expect(sentPayloads(canopy, "plugin:icons-changed")).toEqual([{ icons: [globalIcon, iconA] }]);
    expect(
      ipcUtilsMock.broadcastToProjectRenderers.mock.calls
        .filter((call) => (call[2] as { name: string }).name === "plugin:icons-changed")
        .map((call) => [call[0], call[2]])
    ).toEqual([[PROJECT_A, { name: "plugin:icons-changed", payload: { icons: [iconA] } }]]);
  });

  it("gives the Canopy window only the global slice of actions", async () => {
    actions = [action(GLOBAL_PLUGIN, "acme.global.hello"), action(PROJECT_PLUGIN_A, "local.a")];
    const canopy = fakeWebContents(CANOPY);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: fakeWebContents(11), projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([canopy]);

    const b = makeBroadcaster();
    b.broadcastPluginActions();
    await flush();

    expect(sentPayloads(canopy, "plugin:actions-changed")).toEqual([{ actions: [actions[0]] }]);
  });

  it("never sends this machine's icons to a projectless view bound to another host", async () => {
    const remoteCanopy = fakeWebContents(CANOPY);
    const localCanopy = fakeWebContents(78);
    projectlessMock.ids.add(78);
    ipcUtilsMock.remoteBound.add(CANOPY);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: fakeWebContents(11), projectId: PROJECT_A },
    ]);
    registryMock.getAllAppWebContents.mockReturnValue([remoteCanopy, localCanopy]);
    try {
      const b = makeBroadcaster();
      b.schedulePluginIconsBroadcast();
      await flush();
      expect(remoteCanopy.send).not.toHaveBeenCalled();
      expect(sentPayloads(localCanopy, "plugin:icons-changed")).toEqual([
        { icons: [globalIcon, iconA, iconB] },
      ]);
    } finally {
      ipcUtilsMock.remoteBound.clear();
    }
  });

  it("replays every project's icons to the Canopy window, and a project view its own", async () => {
    const canopy = fakeWebContents(CANOPY);
    const picker = fakeWebContents(99);
    const viewA = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockImplementation(((id: number) =>
      id === 11 ? PROJECT_A : null) as () => string | null);
    const b = makeBroadcaster();
    await b.pushSnapshotTo(canopy as unknown as Electron.WebContents);
    await b.pushSnapshotTo(picker as unknown as Electron.WebContents);
    await b.pushSnapshotTo(viewA as unknown as Electron.WebContents);

    expect(sentPayloads(canopy, "plugin:icons-changed")).toEqual([
      { icons: [globalIcon, iconA, iconB] },
    ]);
    expect(sentPayloads(picker, "plugin:icons-changed")).toEqual([{ icons: [globalIcon] }]);
    expect(sentPayloads(viewA, "plugin:icons-changed")).toEqual([{ icons: [globalIcon, iconA] }]);
  });
});

describe("pushSnapshotTo", () => {
  it("replays the twelve channels in order with unfiltered payloads when nothing is scoped", async () => {
    const wc = fakeWebContents(11);
    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    expect(wc.send).toHaveBeenCalledTimes(12);
    expect(wc.send.mock.calls.map((c) => (c[1] as { name: string }).name)).toEqual([
      "plugin:actions-changed",
      "plugin:panel-kinds-changed",
      "plugin:toolbar-buttons-changed",
      "plugin:launch-entries-changed",
      "plugin:layouts-changed",
      "plugin:keybindings-changed",
      "plugin:context-menu-items-changed",
      "plugin:agents-changed",
      "plugin:recipes-changed",
      "plugin:tours-changed",
      "plugin:icons-changed",
      "plugin:hosted-views-changed",
    ]);
    expect(wc.send.mock.calls.map((c) => (c[1] as { payload: unknown }).payload)).toEqual([
      { actions },
      { kinds: contributionsMock.panelKinds },
      { buttons: contributionsMock.toolbarButtons, complete: false },
      { entries: contributionsMock.launchEntries },
      { layouts: contributionsMock.layouts },
      { keybindings: contributionsMock.keybindings, complete: true },
      { items: contributionsMock.contextMenuItems, complete: false },
      { agents: contributionsMock.agents, complete: false },
      { recipes: contributionsMock.recipes, complete: false },
      { tours: contributionsMock.tours },
      { icons: contributionsMock.icons },
      { views: contributionsMock.hostedViews },
    ]);
  });

  it("replays nothing of this machine's to a view bound to another host", async () => {
    const wc = fakeWebContents(44);
    ipcUtilsMock.remoteBound.add(44);
    try {
      await makeBroadcaster().pushSnapshotTo(wc as unknown as Electron.WebContents);
      expect(wc.send).not.toHaveBeenCalled();
    } finally {
      ipcUtilsMock.remoteBound.clear();
    }
  });

  it("resolves the target's own project rather than the active one", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    contributionsMock.panelKinds = [
      { id: "acme.global.panel", extensionId: GLOBAL_PLUGIN },
      { id: "acme.local-a.panel", extensionId: PROJECT_PLUGIN_A },
      { id: "acme.local-b.panel", extensionId: PROJECT_PLUGIN_B },
    ];
    const wc = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockReturnValue(PROJECT_B);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    expect(registryMock.getProjectForWebContents).toHaveBeenCalledWith(11);
    const [payload] = sentPayloads(wc, "plugin:panel-kinds-changed") as Array<{
      kinds: Array<{ id: string }>;
    }>;
    expect(payload.kinds.map((k) => k.id)).toEqual(["acme.global.panel", "acme.local-b.panel"]);
  });

  it("honours an explicitly supplied project id over the registry lookup", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    contributionsMock.panelKinds = [
      { id: "acme.global.panel", extensionId: GLOBAL_PLUGIN },
      { id: "acme.local-a.panel", extensionId: PROJECT_PLUGIN_A },
    ];
    const wc = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockReturnValue(PROJECT_B);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents, PROJECT_A);

    const [payload] = sentPayloads(wc, "plugin:panel-kinds-changed") as Array<{
      kinds: Array<{ id: string }>;
    }>;
    expect(payload.kinds.map((k) => k.id)).toEqual(["acme.global.panel", "acme.local-a.panel"]);
  });

  it("replays only the target project's runtime statuses, plus every global one", async () => {
    const status = (pluginId: string): PluginRuntimeStatus => ({
      pluginId,
      viewGeneration: 1,
      worker: null,
      dev: null,
    });
    runtimeStatuses = [
      status(GLOBAL_PLUGIN),
      status(`project__${PROJECT_A}__acme.local-a`),
      status(`project__${PROJECT_B}__acme.local-b`),
    ];
    const wc = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockReturnValue(PROJECT_A);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    // The same ownership filter the pull handler applies, so replay and pull
    // agree — and another project's plugin-authored `detail` never reaches a
    // view with no panel to render it on.
    const ids = (
      sentPayloads(wc, "plugin:runtime-status-changed") as Array<{ pluginId: string }>
    ).map((p) => p.pluginId);
    expect(ids).toEqual([GLOBAL_PLUGIN, `project__${PROJECT_A}__acme.local-a`]);
  });

  it("replays global runtime statuses only when the target's project is unknown", async () => {
    runtimeStatuses = [
      { pluginId: GLOBAL_PLUGIN, viewGeneration: 1, worker: null, dev: null },
      {
        pluginId: `project__${PROJECT_A}__acme.local-a`,
        viewGeneration: 1,
        worker: null,
        dev: null,
      },
    ];
    const wc = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockReturnValue(null);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    const ids = (
      sentPayloads(wc, "plugin:runtime-status-changed") as Array<{ pluginId: string }>
    ).map((p) => p.pluginId);
    expect(ids).toEqual([GLOBAL_PLUGIN]);
  });

  it("fails closed when the target's project cannot be resolved — global only, never another project's", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, PROJECT_A);
    setPluginContributionScope(PROJECT_PLUGIN_B, PROJECT_B);
    contributionsMock.panelKinds = [
      { id: "acme.global.panel", extensionId: GLOBAL_PLUGIN },
      { id: "acme.local-a.panel", extensionId: PROJECT_PLUGIN_A },
      { id: "acme.local-b.panel", extensionId: PROJECT_PLUGIN_B },
    ];
    const wc = fakeWebContents(11);
    registryMock.getProjectForWebContents.mockReturnValue(null);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    const [payload] = sentPayloads(wc, "plugin:panel-kinds-changed") as Array<{
      kinds: Array<{ id: string }>;
    }>;
    expect(payload.kinds.map((k) => k.id)).toEqual(["acme.global.panel"]);
  });

  it("keeps sending the remaining channels when one send throws (TOCTOU)", async () => {
    const wc = fakeWebContents(11);
    wc.send.mockImplementationOnce(() => {
      throw new Error("destroyed");
    });
    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);
    expect(wc.send).toHaveBeenCalledTimes(12);
  });

  it("skips a destroyed webContents and a disposed service", async () => {
    const destroyed = { ...fakeWebContents(11), isDestroyed: () => true };
    const b = makeBroadcaster();
    await b.pushSnapshotTo(destroyed as unknown as Electron.WebContents);
    expect(destroyed.send).not.toHaveBeenCalled();

    const wc = fakeWebContents(12);
    const disposed = new PluginContributionBroadcaster({
      isDisposed: () => true,
      listPluginActions: () => actions,
      catalogReady: Promise.resolve(),
      listPluginRuntimeStatuses: () => [],
      isRegistryUnsettled: () => false,
    });
    await disposed.pushSnapshotTo(wc as unknown as Electron.WebContents);
    expect(wc.send).not.toHaveBeenCalled();
  });
});

describe("per-project visibility of installed plugins", () => {
  const VIS_PROJECT_A = "a".repeat(64);
  const VIS_PROJECT_B = "b".repeat(64);

  it("filters a hidden global plugin out of that project and no other", () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);

    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_A)).toEqual([]);
    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_B)).toHaveLength(
      1
    );
  });

  it("hides a default-hidden plugin everywhere until a project opts in", () => {
    setPluginVisibilityDefault(GLOBAL_PLUGIN, true);
    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_A)).toEqual([]);
    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_B)).toEqual([]);

    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, true);
    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_A)).toHaveLength(
      1
    );
    expect(selectContributionsForProject(actions, (a) => a.pluginId, VIS_PROJECT_B)).toEqual([]);
  });

  it("never applies an overlay to a project-scoped plugin's own project", () => {
    // The overlay is about installed plugins. A project plugin's contributions
    // belong to its project by construction, and a same-id rule must not
    // reach in and hide them.
    setPluginContributionScope(PROJECT_PLUGIN_A, VIS_PROJECT_A);
    setProjectPluginVisibility(VIS_PROJECT_A, PROJECT_PLUGIN_A, false);
    const projectActions = [action(PROJECT_PLUGIN_A, "local.hello")];

    expect(
      selectContributionsForProject(projectActions, (a) => a.pluginId, VIS_PROJECT_A)
    ).toHaveLength(1);
  });

  it("applies the same filter on the cold-restore snapshot path", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const wc = fakeWebContents(21);
    registryMock.getProjectForWebContents.mockReturnValue(VIS_PROJECT_A);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    expect(sentPayloads(wc, "plugin:actions-changed")).toEqual([{ actions: [] }]);
    expect(sentPayloads(wc, "plugin:panel-kinds-changed")).toEqual([{ kinds: [] }]);
    expect(sentPayloads(wc, "plugin:toolbar-buttons-changed")).toEqual([
      { buttons: [], complete: false },
    ]);
  });

  it("leaves a cold-restored view of another project untouched", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const wc = fakeWebContents(22);
    registryMock.getProjectForWebContents.mockReturnValue(VIS_PROJECT_B);

    const b = makeBroadcaster();
    await b.pushSnapshotTo(wc as unknown as Electron.WebContents);

    const [payload] = sentPayloads(wc, "plugin:panel-kinds-changed") as Array<{
      kinds: Array<{ id: string }>;
    }>;
    expect(payload.kinds.map((k) => k.id)).toEqual(["acme.global.panel"]);
  });

  it("rebroadcasts authoritatively so hidden contributions are pruned, not merged", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const wc = fakeWebContents(23);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: wc, projectId: VIS_PROJECT_A },
    ]);

    const b = makeBroadcaster();
    b.broadcastVisibilityChanged();
    await flush();

    // The registries still hold the plugin's contributions — only the filter
    // changed — so an incomplete snapshot would merely be merged into what the
    // renderer already has and nothing would disappear.
    const sent = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map(
      (call) => call[2] as { name: string; payload: Record<string, unknown> }
    );
    const byName = new Map(sent.map((e) => [e.name, e.payload]));
    expect(byName.get("plugin:toolbar-buttons-changed")).toEqual({
      buttons: [],
      complete: true,
    });
    expect(byName.get("plugin:keybindings-changed")).toEqual({
      keybindings: [],
      complete: true,
    });
    expect(byName.get("plugin:context-menu-items-changed")).toEqual({
      items: [],
      complete: true,
    });
    expect(byName.get("plugin:actions-changed")).toEqual({ actions: [] });
    expect(byName.get("plugin:panel-kinds-changed")).toEqual({ kinds: [] });
    // A hidden plugin's tours leave the project's Help and palette too.
    expect(byName.get("plugin:tours-changed")).toEqual({ tours: [] });
    // …and its custom icons stop resolving there (#13143).
    expect(byName.get("plugin:icons-changed")).toEqual({ icons: [] });
    // …and its views hosted outside the grid are withdrawn there (#13770).
    expect(byName.get("plugin:hosted-views-changed")).toEqual({ views: [] });
  });

  it("scopes views hosted outside the grid like every other plugin-owned contribution (#13770)", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const viewA = fakeWebContents(31);
    const viewB = fakeWebContents(32);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: VIS_PROJECT_A },
      { webContents: viewB, projectId: VIS_PROJECT_B },
    ]);

    const b = makeBroadcaster();
    b.scheduleHostedViewsBroadcast();
    b.scheduleHostedViewsBroadcast();
    await flush();

    const sent = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [
      call[0],
      call[2] as { name: string; payload: unknown },
    ]);
    // Coalesced: one snapshot per project for the two calls in the tick.
    expect(sent).toEqual([
      [VIS_PROJECT_A, { name: "plugin:hosted-views-changed", payload: { views: [] } }],
      [
        VIS_PROJECT_B,
        {
          name: "plugin:hosted-views-changed",
          payload: { views: contributionsMock.hostedViews },
        },
      ],
    ]);
  });

  it("scopes custom icons like every other plugin-owned contribution (#13143)", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const viewA = fakeWebContents(31);
    const viewB = fakeWebContents(32);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: VIS_PROJECT_A },
      { webContents: viewB, projectId: VIS_PROJECT_B },
    ]);

    const b = makeBroadcaster();
    b.schedulePluginIconsBroadcast();
    b.schedulePluginIconsBroadcast();
    await flush();

    const sent = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [
      call[0],
      call[2] as { name: string; payload: unknown },
    ]);
    expect(sent).toEqual([
      [VIS_PROJECT_A, { name: "plugin:icons-changed", payload: { icons: [] } }],
      [
        VIS_PROJECT_B,
        { name: "plugin:icons-changed", payload: { icons: contributionsMock.icons } },
      ],
    ]);
  });

  it("scopes tours like every other plugin-owned contribution (#12773)", async () => {
    setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
    const viewA = fakeWebContents(31);
    const viewB = fakeWebContents(32);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: viewA, projectId: VIS_PROJECT_A },
      { webContents: viewB, projectId: VIS_PROJECT_B },
    ]);

    const b = makeBroadcaster();
    b.scheduleToursBroadcast();
    b.scheduleToursBroadcast();
    await flush();

    const sent = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [
      call[0],
      call[2] as { name: string; payload: unknown },
    ]);
    // Coalesced: one snapshot per project for the two calls in the tick.
    expect(sent).toEqual([
      [VIS_PROJECT_A, { name: "plugin:tours-changed", payload: { tours: [] } }],
      [
        VIS_PROJECT_B,
        { name: "plugin:tours-changed", payload: { tours: contributionsMock.tours } },
      ],
    ]);
  });

  it("keeps a project plugin's launch entries inside its own project (#13788)", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, VIS_PROJECT_A);
    const globalEntry = { id: `${GLOBAL_PLUGIN}.new`, pluginId: GLOBAL_PLUGIN };
    const localEntry = { id: `${PROJECT_PLUGIN_A}.board`, pluginId: PROJECT_PLUGIN_A };
    contributionsMock.launchEntries = [globalEntry, localEntry];
    const owner = fakeWebContents(61);
    const other = fakeWebContents(62);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: owner, projectId: VIS_PROJECT_A },
      { webContents: other, projectId: VIS_PROJECT_B },
    ]);

    const b = makeBroadcaster();
    b.scheduleLaunchEntriesBroadcast();
    b.scheduleLaunchEntriesBroadcast();
    await flush();

    expect(
      ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [call[0], call[2]])
    ).toEqual([
      [
        VIS_PROJECT_A,
        { name: "plugin:launch-entries-changed", payload: { entries: [globalEntry, localEntry] } },
      ],
      [
        VIS_PROJECT_B,
        { name: "plugin:launch-entries-changed", payload: { entries: [globalEntry] } },
      ],
    ]);

    await b.pushSnapshotTo(other as unknown as Electron.WebContents, VIS_PROJECT_B);
    const replayed = other.send.mock.calls
      .map((call) => call[1] as { name: string; payload: unknown })
      .find((event) => event.name === "plugin:launch-entries-changed");
    expect(replayed?.payload).toEqual({ entries: [globalEntry] });
  });

  it("keeps a project plugin's layouts inside its own project (#13780)", async () => {
    setPluginContributionScope(PROJECT_PLUGIN_A, VIS_PROJECT_A);
    const globalLayout = { id: `${GLOBAL_PLUGIN}.workspace`, pluginId: GLOBAL_PLUGIN };
    const localLayout = { id: `${PROJECT_PLUGIN_A}.records`, pluginId: PROJECT_PLUGIN_A };
    contributionsMock.layouts = [globalLayout, localLayout];
    const owner = fakeWebContents(63);
    const other = fakeWebContents(64);
    registryMock.getRegisteredProjectViews.mockReturnValue([
      { webContents: owner, projectId: VIS_PROJECT_A },
      { webContents: other, projectId: VIS_PROJECT_B },
    ]);

    const b = makeBroadcaster();
    b.scheduleLayoutsBroadcast();
    b.scheduleLayoutsBroadcast();
    await flush();

    expect(
      ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [call[0], call[2]])
    ).toEqual([
      [
        VIS_PROJECT_A,
        { name: "plugin:layouts-changed", payload: { layouts: [globalLayout, localLayout] } },
      ],
      [VIS_PROJECT_B, { name: "plugin:layouts-changed", payload: { layouts: [globalLayout] } }],
    ]);

    await b.pushSnapshotTo(other as unknown as Electron.WebContents, VIS_PROJECT_B);
    const replayed = other.send.mock.calls
      .map((call) => call[1] as { name: string; payload: unknown })
      .find((event) => event.name === "plugin:layouts-changed");
    expect(replayed?.payload).toEqual({ layouts: [globalLayout] });
  });

  describe("recipes (#13765)", () => {
    const globalRecipe = {
      id: "acme.global.deploy",
      origin: { kind: "plugin", pluginId: GLOBAL_PLUGIN, contributionId: "deploy" },
    };

    beforeEach(() => {
      contributionsMock.recipes = [globalRecipe];
    });

    it("scopes the live recipes broadcast by the recipe's owning plugin", async () => {
      setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
      registryMock.getRegisteredProjectViews.mockReturnValue([
        { webContents: fakeWebContents(31), projectId: VIS_PROJECT_A },
        { webContents: fakeWebContents(32), projectId: VIS_PROJECT_B },
      ]);

      const b = makeBroadcaster();
      b.scheduleRecipesBroadcast(true);
      await flush();

      expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
      expect(
        ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [call[0], call[2]])
      ).toEqual([
        [
          VIS_PROJECT_A,
          { name: "plugin:recipes-changed", payload: { recipes: [], complete: true } },
        ],
        [
          VIS_PROJECT_B,
          { name: "plugin:recipes-changed", payload: { recipes: [globalRecipe], complete: true } },
        ],
      ]);
    });

    it("drops a hidden plugin's recipes from the cold-restore snapshot", async () => {
      setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
      const wc = fakeWebContents(21);
      registryMock.getProjectForWebContents.mockReturnValue(VIS_PROJECT_A);

      await makeBroadcaster().pushSnapshotTo(wc as unknown as Electron.WebContents);

      expect(sentPayloads(wc, "plugin:recipes-changed")).toEqual([
        { recipes: [], complete: false },
      ]);
    });

    it("re-sends recipes authoritatively when visibility changes", async () => {
      setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, false);
      registryMock.getRegisteredProjectViews.mockReturnValue([
        { webContents: fakeWebContents(23), projectId: VIS_PROJECT_A },
      ]);

      const b = makeBroadcaster();
      b.broadcastVisibilityChanged();
      await flush();

      const sent = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map(
        (call) => call[2] as { name: string; payload: unknown }
      );
      expect(sent.filter((e) => e.name === "plugin:recipes-changed")).toEqual([
        { name: "plugin:recipes-changed", payload: { recipes: [], complete: true } },
      ]);
    });

    it("shows a default-hidden plugin's recipes only where a project opted in, and to an unbound view", async () => {
      setPluginVisibilityDefault(GLOBAL_PLUGIN, true);
      setProjectPluginVisibility(VIS_PROJECT_A, GLOBAL_PLUGIN, true);
      registryMock.getProjectForWebContents.mockReturnValue(VIS_PROJECT_B);
      const b = makeBroadcaster();

      const optedIn = fakeWebContents(41);
      await b.pushSnapshotTo(optedIn as unknown as Electron.WebContents, VIS_PROJECT_A);
      expect(sentPayloads(optedIn, "plugin:recipes-changed")).toEqual([
        { recipes: [globalRecipe], complete: false },
      ]);

      const undecided = fakeWebContents(42);
      await b.pushSnapshotTo(undecided as unknown as Electron.WebContents);
      expect(sentPayloads(undecided, "plugin:recipes-changed")).toEqual([
        { recipes: [], complete: false },
      ]);

      // An explicit null wins over the registry lookup: the project picker is
      // not a project, so "hidden in undecided projects" does not reach it.
      const picker = fakeWebContents(43);
      await b.pushSnapshotTo(picker as unknown as Electron.WebContents, null);
      expect(sentPayloads(picker, "plugin:recipes-changed")).toEqual([
        { recipes: [globalRecipe], complete: false },
      ]);
    });

    it("keeps a project-local plugin's recipes inside its own project", async () => {
      setPluginContributionScope(PROJECT_PLUGIN_A, VIS_PROJECT_A);
      const localRecipe = {
        id: "acme.local-a.build",
        origin: { kind: "plugin", pluginId: PROJECT_PLUGIN_A, contributionId: "build" },
      };
      contributionsMock.recipes = [globalRecipe, localRecipe];
      const wc = fakeWebContents(24);
      registryMock.getProjectForWebContents.mockReturnValue(VIS_PROJECT_B);

      await makeBroadcaster().pushSnapshotTo(wc as unknown as Electron.WebContents);

      expect(sentPayloads(wc, "plugin:recipes-changed")).toEqual([
        { recipes: [globalRecipe], complete: false },
      ]);
    });

    it("live-broadcasts a project plugin's recipes to its own project only, and withdraws them (#13796)", async () => {
      // No visibility override anywhere: ownership alone has to do the narrowing.
      setPluginContributionScope(PROJECT_PLUGIN_A, VIS_PROJECT_A);
      const localRecipe = {
        id: "acme.local-a.build",
        origin: { kind: "plugin", pluginId: PROJECT_PLUGIN_A, contributionId: "build" },
      };
      contributionsMock.recipes = [globalRecipe, localRecipe];
      const owner = fakeWebContents(51);
      const other = fakeWebContents(52);
      const unbound = fakeWebContents(53);
      registryMock.getRegisteredProjectViews.mockReturnValue([
        { webContents: owner, projectId: VIS_PROJECT_A },
        { webContents: other, projectId: VIS_PROJECT_B },
      ]);
      registryMock.getAllAppWebContents.mockReturnValue([owner, other, unbound]);
      const b = makeBroadcaster();
      const projectPushes = () =>
        ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((call) => [call[0], call[2]]);

      b.scheduleRecipesBroadcast(true);
      await flush();

      expect(projectPushes()).toEqual([
        [
          VIS_PROJECT_A,
          {
            name: "plugin:recipes-changed",
            payload: { recipes: [globalRecipe, localRecipe], complete: true },
          },
        ],
        [
          VIS_PROJECT_B,
          { name: "plugin:recipes-changed", payload: { recipes: [globalRecipe], complete: true } },
        ],
      ]);
      expect(sentPayloads(unbound, "plugin:recipes-changed")).toEqual([
        { recipes: [globalRecipe], complete: true },
      ]);

      // The plugin is switched off: its recipes leave the registry and the
      // owner's next snapshot is authoritative without them.
      ipcUtilsMock.broadcastToProjectRenderers.mockClear();
      contributionsMock.recipes = [globalRecipe];
      b.scheduleRecipesBroadcast(true);
      await flush();

      expect(projectPushes()[0]).toEqual([
        VIS_PROJECT_A,
        { name: "plugin:recipes-changed", payload: { recipes: [globalRecipe], complete: true } },
      ]);
    });
  });

  describe("file decorations (#13765)", () => {
    afterEach(() => {
      clearFileDecorationRegistry();
    });

    it("invalidates every declared decoration scope once, so each view re-pulls", () => {
      registerFileDecorationProviders(GLOBAL_PLUGIN, [
        { id: "badges", scopes: ["worktree-diff:*", "file-tree:*"] },
      ]);
      registerFileDecorationProviders(PROJECT_PLUGIN_A, [
        { id: "status", scopes: ["file-tree:*"] },
      ]);

      makeBroadcaster().broadcastVisibilityChanged();

      const invalidated = ipcUtilsMock.broadcastToRenderer.mock.calls
        .map((call) => call[1] as { name: string; payload: unknown })
        .filter((e) => e.name === "plugin:decorations-changed")
        .map((e) => e.payload);
      // Path-less: the hook re-pulls every visible path, and the pull — not
      // this broadcast — decides what the sender's project may see.
      expect(invalidated).toEqual([{ scope: "worktree-diff:*" }, { scope: "file-tree:*" }]);
    });

    function announcedScopes(): unknown[] {
      return ipcUtilsMock.broadcastToRenderer.mock.calls
        .map((call) => call[1] as { name: string; payload: unknown })
        .filter((e) => e.name === "plugin:decorations-changed")
        .map((e) => e.payload);
    }

    it("announces a tick's declared scopes once each, after the tick", async () => {
      const broadcaster = makeBroadcaster();
      broadcaster.scheduleDecorationScopesAnnouncement(["a:*", "b:*"]);
      broadcaster.scheduleDecorationScopesAnnouncement(["b:*", "c:*"]);
      expect(announcedScopes()).toEqual([]);

      await Promise.resolve();
      expect(announcedScopes()).toEqual([{ scope: "a:*" }, { scope: "b:*" }, { scope: "c:*" }]);
    });

    it("parks announcements while broadcasts are held", async () => {
      const broadcaster = makeBroadcaster();
      const release = broadcaster.holdBroadcasts();
      broadcaster.scheduleDecorationScopesAnnouncement(["a:*"]);
      broadcaster.scheduleDecorationScopesAnnouncement(["a:*", "b:*"]);
      await Promise.resolve();
      expect(announcedScopes()).toEqual([]);

      release();
      await Promise.resolve();
      expect(announcedScopes()).toEqual([{ scope: "a:*" }, { scope: "b:*" }]);
    });

    it("sends no invalidation when no plugin declares a decoration provider", () => {
      makeBroadcaster().broadcastVisibilityChanged();
      expect(
        ipcUtilsMock.broadcastToRenderer.mock.calls.some(
          (call) => (call[1] as { name: string }).name === "plugin:decorations-changed"
        )
      ).toBe(false);
    });
  });
});
