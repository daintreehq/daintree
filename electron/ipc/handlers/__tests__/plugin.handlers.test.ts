import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setPluginAssistantReachSource } from "../../../services/plugin/pluginAssistantReach.js";
import { PLUGIN_INVOKE_MAX_ARGS_BYTES } from "../../../../shared/config/pluginBudgets.js";
import { access, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markAuditedHandlerFailure } from "../../../utils/pluginAuditMarker.js";

// `withContext` handlers read `event.sender.id`, so every invocation needs a
// sender-bearing event the way a real IPC call always has one.
const senderEvent = { sender: { id: 1 } };

const mockDispatchHandler = vi.fn();
const mockGetSettingValuesForUi = vi.fn();
const mockRevealSecretSettingForUi = vi.fn();
const mockListPlugins = vi.fn();
const mockSetEnabled = vi.fn();
const mockInstallPlugin = vi.fn();
const mockUninstallPlugin = vi.fn();
const mockCheckForUpdate = vi.fn();
const mockListPluginActions = vi.fn();
const mockRegisterPluginAction = vi.fn();
const mockUnregisterPluginAction = vi.fn();
const mockActivatePluginForView = vi.fn();
const mockGetActiveWorktreeIdForWindow =
  vi.fn<(windowId: number | undefined) => Promise<string | null>>();
const mockGetProjectForWebContents = vi.fn<(webContentsId: number) => string | null>();
const mockGetWindowForWebContents = vi.fn<(wc: { id: number }) => { id: number } | null>();
const mockIsCachedViewWebContents = vi.fn<(webContentsId: number) => boolean>();
const mockListProjectPlugins = vi.fn();
const mockSetProjectPluginTrust = vi.fn();
const mockGetProjectSurfacesSnapshot = vi.fn();
const mockSetProjectSurfaceChoice = vi.fn();
const mockSetProjectSurfaceChoices = vi.fn();
const mockActivateStagedProjectPlugin = vi.fn();
const mockSetProjectPluginMuted = vi.fn();
const mockGetProjectPluginVisibility = vi.fn();
const mockSetProjectPluginVisibility = vi.fn();
const mockGetInstalledPackageMode = vi.fn();
const mockSetProjectInstanceEnabled = vi.fn();
const mockGetProjectById = vi.fn<(projectId: string) => { path: string } | undefined>();

vi.mock("../../../services/ProjectStore.js", () => ({
  projectStore: { getProjectById: (projectId: string) => mockGetProjectById(projectId) },
}));
const mockSetPluginVisibilityDefault = vi.fn();
const mockReloadProjectPlugins = vi.fn();
const mockRestartPluginWorker = vi.fn();
const mockCancelPluginTask = vi.fn((_pluginId: string, _taskId: string) => true);
const mockDismissPluginTask = vi.fn((_pluginId: string, _taskId: string) => true);
const mockListPluginRuntimeStatuses = vi.fn();
const mockGetDataBackupSource = vi.fn();
const mockIsRemoteUnsupported = vi.fn<(pluginId: string) => boolean>();
const mockConnectAccountFromUi = vi.fn();
const mockSetAccountTokenFromUi = vi.fn();
const mockCancelAccountConnectFromUi = vi.fn();
const mockResolveActiveWorktreeIdForProject =
  vi.fn<(projectId: string) => Promise<string | null>>();

vi.mock("../../../services/plugin/pluginInvokeContext.js", () => ({
  resolveActiveWorktreeIdForProject: (projectId: string) =>
    mockResolveActiveWorktreeIdForProject(projectId),
}));

// plugin:invoke resolves the sender's project/worktree through the registry
// (#11297). Mocked so a test can register a sender without standing up a real
// BrowserWindow; unregistered senders fall through to null, which is what the
// pre-existing null-context assertions below rely on.
// Spread the real module rather than replacing it: a bare factory would drop
// every other export, so any transitive importer reaching for one gets
// `undefined` and fails far from here.
vi.mock("../../../window/webContentsRegistry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../window/webContentsRegistry.js")>()),
  getProjectForWebContents: (...args: [number]) => mockGetProjectForWebContents(...args),
  getWindowForWebContents: (...args: [{ id: number }]) => mockGetWindowForWebContents(...args),
  isCachedViewWebContents: (...args: [number]) => mockIsCachedViewWebContents(...args),
}));

// Per-project hiding of installed plugins, held in memory: the real overlay
// reads electron-store, which this suite does not stand up. Only the two reads
// the contribution selector makes are replaced, so the selector itself is real.
const hiddenPlugins = vi.hoisted(() => new Set<string>());
vi.mock("../../../services/plugin/projectPluginVisibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/plugin/projectPluginVisibility.js")>()),
  hasProjectPluginVisibilityOverrides: () => hiddenPlugins.size > 0,
  isPluginVisibleInProject: (pluginId: string, projectId: string | null) =>
    !hiddenPlugins.has(`${projectId}|${pluginId}`),
}));
function hidePluginInProject(projectId: string, pluginId: string): void {
  hiddenPlugins.add(`${projectId}|${pluginId}`);
}

const { mockStableArgsSha256, mockBoundedStableArgsSha256 } = vi.hoisted(() => ({
  mockStableArgsSha256: vi.fn(),
  mockBoundedStableArgsSha256: vi.fn(),
}));
vi.mock("../../../utils/pluginMcpHash.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/pluginMcpHash.js")>();
  mockStableArgsSha256.mockImplementation(actual.stableArgsSha256);
  mockBoundedStableArgsSha256.mockImplementation(actual.boundedStableArgsSha256);
  return {
    ...actual,
    stableArgsSha256: mockStableArgsSha256,
    boundedStableArgsSha256: mockBoundedStableArgsSha256,
  };
});

const { mockGetPluginRecipes, mockRecordPluginRecipeUse, mockUpdatePluginRecipeMetadata } =
  vi.hoisted(() => ({
    mockGetPluginRecipes: vi.fn(() => [] as unknown[]),
    mockRecordPluginRecipeUse: vi.fn(),
    mockUpdatePluginRecipeMetadata: vi.fn(),
  }));

const mockGetPluginTours = vi.hoisted(() => vi.fn((): unknown[] => []));
const silencedPlugins = vi.hoisted(() => new Set<string>());
vi.mock("../../../services/plugin/pluginNotificationSilences.js", () => ({
  getPluginNotificationSilences: () => [...silencedPlugins],
  setPluginNotificationSilenced: (pluginId: string, silenced: boolean) => {
    if (silenced) silencedPlugins.add(pluginId);
    else silencedPlugins.delete(pluginId);
    return [...silencedPlugins];
  },
}));
const mockMetricsRecordInvoke = vi.hoisted(() => vi.fn());
const {
  mockGetProjectLayoutSeed,
  mockAdvanceProjectLayoutSeed,
  mockReleaseProjectLayoutSeedClaim,
  mockGetProjectWelcome,
  mockSetProjectWelcome,
} = vi.hoisted(() => ({
  mockGetProjectLayoutSeed: vi.fn(),
  mockAdvanceProjectLayoutSeed: vi.fn(),
  mockReleaseProjectLayoutSeedClaim: vi.fn(),
  mockGetProjectWelcome: vi.fn(),
  mockSetProjectWelcome: vi.fn(),
}));

vi.mock("../../../services/plugin/projectApplicationWelcomes.js", () => ({
  getProjectWelcome: mockGetProjectWelcome,
  setProjectWelcome: mockSetProjectWelcome,
  isProjectWelcomeStatus: (value: unknown) => value === "skipped" || value === "completed",
  isWelcomeVersion: (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
}));

vi.mock("../../../services/plugin/projectLayoutSeeds.js", () => ({
  getProjectLayoutSeed: mockGetProjectLayoutSeed,
  advanceProjectLayoutSeed: mockAdvanceProjectLayoutSeed,
  releaseProjectLayoutSeedClaim: mockReleaseProjectLayoutSeedClaim,
  isProjectLayoutSeedStatus: (value: unknown) =>
    value === "pending" ||
    value === "offered" ||
    value === "applying" ||
    value === "failed" ||
    value === "settled",
  isProjectLayoutSeedOutcome: (value: unknown) =>
    value === "applied" || value === "opened" || value === "dismissed" || value === "ineligible",
}));

vi.mock("../../../services/PluginService.js", () => ({
  pluginService: {
    listPlugins: (...args: unknown[]) => mockListPlugins(...args),
    setEnabled: (...args: unknown[]) => mockSetEnabled(...args),
    installPlugin: (...args: unknown[]) => mockInstallPlugin(...args),
    uninstallPlugin: (...args: unknown[]) => mockUninstallPlugin(...args),
    checkForUpdate: (...args: unknown[]) => mockCheckForUpdate(...args),
    dispatchHandler: (...args: unknown[]) => mockDispatchHandler(...args),
    getSettingValuesForUi: (...args: unknown[]) => mockGetSettingValuesForUi(...args),
    revealSecretSettingForUi: (...args: unknown[]) => mockRevealSecretSettingForUi(...args),
    listPluginActions: (...args: unknown[]) => mockListPluginActions(...args),
    registerPluginAction: (...args: unknown[]) => mockRegisterPluginAction(...args),
    unregisterPluginAction: (...args: unknown[]) => mockUnregisterPluginAction(...args),
    activatePluginForView: (...args: unknown[]) => mockActivatePluginForView(...args),
    getActiveWorktreeIdForWindow: (windowId: number | undefined) =>
      mockGetActiveWorktreeIdForWindow(windowId),
    // No-op for tests that don't care about implicit activation; the IPC
    // handler awaits it before resolving the impl set.
    activatePluginsForFileDecorationScope: vi.fn().mockResolvedValue(undefined),
    listWorktreeDeleteNoteSources: vi.fn(() => []),
    getWorktreeDeleteNotes: vi.fn().mockResolvedValue(null),
    // The pull handlers (getActions / getPanelKinds / toolbarButtons, …)
    // await waitForCatalog() so a renderer that mounts before the startup scan
    // settles still gets a populated snapshot; only diagnostics waits for full
    // startup. Resolved-immediately unless a test exercises a gate.
    waitForInit: vi.fn().mockResolvedValue(undefined),
    waitForCatalog: vi.fn().mockResolvedValue(undefined),
    waitForCatalogWithin: vi.fn().mockResolvedValue(undefined),
    getPluginRecipes: () => mockGetPluginRecipes(),
    getPluginTours: () => mockGetPluginTours(),
    recordPluginRecipeUse: (recipeId: string, timestamp: number) =>
      mockRecordPluginRecipeUse(recipeId, timestamp),
    updatePluginRecipeMetadata: (recipeId: string, updates: unknown) =>
      mockUpdatePluginRecipeMetadata(recipeId, updates),
    listProjectPlugins: (...args: unknown[]) => mockListProjectPlugins(...args),
    setProjectPluginTrust: (...args: unknown[]) => mockSetProjectPluginTrust(...args),
    getProjectSurfacesSnapshot: (...args: unknown[]) => mockGetProjectSurfacesSnapshot(...args),
    setProjectSurfaceChoice: (...args: unknown[]) => mockSetProjectSurfaceChoice(...args),
    setProjectSurfaceChoices: (...args: unknown[]) => mockSetProjectSurfaceChoices(...args),
    activateStagedProjectPlugin: (...args: unknown[]) => mockActivateStagedProjectPlugin(...args),
    setProjectPluginMuted: (...args: unknown[]) => mockSetProjectPluginMuted(...args),
    getProjectPluginVisibility: (...args: unknown[]) => mockGetProjectPluginVisibility(...args),
    setProjectPluginVisibility: (...args: unknown[]) => mockSetProjectPluginVisibility(...args),
    getInstalledPackageMode: (...args: unknown[]) => mockGetInstalledPackageMode(...args),
    setProjectInstanceEnabled: (...args: unknown[]) => mockSetProjectInstanceEnabled(...args),
    setPluginVisibilityDefault: (...args: unknown[]) => mockSetPluginVisibilityDefault(...args),
    reloadProjectPlugins: (...args: unknown[]) => mockReloadProjectPlugins(...args),
    restartPluginWorker: (...args: unknown[]) => mockRestartPluginWorker(...args),
    cancelPluginTask: (pluginId: string, taskId: string) => mockCancelPluginTask(pluginId, taskId),
    dismissPluginTask: (pluginId: string, taskId: string) =>
      mockDismissPluginTask(pluginId, taskId),
    listPluginRuntimeStatuses: (...args: unknown[]) => mockListPluginRuntimeStatuses(...args),
    getDataBackupSource: (...args: unknown[]) => mockGetDataBackupSource(...args),
    metrics: { recordInvoke: (...args: unknown[]) => mockMetricsRecordInvoke(...args) },
    isRemoteUnsupported: (pluginId: string) => mockIsRemoteUnsupported(pluginId),
    connectAccountFromUi: (...args: unknown[]) => mockConnectAccountFromUi(...args),
    setAccountTokenFromUi: (...args: unknown[]) => mockSetAccountTokenFromUi(...args),
    cancelAccountConnectFromUi: (...args: unknown[]) => mockCancelAccountConnectFromUi(...args),
    getPluginDisplayName: (pluginId: string) =>
      pluginId === "acme.tools" ? "Acme Tools" : pluginId.split("__").at(-1),
  },
}));

const mockGetPluginToolbarButtonIds = vi.fn();
const mockGetToolbarButtonConfig = vi.fn();
vi.mock("../../../../shared/config/toolbarButtonRegistry.js", () => ({
  getPluginToolbarButtonIds: (...args: unknown[]) => mockGetPluginToolbarButtonIds(...args),
  getToolbarButtonConfig: (...args: unknown[]) => mockGetToolbarButtonConfig(...args),
}));

const mockGetPluginMenuItems = vi.fn();
vi.mock("../../../services/pluginMenuRegistry.js", () => ({
  getPluginMenuItems: (...args: unknown[]) => mockGetPluginMenuItems(...args),
}));

const mockGetPluginContextMenuItems = vi.fn();
vi.mock("../../../services/pluginContextMenuRegistry.js", () => ({
  getPluginContextMenuItems: (...args: unknown[]) => mockGetPluginContextMenuItems(...args),
}));

const mockGetRegisteredForgeProviders = vi.fn();
vi.mock("../../../services/forgeProviderRegistry.js", () => ({
  getRegisteredForgeProviders: (...args: unknown[]) => mockGetRegisteredForgeProviders(...args),
}));

const mockGetFileDecorationImpls = vi.fn();
const mockHasForgeGatedFileDecorations = vi.fn((_scope: string) => false);
vi.mock("../../../services/fileDecorationRegistry.js", () => ({
  getFileDecorationImpls: (...args: unknown[]) => mockGetFileDecorationImpls(...args),
  hasForgeGatedFileDecorations: (scope: string) => mockHasForgeGatedFileDecorations(scope),
}));

const mockResolveProjectForgeProvider = vi.fn();
vi.mock("../forgeResolution.js", () => ({
  resolveProjectForgeProvider: (...args: unknown[]) => mockResolveProjectForgeProvider(...args),
}));

const mockAuditAppend = vi.fn();
const mockAuditClear = vi.fn();
vi.mock("../../../services/PluginActionAuditService.js", () => ({
  getPluginActionAuditService: () => ({ append: mockAuditAppend, clear: mockAuditClear }),
}));

const mockIpcMainHandle = vi.fn();
const mockIpcMainRemoveHandler = vi.fn();
const mockShowOpenDialog = vi.fn();
const mockShowSaveDialog = vi.fn();
const mockGetPath = vi.fn();
const mockGetFocusedWindow = vi.fn();
const mockNetFetch = vi.fn();
vi.mock("electron", () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args),
  },
  ipcMain: {
    handle: (...args: unknown[]) => mockIpcMainHandle(...args),
    removeHandler: (...args: unknown[]) => mockIpcMainRemoveHandler(...args),
  },
  dialog: {
    showOpenDialog: (...args: unknown[]) => mockShowOpenDialog(...args),
    showSaveDialog: (...args: unknown[]) => mockShowSaveDialog(...args),
  },
  BrowserWindow: {
    getFocusedWindow: (...args: unknown[]) => mockGetFocusedWindow(...args),
  },
  // Electron's own net.fetch rejects every manual-mode redirect (#16855), so a
  // download wired back to it fails here instead of reaching the scripted stub.
  net: {
    fetch: vi.fn(async () => {
      throw new Error("Redirect was cancelled");
    }),
  },
}));
// URL downloads fetch through the manual-redirect adapter over `net.request`;
// route it to the stub so each case still scripts every hop.
vi.mock("../../../utils/netManualRedirectFetch.js", () => ({
  createManualRedirectFetch: () => (url: string, init?: RequestInit) => mockNetFetch(url, init),
}));

import { registerPluginHandlers } from "../plugin.js";
import { notifyIpcEnvelopeRejected } from "../../envelopeRejections.js";
import { PluginPayloadTooLargeError } from "../../../services/plugin/pluginPayloadLimits.js";
import { PLUGIN_AUDIT_ARGS_HASH_MAX_BYTES } from "../../../services/plugin/pluginAuditArgsHash.js";
import { _resetIpcGuardForTesting, markIpcSecurityReady } from "../../ipcGuard.js";
import { PluginInvokeOwnershipError } from "../../../services/plugin/PluginInvokeErrors.js";
import { pluginInstallJobs } from "../../../services/plugin/PluginInstallJobRegistry.js";
import {
  clearAllPluginContributionScopes,
  setPluginContributionScope,
} from "../../../services/plugin/PluginContributionBroadcaster.js";
import {
  clearPluginCustomIconsForTests,
  registerPluginCustomIcons,
} from "../../../../shared/config/pluginCustomIconRegistry.js";
import { markProjectlessView } from "../../../window/projectlessViews.js";
import {
  clearPluginHostedViewRegistry,
  registerPluginHostedViews,
} from "../../../services/plugin/PluginHostedViewRegistry.js";
import type { PluginHostedViewDescriptor } from "../../../../shared/types/plugin.js";
import { MAX_PROJECT_SURFACE_UPDATES } from "../../../../shared/types/plugin.js";
import { _resetRemoteServicesForTest, registerRemoteService } from "../../../remote/runtime.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetPluginToolbarButtonIds.mockReturnValue([]);
  mockGetToolbarButtonConfig.mockReturnValue(undefined);
  mockGetPluginMenuItems.mockReturnValue([]);
  mockGetPluginContextMenuItems.mockReturnValue([]);
  mockListPluginActions.mockReturnValue([]);
  mockGetRegisteredForgeProviders.mockReturnValue([]);
  mockGetFileDecorationImpls.mockReturnValue([]);
  mockGetFocusedWindow.mockReturnValue(null);
  mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
  mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.my-plugin" });
  mockRestartPluginWorker.mockReset().mockResolvedValue(null);
  mockListPluginRuntimeStatuses.mockReset().mockReturnValue([]);
  mockNetFetch.mockReset();
  // Default: the sender is not a registered project view, so plugin:invoke
  // resolves a null project / no window — the pre-#11297 context shape.
  mockGetProjectForWebContents.mockReturnValue(null);
  mockGetWindowForWebContents.mockReturnValue(null);
  mockIsCachedViewWebContents.mockReturnValue(false);
  mockGetActiveWorktreeIdForWindow.mockResolvedValue(null);
  clearAllPluginContributionScopes();
  hiddenPlugins.clear();
  _resetIpcGuardForTesting();
  markIpcSecurityReady();
});

