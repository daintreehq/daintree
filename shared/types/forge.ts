/**
 * Forge provider abstraction — foundation types.
 *
 * A "forge" is the developer-platform layer that sits on top of git: issues,
 * pull/merge requests, reviews, CI roll-up, releases, project boards, and
 * auth. See `docs/architecture/forge-provider-abstraction.md` for the design.
 *
 * This module is the runtime contract a forge plugin implements
 * (`ForgeProviderImpl`) plus the manifest entry that registers it
 * (`ForgeProviderContribution`). It is type-only and carries zero runtime
 * behavior — the host registry, SDK host API, and GitHub built-in plugin
 * land in later PRs of the migration plan.
 *
 * The host abstracts deliberately little: a thin shared interface for what
 * genuinely converges, a capability mechanism for what does not, and a
 * `rawData` escape hatch on every returned shape. The host never inspects
 * `rawData`; it exists for plugin-shipped views to consume their own data.
 * A first-party read of `rawData` is an interface-review signal — the missing
 * field should be promoted to the typed surface or a capability instead.
 */

/**
 * Identity of a repository on a forge, derived from a git remote URL via
 * {@link ForgeProviderImpl.parseRemote}.
 */
export interface RepoRef {
  host: string;
  owner: string;
  repo: string;
  rawData: unknown;
  /**
   * Absolute on-disk root of the project (its main worktree), injected by the
   * host so a file- or CLI-backed provider doesn't have to reconstruct the
   * directory from `repo` via `getActiveWorktree()`. It's the project root, not
   * the active linked worktree — project-scoped forge data lives once at the
   * root; a provider that genuinely needs the active worktree still reads it
   * from `getActiveWorktree()`. Present on refs the host resolves for a concrete
   * project; absent for synthetic refs or legacy callers, so consume it
   * defensively (`if (repo.projectPath)`). A network provider ignores it. Never
   * embed it in a remote API payload or a persisted cache key — it's host-local
   * context, not repository identity.
   */
  projectPath?: string;
}

/**
 * Provider-agnostic reference to a single resource (issue or PR). Used by
 * branch→PR linkage payloads so consumers can route back through the owning
 * provider without re-parsing.
 */
export interface ResourceRef {
  providerId: string;
  owner: string;
  repo: string;
  number: number;
  rawData: unknown;
}

/**
 * Normalized PR state. Provider enums diverge (GitHub `OPEN|CLOSED|MERGED`,
 * GitLab `opened|closed|locked|merged`, Bitbucket `OPEN|MERGED|DECLINED|
 * SUPERSEDED`, Gitea `open|closed`); the host normalizes to this set and
 * preserves the verbatim provider value as `rawState`. When submitting state
 * back to a provider API, plugins use `rawState`, never the normalized value.
 */
export type NormalizedPRState = "open" | "merged" | "closed" | "declined";

/** Normalized issue state. `rawState` preserves the verbatim provider value. */
export type NormalizedIssueState = "open" | "closed";

/**
 * Normalized review-decision roll-up for a PR — the aggregate approval state a
 * row badge needs without an N+1 per-PR review fetch. Provider enums diverge
 * (GitHub `reviewDecision`: `APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED`;
 * GitLab `approvalState`; Bitbucket "approved-by" lists); the host normalizes
 * to this closed set. `null` means the provider does not gate on reviews (no
 * required reviewers configured), distinct from `undefined` which means the
 * provider did not report a decision. Provider-specific states belong in
 * `rawData`, never here.
 */
export type NormalizedReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;

/**
 * Uniform rate-limit projection. Plugins parse their own transport (e.g. the
 * GitHub GraphQL `rateLimit` node) and populate this shape; the host renders
 * the rate-limit indicator from it. `null` means the provider does not report
 * that dimension.
 */
export interface RateLimitInfo {
  limit: number | null;
  remaining: number | null;
  /** Epoch milliseconds. */
  resetAt: number | null;
  secondaryThrottled?: boolean;
  /**
   * Background-poll cadence multiplier derived from the remaining rate-limit
   * budget. `1` at full speed; values above `1` stretch background fetch
   * intervals so multiple instances drawing on the same token budget back off
   * in step. Only the idle (background) branch is scaled; the active/focused
   * poll cadence is unaffected.
   */
  throttleMultiplier?: number;
}

/**
 * Merge-state observations a provider can report for a PR. `"conflicts"`: the
 * forge reported the head conflicts with the base branch (GitHub
 * `mergeStateStatus: DIRTY`, GitLab `detailed_merge_status: conflict`).
 */
export type PRMergeState = "conflicts";

/** Merge strategy shared across forges. */
export type PRMergeMethod = "merge" | "squash" | "rebase";

/**
 * Where the forge says a PR stands on merging right now, in GitHub's
 * `mergeStateStatus` vocabulary. `clean`, `unstable` and `has_hooks` can merge
 * immediately; `blocked` and `behind` are waiting on requirements; `unknown`
 * means the forge hasn't computed it yet and must never read as mergeable.
 */
export type PRMergeStatus =
  | "clean"
  | "unstable"
  | "has_hooks"
  | "blocked"
  | "behind"
  | "dirty"
  | "unknown";

/**
 * A merge the forge itself has been asked to carry out later, whoever asked.
 * `auto-merge`: armed to merge once requirements pass (`method` is `null` when
 * a merge queue decides it). `queued`: already in the base branch's merge
 * queue. The host only reports this — the forge decides if and when it lands.
 */
export type PRMergeIntent =
  | {
      kind: "auto-merge";
      method: PRMergeMethod | null;
      /** Epoch milliseconds, or `null` when the forge reported no time. */
      enabledAt: number | null;
      /** Login of whoever armed it, when the forge reports one. */
      enabledBy?: string;
    }
  | {
      kind: "queued";
      /** 1-based queue position, or `null` when unreported. */
      position: number | null;
    };

/** One commit a pull request would merge, for previews. */
export interface PRCommitSummary {
  sha: string;
  /** First line of the commit message. */
  subject: string;
  /** Commit author as the forge names them, when reported. */
  author?: string;
}

/**
 * Boolean-ish CI roll-up. The host renders a summary; it does not graph checks.
 * Callers needing the individual checks behind this verdict read
 * {@link ChecksCapability.getChecks} instead.
 */
export type CIStatusState = "success" | "failure" | "pending" | "neutral" | "unknown";

export interface CIStatus {
  state: CIStatusState;
  total: number;
  passed: number;
  failed: number;
  pending: number;
  /** Whether required-checks gating is currently satisfied, if the provider gates. */
  requiredChecksPassing?: boolean;
  /**
   * Commit the provider actually read this verdict from, which can trail the
   * PR's head for a few seconds after a push. The host never shows a verdict
   * for a commit other than the head it last observed. Omit when unknown.
   */
  headSha?: string;
  /** Opaque freshness token the host round-trips; see {@link FetchOptions}. */
  freshnessToken?: string;
  /** `true` when unchanged since `ifNotChangedSince`; see {@link FetchOptions}. */
  notModified?: boolean;
  rawData: unknown;
}

/**
 * Normalized lifecycle state of one CI check. Deliberately narrower than any
 * one forge's vocabulary: a check is either not started, running, or finished.
 */
export type CheckRunStatus = "queued" | "in_progress" | "completed";

/**
 * Normalized terminal outcome of one CI check, absent while `status` is not
 * `completed` — and also when the provider reported an outcome this vocabulary
 * doesn't model. Absence therefore means "no verdict to report", never "passed":
 * the roll-up from {@link ForgeProviderImpl.getCIStatus} stays the authority on
 * whether a PR is green.
 */
export type CheckRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "timed_out"
  | "action_required"
  | "skipped";

/**
 * One CI check on a pull request, as returned by
 * {@link ChecksCapability.getChecks}. Providers normalize their own check and
 * legacy-status vocabularies onto this shape; anything that doesn't map is
 * preserved verbatim in `rawData` rather than forced into a wrong bucket.
 */
export interface CheckRun {
  /** Display name of the check, as the forge reports it. Not unique — matrix jobs repeat. */
  name: string;
  status: CheckRunStatus;
  conclusion?: CheckRunConclusion;
  /** Whether this check gates merging, when the provider reports required-check data. */
  required?: boolean;
  /** Provider URL for this check's output or job log — the link that turns a diagnosis into a next step. */
  detailsUrl?: string;
  /**
   * Display name of the workflow or pipeline that ran this check (a GitHub
   * Actions workflow), when the provider reports one. Two workflows can each
   * own a job with the same `name`; this is what tells them apart.
   */
  workflow?: string;
  /**
   * Display name of the app or integration that reported this check (a GitHub
   * App such as "GitHub Actions"), when the provider reports one. Absent on
   * legacy commit statuses, which carry no reporter identity.
   */
  app?: string;
  rawData: unknown;
}

/**
 * Optional per-check CI read, the diagnostic counterpart to the
 * {@link ForgeProviderImpl.getCIStatus} roll-up (#11786). The roll-up answers
 * "is it green?"; this answers "which check failed, and where do I read its
 * log?" — the question that actually starts the work. Kept separate rather than
 * widened onto `getCIStatus` because it costs an extra request per PR, and the
 * host's own CI indicator only ever renders the summary.
 *
 * Returns `null` only when the pull request doesn't exist. A PR that simply has
 * no checks returns `{ checks: [] }`, and a provider that can't serve checks at
 * all is absent from `ForgeProviderImpl.checks` and rejects at the host — the
 * three cases lead a caller to opposite conclusions, so none may present as
 * another. For the same reason implementations return the complete check list
 * or reject: a silently truncated list is a wrong answer, not a partial one.
 */
export interface ChecksCapability {
  getChecks(
    repo: RepoRef,
    prNumber: number,
    options?: FetchOptions
  ): Promise<{ checks: CheckRun[] } | null>;
}

/**
 * Normalized state of one deployment. `pending` has not started (queued, or
 * waiting on an approval), `success` is deployed, and `inactive` no longer
 * serves: superseded, torn down, or abandoned before it finished. `unknown` is
 * a state this vocabulary doesn't model; the provider's own value stays in
 * `rawData`.
 */
export type DeploymentState =
  | "pending"
  | "in_progress"
  | "success"
  | "failure"
  | "inactive"
  | "unknown";

/**
 * What {@link DeploymentsCapability.getDeployments} reports on: a branch by its
 * short name (`feature/login`, not `refs/heads/feature/login`), or a pull
 * request by number. Ask by pull request when there is one: a forge can tie
 * deployments to a pull request, such as one made from its merge ref, that its
 * branch alone doesn't reach.
 */
export type DeploymentTarget =
  | { kind: "branch"; branch: string }
  | { kind: "pullRequest"; prNumber: number };

/**
 * One deployment the forge recorded, as returned by
 * {@link DeploymentsCapability.getDeployments}. Every field is the forge's own
 * record: `url` is the address the deployment reported, never one built from a
 * host's naming pattern, and it is absent when none was reported.
 */
