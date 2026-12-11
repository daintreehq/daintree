import type { GraphQlQueryResponseData } from "@octokit/graphql";
import type {
  CheckRun,
  CIStatus,
  Deployment,
  DeploymentTarget,
  FetchOptions,
  ForgeNumberReference,
  Issue,
  IssueComment,
  IssueTooltipData,
  ListOptions,
  Page,
  PR,
  PRListProbeResult,
  PRMergeMethod,
  PRSnapshot,
  PRTooltipData,
  PushErrorClassification,
  RateLimitInfo,
  RepoMergeSettings,
  RepoMetadata,
  RepoRef,
  ReviewThread,
} from "../../../../shared/types/forge.js";
import { GitHubAuth } from "./GitHubAuth.js";
import {
  LIST_ISSUES_QUERY,
  LIST_ISSUE_COMMENTS_QUERY,
  LIST_PRS_QUERY,
  SEARCH_QUERY,
  GET_ISSUE_QUERY,
  GET_PR_QUERY,
  GET_PR_REVIEW_THREADS_QUERY,
  REPO_METADATA_QUERY,
  PR_CI_STATUS_QUERY,
  BATCH_BRANCH_CHUNK_SIZE,
  GRAPHQL_BATCH_CHUNK_SIZE,
  buildBatchBranchPRQuery,
  buildBatchPRsQuery,
  buildBatchReferencesQuery,
  buildBatchRequiredChecksQuery,
  BRANCH_DEPLOYMENTS_QUERY,
  PR_DEPLOYMENTS_QUERY,
} from "./GitHubQueries.js";
import { gitHubRateLimitService, rateLimitServiceForHost } from "./GitHubRateLimitService.js";
import {
  cacheOwner,
  forgeIssueListCache,
  forgePRListCache,
  getIssueCommentsEpoch,
  getRepoListEpoch,
  issueTooltipCache,
  prRequiredStatusCache,
  describesObservedPRHead,
  getPRRequiredStatusForCurrentHead,
  recordObservedPRHead,
  truncateBody,
  writePRTooltip,
  MAX_REVIEW_THREAD_PAGES,
  type PRRequiredStatusEntry,
} from "./GitHubCaches.js";
import { probeOpenPRList } from "./GitHubPRDiscovery.js";
import { deriveRequiredCIStatus, mapRollupContextToCheckRun } from "./prRequiredCIStatus.js";
import type { RollupContextNode } from "./prRequiredCIStatus.js";
import { getIssuesByNumbersForContext } from "./GitHubIssues.js";
import {
  buildListCacheKey,
  normalizeListDirection,
  normalizeListPerPage,
  normalizeListSortOrder,
  parseBatchRequiredChecksResponse,
  updateRepoStatsCount,
} from "./GitHubPRs.js";
import { issueReadStamp } from "./GitHubCountLedger.js";
import {
  mapIssueGraphQLStates,
  mapMergeMethod,
  mapPRGraphQLStates,
  toForgeIssue,
  toForgeIssueComment,
  toForgePR,
  toForgeNumberReference,
  gitHubIssueToForgeIssue,
  mapGitHubDeployment,
} from "./mappers.js";
import {
  dedupe,
  runQuery,
  listIssuesInflight,
  listIssueCommentsInflight,
  listPRsInflight,
  getIssueInflight,
  getPRInflight,
  getCIStatusInflight,
  getChecksInflight,
  getDeploymentsInflight,
  findPRsByBranchesInflight,
  findPRsByNumbersInflight,
  getCIStatusesInflight,
} from "./queryInfra.js";

/**
 * Takes the ALREADY-normalized order rather than raw `ListOptions`, so the
 * ordering sent to GitHub and the ordering baked into the cache key can only
 * ever come from one decision. Re-deriving it here is how the query and the
 * key drift apart — the failure this module's cache key was just widened to
 * prevent (#11527).
 */
function buildOrderBy(
  sortOrder: "created" | "updated",
  direction: "asc" | "desc"
): { field: string; direction: string } {
  return {
    field: sortOrder === "updated" ? "UPDATED_AT" : "CREATED_AT",
    direction: direction === "asc" ? "ASC" : "DESC",
  };
}

function listCacheState(opts: ListOptions): "open" | "closed" | "merged" | "all" {
  return opts.state ?? "open";
}

function issueToTooltipData(issue: Issue): IssueTooltipData {
  return {
    number: issue.number,
    title: issue.title,
    bodyExcerpt: truncateBody(issue.body),
    state: issue.state,
    rawState: issue.rawState,
    createdAt: issue.createdAt,
    author: {
      login: issue.author?.login ?? "unknown",
      avatarUrl: issue.author?.avatarUrl ?? "",
      rawData: null,
    },
    assignees: issue.assignees.map((a) => ({
      login: a.login,
      avatarUrl: a.avatarUrl ?? "",
      rawData: null,
    })),
    labels: issue.labels.map((l) => ({ name: l.name, color: l.color ?? "" })),
  };
}

/**
 * Build a {@link PRTooltipData} from a normalized forge {@link PR}. Assignees
 * and labels aren't on the forge `PR` shape, so they're read from `rawData`
 * (present when the source query selected them — `GET_PR_QUERY` and
 * `buildBatchBranchPRQuery` both do). Returns `null` when `createdAt` is
 * missing (0), since the tooltip renders a real creation date.
 */
function prToTooltipData(pr: PR): PRTooltipData | null {
  if (!pr.createdAt) return null;
  const raw = (pr.rawData ?? {}) as Record<string, unknown>;
  const assigneeNodes =
    (raw.assignees as { nodes?: Array<{ login?: string; avatarUrl?: string }> } | undefined)
      ?.nodes ?? [];
  const labelNodes =
    (raw.labels as { nodes?: Array<{ name?: string; color?: string }> } | undefined)?.nodes ?? [];
  return {
    number: pr.number,
    title: pr.title,
    bodyExcerpt: truncateBody(pr.body),
    state: pr.merged ? "merged" : pr.state,
    rawState: pr.rawState,
    isDraft: pr.isDraft,
    createdAt: pr.createdAt,
    author: {
      login: pr.author?.login ?? "unknown",
      avatarUrl: pr.author?.avatarUrl ?? "",
      rawData: null,
    },
    assignees: assigneeNodes
      .filter(Boolean)
      .map((a) => ({ login: a.login ?? "unknown", avatarUrl: a.avatarUrl ?? "", rawData: null })),
    labels: labelNodes.filter(Boolean).map((l) => ({ name: l.name ?? "", color: l.color ?? "" })),
  };
}

function buildCIStatus(entry: PRRequiredStatusEntry, rawData: unknown): CIStatus {
  let state: CIStatus["state"] = "unknown";
  const effective = entry.ciStatus;
  if (effective === "SUCCESS") state = "success";
  else if (effective === "FAILURE" || effective === "ERROR") state = "failure";
  else if (effective === "PENDING" || effective === "EXPECTED") state = "pending";
  else if (effective === undefined && (entry.ciSummary?.requiredTotal ?? 0) === 0)
    state = "neutral";

  const total = entry.ciSummary?.requiredTotal ?? 0;
  const failed = entry.ciSummary?.requiredFailing ?? 0;
  const pending = entry.ciSummary?.requiredPending ?? 0;
  const passed = Math.max(0, total - failed - pending);
  const requiredChecksPassing =
    entry.ciSummary !== undefined
      ? entry.ciSummary.requiredTotal > 0 &&
        entry.ciSummary.requiredFailing === 0 &&
        entry.ciSummary.requiredPending === 0
      : undefined;

  return {
    state,
    total,
    passed,
    failed,
    pending,
    ...(requiredChecksPassing !== undefined ? { requiredChecksPassing } : {}),
    ...(entry.headSha ? { headSha: entry.headSha } : {}),
    rawData,
  };
}

