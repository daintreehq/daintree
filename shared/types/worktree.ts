import type { FileChangeDetail, GitStatusUnanswered, RepoState, WorktreeChanges } from "./git.js";
import type { CIStatusState } from "./forge.js";
import type { PluginWorktreeLinked } from "./plugin.js";

/**
 * Opaque ownership token for an active fleet scope. Minted by
 * `enterFleetScope()` and required by `exitFleetScope(token)` so a stale exit
 * whose async continuation runs after a newer `enterFleetScope()` becomes a
 * structural no-op (token mismatch) rather than racing a mutable slot.
 */
export type FleetScopeToken = string & { readonly __brand: unique symbol };

/** Worktree mood indicator */
export type WorktreeMood = "stable" | "active" | "stale" | "error";

/**
 * Three-state WSL git eligibility. Replaces a bare boolean so the renderer can
 * distinguish "ineligible" (probe ran, distro mismatch) from "unprobed" (probe
 * hasn't run, is in flight, or failed). The old `boolean | undefined` shape
 * collapsed `false` and `undefined` together, hiding the difference. `'unprobed'`
 * is also what a missing/legacy snapshot field maps to at the renderer boundary.
 */
export type WslGitEligibility = "eligible" | "ineligible" | "unprobed";

/** Phase of worktree lifecycle script execution */
export type WorktreeLifecyclePhase =
  | "setup"
  | "teardown"
  | "resource-provision"
  | "resource-teardown"
  | "resource-resume"
  | "resource-pause"
  | "resource-status";

/**
 * State of worktree lifecycle script execution.
 *
 * `needs-approval` — the commands come from the repository and the user has
 * not approved them, so nothing ran. A settled outcome, not a failure: the
 * commands never got the chance to fail.
 */
export type WorktreeLifecycleState =
  | "running"
  | "success"
  | "failed"
  | "timed-out"
  | "needs-approval";

/** Status of worktree lifecycle script execution (serializable) */
export interface WorktreeLifecycleStatus {
  phase: WorktreeLifecyclePhase;
  state: WorktreeLifecycleState;
  currentCommand?: string;
  commandIndex?: number;
  totalCommands?: number;
  /**
   * The scrubbed end of what the run's commands printed (at most 8 KiB). While
   * the run is `running` it is what they have printed so far, a little behind
   * the commands themselves: a line still being written is held back until it
   * ends, so a secret arriving in pieces is only ever shown scrubbed.
   */
  output?: string;
  startedAt: number;
  /** When the command named by `commandIndex` started, while the run is `running`. */
  commandStartedAt?: number;
  completedAt?: number;
  error?: string;
  /**
   * Absolute path to the persisted full-output log file for this run, when the
   * caller (teardown / resource-teardown phases) opted into log persistence.
   * Undefined for phases that don't persist a log, or when the write failed.
   */
  logPath?: string;
}

/**
 * How far the post-create initialization tail has got.
 *
 * Distinct from {@link WorktreeLifecycleStatus} on purpose, and neither one
 * substitutes for the other. `lifecycleStatus` is a single generic slot for
 * whichever lifecycle phase ran LAST — a later resource-pause or teardown
 * overwrites a setup result in it — and it is never written at all when the
 * project declares no setup commands. So an absent `lifecycleStatus` means
 * either "setup has not started", "setup finished and something else has since
 * run", or "there was nothing to run", which is exactly the ambiguity a caller
 * asking "can I use this worktree yet?" cannot afford.
 *
 * This field answers only that question, is written at every transition of the
 * create tail including the no-setup path, and is never repurposed by a later
 * phase.
 *
 * Held in memory by the monitor, like `worktreeMode`. It is therefore absent
 * for a worktree the host did not create in this session — which readers must
 * treat as "unknown", never as "ready".
 */