export interface Deployment {
  /** Provider's id for the deployment, stable within the repository. */
  id: string;
  /** Environment name exactly as the forge records it (`Preview – web`, `production`). */
  environment: string;
  state: DeploymentState;
  /** Address the deployment's latest status reported, when it reported one. */
  url?: string;
  /** When the deployment was created, epoch milliseconds. */
  createdAt: number;
  /** When the deployment or its latest status last changed, epoch milliseconds. */
  updatedAt: number;
  /** Commit that was deployed, when the forge reports it. */
  commitSha?: string;
  /** Qualified ref the deployment was made from (`refs/heads/main`), when the forge recorded one rather than a commit. */
  ref?: string;
  rawData: unknown;
}

/**
 * Optional read of where a branch or pull request is deployed, from the
 * deployments the forge itself recorded for it (#17248). Nothing is read until
 * a caller asks, so a project that never looks pays nothing.
 *
 * Returns the deployments the forge associates with the target, newest first
 * by creation time, failed and inactive ones included. A provider may read only
 * part of a target's history, so the list can be incomplete. One environment
 * can appear more than once, such as a rollout still in progress beside the
 * deployment it is replacing, so pick per environment rather than per row.
 *
 * `null` means the branch or pull request doesn't exist on the forge; one with
 * nothing deployed returns `{ deployments: [] }`. A provider that can't read
 * deployments at all leaves this field absent, and the host reports nothing.
 */
export interface DeploymentsCapability {
  getDeployments(
    repo: RepoRef,
    target: DeploymentTarget
  ): Promise<{ deployments: Deployment[] } | null>;
}

/** Result of validating stored credentials against the provider. */
export interface AuthValidation {
  valid: boolean;
  scopes?: string[];
  /** Epoch milliseconds, or `null` when the token does not expire. */
  expiresAt?: number | null;
  error?: string;
  /**
   * Login of the account the credential authenticates as, when the provider
   * learns it during validation. Display-only: the host shows it next to a
   * saved credential and never derives behavior from it.
   */
  account?: string;
}

/**
 * Opaque credential the host passes through without inspecting. Token
 * storage, refresh, SSO, scope validation, and OAuth flows are fully owned
 * by the plugin.
 */
export interface Credentials {
  kind: "bearer" | "basic";
  value: string;
}

/** Repository metadata roll-up. */
export interface RepoMetadata {
  defaultBranch: string;
  isPrivate: boolean;
  isFork: boolean;
  isArchived: boolean;
  description?: string | null;
  license?: string | null;
  topics?: string[];
  /** How pull requests may merge here, when the provider reports it. */
  mergeSettings?: RepoMergeSettings;
  /**
   * `false`: the provider never reports what the host's in-app merge previews
   * (a PR's merge status, head commit and commits, and these merge settings),
   * so the host offers no in-app merge and links to the forge instead. Absent
   * or `true`: a read missing those fields is treated as transient.
   */
  mergePreviewSupported?: boolean;
  /** Opaque freshness token the host round-trips; see {@link FetchOptions}. */
  freshnessToken?: string;
  /** `true` when unchanged since `ifNotChangedSince`; see {@link FetchOptions}. */
  notModified?: boolean;
  rawData: unknown;
}

/** Repository merge settings, as the forge reports them. */
export interface RepoMergeSettings {
  /** Methods the repository allows, in the forge's own order. */
  allowedMethods: PRMergeMethod[];
  /** The method the forge would preselect for the viewer, when reported. */
  viewerDefaultMethod?: PRMergeMethod;
  /** Whether the repository lets anyone arm auto-merge at all. */
  autoMergeAllowed: boolean;
}

/**
 * Paged-listing options. Advisory — providers ignore options they do not
 * support — except ordering: a provider that can't serve `sort` `"created"` /
 * `"updated"` in the requested `direction` refuses it by name rather than
 * return a page in some other order (#15604). `cursor` is opaque and
 * provider-defined.
 */
export interface ListOptions {
  /**
   * State filter. `"merged"` is PR-only — `listIssues` providers treat it as
   * the default open set since issues have no merged state. Advisory: a
   * provider that can't filter by a given state ignores it.
   */
  state?: "open" | "closed" | "merged" | "all";
  cursor?: string | null;
  perPage?: number;
  labels?: string[];
  assignee?: string;
  sort?: string;
  direction?: "asc" | "desc";
  /** Free-text search query. Advisory — providers ignore it if unsupported. */
  search?: string;
  /**
   * Skip the provider's in-memory list cache and any in-flight coalescing, and
   * fetch fresh data. The result still populates the cache for later reads.
   * Providers that don't cache ignore this. Advisory only.
   */
  bypassCache?: boolean;
  /**
   * Opaque freshness token from a prior {@link Page.freshnessToken} response.
   * Advisory: providers that support conditional listing skip the fetch and
   * return `notModified: true` when nothing changed; providers for which
   * probing costs the same as fetching may ignore it. See {@link FetchOptions}.
   */
  ifNotChangedSince?: string;
}

/**
 * Conditional-fetch options for the single-resource methods ({@link
 * ForgeProviderImpl.getIssue}, {@link ForgeProviderImpl.getPR}, {@link
 * ForgeProviderImpl.getCIStatus}, {@link ForgeProviderImpl.getRepoMetadata}).
 *
 * Freshness pass-through, end to end: the host stores the `freshnessToken` a
 * provider returns on a response shape and hands it back here as
 * `ifNotChangedSince` on the next call. The token is OPAQUE — REST providers
 * pack an ETag (`If-None-Match`), GraphQL providers pack a timestamp tuple; the
 * host only byte-compares two tokens for equality and never interprets one.
 *
 * `ifNotChangedSince` is advisory: a provider may ignore it whenever probing
 * for change costs the same as a full fetch. When a provider honors it and the
 * resource is unchanged, it sets `notModified: true` on the returned shape and
 * the host keeps its own cached copy. A `null` return still means "no such
 * resource" definitively — it is never a 304-equivalent.
 */
export interface FetchOptions {
  /** Opaque freshness token from a prior response; advisory (see above). */
  ifNotChangedSince?: string;
  /**
   * Read past any provider-side response cache. Set when the caller is about to
   * act on the answer — a confirm previewing what a write will touch.
   */
  fresh?: boolean;
}

/**
 * One page of results. `nextCursor` is `null` when there are no more pages.
 * Client-side filtering across pages is forbidden — listing filters go
 * through {@link ListOptions} and the provider's native query.
 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount?: number;
  /**
   * Opaque token capturing this page's freshness — the host stores it and
   * passes it back as {@link ListOptions.ifNotChangedSince} on the next call.
   * The host never interprets it (see {@link FetchOptions}).
   */
  freshnessToken?: string;
  /**
   * `true` when the provider honored `ifNotChangedSince` and nothing changed —
   * the host keeps its cached page. Only meaningful alongside `freshnessToken`;
   * `items` may be empty in this case.
   */
  notModified?: boolean;
  /**
   * Where the provider got this page: `"network"` when it read the forge for
   * this call, `"cache"` when it served a page it read earlier. Only a page
   * read now moves the toolbar's open count; a cached page's `totalCount` is an
   * older observation. Omit it when the provider can't say.
   */
  source?: "network" | "cache";
}

/** Minimal actor projection. */
export interface ForgeUser {
  login: string;
  avatarUrl?: string;
  rawData: unknown;
}

export interface ForgeLabel {
  name: string;
  color?: string;
}

/**
 * Compact projection of a PR linked to an issue, for list-row badges. The
 * provider decides what "linked" means on its forge (GitHub closing
 * references, GitLab related MRs, …).
 */
export interface LinkedPRSummary {
  number: number;
  state: NormalizedPRState;
  url: string;
  ciStatus?: CIStatusState;
  /** See {@link PR.mergeState}. */
  mergeState?: PRMergeState;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  state: NormalizedIssueState;
  /** Verbatim provider state value — use this when submitting state back. */
  rawState: string;
  url: string;
  author?: ForgeUser;
  assignees: ForgeUser[];
  labels: ForgeLabel[];
  /** Comment count, when the provider reports one. */
  commentCount?: number;
  /** Linked PR, when the provider links issues to PRs. */
  linkedPR?: LinkedPRSummary;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds. */
  updatedAt: number;
  /** Epoch milliseconds, or `null` while open. */
  closedAt?: number | null;
  /** Opaque freshness token the host round-trips; see {@link FetchOptions}. */
  freshnessToken?: string;
  /** `true` when unchanged since `ifNotChangedSince`; see {@link FetchOptions}. */
  notModified?: boolean;
  /**
   * The provider's own stable id for the issue (Linear's UUID), when `number`
   * is only a display-scoped counter that can change (an issue moved between
   * teams is renumbered). Stored on explicit worktree links as provenance.
   */
  id?: string;
  /** Display identifier when the provider has one beyond `#number` (`"ENG-123"`). */
  key?: string;
  /**
   * Complete branch name the provider suggests for work on this issue. Used
   * verbatim when present — no `feature/` or username prefix is added — so a
   * tracker that links branches by naming convention recognises it.
   */
  branchName?: string;
  /**
   * Canonical id of the provider that served this issue. Host-stamped, and only
   * when the project's issues come from a provider other than its code forge:
   * the stamp is what tells creation flows to persist an explicit link, since
   * the number alone would otherwise be read back as a code-forge issue.
   */
  providerId?: string;
  rawData: unknown;
}

/**
 * Normalized input for {@link ForgeProviderImpl.createIssue}. Mirrors the
 * lowest common denominator across forges — `title` is required, `body` and
 * `labels` are optional. Providers map these onto their own create payload and
 * silently ignore fields they don't support.
 */
export interface CreateIssueInput {
  title: string;
  body?: string;
  labels?: string[];
}

/**
 * Normalized input for {@link ForgeProviderImpl.createPR}. Provider-neutral:
 * `head` and `base` are branch names, `title` is required, `body` and `draft`
 * are optional. Providers map these onto their own create payload and silently
 * ignore fields they don't support.
 */
export interface CreatePRInput {
  /** Source branch the changes come from. */
  head: string;
  /** Target branch the PR merges into. */
  base: string;
  title: string;
  body?: string;
  draft?: boolean;
}

/**
 * Normalized input for {@link ForgeProviderImpl.mergePR}. `mergeMethod` names
 * the strategy shared across forges; providers reject methods they don't
 * support. `commitTitle`/`commitMessage` override the merge commit text when
 * the chosen method produces a commit.
 */
export interface MergePRInput {
  mergeMethod?: "merge" | "squash" | "rebase";
  commitTitle?: string;
  commitMessage?: string;
  /**
   * Head commit the caller reviewed. When set, the forge refuses the merge if
   * the PR's head has moved since, rather than merging commits nobody saw.
   */
  expectedHeadSha?: string;
  /**
   * Base branch the caller previewed. When set, the provider re-reads the PR
   * and refuses the merge if it has been retargeted since.
   */
  expectedBaseRef?: string;
}

/** Input for {@link AutoMergeCapability.enable}. */
export interface EnableAutoMergeInput {
  /** Ignored by forges whose merge queue picks the method. */
  mergeMethod?: PRMergeMethod;
  /**
   * Head commit the caller reviewed. Required: the forge must refuse to arm a
   * head that moved between review and click.
   */
  expectedHeadSha: string;
  /** Base branch the caller previewed; the provider refuses if the PR was retargeted. */
  expectedBaseRef?: string;
}

