import type { InotifyLimit, WorktreeWatchExclusions } from "../../shared/types/workspace-host.js";
import { lstat, readFile, realpath } from "fs/promises";
import {
  join as pathJoin,
  dirname,
  isAbsolute,
  basename,
  sep as pathSep,
  normalize as pathNormalize,
} from "path";
import { getGitDir } from "./gitUtils.js";
import { watchDirectory, type DirectoryWatchLease } from "./directoryWatch.js";
import { checkIgnoredPaths, hasTrackedIgnoredPaths } from "./gitCheckIgnore.js";
import { OPERATION_SENTINEL_NAMES } from "./gitRepoOperationState.js";
import { subscribeParcelWatcher } from "./parcelWatcherBackend.js";
import { isRescanRequest } from "./parcelWatcherRescan.js";
import { logWarn } from "./logger.js";
import { affectedDirsForBurst } from "./worktreeAffectedDirs.js";
import {
  EMPTY_IGNORE_PLAN,
  WORKTREE_IGNORE_PATTERN,
  hasFreeHotSlot,
  ignorePlanExpandsCoverage,
  isWithinDirectory,
  promoteHotDirectory,
  resolveWorktreeIgnorePlan,
  sameExclusions,
  toWatchExclusions,
  type WorktreeIgnorePlan,
} from "./worktreeWatchExclusions.js";

const LINUX_INOTIFY_LIMIT_HELP =
  "inotify watch limit reached — file watching may be incomplete. " +
  "Temporary fix: sudo sysctl -w fs.inotify.max_user_watches=524288 fs.inotify.max_user_instances=512. " +
  "Permanent fix: echo 'fs.inotify.max_user_watches=524288' | sudo tee /etc/sysctl.d/99-inotify.conf && sudo sysctl --system";
const LINUX_INOTIFY_INSTANCE_LIMIT_HELP =
  "Linux inotify instance limit reached (fs.inotify.max_user_instances); watching this worktree's files falls back to polling. Raise it with: sudo sysctl fs.inotify.max_user_instances=1024";

const MACOS_EMFILE_LIMIT_HELP =
  "FSEvents file descriptor ceiling reached — recursive file watching may be incomplete. " +
  "Temporary fix: sudo launchctl limit maxfiles 65536 524288. " +
  "Permanent fix: create /Library/LaunchDaemons/limit.maxfiles.plist (see launchd.plist(5)). " +
  "/etc/sysctl.conf may not be respected on macOS 14+.";

/** Name of the git config file inside the common dir. */
const GIT_CONFIG_FILE_NAME = "config";
/** Name of the packed refs file inside the common dir. */
const PACKED_REFS_FILE_NAME = "packed-refs";

/**
 * Delay between the first event that may have moved what git ignores and the
 * discovery it triggers, so one rule edit or install start costs one spawn.
 */
const IGNORE_PLAN_REFRESH_DEBOUNCE_MS = 2_000;

/**
 * Minimum gap between discoveries. A sustained build keeps producing wide
 * bursts; each discovery is a `git status`, and a re-arm walks nothing on
 * macOS but re-walks the tree on Linux.
 */
const IGNORE_PLAN_REFRESH_MIN_INTERVAL_MS = 15_000;

/**
 * While something is excluded, rediscover at least this often. Some rule
 * sources raise no event the watcher can see — `core.excludesFile` lives
 * outside the repo, and an excluded directory's own deletion is excluded with
 * it — so this bounds how long a stale exclusion can hide a path.
 */
const IGNORE_PLAN_RECONCILE_MS = 5 * 60_000;

/**
 * A burst this wide may be a new ignored directory filling up (a first
 * `npm install`, a test run's scratch output) that only a fresh discovery
 * can exclude.
 */
const IGNORE_PLAN_REFRESH_BURST_PATHS = 256;

/**
 * Events under one delivered ignored directory, within one window, that earn
 * it an OS-level exclusion ahead of the cold ranking.
 */
const PROMOTION_EVENT_THRESHOLD = 500;
const PROMOTION_WINDOW_MS = 60_000;

/**
 * Cap on the paths retained for one burst. Past it the burst degrades to
 * "unknown" and takes the full refresh — a checkout storm rewriting thousands
 * of files is never going to classify as ignored-only, so the memory is spent
 * for nothing. Bounds both the retained set and the stdin body written to git.
 */
const WORKTREE_BURST_PATH_CAP = 2048;

/**
 * Most paths one watcher remembers as known to be relevant, oldest forgotten
 * first. An editing session names far fewer. A wide burst pushing answers out
 * costs only the check-ignore spawn each of them would have paid anyway.
 */
const KNOWN_RELEVANT_PATH_CAP = 1024;

/**
 * Most paths an update-only burst may name and still be checked as content-only.
 * Past it the burst counts as a membership change without a single `lstat`: an
 * editor save or an agent's write touches a handful of files, while a burst this
 * wide is a checkout or a generator, which is structural anyway.
 */
const CONTENT_ONLY_VERIFY_CAP = 64;

/**
 * Deadline for that check. A path on a wedged mount must not hold back the
 * membership answer indefinitely; on expiry the burst counts as a change.
 */
const CONTENT_ONLY_VERIFY_TIMEOUT_MS = 2_000;

/**
 * How far before a burst's first event a file may have been born and still be
 * suspect. Covers the debounce lead-in and filesystem timestamp granularity; a
 * file born inside this window is too new to count as an in-place edit.
 */
const CONTENT_ONLY_BIRTH_SLACK_MS = 1_000;

/**
 * Deadline for the per-flush classification. `GIT_BLOCK_TIMEOUT_MS` (30s) stays
 * the hard ceiling inside the helper, but this path is latency-sensitive: a
 * wedged git must not hold an isolated save's status refresh open for half a
 * minute. On expiry the burst falls back to the full refresh.
 */
const WORKTREE_CLASSIFY_TIMEOUT_MS = 2_000;

/** Minimum gap between classification-failure warnings, per watcher. */
const CLASSIFY_WARN_THROTTLE_MS = 30_000;

/** Minimum gap between dropped-event (rescan) warnings, per watcher. */
const RESCAN_WARN_THROTTLE_MS = 30_000;

/**
 * Worktree files whose contents change what `git status` reports about OTHER
 * paths, at any depth. A burst touching one always refreshes.
 *
 * None of them can be classified on their own membership: each may itself be
 * untracked and ignored — `.gitignore` can name itself, or `.git/info/exclude`
 * can name it — in which case plain check-ignore reports it and the burst
 * would look skippable while the rule change it carried altered the listing.
 *
 * `.gitattributes` earns its place through normalisation rather than ignore
 * rules: flipping `text`/`-text` changes whether a CRLF working file still
 * compares equal to its LF blob. `.gitmodules` carries
 * `submodule.<name>.ignore`, which hides or reveals submodule modifications.
 *
 * Compared case-insensitively: on APFS or NTFS a file written as `.GITIGNORE`
 * is the same file to git. On a case-sensitive filesystem that name is a
 * different file and matching it merely costs one refresh — the conservative
 * direction.
 */
const STATUS_AFFECTING_FILE_NAMES = new Set([".gitignore", ".gitattributes", ".gitmodules"]);

/** A `@parcel/watcher` event as far as this file needs to read it. */
interface WorktreeEvent {
  path?: string;
  type?: string;
}