export interface WorktreeSetupStatus {
  state: WorktreeSetupState;
  /** Which stage is running, or which one failed. Absent once `ready`. */
  stage?: WorktreeSetupStage;
  startedAt: number;
  completedAt?: number;
  /**
   * One-line failure summary. Deliberately NOT the setup script's output: this
   * field rides every worktree snapshot and reaches model context through
   * `worktree.list`, while `lifecycleStatus.output` carries up to 8 KiB of
   * arbitrary command output and stays where it is. The one exception is a
   * line the failing command deliberately ends on to explain itself
   * (`SETUP_FAILURE_SUMMARY_PREFIX`), scrubbed and capped.
   */
  error?: string;
  /**
   * One record per plugin setup step this run expected, in the order they run
   * (#13807). Absent until the `plugin-steps` stage starts, and on a project
   * whose plugins declare none.
   */
  pluginSteps?: WorktreeSetupPluginStep[];
  /**
   * One record per directory the project's `cloneIgnored` names, in the order
   * declared (#16392). Written once the `copy-config` stage has tried them all
   * and kept by every later status, so a skipped clone stays visible after the
   * setup script has run. Absent when the project names none.
   */
  clones?: WorktreeSetupClone[];
}

/**
 * What became of one `cloneIgnored` directory. A skip never fails setup: the
 * setup script still runs and installs what the clone would have carried.
 */
export interface WorktreeSetupClone {
  /** The directory as the config names it, relative to the worktree. */
  path: string;
  outcome: "cloned" | "skipped";
  /** Why it was skipped, one line. Absent when cloned. */
  reason?: string;
}

/**
 * `skipped` — the step's plugin could not run it: it would not activate, never
 * bound a handler, or was no longer loaded when setup was retried. Never a
 * success.
 * `needs-approval` — the user has not allowed this step for the project.
 */
export type WorktreeSetupPluginStepState =
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "timed-out"
  | "skipped"
  | "needs-approval";

/** What became of one plugin's setup step on one worktree. */
export interface WorktreeSetupPluginStep {
  pluginId: string;
  /** The plugin's display name, for attribution. */
  pluginName: string;
  stepId: string;
  label: string;
  state: WorktreeSetupPluginStepState;
  /** One line, bounded like {@link WorktreeSetupStatus.error}. */
  error?: string;
}

/**
 * `pending` — the git worktree exists; the initialization tail has not started.
 * `running` — config copy, submodule init, the setup script and any
 * configured resource provisioning, or a plugin setup step, is in flight.
 * `ready` — every stage finished, including the no-setup-commands path.
 * `failed` / `timed-out` — a stage failed; `stage` says which. A plugin step
 * that was skipped because its plugin could not run it counts as `failed`.
 * `needs-approval` — the setup commands come from the repository, or a plugin
 * setup step has not been allowed for the project, and the user has not
 * approved them, so they were skipped. Only the user can approve them, from
 * the worktree card; the worktree itself is usable.
 */
export type WorktreeSetupState =
  | "pending"
  | "running"
  | "ready"
  | "failed"
  | "timed-out"
  | "needs-approval";

/**
 * The stages of the create tail, in the order they run. `setup-script`
 * covers the project's setup commands AND the resource provisioning that
 * optionally follows them, since a caller waiting on readiness is waiting on
 * both. `plugin-steps` runs only once that stage succeeded.
 */
export type WorktreeSetupStage = "copy-config" | "submodules" | "setup-script" | "plugin-steps";

/** One labelled run of command templates, exactly as the config file declares them. */
export interface LifecycleCommandReviewGroup {
  label: string;
  commands: string[];
}

/** A plugin setup step waiting to be allowed: "Acme will run "Provision DB"". */
export interface LifecycleCommandReviewPluginStep {
  pluginId: string;
  pluginName: string;
  stepId: string;
  label: string;
}

/** A repository file whose commands are waiting for approval. */
export interface LifecycleCommandReviewSource {
  /** Absolute path of the config or settings file the commands were read from. */
  path: string;
  groups: LifecycleCommandReviewGroup[];
}

/**
 * Everything a worktree would run that the user has not yet approved.
 *
 * `fingerprint` identifies exactly this set of commands. Approval is submitted
 * against it, so commands that change between being shown and being approved
 * are rejected rather than approved sight unseen.
 */
export interface LifecycleCommandReview {
  fingerprint: string;
  sources: LifecycleCommandReviewSource[];
  /** Plugin setup steps the user has not yet allowed for this project. */
  pluginSteps?: LifecycleCommandReviewPluginStep[];
  /**
   * Approving resumes a setup this worktree skipped, and that setup goes on to
   * provision a resource: the label of the group whose commands it runs. The
   * group appears in `sources` only while its commands are unapproved.
   */
  provisionAfterSetup?: string;
}