/**
 * Outcome of {@link AutoMergeCapability.enable}. `already-mergeable`: the forge
 * declined to arm because the PR can merge now — the caller must ask the user
 * again before any immediate merge, never fall through to one. Every other
 * failure rejects.
 */
export type EnableAutoMergeResult =
  | { prNumber: number; outcome: "armed"; mergeIntent: PRMergeIntent | null }
  | { prNumber: number; outcome: "already-mergeable"; message: string };

/**
 * Outcome of {@link AutoMergeCapability.disable}: `disarmed` cancelled an armed
 * auto-merge, `dequeued` removed the PR from a merge queue, `not-pending` found
 * nothing to cancel by the time the request ran.
 */
export interface DisableAutoMergeResult {
  prNumber: number;
  outcome: "disarmed" | "dequeued" | "not-pending";
}

/**
 * Optional capability: ask the forge to merge a PR once its requirements pass
 * ("merge when ready"), or cancel that request. The forge decides if and when
 * the merge happens; the host never polls and merges on its behalf.
 */
export interface AutoMergeCapability {
  enable(
    repo: RepoRef,
    prNumber: number,
    input: EnableAutoMergeInput
  ): Promise<EnableAutoMergeResult>;
  disable(repo: RepoRef, prNumber: number): Promise<DisableAutoMergeResult>;
}

/**
 * Normalized input for {@link ForgeProviderImpl.editPR}. Both fields are
 * optional; callers supply at least one. Providers ignore unset fields.
 */
export interface EditPRInput {
  title?: string;
  body?: string;
}

/**
 * Provider-neutral reason an issue was closed. GitHub maps `completed` /
 * `not_planned` onto its `state_reason`; forges without the concept ignore it.
 */
export type IssueCloseReason = "completed" | "not_planned" | "duplicate";

/**
 * Normalized input for {@link ForgeProviderImpl.editIssue}. Both fields are
 * optional so callers can patch the title, the body, or both — providers apply
 * only the fields present and leave the rest untouched. Callers must supply at
 * least one field; an all-empty input is rejected by the host.
 */
export interface EditIssueInput {
  title?: string;
  body?: string;
}

/**
 * Normalized projection of an issue comment — both the one created via
 * {@link ForgeProviderImpl.addIssueComment} and the ones read back via
 * {@link IssueCommentCapability.listIssueComments}. Mirrors the lowest common
 * denominator across forges.
 */
export interface IssueComment {
  /** Provider comment id, as a string so non-numeric forges fit. */
  id: string;
  body: string;
  url: string;
  author?: ForgeUser;
  /** Epoch milliseconds. */
  createdAt: number;
  rawData: unknown;
}

export interface PR {
  number: number;
  title: string;
  body: string;
  state: NormalizedPRState;
  /** Verbatim provider state value — use this when submitting state back. */
  rawState: string;
  isDraft: boolean;
  merged: boolean;
  url: string;
  author?: ForgeUser;
  baseRef: string;
  headRef: string;
  /** `null` when the provider has not computed mergeability yet. */
  mergeable?: boolean | null;
  /**
   * Normalized aggregate review decision, for row badges without an N+1
   * per-PR review fetch. `null` when the provider doesn't gate on reviews,
   * `undefined` when not reported. See {@link NormalizedReviewDecision}.
   */
  reviewDecision?: NormalizedReviewDecision;
  /** Comment count, when the provider reports one. */
  commentCount?: number;
  /** Roll-up CI status for the head commit, when the provider reports one in lists. */
  ciStatus?: CIStatusState;
  /**
   * A merge-state observation the provider reported, independent of
   * {@link mergeable} (which folds in unrelated blockers like drafts or
   * required approvals). Absent means nothing was reported — including a state
   * the forge hasn't computed yet — never that the branch merges cleanly.
   */
  mergeState?: PRMergeState;
  /**
   * The forge's current merge-readiness verdict, when the read carried it. See
   * {@link PRMergeStatus}; absent means unreported, not mergeable.
   */
  mergeStatus?: PRMergeStatus;
  /**
   * A merge the forge has been asked to carry out later. `null`: the forge
   * reported nothing pending. Absent: the read didn't carry it.
   */
  mergeIntent?: PRMergeIntent | null;
  /** Head commit the forge reports for the PR, when the read carried it. */
  headSha?: string;
  /** Whether the base branch merges through a merge queue, when reported. */
  mergeQueueRequired?: boolean;
  /** Whether the viewer may cancel a pending auto-merge, when reported. */
  viewerCanDisableAutoMerge?: boolean;
  /**
   * Whether the forge lets the viewer merge without waiting for the base
   * branch's requirements (GitHub's admin bypass), when reported.
   */
  viewerCanMergeAsAdmin?: boolean;
  /**
   * The commits this PR would merge, newest last — single-PR reads only.
   * `items` can hold fewer than `totalCount` when the forge capped the read.
   */
  commits?: { totalCount: number; items: PRCommitSummary[] };
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds. */
  updatedAt: number;
  /** Epoch milliseconds, or `null` while open. */
  closedAt?: number | null;
  /** Epoch milliseconds, or `null` when not merged. */
  mergedAt?: number | null;
  /** Opaque freshness token the host round-trips; see {@link FetchOptions}. */
  freshnessToken?: string;
  /** `true` when unchanged since `ifNotChangedSince`; see {@link FetchOptions}. */
  notModified?: boolean;
  rawData: unknown;
}

export interface Release {
  id: string;
  tagName: string;
  name: string;
  body: string;
  isDraft: boolean;
  isPrerelease: boolean;
  url: string;
  /** Epoch milliseconds, or `null` for an unpublished draft. */
  publishedAt?: number | null;
  /** Epoch milliseconds. */
  createdAt: number;
  rawData: unknown;
}

/**
 * Review threads diverge too much across providers to normalize. The host
 * exposes only an opaque shape; plugins ship their own review-thread UI.
 */
export interface ReviewThread {
  id: string;
  rawData: unknown;
}

/**
 * Cross-provider review verdict. `commented` covers a review submitted without
 * a verdict; `unknown` is the escape hatch for a state this vocabulary doesn't
 * model, so a provider never has to lie about what the forge reported.
 */
export type NormalizedReviewState =
  | "approved"
  | "changes_requested"
  | "commented"
  | "dismissed"
  | "pending"
  | "unknown";

/**
 * A submitted pull-request review, returned by the review-write operations so
 * the caller learns what verdict landed without re-fetching. `state` is the
 * normalized verdict; `rawState` preserves the provider's own spelling, the
 * same split {@link Issue} uses.
 */
export interface PullRequestReview {
  /** Provider review id, as a string so non-numeric forges fit. */
  id: string;
  state: NormalizedReviewState;
  rawState: string;
  body: string;
  url: string;
  author?: ForgeUser;
  /** Epoch milliseconds, or `null` for a review that isn't submitted yet. */
  submittedAt: number | null;
  /** Head commit the review was submitted against, when the forge reports one. */
  commitId: string | null;
  rawData: unknown;
}

/**
 * Acknowledgement returned by {@link ForgeProviderImpl.mergePR}. Deliberately
 * narrow: a merge endpoint reports whether the merge landed and under which
 * commit, not the resulting pull request. Providers must not issue a second
 * read to enrich this — a follow-up failure would make a completed merge look
 * like a failed one.
 */
export interface MergePRResult {
  prNumber: number;
  /** Merge commit SHA, or `null` when the forge reports none. */
  sha: string | null;
  merged: boolean;
  /** Provider-supplied outcome message (e.g. "Pull Request successfully merged"). */
  message: string;
}

/** Draft state a pull request ended in after a draft-toggle mutation. */
export interface PRDraftStateResult {
  prNumber: number;
  isDraft: boolean;
}

/**
 * Reviewers a pull request carries after a request. These are the resulting
 * lists, not an echo of the request — forges canonicalize logins and retain
 * previously-requested reviewers, so the two can differ.
 */
export interface RequestReviewersResult {
  prNumber: number;
  /** Account logins with a pending review request. */
  requestedUsers: string[];
  /** Team identifiers (e.g. GitHub team slugs) with a pending review request. */
  requestedTeams: string[];
}

export interface ApprovalState {
  approved: boolean;
  required: number;
  approvedCount: number;
  changesRequested: boolean;
  rawData: unknown;
}

/** Stub shape — fields beyond identity are validated when a provider implements it. */
export interface ProjectBoard {
  id: string;
  rawData: unknown;
}

/** Stub shape — fields beyond identity are validated when a provider implements it. */
export interface Milestone {
  id: string;
  rawData: unknown;
}

/**
 * Provider-recognized push-failure classification. `code` is a short,
 * provider-stable identifier surfaced in the push-error banner so users have
 * something searchable (e.g. GitHub's `GH###` codes). The renderer derives the
 * settings route from the already-resolved provider's `contribution.id`, so
 * the provider does not declare its own settings tab here.
 */
export interface PushErrorClassification {
  code: string;
}

/**
 * Reviewers to request on a pull request, modeled generically so any forge
 * with a review concept can implement it. `users` are individual account
 * logins; `teams` are team identifiers (GitHub expects lowercase-hyphenated
 * slugs). At least one of the two should be non-empty — an all-empty request
 * is rejected before it reaches the provider.
 */
export interface ReviewerRequest {
  users?: string[];
  teams?: string[];
}

/**
 * One number's outcome in a batch pull-request lookup.
 *
 * The three statuses are deliberately distinct, and collapsing any two of them
 * is the defect this type exists to prevent. `not_found` is an answer — the
 * forge was asked and said no such PR. `unresolved` is the absence of an
 * answer: the chunk carrying that number failed, the provider was rate-limited,
 * or the capability is missing. An agent may act on `not_found`; acting on
 * `unresolved` as though it were `not_found` closes work that exists.
 */
export type PRLookupResult =
  | { number: number; status: "found"; pr: PR }
  | { number: number; status: "not_found" }
  | {
      number: number;
      status: "unresolved";
      /** Why the lookup produced nothing. */
      reason: PRLookupUnresolvedReason;
    };

/**
 * Discriminated rather than one shape with optional `pr`/`reason`, so the
 * impossible combinations cannot be constructed: a `found` with no PR, or a
 * `not_found` carrying one. The advertised MCP output schema mirrors this, and
 * an advertised output schema is enforced client-side.
 */
export type PRLookupStatus = PRLookupResult["status"];

/**
 * `provider_unsupported` — the forge provider implements no batch lookup and no
 * singular fallback succeeded. `provider_error` — the lookup was attempted and
 * failed or was omitted from the provider's response (a failed chunk, a rate
 * limit block). Both are retriable; neither is evidence about the PR.
 */
export type PRLookupUnresolvedReason = "provider_unsupported" | "provider_error";

/**
 * What a bare `#N` names in a repository: the issue or the pull request that
 * holds that number. Only what a reference shows: its kind, title and state.
 */