function uniquePositiveIntegers(values: number[]): number[] {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const value of values) {
    if (!Number.isInteger(value) || value <= 0 || seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

function buildNumberBatchInflightKey(repo: RepoRef, numbers: number[]): string {
  return `${cacheOwner(repo)}/${repo.repo}:${[...numbers].sort((a, b) => a - b).join(",")}`;
}

/**
 * Text-search path for `listIssues` — routes through GitHub's search API
 * instead of the repository issues connection. Results are typed-input
 * ephemera: they use a `search:`-prefixed in-flight dedupe key and are never
 * written to `forgeIssueListCache`, so a search response can't be served
 * later as the unfiltered background-poll list. `runQuery`'s short-TTL
 * response cache still coalesces identical search terms.
 */
async function searchIssuesImpl(
  repo: RepoRef,
  search: string,
  opts: ListOptions
): Promise<Page<Issue>> {
  // Read once, before `dedupe()` defers the fetch — see `listIssuesImpl`.
  const state = listCacheState(opts);
  const bypass = opts.bypassCache === true;
  const limit = normalizeListPerPage(opts.perPage);
  const cursor = opts.cursor ?? null;
  // Free text is appended unquoted — GitHub search tokenizes it as keywords,
  // matching what its own search box does (see findPRByBranchImpl, which only
  // quotes because branch refs must not parse as separate operators). GitHub
  // caps search queries at 256 chars, so the term is truncated to the budget
  // left after the qualifiers rather than letting the whole query be rejected.
  const stateQualifier = state === "all" ? "" : ` state:${state}`;
  // Both halves of the order come from the caller. This path used to pin
  // `-desc` and silently drop an `asc` request (#11527) — harmless while
  // `direction` was unreachable, wrong the moment the action exposed it.
  const sortQualifier = `sort:${normalizeListSortOrder(opts.sort)}-${normalizeListDirection(opts.direction)}`;
  const prefix = `repo:${repo.owner}/${repo.repo} is:issue${stateQualifier} ${sortQualifier} `;
  const available = 256 - prefix.length;
  const searchQuery = `${prefix}${available > 0 ? search.slice(0, available) : ""}`.trim();
  const dedupeKey = `search:${repo.host}:${searchQuery}:${cursor ?? ""}:${limit}`;

  return dedupe(listIssuesInflight, dedupeKey, bypass, async () => {
    const response = await runQuery(
      repo.host,
      SEARCH_QUERY,
      {
        searchQuery,
        type: "ISSUE",
        cursor,
        limit,
      },
      "SEARCH_QUERY",
      bypass
    );

    const result = response?.search as
      | {
          nodes?: unknown[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          issueCount?: number;
        }
      | undefined;
    const nodes = (result?.nodes ?? []) as Array<Record<string, unknown>>;
    return {
      items: nodes.filter(Boolean).map(toForgeIssue),
      nextCursor: result?.pageInfo?.endCursor ?? null,
      hasMore: result?.pageInfo?.hasNextPage ?? false,
      ...(typeof result?.issueCount === "number" ? { totalCount: result.issueCount } : {}),
    };
  });
}

function isOpenTotal(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The open count a first page proves: its `totalCount`, or, when the
 * connection omits one, its length once it says there are no more pages. A
 * total that isn't a count, or a page with no pagination, proves nothing.
 */
function openTotalOf(
  connection:
    | { nodes?: unknown[]; pageInfo?: { hasNextPage?: boolean }; totalCount?: unknown }
    | undefined
): number | undefined {
  if (connection === undefined) return undefined;
  if (connection.totalCount !== undefined) {
    return isOpenTotal(connection.totalCount) ? connection.totalCount : undefined;
  }
  if (!Array.isArray(connection.nodes) || connection.pageInfo?.hasNextPage !== false) {
    return undefined;
  }
  return connection.nodes.filter(Boolean).length;
}

export async function listIssuesImpl(repo: RepoRef, opts: ListOptions): Promise<Page<Issue>> {
  const searchTerm = opts.search?.trim();
  if (searchTerm) return searchIssuesImpl(repo, searchTerm, opts);

  // Every option that reaches either the key or the query is read ONCE, here,
  // before `dedupe()` defers the fetch to a microtask. Re-reading `opts` inside
  // that callback would let a caller who reuses and mutates one options object
  // between calls cache a descending page under an ascending key.
  const state = listCacheState(opts);
  const sortOrder = normalizeListSortOrder(opts.sort);
  const direction = normalizeListDirection(opts.direction);
  const limit = normalizeListPerPage(opts.perPage);
  const states = mapIssueGraphQLStates(opts.state);
  const cursor = opts.cursor ?? null;
  const bypass = opts.bypassCache === true;
  // The unfiltered list path keeps `search` out of the cache key — search
  // routes through `searchIssuesImpl` above and never touches this cache.
  const cacheKey = buildListCacheKey({
    type: "issue",
    owner: cacheOwner(repo),
    repo: repo.repo,
    state,
    search: "",
    sortOrder,
    direction,
    perPage: limit,
    cursor: cursor ?? "",
  });

  if (!bypass) {
    const cached = forgeIssueListCache.get(cacheKey);
    // Read earlier: its total is an older observation, not a fresh one.
    if (cached) return { ...cached, source: "cache" };
  }

  return dedupe(listIssuesInflight, cacheKey, bypass, async (isCurrent) => {
    const orderBy = buildOrderBy(sortOrder, direction);
    // Captured before the network call: if the count-as-cache-buster bumps
    // the epoch mid-flight, this page predates the observed change and must
    // not repopulate the just-busted cache.
    const epochAtStart = getRepoListEpoch("issue", cacheOwner(repo), repo.repo);
    const readAt = issueReadStamp();

    const response = await runQuery(
      repo.host,
      LIST_ISSUES_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        states,
        cursor,
        limit,
        orderBy,
      },
      "LIST_ISSUES_QUERY",
      // Always bypass the raw-response cache: the normalized `Page<Issue>` is
      // cached in `forgeIssueListCache` and the raw form would be redundant
      // (and strictly larger). This path has its own `dedupe` above, so the
      // runQuery-level singleflight isn't needed either.
      true
    );

    const issues = (response?.repository as Record<string, unknown> | undefined)?.issues as
      | {
          nodes?: unknown[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          totalCount?: number;
        }
      | undefined;
    const nodes = (issues?.nodes ?? []) as Array<Record<string, unknown>>;
    const page: Page<Issue> = {
      items: nodes.filter(Boolean).map(toForgeIssue),
      nextCursor: issues?.pageInfo?.endCursor ?? null,
      hasMore: issues?.pageInfo?.hasNextPage ?? false,
      ...(typeof issues?.totalCount === "number" ? { totalCount: issues.totalCount } : {}),
      source: "network",
    };

    // Skip the shared-cache write when a newer bypass call has superseded us
    // or the count buster invalidated this repo's issue pages mid-flight, so
    // a slow stale fetch can't clobber the fresher committed result.
    if (isCurrent() && getRepoListEpoch("issue", cacheOwner(repo), repo.repo) === epochAtStart) {
      forgeIssueListCache.set(cacheKey, page);
    }
    // The open total is held on its own terms: the ledger orders it by when
    // this read was issued, so it needs no epoch guard, and an epoch moved by
    // an unconfirmed REST delta must not swallow it (#16866).
    const openTotal = state === "open" && !cursor ? openTotalOf(issues) : undefined;
    if (openTotal !== undefined) {
      updateRepoStatsCount(`${cacheOwner(repo)}/${repo.repo}`, "issue", openTotal, readAt);
    }
    return page;
  });
}

/**
 * How long a PR page will wait on required-check enrichment before returning
 * its coarse rows. Enrichment sits on the list's critical path, so an unbounded
 * await would let a stalled CI query hold the dropdown for the full 15s API
 * timeout — five sequential chunks on a 100-row page could stall it far longer.
 * Past the budget the request keeps running and still populates
 * `prRequiredStatusCache`, so the next read (or the sidebar) picks the derived
 * status up without a refetch; only this page degrades to coarse.
 */
const REQUIRED_STATUS_ENRICHMENT_BUDGET_MS = 4_000;

/**
 * Replace each open row's coarse `statusCheckRollup` status with the
 * required-check-aware value the worktree sidebar already renders.
 *
 * `LIST_PRS_QUERY` can only carry the repo-wide rollup (GraphQL can't bind
 * `isRequired(pullRequestNumber:)` to a sibling node's own number inside a
 * list connection), so the list path used to disagree with the sidebar on any
 * PR whose non-required checks and required checks differ — a green rollup
 * with a failing required check read as passing in the dropdown (#11251). The
 * enrichment the legacy `GitHubPRs.listPullRequests` path performed was
 * dropped when the forge provider migration re-homed listing here (#9061).
 *
 * Routes through {@link getCIStatusesImpl} rather than re-deriving, so both
 * surfaces share one derivation *and* one `prRequiredStatusCache` entry per
 * PR. That call is already cache-first, chunked, rate-gated and single-flighted
 * — deliberately no "skip PRs that already look green" guard on top of it,
 * which is what froze a stale green permanently in #6149.
 *
 * Best-effort by construction: a rate-limit block, a rejected batch, a PR
 * missing from the response, or enrichment overrunning its time budget leaves
 * that row's coarse value untouched, and the page still resolves. CI detail
 * degrading must never blank or stall the dropdown.
 */
async function enrichPRPageWithRequiredStatus(repo: RepoRef, items: PR[]): Promise<PR[]> {
  // Closed and merged rows are skipped: required-check state is meaningless
  // once a PR is no longer open, the row badge only renders for open PRs, and
  // enriching them would burn rate-limit budget on every `state: "all"` page.
  const openNumbers = items.filter((pr) => pr.state === "open").map((pr) => pr.number);
  if (openNumbers.length === 0) return items;

  // Rejections are handled before the race, not after: past the budget the
  // request keeps running to warm `prRequiredStatusCache` for the next read,
  // and an unattached rejection would surface as an unhandled rejection.
  const pending = getCIStatusesImpl(repo, openNumbers).catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REQUIRED_STATUS_ENRICHMENT_BUDGET_MS);
  });

  const statuses = await Promise.race([pending, budget]);
  clearTimeout(timer);
  if (!statuses) return items;

  return items.map((pr) => {
    if (pr.state !== "open") return pr;
    const derived = statuses.get(pr.number);
    // A miss (unfetched chunk, blocked request, absent PR node) means "no
    // required-check answer", not "no CI" — keep whatever the rollup mapped.
    if (!derived) return pr;
    // `neutral`/`unknown` overwrite a coarse value on purpose: the sidebar
    // renders that same derived state, so preserving the rollup here would
    // recreate exactly the disagreement this fix removes. Both collapse to
    // "no badge" in the row renderer (see getPRCIStatusVisual), never to
    // "passing" — "no required checks" is not "all checks passed" (#6240).
    return { ...pr, ciStatus: derived.state };
  });
}

/**
 * The `is:` qualifier for a PR search, mirroring {@link mapPRGraphQLStates}'s
 * exhaustive shape rather than interpolating `state` into the query text.
 * `listCacheState` is typed, but the raw forge IPC path hands `opts` through
 * unvalidated — a bogus state would splice itself in here as an extra
 * qualifier while the connection path quietly fell back to OPEN, which is the
 * search-vs-list disagreement this whole mapping exists to prevent.
 *
 * `state:` is the issues-path spelling and is wrong here: GitHub accepts only
 * open/closed after `state:` for pull requests, so `state:merged` matches
 * nothing at all.
 */
function prSearchStateQualifier(state: "open" | "closed" | "merged" | "all"): string {
  if (state === "merged") return " is:merged";
  // Bare, not `is:closed is:unmerged` — the connection path maps `closed` to
  // ["CLOSED", "MERGED"], so narrowing it here would drop every merged PR the
  // moment a caller added a search term.
  if (state === "closed") return " is:closed";
  if (state === "all") return "";
  return " is:open";
}

/**
 * Text-search path for `listPRs` — routes through GitHub's search API instead
 * of the repository pull requests connection. Results are typed-input ephemera:
 * they use a `search:`-prefixed in-flight dedupe key and are never written to
 * `forgePRListCache`, so a search response can't be served later as the
 * unfiltered background-poll list. `runQuery`'s short-TTL response cache still
 * coalesces identical search terms.
 *
 * State is expressed with `is:` rather than the issues path's `state:`, which
 * GitHub only accepts as `open`/`closed` for pull requests — `state:merged` is
 * not a qualifier it understands. `closed` deliberately stays bare instead of
 * the legacy `GitHubPRs.listPullRequests` form `is:closed is:unmerged`: the
 * connection path maps `closed` to `["CLOSED", "MERGED"]`
 * (see {@link mapPRGraphQLStates}), so narrowing it here would make adding a
 * search term silently change which PRs a `state: "closed"` request means.
 *
 * Searched rows go through {@link enrichPRPageWithRequiredStatus} like the
 * list path's do. Skipping it would hand the dropdown a coarse rollup while
 * the sidebar renders the required-check-aware value — the exact disagreement
 * #11251 removed, reintroduced for searched pages only.
 */
async function searchPRsImpl(repo: RepoRef, search: string, opts: ListOptions): Promise<Page<PR>> {
  // Read once, before `dedupe()` defers the fetch — see `listIssuesImpl`.
  const state = listCacheState(opts);
  const bypass = opts.bypassCache === true;
  const limit = normalizeListPerPage(opts.perPage);
  const cursor = opts.cursor ?? null;
  // Free text is appended unquoted and truncated to the budget the qualifiers
  // leave inside GitHub's 256-char query cap — same construction, and the same
  // reasoning, as `searchIssuesImpl`.
  const stateQualifier = prSearchStateQualifier(state);
  const sortQualifier = `sort:${normalizeListSortOrder(opts.sort)}-${normalizeListDirection(opts.direction)}`;
  const prefix = `repo:${repo.owner}/${repo.repo} is:pr${stateQualifier} ${sortQualifier} `;
  const available = 256 - prefix.length;
  const searchQuery = `${prefix}${available > 0 ? search.slice(0, available) : ""}`.trim();
  const dedupeKey = `search:${repo.host}:${searchQuery}:${cursor ?? ""}:${limit}`;

  return dedupe(listPRsInflight, dedupeKey, bypass, async () => {
    const response = await runQuery(
      repo.host,
      SEARCH_QUERY,
      {
        searchQuery,
        type: "ISSUE",
        cursor,
        limit,
      },
      "SEARCH_QUERY",
      bypass
    );

    const result = response?.search as
      | {
          nodes?: unknown[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          issueCount?: number;
        }
      | undefined;
    const nodes = (result?.nodes ?? []) as Array<Record<string, unknown>>;
    // `is:pr` is query text, not a type constraint: a caller fragment holding
    // an `OR` branch widens the result set past it, and SEARCH_QUERY selects
    // both node kinds. Without this an issue would map through `toForgePR`
    // into a PR-shaped row with empty refs and `merged: false`.
    const prNodes = nodes.filter((node) => node?.__typename === "PullRequest");
    // `issueCount` counts everything the query matched, so it only describes
    // this page's rows while nothing was dropped. Reporting it after a mixed
    // response would promise a paging caller more PRs than exist; an absent
    // count already means "fall back to what you were sent".
    const countIsExact = prNodes.length === nodes.length && typeof result?.issueCount === "number";
    return {
      // The count is deliberately not fed to `updateRepoStatsCount` the way
      // the list path's `totalCount` is — that value backs the toolbar's
      // repo-wide badge, and these are search matches.
      items: await enrichPRPageWithRequiredStatus(repo, prNodes.map(toForgePR)),
      nextCursor: result?.pageInfo?.endCursor ?? null,
      hasMore: result?.pageInfo?.hasNextPage ?? false,
      ...(countIsExact ? { totalCount: result.issueCount } : {}),
    };
  });
}

export async function listPRsImpl(repo: RepoRef, opts: ListOptions): Promise<Page<PR>> {
  const searchTerm = opts.search?.trim();
  if (searchTerm) return searchPRsImpl(repo, searchTerm, opts);

  // Read once, before `dedupe()` defers the fetch — see `listIssuesImpl`.
  const state = listCacheState(opts);
  const sortOrder = normalizeListSortOrder(opts.sort);
  const direction = normalizeListDirection(opts.direction);
  const limit = normalizeListPerPage(opts.perPage);
  const states = mapPRGraphQLStates(opts.state);
  const cursor = opts.cursor ?? null;
  const bypass = opts.bypassCache === true;
  // The unfiltered list path keeps `search` out of the cache key — search
  // routes through `searchPRsImpl` above and never touches this cache.
  const cacheKey = buildListCacheKey({
    type: "pr",
    owner: cacheOwner(repo),
    repo: repo.repo,
    state,
    search: "",
    sortOrder,
    direction,
    perPage: limit,
    cursor: cursor ?? "",
  });

  if (!bypass) {
    const cached = forgePRListCache.get(cacheKey);
    // Read earlier: its total is an older observation, not a fresh one.
    if (cached) return { ...cached, source: "cache" };
  }

  return dedupe(listPRsInflight, cacheKey, bypass, async (isCurrent) => {
    const orderBy = buildOrderBy(sortOrder, direction);
    // Same mid-flight count-buster guard as the issues list above.
    const epochAtStart = getRepoListEpoch("pr", cacheOwner(repo), repo.repo);
    const readAt = issueReadStamp();

    const response = await runQuery(
      repo.host,
      LIST_PRS_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        states,
        cursor,
        limit,
        orderBy,
      },
      "LIST_PRS_QUERY",
      // Always bypass the raw-response cache: the normalized `Page<PR>` is
      // cached in `forgePRListCache` and the raw form would be redundant (and
      // strictly larger). This path has its own `dedupe` above, so the
      // runQuery-level singleflight isn't needed either.
      true
    );

    const prs = (response?.repository as Record<string, unknown> | undefined)?.pullRequests as
      | {
          nodes?: unknown[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          totalCount?: number;
        }
      | undefined;
    const nodes = (prs?.nodes ?? []) as Array<Record<string, unknown>>;
    // Enrich before the guard below so the value written to `forgePRListCache`
    // is the required-check-aware one — a warm cache hit returns early and
    // never reaches this enrichment pass.
    const page: Page<PR> = {
      items: await enrichPRPageWithRequiredStatus(repo, nodes.filter(Boolean).map(toForgePR)),
      nextCursor: prs?.pageInfo?.endCursor ?? null,
      hasMore: prs?.pageInfo?.hasNextPage ?? false,
      ...(typeof prs?.totalCount === "number" ? { totalCount: prs.totalCount } : {}),
      source: "network",
    };

    if (isCurrent() && getRepoListEpoch("pr", cacheOwner(repo), repo.repo) === epochAtStart) {
      forgePRListCache.set(cacheKey, page);
    }
    const openTotal = state === "open" && !cursor ? openTotalOf(prs) : undefined;
    if (openTotal !== undefined) {
      updateRepoStatsCount(`${cacheOwner(repo)}/${repo.repo}`, "pr", openTotal, readAt);
    }
    return page;
  });
}

export async function getIssueImpl(repo: RepoRef, number: number): Promise<Issue | null> {
  const key = `${cacheOwner(repo)}/${repo.repo}:${number}`;
  return dedupe(getIssueInflight, key, false, async () => {
    const response = await runQuery(
      repo.host,
      GET_ISSUE_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        number,
      },
      "GET_ISSUE_QUERY"
    );
    const issue = (response?.repository as Record<string, unknown> | undefined)?.issue as
      | Record<string, unknown>
      | null
      | undefined;
    if (!issue) return null;
    const forgeIssue = toForgeIssue(issue);
    // Warm the hover-tooltip cache as a side effect so a subsequent hover skips
    // a redundant fetch. The detail fetch can't *read* this cache — it holds
    // the narrower tooltip shape, not a full Issue.
    issueTooltipCache.set(key, issueToTooltipData(forgeIssue));
    return forgeIssue;
  });
}

export async function getPRImpl(
  repo: RepoRef,
  number: number,
  options?: FetchOptions
): Promise<PR | null> {
  const fresh = options?.fresh === true;
  const key = `${cacheOwner(repo)}/${repo.repo}:${number}`;
  // A fresh read never joins one already in flight: that one may predate a
  // write the caller is about to preview against.
  return dedupe(getPRInflight, key, fresh, async () => {
    const requestedAt = Date.now();
    const response = await runQuery(
      repo.host,
      GET_PR_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        number,
      },
      "GET_PR_QUERY",
      fresh
    );
    const pr = (response?.repository as Record<string, unknown> | undefined)?.pullRequest as
      | Record<string, unknown>
      | null
      | undefined;
    if (!pr) return null;
    const forgePR = toForgePR(pr);
    // Side-effect tooltip pre-warm (write-through only); guarded by the
    // ownership-token timestamp so a slow response can't clobber a fresher one.
    const tooltip = prToTooltipData(forgePR);
    if (tooltip) writePRTooltip(cacheOwner(repo), repo.repo, number, tooltip, requestedAt);
    return forgePR;
  });
}

