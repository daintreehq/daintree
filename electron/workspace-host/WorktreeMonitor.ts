import { access } from "fs/promises";
import type { InotifyLimit, StatusDownloadGate } from "../../shared/types/workspace-host.js";
import type { WslGitInvocation } from "../utils/hardenedGit.js";
import type PQueue from "p-queue";
import type {
  GitStatusUnanswered,
  GitStatusUnansweredReason,
  WorktreeChanges,
} from "../../shared/types/git.js";
import type {
  Worktree,
  WorktreeMood,
  WorktreeLifecycleStatus,
  WorktreeSetupStatus,
  WorktreeLifecyclePhaseResult,
  WslGitEligibility,
} from "../../shared/types/worktree.js";
import { WORKTREE_SETUP_ERROR_MAX_LENGTH } from "../../shared/types/worktree.js";
import type { CIStatusState } from "../../shared/types/forge.js";
import type { WorktreeSnapshot, WorkspaceFetchResult } from "../../shared/types/workspace-host.js";
import { invalidateGitStatusCache, getWorktreeChangesWithStats } from "../utils/git.js";
import { clearGitDirCache } from "../utils/gitUtils.js";
import { AdaptivePollingStrategy, NoteFileReader } from "../services/worktree/index.js";
import { deriveIssueTitleFromBranch } from "../services/issueExtractor.js";
import { FetchScheduler, type FetchSchedulerHost } from "./FetchScheduler.js";
import { ResourcePollTimer, type ResourcePollTimerHost } from "./ResourcePollTimer.js";
import { WatcherController, type WatcherControllerHost } from "./WatcherController.js";
import { SnapshotBuilder, type SnapshotBuilderHost } from "./SnapshotBuilder.js";
import { StatPrecheck, type StatPrecheckHost } from "./StatPrecheck.js";
import { BaseDivergence, type BaseDivergenceHost } from "./BaseDivergence.js";
import type { SharedBaseRefResolver } from "./SharedBaseRefResolver.js";
import {
  GitStatusPass,
  type GitStatusPassHost,
  type GitStatusPassOutcome,
} from "./GitStatusPass.js";
import type { StatusAdmissionController } from "./StatusAdmissionController.js";
import { TimeoutError, withTimeout } from "../utils/withTimeout.js";
import type { ClaimedIssue, IssueClaimProvenance } from "../services/issueBranchClaim.js";
import { logDebug } from "../utils/logger.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { INDEX_REFRESH_DELAY_MS, refreshWorktreeIndex } from "./indexRefresh.js";

// Hard ceiling for individual filesystem syscalls on the poll path. On a
// healthy disk these return in well under a millisecond; on a stalled mount
// (disconnected NFS/SMB, sleeping external drive) they would otherwise block
// forever with no abort, pinning a libuv threadpool slot. Passed as an
// AbortSignal so the syscall is actually cancelled, not merely abandoned.
const FS_OP_TIMEOUT_MS = 5_000;

// Backstop watchdog around every git-status pass, whoever started it. The git
// calls inside carry a 30s simple-git block timeout and the fs calls their own
// bounds, so a normal pass settles well under this; the watchdog catches an
// await nothing else bounded, so no pass can hold the single-flight slot, or
// leave the card looking current, indefinitely.
const STATUS_PASS_WATCHDOG_MS = 40_000;
// After a status read goes unanswered, no automatic pass starts until this
// backoff elapses: 30s, doubling per consecutive unanswered read, up to 5 min.
// A git blocked on files that are still downloading only competes with the
// download, and every retry is another process waiting on the same files.
const STATUS_RETRY_BACKOFF_BASE_MS = 30_000;
const STATUS_RETRY_BACKOFF_MAX_MS = 300_000;
const RESOURCE_POLL_DEFAULT_ACTIVE_MS = 30_000;
const RESOURCE_POLL_DEFAULT_BACKGROUND_MS = 300_000;
const HEARTBEAT_GAP_MULTIPLIER = 3;
const HEARTBEAT_GAP_FLOOR_MS = 30_000;
// Cap on the heartbeat-gap stale threshold. Keeps suspend/wake detection
// bounded as the base poll interval grows: with the 300s watcher-fallback
// cadence the raw 3x threshold would balloon to 900s. The ceiling must sit
// above the largest base interval (300s) so a normal heartbeat fire on a
// quiet repo doesn't false-positive — 360s leaves ~60s of headroom for
// timer drift past the expected fire time.
const HEARTBEAT_GAP_CEILING_MS = 360_000;
// Startup jitter for the initial git-status poll. Mirrors the
// FETCH_INITIAL_DELAY_* pattern in FetchScheduler so N background monitors
// starting together don't all fire updateGitStatus at t=0. Foreground
// (isCurrent=true) monitors still run immediately so the active card has
// fresh data on app launch.
const STATUS_INITIAL_DELAY_MIN_MS = 2_000;
const STATUS_INITIAL_DELAY_MAX_MS = 5_000;

// A monitor started without a git-status pass publishes `worktreeChanges:
// null` ("Checking status…"), and a background worktree under a git-only
// watcher otherwise waits a full 5-minute poll for its first real status
// (#13749). Retries double from the deadline, capped, while it stays null.
const FIRST_STATUS_DEADLINE_MS = 5_000;
const FIRST_STATUS_RETRY_MAX_MS = 30_000;

function randomBetween(minMs: number, maxMs: number): number {
  if (maxMs <= minMs) return minMs;
  return minMs + Math.floor(Math.random() * (maxMs - minMs));
}

/**
 * What a monitor may run right now, derived by WorkspaceService from the
 * project lifecycle and the app-wide power policy together. Three permissions
 * rather than one boolean: observing a worktree, fetching from its remote, and
 * how expensively we may act on what we observe are separately affordable.
 */
export interface WorktreePollingPermissions {
  /** Git status may run and the watcher may stay armed. */
  status: boolean;
  /** Scheduled network fetch and resource-command polling may run. */
  backgroundWork: boolean;
  /** Coalesce harder and meter automatic status passes. */
  attenuated: boolean;
}

interface IndexRefreshRequest {
  readonly notBefore: number;
  /** Whether the service still holds this monitor for the worktree. */
  readonly isOwned: () => boolean;
}

export interface WorktreeMonitorConfig {
  basePollingInterval: number;
  adaptiveBackoff: boolean;
  pollIntervalMax: number;
  circuitBreakerThreshold: number;
  gitWatchEnabled?: boolean;
  gitWatchDebounceMs?: number;
  fetchIntervalActiveMs?: number;
  fetchIntervalBackgroundMs?: number;
}

export interface WorktreeMonitorCallbacks {
  onUpdate: (snapshot: WorktreeSnapshot) => void;
  onRemoved?: (worktreeId: string) => void;
  onError?: (worktreeId: string, error: Error) => void;
  onBranchChanged?: (worktreeId: string, newBranch: string) => void;
  onExternalRemoval?: (worktreeId: string) => void;
  onResourceStatusPoll?: (worktreeId: string) => Promise<unknown> | void;
  onInotifyLimitReached?: (worktreeId: string, limit: InotifyLimit) => void;
  onEmfileLimitReached?: (worktreeId: string) => void;
  onWatcherRecovered?: (worktreeId: string) => void;
  /**
   * The worktree's `.git/config` was written — `git remote add` / `set-url` /
   * `remove` all land here. Routed to `WorkspaceService` (not handled locally)
   * because remotes are a repo-level fact: every worktree sharing the common
   * dir sees the same event, and the service coalesces them into one probe.
   */
  onGitConfigChanged?: (worktreeId: string) => void;
  /**
   * Schedule a background `git fetch` for this worktree's repo. Routed through
   * `WorkspaceService` so per-repo serialization and failure-cache state are
   * shared across sibling monitors. Resolves regardless of fetch outcome.
   * `force` bypasses the per-repo failure cache (manual user-triggered refresh);
   * `prune` is left undefined on scheduled paths, which prunes (#12091).
   * `maxAgeMs` is passed only by cadence-timer runs — see
   * `FetchSchedulerHost.onExecuteFetch`.
   */
  onScheduleFetch?: (
    worktreeId: string,
    isCurrent: boolean,
    force: boolean,
    prune?: boolean,
    maxAgeMs?: number
  ) => Promise<WorkspaceFetchResult | void> | WorkspaceFetchResult | void;
}

export class WorktreeMonitor {
  readonly id: string;
  /**
   * Incarnation stamp for {@link id}, minted by `WorkspaceService` from a
   * process-wide monotonic counter. Stamped onto every snapshot this monitor
   * builds so the renderer can tell a recreated worktree apart from a buffered
   * update belonging to the previous monitor for the same path (#11994).
   */
  readonly generation: number;
  readonly path: string;

  private _name: string;
  private _branch: string | undefined;
  private _gitDir: string | undefined;
  private _isCurrent: boolean;
  // True while an agent is actively producing work in this worktree (set by
  // WorkspaceService from the renderer's agent-activity broadcast). Feeds the
  // elevation tier alongside `_isCurrent` so agent worktrees keep recursive
  // working-tree watching while backgrounded.
  private _agentActive: boolean = false;
  private _isMainWorktree: boolean;

  // State — `worktreeChanges`/`mood`/`summary` stay here (written from
  // `poll()`/`scheduleNextPoll()` too, not just the git-status pass); the
  // rest of the pass's output (modifiedCount, notes, plan file, upstream and
  // base-branch divergence, activity timestamp) is owned by `gitStatusPass`.
  private worktreeChanges: WorktreeChanges | null = null;
  private mood: WorktreeMood = "stable";
  private summary: string | undefined;

  // Issue/PR state
  private _issueNumber: number | undefined;
  /** Set when an issues provider claimed `_issueNumber` from the branch name (#13744). */
  private _issueClaim: IssueClaimProvenance | undefined;
  private prNumber: number | undefined;
  private prUrl: string | undefined;
  private prState: import("../../shared/types/forge.js").NormalizedPRState | undefined;
  private prCiStatus: CIStatusState | undefined;
  private prTitle: string | undefined;
  private issueTitle: string | undefined;
  private _branchDerivedTitle: string | undefined;
  private _sourcePrNumber: number | undefined;
  private prLastUpdatedAt: number | undefined;
  private issueLastUpdatedAt: number | undefined;

  // Provider-agnostic forge linkage (populated alongside legacy fields).
  // Tri-state: `undefined` = PR service hasn't run yet (renderer preserves
  // its prior value), `null` = ran and found no link (clears renderer),
  // object = linked. Initial `undefined` avoids racing `pr-detected` state
  // the renderer holds from a prior session.
  private _linked: import("../../shared/types/plugin.js").PluginWorktreeLinked | null | undefined =
    undefined;

  // Polling state
  private pollingTimer: NodeJS.Timeout | null = null;
  private resumeTimer: NodeJS.Timeout | null = null;
  private _isRunning: boolean = false;
  private _isUpdating: boolean = false;
  // Whether this worktree may run git status and hold a watcher at all.
  // Withdrawn when the project is backgrounded (WorkspaceService.pause) or
  // nobody can see a window; an agent-active worktree keeps working through
  // either, via `statusWorkAllowed`.
  private statusPollingEnabled: boolean = true;
  // Whether scheduled *network* fetch and resource-command polling may run.
  // Held to the stricter "someone is looking" bar than status work: a fetch
  // nobody is waiting on can wait, and it costs a request rather than a stat.
  private backgroundPollingEnabled: boolean = true;
  // Consume change signals cheaply: longer watcher coalescing, and automatic
  // status passes admitted through the host's rate budget. Set while nobody is
  // looking. Never stops observation — only paces what we do about it.
  private attenuated: boolean = false;
  // Set when a pause tore down a recursive watcher, so resume can tell the
  // file browser its listings may have missed writes in the meantime.
  private recursiveLostToPause: boolean = false;
  // The resume catch-up still waiting for a poll-queue slot, if any. Rapid
  // background/foreground flips while the queue is busy reuse it rather than
  // stacking one pass per resume; it is released the moment the pass starts,
  // so a resume that overlaps a running pass still queues its own.
  private resumeCatchUpWaiting: object | null = null;
  // Sticky until a catch-up pass consumes it: a resume that lost recursive
  // coverage needs a forced pass even if the worktree is no longer elevated
  // by the time the queued request runs.
  private resumeCatchUpNeedsForce: boolean = false;
  private _hasInitialStatus: boolean = false;
  // The current streak of status reads that ended without an answer, and the
  // earliest an automatic pass may start again. Both clear on an answer.
  private _gitStatusUnanswered: GitStatusUnanswered | null = null;
  private statusDownloadGate: StatusDownloadGate = "open";
  // One per running status read, so closing the gate can stop the git of
  // whichever one holds the pass, and of any fresh read beside it.
  private readonly passAbandons = new Set<AbortController>();
  private statusUnansweredStreak = 0;
  private statusRetryNotBefore = 0;