/** Longest failure text carried on a setup status. See {@link WorktreeSetupStatus.error}. */
export const WORKTREE_SETUP_ERROR_MAX_LENGTH = 200;

/**
 * Failure-severity classification for a settled lifecycle phase.
 * `billing-critical` — the failure may leave cloud resources running and
 * billing (resource teardown). `cosmetic` — local cleanup failed but the
 * worktree directory is about to be deleted anyway.
 */
export type WorktreeLifecyclePhaseCategory = "billing-critical" | "cosmetic";

/**
 * Settled result for a single lifecycle phase, accumulated across multi-phase
 * runs (resource-teardown then teardown) so a later phase no longer overwrites
 * an earlier phase's outcome. All fields are primitives for structured-clone
 * IPC transport. `exitCode`/`signalName` capture the child-process `close`
 * event structurally — a SIGKILL after timeout escalation is categorically
 * different from a self-inflicted non-zero exit.
 */
export interface WorktreeLifecyclePhaseResult {
  phase: WorktreeLifecyclePhase;
  state: WorktreeLifecycleState;
  category: WorktreeLifecyclePhaseCategory;
  exitCode: number | null;
  signalName: string | null;
  output?: string;
  error?: string;
  startedAt: number;
  completedAt: number;
  timedOut?: boolean;
  aborted?: boolean;
}

/** Resource status from the last manual status check */
export interface WorktreeResourceStatus {
  /** Raw status string from CLI output (e.g., "ready", "paused", "running") */
  lastStatus?: string;
  /** Last command output (tail) */
  lastOutput?: string;
  /** Error message if the last resource command failed */
  error?: string;
  /** Timestamp of the last status check */
  lastCheckedAt?: number;
  /** Resource endpoint URL from status JSON */
  endpoint?: string;
  /** Arbitrary metadata from status JSON */
  meta?: Record<string, unknown>;
  /**
   * The box's ssh target from status JSON (an `~/.ssh/config` alias or
   * `user@host`), present only on a `ready` status and only when it passes
   * the host list's target rule. Lets the worktree be opened there as a
   * Remote Host.
   */
  ssh?: string;
  /** Provider identifier from config */
  provider?: string;
  /** Timestamp (ms epoch) when resource was last resumed */
  resumedAt?: number;
  /** Timestamp (ms epoch) when resource was last paused */
  pausedAt?: number;
}

/** Git worktree - multiple working trees on same repo */
/**
 * What Daintree saw when it last ran one of an attachment's commands, or when
 * the worktree holding it disappeared. `removed` records that the holder went
 * away without a detach Daintree could run, so nothing was observed to clean
 * up after it.
 */
export interface ProjectAttachmentObservation {
  action: "attach" | "detach" | "status" | "removed";
  /** The worktree the command ran against (or the one that was removed). */
  worktreeId: string;
  state: "success" | "failed" | "timed-out" | "needs-approval";
  output?: string;
  error?: string;
  at: number;
}

/**
 * One project attachment as a worktree card sees it. Every worktree carries the
 * project's full list so any of them can offer "Attach here"; only the holder
 * has `heldHere`.
 */
export interface WorktreeAttachment {
  name: string;
  heldHere: boolean;
  /** The worktree holding it, when one does. */
  holderWorktreeId?: string;
  hasStatusCommand: boolean;
  /** A request for this attachment is queued or running, on any worktree. */
  busy?: boolean;
  /** The command running for this attachment against this worktree. */
  running?: "attach" | "detach" | "status";
  /** The last attach/detach/removal observed against this worktree. */
  lastResult?: ProjectAttachmentObservation;
  /** The holder's last status-command observation. */
  status?: ProjectAttachmentObservation;
}

export interface Worktree {
  /** Stable identifier for this worktree (normalized absolute path) */
  id: string;

  /** Absolute path to the worktree root directory */
  path: string;

  /** Human-readable name (branch name or last path segment) */
  name: string;