export interface GitFileWatcherOptions {
  worktreePath: string;
  branch?: string;
  debounceMs: number;
  onChange: () => void;
  /**
   * Fired alongside `onChange` when the flushed burst included a write to
   * `.git/config` — the file `git remote add` / `set-url` / `remove` edits.
   * Separate from `onChange` because re-reading the repo's remotes costs a git
   * subprocess: gating it on the specific file keeps the cost at one spawn per
   * config write instead of one per status pass (#9997).
   */
  onGitConfigChanged?: () => void;
  /**
   * Fired once per recursive-worktree flush — a raw filesystem write happened,
   * regardless of whether git status content changed. Rides the existing
   * adaptive-burst debounce (never the git-internal path), so it inherits the
   * same coalescing as `onChange`. Drives the file browser's live refresh when
   * a write lands in a gitignored path that leaves `git status` unchanged
   * (#11330).
   *
   * Receives the burst's affected directories, worktree-relative and deduped
   * (`""` = the worktree root), or `null` when the burst could not be described
   * and the subscriber must assume everything changed (#12244).
   */
  onWorktreeFilesChanged?: (
    affectedDirs: readonly string[] | null,
    pathMembershipChanged: boolean
  ) => void;
  /**
   * Fired when the set of paths in the worktree may have changed outside a
   * worktree flush, or after one that `onWorktreeFilesChanged` reported as
   * content-only turned out not to be: a git-internal write (index, HEAD, refs,
   * config, `info/exclude`), the recursive subscription becoming live, or a
   * content-only burst whose paths failed the regular-file check (#13595).
   * Conservative by construction — it only ever over-reports.
   */
  onPathMembershipChanged?: () => void;
  /**
   * The directories the recursive watcher keeps out of its stream, each time
   * that set takes effect: when the subscription goes live and after every
   * re-arm that changed it. Writes there raise no `onWorktreeFilesChanged`, so
   * whatever shows them has to look for itself (#18350).
   */
  onWatchExclusionsChanged?: (exclusions: WorktreeWatchExclusions) => void;
  /** Watch the working tree recursively for file edits (macOS FSEvents). */
  watchWorktree?: boolean;
  /** Minimum debounce delay for worktree events — first event in a burst fires at this delay. */
  worktreeMinDebounceMs?: number;
  /** Maximum debounce delay for worktree events — sustained bursts ramp up to this. */
  worktreeMaxDebounceMs?: number;
  /** Max wait ceiling for worktree debounce — forces a flush during sustained bursts. */
  worktreeMaxWaitMs?: number;
  /** Leading-edge fast path: when worktree events arrive after at least
   *  `worktreeQuietWindowMs` of flush-free quiet, the first flush fires after
   *  this short delay instead of `worktreeMinDebounceMs`, so an isolated edit
   *  surfaces almost immediately. A burst that keeps producing events resets
   *  the timer onto the adaptive trailing ramp, preserving coalescing. */
  worktreeLeadingDebounceMs?: number;
  /** Quiet period (since the last worktree flush) that re-arms the
   *  leading-edge fast path. Defaults to 2000ms. */
  worktreeQuietWindowMs?: number;
  /** Called when the recursive worktree watcher fails because of the Linux
   *  inotify watch limit (ENOSPC) or macOS FSEvents fd ceiling (EMFILE). */
  onWatcherFailed?: () => void;
  /** Called when the recursive worktree watcher fails specifically because of
   *  a Linux inotify limit: the per-user watches (ENOSPC) or instances
   *  (EMFILE). Fires in addition to `onWatcherFailed`. */
  onInotifyLimitReached?: (limit: InotifyLimit) => void;
  /** Called once the recursive worktree subscription is live. `start()`
   *  resolves before it is, and a startup failure arrives afterwards. */
  onWorktreeWatcherReady?: () => void;
  /** Called when the recursive worktree watcher fails specifically because of
   *  the macOS FSEvents file descriptor ceiling (EMFILE). Fires in addition to
   *  `onWatcherFailed`. */
  onEmfileLimitReached?: () => void;
  /**
   * Full ref the branch's upstream resolves to (`refs/remotes/origin/feature/x`).
   * Watched exactly, so a push to a nested or non-`origin` branch is seen
   * without a recursive watch over `refs/remotes` (#13400).
   */
  upstreamRef?: string | null;
}

// A ref git reported for `@{u}`; anything else must never become a watch path.
function isWatchableRef(ref: string): boolean {
  return ref.startsWith("refs/") && !ref.split("/").some((part) => part === "" || part === "..");
}

// git refuses ref names ending in `.lock`, so the suffix never hides a real
// ref. An unnamed event stays a signal: the platform couldn't say what changed.
function isLockFileName(changedFileName: string | Buffer | null): boolean {
  if (!changedFileName) return false;
  return changedFileName.toString().endsWith(".lock");
}

interface SubscriptionToken {
  readonly generation: number;
  retired: boolean;
}

/**
 * Parcel options for the recursive subscription: the `.git` pattern, which
 * also catches a nested repo's `.git` the literals never name, and the plan's
 * directories as literals, the only form Parcel turns into OS-level exclusions.
 */
function worktreeSubscribeOptions(plan: WorktreeIgnorePlan): { ignore: Array<string | RegExp> } {
  return { ignore: [WORKTREE_IGNORE_PATTERN, ...plan.excludedDirs] };
}

export class GitFileWatcher {
  private watchers: DirectoryWatchLease[] = [];
  private readonly watchedFilesByDirectory = new Map<string, Set<string>>();
  private readonly watcherByDirectory = new Map<string, DirectoryWatchLease>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private worktreeDebounceTimer: NodeJS.Timeout | null = null;
  private worktreeMaxWaitTimer: NodeJS.Timeout | null = null;
  private worktreeBurstCount = 0;
  private disposed = false;
  private worktreeSubscription: { unsubscribe(): Promise<void> } | null = null;
  /**
   * Fences the live subscription's callback. A swap retires the old one's
   * token: its failure can no longer fail the watcher, but its late events are
   * still real writes it saw before release. Closing bumps the generation,
   * which silences every token issued before.
   */
  private subscriptionToken: SubscriptionToken | null = null;
  private subscriptionGeneration = 0;
  /** The root the recursive subscription watches, once it has been chosen. */
  private watchRoot: string | null = null;
  /** What the live (or arming) subscription keeps out of its stream. */
  private ignorePlan: WorktreeIgnorePlan = EMPTY_IGNORE_PLAN;
  private ignorePlanRefreshTimer: NodeJS.Timeout | null = null;
  /** Aborts discovery's git spawns on dispose. Set while a refresh runs. */
  private ignorePlanController: AbortController | null = null;
  /** A trigger landed while a refresh ran; it gets its own once that ends. */
  private ignorePlanRefreshQueued = false;
  private lastIgnorePlanResolvedAt = Number.NEGATIVE_INFINITY;
  private ignorePlanReconcileTimer: NodeJS.Timeout | null = null;
  /** The plan last reported through `onWatchExclusionsChanged`. */
  private publishedIgnorePlan: WorktreeIgnorePlan | null = null;
  /** `promotableDirs` keyed by first path segment, for a cheap per-event lookup. */
  private promotableByFirstSegment = new Map<string, string[]>();
  private promotionCounts = new Map<string, number>();
  private promotionWindowStartedAt = 0;
  private readonly worktreePath: string;
  // Debounce policy is retimed in place by `updateDebouncePolicy` when the app
  // stops being watched, so these are not readonly. A timer already armed
  // keeps its original delay; the next event uses the new policy.
  private debounceMs: number;
  private worktreeMinDebounceMs: number;
  private worktreeMaxDebounceMs: number;
  private worktreeMaxWaitMs: number | undefined;
  private worktreeLeadingDebounceMs: number | undefined;
  private readonly worktreeQuietWindowMs: number;
  private lastWorktreeFlushAt = 0;
  /** Per-event ramp applied inside the min..max range. Private tuning constant. */
  private readonly worktreeDebounceRampMs = 10;
  private readonly onChange: () => void;
  private readonly onGitConfigChanged: (() => void) | undefined;
  private readonly onWorktreeFilesChanged:
    | ((affectedDirs: readonly string[] | null, pathMembershipChanged: boolean) => void)
    | undefined;
  private readonly onPathMembershipChanged: (() => void) | undefined;
  private readonly onWatchExclusionsChanged:
    | ((exclusions: WorktreeWatchExclusions) => void)
    | undefined;
  /** Set when the current (unflushed) burst touched `.git/config`. */
  private gitConfigChangePending = false;
  /** Set when the current git-internal burst may have moved path membership. */
  private gitMembershipChangePending = false;
  /**
   * Absolute paths seen in the current (unflushed) worktree burst, or `null`
   * once the burst is "unknown" — an overflow signal, an event without a
   * usable path, a path outside the worktree, or more paths than the cap. An
   * unknown burst always takes the full refresh.
   */
  private pendingWorktreePaths: Set<string> | null = new Set();
  /**
   * Paths in the current (unflushed) burst whose latest event was a delete.
   * git cannot type a path that is gone, so a directory-only rule (`.output/`)
   * reads as not ignored for it. Remembering that answer would refresh for every
   * later rebuild of a directory that is in fact ignored.
   */
  private pendingDeletedPaths = new Set<string>();
  /**
   * Whether the current (unflushed) burst carried anything but `update` events.
   * Sticky like an unknown burst. Only half the proof of a content-only burst:
   * Parcel folds a delete and re-create of one path into `update`, so the flush
   * still checks that every path is a regular file.
   */
  private pendingMembershipChange = false;
  /** Wall-clock time of the current burst's first event. */
  private worktreeBurstStartedAt = 0;
  /** Canonical form of `worktreePath`, when it differs (macOS /var -> /private/var). */
  private worktreeRealPath: string | null = null;
  /** Aborts the in-flight classification when it is superseded or disposed. */
  private classifyController: AbortController | null = null;
  /** Bumped on every flush and on disposal so a stale result cannot act. */
  private classifyGeneration = 0;
  private lastClassifyWarnAt = 0;
  private lastRescanWarnAt = Number.NEGATIVE_INFINITY;
  /** Rescan warnings swallowed by the throttle since the last one logged. */
  private suppressedRescanWarnings = 0;
  /**
   * Cached "does this repo contain tracked files that match an ignore rule?".
   * Dropped whenever a git-internal file changes, which is where `git add -f`
   * shows up (the index is watched). Null means "ask again on the next skip
   * opportunity".
   */
  private trackedIgnoredProbe: Promise<boolean> | null = null;
  /**
   * Paths a completed check-ignore reported as not ignored, so a burst naming
   * one can refresh without a spawn. Only this direction is remembered: a stale
   * entry costs an extra refresh and can never skip one, which is also why the
   * ignore sources nothing watches (`core.excludesFile`) are acceptable here.
   *
   * Replaced rather than cleared on invalidation: a classification holds the Set
   * it started with, so an answer that straddled the change lands in the retired
   * one.
   */
  private knownRelevantPaths = new Set<string>();
  /** Directory holding `.git/config` — always the common dir. */
  private gitConfigDir: string | null = null;
  /** Directory holding the shared `packed-refs` — always the common dir. */
  private packedRefsDir: string | null = null;
  private readonly onWatcherFailed: (() => void) | undefined;
  private readonly onInotifyLimitReached: ((limit: InotifyLimit) => void) | undefined;
  private readonly onWorktreeWatcherReady: (() => void) | undefined;
  private readonly onEmfileLimitReached: (() => void) | undefined;
  private readonly watchWorktree: boolean;
  private currentBranch?: string;
  private commonDir: string | null = null;
  private upstreamRef: string | null;
  /** The upstream ref file currently in a directory's tracked set. */
  private upstreamRefPath: string | null = null;
  /**
   * While the ref's directory doesn't exist: the nearest existing ancestor's
   * entry on the way down to it, so the push that creates the directory still
   * wakes a status pass, which then re-arms the exact ref.
   */
  private upstreamFallbackPath: string | null = null;

