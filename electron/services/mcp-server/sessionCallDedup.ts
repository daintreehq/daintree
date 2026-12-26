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
  type DedupInFlightEntry,
  type DedupOpenedPanel,
  type CallToolResultLike,
} from "./sessionDedup.js";
import type { SessionStore } from "./sessionStore.js";
import type { ActionDispatchResult } from "../../../shared/types/actions.js";
import type { CallAuditWriter, CallFacts, CallGate } from "./sessionCallFacts.js";

/** Tools whose answer names the one panel they opened, and whether it is all they made. */
const PANEL_LAUNCH_TOOLS: ReadonlyMap<string, { panelOnly: boolean }> = new Map([
  ["agent.launch", { panelOnly: true }],
  ["terminal.new", { panelOnly: true }],
  ["agent.launchInNewWorktree", { panelOnly: false }],
  ["workflow.startWorkOnIssue", { panelOnly: false }],
]);

function openedPanelOf(
  { actionId, requestKey }: CallFacts,
  value: ActionDispatchResult | undefined
): DedupOpenedPanel | undefined {
  const tool = PANEL_LAUNCH_TOOLS.get(actionId);
  if (tool === undefined || value?.ok !== true) return undefined;
  const result = value.result as { terminalId?: unknown; worktreeId?: unknown } | null | undefined;
  const terminalId = result?.terminalId;
  if (typeof terminalId !== "string" || terminalId.length === 0) return undefined;
  const worktreeId = result?.worktreeId;
  return {
    terminalId,
    endsWithPanel: tool.panelOnly && requestKey === undefined,
    ...(typeof worktreeId === "string" ? { worktreeId } : {}),
  };
}

/**
 * Drop this session's launches whose panels it just closed itself, so the same
 * call again is a new launch and not a retry (#18577). Only its own close says
 * that: a panel also closes when its command finishes, and a late retry of that
 * call must not run the command twice.
 */
export function forgetClosedLaunches(
  sessionStore: Pick<SessionStore, "dedupResultCache">,
  sessionId: string,
  closedIds: readonly unknown[]
): void {
  const cache = sessionStore.dedupResultCache.get(sessionId);
  if (cache === undefined) return;
  for (const [key, { opened }] of cache) {
    if (opened === undefined || !opened.endsWithPanel || opened.superseded === true) continue;
    if (closedIds.includes(opened.terminalId)) cache.delete(key);
  }
}

/**
 * Whether an answer still kept for a duplicate names `terminalId`. No other
 * launch may take the id meanwhile, or that answer would come to name a panel
 * its call never opened (#18577).
 */
export function isLaunchRemembered(
  sessionStore: Pick<SessionStore, "dedupResultCache">,
  terminalId: string
): boolean {
  const now = Date.now();
  for (const cache of sessionStore.dedupResultCache.values()) {
    for (const { opened, expiresAt } of cache.values()) {
      if (opened?.terminalId === terminalId && expiresAt > now) return true;
    }
  }
  return false;
}

/**
 * A plugin's launch, which {@link isLaunchRemembered} can't refuse, opened a
 * panel under `terminalId`: every earlier launch under it opened another.
 */
export function supersedeLaunchesUnder(
  sessionStore: Pick<SessionStore, "dedupResultCache" | "dedupInFlight">,
  terminalId: string
): void {
  for (const inFlight of sessionStore.dedupInFlight.values()) {
    for (const entry of inFlight.values()) (entry.takenIds ??= new Set()).add(terminalId);
  }
  for (const cache of sessionStore.dedupResultCache.values()) {
    for (const { opened } of cache.values()) {
      if (opened?.terminalId === terminalId) opened.superseded = true;
    }
  }
}

function closedPanelRefusal({ actionId, args, requestKey }: CallFacts, opened: DedupOpenedPanel) {
  const namesPanel = (args as { requestedId?: unknown } | null | undefined)?.requestedId != null;
  const again =
    "repeat the call with a new `requestKey` argument (any short string)" +
    (namesPanel
      ? " and without `requestedId`, or with another one."
      : requestKey !== undefined
        ? "."
        : ", or change any other argument.");
  const next =
    PANEL_LAUNCH_TOOLS.get(actionId)?.panelOnly === true
      ? `To launch again, ${again}`
      : `Closing it left ${
          opened.worktreeId !== undefined ? `its worktree '${opened.worktreeId}'` : "the worktree"
        } in place: unless that was deleted since, start an agent there with agent.launch and its worktreeId. To run everything again, ${again}`;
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
  sessionStore: Pick<SessionStore, "dedupResultCache" | "dedupInFlight" | "isTerminalClosed">,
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
      const cachedEntry = readDedupCache(resultCache, dedupKey, Date.now());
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
        const { opened } = cachedEntry;
        const refusal =
          opened !== undefined &&
          (opened.superseded === true || sessionStore.isTerminalClosed(opened.terminalId))
            ? closedPanelRefusal(facts, opened)
            : undefined;
        try {
          appendAuditRecord({
            toolId: actionId,
            sessionId,
            tier,
            args,
            durationMs: Date.now() - startedAt,
            startedAt,
            outcome:
              refusal !== undefined
                ? { kind: "result", value: { ok: false, error: refusal } }
                : { kind: "dedup" },
            capturedTurnId,
          });
        } catch (err) {
          console.error("[MCP] Failed to append audit record:", err);
        }
        return {
          kind: "return",
          result: refusal !== undefined ? buildToolError(refusal) : cachedEntry.result,
        };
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
  sessionStore: Pick<SessionStore, "dedupResultCache" | "dedupInFlight">,
  facts: CallFacts,
  dedupKey: string,
  argsHash: string,
  answerPromise: Promise<CallToolResultLike>,
  succeeded: () => boolean,
  dispatched: () => ActionDispatchResult | undefined
): void {
  const { sessionId } = facts;
  let inFlight = sessionStore.dedupInFlight.get(sessionId);
  if (!inFlight) {
    inFlight = new Map();
    sessionStore.dedupInFlight.set(sessionId, inFlight);
  }
  const ownedInFlight = inFlight;
  const cleanupKey = dedupKey;
  const ownedArgsHash = argsHash;
  const inFlightEntry: DedupInFlightEntry = { promise: answerPromise, argsHash: ownedArgsHash };
  ownedInFlight.set(cleanupKey, inFlightEntry);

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
        const opened = openedPanelOf(facts, dispatched());
        if (opened !== undefined && inFlightEntry.takenIds?.has(opened.terminalId) === true) {
          opened.superseded = true;
        }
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