  // File watcher state — owned by `watcherController`. The remaining fields
  // here are inputs to the controller's host interface (read by the watcher
  // but written by the monitor or its callers).
  private readonly watcherController: WatcherController;
  private gitWatchEnabled: boolean;
  // Per-view budget gate layered on top of `gitWatchEnabled`. When the
  // WorkspaceService LRU evicts this (background) worktree past the watcher
  // cap, it sets this false; the combined `gitWatchEnabled && gitWatchBudgetAllowed`
  // signal the watcher controller observes then stops the watcher and the
  // monitor falls back to adaptive polling. Always true for the focused
  // worktree (which is never counted against the cap).
  private gitWatchBudgetAllowed: boolean = true;
  private pendingDeletions = 0;
  // Second budget gate, for agent-active worktrees past WorkspaceService's
  // recursive cap: they keep a watcher but only on `.git/`. Never consulted
  // for the focused worktree, which has its own recursive entitlement.
  private recursiveWatchBudgetAllowed: boolean = true;
  private gitWatchDebounceMs: number;
  private lastGitStatusCompletedAt: number = 0;
  // Monotonic timestamp of the last recursive-watcher flush — a raw filesystem
  // write, independent of whether git status changed. Drives the file browser's
  // live refresh for writes into gitignored paths (#11330). Excluded from
  // snapshot dedup and carried through the store's side map like the
  // git-status-checked timestamp.
  private _workingTreeChangedAt: number = 0;
  /**
   * Directories the burst behind `_workingTreeChangedAt` touched, or `null`
   * when it could not be described. `undefined` until the first flush.
   */
  private _workingTreeChangedDirs: readonly string[] | null | undefined = undefined;
  /**
   * Monotonic timestamp of the last moment the worktree's path set may have
   * changed — a subset of `_workingTreeChangedAt`'s flushes plus git-internal
   * writes and watcher (re)arms. What the file-search cache invalidates on, so
   * in-place edits keep its index warm (#13595).
   */
  private _pathMembershipChangedAt: number = 0;
  // Stamped by the watcher's onTriggerUpdate hook before a forced refresh
  // fires. The stat pre-check compares against `lastStatBaselineAt` to know
  // whether an event arrived since the baseline was captured — if so, the
  // skip is invalid and we must run the full git check.
  private lastWatcherEventAt: number = 0;
  // Timer used to defer the initial `updateGitStatus` call for background
  // monitors so N monitors starting together don't fork git simultaneously.
  // Cleared by `clearTimers()` so `stop()` cancels the deferred poll.
  private initialStatusTimer: NodeJS.Timeout | null = null;
  private firstStatusTimer: NodeJS.Timeout | null = null;
  // The one index refresh a worktree this process created is owed (#16679),
  // held from `scheduleIndexRefresh` until its git may start. One that comes
  // due during a pause or a closed download gate stays owed, and
  // `scheduleNextPoll` re-arms it when status work runs again.
  private indexRefresh: IndexRefreshRequest | null = null;
  private indexRefreshScheduled = false;
  private indexRefreshTimer: NodeJS.Timeout | null = null;
  private indexRefreshQueued = false;

  // Extra state
  private _createdAt: number | undefined;
  private _lifecycleStatus: WorktreeLifecycleStatus | undefined;
  private _setupRun: WorktreeLifecycleStatus | undefined;
  private _setupStatus: WorktreeSetupStatus | undefined;
  // Accumulated per-phase teardown results. Lifecycle owned by
  // WorktreeLifecycleService.runLifecycleTeardown (cleared at run start, upserted
  // per phase) so a later phase no longer overwrites an earlier phase's outcome.
  private _lifecyclePhaseResults: WorktreeLifecyclePhaseResult[] = [];

  // Git operation state
  private _isDetached: boolean = false;
  private _head: string | undefined;
  private _repoState: import("../../shared/types/git.js").RepoState | undefined;

  // Previously emitted git state for change detection (avoid suppressing
  // detached↔branch transitions that don't touch file state).
  private _prevEmittedIsDetached: boolean = false;
  private _prevEmittedHead: string | undefined;
  private _prevEmittedRepoState: import("../../shared/types/git.js").RepoState | undefined;

  // Resource state
  private _resourceStatus:
    | import("../../shared/types/worktree.js").WorktreeResourceStatus
    | undefined;
  private _resourceConnectCommand: string | undefined;
  private _resourceProvider: string | undefined;
  private _hasResourceConfig: boolean = false;
  private _hasStatusCommand: boolean = false;
  private _hasPauseCommand: boolean = false;
  private _hasResumeCommand: boolean = false;
  private _hasTeardownCommand: boolean = false;
  private _hasProvisionCommand: boolean = false;
  // `undefined` until the host has checked, which is a different answer from
  // "checked, nothing waiting" — see `Worktree.lifecycleCommandsNeedApproval`.
  private _lifecycleCommandsNeedApproval: boolean | undefined;
  // Written by AttachmentService; the project's attachments as this worktree sees them.
  private _attachments: import("../../shared/types/worktree.js").WorktreeAttachment[] | undefined;
  private _worktreeMode: string = "local";
  private _worktreeEnvironmentLabel: string | undefined;
  // Bumped each time the worktree leaves a resource environment, so work
  // started for the old one can tell it no longer speaks for this worktree.
  private _resourceEnvironmentEpoch = 0;

  // Resource status auto-polling — owned by `resourcePollTimer`.
  private readonly resourcePollTimer: ResourcePollTimer;
  private resourcePollIntervalMs: number = 0; // 0 = disabled
  // True when a recipe / config supplied an explicit `statusInterval`. Guards
  // the focus-flip auto-adapt in the `isCurrent` setter so user values aren't
  // silently overwritten when they happen to equal a default constant.
  private resourcePollIntervalExplicit: boolean = false;

  // Background fetch scheduler — separate from the local-status poll so a
  // stuck remote can't poison local-status updates. Cadence flips based on
  // `_isCurrent`; rescheduling happens in the `isCurrent` setter.
  private readonly fetchScheduler: FetchScheduler;

  // Fetch freshness state — surfaced to the renderer via the snapshot so the
  // worktree card can show "Last fetched X ago", an in-flight pulse, and an
  // auth-failure affordance. `_lastFetchedAt` and `_fetchAuthFailed` are
  // pushed in via `setFetchState` from `WorkspaceService` (which receives
  // them on every coordinator round-trip and fans them out to siblings
  // sharing the commondir). `_remoteFetchUrl` is probed once at monitor
  // start; `_matchedForgeProviderId` is resolved from it against the relayed
  // provider-matcher table and re-resolved whenever the table changes.
  private _lastFetchedAt: number | null = null;
  private _fetchAuthFailed: boolean = false;
  private _fetchNetworkFailed: boolean = false;
  private _hasRemote: boolean | undefined;
  private _remoteFetchUrl: string | undefined;
  private _matchedForgeProviderId: string | null = null;

  // Poll queue concurrency
  private _pendingPollPromise: Promise<void> | null = null;
  private _pollAbortController: AbortController = new AbortController();

  // Tri-state on purpose: undefined means the containment boundary was unknown,
  // which must stay distinct from a confirmed-internal false.
  private _isExternal: boolean | undefined;

  // WSL routing state (Windows only)
  private _isWslPath: boolean = false;
  private _wslDistro: string | undefined;
  private _wslGitEligible: WslGitEligibility = "unprobed";
  private _wslGitOptIn: boolean = false;
  private _wslGitDismissed: boolean = false;
  private _wslPosixPath: string | undefined;

  // Components
  private pollingStrategy: AdaptivePollingStrategy;
  private noteReader: NoteFileReader;
  private pollQueue?: PQueue;
  /** Host-wide budget for automatic status passes while attenuated. */
  private readonly statusAdmission?: StatusAdmissionController;
  private readonly snapshotBuilder: SnapshotBuilder;
  private readonly statPrecheck: StatPrecheck;
  private readonly baseDivergence: BaseDivergence;
  private readonly gitStatusPass: GitStatusPass;

  // Test-only backdoors preserving pre-split field access onto the stat
  // baseline cache StatPrecheck now owns for real callers. Not private: the
  // only caller is a type-erased `(monitor as unknown as {...})` cast in
  // WorktreeMonitor.test.ts, which tsc's unused-private-member check can't
  // see — declaring these public keeps that check from flagging them dead.
  get lastStatBaselineAt(): number {
    return this.statPrecheck.baselineCapturedAt;
  }
  get statBaselineRevision(): number {
    return this.statPrecheck.baselineRevision;
  }
  set lastFullStatusAt(value: number) {
    this.statPrecheck.fullStatusCapturedAt = value;
  }