  /** Git branch name if available (undefined for detached HEAD) */
  branch?: string;

  /** HEAD commit hash (only populated when in detached HEAD state) */
  head?: string;

  /** Whether this worktree is in detached HEAD state */
  isDetached?: boolean;

  /** Current in-progress git operation (REBASING, MERGING, CHERRY_PICKING, REVERTING, APPLYING_MAILBOX). Absent when no blocking operation is in progress. */
  repoState?: RepoState;

  /** Whether this is the currently active worktree based on cwd */
  isCurrent: boolean;

  /**
   * Whether this is the main worktree (project permanent worktree).
   * Taken from git's first `worktree list --porcelain` entry, which is always
   * the main worktree — not a path match against the project root (#2251: the
   * path-canonicalization variant failed closed and dropped delete protection
   * for every row when the root was unavailable).
   * Main worktrees are protected from deletion and cleanup operations.
   */
  isMainWorktree?: boolean;

  /** Path to the .git directory */
  gitDir?: string;

  /** Summary of work being done (last commit message or status) */
  summary?: string;

  /** Number of modified files in this worktree */
  modifiedCount?: number;

  /** Recent git status changes for this worktree */
  changes?: FileChangeDetail[];

  /** High-level mood/state for dashboard sorting */
  mood?: WorktreeMood;

  /** Most recent valid dirty-file modification time or HEAD committer time (milliseconds since epoch) */
  lastActivityTimestamp?: number | null;

  /** Timestamp when worktree directory was created (milliseconds since epoch, for sorting) */
  createdAt?: number;

  /** Content from .git/daintree/note file (for AI agent status communication) */
  aiNote?: string;

  /** Timestamp when the note file was last modified (milliseconds since epoch) */
  aiNoteTimestamp?: number;

  /** GitHub issue number extracted from branch name (e.g., 158 from feature/issue-158-description) */
  issueNumber?: number;

  /** GitHub pull request number linked to this worktree's issue or branch */
  prNumber?: number;

  /** GitHub pull request URL for quick access */
  prUrl?: string;

  /** Pull request state: open, merged, or closed */
  prState?: "open" | "merged" | "closed";

  /**
   * Roll-up CI check status for the PR's head commit, in the normalized
   * forge vocabulary. Absent when the PR has no checks configured or before
   * the first PR poll has landed.
   */
  prCiStatus?: CIStatusState;

  /** Pull request title */
  prTitle?: string;

  /** Timestamp when the PR state was last updated by the workspace-host */
  prLastUpdatedAt?: number;

  /** GitHub issue title */
  issueTitle?: string;

  /**
   * Who owns `issueNumber` (#13744) — see `IssueProvenance`. Absent means the
   * code forge's number; present when an issues provider served the link or
   * claimed the branch name in its own key format.
   */
  issueProviderId?: string;
  issueId?: string;
  issueKey?: string;

  /**
   * Offline-derived sentence-cased title parsed from the `issue-<n>-<slug>`
   * branch naming convention. Used as a fallback headline when `issueTitle`
   * hasn't been fetched yet so the sidebar never shows the raw slug.
   */
  branchDerivedTitle?: string;

  /**
   * PR number this worktree was created from via the GitHub PR dropdown (#8888).
   * When set, the card shows the PR title as the primary headline with the linked
   * issue underneath, inverting the default issue-first display.
   */
  sourcePrNumber?: number;

  /** Timestamp when the issue title was last updated by the workspace-host */
  issueLastUpdatedAt?: number;

  /** Worktree changes snapshot */
  worktreeChanges?: WorktreeChanges | null;

  /** Whether this worktree is locked (git worktree lock) */
  isLocked?: boolean;

  /** Reason the worktree is locked, if provided */
  lockReason?: string;

  /** Whether git considers this worktree prunable */
  isPrunable?: boolean;

  /** Reason git considers this worktree prunable, if provided */
  prunableReason?: string;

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
   * How far post-create initialization has got. Absent for a worktree this
   * host process did not create — see {@link WorktreeSetupStatus}.
   */
  setupStatus?: WorktreeSetupStatus;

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
   * repo. Mirrors `RepoFetchCoordinator`'s per-commondir `lastSuccessfulFetch`
   * so all sibling worktrees sharing a `.git/objects` see the same timestamp.
   * `null` until the first successful fetch lands.
   */
  lastFetchedAt?: number | null;