export type ForgeNumberReference =
  | { kind: "issue"; number: number; title: string; state: NormalizedIssueState }
  | { kind: "pr"; number: number; title: string; state: NormalizedPRState; isDraft: boolean };

/**
 * One number's outcome in a reference lookup. `not_found` is an answer (the
 * repository holds nothing by that number); `unresolved` is the lack of one,
 * as in {@link PRLookupResult}.
 */
export type ForgeReferenceLookupResult =
  | { number: number; status: "found"; reference: ForgeNumberReference }
  | { number: number; status: "not_found" }
  | { number: number; status: "unresolved" };

export interface ReviewCapability {
  getReviewThreads(repo: RepoRef, prNumber: number): Promise<ReviewThread[]>;
  /**
   * Optional review-write operations. A provider that models PR reviews as
   * read-only implements only `getReviewThreads` and omits these; the host
   * guards on presence (`impl.reviews?.approvePR`) before dispatching, so a
   * forge without a given operation simply doesn't surface it. Each mutates
   * remote review state, so the `forge.*` actions that call them carry
   * `danger: "confirm"`.
   */
  approvePR?(repo: RepoRef, prNumber: number, body?: string): Promise<PullRequestReview>;
  requestChanges?(repo: RepoRef, prNumber: number, body: string): Promise<PullRequestReview>;
  /**
   * Dismiss a previously-submitted review, returning the dismissed review.
   * `reviewId` identifies the review to dismiss — there is no dismiss-by-PR
   * shortcut, so callers obtain it first from a {@link ReviewThread}'s
   * `rawData` (or the provider's review listing).
   */
  dismissReview?(
    repo: RepoRef,
    prNumber: number,
    reviewId: number,
    message: string
  ): Promise<PullRequestReview>;
  requestReviewers?(
    repo: RepoRef,
    prNumber: number,
    reviewers: ReviewerRequest
  ): Promise<RequestReviewersResult>;
}

/**
 * Optional paged read of an issue's comment thread — the read half of
 * {@link ForgeProviderImpl.addIssueComment}, which posts without any way to
 * see the thread it posts into (#11545). Separate from `getIssue` because a
 * thread is unbounded: `getIssue` reports `commentCount` and stays one cheap
 * round-trip, while the comments themselves page.
 *
 * Comments come back oldest-first, the natural reading order of a thread and
 * the only order either GitHub API reliably serves (its per-issue REST
 * endpoint silently ignores `sort`/`direction`, and GraphQL's
 * `IssueCommentOrderField` has no `CREATED_AT`). A caller wanting the newest
 * comment must therefore page to the end and take the last item — never ask
 * for one descending item.
 *
 * Throws when the issue doesn't exist, rather than returning an empty page.
 * The consumer here is an agent deciding whether anyone replied, and "no such
 * issue", "this provider can't read comments" and "nobody has replied yet"
 * lead it to opposite conclusions — so only the last of the three may present
 * as an empty page. The host applies the same rule to capability absence
 * (`ForgeProviderImpl.issueComments` missing throws, matching `repoStats`),
 * which is why this capability is not modeled as best-effort the way
 * {@link TooltipCapability} is.
 */
export interface IssueCommentCapability {
  listIssueComments(
    repo: RepoRef,
    issueNumber: number,
    opts: ListOptions
  ): Promise<Page<IssueComment>>;
}

export interface ApprovalCapability {
  getApprovalState(repo: RepoRef, prNumber: number): Promise<ApprovalState>;
}

export interface ReleaseCapability {
  listReleases(repo: RepoRef, opts: ListOptions): Promise<Page<Release>>;
  getLatestRelease(repo: RepoRef): Promise<Release | null>;
}

export interface ProjectBoardCapability {
  listBoards(repo: RepoRef, opts: ListOptions): Promise<Page<ProjectBoard>>;
}

export interface MilestoneCapability {
  listMilestones(repo: RepoRef, opts: ListOptions): Promise<Page<Milestone>>;
}

/**
 * Lightweight snapshot of a PR's change-detection fields, exchanged with
 * {@link BatchLookupCapability.probeOpenPRList}. The caller passes its current
 * view of each tracked PR; the provider diffs it against a cheap probe and
 * returns only the PRs that changed. `headSha`/`updatedAt` are the change
 * markers a REST provider reads straight from its pulls-list response;
 * `state` lets the provider interpret a PR's *absence* from the open-PR list
 * correctly — a known-merged/closed PR is expected to be absent (not a change),
 * whereas an open PR's absence means it left the open set. A `null` field means
 * "unknown" (a not-yet-seeded caller snapshot, or — in a returned `changed`
 * entry — that the probe had no fresh data and the caller must re-fetch through
 * the authoritative path to learn the new value).
 */
export interface PRSnapshot {
  number: number;
  headSha: string | null;
  updatedAt: string | null;
  state: NormalizedPRState | null;
  title: string | null;
}

/**
 * Result of {@link BatchLookupCapability.probeOpenPRList}.
 *   - `unchanged` — no tracked PR changed; the caller skips its expensive
 *     per-PR revalidation entirely (the probe cost ~zero quota on a 304).
 *   - `changed` — `changed` lists the tracked PRs that changed; the caller
 *     re-fetches only those through the authoritative path. A snapshot with
 *     all-`null` change fields means "changed, but the probe has no fresh data"
 *     (e.g. the PR left the open set) — re-fetch to learn its new state.
 *   - `fallback` — the probe was inconclusive (auth/network/rate-limit/cold
 *     cache); the caller must run its full revalidation as if no probe existed.
 */
export type PRListProbeResult =
  | { kind: "unchanged" }
  | { kind: "changed"; changed: PRSnapshot[] }
  | { kind: "fallback" };

/**
 * Optional multi-key batch lookups. The host's host-side `BatchLoader`
 * coalesces same-tick `getCIStatus`/`getPR` fan-out into one of these calls
 * when the provider implements them, collapsing N round-trips into ceil(N/100)
 * requests. Each method returns a `Map` keyed by the input number; an explicit
 * `null` value means the lookup confirmed "not found", while a key *omitted*
 * from the map means the implementation could not resolve it in this batch
 * (transient error) and the caller should retry it — mirroring the
 * {@link ForgeProviderImpl.findPRsByBranches} omission convention. Providers
 * that don't batch simply omit the capability; the host falls back to per-key
 * calls transparently.
 */
export interface BatchLookupCapability {
  getCIStatuses?(repo: RepoRef, prNumbers: number[]): Promise<Map<number, CIStatus | null>>;
  findPRsByNumbers?(
    repo: RepoRef,
    prNumbers: number[],
    options?: FetchOptions
  ): Promise<Map<number, PR | null>>;
  findIssuesByNumbers?(repo: RepoRef, issueNumbers: number[]): Promise<Map<number, Issue | null>>;
  /**
   * What each bare `#N` names, for a forge whose issues and pull requests share
   * one number sequence. A number may name either, so neither of the lookups
   * above can answer for a mixed set; this one asks once per chunk for both.
   */
  findReferencesByNumbers?(
    repo: RepoRef,
    numbers: number[]
  ): Promise<Map<number, ForgeNumberReference | null>>;
  /**
   * Optional cheap conditional probe of the repo's open-PR list. Given the
   * caller's current {@link PRSnapshot}s of the PRs it tracks, return only
   * those that changed (or `unchanged`/`fallback`). Lets a steady-state
   * revalidation poll skip the expensive per-PR GraphQL fan-out when nothing
   * changed — an authenticated conditional `304` costs zero quota. Providers
   * that can't probe cheaply omit it; the caller then re-fetches every PR.
   */
  probeOpenPRList?(repo: RepoRef, tracked: PRSnapshot[]): Promise<PRListProbeResult>;
}

/**
 * Optional viewer-identity probe. Lets the renderer resolve "who am I" through
 * the active forge provider instead of reading the GitHub token's username
 * directly, so non-GitHub forges (GitLab, Gitea, Bitbucket) can wire the same
 * "assign issue to me" flow against their own identity. Returns `null` when
 * no authenticated viewer is available (no token, token rejected, or the
 * provider doesn't carry viewer info) — callers treat that as "skip
 * self-assignment" rather than an error.
 */
export interface IdentityCapability {
  /**
   * `repo` is the repository the viewer is wanted for, for a provider whose
   * account differs per host (a self-hosted instance beside the public one).
   */
  getCurrentUser(repo?: RepoRef): Promise<ForgeUser | null>;
}

/**
 * Hover-tooltip projection of an issue — the subset a hover card renders
 * without fetching the full resource. Providers truncate `bodyExcerpt`
 * themselves; the host renders it verbatim.
 */
export interface IssueTooltipData {
  number: number;
  title: string;
  bodyExcerpt: string;
  state: NormalizedIssueState;
  /** Verbatim provider state value, for provider-flavored display if needed. */
  rawState: string;
  /** Epoch milliseconds. */
  createdAt: number;
  author?: ForgeUser;
  assignees: ForgeUser[];
  labels: ForgeLabel[];
}

/** Hover-tooltip projection of a PR. See {@link IssueTooltipData}. */
export interface PRTooltipData {
  number: number;
  title: string;
  bodyExcerpt: string;
  state: NormalizedPRState;
  /** Verbatim provider state value, for provider-flavored display if needed. */
  rawState: string;
  /** `false` for forges with no draft concept. */
  isDraft: boolean;
  /** Epoch milliseconds. */
  createdAt: number;
  author?: ForgeUser;
  assignees: ForgeUser[];
  labels: ForgeLabel[];
}

/**
 * Optional hover-tooltip lookups. Distinct from `getIssue`/`getPR` so a
 * provider can serve tooltips from a dedicated short-TTL cache without
 * disturbing its list caches. Returns `null` when the resource doesn't exist
 * or the lookup fails — tooltip rendering is best-effort and never surfaces
 * an error state.
 */
export interface TooltipCapability {
  getIssueTooltip(repo: RepoRef, issueNumber: number): Promise<IssueTooltipData | null>;
  getPRTooltip(repo: RepoRef, prNumber: number): Promise<PRTooltipData | null>;
}

/**
 * Forge-side repository counts plus freshness metadata, as returned by
 * {@link RepoStatsCapability.getRepoStats}. Local-git facts (commit count)
 * are deliberately absent — the host computes those itself; the provider
 * reports only what lives on the forge.
 */
export interface ForgeRepoCounts {
  /** Open issues count, `null` when unavailable. */
  issueCount: number | null;
  /** Open PRs count, `null` when unavailable. */
  prCount: number | null;
  /** Counts came from a cache and may be outdated. */
  stale?: boolean;
  /** Epoch milliseconds of the last successful forge fetch. */
  lastUpdated?: number;
  /**
   * Epoch ms when each count was last read from a forge count endpoint. Unlike
   * `lastUpdated`, these are NOT re-stamped when an "unchanged" probe re-serves
   * cached counts — the host uses them for true count recency (badge
   * arbitration, dropdown-open refresh). Per-count because a list write-back
   * refreshes only its own kind.
   */
  issueCountRefreshedAt?: number;
  prCountRefreshedAt?: number;
  /** Human-readable error when the forge fetch failed (counts may be cached). */
  error?: string;
  /** Epoch milliseconds when an active rate-limit block resumes. */
  rateLimitResetAt?: number;
  /** Kind of active rate limit (primary quota vs secondary abuse throttle). */
  rateLimitKind?: "primary" | "secondary";
  /**
   * Suggested delay (ms) until the next background stats poll, derived from
   * the provider's own activity probing/backoff. Absent when the provider has
   * no adaptive signal.
   */
  nextPollIntervalMs?: number;
}

