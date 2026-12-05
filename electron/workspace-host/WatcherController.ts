import { GitFileWatcher } from "../utils/gitFileWatcher.js";
import type { InotifyLimit, WorktreeWatchExclusions } from "../../shared/types/workspace-host.js";
import { invalidateGitStatusCache } from "../utils/git.js";
import { MutableDisposable, toDisposable, type IDisposable } from "../utils/lifecycle.js";

const GIT_WATCH_SELF_TRIGGER_COOLDOWN_MS = 1000;
const WATCHER_FALLBACK_POLL_INTERVAL_MS = 300_000;
const WATCHER_GIT_ONLY_ACTIVE_POLL_INTERVAL_MS = 60_000;
const WATCHER_RETRY_INTERVAL_MS = 30_000;
const WATCHER_MAX_RETRIES = 5;
const MAX_RESETS_PER_SESSION = 3;
const WATCHER_WORKTREE_MIN_DEBOUNCE_MS = 250;
const WATCHER_WORKTREE_MAX_DEBOUNCE_MS = 800;
const WATCHER_WORKTREE_MAX_WAIT_MS = 1500;
// Leading-edge fast path: an isolated edit after a quiet stretch flushes at
// 25ms instead of waiting out the 250ms trailing floor, so the sidebar
// reflects a single save near-instantly. Continued burst events cancel the
// leading timer back onto the trailing ramp, so storm coalescing (and the
// PERF-104 quiescence profile) is preserved.
const WATCHER_WORKTREE_LEADING_DEBOUNCE_MS = 25;
const WATCHER_WORKTREE_QUIET_WINDOW_MS = GIT_WATCH_SELF_TRIGGER_COOLDOWN_MS;
/**
 * Debounce policy while nobody is looking. The watcher keeps observing; we
 * simply stop paying for sub-second reporting nobody is reading. The leading
 * edge is dropped — its whole purpose is making one save feel instant — and
 * both the trailing ramp and the max-wait ceiling grow, so a burst of agent
 * writes coalesces into one status pass rather than several.
 *
 * The ceiling is raised rather than removed: an unbounded trailing debounce
 * never flushes under a sustained write stream, which is precisely the
 * workload here.
 */
const ATTENUATED_WORKTREE_MIN_DEBOUNCE_MS = 1_000;
const ATTENUATED_WORKTREE_MAX_DEBOUNCE_MS = 2_000;
const ATTENUATED_WORKTREE_MAX_WAIT_MS = 5_000;
const ATTENUATED_GIT_DEBOUNCE_MS = 500;
const WATCHER_ELEVATION_DOWNGRADE_DELAY_MS = 3_000;

export type WatcherMode = "none" | "git-only" | "recursive";

