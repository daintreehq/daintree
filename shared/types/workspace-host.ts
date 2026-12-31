/**
 * Message protocol types for Workspace Host IPC communication.
 *
 * This module defines the message format for communication between
 * the Main process (WorkspaceClient) and the Workspace Host (UtilityProcess).
 *
 * The Workspace Host consolidates all file-system and worktree-related operations:
 * - Phase 1: Git operations (WorktreeService, GitService)
 * - Phase 2: Context generation (CopyTreeService) - future
 *
 * All types are serializable (no functions, no circular refs) for IPC transport.
 */

import type { HostLogEvent } from "./host-log.js";
import type { IdlePauseCheck, IdlePauseGuard, IdlePauseRunOutcome } from "./idlePause.js";
import type {
  BranchInfo,
  CreateWorktreeOptions,
  GitDiffSide,
  GitStatusUnanswered,
  RepoState,
  WorktreeChanges,
} from "./git.js";
import type {
  Worktree,
  WorktreeMood,
  WorktreeLifecycleStatus,
  WorktreeSetupStatus,
  WorktreeSetupState,
  WorktreeLifecyclePhaseResult,
  WorktreeResourceStatus,
  WslGitEligibility,
  WorktreeAttachment,
  WorktreeTeardownPreview,
} from "./worktree.js";
import type { SubmoduleDeleteRisk } from "./submodule.js";
import type { CIStatusState, Credentials, RepoRef } from "./forge.js";
import type { ForgeProviderMatcher } from "../utils/forgeHostnames.js";
import type { PluginWorktreeLinked } from "./plugin.js";
import type { WorkspacePollingPolicy } from "./powerPolicy.js";
import type {
  CopyTreeOptions,
  CopyTreeProgress,
  CopyTreeResult,
  CopyTreeTestConfigResult,
  FileTreeNode,
} from "./ipc.js";
import type { ProjectPulse, PulseRangeDays } from "./pulse.js";
import type { WorkerResourceSnapshot } from "./workerGovernance.js";

/** Which Linux inotify limit a watcher ran into: per-user watches or instances. */
export type InotifyLimit = "watches" | "instances";

/**
 * Worker-governance snapshot for one workspace host: the copytree worker's
 * state plus the host process's own memory usage (the copytree worker is a
 * worker_thread inside this host, so host-level memory is its memory story).
 */
/** One worktree entry a prune sweep kept for its submodule commits (#12790). */
export interface WorktreePruneRetainedEntry {
  /** The entry's directory under `.git/worktrees`; its `modules` folder holds the stores. */
  adminDir: string;
  /** The checkout the entry pointed at, when its pointer could be read. */
  worktreePath?: string;
  /** What the stores hold: the commit count and previews, or why they couldn't be checked. */
  loss: string;
}

export interface WorkspaceHostGovernanceSnapshot {
  timestamp: number;
  workers: WorkerResourceSnapshot[];
  hostMemory: {
    rssBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
  };
}

export type { BranchInfo, CreateWorktreeOptions } from "./git.js";

/**
 * Host-minted version stamp for worktree state events.
 *
 * `epoch` is a UUID regenerated each time the workspace-host process starts —
 * it identifies a single host run and is compared by identity only (UUIDv4
 * strings carry no meaningful ordering). `seq` is a monotonic counter within an
 * epoch. The renderer compares stamps by checking epoch equality first: a
 * differing epoch means the host restarted, so the event is always accepted and
 * the renderer re-hydrates from a fresh snapshot. Within the same epoch, the
 * higher `seq` wins. This replaces the renderer-minted counter that could not
 * see a host-restart boundary (#8403).
 */
export interface WorktreeEventVersion {
  epoch: string;
  seq: number;
}

/** Pull request service status */
export interface PRServiceStatus {
  isRunning: boolean;
  candidateCount: number;
  resolvedPRCount: number;
  lastCheckTime?: number;
  circuitBreakerTripped?: boolean;
}

/**
 * Directories the recursive worktree watcher does not report because git
 * ignores them, worktree-relative with `/` separators. Each is excluded with
 * everything beneath it, its own entry included.
 */
export interface WorktreeWatchExclusions {
  readonly dirs: readonly string[];
}

/**
 * Worktree state snapshot for IPC transport.
 *
 * IMPORTANT: All fields must be serializable via structured clone algorithm.
 * No functions, class instances, symbols, or circular references allowed.
 * Snapshots are automatically sanitized via ensureSerializable() before sending.
 */
export interface WorktreeSnapshot {
  id: string;
  /**
   * Monotonic incarnation stamp for this id, minted when the host creates the
   * worktree's monitor. An id is its path, so a delete-then-create at the same
   * location reuses it — the generation is what tells the renderer's removal
   * tombstone a genuine recreation apart from a buffered pre-delete update,
   * which is closure-bound to the old monitor and so carries the old stamp
   * (#11994). Optional only so snapshot fixtures stay light; every snapshot the
   * host builds carries it (`SnapshotBuilder` is the sole construction point).
   */
  generation?: number;
  path: string;
  name: string;
  branch?: string;
  isCurrent: boolean;
  /**
   * Whether this is the main worktree (project permanent worktree).
   * Taken from git's first `worktree list --porcelain` entry, which is always
   * the main worktree — not a path match against the project root (#2251).
   * Main worktrees are protected from deletion and cleanup operations.
   */
  isMainWorktree?: boolean;
  gitDir?: string;
  summary?: string;
  modifiedCount?: number;
  mood?: WorktreeMood;
  /** Most recent valid dirty-file modification time or HEAD committer time (milliseconds since epoch) */
  lastActivityTimestamp?: number | null;
  createdAt?: number;
  aiNote?: string;
  aiNoteTimestamp?: number;
  issueNumber?: number;
  prNumber?: number;
  prUrl?: string;
  prState?: "open" | "merged" | "closed";
  /**
   * Roll-up CI check status for the PR's head commit, in the normalized
   * forge vocabulary. Absent when the PR has no checks configured or before
   * the first PR detection lands.
   */
  prCiStatus?: CIStatusState;
  prTitle?: string;
  issueTitle?: string;
  /** Owner of `issueNumber` (#13744); absent means the code forge's number. */
  issueProviderId?: string;
  issueId?: string;
  issueKey?: string;
  /**
   * Offline-derived sentence-cased title parsed from `issue-<n>-<slug>`
   * branches, used as a fallback headline when `issueTitle` hasn't been
   * fetched yet so the sidebar never shows the raw slug (#8851).
   */
  branchDerivedTitle?: string;
  /**
   * PR number this worktree was created from via the GitHub PR dropdown (#8888).
   * Acts as the "PR-originated" discriminator: when set, the card surfaces the
   * PR title as the primary headline with the linked issue underneath, inverting
   * the default issue-first display. Held in-memory by the monitor (like
   * `worktreeMode`); not persisted to disk, so after a host restart the PR is
   * re-detected by polling and shown as a subordinate badge until then.
   */
  sourcePrNumber?: number;
  prLastUpdatedAt?: number;
  issueLastUpdatedAt?: number;
  worktreeChanges?: WorktreeChanges | null;
  worktreeId: string;
  timestamp?: number;
  /** Current or last completed lifecycle script status */
  lifecycleStatus?: WorktreeLifecycleStatus;