  constructor(
    worktree: Worktree,
    private config: WorktreeMonitorConfig,
    private callbacks: WorktreeMonitorCallbacks,
    private mainBranch: string,
    pollQueue?: PQueue,
    generation: number = 0,
    statusAdmission?: StatusAdmissionController,
    sharedBaseRefs?: SharedBaseRefResolver
  ) {
    this.statusAdmission = statusAdmission;
    this.id = worktree.id;
    this.generation = generation;
    this.path = worktree.path;
    this._name = worktree.name;
    this._branch = worktree.branch;
    this._branchDerivedTitle = worktree.branch
      ? deriveIssueTitleFromBranch(worktree.branch)
      : undefined;
    this._gitDir = worktree.gitDir;
    this._isCurrent = worktree.isCurrent;
    this._isMainWorktree = Boolean(worktree.isMainWorktree);
    this._isExternal = worktree.isExternal;
    this._isDetached = Boolean(worktree.isDetached);
    this._head = worktree.head;
    this.gitWatchEnabled = config.gitWatchEnabled ?? true;
    this.gitWatchDebounceMs = config.gitWatchDebounceMs ?? 100;
    this.pollQueue = pollQueue;

    this.pollingStrategy = new AdaptivePollingStrategy({
      baseInterval: config.basePollingInterval,
    });
    this.pollingStrategy.updateConfig(
      config.adaptiveBackoff,
      config.pollIntervalMax,
      config.circuitBreakerThreshold
    );

    this.noteReader = new NoteFileReader(worktree.path);

    // Each controller's host is a thin live-getter view onto monitor state.
    // Aliasing `this` keeps the getter syntax compact (object-literal
    // getters can't be arrow functions, and we need a fresh read on each
    // access).
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const monitor = this;
    const fetchHost: FetchSchedulerHost = {
      get isRunning() {
        return monitor._isRunning;
      },
      get pollingEnabled() {
        return monitor.backgroundPollingEnabled;
      },
      get isCurrent() {
        return monitor._isCurrent;
      },
      get hasInitialStatus() {
        return monitor._hasInitialStatus;
      },
      get hasFetchCallback() {
        return Boolean(monitor.callbacks.onScheduleFetch);
      },
      onExecuteFetch: (force: boolean, prune?: boolean, maxAgeMs?: number) => {
        const cb = monitor.callbacks.onScheduleFetch;
        if (!cb) return;
        return maxAgeMs === undefined
          ? cb(monitor.id, monitor._isCurrent, force, prune)
          : cb(monitor.id, monitor._isCurrent, force, prune, maxAgeMs);
      },
      onUpdate: () => monitor.emitUpdate(),
    };
    this.fetchScheduler = new FetchScheduler(fetchHost);

    const resourceHost: ResourcePollTimerHost = {
      get isRunning() {
        return monitor._isRunning;
      },
      get pollingEnabled() {
        return monitor.backgroundPollingEnabled;
      },
      get hasResourceConfig() {
        return monitor._hasResourceConfig;
      },
      get hasStatusCommand() {
        return monitor._hasStatusCommand;
      },
      get resourcePollIntervalMs() {
        return monitor.resourcePollIntervalMs;
      },
      get worktreeId() {
        return monitor.id;
      },
      onResourceStatusPoll: (worktreeId: string) =>
        monitor.callbacks.onResourceStatusPoll?.(worktreeId),
    };
    this.resourcePollTimer = new ResourcePollTimer(resourceHost);

    const watcherHost: WatcherControllerHost = {
      get isRunning() {
        return monitor._isRunning;
      },
      get isElevated() {
        return monitor._isCurrent || monitor._agentActive;
      },
      get recursiveAllowed() {
        return monitor._isCurrent || monitor.recursiveWatchBudgetAllowed;
      },
      get suspended() {
        return !monitor.statusWorkAllowed;
      },
      get gitWatchEnabled() {
        // Combined gate: the per-view watcher budget can suppress the watcher
        // for an evicted background worktree without touching the user/config
        // `gitWatchEnabled` flag. The controller observes only this single
        // signal, so budget enforcement stays transparent to it.
        return (
          monitor.gitWatchEnabled && monitor.gitWatchBudgetAllowed && monitor.pendingDeletions === 0
        );
      },
      get gitWatchDebounceMs() {
        return monitor.gitWatchDebounceMs;
      },
      get worktreeId() {
        return monitor.id;
      },
      get worktreePath() {
        return monitor.path;
      },
      get branch() {
        return monitor._branch;
      },
      get isUpdating() {
        return monitor._isUpdating;
      },
      get lastGitStatusCompletedAt() {
        return monitor.lastGitStatusCompletedAt;
      },
      onTriggerUpdate: () => {
        // A backgrounded worktree without an agent runs no status work; its
        // watcher is torn down on pause, so this only catches a straggling
        // flush. Resume's catch-up pass covers whatever it would have seen.
        if (!monitor.statusWorkAllowed) return;
        // Stamp the watcher event time before triggering so the stat
        // pre-check on the next timed poll knows to invalidate any baseline
        // captured before this event.
        monitor.lastWatcherEventAt = Date.now();
        monitor.pollingStrategy.recordStateChange();
        // GitStatusPass reflects a failure as mood=error and then rethrows;
        // detached, that rethrow would reach the host's exit-on-unhandled-
        // rejection guard. This path also drains requests parked with
        // `markPending()` (resume catch-up, heartbeat-gap recovery).
        //
        // Admission is a no-op while someone is looking — a save reaches the
        // sidebar without waiting behind anyone. While attenuated it bounds
        // how fast N worktrees under agent writes may fork git, coalescing to
        // one pending pass each rather than dropping any.
        const run = () => void monitor.updateGitStatus(true).catch(() => {});
        if (monitor.statusAdmission) {
          monitor.statusAdmission.request(monitor.id, run);
        } else {
          run();
        }
      },
      onInotifyLimitReached: (worktreeId: string, limit: InotifyLimit) =>
        monitor.callbacks.onInotifyLimitReached?.(worktreeId, limit),
      onEmfileLimitReached: (worktreeId: string) =>
        monitor.callbacks.onEmfileLimitReached?.(worktreeId),
      onWatcherRecovered: () => monitor.callbacks.onWatcherRecovered?.(monitor.id),
      onGitConfigChanged: () => monitor.callbacks.onGitConfigChanged?.(monitor.id),
      onWorktreeFilesChanged: (affectedDirs, pathMembershipChanged) =>
        monitor.handleWorktreeFilesChanged(affectedDirs, pathMembershipChanged),
      onPathMembershipChanged: () => monitor.handlePathMembershipChanged(),
      onWatchExclusionsChanged: () => monitor.handleWatchExclusionsChanged(),
    };
    this.watcherController = new WatcherController(watcherHost);

    const snapshotHost: SnapshotBuilderHost = {
      get id() {
        return monitor.id;
      },
      get generation() {
        return monitor.generation;
      },
      get path() {
        return monitor.path;
      },
      get name() {
        return monitor._name;
      },
      get branch() {
        return monitor._branch;
      },
      get isCurrent() {
        return monitor._isCurrent;
      },
      get isMainWorktree() {
        return monitor._isMainWorktree;
      },
      get gitDir() {
        return monitor._gitDir;
      },
      get summary() {
        return monitor.summary;
      },
      get modifiedCount() {
        return monitor.gitStatusPass.modifiedCount;
      },
      get mood() {
        return monitor.mood;
      },
      get lastActivityTimestamp() {
        return monitor.gitStatusPass.lastActivityTimestamp;
      },
      get createdAt() {
        return monitor._createdAt;
      },
      get aiNote() {
        return monitor.gitStatusPass.aiNote;
      },
      get aiNoteTimestamp() {
        return monitor.gitStatusPass.aiNoteTimestamp;
      },
      get issueNumber() {
        return monitor._issueNumber;
      },
      get issueClaim() {
        return monitor._issueClaim;
      },
      get prNumber() {
        return monitor.prNumber;
      },
      get prUrl() {
        return monitor.prUrl;
      },
      get prState() {
        return monitor.prState;
      },
      get prCiStatus() {
        return monitor.prCiStatus;
      },
      get prTitle() {
        return monitor.prTitle;
      },
      get issueTitle() {
        return monitor.issueTitle;
      },
      get branchDerivedTitle() {
        return monitor._branchDerivedTitle;
      },
      get sourcePrNumber() {
        return monitor._sourcePrNumber;
      },
      get prLastUpdatedAt() {
        return monitor.prLastUpdatedAt;
      },
      get issueLastUpdatedAt() {
        return monitor.issueLastUpdatedAt;
      },
      get worktreeChanges() {
        return monitor.worktreeChanges;
      },
      get lifecycleStatus() {
        return monitor._lifecycleStatus;
      },
      get setupRun() {
        return monitor._setupRun;
      },
      get setupStatus() {
        return monitor._setupStatus;
      },
      get lifecyclePhaseResults() {
        return monitor._lifecyclePhaseResults;
      },
      get resourceStatus() {
        return monitor._resourceStatus;
      },
      get resourceConnectCommand() {
        return monitor._resourceConnectCommand;
      },
      get resourceProvider() {
        return monitor._resourceProvider;
      },
      get hasResourceConfig() {
        return monitor._hasResourceConfig;
      },
      get hasStatusCommand() {
        return monitor._hasStatusCommand;
      },
      get hasPauseCommand() {
        return monitor._hasPauseCommand;
      },
      get hasResumeCommand() {
        return monitor._hasResumeCommand;
      },
      get hasTeardownCommand() {
        return monitor._hasTeardownCommand;
      },
      get hasProvisionCommand() {
        return monitor._hasProvisionCommand;
      },
      get lifecycleCommandsNeedApproval() {
        return monitor._lifecycleCommandsNeedApproval;
      },
      get attachments() {
        return monitor._attachments;
      },
      get worktreeMode() {
        return monitor._worktreeMode;
      },
      get worktreeEnvironmentLabel() {
        return monitor._worktreeEnvironmentLabel;
      },
      get hasPlanFile() {
        return monitor.gitStatusPass.hasPlanFile;
      },
      get planFilePath() {
        return monitor.gitStatusPass.planFilePath;
      },
      get aheadCount() {
        return monitor.gitStatusPass.aheadCount;
      },
      get behindCount() {
        return monitor.gitStatusPass.behindCount;
      },
      get upstreamRef() {
        return monitor.gitStatusPass.upstreamRef;
      },
      get upstreamHeadSha() {
        return monitor.gitStatusPass.upstreamHeadSha;
      },
      get baseBranchName() {
        return monitor.gitStatusPass.baseBranchName;
      },
      get baseAheadCount() {
        return monitor.gitStatusPass.baseAheadCount;
      },
      get baseBehindCount() {
        return monitor.gitStatusPass.baseBehindCount;
      },
      get baseCompareRef() {
        return monitor.gitStatusPass.baseCompareRef;
      },
      get baseMatchesUpstream() {
        return monitor.gitStatusPass.baseMatchesUpstream;
      },
      get lastFetchedAt() {
        return monitor._lastFetchedAt;
      },
      get lastGitStatusCheckedAt() {
        return monitor.lastGitStatusCompletedAt;
      },
      get workingTreeChangedAt() {
        return monitor._workingTreeChangedAt;
      },
      get workingTreeChangedDirs() {
        return monitor._workingTreeChangedDirs;
      },
      get pathMembershipChangedAt() {
        return monitor._pathMembershipChangedAt;
      },
      get fetchAuthFailed() {
        return monitor._fetchAuthFailed;
      },
      get fetchNetworkFailed() {
        return monitor._fetchNetworkFailed;
      },
      get gitStatusUnanswered() {
        return monitor._gitStatusUnanswered;
      },
      get gitStatusWaitingForDownload() {
        return monitor.statusDownloadGate === "held";
      },
      get watchExclusions() {
        return monitor.watcherController.watchExclusions;
      },
      get hasRemote() {
        return monitor._hasRemote;
      },
      get isFetchInFlight() {
        return monitor.fetchScheduler.isFetchInFlight;
      },
      get matchedForgeProviderId() {
        return monitor._matchedForgeProviderId;
      },
      get isExternal() {
        return monitor._isExternal;
      },
      get isWslPath() {
        return monitor._isWslPath;
      },
      get wslDistro() {
        return monitor._wslDistro;
      },
      get wslPosixPath() {
        return monitor._wslPosixPath;
      },
      get wslGitEligible() {
        return monitor._wslGitEligible;
      },
      get wslGitOptIn() {
        return monitor._wslGitOptIn;
      },
      get wslGitDismissed() {
        return monitor._wslGitDismissed;
      },
      get linked() {
        return monitor._linked;
      },
      get repoState() {
        return monitor._repoState;
      },
      get isDetached() {
        return monitor._isDetached;
      },
      get head() {
        return monitor._head;
      },
    };
    this.snapshotBuilder = new SnapshotBuilder(snapshotHost);

    const statPrecheckHost: StatPrecheckHost = {
      get abortSignal() {
        return monitor._pollAbortController.signal;
      },
      get branch() {
        return monitor._branch;
      },
      get lastWatcherEventAt() {
        return monitor.lastWatcherEventAt;
      },
      // Read lazily: BaseDivergence is built after the pre-check it depends on.
      get upstreamRef() {
        return monitor.baseDivergence?.upstreamRef ?? null;
      },
    };
    this.statPrecheck = new StatPrecheck(statPrecheckHost);

    const baseDivergenceHost: BaseDivergenceHost = {
      get branch() {
        return monitor._branch;
      },
      get isMainWorktree() {
        return monitor._isMainWorktree;
      },
      get mainBranch() {
        return monitor.mainBranch;
      },
      get linkedPrBaseRef() {
        return monitor._linked?.pr?.baseRef;
      },
      get path() {
        return monitor.path;
      },
      get wslInvocation() {
        return monitor.wslInvocation;
      },
      get abortSignal() {
        return monitor._pollAbortController.signal;
      },
    };
    this.baseDivergence = new BaseDivergence(baseDivergenceHost, this.statPrecheck, sharedBaseRefs);

    const gitStatusPassHost: GitStatusPassHost = {
      get id() {
        return monitor.id;
      },
      get path() {
        return monitor.path;
      },
      get name() {
        return monitor._name;
      },
      get mainBranch() {
        return monitor.mainBranch;
      },
      get isCurrent() {
        return monitor._isCurrent;
      },
      get isRunning() {
        return monitor._isRunning;
      },
      get basePollingInterval() {
        return monitor.config.basePollingInterval;
      },
      get wslInvocation() {
        return monitor.wslInvocation;
      },
      get abortSignal() {
        return monitor._pollAbortController.signal;
      },
      get prevEmittedIsDetached() {
        return monitor._prevEmittedIsDetached;
      },
      get prevEmittedHead() {
        return monitor._prevEmittedHead;
      },
      get prevEmittedRepoState() {
        return monitor._prevEmittedRepoState;
      },
      get hasInitialStatus() {
        return monitor._hasInitialStatus;
      },
      set hasInitialStatus(value: boolean) {
        monitor._hasInitialStatus = value;
      },
      get repoState() {
        return monitor._repoState;
      },
      set repoState(value) {
        monitor._repoState = value;
      },
      get lastGitStatusCompletedAt() {
        return monitor.lastGitStatusCompletedAt;
      },
      set lastGitStatusCompletedAt(value: number) {
        monitor.lastGitStatusCompletedAt = value;
      },
      get isUpdating() {
        return monitor._isUpdating;
      },
      set isUpdating(value: boolean) {
        monitor._isUpdating = value;
      },
      get branch() {
        return monitor._branch;
      },
      set branch(value: string | undefined) {
        monitor._branch = value;
      },
      get issueNumber() {
        return monitor._issueNumber;
      },
      set issueNumber(value: number | undefined) {
        monitor._issueNumber = value;
        monitor._issueClaim = undefined;
      },
      setClaimedIssue(claim: ClaimedIssue) {
        monitor.setClaimedIssue(claim);
      },
      get branchDerivedTitle() {
        return monitor._branchDerivedTitle;
      },
      set branchDerivedTitle(value: string | undefined) {
        monitor._branchDerivedTitle = value;
      },
      get issueTitle() {
        return monitor.issueTitle;
      },
      set issueTitle(value: string | undefined) {
        monitor.issueTitle = value;
      },
      get isDetached() {
        return monitor._isDetached;
      },
      set isDetached(value: boolean) {
        monitor._isDetached = value;
      },
      get head() {
        return monitor._head;
      },
      set head(value: string | undefined) {
        monitor._head = value;
      },
      get mood() {
        return monitor.mood;
      },
      set mood(value: WorktreeMood) {
        monitor.mood = value;
      },
      get summary() {
        return monitor.summary;
      },
      set summary(value: string | undefined) {
        monitor.summary = value;
      },
      get worktreeChanges() {
        return monitor.worktreeChanges;
      },
      set worktreeChanges(value: WorktreeChanges | null) {
        monitor.worktreeChanges = value;
      },
      onStatusUnanswered: (reason: GitStatusUnansweredReason) =>
        monitor.recordStatusUnanswered(reason),
      onStatusAnswered: () => monitor.clearStatusUnanswered(),
      clearPRInfo: () => monitor.clearPRInfo(),
      clearLinked: () => monitor.clearLinked(),
      onBranchChanged: (branch: string) => monitor.callbacks.onBranchChanged?.(monitor.id, branch),
      onRemoved: () => monitor.callbacks.onRemoved?.(monitor.id),
      stop: () => monitor.stop(),
      emitUpdate: () => monitor.emitUpdate(),
    };
    this.gitStatusPass = new GitStatusPass(
      gitStatusPassHost,
      this.statPrecheck,
      this.baseDivergence,
      this.watcherController,
      this.pollingStrategy,
      this.noteReader
    );

    this._isWslPath = Boolean(worktree.isWslPath);
    this._wslDistro = worktree.wslDistro;
    this._wslPosixPath = worktree.wslPosixPath;
    this._wslGitEligible = worktree.wslGitEligible ?? "unprobed";
    this._wslGitOptIn = Boolean(worktree.wslGitOptIn);
    this._wslGitDismissed = Boolean(worktree.wslGitDismissed);
  }