export interface WatcherControllerHost {
  readonly isRunning: boolean;
  /**
   * Whether this worktree deserves the recursive (working-tree) watcher:
   * true when it's the focused worktree or an agent is actively working in
   * it. The controller only cares about the tier, not which signal produced
   * it.
   */
  readonly isElevated: boolean;
  /**
   * Whether the watcher budget lets this worktree hold the recursive watcher
   * at all. False for an agent-active worktree past the recursive cap: it
   * stays elevated (and keeps the 60 s git-only poll) but watches `.git/` only.
   */
  readonly recursiveAllowed: boolean;
  /**
   * The project is backgrounded and no agent is working in this worktree:
   * hold no watcher at all. Suspension is not a shutdown — the retry budget
   * and any degradation episode survive it, and the host re-arms through
   * `ensureState()` on resume.
   */
  readonly suspended: boolean;
  readonly gitWatchEnabled: boolean;
  readonly gitWatchDebounceMs: number;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly branch: string | undefined;
  readonly isUpdating: boolean;
  readonly lastGitStatusCompletedAt: number;
  /**
   * Trigger a forced updateGitStatus(true). Invoked when the watcher
   * decides a refresh is warranted (file change observed, debounced flush,
   * or pending-flag drained after an in-flight update completes).
   */
  onTriggerUpdate(): void;
  onInotifyLimitReached(worktreeId: string, limit: InotifyLimit): void;
  onEmfileLimitReached(worktreeId: string): void;
  /**
   * Fired when a recursive watcher successfully re-arms after a prior
   * degradation (ENOSPC/EMFILE or any runtime failure that forced the
   * git-only fallback). Lets the host reset its one-shot degradation
   * guards and clear the persistent degraded indicator.
   */
  onWatcherRecovered?(): void;
  /**
   * Fired when the flushed watcher burst included a `.git/config` write — the
   * file `git remote add` / `set-url` / `remove` edits. Lets the host re-read
   * the repo's remotes and re-resolve its forge provider without a project
   * reload (#11155), without paying a git subprocess on every status pass.
   */
  onGitConfigChanged?(): void;
  /**
   * Fired once per recursive-worktree flush: a raw filesystem write happened,
   * independent of whether git status changed. Lets the host stamp a
   * working-tree-changed timestamp so the file browser can refresh on writes
   * into gitignored paths that leave `git status` unmoved (#11330).
   *
   * `affectedDirs` names the burst's worktree-relative parent directories
   * (`""` = the worktree root), or is `null` when the burst could not be
   * described and every listing must be re-read (#12244).
   *
   * `pathMembershipChanged` is false only for a burst of plain `update` events,
   * whose paths are then verified and corrected through
   * `onPathMembershipChanged` if they were not (#13595).
   */
  onWorktreeFilesChanged?(
    affectedDirs: readonly string[] | null,
    pathMembershipChanged: boolean
  ): void;
  /**
   * The worktree's set of paths may have changed with no worktree flush to say
   * so: a git-internal write, the recursive watch going live, or a content-only
   * burst that failed verification. Lets the host advance the stamp the
   * file-search cache invalidates on (#13595).
   */
  onPathMembershipChanged?(): void;
  /**
   * What the recursive watcher keeps out of its stream changed; read it back
   * through `watchExclusions`. Lets the host publish it so a surface showing an
   * excluded path polls it instead of waiting for a tick (#18350).
   */
  onWatchExclusionsChanged?(): void;
}

/**
 * Manages the git file watcher lifecycle for a single worktree. Tiers
 * granularity by elevation: elevated worktrees (focused, or with an agent
 * actively working) get the recursive watcher, budget permitting; the rest
 * stay on the cheap `.git/`-only watch, and a backgrounded project's
 * worktrees without an agent hold none at all. Recovers from runtime failures by reconstructing in
 * `git-only` mode and retrying the recursive arm on a backoff. Coordinates
 * self-triggered refreshes via a pending-flag protocol so concurrent updates
 * don't pile up.
 */
export class WatcherController {
  private gitWatcher = new MutableDisposable<IDisposable>();
  private gitWatcherMode: WatcherMode = "none";
  /**
   * In-flight `GitFileWatcher.start()` (the git-dir resolution is async).
   * While set, the controller reports the arm's target mode optimistically —
   * poll-cadence and focus-rotation decisions made during the short arming
   * window then match what a synchronous arm would have produced. Any
   * teardown/rotation cancels the arm via `cancelPendingArm()`; the arm's
   * completion handler recognizes the cancellation by identity and discards
   * itself.
   */
  private pendingArm: { watcher: GitFileWatcher; mode: WatcherMode } | null = null;
  /** The last exclusions a watcher reported, and which watcher it was. */
  private watchExclusionsRecord: {
    watcher: GitFileWatcher;
    exclusions: WorktreeWatchExclusions;
  } | null = null;
  /**
   * The live watcher, kept alongside the disposable so its debounce policy can
   * be retimed **in place**. Rebuilding it through `update()` would dispose and
   * re-arm — a full re-resolve plus a window in which events are lost — which
   * is exactly the teardown this attenuation exists to avoid.
   */
  private armedWatcher: GitFileWatcher | null = null;
  private attenuated = false;
  private upstreamRef: string | null = null;
  private gitWatchDebounceTimer: NodeJS.Timeout | null = null;
  private gitWatchRefreshPending = false;
  private watcherRetryTimer: NodeJS.Timeout | null = null;
  private watcherRetryCount = 0;
  private retryBudgetResetCount = 0;
  private downgradeTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  /**
   * Set when the watcher drops to the git-only fallback after a recursive
   * failure; cleared when the recursive arm is restored. Drives the
   * `onWatcherRecovered` signal so recovery only fires after a genuine
   * degradation — not on the normal "none" → "recursive" cold start.
   */
  private wasDegraded = false;

  constructor(private readonly host: WatcherControllerHost) {}

  get hasWatcher(): boolean {
    return this.gitWatcher.value !== undefined || this.pendingArm !== null;
  }