  constructor(options: GitFileWatcherOptions) {
    this.worktreePath = options.worktreePath;
    this.debounceMs = options.debounceMs;
    this.worktreeMinDebounceMs = options.worktreeMinDebounceMs ?? options.debounceMs;
    this.worktreeMaxDebounceMs = options.worktreeMaxDebounceMs ?? this.worktreeMinDebounceMs;
    this.worktreeMaxWaitMs = options.worktreeMaxWaitMs;
    this.worktreeLeadingDebounceMs = options.worktreeLeadingDebounceMs;
    this.worktreeQuietWindowMs = options.worktreeQuietWindowMs ?? 2_000;
    this.onChange = options.onChange;
    this.onGitConfigChanged = options.onGitConfigChanged;
    this.onWorktreeFilesChanged = options.onWorktreeFilesChanged;
    this.onPathMembershipChanged = options.onPathMembershipChanged;
    this.onWatchExclusionsChanged = options.onWatchExclusionsChanged;
    this.onWatcherFailed = options.onWatcherFailed;
    this.onInotifyLimitReached = options.onInotifyLimitReached;
    this.onWorktreeWatcherReady = options.onWorktreeWatcherReady;
    this.onEmfileLimitReached = options.onEmfileLimitReached;
    this.currentBranch = options.branch;
    this.upstreamRef = options.upstreamRef ?? null;
    this.watchWorktree = options.watchWorktree ?? false;
  }

  /**
   * Retime the debounce policy on a running watcher. Cheaper and safer than
   * disposing and re-arming: no directory re-walk, and no window in which an
   * event lands with nothing listening. In-flight timers keep the delay they
   * were armed with — at most one more burst reports at the old cadence.
   */
  updateDebouncePolicy(policy: {
    debounceMs: number;
    worktreeMinDebounceMs: number;
    worktreeMaxDebounceMs: number;
    worktreeMaxWaitMs: number | undefined;
    worktreeLeadingDebounceMs: number | undefined;
  }): void {
    this.debounceMs = policy.debounceMs;
    this.worktreeMinDebounceMs = policy.worktreeMinDebounceMs;
    this.worktreeMaxDebounceMs = policy.worktreeMaxDebounceMs;
    this.worktreeMaxWaitMs = policy.worktreeMaxWaitMs;
    this.worktreeLeadingDebounceMs = policy.worktreeLeadingDebounceMs;
  }

  async start(): Promise<boolean> {
    if (this.disposed) {
      return false;
    }

    const gitDir = await getGitDir(this.worktreePath, { cache: true, logErrors: false });
    if (this.disposed || !gitDir) {
      return false;
    }

    try {
      const commonDir = await this.resolveCommonDir(gitDir);
      // Re-check after the async resolution: a dispose() during the await
      // must not arm watchers that nothing will ever close.
      if (this.disposed) {
        return false;
      }
      const headPath = pathJoin(gitDir, "HEAD");

      this.watchFile(headPath);
      const packedRefsPath = pathJoin(commonDir, PACKED_REFS_FILE_NAME);
      // The directory `watchFile` will report events from: a `commondir` read
      // with a trailing separator keeps it, and the join drops it.
      this.packedRefsDir = dirname(packedRefsPath);
      this.watchFile(packedRefsPath);
      this.watchFile(pathJoin(commonDir, "logs", "HEAD"));
      // Watch .git/config so `git push -u` / `git branch --set-upstream-to`
      // triggers a poll deterministically — without this the new tracking
      // info from `git status` only surfaces on the next timed poll.
      // Also the file `git remote add` writes, which is what drives
      // onGitConfigChanged (#11155).
      this.gitConfigDir = commonDir;
      this.watchFile(pathJoin(commonDir, GIT_CONFIG_FILE_NAME));
      // Repo-local ignore rules: an edit here changes both `git status` and the
      // file-search listing without touching the working tree. Silently absent
      // when a repo was created without the template's `info/` directory.
      this.watchFile(pathJoin(commonDir, "info", "exclude"));

      // For linked worktrees, the per-worktree reflog lives under gitDir, not commonDir.
      // Watch it so branch changes in linked worktrees trigger the onChange callback.
      // Normalize both paths before comparing to avoid false mismatches from trailing
      // slashes or non-canonical separators.
      if (pathNormalize(gitDir) !== pathNormalize(commonDir)) {
        this.watchFile(pathJoin(gitDir, "logs", "HEAD"));
      }

      if (this.currentBranch) {
        const branchRefPath = pathJoin(commonDir, "refs", "heads", this.currentBranch);
        this.watchFile(branchRefPath);
      }

      // Track rebase/merge/cherry-pick/revert sentinel files so the watcher
      // wakes immediately when an operation starts or finishes. The sentinels
      // live in gitDir alongside HEAD, so this reuses the existing dir watcher.
      for (const sentinelName of OPERATION_SENTINEL_NAMES) {
        this.watchFile(pathJoin(gitDir, sentinelName));
      }

      // Watch .git/index so external `git add` from a terminal triggers an
      // event-based refresh instead of waiting for the next timed poll.
      // matchesTrackedFile() already covers the index.lock → index rename
      // pattern git uses for atomic index writes.
      this.watchFile(pathJoin(gitDir, "index"));

      // Watch loose remote-tracking refs under refs/remotes/origin so an
      // external `git fetch` — from a terminal, or any tool outside Daintree's
      // own fetch scheduler — that advances origin/<branch> triggers a status
      // pass. The behind-count then updates, driving the forge-count recheck
      // (#11151). Non-recursive on purpose: the default branch's ref (e.g.
      // refs/remotes/origin/main) sits at the top level here, and recursive
      // fs.watch is unreliable and inotify-limit-prone on Linux. packed-refs
      // (watched above) covers the post-`git gc` packed case; nested
      // feature-branch remote refs don't affect the repo-level toolbar counts.
      this.watchRemoteRefsDir(pathJoin(commonDir, "refs", "remotes", "origin"));

      this.commonDir = commonDir;
      this.armUpstreamRef();

      if (this.watchWorktree) {
        // Resolve the canonical root once so burst paths can be proved to live
        // inside this worktree. macOS FSEvents reports realpath'd paths, so a
        // worktree reached through a symlinked ancestor (/var -> /private/var,
        // the shape every temp-dir fixture has) yields events that match
        // neither the configured root nor each other. Best-effort: a failure
        // costs the optimisation for this watcher, never the watching.
        try {
          const resolved = await realpath(this.worktreePath);
          this.worktreeRealPath = resolved === this.worktreePath ? null : resolved;
        } catch {
          this.worktreeRealPath = null;
        }
        if (this.disposed) {
          return false;
        }
        // FSEvents reports canonical paths, and Parcel only applies its globs
        // to events under the root it was given — so a root reached through a
        // symlinked ancestor had every glob skipped natively, and each write
        // under a nested node_modules or dist still reached this process.
        const watchRoot =
          process.platform === "darwin"
            ? (this.worktreeRealPath ?? this.worktreePath)
            : this.worktreePath;
        const controller = new AbortController();
        this.ignorePlanController = controller;
        let plan: WorktreeIgnorePlan;
        try {
          plan = await resolveWorktreeIgnorePlan(this.worktreePath, watchRoot, controller.signal);
        } finally {
          // The arm's discovery doesn't start the spacing: an install that
          // begins right after it should be named within the debounce.
          if (this.ignorePlanController === controller) this.ignorePlanController = null;
        }
        if (this.disposed) {
          return false;
        }
        this.watchRoot = watchRoot;
        // Fire-and-forget: subscribe() schedules the platform watcher
        // asynchronously. Startup failures (ENOSPC, EMFILE) route through
        // onWatcherFailed / onInotifyLimitReached / onEmfileLimitReached
        // callbacks when the Promise rejects. WatcherController.handleWatcherFailed()
        // is already designed for async callback delivery.
        this.startWorktreeWatcher(watchRoot, plan);
      } else if (!this.disposed) {
        // Git-only coverage is live. Whatever moved the index or HEAD while no
        // watcher held it — a checkout racing the rotation that replaced the
        // previous watcher, whose pending debounce died with it — is
        // unaccounted for. The recursive mode says the same at readiness.
        this.onPathMembershipChanged?.();
      }

      return true;
    } catch (error) {
      logWarn("Failed to start git file watcher", {
        path: this.worktreePath,
        error: (error as Error).message,
      });
      this.closeWatchers();
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.closeWatchers();
  }

  /**
   * Point the upstream-ref watch at a new ref, or drop it. Also retries a
   * watch whose directory didn't exist yet, so callers can re-assert the same
   * ref on every status pass.
   */
  setUpstreamRef(ref: string | null): void {
    this.upstreamRef = ref;
    if (this.disposed || this.commonDir === null) return;
    this.armUpstreamRef();
  }

  private armUpstreamRef(): void {
    const ref = this.upstreamRef;
    const commonDir = this.commonDir;
    const nextPath =
      ref !== null && commonDir !== null && isWatchableRef(ref)
        ? pathJoin(commonDir, ...ref.split("/"))
        : null;
    if (nextPath === this.upstreamRefPath && this.upstreamFallbackPath === null) return;

    // The new watch goes in before the old one comes out, so a ref moving
    // within one directory keeps that directory's handle.
    const previousPath = this.upstreamRefPath !== nextPath ? this.upstreamRefPath : null;
    if (nextPath !== null && commonDir !== null) this.armUpstreamPath(nextPath, commonDir);
    else this.releaseUpstreamFallback();
    if (previousPath !== null) {
      this.releaseWatchedFile(previousPath);
      if (this.upstreamRefPath === previousPath) this.upstreamRefPath = null;
    }
  }

  private armUpstreamPath(path: string, commonDir: string): void {
    // The fallback already holds this exact entry (the directory it waited
    // for is the ref itself): take it over rather than release it.
    if (path === this.upstreamFallbackPath) {
      this.upstreamRefPath = path;
      this.upstreamFallbackPath = null;
      return;
    }
    // Already watched for another reason (a local upstream on the current
    // branch's ref): covered, and never ours to release.
    if (this.watchedFilesByDirectory.get(dirname(path))?.has(basename(path))) {
      this.releaseUpstreamFallback();
      return;
    }
    if (this.claimWatchedFile(path)) {
      this.upstreamRefPath = path;
      this.releaseUpstreamFallback();
      return;
    }

    // Absent directory (a packed ref, or one never fetched). Watch the nearest
    // ancestor that exists — non-recursively, for the one child on the way
    // down — no higher than refs/.
    const boundary = pathJoin(commonDir, "refs");
    let missing = dirname(path);
    while (missing !== boundary && dirname(missing) !== missing) {
      if (missing === this.upstreamFallbackPath) return;
      if (this.claimWatchedFile(missing)) {
        this.releaseUpstreamFallback();
        this.upstreamFallbackPath = missing;
        return;
      }
      missing = dirname(missing);
    }
  }

  /**
   * Add `filePath` to its directory's watch and report whether this call owns
   * the entry. A name already tracked for another reason is never claimed, so
   * releasing a claim can't stop that other watch.
   */
  private claimWatchedFile(filePath: string): boolean {
    if (this.watchedFilesByDirectory.get(dirname(filePath))?.has(basename(filePath))) {
      return false;
    }
    this.watchFile(filePath);
    return this.watchedFilesByDirectory.get(dirname(filePath))?.has(basename(filePath)) ?? false;
  }

  private releaseUpstreamFallback(): void {
    if (this.upstreamFallbackPath === null) return;
    this.releaseWatchedFile(this.upstreamFallbackPath);
    this.upstreamFallbackPath = null;
  }

  // Drops the name, and the directory's watch with it once nothing in it is
  // tracked — an unnamed event would otherwise still wake the pass for it.
  private releaseWatchedFile(filePath: string): void {
    const watchDir = dirname(filePath);
    const tracked = this.watchedFilesByDirectory.get(watchDir);
    if (!tracked) return;
    tracked.delete(basename(filePath));
    if (tracked.size > 0) return;
    const watcher = this.watcherByDirectory.get(watchDir);
    this.watchedFilesByDirectory.delete(watchDir);
    this.watcherByDirectory.delete(watchDir);
    if (!watcher) return;
    this.watchers = this.watchers.filter((w) => w !== watcher);
    watcher.close();
  }

  private closeWatchers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.worktreeDebounceTimer) {
      clearTimeout(this.worktreeDebounceTimer);
      this.worktreeDebounceTimer = null;
    }
    if (this.worktreeMaxWaitTimer) {
      clearTimeout(this.worktreeMaxWaitTimer);
      this.worktreeMaxWaitTimer = null;
    }
    this.worktreeBurstCount = 0;
    this.gitConfigChangePending = false;
    this.gitMembershipChangePending = false;
    this.pendingMembershipChange = false;
    // Retire any in-flight classification: the generation bump makes its
    // result inert, and the abort stops the subprocess rather than leaving it
    // to run out its deadline against a worktree nobody is watching.
    this.abortClassification();
    this.pendingWorktreePaths = new Set();
    this.pendingDeletedPaths = new Set();
    this.invalidateIgnoreAnswers();