  /**
   * Build the WSL invocation passed to `createWslHardenedGit` /
   * `getWorktreeChangesWithStats({ wsl })`. Returns `undefined` when this
   * worktree should keep using the native git path: not on Windows, not a
   * WSL path, ineligible distro (not the default), or user hasn't opted in.
   */
  private get wslInvocation(): WslGitInvocation | undefined {
    if (process.platform !== "win32") return undefined;
    if (!this._isWslPath || this._wslGitEligible !== "eligible" || !this._wslGitOptIn)
      return undefined;
    if (!this._wslDistro || !this._wslPosixPath) return undefined;
    return {
      distro: this._wslDistro,
      uncPath: this.path,
      posixPath: this._wslPosixPath,
    };
  }

  /**
   * Update the WSL opt-in / dismissed state at runtime (called by the
   * workspace-host message handler). Re-emits a snapshot so the renderer's
   * banner state stays in sync.
   */
  setWslOptIn(enabled: boolean, dismissed: boolean): void {
    let changed = false;
    if (this._wslGitOptIn !== enabled) {
      this._wslGitOptIn = enabled;
      changed = true;
    }
    if (this._wslGitDismissed !== dismissed) {
      this._wslGitDismissed = dismissed;
      changed = true;
    }
    if (changed && this._hasInitialStatus) {
      this.emitUpdate();
    }
  }

  /**
   * Update the WSL git eligibility at runtime. Called by `WorkspaceService`
   * when the WSL default distro changes (background poll) or the user triggers
   * a re-probe. Re-emits a snapshot so the renderer banner reflects the new
   * state. Safe to flip while running: `createWslHardenedGit` is built per
   * invocation from the `wslInvocation` getter, so the next poll/fetch picks up
   * the routing change without swapping a stored git instance.
   */
  setWslEligible(eligibility: WslGitEligibility): void {
    if (this._wslGitEligible === eligibility) return;
    this._wslGitEligible = eligibility;
    if (this._hasInitialStatus) {
      this.emitUpdate();
    }
  }

  /** WSL routing inputs, read by `WorkspaceService` to recompute eligibility. */
  get isWslPath(): boolean {
    return this._isWslPath;
  }

  get wslDistro(): string | undefined {
    return this._wslDistro;
  }

  /**
   * Push the latest fetch outcome from `WorkspaceService` (sourced from the
   * coordinator's per-commondir state). `null` for `lastFetchedAt` means no
   * successful fetch has landed yet for this repo. Re-emits a snapshot when
   * either field actually changes so the renderer's tooltip/auth affordance
   * stay in sync without waiting for the next status poll.
   */
  setFetchState(
    lastFetchedAt: number | null,
    authFailed: boolean,
    networkFailed: boolean = false,
    hasRemote?: boolean
  ): void {
    // Guard against ghost emits after stop(): the coordinator's fan-out call
    // may resolve after the monitor has been torn down (project switch,
    // worktree removal). Without this check, an emit would re-add a removed
    // worktree to the renderer's store via worktree-update.
    if (!this._isRunning) return;
    let changed = false;
    if (this._lastFetchedAt !== lastFetchedAt) {
      this._lastFetchedAt = lastFetchedAt;
      changed = true;
    }
    if (this._fetchAuthFailed !== authFailed) {
      this._fetchAuthFailed = authFailed;
      changed = true;
    }
    if (this._fetchNetworkFailed !== networkFailed) {
      this._fetchNetworkFailed = networkFailed;
      changed = true;
    }
    // Unknown leaves the last known answer standing: a call that did not read
    // the remotes says nothing about whether they changed.
    if (hasRemote !== undefined && this._hasRemote !== hasRemote) {
      this._hasRemote = hasRemote;
      changed = true;
    }
    if (changed && this._hasInitialStatus) {
      this.emitUpdate();
    }
  }

  /**
   * Origin fetch URL probed once at monitor start by `WorkspaceService`.
   * Remembered so the matched provider id can be re-resolved without
   * re-probing git when the provider-matcher table changes.
   */
  get remoteFetchUrl(): string | undefined {
    return this._remoteFetchUrl;
  }

  setRemoteFetchUrl(url: string | undefined): void {
    if (!this._isRunning) return;
    this._remoteFetchUrl = url;
  }

  /**
   * Remote the base-branch divergence last compared against, or `null` when it
   * used a local ref (or hasn't run yet). Read by `WorkspaceService` so the
   * background fetch refreshes the remote this worktree actually measures
   * itself against instead of assuming `origin` (#11747).
   */
  get baseRemote(): string | null {
    return this.baseDivergence.baseRemote;
  }

  /** Remotes this repo has, as of the divergence pass's last resolution. */
  get availableRemotes(): readonly string[] {
    return this.baseDivergence.availableRemotes;
  }

  /**
   * Resolved when `ForgeRemoteDetector` matches the origin URL against the
   * relayed provider-matcher table — at monitor start and again on every
   * table change. Gates forge affordances ("Sign in to refresh", PR badge) —
   * unmatched remotes silently hide them even when an auth failure is
   * recorded.
   *
   * Guarded against post-stop emits: `ForgeRemoteDetector.probeMonitor` is a
   * fire-and-forget async call that may resolve after the monitor is torn down (e.g.
   * worktree removal, project switch). Without this check the late resolution
   * would emit a `worktree-update` after `worktree-removed`, re-adding a
   * ghost card to the renderer.
   */
  setMatchedForgeProviderId(value: string | null): void {
    if (!this._isRunning) return;
    if (this._matchedForgeProviderId === value) return;
    this._matchedForgeProviderId = value;
    if (this._hasInitialStatus) {
      this.emitUpdate();
    }
  }

  get name(): string {
    return this._name;
  }

  set name(value: string) {
    this._name = value;
  }

  get branch(): string | undefined {
    return this._branch;
  }

  set branch(value: string | undefined) {
    this._branch = value;
    this._branchDerivedTitle = value ? deriveIssueTitleFromBranch(value) : undefined;
  }

  get isCurrent(): boolean {
    return this._isCurrent;
  }

  set isCurrent(value: boolean) {
    const changed = this._isCurrent !== value;
    this._isCurrent = value;
    if (changed && this._hasResourceConfig && this._hasStatusCommand && this._isRunning) {
      // Only adapt if no explicit statusInterval was configured. Pre-PR this
      // was a value-equality check against the default constants; that
      // collided with explicit user values that happened to match a default
      // (e.g. `statusInterval: 300` matching the new 300s background default).
      if (!this.resourcePollIntervalExplicit) {
        this.resourcePollIntervalMs = value
          ? RESOURCE_POLL_DEFAULT_ACTIVE_MS
          : RESOURCE_POLL_DEFAULT_BACKGROUND_MS;
        this.clearResourcePollTimer();
        this.scheduleResourcePoll();
      }
    }
    // Re-tier the watcher granularity on focus change. Upgrades fire
    // immediately so the focused worktree gets the recursive watcher right
    // away; downgrades settle behind a short delay inside the controller to
    // absorb rapid focus toggles. Only re-derive poll cadence when the
    // controller actually rotated synchronously. Elevation combines focus
    // with agent activity, so losing focus while an agent works is a no-op.
    if (changed && this._isRunning && this.gitWatchEnabled) {
      const rotatedImmediately = this.watcherController.handleElevationChange(this.isElevated);
      if (rotatedImmediately && this.pollingTimer) {
        clearTimeout(this.pollingTimer);
        this.pollingTimer = null;
        this.scheduleNextPoll();
      }
    }
    // Focus gain resets the idle backoff: the user is looking at this
    // worktree now and expects the base cadence, even if the background
    // tier had backed off after a quiet stretch.
    if (changed && value && this._isRunning) {
      this.pollingStrategy.recordStateChange();
    }
    // Fetch cadence flips between focused (~30-45s) and background (5-10min)
    // based on `isCurrent`. Reschedule from the new tier the moment focus
    // changes so the user sees fresh counts shortly after switching to a
    // worktree that hadn't been actively fetched.
    if (changed && this._isRunning) {
      this.fetchScheduler.reschedule(true);
    }
  }

  get isElevated(): boolean {
    return this._isCurrent || this._agentActive;
  }

  get agentActive(): boolean {
    return this._agentActive;
  }

  /**
   * Marks whether an agent is actively producing work in this worktree.
   * Elevation (focus OR agent activity) drives watcher granularity, so a
   * background worktree with a working agent streams working-tree changes
   * like the focused one. Both edges also force a status refresh: on start
   * so the card baselines right away, on stop so the agent's final state
   * lands without waiting for a poll.
   */
  set agentActive(value: boolean) {
    const changed = this._agentActive !== value;
    this._agentActive = value;
    if (!changed || !this._isRunning) {
      return;
    }
    if (!value && !this.statusPollingEnabled) {
      // The agent finished while the project is backgrounded: this worktree
      // is now as idle as its neighbours, so it lets go of its watcher and
      // poll loop the same way. Its final state lands with resume's catch-up.
      this.suspendStatusWork();
      return;
    }
    if (this.gitWatchEnabled) {
      const rotatedImmediately = this.watcherController.handleElevationChange(this.isElevated);
      if (rotatedImmediately && this.pollingTimer) {
        clearTimeout(this.pollingTimer);
        this.pollingTimer = null;
        this.scheduleNextPoll();
      }
    }
    if (value) {
      // Agent work incoming — reset the idle backoff so the poll fallback
      // returns to base cadence, mirroring the focus-gain path.
      this.pollingStrategy.recordStateChange();
      // On a backgrounded project the poll loop was stopped; an agent that
      // starts here needs it back. No-op when a timer is already armed.
      this.scheduleNextPoll();
      this.reportWritesMissedWhilePaused();
      // Agent work can lift a suspend that cleared the first-status recovery,
      // and the refresh below may not land a status either.
      this.rearmFirstStatusRecovery(this._pollAbortController);
    }
    if (this._hasInitialStatus) {
      this.triggerRefreshIfUpdating();
    }
  }

  /**
   * Status work (watcher-driven refreshes and the timed poll) runs while this
   * worktree's project is in the foreground of a window someone could look at.
   * When that does not hold it continues only for a worktree an agent is
   * working in — that worktree's freshness is the product's core loop.
   */
  private get statusWorkAllowed(): boolean {
    return this.statusPollingEnabled || this._agentActive;
  }

  get isMainWorktree(): boolean {
    return this._isMainWorktree;
  }

  set isMainWorktree(value: boolean) {
    this._isMainWorktree = value;
  }

  get isExternal(): boolean | undefined {
    return this._isExternal;
  }

  set isExternal(value: boolean | undefined) {
    this._isExternal = value;
  }

  get isRunning(): boolean {
    return this._isRunning;
  }

  get hasInitialStatus(): boolean {
    return this._hasInitialStatus;
  }

  get issueNumber(): number | undefined {
    return this._issueNumber;
  }

  get issueClaim(): IssueClaimProvenance | undefined {
    return this._issueClaim;
  }

  get createdAt(): number | undefined {
    return this._createdAt;
  }

  get lifecycleStatus(): WorktreeLifecycleStatus | undefined {
    return this._lifecycleStatus;
  }

  get setupRun(): WorktreeLifecycleStatus | undefined {
    return this._setupRun;
  }

  get setupStatus(): WorktreeSetupStatus | undefined {
    return this._setupStatus;
  }

