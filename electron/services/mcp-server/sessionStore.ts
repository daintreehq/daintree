import { timingSafeEqual } from "node:crypto";
import type { ActionContext } from "../../../shared/types/actions.js";
import type {
  McpActiveClientInfo,
  McpGrantRevokedReason,
} from "../../../shared/types/ipc/mcpServer.js";
import type {
  McpTier,
  McpSseSession,
  McpHttpSession,
  McpRelayCaller,
  McpRelaySession,
  McpSessionOrigin,
} from "./shared.js";
import {
  MCP_PRINCIPAL_SESSION_CAP,
  MCP_SSE_IDLE_TIMEOUT_MS,
  MCP_TIER_ELEVATION_TTL_MS,
} from "./shared.js";
import type { DedupCacheEntry, DedupInFlightEntry } from "./sessionDedup.js";
import { GrantCache, type GrantLifecycleEmitter } from "./grantCache.js";
import { HelpToolReadiness } from "./helpToolReadiness.js";
import { ResourceOwnershipLedger, type OwnershipRecordObserver } from "./resourceOwnership.js";
import { TerminalAdoptionLedger } from "./terminalAdoption.js";
import { WorkerCreationHistory } from "./workerCreationHistory.js";
import { getSystemSleepService } from "../SystemSleepService.js";
import { ToolListRouteWatch } from "./toolListRouteWatch.js";

/** Far more than the dedup window sees; ids past it are read off the pty client alone. */
const MAX_TRASHED_TERMINALS = 1024;

export interface SessionStoreOptions {
  /**
   * Told how creation records come and go (#16845), so what an Assistant's
   * conversation launched can outlive the app. Optional so bare test fixtures
   * keep the ledger in memory only.
   */
  ownershipObserver?: OwnershipRecordObserver;
  /**
   * The launch generation main tracks for a terminal, stamped on each creation
   * {@link SessionStore.workerCreations} notes. Optional so bare test fixtures
   * construct without one; their creations then name no run.
   */
  launchGenerationOf?: (terminalId: string) => number | null;
  /**
   * The first run a hydrate's restore started under a terminal id in this
   * process (#18318), the one a restored pane's record speaks for.
   */
  restoreGenerationOf?: (terminalId: string) => number | null;
  /** Whether a launched terminal has ended with nothing of it kept (#18577). */
  isTerminalGone?: (terminalId: string) => boolean;
  /**
   * Lifecycle emitter wired through to the {@link GrantCache} so audit
   * entries and renderer broadcasts fire for every `issued`/`expired`/
   * `revoked` transition. Optional so the bare `new SessionStore(...)`
   * test fixture path still constructs without an emitter (the cache
   * defaults to silent).
   */
  emitGrantLifecycle?: GrantLifecycleEmitter;
  /**
   * Fired by {@link SessionStore.retireSession}, on every route a session
   * ends by, so the {@link AbusePolicy} denial counter is pruned in lockstep.
   * Without this, the policy's internal Map grows for every session that ever
   * opens and is only pruned on the rare abuse-trip path. Optional so test
   * fixtures construct without one.
   */
  dropAbuseState?: (sessionId: string) => void;
  /**
   * Fired by {@link SessionStore.retireSession} so the live bearer-connection
   * register in `httpLifecycle` drops this session from its owning bearer
   * entry (and the entry itself once its last session closes). Mirrors
   * {@link dropAbuseState} — the register is owned by `HttpLifecycle`, so the
   * store reaches it through this callback rather than holding a reference.
   * Optional so bare test fixtures construct without one.
   */
  dropBearerState?: (sessionId: string) => void;
  /**
   * Fired when a session's renderer-approved tier elevation expires and the
   * session is silently decayed back to its pre-elevation baseline (#8462).
   * `httpLifecycle` wires this to `server.sendToolListChanged()` on the
   * decayed session so the model's tool manifest reflects the narrowed
   * surface immediately. Optional so bare test fixtures construct without
   * one (decay still mutates the tier map; only the notification is skipped).
   *
   * `previousTier` is the elevated tier the session left; `newTier` is the
   * baseline it decayed back to. Both are passed so the wiring can write a
   * `tier.decayed` audit record without re-reading the (already-mutated)
   * tier map.
   */
  onTierDecayed?: (sessionId: string, previousTier: McpTier, newTier: McpTier) => void;
}

/** Why a session ended, as its grants' `grant.revoked` records report it. */
export type SessionRetireReason = Extract<McpGrantRevokedReason, "session-idle" | "session-ended">;

