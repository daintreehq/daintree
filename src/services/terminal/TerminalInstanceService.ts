import type { Terminal } from "@xterm/xterm";
import { loadXtermCore } from "./xtermCore";
import { isMac } from "@/lib/platform";
import { isHostWindows, isRemoteWindow } from "@/hooks/useHostPlatform";
import { screenReplayStaysOnScreen } from "./screenReplayProbe";
import {
  isProjectViewCached,
  isProjectViewObservable,
  subscribeProjectViewLifecycle,
  subscribeProjectViewObservability,
} from "@/lib/viewCacheState";
import { terminalClient } from "@/clients";
import { getDriveLeaseSnapshot, subscribeDriveLeaseSnapshot } from "./inputGate";
import { isCanopySizeHeld, subscribeCanopySizeHolds, takeCanopySize } from "./canopySizeHolds";
import { noteVisiblePanesChanged, registerVisiblePaneSource } from "./visiblePaneTerminals";
import { TerminalRefreshTier } from "@/types";
import type { AgentState } from "@/types";
import type { RendererTerminalBufferCounts } from "@shared/types/memoryAccounting";
import {
  ManagedTerminal,
  RefreshTierProvider,
  AgentStateCallback,
  PostCompleteHook,
  TerminalResyncOptions,
} from "./types";
import { NO_PADDING_PAINT, type TerminalPaddingPaint } from "./terminalPaddingPaint";
import { tallyScrollbackRestoreStates } from "./scrollbackRestoreAggregate";
import { setupTerminalAddons, createImageAddon, createSearchAddon } from "./TerminalAddonManager";
import { TerminalOutputIngestService } from "./TerminalOutputIngestService";
import { clearStreamOffsets, streamRangeOf, type StreamRange } from "./streamFence";
import { PartialEscapeTracker } from "@shared/utils/terminalPartialEscapeTail";
import { TerminalParserHandler } from "./TerminalParserHandler";
import { TerminalUnseenOutputTracker, UnseenOutputSnapshot } from "./TerminalUnseenOutputTracker";
import { TerminalOffscreenManager } from "./TerminalOffscreenManager";
import { TerminalLinkHandler, type OpenLinkOptions } from "./TerminalLinkHandler";
import { hideTerminalLinkTooltip } from "./terminalLinkTooltip";
import {
  hoveredUrlPluginName,
  installTerminalLinkProviders,
  sharedTerminalOptions,
  type TerminalLinkTarget,
} from "./terminalLinkSurface";
import { TerminalResizeController, mainGridChangeDeferred } from "./TerminalResizeController";
import { getGridCellDimensions, proposeGridDimensions } from "./terminalGridMetrics";
import { TerminalRendererPolicy } from "./TerminalRendererPolicy";
import { TerminalWebGLManager } from "./TerminalWebGLManager";
import { TerminalWebGLPolicy } from "./TerminalWebGLPolicy";
import { TerminalRevealController } from "./TerminalRevealController";
import { TerminalAgentStateController } from "./TerminalAgentStateController";
import {
  TerminalRestoreController,
  type FetchAndRestoreOptions,
  type ScreenRepaintOutcome,
} from "./TerminalRestoreController";
import {
  TerminalReflowController,
  attemptRendererUnpause,
  forceXtermReflow,
  forceXtermReflowBatch,
  forceXtermRendererUnpause,
  resetRendererUnpauseBreaker,
} from "./TerminalReflowController";
import { resumeXtermRender, suspendXtermRender } from "./xtermRenderSuspension";
import { guardOverviewRulerRefresh } from "./xtermOverviewRulerGuard";
import { TerminalReconciliationWatchdog } from "./TerminalReconciliationWatchdog";
import { TerminalOutputRecovery } from "./TerminalOutputRecovery";
import { TerminalWriteController } from "./TerminalWriteController";
import { TerminalSettleWaiterRegistry } from "./TerminalSettleWaiterRegistry";
import { TerminalBurstController } from "./TerminalBurstController";
import {
  RECOVERY_NOTICE_MESSAGE,
  TerminalRecoveryNoticeController,
} from "./TerminalRecoveryNoticeController";
import {
  TerminalResizePassScheduler,
  type BatchResizeOptions,
  type ResizePassOptions,
} from "./TerminalResizePassScheduler";
import { yieldToScheduler } from "@/lib/schedulerYield";
import { reportFileLinkFailure } from "./FileLinksAddon";
import {
  installTerminalBoundListeners,
  type TerminalListenerInstallDeps,
} from "./TerminalListenerInstaller";
import { reduceScrollback, restoreScrollback } from "./TerminalScrollbackController";
import { hasUsableRenderer } from "./xtermRendererProbe";
import { DEFAULT_TERMINAL_FONT_FAMILY, onTerminalFontArrivedLate } from "@/config/terminalFont";
import { isPtyPanel } from "@shared/types/panel";
import {
  isUsableTerminalGeometry,
  normalizeTerminalGridDimension,
  type SerializedTerminalSnapshot,
  type TerminalGeometry,
} from "@shared/types/terminal";
import type { TerminalResizeResult } from "@shared/types/pty-host";
import { applyXtermReflowFastpath } from "@shared/utils/xtermReflowFastpath";
import { usePanelStore } from "@/store/panelStore";
import { usePerformanceModeStore } from "@/store/performanceModeStore";
import { logDebug, logWarn, logError } from "@/utils/logger";
import { PaintFabricCompositor } from "./paintFabric/PaintFabricCompositor";
import type { PaintSurface } from "./paintFabric/PaintSurfaceRegistry";
import { createRoundRobinPlacement } from "./paintFabric/placementPolicies";
import {
  isPaintFabricEnabled,
  isPaintFabricWorkerIngestEnabled,
  getPaintFabricSurfaceCount,
  paintFabricAuxSurfaceId,
  PRIMARY_SURFACE_ID,
} from "./paintFabric/paintFabricConfig";
import { TerminalWorkerIngestController } from "./TerminalWorkerIngestController";
import { TerminalHistoryReleaseController } from "./TerminalHistoryReleaseController";
import {
  TerminalHistoryBackfillController,
  createHistoryParser,
} from "./TerminalHistoryBackfillController";
import { PERF_MARKS } from "@shared/perf/marks";
import { markRendererPerformance } from "@/utils/performance";
import { stripAnsiAndOscCodes } from "@shared/utils/urlUtils";
import { isMouseReport, isTerminalReply } from "./inputUtils";
import { TerminalAttachRecoveryController } from "./TerminalAttachRecoveryController";

export { isNonKeyboardInput } from "./inputUtils";
// Re-exported so existing consumers (notably tests) that import
// `forceXtermReflow` from this module don't need to update their imports.
export { forceXtermReflow };

function canAutoInitializeTerminalIngest(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.electron?.terminal?.getSharedBuffers === "function"
  );
}

/**
 * How long a cached view, or a view in a hidden window, keeps its WebGL
 * contexts (#12514, #12798). The contexts are what make a switch back paint at
 * full fidelity on the first frame; releasing them at once would make every
 * quick A→B→A project or Space switch repaint on the DOM renderer while they
 * re-attach. Past the dwell the view is unlikely to be the next target, and
 * its GPU memory is worth more than the warm switch. Matches the first
 * cached-view memory purge in main (`CACHED_VIEW_PURGE_DELAY_MS`) for the same
 * reason.
 */
const SUPPRESSED_VIEW_WEBGL_RELEASE_DELAY_MS = 20_000;
// A repaint after a hidden-view skip that fails (null snapshot, a timeout, a
// competing restore taking the pane) is retried on a timer this many times;
// past that it waits for the next reactivation or its own next skip notice.
const HIDDEN_SKIP_REPAINT_TIMED_ATTEMPTS = 3;
const HIDDEN_SKIP_REPAINT_RETRY_MS = 1000;
// Long enough for a pane's history to land behind its screen; a fill still
// pending after this is searched as it stands.
const SEARCH_BACKFILL_WAIT_MS = 3000;
// A person's Redraw gives up on a host that hasn't answered by then, and the
// pane keeps what the renderer repair already drew.
const HARD_REDRAW_RESTORE_TIMEOUT_MS = 5000;
const HARD_REDRAW_RESIZE_ECHO_TIMEOUT_MS = 1000;
const HARD_REDRAW_READ_ATTEMPTS = 3;
// How long the PTY stays a row taller: long enough for a busy app's event loop
// to handle SIGWINCH and read the size, short enough to read as one redraw.
const HARD_REDRAW_NUDGE_DWELL_MS = 150;

// Cached (#12514) or in a hidden window (#12798): either way nobody can see
// these terminals, so no foreground tier, burst or WebGL context is earned.
const isViewSuppressed = (): boolean => !isProjectViewObservable();

// Daintree's own writes into the pane, outside the PTY stream. The parser
// tracker has to see them too, or it disagrees with xterm about the sequence
// the pane is in when it is next serialized.
function writeLocal(managed: ManagedTerminal, data: string): void {
  managed.parserTail?.feed(data);
  managed.terminal.write(data);
}

// Frame two of an attach reveal: every pane's layout reads run before any fit.
interface AttachSettleJob {
  id: string;
  measure: () => void;
  settle: () => void;
}

// Frame one of an attach reveal. `prepare` returns the xterm element owed the
// shared reflow flush, or null when the reveal ended early.
interface AttachRevealJob {
  id: string;
  prepare: () => HTMLElement | null;
  reveal: () => AttachSettleJob;
}

class TerminalInstanceService {
  private instances = new Map<string, ManagedTerminal>();
  private userInputEpochs = new Map<string, number>();

  /**
   * Consumers holding work against any live instance, notified on teardown.
   * Not per-id: these outlive individual instances by design. See
   * `addInstanceDestroyedListener`.
   */
  private instanceDestroyedSubscribers = new Set<(id: string) => void>();
  // In-flight creations keyed by id: concurrent getOrCreate(id) share ONE build
  // so a single id can never wire two terminalClient.onData subscriptions (see
  // getOrCreate).
  private creating = new Map<string, Promise<ManagedTerminal>>();
  // Ids destroyed WHILE a creation was in flight. createManagedTerminal consumes
  // this after its async addon load and aborts, so a panel torn down mid-build
  // never publishes a stale instance/onData listener for a dead id.
  private cancelledCreations = new Set<string>();
  private dataBuffer = new TerminalOutputIngestService(
    (id, data, chunkCount, range) => this.writeToTerminal(id, data, chunkCount, range),
    // Cached views retain their local focus id, but no pane there can receive
    // input. Keeping that stale exemption defeats batching for single-pane projects.
    () => (isProjectViewCached() ? null : usePanelStore.getState().focusedId),
    // Background drains are held both during an active wheel gesture and while
    // a keystroke echo is in flight — the same "focused feel beats background
    // throughput" contract, applied to the two sustained interactions.
    // Participants (every actively-wheeled terminal — plural, so concurrently
    // scrolled TUIs never hold each other — and the echo-pending terminal)
    // drain inline like the focused pane.
    () =>
      this.burstController.hasActiveWheelGesture() ||
      this.burstController.getEchoPendingHoldId() !== null,
    (id) =>
      this.burstController.isWheelActive(id) || this.burstController.getEchoPendingHoldId() === id,
    (id) => {
      const managed = this.instances.get(id);
      return !!managed && !managed.isAttaching && (!managed.isVisible || isProjectViewCached());
    }
  );
  private suppressedExitUntil = new Map<string, number>();
  private unseenTracker = new TerminalUnseenOutputTracker();
  private scrollbackRestoreListeners = new Set<() => void>();
  private cwdProviders = new Map<string, () => string>();
  private offscreenManager = new TerminalOffscreenManager();
  private linkHandler = new TerminalLinkHandler();
  private cachedSelections = new Map<string, string>();
  private resizeController: TerminalResizeController;
  private rendererPolicy: TerminalRendererPolicy;
  private webGLPolicy: TerminalWebGLPolicy;
  private webGLManager = new TerminalWebGLManager();
  // Coalesces "why am I slow?" diagnostics pushes (#10910): multiple tier/create/
  // destroy events in one turn collapse to a single main-process report.
  private whySlowReportScheduled = false;
  private agentStateController: TerminalAgentStateController;
  private restoreController: TerminalRestoreController;
  private reflowController: TerminalReflowController;
  private reconciliationWatchdog: TerminalReconciliationWatchdog;
  private writeController: TerminalWriteController;
  private settleWaiters: TerminalSettleWaiterRegistry;
  private burstController: TerminalBurstController;
  private recoveryNotices = new TerminalRecoveryNoticeController({
    getInstance: (id) => this.instances.get(id),
    hasUnparsedOutput: (id, managed) =>
      this.dataBuffer.getQueuedBytes(id) > 0 || (managed.pendingWrites ?? 0) > 0,
    writeLocal,
  });
  private resizePassScheduler: TerminalResizePassScheduler;
  private workerIngestController: TerminalWorkerIngestController;
  private historyRelease: TerminalHistoryReleaseController;
  private historyBackfill: TerminalHistoryBackfillController;
  private revealController: TerminalRevealController;
  private attachRecovery: TerminalAttachRecoveryController;
  private unsubTierChanged: (() => void) | null = null;
  private unsubReset: (() => void) | null = null;
  private unsubResizeResult: (() => void) | null = null;
  private unsubExit: (() => void) | null = null;
  private unsubDriveLease: (() => void) | null = null;
  private unsubCanopySizeHolds: (() => void) | null = null;
  private offVisiblePanes: (() => void) | null = null;
  /**
   * Terminals held at the PTY's grid because another frontend owns their size:
   * it drives this project (#13282), or a Canopy panel on another machine
   * holds the terminal (#14497). One controller hold each, released when
   * neither does any more.
   */
  private watchHolds = new Set<string>();
  /** Bumped by each echo for an id, so a seed read before it can't land after it. */
  private watchEchoSeq = new Map<string, number>();
  /** Held, but the PTY's grid is still unknown; retried on the next lease event. */
  private watchUnseeded = new Set<string>();
  private watchEpoch = 0;
  /**
   * Panes owed a repaint because the host skipped their output while no
   * window showed this project, with how many attempts have failed.
   */
  private hiddenSkipRepaints = new Map<string, number>();
  private hardRedraws = new WeakMap<ManagedTerminal, Promise<void>>();
  // Cancels a Redraw's host read: a pane that starts following another view
  // adopts its echoed resizes, which the read's restore window would park.
  private hardRedrawReads = new Map<string, AbortController>();
  private hiddenSkipRepaintRunning = false;
  // While reactivation re-derives every pane, the panes it queues wait for
  // its own pass, which takes visible ones first.
  private reactivationSweep = false;
  private cachedBufferReportScheduled = false;
  // A pass requested while one runs, run when it ends: the running pass may
  // already be past the pane the request was for.
  private hiddenSkipRepaintRerun: { includeExhausted: boolean } | null = null;
  private hiddenSkipRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private exitHandlers = new Map<string, (exitCode: number) => void>();
  private offViewLifecycle: () => void;
  private offViewObservability: () => void;
  private offBufferSampleRequest: (() => void) | null = null;
  /**
   * Every live service in this renderer: one, or one per surface with the
   * paint fabric on. Main keys buffer reports by webContents, so the first
   * (primary) service reports for all of them rather than each overwriting
   * the others with its own share.
   */
  private static readonly liveServices = new Set<TerminalInstanceService>();
  private suppressedWebGLReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    TerminalInstanceService.liveServices.add(this);
    this.webGLManager.onGridRendererChange((ids) => this.remeasureForGridRenderer(ids));
    // Subscribed before the reflow controller and watchdog so it runs first:
    // their `revealed` sweeps would otherwise find panes still suspended and
    // spend renderer-unpause repair attempts on them. `active` and `revealed`
    // both mean "back in the foreground" — a superseded switch only ever sends
    // `active`, and a lone `revealed` is the defensive case viewCacheState also
    // honours — and the reactivation pass is idempotent.
    this.offViewLifecycle = subscribeProjectViewLifecycle((phase) => {
      if (phase === "cached") {
        this.handleViewCached();
      } else {
        this.handleViewReactivated();
      }
    });
    // After the lifecycle listener, so a cache edge suspends painting before
    // this demotes. Fires only when the combined answer flips: caching a view
    // in a hidden window, or revealing a window whose view is still cached,
    // is no transition here.
    this.offViewObservability = subscribeProjectViewObservability((observable) => {
      if (observable) {
        this.restoreViewResources();
      } else {
        this.suppressViewResources();
      }
    });
    // On-demand buffer counts for the memory readouts (#14213). Main only asks
    // active views; a request that lands after this view was cached is
    // dropped, since the cache edge already reported.
    const events = typeof window === "undefined" ? undefined : window.electron?.events;
    if (typeof events?.on === "function") {
      this.offBufferSampleRequest = events.on("window:sample-terminal-buffers", () => {
        if (!isProjectViewCached()) this.reportWhySlowDiagnostics(true);
      });
    }

    if (canAutoInitializeTerminalIngest()) {
      void this.dataBuffer.initialize();
    }

    this.resizeController = new TerminalResizeController({
      getInstance: (id) => this.instances.get(id),
      dataBuffer: this.dataBuffer,
    });

    this.agentStateController = new TerminalAgentStateController({
      getInstance: (id) => this.instances.get(id),
    });

    this.settleWaiters = new TerminalSettleWaiterRegistry({
      getInstance: (id) => this.instances.get(id),
      triggerDeferredVisibilityWake: (id) => {
        void this.fullWakeForVisibilityRestore(id).catch((error) => {
          logWarn(`deferred fullWakeForVisibilityRestore failed for ${id}`, {
            error,
          });
        });
      },
    });

    this.restoreController = new TerminalRestoreController({
      getInstance: (id) => this.instances.get(id),
      writeData: (id, data, chunkCount, range, ackGeneration) =>
        this.writeToTerminal(id, data, chunkCount, range, ackGeneration),
    });

    this.burstController = new TerminalBurstController({
      getInstance: (id) => this.instances.get(id),
      applyRendererPolicy: (id, tier) => this.rendererPolicy.applyRendererPolicy(id, tier),
      isViewSuppressed,
      holdWebGLForScroll: (id, durationMs) => this.webGLManager.holdForScroll(id, durationMs),
    });

    this.resizePassScheduler = new TerminalResizePassScheduler({
      getInstance: (id) => this.instances.get(id),
      isResizeLocked: (id) => this.resizeController.isResizeLocked(id),
      resize: (id, width, height, options) =>
        options
          ? this.resizeController.resize(id, width, height, options)
          : this.resizeController.resize(id, width, height),
    });

    this.workerIngestController = new TerminalWorkerIngestController({
      getInstance: (id) => this.instances.get(id),
      getQueuedBytes: (id) => this.dataBuffer.getQueuedBytes(id),
      resumeFlush: (id) => this.dataBuffer.resumeFlush(id),
      incrementUnseen: (id, isScrolledBack) =>
        this.unseenTracker.incrementUnseen(id, isScrolledBack),
      fetchAndRestore: (id) => this.restoreController.fetchAndRestore(id),
      releaseHistoryBackfill: (managed) => this.historyBackfill.release(managed),
    });

    this.historyRelease = new TerminalHistoryReleaseController({
      getInstance: (id) => this.instances.get(id),
      fetchAndRestore: (id) => this.restoreController.fetchAndRestore(id),
      isViewObservable: isProjectViewObservable,
      isViewCached: isProjectViewCached,
      isWorkerIngestEnabled: isPaintFabricWorkerIngestEnabled,
      applyInputLock: (managed) => this.applyInputLock(managed),
      writeLocal,
      recoverBehindScreen: (id, managed) => this.queueCachedHistory(id, managed),
      onReleasedWhileCached: () => this.scheduleCachedBufferReport(),
    });

    this.historyBackfill = new TerminalHistoryBackfillController({
      getInstance: (id) => this.instances.get(id),
      readHistory: (id, token) => terminalClient.getSerializedState(id, { historyMark: token }),
      createParser: createHistoryParser,
      isViewCached: isProjectViewCached,
      followOutput: (id) => this.resumeAutoScroll(id),
    });

    this.writeController = new TerminalWriteController({
      getInstance: (id) => this.instances.get(id),
      acknowledgePortData: (id, bytes, chunkCount, generation, settlement) =>
        settlement
          ? terminalClient.acknowledgePortData(id, bytes, chunkCount, generation, settlement)
          : terminalClient.acknowledgePortData(id, bytes, chunkCount, generation),
      getPortAckGeneration: (id) => terminalClient.getPortAckGeneration(id),
      acknowledgeData: (id, bytes) => terminalClient.acknowledgeData(id, bytes),
      notifyWriteComplete: (id, bytes) => this.dataBuffer.notifyWriteComplete(id, bytes),
      incrementUnseen: (id, isScrolledBack, count) =>
        this.unseenTracker.incrementUnseen(id, isScrolledBack, count),
      onWrite: (id) => this.burstController.onPtyWrite(id),
    });

    this.reflowController = new TerminalReflowController({
      getInstances: () => this.instances.values(),
    });

    this.webGLPolicy = new TerminalWebGLPolicy({
      getMode: () => this.webGLManager.getMode(),
      getPinnedId: () => this.webGLManager.getPinnedId(),
      isAltBufferPinned: (id) => this.webGLManager.isAltBufferPinned(id),
      isViewSuppressed,
      isHardwareAvailable: () => this.webGLManager.isHardwareAvailable(),
    });

    this.rendererPolicy = new TerminalRendererPolicy({
      getInstance: (id) => this.instances.get(id),
      onPostWake: (id) => this.handlePostWake(id),
      onResumeFlush: (id) => this.dataBuffer.resumeFlush(id),
      applyDeferredResize: (id) => this.resizeController.applyDeferredResize(id),
      isViewSuppressed,
      onTierApplied: (id, tier, managed) => {
        // Some reveals (drag-and-drop) set visibility directly and only re-run
        // the tier policy, so this is the backstop that brings history back.
        this.historyRelease.sync(id);
        // A backgrounded pane stays fully live in the renderer — it keeps full
        // scrollback, keeps its image/link addons, and is never suspended. The
        // one deliberate carve-out is the WebGL context, released below.
        if (tier === TerminalRefreshTier.BACKGROUND) {
          // Clear the resize dedup cache so the first ResizeObserver
          // observation after the terminal returns to an active tier is
          // processed, even if the pixel width/height match the values
          // recorded before the background transition. Without this reset,
          // a container that resized while hidden (e.g. window resize during
          // bulk worktree activity) can dedup-suppress the corrective resize
          // that re-syncs xterm and the PTY on wake (issue #7741).
          //
          // Not for a cache- or hidden-window-driven demotion (#12514,
          // #12798): background window resizes scale those panes from these
          // measurements (`applyBackgroundWindowResize`).
          if (isProjectViewObservable()) {
            managed.lastWidth = 0;
            managed.lastHeight = 0;
          }
        } else {
          // Tier upgrade path: clear the reduce cooldown so the re-derive is
          // unconditional and the next shrink isn't delayed by stale state.
          // Skipped for a hidden pressure-capped pane: it climbs to BURST on
          // every output chunk, and the cap must hold until its reveal.
          if (managed.isVisible || !managed.scrollbackPressureCapped) {
            managed.lastScrollbackReduceAt = undefined;
            this.reapplyScrollbackPolicy(managed);
          }

          void this.ensureDeferredAddons(id, managed);
        }

        if (this.webGLPolicy.wantsWebGLAtTier(managed, tier)) {
          this.webGLManager.ensureContext(id, managed);
        } else if (managed.webGLHideTimer === undefined && !managed.isVisible) {
          // Standard and agent terminals are treated identically now (#11193):
          // both keep WebGL while visible — releasing causes a one-frame renderer
          // gap, and VISIBLE is an eligible tier for both. Release only happens
          // once a pane is off-screen (an ineligible tier while still visible,
          // e.g. a visible-BACKGROUND handoff, retains the live context until the
          // hide path releases it). No refresh on release: the pane is off-screen
          // here, and repainting an offscreen DOM produces a stale frame that
          // flashes on next show (#6802). Tier demotion is an authoritative
          // signal — cancel any pending hide-dwell and release. The webGLHideTimer
          // guard keeps the dwell window intact for a hidden terminal still
          // streaming at BURST: wantsWebGLAtTier returns false for off-screen
          // panes (#10671), so without it the next write's tier-apply would
          // release on frame 1 instead of after WEBGL_HIDE_DWELL_MS — defeating
          // the hide→show anti-churn dwell. Once the dwell timer fires (or never
          // armed), the guard is undefined and the release proceeds.
          this.cancelWebGLHideTimer(managed);
          this.webGLManager.releaseContext(id);
        }

        // Cursor blink is policy-driven: plain terminals run the blink timer
        // only at FOCUSED/BURST, agent terminals never. Centralised in the
        // service helper so updateOptions/applyAgentPromotion/getOrCreate all
        // reach the same answer.
        this.applyCursorBlinkPolicy(managed);

        // Tier changes shift the counts-by-tier distribution (and can flip WebGL
        // mode via the release path above) — push a fresh diagnostics sample.
        this.scheduleWhySlowReport();

        this.workerIngestController.applyWorkerIngestPolicy(id, tier, managed);
      },
    });

