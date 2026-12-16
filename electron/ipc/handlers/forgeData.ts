import fs from "fs/promises";
import path from "path";
import { CHANNELS } from "../channels.js";
import { broadcastToRenderer, checkRateLimit, typedHandle } from "../utils.js";
import { defineIpcNamespace, op } from "../define.js";
import {
  getIssueForLink,
  hasIssueOverrideForCwd,
  issueToTooltipData,
  readIssueLinkTarget,
  resolveForCwd,
  resolveIssueLinkForCwd,
  resolveIssueOverrideForCwd,
  stampIssuePageProvider,
  stampIssueProvider,
  type ResolvedForgeContext,
} from "./forgeResolution.js";
import {
  auditForgeCall,
  summarizeForgeArgs,
} from "../../services/forge/forgeAuditService.js";
import {
  forgeProviderRunsElsewhere,
  getForgeProviderBaseImpl,
} from "../../services/forgeProviderRegistry.js";
import { getCommitCount } from "../../utils/git.js";
import { logWarn } from "../../utils/logger.js";
import { AppError } from "../../utils/errorTypes.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import { sanitizeErrorMessage } from "../transportSafeError.js";
import { normalizeProviderId } from "../../../shared/utils/forgeProviderIds.js";
import type {
  CheckRun,
  CIStatus,
  Deployment,
  DeploymentTarget,
  ForgeNumberReference,
  ForgeReferenceLookupResult,
  ForgeRepoCounts,
  ForgeTokenHealthState,
  Issue,
  IssueComment,
  IssueTooltipData,
  ListOptions,
  Page,
  PR,
  PRLookupResult,
  PRTooltipData,
  RateLimitDetails,
  RepoRef,
  ReviewThread,
} from "../../../shared/types/forge.js";
import type {
  ForgeCheckRun,
  ForgeCIStatusSummary,
  ForgeDeployment,
  ForgeFirstPageCachePayload,
  ForgeProjectHealthPayload,
  ForgeRepoCountsUpdatedPayload,
  ForgeRepositoryStats,
  ForgeRepoStatsAndPagePayload,
  IssueLinkTarget,
} from "../../../shared/types/ipc/forge.js";

/**
 * Provider-agnostic forge *data* handlers (list/get queries). The sibling
 * `forge.ts` owns side-effectful actions (open in browser, assign);
 * `forgeSettings.ts` owns config CRUD. Splitting queries out keeps the read
 * surface from tangling with the action surface. Every handler opens with a
 * `checkRateLimit` guard whose budget matches the `github.*` channel it
 * replaced (#9956).
 *
 * Every handler resolves `cwd → ForgeProviderImpl` via {@link resolveForCwd}
 * and delegates to the normalized contract — the renderer never sees
 * GitHub-shaped data through this path. Handlers throw on resolution or
 * provider failure; the IPC envelope serializes the error (see #3769).
 */

function requirePositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function requireCwd(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Invalid working directory");
  }
  return value;
}

/**
 * The project store is imported lazily: its module-scope singleton reads
 * `app.getPath()` on construction, so a static import here would drag Electron
 * into every consumer of this module (and every test that mocks only the pieces
 * of `electron` it actually uses).
 */
type ProjectStoreModule = typeof import("../../services/ProjectStore.js");
const loadProjectStore = (): Promise<ProjectStoreModule> =>
  import("../../services/ProjectStore.js");

/**
 * Read the local commit count, falling back to the project's last-known value
 * and finally to zero (issue #11078).
 *
 * `reliable` marks whether git actually answered. A failed lookup must never be
 * persisted: it is indistinguishable from an empty repository at the column
 * level, so writing its fallback would silently overwrite a good count with a
 * zero and make the commit pill shift on the next switch-back — the exact bug
 * this is here to fix. The fallback still feeds the *returned* stats so the
 * toolbar keeps rendering a number through a transient git failure.
 */
async function readCommitCount(
  cwd: string,
): Promise<{ count: number; reliable: boolean }> {
  try {
    return { count: await getCommitCount(cwd), reliable: true };
  } catch {
    try {
      const { projectStore } = await loadProjectStore();
      const project = await projectStore.getProjectByPath(cwd);
      return {
        count: project?.lastKnownStats?.commitCount ?? 0,
        reliable: false,
      };
    } catch {
      return { count: 0, reliable: false };
    }
  }
}

/**
 * Persist the counts behind a poll so the next switch-back seeds the toolbar
 * from real numbers (issue #11078). Best-effort: a persistence failure must
 * never turn a successful forge poll into a renderer-visible error.
 *
 * Omitting `forge` preserves the stored issue/PR counts — see
 * `ProjectStore.saveRepoStats` for why the commit-only path must not null them
 * out.
 */
async function persistRepoStats(
  cwd: string,
  update: Parameters<ProjectStoreModule["projectStore"]["saveRepoStats"]>[1],
): Promise<void> {
  try {
    const { projectStore } = await loadProjectStore();
    projectStore.saveRepoStats(cwd, update);
  } catch (error) {
    logWarn("[forgeData] Failed to persist repository stats", {
      cwd,
      error: formatErrorMessage(error, "unknown"),
    });
  }
}

/**
 * The open-issue count from a project's issues override (#13700), or
 * `undefined` when none is set and the code provider's snapshot already
 * carries the right count. An override that can't answer yields a `null`
 * count — unknown, never the code forge's count, which would be another
 * tracker's number under this provider's pill. `clean` is false for anything
 * short of a fresh observation (a failure, or a stale, errored or disk-served
 * answer), and gates persisting and broadcasting the blend exactly as the code
 * snapshot's own freshness gates them. `error` carries the issues provider's
 * own failure, kept apart from the code forge's, so the issues pill can name
 * the tracker whose credentials need attention.
 */
async function readIssueOverrideCount(
  cwd: string,
  mainWorktreePath: string | undefined,
  bypassCache: boolean,
): Promise<
  | {
      count: number | null;
      clean: boolean;
      issuesUrl?: string;
      /** When the issues provider last read this count, not when it was served. */
      refreshedAt?: number;
      error?: string;
    }
  | undefined
> {
  let context: Awaited<ReturnType<typeof resolveIssueOverrideForCwd>>;
  try {
    context = await resolveIssueOverrideForCwd(cwd, mainWorktreePath);
  } catch (error) {
    return {
      count: null,
      clean: false,
      error: formatErrorMessage(error, "Issues unavailable"),
    };
  }
  if (!context) return undefined;
  const { impl, repoRef } = context;
  let issuesUrl: string | undefined;
  try {
    issuesUrl = impl.buildIssuesUrl(repoRef);
  } catch {
    issuesUrl = undefined;
  }
  try {
    if (impl.repoStats) {
      const snapshot = await impl.repoStats.getRepoStats(repoRef, {
        bypassCache,
      });
      const refreshedAt =
        snapshot.counts.issueCountRefreshedAt ?? snapshot.counts.lastUpdated;
      return {
        count: snapshot.counts.issueCount,
        clean:
          !snapshot.counts.stale &&
          !snapshot.counts.error &&
          snapshot.source !== "disk",
        issuesUrl,
        ...(refreshedAt !== undefined ? { refreshedAt } : {}),
        ...(snapshot.counts.error ? { error: snapshot.counts.error } : {}),
      };
    }
    // A page without a total can't be counted from its length — that's the
    // page size, not the open-issue count.
    const page = await impl.listIssues(repoRef, {
      state: "open",
      perPage: 1,
      bypassCache,
    });
    return page.totalCount === undefined
      ? { count: null, clean: false, issuesUrl }
      : {
          count: page.totalCount,
          clean: true,
          issuesUrl,
          refreshedAt: Date.now(),
        };
  } catch (error) {
    return {
      count: null,
      clean: false,
      issuesUrl,
      error: formatErrorMessage(error, "Issues unavailable"),
    };
  }
}

