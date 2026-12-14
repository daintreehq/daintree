import type { Terminal } from "@xterm/xterm";
import { TerminalRefreshTier } from "@/types";
import { isSidebarMeasurementLocked } from "@/lib/layoutTransitionLock";
import { isProjectViewCached, subscribeProjectViewLifecycle } from "@/lib/viewCacheState";
import { logDebug, logWarn } from "@/utils/logger";
import { isUsableTerminalGeometry, normalizeTerminalGridDimension } from "@shared/types/terminal";
import { altFrameInFlight, mainGridChangeDeferred } from "./TerminalResizeController";
import {
  getGridCellDimensions,
  getLiveCellDimensions,
  proposeGridDimensions,
} from "./terminalGridMetrics";
import {
  MAX_RENDERER_UNPAUSE_ATTEMPTS,
  attemptRendererUnpause,
  readXtermRenderPaused,
  resetRendererUnpauseBreaker,
} from "./TerminalReflowController";
import type { ManagedTerminal } from "./types";

// Sweep cadence. Matches the TerminalReflowController heartbeat — slow enough
// that batched getBoundingClientRect reads are free, fast enough that a frozen
// visible terminal recovers within one "is it stuck?" human reaction window.
export const WATCHDOG_INTERVAL_MS = 3000;

// Per-terminal cooldown after any repair. Two full ticks: if a repair didn't
// take, the next attempt happens on the third tick rather than every tick, so
// a persistently-diverging layer surfaces as periodic log entries instead of
// a repair loop fighting whatever keeps breaking it.
export const WATCHDOG_REPAIR_COOLDOWN_MS = 6000;

// Heavy repairs (anything that can trigger wake/restore IPC or a WebGL
// context attach) allowed per tick. Light repairs (flush, reflow) are uncapped.
export const WATCHDOG_MAX_HEAVY_REPAIRS_PER_TICK = 2;

// Consecutive geometry-convergence repairs allowed for one terminal before the
// circuit breaker trips (#10909). The cooldown spaces repairs ~2 ticks apart but
// never caps them, so a pane whose proposeDimensions() never converges (a stable
// off-by-one, e.g. a scrollbar-gutter width step it can't reach) would re-wrap its
// full scrollback — renderer xterm plus the pty-host headless copy — every
// cooldown window indefinitely. After this many issued repairs still fail to
// converge, stop repairing and log once, matching TerminalWebGLManager's
// LOSS_THRESHOLD one-way-trip pattern. Reset on genuine convergence or re-attach.
export const WATCHDOG_MAX_GEOMETRY_REPAIR_ATTEMPTS = 3;

/**
 * Repairs of one PTY/xterm split before the watchdog stops trying it. A split
 * that survives this many accepted repairs is owned by something the repair
 * can't move; trying every cooldown would starve the repairs below it.
 */
export const GRID_SPLIT_REPAIR_ATTEMPTS = 3;

/** Narrow structural type for the private xterm.js render-pause flag. */
interface XtermCoreRenderPause {
  _renderService?: { _isPaused?: boolean };
}

/**
 * Whether xterm's core RenderService is currently paused. xterm 6 has no
 * public API for this — the IntersectionObserver-driven `_isPaused` flag is
 * the same `_core` escape hatch `getXtermCellDimensions` uses. If the private
 * field disappears in a future xterm, this returns false and the watchdog
 * simply skips the render-pause check (the other layers still reconcile).
 */
export function isXtermRenderPaused(terminal: Terminal): boolean {
  try {
    return (
      (terminal as Terminal & { _core?: XtermCoreRenderPause })._core?._renderService?._isPaused ===
      true
    );
  } catch {
    return false;
  }
}

export interface ReconciliationWatchdogDeps {
  getInstances: () => Iterable<[string, ManagedTerminal]>;
  /** Repair: store/service visibility diverged — force-set isVisible true. */
  setVisible: (id: string) => void;
  /** Repair: computed/applied tier stuck at BACKGROUND for an on-screen terminal. */
  applyRendererPolicy: (id: string, tier: TerminalRefreshTier) => void;
  /** Repair: backend tier diverged to "background" while the applied tier is active. */
  reassertActiveBackendTier: (id: string) => void;
  getBackendTier: (id: string) => "active" | "background" | undefined;
  /** Bytes stranded in the ingest queue with no in-flight drain to rescue them. */
  getStalledBytes: (id: string) => number;
  /** Total held ingest bytes — diagnostic snapshot only. */
  getQueuedBytes: (id: string) => number;
  resumeFlush: (id: string) => void;
  hasInFlightWake: (id: string) => boolean;
  /** Wake requested but not started yet (retry-scheduled or rate-limit coalesced). */
  hasPendingWake: (id: string) => boolean;
  /** Layout or queued resize work owns this terminal's grid until the final resize lands. */
  isResizeTransitioning: (id: string) => boolean;
  isWebGLActive: (id: string) => boolean;
  shouldHaveWebGL: (managed: ManagedTerminal) => boolean;
  ensureWebGL: (id: string, managed: ManagedTerminal) => void;
  /**
   * Repair (#10632): alt-buffer-safe atomic reveal reconcile — a FRESH fit
   * (xterm + PTY resized together) plus a local WebGL-atlas repair, with NO
   * mid-block reflow. Returns false on an unmeasurable / occluded box so the
   * obligation is kept and retried on a later tick (present-ordering: never
   * repaint into a surface that isn't foreground-presenting).
   */
  reconcileRevealGeometry: (id: string) => boolean;
  /**
   * Repair: the PTY holds a grid xterm doesn't. Move whichever half is off to
   * this grid. False when the controller refused it (lock, restore, grid).
   */
  repairGridSplit?: (id: string, cols: number, rows: number) => boolean;
  isStoreBackgrounded: (id: string) => boolean;
  /** Store-side panel.isVisible === false — the one store state DOM geometry can prove wrong. */
  isStoreHidden: (id: string) => boolean;
  /** Repair: store visibility poisoned to false for a genuinely on-screen terminal. */
  repairStoreVisibility: (id: string) => void;
  /**
   * Repair (#12754): probe a never-fed pane for host output it missed. Returns
   * whether a probe (an IPC round trip) was started.
   */
  probeMissingOutput?: (id: string, managed: ManagedTerminal, now: number) => boolean;
}