  /**
   * The last setup run that finished (succeeded, failed or timed out), with its
   * output. `lifecycleStatus` is one slot every later phase takes over — an
   * environment's status check every poll — so this is where a finished
   * setup's output stays readable. Held in memory by the monitor.
   */
  setupRun?: WorktreeLifecycleStatus;

  /**
   * How far post-create initialization has got. Absent for a worktree this host
   * process did not create, which readers must treat as unknown rather than
   * ready. See {@link WorktreeSetupStatus}.
   */
  setupStatus?: WorktreeSetupStatus;

  /**
   * Per-phase teardown results, accumulated across a multi-phase teardown run
   * (resource-teardown then teardown). Distinct from `lifecycleStatus`, which
   * only reflects the last-active phase — a later phase no longer overwrites an
   * earlier phase's outcome here. Omitted when no teardown has run.
   */
  lifecyclePhaseResults?: WorktreeLifecyclePhaseResult[];

  /** Whether a plan file (TODO.md, PLAN.md, etc.) exists in the worktree root */
  hasPlanFile?: boolean;

  /** Relative path to the detected plan file (e.g. "TODO.md") */
  planFilePath?: string;

  /** Number of commits ahead of the upstream tracking branch */
  aheadCount?: number;

  /** Number of commits behind the upstream tracking branch */
  behindCount?: number;

  /** Full ref the upstream tracking branch resolves to (`refs/remotes/origin/feature/x`) */
  upstreamRef?: string;

  /** Commit the upstream tracking ref points at; moves on a push, never on a local commit */
  upstreamHeadSha?: string;

  /** Name of the base branch (e.g. "develop") for divergence display */
  baseBranchName?: string | null;

  /** Commits the worktree branch is ahead of the base branch */
  baseAheadCount?: number | null;

  /** Commits the worktree branch is behind the base branch */
  baseBehindCount?: number | null;

  /** True when the upstream tracking branch and base branch point to the same commit */
  baseMatchesUpstream?: boolean;

  /**
   * The ref the base counts were measured against — `upstream/main`, or a bare
   * `main` on the local fallback. Named in the badge tooltip so a multi-remote
   * repo the resolution still gets wrong reads as obviously wrong rather than
   * silently wrong (#11747).
   */
  baseCompareRef?: string | null;

  /**
   * Epoch ms of the last successful background `git fetch` for this worktree's
   * repo. Mirrored from `RepoFetchCoordinator` so siblings sharing a commondir
   * see the same timestamp. `null` until the first success lands.
   */
  lastFetchedAt?: number | null;

  /** Epoch ms of the last completed git status check for this worktree. */
  lastGitStatusCheckedAt?: number;

  /**
   * Monotonic epoch ms of the last recursive-watcher flush — a raw filesystem
   * write, whether or not git status changed. Independent of
   * `lastGitStatusCheckedAt`, and (like it) excluded from snapshot dedup and
   * carried through the store's side map so a timestamp-only bump doesn't churn
   * the worktree map. Drives the file browser's live refresh for writes into
   * gitignored paths (#11330). Absent until the first fs write is observed.
   */
  workingTreeChangedAt?: number;

  /**
   * The worktree-relative parent directories of every path in the burst behind
   * `workingTreeChangedAt` — `""` is the worktree root. Lets the file browser
   * re-list only what changed instead of every expanded directory (#12244).
   *
   * Three distinct answers, and a consumer must keep them apart: absent means
   * no burst has been described (an older host, or a stamp retained before the
   * first snapshot), `null` means the burst could not be classified and
   * everything must be re-read (the pre-#12244 behaviour), and `[]` means a
   * real burst that resolved to no directory at all.
   *
   * Excluded from snapshot dedup and carried in the store's side map, for the
   * same reason `workingTreeChangedAt` is: it advances on events that change
   * nothing else in the snapshot.
   */
  workingTreeChangedDirs?: readonly string[] | null;

  /**
   * Monotonic epoch ms of the last moment this worktree's set of paths may have
   * changed — a create, delete or rename, an ignore-rule or index write, or a
   * gap in watcher coverage closing. A burst of in-place content edits advances
   * `workingTreeChangedAt` but not this, which is what lets the file-search
   * index survive active editing (#13595). Uncertainty always counts as a
   * change. Volatile like `workingTreeChangedAt`; absent until the first one.
   */
  pathMembershipChangedAt?: number;

  /** True when this worktree's repo is in an auth-failed fetch state. */
  fetchAuthFailed?: boolean;

  /** True when the most recent fetch failed for a transient (non-auth) reason. */
  fetchNetworkFailed?: boolean;

  /**
   * The last git status read for this worktree ended without an answer: it
   * timed out, or a git already stopped there had not exited. Absent once a
   * read answers. `worktreeChanges` still holds whatever was last observed.
   */
  gitStatusUnanswered?: GitStatusUnanswered;

  /** Git status isn't being run here because `.git` still holds online-only files. */
  gitStatusWaitingForDownload?: boolean;

  /**
   * What the recursive watcher leaves out of its stream because git ignores it
   * (#18350). A write there raises no `workingTreeChangedAt`, so a surface
   * showing such a path polls it instead. Absent while no recursive watcher
   * is live.
   */
  watchExclusions?: WorktreeWatchExclusions;

  /**
   * `false` when `git remote` lists nothing: a local-only repo, which has
   * nothing to fetch and nothing wrong with it. `true` when it lists any;
   * absent until a fetch attempt has read the list.
   */
  hasRemote?: boolean;

  /** True while a background `git fetch` is in-flight for this worktree's repo. */
  isFetchInFlight?: boolean;

  /**
   * Canonical id of the registered forge provider whose hostname patterns
   * match the remote's fetch URL, or `null` when none matches.
   */
  matchedForgeProviderId?: string | null;

  /**
   * Provider-agnostic projection of the worktree's linked forge resources
   * (issue and/or PR). Populated by PRIntegrationService through the forge
   * provider. Replaces the legacy flat `prNumber` / `prState` / `issueNumber`
   * / `issueTitle` fields, which remain populated for backward compatibility.
   */
  linked?: PluginWorktreeLinked | null;

  /** Resource status from the last manual status check */
  resourceStatus?: WorktreeResourceStatus;

  /** Connect command from .daintree/config.json resource block */
  resourceConnectCommand?: string;

  /** Whether this worktree's project has a resource config block */
  hasResourceConfig?: boolean;

  /** Whether the resource config has a status command */
  hasStatusCommand?: boolean;

  /** Whether the resource config has a pause command */
  hasPauseCommand?: boolean;

  /** Whether the resource config has a resume command */
  hasResumeCommand?: boolean;

  /** Whether the resource config has a teardown command */
  hasTeardownCommand?: boolean;

  /** Whether the resource config has a provision command */
  hasProvisionCommand?: boolean;

  /** Repository-supplied commands are waiting for approval (mirrors `Worktree.lifecycleCommandsNeedApproval`). */
  lifecycleCommandsNeedApproval?: boolean;

