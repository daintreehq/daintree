// eager-import-allow: reads persisted app state via store.get synchronously in the IPC handler
import os from "os";
import { app } from "electron";
import { CHANNELS } from "../../channels.js";
import { store, type StoreSchema, consumePendingSettingsRecovery } from "../../../store.js";
import { readCanopyMode } from "../../../services/canopy/canopyMode.js";
import { readAgentDefaults } from "../../../services/agentDefaults.js";
import { readAgentToolbarPinsSnapshot } from "../../../services/agentToolbarPins.js";
import { projectStore } from "../../../services/ProjectStore.js";
import {
  mayWriteProjectState,
  peekDriveLeaseService,
} from "../../../services/DriveLeaseService.js";
import { APP_STATE_FIELD_OWNERSHIP } from "../../../storeOwnership.js";
import type { PanelGridConfig } from "../../../../shared/types/config.js";
import { AppStateTerminalEntrySchema, filterValidTerminalEntries } from "../../../schemas/ipc.js";
import { filterRestorableTerminalSnapshots } from "../../../services/projectStateRestore.js";
import { getCrashRecoveryService } from "../../../services/CrashRecoveryService.js";
import {
  applyHostEndHold,
  holdTerminalsForHostEnds,
} from "../../../services/hostEndRestoreHold.js";
import {
  captureProjectLayoutSeed,
  getProjectLayoutSeed,
} from "../../../services/plugin/projectLayoutSeeds.js";
import { relaunchApp } from "../../../lifecycle/appRelaunch.js";
import { endStartupTracking, startupStepper } from "../../startupInvokeTracker.js";
import { getDatabaseMaintenanceService } from "../../../services/DatabaseMaintenanceService.js";
import { noteDatabaseNoticeRendererReady } from "../../../services/databaseBackupNotice.js";
import { USAGE_WINDOW_MS, MAX_USES_PER_ENTRY } from "../../../../shared/utils/actionUsage.js";

export const CRASH_CRITICAL_FIELDS = new Set([
  "terminals",
  "panelGridConfig",
  "focusMode",
  "focusPanelState",
  "activeWorktreeId",
  "recipes",
  "mruList",
  "actionMruList",
  "actionPinnedIds",
  "actionHiddenIds",
  "developerMode",
  "fleetScopeMode",
]);

import {
  getGpuFeatureStatus,
  getWebGLFeatureStatus,
  isWebGLHardwareAccelerated,
  whenGpuReported,
} from "../../../utils/gpuDetection.js";
import { isRunningUnderRosetta } from "../../../utils/rosettaDetection.js";

// Long enough for a cold GPU process (it reports ~300 ms after start), short
// enough that a GPU that never reports doesn't hold the first window back.
const GPU_REPORT_WAIT_MS = 1_500;
import {
  isGpuDisabledByFlag,
  isGpuAngleFallbackApplied,
} from "../../../services/GpuCrashMonitorService.js";
import { readGpuDisabledFlagData } from "../../../services/gpuDisabledFlag.js";
import { peekDecisionsModule } from "../../../window/serviceRefs.js";
import { getCrashLoopGuard } from "../../../services/CrashLoopGuardService.js";
import { getPanelSuspectLedger } from "../../../services/PanelSuspectLedgerService.js";
import { inferKind } from "../../../../shared/utils/inferPanelKind.js";
import { broadcastToRenderer, typedHandle, typedHandleWithContext } from "../../utils.js";
import { signalFirstInteractive } from "../../../window/deferredInitQueue.js";
import { releaseReloadNotice } from "../../../window/rendererReloadNotice.js";
import {
  noteRendererBooting,
  noteRendererFirstInteractive,
} from "../../../window/rendererReadiness.js";
import { markPerformance } from "../../../utils/performance.js";
import { PERF_MARKS } from "../../../../shared/perf/marks.js";
import { readHydrateTerminalConfig } from "../../../services/AppHydrationService.js";
import { consumePrefetchedHydrateResult } from "../../../services/prefetchHydrateCache.js";
import { getWindowForWebContents } from "../../../window/webContentsRegistry.js";
import { isProjectlessAppView } from "../../../window/projectlessViews.js";
import { notifyAppViewPainted } from "../../../setup/deepLinkInstall.js";
import { resolveScopedProjectForIpcContext } from "../../projectContext.js";
import { getValidatedOverrides } from "../keybinding.js";
import { loadSanitizedUserAgentRegistry } from "../../../services/UserAgentRegistryService.js";
import type { Project } from "../../../types/index.js";
import type { HandlerDependencies, IpcContext } from "../../types.js";
import type { BootResult, HydrateResult } from "../../../../shared/types/ipc/app.js";

type HostPlatformFields = Required<
  Pick<HydrateResult, "hostPlatform" | "hostHomeDir" | "hostTmpDir">
>;

/** This machine, as the host of whatever the view shows. */
export function readHostPlatformFields(): HostPlatformFields {
  const platform = process.platform;
  return {
    hostPlatform:
      platform === "darwin" || platform === "win32" || platform === "linux" ? platform : "linux",
    hostHomeDir: os.homedir(),
    hostTmpDir: os.tmpdir(),
  };
}

/** Hydrate fields that describe the machine the window is drawn on, never the host. */
export type ShellHydrateFields = Pick<
  HydrateResult,
  | "gpuWebGLHardware"
  | "gpuHardwareAccelerationDisabled"
  | "gpuDisabledReason"
  | "gpuAngleFallbackActive"
  | "safeMode"
  | "isWindowsStore"
  | "runningUnderRosetta"
  | "rosettaWarningDismissed"
  | "crashCount"
  | "lastCrashAt"
  | "settingsRecovery"
  | "databaseRecovery"
  | "crashLoopStateRecovery"
  | "systemTmpDir"
  | "keybindingOverrides"
  | "agentToolbarPins"
>;

/**
 * The Shell half of a hydrate. `consumeOneShots: false` leaves the settings
 * and database recovery notices for this machine's own windows: a hydrate
 * answered for a remote Shell must not swallow them.
 */
export function readShellHydrateFields(options: { consumeOneShots: boolean }): ShellHydrateFields {
  const webglStatus = getWebGLFeatureStatus(getGpuFeatureStatus());
  const gpuWebGLHardware = isWebGLHardwareAccelerated(webglStatus);
  if (!gpuWebGLHardware) {
    console.warn(
      `[AppHydrate] Software-only WebGL detected (status: ${webglStatus}). WebGL terminal renderer will be disabled.`
    );
  }
  const guard = getCrashLoopGuard();
  const inSafeMode = guard.isSafeMode();
  const userData = app.getPath("userData");
  return {
    gpuWebGLHardware,
    gpuHardwareAccelerationDisabled: isGpuDisabledByFlag(userData),
    gpuDisabledReason: readGpuDisabledFlagData(userData)?.reason ?? null,
    gpuAngleFallbackActive: isGpuAngleFallbackApplied(userData),
    safeMode: inSafeMode,
    isWindowsStore: (process as NodeJS.Process & { windowsStore?: boolean }).windowsStore === true,
    runningUnderRosetta: isRunningUnderRosetta(),
    rosettaWarningDismissed: store.get("rosettaWarningDismissed") === true,
    crashCount: guard.getCrashCount(),
    lastCrashAt: guard.getLastCrashTimestamp(),
    settingsRecovery: options.consumeOneShots ? consumePendingSettingsRecovery() : null,
    databaseRecovery: options.consumeOneShots
      ? getDatabaseMaintenanceService().consumeRecovery()
      : null,
    // Surface the crash-loop quarantine only when safe mode is also active —
    // a silent reset on the happy path would be more noise than signal.
    crashLoopStateRecovery:
      inSafeMode && guard.getQuarantinedStatePath()
        ? { quarantinedPath: guard.getQuarantinedStatePath()! }
        : null,
    // Folded into the payload so the renderer skips a standalone
    // `system:get-tmp-dir` round-trip on boot (matches `handleSystemGetTmpDir`).
    systemTmpDir: os.tmpdir(),
    keybindingOverrides: getValidatedOverrides(),
    agentToolbarPins: readAgentToolbarPinsSnapshot(),
  };
}