describe("registerPluginHandlers", () => {
  it("throws before registering any handler when invoked before enforceIpcSenderValidation", () => {
    _resetIpcGuardForTesting();
    expect(() => registerPluginHandlers()).toThrow(
      /registered before enforceIpcSenderValidation\(\) was called/
    );
    expect(mockIpcMainHandle).not.toHaveBeenCalledWith("plugin:invoke", expect.any(Function));
  });

  it("cleanup removes all handlers", () => {
    const cleanup = registerPluginHandlers();
    cleanup();
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:list");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:install-from-path");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:preview-from-url");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:invoke");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:toolbar-buttons");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:validate-action-ids");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:actions-get");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:actions-register");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:actions-unregister");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:panel-kinds-get");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:agents-get");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:forge-providers-get");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:context-providers-get");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:context-provider-search");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:context-references-resolve");
    expect(mockIpcMainRemoveHandler).toHaveBeenCalledWith("plugin:context-providers-enabled-set");
  });

  it("PLUGIN_LIST answers only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    registerPluginHandlers();
    const listHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:list"
    )![1] as (...args: unknown[]) => unknown;
    const inFlight = listHandler() as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockListPlugins).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockListPlugins).toHaveBeenCalledTimes(1);
  });

  it("PLUGIN_SET_ENABLED applies only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    registerPluginHandlers();
    const setEnabledHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:set-enabled"
    )![1] as (...args: unknown[]) => unknown;
    const inFlight = setEnabledHandler({}, "daintree.github", true) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockSetEnabled).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockSetEnabled).toHaveBeenCalledWith("daintree.github", true);
  });

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("PLUGIN_ACTIVATE_FOR_VIEW resolves on success and throws the cause on failure (#10618)", async () => {
    const handler = getHandler("plugin:activate-for-view");

    // Success: the handler resolves undefined (#6020 — IPC handlers return void
    // on success rather than an { ok } envelope) so the renderer proceeds to
    // import. A plain activation must NOT ask for a recovery generation (#11728)
    // — that would mint a second module namespace on every first mount.
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await expect(handler(senderEvent, "acme.demo.viewer")).resolves.toBeUndefined();
    // The behavioral half — the kind is forwarded and recovery is NOT requested.
    // Asserted as "falsy" rather than literal `false` so normalizing to
    // `undefined` stays green: what matters is that a first mount can't burn a
    // second module namespace, not which falsy value expresses that.
    expect(mockActivatePluginForView.mock.calls[0]![0]).toBe("acme.demo.viewer");
    expect(mockActivatePluginForView.mock.calls[0]![1]).toBeFalsy();

    // Failure: the handler throws so the IPC call rejects and the renderer's
    // PluginViewHost surfaces the real activation cause. The thrown message
    // carries the underlying error text.
    mockActivatePluginForView.mockResolvedValueOnce({ ok: false, error: "activate-boom" });
    await expect(handler(senderEvent, "acme.demo.viewer")).rejects.toThrow(/activate-boom/);
  });

  it("PLUGIN_ACTIVATE_FOR_VIEW forwards a recovery request and returns the minted path (#11728)", async () => {
    const handler = getHandler("plugin:activate-for-view");

    // The renderer's retry-after-import-failure path. Only main may build the
    // replacement URL, so the handler's job is to forward the request and hand
    // back whatever the service minted — unchanged.
    mockActivatePluginForView.mockResolvedValueOnce({
      ok: true,
      recoveryComponentPath: "plugin://acme.demo/__dtv-9/dist/view.js",
    });
    await expect(handler(senderEvent, "acme.demo.viewer", true)).resolves.toBe(
      "plugin://acme.demo/__dtv-9/dist/view.js"
    );
    expect(mockActivatePluginForView).toHaveBeenCalledWith("acme.demo.viewer", true);

    // A recovery request the service declines (PTY panel, view-less kind) still
    // resolves — the renderer falls back to the path it already has.
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await expect(handler(senderEvent, "acme.demo.viewer", true)).resolves.toBeUndefined();

    // Only a real `true` requests recovery. A truthy non-boolean arriving over
    // IPC must not mint a namespace, so the flag is compared by identity rather
    // than coerced.
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await handler(senderEvent, "acme.demo.viewer", "yes");
    expect(mockActivatePluginForView.mock.calls.at(-1)![1]).toBe(false);
  });

  it("PLUGIN_INSTALL_FROM_FILE returns cancelled when the picker is dismissed", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const handler = getHandler("plugin:install-from-file");
    const result = await handler({ sender: { id: 1 } });
    expect(result).toEqual({ status: "cancelled" });
  });

  it("PLUGIN_INSTALL_FROM_FILE filters the picker to .dntr archives", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const handler = getHandler("plugin:install-from-file");
    await handler({ sender: { id: 1 } });
    const opts = mockShowOpenDialog.mock.calls[0]![0] as {
      filters: Array<{ extensions: string[] }>;
    };
    expect(opts.filters[0]!.extensions).toEqual(["dntr"]);
  });

  it("PLUGIN_INSTALL_FROM_FILE routes the picked file through the path validator + installer", async () => {
    const file = join(tmpdir(), `plugin-picked-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] });
    mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.picked" });
    try {
      const handler = getHandler("plugin:install-from-file");
      const result = await handler({ sender: { id: 1 } });
      expect(mockInstallPlugin).toHaveBeenCalledWith(file);
      expect(result).toEqual({ status: "installed", pluginId: "acme.picked" });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_INSTALL_FROM_FILE rejects a picked non-.dntr file via the shared validator", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["/tmp/not-a-plugin.txt"] });
    const handler = getHandler("plugin:install-from-file");
    const result = await handler({ sender: { id: 1 } });
    expect(result).toEqual({
      status: "failed",
      errors: [{ code: "archive_invalid", message: "Only .dntr files can be installed" }],
    });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_PICK_PATH returns the chosen directory path", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: ["/Users/x/notes"] });
    const handler = getHandler("plugin:pick-path");
    const result = await handler({ sender: { id: 1 } }, "acme.notes", { kind: "directory" });
    expect(result).toBe("/Users/x/notes");
    const opts = mockShowOpenDialog.mock.calls[0]![0] as { properties: string[] };
    expect(opts.properties).toEqual(["openDirectory"]);
  });

  it("PLUGIN_PICK_PATH returns null when the picker is dismissed", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const handler = getHandler("plugin:pick-path");
    const result = await handler({ sender: { id: 1 } }, "acme.notes", { kind: "file" });
    expect(result).toBeNull();
  });

  it("PLUGIN_PICK_PATH passes file filters and openFile for a file pick", async () => {
    mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const handler = getHandler("plugin:pick-path");
    await handler({ sender: { id: 1 } }, "acme.notes", {
      kind: "file",
      filters: [{ name: "Docs", extensions: ["json", "md"] }],
    });
    const opts = mockShowOpenDialog.mock.calls[0]![0] as {
      properties: string[];
      filters: Array<{ extensions: string[] }>;
    };
    expect(opts.properties).toEqual(["openFile"]);
    expect(opts.filters[0]!.extensions).toEqual(["json", "md"]);
  });

  it("PLUGIN_PICK_PATH rejects an invalid pluginId", async () => {
    const handler = getHandler("plugin:pick-path");
    await expect(
      handler({ sender: { id: 1 } }, "not a scoped name", { kind: "directory" })
    ).rejects.toThrow(/scoped plugin name/);
    expect(mockShowOpenDialog).not.toHaveBeenCalled();
  });

  it("PLUGIN_PATH_EXISTS resolves true for an existing path and false for a missing one", async () => {
    const handler = getHandler("plugin:path-exists");
    const present = join(tmpdir(), `plugin-path-exists-${process.pid}.tmp`);
    await writeFile(present, "x");
    try {
      await expect(handler({ sender: { id: 1 } }, "acme.notes", present)).resolves.toBe(true);
      await expect(
        handler({ sender: { id: 1 } }, "acme.notes", join(tmpdir(), "definitely-missing-xyz"))
      ).resolves.toBe(false);
    } finally {
      await rm(present, { force: true });
    }
  });

  it("PLUGIN_PATH_EXISTS resolves false for a non-absolute path instead of throwing", async () => {
    const handler = getHandler("plugin:path-exists");
    await expect(handler({ sender: { id: 1 } }, "acme.notes", "relative/path")).resolves.toBe(
      false
    );
  });

  it("PLUGIN_INSTALL_FROM_URL rejects an empty URL without claiming not-implemented", async () => {
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "  ");
    expect(result).toEqual({ status: "invalid-url" });
  });

  // --- Install-from-URL bounded fetch (F24) ---

  function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }

  function mockResponse(opts: {
    ok?: boolean;
    status?: number;
    headers?: Record<string, string>;
    body?: ReadableStream<Uint8Array> | null;
  }) {
    const headerMap = new Map<string, string>(
      Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    return {
      ok: opts.ok ?? true,
      status: opts.status ?? 200,
      headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
      // Honor an explicit `body: null`; only default when the key is absent.
      body: "body" in opts ? opts.body : streamFromChunks([new Uint8Array([1, 2, 3])]),
    };
  }

  function abortError(name: "AbortError" | "TimeoutError" = "AbortError"): DOMException {
    return new DOMException("The operation was aborted", name);
  }

  it("PLUGIN_INSTALL_FROM_URL installs a zip archive and passes url provenance", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" } })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/p.dntr");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
    expect(mockInstallPlugin).toHaveBeenCalledTimes(1);
    const [archivePath, opts] = mockInstallPlugin.mock.calls[0] as [string, unknown];
    expect(archivePath).toMatch(/daintree-plugin-.*\.dntr$/);
    expect(opts).toEqual({ source: "url", originalUrl: "https://example.com/p.dntr" });
  });

  // #12612: a confirmed update carries the reviewed archive's identity + digest
  // so the installer can refuse whatever else the second download returns.
  const REVIEWED = { pluginId: "acme.my-plugin", archiveHash: "a".repeat(64) };

  it("PLUGIN_INSTALL_FROM_URL forwards a reviewed-update expectation to the installer", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" } })
    );
    const handler = getHandler("plugin:install-from-url");
    await handler(
      { sender: { id: 1 } },
      "https://example.com/p.dntr",
      undefined,
      // Extra keys from the renderer are dropped, not passed through.
      { ...REVIEWED, smuggled: true }
    );
    const [, opts] = mockInstallPlugin.mock.calls[0] as [string, unknown];
    // A binding with no `kind` is an update, and reaches the installer saying so.
    expect(opts).toEqual({
      source: "url",
      originalUrl: "https://example.com/p.dntr",
      expected: { kind: "update", ...REVIEWED },
    });
  });

  // #16342: a fresh install can be held to a digest reviewed elsewhere, with or
  // without the plugin id it should carry.
  it.each([
    [
      "with a plugin id",
      { kind: "install", pluginId: "acme.my-plugin", archiveHash: "b".repeat(64) },
    ],
    ["with only a digest", { kind: "install", archiveHash: "b".repeat(64) }],
  ])("PLUGIN_INSTALL_FROM_URL forwards a fresh-install binding %s", async (_label, binding) => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" } })
    );
    const handler = getHandler("plugin:install-from-url");
    await handler({ sender: { id: 1 } }, "https://example.com/p.dntr", undefined, {
      ...binding,
      smuggled: true,
    });
    const [, opts] = mockInstallPlugin.mock.calls[0] as [string, unknown];
    expect(opts).toEqual({
      source: "url",
      originalUrl: "https://example.com/p.dntr",
      expected: binding,
    });
  });

  it.each([
    ["null", null],
    ["a non-object", "acme.my-plugin"],
    ["a missing hash", { pluginId: "acme.my-plugin" }],
    ["an empty hash", { pluginId: "acme.my-plugin", archiveHash: "" }],
    ["a non-string hash", { pluginId: "acme.my-plugin", archiveHash: 42 }],
    ["a short hash", { pluginId: "acme.my-plugin", archiveHash: "a".repeat(63) }],
    ["a non-string plugin id", { pluginId: 7, archiveHash: "a".repeat(64) }],
    ["a missing plugin id", { archiveHash: "a".repeat(64) }],
    ["an empty object", {}],
    ["an array", ["acme.my-plugin", "a".repeat(64)]],
    ["an uppercase hash", { pluginId: "acme.my-plugin", archiveHash: "A".repeat(64) }],
    ["an unscoped plugin id", { pluginId: "../victim", archiveHash: "a".repeat(64) }],
    [
      "an unknown kind",
      { kind: "replace", pluginId: "acme.my-plugin", archiveHash: "a".repeat(64) },
    ],
    ["a fresh install with no hash", { kind: "install", pluginId: "acme.my-plugin" }],
    [
      "a fresh install with an unscoped id",
      { kind: "install", pluginId: "../victim", archiveHash: "a".repeat(64) },
    ],
    [
      "a fresh install with a null id",
      { kind: "install", pluginId: null, archiveHash: "a".repeat(64) },
    ],
  ])(
    "PLUGIN_INSTALL_FROM_URL refuses %s expectation without downloading",
    async (_label, expected) => {
      const handler = getHandler("plugin:install-from-url");
      const result = (await handler(
        { sender: { id: 1 } },
        "https://example.com/p.dntr",
        undefined,
        expected
      )) as { status: string; errors: Array<{ code: string }> };
      // Failing closed: a broken binding must never degrade to an unbound install.
      expect(result.status).toBe("failed");
      expect(result.errors[0]!.code).toBe("archive_mismatch");
      expect(mockNetFetch).not.toHaveBeenCalled();
      expect(mockInstallPlugin).not.toHaveBeenCalled();
    }
  );

  // #16776: the review step downloads and reads, and never installs.
  it("PLUGIN_PREVIEW_FROM_URL is registered and refuses an empty URL", async () => {
    const handler = getHandler("plugin:preview-from-url");
    await expect(handler({ sender: { id: 1 } }, "  ")).resolves.toEqual({
      status: "invalid-url",
    });
    expect(mockNetFetch).not.toHaveBeenCalled();
  });

  it("PLUGIN_PREVIEW_FROM_URL never reaches the installer, whatever it downloads", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" } })
    );
    const handler = getHandler("plugin:preview-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("archive_invalid");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL keeps the download on disk until the installer settles", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" } })
    );
    const exists = (p: string) =>
      access(p).then(
        () => true,
        () => false
      );
    let presentMidInstall = true;
    let downloadPath = "";
    mockInstallPlugin.mockImplementationOnce(async (archivePath: string) => {
      downloadPath = archivePath;
      // The real installer yields for the install lock before it reads the
      // file. Watch for a while: a cleanup that races ahead (a bare `return`
      // inside the handler's try/finally) unlinks it within a few ms.
      for (let i = 0; i < 20 && presentMidInstall; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        presentMidInstall = await exists(archivePath);
      }
      return { status: "installed", pluginId: "acme.my-plugin" };
    });
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/p.dntr");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
    expect(presentMidInstall).toBe(true);
    // ...and still reaped once the install is done.
    expect(await exists(downloadPath)).toBe(false);
  });

  // The accepted MIME set is shared with the update-check flow (T4) so a server
  // that passes one path's gate passes the other's too. octet-stream / x-zip
  // are accepted on their own MIME now — no `.dntr` suffix needed.
  it.each(["application/octet-stream", "application/x-zip", "application/x-dntr"])(
    "PLUGIN_INSTALL_FROM_URL accepts the shared archive content type %s on a non-.dntr URL",
    async (contentType) => {
      mockNetFetch.mockResolvedValue(mockResponse({ headers: { "content-type": contentType } }));
      const handler = getHandler("plugin:install-from-url");
      const result = await handler({ sender: { id: 1 } }, "https://example.com/download");
      expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
    }
  );

  it("PLUGIN_INSTALL_FROM_URL falls back to the .dntr suffix for an unrecognised MIME", async () => {
    mockNetFetch.mockResolvedValue(mockResponse({ headers: { "content-type": "text/html" } }));
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/p.dntr");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
  });

  it("PLUGIN_INSTALL_FROM_URL accepts application/zip with a charset parameter", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip; charset=utf-8" } })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/download");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
  });

  it("PLUGIN_INSTALL_FROM_URL rejects a near-miss MIME like application/zipper", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zipper" } })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/download")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("content_type_rejected");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL returns fetch_failed when the response has no body", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({ headers: { "content-type": "application/zip" }, body: null })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("fetch_failed");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL accepts a stream of exactly the 30 MB cap", async () => {
    const atCap = new Uint8Array(30 * 1024 * 1024);
    mockNetFetch.mockResolvedValue(
      mockResponse({
        headers: { "content-type": "application/zip" },
        body: streamFromChunks([atCap]),
      })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/p.dntr");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
    // Writing the full 30 MB to a real temp file and hashing it back is slow on
    // Windows CI (disk + Defender), so this boundary case gets a wider timeout.
  }, 60_000);

  it("PLUGIN_INSTALL_FROM_URL aborts a stream one byte over the cap", async () => {
    const overCap = new Uint8Array(30 * 1024 * 1024 + 1);
    mockNetFetch.mockResolvedValue(
      mockResponse({
        headers: { "content-type": "application/zip" },
        body: streamFromChunks([overCap]),
      })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("size_exceeded");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL rejects an unknown MIME with no .dntr suffix", async () => {
    mockNetFetch.mockResolvedValue(mockResponse({ headers: { "content-type": "text/html" } }));
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/oops");
    expect(result).toEqual({
      status: "failed",
      errors: [{ code: "content_type_rejected", message: expect.any(String) }],
    });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL returns fetch_failed on a non-2xx response", async () => {
    mockNetFetch.mockResolvedValue(mockResponse({ ok: false, status: 404 }));
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("fetch_failed");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL returns fetch_failed on a network error", async () => {
    mockNetFetch.mockRejectedValue(new Error("ENOTFOUND"));
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("fetch_failed");
  });

  it("PLUGIN_INSTALL_FROM_URL returns fetch_timeout when the request aborts", async () => {
    mockNetFetch.mockRejectedValue(abortError("AbortError"));
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("fetch_timeout");
  });

  it("PLUGIN_INSTALL_FROM_URL rejects when Content-Length exceeds the cap", async () => {
    mockNetFetch.mockResolvedValue(
      mockResponse({
        headers: {
          "content-type": "application/zip",
          "content-length": String(31 * 1024 * 1024),
        },
      })
    );
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("size_exceeded");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_URL rejects a non-http(s) scheme as invalid-url", async () => {
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "file:///etc/passwd");
    expect(result).toEqual({ status: "invalid-url" });
    expect(mockNetFetch).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.0.0.1/p.dntr",
    "https://localhost/p.dntr",
    "http://169.254.169.254/latest/meta-data",
    "https://192.168.1.10/p.dntr",
    "http://[::1]/p.dntr",
    "https://10.0.0.5/p.dntr",
  ])("PLUGIN_INSTALL_FROM_URL rejects private/loopback host %s as invalid-url", async (url) => {
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, url);
    expect(result).toEqual({ status: "invalid-url" });
    expect(mockNetFetch).not.toHaveBeenCalled();
  });

  it.each([
    "https://user:pass@example.com/p.dntr",
    "https://:pass@example.com/p.dntr",
    "https://user@example.com/p.dntr",
  ])(
    "PLUGIN_INSTALL_FROM_URL rejects an embedded-credentials URL %s as invalid-url",
    async (url) => {
      const handler = getHandler("plugin:install-from-url");
      const result = await handler({ sender: { id: 1 } }, url);
      expect(result).toEqual({ status: "invalid-url" });
      // Never fetched, so the credentials are never sent or persisted as
      // installer originalUrl provenance.
      expect(mockNetFetch).not.toHaveBeenCalled();
      expect(mockInstallPlugin).not.toHaveBeenCalled();
    }
  );

  it("PLUGIN_INSTALL_FROM_URL follows a public→public redirect and revalidates each hop", async () => {
    // First hop 302s to another public host; the second hop serves the archive.
    mockNetFetch
      .mockResolvedValueOnce(
        mockResponse({ status: 302, headers: { location: "https://cdn.example.net/p.dntr" } })
      )
      .mockResolvedValueOnce(mockResponse({ headers: { "content-type": "application/zip" } }));
    const handler = getHandler("plugin:install-from-url");
    const result = await handler({ sender: { id: 1 } }, "https://example.com/p.dntr");
    expect(result).toEqual({ status: "installed", pluginId: "acme.my-plugin" });
    expect(mockNetFetch).toHaveBeenCalledTimes(2);
    // Redirects are followed manually so each hop can be revalidated.
    for (const call of mockNetFetch.mock.calls) {
      expect((call[1] as { redirect?: string }).redirect).toBe("manual");
    }
  });

  it.each([
    "http://127.0.0.1/p.dntr",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/p.dntr",
    "https://localhost/p.dntr",
  ])(
    "PLUGIN_INSTALL_FROM_URL rejects a redirect to a private host %s (SSRF)",
    async (privateTarget) => {
      mockNetFetch.mockResolvedValueOnce(
        mockResponse({ status: 302, headers: { location: privateTarget } })
      );
      const handler = getHandler("plugin:install-from-url");
      const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
        status: string;
        errors: Array<{ code: string }>;
      };
      expect(result.status).toBe("failed");
      expect(result.errors[0]!.code).toBe("fetch_failed");
      // The first hop was fetched but the private redirect target never was.
      expect(mockNetFetch).toHaveBeenCalledTimes(1);
      expect(mockInstallPlugin).not.toHaveBeenCalled();
    }
  );

  it("PLUGIN_INSTALL_FROM_URL rejects a redirect chain that exceeds the hop cap", async () => {
    // Every hop redirects to another public host — the guard caps the chain.
    mockNetFetch.mockImplementation(() =>
      Promise.resolve(
        mockResponse({ status: 302, headers: { location: "https://example.org/next.dntr" } })
      )
    );
    const handler = getHandler("plugin:install-from-url");
    const result = (await handler({ sender: { id: 1 } }, "https://example.com/p.dntr")) as {
      status: string;
      errors: Array<{ code: string }>;
    };
    expect(result.status).toBe("failed");
    expect(result.errors[0]!.code).toBe("fetch_failed");
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_PATH rejects an empty path without touching the installer", async () => {
    const handler = getHandler("plugin:install-from-path");
    const result = await handler({ sender: { id: 1 } }, "");
    expect(result).toEqual({
      status: "failed",
      errors: [{ code: "archive_invalid", message: expect.any(String) }],
    });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_PATH rejects a relative path", async () => {
    const handler = getHandler("plugin:install-from-path");
    const result = await handler({ sender: { id: 1 } }, "relative/plugin.dntr");
    expect(result).toMatchObject({ status: "failed", errors: [{ code: "archive_invalid" }] });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_PATH rejects a non-.dntr extension", async () => {
    const handler = getHandler("plugin:install-from-path");
    const result = await handler({ sender: { id: 1 } }, "/tmp/not-a-plugin.txt");
    expect(result).toEqual({
      status: "failed",
      errors: [{ code: "archive_invalid", message: "Only .dntr files can be installed" }],
    });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_PATH fails when the file can't be read", async () => {
    const handler = getHandler("plugin:install-from-path");
    const result = await handler({ sender: { id: 1 } }, "/tmp/does-not-exist-9295.dntr");
    expect(result).toMatchObject({ status: "failed", errors: [{ code: "archive_invalid" }] });
    expect(mockInstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_INSTALL_FROM_PATH rejects a file without the ZIP magic bytes", async () => {
    const file = join(tmpdir(), `plugin-bad-magic-${process.pid}.dntr`);
    await writeFile(file, Buffer.from("not a zip"));
    try {
      const handler = getHandler("plugin:install-from-path");
      const result = await handler({ sender: { id: 1 } }, file);
      expect(result).toMatchObject({ status: "failed", errors: [{ code: "archive_invalid" }] });
      expect(mockInstallPlugin).not.toHaveBeenCalled();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_INSTALL_FROM_PATH delegates to installPlugin for a valid .dntr archive", async () => {
    const file = join(tmpdir(), `plugin-good-magic-${process.pid}.dntr`);
    // ZIP local-file-header signature + filler so the 4-byte read succeeds.
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
    mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.dropped" });
    try {
      const handler = getHandler("plugin:install-from-path");
      const result = await handler({ sender: { id: 1 } }, file);
      expect(mockInstallPlugin).toHaveBeenCalledWith(file);
      expect(result).toEqual({ status: "installed", pluginId: "acme.dropped" });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_INSTALL_FROM_PATH accepts an uppercase .DNTR extension", async () => {
    const file = join(tmpdir(), `plugin-upper-${process.pid}.DNTR`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.upper" });
    try {
      const handler = getHandler("plugin:install-from-path");
      const result = await handler({ sender: { id: 1 } }, file);
      expect(mockInstallPlugin).toHaveBeenCalledWith(file);
      expect(result).toEqual({ status: "installed", pluginId: "acme.upper" });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_INSTALL rejects a file without the ZIP magic bytes", async () => {
    const file = join(tmpdir(), `plugin-install-bad-magic-${process.pid}.dntr`);
    await writeFile(file, Buffer.from("not a zip"));
    try {
      const handler = getHandler("plugin:install");
      const result = await handler({}, file);
      expect(result).toMatchObject({ status: "failed", errors: [{ code: "archive_invalid" }] });
      expect(mockInstallPlugin).not.toHaveBeenCalled();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_INSTALL delegates to installPlugin for a valid .dntr archive", async () => {
    const file = join(tmpdir(), `plugin-install-good-magic-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
    mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.installed" });
    try {
      const handler = getHandler("plugin:install");
      const result = await handler({}, file, { source: "file" });
      expect(mockInstallPlugin).toHaveBeenCalledWith(file, { source: "file" });
      expect(result).toEqual({ status: "installed", pluginId: "acme.installed" });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("PLUGIN_UNINSTALL forwards the deleteSettings flag", async () => {
    const handler = getHandler("plugin:uninstall");
    await handler({}, "acme.my-plugin", true);
    expect(mockUninstallPlugin).toHaveBeenCalledWith("acme.my-plugin", true);
  });

  it("PLUGIN_UNINSTALL throws on an empty id without unloading anything", async () => {
    const handler = getHandler("plugin:uninstall");
    await expect(handler({}, "")).rejects.toThrow(/non-empty string/);
    expect(mockUninstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_UNINSTALL rejects a path-traversal id without touching the service", async () => {
    const handler = getHandler("plugin:uninstall");
    await expect(handler({}, "../../../etc")).rejects.toThrow(/scoped plugin name/);
    await expect(handler({}, "no-dot")).rejects.toThrow(/scoped plugin name/);
    expect(mockUninstallPlugin).not.toHaveBeenCalled();
  });

  it("PLUGIN_UNINSTALL rejects a non-boolean deleteSettings", async () => {
    const handler = getHandler("plugin:uninstall");
    await expect(handler({}, "acme.my-plugin", "true")).rejects.toThrow(/must be a boolean/);
    expect(mockUninstallPlugin).not.toHaveBeenCalled();
  });

  describe("a plugin's cloud accounts on uninstall (#17353)", () => {
    function cloud(overrides: Record<string, unknown> = {}) {
      const order: string[] = [];
      const service = {
        pluginCloudAccounts: vi.fn(
          () =>
            new Map([
              [
                "acme.clouds",
                [{ id: "ca_acmeplugin1", name: "Work", providerName: "EC2", hosts: [] }],
              ],
            ])
        ),
        requirePluginAccounts: vi.fn(() => {
          order.push("require");
        }),
        removePluginAccounts: vi.fn(async () => {
          order.push("remove");
        }),
        ...overrides,
      };
      mockUninstallPlugin.mockImplementation(async () => {
        order.push("uninstall");
      });
      registerRemoteService("cloudHosts", service as never);
      return { service, order };
    }

    afterEach(() => {
      _resetRemoteServicesForTest();
      mockUninstallPlugin.mockReset();
    });

    it("removes the listed accounts only after the plugin is gone, checking them first", async () => {
      const { service, order } = cloud();
      await getHandler("plugin:uninstall")({}, "acme.clouds", false, [
        "ca_acmeplugin1",
        "ca_acmeplugin1",
      ]);
      expect(order).toEqual(["require", "uninstall", "remove"]);
      expect(service.requirePluginAccounts).toHaveBeenCalledWith("acme.clouds", ["ca_acmeplugin1"]);
      expect(service.removePluginAccounts).toHaveBeenCalledWith("acme.clouds", ["ca_acmeplugin1"]);
    });

    it("answers only once the removal has finished, with its failure", async () => {
      let fail: (error: Error) => void = () => {};
      const { service } = cloud({
        removePluginAccounts: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              fail = reject;
            })
        ),
      });
      let settled = false;
      const answer = (
        getHandler("plugin:uninstall")({}, "acme.clouds", false, [
          "ca_acmeplugin1",
        ]) as Promise<void>
      ).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(service.removePluginAccounts).toHaveBeenCalled());
      await Promise.resolve();
      expect(settled).toBe(false);
      fail(new Error("Work is still on this device"));
      await expect(answer).rejects.toThrow("Work is still on this device");
    });

    it("keeps every account when none is named, and when the uninstall fails", async () => {
      const { service } = cloud();
      await getHandler("plugin:uninstall")({}, "acme.clouds", true);
      expect(mockUninstallPlugin).toHaveBeenCalledWith("acme.clouds", true);
      expect(service.removePluginAccounts).not.toHaveBeenCalled();

      mockUninstallPlugin.mockRejectedValueOnce(new Error("files busy"));
      await expect(
        getHandler("plugin:uninstall")({}, "acme.clouds", false, ["ca_acmeplugin1"])
      ).rejects.toThrow("files busy");
      expect(service.removePluginAccounts).not.toHaveBeenCalled();
    });

    it("uninstalls nothing for a removal it can't do", async () => {
      const { service } = cloud({
        requirePluginAccounts: vi.fn(() => {
          throw new Error("Boat doesn't belong to that plugin's cloud provider.");
        }),
      });
      const handler = getHandler("plugin:uninstall");
      await expect(handler({}, "acme.clouds", false, ["ca_builtin0001"])).rejects.toThrow(
        /doesn't belong/
      );
      await expect(handler({}, "acme.clouds", false, ["not-an-id"])).rejects.toThrow(
        /cloud account ids/
      );
      await expect(handler({}, "acme.clouds", false, "ca_acmeplugin1")).rejects.toThrow(
        /cloud account ids/
      );
      expect(mockUninstallPlugin).not.toHaveBeenCalled();
      expect(service.removePluginAccounts).not.toHaveBeenCalled();

      _resetRemoteServicesForTest();
      await expect(handler({}, "acme.clouds", false, ["ca_acmeplugin1"])).rejects.toThrow(
        /no cloud accounts on this machine/
      );
      expect(mockUninstallPlugin).not.toHaveBeenCalled();
    });

    it("lists an installed plugin's cloud accounts with it, and leaves the rest as they were", async () => {
      cloud();
      const installed = {
        instanceId: "acme.clouds",
        origin: "global",
        manifest: { name: "acme.clouds" },
      };
      const other = {
        instanceId: "acme.other",
        origin: "global",
        manifest: { name: "acme.other" },
      };
      mockListPlugins.mockReturnValueOnce([installed, other]);
      const listed = (await getHandler("plugin:list")()) as Array<Record<string, unknown>>;
      expect(listed[0]!.cloudAccounts).toEqual([
        { id: "ca_acmeplugin1", name: "Work", providerName: "EC2", hosts: [] },
      ]);
      expect(listed[1]).toBe(other);
    });
  });

  it("PLUGIN_CHECK_FOR_UPDATE returns invalid-id for an empty id without delegating", async () => {
    const handler = getHandler("plugin:check-for-update");
    const result = await handler({}, "");
    expect(result).toEqual({ status: "invalid-id" });
    expect(mockCheckForUpdate).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE handler delegates to pluginService.dispatchHandler for trusted senders", async () => {
    mockDispatchHandler.mockResolvedValue({ data: "hello" });

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 33 },
    };
    const result = await invokeHandler(trustedEvent, "acme.my-plugin", "get-data", "arg1", "arg2");
    expect(mockDispatchHandler).toHaveBeenCalledWith(
      "acme.my-plugin",
      "get-data",
      {
        projectId: null,
        worktreeId: null,
        webContentsId: 33,
        pluginId: "acme.my-plugin",
      },
      ["arg1", "arg2"],
      // A channel call attests nothing about who dispatched it (#16751).
      undefined
    );
    expect(result).toEqual({ data: "hello" });
    // Successful invokes are intentionally not audited — they would be
    // high-frequency and overwhelm the ring buffer (#9240).
    expect(mockAuditAppend).not.toHaveBeenCalled();
  });

  // ── #16751: plugin:actions-invoke carries a dispatch context beside the args ──

  it.each(["assistant", "global-assistant"] as const)(
    "PLUGIN_ACTIONS_INVOKE hands dispatchHandler a frozen copy of the %s context, apart from the args",
    async (origin) => {
      const uninstall = setPluginAssistantReachSource({
        has: (id) => id === "acme.my-plugin.resume",
        ids: () => ["acme.my-plugin.resume"],
      });
      onTestFinished(uninstall);
      mockDispatchHandler.mockResolvedValue({ resumed: true });
      const handler = getHandler("plugin:actions-invoke");
      const sent = { dispatchSource: "agent", origin, approval: "person" };

      const result = await handler(
        { sender: { id: 33 } },
        "acme.my-plugin",
        "acme.my-plugin.resume",
        { approval: "forged" },
        sent
      );

      expect(result).toEqual({ resumed: true });
      const [pluginId, channel, ctx, args, actionContext] = mockDispatchHandler.mock.calls[0]!;
      expect([pluginId, channel]).toEqual(["acme.my-plugin", "acme.my-plugin.resume"]);
      expect(ctx).toMatchObject({ webContentsId: 33, pluginId: "acme.my-plugin" });
      // The args stay the plugin's payload, whatever they say.
      expect(args).toEqual([{ approval: "forged" }]);
      expect(actionContext).toEqual(sent);
      expect(actionContext).not.toBe(sent);
      expect(Object.isFrozen(actionContext)).toBe(true);
    }
  );

  // #18153: the plugin may drop the opt-in between admission and the handler running.
  it.each(["assistant", "global-assistant"] as const)(
    "PLUGIN_ACTIONS_INVOKE refuses a %s call to an action no longer offered to it",
    async (origin) => {
      const handler = getHandler("plugin:actions-invoke");
      await expect(
        handler(
          { sender: { id: 33 } },
          "acme.my-plugin",
          "acme.my-plugin.resume",
          {},
          {
            dispatchSource: "agent",
            origin,
            approval: "person",
          }
        )
      ).rejects.toThrow(/no longer offered to the assistant/);
      expect(mockDispatchHandler).not.toHaveBeenCalled();
    }
  );

  it("PLUGIN_ACTIONS_INVOKE still runs an agent call that names no assistant", async () => {
    mockDispatchHandler.mockResolvedValue({ ok: 1 });
    const handler = getHandler("plugin:actions-invoke");
    await handler(
      { sender: { id: 33 } },
      "acme.my-plugin",
      "acme.my-plugin.resume",
      {},
      {
        dispatchSource: "agent",
        approval: "person",
      }
    );
    expect(mockDispatchHandler).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an unknown field", { dispatchSource: "user", confirmed: true }],
    ["an unknown source", { dispatchSource: "mcp" }],
    ["an origin other than the assistant", { dispatchSource: "agent", origin: "pane" }],
    ["an approval other than a person", { dispatchSource: "agent", approval: "grant" }],
    ["an assistant origin off the agent source", { dispatchSource: "user", origin: "assistant" }],
    [
      "a global Assistant origin off the agent source",
      { dispatchSource: "menu", origin: "global-assistant" },
    ],
    ["a person's approval on a plugin dispatch", { dispatchSource: "plugin", approval: "person" }],
    ["no context at all", undefined],
  ])("PLUGIN_ACTIONS_INVOKE refuses %s without dispatching", async (_label, context) => {
    const handler = getHandler("plugin:actions-invoke");
    await expect(
      handler({ sender: { id: 33 } }, "acme.my-plugin", "acme.my-plugin.resume", {}, context)
    ).rejects.toThrow(/plugin:actions-invoke rejected/);
    expect(mockDispatchHandler).not.toHaveBeenCalled();
  });

  // ── #11297: plugin:invoke carries the sender's real project/worktree ──

  function getInvokeHandler(): (...args: unknown[]) => unknown {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === "plugin:invoke")![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  const trustedSender = (id: number) => ({
    senderFrame: { url: "app://daintree/" },
    sender: { id },
  });

  it("PLUGIN_INVOKE resolves the sender's project and active worktree into ctx", async () => {
    mockDispatchHandler.mockResolvedValue(undefined);
    mockGetProjectForWebContents.mockReturnValue("proj-a");
    mockGetWindowForWebContents.mockReturnValue({ id: 42 });
    mockGetActiveWorktreeIdForWindow.mockResolvedValue("wt-a");

    await getInvokeHandler()(trustedSender(7), "acme.my-plugin", "get-data");

    expect(mockGetActiveWorktreeIdForWindow).toHaveBeenCalledWith(42);
    expect(mockDispatchHandler.mock.calls[0][2]).toEqual({
      projectId: "proj-a",
      worktreeId: "wt-a",
      webContentsId: 7,
      pluginId: "acme.my-plugin",
    });
  });

  it("PLUGIN_INVOKE yields a null worktree when the sender has no window", async () => {
    mockDispatchHandler.mockResolvedValue(undefined);
    mockGetProjectForWebContents.mockReturnValue("proj-a");
    mockGetWindowForWebContents.mockReturnValue(null);

    await getInvokeHandler()(trustedSender(7), "acme.my-plugin", "get-data");

    // Never a guessed window: without one there is nothing to scope to, so the
    // workspace is not consulted at all rather than widening to an aggregate.
    expect(mockGetActiveWorktreeIdForWindow).not.toHaveBeenCalled();
    expect(mockDispatchHandler.mock.calls[0][2]).toMatchObject({
      projectId: "proj-a",
      worktreeId: null,
    });
  });

  it("PLUGIN_INVOKE nulls the worktree when the sender's project rebinds mid-lookup", async () => {
    mockDispatchHandler.mockResolvedValue(undefined);
    mockGetWindowForWebContents.mockReturnValue({ id: 42 });
    mockGetProjectForWebContents.mockReturnValue("proj-a");

    // Hold the worktree lookup open so the rebind provably lands *during* the
    // await. Flipping the registry between two synchronous calls would pass
    // even if both ran before the lookup started, leaving the real race open.
    let releaseLookup!: (id: string) => void;
    mockGetActiveWorktreeIdForWindow.mockReturnValue(
      new Promise<string>((resolve) => {
        releaseLookup = resolve;
      })
    );

    const pending = getInvokeHandler()(trustedSender(7), "acme.my-plugin", "get-data");
    await Promise.resolve();
    // The window moved to proj-b while the lookup was in flight, so the
    // worktree it returns is proj-b's. Pairing it with the pinned proj-a would
    // recreate exactly the cross-project mismatch #11297 is about.
    mockGetProjectForWebContents.mockReturnValue("proj-b");
    releaseLookup("wt-b");
    await pending;

    expect(mockDispatchHandler.mock.calls[0][2]).toEqual({
      projectId: "proj-a",
      worktreeId: null,
      webContentsId: 7,
      pluginId: "acme.my-plugin",
    });
  });

  it("PLUGIN_INVOKE never gives an unbound sender a worktree", async () => {
    // A sender with no project binding has no project to speak for, so a
    // window-keyed worktree would attach another project's state to a context
    // whose projectId is null. Null is an identity here, not a wildcard.
    mockDispatchHandler.mockResolvedValue(undefined);
    mockGetProjectForWebContents.mockReturnValue(null);
    mockGetWindowForWebContents.mockReturnValue({ id: 42 });
    mockGetActiveWorktreeIdForWindow.mockResolvedValue("wt-somebody-elses");

    await getInvokeHandler()(trustedSender(7), "acme.my-plugin", "get-data");

    expect(mockDispatchHandler.mock.calls[0][2]).toEqual({
      projectId: null,
      worktreeId: null,
      webContentsId: 7,
      pluginId: "acme.my-plugin",
    });
    // Resolved to no window, so the workspace is never even asked.
    expect(mockGetActiveWorktreeIdForWindow).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE never gives a cached background view a worktree", async () => {
    // A deactivated project view stays registered to its own project while its
    // window displays another, so the window's binding does not speak for it.
    mockDispatchHandler.mockResolvedValue(undefined);
    mockGetProjectForWebContents.mockReturnValue("proj-a");
    mockGetWindowForWebContents.mockReturnValue({ id: 42 });
    mockIsCachedViewWebContents.mockReturnValue(true);
    mockGetActiveWorktreeIdForWindow.mockResolvedValue("wt-b");

    await getInvokeHandler()(trustedSender(7), "acme.my-plugin", "get-data");

    expect(mockDispatchHandler.mock.calls[0][2]).toMatchObject({
      projectId: "proj-a",
      worktreeId: null,
    });
    // A cached view resolves to no window, so the workspace is never asked.
    expect(mockGetActiveWorktreeIdForWindow).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE rejects oversize args before dispatch and audits the rejection", async () => {
    mockDispatchHandler.mockResolvedValue("never");

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    const huge = "x".repeat(PLUGIN_INVOKE_MAX_ARGS_BYTES + 1);
    await expect(invokeHandler(trustedEvent, "x", "y", huge)).rejects.toThrow(
      /^PLUGIN_PAYLOAD_TOO_LARGE: plugin "x" arguments to "y"/
    );
    expect(mockDispatchHandler).not.toHaveBeenCalled();
    expect(mockAuditAppend.mock.calls[0][0]).toMatchObject({
      pluginId: "x",
      actionId: "y",
      result: "error",
      // Oversize args are recorded unhashed: hashing would serialise the very
      // payload the cap refused.
      argsHash: "",
      errorMessage: expect.stringMatching(/at least \d+ bytes/),
    });
    expect(mockStableArgsSha256).not.toHaveBeenCalled();
    expect(mockBoundedStableArgsSha256).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE audits a large accepted invoke without hashing its args on main (#17069)", async () => {
    mockDispatchHandler.mockRejectedValue(new Error("boom"));

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    // Well inside the invoke cap, so it is dispatched, but large enough that
    // sorting, serializing and digesting it would stall main on every record.
    const large = "x".repeat(PLUGIN_AUDIT_ARGS_HASH_MAX_BYTES + 1);
    await expect(invokeHandler(trustedEvent, "x", "y", large)).rejects.toThrow("boom");
    expect(mockDispatchHandler).toHaveBeenCalledTimes(1);
    expect(mockAuditAppend.mock.calls[0][0]).toMatchObject({ result: "error", argsHash: "" });
    expect(mockStableArgsSha256).not.toHaveBeenCalled();
    expect(mockBoundedStableArgsSha256).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE meters refused args against the load live at the refusal", async () => {
    mockDispatchHandler.mockResolvedValue("ok");
    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;
    const trustedEvent = { senderFrame: { url: "app://daintree/" }, sender: { id: 1 } };
    // An accepted invoke first, as any running app has made one by now.
    await invokeHandler(trustedEvent, "x", "y", "small");
    mockMetricsRecordInvoke.mockClear();

    const huge = "x".repeat(PLUGIN_INVOKE_MAX_ARGS_BYTES + 1);
    await expect(invokeHandler(trustedEvent, "x", "y", huge)).rejects.toThrow(
      /PLUGIN_PAYLOAD_TOO_LARGE/
    );
    // Recorded synchronously with the refusal: nothing deferred can land on a
    // same-id successor loaded in between.
    expect(mockMetricsRecordInvoke).toHaveBeenCalledTimes(1);
    expect(mockMetricsRecordInvoke).toHaveBeenCalledWith("x", expect.any(Number), "oversized");
  });

  it("PLUGIN_INVOKE meters an args refusal only for a sender in the plugin's own project", async () => {
    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;
    const trustedEvent = { senderFrame: { url: "app://daintree/" }, sender: { id: 7 } };
    mockGetProjectForWebContents.mockReturnValue("proj-b");
    const huge = "x".repeat(PLUGIN_INVOKE_MAX_ARGS_BYTES + 1);
    await expect(
      invokeHandler(trustedEvent, "project__proj-a__acme.local", "y", huge)
    ).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockMetricsRecordInvoke).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE meters an envelope the security wrapper refused before the handler ran", async () => {
    mockDispatchHandler.mockResolvedValue("ok");
    const cleanup = registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;
    const event = { senderFrame: { url: "app://daintree/" }, sender: { id: 3 } };
    mockGetProjectForWebContents.mockReturnValue("proj-a");
    await invokeHandler(event, "acme.demo", "save", "small");
    mockMetricsRecordInvoke.mockClear();
    const refusal = new PluginPayloadTooLargeError("acme.demo", 'arguments to "save"', 1, 2);
    notifyIpcEnvelopeRejected("plugin:invoke", event as never, ["acme.demo", "save"], refusal);
    expect(mockMetricsRecordInvoke).toHaveBeenCalledWith("acme.demo", 0, "oversized");

    // Scoped like the dispatch: another project's view cannot run up the count.
    mockMetricsRecordInvoke.mockClear();
    notifyIpcEnvelopeRejected(
      "plugin:invoke",
      event as never,
      ["project__proj-b__acme.local", "save"],
      refusal
    );
    // Only a size refusal is an oversize invoke.
    notifyIpcEnvelopeRejected(
      "plugin:invoke",
      event as never,
      ["acme.demo", "save"],
      new Error("ARG_COUNT_EXCEEDED")
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockMetricsRecordInvoke).not.toHaveBeenCalled();

    // Unregistering removes the observer with the handler.
    cleanup();
    notifyIpcEnvelopeRejected("plugin:invoke", event as never, ["acme.demo", "save"], refusal);
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockMetricsRecordInvoke).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE handler audits dispatch failures (#9240)", async () => {
    mockDispatchHandler.mockRejectedValue(new Error("No plugin handler registered for x:y"));

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    await expect(invokeHandler(trustedEvent, "x", "y", "arg1")).rejects.toThrow();
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0][0];
    expect(record).toMatchObject({
      pluginId: "x",
      actionId: "y",
      recordType: "ipc-invoke",
      channel: "plugin:invoke",
      result: "error",
    });
    expect(typeof record.errorMessage).toBe("string");
    expect(record.errorMessage).toContain("No plugin handler registered");
    expect(record.argsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof record.durationMs).toBe("number");
  });

  it("PLUGIN_INVOKE does not re-audit a failure already recorded at the dispatch boundary (#10463)", async () => {
    // dispatchHandler now audits handler throws itself and marks the error.
    // The outer handler must skip its own append to avoid a double record,
    // while still rethrowing so the renderer sees the failure.
    const marked = new Error("handler exploded");
    markAuditedHandlerFailure(marked);
    mockDispatchHandler.mockRejectedValue(marked);

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    await expect(invokeHandler(trustedEvent, "p", "ch", "arg1")).rejects.toBe(marked);
    expect(mockAuditAppend).not.toHaveBeenCalled();
  });

  it("PLUGIN_INVOKE audits an ownership rejection as restricted with a forensic hash (#10462)", async () => {
    // A trusted sender that targets an unloaded pluginId is a denied
    // invocation, not a handler failure — it must be classified "restricted"
    // (grouping with the untrusted-sender path) while still hashing the args,
    // since the frame already passed the origin-trust check.
    mockDispatchHandler.mockRejectedValue(
      new PluginInvokeOwnershipError("acme.missing", "get-data")
    );

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 5 },
    };
    await expect(invokeHandler(trustedEvent, "acme.missing", "get-data", "arg1")).rejects.toThrow(
      'plugin:invoke rejected: plugin "acme.missing" is not loaded'
    );
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0][0];
    expect(record).toMatchObject({
      pluginId: "acme.missing",
      actionId: "get-data",
      recordType: "ipc-invoke",
      channel: "plugin:invoke",
      result: "restricted",
    });
    // Sender was trusted, so unlike the untrusted-URL path the args ARE hashed.
    expect(record.argsHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("PLUGIN_INVOKE audit hash discriminates by arg content (#9240)", async () => {
    // The whole point of the hash on `ipc-invoke` records is forensic
    // grouping: distinct args MUST produce distinct hashes, otherwise the
    // hash is just a constant marker and adds no value over the recordType.
    // A summary-based hash collapses arrays to a constant and would fail
    // this assertion — `stableArgsSha256` is the right primitive.
    mockDispatchHandler.mockRejectedValue(new Error("boom"));

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    await expect(invokeHandler(trustedEvent, "p", "ch", "arg-A")).rejects.toThrow();
    await expect(invokeHandler(trustedEvent, "p", "ch", "arg-B")).rejects.toThrow();
    await expect(invokeHandler(trustedEvent, "p", "ch", "arg-A")).rejects.toThrow();
    expect(mockAuditAppend).toHaveBeenCalledTimes(3);
    const hashes = mockAuditAppend.mock.calls.map((c) => c[0].argsHash as string);
    // Same args → same hash; different args → different hash.
    expect(hashes[0]).toBe(hashes[2]);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it("PLUGIN_INVOKE caps the audited URL on untrusted-sender rejection (#9240)", async () => {
    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    // A long attacker-controlled URL must not pollute the persistent audit
    // log with arbitrary content; cap it before it enters errorMessage.
    const longUrl = `https://evil.test/${"x".repeat(2000)}`;
    const untrustedEvent = { senderFrame: { url: longUrl }, sender: { id: 1 } };
    await expect(invokeHandler(untrustedEvent, "p", "ch")).rejects.toThrow(
      "plugin:invoke rejected: untrusted sender"
    );
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0][0];
    expect(record.result).toBe("restricted");
    // 200 chars URL cap + the "untrusted sender (url=...)" wrapping is small,
    // so the whole errorMessage should stay well under ~300 chars.
    expect(record.errorMessage.length).toBeLessThan(300);
    expect(record.errorMessage).toContain("https://evil.test/");
  });

  it("PLUGIN_INVOKE handler still rethrows when audit append throws", async () => {
    mockDispatchHandler.mockRejectedValue(new Error("dispatch failed"));
    mockAuditAppend.mockImplementationOnce(() => {
      throw new Error("audit broken");
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const trustedEvent = {
      senderFrame: { url: "app://daintree/" },
      sender: { id: 1 },
    };
    // The original dispatch error must surface — never the audit error.
    await expect(invokeHandler(trustedEvent, "x", "y")).rejects.toThrow("dispatch failed");
    errSpy.mockRestore();
  });

  it("PLUGIN_INVOKE handler rejects untrusted senders and does not dispatch", async () => {
    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const untrustedEvent = {
      senderFrame: { url: "https://evil.com/attack.html" },
      sender: { id: 1 },
    };
    await expect(
      invokeHandler(untrustedEvent, "acme.my-plugin", "get-data", "arg1")
    ).rejects.toThrow("plugin:invoke rejected: untrusted sender");
    expect(mockDispatchHandler).not.toHaveBeenCalled();
    // Untrusted-sender rejection still writes an audit row (#9240 / #8442
    // audit-even-when-silenced) so a forensic record of the attempted invoke
    // survives even though the dispatch never ran.
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0][0];
    expect(record).toMatchObject({
      pluginId: "acme.my-plugin",
      actionId: "get-data",
      recordType: "ipc-invoke",
      channel: "plugin:invoke",
      result: "restricted",
      // Args are attacker-controlled and unvalidated — no hash.
      argsHash: "",
    });
    expect(record.errorMessage).toContain("untrusted sender");
    expect(record.errorMessage).toContain("https://evil.com");
  });

  it("PLUGIN_INVOKE handler rejects when senderFrame is missing and does not dispatch", async () => {
    registerPluginHandlers();
    const invokeHandler = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:invoke"
    )![1] as (...args: unknown[]) => unknown;

    const nullFrameEvent = { senderFrame: null, sender: { id: 1 } };
    await expect(invokeHandler(nullFrameEvent, "acme.my-plugin", "get-data")).rejects.toThrow(
      "plugin:invoke rejected: untrusted sender"
    );
    expect(mockDispatchHandler).not.toHaveBeenCalled();
    // Missing-frame is also recorded as a restricted invoke.
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    expect(mockAuditAppend.mock.calls[0][0]).toMatchObject({
      recordType: "ipc-invoke",
      result: "restricted",
      pluginId: "acme.my-plugin",
      actionId: "get-data",
    });
  });

  it("PLUGIN_CLEAR_AUDIT_LOG clears the log for a trusted first-party sender", async () => {
    const handler = getHandler("plugin:clear-audit-log");
    await handler({ senderFrame: { url: "app://daintree/" }, sender: { id: 1 } });
    expect(mockAuditClear).toHaveBeenCalledTimes(1);
    // A trusted clear is the legitimate path — no restricted record is written.
    expect(mockAuditAppend).not.toHaveBeenCalled();
  });

  it("PLUGIN_CLEAR_AUDIT_LOG rejects an untrusted sender and leaves the log intact", async () => {
    const handler = getHandler("plugin:clear-audit-log");
    await expect(
      handler({ senderFrame: { url: "https://evil.com/attack.html" }, sender: { id: 1 } })
    ).rejects.toThrow("untrusted sender");
    // The forensic trail must survive the rejected wipe...
    expect(mockAuditClear).not.toHaveBeenCalled();
    // ...and the attempt itself is recorded as a restricted ipc-invoke.
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0]![0];
    expect(record).toMatchObject({
      recordType: "ipc-invoke",
      channel: "plugin:clear-audit-log",
      result: "restricted",
    });
    expect(record.errorMessage).toContain("untrusted sender");
    // The attacker-controlled URL is captured (capped) for forensics.
    expect(record.errorMessage).toContain("evil.com");
  });

  it("PLUGIN_CLEAR_AUDIT_LOG rejects when senderFrame is missing and does not clear", async () => {
    const handler = getHandler("plugin:clear-audit-log");
    await expect(handler({ senderFrame: null, sender: { id: 1 } })).rejects.toThrow(
      "untrusted sender"
    );
    expect(mockAuditClear).not.toHaveBeenCalled();
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
  });
});