  /** The project's attachments, as seen from this worktree (mirrors `Worktree.attachments`). */
  attachments?: WorktreeAttachment[];

  /** Worktree environment mode ("local" or an environment key from resourceEnvironments) */
  worktreeMode?: string;

  /** Cached display label for the environment (e.g., "Docker", "Akash") */
  worktreeEnvironmentLabel?: string;

  /**
   * True when the worktree lives outside `dirname(projectRootPath)` — git
   * reports it, but Daintree did not place it (mirrors `Worktree.isExternal`).
   * `undefined` when the boundary is unknown; only `true` means external.
   */
  isExternal?: boolean;

  /** True when the worktree path is mounted via \\wsl$\ or \\wsl.localhost\. */
  isWslPath?: boolean;

  /** Distro name parsed from the WSL UNC mount, when `isWslPath` is true. */
  wslDistro?: string;

  /**
   * WSL git eligibility: `'eligible'` matches the default distro (gates "Enable"
   * UI), `'ineligible'` is a confirmed mismatch, `'unprobed'`/absent means the
   * probe hasn't resolved or failed.
   */
  wslGitEligible?: WslGitEligibility;

  /** User has opted in to WSL-routed git for this worktree. */
  wslGitOptIn?: boolean;

  /** User dismissed the WSL git suggestion banner without opting in. */
  wslGitDismissed?: boolean;

  /** POSIX path inside the WSL distro (mirrors `Worktree.wslPosixPath`). */
  wslPosixPath?: string;

  /** Current in-progress git operation (REBASING, MERGING, CHERRY_PICKING, REVERTING, APPLYING_MAILBOX). Absent when no blocking operation is in progress. */
  repoState?: RepoState;

  /** Whether this worktree is in detached HEAD state. Mirrors the Worktree field. */
  isDetached?: boolean;

  /** HEAD commit hash (only populated when in detached HEAD state). */
  head?: string;
}

/**
 * The volatile stamps of a {@link WorktreeSnapshot} whose every other field
 * matches the last snapshot sent for the same monitor incarnation. See
 * `shared/utils/worktreeSnapshotTick.ts`.
 */
export interface WorktreeTick {
  worktreeId: string;
  path: string;
  generation?: number;
  timestamp?: number;
  lastGitStatusCheckedAt?: number;
  workingTreeChangedAt?: number;
  workingTreeChangedDirs?: readonly string[] | null;
  pathMembershipChangedAt?: number;
  lastFetchedAt?: number | null;
  isFetchInFlight?: boolean;
}

/** Monitor configuration for polling intervals */
export interface MonitorConfig {
  pollIntervalActive?: number;
  pollIntervalBackground?: number;
  /** FetchScheduler focused (isCurrent) fetch interval (ms) */
  fetchIntervalActiveMs?: number;
  /** FetchScheduler background (non-current) fetch interval (ms) */
  fetchIntervalBackgroundMs?: number;
  adaptiveBackoff?: boolean;
  pollIntervalMax?: number;
  circuitBreakerThreshold?: number;
  gitWatchEnabled?: boolean;
  gitWatchDebounceMs?: number;
  /**
   * Profile-aware cap on the number of background worktrees allowed to hold a
   * `git-only` file watcher concurrently (per workspace-host). The focused
   * worktree is excluded from this budget. Background worktrees beyond the cap
   * fall back to the adaptive poll path. See `ResourceProfileConfig`.
   */
  backgroundGitWatcherCap?: number;
  /**
   * Profile-aware cap on the number of agent-active worktrees allowed to hold
   * a recursive watcher concurrently (per workspace-host). Agents past it fall
   * back to `git-only`. See `ResourceProfileConfig`.
   */
  agentRecursiveWatcherCap?: number;
}

/**
 * Result of one `RepoFetchCoordinator` fetch, as it crosses the workspace-host
 * boundary. Shared rather than host-local because a user-triggered fetch has to
 * report its real outcome back to the main process (#12091) — a manual "Fetch"
 * that hit an auth wall must not read as a success.
 */
export interface WorkspaceFetchResult {
  status: "success" | "skipped" | "failed";
  /** Present when status === "failed". */
  reason?: import("./ipc/errors.js").GitOperationReason;
  /** Why we skipped — for logging / diagnostics. */
  skipReason?:
    | "no-common-dir"
    | "in-failure-window"
    | "auth-suspended"
    | "stale-generation"
    | "no-remotes";
  /**
   * `RepoFetchCoordinator`'s `lastSuccessfulFetch` for the primary
   * (commondir, remote)
   * after this call settled. Set on success (the timestamp just written) and
   * on skipped/failed outcomes (the prior timestamp, if any). Lets
   * `WorkspaceService` propagate the freshest known value to monitors without
   * reaching into coordinator internals.
   *
   * Scoped to the primary remote on purpose: taking the newest timestamp
   * across every fetched remote would let a healthy auxiliary `origin` vouch
   * for counts measured against a base remote that failed, which is a
   * fresh-looking badge over stale data — the same class of bug #11747 exists
   * to fix.
   */
  lastFetchedAt?: number | null;
  /**
   * True when this call ended in (or remained in) an auth-class failure for
   * the primary remote. Includes the `auth-suspended` skip case so the
   * renderer keeps showing the "Sign in to refresh" affordance instead of
   * flashing stale counts when a sibling's force-fetch is rate-cached.
   */
  authFailed?: boolean;
  /**
   * True when this call ended in (or remained in) a transient (network /
   * repo-not-found-first / generic transient) failure for the primary remote.
   * Drives the "Couldn't reach the remote" tooltip line on the worktree card.
   * False on success, on auth-class failures (those use `authFailed`), and on
   * the `no-common-dir` skip path where we have no state to report.
   */
  networkFailed?: boolean;
  /**
   * Remote this result describes. Absent on the `no-common-dir` skip and on
   * `no-remotes`, where there is no remote to describe.
   */
  remote?: string;
  /**
   * What `git remote` said about the repo on this call: `false` when it listed
   * none, `true` when it listed any, absent when the list was not read. Only
   * `false` changes behaviour — a repo with no remote is a normal local-only
   * state, not a fetch failure.
   */
  hasRemote?: boolean;
  /**
   * Oldest success timestamp among the remotes the call planned that settled
   * on a success (fetched now or reused); absent when none did. The
   * background fetch cadence anchors its next timer to it.
   */
  freshSince?: number;
  /**
   * True when a NON-primary remote of the same call failed. The rest of this
   * result speaks only for the primary remote — deliberately, because an
   * auxiliary success must never vouch for the counts the card renders. That
   * leaves a gap in the other direction: on a fork layout the base ref and the
   * branch's own upstream live on different remotes, so a call whose primary
   * succeeded can still have left half the counts stale. A user-triggered fetch
   * reports that as a partial failure instead of a clean success (#12091);
   * scheduled fetches ignore it and let their own backoff handle the retry.
   */
  auxiliaryFailed?: boolean;
}

/**
 * Requests sent from Main → Workspace Host.
 * Each request is a discriminated union type for compile-time safety.
 * Request IDs enable tracking responses for async operations.
 */