/**
 * Batched cold-start boot payload. Collapses what was three separate renderer
 * round-trips (`crash-recovery:get-pending`, `crash-recovery:get-config`,
 * `app:hydrate`) into one. The destructive one-shot consumers
 * (`consumePanelFilter`, `consumePendingSettingsRecovery`, `consumeRecovery`)
 * and the prefetch fast path stay in the hydrate — boot appends this
 * machine's crash gate fields onto its result.
 */
export function composeBootResult(hydrate: HydrateResult): BootResult {
  const crashService = getCrashRecoveryService();
  const guard = getCrashLoopGuard();
  // Mirror crash-recovery:get-pending: suppress in safe mode and inject the
  // live crash count so the renderer's auto-restore heuristic matches the
  // standalone path.
  let crashPending: import("../../../../shared/types/ipc/crashRecovery.js").PendingCrash | null;
  if (guard.isSafeMode()) {
    crashPending = null;
  } else {
    const pending = crashService.getPendingCrash();
    crashPending = pending ? { ...pending, crashCount: guard.getCrashCount() } : null;
  }
  // Ride-along app theme: only when the stored config is already in its
  // fully-migrated shape. First-run defaulting and legacy customSchemes
  // migration stay in the `app-theme:get` handler, which the renderer falls
  // back to whenever this field is undefined.
  const rawAppTheme = store.get("appTheme");
  const appTheme =
    rawAppTheme &&
    typeof rawAppTheme === "object" &&
    !Array.isArray(rawAppTheme) &&
    typeof rawAppTheme.colorSchemeId === "string" &&
    rawAppTheme.colorSchemeId &&
    typeof (rawAppTheme.customSchemes as unknown) !== "string"
      ? (rawAppTheme as import("../../../../shared/types/appTheme.js").AppThemeConfig)
      : undefined;
  // `useAppBootstrap` throws this whole payload away and re-runs `app:hydrate`
  // once the crash gate resolves (`hadPendingCrash ? null : bootResult`), so a
  // destructive one-shot consumed above would never reach the user. An unclean
  // exit is also exactly how the database gets corrupted — hand the recovery
  // back so the live hydrate that follows delivers it.
  const droppedRecovery = crashPending !== null ? hydrate.databaseRecovery : null;
  if (droppedRecovery) {
    getDatabaseMaintenanceService().restoreRecovery(droppedRecovery);
  }

  return {
    ...hydrate,
    databaseRecovery: droppedRecovery ? null : hydrate.databaseRecovery,
    crashPending,
    crashConfig: crashService.getConfig(),
    appTheme,
  };
}

interface HydrationWorkspace {
  project: Project | null;
  /**
   * Owner of the per-workspace state directory. Equals `project.id` for a real
   * project, and is the scratch's own id in a scratch view, where `project` is
   * null because scratches deliberately have no Project row (#11484).
   */
  workspaceId: string | null;
}

/**
 * A local view's write mixes this screen's own fields (sidebar and panel
 * sizes, palette habits) with the project's host-owned ones (layout, terminal
 * list, active worktree), so the dispatcher lets it through whole. While
 * another screen drives the view's project, only the device fields land; the
 * host-owned ones are the driver's. With no lease service running, as for
 * anyone who never turned on Host mode, everything lands as before.
 */
function withoutUndrivenHostFields(
  ctx: IpcContext,
  incoming: object,
  resolveWorkspaceId: () => string | null
): object {
  if (peekDriveLeaseService() === null) return incoming;
  // A view that writes before its binding lands still writes a workspace's
  // fields: the same one its MRU write below resolves to.
  const projectId = ctx.projectId ?? resolveWorkspaceId();
  if (projectId && mayWriteProjectState(projectId, () => ctx.endpoint)) return incoming;
  const ownership: Readonly<Record<string, string>> = APP_STATE_FIELD_OWNERSHIP;
  return Object.fromEntries(
    Object.entries(incoming).filter(
      ([field]) => Object.hasOwn(ownership, field) && ownership[field] === "device"
    )
  );
}

/** Whether `projectId` has yet to have its first-open layout seed decided (#13782). */
/**
 * Give back the plugin launch records an earlier run left for the panes this
 * hydrate restores (#16240). The ledger lives with the plugin host, off the
 * startup graph, so it loads only once a record exists for it to restore.
 */
function admitRestoredPluginLaunchesFor(
  terminals: ReadonlyArray<{ id?: unknown; launchedByPluginId?: unknown }>
): void {
  if (terminals.length === 0) return;
  const stored = store.get("pluginLaunchedAgents");
  if (stored === null || typeof stored !== "object" || Object.keys(stored).length === 0) return;
  const panes = terminals.map(({ id, launchedByPluginId }) => ({ id, launchedByPluginId }));
  void import("../../../services/plugin/pluginLaunchStore.js")
    .then(({ admitRestoredPluginLaunchesFromStore }) => admitRestoredPluginLaunchesFromStore(panes))
    .catch((error: unknown) => {
      console.error("[AppHydrate] Failed to restore plugin launch records:", error);
    });
}

/**
 * Give back what an Assistant's conversation launched before a restart
 * (#16845), for the panes this hydrate restores in its own workspace. The
 * records live with the MCP server, off the startup graph, so they load only
 * once one exists for it to restore.
 */
function admitRestoredAssistantPanesFor(
  workspaceId: string | null | undefined,
  terminals: ReadonlyArray<{ id?: unknown; spawnedBy?: unknown }>
): void {
  if (!workspaceId || terminals.length === 0) return;
  const kept = store.get("assistantPaneCreations");
  if (kept === null || typeof kept !== "object" || Object.keys(kept).length === 0) return;
  const panes = terminals.flatMap(({ id, spawnedBy }) =>
    typeof id === "string" ? [{ id, spawnedBy }] : []
  );
  if (panes.length === 0) return;
  void import("../../../services/mcp-server/assistantPaneCreationStore.js")
    .then(({ admitRestoredAssistantPanesFromStore }) =>
      admitRestoredAssistantPanesFromStore(workspaceId, panes)
    )
    .catch((error: unknown) => {
      console.error("[AppHydrate] Failed to restore Assistant pane records:", error);
    });
}

function isLayoutSeedUndecided(projectId: string): boolean {
  try {
    return getProjectLayoutSeed(projectId) === null;
  } catch (error) {
    // Unreadable: nothing can be recorded either, so there is nothing for the
    // full path to do that the cache would skip.
    console.warn("[AppHydrate] Failed to read the project's layout seed:", error);
    return false;
  }
}

function recordLayoutSeed(projectId: string, firstOpen: boolean): void {
  try {
    captureProjectLayoutSeed(projectId, firstOpen);
  } catch (error) {
    // Hydration goes on; the project simply never gets a seed.
    console.warn("[AppHydrate] Failed to record the project's layout seed:", error);
  }
}

