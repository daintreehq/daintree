import type { AnyForgeProviderImpl, RepoRef } from "../../../shared/types/forge.js";
import { BUILTIN_GITHUB_PROVIDER_ID } from "../../../shared/utils/forgeProviderIds.js";
import type { ClientEndpoint } from "../../ipc/endpoint.js";
import { currentLinkCaller } from "../../ipc/linkCaller.js";
import {
  setForgeProviderImplRouter,
  type ForgeProviderImplRouter,
} from "../../services/forgeProviderRegistry.js";
import { AppError } from "../../utils/errorTypes.js";
import {
  GITHUB_RELAY_CAPABILITIES,
  GITHUB_RELAY_METHOD,
  GITHUB_RELAY_OPERATIONS,
  GITHUB_RELAY_TIMEOUT_MS,
  noShellCredentialMessage,
  relayRepoRef,
  repoArgIndex,
  repoIsOptional,
  type GitHubRelayAnswer,
} from "./githubRelay.js";

export interface GitHubHostRelayDeps {
  /**
   * The remote view driving the project rooted at `projectPath`, or null when
   * nobody on another machine drives it right now (a window here does, the
   * project is vacant, or its driver stepped away).
   */
  remoteDriverFor(projectPath: string): Promise<ClientEndpoint | null>;
  /** The remote view whose call this work answers; defaults to the link call in progress. */
  caller?: () => ClientEndpoint | null;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
}

function isAnswer(value: unknown): value is GitHubRelayAnswer {
  if (!value || typeof value !== "object") return false;
  const answer = value as { ok?: unknown; reason?: unknown };
  return answer.ok === true || (answer.ok === false && answer.reason === "no-credential");
}

function isRemoteView(endpoint: ClientEndpoint | null): endpoint is ClientEndpoint {
  return endpoint !== null && endpoint.kind === "remote-view" && !endpoint.isClosed();
}

/**
 * Host side of #18513. GitHub operations for a project worked on from another
 * machine are made by that machine's Shell, with its credential: the host
 * sends the operation, never a token, and the Shell's token never comes here.
 *
 * The Shell that answers is the one whose view made the call; work no remote
 * call started (background polling, viewless MCP reads) goes to the Shell
 * driving the project. With no Shell in either role, the host's own credential
 * answers, the fallback for a host nobody is connected to. A connected Shell
 * with no GitHub credential gets an error saying so, never the host's
 * account. A Shell from before the relay leaves the host answering as it
 * always did.
 */
export function createGitHubHostRouter(deps: GitHubHostRelayDeps): ForgeProviderImplRouter {
  const routed = new WeakMap<object, AnyForgeProviderImpl>();
  const caller = deps.caller ?? currentLinkCaller;

  async function shellFor(repo: unknown, write = false): Promise<ClientEndpoint | null> {
    const asking = caller();
    if (asking !== null && asking.kind === "remote-view") {
      if (!asking.isClosed()) return asking;
      // A change asked for from a window that has since closed is never made
      // with another machine's account instead.
      if (write) {
        throw new AppError({
          code: "HOST_DISCONNECTED",
          message: "The window that asked for this GitHub change has closed",
        });
      }
    }
    const projectPath = (repo as Partial<RepoRef> | null | undefined)?.projectPath;
    if (typeof projectPath !== "string" || projectPath.length === 0) return null;
    const driver = await deps.remoteDriverFor(projectPath);
    return isRemoteView(driver) ? driver : null;
  }

  async function call(path: string, args: unknown[], local: () => unknown): Promise<unknown> {
    const index = repoArgIndex(path);
    const named = args[index];
    const repo = named === undefined && repoIsOptional(path) ? undefined : relayRepoRef(named);
    // A repository this can't describe safely stays with the host's provider.
    if (repo === null) return local();
    const shell = await shellFor(named, GITHUB_RELAY_OPERATIONS[path] === "write");
    if (!shell) return local();
    const sent = args.map((arg, i) => (i === index ? repo : arg));
    let answer: unknown;
    try {
      answer = await shell.request(
        GITHUB_RELAY_METHOD,
        { path, args: sent },
        { timeoutMs: GITHUB_RELAY_TIMEOUT_MS }
      );
    } catch (error) {
      // A Shell from before the relay has no handler for it.
      if (errorCode(error) === "UNSUPPORTED") return local();
      throw error;
    }
    if (!isAnswer(answer)) throw new Error("The connected Shell sent an unreadable GitHub answer");
    if (!answer.ok) {
      throw new AppError({
        code: "PERMISSION",
        message: noShellCredentialMessage(repo?.host ?? "github.com"),
      });
    }
    return answer.value;
  }

  function wrap(target: object, capability: string | null): object {
    const wrappers = new Map<string, unknown>();
    return new Proxy(target, {
      get(object, key) {
        const value: unknown = Reflect.get(object, key);
        if (typeof key !== "string") return value;
        const cached = wrappers.get(key);
        if (cached !== undefined) return cached;
        const path = capability === null ? key : `${capability}.${key}`;
        let wrapped: unknown;
        if (typeof value === "function" && Object.hasOwn(GITHUB_RELAY_OPERATIONS, path)) {
          const method = value as (...args: unknown[]) => unknown;
          wrapped = (...args: unknown[]) => call(path, args, () => method.apply(object, args));
        } else if (
          capability === null &&
          GITHUB_RELAY_CAPABILITIES.has(key) &&
          value !== null &&
          typeof value === "object"
        ) {
          wrapped = wrap(value, key);
        } else {
          return value;
        }
        wrappers.set(key, wrapped);
        return wrapped;
      },
    });
  }

  return {
    route(namespacedId, impl) {
      if (namespacedId !== BUILTIN_GITHUB_PROVIDER_ID) return impl;
      let wrapped = routed.get(impl);
      if (!wrapped) {
        wrapped = wrap(impl, null) as AnyForgeProviderImpl;
        routed.set(impl, wrapped);
      }
      return wrapped;
    },
    async runsElsewhere(namespacedId, repo) {
      if (namespacedId !== BUILTIN_GITHUB_PROVIDER_ID) return false;
      return (await shellFor(repo)) !== null;
    },
  };
}

/** Host-mode boot hook: GitHub requests for remotely worked projects go to their Shell. */
export function installGitHubHostRelay(deps: GitHubHostRelayDeps): () => void {
  return setForgeProviderImplRouter(createGitHubHostRouter(deps));
}
