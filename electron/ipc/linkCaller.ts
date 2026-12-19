import { AsyncLocalStorage } from "node:async_hooks";
import type { ClientEndpoint } from "./endpoint.js";

const storage = new AsyncLocalStorage<ClientEndpoint>();

/** Run `fn` as the answer to a call that arrived over a link from `endpoint`. */
export function runAsLinkCall<T>(endpoint: ClientEndpoint, fn: () => T): T {
  return storage.run(endpoint, fn);
}

/**
 * The remote view whose call this work answers, or null for work no link call
 * started (a local window's, a poll, a viewless MCP read). Work a call starts
 * keeps its caller after the call returns, so anything shared between callers
 * must key on it rather than trust it.
 */
export function currentLinkCaller(): ClientEndpoint | null {
  return storage.getStore() ?? null;
}