    this.revealController = new TerminalRevealController({
      getInstance: (id) => this.instances.get(id),
      hostHasRenderableDims: (managed) => this.hostHasRenderableDims(managed),
      ensureOpened: (id, managed) => this.ensureOpened(id, managed),
      handlePostWake: (id) => this.handlePostWake(id),
      deferGridChangeForStream: (managed, gridWouldChange) =>
        this.deferGridChangeForStream(managed, gridWouldChange),
      applyRendererPolicy: (id, tier) => this.rendererPolicy.applyRendererPolicy(id, tier),
      applyDeferredResize: (id) => this.resizeController.applyDeferredResize(id),
      lockResize: (id, locked, customTtlMs) =>
        customTtlMs === undefined
          ? this.resizeController.lockResize(id, locked)
          : this.resizeController.lockResize(id, locked, customTtlMs),
      reconcileGeometryFresh: (id) => this.resizeController.reconcileGeometryFresh(id),
      resumeFlush: (id) => this.dataBuffer.resumeFlush(id),
      checkStaleDirecting: (id) => this.agentStateController.checkStaleDirecting(id),
      shouldRestoreWebGL: (managed, opts) => this.webGLPolicy.shouldRestoreWebGL(managed, opts),
      isWebGLActive: (id) => this.webGLManager.isActive(id),
      ensureWebGL: (id, managed) => this.webGLManager.ensureContext(id, managed),
      releaseWebGL: (id) => this.webGLManager.releaseContext(id),
      repairAtlasForReactivation: (id) => this.webGLManager.repairAtlasForReactivation(id),
      cancelWebGLHideTimer: (managed) => this.cancelWebGLHideTimer(managed),
    });

    this.attachRecovery = new TerminalAttachRecoveryController({
      getInstance: (id) => this.instances.get(id),
      hostHasRenderableDims: (managed) => this.hostHasRenderableDims(managed),
      ensureOpened: (id, managed) => this.ensureOpened(id, managed),
      sharedOptions: (id) => sharedTerminalOptions(this.linkTargetFor(id)),
      makeListenerInstallDeps: () => this.makeListenerInstallDeps(),
      applyDeferredResize: (id) => this.resizeController.applyDeferredResize(id),
      drawDataLossMarker: (id, droppedBytes) => this.drawDataLossMarker(id, droppedBytes),
      cancelAttachReveal: (managed) => this.cancelAttachReveal(managed),
      clearResizeJob: (managed) => this.resizeController.clearResizeJob(managed),
      clearSettledTimer: (id) => this.resizeController.clearSettledTimer(id),
      forgetWrites: (id) => this.writeController.forget(id),
      cancelWebGLHideTimer: (managed) => this.cancelWebGLHideTimer(managed),
      onWebGLTerminalDestroyed: (id) => this.webGLManager.onTerminalDestroyed(id),
      rebindWorkerIngest: (id, managed) => this.workerIngestController.rebindTerminal(id, managed),
      reseedMirrorGeometry: (id, managed) =>
        this.workerIngestController.reseedMirrorGeometry(id, managed),
      applyRendererPolicy: (id, tier) => this.rendererPolicy.applyRendererPolicy(id, tier),
      fit: (id) => this.resizeController.fit(id, { automatic: true }),
      fetchAndRestore: (id) => this.restoreController.fetchAndRestore(id),
      notifyAttachSettled: (id) => this.settleWaiters.notifyAttachSettledWaiters(id),
    });

    const outputRecovery = new TerminalOutputRecovery({
      getInstance: (id) => this.instances.get(id),
      recoverMissingOutput: (id) => this.restoreController.recoverMissingOutput(id),
      reportUnrecoverable: (id, error) =>
        usePanelStore.getState().setScrollbackRestoreError(id, error),
    });

    // Constructed last — its deps reach every other controller. The watchdog
    // self-starts (interval + visibilitychange + pointerdown diagnostic) and
    // is torn down in dispose().
    this.reconciliationWatchdog = new TerminalReconciliationWatchdog({
      getInstances: () => this.instances.entries(),
      setVisible: (id) => this.setVisible(id, true),
      applyRendererPolicy: (id, tier) => this.rendererPolicy.applyRendererPolicy(id, tier),
      reassertActiveBackendTier: (id) => this.rendererPolicy.reassertActiveTier(id),
      getBackendTier: (id) => this.rendererPolicy.getLastBackendTier(id),
      getStalledBytes: (id) => this.dataBuffer.getStalledBytes(id),
      getQueuedBytes: (id) => this.dataBuffer.getQueuedBytes(id),
      resumeFlush: (id) => this.dataBuffer.resumeFlush(id),
      // Wake/resync machinery was removed (terminals stay fully live in the
      // background), so a wake is never in flight or pending — the watchdog's
      // stalled-byte flush guard is therefore never blocked by one.
      hasInFlightWake: () => false,
      hasPendingWake: () => false,
      isResizeTransitioning: (id) =>
        this.resizeController.isResizeLocked(id) ||
        this.resizeController.hasPendingResize(id) ||
        this.resizePassScheduler.isResizePending(id),
      isWebGLActive: (id) => this.webGLManager.isActive(id),
      shouldHaveWebGL: (managed) => this.webGLPolicy.shouldHaveActiveWebGL(managed),
      ensureWebGL: (id, managed) => this.webGLManager.ensureContext(id, managed),
      reconcileRevealGeometry: (id) => this.reconcileRevealGeometry(id),
      repairGridSplit: (id, cols, rows) => this.resizeController.repairGridSplit(id, cols, rows),
      isStoreBackgrounded: (id) => usePanelStore.getState().backgroundedTerminals.has(id),
      isStoreHidden: (id) => usePanelStore.getState().panelsById[id]?.isVisible === false,
      repairStoreVisibility: (id) => usePanelStore.getState().updateVisibility(id, true),
      probeMissingOutput: (id, managed, now) => outputRecovery.maybeProbe(id, managed, now),
    });

    // If JetBrains Mono loads after the startup timeout already opened terminals
    // against the fallback stack, repair every live grid once it arrives (#9776).
    // The service is a page-lifetime singleton, so the unsubscribe is intentionally
    // discarded — the subscription is one-shot and never needs teardown.
    onTerminalFontArrivedLate(() => this.repairFontGrid());