describe("PLUGIN_VALIDATE_ACTION_IDS handler", () => {
  function getValidateHandler() {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:validate-action-ids"
    )![1] as (event: unknown, actionIds: string[]) => Promise<void>;
  }

  it("does not warn when every toolbar button actionId is known", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.my.button"]);
    mockGetToolbarButtonConfig.mockReturnValue({
      id: "plugin.my.button",
      label: "My Button",
      iconId: "icon",
      actionId: "action.known",
      priority: 3,
      pluginId: "acme.my-plugin",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, ["action.known", "action.other"]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("warns with the exact message when a toolbar button actionId is unknown", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.my.button"]);
    mockGetToolbarButtonConfig.mockReturnValue({
      id: "plugin.my.button",
      label: "My Button",
      iconId: "icon",
      actionId: "action.missing",
      priority: 3,
      pluginId: "acme.my-plugin",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, ["action.known"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[Plugin] Unknown actionId "action.missing" on toolbar button "plugin.my.button" (plugin: acme.my-plugin)'
    );
    warn.mockRestore();
  });

  it("warns with the exact message when a menu item actionId is unknown", async () => {
    mockGetPluginMenuItems.mockReturnValue([
      {
        pluginId: "acme.my-plugin",
        item: {
          label: "Do Thing",
          actionId: "action.missing",
          location: "view",
        },
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, ["action.known"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[Plugin] Unknown actionId "action.missing" on menu item "Do Thing" (plugin: acme.my-plugin)'
    );
    warn.mockRestore();
  });

  it("warns only for unknown actionIds when contributions are mixed", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.a", "plugin.b"]);
    mockGetToolbarButtonConfig.mockImplementation((id: string) => {
      if (id === "plugin.a") {
        return {
          id: "plugin.a",
          label: "A",
          iconId: "i",
          actionId: "action.ok",
          priority: 3,
          pluginId: "p1",
        };
      }
      return {
        id: "plugin.b",
        label: "B",
        iconId: "i",
        actionId: "action.bad",
        priority: 3,
        pluginId: "p2",
      };
    });
    mockGetPluginMenuItems.mockReturnValue([
      {
        pluginId: "p3",
        item: { label: "Menu OK", actionId: "action.ok", location: "view" },
      },
      {
        pluginId: "p4",
        item: { label: "Menu Bad", actionId: "action.bad2", location: "view" },
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, ["action.ok"]);
    expect(warn).toHaveBeenCalledTimes(2);
    const messages = warn.mock.calls.map((c) => c[0] as string).join("\n");
    expect(messages).toContain("action.bad");
    expect(messages).toContain("action.bad2");
    expect(messages).not.toContain("action.ok");
    warn.mockRestore();
  });

  it("skips toolbar button ids with no config", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.orphan"]);
    mockGetToolbarButtonConfig.mockReturnValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await expect(handler({}, [])).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["undefined", undefined],
    ["string", "action.a"],
    ["object", { a: 1 }],
  ])("does not warn when payload is a non-array (%s)", async (_label, payload) => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.a"]);
    mockGetToolbarButtonConfig.mockReturnValue({
      id: "plugin.a",
      label: "A",
      iconId: "i",
      actionId: "action.missing",
      priority: 3,
      pluginId: "p1",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await expect(handler({}, payload as unknown as string[])).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("recognises plugin-registered actionIds from pluginService.listPluginActions", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.btn"]);
    mockGetToolbarButtonConfig.mockReturnValue({
      id: "plugin.btn",
      label: "Btn",
      iconId: "i",
      actionId: "acme.my-plugin.doThing",
      priority: 3,
      pluginId: "acme.my-plugin",
    });
    mockGetPluginMenuItems.mockReturnValue([
      {
        pluginId: "acme.my-plugin",
        item: { label: "Do", actionId: "acme.my-plugin.other", location: "terminal" },
      },
    ]);
    mockListPluginActions.mockReturnValue([
      { pluginId: "acme.my-plugin", id: "acme.my-plugin.doThing" },
      { pluginId: "acme.my-plugin", id: "acme.my-plugin.other" },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, ["terminal.list"]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("validates on every invocation", async () => {
    mockGetPluginToolbarButtonIds.mockReturnValue(["plugin.a"]);
    mockGetToolbarButtonConfig.mockReturnValue({
      id: "plugin.a",
      label: "A",
      iconId: "i",
      actionId: "action.missing",
      priority: 3,
      pluginId: "p1",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getValidateHandler();
    await handler({}, []);
    await handler({}, []);
    await handler({}, []);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

describe("PLUGIN_ACTIONS_GET / REGISTER / UNREGISTER handlers", () => {
  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("PLUGIN_ACTIONS_REGISTER delegates to pluginService.registerPluginAction", async () => {
    const handler = getHandler("plugin:actions-register");
    const contribution = {
      id: "acme.my-plugin.doThing",
      title: "Do Thing",
      description: "Does a thing",
      category: "plugin",
      kind: "command",
      danger: "safe",
    };
    await handler(senderEvent, "acme.my-plugin", contribution);
    expect(mockRegisterPluginAction).toHaveBeenCalledWith("acme.my-plugin", contribution);
  });

  it("PLUGIN_ACTIONS_UNREGISTER delegates to pluginService.unregisterPluginAction", async () => {
    const handler = getHandler("plugin:actions-unregister");
    await handler(senderEvent, "acme.my-plugin", "acme.my-plugin.doThing");
    expect(mockUnregisterPluginAction).toHaveBeenCalledWith(
      "acme.my-plugin",
      "acme.my-plugin.doThing"
    );
  });
});

describe("pull handlers wait for PluginService init (#9285)", () => {
  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("PLUGIN_ACTIONS_GET reads the registry only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const handler = getHandler("plugin:actions-get");
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockListPluginActions).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockListPluginActions).toHaveBeenCalledTimes(1);
  });

  it("PLUGIN_PROJECT_SURFACE_CHOICE_SET records an answer only after waitForCatalog() resolves", async () => {
    // The answer is recorded against the slot's owner, read from the claim
    // registry that startup activation fills.
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const project = "a".repeat(64);
    mockGetProjectForWebContents.mockReturnValue(project);
    mockSetProjectSurfaceChoice.mockReturnValue({
      projectId: project,
      revision: 1,
      slots: {},
      choices: {},
    });
    const handler = getHandler("plugin:project-surface-choice-set");
    const inFlight = handler({ sender: { id: 1 } }, "emptyCanvas", "stock") as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockSetProjectSurfaceChoice).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockSetProjectSurfaceChoice).toHaveBeenCalledWith(
      project,
      "emptyCanvas",
      "stock",
      undefined
    );
  });

  it("PLUGIN_PROJECT_SURFACES_GET reads only after waitForCatalog() resolves", async () => {
    // Same await depth as the setter, so a read sent after a write lands after
    // it — and a read before init would report "no surfaces" for a project
    // whose plugins have not loaded yet.
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const project = "a".repeat(64);
    mockGetProjectForWebContents.mockReturnValue(project);
    const snapshot = { projectId: project, revision: 0, slots: {}, choices: {} };
    mockGetProjectSurfacesSnapshot.mockReturnValue(snapshot);
    const handler = getHandler("plugin:project-surfaces-get");
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockGetProjectSurfacesSnapshot).not.toHaveBeenCalled();
    releaseGate();
    expect(await inFlight).toEqual(snapshot);
  });

  it("answers a surfaces read sent after a write with that write", async () => {
    // Renderers adopt only what main returns, so a read queued behind a write
    // must not overtake it on the way through init.
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    waitForCatalog.mockReturnValueOnce(gate).mockReturnValueOnce(gate);
    const project = "a".repeat(64);
    let disk = {};
    const written = { emptyCanvas: { pluginId: "acme.dashboard", choice: "stock", decidedAt: 1 } };
    mockSetProjectSurfaceChoice.mockImplementation(() => {
      disk = written;
      return { projectId: project, revision: 2, slots: {}, choices: disk };
    });
    mockGetProjectSurfacesSnapshot.mockImplementation(() => ({
      projectId: project,
      revision: 2,
      slots: {},
      choices: disk,
    }));
    mockGetProjectForWebContents.mockReturnValue(project);

    const write = getHandler("plugin:project-surface-choice-set")(
      { sender: { id: 1 } },
      "emptyCanvas",
      "stock"
    ) as Promise<unknown>;
    const read = getHandler("plugin:project-surfaces-get")({
      sender: { id: 1 },
    }) as Promise<unknown>;
    releaseGate();

    await write;
    expect(await read).toEqual({ projectId: project, revision: 2, slots: {}, choices: written });
  });

  it("PLUGIN_TOOLBAR_BUTTONS reads the registry only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const handler = getHandler("plugin:toolbar-buttons");
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockGetPluginToolbarButtonIds).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockGetPluginToolbarButtonIds).toHaveBeenCalledTimes(1);
  });

  it("catalog reads answer while startup activation is still pending; diagnostics waits for it (#14127)", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    let releaseInit: () => void = () => {};
    vi.mocked(pluginService.waitForInit).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseInit = resolve;
      })
    );
    const getDiagnosticsSnapshot = vi.fn(() => ({ plugins: [] }));
    Object.assign(pluginService, { getDiagnosticsSnapshot });

    await getHandler("plugin:list")();
    await getHandler("plugin:toolbar-buttons")({ sender: { id: 1 } });
    await getHandler("plugin:panel-kinds-get")({ sender: { id: 1 } });
    expect(mockListPlugins).toHaveBeenCalledTimes(1);
    expect(mockGetPluginToolbarButtonIds).toHaveBeenCalledTimes(1);

    const diagnostics = getHandler("plugin:get-diagnostics-snapshot")() as Promise<unknown>;
    await vi.waitFor(() => expect(pluginService.waitForInit).toHaveBeenCalledTimes(1));
    expect(getDiagnosticsSnapshot).not.toHaveBeenCalled();
    releaseInit();
    await diagnostics;
    expect(getDiagnosticsSnapshot).toHaveBeenCalledTimes(1);
  });

  it("PLUGIN_PANEL_KINDS_GET reads the registry only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const handler = getHandler("plugin:panel-kinds-get");
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    // `handlePanelKindsGet` reads from the panelKindRegistry, which is mocked
    // separately at module load; the call we can observe through `pluginService`
    // here is the gate itself. Assert the inFlight promise has not resolved yet.
    let resolved = false;
    void inFlight.then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    releaseGate();
    await inFlight;
    expect(resolved).toBe(true);
  });

  it("PLUGIN_CONTEXT_MENU_ITEMS reads the registry only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const handler = getHandler("plugin:context-menu-items");
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockGetPluginContextMenuItems).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockGetPluginContextMenuItems).toHaveBeenCalledTimes(1);
  });
});

describe("pull handlers scope contributions to the sender's project", () => {
  const GLOBAL_PLUGIN = "acme.global";
  const LOCAL_A = "acme.local-a";
  const LOCAL_B = "acme.local-b";

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  const globalAction = { pluginId: GLOBAL_PLUGIN, id: "acme.global.a", title: "G" };
  const localAAction = { pluginId: LOCAL_A, id: "acme.local-a.a", title: "A" };
  const localBAction = { pluginId: LOCAL_B, id: "acme.local-b.a", title: "B" };

  beforeEach(() => {
    mockListPluginActions.mockReturnValue([globalAction, localAAction, localBAction]);
    mockGetPluginContextMenuItems.mockReturnValue([
      { pluginId: GLOBAL_PLUGIN, item: { label: "G", actionId: "x", location: "worktree" } },
      { pluginId: LOCAL_A, item: { label: "A", actionId: "x", location: "worktree" } },
      { pluginId: LOCAL_B, item: { label: "B", actionId: "x", location: "worktree" } },
    ]);
    mockGetPluginToolbarButtonIds.mockReturnValue(["g.btn", "a.btn", "b.btn"]);
    mockGetToolbarButtonConfig.mockImplementation((id: string) => {
      if (id === "g.btn") return { id, pluginId: GLOBAL_PLUGIN, actionId: "x" };
      if (id === "a.btn") return { id, pluginId: LOCAL_A, actionId: "x" };
      return { id, pluginId: LOCAL_B, actionId: "x" };
    });
  });

  it("returns everything unchanged while no plugin is project-scoped", async () => {
    mockGetProjectForWebContents.mockReturnValue("project-a");
    const result = await getHandler("plugin:actions-get")({ sender: { id: 1 } });
    expect(result).toEqual([globalAction, localAAction, localBAction]);
  });

  it("narrows actions, toolbar buttons and context-menu items to global plus the sender's project", async () => {
    setPluginContributionScope(LOCAL_A, "project-a");
    setPluginContributionScope(LOCAL_B, "project-b");
    mockGetProjectForWebContents.mockReturnValue("project-a");

    expect(await getHandler("plugin:actions-get")({ sender: { id: 1 } })).toEqual([
      globalAction,
      localAAction,
    ]);
    expect(
      (
        (await getHandler("plugin:toolbar-buttons")({ sender: { id: 1 } })) as Array<{ id: string }>
      ).map((b) => b.id)
    ).toEqual(["g.btn", "a.btn"]);
    expect(
      (
        (await getHandler("plugin:context-menu-items")({ sender: { id: 1 } })) as Array<{
          pluginId: string;
        }>
      ).map((e) => e.pluginId)
    ).toEqual([GLOBAL_PLUGIN, LOCAL_A]);
  });

  it("gives a sender with no project binding the global contributions only", async () => {
    setPluginContributionScope(LOCAL_A, "project-a");
    setPluginContributionScope(LOCAL_B, "project-b");
    mockGetProjectForWebContents.mockReturnValue(null);

    expect(await getHandler("plugin:actions-get")({ sender: { id: 1 } })).toEqual([globalAction]);
  });

  it("fails closed on an empty-string project id rather than serving every project", async () => {
    setPluginContributionScope(LOCAL_A, "project-a");
    setPluginContributionScope(LOCAL_B, "project-b");
    mockGetProjectForWebContents.mockReturnValue("");

    expect(await getHandler("plugin:actions-get")({ sender: { id: 1 } })).toEqual([globalAction]);
  });

  it("gives the Canopy window every project's custom icons, and other senders their slice (#18433)", async () => {
    setPluginContributionScope(LOCAL_A, "project-a");
    setPluginContributionScope(LOCAL_B, "project-b");
    const icon = (pluginId: string) => ({
      key: `plugin-icon:${pluginId}:./icons/pi.svg`,
      pluginId,
      pluginName: pluginId,
      svg: "<svg/>",
    });
    for (const pluginId of [GLOBAL_PLUGIN, LOCAL_A, LOCAL_B]) {
      registerPluginCustomIcons(pluginId, [icon(pluginId)]);
    }
    const canopyId = 4242;
    let destroyCanopyView = () => {};
    markProjectlessView(
      {
        id: canopyId,
        once: (_event: string, listener: () => void) => {
          destroyCanopyView = listener;
        },
      } as unknown as Electron.WebContents,
      {} as Electron.BrowserWindow
    );
    try {
      const keysFor = async (senderId: number) =>
        (
          (await getHandler("plugin:icons-get")({ sender: { id: senderId } })) as Array<{
            key: string;
          }>
        ).map((asset) => asset.key);

      mockGetProjectForWebContents.mockReturnValue(null);
      expect(await keysFor(canopyId)).toEqual(
        [GLOBAL_PLUGIN, LOCAL_A, LOCAL_B].map((id) => icon(id).key)
      );
      expect(await keysFor(1)).toEqual([icon(GLOBAL_PLUGIN).key]);
      mockGetProjectForWebContents.mockReturnValue("project-a");
      expect(await keysFor(2)).toEqual([icon(GLOBAL_PLUGIN).key, icon(LOCAL_A).key]);
    } finally {
      destroyCanopyView();
      clearPluginCustomIconsForTests();
    }
  });
});

describe("PLUGIN_FORGE_PROVIDERS_GET handler", () => {
  function getHandler() {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:forge-providers-get"
    )![1] as (...args: unknown[]) => unknown;
  }

  it("reads the registry only after waitForCatalog() resolves", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    mockGetRegisteredForgeProviders.mockReturnValue([]);
    const handler = getHandler();
    const inFlight = handler({ sender: { id: 1 } }) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    expect(mockGetRegisteredForgeProviders).not.toHaveBeenCalled();
    releaseGate();
    await inFlight;
    expect(mockGetRegisteredForgeProviders).toHaveBeenCalledTimes(1);
  });
});