export class SessionStore {
  readonly sessions = new Map<string, McpSseSession>();
  readonly httpSessions = new Map<string, McpHttpSession>();
  /** Sessions a Shell's assistant reaches over the link (#13493), served in-process. */
  readonly relaySessions = new Map<string, McpRelaySession>();
  // sessionId → who a relayed session acts for (#13493). Present exactly for
  // the sessions in `relaySessions`, and cleared with the rest of the binding.
  readonly sessionRelayMap = new Map<string, McpRelayCaller>();
  /**
   * Tells a bound session its tool list moved with its route (#13350). Kept
   * here so every teardown path, each of which clears the session's binding,
   * forgets it too.
   */
  readonly toolListRouteWatch = new ToolListRouteWatch((sessionId) => {
    const session =
      this.httpSessions.get(sessionId) ??
      this.sessions.get(sessionId) ??
      this.relaySessions.get(sessionId);
    session?.server.sendToolListChanged().catch(() => {
      // Transport already closing; its next list reads the new route anyway.
    });
  });
  readonly sessionTierMap = new Map<string, McpTier>();
  // sessionId → renderer WebContents id pinned at handshake. Only populated
  // for help-session bearers; api-key / pane-token sessions stay absent and
  // fall through to the focused-window dispatch path. See #7002.
  readonly sessionWebContentsMap = new Map<string, number>();
  // sessionId → ActionContext snapshot captured in the renderer at provision
  // time and bound at handshake. Populated only for help-session bearers, in
  // exact lockstep with sessionWebContentsMap. Pinned dispatch passes this as
  // `contextOverride` so a focus shift between the model's tool call and the
  // dispatch can't retarget the action. See #8317.
  readonly sessionContextMap = new Map<string, ActionContext>();
  // sessionId → how the bearer was authenticated, recorded explicitly at
  // handshake rather than inferred from `sessionWebContentsMap` membership
  // (#11789). That inference was safe only while external sessions were never
  // pinned; a workspace-bound external session has a renderer route and must
  // still be refused renderer-driven elevation, kept out of the Assistant's
  // notification surfaces, and kept *in* the external-client inventory. Read
  // through `getOrigin`, which defaults to `external` so an unknown session is
  // never mistaken for one of Daintree's own assistant surfaces.
  readonly sessionOriginMap = new Map<string, McpSessionOrigin>();
  // sessionId → the workspace id an external session bound to at handshake
  // (#11789). The routing identity for `origin: "external"` sessions that sent
  // a workspace selector: the target WebContents is re-resolved from this on
  // every operation, because a view's id dies with the view while the workspace
  // id outlives it. Absent for unbound external sessions, which keep the
  // focused-window fallback, and for help sessions, which
  // route through `sessionWebContentsMap` instead.
  readonly sessionWorkspaceMap = new Map<string, string>();
  // sessionId → the project of a help-session bearer running with no view
  // (#13511), bound at handshake in place of a `sessionWebContentsMap` pin.
  // Its calls run through the host's own form of each action for that
  // project, never in a window. Kept apart from `sessionWorkspaceMap`, whose
  // binding is an external session's, with an external session's ceiling.
  readonly sessionViewlessHelpMap = new Map<string, string>();
  // sessionId → digest of the credential that created the session, written at
  // handshake. A session id is a routing handle that travels in URLs and
  // headers, not proof of ownership: `isAuthorized` only establishes that a
  // bearer is valid *somewhere*, and every follow-up inherits the session's
  // tier, pins, grants and owned resources. Kept apart from the bearer
  // register in `httpLifecycle`, which is a settings-UI inventory that a
  // "disconnect" clears while the session's transport is still being torn
  // down — authorization must not ride on something the UI can empty. Read
  // through `isSessionCredential`, which refuses a missing row.
  readonly sessionCredentialMap = new Map<string, string>();
  // MCP transport sessionId → public help-session id (the one persisted in
  // the renderer's helpPanelStore). Populated only for help-session bearers,
  // in lockstep with sessionWebContentsMap. The transport mints its own
  // per-connection id, so this is the join that lets audit records and
  // turn-id lookups correlate back to the help session the user sees.
  readonly sessionHelpIdMap = new Map<string, string>();
  /** Which Assistant sessions' CLIs have been served Daintree's tools (#18553). */
  readonly helpToolReadiness = new HelpToolReadiness();
  // Public help-session id → count of figures emitted by `help.displayImage`
  // (#9828). Keyed by the public help-session id (NOT the transport sessionId)
  // so the sequence survives a transport reconnect within one conversation.
  // Torn down when the help session's transport is reaped, by capturing the
  // public id from `sessionHelpIdMap` BEFORE that map entry is deleted.
  readonly figureCounters = new Map<string, number>();
  readonly resourceSubscriptions = new Map<string, Map<string, () => void>>();
  // Per-session idempotency dedup state for the MCP creation-tool allowlist.
  // Two phases: in-flight singleflight (same-moment duplicates share the
  // original Promise) and TTL'd result cache (post-completion duplicates
  // return the original result). Cleared on drain and idle expiry.
  readonly dedupInFlight = new Map<string, Map<string, DedupInFlightEntry>>();
  readonly dedupResultCache = new Map<string, Map<string, DedupCacheEntry>>();
  /** Terminals trashed and not opened since, whose launches are no longer replayed (#18577). */
  readonly trashedTerminals = new Set<string>();
  private readonly isTerminalGoneFn: (terminalId: string) => boolean;
  /**
   * Per-`(sessionId, toolId)` time-bounded grants — replaces the sticky
   * `sessionTierMap` elevation pathway for the "Approve once" flow (#8442).
   * Co-located with the other session-scoped maps so a single drain or
   * idle-timer firing tears them down in lockstep.
   */
  readonly grantCache: GrantCache;
  /**
   * Which resources each session created, recorded from trusted post-dispatch
   * results (#11909). The authority `terminal.closeOwned` and
   * `worktree.deleteOwned` check before they delegate. Co-located with the
   * other session-scoped state so one teardown tears it down too — see
   * {@link clearSessionBinding}, which revokes the authority without touching
   * the resources themselves. A per-pane bearer's records are held by its
   * principal and outlive the session (#12487).
   */
  readonly resourceOwnership: ResourceOwnershipLedger;
  /**
   * Terminals the user handed to an orchestrating pane (#12490) — a second,
   * separately written source of authority the non-destructive `*Owned` tools
   * consult. Held by bearer principals only, so no session teardown or drain
   * touches it; a principal's adoptions go when its bearer is revoked.
   */
  readonly terminalAdoption = new TerminalAdoptionLedger();
  /**
   * Which run each terminal creation was, and by whom (#14166): display-only
   * history the ownership ledger forgets on revocation. Authorizes nothing.
   */
  readonly workerCreations: WorkerCreationHistory;

  // Wall-clock timestamps recording when each session's idle timer was armed.
  // Used by recomputeIdleTimers() to calculate awake elapsed time across
  // suspend/resume cycles via SystemSleepService.getAwakeTimeSince().
  private readonly idleStartedAt = new Map<string, number>();
  private readonly httpIdleStartedAt = new Map<string, number>();
  // Sessions a per-pane or help-session bearer opened, on either transport, →
  // its ownership principal (#13635, #18517). They have no idle timer: a reaped
  // session's next request gets a 404, which costs Claude Code's Assistant the
  // turn and strands Codex, which never re-initializes, until it restarts. They
  // end when the client closes them, the bearer is revoked, or the cap retires
  // one (see `armIdleTimer`). Insertion order is recency: each request re-inserts.
  private readonly principalSessions = new Map<string, string>();

  // Connection metadata captured at handshake, keyed by sessionId, so the
  // MCP-disable confirmation can name the external clients about to be
  // severed (#8779). `connectedAtMs` is the handshake wall-clock; `userAgent`
  // is the raw header (null when absent); `clientTransport` records which
  // surface the session arrived on. Torn down in lockstep with the other
  // per-session maps on drain / revoke / idle expiry.
  private readonly sessionConnectedAtMs = new Map<string, number>();
  private readonly sessionUserAgent = new Map<string, string | null>();
  private readonly sessionTransport = new Map<string, "sse" | "streamable-http">();