    // Built on first terminal, so the view may already be cached or hidden:
    // the subscriptions above only see later edges. Same order as the edges.
    if (isProjectViewCached()) this.handleViewCached();
    if (!isProjectViewObservable()) this.suppressViewResources();
  }

  /**
   * The view was cached (#12514): stop painting. Demotion and the WebGL
   * release belong to {@link suppressViewResources}, which the observability
   * edge runs next — unless the window was already hidden, in which case the
   * view is already demoted. Parsing, acknowledgements and ledgers keep
   * running — this view still receives its bytes over the project-scoped IPC
   * fallback, so reactivation is a repaint of an already-current buffer, never
   * a resync.
   *
   * That holds for a duplicate of a project open in another window too, but
   * only since #12557: the host used to suppress the fallback as soon as the
   * sibling window's MessagePort accepted a chunk, and a cached view has no
   * port of its own, so it received neither path and went permanently silent.
   */
  private handleViewCached(): void {
    // Synchronously, before a freeze can land: main never asks a cached view,
    // so these are the counts it reports until the view comes back.
    this.reportWhySlowDiagnostics(true);
    for (const [id, managed] of this.instances) {
      if (managed.isOpened) suspendXtermRender(managed.terminal);
      // Starts the cached dwell (#18368). Not left to the demotion's tier
      // callback: a pane already BACKGROUND, or a view cached in a hidden
      // window, gets no tier change.
      this.historyRelease.sync(id);
      if (managed.lastAppliedTier === TerminalRefreshTier.BACKGROUND) {
        // Already background here, so the policy would send nothing — but the
        // host keeps one cadence per terminal, and a sibling window showing
        // this project may have raised it since (its cached-view demotions
        // are dropped while it is visible). Now that this view is cached too,
        // say so again.
        this.rendererPolicy.reassertBackgroundTier(id);
      }
    }
  }

  /**
   * Resume painting. Tiers and WebGL come back through
   * {@link restoreViewResources} once the window is visible too — a view
   * reactivated in a hidden window stays demoted until it is shown.
   */
  private handleViewReactivated(): void {
    for (const managed of this.instances.values()) {
      resumeXtermRender(managed.terminal);
    }
    // Stops the cached dwell, and queues each pane on screen whose history
    // was released while cached for this pass (#18368).
    this.reactivationSweep = true;
    try {
      for (const id of this.instances.keys()) this.historyRelease.sync(id);
    } finally {
      this.reactivationSweep = false;
    }
    // After the rest of this edge: restoring tiers applies a resize deferred
    // while cached, which a screen read already in flight would park instead,
    // and the rows reserved behind that screen would then not fit.
    queueMicrotask(() => {
      if (!isProjectViewCached()) this.repaintHiddenSkips(true);
    });
  }

  /**
   * A pane whose history was released while this view was cached is shown
   * again (#18368). It takes the skipped pane's path: its screen is repainted
   * first, then the history fills rows reserved behind it, with nothing held.
   */
  private queueCachedHistory(id: string, managed: ManagedTerminal): void {
    if (!managed.cachedHistoryScreen) {
      let settle = (): void => {};
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      managed.cachedHistoryScreen = { settled, settle };
    }
    // Shown again, it gets fresh attempts, even where a skip notice already
    // spent them while it was hidden.
    this.hiddenSkipRepaints.set(id, 0);
    if (!this.reactivationSweep && !isProjectViewCached()) this.repaintHiddenSkips();
  }

  private settleCachedHistoryScreen(managed: ManagedTerminal): void {
    const screen = managed.cachedHistoryScreen;
    if (!screen) return;
    managed.cachedHistoryScreen = undefined;
    screen.settle();
  }

  // Only the attempt a search waits on lets it go: one that started before
  // the pane was shown, or that a newer notice superseded, leaves the search
  // for the attempt that repaints it next.
  private settleAttemptScreen(
    id: string,
    managed: ManagedTerminal,
    waiter: ManagedTerminal["cachedHistoryScreen"]
  ): void {
    if (!waiter || managed.cachedHistoryScreen !== waiter) return;
    if (this.hiddenSkipRepaints.has(id) && !isProjectViewCached()) return;
    this.settleCachedHistoryScreen(managed);
  }

  // The pane holds its history again, unless a newer notice owes it another
  // repaint. One still released (hidden, or kept at the floor by a pressure
  // cap) was repainted only to the floor and is owed the rest when shown.
  private settleCachedHistory(id: string, managed: ManagedTerminal): void {
    if (this.instances.get(id) !== managed || this.hiddenSkipRepaints.has(id)) return;
    if (!managed.cachedHistoryOwed) return;
    if (managed.historyReleased) {
      managed.cachedHistoryOwed = "pending";
      // Shown while it was repainted at the floor, its reveal found it queued.
      this.historyRelease.sync(id);
      return;
    }
    managed.cachedHistoryOwed = undefined;
  }

  // Main samples buffers only from active views, so a release in a cached
  // view would otherwise leave its readout at the pre-release counts. The
  // primary reports for every surface.
  private scheduleCachedBufferReport(): void {
    const primary = TerminalInstanceService.liveServices.values().next().value ?? this;
    if (primary.cachedBufferReportScheduled) return;
    primary.cachedBufferReportScheduled = true;
    queueMicrotask(() => {
      primary.cachedBufferReportScheduled = false;
      primary.reportWhySlowDiagnostics(true);
    });
  }

  /**
   * Nobody can see this view any more — it was cached, or its window was
   * hidden (another Space, minimized, fully covered; #12798). Demote every
   * terminal to BACKGROUND, which also moves the pty-host's activity polling
   * to the background cadence, and release WebGL once the dwell lapses.
   *
   * A hidden window is not a cached view: painting is left alone (Chromium
   * already stops rAF for a hidden page) and ingest is untouched, so agents
   * there keep streaming and MCP keeps reading current buffers.
   */
  private suppressViewResources(): void {
    this.clearSuppressedWebGLReleaseTimer();
    this.suppressedWebGLReleaseTimer = setTimeout(() => {
      this.suppressedWebGLReleaseTimer = null;
      // Guarded in the body: a timer the event loop already picked up survives
      // the clearTimeout on restore.
      if (isProjectViewObservable()) return;
      for (const [id, managed] of this.instances) {
        // The BACKGROUND demotion only releases off-screen panes, and a
        // suppressed view's panes are all still laid out as visible.
        this.cancelWebGLHideTimer(managed);
        this.webGLManager.releaseContext(id);
      }
    }, SUPPRESSED_VIEW_WEBGL_RELEASE_DELAY_MS);
    for (const [id, managed] of this.instances) {
      if (managed.lastAppliedTier !== TerminalRefreshTier.BACKGROUND) {
        this.rendererPolicy.applyRendererPolicy(id, TerminalRefreshTier.BACKGROUND);
      } else if (this.rendererPolicy.getLastBackendTier(id) !== "background") {
        // A cold-created BACKGROUND pane records its backend tier as "active"
        // on purpose, and the policy would send nothing for a same-tier apply.
        this.rendererPolicy.reassertBackgroundTier(id);
      }
    }
  }

  /**
   * Re-derive every tier from its provider. The tier upgrade runs the ordinary
   * background→active path (deferred resize, repaint, resume flush, WebGL
   * reacquire); the reveal controller still owns geometry reconciliation once
   * a cached view is presented.
   */
  private restoreViewResources(): void {
    this.clearSuppressedWebGLReleaseTimer();
    for (const [id, managed] of this.instances) {
      this.rendererPolicy.applyRendererPolicy(id, managed.getRefreshTier());
      // Releasing a context drops the focus pin, and nothing re-fires focus
      // for a pane that was already focused when the view was suppressed.
      if (managed.isFocused) this.webGLManager.pinFocus(id, managed);
    }
  }

  private clearSuppressedWebGLReleaseTimer(): void {
    if (this.suppressedWebGLReleaseTimer === null) return;
    clearTimeout(this.suppressedWebGLReleaseTimer);
    this.suppressedWebGLReleaseTimer = null;
  }

  // Reconcile our renderer-side dedupe baseline when the PTY host rewrites a
  // terminal's tier on its own (window connect/disconnect/project switch).
  // initializeBackendTier updates lastBackendTier without echoing back to the
  // host, so a later applyRendererPolicy correctly re-sends "active" instead of
  // dedupe-dropping it and leaving the pane frozen (issue #9778, the same-tier
  // no-op re-arm trap from #8998). Installed lazily on first terminal creation
  // — the same point onData/onExit are wired — so merely constructing the
  // singleton never reaches into terminalClient (keeps it out of the hot import
  // graph for unrelated component tests).
  private ensureHostTierSubscription(): void {
    if (this.unsubTierChanged) return;
    this.unsubTierChanged = terminalClient.onTierChanged((id, tier) => {
      this.rendererPolicy.initializeBackendTier(id, tier);
    });
    // Only a remote host's relayed port ever resets; subscribing takes the
    // repaint off terminalClient's raw data path and onto the geometry-aware
    // restore, which a local view never reaches.
    this.unsubReset = terminalClient.onReset((id, snapshot) => this.applyRemoteReset(id, snapshot));
  }

  /**
   * Repaint a terminal the remote host could not replay. terminalClient has
   * already retired the pending acks and bumped the port-ack generation, so
   * everything still held here from before the reset is output the snapshot
   * covers: the ingest queue is dropped (its chunks would otherwise be written
   * on top of the snapshot) and so are deferred chunks of older generations.
   * Deferred chunks that arrived after the reset keep their charges and are
   * replayed when the restore closes its window.
   */
  private applyRemoteReset(id: string, snapshot: SerializedTerminalSnapshot | null): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    this.dataBuffer.resetForTerminal(id);
    const generation = terminalClient.getPortAckGeneration(id);
    if (managed.deferredOutput.length > 0) {
      managed.deferredOutput = managed.deferredOutput.filter(
        (entry) => (entry.ackGeneration ?? 0) === generation
      );
    }
    // A null snapshot (no mirror, or too large to send) and an empty one both
    // mean a cleared screen followed by live output; either way the reset must
    // supersede any restore still in flight.
    void this.restoreController.applyReset(
      id,
      snapshot?.data ?? null,
      snapshot ? { cols: snapshot.cols, rows: snapshot.rows } : undefined,
      snapshot?.continuation
    );
  }

  setGPUHardwareAvailable(available: boolean): void {
    this.webGLManager.setHardwareAvailable(available);
  }

  // Triggered when the renderer receives a new ResourceProfilePayload — the
  // thresholds have already been written into TerminalWebGLConfig by the time
  // this runs, so we just nudge the manager to re-check its mode against the
  // new band. Without this, a profile downgrade can leave more wants on WebGL
  // than the new upper allows until the next consumer event happens to land.
  refreshWebGLMode(): void {
    this.webGLManager.refreshMode();
  }

  /**
   * `automatic` marks input the app typed on the user's behalf (a dropped
   * file's path landing): it still counts as activity, but leaves the input
   * epoch alone so it cannot make other pending drops look overtaken.
   */
  notifyUserInput(
    id: string,
    data = "",
    options: { automatic?: boolean; takesSize?: boolean } = {}
  ): void {
    // A fleet follower is told about the origin's raw input, which can be a
    // reply or a mouse report rather than anything the user typed.
    if (!options.automatic && !isTerminalReply(data) && !isMouseReport(data)) {
      this.noteUserInput(id);
    }
    // What skips xterm's onData: Return, a word jump, a paste, the pane's own
    // composer. Input that reached this terminal without anyone at the pane says so.
    if (options.takesSize !== false && !options.automatic) takeCanopySize(id);
    this.onUserInput(id, data);
  }

  notifyComposerDraft(id: string): void {
    this.onUserInput(id, "", true);
  }

  releaseComposerDraft(id: string): void {
    this.agentStateController.releaseComposerDraft(id);
  }

  /**
   * Advances each time the user types into, or submits to, this terminal. A
   * drop that lands after a slow upload compares it with the value at the
   * gesture, so it never types a path into input the user has since changed.
   */
  getUserInputEpoch(id: string): number {
    return this.userInputEpochs.get(id) ?? 0;
  }

  /** Records that the user changed this terminal's input, without the activity side effects. */
  noteUserInput(id: string): void {
    this.userInputEpochs.set(id, this.getUserInputEpoch(id) + 1);
  }

  notifyEnterPressed(id: string): void {
    this.onEnterPressed(id);
  }

  /**
   * Builds the deps surface consumed by `installTerminalBoundListeners`. The
   * create path (`getOrCreate`) installs the terminal-bound listener set by
   * passing this through, so adding a new terminal-bound listener is a
   * one-edit operation in `TerminalListenerInstaller.ts`.
   */
  private makeListenerInstallDeps(): TerminalListenerInstallDeps {
    return {
      onBufferModeChange: (id, isAltBuffer) => this.handleBufferModeChange(id, isAltBuffer),
      onPaddingPaintChange: (id, paint) => this.handlePaddingPaintChange(id, paint),
      isWebGLActive: (id) => this.webGLManager.isActive(id),
      notifyParsed: (id) => this.dataBuffer.notifyParsed(id),
      scrollToBottomSafe: (managed) => this.scrollToBottomSafe(managed),
      updateScrollState: (id, isScrolledBack) =>
        this.unseenTracker.updateScrollState(id, isScrolledBack),
      clearUnseen: (id, fromUser) => this.unseenTracker.clearUnseen(id, fromUser),
      holdUnseen: (id) => this.unseenTracker.holdUnseen(id),
      releaseUnseen: (id, count) => this.unseenTracker.releaseUnseen(id, count),
      onWriteParsedReflow: (managed) => this.maybeReflowTerminal(managed),
      setCachedSelection: (id, selection) => this.cachedSelections.set(id, selection),
      deleteCachedSelection: (id) => this.cachedSelections.delete(id),
      getCachedSelection: (id) => this.cachedSelections.get(id),
      getBracketedPasteMode: (id) =>
        this.instances.get(id)?.terminal.modes.bracketedPasteMode ?? false,
      isDisposed: (id) => !this.instances.has(id),
      isInputLocked: (id) => this.instances.get(id)?.isInputLocked ?? false,
      notifyUserInput: (id) => this.notifyUserInput(id),
      clearDirectingState: (id, trigger) =>
        this.agentStateController.clearDirectingState(id, trigger),
      onUserInput: (id, data) => this.onUserInput(id, data),
      noteUserInput: (id) => this.noteUserInput(id),
      onActiveWheel: (id) => this.burstController.onActiveWheel(id),
      onUserScrollIntent: (id) => this.burstController.onUserScrollIntent(id),
      onEnterPressed: (id) => this.onEnterPressed(id),
    };
  }

  /**
   * Returns the text of the currently-hovered link, if any. Used by the
   * right-click context menu to show "Open Link"/"Copy Link Address" based
   * on the same detection xterm uses (WebLinksAddon, FileLinksAddon, OSC 8).
   */
  getHoveredLinkText(id: string): string | null {
    return this.instances.get(id)?.hoveredLink?.text ?? null;
  }

  /**
   * Returns the resolved absolute path of the currently-hovered link when it's
   * a file or directory link (not a URL / OSC 8 link), else null. Used by the
   * right-click context menu to show a "Reveal in Finder" item only for
   * genuine on-disk paths — revealing works identically for both kinds.
   * Distinct from {@link getHoveredLinkText}, which returns the raw matched
   * text for any link kind.
   */
  getHoveredFilePath(id: string): string | null {
    const link = this.instances.get(id)?.hoveredLink;
    return link?.kind === "file" || link?.kind === "directory" ? (link.absolutePath ?? null) : null;
  }

  /**
   * Which of the two on-disk kinds {@link getHoveredFilePath} matched, or null
   * when no path is hovered. Reveal treats them identically, but the file
   * browser doesn't: a directory is expanded as well as selected, so the menu
   * has to pass the kind through rather than guessing (#11483).
   */
  getHoveredFileKind(id: string): "file" | "directory" | null {
    const link = this.instances.get(id)?.hoveredLink;
    return link?.kind === "file" || link?.kind === "directory" ? link.kind : null;
  }

  /**
   * Opens the currently-hovered link by delegating to its own activate()
   * method. File links route through the actionService (file.view); URL and
   * OSC 8 links route through TerminalLinkHandler (localhost → browser panel
   * when modifier pressed, external open otherwise).
   *
   * Async defensively: today's `FileLink.activate` returns void and owns
   * its own `.then/.catch` (so the leaf-level notify() fires there), but
   * a future `ILink` implementation may return a Promise — a sync
   * try/catch would silently drop that rejection, so we wrap with await
   * to keep the contract future-proof (#9925).
   */
  async openHoveredLink(id: string, event?: MouseEvent): Promise<void> {
    const managed = this.instances.get(id);
    const link = managed?.hoveredLink;
    if (!link) return;
    const mouseEvent = event ?? new MouseEvent("click");
    try {
      await Promise.resolve(link.activate(mouseEvent, link.text));
    } catch (error) {
      reportFileLinkFailure("Failed to activate hovered link", error, link.text);
    }
  }

  /**
   * The plugin the hovered URL would go to, or null when none claims it or
   * nothing URL-like is hovered. Read when the context menu opens, so it can
   * name the plugin and still offer the external browser.
   */
  getHoveredLinkPluginName(id: string): string | null {
    return hoveredUrlPluginName({ terminalId: id }, this.instances.get(id)?.hoveredLink ?? null);
  }

  /**
   * Opens a URL the context menu captured when it opened: the hover itself is
   * gone by the time an item is chosen. `external` skips any plugin that
   * claims it — the escape hatch every URL keeps (#13798).
   */
  openLink(id: string, url: string, options?: OpenLinkOptions): void {
    this.linkHandler.openLink(url, id, undefined, options);
  }

  /**
   * Thin delegate to {@link TerminalReflowController.maybeReflow}. Kept on
   * the service for the existing test fixtures that cast the service to a
   * structural type containing this method.
   */
  private maybeReflowTerminal(managed: ManagedTerminal): void {
    this.reflowController.maybeReflow(managed);
  }

  /**
   * Resolves the correct cursorBlink value for a terminal based on its agent
   * identity and current tier. Single source of truth for the blink policy:
   * — agent terminals (`runtimeAgentId` set, including runtime-promoted ones):
   *   always off (the blink timer's eyeball-attractor behaviour fights the
   *   agent state machine's own indicators).
   * — plain terminals: on only at FOCUSED/BURST. Off at VISIBLE/BACKGROUND so
   *   the xterm CursorBlinkStateManager `setInterval` doesn't run in
   *   non-focused splits or background tabs.
   *
   * Falls back to the live `getRefreshTier()` provider when `lastAppliedTier`
   * hasn't been recorded yet (initial-create path before the first
   * `applyRendererPolicy` cycle completes).
   */
  private applyCursorBlinkPolicy(managed: ManagedTerminal): void {
    const desired = (() => {
      if (managed.runtimeAgentId) return false;
      const tier =
        managed.lastAppliedTier ?? managed.getRefreshTier?.() ?? TerminalRefreshTier.FOCUSED;
      return tier === TerminalRefreshTier.FOCUSED || tier === TerminalRefreshTier.BURST;
    })();
    if (managed.terminal.options.cursorBlink !== desired) {
      managed.terminal.options.cursorBlink = desired;
    }
  }

  private onUserInput(id: string, data: string, composerDraft = false): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    this.rendererPolicy.applyRendererPolicy(id, TerminalRefreshTier.BURST);
    this.burstController.onEchoPendingInput(id);

    // A paused-backpressure pane shows a "Paused" pill; typing should refresh
    // it promptly. Fire a wake() repaint, mirroring the focus path — the held
    // backpressure token auto-resumes on the flow-control path (the live
    // renderer drains and acks bytes → host acknowledge-data → tryResume).
    // Skip backgrounded terminals (the #9906 guard). Read the panel snapshot
    // once so the fields can't diverge. resource-governor pauses are
    // intentionally excluded — only the backpressure family auto-resumes on
    // drain, so a repaint there would not release the hold (#10669).
    const panelState = usePanelStore.getState();
    const panel = panelState.panelsById[id];
    if (
      panel &&
      isPtyPanel(panel) &&
      panel.flowStatus === "paused-backpressure" &&
      !panelState.backgroundedTerminals.has(id)
    ) {
      this.wake(id);
    }

    if (managed.inputBurstTimer !== undefined) {
      clearTimeout(managed.inputBurstTimer);
    }
    managed.inputBurstTimer = window.setTimeout(() => {
      const current = this.instances.get(id);
      if (!current) return;
      current.inputBurstTimer = undefined;
      this.rendererPolicy.applyRendererPolicy(id, current.getRefreshTier());
    }, 1000);

    if (composerDraft) {
      this.agentStateController.onComposerDraft(id);
    } else {
      this.agentStateController.onUserInput(id, data);
    }
  }

  private onEnterPressed(id: string): void {
    this.agentStateController.onEnterPressed(id);
  }

  clearDirectingState(id: string, trigger?: string): void {
    this.agentStateController.clearDirectingState(id, trigger);
  }

  async prewarmTerminal(
    id: string,
    launchAgentId: string | undefined,
    options: ConstructorParameters<typeof Terminal>[0],
    params: { offscreen?: boolean; widthPx?: number; heightPx?: number } = {}
  ): Promise<ManagedTerminal> {
    const managed = await this.getOrCreate(
      id,
      launchAgentId,
      options,
      () => TerminalRefreshTier.BACKGROUND,
      undefined
    );

    if (!params.offscreen) {
      return managed;
    }

    const widthPx = params.widthPx ?? 800;
    const heightPx = params.heightPx ?? 600;
    const slot = this.offscreenManager.getOrCreateOffscreenSlot(id, widthPx, heightPx);
    this.attach(id, slot);

    this.resizeController.fit(id, { automatic: true });
    return managed;
  }

  suppressNextExit(id: string, ttlMs: number = 2000): void {
    this.suppressedExitUntil.set(id, Date.now() + ttlMs);
  }

  private shouldSuppressExit(id: string): boolean {
    const until = this.suppressedExitUntil.get(id);
    if (!until) return false;
    if (Date.now() > until) {
      this.suppressedExitUntil.delete(id);
      return false;
    }
    this.suppressedExitUntil.delete(id);
    return true;
  }

  stopPolling(): void {
    this.dataBuffer.stopPolling();
  }

  /**
   * Thin delegate to {@link TerminalWriteController.write}. Kept on the
   * service for the existing test fixtures that cast the service to a
   * structural type containing this method.
   */
  private writeToTerminal(
    id: string,
    data: string | Uint8Array,
    chunkCount = 1,
    range?: StreamRange,
    ackGeneration?: number
  ): void {
    this.recoveryNotices.noteOutput(id, data);
    if (ackGeneration !== undefined)
      this.writeController.write(id, data, chunkCount, range, ackGeneration);
    else if (range) this.writeController.write(id, data, chunkCount, range);
    else this.writeController.write(id, data, chunkCount);
  }

  setVisible(id: string, isVisible: boolean, expectedGeneration?: number): void {
    const wasVisible = this.instances.get(id)?.isVisible;
    this.revealController.setVisible(id, isVisible, expectedGeneration);
    this.historyRelease.sync(id);
    noteVisiblePanesChanged();
    const managed = this.instances.get(id);
    // A pane revealed mid-stream can stay at BURST, so the tier-upgrade
    // re-derive never fires; lift its pressure cap here instead.
    if (managed?.scrollbackPressureCapped && wasVisible === false && managed.isVisible) {
      managed.lastScrollbackReduceAt = undefined;
      this.reapplyScrollbackPolicy(managed);
    }
    if (
      isVisible &&
      managed?.isVisible &&
      !managed.isAttaching &&
      (expectedGeneration === undefined || managed.attachGeneration === expectedGeneration)
    ) {
      this.dataBuffer.resumeFlush(id);
    }
  }

  lockResize(id: string, locked: boolean, customTtlMs?: number): void {
    this.resizeController.lockResize(id, locked, customTtlMs);
  }

  private layoutTransitionTimer: number | undefined;
  private layoutTransitionDeadline = 0;
  private readonly layoutTransitionPendingIds = new Set<string>();

  suppressResizesDuringLayoutTransition(panelIds: string[], durationMs: number): void {
    if (panelIds.length === 0) return;

    // Dead-man fallback that outlives the timer-driven unlock below. The +150
    // margin (vs the +100 it covered before) spans XtermAdapter's ~50ms
    // ResizeObserver debounce plus its rAF: an observer entry queued a frame
    // before the transition settles fires its resize() ~50ms later, which must
    // still land inside the lock window — otherwise it slips through as a
    // post-transition SIGWINCH (#10693).
    const safetyTtl = durationMs + 150;
    for (const id of panelIds) {
      this.resizeController.lockResize(id, true, safetyTtl);
      this.layoutTransitionPendingIds.add(id);
    }

    // One service-wide timer serves every overlapping transition, so a second
    // arm must not simply replace the first: the ids it doesn't name would be
    // unlocked by their TTL and never corrected, because the TTL only stops
    // `isResizeLocked` reporting — it schedules nothing (#12264). The pending
    // set is therefore the union of every arm still owed a pass, and the
    // deadline is the latest of them, so a short transition layered on a long
    // one can't cut the long one's window short.
    const deadline = Date.now() + durationMs;
    if (this.layoutTransitionTimer !== undefined) {
      if (deadline <= this.layoutTransitionDeadline) return;
      clearTimeout(this.layoutTransitionTimer);
    }
    this.layoutTransitionDeadline = deadline;

    this.layoutTransitionTimer = window.setTimeout(() => {
      this.layoutTransitionTimer = undefined;
      this.layoutTransitionDeadline = 0;
      const ids = [...this.layoutTransitionPendingIds];
      this.layoutTransitionPendingIds.clear();
      for (const id of ids) {
        if (!this.instances.has(id)) continue;
        this.resizeController.lockResize(id, false);
      }
      // ResizeObserver doesn't retroactively fire when a lock releases, so a
      // corrective pass is required to pick up the post-transition geometry.
      // runResizePass chunks the work and yields between terminals so a
      // post-transition correction never freezes the renderer, and a later
      // close/open supersedes it cleanly (#8597). The grid hook
      // (useContentGridContext) also schedules a pass ~50ms later when grid
      // deps change; the resize() dedup guard absorbs the overlap.
      this.runResizePass(ids);
    }, durationMs);
  }

  private projectSwitchArmSeq = 0;
  private readonly projectSwitchTimers = new Set<number>();
  private readonly projectSwitchRedrawQueue = new Map<string, ManagedTerminal>();
  private projectSwitchRedrawDraining = false;
  private projectSwitchRedrawEpoch = 0;

  suppressResizesDuringProjectSwitch(panelIds: string[], durationMs: number): void {
    // One timer per arm, not per terminal: every id in the arm shares the same
    // deadline, and a per-terminal timer set fired them all in one task — a
    // resetRenderer per pane back to back, a long task right after the switch.
    const token = ++this.projectSwitchArmSeq;
    const armed: string[] = [];
    for (const id of panelIds) {
      const instance = this.instances.get(id);
      if (!instance) continue;
      instance.isResizeSuppressed = true;
      instance.resizeSuppressionEndTime = Date.now() + durationMs;
      instance.resizeSuppressionToken = token;
      this.resizeController.lockResize(id, true, durationMs);
      armed.push(id);
    }
    if (armed.length === 0) return;

    const timer = window.setTimeout(() => {
      this.projectSwitchTimers.delete(timer);
      const due: Array<[string, ManagedTerminal]> = [];
      for (const id of armed) {
        // Re-fetch: the instance can be disposed/replaced between arming and
        // firing, and a later arm or clearResizeSuppression takes ownership.
        const current = this.instances.get(id);
        if (!current || current.resizeSuppressionToken !== token) continue;
        current.isResizeSuppressed = false;
        current.resizeSuppressionEndTime = undefined;
        current.resizeSuppressionToken = undefined;
        // Unlocking can replay a stashed background resize; a throw there must
        // not strand the rest of the arm, which no longer has timers of its own.
        try {
          this.resizeController.lockResize(id, false);
        } catch (error) {
          logError("project-switch resize unlock failed", error, { id });
        }
        due.push([id, current]);
      }
      this.queueProjectSwitchRedraws(due);
    }, durationMs);
    this.projectSwitchTimers.add(timer);
  }

  private queueProjectSwitchRedraws(due: Array<[string, ManagedTerminal]>): void {
    for (const [id, managed] of due) this.projectSwitchRedrawQueue.set(id, managed);
    if (this.projectSwitchRedrawDraining || this.projectSwitchRedrawQueue.size === 0) return;
    this.projectSwitchRedrawDraining = true;
    void this.drainProjectSwitchRedraws()
      .catch((error) => logError("project-switch redraw pass failed", error))
      .finally(() => {
        this.projectSwitchRedrawDraining = false;
        // Ids queued while a superseded drain was winding down.
        if (this.projectSwitchRedrawQueue.size > 0) this.queueProjectSwitchRedraws([]);
      });
  }

  /**
   * One redraw per task, focused pane first, yielding between panes — the
   * same shape as runResizePass. The first redraw runs synchronously in the
   * suppression timer's task, so a single-pane switch is unchanged.
   */
  private async drainProjectSwitchRedraws(): Promise<void> {
    const queue = this.projectSwitchRedrawQueue;
    const epoch = this.projectSwitchRedrawEpoch;
    while (queue.size > 0) {
      if (epoch !== this.projectSwitchRedrawEpoch) return;
      const focusedId = usePanelStore.getState().focusedId;
      const id =
        focusedId && queue.has(focusedId) ? focusedId : (queue.keys().next().value as string);
      const managed = queue.get(id)!;
      queue.delete(id);
      this.redrawAfterProjectSwitch(id, managed);
      if (queue.size > 0) await yieldToScheduler();
    }
  }

  private redrawAfterProjectSwitch(id: string, managed: ManagedTerminal): void {
    if (this.instances.get(id) !== managed) return;
    // Re-armed by a later switch while queued: that arm's clear owns the redraw.
    if (managed.isResizeSuppressed) return;
    // Guaranteed post-switch redraw. The reveal repaint and its rAF
    // backstops all fire INSIDE this suppression window, where the renderer
    // can still be mid-settle and a stale `isVisible` can no-op the
    // visibility-guarded reveal path. Now that suppression and the resize
    // lock are gone and the reconciliation watchdog (which skips suppressed
    // terminals) re-engages, run the exact recovery a user gets by clicking
    // "Redraw": resetRenderer has no isVisible guard and its fit() is no
    // longer lock-gated, so it corrects both a stale grid (garbled wrapping)
    // and a paused/garbled renderer.
    //
    // Rule #1 (#10632): the obligation must be PRESERVED whenever the redraw
    // did NOT actually run — not just when the host is detached. On a dwell
    // longer than the suppression window this timer fires while the outgoing
    // view is still non-renderable (detached, occluded zero box,
    // content-visibility:hidden, or a transitional sub-50px box), where
    // resetRenderer self-skips and the one-shot recovery would be SILENTLY
    // SPENT. resetRenderer now reports whether it ran; if it didn't (host
    // not foreground-renderable, OR renderable but below its >=50px floor),
    // hand the obligation to the reconciliation watchdog, which runs the
    // closed-loop repair once DOM geometry proves the pane on-screen. Owned
    // by the current attachGeneration so a later re-attach can supersede it.
    const ran = this.hostHasRenderableDims(managed) ? this.resetRenderer(id) : false;
    if (!ran) {
      managed.revealPendingRepair = true;
      managed.revealPendingGeneration = managed.attachGeneration;
    }
  }

  /**
   * One process-wide listener for PTY resize echoes, armed on the first
   * terminal rather than in the constructor: the service is built at module
   * scope, where `window.electron` does not exist yet under Node test
   * environments.
   */
  private ensureResizeResultSubscription(): void {
    if (this.unsubResizeResult) return;
    this.unsubResizeResult = terminalClient.onResizeResult((id, result) => {
      this.recordPtyResizeResult(id, result);
    });
  }

  /**
   * One process-wide PTY exit listener routed by id. The preload event bus calls
   * every subscriber across the contextBridge per event, so a listener per
   * terminal made each exit O(N) and closing a project's N terminals O(N²).
   */
  private ensureExitSubscription(): void {
    if (this.unsubExit) return;
    this.unsubExit = terminalClient.onExit((id, exitCode) => {
      this.exitHandlers.get(id)?.(exitCode);
    });
  }

  /**
   * Store the geometry the PTY reports holding. A new PTY incarnation retires
   * the previous one's divergence history — the counter describes one live
   * backend process, not the pane.
   */
  private recordPtyResizeResult(id: string, result: TerminalResizeResult): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    if (managed.ptyGeometryDivergenceGeneration !== result.launchGeneration) {
      managed.ptyGeometryDivergenceGeneration = result.launchGeneration ?? undefined;
      managed.ptyGeometryDivergenceCount = 0;
      managed.ptyGeometryDivergenceSignature = undefined;
    }
    managed.lastPtyResizeResult = result;
    managed.ptyReplyCurrent = true;

    if (this.watchHolds.has(id) && result.appliedCols !== null && result.appliedRows !== null) {
      this.watchEchoSeq.set(id, (this.watchEchoSeq.get(id) ?? 0) + 1);
      this.watchUnseeded.delete(id);
      this.resizeController.adoptPtyGeometry(id, result.appliedCols, result.appliedRows);
    }
  }

  private ensureDriveLeaseSubscription(): void {
    if (this.unsubDriveLease) return;
    this.unsubDriveLease = subscribeDriveLeaseSnapshot(() => this.syncWatchMode());
    this.unsubCanopySizeHolds = subscribeCanopySizeHolds(() => this.syncWatchMode());
  }

  /**
   * The terminals this service shows in a pane: what main lets size their PTY
   * ahead of Canopy. A pane the dock parked stays mounted and can keep its last
   * visible reading, so the engine is asked whether it renders at all.
   */
  private *visiblePaneIds(): Iterable<string> {
    for (const [id, managed] of this.instances) {
      if (!managed.isVisible || managed.isDetached) continue;
      const host = managed.hostElement;
      if (!host.isConnected) continue;
      if (typeof host.checkVisibility === "function" && !host.checkVisibility()) continue;
      yield id;
    }
  }

  /**
   * Another frontend drives this project. Its resizes are the only ones the
   * PTY takes, so this view draws each terminal at the PTY's grid instead of
   * fitting its own panes. No lease at all is ordinary local use.
   */
  private isWatching(): boolean {
    const lease = getDriveLeaseSnapshot();
    return lease !== null && !lease.drivingHere && lease.holder !== null;
  }

  private followsPty(id: string): boolean {
    return this.isWatching() || isCanopySizeHeld(id);
  }

  private syncWatchMode(): void {
    if (!this.isWatching()) this.watchEpoch += 1;
    // A seed that failed (the link dropped mid-read) gets another go on the
    // next lease answer, which a reconnect always brings.
    const retry = [...this.watchUnseeded];
    this.stopWatching([...this.watchHolds].filter((id) => !this.followsPty(id)));
    this.instances.forEach((managed, id) => {
      if (this.followsPty(id)) this.watchTerminal(id, managed);
    });
    for (const id of retry) if (this.watchHolds.has(id)) this.seedWatchedGeometry(id);
  }

  private watchTerminal(id: string, managed: ManagedTerminal): void {
    if (this.watchHolds.has(id)) return;
    this.hardRedrawReads.get(id)?.abort();
    this.resizeController.holdGeometry(id);
    this.watchHolds.add(id);
    this.watchUnseeded.add(id);
    const echo = managed.lastPtyResizeResult;
    if (echo && echo.appliedCols !== null && echo.appliedRows !== null) {
      this.resizeController.adoptPtyGeometry(id, echo.appliedCols, echo.appliedRows);
    }
    // The driver may not resize again for a long time, so ask the host where
    // the PTY sits now rather than wait for its next echo.
    this.seedWatchedGeometry(id);
  }

  /**
   * Read where the PTY sits now. Dropped if anything newer spoke for this
   * terminal meanwhile: an echo, a take-over, or a new instance under the id.
   */
  private seedWatchedGeometry(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    const epoch = this.watchEpoch;
    const seq = this.watchEchoSeq.get(id) ?? 0;
    terminalClient
      .getInfo(id)
      .then((info) => {
        if (
          epoch !== this.watchEpoch ||
          this.instances.get(id) !== managed ||
          (this.watchEchoSeq.get(id) ?? 0) !== seq ||
          !this.watchHolds.has(id)
        ) {
          return;
        }
        this.watchUnseeded.delete(id);
        if (!info.ptyCols || !info.ptyRows) return;
        this.resizeController.adoptPtyGeometry(id, info.ptyCols, info.ptyRows);
      })
      .catch((error: unknown) => {
        logWarn("[TerminalInstanceService] Couldn't read the PTY grid to watch at", {
          id,
          error,
        });
      });
  }

  /**
   * This view sizes these panes again (it took the project over, the lease is
   * gone, or Canopy let the terminal go): re-fit each to its own box and send
   * that to the PTY, in one pass so the panes don't supersede one another's.
   */
  private stopWatching(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const refit: string[] = [];
    for (const id of ids) {
      const managed = this.instances.get(id);
      if (managed) {
        // The PTY was last sized by the other frontend, and the pane's box was
        // never applied while held: no cache may dedup the re-fit away, even
        // where the pane's grid is the one xterm already holds. A pane still
        // locked carries this to whichever pass frees it.
        managed.lastWidth = 0;
        managed.lastHeight = 0;
        managed.reassertPtyGrid = true;
        this.resizeController.invalidatePtyGrid(id);
      }
      this.watchHolds.delete(id);
      this.watchEchoSeq.delete(id);
      this.watchUnseeded.delete(id);
      if (this.resizeController.releaseGeometry(id) && managed) refit.push(id);
    }
    if (refit.length > 0) this.runResizePass(refit, { immediate: true });
  }

  /**
   * Drop the echo when the backend that produced it is gone. The renderer keeps
   * resizing a pane whose PTY has exited (or whose host has crashed) and no new
   * echo can arrive to correct the record, so the watchdog would otherwise
   * compare a dead process's geometry against a live xterm grid and blame the
   * split on a PTY that no longer exists — precisely when the log is the
   * diagnostic surface. Unknown geometry, not stale geometry.
   */
  private clearPtyGeometryEcho(managed: ManagedTerminal): void {
    managed.lastPtyResizeResult = undefined;
    managed.ptyGeometryDivergenceSignature = undefined;
  }

  /**
   * Every live pane loses its geometry echo when the pty-host dies: no PTY
   * survives the crash, and the recovered host re-spawns under fresh launch
   * generations. Called on the crash, not on recovery — the renderer keeps
   * resizing panes for the whole outage, which is the window the stale echo
   * would be misread in.
   */
  handleBackendCrash(): void {
    // A notice still waiting on the host that just died would announce a
    // reconnection that hasn't happened; the next recovery schedules afresh.
    this.recoveryNotices.cancelAll();
    this.instances.forEach((managed) => this.clearPtyGeometryEcho(managed));
  }

  setTargetSize(id: string, cols: number, rows: number): void {
    const instance = this.instances.get(id);
    if (!instance) return;

    // Shared ceiling, not a local 500: a restored pane that legitimately
    // exceeds it must not silently keep the previous target and boot the PTY at
    // a geometry xterm never adopts (#11641). Shared FLOOR for the same reason
    // one layer down — a parked target is what the attach rAF applies instead
    // of measuring, so a collapsed grid parked here boots the pane into it
    // (#12442). Only the collapse floor: hydration parks a surviving PTY's real
    // geometry here, and a small pane's true size must reach the constructor.
    if (isUsableTerminalGeometry({ cols, rows })) {
      instance.targetCols = cols;
      instance.targetRows = rows;
    }
  }

  clearResizeSuppression(id: string): void {
    const instance = this.instances.get(id);
    if (!instance) return;

    instance.resizeSuppressionToken = undefined;
    instance.isResizeSuppressed = false;
    instance.resizeSuppressionEndTime = undefined;
    this.resizeController.lockResize(id, false);
  }

  wake(id: string): boolean {
    return this.revealController.wake(id);
  }

  wakeForFocus(id: string): void {
    this.revealController.wakeForFocus(id);
  }

  fullWakeForVisibilityRestore(id: string): Promise<void> {
    return this.revealController.fullWakeForVisibilityRestore(id);
  }

  repaintForReveal(id: string, opts?: { trustDomVisibility?: boolean }): boolean {
    return this.revealController.repaintForReveal(id, opts);
  }

  reconcileRevealGeometry(id: string): boolean {
    return this.revealController.reconcileRevealGeometry(id);
  }

  revealTerminal(id: string): Promise<boolean> {
    return this.revealController.revealTerminal(id);
  }

  /**
   * Signal a PTY data-loss discontinuity at the point where the pty-host
   * discarded bytes from the IPC fallback queue. Instead of writing a styled
   * ANSI line directly (which embeds presentation in the wire format and can't
   * be asserted in WebGL-disabled E2E), this writes a structured private-use
   * OSC 57301 sequence carrying the dropped byte count and a reason code. The
   * handler registered in `TerminalParserHandler` parses it and fires the
   * `onDataLoss` callback wired in `getOrCreate`, which draws the yellow
   * marker. The leading `\x18` (CAN) cancels any partial in-progress escape
   * sequence so the OSC parses cleanly mid-stream.
   */
  injectDataLossMarker(id: string, droppedBytes: number): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    writeLocal(managed, `\x18\x1b]57301;${droppedBytes};backpressure\x07`);
  }

  /**
   * The host stopped sending this pane live output while no window showed
   * its project (#16497). Nothing is lost — the host mirror has it — so the
   * pane repaints from the host snapshot once this view is back, instead of
   * carrying a discontinuity marker. A view already back repaints now: the
   * notice can trail the reactivation, and a skip after a repaint's snapshot
   * request is reported again.
   */
  noteHiddenOutputSkipped(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    // History read for the old screen no longer has a place behind the next
    // one, and its blank rows must not wait on that repaint succeeding.
    this.historyBackfill.release(managed);
    this.hiddenSkipRepaints.set(id, 0);
    if (!isProjectViewCached()) this.repaintHiddenSkips();
  }

  /**
   * Every marked pane's screen first, then the history behind each (#18363).
   * A screen is a few dozen rows and the history can be the whole scrollback,
   * so every pane a reveal finds stale shows its current screen before any of
   * them gets its history. One restore at a time, visible panes first: each
   * writes a snapshot into its xterm. The history goes into rows reserved
   * behind the screen, without a reset or any hold (#18366); a pane whose rows
   * can't be placed exactly takes a full restore instead. A pane whose screen
   * or history fails, or whose view is cached again before its history lands,
   * keeps its obligation and repaints both next time.
   */
  private repaintHiddenSkips(includeExhausted = false): void {
    if (this.hiddenSkipRepaintRunning) {
      this.hiddenSkipRepaintRerun = {
        includeExhausted: includeExhausted || !!this.hiddenSkipRepaintRerun?.includeExhausted,
      };
      return;
    }
    this.hiddenSkipRepaintRunning = true;
    // Keyed by the instance the attempt ran against, so a failure never
    // carries over to a pane recreated under the same id.
    const failed = new Map<string, { managed: ManagedTerminal; failures: number }>();
    const historyOwed = new Map<
      string,
      {
        managed: ManagedTerminal;
        failures: number;
        waiter: ManagedTerminal["cachedHistoryScreen"];
      }
    >();
    // Searches still waiting for a history with no rows reserved behind its
    // screen, released once that history has been tried.
    const searchesWaiting = new Map<
      string,
      { managed: ManagedTerminal; waiter: ManagedTerminal["cachedHistoryScreen"] }
    >();
    void (async () => {
      try {
        // Also takes ids marked while an earlier one restores.
        for (let next = this.takeHiddenSkip(includeExhausted); next;) {
          const [id, failures] = next;
          // The latest attempt's outcome is the one that counts.
          failed.delete(id);
          historyOwed.delete(id);
          const managed = this.instances.get(id);
          // The worker mirror paints its own snapshots, which a host repaint
          // would race; history release stays out of worker mode for the same
          // reason.
          if (managed && !this.workerIngestController.getIngest(id)?.shouldDivert()) {
            const waiter = managed.cachedHistoryScreen;
            const outcome = await this.repaintSkippedScreen(id, managed);
            // Reserved rows are in place for a search to wait on instead.
            if (outcome !== "history-owed" || managed.historyBackfill) {
              this.settleAttemptScreen(id, managed, waiter);
            } else if (waiter) {
              searchesWaiting.set(id, { managed, waiter });
            }
            if (outcome === "failed") failed.set(id, { managed, failures: failures + 1 });
            else if (outcome === "history-owed") {
              historyOwed.set(id, { managed, failures, waiter });
            } else this.settleCachedHistory(id, managed);
          }
          next = isProjectViewCached() ? undefined : this.takeHiddenSkip(includeExhausted);
        }
        for (const [id, owed] of historyOwed) {
          const { managed, failures, waiter } = owed;
          if (isProjectViewCached()) break;
          historyOwed.delete(id);
          // A fresh notice re-marked it: the next pass repaints it whole.
          if (this.hiddenSkipRepaints.has(id) || this.instances.get(id) !== managed) continue;
          if (this.workerIngestController.getIngest(id)?.shouldDivert()) {
            // The worker seeds from this buffer: no blank rows in it.
            this.historyBackfill.release(managed);
            continue;
          }
          if (managed.historyBackfill) {
            const backfill = await this.historyBackfill.run(id, managed);
            if (backfill === "filled") {
              this.settleCachedHistory(id, managed);
              continue;
            }
            if (backfill === "cancelled") {
              if (isProjectViewCached()) {
                historyOwed.set(id, owed);
                break;
              }
              // A fresh notice, an exit's own restore or a teardown took it
              // over. A remote reset took only the rows: history released in
              // a cached view is still owed, and is tried again.
              if (
                managed.cachedHistoryOwed &&
                !this.hiddenSkipRepaints.has(id) &&
                this.instances.get(id) === managed
              ) {
                failed.set(id, { managed, failures: failures + 1 });
              }
              continue;
            }
            if (this.hiddenSkipRepaints.has(id) || this.instances.get(id) !== managed) continue;
          }
          // The worker mirror paints its own snapshots, which a host restore
          // would race.
          if (this.workerIngestController.getIngest(id)?.shouldDivert()) continue;
          let restored = false;
          try {
            restored = await this.historyRelease.refillBehindScreen(id, (ready) =>
              this.restoreController.fetchAndRestore(id, {
                authoritative: true,
                // Cached again during its frames: the next activation owes it.
                beforeReset: async () => (await ready()) && !isProjectViewCached(),
              })
            );
          } catch (error) {
            logWarn(`[TerminalInstanceService] ${id}: history after hidden-view skip threw`, {
              error,
            });
          }
          searchesWaiting.delete(id);
          this.settleAttemptScreen(id, managed, waiter);
          if (restored) {
            this.settleCachedHistory(id, managed);
            continue;
          }
          if (isProjectViewCached()) {
            historyOwed.set(id, owed);
            break;
          }
          failed.set(id, { managed, failures: failures + 1 });
        }
      } finally {
        this.hiddenSkipRepaintRunning = false;
        for (const [id, { managed, waiter }] of searchesWaiting) {
          this.settleAttemptScreen(id, managed, waiter);
        }
        // Recached before its history landed: the screen is current, and the
        // next activation owes the rest.
        for (const [id, { managed, failures }] of historyOwed) {
          this.historyBackfill.release(managed);
          if (this.hiddenSkipRepaints.has(id) || this.instances.get(id) !== managed) continue;
          this.hiddenSkipRepaints.set(id, failures);
        }
        let retry = false;
        for (const [id, { managed, failures }] of failed) {
          // A fresh notice meanwhile already re-marked it with a clean count.
          if (this.hiddenSkipRepaints.has(id) || this.instances.get(id) !== managed) continue;
          logWarn(`[TerminalInstanceService] ${id}: repaint after hidden-view skip failed`);
          this.hiddenSkipRepaints.set(id, failures);
          if (failures < HIDDEN_SKIP_REPAINT_TIMED_ATTEMPTS) retry = true;
        }
        const rerun = this.hiddenSkipRepaintRerun;
        this.hiddenSkipRepaintRerun = null;
        if (rerun && !isProjectViewCached()) this.repaintHiddenSkips(rerun.includeExhausted);
        else if (retry) this.scheduleHiddenSkipRetry();
      }
    })();
  }

  /**
   * The next marked pane to repaint, visible panes first, taken off the map.
   * Only a reactivation retries a pane out of timed attempts; a timer or
   * another pane's notice leaves it for that (or its own next notice).
   */
  private takeHiddenSkip(includeExhausted: boolean): [string, number] | undefined {
    let next: [string, number] | undefined;
    for (const [id, failures] of this.hiddenSkipRepaints) {
      if (!includeExhausted && failures >= HIDDEN_SKIP_REPAINT_TIMED_ATTEMPTS) continue;
      if (this.instances.get(id)?.isVisible) {
        next = [id, failures];
        break;
      }
      next ??= [id, failures];
    }
    if (next) this.hiddenSkipRepaints.delete(next[0]);
    return next;
  }

  private async repaintSkippedScreen(
    id: string,
    managed: ManagedTerminal
  ): Promise<ScreenRepaintOutcome> {
    // A reader scrolled back into history needs it under them: the full
    // restore keeps their distance from the bottom.
    // History read for an earlier screen has no place behind the next one.
    this.historyBackfill.release(managed);
    // Released while cached and shown again: the rows reserved behind the new
    // screen, or a full restore, need the capacity the release took (#18368).
    // A pane still hidden is repainted at the floor and owed the rest.
    if (managed.cachedHistoryOwed === "queued") this.historyRelease.reclaimCapacity(managed);
    if (managed.isUserScrolledBack) return "history-owed";
    const exitedBefore = managed.ptyExited === true;
    let overExitLine = false;
    let outcome: ScreenRepaintOutcome = "failed";
    managed.screenRepaintPending = true;
    try {
      outcome = await this.restoreController.repaintScreen(
        id,
        (snapshot) => this.historyBackfill.reserve(managed, snapshot),
        () => {
          overExitLine = managed.exitLineShown === true;
        }
      );
    } catch (error) {
      logWarn(`[TerminalInstanceService] ${id}: repaint after hidden-view skip threw`, { error });
    } finally {
      managed.screenRepaintPending = undefined;
    }
    if (managed.ptyExited && this.instances.get(id) === managed) {
      // An exit during the read held its refill and marker for the screen.
      // One before it had its marker reset away: it goes back after the
      // session's last output, which has replayed by now.
      if (!exitedBefore) this.historyRelease.finishExit(id, managed);
      else if (overExitLine && outcome !== "failed") this.historyRelease.restoreExitLine(managed);
    }
    return outcome;
  }

  private scheduleHiddenSkipRetry(): void {
    if (this.hiddenSkipRetryTimer !== null) return;
    this.hiddenSkipRetryTimer = setTimeout(() => {
      this.hiddenSkipRetryTimer = null;
      if (!isProjectViewCached()) this.repaintHiddenSkips();
    }, HIDDEN_SKIP_REPAINT_RETRY_MS);
  }

  /**
   * Draw the user-visible yellow data-loss marker. Deferred via
   * `queueMicrotask` because it is reached from inside the OSC 57301 parse
   * callback — calling `terminal.write` synchronously during parsing would be
   * reentrant. Re-checks instance state because the terminal can be destroyed
   * between the OSC write and this microtask.
   */
  private drawDataLossMarker(id: string, droppedBytes: number): void {
    queueMicrotask(() => {
      const managed = this.instances.get(id);
      if (!managed) return;
      const label = droppedBytes > 0 ? `~${droppedBytes} bytes` : "output";
      writeLocal(managed, `\r\n\x1b[33m⚠ Output dropped (${label})\x1b[0m\r\n`);
    });
  }

  async getOrCreate(
    id: string,
    launchAgentId: string | undefined,
    options: ConstructorParameters<typeof Terminal>[0],
    getRefreshTier: RefreshTierProvider = () => TerminalRefreshTier.FOCUSED,
    onInput?: (data: string) => void,
    getCwd?: () => string
  ): Promise<ManagedTerminal> {
    const existing = this.instances.get(id);
    if (existing) {
      this.refreshManagedFromCreateArgs(
        existing,
        launchAgentId,
        options,
        getRefreshTier,
        onInput,
        getCwd
      );
      return existing;
    }

    // In-flight creation guard (the assistant double-render). #10840 made
    // setupTerminalAddons async, so getOrCreate now awaits between the
    // instances.get() guard above and the instances.set() in
    // createManagedTerminal — a window in which a SECOND concurrent
    // getOrCreate(id) for the same id (the overlay's prewarmTerminal racing the
    // XtermAdapter mount, both firing on "+"/new-session once the panel chunk is
    // warm) also sees an empty map, builds its own Terminal, and wires its OWN
    // terminalClient.onData(id) listener. The pty-host then fans every live
    // chunk out to BOTH listeners, which buffer it under the same id — so all
    // output is written TWICE into the one visible xterm (duplicated banner,
    // messages, composer). Share a single creation per id: a concurrent caller
    // awaits the in-flight build and re-applies its own args to the shared
    // instance instead of constructing a second one.
    const inFlight = this.creating.get(id);
    if (inFlight) {
      const managed = await inFlight;
      this.refreshManagedFromCreateArgs(
        managed,
        launchAgentId,
        options,
        getRefreshTier,
        onInput,
        getCwd
      );
      return managed;
    }

    const createPromise = this.createManagedTerminal(
      id,
      launchAgentId,
      options,
      getRefreshTier,
      onInput,
      getCwd
    );
    this.creating.set(id, createPromise);
    try {
      return await createPromise;
    } finally {
      this.creating.delete(id);
      // A cancellation belongs to this creation alone. Consumed on the paths
      // that honor it; on any other failure it must not outlive the build and
      // cancel the id's next create.
      this.cancelledCreations.delete(id);
    }
  }

  // Re-apply the per-call providers/options a getOrCreate caller supplied to an
  // already-built instance. Used by both the existing-instance fast path and the
  // in-flight-await path so a concurrent caller's getRefreshTier/onInput/cwd/
  // options still take effect on the shared instance.
  private refreshManagedFromCreateArgs(
    managed: ManagedTerminal,
    launchAgentId: string | undefined,
    options: ConstructorParameters<typeof Terminal>[0],
    getRefreshTier: RefreshTierProvider,
    onInput: ((data: string) => void) | undefined,
    getCwd: (() => string) | undefined
  ): void {
    managed.getRefreshTier = getRefreshTier;
    managed.onInput = onInput;
    if (getCwd) {
      this.cwdProviders.set(managed.id, getCwd);
    }
    if (options) {
      this.updateOptions(managed.id, options);
    }
    if (launchAgentId !== undefined) {
      managed.terminal.options.cursorBlink = false;
    }
  }

  private async createManagedTerminal(
    id: string,
    launchAgentId: string | undefined,
    options: ConstructorParameters<typeof Terminal>[0],
    getRefreshTier: RefreshTierProvider,
    onInput: ((data: string) => void) | undefined,
    getCwd: (() => string) | undefined
  ): Promise<ManagedTerminal> {
    const terminalOptions = {
      ...options,
      ...sharedTerminalOptions(this.linkTargetFor(id)),
    };

    if (launchAgentId !== undefined) {
      terminalOptions.cursorBlink = false;
    }

    // The first terminal fetches xterm itself (#14239); a destroy() landing
    // during that fetch is honored before anything is built.
    const { Terminal } = await loadXtermCore();
    if (this.cancelledCreations.delete(id)) {
      throw new Error(`Terminal ${id} creation cancelled: destroyed before build completed`);
    }
    const terminal = new Terminal(terminalOptions);
    applyXtermReflowFastpath(terminal);
    this.cwdProviders.set(id, getCwd ?? (() => ""));
    // Only the eager core addons are built here. Image/file-link/web-link addons
    // are deferred to ensureDeferredAddons(), called once the terminal is opened
    // in attach() — keeping their construction off the bulk-create cold path.
    // Awaited so Unicode11 (lazy-loaded, #10840) is active before the PTY data
    // listener is wired below — terminalClient.onData flushes any buffered early
    // output synchronously on registration, so the activation must land first.
    const addons = await setupTerminalAddons(terminal);

    // Destroyed mid-build: destroy(id) ran while this create was suspended on the
    // async addon load, so the id it targeted no longer has a home. Tear down the
    // half-built terminal and abort BEFORE wiring terminalClient.onData or
    // publishing to `instances` — otherwise a torn-down id gets a live listener
    // and a ghost instance the app can't see to clean up. The waiting getOrCreate
    // caller's rejection is handled by prewarmTerminal/XtermAdapter (both
    // catch+log; there is nothing to attach to a removed panel).
    if (this.cancelledCreations.delete(id)) {
      this.cwdProviders.delete(id);
      terminal.dispose();
      throw new Error(`Terminal ${id} creation cancelled: destroyed before build completed`);
    }

    const hostElement = document.createElement("div");
    hostElement.style.width = "100%";
    hostElement.style.height = "100%";
    hostElement.style.overflow = "hidden";
    hostElement.style.position = "relative";

    const listeners: Array<() => void> = [];
    const exitSubscribers = new Set<(exitCode: number | null) => void>();
    const agentStateSubscribers = new Set<AgentStateCallback>();

    // Wire the host→renderer tier reconciliation on first terminal creation.
    this.ensureHostTierSubscription();

    const unsubData = terminalClient.onData(id, (data, streamEnd, grant) => {
      this.burstController.onEchoData(id);
      if (this.dataBuffer.isPolling()) return;
      // Receipt is stamped at ingress, not at paint: a chunk still held in the
      // ingest queue or diverted to the parse worker has reached this pane, and
      // missing-output recovery must never reset over output that is merely
      // queued (#12754).
      const receiving = this.instances.get(id);
      if (receiving && (typeof data === "string" ? data.length : data.byteLength) > 0) {
        receiving.hasReceivedOutput = true;
      }
      const range = streamRangeOf(data, streamEnd, grant);
      // Worker-ingest diversion (issue #10960): while a terminal is in (or
      // transitioning through) worker mode, main-thread chunks route into the
      // controller — it acks them immediately and lands them on the mirror
      // through the session's zero-loss buffering, never through the write
      // controller.
      const ingest = this.workerIngestController.getIngest(id);
      if (ingest?.shouldDivert()) {
        if (range) ingest.feedDiverted(data, range);
        else ingest.feedDiverted(data);
        return;
      }
      if (range) this.dataBuffer.bufferData(id, data, range);
      else this.dataBuffer.bufferData(id, data);
    });
    listeners.push(unsubData);

    const handleExit = (exitCode: number) => {
      const current = this.instances.get(id);
      // Ahead of the suppression gate: the PTY is gone either way, and a
      // suppressed exit (trash/restore churn) is exactly the case where the pane
      // outlives its backend long enough for the stale echo to be compared.
      if (current) {
        this.clearPtyGeometryEcho(current);
      }
      if (this.shouldSuppressExit(id)) {
        return;
      }
      this.historyRelease.noteExit(
        id,
        `\r\n\x1b[90m[Process exited with code ${exitCode}]\x1b[0m\r\n`
      );
      exitSubscribers.forEach((cb) => cb(exitCode));
    };
    this.ensureExitSubscription();
    this.exitHandlers.set(id, handleExit);
    listeners.push(() => {
      if (this.exitHandlers.get(id) === handleExit) this.exitHandlers.delete(id);
    });

    const kind = "terminal" as const;

    const managed: ManagedTerminal = {
      id,
      terminal,
      kind,
      // A finished agent's pane is kept on its tier's DOM renderer once it's
      // been hidden, and nothing writes to it, so its grid follows DOM cells.
      rendersWithWebGLWhenShown: () =>
        !managed.ptyExited &&
        managed.agentState !== "completed" &&
        managed.agentState !== "exited" &&
        this.webGLManager.rendersWithWebGLWhenShown(id),
      launchAgentId,
      runtimeAgentId: launchAgentId,
      agentState: undefined,
      agentStateSubscribers,
      ...addons,
      hoveredLink: null,
      hostElement,
      isOpened: false,
      listeners,
      exitSubscribers,
      getRefreshTier,
      keyHandlerInstalled: false,
      lastAttachAt: 0,
      lastDetachAt: 0,
      isVisible: false,
      lastActiveTime: Date.now(),
      lastWidth: 0,
      lastHeight: 0,
      latestCols: 0,
      latestRows: 0,
      latestWasAtBottom: true,
      isUserScrolledBack: false,
      isFocused: false,
      writeChain: Promise.resolve(),
      restoreGeneration: 0,
      isSerializedRestoreInProgress: false,
      restoreWindowToken: 0,
      deferredOutput: [],
      parserTail: new PartialEscapeTracker(),
      scrollbackRestoreState: "none",
      attachGeneration: 0,
      attachRevealToken: 0,
      isAltBuffer: false,
      altBufferListeners: new Set(),
      ipcListenerCount: listeners.length,
      onInput,
    };

    managed.parserHandler = new TerminalParserHandler(
      managed,
      () => {
        this.resizeController.applyDeferredResize(id);
      },
      (droppedBytes) => {
        this.drawDataLossMarker(id, droppedBytes);
      }
    );

    installTerminalBoundListeners(terminal, managed, id, this.makeListenerInstallDeps());

    this.instances.set(id, managed);
    this.ensureResizeResultSubscription();
    this.ensureDriveLeaseSubscription();
    this.offVisiblePanes ??= registerVisiblePaneSource(() => this.visiblePaneIds());
    if (this.followsPty(id)) this.watchTerminal(id, managed);

    const initialTier = getRefreshTier ? getRefreshTier() : TerminalRefreshTier.FOCUSED;
    this.rendererPolicy.applyRendererPolicy(id, initialTier);

    // For terminals starting at BACKGROUND tier, keep lastAppliedTier so a later
    // promotion is seen as an upgrade (this also keeps WebGL released until
    // foreground — the one visibility-gated optimization we retain).
    //
    // EXPERIMENT (hibernation removal, Codex review fix — Finding 3): a
    // cold-created hidden pane stays fully content-live like every other
    // background pane. Two changes vs. the old suppress-then-resync model:
    //   1. Seed the backend tier as ACTIVE/live (not "background"). Nothing
    //      holds bytes anymore (host streams live, ingest parses live), so the
    //      old "drain held bytes on the first BACKGROUND→active transition"
    //      rationale is void; seeding live also avoids arming needsWake.
    //   2. Do NOT dispose the Image / file-link / image-link / web-link addons.
    //      They are content features, rebuilt by ensureDeferredAddons on open
    //      either way; tearing them down here degraded a pane that never went
    //      through a suspend. Landed in `eb9cd64a7`.
    if (initialTier === TerminalRefreshTier.BACKGROUND) {
      managed.lastAppliedTier = TerminalRefreshTier.BACKGROUND;
      this.rendererPolicy.initializeBackendTier(id, "active");
    }

    // The first applyRendererPolicy call is a no-op when the requested tier
    // matches lastAppliedTier (or the live getRefreshTier()), so onTierApplied
    // does not fire and the cursorBlink policy is not enforced. Apply it once
    // here for any non-FOCUSED/BURST initial tier (VISIBLE prewarms in a
    // non-focused split, or BACKGROUND prewarms in a non-focused tab).
    this.applyCursorBlinkPolicy(managed);

    this.settleWaiters.notifyReadinessWaiters(id);

    this.scheduleWhySlowReport();

    // A pane created hidden and never shown gets no visibility edge to start
    // its dwell from.
    this.historyRelease.sync(id);

    return managed;
  }

  get(id: string): ManagedTerminal | null {
    return this.instances.get(id) ?? null;
  }

  async ensureSearchAddon(id: string): Promise<ManagedTerminal["searchAddon"]> {
    const managed = this.instances.get(id);
    if (!managed) return null;
    const cachedHistory = managed.cachedHistoryScreen;
    if (cachedHistory) {
      // Released while cached and waiting on the repaint that reserves rows
      // for its whole history (#18368). Until then it holds only the floor,
      // or rows an earlier repaint reserved at the floor.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        cachedHistory.settled,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SEARCH_BACKFILL_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (this.instances.get(id) !== managed) return null;
    }
    if (managed.historyBackfill) {
      // A search over rows still reserved behind the screen would miss what
      // they are about to hold (#18366).
      await this.historyBackfill.whenSettled(managed, SEARCH_BACKFILL_WAIT_MS);
      if (this.instances.get(id) !== managed) return null;
    }
    if (managed.searchAddon) return managed.searchAddon;
    if (managed.searchAddonPromise) return managed.searchAddonPromise;

    const promise = createSearchAddon(managed.terminal).then((addon) => {
      const current = this.instances.get(id);
      if (current !== managed) {
        addon.dispose();
        return null;
      }
      managed.searchAddon = addon;
      return addon;
    });
    managed.searchAddonPromise = promise;
    try {
      return await promise;
    } finally {
      if (managed.searchAddonPromise === promise) delete managed.searchAddonPromise;
    }
  }

  /**
   * Coalesce a "why am I slow?" diagnostics push (#10910). Terminal create,
   * destroy, and tier changes each nudge this; the actual report is deferred to a
   * microtask so a burst (e.g. a fleet broadcast opening many panes) sends one
   * sample, not one per pane.
   */
  private scheduleWhySlowReport(): void {
    if (this.whySlowReportScheduled) return;
    this.whySlowReportScheduled = true;
    queueMicrotask(() => {
      this.whySlowReportScheduled = false;
      this.reportWhySlowDiagnostics();
    });
  }

  /**
   * Line counts and width of every live terminal's buffers across this
   * renderer's services (#14213). Reads `length` and `cols` only — O(1) per
   * terminal, never a line or its content.
   */
  private collectBufferCounts(): RendererTerminalBufferCounts[] {
    const out: RendererTerminalBufferCounts[] = [];
    for (const service of TerminalInstanceService.liveServices) {
      for (const [terminalId, managed] of service.instances) {
        const { buffer, cols } = managed.terminal;
        out.push({
          terminalId,
          normalLines: buffer.normal.length,
          alternateLines: buffer.alternate.length,
          cols,
        });
      }
    }
    return out;
  }

  /**
   * Push this renderer's terminal WebGL mode + counts-by-refresh-tier to the
   * main-process diagnostics cache, plus buffer line counts when asked. Routine
   * pushes leave buffers out so no create/destroy/tier event walks terminals.
   * Best-effort: never throw into terminal lifecycle, and no-op when the
   * preload binding is unavailable (tests).
   */
  private reportWhySlowDiagnostics(includeBuffers = false): void {
    // The primary reports buffers for every surface; another surface's
    // buffer report would only repeat it.
    if (includeBuffers && TerminalInstanceService.liveServices.values().next().value !== this) {
      return;
    }
    try {
      const report = window.electron?.system?.reportTerminalRendererDiagnostics;
      if (typeof report !== "function") return;
      const countsByTier: Record<string, number> = {};
      for (const managed of this.instances.values()) {
        const tier =
          managed.lastAppliedTier ?? managed.getRefreshTier?.() ?? TerminalRefreshTier.BACKGROUND;
        const key = TerminalRefreshTier[tier] ?? String(tier);
        countsByTier[key] = (countsByTier[key] ?? 0) + 1;
      }
      void report({
        webglMode: this.webGLManager.getMode(),
        wantsWebgl: this.webGLManager.getWantsSize(),
        terminalCount: this.instances.size,
        countsByTier,
        ...(includeBuffers
          ? { bufferMemory: { sampledAt: Date.now(), terminals: this.collectBufferCounts() } }
          : {}),
      }).catch(() => {
        // Diagnostics push is fire-and-forget; a dropped sample is harmless.
      });
    } catch {
      // Never let best-effort diagnostics disrupt terminal lifecycle.
    }
  }

  /**
   * Stable accessor for E2E hooks. Avoids the bracket-notation
   * `service["instances"]` reach-around the test harness used to do, which
   * would silently break if the private field were renamed or refactored
   * away. Production code should not use this — use `get(id)` instead.
   */
  getInstanceForE2E(id: string): ManagedTerminal | undefined {
    return this.instances.get(id);
  }

  /**
   * Where the hidden-view-skip repaint stands, for the reveal-correctness E2E
   * bridge: `pending` while a skip notice still owes this pane a repaint,
   * `running` while a repaint pass is under way. Production code should not
   * use this.
   */
  getHiddenRepaintStateForE2E(id: string): { pending: boolean; running: boolean } {
    return { pending: this.hiddenSkipRepaints.has(id), running: this.hiddenSkipRepaintRunning };
  }

  /**
   * Per-surface WebGL pool snapshot for the E2E leak-regression bridges. Lives
   * on the paint-plane surface (rather than a bracket-notation reach into the
   * private `webGLManager`) so a fabric routes the read to the surface that
   * owns the terminal — `wantsSize`/`mode` describe that surface's pool, which
   * is the meaningful scope once each surface has its own 16-context budget.
   */
  getWebGLStateForE2E(id: string): { wantsSize: number; active: boolean; mode: string } {
    return {
      wantsSize: this.webGLManager.getWantsSize(),
      active: this.webGLManager.isActive(id),
      mode: this.webGLManager.getMode(),
    };
  }

  /**
   * E2E-only link activation. Same rationale as {@link getWebGLStateForE2E}:
   * the link handler is per-surface state, so the bridge must route through
   * the paint plane instead of reaching into the primary surface's private
   * field — a terminal owned by another surface has its links there.
   */
  triggerTerminalLinkForE2E(id: string, url: string, event?: MouseEvent): void {
    this.linkHandler.openLink(url, id, event);
  }

  getCachedSelection(id: string): string {
    this.instances.get(id)?.syncCachedSelection?.();
    return this.cachedSelections.get(id) ?? "";
  }

  waitForInstance(id: string, options: { timeoutMs?: number } = {}): Promise<void> {
    return this.settleWaiters.waitForInstance(id, options);
  }

  waitForAttachSettled(id: string, options: { timeoutMs?: number } = {}): Promise<void> {
    return this.settleWaiters.waitForAttachSettled(id, options);
  }

  /**
   * Resolves once a terminal is *fully* settled — both visually attached and
   * past its scrollback-restore lifecycle. Unlike {@link waitForAttachSettled},
   * which only gates on visual attach, this waits for the restore state
   * machine to leave its in-flux states.
   *
   * A restore failure still settles the wait (the terminal is usable, just
   * without restored scrollback); callers that care about success vs. silent
   * failure inspect `lastScrollbackRestoreError` after the wait resolves.
   *
   * Precondition: call this only after restore has had a chance to be
   * scheduled (state moved to `"pending"`). A brand-new terminal whose restore
   * has not yet been queued reads as settled because its state is still
   * `"none"` — there is nothing to wait for from this method's view.
   */
  waitForFullySettled(id: string, options: { timeoutMs?: number } = {}): Promise<void> {
    return this.settleWaiters.waitForFullySettled(id, options);
  }

  /**
   * Batch variant of {@link waitForFullySettled}: resolves once every panel in
   * `ids` is fully settled, governed by a single shared timeout. On timeout the
   * rejection names the still-pending panels. If a panel is destroyed mid-wait
   * its per-panel waiter rejects, which fails the whole batch — this is a
   * startup correctness gate, so a missing panel is a hard failure, not a
   * silent partial success (hence `Promise.all`, not `allSettled`).
   */
  waitForAllFullySettled(ids: string[], options: { timeoutMs?: number } = {}): Promise<void> {
    return this.settleWaiters.waitForAllFullySettled(ids, options);
  }

  /**
   * Scheduler-facing hook: the scrollback restore scheduler calls this after
   * each terminal restore state transition (success, failure, or bail) so
   * fully-settled waiters can re-check the predicate. Public because the
   * scheduler lives in a sibling module and already calls into this singleton.
   */
  notifyRestoreSettledWaiters(id: string): void {
    this.settleWaiters.notifyRestoreSettledWaiters(id);
  }

  private cancelAttachReveal(managed: ManagedTerminal): void {
    managed.attachRevealToken++;
    if (managed.attachRevealTimer !== undefined) {
      clearTimeout(managed.attachRevealTimer);
      managed.attachRevealTimer = undefined;
    }
    if (managed.attachRevealDisposable) {
      managed.attachRevealDisposable.dispose();
      managed.attachRevealDisposable = undefined;
    }
    managed.hostElement.style.opacity = "";
  }

  private cancelWebGLHideTimer(managed: ManagedTerminal): void {
    if (managed.webGLHideTimer !== undefined) {
      clearTimeout(managed.webGLHideTimer);
      managed.webGLHideTimer = undefined;
    }
  }

  /**
   * Builds the tier-managed, non-critical addons (Image DCS handlers, file-link
   * and web-link providers) that `setupTerminalAddons` deliberately skips on the
   * bulk-create cold path. Idempotent — each addon is only created when its slot
   * is null, so this is safe to call from both the cold-open path in `attach()`
   * and the BACKGROUND→active tier-upgrade path. Never call it for a BACKGROUND
   * terminal; the tier machinery disposes these addons there on purpose (#9809).
   */
  private async ensureDeferredAddons(id: string, managed: ManagedTerminal): Promise<void> {
    // The link providers are synchronous, so build them first and
    // unconditionally — the lazy, async ImageAddon load below must not defer them
    // behind a microtask (they are observable synchronously on tier upgrade).
    installTerminalLinkProviders(managed.terminal, managed, this.linkTargetFor(id));
    // ImageAddon is lazy-loaded (#10840), so creation is async and runs last —
    // after the synchronous link providers above. Two callers can reach this
    // concurrently (the cold-open path in ensureOpened() and the BACKGROUND→
    // active tier-upgrade path), so re-check the slot after the await and dispose
    // the loser to avoid loading two addons onto one terminal.
    // ImageAddon is the one deferred addon that must NOT be built against a
    // terminal without a live renderer (#11776). Its ImageRenderer constructor
    // monkey-patches `_core.open` with a wrapper that unconditionally reads
    // `_core._renderService.setRenderer`, and that wrapper runs even on xterm's
    // silent early-return path. Installed on a never-opened terminal — which
    // `onTierApplied` does on any non-BACKGROUND tier — it converts a single
    // failed open into a permanent, self-re-throwing wedge: every subsequent
    // open() attempt dies in the patch instead of rebuilding the renderer.
    // Deferring it until the terminal actually paints keeps the thrower out of
    // open() entirely; the tier-upgrade path rebuilds it once the pane opens.
    if (!managed.imageAddon && managed.isOpened && hasUsableRenderer(managed.terminal)) {
      // Captured before the await: a rebuild swaps `managed.terminal` while
      // keeping the same ManagedTerminal, so the instances-map check below
      // cannot see it. Without this, an import that resolves after a rebuild
      // would load the old terminal's addon onto the new one.
      const builtFor = managed.terminal;
      try {
        const imageAddon = await createImageAddon(managed.terminal);
        // Dispose the loser rather than leak it if, during the async import, a
        // concurrent caller already populated the slot OR the terminal was
        // destroyed/replaced (its instance is no longer the one in the map, so
        // its own teardown will never dispose this addon), OR this terminal was
        // rebuilt out from under us.
        if (
          managed.imageAddon ||
          this.instances.get(id) !== managed ||
          managed.terminal !== builtFor
        ) {
          imageAddon.dispose();
        } else {
          managed.imageAddon = imageAddon;
        }
      } catch (err) {
        logWarn("Failed to create ImageAddon", { id, error: err });
      }
    }
  }

  /**
   * Open xterm against its host element — the first-paint step that builds the
   * DOM, forces a reflow to measure the cell grid, and inits the renderer.
   * Idempotent (no-op once `isOpened`). Extracted from {@link attach} so the
   * foreground reveal-hydration path can re-open a terminal whose occluded warm
   * wake could not (the host had no measurable layout box behind the anti-flash
   * bridge) using the exact same sequence — never a divergent second open path.
   *
   * The caller owns the precondition that the host is measurable: `attach()`
   * runs from the mount/reparent effect where layout is settled, and
   * {@link fullWakeForVisibilityRestore} gates this behind
   * {@link hostHasRenderableDims}. Opening against a zero-sized host would have
   * xterm measure a 0/NaN cell and build a broken grid.
   */
  private ensureOpened(id: string, managed: ManagedTerminal): void {
    if (managed.isOpened) return;
    // Seed xterm's grid before open() so cold-start restore paints at the
    // saved size instead of flashing 80x24 then snapping (#6983). Routed
    // through the resize controller rather than xterm directly so it honours
    // the serialized-restore gate: a cross-surface rebuild can have a replay
    // already in flight here, and resizing out from under it would both undo
    // the capture-width alignment and make the parked width look live (#11552).
    if (managed.targetCols && managed.targetRows) {
      this.resizeController.resizeTerminal(managed, managed.targetCols, managed.targetRows);
    }
    // terminalOpenStartedAt anchors the first-write delta (#9809).
    managed.terminalOpenStartedAt =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    managed.hasEmittedFirstWriteMark = false;
    markRendererPerformance(PERF_MARKS.TERMINAL_OPEN_START, { terminalId: id });
    // Was try/finally (#11776). A throw out of open() propagated all the way to
    // XtermAdapter's IIFE catch, which aborted the REST of attach — the exit
    // listener and the scrollback restore never registered — and surfaced
    // nowhere but a console line. Classify the failure here instead: the caller
    // gets a terminal that is honestly "not opened", and attach recovery owns
    // getting it painting again.
    let openError: unknown;
    try {
      managed.terminal.open(managed.hostElement);
    } catch (err) {
      openError = err;
    } finally {
      markRendererPerformance(PERF_MARKS.TERMINAL_OPEN_END, { terminalId: id });
    }

    // A clean return is not proof of success. On an already-poisoned instance
    // xterm's re-entry guard early-returns *silently* (no throw) while
    // `_renderService` stays undefined, so trusting the absence of an
    // exception is exactly how `isOpened` ends up true on a pane that can
    // never paint. Verify the renderer actually exists before claiming it.
    if (openError === undefined && !hasUsableRenderer(managed.terminal)) {
      openError = new Error(
        "xterm.open() returned without building a renderer (terminal is unpaintable)"
      );
    }

    if (openError !== undefined) {
      this.attachRecovery.handleFailedOpen(id, managed, openError);
      return;
    }

    managed.isOpened = true;
    this.attachRecovery.clearAttachError(id, managed);
    logDebug(`[TIS] Opened terminal ${id}`);
    guardOverviewRulerRefresh(managed.terminal);
    // Opened inside a cached view (background restore parks whole projects):
    // suspend before xterm's observer delivers its first "visible" entry.
    if (isProjectViewCached()) suspendXtermRender(managed.terminal);
    // Build the deferred Image/link addons now that the terminal is live.
    // EXPERIMENT (hibernation removal, Codex review fix — Finding 3): build them
    // unconditionally, even for a pane opened at BACKGROUND tier. Background
    // panes stay fully content-live; only the WebGL context differs by
    // visibility (gated separately below). Previously this skipped the addons on
    // background, degrading content for hidden panes.
    void this.ensureDeferredAddons(id, managed);
    if (this.webGLPolicy.wantsWebGLAtTier(managed, managed.lastAppliedTier)) {
      this.webGLManager.ensureContext(id, managed);
    }
  }

  /**
   * The xterm `linkHandler` option, keyed by terminal id. Shared by the
   * creation path and the #11776 rebuild so a replacement terminal links
   * exactly like the one it replaces — the handlers close over `id` and read
   * the live instance, never a captured `ManagedTerminal`, so they stay correct
   * across a swap.
   */
  /** Where a grid terminal's links lead: its own panel and cwd, on this view's host. */
  private linkTargetFor(id: string): TerminalLinkTarget {
    return {
      terminalId: id,
      getTerminal: () => this.instances.get(id)?.terminal ?? null,
      getCwd: () => (this.cwdProviders.get(id) ?? (() => ""))(),
      getRuntimeAgentId: () => this.instances.get(id)?.runtimeAgentId,
      setHoveredLink: (link) => {
        const current = this.instances.get(id);
        if (current) current.hoveredLink = link;
      },
      openLink: (url, event, options) => this.linkHandler.openLink(url, id, event, options),
    };
  }

  /**
   * Rebuild a terminal whose xterm instance can no longer be opened (#11776).
   * The banner's Retry passes `manual`, which refills the automatic budget.
   * See {@link TerminalAttachRecoveryController.recoverPoisonedTerminal}.
   */
  recoverPoisonedTerminal(id: string, options?: { manual?: boolean }): Promise<boolean> {
    return this.attachRecovery.recoverPoisonedTerminal(id, options);
  }

  /**
   * Whether the host element currently has a real, measurable layout box —
   * the precondition for {@link ensureOpened}. A detached/occluded project
   * view (cached `WebContentsView` behind the anti-flash bridge) can report a
   * zero box; only a foreground-presented view is safe to open/measure against.
   */
  private hostHasRenderableDims(managed: ManagedTerminal): boolean {
    const el = managed.hostElement;
    if (!el || !el.isConnected) return false;
    // A visibility:hidden / content-visibility:hidden host keeps a nonzero
    // layout box but must not be opened or measured against — mirror the
    // checkVisibility() gate the resize controller's fit() already uses.
    // Guarded for availability: not every DOM impl exposes checkVisibility.
    if (typeof el.checkVisibility === "function" && !el.checkVisibility()) return false;
    return el.clientWidth > 0 && el.clientHeight > 0;
  }

  private attachRevealBatch: AttachRevealJob[] = [];

  /**
   * Attach reveals share one frame callback instead of a rAF per pane. A
   * project switch attaches every pane in one commit; per-pane callbacks each
   * wrote then read layout (the reflow jitter, then the settle measure after
   * the previous pane's fit and xterm's paint), so N panes cost ~2N forced
   * layouts over two frames. Batched, each phase runs for every pane before
   * the next: one reflow flush for frame one, and every settle read ahead of
   * every fit in frame two. Frame timing and per-pane order are unchanged.
   *
   * Every job still requests its own frame, bound to the batch it joined;
   * whichever of that batch's callbacks runs first drains it and the rest find
   * it empty. No shared "scheduled" flag, so a frame that never fires can't
   * strand later reveals, and a pane attached mid-flush lands in a fresh batch
   * that a leftover callback from the drained one can't pull a frame early.
   */
  private queueAttachReveal(job: AttachRevealJob): void {
    const batch = this.attachRevealBatch;
    batch.push(job);
    requestAnimationFrame(() => this.flushAttachReveals(batch));
  }

  private flushAttachReveals(batch: AttachRevealJob[]): void {
    if (batch.length === 0) return;
    if (batch === this.attachRevealBatch) this.attachRevealBatch = [];
    const jobs = batch.splice(0);

    const prepared: Array<{ job: AttachRevealJob; element: HTMLElement }> = [];
    for (const job of jobs) {
      try {
        const element = job.prepare();
        if (element) prepared.push({ job, element });
      } catch (error) {
        logError("attach reveal failed", error, { id: job.id });
        this.settleAfterFailedReveal(job.id);
      }
    }

    try {
      forceXtermReflowBatch(prepared.map(({ element }) => element));
    } catch (error) {
      logWarn("forceXtermReflowBatch failed", { error });
    }

    const settles: AttachSettleJob[] = [];
    for (const { job } of prepared) {
      try {
        settles.push(job.reveal());
      } catch (error) {
        logError("attach reveal failed", error, { id: job.id });
        this.settleAfterFailedReveal(job.id);
      }
    }
    if (settles.length === 0) return;

    // Registered after every pane's refresh(), so xterm's own paint frames run
    // ahead of this one — the settle reads see layout those paints dirtied once.
    requestAnimationFrame(() => {
      for (const step of ["measure", "settle"] as const) {
        for (const settle of settles) {
          try {
            settle[step]();
          } catch (error) {
            logError("attach settle failed", error, { id: settle.id });
            if (step === "settle") this.settleAfterFailedReveal(settle.id);
          }
        }
      }
    });
  }

  /**
   * A reveal step that throws still leaves the xterm attached, so its waiters
   * hear about it: the startup queue holds the next spawn on that wait, and a
   * missed notify cost every launch behind it the full timeout (#15271). The
   * notify re-checks the settle predicate, so a pane still mid-attach stays
   * pending.
   */
  private settleAfterFailedReveal(id: string): void {
    try {
      this.settleWaiters.notifyAttachSettledWaiters(id);
    } catch (error) {
      logError("attach settle notify failed", error, { id });
    }
  }

  attach(id: string, container: HTMLElement): ManagedTerminal | null {
    const managed = this.instances.get(id);
    if (!managed) {
      logDebug(`[TIS.attach] No managed instance for ${id}`);
      return null;
    }

    const wasDetached = managed.isDetached === true;
    const wasAlreadyOpened = managed.isOpened;
    const wasReparented = managed.hostElement.parentElement !== container;
    logDebug(`[TIS.attach] ${id}`, {
      wasReparented,
      wasDetached,
      isOpened: managed.isOpened,
      bufferRows: managed.terminal.buffer?.active?.length ?? 0,
    });

    if (wasReparented) {
      if (managed.isOpened) {
        this.cancelAttachReveal(managed);
        managed.hostElement.style.opacity = "0";
      }
      container.appendChild(managed.hostElement);
    }

    this.ensureOpened(id, managed);
    managed.attachGeneration++;
    managed.lastAttachAt = Date.now();
    managed.isDetached = false;

    // Belt-and-braces: a terminal rehydrated from panel store can carry a
    // stale "directing" agentState with no live controller timer to clear it.
    // Sweep before the user sees the stuck indicator.
    this.agentStateController.checkStaleDirecting(id);

    // For warm terminals (previously opened, detached during project switch) with
    // saved target dimensions, apply the resize synchronously before the rAF reveal.
    // This runs inside useLayoutEffect (before browser paint), eliminating the visible
    // layout snap that occurs when resize is deferred to the double-nested rAF.
    let earlyResizeApplied = false;
    if (wasDetached && wasAlreadyOpened && managed.targetCols && managed.targetRows) {
      const needsLockBypass = managed.isResizeSuppressed;
      let remainingMs = 0;
      if (needsLockBypass && managed.resizeSuppressionEndTime) {
        remainingMs = Math.max(0, managed.resizeSuppressionEndTime - Date.now());
        this.resizeController.lockResize(id, false);
      }
      try {
        this.resizeController.applyResize(id, managed.targetCols, managed.targetRows, {
          automatic: true,
        });
        managed.targetCols = undefined;
        managed.targetRows = undefined;
        earlyResizeApplied = true;
      } finally {
        if (needsLockBypass) {
          this.resizeController.lockResize(id, true, remainingMs);
        }
      }
    }

    if (wasReparented && managed.isOpened) {
      const revealToken = managed.attachRevealToken;
      this.queueAttachReveal({
        id,
        prepare: () => {
          if (this.instances.get(id) !== managed) return null;
          if (managed.attachRevealToken !== revealToken) return null;
          managed.isAttaching = false;

          // Post-attach renderer recovery: reconcile the renderer policy now that
          // isAttaching is cleared. During attach, setVisible(id, true) sets
          // isVisible but early-returns before applying the renderer policy or
          // scheduling a refresh (guarded by isAttaching). Without this
          // reconciliation, terminals prewarmed at BACKGROUND tier never get
          // upgraded to VISIBLE/FOCUSED, causing frozen display in switched-to
          // projects where applyWorktreeTerminalPolicy already ran before the
          // terminal was created.
          if (managed.isVisible && managed.getRefreshTier) {
            const currentTier = managed.getRefreshTier();
            if (managed.lastAppliedTier === undefined || currentTier !== managed.lastAppliedTier) {
              this.rendererPolicy.applyRendererPolicy(id, currentTier);
            }
          }

          // Restore WebGL after a same-tier reparent: setVisible(true) above
          // returned early because isAttaching was set, so no debounce timer
          // was armed. If tier didn't change either, applyRendererPolicy
          // above is a no-op. Re-acquire the context here so an agent
          // terminal that released WebGL on hide doesn't stay on the DOM
          // renderer permanently after a project switch or grid reflow.
          if (
            managed.isVisible &&
            !this.webGLManager.isActive(id) &&
            this.webGLPolicy.shouldRestoreWebGL(managed)
          ) {
            this.webGLManager.ensureContext(id, managed);
          }

          if (!managed.terminal.element) {
            managed.hostElement.style.opacity = "";
            this.settleWaiters.notifyAttachSettledWaiters(id);
            return null;
          }
          return managed.terminal.element;
        },
        reveal: () => {
          const reveal = () => {
            if (managed.attachRevealToken !== revealToken) return;
            managed.hostElement.style.opacity = "";
            if (managed.attachRevealTimer !== undefined) {
              clearTimeout(managed.attachRevealTimer);
              managed.attachRevealTimer = undefined;
            }
            if (managed.attachRevealDisposable) {
              managed.attachRevealDisposable.dispose();
              managed.attachRevealDisposable = undefined;
            }
          };

          managed.attachRevealDisposable = managed.terminal.onRender(() => {
            reveal();
          });

          managed.attachRevealTimer = setTimeout(reveal, 150);

          managed.terminal.refresh(0, managed.terminal.rows - 1);

          let settled = false;
          return {
            id,
            measure: () => {
              if (this.instances.get(id) !== managed) {
                settled = true;
                return;
              }

              if (earlyResizeApplied) {
                this.settleWaiters.notifyAttachSettledWaiters(id);
                settled = true;
                return;
              }

              if (wasDetached) {
                const rect = container.getBoundingClientRect();
                const widthMatch =
                  managed.lastWidth > 0 && Math.abs(managed.lastWidth - rect.width) < 2;
                const heightMatch =
                  managed.lastHeight > 0 && Math.abs(managed.lastHeight - rect.height) < 2;
                if (widthMatch && heightMatch) {
                  logDebug(
                    `[TIS.attach] Skipping resize for ${id} — dimensions match after detach`
                  );
                  managed.targetCols = undefined;
                  managed.targetRows = undefined;
                  this.settleWaiters.notifyAttachSettledWaiters(id);
                  settled = true;
                }
              }
            },
            settle: () => {
              if (settled || this.instances.get(id) !== managed) return;

              // Temporarily bypass resize lock for the initial attach fit, then re-lock.
              // Don't call clearResizeSuppression() — the suppression window must remain
              // active to block ResizeObserver and batch-fit events while layout settles.
              const needsLockBypass = managed.isResizeSuppressed;
              let remainingSuppressionMs = 0;

              if (needsLockBypass) {
                // Calculate remaining suppression time to use for re-lock
                if (managed.resizeSuppressionEndTime) {
                  remainingSuppressionMs = Math.max(
                    0,
                    managed.resizeSuppressionEndTime - Date.now()
                  );
                }
                this.resizeController.lockResize(id, false);
              }

              try {
                if (managed.targetCols && managed.targetRows) {
                  this.resizeController.applyResize(id, managed.targetCols, managed.targetRows, {
                    automatic: true,
                  });
                  managed.targetCols = undefined;
                  managed.targetRows = undefined;
                } else {
                  this.resizeController.fit(id, { automatic: true });
                }
              } finally {
                if (needsLockBypass) {
                  // Re-lock with remaining suppression time to maintain full protection window
                  this.resizeController.lockResize(id, true, remainingSuppressionMs);
                }
              }
              this.settleWaiters.notifyAttachSettledWaiters(id);
            },
          };
        },
      });
    } else {
      managed.isAttaching = false;
      this.settleWaiters.notifyAttachSettledWaiters(id);
    }

    return managed;
  }

  getAttachGeneration(id: string): number {
    return this.instances.get(id)?.attachGeneration ?? 0;
  }

  detach(id: string, container: HTMLElement | null): void {
    const managed = this.instances.get(id);
    if (!managed || !container) {
      logDebug(`[TIS.detach] Skipping ${id} - no managed:${!managed}, no container:${!container}`);
      return;
    }
    this.cancelAttachReveal(managed);
    hideTerminalLinkTooltip(managed.terminal);

    const isDirectChild = managed.hostElement.parentElement === container;
    logDebug(`[TIS.detach] ${id}`, {
      isDirectChild,
      bufferRows: managed.terminal.buffer?.active?.length ?? 0,
    });

    if (isDirectChild) {
      const slot = this.offscreenManager.getOffscreenSlot(id);
      if (slot) {
        logDebug(`[TIS.detach] Moving ${id} to offscreen slot`);
        slot.appendChild(managed.hostElement);
      } else {
        const hiddenContainer = this.offscreenManager.ensureHiddenContainer();
        if (hiddenContainer) {
          logDebug(`[TIS.detach] Moving ${id} to hidden container`);
          hiddenContainer.appendChild(managed.hostElement);
        } else {
          logDebug(`[TIS.detach] Removing ${id} from DOM (no fallback container)`);
          container.removeChild(managed.hostElement);
        }
      }
    }
    managed.terminal.blur();
    managed.hoveredLink = null;
    managed.lastDetachAt = Date.now();
    managed.isVisible = false;
    managed.isDetached = true;
    this.historyRelease.sync(id);
    noteVisiblePanesChanged();
  }

  detachForProjectSwitch(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    this.cancelAttachReveal(managed);

    logDebug(`[TIS.detachForProjectSwitch] ${id}`);
    hideTerminalLinkTooltip(managed.terminal);

    managed.isVisible = false;
    managed.isDetached = true;
    noteVisiblePanesChanged();

    this.resizeController.clearResizeJob(managed);
    this.resizeController.clearSettledTimer(id);

    // Seed the warm-attach target dims from the last measured geometry (#10070).
    // Background-tier resizes only update latestCols/latestRows, never
    // targetCols/targetRows, so a terminal that was only ever resized while
    // backgrounded reattaches with no saved targets — the synchronous
    // warm-attach resize (and the cold-seed before open()) is skipped and the
    // grid flashes 80x24. Backfill here, at the lifecycle boundary where we
    // know the terminal is about to be reattached warm, only when targets are
    // unset and the measured size is real.
    if (!managed.targetCols && managed.latestCols > 0) {
      managed.targetCols = managed.latestCols;
      managed.targetRows = managed.latestRows;
    }

    if (managed.hostElement.parentElement) {
      const hiddenContainer = this.offscreenManager.ensureHiddenContainer();
      if (hiddenContainer && managed.hostElement.parentElement !== hiddenContainer) {
        hiddenContainer.appendChild(managed.hostElement);
      }
    }

    managed.terminal.blur();
    managed.hoveredLink = null;
    managed.lastDetachAt = Date.now();
    this.historyRelease.sync(id);
  }

  fit(id: string): { cols: number; rows: number } | null {
    return this.resizeController.fit(id);
  }

  invalidatePtyGrid(id: string): void {
    this.resizeController.invalidatePtyGrid(id);
  }

  flushResize(id: string): void {
    this.resizeController.flushResize(id);
  }

  /**
   * Cancel all pending panel resize work *without* applying it. Used on
   * optimistic close: `flushResize` would force-drain queued output and reflow
   * scrollback synchronously inside the close click, but stale debounce, idle,
   * or settled work must not fire after detach or trash restore.
   */
  cancelPendingResize(id: string): void {
    this.resizeController.cancelPendingResize(id);
  }

  sendPtyResize(id: string, cols: number, rows: number): void {
    this.resizeController.sendPtyResize(id, cols, rows);
  }

  resize(
    id: string,
    width: number,
    height: number,
    options: { immediate?: boolean; automatic?: boolean } = {}
  ): { cols: number; rows: number } | null {
    return this.resizeController.resize(id, width, height, options);
  }

  private backgroundResizeSession: {
    basis: { width: number; height: number };
    origin: Map<string, { width: number; height: number }>;
  } | null = null;

  /**
   * Window-ratio resize for a backgrounded project view (#10415). A detached
   * WebContentsView keeps its stale viewport until reattach — setBounds()
   * does not propagate while detached and ResizeObservers never fire in a
   * hidden page — so per-panel pixel sizes cannot be re-measured here.
   * Instead each terminal's host size is scaled by the window-bounds ratio,
   * which is exact for 1fr grid tracks and at worst off by ~1 col where
   * fixed chrome doesn't scale. `applyBackgroundResize` moves xterm and the
   * PTY together, so agents wrap at the right width the whole time and the
   * parser never trails the grid the app is drawing for; alt-screen panes are
   * excluded, keep both grids at their pre-background size, and are left to
   * the reveal repair with an obligation the watchdog also honours. By reattach
   * the wake path's `applyDeferredResize` therefore finds cache == current and
   * early-returns; only `reconcileGeometryFresh` on reveal corrects the
   * residual error between the scaled estimate and real layout.
   *
   * Scaling is anchored to a per-background-session snapshot: the basis is
   * the stale viewport (which all `lastWidth`/`lastHeight` measurements were
   * laid out against) and each terminal's origin size is captured the first
   * time it's seen. Every event computes absolute targets from that anchor,
   * so repeated resizes never compound and a terminal skipped in one pass
   * (resize-locked) still lands on the correct size in the next.
   *
   * Gated on `isProjectViewCached()` as well as page visibility (#11443).
   * Caching a project view is `removeChildView` + `setVisible(false)`, and
   * neither flips `document.visibilityState` for a child WebContentsView, so
   * the original visibility-only guard early-returned for every genuinely
   * backgrounded view — the one case this method exists to serve. The reset
   * stays on the "not cached AND visible" branch: a cached view that still
   * reports "visible" must keep its session anchor, not drop it.
   */
  applyBackgroundWindowResize(width: number, height: number): void {
    if (!isProjectViewCached() && document.visibilityState === "visible") {
      // Queued delivery after reactivation — real layout owns geometry again.
      this.backgroundResizeSession = null;
      return;
    }
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const session = (this.backgroundResizeSession ??= {
      basis: { width: window.innerWidth, height: window.innerHeight },
      origin: new Map(),
    });
    if (session.basis.width <= 0 || session.basis.height <= 0) return;
    const widthRatio = width / session.basis.width;
    const heightRatio = height / session.basis.height;
    for (const [id, managed] of this.instances) {
      if (!managed.isOpened) continue;
      // Never size a live alt-screen TUI to this estimate (#11443) — see the
      // choke point in `applyBackgroundResize`. Its box did change, though, so
      // hand it to the reveal repair, which measures real layout (#16359).
      // Skipping before the origin capture also keeps the anchor keyed to first
      // eligibility, so a pane that leaves the alternate screen mid-session
      // still scales from its pre-background size rather than a
      // partially-applied one.
      if (managed.isAltBuffer) {
        managed.revealPendingRepair = true;
        managed.revealPendingGeneration = managed.attachGeneration;
        continue;
      }
      let origin = session.origin.get(id);
      if (!origin) {
        if (managed.lastWidth <= 0 || managed.lastHeight <= 0) continue;
        origin = { width: managed.lastWidth, height: managed.lastHeight };
        session.origin.set(id, origin);
      }
      this.resizeController.applyBackgroundResize(
        id,
        origin.width * widthRatio,
        origin.height * heightRatio
      );
    }
  }

  resetBackgroundResizeBasis(): void {
    this.backgroundResizeSession = null;
  }

  /**
   * Coalesced batch resize for a burst of grid open/close events — runs on
   * the next frame once the burst settles. See
   * {@link TerminalResizePassScheduler.scheduleBatchResize}.
   */
  scheduleBatchResize(ids: string[], options?: BatchResizeOptions): void {
    this.resizePassScheduler.scheduleBatchResize(ids, options);
  }

  /**
   * Chunked, cancellable resize pass across a set of panels — see
   * {@link TerminalResizePassScheduler.runResizePass}.
   */
  runResizePass(ids: string[], options?: ResizePassOptions): void {
    this.resizePassScheduler.runResizePass(ids, options);
  }

  /**
   * Abort any in-flight chunked resize pass without starting a new one — see
   * {@link TerminalResizePassScheduler.cancelActiveResizePass}.
   */
  cancelActiveResizePass(): void {
    this.resizePassScheduler.cancelActiveResizePass();
  }

  scrollToBottom(id: string): void {
    const managed = this.instances.get(id);
    if (managed) {
      this.scrollToBottomSafe(managed);
    }
  }

  private scrollToBottomSafe(managed: ManagedTerminal): void {
    managed._suppressScrollTracking = true;
    try {
      managed.terminal.scrollToBottom();
    } finally {
      managed._suppressScrollTracking = false;
    }
    managed.isUserScrolledBack = false;
    managed.latestWasAtBottom = true;
  }

  scrollToLastActivity(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    if (managed.isAltBuffer) {
      managed.terminal.scrollToBottom();
      return;
    }

    const marker = managed.lastActivityMarker;
    if (!marker || marker.isDisposed || marker.line < 0) {
      managed.terminal.scrollToBottom();
      return;
    }

    const viewportY = managed.terminal.buffer.active.viewportY;
    if (Math.abs(viewportY - marker.line) < 2) {
      managed.terminal.scrollToBottom();
      return;
    }

    managed.terminal.scrollToLine(marker.line);
  }

  subscribeUnseenOutput(id: string, listener: () => void): () => void {
    return this.unseenTracker.subscribe(id, listener);
  }

  /**
   * Subscribe to batch scrollback-restore state changes. The scheduler
   * (`scrollbackRestoreScheduler`) drives every `scrollbackRestoreState`
   * transition and calls `notifyScrollbackRestoreListeners` after each, so
   * the grid-level `BatchScrollbackRestoreBar` can reflect progress without
   * polling. Listeners are batch-scoped (no per-id keying) — the aggregate
   * counts span every managed terminal. Returns an unsubscribe cleanup.
   */
  subscribeScrollbackRestoreState(listener: () => void): () => void {
    this.scrollbackRestoreListeners.add(listener);
    return () => {
      this.scrollbackRestoreListeners.delete(listener);
    };
  }

  notifyScrollbackRestoreListeners(): void {
    for (const listener of this.scrollbackRestoreListeners) {
      try {
        listener();
      } catch (error) {
        logWarn("Scrollback restore listener error", { error });
      }
    }
  }

  // Three primitive accessors rather than one object snapshot: useSyncExternalStore
  // re-renders whenever getSnapshot returns a new reference, so each subscriber
  // reads a stable `number`. The instance map is small, so re-tallying per
  // accessor is cheap and avoids snapshot-caching invalidation bugs.
  getScrollbackRestorePendingCount(): number {
    return this.tallyScrollbackRestore().pendingCount;
  }

  getScrollbackRestoreInProgressCount(): number {
    return this.tallyScrollbackRestore().inProgressCount;
  }

  getScrollbackRestoreTotalCount(): number {
    return this.tallyScrollbackRestore().totalCount;
  }

  private tallyScrollbackRestore() {
    const states: ManagedTerminal["scrollbackRestoreState"][] = [];
    for (const managed of this.instances.values()) {
      states.push(managed.scrollbackRestoreState);
    }
    return tallyScrollbackRestoreStates(states);
  }

  getUnseenOutputSnapshot(id: string): UnseenOutputSnapshot {
    return this.unseenTracker.getSnapshot(id);
  }

  getLastWheelAt(id: string): number {
    return this.instances.get(id)?.lastWheelAt ?? 0;
  }

  resumeAutoScroll(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    managed.isUserScrolledBack = false;
    this.unseenTracker.clearUnseen(id, false);
    this.scrollToBottomSafe(managed);
  }

  setAgentState(id: string, state: AgentState): void {
    this.agentStateController.setAgentState(id, state);
  }

  private handlePostWake(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    // Wake path can restore a terminal whose persisted agentState is "directing"
    // with no controller-owned timer. Clear before any other post-wake work.
    this.agentStateController.checkStaleDirecting(id);

    // Alt-screen panes stay current from the live PTY stream, so skip
    // fit()/sendPtyResize/maybeReflow on reveal: for an unchanged window they
    // are same-size host no-ops, and a real reflow of a live alt frame is the
    // out-of-band hazard #10632 / #10805 guard against. Genuine size changes
    // are handled by the ResizeObserver-driven applyResize path and the
    // reveal-time `reconcileGeometryFresh`, which moves both grids together.
    if (managed.isAltBuffer) return;

    // Re-measure container dimensions after wake so latestCols/latestRows
    // reflect the current window size rather than pre-hibernation cache.
    // fit() already guards against offscreen/small terminals (returns null).
    //
    // EXCEPT when the fit would CHANGE the grid of a still-streaming pane
    // (#10863's wake-path half — same predicate as fullWakeForVisibilityRestore
    // and reconcileGeometryFresh): fit() re-wraps committed scrollback under a
    // CLI mid-paint — the assistant's boot splash is the canonical victim.
    // Defer to the reconciliation watchdog via the reveal-pending obligation;
    // a no-drift fit falls through (its resize is a no-op and the PTY
    // re-assert is dedupe-safe). Alt-buffer panes never reach here.
    this.resizeController.invalidatePtyGrid(id);
    if (this.deferGridChangeForStream(managed, this.proposalDivergesFromGrid(managed))) {
      // Deferred to the watchdog — skip the fit.
    } else {
      const fitResult = this.resizeController.fit(id, { automatic: true });
      if (!fitResult) {
        // Fallback: fit() returned null (terminal offscreen, too small, or
        // resize-locked). PTY-only and lock-aware — it never re-wraps xterm or
        // bypasses an in-flight layout transition. So it only re-asserts the
        // grid xterm holds: a target xterm never adopted (a deferred wake
        // resync leaves one) would split the two grids, and the app would
        // write for a width the parser doesn't have. That pane goes to the
        // reveal repair, which moves both together.
        if (
          managed.latestCols === managed.terminal.cols &&
          managed.latestRows === managed.terminal.rows
        ) {
          this.resizeController.forceImmediateResize(id);
        } else {
          managed.revealPendingRepair = true;
          managed.revealPendingGeneration = managed.attachGeneration;
        }
      }
    }

    if (this.resizeController.hasPendingResize(id)) {
      managed.lastReflowAt = 0;
      return;
    }

    // Kick the IO unpause path for standard terminals that just woke up —
    // without this, a renderer that was paused pre-hibernation can stay
    // blank until the next write or the 3s heartbeat. Throttle is cleared
    // first so this runs unconditionally.
    managed.lastReflowAt = 0;
    this.maybeReflowTerminal(managed);
  }

  private handleBufferModeChange(id: string, isAltBuffer: boolean): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    // Keep alt-buffer TUIs on WebGL through a fleet DOM-mode flip — WebGL has
    // no fractional-cell-height seam, so this is the primary fix for the DOM
    // renderer "zebra" banding on HiDPI displays (#10768). The manager treats
    // an alt-buffer pin like the focus pin: one retained context in DOM mode,
    // a no-op in WebGL mode and when GPU hardware is unavailable.
    if (isAltBuffer) {
      this.webGLManager.pinAltBuffer(id, managed);
    } else {
      this.webGLManager.unpinAltBuffer(id);
    }

    for (const callback of managed.altBufferListeners) {
      try {
        callback(isAltBuffer);
      } catch (err) {
        logError("Alt buffer callback error", err);
      }
    }

    // Don't call fit() here. The alt buffer listeners update React state which
    // changes container padding, and the ResizeObserver on the container handles
    // the resulting layout change. Calling fit() in a rAF would double-trigger
    // the resize path, sending redundant PTY resize events that cause Ink-based
    // TUIs (Gemini CLI) to detect idle re-render loops.
    this.resizeController.clearResizeJob(managed);
  }

  addAltBufferListener(id: string, callback: (isAltBuffer: boolean) => void): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};

    managed.altBufferListeners.add(callback);

    if (managed.isAltBuffer !== undefined) {
      try {
        callback(managed.isAltBuffer);
      } catch (err) {
        logError("Alt buffer callback error", err);
      }
    }

    return () => {
      managed.altBufferListeners.delete(callback);
    };
  }

  getAltBufferState(id: string): boolean {
    const managed = this.instances.get(id);
    return managed?.isAltBuffer ?? false;
  }

  private handlePaddingPaintChange(id: string, paint: TerminalPaddingPaint): void {
    const managed = this.instances.get(id);
    if (!managed?.paddingPaintListeners) return;
    for (const callback of managed.paddingPaintListeners) {
      try {
        callback(paint);
      } catch (err) {
        logError("Padding paint callback error", err);
      }
    }
  }

  /**
   * Subscribes to the app-painted padding colours (#13160). Fires immediately
   * with the last sample, then only when the sampled result changes.
   */
  addPaddingPaintListener(id: string, callback: (paint: TerminalPaddingPaint) => void): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};

    managed.paddingPaintListeners ??= new Set();
    const listeners = managed.paddingPaintListeners;
    listeners.add(callback);

    try {
      callback(managed.paddingPaint ?? NO_PADDING_PAINT);
    } catch (err) {
      logError("Padding paint callback error", err);
    }

    return () => {
      listeners.delete(callback);
    };
  }

  /**
   * Returns whether DEC private mode 2026 (Synchronized Output / BSU+ESU) is
   * currently open on the terminal. Returns `null` when the terminal is
   * unknown or its xterm instance hasn't surfaced the mode (e.g. test mocks).
   *
   * Diagnostic-only — the value lags `terminal.write()` by one parser tick
   * because xterm processes writes asynchronously, so it should not be used
   * to gate writes synchronously.
   */
  getSynchronizedOutputMode(id: string): boolean | null {
    const managed = this.instances.get(id);
    if (!managed) return null;
    const mode = managed.terminal.modes?.synchronizedOutputMode;
    return typeof mode === "boolean" ? mode : null;
  }

  getAgentState(id: string): AgentState | undefined {
    const managed = this.instances.get(id);
    return managed?.agentState;
  }

  addAgentStateListener(id: string, callback: AgentStateCallback): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};

    managed.agentStateSubscribers.add(callback);

    if (managed.agentState !== undefined) {
      try {
        callback(managed.agentState);
      } catch (err) {
        logError("Agent state callback error", err);
      }
    }

    return () => {
      managed.agentStateSubscribers.delete(callback);
    };
  }

  captureBufferText(id: string, maxChars: number = 20000): string {
    const managed = this.instances.get(id);
    if (!managed) return "";

    const buf = managed.terminal.buffer.active;
    if (buf.length === 0) return "";

    // Tail-scan: collect lines from the bottom up, widening the window in
    // doubling rounds until the *stripped* (visible) length reaches maxChars or
    // the buffer is exhausted. Keying the stop condition on stripped length —
    // not raw length — keeps the result identical to the old full-buffer scan
    // even on escape-dense agent output, where stripping can shrink the text
    // well below a fixed raw margin. Typical output settles in one round; the
    // worst case (all escape codes) is bounded by the old full-scan cost.
    const tail: string[] = []; // bottom-up; reversed to forward order before join
    let rawLen = 0;
    let i = buf.length - 1;
    let budget = maxChars * 2;
    for (;;) {
      while (i >= 0 && rawLen < budget) {
        const line = buf.getLine(i);
        i--;
        if (!line) continue;
        const s = line.translateToString(true);
        tail.push(s);
        rawLen += s.length + 1; // +1 for the "\n" separator
      }
      const text = stripAnsiAndOscCodes([...tail].reverse().join("\n"));
      if (text.length >= maxChars) return text.slice(-maxChars);
      if (i < 0) return text; // whole buffer consumed, still under budget
      budget *= 2;
    }
  }

  registerPostCompleteHook(id: string, callback: PostCompleteHook): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};

    managed.postCompleteMarker?.dispose();
    managed.postCompleteHook = callback;

    if (!managed.isAltBuffer) {
      managed.postCompleteMarker = managed.terminal.registerMarker(0);
    } else {
      managed.postCompleteMarker = undefined;
    }

    return () => {
      this.unregisterPostCompleteHook(id);
    };
  }

  unregisterPostCompleteHook(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    managed.postCompleteMarker?.dispose();
    managed.postCompleteMarker = undefined;
    managed.postCompleteHook = undefined;
  }

  setFocused(id: string, isFocused: boolean): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    managed.isFocused = isFocused;
    managed.lastActiveTime = Date.now();
    // Track the focused terminal in the WebGL manager: when the count-based
    // mode switch has the fleet on the DOM renderer, the pin keeps exactly
    // one context on the pane the user is reading. Focus is tracked here
    // (not in onTierApplied) because same-tier focus moves dedup away the
    // tier application.
    if (isFocused) {
      this.webGLManager.pinFocus(id, managed);
    }
    this.historyRelease.sync(id);
  }

  isFocused(id: string): boolean {
    return this.instances.get(id)?.isFocused === true;
  }

  focus(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    const terminal = managed.terminal;
    const buffer = terminal.buffer.active;
    const savedViewportY = buffer.viewportY;
    const wasAtBottom = savedViewportY >= buffer.baseY;

    // xterm 6.0 wraps `.xterm-screen` in a VS-Code-derived SmoothScrollableElement
    // whose internal `_handleScroll` mirrors native `scrollTop` changes back into
    // `buffer.ydisp`. `CoreBrowserTerminal.focus()` calls
    // `textarea.focus({ preventScroll: true })`, but Chromium bypasses that flag
    // when IME composition initializes or the Selection API touches the textarea
    // synchronously after focus. When the bypass fires, the browser runs
    // `scrollIntoView` to reveal the helper textarea (styled `top: 0; left: -9999em`
    // by default), yanking the scroll wrapper to y=0 — which xterm mirrors back
    // into ydisp=0, flashing the terminal to the top of scrollback for one frame.
    // The flash is only visible on taller terminals where the scroll distance
    // from cursor to row 0 is large enough to perceive. Smooth-scroll is disabled
    // (smoothScrollDuration=0), so the scroll sync is synchronous — restoring
    // ydisp inline here runs before any render commits.
    managed._suppressScrollTracking = true;
    try {
      terminal.focus();

      const curBuffer = terminal.buffer.active;
      if (wasAtBottom) {
        if (curBuffer.viewportY < curBuffer.baseY) {
          terminal.scrollToBottom();
        }
      } else if (curBuffer.viewportY !== savedViewportY) {
        terminal.scrollToLine(savedViewportY);
      }
    } finally {
      managed._suppressScrollTracking = false;
    }
  }

  /**
   * The renderer these panes are shown with changed (a settled DOM-mode flip,
   * a pin moving, WebGL lost or failing to attach), so the cell their grids
   * are counted in did too, with no box changing to say so. Each is marked for
   * a fresh measurement, which no pixel dedup can skip, and the ones on screen
   * are measured now as an automatic fit: a grid change waits for output
   * already on its way to parse and for an open frame to close. A hidden one
   * is measured when it's revealed. Deferred a microtask: this arrives from
   * inside the WebGL manager's mode and pin bookkeeping.
   */
  private remeasureForGridRenderer(ids: string[] | null): void {
    const targets = ids ?? [...this.instances.keys()];
    for (const id of targets) {
      const managed = this.instances.get(id);
      if (!managed) continue;
      managed.gridCellDirty = true;
      // A hidden pane's queued grid was counted in the old cell; its reveal
      // measures again.
      if (!managed.isVisible) this.resizeController.cancelPendingResize(id);
    }
    void (async () => {
      await Promise.resolve();
      for (const id of targets) {
        const managed = this.instances.get(id);
        if (!managed?.gridCellDirty || !managed.isVisible) continue;
        try {
          this.resizeController.fit(id, { automatic: true });
        } catch (error) {
          logError("grid re-measure after a renderer change failed", error, { id });
        }
        await yieldToScheduler();
      }
    })();
  }

  /**
   * True when the container proposes a grid DIFFERENT from the live xterm grid
   * — i.e. a fit() here would actually re-wrap the buffer, not just re-assert.
   * Shared divergence probe for the out-of-band geometry writers below.
   */
  private proposalDivergesFromGrid(managed: ManagedTerminal): boolean {
    const proposal = proposeGridDimensions(managed);
    return (
      proposal !== undefined &&
      proposal.cols > 1 &&
      proposal.rows > 1 &&
      (proposal.cols !== managed.terminal.cols || proposal.rows !== managed.terminal.rows)
    );
  }

  /**
   * #10863's out-of-band-geometry guard, shared by every wake/reveal-path
   * geometry writer (fullWakeForVisibilityRestore, handlePostWake,
   * resetRenderer): a fit/deferred-resize that would CHANGE the grid of a
   * still-streaming main-buffer pane re-wraps committed scrollback under the
   * CLI's cursor-relative repaint — the assistant boot corruption — and one
   * over output not yet parsed, or inside an open DEC 2026 frame, lands that
   * output on the wrong rows ({@link mainGridChangeDeferred}). When that
   * hazard is live this arms the reveal-pending obligation (the watchdog's
   * reveal branch runs the fresh atomic reconcile once the stream quiesces)
   * and returns true so the caller skips its geometry step. The
   * ResizeObserver-driven applyResize path is NOT gated here — user-visible
   * layout changes must keep flowing to the PTY.
   *
   * An explicitly-forced `resetRenderer` (#11638) does not consult this at all
   * — it takes {@link forceGeometryResync} instead. The hazard this guards is
   * the AUTOMATIC out-of-band re-wrap; a user who pressed Redraw has already
   * decided the pane is broken.
   */
  private deferGridChangeForStream(managed: ManagedTerminal, gridWouldChange: boolean): boolean {
    if (
      !gridWouldChange ||
      managed.isAltBuffer ||
      !mainGridChangeDeferred(managed, this.dataBuffer.getQueuedBytes(managed.id), Date.now())
    ) {
      return false;
    }
    managed.revealPendingRepair = true;
    managed.revealPendingGeneration = managed.attachGeneration;
    return true;
  }

  /**
   * The explicit-Redraw geometry step (#11638). Runs INSTEAD of the guarded
   * `fit()` below, never in addition to it: `reconcileGeometryFresh` is
   * lock-exempt, measures fresh from the live DOM box, and moves xterm and the
   * PTY together in one synchronous step — `fit()` would re-introduce the
   * resize lock and, for a settled-strategy agent, split the two grids across
   * ~500ms. There is deliberately no `fit()` fallback when this returns false:
   * every reason it can fail (occluded host, sub-50px box, no cell metrics) is
   * a reason `fit()` would fail too.
   */
  private forceGeometryResync(id: string, managed: ManagedTerminal): void {
    if (!this.resizeController.reconcileGeometryFresh(id, { force: true })) {
      // Unmeasurable/transitional box — hand the obligation to the watchdog
      // exactly as the suppression-clear path does, so a pane that becomes
      // measurable later still converges.
      managed.revealPendingRepair = true;
      managed.revealPendingGeneration = managed.attachGeneration;
      return;
    }

    // Deliberately does NOT clear `revealPendingRepair`. That flag is
    // multiplexed: the reveal controller also arms it when an open DEC 2026
    // synchronized-output block forced it to defer the atlas repair / refresh /
    // unpause (TerminalRevealController, #10632), which a geometry step does
    // not discharge. Clearing it here to save the watchdog one near-no-op tick
    // would drop that unrelated obligation on the floor and leave the pane
    // stale until the next click or heartbeat. The redundant tick is cheap;
    // the lost repair is not.

    // Re-arm the geometry circuit breaker only on DEMONSTRATED convergence.
    // reconcileGeometryFresh's boolean is measurability, not convergence:
    // `resizeTerminal` parks the xterm resize during a serialized restore.
    // Comparing the live grid against the geometry just measured is the only
    // real signal, and it mirrors what the watchdog's converged branch does.
    if (
      managed.terminal.cols === managed.latestCols &&
      managed.terminal.rows === managed.latestRows
    ) {
      managed.geometryRepairAttempts = 0;
      managed.geometryRepairGaveUp = false;
      managed.geometryRepairGeneration = managed.attachGeneration;
    }
  }

  /**
   * A person's Redraw (#18452). The renderer repair alone repaints the cells
   * xterm holds, and most garbled agent panes have wrong cells in the buffer
   * itself, so this repaints the screen from the host's copy and then asks a
   * full-screen app for a fresh frame, for corruption the host shares.
   * Repeated requests while one runs share it.
   */
  hardRedraw(id: string): Promise<void> {
    const managed = this.instances.get(id);
    if (!managed) return Promise.resolve();
    const running = this.hardRedraws.get(managed);
    if (running) return running;
    // Never rejects: a person's Redraw has no error to show for a pane it
    // couldn't rebuild, and the action doesn't wait on it.
    const run = this.runHardRedraw(id, managed)
      .catch((error: unknown) => {
        logWarn(`[TerminalInstanceService] ${id}: hard redraw failed`, { error });
      })
      .finally(() => {
        this.hardRedraws.delete(managed);
      });
    this.hardRedraws.set(managed, run);
    return run;
  }

  private async runHardRedraw(id: string, managed: ManagedTerminal): Promise<void> {
    if (!this.resetRenderer(id, { force: true })) return;
    // An exited pane has no app to repaint and keeps its exit marker; a worker
    // mirror paints its own snapshots, which a host restore would race.
    if (managed.ptyExited || this.workerIngestController.getIngest(id)?.shouldDivert()) return;

    // A pane following another view's PTY grid adopts each resize it echoes,
    // which a restore window would park and replay at the wrong grid.
    if (!this.followsPty(id)) await this.rebuildFromHost(id, managed);
    if (this.instances.get(id) !== managed) return;
    // Whether or not the rebuild ran: corruption the host shares, or a host
    // that couldn't answer, still leaves the app's own frame to fix it.
    await this.nudgeAppRepaint(id, managed);
  }

  /**
   * Repaint the pane's screen from the host's, under the refill's paint and
   * input holds, so the stale screen stays up until the new one has parsed and
   * nothing is typed against a half-painted one. The refill also writes an
   * exit marker that lands meanwhile after the repaint, not under it. The
   * pane's history stays as it is: the host's may be shorter (a trimmed
   * mirror, a respawned session) and is never a safe stand-in for it.
   *
   * Under a geometry hold throughout: the restore window parks a resize rather
   * than applying it, defers output the PTY then writes for the new grid, and
   * a replay leaving the alternate screen would apply a resize parked for its
   * exit, so a resize inside the window could reflow the pane's history. Held,
   * the pane closes on the grid it opened with, and is then measured the way
   * an observer tick would, with its debounce and resize strategy.
   */
  private async rebuildFromHost(id: string, managed: ManagedTerminal): Promise<boolean> {
    this.resizeController.holdGeometry(id);
    try {
      return await this.rebuildFromHostHeld(id, managed);
    } finally {
      if (this.resizeController.releaseGeometry(id) && this.instances.get(id) === managed) {
        this.measureAfterHold(managed, id);
      }
    }
  }

  /**
   * Measure a pane whose resizes a hold refused, the way an observer tick
   * would, with its debounce and resize strategy. The hold also cancelled any
   * resize queued for a box already cached, which the tick would dedup, so the
   * cache goes first.
   */
  private measureAfterHold(managed: ManagedTerminal, id: string): void {
    managed.lastWidth = 0;
    this.runResizePass([id]);
  }

  private async rebuildFromHostHeld(id: string, managed: ManagedTerminal): Promise<boolean> {
    const controller = new AbortController();
    // Bounds the host's answer only: once a snapshot is in hand, the repaint
    // runs to the end.
    const deadline = setTimeout(() => controller.abort(), HARD_REDRAW_RESTORE_TIMEOUT_MS);
    this.hardRedrawReads.set(id, controller);
    try {
      return await this.historyRelease.refillBehindScreen(
        id,
        async (ready) => {
          const beforeWrite = async (snapshot: SerializedTerminalSnapshot) => {
            clearTimeout(deadline);
            if (controller.signal.aborted || this.followsPty(id)) return false;
            if (this.screenHoldsImage(managed)) {
              logDebug(`[TerminalInstanceService] ${id}: Redraw kept a screen showing an image`);
              return false;
            }
            if (!(await screenReplayStaysOnScreen(snapshot.data, managed.terminal))) {
              logDebug(`[TerminalInstanceService] ${id}: Redraw kept a screen that would scroll`);
              return false;
            }
            return ready();
          };
          // Output on its way moves the stream past the read; a quiet moment
          // between chunks is usually one more read away.
          for (let attempt = 0; attempt < HARD_REDRAW_READ_ATTEMPTS; attempt++) {
            const outcome = await this.restoreController.repaintScreenKeepingHistory(id, {
              signal: controller.signal,
              beforeWrite,
            });
            if (outcome !== "moved") return outcome === "painted";
            if (controller.signal.aborted || this.instances.get(id) === undefined) return false;
          }
          logDebug(`[TerminalInstanceService] ${id}: Redraw kept the screen; output kept moving`);
          return false;
        },
        true
      );
    } catch (error) {
      logWarn(`[TerminalInstanceService] ${id}: hard redraw restore threw`, { error });
      return false;
    } finally {
      clearTimeout(deadline);
      if (this.hardRedrawReads.get(id) === controller) this.hardRedrawReads.delete(id);
    }
  }

  /**
   * Whether the pane's screen shows an image. The host's snapshot carries no
   * pixels, so a repaint would replace it with text. Images elsewhere are
   * safe: the clear erases only the active screen, row by row, which keeps
   * their markers.
   */
  private screenHoldsImage(managed: ManagedTerminal): boolean {
    const images = managed.imageAddon;
    if (!images || images.storageUsage <= 0) return false;
    const buffer = managed.terminal.buffer.active;
    for (let y = buffer.baseY; y < buffer.baseY + managed.terminal.rows; y++) {
      for (let x = 0; x < managed.terminal.cols; x++) {
        if (images.getImageAtBufferCell(x, y)) return true;
      }
    }
    return false;
  }

  /**
   * Get a full-screen app to draw its whole frame again: one PTY row more and
   * back, at the same width. More, because a shorter PTY makes the host's
   * mirror trim its own history to keep a bottom-row cursor on screen. The width stays put because a narrow-and-restore
   * is what makes Ink leak duplicate frames into scrollback, and only the PTY
   * moves, so the pane's own grid never reflows. A same-size resize would be
   * dropped by the host and by the kernel, and Node apps only see a resize
   * when the size they read has changed, so the size has to really change.
   *
   * Only for the alternate screen: an inline app redraws by cursor-up and
   * erase over rows it may no longer reach, which is the duplicate-frame
   * hazard. Never Ctrl+L, which is input to whatever has the foreground. Not
   * on a Windows host, where ConPTY re-emits and re-wraps the screen on each
   * resize, nor from a remote window, whose relay coalesces resizes.
   */
  private async nudgeAppRepaint(id: string, managed: ManagedTerminal): Promise<void> {
    if (!managed.isAltBuffer || managed.ptyExited) return;
    if (isHostWindows() || isRemoteWindow()) return;
    // Something else owns this pane's grid or output right now: a drag, a
    // restore replaying at the stable grid, or another view driving the PTY.
    if (this.resizeController.isResizeLocked(id) || managed.isSerializedRestoreInProgress) return;
    const cols = managed.ptyCols ?? managed.terminal.cols;
    const rows = managed.ptyRows ?? managed.terminal.rows;
    const taller = normalizeTerminalGridDimension(rows + 1);
    if (taller === rows) return;

    this.resizeController.holdGeometry(id);
    let returned = false;
    try {
      try {
        const grown = this.awaitPtyGrid(id, cols, taller);
        terminalClient.resize(id, cols, taller);
        if (!(await grown)) return;
        // The app reads its size when it handles SIGWINCH, so the return must
        // wait for that, or it reads the size it started with and skips the
        // frame. Best effort: an app busier than this still gets the return.
        await new Promise((resolve) => setTimeout(resolve, HARD_REDRAW_NUDGE_DWELL_MS));
      } finally {
        // Always back to the grid the pane shows, even when the pane went away
        // or the grow never echoed: a PTY left a row taller would draw past it.
        if (this.instances.get(id) === managed && !managed.ptyExited) {
          const back = this.awaitPtyGrid(id, cols, rows);
          terminalClient.resize(id, cols, rows);
          returned = await back;
        }
      }
    } finally {
      // An unconfirmed return leaves the PTY's grid unknown, so the next fit
      // asserts it rather than trusting the one last sent.
      if (!returned) {
        this.resizeController.invalidatePtyGrid(id);
        // The PTY may still be a row off: the next measurement sends its grid
        // even when the pane's own grid already fits.
        managed.reassertPtyGrid = true;
      }
      if (this.resizeController.releaseGeometry(id) && this.instances.get(id) === managed) {
        this.measureAfterHold(managed, id);
      }
    }
  }

  // Only the echo of this grid counts: a result for an earlier resize still in
  // flight says nothing about the one just sent.
  private awaitPtyGrid(id: string, cols: number, rows: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        unsubscribe();
        resolve(false);
      }, HARD_REDRAW_RESIZE_ECHO_TIMEOUT_MS);
      const unsubscribe = terminalClient.onResizeResult((resultId, result) => {
        if (resultId !== id) return;
        if (result.appliedCols !== cols || result.appliedRows !== rows) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(true);
      });
    });
  }

  /**
   * Recover a terminal's renderer the way the manual "Redraw" action does.
   * Returns whether the repair ACTUALLY ran: false when it self-skipped on its
   * own guards (gone/hibernated/disconnected/sub-50px box). Callers that must
   * guarantee a redraw (the project-switch suppression-clear, #10632) use the
   * return value to know whether the obligation still needs to be carried — a
   * geometry sub-step that could not converge does NOT flip it, since the
   * renderer repair itself still ran.
   *
   * `options.force` (#11638) marks an explicit user Redraw and takes the
   * ungated atomic geometry path; every automatic caller omits it and keeps
   * #10863's streaming deferral.
   */
  resetRenderer(id: string, options: TerminalResyncOptions = {}): boolean {
    const managed = this.instances.get(id);
    if (!managed) return false;

    try {
      if (!managed.hostElement.isConnected) {
        logDebug(`resetRenderer skipped for ${id}: not connected`);
        return false;
      }
      if (managed.hostElement.clientWidth < 50 || managed.hostElement.clientHeight < 50) {
        logDebug(
          `resetRenderer skipped for ${id}: too small (${managed.hostElement.clientWidth}x${managed.hostElement.clientHeight})`
        );
        return false;
      }

      logDebug(`resetRenderer running for ${id}`);

      // Recover this terminal's renderer WITHOUT clearing the shared texture
      // atlas: clearTextureAtlas() flushes xterm's module-global atlas shared by
      // every WebGL terminal with matching font/theme, blanking co-owner panes
      // until they get their own resize/click trigger (#9701). repairAtlasForReactivation
      // does a local-only model reset + refresh on this terminal's pool entry and
      // returns false for DOM-renderer terminals, where we fall back to a plain
      // refresh so the targeted pane still repaints.
      if (!this.webGLManager.repairAtlasForReactivation(id)) {
        managed.terminal.refresh(0, managed.terminal.rows - 1);
      }

      // The geometry step. Two exclusive branches (#11638):
      //
      // force — an explicit user Redraw. Runs the lock-exempt atomic reconcile
      // unconditionally. The stream gate below can never open for a busy agent
      // (Claude Code repaints several times a second, so `lastWriteAt` is never
      // 300ms stale), and the watchdog backstop the gate defers to tests the
      // same predicate — so without this branch the ONLY step that can correct
      // a wrong grid is dead on exactly the panes Redraw exists for.
      //
      // default — every automatic caller (handleBackendRecovery, the
      // project-switch suppression clear, the post-drag reparent). Same #10863
      // guard as handlePostWake: never fit-rewrap a streaming main-buffer pane.
      // The suppression-clear timer that drives this on project switch-back
      // lands exactly in the assistant's cold-resume boot window; the
      // atlas/refresh recovery above already ran, and the armed watchdog
      // obligation converges the grid once the stream quiesces.
      if (options.force) {
        try {
          this.forceGeometryResync(id, managed);
        } catch (error) {
          logError(`resetRenderer forced resync failed for ${id}`, error);
          // Same obligation the unmeasurable-box branch arms: a throw is no
          // more converged than a false, and dropping it here would leave the
          // pane with no path back to a correct grid.
          managed.revealPendingRepair = true;
          managed.revealPendingGeneration = managed.attachGeneration;
        }
      } else if (!this.deferGridChangeForStream(managed, this.proposalDivergesFromGrid(managed))) {
        try {
          this.resizeController.fit(id, { automatic: true });
        } catch (error) {
          logError(`resetRenderer fit failed for ${id}`, error);
        }
      }
    } catch (error) {
      logError(`resetRenderer failed for ${id}`, error);
    }

    // Resume a renderer stuck at _isPaused=true so the pane actually redraws.
    // Runs independently of the refresh/fit block so the user-invokable escape
    // hatch works even when fit() throws. Clear the throttle so any follow-up
    // automatic repair (onWriteParsed, heartbeat, focus) fires immediately.
    const termEl = managed.terminal.element;
    if (termEl) {
      try {
        // The layout flush the reveal/wake sequences rely on. It cannot unpause
        // anything on its own (#11800) — the real repair is below.
        forceXtermReflow(termEl);
      } catch (error) {
        logWarn(`forceXtermReflow failed for ${id}`, { error });
      }
      if (options.force) {
        // A PERSON asked for this — the same foreground gate #11638 uses below.
        // Their explicit "this pane is broken" signal re-arms the breaker, so a
        // latch accrued by autonomous sweeps can't make the manual escape hatch
        // a no-op. One user-initiated attempt can't become a retry loop.
        resetRendererUnpauseBreaker(managed);
        forceXtermRendererUnpause(managed.terminal);
      } else {
        // Automatic callers — backend recovery, the project-switch reveal, and
        // the post-drag repair — stay inside the shared cap. Re-arming for them
        // would clear the latch on a timer and hand the periodic sweeps a fresh
        // budget forever, which is the loop this whole change removes.
        attemptRendererUnpause(managed);
      }
      managed.lastReflowAt = 0;
    }
    return true;
  }

  handleBackendRecovery(): void {
    // ConPTY repaints the whole viewport on a new console's first frame, which
    // would erase a notice written now (W-032). The host's platform, not this
    // window's, decides whether the respawned PTYs are ConPTY.
    const deferNotice = isHostWindows();
    this.instances.forEach((managed, id) => {
      // A restarted host numbers its streams from scratch, so a fence from the
      // old one would swallow the new host's first output.
      clearStreamOffsets(managed);
      try {
        // Fine under ConPTY too: Main announces the restart before it replays
        // the spawns, so this lands ahead of the new console's first frame, and
        // xterm's soft reset leaves the cursor where it is.
        writeLocal(managed, "\x1b[!p");

        // Ahead of the notice on purpose: under ConPTY the resize this forces
        // can repaint the console, so it belongs inside the burst the deferred
        // notice waits out rather than after it.
        this.resizeController.invalidatePtyGrid(id);
        this.resetRenderer(id);

        const timestamp = new Date().toLocaleTimeString();
        if (deferNotice) {
          this.recoveryNotices.schedule(id, managed, timestamp);
        } else {
          writeLocal(managed, `\r\n\x1b[33m[${timestamp}] ${RECOVERY_NOTICE_MESSAGE}\x1b[0m\r\n`);
        }
      } catch (error) {
        logError(`Failed to recover terminal ${id}`, error);
      }
    });
  }

  updateOptions(id: string, options: Partial<Terminal["options"]>): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    const textMetricKeys = ["fontSize", "fontFamily", "lineHeight", "letterSpacing", "fontWeight"];
    const textMetricsChanged = textMetricKeys.some((key) => key in options);

    Object.entries(options).forEach(([key, value]) => {
      // A released terminal's capacity is restored with its history on reveal.
      if (key === "scrollback" && managed.historyReleased) return;
      // @ts-expect-error xterm options are indexable
      managed.terminal.options[key] = value;
    });
    // Theme/font/etc. updates flow through `BASE_TERMINAL_OPTIONS` which
    // unconditionally sets cursorBlink:true — re-clamp through the policy
    // helper so a BACKGROUND/VISIBLE plain terminal doesn't silently start
    // its blink timer again on a font or theme change.
    this.applyCursorBlinkPolicy(managed);

    if (textMetricsChanged) {
      managed.lastWidth = 0;
      managed.lastHeight = 0;
      this.resizeController.fit(id, { automatic: true });
    }
    if ("theme" in options) {
      managed.terminal.refresh(0, managed.terminal.rows - 1);
    }
  }

  applyGlobalOptions(options: Partial<Terminal["options"]>): void {
    const textMetricKeys = ["fontSize", "fontFamily", "lineHeight", "letterSpacing", "fontWeight"];
    const entries = Object.entries(options);

    this.instances.forEach((managed, id) => {
      // The global sync always carries theme + font keys, and mounted terminals
      // have usually received the same values from XtermAdapter already. Diff
      // per instance against what xterm holds so an unchanged font does not
      // refit (forced layout + PTY resize RPC) every terminal on a theme change,
      // and an unchanged theme does not force an extra full repaint.
      const changedKeys = entries.filter(
        ([key, value]) =>
          Reflect.get(managed.terminal.options, key) !== value &&
          !(key === "scrollback" && managed.historyReleased)
      );
      for (const [key, value] of changedKeys) {
        // @ts-expect-error xterm options are indexable
        managed.terminal.options[key] = value;
      }
      // Same rationale as updateOptions: re-clamp cursorBlink so a global
      // theme/font change doesn't silently re-enable the blink timer on
      // backgrounded plain terminals.
      this.applyCursorBlinkPolicy(managed);

      if (changedKeys.some(([key]) => textMetricKeys.includes(key))) {
        managed.lastWidth = 0;
        managed.lastHeight = 0;
        this.resizeController.fit(id, { automatic: true });
      }
      if (changedKeys.some(([key]) => key === "theme")) {
        managed.terminal.refresh(0, managed.terminal.rows - 1);
      }
    });
  }

  /**
   * Re-measure character cell metrics for every live terminal and refit.
   *
   * Called when JetBrains Mono finishes loading *after* the startup font timeout
   * already unblocked `terminal.open()` (#9776). Those terminals measured their
   * cell size against the fallback monospace stack, so the grid is sized wrong
   * for the rest of the session. xterm's CharSizeService only re-measures on a
   * genuine `fontFamily`/`fontSize` change — `OptionsService` dedups same-value
   * sets — so we briefly poke `fontFamily` to a distinct (but visually
   * identical, trailing-space) string and restore it, firing the re-measure,
   * then refit so cols/rows recompute against the corrected cell metrics.
   */
  repairFontGrid(): void {
    this.instances.forEach((managed, id) => {
      try {
        const current = managed.terminal.options.fontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY;
        // A trailing space parses identically in CSS (no visible flicker) but is
        // a distinct string, so it defeats OptionsService's same-value dedup and
        // fires onMultipleOptionChange -> CharSizeService.measure() twice.
        managed.terminal.options.fontFamily = `${current} `;
        managed.terminal.options.fontFamily = current;
        // fit() doesn't read these, but the ResizeObserver-driven resize() path
        // dedups by pixel size — reset so the next observation isn't suppressed.
        managed.lastWidth = 0;
        managed.lastHeight = 0;
        this.resizeController.fit(id, { automatic: true });
      } catch (error) {
        logError("Failed to repair terminal font grid", error, { id });
      }
    });
  }

  applyRendererPolicy(id: string, tier: TerminalRefreshTier): void {
    this.rendererPolicy.applyRendererPolicy(id, tier);
  }

  updateRefreshTierProvider(id: string, provider: RefreshTierProvider): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    managed.getRefreshTier = provider;
  }

  boostRefreshRate(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    this.rendererPolicy.applyRendererPolicy(id, TerminalRefreshTier.BURST);
  }

  /**
   * Initialize the backend tier state for a reconnected terminal.
   * This ensures proper wake behavior after project switch by setting
   * the frontend's lastBackendTier to match the actual backend state.
   */
  initializeBackendTier(id: string, tier: "active" | "background"): void {
    this.rendererPolicy.initializeBackendTier(id, tier);
  }

  reduceScrollback(id: string, targetLines: number): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    reduceScrollback(managed, targetLines);
  }

  // Memory-pressure reclaim for every terminal this view isn't showing.
  // Visibility, not refresh tier: a hidden pane streaming output sits at BURST,
  // and a just-revealed one can still read BACKGROUND. Eligibility is read
  // here, when the request lands, so a pane revealed after main sent it is
  // spared; the reducer's own guards and cooldown still apply.
  reduceScrollbackHidden(targetLines: number): void {
    for (const managed of this.instances.values()) {
      if (managed.isVisible) continue;
      const before = managed.terminal.options.scrollback ?? 0;
      reduceScrollback(managed, targetLines);
      if ((managed.terminal.options.scrollback ?? 0) < before) {
        managed.scrollbackPressureCapped = true;
      }
    }
  }

  // Every policy re-derive goes through here. A hidden pressure-capped pane
  // may be lowered further but never raised — a streaming agent would refill
  // the memory mid-episode — until its reveal lifts the cap.
  private reapplyScrollbackPolicy(managed: ManagedTerminal): void {
    if (managed.isVisible) managed.scrollbackPressureCapped = undefined;
    restoreScrollback(managed, { shrinkOnly: managed.scrollbackPressureCapped === true });
  }

  restoreScrollback(id: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    this.reapplyScrollbackPolicy(managed);
  }

  applyAgentPromotion(id: string, agentId: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    if (managed.runtimeAgentId === agentId) {
      this.reapplyScrollbackPolicy(managed);
      return;
    }
    managed.runtimeAgentId = agentId;
    // Runtime-promoted agents (detected via parser, not launchAgentId) start
    // life as plain terminals and may have cursorBlink:true. Force the agent
    // policy now so background promotions don't keep the blink timer alive.
    this.applyCursorBlinkPolicy(managed);
    this.reapplyScrollbackPolicy(managed);
    // Route through wantsWebGLAtTier so an off-screen promotion (background
    // worktree detected mid-stream) doesn't register a fleet-wide want; the
    // reveal path re-acquires it when the pane comes on-screen (#10671).
    if (managed.isOpened && this.webGLPolicy.wantsWebGLAtTier(managed, managed.lastAppliedTier)) {
      this.webGLManager.ensureContext(id, managed);
    }
  }

  clearAgentPromotion(id: string): void {
    const managed = this.instances.get(id);
    if (!managed?.runtimeAgentId) return;
    managed.runtimeAgentId = undefined;
    // Demoted to plain terminal — re-evaluate the blink policy so a focused
    // pane gets its blinking cursor back.
    this.applyCursorBlinkPolicy(managed);
    this.reapplyScrollbackPolicy(managed);
    // Agent demotion is authoritative — cancel any pending hide-dwell so the
    // timer can't fire later and call releaseContext on a stale slot. Any
    // visible pane stays WebGL-eligible as a plain terminal now (#11193), so
    // keep (or acquire) its context instead of churning it through a release.
    this.cancelWebGLHideTimer(managed);
    if (managed.isOpened && this.webGLPolicy.wantsWebGLAtTier(managed, managed.lastAppliedTier)) {
      this.webGLManager.ensureContext(id, managed);
    } else {
      this.webGLManager.releaseContext(id);
    }
    this.maybeReflowTerminal(managed);
  }

  // Re-derive the scrollback policy for every live terminal. Called on
  // resource-profile changes after setAgentScrollbackMaxLines so the new agent
  // ceiling applies to terminals that are already open — hidden ones included,
  // since they hold most of the memory. restoreScrollback guards any shrink
  // that would evict history.
  //
  // Skipped in performance mode: its fixed limit ignores the agent ceiling,
  // and its restore writes unconditionally, past those guards.
  restoreScrollbackAll(): void {
    if (usePerformanceModeStore.getState().performanceMode) return;
    for (const managed of this.instances.values()) {
      this.reapplyScrollbackPolicy(managed);
    }
  }

  /**
   * Observe renderer-instance teardown for any panel.
   *
   * Distinct from `addExitListener`, and deliberately so: `destroy` *clears*
   * the exit subscribers rather than firing them, so a consumer holding work
   * against a live instance gets no signal from the exit path when the panel is
   * restarted, closed, or reset. This is the one funnel all seven destruction
   * call sites reach, which is why the notification belongs here rather than
   * hand-wired at each of them.
   *
   * Registered by id-agnostic consumers, so the callback receives the id.
   */
  addInstanceDestroyedListener(cb: (id: string) => void): () => void {
    this.instanceDestroyedSubscribers.add(cb);
    return () => this.instanceDestroyedSubscribers.delete(cb);
  }

  /**
   * A terminal whose PTY went away without an exit event reaching this view —
   * the host that ran it restarted, and no longer lists it. The pane reads as
   * exited, with no exit code, because none was seen.
   */
  reportLost(id: string, note: string): void {
    const managed = this.instances.get(id);
    if (!managed) return;
    this.clearPtyGeometryEcho(managed);
    writeLocal(managed, `\r\n\x1b[90m[${note}]\x1b[0m\r\n`);
    managed.exitSubscribers.forEach((cb) => cb(null));
  }

  addExitListener(id: string, cb: (exitCode: number | null) => void): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};
    managed.exitSubscribers.add(cb);
    return () => managed.exitSubscribers.delete(cb);
  }

  // Whether this terminal currently holds a live WebGL context (vs the DOM
  // renderer). Reflects the WebGL manager's pool, which changes asynchronously
  // via the rAF attach/release drains.
  isWebGLActive(id: string): boolean {
    return this.webGLManager.isActive(id);
  }

  destroy(id: string): void {
    this.userInputEpochs.delete(id);
    // Cancel an in-flight creation for this id: if the panel is torn down while
    // getOrCreate is still awaiting setupTerminalAddons, the instance isn't in
    // `instances` yet (so the guard below would no-op), but the pending build
    // would otherwise resume and publish a stale instance/onData listener for a
    // dead id. createManagedTerminal consumes this flag after its await and
    // aborts. Marked regardless of the `instances` presence check below.
    if (this.creating.has(id)) {
      this.cancelledCreations.add(id);
    }

    // Before the `!managed` bail: an id whose creation was cancelled above still
    // has consumers holding work against it, and they need releasing too.
    for (const cb of [...this.instanceDestroyedSubscribers]) {
      try {
        cb(id);
      } catch (error) {
        logError("Instance-destroyed listener error", error);
      }
    }

    const managed = this.instances.get(id);
    if (!managed) return;

    this.settleWaiters.rejectAll(id);
    hideTerminalLinkTooltip(managed.terminal);

    // The attach banner describes an xterm instance that is about to stop
    // existing (#11776). Its Retry would target a terminal this service no
    // longer has, so drop the signal with the thing it described.
    this.attachRecovery.clearAttachError(id, managed);

    this.cancelAttachReveal(managed);
    this.agentStateController.destroy(id);
    this.restoreController.destroy(id);
    this.historyRelease.cancel(managed);
    this.historyBackfill.cancel(managed);
    this.settleCachedHistoryScreen(managed);
    this.burstController.destroy(id);
    this.writeController.forget(id);
    this.recoveryNotices.cancel(id);

    managed.scrollbackRestoreState = "none";

    this.instances.delete(id);
    if (managed.isVisible) noteVisiblePanesChanged();
    if (this.watchHolds.delete(id)) {
      this.watchEchoSeq.delete(id);
      this.watchUnseeded.delete(id);
      this.resizeController.releaseGeometry(id);
    }
    this.scheduleWhySlowReport();
    // Keep the batch aggregate honest when a terminal is torn down mid-restore
    // (e.g. the user closes a pane while it is still pending/in-progress).
    this.notifyScrollbackRestoreListeners();

    for (const unsub of managed.listeners) {
      try {
        unsub();
      } catch (error) {
        logWarn("Error unsubscribing listener", { error });
      }
    }
    managed.listeners.length = 0;

    this.resizeController.clearResizeJob(managed);
    this.resizeController.clearResizeLock(id);
    this.resizeController.clearSettledTimer(id);
    this.workerIngestController.destroy(id);
    // Renderer-side destroy without a prior kill (project close, LRU
    // eviction of an exited terminal) must still drain the port-ack FIFO
    // before the held queue is wiped (#9910). kill/gracefulKill/trash clear
    // the FIFO themselves, so this is a no-op on those paths.
    terminalClient.discardPortAcks(id);
    this.dataBuffer.resetForTerminal(id);
    this.unseenTracker.destroy(id);

    if (managed.tierChangeTimer !== undefined) {
      clearTimeout(managed.tierChangeTimer);
      managed.tierChangeTimer = undefined;
    }
    managed.resizeSuppressionToken = undefined;
    if (managed.webGLRestoreTimer !== undefined) {
      clearTimeout(managed.webGLRestoreTimer);
      managed.webGLRestoreTimer = undefined;
    }
    if (managed.webGLHideTimer !== undefined) {
      clearTimeout(managed.webGLHideTimer);
      managed.webGLHideTimer = undefined;
    }

    managed.lastActivityMarker?.dispose();
    managed.postCompleteMarker?.dispose();
    managed.postCompleteMarker = undefined;
    managed.postCompleteHook = undefined;
    managed.exitSubscribers.clear();
    managed.agentStateSubscribers.clear();
    managed.altBufferListeners.clear();
    managed.paddingPaintListeners?.clear();

    managed.parserHandler?.dispose();

    try {
      managed.fileLinksDisposable?.dispose();
    } catch (error) {
      logWarn("Error disposing file links", { error });
    }
    try {
      managed.imageLinksDisposable?.dispose();
    } catch (error) {
      logWarn("Error disposing image links", { error });
    }
    try {
      managed.commandLinksDisposable?.dispose();
    } catch (error) {
      logWarn("Error disposing command links", { error });
    }
    try {
      managed.pluginLinksDisposable?.dispose();
    } catch (error) {
      logWarn("Error disposing plugin links", { error });
    }
    try {
      managed.webLinksAddon?.dispose();
    } catch (error) {
      logWarn("Error disposing web links addon", { error });
    }
    try {
      managed.imageAddon?.dispose();
    } catch (error) {
      logWarn("Error disposing image addon", { error });
    }

    this.webGLManager.onTerminalDestroyed(id);
    managed.terminal.dispose();

    // The host may have been parked in the shared offscreen container by
    // detach()/detachForProjectSwitch() (raw child, not a registered slot) —
    // detach it regardless of the dispose path above (#9909).
    if (managed.hostElement.parentElement) {
      managed.hostElement.parentElement.removeChild(managed.hostElement);
    }

    this.offscreenManager.removeOffscreenSlot(id);
    this.suppressedExitUntil.delete(id);
    this.hiddenSkipRepaints.delete(id);
    this.projectSwitchRedrawQueue.delete(id);
    this.cwdProviders.delete(id);
    this.cachedSelections.delete(id);
    this.rendererPolicy.clearTierState(id);
  }

  dispose(): void {
    this.projectSwitchRedrawEpoch++;
    for (const timer of this.projectSwitchTimers) clearTimeout(timer);
    this.projectSwitchTimers.clear();
    this.projectSwitchRedrawQueue.clear();
    this.offViewLifecycle();
    this.offViewObservability();
    if (this.hiddenSkipRetryTimer !== null) {
      clearTimeout(this.hiddenSkipRetryTimer);
      this.hiddenSkipRetryTimer = null;
    }
    this.offBufferSampleRequest?.();
    this.offBufferSampleRequest = null;
    TerminalInstanceService.liveServices.delete(this);
    this.clearSuppressedWebGLReleaseTimer();
    this.stopPolling();
    this.unsubTierChanged?.();
    this.unsubTierChanged = null;
    this.unsubReset?.();
    this.unsubReset = null;
    this.unsubResizeResult?.();
    this.unsubResizeResult = null;
    this.unsubExit?.();
    this.unsubExit = null;
    this.unsubDriveLease?.();
    this.unsubDriveLease = null;
    this.unsubCanopySizeHolds?.();
    this.unsubCanopySizeHolds = null;
    this.workerIngestController.dispose();
    this.resizePassScheduler.dispose();
    this.reflowController.dispose();
    this.reconciliationWatchdog.dispose();
    this.writeController.dispose();
    this.instances.forEach((_, id) => this.destroy(id));
    this.offVisiblePanes?.();
    this.offVisiblePanes = null;
    this.offscreenManager.dispose();
    this.webGLManager.dispose();
    this.rendererPolicy.dispose();
    this.agentStateController.dispose();
    this.restoreController.dispose();
  }

  async restoreFetchedState(
    id: string,
    serializedState: string | null,
    captureGeometry?: TerminalGeometry
  ): Promise<boolean> {
    return this.restoreController.restoreFetchedState(id, serializedState, captureGeometry);
  }

  async fetchAndRestore(id: string, options?: FetchAndRestoreOptions): Promise<boolean> {
    return this.restoreController.fetchAndRestore(id, options);
  }

  restoreFromSerialized(
    id: string,
    serializedState: string,
    captureGeometry?: TerminalGeometry
  ): boolean {
    return this.restoreController.restoreFromSerialized(id, serializedState, captureGeometry);
  }

  restoreFromSerializedIncremental(
    id: string,
    serializedState: string,
    captureGeometry?: TerminalGeometry
  ): Promise<boolean> {
    return this.restoreController.restoreFromSerializedIncremental(
      id,
      serializedState,
      captureGeometry
    );
  }

  setInputLocked(id: string, locked: boolean): void {
    const managed = this.instances.get(id);
    if (!managed) return;

    managed.inputLockedByUser = locked;
    this.applyInputLock(managed);
  }

  // Every input route checks `isInputLocked`, so a lock holds typing through
  // it, never through xterm's stdin gate: that gate also swallows the replies
  // a program's queries need, and while a view parses the terminal the host
  // leaves those replies to it (#18185).
  private applyInputLock(managed: ManagedTerminal): void {
    managed.isInputLocked = managed.inputLockedByUser === true || managed.historyRefilling === true;
  }

  /**
   * Keep this terminal's history resident while the returned release is held
   * — for readers of lines a long-hidden release would drop (#14220).
   */
  pinHistory(id: string): () => void {
    const managed = this.instances.get(id);
    if (!managed) return () => {};
    managed.historyPins = (managed.historyPins ?? 0) + 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      managed.historyPins = Math.max(0, (managed.historyPins ?? 0) - 1);
    };
  }
}