  /** Epoch ms of the last completed git status check for this worktree. */
  lastGitStatusCheckedAt?: number;

  /**
   * True when this worktree's repo is currently in an auth-failed fetch state
   * (mirrored from `RepoFetchCoordinator.failure.kind === "auth"`). The card
   * surfaces a "Sign in to refresh" affordance when this is true and the
   * remote is GitHub; for other hosts the affordance stays silent.
   */
  fetchAuthFailed?: boolean;

  /**
   * True when the most recent fetch failed for a transient reason (network
   * unavailable / generic transient / repo-not-found-first). Surfaces as a
   * "Couldn't reach origin" tooltip line so users can distinguish a stale
   * count from one that's intentionally suppressed.
   */
  fetchNetworkFailed?: boolean;

  /**
   * The last git status read for this worktree ended without an answer: it
   * timed out, or a git already stopped there had not exited. Absent once a
   * read answers. `worktreeChanges` still holds whatever was last observed.
   */
  gitStatusUnanswered?: GitStatusUnanswered;

  /**
   * Git status isn't being run here because `.git` still holds online-only
   * files. `worktreeChanges` still holds whatever was last observed.
   */
  gitStatusWaitingForDownload?: boolean;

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
   * match the remote's fetch URL, or `null` when no registered provider
   * matches. Resolved at monitor start from the provider-matcher table main
   * relays into the workspace hosts; gates forge affordances (PR badge,
   * "sign in to refresh") without naming any one forge.
   */
  matchedForgeProviderId?: string | null;

  /**
   * Provider-agnostic projection of the worktree's linked forge resources
   * (issue and/or PR). Replaces the legacy flat `prNumber` / `prState` /
   * `issueNumber` / `issueTitle` fields.
   */
  linked?: PluginWorktreeLinked | null;

  /** Resource status from the last manual status check */
  resourceStatus?: WorktreeResourceStatus;

  /** Connect command from .daintree/config.json resource block */
  resourceConnectCommand?: string;

  /** Whether this worktree's project has a resource config block */
  hasResourceConfig?: boolean;

  /** Whether the configured resource environment has a pause command */
  hasPauseCommand?: boolean;

  /** Whether the configured resource environment has a resume command */
  hasResumeCommand?: boolean;

  /** Whether the configured resource environment has a teardown command */
  hasTeardownCommand?: boolean;

  /** Whether the configured resource environment has a status command */
  hasStatusCommand?: boolean;

  /** Whether the configured resource environment has a provision command */
  hasProvisionCommand?: boolean;

  /**
   * True when the lifecycle or resource commands this worktree would run come
   * from the repository and have not been approved, so none of them will run.
   * Absent until the host has checked.
   */
  lifecycleCommandsNeedApproval?: boolean;

  /** The project's attachments, as seen from this worktree. Absent when none are declared. */
  attachments?: WorktreeAttachment[];

  /** Worktree environment mode ("local" or an environment key from resourceEnvironments) */
  worktreeMode?: string;

  /** Cached display label for the environment (e.g., "Docker", "Akash") */
  worktreeEnvironmentLabel?: string;

  /**
   * True when `path` falls outside `dirname(projectRootPath)` — the boundary
   * every Daintree-created worktree is structurally confined to, since
   * `validatePathPattern` rejects any pattern that escapes `{parent-dir}` and
   * `assertWorktreePathContained` enforces it on create. Marks a worktree git
   * reports but Daintree did not place (e.g. an agent's scratch worktree).
   * `undefined` when the boundary can't be determined; consumers must treat
   * only `true` as external so an unresolvable root can never flag the list.
   */
  isExternal?: boolean;

  /**
   * True when the worktree path is mounted via WSL (\\wsl$\… or
   * \\wsl.localhost\…). Detected at bind time on Windows; never set on
   * macOS/Linux.
   */
  isWslPath?: boolean;

  /** WSL distro name parsed from the UNC mount, when `isWslPath` is true. */
  wslDistro?: string;