  /** True only once the current watcher's async arm has fully resolved (live
   *  fs handles). `hasWatcher` is intentionally optimistic while an arm is in
   *  flight; this is the pessimistic variant for callers that must not act
   *  before events can actually be delivered (diagnostics, perf harnesses). */
  get watcherArmed(): boolean {
    return this.gitWatcher.value !== undefined;
  }

  get currentMode(): WatcherMode {
    return this.gitWatcherMode;
  }

  desiredMode(): "git-only" | "recursive" {
    return this.host.isElevated && this.host.recursiveAllowed ? "recursive" : "git-only";
  }

  /**
   * Switch the coalescing policy without touching the watcher's lifetime.
   * Applied to the live watcher in place and remembered for later arms.
   */
  setAttenuated(attenuated: boolean): void {
    if (this.attenuated === attenuated) return;
    this.attenuated = attenuated;
    this.armedWatcher?.updateDebouncePolicy(this.debouncePolicy());
  }

  /**
   * Follow the branch's upstream ref (#13400). Applied to the live and arming
   * watchers in place — rotating would re-arm the recursive subscription — and
   * remembered for later arms.
   */
  setUpstreamRef(ref: string | null): void {
    this.upstreamRef = ref;
    this.armedWatcher?.setUpstreamRef(ref);
    this.pendingArm?.watcher.setUpstreamRef(ref);
  }

  private debouncePolicy() {
    if (!this.attenuated) {
      return {
        debounceMs: this.host.gitWatchDebounceMs,
        worktreeMinDebounceMs: WATCHER_WORKTREE_MIN_DEBOUNCE_MS,
        worktreeMaxDebounceMs: WATCHER_WORKTREE_MAX_DEBOUNCE_MS,
        worktreeMaxWaitMs: WATCHER_WORKTREE_MAX_WAIT_MS,
        worktreeLeadingDebounceMs: WATCHER_WORKTREE_LEADING_DEBOUNCE_MS,
      };
    }
    return {
      debounceMs: Math.max(this.host.gitWatchDebounceMs, ATTENUATED_GIT_DEBOUNCE_MS),
      worktreeMinDebounceMs: ATTENUATED_WORKTREE_MIN_DEBOUNCE_MS,
      worktreeMaxDebounceMs: ATTENUATED_WORKTREE_MAX_DEBOUNCE_MS,
      worktreeMaxWaitMs: ATTENUATED_WORKTREE_MAX_WAIT_MS,
      worktreeLeadingDebounceMs: undefined,
    };
  }

  /**
   * Poll cadence is mode-aware. Recursive coverage drops the heartbeat to
   * 5min — the watcher catches every working-tree edit, so the timer is
   * just a safety net for OS suspend/wake and rare watcher-ghost cases.
   * Git-only on an elevated worktree tightens to 60s so mid-edit changes
   * that bypass .git/ are still picked up reasonably; non-elevated git-only
   * shares the 5min fallback. No watcher falls back to the supplied
   * adaptive interval.
   */
  pollIntervalMs(adaptiveFallback: () => number): number {
    switch (this.gitWatcherMode) {
      case "recursive":
        return WATCHER_FALLBACK_POLL_INTERVAL_MS;
      case "git-only":
        return this.host.isElevated
          ? WATCHER_GIT_ONLY_ACTIVE_POLL_INTERVAL_MS
          : WATCHER_FALLBACK_POLL_INTERVAL_MS;
      case "none":
      default:
        return adaptiveFallback();
    }
  }

