import {
  MCP_DEDUP_ALLOWLIST,
  MCP_DEDUP_TTL_MS,
  MCP_DEDUP_MAX_ENTRIES_PER_SESSION,
  MCP_DEDUP_KEY_COLLISION_CODE,
  buildToolError,
} from "./shared.js";
import {
  buildDedupKey,
  canonicalArgsHash,
  readDedupCache,
  type DedupOpenedPanel,
  type CallToolResultLike,
} from "./sessionDedup.js";
import type { SessionStore } from "./sessionStore.js";
import type { ActionDispatchResult } from "../../../shared/types/actions.js";
import type { CallAuditWriter, CallFacts, CallGate } from "./sessionCallFacts.js";

/**
 * Tools whose whole effect is the panel, so a repeat after the caller closed
 * it is a new launch. The others also make a worktree, which running them
 * again would double.
 */
const PANEL_ONLY_LAUNCH_TOOLS: ReadonlySet<string> = new Set(["agent.launch", "terminal.new"]);

/** Tools that answer with the one panel they opened. */
const PANEL_LAUNCH_TOOLS: ReadonlySet<string> = new Set([
  ...PANEL_ONLY_LAUNCH_TOOLS,
  "agent.launchInNewWorktree",
  "workflow.startWorkOnIssue",
]);

function openedPanelOf(
  actionId: string,
  value: ActionDispatchResult | undefined,
  mark: number
): DedupOpenedPanel | undefined {
  if (!PANEL_LAUNCH_TOOLS.has(actionId) || value?.ok !== true) return undefined;
  const result = value.result as { terminalId?: unknown; worktreeId?: unknown } | null | undefined;
  const terminalId = result?.terminalId;
  if (typeof terminalId !== "string" || terminalId.length === 0) return undefined;
  const worktreeId = result?.worktreeId;
  return {
    terminalId,
    mark,
    ...(typeof worktreeId === "string" ? { worktreeId } : {}),
  };
}

function closedPanelRefusal(actionId: string, opened: DedupOpenedPanel, keyed: boolean) {
  const again =
    "repeat the call with a new `requestKey` argument (any short string)" +
    (keyed ? "." : ", or change any other argument.");
  const next = PANEL_ONLY_LAUNCH_TOOLS.has(actionId)
    ? `To launch again, ${again}`
    : `${
        opened.worktreeId !== undefined
          ? `Closing it left its worktree '${opened.worktreeId}' in place`
          : "Closing it left the worktree in place"
      }: unless that was deleted since, start an agent there with agent.launch and its worktreeId. To run everything again, ${again}`;
  return {
    code: "NOT_FOUND" as const,
    message:
      `Nothing was launched. This repeats an earlier '${actionId}' call, and the panel that call opened, ` +
      `'${opened.terminalId}', has since closed or its process has ended. ${next}`,
    details: { actionId, terminalId: opened.terminalId },
  };
}

/**
 * A duplicate of a creation call this session already made, answered without
 * dispatching (#7531): the cached result, the shared in-flight one, or a key
 * collision. Otherwise the key the call registers its own answer under.
 */
export type CallDedupLookup =
  | CallGate<{ readonly dedupKey: string | undefined; readonly argsHash: string | undefined }>
  | { readonly kind: "await"; readonly promise: Promise<CallToolResultLike> };