export async function findPRsByBranchesImpl(
  repo: RepoRef,
  branches: string[]
): Promise<Map<string, PR | null>> {
  if (branches.length === 0) return new Map<string, PR | null>();

  // Deduplicate while preserving order. Duplicates in the input still land
  // in the result via the same key, but each unique value is queried once.
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const branch of branches) {
    if (!seen.has(branch)) {
      seen.add(branch);
      unique.push(branch);
    }
  }

  // Coalesce concurrent fleet-wide sweeps requesting the same branch set
  // (order-independent) into one round-trip. The result Map preserves each
  // caller's branch keys regardless of the sorted key used for coalescing.
  const inflightKey = `${cacheOwner(repo)}/${repo.repo}:${[...unique].sort().join(",")}`;
  return dedupe(findPRsByBranchesInflight, inflightKey, false, async () => {
    const result = new Map<string, PR | null>();

    // Skip the network entirely while rate-limited — the caller's missing-key
    // fallback handles every omitted branch. Mirrors `batchCheckLinkedPRs`.
    const block = rateLimitServiceForHost(repo.host).shouldBlockRequest("graphql");
    if (block.blocked) return result;

    const requestedAt = Date.now();
    // Chunks run sequentially (parallel would spike GraphQL points during a
    // fleet-wide refresh). Per-chunk failures are caught so a single transient
    // chunk error doesn't blank every branch — the caller falls back per-branch
    // for any branch the result Map omits.
    for (let start = 0; start < unique.length; start += BATCH_BRANCH_CHUNK_SIZE) {
      const chunk = unique.slice(start, start + BATCH_BRANCH_CHUNK_SIZE);
      const query = buildBatchBranchPRQuery(repo.owner, repo.repo, chunk);
      let response: Record<string, unknown>;
      try {
        response = (await runQuery(repo.host, query, {}, "BATCH_BRANCH_PR_QUERY")) as Record<
          string,
          unknown
        >;
      } catch {
        // Omit this chunk's branches from the result — caller's missing-key
        // fallback path handles them.
        continue;
      }

      for (let i = 0; i < chunk.length; i++) {
        const branch = chunk[i];
        // A missing alias key (vs. a present key with empty nodes) indicates a
        // partial GraphQL response. Omit so the caller routes to fallback rather
        // than silently recording "no PR found".
        if (!(`b${i}` in response)) continue;
        const aliasNode = response[`b${i}`] as
          | { pullRequests?: { nodes?: unknown[] } }
          | null
          | undefined;
        if (aliasNode == null) continue;
        const nodes = (aliasNode.pullRequests?.nodes ?? []) as Array<Record<string, unknown>>;
        const first = nodes.find(Boolean);
        const forgePR = first ? toForgePR(first) : null;
        result.set(branch, forgePR);

        // Pre-warm the PR tooltip cache so a hover right after a fleet refresh
        // is instant. The batch-branch query carries assignees/labels, so the
        // warmed entry is complete (not a partial that a later hover refetches).
        if (forgePR) {
          const tooltip = prToTooltipData(forgePR);
          if (tooltip)
            writePRTooltip(cacheOwner(repo), repo.repo, forgePR.number, tooltip, requestedAt);
        }
      }
    }

    return result;
  });
}

