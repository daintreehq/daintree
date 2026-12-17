import type { AnyForgeProviderImpl } from "../../../shared/types/forge.js";
import { parseHostScopedKey, type HostId } from "../../../shared/types/remoteHosts.js";
import { BUILTIN_GITHUB_PROVIDER_ID } from "../../../shared/utils/forgeProviderIds.js";
import { CHANNELS } from "../../ipc/channels.js";
import { getUnroutedForgeProviderImpl } from "../../services/forgeProviderRegistry.js";
import { AppError } from "../../utils/errorTypes.js";
import {
  getProjectForWebContents,
  resolveLiveWebContents,
} from "../../window/webContentsRegistry.js";
import type { ViewReverseRequest } from "../client/RemoteHostManager.js";
import { interceptForwardedInvokes } from "../client/RemoteRouter.js";
import { registerReverseRequestMethod } from "../client/reverseRequests.js";
import {
  GITHUB_RELAY_METHOD,
  GITHUB_RELAY_OPERATIONS,
  GitHubRelayRequestSchema,
  relayRepoRef,
  repoArgIndex,
  repoIsOptional,
  type GitHubRelayAnswer,
} from "./githubRelay.js";

/**
 * The forge channels that change something on GitHub. While a view here has
 * one of them in flight to a host, that host may ask this machine to make
 * GitHub writes; otherwise it may only read.
 */
export const FORGE_WRITE_CHANNELS: ReadonlySet<string> = new Set([
  CHANNELS.FORGE_CREATE_ISSUE,
  CHANNELS.FORGE_ASSIGN_ISSUE,
  CHANNELS.FORGE_UNASSIGN_ISSUE,
  CHANNELS.FORGE_CLOSE_ISSUE,
  CHANNELS.FORGE_REOPEN_ISSUE,
  CHANNELS.FORGE_EDIT_ISSUE,
  CHANNELS.FORGE_ADD_ISSUE_COMMENT,
  CHANNELS.FORGE_ADD_ISSUE_LABEL,
  CHANNELS.FORGE_REMOVE_ISSUE_LABEL,
  CHANNELS.FORGE_CREATE_PR,
  CHANNELS.FORGE_CLOSE_PR,
  CHANNELS.FORGE_REOPEN_PR,
  CHANNELS.FORGE_MERGE_PR,
  CHANNELS.FORGE_ENABLE_AUTO_MERGE,
  CHANNELS.FORGE_DISABLE_AUTO_MERGE,
  CHANNELS.FORGE_CONVERT_PR_TO_DRAFT,
  CHANNELS.FORGE_MARK_PR_READY_FOR_REVIEW,
  CHANNELS.FORGE_COMMENT_ON_PR,
  CHANNELS.FORGE_EDIT_PR,
  CHANNELS.FORGE_APPROVE_PR,
  CHANNELS.FORGE_REQUEST_CHANGES,
  CHANNELS.FORGE_DISMISS_REVIEW,
  CHANNELS.FORGE_REQUEST_REVIEWERS,
]);

/** Forge writes this machine's views have in flight, per view and the host it sent them to. */
const writesInFlight = new Map<string, number>();

function writeKey(hostId: HostId, webContentsId: number): string {
  return `${hostId}\0${webContentsId}`;
}

/**
 * Note a forge write the view `webContentsId` here sent `hostId`, for as long
 * as it is in flight. Returns its release, which is safe to call more than once.
 */
