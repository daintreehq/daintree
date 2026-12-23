import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Spy on registerDeferredTask before importing globalServicesInit so that the
// imported module captures our mock. Names recorded here drive the
// task-ordering assertions below.
const registeredTaskNames: string[] = [];
const registeredTaskRuns = new Map<string, () => unknown>();
// Hoisted: referenced from the HelpSessionService mock factory.
const setMcpRegistry = vi.hoisted(() => vi.fn());
const dbMaintenanceCalls = vi.hoisted(() => [] as string[]);
const setProjectMetadataReader = vi.hoisted(() => vi.fn());
const updateRestartResume = vi.hoisted(() => ({
  record: null as { recordedAt: number; lanes: Record<string, string> } | null,
  resume: vi.fn(async (_record: unknown) => {}),
}));
let migrationCurrentVersion = 1;
let migrationShouldThrow = false;
let storeFreshAtBoot = false;
const migrationRunCalls = vi.hoisted(() => ({ count: 0 }));
const legacyAuditImport = vi.hoisted(() => ({
  hasSources: false,
  shouldThrow: false,
  calls: [] as { migrationRuns: number; tasksRegistered: number }[],
}));
const claudeUsageRestore = vi.hoisted(() => ({
  storage: { read: () => null, write: () => {} },
  shouldThrow: false,
  calls: [] as { storage: unknown; migrationRuns: number; tasksRegistered: number }[],
}));
let mockLogRetentionDays: number | undefined = 30;
const { pruneOldLogs, pruneOldLogsAsync, pruneHeapSnapshots, pruneHeapSnapshotsAsync } = vi.hoisted(
  () => ({
    pruneOldLogs: vi.fn(),
    pruneOldLogsAsync: vi.fn(),
    pruneHeapSnapshots: vi.fn(),
    pruneHeapSnapshotsAsync: vi.fn(),
  })
);
const {
  pluginMcpHydrate,
  getPluginMcpAuditService,
  getPluginMcpConsentService,
  getPluginMcpConsentStore,
} = vi.hoisted(() => {
  const pluginMcpHydrate = vi.fn();
  return {
    pluginMcpHydrate,
    getPluginMcpAuditService: vi.fn(() => ({ hydrate: pluginMcpHydrate })),
    getPluginMcpConsentService: vi.fn(),
    getPluginMcpConsentStore: vi.fn(),
  };
});
// Off by default: only the composed last-window-close test hands registrations
// and the close on to the real queue.
const deferredForward = vi.hoisted(() => ({
  register: null as ((task: { name: string; run: () => unknown }) => void) | null,
  resetForNextWindow: null as (() => void) | null,
}));
const {
  pluginInitialize,
  pluginGetPluginRoot,
  pluginActivateStartup,
  pluginGetProjectWork,
  setPluginDirResolver,
  activateOpenFileInstaller,
} = vi.hoisted(() => ({
  pluginInitialize: vi.fn(async () => {}),
  pluginGetPluginRoot: vi.fn((authority: string) => `/plugins/${authority}`),
  pluginActivateStartup: vi.fn(),
  pluginGetProjectWork: vi.fn<(projectId: string) => unknown[]>(() => []),
  setPluginDirResolver: vi.fn(),
  activateOpenFileInstaller: vi.fn(async (_svc?: unknown) => {}),
}));

vi.mock("../../utils/performance.js", () => ({
  markPerformance: vi.fn(),
  startEventLoopLagMonitor: vi.fn(() => () => {}),
  startProcessMemoryMonitor: vi.fn(() => () => {}),
}));

vi.mock("../../services/StoreMigrations.js", () => ({
  LATEST_SCHEMA_VERSION: 1,
  MigrationRunner: class {
    getCurrentVersion(): number {
      return migrationCurrentVersion;
    }
    async runMigrations(): Promise<void> {
      migrationRunCalls.count += 1;
      if (migrationShouldThrow) {
        throw new Error("test-migration-failure");
      }
    }
  },
  isStoreMigrationError: () => false,
}));

vi.mock("../../store.js", () => ({
  store: {
    get: vi.fn((key: string) => {
      if (key === "privacy") {
        return mockLogRetentionDays === undefined ? {} : { logRetentionDays: mockLogRetentionDays };
      }
      return {};
    }),
    set: vi.fn(),
  },
  wasStoreFreshAtBoot: vi.fn(() => storeFreshAtBoot),
  hasLegacyAuditRingSources: vi.fn(() => legacyAuditImport.hasSources),
}));

vi.mock("../../services/persistence/legacyAuditRingImport.js", () => ({
  importLegacyAuditRings: vi.fn(() => {
    legacyAuditImport.calls.push({
      migrationRuns: migrationRunCalls.count,
      tasksRegistered: registeredTaskNames.length,
    });
    if (legacyAuditImport.shouldThrow) throw new Error("test-import-failure");
  }),
}));

vi.mock("../../services/claude/ClaudeUsageObservations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/claude/ClaudeUsageObservations.js")>()),
  restoreClaudeUsageObservations: vi.fn((storage: unknown) => {
    claudeUsageRestore.calls.push({
      storage,
      migrationRuns: migrationRunCalls.count,
      tasksRegistered: registeredTaskNames.length,
    });
    if (claudeUsageRestore.shouldThrow) throw new Error("test-restore-failure");
  }),
}));

vi.mock("../../services/persistence/claudeUsageStore.js", () => ({
  appStateClaudeUsageStorage: claudeUsageRestore.storage,
}));

vi.mock("../../utils/logger.js", () => ({
  pruneOldLogs,
  pruneOldLogsAsync,
  pruneHeapSnapshots,
  pruneHeapSnapshotsAsync,
  MAX_HEAP_SNAPSHOTS: 10,
  logError: vi.fn(),
  logWarn: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
}));