export async function findPRByBranchImpl(repo: RepoRef, branchName: string): Promise<PR | null> {
  // Quote the branch name so refs containing spaces or characters that would
  // otherwise be parsed as a separate search operator (`sort:`, `head:`,
  // `is:`) don't override the intended search semantics.
  const escapedBranch = branchName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const searchQuery = `repo:${repo.owner}/${repo.repo} is:pr head:"${escapedBranch}" sort:created-desc`;
  const response = await runQuery(
    repo.host,
    SEARCH_QUERY,
    {
      searchQuery,
      type: "ISSUE",
      cursor: null,
      limit: 1,
    },
    "SEARCH_QUERY"
  );
  const nodes = ((response?.search as { nodes?: unknown[] } | undefined)?.nodes ?? []) as Array<
    Record<string, unknown>
  >;
  const first = nodes.find(Boolean);
  return first ? toForgePR(first) : null;
}

export async function findPRsByNumbersImpl(
  repo: RepoRef,
  prNumbers: number[],
  options?: FetchOptions
): Promise<Map<number, PR | null>> {
  const unique = uniquePositiveIntegers(prNumbers);
  if (unique.length === 0) return new Map<number, PR | null>();
  const fresh = options?.fresh === true;

  const inflightKey = buildNumberBatchInflightKey(repo, unique);
  return dedupe(findPRsByNumbersInflight, inflightKey, fresh, async () => {
    const result = new Map<number, PR | null>();

    const block = rateLimitServiceForHost(repo.host).shouldBlockRequest("graphql");
    if (block.blocked) return result;

    const requestedAt = Date.now();
    for (let start = 0; start < unique.length; start += GRAPHQL_BATCH_CHUNK_SIZE) {
      const chunk = unique.slice(start, start + GRAPHQL_BATCH_CHUNK_SIZE);
      const query = buildBatchPRsQuery(repo.owner, repo.repo, chunk);
      if (!query) continue;

      let response: GraphQlQueryResponseData;
      try {
        response = await runQuery(repo.host, query, {}, "BATCH_PRS_QUERY", fresh);
      } catch {
        // Omit this chunk so callers treat it as transient and keep stale data.
        continue;
      }

      const repository = response?.repository as Record<string, unknown> | undefined;
      if (!repository) continue;

      for (const prNumber of chunk) {
        const alias = `p${prNumber}`;
        if (!(alias in repository)) continue;
        const node = repository[alias] as Record<string, unknown> | null | undefined;
        const forgePR = node ? toForgePR(node) : null;
        result.set(prNumber, forgePR);

        if (forgePR) {
          const tooltip = prToTooltipData(forgePR);
          if (tooltip)
            writePRTooltip(cacheOwner(repo), repo.repo, forgePR.number, tooltip, requestedAt);
        }
      }
    }

    return result;
  });
}

