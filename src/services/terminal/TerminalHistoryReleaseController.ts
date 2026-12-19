import {
  type ManagedTerminal,
  CACHED_VIEW_HISTORY_RELEASE_DWELL_MS,
  HISTORY_RELEASE_DWELL_MS,
  RELEASED_SCROLLBACK_LINES,
} from "./types";
import { restoreScrollback } from "./TerminalScrollbackController";
import { resumeXtermRender, suspendXtermRender } from "./xtermRenderSuspension";
import { usePerformanceModeStore } from "@/store/performanceModeStore";
import { logDebug, logInfo, logWarn } from "@/utils/logger";

export interface TerminalHistoryReleaseControllerDeps {
  getInstance: (id: string) => ManagedTerminal | undefined;
  fetchAndRestore: (id: string) => Promise<boolean>;
  /** Whether this project view is active and its window can be seen. */
  isViewObservable: () => boolean;
  /** Whether main has this project view cached. */
  isViewCached: () => boolean;
  isWorkerIngestEnabled: () => boolean;
  /** Re-derive the pane's input lock after the refill's hold changes. */
  applyInputLock: (managed: ManagedTerminal) => void;
  /** Write Daintree's own text into the pane, outside the PTY stream. */
  writeLocal: (managed: ManagedTerminal, data: string) => void;
  /**
   * Repaint a pane released while its view was cached from its current
   * screen, then fill the history behind it, as a skipped pane's (#18366).
   */
  recoverBehindScreen: (id: string, managed: ManagedTerminal) => void;
  /** A release while cached, which main's buffer readout won't sample. */
  onReleasedWhileCached?: () => void;
}

// A zero-length write still runs its callback in order; an empty string would
// end xterm's sync drain and drop what is queued behind it (see streamFence).
const WRITE_BARRIER = new Uint8Array(0);

// Paint-hold owners, distinct from a cached view's and from each other, so
// none lifts another's.
const REFILL_PAINT_HOLD = "history-refill";
const SKIP_HISTORY_PAINT_HOLD = "skip-history";

export const HISTORY_LOST_NOTICE =
  "\r\n\x1b[90m[Earlier output was released while this terminal was hidden and can't be restored]\x1b[0m\r\n";

// A window that stops producing frames (hidden, minimized) must not hold a
// refill for long: a skip repaint waits for its frames with live output held,
// and the skip repaints queued behind a release refill wait for it.
const REFILL_FRAME_CAP_MS = 100;

// xterm drops a disposed pane's queued write callbacks, so a barrier behind
// them would never settle, and with it the skip repaints queued behind it.
const WRITE_BARRIER_TIMEOUT_MS = 5000;