  // Tier-elevation decay timers, keyed by sessionId (unique across SSE and
  // HTTP). A renderer-approved "Always allow" elevation is bounded to
  // MCP_TIER_ELEVATION_TTL_MS; on expiry the session silently decays to the
  // baseline captured before the first elevation in the chain — not to a
  // hardcoded `core` (#8462). `tierElevationStartedAt` drives the same
  // awake-time correction as the idle reaper; `tierElevationToken` records
  // the tier captured when the timer was armed so a fresh re-elevation
  // between arm and fire is never wiped (#2243 stale-token guard). Stored
  // off the session object (unlike `idleTimer`) because a session can be
  // retired before, or without, ever being filed in a transport map.
  private readonly tierElevationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tierElevationStartedAt = new Map<string, number>();
  private readonly tierElevationToken = new Map<string, McpTier>();
  // The session's token-resolved baseline tier captured at the first
  // elevation in a chain. Decay reverts here, NOT to a hardcoded `core` — a
  // help-session bearer can hold a configured baseline of `full`
  // (`HelpAssistantTier`), and dropping it to `core` would strip tools the
  // user legitimately had from handshake. Preserved across chained
  // re-elevations, so a chain still decays all the way to where it started.
  private readonly tierElevationBaseline = new Map<string, McpTier>();

  private readonly cleanupResourceSubscriptionsFn: (sessionId: string) => void;
  private readonly dropAbuseStateFn: (sessionId: string) => void;
  private readonly dropBearerStateFn: (sessionId: string) => void;
  private readonly onTierDecayedFn: (
    sessionId: string,
    previousTier: McpTier,
    newTier: McpTier
  ) => void;

  constructor(
    cleanupResourceSubscriptions: (sessionId: string) => void,
    options: SessionStoreOptions = {}
  ) {
    this.cleanupResourceSubscriptionsFn = cleanupResourceSubscriptions;
    this.dropAbuseStateFn = options.dropAbuseState ?? (() => {});
    this.dropBearerStateFn = options.dropBearerState ?? (() => {});
    this.onTierDecayedFn = options.onTierDecayed ?? (() => {});
    this.resourceOwnership = new ResourceOwnershipLedger(options.ownershipObserver);
    this.grantCache = new GrantCache({ emit: options.emitGrantLifecycle });
    this.isTerminalGoneFn = options.isTerminalGone ?? (() => false);
    this.workerCreations = new WorkerCreationHistory(
      options.launchGenerationOf,
      undefined,
      undefined,
      options.restoreGenerationOf
    );
  }

  clearDedupState(sessionId: string): void {
    this.dedupInFlight.delete(sessionId);
    this.dedupResultCache.delete(sessionId);
  }

  noteTrashed(terminalId: string): void {
    this.trashedTerminals.delete(terminalId);
    this.trashedTerminals.add(terminalId);
    if (this.trashedTerminals.size <= MAX_TRASHED_TERMINALS) return;
    const oldest = this.trashedTerminals.values().next().value;
    if (oldest !== undefined) this.trashedTerminals.delete(oldest);
  }

  /** Whether the terminal was trashed and not opened since, or ended with nothing of it kept. */
  isTerminalClosed(terminalId: string): boolean {
    return this.trashedTerminals.has(terminalId) || this.isTerminalGoneFn(terminalId);
  }

  /** Whether a live transport of any kind owns `sessionId`. */
  hasLiveTransport(sessionId: string): boolean {
    return (
      this.sessions.has(sessionId) ||
      this.httpSessions.has(sessionId) ||
      this.relaySessions.has(sessionId)
    );
  }

  /**
   * This session was answered a tool listing with tools in it (#18553). Read
   * after the listing's awaits, so a transport retired meanwhile, or one whose
   * Assistant has moved to another view, records nothing.
   */
  noteToolsListed(sessionId: string): void {
    const helpSessionId = this.sessionHelpIdMap.get(sessionId);
    if (helpSessionId === undefined) return;
    if (this.sessions.has(sessionId)) {
      this.helpToolReadiness.noteListed(helpSessionId, sessionId, "sse");
    } else if (this.httpSessions.has(sessionId)) {
      this.helpToolReadiness.noteListed(helpSessionId, sessionId, "http");
    }
  }

  /** Who a relayed session acts for (#13493); undefined for every other session. */
  getRelayCaller(sessionId: string): McpRelayCaller | undefined {
    return this.sessionRelayMap.get(sessionId);
  }

  /**
   * How this session's bearer was authenticated (#11789). Defaults to
   * `external` — the least-privileged classification — so a session whose
   * handshake never recorded an origin, or one already half torn down, can
   * never be mistaken for a renderer-owned Daintree surface.
   */
  getOrigin(sessionId: string): McpSessionOrigin {
    return this.sessionOriginMap.get(sessionId) ?? "external";
  }

  /**
   * True for Daintree's own assistant surfaces — the sessions whose events
   * belong in the HelpPanel and whose renderer may elevate them (#11789).
   *
   * This is the predicate that replaced "is present in `sessionWebContentsMap`"
   * everywhere authorization, notification routing, or inventory was really
   * asking about ownership rather than routing.
   */
  isRendererOwnedOrigin(sessionId: string): boolean {
    return this.getOrigin(sessionId) === "help";
  }

  /**
   * Whether any live session is bound to this workspace (#11790).
   *
   * Read by the project-view freeze and eviction policies through the injected
   * `mcpViewActivity` callback: a bound workspace's view is usually the
   * background one, and freezing it strands every dispatch (a frozen renderer
   * cannot run JS) while evicting it breaks the binding outright.
   *
   * Two halves, both load-bearing:
   *
   * 1. Explicit `external` origin, read straight off `sessionOriginMap` rather
   *    than through `getOrigin()`. That accessor defaults an *unknown* session
   *    to `"external"`, so a stale `sessionWorkspaceMap` row whose origin was
   *    already torn down would read as a live external binding and pin the view
   *    forever. Presence in the routing map is routing, never ownership
   *    (#11789) — the two must be asked separately.
   * 2. Transport liveness. The binding outlives nothing on its own; a session
   *    that dropped is reaped from `sessions`/`httpSessions` before (or
   *    alongside) `clearSessionBinding`, so this is what makes protection
   *    release itself. Transport-agnostic on purpose: only Streamable HTTP can
   *    bind today, but nothing here should have to change when SSE can.
   */
  hasLiveWorkspaceBinding(workspaceId: string): boolean {
    for (const [sessionId, boundWorkspaceId] of this.sessionWorkspaceMap) {
      if (boundWorkspaceId !== workspaceId) continue;
      if (this.sessionOriginMap.get(sessionId) !== "external") continue;
      if (this.hasLiveTransport(sessionId)) return true;
    }
    return false;
  }