/**
 * Whether a project's git status may run, from what Main has seen of its `.git`.
 * `pending` is a project in a cloud folder whose first walk hasn't answered, and
 * `held` is one with `.git` entries still online-only. Only such a project ever
 * leaves `open`.
 */
export type StatusDownloadGate = "open" | "pending" | "held";

export type WorkspaceHostRequest =
  // Project lifecycle
  | {
      type: "load-project";
      requestId: string;
      rootPath: string;
      /**
       * Immutable project id resolved by main (`resolveProjectIdForPath`) and
       * threaded in because the host has no DB access (#11282). The host must
       * never hash `rootPath` for identity — a relocated project's id no longer
       * equals `sha256(path)`, so hashing would read the wrong state directory.
       */
      projectId: string;
      /**
       * The project row is a folder opened without git. The host then accepts
       * only a repository rooted at `rootPath` itself: one in a parent directory
       * doesn't make this folder a worktrees project (#18591).
       */
      openedWithoutGit?: boolean;
      globalEnvVars?: Record<string, string>;
      /**
       * Persisted per-worktree WSL git opt-in state (Windows only). Map key is
       * the worktree id; values capture the user's previous Enable/Dismiss
       * decisions so the host can apply them when constructing monitors.
       */
      wslGitByWorktree?: Record<string, { enabled: boolean; dismissed: boolean }>;
      /**
       * Per-project `forgeProviderOverride` setting (#8111). The host can't
       * read `projectStore` directly — its main-process bindings would crash
       * the UtilityProcess (#8316). Plumbed through with the initial load so
       * `PullRequestService` can resolve the right provider without
       * importing `ProjectStore`.
       */
      forgeProviderOverride?: string | null;
      /**
       * Global `forgeDefaultProviderId` setting (#8110). Same rationale as
       * `forgeProviderOverride` — `electron-store` is main-process-only.
       */
      forgeDefaultProviderId?: string | null;
      /**
       * Selected git remote name (`forgeRemote`, #8456). The host resolves the
       * provider against this remote's URL rather than always `origin`, so a
       * project that pushes PRs to `upstream` resolves correctly. Plumbed in
       * for the same main-process-only reason as the fields above.
       */
      forgeRemote?: string | null;
    }
  | {
      type: "update-forge-settings";
      forgeProviderOverride: string | null;
      forgeDefaultProviderId: string | null;
      forgeRemote: string | null;
    }
  | {
      type: "sync";
      requestId: string;
      worktrees: Worktree[];
      activeWorktreeId: string | null;
      mainBranch: string;
      monitorConfig?: MonitorConfig;
    }
  | { type: "project-switch"; requestId: string }
  // Worktree queries
  | { type: "get-all-states"; requestId: string }
  | { type: "get-monitor"; requestId: string; worktreeId: string }
  // Just the current worktree's id, for callers that would otherwise read every
  // snapshot to find one flag.
  | { type: "get-active-worktree-id"; requestId: string }
  // Worktree operations
  | { type: "set-active"; requestId: string; worktreeId: string; silent?: boolean }
  | {
      type: "refresh";
      requestId: string;
      worktreeId?: string;
      /**
       * `focus` marks the automatic revalidation main fires when the user
       * comes back. Only that one is throttled — a manual refresh, a project
       * activation and an owed wake recovery must always run.
       */
      reason?: "manual" | "focus";
    }
  | { type: "refresh-on-wake"; requestId: string }
  | { type: "refresh-prs"; requestId: string }
  | { type: "get-pr-status"; requestId: string }
  | { type: "reset-pr-state"; requestId: string }
  | {
      type: "create-worktree";
      requestId: string;
      rootPath: string;
      options: CreateWorktreeOptions;
    }
  | {
      type: "delete-worktree";
      requestId: string;
      worktreeId: string;
      force?: boolean;
      deleteBranch?: boolean;
    }
  /**
   * Main's merged-worktree rule (#17321) removing a worktree no one is there
   * to confirm. Answered with `delete-worktree-result`. Never forces or
   * deletes the branch; the host re-checks the guard right before git runs.
   */
  | {
      type: "remove-merged-worktree";
      requestId: string;
      worktreeId: string;
      guard: UnattendedRemovalGuard;
    }
  /**
   * Main asking whether an idle pause of the worktree may run, before it
   * claims the worktree's host's idle time (#17925). Answered with
   * `idle-pause-result` carrying `check`.
   */
  | { type: "idle-pause-check"; requestId: string; worktreeId: string }
  /**
   * The pause itself, sent once the host granted the claim: a manual pause
   * that is refused if anything `guard` was checked against has changed.
   * Answered with `idle-pause-result` carrying `outcome`.
   */
  | { type: "idle-pause-run"; requestId: string; worktreeId: string; guard: IdlePauseGuard }
  /**
   * What deleting the worktree would discard and run, read fresh, for a
   * delete main puts to the person itself with no view open (#13501): the
   * same three reads a view's dialog makes over its worktree port.
   */
  | { type: "get-delete-preview"; requestId: string; worktreeId: string }
  // Branch operations
  | { type: "list-branches"; requestId: string; rootPath: string }
  | { type: "get-recent-branches"; requestId: string; rootPath: string }
  | {
      type: "fetch-pr-branch";
      requestId: string;
      rootPath: string;
      prNumber: number;
      headRefName: string;
      /**
       * Forge remote the PR ref lives on, resolved in main. Omitted falls back
       * to `origin` (#11747).
       */
      remoteName?: string;
      /**
       * Complete `src:dst` refspec from the forge provider, resolved in main
       * (#12324) so the host stays forge-neutral. Omitted falls back to the
       * GitHub-shaped `pull/<n>/head:<headRefName>`.
       */
      refspec?: string;
    }
  // Git operations
  | {
      type: "get-file-diff";
      requestId: string;
      cwd: string;
      filePath: string;
      status: string;
      ignoreWhitespace?: boolean;
      offset?: number;
      maxBytes?: number;
      side?: GitDiffSide;
    }
  // App-wide workspace power policy. The host keeps it as a separate input
  // from its own project-lifecycle state and derives permissions from both.
  | { type: "set-workspace-power-policy"; policy: WorkspacePollingPolicy }
  // PR polling cadence control (window-focus aware)
  | { type: "set-pr-poll-cadence"; focused: boolean }
  // WSL-routed git opt-in / banner dismissal (Windows only)
  | {
      type: "set-wsl-opt-in";
      worktreeId: string;
      enabled: boolean;
      dismissed: boolean;
    }
  // Re-probe the WSL default distro on demand and refresh eligibility (Windows only)
  | { type: "reprobe-wsl"; worktreeId: string }
  /**
   * User-triggered `git fetch` for one worktree's repo (#12091). Carries a
   * `requestId` because, unlike the scheduled cadence, the caller is a menu row
   * whose action must report the real outcome — `prune` false is the plain
   * "Fetch" row, true is "Fetch and prune".
   */
  | { type: "fetch-worktree"; requestId: string; worktreeId: string; prune: boolean }
  // Background/foreground lifecycle
  | { type: "background" }
  | { type: "foreground" }
  // GitHub rate-limit fetch-throttle multiplier relayed from main, where the
  // forge HTTP calls (and thus rate-limit observations) live post-#8870.
  | { type: "apply-fetch-throttle"; multiplier: number }
  // Whether status passes may run, given what Main has seen of `.git` (#16364).
  | { type: "set-status-download-gate"; gate: StatusDownloadGate }
  // Forge provider hostname-matcher table relayed from main's registry so
  // monitors can resolve remote URLs to a provider id without registry access.
  | { type: "forge-provider-matchers"; matchers: ForgeProviderMatcher[] }
  // Health check
  | { type: "health-check" }
  // Lifecycle
  | { type: "dispose" }
  // Live log-level override updates from main (map of stable logger names to
  // `debug|info|warn|error|off`). Empty map clears all overrides.
  | { type: "set-log-level-overrides"; overrides: Record<string, string> }
  // CopyTree operations
  | {
      type: "copytree:generate";
      requestId: string;
      operationId: string;
      rootPath: string;
      options?: CopyTreeOptions;
      /**
       * Where to stream the bundle. Main-process-chosen and internal to this
       * protocol — with it set, only the path returns instead of a multi-MB
       * string (#11528).
       */
      outputPath?: string;
    }
  | { type: "copytree:cancel"; operationId: string }
  | {
      type: "copytree:test-config";
      requestId: string;
      operationId: string;
      rootPath: string;
      options?: CopyTreeOptions;
    }
  // Worker-governance snapshot pull (copytree worker + host memory)
  | { type: "governance:snapshot"; requestId: string }
  // Resource profile config update
  | { type: "update-monitor-config"; requestId: string; config: MonitorConfig }
  // Resource actions
  | {
      type: "resource-action";
      requestId: string;
      worktreeId: string;
      action: "provision" | "teardown" | "resume" | "pause" | "status";
    }
  | {
      type: "switch-worktree-environment";
      requestId: string;
      worktreeId: string;
      envKey: string;
    }
  | { type: "has-resource-config"; requestId: string; rootPath: string }
  // Forge credential propagation
  | { type: "update-forge-credentials"; providerId: string; credentials: Credentials | null }
  // A forge provider descriptor was registered in main's plugin registry
  // (startup scan or runtime install/enable). Hosts paused on a "no-match"
  // resolution re-evaluate their provider on receipt (#9997).
  | { type: "forge:provider-registry-updated" }
  // User-triggered retry of auth-suspended fetches (e.g. clicking the auth-failed sync badge)
  | { type: "retry-auth-fetch" }
  // Project environment variable propagation
  | { type: "update-project-env"; vars: Record<string, string> }
  // File tree operations
  | {
      type: "get-file-tree";
      requestId: string;
      worktreePath: string;
      dirPath?: string;
    }
  // The context listing: same request, but answered by a CopyTree dry run so it
  // matches what generation would actually copy (#11439). Shares the
  // `file-tree-result` response envelope — request ids disambiguate callers.
  | {
      type: "copytree:get-file-tree";
      requestId: string;
      operationId: string;
      worktreePath: string;
      dirPath?: string;
      options?: CopyTreeOptions;
      /** Return excluded entries flagged rather than omitting them */
      includeExcluded?: boolean;
    }
  // Project Pulse operations
  | {
      type: "git:get-project-pulse";
      requestId: string;
      worktreePath: string;
      worktreeId: string;
      mainBranch: string;
      rangeDays: PulseRangeDays;
      includeDelta?: boolean;
      includeRecentCommits?: boolean;
      forceRefresh?: boolean;
    }
  | { type: "invalidate-pulse-cache"; worktreeId: string }
  // Worktree ports. The attach carries the port in its transfer list, named by
  // the broker's token; the detach names it back, because the transfer left
  // main a handle that can no longer close it (#17037).
  | { type: "attach-worktree-port"; portId: number }
  | { type: "detach-worktree-port"; portId: number }
  // Forge RPC response (main → workspace-host). Correlated to a prior
  // `forge:rpc` event by `forgeRequestId`. Carries either a successful return
  // value or an error message. See `ForgeRpcMethod` for the supported methods.
  | {
      type: "forge:rpc-result";
      forgeRequestId: string;
      ok: true;
      value: unknown;
    }
  | {
      type: "forge:rpc-result";
      forgeRequestId: string;
      ok: false;
      error: string;
    }
  // Answer to a `worktree-setup:list` or `worktree-setup:run` event (#13807),
  // correlated by `setupRequestId`. A cancelled run gets none.
  | {
      type: "worktree-setup:result";
      setupRequestId: string;
      ok: true;
      value: unknown;
    }
  | {
      type: "worktree-setup:result";
      setupRequestId: string;
      ok: false;
      error: string;
    };

