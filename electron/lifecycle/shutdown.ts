import { flushCompileCache } from "node:module";
import { app, dialog } from "electron";
import type { PtyClient } from "../services/PtyClient.js";
import type { WorkspaceClient } from "../services/WorkspaceClient.js";
import { projectStore } from "../services/ProjectStore.js";
import { journalAgentSession } from "../services/pty/agentSessionJournal.js";
import { attributeClose } from "../services/pty/closeAttribution.js";
import { scheduledRunForRecord } from "../../shared/utils/scheduledRunProvenance.js";
import { launchChoiceForRecord } from "../../shared/utils/sessionLaunchChoice.js";
import { sealAndDrainCapturedSessionPersistence } from "../services/pty/agentSessionCapturePersistence.js";
import { isAssistantTerminalRecord } from "../services/assistantTerminal.js";
import type { AssistantLaneSnapshot } from "../services/HelpSessionService.js";
import { getLifecycleLedger } from "../services/pty/lifecycleLedger.js";
import {
  applyStopObservations,
  hasStopReading,
  stopObservationsFor,
} from "../services/pty/stopObservation.js";
import {
  getActiveAgentCount,
  getActiveAgents,
  showQuitWarning,
  type QuitDecision,
} from "../utils/quitWarning.js";
import { hasOpenWindows } from "./backgroundAgents.js";
import {
  disposeAgentAvailabilityStore,
  getAgentAvailabilityStore,
} from "../services/AgentAvailabilityStore.js";
import { disposePowerSaveBlockerService } from "../services/PowerSaveBlockerService.js";
import { terminalCrashReapService } from "../services/TerminalCrashReapService.js";
import { disposeWorkspaceClient } from "../services/WorkspaceClient.js";
import { disposeMainProcessWatchdog } from "../services/MainProcessWatchdogClient.js";
import { projectCheckService } from "../services/ProjectCheckService.js";
import { projectCommandService } from "../services/ProjectCommandService.js";
import { disposeSchedulePreconditions } from "../services/scheduledRuns/scheduledRunPrecondition.js";
import { getCrashRecoveryService } from "../services/CrashRecoveryService.js";
import { getCrashLoopGuard } from "../services/CrashLoopGuardService.js";
import { getPanelSuspectLedger } from "../services/PanelSuspectLedgerService.js";
import { getDatabaseMaintenanceService } from "../services/DatabaseMaintenanceService.js";
import { getPeriodicCleanupService } from "../services/PeriodicCleanupService.js";
import { getIdleTerminalNotificationService } from "../services/IdleTerminalNotificationService.js";
import { getSystemSleepService } from "../services/SystemSleepService.js";
import { disposeMemoryLeakAutoRestart } from "../services/MemoryLeakAutoRestartService.js";
import { getOsDndService } from "../services/OsDndService.js";
import { isE2EMode } from "../setup/runtimeFlags.js";
import { getServiceConnectivityRegistry } from "../services/connectivity/index.js";
import { notificationService } from "../services/NotificationService.js";
import {
  getCcrConfigService,
  setCcrConfigService,
  getResourceProfileService,
  setResourceProfileService,
  getWorktreePortBrokerRef,
  setWorktreePortBrokerRef,
  setWorkspaceClientRef,
  getMainProcessWatchdogClientRef,
  setMainProcessWatchdogClientRef,
  getAgentNotificationServiceRef,
  setAgentNotificationServiceRef,
  getAutoUpdaterServiceRef,
  setAutoUpdaterServiceRef,
  getWindowsStoreNotifierServiceRef,
  setWindowsStoreNotifierServiceRef,
  sealDecisionsModule,
} from "../window/serviceRefs.js";
import { haltDeferredQueue } from "../window/deferredInitQueue.js";
import { freezeAndSnapshotOpenWindows } from "../window/openWindowsTracker.js";
import { cancelBackgroundRestores } from "./projectRestore.js";
import { checkpointContinuationForQuit } from "../services/codexLimitContinuation/forgetPane.js";
import { closeSharedDb } from "../services/persistence/db.js";
import { closeTelemetry } from "../services/TelemetryService.js";
import { isSmokeTest } from "../setup/environment.js";
import { stopPerformanceTraceIfActive } from "../utils/performanceTrace.js";
import { getProcessDeathLogger } from "../services/ProcessDeathLogger.js";
import { isSignalShutdown, clearSafetyBeltTimer } from "./signalShutdownState.js";
import {
  getAttachedShells,
  isExitConfirmationPending,
  setExitConfirmationPending,
} from "./attachedShells.js";
import { loadedHelpSessionService } from "../services/helpSessionRuntime.js";
import {
  noteChildProcessGone,
  noteRendererGone,
  rememberChromiumZygotes,
  setGroupStopFinisher,
} from "./groupStop.js";
import {
  CAPTURE_DELIVERY_BUDGET_MS,
  CAPTURE_PERSISTENCE_DRAIN_BUDGET_MS,
  CANOPY_READER_DRAIN_BUDGET_MS,
  CLEANUP_TIMEOUT_MS,
  LOCAL_SPEECH_DRAIN_BUDGET_MS,
  POST_PTY_TEARDOWN_RESERVE_MS,
  PROJECT_GRACEFUL_KILL_TIMEOUT_MS,
  SHUTDOWN_TAIL_TIMEOUT_MS,
  VAD_DRAIN_BUDGET_MS,
} from "./shutdownConfig.js";
import {
  getActiveShutdown,
  setShutdownRunner,
  startShutdown,
  type ShutdownOutcome,
} from "./shutdownCoordinator.js";

export { CLEANUP_TIMEOUT_MS };

export interface ShutdownDeps {
  getPtyClient: () => PtyClient | null;
  setPtyClient: (v: PtyClient | null) => void;
  getWorkspaceClient: () => WorkspaceClient | null;
  getCleanupIpcHandlers: () => (() => void) | null;
  setCleanupIpcHandlers: (v: (() => void) | null) => void;
  getCleanupErrorHandlers: () => (() => void) | null;
  setCleanupErrorHandlers: (v: (() => void) | null) => void;
  getStopEventLoopLagMonitor: () => (() => void) | null;
  setStopEventLoopLagMonitor: (v: (() => void) | null) => void;
  getStopProcessMemoryMonitor: () => (() => void) | null;
  setStopProcessMemoryMonitor: (v: (() => void) | null) => void;
  getStopAppMetricsMonitor: () => (() => void) | null;
  setStopAppMetricsMonitor: (v: (() => void) | null) => void;
  getStopDiskSpaceMonitor: () => (() => void) | null;
  setStopDiskSpaceMonitor: (v: (() => void) | null) => void;
  windowRegistry?: import("../window/WindowRegistry.js").WindowRegistry;
  /**
   * Stops Remote Hosts (link server, client links) when they were started.
   * Injected by main.ts, the only place allowed to load the remote modules.
   */
  stopRemoteHosts?: () => Promise<void>;
  /**
   * Closes every window and leaves the process running with its agents, for
   * the quit warning's Keep Agents Running. Without it the choice isn't offered.
   */
  keepAgentsRunning?: () => void;
  /**
   * False where no dialog can be shown (a Host on headless Chromium). The quit
   * warning then never asks, with or without a window.
   */
  canShowDialogs?: () => boolean;
}