/**
 * One page of items in stats/first-page payloads. Narrower than {@link Page}:
 * stats snapshots don't round-trip freshness tokens.
 */
export interface StatsPage<T> {
  items: T[];
  endCursor: string | null;
  hasNextPage: boolean;
  totalCount?: number;
}

/** Result of {@link RepoStatsCapability.getRepoStats}. */
export interface RepoStatsSnapshot {
  counts: ForgeRepoCounts;
  /** First page of open issues (created-desc) when the fetch produced page data. */
  issues?: StatsPage<Issue> | null;
  /** First page of open PRs (created-desc) when the fetch produced page data. */
  prs?: StatsPage<PR> | null;
  /** Where the snapshot came from; `network` results are push-broadcast by the host. */
  source?: "network" | "memory-cache" | "disk";
}

/** Disk-persisted first-page snapshot for cold-start hydration. */
export interface FirstPageSnapshot {
  issues: StatsPage<Issue>;
  prs: StatsPage<PR>;
  /** Epoch milliseconds when the snapshot was written. */
  lastUpdated: number;
  /** Bootstrap-eligible cached counts, present even if page items expired. */
  counts?: { issueCount: number; prCount: number; lastUpdated: number };
}

/**
 * Optional repository-stats lookups powering the toolbar counts badge and
 * dropdown priming. Providers own caching, activity probing, and backoff;
 * the host owns local-git facts and push-broadcasting fresh results.
 */
export interface RepoStatsCapability {
  getRepoStats(repo: RepoRef, opts?: { bypassCache?: boolean }): Promise<RepoStatsSnapshot>;
  /** Cold-start hydration from the provider's disk cache; `null` when absent. */
  getFirstPageCache?(repo: RepoRef): Promise<FirstPageSnapshot | null>;
}

/**
 * Project-health roll-up for the project pulse card. All fields are
 * forge-sourced; `none`-ish defaults mean "provider has no signal", not an
 * error.
 */
export interface ProjectHealthSnapshot {
  ciStatus: "success" | "failure" | "error" | "pending" | "expected" | "none";
  issueCount: number;
  prCount: number;
  latestRelease: {
    tagName: string;
    publishedAt: string | null;
    url: string;
  } | null;
  securityAlerts: {
    visible: boolean;
    count: number;
  };
  mergeVelocity: {
    mergedCounts: Record<60 | 120 | 180, number>;
  };
  repoUrl: string;
  /** Epoch milliseconds of the last successful fetch. */
  lastUpdated?: number;
}

/** Optional project-health lookup powering the project pulse card. */
export interface ProjectHealthCapability {
  getProjectHealth(
    repo: RepoRef,
    opts?: { bypassCache?: boolean }
  ): Promise<{ health: ProjectHealthSnapshot | null; error?: string }>;
}

/**
 * Optional commit-author avatar resolution. Maps a commit author email to an
 * avatar URL via the provider's user search, or `null` when unresolvable.
 * Providers cache internally; the lookup must be cheap to call repeatedly.
 */
export interface AvatarCapability {
  /**
   * `repo` is the repository the author committed to. A provider that serves
   * more than one host answers only from that repository's own host, so an
   * author's address never goes to a server the repository isn't on.
   */
  resolveAuthorAvatar(email: string, repo?: RepoRef): Promise<string | null>;
  /**
   * Synchronous counter that changes whenever a credential or instance change
   * invalidates earlier lookups. When present, the host shares one in-flight
   * lookup between concurrent callers for the same author within a generation;
   * without it every call reaches the provider on its own.
   */
  getCacheGeneration?(): number;
}

/** A single named rate-limit bucket as reported by the provider. */
export interface RateLimitBucket {
  /** Provider-defined bucket name (e.g. `core`, `graphql`, `search`). */
  name: string;
  limit: number;
  used: number;
  remaining: number;
  /** Epoch milliseconds when this bucket's quota resets. */
  resetAt: number;
}

/**
 * Detailed per-bucket rate-limit snapshot for diagnostics UI. Providers with
 * a single quota return one bucket; providers with no inspectable quota omit
 * the capability method entirely.
 */
export interface RateLimitDetails {
  buckets: RateLimitBucket[];
  /** Epoch milliseconds when the snapshot was fetched. */
  fetchedAt: number;
}

/**
 * Current health of the provider's stored credential.
 *
 * - `unknown`: no credential configured or no probe has completed yet
 * - `healthy`: the most recent probe succeeded
 * - `unhealthy`: the provider authoritatively rejected the credential
 *   (expired/revoked) — transient network failures must NOT flip to this
 */
export type ForgeTokenHealthStatus = "unknown" | "healthy" | "unhealthy";

/** Token-health state pushed through {@link HealthEventsCapability}. */
export interface ForgeTokenHealthState {
  status: ForgeTokenHealthStatus;
  /** Monotonic credential version at the time of the last completed probe. */
  tokenVersion: number;
  /** Epoch milliseconds at which the last probe completed. */
  checkedAt: number;
  /** Provider re-authorization URL (e.g. SSO), when one was observed. */
  reauthUrl?: string;
}

/**
 * Optional health-event surface. The host subscribes once per registered
 * provider and relays state to every renderer over the providerId-keyed
 * `forge:*` push channels, and paces workspace-host background polling from
 * the rate-limit `throttleMultiplier`. Subscriptions return a disposer; the
 * host disposes them when the provider implementation is replaced or
 * unregistered.
 */
export interface HealthEventsCapability {
  /** Replay the current token-health state (for late-mounting windows). */
  getTokenHealth(): ForgeTokenHealthState;
  onTokenHealthChanged(callback: (state: ForgeTokenHealthState) => void): () => void;
  onRateLimitChanged?(callback: (info: RateLimitInfo) => void): () => void;
  /** Detailed per-bucket snapshot for diagnostics UI; omit when not inspectable. */
  getRateLimitDetails?(): Promise<RateLimitDetails | null>;
  /**
   * Optional. Re-probe credential health now. The host calls this on
   * focus-regain (unforced — the provider applies its own cooldown) and on
   * system wake (`force: true`, so a credential that expired during a long
   * sleep is detected promptly). Results surface via
   * {@link onTokenHealthChanged}; the host never awaits the result.
   */
  refreshTokenHealth?(options?: { force?: boolean }): Promise<void> | void;
}

/** Result of probing whether a provider can authenticate a clone. */
export interface CloneAuthProbe {
  authenticated: boolean;
  /** Short human-readable explanation when `authenticated` is `false`. */
  reason?: string;
}

/** Options for {@link CloneCapability.cloneRepository}. */
export interface CloneRequestOptions {
  /** Clone with `--depth 1` semantics when the provider's tooling supports it. */
  shallow?: boolean;
  /** Abort signal — the provider must kill its clone process tree on abort. */
  signal?: AbortSignal;
  /** Progress relay; `stage` is a stable lowercase dedup key, `message` is display text. */
  onProgress?(stage: string, progress: number, message: string): void;
}

/**
 * Optional authenticated-clone support, powering the host's clone-repository
 * flow without it hardcoding any one forge's CLI. The host probes
 * {@link probeAuth} first and only takes a capability path when it reports
 * `authenticated: true`; otherwise — or when the provider omits the
 * capability entirely — it falls back to a plain anonymous `git clone`.
 * {@link cloneRepository} is preferred over {@link getAuthenticatedCloneUrl}
 * when both are present. Errors thrown from `cloneRepository` surface to the
 * user directly (no plain-git retry), so a provider whose tooling may be
 * absent should report that through `probeAuth` rather than failing the
 * clone. Authenticated URLs may embed credentials: the host never logs or
 * persists them, and providers must not either.
 */
export interface CloneCapability {
  /**
   * Probe whether an authenticated clone path is currently available
   * (tooling installed and signed in, or a valid stored credential). Drives
   * the host's path selection; an unauthenticated probe also means the clone
   * dialog shows no provider sign-in recovery affordance beyond the standard
   * auth-failure banner. `url` is the repository about to be cloned, for a
   * provider whose sign-in is per host (a self-hosted instance beside the
   * public one).
   */
  probeAuth(signal?: AbortSignal, url?: string): Promise<CloneAuthProbe>;
  /**
   * Rewrite a clone URL to carry the provider's credentials (e.g. an
   * embedded token). Return `null` when no authenticated URL is available;
   * the host then clones the original URL anonymously.
   */
  getAuthenticatedCloneUrl?(url: string): Promise<string | null>;
  /**
   * Clone using the provider's own tooling (e.g. `gh repo clone`).
   * `targetDir` is the absolute directory the clone must create; its parent
   * is validated to exist before the call.
   */
  cloneRepository?(url: string, targetDir: string, opts: CloneRequestOptions): Promise<void>;
}

/**
 * Why a credential import could not produce a credential. A closed set on
 * purpose: the raw material behind a failure (CLI stdout, stderr, exec errors)
 * can carry the credential itself, so nothing but one of these codes may cross
 * back to the host.
 */
export type CredentialImportFailureReason =
  /** The provider's CLI is not installed or not on PATH. */
  | "cli-not-found"
  /** The CLI did not answer in time — e.g. waiting on an OS keychain prompt. */
  | "cli-timeout"
  /** The CLI ran but holds no credential for the forge's host. */
  | "not-signed-in"
  /** The CLI printed something that is not a credential. */
  | "invalid-output"
  /** Any other failure launching or running the CLI. */
  | "cli-failed"
  /** The forge rejected the credential, or could not be reached to check it. */
  | "validation-failed"
  /** The CLI's active account changed between preview and commit. */
  | "account-changed"
  /** The host's signal aborted the operation. */
  | "cancelled";

/** Failure result shared by {@link CredentialImportCapability} methods. */
export interface CredentialImportUnavailable {
  unavailable: true;
  reason: CredentialImportFailureReason;
}

/**
 * What an import would save, without the credential itself. Safe to show the
 * user: this is everything the confirm step displays.
 */
export interface CredentialImportPreview {
  unavailable?: false;
  /** Login the credential authenticates as, from a live validation. */
  account: string;
  /** Scopes the forge reported for the credential; empty means unknown. */
  scopes: string[];
  /** Required scopes the credential lacks. Never populated when `scopes` is empty. */
  missingScopes: string[];
  /** The tool the credential came from, e.g. `"gh"`. */
  source: string;
}

/** What the user confirmed, bound into {@link CredentialImportCapability.commit}. */
export interface CredentialImportExpected {
  /** Account shown in the preview. A different active account aborts the commit. */
  account: string;
}