  /**
   * Start the git file watcher. The mode is tiered by `desiredMode()`:
   * elevated worktrees within the recursive budget get the recursive watcher;
   * the rest get only the cheap .git/ watchers. A suspended host arms nothing. On recursive failure (e.g. ENOSPC at startup),
   * the per-file .git/ watchers are preserved by immediately reconstructing
   * in "git-only" mode.
   */
  start(mode: "git-only" | "recursive" = this.desiredMode()): void {
    if (this.disposed) return;
    if (
      !this.host.isRunning ||
      !this.host.gitWatchEnabled ||
      this.host.suspended ||
      this.hasWatcher
    ) {
      return;
    }

    const watcher = new GitFileWatcher({
      worktreePath: this.host.worktreePath,
      branch: this.host.branch,
      upstreamRef: this.upstreamRef,
      onChange: () => this.handleGitFileChange(),
      onGitConfigChanged: () => this.host.onGitConfigChanged?.(),
      onWorktreeFilesChanged: (affectedDirs, pathMembershipChanged) =>
        this.handleWorktreeFilesChanged(affectedDirs, pathMembershipChanged),
      onPathMembershipChanged: () => this.handlePathMembershipChanged(),
      onWatchExclusionsChanged: (exclusions) =>
        this.handleWatchExclusionsChanged(watcher, exclusions),
      watchWorktree: mode === "recursive",
      ...this.debouncePolicy(),
      worktreeQuietWindowMs: WATCHER_WORKTREE_QUIET_WINDOW_MS,
      onWatcherFailed: () => this.handleWatcherFailed(),
      onInotifyLimitReached: (limit) =>
        this.host.onInotifyLimitReached(this.host.worktreeId, limit),
      onWorktreeWatcherReady: () => this.handleRecursiveWatcherReady(watcher),
      onEmfileLimitReached: () => this.host.onEmfileLimitReached(this.host.worktreeId),
    });

    const arm = { watcher, mode };
    this.pendingArm = arm;
    // Optimistic: the mode reflects the arm's target while it's in flight so
    // pollIntervalMs()/desiredMode() comparisons behave as if the arm were
    // synchronous. The completion handler corrects it on failure.
    this.gitWatcherMode = mode;

    void watcher.start().then((started) => {
      if (this.pendingArm !== arm) {
        // Superseded by stop()/update()/handleWatcherFailed() during the arm.
        watcher.dispose();
        return;
      }
      this.pendingArm = null;
      if (this.disposed) {
        watcher.dispose();
        return;
      }
      if (started) {
        this.armedWatcher = watcher;
        this.gitWatcher.value = toDisposable(() => {
          if (this.armedWatcher === watcher) this.armedWatcher = null;
          watcher.dispose();
        });
        // Recovery from a degradation is signalled by handleRecursiveWatcherReady
        // once the subscription is live: `started` only means it was scheduled.
        // Retry budget is managed by stop(true) (reset) and scheduleRetry()
        // (increment). Resetting it here would defeat exhaustion — a failing
        // git-only fallback path would keep getting fresh budget every cycle.
      } else {
        watcher.dispose();
        this.gitWatcherMode = "none";
        if (mode === "recursive") {
          // Recursive arm failed — mark degraded so the eventual successful
          // re-arm signals recovery, even if the watcher returned false without
          // routing through `onWatcherFailed`.
          this.wasDegraded = true;
          // `onWatcherFailed` may already have fired during the arm and
          // installed a git-only fallback via handleWatcherFailed. Only
          // attempt the downgrade ourselves when no degraded watcher exists.
          if (!this.hasWatcher) {
            this.start("git-only");
          }
          // Worktrees that don't want recursive at all (not elevated, or past
          // the recursive cap) shouldn't keep poking at it; the next elevation
          // or budget flip re-arms via the change.
          if (this.desiredMode() === "recursive") {
            this.scheduleRetry();
          }
        } else {
          // git-only itself failed (e.g. getGitDir returned null, which is what
          // a transient Windows fs error produces via the gitUtils cache).
          // Staying dark is expensive, not cheap: mode "none" is the ONLY mode
          // that falls back to the adaptive poll cadence (~1.5s on the
          // Performance profile), and a null git dir also defeats
          // GitStatusPass's stat pre-check — so a dark watcher forces a full
          // `git status` several times a second, indefinitely (#12042).
          // Retry on the same bounded budget the recursive arm uses; nothing
          // else re-arms this on an idle window except an external reconcile.
          // `wasDegraded` is deliberately NOT set: a cold-start arm that never
          // reached recursive is not a degradation episode, and flagging it
          // would fire `onWatcherRecovered` for a degradation the host never
          // surfaced.
          this.scheduleRetry({ requireRecursive: false });
        }
      }
    });
  }

  /**
   * Abandon an in-flight arm. The arm's completion handler detects the
   * identity mismatch and self-discards; disposing here additionally stops
   * `GitFileWatcher.start()` from arming any watchers after its await points.
   */
  private cancelPendingArm(): void {
    if (this.pendingArm) {
      this.pendingArm.watcher.dispose();
      this.pendingArm = null;
    }
  }