// The renderer-facing surface of the terminal paint plane: the public members
// of TerminalInstanceService. PaintFabricCompositor implements this exact type,
// so parity between the bare single-surface service and the fabric seam is
// compile-enforced — a new public method here is a type error until the
// compositor declares how it routes (per-terminal, group, fan-out, or sum).
export type TerminalPaintPlane = {
  [K in keyof TerminalInstanceService]: TerminalInstanceService[K];
};

// Construction-site seam for the paint fabric
// (docs/architecture/terminal-paint-fabric.md). Flag off: the bare service,
// unchanged. Flag on: the compositor fronting the primary surface plus any
// configured in-process aux surfaces — behaviorally identical at
// surface-count 1, and the rollback path for every later phase.
//
// Nothing is built at module eval: the accessor's load() calls this once, when
// the view's first terminal needs it (#14267), so an empty view never pays for
// the service.
export function createTerminalPaintPlane(): TerminalPaintPlane {
  const plane = buildTerminalPaintPlane();
  attachE2ETerminalBridges(plane);
  return plane;
}

function buildTerminalPaintPlane(): TerminalPaintPlane {
  const primary = new TerminalInstanceService();
  if (!isPaintFabricEnabled()) return primary;
  const surfaces: PaintSurface[] = [{ id: PRIMARY_SURFACE_ID, plane: primary }];
  const surfaceCount = getPaintFabricSurfaceCount();
  for (let index = 1; index < surfaceCount; index += 1) {
    const aux = new TerminalInstanceService();
    // In-process aux surfaces share the window's renderer thread, glyph atlas,
    // and 16-WebGL-context budget with the primary — they exercise the
    // multi-surface routing semantics, they do not add capacity. Forcing them
    // to the DOM renderer keeps K in-process surfaces from packing the shared
    // context budget K times over; the aggregate governor (webglBudget.ts)
    // takes this job over once surfaces live in sibling WebContentsViews.
    aux.setGPUHardwareAvailable(false);
    surfaces.push({ id: paintFabricAuxSurfaceId(index), plane: aux });
  }
  return new PaintFabricCompositor({
    surfaces,
    choosePlacement: surfaces.length > 1 ? createRoundRobinPlacement() : undefined,
  });
}