  get hasWatcher(): boolean {
    return this.watcherController.hasWatcher;
  }

  /** True only once the watcher's async arm resolved — see WatcherController.watcherArmed. */
  get hasArmedWatcher(): boolean {
    return this.watcherController.watcherArmed;
  }

  /** A code-forge number (or none): drops any branch claim with the old number. */
  setIssueNumber(issueNumber: number | undefined): void {
    this._issueNumber = issueNumber;
    this._issueClaim = undefined;
  }

  /** An issues provider's branch-claimed issue (#13744). */
  setClaimedIssue(claim: ClaimedIssue, issueId?: string): void {
    this._issueNumber = claim.number;
    this._issueClaim = {
      issueProviderId: claim.issueProviderId,
      issueKey: claim.issueKey,
      ...(issueId ? { issueId } : {}),
    };
  }

  setIssueTitle(title: string | undefined): void {
    this.issueTitle = title;
  }

  setIssueLastUpdatedAt(ms: number | undefined): void {
    this.issueLastUpdatedAt = ms;
  }

  setPRLastUpdatedAt(ms: number | undefined): void {
    this.prLastUpdatedAt = ms;
  }

  setPRTitle(title: string | undefined): void {
    this.prTitle = title;
  }

  setPRInfo(info: {
    prNumber?: number;
    prUrl?: string;
    prState?: import("../../shared/types/forge.js").NormalizedPRState;
    prCiStatus?: CIStatusState;
    prTitle?: string;
    issueTitle?: string;
    prLastUpdatedAt?: number;
    issueLastUpdatedAt?: number;
  }): void {
    this.prNumber = info.prNumber;
    this.prUrl = info.prUrl;
    this.prState = info.prState;
    // Full-replace semantics for prCiStatus: each PR detection carries the
    // current rollup state (or undefined when checks are absent), so we must
    // overwrite stale values rather than only updating when defined.
    this.prCiStatus = info.prCiStatus;
    if (info.prTitle !== undefined) this.prTitle = info.prTitle;
    if (info.issueTitle !== undefined) this.issueTitle = info.issueTitle;
    if (info.prLastUpdatedAt !== undefined) this.prLastUpdatedAt = info.prLastUpdatedAt;
    if (info.issueLastUpdatedAt !== undefined) this.issueLastUpdatedAt = info.issueLastUpdatedAt;
  }

  clearPRInfo(): void {
    this.prNumber = undefined;
    this.prUrl = undefined;
    this.prState = undefined;
    this.prCiStatus = undefined;
    this.prTitle = undefined;
    this.prLastUpdatedAt = undefined;
    // Drop the PR-originated discriminator too (#8888): clearing PR info means
    // the branch no longer maps to its source PR (branch rename, or detection
    // found no PR), so the inverted PR-title headline must not linger with a
    // stale number and no title.
    this._sourcePrNumber = undefined;
  }

  setLinked(linked: import("../../shared/types/plugin.js").PluginWorktreeLinked | null): void {
    this._linked = linked;
  }

  /**
   * Mark this worktree as PR-originated by recording the source PR number (#8888).
   * Set once at creation time from the PR-dropdown flow; immutable thereafter.
   * Drives the inverted PR-title-as-headline display in the worktree card.
   */
  setSourcePrNumber(prNumber: number | undefined): void {
    this._sourcePrNumber = prNumber;
  }

  /**
   * Update the repository's main/integration branch — the base-branch
   * divergence fallback used when this worktree has no linked PR. Called by
   * `syncMonitors` so existing monitors track a main-worktree branch switch.
   */
  setMainBranch(branch: string): void {
    this.mainBranch = branch;
  }

  clearLinked(): void {
    this._linked = null;
  }

  setCreatedAt(ms: number | undefined): void {
    this._createdAt = ms;
  }

  setLifecycleStatus(status: WorktreeLifecycleStatus | undefined): void {
    this._lifecycleStatus = status;
    if (
      status?.phase === "setup" &&
      (status.state === "success" || status.state === "failed" || status.state === "timed-out")
    ) {
      this._setupRun = status;
    }
  }

  /**
   * Record how far post-create initialization has got. `error` is truncated
   * here rather than at the call sites: this value rides every snapshot and
   * reaches model context, so the bound has to hold no matter who writes it.
   */
  setSetupStatus(status: WorktreeSetupStatus | undefined): void {
    if (!status) {
      this._setupStatus = undefined;
      return;
    }
    // Clone results are written once, during `copy-config`, and every later
    // writer (submodules, the setup script, plugin steps, a retry) builds a
    // fresh status without them. Carried here so no writer has to know.
    const clones = status.clones ?? this._setupStatus?.clones;
    this._setupStatus = {
      ...status,
      ...(clones
        ? {
            clones: clones.map((clone) =>
              clone.reason !== undefined
                ? { ...clone, reason: clone.reason.slice(0, WORKTREE_SETUP_ERROR_MAX_LENGTH) }
                : { ...clone }
            ),
          }
        : {}),
      ...(status.error !== undefined
        ? { error: status.error.slice(0, WORKTREE_SETUP_ERROR_MAX_LENGTH) }
        : {}),
      ...(status.pluginSteps
        ? {
            pluginSteps: status.pluginSteps.map((step) =>
              step.error !== undefined
                ? { ...step, error: step.error.slice(0, WORKTREE_SETUP_ERROR_MAX_LENGTH) }
                : { ...step }
            ),
          }
        : {}),
    };
  }

  get lifecyclePhaseResults(): readonly WorktreeLifecyclePhaseResult[] {
    return this._lifecyclePhaseResults;
  }

  /** Reset the per-phase accumulator. Called at the start of a teardown run. */
  clearLifecyclePhaseResults(): void {
    this._lifecyclePhaseResults = [];
  }

  /**
   * Record a settled phase result. Upserts by `phase` so a re-entered phase
   * replaces its prior entry rather than duplicating, while distinct phases
   * (resource-teardown then teardown) both accumulate.
   */
  recordLifecyclePhaseResult(result: WorktreeLifecyclePhaseResult): void {
    const idx = this._lifecyclePhaseResults.findIndex((r) => r.phase === result.phase);
    if (idx >= 0) {
      this._lifecyclePhaseResults[idx] = result;
    } else {
      this._lifecyclePhaseResults.push(result);
    }
  }

  get resourceStatus():
    | import("../../shared/types/worktree.js").WorktreeResourceStatus
    | undefined {
    return this._resourceStatus;
  }

  setResourceStatus(
    status: import("../../shared/types/worktree.js").WorktreeResourceStatus | undefined
  ): void {
    this._resourceStatus = status;
  }

  get resourceConnectCommand(): string | undefined {
    return this._resourceConnectCommand;
  }

  get lifecycleCommandsNeedApproval(): boolean | undefined {
    return this._lifecycleCommandsNeedApproval;
  }

  setLifecycleCommandsNeedApproval(needsApproval: boolean): void {
    this._lifecycleCommandsNeedApproval = needsApproval;
  }

  get attachments(): import("../../shared/types/worktree.js").WorktreeAttachment[] | undefined {
    return this._attachments;
  }

  setAttachments(
    attachments: import("../../shared/types/worktree.js").WorktreeAttachment[] | undefined
  ): void {
    this._attachments = attachments;
  }

  setResourceConnectCommand(cmd: string | undefined): void {
    this._resourceConnectCommand = cmd;
  }

  get resourceProvider(): string | undefined {
    return this._resourceProvider;
  }

  setResourceProvider(provider: string | undefined): void {
    this._resourceProvider = provider;
  }

  get hasResourceConfig(): boolean {
    return this._hasResourceConfig;
  }

  setHasResourceConfig(has: boolean): void {
    this._hasResourceConfig = has;
    if (has && this._hasStatusCommand && this._isRunning) {
      if (this.resourcePollIntervalMs === 0) {
        this.applyDefaultResourcePollInterval();
      }
      this.scheduleResourcePoll();
    } else if (!has) {
      this.clearResourcePollTimer();
    }
  }

  get hasStatusCommand(): boolean {
    return this._hasStatusCommand;
  }

  get hasPauseCommand(): boolean {
    return this._hasPauseCommand;
  }

  setHasPauseCommand(has: boolean): void {
    this._hasPauseCommand = has;
  }

  get hasResumeCommand(): boolean {
    return this._hasResumeCommand;
  }

  setHasResumeCommand(has: boolean): void {
    this._hasResumeCommand = has;
  }

  get hasTeardownCommand(): boolean {
    return this._hasTeardownCommand;
  }

  setHasTeardownCommand(has: boolean): void {
    this._hasTeardownCommand = has;
  }

  get hasProvisionCommand(): boolean {
    return this._hasProvisionCommand;
  }

  setHasProvisionCommand(has: boolean): void {
    this._hasProvisionCommand = has;
  }

  setHasStatusCommand(has: boolean): void {
    this._hasStatusCommand = has;
    if (has && this._hasResourceConfig && this._isRunning) {
      // If no explicit interval was set, apply default based on isCurrent
      if (this.resourcePollIntervalMs === 0) {
        this.applyDefaultResourcePollInterval();
      }
      this.scheduleResourcePoll();
    } else if (!has) {
      this.clearResourcePollTimer();
    }
  }

  /**
   * Set the resource status polling interval in milliseconds.
   * 0 disables auto-polling. Reads from config.json `statusInterval` (seconds).
   */
  setResourcePollInterval(ms: number): void {
    this.resourcePollIntervalMs = ms;
    this.resourcePollIntervalExplicit = true;
    this.clearResourcePollTimer();
    if (ms > 0 && this._hasResourceConfig && this._isRunning) {
      this.scheduleResourcePoll();
    }
  }

  private applyDefaultResourcePollInterval(): void {
    if (this.resourcePollIntervalMs === 0) {
      this.resourcePollIntervalMs = this._isCurrent
        ? RESOURCE_POLL_DEFAULT_ACTIVE_MS
        : RESOURCE_POLL_DEFAULT_BACKGROUND_MS;
    }
  }

  private scheduleResourcePoll(): void {
    this.resourcePollTimer.schedule();
  }

  private clearResourcePollTimer(): void {
    this.resourcePollTimer.clear();
  }

  get worktreeMode(): string {
    return this._worktreeMode;
  }

  setWorktreeMode(mode: string): void {
    this._worktreeMode = mode;
  }

  get worktreeEnvironmentLabel(): string | undefined {
    return this._worktreeEnvironmentLabel;
  }

  setWorktreeEnvironmentLabel(label: string | undefined): void {
    this._worktreeEnvironmentLabel = label;
  }

  get resourceEnvironmentEpoch(): number {
    return this._resourceEnvironmentEpoch;
  }

  /**
   * Forget what was observed of, and configured for, the resource environment
   * this worktree is leaving: its status, endpoint and ssh target, connect
   * command, provider, commands, poll cadence and any resource phase on show.
   * The next environment's config puts back its own; its status stays unknown
   * until it reports.
   *
   * `hasResourceConfig` survives because the environment switcher hangs off
   * it: a worktree moved to Local, where nothing resolves, must still be able
   * to move back.
   */
  leaveResourceEnvironment(): void {
    this._resourceEnvironmentEpoch++;
    this._resourceStatus = undefined;
    this._resourceConnectCommand = undefined;
    this._resourceProvider = undefined;
    this._hasStatusCommand = false;
    this._hasPauseCommand = false;
    this._hasResumeCommand = false;
    this._hasTeardownCommand = false;
    this._hasProvisionCommand = false;
    this.resourcePollIntervalMs = 0;
    this.resourcePollIntervalExplicit = false;
    this.clearResourcePollTimer();
    if (this._lifecycleStatus?.phase.startsWith("resource-")) {
      this._lifecycleStatus = undefined;
    }
  }

  setMood(mood: WorktreeMood): void {
    this.mood = mood;
  }

  setSummary(summary: string | undefined): void {
    this.summary = summary;
  }

  updateConfig(config: Partial<WorktreeMonitorConfig>): void {
    if (config.basePollingInterval !== undefined) {
      this.pollingStrategy.setBaseInterval(config.basePollingInterval);
    }
    this.pollingStrategy.updateConfig(
      config.adaptiveBackoff ?? this.config.adaptiveBackoff,
      config.pollIntervalMax ?? this.config.pollIntervalMax,
      config.circuitBreakerThreshold ?? this.config.circuitBreakerThreshold
    );
    if (config.gitWatchEnabled !== undefined) {
      this.gitWatchEnabled = config.gitWatchEnabled;
    }
    if (config.gitWatchDebounceMs !== undefined) {
      this.gitWatchDebounceMs = config.gitWatchDebounceMs;
    }
    if (
      config.fetchIntervalActiveMs !== undefined ||
      config.fetchIntervalBackgroundMs !== undefined
    ) {
      this.fetchScheduler.updateIntervals(
        config.fetchIntervalActiveMs,
        config.fetchIntervalBackgroundMs
      );
    }
    this.config = { ...this.config, ...config };
  }