  /**
   * Drop every per-session routing/ownership record in one place.
   *
   * The maps must die together: a stale origin would let a recycled
   * session id inherit another session's privileges, a stale route would
   * dispatch into a view the session no longer owns, a stale ownership
   * record would hand a recycled id authority over another session's
   * terminals, and a stale credential row would let a recycled id admit the
   * previous owner's bearer. Called from {@link retireSession}, which owns the
   * rest of a session's state.
   *
   * Dropping the ownership records revokes *authority*, not the resources
   * (#11909). A disconnected client's terminals and worktrees stay exactly
   * where they are: the session ending is not a decision to destroy work the
   * user can still see. A session a per-pane or help-session bearer
   * authenticated only loses its binding here — its records belong to the
   * bearer's principal and go when the bearer is revoked (#12487, #12993). `drain` clears the same ledger inline,
   * alongside the maps it also clears without going through here.
   *
   * Callers must still revoke grants BEFORE calling this — the grant lifecycle
   * emitter resolves the pinned renderer to push `grant.revoked`, and that
   * lookup needs the route to still be present.
   */
  clearSessionBinding(sessionId: string): void {
    this.sessionWebContentsMap.delete(sessionId);
    this.sessionContextMap.delete(sessionId);
    this.sessionOriginMap.delete(sessionId);
    this.sessionWorkspaceMap.delete(sessionId);
    this.sessionViewlessHelpMap.delete(sessionId);
    this.sessionCredentialMap.delete(sessionId);
    this.sessionRelayMap.delete(sessionId);
    this.principalSessions.delete(sessionId);
    this.resourceOwnership.clearSession(sessionId);
    this.toolListRouteWatch.forget(sessionId);
  }

  /**
   * Forget everything held for `sessionId`: the one teardown every route a
   * single session ends by goes through — stream close, connect or request
   * failure, an uninitialized handshake, idle expiry and {@link revokeSession}.
   * A new piece of per-session state is cleared here, and in {@link drain},
   * which ends every session at once in bulk.
   *
   * Removes the session's transport entry and cancels its idle timer, but
   * never closes the transport: the caller either is the transport's own
   * `onclose`, or closes it afterwards. Idempotent and needs no live
   * transport, so a late `onclose` after a revoke is harmless and a session
   * that never reached a transport map is still reclaimed.
   *
   * Order matters in one place: grants are revoked while the origin and the
   * WebContents pin are still bound, because the lifecycle emitter resolves
   * the pinned renderer to push `grant.revoked` and drops the push without
   * them. The figure counter is likewise cleared before the help id it is
   * keyed through.
   */
  retireSession(sessionId: string, reason: SessionRetireReason): void {
    const sse = this.sessions.get(sessionId);
    if (sse) {
      clearTimeout(sse.idleTimer);
      this.sessions.delete(sessionId);
    }
    const http = this.httpSessions.get(sessionId);
    if (http) {
      clearTimeout(http.idleTimer);
      this.httpSessions.delete(sessionId);
    }
    this.relaySessions.delete(sessionId);
    this.idleStartedAt.delete(sessionId);
    this.httpIdleStartedAt.delete(sessionId);
    this.clearElevationTimer(sessionId);
    this.sessionTierMap.delete(sessionId);
    this.grantCache.revokeSession(sessionId, reason);
    this.grantCache.clearDenialCounts(sessionId);
    this.clearSessionBinding(sessionId);
    this.clearFigureCounter(sessionId);
    this.sessionHelpIdMap.delete(sessionId);
    this.helpToolReadiness.transportClosed(sessionId);
    this.clearDedupState(sessionId);
    this.clearClientMetadata(sessionId);
    this.dropAbuseStateFn(sessionId);
    this.dropBearerStateFn(sessionId);
    this.cleanupResourceSubscriptionsFn(sessionId);
  }

  /**
   * Record the credential digest that created `sessionId`. Called once per
   * session at handshake, at the same point the bearer is registered and
   * before the session becomes reachable by id.
   */
  bindSessionCredential(sessionId: string, credentialDigest: string): void {
    this.sessionCredentialMap.set(sessionId, credentialDigest);
  }

  /**
   * Whether `credentialDigest` is the one that created `sessionId`.
   *
   * A missing row is a refusal, not a pass: every handshake path writes the
   * row before the session can be addressed, so its absence means the session
   * is half torn down or was never ours to hand out. The missing-row branch
   * still runs a same-sized compare so "live but not yours" and "unknown" take
   * the same path as closely as the lookup allows.
   */
  isSessionCredential(sessionId: string, credentialDigest: string): boolean {
    const bound = this.sessionCredentialMap.get(sessionId);
    const presented = Buffer.from(credentialDigest, "utf8");
    const expected = bound === undefined ? Buffer.alloc(presented.length) : Buffer.from(bound);
    const equal = expected.length === presented.length && timingSafeEqual(expected, presented);
    return bound !== undefined && equal;
  }

  /**
   * Record handshake-time connection metadata for a session so the
   * MCP-disable confirmation can name it later (#8779). Called once per
   * session from the SSE and Streamable HTTP handshake paths, after the
   * tier has been stamped. Cleared by {@link retireSession}.
   */
  registerClientMetadata(
    sessionId: string,
    userAgent: string | null,
    transport: "sse" | "streamable-http"
  ): void {
    this.sessionConnectedAtMs.set(sessionId, Date.now());
    this.sessionUserAgent.set(sessionId, userAgent);
    this.sessionTransport.set(sessionId, transport);
  }

  /** Drop a session's connection metadata. */
  clearClientMetadata(sessionId: string): void {
    this.sessionConnectedAtMs.delete(sessionId);
    this.sessionUserAgent.delete(sessionId);
    this.sessionTransport.delete(sessionId);
  }