/** Blend provider-reported forge counts with the host-computed commit count. */
function buildForgeRepositoryStats(
  commitCount: number,
  counts: ForgeRepoCounts,
): ForgeRepositoryStats {
  return {
    commitCount,
    issueCount: counts.issueCount,
    prCount: counts.prCount,
    loading: false,
    error: counts.error,
    stale: counts.stale,
    lastUpdated: counts.lastUpdated,
    issueCountRefreshedAt: counts.issueCountRefreshedAt,
    prCountRefreshedAt: counts.prCountRefreshedAt,
    rateLimitResetAt: counts.rateLimitResetAt,
    rateLimitKind: counts.rateLimitKind,
    nextPollIntervalMs: counts.nextPollIntervalMs,
  };
}

/**
 * Forge-neutral port of the GitHub plugin's `buildEmptyProjectHealthData` —
 * the "no signal" payload the project pulse card renders when health can't
 * be fetched. Local copy so this handler never imports plugin code.
 */
function buildEmptyForgeProjectHealth(
  opts: { error?: string; hasRemote?: boolean } = {},
): ForgeProjectHealthPayload {
  return {
    ciStatus: "none",
    issueCount: 0,
    prCount: 0,
    latestRelease: null,
    securityAlerts: { visible: false, count: 0 },
    mergeVelocity: { mergedCounts: { 60: 0, 120: 0, 180: 0 } },
    repoUrl: "",
    hasRemote: opts.hasRemote ?? false,
    loading: false,
    error: opts.error,
  };
}

/**
 * Whether a provider health error means "this repository has no forge
 * remote" (legacy check: `error !== "Not a GitHub repository"`). Matched as
 * a pattern so non-GitHub providers reporting e.g. "Not a GitLab repository"
 * get the same `hasRemote: false` treatment.
 */
function isNotForgeRepoError(error: string | undefined): boolean {
  return (
    typeof error === "string" && /^not a \S+ repository$/i.test(error.trim())
  );
}

// Brief in-flight collapse window after a read resolves. These handlers are
// point lookups that can't be batched but get hammered by concurrent renderer
// callers (e.g. several panels mounting against the same cwd). 150ms mirrors
// the WorkspaceClient singleflight TTL (#4832): long enough to collapse a
// mount burst, short enough never to serve stale read data.
const SINGLE_FLIGHT_TTL_MS = 150;

/**
 * Closure-scoped single-flight coalescer. Concurrent callers with the same key
 * share one in-flight promise; a key keeps collapsing for `retainMs` (default
 * {@link SINGLE_FLIGHT_TTL_MS}) after it resolves, and is evicted immediately on
 * rejection so the next caller retries. The map is per-`registerForgeDataHandlers`
 * call so it never leaks across project teardown.
 */
function createSingleFlight(retainMs = SINGLE_FLIGHT_TTL_MS) {
  const inflight = new Map<string, Promise<unknown>>();
  return function singleFlight<T>(
    key: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const existing = inflight.get(key);
    if (existing) return existing as Promise<T>;

    const promise = run();
    inflight.set(key, promise);
    promise.then(
      () => {
        if (retainMs <= 0) {
          if (inflight.get(key) === promise) inflight.delete(key);
          return;
        }
        setTimeout(() => {
          if (inflight.get(key) === promise) inflight.delete(key);
        }, retainMs);
      },
      () => {
        if (inflight.get(key) === promise) inflight.delete(key);
      },
    );
    return promise;
  };
}

/**
 * Deterministic key for a {@link ListOptions} value. Built from explicit fields
 * in a fixed order rather than `JSON.stringify`, whose output depends on
 * property insertion order and would split otherwise-identical queries into
 * separate in-flight slots.
 */
function listOptionsKey(opts: ListOptions): string {
  // JSON-encode a fixed-order tuple so each field is unambiguously delimited:
  // a string separator would let a `|` inside a value (or `["a,b"]` vs
  // `["a","b"]` labels) collide two distinct queries into one in-flight slot.
  return JSON.stringify([
    opts.state ?? null,
    opts.cursor ?? null,
    opts.perPage ?? null,
    opts.labels ?? null,
    opts.assignee ?? null,
    opts.sort ?? null,
    opts.direction ?? null,
    opts.search ?? null,
    // `bypassCache` is part of the identity, not a modifier of it: a bypassing
    // caller joined onto a concurrent cache-first flight would be handed that
    // caller's payload and never reach the provider, silently defeating the
    // only escape from a warm list cache. Normalized to `false` so an omitted
    // flag and an explicit `false` share one slot and still collapse.
    opts.bypassCache ?? false,
  ]);
}