// Remote Hosts stop before the graceful kill so no remote frontend is still
// driving a terminal while it is journaled. Bounded like every other step here.
const REMOTE_HOSTS_STOP_BUDGET_MS = 2_000;
// Long enough for Windows' verified tree kill (3s) and the partial checkout's
// removal; a clone still going past it is recovered as failed on next boot.
const CLONE_STOP_BUDGET_MS = 4_000;
/** How long armed panes' hosts get to say what each pane holds before the kills (#18193). */
const CONTINUATION_CHECKPOINT_BUDGET_MS = 2_000;

let isConfirmingQuit = false;

/**
 * Off macOS, closing the last window quits the app, but by the time
 * `before-quit` runs that window is gone: the warning about working agents
 * would show with nothing behind it, never offer to keep them running, and a
 * Cancel would leave no window on screen. Called from that window's `close`
 * when closing it would quit: when the warning has something to say, the
 * close becomes a quit, which asks while the window is still up and leaves it
 * open if the answer is no.
 */
export function routeLastWindowCloseThroughQuit(): boolean {
  if (process.platform === "darwin" || isE2EMode || isSmokeTest) return false;
  if (getActiveShutdown() || isSignalShutdown()) return false;
  if (isConfirmingQuit || isExitConfirmationPending()) return true;
  const activeCount = getActiveAgentCount(getAgentAvailabilityStore());
  // A lane kept running across restarts must still be running when the quit
  // fixes which come back, not ended first by this window's views going (#18177).
  const keptLaneLive = loadedHelpSessionService()?.hasLiveKeptProjectLane() === true;
  if (activeCount === 0 && getAttachedShells().length === 0 && !keptLaneLive) return false;
  setImmediate(() => app.quit());
  return true;
}

export function registerShutdownHandler(deps: ShutdownDeps): void {
  // Publish the cleanup chain to the coordinator so the update-install path
  // (AutoUpdaterService) can run the exact same shutdown work. On macOS,
  // quitAndInstall() reaches native Squirrel.Mac, which closes every window
  // before Electron emits `before-quit` — so this listener never usefully fires
  // for an update and the chain has to be reachable without it (issue #11104).
  setShutdownRunner(() => runShutdownChain(deps));

  // A signal sent to the whole process group must end the process before
  // Chromium does (groupStop.ts). Registered at startup, while the zygotes it
  // watches can still be recognised.
  rememberChromiumZygotes();
  setGroupStopFinisher(finishGroupStop);
  app.on("child-process-gone", (_event, details) => {
    noteChildProcessGone(details);
  });
  app.on("render-process-gone", () => {
    noteRendererGone();
  });

  app.on("before-quit", async (event) => {
    if (isSmokeTest) {
      return;
    }

    const active = getActiveShutdown();
    if (active) {
      // A shutdown already owns the process. While its chain is still running,
      // this quit must not tear the process down under it — Electron would close
      // the windows and exit, losing exactly the journaling/checkpoint work the
      // chain is doing. The owner's own terminal action ends the process.
      //
      // Once the chain has handed off, do NOT prevent: on the update path this
      // quit IS the terminal action landing (Squirrel calls app.quit() behind
      // quitAndInstall()), and blocking it would strand every install behind the
      // force-exit watchdog.
      if (active.phase === "cleaning") {
        event.preventDefault();
      }
      return;
    }

    // No window needs to be open: Cmd+Q from the Dock or menu bar with none
    // open still ends every agent, so it asks without a parent.
    const canShowDialog = !isE2EMode && !isSignalShutdown() && (deps.canShowDialogs?.() ?? true);

    // A signal never waits on an open confirmation, the quit warning's included:
    // it claims the shutdown now, and the warning's late answer finds it owned.
    if (!isSignalShutdown() && (isConfirmingQuit || isExitConfirmationPending())) {
      event.preventDefault();
      return;
    }

    if (canShowDialog) {
      event.preventDefault();

      const agents = getActiveAgents(getAgentAvailabilityStore());
      const attachedShells = getAttachedShells();
      if (agents.activeAgents > 0 || attachedShells.length > 0) {
        isConfirmingQuit = true;
        setExitConfirmationPending(true);
        let decision: QuitDecision = "cancel";
        const primaryWindow = deps.windowRegistry?.getPrimary()?.browserWindow ?? null;
        // With no window to hang a sheet from, Electron shows the macOS alert
        // with runModal, which holds Main's event loop until it is answered.
        // The watchdog would take that for a hang and kill the process, and
        // every agent with it, while the user reads the question.
        const stalledWatchdog =
          primaryWindow === null && process.platform === "darwin"
            ? getMainProcessWatchdogClientRef()
            : null;
        stalledWatchdog?.pause();
        try {
          decision = await showQuitWarning(
            { ...agents, attachedShells },
            dialog.showMessageBox,
            primaryWindow,
            { offerKeepRunning: deps.keepAgentsRunning !== undefined && hasOpenWindows() }
          );
        } catch (error) {
          console.error("[MAIN] Error showing quit warning:", error);
        } finally {
          stalledWatchdog?.resume();
          isConfirmingQuit = false;
          setExitConfirmationPending(false);
        }

        // A signal claimed the shutdown while the warning was open, so its
        // answer no longer decides anything.
        if (decision === "cancel" || getActiveShutdown()) {
          return;
        }
        if (decision === "keep-running") {
          deps.keepAgentsRunning?.();
          return;
        }
      }
    } else {
      event.preventDefault();
    }

    // The quit is committed. Claim the coordinator and own the terminal action:
    // app.exit() with the code the chain's outcome dictates.
    startShutdown("app-quit", exitWithOutcome);
  });
}

// Set once a group stop has exited. The abandoned chain may still settle in the
// turns before the message loop quits, and its app.exit must not replace the
// exit code.
let exitedForGroupStop = false;

// What the running chain has established, for a group stop that cuts it short:
// whether its synchronous persistence finished, and its own verdict once it
// has reached one.
let chainPrefixPersisted = false;
let chainOutcome: ShutdownOutcome | null = null;

function exitWithOutcome(outcome: ShutdownOutcome): void {
  if (exitedForGroupStop) return;
  app.exit(outcome === "clean" ? 0 : 1);
}

