// eager-import-allow: reads boot-critical config via store.get synchronously during main-process startup
// Environment setup must run first (GC exposure, userData, flags, sandbox)
import "./setup/environment.js";

import nodeV8 from "node:v8";
import {
  app,
  BrowserWindow,
  crashReporter,
  protocol,
  webContents,
} from "electron";
import type { WebContentsView } from "electron";

// Ask V8 to auto-dump a heap snapshot when the main process is genuinely close
// to its heap limit. Complements the existing dev-only 600 MB RSS heuristic in
// ProcessMemoryMonitor, but works in packaged builds too. Snapshot files land
// in the process CWD (or wherever `--diagnostic-dir` points). count=2 caps
// lifetime auto-dumps so a thrashing process can't fill the disk.
nodeV8.setHeapSnapshotNearHeapLimit(2);
import { registerGlobalErrorHandlers } from "./setup/globalErrorHandlers.js";
import { startDevDiagnostics } from "./setup/devDiagnostics.js";
import {
  isE2EBackgroundWindows,
  isE2EFakeMicrophone,
  isE2EFaultMode,
  isE2EMode,
  isIdleHarness,
  isGpuMemoryHarness,
} from "./setup/runtimeFlags.js";
import { installE2EBackgroundWindows } from "./setup/e2eBackgroundWindows.js";
import path from "path";
import { fileURLToPath } from "url";
import { PERF_MARKS } from "../shared/perf/marks.js";
import { getOsToAppBootMs, markPerformance } from "./utils/performance.js";
import { getCompileCacheMeta } from "./utils/hostPerformance.js";
import { startPerformanceTraceIfEnabled } from "./utils/performanceTrace.js";
import {
  enforceIpcSenderValidation,
  setupPermissionLockdown,
} from "./setup/security.js";
import {
  clearRetiredPortalPartitions,
  startSessionCacheTracking,
} from "./services/sessionCacheCleaner.js";
import { setupHtmlPreviewSession } from "./setup/htmlPreviewSession.js";
import {
  registerAppProtocol,
  registerDaintreeFileProtocol,
  registerDaintreeMediaProtocol,
  registerDaintreePdfProtocol,
  registerDeepLinkProtocolClient,
  registerPluginProtocol,
  setupWebviewCSP,
} from "./setup/protocols.js";
import { activateDeepLinkHandler } from "./setup/deepLinkInstall.js";
import {
  extractDirectoryPaths,
  hasCliPathFlag,
  registerAppLifecycleHandlers,
} from "./lifecycle/appLifecycle.js";
import {
  resolveFirstWindowLaunch,
  resolveLaunchIntent,
  resolveRestoreFallbackProjectId,
  shouldRestoreWindowFleet,
  stripLaunchTargets,
  type LaunchIntent,
  type LaunchIntentSignals,
} from "./lifecycle/launchIntent.js";
import {
  createInitialWindowRequest,
  type InitialWindowRequest,
} from "./lifecycle/initialWindowRequest.js";
import {
  RESTORE_HYDRATION_WAIT_MS,
  resolvePrimaryRestoreProjectId,
  restoreWindowFleet,
  restoredWindowRecord,
  type CreateWindowResult,
  type RestoreWindowFleetDeps,
} from "./lifecycle/windowRestore.js";
import {
  restoreFleetAfterCrash,
  setCrashFleetRestorer,
} from "./lifecycle/crashWindowRestore.js";
import { initializeDatabaseForBoot } from "./lifecycle/databaseBoot.js";
import {
  registerShutdownHandler,
  routeLastWindowCloseThroughQuit,
} from "./lifecycle/shutdown.js";
import {
  isKeepingAgentsRunning,
  keepAgentsRunningWithoutWindows,
} from "./lifecycle/backgroundAgents.js";
import { setAttachedShellsProvider } from "./lifecycle/attachedShells.js";
import { getActiveShutdown } from "./lifecycle/shutdownCoordinator.js";
import {
  createRemoteHostsLaunch,
  hostsStillSetUp,
  type RemoteHostsLaunch,
} from "./lifecycle/remoteHostsLaunch.js";
import {
  setMainWindow,
  getMainWindow,
  setWindowRegistry,
  setProjectViewManager,
  getProjectViewManager,
} from "./window/windowRef.js";
import { WindowRegistry } from "./window/WindowRegistry.js";
import { ProjectViewManager } from "./window/ProjectViewManager.js";
import { buildMemoryAttribution } from "./utils/memoryAttribution.js";
import { loadedHelpSessionService } from "./services/helpSessionRuntime.js";
import { effectiveCachedProjectViews } from "./utils/cachedProjectViews.js";
import { setupBrowserWindow } from "./window/createWindow.js";
import { setCanopyBrowserWindowFactory } from "./window/canopyWindow.js";
import { restoreCanopyWindow } from "./ipc/handlers/canopyWindow.js";
import { retireIdleCanopyReader } from "./ipc/handlers/canopy.js";
import { createWindowRecreation } from "./window/windowRecreation.js";
import {
  hasPendingOpen,
  isWindowBound,
  reserveWindowForOpen,
} from "./window/windowOpenState.js";
import {
  distributePortsToView,
  getRemoteViewHooks,
} from "./window/portDistribution.js";
import {
  findOtherProjectOwner,
  type ProjectOwner,
} from "./window/projectOwnership.js";
import { openFolderInNewWindow } from "./window/newWindowOpen.js";
import { setScheduledRunWindowOpener } from "./window/scheduledRunNotificationNavigation.js";
import { setCanopyRunWindowOpener } from "./window/canopyGoToRun.js";
import {
  hasOpenScheduledRun,
  onScheduledRunClosed,
  whenScheduledRunNotificationsSent,
} from "./services/scheduledRuns/index.js";
import { deliverOpenSystemMemoryPressure } from "./window/systemMemoryPressureDelivery.js";
import { toDisposable } from "./utils/lifecycle.js";
import {
  setupWindowServices,
  getPtyClient,
  setPtyClientRef,
  getWorkspaceClientRef,
  getWorktreePortBrokerRef,
  getCleanupIpcHandlers,
  setCleanupIpcHandlers,
  getCleanupErrorHandlers,
  setCleanupErrorHandlers,
  getStopEventLoopLagMonitor,
  setStopEventLoopLagMonitor,
  getStopProcessMemoryMonitor,
  setStopProcessMemoryMonitor,
  getStopAppMetricsMonitor,
  setStopAppMetricsMonitor,
  getStopDiskSpaceMonitor,
  setStopDiskSpaceMonitor,
  getMainProcessWatchdogClientRef,
  queueWindowBackgroundProjects,
} from "./window/windowServices.js";
import {
  getMcpServerServiceRef,
  getResourceProfileService,
} from "./window/serviceRefs.js";
import {
  setupPowerMonitor,
  setupWindowFocusThrottle,
  registerWindowForFocusThrottle,
} from "./window/powerMonitor.js";
import { setupAppReturn } from "./window/appReturn.js";
import {
  getProjectStatsService,
  getFleetSnapshotService,
} from "./ipc/handlers/projectCrud/index.js";
import { getIdleTerminalNotificationService } from "./services/IdleTerminalNotificationService.js";
import {
  getPendingOpenDirPaths,
  getPendingOpenFilePaths,
  headlessOzone,
  isDemoMode,
  isSmokeTest,
  kickOffEarlyPathRefresh,
} from "./setup/environment.js";
import { store } from "./store.js";
import { recordVersionFirstRun } from "./services/versionFirstRun.js";
import {
  initializeLogger,
  registerLoggerTransport,
  setLogLevelOverrides,
} from "./utils/logger.js";
import { broadcastToVisibleRenderers } from "./ipc/utils.js";
import {
  initializeCrashRecoveryService,
  getCrashRecoveryService,
} from "./services/CrashRecoveryService.js";
import { projectStore } from "./services/ProjectStore.js";
import { prefetchHydrateResult } from "./services/prefetchHydrateCache.js";
import { buildSwitchHydrateResult } from "./services/AppHydrationService.js";
import {
  initializeCrashLoopGuard,
  getCrashLoopGuard,
} from "./services/CrashLoopGuardService.js";
import { initializePanelSuspectLedger } from "./services/PanelSuspectLedgerService.js";
import { recordHostEnd } from "./services/hostEndRestoreHold.js";
import { captureHostPreviousEnd } from "./services/hostPreviousEnd.js";
import { initializeGpuCrashMonitor } from "./services/GpuCrashMonitorService.js";
import { initializeProcessDeathLogger } from "./services/ProcessDeathLogger.js";
import {
  readLastActiveProjectIdSync,
  readOpenWindowsManifestSync,
  type OpenWindowsManifestRead,
} from "./services/persistence/readLastProjectId.js";
import {
  clearPendingWindowRecreation,
  createWindowHoldingRecord,
  enableOpenWindowsSaves,
  holdOpenWindowsSaves,
  initOpenWindowsTracker,
  releaseOpenWindowsHold,
  resumeOpenWindowsSaves,
  saveBeforeLastWindowCloses,
  saveOpenWindowsNow,
  scheduleOpenWindowsSave,
  suppressOpenWindowsSaves,
} from "./window/openWindowsTracker.js";
import {
  forgetRemoteWindowRestore,
  noteRemoteWindowRestore,
  remoteWindowReady,
  restoreRemoteWindows,
} from "./window/remoteWindowRestore.js";
import { emergencyLogMainFatal } from "./utils/emergencyLog.js";
import { startHostRuntime } from "./boot/hostBootstrap.js";
import {
  HOST_MODE_HANDOFF_NOBODY_EXIT_CODE,
  isHostModeEnableRequested,
  isHostModeHandoffOnly,
  isHostModeRequested,
  requestedUpdateChannel,
  resolveHostModeLaunch,
} from "./boot/hostModeLaunch.js";
import { isDueScheduleCheckRequested } from "./boot/dueScheduleLaunch.js";
import {
  isEitherRemoteRoleSupported,
  isRemoteHostSupported,
} from "./remote/buildGate.js";
import { getRemoteService } from "./remote/runtime.js";