export function registerForgeDataHandlers(): () => void {
  const cleanups: Array<() => void> = [];
  const coalesce = createSingleFlight();

  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_LIST_ISSUES,
      async (payload: { cwd: string; opts?: ListOptions }) => {
        checkRateLimit(CHANNELS.FORGE_LIST_ISSUES, 10, 10_000);
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        const opts = payload.opts ?? {};
        return coalesce(
          `${cwd}::listIssues::${listOptionsKey(opts)}`,
          async () => {
            const context = await resolveForCwd(cwd, "issues");
            const { impl, repoRef, namespaceId } = context;
            return auditForgeCall(
              {
                providerId: namespaceId,
                methodName: "listIssues",
                repoOwner: repoRef.owner,
                repoName: repoRef.repo,
                argsSummary: summarizeForgeArgs("listIssues", opts),
              },
              async () =>
                stampIssuePageProvider(
                  context,
                  await impl.listIssues(repoRef, opts),
                ),
            );
          },
        );
      },
    ),
  );

  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_LIST_PRS,
      async (payload: { cwd: string; opts?: ListOptions }) => {
        checkRateLimit(CHANNELS.FORGE_LIST_PRS, 10, 10_000);
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        const opts = payload.opts ?? {};
        return coalesce(
          `${cwd}::listPRs::${listOptionsKey(opts)}`,
          async () => {
            const { impl, repoRef, namespaceId } = await resolveForCwd(cwd);
            return auditForgeCall(
              {
                providerId: namespaceId,
                methodName: "listPRs",
                repoOwner: repoRef.owner,
                repoName: repoRef.repo,
                argsSummary: summarizeForgeArgs("listPRs", opts),
              },
              () => impl.listPRs(repoRef, opts),
            );
          },
        );
      },
    ),
  );

  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_GET_ISSUE,
      async (payload: { cwd: string; issueNumber: number }) => {
        checkRateLimit(CHANNELS.FORGE_GET_ISSUE, 25, 10_000);
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        const issueNumber = requirePositiveInt(
          payload.issueNumber,
          "issue number",
        );
        return coalesce(`${cwd}::getIssue::${issueNumber}`, async () => {
          const context = await resolveForCwd(cwd, "issues");
          const { impl, repoRef, namespaceId } = context;
          return auditForgeCall(
            {
              providerId: namespaceId,
              methodName: "getIssue",
              repoOwner: repoRef.owner,
              repoName: repoRef.repo,
              argsSummary: summarizeForgeArgs("getIssue", issueNumber),
            },
            async () =>
              stampIssueProvider(
                context,
                await impl.getIssue(repoRef, issueNumber),
              ),
            (value) => (value === null ? "not-found" : "success"),
          );
        });
      },
    ),
  );

  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_GET_PR,
      async (payload: { cwd: string; prNumber: number; fresh?: boolean }) => {
        checkRateLimit(CHANNELS.FORGE_GET_PR, 25, 10_000);
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        const prNumber = requirePositiveInt(payload.prNumber, "PR number");
        const fresh = payload.fresh === true;
        const read = async () => {
          const { impl, repoRef, namespaceId } = await resolveForCwd(cwd);
          return auditForgeCall(
            {
              providerId: namespaceId,
              methodName: "getPR",
              repoOwner: repoRef.owner,
              repoName: repoRef.repo,
              argsSummary: summarizeForgeArgs("getPR", prNumber),
            },
            () =>
              fresh
                ? impl.getPR(repoRef, prNumber, { fresh: true })
                : impl.getPR(repoRef, prNumber),
            (value) => (value === null ? "not-found" : "success"),
          );
        };
        // A fresh read joins nothing: an earlier caller's answer, even one
        // still retained, may predate the write this caller is about to make.
        return fresh ? read() : coalesce(`${cwd}::getPR::${prNumber}`, read);
      },
    ),
  );

  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_GET_REPO_METADATA,
      async (payload: { cwd: string }) => {
        checkRateLimit(CHANNELS.FORGE_GET_REPO_METADATA, 10, 10_000);
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        const { impl, repoRef, namespaceId, providerName } =
          await resolveForCwd(cwd);
        return auditForgeCall(
          {
            providerId: namespaceId,
            methodName: "getRepoMetadata",
            repoOwner: repoRef.owner,
            repoName: repoRef.repo,
          },
          async () => ({
            ...(await impl.getRepoMetadata(repoRef)),
            autoMergeSupported: Boolean(impl.autoMerge),
            // Host-owned and written last: the name comes from the contribution
            // that answered, never from the provider's own payload.
            providerName,
          }),
        );
      },
    ),
  );

  // Read probe — no audit envelope. Mirrors `getRateLimit` (a probe, not a
  // mutation): the audit ring should record meaningful lookups, not the
  // renderer's identity probe fired on every worktree dialog open. The
  // `ForgeProviderMethodName` union still carries the name so the
  // `summarizeForgeArgs` switch stays exhaustive.
  cleanups.push(
    typedHandle(
      CHANNELS.FORGE_GET_CURRENT_USER,
      async (payload: { cwd: string }) => {
        if (!payload || typeof payload !== "object") {
          throw new Error("Invalid payload");
        }
        const cwd = requireCwd(payload.cwd);
        // The viewer this answers for is the one "Assign to me" then assigns, so
        // it must be the issues provider's account, not the code forge's.
        const { impl, repoRef } = await resolveForCwd(cwd, "issues");
        return impl.identity ? impl.identity.getCurrentUser(repoRef) : null;
      },
    ),
  );

  cleanups.push(forgeCapabilityDataNamespace.register());

  return () => cleanups.forEach((c) => c());
}

// Capability handlers below are read probes against optional capabilities
// (stats, tooltips, health, avatars) — like FORGE_GET_CURRENT_USER they
// skip the audit envelope; the meaningful lookups already audit through
// the core list/get handlers.