/**
 * A plugin's worktree setup step as main declares it to the workspace host
 * (#13807): enough to show it, ask for it to be allowed, and run it.
 */
export interface WorktreeSetupStepDescriptor {
  pluginId: string;
  pluginName: string;
  pluginVersion: string;
  stepId: string;
  label: string;
  timeoutMs: number;
}

/** The worktree a plugin setup step runs for, as the host knows it. */
export interface WorktreeSetupStepTarget {
  worktreeId: string;
  worktreePath: string;
  branch: string | null;
}

/**
 * How a plugin setup step ended. `skipped` — the plugin was not there to run
 * it: unloaded, hidden for the project, not activating, or with no handler.
 */
export type WorktreeSetupStepRunOutcome =
  | { state: "succeeded" }
  | { state: "failed" | "timed-out" | "skipped"; error: string };

/**
 * Forge RPC methods the workspace-host can request from main. The
 * implementations live in main's forge provider registry (registered by
 * plugin activations). The workspace-host never holds impls itself — it
 * issues IPC calls through {@link ForgeBridge} and routes results by
 * `forgeRequestId`.
 *
 * `resolveProvider` is special-cased: it bundles `parseRemote` into the
 * lookup so the workspace-host gets `{ namespacedId, repo }` in a single
 * roundtrip and never needs to call sync provider methods.
 */
export type ForgeRpcMethod =
  | "resolveProvider"
  | "findPRByBranch"
  | "findPRsByBranches"
  | "findPRsByNumbers"
  | "getPR"
  | "getIssue"
  | "getCIStatus"
  | "getCIStatuses"
  | "probeOpenPRList"
  | "getRateLimit"
  | "clearPullRequestCaches"
  | "resolveIssueBranchClaim"
  | "getIssueForLink";

/**
 * Result of `resolveIssueBranchClaim` (#13744): the literal keys the project's
 * issues provider claims in branch names, `null` when none does, or `"retry"`
 * while the answer isn't knowable yet (plugin scan still running, or the
 * provider failed to report) — the host keeps what it has and asks again.
 */
export type ForgeIssueBranchClaimResult =
  | { status: "resolved"; claim: { providerId: string; keys: string[] } | null }
  | { status: "retry" };