/**
 * Last-resort reconciler for the "visible terminal stopped rendering" failure
 * mode (#9781). At least five independent suppression layers can each freeze
 * a visible terminal (pty-host producer gate, renderer ingest hold, store
 * visibility/tier misclassification, xterm render pause / WebGL loss,
 * hibernation), and visibility/tier state has many writers across three
 * processes. Every few seconds this takes fresh DOM geometry as ground truth
 * and verifies the full chain for each genuinely on-screen terminal,
 * repairing divergence narrowly and logging every mismatch so the remaining
 * root causes surface instead of being silently masked.
 *
 * It also owns the click-time diagnostic: a document-level capture-phase
 * pointerdown listener snapshots the same chain state for the clicked
 * terminal before any focus/wake recovery runs (capture on `document`
 * precedes React's root-container capture handlers and xterm's own
 * listeners), so a single click on a frozen terminal names the guilty layer.
 */
export class TerminalReconciliationWatchdog {
  private deps: ReconciliationWatchdogDeps;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
  private readonly offViewLifecycle: () => void;

  private readonly _onVisibilityChange = (): void => {
    // The moment the document becomes visible again is when stale state is
    // most likely (intervals are throttled while hidden) and the most
    // user-visible failure moment — sweep immediately instead of waiting out
    // the remainder of the interval.
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    this.tick();
  };

  private readonly _onPointerDownCapture = (event: PointerEvent): void => {
    try {
      const target = event.target;
      if (!(target instanceof Node)) return;
      for (const [id, managed] of this.deps.getInstances()) {
        if (!managed.hostElement.contains(target)) continue;
        this.logPointerDownSnapshot(id, managed);
        return;
      }
    } catch {
      // Diagnostic only — never interfere with the click.
    }
  };