describe("worktree delete notes handlers (#13805)", () => {
  const SENDER = { sender: { id: 1 } };

  function handlerFor(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("asks only about the sender's own project, never one the payload names", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    mockGetProjectForWebContents.mockReturnValue("project-b");
    vi.mocked(pluginService.getWorktreeDeleteNotes).mockResolvedValueOnce({ status: "no-answer" });

    await handlerFor("plugin:worktree-delete-note-sources-get")(SENDER);
    expect(pluginService.listWorktreeDeleteNoteSources).toHaveBeenCalledWith("project-b");

    await expect(
      handlerFor("plugin:worktree-delete-notes-get")(SENDER, {
        worktreeId: "/repo/wt",
        pluginId: "acme.sync",
        projectId: "project-a",
      })
    ).resolves.toEqual({ status: "no-answer" });
    expect(pluginService.getWorktreeDeleteNotes).toHaveBeenCalledWith(
      "project-b",
      "acme.sync",
      "/repo/wt"
    );
  });

  it("has nothing to ask from a sender with no project, and refuses a malformed request", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(handlerFor("plugin:worktree-delete-note-sources-get")(SENDER)).resolves.toEqual(
      []
    );
    await expect(
      handlerFor("plugin:worktree-delete-notes-get")(SENDER, { worktreeId: "/wt", pluginId: "a" })
    ).resolves.toBeNull();
    expect(pluginService.listWorktreeDeleteNoteSources).not.toHaveBeenCalled();

    mockGetProjectForWebContents.mockReturnValue("project-b");
    await expect(
      handlerFor("plugin:worktree-delete-notes-get")(SENDER, { worktreeId: "", pluginId: "a" })
    ).rejects.toThrow(/worktreeId/);
  });
});