async function handleForgeGetRepoStats(payload: {
  cwd: string;
  bypassCache?: boolean;
}): Promise<ForgeRepositoryStats> {
  checkRateLimit(CHANNELS.FORGE_GET_REPO_STATS, 10, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  // #10663: short-circuit before any git call if the project directory was
  // deleted or moved externally. The renderer's `useRepositoryStats` loop
  // keeps polling this handler (every 2min on its error backoff) even after
  // the path is gone; without this guard each poll runs `getCommitCount` ->
  // `createHardenedGit` against the dead path and emits a WARN log. Return a
  // commits-only zero snapshot — the same shape as the no-provider fallback.
  // Nothing is persisted here: a dead path yields no observation, and writing
  // this zero would overwrite the counts that let the toolbar hold its pill
  // widths if the directory comes back (issue #11078).
  // stat, not access: access accepts a dangling symlink on Windows.
  const cwdExists = await fs.stat(cwd).then(
    () => true,
    () => false,
  );
  if (!cwdExists) {
    return buildForgeRepositoryStats(0, { issueCount: null, prCount: null });
  }
  let resolved: ResolvedForgeContext;
  try {
    resolved = await resolveForCwd(cwd);
  } catch {
    // No forge provider for this repo (no matching remote, plugin disabled,
    // or not yet activated): the toolbar still shows the local commit count,
    // so return a commit-only snapshot instead of failing the whole surface.
    // Forge counts stay null — the renderer renders the commits-only pill.
    const { count, reliable } = await readCommitCount(cwd);
    // Commit-only update: `forge` is omitted, so the stored issue/PR counts
    // survive. This branch also covers a provider that is merely mid-activation
    // — nulling its counts here would discard good data over a blip.
    if (reliable) await persistRepoStats(cwd, { commitCount: count });
    return buildForgeRepositoryStats(count, {
      issueCount: null,
      prCount: null,
    });
  }
  const { impl, repoRef, namespaceId } = resolved;
  if (!impl.repoStats) {
    throw new Error("Provider does not support repository stats");
  }
  const bypassCache = payload.bypassCache === true;
  const [codeSnapshot, overrideIssues] = await Promise.all([
    impl.repoStats.getRepoStats(repoRef, { bypassCache }),
    readIssueOverrideCount(cwd, repoRef.projectPath, bypassCache),
  ]);
  // With an issues provider bound, the code forge's snapshot still owns PRs
  // and freshness, but its issue count and first page belong to a different
  // tracker — swap the count and drop the page so no surface shows them.
  const split = overrideIssues !== undefined;
  // A blend is only as fresh as its staler half.
  const overrideClean = !split || overrideIssues.clean;
  const snapshot = split
    ? {
        ...codeSnapshot,
        counts: {
          ...codeSnapshot.counts,
          issueCount: overrideIssues.count,
          // The code forge's read time says nothing about when the issues
          // provider last counted: a count it served from memory is that old.
          issueCountRefreshedAt: overrideIssues.refreshedAt,
          // The renderer reads freshness off the result, so an issues count
          // that isn't a fresh observation must not ride in as one.
          ...(overrideClean ? {} : { stale: true }),
        },
        issues: undefined,
        prs: undefined,
      }
    : codeSnapshot;
  const { count: commitCount, reliable: commitReliable } =
    await readCommitCount(cwd);
  const stats = buildForgeRepositoryStats(commitCount, snapshot.counts);
  if (snapshot.source) stats.countsSource = snapshot.source;
  if (split) {
    // A successful payload skips the error envelope's scrubbing, and a
    // tracker's message can echo a setting back verbatim (a server URL with
    // credentials in it), so it is scrubbed here.
    if (overrideIssues.error)
      stats.issueError = sanitizeErrorMessage(overrideIssues.error);
    stats.issueStale = !overrideIssues.clean;
  }
  // A split blend's issue count belongs to another tracker, so no one key names
  // both counts' source.
  if (!split) stats.repoKey = repoKeyOf(repoRef);

  const fresh =
    snapshot.source === "network" && !snapshot.counts.stale && overrideClean;

  // Persist the counts behind this poll (issue #11078). A stale/errored result
  // is a fallback, not an observation — its forge counts never replace what is
  // stored, though a reliable commit count still may (local git doesn't go
  // stale just because the network did).
  //
  // Deliberately broader than `fresh` (which gates the broadcast on
  // `source === "network"`): a clean `memory-cache` hit is data the provider
  // stands behind and the renderer already renders as fresh, and `source` is
  // optional on the contract — a provider that omits it would otherwise never
  // persist anything. Only an explicit disk fallback is excluded, since that is
  // the provider serving its own last-known values back to us.
  const cleanForge =
    !snapshot.counts.stale &&
    !snapshot.counts.error &&
    snapshot.source !== "disk" &&
    // An issues provider that couldn't answer is a failed read, not a zero.
    overrideClean;
  await persistRepoStats(cwd, {
    ...(commitReliable ? { commitCount } : {}),
    ...(cleanForge
      ? {
          forge: {
            issueCount: snapshot.counts.issueCount,
            prCount: snapshot.counts.prCount,
            providerId: namespaceId,
          },
          lastUpdated: snapshot.counts.lastUpdated ?? Date.now(),
        }
      : {}),
  });

  if (snapshot.issues && snapshot.prs && fresh) {
    const push: ForgeRepoStatsAndPagePayload = {
      providerId: namespaceId,
      projectPath: path.resolve(cwd),
      stats,
      issues: snapshot.issues,
      prs: snapshot.prs,
      fetchedAt: Date.now(),
    };
    broadcastToRenderer(CHANNELS.FORGE_REPO_STATS_AND_PAGE_UPDATED, push);
  } else if (fresh) {
    // Count-only poll (the cheap path) — push the fresh counts to other
    // views of the same project without page data.
    const push: ForgeRepoCountsUpdatedPayload = {
      providerId: namespaceId,
      projectPath: path.resolve(cwd),
      stats,
      fetchedAt: Date.now(),
    };
    broadcastToRenderer(CHANNELS.FORGE_REPO_COUNTS_UPDATED, push);
  }

  return stats;
}

/** Machine-independent identity of a repository, so a Shell can match it across hosts (#14199). */
function repoKeyOf(repoRef: RepoRef): string {
  return `${repoRef.host.toLowerCase()}/${repoRef.owner}/${repoRef.repo}`;
}

/**
 * The origin {@link handleForgeGetRepoStats} would stamp on its counts, read
 * without polling the forge, so a view switched to this host can show its
 * Shell's shared record before its first poll answers (#15546).
 */
async function handleForgeGetRepoKey(payload: {
  cwd: string;
}): Promise<string | null> {
  checkRateLimit(CHANNELS.FORGE_GET_REPO_KEY, 10, 10_000);
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  try {
    const { repoRef } = await resolveForCwd(payload.cwd);
    // A bound issues provider splits the issue count off, even one that fails
    // to resolve (`readIssueOverrideCount` answers for it), so neither has one
    // origin behind both counts. Read from settings, so this never waits on the
    // tracker; unreadable settings share nothing.
    const split = await hasIssueOverrideForCwd(
      payload.cwd,
      repoRef.projectPath,
    ).catch(() => true);
    return split ? null : repoKeyOf(repoRef);
  } catch {
    return null;
  }
}

async function handleForgeGetFirstPageCache(payload: {
  cwd: string;
}): Promise<ForgeFirstPageCachePayload | null> {
  checkRateLimit(CHANNELS.FORGE_GET_FIRST_PAGE_CACHE, 10, 10_000);
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  // Cold-start hydration is best-effort — resolution or provider failure
  // means "no cache", never an error.
  try {
    // The cached first page and counts are the code forge's, issues included.
    // With an issues provider bound they'd seed the issue pill and dropdown
    // from the wrong tracker, so skip cold-start hydration and let the live
    // poll fill both in.
    const { impl, repoRef, namespaceId } = await resolveForCwd(payload.cwd);
    if (await resolveIssueOverrideForCwd(payload.cwd, repoRef.projectPath))
      return null;
    const snapshot = await impl.repoStats?.getFirstPageCache?.(repoRef);
    if (!snapshot) return null;
    // Blend in the host-computed commit count, exactly as the live-poll sibling
    // does (issue #11078). The provider deliberately doesn't report it — commit
    // count is a local-git fact — so without this the bootstrap payload carried
    // no commit count at all and the renderer seeded a hardcoded 0, leaving the
    // commit pill to shift even when the issue/PR pills hydrated cleanly.
    //
    // Only when the snapshot actually carries counts: a first-page entry whose
    // stats expired has nothing to blend into, and this is the cold-start path
    // where a needless `rev-list` traversal of a large repo is exactly what we
    // cannot afford.
    const stats = snapshot.counts
      ? {
          ...snapshot.counts,
          commitCount: (await readCommitCount(payload.cwd)).count,
        }
      : undefined;
    return {
      providerId: namespaceId,
      projectPath: path.resolve(payload.cwd),
      issues: snapshot.issues,
      prs: snapshot.prs,
      lastUpdated: snapshot.lastUpdated,
      stats,
    };
  } catch {
    return null;
  }
}

async function handleForgeGetProjectHealth(payload: {
  cwd: string;
  bypassCache?: boolean;
}): Promise<ForgeProjectHealthPayload> {
  checkRateLimit(CHANNELS.FORGE_GET_PROJECT_HEALTH, 10, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  try {
    const resolved = path.resolve(cwd);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      return buildEmptyForgeProjectHealth({ error: "Path is not a directory" });
    }

    const { impl, repoRef } = await resolveForCwd(cwd);
    if (!impl.projectHealth) {
      // Capability absent is not an error and not a missing remote — mark it
      // so the pulse card hides the health section rather than telling the
      // user to "connect a git remote" they already have.
      return {
        ...buildEmptyForgeProjectHealth({ hasRemote: true }),
        unsupported: true,
      };
    }
    const bypassCache = payload.bypassCache === true;
    const [result, overrideIssues] = await Promise.all([
      impl.projectHealth.getProjectHealth(repoRef, { bypassCache }),
      readIssueOverrideCount(cwd, repoRef.projectPath, bypassCache),
    ]);
    if (result.health) {
      const health = {
        ...result.health,
        hasRemote: true,
        loading: false,
        error: result.error,
      };
      if (!overrideIssues) return health;
      // The project's issues come from another tracker (#13744): the code
      // forge's count would disagree with the toolbar's, so take the issues
      // provider's count and list — or hide the chip when it has no count.
      // Without the tracker's own list the chip would open the code forge's,
      // so a count with nowhere to go hides like a missing count.
      const usable =
        overrideIssues.count !== null && overrideIssues.issuesUrl !== undefined;
      return {
        ...health,
        issueCount: overrideIssues.count ?? 0,
        ...(usable
          ? { issuesUrl: overrideIssues.issuesUrl }
          : { issueCountUnavailable: true }),
      };
    }
    return buildEmptyForgeProjectHealth({
      error: result.error,
      hasRemote: !isNotForgeRepoError(result.error),
    });
  } catch (err) {
    return buildEmptyForgeProjectHealth({
      error: formatErrorMessage(err, "Failed to fetch project health"),
    });
  }
}

async function handleForgeGetIssueTooltip(
  payload: {
    cwd: string;
    issueNumber: number;
  } & IssueLinkTarget,
): Promise<IssueTooltipData | null> {
  checkRateLimit(CHANNELS.FORGE_GET_ISSUE_TOOLTIP, 20, 10_000);
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  if (
    typeof payload.issueNumber !== "number" ||
    !Number.isInteger(payload.issueNumber) ||
    payload.issueNumber <= 0
  ) {
    return null;
  }
  try {
    const target = readIssueLinkTarget(payload);
    const context = await resolveIssueLinkForCwd(payload.cwd, target);
    const issue = await getIssueForLink(context, target);
    if (issue !== undefined) return issue ? issueToTooltipData(issue) : null;
    const { impl, repoRef } = context;
    return (
      (await impl.tooltips?.getIssueTooltip(repoRef, payload.issueNumber)) ??
      null
    );
  } catch {
    return null;
  }
}

async function handleForgeGetPRTooltip(payload: {
  cwd: string;
  prNumber: number;
}): Promise<PRTooltipData | null> {
  checkRateLimit(CHANNELS.FORGE_GET_PR_TOOLTIP, 20, 10_000);
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  if (
    typeof payload.prNumber !== "number" ||
    !Number.isInteger(payload.prNumber) ||
    payload.prNumber <= 0
  ) {
    return null;
  }
  try {
    const { impl, repoRef } = await resolveForCwd(payload.cwd);
    return (
      (await impl.tooltips?.getPRTooltip(repoRef, payload.prNumber)) ?? null
    );
  } catch {
    return null;
  }
}

async function handleForgeGetIssuesByNumbers(payload: {
  cwd: string;
  numbers: number[];
}): Promise<Issue[]> {
  checkRateLimit(CHANNELS.FORGE_GET_ISSUES_BY_NUMBERS, 20, 10_000);
  if (!payload || typeof payload !== "object") return [];
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return [];
  if (!Array.isArray(payload.numbers)) return [];
  const numbers = payload.numbers.filter(
    (n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0,
  );
  if (numbers.length === 0) return [];
  const context = await resolveForCwd(payload.cwd, "issues");
  const { impl, repoRef } = context;
  const batch = impl.batchLookups;
  if (!batch?.findIssuesByNumbers) return [];
  const found = await batch.findIssuesByNumbers(repoRef, numbers);
  const result: Issue[] = [];
  for (const n of numbers) {
    const issue = found.get(n);
    if (issue) result.push(stampIssueProvider(context, issue));
  }
  return result;
}

/**
 * Batch PR lookup, one entry per requested number, in the requested order.
 *
 * The distinction this preserves is the whole point. The provider contract
 * (`batchLookups.findPRsByNumbers`) already draws it — an explicit `null` value
 * means "asked, no such PR", while a key absent from the map means the chunk
 * carrying that number never produced an answer — and the previous shape here
 * threw it away, returning `PR[]` built from a truthiness test that dropped
 * both cases identically. A caller then could not tell a closed-and-deleted PR
 * from a rate-limited one, and `[]` was also what an unsupported provider
 * returned.
 *
 * Duplicate numbers collapse to their first occurrence, matching the provider's
 * own de-duplication, so the result is never longer than the distinct input.
 */
async function handleForgeGetPRsByNumbers(payload: {
  cwd: string;
  numbers: number[];
}): Promise<PRLookupResult[]> {
  checkRateLimit(CHANNELS.FORGE_GET_PRS_BY_NUMBERS, 20, 10_000);
  if (!payload || typeof payload !== "object") return [];
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return [];
  if (!Array.isArray(payload.numbers)) return [];
  const seen = new Set<number>();
  const numbers: number[] = [];
  for (const n of payload.numbers) {
    if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    numbers.push(n);
  }
  if (numbers.length === 0) return [];
  const { impl, repoRef } = await resolveForCwd(payload.cwd);
  const batch = impl.batchLookups;

  if (!batch?.findPRsByNumbers) {
    // A provider without the batch capability still owes an answer per number.
    // Falling back to the singular read costs one round trip each, which is
    // exactly what the caller would have spent anyway — and unlike the old `[]`
    // it does not misreport a missing capability as "none of these exist".
    const results: PRLookupResult[] = [];
    for (const n of numbers) {
      try {
        const pr = await impl.getPR(repoRef, n);
        results.push(
          pr
            ? { number: n, status: "found", pr }
            : { number: n, status: "not_found" },
        );
      } catch {
        // `provider_unsupported`, not `provider_error`: this provider has no
        // batch lookup at all and the per-number fallback did not land either,
        // which is exactly the case the reason is defined for. Reporting it as
        // `provider_error` here left the advertised value unreachable.
        results.push({
          number: n,
          status: "unresolved",
          reason: "provider_unsupported",
        });
      }
    }
    return results;
  }

  let found: Map<number, PR | null>;
  try {
    found = await batch.findPRsByNumbers(repoRef, numbers);
  } catch {
    // A whole-batch failure resolves nothing; it says nothing about any number.
    return numbers.map((n) => ({
      number: n,
      status: "unresolved" as const,
      reason: "provider_error" as const,
    }));
  }

  return numbers.map((n) => {
    // `has` rather than a truthiness test: `null` is the provider's explicit
    // "no such PR", and only a missing key means the lookup never landed.
    if (!found.has(n)) {
      return {
        number: n,
        status: "unresolved" as const,
        reason: "provider_error" as const,
      };
    }
    const pr = found.get(n);
    return pr
      ? { number: n, status: "found" as const, pr }
      : { number: n, status: "not_found" as const };
  });
}

/**
 * Drop the provider transport fields so only the normalized roll-up crosses to
 * the renderer. See {@link ForgeCIStatusSummary} for why `rawData` in
 * particular must not cross: it is populated on a network fetch and `null` on a
 * cache hit, so forwarding it would make the response depend on cache state.
 *
 * `requiredChecksPassing` is copied through an explicit `!== undefined` test —
 * `false` is meaningful (gating configured and currently failing) and must
 * survive, while absent means the provider doesn't gate at all.
 */
function projectCIStatus(status: CIStatus): ForgeCIStatusSummary {
  return {
    state: status.state,
    total: status.total,
    passed: status.passed,
    failed: status.failed,
    pending: status.pending,
    ...(status.requiredChecksPassing !== undefined
      ? { requiredChecksPassing: status.requiredChecksPassing }
      : {}),
    ...(status.headSha ? { headSha: status.headSha } : {}),
  };
}

const CI_STATUS_STATES: ReadonlySet<string> = new Set([
  "success",
  "failure",
  "pending",
  "neutral",
  "unknown",
]);

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Narrow a provider's response to a well-formed {@link CIStatus}, throwing
 * otherwise. Providers are plugin-supplied, and this action is reachable by
 * external API-key MCP callers, so a malformed response must not be forwarded:
 * the advertised MCP output schema is a closed object with a `state` enum, and
 * a strict client would reject anything off-contract. Throwing here (inside the
 * audited call) records the problem as an `error` rather than laundering it
 * into a `not-found`, which is reserved for a literal `null`.
 *
 * Returns the narrowed value rather than asserting void so the caller must
 * consume the result — a void assert is deletable with every test still green.
 */
function requireValidCIStatus(value: unknown, prNumber: number): CIStatus {
  const s = value as Partial<CIStatus> | null | undefined;
  if (
    !s ||
    typeof s !== "object" ||
    typeof s.state !== "string" ||
    !CI_STATUS_STATES.has(s.state) ||
    !isCount(s.total) ||
    !isCount(s.passed) ||
    !isCount(s.failed) ||
    !isCount(s.pending) ||
    (s.requiredChecksPassing !== undefined &&
      typeof s.requiredChecksPassing !== "boolean")
  ) {
    throw new Error(
      `Forge provider returned a malformed CI status for PR #${prNumber}`,
    );
  }
  return s as CIStatus;
}

/**
 * Single-flight for CI status, collapsing concurrent duplicate lookups so they
 * share one provider call and write one audit record.
 *
 * Module-scoped because {@link handleForgeGetCIStatus} is registered through the
 * module-level {@link forgeCapabilityDataNamespace} and so cannot close over the
 * per-registration coalescer in {@link registerForgeDataHandlers}. In practice
 * the lifetimes match: IPC handlers are registered once globally
 * (`electron/window/windowServices.ts`), so that coalescer is already
 * process-wide too. Keys carry `cwd`, so worktrees never share a slot, and an
 * entry lives only for the provider call plus {@link SINGLE_FLIGHT_TTL_MS} after
 * it settles (evicted immediately on rejection).
 */
const ciStatusSingleFlight = createSingleFlight();

async function handleForgeGetCIStatus(payload: {
  cwd: string;
  prNumber: number;
}): Promise<ForgeCIStatusSummary | null> {
  checkRateLimit(CHANNELS.FORGE_GET_CI_STATUS, 25, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  const prNumber = requirePositiveInt(payload.prNumber, "PR number");
  return ciStatusSingleFlight(`${cwd}::getCIStatus::${prNumber}`, async () => {
    const { impl, repoRef, namespaceId } = await resolveForCwd(cwd);
    const status = await auditForgeCall(
      {
        providerId: namespaceId,
        methodName: "getCIStatus",
        repoOwner: repoRef.owner,
        repoName: repoRef.repo,
        argsSummary: summarizeForgeArgs("getCIStatus", prNumber),
      },
      async () => {
        const raw = await impl.getCIStatus(repoRef, prNumber);
        // Only a literal `null` means "no such PR". Anything else must satisfy
        // the contract or throw, so it is audited as an error rather than
        // being reported to the caller as a missing PR.
        return raw === null ? null : requireValidCIStatus(raw, prNumber);
      },
      (value) => (value === null ? "not-found" : "success"),
    );
    return status === null ? null : projectCIStatus(status);
  });
}

const CHECK_RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "completed",
]);

const CHECK_RUN_CONCLUSIONS: ReadonlySet<string> = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "timed_out",
  "action_required",
  "skipped",
]);