/**
 * The `repository` of a references response that failed only because some of
 * its numbers name nothing. Each of those is a `NOT_FOUND` on its own alias,
 * one this chunk asked for and holding `null`, and the rest of the chunk's
 * data is still there; any other error leaves the whole chunk unanswered.
 */
function repositoryDespiteMissingNumbers(
  error: unknown,
  aliases: ReadonlySet<string>
): Record<string, unknown> | null {
  const cause = error instanceof Error ? error.cause : undefined;
  if (!cause || typeof cause !== "object") return null;
  const { errors, data } = cause as { errors?: unknown; data?: unknown };
  if (!Array.isArray(errors) || errors.length === 0) return null;
  if (!data || typeof data !== "object") return null;
  const repository = (data as Record<string, unknown>).repository;
  if (!repository || typeof repository !== "object") return null;
  const answered = repository as Record<string, unknown>;
  const onlyMissingNumbers = errors.every((entry) => {
    const { type, path } = (entry ?? {}) as { type?: unknown; path?: unknown };
    return (
      type === "NOT_FOUND" &&
      Array.isArray(path) &&
      path.length === 2 &&
      path[0] === "repository" &&
      typeof path[1] === "string" &&
      aliases.has(path[1]) &&
      answered[path[1]] === null
    );
  });
  return onlyMissingNumbers ? answered : null;
}

export async function findReferencesByNumbersImpl(
  repo: RepoRef,
  numbers: number[]
): Promise<Map<number, ForgeNumberReference | null>> {
  const result = new Map<number, ForgeNumberReference | null>();
  const unique = uniquePositiveIntegers(numbers);
  if (unique.length === 0) return result;

  for (let start = 0; start < unique.length; start += GRAPHQL_BATCH_CHUNK_SIZE) {
    // Per chunk: the response before this one may have spent the budget.
    if (rateLimitServiceForHost(repo.host).shouldBlockRequest("graphql").blocked) break;
    const chunk = unique.slice(start, start + GRAPHQL_BATCH_CHUNK_SIZE);
    const query = buildBatchReferencesQuery(repo.owner, repo.repo, chunk);
    if (!query) continue;

    let repository: Record<string, unknown> | null;
    try {
      const response = await runQuery(repo.host, query, {}, "BATCH_REFERENCES_QUERY");
      repository = (response?.repository as Record<string, unknown> | undefined) ?? null;
    } catch (error) {
      repository = repositoryDespiteMissingNumbers(error, new Set(chunk.map((n) => `r${n}`)));
    }
    if (!repository) continue;

    for (const number of chunk) {
      const alias = `r${number}`;
      if (!(alias in repository)) continue;
      const node = repository[alias];
      if (node === null) {
        result.set(number, null);
        continue;
      }
      const reference = toForgeNumberReference(node);
      if (reference) result.set(number, reference);
    }
  }

  return result;
}

export async function getCIStatusesImpl(
  repo: RepoRef,
  prNumbers: number[]
): Promise<Map<number, CIStatus | null>> {
  const unique = uniquePositiveIntegers(prNumbers);
  if (unique.length === 0) return new Map<number, CIStatus | null>();

  const inflightKey = buildNumberBatchInflightKey(repo, unique);
  return dedupe(getCIStatusesInflight, inflightKey, false, async () => {
    const result = new Map<number, CIStatus | null>();
    const missing: number[] = [];

    for (const prNumber of unique) {
      const cacheKey = `${cacheOwner(repo)}/${repo.repo}:${prNumber}`;
      const cached = getPRRequiredStatusForCurrentHead(cacheKey);
      if (cached) {
        result.set(prNumber, buildCIStatus(cached, null));
      } else {
        missing.push(prNumber);
      }
    }

    if (missing.length === 0) return result;

    const block = rateLimitServiceForHost(repo.host).shouldBlockRequest("graphql");
    if (block.blocked) return result;

    for (let start = 0; start < missing.length; start += GRAPHQL_BATCH_CHUNK_SIZE) {
      const chunk = missing.slice(start, start + GRAPHQL_BATCH_CHUNK_SIZE);
      const query = buildBatchRequiredChecksQuery(repo.owner, repo.repo, chunk);
      if (!query) continue;

      // Bypasses runQuery's response cache: `prRequiredStatusCache` is this
      // path's 60s cache, and a raw response kept under the same query text
      // would hand back the previous head's rollup after the parsed entry was
      // rejected as stale.
      let response: GraphQlQueryResponseData;
      try {
        response = await runQuery(repo.host, query, {}, "BATCH_REQUIRED_CHECKS_QUERY", true);
      } catch {
        // Omit this chunk so callers treat it as transient and retry later.
        continue;
      }

      const responseRecord = response as Record<string, unknown>;
      const fetched = parseBatchRequiredChecksResponse(responseRecord, chunk);
      for (const prNumber of chunk) {
        const alias = `pr_${prNumber}`;
        if (!(alias in responseRecord)) continue;
        const repoNode = responseRecord[alias] as { pullRequest?: unknown } | null | undefined;
        if (repoNode == null || repoNode.pullRequest == null) {
          result.set(prNumber, null);
          continue;
        }
        const entry = fetched.get(prNumber) ?? {
          ciStatus: undefined,
          ciSummary: undefined,
        };
        const cacheKey = `${cacheOwner(repo)}/${repo.repo}:${prNumber}`;
        prRequiredStatusCache.set(cacheKey, entry);
        // GitHub can still answer for the previous head seconds after a push.
        // Omitted rather than returned: per the batch contract that is a
        // transient miss, so the list keeps its coarse value and the host asks
        // again, instead of either treating an old verdict as current.
        if (!describesObservedPRHead(cacheKey, entry)) continue;
        result.set(prNumber, buildCIStatus(entry, null));
      }
    }

    return result;
  });
}

export async function getCIStatusImpl(repo: RepoRef, prNumber: number): Promise<CIStatus | null> {
  // Shares the 60s required-status cache with the legacy enrich path (same key
  // and {@link PRRequiredStatusEntry} value). This is the hottest forge path —
  // the worktree dashboard polls CI per open PR across every view — so the
  // cache + single-flight collapse the fan-out to one request per PR per 60s.
  const cacheKey = `${cacheOwner(repo)}/${repo.repo}:${prNumber}`;
  const cached = getPRRequiredStatusForCurrentHead(cacheKey);
  if (cached) return buildCIStatus(cached, null);

  return dedupe(getCIStatusInflight, cacheKey, false, async () => {
    const page = await fetchCIRollupPage(repo, prNumber, null);
    if (!page) return null;

    const { rollup } = page;
    const derived = deriveRequiredCIStatus(page.nodes, page.hasNextPage, rollup?.state ?? null);

    const entry: PRRequiredStatusEntry = {
      ciStatus: derived.ciStatus,
      ciSummary: derived.ciSummary,
      ...(page.headOid ? { headSha: page.headOid } : {}),
    };
    prRequiredStatusCache.set(cacheKey, entry);
    return buildCIStatus(entry, rollup ?? null);
  });
}