describe("PLUGIN_FILE_DECORATIONS_GET handler", () => {
  const SENDER = { sender: { id: 1 } };

  function getHandler() {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:file-decorations-get"
    )![1] as (...args: unknown[]) => unknown;
  }

  it("returns {} for empty scope or empty paths without calling the registry", async () => {
    const handler = getHandler();
    expect(await handler(SENDER, "", ["a.ts"])).toEqual({});
    expect(await handler(SENDER, "worktree-diff:/r", [])).toEqual({});
    expect(mockGetFileDecorationImpls).not.toHaveBeenCalled();
  });

  it("merges providers first-writer-wins per field, in load order", async () => {
    const first = {
      pluginId: "p.one",
      contributionId: "d",
      impl: {
        provideDecorations: vi.fn().mockResolvedValue({
          "a.ts": { badge: "1", color: "text-status-warning" },
        }),
      },
    };
    const second = {
      pluginId: "p.two",
      contributionId: "d",
      impl: {
        provideDecorations: vi.fn().mockResolvedValue({
          "a.ts": { badge: "9", tooltip: "from second" },
          "b.ts": { badge: "2" },
        }),
      },
    };
    mockGetFileDecorationImpls.mockReturnValue([first, second]);
    const handler = getHandler();
    const result = await handler(SENDER, "worktree-diff:/r", ["a.ts", "b.ts"]);
    expect(result).toEqual({
      "a.ts": { badge: "1", color: "text-status-warning", tooltip: "from second" },
      "b.ts": { badge: "2" },
    });
  });

  it("orders a project plugin ahead of an installed one regardless of load order", async () => {
    const entry = (pluginId: string, badge: string) => ({
      pluginId,
      contributionId: "d",
      impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge } }) },
    });
    setPluginContributionScope("p.project", "proj-a");
    mockGetFileDecorationImpls.mockReturnValue([
      entry("p.installed", "I"),
      entry("p.project", "P"),
    ]);
    mockGetProjectForWebContents.mockReturnValue("proj-a");
    const handler = getHandler();
    const result = await handler(SENDER, "worktree-files:/r", ["a.ts"]);
    expect(result).toEqual({ "a.ts": { badge: "P" } });
  });

  it("keeps another project's plugin out of the result", async () => {
    const provide = vi.fn().mockResolvedValue({ "a.ts": { badge: "P" } });
    setPluginContributionScope("p.project", "proj-a");
    mockGetFileDecorationImpls.mockReturnValue([
      { pluginId: "p.project", contributionId: "d", impl: { provideDecorations: provide } },
    ]);
    mockGetProjectForWebContents.mockReturnValue("proj-b");
    const handler = getHandler();
    const result = await handler(SENDER, "worktree-files:/r", ["a.ts"]);
    expect(result).toEqual({});
    expect(provide).not.toHaveBeenCalled();
  });

  it("deduplicates requested paths before invoking impls", async () => {
    const provide = vi.fn().mockResolvedValue({});
    mockGetFileDecorationImpls.mockReturnValue([
      { pluginId: "p", contributionId: "d", impl: { provideDecorations: provide } },
    ]);
    const handler = getHandler();
    await handler(SENDER, "s:1", ["a.ts", "a.ts", "b.ts"]);
    expect(provide).toHaveBeenCalledWith("s:1", ["a.ts", "b.ts"]);
  });

  it("skips a rejecting provider without dropping a healthy one's results", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p.bad",
        contributionId: "d",
        impl: { provideDecorations: vi.fn().mockRejectedValue(new Error("boom")) },
      },
      {
        pluginId: "p.good",
        contributionId: "d",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "3" } }),
        },
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["a.ts"])).toEqual({ "a.ts": { badge: "3" } });
    warn.mockRestore();
  });

  it("audits a rejecting provider (#9240)", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p.bad",
        contributionId: "deco",
        impl: { provideDecorations: vi.fn().mockRejectedValue(new Error("boom")) },
      },
      {
        pluginId: "p.good",
        contributionId: "deco",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "3" } }),
        },
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = getHandler();
    await handler(SENDER, "worktree-diff:/r", ["a.ts"]);
    // Healthy provider is not audited; only the rejecting one is.
    expect(mockAuditAppend).toHaveBeenCalledTimes(1);
    const record = mockAuditAppend.mock.calls[0][0];
    expect(record).toMatchObject({
      pluginId: "p.bad",
      actionId: "deco",
      recordType: "decoration-failure",
      result: "error",
      failureMode: "rejected",
      scope: "worktree-diff:/r",
      contributionId: "deco",
      argsHash: "",
    });
    expect(record.errorMessage).toContain("boom");
    expect(typeof record.durationMs).toBe("number");
    warn.mockRestore();
  });

  it("audits a provider that times out (#9240)", async () => {
    vi.useFakeTimers();
    try {
      mockGetFileDecorationImpls.mockReturnValue([
        {
          pluginId: "p.hang",
          contributionId: "deco",
          impl: { provideDecorations: vi.fn().mockReturnValue(new Promise(() => {})) },
        },
        {
          pluginId: "p.good",
          contributionId: "deco",
          impl: {
            provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "4" } }),
          },
        },
      ]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const handler = getHandler();
      const promise = handler(SENDER, "worktree-diff:/r", ["a.ts"]) as Promise<unknown>;
      await vi.advanceTimersByTimeAsync(3000);
      await promise;
      expect(mockAuditAppend).toHaveBeenCalledTimes(1);
      const record = mockAuditAppend.mock.calls[0][0];
      expect(record).toMatchObject({
        pluginId: "p.hang",
        actionId: "deco",
        recordType: "decoration-failure",
        result: "error",
        failureMode: "timeout",
        scope: "worktree-diff:/r",
        contributionId: "deco",
      });
      expect(record.errorMessage).toMatch(/timed out after 3000ms/);
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not audit successful decoration settles (#9240)", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p.good",
        contributionId: "deco",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "1" } }),
        },
      },
    ]);
    const handler = getHandler();
    await handler(SENDER, "worktree-diff:/r", ["a.ts"]);
    expect(mockAuditAppend).not.toHaveBeenCalled();
  });

  it("audited durationMs reflects per-provider settle time, not slowest-provider wall-clock (#9240)", async () => {
    // A provider that rejects immediately and another that hangs until the
    // timeout must produce audit records with *different* durationMs values,
    // proving the time is captured at each provider's settle moment rather
    // than after `Promise.allSettled` returns.
    vi.useFakeTimers();
    try {
      mockGetFileDecorationImpls.mockReturnValue([
        {
          pluginId: "p.fast-fail",
          contributionId: "deco",
          impl: {
            provideDecorations: vi.fn().mockRejectedValue(new Error("immediate reject")),
          },
        },
        {
          pluginId: "p.hang",
          contributionId: "deco",
          impl: { provideDecorations: vi.fn().mockReturnValue(new Promise(() => {})) },
        },
      ]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const handler = getHandler();
      const promise = handler(SENDER, "s:1", ["a.ts"]) as Promise<unknown>;
      await vi.advanceTimersByTimeAsync(3000);
      await promise;
      expect(mockAuditAppend).toHaveBeenCalledTimes(2);
      const recordsByPlugin = new Map<string, { durationMs: number }>();
      for (const call of mockAuditAppend.mock.calls) {
        recordsByPlugin.set(call[0].pluginId, call[0]);
      }
      const fast = recordsByPlugin.get("p.fast-fail")!;
      const slow = recordsByPlugin.get("p.hang")!;
      // The rejecting provider settles immediately (microtask after the
      // race is constructed); the hanging one settles when the 3000ms
      // timer fires. Allow some slack for the test scheduler.
      expect(fast.durationMs).toBeLessThan(slow.durationMs);
      expect(fast.durationMs).toBeLessThan(100);
      expect(slow.durationMs).toBeGreaterThanOrEqual(3000);
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits paths whose merged decoration has no fields", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p",
        contributionId: "d",
        impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": {} }) },
      },
    ]);
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["a.ts"])).toEqual({});
  });

  // Issue #9953: the renderer reads `decoration.url` as the click target
  // for the review-thread badge. The IPC merge must forward it — the prior
  // implementation only copied badge/tooltip/color and silently dropped
  // `url`, so the bugfix would have been non-functional in production.
  it("forwards decoration.url through the IPC boundary", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p",
        contributionId: "d",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({
            "a.ts": {
              badge: "3",
              tooltip: "3 unresolved review comments",
              color: "text-status-warning",
              url: "https://github.com/owner/repo/pull/42/files#diff-abc",
            },
          }),
        },
      },
    ]);
    const handler = getHandler();
    const result = (await handler(SENDER, "worktree-diff:/r", ["a.ts"])) as Record<
      string,
      { badge?: string; tooltip?: string; color?: string; url?: string }
    >;
    expect(result["a.ts"]).toEqual({
      badge: "3",
      tooltip: "3 unresolved review comments",
      color: "text-status-warning",
      url: "https://github.com/owner/repo/pull/42/files#diff-abc",
    });
  });

  it("preserves a url-only decoration through the empty-field cleanup", async () => {
    // A future provider may ship a deep-link with no badge/tooltip/color
    // (e.g. a "view related CI run" decoration). The cleanup must not
    // delete it just because the visual fields are absent.
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p",
        contributionId: "d",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({
            "a.ts": { url: "https://example.test/run/42" },
          }),
        },
      },
    ]);
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["a.ts"])).toEqual({
      "a.ts": { url: "https://example.test/run/42" },
    });
  });

  it("drops an empty-string url so a later provider can fill it", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p.first",
        contributionId: "d",
        impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { url: "" } }) },
      },
      {
        pluginId: "p.second",
        contributionId: "d",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({
            "a.ts": { url: "https://example.test/replacement" },
          }),
        },
      },
    ]);
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["a.ts"])).toEqual({
      "a.ts": { url: "https://example.test/replacement" },
    });
  });

  it("treats an empty-string field as absent so a later provider can fill it", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p.first",
        contributionId: "d",
        impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "" } }) },
      },
      {
        pluginId: "p.second",
        contributionId: "d",
        impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "7" } }) },
      },
    ]);
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["a.ts"])).toEqual({ "a.ts": { badge: "7" } });
  });

  it("drops decorations for paths the caller did not request", async () => {
    mockGetFileDecorationImpls.mockReturnValue([
      {
        pluginId: "p",
        contributionId: "d",
        impl: {
          provideDecorations: vi.fn().mockResolvedValue({
            "requested.ts": { badge: "1" },
            "not-requested.ts": { badge: "9" },
          }),
        },
      },
    ]);
    const handler = getHandler();
    expect(await handler(SENDER, "s:1", ["requested.ts"])).toEqual({
      "requested.ts": { badge: "1" },
    });
  });

  it("skips a provider that never settles and still returns the healthy one", async () => {
    vi.useFakeTimers();
    try {
      mockGetFileDecorationImpls.mockReturnValue([
        {
          pluginId: "p.hang",
          contributionId: "d",
          impl: { provideDecorations: vi.fn().mockReturnValue(new Promise(() => {})) },
        },
        {
          pluginId: "p.good",
          contributionId: "d",
          impl: {
            provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "4" } }),
          },
        },
      ]);
      const handler = getHandler();
      const promise = handler(SENDER, "s:1", ["a.ts"]) as Promise<unknown>;
      await vi.advanceTimersByTimeAsync(3000);
      expect(await promise).toEqual({ "a.ts": { badge: "4" } });
    } finally {
      vi.useRealTimers();
    }
  });

  describe("scoped to the sender's project (#13765)", () => {
    const LOCAL_A = "acme.local-a";
    const localImpl = {
      pluginId: LOCAL_A,
      contributionId: "d",
      impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { badge: "A" } }) },
    };
    const globalImpl = {
      pluginId: "acme.global",
      contributionId: "d",
      impl: { provideDecorations: vi.fn().mockResolvedValue({ "a.ts": { tooltip: "G" } }) },
    };

    it("activates and queries only the providers the sender's project can see", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      setPluginContributionScope(LOCAL_A, "project-a");
      mockGetProjectForWebContents.mockReturnValue("project-b");
      mockGetFileDecorationImpls.mockReturnValue([localImpl, globalImpl]);

      expect(await getHandler()(SENDER, "s:1", ["a.ts"])).toEqual({ "a.ts": { tooltip: "G" } });
      expect(pluginService.activatePluginsForFileDecorationScope).toHaveBeenCalledWith(
        "s:1",
        "project-b",
        null
      );
      expect(localImpl.impl.provideDecorations).not.toHaveBeenCalled();
    });

    it("neither activates nor queries an installed plugin the sender's project hides", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      hidePluginInProject("project-b", "acme.global");
      mockGetFileDecorationImpls.mockReturnValue([globalImpl]);

      mockGetProjectForWebContents.mockReturnValue("project-b");
      expect(await getHandler()(SENDER, "s:1", ["a.ts"])).toEqual({});
      expect(globalImpl.impl.provideDecorations).not.toHaveBeenCalled();
      expect(pluginService.activatePluginsForFileDecorationScope).toHaveBeenCalledWith(
        "s:1",
        "project-b",
        null
      );

      mockGetProjectForWebContents.mockReturnValue("project-c");
      expect(await getHandler()(SENDER, "s:1", ["a.ts"])).toEqual({ "a.ts": { tooltip: "G" } });
    });

    it("still serves the owning project's own provider", async () => {
      setPluginContributionScope(LOCAL_A, "project-a");
      mockGetProjectForWebContents.mockReturnValue("project-a");
      mockGetFileDecorationImpls.mockReturnValue([localImpl, globalImpl]);

      expect(await getHandler()(SENDER, "s:1", ["a.ts"])).toEqual({
        "a.ts": { badge: "A", tooltip: "G" },
      });
    });
  });

  describe("forge-gated providers (#17069)", () => {
    const github = {
      entry: {
        pluginId: "daintree.github",
        contribution: { id: "github", name: "GitHub", matches: ["github.com"] },
      },
      resolvedVia: "hostname",
    };

    beforeEach(() => {
      mockHasForgeGatedFileDecorations.mockReset().mockReturnValue(false);
      mockResolveProjectForgeProvider.mockReset();
      mockGetFileDecorationImpls.mockReturnValue([]);
      mockGetProjectForWebContents.mockReturnValue("project-a");
    });

    it("resolves the sender project's code forge and filters activation and lookup by it", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      mockHasForgeGatedFileDecorations.mockReturnValue(true);
      mockResolveProjectForgeProvider.mockResolvedValue(github);

      await getHandler()(SENDER, "worktree-diff:/r", ["a.ts"]);

      expect(mockResolveProjectForgeProvider).toHaveBeenCalledWith("project-a");
      expect(pluginService.activatePluginsForFileDecorationScope).toHaveBeenCalledWith(
        "worktree-diff:/r",
        "project-a",
        "daintree.github.github"
      );
      expect(mockGetFileDecorationImpls).toHaveBeenCalledWith(
        "worktree-diff:/r",
        "daintree.github.github"
      );
    });

    it("hands a GitLab project's forge through, which no GitHub-gated provider matches", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      mockHasForgeGatedFileDecorations.mockReturnValue(true);
      mockResolveProjectForgeProvider.mockResolvedValue({
        entry: {
          pluginId: "daintree.gitlab",
          contribution: { id: "gitlab", name: "GitLab", matches: ["gitlab.com"] },
        },
        resolvedVia: "hostname",
      });

      await getHandler()(SENDER, "worktree-diff:/r", ["a.ts"]);

      expect(pluginService.activatePluginsForFileDecorationScope).toHaveBeenCalledWith(
        "worktree-diff:/r",
        "project-a",
        "daintree.gitlab.gitlab"
      );
      expect(mockGetFileDecorationImpls).toHaveBeenCalledWith(
        "worktree-diff:/r",
        "daintree.gitlab.gitlab"
      );
    });

    it("waits for the plugin catalog before resolving, so a half-loaded registry can't decide", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      let releaseCatalog!: () => void;
      vi.mocked(pluginService.waitForCatalog).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseCatalog = resolve;
        })
      );
      mockHasForgeGatedFileDecorations.mockReturnValue(true);
      mockResolveProjectForgeProvider.mockResolvedValue(github);

      const pull = getHandler()(SENDER, "worktree-diff:/r", ["a.ts"]) as Promise<unknown>;
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(pluginService.waitForCatalog).toHaveBeenCalled();
      expect(mockResolveProjectForgeProvider).not.toHaveBeenCalled();

      releaseCatalog();
      await pull;
      expect(mockResolveProjectForgeProvider).toHaveBeenCalledTimes(1);
    });

    it("resolves no forge when the project's remote can't be read", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      mockHasForgeGatedFileDecorations.mockReturnValue(true);
      mockResolveProjectForgeProvider.mockRejectedValue(new Error("stale remote"));

      await getHandler()(SENDER, "worktree-diff:/r", ["a.ts"]);

      expect(pluginService.activatePluginsForFileDecorationScope).toHaveBeenCalledWith(
        "worktree-diff:/r",
        "project-a",
        null
      );
      expect(mockGetFileDecorationImpls).toHaveBeenCalledWith("worktree-diff:/r", null);
    });

    it("reads no git remote when no provider for the scope is gated", async () => {
      await getHandler()(SENDER, "worktree-files:/r", ["a.ts"]);
      expect(mockResolveProjectForgeProvider).not.toHaveBeenCalled();
    });

    it("resolves no forge for a sender with no project", async () => {
      mockHasForgeGatedFileDecorations.mockReturnValue(true);
      mockGetProjectForWebContents.mockReturnValue(null);

      await getHandler()(SENDER, "worktree-diff:/r", ["a.ts"]);

      expect(mockResolveProjectForgeProvider).not.toHaveBeenCalled();
      expect(mockGetFileDecorationImpls).toHaveBeenCalledWith("worktree-diff:/r", null);
    });
  });
});