// Expose terminal introspection/control bridges for E2E tests (the WebGL
// renderer has no DOM text, so specs read the buffer through these). Gated on
// the preload-injected __DAINTREE_E2E_MODE__ flag (set only under
// DAINTREE_E2E_MODE=1 on non-packaged builds), so none of these globals attach
// in production sessions. They attach with the service, on the view's first
// terminal; every bridge takes a panel id, so a spec already has a terminal.
function attachE2ETerminalBridges(terminalInstanceService: TerminalPaintPlane): void {
  if (typeof window === "undefined" || window.__DAINTREE_E2E_MODE__ !== true) return;
  (window as unknown as Record<string, unknown>).__daintreeReadTerminalBuffer = (
    panelId: string
  ): string => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return "";
    const buf = managed.terminal.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join("\n");
  };

  (window as unknown as Record<string, unknown>).__daintreeSelectTerminalAll = (
    panelId: string
  ): boolean => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return false;
    managed.terminal.selectAll();
    return true;
  };

  // What xterm believes is selected right now. The theme tour's selection scene
  // needs a postcondition: a completed mouse drag proves the mouse moved, not
  // that a selection exists, and under the WebGL renderer the fill is painted
  // into the canvas so there is no DOM node to look for. Attached via
  // Object.assign (not a window cast) so it doesn't add to the
  // no-unsafe-type-assertion lint ratchet.
  Object.assign(window, {
    __daintreeGetTerminalSelection: (panelId: string): string =>
      terminalInstanceService.getInstanceForE2E(panelId)?.terminal.getSelection() ?? "",
  });

  // The last `count` lines only — cheap enough to poll every frame on a pane
  // with a deep scrollback, where reading the whole buffer would be the cost.
  Object.assign(window, {
    __daintreeReadTerminalTail: (panelId: string, count: number): string => {
      const managed = terminalInstanceService.getInstanceForE2E(panelId);
      if (!managed) return "";
      const buf = managed.terminal.buffer.active;
      const lines: string[] = [];
      for (let i = Math.max(0, buf.length - count); i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join("\n");
    },
  });

  (window as unknown as Record<string, unknown>).__daintreeGetTerminalBufferLength = (
    panelId: string
  ): number => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return 0;
    return managed.terminal.buffer.active.length;
  };

  (window as unknown as Record<string, unknown>).__daintreeGetTerminalDimensions = (
    panelId: string
  ): { cols: number; rows: number } | null => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return null;
    return { cols: managed.terminal.cols, rows: managed.terminal.rows };
  };

  // Container CAPACITY (what the fit addon would size the grid to right now)
  // alongside the grid the terminal is ACTUALLY rendering at. The E2E
  // project-switch garble guard compares the two: after a switch-back the grid
  // must match the container, else the buffer is wrapping at the wrong column.
  // Also the grid last sent to the PTY and the one it last reported holding,
  // the capacity counted in the attached renderer's cells, and each renderer's
  // cell width, for the renderer-swap spec.
  (window as unknown as Record<string, unknown>).__daintreeProposeTerminalDimensions = (
    panelId: string
  ): {
    cols: number;
    rows: number;
    proposedCols: number;
    proposedRows: number;
    ptyCols: number | null;
    ptyRows: number | null;
    ptyAppliedCols: number | null;
    ptyAppliedRows: number | null;
    liveProposedCols: number | null;
    domCellWidth: number | null;
    webglCellWidth: number | null;
  } | null => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return null;
    const proposal = proposeGridDimensions(managed);
    const cellWidth = (webgl: boolean) =>
      getGridCellDimensions({ terminal: managed.terminal, rendersWithWebGLWhenShown: () => webgl })
        ?.width ?? null;
    return {
      cols: managed.terminal.cols,
      rows: managed.terminal.rows,
      proposedCols: proposal?.cols ?? -1,
      proposedRows: proposal?.rows ?? -1,
      ptyCols: managed.ptyCols ?? null,
      ptyRows: managed.ptyRows ?? null,
      ptyAppliedCols: managed.lastPtyResizeResult?.appliedCols ?? null,
      ptyAppliedRows: managed.lastPtyResizeResult?.appliedRows ?? null,
      liveProposedCols: managed.fitAddon?.proposeDimensions()?.cols ?? null,
      domCellWidth: cellWidth(false),
      webglCellWidth: cellWidth(true),
    };
  };

  type TerminalScrollSnapshotForE2E = {
    viewportY: number;
    baseY: number;
    isUserScrolledBack: boolean;
    cols: number;
    rows: number;
    // Where the viewport ACTUALLY sits, versus the furthest it can go. The
    // logical fields above cannot see #11709 at all: a rows-only resize leaves
    // them reporting "at bottom" while the scrollable element is still parked
    // rows higher, and it is that stale offset which later drags the buffer
    // back into scrollback. xterm's scrollable element is not a natively
    // scrolling node, so its own state is the only reading that means anything.
    scrollTop: number | null;
    maxScrollTop: number | null;
    // Text on the viewport's top row — lets a spec assert the reader is on the
    // same CONTENT after an ESC[3J redraw re-indexed every line (#12398).
    topLineText: string;
  };

  type XtermScrollableForE2E = {
    _viewport?: {
      _scrollableElement?: {
        getScrollPosition?: () => { scrollTop?: number };
        getScrollDimensions?: () => { height?: number; scrollHeight?: number };
      };
    };
  };

  const readTerminalScrollSnapshotForE2E = (
    panelId: string
  ): TerminalScrollSnapshotForE2E | null => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return null;
    const buffer = managed.terminal.buffer.active;
    const finite = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;

    let scrollTop: number | null = null;
    let maxScrollTop: number | null = null;
    try {
      const scrollable = (
        managed.terminal as typeof managed.terminal & { _core?: XtermScrollableForE2E }
      )._core?._viewport?._scrollableElement;
      scrollTop = finite(scrollable?.getScrollPosition?.().scrollTop);
      const dimensions = scrollable?.getScrollDimensions?.();
      const height = finite(dimensions?.height);
      const scrollHeight = finite(dimensions?.scrollHeight);
      maxScrollTop =
        height !== null && scrollHeight !== null ? Math.max(0, scrollHeight - height) : null;
    } catch {
      // Private shape absent — the assertions that need it will see null.
    }

    return {
      viewportY: buffer.viewportY,
      baseY: buffer.baseY,
      isUserScrolledBack: managed.isUserScrolledBack,
      cols: managed.terminal.cols,
      rows: managed.terminal.rows,
      scrollTop,
      maxScrollTop,
      topLineText: buffer.getLine(buffer.viewportY)?.translateToString(true) ?? "",
    };
  };

  Object.assign(window, {
    __daintreeGetTerminalScrollState: (panelId: string): TerminalScrollSnapshotForE2E | null =>
      readTerminalScrollSnapshotForE2E(panelId),
    __daintreeScrollTerminalLines: (
      panelId: string,
      lines: number
    ): TerminalScrollSnapshotForE2E | null => {
      const managed = terminalInstanceService.getInstanceForE2E(panelId);
      if (!managed || !Number.isFinite(lines)) return null;
      managed.terminal.scrollLines(Math.trunc(lines));
      return readTerminalScrollSnapshotForE2E(panelId);
    },
  });

  // Test-only: drive the frontend tier directly so E2E specs can reproduce
  // the BACKGROUND→active transition without depending on full panel-location
  // moves. Accepts the canonical tier names ("FOCUSED", "BURST", "VISIBLE",
  // "AMBIENT", "BACKGROUND").
  (window as unknown as Record<string, unknown>).__daintreeApplyTerminalTier = (
    panelId: string,
    tierName: string
  ): boolean => {
    const tier = (TerminalRefreshTier as unknown as Record<string, TerminalRefreshTier>)[tierName];
    if (typeof tier !== "number") return false;
    if (!terminalInstanceService.getInstanceForE2E(panelId)) return false;
    terminalInstanceService.applyRendererPolicy(panelId, tier);
    return true;
  };

  // Test-only: invoke TerminalResizeController.resize() directly so E2E specs
  // can simulate a ResizeObserver firing on a backgrounded terminal without
  // having to actually mutate window or container geometry (which would also
  // disturb every other panel).
  (window as unknown as Record<string, unknown>).__daintreeSimulateTerminalResize = (
    panelId: string,
    width: number,
    height: number
  ): { cols: number; rows: number } | null => {
    if (!terminalInstanceService.getInstanceForE2E(panelId)) return null;
    return terminalInstanceService.resize(panelId, width, height);
  };

  (window as unknown as Record<string, unknown>).__daintreeTriggerTerminalLink = (
    panelId: string,
    url: string
  ): string => {
    const managed = terminalInstanceService.getInstanceForE2E(panelId);
    if (!managed) return "missing-panel";
    const mac = isMac();
    const syntheticEvent = new MouseEvent("click", {
      metaKey: mac,
      ctrlKey: !mac,
    });
    terminalInstanceService.triggerTerminalLinkForE2E(panelId, url, syntheticEvent);
    return "ok";
  };

  // Test-only: hand the live xterm Terminal instance to the interactivity perf
  // probe (e2e/perf/interactivity-perf.spec.ts) so it can hook
  // onData/onWriteParsed/onRender and read the buffer without a bridge per
  // event. Same-realm only — the instance never crosses a serialization
  // boundary. Object.assign keeps it off the type-assertion lint ratchet.
  Object.assign(window, {
    __daintreeGetTerminalForE2E: (panelId: string): Terminal | null =>
      terminalInstanceService.getInstanceForE2E(panelId)?.terminal ?? null,
  });

  // Test-only, for the reveal-correctness oracle (e2e/helpers/revealOracle.ts).
  // The oracle is an xterm built the way createManagedTerminal builds this
  // pane's (same package, options, reflow patch and eager addons, so the same
  // Unicode widths) but never opened: the spec feeds it every byte the pane
  // should have parsed and compares the two cell for cell. The repaint state
  // tells the spec when a reveal's hidden-view-skip repaint has run, so it
  // compares once, after it, rather than polling until the two happen to match.
  Object.assign(window, {
    __daintreeCreateOracleTerminalForE2E: async (panelId: string): Promise<Terminal | null> => {
      const managed = terminalInstanceService.getInstanceForE2E(panelId);
      if (!managed) return null;
      const { Terminal: XtermTerminal } = await loadXtermCore();
      const oracle = new XtermTerminal(
        Object.fromEntries(Object.entries(managed.terminal.options))
      );
      try {
        applyXtermReflowFastpath(oracle);
        await setupTerminalAddons(oracle);
      } catch (error) {
        oracle.dispose();
        throw error;
      }
      return oracle;
    },
    __daintreeGetTerminalRepaintStateForE2E: (
      panelId: string
    ): { pending: boolean; running: boolean; restoreInProgress: boolean } | null => {
      const managed = terminalInstanceService.getInstanceForE2E(panelId);
      if (!managed) return null;
      return {
        ...terminalInstanceService.getHiddenRepaintStateForE2E(panelId),
        restoreInProgress: managed.isSerializedRestoreInProgress,
      };
    },
  });

  // Test-only WebGL leak-regression bridges (#9540). Attached via Object.assign
  // (not a window cast) so they don't add to the no-unsafe-type-assertion lint
  // ratchet. All are harmless in production and reach private state only for the
  // nightly memory-leak suite.
  Object.assign(window, {
    // Introspect WebGL pool state so the regression can assert the "wants" set
    // and active context return to baseline after a terminal close.
    __daintreeGetTerminalWebGLState: (
      panelId: string
    ): { wantsSize: number; active: boolean; mode: string } | null =>
      terminalInstanceService.getWebGLStateForE2E(panelId),
    // Promote a plain terminal to an agent terminal on a WebGL-eligible
    // (FOCUSED) tier so the WebGL addon actually attaches. Mirrors the
    // production parser-detected promotion path without a real agent process.
    __daintreePromoteTerminalToAgentForE2E: (panelId: string, agentId: string): boolean => {
      if (!terminalInstanceService.getInstanceForE2E(panelId)) return false;
      terminalInstanceService.applyRendererPolicy(panelId, TerminalRefreshTier.FOCUSED);
      terminalInstanceService.applyAgentPromotion(panelId, agentId);
      return terminalInstanceService.getWebGLStateForE2E(panelId).active;
    },
  });
}
