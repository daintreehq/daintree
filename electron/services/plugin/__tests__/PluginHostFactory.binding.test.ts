import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "path";

const ipcUtilsMock = vi.hoisted(() => ({
  broadcastToRenderer: vi.fn(),
  broadcastToProjectRenderers: vi.fn(),
  getProjectPushTargets: vi.fn((_projectId: string | null): unknown[] => []),
}));
const serviceRefsMock = vi.hoisted(() => ({
  getPtyClient: vi.fn((): unknown => null),
}));

vi.mock("electron", () => ({
  app: { getPath: vi.fn(() => "/tmp/daintree-test"), getVersion: vi.fn(() => "0.0.0") },
  clipboard: { readImage: vi.fn(), writeText: vi.fn(), readText: vi.fn() },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() },
  ipcMain: { on: vi.fn(), removeListener: vi.fn(), handle: vi.fn() },
}));
vi.mock("../../../ipc/utils.js", () => ({
  broadcastToRenderer: ipcUtilsMock.broadcastToRenderer,
  broadcastToProjectRenderers: ipcUtilsMock.broadcastToProjectRenderers,
  getProjectPushTargets: ipcUtilsMock.getProjectPushTargets,
}));
vi.mock("../../../window/serviceRefs.js", () => ({
  getPtyClient: serviceRefsMock.getPtyClient,
}));
vi.mock("../../forgeProviderRegistry.js", () => ({
  registerForgeProviderImpl: vi.fn(),
  unregisterForgeProviderImpl: vi.fn(),
}));
vi.mock("../../fileDecorationRegistry.js", () => ({
  registerFileDecorationProviderImpl: vi.fn(),
  unregisterFileDecorationProviderImpl: vi.fn(),
  scopeMatchesPattern: vi.fn((scope: string, pattern: string) => scope === pattern),
}));
vi.mock("../../PluginActionAuditService.js", () => ({
  getPluginActionAuditService: vi.fn(() => ({ append: vi.fn(), getRecords: vi.fn(() => []) })),
}));
const projectTargeting = vi.hoisted(() => ({
  hasGrant: vi.fn((_identity: unknown): boolean => false),
}));
vi.mock("../../plugin-capability/instances.js", () => ({
  getPluginCapabilityConsentService: vi.fn(() => ({ ensureAllowed: vi.fn(async () => undefined) })),
  getPluginCapabilityConsentStore: vi.fn(() => projectTargeting),
}));
vi.mock("../../forge/forgeCredentialUtils.js", () => ({
  buildStoredCredentials: vi.fn(() => null),
}));
const viewless = vi.hoisted(() => ({
  runViewlessAction: vi.fn(async (_request: unknown): Promise<unknown> => null),
}));
vi.mock("../../viewless/index.js", () => ({
  runViewlessAction: viewless.runViewlessAction,
}));
const presetGate = vi.hoisted(() => ({
  gatePluginPresetLaunch: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({
    kind: "pass",
  })),
}));
vi.mock("../pluginPresetLaunchGate.js", () => ({
  gatePluginPresetLaunch: presetGate.gatePluginPresetLaunch,
  createPluginPresetLaunchGateDeps: async () => ({}),
}));

import {
  createHost,
  type PluginHostFactoryDeps,
  type PluginWorktreeSnapshotFetchResult,
} from "../PluginHostFactory.js";
import { CHANNELS } from "../../../ipc/channels.js";
import { flushPluginPushes, resetPluginPushBatcherForTests } from "../pluginPushBatcher.js";
import { PLUGIN_PUSH_MAX_PAYLOAD_BYTES } from "../../../../shared/config/pluginBudgets.js";
import { events } from "../../events.js";
import { AppError } from "../../../utils/errorTypes.js";
import { UNBOUND_PLUGIN_HOST_BINDING } from "../../../../shared/types/plugin.js";
import type {
  PluginHostBinding,
  PluginTerminalInputEvent,
  PluginTerminalLifecycleEvent,
} from "../../../../shared/types/plugin.js";
import {
  isTerminalInputObserved,
  publishTerminalInput,
  type TerminalInputObservation,
} from "../../pty/terminalInputFeed.js";
import type { TerminalLifecycleObservation } from "../../../../shared/utils/pluginTerminalLifecycle.js";
import type { WorktreeSnapshot } from "../../../../shared/types/workspace-host.js";
import type { LoadedPlugin } from "../PluginServiceTypes.js";

const PLUGIN_ID = "acme";

/** An available, project-scoped read — the shape the factory deps now return. */
const okFetch = (
  snapshots: WorktreeSnapshot[],
  projectId = PROJECT_A
): PluginWorktreeSnapshotFetchResult => ({ status: "ok", projectId, snapshots });
const PROJECT_A = "project-a";
const ROOT_A = path.join(path.sep, "repos", "alpha");
const ROOT_B = path.join(path.sep, "repos", "beta");

const BOUND: PluginHostBinding = { projectId: PROJECT_A, projectRoot: ROOT_A };

function worktree(overrides: Partial<WorktreeSnapshot>): WorktreeSnapshot {
  return {
    id: "wt-1",
    path: path.join(ROOT_A, "main"),
    branch: "main",
    isCurrent: false,
    worktreeChanges: { changes: [] },
    ...overrides,
  } as unknown as WorktreeSnapshot;
}

function fakePlugin(): LoadedPlugin {
  return {
    // Builtin so the JIT capability-consent prompt is skipped in these tests.
    isBuiltin: true,
    manifest: {
      name: PLUGIN_ID,
      displayName: "Acme",
      capabilities: ["agent:input"],
      contributes: { forgeProviders: [], fileDecorationProviders: [] },
    },
  } as unknown as LoadedPlugin;
}

type WorktreeHandler = (payload?: { projectPath?: string }) => void;

interface Harness {
  deps: PluginHostFactoryDeps;
  plugins: Map<string, LoadedPlugin>;
  ambientFetch: ReturnType<typeof vi.fn>;
  projectFetch: ReturnType<typeof vi.fn>;
  recordPluginLog: ReturnType<typeof vi.fn>;
  sendDispatchToRenderer: ReturnType<typeof vi.fn>;
  sendActionsListToRenderer: ReturnType<typeof vi.fn>;
  sendActionsGetToRenderer: ReturnType<typeof vi.fn>;
  requestPrompt: ReturnType<typeof vi.fn>;
  sendAgentsListWithProject: ReturnType<typeof vi.fn>;
  handlers: Map<string, WorktreeHandler[]>;
  /** Project id → worktree id → custom title, as main's store holds them. */
  titles: Map<string, Record<string, string>>;
  titleListeners: Set<(projectId: string) => void>;
}

function makeHarness(): Harness {
  const plugins = new Map<string, LoadedPlugin>([[PLUGIN_ID, fakePlugin()]]);
  const handlers = new Map<string, WorktreeHandler[]>();
  const titles = new Map<string, Record<string, string>>();
  const titleListeners = new Set<(projectId: string) => void>();

  const ambientFetch = vi.fn(async (): Promise<PluginWorktreeSnapshotFetchResult> => okFetch([]));
  const projectFetch = vi.fn(async (): Promise<PluginWorktreeSnapshotFetchResult> => okFetch([]));
  const recordPluginLog = vi.fn();
  const sendDispatchToRenderer = vi.fn(async () => ({ ok: true, data: undefined }));
  const sendActionsListToRenderer = vi.fn(async () => []);
  const sendActionsGetToRenderer = vi.fn(async () => null);
  const requestPrompt = vi.fn(async () => undefined);
  const sendAgentsListWithProject = vi.fn(async (projectId?: string | null) => ({
    projectId: projectId ?? null,
    agents: [] as Array<{ terminalId: string }>,
  }));

  const deps = {
    plugins,
    pluginEventCleanups: new Map(),
    pluginActions: new Map(),
    pluginActionHandlers: new Map(),
    pluginActionOwners: new Map(),
    actionValidators: new Map(),
    pluginBadges: new Map(),
    pluginToolbarBadges: new Map(),
    emitToolbarBadges: () => {},
    pluginToolbarStates: new Map(),
    emitToolbarStates: () => {},
    pluginWorktreeCardStatuses: new Map(),
    emitWorktreeCardStatuses: () => {},
    worktreeCardStatusGeneration: () => 0,
    pluginWorktreeReviewChecks: new Map(),
    emitWorktreeReviewChecks: () => {},
    worktreeReviewChecksGeneration: () => 0,
    worktreeCardTargetRevision: () => 0,
    isWorktreeCardTargetRetired: () => false,
    pluginTerminalStatuses: new Map(),
    emitTerminalStatuses: () => {},
    terminalStatusGeneration: () => 0,
    terminalStatusCloseRevision: () => 0,
    isTerminalStatusProjectClosed: () => false,
    pluginPanelMenus: new Map(),
    pluginFsWatchers: new Map(),
    broadcaster: { schedulePluginActionsBroadcast: vi.fn() },
    panelLifecycleBroker: { subscribe: vi.fn(() => () => {}) },
    dispatcher: {
      sendAgentsListWithProject,
      sendDispatchToRenderer,
      sendActionsListToRenderer,
      sendActionsGetToRenderer,
    },
    promptDispatcher: { requestPrompt },
    settings: {},
    storage: {},
    getHostGitFactory: () => undefined,
    getProcessManager: vi.fn(),
    declaredCapabilities: () => new Set(["agent:input", "agent:read"]),
    fetchWorktreeSnapshotsResult: ambientFetch,
    fetchWorktreeSnapshotsForProjectResult: projectFetch,
    recordPluginLog,
    serializePluginBadges: () => ({}),
    serializePluginPanelMenus: () => ({}),
    pluginDisplayName: (id: string) => id,
    pluginDataDir: () => path.join(path.sep, "tmp", "data"),
    isPathUnder: () => false,
    expandAllowedPathEntries: async () => [],
    subscribeWorktreeEvent: vi.fn((_pluginId: string, event: string, handler: WorktreeHandler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    }),
    getWorktreeCustomTitles: (projectId: string) => titles.get(projectId) ?? {},
    subscribeWorktreeCustomTitles: (listener: (projectId: string) => void) => {
      titleListeners.add(listener);
      return () => titleListeners.delete(listener);
    },
    registerHandler: vi.fn(),
    validateAndBuildActionDescriptor: vi.fn(),
    safeAppendAudit: vi.fn(),
    safeArgsHash: () => "",
    pluginNotificationsBlocked: async () => false,
  } as unknown as PluginHostFactoryDeps;

  return {
    deps,
    plugins,
    ambientFetch,
    projectFetch,
    recordPluginLog,
    sendDispatchToRenderer,
    sendActionsListToRenderer,
    sendActionsGetToRenderer,
    requestPrompt,
    sendAgentsListWithProject,
    handlers,
    titles,
    titleListeners,
  };
}

function emit(h: Harness, event: string, payload?: { projectPath?: string }): void {
  for (const handler of h.handlers.get(event) ?? []) handler(payload);
}

function renameIn(h: Harness, projectId: string, worktreeId: string, title: string | null): void {
  const next = { ...(h.titles.get(projectId) ?? {}) };
  if (title === null) delete next[worktreeId];
  else next[worktreeId] = title;
  h.titles.set(projectId, next);
  for (const listener of [...h.titleListeners]) listener(projectId);
}