/**
 * Secret-bearing commit result. Main-process only: the host persists it
 * through the same path a pasted credential takes and never forwards it to a
 * renderer, a log, or an action result.
 */
export interface CredentialImportCandidate {
  unavailable?: false;
  /** Credential record keyed by the provider's declared `credentialFields` ids. */
  credentials: Record<string, string>;
  /** The live validation the commit just ran; `valid` is always `true`. */
  validation: AuthValidation;
}

/**
 * Optional one-time import of a credential a local tool already holds (e.g.
 * the GitHub CLI's login), so a user who is signed in there does not have to
 * copy a token by hand. It is an import, not a live dependency: after commit
 * the provider authenticates with the saved copy like any pasted credential.
 *
 * Both methods run in main and must catch every failure internally, returning
 * a {@link CredentialImportUnavailable} rather than throwing. {@link preview}
 * reads and validates the credential, then discards it. {@link commit} reads
 * it again, validates again, and refuses with `"account-changed"` when the
 * account differs from `expected`; the host then persists the result — the
 * provider never writes credential storage itself. Reading may trigger an OS
 * keychain prompt, so the host only calls either method on an explicit user
 * action. Both must honor `signal`.
 */
export interface CredentialImportCapability {
  preview(signal?: AbortSignal): Promise<CredentialImportPreview | CredentialImportUnavailable>;
  commit(
    expected: CredentialImportExpected,
    signal?: AbortSignal
  ): Promise<CredentialImportCandidate | CredentialImportUnavailable>;
}

/**
 * Which half of a project's forge work a provider serves (#13700). `"code"` is
 * PRs, CI, repository stats, clone and everything addressed through the git
 * remote; `"issues"` is issue reads, writes and the issue picker. A project
 * binds one provider per role — never two for the same role.
 */
export type ForgeProviderRole = "issues" | "code";

/** Members every provider implements, whichever roles it serves. */
export interface ForgeProviderBaseImpl {
  // Auth — fully owned by the plugin; the host never inspects credentials.
  getCredentials(): Promise<Credentials | null>;
  setCredentials?(credentials: Credentials | null): void;
  validateCredentials(): Promise<AuthValidation>;
  /**
   * Validate a single freshly-entered credential value at save time. The host
   * passes exactly one string — the primary of the provider's declared
   * {@link ForgeProviderContribution.credentialFields} (see that field for the
   * primary-selection rule), never the full multi-field record. This signature
   * is frozen at 1.0: a provider needing more than one value to authenticate
   * (e.g. self-hosted forge wanting base URL + token) reads its other fields
   * from its own settings (`settingsScopeRef`) and validates the assembled
   * credential through {@link validateCredentials} instead, which runs against
   * the provider's stored state rather than a host-supplied argument.
   */
  validateToken(token: string): Promise<AuthValidation>;

  // Host-visible rate-limit state, parsed from the provider's own transport.
  getRateLimit?(): Promise<RateLimitInfo>;

  batchLookups?: BatchLookupCapability;
  identity?: IdentityCapability;
  /**
   * An issues-only provider may implement this too and report `prCount: null`;
   * the host reads only the issue side of an issues provider's snapshot.
   */
  repoStats?: RepoStatsCapability;
  healthEvents?: HealthEventsCapability;
  credentialImport?: CredentialImportCapability;
}

/** The issues role. See {@link ForgeProviderRole}. */
export interface ForgeIssueProviderImpl extends ForgeProviderBaseImpl {
  /**
   * Build the {@link RepoRef} this provider's issue calls take for a project,
   * from the provider's own project-scoped settings (a tracker's team or
   * workspace). Required for a provider whose manifest declares only
   * `roles: ["issues"]`: it has no git remote to parse, and the host never
   * hands it the code forge's remote. Return `null` when the project isn't
   * configured yet. A provider that also serves code may omit it, and is then
   * addressed through {@link ForgeCodeProviderImpl.parseRemote} as before.
   *
   * The host treats `owner`, `repo` and `rawData` as opaque and stamps
   * `projectPath` on the result.
   */
  resolveIssueRepo?(projectPath: string): Promise<RepoRef | null>;

  listIssues(repo: RepoRef, opts: ListOptions): Promise<Page<Issue>>;
  getIssue(repo: RepoRef, number: number, options?: FetchOptions): Promise<Issue | null>;
  /**
   * Optional. Look an issue up by an identifier other than its number: the
   * stable {@link Issue.id} the host stored on a link, or a full display key
   * (`"ENG-123"`). The host prefers this over {@link getIssue} for links that
   * carry either, so an issue renumbered by a team move is still found. A
   * provider implementing {@link getIssueBranchKeys} must accept full keys
   * here, since a claimed branch name carries no stable id. `null` means not
   * found.
   */
  getIssueById?(repo: RepoRef, id: string, options?: FetchOptions): Promise<Issue | null>;
  /**
   * Optional. The literal issue-key prefixes this project's issues carry
   * (`["ENG", "DES"]`), read from the provider's own project settings. While
   * the provider is bound as a project's issues provider, the host claims
   * branch names containing `<KEY>-<n>` (any case, as a whole token) as that
   * provider's issues. Keys are matched literally — never as patterns — and
   * the host drops any that aren't 1–16 letters, digits or `_` starting with a
   * letter.
   */
  getIssueBranchKeys?(repo: RepoRef): Promise<string[]>;
  buildIssueUrl(repo: RepoRef, number: number): string;
  buildIssuesUrl(repo: RepoRef, options?: { query?: string; state?: string }): string;

  /**
   * Create a new issue and return the normalized {@link Issue}. Providers that
   * can't create issues throw `"Not supported"`, matching the assignment
   * convention. The host clears its issue caches after a successful create so
   * the new issue shows up in subsequent {@link listIssues} calls.
   */
  createIssue(repo: RepoRef, input: CreateIssueInput): Promise<Issue>;
  /**
   * Assign an issue, returning the issue's resulting assignee list. Forges may
   * silently drop an assignee the account can't take (GitHub ignores users
   * without push access), so the returned list — not the requested username —
   * is what actually landed.
   */
  assignIssue(repo: RepoRef, issueNumber: number, username: string): Promise<ForgeUser[]>;
  /** Remove an assignment, returning the issue's resulting assignee list. */
  unassignIssue(repo: RepoRef, issueNumber: number, username: string): Promise<ForgeUser[]>;
  /**
   * Close an open issue, returning the updated {@link Issue}. The optional
   * `stateReason` lets the caller record why (GitHub: `completed` /
   * `not_planned`); providers that don't model a reason ignore it. The host
   * clears its issue caches after a successful close.
   */
  closeIssue(repo: RepoRef, issueNumber: number, stateReason?: IssueCloseReason): Promise<Issue>;
  /**
   * Reopen a closed issue, returning the updated {@link Issue}. The host clears
   * its issue caches after a successful reopen.
   */
  reopenIssue(repo: RepoRef, issueNumber: number): Promise<Issue>;
  /**
   * Edit an issue's title and/or body, returning the updated {@link Issue}. At
   * least one field of `input` must be present. The host clears its issue
   * caches after a successful edit.
   */
  editIssue(repo: RepoRef, issueNumber: number, input: EditIssueInput): Promise<Issue>;
  /**
   * Add a comment to an issue, returning the created {@link IssueComment}.
   */
  addIssueComment(repo: RepoRef, issueNumber: number, body: string): Promise<IssueComment>;
  /**
   * Add a single label (by name) to an issue, returning the issue's full label
   * set after the add. Additive — existing labels are preserved. The host
   * clears its issue caches after a successful add.
   */
  addIssueLabel(repo: RepoRef, issueNumber: number, label: string): Promise<ForgeLabel[]>;
  /**
   * Remove a single label (by name) from an issue, returning the issue's
   * remaining label set. Throws when the label isn't present on the issue. The
   * host clears its issue caches after a successful remove.
   */
  removeIssueLabel(repo: RepoRef, issueNumber: number, label: string): Promise<ForgeLabel[]>;

  issueComments?: IssueCommentCapability;
  projectBoards?: ProjectBoardCapability;
  milestones?: MilestoneCapability;
  tooltips?: Pick<TooltipCapability, "getIssueTooltip">;
}

/** See {@link ForgeCodeProviderImpl.pullRequestTerm}. */
export type ForgePullRequestTerm = "pull-request" | "merge-request";

/**
 * The code role: everything addressed through the git remote. See
 * {@link ForgeProviderRole}.
 */
export interface ForgeCodeProviderImpl extends ForgeProviderBaseImpl {
  // Repository identity.
  parseRemote(url: string): RepoRef | null;

  listPRs(repo: RepoRef, opts: ListOptions): Promise<Page<PR>>;
  getPR(repo: RepoRef, number: number, options?: FetchOptions): Promise<PR | null>;
  findPRByBranch(repo: RepoRef, branchName: string): Promise<PR | null>;
  /**
   * Optional batch variant of {@link findPRByBranch}. When present, callers
   * resolving PRs for many branches in a single sweep (e.g. the worktree
   * dashboard's PR-detection poll) should prefer this over N per-branch calls
   * so the provider can amortize the round-trip. The returned `Map` is keyed
   * by branch name; absent or `null` values mean no PR was found for that
   * branch. Branches the implementation could not resolve (transient errors
   * within a chunk) may be omitted; callers should treat omissions as the
   * fallback path's responsibility.
   */
  findPRsByBranches?(repo: RepoRef, branches: string[]): Promise<Map<string, PR | null>>;
  getCIStatus(repo: RepoRef, prNumber: number, options?: FetchOptions): Promise<CIStatus | null>;
  getRepoMetadata(repo: RepoRef, options?: FetchOptions): Promise<RepoMetadata>;