interface CIRollupPage {
  rollup: { state?: string } | undefined;
  /** Head commit the page was read from; `null` when the response omitted it. */
  headOid: string | null;
  nodes: RollupContextNode[] | null;
  hasNextPage: boolean;
  endCursor: string | null;
  /** `false` when the rollup exists but reported no `pageInfo` to prove completeness. */
  hasPageInfo: boolean;
}

/**
 * One page of the head commit's status-check rollup, or `null` when the PR
 * doesn't exist. Shared by the roll-up and per-check reads so both see the same
 * response shape from the same query.
 *
 * Never served from runQuery's response cache. `getChecks` must not be: a
 * cached first page reporting `hasNextPage: false` would let a since-added
 * 101st check vanish from a list that promises to be complete. `getCIStatus`
 * caches the parsed verdict in `prRequiredStatusCache` instead, where a push
 * can be seen to supersede it (#13399).
 */
async function fetchCIRollupPage(
  repo: RepoRef,
  prNumber: number,
  cursor: string | null,
  withIdentity = false
): Promise<CIRollupPage | null> {
  const variables: Record<string, unknown> = {
    owner: repo.owner,
    repo: repo.repo,
    number: prNumber,
    cursor,
  };
  if (withIdentity) variables.withIdentity = true;

  let response: GraphQlQueryResponseData;
  let recoveredFrom: unknown = null;
  try {
    response = await runQuery(repo.host, PR_CI_STATUS_QUERY, variables, "PR_CI_STATUS_QUERY", true);
  } catch (error) {
    const partial = withIdentity ? workflowRunOnlyPartialData(error) : null;
    if (!partial) throw error;
    response = partial;
    recoveredFrom = error;
  }

  const pr = (response?.repository as Record<string, unknown> | undefined)?.pullRequest as
    | Record<string, unknown>
    | null
    | undefined;
  // A recovered response is only trusted to have lost workflow names. If the
  // PR itself is missing from it, that is a failed read, not "no such PR".
  if (!pr) {
    if (recoveredFrom) throw recoveredFrom;
    return null;
  }

  const commits = pr.commits as
    | { nodes?: Array<{ commit?: { oid?: string; statusCheckRollup?: unknown } }> }
    | undefined;
  const commit = commits?.nodes?.[0]?.commit;
  const rollup = commit?.statusCheckRollup as
    | {
        state?: string;
        contexts?: {
          nodes?: RollupContextNode[];
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        };
      }
    | undefined;

  const pageInfo = rollup?.contexts?.pageInfo;
  const nodes = rollup?.contexts?.nodes;
  if (
    recoveredFrom &&
    (!rollup ||
      !Array.isArray(nodes) ||
      nodes.some((node) => !node || typeof node !== "object") ||
      typeof pageInfo?.hasNextPage !== "boolean")
  ) {
    throw recoveredFrom;
  }
  return {
    rollup,
    headOid: typeof commit?.oid === "string" && commit.oid ? commit.oid : null,
    nodes: Array.isArray(nodes) ? nodes : null,
    hasNextPage: pageInfo?.hasNextPage === true,
    endCursor: pageInfo?.endCursor ?? null,
    // Only a real boolean proves anything. A `pageInfo` that omits the flag says
    // nothing about whether more pages exist, and reading its absence as "no"
    // is how a list silently stops at 100.
    hasPageInfo: typeof pageInfo?.hasNextPage === "boolean",
  };
}

const ROLLUP_NODES_PATH: readonly (string | number)[] = [
  "repository",
  "pullRequest",
  "commits",
  "nodes",
  0,
  "commit",
  "statusCheckRollup",
  "contexts",
  "nodes",
];

/**
 * The partial data from a check read whose only errors are on
 * `checkSuite.workflowRun`, else `null`. That field needs Actions read access a
 * fine-grained or App token may not have, and GitHub then answers with every
 * other field intact and `workflowRun: null` beside an error per check run. The
 * list is still complete, so it is served without workflow names rather than
 * failing outright. Any other error, or one without a path that pins it under a
 * check's `workflowRun`, may have nulled something the list depends on, and
 * stays fatal. `checkSuite` itself is not accepted: it is non-null in GitHub's
 * schema, so an error there nulls the whole check node.
 */
function workflowRunOnlyPartialData(error: unknown): GraphQlQueryResponseData | null {
  const cause = (error as { cause?: unknown } | null)?.cause as
    | { errors?: unknown; data?: unknown }
    | null
    | undefined;
  if (!cause || typeof cause !== "object") return null;
  const { errors, data } = cause;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  if (!data || typeof data !== "object") return null;
  return errors.every(isWorkflowRunFieldError) ? (data as GraphQlQueryResponseData) : null;
}

function isWorkflowRunFieldError(entry: unknown): boolean {
  const path = (entry as { path?: unknown } | null)?.path;
  if (!Array.isArray(path)) return false;
  const base = ROLLUP_NODES_PATH.length;
  if (path.length <= base + 2) return false;
  for (let i = 0; i < base; i++) {
    if (path[i] !== ROLLUP_NODES_PATH[i]) return false;
  }
  return (
    Number.isInteger(path[base]) &&
    path[base + 1] === "checkSuite" &&
    path[base + 2] === "workflowRun"
  );
}

/**
 * Ceiling on rollup pages walked by one {@link getChecksImpl} call. At 100
 * contexts per page this is 1000 checks — far past any real PR, so it never
 * truncates legitimate data. It exists so a provider bug or a cursor that keeps
 * reporting `hasNextPage` cannot spin an unbounded request loop against a
 * rate-limited API.
 */
const MAX_CHECK_PAGES = 10;

/**
 * Per-check CI detail for one PR (#11786). Pages the rollup to the end and
 * returns every check, so a caller diagnosing a red PR sees which check failed
 * and where to read its log.
 *
 * Rejects rather than returning a short list whenever the traversal can't be
 * completed — a truncated answer to "which check failed?" is wrong, not partial.
 * `null` is reserved for a PR that doesn't exist; a PR with no checks yields an
 * empty array.
 */