/**
 * Flush the microtask queue so a subscription's async re-fetch settles. The
 * worktree subscriptions serialise their fetches on a promise chain, which
 * costs a few more hops than a bare fetch.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  serviceRefsMock.getPtyClient.mockReturnValue(null);
});

describe("createHost worktree surfaces", () => {
  it("reads the bound project's worktrees, never the focus-resolved set", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(
      okFetch([worktree({ id: "wt-a", isCurrent: true, path: path.join(ROOT_A, "feature") })])
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect((await host.getActiveWorktree())?.id).toBe("wt-a");
    expect((await host.getWorktrees()).map((w) => w.id)).toEqual(["wt-a"]);
    expect(await host.getWorktreeStatus(path.join(ROOT_A, "feature"))).not.toBeNull();

    expect(h.ambientFetch).not.toHaveBeenCalled();
    expect(h.projectFetch).toHaveBeenCalledWith(PROJECT_A, ROOT_A);
  });

  it("leaves the unbound path on the ambient read", async () => {
    const h = makeHarness();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-focus", isCurrent: true })]));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    expect((await host.getActiveWorktree())?.id).toBe("wt-focus");
    expect(h.projectFetch).not.toHaveBeenCalled();
    expect(h.ambientFetch).toHaveBeenCalled();
  });

  it("fails closed rather than widening when a binding has no root", async () => {
    const h = makeHarness();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-focus", isCurrent: true })]));
    const { host } = createHost(h.deps, PLUGIN_ID, { projectId: PROJECT_A, projectRoot: null });

    expect(await host.getActiveWorktree()).toBeNull();
    expect(await host.getWorktrees()).toEqual([]);
    expect(h.ambientFetch).not.toHaveBeenCalled();
    expect(h.projectFetch).not.toHaveBeenCalled();
  });

  it("degrades every worktree surface once the bound project is gone", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue({ status: "unavailable", reason: "project-unavailable" });
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getActiveWorktree()).toBeNull();
    expect(await host.getWorktrees()).toEqual([]);
    expect(await host.getWorktreeStatus(path.join(ROOT_A, "feature"))).toBeNull();
    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "project-unavailable",
    });
  });

  it("names the project a successful read describes", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a", isCurrent: true })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: PROJECT_A,
      worktrees: [expect.objectContaining({ id: "wt-a" })],
    });
  });

  it("reports an authoritative empty project, not an unavailable one", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    // The distinction #12174 exists for: this project really has no worktrees,
    // and says so, while the legacy surface still answers the ambiguous [].
    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: PROJECT_A,
      worktrees: [],
    });
    expect(await host.getWorktrees()).toEqual([]);
    expect(await host.getActiveWorktree()).toBeNull();
  });

  it("reports project-unavailable for a rootless binding without reading anything", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, { projectId: PROJECT_A, projectRoot: null });

    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "project-unavailable",
    });
    expect(h.ambientFetch).not.toHaveBeenCalled();
    expect(h.projectFetch).not.toHaveBeenCalled();
  });

  it("reports plugin-unloaded before it reads anything", async () => {
    const h = makeHarness();
    h.plugins.delete(PLUGIN_ID);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "plugin-unloaded",
    });
    expect(h.projectFetch).not.toHaveBeenCalled();
  });

  it("discards snapshots that arrive after the plugin unloaded", async () => {
    const h = makeHarness();
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValue(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const pending = host.getWorktreesResult();
    h.plugins.delete(PLUGIN_ID);
    release(okFetch([worktree({ id: "wt-a", isCurrent: true })]));

    expect(await pending).toEqual({ status: "unavailable", reason: "plugin-unloaded" });
  });

  it("refuses a successful read that names another project", async () => {
    const h = makeHarness();
    // The confused deputy arriving through the new shape: a dependency that
    // answered for B must not be relabelled as A's.
    h.projectFetch.mockResolvedValue(
      okFetch([worktree({ id: "wt-b", isCurrent: true })], "project-b")
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "project-unavailable",
    });
    expect(await host.getWorktrees()).toEqual([]);
  });

  it("keeps a foreign-project answer out of getWorktreeStatus, not just the getters", async () => {
    const h = makeHarness();
    // The refusal lives in the shared fetch, so every surface downstream of it
    // fails closed — a getter-only guard would let B's status through here.
    const foreign = path.join(ROOT_B, "feature");
    h.projectFetch.mockResolvedValue(
      okFetch([worktree({ id: "wt-b", isCurrent: true, path: foreign })], "project-b")
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreeStatus(foreign)).toBeNull();
    expect(await host.getActiveWorktree()).toBeNull();
    expect(await host.getWorktrees()).toEqual([]);
  });

  it("treats a same-id reload as unloaded, not as the same plugin", async () => {
    const h = makeHarness();
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValue(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const pending = host.getWorktreesResult();
    // Identity, not membership: the id is still in the map, but it now names a
    // different instance, so this host's read belongs to the previous one.
    h.plugins.set(PLUGIN_ID, fakePlugin());
    release(okFetch([worktree({ id: "wt-a", isCurrent: true })]));

    expect(await pending).toEqual({ status: "unavailable", reason: "plugin-unloaded" });
  });

  it("answers fetch-failed rather than rejecting when the read throws", async () => {
    const h = makeHarness();
    h.projectFetch.mockRejectedValue(new Error("dependency blew up"));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "fetch-failed",
    });
    expect(await host.getWorktrees()).toEqual([]);
  });

  it("answers fetch-failed when projecting a malformed snapshot throws", async () => {
    const h = makeHarness();
    // `worktreeChanges` present but with no `changes` array — toPluginWorktree
    // Snapshot iterates it and throws. The projection sits inside the boundary,
    // so this is data, not a rejection into whatever timer called it.
    h.projectFetch.mockResolvedValue(
      okFetch([
        {
          ...worktree({ id: "wt-a", isCurrent: true }),
          worktreeChanges: {} as never,
        },
      ])
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "fetch-failed",
    });
    expect(await host.getWorktrees()).toEqual([]);
    expect(await host.getActiveWorktree()).toBeNull();
  });

  it("names the focus-resolved project on the unbound path", async () => {
    const h = makeHarness();
    // Mid-switch the focused view can still be the outgoing project's, so an
    // unbound host is told which project its populated list actually belongs to.
    h.ambientFetch.mockResolvedValue(
      okFetch([worktree({ id: "wt-outgoing", isCurrent: true })], "project-outgoing")
    );
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: "project-outgoing",
      worktrees: [expect.objectContaining({ id: "wt-outgoing" })],
    });
  });
});

describe("createHost worktree subscriptions", () => {
  it("fires onDidChangeActiveWorktree only for the bound project", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a", isCurrent: true })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeActiveWorktree(callback, { debounceMs: 0 });

    emit(h, "worktree-activated", { projectPath: ROOT_B });
    await flush();
    expect(callback).not.toHaveBeenCalled();

    emit(h, "worktree-activated", { projectPath: ROOT_A });
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]?.id).toBe("wt-a");
  });

  it("fires onDidChangeWorktrees only for the bound project", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    emit(h, "worktree-update", { projectPath: ROOT_B });
    emit(h, "worktree-removed", { projectPath: ROOT_B });
    await flush();
    expect(callback).not.toHaveBeenCalled();

    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("keeps an unbound subscription firing for every project", async () => {
    const h = makeHarness();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-focus" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    emit(h, "worktree-update", { projectPath: ROOT_B });
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
  });
});

describe("createHost custom worktree titles (#14022)", () => {
  it("projects the bound project's title on every worktree surface", async () => {
    const h = makeHarness();
    h.titles.set(PROJECT_A, { "wt-a": "Release prep" });
    h.titles.set("project-b", { "wt-b": "Not this one" });
    h.projectFetch.mockResolvedValue(
      okFetch([worktree({ id: "wt-a", isCurrent: true }), worktree({ id: "wt-b" })])
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect((await host.getWorktrees()).map((w) => [w.id, w.customTitle])).toEqual([
      ["wt-a", "Release prep"],
      ["wt-b", null],
    ]);
    expect((await host.getActiveWorktree())?.customTitle).toBe("Release prep");

    const active = vi.fn();
    await host.onDidChangeActiveWorktree(active, { debounceMs: 0 });
    emit(h, "worktree-activated", { projectPath: ROOT_A });
    await flush();
    expect(active.mock.calls[0][0]?.customTitle).toBe("Release prep");
  });

  it("keys an unbound host's titles by the project its read landed on", async () => {
    const h = makeHarness();
    h.titles.set(PROJECT_A, { "wt-focus": "Focused title" });
    h.titles.set("project-b", { "wt-focus": "Other project's title" });
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-focus", isCurrent: true })]));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    expect((await host.getActiveWorktree())?.customTitle).toBe("Focused title");
  });

  it("reports a rename in its own project as a changed worktree", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    renameIn(h, PROJECT_A, "wt-a", "Release prep");
    await flush();
    renameIn(h, PROJECT_A, "wt-a", null);
    await flush();

    expect(callback).toHaveBeenCalledTimes(3);
    expect(callback.mock.calls[1][0][0].customTitle).toBe("Release prep");
    expect(callback.mock.calls[1][1].changed).toEqual(["wt-a"]);
    expect(callback.mock.calls[2][0][0].customTitle).toBeNull();
    expect(callback.mock.calls[2][1].changed).toEqual(["wt-a"]);
  });

  it("does not wake a bound host for another project's rename", async () => {
    const h = makeHarness();
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    renameIn(h, "project-b", "wt-b", "Elsewhere");
    await flush();
    expect(callback).not.toHaveBeenCalled();
    expect(h.projectFetch).not.toHaveBeenCalled();
  });

  it("drops the title listener when the subscription is disposed", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const dispose = await host.onDidChangeWorktrees(vi.fn(), { debounceMs: 0 });
    expect(h.titleListeners.size).toBe(1);

    dispose();
    expect(h.titleListeners.size).toBe(0);
  });
});

describe("createHost debounced onDidChangeWorktrees", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces a burst into one trailing callback", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 300 });

    for (let i = 0; i < 5; i++) {
      emit(h, "worktree-update", { projectPath: ROOT_A });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(callback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(h.ambientFetch).toHaveBeenCalledTimes(1);
  });

  it("still fires by the burst deadline while updates never go quiet", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const start = performance.now();
    const firedAt: number[] = [];
    await host.onDidChangeWorktrees(() => firedAt.push(performance.now() - start), {
      debounceMs: 300,
    });

    // 3 s of updates every 20 ms: a pure trailing debounce would never fire.
    for (let i = 0; i < 150; i++) {
      emit(h, "worktree-update", { projectPath: ROOT_A });
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(firedAt).toEqual([1_200, 2_400]);

    // The last burst started at 2400 ms; once quiet it trails the final event.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(firedAt).toEqual([1_200, 2_400, 3_280]);
  });

  it("keeps the burst deadline when the wall clock jumps backwards", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 300 });

    for (let i = 0; i < 60; i++) {
      emit(h, "worktree-update", { projectPath: ROOT_A });
      if (i === 10) vi.setSystemTime(Date.now() - 60_000);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("does not fetch for a burst disposed before it fires", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    const dispose = await host.onDidChangeWorktrees(callback, { debounceMs: 300 });

    emit(h, "worktree-update", { projectPath: ROOT_A });
    emit(h, "worktree-removed", { projectPath: ROOT_A });
    dispose();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.ambientFetch).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });
});

describe("createHost renderer pushes", () => {
  beforeEach(() => resetPluginPushBatcherForTests());

  it("routes toast, broadcast and panel posts to the bound project's views", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.showToast({ message: "hi", type: "info" });
    await host.broadcastToRenderer("ping", { a: 1 });
    await host.postToPanel("stream", { b: 2 }, "panel-1");
    flushPluginPushes();

    expect(ipcUtilsMock.broadcastToRenderer).not.toHaveBeenCalled();
    const targets = ipcUtilsMock.broadcastToProjectRenderers.mock.calls.map((c) => c[0]);
    expect(targets).toEqual([PROJECT_A]);
    expect(ipcUtilsMock.broadcastToProjectRenderers.mock.calls[0][1]).toBe(
      CHANNELS.NOTIFICATION_SHOW_TOAST
    );
    // Plugin pushes resolve their renderers through the batcher at flush time,
    // same scope, once per flush.
    const pushScopes = ipcUtilsMock.getProjectPushTargets.mock.calls.map((c) => c[0]);
    expect(pushScopes).toEqual([PROJECT_A]);
  });

  it("still broadcasts app-wide when unbound", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.showToast({ message: "hi", type: "info" });
    await host.broadcastToRenderer("ping", { a: 1 });
    flushPluginPushes();

    expect(ipcUtilsMock.broadcastToProjectRenderers).not.toHaveBeenCalled();
    expect(ipcUtilsMock.broadcastToRenderer).toHaveBeenCalledTimes(1);
    expect(ipcUtilsMock.getProjectPushTargets.mock.calls.map((c) => c[0])).toEqual([null]);
  });
});

describe("createHost dispatch, catalog and prompts", () => {
  it("hands the bound project id to every renderer round-trip", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.dispatch("terminal.focus");
    await host.actions.list();
    await host.actions.get("terminal.focus");
    await host.showInputBox({ title: "name" });
    await host.showConfirm({ title: "sure?" });

    // The plugin's identity travels too: in Host mode it decides which
    // frontend (possibly on another machine) the round-trip reaches.
    expect(h.sendDispatchToRenderer).toHaveBeenCalledWith(
      "terminal.focus",
      undefined,
      PROJECT_A,
      PLUGIN_ID
    );
    expect(h.sendActionsListToRenderer).toHaveBeenCalledWith(PROJECT_A, PLUGIN_ID);
    expect(h.sendActionsGetToRenderer).toHaveBeenCalledWith("terminal.focus", PROJECT_A, PLUGIN_ID);
    for (const call of h.requestPrompt.mock.calls) expect(call[2]).toBe(PROJECT_A);
  });

  it("asks about a named preset before dispatching and carries the approval beside it (#16324)", async () => {
    const h = makeHarness();
    const approval = {
      agentId: "claude",
      presetId: "zai",
      source: "custom",
      content: "[1]",
      fallbacks: [],
    };
    let answer!: (value: unknown) => void;
    presetGate.gatePluginPresetLaunch.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    // The loaded plugin carries its binding, as ensureCapabilityConsent reads it.
    const plugin = fakePlugin();
    h.plugins.set(PLUGIN_ID, {
      ...plugin,
      manifest: { ...plugin.manifest, capabilities: ["agent:launch-preset"] },
      binding: BOUND,
    } as LoadedPlugin);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const args = { agentId: "claude", presetId: "zai", prompt: "Plan it" };

    const pending = host.dispatch("agent.launch", args);
    await vi.waitFor(() => expect(presetGate.gatePluginPresetLaunch).toHaveBeenCalled());
    // Nothing reaches the renderer while the person is still being asked.
    expect(h.sendDispatchToRenderer).not.toHaveBeenCalled();
    answer({ kind: "approved", approval });
    await pending;

    const [caller, actionId, gatedArgs, projectId] =
      presetGate.gatePluginPresetLaunch.mock.calls[0]!;
    // Scope and identity come from the plugin's own binding, never its arguments.
    expect(caller).toEqual({
      pluginId: PLUGIN_ID,
      displayName: "Acme",
      declaredCapabilities: ["agent:launch-preset"],
      scopeKey: PROJECT_A,
    });
    expect([actionId, gatedArgs, projectId]).toEqual(["agent.launch", args, PROJECT_A]);
    expect(h.sendDispatchToRenderer).toHaveBeenCalledExactlyOnceWith(
      "agent.launch",
      args,
      PROJECT_A,
      PLUGIN_ID,
      approval
    );
  });

  it("answers a refused preset launch without reaching the renderer (#16324)", async () => {
    const h = makeHarness();
    const refusal = { ok: false, error: { code: "VALIDATION_ERROR", message: "no such preset" } };
    presetGate.gatePluginPresetLaunch.mockResolvedValueOnce({ kind: "refused", result: refusal });
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(
      host.dispatch("agent.launch", { agentId: "claude", presetId: "gone" })
    ).resolves.toEqual(refusal);
    expect(h.sendDispatchToRenderer).not.toHaveBeenCalled();
  });

  it("never consults the preset gate for a launch that names no preset", async () => {
    const h = makeHarness();
    presetGate.gatePluginPresetLaunch.mockClear();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    await host.dispatch("agent.launch", { agentId: "claude", prompt: "hi" });
    expect(presetGate.gatePluginPresetLaunch).not.toHaveBeenCalled();
  });

  it("forwards each prompt's cancellation signal to the dispatcher (#12279)", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const controller = new AbortController();

    await host.showQuickPick([{ id: "a", label: "A" }], {}, { signal: controller.signal });
    await host.showInputBox({ title: "name" }, { signal: controller.signal });
    await host.showConfirm({ title: "sure?" }, { signal: controller.signal });

    // This is the link that ties a prompt to the lifetime of whatever asked for
    // it — without it the dev worker's retired generation cannot dismiss its own
    // question, and the signal is silently dropped at the factory boundary.
    expect(h.requestPrompt.mock.calls).toHaveLength(3);
    for (const call of h.requestPrompt.mock.calls) {
      expect(call[3]).toBe(controller.signal);
      // The binding must survive alongside the new trailing argument.
      expect(call[2]).toBe(PROJECT_A);
    }
  });

  it("meters each dialog prompt from open to settle, so invokes can leave out user waits", async () => {
    const h = makeHarness();
    const events: string[] = [];
    let answer: (value: unknown) => void = () => {};
    h.requestPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          events.push("requested");
          answer = resolve;
        })
    );
    const trackPromptWait = vi.fn((pluginId: string) => {
      events.push(`open:${pluginId}`);
      return () => events.push("closed");
    });
    const { host } = createHost({ ...h.deps, trackPromptWait }, PLUGIN_ID, BOUND);

    const pending = host.showConfirm({ title: "sure?" });
    await flush();
    expect(events).toEqual([`open:${PLUGIN_ID}`, "requested"]);
    answer(true);
    await expect(pending).resolves.toBe(true);
    expect(events).toEqual([`open:${PLUGIN_ID}`, "requested", "closed"]);

    await host.showQuickPick([{ id: "a", label: "A" }]);
    await host.showInputBox({ title: "name" });
    expect(trackPromptWait).toHaveBeenCalledTimes(3);
  });

  it("passes null through when unbound so the dispatchers stay ambient", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.dispatch("terminal.focus");
    await host.actions.list();
    await host.showInputBox({ title: "name" });

    expect(h.sendDispatchToRenderer).toHaveBeenCalledWith(
      "terminal.focus",
      undefined,
      null,
      PLUGIN_ID
    );
    expect(h.sendActionsListToRenderer).toHaveBeenCalledWith(null, PLUGIN_ID);
    expect(h.requestPrompt.mock.calls[0][2]).toBeNull();
  });

  it("keeps the catalog's never-throws contract when the bound view is gone", async () => {
    const h = makeHarness();
    const unavailable = new AppError({
      code: "PROJECT_VIEW_UNAVAILABLE",
      message: "no live renderer",
    });
    h.sendActionsListToRenderer.mockRejectedValue(unavailable);
    h.sendActionsGetToRenderer.mockRejectedValue(unavailable);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(await host.actions.list()).toEqual([]);
    expect(await host.actions.get("terminal.focus")).toBeNull();
    expect(await host.actions.canDispatch("terminal.focus")).toBe("restricted");
  });

  it("still surfaces an unrelated catalog failure", async () => {
    const h = makeHarness();
    h.sendActionsListToRenderer.mockRejectedValue(new Error("boom"));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.actions.list()).rejects.toThrow("boom");
  });

  it("propagates a bound dispatch rejection rather than retargeting", async () => {
    const h = makeHarness();
    h.sendDispatchToRenderer.mockRejectedValue(
      new AppError({ code: "PROJECT_VIEW_UNAVAILABLE", message: "no live renderer" })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.dispatch("terminal.focus")).rejects.toMatchObject({
      code: "PROJECT_VIEW_UNAVAILABLE",
    });
  });
});

describe("createHost dispatch with an explicit project (#13119)", () => {
  function unboundWithTargeting(h: Harness, granted: boolean) {
    h.deps.declaredCapabilities = () => new Set(["project:dispatch"]);
    projectTargeting.hasGrant.mockReturnValue(granted);
    return createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING).host;
  }

  beforeEach(() => {
    projectTargeting.hasGrant.mockReset();
    projectTargeting.hasGrant.mockReturnValue(false);
  });

  it("routes a granted unbound dispatch to the named project and audits it", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, true);

    await expect(
      host.dispatch("agent.launch", { agentId: "claude" }, { projectId: PROJECT_A })
    ).resolves.toEqual({ ok: true, data: undefined });

    expect(h.sendDispatchToRenderer).toHaveBeenCalledWith(
      "agent.launch",
      { agentId: "claude" },
      PROJECT_A,
      PLUGIN_ID
    );
    expect(projectTargeting.hasGrant).toHaveBeenCalledWith({
      pluginId: PLUGIN_ID,
      capability: "project:dispatch",
      scopeKey: "global",
    });
    expect(h.deps.safeAppendAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: PLUGIN_ID,
        actionId: `dispatch:${PROJECT_A}:agent.launch`,
        channel: "plugin:dispatch-targeted",
        result: "success",
      })
    );
  });

  it("audits a refused action and a missing view as failures", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, true);

    h.sendDispatchToRenderer.mockResolvedValueOnce({
      ok: false,
      error: { code: "RESTRICTED", message: "no" },
    });
    await host.dispatch("app.quit", undefined, { projectId: PROJECT_A });
    h.sendDispatchToRenderer.mockRejectedValueOnce(
      new AppError({ code: "PROJECT_VIEW_UNAVAILABLE", message: "no live renderer" })
    );
    await expect(
      host.dispatch("terminal.focus", undefined, { projectId: PROJECT_A })
    ).rejects.toMatchObject({ code: "PROJECT_VIEW_UNAVAILABLE" });

    const records = vi.mocked(h.deps.safeAppendAudit).mock.calls.map((c) => c[0]);
    expect(records).toEqual([
      expect.objectContaining({ result: "error", errorMessage: "RESTRICTED" }),
      expect.objectContaining({ result: "error", errorMessage: "PROJECT_VIEW_UNAVAILABLE" }),
    ]);
  });

  describe("terminal.close for a project with no live view (#13507)", () => {
    const noView = () =>
      new AppError({ code: "PROJECT_VIEW_UNAVAILABLE", message: "no live renderer" });

    beforeEach(() => {
      viewless.runViewlessAction.mockReset();
      viewless.runViewlessAction.mockResolvedValue(null);
    });

    it("closes in main and audits the outcome", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      h.sendDispatchToRenderer.mockRejectedValueOnce(noView());
      viewless.runViewlessAction.mockResolvedValueOnce({
        ok: true,
        result: { closedIds: ["t-1"] },
      });

      await expect(
        host.dispatch("terminal.close", { terminalId: "t-1" }, { projectId: PROJECT_A })
      ).resolves.toEqual({ ok: true, result: { closedIds: ["t-1"] } });

      expect(viewless.runViewlessAction).toHaveBeenCalledWith({
        workspaceId: PROJECT_A,
        actionId: "terminal.close",
        args: { terminalId: "t-1" },
        confirmed: false,
      });
      expect(h.deps.safeAppendAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          actionId: `dispatch:${PROJECT_A}:terminal.close`,
          channel: "plugin:dispatch-targeted",
          result: "success",
        })
      );
    });

    it("hands main only the terminal id, so a stray field cannot ask for a confirmation", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      h.sendDispatchToRenderer.mockRejectedValueOnce(noView());
      viewless.runViewlessAction.mockResolvedValueOnce({ ok: true, result: { closedIds: [] } });

      await host.dispatch(
        "terminal.close",
        { terminalId: "t-1", recipeId: "r-1" },
        { projectId: PROJECT_A }
      );

      expect(viewless.runViewlessAction).toHaveBeenCalledWith(
        expect.objectContaining({ args: { terminalId: "t-1" } })
      );
      expect(h.deps.safeAppendAudit).toHaveBeenCalledTimes(1);
    });

    it("gives a terminal in another project the uniform miss", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      h.sendDispatchToRenderer.mockRejectedValueOnce(noView());
      viewless.runViewlessAction.mockResolvedValueOnce({
        ok: false,
        error: {
          code: "TERMINAL_IN_OTHER_PROJECT",
          message: "elsewhere",
          details: { actionId: "terminal.close", terminalId: "t-9" },
        },
      });

      const result = await host.dispatch(
        "terminal.close",
        { terminalId: "t-9" },
        { projectId: PROJECT_A }
      );

      expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
      expect(result.ok ? undefined : result.error).not.toHaveProperty("details");
      expect(h.deps.safeAppendAudit).toHaveBeenCalledWith(
        expect.objectContaining({ result: "error", errorMessage: "EXECUTION_ERROR" })
      );
    });

    it("keeps the original rejection when main cannot act for the project", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      const original = noView();
      h.sendDispatchToRenderer.mockRejectedValueOnce(original);

      await expect(
        host.dispatch("terminal.close", { terminalId: "t-1" }, { projectId: PROJECT_A })
      ).rejects.toBe(original);
      expect(h.deps.safeAppendAudit).toHaveBeenCalledWith(
        expect.objectContaining({ result: "error", errorMessage: "PROJECT_VIEW_UNAVAILABLE" })
      );
    });

    it("never runs any other action in main", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      h.sendDispatchToRenderer.mockRejectedValueOnce(noView());

      await expect(
        host.dispatch("terminal.sendKeys", { terminalId: "t-1" }, { projectId: PROJECT_A })
      ).rejects.toMatchObject({ code: "PROJECT_VIEW_UNAVAILABLE" });
      expect(viewless.runViewlessAction).not.toHaveBeenCalled();
    });

    it("leaves a bound plugin's own-project close to its view", async () => {
      const h = makeHarness();
      h.sendDispatchToRenderer.mockRejectedValue(noView());
      const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

      await expect(host.dispatch("terminal.close", { terminalId: "t-1" })).rejects.toMatchObject({
        code: "PROJECT_VIEW_UNAVAILABLE",
      });
      expect(viewless.runViewlessAction).not.toHaveBeenCalled();
    });

    it("does not reach main for a failure other than a missing view", async () => {
      const h = makeHarness();
      const host = unboundWithTargeting(h, true);
      h.sendDispatchToRenderer.mockRejectedValueOnce(new Error("boom"));

      await expect(
        host.dispatch("terminal.close", { terminalId: "t-1" }, { projectId: PROJECT_A })
      ).rejects.toThrow("boom");
      expect(viewless.runViewlessAction).not.toHaveBeenCalled();
    });
  });

  it("refuses without the switch, before any round-trip and without an audit", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, false);

    await expect(
      host.dispatch("terminal.focus", undefined, { projectId: PROJECT_A })
    ).rejects.toThrow(/PERMISSION_REQUIRED: .*"Allow project targeting"/);
    expect(h.sendDispatchToRenderer).not.toHaveBeenCalled();
    expect(h.deps.safeAppendAudit).not.toHaveBeenCalled();
  });

  it("keeps ambient routing, with no grant lookup, when options carry no project", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, false);

    await host.dispatch("terminal.focus", undefined, {});
    await host.dispatch("terminal.focus", undefined, undefined);

    expect(h.sendDispatchToRenderer).toHaveBeenNthCalledWith(
      1,
      "terminal.focus",
      undefined,
      null,
      PLUGIN_ID
    );
    expect(h.sendDispatchToRenderer).toHaveBeenNthCalledWith(
      2,
      "terminal.focus",
      undefined,
      null,
      PLUGIN_ID
    );
    expect(projectTargeting.hasGrant).not.toHaveBeenCalled();
  });

  it("rejects malformed options instead of falling back to the focused project", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, true);
    const dispatch = host.dispatch as (a: string, b: unknown, c: unknown) => Promise<unknown>;

    await expect(dispatch("terminal.focus", undefined, "project-a")).rejects.toThrow(
      /options must be an object/
    );
    await expect(dispatch("terminal.focus", undefined, { projectId: 42 })).rejects.toThrow(
      /options\.projectId must be a non-empty string/
    );
    await expect(dispatch("terminal.focus", undefined, { projectId: "  " })).rejects.toThrow(
      /options\.projectId must be a non-empty string/
    );
    expect(h.sendDispatchToRenderer).not.toHaveBeenCalled();
  });

  it("lets a bound host name its own project and refuses any other before the grant", async () => {
    const h = makeHarness();
    projectTargeting.hasGrant.mockReturnValue(true);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.dispatch("terminal.focus", undefined, { projectId: PROJECT_A });
    expect(h.sendDispatchToRenderer).toHaveBeenCalledWith(
      "terminal.focus",
      undefined,
      PROJECT_A,
      PLUGIN_ID
    );

    await expect(
      host.dispatch("terminal.focus", undefined, { projectId: "project-other" })
    ).rejects.toThrow(/PERMISSION_REQUIRED: .*bound to its own project/);
    expect(h.sendDispatchToRenderer).toHaveBeenCalledTimes(1);
    expect(projectTargeting.hasGrant).not.toHaveBeenCalled();
  });

  it("returns PLUGIN_UNLOADED before validating options once the plugin is gone", async () => {
    const h = makeHarness();
    const host = unboundWithTargeting(h, true);
    h.plugins.delete(PLUGIN_ID);

    await expect(
      host.dispatch("terminal.focus", undefined, { projectId: PROJECT_A })
    ).resolves.toMatchObject({ ok: false, error: { code: "PLUGIN_UNLOADED" } });
    expect(h.sendDispatchToRenderer).not.toHaveBeenCalled();
  });
});

describe("createHost sendToActiveAgent", () => {
  function installPty(terminals: Array<Record<string, unknown>>, activeProjectId: string | null) {
    const client = {
      getAllTerminalsAsync: vi.fn(async () => terminals),
      getActiveProjectId: vi.fn(() => activeProjectId),
      stage: vi.fn(),
      submit: vi.fn(),
    };
    serviceRefsMock.getPtyClient.mockReturnValue(client);
    return client;
  }

  const agentTerminal = (id: string, projectId: string) => ({
    id,
    projectId,
    launchAgentId: "claude",
    hasPty: true,
    agentState: "waiting",
    activityTier: "active",
    lastOutputTime: 1,
  });

  it("reaches only the bound project's agent", async () => {
    const h = makeHarness();
    const pty = installPty(
      [agentTerminal("term-b", "project-b"), agentTerminal("term-a", PROJECT_A)],
      "project-b"
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.sendToActiveAgent("hello");

    expect(pty.stage).toHaveBeenCalledWith("term-a", "hello", {
      source: "plugin",
      principal: "acme",
    });
    expect(pty.getActiveProjectId).not.toHaveBeenCalled();
  });

  it("no-ops with a warning when the bound project has no agent", async () => {
    const h = makeHarness();
    const pty = installPty([agentTerminal("term-b", "project-b")], "project-b");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.sendToActiveAgent("hello")).resolves.toBeUndefined();

    expect(pty.stage).not.toHaveBeenCalled();
    expect(pty.submit).not.toHaveBeenCalled();
    expect(h.recordPluginLog).toHaveBeenCalledWith(
      expect.anything(),
      PLUGIN_ID,
      "warn",
      expect.stringContaining("no agent terminal")
    );
  });

  it("still throws NO_ACTIVE_AGENT for an unbound host with no agent", async () => {
    const h = makeHarness();
    installPty([], null);
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await expect(host.sendToActiveAgent("hello")).rejects.toThrow("NO_ACTIVE_AGENT");
  });

  it("keeps the unbound host on the pty host's focused project", async () => {
    const h = makeHarness();
    const pty = installPty(
      [agentTerminal("term-b", "project-b"), agentTerminal("term-a", PROJECT_A)],
      "project-b"
    );
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.sendToActiveAgent("hello", { submit: true });

    expect(pty.submit).toHaveBeenCalledWith(
      "term-b",
      "hello",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { source: "plugin", principal: "acme" }
    );
  });

  // A waiting assistant scores above a working grid agent, so ranking alone
  // would hand it the plugin's text (#13494).
  const assistantTerminal = (id: string, projectId: string) => ({
    ...agentTerminal(id, projectId),
    isAssistantTerminal: true,
    lastOutputTime: 99,
  });

  it.each([
    ["stage", undefined],
    ["submit", { submit: true }],
  ] as const)("never picks the assistant over a grid agent (%s)", async (method, options) => {
    const h = makeHarness();
    const pty = installPty(
      [
        assistantTerminal("term-assistant", PROJECT_A),
        { ...agentTerminal("term-grid", PROJECT_A), agentState: "working" },
      ],
      PROJECT_A
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.sendToActiveAgent("hello", options);

    const other = method === "stage" ? pty.submit : pty.stage;
    expect(pty[method]).toHaveBeenCalledTimes(1);
    // Its sender is the last slot of either call (#18528).
    const sender = { source: "plugin", principal: "acme" };
    expect(pty[method].mock.calls[0]).toEqual(
      method === "stage"
        ? ["term-grid", "hello", sender]
        : ["term-grid", "hello", ...Array(7).fill(undefined), sender]
    );
    expect(other).not.toHaveBeenCalled();
  });

  it("no-ops with a warning when the bound project's only agent is the assistant", async () => {
    const h = makeHarness();
    const pty = installPty(
      [assistantTerminal("term-assistant", PROJECT_A), agentTerminal("term-b", "project-b")],
      "project-b"
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.sendToActiveAgent("hello", { submit: true })).resolves.toBeUndefined();

    expect(pty.stage).not.toHaveBeenCalled();
    expect(pty.submit).not.toHaveBeenCalled();
    expect(h.recordPluginLog).toHaveBeenCalledWith(
      expect.anything(),
      PLUGIN_ID,
      "warn",
      expect.stringContaining("no agent terminal")
    );
  });

  it.each([
    ["the focused project", "project-b"],
    ["no active project", null],
  ])(
    "throws NO_ACTIVE_AGENT for an unbound host whose only agent is the assistant (%s)",
    async (_label, activeProjectId) => {
      const h = makeHarness();
      const pty = installPty([assistantTerminal("term-assistant", "project-b")], activeProjectId);
      const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

      await expect(host.sendToActiveAgent("hello", { submit: true })).rejects.toThrow(
        "NO_ACTIVE_AGENT"
      );
      expect(pty.stage).not.toHaveBeenCalled();
      expect(pty.submit).not.toHaveBeenCalled();
    }
  );
});

describe("createHost onDidChangeAgentState", () => {
  function installPtyForAgentState(terminalProjects: Record<string, string>) {
    serviceRefsMock.getPtyClient.mockReturnValue({
      getTerminalProjectId: vi.fn((id: string) => terminalProjects[id] ?? null),
    });
  }

  it("delivers only the bound project's agent transitions", async () => {
    const h = makeHarness();
    installPtyForAgentState({ "term-a": PROJECT_A, "term-b": "project-b" });
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeAgentState(callback, { debounceMs: 0 });

    events.emit("agent:state-changed", {
      terminalId: "term-b",
      state: "working",
      previousState: "idle",
      timestamp: 1,
    } as never);
    expect(callback).not.toHaveBeenCalled();
    expect(await host.getAgentState()).toBeNull();

    events.emit("agent:state-changed", {
      terminalId: "term-a",
      state: "waiting",
      previousState: "working",
      timestamp: 2,
    } as never);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]).toMatchObject({
      terminalId: "term-a",
      workspaceId: PROJECT_A,
    });
    expect(await host.getAgentState()).toMatchObject({
      state: "waiting",
      terminalId: "term-a",
      workspaceId: PROJECT_A,
    });
  });

  it("drops a bound host's transitions it cannot attribute to its project", async () => {
    const h = makeHarness();
    installPtyForAgentState({ "term-a": PROJECT_A });
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeAgentState(callback, { debounceMs: 0 });

    for (const terminalId of ["", 42, "term-unknown"]) {
      events.emit("agent:state-changed", {
        terminalId,
        state: "working",
        previousState: "idle",
        timestamp: 1,
      } as never);
    }
    serviceRefsMock.getPtyClient.mockReturnValue(null);
    events.emit("agent:state-changed", {
      terminalId: "term-a",
      state: "working",
      previousState: "idle",
      timestamp: 2,
    } as never);

    expect(callback).not.toHaveBeenCalled();
    expect(await host.getAgentState()).toBeNull();
  });

  it("tells an unbound host which workspace and terminal each transition came from", async () => {
    const h = makeHarness();
    const scratchId = "6f1c2a4e-1b7d-4c1e-9a55-0d2b8c3e4f10";
    installPtyForAgentState({ "term-a": PROJECT_A, "term-s": scratchId });
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeAgentState(callback, { debounceMs: 0 });

    for (const [terminalId, timestamp] of [
      ["term-a", 1],
      ["term-s", 2],
    ] as const) {
      events.emit("agent:state-changed", {
        terminalId,
        worktreeId: "wt-internal",
        cwd: "/secret/path",
        state: "waiting",
        previousState: "working",
        timestamp,
      } as never);
    }

    expect(callback.mock.calls.map(([s]) => [s.terminalId, s.workspaceId])).toEqual([
      ["term-a", PROJECT_A],
      ["term-s", scratchId],
    ]);
    expect(Object.keys(callback.mock.calls[1][0]).sort()).toEqual([
      "previousState",
      "running",
      "state",
      "terminalId",
      "timestamp",
      "workspaceId",
    ]);
    expect(await host.getAgentState()).toMatchObject({
      terminalId: "term-s",
      workspaceId: scratchId,
    });
  });

  it("delivers an untracked terminal's transition to an unbound host without a workspace id", async () => {
    const h = makeHarness();
    installPtyForAgentState({});
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeAgentState(callback, { debounceMs: 0 });

    events.emit("agent:state-changed", {
      terminalId: "term-gone",
      state: "exited",
      previousState: "working",
      timestamp: 1,
    } as never);

    expect(callback).toHaveBeenCalledTimes(1);
    const snapshot = callback.mock.calls[0][0];
    expect(snapshot.terminalId).toBe("term-gone");
    expect("workspaceId" in snapshot).toBe(false);
  });
});

describe("createHost onDidWake (#12175)", () => {
  const WAKE = { sleepDuration: 42_000, timestamp: 1234 };

  // Subscriptions live on the module-level bus, so a listener left behind by
  // one case would still be attached when the next emits. Spies are restored
  // here too: this file's `beforeEach` only clears mocks, so a console spy
  // would otherwise stay installed for every later test.
  afterEach(() => {
    events.removeAllListeners();
    vi.restoreAllMocks();
  });

  it("delivers a frozen wake to a project-bound host", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const received: unknown[] = [];
    await host.onDidWake((event) => received.push(event));

    events.emit("sys:wake", WAKE);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(WAKE);
    // Frozen so a plugin that mutates the event fails here, not in the wild.
    expect(Object.isFrozen(received[0])).toBe(true);
  });

  it("delivers to a bound host regardless of which project woke — a wake is machine-scoped", async () => {
    const h = makeHarness();
    const boundHost = createHost(h.deps, PLUGIN_ID, BOUND).host;
    const unboundHost = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING).host;
    const boundCb = vi.fn();
    const unboundCb = vi.fn();
    await boundHost.onDidWake(boundCb);
    await unboundHost.onDidWake(unboundCb);

    events.emit("sys:wake", WAKE);

    // Unlike agent state, there is no project filter: the blurred, non-current
    // project is exactly the one whose plugin state went stale over the sleep.
    expect(boundCb).toHaveBeenCalledTimes(1);
    expect(unboundCb).toHaveBeenCalledTimes(1);
  });

  it("requires no capability", async () => {
    const h = makeHarness();
    h.deps.declaredCapabilities = () => new Set();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();

    await expect(host.onDidWake(callback)).resolves.toBeTypeOf("function");
    events.emit("sys:wake", WAKE);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("does not replay a wake that happened before the subscription", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    events.emit("sys:wake", WAKE);
    const callback = vi.fn();
    await host.onDidWake(callback);

    // A pulse has no resting state; replaying it would make a stale wake look
    // fresh and trigger a duplicate reconciliation pass.
    expect(callback).not.toHaveBeenCalled();
  });

  it("stops delivering once the disposer runs", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    const dispose = await host.onDidWake(callback);

    dispose();
    dispose();
    events.emit("sys:wake", WAKE);

    expect(callback).not.toHaveBeenCalled();
  });

  it("falls silent once the plugin is unloaded, without needing its disposer", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidWake(callback);

    h.deps.plugins.delete(PLUGIN_ID);
    events.emit("sys:wake", WAKE);

    expect(callback).not.toHaveBeenCalled();
  });

  it("registers its teardown in pluginEventCleanups and clears it on dispose", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const dispose = await host.onDidWake(vi.fn());

    // The membership guard alone would keep the "unloaded" test above green
    // even if the subscription stopped being tracked — at which point a
    // same-id reload would revive the stale listener. Assert the tracking.
    expect(h.deps.pluginEventCleanups.get(PLUGIN_ID)).toHaveLength(1);

    dispose();

    expect(h.deps.pluginEventCleanups.get(PLUGIN_ID)).toBeUndefined();
  });

  it("keeps delivering to a sibling listener when one throws", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const healthy = vi.fn();
    const thrower = vi.fn(() => {
      throw new Error("plugin boom");
    });
    await host.onDidWake(thrower);
    await host.onDidWake(healthy);

    events.emit("sys:wake", WAKE);

    // Assert the thrower ran: without it, a first subscription that silently
    // never registered would leave this test green.
    expect(thrower).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
  });

  it("quarantines a listener that throws on three consecutive wakes", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const callback = vi.fn(() => {
      throw new Error("plugin boom");
    });
    await host.onDidWake(callback);

    for (let i = 0; i < 4; i++) events.emit("sys:wake", WAKE);

    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("throws once the host is revoked", async () => {
    const h = makeHarness();
    const { host, revoke } = createHost(h.deps, PLUGIN_ID, BOUND);
    revoke();

    expect(() => host.onDidWake(vi.fn())).toThrow(/onDidWake/);
  });
});

describe("createHost onDidReceiveTerminalInput (#18528)", () => {
  const CAPABILITY = "terminal:input-provenance";
  const input = (overrides: Partial<TerminalInputObservation> = {}): TerminalInputObservation => ({
    terminalId: "term-a",
    projectId: PROJECT_A,
    input: { kind: "submit", writer: { source: "person" }, at: 1 },
    ...overrides,
  });

  function makeInputHarness() {
    const h = makeHarness();
    h.deps.declaredCapabilities = () => new Set([CAPABILITY]);
    return h;
  }

  afterEach(() => vi.restoreAllMocks());

  it("delivers every write in order with its sender, and unknown for one nobody claimed", async () => {
    const h = makeInputHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const received: PluginTerminalInputEvent[] = [];
    const dispose = await host.onDidReceiveTerminalInput((event) => received.push(event));

    publishTerminalInput(input());
    publishTerminalInput(
      input({ input: { kind: "paste", writer: { source: "assistant", principal: "abc" }, at: 2 } })
    );
    publishTerminalInput(input({ input: { kind: "submit", at: 3 } }));
    dispose();

    expect(received).toEqual([
      {
        terminalId: "term-a",
        workspaceId: PROJECT_A,
        kind: "submit",
        source: "person",
        timestamp: 1,
      },
      {
        terminalId: "term-a",
        workspaceId: PROJECT_A,
        kind: "paste",
        source: "assistant",
        principal: "abc",
        timestamp: 2,
      },
      {
        terminalId: "term-a",
        workspaceId: PROJECT_A,
        kind: "submit",
        source: "unknown",
        timestamp: 3,
      },
    ]);
    expect(received.every((event) => Object.isFrozen(event))).toBe(true);
  });

  it("tells a project plugin only about its own project, failing closed", async () => {
    const h = makeInputHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    const dispose = await host.onDidReceiveTerminalInput(callback);

    publishTerminalInput(input({ projectId: "project-b" }));
    publishTerminalInput(input({ projectId: null }));
    expect(callback).not.toHaveBeenCalled();
    publishTerminalInput(input());
    dispose();

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("says an Enter met a dialog only to a plugin that may also read agent state (#18538)", async () => {
    const h = makeInputHarness();
    let capabilities = new Set<string>([CAPABILITY, "agent:read"]);
    h.deps.declaredCapabilities = () => capabilities as never;
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const received: PluginTerminalInputEvent[] = [];
    const dispose = await host.onDidReceiveTerminalInput((event) => received.push(event));
    const onDialog = input({
      input: { kind: "submit", writer: { source: "person" }, dialogBeforeWrite: true, at: 1 },
    });

    publishTerminalInput(onDialog);
    publishTerminalInput(input());
    capabilities = new Set([CAPABILITY]);
    publishTerminalInput(onDialog);
    dispose();

    const base = { terminalId: "term-a", workspaceId: PROJECT_A, kind: "submit", source: "person" };
    expect(received).toEqual([
      { ...base, dialogBeforeWrite: true, timestamp: 1 },
      { ...base, timestamp: 1 },
      { ...base, timestamp: 1 },
    ]);
  });

  it("is not opened by agent:read or terminal:read", () => {
    const h = makeHarness();
    h.deps.declaredCapabilities = () => new Set(["agent:read", "terminal:read"]);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(() => host.onDidReceiveTerminalInput(vi.fn())).toThrow(
      /PERMISSION_REQUIRED.*terminal:input-provenance/
    );
    expect(isTerminalInputObserved()).toBe(false);
  });

  it("stops the feed with its last listener, whether disposed or cleaned up at unload", async () => {
    const h = makeInputHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    const other = vi.fn();
    const dispose = await host.onDidReceiveTerminalInput(callback);
    await host.onDidReceiveTerminalInput(other);
    expect(isTerminalInputObserved()).toBe(true);

    dispose();
    dispose();
    expect(isTerminalInputObserved()).toBe(true);
    publishTerminalInput(input());
    expect(callback).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
    for (const cleanup of [...(h.deps.pluginEventCleanups.get(PLUGIN_ID) ?? [])]) cleanup();

    expect(isTerminalInputObserved()).toBe(false);
    publishTerminalInput(input());
    expect(callback).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("tells a replaced plugin instance nothing more", async () => {
    const h = makeInputHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    const dispose = await host.onDidReceiveTerminalInput(callback);
    h.plugins.set(PLUGIN_ID, fakePlugin());

    publishTerminalInput(input());
    dispose();

    expect(callback).not.toHaveBeenCalled();
  });

  it("drops a listener that throws three times running, and with it the feed", async () => {
    const h = makeInputHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const callback = vi.fn(() => {
      throw new Error("plugin boom");
    });
    await host.onDidReceiveTerminalInput(callback);

    for (let i = 0; i < 4; i++) publishTerminalInput(input());

    expect(callback).toHaveBeenCalledTimes(3);
    expect(isTerminalInputObserved()).toBe(false);
  });

  it("throws once the host is revoked", () => {
    const h = makeInputHarness();
    const { host, revoke } = createHost(h.deps, PLUGIN_ID, BOUND);
    revoke();

    expect(() => host.onDidReceiveTerminalInput(vi.fn())).toThrow(/onDidReceiveTerminalInput/);
  });
});

describe("createHost onDidChangeTerminalLifecycle (#13814)", () => {
  const lifecycle = (
    overrides: Partial<TerminalLifecycleObservation> = {}
  ): TerminalLifecycleObservation => ({
    type: "spawned",
    terminalId: "term-a",
    projectId: PROJECT_A,
    worktreeId: "wt-1",
    kind: "shell",
    timestamp: 1,
    ...overrides,
  });

  afterEach(() => {
    events.removeAllListeners();
    vi.restoreAllMocks();
  });

  it("delivers every event in order, uncoalesced, as a frozen projection", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const received: PluginTerminalLifecycleEvent[] = [];
    await host.onDidChangeTerminalLifecycle((event) => received.push(event));

    events.emit("terminal:lifecycle", lifecycle());
    events.emit(
      "terminal:lifecycle",
      // The pty-host's own exit carries recent output; nothing like it may cross.
      lifecycle({
        type: "exited",
        exitCode: 1,
        timestamp: 2,
        ...({ recentOutput: "secret" } as Partial<TerminalLifecycleObservation>),
      })
    );

    // A short-lived terminal keeps its spawn: nothing keys a window by terminal.
    expect(received.map((e) => e.type)).toEqual(["spawned", "exited"]);
    expect(received[1]).toEqual({
      type: "exited",
      terminalId: "term-a",
      workspaceId: PROJECT_A,
      worktreeId: "wt-1",
      kind: "shell",
      exitCode: 1,
      timestamp: 2,
    });
    expect(received.every((e) => Object.isFrozen(e))).toBe(true);
  });

  it("delivers only the bound project's terminals, failing closed on unknown ownership", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeTerminalLifecycle(callback);

    events.emit("terminal:lifecycle", lifecycle({ terminalId: "term-b", projectId: "project-b" }));
    events.emit("terminal:lifecycle", lifecycle({ terminalId: "term-x", projectId: undefined }));
    expect(callback).not.toHaveBeenCalled();

    events.emit("terminal:lifecycle", lifecycle());
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("tells an unbound host about every workspace's terminals", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const received: PluginTerminalLifecycleEvent[] = [];
    await host.onDidChangeTerminalLifecycle((event) => received.push(event));

    events.emit("terminal:lifecycle", lifecycle({ projectId: "project-b" }));
    events.emit("terminal:lifecycle", lifecycle({ terminalId: "term-x", projectId: undefined }));

    expect(received.map((e) => [e.terminalId, e.workspaceId])).toEqual([
      ["term-a", "project-b"],
      ["term-x", undefined],
    ]);
  });

  it("requires agent:read", async () => {
    const h = makeHarness();
    h.deps.declaredCapabilities = () => new Set(["agent:input"]);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    expect(() => host.onDidChangeTerminalLifecycle(vi.fn())).toThrow(
      /PERMISSION_REQUIRED.*agent:read/
    );
  });

  it("drops a malformed observation rather than delivering it", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const callback = vi.fn();
    await host.onDidChangeTerminalLifecycle(callback);

    events.emit("terminal:lifecycle", lifecycle({ type: "exited" }));

    expect(callback).not.toHaveBeenCalled();
  });

  it("stops on dispose, falls silent on unload, and tracks its teardown", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const disposed = vi.fn();
    const dispose = await host.onDidChangeTerminalLifecycle(disposed);
    const unloaded = vi.fn();
    await host.onDidChangeTerminalLifecycle(unloaded);
    expect(h.deps.pluginEventCleanups.get(PLUGIN_ID)).toHaveLength(2);

    dispose();
    dispose();
    expect(h.deps.pluginEventCleanups.get(PLUGIN_ID)).toHaveLength(1);
    h.deps.plugins.delete(PLUGIN_ID);
    events.emit("terminal:lifecycle", lifecycle());

    expect(disposed).not.toHaveBeenCalled();
    expect(unloaded).not.toHaveBeenCalled();
  });

  it("quarantines a listener that throws on three consecutive events", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const callback = vi.fn(() => {
      throw new Error("plugin boom");
    });
    await host.onDidChangeTerminalLifecycle(callback);

    for (let i = 0; i < 4; i++) events.emit("terminal:lifecycle", lifecycle());

    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("throws once the host is revoked", async () => {
    const h = makeHarness();
    const { host, revoke } = createHost(h.deps, PLUGIN_ID, BOUND);
    revoke();

    expect(() => host.onDidChangeTerminalLifecycle(vi.fn())).toThrow(
      /onDidChangeTerminalLifecycle/
    );
  });
});

describe("host identity (#12211)", () => {
  const PROJECT_INSTANCE = `project__${PROJECT_A}__acme.video-manager`;

  it("reports a project plugin's identity without the plugin parsing its own id", () => {
    const { deps } = makeHarness();
    const { host } = createHost(deps, PROJECT_INSTANCE, BOUND);

    // pluginId keeps its documented meaning — the instance key — because
    // transport routing and settings/storage paths are keyed on it.
    expect(host.pluginId).toBe(PROJECT_INSTANCE);
    expect(host.pluginInfo).toEqual({
      instanceId: PROJECT_INSTANCE,
      manifestId: "acme.video-manager",
      origin: "project",
      projectId: PROJECT_A,
      projectRoot: ROOT_A,
    });
  });

  it("reports an app-global plugin as unbound with the id as its manifest id", () => {
    const { deps } = makeHarness();
    const { host } = createHost(deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    expect(host.pluginInfo).toEqual({
      instanceId: PLUGIN_ID,
      manifestId: PLUGIN_ID,
      origin: "global",
      projectId: null,
      projectRoot: null,
    });
  });

  it("qualifies a bare panel id into the project-scoped runtime kind id", () => {
    const { deps } = makeHarness();
    const { host } = createHost(deps, PROJECT_INSTANCE, BOUND);

    expect(host.panelKindId("overview")).toBe(`project:${PROJECT_A}/acme.video-manager/overview`);
  });

  it("qualifies a bare panel id into the dotted global form for an unbound plugin", () => {
    const { deps } = makeHarness();
    const { host } = createHost(deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    expect(host.panelKindId("overview")).toBe("acme.overview");
  });

  it("stays readable after the host is revoked — identity is static, not a registration", () => {
    const { deps } = makeHarness();
    const { host, revoke } = createHost(deps, PROJECT_INSTANCE, BOUND);
    revoke();

    expect(host.pluginInfo.manifestId).toBe("acme.video-manager");
    expect(host.panelKindId("overview")).toBe(`project:${PROJECT_A}/acme.video-manager/overview`);
  });

  it("throws on an empty bare id rather than minting an unresolvable kind", () => {
    const { deps } = makeHarness();
    const { host } = createHost(deps, PROJECT_INSTANCE, BOUND);

    expect(() => host.panelKindId("")).toThrow(/bareId must be a non-empty string/);
  });

  it("throws when a project-owned plugin's binding names no project", () => {
    const { deps } = makeHarness();
    // A malformed binding cannot name a project kind — refuse rather than
    // aliasing the project kind onto the global one.
    const { host } = createHost(deps, PROJECT_INSTANCE, UNBOUND_PLUGIN_HOST_BINDING);

    expect(() => host.panelKindId("overview")).toThrow(/cannot qualify panel kind/);
  });
});

describe("createHost settings.open and settings.missingRequired", () => {
  it("opens the plugin's own settings, routed to its own project's renderer", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.settings.open("apiKey");
    await host.settings.open();

    expect(h.sendDispatchToRenderer).toHaveBeenNthCalledWith(
      1,
      "plugin.openSettings",
      { pluginId: PLUGIN_ID, key: "apiKey" },
      PROJECT_A
    );
    expect(h.sendDispatchToRenderer).toHaveBeenNthCalledWith(
      2,
      "plugin.openSettings",
      { pluginId: PLUGIN_ID },
      PROJECT_A
    );
  });

  it("stays ambient for an unbound plugin", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.settings.open("apiKey");

    expect(h.sendDispatchToRenderer).toHaveBeenCalledWith(
      "plugin.openSettings",
      { pluginId: PLUGIN_ID, key: "apiKey" },
      null
    );
  });

  it("rejects an empty key, a failed dispatch, and an unloaded plugin", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.settings.open("")).rejects.toThrow(/non-empty string/);
    h.sendDispatchToRenderer.mockResolvedValueOnce({
      ok: false,
      error: { code: "PROJECT_VIEW_UNAVAILABLE", message: "no window" },
    } as never);
    await expect(host.settings.open("apiKey")).rejects.toThrow(/no window/);
    h.plugins.delete(PLUGIN_ID);
    await expect(host.settings.open()).rejects.toThrow(/no longer loaded/);
  });

  it("answers missingRequired against the bound project's root", async () => {
    const h = makeHarness();
    const missingRequiredForHost = vi.fn(async () => ["apiKey"]);
    (h.deps as unknown as { settings: unknown }).settings = { missingRequiredForHost };
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.settings.missingRequired()).resolves.toEqual(["apiKey"]);
    expect(missingRequiredForHost).toHaveBeenCalledWith(PLUGIN_ID, ROOT_A);
  });
});

describe("createHost subscriptions coalesce by default", () => {
  afterEach(() => {
    events.removeAllListeners();
    serviceRefsMock.getPtyClient.mockReset();
    vi.useRealTimers();
  });

  it("coalesces onDidChangeWorktrees with no options into one callback per window", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback);

    for (let i = 0; i < 20; i++) emit(h, "worktree-update", { projectPath: ROOT_A });
    await vi.advanceTimersByTimeAsync(99);
    expect(callback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(h.ambientFetch).toHaveBeenCalledTimes(1);
  });

  it("delivers every event for an explicit debounceMs: 0", async () => {
    const h = makeHarness();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    for (let i = 0; i < 3; i++) emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("treats an undefined debounceMs, as the worker bridge forwards it, as the default", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: undefined });
    emit(h, "worktree-update", { projectPath: ROOT_A });
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await vi.advanceTimersByTimeAsync(100);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("hands onDidChangeWorktrees what changed since the previous delivery", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });

    h.ambientFetch.mockResolvedValueOnce(
      okFetch([worktree({ id: "wt-a" }), worktree({ id: "wt-b", branch: "b" })])
    );
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback.mock.calls[0][1]).toEqual({
      added: ["wt-a", "wt-b"],
      removed: [],
      changed: [],
    });

    h.ambientFetch.mockResolvedValueOnce(
      okFetch([worktree({ id: "wt-b", branch: "b2" }), worktree({ id: "wt-c" })])
    );
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback.mock.calls[1][1]).toEqual({
      added: ["wt-c"],
      removed: ["wt-a"],
      changed: ["wt-b"],
    });

    h.ambientFetch.mockResolvedValueOnce(
      okFetch([worktree({ id: "wt-b", branch: "b2" }), worktree({ id: "wt-c" })])
    );
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback.mock.calls[2][1]).toEqual({ added: [], removed: [], changed: [] });
  });

  it("describes a coalesced burst by its net change", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    await host.onDidChangeWorktrees(callback);
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await vi.advanceTimersByTimeAsync(100);
    expect(callback.mock.calls[0][1]).toEqual({ added: ["wt-a"], removed: [], changed: [] });

    // wt-b comes and goes inside one window: only the end state is compared.
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    emit(h, "worktree-update", { projectPath: ROOT_A });
    emit(h, "worktree-removed", { projectPath: ROOT_A });
    await vi.advanceTimersByTimeAsync(100);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback.mock.calls[1][1]).toEqual({ added: [], removed: [], changed: [] });
  });

  it("delivers raw events one per event and in order, even when a fetch is slow", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });
    let releaseSlow: (() => void) | undefined;
    h.ambientFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSlow = () => resolve(okFetch([worktree({ id: "wt-old" })]));
        })
    );
    h.ambientFetch.mockResolvedValueOnce(okFetch([worktree({ id: "wt-new" })]));
    emit(h, "worktree-update", { projectPath: ROOT_A });
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    expect(callback).not.toHaveBeenCalled();
    releaseSlow?.();
    await flush();
    await flush();
    const ids = callback.mock.calls.map((c) => c[0].map((w: { id: string }) => w.id));
    expect(ids).toEqual([["wt-old"], ["wt-new"]]);
    expect(callback.mock.calls[1][1]).toEqual({
      added: ["wt-new"],
      removed: ["wt-old"],
      changed: [],
    });
  });

  it("coalesces onDidChangeActiveWorktree and reads the worktree active at the end", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeActiveWorktree(callback);

    emit(h, "worktree-activated", { projectPath: ROOT_A });
    emit(h, "worktree-activated", { projectPath: ROOT_A });
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-last", isCurrent: true })]));
    emit(h, "worktree-activated", { projectPath: ROOT_A });
    await vi.advanceTimersByTimeAsync(100);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0][0]?.id).toBe("wt-last");
    expect(h.ambientFetch).toHaveBeenCalledTimes(1);
  });

  it("coalesces agent state per terminal and never drops a terminal's final state", async () => {
    vi.useFakeTimers();
    serviceRefsMock.getPtyClient.mockReturnValue({ getTerminalProjectId: vi.fn(() => PROJECT_A) });
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const received: Array<{ state: string; agentId?: string }> = [];
    await host.onDidChangeAgentState((s) => received.push(s));

    const transition = (terminalId: string, state: string, previousState: string, t: number) =>
      events.emit("agent:state-changed", {
        terminalId,
        agentId: `agent-${terminalId}`,
        state,
        previousState,
        timestamp: t,
      } as never);
    transition("term-a", "working", "idle", 1);
    transition("term-b", "working", "idle", 2);
    transition("term-a", "waiting", "working", 3);
    transition("term-a", "idle", "waiting", 4);

    // The cache getAgentState reads is never coalesced.
    expect((await host.getAgentState())?.state).toBe("idle");
    expect(received).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    // One per terminal, latest value, ordered by each terminal's latest transition.
    expect(received.map((s) => [s.agentId, s.state])).toEqual([
      ["agent-term-b", "working"],
      ["agent-term-a", "idle"],
    ]);
  });

  it("keeps the workspace resolved at arrival when the terminal is gone by flush", async () => {
    vi.useFakeTimers();
    const terminalProjects: Record<string, string> = { "term-a": PROJECT_A };
    serviceRefsMock.getPtyClient.mockReturnValue({
      getTerminalProjectId: vi.fn((id: string) => terminalProjects[id] ?? null),
    });
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const received: Array<{ terminalId?: string; workspaceId?: string }> = [];
    await host.onDidChangeAgentState((s) => received.push(s));

    events.emit("agent:state-changed", {
      terminalId: "term-a",
      state: "exited",
      previousState: "working",
      timestamp: 1,
    } as never);
    delete terminalProjects["term-a"];
    await vi.advanceTimersByTimeAsync(100);

    expect(received).toEqual([
      expect.objectContaining({ terminalId: "term-a", workspaceId: PROJECT_A }),
    ]);
    expect(await host.getAgentState()).toMatchObject({ workspaceId: PROJECT_A });
  });

  it("delivers every agent transition for debounceMs: 0", async () => {
    serviceRefsMock.getPtyClient.mockReturnValue({ getTerminalProjectId: vi.fn(() => PROJECT_A) });
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const received: string[] = [];
    await host.onDidChangeAgentState((s) => received.push(s.state), { debounceMs: 0 });
    for (const [state, previousState] of [
      ["working", "idle"],
      ["waiting", "working"],
      ["idle", "waiting"],
    ]) {
      events.emit("agent:state-changed", {
        terminalId: "term-a",
        state,
        previousState,
        timestamp: 1,
      } as never);
    }
    expect(received).toEqual(["working", "waiting", "idle"]);
  });

  it("drops a pending agent-state window when the subscription is disposed", async () => {
    vi.useFakeTimers();
    serviceRefsMock.getPtyClient.mockReturnValue({ getTerminalProjectId: vi.fn(() => PROJECT_A) });
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    const dispose = await host.onDidChangeAgentState(callback);
    events.emit("agent:state-changed", {
      terminalId: "term-a",
      state: "working",
      previousState: "idle",
      timestamp: 1,
    } as never);
    dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(callback).not.toHaveBeenCalled();
  });
});

describe("coalesced subscriptions and the plugin's own lifetime", () => {
  afterEach(() => {
    events.removeAllListeners();
    serviceRefsMock.getPtyClient.mockReset();
    vi.useRealTimers();
  });

  /** What unload and activation rollback do: run the tracked cleanups, never the returned disposers. */
  function runAutomaticCleanup(h: Harness): void {
    const list = h.deps.pluginEventCleanups.get(PLUGIN_ID) ?? [];
    h.deps.pluginEventCleanups.delete(PLUGIN_ID);
    for (const dispose of [...list]) dispose();
  }

  function emitAgentTransition(): void {
    events.emit("agent:state-changed", {
      terminalId: "term-a",
      state: "working",
      previousState: "idle",
      timestamp: 1,
    } as never);
  }

  const subscriptions = [
    {
      name: "onDidChangeWorktrees",
      subscribe: (host: ReturnType<typeof createHost>["host"], callback: () => void) =>
        host.onDidChangeWorktrees(callback, { debounceMs: 300 }),
      trigger: (h: Harness) => emit(h, "worktree-update", { projectPath: ROOT_A }),
    },
    {
      name: "onDidChangeActiveWorktree",
      subscribe: (host: ReturnType<typeof createHost>["host"], callback: () => void) =>
        host.onDidChangeActiveWorktree(callback, { debounceMs: 300 }),
      trigger: (h: Harness) => emit(h, "worktree-activated", { projectPath: ROOT_A }),
    },
    {
      name: "onDidChangeAgentState",
      subscribe: (host: ReturnType<typeof createHost>["host"], callback: () => void) =>
        host.onDidChangeAgentState(callback, { debounceMs: 300 }),
      trigger: () => emitAgentTransition(),
    },
  ];

  it.each(subscriptions)(
    "$name: automatic cleanup cancels a queued delivery before a same-id reload",
    async ({ subscribe, trigger }) => {
      vi.useFakeTimers();
      serviceRefsMock.getPtyClient.mockReturnValue({
        getTerminalProjectId: vi.fn(() => PROJECT_A),
      });
      const h = makeHarness();
      h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a", isCurrent: true })]));
      const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
      const callback = vi.fn();
      await subscribe(host, callback);

      trigger(h);
      runAutomaticCleanup(h);
      // The same id loads again before the window closes.
      h.plugins.set(PLUGIN_ID, fakePlugin());
      await vi.advanceTimersByTimeAsync(2_000);

      expect(callback).not.toHaveBeenCalled();
      expect(h.ambientFetch).not.toHaveBeenCalled();
      expect(h.deps.pluginEventCleanups.get(PLUGIN_ID)).toBeUndefined();
    }
  );

  it.each(subscriptions)(
    "$name: a queued delivery never reaches a closure a same-id reload replaced",
    async ({ subscribe, trigger }) => {
      vi.useFakeTimers();
      serviceRefsMock.getPtyClient.mockReturnValue({
        getTerminalProjectId: vi.fn(() => PROJECT_A),
      });
      const h = makeHarness();
      h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a", isCurrent: true })]));
      const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
      const callback = vi.fn();
      await subscribe(host, callback);

      trigger(h);
      // No cleanup ran at all: only the instance identity stands in the way.
      h.plugins.set(PLUGIN_ID, fakePlugin());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(callback).not.toHaveBeenCalled();
    }
  );

  it("drops a worktree delivery whose read resolves after a same-id reload", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);
    const callback = vi.fn();
    await host.onDidChangeWorktrees(callback, { debounceMs: 0 });
    let release: (() => void) | undefined;
    h.ambientFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(okFetch([worktree({ id: "wt-a" })]));
        })
    );
    emit(h, "worktree-update", { projectPath: ROOT_A });
    await flush();
    h.plugins.set(PLUGIN_ID, fakePlugin());
    release?.();
    await flush();
    expect(callback).not.toHaveBeenCalled();
  });
});