// #11302: install progress + cancellation. The handler layer owns job
// registration and the targeted progress push; the registry owns the state
// machine (covered separately). These assert the seam between them.
describe("plugin install jobs (#11302)", () => {
  // Must be UUID-shaped: the handler rejects anything else before registering.
  const JOB_ID = "3f1c9a20-7d44-4e1b-9c88-0a5b6d2e4f77";

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  afterEach(() => {
    pluginInstallJobs.end(JOB_ID);
  });

  it("threads the jobId into installPlugin so the installer can find its signal", async () => {
    const file = join(tmpdir(), `plugin-job-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    mockInstallPlugin.mockResolvedValue({ status: "installed", pluginId: "acme.job" });
    try {
      const handler = getHandler("plugin:install-from-path");
      await handler({ sender: { id: 1 } }, file, JOB_ID);
      expect(mockInstallPlugin).toHaveBeenCalledWith(file, { jobId: JOB_ID });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("registers the job for the duration of the install and drops it afterwards", async () => {
    const file = join(tmpdir(), `plugin-job-live-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    let signalDuringInstall: AbortSignal | undefined;
    mockInstallPlugin.mockImplementation(() => {
      signalDuringInstall = pluginInstallJobs.signal(JOB_ID);
      return Promise.resolve({ status: "installed", pluginId: "acme.job" });
    });
    try {
      const handler = getHandler("plugin:install-from-path");
      await handler({ sender: { id: 1 } }, file, JOB_ID);
      // Live while the install runs...
      expect(signalDuringInstall).toBeDefined();
      // ...and reaped by the handler's finally, so nothing leaks between installs.
      expect(pluginInstallJobs.signal(JOB_ID)).toBeUndefined();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("ignores a malformed jobId rather than registering it", async () => {
    const file = join(tmpdir(), `plugin-job-bad-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const BAD_ID = "../../etc/passwd";
    // Inspect DURING the install: the wrapper's `finally` reaps the record
    // either way, so checking after the handler returns would pass even if the
    // malformed id had been accepted.
    let registeredDuringInstall: AbortSignal | undefined;
    let optsDuringInstall: unknown;
    mockInstallPlugin.mockImplementation((_p: string, opts: unknown) => {
      registeredDuringInstall = pluginInstallJobs.signal(BAD_ID);
      optsDuringInstall = opts;
      return Promise.resolve({ status: "installed", pluginId: "acme.job" });
    });
    try {
      const handler = getHandler("plugin:install-from-path");
      // Not UUID-shaped: a compromised renderer must not be able to push
      // arbitrary strings into the registry or the progress payload.
      await handler({ sender: { id: 1 } }, file, BAD_ID);
      expect(registeredDuringInstall).toBeUndefined();
      // ...and the rejected id must not reach the installer either.
      expect(optsDuringInstall).toBeUndefined();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("installs without a job rather than joining an id another install already owns", async () => {
    // Two installs under one id would share a controller and an emitter:
    // cancelling one would abort the other, either could commit the other's
    // record, and progress would be pushed to the wrong window. The second must
    // therefore run detached — no progress — rather than latch onto the first.
    const file = join(tmpdir(), `plugin-job-dup-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const firstEmit = vi.fn();
    pluginInstallJobs.begin(JOB_ID, firstEmit);
    let optsDuringInstall: unknown = "unset";
    mockInstallPlugin.mockImplementation((_p: string, opts: unknown) => {
      optsDuringInstall = opts;
      return Promise.resolve({ status: "installed", pluginId: "acme.job" });
    });
    try {
      const handler = getHandler("plugin:install-from-path");
      await handler({ sender: { id: 1 } }, file, JOB_ID);
      expect(optsDuringInstall).toBeUndefined();
      // The pre-existing owner's emitter never saw the interloper's progress.
      expect(firstEmit).not.toHaveBeenCalled();
      // ...and its job survived the second install's teardown.
      expect(pluginInstallJobs.signal(JOB_ID)).toBeDefined();
    } finally {
      await rm(file, { force: true });
    }
  });

  it("cancels a live job and reports it", async () => {
    const file = join(tmpdir(), `plugin-job-cancel-${process.pid}.dntr`);
    await writeFile(file, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const cancel = getHandler("plugin:cancel-install");
    let cancelResult: unknown;
    mockInstallPlugin.mockImplementation(async () => {
      cancelResult = await cancel({}, JOB_ID);
      return { status: "cancelled" };
    });
    try {
      const handler = getHandler("plugin:install-from-path");
      const result = await handler({ sender: { id: 1 } }, file, JOB_ID);
      expect(cancelResult).toBe(true);
      expect(result).toEqual({ status: "cancelled" });
    } finally {
      await rm(file, { force: true });
    }
  });

  it("reports false for an unknown or already-finished job", async () => {
    const cancel = getHandler("plugin:cancel-install");
    // Nothing is in flight — the renderer must learn the cancel did nothing
    // rather than see a button that silently no-ops.
    expect(await cancel({}, "00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(await cancel({}, "not a job id")).toBe(false);
  });

  describe("plugin recipe handlers (#11860)", () => {
    const registered = {
      id: "acme.tools.deploy",
      name: "Deploy",
      terminals: [{ type: "terminal" as const, command: "ls" }],
      createdAt: 0,
      origin: { kind: "plugin" as const, pluginId: "acme.tools", contributionId: "deploy" },
    };

    it("plugin:tours-get returns the tours after init, for a sender with no project (#12773)", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
      let releaseGate: () => void = () => {};
      waitForCatalog.mockReturnValueOnce(new Promise<void>((resolve) => (releaseGate = resolve)));
      const tour = { id: "acme.tools.welcome", pluginId: "acme.tools", title: "Welcome" };
      mockGetPluginTours.mockReturnValueOnce([tour]);

      const inFlight = getHandler("plugin:tours-get")({ sender: { id: 1 } }) as Promise<unknown>;
      await Promise.resolve();
      expect(mockGetPluginTours).not.toHaveBeenCalled();
      releaseGate();
      await expect(inFlight).resolves.toEqual([tour]);
    });

    it("plugin:hosted-views-get serves each project only the views it may see (#13770)", async () => {
      const LOCAL = "project__project-a__acme.local";
      const view = (pluginId: string): PluginHostedViewDescriptor => ({
        id: `plugin-view:${pluginId}/prefs`,
        pluginId,
        viewId: "prefs",
        location: "settings",
        name: `${pluginId} settings`,
        componentPath: `plugin://${pluginId}/prefs.js`,
      });
      registerPluginHostedViews("acme.tools", [view("acme.tools")]);
      registerPluginHostedViews(LOCAL, [view(LOCAL)]);
      setPluginContributionScope(LOCAL, "project-a");
      const pull = () => getHandler("plugin:hosted-views-get")({ sender: { id: 1 } });

      try {
        // A project plugin's view reaches only its own project.
        mockGetProjectForWebContents.mockReturnValue("project-b");
        await expect(pull()).resolves.toEqual([view("acme.tools")]);
        mockGetProjectForWebContents.mockReturnValue("project-a");
        await expect(pull()).resolves.toEqual([view("acme.tools"), view(LOCAL)]);

        // An installed plugin's view reaches only projects that show it.
        hidePluginInProject("project-a", "acme.tools");
        await expect(pull()).resolves.toEqual([view(LOCAL)]);
        mockGetProjectForWebContents.mockReturnValue("project-b");
        await expect(pull()).resolves.toEqual([view("acme.tools")]);
      } finally {
        clearPluginHostedViewRegistry();
      }
    });

    it("plugin:recipes-get serves only the recipes the sender's project shows, after init (#13765)", async () => {
      const { pluginService } = await import("../../../services/PluginService.js");
      const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
      let releaseGate: () => void = () => {};
      waitForCatalog.mockReturnValueOnce(new Promise<void>((resolve) => (releaseGate = resolve)));
      mockGetPluginRecipes.mockReturnValue([registered]);
      hidePluginInProject("project-a", "acme.tools");
      mockGetProjectForWebContents.mockReturnValue("project-a");

      try {
        const inFlight = getHandler("plugin:recipes-get")({
          sender: { id: 1 },
        }) as Promise<unknown>;
        await Promise.resolve();
        expect(mockGetPluginRecipes).not.toHaveBeenCalled();
        releaseGate();
        await expect(inFlight).resolves.toEqual([]);

        mockGetProjectForWebContents.mockReturnValue("project-b");
        await expect(getHandler("plugin:recipes-get")({ sender: { id: 1 } })).resolves.toEqual([
          registered,
        ]);
        // A sender with no project binding is not a project that hid anything.
        mockGetProjectForWebContents.mockReturnValue(null);
        await expect(getHandler("plugin:recipes-get")({ sender: { id: 1 } })).resolves.toEqual([
          registered,
        ]);
      } finally {
        mockGetPluginRecipes.mockReturnValue([]);
      }
    });

    // The metadata writes resolve the recipe through the sender's project view,
    // so each starts from a registry that holds it and a sender to resolve.
    const sender = { sender: { id: 1 } };
    afterEach(() => {
      mockGetPluginRecipes.mockReturnValue([]);
      mockRecordPluginRecipeUse.mockReset();
      mockUpdatePluginRecipeMetadata.mockReset();
    });

    it("plugin:recipe-record-use forwards a valid id and timestamp", async () => {
      mockGetPluginRecipes.mockReturnValue([registered]);
      const handler = getHandler("plugin:recipe-record-use");
      mockRecordPluginRecipeUse.mockResolvedValueOnce(registered);
      await expect(handler(sender, "acme.tools.deploy", 1234)).resolves.toEqual(registered);
      expect(mockRecordPluginRecipeUse).toHaveBeenCalledWith("acme.tools.deploy", 1234);
    });

    it("plugin:recipe-record-use rejects an unusable id or timestamp before reaching the service", async () => {
      // TS types are not runtime guarantees across contextBridge — a buggy or
      // hostile renderer can send anything, and a NaN timestamp would otherwise
      // be persisted as a run that sorts unpredictably forever.
      mockGetPluginRecipes.mockReturnValue([registered]);
      const handler = getHandler("plugin:recipe-record-use");
      for (const args of [
        ["", 1] as const,
        [null, 1] as const,
        ["acme.tools.deploy", Number.NaN] as const,
        ["acme.tools.deploy", 0] as const,
        ["acme.tools.deploy", -5] as const,
        ["acme.tools.deploy", "1234"] as const,
      ]) {
        await expect(handler(sender, ...args)).rejects.toThrow();
      }
      expect(mockRecordPluginRecipeUse).not.toHaveBeenCalled();
    });

    it("plugin:recipe-metadata-update accepts only the two user-owned fields", async () => {
      mockGetPluginRecipes.mockReturnValue([registered]);
      const handler = getHandler("plugin:recipe-metadata-update");
      mockUpdatePluginRecipeMetadata.mockResolvedValue(registered);

      await handler(sender, "acme.tools.deploy", { showInEmptyState: false, autoAssign: null });
      expect(mockUpdatePluginRecipeMetadata).toHaveBeenCalledWith("acme.tools.deploy", {
        showInEmptyState: false,
        autoAssign: null,
      });

      // Provenance is resolved from the registry, never taken from the caller —
      // an unknown key is dropped rather than reaching the store.
      mockUpdatePluginRecipeMetadata.mockClear();
      await handler(sender, "acme.tools.deploy", { pluginId: "evil.plugin", terminals: [] });
      expect(mockUpdatePluginRecipeMetadata).toHaveBeenCalledWith("acme.tools.deploy", {});
    });

    it("plugin:recipe-metadata-update rejects malformed patch values", async () => {
      mockGetPluginRecipes.mockReturnValue([registered]);
      const handler = getHandler("plugin:recipe-metadata-update");
      mockUpdatePluginRecipeMetadata.mockResolvedValue(registered);
      for (const patch of [
        "not-an-object",
        null,
        { showInEmptyState: "yes" },
        { autoAssign: "sometimes" },
      ]) {
        await expect(handler(sender, "acme.tools.deploy", patch)).rejects.toThrow();
      }
      expect(mockUpdatePluginRecipeMetadata).not.toHaveBeenCalled();
    });

    it("refuses a metadata write to a recipe the sender's project cannot see (#13796)", async () => {
      const LOCAL = "project__project-a__acme.local";
      const local = {
        ...registered,
        id: `${LOCAL}.boot`,
        origin: { kind: "plugin" as const, pluginId: LOCAL, contributionId: "boot" },
      };
      setPluginContributionScope(LOCAL, "project-a");
      hidePluginInProject("project-b", "acme.tools");
      mockGetPluginRecipes.mockReturnValue([registered, local]);
      mockRecordPluginRecipeUse.mockResolvedValue(local);
      mockUpdatePluginRecipeMetadata.mockResolvedValue(local);
      const recordUse = getHandler("plugin:recipe-record-use");
      const update = getHandler("plugin:recipe-metadata-update");

      // Another project's plugin recipe, from a foreign project and from a
      // sender with no project at all.
      for (const project of ["project-b", null]) {
        mockGetProjectForWebContents.mockReturnValue(project);
        await expect(recordUse(sender, local.id, 1)).rejects.toThrow(/not found/);
        await expect(update(sender, local.id, { showInEmptyState: true })).rejects.toThrow(
          /not found/
        );
      }
      // An installed plugin hidden in the sender's project.
      mockGetProjectForWebContents.mockReturnValue("project-b");
      await expect(recordUse(sender, registered.id, 1)).rejects.toThrow(/not found/);
      // An id the registry does not hold at all.
      await expect(recordUse(sender, "acme.tools.missing", 1)).rejects.toThrow(/not found/);
      expect(mockRecordPluginRecipeUse).not.toHaveBeenCalled();
      expect(mockUpdatePluginRecipeMetadata).not.toHaveBeenCalled();

      // The owning project writes through.
      mockGetProjectForWebContents.mockReturnValue("project-a");
      await expect(recordUse(sender, local.id, 1)).resolves.toEqual(local);
      await expect(update(sender, local.id, { showInEmptyState: true })).resolves.toEqual(local);
    });
  });
});

describe("project-local plugin handlers", () => {
  const PROJECT = "a".repeat(64);

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  beforeEach(() => {
    mockListProjectPlugins.mockReturnValue([]);
    mockSetProjectPluginTrust.mockResolvedValue(undefined);
    mockSetProjectPluginMuted.mockResolvedValue(undefined);
    mockGetProjectPluginVisibility.mockReturnValue({
      defaultHiddenPluginIds: [],
      overrides: {},
    });
    mockActivateStagedProjectPlugin.mockResolvedValue(undefined);
    mockReloadProjectPlugins.mockResolvedValue(undefined);
  });

  it("resolves the project from the SENDER, never from an argument", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    mockListProjectPlugins.mockReturnValue([{ projectId: PROJECT, id: "acme.dashboard" }]);

    const result = await getHandler("plugin:project-list")({ sender: { id: 1 } });

    expect(mockListProjectPlugins).toHaveBeenCalledWith(PROJECT);
    expect(result).toEqual([{ projectId: PROJECT, id: "acme.dashboard" }]);
  });

  it("returns an empty list for a sender with no project binding", async () => {
    mockGetProjectForWebContents.mockReturnValue(null);
    expect(await getHandler("plugin:project-list")({ sender: { id: 1 } })).toEqual([]);
    expect(mockListProjectPlugins).not.toHaveBeenCalled();
  });

  it("records a trust decision against the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await getHandler("plugin:project-set-trust")({ sender: { id: 1 } }, "enabled");
    expect(mockSetProjectPluginTrust).toHaveBeenCalledWith(PROJECT, "enabled");
  });

  it("rejects an unknown trust decision", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await expect(
      getHandler("plugin:project-set-trust")({ sender: { id: 1 } }, "always")
    ).rejects.toThrow(/invalid trust decision/);
    expect(mockSetProjectPluginTrust).not.toHaveBeenCalled();
  });

  it("refuses to record trust for a sender with no project", async () => {
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(
      getHandler("plugin:project-set-trust")({ sender: { id: 1 } }, "enabled")
    ).rejects.toThrow(/no project/);
  });

  it("reads the sender's project slot state, named by that project", async () => {
    const snapshot = {
      projectId: PROJECT,
      revision: 3,
      slots: {},
      choices: { emptyCanvas: { pluginId: "acme.dashboard", choice: "stock", decidedAt: 1 } },
    };
    mockGetProjectSurfacesSnapshot.mockReturnValue(snapshot);
    mockGetProjectForWebContents.mockReturnValue(PROJECT);

    expect(await getHandler("plugin:project-surfaces-get")({ sender: { id: 1 } })).toEqual(
      snapshot
    );
    // The project comes from the sender's registration; the call takes no argument.
    expect(mockGetProjectSurfacesSnapshot).toHaveBeenCalledWith(PROJECT);
  });

  it("answers null, not an empty set, for a sender with no project binding yet", async () => {
    // An empty set would read as "never answered" and re-ask a user who did.
    mockGetProjectForWebContents.mockReturnValue(null);

    expect(await getHandler("plugin:project-surfaces-get")({ sender: { id: 1 } })).toBeNull();
    expect(mockGetProjectSurfacesSnapshot).not.toHaveBeenCalled();
  });

  it("records a surface choice against the sender's project without naming a plugin", async () => {
    const snapshot = {
      projectId: PROJECT,
      revision: 4,
      slots: {},
      choices: { emptyCanvas: { pluginId: "acme.dashboard", choice: "stock", decidedAt: 1 } },
    };
    mockSetProjectSurfaceChoice.mockReturnValue(snapshot);
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const set = getHandler("plugin:project-surface-choice-set");

    // Main answers about the slot's current owner; the renderer only says which
    // canvas it wants.
    expect(await set({ sender: { id: 1 } }, "emptyCanvas", "stock")).toEqual(snapshot);
    expect(mockSetProjectSurfaceChoice).toHaveBeenCalledWith(
      PROJECT,
      "emptyCanvas",
      "stock",
      undefined
    );

    await set({ sender: { id: 1 } }, "emptyCanvas", null);
    expect(mockSetProjectSurfaceChoice).toHaveBeenLastCalledWith(
      PROJECT,
      "emptyCanvas",
      null,
      undefined
    );

    // A selectable answer names its option; main checks it against what is on offer.
    await set({ sender: { id: 1 } }, "emptyCanvas", "surface", "acme.side");
    expect(mockSetProjectSurfaceChoice).toHaveBeenLastCalledWith(
      PROJECT,
      "emptyCanvas",
      "surface",
      "acme.side"
    );
  });

  it("rejects an unknown surface slot or choice, and a sender with no project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const set = getHandler("plugin:project-surface-choice-set");

    await expect(set({ sender: { id: 1 } }, "defaultLayout", "stock")).rejects.toThrow(
      /unknown surface slot/
    );
    await expect(set({ sender: { id: 1 } }, "fileEditor:", "stock")).rejects.toThrow(
      /unknown surface slot/
    );
    await expect(set({ sender: { id: 1 } }, "emptyCanvas", "hidden")).rejects.toThrow(
      /choice must be/
    );
    await expect(set({ sender: { id: 1 } }, "emptyCanvas", "surface", "")).rejects.toThrow(
      /optionId must be/
    );
    await expect(set({ sender: { id: 1 } }, "emptyCanvas", "surface", 7)).rejects.toThrow(
      /optionId must be/
    );

    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(set({ sender: { id: 1 } }, "emptyCanvas", "stock")).rejects.toThrow(/no project/);
    expect(mockSetProjectSurfaceChoice).not.toHaveBeenCalled();
  });

  it("records an answer about several slots in the sender's project, once init has run", async () => {
    const { pluginService } = await import("../../../services/PluginService.js");
    const waitForCatalog = vi.mocked(pluginService.waitForCatalog);
    let releaseGate: () => void = () => {};
    waitForCatalog.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseGate = resolve;
      })
    );
    const snapshot = { projectId: PROJECT, revision: 5, slots: {}, choices: {} };
    mockSetProjectSurfaceChoices.mockReturnValue(snapshot);
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const updates = [{ slot: "emptyCanvas", choice: "stock" }];

    const inFlight = getHandler("plugin:project-surface-choices-set")(
      { sender: { id: 1 } },
      updates
    ) as Promise<unknown>;
    await Promise.resolve();
    await Promise.resolve();
    // The owner each answer is about comes from the claim registry, which
    // startup activation fills.
    expect(mockSetProjectSurfaceChoices).not.toHaveBeenCalled();
    releaseGate();

    expect(await inFlight).toEqual(snapshot);
    expect(mockSetProjectSurfaceChoices).toHaveBeenCalledWith(PROJECT, updates);
  });

  it("rejects a malformed multi-slot answer before main sees any of it", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const set = getHandler("plugin:project-surface-choices-set");
    const ok = { slot: "emptyCanvas", choice: "stock" };

    await expect(set({ sender: { id: 1 } }, [])).rejects.toThrow(/at least one slot/);
    await expect(set({ sender: { id: 1 } }, "emptyCanvas")).rejects.toThrow(/at least one slot/);
    const oneTooMany = Array.from({ length: MAX_PROJECT_SURFACE_UPDATES + 1 }, () => ok);
    await expect(set({ sender: { id: 1 } }, oneTooMany)).rejects.toThrow(/more updates than/);
    await expect(set({ sender: { id: 1 } }, [null])).rejects.toThrow(/must be an object/);
    await expect(
      set({ sender: { id: 1 } }, [{ slot: "defaultLayout", choice: "stock" }])
    ).rejects.toThrow(/unknown surface slot/);
    await expect(
      set({ sender: { id: 1 } }, [{ slot: "emptyCanvas", choice: "hidden" }])
    ).rejects.toThrow(/choice must be/);
    await expect(
      set({ sender: { id: 1 } }, [{ slot: "emptyCanvas", choice: "surface", optionId: "" }])
    ).rejects.toThrow(/optionId must be/);
    await expect(
      set({ sender: { id: 1 } }, [{ slot: "emptyCanvas", choice: "stock", ownerId: 7 }])
    ).rejects.toThrow(/ownerId must be/);

    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(set({ sender: { id: 1 } }, [ok])).rejects.toThrow(/no project/);
    expect(mockSetProjectSurfaceChoices).not.toHaveBeenCalled();
  });

  it("activates a staged plugin by manifest id and rejects a malformed one", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await getHandler("plugin:project-activate-staged")({ sender: { id: 1 } }, "acme.dashboard");
    expect(mockActivateStagedProjectPlugin).toHaveBeenCalledWith(PROJECT, "acme.dashboard");

    await expect(
      getHandler("plugin:project-activate-staged")({ sender: { id: 1 } }, "../../etc/passwd")
    ).rejects.toThrow(/scoped plugin name/);
  });

  it("reloads the sender's project only", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await getHandler("plugin:project-reload")({ sender: { id: 1 } });
    expect(mockReloadProjectPlugins).toHaveBeenCalledWith(PROJECT);
  });

  it("mutes a plugin against the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await getHandler("plugin:project-set-muted")({ sender: { id: 1 } }, "acme.dashboard", true);
    expect(mockSetProjectPluginMuted).toHaveBeenCalledWith(PROJECT, "acme.dashboard", true);
  });

  it("rejects a malformed plugin id and a non-boolean mute", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await expect(
      getHandler("plugin:project-set-muted")({ sender: { id: 1 } }, "../../etc/passwd", true)
    ).rejects.toThrow(/scoped plugin name/);
    await expect(
      getHandler("plugin:project-set-muted")({ sender: { id: 1 } }, "acme.dashboard", "yes")
    ).rejects.toThrow(/must be a boolean/);
    expect(mockSetProjectPluginMuted).not.toHaveBeenCalled();
  });

  it("refuses to mute for a sender with no project", async () => {
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(
      getHandler("plugin:project-set-muted")({ sender: { id: 1 } }, "acme.dashboard", true)
    ).rejects.toThrow(/no project/);
  });

  it("reads the visibility overlay for the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    mockGetProjectPluginVisibility.mockReturnValue({
      defaultHiddenPluginIds: ["acme.tools"],
      overrides: { "acme.tools": true },
    });
    const result = await getHandler("plugin:project-visibility-get")({ sender: { id: 1 } });
    expect(mockGetProjectPluginVisibility).toHaveBeenCalledWith(PROJECT);
    expect(result).toEqual({
      defaultHiddenPluginIds: ["acme.tools"],
      overrides: { "acme.tools": true },
    });
  });

  it("returns an empty overlay for a sender with no project binding", async () => {
    mockGetProjectForWebContents.mockReturnValue(null);
    expect(await getHandler("plugin:project-visibility-get")({ sender: { id: 1 } })).toEqual({
      defaultHiddenPluginIds: [],
      overrides: {},
    });
    expect(mockGetProjectPluginVisibility).not.toHaveBeenCalled();
  });

  it("accepts true, false and null as a visibility decision", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    for (const visible of [true, false, null]) {
      await getHandler("plugin:project-visibility-set")(
        { sender: { id: 1 } },
        "acme.tools",
        visible
      );
      expect(mockSetProjectPluginVisibility).toHaveBeenCalledWith(PROJECT, "acme.tools", visible);
    }
  });

  it("rejects a non-boolean, non-null visibility decision", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await expect(
      getHandler("plugin:project-visibility-set")({ sender: { id: 1 } }, "acme.tools", "maybe")
    ).rejects.toThrow(/boolean or null/);
    expect(mockSetProjectPluginVisibility).not.toHaveBeenCalled();
  });

  describe("per-project enable of an installed package", () => {
    const setEnabled = (...args: unknown[]) =>
      getHandler("plugin:project-instance-set-enabled")({ sender: { id: 1 } }, ...args);

    beforeEach(() => {
      mockGetProjectForWebContents.mockReturnValue(PROJECT);
      mockGetProjectById.mockImplementation((id) =>
        id === PROJECT ? { path: "/repo/sender" } : { path: "/repo/other" }
      );
      mockGetInstalledPackageMode.mockReturnValue("project");
      mockSetProjectInstanceEnabled.mockResolvedValue(undefined);
    });

    it("enables and disables in the sender's project, with the sender's root", async () => {
      await setEnabled("acme.ledger", true);
      await setEnabled("acme.ledger", false);
      expect(mockSetProjectInstanceEnabled.mock.calls).toEqual([
        [PROJECT, "/repo/sender", "acme.ledger", true],
        [PROJECT, "/repo/sender", "acme.ledger", false],
      ]);
    });

    it("ignores any extra argument naming another project", async () => {
      await setEnabled("acme.ledger", true, "b".repeat(64), "/repo/other");
      expect(mockGetProjectById).toHaveBeenCalledWith(PROJECT);
      expect(mockSetProjectInstanceEnabled).toHaveBeenCalledWith(
        PROJECT,
        "/repo/sender",
        "acme.ledger",
        true
      );
    });

    it("rejects a sender with no project", async () => {
      mockGetProjectForWebContents.mockReturnValue(null);
      await expect(setEnabled("acme.ledger", true)).rejects.toMatchObject({
        code: "VALIDATION",
        message: expect.stringMatching(/no project/),
      });
      expect(mockSetProjectInstanceEnabled).not.toHaveBeenCalled();
    });

    it("rejects a non-boolean value and a malformed id", async () => {
      await expect(setEnabled("acme.ledger", "yes")).rejects.toMatchObject({
        code: "VALIDATION",
        message: expect.stringMatching(/must be a boolean/),
      });
      await expect(setEnabled("../../etc/passwd", true)).rejects.toMatchObject({
        code: "VALIDATION",
      });
      expect(mockSetProjectInstanceEnabled).not.toHaveBeenCalled();
    });

    it("rejects an id that is not an installed package", async () => {
      mockGetInstalledPackageMode.mockReturnValue(null);
      await expect(setEnabled("acme.ghost", true)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(mockSetProjectInstanceEnabled).not.toHaveBeenCalled();
    });

    it("rejects a singleton package, and an instanced one that is switched off", async () => {
      mockGetInstalledPackageMode.mockReturnValue("singleton");
      await expect(setEnabled("acme.plain", true)).rejects.toMatchObject({
        code: "UNSUPPORTED",
        message: expect.stringMatching(/runs once for every project/),
      });
      mockGetInstalledPackageMode.mockReturnValue("project-unavailable");
      await expect(setEnabled("acme.ledger", true)).rejects.toMatchObject({
        code: "UNSUPPORTED",
        message: expect.stringMatching(/turned off or blocked/),
      });
      expect(mockSetProjectInstanceEnabled).not.toHaveBeenCalled();
    });

    it("rejects a sender whose project is no longer known", async () => {
      mockGetProjectById.mockReturnValue(undefined);
      await expect(setEnabled("acme.ledger", true)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(mockSetProjectInstanceEnabled).not.toHaveBeenCalled();
    });
  });

  it("reads the SENDER project's layout seed, and nothing for a sender with no project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    mockGetProjectLayoutSeed.mockReturnValue({ status: "pending", at: 1 });
    const get = getHandler("plugin:project-layout-seed-get");

    expect(await get({ sender: { id: 1 } })).toEqual({ status: "pending", at: 1 });
    expect(mockGetProjectLayoutSeed).toHaveBeenCalledWith(PROJECT);

    mockGetProjectLayoutSeed.mockClear();
    mockGetProjectForWebContents.mockReturnValue(null);
    expect(await get({ sender: { id: 1 } })).toBeNull();
    expect(mockGetProjectLayoutSeed).not.toHaveBeenCalled();
  });

  it("advances the SENDER project's layout seed and validates its arguments", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const result = { advanced: true, record: { status: "settled", outcome: "applied", at: 2 } };
    mockAdvanceProjectLayoutSeed.mockReturnValue(result);
    const advance = getHandler("plugin:project-layout-seed-advance");

    expect(await advance({ sender: { id: 1 } }, "pending", "settled", "applied")).toEqual(result);
    expect(mockAdvanceProjectLayoutSeed).toHaveBeenCalledWith(
      PROJECT,
      "pending",
      "settled",
      "applied",
      1
    );

    mockAdvanceProjectLayoutSeed.mockClear();
    await expect(advance({ sender: { id: 1 } }, "pending", "gone")).rejects.toThrow(
      /unknown status/
    );
    await expect(advance({ sender: { id: 1 } }, "pending", "settled", "won")).rejects.toThrow(
      /unknown outcome/
    );
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(advance({ sender: { id: 1 } }, "pending", "offered")).rejects.toThrow(
      /no project/
    );
    expect(mockAdvanceProjectLayoutSeed).not.toHaveBeenCalled();
  });

  it("lets a claim on the seed lapse with the view that holds it (#14106)", async () => {
    const { EventEmitter } = await import("node:events");
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const advance = getHandler("plugin:project-layout-seed-advance");
    const view = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false });

    mockAdvanceProjectLayoutSeed.mockReturnValue({
      advanced: true,
      record: { status: "applying", outcome: "applied", at: 1 },
    });
    await advance({ sender: view }, "pending", "applying", "applied");
    expect(mockAdvanceProjectLayoutSeed).toHaveBeenLastCalledWith(
      PROJECT,
      "pending",
      "applying",
      "applied",
      7
    );
    // A reload replaces the renderer that was applying.
    view.emit("did-navigate");
    expect(mockReleaseProjectLayoutSeedClaim).toHaveBeenCalledWith(PROJECT, 7);
    expect(view.listenerCount("render-process-gone")).toBe(0);

    // A claim that ends normally stops watching its view.
    mockReleaseProjectLayoutSeedClaim.mockClear();
    await advance({ sender: view }, "failed", "applying");
    mockAdvanceProjectLayoutSeed.mockReturnValue({
      advanced: true,
      record: { status: "settled", outcome: "applied", at: 2 },
    });
    await advance({ sender: view }, "applying", "settled");
    expect(view.listenerCount("did-navigate")).toBe(0);
    view.emit("render-process-gone");
    expect(mockReleaseProjectLayoutSeedClaim).not.toHaveBeenCalled();
  });

  it("reads and records the SENDER project's application welcome (#14106)", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    const get = getHandler("plugin:project-welcome-get");
    const set = getHandler("plugin:project-welcome-set");
    mockGetProjectWelcome.mockReturnValue({ version: 1, status: "skipped", at: 1 });
    mockSetProjectWelcome.mockReturnValue({ version: 2, status: "completed", at: 2 });

    expect(await get({ sender: { id: 1 } }, "acme.ledger", "welcome")).toEqual({
      version: 1,
      status: "skipped",
      at: 1,
    });
    expect(mockGetProjectWelcome).toHaveBeenCalledWith(PROJECT, "acme.ledger", "welcome");
    expect(await set({ sender: { id: 1 } }, "acme.ledger", "welcome", 2, "completed")).toEqual({
      version: 2,
      status: "completed",
      at: 2,
    });
    expect(mockSetProjectWelcome).toHaveBeenCalledWith(
      PROJECT,
      "acme.ledger",
      "welcome",
      2,
      "completed"
    );

    mockSetProjectWelcome.mockClear();
    await expect(
      set({ sender: { id: 1 } }, "acme.ledger", "welcome", 0, "completed")
    ).rejects.toThrow(/positive integer/);
    await expect(
      set({ sender: { id: 1 } }, "acme.ledger", "welcome", 1, "started")
    ).rejects.toThrow(/unknown status/);
    await expect(set({ sender: { id: 1 } }, 3, "welcome", 1, "skipped")).rejects.toThrow(
      /must be strings/
    );
    mockGetProjectForWebContents.mockReturnValue(null);
    expect(await get({ sender: { id: 1 } }, "acme.ledger", "welcome")).toBeNull();
    await expect(
      set({ sender: { id: 1 } }, "acme.ledger", "welcome", 1, "skipped")
    ).rejects.toThrow(/no project/);
    expect(mockSetProjectWelcome).not.toHaveBeenCalled();
  });

  it("sets the visibility default and validates its arguments", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT);
    await getHandler("plugin:visibility-default-set")({ sender: { id: 1 } }, "acme.tools", true);
    expect(mockSetPluginVisibilityDefault).toHaveBeenCalledWith(PROJECT, "acme.tools", true);

    await expect(
      getHandler("plugin:visibility-default-set")({ sender: { id: 1 } }, "../escape", true)
    ).rejects.toThrow(/scoped plugin name/);
    await expect(
      getHandler("plugin:visibility-default-set")({ sender: { id: 1 } }, "acme.tools", "yes")
    ).rejects.toThrow(/must be a boolean/);
  });
});

