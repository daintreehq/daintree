import { BrowserWindow, session, webContents } from "electron";
import type { HandlerDependencies } from "../ipc/types.js";
import { sendToRenderer } from "../ipc/handlers.js";
import { broadcastToRemoteEndpoints, broadcastToRenderer } from "../ipc/utils.js";
import {
  clearPortHolderWebContentsIfCurrent,
  getAppWebContents,
  getProjectForWebContents,
  isCachedViewWebContents,
  setFallbackEligibleProjectsListener,
} from "./webContentsRegistry.js";
import { getFocusedPanelTracker } from "../services/FocusedPanelTracker.js";
import { distributePortsToView, releaseAllTerminalWorkerPorts } from "./portDistribution.js";
import { startFrozenViewProjectsPublisher } from "./frozenViewProjects.js";
import { startCachedViewProjectsPublisher } from "./cachedViewProjects.js";
import { PtyClient } from "../services/PtyClient.js";
import { startTerminalLifecycleObserver } from "../services/pty/TerminalLifecycleObserver.js";
import { startScheduledRunFacts } from "../services/scheduledRuns/index.js";
import type { MainProcessWatchdogClient } from "../services/MainProcessWatchdogClient.js";
import { CliAvailabilityService } from "../services/CliAvailabilityService.js";
import { AgentUpdateService } from "../services/AgentUpdateService.js";
import { AgentVersionService } from "../services/AgentVersionService.js";
import { AgentModelCatalogService } from "../services/AgentModelCatalogService.js";
import { EventBuffer } from "../services/EventBuffer.js";
import { CHANNELS } from "../ipc/channels.js";
import { store } from "../store.js";
import { createApplicationMenu, rebuildApplicationMenuIfStale } from "../menu.js";
import { onPluginToursChanged } from "../services/plugin/PluginTourRegistry.js";
import { onProjectPresenceChanged } from "./projectPresenceChanges.js";
import { ProjectSwitchService } from "../services/ProjectSwitchService.js";
import { notificationService } from "../services/NotificationService.js";
import { createNotificationProjectOpener } from "./notificationNavigation.js";
import { projectStore } from "../services/ProjectStore.js";
import { logInfo } from "../utils/logger.js";
import { SCROLLBACK_BACKGROUND } from "../../shared/config/scrollback.js";
import { reduceHiddenRendererScrollback } from "./rendererScrollbackReclaim.js";
import type { HostMemoryPauseSnapshot } from "../../shared/types/pty-host.js";
import { isDemoMode } from "../setup/environment.js";
import { isE2EMode } from "../setup/runtimeFlags.js";
import type { WindowContext, WindowRegistry } from "./WindowRegistry.js";
import { registerDeferredTask, finalizeDeferredRegistration } from "./deferredInitQueue.js";
import { toDisposable } from "../utils/lifecycle.js";
import {
  getCliAvailabilityServiceRef,
  setCliAvailabilityServiceRef,
  getPtyClient,
  setPtyClientRef,
  getAgentUpdateService,
  getAgentVersionService,
  setAgentUpdateService,
  setAgentVersionService,
  getAgentModelCatalogService,
  setAgentModelCatalogService,
  getWorkspaceClientRef,
} from "./serviceRefs.js";

// How long a completed CLI availability check stands in for the per-window
// re-check. Long enough to cover a burst of window opens and restores, short
// enough that a window opened much later still picks up newly installed CLIs.
const CLI_AVAILABILITY_REUSE_MS = 5 * 60 * 1000;

let pluginMenuInitSettled = false;

/**
 * A plugin tour change awaits a menu rebuild. App-wide rather than per window:
 * only the focused or elected window carries the rebuild out, and if that
 * window closes before its timer fires, the next window that qualifies must
 * still see that one is owed.
 */
let forcedMenuRebuildPending = false;

/** Test-only: forget that plugin init has settled and any owed menu rebuild. */
export function __resetPerWindowInitForTests(): void {
  pluginMenuInitSettled = false;
  forcedMenuRebuildPending = false;
}

/**
 * Deliver a host event on the `events:push` bus to every view attached over a
 * link. This machine's windows are reached by the callers' own loops, which
 * stay as they are; a remote view has no window here to loop over.
 */
function pushHostEventToRemoteViews(name: string, payload: unknown): void {
  broadcastToRemoteEndpoints(CHANNELS.EVENTS_PUSH, [{ name, payload }]);
}