  /**
   * The recursive subscription is live. Recovery from a degradation is
   * signalled here, once per episode, so the host can reset its one-time
   * notices and clear the degraded indicator. Not when the arm resolves:
   * `start()` returns before the subscription exists, and a re-arm that then
   * fails (an inotify limit still hit) must not read as recovered.
   */
  private handleRecursiveWatcherReady(watcher: GitFileWatcher): void {
    if (this.disposed || !this.wasDegraded) return;
    if (this.armedWatcher !== watcher && this.pendingArm?.watcher !== watcher) return;
    if (this.gitWatcherMode !== "recursive") return;
    this.wasDegraded = false;
    this.host.onWatcherRecovered?.();
  }

  /**
   * Tear down the watcher. The recursive-retry budget (timer + counter) is
   * separate from the watcher instance and survives benign rotations like
   * focus changes, branch checkouts, and mode upgrades; only a true shutdown
   * (`stop(true)`) or a feature disable should reset it.
   */
  stop(resetRetryBudget: boolean = true): void {
    this.cancelPendingArm();
    this.gitWatcher.clear();
    this.gitWatcherMode = "none";
    this.dropWatchExclusions();
    if (this.gitWatchDebounceTimer) {
      clearTimeout(this.gitWatchDebounceTimer);
      this.gitWatchDebounceTimer = null;
    }
    if (this.downgradeTimer) {
      clearTimeout(this.downgradeTimer);
      this.downgradeTimer = null;
    }
    if (resetRetryBudget) {
      if (this.watcherRetryTimer) {
        clearTimeout(this.watcherRetryTimer);
        this.watcherRetryTimer = null;
      }
      this.watcherRetryCount = 0;
      this.retryBudgetResetCount = 0;
      // A true shutdown / feature-disable ends the degradation episode, so a
      // later re-arm is a fresh start, not a recovery. Benign rotations
      // (stop(false) via update()) preserve the flag so a legitimate
      // recovery still signals — mirrors the retry-budget lifecycle.
      this.wasDegraded = false;
    }
    this.gitWatchRefreshPending = false;
  }

  /**
   * Let go of the watcher while the project is backgrounded. Unlike `stop()`,
   * the retry count and the degradation episode are kept: pausing is not a
   * fresh start, so a resume on a constrained kernel doesn't earn the failing
   * recursive arm a new budget, and a recovery after resume still signals.
   */
  private suspend(): void {
    this.stop(false);
    this.clearRetryTimer();
  }

  /**
   * Rotate the watcher (re-arm at the desired mode). Preserves the
   * recursive retry budget so a user-triggered refresh or a branch
   * checkout doesn't grant the failing recursive arm a fresh budget on
   * the same constrained kernel.
   */
  update(): void {
    this.stop(false);
    if (!this.disposed && this.host.isRunning && this.host.gitWatchEnabled) {
      this.start();
    }
  }

  /**
   * Reconcile watcher state. Stop if disabled while running; start if
   * enabled and not yet armed; rotate if granularity disagrees with
   * elevation. Skips the granularity rotation when an elevation-driven
   * downgrade timer is pending — otherwise periodic reconciliation (e.g.
   * updateWorktrees) would defeat the hysteresis the moment a worktree
   * loses elevation.
   */
  ensureState(): void {
    if (!this.host.gitWatchEnabled && this.hasWatcher) {
      this.stop();
    } else if (this.host.suspended) {
      if (this.hasWatcher || this.watcherRetryTimer) this.suspend();
    } else if (this.host.gitWatchEnabled && this.host.isRunning && !this.hasWatcher) {
      this.start();
    } else if (
      this.host.gitWatchEnabled &&
      this.host.isRunning &&
      this.hasWatcher &&
      this.gitWatcherMode !== this.desiredMode() &&
      this.downgradeTimer === null
    ) {
      // Existing watcher granularity disagrees with elevation — re-arm so
      // elevated worktrees get the recursive watcher and the rest stay on
      // the cheap .git/-only watch.
      this.update();
    }
  }

  restartIfRunning(): void {
    if (this.hasWatcher) {
      this.update();
    }
  }