describe("plugin:invoke project binding", () => {
  const PROJECT_A = "a".repeat(64);
  const PROJECT_B = "b".repeat(64);
  const INSTANCE_A = `project__${PROJECT_A}__acme.dashboard`;
  const trustedEvent = { senderFrame: { url: "app://daintree/" }, sender: { id: 33 } };

  function invokeHandler() {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === "plugin:invoke")![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("rejects a project plugin invoked from a different project's renderer", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(invokeHandler()(trustedEvent, INSTANCE_A, "get-data")).rejects.toThrow(
      /different project/
    );
    expect(mockDispatchHandler).not.toHaveBeenCalled();
  });

  it("rejects a project plugin invoked from a renderer with no project", async () => {
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(invokeHandler()(trustedEvent, INSTANCE_A, "get-data")).rejects.toThrow(
      /different project/
    );
    expect(mockDispatchHandler).not.toHaveBeenCalled();
  });

  it("allows a project plugin invoked from its own project's renderer", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    mockDispatchHandler.mockResolvedValue({ ok: true });
    await invokeHandler()(trustedEvent, INSTANCE_A, "get-data");
    expect(mockDispatchHandler).toHaveBeenCalledWith(
      INSTANCE_A,
      "get-data",
      expect.objectContaining({ projectId: PROJECT_A, pluginId: INSTANCE_A }),
      [],
      undefined
    );
  });

  it("leaves an app-global plugin id unconstrained by the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    mockDispatchHandler.mockResolvedValue({ ok: true });
    await invokeHandler()(trustedEvent, "acme.dashboard", "get-data");
    expect(mockDispatchHandler).toHaveBeenCalled();
  });
});

describe("plugin settings project ownership", () => {
  const PROJECT_A = "a".repeat(64);
  const PROJECT_B = "b".repeat(64);
  const INSTANCE_A = `project__${PROJECT_A}__acme.dashboard`;

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  beforeEach(() => {
    mockGetSettingValuesForUi.mockResolvedValue({});
    mockRevealSecretSettingForUi.mockResolvedValue("s3cret");
  });

  it("refuses to read another project's plugin settings", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:settings-get-values")(
        { sender: { id: 1 } },
        INSTANCE_A,
        "project",
        PROJECT_A
      )
    ).rejects.toThrow(/different project/);
    expect(mockGetSettingValuesForUi).not.toHaveBeenCalled();
  });

  it("refuses to decrypt another project's plugin secret", async () => {
    // The worst case of the same hole: an instance key is not a secret, so
    // without the sender check any renderer that knows A's ids could read A's
    // stored credentials in plaintext.
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:settings-reveal-secret")(
        { sender: { id: 1 } },
        INSTANCE_A,
        "token",
        "project",
        PROJECT_A
      )
    ).rejects.toThrow(/different project/);
    expect(mockRevealSecretSettingForUi).not.toHaveBeenCalled();
  });

  it("refuses a project id the sender does not own even for an app-global plugin", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:settings-get-values")(
        { sender: { id: 1 } },
        "acme.dashboard",
        "project",
        PROJECT_A
      )
    ).rejects.toThrow(/different project/);
    expect(mockGetSettingValuesForUi).not.toHaveBeenCalled();
  });

  it("allows a project plugin read from its own project's renderer", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    await getHandler("plugin:settings-get-values")(
      { sender: { id: 1 } },
      INSTANCE_A,
      "project",
      PROJECT_A
    );
    expect(mockGetSettingValuesForUi).toHaveBeenCalledWith(INSTANCE_A, "project", PROJECT_A);
  });

  it("leaves user-scope settings unconstrained by the sender's project", async () => {
    // `projectId: null` is the "user" scope and names no project to own.
    mockGetProjectForWebContents.mockReturnValue(null);
    await getHandler("plugin:settings-get-values")(
      { sender: { id: 1 } },
      "acme.dashboard",
      "user",
      null
    );
    expect(mockGetSettingValuesForUi).toHaveBeenCalledWith("acme.dashboard", "user", null);
  });
});

describe("cross-project plugin control", () => {
  const PROJECT_A = "a".repeat(64);
  const PROJECT_B = "b".repeat(64);
  const INSTANCE_A = `project__${PROJECT_A}__acme.dashboard`;
  const KIND_A = `project:${PROJECT_A}/acme.dashboard/overview`;

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  it("refuses to activate another project's panel kind", async () => {
    // activatePluginForView searches every loaded instance for the kind, so
    // without the guard this would start project A's worker on B's say-so.
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, KIND_A)
    ).rejects.toThrow(/different project/);
    expect(mockActivatePluginForView).not.toHaveBeenCalled();
  });

  it("activates its own project's panel kind", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, KIND_A);
    expect(mockActivatePluginForView).toHaveBeenCalledWith(KIND_A, false);
  });

  it("leaves a global panel kind unconstrained by the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, "acme.dashboard.overview");
    expect(mockActivatePluginForView).toHaveBeenCalled();
  });

  it("refuses to unregister another project's plugin action", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:actions-unregister")({ sender: { id: 1 } }, INSTANCE_A, "refresh")
    ).rejects.toThrow(/different project/);
    expect(mockUnregisterPluginAction).not.toHaveBeenCalled();
  });

  it("refuses to register an action onto another project's plugin", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:actions-register")({ sender: { id: 1 } }, INSTANCE_A, { id: "x" })
    ).rejects.toThrow(/different project/);
    expect(mockRegisterPluginAction).not.toHaveBeenCalled();
  });

  it.each([
    // The separator sits at offset zero, so the key parses to null — "not a
    // project instance key" — which without the malformed check would read as
    // "app-global" and skip the guard entirely.
    "project____acme.dashboard",
    "project__",
  ])("rejects the malformed project plugin id %j rather than skipping the check", async (bad) => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:actions-unregister")({ sender: { id: 1 } }, bad, "refresh")
    ).rejects.toThrow(/malformed project plugin id/);
    expect(mockUnregisterPluginAction).not.toHaveBeenCalled();
  });

  it("applies the same ownership rule to a project plugin's view hosted outside the grid", async () => {
    const settingsKind = `plugin-view:${INSTANCE_A}/prefs`;
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, settingsKind)
    ).rejects.toThrow(/different project/);
    await expect(
      getHandler("plugin:activate-for-view")(
        { sender: { id: 1 } },
        "plugin-view:project____acme.dashboard/prefs"
      )
    ).rejects.toThrow(/different project/);
    expect(mockActivatePluginForView).not.toHaveBeenCalled();

    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    mockActivatePluginForView.mockResolvedValueOnce({ ok: true });
    await getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, settingsKind);
    expect(mockActivatePluginForView).toHaveBeenCalledWith(settingsKind, false);
  });

  it("reads missing required settings only for the sender's own project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:settings-required-status")({ sender: { id: 1 } }, INSTANCE_A, PROJECT_A)
    ).rejects.toThrow(/different project/);
    await expect(
      getHandler("plugin:settings-required-status")({ sender: { id: 1 } }, "../evil", null)
    ).rejects.toThrow(/invalid plugin id/);
  });

  it("reads and skips setup steps only for the sender's own project (#13824)", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:setup-status")({ sender: { id: 1 } }, INSTANCE_A, PROJECT_A)
    ).rejects.toThrow(/different project/);
    await expect(
      getHandler("plugin:setup-status")({ sender: { id: 1 } }, "../evil", null)
    ).rejects.toThrow(/invalid plugin id/);
    await expect(
      getHandler("plugin:setup-step-skipped-set")({ sender: { id: 1 } }, INSTANCE_A, "sync", true)
    ).rejects.toThrow(/different project/);
    await expect(
      getHandler("plugin:setup-step-skipped-set")({ sender: { id: 1 } }, "acme.t", "sync", "yes")
    ).rejects.toThrow(/malformed skipped flag/);

    // A skip is remembered per project, so a window with none can't make one.
    mockGetProjectForWebContents.mockReturnValue(null);
    await expect(
      getHandler("plugin:setup-step-skipped-set")({ sender: { id: 1 } }, "acme.t", "sync", true)
    ).rejects.toThrow(/no project/);
  });

  it("rejects a malformed project panel kind id rather than skipping the check", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:activate-for-view")({ sender: { id: 1 } }, "project:only-one-slash")
    ).rejects.toThrow(/malformed project panel kind id/);
    expect(mockActivatePluginForView).not.toHaveBeenCalled();
  });

  it("allows a plugin's own project to register and unregister", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    await getHandler("plugin:actions-unregister")({ sender: { id: 1 } }, INSTANCE_A, "refresh");
    expect(mockUnregisterPluginAction).toHaveBeenCalledWith(INSTANCE_A, "refresh");
  });

  it("refuses to restart another project's plugin backend", async () => {
    // A restart STARTS the worker for an instance that may not be running at
    // all, so an unguarded call is a way to run another project's plugin code
    // on this project's say-so — the same reach `activate-for-view` closes.
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(
      getHandler("plugin:restart-worker")({ sender: { id: 1 } }, INSTANCE_A)
    ).rejects.toThrow(/different project/);
    expect(mockRestartPluginWorker).not.toHaveBeenCalled();
  });

  it("restarts the sender's own project instance", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    await getHandler("plugin:restart-worker")({ sender: { id: 1 } }, INSTANCE_A);
    expect(mockRestartPluginWorker).toHaveBeenCalledWith(INSTANCE_A);
  });

  it("leaves an app-global plugin id unconstrained by the sender's project", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await getHandler("plugin:restart-worker")({ sender: { id: 1 } }, "acme.dashboard");
    expect(mockRestartPluginWorker).toHaveBeenCalledWith("acme.dashboard");
  });

  it.each([
    // Same shapes the action guards cover: the separator at offset zero parses
    // to null, which without a check would read as "app-global" and skip the
    // ownership test. Rejected one layer earlier here — `isSafePluginInstanceId`
    // runs first and neither shape is a legal instance id — so the handler's own
    // malformed branch is belt-and-braces behind it. Either way nothing reaches
    // the service.
    "project____acme.dashboard",
    "project__",
  ])("rejects the malformed project plugin id %j on restart", async (bad) => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(getHandler("plugin:restart-worker")({ sender: { id: 1 } }, bad)).rejects.toThrow(
      /invalid instance id|malformed project instance key/
    );
    expect(mockRestartPluginWorker).not.toHaveBeenCalled();
  });

  it("withholds another project's instance from the runtime-status pull", async () => {
    // The push path is scoped the same way, so a renderer never learns about an
    // instance it has no panel on — and never receives that instance's
    // plugin-authored `detail` text.
    mockListPluginRuntimeStatuses.mockReturnValue([
      { pluginId: INSTANCE_A, viewGeneration: 1, worker: null, dev: null },
      {
        pluginId: `project__${PROJECT_B}__acme.dashboard`,
        viewGeneration: 1,
        worker: null,
        dev: null,
      },
      { pluginId: "acme.dashboard", viewGeneration: 1, worker: null, dev: null },
    ]);
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);

    const statuses = (await getHandler("plugin:runtime-statuses-get")({
      sender: { id: 1 },
    })) as Array<{ pluginId: string }>;

    expect(statuses.map((s) => s.pluginId)).toEqual([
      `project__${PROJECT_B}__acme.dashboard`,
      "acme.dashboard",
    ]);
  });
});