/**
 * Result shape for `resolveProvider` — used by typed parsing of
 * `forge:rpc-result.value`. Discriminated so the workspace-host can tell a
 * transient miss from a permanent one (#9997): `"not-ready"` means the plugin
 * registry hasn't finished its startup scan yet (retry soon), `"no-match"`
 * means the scan is complete and no registered provider matches this project's
 * remote (stop polling until forge settings or the plugin registry change).
 */
export type ForgeResolveProviderResult =
  | { status: "resolved"; namespacedId: string; repo: RepoRef }
  | { status: "no-match" }
  | { status: "not-ready" };

/**
 * Wall-clock (`Date.now()`) stamps of the host's most recent project load and
 * of each live monitor's first status-bearing snapshot. Absolute rather than
 * relative so main can measure them against its own switch-requested instant.
 * Counts and timings only — never ids or paths.
 */
export interface HostStatusTimingMarks {
  loadStartedAt: number | null;
  enumeratedAt: number | null;
  firstSnapshotAt: number | null;
  /** One entry per live monitor that has emitted a status, unordered. */
  firstStatusAt: number[];
  monitorCount: number;
}

/**
 * Events sent from Workspace Host → Main.
 * Includes both responses to requests and spontaneous updates.
 */
/**
 * What a disposing host is still waiting on, as last observed by the host.
 * Scalars only — it rides a message the parent logs if it has to kill.
 */
export interface WorkspaceHostDisposePending {
  /** Parcel subscriptions registered and not yet asked to unsubscribe. */
  parcelSubscriptions: number;
  /** Serialized native subscribe/unsubscribe operations running or queued. */
  parcelLifecycleOps: number;
}

export type WorkspaceHostDisposePhase = "disposing-services" | "settling" | "write-tail";