  constructor(deps: ReconciliationWatchdogDeps) {
    this.deps = deps;

    this.startSweeping();

    // A cached view keeps reporting visibilityState "visible", so `tick`'s own
    // guard never fires there and every terminal's host still has real,
    // viewport-passing rect geometry — the sweep classifies panes in a hidden
    // project as on-screen and issues real repairs against them (#11212).
    // Stopping the interval removes both the idle wakeups and that whole class
    // of wasted work; `tick` is gated too, for the callers that aren't this
    // timer.
    this.offViewLifecycle = subscribeProjectViewLifecycle((phase) => {
      if (phase === "cached") {
        this.stopSweeping();
        return;
      }
      this.startSweeping();
      // Same reasoning as the visibilitychange sweep: reveal is the moment
      // stale state is most likely and most visible, so reconcile now rather
      // than waiting out the rest of the interval.
      if (phase === "revealed") this.tick();
    });

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this._onVisibilityChange);
      // Capture phase, registered on document: runs before React's
      // root-container capture handlers (which start focus/wake recovery via
      // setFocused) and before xterm's own element-level listeners, so the
      // snapshot reflects the pre-recovery state. Read-only — no
      // preventDefault/stopPropagation.
      document.addEventListener("pointerdown", this._onPointerDownCapture, { capture: true });
    }
  }

  /** Idempotent — a rearm while already sweeping keeps the existing timer. */
  private startSweeping(): void {
    if (this.intervalTimer !== undefined) return;
    // See TerminalReflowController.startHeartbeat: a controller constructed
    // during a cached window gets no "cached" phase, so the constructor's arm
    // has to check the seeded state itself.
    if (isProjectViewCached()) return;
    if (typeof setInterval !== "function") return;
    this.intervalTimer = setInterval(() => this.tick(), WATCHDOG_INTERVAL_MS);
  }

  private stopSweeping(): void {
    if (this.intervalTimer === undefined) return;
    clearInterval(this.intervalTimer);
    this.intervalTimer = undefined;
  }

  /**
   * One reconciliation sweep. Phase 1 batches all DOM geometry reads (rects
   * are pure reads; no repair writes layout until the read pass completes).
   * Phase 2 walks the on-screen set and repairs at most one divergence per
   * terminal — chain layers cascade (fixing visibility re-applies tier, wake,
   * flush, and reflow), so the narrowest single repair plus the next tick's
   * re-verification beats issuing several at once.
   */
  tick(): void {
    // Guarded in the body, not just by stopping the interval: this is reachable
    // from visibilitychange and the reveal sweep, and clearing an interval
    // can't retract a callback the event loop has already picked up.
    if (isProjectViewCached()) return;
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    // Mid-drag, mid-layout-animation, and pre-hydration (#10827) geometry is
    // not ground truth, and repairs during any of them would fight legitimate
    // transient suppression.
    if (document.documentElement.dataset.dragging === "true") return;
    if (isSidebarMeasurementLocked()) return;

    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const onScreen: Array<{ id: string; managed: ManagedTerminal }> = [];
    for (const [id, managed] of this.deps.getInstances()) {
      // Per-terminal legitimate-suppression gates: attach/detach transitions
      // and project-switch resize suppression all have their own
      // reconciliation paths that the watchdog must not race.
      if (managed.isAttaching || managed.isDetached || managed.isResizeSuppressed) continue;
      if (managed.isSerializedRestoreInProgress) continue;
      // Explicitly user-backgrounded terminals (dock close) live in an
      // offscreen container whose `content-visibility: hidden` host still has
      // viewport-passing rect geometry — DOM geometry lies there, and their
      // BACKGROUND tier is intentional policy, not divergence.
      if (this.deps.isStoreBackgrounded(id)) continue;
      const host = managed.hostElement;
      if (!host.isConnected) continue;
      const rect = host.getBoundingClientRect();
      const isOnScreen =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.top < viewportHeight &&
        rect.bottom > 0 &&
        rect.left < viewportWidth &&
        rect.right > 0;
      // Genuinely scrolled-out or zero-sized terminals are left alone.
      if (isOnScreen) onScreen.push({ id, managed });
    }

    let heavyBudget = WATCHDOG_MAX_HEAVY_REPAIRS_PER_TICK;
    const now = Date.now();
    for (const { id, managed } of onScreen) {
      const resizeTransitioning = this.deps.isResizeTransitioning(id);
      if (!resizeTransitioning) this.diagnoseGeometryDivergence(id, managed);
      // Before the cooldown gate on purpose: verifying a prior unpause repair is
      // a private-field read, and gating it behind the 6s cooldown would delay
      // re-arming the breaker past the sweep that can actually see the outcome.
      this.observeRendererUnpauseOutcome(id, managed, now);
      if (now - (managed.lastWatchdogRepairAt ?? 0) < WATCHDOG_REPAIR_COOLDOWN_MS) continue;
      heavyBudget -= this.reconcile(id, managed, now, heavyBudget, resizeTransitioning);
    }
  }

  /**
   * Whether `reconcileGeometryFresh` would refuse this alt-screen pane right
   * now: its grid has to move and its output is still reaching xterm. Issuing
   * a repair then spends the heavy budget and the cooldown on a guaranteed
   * refusal, and skips the cheaper layers below. With no proposal to compare,
   * the reconcile measures from cell metrics and may still refuse, so a pane
   * with output in flight defers then too.
   */
  private altGridChangeDeferred(id: string, managed: ManagedTerminal): boolean {
    if (!altFrameInFlight(managed, this.deps.getQueuedBytes(id))) return false;
    const proposal = proposeGridDimensions(managed);
    if (!proposal || proposal.cols <= 1 || proposal.rows <= 1) return true;
    return (
      normalizeTerminalGridDimension(proposal.cols) !== managed.terminal.cols ||
      normalizeTerminalGridDimension(proposal.rows) !== managed.terminal.rows
    );
  }

  /**
   * Diagnostic for the project-switch garble bug: an on-screen, settled
   * terminal whose xterm grid (`terminal.cols/rows`) disagrees with the
   * dimensions the container can actually hold (`fitAddon.proposeDimensions()`)
   * is rendering its buffer at the wrong width — the exact "garbled line flow"
   * users see after switching back to a project. The watchdog already gated out
   * drags, layout transitions, and resize-suppressed/attaching terminals, so a
   * divergence reaching here is real, not transient. This call only logs — the
   * actual repair is the geometry-convergence branch in {@link reconcile}
   * (#10632).
   *
   * Runs in production (#11641). The sweep is interval-driven, so both checks
   * report once per divergence EPISODE rather than once per tick: a signature
   * of the disagreeing geometries gates the warning, and only an observed
   * agreement clears it. A missing proposal or a thrown measurement proves
   * nothing about convergence and must leave the signature standing.
   */
  private diagnoseGeometryDivergence(id: string, managed: ManagedTerminal): void {
    this.diagnosePtyGeometryDivergence(id, managed);
    try {
      const proposal = proposeGridDimensions(managed);
      if (!proposal || proposal.cols <= 1 || proposal.rows <= 1) return;
      const { cols, rows } = managed.terminal;
      // Normalize before comparing: xterm is capped at the shared ceiling, so an
      // uncapped proposal past it would read as a permanent divergence.
      const proposedCols = normalizeTerminalGridDimension(proposal.cols);
      const proposedRows = normalizeTerminalGridDimension(proposal.rows);
      if (proposedCols === cols && proposedRows === rows) {
        managed.fitGeometryDivergenceSignature = undefined;
        return;
      }
      const signature = `${managed.attachGeneration}:${cols}x${rows}:${proposedCols}x${proposedRows}`;
      if (managed.fitGeometryDivergenceSignature === signature) return;
      managed.fitGeometryDivergenceSignature = signature;
      logWarn(
        "[TerminalReconciliationWatchdog] geometry divergence: xterm grid disagrees with container (garble risk)",
        {
          id,
          xtermCols: cols,
          xtermRows: rows,
          proposedCols,
          proposedRows,
          ...this.rendererSnapshot(id, managed),
        }
      );
    } catch {
      // Diagnostic only — never let a measurement throw break the sweep.
    }
  }

  /**
   * Which renderer the pane has and which one its grid is counted for, with
   * both cell widths: a divergence whose widths differ came from a renderer
   * swap, one whose widths agree from somewhere else.
   */
  private rendererSnapshot(id: string, managed: ManagedTerminal): Record<string, unknown> {
    try {
      return {
        webglActive: this.deps.isWebGLActive(id),
        gridForWebGL: managed.rendersWithWebGLWhenShown?.() ?? null,
        liveCellWidth: getLiveCellDimensions(managed.terminal)?.width ?? null,
        gridCellWidth: getGridCellDimensions(managed)?.width ?? null,
      };
    } catch {
      return {};
    }
  }

  /**
   * The grid a split closes on: the container's, counted in the cell of the
   * renderer the pane is shown with. When the container can't be measured to
   * a usable grid, the PTY's: the app is already writing for it.
   */
  private gridSplitTarget(
    managed: ManagedTerminal,
    split: { cols: number; rows: number }
  ): { cols: number; rows: number } {
    const proposal = proposeGridDimensions(managed);
    if (!proposal) return split;
    const target = {
      cols: normalizeTerminalGridDimension(proposal.cols),
      rows: normalizeTerminalGridDimension(proposal.rows),
    };
    return isUsableTerminalGeometry(target) ? target : split;
  }

  /**
   * The PTY's grid when it differs from xterm's and nothing newer is on its
   * way: the reply answers the last grid this renderer sent, and that grid is
   * the one the PTY reported holding. A reply an outstanding resize will
   * overtake, one from before an invalidation, or a PTY grid this renderer
   * never sent (another view owns it) is no split to repair.
   */
  private confirmedGridSplit(managed: ManagedTerminal): { cols: number; rows: number } | null {
    if (managed.ptyReplyCurrent !== true) return null;
    const result = managed.lastPtyResizeResult;
    if (!result || result.appliedCols === null || result.appliedRows === null) return null;
    if (
      result.appliedCols === managed.terminal.cols &&
      result.appliedRows === managed.terminal.rows
    ) {
      return null;
    }
    if (managed.ptyCols !== result.appliedCols || managed.ptyRows !== result.appliedRows) {
      return null;
    }
    return { cols: result.appliedCols, rows: result.appliedRows };
  }

  /**
   * Compare the geometry the PTY reported holding against xterm's live grid.
   * These are the two halves that must never move independently: the PTY wraps
   * the agent's output at its width while xterm parses it at its own, and once
   * they disagree, cursor-addressed output lands on the wrong rows with nothing
   * to recover it (#11447).
   *
   * Compares `managed.terminal.cols/rows` directly — never `latestCols/Rows`,
   * which name the target of a QUEUED resize, not the grid xterm holds.
   */
  private diagnosePtyGeometryDivergence(id: string, managed: ManagedTerminal): void {
    const result = managed.lastPtyResizeResult;
    if (!result || result.appliedCols === null || result.appliedRows === null) return;

    const { cols, rows } = managed.terminal;
    if (result.appliedCols === cols && result.appliedRows === rows) {
      managed.ptyGeometryDivergenceSignature = undefined;
      return;
    }

    const signature = `${result.launchGeneration ?? "none"}:${result.appliedCols}x${result.appliedRows}:${cols}x${rows}`;
    if (managed.ptyGeometryDivergenceSignature === signature) return;
    managed.ptyGeometryDivergenceSignature = signature;
    managed.ptyGeometryDivergenceCount = (managed.ptyGeometryDivergenceCount ?? 0) + 1;

    logWarn(
      "[TerminalReconciliationWatchdog] geometry divergence: PTY grid disagrees with xterm (output wraps at the wrong width)",
      {
        id,
        launchGeneration: result.launchGeneration,
        outcome: result.outcome,
        requestedCols: result.requestedCols,
        requestedRows: result.requestedRows,
        appliedCols: result.appliedCols,
        appliedRows: result.appliedRows,
        xtermCols: cols,
        xtermRows: rows,
        divergenceCount: managed.ptyGeometryDivergenceCount,
        lastSentCols: managed.ptyCols ?? null,
        lastSentRows: managed.ptyRows ?? null,
        ...this.rendererSnapshot(id, managed),
        ...(result.error ? { error: result.error } : {}),
      }
    );
  }

  /**
   * Verify the rendering chain for one on-screen terminal and repair the
   * first divergence found, ordered by causal depth: service visibility →
   * computed/applied tier → backend tier → stranded ingest bytes → xterm
   * render pause → WebGL context. Returns the heavy-repair budget consumed
   * (0 or 1). A heavy repair skipped for budget is retried next tick — the
   * cooldown is only stamped when a repair is actually issued.
   */
  private reconcile(
    id: string,
    managed: ManagedTerminal,
    now: number,
    heavyBudget: number,
    resizeTransitioning: boolean
  ): number {
    if (!managed.isVisible) {
      if (heavyBudget <= 0) return 0;
      managed.lastWatchdogRepairAt = now;
      logWarn(
        "[TerminalReconciliationWatchdog] on-screen terminal has isVisible=false — repairing",
        { id, appliedTier: managed.lastAppliedTier }
      );
      this.deps.setVisible(id);
      return 1;
    }

    const computedTier = managed.getRefreshTier?.();
    const appliedTier = managed.lastAppliedTier;
    if (
      computedTier === TerminalRefreshTier.BACKGROUND ||
      appliedTier === TerminalRefreshTier.BACKGROUND
    ) {
      const storeHidden = this.deps.isStoreHidden(id);
      // A BACKGROUND computed tier with store visibility intact is store
      // policy (completed/exited agent, exited process, PTY-less panel) —
      // hibernation eligibility, not divergence. Repairing it would fight
      // the policy on every tick, forever (#10416). Applies regardless of
      // appliedTier: when both tiers sit at BACKGROUND the applied state
      // already matches policy, and an applied-only BACKGROUND divergence
      // (computed tier active) skips this guard and repairs below.
      if (computedTier === TerminalRefreshTier.BACKGROUND && !storeHidden) return 0;
      if (heavyBudget <= 0) return 0;
      managed.lastWatchdogRepairAt = now;
      // DOM geometry and service state prove the terminal on-screen, so a
      // store-side isVisible=false is a stale write (e.g. an unguarded
      // cleanup racing a warm-swap reattach) — repair it at the source so
      // the computed tier re-derives and reconciliation converges instead
      // of re-detecting the same divergence every tick (#10416).
      if (storeHidden) this.deps.repairStoreVisibility(id);
      const refreshedTier = storeHidden ? managed.getRefreshTier?.() : computedTier;
      const repairTier =
        refreshedTier !== undefined && refreshedTier !== TerminalRefreshTier.BACKGROUND
          ? refreshedTier
          : TerminalRefreshTier.VISIBLE;
      logWarn(
        "[TerminalReconciliationWatchdog] on-screen terminal at BACKGROUND tier — repairing",
        {
          id,
          computedTier,
          appliedTier,
          repairTier,
          storeHidden,
        }
      );
      this.deps.applyRendererPolicy(id, repairTier);
      return 1;
    }

    if (this.deps.getBackendTier(id) === "background") {
      if (heavyBudget <= 0) return 0;
      managed.lastWatchdogRepairAt = now;
      logWarn(
        "[TerminalReconciliationWatchdog] backend tier is background for active on-screen terminal — repairing",
        { id, appliedTier }
      );
      this.deps.reassertActiveBackendTier(id);
      return 1;
    }

    // Bytes stranded in the ingest queue with no drain in flight. The wake/resync
    // machinery is gone (terminals stay live in the background), so these guards
    // are always satisfied now — kept so the flush still defers if a future
    // buffer-resetting path ever re-arms one (#8371).
    const stalledBytes = this.deps.getStalledBytes(id);
    if (
      stalledBytes > 0 &&
      managed.needsWake !== true &&
      !this.deps.hasInFlightWake(id) &&
      !this.deps.hasPendingWake(id)
    ) {
      managed.lastWatchdogRepairAt = now;
      logWarn(
        "[TerminalReconciliationWatchdog] stalled ingest bytes for on-screen terminal — flushing",
        {
          id,
          stalledBytes,
        }
      );
      this.deps.resumeFlush(id);
      return 0;
    }

    // A DEC 2026 synchronized-output block is open: a repaint/reflow now would
    // interleave a paint with the buffered range, so DEFER every render-level
    // repair (reveal-pending, geometry, unpause) to a later tick once the block
    // closes (#10632). Structural repairs above already ran; the synchronized
    // window is short, so the next 3s tick converges.
    const inSynchronizedBlock = managed.terminal.modes?.synchronizedOutputMode === true;
    const element = managed.terminal.element;

    // A streaming main-buffer pane (recent, still-parsing or still-queued
    // writes, or an open DEC 2026 frame) will have any grid-changing reconcile
    // deferred by reconcileGeometryFresh's quiescence gate (#10863). Issuing a geometry repair anyway would stamp
    // the 6s repair cooldown and spend heavy budget on a guaranteed no-op, so
    // both geometry branches below skip the attempt and fall through to the
    // cheaper render-pause / WebGL layers, retrying once the stream pauses.
    // An alt-buffer pane is refused on a narrower condition — a grid change
    // while its output is still reaching xterm (#16359) — so it defers only on
    // that, and a repair that needs no resize (the reveal's paint half) still
    // runs while the app keeps writing.
    const streamingDeferred = managed.isAltBuffer
      ? this.altGridChangeDeferred(id, managed)
      : mainGridChangeDeferred(managed, this.deps.getQueuedBytes(id), now);

    // The PTY holds a grid xterm doesn't. Everything the app writes now is
    // laid out for the PTY's width and parsed at xterm's, so waiting for a quiet
    // stream, as the container branch below does, only adds damage: a busy
    // agent repaints faster than that window and the split outlives the switch.
    // It still waits for a moment with nothing left to parse and no frame open,
    // so no write is parsed half at one width and half at the other. Ahead of
    // the container branch and its breaker, which judge xterm against the
    // container and never look at the PTY. A split the controller keeps
    // refusing, or one still there after GRID_SPLIT_REPAIR_ATTEMPTS, is left to
    // the branches below.
    if (!resizeTransitioning && this.deps.repairGridSplit) {
      const split = this.confirmedGridSplit(managed);
      if (!split) {
        managed.gridSplitRepairSignature = undefined;
        managed.gridSplitRepairAttempts = undefined;
      } else if (!mainGridChangeDeferred(managed, this.deps.getQueuedBytes(id), now, false)) {
        const signature = `${split.cols}x${split.rows}:${managed.terminal.cols}x${managed.terminal.rows}`;
        if (managed.gridSplitRepairSignature !== signature) {
          managed.gridSplitRepairSignature = signature;
          managed.gridSplitRepairAttempts = 0;
        }
        if ((managed.gridSplitRepairAttempts ?? 0) < GRID_SPLIT_REPAIR_ATTEMPTS) {
          if (heavyBudget <= 0) return 0;
          const target = this.gridSplitTarget(managed, split);
          if (this.deps.repairGridSplit(id, target.cols, target.rows)) {
            managed.gridSplitRepairAttempts = (managed.gridSplitRepairAttempts ?? 0) + 1;
            managed.lastWatchdogRepairAt = now;
            logWarn(
              "[TerminalReconciliationWatchdog] PTY and xterm grids split — moving the half that's off to the container's grid",
              {
                id,
                ptyCols: split.cols,
                ptyRows: split.rows,
                xtermCols: managed.terminal.cols,
                xtermRows: managed.terminal.rows,
                targetCols: target.cols,
                targetRows: target.rows,
                attempt: managed.gridSplitRepairAttempts,
              }
            );
            return 1;
          }
        }
      }
    }

    // Reveal-pending guaranteed redraw (#10632). The project-switch suppression
    // window cleared while this host was still detached/occluded, so its one-shot
    // resetRenderer was deferred to the watchdog rather than spent on a zero-box
    // host (TerminalInstanceService.suppressResizesDuringProjectSwitch). DOM
    // geometry now proves the pane on-screen, so run the alt-buffer-safe atomic
    // repair — this is the closed-loop "is it correct now" recovery the open-loop
    // rAF/1s/3s/10s backstops never reliably delivered. The obligation is owned
    // by the attachGeneration it was armed under: a later re-attach that already
    // re-ran its own reveal supersedes it. Cleared ONLY on a successful reconcile
    // (false = unmeasurable/occluded box → keep the flag and retry next tick).
    // A streaming-deferred tick keeps the obligation armed WITHOUT issuing the
    // repair (no cooldown stamp, no heavy budget) and falls through to the
    // cheaper layers below.
    if (managed.revealPendingRepair && !inSynchronizedBlock && !resizeTransitioning) {
      if (
        managed.revealPendingGeneration !== undefined &&
        managed.revealPendingGeneration > managed.attachGeneration
      ) {
        // Generation ran backwards (only possible via a fresh instance reusing
        // the id) — the obligation can't belong to this incarnation; drop it.
        managed.revealPendingRepair = false;
        managed.revealPendingGeneration = undefined;
      } else if (!streamingDeferred) {
        if (heavyBudget <= 0) return 0;
        managed.lastWatchdogRepairAt = now;
        logWarn(
          "[TerminalReconciliationWatchdog] reveal-pending redraw for on-screen terminal — reconciling",
          {
            id,
            revealPendingGeneration: managed.revealPendingGeneration,
            attachGeneration: managed.attachGeneration,
          }
        );
        if (this.deps.reconcileRevealGeometry(id)) {
          // Full click-equivalent: now that geometry is re-fit AND we are not in
          // a synchronized block, also unpause so convergence completes in one
          // tick (resetRenderer reflows too). Safe here — the synchronized guard
          // above is the only mid-block hazard.
          this.unpauseIfNeeded(id, managed, element, now);
          managed.revealPendingRepair = false;
          managed.revealPendingGeneration = undefined;
        }
        return 1;
      }
    }

    // Geometry convergence (#10632). An on-screen terminal whose xterm grid
    // (`terminal.cols/rows`) disagrees with what the container can hold
    // (`fitAddon.proposeDimensions()`) is rendering its buffer at the wrong width
    // — the exact "garbled line flow" users see after a warm switch-back, and the
    // failure mode the watchdog previously only DIAGNOSED (DEV log). This is the
    // verifier half: the divergence IS the proof the pane converged wrong, and
    // the watchdog ticks until it matches. Bounded by the heavy-repair budget
    // (== REVEAL_CONCURRENCY) so a grid that all diverges at once never lands as
    // a single long task.
    //
    // Alt-screen panes included (#16359). `reconcileGeometryFresh` moves an alt
    // pane's xterm and PTY together, outside any synchronized block, so the
    // app's own SIGWINCH redraw repaints the frame at the new size — the repair
    // converges in one tick, and the breaker below stays a guard against a
    // genuine fight rather than a latch that structural no-ops always trip.
    if (!inSynchronizedBlock && !resizeTransitioning) {
      const proposal = proposeGridDimensions(managed);
      if (proposal && proposal.cols > 1 && proposal.rows > 1) {
        // Normalize before comparing, exactly as the diagnostic does. Both
        // resize primitives clamp to the shared ceiling, so an above-ceiling
        // proposal can never be reached: comparing it raw would read as a
        // permanent divergence, burn every breaker attempt on repairs that are
        // no-ops, and latch `geometryRepairGaveUp` for the pane's whole life.
        const proposedCols = normalizeTerminalGridDimension(proposal.cols);
        const proposedRows = normalizeTerminalGridDimension(proposal.rows);
        const diverged =
          proposedCols !== managed.terminal.cols || proposedRows !== managed.terminal.rows;
        if (!diverged) {
          // Converged: the grid now matches what the container can hold. Re-arm the
          // circuit breaker (#10909) so a pane that self-corrected — e.g. a resize
          // moved the container to a reachable width — isn't permanently barred from
          // future repairs. reconcileRevealGeometry's boolean is measurability, not
          // convergence, so this proposeDimensions comparison is the only real signal.
          if (managed.geometryRepairAttempts || managed.geometryRepairGaveUp) {
            managed.geometryRepairAttempts = 0;
            managed.geometryRepairGaveUp = false;
          }
        } else {
          // A fresh incarnation reusing this id must start with a clean counter —
          // the old instance's give-up state can't apply to new geometry (mirrors
          // the revealPendingGeneration guard above).
          if (managed.geometryRepairGeneration !== managed.attachGeneration) {
            managed.geometryRepairGeneration = managed.attachGeneration;
            managed.geometryRepairAttempts = 0;
            managed.geometryRepairGaveUp = false;
          }
          // Breaker tripped: stop re-wrapping this pane's scrollback. Fall through so
          // the cheaper render-pause / WebGL layers below still reconcile — the
          // breaker disables only the expensive geometry repair, not the whole chain.
          // A streaming-deferred tick is not a failed convergence — don't
          // issue the repair or burn a breaker attempt on it (see the
          // streamingDeferred declaration above); the render-pause / WebGL
          // layers below still run so a streaming pane with a paused renderer
          // gets its unpause.
          if (!managed.geometryRepairGaveUp && !streamingDeferred) {
            const attempts = managed.geometryRepairAttempts ?? 0;
            if (attempts >= WATCHDOG_MAX_GEOMETRY_REPAIR_ATTEMPTS) {
              managed.geometryRepairGaveUp = true;
              logWarn(
                "[TerminalReconciliationWatchdog] geometry never converged after repeated repairs — giving up (circuit breaker)",
                {
                  id,
                  attempts,
                  limit: WATCHDOG_MAX_GEOMETRY_REPAIR_ATTEMPTS,
                  xtermCols: managed.terminal.cols,
                  xtermRows: managed.terminal.rows,
                  proposedCols: proposal.cols,
                  proposedRows: proposal.rows,
                }
              );
            } else {
              // Count only issued repairs — a budget-deferred tick wasn't a failed
              // convergence, just an untried one, so the check gates before the bump.
              if (heavyBudget <= 0) return 0;
              managed.geometryRepairAttempts = attempts + 1;
              managed.lastWatchdogRepairAt = now;
              logWarn(
                "[TerminalReconciliationWatchdog] geometry divergence for on-screen terminal — reconciling",
                {
                  id,
                  attempt: managed.geometryRepairAttempts,
                  limit: WATCHDOG_MAX_GEOMETRY_REPAIR_ATTEMPTS,
                  xtermCols: managed.terminal.cols,
                  xtermRows: managed.terminal.rows,
                  proposedCols: proposal.cols,
                  proposedRows: proposal.rows,
                }
              );
              if (this.deps.reconcileRevealGeometry(id)) {
                this.unpauseIfNeeded(id, managed, element, now);
              }
              return 1;
            }
          }
        }
      }
    }

    // xterm render service paused on an on-screen terminal — clear the pause so
    // a renderer paused while the view was occluded resumes drawing. This covers
    // alt-buffer agent TUIs too (#10632): the old `!managed.isAltBuffer`
    // exclusion was over-broad — the real hazard is interleaving a paint into an
    // open DEC 2026 synchronized-output block, which `inSynchronizedBlock`
    // already guards. A paused renderer repaints from NOTHING until unpaused, so
    // excluding the very agent TUIs that break was the structural gap behind the
    // recurring switch-back garble.
    if (
      element &&
      element.isConnected &&
      !inSynchronizedBlock &&
      isXtermRenderPaused(managed.terminal)
    ) {
      // Falls through to the WebGL layer when the breaker has latched — the
      // breaker disables only this repair, not the rest of the chain.
      if (this.repairRenderPause(id, managed, now)) return 0;
    }

    if (this.deps.shouldHaveWebGL(managed) && !this.deps.isWebGLActive(id)) {
      if (heavyBudget <= 0) return 0;
      managed.lastWatchdogRepairAt = now;
      logWarn(
        "[TerminalReconciliationWatchdog] WebGL context missing for eligible on-screen terminal — reattaching",
        { id, appliedTier }
      );
      this.deps.ensureWebGL(id, managed);
      return 1;
    }

    // Last, because it is the only layer that can't be seen from renderer state
    // alone: a healthy-looking pane that has never received a byte while its
    // host did (#12754). Held while anything is still queued for it or a
    // hydration replay owns it — those are output on its way, not output lost.
    if (
      this.deps.probeMissingOutput &&
      managed.hasReceivedOutput !== true &&
      !managed.pendingWrites &&
      this.deps.getQueuedBytes(id) === 0 &&
      managed.scrollbackRestoreState !== "pending" &&
      managed.scrollbackRestoreState !== "in-progress"
    ) {
      if (heavyBudget <= 0) return 0;
      return this.deps.probeMissingOutput(id, managed, now) ? 1 : 0;
    }

    return 0;
  }

  /**
   * Unpause a still-paused renderer right after a successful reveal reconcile
   * (#10632). Only called from the reveal-pending / geometry branches, which
   * have already established we are NOT inside a DEC 2026 synchronized-output
   * block — so the repaint can't interleave with a buffered range. This is what
   * makes the watchdog's reveal recovery single-tick (geometry re-fit + unpause
   * together), matching a manual Redraw rather than dribbling the two halves
   * across separate cooldown windows.
   *
   * Shares the standalone branch's attempt counter (#11800). The geometry repair
   * that just ran IS a real, frame-persisted change that may eventually drive a
   * legitimate IO delivery — but waiting on one is exactly what left panes blank,
   * and an escalation outside the cap would just be a second unbounded loop.
   */
  private unpauseIfNeeded(
    id: string,
    managed: ManagedTerminal,
    element: HTMLElement | undefined,
    now: number
  ): void {
    if (!element || !element.isConnected) return;
    if (!isXtermRenderPaused(managed.terminal)) return;
    this.repairRenderPause(id, managed, now);
  }

  /**
   * Bounded renderer-unpause repair (#11800). Returns whether this branch handled
   * the tick; `false` means the breaker has latched and the caller should fall
   * through to the cheaper layers below.
   *
   * Stays a LIGHT repair (the caller returns 0). It marks rows dirty and
   * repaints, but triggers no wake/restore IPC, no WebGL context attach, no PTY
   * resize and no scrollback re-wrap — the things the heavy budget exists to
   * ration. Charging it heavy would cap recovery at two blank panes per tick and
   * spend budget the WebGL layer needs; the cooldown and the attempt cap bound
   * its cost on their own.
   */
  private repairRenderPause(id: string, managed: ManagedTerminal, now: number): boolean {
    // Accounting lives in attemptRendererUnpause because the reflow controller's
    // write/heartbeat/focus paths share this same cap — see its doc comment.
    const outcome = attemptRendererUnpause(managed);
    if (outcome === "capped") return false;
    if (outcome === "exhausted") {
      logWarn(
        "[TerminalReconciliationWatchdog] xterm renderer still paused after repeated unpause repairs — giving up (circuit breaker)",
        {
          id,
          limit: MAX_RENDERER_UNPAUSE_ATTEMPTS,
          isAltBuffer: managed.isAltBuffer === true,
        }
      );
      return false;
    }

    managed.lastWatchdogRepairAt = now;
    logWarn(
      "[TerminalReconciliationWatchdog] xterm render service paused for on-screen terminal — forcing unpause",
      {
        id,
        attempt: managed.rendererUnpauseAttempts,
        limit: MAX_RENDERER_UNPAUSE_ATTEMPTS,
        // The real outcome, not an assertion of success: `false` means the
        // private API drifted or the repaint threw.
        repairIssued: outcome === "issued",
        isAltBuffer: managed.isAltBuffer === true,
      }
    );
    return true;
  }

  /**
   * Closed-loop half of the renderer-unpause repair (#11800). Runs before the
   * repair cooldown so recovery is observed on the very next 3s sweep instead of
   * waiting out the 6s window.
   *
   * A same-tick re-read after the repair would only confirm our own write. A
   * later sweep is the first point at which Chromium has had frames to render
   * and xterm's observer a chance to re-pause, so it is the only honest signal
   * available — and it proves the pause is no longer set, NOT that pixels
   * appeared. The log says exactly that.
   *
   * Uses the THREE-state read deliberately. `isXtermRenderPaused` collapses API
   * drift to `false` — correct for deciding whether to repair (skip the check,
   * let the other layers reconcile) but catastrophic here: it would read a
   * missing private field as proof of recovery and wipe the accrued attempts,
   * turning the one signal that bounds the loop into a fail-open.
   */
  private observeRendererUnpauseOutcome(id: string, managed: ManagedTerminal, now: number): void {
    if (!managed.rendererUnpauseAttempts) return;
    if (managed.rendererUnpauseGeneration !== managed.attachGeneration) return;
    // The reflow controller registers its visibilitychange/reveal listeners
    // BEFORE this class does, so on those events its repair runs in the same
    // event turn, immediately ahead of this read. Requiring a full sweep to have
    // elapsed is what makes the observation about the renderer rather than about
    // a sibling's just-landed write.
    if (now - (managed.rendererUnpauseAttemptedAt ?? 0) < WATCHDOG_INTERVAL_MS) return;
    if (readXtermRenderPaused(managed.terminal) !== false) return;
    logDebug("[TerminalReconciliationWatchdog] xterm render pause no longer set after repair", {
      id,
      attempts: managed.rendererUnpauseAttempts,
      gaveUp: managed.rendererUnpauseGaveUp === true,
    });
    resetRendererUnpauseBreaker(managed);
  }

  /**
   * Click-time diagnostic: synchronous, read-only snapshot of the full
   * rendering chain for the clicked terminal, logged before any focus/wake
   * recovery mutates it. A click on a frozen terminal is the natural "it was
   * frozen" marker — `setFocused`'s unconditional wake repairs the freeze and
   * destroys the evidence, so this is the one record of which layer broke.
   */
  private logPointerDownSnapshot(id: string, managed: ManagedTerminal): void {
    logDebug("[TerminalReconciliationWatchdog] pointerdown chain snapshot", {
      id,
      serviceVisible: managed.isVisible,
      storeBackgrounded: this.deps.isStoreBackgrounded(id),
      storeHidden: this.deps.isStoreHidden(id),
      computedTier: managed.getRefreshTier?.(),
      appliedTier: managed.lastAppliedTier,
      pendingTier: managed.pendingTier,
      backendTier: this.deps.getBackendTier(id),
      queuedBytes: this.deps.getQueuedBytes(id),
      stalledBytes: this.deps.getStalledBytes(id),
      pendingWrites: managed.pendingWrites,
      needsWake: managed.needsWake,
      inFlightWake: this.deps.hasInFlightWake(id),
      pendingWake: this.deps.hasPendingWake(id),
      webglActive: this.deps.isWebGLActive(id),
      xtermPaused: isXtermRenderPaused(managed.terminal),
      isFocused: managed.isFocused,
      isAttaching: managed.isAttaching === true,
      isDetached: managed.isDetached === true,
      isResizeSuppressed: managed.isResizeSuppressed === true,
      // The backend half of the chain (#11641): a pane wrapping at the wrong
      // width is a broken layer like any other, and the click is the only
      // moment the two grids are captured side by side.
      xtermCols: managed.terminal.cols,
      xtermRows: managed.terminal.rows,
      ptyResizeOutcome: managed.lastPtyResizeResult?.outcome,
      ptyAppliedCols: managed.lastPtyResizeResult?.appliedCols,
      ptyAppliedRows: managed.lastPtyResizeResult?.appliedRows,
      ptyGeometryDivergenceCount: managed.ptyGeometryDivergenceCount,
    });
  }

  dispose(): void {
    this.stopSweeping();
    this.offViewLifecycle();
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this._onVisibilityChange);
      document.removeEventListener("pointerdown", this._onPointerDownCapture, { capture: true });
    }
  }
}