    for (const watcher of this.watchers) {
      watcher.close();
    }

    this.watchers = [];
    this.watchedFilesByDirectory.clear();
    this.watcherByDirectory.clear();
    this.upstreamRefPath = null;
    this.upstreamFallbackPath = null;

    if (this.ignorePlanRefreshTimer) {
      clearTimeout(this.ignorePlanRefreshTimer);
      this.ignorePlanRefreshTimer = null;
    }
    if (this.ignorePlanReconcileTimer) {
      clearTimeout(this.ignorePlanReconcileTimer);
      this.ignorePlanReconcileTimer = null;
    }
    this.ignorePlanController?.abort();
    this.ignorePlanController = null;
    this.ignorePlanRefreshQueued = false;
    this.publishedIgnorePlan = null;
    this.subscriptionGeneration++;
    if (this.subscriptionToken) {
      this.subscriptionToken.retired = true;
      this.subscriptionToken = null;
    }

    if (this.worktreeSubscription) {
      this.worktreeSubscription.unsubscribe().catch(() => {
        // Subscription already torn down (double-close or native teardown race)
      });
      this.worktreeSubscription = null;
    }
  }

  private async resolveCommonDir(gitDir: string): Promise<string> {
    try {
      const commondirPath = pathJoin(gitDir, "commondir");
      const commondir = (await readFile(commondirPath, "utf-8")).trim();
      return isAbsolute(commondir) ? commondir : pathJoin(gitDir, commondir);
    } catch {
      return gitDir;
    }
  }

  private startWorktreeWatcher(watchRoot: string, plan: WorktreeIgnorePlan): void {
    // The recursive watcher is a dirty signal, never the authoritative state:
    // native queues can overflow or coalesce events on every platform. A null
    // filename from Windows fs.watch becomes a root-level dirty signal in the
    // adapter; Parcel's Linux inotify backend can still drop an overflow
    // silently. WorktreeMonitor's five-minute heartbeat bounds any missed
    // change. On macOS, the primary overflow trigger — libuv FSEvents
    // per-directory fd exhaustion — is eliminated by the single-stream-per-
    // subtree design.
    const token = this.issueSubscriptionToken();
    this.subscriptionToken = token;
    this.ignorePlan = plan;
    subscribeParcelWatcher(watchRoot, this.worktreeCallback(token), worktreeSubscribeOptions(plan))
      .then((sub) => {
        if (this.disposed || token.retired) {
          sub.unsubscribe().catch(() => {});
        } else {
          this.worktreeSubscription = sub;
          this.applyIgnorePlan(plan);
          // Nothing was watching the working tree until now — at startup, after
          // a pause, a failure or an elevation — so whatever the listing was
          // built from may already be stale. Before the readiness notice, so a
          // listener disposing this watcher cannot swallow it.
          this.onPathMembershipChanged?.();
          if (this.disposed) return;
          this.onWorktreeWatcherReady?.();
          if (this.disposed) return;
          // A trigger that landed while this armed — a force-add after the
          // veto read the index — gets its discovery now.
          if (this.ignorePlanRefreshQueued) {
            this.ignorePlanRefreshQueued = false;
            this.scheduleIgnorePlanRefresh();
          }
        }
      })
      .catch((error: unknown) => {
        if (token.retired) return;
        this.handleWorktreeWatcherError(error, "startup");
      });
  }

  private issueSubscriptionToken(): SubscriptionToken {
    return { generation: this.subscriptionGeneration, retired: false };
  }

  private worktreeCallback(token: SubscriptionToken) {
    return (err: Error | null, events: readonly WorktreeEvent[] | null | undefined): void => {
      if (token.generation !== this.subscriptionGeneration) return;
      if (err) {
        // A swapped-out stream can't fail the watcher, but events it dropped
        // before release were still lost.
        if (token.retired && !isRescanRequest(err.message ?? "")) return;
        this.handleWorktreeWatcherError(err, "runtime");
        return;
      }
      if (this.disposed || !events || events.length === 0) return;
      // The batch drives two things: its size preserves the burstCount
      // adaptive debounce ramp (100 files in a batch -> burstCount=100 ->
      // maxDebounce) while the timer is still cleared/set once per batch,
      // and its paths let the flush decide whether the burst can affect
      // tracked status at all (#12235).
      this.handleWorktreeChange(events);
    };
  }

  /** Make `plan` the one in force and tell the listener what it hides. */
  private applyIgnorePlan(plan: WorktreeIgnorePlan): void {
    this.ignorePlan = plan;
    // Evidence toward a slot survives a rediscovery that keeps the directory
    // delivered; a sustained writer would otherwise never reach the threshold.
    const promotable = new Set(plan.promotableDirs);
    this.promotionCounts = new Map(
      [...this.promotionCounts].filter(([dir]) => promotable.has(dir))
    );
    this.armIgnorePlanReconcile(plan);
    const index = new Map<string, string[]>();
    for (const dir of plan.promotableDirs) {
      const first = dir.split("/", 1)[0];
      const bucket = index.get(first);
      if (bucket) bucket.push(dir);
      else index.set(first, [dir]);
    }
    this.promotableByFirstSegment = index;
    const published = this.publishedIgnorePlan;
    if (published !== null && sameExclusions(published, plan)) return;
    this.publishedIgnorePlan = plan;
    try {
      this.onWatchExclusionsChanged?.(toWatchExclusions(plan));
    } catch (error) {
      logWarn("Watch exclusions listener threw", {
        path: this.worktreePath,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Ask for a fresh discovery of what git ignores. Coalesced, and spaced at
   * least `IGNORE_PLAN_REFRESH_MIN_INTERVAL_MS` from the last one: every
   * trigger is a hint that the set may have moved, never proof that it did.
   */
  private scheduleIgnorePlanRefresh(): void {
    if (this.disposed || this.ignorePlanRefreshTimer) return;
    // Arming, or a refresh in flight: it may have read the index before this
    // trigger moved it, so ask again once it settles.
    if (this.ignorePlanController || this.worktreeSubscription === null) {
      this.ignorePlanRefreshQueued = true;
      return;
    }
    const delay = Math.max(
      IGNORE_PLAN_REFRESH_DEBOUNCE_MS,
      this.lastIgnorePlanResolvedAt + IGNORE_PLAN_REFRESH_MIN_INTERVAL_MS - Date.now()
    );
    this.ignorePlanRefreshTimer = setTimeout(() => {
      this.ignorePlanRefreshTimer = null;
      void this.refreshIgnorePlan();
    }, delay);
  }

  private armIgnorePlanReconcile(plan: WorktreeIgnorePlan): void {
    if (this.ignorePlanReconcileTimer) {
      clearTimeout(this.ignorePlanReconcileTimer);
      this.ignorePlanReconcileTimer = null;
    }
    // Excluding only `.git` hides nothing a rule could stop covering.
    if (toWatchExclusions(plan).dirs.length === 0) return;
    this.ignorePlanReconcileTimer = setTimeout(() => {
      this.ignorePlanReconcileTimer = null;
      this.scheduleIgnorePlanRefresh();
    }, IGNORE_PLAN_RECONCILE_MS);
    this.ignorePlanReconcileTimer.unref?.();
  }

  private async refreshIgnorePlan(): Promise<void> {
    const watchRoot = this.watchRoot;
    if (this.disposed || watchRoot === null || this.worktreeSubscription === null) return;
    const controller = new AbortController();
    this.ignorePlanController = controller;
    try {
      const plan = await resolveWorktreeIgnorePlan(this.worktreePath, watchRoot, controller.signal);
      this.lastIgnorePlanResolvedAt = Date.now();
      if (this.disposed || controller.signal.aborted || this.worktreeSubscription === null) return;
      if (sameExclusions(plan, this.ignorePlan)) {
        this.applyIgnorePlan(plan);
        return;
      }
      await this.swapWorktreeSubscription(watchRoot, plan, controller.signal);
    } catch (error) {
      logWarn("Worktree watch exclusions could not be refreshed", {
        path: this.worktreePath,
        error: (error as Error)?.message ?? String(error),
      });
    } finally {
      // A refresh that failed or skipped applying its plan must not end the
      // periodic reconcile that may have started it.
      if (!this.disposed && this.ignorePlanReconcileTimer === null) {
        this.armIgnorePlanReconcile(this.ignorePlan);
      }
      if (this.ignorePlanController === controller) {
        this.ignorePlanController = null;
        if (this.ignorePlanRefreshQueued) {
          this.ignorePlanRefreshQueued = false;
          this.scheduleIgnorePlanRefresh();
        }
      }
    }
  }

  /**
   * Re-arm with new exclusions. On macOS without a gap: the replacement goes
   * live before the old stream is released, so a write between the two is
   * heard by at least one of them; both may report it, which only costs a
   * coalesced flush. A replacement that fails to arm leaves the old stream in
   * place, still healthy but with stale exclusions, and tries again later if
   * it was meant to uncover something.
   *
   * Linux releases first. Parcel caches a root's directory tree, read with
   * the ignores of whichever subscription built it, and a replacement arming
   * while the old one holds it would install no inotify watch under a
   * directory that just stopped being excluded. The gap is reported as an
   * unknown burst, and a replacement that fails there is a watcher failure.
   */
  private async swapWorktreeSubscription(
    watchRoot: string,
    plan: WorktreeIgnorePlan,
    signal: AbortSignal
  ): Promise<void> {
    const releaseFirst = process.platform === "linux";
    const previous = this.worktreeSubscription;
    if (previous === null) return;
    const previousPlan = this.ignorePlan;
    const token = this.issueSubscriptionToken();
    if (releaseFirst) {
      if (this.subscriptionToken) this.subscriptionToken.retired = true;
      this.subscriptionToken = null;
      this.worktreeSubscription = null;
      try {
        await previous.unsubscribe();
      } catch (error) {
        // Parcel can throw before letting go of the cached tree, and a
        // replacement built on it would watch nothing it just uncovered.
        if (this.disposed || signal.aborted) return;
        this.handleWorktreeWatcherError(error, "startup");
        return;
      }
      if (this.disposed || signal.aborted) return;
    }
    let sub: { unsubscribe(): Promise<void> };
    try {
      sub = await subscribeParcelWatcher(
        watchRoot,
        this.worktreeCallback(token),
        worktreeSubscribeOptions(plan)
      );
    } catch (error) {
      token.retired = true;
      if (this.disposed || signal.aborted) return;
      if (releaseFirst) {
        this.handleWorktreeWatcherError(error, "startup");
        return;
      }
      logWarn("Worktree watcher kept its exclusions after a re-arm failed", {
        path: this.worktreePath,
        error: (error as Error)?.message ?? String(error),
      });
      // Queued behind this refresh, so it waits out the minimum interval.
      if (ignorePlanExpandsCoverage(previousPlan, plan)) this.scheduleIgnorePlanRefresh();
      return;
    }
    if (
      this.disposed ||
      signal.aborted ||
      (!releaseFirst && this.worktreeSubscription !== previous)
    ) {
      token.retired = true;
      sub.unsubscribe().catch(() => {});
      return;
    }
    if (this.subscriptionToken) this.subscriptionToken.retired = true;
    this.subscriptionToken = token;
    this.worktreeSubscription = sub;
    if (!releaseFirst) previous.unsubscribe().catch(() => {});
    this.applyIgnorePlan(plan);
    // Writes in the gap, in a directory that was unheard until now, or still
    // buffered inside the released stream are unknown.
    this.handleWorktreeChange(null);
    // A rule edited in the gap reached neither stream, and one delivered while
    // that unknown burst is pending is folded into it unread.
    this.scheduleIgnorePlanRefresh();
  }

  /**
   * Count events under ignored directories that are still delivered, and
   * promote one that keeps the stream busy into an exclusion slot. Runs per
   * event before collection can stop reading paths, with one map lookup each.
   */
  private countPromotableEvents(events: readonly WorktreeEvent[]): void {
    const root = this.watchRoot;
    if (root === null || this.promotableByFirstSegment.size === 0) return;
    const now = Date.now();
    if (now - this.promotionWindowStartedAt > PROMOTION_WINDOW_MS) {
      this.promotionCounts = new Map();
      this.promotionWindowStartedAt = now;
    }
    const prefix = root.endsWith(pathSep) ? root : root + pathSep;
    for (const event of events) {
      const path = event?.path;
      if (typeof path !== "string" || !path.startsWith(prefix)) continue;
      let relative = path.slice(prefix.length);
      if (pathSep === "\\") relative = relative.replaceAll("\\", "/");
      const slash = relative.indexOf("/");
      const bucket = this.promotableByFirstSegment.get(
        slash === -1 ? relative : relative.slice(0, slash)
      );
      if (!bucket) continue;
      const dir = bucket.find((candidate) => isWithinDirectory(relative, candidate));
      if (dir === undefined) continue;
      const count = (this.promotionCounts.get(dir) ?? 0) + 1;
      this.promotionCounts.set(dir, count);
      if (
        count === PROMOTION_EVENT_THRESHOLD &&
        hasFreeHotSlot(this.worktreePath, this.ignorePlan)
      ) {
        promoteHotDirectory(this.worktreePath, dir);
        this.scheduleIgnorePlanRefresh();
      }
    }
  }

  private handleWorktreeWatcherError(error: unknown, phase: "startup" | "runtime"): void {
    if (this.disposed) return;
    const err = error as NodeJS.ErrnoException;
    const code = err?.code;
    const message = err?.message ?? "";

    // @parcel/watcher rejects with a bare Error naming the failed call —
    // "inotify_add_watch on '<dir>' failed: No space left on device" — and no
    // errno code, so the code alone never matched the real limit.
    const isInotifyLimit =
      code === "ENOSPC" || /inotify\w*.*No space left on device/i.test(message);
    if (process.platform === "linux" && isInotifyLimit) {
      logWarn(LINUX_INOTIFY_LIMIT_HELP, { path: this.worktreePath });
      this.onInotifyLimitReached?.("watches");
      this.onWatcherFailed?.();
      return;
    }

    // No inotify instance could be opened: Parcel's own "Unable to initialize
    // inotify" or subscribeParcelWatcher refusing to let Parcel block on it.
    // EMFILE is the per-user instance limit — parcel's strerror says "Too many
    // open files"; ENFILE ("... in system") and ENOMEM are not, so raising
    // max_user_instances wouldn't help them.
    const isInstanceLimit =
      /Unable to initialize inotify/i.test(message) &&
      (code === "EMFILE" ||
        /max_user_instances/.test(message) ||
        /Too many open files$/i.test(message.trim()));
    if (process.platform === "linux" && isInstanceLimit) {
      logWarn(LINUX_INOTIFY_INSTANCE_LIMIT_HELP, { path: this.worktreePath, error: message });
      this.onInotifyLimitReached?.("instances");
      this.onWatcherFailed?.();
      return;
    }

    if (process.platform === "darwin") {
      // The parcel file watcher uses native FSEvents directly (no per-directory
      // fd) so EMFILE from per-directory exhaustion is eliminated. The check
      // stays for the rare case where the system-wide fd ceiling is hit
      // (FSEventStreamStart returns a CoreServices error string, not an
      // errno code). Primary gate on .code === 'EMFILE'; fallback to
      // message matching for platform-error-string variants.
      const isEmfile = code === "EMFILE" || /file.*descriptor|descriptor.*limit/i.test(message);
      if (isEmfile) {
        logWarn(MACOS_EMFILE_LIMIT_HELP, { path: this.worktreePath });
        this.onEmfileLimitReached?.();
        this.onWatcherFailed?.();
        return;
      }
    }

    // A rescan request only arrives through a live subscription's callback; a
    // startup rejection carrying the same words means no stream was ever
    // established, so it falls through to the failure path.
    if (phase === "runtime" && isRescanRequest(message)) {
      this.warnRescanRequest(message);
      // @parcel/watcher has two error channels and they mean opposite things.
      // This one is `EventList::error()` (macOS FSEvents `MustScanSubDirs`),
      // delivered through `Watcher::triggerCallbacks` — the callbacks stay
      // installed and the stream keeps running. It reports dropped events, not
      // a dead watcher. Tearing the subscription down here would rebuild a
      // healthy FSEvents stream under exactly the file churn that provokes the
      // overflow, and would burn the controller's bounded re-arm budget until
      // the worktree stranded on the git-only fallback. Events WERE lost
      // though, so force a refresh instead of ignoring it — through the
      // worktree path, not the git-internal one: what overflowed was
      // working-tree writes, and `flushWorktreeChange` fires both the
      // raw-filesystem signal the file browser reads and the git-status
      // recompute. `handleGitFileChange` would only do the latter, leaving
      // writes to gitignored paths invisible (#11330).
      //
      // `null` rather than an empty batch: events were LOST, so the burst's
      // paths are unknowable and the flush must not classify it as skippable.
      this.handleWorktreeChange(null);
      // What overflowed may be an ignored directory discovery hasn't named yet.
      this.scheduleIgnorePlanRefresh();
      return;
    }

    logWarn(`Worktree recursive watcher error (${phase})`, {
      path: this.worktreePath,
      error: message,
    });

    // Parcel's fatal channel clears its callbacks; the Windows adapter forwards
    // fs.watch's runtime error channel. Either means the subscription is no
    // longer trustworthy. Runtime failures therefore have to downgrade, not
    // just startup ones: leaving a dead watcher in place let the controller
    // keep claiming "recursive" (and its 5-minute heartbeat cadence) over a
    // watcher observing nothing (#12042). Deliberately not gated on errno —
    // Windows reports its failure modes (ReadDirectoryChangesW buffer overflow,
    // an AV/indexer lock, an ancestor rename) as message-only errors, so matching
    // codes would leave the reporting platform uncovered. The linux/darwin
    // branches above stay for their user-facing limit messaging, not for the
    // downgrade itself.
    this.onWatcherFailed?.();
  }

  /**
   * Watch refs/remotes/origin for loose-ref writes from a fetch and route them
   * through the fast debounce. Unlike `watchFile`, any ref name in the
   * directory is a conservative "refs may have moved" signal, but lock files
   * are not: git 2.48+ takes `HEAD.lock` on every `git fetch <remote>` to
   * follow the remote HEAD, even when no ref moves, and every watched worktree
   * shares this directory (#16677). A committed write renames its lock onto
   * the ref's own name and a deletion removes that name, so a moved ref always
   * reports a non-lock event.
   */
  private watchRemoteRefsDir(dirPath: string): void {
    try {
      // A fetch moves remote-tracking refs and nothing in the working tree, so
      // this is the one git-internal signal that never reports membership.
      const watcher = watchDirectory(
        dirPath,
        (_eventType, changedFileName) => {
          if (isLockFileName(changedFileName)) return;
          this.handleGitFileChange({ pathMembership: false });
        },
        (error) => {
          logWarn("Git remote-refs watcher error", {
            path: dirPath,
            error: error.message,
          });
        }
      );

      this.watchers.push(watcher);
    } catch {
      // The directory may not exist yet (no fetch has written loose remote
      // refs, or they are all packed). Silent fallback: a fetch that packs its
      // refs rewrites the watched packed-refs, and Daintree's own
      // fetch-triggered status refresh and the timed poll cover the rest.
    }
  }

  private watchFile(filePath: string): void {
    const watchDir = dirname(filePath);
    const fileName = basename(filePath);
    const watchedFiles = this.watchedFilesByDirectory.get(watchDir);

    if (watchedFiles) {
      watchedFiles.add(fileName);
      return;
    }

    try {
      const trackedFiles = new Set<string>([fileName]);
      const watcher = watchDirectory(
        watchDir,
        (_eventType, changedFileName) => {
          if (this.shouldHandleDirectoryEvent(watchDir, changedFileName, trackedFiles)) {
            if (this.isGitConfigEvent(watchDir, changedFileName)) {
              this.gitConfigChangePending = true;
            }
            this.handleGitFileChange();
          }
        },
        (error) => {
          logWarn("Git directory watcher error", {
            path: watchDir,
            error: error.message,
          });
        }
      );

      this.watchers.push(watcher);
      this.watchedFilesByDirectory.set(watchDir, trackedFiles);
      this.watcherByDirectory.set(watchDir, watcher);
    } catch {
      // Silent fallback to polling
    }
  }

  private shouldHandleDirectoryEvent(
    watchDir: string,
    changedFileName: string | Buffer | null,
    trackedFiles: Set<string>
  ): boolean {
    if (!changedFileName) {
      return true;
    }

    // Every ref transaction takes `packed-refs.lock`, even a commit that only
    // writes its own loose ref, and every worktree of the repository watches
    // the common dir (#16678). A real rewrite renames the lock onto
    // `packed-refs`, so the final name still reports it.
    const inPackedRefsDir =
      this.packedRefsDir !== null && pathNormalize(watchDir) === pathNormalize(this.packedRefsDir);
    const changedName = changedFileName.toString().replaceAll("\\", "/");
    for (const trackedFile of trackedFiles) {
      const matchLock = !(inPackedRefsDir && trackedFile === PACKED_REFS_FILE_NAME);
      if (this.matchesTrackedFile(changedName, trackedFile, matchLock)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Whether a directory event names `.git/config` (or its `.lock` twin — git
   * writes the file lock-then-rename, so both land in the burst). Only the
   * common dir holds the config, so events from the per-worktree gitDir are
   * never config writes even when a same-named file appears there.
   */
  private isGitConfigEvent(watchDir: string, changedFileName: string | Buffer | null): boolean {
    if (this.gitConfigDir === null) return false;
    if (pathNormalize(watchDir) !== pathNormalize(this.gitConfigDir)) return false;
    // A null filename means the platform couldn't say what changed. Treat it as
    // possibly-config: the probe it triggers re-reads the remotes and emits
    // nothing when they're unchanged, so a false positive costs one git spawn,
    // while a false negative would silently strand the toolbar pills.
    if (!changedFileName) return true;
    const changedName = changedFileName.toString().replaceAll("\\", "/");
    return this.matchesTrackedFile(changedName, GIT_CONFIG_FILE_NAME);
  }

  private matchesTrackedFile(changedName: string, trackedFile: string, matchLock = true): boolean {
    if (changedName === trackedFile || changedName.endsWith(`/${trackedFile}`)) {
      return true;
    }
    if (!matchLock) {
      return false;
    }
    const lockName = `${trackedFile}.lock`;
    return changedName === lockName || changedName.endsWith(`/${lockName}`);
  }

  /** Handle git-internal file changes (HEAD, refs, reflog). Fast debounce. */
  private handleGitFileChange({ pathMembership = true }: { pathMembership?: boolean } = {}): void {
    if (this.disposed) {
      return;
    }

    // Index, HEAD, config and exclude writes can all move the listing without
    // one working-tree event: `git rm --cached` of an ignored file, `git add -f`,
    // a new exclude rule. Not worth telling apart from a commit's reflog write,
    // which is rare next to the content saves this exists to keep cheap.
    if (pathMembership) {
      this.gitMembershipChangePending = true;
      // `info/exclude`, `core.excludesFile` in the config, or a commit that
      // starts or stops tracking a path under an ignored directory.
      this.scheduleIgnorePlanRefresh();
    }

    // A git-internal write is where the tracked/ignored overlap can change:
    // `git add -f` of an ignored file writes the index, and a checkout can
    // move a tracked file into an ignored directory. Drop the cached answers
    // rather than reasoning about which write it was.
    this.invalidateIgnoreAnswers();

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.disposed) return;
      // Read and clear before the callbacks: a config write landing while they
      // run belongs to the next burst, not this one.
      const configChanged = this.gitConfigChangePending;
      this.gitConfigChangePending = false;
      const membershipChanged = this.gitMembershipChangePending;
      this.gitMembershipChangePending = false;
      if (membershipChanged) this.onPathMembershipChanged?.();
      if (this.disposed) return;
      this.onChange();
      if (configChanged) {
        this.onGitConfigChanged?.();
      }
    }, this.debounceMs);
  }

  /**
   * Handle working tree file changes with an adaptive debounce. The first event
   * in a burst fires at `worktreeMinDebounceMs`; each subsequent event adds
   * `worktreeDebounceRampMs` to the pending delay up to `worktreeMaxDebounceMs`.
   * A `worktreeMaxWaitMs` ceiling forces a flush during sustained bursts.
   * With `worktreeLeadingDebounceMs` set, a burst that starts after a quiet
   * period flushes on the short leading delay instead — an isolated save
   * surfaces near-instantly, while continued events replace the leading timer
   * with the trailing ramp so real bursts still coalesce.
   *
   * `events` is the raw batch: its length drives the ramp exactly as the old
   * count did, and its paths accumulate for the flush's ignore classification.
   * `null` means the paths are unknowable (overflow/rescan) and forces the
   * full refresh.
   */
  private handleWorktreeChange(events: readonly WorktreeEvent[] | null = null): void {
    if (this.disposed) {
      return;
    }

    // A null batch is the overflow/rescan signal: something happened but what
    // is unknowable, so the burst can never be proved skippable. An empty array
    // is not reachable from the subscribe callback (it returns early), and is
    // treated as one anonymous event to preserve the old default of 1.
    const eventCount = events === null ? 1 : Math.max(1, events.length);
    if (events !== null) this.countPromotableEvents(events);
    this.collectWorktreePaths(events);

    const burstStart = this.worktreeBurstCount === 0;
    if (burstStart) this.worktreeBurstStartedAt = Date.now();
    this.worktreeBurstCount += eventCount;
    let delay = Math.min(
      this.worktreeMaxDebounceMs,
      this.worktreeMinDebounceMs + (this.worktreeBurstCount - 1) * this.worktreeDebounceRampMs
    );
    if (
      burstStart &&
      this.worktreeLeadingDebounceMs !== undefined &&
      Date.now() - this.lastWorktreeFlushAt >= this.worktreeQuietWindowMs
    ) {
      delay = Math.min(delay, this.worktreeLeadingDebounceMs);
    }

    if (this.worktreeDebounceTimer) {
      clearTimeout(this.worktreeDebounceTimer);
    }
    this.worktreeDebounceTimer = setTimeout(() => this.flushWorktreeChange(), delay);

    if (this.worktreeMaxWaitMs != null && !this.worktreeMaxWaitTimer) {
      this.worktreeMaxWaitTimer = setTimeout(
        () => this.flushWorktreeChange(),
        this.worktreeMaxWaitMs
      );
    }
  }

  /**
   * Accumulate the burst's changed paths, or mark the burst unknown.
   *
   * Unknown is the conservative answer and it is sticky for the rest of the
   * burst: once anything in it cannot be classified, the whole flush takes the
   * full refresh. Deliberately cheap — no filesystem calls, no realpath per
   * event — because this runs once per watcher event.
   */
  private collectWorktreePaths(events: readonly WorktreeEvent[] | null): void {
    // Before the unknown short-circuit, though an unknown burst counts as a
    // membership change anyway: the flag must describe every event it saw.
    if (events === null || events.some((event) => event?.type !== "update")) {
      this.pendingMembershipChange = true;
    }

    const pending = this.pendingWorktreePaths;
    if (pending === null) return;

    if (events === null) {
      this.pendingWorktreePaths = null;
      return;
    }

    for (const event of events) {
      const path = event?.path;
      // A non-string path is an event shape we cannot reason about. The
      // Windows adapter also collapses a null fs.watch filename to the watch
      // root itself, which means "something under here changed" — equally
      // unclassifiable.
      if (typeof path !== "string" || path.length === 0 || !this.isInsideWorktree(path)) {
        this.pendingWorktreePaths = null;
        return;
      }
      if (STATUS_AFFECTING_FILE_NAMES.has(basename(path).toLowerCase())) {
        // Such a write can also create the tracked/ignored overlap the hazard
        // probe caches an answer about — newly ignoring a directory that holds
        // a tracked file — and that change reaches no watched git-internal
        // file, so the cached answers have to be dropped here too.
        this.invalidateIgnoreAnswers();
        this.scheduleIgnorePlanRefresh();
        this.pendingWorktreePaths = null;
        return;
      }
      pending.add(path);
      if (event.type === "delete") {
        this.pendingDeletedPaths.add(path);
      } else {
        this.pendingDeletedPaths.delete(path);
      }
      if (pending.size > WORKTREE_BURST_PATH_CAP) {
        this.pendingWorktreePaths = null;
        this.scheduleIgnorePlanRefresh();
        return;
      }
    }
  }

  /**
   * Whether an absolute event path lives strictly inside the watched worktree,
   * against the configured root or its canonical alias. Separator-aware so
   * `/repo-other/x` is not read as living under `/repo`, and strict so the root
   * itself (the Windows "unknown filename" signal) does not qualify.
   */
  private isInsideWorktree(path: string): boolean {
    for (const root of [this.worktreePath, this.worktreeRealPath]) {
      if (!root) continue;
      const prefix = root.endsWith(pathSep) ? root : root + pathSep;
      if (path.startsWith(prefix) && path.length > prefix.length) return true;
    }
    return false;
  }

  /**
   * Prove an update-only burst left the path set alone, or report that it may
   * not have. `update` alone is not that proof: Parcel's event list folds a
   * delete followed by a re-create of the same path into `update`, so a file
   * swapped for a directory — or a directory moved out and a file written in
   * its place, whose children raise no events of their own — reads as an edit.
   *
   * Each path must still be a regular file born before the burst began. The
   * type check catches a directory or a vanished path; the birth check catches
   * the fold landing on a file, since a node created inside the burst is not
   * the node that was indexed. An in-place write keeps its birth time, which is
   * the whole case this optimisation serves — an atomic save already arrives as
   * `create` on every backend. A symlink is never content-only: retargeting
   * one moves every listing rooted beneath it. A filesystem reporting no birth
   * time (0, or libuv's ctime stand-in) cannot be held to that check and is
   * trusted on type alone. Neither check sees an old file renamed onto the
   * path of a directory moved away within one batch; the cache's absolute TTL
   * bounds that.
   *
   * Arrives a few milliseconds after the content-only report, never instead of
   * one, so the conservative answer at worst follows a stamp the file browser
   * already acted on. Not fenced against later bursts: a late "may have
   * changed" is always safe to deliver.
   */
  private async verifyContentOnlyBurst(
    paths: readonly string[],
    burstStartedAt: number
  ): Promise<void> {
    const bornBefore = burstStartedAt - CONTENT_ONLY_BIRTH_SLACK_MS;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let contentOnly: boolean;
    try {
      // Rejects on the first suspect path rather than waiting out the rest.
      const checks = Promise.all(
        paths.map(async (path) => {
          const stat = await lstat(path);
          // libuv reports ctime as the birth time where statx is unavailable, and
          // every write moves ctime — so equal values are no birth time at all.
          const birth = stat.birthtimeMs > 0 && stat.birthtimeMs !== stat.ctimeMs;
          if (!stat.isFile() || (birth && stat.birthtimeMs >= bornBefore)) {
            throw new Error("not an in-place edit");
          }
        })
      );
      const expired = new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error("verification timed out")),
          CONTENT_ONLY_VERIFY_TIMEOUT_MS
        );
      });
      await Promise.race([checks, expired]);
      contentOnly = true;
    } catch {
      contentOnly = false;
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
    if (contentOnly || this.disposed) return;
    try {
      this.onPathMembershipChanged?.();
    } catch (error) {
      logWarn("Path membership listener threw after content-only verification", {
        path: this.worktreePath,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  /**
   * Whether check-ignore's answer can be trusted outright for this repo.
   *
   * git exempts tracked paths from check-ignore via a case-SENSITIVE index
   * lookup, even on a case-insensitive filesystem. So a file force-added as
   * `.output/Keep.txt` and renamed on disk to `.output/keep.txt` stays tracked
   * and shows as modified, while check-ignore reports the on-disk spelling as
   * ignored — skipping a refresh that was needed. Reproduced on APFS with git
   * 2.55.0.
   *
   * The hazard needs a tracked file matching an ignore rule to exist at all,
   * which is empty for essentially every repo, so the answer is cached and
   * costs nothing per flush. It is dropped on any git-internal write, which is
   * where `git add -f` lands.
   */
  private probeTrackedIgnored(): Promise<boolean> {
    if (!this.trackedIgnoredProbe) {
      // `attempt` is the promise the slot actually holds, so the identity
      // check below compares like with like. Its own handler runs on a later
      // tick, well after the assignment.
      const attempt: Promise<boolean> = hasTrackedIgnoredPaths(this.worktreePath, {
        timeoutMs: WORKTREE_CLASSIFY_TIMEOUT_MS,
      }).catch((error: unknown) => {
        // Fail closed and do not cache the failure: an unanswerable probe must
        // mean "refresh", not "assume safe forever". Clear the slot only if it
        // still holds THIS attempt — an invalidation may already have replaced
        // it, and erasing a newer probe would just re-spawn for nothing.
        if (this.trackedIgnoredProbe === attempt) this.trackedIgnoredProbe = null;
        throw error;
      });
      this.trackedIgnoredProbe = attempt;
    }
    return this.trackedIgnoredProbe;
  }

  /**
   * Stop trusting anything remembered about the ignore rules or the index. Only
   * the remembering is fenced, not a burst decided by an answer already in
   * flight: each event landing here brings its own later refresh, and that pass
   * sees whatever such a burst wrote.
   */
  private invalidateIgnoreAnswers(): void {
    this.trackedIgnoredProbe = null;
    this.knownRelevantPaths = new Set();
  }

  /**
   * A flush runs on a timer tick, where a throw would reach the workspace host's
   * fatal `uncaughtException` handler. Logged, never retried.
   */
  private refreshAfterBurst(): void {
    try {
      this.onChange();
    } catch (error) {
      logWarn("Worktree status refresh threw while flushing a burst", {
        path: this.worktreePath,
        error: (error as Error)?.message ?? String(error),
      });
    }
  }

  private abortClassification(): void {
    this.classifyGeneration += 1;
    if (this.classifyController) {
      this.classifyController.abort();
      this.classifyController = null;
    }
  }

  private flushWorktreeChange(): void {
    if (this.worktreeDebounceTimer) {
      clearTimeout(this.worktreeDebounceTimer);
      this.worktreeDebounceTimer = null;
    }
    if (this.worktreeMaxWaitTimer) {
      clearTimeout(this.worktreeMaxWaitTimer);
      this.worktreeMaxWaitTimer = null;
    }
    this.worktreeBurstCount = 0;
    this.lastWorktreeFlushAt = Date.now();

    // Detach the burst and re-arm collection before any callback runs: a write
    // landing while they execute belongs to the next burst, not this one.
    const burst = this.pendingWorktreePaths;
    this.pendingWorktreePaths = new Set();
    const deletedPaths = this.pendingDeletedPaths;
    this.pendingDeletedPaths = new Set();
    const typedMembershipChange = this.pendingMembershipChange;
    this.pendingMembershipChange = false;

    // A classification still in flight belongs to an older burst whose
    // `onChange` was never fired. Retire it and refresh for both: the newer
    // burst is unclassified, and dropping the old job must not drop the
    // refresh it was still deciding about.
    const superseded = this.classifyController !== null;
    this.abortClassification();

    if (this.disposed) return;

    // An unknown burst may hold a rule edit nothing else reports: an overflow
    // lost the event, and collection stops reading names once a burst is unknown.
    if (burst === null) this.invalidateIgnoreAnswers();
    // A wide burst may be a new ignored directory filling up, which stays in
    // the stream until discovery names it. Wider ones and lost events ask at
    // the point they are recognised.
    if (burst !== null && burst.size >= IGNORE_PLAN_REFRESH_BURST_PATHS) {
      this.scheduleIgnorePlanRefresh();
    }

    // Raw-filesystem signal first, and unconditionally: a browser subscriber
    // that only cares about files-on-disk shouldn't have to wait for the
    // status pass, let alone for a classification that may decide to skip it
    // (#11330). Firing it here (not the git-internal path) keeps it scoped to
    // actual working-tree writes.
    // The burst itself, not the supersession-adjusted `paths` below: a
    // superseded burst only lost its *classification*, and the burst it
    // superseded already delivered its own directories through this same
    // callback. Nothing is unaccounted for, so the scope stays exact.
    // Membership is decided per burst, so supersession is irrelevant here too.
    // An update-only burst is reported as content-only now, while the file
    // browser still wants the stamp immediately, and verified straight after.
    const membershipChanged =
      burst === null || typedMembershipChange || burst.size > CONTENT_ONLY_VERIFY_CAP;
    this.onWorktreeFilesChanged?.(
      affectedDirsForBurst(burst, this.worktreePath, this.worktreeRealPath),
      membershipChanged
    );

    // The callback above is synchronous and may dispose this watcher.
    if (this.disposed) return;

    if (!membershipChanged && burst !== null && burst.size > 0) {
      void this.verifyContentOnlyBurst([...burst], this.worktreeBurstStartedAt);
    }

    // Dropped here, not as the delete arrives, so a classification answering
    // between the two cannot put the path back after the fact.
    const knownRelevant = this.knownRelevantPaths;
    for (const path of deletedPaths) knownRelevant.delete(path);

    // One relevant path decides the whole burst, so the rest need no answer.
    const paths = burst === null || superseded ? null : [...burst];
    if (paths === null || paths.length === 0 || paths.some((path) => knownRelevant.has(path))) {
      this.refreshAfterBurst();
      return;
    }

    const generation = this.classifyGeneration;
    const controller = new AbortController();
    this.classifyController = controller;

    // One `git check-ignore --stdin -z` answers the whole question. In default
    // mode git never reports a TRACKED path as ignored, so a path present in
    // the result is ignored AND untracked — the exact predicate for "cannot
    // affect git status". Everything ambiguous therefore fails membership on
    // its own and needs no special case: a `.gitignore` edit (nothing ignores
    // it), a delete of a tracked file (still in the index), the create half of
    // a rename into a tracked location.
    void checkIgnoredPaths(this.worktreePath, paths, {
      signal: controller.signal,
      timeoutMs: WORKTREE_CLASSIFY_TIMEOUT_MS,
    })
      .then(
        async (ignored) => {
          if (this.disposed || generation !== this.classifyGeneration) return;
          // Skip only when EVERY path is provably irrelevant. A mixed burst
          // exits 0 too, so the exit code is not the test — membership is.
          if (!paths.every((path) => ignored.has(path))) {
            for (const path of paths) {
              if (!ignored.has(path) && !deletedPaths.has(path)) knownRelevant.add(path);
            }
            for (const oldest of knownRelevant) {
              if (knownRelevant.size <= KNOWN_RELEVANT_PATH_CAP) break;
              knownRelevant.delete(oldest);
            }
            this.classifyController = null;
            this.onChange();
            return;
          }
          // Only a burst we are about to SKIP needs the hazard answer, so the
          // probe stays off the path of every burst that was going to refresh
          // anyway — a checkout storm pays check-ignore and nothing more. It
          // is cached besides, so even the skip path usually spends no spawn.
          let hasTrackedIgnored: boolean;
          try {
            hasTrackedIgnored = await this.probeTrackedIgnored();
          } catch (error) {
            if (this.disposed || generation !== this.classifyGeneration) return;
            this.classifyController = null;
            this.warnClassifyFailure(error);
            this.onChange();
            return;
          }
          if (this.disposed || generation !== this.classifyGeneration) return;
          this.classifyController = null;
          if (hasTrackedIgnored) this.onChange();
        },
        // Two-argument form, not a chained `.catch`: a `.catch` here would
        // also catch an exception thrown by `onChange()` in the success
        // handler and call `onChange()` a second time.
        (error: unknown) => {
          if (this.disposed || generation !== this.classifyGeneration) return;
          this.classifyController = null;
          this.warnClassifyFailure(error);
          this.onChange();
        }
      )
      .catch((error: unknown) => {
        // Only reachable when `onChange()` itself threw. Report it rather than
        // retrying it — a retry is what the two-argument form above avoids —
        // and never leave it as an unhandled rejection.
        logWarn("Worktree status refresh threw after ignore classification", {
          path: this.worktreePath,
          error: (error as Error)?.message ?? String(error),
        });
      });
  }

  /**
   * Throttled because this runs per flush, not on demand: a repo that makes
   * check-ignore fail (a wedged filesystem, a hostile git on PATH) would
   * otherwise write a log line for every debounce during a build.
   */
  private warnClassifyFailure(error: unknown): void {
    const now = Date.now();
    if (now - this.lastClassifyWarnAt < CLASSIFY_WARN_THROTTLE_MS) return;
    this.lastClassifyWarnAt = now;
    logWarn("Worktree burst ignore-classification failed; refreshing status", {
      path: this.worktreePath,
      error: (error as Error)?.message ?? String(error),
    });
  }

  /**
   * Throttled because a build or test run can overflow the stream many times a
   * minute, and every one is already acted on by the forced refresh. The
   * suppressed count keeps the overflow rate readable from the log.
   */
  private warnRescanRequest(message: string): void {
    const now = Date.now();
    if (now - this.lastRescanWarnAt < RESCAN_WARN_THROTTLE_MS) {
      this.suppressedRescanWarnings++;
      return;
    }
    this.lastRescanWarnAt = now;
    const suppressed = this.suppressedRescanWarnings;
    this.suppressedRescanWarnings = 0;
    logWarn("Worktree recursive watcher error (runtime)", {
      path: this.worktreePath,
      error: message,
      ...(suppressed > 0 ? { suppressed } : {}),
    });
  }
}