export function expectForgeWrite(hostId: HostId, webContentsId: number): () => void {
  const key = writeKey(hostId, webContentsId);
  writesInFlight.set(key, (writesInFlight.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (writesInFlight.get(key) ?? 1) - 1;
    if (left > 0) writesInFlight.set(key, left);
    else writesInFlight.delete(key);
  };
}

export interface GitHubShellRelayDeps {
  /** This machine's own GitHub provider, activated if it has to be; never routed. */
  resolveImpl(): Promise<AnyForgeProviderImpl | undefined>;
}

async function defaultResolveImpl(): Promise<AnyForgeProviderImpl | undefined> {
  const { getImplForNamespaceActivating } = await import("../../ipc/handlers/forgeResolution.js");
  await getImplForNamespaceActivating(BUILTIN_GITHUB_PROVIDER_ID);
  return getUnroutedForgeProviderImpl(BUILTIN_GITHUB_PROVIDER_ID);
}

function refuse(message: string, code: "VALIDATION" | "PERMISSION" = "VALIDATION"): AppError {
  return new AppError({ code, message });
}

/** A host asks only through a view of its own that is still showing one of its projects. */
function requireHostView(request: ViewReverseRequest): void {
  if (!resolveLiveWebContents(request.webContentsId)) {
    throw new AppError({
      code: "HOST_DISCONNECTED",
      message: "The view has gone away",
    });
  }
  const viewKey = getProjectForWebContents(request.webContentsId);
  if (viewKey === null) throw refuse("The view shows no project");
  if (parseHostScopedKey(viewKey).hostId !== request.hostId) {
    throw refuse("The view belongs to another host");
  }
}

function operation(
  impl: AnyForgeProviderImpl,
  path: string
): { target: object; method: (...args: unknown[]) => unknown } | null {
  const dot = path.indexOf(".");
  const target: unknown =
    dot === -1 ? impl : (impl as unknown as Record<string, unknown>)[path.slice(0, dot)];
  if (!target || typeof target !== "object") return null;
  const method = (target as Record<string, unknown>)[dot === -1 ? path : path.slice(dot + 1)];
  return typeof method === "function"
    ? { target, method: method as (...args: unknown[]) => unknown }
    : null;
}

/**
 * Answer one GitHub operation a host asked for, with this machine's
 * credential. Reads are answered for any view here bound to that host; a
 * write only through a view that is sending that host a forge write, so a
 * host can't change anything on GitHub that nobody here asked for.
 */
export async function answerGitHubRelay(
  request: ViewReverseRequest,
  deps: GitHubShellRelayDeps = { resolveImpl: defaultResolveImpl }
): Promise<GitHubRelayAnswer> {
  const parsed = GitHubRelayRequestSchema.safeParse(request.payload);
  if (!parsed.success) throw refuse("Malformed GitHub request");
  const { path, args } = parsed.data;
  requireHostView(request);
  if (
    GITHUB_RELAY_OPERATIONS[path] === "write" &&
    !writesInFlight.has(writeKey(request.hostId, request.webContentsId))
  ) {
    throw refuse(
      "GitHub changes for a host's project are made only when a window on this computer asks for them",
      "PERMISSION"
    );
  }
  const index = repoArgIndex(path);
  const named = args[index];
  const repo = named === undefined && repoIsOptional(path) ? undefined : relayRepoRef(named);
  if (repo === null) throw refuse("Malformed repository");

  const impl = await deps.resolveImpl();
  if (!impl) return { ok: false, reason: "no-credential" };
  const credentials = await impl.getCredentials().catch(() => null);
  if (!credentials) return { ok: false, reason: "no-credential" };
  const op = operation(impl, path);
  if (!op) throw new AppError({ code: "UNSUPPORTED", message: `GitHub can't ${path}` });
  const callArgs = args.map((arg, i) => (i === index ? repo : arg));
  try {
    return { ok: true, value: await op.method.apply(op.target, callArgs) };
  } catch (error) {
    // A credential for one GitHub server isn't one for another: a github.com
    // token can't answer for an Enterprise Server repository, or the reverse.
    if (isMissingTokenError(error)) return { ok: false, reason: "no-credential" };
    throw error;
  }
}

/** The GitHub provider's own "no token for this server" failure (`missingTokenMessage`). */
function isMissingTokenError(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return (
    typeof message === "string" &&
    /^(GitHub token not configured\.|No GitHub token for \S+\.)/.test(message)
  );
}

/** Shell-side boot hook: answer hosts' GitHub operations with this machine's credential. */
export function installGitHubShellRelay(
  deps: GitHubShellRelayDeps = { resolveImpl: defaultResolveImpl }
): () => void {
  const disposers = [
    registerReverseRequestMethod(GITHUB_RELAY_METHOD, (request) =>
      answerGitHubRelay(request, deps)
    ),
    interceptForwardedInvokes(({ hostId, webContentsId, channel }) =>
      FORGE_WRITE_CHANNELS.has(channel) ? expectForgeWrite(hostId, webContentsId) : undefined
    ),
  ];
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
  };
}

/** @internal Tests only. */
export function _resetForgeWritesInFlightForTesting(): void {
  writesInFlight.clear();
}