describe("plugin tasks (#13819)", () => {
  const PROJECT_A = "a".repeat(64);
  const PROJECT_B = "b".repeat(64);
  const INSTANCE_A = `project__${PROJECT_A}__acme.importer`;

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  beforeEach(() => {
    mockCancelPluginTask.mockClear();
    mockDismissPluginTask.mockClear();
  });

  it.each(["plugin:task-cancel", "plugin:task-dismiss"])(
    "%s reaches the sender's own project plugin and an app-wide one",
    async (channel) => {
      mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
      expect(await getHandler(channel)(senderEvent, INSTANCE_A, "t-1")).toBe(true);
      expect(await getHandler(channel)(senderEvent, "acme.importer", "t-2")).toBe(true);
      const service =
        channel === "plugin:task-cancel" ? mockCancelPluginTask : mockDismissPluginTask;
      expect(service.mock.calls).toEqual([
        [INSTANCE_A, "t-1"],
        ["acme.importer", "t-2"],
      ]);
    }
  );

  it.each(["plugin:task-cancel", "plugin:task-dismiss"])(
    "%s refuses another project's plugin",
    async (channel) => {
      mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
      await expect(getHandler(channel)(senderEvent, INSTANCE_A, "t-1")).rejects.toThrow(
        /different project/
      );
      expect(mockCancelPluginTask).not.toHaveBeenCalled();
      expect(mockDismissPluginTask).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["../../etc/passwd", "t-1", /malformed plugin id/],
    ["acme.importer", "", /malformed task id/],
    ["acme.importer", 7, /malformed task id/],
    ["acme.importer", "x".repeat(65), /malformed task id/],
  ])("refuses plugin id %j with task id %j", async (pluginId, taskId, error) => {
    await expect(getHandler("plugin:task-cancel")(senderEvent, pluginId, taskId)).rejects.toThrow(
      error
    );
    expect(mockCancelPluginTask).not.toHaveBeenCalled();
  });

  it("passes the service's refusal back as false", async () => {
    mockCancelPluginTask.mockReturnValueOnce(false);
    expect(await getHandler("plugin:task-cancel")(senderEvent, "acme.importer", "t-1")).toBe(false);
  });
});

describe("plugin:backup-databases", () => {
  const PROJECT_A = "a".repeat(64);
  const PROJECT_B = "b".repeat(64);
  const INSTANCE_A = `project__${PROJECT_A}__acme.ledger`;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  let root: string;

  function getHandler() {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:backup-databases"
    )![1] as (...args: unknown[]) => Promise<unknown>;
  }

  beforeEach(async () => {
    const { mkdtemp, realpath } = await import("node:fs/promises");
    root = await realpath(await mkdtemp(join(tmpdir(), "plugin-backup-ipc-")));
    mockGetPath.mockReturnValue(root);
    mockGetDataBackupSource.mockReset().mockReturnValue(null);
    mockShowSaveDialog.mockReset().mockResolvedValue({ canceled: true, filePath: "" });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("refuses a malformed plugin id before looking anything up", async () => {
    await expect(getHandler()(senderEvent, "../../etc")).rejects.toThrow(/plugin instance id/);
    expect(mockGetDataBackupSource).not.toHaveBeenCalled();
    expect(mockShowSaveDialog).not.toHaveBeenCalled();
  });

  it("refuses another project's plugin", async () => {
    mockGetProjectForWebContents.mockReturnValue(PROJECT_B);
    await expect(getHandler()(senderEvent, INSTANCE_A)).rejects.toThrow(/different project/);
    expect(mockGetDataBackupSource).not.toHaveBeenCalled();
  });

  it("says a plugin that isn't loaded isn't running", async () => {
    await expect(getHandler()(senderEvent, "acme.ledger")).rejects.toThrow(/isn't running/);
  });

  it("snapshots the plugin's one database through a save dialog parented to the caller", async () => {
    const window = { id: 7 };
    mockGetWindowForWebContents.mockReturnValue(window);
    mockGetProjectForWebContents.mockReturnValue(PROJECT_A);
    const dataDir = join(root, "data");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(dataDir, "databases"), { recursive: true });
    const live = new DatabaseSync(join(dataDir, "databases", "ledger.db"));
    live.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('rent');");
    live.close();
    mockGetDataBackupSource.mockReturnValue({
      manifestId: "acme.ledger",
      displayName: "Ledger",
      declarations: [{ id: "ledger", location: "local", journalMode: "delete" }],
      projectRoot: null,
      dataDir,
    });
    const target = join(root, "copy.db");
    mockShowSaveDialog.mockResolvedValue({ canceled: false, filePath: target });

    const outcome = await getHandler()(senderEvent, INSTANCE_A);

    expect(mockGetDataBackupSource).toHaveBeenCalledWith(INSTANCE_A);
    expect(mockShowSaveDialog).toHaveBeenCalledTimes(1);
    const [parent, options] = mockShowSaveDialog.mock.calls[0]! as [
      unknown,
      { title: string; defaultPath: string },
    ];
    expect(parent).toBe(window);
    expect(options.title).toBe("Back up Ledger data");
    expect(options.defaultPath.startsWith(join(root, "acme.ledger-ledger-"))).toBe(true);
    expect(outcome).toEqual({ status: "saved", pluginName: "Ledger", paths: [target] });
    const copy = new DatabaseSync(target, { readOnly: true });
    expect(copy.prepare("SELECT v FROM t").all()).toEqual([{ v: "rent" }]);
    copy.close();
  });
});

// ── plugin:invoke from a window on another machine (over the link) ──

import { _resetIpcDispatcherForTesting, getIpcDispatcher } from "../../dispatcher.js";
import { wrapError, wrapSuccess } from "../../../../shared/utils/ipcErrorSerialization.js";
import type { ClientEndpoint } from "../../endpoint.js";
import {
  _resetPluginFrontendRoutingForTesting,
  getPluginInvokeOrigin,
  setPluginFrontendRouter,
} from "../../../services/plugin/pluginFrontendRouting.js";

describe("plugin:invoke over the link", () => {
  const PROJECT = "c".repeat(64);

  function remoteEndpoint(projectId: string | null = PROJECT): ClientEndpoint & {
    projectId: string | null;
  } {
    return {
      endpointId: "s1:ep-1",
      clientId: "client-greg-mbp",
      projectId,
      kind: "remote-view",
      handle: -7,
      send: vi.fn(),
      request: vi.fn(),
      onClose: () => ({ dispose: () => {} }),
      isClosed: () => false,
    };
  }

  const client = {
    clientId: "client-greg-mbp",
    clientName: "greg-mbp",
    platform: "darwin" as const,
    kind: "remote" as const,
  };

  beforeEach(() => {
    _resetIpcDispatcherForTesting();
    _resetPluginFrontendRoutingForTesting();
    // plugin:invoke is hybrid (#18513); a host admits its host leg at startup.
    getIpcDispatcher().allowHybridOverLink("plugin:invoke");
    getIpcDispatcher().setInvokeEnveloper(async (_channel, _args, call) => {
      try {
        return wrapSuccess(await call());
      } catch (error) {
        return wrapError(error);
      }
    });
    mockIsRemoteUnsupported.mockReturnValue(false);
    mockResolveActiveWorktreeIdForProject.mockResolvedValue("wt-host");
  });

  afterEach(() => {
    _resetIpcDispatcherForTesting();
    _resetPluginFrontendRoutingForTesting();
  });

  it("carries the endpoint's project, the project's worktree and the calling frontend", async () => {
    mockDispatchHandler.mockResolvedValue({ ok: 1 });
    registerPluginHandlers();
    const endpoint = remoteEndpoint();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint, client },
      "plugin:invoke",
      ["acme.graph", "selection", { id: "n1" }]
    );
    expect(envelope).toMatchObject({ ok: true, data: { ok: 1 } });
    expect(mockResolveActiveWorktreeIdForProject).toHaveBeenCalledWith(PROJECT);
    expect(mockGetActiveWorktreeIdForWindow).not.toHaveBeenCalled();
    expect(mockDispatchHandler).toHaveBeenCalledWith(
      "acme.graph",
      "selection",
      {
        projectId: PROJECT,
        worktreeId: "wt-host",
        webContentsId: -7,
        pluginId: "acme.graph",
        origin: { kind: "remote", clientId: "client-greg-mbp", endpointId: "s1:ep-1" },
      },
      [{ id: "n1" }],
      undefined
    );
  });

  it("carries an action's dispatch context from a window on another machine (#16751)", async () => {
    mockDispatchHandler.mockResolvedValue({ ok: 1 });
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:actions-invoke",
      [
        "acme.graph",
        "acme.graph.resume",
        { id: "n1" },
        { dispatchSource: "user", approval: "person" },
      ]
    );
    expect(envelope).toMatchObject({ ok: true, data: { ok: 1 } });
    const call = mockDispatchHandler.mock.calls[0]!;
    expect(call[2]).toMatchObject({ projectId: PROJECT, origin: { kind: "remote" } });
    expect(call[3]).toEqual([{ id: "n1" }]);
    expect(call[4]).toEqual({ dispatchSource: "user", approval: "person" });
    expect(Object.isFrozen(call[4])).toBe(true);
  });

  // #18153: main marks the global Assistant only on a send to this machine's own view.
  it("refuses a window on another machine claiming this machine's global Assistant", async () => {
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:actions-invoke",
      [
        "acme.graph",
        "acme.graph.resume",
        { id: "n1" },
        { dispatchSource: "agent", origin: "global-assistant", approval: "person" },
      ]
    );
    expect(envelope.ok).toBe(false);
    expect(mockDispatchHandler).not.toHaveBeenCalled();
  });

  it("refuses another project's plugin by the endpoint's own binding", async () => {
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:invoke",
      [`project__${"d".repeat(64)}__acme.graph`, "selection"]
    );
    expect(envelope.ok).toBe(false);
    expect(mockDispatchHandler).not.toHaveBeenCalled();
  });

  it("drops the worktree when the endpoint is rebound mid-lookup", async () => {
    mockDispatchHandler.mockResolvedValue(undefined);
    registerPluginHandlers();
    const endpoint = remoteEndpoint();
    mockResolveActiveWorktreeIdForProject.mockImplementation(async () => {
      endpoint.projectId = "e".repeat(64);
      return "wt-old";
    });
    await getIpcDispatcher().invokeForEndpoint({ endpoint, client }, "plugin:invoke", [
      "acme.graph",
      "selection",
    ]);
    expect(mockDispatchHandler.mock.calls[0]![2]).toMatchObject({ worktreeId: null });
  });

  it("refuses a remote-unsupported plugin for a window on another machine and logs it", async () => {
    mockIsRemoteUnsupported.mockReturnValue(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:invoke",
      ["acme.local-only", "go"]
    );
    expect(envelope.ok).toBe(false);
    expect(mockDispatchHandler).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("acme.local-only"));
    expect(mockAuditAppend).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "acme.local-only", result: "restricted" })
    );
    warn.mockRestore();
  });

  it("carries the calling frontend with the call only while routing is on", async () => {
    const seen: unknown[] = [];
    mockDispatchHandler.mockImplementation(async () => {
      await Promise.resolve();
      seen.push(getPluginInvokeOrigin("acme.graph")?.endpoint ?? null);
    });
    registerPluginHandlers();
    const endpoint = remoteEndpoint();
    await getIpcDispatcher().invokeForEndpoint({ endpoint, client }, "plugin:invoke", [
      "acme.graph",
      "x",
    ]);
    expect(seen).toEqual([null]);

    setPluginFrontendRouter({ resolve: () => ({ kind: "local" }), onChange: () => () => {} });
    await getIpcDispatcher().invokeForEndpoint({ endpoint, client }, "plugin:invoke", [
      "acme.graph",
      "x",
    ]);
    expect(seen).toEqual([null, endpoint]);
    // Nothing outlives the call for a later one to inherit.
    expect(getPluginInvokeOrigin("acme.graph")).toBeNull();
  });

  it("activate-for-view refuses a remote-unsupported plugin with a typed error", async () => {
    mockActivatePluginForView.mockResolvedValue({
      ok: false,
      error: "only works on the machine it runs on",
      remoteUnsupported: { pluginId: "acme.local-only" },
    });
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:activate-for-view",
      ["acme.local-only.view"]
    );
    expect(mockActivatePluginForView).toHaveBeenCalledWith("acme.local-only.view", false, {
      remoteFrontend: true,
    });
    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.error.code).toBe("PLUGIN_INCOMPATIBLE");
    expect((envelope.error as { details?: unknown }).details).toMatchObject({
      pluginId: "acme.local-only",
      reason: { kind: "remote-unsupported" },
    });
  });
});

describe("plugin account sign-in from a window on another machine (#14111)", () => {
  const PROJECT = "c".repeat(64);
  const SHELL_REDIRECT = "http://127.0.0.1:50001/oauth/callback";
  const client = {
    clientId: "client-greg-mbp",
    clientName: "greg-mbp",
    platform: "darwin" as const,
    kind: "remote" as const,
  };

  function remoteEndpoint() {
    return {
      endpointId: "s1:ep-1",
      clientId: client.clientId,
      projectId: PROJECT,
      kind: "remote-view" as const,
      handle: -7,
      send: vi.fn(),
      request: vi.fn(),
      onClose: () => ({ dispose: () => {} }),
      isClosed: () => false,
    };
  }

  type Broker = {
    start: (
      key: string,
      state: string,
      build: (redirectUri: string | null) => string
    ) => Promise<unknown>;
  };

  beforeEach(() => {
    _resetIpcDispatcherForTesting();
    getIpcDispatcher().setInvokeEnveloper(async (_channel, _args, call) => {
      try {
        return wrapSuccess(await call());
      } catch (error) {
        return wrapError(error);
      }
    });
    mockConnectAccountFromUi.mockReset();
    mockSetAccountTokenFromUi.mockReset();
  });

  afterEach(() => {
    _resetIpcDispatcherForTesting();
  });

  it("asks the calling window's own Shell to run the browser, and signs in here", async () => {
    registerPluginHandlers();
    getIpcDispatcher().allowHybridOverLink("plugin:account-connect");
    const endpoint = remoteEndpoint();
    endpoint.request.mockResolvedValue({
      success: true,
      code: "synthetic-code",
      redirectUri: SHELL_REDIRECT,
    });
    let caught: unknown;
    mockConnectAccountFromUi.mockImplementation(
      async (_pluginId: string, _connectionId: string, broker: Broker) => {
        caught = await broker.start("session", "synthetic-state", (redirectUri) =>
          redirectUri === null
            ? "https://auth.example.com/authorize?state=synthetic-state"
            : "unexpected"
        );
        return { status: "cancelled" };
      }
    );

    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint, client },
      "plugin:account-connect",
      ["acme.tracker", "work", "click-1"]
    );

    expect(envelope).toMatchObject({ ok: true, data: { status: "cancelled" } });
    expect(mockConnectAccountFromUi).toHaveBeenCalledWith(
      "acme.tracker",
      "work",
      expect.objectContaining({ start: expect.any(Function), cancel: expect.any(Function) })
    );
    expect(endpoint.request).toHaveBeenCalledWith(
      "plugin.account-sign-in",
      {
        signInId: "click-1",
        pluginId: "acme.tracker",
        connectionId: "work",
        authUrl: "https://auth.example.com/authorize?state=synthetic-state",
      },
      expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.anything() })
    );
    expect(caught).toEqual({ success: true, code: "synthetic-code", redirectUri: SHELL_REDIRECT });
  });

  it("refuses a sign-in from another machine that names no click", async () => {
    registerPluginHandlers();
    getIpcDispatcher().allowHybridOverLink("plugin:account-connect");
    const endpoint = remoteEndpoint();
    for (const args of [
      ["acme.tracker", "work"],
      ["acme.tracker", "work", ""],
      ["acme.tracker", "work", 7],
    ]) {
      const envelope = await getIpcDispatcher().invokeForEndpoint(
        { endpoint, client },
        "plugin:account-connect",
        args
      );
      expect(envelope.ok).toBe(false);
    }
    expect(mockConnectAccountFromUi).not.toHaveBeenCalled();
    expect(endpoint.request).not.toHaveBeenCalled();
  });

  it("refuses another project's plugin by the window's own binding", async () => {
    registerPluginHandlers();
    getIpcDispatcher().allowHybridOverLink("plugin:account-connect");
    const endpoint = remoteEndpoint();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint, client },
      "plugin:account-connect",
      [`project__${"d".repeat(64)}__acme.tracker`, undefined, "click-1"]
    );
    expect(envelope.ok).toBe(false);
    expect(mockConnectAccountFromUi).not.toHaveBeenCalled();
    expect(endpoint.request).not.toHaveBeenCalled();
  });

  it("keeps a token pasted on another machine in this host's keychain", async () => {
    registerPluginHandlers();
    mockSetAccountTokenFromUi.mockResolvedValue({ connected: true });
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:account-set-token",
      ["acme.tracker", "synthetic-token", "work"]
    );
    expect(envelope).toMatchObject({ ok: true, data: { connected: true } });
    expect(mockSetAccountTokenFromUi).toHaveBeenCalledWith(
      "acme.tracker",
      "synthetic-token",
      "work"
    );
  });

  it("lets a window on another machine cancel its sign-in on the host", async () => {
    registerPluginHandlers();
    const envelope = await getIpcDispatcher().invokeForEndpoint(
      { endpoint: remoteEndpoint(), client },
      "plugin:account-cancel-connect",
      ["acme.tracker", "work"]
    );
    expect(envelope.ok).toBe(true);
    expect(mockCancelAccountConnectFromUi).toHaveBeenCalledWith("acme.tracker", "work");
  });

  it("signs a window on this machine in with this machine's own loopback", async () => {
    registerPluginHandlers();
    mockConnectAccountFromUi.mockResolvedValue({ status: "cancelled" });
    const connect = mockIpcMainHandle.mock.calls.find(
      (c: unknown[]) => c[0] === "plugin:account-connect"
    )![1] as (...args: unknown[]) => Promise<unknown>;
    await connect({ sender: { id: 1 } }, "acme.tracker");
    expect(mockConnectAccountFromUi).toHaveBeenCalledWith("acme.tracker", undefined, undefined);
  });
});

describe("plugin notification silences (#13818)", () => {
  const PROJECT = "c".repeat(64);
  const PROJECT_INSTANCE = `project__${PROJECT}__acme.records`;

  function getHandler(channel: string) {
    registerPluginHandlers();
    return mockIpcMainHandle.mock.calls.find((c: unknown[]) => c[0] === channel)![1] as (
      ...args: unknown[]
    ) => unknown;
  }

  beforeEach(() => silencedPlugins.clear());

  it("silences and lists plugins by name, with a project plugin's project", async () => {
    const set = getHandler("plugin:notification-silence-set");
    await set({ sender: { id: 1 } }, "acme.tools", true);
    const listed = await set({ sender: { id: 1 } }, PROJECT_INSTANCE, true);

    expect(listed).toEqual([
      { pluginId: "acme.tools", name: "Acme Tools", projectId: null },
      { pluginId: PROJECT_INSTANCE, name: "acme.records", projectId: PROJECT },
    ]);
    expect(await getHandler("plugin:notification-silences-get")({ sender: { id: 1 } })).toEqual(
      listed
    );

    expect(await set({ sender: { id: 1 } }, "acme.tools", false)).toEqual([
      { pluginId: PROJECT_INSTANCE, name: "acme.records", projectId: PROJECT },
    ]);
  });

  it("rejects a malformed plugin id and a non-boolean flag", async () => {
    const set = getHandler("plugin:notification-silence-set");
    await expect(set({ sender: { id: 1 } }, "../../etc/passwd", true)).rejects.toThrow(
      /malformed plugin id/
    );
    await expect(set({ sender: { id: 1 } }, "acme.tools", "yes")).rejects.toThrow(
      /malformed silenced flag/
    );
    expect(silencedPlugins.size).toBe(0);
  });
});