vi.mock("../../services/TelemetryService.js", () => ({
  initializeTelemetry: vi.fn(),
  setOnboardingCompleteTag: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("../../services/connectivity/index.js", () => ({
  getServiceConnectivityRegistry: () => ({ start: vi.fn(), dispose: vi.fn() }),
}));

vi.mock("../../services/SecureStorage.js", () => ({
  secureStorage: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
}));

vi.mock("../../services/NotificationService.js", () => ({
  notificationService: {
    showNativeNotification: vi.fn(),
    isWindowFocused: () => false,
  },
}));

vi.mock("../../services/ActionBreadcrumbService.js", () => ({
  getActionBreadcrumbService: () => ({ initialize: vi.fn() }),
}));

vi.mock("../../services/plugin-mcp/instances.js", () => ({
  getPluginMcpAuditService,
  getPluginMcpConsentService,
  getPluginMcpConsentStore,
}));

vi.mock("../../services/PluginService.js", () => ({
  pluginService: {
    initialize: pluginInitialize,
    getPluginRootByAuthority: pluginGetPluginRoot,
    activateStartupFinishedPlugins: pluginActivateStartup,
    getProjectPluginWork: pluginGetProjectWork,
  },
}));

vi.mock("../../setup/protocols.js", () => ({
  setPluginDirResolver,
  setPluginTourAudioResolver: vi.fn(),
}));

vi.mock("../../setup/openFileInstall.js", () => ({
  activateOpenFileInstaller,
}));

const hibernationServiceMock = vi.hoisted(() => ({
  setProjectViewManagersProvider: vi.fn(),
}));

vi.mock("../../services/HibernationService.js", () => ({
  getHibernationService: () => hibernationServiceMock,
}));

const initIdleTerminalNotificationMock = vi.hoisted(() => vi.fn());

vi.mock("../../services/IdleTerminalNotificationService.js", () => ({
  initializeIdleTerminalNotificationService: initIdleTerminalNotificationMock,
  getIdleTerminalNotificationService: vi.fn(),
}));

vi.mock("../../services/SystemSleepService.js", () => ({
  initializeSystemSleepService: vi.fn(),
  getSystemSleepService: () => ({ dispose: vi.fn() }),
}));

vi.mock("../../services/DatabaseMaintenanceService.js", () => ({
  getDatabaseMaintenanceService: () => ({
    initialize: vi.fn(),
    startMaintenance: vi.fn(() => dbMaintenanceCalls.push("startMaintenance")),
    dispose: vi.fn(),
  }),
}));

vi.mock("../../services/databaseBackupNotice.js", () => ({
  installDatabaseBackupNotice: vi.fn(() => dbMaintenanceCalls.push("installNotice")),
}));

vi.mock("../../services/TrashedPidTracker.js", () => ({
  initializeTrashedPidCleanup: vi.fn(),
}));

// `runScratchCleanup`/`runAssistantScratchCleanup` are also imported by
// globalServicesInit for the disk-critical edge. A factory that omits them
// throws only when that edge is actually exercised, so they must be present
// for the onCriticalChange tests below.
const manifestWorkspaceIds = vi.hoisted(() => ({ current: [] as string[] }));
vi.mock("../../services/persistence/windowManifestStore.js", () => ({
  readManifestWorkspaceIds: () => manifestWorkspaceIds.current,
  writeOpenWindowsManifest: vi.fn(),
}));

vi.mock("../../services/ScratchCleanupService.js", () => ({
  initializeScratchCleanup: vi.fn(),
  runScratchCleanup: vi.fn(async () => {}),
  setHeldWorkspaceIdsReader: vi.fn(() => () => {}),
}));

vi.mock("../../services/AssistantScratchService.js", () => ({
  startAssistantScratchCleanup: vi.fn(async () => {}),
  runAssistantScratchCleanup: vi.fn(async () => {}),
}));

vi.mock("../../services/AssistantRunCheckpointService.js", () => ({
  requestAssistantRunCheckpointRetention: vi.fn(async () => ({})),
}));

vi.mock("../../services/AgentCompileCacheCleanupService.js", () => ({
  initializeAgentCompileCacheCleanup: vi.fn(),
  requestAgentCompileCacheCleanup: vi.fn(async () => {}),
}));

vi.mock("../../services/OwnCompileCacheCleanupService.js", () => ({
  initializeOwnCompileCacheCleanup: vi.fn(),
}));

vi.mock("../../services/CrashDumpRetentionService.js", () => ({
  requestNativeCrashDumpPrune: vi.fn(async () => null),
}));

// GpuCrashMonitorService is NOT a deferred task — it stays eager pre-window in
// main.ts so the `child-process-gone` listener installs before GPU spawn.
// Mock kept defensively to short-circuit any transitive import via mocked
// neighbors (e.g. CrashRecoveryService → GpuCrashMonitorService).
vi.mock("../../services/GpuCrashMonitorService.js", () => ({
  initializeGpuCrashMonitor: vi.fn(),
  getGpuCrashMonitorService: vi.fn(() => ({ dispose: vi.fn() })),
}));

vi.mock("../../services/CrashRecoveryService.js", () => ({
  getCrashRecoveryService: () => ({
    startBackupTimer: vi.fn(),
    stopBackupTimer: vi.fn(),
    getPendingCrash: recoveryMock.getPendingCrash,
  }),
}));

const recoveryMock = vi.hoisted(() => ({
  getPendingCrash: vi.fn<() => object | null>(() => null),
  isSafeMode: vi.fn(() => false),
}));
vi.mock("../../services/CrashLoopGuardService.js", () => ({
  getCrashLoopGuard: () => ({ isSafeMode: recoveryMock.isSafeMode }),
}));

const clearOrphanedDevPreviewPartitionsMock = vi.hoisted(() =>
  vi.fn<
    (kept: {
      panelIds: () => Iterable<string>;
      projectIds: readonly string[];
    }) => Promise<{ cleared: number; failed: number }>
  >(async () => ({ cleared: 0, failed: 0 }))
);
vi.mock("../../services/sessionCacheCleaner.js", () => ({
  clearOrphanedDevPreviewPartitions: clearOrphanedDevPreviewPartitionsMock,
}));

vi.mock("../../services/ProcessMemoryMonitor.js", () => ({
  startAppMetricsMonitor: vi.fn(() => () => {}),
}));

const idleAutoCloseServiceMock = vi.hoisted(() => ({
  setPtyClient: vi.fn(),
  setProjectViewManagersProvider: vi.fn(),
  setCoordinationHoldProvider: vi.fn(),
  setPluginWorkProvider: vi.fn(),
  start: vi.fn(),
  sleepUnderMemoryPressure: vi.fn(async () => 0),
}));

vi.mock("../../services/IdleBackgroundAutoCloseService.js", () => ({
  getIdleBackgroundAutoCloseService: () => idleAutoCloseServiceMock,
}));

vi.mock("../../services/ResourceProfileService.js", () => ({
  ResourceProfileService: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

vi.mock("../../services/DiskSpaceMonitor.js", () => ({
  startDiskSpaceMonitor: vi.fn(() => () => {}),
}));

vi.mock("../../ipc/handlers.js", () => ({
  sendToRenderer: vi.fn(),
}));

const retireIdleCanopyReaderMock = vi.hoisted(() => vi.fn(() => 0));
vi.mock("../../ipc/handlers/canopy.js", () => ({
  retireIdleCanopyReader: retireIdleCanopyReaderMock,
}));

vi.mock("../webContentsRegistry.js", () => ({
  getAppWebContents: vi.fn(),
}));

vi.mock("../windowRef.js", () => ({
  getProjectViewManager: vi.fn(),
}));

const broadcastToRendererMock = vi.hoisted(() => vi.fn());
vi.mock("../../ipc/utils.js", () => ({
  broadcastToRenderer: broadcastToRendererMock,
}));

const rendererMemorySignalsMock = vi.hoisted(() => ({
  sampleBlinkMemory: vi.fn(),
  releaseRendererMemory: vi.fn(),
}));
vi.mock("../rendererMemorySignals.js", () => rendererMemorySignalsMock);

vi.mock("../../ipc/handlers/projectCrud/index.js", () => ({
  getProjectStatsService: vi.fn(),
}));

const projectStoreMock = vi.hoisted(() => ({
  getCurrentProjectId: vi.fn<() => string | null>(() => null),
  getAllProjects: vi.fn<() => { id: string; resumableAgentCount?: number }[]>(() => []),
  getProjectState: vi.fn<(id: string) => Promise<{ terminals?: Record<string, unknown>[] } | null>>(
    async () => null
  ),
  wasStateUnreadableThisSession: vi.fn<(id: string) => boolean>(() => false),
  getSavedPanelIdsSeen: vi.fn<() => ReadonlySet<string> | null>(() => new Set()),
  releaseSavedPanelIdsSeen: vi.fn(),
  mayHaveUnlistedPanels: vi.fn<(id: string) => Promise<boolean>>(async () => false),
  listWorkspaceIdsOnDisk: vi.fn<() => Promise<string[]>>(async () => []),
  reconcileResumableAgentCount: vi.fn<
    (id: string, previous: number | null, count: number | null) => unknown
  >(() => null),
}));

vi.mock("../../services/ProjectStore.js", () => ({
  projectStore: projectStoreMock,
}));

const scratchStoreMock = vi.hoisted(() => ({
  getAllScratches: vi.fn<() => { id: string; resumableAgentCount?: number }[]>(() => []),
  reconcileResumableAgentCount: vi.fn<
    (id: string, previous: number | null, count: number | null) => unknown
  >(() => null),
}));

vi.mock("../../services/ScratchStore.js", () => ({
  scratchStore: scratchStoreMock,
}));

const environmentMock = vi.hoisted(() => ({
  exposeGc: vi.fn(),
  isSmokeTest: false,
}));
vi.mock("../../setup/environment.js", () => environmentMock);

vi.mock("../../services/HelpSessionService.js", () => ({
  helpSessionService: {
    setMcpRegistry,
    setPendingHibernationStore: vi.fn(),
    setPtyClient: vi.fn(),
    watchStandingRuns: vi.fn(),
    setProjectMetadataReader,
    startOrphanSweep: vi.fn(),
    validateToken: vi.fn(),
    gcStaleSessions: vi.fn(async () => {}),
    getAssistantBackends: vi.fn(() => []),
  },
}));

vi.mock("../../services/PendingHelpHibernationStore.js", () => ({
  getPendingHelpHibernationStore: vi.fn(() => ({
    load: vi.fn(async () => {}),
    takeResumeAtLaunch: vi.fn(() => {
      const taken = updateRestartResume.record;
      updateRestartResume.record = null;
      return taken;
    }),
  })),
}));

vi.mock("../../services/assistants/updateRestartResume.js", () => ({
  resumeLanesAfterUpdateLive: updateRestartResume.resume,
}));

// globalServicesInit statically imports menu.ts (wireUpdateMenuState), which
// pulls electron/service graphs this suite doesn't exercise — mock at the
// boundary.
vi.mock("../../menu.js", () => ({
  wireUpdateMenuState: vi.fn(),
}));

vi.mock("../deferredInitQueue.js", () => ({
  registerDeferredTask: vi.fn((task: { name: string; run: () => unknown }) => {
    registeredTaskNames.push(task.name);
    registeredTaskRuns.set(task.name, task.run);
    deferredForward.register?.(task);
  }),
  finalizeDeferredRegistration: vi.fn(),
  resetDeferredQueue: vi.fn(),
  resetDeferredQueueForNextWindow: vi.fn(() => deferredForward.resetForNextWindow?.()),
}));

// Every Decisions module counts its own evaluation, so the boot task can be
// shown to load none of them while the setting is off.
const decisionsEvaluated = vi.hoisted(() => ({
  index: 0,
  service: 0,
  settings: 0,
  libraries: 0,
  packages: 0,
  start: vi.fn(async () => {}),
}));
vi.mock("../../services/decisions/index.js", () => {
  decisionsEvaluated.index += 1;
  return { startDecisionsIfEnabled: decisionsEvaluated.start };
});
vi.mock("../../services/decisions/DecisionsService.js", () => {
  decisionsEvaluated.service += 1;
  return {};
});
vi.mock("../../services/decisions/decisionsSettings.js", () => {
  decisionsEvaluated.settings += 1;
  return {};
});
vi.mock("../../services/decisions/libraries.js", () => {
  decisionsEvaluated.libraries += 1;
  return {};
});
vi.mock("@daintreehq/decisions-protocol", () => {
  decisionsEvaluated.packages += 1;
  return {};
});
vi.mock("@daintreehq/decisions-crypto", () => {
  decisionsEvaluated.packages += 1;
  return {};
});
vi.mock("@daintreehq/decisions-client", () => {
  decisionsEvaluated.packages += 1;
  return {};
});
vi.mock("@daintreehq/decisions-model", () => {
  decisionsEvaluated.packages += 1;
  return {};
});

vi.mock("electron", () => ({
  app: { exit: vi.fn(), getPath: vi.fn((name: string) => `/tmp/${name}`) },
  dialog: { showErrorBox: vi.fn() },
  session: { defaultSession: { clearCache: vi.fn(), clearStorageData: vi.fn() } },
  // The update-state pull is registered eagerly here (not from its deferred
  // task), so init touches ipcMain directly.
  ipcMain: { handle: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));

import { logInfo, logWarn } from "../../utils/logger.js";
import {
  SESSION_EVICTION_MAX_BYTES,
  SESSION_EVICTION_TTL_MS,
} from "../../services/pty/terminalSessionPersistence.js";
import {
  initGlobalServices,
  ensureGlobalServicesInitialized,
  startPluginHostOnce,
  _resetGlobalServiceStartsForTest,
  __test__,
} from "../globalServicesInit.js";
import {
  getGlobalServicesInitialized,
  setGlobalServicesInitialized,
  getStopEventLoopLagMonitor,
  setStopEventLoopLagMonitor,
  getStopAppMetricsMonitor,
  setStopAppMetricsMonitor,
  _resetDecisionsModuleForTesting,
  loadDecisionsModule,
  peekDecisionsModule,
  sealDecisionsModule,
  setPtyClientRef,
} from "../serviceRefs.js";
import type { PtyClient } from "../../services/PtyClient.js";
import type { WindowRegistry } from "../WindowRegistry.js";
import { app, ipcMain, powerMonitor } from "electron";
import { startEventLoopLagMonitor } from "../../utils/performance.js";
import { startAppMetricsMonitor } from "../../services/ProcessMemoryMonitor.js";
import type { Mock } from "vitest";
import { CHANNELS } from "../../ipc/channels.js";
import { sendToRenderer } from "../../ipc/handlers.js";
import { store } from "../../store.js";
import { releaseDeferredQueueOnWindowClosed } from "../lastWindowClosed.js";
import { projectVisibilityClock } from "../../services/projectVisibilityClock.js";
import { notifyProjectPresenceChanged } from "../projectPresenceChanges.js";
import {
  publishHelpSessionService,
  resetHelpSessionRuntimeForTests,
} from "../../services/helpSessionRuntime.js";

// The service publishes itself as its module loads; its mock is published in
// its place, so code reading the loaded service finds the mock.
beforeEach(async () => {
  resetHelpSessionRuntimeForTests();
  const { helpSessionService } = await import("../../services/HelpSessionService.js");
  publishHelpSessionService(helpSessionService);
});

describe("evictStaleSessionFiles in main's own environment (#18555)", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let userData: string;
  let sessionDir: string;

  beforeEach(async () => {
    userData = await fsp.mkdtemp(path.join(os.tmpdir(), "daintree-eviction-"));
    sessionDir = path.join(userData, "terminal-sessions");
    await fsp.mkdir(sessionDir);
    // The test setup presets this; main never has it.
    vi.stubEnv("DAINTREE_USER_DATA", undefined);
    vi.mocked(app.getPath).mockImplementation((name) =>
      name === "userData" ? userData : `/tmp/${name}`
    );
  });

  afterEach(async () => {
    projectStoreMock.getAllProjects.mockReset().mockReturnValue([]);
    projectStoreMock.getProjectState.mockReset().mockResolvedValue(null);
    vi.mocked(logInfo).mockClear();
    vi.mocked(logWarn).mockClear();
    vi.unstubAllEnvs();
    vi.mocked(app.getPath).mockImplementation((name) => `/tmp/${name}`);
    await fsp.rm(userData, { recursive: true, force: true });
  });

  /** Sparse, so a directory over the size cap costs no disk. */
  async function seed(id: string, sizeBytes: number, ageMs: number): Promise<void> {
    const filePath = path.join(sessionDir, `${id}.restore`);
    await fsp.writeFile(filePath, "");
    await fsp.truncate(filePath, sizeBytes);
    const mtime = new Date(Date.now() - ageMs);
    await fsp.utimes(filePath, mtime, mtime);
  }

  const remaining = async () => (await fsp.readdir(sessionDir)).sort();

  it("deletes snapshots past the TTL and keeps recent ones no layout claims", async () => {
    // Trashed, unsaved and crash-backup panels are in no saved layout, and any
    // of them can still come back for its scrollback.
    projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }]);
    projectStoreMock.getProjectState.mockResolvedValue({ terminals: [{ id: "claimed" }] });
    await seed("expired", 10, SESSION_EVICTION_TTL_MS + DAY_MS);
    await seed("claimed", 10, DAY_MS);
    await seed("unclaimed", 10, DAY_MS);

    await __test__.evictStaleSessionFiles();

    expect(await remaining()).toEqual(["claimed.restore", "unclaimed.restore"]);
    expect(logInfo).toHaveBeenCalledWith("session-eviction", {
      deleted: 1,
      bytesFreed: 10,
      failed: 0,
    });
    expect(projectStoreMock.getProjectState).not.toHaveBeenCalled();
  });

  it("logs a sweep whose only result is a file it could not delete", async () => {
    // unlink refuses a directory on every platform, whoever runs the test.
    const stuck = path.join(sessionDir, "t.restore.1700000000000-abc123.tmp");
    await fsp.mkdir(stuck);
    const old = new Date(Date.now() - DAY_MS);
    await fsp.utimes(stuck, old, old);

    await __test__.evictStaleSessionFiles();

    expect(logInfo).toHaveBeenCalledWith("session-eviction", {
      deleted: 0,
      bytesFreed: 0,
      failed: 1,
    });
  });

  it("logs a sweep that could not read the directory, without failing the task", async () => {
    await fsp.rmdir(sessionDir);
    await fsp.writeFile(sessionDir, "not a directory");

    await __test__.evictStaleSessionFiles();

    expect(logWarn).toHaveBeenCalledWith("session-eviction-failed", {
      error: expect.objectContaining({ code: "ENOTDIR" }),
    });
  });

  it("runs as the registered startup task", async () => {
    registeredTaskRuns.clear();
    setGlobalServicesInitialized(false);
    await initGlobalServices({ all: () => [], size: 0 } as unknown as WindowRegistry);
    await seed("expired", 10, SESSION_EVICTION_TTL_MS + DAY_MS);

    await registeredTaskRuns.get("session-eviction")!();

    expect(await remaining()).toEqual([]);
  });

  it("brings the directory under the size cap, oldest first", async () => {
    const size = Math.floor(SESSION_EVICTION_MAX_BYTES * 0.4);
    await seed("newest", size, DAY_MS);
    await seed("oldest", size, 3 * DAY_MS);
    await seed("middle", size, 2 * DAY_MS);

    await __test__.evictStaleSessionFiles();

    expect(await remaining()).toEqual(["middle.restore", "newest.restore"]);
  });
});

describe("backfillResumableAgentCounts", () => {
  function resetBackfillMocks() {
    projectStoreMock.getAllProjects.mockReset();
    projectStoreMock.getAllProjects.mockReturnValue([]);
    projectStoreMock.getProjectState.mockReset();
    projectStoreMock.getProjectState.mockResolvedValue(null);
    projectStoreMock.wasStateUnreadableThisSession.mockReset();
    projectStoreMock.wasStateUnreadableThisSession.mockReturnValue(false);
    projectStoreMock.reconcileResumableAgentCount.mockReset();
    projectStoreMock.reconcileResumableAgentCount.mockReturnValue(null);
    scratchStoreMock.getAllScratches.mockReset();
    scratchStoreMock.getAllScratches.mockReturnValue([]);
    scratchStoreMock.reconcileResumableAgentCount.mockReset();
    scratchStoreMock.reconcileResumableAgentCount.mockReturnValue(null);
    broadcastToRendererMock.mockReset();
    projectStoreMock.getSavedPanelIdsSeen.mockReset();
    projectStoreMock.getSavedPanelIdsSeen.mockReturnValue(new Set());
    projectStoreMock.releaseSavedPanelIdsSeen.mockReset();
    projectStoreMock.mayHaveUnlistedPanels.mockReset();
    projectStoreMock.mayHaveUnlistedPanels.mockResolvedValue(false);
    projectStoreMock.listWorkspaceIdsOnDisk.mockReset();
    projectStoreMock.listWorkspaceIdsOnDisk.mockResolvedValue([]);
    clearOrphanedDevPreviewPartitionsMock.mockReset();
    clearOrphanedDevPreviewPartitionsMock.mockResolvedValue({
      cleared: 0,
      failed: 0,
    });
    recoveryMock.getPendingCrash.mockReturnValue(null);
    recoveryMock.isSafeMode.mockReturnValue(false);
    environmentMock.isSmokeTest = false;
  }

  beforeEach(resetBackfillMocks);
  // Restore defaults so a custom implementation set here can't leak into the
  // sibling "task ordering" describe — these hoisted mocks are shared.
  afterEach(resetBackfillMocks);

  /** A saved panel the resume count is allowed to count. */
  const agentPanel = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    title: "Agent",
    kind: "terminal",
    cwd: "/repo",
    location: "grid",
    launchAgentId: "claude",
    ...overrides,
  });

  describe("orphaned Dev Preview partitions (#18556)", () => {
    const savedPanel = { terminals: [{ id: "saved-panel" }] };
    const releasedRecord = () => projectStoreMock.releaseSavedPanelIdsSeen;

    beforeEach(() => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }]);
      projectStoreMock.getProjectState.mockResolvedValue(savedPanel);
    });

    it("keeps saved, legacy global and since-trashed panels", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "scratch-a" }]);
      projectStoreMock.getProjectState.mockImplementation(async (id: string) => ({
        terminals: [{ id: `${id}-panel` }],
      }));
      // Restored and then trashed before the sweep read the layout: undo still
      // brings it back.
      const seen = new Set(["trashed-panel"]);
      projectStoreMock.getSavedPanelIdsSeen.mockReturnValue(seen);
      const storeGet = vi.mocked(store.get);
      const realGet = storeGet.getMockImplementation()!;
      storeGet.mockImplementation(((key: string) =>
        key === "appState"
          ? { terminals: [{ id: "legacy-panel" }] }
          : (realGet as (k: string) => unknown)(key)) as never);
      let kept: string[] = [];
      clearOrphanedDevPreviewPartitionsMock.mockImplementation(async ({ panelIds }) => {
        expect([...panelIds()]).not.toContain("saved-meanwhile");
        seen.add("saved-meanwhile");
        kept = [...panelIds()];
        return { cleared: 0, failed: 0 };
      });

      try {
        await __test__.backfillResumableAgentCounts();
      } finally {
        storeGet.mockImplementation(realGet);
      }

      expect(kept.sort()).toEqual([
        "legacy-panel",
        "proj-a-panel",
        "saved-meanwhile",
        "scratch-a-panel",
        "trashed-panel",
      ]);
    });

    it("sweeps when no workspace has a panel left", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([]);

      await __test__.backfillResumableAgentCounts();

      expect(clearOrphanedDevPreviewPartitionsMock).toHaveBeenCalledTimes(1);
    });

    it("holds back only the workspace whose panels can't be listed", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }, { id: "proj-damaged" }]);
      // Readable now: its earlier layout was moved aside on a past launch.
      projectStoreMock.mayHaveUnlistedPanels.mockImplementation(
        async (id: string) => id === "proj-damaged"
      );

      await __test__.backfillResumableAgentCounts();

      expect(clearOrphanedDevPreviewPartitionsMock.mock.calls[0]![0].projectIds).toEqual([
        "proj-damaged",
      ]);
    });

    it("holds back a workspace that has a layout on disk but no row", async () => {
      projectStoreMock.listWorkspaceIdsOnDisk.mockResolvedValue(["proj-a", "proj-lost-row"]);

      await __test__.backfillResumableAgentCounts();

      expect(clearOrphanedDevPreviewPartitionsMock.mock.calls[0]![0].projectIds).toEqual([
        "proj-lost-row",
      ]);
    });

    it("keeps the record of seen panels until the sweep has finished", async () => {
      let finish!: () => void;
      clearOrphanedDevPreviewPartitionsMock.mockReturnValue(
        new Promise((resolve) => (finish = () => resolve({ cleared: 1, failed: 0 })))
      );

      const run = __test__.backfillResumableAgentCounts();
      await vi.waitFor(() => expect(clearOrphanedDevPreviewPartitionsMock).toHaveBeenCalled());
      expect(releasedRecord()).not.toHaveBeenCalled();
      finish();
      await run;

      expect(releasedRecord()).toHaveBeenCalledTimes(1);
    });

    it.each<[string, () => void]>([
      ["a crash awaits recovery", () => recoveryMock.getPendingCrash.mockReturnValue({})],
      ["in safe mode", () => recoveryMock.isSafeMode.mockReturnValue(true)],
      ["in a smoke run", () => void (environmentMock.isSmokeTest = true)],
      [
        "the record of seen panels is already released",
        () => projectStoreMock.getSavedPanelIdsSeen.mockReturnValue(null),
      ],
      [
        "a workspace's state can't be read at all",
        () => projectStoreMock.getProjectState.mockRejectedValue(new Error("kept changing")),
      ],
    ])("removes nothing when %s", async (_when, arrange) => {
      arrange();

      await __test__.backfillResumableAgentCounts();

      expect(clearOrphanedDevPreviewPartitionsMock).not.toHaveBeenCalled();
      expect(releasedRecord()).toHaveBeenCalledTimes(1);
    });

    it("removes nothing when a crash is recovered while the sweep runs", async () => {
      // The restored panels may be written after this sweep lists the saved ones.
      recoveryMock.getPendingCrash.mockReturnValue({});
      projectStoreMock.getProjectState.mockImplementation(async () => {
        recoveryMock.getPendingCrash.mockReturnValue(null);
        return savedPanel;
      });

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.getProjectState).toHaveBeenCalled();
      expect(clearOrphanedDevPreviewPartitionsMock).not.toHaveBeenCalled();
    });
  });

  /**
   * Backfills the switcher's resume count (#11801). These cover the half that decides what a
   * row is allowed to claim — the reconciler itself is tested against a real DB
   * in ProjectStore.resumableAgentCount.test.ts.
   */
  describe("resume-count backfill", () => {
    it("counts the agent panels a readable state would restore", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }]);
      projectStoreMock.getProjectState.mockResolvedValue({
        terminals: [
          agentPanel("t1"),
          agentPanel("t2"),
          agentPanel("t3", { launchAgentId: undefined }),
        ],
      });

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", null, 2);
    });

    it("treats a project that never persisted state as a counted zero", async () => {
      // Benign ENOENT: nothing to restore is an answer, not an unknown.
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }]);
      projectStoreMock.getProjectState.mockResolvedValue(null);

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", null, 0);
    });

    it("retracts the claim for a project whose state could not be read", async () => {
      // A corrupt or future-schema state.json enumerates nothing, so a row
      // holding an old count must go back to making no claim — not to zero,
      // which would assert something nobody established.
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a", resumableAgentCount: 2 }]);
      projectStoreMock.getProjectState.mockResolvedValue(null);
      projectStoreMock.wasStateUnreadableThisSession.mockReturnValue(true);

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", 2, null);
    });

    it("compares against the count each row already carried", async () => {
      // The previous value is what makes the reconciler's compare-and-swap
      // meaningful; passing null for a row that had a count would let a stale
      // read clobber a fresher one.
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a", resumableAgentCount: 0 }]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", 0, 1);
    });

    it("broadcasts only the rows that actually moved", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "moved" }, { id: "unchanged" }]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });
      projectStoreMock.reconcileResumableAgentCount.mockImplementation((id: string) =>
        id === "moved" ? { id: "moved", resumableAgentCount: 1 } : null
      );

      await __test__.backfillResumableAgentCounts();

      const projectUpdates = broadcastToRendererMock.mock.calls.filter(
        ([channel]) => channel === "project:updated"
      );
      expect(projectUpdates).toHaveLength(1);
      expect(projectUpdates[0][1]).toEqual({ id: "moved", resumableAgentCount: 1 });
    });

    it("still counts the other rows when one row's count cannot be written", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }, { id: "proj-b" }]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });
      projectStoreMock.reconcileResumableAgentCount.mockImplementationOnce(() => {
        throw new Error("database is locked");
      });

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenLastCalledWith(
        "proj-b",
        null,
        1
      );
    });
  });

  /**
   * The same backfill for scratches (#11821). Without it the write-path fix
   * alone leaves every scratch that existed before the field dark forever —
   * which is the bug again, one population over.
   */
  describe("scratch resume-count backfill", () => {
    it("counts a dormant scratch's saved agents and fills its row", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "scratch-a" }]);
      projectStoreMock.getProjectState.mockResolvedValue({
        terminals: [agentPanel("t1"), agentPanel("t2")],
      });

      await __test__.backfillResumableAgentCounts();

      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith(
        "scratch-a",
        null,
        2
      );
    });

    it("reads an absent scratch state as an authoritative zero", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "scratch-a" }]);
      projectStoreMock.getProjectState.mockResolvedValue(null);

      await __test__.backfillResumableAgentCounts();

      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith(
        "scratch-a",
        null,
        0
      );
    });

    it("retracts the claim when a scratch's state was unreadable", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([
        { id: "scratch-a", resumableAgentCount: 2 },
      ]);
      projectStoreMock.getProjectState.mockResolvedValue(null);
      projectStoreMock.wasStateUnreadableThisSession.mockImplementation(
        (id: string) => id === "scratch-a"
      );

      await __test__.backfillResumableAgentCounts();

      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith(
        "scratch-a",
        2,
        null
      );
    });

    it("carries the previously known count into the compare-and-swap", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([
        { id: "scratch-a", resumableAgentCount: 0 },
      ]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });

      await __test__.backfillResumableAgentCounts();

      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("scratch-a", 0, 1);
    });

    it("broadcasts moved scratches on the scratch channel, not the project one", async () => {
      // The reconciler's OWN return value is what must go out — it is the
      // freshly-read row. Broadcasting the input scratch instead would push the
      // pre-backfill count and leave the palette drawing the old dot.
      const reconciled = { id: "moved", resumableAgentCount: 1 };
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "moved" }, { id: "unchanged" }]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });
      scratchStoreMock.reconcileResumableAgentCount.mockImplementation((id: string) =>
        id === "moved" ? reconciled : null
      );

      await __test__.backfillResumableAgentCounts();

      const scratchUpdates = broadcastToRendererMock.mock.calls.filter(
        ([channel]) => channel === CHANNELS.SCRATCH_UPDATED
      );
      expect(scratchUpdates).toHaveLength(1);
      expect(scratchUpdates[0][1]).toBe(reconciled);
      expect(
        broadcastToRendererMock.mock.calls.filter(
          ([channel]) => channel === CHANNELS.PROJECT_UPDATED
        )
      ).toHaveLength(0);
    });

    it("still counts the other scratches when one scratch's count cannot be written", async () => {
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "scratch-a" }, { id: "scratch-b" }]);
      projectStoreMock.getProjectState.mockResolvedValue({ terminals: [agentPanel("t1")] });
      scratchStoreMock.reconcileResumableAgentCount.mockImplementationOnce(() => {
        throw new Error("database is locked");
      });

      await __test__.backfillResumableAgentCounts();

      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenLastCalledWith(
        "scratch-b",
        null,
        1
      );
    });
  });

  it("runs as the registered startup task", async () => {
    registeredTaskRuns.clear();
    setGlobalServicesInitialized(false);
    await initGlobalServices({ all: () => [], size: 0 } as unknown as WindowRegistry);
    projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }]);

    await registeredTaskRuns.get("resume-count-backfill")!();

    expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", null, 0);
  });

  describe("workspace state reads", () => {
    it("pairs each project and scratch with its own state", async () => {
      projectStoreMock.getAllProjects.mockReturnValue([{ id: "proj-a" }, { id: "proj-b" }]);
      scratchStoreMock.getAllScratches.mockReturnValue([{ id: "scratch-a" }]);
      const counts: Record<string, number> = { "proj-a": 1, "proj-b": 2, "scratch-a": 3 };
      projectStoreMock.getProjectState.mockImplementation(async (id: string) => {
        // The first read finishes last, so results can't be paired by completion.
        if (id === "proj-a") await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          terminals: Array.from({ length: counts[id]! }, (_, i) => agentPanel(`${id}-${i}`)),
        };
      });

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount.mock.calls).toEqual([
        ["proj-a", null, 1],
        ["proj-b", null, 2],
      ]);
      expect(scratchStoreMock.reconcileResumableAgentCount.mock.calls).toEqual([
        ["scratch-a", null, 3],
      ]);
    });

    it("sees a state found unreadable only while it was being read", async () => {
      const unreadable = new Set<string>();
      projectStoreMock.getAllProjects.mockReturnValue([
        { id: "proj-a", resumableAgentCount: 2 },
        { id: "healthy" },
      ]);
      scratchStoreMock.getAllScratches.mockReturnValue([
        { id: "scratch-a", resumableAgentCount: 3 },
      ]);
      projectStoreMock.getProjectState.mockImplementation(async (id: string) => {
        await Promise.resolve();
        if (id === "healthy") return { terminals: [agentPanel("t1")] };
        unreadable.add(id);
        return null;
      });
      projectStoreMock.wasStateUnreadableThisSession.mockImplementation((id: string) =>
        unreadable.has(id)
      );

      await __test__.backfillResumableAgentCounts();

      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith("proj-a", 2, null);
      expect(projectStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith(
        "healthy",
        null,
        1
      );
      expect(scratchStoreMock.reconcileResumableAgentCount).toHaveBeenCalledWith(
        "scratch-a",
        3,
        null
      );
    });

    it("reads workspace states with a bounded fan-out", async () => {
      // Not a style preference: a descriptor exhaustion that outlasts
      // `ProjectStateManager`'s read retry marks a workspace unreadable for the
      // session, so it hydrates empty. An unbounded read over every project and
      // scratch would make a count backfill the thing that costs those restores.
      projectStoreMock.getAllProjects.mockReturnValue(
        Array.from({ length: 40 }, (_, i) => ({ id: `proj-${i}` }))
      );
      scratchStoreMock.getAllScratches.mockReturnValue(
        Array.from({ length: 40 }, (_, i) => ({ id: `scratch-${i}` }))
      );

      let inFlight = 0;
      let peak = 0;
      const release: (() => void)[] = [];
      projectStoreMock.getProjectState.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((resolve) => release.push(resolve));
        inFlight -= 1;
        return null;
      });

      const backfill = __test__.backfillResumableAgentCounts();
      // Drain in waves: each release lets the next queued read start, so `peak`
      // records the real ceiling rather than the first batch's size.
      while (release.length > 0) {
        release.shift()!();
        await Promise.resolve();
      }
      await backfill;

      // Against the ceiling itself, not the item count. The queue above is
      // deliberately far longer than the limit, so a bounded fan-out saturates
      // and never exceeds: the observed peak IS the declared limit. Compared to
      // the constant rather than restating its value, so retuning the ceiling
      // retunes the test — and a fan-out that quietly went unbounded, or
      // collapsed to serial, fails here instead of passing a range check that
      // the item count would have satisfied at any limit.
      expect(peak).toBe(__test__.STATE_READ_CONCURRENCY);
      const read = projectStoreMock.getProjectState.mock.calls.map(([id]) => id);
      expect(read).toHaveLength(80);
      expect(new Set(read).size).toBe(80);
    });
  });
});