  // URL builders — the provider knows its own URL shape.
  buildPRUrl(repo: RepoRef, number: number): string;
  buildPRsUrl(repo: RepoRef, options?: { query?: string; state?: string }): string;
  buildCommitsUrl(repo: RepoRef, branch?: string): string;
  /**
   * Optional. Build the repository's home page on the forge — what "View
   * repository" in the toolbar's forge stats menu and the `forge.openRepo`
   * action open. Omit the field when the forge has no page for the repository
   * as a whole; the host then hides that menu entry and `forge.openRepo`
   * rejects rather than guessing a URL.
   */
  buildRepoUrl?(repo: RepoRef): string;
  /**
   * Optional. Build the forge's page for opening a new pull request from the
   * branch `refs.head` into `refs.base`, what the Review Hub's "No PR" chip
   * opens. Both are raw branch names on this repository, so encode them here.
   * The host only asks once it has seen the head on this repository; omit the
   * field and the chip stays a static badge.
   */
  buildNewPRUrl?(repo: RepoRef, refs: { base: string; head: string }): string;
  /**
   * Optional. What this forge calls a pull request, for the words the host
   * shows beside {@link buildNewPRUrl}. Omit it for `"pull-request"`.
   */
  pullRequestTerm?: ForgePullRequestTerm;
  /**
   * Optional. Build a deep-link to a specific file's entry on a PR's
   * "Files changed" view. The provider knows its own anchor algorithm
   * (GitHub hashes the path bytes; GitLab uses a different hash + prefix;
   * Bitbucket uses a literal path) so the renderer never reconstructs a
   * provider-shaped URL. The renderer consumes the result via
   * {@link FileDecoration.url}; this method exists for the provider-side
   * decoration hook to call. The `path` is the raw, repository-relative
   * path as the provider's review-thread data returns it — do not
   * URL-encode, the provider decides whether to hash the raw bytes or the
   * encoded form. Returns nothing (omit the field) when the provider
   * doesn't support PR-file deep-links.
   */
  buildPRFileUrl?(repo: RepoRef, number: number, path: string): string;
  /**
   * Optional. Build the refspec that fetches a pull request's head into the
   * local branch `headRefName`, for the fallback checkout path that runs when
   * the head branch isn't already known locally (a fork PR, or one never
   * fetched). Returns the complete `src:dst` pair — the provider knows its own
   * ref hierarchy, so the host never reconstructs a forge-shaped ref.
   *
   * Omit the field to accept the host's GitHub-shaped default,
   * `pull/<n>/head:<headRefName>`, which Gitea and Forgejo also serve. GitLab
   * would return `refs/merge-requests/${prNumber}/head:${headRefName}` — fully
   * qualified, since `merge-requests/` is not a hierarchy git expands on its
   * own. `prNumber` is the project-scoped number the PR's URL shows (GitLab's
   * `iid`), not a forge-global id.
   *
   * Return `null` when the forge exposes no fetchable PR-head ref at all
   * (Bitbucket Cloud) — the host then reports that rather than attempting a
   * fetch that cannot succeed. Throwing is not a way to signal this: the host
   * treats a throw as "capability unknown" and falls back to the default.
   *
   * You choose the source ref; the destination is the host's. It must be
   * exactly `headRefName` or `refs/heads/${headRefName}` — the host rejects a
   * refspec that would write anywhere else and falls back to the default,
   * because git would otherwise happily update an unrelated local branch. For
   * the same reason it rejects a leading `+`, `-` or `^`, a `*` wildcard,
   * whitespace, more than one `:`, and an empty half on either side.
   *
   * Note the PR-head ref is not guaranteed to be permanent — GitLab prunes
   * merged/closed MR refs after roughly two weeks, so an old PR can stop being
   * fetchable.
   */
  buildPRHeadRefspec?(prNumber: number, headRefName: string): string | null;

  // Mutations — providers that don't support a mutation throw "Not supported".
  /**
   * Open a new pull request from `input.head` into `input.base` and return the
   * normalized {@link PR}. Providers that can't create PRs throw
   * `"Not supported"`. The host clears its PR caches after a successful create
   * so the new PR shows up in subsequent {@link listPRs} calls.
   */
  createPR(repo: RepoRef, input: CreatePRInput): Promise<PR>;
  /** Close an open pull request without merging, returning the updated {@link PR}. */
  closePR(repo: RepoRef, prNumber: number): Promise<PR>;
  /** Reopen a previously closed pull request, returning the updated {@link PR}. */
  reopenPR(repo: RepoRef, prNumber: number): Promise<PR>;
  /**
   * Merge a pull request using the optional {@link MergePRInput} strategy,
   * returning the {@link MergePRResult} acknowledgement. Irreversible.
   * Providers surface unmergeable states (draft, conflicts, failing required
   * checks, stale head) as errors.
   */
  mergePR(repo: RepoRef, prNumber: number, input?: MergePRInput): Promise<MergePRResult>;
  /** Convert an open pull request to a draft, returning its resulting draft state. */
  convertPRToDraft(repo: RepoRef, prNumber: number): Promise<PRDraftStateResult>;
  /** Mark a draft pull request ready for review, returning its resulting draft state. */
  markPRReadyForReview(repo: RepoRef, prNumber: number): Promise<PRDraftStateResult>;
  /** Post a comment on a pull request, returning the created {@link IssueComment}. */
  commentOnPR(repo: RepoRef, prNumber: number, body: string): Promise<IssueComment>;
  /**
   * Edit a pull request's title and/or body and return the updated
   * normalized {@link PR}.
   */
  editPR(repo: RepoRef, prNumber: number, input: EditPRInput): Promise<PR>;
  // Optional provider-owned cache invalidation used by explicit user refreshes.
  clearPullRequestCaches?(): void | Promise<void>;

  /**
   * Optional. Capture a cheap, opaque freshness token for the repo's overall
   * activity, so a caller can skip an expensive list/stats refresh when nothing
   * has changed since the last probe. The token is opaque to the host — a
   * GraphQL provider packs an activity timestamp tuple (e.g. repo `pushedAt`
   * plus the newest issue/PR `updatedAt`), a REST provider packs an ETag — and
   * the host only byte-compares two tokens for equality.
   *
   * This is a cost optimization, not a correctness guarantee: a timestamp-tuple
   * probe misses mutations that don't bump those fields (emoji reactions,
   * Project v2 metadata, repo settings, wiki/discussion edits). Callers should
   * pair it with a bounded TTL so list content can't go stale indefinitely
   * behind a continuously-matching probe.
   *
   * May reject when the probe is unavailable (auth/network failure, the
   * provider can't compute a token). Since the optimization is best-effort,
   * callers must catch and fall back to a full fetch rather than surfacing the
   * error.
   */
  getRepoActivityProbe?(repo: RepoRef): Promise<{ freshnessToken: string }>;

  /**
   * Optional. Classify a `git push` failure from raw stderr. Lets the host
   * surface a provider-stable error code in the push-error banner without
   * hardcoding any one forge's error format. Return `null` when the stderr
   * doesn't match a recognized failure; the banner then falls back to a
   * generic "push failed" state with the raw stderr. Must never throw —
   * classification failures are non-fatal to the banner.
   */
  classifyPushError?(stderr: string): PushErrorClassification | null;

  // Optional capabilities — host checks presence via a truthiness guard (see above).
  reviews?: ReviewCapability;
  checks?: ChecksCapability;
  deployments?: DeploymentsCapability;
  approvals?: ApprovalCapability;
  autoMerge?: AutoMergeCapability;
  releases?: ReleaseCapability;
  tooltips?: Pick<TooltipCapability, "getPRTooltip">;
  projectHealth?: ProjectHealthCapability;
  avatars?: AvatarCapability;
  clone?: CloneCapability;
}

/**
 * Runtime contract a forge plugin implements and registers via
 * `host.registerForgeProvider` — a provider serving both roles, which is every
 * provider whose manifest omits `roles`. Every provider implements the base
 * methods; optional capabilities are sibling fields the host probes at
 * runtime. Adding a new capability adds a sibling field — the base interface
 * never changes.
 *
 * Capability presence check: use a truthiness/`!= null` guard
 * (`if (provider.reviews)`), NOT the `in` operator. An optional property
 * explicitly set to `undefined` still satisfies `"reviews" in provider`,
 * so `in` would falsely report the capability as available.
 */
export type ForgeProviderImpl = ForgeIssueProviderImpl & ForgeCodeProviderImpl;

/**
 * What `host.registerForgeProvider` accepts: a full provider, or one serving a
 * single role. The manifest's `roles` decides which, and the host checks the
 * implementation against it at registration.
 */
export type AnyForgeProviderImpl =
  | ForgeProviderImpl
  | ForgeIssueProviderImpl
  | ForgeCodeProviderImpl;

/**
 * Suggested capability vocabulary surfaced in the manifest's `capabilities`
 * array. Frozen at 1.0 as informational only: the host never interprets these
 * strings and no behavior — feature gating, privilege, routing — is ever
 * derived from them. They drive the Preferences "supports: …" display and
 * nothing else. Every actual capability gates on whether the matching
 * {@link ForgeProviderImpl} field is present at runtime (e.g. `impl.reviews`),
 * so a declared-but-unimplemented hint can never enable a feature, and an
 * implemented-but-undeclared one still works. Do not add runtime checks that
 * cross-reference these strings against the impl. The open union preserves
 * autocomplete while allowing provider-defined strings.
 */
export type ForgeCapabilityHint =
  | "issues"
  | "pulls"
  | "reviews"
  | "approvals"
  | "merge-trains"
  | "required-checks"
  | "draft-prs"
  | "assignees"
  | "releases"
  | "project-boards"
  | "milestones"
  | "batch-branch-prs"
  | "identity"
  | "pr-files"
  | "clone"
  | (string & {});

/**
 * Input type for a declared credential field. The open union keeps the two
 * built-in types autocompleting while letting a provider name a custom
 * renderer hint without failing TypeScript (precedent: PR #4489). The host
 * only distinguishes `"password"` (masked input) from everything else (plain
 * text); unknown values fall back to text.
 */
export type CredentialFieldType = "password" | "text" | (string & {});

/**
 * One credential input a forge provider declares in its manifest so the host
 * can render a real settings form for it instead of a "no configuration"
 * stub. A provider may declare several fields for the form, but the contract
 * (frozen at 1.0) passes only the PRIMARY field's value to
 * {@link ForgeProviderImpl.validateToken} and `setCredentials` — the primary
 * being the first `"password"`-typed field, or the first field when none is
 * `"password"`. Every entered value is persisted in the credential record, but
 * the host never inspects any of them beyond the primary; storage stays
 * opaque. Providers needing more than the primary at auth time read the rest
 * from their own settings and use {@link ForgeProviderImpl.validateCredentials}.
 */
export interface CredentialField {
  /** Stable key the entered value is stored under in the credential record. */
  id: string;
  /** Field label shown in Preferences → Code Forge. */
  label: string;
  /** Renderer hint; `"password"` masks input, anything else renders text. */
  type: CredentialFieldType;
  placeholder?: string;
  /** Optional one-line hint rendered under the input. */
  helpText?: string;
}

/**
 * Registered forge provider — pairs a manifest contribution with its owning
 * pluginId. Returned by the host registry's listing functions and exposed to
 * the renderer via `window.electron.plugin.getForgeProviders()`.
 */
export interface RegisteredForgeProvider {
  pluginId: string;
  contribution: ForgeProviderContribution;
  /**
   * Set when the provider is registered but can't run, with the reason to show
   * beside it. Today that is a provider declared by an installed plugin: those
   * activate in the plugin worker, where `host.registerForgeProvider` binds
   * nothing, so only built-in plugins can back a forge provider. Absent means
   * runnable, even before the plugin's `activate()` has bound an impl.
   */
  unavailableReason?: string;
}

/**
 * Whether a forge provider reaches a remote forge over the network or serves a
 * local/offline data source. Display-only signal; see
 * {@link ForgeProviderContribution.kind}.
 */
export type ForgeProviderKind = "local" | "network";

/**
 * `forgeProviders` manifest entry. Eager (manifest-driven) registration
 * populates the Preferences UI and remote-routing table before any plugin
 * code runs; the implementation handler binds lazily on first use.
 */