/**
 * Narrow a provider's check list to well-formed {@link CheckRun}s, throwing
 * otherwise — the same contract `requireValidCIStatus` enforces above, and for
 * the same reason: providers are plugin-supplied, the action advertises a closed
 * MCP output schema with `status`/`conclusion` enums, and a strict client would
 * reject anything off-contract. Also strips `rawData` and any unnamed field, so
 * an over-sharing provider can't widen what reaches an agent.
 */
function requireValidChecks(value: unknown, prNumber: number): ForgeCheckRun[] {
  const raw = (value as { checks?: unknown } | null | undefined)?.checks;
  if (!Array.isArray(raw)) {
    throw new Error(
      `Forge provider returned a malformed check list for PR #${prNumber}`,
    );
  }
  return raw.map((entry) => {
    const c = entry as Partial<CheckRun> | null | undefined;
    if (
      !c ||
      typeof c !== "object" ||
      // A blank name can't answer "which check failed", so it is malformed
      // rather than merely unhelpful.
      typeof c.name !== "string" ||
      !c.name.trim() ||
      typeof c.status !== "string" ||
      !CHECK_RUN_STATUSES.has(c.status) ||
      (c.conclusion !== undefined &&
        (typeof c.conclusion !== "string" ||
          !CHECK_RUN_CONCLUSIONS.has(c.conclusion))) ||
      // The contract states a conclusion exists only once a check completed.
      // Forwarding "running, and it passed" would tell an agent two contradictory
      // things under a schema that advertises neither as possible.
      (c.conclusion !== undefined && c.status !== "completed") ||
      (c.required !== undefined && typeof c.required !== "boolean") ||
      (c.detailsUrl !== undefined && typeof c.detailsUrl !== "string") ||
      (c.workflow !== undefined && typeof c.workflow !== "string") ||
      (c.app !== undefined && typeof c.app !== "string")
    ) {
      throw new Error(
        `Forge provider returned a malformed check for PR #${prNumber}`,
      );
    }
    return {
      name: c.name,
      status: c.status,
      ...(c.conclusion !== undefined ? { conclusion: c.conclusion } : {}),
      ...(c.required !== undefined ? { required: c.required } : {}),
      ...(c.detailsUrl ? { detailsUrl: c.detailsUrl } : {}),
      ...(c.workflow?.trim() ? { workflow: c.workflow } : {}),
      ...(c.app?.trim() ? { app: c.app } : {}),
    };
  });
}

