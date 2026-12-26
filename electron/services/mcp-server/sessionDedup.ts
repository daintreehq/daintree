import { createHash } from "node:crypto";

/**
 * Per-session idempotency dedup state for the MCP creation-tool allowlist.
 *
 * Two phases:
 * - `inFlight`: a same-moment duplicate (the second call arrives while the
 *   first is still pending) gets the original Promise via singleflight, so
 *   `dispatchAction` runs exactly once.
 * - `resultCache`: after the first call completes successfully the result is
 *   cached for `MCP_DEDUP_TTL_MS` so a redispatched-after-completion
 *   duplicate also returns the original result without re-running the
 *   side-effect.
 *
 * Stored on `SessionStore` per session so teardown (drain/idle expiry) can
 * clear them in one place.
 */
export type CallToolResultLike = import("@modelcontextprotocol/sdk/types.js").CallToolResult;

export interface DedupCacheEntry {
  result: CallToolResultLike;
  expiresAt: number;
  argsHash: string;
  /** The one panel the call opened, so its answer isn't replayed once that closed (#18577). */
  opened?: DedupOpenedPanel;
}

export interface DedupOpenedPanel {
  terminalId: string;
  /** The worktree the answer names, for the refusal's wording. */
  worktreeId?: string;
  /** The panel is all the call made and no `requestKey` pins it: closing it ends the call. */
  endsWithPanel: boolean;
  /** A plugin launched under the id since, so what is open there is not this call's panel. */
  superseded?: boolean;
}

export interface DedupInFlightEntry {
  promise: Promise<CallToolResultLike>;
  argsHash: string;
  /** Ids plugins launched under meanwhile; this call's panel may be one that had ended. */
  takenIds?: Set<string>;
}

/**
 * Build the dedup key for a tool call. If the caller supplied a non-empty
 * `requestKey` we trust them and prefix with the action ID so the same
 * key on a different action doesn't collide. Otherwise we hash the canonical
 * serialization of `(actionId, args)`.
 */
export function buildDedupKey(
  actionId: string,
  requestKey: string | undefined,
  args: unknown
): string {
  if (typeof requestKey === "string" && requestKey.length > 0) {
    return `${actionId}:rk:${requestKey}`;
  }
  return `${actionId}:auto:${canonicalArgsHash(actionId, args)}`;
}

/**
 * SHA-256 hex of `actionId\0sortedJson(args)`. Object keys are sorted
 * recursively so two calls with the same logical args but different key
 * insertion orders dedupe to the same key. Arrays preserve order.
 */
export function canonicalArgsHash(actionId: string, args: unknown): string {
  const canonical = canonicalStringify(args);
  return createHash("sha256").update(`${actionId}\x00${canonical}`).digest("hex");
}

function canonicalStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      const record = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(record).sort()) {
        sorted[k] = record[k];
      }
      return sorted;
    }
    return v;
  });
}

/**
 * Look up a non-expired cached result. Returns undefined if absent or
 * expired (also evicts the expired entry as a side effect).
 */
export function readDedupCache(
  cache: Map<string, DedupCacheEntry>,
  key: string,
  now: number
): DedupCacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  return entry;
}
