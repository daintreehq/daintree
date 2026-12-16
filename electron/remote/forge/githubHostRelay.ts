import type {
  AnyForgeProviderImpl,
  RepoRef,
} from "../../../shared/types/forge.js";
import { BUILTIN_GITHUB_PROVIDER_ID } from "../../../shared/utils/forgeProviderIds.js";
import type { ClientEndpoint } from "../../ipc/endpoint.js";
import {
  setForgeProviderImplRouter,
  type ForgeProviderImplRouter,
} from "../../services/forgeProviderRegistry.js";
import {
  GITHUB_RELAY_CAPABILITIES,
  GITHUB_RELAY_METHOD,
  GITHUB_RELAY_OPERATIONS,
  GITHUB_RELAY_TIMEOUT_MS,
  relayRepoRef,
  repoArgIndex,
  type GitHubRelayAnswer,
} from "./githubRelay.js";

export interface GitHubHostRelayDeps {
  /**
   * The remote view driving the project rooted at `projectPath`, or null when
   * nobody on another machine drives it right now (a window here does, the
   * project is vacant, or its driver stepped away).
   */
  remoteDriverFor(projectPath: string): Promise<ClientEndpoint | null>;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object"
    ? (error as { code?: unknown }).code
    : undefined;
}

function isAnswer(value: unknown): value is GitHubRelayAnswer {
  if (!value || typeof value !== "object") return false;
  const answer = value as { ok?: unknown; reason?: unknown };
  return (
    answer.ok === true ||
    (answer.ok === false && answer.reason === "no-credential")
  );
}

/**
 * Host side of #18513. GitHub operations for a project driven from another
 * machine are made by that machine's Shell, with its credential: the host
 * sends the operation, never a token, and the Shell's token never comes here.
 *
 * The host's own credential, if it has one, is the fallback: it answers for a
 * project nobody drives from elsewhere (background polling and viewless MCP
 * reads with no Shell attached), for a Shell with no GitHub credential, and
 * for a Shell from before the relay. With neither, the call fails with the
 * provider's own "not configured" error, never an empty answer.
 */
export function createGitHubHostRouter(
  deps: GitHubHostRelayDeps,
): ForgeProviderImplRouter {
  const routed = new WeakMap<object, AnyForgeProviderImpl>();

  async function driverFor(repo: unknown): Promise<ClientEndpoint | null> {
    const projectPath = (repo as Partial<RepoRef> | null | undefined)
      ?.projectPath;
    if (typeof projectPath !== "string" || projectPath.length === 0)
      return null;
    return deps.remoteDriverFor(projectPath);
  }

  async function call(
    path: string,
    args: unknown[],
    local: () => unknown,
  ): Promise<unknown> {
    const index = repoArgIndex(path);
    const driver = await driverFor(args[index]);
    if (!driver) return local();
    const repo = relayRepoRef(args[index]);
    if (!repo) return local();
    const sent = args.map((arg, i) => (i === index ? repo : arg));
    let answer: unknown;
    try {
      answer = await driver.request(
        GITHUB_RELAY_METHOD,
        { path, args: sent },
        { timeoutMs: GITHUB_RELAY_TIMEOUT_MS },
      );
    } catch (error) {
      // A Shell from before the relay has no handler for it.
      if (errorCode(error) === "UNSUPPORTED") return local();
      throw error;
    }
    if (!isAnswer(answer))
      throw new Error("The connected Shell sent an unreadable GitHub answer");
    if (!answer.ok) return local();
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
        if (
          typeof value === "function" &&
          Object.hasOwn(GITHUB_RELAY_OPERATIONS, path)
        ) {
          const method = value as (...args: unknown[]) => unknown;
          wrapped = (...args: unknown[]) =>
            call(path, args, () => method.apply(object, args));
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
      return (await driverFor(repo)) !== null;
    },
  };
}

/** Host-mode boot hook: GitHub requests for remotely driven projects go to their Shell. */
export function installGitHubHostRelay(deps: GitHubHostRelayDeps): () => void {
  return setForgeProviderImplRouter(createGitHubHostRouter(deps));
}