/**
 * Single-flight for the per-check CI read, mirroring {@link ciStatusSingleFlight}
 * — module-scoped for the same reason, and keyed on `cwd` so worktrees never
 * share a slot. Worth more here than on the roll-up: this read pages, so a
 * duplicate costs several requests rather than one.
 */
const checksSingleFlight = createSingleFlight();

/**
 * Per-check CI detail for one PR (#11786) — the diagnostic read behind
 * "which check failed?", where {@link handleForgeGetCIStatus} answers only
 * "is it green?".
 *
 * Throws when the provider can't serve checks, matching `listIssueComments` and
 * `repoStats`: this answers an agent's explicit question, and an empty list
 * would read as "everything passed" rather than "couldn't look". `null` stays
 * reserved for a PR that doesn't exist.
 */
async function handleForgeGetChecks(payload: {
  cwd: string;
  prNumber: number;
}): Promise<{ checks: ForgeCheckRun[] } | null> {
  checkRateLimit(CHANNELS.FORGE_GET_CHECKS, 10, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  const prNumber = requirePositiveInt(payload.prNumber, "PR number");
  return checksSingleFlight(`${cwd}::getChecks::${prNumber}`, async () => {
    const { impl, repoRef, namespaceId } = await resolveForCwd(cwd);
    const capability = impl.checks;
    if (!capability) {
      throw new Error(
        "The active forge provider does not support reading individual CI checks",
      );
    }
    return auditForgeCall(
      {
        providerId: namespaceId,
        methodName: "getChecks",
        repoOwner: repoRef.owner,
        repoName: repoRef.repo,
        argsSummary: summarizeForgeArgs("getChecks", prNumber),
      },
      async () => {
        const raw = await capability.getChecks(repoRef, prNumber);
        return raw === null
          ? null
          : { checks: requireValidChecks(raw, prNumber) };
      },
      (value) => (value === null ? "not-found" : "success"),
    );
  });
}

const DEPLOYMENT_STATES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "success",
  "failure",
  "inactive",
  "unknown",
]);

/** A branch name past this is no branch anyone pushed; refusing it bounds the request. */
const MAX_DEPLOYMENT_BRANCH_LENGTH = 1024;

function requireDeploymentTarget(value: unknown): DeploymentTarget {
  const target = value as {
    kind?: unknown;
    branch?: unknown;
    prNumber?: unknown;
  } | null;
  if (target && typeof target === "object") {
    const { kind, branch, prNumber } = target;
    if (
      kind === "branch" &&
      typeof branch === "string" &&
      branch.trim() !== "" &&
      branch.length <= MAX_DEPLOYMENT_BRANCH_LENGTH
    ) {
      return { kind, branch };
    }
    if (kind === "pullRequest") {
      const number = requirePositiveInt(prNumber, "PR number");
      if (number > MAX_REFERENCE_NUMBER) throw new Error("Invalid PR number");
      return { kind, prNumber: number };
    }
  }
  throw new Error("Invalid deployment target");
}

/**
 * The deployment's address in the form the launcher may open, or `undefined`.
 * Only a plain http(s) URL with a host and no embedded credentials survives:
 * the provider is plugin-supplied, and this link goes to the system browser.
 */
function openableDeploymentUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return undefined;
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "")
    return undefined;
  return parsed.href;
}

/**
 * Narrow a provider's deployment list to well-formed rows, throwing otherwise,
 * as {@link requireValidChecks} does for checks. Strips `rawData` and any
 * unnamed field. An unusable `url` drops only the link: the deployment and its
 * state are still a fact worth showing. Sorted newest first here rather than
 * trusted to the provider, since the renderer contract promises that order.
 */
function requireValidDeployments(value: unknown): ForgeDeployment[] {
  const raw = (value as { deployments?: unknown } | null | undefined)
    ?.deployments;
  if (!Array.isArray(raw)) {
    throw new Error("Forge provider returned a malformed deployment list");
  }
  // By index, not by iteration: a hole (or an iterator that skips one) reads as
  // `undefined` and fails validation instead of silently dropping a row.
  const rows: ForgeDeployment[] = Array.from(
    { length: raw.length },
    (_, index) => {
      const d = (Object.hasOwn(raw, index) ? raw[index] : undefined) as
        Partial<Deployment> | null | undefined;
      if (
        !d ||
        typeof d !== "object" ||
        typeof d.id !== "string" ||
        !d.id ||
        typeof d.environment !== "string" ||
        !d.environment.trim() ||
        typeof d.state !== "string" ||
        !DEPLOYMENT_STATES.has(d.state) ||
        typeof d.createdAt !== "number" ||
        !Number.isFinite(d.createdAt) ||
        typeof d.updatedAt !== "number" ||
        !Number.isFinite(d.updatedAt) ||
        (d.commitSha !== undefined && typeof d.commitSha !== "string") ||
        (d.ref !== undefined && typeof d.ref !== "string")
      ) {
        throw new Error("Forge provider returned a malformed deployment");
      }
      const url = openableDeploymentUrl(d.url);
      return {
        id: d.id,
        environment: d.environment,
        state: d.state,
        ...(url ? { url } : {}),
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        ...(d.commitSha ? { commitSha: d.commitSha } : {}),
        ...(d.ref ? { ref: d.ref } : {}),
      };
    },
  );
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}

/** Single-flight for the deployment read, keyed like {@link checksSingleFlight}. */
const deploymentsSingleFlight = createSingleFlight();

/**
 * Where a branch or pull request is deployed (#17248), from the provider's
 * optional `deployments` capability. Called only when a consumer asks, so a
 * project that never looks makes no request.
 *
 * A provider without the capability reports nothing: `{ deployments: [] }`,
 * the same as a target with nothing deployed. `null` means the branch or PR
 * doesn't exist on the forge. A provider failure still rejects, so a refused
 * credential can't pass for "nothing deployed".
 */
async function handleForgeGetDeployments(payload: {
  cwd: string;
  target: DeploymentTarget;
}): Promise<{ deployments: ForgeDeployment[] } | null> {
  checkRateLimit(CHANNELS.FORGE_GET_DEPLOYMENTS, 10, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  const target = requireDeploymentTarget(payload.target);
  const targetKey = JSON.stringify([
    cwd,
    target.kind,
    target.kind === "branch" ? target.branch : target.prNumber,
  ]);
  return deploymentsSingleFlight(targetKey, async () => {
    const { impl, repoRef, namespaceId } = await resolveForCwd(cwd);
    const capability = impl.deployments;
    if (!capability) return { deployments: [] };
    return auditForgeCall(
      {
        providerId: namespaceId,
        methodName: "getDeployments",
        repoOwner: repoRef.owner,
        repoName: repoRef.repo,
        argsSummary: summarizeForgeArgs("getDeployments", target),
      },
      async () => {
        const raw = await capability.getDeployments(repoRef, target);
        return raw === null
          ? null
          : { deployments: requireValidDeployments(raw) };
      },
      (value) => (value === null ? "not-found" : "success"),
    );
  });
}

/** The distinct numbers one reference lookup answers; a longer draft keeps its first ones. */
const MAX_REFERENCE_NUMBERS = 50;
/** GraphQL's `Int`: a bigger number names nothing and would fail the whole query. */
const MAX_REFERENCE_NUMBER = 2_147_483_647;

/**
 * What each bare `#N` in a draft names (#14849). An ambient read: `null` says
 * nothing can be looked up here (no remote, no provider, no credential, or a
 * provider without the lookup), and is answered without asking the forge.
 * The code forge answers even when the project's issues live elsewhere,
 * because `#N` names the repository's own issues and pull requests.
 */
async function handleForgeGetReferencesByNumbers(payload: {
  cwd: string;
  numbers: number[];
}): Promise<ForgeReferenceLookupResult[] | null> {
  checkRateLimit(CHANNELS.FORGE_GET_REFERENCES_BY_NUMBERS, 20, 10_000);
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  if (!Array.isArray(payload.numbers)) return null;
  const numbers: number[] = [];
  for (const n of payload.numbers) {
    if (numbers.length >= MAX_REFERENCE_NUMBERS) break;
    if (
      typeof n !== "number" ||
      !Number.isInteger(n) ||
      n <= 0 ||
      n > MAX_REFERENCE_NUMBER
    ) {
      continue;
    }
    if (numbers.includes(n)) continue;
    numbers.push(n);
  }
  if (numbers.length === 0) return [];

  let context: ResolvedForgeContext;
  try {
    context = await resolveForCwd(payload.cwd);
  } catch {
    return null;
  }
  const batch = context.impl.batchLookups;
  if (!batch?.findReferencesByNumbers) return null;
  // The provider's own credential, wherever it keeps it: the stored record
  // isn't the only place a token can come from. A project driven from another
  // machine is looked up there, with that machine's credential (#18513).
  const runsElsewhere = await forgeProviderRunsElsewhere(
    context.namespaceId,
    context.repoRef,
  ).catch(() => false);
  if (!runsElsewhere) {
    const credentials = await context.impl.getCredentials().catch(() => null);
    if (!credentials) return null;
  }

  let found: Map<number, ForgeNumberReference | null>;
  try {
    found = await batch.findReferencesByNumbers(context.repoRef, numbers);
  } catch {
    return numbers.map((n) => ({ number: n, status: "unresolved" as const }));
  }
  return numbers.map((n) => {
    if (!found.has(n)) return { number: n, status: "unresolved" as const };
    const reference = found.get(n);
    return reference
      ? { number: n, status: "found" as const, reference }
      : { number: n, status: "not_found" as const };
  });
}

async function handleForgeGetPRReviewThreads(payload: {
  cwd: string;
  prNumber: number;
}): Promise<ReviewThread[]> {
  checkRateLimit(CHANNELS.FORGE_GET_PR_REVIEW_THREADS, 10, 10_000);
  if (!payload || typeof payload !== "object") return [];
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return [];
  if (
    typeof payload.prNumber !== "number" ||
    !Number.isInteger(payload.prNumber) ||
    payload.prNumber <= 0
  ) {
    return [];
  }
  const { impl, repoRef } = await resolveForCwd(payload.cwd);
  if (!impl.reviews) return [];
  return impl.reviews.getReviewThreads(repoRef, payload.prNumber);
}

/**
 * Narrow the loosely-typed `opts` an untrusted renderer can put on the wire
 * down to the fields this read honors. The MCP action validates its own args,
 * but `window.electron.forge.listIssueComments` is callable directly, so a
 * `perPage: NaN` or a non-string cursor would otherwise reach the provider.
 */
function normalizeCommentListOptions(value: unknown): ListOptions {
  if (!value || typeof value !== "object") return {};
  const raw = value as Record<string, unknown>;
  return {
    ...(typeof raw.cursor === "string" && raw.cursor.trim()
      ? { cursor: raw.cursor }
      : {}),
    ...(typeof raw.perPage === "number" && Number.isFinite(raw.perPage)
      ? { perPage: raw.perPage }
      : {}),
    ...(raw.bypassCache === true ? { bypassCache: true } : {}),
  };
}

/**
 * Paged read of an issue's comment thread (#11545).
 *
 * Throws when the provider can't serve comments, rather than returning an
 * empty page. The neutral-empty convention belongs to best-effort ambient
 * reads — a tooltip that fails just doesn't render (`handleForgeGetIssueTooltip`
 * above) — but this answers an explicit "has anyone replied?" from an agent,
 * and an empty page is a wrong answer to that question, not a missing one.
 * The optional `repoStats` read throws for the same reason.
 */
async function handleForgeListIssueComments(payload: {
  cwd: string;
  issueNumber: number;
  opts?: ListOptions;
}): Promise<Page<IssueComment>> {
  checkRateLimit(CHANNELS.FORGE_LIST_ISSUE_COMMENTS, 10, 10_000);
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid payload");
  }
  const cwd = requireCwd(payload.cwd);
  const issueNumber = requirePositiveInt(payload.issueNumber, "issue number");
  const opts = normalizeCommentListOptions(payload.opts);
  const { impl, repoRef, namespaceId } = await resolveForCwd(cwd, "issues");
  const capability = impl.issueComments;
  if (!capability) {
    // Coded so a caller can tell "this provider has no comments" from a read
    // that failed, without matching the message.
    throw new AppError({
      code: "UNSUPPORTED",
      message:
        "The active forge provider does not support reading issue comments",
    });
  }
  return auditForgeCall(
    {
      providerId: namespaceId,
      methodName: "listIssueComments",
      repoOwner: repoRef.owner,
      repoName: repoRef.repo,
      argsSummary: summarizeForgeArgs("listIssueComments", {
        issueNumber,
        ...opts,
      }),
    },
    () => capability.listIssueComments(repoRef, issueNumber, opts),
  );
}