  /**
   * React to an elevation-tier change (focus flip or agent activity flip).
   * Upgrades re-arm the recursive watcher immediately so fresh state streams
   * right after switching to a worktree or an agent starting work.
   * Downgrades settle for `WATCHER_ELEVATION_DOWNGRADE_DELAY_MS` to absorb
   * rapid toggles before tearing down the recursive arm — this avoids
   * inotify churn on quick back-and-forth and keeps the watcher alive
   * through transient passes.
   *
   * Returns `true` when an immediate rotation occurred (caller should
   * re-derive poll cadence); `false` when the change was deferred or had no
   * effect on the current granularity.
   */
  handleElevationChange(elevated: boolean): boolean {
    if (this.disposed || !this.host.isRunning || !this.host.gitWatchEnabled) {
      return false;
    }

    if (this.host.suspended) {
      // Backgrounded with no agent here: nothing to settle, release now.
      if (!this.hasWatcher) return false;
      this.suspend();
      return true;
    }

    if (elevated) {
      if (this.downgradeTimer) {
        clearTimeout(this.downgradeTimer);
        this.downgradeTimer = null;
      }
      if (!this.hasWatcher) {
        // Recovery path: a previous start failed and left us with no
        // watcher (or a suspension just lifted). Arm at the desired tier.
        this.start();
        return true;
      }
      if (this.gitWatcherMode !== this.desiredMode()) {
        this.update();
        return true;
      }
      return false;
    }

    if (!this.hasWatcher || this.gitWatcherMode !== "recursive") {
      return false;
    }
    if (this.downgradeTimer) {
      return false;
    }
    this.downgradeTimer = setTimeout(() => {
      this.downgradeTimer = null;
      if (
        this.disposed ||
        !this.host.isRunning ||
        !this.host.gitWatchEnabled ||
        this.desiredMode() === "recursive" ||
        this.gitWatcherMode !== "recursive"
      ) {
        return;
      }
      this.update();
    }, WATCHER_ELEVATION_DOWNGRADE_DELAY_MS).unref();
    return false;
  }

  /**
   * Cancel a pending recursive-arm retry without disposing the watcher
   * itself, so a stopped monitor doesn't keep a retry timer alive.
   */
  clearRetryTimer(): void {
    if (this.watcherRetryTimer) {
      clearTimeout(this.watcherRetryTimer);
      this.watcherRetryTimer = null;
    }
  }

  /**
   * Reset the recursive-arm retry budget so transient kernel constraints
   * (inotify limits cleared after closing a heavy process, sleep/wake) don't
   * require a full project reload. Gated by a session cap to prevent
   * thrashing on truly constrained systems.
   *
   * Resets on any non-zero counter, not only exhaustion — a user hitting
   * refresh during the backoff window (count 1-4) may want immediate relief
   * and doesn't need to wait for budget exhaustion before the recovery path
   * is available. The session cap still bounds total resets.
   *
   * Returns `true` when the budget was actually reset (a spent counter or a
   * pending backoff, under the cap); callers can use this to decide whether a
   * re-arm attempt is worthwhile.
   */
  resetRetryBudget(): boolean {
    if (this.disposed) return false;
    // A pending timer counts even before it has charged an attempt: the budget
    // is spent where the arm actually happens, so the first backoff window sits
    // at count 0. Refusing there would make a user-triggered refresh during that
    // window a silent no-op — exactly when they most want the immediate re-arm.
    if (this.watcherRetryCount === 0 && this.watcherRetryTimer === null) return false;
    if (this.retryBudgetResetCount >= MAX_RESETS_PER_SESSION) return false;

    if (this.watcherRetryTimer) {
      clearTimeout(this.watcherRetryTimer);
      this.watcherRetryTimer = null;
    }
    this.watcherRetryCount = 0;
    this.retryBudgetResetCount++;
    return true;
  }

  /**
   * Mark a refresh as needed. Used externally when an in-flight update has
   * to land before we can re-poll (e.g. external cache invalidation while
   * `_isUpdating` is true).
   */
  markPending(): void {
    this.gitWatchRefreshPending = true;
  }

  /**
   * Snapshot + clear the pending flag — used by the branch-change path to
   * preserve the pending state across a watcher rebuild.
   */
  takePending(): boolean {
    const pending = this.gitWatchRefreshPending;
    this.gitWatchRefreshPending = false;
    return pending;
  }

  /**
   * Schedule a debounced flush — used by the index.lock recovery path.
   * Idempotent: if a debounce timer is already armed, the existing one
   * fires and triggers the flush.
   */
  scheduleDelayedFlush(): void {
    if (this.disposed || this.gitWatchDebounceTimer) return;
    this.gitWatchDebounceTimer = setTimeout(() => {
      this.gitWatchDebounceTimer = null;
      this.flushPendingIfReady();
    }, this.host.gitWatchDebounceMs);
  }