export function registerAppStateHandlers(deps?: HandlerDependencies): () => void {
  const handlers: Array<() => void> = [];

  const resolveWorkspaceForHydration = (ctx?: IpcContext): HydrationWorkspace => {
    if (ctx) {
      const scoped = resolveScopedProjectForIpcContext(ctx, deps);
      if (scoped) return { project: scoped.project, workspaceId: scoped.workspaceId };
    }

    const project = projectStore.getCurrentProject();
    return { project, workspaceId: project?.id ?? null };
  };

  const handleAppHydrate = async (ctx?: IpcContext) => {
    // The GPU half of the answer is kept by the view for its lifetime; read
    // before the GPU process reports it is the provisional all-disabled status.
    // Only the first few hundred milliseconds of a session ever wait here.
    // Each awaited step is labelled for the stuck card's report (#16401).
    const step = startupStepper(ctx?.webContentsId);
    step("gpu-report");
    await whenGpuReported(GPU_REPORT_WAIT_MS);
    const { project: currentProject, workspaceId } = resolveWorkspaceForHydration(ctx);
    // Before any read of the saved panes, the prefetch cache included: agents an
    // unclean end cut short come back held, whichever screen restores them.
    step("host-end-hold");
    const hostEnds = await applyHostEndHold(workspaceId);
    // A remote Shell merges only this machine's host half of the answer, so
    // nothing addressed to this machine's own windows may be consumed for it.
    const forRemoteShell = ctx?.endpoint?.kind === "remote-view";
    // Nor for a view that holds no project: it has nowhere to show any of them,
    // and the project window that does would never hear.
    const leavesOneShots =
      forRemoteShell || (ctx !== undefined && isProjectlessAppView(ctx.webContentsId));

    // Until the legacy global record has an owner, the prefetch cache cannot
    // stand in for this handler: `buildSwitchHydrateResult` performs no writes,
    // so it neither claims the record nor runs the terminal migration. Serving
    // its payload here would let the rightful heir boot without ever claiming,
    // and the next brand-new project would claim and inherit instead (#11651).
    // Read before the fast path so the check is available to it; this asks for
    // one scalar rather than the whole `appState` object, though electron-store
    // may still reparse `config.json` if an intervening write invalidated its
    // snapshot.
    const storedOwnerId = store.get("legacyWorkspaceStateOwnerId");
    const persistedLegacyOwnerId =
      typeof storedOwnerId === "string" && storedOwnerId ? storedOwnerId : undefined;

    // The crash panel filter is a one-shot whose ids come from the snapshot's
    // global panel list, so only the workspace that owns that record can act on
    // it. Consuming it from a workspace that will discard it anyway would leave
    // the owner's next hydrate with nothing and silently restore the panels the
    // user just deselected — so peek first and only take it when usable.
    // "Is, or is about to become, the owner" — an unclaimed record counts,
    // because a real project reaching this point claims it a few lines below,
    // and that first post-upgrade boot is exactly when a crash filter is most
    // likely to be waiting.
    const crashService = getCrashRecoveryService();
    const canUseCrashPanelFilter =
      !leavesOneShots &&
      (!workspaceId ||
        (currentProject !== null &&
          (persistedLegacyOwnerId === undefined || persistedLegacyOwnerId === workspaceId)));
    const panelFilter = canUseCrashPanelFilter ? crashService.consumePanelFilter() : null;
    const crashPanelFilterWithheld =
      !canUseCrashPanelFilter && crashService.hasPendingPanelFilter();

    // Hover-prefetch fast path: when a project switcher hover (or any other
    // pre-populated path) has primed the cache for this project, short-circuit
    // the disk read. Only safe when there's no in-flight crash recovery filter
    // and we aren't booting in safe mode — those scenarios layer constraints
    // (`panelFilter`, dropped terminals) that the prefetch built without. A
    // filter withheld for another workspace counts too: this boot is still part
    // of a crash recovery, so the cached payload is just as unusable.
    // consumePrefetchedHydrateResult is destructive (return-and-delete), so the
    // cache is only probed when the result is actually usable.
    const cacheGuard = getCrashLoopGuard();
    const cacheInSafeMode = cacheGuard.isSafeMode();
    // A project's first hydrate here decides its layout seed (#13782) from the
    // state read this fast path skips, so the cache cannot stand in for that
    // hydrate either. Once per project, ever.
    const layoutSeedUndecided =
      currentProject !== null && workspaceId !== null && isLayoutSeedUndecided(workspaceId);
    const cacheEligible =
      Boolean(workspaceId) &&
      panelFilter === null &&
      !crashPanelFilterWithheld &&
      !cacheInSafeMode &&
      persistedLegacyOwnerId !== undefined &&
      !layoutSeedUndecided &&
      // A cached payload predates the holds; this read applies them again.
      hostEnds.length === 0;
    const cached = cacheEligible ? consumePrefetchedHydrateResult(workspaceId!) : undefined;
    markPerformance(PERF_MARKS.APP_HYDRATE_PREFETCH, {
      hit: Boolean(cached),
      projectId: workspaceId ?? null,
      reason: cached
        ? "hit"
        : !workspaceId
          ? "no-project"
          : cacheInSafeMode
            ? "safe-mode"
            : panelFilter !== null || crashPanelFilterWithheld
              ? "panel-filter"
              : persistedLegacyOwnerId === undefined
                ? "legacy-state-unclaimed"
                : layoutSeedUndecided
                  ? "layout-seed-undecided"
                  : "miss",
    });
    if (cached) {
      // One leaf, not the whole appState the cached payload already carries.
      const panelGridConfig = store.get("appState.panelGridConfig");
      return {
        ...cached,
        // Settings saved after the hover must not boot this view with the old
        // value (#14700).
        appState: panelGridConfig ? { ...cached.appState, panelGridConfig } : cached.appState,
        agentSettings: store.get("agentSettings"),
        agentDefaults: readAgentDefaults(),
        // The live sender's identity always wins over whatever the prefetch
        // stamped — only ever a project today, but never assume that.
        workspaceId,
        // A cold-start prefetch can run before the GPU process reports, so the
        // GPU answer is read now, not taken from the cached payload.
        gpuWebGLHardware: isWebGLHardwareAccelerated(getWebGLFeatureStatus(getGpuFeatureStatus())),
        skippedPanelCount: 0,
        crashCount: cacheGuard.getCrashCount(),
        lastCrashAt: cacheGuard.getLastCrashTimestamp(),
        settingsRecovery: leavesOneShots ? null : consumePendingSettingsRecovery(),
        // Boot-time DB recovery is one-shot and predates the prefetch, so it is
        // consumed live here — the cached payload always carries a null for it.
        databaseRecovery: leavesOneShots ? null : getDatabaseMaintenanceService().consumeRecovery(),
        // Crash-loop quarantine notifications are gated on safe mode; the
        // fast path runs only when safe mode is inactive, so clear the field.
        crashLoopStateRecovery: null,
        // Ride-along synchronous reads not covered by the prefetch cache —
        // always read fresh so the toolbar/bootstrap dedup never sees a stale
        // snapshot from the hover-prefetch window.
        projects: projectStore.getAllProjects(),
        keybindingOverrides: getValidatedOverrides(),
        agentToolbarPins: readAgentToolbarPinsSnapshot(),
        userAgentRegistry: loadSanitizedUserAgentRegistry(),
        // A terminal setting saved after the hover must not boot this view
        // with the old value (#14699).
        terminalConfig: readHydrateTerminalConfig(),
        ...readHostPlatformFields(),
      };
    }

    // In-repo presets ride along in the payload; kicked off after the fast
    // path (the cached result already carries them) so the disk read overlaps
    // the rest of the hydrate work.
    const projectPresetsPromise = currentProject
      ? projectStore.readInRepoPresets(currentProject.path).catch((error) => {
          console.warn("[AppHydrate] Failed to read in-repo presets:", error);
          return {};
        })
      : undefined;

    // Read the global app state only after the fast path — the cached
    // HydrateResult already carries appState, so reading it earlier would pay
    // a redundant full config.json parse on every cache hit.
    const globalAppState = store.get("appState");

    // A scratch (workspaceId set, no Project row) or an unresolvable sender
    // must never adopt another workspace's worktree, focus, or MRU (#11497).
    const hasProjectRow = currentProject !== null;

    // Having a Project row was never ownership, though. The legacy terminal
    // list predates per-workspace state and belongs to whichever project was
    // open when it was written, but nothing ever consumed it — so every project
    // row that had not saved terminals yet re-inherited the same list, handing
    // a brand-new project another project's panels, `cwd` and `worktreeId`
    // included (#11651). The record now names its heir: the first real project
    // to hydrate claims it, and only that workspace may read it afterwards.
    //
    // The claim is written synchronously here, between the `store.get` above
    // and the first `await` below, so two project views hydrating in the same
    // tick cannot both observe an unclaimed record — the event loop cannot
    // interleave them. It is a stamp, not a destructive consume: the heir goes
    // on inheriting on every later hydrate, which is what keeps the migration
    // intact when `app:boot`'s payload is discarded behind a pending crash and
    // the renderer hydrates again.
    let legacyWorkspaceStateOwnerId = persistedLegacyOwnerId;
    // A remote Shell's view never claims it: the heir is whichever of this
    // machine's own projects opens first here.
    if (
      hasProjectRow &&
      workspaceId &&
      legacyWorkspaceStateOwnerId === undefined &&
      !forRemoteShell
    ) {
      legacyWorkspaceStateOwnerId = workspaceId;
      store.set("legacyWorkspaceStateOwnerId", workspaceId);
      console.log(
        `[AppHydrate] Claimed the legacy global workspace state for ${currentProject.name}`
      );
    }
    const canInheritLegacyWorkspaceState =
      hasProjectRow && legacyWorkspaceStateOwnerId === workspaceId;

    // Crash recovery hands the restored panel set over on the global record, so
    // it outranks saved per-project terminals — but only for the heir. Without
    // the ownership half, a crash restore would overwrite an unrelated
    // project's own saved panels with the heir's list (#11651).
    const hasCrashRestoreTerminals =
      panelFilter !== null &&
      canInheritLegacyWorkspaceState &&
      Array.isArray(globalAppState.terminals) &&
      globalAppState.terminals.length > 0;

    // First, try to get terminals from per-project state (new model)
    // Fall back to global appState.terminals for migration
    let terminalsToUse: StoreSchema["appState"]["terminals"] = [];
    let terminalsSource = "none";

    // Focus mode and the quick-switcher MRU are genuinely legacy here: both
    // have had a per-workspace write path for a while (`project:set-focus-mode`
    // from `AppLayout`'s persist effect, #9922 for the MRU), and the global copy
    // is only written on the no-workspace fallback. So only their heir may read
    // them — handing project B the global `focusMode: true` would collapse B's
    // sidebar on open and then persist A's focus state into B's own record.
    //
    // `activeWorktreeId` is the exception and stays on the #11497 row gate:
    // `worktreeStore.persistActiveWorktree` still writes it app-globally for
    // every workspace, and readers outside hydration
    // (`AgentNotificationService.isFocusedOnWorktree`) depend on that. Until it
    // has a per-workspace write path, denying it to a non-owner would not narrow
    // a legacy leak — it would drop that project's own live selection on every
    // boot. Ownership still gates the persisted half below, so no workspace
    // writes another's worktree into its record.
    let focusModeToUse = canInheritLegacyWorkspaceState
      ? (globalAppState.focusMode ?? false)
      : false;
    let focusPanelStateToUse = canInheritLegacyWorkspaceState
      ? globalAppState.focusPanelState
      : undefined;
    let activeWorktreeIdToUse = hasProjectRow ? globalAppState.activeWorktreeId : undefined;
    let mruListToUse = canInheritLegacyWorkspaceState ? globalAppState.mruList : undefined;
    let projectStateQuarantinedPath: string | undefined;
    // Per-project layout state folded into the payload so the renderer skips
    // the standalone getTabGroups/getTerminalSizes/getDraftInputs round-trips
    // during hydration. Left undefined on the no-project fallback branch so
    // the renderer falls back to the standalone IPC calls.
    let tabGroupsToUse: import("../../../../shared/types/panel.js").TabGroup[] | undefined;
    let terminalSizesToUse: Record<string, { cols: number; rows: number }> | undefined;
    let draftInputsToUse: Record<string, string> | undefined;

    if (workspaceId) {
      step("project-state-read");
      const {
        state: projectState,
        quarantinedPath,
        unreadableInPlace,
      } = await projectStore.getProjectStateWithRecovery(workspaceId);
      projectStateQuarantinedPath = quarantinedPath;
      if (currentProject !== null) {
        // Read before this hydrate writes the project's fresh state below. A
        // null that hid a corrupt or newer-schema file, a safe-mode boot, and a
        // project inheriting legacy or crash-restored terminals all have a
        // history, so none of them is a first open. A remote Shell's view
        // counts too: the state it starts is this host's, written below.
        // An unclaimed legacy list may be this project's own history, which a
        // remote view never claims; it is only ruled out once another project
        // owns it.
        const inheritsLegacyTerminals =
          (canInheritLegacyWorkspaceState || legacyWorkspaceStateOwnerId === undefined) &&
          Array.isArray(globalAppState.terminals) &&
          globalAppState.terminals.length > 0;
        recordLayoutSeed(
          workspaceId,
          projectState === null &&
            quarantinedPath === undefined &&
            !projectStore.wasStateUnreadableThisSession(workspaceId) &&
            !cacheInSafeMode &&
            !hasCrashRestoreTerminals &&
            !inheritsLegacyTerminals
        );
      }
      // Defaults match the standalone handlers' null-state returns.
      tabGroupsToUse = projectState?.tabGroups ?? [];
      terminalSizesToUse = projectState?.terminalSizes ?? {};
      draftInputsToUse = projectState?.draftInputs ?? {};
      // undefined means "not migrated yet" — fall through to the global list.
      if (projectState?.mruList !== undefined) {
        mruListToUse = projectState.mruList;
      }
      // Per-project state exists (even if empty) - use it as authoritative
      if (!hasCrashRestoreTerminals && projectState?.terminals !== undefined) {
        // Use per-project terminals, excluding trashed, inferring missing kind
        // and normalizing location.
        terminalsToUse = filterRestorableTerminalSnapshots(
          projectState.terminals,
          `app:hydrate(project:${workspaceId})`
        ).map((t) => ({
          ...t,
          kind: inferKind(t, workspaceId),
          location: t.location as "grid" | "dock",
        }));
        terminalsSource = "per-project";

        // Use per-project active worktree if it has been set
        if (projectState.activeWorktreeId !== undefined) {
          activeWorktreeIdToUse = projectState.activeWorktreeId;
        }

        // Use per-project focus mode if it has been set (undefined means not migrated yet)
        if (projectState.focusMode !== undefined) {
          focusModeToUse = projectState.focusMode;
          focusPanelStateToUse = projectState.focusPanelState;
        } else if (canInheritLegacyWorkspaceState && globalAppState.focusMode !== undefined) {
          // Migration: per-project state exists but no focusMode - migrate from
          // global. Gated on a real project row: a scratch reaches this branch
          // once it has saved panels but no focus state, and without the gate it
          // would both adopt and persist another workspace's focus mode (#11497).
          focusModeToUse = globalAppState.focusMode;
          focusPanelStateToUse = globalAppState.focusPanelState;

          // Save the migrated focus mode to per-project state
          step("project-state-write");
          await projectStore.enqueueProjectStateUpdate(workspaceId, (existing) => ({
            ...(existing ?? projectState),
            focusMode: focusModeToUse,
            focusPanelState: focusPanelStateToUse,
          }));

          console.log(
            `[AppHydrate] Migrated focusMode (${focusModeToUse}) to per-project state for ${currentProject?.name}`
          );
        }
      } else if (unreadableInPlace && !hasCrashRestoreTerminals) {
        // state.json is still there but could neither be read nor moved aside,
        // so this null is not a project without history: seeding it, or
        // migrating legacy panels into it, would write over the only copy.
        // Hydrate empty; saves stay refused until a read can use or move it.
        console.warn(
          `[AppHydrate] State for ${workspaceId} is unreadable and still in place; hydrating empty without writing`
        );
      } else if (
        canInheritLegacyWorkspaceState &&
        globalAppState.terminals &&
        globalAppState.terminals.length > 0
      ) {
        // Migration: use global terminals and migrate them to per-project.
        // Gated on ownership, not merely on having a Project row: the copied
        // snapshots keep their original `cwd` and `worktreeId`, so a row that
        // never left this record behind would be seeded with another project's
        // panels pointing at a foreign directory (#11651).
        terminalsToUse = filterValidTerminalEntries(
          globalAppState.terminals,
          AppStateTerminalEntrySchema,
          "app:hydrate(migration)"
        );
        terminalsSource = "migration";

        // Migrate terminals to per-project state with kind inference. A crash
        // restore over an unreadable file still shows its panels, but writes
        // nothing until a read can use or move that file.
        if (!unreadableInPlace && terminalsToUse.length > 0) {
          // Saved held: the hold above found no per-project panes to hold.
          const migratedTerminals = holdTerminalsForHostEnds(
            terminalsToUse.map(
              (t) =>
                ({
                  ...t,
                  kind: inferKind(t, workspaceId),
                  cwd: t.cwd || currentProject?.path || "",
                }) as import("../../../../shared/types/project.js").TerminalSnapshot
            ),
            hostEnds,
            workspaceId
          ).terminals;

          // Normalize legacy focusPanelState (may have logsOpen/eventInspectorOpen instead of diagnosticsOpen)
          const normalizedFocusPanelState = globalAppState.focusPanelState
            ? {
                sidebarWidth: globalAppState.focusPanelState.sidebarWidth,
                diagnosticsOpen:
                  "diagnosticsOpen" in globalAppState.focusPanelState
                    ? globalAppState.focusPanelState.diagnosticsOpen
                    : Boolean(
                        (globalAppState.focusPanelState as any).logsOpen ||
                        (globalAppState.focusPanelState as any).eventInspectorOpen
                      ),
              }
            : undefined;

          // Include focus mode in migration
          step("project-state-write");
          await projectStore.enqueueProjectStateUpdate(workspaceId, (existing) => ({
            ...(existing ?? {}),
            projectId: workspaceId,
            activeWorktreeId: globalAppState.activeWorktreeId,
            sidebarWidth: globalAppState.sidebarWidth ?? 350,
            terminals: migratedTerminals,
            focusMode: globalAppState.focusMode,
            focusPanelState: normalizedFocusPanelState,
          }));

          console.log(
            `[AppHydrate] Migrated ${migratedTerminals.length} terminals and focusMode to per-project state`
          );
        } else if (!unreadableInPlace) {
          // Normalize legacy focusPanelState
          const normalizedFocusPanelState = globalAppState.focusPanelState
            ? {
                sidebarWidth: globalAppState.focusPanelState.sidebarWidth,
                diagnosticsOpen:
                  "diagnosticsOpen" in globalAppState.focusPanelState
                    ? globalAppState.focusPanelState.diagnosticsOpen
                    : Boolean(
                        (globalAppState.focusPanelState as any).logsOpen ||
                        (globalAppState.focusPanelState as any).eventInspectorOpen
                      ),
              }
            : undefined;

          // No terminals to migrate but still save empty state to mark migration complete
          step("project-state-write");
          await projectStore.enqueueProjectStateUpdate(workspaceId, (existing) => ({
            ...(existing ?? {}),
            projectId: workspaceId,
            activeWorktreeId: globalAppState.activeWorktreeId,
            sidebarWidth: globalAppState.sidebarWidth ?? 350,
            terminals: existing?.terminals ?? [],
            focusMode: globalAppState.focusMode,
            focusPanelState: normalizedFocusPanelState,
          }));
        }
      } else if (currentProject) {
        // Normalize legacy focusPanelState
        const normalizedFocusPanelState = globalAppState.focusPanelState
          ? {
              sidebarWidth: globalAppState.focusPanelState.sidebarWidth,
              diagnosticsOpen:
                "diagnosticsOpen" in globalAppState.focusPanelState
                  ? globalAppState.focusPanelState.diagnosticsOpen
                  : Boolean(
                      (globalAppState.focusPanelState as any).logsOpen ||
                      (globalAppState.focusPanelState as any).eventInspectorOpen
                    ),
            }
          : undefined;

        // No per-project state and no global terminals to migrate — create
        // fresh state. Only the heir folds the legacy workspace fields in;
        // every other row starts clean, or the record it never owned would be
        // written straight onto its first save (#11651). `sidebarWidth` is a
        // genuinely app-global preference and rides along either way.
        step("project-state-write");
        await projectStore.enqueueProjectStateUpdate(
          workspaceId,
          (existing) =>
            existing ?? {
              projectId: workspaceId,
              activeWorktreeId: canInheritLegacyWorkspaceState
                ? globalAppState.activeWorktreeId
                : undefined,
              sidebarWidth: globalAppState.sidebarWidth ?? 350,
              terminals: [],
              focusMode: canInheritLegacyWorkspaceState ? globalAppState.focusMode : undefined,
              focusPanelState: canInheritLegacyWorkspaceState
                ? normalizedFocusPanelState
                : undefined,
            }
        );
      }
      // A scratch with no state yet falls through deliberately: the legacy
      // global terminals and focus mode predate per-workspace state and belong
      // to whichever project was open then, never to this scratch. Its first
      // panel save creates the file, so there is nothing to seed here.
    } else {
      // No project - use global terminals (legacy/fallback)
      terminalsToUse = filterValidTerminalEntries(
        globalAppState.terminals,
        AppStateTerminalEntrySchema,
        "app:hydrate(no-project)"
      );
      terminalsSource = "global-fallback";
    }

    // In safe mode, filter out panels the suspect ledger has quarantined
    // (panels flagged `isSuspect` on enough consecutive crashed boots to
    // cross the threshold) — stable panels survive the safe-mode boot. If
    // every saved panel is quarantined we fall back to the original
    // all-or-nothing wipe so a chronic crash loop where everything is suspect
    // still surfaces an empty workspace rather than restoring suspects in a
    // partial way. `quarantinedPanels` is surfaced to the renderer so
    // `SafeModeBanner` can list them with a "Restore panel" affordance.
    const guard = getCrashLoopGuard();
    const ledger = getPanelSuspectLedger();
    const inSafeMode = guard.isSafeMode();
    let skippedPanelCount = 0;
    let quarantinedPanels: import("../../../../shared/types/ipc/crashRecovery.js").QuarantinedPanelSummary[] =
      [];
    if (inSafeMode) {
      const quarantinedIds = ledger.getQuarantinedPanelIds();
      const ledgerEmpty = quarantinedIds.size === 0;
      const original = terminalsToUse;
      const survivors = original.filter((t) => !quarantinedIds.has(t.id));
      const skippedToQuarantine = original.length - survivors.length;
      if (ledgerEmpty) {
        // Legacy fallback: the ledger has no per-panel quarantine data for
        // this crash-loop run, so the system can't isolate which panel(s)
        // caused it. Fall back to the original all-or-nothing wipe so safe
        // mode still breaks the loop. Hits on first crash loop after upgrade
        // (or after the ledger was cleared by user action).
        skippedPanelCount = original.length;
        terminalsToUse = [];
        terminalsSource = "safe-mode";
        console.log(
          `[AppHydrate] Safe mode active — skipping ${skippedPanelCount} terminal(s) restoration (ledger empty)`
        );
      } else if (original.length > 0 && survivors.length === 0) {
        // Every saved panel for the current project is in the quarantine set
        // — whole-session safe mode escalation. This is the per-project
        // analogue of the legacy wipe.
        skippedPanelCount = original.length;
        terminalsToUse = [];
        terminalsSource = "safe-mode";
        console.log(
          `[AppHydrate] Safe mode active — skipping ${skippedPanelCount} terminal(s) restoration (all quarantined)`
        );
      } else if (skippedToQuarantine > 0) {
        // Partial quarantine — restore the stable panels, drop the suspects.
        terminalsToUse = survivors;
        skippedPanelCount = skippedToQuarantine;
        terminalsSource = "safe-mode-quarantine";
        console.log(
          `[AppHydrate] Safe mode active — quarantining ${skippedToQuarantine} suspect panel(s), restoring ${survivors.length} stable panel(s)`
        );
      } else {
        // Safe mode is active but none of THIS project's saved panels appear
        // in the quarantine set (e.g., the user crashed on a different
        // project and switched here). Restore normally — the per-panel
        // ledger isolates the failure to its real cause. Quarantined panels
        // from other projects are still surfaced via `quarantinedPanels` so
        // the banner popover can list them.
        skippedPanelCount = 0;
        console.log(
          `[AppHydrate] Safe mode active — no panels quarantined for this project, restoring ${original.length} panel(s)`
        );
      }
      quarantinedPanels = ledger.getQuarantinedPanels();
    }

    // Apply one-shot crash recovery panel filter if set.
    // Empty array means "no specific selection" (legacy/no-panels case) — skip filtering.
    // The ids come from the crash snapshot, which captures only the global
    // `appState` (`CrashRecoveryService.extractPanelSummaries`), so they name
    // the panels of whichever workspace owns that record. Applying them to a
    // list this workspace loaded from its own per-project state would filter
    // out every panel and hand back an empty workspace (#11651). Only filter
    // the list the ids actually describe. For a modern install the global list
    // is empty, no summaries are offered, and the filter arrives empty — so
    // this narrowing changes nothing there.
    // Derived from the branch inputs rather than `terminalsSource`, which the
    // safe-mode block above rewrites: `!workspaceId` is the no-project fallback,
    // the other branch that reads the global list.
    const terminalsCameFromCrashSnapshot = hasCrashRestoreTerminals || !workspaceId;
    if (terminalsCameFromCrashSnapshot && panelFilter !== null && panelFilter.length > 0) {
      const filterSet = new Set(panelFilter);
      terminalsToUse = terminalsToUse.filter((t) => filterSet.has(t.id));
      console.log(
        `[AppHydrate] Applied crash recovery panel filter: ${terminalsToUse.length} of ${panelFilter.length} requested panels found`
      );
    }

    // Terminal processes are discovered from backend via terminalClient.getForProject(),
    // but we preserve saved terminals array for ordering metadata (IDs and locations).
    // The frontend uses this to restore panel order when reconnecting to running terminals.
    // activeWorktreeId is preserved so the frontend can validate it exists after worktrees load.
    // Held here as well as on disk: whatever source the terminals came from,
    // and even if saving the hold failed, none of them starts on its own.
    if (hostEnds.length > 0) {
      terminalsToUse = holdTerminalsForHostEnds(
        terminalsToUse,
        hostEnds,
        workspaceId ?? undefined
      ).terminals;
    }

    const appState: StoreSchema["appState"] = {
      ...globalAppState,
      terminals: terminalsToUse,
      // Include per-project state in the response (frontend uses this for hydration)
      activeWorktreeId: activeWorktreeIdToUse,
      focusMode: focusModeToUse,
      focusPanelState: focusPanelStateToUse,
      mruList: mruListToUse,
    };

    console.log(
      `[AppHydrate] Project: ${currentProject?.name ?? (workspaceId ? "scratch" : "none")} - terminals from ${terminalsSource} (${terminalsToUse.length} valid), focusMode: ${focusModeToUse}`
    );

    // The only await left is the in-repo presets read in the payload below.
    step("project-presets");
    return {
      ...readShellHydrateFields({ consumeOneShots: !leavesOneShots }),
      ...readHostPlatformFields(),
      appState: appState as import("../../../../shared/types/ipc/app.js").AppState,
      terminalConfig: readHydrateTerminalConfig(),
      project: currentProject,
      workspaceId,
      agentSettings: store.get("agentSettings"),
      agentDefaults: readAgentDefaults(),
      canopyMode: readCanopyMode(),
      skippedPanelCount,
      quarantinedPanels,
      projectStateRecovery: projectStateQuarantinedPath
        ? { quarantinedPath: projectStateQuarantinedPath }
        : null,
      tabGroups: tabGroupsToUse,
      terminalSizes: terminalSizesToUse,
      draftInputs: draftInputsToUse,
      projectPresets: projectPresetsPromise ? await projectPresetsPromise : undefined,
      // Folded into the payload so the Toolbar mount and the hydration
      // bootstrap skip their standalone round-trips during the boot window
      // (project:get-all / project:get-current, keybinding:get-overrides,
      // user-agent-registry:get). All three are synchronous reads.
      projects: projectStore.getAllProjects(),
      userAgentRegistry: loadSanitizedUserAgentRegistry(),
    };
  };
  handlers.push(
    typedHandleWithContext(CHANNELS.APP_HYDRATE, async (ctx: IpcContext) => {
      const hydrate = await handleAppHydrate(ctx);
      admitRestoredPluginLaunchesFor(hydrate.appState.terminals);
      admitRestoredAssistantPanesFor(hydrate.workspaceId, hydrate.appState.terminals);
      return hydrate;
    })
  );

  const handleAppBoot = async (ctx: IpcContext) => {
    // A new document: its toast listener isn't mounted until first-interactive.
    noteRendererBooting(ctx.webContentsId);
    const boot = composeBootResult(await handleAppHydrate(ctx));
    // A pending crash throws this payload away and restores from the hydrate
    // that follows the user's choice, so only that one hands panes back.
    if (boot.crashPending === null) {
      admitRestoredPluginLaunchesFor(boot.appState.terminals);
      admitRestoredAssistantPanesFor(boot.workspaceId, boot.appState.terminals);
    }
    return boot;
  };
  handlers.push(typedHandleWithContext(CHANNELS.APP_BOOT, handleAppBoot));

  const handleAppGetState = async () => {
    return store.get("appState") as import("../../../../shared/types/ipc/app.js").AppState;
  };
  handlers.push(typedHandle(CHANNELS.APP_GET_STATE, handleAppGetState));

  const handleAppSetState = async (
    ctx: IpcContext,
    incoming: Partial<import("../../../../shared/types/ipc/app.js").AppState>
  ) => {
    try {
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
        console.error("Invalid app state payload:", incoming);
        return;
      }

      // Handler performs its own structural validation before writing; cast to the
      // store schema to keep the `updates` object compatible with persistence types.
      const partialState = withoutUndrivenHostFields(
        ctx,
        incoming,
        () => resolveWorkspaceForHydration(ctx).workspaceId
      ) as Partial<typeof store.store.appState>;

      const updates: Partial<typeof store.store.appState> = {};

      if ("sidebarWidth" in partialState) {
        const width = Number(partialState.sidebarWidth);
        if (!isNaN(width) && width >= 200 && width <= 600) {
          updates.sidebarWidth = width;
        }
      }

      if ("activeWorktreeId" in partialState) {
        updates.activeWorktreeId = partialState.activeWorktreeId;
      }

      // Note: terminals are NOT persisted - they stay running in the backend
      // and are discovered via terminalClient.getForProject() on hydration
      if ("terminals" in partialState && Array.isArray(partialState.terminals)) {
        // Validate and filter terminal entries before persisting
        const validTerminals = filterValidTerminalEntries(
          partialState.terminals,
          AppStateTerminalEntrySchema,
          "app:set-state"
        );
        updates.terminals = validTerminals;
      }

      if ("recipes" in partialState && Array.isArray(partialState.recipes)) {
        const validRecipes = partialState.recipes.filter((recipe: any) => {
          return (
            recipe &&
            typeof recipe === "object" &&
            typeof recipe.id === "string" &&
            typeof recipe.name === "string" &&
            Array.isArray(recipe.terminals) &&
            recipe.terminals.length > 0 &&
            recipe.terminals.length <= 10 &&
            typeof recipe.createdAt === "number"
          );
        });
        updates.recipes = validRecipes;
      }

      if ("focusMode" in partialState) {
        updates.focusMode = Boolean(partialState.focusMode);
      }

      if ("focusPanelState" in partialState) {
        const panelState = partialState.focusPanelState;
        if (panelState === undefined || panelState === null) {
          updates.focusPanelState = undefined;
        } else if (typeof panelState === "object" && typeof panelState.sidebarWidth === "number") {
          if ("diagnosticsOpen" in panelState && typeof panelState.diagnosticsOpen === "boolean") {
            updates.focusPanelState = {
              sidebarWidth: panelState.sidebarWidth,
              diagnosticsOpen: panelState.diagnosticsOpen,
            };
          } else if (
            "logsOpen" in panelState &&
            typeof panelState.logsOpen === "boolean" &&
            "eventInspectorOpen" in panelState &&
            typeof panelState.eventInspectorOpen === "boolean"
          ) {
            updates.focusPanelState = {
              sidebarWidth: panelState.sidebarWidth,
              diagnosticsOpen: panelState.logsOpen || panelState.eventInspectorOpen,
            };
          }
        }
      }

      if ("diagnosticsHeight" in partialState) {
        const height = Number(partialState.diagnosticsHeight);
        if (!isNaN(height) && height >= 128 && height <= 1000) {
          updates.diagnosticsHeight = height;
        }
      }

      if ("dockedPopoverHeight" in partialState) {
        // Mirrors dockStore's clamp (min 300, up to 80% of a large viewport).
        const height = Number(partialState.dockedPopoverHeight);
        if (!isNaN(height) && height >= 300 && height <= 2000) {
          updates.dockedPopoverHeight = height;
        }
      }

      if ("hasSeenWelcome" in partialState) {
        updates.hasSeenWelcome = Boolean(partialState.hasSeenWelcome);
      }

      if ("developerMode" in partialState) {
        const devMode = partialState.developerMode;
        if (devMode && typeof devMode === "object") {
          updates.developerMode = {
            enabled: Boolean(devMode.enabled),
            showStateDebug: Boolean(devMode.showStateDebug),
            autoOpenDiagnostics: Boolean(devMode.autoOpenDiagnostics),
            focusEventsTab: Boolean(devMode.focusEventsTab),
            ...(typeof devMode.pluginAuditPlaintext === "boolean"
              ? { pluginAuditPlaintext: devMode.pluginAuditPlaintext }
              : {}),
          };
        }
      }

      if ("mruList" in partialState && Array.isArray(partialState.mruList)) {
        // Sanitize: dense array, string items with valid prefix, per-item length cap, dedupe.
        // The id after the prefix is opaque: plugin panel ids carry `.`, `:` and `/`
        // (`acme.dash-<uuid>`, `project:<id>/acme/dash-<uuid>`) and worktree ids are
        // absolute paths, so only control characters are refused.
        const MRU_ID_PATTERN = /^(terminal|worktree):\P{Cc}{1,1024}$/u;
        const seen = new Set<string>();
        const sanitized: string[] = [];
        for (const id of partialState.mruList) {
          if (
            typeof id === "string" &&
            MRU_ID_PATTERN.test(id) &&
            !seen.has(id) &&
            sanitized.length < 50
          ) {
            seen.add(id);
            sanitized.push(id);
          }
        }
        // Persist per-workspace so opening another view can't gut this list via
        // the quick-switcher prune pass (#9922). Fall back to the legacy global
        // write only when there's no resolvable workspace.
        const { workspaceId: mruWorkspaceId } = resolveWorkspaceForHydration(ctx);
        if (mruWorkspaceId) {
          await projectStore.enqueueProjectStateUpdate(mruWorkspaceId, (existing) =>
            existing ? { ...existing, mruList: sanitized } : null
          );
        } else {
          updates.mruList = sanitized;
        }
      }

      if ("actionMruList" in partialState && Array.isArray(partialState.actionMruList)) {
        const ACTION_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/;
        const MAX_ENTRIES = 20;
        const now = Date.now();
        const cutoff = now - USAGE_WINDOW_MS;

        const isLegacy =
          partialState.actionMruList.length > 0 &&
          typeof partialState.actionMruList[0] === "string";

        if (isLegacy) {
          const seen = new Set<string>();
          const sanitized: string[] = [];
          for (const id of partialState.actionMruList as string[]) {
            if (
              typeof id === "string" &&
              ACTION_ID_PATTERN.test(id) &&
              !seen.has(id) &&
              sanitized.length < MAX_ENTRIES
            ) {
              seen.add(id);
              sanitized.push(id);
            }
          }
          updates.actionMruList = sanitized;
        } else {
          const seen = new Set<string>();
          const sanitized: Array<{ id: string; uses: number[] }> = [];
          for (const entry of partialState.actionMruList as Array<{
            id?: unknown;
            uses?: unknown;
            score?: unknown;
            lastAccessedAt?: unknown;
          }>) {
            if (entry == null) continue;
            const id = entry.id;
            if (
              typeof id !== "string" ||
              !ACTION_ID_PATTERN.test(id) ||
              seen.has(id) ||
              sanitized.length >= MAX_ENTRIES
            ) {
              continue;
            }

            let uses: number[];
            if (Array.isArray(entry.uses)) {
              uses = entry.uses
                .filter(
                  (t): t is number =>
                    typeof t === "number" && Number.isFinite(t) && t > cutoff && t <= now
                )
                .sort((a: number, b: number) => a - b);
              if (uses.length > MAX_USES_PER_ENTRY) {
                uses = uses.slice(uses.length - MAX_USES_PER_ENTRY);
              }
            } else {
              // Migrate a legacy frecency entry ({ score, lastAccessedAt }) by
              // replaying round(score) uses at its last-access time; it drops out
              // entirely if that timestamp predates the rolling window.
              const rawScore = typeof entry.score === "number" ? entry.score : 0;
              const score = Number.isFinite(rawScore) ? rawScore : 0;
              const rawLast = typeof entry.lastAccessedAt === "number" ? entry.lastAccessedAt : 0;
              const lastAccessedAt = Number.isFinite(rawLast) ? Math.min(now, rawLast) : 0;
              if (lastAccessedAt > cutoff) {
                const count = Math.max(1, Math.min(MAX_USES_PER_ENTRY, Math.round(score)));
                uses = new Array(count).fill(lastAccessedAt);
              } else {
                uses = [];
              }
            }

            if (uses.length === 0) continue;
            seen.add(id);
            sanitized.push({ id, uses });
          }
          updates.actionMruList = sanitized;
        }
      }

      if ("actionPinnedIds" in partialState && Array.isArray(partialState.actionPinnedIds)) {
        const ACTION_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/;
        const MAX_PINNED = 100;
        const seen = new Set<string>();
        const sanitized: string[] = [];
        for (const id of partialState.actionPinnedIds) {
          if (
            typeof id === "string" &&
            ACTION_ID_PATTERN.test(id) &&
            !seen.has(id) &&
            sanitized.length < MAX_PINNED
          ) {
            seen.add(id);
            sanitized.push(id);
          }
        }
        updates.actionPinnedIds = sanitized;
      }

      if ("actionHiddenIds" in partialState && Array.isArray(partialState.actionHiddenIds)) {
        const ACTION_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{0,127}$/;
        const MAX_HIDDEN = 200;
        const seen = new Set<string>();
        const sanitized: string[] = [];
        for (const id of partialState.actionHiddenIds) {
          if (
            typeof id === "string" &&
            ACTION_ID_PATTERN.test(id) &&
            !seen.has(id) &&
            sanitized.length < MAX_HIDDEN
          ) {
            seen.add(id);
            sanitized.push(id);
          }
        }
        updates.actionHiddenIds = sanitized;
      }

      if ("fleetScopeMode" in partialState) {
        const mode = partialState.fleetScopeMode;
        if (mode === "legacy" || mode === "scoped") {
          updates.fleetScopeMode = mode;
        }
      }

      if ("panelGridConfig" in partialState) {
        // A patch may carry just one of the two fields; the other is read from the
        // store here so a view with an old copy can't write its stale value back.
        // After every await above, so the read and the write below share a turn
        // and an edit landing in between isn't overwritten either (#14700).
        const gridConfig = partialState.panelGridConfig as Partial<PanelGridConfig> | undefined;
        if (gridConfig && typeof gridConfig === "object") {
          const current = store.get("appState")?.panelGridConfig;
          const strategy = gridConfig.strategy ?? current?.strategy ?? "automatic";
          const value = Number(gridConfig.value ?? current?.value ?? 3);
          if (
            (strategy === "automatic" ||
              strategy === "fixed-columns" ||
              strategy === "fixed-rows") &&
            Number.isInteger(value) &&
            value >= 1 &&
            value <= 10
          ) {
            updates.panelGridConfig = {
              strategy,
              value,
            };
          }
        }
      }

      const hasCriticalField = Object.keys(updates).some((k) => CRASH_CRITICAL_FIELDS.has(k));

      try {
        // Batch all fields into one write: every store.set() re-reads and
        // re-serializes the whole config.json, so a per-field loop costs N×
        // the file IO of a single merged set.
        if (Object.keys(updates).length > 0) {
          const current = (store.get("appState") ?? {}) as Record<string, unknown>;
          const merged: Record<string, unknown> = { ...current };
          for (const [field, value] of Object.entries(updates)) {
            if (value === undefined) {
              // electron-store v11 throws on `undefined` values — drop the
              // key from the merged object instead (was store.delete before).
              delete merged[field];
            } else {
              merged[field] = value;
            }
          }
          store.set("appState", merged as StoreSchema["appState"]);
          // Every view on this machine hears it, a view of another host too:
          // the grid is device-owned (#14698, #14700).
          const grid = updates.panelGridConfig;
          const previousGrid = current.panelGridConfig as PanelGridConfig | undefined;
          if (
            grid &&
            (grid.strategy !== previousGrid?.strategy || grid.value !== previousGrid?.value)
          ) {
            broadcastToRenderer(CHANNELS.APP_PANEL_GRID_CONFIG_CHANGED, grid);
          }
        }
      } finally {
        if (hasCriticalField) {
          getCrashRecoveryService().scheduleBackup();
        }
      }

      // Note: We intentionally do NOT save per-project terminal state.
      // Terminals stay running in the backend and are discovered on hydration.
    } catch (error) {
      console.error("Failed to set app state:", error);
    }
  };
  handlers.push(typedHandleWithContext(CHANNELS.APP_SET_STATE, handleAppSetState));

  const handleAppGetVersion = async () => {
    return app.getVersion();
  };
  handlers.push(typedHandle(CHANNELS.APP_GET_VERSION, handleAppGetVersion));

  const handleAppQuit = async () => {
    app.quit();
  };
  handlers.push(typedHandle(CHANNELS.APP_QUIT, handleAppQuit));

  const handleAppForceQuit = async () => {
    app.exit(0);
  };
  handlers.push(typedHandle(CHANNELS.APP_FORCE_QUIT, handleAppForceQuit));

  const handleAppResetAndRelaunch = async () => {
    // Clear the crash-loop sentinel before relaunch so the next boot starts
    // fresh. The restart itself goes through `relaunchApp`, which runs the
    // capture chain (so agents come back with `--resume`) and strips inherited
    // launch targeting — without going through `before-quit`, so the
    // quit-confirmation dialog can still not veto a restart the user asked for
    // (#12320).
    getCrashLoopGuard().resetForNormalBoot();
    relaunchApp("state-reset");
  };
  handlers.push(typedHandle(CHANNELS.APP_RESET_AND_RELAUNCH, handleAppResetAndRelaunch));

  handlers.push(
    typedHandleWithContext(CHANNELS.APP_FIRST_INTERACTIVE, async (ctx) => {
      markPerformance(PERF_MARKS.RENDERER_FIRST_INTERACTIVE, {
        webContentsId: ctx.webContentsId,
      });
      signalFirstInteractive(ctx.webContentsId);
      endStartupTracking(ctx.webContentsId);
      noteRendererFirstInteractive(ctx.webContentsId);
      // A backup suspension raised while no window could show it waits for this one.
      noteDatabaseNoticeRendererReady(ctx.webContentsId);
      // So does a Decisions storage outage (#16605), only if Decisions is already loaded.
      peekDecisionsModule()
        ?.then((decisions) => decisions.noteDecisionsRendererReady(ctx.webContentsId))
        .catch(() => {});
      // So does the notice explaining why this view just reloaded.
      if (ctx.event) releaseReloadNotice(ctx.event.sender);
      // Close the cold-start timeline for a view this window's manager
      // cold-started (input-ready log + trace mark); no-op for warm views.
      // Same per-window resolution as APP_VIEW_PAINTED below.
      const senderWindow = ctx.event && getWindowForWebContents(ctx.event.sender);
      const pvm =
        (senderWindow &&
          deps?.windowRegistry?.getByWindowId(senderWindow.id)?.services?.projectViewManager) ??
        deps?.projectViewManager;
      pvm?.recordFirstInteractive?.(ctx.webContentsId);
    })
  );

  handlers.push(
    typedHandleWithContext(CHANNELS.APP_VIEW_PAINTED, async (ctx) => {
      // Route to the ProjectViewManager that owns the sending view so its
      // pending paint gate can release. Mirrors the multi-window resolution
      // pattern used by `project:switch`: prefer the per-window registry
      // entry, fall back to the global PVM ref for single-window setups.
      const senderWindow = ctx.event && getWindowForWebContents(ctx.event.sender);
      const pvm =
        (senderWindow &&
          deps?.windowRegistry?.getByWindowId(senderWindow.id)?.services?.projectViewManager) ??
        deps?.projectViewManager;
      pvm?.signalViewPainted(ctx.webContentsId);
      // Flush any pending `daintree://` deep link now the view has painted — its
      // renderer-side listener is guaranteed mounted at this point (#9559).
      if (ctx.event) notifyAppViewPainted(ctx.event.sender);
    })
  );

  handlers.push(
    typedHandleWithContext(CHANNELS.APP_VIEW_WARM_PAINTED, async (ctx) => {
      // Warm reactivation paint signal: the renderer fired this after its wake
      // fan-out completed and a clean post-atlas-repair frame painted. Release
      // the warm paint gate that is holding the reactivated view's opaque
      // background-color cover (#9679). Same per-window resolution as
      // APP_VIEW_PAINTED, but re-fireable across reactivations (unlike the
      // one-shot APP_VIEW_PAINTED).
      const senderWindow = ctx.event && getWindowForWebContents(ctx.event.sender);
      const pvm =
        (senderWindow &&
          deps?.windowRegistry?.getByWindowId(senderWindow.id)?.services?.projectViewManager) ??
        deps?.projectViewManager;
      pvm?.signalWarmViewPainted(ctx.webContentsId);
    })
  );

  return () => handlers.forEach((cleanup) => cleanup());
}