export type WorkspaceHostEvent =
  // Lifecycle events
  | { type: "ready" }
  | { type: "pong" }
  // A structured logger entry the host already wrote to the shared log file.
  // Main mirrors it into its buffer/renderer without writing it again.
  | HostLogEvent
  // Teardown reports, sent only after the parent's `dispose` request. The
  // parent keeps the latest progress so a force-kill can say what the host was
  // stuck on, and treats `disposed` as the host's promise to exit next tick.
  | {
      type: "dispose-progress";
      phase: WorkspaceHostDisposePhase;
      elapsedMs: number;
      pending: WorkspaceHostDisposePending;
    }
  | {
      type: "disposed";
      elapsedMs: number;
      /** False when the watcher drain hit its bound rather than finishing. */
      settled: boolean;
      pending: WorkspaceHostDisposePending;
    }
  // `fatal`: the host is about to exit because of this error.
  | { type: "error"; error: string; requestId?: string; fatal?: boolean }
  // Project lifecycle responses
  | { type: "load-project-result"; requestId: string; success: boolean; error?: string }
  | { type: "sync-result"; requestId: string; success: boolean; error?: string }
  | { type: "update-monitor-config-result"; requestId: string; success: boolean; error?: string }
  | { type: "project-switch-result"; requestId: string; success: boolean }
  // Worktree query responses
  | {
      type: "all-states";
      requestId: string;
      states: WorktreeSnapshot[];
      epoch: string;
      seq: number;
      // Epoch-scoped mutation IDs the host has successfully acknowledged so
      // the renderer can prune outbox entries that landed before a crash
      // (#8405). Optional in the event union for compatibility with hosts
      // that predate this field; the port `get-all-states` response always
      // includes it.
      lastAcknowledgedMutationIds?: string[];
      // The host's own probe of the project root, not a persisted flag: `false`
      // once `load-project` found no repository, `true` once it found one,
      // `null` before it has classified (or on a host that predates this
      // field). `states` alone cannot carry this — an empty list means "no
      // repository", "host not registered yet" and "readiness gate timed out"
      // all at once, and the renderer needs to tell the first from the other
      // two before it lets a workspace adopt the app-global active worktree
      // (#11650). The project row's `gitBacked` column can't answer it either:
      // NULL there means both "real repository" and "never classified".
      gitBacked?: boolean | null;
    }
  | { type: "monitor"; requestId: string; state: WorktreeSnapshot | null }
  | { type: "active-worktree-id"; requestId: string; worktreeId: string | null }
  /**
   * Each part null when the worktree's monitor no longer exists, and
   * `unreadable` when that read failed, which a preview must say rather than
   * drop.
   */
  | {
      type: "delete-preview-result";
      requestId: string;
      changes: WorktreeChanges | null | "unreadable";
      risk: SubmoduleDeleteRisk | null | "unreadable";
      teardown: WorktreeTeardownPreview | null | "unreadable";
    }
  // Worktree operation responses
  | { type: "set-active-result"; requestId: string; success: boolean }
  | { type: "refresh-result"; requestId: string; success: boolean; error?: string }
  | { type: "refresh-prs-result"; requestId: string; success: boolean; error?: string }
  | { type: "get-pr-status-result"; requestId: string; status: PRServiceStatus | null }
  | { type: "reset-pr-state-result"; requestId: string; success: boolean }
  | {
      type: "create-worktree-result";
      requestId: string;
      success: boolean;
      worktreeId?: string;
      /**
       * The branch the host actually landed on, which is not necessarily the
       * one it was asked for — collision recovery can suffix it or switch to
       * reusing a stale local branch. Reported here because the renderer's
       * worktree rows arrive over a different port than this result, so reading
       * the branch back from the store races it.
       */
      branch?: string;
      /**
       * The worktree's setup state at the moment the create returned — always
       * `pending` or `running`, since the tail outlives creation. Carried here
       * for the same reason as `branch`: reading it back from a store row that
       * arrives on a different port races this result, and `unknown` there
       * would be indistinguishable from "this app did not create it".
       */
      setupState?: WorktreeSetupState;
      /** The commit a `fetchBase` create started the branch at; absent otherwise. */
      startCommit?: string;
      error?: string;
    }
  | {
      type: "delete-worktree-result";
      requestId: string;
      success: boolean;
      error?: string;
      /**
       * An unattended removal (#17321) failed after git was asked to remove
       * the checkout, so it may be gone anyway.
       */
      gitStarted?: true;
    }
  // Branch operation responses
  | { type: "list-branches-result"; requestId: string; branches: BranchInfo[]; error?: string }
  /**
   * Outcome of a `fetch-worktree` request. `error` marks a TRANSPORT failure
   * (no such monitor, host torn down); a fetch that ran and failed comes back
   * with `result.status === "failed"` so its git classification survives.
   */
  | {
      type: "fetch-worktree-result";
      requestId: string;
      result?: WorkspaceFetchResult;
      error?: string;
    }
  | { type: "get-recent-branches-result"; requestId: string; branches: string[]; error?: string }
  | {
      type: "fetch-pr-branch-result";
      requestId: string;
      success: boolean;
      error?: string;
      gitReason?: import("./ipc/errors.js").GitOperationReason;
      recoveryAction?: import("./ipc/errors.js").RecoveryAction;
    }
  // Git operation responses
  | {
      type: "get-file-diff-result";
      requestId: string;
      diff: string;
      offset: number;
      totalBytes: number;
      truncated: boolean;
      nextOffset: number | null;
      error?: string;
    }
  // Spontaneous updates (no requestId - these are pushed events)
  | { type: "worktree-update"; worktree: WorktreeSnapshot; epoch: string; seq: number }
  // Sent instead of `worktree-update` when the snapshot differs from the last
  // one sent for that monitor only in its volatile stamps. Consumers rebuild
  // the full snapshot from their copy of the last one (`applyWorktreeTick`).
  | { type: "worktree-tick"; tick: WorktreeTick; epoch: string; seq: number }
  // `generation` is the removed monitor's incarnation stamp — the renderer
  // records it on the tombstone so a later update can be compared against it
  // (#11994). See `WorktreeSnapshot.generation`.
  | {
      type: "worktree-removed";
      worktreeId: string;
      epoch: string;
      seq: number;
      generation?: number;
    }
  // Where a creation has got to, before its worktree exists. Renderer-only.
  // `path` is the requested path exactly as the caller spelled it, which is
  // what the view keyed its "Creating…" row by.
  | {
      type: "worktree-create-progress";
      path: string;
      progress: import("./git.js").WorktreeCreateProgress;
    }
  // Host-originated active-worktree change. Emitted from the host's authoritative
  // `setActiveWorktree` writer so the per-view renderer's WorktreeStoreContext
  // learns the new active id in the same tick as any accompanying
  // `worktree-removed` (auto-switch in `TopologyWatcher`'s reconcile and
  // `deleteWorktree`). Separate surface from the legacy
  // `CHANNELS.WORKTREE_ACTIVATED` echo path that PR #3603's `silent` flag
  // suppresses for renderer-initiated IPC.
  // `silent` is propagated from the originating `set-active` request; when
  // true, the main-process router must skip the plugin-bus emit so callers
  // that explicitly marked the activation silent (the renderer IPC path)
  // do not double-notify subscribers that the legacy
  // `CHANNELS.WORKTREE_ACTIVATED` path already suppresses.
  // `origin` echoes the `set-active` request's origin tag, when it carried one,
  // so a view can recognise the echo of its own selection (#12370).
  | {
      type: "worktree-activated";
      worktreeId: string;
      epoch: string;
      seq: number;
      silent?: boolean;
      origin?: string;
    }
  // Per-worktree lifecycle setup failure surfaced to the renderer's error
  // banner. Emitted from sites that previously swallowed errors to
  // `console.warn` (the `createWorktree` async tail and the
  // `switchWorktreeEnvironment` catch). The main-process router translates
  // this into a `notifyError` with `context.worktreeId` so the failure shows
  // on the matching worktree card alongside the lifecycle status.
  | {
      type: "lifecycle-setup-error";
      worktreeId: string;
      message: string;
      details?: string;
    }
  // Externally-deleted worktrees whose Git metadata the host kept rather than
  // pruned, because their submodule stores hold commits that exist nowhere else
  // or could not be inspected (#12790). One event per sweep, naming every entry
  // it kept (none, when it kept nothing); the router shows the ones not yet
  // shown as one warning toast (#18440).
  | {
      type: "worktree-prune-retained";
      entries: WorktreePruneRetainedEntry[];
      /** Entries whose verdict this sweep couldn't settle: kept as they were, not cleared. */
      unsettled?: string[];
      /** False when the registry itself couldn't be read, so nothing was settled. */
      complete?: boolean;
    }
  // Linux-only: fired once per host-process lifetime when the recursive file
  // watcher hits the inotify watch limit (ENOSPC).
  | { type: "inotify-limit-reached"; limit?: InotifyLimit }
  // macOS-only: fired once per host-process lifetime when the recursive file
  // watcher hits the FSEvents file descriptor ceiling (EMFILE).
  | { type: "emfile-limit-reached" }
  // Fired when a previously-degraded recursive watcher successfully re-arms.
  // Clears the one-shot degradation guards so a later relapse can re-signal,
  // and hides the persistent degraded indicator in the renderer.
  | { type: "watcher-recovered" }
  // Fired once per repo (guarded host-side) when a background-fetch auth
  // failure persists past the retry/backoff confirmation threshold — i.e. the
  // forge credential is genuinely broken, not a transient blip. The renderer
  // surfaces a single escalation toast instead of the per-card auth stripe.
  // Re-armed by `retry-auth-fetch` / credential rotation so a later
  // re-confirmation can re-signal.
  | {
      type: "fetch-auth-failure-confirmed";
      reason: import("./ipc/errors.js").GitOperationReason;
      /** Folder name of the repo, never its path. */
      repoName: string;
      /** The remote whose fetch kept failing, e.g. `origin`. */
      remote: string;
    }
  // A switched-to view's report that its worktree statuses landed (or that its
  // deadline passed first), relayed by the host with its own load marks
  // attached. Main folds it into the switch's `projectswitch.status-timing`
  // record. Relayed on this port rather than sent to main directly so it stays
  // FIFO behind every status the host emitted before it (#12461).
  | {
      type: "switch-status-timing";
      switchId: string;
      /** Wall-clock ms the view saw every worktree with a status; null on deadline. */
      rendererAppliedAt: number | null;
      rendererStatusCount: number;
      host: HostStatusTimingMarks;
    }
  // Fired when the topology watcher goes "dark": either the `@parcel/watcher`
  // subscribe() rejected at cold start (no events will ever arrive), or a 5s
  // pending-event safety valve expired without the watcher delivering the
  // matching event (the watcher missed a worktree-tree mutation the app itself
  // produced). Both mean the worktree list may silently drift out of date.
  // One-shot per dark period; clears via `topology-watcher-recovered`.
  | { type: "topology-watcher-dark" }
  // Fired when a topology reconcile completes successfully after a dark period,
  // restoring confidence that the worktree list is current. Independent of the
  // recursive-watcher `watcher-recovered` signal.
  | { type: "topology-watcher-recovered" }
  // PR events
  | {
      type: "pr-detected";
      worktreeId: string;
      prNumber: number;
      prUrl: string;
      prState: "open" | "merged" | "closed";
      prCiStatus?: CIStatusState;
      prTitle?: string;
      issueNumber?: number;
      issueTitle?: string;
      prLastUpdatedAt?: number;
      issueLastUpdatedAt?: number;
      /** Branch the lookup was initiated against — receiver drops the overlay if the worktree's branch has since changed. */
      branchName?: string;
      /** Provider that resolved the PR (e.g. `"daintree.github.github"`). */
      providerId?: string;
      /** Provider-agnostic linked projection (dual-shipped alongside legacy fields during migration). */
      linked?: PluginWorktreeLinked | null;
    }
  | {
      type: "pr-cleared";
      worktreeId: string;
      /** Branch the clear was initiated against — receiver drops the overlay if the worktree's branch has since changed. */
      branchName?: string;
      /** Provider whose linkage was cleared. */
      providerId?: string;
    }
  | {
      /** Service-wide PR detection circuit breaker tripped (paused) or recovered. */
      type: "pr-detection-state";
      tripped: boolean;
    }
  // Issue events
  | {
      type: "issue-detected";
      worktreeId: string;
      issueNumber: number;
      issueTitle: string;
      issueLastUpdatedAt?: number;
      /** Branch the lookup was initiated against — receiver drops the overlay if the worktree's branch has since changed. */
      branchName?: string;
      /** Provider that resolved the issue (e.g. `"daintree.github.github"`). */
      providerId?: string;
      /** Provider-agnostic linked projection (dual-shipped alongside legacy fields during migration). */
      linked?: PluginWorktreeLinked | null;
      /** Set for an issues provider's branch-claimed issue (#13744). */
      issueProvenance?: { issueProviderId: string; issueKey: string; issueId?: string };
    }
  | {
      type: "issue-not-found";
      worktreeId: string;
      issueNumber: number;
    }
  // Forge provider rate-limit state observed in the workspace-host utility
  // process. The main process routes to the appropriate rate-limit handler
  // by providerId — GitHub's handler updates `gitHubRateLimitService` so
  // main-process callers (IPC handlers, toolbar countdown) see limits
  // triggered by PullRequestService polling too.
  | {
      type: "forge-rate-limit-changed";
      providerId: string;
      state: import("./forge.js").RateLimitInfo;
    }
  // Forge provider token-health state observed in the workspace-host utility
  // process. Forward-compat: the main process keys it by providerId and
  // broadcasts `forge:token-health-changed`. No provider implementation emits
  // this yet — GitHub token health still flows over the legacy GitHub path.
  | {
      type: "forge-token-health-changed";
      providerId: string;
      isUnhealthy: boolean;
    }
  // The repo's git remote table changed (#11155) — `git remote add` / `set-url`
  // / `remove`, detected from a `.git/config` write. Signal-only and repo-level:
  // the host already applied it to its own monitors, and main derives the
  // projectId from the emitting host's project path. Carries no remote URL —
  // https remotes can embed credentials, and the renderer re-resolves through
  // main's own precedence chain anyway.
  | { type: "forge-remote-changed" }
  // A folder opened without git has a repository of its own (#18591). `loaded`
  // says whether this host already enumerates it (it loaded that way), or found
  // it after answering "no repository" and has to be replaced to see it.
  | { type: "repository-detected"; loaded: boolean }
  // CopyTree events
  | { type: "copytree:progress"; operationId: string; progress: CopyTreeProgress }
  | {
      type: "copytree:complete";
      requestId: string;
      operationId: string;
      result: CopyTreeResult;
    }
  | { type: "copytree:error"; requestId: string; operationId: string; error: string }
  | {
      type: "copytree:test-config-result";
      requestId: string;
      result: CopyTreeTestConfigResult;
    }
  // Worker-governance snapshot result
  | {
      type: "governance:snapshot-result";
      requestId: string;
      snapshot: WorkspaceHostGovernanceSnapshot;
    }
  // File tree events
  | {
      type: "file-tree-result";
      requestId: string;
      nodes: FileTreeNode[];
      error?: string;
    }
  // Project Pulse events
  | { type: "git:project-pulse"; requestId: string; data: ProjectPulse }
  | { type: "git:project-pulse-error"; requestId: string; error: string }
  // Resource action responses
  | {
      type: "resource-action-result";
      requestId: string;
      success: boolean;
      output?: string;
      error?: string;
    }
  | {
      type: "has-resource-config-result";
      requestId: string;
      hasConfig: boolean;
    }
  | {
      type: "idle-pause-result";
      requestId: string;
      check?: IdlePauseCheck;
      outcome?: IdlePauseRunOutcome;
    }
  // Forge RPC request (workspace-host → main). Forge provider impls live in
  // main (registered by `PluginService` on plugin activate); the workspace-host
  // dispatches calls here and awaits the matching `forge:rpc-result` request
  // back. `namespacedId` is omitted for `method === "resolveProvider"` since
  // that call discovers the provider from the remote URL.
  | {
      type: "forge:rpc";
      forgeRequestId: string;
      method: ForgeRpcMethod;
      namespacedId?: string;
      args: unknown[];
    }
  // Plugin worktree setup steps (#13807). The handlers live in main or a
  // plugin worker, so the host asks main which steps its project declares
  // (`list`) and to run one (`run`), each answered by `worktree-setup:result`.
  // `cancel` aborts a run whose worktree went away. The project is the one this
  // host serves; main reads it from its own record, never from the event.
  | { type: "worktree-setup:list"; setupRequestId: string }
  | {
      type: "worktree-setup:run";
      setupRequestId: string;
      step: WorktreeSetupStepDescriptor;
      target: WorktreeSetupStepTarget;
    }
  | { type: "worktree-setup:cancel"; setupRequestId: string }
  // WSL git opt-in entry is no longer reachable from the live worktree set
  // (#9926). Fired both on individual worktree removal (via the host's
  // `removeMonitor` chokepoint) and as a bulk self-heal pass at the end of
  // `loadProject` for any persisted keys not present in the freshly-listed
  // worktree set. Fire-and-forget — the persistent store prune is idempotent
  // (batched read-mutate-set) so a duplicate clear after a missed delivery
  // is a no-op. The host emits the raw `monitor.id` (no normalization); main
  // does a case-insensitive lookup on win32 to handle legacy mixed-case
  // persisted keys.
  | {
      type: "clear-wsl-git-opt-in";
      worktreeId: string;
    };