/**
 * Whether `win` is the one window that carries out a forced menu rebuild while
 * no window is focused: the primary, being the window the menu shows
 * (`menuProjectIdFor` in menu.ts), or with no live primary the first live
 * window registered.
 */
function buildsUnfocusedMenu(
  win: BrowserWindow,
  windowRegistry: WindowRegistry | undefined
): boolean {
  if (!windowRegistry) return true;
  const primary = windowRegistry.getPrimary()?.browserWindow;
  if (primary && !primary.isDestroyed()) return primary === win;
  const first = windowRegistry.all().find((ctx) => !ctx.browserWindow.isDestroyed());
  return first?.browserWindow === win;
}

/**
 * Run the per-window initialization steps that happen on every
 * `setupWindowServices` call: the per-window CLI deferred task,
 * deferred-queue arming, NotificationService wire-up, first-window-only
 * critical-services boot (PtyClient), and per-window service
 * objects (EventBuffer, ProjectSwitchService, ctx.cleanup).
 *
 * Returns a partially-populated `HandlerDependencies` for the caller to extend
 * with `worktreeService`, `worktreePortBroker`, and `projectViewManager` once
 * the workspace client and ProjectViewManager are wired in the orchestrator.
 */
export async function initPerWindowServices(
  win: BrowserWindow,
  ctx: WindowContext,
  windowRegistry: WindowRegistry | undefined
): Promise<HandlerDependencies> {
  const cliAvailabilityService = ensureCliAvailabilityService();

  // Per-window deferred work. Menu is window-specific, so each window queues
  // its own CLI check + menu rebuild. Registered here (before any awaits that
  // could hang) so finalize below is guaranteed to run.
  const cliService = cliAvailabilityService;
  // A recent check, published before this window's initial menu build in
  // setupWindowServices, feeds that build; re-probing every agent CLI per
  // window would only re-confirm it. Captured now, before the build, and
  // reused only if it is still the published result when the task runs — so a
  // check or refresh landing in between still reaches the menu.
  const reusableAvailability = cliService.getFreshAvailability(CLI_AVAILABILITY_REUSE_MS);
  registerDeferredTask({
    name: `cli-availability-check:${win.id}`,
    run: async () => {
      // The last-window close leaves queued tasks to drain (#15562), so a
      // window can be gone before its own task starts.
      if (win.isDestroyed()) return;
      if (
        reusableAvailability &&
        cliService.getFreshAvailability(CLI_AVAILABILITY_REUSE_MS) === reusableAvailability
      ) {
        return;
      }
      try {
        const availability = await cliService.checkAvailability();
        console.log("[MAIN] CLI availability checked:", availability);
        if (!win.isDestroyed()) {
          createApplicationMenu(win, cliService);
        }
      } catch (err) {
        console.error("[MAIN] CliAvailabilityService initialization failed:", err);
      }
    },
  });

  // Native View/Help menus include plugin-contributed menu items via
  // `getPluginMenuItems()` at build time, but the initial `createApplicationMenu`
  // (now in setupWindowServices, after the renderer-load kick-off) runs before
  // any plugin's `activate()` has finished — so the first menu would
  // show none of them. Lazy-import `pluginService` to avoid the cyclic edge
  // (`PluginService` depends on services that may eventually reach window
  // code), then await init and rebuild once. Dynamic plugin load/unload does
  // not refresh the native menu — accepted limitation: the native app menu is
  // rebuilt once after init, not on every subsequent contribution change.
  // Once plugin init has settled, every later window's initial menu build
  // already sees the plugin items, so only windows opened before then queue it.
  if (!pluginMenuInitSettled) {
    registerDeferredTask({
      name: `plugin-menu-rebuild:${win.id}`,
      run: async () => {
        // Leaves `pluginMenuInitSettled` unset, so a replacement window opened
        // before plugin init settles still queues its own rebuild.
        if (win.isDestroyed()) return;
        try {
          const { pluginService } = await import("../services/PluginService.js");
          await pluginService.waitForCatalog();
          pluginMenuInitSettled = true;
          if (!win.isDestroyed()) {
            createApplicationMenu(win, cliService);
          }
        } catch (err) {
          console.error("[MAIN] Plugin menu rebuild failed:", err);
        }
      },
    });
  }

  // Plugin tours are listed in Help, and unlike other plugin menu items they
  // must leave it when their plugin is disabled or uninstalled (#12773), so the
  // menu is rebuilt when the tour set changes — which a per-project visibility
  // change also signals. Plugin menu items and tours are filtered by this
  // window's project too (#13765), so a project switch or a focus change may
  // call for a different menu; those rebuild only when it actually differs,
  // since a rebuild dismisses a menu the user has open. A window registering or
  // unregistering signals presence too, which is how the Window menu's list of
  // open windows (off macOS) gains or loses an item. Debounced: one plugin load
  // or unload can change the tour set several times in a tick.
  let pluginMenuRebuild: ReturnType<typeof setTimeout> | null = null;
  const schedulePluginMenuRebuild = (force: boolean): void => {
    if (force) forcedMenuRebuildPending = true;
    if (pluginMenuRebuild) return;
    pluginMenuRebuild = setTimeout(() => {
      pluginMenuRebuild = null;
      if (win.isDestroyed()) return;
      const forced = forcedMenuRebuildPending;
      // The menu is app-wide but built against one window's state; let the
      // focused window build it when there is one. A context check needs the
      // focused window outright: with none focused, every window would build
      // the menu for its own project in turn. A forced rebuild with none focused
      // still happens, but once, by the window the menu reflects.
      const focused = BrowserWindow.getFocusedWindow();
      if (focused ? focused !== win : !forced || !buildsUnfocusedMenu(win, windowRegistry)) return;
      if (forced) forcedMenuRebuildPending = false;
      try {
        if (forced) createApplicationMenu(win, cliService);
        else rebuildApplicationMenuIfStale(win, cliService);
      } catch (err) {
        console.error("[MAIN] Plugin menu rebuild failed:", err);
      }
    }, 50);
  };
  const unsubscribeTours = onPluginToursChanged(() => schedulePluginMenuRebuild(true));
  const unsubscribePresence = onProjectPresenceChanged(() => schedulePluginMenuRebuild(false));
  const onFocus = (): void => schedulePluginMenuRebuild(false);
  win.on("focus", onFocus);
  win.once("closed", () => {
    unsubscribeTours();
    unsubscribePresence();
    win.removeListener("focus", onFocus);
    if (pluginMenuRebuild) clearTimeout(pluginMenuRebuild);
  });

  // Arm the drain trigger immediately. All tasks for this window are now
  // registered; any subsequent `await` in setupWindowServices could hang
  // (PTY host, workspace loadProject, plugin init) and must not block the
  // deferred queue from becoming drainable. The renderer's first-interactive
  // IPC fires on the happy path; the 10s fallback drains on hang.
  finalizeDeferredRegistration();

  if (windowRegistry) {
    const getProject = (projectId: string) => projectStore.getProjectById(projectId);
    notificationService.initialize(
      windowRegistry,
      getProject,
      createNotificationProjectOpener(windowRegistry, getProject)
    );
    ctx.cleanup.add(toDisposable(() => notificationService.detachWindowListeners(win.id)));
  }
  console.log("[MAIN] NotificationService initialized");

  const ptyClient = ensureCriticalServices(windowRegistry);

  // Per-window services
  ctx.services.eventBuffer = new EventBuffer(1000);
  // EventBuffer.start() must run eagerly — it subscribes to the internal event
  // bus so early-boot events (migrations, PTY init, hydration) reach the
  // inspector. Deferring would drop those events.
  ctx.services.eventBuffer.start();
  // OS foreground for the plugin focus tracker (#13221). The window's own
  // focus/blur, because a child view's webContents doesn't reliably blur when
  // the window deactivates.
  const focusedPanelTracker = getFocusedPanelTracker();
  focusedPanelTracker.setSenderChecks({
    isFocused: (id) => {
      const wc = webContents.fromId(id);
      return wc !== undefined && !wc.isDestroyed() && wc.isFocused();
    },
    isActive: (id) => {
      const activeView = windowRegistry
        ?.getByWebContentsId(id)
        ?.services.projectViewManager?.getActiveView();
      if (activeView && !activeView.webContents.isDestroyed()) {
        return activeView.webContents.id === id;
      }
      return !isCachedViewWebContents(id);
    },
    workspaceOf: (id) => getProjectForWebContents(id),
  });
  const windowIdForFocus = win.id;
  const onWindowFocus = () => focusedPanelTracker.setFocusedWindow(windowIdForFocus);
  const onWindowBlur = () => focusedPanelTracker.blurWindow(windowIdForFocus);
  win.on("focus", onWindowFocus);
  win.on("blur", onWindowBlur);
  if (win.isFocused()) onWindowFocus();
  ctx.services.projectSwitchService = new ProjectSwitchService({
    mainWindow: win,
    ptyClient,
    eventBuffer: ctx.services.eventBuffer,
    cliAvailabilityService,
    agentVersionService: getAgentVersionService() ?? undefined,
    agentUpdateService: getAgentUpdateService() ?? undefined,
    isDemoMode,
    windowRegistry,
  } as HandlerDependencies);

  // Per-window cleanup: ports, eventBuffer
  ctx.cleanup.add(
    toDisposable(() => {
      if (!win.isDestroyed()) {
        win.removeListener("focus", onWindowFocus);
        win.removeListener("blur", onWindowBlur);
      }
      focusedPanelTracker.removeWindow(windowIdForFocus);
      // Paint-fabric surface views: release their pty-host connections first
      // (the broker disconnects each synthetic connection id), then tear down
      // the sibling WebContentsViews.
      if (ctx.services.surfacePortBroker) {
        try {
          ctx.services.surfacePortBroker.dispose();
        } catch (error) {
          console.error("[perWindowInit] SurfacePortBroker dispose failed:", error);
        }
        ctx.services.surfacePortBroker = undefined;
      }
      if (ctx.services.surfaceViewManager) {
        ctx.services.surfaceViewManager.dispose().catch((error) => {
          console.error("[perWindowInit] SurfaceViewManager dispose failed:", error);
        });
        ctx.services.surfaceViewManager = undefined;
      }
      // Notify PTY host to disconnect this window's port before closing it
      const pty = getPtyClient();
      if (pty) {
        pty.disconnectMessagePort(ctx.windowId);
      }
      releaseAllTerminalWorkerPorts(ctx, pty);
      if (ctx.services.activeRendererPort) {
        try {
          ctx.services.activeRendererPort.close();
        } catch {
          /* ignore */
        }
        ctx.services.activeRendererPort = undefined;
      }
      if (ctx.services.activePtyHostPort) {
        try {
          ctx.services.activePtyHostPort.close();
        } catch {
          /* ignore */
        }
        ctx.services.activePtyHostPort = undefined;
      }
      if (ctx.services.eventBuffer) {
        ctx.services.eventBuffer.stop();
        ctx.services.eventBuffer = undefined;
      }
      ctx.services.projectSwitchService = undefined;
      const ws = getWorkspaceClientRef();
      if (ws) {
        ws.unregisterWindow(win.id);
      }
    })
  );

  const handlerDeps: HandlerDependencies = {
    mainWindow: win,
    ptyClient,
    eventBuffer: ctx.services.eventBuffer,
    cliAvailabilityService,
    agentVersionService: getAgentVersionService() ?? undefined,
    agentUpdateService: getAgentUpdateService() ?? undefined,
    isDemoMode,
    windowRegistry,
  };

  handlerDeps.projectSwitchService = ctx.services.projectSwitchService;

  return handlerDeps;
}