  /**
   * Snapshot the currently-connected external clients — sessions whose bearer
   * is a genuine third-party one (api-key / unauthenticated loopback).
   * Daintree's own help-assistant bearers are excluded because naming them in
   * the disable dialog would be recursive (#8779). Pane-token sessions resolve
   * to a non-`external` tier and are filtered out by the tier check. Returns one
   * entry per live session across both transports.
   *
   * Classified by `origin`, not by absence from `sessionWebContentsMap`
   * (#11789). Presence in that map means "routes to a specific renderer", which
   * is now true of workspace-bound external clients too — the very clients the
   * user most needs listed here, since a bound background session is the one
   * they cannot see working. The old test would have hidden every one of them.
   */
  listExternalActiveClients(): McpActiveClientInfo[] {
    const out: McpActiveClientInfo[] = [];
    const sessionIds = new Set<string>([...this.sessions.keys(), ...this.httpSessions.keys()]);
    for (const sessionId of sessionIds) {
      if (this.sessionTierMap.get(sessionId) !== "external") continue;
      if (this.getOrigin(sessionId) !== "external") continue;
      out.push({
        sessionId,
        userAgent: this.sessionUserAgent.get(sessionId) ?? null,
        connectedAtMs: this.sessionConnectedAtMs.get(sessionId) ?? Date.now(),
        transport: this.sessionTransport.get(sessionId) ?? "streamable-http",
      });
    }
    return out;
  }

  /**
   * Assign the next sequential figure number for a help session and advance
   * the counter (#9828). First call for a session returns 1. Keyed by the
   * public help-session id so the sequence is stable across transport
   * reconnects within one conversation — the model never picks its own number.
   */
  nextFigureNumber(helpSessionId: string): number {
    const next = (this.figureCounters.get(helpSessionId) ?? 0) + 1;
    this.figureCounters.set(helpSessionId, next);
    return next;
  }

  /**
   * Drop a help session's figure counter once its last transport goes.
   * Resolve the public help-session id from {@link sessionHelpIdMap} BEFORE
   * that entry is deleted, since the counter is keyed by the public id, not the
   * transport sessionId. A sibling transport on the same help session (a
   * `daintree call` from the Assistant's own pane, a reconnect overlapping the
   * old one) is still numbering figures, so its count stays.
   */
  clearFigureCounter(sessionId: string): void {
    const helpSessionId = this.sessionHelpIdMap.get(sessionId);
    if (helpSessionId === undefined) return;
    for (const [otherSessionId, otherHelpSessionId] of this.sessionHelpIdMap) {
      if (
        otherSessionId !== sessionId &&
        otherHelpSessionId === helpSessionId &&
        this.hasLiveTransport(otherSessionId)
      ) {
        return;
      }
    }
    this.figureCounters.delete(helpSessionId);
  }

  /**
   * Reap an idle SSE or Streamable HTTP session. Retired before its transport
   * closes, so its grants report `session-idle` rather than the
   * `session-ended` the transport's own `onclose` would retire it with.
   */
  private expireIdleSession(sessionId: string): void {
    const session = this.sessions.get(sessionId) ?? this.httpSessions.get(sessionId);
    if (!session) return;
    this.retireSession(sessionId, "session-idle");
    session.transport.close().catch(() => {
      // ignore close errors during idle timeout cleanup
    });
  }

  createIdleTimer(sessionId: string): ReturnType<typeof setTimeout> {
    this.idleStartedAt.set(sessionId, Date.now());
    const checkAndExpire = () => {
      const session = this.sessions.get(sessionId);
      if (!session) return;
      const startedAt = this.idleStartedAt.get(sessionId);
      if (startedAt !== undefined) {
        try {
          const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
          if (awakeElapsed < MCP_SSE_IDLE_TIMEOUT_MS) {
            const remaining = Math.max(1, MCP_SSE_IDLE_TIMEOUT_MS - awakeElapsed);
            session.idleTimer = setTimeout(checkAndExpire, remaining);
            (session.idleTimer as ReturnType<typeof setTimeout>).unref?.();
            return;
          }
        } catch {
          // Fall through to expiry.
        }
      }
      this.expireIdleSession(sessionId);
    };
    const timer = setTimeout(checkAndExpire, MCP_SSE_IDLE_TIMEOUT_MS);
    timer.unref?.();
    return timer;
  }