// The termination signal reached the whole process group (see groupStop.ts).
// The chain's synchronous prefix — open-window manifest, crash-recovery backup,
// compile cache — ran when the quit was claimed. What it would still await is
// being killed by the same signal (the PTY host runs its own SIGTERM teardown),
// and on Linux Chromium aborts the browser within milliseconds of losing its
// GPU process, so this is all the persistence there is time for. That exit is
// clean: nothing crashed, the app was told to stop. A chain that had already
// failed, or whose prefix threw, still exits dirty, and a crash before this
// point still leaves the markers dirty.
function finishGroupStop(): boolean {
  if (isSmokeTest) return false;
  if (!getActiveShutdown()) {
    // A quit confirmation was still open, so no chain had claimed the process.
    startShutdown("app-quit", exitWithOutcome);
  }
  const active = getActiveShutdown();
  // An update install or a relaunch keeps its own terminal action.
  if (active?.initiator !== "app-quit" || active.phase !== "cleaning") return false;

  const outcome = chainOutcome ?? (chainPrefixPersisted ? "clean" : "dirty");
  console.warn(
    `[MAIN] The termination signal reached Chromium's own processes too — exiting now (${outcome}) instead of waiting on the shutdown chain`
  );
  getProcessDeathLogger()?.flush();
  // Detached check runs lead their own process group, so a group signal can
  // miss them. Synchronous, like the rest of this path.
  try {
    projectCheckService.dispose();
  } catch (err) {
    console.warn("[MAIN] projectCheckService.dispose failed:", err);
  }
  try {
    projectCommandService.dispose();
  } catch (err) {
    console.warn("[MAIN] projectCommandService.dispose failed:", err);
  }
  try {
    disposeSchedulePreconditions();
  } catch (err) {
    console.warn("[MAIN] disposeSchedulePreconditions failed:", err);
  }
  // A chain that settled clean has written the markers already.
  if (outcome === "clean" && chainOutcome === null) writeCleanExitMarkers();
  clearSafetyBeltTimer();
  exitedForGroupStop = true;
  app.exit(outcome === "clean" ? 0 : 1);
  return true;
}

// Independent try blocks so a failure in one marker write doesn't skip the
// others (lesson #7158).
function writeCleanExitMarkers(): void {
  try {
    getCrashRecoveryService().cleanupOnExit();
  } catch (err) {
    console.warn("[MAIN] CrashRecoveryService.cleanupOnExit failed:", err);
  }
  try {
    getCrashLoopGuard().markCleanExit();
  } catch (err) {
    console.warn("[MAIN] CrashLoopGuard.markCleanExit failed:", err);
  }
  try {
    getPanelSuspectLedger().markCleanLaunch();
  } catch (err) {
    console.warn("[MAIN] PanelSuspectLedger.markCleanLaunch failed:", err);
  }
}