function ensureCliAvailabilityService(): CliAvailabilityService {
  let cliAvailabilityService = getCliAvailabilityServiceRef();
  if (!cliAvailabilityService) {
    cliAvailabilityService = new CliAvailabilityService();
    setCliAvailabilityServiceRef(cliAvailabilityService);
  }
  return cliAvailabilityService;
}

/**
 * Construct the process-wide critical services once — the PtyClient (with its
 * host fork deferred) and the agent version/model/update services — for
 * whichever boot path gets here first: the first window's setup or the
 * windowless Host runtime. Later callers get the existing client.
 */
export function ensureCriticalServices(windowRegistry: WindowRegistry | undefined): PtyClient {
  const cliAvailabilityService = ensureCliAvailabilityService();
  const existing = getPtyClient();
  if (existing) return existing;
  console.log("[MAIN] Starting critical services...");

  // PtyClient is constructed with `deferStart` so the PTY host fork does NOT
  // happen here — `ensurePtyHostStarted()` (boot/hostServices.ts) triggers it,
  // after `startRendererLoad` on a windowed boot, awaiting the early PATH
  // refresh immediately before forking. That keeps the #8625 invariant (PATH
  // refresh → PTY fork, so node-pty inherits version-manager shims and
  // user-local bin dirs in packaged builds) while no longer gating the first
  // renderer load on the refresh (#8827). Constructing the client here keeps
  // a live `ptyClient` reference available to IPC handlers at registration
  // time — only the host fork is deferred, not the client object. The
  // main-process watchdog starts alongside the fork: its ordering invariant is
  // watchdog-before-ptyClient.start(), not watchdog-before-renderer-load.

  const ptyClient = new PtyClient({
    healthCheckIntervalMs: 5000,
    showCrashDialog: false,
    // Defer the host fork to ensurePtyHostStarted (#8827) — see the comment
    // above. The client object is live now; the fork waits on the PATH
    // refresh after startRendererLoad.
    deferStart: true,
  });
  setPtyClientRef(ptyClient);
  // Main-lifetime, like the client: every spawn from here on is observed, so a
  // plugin's terminal-lifecycle feed (#13814) can attribute each terminal's
  // exit, trash and restore to the project it launched in.
  startTerminalLifecycleObserver(ptyClient);
  // Before any spawn, so a scheduled run that exits within milliseconds of
  // spawning still has its exit recorded (#15976).
  startScheduledRunFacts(ptyClient);
  // The host's memory-leak policy decides restarts itself, with or without a
  // view on the project (#14703).
  void import("../services/memoryLeakAutoRestartLive.js")
    .then(({ startMemoryLeakAutoRestart }) => startMemoryLeakAutoRestart(ptyClient))
    .catch((err: unknown) => console.warn("[MAIN] Memory-leak auto-restart failed to start:", err));

  // Keep the host's fallback-eligible project set current (#12557). The
  // registry spans every window, and `ptyClient` is a process-wide singleton,
  // so this is installed once beside its construction rather than per window.
  // Fires immediately with the current set, which is empty this early — the
  // real value arrives as views register and broker their ports.
  setFallbackEligibleProjectsListener((projectIds) => {
    ptyClient?.setFallbackEligibleProjects(projectIds);
  });
  // Likewise the projects whose views are all frozen (#17038), so the host
  // stops copying output a hidden project's views could not read.
  startFrozenViewProjectsPublisher((projectIds) => {
    ptyClient?.setFrozenViewProjects(projectIds);
    // E2E: the set the host was last told, so the reveal-correctness spec
    // knows when a cached project's output starts being skipped.
    if (isE2EMode) {
      (globalThis as Record<string, unknown>).__daintreeFrozenViewProjectIds = projectIds;
    }
  });
  // And the projects whose views are all cached (#18365), which the host
  // stops copying plain terminals' output to while no window shows them.
  startCachedViewProjectsPublisher((projectIds) => {
    ptyClient?.setCachedViewProjects(projectIds);
  });

  // A window whose port the host tore down has no reachable view any more,
  // so the record is cleared to re-open the IPC fallback for it. Identity-
  // guarded: a "port-replace" teardown is processed by the host only after
  // Main has already registered the replacement holder, so clearing blindly
  // would wipe the live record and leave the window permanently holderless —
  // every chunk of its project then taking a fallback nobody acks.
  ptyClient.on("port-disconnected", (windowId, _reason, holderWebContentsId) => {
    clearPortHolderWebContentsIfCurrent(windowId, holderWebContentsId);
  });

  const versionSvc = new AgentVersionService(cliAvailabilityService);
  setAgentVersionService(versionSvc);

  // One for the process: its queue and its checks are shared by every window.
  if (!getAgentUpdateService()) {
    const updateSvc = new AgentUpdateService({
      getCli: getCliAvailabilityServiceRef,
      getVersions: getAgentVersionService,
      getPty: getPtyClient,
      readSettings: () => store.get("agentUpdateSettings"),
      saveLastAutoCheck: (at) =>
        store.set("agentUpdateSettings", {
          ...store.get("agentUpdateSettings"),
          lastAutoCheck: at,
        }),
      onChanged: () => broadcastToRenderer(CHANNELS.AGENT_UPDATES_CHANGED),
    });
    setAgentUpdateService(updateSvc);
    // An E2E run must not ask real CLIs and registries behind its back.
    if (!isE2EMode) updateSvc.start();
  }

  if (!getAgentModelCatalogService()) {
    const modelCatalogSvc = new AgentModelCatalogService({
      getCliDetail: async (agentId) =>
        (await cliAvailabilityService.getSettledDetails())?.[agentId],
      // Looked up per call: each window replaces the version service, and this
      // one outlives the window that built it.
      getCliVersion: async (agentId, command) =>
        (await getAgentVersionService()?.readVersionAt(agentId, command)) ?? null,
    });
    setAgentModelCatalogService(modelCatalogSvc);
    // Warm the cache in the background so the first renderer request hits
    // populated data. Errors are already silenced inside getCatalog().
    void modelCatalogSvc.getCatalog().catch(() => {
      /* swallow — surfaced via console.warn inside the service */
    });
  }

  let lastCrashDetails: {
    crashType: string;
    code: number | null;
    signal: string | null;
    timestamp: number;
  } | null = null;

  ptyClient.on("host-crash-details", (details) => {
    console.error(`[MAIN] Pty Host crashed:`, details);
    lastCrashDetails = {
      crashType: details.crashType,
      code: details.code,
      signal: details.signal,
      timestamp: details.timestamp,
    };
    pushHostEventToRemoteViews("terminal:backend-recovering", {
      crashType: details.crashType,
      code: details.code,
      signal: details.signal,
      timestamp: details.timestamp,
    });
    if (windowRegistry) {
      for (const wCtx of windowRegistry.all()) {
        const w = wCtx.browserWindow;
        // Through the helper so a window attached to a remote host never
        // shows this machine's PTY recovery as its own.
        if (!w.isDestroyed()) {
          sendToRenderer(w, CHANNELS.EVENTS_PUSH, {
            name: "terminal:backend-recovering",
            payload: {
              crashType: details.crashType,
              code: details.code,
              signal: details.signal,
              timestamp: details.timestamp,
            },
          });
        }
      }
    }
  });
  ptyClient.on("host-crash", (code) => {
    console.error(`[MAIN] Pty Host crashed with code ${code} (max restarts exceeded)`);
    const payload = lastCrashDetails ?? {
      crashType: "UNKNOWN_CRASH",
      code,
      signal: null,
      timestamp: Date.now(),
    };
    lastCrashDetails = null;
    pushHostEventToRemoteViews("terminal:backend-crashed", payload);
    if (windowRegistry) {
      for (const wCtx of windowRegistry.all()) {
        const w = wCtx.browserWindow;
        if (!w.isDestroyed()) {
          sendToRenderer(w, CHANNELS.EVENTS_PUSH, { name: "terminal:backend-crashed", payload });
        }
      }
    }
  });
  ptyClient.on("host-memory-warning", (payload) => {
    if (payload.isWarning) {
      logInfo("pty-host-memory-warning", {
        utilizationPercent: payload.utilizationPercent,
        heapMb: payload.heapMb,
        externalMb: payload.externalMb,
        workerHeapMb: payload.workerHeapMb,
        workerExternalMb: payload.workerExternalMb,
      });
    } else {
      logInfo("pty-host-memory-warning-cleared", {
        utilizationPercent: payload.utilizationPercent,
        heapMb: payload.heapMb,
        externalMb: payload.externalMb,
        workerHeapMb: payload.workerHeapMb,
        workerExternalMb: payload.workerExternalMb,
      });
    }
    // Broadcast to all windows so renderer can surface the warning
    if (windowRegistry) {
      for (const wCtx of windowRegistry.all()) {
        const w = wCtx.browserWindow;
        if (!w.isDestroyed()) {
          try {
            sendToRenderer(w, CHANNELS.EVENTS_PUSH, {
              name: "window:memory-warning",
              payload: {
                isWarning: payload.isWarning,
                utilizationPercent: payload.utilizationPercent,
                heapMb: payload.heapMb,
                externalMb: payload.externalMb,
              },
            });
          } catch {
            /* non-critical */
          }
        }
      }
    }
  });
  ptyClient.on("host-throttled", (payload) => {
    if (!payload.isThrottled) {
      logInfo("pty-host-resumed", { duration: payload.duration });
      return;
    }
    logInfo("pty-host-throttled", { reason: payload.reason });
    try {
      session.defaultSession.clearCache().catch(() => {});
    } catch {
      /* non-critical */
    }
    // Broadcast to all windows
    if (windowRegistry) {
      for (const wCtx of windowRegistry.all()) {
        const w = wCtx.browserWindow;
        if (!w.isDestroyed()) {
          try {
            sendToRenderer(w, CHANNELS.EVENTS_PUSH, {
              name: "window:reclaim-memory",
              payload: { reason: "pty-host-pressure" },
            });
          } catch {
            /* non-critical */
          }
        }
      }
    }
    // Scope "all": the host only throttles after the governor has paused
    // every PTY, and at critical utilization it skips its own pre-pause trim
    // to pause immediately — so this is the last buffer reclaim available,
    // and sparing the active agents holding the memory would leave nothing
    // to reclaim (#10948). Fire-and-forget: unlike tier 1 this path makes no
    // escalation decision, so the counts have no consumer here. `.catch()`
    // rather than try/catch — trimState is async, so a rejection would
    // escape the block.
    void ptyClient!.trimState(SCROLLBACK_BACKGROUND, "all").catch(() => {
      /* non-critical */
    });
    // The renderer's copy of the same terminals is the larger one. Its guards
    // still hold here: the host's "all" scope is no licence to drop history
    // the user is reading.
    if (windowRegistry) {
      reduceHiddenRendererScrollback(windowRegistry.all().map((wCtx) => wCtx.browserWindow));
    }
  });
  // The memory pause reaches the UI once, app-wide, never per pane (#12375).
  // Sent on every change, the release included, to each window's active view;
  // a cached view pulls the snapshot when it's revealed.
  ptyClient.on("host-memory-pause-changed", (snapshot: HostMemoryPauseSnapshot) => {
    pushHostEventToRemoteViews("terminal:host-memory-pause", snapshot);
    if (!windowRegistry) return;
    for (const wCtx of windowRegistry.all()) {
      const w = wCtx.browserWindow;
      if (w.isDestroyed()) continue;
      try {
        sendToRenderer(w, CHANNELS.EVENTS_PUSH, {
          name: "terminal:host-memory-pause",
          payload: snapshot,
        });
      } catch {
        /* non-critical */
      }
    }
  });
  ptyClient.setPortRefreshCallback((windowId) => {
    // Called with no windowId on a full host restart (refresh every window)
    // and with one when the PTY fabric restarts or reroutes a single
    // window's shard — refreshing only that window keeps a shard-local
    // recovery from re-handshaking every healthy window's terminal stream.
    console.log(
      windowId === undefined
        ? "[MAIN] Pty Host restarted, refreshing ports..."
        : `[MAIN] Pty Host shard changed for window ${windowId}, refreshing its port...`
    );
    // Refresh ports for the targeted windows — target the active view
    if (windowRegistry) {
      for (const wCtx of windowRegistry.all()) {
        if (windowId !== undefined && wCtx.windowId !== windowId) continue;
        // One window's failure must not abort the refresh for the rest —
        // the caller (respawnPendingForShard) still has respawn replay,
        // data-mirror re-enable, and global config replay to run.
        try {
          if (!wCtx.browserWindow.isDestroyed()) {
            const wc = getAppWebContents(wCtx.browserWindow);
            if (!wc.isDestroyed()) {
              distributePortsToView(wCtx.browserWindow, wCtx, wc, ptyClient);
              sendToRenderer(wCtx.browserWindow, CHANNELS.EVENTS_PUSH, {
                name: "terminal:backend-ready",
                payload: undefined,
              });
            }
          }
        } catch (error) {
          console.error(`[MAIN] Failed to refresh PTY port for window ${wCtx.windowId}:`, error);
        }
      }
    }
  });
  return ptyClient;
}

/**
 * Register the broadcast listener that turns a watchdog cap-hit into a
 * `watchdog:disabled` push to every renderer. The watchdog client is Electron-
 * agnostic and has no reference to the window registry; this helper is the
 * single seam that bridges them. Called both at first-window startup (the
 * watchdog start block in windowServices.ts, before ptyClient.start())
 * and from the `watchdog:restart` IPC handler after a manual restart, so a
 * second cap-hit cycle reaches the renderer instead of dying silently.
 */
export function wireWatchdogDisabledBroadcast(
  client: MainProcessWatchdogClient,
  windowRegistry: WindowRegistry | undefined
): void {
  client.onDisabled((payload) => {
    pushHostEventToRemoteViews("watchdog:disabled", payload);
    if (!windowRegistry) return;
    for (const wCtx of windowRegistry.all()) {
      const w = wCtx.browserWindow;
      if (w.isDestroyed()) continue;
      sendToRenderer(w, CHANNELS.EVENTS_PUSH, { name: "watchdog:disabled", payload });
    }
  });
}