  resetIdleTimer(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || this.touchPrincipalSession(sessionId)) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = this.createIdleTimer(sessionId);
  }

  createHttpIdleTimer(sessionId: string): ReturnType<typeof setTimeout> {
    this.httpIdleStartedAt.set(sessionId, Date.now());
    const checkAndExpire = () => {
      const session = this.httpSessions.get(sessionId);
      if (!session) return;
      const startedAt = this.httpIdleStartedAt.get(sessionId);
      if (startedAt !== undefined) {
        try {
          const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
          if (awakeElapsed < MCP_SSE_IDLE_TIMEOUT_MS) {
            const remaining = Math.max(1, MCP_SSE_IDLE_TIMEOUT_MS - awakeElapsed);
            session.idleTimer = setTimeout(checkAndExpire, remaining);
            (session.idleTimer as ReturnType<typeof setTimeout>).unref?.();
            return;
          }
        } catch {
          // Fall through to expiry.
        }
      }
      this.expireIdleSession(sessionId);
    };
    const timer = setTimeout(checkAndExpire, MCP_SSE_IDLE_TIMEOUT_MS);
    timer.unref?.();
    return timer;
  }

  /**
   * Arm a new session's idle timer, or — for a session a pane or help-session
   * bearer opened, `principal` being the one it owns under — file it with none
   * (#13635, #18517). Called once per session, as it is filed. At the cap the
   * principal's least recently used session is retired to make room, a
   * Streamable HTTP one first: an SSE session ends with its stream, so it is a
   * connected client rather than one left behind.
   */
  armIdleTimer(
    sessionId: string,
    transport: "sse" | "streamable-http",
    principal: string | null
  ): ReturnType<typeof setTimeout> | undefined {
    if (principal === null) {
      return transport === "sse"
        ? this.createIdleTimer(sessionId)
        : this.createHttpIdleTimer(sessionId);
    }
    const held = this.principalSessionsOf(principal);
    const retirable = [
      ...held.filter((id) => !this.sessions.has(id)),
      ...held.filter((id) => this.sessions.has(id)),
    ];
    for (const id of retirable.slice(0, Math.max(0, held.length - MCP_PRINCIPAL_SESSION_CAP + 1))) {
      this.revokeSession(id);
    }
    this.principalSessions.set(sessionId, principal);
    return undefined;
  }

  /**
   * The live sessions a principal's bearer holds, least recently used first —
   * what revoking a pane's bearer must close (#13635). Read from this map
   * rather than the ownership ledger: a session filed after a drain cleared its
   * ledger binding is still filed here.
   */
  principalSessionsOf(principal: string): string[] {
    const held: string[] = [];
    for (const [id, holder] of this.principalSessions) {
      if (holder === principal) held.push(id);
    }
    return held;
  }

  /** Mark a principal's session most recently used; false when `sessionId` is not one. */
  private touchPrincipalSession(sessionId: string): boolean {
    const principal = this.principalSessions.get(sessionId);
    if (principal === undefined) return false;
    this.principalSessions.delete(sessionId);
    this.principalSessions.set(sessionId, principal);
    return true;
  }

  resetHttpIdleTimer(sessionId: string): void {
    const session = this.httpSessions.get(sessionId);
    if (!session || this.touchPrincipalSession(sessionId)) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = this.createHttpIdleTimer(sessionId);
  }

  recomputeIdleTimers(): void {
    // Snapshot entries to avoid mutation-during-iteration from timer callbacks.
    const sseEntries = Array.from(this.sessions.entries());
    for (const [sessionId, session] of sseEntries) {
      if (this.principalSessions.has(sessionId)) continue;
      let startedAt = this.idleStartedAt.get(sessionId);
      if (startedAt === undefined) {
        console.warn(`[MCP] Missing idleStartedAt for SSE session ${sessionId}, resetting`);
        startedAt = Date.now();
        this.idleStartedAt.set(sessionId, startedAt);
      }
      try {
        const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
        if (awakeElapsed >= MCP_SSE_IDLE_TIMEOUT_MS) {
          this.expireIdleSession(sessionId);
        } else {
          clearTimeout(session.idleTimer);
          const remaining = Math.max(1, MCP_SSE_IDLE_TIMEOUT_MS - awakeElapsed);
          session.idleTimer = setTimeout(() => {
            this.expireIdleSession(sessionId);
          }, remaining);
          (session.idleTimer as ReturnType<typeof setTimeout>).unref?.();
        }
      } catch {
        // SystemSleepService may not be initialized; keep existing timer.
      }
    }

    const httpEntries = Array.from(this.httpSessions.entries());
    for (const [sessionId, session] of httpEntries) {
      if (this.principalSessions.has(sessionId)) continue;
      let startedAt = this.httpIdleStartedAt.get(sessionId);
      if (startedAt === undefined) {
        console.warn(`[MCP] Missing httpIdleStartedAt for HTTP session ${sessionId}, resetting`);
        startedAt = Date.now();
        this.httpIdleStartedAt.set(sessionId, startedAt);
      }
      try {
        const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
        if (awakeElapsed >= MCP_SSE_IDLE_TIMEOUT_MS) {
          this.expireIdleSession(sessionId);
        } else {
          clearTimeout(session.idleTimer);
          const remaining = Math.max(1, MCP_SSE_IDLE_TIMEOUT_MS - awakeElapsed);
          session.idleTimer = setTimeout(() => {
            this.expireIdleSession(sessionId);
          }, remaining);
          (session.idleTimer as ReturnType<typeof setTimeout>).unref?.();
        }
      } catch {
        // SystemSleepService may not be initialized; keep existing timer.
      }
    }

    // Recompute tier-elevation timers in lockstep with the idle reaper so a
    // long suspend doesn't either prematurely decay a session (sleep time
    // must not count) or leave a stale elevation parked indefinitely after
    // wake. If idle expiry above already collected the session, the
    // session-existence guard makes this a no-op cleanup. Snapshot to avoid
    // mutation-during-iteration from `decayTier`.
    const elevationEntries = Array.from(this.tierElevationStartedAt.entries());
    for (const [sessionId, startedAt] of elevationEntries) {
      if (!this.hasLiveTransport(sessionId)) {
        this.clearElevationTimer(sessionId);
        continue;
      }
      try {
        const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
        if (awakeElapsed >= MCP_TIER_ELEVATION_TTL_MS) {
          this.decayTier(sessionId);
        } else {
          clearTimeout(this.tierElevationTimers.get(sessionId));
          const remaining = Math.max(1, MCP_TIER_ELEVATION_TTL_MS - awakeElapsed);
          this.scheduleTierElevationCheck(sessionId, remaining);
        }
      } catch {
        // SystemSleepService may not be initialized; keep existing timer.
      }
    }
  }

  /**
   * Arm (or refresh) the decay timer for a renderer-approved tier
   * elevation. `baselineTier` is the session's pre-elevation tier (the
   * token-resolved handshake tier) — decay reverts here, not to a hardcoded
   * `core`. Idempotent: clearing first makes a repeat "Always allow" reset
   * the window from now. A baseline captured by an earlier elevation in the
   * same chain is preserved, so a chain still decays all the way to where it
   * started. When the requested tier equals the effective
   * baseline the session isn't actually elevated, so any pending timer is
   * just cleared. Call this from `setSessionTier` after the promote-only
   * guard accepts the change.
   */
  armTierElevationTimer(sessionId: string, tier: McpTier, baselineTier: McpTier): void {
    const baseline = this.tierElevationBaseline.get(sessionId) ?? baselineTier;
    this.clearElevationTimer(sessionId);
    if (tier === baseline) return;
    this.tierElevationStartedAt.set(sessionId, Date.now());
    this.tierElevationToken.set(sessionId, tier);
    this.tierElevationBaseline.set(sessionId, baseline);
    this.scheduleTierElevationCheck(sessionId, MCP_TIER_ELEVATION_TTL_MS);
  }

  private scheduleTierElevationCheck(sessionId: string, delayMs: number): void {
    const timer = setTimeout(() => this.checkAndDecayTier(sessionId), delayMs);
    timer.unref?.();
    this.tierElevationTimers.set(sessionId, timer);
  }

  private checkAndDecayTier(sessionId: string): void {
    // Guard #1 (#3728): the session may have been reaped/closed between arm
    // and fire — its teardown path already dropped the elevation state.
    if (!this.hasLiveTransport(sessionId)) {
      this.clearElevationTimer(sessionId);
      return;
    }
    const startedAt = this.tierElevationStartedAt.get(sessionId);
    if (startedAt === undefined) return;
    try {
      const awakeElapsed = getSystemSleepService().getAwakeTimeSince(startedAt);
      if (awakeElapsed < MCP_TIER_ELEVATION_TTL_MS) {
        // Suspend time is excluded by getAwakeTimeSince, so re-arm against
        // the remaining awake budget without resetting startedAt/token —
        // the original deadline is preserved across sleep/wake.
        const remaining = Math.max(1, MCP_TIER_ELEVATION_TTL_MS - awakeElapsed);
        clearTimeout(this.tierElevationTimers.get(sessionId));
        this.scheduleTierElevationCheck(sessionId, remaining);
        return;
      }
    } catch {
      // SystemSleepService not initialized — fall through to decay.
    }
    this.decayTier(sessionId);
  }

  private decayTier(sessionId: string): void {
    const token = this.tierElevationToken.get(sessionId);
    const baseline = this.tierElevationBaseline.get(sessionId) ?? "core";
    const current = this.sessionTierMap.get(sessionId);
    this.clearElevationTimer(sessionId);
    // Guard #1: session gone — nothing to decay, nobody to notify.
    if (!this.hasLiveTransport(sessionId)) return;
    // Guard #2 (#2243): a fresh "Always allow" re-elevated this session
    // between arm and fire — its own timer owns the new window now; never
    // wipe a tier the user just re-approved.
    if (current === undefined || current !== token) return;
    // Already at/below the token baseline — nothing to roll back.
    if (current === baseline) return;
    this.sessionTierMap.set(sessionId, baseline);
    // Drop stale denial-suppression counters so the first post-decay
    // out-of-baseline call re-triggers the tier-mismatch banner instead of
    // being silently suppressed by denials accrued before the elevation
    // (the #8462 acceptance criterion). Per-tool grants survive — they are
    // an orthogonal explicit approval (#8442).
    this.grantCache.clearDenialCounts(sessionId);
    this.onTierDecayedFn(sessionId, current, baseline);
  }

  /**
   * Tear down a session's tier-elevation timer and bookkeeping (#4851: every
   * setTimeout must be cleared in every exit path).
   */
  clearElevationTimer(sessionId: string): void {
    const timer = this.tierElevationTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.tierElevationTimers.delete(sessionId);
    this.tierElevationStartedAt.delete(sessionId);
    this.tierElevationToken.delete(sessionId);
    this.tierElevationBaseline.delete(sessionId);
  }

  /**
   * The tier a *live* session is authorized at, or `null` when no live
   * transport owns `sessionId` (#11799).
   *
   * The liveness check comes first on purpose. `core` is not a floor:
   * `TIER_ALLOWLISTS` gives `external` its own allowlist rather than a subset
   * of `core`, so the two are peers. Returning the `core` default for a
   * session that no longer exists would therefore *widen* a revoked external
   * bearer onto tools its own allowlist withholds — `terminal.moveToWorktree`
   * and `worktree.waitUntilReady` among them — instead of refusing it.
   * Revocation tears down `sessions`/`httpSessions` before it deletes the tier
   * row, so transport membership is the signal that outlives nothing.
   *
   * `null` rather than a throw or a sentinel tier: there is no tier value that
   * means "deny everything", and the nullable return makes the compiler
   * enumerate every authorization site, so no caller can quietly inherit the
   * old fail-open default. Callers fail closed — see `SESSION_GONE`.
   *
   * The `core` fallback survives only for a session that *is* live but has
   * no tier row, which handshake ordering makes unreachable in production
   * (every connect path stamps the tier before registering the transport).
   */
  getTier(sessionId: string): McpTier | null {
    if (!this.hasLiveTransport(sessionId)) return null;
    return this.sessionTierMap.get(sessionId) ?? "core";
  }

  /**
   * Snapshot the live tier and per-tool grants for a help session, addressed
   * by its *public* help-session id (the one persisted in the renderer's
   * `helpPanelStore`, NOT the per-connection MCP transport sessionId that keys
   * these maps). Resolves the transport sessionId through {@link sessionHelpIdMap}
   * before reading the tier/grant state.
   *
   * Caller-pinned: returns `null` unless `callerWebContentsId` matches the
   * WebContents the session was pinned to at handshake — mirrors the
   * cross-window forgery defence on `setSessionTier`/`issueGrant`, so a renderer
   * can only ever read its own session's live status. Also returns `null` when
   * no live transport exists for the help id (session never connected, idled
   * out, or was revoked) so the caller renders a "no live session" state rather
   * than a stale snapshot.
   */
  getLiveStatusForHelpSession(
    helpSessionId: string,
    callerWebContentsId: number
  ): {
    tier: McpTier;
    activeGrants: Array<{
      sessionId: string;
      toolId: string;
      expiresAt: number;
      maxExpiresAt: number;
      ttlMs: number;
      kind?: "per-tool" | "native";
      grantId?: string;
      allowedTools?: string[];
      maxUses?: number;
      remainingUses?: number;
    }>;
  } | null {
    if (!helpSessionId) return null;
    for (const [transportSessionId, mappedHelpId] of this.sessionHelpIdMap) {
      if (mappedHelpId !== helpSessionId) continue;
      // Caller-pin: only the renderer the session was pinned to may read it.
      // `continue` (not `return null`) so a stale reconnect mapping pinned to a
      // different WebContents iterated first can't mask the caller's own live
      // transport — keep scanning, and only fail closed once nothing matches.
      if (this.sessionWebContentsMap.get(transportSessionId) !== callerWebContentsId) {
        continue;
      }
      // The tier map can briefly outlive the transport during teardown; require
      // a live transport so a decaying session never reports as connected.
      // `getTier` carries that liveness check itself (#11799), so its `null` is
      // the same "no live transport" signal this scan used to test by hand.
      const tier = this.getTier(transportSessionId);
      if (tier === null) continue;
      // Eviction is lazy — a grant past its TTL or its ceiling can linger until
      // the periodic sweep (~5min). getLiveGrants drops both so the snapshot
      // never reports a logically-ended grant as active; the next sweep's push
      // reconciles the renderer anyway.
      const activeGrants = this.grantCache.getLiveGrants(transportSessionId).map((g) => ({
        sessionId: transportSessionId,
        toolId: g.toolId,
        expiresAt: g.expiresAt,
        maxExpiresAt: g.maxExpiresAt,
        ttlMs: g.ttlMs,
      }));
      // Native session-scoped automation grants (#10648) are addressed by the
      // transport sessionId in the cache; merge them into the same snapshot so
      // the settings surface shows the full grant lifecycle. Lazy-eviction
      // semantics match the per-tool grants — drop logically-expired entries.
      const nativeGrants = this.grantCache.getLiveNativeGrants(transportSessionId).map((g) => ({
        sessionId: transportSessionId,
        toolId: "*",
        expiresAt: g.expiresAt,
        maxExpiresAt: g.maxExpiresAt,
        ttlMs: g.ttlMs,
        kind: "native" as const,
        grantId: g.id,
        allowedTools: [...g.allowedTools],
        maxUses: g.maxUses,
        remainingUses: g.remainingUses,
      }));
      return {
        tier,
        activeGrants: [...activeGrants, ...nativeGrants],
      };
    }
    return null;
  }

  /**
   * Resolve the live transport sessionId backing a public help-session id,
   * caller-pinned. Mirrors {@link getLiveStatusForHelpSession}'s scan: returns
   * the transport sessionId only when a live transport exists for the help id
   * AND it is pinned to `callerWebContentsId`, else null. Used by the native
   * grant issuance path (#10648) so the renderer can approve a grant addressed
   * by the public help id it already holds, never a transport id it can't see.
   */
  resolveLiveTransportForHelpSession(
    helpSessionId: string,
    callerWebContentsId: number
  ): string | null {
    if (!helpSessionId) return null;
    for (const [transportSessionId, mappedHelpId] of this.sessionHelpIdMap) {
      if (mappedHelpId !== helpSessionId) continue;
      if (this.sessionWebContentsMap.get(transportSessionId) !== callerWebContentsId) continue;
      if (!this.hasLiveTransport(transportSessionId)) {
        continue;
      }
      return transportSessionId;
    }
    return null;
  }

  /**
   * End a live session from this side: retire it, then close its transport.
   * False, touching nothing, when no live transport owns `sessionId`.
   */
  revokeSession(sessionId: string): boolean {
    const transports = [
      this.sessions.get(sessionId)?.transport,
      this.httpSessions.get(sessionId)?.transport,
      this.relaySessions.get(sessionId)?.transport,
    ].filter((transport) => transport !== undefined);
    if (transports.length === 0) return false;
    // Retired first, so the store is clean whether or not a transport's
    // `onclose` runs synchronously inside `close()` — it retires again, as a no-op.
    this.retireSession(sessionId, "session-ended");
    for (const transport of transports) {
      transport.close().catch(() => {});
    }
    return true;
  }

  /**
   * End every live session `credentialDigest` opened: what a rotated API key
   * leaves behind (#17213). The ids are collected first because each revoke
   * deletes its own credential row.
   */
  revokeSessionsByCredential(credentialDigest: string): number {
    const sessionIds: string[] = [];
    for (const [sessionId, digest] of this.sessionCredentialMap) {
      if (digest === credentialDigest) sessionIds.push(sessionId);
    }
    let revoked = 0;
    for (const sessionId of sessionIds) {
      if (this.revokeSession(sessionId)) revoked += 1;
    }
    return revoked;
  }

  drain(): void {
    // Clear dedup state up-front so an in-flight `.finally()` resolving
    // after drain finds no session to write back into and does not
    // resurrect a torn-down session's cache.
    this.dedupInFlight.clear();
    this.dedupResultCache.clear();

    for (const session of this.sessions.values()) {
      clearTimeout(session.idleTimer);
      try {
        Promise.resolve(session.transport.close()).catch(() => {
          /* best-effort during teardown */
        });
      } catch {
        // ignore synchronous close errors during teardown
      }
    }
    this.sessions.clear();
    this.idleStartedAt.clear();

    for (const session of this.httpSessions.values()) {
      clearTimeout(session.idleTimer);
      try {
        Promise.resolve(session.transport.close()).catch(() => {
          /* best-effort during teardown */
        });
      } catch {
        // ignore synchronous close errors during teardown
      }
    }
    this.httpSessions.clear();
    this.httpIdleStartedAt.clear();
    this.principalSessions.clear();
    for (const session of this.relaySessions.values()) {
      try {
        Promise.resolve(session.transport.close()).catch(() => {
          /* best-effort during teardown */
        });
      } catch {
        // ignore synchronous close errors during teardown
      }
    }
    this.relaySessions.clear();
    this.sessionRelayMap.clear();
    for (const timer of this.tierElevationTimers.values()) {
      clearTimeout(timer);
    }
    this.tierElevationTimers.clear();
    this.tierElevationStartedAt.clear();
    this.tierElevationToken.clear();
    this.tierElevationBaseline.clear();
    this.sessionTierMap.clear();
    this.sessionWebContentsMap.clear();
    this.sessionContextMap.clear();
    this.sessionOriginMap.clear();
    this.sessionWorkspaceMap.clear();
    this.sessionViewlessHelpMap.clear();
    this.sessionCredentialMap.clear();
    this.toolListRouteWatch.clear();
    // Authority only — the terminals and worktrees these records named are
    // deliberately left alone (#11909). See `clearSessionBinding`, which drops
    // the same ledger per session; `drain` clears the session-scoped maps
    // inline rather than routing through it, so this line is not redundant.
    // Pane-bearer principals keep their records: a server restart revokes no
    // pane bearer, and a pane that reconnects must find them (#12487).
    this.resourceOwnership.clearAllSessions();
    this.sessionHelpIdMap.clear();
    this.helpToolReadiness.allTransportsClosed();
    this.figureCounters.clear();
    this.sessionConnectedAtMs.clear();
    this.sessionUserAgent.clear();
    this.sessionTransport.clear();
    // Wholesale teardown: drop grants without per-entry audit noise but
    // keep the sweep timer so the store can be reused after a subsequent
    // `start()`. The audit ring buffer still carries each grant's original
    // `grant.issued` entry; teardown is an environmental event, not a user
    // action worth a `grant.revoked` per tool.
    this.grantCache.clearAll();

    for (const bucket of this.resourceSubscriptions.values()) {
      for (const unsub of bucket.values()) {
        try {
          unsub();
        } catch {
          // best-effort during teardown
        }
      }
    }
    this.resourceSubscriptions.clear();
  }
}