function nextFrame(capMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, capMs);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Releases the renderer history of a pane hidden for a long time (#14220).
 *
 * The xterm itself stays: it keeps parsing every chunk at a small capacity,
 * so the current screen, modes, titles and agent-state readers are exactly as
 * current as before. Only the retained scrollback goes, which is where an
 * agent terminal's memory is. Showing the pane again restores the capacity and
 * refills history from the host mirror through the same cold restore a project
 * switch uses — never a suspend and resync (#10811).
 *
 * The dwell follows visibility rather than tier: a hidden agent's output lifts
 * it to BURST and back on every write, so a tier-driven timer would never run.
 *
 * A cached project view's panes can't be seen at all, laid out on screen or
 * not, so they release after a much shorter dwell of their own (#18368). Their
 * history comes back when the pane is shown again, behind a screen repaint
 * and without holding typing or output, the way a skipped pane's does.
 */
export class TerminalHistoryReleaseController {
  constructor(private deps: TerminalHistoryReleaseControllerDeps) {}

  /** Re-derive the release state from the pane's current visibility. */
  sync(id: string): void {
    const managed = this.deps.getInstance(id);
    if (!managed) return;
    if (this.deps.isViewCached()) {
      // A hidden pane's own dwell keeps running underneath.
      if (!managed.historyReleased && managed.cachedReleaseTimer === undefined) {
        this.armCached(id, managed);
      }
      return;
    }
    this.cancelCached(managed);
    if (this.isShown(managed)) {
      this.cancel(managed);
      if (managed.cachedHistoryOwed) {
        if (managed.cachedHistoryOwed === "pending") {
          managed.cachedHistoryOwed = "queued";
          this.deps.recoverBehindScreen(id, managed);
        }
        return;
      }
      // An exit held for a screen read refills once that screen has landed.
      if (managed.ptyExited && managed.screenRepaintPending) return;
      if (managed.historyReleased || managed.historyRefillPending) this.refill(id, managed);
      return;
    }
    if (managed.historyReleased || managed.historyReleaseTimer !== undefined) return;
    this.arm(id, managed);
  }

  /**
   * The PTY exited, and `exitLine` is the pane's exit marker. A session that
   * exits cleanly keeps its host snapshot, so a released pane refills from it
   * now. A failed session's mirror is disposed on the host before this runs,
   * so that refill comes back empty and the pane says its earlier output is
   * gone. Nothing that has exited is released again.
   *
   * A refill resets the terminal and replays a snapshot that never held the
   * marker, so the marker is written after it lands, and again after any later
   * refill that replays over it.
   */
  noteExit(id: string, exitLine: string): void {
    const managed = this.deps.getInstance(id);
    if (!managed) return;
    managed.ptyExited = true;
    managed.exitLine = exitLine;
    this.cancel(managed);
    // The exit-time refill below reads the mirror while it is still there.
    managed.cachedHistoryOwed = undefined;
    if (managed.screenRepaintPending) return;
    this.finishExit(id, managed);
  }

  /** An exit's refill and marker, once any screen repaint it waited on landed. */
  finishExit(id: string, managed: ManagedTerminal): void {
    if (managed.historyReleased) this.refill(id, managed);
    if (!managed.historyRefill) this.writeExitLine(managed);
  }

  cancel(managed: ManagedTerminal): void {
    this.cancelCached(managed);
    if (managed.historyReleaseTimer === undefined) return;
    clearTimeout(managed.historyReleaseTimer);
    managed.historyReleaseTimer = undefined;
  }

  /**
   * Give a pane released while cached its capacity back, ahead of the screen
   * repaint whose reserved rows its history fills. A pane not yet laid out on
   * screen under a memory-pressure cap stays released: its reveal lifts the
   * cap, and only then can the rows behind its screen hold the history.
   */
  reclaimCapacity(managed: ManagedTerminal): void {
    if (!managed.historyReleased) return;
    if (managed.scrollbackPressureCapped && !managed.isVisible) return;
    managed.historyReleased = false;
    restoreScrollback(managed);
  }

  /** Write the exit marker again after a reset replayed over it. */
  restoreExitLine(managed: ManagedTerminal): void {
    if (managed.ptyExited) this.writeExitLine(managed);
  }

  private cancelCached(managed: ManagedTerminal): void {
    if (managed.cachedReleaseTimer === undefined) return;
    clearTimeout(managed.cachedReleaseTimer);
    managed.cachedReleaseTimer = undefined;
  }

  // Visibility is authoritative for being on screen. Focus is read from the
  // DOM rather than `isFocused`, which a pane can leave set when it unmounts
  // while focused; real focus is also what an IME composition needs.
  private isShown(managed: ManagedTerminal): boolean {
    if (managed.isVisible) return true;
    const textarea = managed.terminal.textarea;
    return textarea !== undefined && textarea.ownerDocument.activeElement === textarea;
  }

  private arm(id: string, managed: ManagedTerminal): void {
    managed.historyReleaseTimer = setTimeout(() => {
      // A restart replaces the instance under the same id; a timer armed for
      // the old one has nothing to release.
      if (this.deps.getInstance(id) !== managed) return;
      managed.historyReleaseTimer = undefined;
      if (this.isShown(managed) || managed.historyReleased) return;
      if (this.canRelease(managed)) {
        this.release(managed);
        return;
      }
      // Blocked by something transient (a selection, a scrolled-back reader,
      // a hidden window); look again after another dwell.
      if (!managed.ptyExited) this.arm(id, managed);
    }, HISTORY_RELEASE_DWELL_MS);
  }

  private armCached(id: string, managed: ManagedTerminal): void {
    managed.cachedReleaseTimer = setTimeout(() => {
      if (this.deps.getInstance(id) !== managed) return;
      managed.cachedReleaseTimer = undefined;
      // Back on screen meanwhile; its reactivation re-derived the rest.
      if (!this.deps.isViewCached() || managed.historyReleased) return;
      if (this.canRelease(managed)) {
        this.release(managed);
        return;
      }
      if (!managed.ptyExited) this.armCached(id, managed);
    }, CACHED_VIEW_HISTORY_RELEASE_DWELL_MS);
  }

  private canRelease(managed: ManagedTerminal): boolean {
    // An active view in a hidden window is still the project on screen.
    if (!this.deps.isViewObservable() && !this.deps.isViewCached()) return false;
    // Worker snapshots seed the worker's authority from this capacity, and
    // performance mode already keeps almost nothing to release.
    if (this.deps.isWorkerIngestEnabled()) return false;
    if (usePerformanceModeStore.getState().performanceMode) return false;
    // An exited session may have no host mirror left to refill from.
    if (managed.ptyExited) return false;
    if (managed.isAttaching || managed.attachRecoveryInFlight) return false;
    if (managed.isSerializedRestoreInProgress || managed.historyRefill) return false;
    if (managed.historyBackfill) return false;
    if (managed.isUserScrolledBack || managed.isAltBuffer) return false;
    // Search results and a post-complete hook's marker live in the history a
    // trim would drop.
    if ((managed.historyPins ?? 0) > 0 || managed.postCompleteHook) return false;
    const terminal = managed.terminal;
    if (terminal.hasSelection()) return false;
    return terminal.buffer.normal.length - terminal.rows > RELEASED_SCROLLBACK_LINES;
  }

  private release(managed: ManagedTerminal): void {
    const terminal = managed.terminal;
    const retained = terminal.buffer.normal.length - terminal.rows;
    try {
      terminal.options.scrollback = RELEASED_SCROLLBACK_LINES;
    } catch (error) {
      logWarn("Could not release terminal history", { error });
      return;
    }
    managed.historyReleased = true;
    const cached = this.deps.isViewCached();
    if (cached) managed.cachedHistoryOwed = "pending";
    logInfo("Released history of a long-hidden terminal", {
      retainedLines: retained,
      keptLines: RELEASED_SCROLLBACK_LINES,
      cols: terminal.cols,
      kind: managed.kind,
      cached,
    });
    if (cached) this.deps.onReleasedWhileCached?.();
  }

  private refill(id: string, managed: ManagedTerminal): void {
    if (managed.historyRefill) return;
    managed.historyReleased = false;
    managed.historyRefillPending = true;
    // A hidden pane under a memory-pressure cap (an exit-time refill) keeps
    // the cap; its reveal lifts it and refills again at full capacity.
    const capped = managed.scrollbackPressureCapped === true && !managed.isVisible;
    restoreScrollback(managed, { shrinkOnly: capped });
    logDebug(`Restoring released history for ${id}`);
    managed.historyRefill = this.runRefill(id, managed, capped)
      .catch((error: unknown) => {
        logWarn("Could not restore released terminal history", { id, error });
        return false;
      })
      .then((restored) => {
        managed.historyRefill = undefined;
        if (this.deps.getInstance(id) === managed) this.settleExited(managed, restored);
      });
  }

  private settleExited(managed: ManagedTerminal, restored: boolean): void {
    if (!managed.ptyExited) return;
    // The last attempt came back empty: what the release dropped is gone.
    if (!restored && !managed.historyRefillPending) {
      this.write(managed, HISTORY_LOST_NOTICE);
    }
    // A restore replays over the marker; a refill that never reset leaves it.
    if (restored || !managed.exitLineShown) this.writeExitLine(managed);
  }

  private writeExitLine(managed: ManagedTerminal): void {
    if (managed.exitLine === undefined) return;
    managed.exitLineShown = true;
    this.write(managed, managed.exitLine);
  }

  private write(managed: ManagedTerminal, data: string): void {
    try {
      this.deps.writeLocal(managed, data);
    } catch (error) {
      logWarn("Could not write terminal notice", { error });
    }
  }

  /**
   * Put back the history behind a screen a skip repaint just painted
   * (#18363). `restore` reads the host's whole buffer at once, so the read
   * follows the screen's as closely as it can, and calls `ready` before it
   * resets the pane: the screen gets its frames, then painting is held on it
   * until the replay is done. Typing stays live, as it always has on the
   * repaint path; the screen was painted for it, and the replay leads with the
   * snapshot's input modes.
   *
   * `holdInput` holds typing through the replay as a release refill does, for
   * a rebuild over a screen the person is already typing into (#18452).
   */
  async refillBehindScreen(
    id: string,
    restore: (ready: () => Promise<boolean>) => Promise<boolean>,
    holdInput = false
  ): Promise<boolean> {
    const managed = this.deps.getInstance(id);
    if (!managed) return false;
    // One refill per pane at a time, so a release refill never takes the
    // restore window over mid-replay, and its exit line is written after this
    // reset rather than under it.
    while (managed.historyRefill) await managed.historyRefill;
    if (this.deps.getInstance(id) !== managed) return false;
    let restored = false;
    const run = this.replayUnderHold(id, managed, {
      paintHold: SKIP_HISTORY_PAINT_HOLD,
      holdInput,
      frameCapMs: REFILL_FRAME_CAP_MS,
      restore,
    }).then((result) => {
      restored = result === true;
    });
    managed.historyRefill = run.catch(() => undefined);
    try {
      await run;
    } finally {
      managed.historyRefill = undefined;
      if (this.deps.getInstance(id) === managed) this.settleBehindScreen(id, managed, restored);
    }
    return restored;
  }

  // What a release refill or an exit held off meanwhile would have done.
  private settleBehindScreen(id: string, managed: ManagedTerminal, restored: boolean): void {
    if (!managed.ptyExited) {
      // A cached view's panes are synced again when its tiers come back.
      if (this.deps.isViewObservable()) this.sync(id);
      return;
    }
    if (managed.historyReleased) this.refill(id, managed);
    else if (restored || !managed.exitLineShown) this.writeExitLine(managed);
  }

  private async runRefill(id: string, managed: ManagedTerminal, capped: boolean): Promise<boolean> {
    const restored = await this.replayUnderHold(id, managed, {
      paintHold: REFILL_PAINT_HOLD,
      holdInput: true,
      frameCapMs: REFILL_FRAME_CAP_MS,
      restore: async (ready) => (await ready()) && this.deps.fetchAndRestore(id),
    });
    if (restored === null) return false;
    // A capped restore still owes the rest of the snapshot to the reveal;
    // a failed one is final for an exited session, whose mirror is gone.
    if (restored ? !capped : managed.ptyExited) managed.historyRefillPending = false;
    return restored;
  }

  /**
   * The live screen is already current, so the pane paints that first. Then
   * painting is held on that frame while the restore resets and replays the
   * snapshot underneath — a large one replays in chunks across several frames.
   * A refill holds typing with it, so nothing is sent against a buffer that is
   * mid-replay (bracketed paste is off until the snapshot's tail turns it back
   * on); the program's own queries are still answered. Output arriving
   * meanwhile is held by the restore window and replayed after the snapshot,
   * as on a cold project switch. The paint hold covers the whole replay, so a
   * pane hidden and shown again mid-replay never sees it either.
   *
   * `restore` calls `ready` before it resets anything; `ready` is false when
   * the pane was replaced meanwhile. Null when nothing was ever held.
   */
  private async replayUnderHold(
    id: string,
    managed: ManagedTerminal,
    options: {
      paintHold: string;
      holdInput: boolean;
      frameCapMs: number;
      restore: (ready: () => Promise<boolean>) => Promise<boolean>;
    }
  ): Promise<boolean | null> {
    let held = false;
    let holdPaint = false;
    const ready = async (): Promise<boolean> => {
      if (managed.isVisible) {
        // One frame for xterm to schedule its paint of the revealed pane, one
        // for that paint to land.
        await nextFrame(options.frameCapMs);
        await nextFrame(options.frameCapMs);
      }
      if (held || this.deps.getInstance(id) !== managed) return false;
      held = true;
      holdPaint = managed.isOpened;
      if (holdPaint) suspendXtermRender(managed.terminal, options.paintHold);
      if (options.holdInput) {
        managed.historyRefilling = true;
        this.deps.applyInputLock(managed);
      }
      return true;
    };
    try {
      const restored = await options.restore(ready);
      if (!held) return null;
      if (this.deps.getInstance(id) !== managed) return restored;
      // A small snapshot's restore resolves once queued. Its write callback
      // closes the window in a microtask and hands the held output to xterm;
      // the second barrier lands behind that output, so the modes it sets are
      // in force before typing resumes.
      await this.writeBarrier(managed, true);
      await this.writeBarrier(managed, false);
      return restored;
    } finally {
      if (held && options.holdInput) {
        managed.historyRefilling = false;
        if (this.deps.getInstance(id) === managed) this.deps.applyInputLock(managed);
      }
      if (holdPaint) resumeXtermRender(managed.terminal, options.paintHold);
    }
  }

  private writeBarrier(managed: ManagedTerminal, afterMicrotasks: boolean): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, WRITE_BARRIER_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        managed.terminal.write(WRITE_BARRIER, () =>
          afterMicrotasks ? queueMicrotask(done) : done()
        );
      } catch {
        done();
      }
    });
  }
}