/**
 * Pending-only (no retention after settle): the providers own completed-value
 * caching and negative-result policy, so holding a settled `null` here would
 * only pin a transient miss. Keys carry the provider's cache generation, so a
 * caller after a credential or instance change never joins an earlier lookup.
 */
const avatarSingleFlight = createSingleFlight(0);

async function handleForgeResolveAuthorAvatar(payload: {
  cwd: string;
  email: string;
}): Promise<string | null> {
  if (!payload || typeof payload !== "object") return null;
  if (typeof payload.cwd !== "string" || !payload.cwd.trim()) return null;
  if (typeof payload.email !== "string" || !payload.email.trim()) return null;
  const email = payload.email.trim().toLowerCase();

  let resolved: ResolvedForgeContext;
  try {
    resolved = await resolveForCwd(payload.cwd);
  } catch {
    return null;
  }
  const { impl, repoRef, namespaceId } = resolved;
  const avatars = impl.avatars;
  if (!avatars) return null;

  // Admission is charged once per actual provider lookup, not per subscriber:
  // a burst of committer chips for one author spends one slot (#13598). The
  // limiter's throw stays outside the provider catch so every joiner sees it.
  const lookup = async (): Promise<string | null> => {
    checkRateLimit(CHANNELS.FORGE_RESOLVE_AUTHOR_AVATAR, 30, 60_000);
    try {
      return (await avatars.resolveAuthorAvatar(email, repoRef)) ?? null;
    } catch {
      return null;
    }
  };

  const generation = avatars.getCacheGeneration?.();
  if (generation === undefined) return lookup();
  return avatarSingleFlight(
    JSON.stringify([
      namespaceId,
      repoRef.host.toLowerCase(),
      generation,
      email,
    ]),
    lookup,
  );
}

// Replay the current token-health state on mount so a second window can
// surface the banner without waiting for the next probe push.
async function handleForgeGetTokenHealth(payload: {
  providerId: string;
}): Promise<ForgeTokenHealthState | null> {
  if (!payload || typeof payload !== "object") return null;
  const providerId = normalizeProviderId(payload.providerId);
  if (!providerId) return null;
  const impl = getForgeProviderBaseImpl(providerId);
  return impl?.healthEvents?.getTokenHealth() ?? null;
}

async function handleForgeGetRateLimitDetails(payload: {
  cwd: string;
}): Promise<RateLimitDetails | null> {
  checkRateLimit(CHANNELS.FORGE_GET_RATE_LIMIT_DETAILS, 30, 60_000);
  if (!payload || typeof payload !== "object") return null;
  const cwd = requireCwd(payload.cwd);
  const { impl } = await resolveForCwd(cwd);
  return (await impl.healthEvents?.getRateLimitDetails?.()) ?? null;
}

export const forgeCapabilityDataNamespace = defineIpcNamespace({
  name: "forgeCapabilityData",
  ops: {
    getRepoStats: op(CHANNELS.FORGE_GET_REPO_STATS, handleForgeGetRepoStats),
    getFirstPageCache: op(
      CHANNELS.FORGE_GET_FIRST_PAGE_CACHE,
      handleForgeGetFirstPageCache,
    ),
    getRepoKey: op(CHANNELS.FORGE_GET_REPO_KEY, handleForgeGetRepoKey),
    getProjectHealth: op(
      CHANNELS.FORGE_GET_PROJECT_HEALTH,
      handleForgeGetProjectHealth,
    ),
    getIssueTooltip: op(
      CHANNELS.FORGE_GET_ISSUE_TOOLTIP,
      handleForgeGetIssueTooltip,
    ),
    getPRTooltip: op(CHANNELS.FORGE_GET_PR_TOOLTIP, handleForgeGetPRTooltip),
    getCIStatus: op(CHANNELS.FORGE_GET_CI_STATUS, handleForgeGetCIStatus),
    getChecks: op(CHANNELS.FORGE_GET_CHECKS, handleForgeGetChecks),
    getDeployments: op(
      CHANNELS.FORGE_GET_DEPLOYMENTS,
      handleForgeGetDeployments,
    ),
    getIssuesByNumbers: op(
      CHANNELS.FORGE_GET_ISSUES_BY_NUMBERS,
      handleForgeGetIssuesByNumbers,
    ),
    getPRsByNumbers: op(
      CHANNELS.FORGE_GET_PRS_BY_NUMBERS,
      handleForgeGetPRsByNumbers,
    ),
    getReferencesByNumbers: op(
      CHANNELS.FORGE_GET_REFERENCES_BY_NUMBERS,
      handleForgeGetReferencesByNumbers,
    ),
    getPRReviewThreads: op(
      CHANNELS.FORGE_GET_PR_REVIEW_THREADS,
      handleForgeGetPRReviewThreads,
    ),
    listIssueComments: op(
      CHANNELS.FORGE_LIST_ISSUE_COMMENTS,
      handleForgeListIssueComments,
    ),
    resolveAuthorAvatar: op(
      CHANNELS.FORGE_RESOLVE_AUTHOR_AVATAR,
      handleForgeResolveAuthorAvatar,
    ),
    getTokenHealth: op(
      CHANNELS.FORGE_GET_TOKEN_HEALTH,
      handleForgeGetTokenHealth,
    ),
    getRateLimitDetails: op(
      CHANNELS.FORGE_GET_RATE_LIMIT_DETAILS,
      handleForgeGetRateLimitDetails,
    ),
  },
});