  async start(): Promise<void> {
    if (this._isRunning) {
      return;
    }

    this._isRunning = true;
    this._pollAbortController = new AbortController();

    if (this.gitWatchEnabled) {
      this.watcherController.start();
    }

    // Elevated monitors (focused, or agent already working — e.g. a worktree
    // the agent just created and immediately started editing) run the initial
    // git status synchronously so the card has fresh data right away.
    // Background monitors defer through a 2-5s jitter so N monitors started
    // together don't all fork git at t=0. The fetch scheduler already has
    // its own initial jitter on a separate cadence.
    if (this.isElevated) {
      try {
        await this.updateGitStatus(true);
      } finally {
        // A failed or expired first pass still needs the loop that retries it.
        if (this._isRunning) {
          this.scheduleNextPoll();
          this.fetchScheduler.schedule(true);
        }
      }
    } else {
      this.fetchScheduler.schedule(true);
      const delayMs = randomBetween(STATUS_INITIAL_DELAY_MIN_MS, STATUS_INITIAL_DELAY_MAX_MS);
      this.initialStatusTimer = setTimeout(() => {
        this.initialStatusTimer = null;
        if (!this._isRunning) return;
        const lifecycle = this._pollAbortController;
        // updateGitStatus already surfaces non-removal errors via mood=error
        // + emit; the catch here just prevents the unhandled rejection from
        // bubbling out of the fire-and-forget timer.
        this.updateGitStatus(true)
          .catch(() => {
            // Already emitted as error mood inside updateGitStatus
          })
          .finally(() => {
            this.scheduleNextPoll();
            this.rearmFirstStatusRecovery(lifecycle);
          });
      }, delayMs);
      this.initialStatusTimer.unref?.();
    }
  }

  startWithoutGitStatus(): void {
    if (this._isRunning) {
      return;
    }

    this._isRunning = true;
    this._pollAbortController = new AbortController();

    if (this.gitWatchEnabled) {
      this.watcherController.start();
    }

    // Skipping the initial git status scan is a perf optimization — bulk-
    // loading a project runs its own refreshAll later. But we still have to
    // (a) emit a snapshot so the renderer can add the worktree to its store
    // (the store only grows on worktree-update events) — its null
    // worktreeChanges reads as "Checking status…" — and (b) schedule polling
    // so changes after file-watcher events get picked up. start() does both
    // via updateGitStatus + scheduleNextPoll; this mirrors that contract minus
    // the expensive git invocation, and the first-status recovery owes the
    // snapshot a real status when nothing else delivers one.
    this._hasInitialStatus = true;
    this.emitUpdate();

    this.scheduleNextPoll();
    this.fetchScheduler.schedule(true);
    this.armFirstStatusRecovery();
  }

  /**
   * Owe a placeholder snapshot its first real status. A bulk project load's
   * refreshAll usually lands it first, in which case the pass is skipped. A
   * suspend clears the timer; resume's catch-up re-arms it if that pass also
   * leaves the status unresolved.
   */
  private armFirstStatusRecovery(delayMs: number = FIRST_STATUS_DEADLINE_MS): void {
    // An armed deadline is never pushed back.
    if (this.firstStatusTimer) return;
    const lifecycle = this._pollAbortController;
    this.firstStatusTimer = setTimeout(() => {
      this.firstStatusTimer = null;
      if (!this._isRunning || this.worktreeChanges !== null) return;
      void this.queueStatusPassThenPoll(
        () => true,
        () => this.worktreeChanges === null
      ).finally(() => {
        this.rearmFirstStatusRecovery(lifecycle, Math.min(delayMs * 2, FIRST_STATUS_RETRY_MAX_MS));
      });
    }, delayMs);
    this.firstStatusTimer.unref?.();
  }

  /**
   * Re-arm after a pass that may have published the first status settles.
   * `lifecycle` is the controller pinned when that pass began: a stop-then-
   * start swaps it, and the old lifecycle's completion must not act on the new.
   */
  private rearmFirstStatusRecovery(
    lifecycle: AbortController,
    delayMs: number = FIRST_STATUS_DEADLINE_MS
  ): void {
    if (
      lifecycle !== this._pollAbortController ||
      !this._isRunning ||
      !this.statusWorkAllowed ||
      this.worktreeChanges !== null
    ) {
      return;
    }
    this.armFirstStatusRecovery(delayMs);
  }

  /**
   * Owe this worktree one index refresh (#16679). The create path calls it;
   * every later call is a no-op. Nothing runs here, so the create result never
   * waits on git.
   */
  scheduleIndexRefresh(isOwned: () => boolean, delayMs: number = INDEX_REFRESH_DELAY_MS): void {
    if (this.indexRefreshScheduled || !this._isRunning) return;
    this.indexRefreshScheduled = true;
    this.indexRefresh = { notBefore: Date.now() + delayMs, isOwned };
    this.armIndexRefresh();
  }

  /**
   * The refresh only pays for itself in status passes, so it runs when they
   * do: a backgrounded worktree with no agent waits for the resume, one with an
   * agent keeps polling and keeps its refresh. A closed gate means git would
   * block on placeholders.
   */
  private get indexRefreshAllowed(): boolean {
    return this._isRunning && this.statusWorkAllowed && this.statusDownloadGate === "open";
  }

  private armIndexRefresh(): void {
    const request = this.indexRefresh;
    if (!request || this.indexRefreshTimer || this.indexRefreshQueued) return;
    if (!this.indexRefreshAllowed) return;
    this.indexRefreshTimer = setTimeout(
      () => {
        this.indexRefreshTimer = null;
        void this.runIndexRefresh(request);
      },
      Math.max(0, request.notBefore - Date.now())
    );
    this.indexRefreshTimer.unref?.();
  }

  private async runIndexRefresh(request: IndexRefreshRequest): Promise<void> {
    const run = async (): Promise<void> => {
      // Paused or gated since it was armed: still owed.
      if (this.indexRefresh !== request || !this.indexRefreshAllowed) return;
      // A worktree deleted or recreated at this path since has its own monitor.
      if (!request.isOwned()) {
        this.indexRefresh = null;
        return;
      }
      // Spent once git may start, whatever becomes of it: a held lock means an
      // agent's git is writing the index, which heals it anyway. Nothing stops
      // this git once started; see `refreshWorktreeIndex`.
      this.indexRefresh = null;
      try {
        await refreshWorktreeIndex(
          this.path,
          this.wslInvocation,
          () => this.indexRefreshAllowed && request.isOwned()
        );
      } catch (error) {
        logDebug("[WorktreeMonitor] Index refresh skipped", {
          worktreeId: this.id,
          error: formatErrorMessage(error, "git update-index failed"),
        });
      }
    };
    this.indexRefreshQueued = true;
    try {
      if (this.pollQueue) {
        // Ranked with this worktree's own status passes: the queue has no aging,
        // so anything lower could wait behind a busy fleet indefinitely.
        await this.pollQueue.add(run, {
          signal: this._pollAbortController.signal,
          priority: this.isElevated ? 1 : 0,
        });
      } else {
        await run();
      }
    } catch {
      // Withdrawn from the queue by stop().
    } finally {
      this.indexRefreshQueued = false;
    }
  }

  stop(): void {
    this._isRunning = false;
    this._pollAbortController.abort();
    this.indexRefresh = null;
    if (this.indexRefreshTimer) {
      clearTimeout(this.indexRefreshTimer);
      this.indexRefreshTimer = null;
    }
    // An in-flight pass belongs to the lifecycle that just ended. Free its slot
    // so a restart can run its own instead of waiting for the old one to settle.
    this.gitStatusPass.abandon();
    this.clearTimers();
    this.watcherController.stop();
    // A parked automatic pass would run against a stopped monitor.
    this.statusAdmission?.cancel(this.id);
  }