// The graceful-shutdown chain, shared by every path that ends the process: the
// `before-quit` listener above and AutoUpdaterService's update install. It runs
// the cleanup work and reports whether it settled clean or dirty — it never ends
// the process itself, because who does that (and how) belongs to the caller.
async function runShutdownChain(deps: ShutdownDeps): Promise<ShutdownOutcome> {
  // Halt the deferred init queue before anything yields to the event loop —
  // a pending setImmediate drain step could otherwise re-initialize services
  // the cleanup chain below is about to tear down (issue #9881). Placed
  // after the quit-confirmation dialog deliberately: halting is permanent,
  // so a cancelled quit must never reach it (an abandoned drain chain cannot
  // be resumed). Tasks that start during the dialog run against a fully live
  // app and are torn down by the cleanup chain like any other service.
  haltDeferredQueue();
  // Sealed in the same synchronous step: a Decisions load that hasn't started
  // never will, and one already under way is stopped below.
  const decisionsLoading = sealDecisionsModule();

  // Stop the background-project restore queue before the manifest snapshot
  // below (#12320). A project still queued when the quit commits was never
  // restored, so persisting it as pending would have the next launch promise a
  // fleet this session did not actually have. Same placement rationale as
  // `haltDeferredQueue` above: after the quit-confirmation dialog, because
  // stopping is permanent and a cancelled quit must never reach it.
  cancelBackgroundRestores();

  // Stop the memory-leak auto-restart before the terminals are snapshotted and
  // swept (#14703): a restart it decides mid-quit would relaunch a terminal
  // behind the sweep and overwrite the session the sweep persists for it.
  try {
    disposeMemoryLeakAutoRestart();
  } catch (err) {
    console.warn("[MAIN] disposeMemoryLeakAutoRestart at quit failed:", err);
  }

  // Capture the open-window manifest and latch its writes off, for the same
  // reason and in the same place (#11492). Two hazards this closes: a pending
  // 500ms debounce owing an unsaved project switch, which the active-shutdown
  // gate would otherwise refuse and drop; and the updater closing windows one
  // at a time below, which un-latched would walk the persisted list down to
  // empty and relaunch into nothing. Synchronous — better-sqlite3 writes
  // inline, so it adds no await before the chain's own work.
  freezeAndSnapshotOpenWindows();

  // Eager snapshot at quit-intent so the next launch has a post-quit-intent
  // backup regardless of which branch of the cleanup race wins. Without this,
  // a hard-timeout dirty exit skips cleanupOnExit() entirely and leaves the
  // user with whatever the 60s backup timer last captured. takeBackup() is
  // synchronous and best-effort (swallows its own errors), so it cannot
  // block or fail the shutdown chain.
  try {
    getCrashRecoveryService().takeBackup();
  } catch (err) {
    console.warn("[MAIN] Eager takeBackup at quit-intent failed:", err);
  }

  // Persist compile-cache entries on clean quit. Synchronous and cheap (one
  // fs write), placed here before the async graceful-shutdown chain so it
  // can't race the cleanup timeout. We've already committed to quitting
  // (isQuitting = true), so this never fires on a cancelled quit dialog.
  try {
    if (typeof flushCompileCache === "function") {
      flushCompileCache();
    }
  } catch (err) {
    console.warn("[MAIN] flushCompileCache at quit failed:", err);
  }
  chainPrefixPersisted = true;

  console.log("[MAIN] Starting graceful shutdown...");
  // Guarded like every other dynamic import in this chain, and for a sharper
  // reason: this one runs BEFORE the graceful kill, so a rejection here rejects
  // runShutdownChain outright and costs every agent's session capture and journal
  // record — for the sake of a best-effort queue drain. A dynamic import can fail
  // even for a module that resolved at boot: an installer replacing app.asar under
  // a running process leaves anything not already in the module cache unreadable.
  // The coordinator maps the rejection to a dirty exit, so the process still ends;
  // what it cannot recover is the capture that never ran.
  try {
    const { drainRateLimitQueues } = await import("../ipc/utils.js");
    drainRateLimitQueues();
  } catch (err) {
    console.warn("[MAIN] Rate-limit queue drain at quit failed:", err);
  }

  // Before anything below ends a relay hold, a bearer or a session: none of that
  // is a decision about what an Assistant launched, so the panes it kept for the
  // next run stay kept (#16845). Guarded like the drain above.
  try {
    const { beginAssistantPaneCreationQuit } =
      await import("../services/mcp-server/assistantPaneCreations.js");
    beginAssistantPaneCreationQuit();
  } catch (err) {
    console.warn("[MAIN] Keeping Assistant pane creations at quit failed:", err);
  }

  if (deps.stopRemoteHosts) {
    const stopRemoteHosts = deps.stopRemoteHosts;
    await settleWithin(
      (async () => {
        try {
          await stopRemoteHosts();
        } catch (err) {
          console.warn("[MAIN] Remote hosts stop failed:", err);
        }
      })(),
      REMOTE_HOSTS_STOP_BUDGET_MS,
      "remote hosts stop"
    );
  }

  // Paired devices stop answering before any terminal is captured or killed,
  // so no key lands in one the graceful kill is talking to. A listener that
  // was never started costs one small import.
  await settleWithin(
    (async () => {
      try {
        const { stopDeviceAnswer } = await import("../services/deviceAnswer/index.js");
        await stopDeviceAnswer();
      } catch (err) {
        console.warn("[MAIN] Answer from another device stop failed:", err);
      }
    })(),
    REMOTE_HOSTS_STOP_BUDGET_MS,
    "device answer stop"
  );

  // Decisions stops before any terminal is captured too. Only something that
  // loaded it gets stopped: with Decisions off, quitting imports none of it.
  if (decisionsLoading) {
    await settleWithin(
      (async () => {
        try {
          const decisions = await decisionsLoading;
          await decisions.stopDecisions();
        } catch (err) {
          console.warn("[MAIN] Decisions stop failed:", err);
        }
      })(),
      REMOTE_HOSTS_STOP_BUDGET_MS,
      "decisions stop"
    );
  }

  // Background clones (#16352): git is stopped and each partial checkout
  // removed while the database is still open to record the project as failed.
  // Quitting without one imports nothing new: the service is already loaded
  // by the IPC handlers, and an unused one holds no clones.
  await settleWithin(
    (async () => {
      try {
        const { peekProjectCloneService } =
          await import("../services/projectClone/ProjectCloneService.js");
        await peekProjectCloneService()?.shutdown(CLONE_STOP_BUDGET_MS);
      } catch (err) {
        console.warn("[MAIN] Background clones stop failed:", err);
      }
    })(),
    CLONE_STOP_BUDGET_MS + 500,
    "background clones stop"
  );

  // What armed panes hold for a cold restore (#18193), read while their
  // processes still run: the graceful kills below end every wait.
  await settleWithin(
    checkpointContinuationForQuit().catch((err: unknown) => {
      console.warn("[MAIN] Saving limit continuations at quit failed:", err);
    }),
    CONTINUATION_CHECKPOINT_BUDGET_MS,
    "limit continuation checkpoint"
  );

  const ptyClient = deps.getPtyClient();
  const workspaceClient = deps.getWorkspaceClient();
  const gracefulShutdownPromise = (async () => {
    if (!ptyClient) return;
    try {
      // Snapshot terminal infos before the kills — info is gone once the PTY
      // exits — so each captured agent session can be journaled below. Outside
      // PROJECT_GRACEFUL_KILL_TIMEOUT_MS; a failed snapshot just no-ops the
      // journal step.
      let terminalInfoById = new Map<
        string,
        Awaited<ReturnType<PtyClient["getAllTerminalsAsync"]>>[number]
      >();
      try {
        const allTerminals = await ptyClient.getAllTerminalsAsync();
        terminalInfoById = new Map(allTerminals.map((t) => [t.id, t]));
      } catch {
        // Snapshot is best-effort; journaling below skips when info is absent.
      }
      // Freeze each terminal's launch generation alongside the info snapshot,
      // before any kill — the journal write below must stay attributed to the
      // incarnation being shut down.
      const ledger = getLifecycleLedger();
      const generationById = new Map<string, number | undefined>(
        [...terminalInfoById.keys()].map((id) => [id, ledger.currentGeneration(id)])
      );

      // Which assistant lane each PTY serves, frozen before the kills: the
      // renderer revokes each lane as its PTY exits, taking the live binding
      // with it before the captures below come back (#13205). Lazy like the
      // revokeAll import further down — the module only matters if a help
      // session ever ran.
      let assistantLanes = new Map<string, AssistantLaneSnapshot>();
      let helpSessions:
        | typeof import("../services/HelpSessionService.js").helpSessionService
        | null = null;
      try {
        helpSessions = (await import("../services/HelpSessionService.js")).helpSessionService;
        assistantLanes = helpSessions.snapshotLaneTerminals();
        // The lanes kept running across restarts that come back after this
        // quit, fixed before the kill whose exits would otherwise read as
        // theirs (#18177): all but those the snapshot saw exited. One missing
        // from it may sit on a shard that didn't answer, and a run that really
        // ended was unmarked as it did. Landed by the store flush in `revokeAll`.
        const exited = new Set(
          [...terminalInfoById.values()].filter((t) => t.isExited === true).map((t) => t.id)
        );
        helpSessions.holdStandingRunsForQuit(exited).catch((err: unknown) => {
          console.warn("[MAIN] Recording the kept assistant lanes at quit failed:", err);
        });
      } catch (err) {
        console.warn("[MAIN] Assistant lane snapshot at quit failed:", err);
      }

      // The global assistant belongs to no project, so the per-project kills
      // below never reach it: admission closes and its conversation is
      // captured alongside them, bounded so a stuck agent cannot hold the quit (#14159).
      let globalShutdown: Promise<unknown> = Promise.resolve();
      try {
        const { beginGlobalAssistantShutdown } = await import("../services/globalAssistant.js");
        let timer: ReturnType<typeof setTimeout> | undefined;
        globalShutdown = Promise.race([
          beginGlobalAssistantShutdown(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PROJECT_GRACEFUL_KILL_TIMEOUT_MS);
            timer.unref?.();
          }),
        ])
          .catch((err) => console.warn("[MAIN] Global assistant shutdown failed:", err))
          .finally(() => clearTimeout(timer));
      } catch (err) {
        console.warn("[MAIN] Global assistant shutdown failed:", err);
      }

      const allProjects = projectStore.getAllProjects();
      const projectIds = allProjects.map((p) => p.id);
      // Cap each project's graceful kill independently (in parallel) rather
      // than racing the whole batch against one shared deadline: a single slow
      // project must not discard the captured sessions of projects that did
      // finish in time — both the projectStore write and the resume journal
      // below depend on those partial results. Wall-clock stays at one
      // project's budget, not the sum (parallel).
      // A rejected kill is isolated the same way and for the same reason: one
      // project's IPC failing must cost only that project's captures, not every
      // project's (an unhandled rejection here would escape to the outer catch
      // and skip the state write and the journal wholesale).
      //
      // Inside a project the same isolation runs one level down (#12180): the
      // host streams each terminal's capture as it lands and bounds each
      // terminal's teardown on its own, so a pane that outruns the budget —
      // Codex mid-turn, or one sitting behind a modal — costs its own id and
      // not the whole project's.
      const allResults = await Promise.all(
        projectIds.map((pid) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          return Promise.race([
            // preserveSession: a terminal with no shutdown config (every plain
            // shell) falls through `gracefulKill` to `PtyManager.kill`, which
            // skips the final session persist and deletes the session file
            // unless this is set. Without it a quit discarded plain-shell
            // scrollback that a background "sleep" of the same project kept —
            // and the next launch is supposed to restore the project as it was.
            ptyClient.gracefulKillByProject(pid, { preserveSession: true }),
            new Promise<Array<{ id: string; agentSessionId: string | null }>>((resolve) => {
              // Whatever the host streamed before this fired, not `[]`. The
              // aggregate reply waits on the slowest pane in the project, so a
              // pane that runs its full budget used to take every sibling's
              // already-captured id down with it.
              timer = setTimeout(
                () => resolve(ptyClient.getPartialGracefulKillResults(pid)),
                PROJECT_GRACEFUL_KILL_TIMEOUT_MS
              );
            }),
          ])
            .catch((error) => {
              console.warn(`[MAIN] Graceful kill failed for project ${pid}:`, error);
              return [] as Array<{ id: string; agentSessionId: string | null }>;
            })
            .finally(() => {
              if (timer) clearTimeout(timer);
            });
        })
      );

      // Started before the project kills so the two waits overlap.
      await globalShutdown;

      // The assistant's captures are excluded from the grid writes below, but
      // they are its lane's resume pointer: a Codex lane has no id until this
      // kill scrapes one (#13205). Started here, awaited after the grid
      // writeback so a slow store write can't spend that work's budget.
      const assistantCaptureWrites: Promise<void>[] = [];
      if (helpSessions && assistantLanes.size > 0) {
        for (const result of allResults.flat()) {
          const lane = assistantLanes.get(result.id);
          if (!lane || !result.agentSessionId) continue;
          assistantCaptureWrites.push(
            helpSessions.noteQuitCapture(lane, result.agentSessionId).catch((err) => {
              console.warn("[MAIN] Persisting assistant lane capture at quit failed:", err);
            })
          );
        }
      }

      for (let i = 0; i < projectIds.length; i++) {
        const results = allResults[i];
        // Same assistant skip as the journal below, keeping this block a true
        // mirror of `gracefulTeardownAndJournalProject`'s writeback.
        const captured = results.filter(
          (r) =>
            r.agentSessionId &&
            !isAssistantTerminalRecord(terminalInfoById.get(r.id) ?? { id: r.id })
        );
        // What each pane the quit stops was doing, read before the kill
        // (#17886): every one of them goes with the app, reported back or not.
        const stoppedIds = new Set([
          ...[...terminalInfoById.values()]
            .filter((t) => t.projectId === projectIds[i])
            .map((t) => t.id),
          ...results.map((r) => r.id),
        ]);
        const observations = stopObservationsFor(
          [...stoppedIds].filter(
            (id) => !isAssistantTerminalRecord(terminalInfoById.get(id) ?? { id })
          ),
          terminalInfoById
        );
        if (captured.length === 0 && !hasStopReading(observations)) continue;

        try {
          await projectStore.enqueueProjectStateUpdate(projectIds[i], (state) => {
            if (!state?.terminals) return null;
            for (const result of captured) {
              const snapshot = state.terminals.find((t: { id: string }) => t.id === result.id);
              if (snapshot) {
                snapshot.agentSessionId = result.agentSessionId ?? undefined;
              }
            }
            const observed = applyStopObservations(state.terminals, observations);
            return captured.length > 0 || observed ? state : null;
          });
        } catch (error) {
          // Per-project so one failed write can't skip the remaining projects —
          // or the journal below, which is the other half of the resume story and
          // is recoverable on its own (session history reads it).
          console.warn(
            `[MAIN] Persisting captured sessions failed for project ${projectIds[i]}:`,
            error
          );
        }
      }

      await Promise.all(assistantCaptureWrites);

      // A restart to install an update brings back the lanes it stops, by the
      // ids just captured (#16753); any other quit brings back only the lanes
      // kept running across restarts, held above (#18177), and leaves the rest
      // to be resumed by hand (#10815). Running means its process was alive in the pre-kill
      // snapshot: a lane binding can outlast an assistant that exited, and a
      // snapshot that failed records nothing.
      if (
        helpSessions &&
        assistantLanes.size > 0 &&
        getActiveShutdown()?.initiator === "update-install"
      ) {
        const running = [...assistantLanes]
          .filter(([terminalId]) => {
            const info = terminalInfoById.get(terminalId);
            return info !== undefined && info.isExited !== true;
          })
          .map(([, lane]) => lane);
        await helpSessions.recordLanesToResumeAtLaunch(running).catch((err) => {
          console.warn("[MAIN] Recording assistant lanes to resume after the update failed:", err);
        });
      }

      // Journal a resume record per captured agent session, matching the
      // trash-expiry / kill / gracefulKill close paths. Non-agent terminals
      // and sessions with no resumable id are skipped. Branch lookups are
      // time-boxed (200ms each, parallel over unique worktrees) so a stalled
      // workspace-host can't push the chain past the cleanup budget (#7151).
      const capturedAgents = allResults
        .flat()
        .filter((r) => r.agentSessionId)
        .map((r) => ({ result: r, info: terminalInfoById.get(r.id) }))
        .filter((c): c is { result: typeof c.result; info: NonNullable<typeof c.info> } =>
          Boolean(c.info?.launchAgentId)
        )
        // The assistant's overlay terminal is not a resumable grid pane
        // (#12183). Read off the pre-kill snapshot above, which is the only
        // place its identity still survives once the PTY is gone.
        .filter((c) => !isAssistantTerminalRecord(c.info));

      if (capturedAgents.length > 0) {
        const uniqueWorktreeIds = [
          ...new Set(
            capturedAgents
              .map((c) => c.info.worktreeId)
              .filter((w): w is string => typeof w === "string" && w.length > 0)
          ),
        ];
        const branchByWorktree = new Map<string, string>();
        await Promise.all(
          uniqueWorktreeIds.map(async (wid) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const snapshot = await Promise.race([
                workspaceClient ? workspaceClient.getMonitorAsync(wid) : Promise.resolve(null),
                new Promise<null>((resolve) => {
                  timer = setTimeout(() => resolve(null), 200);
                }),
              ]);
              const branch = snapshot?.branch;
              if (branch && branch !== "HEAD") branchByWorktree.set(wid, branch);
            } catch {
              // best-effort
            } finally {
              if (timer) clearTimeout(timer);
            }
          })
        );

        for (const { result, info } of capturedAgents) {
          try {
            // Exactly-once funnel: the ledger key (terminalId, generation)
            // drops a record another close path (e.g. a user kill landing
            // mid-shutdown) already journaled for this incarnation.
            await journalAgentSession(
              {
                sessionId: result.agentSessionId as string,
                agentId: info.launchAgentId as string,
                worktreeId: info.worktreeId ?? null,
                // Prefer the observed task title, matching the trash-expiry
                // and kill close paths — except under a user lock, where the
                // record should read the same as the frozen live tab.
                title:
                  (info.titleMode === "user"
                    ? info.title
                    : (info.lastObservedTitle ?? info.title)) ?? null,
                projectId: info.projectId ?? null,
                agentLaunchFlags: info.agentLaunchFlags,
                agentModelId: info.agentModelId,
                cwd: info.cwd ?? undefined,
                branch: info.worktreeId ? branchByWorktree.get(info.worktreeId) : undefined,
                ...scheduledRunForRecord(info),
                ...launchChoiceForRecord(info),
                // Quitting ends no pane the user had not closed; one sitting in
                // the trash was closed by the user before the quit.
                ...attributeClose(info, "shutdown"),
              },
              { terminalId: result.id, generation: generationById.get(result.id) }
            );
          } catch (err) {
            console.warn("[MAIN] Failed to journal agent session on shutdown:", err);
          }
        }
      }
    } catch (error) {
      console.warn("[MAIN] Graceful agent shutdown incomplete:", error);
    }
  })();

  let currentPhase = "service-disposal";
  const cleanupDeadlineAt = Date.now() + CLEANUP_TIMEOUT_MS;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  // Finish passive session captures before anything they need is disposed
  // (#12433). A pane whose agent exited on its own — or whose graceful scrape
  // just failed — ships its id after an async tail, and persisting it needs the
  // host, the journal and the project store. Producer first: the host delivers
  // everything it has observed, and only then does Main stop accepting and wait
  // for the writes those records started. Each step is bounded and neither can
  // fail the chain; a capture that misses the window costs its own resume.
  const capturePersistencePromise = gracefulShutdownPromise.then(async () => {
    currentPhase = "capture-persistence";
    if (ptyClient) {
      try {
        const delivery = await ptyClient.finishAgentSessionCaptures(CAPTURE_DELIVERY_BUDGET_MS);
        if (!delivery.complete) {
          console.warn(
            `[MAIN] Session capture delivery incomplete at quit (${delivery.pending} pending)`
          );
        }
      } catch (err) {
        console.warn("[MAIN] Session capture delivery at quit failed:", err);
      }
    }
    try {
      const drain = await sealAndDrainCapturedSessionPersistence(
        CAPTURE_PERSISTENCE_DRAIN_BUDGET_MS
      );
      if (!drain.drained) {
        console.warn(
          `[MAIN] Captured session persistence still running at quit (${drain.pending} pending)`
        );
      }
    } catch (err) {
      console.warn("[MAIN] Captured session persistence drain failed:", err);
    }
    currentPhase = "service-disposal";
  });

  // Stop the CCR config watcher and unwire PluginService's WorkspaceClient
  // reference before the Promise.all that disposes the WorkspaceClient.
  // Running these sequentially guarantees no file-change callback can fire
  // into a half-disposed WorkspaceClient during the await. Both wrap their
  // own failures so a single throw can't strand the rest of shutdown.
  const preDisposePromise = capturePersistencePromise.then(async () => {
    // Before the workspace hosts go (#17321): no removal starts from here on,
    // and one git is already running gets a moment to finish and record.
    try {
      const { disposeMergedWorktreeCleanupService } =
        await import("../services/mergedWorktreeCleanup/mergedWorktreeCleanupLive.js");
      await disposeMergedWorktreeCleanupService();
    } catch (err) {
      console.warn("[MAIN] Merged-worktree cleanup dispose failed:", err);
    }
    const ccr = getCcrConfigService();
    if (ccr) {
      try {
        await ccr.stopWatching();
      } catch (err) {
        console.warn("[MAIN] CcrConfigService.stopWatching failed:", err);
      }
      setCcrConfigService(null);
    }
    try {
      const { pluginService } = await import("../services/PluginService.js");
      pluginService.setWorkspaceClient(null);
    } catch {
      // Module load errors during teardown are non-fatal (PluginService may
      // never have been loaded if shutdown fired before first-interactive).
    }
    // Stop the DB maintenance worker BEFORE the audit flushNow() calls
    // below. The drain wait is capped (a wedged worker must not eat the
    // shutdown budget), so it is best-effort — shutdownDbWorker() advances
    // the write fence afterwards, making any ring write a slow worker
    // commits later in the shutdown window a no-op. Post-shutdown, every
    // ring write executes synchronously on main, so the final flushNow()
    // snapshots are durable and cannot be clobbered.
    try {
      const { shutdownDbWorker } = await import("../services/persistence/dbWorkerClient.js");
      await shutdownDbWorker();
    } catch (err) {
      console.warn("[MAIN] DB worker shutdown failed:", err);
    }
  });

  const cleanupPromise = preDisposePromise
    .then(() =>
      Promise.all([
        workspaceClient ? workspaceClient.dispose() : Promise.resolve(),
        // McpServerService is dynamically imported only after first-interactive.
        // If the deferred task never ran (early shutdown), the module never loaded
        // and there is nothing to stop — skip silently.
        import("../services/McpServerService.js")
          .then(({ mcpServerService }) => mcpServerService.stop())
          .catch(() => {}),
        // Flush any debounced plugin-audit records before exit — the flush
        // timer is unref'd, so the tail of a session would otherwise be lost.
        // Lazy-import guarded like MCP: skip silently if init never ran.
        import("../services/PluginActionAuditService.js")
          .then(({ getPluginActionAuditService }) => getPluginActionAuditService().flushNow())
          .catch(() => {}),
        // Flush any forge audit records still inside the 2s debounce window.
        // The flush timer is unref()'d so Node won't keep the process alive
        // for it — without this drain, the last few records are lost on quit.
        // Lazy-imported: the module only loads if a forge handler ran.
        import("../services/forge/forgeAuditService.js")
          .then(({ forgeAuditService }) => forgeAuditService.flushNow())
          .catch(() => {}),
        // Mirror for the durable run-history ring (#9949). Same unref'd 2s
        // debounce, same loss-on-quit if not drained explicitly.
        import("../services/runHistory/runHistoryService.js")
          .then(({ runHistoryLog }) => runHistoryLog.flushNow())
          .catch(() => {}),
        // Mirror for the plugin-MCP inbound audit ring (#9234). Same unref'd
        // 2s debounce, same loss-on-quit if not drained explicitly.
        import("../services/plugin-mcp/instances.js")
          .then(({ getPluginMcpAuditService }) => getPluginMcpAuditService().flushNow())
          .catch(() => {}),
        // Revoke and remove any in-flight help-session dirs. Same lazy-import
        // guard as MCP — the module only loads if a help session was provisioned.
        import("../services/HelpSessionService.js")
          .then(({ helpSessionService }) => helpSessionService.revokeAll())
          .catch(() => {}),
        // Tear down every supervised plugin MCP subprocess (#9233). Same
        // lazy-import guard — if no plugin ever activated an MCP server, the
        // supervisor module never loaded and there is nothing to stop.
        import("../services/PluginMcpSupervisor.js")
          .then(({ getPluginMcpSupervisor }) => getPluginMcpSupervisor().shutdownAll())
          .catch(() => {}),
        // Close the CLI control socket and unlink the socket file (F32). Same
        // lazy-import guard — the module only loaded if the deferred task ran.
        import("../services/PluginCliServer.js")
          .then(({ stopPluginCliServer }) => stopPluginCliServer())
          .catch(() => {}),
        // SIGTERM (then SIGKILL) every child a plugin spawned via
        // host.process.spawn (#12216). Electron signals nothing to a
        // `child_process.spawn` tree on quit — on any platform — so without
        // this a plugin's dev server simply outlives the app. Narrower than
        // pluginService.dispose() on purpose: quit wants the OS children gone,
        // not a full registry teardown. Bounded internally by the kill grace
        // window, and by the cleanup race around this Promise.all.
        import("../services/PluginService.js")
          .then(({ pluginService }) => pluginService.shutdownManagedProcesses())
          .catch((err) => {
            console.warn("[MAIN] Plugin managed-process shutdown failed:", err);
          }),
        // Retire the Element Picker source host (#13871) if anything started
        // it. Importing the module creates nothing, so this is free otherwise.
        import("../services/elementPicker/index.js")
          .then(({ shutdownElementPickerHost }) => shutdownElementPickerHost())
          .catch((err) => {
            console.warn("[MAIN] Element Picker host shutdown failed:", err);
          }),
        import("../services/IdleBackgroundAutoCloseService.js")
          .then(({ getIdleBackgroundAutoCloseService }) =>
            getIdleBackgroundAutoCloseService().stop()
          )
          .catch((err) => {
            console.warn("[MAIN] IdleBackgroundAutoCloseService.stop failed:", err);
          }),
        new Promise<void>((resolve) => {
          // Global singletons that previously tore down on last-window-close
          // (electron/window/windowServices.ts) live here now so they cover
          // the macOS dock-reactivate path without racing a new window's
          // re-init. Every dispose() wraps in try/catch so one failure can't
          // strand later cleanup (PTY/workspace/watchdog/DB) — matching the
          // pattern already used for closeSharedDb downstream.
          // Order: stop monitors and timers, then connectivity, then
          // notifiers, then port broker (before WorkspaceClient is killed),
          // then PTY/workspace/watchdog.
          try {
            getResourceProfileService()?.stop();
          } catch (err) {
            console.warn("[MAIN] ResourceProfileService.stop failed:", err);
          }
          setResourceProfileService(null);

          try {
            getIdleTerminalNotificationService().stop();
          } catch (err) {
            console.warn("[MAIN] IdleTerminalNotificationService.stop failed:", err);
          }
          try {
            getSystemSleepService().dispose();
          } catch (err) {
            console.warn("[MAIN] SystemSleepService.dispose failed:", err);
          }
          try {
            getOsDndService().dispose();
          } catch (err) {
            console.warn("[MAIN] OsDndService.dispose failed:", err);
          }

          try {
            getServiceConnectivityRegistry().dispose();
          } catch (err) {
            console.warn("[MAIN] ServiceConnectivityRegistry.dispose failed:", err);
          }

          try {
            notificationService.dispose();
          } catch (err) {
            console.warn("[MAIN] notificationService.dispose failed:", err);
          }
          try {
            getAgentNotificationServiceRef()?.dispose();
          } catch (err) {
            console.warn("[MAIN] AgentNotificationService.dispose failed:", err);
          }
          setAgentNotificationServiceRef(null);
          try {
            getAutoUpdaterServiceRef()?.dispose();
          } catch (err) {
            console.warn("[MAIN] AutoUpdaterService.dispose failed:", err);
          }
          setAutoUpdaterServiceRef(null);
          try {
            getWindowsStoreNotifierServiceRef()?.dispose();
          } catch (err) {
            console.warn("[MAIN] WindowsStoreNotifierService.dispose failed:", err);
          }
          setWindowsStoreNotifierServiceRef(null);

          try {
            getWorktreePortBrokerRef()?.dispose();
          } catch (err) {
            console.warn("[MAIN] WorktreePortBroker.dispose failed:", err);
          }
          setWorktreePortBrokerRef(null);

          try {
            disposePowerSaveBlockerService();
          } catch (err) {
            console.warn("[MAIN] disposePowerSaveBlockerService failed:", err);
          }
          try {
            disposeAgentAvailabilityStore();
          } catch (err) {
            console.warn("[MAIN] disposeAgentAvailabilityStore failed:", err);
          }
          // The chain waits on the hosts' own exit: each one is still tree-killing
          // its terminals, trashed ones included, and is SIGKILLed only past its
          // dispose deadline (#13167).
          let ptyHostsExited: Promise<boolean> = Promise.resolve(true);
          if (ptyClient) {
            try {
              ptyClient.dispose();
              ptyHostsExited = ptyClient.waitForHostsExited();
            } catch (err) {
              console.warn("[MAIN] PtyClient.dispose failed:", err);
              ptyHostsExited = Promise.resolve(false);
            }
            deps.setPtyClient(null);
          }
          // Project checks spawn detached (POSIX) so a run can't pin teardown —
          // which also means a live `npm test` would outlive the app if nobody
          // reaped it. dispose() signals each process group and is synchronous,
          // so it adds no await to the bounded shutdown chain.
          try {
            projectCheckService.dispose();
          } catch (err) {
            console.warn("[MAIN] projectCheckService.dispose failed:", err);
          }
          try {
            projectCommandService.dispose();
          } catch (err) {
            console.warn("[MAIN] projectCommandService.dispose failed:", err);
          }
          // Schedule preconditions run detached too, in their own process groups.
          try {
            disposeSchedulePreconditions();
          } catch (err) {
            console.warn("[MAIN] disposeSchedulePreconditions failed:", err);
          }
          try {
            disposeWorkspaceClient();
          } catch (err) {
            console.warn("[MAIN] disposeWorkspaceClient failed:", err);
          }
          setWorkspaceClientRef(null);
          try {
            getMainProcessWatchdogClientRef()?.dispose();
          } catch (err) {
            console.warn("[MAIN] MainProcessWatchdogClient.dispose failed:", err);
          }
          setMainProcessWatchdogClientRef(null);
          try {
            disposeMainProcessWatchdog();
          } catch (err) {
            console.warn("[MAIN] disposeMainProcessWatchdog failed:", err);
          }
          void waitForPtyHosts(
            ptyHostsExited,
            cleanupDeadlineAt - POST_PTY_TEARDOWN_RESERVE_MS - Date.now()
          ).then((exitedOnTheirOwn) => {
            // Disarm the POSIX crash-safe supervisor only once every host has
            // finished its own teardown. DISARM tells it this is a clean quit
            // and it should not SIGKILL on pipe close; a host that had to be
            // force-killed may not have reached its terminals, so the
            // supervisor stays armed and reaps them when Main's pipe closes.
            // No-op on Windows / when no supervisor was started.
            if (exitedOnTheirOwn) {
              try {
                terminalCrashReapService.dispose();
              } catch (err) {
                console.warn("[MAIN] terminalCrashReapService.dispose failed:", err);
              }
            } else {
              console.warn("[MAIN] PTY hosts did not all exit on their own; supervisor left armed");
            }
            resolve();
          });
        }),
      ])
    )
    .then(async () => {
      currentPhase = "ipc-cleanup";
      const cleanupIpc = deps.getCleanupIpcHandlers();
      if (cleanupIpc) {
        cleanupIpc();
        deps.setCleanupIpcHandlers(null);
      }
      // Tearing down voice above only asks its VAD process to drain in-flight
      // ONNX work and exit (#12577). Start the bounded wait now so it overlaps
      // the disposals below, and settle it before the chain resolves. Lazy so
      // the voice module stays out of the boot import graph.
      const vadDrain = import("../services/voice/openaiVadProcess.js")
        .then(({ waitForRetiringVadProcesses }) => waitForRetiringVadProcesses(VAD_DRAIN_BUDGET_MS))
        .then((pending) => {
          if (pending > 0) {
            console.warn(`[MAIN] ${pending} VAD process(es) still draining at quit`);
          }
        })
        .catch((error) => {
          console.warn("[MAIN] VAD drain at quit failed:", error);
        });
      // Canopy teardown above retires its reader process the same way.
      const readerDrain = import("../services/canopy/canopyReaderProcess.js")
        .then(({ waitForRetiringReaders }) => waitForRetiringReaders(CANOPY_READER_DRAIN_BUDGET_MS))
        .then((pending) => {
          if (pending > 0) {
            console.warn(`[MAIN] ${pending} Canopy reader process(es) still draining at quit`);
          }
        })
        .catch((error) => {
          console.warn("[MAIN] Canopy reader drain at quit failed:", error);
        });
      // The on-device speech process, when one ever started, stops the same
      // way; a download under way is stopped and resumes next launch.
      const localSpeechDrain = import("../services/voice/localSpeech.js")
        .then(({ shutdownLocalSpeech }) => shutdownLocalSpeech(LOCAL_SPEECH_DRAIN_BUDGET_MS))
        .catch((error) => {
          console.warn("[MAIN] On-device speech drain at quit failed:", error);
        });
      const cleanupErr = deps.getCleanupErrorHandlers();
      if (cleanupErr) {
        cleanupErr();
        deps.setCleanupErrorHandlers(null);
      }
      const stopLag = deps.getStopEventLoopLagMonitor();
      if (stopLag) {
        stopLag();
        deps.setStopEventLoopLagMonitor(null);
      }
      const stopMem = deps.getStopProcessMemoryMonitor();
      if (stopMem) {
        stopMem();
        deps.setStopProcessMemoryMonitor(null);
      }
      const stopMetrics = deps.getStopAppMetricsMonitor();
      if (stopMetrics) {
        stopMetrics();
        deps.setStopAppMetricsMonitor(null);
      }
      const stopDisk = deps.getStopDiskSpaceMonitor();
      if (stopDisk) {
        stopDisk();
        deps.setStopDiskSpaceMonitor(null);
      }

      // Stop the periodic cleanup timer and drain any in-flight sweep before
      // DB maintenance, so no tick races the final WAL checkpoint (#9537).
      try {
        await getPeriodicCleanupService().dispose();
      } catch (error) {
        console.warn("[MAIN] Periodic cleanup dispose failed:", error);
      }

      // Stop the opt-in plugin update checker and drain any in-flight pass
      // (#10893) — its timers/wake listeners must not survive teardown.
      // Pending schedule timers and power listeners (#15979). No pass launches
      // or records once shutdown began; this stops them looking.
      try {
        const { stopScheduledRunScheduler } =
          await import("../services/scheduledRuns/scheduledRunSchedulerLive.js");
        await stopScheduledRunScheduler();
      } catch (error) {
        console.warn("[MAIN] Scheduled-run scheduler stop failed:", error);
      }

      // A rewrite of the schedules' OS job under way finishes, so an edit made
      // just before quitting holds once Daintree is gone (#15990).
      try {
        const { stopScheduleOsJob } =
          await import("../services/scheduledRuns/scheduleOsJobLive.js");
        await stopScheduleOsJob();
      } catch (error) {
        console.warn("[MAIN] Schedule OS job stop failed:", error);
      }

      try {
        const { getPluginUpdateCheckService } =
          await import("../services/PluginUpdateCheckService.js");
        await getPluginUpdateCheckService().dispose();
      } catch (error) {
        console.warn("[MAIN] Plugin update check dispose failed:", error);
      }

      // The usage readings' last change is written, and nothing after, before
      // the database closes (#17610).
      try {
        const { sealClaudeUsageObservations } =
          await import("../services/claude/ClaudeUsageObservations.js");
        sealClaudeUsageObservations();
      } catch (error) {
        console.warn("[MAIN] Claude usage save at quit failed:", error);
      }

      try {
        await getDatabaseMaintenanceService().dispose();
      } catch (error) {
        console.warn("[MAIN] Database maintenance dispose failed:", error);
      }

      try {
        closeSharedDb();
      } catch (error) {
        console.warn("[MAIN] Failed to close SQLite connection:", error);
      }

      currentPhase = "vad-drain";
      await vadDrain;
      currentPhase = "canopy-reader-drain";
      await readerDrain;
      currentPhase = "local-speech-drain";
      await localSpeechDrain;
    });

  const timeoutPromise = new Promise<never>((_, reject) => {
    hardTimer = setTimeout(() => {
      reject(
        new Error(
          `Hard shutdown timeout after ${CLEANUP_TIMEOUT_MS}ms — stuck at phase: ${currentPhase}`
        )
      );
    }, CLEANUP_TIMEOUT_MS);
  });

  let outcome: ShutdownOutcome;
  try {
    await Promise.race([cleanupPromise, timeoutPromise]);
    clearTimeout(hardTimer);
    outcome = "clean";
    console.log("[MAIN] Graceful shutdown complete");
    // Mark the exit clean BEFORE telemetry — telemetry is best-effort and
    // a closeTelemetry failure must never make the next launch think we crashed.
    //
    // These three markers are the ONLY thing the update-install path used to
    // write (hand-copied into AutoUpdaterService, issue #9638). They live here
    // now, and only here: a marker written before the chain settles is a lie
    // about state that was never actually persisted (lesson #7158). The one
    // exception is a group stop, where the chain cannot settle at all.
    writeCleanExitMarkers();
  } catch (error) {
    clearTimeout(hardTimer);
    outcome = "dirty";
    console.error("[MAIN] Error during cleanup:", error);
    // Intentionally do NOT write the markers on the error/timeout path —
    // leaving running.lock on disk is the dirty-exit signal for next launch.
    // This holds for an update install too: a timed-out cleanup still installs,
    // but the next boot gets a truthful dirty marker and its recovery flow
    // rather than a false "everything was saved".
  }
  chainOutcome = outcome;

  // Defuse the signal-handler safety-belt the moment the outcome is decided, so
  // it can't fire during the tail below and clobber the terminal action.
  clearSafetyBeltTimer();

  // The tail runs AFTER the cleanup race, so CLEANUP_TIMEOUT_MS does not cover
  // it. Bound it: a rejection here is caught, but a promise that simply never
  // settles would hang this function forever — and a shutdown run that never
  // settles blocks every subsequent quit (the before-quit listener holds them off
  // while a chain is cleaning), leaving an app that cannot be quit at all.
  // `stopPerformanceTraceIfActive` is the live risk: contentTracing.stopRecording()
  // has no internal cap, so a wedged tracing service would do exactly that.
  await settleWithin(
    (async () => {
      try {
        await closeTelemetry();
      } catch (err) {
        console.warn("[MAIN] closeTelemetry failed:", err);
      }
      // Flush the perf trace (if --trace was active) while the GPU/renderer child
      // processes are still alive. app.exit() bypasses will-quit, so this is the
      // only reliable point to stop tracing before exit; no-op for normal runs.
      try {
        await stopPerformanceTraceIfActive();
      } catch (err) {
        console.warn("[MAIN] stopPerformanceTraceIfActive failed:", err);
      }
    })(),
    SHUTDOWN_TAIL_TIMEOUT_MS,
    "shutdown tail (telemetry + trace flush)"
  );

  return outcome;
}

// Resolves `true` only when every PTY host exited on its own inside `budgetMs`.
// A failed wait or a host still tearing down at the budget counts as `false`.
async function waitForPtyHosts(exited: Promise<boolean>, budgetMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.catch((err: unknown) => {
        console.warn("[MAIN] Waiting for PTY hosts to exit failed:", err);
        return false;
      }),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => {
            console.warn("[MAIN] PTY hosts still tearing down at the quit budget; moving on");
            resolve(false);
          },
          Math.max(0, budgetMs)
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Waits for `work`, abandoning it if it outlives `budgetMs`. Resolves either way —
// it exists to bound a hang, so it must never introduce one of its own.
async function settleWithin(work: Promise<void>, budgetMs: number, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[MAIN] ${label} exceeded ${budgetMs}ms — abandoning it and exiting`);
          resolve();
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