describe("initGlobalServices task ordering", () => {
  beforeEach(() => {
    registeredTaskNames.length = 0;
    registeredTaskRuns.clear();
    // mockReset (not mockClear) so mockImplementation set in one test doesn't
    // leak into the next — keeps tests independent as the suite grows.
    setMcpRegistry.mockReset();
    setProjectMetadataReader.mockReset();
    pruneOldLogs.mockReset();
    pruneOldLogsAsync.mockReset();
    pruneHeapSnapshots.mockReset();
    pruneHeapSnapshotsAsync.mockReset();
    pluginMcpHydrate.mockClear();
    getPluginMcpAuditService.mockClear();
    getPluginMcpConsentService.mockClear();
    getPluginMcpConsentStore.mockClear();
    pluginInitialize.mockClear();
    pluginGetPluginRoot.mockClear();
    pluginActivateStartup.mockClear();
    setPluginDirResolver.mockClear();
    activateOpenFileInstaller.mockClear();
    (app.exit as ReturnType<typeof vi.fn>).mockReset();
    migrationCurrentVersion = 1;
    migrationShouldThrow = false;
    storeFreshAtBoot = false;
    migrationRunCalls.count = 0;
    legacyAuditImport.hasSources = false;
    legacyAuditImport.shouldThrow = false;
    legacyAuditImport.calls.length = 0;
    claudeUsageRestore.calls.length = 0;
    claudeUsageRestore.shouldThrow = false;
    mockLogRetentionDays = 30;
    setGlobalServicesInitialized(false);
    _resetGlobalServiceStartsForTest();
  });

  afterEach(() => {
    setGlobalServicesInitialized(false);
    _resetGlobalServiceStartsForTest();
  });

  // The deferred queue drains on the renderer's own first-interactive signal, so
  // `useUpdateListener` mounts and pulls BEFORE the auto-updater task runs. A
  // handler registered from that task would reject the very call it exists to
  // answer (issue #11111), so this one is registered eagerly and reads the
  // service through its ref.
  it("answers the update-state pull before the auto-updater task has run", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const registration = (ipcMain.handle as unknown as Mock).mock.calls.find(
      ([channel]) => channel === CHANNELS.UPDATE_GET_LATEST
    );
    expect(registration).toBeDefined();

    // Deferred tasks are captured, not run — so the service ref is still unset,
    // which is the honest answer: no check has run, nothing is pending.
    const handler = registration![1] as () => unknown;
    expect(handler()).toBeNull();
  });

  it("registers tasks in grouped order: cheap wires, then telemetry, then heavy dynamic-import tasks", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    // Group 1 — cheap synchronous wires.
    const cheap = [
      "crash-recovery-backup-timer",
      "hibernation-service",
      "system-sleep-service",
      "os-dnd-service",
      "database-maintenance",
      "disk-space-monitor",
      "event-loop-lag-monitor",
      "app-metrics-monitor",
      "service-connectivity-registry",
      "periodic-cleanup",
    ];
    // Group 3 — heavy dynamic-import tasks. Telemetry (group 2) sits between
    // so Sentry is live before any heavy task can fail (trackEvent drops
    // events while captureEventFn is null).
    const heavy = [
      "agent-notification-service",
      "forge-matcher-relay",
      "auto-updater",
      "windows-store-notifier",
      "ccr-config",
      "idle-terminal-notification-service",
      "scheduled-run-scheduler",
      "schedule-os-job",
      "resource-profile-service",
      "plugin-service",
      "plugin-cli-server",
      "plugin-mcp-audit-warm",
      "mcp-server",
      "device-answer",
      "decisions",
      "help-session-gc",
      "help-session-pty",
      "assistant-update-resume",
      "resume-count-backfill",
      "session-eviction",
      "prune-old-logs",
      "prune-native-crash-dumps",
      "trashed-pid-cleanup",
      "scratch-cleanup",
      "assistant-scratch-cleanup",
      "assistant-run-checkpoint-retention",
    ];

    const telemetryIdx = registeredTaskNames.indexOf("telemetry");
    expect(telemetryIdx).toBeGreaterThanOrEqual(0);
    for (const name of cheap) {
      const idx = registeredTaskNames.indexOf(name);
      expect(idx, `${name} should be registered`).toBeGreaterThanOrEqual(0);
      expect(idx, `${name} should register before telemetry`).toBeLessThan(telemetryIdx);
    }
    for (const name of heavy) {
      const idx = registeredTaskNames.indexOf(name);
      expect(idx, `${name} should be registered`).toBeGreaterThanOrEqual(0);
      expect(idx, `${name} should register after telemetry`).toBeGreaterThan(telemetryIdx);
    }
    // A first sweep over a large backlog must not hold up the resume dots.
    expect(registeredTaskNames.indexOf("resume-count-backfill")).toBeLessThan(
      registeredTaskNames.indexOf("session-eviction")
    );
  });

  it("registers no built-in commands task (#15759)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    expect(registeredTaskNames).not.toContain("builtin-commands");
  });

  it("feeds raw powerMonitor suspend/resume into the event-loop lag monitor (#12887)", async () => {
    const previousStop = getStopEventLoopLagMonitor();
    setStopEventLoopLagMonitor(null);
    vi.mocked(startEventLoopLagMonitor).mockClear();

    try {
      const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
      await initGlobalServices(fakeRegistry);
      registeredTaskRuns.get("event-loop-lag-monitor")!();

      expect(startEventLoopLagMonitor).toHaveBeenCalledTimes(1);
      const powerEvents = vi.mocked(startEventLoopLagMonitor).mock.calls[0][2]!;
      const onSuspend = vi.fn();
      const onResume = vi.fn();

      const offSuspend = powerEvents.onSuspend(onSuspend);
      const offResume = powerEvents.onResume(onResume);
      expect(powerMonitor.on).toHaveBeenCalledWith("suspend", onSuspend);
      expect(powerMonitor.on).toHaveBeenCalledWith("resume", onResume);

      offSuspend();
      offResume();
      expect(powerMonitor.off).toHaveBeenCalledWith("suspend", onSuspend);
      expect(powerMonitor.off).toHaveBeenCalledWith("resume", onResume);
    } finally {
      getStopEventLoopLagMonitor()?.();
      setStopEventLoopLagMonitor(previousStop);
    }
  });

  it("hands the pressure ladder's sleep lever to idle auto-close once it is wired (#13852)", async () => {
    const previousStop = getStopAppMetricsMonitor();
    setStopAppMetricsMonitor(null);
    vi.mocked(startAppMetricsMonitor).mockClear();
    idleAutoCloseServiceMock.sleepUnderMemoryPressure.mockClear();

    try {
      const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
      await initGlobalServices(fakeRegistry);
      registeredTaskRuns.get("app-metrics-monitor")!();

      expect(startAppMetricsMonitor).toHaveBeenCalledTimes(1);
      const actions = vi.mocked(startAppMetricsMonitor).mock.calls[0]![0]!;

      // Before the scheduler is wired there is nothing to sleep, and the lever
      // says so rather than building the scheduler itself.
      await expect(actions.hibernateIdleProjects()).resolves.toBe(0);
      expect(idleAutoCloseServiceMock.sleepUnderMemoryPressure).not.toHaveBeenCalled();

      await registeredTaskRuns.get("idle-background-auto-close-service")!();
      idleAutoCloseServiceMock.sleepUnderMemoryPressure.mockResolvedValueOnce(3);
      await expect(actions.hibernateIdleProjects()).resolves.toBe(3);
      expect(idleAutoCloseServiceMock.sleepUnderMemoryPressure).toHaveBeenCalledTimes(1);
    } finally {
      getStopAppMetricsMonitor()?.();
      setStopAppMetricsMonitor(previousStop);
    }
  });

  it("asks every live window to drop its hidden webviews, and no closed one", async () => {
    const previousStop = getStopAppMetricsMonitor();
    setStopAppMetricsMonitor(null);
    vi.mocked(startAppMetricsMonitor).mockClear();

    try {
      const liveA = { browserWindow: { isDestroyed: () => false } };
      const closed = { browserWindow: { isDestroyed: () => true } };
      const liveB = { browserWindow: { isDestroyed: () => false } };
      const windows = [liveA, closed, liveB];
      const fakeRegistry = {
        all: () => windows,
        size: windows.length,
      } as unknown as WindowRegistry;
      await initGlobalServices(fakeRegistry);
      registeredTaskRuns.get("app-metrics-monitor")!();
      const actions = vi.mocked(startAppMetricsMonitor).mock.calls[0]![0]!;
      vi.mocked(sendToRenderer).mockClear();

      await actions.destroyHiddenWebviews(1);
      await actions.destroyHiddenWebviews(2);

      const push = (tier: 1 | 2) => ({ name: "window:destroy-hidden-webviews", payload: { tier } });
      expect(vi.mocked(sendToRenderer).mock.calls).toEqual([
        [liveA.browserWindow, CHANNELS.EVENTS_PUSH, push(1)],
        [liveB.browserWindow, CHANNELS.EVENTS_PUSH, push(1)],
        [liveA.browserWindow, CHANNELS.EVENTS_PUSH, push(2)],
        [liveB.browserWindow, CHANNELS.EVENTS_PUSH, push(2)],
      ]);
    } finally {
      getStopAppMetricsMonitor()?.();
      setStopAppMetricsMonitor(previousStop);
    }
  });

  it("hands the pressure ladder Canopy's idle reader to let go (#16816)", async () => {
    const previousStop = getStopAppMetricsMonitor();
    setStopAppMetricsMonitor(null);
    vi.mocked(startAppMetricsMonitor).mockClear();
    retireIdleCanopyReaderMock.mockClear().mockReturnValueOnce(1);

    try {
      const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
      await initGlobalServices(fakeRegistry);
      registeredTaskRuns.get("app-metrics-monitor")!();
      const actions = vi.mocked(startAppMetricsMonitor).mock.calls[0]![0]!;

      expect(retireIdleCanopyReaderMock).not.toHaveBeenCalled();
      expect(actions.retireIdleCanopyReader!()).toBe(1);
      expect(retireIdleCanopyReaderMock).toHaveBeenCalledTimes(1);
    } finally {
      getStopAppMetricsMonitor()?.();
      setStopAppMetricsMonitor(previousStop);
    }
  });

  it.each([
    ["a window registry", true],
    ["no window registry", false],
  ])(
    "hands the monitor's Blink sample and reclaim levers every window, with %s (#16810)",
    async (_, withRegistry) => {
      const previousStop = getStopAppMetricsMonitor();
      setStopAppMetricsMonitor(null);
      vi.mocked(startAppMetricsMonitor).mockClear();
      rendererMemorySignalsMock.sampleBlinkMemory.mockClear();
      rendererMemorySignalsMock.releaseRendererMemory.mockClear();

      try {
        const windows = [{ id: "w1" }, { id: "w2" }];
        const fakeRegistry = withRegistry
          ? ({ all: () => windows, size: windows.length } as unknown as WindowRegistry)
          : undefined;
        await initGlobalServices(fakeRegistry);
        registeredTaskRuns.get("app-metrics-monitor")!();
        const actions = vi.mocked(startAppMetricsMonitor).mock.calls[0]![0]!;

        actions.sampleBlinkMemory!();
        actions.releaseRendererMemory!();

        if (withRegistry) {
          expect(rendererMemorySignalsMock.sampleBlinkMemory).toHaveBeenCalledWith(windows);
        } else {
          expect(rendererMemorySignalsMock.sampleBlinkMemory).not.toHaveBeenCalled();
        }
        expect(rendererMemorySignalsMock.releaseRendererMemory).toHaveBeenCalledWith(
          withRegistry ? windows : []
        );
        expect(broadcastToRendererMock).not.toHaveBeenCalledWith(
          CHANNELS.EVENTS_PUSH,
          expect.objectContaining({ name: "window:reclaim-memory" })
        );
      } finally {
        getStopAppMetricsMonitor()?.();
        setStopAppMetricsMonitor(previousStop);
      }
    }
  );

  it("wires the plugin work hold into automatic sleep before it starts (#14093)", async () => {
    idleAutoCloseServiceMock.setPluginWorkProvider.mockClear();
    idleAutoCloseServiceMock.start.mockClear();
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    await registeredTaskRuns.get("idle-background-auto-close-service")!();

    expect(idleAutoCloseServiceMock.setPluginWorkProvider).toHaveBeenCalledTimes(1);
    expect(
      idleAutoCloseServiceMock.setPluginWorkProvider.mock.invocationCallOrder[0]!
    ).toBeLessThan(idleAutoCloseServiceMock.start.mock.invocationCallOrder[0]!);

    const provider = idleAutoCloseServiceMock.setPluginWorkProvider.mock.calls[0]![0] as (
      projectId: string
    ) => string | null;
    pluginGetProjectWork.mockReturnValueOnce([
      { pluginId: "project__p1__acme.sync", liveTasks: [], pendingCalls: 0, runningProcesses: 2 },
    ]);
    expect(provider("p1")).toBeNull();
    pluginGetProjectWork.mockReturnValueOnce([
      {
        pluginId: "project__p1__acme.sync",
        liveTasks: [{ id: "t1", title: "Syncing" }],
        pendingCalls: 0,
        runningProcesses: 0,
      },
    ]);
    expect(provider("p1")).toBe("plugin-task:project__p1__acme.sync");
    expect(pluginGetProjectWork).toHaveBeenLastCalledWith("p1");
  });

  it("wires a lazy ProjectViewManager provider into HibernationService (#10668)", async () => {
    hibernationServiceMock.setProjectViewManagersProvider.mockClear();
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("hibernation-service");
    expect(run).toBeDefined();
    expect(hibernationServiceMock.setProjectViewManagersProvider).not.toHaveBeenCalled();

    run!();

    expect(hibernationServiceMock.setProjectViewManagersProvider).toHaveBeenCalledTimes(1);
    const provider = hibernationServiceMock.setProjectViewManagersProvider.mock.calls[0][0];
    expect(typeof provider).toBe("function");
    // Lazy: re-reads the registry on each call rather than capturing a snapshot.
    expect(provider()).toEqual([]);
  });

  it("wires a lazy ProjectViewManager provider into IdleTerminalNotificationService (#11102)", async () => {
    initIdleTerminalNotificationMock.mockClear();

    const contexts: Array<{ services: { projectViewManager?: unknown } }> = [];
    const fakeRegistry = {
      all: () => contexts,
      get size() {
        return contexts.length;
      },
    } as unknown as WindowRegistry;

    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("idle-terminal-notification-service");
    expect(run).toBeDefined();
    await run!();

    // The provider is passed to the initializer, which wires it BEFORE start()
    // — so the first check already sees every window's foreground project.
    expect(initIdleTerminalNotificationMock).toHaveBeenCalledTimes(1);
    const provider = initIdleTerminalNotificationMock.mock.calls[0][0] as () => unknown[];
    expect(typeof provider).toBe("function");

    // Lazy: a window that opens after wiring is still seen.
    expect(provider()).toEqual([]);
    const pvm = { getActiveProjectId: () => "p1" };
    contexts.push({ services: { projectViewManager: pvm } });
    expect(provider()).toEqual([pvm]);

    // Windows without a ProjectViewManager are filtered out.
    contexts.push({ services: {} });
    expect(provider()).toEqual([pvm]);
  });

  it("stamps a project into the idle visibility clock as it leaves every window (#13844)", async () => {
    const contexts: Array<{ services: { projectViewManager?: unknown } }> = [];
    const fakeRegistry = {
      all: () => contexts,
      get size() {
        return contexts.length;
      },
    } as unknown as WindowRegistry;

    await initGlobalServices(fakeRegistry);
    const run = registeredTaskRuns.get("project-visibility-clock");
    expect(run).toBeDefined();

    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_000);
      await run!();

      // A window that opens after wiring is still seen.
      nowSpy.mockReturnValue(2_000);
      contexts.push({
        services: {
          projectViewManager: {
            getActiveProjectId: () => "p-clock",
            getOutgoingBridgeProjectId: () => null,
          },
        },
      });
      notifyProjectPresenceChanged();
      nowSpy.mockReturnValue(5_000);
      contexts.length = 0;
      notifyProjectPresenceChanged();

      nowSpy.mockReturnValue(60_000);
      expect(projectVisibilityClock.lastVisibleAt("p-clock")).toBe(5_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("calls helpSessionService.setMcpRegistry before pushing the mcp-server task", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;

    // Capture the index at which setMcpRegistry was called by recording a
    // marker into the same task-name list when the mock fires.
    setMcpRegistry.mockImplementation(() => {
      registeredTaskNames.push("__setMcpRegistry__");
    });

    await initGlobalServices(fakeRegistry);

    const setIdx = registeredTaskNames.indexOf("__setMcpRegistry__");
    const mcpIdx = registeredTaskNames.indexOf("mcp-server");

    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(mcpIdx).toBeGreaterThan(setIdx);
  });

  it("wires the help-session project metadata reader before any deferred task can provision", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    setProjectMetadataReader.mockImplementation(() => {
      registeredTaskNames.push("__setProjectMetadataReader__");
    });

    await initGlobalServices(fakeRegistry);

    expect(setProjectMetadataReader).toHaveBeenCalledWith(expect.any(Function));
    const setIdx = registeredTaskNames.indexOf("__setProjectMetadataReader__");
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(registeredTaskNames.indexOf("mcp-server")).toBeGreaterThan(setIdx);
  });

  it("wires a help-session service that loads after init the moment it loads", async () => {
    resetHelpSessionRuntimeForTests();
    const { helpSessionService } = await import("../../services/HelpSessionService.js");
    const startOrphanSweep = vi.mocked(helpSessionService.startOrphanSweep);
    const setPendingHibernationStore = vi.mocked(helpSessionService.setPendingHibernationStore);
    startOrphanSweep.mockClear();
    setPendingHibernationStore.mockClear();
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;

    await initGlobalServices(fakeRegistry);
    // This task waits on the pending-hibernation store's load, so the store
    // is ready, and still not handed over, once it returns.
    await registeredTaskRuns.get("assistant-update-resume")?.();
    expect(setMcpRegistry).not.toHaveBeenCalled();
    expect(setProjectMetadataReader).not.toHaveBeenCalled();
    expect(startOrphanSweep).not.toHaveBeenCalled();
    expect(setPendingHibernationStore).not.toHaveBeenCalled();

    publishHelpSessionService(helpSessionService);
    expect(setMcpRegistry).toHaveBeenCalledWith(fakeRegistry);
    expect(setProjectMetadataReader).toHaveBeenCalledWith(expect.any(Function));
    expect(startOrphanSweep).toHaveBeenCalledTimes(1);
    expect(setPendingHibernationStore).toHaveBeenCalledTimes(1);
    expect(setPendingHibernationStore).toHaveBeenCalledWith(
      expect.objectContaining({ takeResumeAtLaunch: expect.any(Function) })
    );
  });

  it("follows kept lanes' runs as soon as the help service loads, before any deferred task (#18177)", async () => {
    const { helpSessionService } = await import("../../services/HelpSessionService.js");
    const watchStandingRuns = vi.mocked(helpSessionService.watchStandingRuns);
    watchStandingRuns.mockClear();
    const ptyClient = { waitForReady: vi.fn(async () => {}) } as unknown as PtyClient;
    setPtyClientRef(ptyClient);
    try {
      publishHelpSessionService(helpSessionService);
      await initGlobalServices({ all: () => [], size: 0 } as unknown as WindowRegistry);

      // No deferred task has run: a view's first launch is already followed.
      expect(watchStandingRuns).toHaveBeenCalledExactlyOnceWith(ptyClient);
    } finally {
      setPtyClientRef(null);
    }
  });

  it("skips MCP-related tasks when no windowRegistry is supplied", async () => {
    await initGlobalServices(undefined);

    expect(registeredTaskNames).not.toContain("mcp-server");
    expect(registeredTaskNames).not.toContain("help-session-gc");
    expect(registeredTaskNames).not.toContain("help-session-pty");
    expect(registeredTaskNames).not.toContain("assistant-update-resume");
    expect(setMcpRegistry).not.toHaveBeenCalled();
  });

  it("resumes the lanes an update restart stopped once the PTY host is ready, after its wiring (#16753)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    const record = { recordedAt: 1_000, lanes: { "p1\u00001": "conv-1" } };
    let ready!: () => void;
    const waitForReady = vi.fn(() => new Promise<void>((resolve) => (ready = resolve)));
    setPtyClientRef({ waitForReady } as unknown as PtyClient);
    updateRestartResume.record = record;
    updateRestartResume.resume.mockClear();
    try {
      await initGlobalServices(fakeRegistry);
      expect(registeredTaskNames.indexOf("assistant-update-resume")).toBeGreaterThan(
        registeredTaskNames.indexOf("help-session-pty")
      );

      // The queue moves on while the PTY host comes up.
      await registeredTaskRuns.get("assistant-update-resume")!();
      expect(waitForReady).toHaveBeenCalledTimes(1);
      expect(updateRestartResume.resume).not.toHaveBeenCalled();

      ready();
      await vi.waitFor(() => expect(updateRestartResume.resume).toHaveBeenCalledWith(record));
    } finally {
      setPtyClientRef(null);
    }
  });

  it("loads nothing for an update resume when the last quit recorded none (#16753)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    const waitForReady = vi.fn(async () => {});
    setPtyClientRef({ waitForReady } as unknown as PtyClient);
    updateRestartResume.record = null;
    updateRestartResume.resume.mockClear();
    try {
      await initGlobalServices(fakeRegistry);
      await registeredTaskRuns.get("assistant-update-resume")!();
      await Promise.resolve();

      expect(waitForReady).not.toHaveBeenCalled();
      expect(updateRestartResume.resume).not.toHaveBeenCalled();
    } finally {
      setPtyClientRef(null);
    }
  });

  it("registers database-maintenance after system-sleep-service so onSuspend can attach to a live service", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const sleepIndex = registeredTaskNames.indexOf("system-sleep-service");
    const dbMaintIndex = registeredTaskNames.indexOf("database-maintenance");

    expect(sleepIndex).toBeGreaterThanOrEqual(0);
    expect(dbMaintIndex).toBeGreaterThanOrEqual(0);
    expect(dbMaintIndex).toBeGreaterThan(sleepIndex);
  });

  it("subscribes the backup-suspension notice before database maintenance can tick", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    dbMaintenanceCalls.length = 0;

    registeredTaskRuns.get("database-maintenance")!();

    expect(dbMaintenanceCalls).toEqual(["installNotice", "startMaintenance"]);
  });

  it("plugin-service task swaps in the live plugin:// resolver (#10322)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("plugin-service");
    expect(run).toBeDefined();
    expect(setPluginDirResolver).not.toHaveBeenCalled();

    await run!();

    expect(pluginInitialize).toHaveBeenCalled();
    expect(setPluginDirResolver).toHaveBeenCalledTimes(1);
    // The resolver handed to protocols.ts must delegate to the live singleton —
    // calling it routes through pluginService.getPluginRootByAuthority, not a
    // frozen value.
    const resolver = setPluginDirResolver.mock.calls[0]![0] as (
      authority: string
    ) => string | undefined;
    expect(resolver("pi-abc123")).toBe("/plugins/pi-abc123");
    expect(pluginGetPluginRoot).toHaveBeenCalledWith("pi-abc123");
  });

  it("plugin-service task installs the plugin:// resolver BEFORE initialize() runs (#11728)", async () => {
    // Ordering invariant, not an incidental arrangement. `initialize()` sweeps
    // temp dirs, fetches the blocklist over the network, then awaits three
    // sequential `loadFromDir` passes — while the FIRST plugin it loads already
    // broadcasts an addressable `plugin://` componentPath. Wiring the resolver
    // afterwards left the 404-everything placeholder live for that whole span,
    // and a rejected dynamic import is permanent for its specifier (the module
    // map has no eviction), so a restored plugin panel could never recover.
    // The gate is built eagerly, not inside the mock implementation, so the
    // `finally` below can always release it — an assertion that fires before
    // initialize() is even reached would otherwise leave the task parked on a
    // promise nothing can resolve, turning a clear failure into a timeout.
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    pluginInitialize.mockImplementationOnce(() => initGate);

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("plugin-service");
    expect(run).toBeDefined();

    const pending = Promise.resolve(run!());
    try {
      // Poll until the task has actually entered initialize(), rather than
      // assuming one macrotask outruns the deferred `import()` — that holds only
      // when a previous test already warmed the module, so this test would be
      // order-dependent (and pool-dependent) if run alone.
      for (let i = 0; i < 200 && pluginInitialize.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      // The scan is demonstrably still in flight...
      expect(pluginInitialize).toHaveBeenCalledTimes(1);
      // ...and the resolver is already live. Before the fix this was 0.
      expect(setPluginDirResolver).toHaveBeenCalledTimes(1);
      // Proof the task really is parked inside initialize() rather than done:
      // the post-initialize steps have not run yet.
      expect(activateOpenFileInstaller).not.toHaveBeenCalled();
    } finally {
      releaseInit();
      await pending;
    }

    expect(setPluginDirResolver.mock.invocationCallOrder[0]!).toBeLessThan(
      pluginInitialize.mock.invocationCallOrder[0]!
    );
  });

  it("plugin-service task drains queued open-file archives after initialize() (#10322)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("plugin-service");
    expect(run).toBeDefined();
    expect(activateOpenFileInstaller).not.toHaveBeenCalled();

    await run!();

    // Activation still happens after initialize(), but the activator no longer
    // takes the service: a double-clicked archive is queued for confirmation,
    // never installed here (#11280).
    expect(activateOpenFileInstaller).toHaveBeenCalledTimes(1);
    expect(activateOpenFileInstaller.mock.calls[0]).toEqual([]);
  });

  it("plugin-service task still wires resolver + installer when initialize() rejects (#10322)", async () => {
    // initialize() failure is non-fatal: the resolver must still go live so any
    // plugins that did load serve assets, and the installer must still drain
    // queued .dntr paths. This locks the intentional partial-failure posture.
    pluginInitialize.mockRejectedValueOnce(new Error("init boom"));

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("plugin-service");
    expect(run).toBeDefined();

    await run!();

    expect(setPluginDirResolver).toHaveBeenCalledTimes(1);
    expect(activateOpenFileInstaller).toHaveBeenCalledTimes(1);
    // activateStartupFinishedPlugins() must also still run: its `finally` is
    // what settles waitForInit(), the fully-started gate that plugin
    // diagnostics awaits — dropping it would hang that handler forever.
    expect(pluginActivateStartup).toHaveBeenCalledTimes(1);
  });

  it("does not touch plugin-MCP audit/consent services eagerly during initGlobalServices() (#10073)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    // The eager hydrate + consent allocation were removed from the cold-boot
    // path — neither getter may fire until the deferred queue drains.
    expect(getPluginMcpAuditService).not.toHaveBeenCalled();
    expect(getPluginMcpConsentService).not.toHaveBeenCalled();
    expect(getPluginMcpConsentStore).not.toHaveBeenCalled();
    expect(registeredTaskNames.filter((n) => n === "plugin-mcp-audit-warm")).toHaveLength(1);
  });

  it("plugin-mcp-audit-warm task hydrates the audit service when run (#10073)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("plugin-mcp-audit-warm");
    expect(run).toBeDefined();
    await run!();

    expect(pluginMcpHydrate).toHaveBeenCalledTimes(1);
    // Consent service/store stay purely on-demand — the warm task must not
    // allocate them (PluginInstaller constructs them lazily at first real use).
    expect(getPluginMcpConsentService).not.toHaveBeenCalled();
    expect(getPluginMcpConsentStore).not.toHaveBeenCalled();
  });

  it("registers cleanup services migrated out of main.ts as deferred tasks (#8817)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    expect(registeredTaskNames).toContain("trashed-pid-cleanup");
    expect(registeredTaskNames).toContain("scratch-cleanup");
    expect(registeredTaskNames).toContain("assistant-scratch-cleanup");
    expect(registeredTaskNames).toContain("assistant-run-checkpoint-retention");
    expect(registeredTaskNames).toContain("agent-compile-cache-cleanup");
    // GpuCrashMonitor is intentionally NOT a deferred task — it must stay
    // eager in main.ts so the child-process-gone listener installs before
    // GPU process spawn. Deferring it would silently drop startup-window
    // GPU crashes.
    expect(registeredTaskNames).not.toContain("gpu-crash-monitor");
  });

  it("does not invoke cleanup service initializers eagerly during initGlobalServices() (#8817)", async () => {
    const { initializeTrashedPidCleanup } = await import("../../services/TrashedPidTracker.js");
    const { initializeScratchCleanup } = await import("../../services/ScratchCleanupService.js");
    const { startAssistantScratchCleanup } =
      await import("../../services/AssistantScratchService.js");
    const trashedSpy = initializeTrashedPidCleanup as ReturnType<typeof vi.fn>;
    const scratchSpy = initializeScratchCleanup as ReturnType<typeof vi.fn>;
    const assistantSpy = startAssistantScratchCleanup as ReturnType<typeof vi.fn>;
    trashedSpy.mockClear();
    scratchSpy.mockClear();
    assistantSpy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    expect(trashedSpy).not.toHaveBeenCalled();
    expect(scratchSpy).not.toHaveBeenCalled();
    expect(assistantSpy).not.toHaveBeenCalled();
  });

  it("installs the scratch sweep's held-workspace reader before any deferred task runs (#15614)", async () => {
    const { setHeldWorkspaceIdsReader } = await import("../../services/ScratchCleanupService.js");
    const { claimProjectActivation } = await import("../projectActivationClaims.js");
    const readerSpy = setHeldWorkspaceIdsReader as ReturnType<typeof vi.fn>;
    readerSpy.mockClear();
    let shown = "shown-scratch";
    const pvm = {
      getActiveProjectId: () => shown,
      getOutgoingBridgeProjectId: () => null,
      getAllViews: () => [{ projectId: "cached-scratch" }],
    };
    const fakeRegistry = {
      all: () => [{ services: { projectViewManager: pvm } }],
      size: 1,
    } as unknown as WindowRegistry;
    manifestWorkspaceIds.current = ["restoring-scratch"];

    await initGlobalServices(fakeRegistry);

    // Deferred tasks are only queued here, so a reader installed by now is in
    // place before the boot sweep or the disk-critical edge can run.
    expect(registeredTaskNames).toContain("scratch-cleanup");
    expect(readerSpy).toHaveBeenCalledTimes(1);
    const reader = readerSpy.mock.calls[0]![0] as () => Iterable<string>;

    const release = claimProjectActivation("opening-scratch", 7);
    try {
      expect([...reader()].sort()).toEqual([
        "cached-scratch",
        "opening-scratch",
        "restoring-scratch",
        "shown-scratch",
      ]);
      // Read live on every call: windows switch and close between sweeps.
      shown = "switched-scratch";
      manifestWorkspaceIds.current = [];
      expect([...reader()].sort()).toEqual([
        "cached-scratch",
        "opening-scratch",
        "switched-scratch",
      ]);
    } finally {
      release();
      manifestWorkspaceIds.current = [];
    }
  });

  it("deferred cleanup tasks invoke their service initializers when run (#8817)", async () => {
    const { initializeTrashedPidCleanup } = await import("../../services/TrashedPidTracker.js");
    const { initializeScratchCleanup } = await import("../../services/ScratchCleanupService.js");
    const { startAssistantScratchCleanup } =
      await import("../../services/AssistantScratchService.js");
    const trashedSpy = initializeTrashedPidCleanup as ReturnType<typeof vi.fn>;
    const scratchSpy = initializeScratchCleanup as ReturnType<typeof vi.fn>;
    const assistantSpy = startAssistantScratchCleanup as ReturnType<typeof vi.fn>;
    trashedSpy.mockClear();
    scratchSpy.mockClear();
    assistantSpy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    // Resolve runs explicitly so a missing-registration regression surfaces
    // as "task not registered" instead of "initializer not called".
    const trashedRun = registeredTaskRuns.get("trashed-pid-cleanup");
    const scratchRun = registeredTaskRuns.get("scratch-cleanup");
    const assistantRun = registeredTaskRuns.get("assistant-scratch-cleanup");
    expect(trashedRun).toBeDefined();
    expect(scratchRun).toBeDefined();
    expect(assistantRun).toBeDefined();

    await trashedRun!();
    await scratchRun!();
    await assistantRun!();

    expect(trashedSpy).toHaveBeenCalled();
    expect(scratchSpy).toHaveBeenCalled();
    expect(assistantSpy).toHaveBeenCalled();
  });

  it("runs checkpoint retention when its deferred task executes", async () => {
    const { requestAssistantRunCheckpointRetention } =
      await import("../../services/AssistantRunCheckpointService.js");
    const spy = requestAssistantRunCheckpointRetention as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    expect(spy).not.toHaveBeenCalled();

    const run = registeredTaskRuns.get("assistant-run-checkpoint-retention");
    expect(run).toBeDefined();
    await run!();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("defers the agent compile cache sweep rather than running it during init (#11699)", async () => {
    const { initializeAgentCompileCacheCleanup } =
      await import("../../services/AgentCompileCacheCleanupService.js");
    const spy = initializeAgentCompileCacheCleanup as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    // The first sweep on an affected install can delete gigabytes, so it must
    // not run on the boot-critical path.
    expect(spy).not.toHaveBeenCalled();

    const run = registeredTaskRuns.get("agent-compile-cache-cleanup");
    expect(run).toBeDefined();
    await run!();

    expect(spy).toHaveBeenCalled();
  });

  it("defers the sweep of Daintree's own compile cache (#18557)", async () => {
    const { initializeOwnCompileCacheCleanup } =
      await import("../../services/OwnCompileCacheCleanupService.js");
    const spy = initializeOwnCompileCacheCleanup as ReturnType<typeof vi.fn>;
    spy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    expect(spy).not.toHaveBeenCalled();

    const run = registeredTaskRuns.get("own-compile-cache-cleanup");
    expect(run).toBeDefined();
    await run!();

    expect(spy).toHaveBeenCalledTimes(1);
  });

  /**
   * Register a fresh disk-space monitor and return the options IT was given.
   * Clearing the monitor ref first is load-bearing: the task short-circuits on
   * an already-installed monitor, so without this a later test reads an
   * earlier test's callback out of the mock instead of its own.
   */
  async function captureDiskMonitorOptions(): Promise<{
    onCriticalChange: (isCritical: boolean) => void;
  }> {
    const { setStopDiskSpaceMonitor } = await import("../serviceRefs.js");
    const { startDiskSpaceMonitor } = await import("../../services/DiskSpaceMonitor.js");
    const startSpy = startDiskSpaceMonitor as ReturnType<typeof vi.fn>;
    setStopDiskSpaceMonitor(null);
    startSpy.mockClear();

    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    const monitorRun = registeredTaskRuns.get("disk-space-monitor");
    expect(monitorRun).toBeDefined();
    await monitorRun!();

    expect(startSpy).toHaveBeenCalledTimes(1);
    return startSpy.mock.calls[0][0];
  }

  it("reclaims the agent compile cache on the disk-critical edge only (#11699)", async () => {
    const { requestAgentCompileCacheCleanup } =
      await import("../../services/AgentCompileCacheCleanupService.js");
    const requestSpy = requestAgentCompileCacheCleanup as ReturnType<typeof vi.fn>;
    requestSpy.mockClear();

    const monitorOptions = await captureDiskMonitorOptions();

    // Recovering from pressure must not start a sweep.
    monitorOptions.onCriticalChange(false);
    expect(requestSpy).not.toHaveBeenCalled();

    monitorOptions.onCriticalChange(true);
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("logs but does not reject when the disk-critical compile cache sweep fails", async () => {
    const { requestAgentCompileCacheCleanup } =
      await import("../../services/AgentCompileCacheCleanupService.js");
    const { logError } = await import("../../utils/logger.js");
    const requestSpy = requestAgentCompileCacheCleanup as ReturnType<typeof vi.fn>;
    const logErrorSpy = logError as ReturnType<typeof vi.fn>;
    requestSpy.mockClear();
    logErrorSpy.mockClear();
    const sweepError = new Error("EBUSY");
    requestSpy.mockRejectedValueOnce(sweepError);

    const monitorOptions = await captureDiskMonitorOptions();
    // The callback is synchronous fire-and-forget, so the rejection has to be
    // caught at the call site or it escapes as an unhandled rejection.
    monitorOptions.onCriticalChange(true);

    await vi.waitFor(() => {
      expect(logErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("agent compile cache cleanup threw"),
        sweepError
      );
    });
  });

  it("asks a Decisions already loaded to restart a store stopped for disk space, on the exit only (#16605)", async () => {
    _resetDecisionsModuleForTesting();
    const recovered = vi.fn(async () => {});
    const monitorOptions = await captureDiskMonitorOptions();
    try {
      // Decisions never used: the exit loads nothing to ask.
      const load = vi.fn(async () => ({ decisionsDiskSpaceRecovered: recovered }) as never);
      const evaluated = { ...decisionsEvaluated };
      monitorOptions.onCriticalChange(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(peekDecisionsModule()).toBeNull();
      expect({ ...decisionsEvaluated }).toEqual(evaluated);

      await loadDecisionsModule(load);
      monitorOptions.onCriticalChange(true);
      await Promise.resolve();
      expect(recovered).not.toHaveBeenCalled();

      monitorOptions.onCriticalChange(false);
      await vi.waitFor(() => expect(recovered).toHaveBeenCalledTimes(1));
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      _resetDecisionsModuleForTesting();
    }
  });

  it("logs but does not reject when the Decisions recovery on the exit fails", async () => {
    _resetDecisionsModuleForTesting();
    const { logError } = await import("../../utils/logger.js");
    const logErrorSpy = logError as ReturnType<typeof vi.fn>;
    logErrorSpy.mockClear();
    const failure = new Error("store busy");
    const monitorOptions = await captureDiskMonitorOptions();
    try {
      await loadDecisionsModule(
        async () =>
          ({
            decisionsDiskSpaceRecovered: async () => {
              throw failure;
            },
          }) as never
      );
      monitorOptions.onCriticalChange(false);

      await vi.waitFor(() => {
        expect(logErrorSpy).toHaveBeenCalledWith(
          expect.stringContaining("Decisions recovery threw"),
          failure
        );
      });
    } finally {
      _resetDecisionsModuleForTesting();
    }
  });

  it("prune-native-crash-dumps task starts the prune without holding the deferred queue", async () => {
    const { requestNativeCrashDumpPrune } =
      await import("../../services/CrashDumpRetentionService.js");
    const requestSpy = requestNativeCrashDumpPrune as ReturnType<typeof vi.fn>;
    requestSpy.mockClear();
    let settle: (value: null) => void = () => {};
    requestSpy.mockReturnValueOnce(
      new Promise<null>((resolve) => {
        settle = resolve;
      })
    );
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);
    expect(requestSpy).not.toHaveBeenCalled();

    const run = registeredTaskRuns.get("prune-native-crash-dumps");
    expect(run).toBeDefined();
    // The prune is still pending, but the task has already returned.
    expect(run!()).toBeUndefined();
    expect(requestSpy).toHaveBeenCalledTimes(1);
    settle(null);
  });

  it("prunes native crash dumps on the disk-critical edge only (#12563)", async () => {
    const { requestNativeCrashDumpPrune } =
      await import("../../services/CrashDumpRetentionService.js");
    const requestSpy = requestNativeCrashDumpPrune as ReturnType<typeof vi.fn>;
    requestSpy.mockClear();

    const monitorOptions = await captureDiskMonitorOptions();

    monitorOptions.onCriticalChange(false);
    expect(requestSpy).not.toHaveBeenCalled();

    monitorOptions.onCriticalChange(true);
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("logs but does not reject when the disk-critical native crash-dump prune fails", async () => {
    const { requestNativeCrashDumpPrune } =
      await import("../../services/CrashDumpRetentionService.js");
    const { logError } = await import("../../utils/logger.js");
    const requestSpy = requestNativeCrashDumpPrune as ReturnType<typeof vi.fn>;
    const logErrorSpy = logError as ReturnType<typeof vi.fn>;
    requestSpy.mockClear();
    logErrorSpy.mockClear();
    const pruneError = new Error("EACCES");
    requestSpy.mockRejectedValueOnce(pruneError);

    const monitorOptions = await captureDiskMonitorOptions();
    monitorOptions.onCriticalChange(true);

    await vi.waitFor(() => {
      expect(logErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("native crash-dump prune threw"),
        pruneError
      );
    });
  });

  it("prune-old-logs task invokes pruneOldLogsAsync with retentionDays from privacy settings", async () => {
    mockLogRetentionDays = 14;
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("prune-old-logs");
    expect(run).toBeDefined();
    await run?.();

    expect(pruneOldLogsAsync).toHaveBeenCalledWith("/tmp/userData", 14);
    // The async twin replaces the sync version in the deferred drain so the
    // fs scan no longer blocks the main-process event loop (#10325).
    expect(pruneOldLogs).not.toHaveBeenCalled();
    // Heap snapshots live in app.getPath("logs"), a different dir from
    // userData/logs, and are bounded by count (#10728).
    expect(pruneHeapSnapshotsAsync).toHaveBeenCalledWith("/tmp/logs", 10);
  });

  it("prune-old-logs task delegates retentionDays 0 to pruneOldLogsAsync (which skips internally)", async () => {
    mockLogRetentionDays = 0;
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("prune-old-logs");
    expect(run).toBeDefined();
    await run?.();

    expect(pruneOldLogsAsync).toHaveBeenCalledWith("/tmp/userData", 0);
  });

  it("prune-old-logs task defaults retentionDays to 30 when privacy setting is missing", async () => {
    mockLogRetentionDays = undefined;
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    await initGlobalServices(fakeRegistry);

    const run = registeredTaskRuns.get("prune-old-logs");
    expect(run).toBeDefined();
    await run?.();

    expect(pruneOldLogsAsync).toHaveBeenCalledWith("/tmp/userData", 30);
  });

  it("fresh install stamps the latest schema version without running the migration chain", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    migrationCurrentVersion = 0;
    storeFreshAtBoot = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(migrationRunCalls.count).toBe(0);
    expect(store.set).toHaveBeenCalledWith("_schemaVersion", 1);
  });

  it("existing profile at version 0 still runs the migration chain", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    vi.mocked(store.set).mockClear();
    migrationCurrentVersion = 0;
    storeFreshAtBoot = false;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(migrationRunCalls.count).toBe(1);
    expect(store.set).not.toHaveBeenCalledWith("_schemaVersion", 1);
  });

  it("returns 'exit-requested' and calls app.exit(1) when migrations throw", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    // Force the migration runner down the runMigrations() path AND make it throw
    // — currentVersion must differ from LATEST_SCHEMA_VERSION (mocked at 1).
    migrationCurrentVersion = 0;
    migrationShouldThrow = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("exit-requested");
    expect(app.exit).toHaveBeenCalledWith(1);
    // No deferred tasks should have been registered after the failure point —
    // the function returns before reaching the post-migration registrations.
    expect(registeredTaskNames).toEqual([]);
    // Guard is set early so a concurrent second window doesn't double-run
    // migrations; app.exit(1) terminates the process before that matters.
    expect(getGlobalServicesInitialized()).toBe(true);
  });

  it("imports legacy audit rings after the migrations and before any deferred task (#15615)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    migrationCurrentVersion = 0;
    legacyAuditImport.hasSources = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(legacyAuditImport.calls).toEqual([{ migrationRuns: 1, tasksRegistered: 0 }]);
    expect(registeredTaskNames.length).toBeGreaterThan(0);
  });

  it("skips the legacy audit import when no source remains", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;

    await initGlobalServices(fakeRegistry);

    expect(legacyAuditImport.calls).toEqual([]);
  });

  it("keeps booting when the legacy audit import throws", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    legacyAuditImport.hasSources = true;
    legacyAuditImport.shouldThrow = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(legacyAuditImport.calls).toHaveLength(1);
    expect(registeredTaskNames.length).toBeGreaterThan(0);
  });

  it("restores the saved Claude usage readings after the migrations and before any deferred task (#17610)", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    migrationCurrentVersion = 0;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(claudeUsageRestore.calls).toEqual([
      { storage: claudeUsageRestore.storage, migrationRuns: 1, tasksRegistered: 0 },
    ]);
    expect(registeredTaskNames.length).toBeGreaterThan(0);
  });

  it("restores the saved Claude usage readings when no migration is pending", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;

    await initGlobalServices(fakeRegistry);

    expect(claudeUsageRestore.calls).toEqual([
      { storage: claudeUsageRestore.storage, migrationRuns: 0, tasksRegistered: 0 },
    ]);
  });

  it("keeps booting when the Claude usage restore throws", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    claudeUsageRestore.shouldThrow = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("ok");
    expect(claudeUsageRestore.calls).toHaveLength(1);
    expect(registeredTaskNames.length).toBeGreaterThan(0);
  });

  it("restores no Claude usage readings when the migrations fail", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    migrationCurrentVersion = 0;
    migrationShouldThrow = true;

    expect(await initGlobalServices(fakeRegistry)).toBe("exit-requested");
    expect(claudeUsageRestore.calls).toEqual([]);
  });

  it("does not import legacy audit rings when the migrations fail", async () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;
    migrationCurrentVersion = 0;
    migrationShouldThrow = true;
    legacyAuditImport.hasSources = true;

    const result = await initGlobalServices(fakeRegistry);

    expect(result).toBe("exit-requested");
    expect(legacyAuditImport.calls).toEqual([]);
  });

  describe("shared between a window and the windowless Host runtime", () => {
    const fakeRegistry = { all: () => [], size: 0 } as unknown as WindowRegistry;

    it("runs migrations once when both boot paths arrive together", async () => {
      migrationCurrentVersion = 0;
      storeFreshAtBoot = false;

      const fromHost = ensureGlobalServicesInitialized(fakeRegistry);
      const fromWindow = ensureGlobalServicesInitialized(fakeRegistry);

      expect(fromWindow).toBe(fromHost);
      expect(await fromHost).toBe("ok");
      expect(await fromWindow).toBe("ok");
      expect(migrationRunCalls.count).toBe(1);
    });

    it("hands a later caller the first run's exit request", async () => {
      migrationCurrentVersion = 0;
      migrationShouldThrow = true;

      expect(await ensureGlobalServicesInitialized(fakeRegistry)).toBe("exit-requested");
      expect(await ensureGlobalServicesInitialized(fakeRegistry)).toBe("exit-requested");
      expect(app.exit).toHaveBeenCalledTimes(1);
    });

    it("does not re-run once initialisation already happened another way", async () => {
      setGlobalServicesInitialized(true);

      expect(await ensureGlobalServicesInitialized(fakeRegistry)).toBe("ok");
      expect(registeredTaskNames).toEqual([]);
    });

    it("initialises the plugin host once for the deferred task and the Host runtime", async () => {
      await initGlobalServices(fakeRegistry);
      const task = registeredTaskRuns.get("plugin-service");

      await Promise.all([startPluginHostOnce(), task!(), startPluginHostOnce()]);

      expect(pluginInitialize).toHaveBeenCalledTimes(1);
      expect(activateOpenFileInstaller).toHaveBeenCalledTimes(1);
    });
  });

  // The once-guard means a window opened after the last one closed never
  // registers the global tasks again, so the close must not drop any the drain
  // hasn't reached (#15562).
  describe("closing the only window while plugin-service holds the drain", () => {
    it("runs every global task once and the replacement window's task once", async () => {
      const queue =
        await vi.importActual<typeof import("../deferredInitQueue.js")>("../deferredInitQueue.js");
      queue.__resetDeferredQueueForTests();
      const registry = { all: () => [], size: 0 } as unknown as WindowRegistry;
      // Counted by registration slot, so a name registered twice can't hide a rerun.
      const globalStarts: number[] = [];
      // Created up front so releasing it can't miss, and a one-shot left
      // unconsumed by an early failure hands later tests a settled promise.
      let releasePluginInit: () => void = () => {};
      const pluginInitGate = new Promise<void>((resolve) => {
        releasePluginInit = resolve;
      });
      pluginInitialize.mockImplementationOnce(() => pluginInitGate);
      // Real bodies would boot services this suite doesn't mock; plugin-service
      // runs for real so its awaited init is what holds the drain open.
      deferredForward.register = (task) => {
        const slot = globalStarts.push(0) - 1;
        queue.registerDeferredTask({
          name: task.name,
          run: () => {
            globalStarts[slot]++;
            return task.name === "plugin-service" ? (task.run() as Promise<void>) : undefined;
          },
        });
      };
      deferredForward.resetForNextWindow = queue.resetDeferredQueueForNextWindow;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        const firstRun = ensureGlobalServicesInitialized(registry);
        await firstRun;
        const globalNames = [...registeredTaskNames];
        const pluginSlot = globalNames.indexOf("plugin-service");
        expect(pluginSlot).toBeGreaterThanOrEqual(0);
        expect(pluginSlot).toBeLessThan(globalNames.length - 1);

        // Window 1: its own task, then finalize — what initPerWindowServices does.
        const windowStarts = { first: 0, replacement: 0 };
        queue.registerDeferredTask({ name: "window-1", run: () => void windowStarts.first++ });
        queue.finalizeDeferredRegistration();
        queue.signalFirstInteractive(1);
        await vi.waitFor(() => expect(pluginInitialize).toHaveBeenCalledTimes(1), {
          timeout: 5_000,
        });
        expect(globalStarts[pluginSlot + 1]).toBe(0);

        releaseDeferredQueueOnWindowClosed({ openWindowCount: 0, hostRuntimeActive: false });

        expect(ensureGlobalServicesInitialized(registry)).toBe(firstRun);
        await firstRun;
        expect(registeredTaskNames).toEqual(globalNames);
        queue.registerDeferredTask({
          name: "window-2",
          run: () => void windowStarts.replacement++,
        });
        queue.finalizeDeferredRegistration();
        queue.signalFirstInteractive(2);

        releasePluginInit();
        await vi.waitFor(() => expect(windowStarts.first).toBe(1), { timeout: 5_000 });

        expect(globalStarts).toEqual(globalNames.map(() => 1));
        expect(windowStarts).toEqual({ first: 1, replacement: 1 });
        expect(pluginInitialize).toHaveBeenCalledTimes(1);
      } finally {
        releasePluginInit();
        deferredForward.register = null;
        deferredForward.resetForNextWindow = null;
        warn.mockRestore();
        queue.__resetDeferredQueueForTests();
      }
    });
  });
});