  pauseFileWatchingForDeletion(): () => void {
    this.pendingDeletions++;
    this.watcherController.stop(false);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.pendingDeletions--;
      if (this.pendingDeletions === 0) this.watcherController.ensureState();
    };
  }

  /**
   * Trigger an immediate background fetch, bypassing the per-repo failure
   * cache. Used by wake handlers and explicit user refresh paths. The
   * coordinator still serializes against any in-flight fetch on the same repo.
   *
   * `prune` is undefined for every automatic caller, which prunes as it always
   * has; the "Fetch" menu row passes `false` to leave remote-tracking refs
   * alone (#12091). Resolves with the primary remote's result so a
   * user-triggered fetch can report what actually happened.
   */
  triggerFetchNow(prune?: boolean): Promise<WorkspaceFetchResult | void> {
    return this.fetchScheduler.triggerNow(prune);
  }

  /**
   * Re-arm the background fetch timer. `initial=true` uses the short
   * startup-tier delay (2-5s) so a snap-back after GitHub rate-limit recovery
   * gets fresh data promptly instead of waiting a full (possibly stretched)
   * cadence window.
   */
  rescheduleFetch(initial: boolean): void {
    this.fetchScheduler.reschedule(initial);
  }

  /**
   * Force a status pass.
   *
   * `automatic` marks a pass nobody asked for by hand: the focus revalidation
   * and the post-wake sweep. Those fan out across every monitor and are
   * awaited one at a time, so a request can easily still be queued when its
   * project is backgrounded or the app stops being observable — and would then
   * run a full pass in a host that is supposed to be quiescent, against a
   * worktree whose watcher was released on pause. Checked at run time, like
   * the poll and queued catch-up paths, not when the fan-out was decided.
   *
   * A user-initiated refresh is never skipped. It is the escape hatch, and the
   * whole point of it is to run when the automatic machinery has not.
   */
  async refresh(options?: { automatic?: boolean }): Promise<void> {
    // A stopped monitor has nothing to refresh. This also makes the ENOENT
    // preflight below idempotent: the first removal detection calls stop(),
    // so a concurrent refresh() (background poll racing a topology reconcile)
    // returns here instead of emitting a duplicate worktree-removed (#8510).
    if (!this._isRunning) return;
    if (options?.automatic && !this.statusWorkAllowed) return;
    // Path-existence preflight (#8510): without this, a removed worktree is
    // only self-detected once the poll reaches the fs.access deep inside
    // getWorktreeChangesWithStats. Catching it here means every refresh path —
    // including a topology-reconcile-triggered one — clears the phantom row
    // immediately. Mirrors the WorktreeRemovedError handling in updateGitStatus.
    try {
      await withTimeout(
        access(this.path),
        FS_OP_TIMEOUT_MS,
        `refresh access preflight: ${this.path}`
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.stop();
        this.callbacks.onRemoved?.(this.id);
        return;
      }
      // Non-ENOENT (EACCES/EPERM/transient) or a timeout — fall through to a
      // normal refresh rather than misclassify a permission blip or a stalled
      // filesystem as a removal.
    }
    if (this.pollingStrategy.isCircuitBreakerTripped()) {
      this.pollingStrategy.reset();
    }
    if (this.isElevated && this.gitWatchEnabled) {
      const budgetReset = this.watcherController.resetRetryBudget();
      if (budgetReset) {
        // A manual refresh is the recovery escape hatch for a dark watcher.
        // Drop a transient negative resolution before re-arming, otherwise the
        // retry simply replays the cached failure against a repo that has healed.
        clearGitDirCache(this.path);
        this.watcherController.update();
      }
    }
    // A user refresh skips the unanswered-read backoff, never the check that
    // the git stopped last time has exited.
    await (options?.automatic
      ? this.updateGitStatus(true)
      : this.updateGitStatus(true, { userInitiated: true }));
  }

  /**
   * Apply the permissions WorkspaceService derived from the project lifecycle
   * and the app-wide power policy. The single entry point: both axes reach the
   * monitor through here, so neither can overwrite the other's decision.
   *
   * Attenuation is applied first and unconditionally — a worktree that keeps
   * working through a pause (an agent is running in it) must still pick up the
   * cheaper cadence.
   */
  applyPollingPermissions(permissions: WorktreePollingPermissions): void {
    this.applyAttenuation(permissions.attenuated);
    this.backgroundPollingEnabled = permissions.backgroundWork;
    if (!permissions.backgroundWork) {
      this.fetchScheduler.clearTimer();
      this.clearResourcePollTimer();
    }
    if (permissions.status === this.statusPollingEnabled) {
      if (permissions.backgroundWork && this._isRunning) {
        this.scheduleResourcePoll();
        this.fetchScheduler.schedule(true);
      }
      return;
    }
    if (permissions.status) {
      this.resumeStatusPolling(permissions.backgroundWork);
    } else {
      this.pauseStatusPolling();
    }
  }

  /**
   * Status work is withdrawn. A worktree without a working agent stops its
   * status poll and lets go of its watcher entirely — including the focused
   * one, since nobody can see it. An agent-active worktree keeps both.
   */
  private pauseStatusPolling(): void {
    this.statusPollingEnabled = false;
    if (!this._agentActive) {
      this.suspendStatusWork();
    }
  }

  /**
   * Retime this monitor for the attenuated or full cadence. The watcher stays
   * armed across the transition: tearing it down and rebuilding would cost a
   * full directory walk and open a window where events are lost outright,
   * which is the failure this whole change exists to remove.
   */
  private applyAttenuation(attenuated: boolean): void {
    if (this.attenuated === attenuated) return;
    this.attenuated = attenuated;
    this.watcherController.setAttenuated(attenuated);
    // The armed poll timer still holds the old cadence. Re-arming it is safe
    // here — unlike `resumePolling`'s catch-up, nothing is owed, so dropping
    // the pending timer loses nothing.
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
      this.scheduleNextPoll();
    }
  }

  /**
   * The project was backgrounded. Kept as the direct entry point for the
   * lifecycle-only path and its tests; permission changes route through
   * {@link applyPollingPermissions}.
   */
  pausePolling(): void {
    this.backgroundPollingEnabled = false;
    this.fetchScheduler.clearTimer();
    this.clearResourcePollTimer();
    this.pauseStatusPolling();
  }

  /**
   * The project is back in the foreground. A worktree whose status work was
   * suspended re-arms its watcher and queues one catch-up pass before resuming
   * its normal cadence — nothing was watching it in between, so a scheduled
   * poll alone could leave it stale for a full heartbeat. The poll queue
   * spreads N resuming monitors across its slots, so no jitter timer (which
   * `reschedulePolling()` could clear, dropping the catch-up) is needed.
   */
  resumePolling(): void {
    this.backgroundPollingEnabled = true;
    this.resumeStatusPolling(true);
  }

  private resumeStatusPolling(scheduleBackgroundWork: boolean): void {
    if (!this._isRunning) {
      // Still record the grant: `start()` reads `statusWorkAllowed`, so a
      // monitor that has not started yet must not begin life suspended after
      // the permission that suspended it was lifted.
      this.statusPollingEnabled = true;
      return;
    }

    const wasSuspended = !this.statusWorkAllowed;
    this.pollingStrategy.reset();
    this.statusPollingEnabled = true;

    if (wasSuspended) {
      this.watcherController.ensureState();
      const lostRecursive = this.recursiveLostToPause;
      this.reportWritesMissedWhilePaused();
      this.queueResumeCatchUp(lostRecursive);
    } else if (!this.pollingStrategy.isCircuitBreakerTripped()) {
      const jitter = Math.random() * 2000;
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        this.scheduleNextPoll();
      }, jitter);
    }

    if (scheduleBackgroundWork) {
      this.scheduleResourcePoll();
      this.fetchScheduler.schedule(true);
    }
  }

  /**
   * Queue the one status pass a resume owes a suspended worktree. Forced when
   * the pause took down recursive coverage or the worktree is elevated when
   * the pass runs: back under a recursive watcher, the stat pre-check would
   * trust it to have reported every working-tree write, and it wasn't
   * listening. Everything else goes through the pre-check, which reads the
   * same .git/ files a git-only watcher would have reported.
   */
  private queueResumeCatchUp(lostRecursive: boolean): void {
    this.resumeCatchUpNeedsForce ||= lostRecursive;
    if (this.resumeCatchUpWaiting) return;
    const token = {};
    this.resumeCatchUpWaiting = token;
    const lifecycle = this._pollAbortController;
    const release = (): void => {
      if (this.resumeCatchUpWaiting === token) this.resumeCatchUpWaiting = null;
    };
    void this.queueStatusPassThenPoll(() => {
      release();
      const force = this.resumeCatchUpNeedsForce || this.isElevated;
      this.resumeCatchUpNeedsForce = false;
      return force;
    }).finally(() => {
      release();
      // The suspend cleared any first-status recovery; a catch-up that still
      // left the status unresolved hands the job back to it.
      this.rearmFirstStatusRecovery(lifecycle);
    });
  }

  /**
   * A pause tore down this worktree's recursive watcher, so writes to
   * gitignored paths — which git status can't see — went unreported. Tell the
   * file browser to re-read every listing.
   */
  private reportWritesMissedWhilePaused(): void {
    if (!this.recursiveLostToPause) return;
    this.recursiveLostToPause = false;
    try {
      this.handleWorktreeFilesChanged(null);
    } catch {
      // A throwing update listener must not abort the resume (or the agent
      // flip) that is re-arming this worktree's watcher and polling.
    }
  }

  /**
   * Stop this worktree's status work for a backgrounded project: its poll
   * timers and its watcher. Pending debounced flushes go with the watcher.
   */
  private suspendStatusWork(): void {
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.initialStatusTimer) {
      clearTimeout(this.initialStatusTimer);
      this.initialStatusTimer = null;
    }
    if (this.firstStatusTimer) {
      clearTimeout(this.firstStatusTimer);
      this.firstStatusTimer = null;
    }
    if (this.watcherController.currentMode === "recursive") {
      this.recursiveLostToPause = true;
    }
    this.watcherController.ensureState();
  }

  getSnapshot(): WorktreeSnapshot {
    return this.snapshotBuilder.build();
  }

  isCircuitBreakerTripped(): boolean {
    return this.pollingStrategy.isCircuitBreakerTripped();
  }

  resetPollingStrategy(): void {
    this.pollingStrategy.reset();
  }

  getWorktreeChanges(): WorktreeChanges | null {
    return this.worktreeChanges;
  }

  /**
   * Read a GUARANTEED-fresh `git status` for this worktree, bypassing the
   * single-flight status pass (#11343).
   *
   * `refresh()` → `updateGitStatus(true)` → `GitStatusPass.run(true)` early
   * returns when another pass is already in flight (a background poll, the
   * dialog-open probe, a watcher-triggered pass), leaving `getWorktreeChanges()`
   * on a stale snapshot. For the delete-confirm safety gate a stale-empty read
   * is exactly the data-loss bug being fixed, so this calls the underlying
   * status function directly with `forceRefresh: true` — which bypasses the TTL
   * cache AND the in-flight dedup — yielding a value that reflects the tree at
   * call time regardless of any concurrent pass. Read-only: it does not mutate
   * monitor state or broadcast; the caller consumes the returned value. Rejects
   * (rather than returning stale) if the status read fails, so callers fail
   * closed.
   */
  getFreshChanges(): Promise<WorktreeChanges> {
    if (this.statusDownloadGate === "held") {
      return Promise.reject(new Error(`Git status is waiting for downloads: ${this.path}`));
    }
    const abandon = new AbortController();
    this.passAbandons.add(abandon);
    return getWorktreeChangesWithStats(this.path, {
      forceRefresh: true,
      wsl: this.wslInvocation,
      signal: this._pollAbortController.signal,
      abandonSignal: abandon.signal,
    }).finally(() => this.passAbandons.delete(abandon));
  }

  triggerRefreshIfUpdating(): void {
    invalidateGitStatusCache(this.path);
    if (this._isUpdating) {
      this.watcherController.markPending();
    } else {
      // Fire-and-forget, but guarded: GitStatusPass surfaces expected failures
      // as mood=error and then rethrows, so a detached call would turn a
      // transient `git status` failure into an unhandled rejection — which the
      // workspace-host's exit-on-unhandled-rejection guard escalates to a
      // process exit. The error is already reflected in monitor state, so
      // swallowing the rethrow here loses nothing (#11151 review).
      void this.updateGitStatus(true).catch(() => {});
    }
  }

  reschedulePolling(): void {
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }

    this.scheduleNextPoll();
  }

  ensureWatcherState(): void {
    this.watcherController.ensureState();
  }

  /** True when this monitor is currently allowed a git file watcher by the
   *  per-view watcher budget. Reflects the LRU eviction decision, not the
   *  user/config `gitWatchEnabled` flag. */
  get gitWatchBudgetGranted(): boolean {
    return this.gitWatchBudgetAllowed;
  }

  /**
   * Grant or revoke this monitor's watcher budget (WorkspaceService LRU
   * eviction). Revoking stops the watcher via the combined host getter and
   * reschedules polling so the evicted worktree immediately picks up the
   * adaptive interval instead of waiting out the watcher's 300s heartbeat;
   * granting re-arms the watcher at the desired granularity. No-op when the
   * flag is unchanged.
   */
  setGitWatchBudgetAllowed(allowed: boolean): void {
    if (this.gitWatchBudgetAllowed === allowed) return;
    this.gitWatchBudgetAllowed = allowed;
    // Reconcile the watcher against the new combined gate. ensureState() stops
    // the watcher when the gate is now false, or (re)starts it when true.
    this.watcherController.ensureState();
    // The mode dropped to "none" on revoke (or rotated on grant); reschedule
    // so scheduleNextPoll() re-reads the now-current poll cadence.
    this.reschedulePolling();
  }

  /**
   * Grant or withhold a recursive watcher for this worktree
   * (WorkspaceService's agent recursive cap). Withholding drops an elevated
   * worktree to `git-only` right away — the 60 s elevated poll picks up the
   * slack — unless a focus downgrade is already settling, which lands on the
   * same mode. No-op when the flag is unchanged.
   */
  setRecursiveWatchBudgetAllowed(allowed: boolean): void {
    if (this.recursiveWatchBudgetAllowed === allowed) return;
    this.recursiveWatchBudgetAllowed = allowed;
    // Only an agent-active worktree away from focus is governed by the flag;
    // anyone else picks it up the next time their elevation changes.
    if (!this._isRunning || !this._agentActive || this._isCurrent) return;
    const before = this.watcherController.currentMode;
    this.watcherController.ensureState();
    const after = this.watcherController.currentMode;
    if (after !== before) {
      this.reschedulePolling();
    }
    if (after === "recursive" && before !== "recursive" && this.lastGitStatusCompletedAt > 0) {
      // An edit made under git-only coverage since the last elevated poll was
      // never reported, and the stat pre-check trusts a recursive watcher from
      // here on — reconcile now, as every other upgrade path does. Queued, so
      // a budget pass promoting many agents at once shares the poll queue's
      // slots. Skipped before any real pass: with no stat baseline yet, the
      // next poll runs a full status regardless.
      void this.queueStatusPassThenPoll(() => true);
    }
  }

  restartWatcherIfRunning(): void {
    this.watcherController.restartIfRunning();
  }

  // --- Timers ---

  private clearTimers(): void {
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.initialStatusTimer) {
      clearTimeout(this.initialStatusTimer);
      this.initialStatusTimer = null;
    }
    if (this.firstStatusTimer) {
      clearTimeout(this.firstStatusTimer);
      this.firstStatusTimer = null;
    }
    this.watcherController.clearRetryTimer();
    this.clearResourcePollTimer();
    this.fetchScheduler.clearTimer();
  }

  private scheduleCircuitBreakerRetry(): void {
    if (!this._isRunning || !this.statusWorkAllowed) {
      return;
    }

    if (!this.pollingStrategy.isCircuitBreakerTripped()) {
      return;
    }

    if (this.pollingTimer || this.resumeTimer) {
      return;
    }

    const cooldown = Math.max(
      this.config.pollIntervalMax,
      this.pollingStrategy.calculateNextInterval(),
      this.statusRetryNotBefore - Date.now()
    );
    const jitter = Math.random() * 2000;

    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this._isRunning && this.statusWorkAllowed) {
        void this.poll(true);
      }
    }, cooldown + jitter);
  }

  private scheduleNextPoll(): void {
    if (!this._isRunning || !this.statusWorkAllowed) {
      return;
    }
    // Every path that lets status work run again comes through here: a resume,
    // an agent starting, the download gate opening. An owed refresh goes with it.
    this.armIndexRefresh();

    if (this.pollingStrategy.isCircuitBreakerTripped()) {
      this.scheduleCircuitBreakerRetry();
      return;
    }

    if (this.pollingTimer) {
      return;
    }

    const baseInterval = this.watcherController.pollIntervalMs(() =>
      this.pollingStrategy.calculateNextInterval()
    );
    const jitterRange = Math.min(2000, Math.floor(baseInterval * 0.2));
    const jitter = jitterRange > 0 ? Math.floor(Math.random() * jitterRange) : 0;
    const delayMs = Math.max(baseInterval + jitter, this.statusRetryNotBefore - Date.now());

    this.pollingTimer = setTimeout(() => {
      this.pollingTimer = null;
      if (!this._isRunning) return;

      // Heartbeat gap: when the OS throttles or suspends the process, the
      // timer fires far later than scheduled. Detect by measuring elapsed
      // wall time since the last completed poll. Surface "stale" so the
      // card dims, then force-refresh — categorizeWorktree() on the
      // refreshed status will overwrite mood with the real value.
      // Skip the gap check while a refresh is already in flight: it would
      // false-emit "stale" for any updateGitStatus that happens to take
      // longer than the floor (e.g., a slow git on a frozen filesystem).
      // Skip it on a degraded card too: the card already says so and its next
      // pass is already forced, while the gap, measured from the last pass
      // that finished, would route every later poll to the uncounted
      // out-of-band pass and keep repeated expiries from the breaker.
      if (
        !this._isUpdating &&
        !this.gitStatusPass.isDegraded &&
        this.lastGitStatusCompletedAt > 0
      ) {
        const elapsedMs = Date.now() - this.lastGitStatusCompletedAt;
        const threshold = Math.min(
          Math.max(delayMs * HEARTBEAT_GAP_MULTIPLIER, HEARTBEAT_GAP_FLOOR_MS),
          HEARTBEAT_GAP_CEILING_MS
        );
        if (elapsedMs > threshold) {
          this.mood = "stale";
          this.emitUpdate();
          void this.queueStatusPassThenPoll(() => true);
          return;
        }
      }

      void this.poll();
    }, delayMs).unref();
  }

  /**
   * One out-of-band status pass (heartbeat-gap recovery, resume catch-up),
   * then back to the normal cadence. Routed through pollQueue when present so
   * N monitors waking or resuming together are serialized across its slots
   * instead of all forking git at once.
   */
  private async queueStatusPassThenPoll(
    forceRefresh: () => boolean,
    stillNeeded: () => boolean = () => true
  ): Promise<void> {
    const run = (): Promise<void> => {
      // Paused again while this sat in the queue — the next resume queues its own.
      if (!this.statusWorkAllowed || !stillNeeded()) return Promise.resolve();
      if (this._isUpdating) {
        // A pass that started before this request would make updateGitStatus
        // return early and drop it. Park it on the pending flag instead; the
        // in-flight pass drains that into a forced refresh when it lands.
        this.watcherController.markPending();
        return Promise.resolve();
      }
      // Read at run time: a worktree that gained or lost elevation while the
      // request waited for its slot gets the pass it needs now.
      return this.updateGitStatus(forceRefresh()).then(
        () => {},
        () => {
          // updateGitStatus's own error path emits "error" mood; nothing to do here.
        }
      );
    };
    try {
      if (this.pollQueue) {
        await this.pollQueue.add(run, {
          signal: this._pollAbortController.signal,
          priority: this.isElevated ? 1 : 0,
        });
      } else {
        await run();
      }
    } catch {
      // Queue abort or task error — already swallowed by run() / signal.
    }
    this.scheduleNextPoll();
  }

  private async poll(force: boolean = false): Promise<void> {
    if (!this._isRunning) return;

    if (!force && this.pollingStrategy.isCircuitBreakerTripped()) {
      try {
        await withTimeout(
          access(this.path),
          FS_OP_TIMEOUT_MS,
          `circuit-breaker access probe: ${this.path}`
        );
      } catch (err) {
        // Only ENOENT proves the worktree is gone. A timeout or permission blip
        // must not be misread as an external removal — that would wrongly drop
        // a live worktree from the sidebar the moment its disk stalls.
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.callbacks.onExternalRemoval?.(this.id);
        }
      }
      return;
    }

    let tripped = false;
    const queuedAt = Date.now();

    const executePoll = async (): Promise<void> => {
      // The project was backgrounded while this poll waited for a queue slot.
      if (!this.statusWorkAllowed) return;
      const startTime = Date.now();
      const queueDelayMs = Math.max(0, startTime - queuedAt);
      const lifecycle = this._pollAbortController.signal;

      try {
        // Force a status refresh when an elevated worktree (focused or
        // agent-active) lacks recursive coverage — both no-watcher and
        // git-only modes can miss mid-edit changes that haven't reached
        // .git/ yet.
        const forceRefresh = this.isElevated && this.watcherController.currentMode !== "recursive";
        // The pass is watchdogged, so a hung await fails this poll rather than
        // wedging this monitor's loop (and, via the shared pollQueue slot, the
        // whole sidebar).
        const outcome = await this.updateGitStatus(forceRefresh);
        if (lifecycle.aborted) return;
        // Another pass held the slot, so this poll checked nothing. Counted as
        // a success, it would reset the failure count that repeated expiry
        // builds toward the breaker.
        if (outcome === "skipped") return;
        this.pollingStrategy.recordSuccess(Date.now() - startTime, queueDelayMs);
      } catch (_error) {
        if (lifecycle.aborted) return;
        tripped = this.pollingStrategy.recordFailure(Date.now() - startTime, queueDelayMs);

        if (tripped) {
          this.gitStatusPass.markDegraded();
          this.mood = "error";
          this.summary = "⚠️ Polling delayed after consecutive failures";
          this.emitUpdate();
        }
      }
    };

    if (this._pendingPollPromise) return;

    const runPoll = this.pollQueue
      ? this.pollQueue.add(() => executePoll(), {
          signal: this._pollAbortController.signal,
          priority: this.isElevated ? 1 : 0,
        })
      : executePoll();

    this._pendingPollPromise = runPoll
      .catch(() => {
        // Queue abort, watchdog timeout, or execution failure — swallowed
        // intentionally; the finally below always reschedules so the loop can
        // never die on a single bad pass.
      })
      .finally(() => {
        this._pendingPollPromise = null;
      });

    try {
      await this._pendingPollPromise;
    } finally {
      // Reschedule unconditionally — even if the await above rejected (it can't,
      // it's already caught) or the task was dropped by the queue's own
      // watchdog. The only paths that must NOT reschedule are stop()/pause(),
      // both guarded inside scheduleNextPoll() by the _isRunning /
      // statusWorkAllowed checks.
      if (tripped) {
        this.scheduleCircuitBreakerRetry();
      } else {
        this.scheduleNextPoll();
      }
    }
  }

  // --- Git status ---

  /**
   * One status pass under the watchdog. On expiry it gives up on exactly the
   * pass it started, never a newer one, and rejects.
   *
   * While an unanswered read's backoff runs, only a pass the user asked for
   * starts. Everything else is `skipped`; the poll the backoff reschedules
   * runs the forced pass a degraded card gets, which covers what they wanted.
   * A closed download gate skips all of them, the user's too: git would only
   * block on the placeholders, and opening the gate queues the pass that's owed.
   */
  async updateGitStatus(
    forceRefresh: boolean = false,
    options?: { userInitiated?: boolean }
  ): Promise<GitStatusPassOutcome> {
    if (this.statusDownloadGate !== "open") return "skipped";
    if (!options?.userInitiated && Date.now() < this.statusRetryNotBefore) return "skipped";
    const lifecycle = this._pollAbortController.signal;
    const abandon = new AbortController();
    this.passAbandons.add(abandon);
    const pass = this.gitStatusPass.run(forceRefresh, abandon.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), STATUS_PASS_WATCHDOG_MS);
    });
    let result: GitStatusPassOutcome | "expired";
    try {
      result = await Promise.race([pass, expired]);
    } finally {
      clearTimeout(timer);
      this.passAbandons.delete(abandon);
    }
    if (result === "expired") {
      // Stopped on purpose when the gate closed, so nothing went unanswered, and
      // a newer pass may have answered since. Nothing here is this pass's to mark.
      if (abandon.signal.aborted) return "skipped";
      abandon.abort();
      // A stop already dropped the pass, and a restart's card isn't its to mark.
      if (!lifecycle.aborted) this.handleStatusPassExpired();
      throw new TimeoutError(`status pass watchdog: ${this.path}`);
    }
    return result;
  }

  /**
   * Hold status passes back, or let them run, per what Main saw of `.git`. The
   * poll loop keeps ticking through a closed gate, since a skipped pass spawns
   * nothing, so opening it only has to queue the one pass that's owed. A paused
   * monitor gets that from resume's catch-up instead, and `markDegraded` makes
   * sure it's a real read.
   */
  setStatusDownloadGate(gate: StatusDownloadGate): void {
    const previous = this.statusDownloadGate;
    if (gate === previous) return;
    this.statusDownloadGate = gate;

    if (gate === "held") {
      for (const abandon of this.passAbandons) abandon.abort();
      // A streak built against placeholders says nothing about the next read.
      this.clearStatusUnanswered();
      this.gitStatusPass.markDegraded();
      if (this._hasInitialStatus && this.mood !== "error") this.mood = "stale";
      if (this._isRunning) this.emitUpdate();
      return;
    }

    if (!this._isRunning) return;
    if (previous === "held") this.emitUpdate();
    if (gate !== "open") return;
    // Failures against placeholders say nothing about the next read either.
    if (this.pollingStrategy.isCircuitBreakerTripped()) this.pollingStrategy.reset();
    void this.queueStatusPassThenPoll(() => true);
  }

  /**
   * The abandoned pass never finished. Its git is being stopped by the
   * abandon; refreshes parked behind it wait out the backoff like everything
   * else, and the forced pass after it covers them.
   */
  private handleStatusPassExpired(): void {
    this.recordStatusUnanswered("timed-out");
  }

  /**
   * A status read ended without an answer. The last snapshot is no longer a
   * current observation: it is shown as stale (an error mood already on the
   * card stays) with what was seen, and automatic passes hold off until the
   * backoff for this streak elapses.
   */
  private recordStatusUnanswered(reason: GitStatusUnansweredReason): void {
    if (!this._isRunning) return;
    const now = Date.now();
    this._gitStatusUnanswered = { reason, since: this._gitStatusUnanswered?.since ?? now };
    this.statusUnansweredStreak++;
    this.statusRetryNotBefore =
      now +
      Math.min(
        STATUS_RETRY_BACKOFF_BASE_MS * 2 ** (this.statusUnansweredStreak - 1),
        STATUS_RETRY_BACKOFF_MAX_MS
      );
    this.gitStatusPass.markDegraded();
    if (this._hasInitialStatus && this.mood !== "error") this.mood = "stale";
    // Emitted before a first status too: a card with nothing yet should say
    // the read went unanswered rather than read as still checking.
    this.emitUpdate();
  }

  /** A status read answered; the pass that observed it emits. */
  private clearStatusUnanswered(): void {
    this._gitStatusUnanswered = null;
    this.statusUnansweredStreak = 0;
    this.statusRetryNotBefore = 0;
  }

  /**
   * A recursive-watcher flush: a raw filesystem write happened, whether or not
   * git status changed. Stamp a monotonic timestamp and emit immediately so the
   * file browser refreshes off the write itself rather than waiting for the
   * next git-status pass. Two flushes inside one millisecond (or a backward
   * clock adjustment) still strictly increase, so each registers downstream.
   * Before the first status resolves there is no snapshot to emit — the stamp
   * is retained and the first normal snapshot carries it.
   *
   * `affectedDirs` rides the same stamp so a subscriber can scope its re-read
   * to the directories that actually changed (#12244). A retained stamp cannot
   * carry them: a second flush before the first status would overwrite the
   * first burst's directories with the second's, and nothing would ever re-read
   * the difference — so the retained case reports `null` (refresh everything)
   * rather than a set it cannot prove is complete.
   */
  private handleWorktreeFilesChanged(
    affectedDirs: readonly string[] | null,
    pathMembershipChanged = true
  ): void {
    this._workingTreeChangedAt = Math.max(Date.now(), this._workingTreeChangedAt + 1);
    // A burst that could not be described could have been anything.
    if (pathMembershipChanged || affectedDirs === null) this.stampPathMembershipChange();
    if (this._hasInitialStatus) {
      this._workingTreeChangedDirs = affectedDirs;
      this.emitUpdate();
    } else {
      this._workingTreeChangedDirs = null;
    }
  }

  /**
   * The path set may have moved with no worktree flush to carry it. Emits on its
   * own because nothing else is guaranteed to: the status pass a git-internal
   * write also queues may find nothing changed, and a watcher re-arm queues no
   * pass at all. Retained for the first snapshot before initial status, like
   * `handleWorktreeFilesChanged`.
   */
  private handlePathMembershipChanged(): void {
    this.stampPathMembershipChange();
    if (this._hasInitialStatus) this.emitUpdate();
  }

  /** Published on its own: no status pass follows a re-arm to carry it. */
  private handleWatchExclusionsChanged(): void {
    if (this._hasInitialStatus) this.emitUpdate();
  }

  private stampPathMembershipChange(): void {
    this._pathMembershipChangedAt = Math.max(Date.now(), this._pathMembershipChangedAt + 1);
  }

  emitUpdate(): void {
    this._prevEmittedIsDetached = this._isDetached;
    this._prevEmittedHead = this._head;
    this._prevEmittedRepoState = this._repoState;
    this.callbacks.onUpdate(this.getSnapshot());
  }
}
