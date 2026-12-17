import { z } from "zod";
import type { RepoRef } from "../../../shared/types/forge.js";

/**
 * The reverse request a host sends the Shell driving a project, asking the
 * Shell's own GitHub provider to run one forge operation with the Shell's
 * credential (#18513). The token stays on the Shell: the host sends the
 * operation and its arguments, and gets back only the provider's answer.
 */
export const GITHUB_RELAY_METHOD = "forge.github.v1";

/** Long enough for a paged GitHub read, short of the workspace bridge's own 30s. */
export const GITHUB_RELAY_TIMEOUT_MS = 25_000;

export type GitHubRelayAccess = "read" | "write";

/**
 * Every operation a host may ask a Shell to run, by its path on the provider,
 * and whether it changes anything on GitHub. A path not listed here runs on
 * the host as it always did: URL builders, remote parsing, and the credential
 * and health surface, which each machine keeps for its own credential.
 */
export const GITHUB_RELAY_OPERATIONS: Readonly<Record<string, GitHubRelayAccess>> = {
  listIssues: "read",
  listPRs: "read",
  getIssue: "read",
  getPR: "read",
  findPRByBranch: "read",
  findPRsByBranches: "read",
  getCIStatus: "read",
  getRepoMetadata: "read",
  getRepoActivityProbe: "read",
  "batchLookups.findPRsByNumbers": "read",
  "batchLookups.findIssuesByNumbers": "read",
  "batchLookups.findReferencesByNumbers": "read",
  "batchLookups.getCIStatuses": "read",
  "batchLookups.probeOpenPRList": "read",
  "reviews.getReviewThreads": "read",
  "issueComments.listIssueComments": "read",
  "checks.getChecks": "read",
  "deployments.getDeployments": "read",
  "tooltips.getIssueTooltip": "read",
  "tooltips.getPRTooltip": "read",
  "repoStats.getRepoStats": "read",
  "repoStats.getFirstPageCache": "read",
  "projectHealth.getProjectHealth": "read",
  "identity.getCurrentUser": "read",
  "avatars.resolveAuthorAvatar": "read",
  getRateLimit: "read",
  "healthEvents.getRateLimitDetails": "read",
  createIssue: "write",
  assignIssue: "write",
  unassignIssue: "write",
  closeIssue: "write",
  reopenIssue: "write",
  editIssue: "write",
  addIssueComment: "write",
  addIssueLabel: "write",
  removeIssueLabel: "write",
  createPR: "write",
  closePR: "write",
  reopenPR: "write",
  mergePR: "write",
  convertPRToDraft: "write",
  markPRReadyForReview: "write",
  commentOnPR: "write",
  editPR: "write",
  "reviews.approvePR": "write",
  "reviews.requestChanges": "write",
  "reviews.dismissReview": "write",
  "reviews.requestReviewers": "write",
  "autoMerge.enable": "write",
  "autoMerge.disable": "write",
};

/** The capability objects whose methods appear in {@link GITHUB_RELAY_OPERATIONS}. */
export const GITHUB_RELAY_CAPABILITIES: ReadonlySet<string> = new Set(
  Object.keys(GITHUB_RELAY_OPERATIONS)
    .filter((path) => path.includes("."))
    .map((path) => path.slice(0, path.indexOf(".")))
);

/**
 * Operations that may name no repository: the account's own rate limit, and
 * the signed-in user, which a caller may ask about without one. With no
 * repository they are relayed only for a call a remote view made.
 */
const REPO_OPTIONAL: ReadonlySet<string> = new Set([
  "getRateLimit",
  "healthEvents.getRateLimitDetails",
  "identity.getCurrentUser",
]);

export function repoIsOptional(path: string): boolean {
  return REPO_OPTIONAL.has(path);
}

/**
 * Where the operation's repository argument sits. Every operation names its
 * repository first, except the avatar lookup, whose first argument is an email.
 */
export function repoArgIndex(path: string): number {
  return path === "avatars.resolveAuthorAvatar" ? 1 : 0;
}

/** At most this many arguments: the widest operation takes four. */
const MAX_ARGS = 4;

export const GitHubRelayRequestSchema = z
  .object({
    path: z.string().refine((path) => Object.hasOwn(GITHUB_RELAY_OPERATIONS, path)),
    args: z.array(z.unknown()).max(MAX_ARGS),
  })
  .strict();

export type GitHubRelayRequest = z.infer<typeof GitHubRelayRequestSchema>;

/**
 * The Shell's answer. `no-credential` says the Shell has no GitHub credential
 * for the repository's server. A provider failure is thrown instead, as the
 * error the local call would have thrown.
 */
export type GitHubRelayAnswer =
  | { ok: true; value: unknown }
  | { ok: false; reason: "no-credential" };

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
// A hostname with an optional port: the API host the provider resolves the token for.
const HOST = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/;

/**
 * The repository a relayed operation names, checked and reduced to the fields
 * a network call reads (the GitHub provider reads no `rawData`). The host's
 * checkout path stays on the host: it means nothing on the Shell, and the
 * Shell's own caches must not record it.
 */
export function relayRepoRef(value: unknown): RepoRef | null {
  if (!value || typeof value !== "object") return null;
  const { host, owner, repo } = value as Record<string, unknown>;
  if (typeof host !== "string" || !HOST.test(host)) return null;
  if (typeof owner !== "string" || !NAME.test(owner)) return null;
  if (typeof repo !== "string" || !NAME.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return { host, owner, repo, rawData: null };
}

/**
 * What the host tells the person when the Shell their window is on has no
 * GitHub credential. Worded as the provider's own "token not configured" so
 * the renderer offers to configure one.
 */
export function noShellCredentialMessage(host: string): string {
  const server = host.toLowerCase() === "github.com" ? "" : ` for ${host}`;
  return `GitHub token not configured${server} on the computer you're working from. Add one under Settings, Code forge.`;
}