  /**
   * Whether the detected `wslDistro` matches the WSL default distro and
   * Daintree can therefore route git operations through `wsl.exe git` (which
   * always targets the default distro). `'eligible'` shows the enable button;
   * `'ineligible'` shows a read-only informational note; `'unprobed'` (or
   * absent) means the probe hasn't resolved yet or failed.
   */
  wslGitEligible?: WslGitEligibility;

  /**
   * User has opted in to routing this worktree's git operations through WSL.
   * Persisted main-side in `wslGitByWorktree`; mirrored into the snapshot so
   * the renderer can hide the banner without a separate IPC round-trip.
   */
  wslGitOptIn?: boolean;

  /**
   * User has dismissed the WSL git banner without opting in. Banner stays
   * hidden until they explicitly enable WSL git from settings (future).
   */
  wslGitDismissed?: boolean;

  /**
   * POSIX path inside the WSL distro (always starts with `/`); present only
   * when `isWslPath` is true. Populated upstream by `enrichWorktreeWithWsl`
   * from `detectWslPath(path).posixPath` so downstream consumers (e.g.
   * `WorktreeMonitor`) do not re-parse the UNC.
   */
  wslPosixPath?: string;
}

/** Runtime worktree state (internal to WorktreeService) */
export interface WorktreeState extends Worktree {
  /** Alias for id (compatibility with some internal APIs) */
  worktreeId: string;
  /** Current changes snapshot (null if not yet calculated) */
  worktreeChanges: WorktreeChanges | null;
  /** Override to ensure the canonical dirty-file-or-commit activity timestamp is always present */
  lastActivityTimestamp: number | null;
}

/**
 * A worktree list paired with the workspace host's own answer to "is there a
 * repository here at all".
 *
 * The list on its own cannot be read as that answer. An empty array means "no
 * repository", "the host has not registered yet" and "the readiness gate timed
 * out" all at once, and the renderer has no way to tell them apart — so it has
 * to treat every empty list as unknown and keep whatever worktree state it
 * already had (#11234). That is correct for a slow host and wrong for a folder
 * with no `.git`, which is how a workspace ends up adopting the app-global
 * active worktree left behind by a different project (#11650).
 *
 * `gitBacked` closes that gap with the host's live probe rather than the
 * project row's persisted `gitBacked` column, whose NULL means both "real
 * repository" and "never classified" and so cannot gate anything. `null` here
 * is the honest "not classified yet" — callers must treat it as unknown and
 * stay permissive, never as `false`.
 */
/**
 * The outcome of creating a worktree.
 *
 * `branch` is what the host actually landed on, not what was asked for:
 * collision recovery can suffix the name or switch to reusing an existing local
 * branch. It is part of the RESULT rather than something a caller reads back,
 * because the worktree rows a renderer sees arrive over a different port than
 * this value and have no ordering relationship with it.
 */
export interface WorktreeCreateResult {
  worktreeId: string;
  branch: string;
  /**
   * Setup state at the moment creation returned — normally `pending` or
   * `running`, since the initialization tail outlives the create. `unknown`
   * only when the host answered without it.
   */
  setupState: WorktreeSetupState | "unknown";
  /**
   * The full id of the commit the new branch started at, present only when
   * the create was asked to `fetchBase` and did. It names the start, not the
   * branch's tip by the time anyone reads it.
   */
  startCommit?: string;
}

export interface WorktreeListResult {
  worktrees: WorktreeState[];
  gitBacked: boolean | null;
}

/**
 * One phase of the teardown a worktree delete runs before `git worktree
 * remove`, as the delete-confirm surfaces preview it. Commands are already
 * variable-substituted, so they read exactly as they will run.
 */
export interface WorktreeTeardownPhasePreview {
  phase: "attachment-detach" | "resource-teardown" | "teardown";
  /** The attachment an `attachment-detach` phase releases. */
  attachment?: string;
  commands: string[];
  /**
   * `false` when the commands come from a repository config the user has not
   * approved. The delete skips that phase rather than waiting for an answer.
   */
  approved: boolean;
}

/** Every teardown phase a delete would attempt, in execution order. */
export interface WorktreeTeardownPreview {
  phases: WorktreeTeardownPhasePreview[];
}