describe("Decisions boot task (#16001)", () => {
  const evaluatedTotal = () =>
    decisionsEvaluated.index +
    decisionsEvaluated.service +
    decisionsEvaluated.settings +
    decisionsEvaluated.libraries +
    decisionsEvaluated.packages;

  /** Live resources by type; unrelated work finishing in between only lowers a count. */
  const resourceCounts = () => {
    const counts = new Map<string, number>();
    for (const type of process.getActiveResourcesInfo()) {
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    return counts;
  };

  async function decisionsTask(
    saved: unknown,
    hostRecord?: unknown
  ): Promise<() => Promise<unknown>> {
    registeredTaskNames.length = 0;
    registeredTaskRuns.clear();
    await initGlobalServices({ all: () => [], size: 0 } as unknown as WindowRegistry);
    const fallback = vi.mocked(store.get).getMockImplementation()!;
    vi.mocked(store.get).mockImplementation((key: string) =>
      key === "decisions" ? saved : key === "decisionsHost" ? hostRecord : fallback(key)
    );
    const run = registeredTaskRuns.get("decisions");
    expect(run).toBeDefined();
    return async () => run!();
  }

  let restoreStoreGet: (() => unknown) | undefined;
  beforeEach(() => {
    _resetDecisionsModuleForTesting();
    decisionsEvaluated.start.mockClear();
    const original = vi.mocked(store.get).getMockImplementation();
    restoreStoreGet = () => vi.mocked(store.get).mockImplementation(original!);
  });
  afterEach(() => {
    restoreStoreGet?.();
    _resetDecisionsModuleForTesting();
  });

  // These run before the positive control below: a module, once evaluated, stays evaluated.
  it.each([
    ["absent", undefined],
    ["off", { enabled: false }],
    ["a non-boolean switch", { enabled: "true" }],
  ])(
    "with the setting %s, imports no Decisions module and leaves nothing running",
    async (_label, saved) => {
      const run = await decisionsTask(saved);
      const readsBefore = vi.mocked(store.get).mock.calls.length;
      const resourcesBefore = resourceCounts();
      const powerSubscriptionsBefore = vi.mocked(powerMonitor.on).mock.calls.length;
      const handlersBefore = vi.mocked(ipcMain.handle).mock.calls.length;

      await run();

      expect(evaluatedTotal()).toBe(0);
      expect(decisionsEvaluated.start).not.toHaveBeenCalled();
      const reads = vi
        .mocked(store.get)
        .mock.calls.slice(readsBefore)
        .map(([key]) => key);
      // The switch and an enrolled Host's record (#16022), both saved values, and nothing else.
      expect(reads).toEqual(["decisions", "decisionsHost"]);
      const grew = [...resourceCounts()].filter(
        ([type, count]) => count > (resourcesBefore.get(type) ?? 0)
      );
      expect(grew).toEqual([]);
      expect(vi.mocked(powerMonitor.on).mock.calls.length).toBe(powerSubscriptionsBefore);
      expect(vi.mocked(ipcMain.handle).mock.calls.length).toBe(handlersBefore);
    }
  );

  it("loads nothing once quit has sealed the loader, even with the setting on", async () => {
    const run = await decisionsTask({ enabled: true });
    sealDecisionsModule();

    await run();

    expect(evaluatedTotal()).toBe(0);
    expect(decisionsEvaluated.start).not.toHaveBeenCalled();
  });

  it("loads the entry module and starts Decisions for an enrolled Host with the setting off (#16022)", async () => {
    const run = await decisionsTask(
      { enabled: false },
      { deviceId: "dev_host_0001", ownerOffAt: null, revokedAt: null }
    );

    await run();

    expect(decisionsEvaluated.index).toBe(1);
    expect(decisionsEvaluated.start).toHaveBeenCalledTimes(1);
  });

  it("loads the entry module and starts Decisions when the setting is on", async () => {
    const run = await decisionsTask({ enabled: true });

    await run();

    expect(decisionsEvaluated.index).toBe(1);
    expect(decisionsEvaluated.start).toHaveBeenCalledTimes(1);
  });
});