/** Configuration for WorkspaceClient */
export interface WorkspaceClientConfig {
  /** Maximum restart attempts before giving up */
  maxRestartAttempts?: number;
  /** Health check interval in milliseconds */
  healthCheckIntervalMs?: number;
  /** Whether to show dialog on crash */
  showCrashDialog?: boolean;
  /**
   * Max dormant (backgrounded, refCount=0) workspace hosts kept warm before the
   * oldest is evicted. Hosts demoted on switch-away poll at a reduced cadence
   * and still expire after the 180s idle grace, so a larger pool just avoids
   * respawning a host when the user cycles back to a recent project — it does
   * not add steady-state work. Defaults to a RAM-scaled value aligned with the
   * project-view cache so a warm project view keeps its host warm too; pinning
   * it (e.g. in tests) keeps eviction deterministic.
   */
  maxWarmEntries?: number;
}

/**
 * What an unattended removal (#17321) was judged against: the branch the
 * merged PR came from and the commit it merged. The host refuses unless the
 * checkout still matches both and holds nothing uncommitted.
 */
export interface UnattendedRemovalGuard {
  expectedBranch: string;
  expectedHead: string;
  /**
   * Epoch ms after which the host refuses to start git: main stops waiting
   * for an answer and later settles the removal from the disk, so a request
   * that stalled past this can't remove a checkout main has given up on.
   */
  notAfter: number;
}

/**
 * How an unattended removal (#17321) ended, as main can tell it: `declined`
 * when the last check before the request said no, `not-sent` when it failed
 * before the request went, `refused` when the host said no before git ran,
 * and `lost` when the removal may or may not have happened (no answer came
 * back, or git failed partway).
 */
export type UnattendedRemovalOutcome =
  | { outcome: "removed" }
  | { outcome: "declined" }
  | { outcome: "not-sent" | "refused" | "lost"; error: string };