// CRITICAL: Run IPC sender validation before any handlers are registered
enforceIpcSenderValidation();
{
  const osToAppBootMs = getOsToAppBootMs();
  // Attach compile-cache state (enabled flag, status, cacheFileCount) so the
  // cold-start aggregator can tell cache-cold from cache-warm runs and flag a
  // silently-disabled cache. bootstrap.ts ran enableCompileCache() before this
  // module evaluated, so the captured status is already available.
  const compileCacheMeta = getCompileCacheMeta();
  const bootMeta: Record<string, unknown> = { ...compileCacheMeta };
  if (osToAppBootMs !== null) bootMeta.osToAppBootMs = osToAppBootMs;
  markPerformance(
    PERF_MARKS.APP_BOOT_START,
    Object.keys(bootMeta).length > 0 ? bootMeta : undefined,
  );
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
  {
    // corsEnabled lets the trusted renderer fetch() video bytes for blob-URL
    // playback (Chromium's custom-scheme media loader can't consume follow-up
    // range requests — electron#51442). It only makes the scheme *eligible*
    // for cross-origin fetch: reads still require the handler to echo
    // Access-Control-Allow-Origin, which it does solely for trusted app
    // origins (see trustedAppCorsOrigin in setup/protocols/appCors.ts), so browser
    // panels hosting remote sites gain no access.
    scheme: "daintree-file",
    privileges: {
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    // Sandboxed HTML file preview (#11191). standard:true gives the scheme
    // hierarchical URLs + a real origin so the browser natively resolves a
    // rendered page's relative/root-relative assets against the document URL
    // (`daintree-html://<token>/<relpath>`). Deliberately kept off the
    // battle-tested daintree-file:// scheme so its consumers (markdown images,
    // WebAudio fetch, file viewer) are untouched. No supportFetchAPI/corsEnabled:
    // preview docs run under `connect-src 'none'` and load assets via tags only.
    scheme: "daintree-html",
    privileges: {
      standard: true,
      secure: true,
    },
  },
  {
    // Direct range-streamed media playback (#12242). `standard: true` is the
    // load-bearing flag: electron#51442 reported a custom-scheme media loader
    // that appeared single-shot, and closed when the reporter traced it to a
    // registration missing exactly this privilege. This applies that fix so
    // <video>/<audio> can point straight at the protocol instead of downloading
    // the whole file into a blob first. Whether the loader really issues
    // follow-up ranges on this build is measured by
    // e2e/mechanism/media-range-streaming.spec.ts, not assumed here.
    // `stream` is the documented privilege for serving media bodies.
    // Deliberately no supportFetchAPI/corsEnabled: tag loads are
    // no-cors and never consult CORS, so the fetch surface would be dead weight
    // (see trustedAppCorsOrigin in setup/protocols/appCors.ts). Kept off daintree-file://
    // on purpose — adding `standard` there would change URL parsing and origin
    // semantics for markdown images, WebAudio and the file viewer all at once.
    scheme: "daintree-media",
    privileges: {
      standard: true,
      secure: true,
      stream: true,
    },
  },
  {
    // Inline PDF preview (#11427). Chromium's built-in PDFium viewer engages for
    // any custom-scheme response typed `application/pdf` — verified against
    // Electron 42 / Chromium 148 — so this scheme exists purely to give the
    // viewer a `frame-src` allowance that can never resolve to anything but a
    // PDF. Kept off daintree-file:// on purpose: that scheme serves arbitrary
    // repo files under extension-derived MIME types and a `sandbox` response
    // CSP, and a sandboxed document blocks PDFium (ERR_BLOCKED_BY_CLIENT).
    // No `standard`: an opaque origin is more isolated, and the query-string
    // URL shape needs no hierarchical parsing. supportFetchAPI/corsEnabled let
    // the viewer HEAD the document before framing it (#12598) — an iframe
    // reports no status, so a 404 or 413 would otherwise paint a blank frame.
    // As with daintree-file://, eligibility alone grants nothing: the handler
    // echoes Access-Control-Allow-Origin only for the trusted app origin.
    scheme: "daintree-pdf",
    privileges: {
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    // standard:true makes new URL("plugin://id/path") parse the host segment
    // as `id`. codeCache enables V8 bytecode persistence for JS bundles (same
    // rationale as app://). bypassCSP intentionally omitted — defaults to false
    // (#3757: never opt back in; add `plugin:` to source directives if needed).
    // corsEnabled only makes the scheme ELIGIBLE for cross-origin fetch(); the
    // handler still echoes Access-Control-Allow-Origin solely for the trusted
    // app document (trustedAppCorsOrigin), which is what lets the renderer read
    // a view module's own text to compile its Tailwind classes (#12220).
    // stream lets `<audio>` play tour narration straight from the scheme with
    // ranged reads, as daintree-media:// does (#12773).
    scheme: "plugin",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      codeCache: true,
      stream: true,
    },
  },
]);

// V8 tuning for renderer processes: heap limits and GC exposure.
// Semi-space 16 MB: the young generation commits up to ~2× the semi-space per
// renderer, and with one renderer per project view the slack multiplies. 64 MB
// (up to ~128 MB committed nursery per view under terminal streaming) bought
// scavenge frequency we don't need — terminal churn is short-lived garbage
// with a tiny live set, so scavenges stay sub-millisecond at 16 MB.
app.commandLine.appendSwitch(
  "js-flags",
  "--max-old-space-size=768 --max-semi-space-size=16 --expose-gc",
);

// Allow autoplay without user gesture (voice input, media panels).
// Cached-view background cost is managed per view by ProjectViewManager —
// hide, cache IPC, guarded CDP freeze. Window-wide setBackgroundThrottling is
// unsuitable since Electron 28 (#8599), and CDP CPU throttling busy-spins the
// renderer it "slows" (#12456).
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
// BackForwardCache wastes memory in an Electron app (no browser navigation history).
// Translate: Chrome's page-translate feature has no surface in Electron and we never
// invoke it — disabling skips its startup wiring. The feature is "Translate" (the
// old "TranslateUI" name was renamed in Chromium ~M86 and is a no-op now).
// (CalculateNativeWinOcclusion was considered and rejected: it's a runtime power
// lever, not a boot win.)
const disabledFeatures = ["BackForwardCache", "Translate"];
// The fake microphone's WAV is read inside the audio service. A launch `--disable-features`
// can't lift its sandbox: Chromium keeps one value per switch, and this one replaces it.
if (isE2EMode && isE2EFakeMicrophone)
  disabledFeatures.push("AudioServiceSandbox");
app.commandLine.appendSwitch("disable-features", disabledFeatures.join(","));