export interface ForgeProviderContribution {
  /** Namespaced at runtime as `{pluginId}.{id}`; the built-in GitHub plugin uses bare `github`. */
  id: string;
  /** Display label in Preferences → Forge Integrations. */
  name: string;
  /**
   * Whether the provider talks to a remote forge over the network (`"network"`,
   * the default when omitted) or serves a local/offline data source backed by
   * files or a CLI (`"local"`). Display-only and frozen at 1.0: the host never
   * gates auth or routing on it — a `"local"` provider still owns its auth
   * methods (use {@link localAuthStubs} to satisfy them). Preferences uses it
   * only to label a provider that declares no {@link credentialFields} as
   * deliberately authless rather than unconfigured.
   */
  kind?: ForgeProviderKind;
  /**
   * Exact hostnames for git remote URLs; first matching provider wins.
   *
   * Matching is case-insensitive and strips a leading `www.` from both the
   * remote URL hostname and each pattern. Glob, wildcard, suffix, and
   * regular-expression patterns are not supported — list every distinct
   * hostname your forge serves as a separate entry.
   *
   * Hostname matching routes the code role only. A provider declaring
   * `roles: ["issues"]` has no git remote and passes `[]`; one serving code
   * must list at least one hostname.
   */
  matches: string[];
  /**
   * Exact `contributes.settings[].id` of a user-scoped `string` setting whose
   * value is one more hostname this provider matches — a self-hosted instance
   * the user names (GitHub Enterprise Server). The host reads it when the
   * plugin loads and re-reads it whenever the setting changes, so routing
   * follows the setting before the plugin activates. An empty value adds
   * nothing; a value that isn't a bare hostname or an `https://` origin is
   * ignored.
   */
  matchesSettingRef?: string;
  /**
   * Which roles the provider serves (#13700). Omitted means both, which is
   * every provider written before roles existed. An issues-only provider
   * (`["issues"]`) is never picked by hostname, default or code override, and
   * is never asked for PRs, CI, repository data or clone — a project binds it
   * through its issues-provider setting while the code forge keeps the rest.
   * It implements {@link ForgeIssueProviderImpl} only, and must provide
   * `resolveIssueRepo`. The host enforces this at registration: a runtime
   * descriptor cannot widen what the manifest declares.
   */
  roles?: ForgeProviderRole[];
  /**
   * Informational capability hints; the host never interprets these and no
   * behavior is derived from them (display only). See {@link ForgeCapabilityHint}.
   */
  capabilities?: ForgeCapabilityHint[];
  /**
   * Credential inputs the host renders a real settings form from. Absent or
   * empty means the provider needs no host-side credential entry (the host
   * shows "No configuration needed"). The first `"password"`-typed field —
   * or the first field when none is `"password"` — is the primary credential,
   * the single value passed to {@link ForgeProviderImpl.validateToken} and
   * `setCredentials`. See {@link CredentialField} for the full single-primary
   * contract and the multi-field auth path.
   */
  credentialFields?: CredentialField[];
  /** Exact `contributes.settings[].id` of one of this plugin's settings; the manifest is rejected if no declared setting matches. */
  settingsScopeRef?: string;
  /** IDs of `views` contributions shown under this provider's panel section. */
  viewRefs?: string[];
  /**
   * Named renderer view-slot refs for provider-owned UI. Each value is a
   * builtin-view id the plugin's renderer registers via
   * `registerBuiltinView`; the host resolves the ACTIVE provider's ref for
   * each seam instead of hardcoding any one plugin's view ids. All optional.
   *
   * Slot refs are validated for FORMAT only (non-empty string) at manifest
   * parse time — the host cannot check a ref against the renderer's view
   * registry from the main process, and a ref legitimately resolves to nothing
   * while its plugin is disabled. Resolving an unregistered or disabled ref to
   * a neutral fallback (or a hidden seam) is the defined 1.0 behavior, not an
   * error. In dev builds the renderer logs a one-line warning when a non-empty
   * ref was never registered at all, to flag plugin-author typos.
   */
  slots?: ForgeProviderSlots;
  /**
   * How the forge writes a reference to one of its issues or pull requests in
   * text: the characters before the number (`#` on GitHub, `!` for a GitLab
   * merge request). The composer's `#` menu inserts these, and leaves out a
   * kind the provider gives no prefix for — the host never assumes `#`.
   */
  referencePrefixes?: ForgeReferencePrefixes;
}

/** See {@link ForgeProviderContribution.referencePrefixes}. */
export interface ForgeReferencePrefixes {
  issue?: string;
  pr?: string;
}

/** Named view-slot refs a forge provider can fill. See {@link ForgeProviderContribution.slots}. */
export interface ForgeProviderSlots {
  /** Provider settings panel (Settings → Code forge). */
  settingsTab?: string;
  /** Brand icon component rendered beside the provider's name. */
  icon?: string;
  /** Content of the toolbar stats dropdown (issues / PRs / commits lists). */
  statsDropdown?: string;
  /** Bulk create-worktrees-from-issues dialog. */
  bulkCreateWorktreeDialog?: string;
  /** Issue-selector view used by worktree attach/create flows. */
  issueSelector?: string;
}

/**
 * Passed to `host.registerForgeProvider` alongside the implementation. Mirrors
 * the manifest entry; the plugin can omit fields already declared statically
 * in `plugin.json`, so only `id` is required here.
 */
export interface ForgeProviderDescriptor {
  id: string;
  name?: string;
  matches?: string[];
  /** See {@link ForgeProviderContribution.roles}. */
  roles?: ForgeProviderRole[];
  /** See {@link ForgeProviderContribution.kind}. */
  kind?: ForgeProviderKind;
  capabilities?: ForgeCapabilityHint[];
  settingsScopeRef?: string;
  viewRefs?: string[];
  slots?: ForgeProviderSlots;
}

/**
 * Registry-surface shape for a `forgeProviders` contribution, paired with the
 * `pluginId` that registered it. Used by the host registry and surfaced over
 * IPC to the renderer so Preferences can list installed providers.
 */
export interface ForgeProviderEntry {
  pluginId: string;
  contribution: ForgeProviderContribution;
  /** See {@link RegisteredForgeProvider.unavailableReason}. */
  unavailableReason?: string;
}

/**
 * Which precedence rule fired during a `resolveForgeProvider` call.
 *
 *   - `"override"` — per-project `forgeProviderOverride` named a registered provider.
 *   - `"default"`  — global default (`forgeDefaultProviderId`) matched one of
 *                    the project's remote candidates.
 *   - `"hostname"` — first hostname match for the project's remote URL.
 *
 * `null` lives on the wrapper alongside `entry: null` when no rule resolved.
 */
export type ForgeProviderResolutionVia = "override" | "default" | "hostname";

/**
 * Resolver output: the chosen provider entry plus the precedence rule that
 * picked it. The renderer renders an explanatory tooltip from `resolvedVia`
 * without re-implementing the precedence chain. When `entry === null`,
 * `resolvedVia === null` — no rule fired.
 */
export interface ResolvedForgeProvider {
  entry: ForgeProviderEntry | null;
  resolvedVia: ForgeProviderResolutionVia | null;
  /**
   * The provider serving the project's issues (#13700). `entry`/`resolvedVia`
   * above are the code role, unchanged. Absent on results produced before
   * roles existed; read it through `issuesSelection()` (`shared/utils/forgeProviderRoles.ts`).
   */
  issues?: ForgeIssueProviderSelection;
}

/**
 * Why a provider serves the issues role:
 *
 *   - `"override"` — the project's `issueProviderOverride` named it.
 *   - `"code"`     — no issues override, so the code forge serves issues too.
 */
export type ForgeIssueProviderResolutionVia = "override" | "code";

export interface ForgeIssueProviderSelection {
  entry: ForgeProviderEntry | null;
  resolvedVia: ForgeIssueProviderResolutionVia | null;
}

/**
 * Per-file decoration a plugin attaches to a path within a named scope.
 * Modelled on VS Code's `FileDecoration`. The host renders this opaquely —
 * it never inspects what the decoration represents (review threads, lint
 * errors, sync state, …); that meaning is entirely the plugin's.
 *
 * `color` is a raw string passed straight to `className` on the renderer
 * side, matching the existing plugin-contributed color convention
 * ({@link ForgeProviderContribution} has no color, but `PanelContribution`
 * and `ToolbarButtonContribution` already pass raw color/token strings).
 * Plugins are responsible for using a valid design-system semantic token.
 */
export interface FileDecoration {
  /** Short badge text — keep to ≤2 visible chars per the VS Code convention. */
  badge?: string;
  /** Hover tooltip describing what the decoration means. */
  tooltip?: string;
  /** Opaque color token/class passed through to `className` by the host. */
  color?: string;
  /**
   * Optional provider-authored deep-link for a clickable decoration. The host
   * opens this through `systemClient.openExternal` when present; the
   * decoration renders as non-interactive when absent. Built by the
   * decoration provider via the active forge's `buildPRFileUrl` (or a
   * provider-specific equivalent) — the host never reconstructs a
   * provider-shaped URL from a base PR URL.
   */
  url?: string;
}

/**
 * Runtime contract a plugin implements and binds via
 * `host.registerFileDecorationProvider`. The host invokes
 * {@link provideDecorations} on demand (renderer pull) and never caches the
 * result — invalidation is signalled separately via
 * `host.invalidateFileDecorations`.
 *
 * `scope` is a runtime string (e.g. `worktree-diff:/abs/worktree/path`); the
 * provider decides how to interpret it. `paths` is the set of file paths the
 * caller currently cares about — the provider should return a map containing
 * only the paths it has a decoration for (omitted paths render undecorated).
 */
export interface FileDecorationProviderImpl {
  provideDecorations(scope: string, paths: string[]): Promise<Record<string, FileDecoration>>;
}

/**
 * `fileDecorationProviders` manifest entry. Eager (manifest-driven)
 * registration lets the host know which plugin owns which scopes before any
 * plugin code runs; the implementation handler binds lazily during
 * `activate()` via `host.registerFileDecorationProvider`.
 *
 * `scopes` are exact strings or `prefix:*` wildcards (e.g. `worktree-diff:*`)
 * — the host matches a runtime scope against these to decide which providers
 * to invoke. At least one scope pattern is required.
 */
export interface FileDecorationContribution {
  /** Namespaced at runtime as `{pluginId}.{id}`; must match the descriptor passed to `registerFileDecorationProvider`. */
  id: string;
  /** Exact scope strings or `prefix:*` wildcards this provider handles. */
  scopes: string[];
  /**
   * The `id` of one of this plugin's own `forgeProviders`. When set, the
   * provider is started and asked for decorations only in a project whose
   * code forge resolves to that provider, so a forge-specific decorator
   * stays asleep in repositories hosted somewhere else.
   */
  forgeProvider?: string;
}

/**
 * Passed to `host.registerFileDecorationProvider` alongside the impl. Mirrors
 * the manifest entry; only `id` is required since `scopes` are already
 * declared statically in `plugin.json`.
 */
export interface FileDecorationProviderDescriptor {
  id: string;
  scopes?: string[];
}

/**
 * Registry-surface shape for a `fileDecorationProviders` contribution, paired
 * with the `pluginId` that registered it.
 */
export interface RegisteredFileDecorationProvider {
  pluginId: string;
  contribution: FileDecorationContribution;
}