export async function getChecksImpl(
  repo: RepoRef,
  prNumber: number
): Promise<{ checks: CheckRun[] } | null> {
  const inflightKey = `${cacheOwner(repo)}/${repo.repo}:${prNumber}`;
  return dedupe(getChecksInflight, inflightKey, false, async () => {
    const incomplete = (why: string): Error =>
      new Error(`Could not read all checks for PR #${prNumber}: ${why}`);

    const checks: CheckRun[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let headOid: string | null = null;

    for (let page = 0; page < MAX_CHECK_PAGES; page++) {
      const result: CIRollupPage | null = await fetchCIRollupPage(repo, prNumber, cursor, true);
      // Only the first page distinguishes "no such PR"; a later page losing the
      // PR means it moved under us, which is a failed traversal, not absence.
      if (!result) {
        if (page === 0) return null;
        throw incomplete("the pull request disappeared mid-read");
      }

      // Every page re-resolves `commits(last: 1)`, so a push between pages would
      // otherwise splice two commits' checks into one list — dropping the new
      // head's failures while presenting the result as complete.
      if (page === 0) {
        headOid = result.headOid;
      } else if (result.headOid === null || result.headOid !== headOid) {
        throw incomplete("the pull request was updated mid-read");
      }

      if (!result.rollup) {
        // No rollup at all: on the first page that is a PR with no checks; later
        // it means the data moved under us, which is not an empty result.
        if (page === 0) return { checks: [] };
        throw incomplete("its checks went away mid-read");
      }

      // A rollup that reports no node list at all isn't an empty page — it is a
      // page we can't read, and treating it as empty drops whatever it held.
      if (!result.nodes) throw incomplete("the provider returned no check list");

      for (const node of result.nodes) {
        const check = mapRollupContextToCheckRun(node);
        // A node we cannot even name is a check we would be omitting silently —
        // "no such check" instead of "a check I can't describe". Fail loudly.
        if (!check) throw incomplete("the provider returned an unreadable check");
        checks.push(check);
      }

      // Without pageInfo there is no evidence this page is the last one, and
      // assuming it is truncates at 100 without saying so.
      if (!result.hasPageInfo) throw incomplete("the provider reported no pagination info");
      if (!result.hasNextPage) return { checks };

      // Another page is coming, so from here on the head has to be verifiable.
      if (headOid === null) throw incomplete("the provider reported no head commit to pin");

      // A next page we can't address, or a cursor that repeats, would loop or
      // silently drop the remainder. Fail instead of returning a partial list.
      const next = result.endCursor?.trim();
      if (!next || seenCursors.has(next)) throw incomplete("pagination stalled");
      seenCursors.add(next);
      cursor = next;
    }

    throw incomplete(`more than ${MAX_CHECK_PAGES * 100} checks`);
  });
}

/**
 * Map a deployment connection's nodes, rejecting rather than dropping one it
 * can't read: the deployment left out could be the one that is live.
 */
function readDeploymentNodes(
  connection: unknown,
  incomplete: (why: string) => Error
): Deployment[] {
  const nodes = (connection as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) throw incomplete("the provider returned no deployment list");
  return nodes.map((node) => {
    const deployment = mapGitHubDeployment(node);
    if (!deployment) throw incomplete("the provider returned an unreadable deployment");
    return deployment;
  });
}

/**
 * Whether a deployment found on a commit belongs to the branch or PR it was
 * read for. One recorded against the bare commit (Vercel, Cloudflare Pages)
 * does; one GitHub recorded against a different branch or a tag at the same
 * commit — main's production rollout on a branch just cut from main — doesn't.
 * `branch` is null for a fork PR's head: its branch lives in the fork, so a
 * same-named branch in this repository is a different branch.
 */
function isRecordedFor(deployment: Deployment, branch: string | null, prNumber?: number): boolean {
  const { ref } = deployment;
  if (ref === undefined) return true;
  if (branch !== null && ref === `refs/heads/${branch}`) return true;
  return prNumber !== undefined && ref.startsWith(`refs/pull/${prNumber}/`);
}

/** Newest deployment first; a stable sort keeps the response order on a tie. */
function newestFirst(deployments: Iterable<Deployment>): Deployment[] {
  return [...deployments].sort((a, b) => b.createdAt - a.createdAt);
}

async function readBranchDeployments(
  repo: RepoRef,
  branch: string
): Promise<{ deployments: Deployment[] } | null> {
  const incomplete = (why: string): Error =>
    new Error(`Could not read the branch's deployments: ${why}`);
  const response = await runQuery(
    repo.host,
    BRANCH_DEPLOYMENTS_QUERY,
    { owner: repo.owner, repo: repo.repo, qualifiedName: `refs/heads/${branch}` },
    "BRANCH_DEPLOYMENTS_QUERY",
    true
  );
  const repository = response?.repository as Record<string, unknown> | null | undefined;
  if (!repository) throw incomplete("the provider returned no repository");
  // A branch the remote doesn't have (never pushed, or deleted) resolves to null.
  if (repository.ref === null) return null;
  const target = (repository.ref as { target?: { deployments?: unknown } } | undefined)?.target;
  const deployments = readDeploymentNodes(target?.deployments, incomplete).filter((d) =>
    isRecordedFor(d, branch)
  );
  return { deployments: newestFirst(deployments) };
}

async function readPRDeployments(
  repo: RepoRef,
  prNumber: number
): Promise<{ deployments: Deployment[] } | null> {
  const incomplete = (why: string): Error =>
    new Error(`Could not read deployments for PR #${prNumber}: ${why}`);
  let response: GraphQlQueryResponseData;
  try {
    response = await runQuery(
      repo.host,
      PR_DEPLOYMENTS_QUERY,
      { owner: repo.owner, repo: repo.repo, number: prNumber },
      "PR_DEPLOYMENTS_QUERY",
      true
    );
  } catch (error) {
    // A missing PR is a NOT_FOUND error at `repository.pullRequest`; any other
    // error (no repository, no access, transport) is a failed read.
    if (repositoryDespiteMissingNumbers(error, new Set(["pullRequest"]))) return null;
    throw error;
  }
  const repository = response?.repository as Record<string, unknown> | null | undefined;
  if (!repository) throw incomplete("the provider returned no repository");
  if (repository.pullRequest === null) return null;
  const pr = repository.pullRequest as
    | {
        headRefName?: unknown;
        isCrossRepository?: unknown;
        commits?: { nodes?: unknown };
        timelineItems?: { nodes?: unknown };
      }
    | undefined;
  if (!pr || typeof pr.headRefName !== "string" || typeof pr.isCrossRepository !== "boolean") {
    throw incomplete("the provider returned no head branch");
  }
  const headBranch = pr.isCrossRepository ? null : pr.headRefName;

  // An empty commit list is a PR with nothing on its head yet; a missing one is
  // a response we can't read, and skipping it would drop the head's deployments.
  const commits = pr.commits?.nodes;
  if (!Array.isArray(commits)) throw incomplete("the provider returned no head commit list");
  const byId = new Map<string, Deployment>();
  if (commits.length > 0) {
    const headCommit = (commits[0] as { commit?: { deployments?: unknown } } | null)?.commit;
    if (!headCommit) throw incomplete("the provider returned an unreadable head commit");
    for (const deployment of readDeploymentNodes(headCommit.deployments, incomplete)) {
      if (isRecordedFor(deployment, headBranch, prNumber)) byId.set(deployment.id, deployment);
    }
  }
  // GitHub ties a deployed event to this PR itself, which is what reaches a
  // merge-ref rollout and earlier pushes' previews, so these need no ref check.
  const events = pr.timelineItems?.nodes;
  if (!Array.isArray(events)) throw incomplete("the provider returned no deployment timeline");
  const timeline = readDeploymentNodes(
    { nodes: events.map((event) => (event as { deployment?: unknown } | null)?.deployment) },
    incomplete
  );
  for (const deployment of timeline) byId.set(deployment.id, deployment);
  return { deployments: newestFirst(byId.values()) };
}

/**
 * Where a branch or pull request is deployed, from GitHub's deployment records
 * (#17248). A branch is read at its tip commit, so its earlier commits'
 * deployments are reached only through its PR, whose deployed events GitHub
 * keeps; a deployment recorded against the bare commit is reported for every
 * branch at that commit. Each source is its newest `DEPLOYMENTS_PER_SOURCE`.
 *
 * One GraphQL request per call, never served from or written to the response
 * cache, so a launcher reopened mid-rollout sees the rollout move. Concurrent
 * identical reads share one request; the key carries the token version so a
 * credential switch never answers from the previous account.
 */
export async function getDeploymentsImpl(
  repo: RepoRef,
  target: DeploymentTarget
): Promise<{ deployments: Deployment[] } | null> {
  const key = JSON.stringify([
    GitHubAuth.getTokenVersion(repo.host),
    repo.host,
    repo.owner,
    repo.repo,
    target.kind,
    target.kind === "branch" ? target.branch : target.prNumber,
  ]);
  return dedupe(getDeploymentsInflight, key, false, () =>
    target.kind === "branch"
      ? readBranchDeployments(repo, target.branch)
      : readPRDeployments(repo, target.prNumber)
  );
}

export async function probeOpenPRListImpl(
  repo: RepoRef,
  tracked: PRSnapshot[]
): Promise<PRListProbeResult> {
  const token = GitHubAuth.getToken(repo.host);
  // No token → the conditional GET can't be made; let the caller revalidate
  // through its normal (also token-gated) path rather than claim "unchanged".
  if (!token) return { kind: "fallback" };
  const result = await probeOpenPRList(repo, token, tracked);
  if (result.kind === "changed") {
    for (const snap of result.changed) {
      recordObservedPRHead(`${cacheOwner(repo)}/${repo.repo}:${snap.number}`, snap.headSha);
    }
  }
  return result;
}

export async function getRepoMetadataImpl(repo: RepoRef): Promise<RepoMetadata> {
  const response = await runQuery(
    repo.host,
    REPO_METADATA_QUERY,
    {
      owner: repo.owner,
      repo: repo.repo,
    },
    "REPO_METADATA_QUERY"
  );

  const repository = (response?.repository as Record<string, unknown> | undefined) ?? {};
  const defaultBranch =
    ((repository.defaultBranchRef as { name?: unknown } | null | undefined)?.name as
      | string
      | undefined) ?? "main";
  const license =
    ((repository.licenseInfo as { name?: unknown } | null | undefined)?.name as string | null) ??
    null;
  const topicNodes = ((
    repository.repositoryTopics as { nodes?: Array<{ topic?: { name?: unknown } }> } | undefined
  )?.nodes ?? []) as Array<{ topic?: { name?: unknown } }>;
  const topics = topicNodes
    .map((n) => (typeof n.topic?.name === "string" ? n.topic.name : null))
    .filter((s): s is string => s !== null);

  const mergeSettings = toRepoMergeSettings(repository);
  return {
    defaultBranch,
    isPrivate: repository.isPrivate === true,
    isFork: repository.isFork === true,
    isArchived: repository.isArchived === true,
    description: (repository.description as string | null | undefined) ?? null,
    license,
    topics,
    ...(mergeSettings ? { mergeSettings } : {}),
    rawData: repository,
  };
}

/**
 * The repository's merge flags → {@link RepoMergeSettings}. `undefined` when
 * the response carried none of them, so an older cached shape can't read as
 * "nothing allowed".
 */
function toRepoMergeSettings(repository: Record<string, unknown>): RepoMergeSettings | undefined {
  if (typeof repository.autoMergeAllowed !== "boolean") return undefined;
  const allowedMethods: PRMergeMethod[] = [];
  if (repository.mergeCommitAllowed === true) allowedMethods.push("merge");
  if (repository.squashMergeAllowed === true) allowedMethods.push("squash");
  if (repository.rebaseMergeAllowed === true) allowedMethods.push("rebase");
  const viewerDefaultMethod = mapMergeMethod(repository.viewerDefaultMergeMethod);
  return {
    allowedMethods,
    ...(viewerDefaultMethod ? { viewerDefaultMethod } : {}),
    autoMergeAllowed: repository.autoMergeAllowed,
  };
}

export async function getReviewThreadsImpl(
  repo: RepoRef,
  prNumber: number
): Promise<ReviewThread[]> {
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;
  let pageCount = 0;
  while (true) {
    const response = await runQuery(
      repo.host,
      GET_PR_REVIEW_THREADS_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        number: prNumber,
        cursor,
      },
      "GET_PR_REVIEW_THREADS_QUERY"
    );
    const reviewThreads = (
      (response?.repository as Record<string, unknown> | undefined)?.pullRequest as
        | {
            reviewThreads?: {
              nodes?: unknown[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            };
          }
        | undefined
    )?.reviewThreads;
    const nodes = (reviewThreads?.nodes ?? []) as Array<Record<string, unknown>>;
    for (const n of nodes) {
      if (!n) continue;
      const id = `${repo.owner}/${repo.repo}#${prNumber}:${threads.length}`;
      threads.push({ id, rawData: n });
    }
    pageCount++;
    if (pageCount >= MAX_REVIEW_THREAD_PAGES) {
      break;
    }
    if (reviewThreads?.pageInfo?.hasNextPage && reviewThreads.pageInfo.endCursor) {
      cursor = reviewThreads.pageInfo.endCursor;
      continue;
    }
    break;
  }
  return threads;
}

/** GitHub caps a GraphQL connection's `first:` at 100. */
const MAX_ISSUE_COMMENTS_PER_PAGE = 100;
const DEFAULT_ISSUE_COMMENTS_PER_PAGE = 20;

/**
 * Clamp a caller-supplied page size into GitHub's `first:` window. The IPC
 * boundary types `opts` loosely and only the MCP action validates it, so a
 * direct renderer call can land here with `NaN`/`Infinity` — which would sail
 * through a bare `Math.trunc` clamp and reach GraphQL as an invalid `Int!`.
 */
function clampCommentsPerPage(perPage: number | undefined): number {
  if (typeof perPage !== "number" || !Number.isFinite(perPage)) {
    return DEFAULT_ISSUE_COMMENTS_PER_PAGE;
  }
  return Math.min(Math.max(Math.trunc(perPage), 1), MAX_ISSUE_COMMENTS_PER_PAGE);
}

/**
 * Paged read of an issue's comment thread (#11545) — the read half of
 * `addIssueComment`.
 *
 * Deliberately bypasses `runQuery`'s 60-second raw-response cache: the calling
 * agent has often just posted into this very thread, or is polling for a human
 * reply, so a minute of staleness reads as "nobody answered" and defeats the
 * point. The call-site `dedupe` below still collapses concurrent identical
 * reads, so bypassing costs nothing under fan-out.
 *
 * The dedupe key carries the auth token version and the issue's comment epoch
 * so coalescing can't span a credential switch (joining a request made with
 * someone else's token) or a write (a read issued after `addIssueComment`
 * joining one issued before it, and so missing the comment just posted).
 *
 * Order is GitHub's own: oldest-first. `opts.sort`/`opts.direction` are
 * advisory and ignored — neither GitHub API honors them on a comment thread
 * (see {@link IssueCommentCapability}), so accepting them would be a lie.
 */
export async function listIssueCommentsImpl(
  repo: RepoRef,
  issueNumber: number,
  opts: ListOptions
): Promise<Page<IssueComment>> {
  const bypass = opts.bypassCache === true;
  const limit = clampCommentsPerPage(opts.perPage);
  // A blank cursor is not the first page under a different name — treating it
  // as `null` keeps it from colliding with the real first page's dedupe slot.
  const cursor = opts.cursor?.trim() ? opts.cursor : null;
  const dedupeKey = JSON.stringify([
    GitHubAuth.getTokenVersion(repo.host),
    cacheOwner(repo),
    repo.repo,
    issueNumber,
    getIssueCommentsEpoch(cacheOwner(repo), repo.repo),
    cursor,
    limit,
  ]);

  return dedupe(listIssueCommentsInflight, dedupeKey, bypass, async () => {
    const response = await runQuery(
      repo.host,
      LIST_ISSUE_COMMENTS_QUERY,
      { owner: repo.owner, repo: repo.repo, number: issueNumber, cursor, limit },
      "LIST_ISSUE_COMMENTS_QUERY",
      true
    );

    const issue = (response?.repository as Record<string, unknown> | undefined)?.issue as
      | {
          comments?: {
            nodes?: unknown[];
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            totalCount?: number;
          };
        }
      | null
      | undefined;

    // An empty page must mean "nobody has commented", never "no such issue" —
    // an agent checking for a reply would read the latter as the former.
    if (!issue) {
      throw new Error(`Issue #${issueNumber} not found in ${repo.owner}/${repo.repo}`);
    }

    const comments = issue.comments;
    const nodes = (comments?.nodes ?? []) as Array<Record<string, unknown>>;
    const endCursor = comments?.pageInfo?.endCursor ?? null;
    // Relay connections keep returning the last edge's cursor after the final
    // page, but `Page.nextCursor` is contractually null once nothing follows —
    // and a cursor with no page behind it makes a caller fetch one more time.
    // A `hasNextPage` with no cursor to follow is likewise not "more".
    const hasMore = (comments?.pageInfo?.hasNextPage ?? false) && endCursor !== null;
    return {
      items: nodes.filter(Boolean).map(toForgeIssueComment),
      nextCursor: hasMore ? endCursor : null,
      hasMore,
      ...(typeof comments?.totalCount === "number" ? { totalCount: comments.totalCount } : {}),
    };
  });
}

export function getRateLimitImpl(): Promise<RateLimitInfo> {
  const state = gitHubRateLimitService.getState();
  if (!state.blocked) {
    return Promise.resolve({
      limit: null,
      remaining: null,
      resetAt: null,
      throttleMultiplier: state.throttleMultiplier ?? 1,
    });
  }
  return Promise.resolve({
    limit: null,
    remaining: 0,
    resetAt: state.resetAt ?? null,
    ...(state.kind === "secondary" ? { secondaryThrottled: true } : {}),
    throttleMultiplier: state.throttleMultiplier ?? 1,
  });
}

/**
 * Extracts a `GH###` code (e.g. `GH006`, `GH013`) from raw push stderr — these
 * are GitHub's stable, googleable identifiers for protected-branch and ruleset
 * rejections. Returns `null` when no recognized code is present so the banner
 * falls back to its generic state.
 */
export function classifyPushErrorImpl(stderr: string): PushErrorClassification | null {
  const match = /\bGH\d{3,}\b/.exec(stderr);
  return match ? { code: match[0] } : null;
}

export async function findIssuesByNumbersImpl(
  repo: RepoRef,
  issueNumbers: number[]
): Promise<Map<number, Issue | null>> {
  const items = await getIssuesByNumbersForContext(
    { host: repo.host, owner: repo.owner, repo: repo.repo },
    issueNumbers
  );
  const result = new Map<number, Issue | null>();
  for (const num of issueNumbers) {
    result.set(num, null);
  }
  // The core's results align with its positive-integer-filtered input order;
  // replay the same filter to pair numbers with items.
  const valid = issueNumbers.filter((n) => typeof n === "number" && Number.isInteger(n) && n > 0);
  valid.forEach((num, i) => {
    const item = items[i];
    result.set(num, item ? gitHubIssueToForgeIssue(item) : null);
  });
  return result;
}