// The GPU memory harness (#18370) measures while the developer keeps working,
// so its window must never take focus or cover anything.
if (
  ((isE2EMode && isE2EBackgroundWindows) || isGpuMemoryHarness) &&
  process.platform === "darwin"
) {
  installE2EBackgroundWindows();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Windows routes toasts, taskbar grouping and pinning by AppUserModelID. The
// NSIS installer stamps its shortcuts with the build appId, but Electron only
// adopts one itself for Squirrel installs, so without this the process runs as
// `electron.app.Daintree` and matches no shortcut. Set before any window or
// notification exists. Unpackaged builds have no such shortcut to match, and an
// AppX/MSIX install has its own package identity, which this would contradict.
if (process.platform === "win32" && app.isPackaged && !process.windowsStore) {
  app.setAppUserModelId("org.daintree.app");
}

// Acquire single-instance lock before any file I/O or service initialization.
// A second instance must not touch log files, telemetry, or crash reporters.
const gotTheLock = isSmokeTest || app.requestSingleInstanceLock();

if (!gotTheLock) {
  console.log("[MAIN] Another instance is already running. Quitting...");
  // The running instance has this launch's arguments already. A quit would
  // carry on into Chromium's display setup, which aborts on a Linux box with
  // no display, as host setup's handoff over SSH is.
  const exitNow = () => app.exit(0);
  if (
    __DAINTREE_REMOTE_HOST_ROLE__ &&
    process.platform === "linux" &&
    isRemoteHostSupported() &&
    (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
  ) {
    // A desktop launch while Daintree runs here as a headless Host, which can
    // never show it a window: offer to restart it with one.
    void import("./remote/host/headlessHostTakeover.js")
      .then(async (takeover) => {
        const host = takeover.wantsDesktopWindow(process.argv, process.env)
          ? takeover.findHeadlessHost()
          : null;
        if (host) await takeover.offerHeadlessHostTakeover(host);
        else exitNow();
      })
      .catch((error: unknown) => {
        console.error("[MAIN] Couldn't check for a headless Host:", error);
        exitNow();
      });
  } else {
    exitNow();
  }
} else if (isRemoteHostSupported() && isHostModeHandoffOnly(process.argv)) {
  // Host setup runs this from an SSH session only to reach a running
  // Daintree; with none to hand over to, it must not become the backend there.
  console.log(
    "[MAIN] Host mode handoff found no running instance. Quitting...",
  );
  app.exit(HOST_MODE_HANDOFF_NOBODY_EXIT_CODE);
} else {
  initializeLogger(app.getPath("userData"));

  // Seed per-module level overrides from persisted store so main-process
  // logging filters correctly from the very first log line. Utility processes
  // receive the same map after their first `ready` event.
  setLogLevelOverrides(store.get("logLevelOverrides") ?? {});

  try {
    recordVersionFirstRun();
  } catch (error) {
    console.warn("[MAIN] Failed to record version first-run boundary:", error);
  }

  // Visible-only: log batches are high-frequency and replayable (LOGS_GET_ALL),
  // so cached/frozen project views skip them instead of queueing every flush.
  registerLoggerTransport(
    broadcastToVisibleRenderers,
    () => BrowserWindow.getAllWindows().length > 0,
  );

  if (!isE2EMode) {
    crashReporter.start({ uploadToServer: false });
  }
  initializeCrashLoopGuard();
  registerGlobalErrorHandlers();

  // Dev-only listener and fd sweeps are not part of what users run, so the
  // idle (#12521) and GPU memory (#18370) harnesses keep them out of their
  // readings, and the listener sweep's exit would end a harness run at boot.
  if (!app.isPackaged && !isIdleHarness && !isGpuMemoryHarness) {
    startDevDiagnostics();
  }

  const distPath = path.join(__dirname, "../../dist");

  initializeCrashRecoveryService();
  // Fold the pending-crash panel summaries into the suspect ledger immediately
  // after CrashRecoveryService consumes the marker. Per-panel decay (clean
  // launches, TTL) is applied during this same call. The hydration handler
  // reads `getQuarantinedPanelIds()` to filter terminals out of the safe-mode
  // restore set; surfacing per-panel quarantine to the renderer.
  initializePanelSuspectLedger(getCrashRecoveryService().getPendingCrash());
  // Every WELCOME this process sends tells a Shell how the one before it ended (#14368).
  captureHostPreviousEnd(getCrashRecoveryService().getPendingCrash());
  // Before any window hydrates: agents a watchdog or external kill cut short
  // wait to be resumed rather than all coming back at once (#14382).
  recordHostEnd(
    getCrashRecoveryService().getPendingCrash(),
    getCrashRecoveryService().getCrashedLiveWorkspaceIds(),
  );

  // Probe and recover the database before anything opens it.
  await initializeDatabaseForBoot(getCrashLoopGuard());

  // Before any window restores a project: a clone the last session left
  // running loses its partial checkout and ends as failed, and every project
  // still awaiting its clone keeps its folder out of the workspace host (#16352).
  try {
    const [{ getProjectCloneService }, { loadClonedProjectInWindows }] =
      await Promise.all([
        import("./services/projectClone/ProjectCloneService.js"),
        import("./window/clonedProjectActivation.js"),
      ]);
    const cloneService = getProjectCloneService();
    cloneService.setHooks({ onCheckoutReady: loadClonedProjectInWindows });
    await cloneService.recoverInterrupted();
  } catch (err) {
    console.warn("[MAIN] Background clone recovery failed:", err);
  }

  // GpuCrashMonitor must install its `child-process-gone` listener BEFORE the
  // GPU process spawns (first BrowserWindow creation), so it sees crashes in
  // the small window between createWindow() and renderer-first-interactive.
  // Deferring it to the post-first-interactive queue would silently drop GPU
  // crashes during startup. Static import is fine here — the service module
  // is already pulled into the eager graph via AppHydrationService,
  // CrashRecoveryService, and the ipc/handlers/app/* handlers.
  initializeGpuCrashMonitor();
  // Before any window or utility process exists, so no child death goes
  // unlogged — including an external kill of several children at once.
  initializeProcessDeathLogger();

  const windowRegistry = new WindowRegistry();
  setWindowRegistry(windowRegistry);
  windowRegistry.wireFocusTracking(app);
  // Re-persist the manifest when focus moves: its order IS the focus order, and
  // that order decides which window gets focus on the next launch and which get
  // trimmed by the cap. A second listener rather than a hook inside
  // wireFocusTracking so the registry's focus bookkeeping stays independent of
  // persistence — and it is registered after, so the registry has already
  // recorded the focus by the time this reads it. Debounced, so alt-tabbing
  // collapses to one write.
  app.on("browser-window-focus", () => scheduleOpenWindowsSave());

  // Crash metadata and recovery summaries read each live workspace's persisted
  // layout. Views alone miss projects whose agents outlived an evicted view.
  getCrashRecoveryService().setLiveWorkspaceIdsProvider(() => {
    const ids = new Set<string>(getPtyClient()?.getLiveWorkspaceIds() ?? []);
    for (const ctx of windowRegistry.all()) {
      try {
        for (const entry of ctx.services.projectViewManager?.getAllViews() ??
          []) {
          ids.add(entry.projectId);
        }
      } catch {
        // A disposing manager can throw; its projects are skipped this read.
      }
    }
    return ids;
  });

  // Read last-active projectId synchronously from SQLite BEFORE creating any window.
  // This allows the initial WebContentsView to use the correct session partition,
  // giving crash isolation and V8 code cache benefits from the first render.
  const lastActiveProjectId = readLastActiveProjectIdSync();

  let powerMonitorInitialized = false;
  let focusThrottleInitialized = false;
  let idleHarnessStarted = false;
  let gpuMemoryHarnessStarted = false;

  // Host mode (Remote Hosts): this process also serves remote Shells. A launch
  // that asks for it starts the backend with no window; either way it keeps
  // the process alive once the last window closes. Read from the store at each
  // use, so switching it on mid-session applies to the next close.
  const isHostModeEnabled = (): boolean =>
    isRemoteHostSupported() && store.get("hostMode")?.enabled === true;
  // `--host-mode` is known from argv before `ready`, so a second launch or Dock
  // click during the windowless startup is already treated as Host mode; the
  // store-dependent cases are resolved once the app is ready.
  let hostModeLaunch =
    isRemoteHostSupported() && isHostModeRequested(process.argv);
  // Flips once the initial windows (or the windowless Host runtime) are up, so
  // a second launch before then doesn't open a window of its own.
  let launchSettled = false;
  // A later `--host-mode` launch (login item, systemd unit, a Shell starting
  // Host mode over SSH) hands over to this process: it serves as a host until
  // quit, without changing the setting. Kept apart from `hostModeLaunch`,
  // which also means "this launch opens no window".
  let hostModeHandedOff = false;
  // Host setup from another machine (`--enable-host-mode`, on this launch or a
  // later one): switch Host mode on for good, not just for this run.
  let hostModeEnableRequested =
    isRemoteHostSupported() && isHostModeEnableRequested(process.argv);
  // The Shell that just installed this build here follows this channel; so does this host.
  let setupUpdateChannel = isRemoteHostSupported()
    ? requestedUpdateChannel(process.argv)
    : null;
  let remoteHostsStarted = false;
  // An OS job started this process to run due schedules (#15989). Known from
  // argv before `ready`, like `--host-mode`, so a relaunch or Dock click during
  // the windowless start waits for it. It isn't Host mode: no listener starts
  // for it, and the windows the launch would have opened wait for the first
  // request to see the app.
  const dueScheduleLaunch = isDueScheduleCheckRequested(process.argv);
  // Set by that launch until the first request to see the app.
  let initialWindowRequest: InitialWindowRequest | null = null;
  // Bumped when Keep Agents Running closes every window, so a restore still
  // opening windows from before stops instead of bringing them back.
  let launchWindowsGeneration = 0;
  // A launch whose manifest stays read-only until a clean fleet restore (a
  // windowless launch, a crash recovery bringing its fleet back) owes that
  // release. Keep Agents Running can abandon the restore; the reopen that
  // replaces it pays it instead.
  let owesSavesRelease = false;
  function releaseLaunchSaves(): void {
    owesSavesRelease = false;
    enableOpenWindowsSaves();
  }
  const listenForHandedOffHostMode = (): void => {
    // A handoff arriving mid-quit would start listening just before the stop.
    if (getActiveShutdown() !== null) return;
    const hostMode = getRemoteService("hostMode");
    if (!hostMode) return;
    const enable = hostModeEnableRequested;
    hostModeEnableRequested = false;
    const channel = setupUpdateChannel;
    setupUpdateChannel = null;
    if (enable && channel) {
      void import("./services/AutoUpdaterService.js")
        .then(({ autoUpdaterService }) =>
          autoUpdaterService.setChannel(channel),
        )
        .catch((error: unknown) => {
          console.error(
            "[MAIN] Couldn't take the update channel host setup asked for:",
            error,
          );
        });
    }
    const started: Promise<unknown> = enable
      ? hostMode.enableFromSetup()
      : hostMode.startListening();
    started.catch((error: unknown) => {
      console.error(
        "[MAIN] Host mode requested by a launch failed to start:",
        error,
      );
    });
  };

  function ensureFocusThrottle(): void {
    if (focusThrottleInitialized) return;
    focusThrottleInitialized = true;
    setupAppReturn(windowRegistry);
    setupWindowFocusThrottle({
      getPtyClient,
      getWorkspaceClient: getWorkspaceClientRef,
      getProjectStatsService,
      getFleetSnapshotService,
      getIdleTerminalNotificationService: () =>
        getIdleTerminalNotificationService(),
    });
  }

  function ensurePowerMonitor(): void {
    if (powerMonitorInitialized) return;
    powerMonitorInitialized = true;
    setupPowerMonitor({
      getPtyClient,
      getWorkspaceClient: getWorkspaceClientRef,
      getMainProcessWatchdogClient: getMainProcessWatchdogClientRef,
      retireIdleCanopyReader,
    });
  }

  // A new window for a folder is routed like every other open (#12594): an
  // empty window other than the one that asked is reused, and a window already
  // showing the project is brought forward instead (#12596) — decided before
  // anything is created, so a redirect never leaves an empty window behind. A
  // plain New Window with no folder is always a fresh window.
  async function openWindowForPath(
    projectPath?: string,
    initiatingWindowId: number | null = null,
  ): Promise<void> {
    if (!projectPath) {
      await createWindow();
      return;
    }
    await openFolderInNewWindow(projectPath, initiatingWindowId);
  }

  async function createWindow(
    initialProjectPath?: string | null,
    initialProjectId?: string,
    opts?: {
      revealMode?: "show" | "showInactive";
      backgroundProjectIds?: readonly string[];
      /** Hold the result until the renderer reports hydration, at most this long (#12800). */
      awaitHydrationMs?: number;
      /** Told the window's id as soon as it is registered, before setup awaits anything. */
      onRegistered?: (windowId: number) => void;
      /** A restored window that was on this host-scoped workspace; it moves there once Remote Hosts is up. */
      remoteWorkspaceKey?: string;
      /** The user chose to open `initialProjectPath` anyway at critical memory pressure (#13638). */
      ignoreMemoryPressure?: boolean;
      /** An OOM rebuild: when the windows this one replaces died of a probable OOM (#15647). */
      oomHistory?: readonly number[];
    },
  ): Promise<CreateWindowResult> {
    // An OOM rebuilds the window onto what it is showing then, never onto this
    // call's arguments (#15564). One instance serves both the startup view's
    // handler and the manager's, so the window is rebuilt once and spends one
    // of the OOM budget it inherits from the window it replaces (#15647). `ctx`
    // is read lazily: it is registered synchronously below, before any
    // renderer can die.
    const recreation = createWindowRecreation({
      windowRegistry,
      getWindowId: () => ctx.windowId,
      oomHistory: opts?.oomHistory,
      createWindow: (projectId, recreateOpts) =>
        createWindow(undefined, projectId, recreateOpts),
    });
    const {
      win,
      appView,
      loadRenderer,
      smokeTestTimer,
      smokeRendererUnresponsive,
    } = setupBrowserWindow(__dirname, {
      prepareWindowRecreation: recreation.prepare,
      onCreateWindow: (projectPath, initiatingWindowId) =>
        openWindowForPath(projectPath, initiatingWindowId),
      projectPath: initialProjectPath,
      initialProjectId,
      remoteWorkspaceKey: opts?.remoteWorkspaceKey,
      revealMode: opts?.revealMode,
    });
    setMainWindow(win);
    const ctx = windowRegistry.register(win, {
      projectPath: initialProjectPath ?? undefined,
    });
    opts?.onRegistered?.(ctx.windowId);
    if (opts?.remoteWorkspaceKey)
      noteRemoteWindowRestore(ctx.windowId, opts.remoteWorkspaceKey);
    // A restored window only binds its workspace once setup reaches
    // `registerInitialView`. Until then it is claimed for that workspace, so a
    // folder opened from outside meanwhile finds this window instead of
    // building a second view of the same project (#12593).
    const releaseRestoreClaim = initialProjectId
      ? reserveWindowForOpen(ctx.windowId, {
          projectId: initialProjectId,
          projectPath: null,
        })
      : undefined;

    // Keep the persisted window manifest in step with this window (#11492).
    // The save listens on `closed`, not `close`: WindowRegistry still holds the
    // window at `close`, so a manifest built there would re-persist the window
    // the user just closed. Registered after `register()` so it runs after the
    // registry's own `once("closed")` unregister hook.
    // `win.id` is unreadable on a destroyed BrowserWindow, so the id is taken
    // from the registry context captured here rather than read in the handler.
    const closedWindowId = ctx.windowId;
    scheduleOpenWindowsSave();
    win.on("close", () => {
      if (!recreation.isRecreating())
        saveBeforeLastWindowCloses(closedWindowId);
    });
    win.on("closed", () => {
      forgetRemoteWindowRestore(closedWindowId);
      clearPendingWindowRecreation(closedWindowId);
      // A window torn down for an OOM rebuild keeps its record on disk until
      // its replacement, which carries that record, saves over it.
      if (!recreation.isRecreating()) saveOpenWindowsNow(closedWindowId);
    });
    const initialWebContentsId = appView.webContents.id;
    windowRegistry.registerAppViewWebContents(
      ctx.windowId,
      initialWebContentsId,
    );
    // Paint-fabric surface views load the same preload as project views; the
    // paintSurface IPC namespace builds its per-window manager lazily and
    // reads the path from here.
    ctx.services.preloadDirname = __dirname;

    const pvm = new ProjectViewManager(win, {
      dirname: __dirname,
      prepareWindowRecreation: recreation.prepare,
      windowRegistry,
      // Resolve to the same value the IPC handler returns so the main-process
      // LRU cap and the renderer's Settings view agree on first boot. Invalid
      // persisted values fall through to the E2E override or RAM-based default
      // instead of leaking into ProjectViewManager.
      cachedProjectViews: effectiveCachedProjectViews(
        store.get("terminalConfig")?.cachedProjectViews,
      ),
      // Lets the eviction policy keep a view whose assistant is still running
      // out of the routine LRU pool (#11157) — evicting it would run the
      // revoke-and-kill path below and take the assistant's sub-agents and
      // background shells with it. Injected here rather than imported by
      // electron/window/ so the eviction controller stays free of both services.
      // Until the service loads there is no assistant to protect.
      assistantBackendsForProject: (projectId) =>
        loadedHelpSessionService()?.getAssistantBackends(projectId) ?? [],
      // The liveness half. PtyClient's spawn registry is main-local and
      // synchronous — written by spawn() before the host round-trip, dropped on
      // exit and on kill — so it is authoritative from the assistant's first
      // instant. The pty-host's terminal snapshot is not a substitute: it is
      // async, and a shard that times out comes back as an empty list, which
      // would read as "the assistant is gone" and unprotect a live one.
      isTerminalLive: (terminalId) =>
        getPtyClient()?.hasTerminal(terminalId) === true,
      // A host project's assistant runs on the host and dies there when its
      // view's endpoint closes (#13349); the host says which views have one.
      remoteAssistantLive: (webContentsId) =>
        getRemoteService("windowHosts")?.viewHasLiveAssistant?.(
          webContentsId,
        ) === true,
      // A host project's agents run on the host, out of sight of this
      // machine's agent-state cache; the host says which views have one active.
      remoteAgentActive: (webContentsId) =>
        getRemoteService("windowHosts")?.viewHasActiveAgent?.(webContentsId) ===
        true,
      remoteKeepResident: (webContentsId) =>
        getRemoteService("windowHosts")?.viewKeepsResident?.(webContentsId) ===
        true,
      remoteMcpBindingLive: (webContentsId) =>
        getRemoteService("windowHosts")?.viewHasLiveMcpBinding?.(
          webContentsId,
        ) === true,
      // Keeps a workspace an MCP session is bound to out of the freeze sweep,
      // and out of eviction entirely while a dispatch is in flight (#11790).
      // A bound session drives a *background* workspace by design, and a frozen
      // renderer can't run JS — the dispatch IPC would sit in Mojo until the
      // bridge deadline turned it into an opaque failure.
      //
      // Read through serviceRefs rather than imported: the MCP service sits
      // behind a dynamic import to stay off the eager boot graph, and it
      // publishes itself there at module scope. Before anything loads it the
      // ref is null, which is the right answer anyway — no server, no sessions,
      // nothing to protect.
      mcpViewActivity: (workspaceId, webContentsId) =>
        getMcpServerServiceRef()?.getWorkspaceViewActivity(
          workspaceId,
          webContentsId,
        ) ?? null,
      onViewEvicted: (wcId) => {
        // Each cleanup is isolated: if removeDirectPort throws, the worktree
        // port must still close. Partial cleanup leaves a live producer
        // posting into a soon-to-be-destroyed renderer.
        try {
          getWorkspaceClientRef()?.removeDirectPort(wcId);
        } catch (err) {
          console.error("[main] removeDirectPort failed during eviction:", err);
        }
        try {
          getWorktreePortBrokerRef()?.closePortsForView(wcId);
        } catch (err) {
          console.error(
            "[main] closePortsForView failed during eviction:",
            err,
          );
        }
        // Revoke help-session tokens bound to this evicted WebContents view.
        // Done synchronously off the eviction hook (lesson #5009) so a
        // renderer-side cleanup IPC can't go missing on view destruction.
        import("./services/HelpSessionService.js")
          .then(({ helpSessionService }) =>
            helpSessionService.revokeByWebContentsId(wcId),
          )
          .catch((err) => {
            console.warn(
              "[main] revokeByWebContentsId failed during eviction:",
              err,
            );
          });
        // The global assistant is no project's: the view only stops showing it.
        void import("./services/globalAssistant.js").then(
          ({ detachGlobalAssistantWebContents }) =>
            detachGlobalAssistantWebContents(wcId),
        );
      },
      onViewCached: (wcId) => {
        // Same producer cleanup as eviction: a cached view is freeze-eligible
        // the moment it is parked. Live worktree/workspace ports would
        // otherwise queue messages into a frozen renderer
        // (#6273). Reactivation re-brokers a fresh port via
        // activateProjectView in projectCrud/switch.ts.
        // Each cleanup is isolated so a throw in one path can't leave the
        // other producer alive — that's the exact failure mode this PR
        // exists to prevent.
        try {
          getWorkspaceClientRef()?.removeDirectPort(wcId);
        } catch (err) {
          console.error("[main] removeDirectPort failed during cache:", err);
        }
        try {
          // A routed MCP request in flight may be reading the store this port
          // feeds; its settle closes the port once the view is idle (#13348).
          if (!getMcpServerServiceRef()?.hasDispatchLease(wcId)) {
            getWorktreePortBrokerRef()?.closePortsForView(wcId);
          }
        } catch (err) {
          console.error("[main] closePortsForView failed during cache:", err);
        }
      },
      onViewCrashed: () => {
        // Tear down the per-window PTY MessagePort on renderer crash so the
        // pty-host's PortQueueManager can drop stale queue accounting before
        // reload re-issues a fresh port. Without this, a stale port keeps the
        // safety-timeout pause loop wedged for the entire reload window (#6244).
        if (win.isDestroyed()) return;
        try {
          getPtyClient()?.disconnectMessagePort(win.id);
        } catch (err) {
          console.warn(
            "[main] disconnectMessagePort failed during crash:",
            err,
          );
        }
      },
      onViewRendererGone: (wc) => {
        // A dead renderer parses nothing it was posted: if it held the
        // window's terminal port, the host answers the queries it held (#18367).
        // Sent ahead of the crash hook's port teardown and of any reload.
        try {
          if (!win.isDestroyed())
            getPtyClient()?.noteRendererGone(win.id, wc.id);
        } catch (err) {
          console.warn("[main] noteRendererGone failed:", err);
        }
        // Capture-revoke help sessions pinned to the dead renderer (#9151,
        // #12954), on every non-clean death of any project view — active,
        // cached, or outgoing mid-switch — before the recovery branch is
        // chosen. A crash-reload keeps the same WebContents id, but the
        // renderer that owned the assistant lane is gone and has no way back
        // to the live PTY — left running, the next panel open would displace
        // it with a hard kill and lose the conversation. Capturing here writes
        // the pending-hibernation entry the reloaded renderer resumes from.
        // (View recreation after OOM gets a new id instead; either way the old
        // pin is finished.) Called directly, not through a dynamic import, so
        // the capture placeholder is written before this hook returns and the
        // reload is scheduled. A later eviction of the same view finds the
        // sessions already revoked or joins the in-flight capture. A service
        // that never loaded holds no session to capture.
        loadedHelpSessionService()
          ?.revokeByWebContentsId(wc.id)
          .catch((err) => {
            console.warn(
              "[main] revokeByWebContentsId failed during crash:",
              err,
            );
          });
        void import("./services/globalAssistant.js").then(
          ({ detachGlobalAssistantWebContents }) =>
            detachGlobalAssistantWebContents(wc.id),
        );
      },
      onViewWarmActivated: (wc) => {
        // A view that missed a stats push, or reloaded while cached and so
        // skipped the ready hook's replay, would otherwise keep showing stale
        // counts until they next move (#16418). A view already current drops
        // the equal map without rerendering.
        getProjectStatsService()?.pushSnapshotTo(wc);
      },
      onViewReady: (wc) => {
        // Re-distribute PTY MessagePort on every view load/reload.
        // This ensures terminals work after view creation, crash recovery, or DevTools refresh.
        if (win.isDestroyed() || wc.isDestroyed()) return;
        // A view back from a crash or a reload may take its project's
        // assistant over again, panel open or not (#13511).
        loadedHelpSessionService()?.noteViewReady();
        const wCtx = windowRegistry.getByWindowId(win.id);
        if (wCtx) {
          distributePortsToView(win, wCtx, wc, getPtyClient());
          // A cold-started view gets its first PTY port here, not from the
          // switch handler — mark it under the switch's trace while the entry
          // still carries its cold-start timeline (cleared at first-interactive,
          // so a later crash reload does not re-report under a stale id).
          const readyEntry = pvm
            .getAllViews()
            .find(
              (v) =>
                !v.view.webContents.isDestroyed() &&
                v.view.webContents.id === wc.id,
            );
          if (readyEntry?.switchTrace && readyEntry.coldStartAt !== undefined) {
            markPerformance(PERF_MARKS.PROJECT_SWITCH_PTY_PORT_SENT, {
              switchId: readyEntry.switchTrace.switchId,
              projectId: readyEntry.projectId,
              isNew: true,
            });
          }
        }
        deliverOpenSystemMemoryPressure(win, wc);
        // A view bound to a remote host takes its workspace and worktree ports
        // from that host; this machine's workspace host must not answer it.
        // The hooks exist only once a remote host is in use.
        const remoteViewHooks = getRemoteViewHooks();
        const remoteView = remoteViewHooks?.isRemoteView(wc) === true;
        if (remoteView) {
          getWorkspaceClientRef()?.removeDirectPort(wc.id);
          remoteViewHooks?.redeliverWorktreePort(wc);
        } else {
          // Refresh workspace direct port (preload context is reset on reload)
          getWorkspaceClientRef()?.attachDirectPort(win.id, wc);
        }

        // Re-broker worktree port (preload context is reset on reload)
        const broker = getWorktreePortBrokerRef();
        const wsClient = getWorkspaceClientRef();
        if (!remoteView && broker && wsClient) {
          // This window's own manager, not the process-global one: the global
          // points at the last-created window, so an older window's view
          // reload would broker no port at all (#11100).
          const projectId = pvm.getProjectIdForWebContents(wc.id);
          if (projectId) {
            // Find the project path from PVM to look up the host
            const viewEntry = pvm
              .getAllViews()
              .find((v) => v.projectId === projectId);
            if (viewEntry) {
              const host = wsClient.getHostForProject(viewEntry.projectPath);
              if (host) {
                broker.brokerPort(host, wc);
              }
            }
          }
        }

        // Replay the plugin contributions snapshot to a freshly-loaded view
        // (cold start, LRU restore, crash reload, DevTools refresh) so its
        // renderer registry is current even if every push was emitted while
        // the previous V8 context was alive. The renderer's pull-on-mount is
        // a separate path; this is the push path that lets the existing
        // persistent listeners overtake a slow IPC pull. Dynamically imported
        // to avoid pulling PluginService into main.ts's static graph (#9285).
        //
        // The replay is project-scoped: it carries the global contributions
        // plus this view's own project, resolved from `wc`'s project-view
        // registration — the same mapping `pvm.getProjectIdForWebContents`
        // reads above. A view restored after LRU eviction must never be handed
        // another project's panels, and this is the one path where that leak
        // is invisible until it happens.
        const wcId = wc.id;
        import("./services/PluginService.js")
          .then(({ pluginService }) => pluginService.pushSnapshotTo(wc))
          .catch((err) => {
            console.warn(`[main] pushSnapshotTo failed for wc ${wcId}:`, err);
          });
        // Replay the run-history snapshot to the freshly-loaded view so a
        // cold-started / LRU-restored renderer's history store is current even
        // if every prior push fired against a previous V8 context (#9949).
        import("./services/runHistory/runHistoryService.js")
          .then(({ pushRunHistorySnapshotTo }) => pushRunHistorySnapshotTo(wc))
          .catch((err) => {
            console.warn(
              `[main] run-history pushSnapshotTo failed for wc ${wcId}:`,
              err,
            );
          });
        // Replay the project status map for the same reason (#11452). The stats
        // service suppresses unchanged broadcasts, so a view that loads while
        // the fleet is static would otherwise show every project unbanded until
        // agent state next moved. Statically imported, so no dynamic import.
        getProjectStatsService()?.pushSnapshotTo(wc);
        // Same reasoning, same suppression, run-grained: a view attaching to a
        // quiet fleet would otherwise render an empty queue until something
        // moved — and a quiet fleet is exactly when the queue is worth reading.
        getFleetSnapshotService()?.pushSnapshotTo(wc);

        // #10815: cold switch-back auto-resume is driven entirely by the
        // renderer's pull-on-mount `help.peekPendingHibernation` peek (which
        // surfaces the in-memory `panelWasOpen` flag), not a main→renderer push:
        // the lazy HelpPanel subscribes long after `did-finish-load` fires, so a
        // one-shot push was dropped on a true cold restore. No push needed here.
      },
    });
    // Publish to this window's context immediately, not later in
    // setupWindowServices: the renderer starts loading inside that call, so
    // anything resolving the manager per-window (crash classification, the
    // directory-open menu action) would otherwise see no manager for a window
    // that has one, and fall back to a global or legacy path (#11100).
    // setupWindowServices reassigns the same instance.
    ctx.services.projectViewManager = pvm;
    setProjectViewManager(pvm);

    // Sync this window's fresh PVM to the live resource profile — the
    // service's applyProfile fans out only on transitions, so a window
    // created while the app sits in a non-balanced profile would otherwise
    // keep its DEFAULT_* balanced constants until the next transition.
    getResourceProfileService()?.applyCurrentProfileTo(pvm);

    // E2E hooks: expose PVM accessor and heap-snapshot writer so the
    // nightly evicted-view leak spec can read main-process state and
    // dump a v8 snapshot from app.evaluate(). Mirrors the
    // __daintreeResetRateLimits / __daintreeFaultRegistry pattern.
    if (isE2EMode) {
      (globalThis as Record<string, unknown>).__daintreeGetPvm =
        getProjectViewManager;
      (globalThis as Record<string, unknown>).__daintreeWriteHeapSnapshot = (
        filePath: string,
      ) => nodeV8.writeHeapSnapshot(filePath);
      // Fresh process-tree sweep joined to every window's view inventory, so
      // the switch benchmark can attribute renderer memory per cached view.
      (globalThis as Record<string, unknown>).__daintreeGetMemoryAttribution =
        () => buildMemoryAttribution(windowRegistry);
    }

    // E2E hook: crash a window's workspace host to exercise the
    // WorktreePortBroker teardown → host auto-restart → port re-broker path
    // (#9599). Resolved lazily so the workspace client need not exist at
    // registration time. Gated on DAINTREE_E2E_FAULT_MODE — stricter than the
    // PVM accessor above — so this crash seam never ships in production.
    if (isE2EFaultMode) {
      (
        globalThis as Record<string, unknown>
      ).__daintreeCrashWorkspaceHostForWindow = (windowId: number): boolean => {
        const host = getWorkspaceClientRef()?.getHostForWindow(windowId);
        return host?._crashForTesting() ?? false;
      };
      (
        globalThis as Record<string, unknown>
      ).__daintreeWorkspaceHostHasLiveChildForWindow = (
        windowId: number,
      ): boolean => {
        const host = getWorkspaceClientRef()?.getHostForWindow(windowId);
        return host?._hasLiveChildForTesting() ?? false;
      };
      // The pid is the handle a spec needs to SIGKILL the pty-host for real;
      // null when the host is not forked (or between a crash and its respawn).
      (globalThis as Record<string, unknown>).__daintreeGetPtyHostPid = (
        windowId: number,
      ): number | null => getPtyClient()?.getHostPidForWindow(windowId) ?? null;
      (globalThis as Record<string, unknown>).__daintreeWorktreeHasPort = (
        webContentsId: number,
      ): boolean => {
        return getWorktreePortBrokerRef()?.hasPort(webContentsId) ?? false;
      };
    }

    // Clean up ProjectViewManager when the window's cleanup runs.
    // Registered before setupWindowServices so pvm.dispose() runs first —
    // views must close before per-window ports/event-buffer disconnect.
    ctx.cleanup.add(
      toDisposable(() => {
        pvm.dispose();
        setProjectViewManager(null);
      }),
    );

    let servicesResult: CreateWindowResult;
    try {
      servicesResult = await setupWindowServices(win, {
        loadRenderer,
        smokeTestTimer,
        smokeRendererUnresponsive,
        windowRegistry,
        initialProjectPath: initialProjectPath ?? undefined,
        initialProjectId,
        projectViewManager: pvm,
        initialAppView: appView,
        backgroundProjectIds: opts?.backgroundProjectIds,
        createWindowForPath,
        initialOpenIgnoresMemoryPressure: opts?.ignoreMemoryPressure,
      });
    } finally {
      releaseRestoreClaim?.(isWindowBound(windowRegistry, ctx.windowId));
    }

    // The process is exiting, or the window never reached the registry and has
    // no services. Either way stop here, so a restore fan-out doesn't keep
    // building windows into a dying process or count this one as restored.
    if (servicesResult !== "ok") return servicesResult;

    // Seed the eviction guard's agent-state cache from the pty-host registry.
    // hasActiveAgent() is read synchronously during LRU scoring, so it can't
    // await the host; this fire-and-forget seed + event subscription keeps an
    // instance-level cache fresh (#10054). Must run AFTER setupWindowServices,
    // which constructs the PtyClient — getPtyClient() returns null before then,
    // so seeding earlier would leave the cache permanently empty on first launch
    // and re-break the active-agent eviction guard this fix restores.
    const pvmPtyClient = getPtyClient();
    if (pvmPtyClient) void pvm.initAgentStateCache(pvmPtyClient);

    ensurePowerMonitor();
    ensureFocusThrottle();

    registerWindowForFocusThrottle(win);

    // Idle harness (#12521). Started here rather than beside the freeze harness
    // in setupWindowServices: the agent-state cache the freeze-skip reads and
    // the window-focus throttle the blurred cells measure are wired just above.
    // Loaded lazily so a normal boot never evaluates it. Once per process: a
    // second window would build a second fixture on the same services.
    if (isIdleHarness && !idleHarnessStarted) {
      idleHarnessStarted = true;
      void import("./services/idleHarness.js").then(
        ({ runIdleHarnessAndExit }) => runIdleHarnessAndExit(win, pvm, appView),
        (error: unknown) => {
          console.error(
            "[IDLE-HARNESS] FAILED — could not load the harness:",
            error,
          );
          app.exit(1);
        },
      );
    }

    // GPU memory harness (#18370): same placement and once-per-process rule as
    // the idle harness above.
    if (isGpuMemoryHarness && !gpuMemoryHarnessStarted) {
      gpuMemoryHarnessStarted = true;
      void import("./services/gpuMemoryHarness.js").then(
        ({ runGpuMemoryHarnessAndExit }) =>
          runGpuMemoryHarnessAndExit(win, pvm, appView),
        (error: unknown) => {
          console.error(
            "[GPU-MEMORY-HARNESS] FAILED — could not load the harness:",
            error,
          );
          app.exit(1);
        },
      );
    }

    // Paces a multi-window restore: the next window starts once this one's
    // renderer has restored its panels and respawned its agents, rather than
    // while that work is still in flight. Pacing only — a timeout, a close or
    // a failed hydration all just let the next window go.
    // By id, never through `appView.webContents`: a project switch during boot
    // can close the initial view, and reading a closed view's contents throws.
    const initialContents = webContents.fromId(initialWebContentsId);
    if (
      opts?.awaitHydrationMs !== undefined &&
      initialContents !== undefined &&
      !initialContents.isDestroyed()
    ) {
      await pvm.waitForViewHydrated(initialWebContentsId, {
        timeoutMs: opts.awaitHydrationMs,
        signal: ctx.abortController.signal,
      });
    }

    // A window restored for a host's project can be switched there from now on.
    remoteWindowReady(ctx.windowId);
    return "ok";
  }

  // For folders opened from outside the app that need a window of their own
  // (#12593). Resolves to the new window's id so the open can report where it
  // landed.
  async function createWindowForPath(
    dirPath: string,
    options?: { ignoreMemoryPressure?: boolean },
  ): Promise<number> {
    let windowId: number | undefined;
    const result = await createWindow(dirPath, undefined, {
      onRegistered: (id) => {
        windowId = id;
      },
      ignoreMemoryPressure: options?.ignoreMemoryPressure,
    });
    if (result !== "ok" || windowId === undefined) {
      throw new Error(`No window was created for ${dirPath} (${result})`);
    }
    return windowId;
  }

  setCanopyBrowserWindowFactory((revealMode) =>
    setupBrowserWindow(__dirname, { kind: "canopy", revealMode }),
  );

  function readLaunchSignals(): LaunchIntentSignals {
    return {
      argv: process.argv,
      hasCliPathFlag,
      extractDirectoryPaths,
      pendingOpenDirPaths: getPendingOpenDirPaths(),
      pendingOpenFilePaths: getPendingOpenFilePaths(),
      isSafeMode: getCrashLoopGuard().isSafeMode(),
      hasPendingCrash: getCrashRecoveryService().getPendingCrash() !== null,
    };
  }

  // The next request to see the app (a Dock click, a relaunch) opens the
  // windows a launch would, read when asked: a folder queued, a crash state,
  // or what the request named since decides it. For a launch that started
  // windowless, and after Keep Agents Running closed every window.
  function armLaunchWindowRequest(
    argv: string[],
    options: LaunchWindowsOptions & { onOpen?: () => void },
  ): void {
    const { onOpen, ...launchOptions } = options;
    initialWindowRequest = createInitialWindowRequest({
      openLaunchWindows: (request) => {
        onOpen?.();
        const { intent, fallbackProjectId } = resolveFirstWindowLaunch(
          { ...readLaunchSignals(), argv },
          request,
          readLastActiveProjectIdSync(),
        );
        return openLaunchWindows(intent, fallbackProjectId, launchOptions);
      },
      createWindow: () => createWindow().then(() => {}),
      isShuttingDown: () => getActiveShutdown() !== null,
    });
  }

  interface LaunchWindowsOptions {
    /** The manifest was kept from saves until now; lets them go once a clean restore has replaced it. */
    releaseHeldSaves?: () => void;
    /** These are the windows Keep Agents Running closed, Canopy's included. */
    afterKeepAgentsRunning?: boolean;
  }

  // The windows a launch opens: the restored fleet, a folder's window, or the
  // recovery window. At startup, or for a launch that started windowless, at
  // the first request to see the app.
  async function openLaunchWindows(
    launchIntent: LaunchIntent,
    fallbackProjectId: string | undefined,
    {
      releaseHeldSaves,
      afterKeepAgentsRunning = false,
    }: LaunchWindowsOptions = {},
  ): Promise<void> {
    const generation = launchWindowsGeneration;
    const {
      hadManifest,
      records: restoreRecords,
      canopyWindow: restoreCanopy,
    }: OpenWindowsManifestRead = shouldRestoreWindowFleet(launchIntent)
      ? readOpenWindowsManifestSync()
      : { hadManifest: false, records: [] };

    // The window that gets focus is the manifest's most-recently-focused
    // record — not `lastActiveProjectId`, which tracks the last project
    // *switched to* anywhere and can name a different window entirely.
    const primaryRestoreProjectId = resolvePrimaryRestoreProjectId(
      restoreRecords,
      hadManifest,
      fallbackProjectId,
    );

    // Prime the hydrate prefetch cache for the window that will take focus so
    // the renderer's first `app:boot` invoke resolves as a cache hit instead
    // of doing an inline disk read. Fire-and-forget — overlaps with window
    // creation. Skipped when:
    //   - no project to restore (first run / project unset / picker window)
    //   - safe mode or pending crash recovery (terminals are suppressed and
    //     the panelFilter path layers extra constraints)
    //   - per-project state file doesn't exist yet (migration must run on
    //     the renderer-blocking handler path — `buildSwitchHydrateResult`
    //     intentionally skips the migration write)
    if (primaryRestoreProjectId && launchIntent !== "recovery") {
      void projectStore
        .getProjectState(primaryRestoreProjectId)
        .then((state) => {
          if (state === null) return;
          return prefetchHydrateResult(
            primaryRestoreProjectId,
            buildSwitchHydrateResult,
          );
        })
        .catch((error) => {
          console.warn("[MAIN] Boot-prime hydrate prefetch failed:", error);
        });
    }

    // Whether this launch brings back more than one project per window.
    // Computed here, once, because both inputs live here: the launch intent
    // (a targeted or recovery launch never fans out) and the user's opt-out.
    // Windows are handed a background list only when it holds, so no code
    // downstream carries a second copy of the policy.
    const restoreLiveProjects =
      shouldRestoreWindowFleet(launchIntent) &&
      store.get("sessionRestore")?.enabled !== false;
    const fleetRecords = restoreLiveProjects
      ? restoreRecords
      : restoreRecords.map(({ projectId }) => ({ projectId }));

    const onBackgroundWindowFailed = (reason: unknown): void => {
      console.error("[MAIN] Restoring a background window failed:", reason);
    };
    // A restored window is saved as its record until its setup settles, so one
    // still coming up when saves resume isn't saved as a picker (#16740).
    const createRestoredWindow: RestoreWindowFleetDeps["createWindow"] = (
      projectId,
      opts,
    ) =>
      createWindowHoldingRecord(
        restoredWindowRecord(projectId, opts),
        (onRegistered) =>
          createWindow(undefined, projectId, { ...opts, onRegistered }),
      );
    const isProjectOwned = (projectId: string): boolean =>
      findOtherProjectOwner(windowRegistry, projectId, {}) !== null;
    const isShuttingDown = (): boolean => getActiveShutdown() !== null;
    const isAbandoned = (): boolean =>
      isShuttingDown() || generation !== launchWindowsGeneration;
    // Open at the last quit: back beside the focused window, not after the
    // whole fleet, which can take minutes.
    const reopenCanopyWindow = (): void => {
      if (isAbandoned()) return;
      try {
        restoreCanopyWindow({ afterKeepAgentsRunning });
      } catch (error) {
        console.warn("[MAIN] Restoring the Canopy window failed:", error);
      }
    };

    const startupRestore = restoreWindowFleet({
      records: fleetRecords,
      hadManifest,
      fallbackProjectId,
      createWindow: createRestoredWindow,
      suppressSaves: suppressOpenWindowsSaves,
      resumeSaves: (persistNow) => {
        // A launch that held the manifest until now keeps it from a clean
        // restore on; a recovery leaves that to the crash restore.
        if (
          releaseHeldSaves &&
          persistNow &&
          launchIntent !== "recovery" &&
          !isAbandoned()
        ) {
          releaseHeldSaves();
        }
        resumeOpenWindowsSaves(persistNow);
      },
      onBackgroundWindowFailed,
      isProjectOwned,
      isShuttingDown: isAbandoned,
      // With no host set up, nothing starts early: a launch with none does
      // no remote work before the restore has settled.
      onRemoteHostsNeeded: (hostIds) =>
        remoteHostsLaunch?.need(
          hostsStillSetUp(hostIds, store.get("remoteHosts")?.hosts),
        ),
      onPrimaryWindowUp: restoreCanopy ? reopenCanopyWindow : undefined,
    });

    // Installed before the startup window boots: its renderer resolves the
    // crash recovery while `startupRestore` is still pending. The recovery
    // IPC decides whether this crash is a single one that earns the whole
    // window set back (#12801); safe mode and loops never trigger it.
    if (launchIntent === "recovery") {
      setCrashFleetRestorer((requesterWebContentsId) => {
        owesSavesRelease = true;
        return restoreFleetAfterCrash({
          startupRestore,
          waitForRequesterHydrated: async () => {
            const ctx = windowRegistry.getByWebContentsId(
              requesterWebContentsId,
            );
            const pvm = ctx?.services.projectViewManager;
            if (!ctx || !pvm) return false;
            const outcome = await pvm.waitForViewHydrated(
              requesterWebContentsId,
              {
                timeoutMs: RESTORE_HYDRATION_WAIT_MS,
                signal: ctx.abortController.signal,
              },
            );
            return outcome !== "cancelled" && !ctx.browserWindow.isDestroyed();
          },
          adoptBackgroundProjects: (handoffs) => {
            // One job per window: the queue tracks one pending list per
            // window, so a second job would overwrite the first's intent.
            const byWindow = new Map<
              number,
              { owner: ProjectOwner; ids: string[] }
            >();
            for (const { projectId, backgroundProjectIds } of handoffs) {
              const owner = findOtherProjectOwner(
                windowRegistry,
                projectId,
                {},
              );
              if (!owner) continue;
              const entry = byWindow.get(owner.context.windowId) ?? {
                owner,
                ids: [],
              };
              entry.ids.push(
                ...backgroundProjectIds.filter((id) => !entry.ids.includes(id)),
              );
              byWindow.set(owner.context.windowId, entry);
            }
            for (const { owner, ids } of byWindow.values()) {
              queueWindowBackgroundProjects({
                windowId: owner.context.windowId,
                getManager: () => owner.context.services.projectViewManager,
                projectViewManager: owner.projectViewManager,
                windowRegistry,
                projectIds: ids,
              });
            }
          },
          readManifest: readOpenWindowsManifestSync,
          restoreCanopyWindow: reopenCanopyWindow,
          restoreLiveProjects: store.get("sessionRestore")?.enabled !== false,
          createWindow: createRestoredWindow,
          suppressSaves: suppressOpenWindowsSaves,
          resumeSaves: resumeOpenWindowsSaves,
          enableSaves: releaseLaunchSaves,
          onBackgroundWindowFailed,
          isProjectOwned,
          isShuttingDown: isAbandoned,
        });
      });
    }

    await startupRestore;
  }

  const appLifecycle = registerAppLifecycleHandlers({
    onCreateWindow: (request) =>
      initialWindowRequest
        ? initialWindowRequest.open(request)
        : createWindow().then(() => {}),
    getMainWindow,
    windowRegistry,
    onLastWindowClose: routeLastWindowCloseThroughQuit,
    keepsRunningWithoutWindows: () =>
      hostModeLaunch ||
      hostModeHandedOff ||
      isHostModeEnabled() ||
      dueScheduleLaunch ||
      isKeepingAgentsRunning(),
    isLaunchSettled: () => launchSettled,
    canOpenWindows: () => !headlessOzone,
    onHostModeRequested: isRemoteHostSupported()
      ? (commandLine) => {
          hostModeHandedOff = true;
          if (isHostModeEnableRequested(commandLine)) {
            hostModeEnableRequested = true;
            // A later enable that names no channel doesn't cancel one still waiting.
            setupUpdateChannel =
              requestedUpdateChannel(commandLine) ?? setupUpdateChannel;
          }
          // Before the remote runtime is up, its startup reads the flag instead.
          if (remoteHostsStarted) listenForHandedOffHostMode();
        }
      : undefined,
    onDueScheduleCheckRequested: () => {
      void import("./services/scheduledRuns/scheduledRunSchedulerLive.js")
        .then(({ checkDueSchedules }) => checkDueSchedules())
        .catch((error: unknown) => {
          console.error("[MAIN] Couldn't check due schedules:", error);
        });
    },
    scheduledRuns: {
      hasOpen: hasOpenScheduledRun,
      onClosed: onScheduledRunClosed,
      notified: whenScheduledRunNotificationsSent,
    },
  });

  setAttachedShellsProvider(
    () => getRemoteService("hostMode")?.getAttachedClients() ?? [],
  );

  const openWindowOnWorkspace = async (
    workspaceId: string,
  ): Promise<number | null> => {
    if (headlessOzone || !app.isReady()) return null;
    let windowId: number | null = null;
    const result = await createWindow(undefined, workspaceId, {
      onRegistered: (id) => {
        windowId = id;
      },
    });
    return result === "ok" ? windowId : null;
  };
  // A scheduled run's banner, clicked with no window on this machine (a
  // windowless Host, or macOS after the last window closed), opens one on the
  // run's project (#15988).
  setScheduledRunWindowOpener(openWindowOnWorkspace);
  // Go to pane from the Canopy window, for a run no window holds (#16337).
  setCanopyRunWindowOpener(openWindowOnWorkspace);

  // Remote Hosts' start at launch (#15888): as soon as the focused window is up
  // when restored windows need a host, otherwise once the restore has settled,
  // and never once a quit has begun.
  let remoteHostsLaunch: RemoteHostsLaunch | null = null;
  if (__DAINTREE_REMOTE_HOSTS__) {
    if (isEitherRemoteRoleSupported()) {
      remoteHostsLaunch = createRemoteHostsLaunch({
        isShuttingDown: () => getActiveShutdown() !== null,
        load: async () => {
          const remoteHosts = await import("./remote/boot.js");
          remoteHosts.setRemoteHostsWindowOpener(async (options) => {
            let id = -1;
            await createWindow(null, undefined, {
              onRegistered: (w) => {
                id = w;
                options?.onRegistered?.(w);
              },
            });
            return id;
          });
          return {
            start: async (halted) => {
              try {
                await remoteHosts.startRemoteHosts({
                  hostMode:
                    hostModeLaunch || hostModeHandedOff || isHostModeEnabled(),
                  halted,
                });
              } catch (error) {
                if (!(error instanceof remoteHosts.HostModeListenError))
                  throw error;
                console.error(
                  "[MAIN] Host mode couldn't start listening:",
                  error,
                );
                // A headless host is here only to listen: exiting lets its unit
                // restart it, where staying up would leave `systemctl start` a no-op.
                if (headlessOzone && hostModeLaunch) {
                  void (remoteHostsLaunch?.stop() ?? Promise.resolve()).finally(
                    () => app.exit(1),
                  );
                }
              }
            },
            stop: remoteHosts.stopRemoteHosts,
          };
        },
        onStarted: () => {
          // Set even when listening failed: a later handoff or the switch tries again.
          remoteHostsStarted = true;
          // A handoff that landed while the start was in flight, or setup's enable.
          if (hostModeHandedOff || hostModeEnableRequested)
            listenForHandedOffHostMode();
          // Windows that were on a host's project when the app quit go back there.
          void restoreRemoteWindows({
            isWindowWaiting: (windowId) => {
              const ctx = windowRegistry.getByWindowId(windowId);
              if (
                !ctx ||
                ctx.browserWindow.isDestroyed() ||
                getActiveShutdown() !== null
              ) {
                return false;
              }
              // A folder the person is opening there (or its git-init prompt) wins.
              if (hasPendingOpen(windowId)) return false;
              return (
                (ctx.services.projectViewManager?.getActiveProjectId() ??
                  null) === null
              );
            },
            canRestoreInBackground: (windowId) => {
              const ctx = windowRegistry.getByWindowId(windowId);
              const pvm = ctx?.services.projectViewManager;
              return (
                ctx !== undefined &&
                !ctx.browserWindow.isDestroyed() &&
                pvm !== undefined &&
                !pvm.disposed &&
                getActiveShutdown() === null
              );
            },
            viewOf: (windowId) => {
              const ctx = windowRegistry.getByWindowId(windowId);
              if (!ctx || ctx.browserWindow.isDestroyed()) return null;
              // A window on the picker has no project view: its UI is the
              // window's first view, as ProjectViewManager itself falls back to.
              const view =
                ctx.services.projectViewManager?.getActiveView() ??
                ctx.browserWindow.contentView.children[0];
              return view && "webContents" in view
                ? (view as WebContentsView).webContents
                : null;
            },
            onRestored: () => scheduleOpenWindowsSave(),
          });
        },
        dial: (hostId) => {
          getRemoteService("remoteHostsClient")?.connect({ hostId });
        },
        onError: (message, error) => console.error(`[MAIN] ${message}:`, error),
      });
    }
  }

  registerShutdownHandler({
    getPtyClient,
    setPtyClient: setPtyClientRef,
    getWorkspaceClient: getWorkspaceClientRef,
    getCleanupIpcHandlers,
    setCleanupIpcHandlers,
    getCleanupErrorHandlers,
    setCleanupErrorHandlers,
    getStopEventLoopLagMonitor,
    setStopEventLoopLagMonitor,
    getStopProcessMemoryMonitor,
    setStopProcessMemoryMonitor,
    getStopAppMetricsMonitor,
    setStopAppMetricsMonitor,
    getStopDiskSpaceMonitor,
    setStopDiskSpaceMonitor,
    windowRegistry,
    stopRemoteHosts: () => remoteHostsLaunch?.stop() ?? Promise.resolve(),
    keepAgentsRunning: () => {
      launchWindowsGeneration += 1;
      // Once the reopen has begun restoring the held set, only a clean restore
      // lets the hold go: one that fails partway must not replace the set.
      let reopening = false;
      keepAgentsRunningWithoutWindows({
        holdOpenWindows: holdOpenWindowsSaves,
        releaseOpenWindows: () => {
          if (!reopening) releaseOpenWindowsHold();
        },
        // The launch's own argv may name a folder it was opened on; reopening
        // brings back the windows just closed, not that folder.
        armReopen: () =>
          armLaunchWindowRequest(stripLaunchTargets(process.argv), {
            releaseHeldSaves: () => {
              if (owesSavesRelease) releaseLaunchSaves();
              releaseOpenWindowsHold();
            },
            afterKeepAgentsRunning: true,
            onOpen: () => {
              reopening = true;
            },
          }),
      });
    },
    canShowDialogs: () => !headlessOzone,
  });

  // Before whenReady so the eagerly created persist:daintree session is
  // recorded for Settings → Clear cache (#12562).
  startSessionCacheTracking();

  app.whenReady().then(async () => {
    try {
      // Self-start GPU/compositor tracing when the cold-start harness asked
      // for it (DAINTREE_PERF_TRACE=1). No-op for every normal run. Must run
      // first inside whenReady so the trace covers the full window-reveal
      // pipeline; the matching stop runs on `will-quit` below.
      await startPerformanceTraceIfEnabled();
      // Fire-and-forget the user-PATH refresh. Runs concurrently with the
      // rest of startup; the PtyClient creation site awaits it before
      // spawning the PTY host (#8625). Kicked off inside whenReady() so the
      // shell probe never spawns a child process pre-ready — that path leaks
      // zombies on macOS Finder-launched packaged builds.
      markPerformance(PERF_MARKS.EARLY_PATH_REFRESH_START);
      kickOffEarlyPathRefresh().finally(() => {
        markPerformance(PERF_MARKS.EARLY_PATH_REFRESH_COMPLETE);
      });
      setupPermissionLockdown();
      // Nothing opens the retired Portal sessions, so wiping their sign-ins
      // needn't hold startup (#17257). A smoke run skips it: it holds no
      // single-instance lock, so a running older build may still use them.
      if (!isSmokeTest) {
        void clearRetiredPortalPartitions()
          .then(({ cleared, failed }) => {
            if (cleared > 0 || failed > 0) {
              console.log(
                `[MAIN] Retired Portal sessions: ${cleared} cleared, ${failed} failed`,
              );
            }
          })
          .catch((error: unknown) => {
            console.warn(
              "[MAIN] Failed to clear retired Portal sessions:",
              error,
            );
          });
      }
      registerDeepLinkProtocolClient();
      registerAppProtocol(distPath, { allowDisplayCapture: isDemoMode });
      registerDaintreeFileProtocol();
      await setupHtmlPreviewSession();
      registerDaintreePdfProtocol();
      registerDaintreeMediaProtocol();
      // Register `plugin://` with a placeholder resolver that 404s every
      // request, keeping the heavy ~2900-line PluginService module off the
      // first-paint critical path (#10322). The handler must exist before
      // `createWindow()` so `registerProtocolsForSession` wires per-session
      // handlers; the deferred `plugin-service` task later calls
      // `setPluginDirResolver()` to point it at the real authority resolver and
      // drains queued `.dntr` paths via `activateOpenFileInstaller`. The
      // placeholder is unobservable because a renderer can only learn a
      // `plugin://` module URL from a plugin load, and every load awaits
      // `whenPluginDirResolverLive()` before minting one (#12996) — including a
      // background-restored project's, which reaches PluginService through
      // `notifyProjectPluginsOpened` without waiting on the deferred task. Keep
      // that gate: a 404 served here is permanent for that specifier in the
      // renderer's module map.
      registerPluginProtocol(() => undefined);
      // Wire the `daintree://` deep-link path (#9559): take over live macOS
      // `open-url` events and drain any cold-launch URL (queued `open-url` on
      // macOS, `process.argv` on Windows/Linux). Routed to the primary window
      // once it paints, where the Plugin Manager opens — installs still go
      // through the existing confirm/security gates, never silently.
      activateDeepLinkHandler(windowRegistry);
      setupWebviewCSP();
      const launchSignals = readLaunchSignals();
      const launchIntent = resolveLaunchIntent(launchSignals);
      const hostModeEnabled = isHostModeEnabled();
      hostModeLaunch =
        isRemoteHostSupported() &&
        resolveHostModeLaunch({
          argv: process.argv,
          hostModeEnabled,
          // Electron 44 removed the macOS 12 hidden-login-item signal.
          // Windowless launches use the existing --hidden flag.
          openedAsHidden: false,
        });
      // A launch that opens a folder starts on the picker, so the folder routing
      // fills that window instead of opening a second one beside the last-active
      // project (#12593).
      const fallbackProjectId = resolveRestoreFallbackProjectId(
        launchSignals,
        lastActiveProjectId,
      );

      // A recovery launch deliberately opens one window. It must not then
      // persist that as the window set, or safe mode would overwrite the user's
      // real fleet with the reduced one it opened to diagnose it (#11492). A
      // targeted launch is NOT read-only: opening one folder from the CLI or
      // Finder is a genuine one-window session the user asked for, so the
      // manifest should describe it.
      // A due-schedule launch that is also a Host launch starts as one.
      const windowsDeferred = dueScheduleLaunch && !hostModeLaunch;
      initOpenWindowsTracker({
        registry: windowRegistry,
        // A windowless Host launch never restored the fleet, so whatever
        // windows a remote session opens later must not replace it either. A
        // due-schedule launch holds it until its windows open.
        readOnly:
          launchIntent === "recovery" || hostModeLaunch || windowsDeferred,
        // The manifest has to see projects whose agents outlived their renderer
        // — LRU eviction destroys the view and leaves the PTYs running, so a
        // view-only capture drops exactly the long-running projects a relaunch
        // most needs back (#12320).
        liveWorkspaceIds: () =>
          getPtyClient()?.getLiveWorkspaceIds() ?? new Set<string>(),
      });

      if (hostModeLaunch || windowsDeferred) {
        // No window: the backend comes up on its own and windows attach as
        // clients later (a second launch opens one).
        console.log(
          hostModeLaunch
            ? "[MAIN] Host mode launch — starting without a window"
            : "[MAIN] Due-schedule launch — starting without a window",
        );
        if (windowsDeferred) {
          owesSavesRelease = true;
          armLaunchWindowRequest(process.argv, {
            releaseHeldSaves: releaseLaunchSaves,
          });
        }
        appLifecycle.onStartedWindowless();
        if ((await startHostRuntime({ windowRegistry })) === "exit-requested")
          return;
        ensurePowerMonitor();
        ensureFocusThrottle();
      } else {
        await openLaunchWindows(launchIntent, fallbackProjectId);
      }
      launchSettled = true;
      appLifecycle.onLaunchSettled();

      await remoteHostsLaunch?.start();
    } catch (error) {
      console.error("[MAIN] Startup failed:", error);
      // Startup crashes hard-exit without running before-quit, which means
      // markCleanExit() never fires and the CrashLoopGuard counts this as a
      // crash. That is correct — but without an on-disk trace the next
      // session has no way to diagnose the loop, since main-crash.log never
      // captures this path (it only logs from globalErrorHandlers). Wire it
      // here so a repeating startup failure leaves a stack behind.
      try {
        emergencyLogMainFatal("STARTUP_FAILED", error);
      } catch {
        // best-effort
      }
      app.exit(1);
    }
  });
}