  /**
   * Drain the pending flag if we can run a refresh now. Called from the
   * monitor's `updateGitStatus` finally block (host's `isUpdating` flag is
   * already cleared by then) and from the debounce timer's callback.
   *
   * `respectDebounce=true` — used by the finally block — keeps the flush a
   * no-op when a debounce timer is already armed; the timer will fire on
   * its own schedule and call this with `respectDebounce=false`. Without
   * this guard the finally block could flush immediately and a follow-up
   * timer fire would be redundant work.
   */
  flushPendingIfReady(respectDebounce: boolean = false): void {
    if (this.disposed) return;
    if (!this.host.isRunning || this.host.isUpdating || !this.gitWatchRefreshPending) {
      return;
    }
    if (respectDebounce && this.gitWatchDebounceTimer) {
      return;
    }
    this.gitWatchRefreshPending = false;
    invalidateGitStatusCache(this.host.worktreePath);
    this.host.onTriggerUpdate();
  }

  /**
   * Recursive watcher reported a runtime failure. Preserve the cheap .git/
   * watchers by reconstructing in "git-only" mode, then schedule a retry of
   * the recursive arm on elevated worktrees only.
   */
  private handleWatcherFailed(): void {
    if (this.disposed) return;
    // Universal degradation point: GitFileWatcher fires onWatcherFailed for
    // ENOSPC/EMFILE limits (in addition to the limit callbacks) and for any
    // other runtime failure. Arm the recovery signal for the next successful
    // recursive re-arm.
    this.wasDegraded = true;
    this.cancelPendingArm();
    this.gitWatcher.clear();
    this.gitWatcherMode = "none";
    this.dropWatchExclusions();
    this.start("git-only");
    if (this.desiredMode() === "recursive") {
      this.scheduleRetry();
    }
    // A watcher that died mid-flight was, by definition, not reporting writes
    // for some window before we noticed. Reconcile once on the way down rather
    // than leaving whatever it missed invisible until the next heartbeat.
    this.handleGitFileChange();
  }

  /**
   * Arm the single bounded re-arm timer. One timer and one budget serve both
   * recovery shapes so a failing worktree can never stack two retry loops:
   *
   * - `requireRecursive: true` (the default) is the *upgrade* case — a
   *   git-only watcher is live and we want the recursive one back. Only
   *   worktrees whose desired mode is recursive (elevated and within the
   *   recursive cap) want that coverage, so the rest shouldn't keep poking at it.
   * - `requireRecursive: false` is the *dark* case — there is no watcher of any
   *   kind, so the monitor is on the adaptive poll cadence regardless of
   *   elevation and every tier benefits from getting a watcher back.
   *
   * The target mode is re-derived when the timer fires, not captured here: an
   * elevation flip during the backoff window should change what we re-arm.
   */
  private scheduleRetry(opts: { requireRecursive?: boolean } = {}): void {
    const { requireRecursive = true } = opts;
    if (
      this.disposed ||
      !this.host.isRunning ||
      !this.host.gitWatchEnabled ||
      this.host.suspended ||
      this.watcherRetryTimer ||
      (requireRecursive && this.desiredMode() !== "recursive")
    ) {
      return;
    }

    if (this.watcherRetryCount >= WATCHER_MAX_RETRIES) {
      return;
    }

    this.watcherRetryTimer = setTimeout(() => {
      this.watcherRetryTimer = null;
      if (
        this.disposed ||
        !this.host.isRunning ||
        !this.host.gitWatchEnabled ||
        this.host.suspended
      ) {
        return;
      }
      if (!this.hasWatcher) {
        // Dark: no watcher at all. Re-arm at whatever tier elevation now wants
        // — a worktree that gained focus during the backoff deserves recursive.
        this.watcherRetryCount++;
        this.start();
        return;
      }
      if (this.desiredMode() === "recursive" && this.gitWatcherMode !== "recursive") {
        // Drop any current git-only instance so start()'s idempotent
        // guard doesn't bail; reconstruction installs the recursive variant.
        this.watcherRetryCount++;
        this.cancelPendingArm();
        this.gitWatcher.clear();
        this.gitWatcherMode = "none";
        this.start("recursive");
      }
      // Otherwise something external (ensureState, an elevation flip, the
      // topology reconcile) already armed what this retry wanted. The budget is
      // charged where the attempt is actually made, not where it's scheduled,
      // so a retry that turned out to be unnecessary doesn't consume an attempt
      // a later genuine failure will need.
    }, WATCHER_RETRY_INTERVAL_MS).unref();
  }