export function lookupCallDedup(
  sessionStore: Pick<SessionStore, "dedupResultCache" | "dedupInFlight" | "closedPanels">,
  facts: CallFacts,
  appendAuditRecord: CallAuditWriter
): CallDedupLookup {
  const { sessionId, actionId, args, requestKey, tier, startedAt, capturedTurnId } = facts;
  // Idempotency dedup for the creation-tool allowlist. Same-moment duplicates
  // share the original Promise (singleflight); post-completion duplicates
  // within MCP_DEDUP_TTL_MS return the cached result without redispatching.
  // Keyed by `requestKey` if the caller supplied one, otherwise a hash of
  // `(actionId, args)`. See #7531.
  let dedupKey: string | undefined;
  let argsHash: string | undefined;
  if (MCP_DEDUP_ALLOWLIST.has(actionId)) {
    dedupKey = buildDedupKey(actionId, requestKey, args);
    argsHash = canonicalArgsHash(actionId, args);

    const resultCache = sessionStore.dedupResultCache.get(sessionId);
    if (resultCache) {
      let cachedEntry = readDedupCache(resultCache, dedupKey, Date.now());
      const opened = cachedEntry?.argsHash === argsHash ? cachedEntry.opened : undefined;
      const closed =
        opened && sessionStore.closedPanels.closedSince(opened.terminalId, opened.mark);
      if (opened !== undefined && closed !== undefined) {
        // Only a close the caller made says it wants another. A panel also goes
        // to the trash when its command finishes, and a late retry of that call
        // must not run the command twice.
        if (
          closed.bySession === sessionId &&
          requestKey === undefined &&
          PANEL_ONLY_LAUNCH_TOOLS.has(actionId)
        ) {
          // Left in the cache for the launch to replace: one that is refused, or
          // fails, must not lose the answer an undone close makes good again.
          cachedEntry = undefined;
        } else {
          const error = closedPanelRefusal(actionId, opened, requestKey !== undefined);
          try {
            appendAuditRecord({
              toolId: actionId,
              sessionId,
              tier,
              args,
              durationMs: Date.now() - startedAt,
              startedAt,
              outcome: { kind: "result", value: { ok: false, error } },
              capturedTurnId,
            });
          } catch (err) {
            console.error("[MCP] Failed to append audit record:", err);
          }
          return { kind: "return", result: buildToolError(error) };
        }
      }
      if (cachedEntry) {
        if (cachedEntry.argsHash !== argsHash) {
          try {
            appendAuditRecord({
              toolId: actionId,
              sessionId,
              tier,
              args,
              durationMs: Date.now() - startedAt,
              startedAt,
              outcome: { kind: "collision" },
              capturedTurnId,
            });
          } catch (err) {
            console.error("[MCP] Failed to append audit record:", err);
          }
          return {
            kind: "return",
            result: buildToolError({
              code: MCP_DEDUP_KEY_COLLISION_CODE,
              message:
                "Idempotency key collision: the same requestKey was used with different arguments.",
              details: { actionId, requestKey },
            }),
          };
        }
        try {
          appendAuditRecord({
            toolId: actionId,
            sessionId,
            tier,
            args,
            durationMs: Date.now() - startedAt,
            startedAt,
            outcome: { kind: "dedup" },
            capturedTurnId,
          });
        } catch (err) {
          console.error("[MCP] Failed to append audit record:", err);
        }
        return { kind: "return", result: cachedEntry.result };
      }
    }

    const inFlightForSession = sessionStore.dedupInFlight.get(sessionId);
    const sharedEntry = inFlightForSession?.get(dedupKey);
    if (sharedEntry) {
      if (sharedEntry.argsHash !== argsHash) {
        try {
          appendAuditRecord({
            toolId: actionId,
            sessionId,
            tier,
            args,
            durationMs: Date.now() - startedAt,
            startedAt,
            outcome: { kind: "collision" },
            capturedTurnId,
          });
        } catch (err) {
          console.error("[MCP] Failed to append audit record:", err);
        }
        return {
          kind: "return",
          result: buildToolError({
            code: MCP_DEDUP_KEY_COLLISION_CODE,
            message:
              "Idempotency key collision: the same requestKey was used with different arguments.",
            details: { actionId, requestKey },
          }),
        };
      }
      try {
        appendAuditRecord({
          toolId: actionId,
          sessionId,
          tier,
          args,
          durationMs: Date.now() - startedAt,
          startedAt,
          outcome: { kind: "dedup" },
          capturedTurnId,
        });
      } catch (err) {
        console.error("[MCP] Failed to append audit record:", err);
      }
      return { kind: "await", promise: sharedEntry.promise };
    }
  }

  return { kind: "continue", value: { dedupKey, argsHash } };
}

/**
 * Share this call's answer with its duplicates while it runs, and keep it for
 * {@link MCP_DEDUP_TTL_MS} once it succeeds (#7531). `succeeded` and
 * `dispatched`, what the action itself reported, are read when the answer
 * settles.
 */
export function registerCallDedup(
  sessionStore: Pick<SessionStore, "dedupResultCache" | "dedupInFlight" | "closedPanels">,
  sessionId: string,
  actionId: string,
  dedupKey: string,
  argsHash: string,
  answerPromise: Promise<CallToolResultLike>,
  succeeded: () => boolean,
  dispatched: () => ActionDispatchResult | undefined
): void {
  const mark = sessionStore.closedPanels.mark();
  let inFlight = sessionStore.dedupInFlight.get(sessionId);
  if (!inFlight) {
    inFlight = new Map();
    sessionStore.dedupInFlight.set(sessionId, inFlight);
  }
  const ownedInFlight = inFlight;
  const cleanupKey = dedupKey;
  const ownedArgsHash = argsHash;
  ownedInFlight.set(cleanupKey, { promise: answerPromise, argsHash: ownedArgsHash });

  answerPromise.then(
    (result) => {
      // Session-liveness guard: drain() clears `dedupInFlight` up-front,
      // so a torn-down session leaves `liveInFlight` undefined and we
      // skip both cleanup and caching. Same protection if the session
      // was recreated under the same id (different Map identity).
      const liveInFlight = sessionStore.dedupInFlight.get(sessionId);
      if (liveInFlight !== ownedInFlight) return;

      ownedInFlight.delete(cleanupKey);
      if (ownedInFlight.size === 0) {
        sessionStore.dedupInFlight.delete(sessionId);
      }

      // Cache only successful results — transient failures must retry.
      if (succeeded()) {
        let cache = sessionStore.dedupResultCache.get(sessionId);
        if (!cache) {
          cache = new Map();
          sessionStore.dedupResultCache.set(sessionId, cache);
        }
        const opened = openedPanelOf(actionId, dispatched(), mark);
        if (opened !== undefined) sessionStore.closedPanels.noteLaunched(opened.terminalId, mark);
        // Out first, so an answer that replaces a stale one is evicted by its own age.
        cache.delete(cleanupKey);
        cache.set(cleanupKey, {
          result,
          expiresAt: Date.now() + MCP_DEDUP_TTL_MS,
          argsHash: ownedArgsHash,
          ...(opened !== undefined ? { opened } : {}),
        });
        // FIFO-evict the oldest entries when the per-session cap is
        // exceeded. Map iteration is insertion-order, so the first key
        // returned by `.keys()` is the oldest still-living entry.
        while (cache.size > MCP_DEDUP_MAX_ENTRIES_PER_SESSION) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      }
    },
    () => {
      const liveInFlight = sessionStore.dedupInFlight.get(sessionId);
      if (liveInFlight !== ownedInFlight) return;
      ownedInFlight.delete(cleanupKey);
      if (ownedInFlight.size === 0) {
        sessionStore.dedupInFlight.delete(sessionId);
      }
    }
  );
}