describe("createHost push rejections are metered", () => {
  beforeEach(() => resetPluginPushBatcherForTests());

  it("counts an oversize or uncloneable push at the host boundary, not an accepted one", async () => {
    const h = makeHarness();
    const recordPushRejected = vi.fn();
    const deps = { ...h.deps, recordPushRejected } as PluginHostFactoryDeps;
    const { host } = createHost(deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.broadcastToRenderer("ok", { a: 1 });
    expect(recordPushRejected).not.toHaveBeenCalled();

    const huge = { blob: "x".repeat(PLUGIN_PUSH_MAX_PAYLOAD_BYTES + 1) };
    expect(() => host.broadcastToRenderer("big", huge)).toThrow(/PLUGIN_PAYLOAD_TOO_LARGE/);
    await expect(host.postToPanel("big", huge, "panel-1")).rejects.toThrow(
      /PLUGIN_PAYLOAD_TOO_LARGE/
    );
    await expect(host.postToPanel("fn", { run: () => 1 }, "panel-1")).rejects.toThrow(
      /PLUGIN_PAYLOAD_UNCLONEABLE/
    );
    expect(recordPushRejected).toHaveBeenCalledTimes(3);
    expect(recordPushRejected).toHaveBeenCalledWith(PLUGIN_ID);

    // A host a same-id reload replaced does not count against its successor.
    h.plugins.set(PLUGIN_ID, fakePlugin());
    expect(() => host.broadcastToRenderer("big", huge)).toThrow(/PLUGIN_PAYLOAD_TOO_LARGE/);
    expect(recordPushRejected).toHaveBeenCalledTimes(3);
    flushPluginPushes();
  });
});

describe("createHost setWorktreeCardStatus", () => {
  function withEmitter(h: Harness): ReturnType<typeof vi.fn> {
    const emitted = vi.fn();
    h.deps.pluginWorktreeCardStatuses = new Map();
    h.deps.emitWorktreeCardStatuses = emitted;
    h.deps.worktreeCardStatusGeneration = () => 0;
    h.deps.worktreeCardTargetRevision = () => 0;
    h.deps.isWorktreeCardTargetRetired = () => false;
    return emitted;
  }

  it("puts a status on one of the bound project's cards and publishes that project", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeCardStatus("wt-a", { label: "2 containers", tooltip: "api, db" });

    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.get("wt-a")).toEqual({
      label: "2 containers",
      tooltip: "api, db",
    });
    expect(emitted).toHaveBeenCalledWith(PLUGIN_ID, PROJECT_A);
    expect(h.ambientFetch).not.toHaveBeenCalled();
  });

  it("keys the card by the snapshot id when the plugin passes worktreeId", async () => {
    const h = makeHarness();
    withEmitter(h);
    h.projectFetch.mockResolvedValue(
      okFetch([worktree({ id: "/repos/alpha/wt", worktreeId: "wt-stable" } as never)])
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeCardStatus("wt-stable", { label: "up" });

    expect([...h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)!.get(PROJECT_A)!.keys()]).toEqual([
      "/repos/alpha/wt",
    ]);
  });

  it("rejects a worktree outside the bound project and stores nothing", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(
      host.setWorktreeCardStatus(path.join(ROOT_B, "feature"), { label: "x" })
    ).rejects.toThrow(/not a worktree this plugin can see/);
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("rejects when the read names another project, even for a matching id", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-b" })], "project-b"));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setWorktreeCardStatus("wt-b", { label: "x" })).rejects.toThrow(
      /unavailable \(project-unavailable\)/
    );
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("rejects while worktrees are unavailable, without pruning what is shown", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    await host.setWorktreeCardStatus("wt-a", { label: "up" });
    emitted.mockClear();

    h.projectFetch.mockResolvedValue({ status: "unavailable", reason: "workspace-unavailable" });
    await expect(host.setWorktreeCardStatus("wt-a", null)).rejects.toThrow(/unavailable/);

    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.size).toBe(1);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("rejects an invalid status before reading anything", async () => {
    const h = makeHarness();
    withEmitter(h);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setWorktreeCardStatus("wt-a", { label: "" })).rejects.toThrow(
      /setWorktreeCardStatus: status.label must not be empty/
    );
    expect(h.projectFetch).not.toHaveBeenCalled();
  });

  it("stores a project plugin's command in its instance namespace (#13776)", async () => {
    const instance = `project__${PROJECT_A}__acme.status`;
    const h = makeHarness();
    withEmitter(h);
    h.deps.plugins.set(instance, fakePlugin());
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, instance, BOUND);

    await host.setWorktreeCardStatus("wt-a", { label: "Draft", command: "acme.status.open" });

    expect(h.deps.pluginWorktreeCardStatuses.get(instance)?.get(PROJECT_A)?.get("wt-a")).toEqual({
      label: "Draft",
      command: `${instance}.open`,
    });
  });

  it("rejects another namespace's command before reading anything", async () => {
    const h = makeHarness();
    withEmitter(h);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(
      host.setWorktreeCardStatus("wt-a", { label: "x", command: "other.open" })
    ).rejects.toThrow(/setWorktreeCardStatus: status.command "other.open" must be one of/);
    expect(h.projectFetch).not.toHaveBeenCalled();
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
  });

  it("republishes when only the command changes", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeCardStatus("wt-a", { label: "up" });
    await host.setWorktreeCardStatus("wt-a", { label: "up", command: "acme.open" });
    await host.setWorktreeCardStatus("wt-a", { label: "up", command: "acme.open" });

    expect(emitted).toHaveBeenCalledTimes(2);
    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.get("wt-a")).toEqual({
      label: "up",
      command: "acme.open",
    });

    await host.setWorktreeCardStatus("wt-a", { label: "up" });
    expect(emitted).toHaveBeenCalledTimes(3);
    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.get("wt-a")).toEqual({
      label: "up",
    });
  });

  it("replaces, skips an identical republish, and clears down to nothing", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeCardStatus("wt-a", { label: "one" });
    await host.setWorktreeCardStatus("wt-a", { label: "two" });
    await host.setWorktreeCardStatus("wt-a", { label: "two" });
    expect(emitted).toHaveBeenCalledTimes(2);
    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.get("wt-a")).toEqual({
      label: "two",
    });

    await host.setWorktreeCardStatus("wt-a", null);
    await host.setWorktreeCardStatus("wt-a", null);
    expect(emitted).toHaveBeenCalledTimes(3);
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
  });

  it("lands calls in the order they were made when the reads resolve out of order", async () => {
    const h = makeHarness();
    withEmitter(h);
    const releases: Array<() => void> = [];
    h.projectFetch.mockImplementation(
      () =>
        new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
          releases.push(() => resolve(okFetch([worktree({ id: "wt-a" })])));
        })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const set = host.setWorktreeCardStatus("wt-a", { label: "busy" });
    const clear = host.setWorktreeCardStatus("wt-a", null);
    await flush();
    // Serialized: the clear's read has not started while the set's is pending.
    expect(releases).toHaveLength(1);
    releases[0]();
    await flush();
    releases[1]();
    await Promise.all([set, clear]);

    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
  });

  it("keeps going after a rejected call", async () => {
    const h = makeHarness();
    withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setWorktreeCardStatus("wt-nope", { label: "x" })).rejects.toThrow();
    await host.setWorktreeCardStatus("wt-a", { label: "ok" });

    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.size).toBe(1);
  });

  it("does nothing when a same-id reload lands while the read is in flight", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValue(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const pending = host.setWorktreeCardStatus("wt-a", { label: "late" });
    await flush();
    expect(h.projectFetch).toHaveBeenCalledTimes(1);
    h.plugins.set(PLUGIN_ID, fakePlugin());
    release(okFetch([worktree({ id: "wt-a" })]));

    await expect(pending).resolves.toBeUndefined();
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("drops a call its worker generation made once that generation was cleared", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    let generation = 0;
    h.deps.worktreeCardStatusGeneration = () => generation;
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValueOnce(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const stale = host.setWorktreeCardStatus("wt-a", { label: "old worker" });
    await flush();
    // The worker is replaced: the same plugin entry stays loaded.
    generation = 1;
    release(okFetch([worktree({ id: "wt-a" })]));
    await expect(stale).resolves.toBeUndefined();
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();

    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    await host.setWorktreeCardStatus("wt-a", { label: "new worker" });
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  it("refuses a worktree removed or closed while its read was in flight", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    const retired = vi.fn(
      (_projectId: string, _worktreeId: string, _since: { revision: number; at: number }) => true
    );
    h.deps.isWorktreeCardTargetRetired = retired;
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setWorktreeCardStatus("wt-a", { label: "x" })).rejects.toThrow(
      /"wt-a" was removed/
    );
    expect(retired).toHaveBeenCalledWith(
      PROJECT_A,
      "wt-a",
      expect.objectContaining({ revision: 0 })
    );
    expect(h.deps.pluginWorktreeCardStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("checks a queued call against the lifecycle revision from when it was made", async () => {
    const h = makeHarness();
    withEmitter(h);
    let revision = 3;
    h.deps.worktreeCardTargetRevision = () => revision;
    const retired = vi.fn(
      (_projectId: string, _worktreeId: string, _since: { revision: number; at: number }) => false
    );
    h.deps.isWorktreeCardTargetRetired = retired;
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValueOnce(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" }), worktree({ id: "wt-b" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const first = host.setWorktreeCardStatus("wt-a", { label: "a" });
    const queued = host.setWorktreeCardStatus("wt-b", { label: "b" });
    // A removal lands while the queued call waits behind the first.
    revision = 4;
    release(okFetch([worktree({ id: "wt-a" }), worktree({ id: "wt-b" })]));
    await Promise.all([first, queued]);

    expect(retired.mock.calls.map((call) => [call[1], call[2].revision])).toEqual([
      ["wt-a", 3],
      ["wt-b", 3],
    ]);
  });

  it("files an unbound plugin's status under the project its read named", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.ambientFetch.mockResolvedValue(okFetch([worktree({ id: "wt-focus" })], "project-focus"));
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.setWorktreeCardStatus("wt-focus", { label: "up" });

    expect(emitted).toHaveBeenCalledWith(PLUGIN_ID, "project-focus");
    expect(h.deps.pluginWorktreeCardStatuses.get(PLUGIN_ID)?.has("project-focus")).toBe(true);
  });
});

describe("createHost setWorktreeReviewChecks", () => {
  function withEmitter(h: Harness): ReturnType<typeof vi.fn> {
    const emitted = vi.fn();
    h.deps.pluginWorktreeReviewChecks = new Map();
    h.deps.emitWorktreeReviewChecks = emitted;
    h.deps.worktreeReviewChecksGeneration = () => 0;
    h.deps.worktreeCardTargetRevision = () => 0;
    h.deps.isWorktreeCardTargetRetired = () => false;
    return emitted;
  }
  const stored = (h: Harness) =>
    h.deps.pluginWorktreeReviewChecks.get(PLUGIN_ID)?.get(PROJECT_A)?.get("wt-a");

  it("stores a plugin's checks on a visible worktree and publishes that project", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeReviewChecks("wt-a", [{ label: "3 broken links", severity: "warning" }]);

    expect(stored(h)).toEqual([{ label: "3 broken links", severity: "warning" }]);
    expect(emitted).toHaveBeenCalledWith(PLUGIN_ID, PROJECT_A);
  });

  it("replaces the whole list on each call, and skips an identical one", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeReviewChecks("wt-a", [
      { label: "one", severity: "info" },
      { label: "two", severity: "info" },
    ]);
    await host.setWorktreeReviewChecks("wt-a", [{ label: "only", severity: "info" }]);
    expect(stored(h)).toEqual([{ label: "only", severity: "info" }]);
    expect(emitted).toHaveBeenCalledTimes(2);

    await host.setWorktreeReviewChecks("wt-a", [{ label: "only", severity: "info" }]);
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it.each([null, []])("clears with %j and prunes the empty maps", async (value) => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setWorktreeReviewChecks("wt-a", [{ label: "x", severity: "info" }]);
    await host.setWorktreeReviewChecks("wt-a", value);

    expect(h.deps.pluginWorktreeReviewChecks.size).toBe(0);
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it("rejects (not throws) a malformed list, and a worktree the plugin cannot see", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(
      host.setWorktreeReviewChecks("wt-a", [{ label: "x", severity: "blocker" } as never])
    ).rejects.toThrow(/severity/);
    await expect(
      host.setWorktreeReviewChecks("wt-nope", [{ label: "x", severity: "info" }])
    ).rejects.toThrow(/not a worktree this plugin can see/);
    expect(h.deps.pluginWorktreeReviewChecks.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("does not store a check for a worktree removed while the call was queued", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    h.deps.isWorktreeCardTargetRetired = () => true;
    h.projectFetch.mockResolvedValue(okFetch([worktree({ id: "wt-a" })]));
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(
      host.setWorktreeReviewChecks("wt-a", [{ label: "x", severity: "info" }])
    ).rejects.toThrow(/was removed/);
    expect(h.deps.pluginWorktreeReviewChecks.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("drops a call its worker generation made once that generation was cleared", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    let generation = 0;
    h.deps.worktreeReviewChecksGeneration = () => generation;
    let release: (value: PluginWorktreeSnapshotFetchResult) => void = () => {};
    h.projectFetch.mockReturnValueOnce(
      new Promise<PluginWorktreeSnapshotFetchResult>((resolve) => {
        release = resolve;
      })
    );
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    const stale = host.setWorktreeReviewChecks("wt-a", [{ label: "old", severity: "info" }]);
    await flush();
    generation = 1;
    release(okFetch([worktree({ id: "wt-a" })]));
    await expect(stale).resolves.toBeUndefined();
    expect(h.deps.pluginWorktreeReviewChecks.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });
});

describe("createHost setTerminalStatus", () => {
  function withEmitter(h: Harness): ReturnType<typeof vi.fn> {
    const emitted = vi.fn();
    h.deps.emitTerminalStatuses = emitted;
    return emitted;
  }

  function sees(h: Harness, projectId: string | null, ...terminalIds: string[]): void {
    h.sendAgentsListWithProject.mockResolvedValue({
      projectId,
      agents: terminalIds.map((terminalId) => ({ terminalId })),
    });
  }

  it("marks a terminal the bound project's agents.list names, and publishes that project", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    sees(h, PROJECT_A, "term-1");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setTerminalStatus("term-1", { label: "INV-0042", tooltip: "Checkout" });

    expect(h.sendAgentsListWithProject).toHaveBeenCalledWith(PROJECT_A, PLUGIN_ID);
    expect(h.deps.pluginTerminalStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.get("term-1")).toEqual({
      label: "INV-0042",
      tooltip: "Checkout",
    });
    expect(emitted).toHaveBeenCalledWith(PLUGIN_ID, PROJECT_A);
  });

  it("files an app-global plugin's status under the project the answering view belongs to", async () => {
    const h = makeHarness();
    withEmitter(h);
    sees(h, "project-focused", "term-1");
    const { host } = createHost(h.deps, PLUGIN_ID, UNBOUND_PLUGIN_HOST_BINDING);

    await host.setTerminalStatus("term-1", { label: "x" });

    expect(h.deps.pluginTerminalStatuses.get(PLUGIN_ID)?.has("project-focused")).toBe(true);
  });

  it("rejects without agent:read, before reading anything", async () => {
    const h = makeHarness();
    h.deps.declaredCapabilities = () => new Set();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setTerminalStatus("term-1", { label: "x" })).rejects.toThrow(
      /PERMISSION_REQUIRED/
    );
    expect(h.sendAgentsListWithProject).not.toHaveBeenCalled();
  });

  it("rejects a terminal the list does not name and stores nothing", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    sees(h, PROJECT_A, "term-1");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setTerminalStatus("term-elsewhere", { label: "x" })).rejects.toThrow(
      /not a terminal this plugin can see/
    );
    expect(h.deps.pluginTerminalStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("rejects when no view answered, and leaves a shown status alone", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    sees(h, PROJECT_A, "term-1");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    await host.setTerminalStatus("term-1", { label: "up" });
    emitted.mockClear();

    sees(h, null);
    await expect(host.setTerminalStatus("term-1", null)).rejects.toThrow(/unavailable/);
    expect(h.deps.pluginTerminalStatuses.get(PLUGIN_ID)?.get(PROJECT_A)?.size).toBe(1);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("rejects an invalid status before reading anything", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setTerminalStatus("term-1", { label: "" })).rejects.toThrow(
      /setTerminalStatus: status.label must not be empty/
    );
    expect(h.sendAgentsListWithProject).not.toHaveBeenCalled();
  });

  it("clears, and sends nothing for an unchanged status", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    sees(h, PROJECT_A, "term-1");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setTerminalStatus("term-1", { label: "up" });
    await host.setTerminalStatus("term-1", { label: "up" });
    expect(emitted).toHaveBeenCalledTimes(1);

    await host.setTerminalStatus("term-1", null);
    expect(h.deps.pluginTerminalStatuses.size).toBe(0);
    expect(emitted).toHaveBeenCalledTimes(2);
  });

  it("drops a call whose plugin generation was cleared while it read", async () => {
    const h = makeHarness();
    const emitted = withEmitter(h);
    let generation = 0;
    h.deps.terminalStatusGeneration = () => generation;
    h.sendAgentsListWithProject.mockImplementation(async () => {
      generation += 1;
      return { projectId: PROJECT_A, agents: [{ terminalId: "term-1" }] };
    });
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await host.setTerminalStatus("term-1", { label: "x" });

    expect(h.deps.pluginTerminalStatuses.size).toBe(0);
    expect(emitted).not.toHaveBeenCalled();
  });

  it("refuses a call whose project closed while it read", async () => {
    const h = makeHarness();
    withEmitter(h);
    sees(h, PROJECT_A, "term-1");
    h.deps.isTerminalStatusProjectClosed = () => true;
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);

    await expect(host.setTerminalStatus("term-1", { label: "x" })).rejects.toThrow(/closed/);
    expect(h.deps.pluginTerminalStatuses.size).toBe(0);
  });

  it("keeps a set then a clear in call order", async () => {
    const h = makeHarness();
    withEmitter(h);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    let releaseFirst: (() => void) | undefined;
    h.sendAgentsListWithProject
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = () =>
              resolve({ projectId: PROJECT_A, agents: [{ terminalId: "term-1" }] });
          })
      )
      .mockResolvedValue({ projectId: PROJECT_A, agents: [{ terminalId: "term-1" }] });

    const set = host.setTerminalStatus("term-1", { label: "x" });
    const clear = host.setTerminalStatus("term-1", null);
    await flush();
    releaseFirst?.();
    await Promise.all([set, clear]);

    expect(h.deps.pluginTerminalStatuses.size).toBe(0);
  });

  it("stores a project plugin's command in its instance namespace", async () => {
    const instance = `project__${PROJECT_A}__acme.status`;
    const h = makeHarness();
    withEmitter(h);
    h.deps.plugins.set(instance, fakePlugin());
    sees(h, PROJECT_A, "term-1");
    const { host } = createHost(h.deps, instance, BOUND);

    await host.setTerminalStatus("term-1", { label: "Draft", command: "acme.status.open" });

    expect(h.deps.pluginTerminalStatuses.get(instance)?.get(PROJECT_A)?.get("term-1")).toEqual({
      label: "Draft",
      command: `${instance}.open`,
    });
  });

  it("keeps a chip the list omits until the cap needs its slot", async () => {
    const h = makeHarness();
    withEmitter(h);
    const ids = Array.from({ length: 256 }, (_, i) => `t-${i}`);
    sees(h, PROJECT_A, ...ids, "new");
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    for (const id of ids) await host.setTerminalStatus(id, { label: "x" });

    sees(h, PROJECT_A, ...ids.slice(1), "new");
    await host.setTerminalStatus("t-1", { label: "y" });
    expect(h.deps.pluginTerminalStatuses.get(PLUGIN_ID)!.get(PROJECT_A)!.has("t-0")).toBe(true);

    await host.setTerminalStatus("new", { label: "z" });
    const held = h.deps.pluginTerminalStatuses.get(PLUGIN_ID)!.get(PROJECT_A)!;
    expect(held.has("t-0")).toBe(false);
    expect(held.get("new")).toEqual({ label: "z" });
  });

  it("rejects, rather than throws, when the status cannot be read", async () => {
    const h = makeHarness();
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("boom");
        },
      }
    );
    await expect(host.setTerminalStatus("term-1", hostile as never)).rejects.toThrow(
      /could not be read/
    );
  });

  it("caps the terminals one plugin may mark in a project", async () => {
    const h = makeHarness();
    withEmitter(h);
    const ids = Array.from({ length: 257 }, (_, i) => `t-${i}`);
    sees(h, PROJECT_A, ...ids);
    const { host } = createHost(h.deps, PLUGIN_ID, BOUND);
    for (const id of ids.slice(0, 256)) await host.setTerminalStatus(id, { label: "x" });

    await expect(host.setTerminalStatus("t-256", { label: "x" })).rejects.toThrow(/at most 256/);
    await expect(host.setTerminalStatus("t-0", { label: "y" })).resolves.toBeUndefined();
  });
});