  /**
   * Forward the recursive watcher's raw-filesystem signal to the host, guarded
   * so a callback from a watcher being rotated out or a stopped controller
   * can't stamp the monitor after `stop()`. `flushWorktreeChange` already
   * checks the watcher's own disposed flag; this is the controller-level gate.
   */
  private handleWorktreeFilesChanged(
    affectedDirs: readonly string[] | null,
    pathMembershipChanged: boolean
  ): void {
    if (this.disposed || !this.host.isRunning) return;
    this.host.onWorktreeFilesChanged?.(affectedDirs, pathMembershipChanged);
  }

  /**
   * Directories the current recursive watcher leaves out, or `undefined` while
   * no recursive watcher is current. Keyed to the watcher that reported them,
   * so a rotation or a downgrade to git-only drops them without a teardown hook
   * on every path that replaces the watcher.
   */
  get watchExclusions(): WorktreeWatchExclusions | undefined {
    const record = this.watchExclusionsRecord;
    return record !== null && this.isCurrentRecursiveWatcher(record.watcher)
      ? record.exclusions
      : undefined;
  }

  private isCurrentRecursiveWatcher(watcher: GitFileWatcher): boolean {
    return (
      this.gitWatcherMode === "recursive" &&
      (watcher === this.armedWatcher || watcher === this.pendingArm?.watcher)
    );
  }

  private handleWatchExclusionsChanged(
    watcher: GitFileWatcher,
    exclusions: WorktreeWatchExclusions
  ): void {
    if (this.disposed || !this.host.isRunning) return;
    // A replaced watcher settling late must not overwrite the current one's.
    if (!this.isCurrentRecursiveWatcher(watcher)) return;
    this.watchExclusionsRecord = { watcher, exclusions };
    this.host.onWatchExclusionsChanged?.();
  }

  /** Forget the exclusions of a watcher that is going away, and say so once. */
  private dropWatchExclusions(): void {
    if (this.watchExclusionsRecord === null) return;
    this.watchExclusionsRecord = null;
    if (!this.disposed && this.host.isRunning) this.host.onWatchExclusionsChanged?.();
  }

  /** Same gate as the raw-filesystem signal, for the same reason. */
  private handlePathMembershipChanged(): void {
    if (this.disposed || !this.host.isRunning) return;
    this.host.onPathMembershipChanged?.();
  }

  private handleGitFileChange(): void {
    if (this.disposed || !this.host.isRunning) return;

    if (!this.host.isUpdating) {
      const msSinceLastStatus = Date.now() - this.host.lastGitStatusCompletedAt;
      if (msSinceLastStatus < GIT_WATCH_SELF_TRIGGER_COOLDOWN_MS) {
        this.gitWatchRefreshPending = true;
        // Arm a bounded drain so an isolated `.git/` event that arrives
        // inside the self-trigger window still surfaces shortly after the
        // cooldown lifts, instead of waiting for the next poll cycle (60–
        // 300s). Reuses the shared debounce slot so we keep the
        // "at most one pending flush timer" invariant.
        if (this.gitWatchDebounceTimer === null) {
          const remainingMs = GIT_WATCH_SELF_TRIGGER_COOLDOWN_MS - msSinceLastStatus;
          this.gitWatchDebounceTimer = setTimeout(() => {
            this.gitWatchDebounceTimer = null;
            if (this.disposed) return;
            this.flushPendingIfReady();
          }, remainingMs + 10).unref();
        }
        return;
      }
    }

    this.gitWatchRefreshPending = true;
    invalidateGitStatusCache(this.host.worktreePath);

    if (this.host.isUpdating) {
      if (this.gitWatchDebounceTimer) {
        clearTimeout(this.gitWatchDebounceTimer);
      }
      this.gitWatchDebounceTimer = setTimeout(() => {
        this.gitWatchDebounceTimer = null;
        this.flushPendingIfReady();
      }, this.host.gitWatchDebounceMs);
      return;
    }

    this.flushPendingIfReady();
  }
}
