import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  ActionContext,
  ActionDispatchResult,
  BuiltInActionId,
} from "../../../shared/types/actions.js";
import type {
  McpAuditRecord,
  McpApprovalReason,
  McpApprovalScope,
  McpAuditResult,
  McpConfirmationCondition,
  McpConfirmationDecision,
  McpDelegationOffer,
  McpDispatchAuthorization,
  McpHostPreview,
  McpRequester,
  McpRuntimeSnapshot,
  McpRuntimeState,
} from "../../../shared/types/ipc/mcpServer.js";
import type { HelpAssistantTier } from "../../../shared/types/ipc/maps.js";
import type { AgentState } from "../../../shared/types/agent.js";
import {
  type WaitUntilIdleResult,
  DEFAULT_WAIT_UNTIL_IDLE_TIMEOUT_MS,
  MAX_WAIT_UNTIL_IDLE_TIMEOUT_MS,
  WAIT_UNTIL_IDLE_INPUT_SCHEMA,
  WAIT_UNTIL_IDLE_OUTPUT_SCHEMA,
  WAIT_UNTIL_IDLE_DESCRIPTION,
} from "../../../shared/types/terminalWaitUntilIdle.js";
import {
  ACTIONS_LIST_TOOL,
  CORE_TIER_TOOLS as CORE_TIER_TOOLS_LIST,
  FULL_TIER_ADDONS as FULL_TIER_ADDONS_LIST,
  toNonRendererOwnedTools,
} from "../../../shared/config/helpAssistantTierAllowlists.js";
import { MCP_EXTERNAL_TIER_TOOLS } from "../../../shared/config/mcpExternalTierAllowlist.js";
import {
  MCP_TOOL_NAME_STYLE_HEADER as MCP_TOOL_NAME_STYLE_HEADER_CANONICAL,
  MCP_WORKSPACE_ID_HEADER as MCP_WORKSPACE_ID_HEADER_CANONICAL,
} from "../../../shared/config/mcpClientConfigs.js";
import { MCP_RESPONSE_TEXT_MAX_BYTES } from "../../../shared/config/mcpLimits.js";
import { safeSerializeToolResult } from "../../utils/safeSerializeToolResult.js";
import { buildToolCallTextResult } from "./toolCallResult.js";
import type { RelayedNotice } from "./terminalNotify.js";

// Re-exported for SDK-free consumers that historically imported from here.
// `readinessProbe.ts` and `pluginMcpHash.ts` import from the standalone homes
// directly — this module value-imports the MCP SDK's `types.js` above, so an
// eager import edge into it drags zod schema construction onto the boot path.
export { ACTIONS_LIST_TOOL, safeSerializeToolResult };

export {
  type WaitUntilIdleResult,
  DEFAULT_WAIT_UNTIL_IDLE_TIMEOUT_MS,
  MAX_WAIT_UNTIL_IDLE_TIMEOUT_MS,
  WAIT_UNTIL_IDLE_INPUT_SCHEMA,
  WAIT_UNTIL_IDLE_OUTPUT_SCHEMA,
  WAIT_UNTIL_IDLE_DESCRIPTION,
};

export type McpAuthClass = "external" | HelpAssistantTier;
export type HelpTokenValidator = (token: string) => HelpAssistantTier | false;
/**
 * Resolver used at MCP transport handshake to pin a help-session bearer to
 * the renderer WebContents that minted it. Returning a non-null id causes
 * `httpLifecycle` to record the session in `sessionWebContentsMap` and route
 * all of that session's tool calls through the pinned view rather than the
 * "first live view" fallback. Returns null for non-help bearers (api-key /
 * pane tokens), which route by workspace binding or follow window focus.
 */
export type HelpSessionWebContentsResolver = (token: string) => number | null;
/**
 * The project of a help bearer running with no view (#13511), for which the
 * WebContents resolver answers `NO_VIEW_HANDLE`. The session is then routed
 * to the host's own form of each action for that project, never to a window;
 * null for every other bearer.
 */
export type HelpSessionViewlessProjectResolver = (token: string) => string | null;
/**
 * Resolver used at MCP transport handshake to bind a help-session bearer to
 * the `ActionContext` snapshot captured in the renderer at provision time
 * (#8317). Returning a non-null context causes `httpLifecycle` to record it
 * in `sessionContextMap` so every tool call from that session dispatches
 * against the worktree/terminal the user had focused when they launched the
 * assistant — not whatever they happen to be looking at when the model's
 * tool call lands. Returns null for non-help bearers (api-key / pane
 * tokens); an agent pane's snapshot comes from its workspace binding instead.
 */
export type HelpSessionActionContextResolver = (token: string) => ActionContext | null;
/**
 * Resolver used at MCP transport handshake to map a help-session bearer to
 * the public help-session id (the one persisted in the renderer's
 * `helpPanelStore`). The MCP transport mints its own per-connection session
 * id, so without this join the audit log and turn-id lookups can't be
 * correlated back to the help session the user sees. Returns null for
 * non-help bearers (api-key / pane tokens).
 */
export type HelpSessionIdResolver = (token: string) => string | null;
/**
 * Where an ordinary agent pane's MCP session routes (#12486): the workspace it
 * was launched in, not whichever window has focus when a call arrives.
 *
 * The workspace id is the routing identity, re-resolved per call so the pane
 * survives its view being evicted and recreated. `launchWebContentsId` is the
 * view that launched it, preferred while it is alive and still shows the
 * workspace, so a workspace open in two windows keeps routing to the one the
 * pane belongs to instead of failing as ambiguous. `actionContext` is the
 * launch-time snapshot replayed on every dispatch (#8317).
 */
export interface PaneWorkspaceBinding {
  workspaceId: string;
  launchWebContentsId?: number;
  actionContext?: ActionContext;
  /**
   * The project's "Skip confirmations" setting as it stood at launch (#12876).
   * A launch snapshot like the tier: newly launched agents pick up a change.
   */
  skipConfirmations?: boolean;
}
/**
 * Resolver consulted at MCP handshake for an ordinary agent pane bearer's
 * launch workspace (#12486). Consulted only after the help resolvers miss, and
 * confers no origin: the session stays `external`, so binding where its calls
 * land never widens what it may call (#12407).
 */
export type PaneWorkspaceBindingResolver = (token: string) => PaneWorkspaceBinding | null;
/**
 * Resolver consulted at MCP handshake for the principal a per-pane bearer's
 * resource ownership is held under (#12487). Server-derived from the bearer,
 * never from anything the client sends, so one pane cannot name its way into
 * another's resources. Returns null for every other bearer, whose ownership
 * stays with the session.
 */
export type PaneOwnershipPrincipalResolver = (token: string) => string | null;
/**
 * Resolver consulted at MCP handshake for the terminal a per-pane bearer was
 * minted for: the pane its terminal notices are typed into. Null for every
 * other bearer.
 */
export type PaneTerminalResolver = (token: string) => string | null;
/**
 * The terminal a help session is bound to, read when a notice is asked for
 * rather than at handshake: the binding lands when the PTY spawns and goes
 * when it is displaced.
 */
export type HelpSessionTerminalResolver = (helpSessionId: string) => string | null;

/**
 * Main's side of one assistant addressing another (#13496), wired by the help
 * session service: the control itself, and the project a live help session's
 * lane is in, which is all a local assistant caller may reach.
 */
export interface AssistantControlBinding {
  control: NonNullable<
    import("./sessionServerDepsContract.js").SessionServerDeps["assistantControl"]
  >;
  sessionProject(helpSessionId: string): string | null;
  /** The global Assistant's steer of workers it didn't launch (#14551); absent, it has none. */
  steer?: NonNullable<import("./sessionServerDepsContract.js").SessionServerDeps["globalSteer"]>;
  /** The agent the help session runs, so confirmations can follow its skip setting (#14141). */
  sessionAgent?(helpSessionId: string): string | null;
}
/**
 * What an agent pane's workspace-bound dispatch carries beyond an external
 * session's (#12486). Every field is optional, so an external bound session
 * passes nothing and dispatches exactly as it always has.
 */
export interface WorkspaceDispatchOptions {
  /** The pane's launch-time snapshot, replayed as a help session's is (#8317). */
  contextOverride?: ActionContext;
  /** The pane's launch view, preferred while it still shows the workspace. */
  preferredWebContentsId?: number;
  /**
   * Offer "Allow for this session" in any dialog this dispatch raises
   * (#12692). Only an agent pane can hold the grant that button mints.
   */
  offerSessionApproval?: boolean;
  /**
   * Offer "Don't ask again for this kind of action" in any dialog this
   * dispatch raises (#16752), for this machine's own assistant's call. Main
   * keeps what an approval with the tick writes; sent to a local view only,
   * so another machine's view never offers to change this machine's preference.
   */
  delegationOffer?: McpDelegationOffer;
  /**
   * Called once when the person approves a dispatch sent with
   * {@link delegationOffer}: when the view claims the approval, before the
   * action runs, or with the answer when nothing runs here (#16752). Main's
   * own, never sent anywhere.
   */
  onDelegationApproved?: () => void;
  /**
   * The pane or Assistant tab this dispatch came from, for any dialog it
   * raises to name (#14992). Set from the bearer's own surface, never from
   * the call.
   */
  requester?: McpRequester;
  /**
   * Raise the approval dialog and report the decision without dispatching
   * (#12692). How main asks the user about a pane call above its tier before
   * running it — including one that executes in main and never reaches a
   * renderer.
   */
  approvalOnly?: boolean;
  /**
   * Why an `approvalOnly` request is asking, so the dialog words the question
   * truthfully. Absent reads as `above-tier`, the only reason a pane asks.
   */
  approvalReason?: McpApprovalReason;
  /**
   * What another machine shows about an `approvalOnly` call it would run
   * itself (#13501), shown as given in place of a preview this view would
   * build from its own stores.
   */
  hostPreview?: McpHostPreview;
  /** What pre-authorized a `confirmed` dispatch — see `SessionServerDeps.dispatchAction`. */
  authorization?: McpDispatchAuthorization;
  /**
   * When an unconfirmed dispatch may run unasked, settled by the view that
   * holds the pane (#17917). Main sets it, never a caller.
   */
  confirmationCondition?: McpConfirmationCondition;
  /**
   * Main's own walk of `actions.list` (#17036): the view answers with a page of
   * `ACTIONS_LIST_WALK_LIMIT`, so the registry comes back in one round trip.
   * Sent to a local view only; another machine's still pages at the public
   * maximum, which the walk handles. Set by the walk, never from a call.
   */
  actionsListWalk?: boolean;
  /**
   * A global Assistant made the call, through `host.call` into the bound
   * project: this machine's (#18153), or another machine's reaching one of
   * this host's plugin actions (#18255). The view tells the action's handler
   * so. Sent to a local view only, and set by main from the relay's own lane,
   * never from a call's arguments.
   */
  callerOrigin?: "global-assistant";
  /**
   * The calling session's opaque name (#18528), for who an action that writes
   * to a terminal is reported as. Set by main, never from a call's arguments.
   */
  inputPrincipal?: string;
  /**
   * Asked as a person's approval is about to run the action (#18255): why it
   * may no longer, or null. Set by the bridge itself, never by a caller.
   */
  approvalCheck?: () => Error | null;
  /**
   * Another machine is timing this call and didn't say for how long (#14989):
   * a host too old to say, dispatching into the view this Shell drives it
   * from. Its view can't hold the call open past the plain deadline, which is
   * as long as that host waits.
   */
  fixedDeadline?: true;
  /**
   * The latest this dispatch may stay open, on this machine's clock (#15699):
   * what another machine said it waits, less the trip back, or the deadline
   * of the relayed call it runs for. A confirmation it raises still gets its
   * phases, but none past this, and neither does any wait on another machine.
   */
  holdUntil?: number;
  /**
   * A call one of another machine's assistants made here through its Shell
   * (#13493). Anything but a read runs only in that Shell's own view of the
   * workspace, the one the drive lease says drives it, or on this host as that
   * Shell while nobody drives it (#13501); never in another machine's view,
   * whose authority the relay would then be borrowing.
   */
  relay?: {
    linkSessionId: string;
    readOnly: boolean;
    /**
     * The Shell's own `host.call` this dispatch runs (#15698), named to that
     * Shell's view so it can match the call to one of its own and apply its
     * own assistant's confirmations preference. Grants nothing here.
     */
    call?: { callId: string; helpSessionId: string };
    /**
     * One of this machine's own assistants reaching another of its projects
     * (#14024): a change runs through this machine's own view of it, or here
     * while no view shows it, and never while another machine drives it.
     */
    local?: true;
    /**
     * One of the plugin actions that opted into `assistantReach`, for a global
     * Assistant (#18153, #18255): it runs only in this machine's own view of
     * the project, where its dialog is asked, never while another machine
     * drives it, and never without a view.
     */
    pluginAction?: true;
    /**
     * This host's consent to the requesting machine's assistants, read again
     * before a person's approval of a plugin action runs it (#18255).
     */
    stillAccepted?: () => boolean;
    /**
     * Whether the caller still waits on this call, read before a person's
     * approval of a plugin action runs it (#18255): a call it cancelled or
     * stopped waiting on runs nothing.
     */
    callLive?: () => boolean;
    /**
     * Asks the person at the requesting Shell, in its own window, about this
     * one call when no view here can (#13501). Absent, an unapproved
     * confirm-gated call the host runs itself is refused.
     */
    requestApproval?: (
      ask: import("../viewless/index.js").ViewlessApprovalAsk
    ) => Promise<import("../viewless/index.js").ViewlessApprovalDecision>;
    /**
     * A local call's preset move, offered as one the view may run unasked
     * once it finds it the pane's next own step (#17917): bound to this one
     * call, so the view's project is all it is told.
     */
    nextFallback?: (projectId: string, actionId: string, args: unknown) => (() => void) | null;
  };
}
export type { HelpAssistantTier };

export { MCP_SERVER_KEY } from "../../../shared/config/mcpClientConfigs.js";

export const DEFAULT_PORT = 45454;
export const MAX_PORT_RETRIES = 10;
export const MCP_SSE_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Live sessions one pane or help-session bearer may hold, across both
 * transports. They never idle out (#13635, #18517), so this bounds a client
 * that keeps initializing without closing; `SessionStore.armIdleTimer` retires
 * one to admit a new one. Same bound as the plugin route's (#13532).
 */
export const MCP_PRINCIPAL_SESSION_CAP = 8;

/**
 * Cadence of the SSE comment heartbeat on an open `/sse` stream. Well inside
 * undici's 300 s body timeout, which is what Claude Code's client applies.
 */
export const MCP_SSE_HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Lifetime of a renderer-approved session-tier elevation (the tier-mismatch
 * banner's "Set project default", via {@link minimumPermittingTier}). After
 * this window the session silently decays back to its pre-elevation baseline
 * — the tier it held when the elevation was accepted, not the newly-saved
 * project default — so a stale elevation can't outlive the user's intent
 * across hibernate/wake and project switches
 * (#8462). The next out-of-baseline tool call re-triggers the tier-mismatch
 * banner — there is no separate decay notification. The window is awake-time
 * corrected via {@link SystemSleepService.getAwakeTimeSince} so suspend time
 * doesn't count against it, exactly like the idle reaper. Intentionally
 * equal to {@link MCP_SSE_IDLE_TIMEOUT_MS}: a tier can never silently apply
 * to a session the idle reaper has already collected. A pane or help-session
 * bearer's session is never reaped (#13635, #18517); the elevation still decays
 * on this timer.
 */
export const MCP_TIER_ELEVATION_TTL_MS = 30 * 60 * 1000;

export {
  MCP_GRANT_TTL_MS,
  MCP_GRANT_MAX_LIFETIME_MS,
  MCP_NATIVE_GRANT_DEFAULT_MAX_USES,
  MCP_NATIVE_GRANT_MIN_MAX_USES,
  MCP_NATIVE_GRANT_MAX_MAX_USES,
  MCP_NATIVE_GRANT_MAX_ALLOWED_TOOLS,
  MCP_NATIVE_GRANT_MIN_TTL_MS,
} from "../../../shared/config/mcpGrants.js";

/**
 * Periodic sweep cadence for the grant cache's lazy-expiry map. Lazy
 * eviction on read is the source of truth; the sweep is a memory-hygiene
 * pass that keeps idle sessions' expired entries from accumulating between
 * reads.
 */
export const MCP_GRANT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Number of consecutive `(sessionId, toolId)` denials before the renderer
 * banner is silenced. The audit record is always written. The counter
 * resets when a grant is issued for the pair or when the session ends.
 */
export const MCP_DENIAL_SILENCE_THRESHOLD = 2;

export const MCP_MANIFEST_REQUEST_TIMEOUT_MS = 5_000;
export { MCP_DISPATCH_TIMEOUT_MS } from "../../../shared/config/mcpConfirmWindow.js";

export const MAX_RESTART_ATTEMPTS = 5;
export const RESTART_BASE_DELAY_MS = 500;
export const RESTART_MAX_DELAY_MS = 15_000;
export const RESTART_JITTER_MS = 250;
export const RESTART_STABLE_RESET_MS = 30_000;

/**
 * Deadline for the graceful stop drain (#8779). `server.close()` lets
 * in-flight requests finish; if they don't complete within this window the
 * remaining sockets are force-closed so the listening port is released for
 * the next start. Short by design — a settings toggle shouldn't hang on a
 * stuck external client, and well-behaved tool calls finish well inside 3s.
 */
export const MCP_STOP_DRAIN_TIMEOUT_MS = 3_000;

export function mapAgentStateToBusyState(state: AgentState | undefined): "working" | "idle" {
  return state === "working" ? "working" : "idle";
}

export function mapAgentStateToIdleReason(
  state: AgentState | undefined
): WaitUntilIdleResult["idleReason"] {
  switch (state) {
    case "idle":
      return "idle";
    case "waiting":
      return "waiting_for_user";
    case "completed":
      return "completed";
    case "exited":
      return "exited";
    default:
      return "unknown";
  }
}

export const AUDIT_FLUSH_DEBOUNCE_MS = 2000;
export const CONFIRMATION_REQUIRED_CODE = "CONFIRMATION_REQUIRED";
export const USER_REJECTED_CODE = "USER_REJECTED";
export const CONFIRMATION_TIMEOUT_CODE = "CONFIRMATION_TIMEOUT";
export const EXECUTION_ERROR_CODE = "EXECUTION_ERROR";
export const BINDING_STALE = "BINDING_STALE";
export const SESSION_BINDING_GONE = "SESSION_BINDING_GONE";
/**
 * The session itself no longer exists — revoked, idled out, or closed — so the
 * request cannot be authorized against any tier (#11799).
 *
 * Distinct from {@link SESSION_BINDING_GONE}, which describes a session that is
 * still live but can no longer reach the workspace it bound to at handshake.
 * That one says "your target went away"; this one says "you went away". A
 * client can recover from a binding failure by rebinding, but the only recovery
 * from this is a new session, so conflating them would tell a client to retry a
 * route it no longer has any session to route.
 */
export const SESSION_GONE = "SESSION_GONE";
/**
 * No frontend is attached to the project the call needs one for, and the host
 * has no form of the action it could run on its own. Retriable: attaching a
 * frontend, locally or from another machine, makes the same call work.
 * Distinct from {@link SESSION_BINDING_GONE} so a caller can tell "open
 * Daintree, or ask for something the host can do alone" from a lost route.
 */
export const NO_FRONTEND_ATTACHED_CODE = "NO_FRONTEND_ATTACHED";
/**
 * A dispatch refused before it reached any view because the call's own
 * deadline left no room to run it (#18468): nothing ran, so a retry with more
 * time is safe. Distinct from {@link EXECUTION_ERROR_CODE} so a reader such as
 * `host.status` can say the read ran out of time rather than that it failed.
 */
export const DISPATCH_NOT_SENT_CODE = "DISPATCH_NOT_SENT";
export const MCP_DEDUP_KEY_COLLISION_CODE = "MCP_DEDUP_KEY_COLLISION";
export const PRE_AUTH_FAILED_CODE = "PRE_AUTH_FAILED";
export const INVALID_URL_CODE = "INVALID_URL";
/**
 * The named resource is not one this session created, so an `*Owned` cleanup
 * tool will not act on it (#11909).
 *
 * Deliberately one code for three situations — the id never existed, it belongs
 * to another MCP session, or it belongs to the user, a plugin, or the in-app
 * assistant. Distinguishing them would turn the cleanup tools into an
 * enumeration oracle: a caller could probe ids and read "exists but not yours"
 * apart from "no such thing", learning the shape of a view it was never granted
 * (`terminal.list` shows it the bound view's panels, not other workspaces').
 * The refusal is also uniform in time — it is a Map lookup either way — and it
 * lands BEFORE the delegated dispatch, so a refused call never reaches the
 * renderer at all.
 *
 * Schema-invalid arguments still fail as ordinary validation errors; this code
 * is only for a well-formed id the session has no authority over.
 */
export const RESOURCE_NOT_OWNED_CODE = "RESOURCE_NOT_OWNED";

/**
 * Re-exported from its canonical home in `shared/types/ipc/mcpServer.ts`, which
 * is where it had to move once the renderer needed it too (#11808). Kept
 * exported from here so the main-process modules that have always imported it
 * from this file keep working — one definition, two spellings of the path.
 */
export type { McpSessionOrigin } from "../../../shared/types/ipc/mcpServer.js";

/**
 * Lookup key for the workspace-selector header on an incoming request (#11789).
 *
 * Derived from the canonical spelling the config builders emit rather than
 * written out again, because Node lower-cases incoming header names and the two
 * strings would otherwise be free to drift — leaving clients sending a header
 * the server no longer reads.
 */
export const MCP_WORKSPACE_ID_HEADER = MCP_WORKSPACE_ID_HEADER_CANONICAL.toLowerCase();

/** Query-param spelling of {@link MCP_WORKSPACE_ID_HEADER}, for clients that cannot set headers. */
export const MCP_WORKSPACE_ID_QUERY_PARAM = "workspaceId";

/** Lookup key for the tool-name-style header (#18461), lower-cased as Node delivers it. */
export const MCP_TOOL_NAME_STYLE_HEADER = MCP_TOOL_NAME_STYLE_HEADER_CANONICAL.toLowerCase();

/**
 * `capabilities.experimental` key carrying the workspace a session resolved to,
 * echoed in the `initialize` result so a client can verify its binding before
 * issuing a single mutation (#11789).
 *
 * Declared at `Server` construction — the SDK folds `getCapabilities()` into the
 * initialize result itself, so no handler of ours is involved. Registering a
 * second `InitializeRequestSchema` handler to inject `_meta` instead would skip
 * the SDK's own `_oninitialize`, losing the `_clientCapabilities` /
 * `_clientVersion` capture that `getClientCapabilities()` — and therefore the
 * elicitation-capability negotiation — depends on.
 *
 * Distinct from {@link RESOLVED_WORKSPACE_META_KEY}: that reports where a call
 * actually landed, after the fact. This declares where every call *will* land.
 */
export const WORKSPACE_BINDING_CAPABILITY_KEY = "org.daintree/workspace-binding";

/**
 * Payload advertised under {@link WORKSPACE_BINDING_CAPABILITY_KEY} (#11789).
 *
 * `workspaceId` is the routing identity and is always present — it is the value
 * the client sent and the one every later call resolves through. `kind` and
 * `workspacePath` are human-verification detail resolved from the bound view;
 * they are optional because a host whose view manager predates the workspace-ref
 * accessor still binds and routes correctly, and losing a label must never cost
 * a working binding.
 */
export interface McpWorkspaceBinding {
  workspaceId: string;
  kind?: DispatchedWorkspaceRef["kind"];
  workspacePath?: string;
}

/**
 * JSON-RPC error code for a refused handshake (#11789). In the `-32000..-32099`
 * range the spec reserves for implementation-defined server errors, and distinct
 * from the `-32001` this server already returns for "Session not found" so a
 * client can tell "your selector is wrong" from "your session expired".
 */
export const MCP_HANDSHAKE_REJECTED_CODE = -32002;

/**
 * Stable machine-readable reasons a workspace selector was refused, carried in
 * `error.data.code`. Clients branch on these; the human-readable `message` is
 * free to change.
 *
 * Every member describes a selector that will *never* become valid, because a
 * refused handshake is permanent in practice: no MCP client SDK retries a
 * non-2xx `initialize`, so a 400 costs the client Daintree's whole tool surface
 * for its lifetime (#12082). State that the user can fix — the workspace has no
 * live view, or has two — therefore binds instead of refusing, and reports the
 * unreachable route per call as a retriable `SESSION_BINDING_GONE`. The two
 * codes that used to cover it (`WORKSPACE_NOT_FOUND`, `WORKSPACE_AMBIGUOUS`)
 * are deliberately gone rather than left unreachable, so a future rejection
 * cannot quietly reintroduce a terminal answer to a transient condition.
 */
export type McpWorkspaceSelectorRejectionCode =
  /** Header and query param both present, naming different workspaces. */
  | "WORKSPACE_SELECTOR_MISMATCH"
  /**
   * Empty, repeated, or comma-folded selector — no single unambiguous value —
   * or a value that is not shaped like a workspace id at all (#12082).
   */
  | "WORKSPACE_SELECTOR_INVALID"
  /** Selector sent by a bearer that binds through its own renderer pin instead. */
  | "WORKSPACE_SELECTOR_NOT_ALLOWED";

/**
 * Why a Daintree Assistant's bearer was refused at the handshake (#16765),
 * carried in `error.data.code` beside the selector codes above. The server
 * recognised the bearer as an Assistant's, but not everything that ties it to
 * its Assistant resolved: the view it was opened in, the project of one with
 * no view, or its help session. Admitting it anyway would give it another
 * kind of session's tools and none of its own, so it gets none: no client
 * retries a refused `initialize`, so the session stays without Daintree tools
 * until its Assistant starts again.
 */
export const ASSISTANT_BINDING_INCOMPLETE_CODE = "ASSISTANT_BINDING_INCOMPLETE";

/**
 * Application-level convention: codes here flag transient failures that a
 * model could reasonably retry without changing arguments. Other codes are
 * structural (validation, permission, missing entity) and a retry would just
 * fail the same way. Not part of the MCP spec — surfaced in the tool-error
 * JSON payload and McpError.data on resource errors.
 */
export const RETRIABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  EXECUTION_ERROR_CODE,
  CONFIRMATION_TIMEOUT_CODE,
  NO_FRONTEND_ATTACHED_CODE,
]);

export interface McpErrorPayload {
  code: string;
  message: string;
  details?: unknown;
  retriable: boolean;
  errorCategory?: "transient" | "validation" | "business" | "permission";
}

/**
 * Build the structured envelope shared by both surfaces:
 * - Tool path: serialised as JSON in `content[0].text` alongside `isError: true`
 * - Resource path: passed as `data` on the thrown `McpError`
 *
 * `details` is run through `JSON.stringify` once as a safety check — the SDK's
 * transport will stringify the payload again when serialising `McpError.data`
 * or the tool response, and an unserialisable `details` (BigInt, Symbol,
 * circular ref) would crash that downstream serialisation. On failure the
 * field is replaced with `{ serializationError: true }`. `details` is omitted
 * entirely when the caller passes `undefined`, but a caller-supplied `null`
 * is preserved.
 */
export function buildMcpErrorPayload(input: {
  code: string;
  message: string;
  details?: unknown;
  /**
   * Per-instance override of the code-keyed default (#12082).
   *
   * {@link RETRIABLE_ERROR_CODES} answers from the code alone, which cannot
   * describe `SESSION_BINDING_GONE`: it is raised by two failures with opposite
   * answers — a destroyed pinned WebContents, which never comes back, and a
   * workspace whose view the user is about to open, which does. Callers that
   * hold the failing instance pass its own verdict here; everyone else keeps
   * the set lookup.
   */
  retriable?: boolean;
}): McpErrorPayload {
  const payload: McpErrorPayload = {
    code: input.code,
    message: input.message,
    retriable: input.retriable ?? RETRIABLE_ERROR_CODES.has(input.code),
  };
  if (
    input.code === BINDING_STALE ||
    input.code === SESSION_BINDING_GONE ||
    input.code === SESSION_GONE
  ) {
    payload.errorCategory = "business";
  }
  if (input.details !== undefined) {
    let safeDetails: unknown = input.details;
    try {
      JSON.stringify(input.details);
    } catch {
      safeDetails = { serializationError: true };
    }
    payload.details = safeDetails;
  }
  return payload;
}

/**
 * Tool-path error envelope. The text is plain JSON so existing
 * `.toContain("CODE")` assertions remain green and models can `JSON.parse` it
 * for self-correction. Typed as `CallToolResult` so the SDK union (which
 * includes a separate task-result variant requiring `task`) accepts it at
 * the `setRequestHandler` call site.
 */
export function buildToolError(input: {
  code: string;
  message: string;
  details?: unknown;
  /** Forwarded verbatim to {@link buildMcpErrorPayload} (#12082). */
  retriable?: boolean;
}): CallToolResult {
  const payload = buildMcpErrorPayload(input);
  // Budgeted like a success body: `details` is renderer-supplied and unbounded,
  // so without the cap the same oversized-result bug stays reachable through
  // failures (#11526). `isError` survives — the call really did fail.
  return buildToolCallTextResult(JSON.stringify(payload), { isError: true });
}

/**
 * `_meta` key carrying the workspace a tool call actually ran against (#11536).
 * Namespaced per the MCP `_meta` convention so it can't collide with keys from
 * other servers in an aggregating client. This string is an external contract:
 * MCP clients read it by name, so changing it is a breaking change.
 */
export const RESOLVED_WORKSPACE_META_KEY = "org.daintree/resolved-workspace";

/**
 * `_meta` key a relayed call carries its Shell's callId under (#13493), so
 * this host's audit record of the tool shares it with the Shell's record of
 * the `host.call`. Read only on relayed sessions.
 */
export const RELAY_CALL_ID_META_KEY = "org.daintree/relay-call-id";

/**
 * Stamp the resolved workspace onto a tool result (#11536).
 *
 * Top-level `_meta` rather than `structuredContent`, so it never has to satisfy
 * (or violate) an action's declared output schema. Returns the result untouched
 * when identity couldn't be resolved — the key's absence means "unknown", and
 * failing to resolve it must never alter the action's own outcome. Other
 * `_meta` keys are preserved; only Daintree's own key is overwritten, so a
 * value already sitting there can't spoof the authoritative stamp.
 */
export function withResolvedWorkspace<T extends CallToolResult>(
  result: T,
  workspace: DispatchedWorkspaceRef | undefined
): T {
  if (!workspace) return result;
  return {
    ...result,
    _meta: {
      ...(result._meta ?? {}),
      [RESOLVED_WORKSPACE_META_KEY]: { ...workspace },
    },
  };
}

export type McpTier = "core" | "full" | "external";

// Tier tool lists live in `shared/config/helpAssistantTierAllowlists.ts` so the
// renderer's blast-radius preview can read them without an IPC round-trip. The
// arrays remain the single source of truth; this module just lifts them into
// Sets for O(1) membership checks at dispatch time.
const CORE_TOOLS: ReadonlySet<string> = new Set(CORE_TIER_TOOLS_LIST);
const FULL_TOOLS: ReadonlySet<string> = new Set([
  ...CORE_TIER_TOOLS_LIST,
  ...FULL_TIER_ADDONS_LIST,
]);

export function unionSet(...sets: ReadonlySet<string>[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const set of sets) {
    for (const value of set) out.add(value);
  }
  return out;
}

// The external tier surface lives in `shared/config/mcpExternalTierAllowlist.ts`
// alongside the in-app tool sets, so all of them are curated in one place and
// the renderer can budget-test the surface without an IPC round-trip. See that
// file for the selection rule and why the size is a hard constraint.
const MCP_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(MCP_EXTERNAL_TIER_TOOLS);

/**
 * The surfaces as Daintree's own assistant sees them — `help` sessions. Every
 * other session is admitted against
 * {@link NON_RENDERER_OWNED_TIER_ALLOWLISTS}.
 */
export const TIER_ALLOWLISTS: Readonly<Record<McpTier, ReadonlySet<string>>> = {
  core: CORE_TOOLS,
  full: FULL_TOOLS,
  external: MCP_TOOL_ALLOWLIST,
};

/**
 * The same three surfaces as {@link TIER_ALLOWLISTS}, admitted against by every
 * session whose origin is not renderer-owned — an agent pane's bearer at a
 * ladder tier, or an api-key client (#12407). Each unscoped panel or worktree
 * tool is swapped for its owned twin and the reserved tools are removed; see
 * `toNonRendererOwnedTools`.
 *
 * `external` is projected too even though its allowlist is curated without the
 * unscoped ids: the projection is what keeps a future edit to that list from
 * quietly handing unscoped terminal input back to a third-party client.
 */
export const NON_RENDERER_OWNED_TIER_ALLOWLISTS: Readonly<Record<McpTier, ReadonlySet<string>>> = {
  core: new Set(toNonRendererOwnedTools([...CORE_TOOLS])),
  full: new Set(toNonRendererOwnedTools([...FULL_TOOLS])),
  external: new Set(toNonRendererOwnedTools([...MCP_TOOL_ALLOWLIST])),
};

export const TIER_NOT_PERMITTED_CODE = "TIER_NOT_PERMITTED";

/**
 * Where the strictest known client cuts `instructions` off. Claude Code
 * hard-truncates at 2 KiB, and our tail is the authorization paragraph — the
 * one sentence whose loss would leave a model guessing at why a call was
 * denied.
 */
const MCP_INSTRUCTIONS_CLIENT_TRUNCATION_BYTES = 2_048;

/**
 * Headroom held back from the client cap so the next paragraph someone adds
 * does not have to arrive in the same edit as a re-measurement of the whole
 * string. Slack for a future author, not slack to spend on prose.
 */
const MCP_INSTRUCTIONS_RESERVE_BYTES = 512;

/**
 * Authoring budget for {@link MCP_SERVER_INSTRUCTIONS}, enforced by test rather
 * than by runtime truncation (#11541) — silently cutting controlled static text
 * is strictly worse than failing an author's edit, so this is a ceiling the
 * suite asserts, not a bound `truncateText` applies.
 *
 * Derived rather than written as a literal so the reserve cannot be quietly
 * spent by editing one number: raising this means raising the client cap or
 * lowering the reserve, both of which read as the decisions they are.
 */
export const MCP_SERVER_INSTRUCTIONS_MAX_BYTES =
  MCP_INSTRUCTIONS_CLIENT_TRUNCATION_BYTES - MCP_INSTRUCTIONS_RESERVE_BYTES;

/**
 * The `instructions` string sent once in the MCP `initialize` result (#11541).
 * Clients fold it into the model's system prompt at session start, so this is
 * the only place to establish cross-cutting workflow rules before the model has
 * picked a tool. Per the MCP spec, it deliberately does not restate tool
 * descriptions — every line here is guidance no single tool's description
 * carries.
 *
 * Deliberately static and tier-agnostic even though the tier is knowable at
 * construction (`httpLifecycle.ts` resolves it before `createSessionServer`).
 * `instructions` is sent once and has no update notification, while in-app tiers
 * elevate and decay mid-session and grants widen the surface transiently — a
 * tier-specific sentence would silently rot, whereas the generic tier-model
 * sentence stays true for the life of the session.
 *
 * Tool ids appear as literal prose rather than interpolated constants on
 * purpose: the suite extracts every dotted id from this text and asserts it is
 * a real action, so renaming a tool fails a test naming this text as newly
 * lying instead of silently rewriting what the model is told.
 *
 * On the discovery paragraph: it must not imply that an unlisted name is
 * callable. #11582 tried withholding tools from `tools/list` while keeping them
 * dispatchable and it does not work — no shipped client sends `tools/call` for
 * a name it never received — so #11585 made the listing and the callable set
 * the same boundary. Telling a model otherwise would send it probing for names
 * it cannot invoke.
 *
 * It stops there rather than describing the first-party existence catalog
 * (#12117), which reports out-of-tier ids to renderer-owned sessions. This
 * string is static and origin-agnostic, sent verbatim to api-key clients that
 * never receive that catalog, so a sentence about it would be false for most of
 * its readers. The rule for reading a stub belongs in each first-party client's
 * own prompt — `scripts/assistant-src/` for the ones this repo ships.
 *
 * What it must NOT say is that an unlisted name cannot be called. `tools/list`
 * is built from the static tier gate alone, while dispatch also honours live
 * per-tool and native grants — so a granted tool is genuinely callable while
 * absent from the listing, and an absolute claim here would contradict the
 * grant flow the tier-mismatch banner exists to drive.
 *
 * The shell sentence is scoped to external clients deliberately. The in-app
 * `core` set withholds most of `full` on purpose, so an unscoped "use your
 * shell when a tool is missing" would read to a `core` model as licence to
 * route around its own authorization floor.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "Daintree drives IDE-owned worktrees, recipes and agent terminals. Use your own shell for repository, file, git and forge work; that is not licence to route around an in-app tier.",

  "Call only listed tools. `actions.search` finds one by intent and `actions.getSchema` gives its arguments; neither widens access.",

  "Resolve worktree and terminal ids before scoped actions. A send returns once accepted, not when the work is done. From an agent pane or the assistant, pass `notify: true` and end your turn: Daintree types the result into your prompt. Otherwise wait with `terminal.waitUntilIdle`, never a polling loop, and read `idleReason` before an irreversible step.",

  "In-app sessions run the `core` or `full` tool set; `external` is its own allowlist. A call outside yours returns `TIER_NOT_PERMITTED`, or from an agent pane asks the user; `USER_REJECTED` means they declined. Retry a `retriable: false` only after something changes.",
].join("\n\n");

/**
 * The `instructions` for Daintree's own assistant sessions — the sidebar help
 * assistant. Each backend ships its own prompt that carries the rules above in
 * fuller form, and Codex in code mode repeats a server's instructions inside
 * every one of its tool descriptions, so the long text cost those sessions
 * ~1 KB per tool each time the model looked a tool up.
 */
export const MCP_ASSISTANT_SERVER_INSTRUCTIONS =
  "Daintree's control surface for its own assistant; your instruction file has the rules. `actions.search` finds a tool by intent.";

/**
 * Creation-tool allowlist for per-session idempotency dedup. LLMs replay
 * tool calls during multi-step planning, especially across reconnects.
 * Inside the TTL window a duplicate call returns the original result
 * instead of redispatching, with an args-hash guard rejecting same-key
 * different-args replays as a collision (#8429).
 *
 * A tool belongs here only when all three hold: (a) an LLM retrying after a
 * transient error or reconnect is realistic, (b) the repeat leaves a durable
 * or immediately user-visible artifact — an orphaned terminal, a redundant
 * agent, a duplicate issue/PR/comment/review — and (c) an intentional
 * same-argument repeat inside the TTL is not a normal use case.
 *
 * (c) is what bounds the list. Navigation (`forge.open*`, browser opens)
 * is out: reopening a URL the user closed must dispatch again, and a
 * silent 120s no-op reads as a broken tool. Repeatable commands
 * (`terminal.sendCommand`, `git.stage*`) are out for the same reason. So are
 * idempotent state-sets (close/reopen/draft/edit, label and assignee
 * add/remove, resource pause/resume/teardown): they create no duplicate to
 * suppress, so caching buys nothing and costs correctness — in a set → unset
 * → set sequence the third call matches the first, the cached success
 * returns, and the state stays unset (#11534 dropped `forge.assignIssue` for
 * exactly this).
 *
 * Deletes are out, both `worktree.delete` and `worktree.deleteOwned`, on the
 * path-reuse ground that keeps `worktree.create` off: worktree ids are paths,
 * and delete → recreate at the same path is a supported workflow, so an
 * identical second delete inside the TTL can name a genuinely different
 * worktree. A cached answer there reported success for a delete that never
 * ran and asked no confirmation (#15791). Concurrent identical deletes are not
 * singleflighted either: lookup runs right after admission and the native
 * grant charge, so a shared promise hands the duplicate the first call's
 * outcome, and for `worktree.deleteOwned` that skips the duplicate's own
 * ownership check and process guard (#15729). Each delete call goes through
 * its own checks and confirmation policy and returns its own result or
 * refusal, so a concurrent duplicate that passes its checks raises a second
 * dialog, or dispatches a second time when pre-authorized.
 *
 * The forge writes that used to sit here left MCP with the core/full split, so
 * no replay of them can arrive.
 *
 * `git.commit` and `git.push` are the tempting case that still fails (c), so
 * #11534 dropped them. Neither takes an argument a legitimate repeat varies:
 * `git.push` gets only `{cwd, setUpstream}`, and `git.commit` commits
 * whatever the index holds, so a second push after a new commit — or a
 * repeated `wip` message — is same-argument and would be swallowed as a
 * cached success for work that never happened. The replay they would absorb
 * is cheap by comparison: a redundant push prints "Everything up-to-date"
 * and a redundant commit errors visibly on an empty index. The trade only
 * flips with state-aware keying (HEAD for push, index identity for commit).
 *
 * History: seeded by #7554, made safe to widen by the args-hash collision
 * guard (#8429), widened again in #9156, then corrected against the criterion
 * above in #11534 — which added the creation tools that were missing and
 * dropped the navigation, idempotent and git-write entries that never met it.
 * #15791 dropped `worktree.delete`, the last entry kept for its replay alone.
 */
const MCP_DEDUP_ALLOWLIST_ENTRIES = [
  // Panel/agent spawns — a replay leaves an orphaned terminal or a second
  // agent (#11534).
  "terminal.new",
  "agent.launch",
  "recipe.run",

  // Worktree/workflow creation. `workflow.startWorkOnIssue` is a creation
  // superset of the two below it — a replay duplicates the entire work setup
  // (worktree + branch + agent + injected context) (#11534). Provisioning
  // spins up a remote/cloud resource a retry could double. Creating a worktree
  // is deliberately absent: deleting one leaves its branch behind and the host
  // reuses that stale branch on the next create (#6463), so create → delete →
  // recreate with identical arguments is a supported workflow, and caching the
  // first id would hand back a worktree that no longer exists (#11880).
  "worktree.createWithRecipe",
  "workflow.startWorkOnIssue",
  // A replay of a completed call would launch a second agent into the
  // worktree its create step's entry, keyed to the call, hands back (#15738).
  "agent.launchInNewWorktree",
  "worktree.resource.provision",
  // Neither delete variant belongs here, cached or singleflighted: see the
  // path-reuse paragraph above (#11909 for `worktree.deleteOwned`, #15791 for
  // `worktree.delete`).
] as const satisfies readonly BuiltInActionId[];

export const MCP_DEDUP_ALLOWLIST: ReadonlySet<string> = new Set(MCP_DEDUP_ALLOWLIST_ENTRIES);

/**
 * Dedup window for the creation-tool allowlist. Sized to cover the MCP
 * dispatch timeout (30s) plus a generous LLM retry window without growing
 * unbounded inside a long-running Electron process.
 */
export const MCP_DEDUP_TTL_MS = 120_000;

/**
 * Maximum number of cached results per session in the dedup result cache.
 * Entries are lazy-evicted on read once expired, but a session that issues
 * many unique creation calls (e.g. each with a fresh `requestKey`) would
 * otherwise accumulate entries up to the idle timeout. FIFO-evict on
 * insertion above this cap so memory stays bounded at session lifetime.
 */
export const MCP_DEDUP_MAX_ENTRIES_PER_SESSION = 256;

/**
 * Compute the minimum non-external tier that permits the given tool, on the
 * surface the caller's origin is admitted against. Used to tell the renderer
 * how to elevate the session in response to a TIER_NOT_PERMITTED denial:
 * "Set project default" elevates to it, and "Allow this tool" mints a grant
 * for the one tool that needed it without elevating the tier at all. Returns
 * `null` when no in-app tier permits the tool — an unknown id, one that is off
 * MCP entirely, or one this origin never reaches.
 *
 * The `external` tier is intentionally excluded because it's a peer of the
 * in-app tiers (api-key sessions only) and is never the right target for
 * renderer-driven elevation.
 */
export function minimumPermittingTier(
  toolId: string,
  rendererOwnedOrigin = true
): HelpAssistantTier | null {
  const allowlists = rendererOwnedOrigin ? TIER_ALLOWLISTS : NON_RENDERER_OWNED_TIER_ALLOWLISTS;
  if (allowlists.core.has(toolId)) return "core";
  if (allowlists.full.has(toolId)) return "full";
  return null;
}

export type ResourceKind = "pulse" | "scrollback" | "agentState" | "issues" | "binding";

export interface ParsedResourceUri {
  kind: ResourceKind;
  id: string;
}

export const RESOURCE_BACKING_ACTIONS: Readonly<Record<ResourceKind, string>> = {
  pulse: "git.getProjectPulse",
  scrollback: "terminal.getOutput",
  agentState: "terminal.list",
  issues: "forge.listIssues",
  // `binding` reads no renderer state at all, so its gate is about who should
  // be able to ask "is my workspace reachable" — the same audience that can
  // enumerate workspaces. Riding an already-permitted tool id is also what
  // keeps this off the external tool budget, which is spent (#12313).
  binding: "workspace.list",
};

/**
 * The one URI for {@link ResourceKind} `binding` — a session's own binding, not
 * an addressable workspace.
 *
 * `current` follows `daintree://project/current/issues`: a caller-relative
 * pseudo-id, because a bound session has exactly one binding and naming another
 * workspace here would invite exactly the cross-workspace read the binding
 * exists to prevent.
 */
export const WORKSPACE_BINDING_RESOURCE_URI = "daintree://workspace/current/binding";

export const RESOURCE_TEXT_MAX_BYTES = MCP_RESPONSE_TEXT_MAX_BYTES;

export const RESOURCE_SCROLLBACK_TAIL_LINES = 200;

export interface PromptRenderContext {
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeIssueNumber?: number;
  terminalOutput?: string;
}

export interface PromptArgumentDefinition {
  name: string;
  description: string;
  required: boolean;
}

export interface PromptDefinition {
  name: string;
  description: string;
  arguments: PromptArgumentDefinition[];
  render(args: Record<string, string>, context: PromptRenderContext): string;
}

export const PROMPT_TERMINAL_OUTPUT_MAX_CHARS = 16_000;

export function pickFenceMarker(content: string): string {
  let length = 3;
  while (length < 12) {
    const candidate = "`".repeat(length);
    if (!content.includes(candidate)) {
      return candidate;
    }
    length += 1;
  }
  return "`".repeat(length);
}

export const PROMPT_DEFINITIONS: readonly PromptDefinition[] = [
  {
    name: "start_issue",
    description: "Start work on a GitHub issue with worktree and project context primed.",
    arguments: [
      {
        name: "issue_number",
        description: "GitHub issue number to start work on (e.g. '6610').",
        required: true,
      },
    ],
    render(args, context) {
      const issueNumber = args.issue_number.trim();
      const worktree = context.worktreePath ?? "(no active worktree detected)";
      const branch = context.worktreeBranch ?? "(unknown branch)";
      return [
        `Help me start work on GitHub issue #${issueNumber}.`,
        "",
        "Active workspace:",
        `- Worktree: ${worktree}`,
        `- Branch: ${branch}`,
        "",
        `Please:`,
        `1. Read issue #${issueNumber} (use the GitHub tools or \`gh issue view ${issueNumber}\`) and summarise the goal in one sentence.`,
        "2. Confirm the worktree above is the right place to do the work, or suggest creating a new one.",
        "3. Outline the first 2–3 concrete steps so I can sign off before you begin editing.",
      ].join("\n");
    },
  },
  {
    name: "triage_failed_agent",
    description: "Diagnose a stuck or failed agent terminal and propose next steps.",
    arguments: [
      {
        name: "terminal_id",
        description:
          "Terminal ID of the failed agent (from `terminal.list`). Optional — omit to triage the current worktree without specific terminal output.",
        required: false,
      },
    ],
    render(args, context) {
      const terminalId = args.terminal_id?.trim();
      const worktree = context.worktreePath ?? "(no active worktree detected)";
      const branch = context.worktreeBranch ?? "(unknown branch)";

      const lines: string[] = [
        "An agent appears to be stuck or failed. Help me diagnose what went wrong and decide what to do next.",
        "",
        "Active workspace:",
        `- Worktree: ${worktree}`,
        `- Branch: ${branch}`,
      ];

      if (terminalId) {
        lines.push(`- Failed terminal: ${terminalId}`);
        lines.push("");
        if (context.terminalOutput !== undefined) {
          if (context.terminalOutput.length === 0) {
            lines.push(
              `Terminal output for ${terminalId} was fetched but is empty — the terminal may have just started or been cleared.`
            );
          } else {
            const fence = pickFenceMarker(context.terminalOutput);
            lines.push("Recent terminal output (most recent lines):");
            lines.push(fence);
            lines.push(context.terminalOutput);
            lines.push(fence);
          }
        } else {
          lines.push(
            `Terminal output for ${terminalId} could not be fetched — call \`terminal.getOutput\` directly to retrieve it.`
          );
        }
      } else {
        lines.push("");
        lines.push(
          "No terminal_id was provided. Use `terminal.list` to find the stuck agent's terminal, then `terminal.getOutput` to inspect its recent activity."
        );
      }

      lines.push("");
      lines.push("Please:");
      // No Daintree tool reads the index over MCP, so this names the shell
      // command rather than a tool a session would be refused for (#11585).
      lines.push("1. Read the current git status (`git status`) to see what changed.");
      lines.push(
        "2. Identify the root cause (error message, missing prerequisite, infinite loop, etc.)."
      );
      lines.push(
        "3. Recommend a concrete next step: retry, kill and restart, hand back to me, or escalate."
      );

      return lines.join("\n");
    },
  },
  {
    name: "triage_terminals",
    description:
      "Agent-watching recipe: how to watch one or many agent terminals without blocking the session — terminal.getStatus polling, skip working agents, cross-check stuck state with includeOutput, and pace with ScheduleWakeup.",
    arguments: [],
    render() {
      return [
        "Use `terminal.getStatus` for fleet polling. It returns the full agent state (`idle | working | waiting | directing | completed | exited`), `waitingReason`, and `lastTransitionAt` for many terminals in a single call, with optional recent-output tails for cross-checking the state cache. Don't fan `terminal.waitUntilIdle({ timeoutMs: 0 })` out across N terminals — that pattern is N IPC round-trips per round and gives no cheap way to verify state against actual scrollback.",
        "",
        "**Recipe:**",
        "",
        "1. **Snapshot the fleet in one call.** Pass `terminalIds` (when you know what you spawned) or a `worktreeId`/`location` filter. Each entry returns `agentState`, `waitingReason` (when waiting), `lastTransitionAt`, an optional `lastCheckResult` (parsed test/lint/build pass/fail — see step 5b), and an optional `recentOutput` tail.",
        '2. **Skip working terminals.** When `agentState === "working"` (or `"directing"`) the agent is mid-task — nothing to act on this round.',
        '3. **Skip already-handled transitions.** Track the last `lastTransitionAt` you acted on per terminal and skip when it hasn\'t advanced. `lastTransitionAt` is `undefined` for terminals that have never transitioned — treat that as "no transition yet," not as "changed."',
        "4. **Act on `agentState`** for non-working terminals:",
        "   - `completed` — agent finished its task; record the result and dispatch the next step.",
        "   - `exited` — agent process exited; surface to the user, the terminal won't recover on its own.",
        '   - `waiting` — agent paused, likely needing input. `waitingReason` distinguishes `"prompt"` (no more specific reason was detected — usually an empty input prompt, but it is also the fallback when nothing matched, so confirm against output before driving it), `"question"` (agent is asking the user something — verify before auto-replying), `"approval"` (a permission or approval dialog is waiting on a choice — answer it only within authority the user already gave and say that you did, otherwise surface the agent, the question and the directory to the user; read the dialog first, because a command send types text and then presses Enter, and a stray Enter or guessed key lands in whatever comes next; `approvalKind: "trust"` beside it marks the CLI\'s own folder-trust prompt: trusting the folder the user asked you to launch in is inside their authority, any other folder goes to them with the agent and its directory), and `"error"` (agent stopped after a blocking error such as auth/rate limit/network — input alone may not unblock it; surface to the user when unsure).',
        "   - `idle` — agent is settling between subtasks; skip and re-poll.",
        "   - `null` — no agent attached or unknown state; treat as still busy.",
        "5. **Cross-check stuck state with `includeOutput`.** The state cache is a heuristic, not ground truth — `ActivityMonitor` can pin a finished agent at `working`. **If `agentState` for a given terminal hasn't transitioned across roughly 3 polling rounds, set `includeOutput` on the next round to verify against actual terminal text.** A short scrollback tail is usually enough to tell a stuck FSM from a genuinely working agent. The same call fills `lastOutputChangeAt` — when the visible screen last changed, ignoring recognized spinner/timer redraws — so compare it across rounds: an advancing value means the screen is still moving. It is absent when no change was observed, which is unknown rather than stalled, and it is NOT a hang verdict: quiet reasoning leaves the screen just as still as a frozen agent, so read the tail before acting on it.",
        "5b. **Route on `lastCheckResult` instead of scraping tails.** When present it carries `{ command, passed, ranAt, failureSummary, truncated }` parsed from the agent's last recognized tsc/ESLint/Vitest/Jest summary — use `passed` to branch (e.g. proceed vs. tell the agent to fix), and `failureSummary` to see what broke without an `includeOutput` round-trip. It is PARSED, not an authoritative exit code: trust it for routing but confirm with `recentOutput` before anything destructive. Absence means no recognized check summary was seen — NOT that a check passed or that none ran. Check `ranAt` against `lastTransitionAt` to confirm the result is from the current run.",
        "5c. **Read `lastHandback` when you asked for one.** A send or launch with `handback: true` asks the agent to end its reply with a marker; once it prints one, the entry carries `lastHandback` (`{ message, observedAt, submissionToken?, truncated }`), and so do both waits. It records that the agent printed the marker, not that the work is done: `message` is the agent's own untrusted, lossy summary — read its last message for exact text. Match `submissionToken` to the send that asked. Absence never means still working: agents forget the instruction or lose it when their context compacts, so `agentState` stays the floor.",
        "6. **Pace the next round with `ScheduleWakeup`.** Don't busy-loop. `ScheduleWakeup` resumes the orchestrator after a delay without holding a blocking call open, so it stays responsive to user interrupts.",
        "",
        "Sketch:",
        "",
        "```ts",
        "const stuckCount: Record<string, number> = {};",
        "const lastSeen: Record<string, number | undefined> = {};",
        "",
        "// Plain status round.",
        "const { terminals } = await getStatus({ terminalIds });",
        "",
        '// Identify terminals pinned at "working" for ~3 rounds and pull their output.',
        "// The state cache is a heuristic — recentOutput is ground truth.",
        "const stuckIds = terminals",
        "  .filter(",
        "    (t) =>",
        '      (t.agentState === "working" || t.agentState === "directing") &&',
        "      (stuckCount[t.terminalId] ?? 0) >= 3",
        "  )",
        "  .map((t) => t.terminalId);",
        "const stuck = stuckIds.length",
        "  ? (await getStatus({ terminalIds: stuckIds, includeOutput: { lines: 30 } })).terminals",
        "  : [];",
        "const stuckById = new Map(stuck.map((s) => [s.terminalId, s]));",
        "",
        "for (const t of terminals) {",
        "  if (t.error) continue; // log and move on (e.g. unknown terminalId)",
        "",
        "  // Cross-check: if scrollback shows a settled prompt or a clear completion",
        '  // signature, treat the terminal as idle even though the FSM says "working".',
        '  // What "settled" looks like is project-specific (shell prompt at EOL,',
        '  // "press any key", agent\'s own done banner, etc.).',
        "  const stuckEntry = stuckById.get(t.terminalId);",
        "  const looksSettled = stuckEntry?.recentOutput",
        "    ? scrollbackLooksSettled(stuckEntry.recentOutput)",
        "    : false;",
        "",
        '  if ((t.agentState === "working" || t.agentState === "directing") && !looksSettled) {',
        "    stuckCount[t.terminalId] = (stuckCount[t.terminalId] ?? 0) + 1;",
        "    continue;",
        "  }",
        "  if (t.lastTransitionAt !== undefined && t.lastTransitionAt === lastSeen[t.terminalId]) continue;",
        "",
        '  const effectiveState = looksSettled ? "completed" : t.agentState;',
        "  switch (effectiveState) {",
        '    case "completed":',
        "      /* dispatch next step */ break;",
        '    case "exited":',
        "      /* surface to user */ break;",
        '    case "waiting":',
        '      /* t.waitingReason: "prompt" → also the fallback when nothing matched, so confirm against output; "question" → verify against scrollback, then act or ask; */',
        '      /* "approval" → read the dialog; answer only within the user\'s authority and report it, else surface it (approvalKind "trust": a folder-trust prompt; only the requested launch folder is yours to trust); "error" → check scrollback, often needs the user */',
        "      break;",
        "  }",
        "  stuckCount[t.terminalId] = 0;",
        "  if (t.lastTransitionAt !== undefined) lastSeen[t.terminalId] = t.lastTransitionAt;",
        "}",
        "// then: ScheduleWakeup({ delaySeconds: 30, ... });",
        "```",
        "",
        "**Single terminals pace the same way.** Don't hold a blocking `terminal.waitUntilIdle` open to wait out a task — while the call is in flight the user can't talk to you, so an interactive session looks frozen until they cancel it (the server caps interactive waits at 60s for this reason). Kick off the task, then `ScheduleWakeup` → non-blocking check (`terminal.getStatus` or `waitUntilIdle({ timeoutMs: 0 })`) → repeat. A short bounded `waitUntilIdle` long-poll is fine when completion is expected within the minute; on `timedOut: true`, fall back to wakeup pacing instead of re-blocking back-to-back.",
        "",
        "**Queues pace with one owner.** When you work through N jobs at most K at a time, one mechanism wakes the loop — `ScheduleWakeup`, or Daintree notices where your pane has them — never a second timer, background sleep or polling script stacked on it, which only produces duplicate checks.",
        "- A notice fires once: launch or prompt each job with `notify: true` (or `terminal.notifyWhenIdle` if available, for one already working) and end your turn, and when that agent stops Daintree types a notice into your prompt: the handback summary it gave your prompt, else its last screen lines (`terminal.notifyWhenIdle` always quotes the screen). Re-arm with every new prompt; if your pane cannot take notices, use `ScheduleWakeup` — still one mechanism at a time.",
        "- Launch each job only once its worktree has finished setup: `agent.launchInNewWorktree` if available creates the worktree, waits and launches in one call; otherwise `worktree.waitUntilReady` if available at your tier, then `agent.launch` with the full prompt.",
        "- Waiting alone is not done, only a cue to inspect: refill a slot only once its job reached the milestone the user named, its PR is confirmed and its final report is read. A job waiting on an approval or question is blocked and keeps its slot. `prNumber` in `worktree.list` is a cached hint and null does not prove there is no PR, so confirm with the forge (`forge.getPR` or `forge.listPRs` if available) rather than scraping the agent's screen.",
        "- Text on a finished agent's input line may be its CLI's suggested next prompt, not the user's: never submit or act on it.",
        "",
        '**Fleet broadcast runs are supervised.** When the user fans a prompt out with the in-app fleet broadcast, `fleet.getRunStatus` (in the `full` tool set) returns the supervised run in one call: per-target submission outcome (`sent` / `failed` with `permanent`-vs-`transient` classification / `skipped` on cancel), a live `agentState` snapshot, `settled` flags, and aggregate counts. Use it to answer "how is the fleet run going" instead of reconstructing the picture from raw `terminal.getStatus` — but keep using `terminal.getStatus` (with `includeOutput`) as ground truth before acting on any single terminal. `fleet.getRunStatus` never dispatches anything, and there is deliberately no MCP tool that broadcasts to the whole fleet: to orchestrate your own fan-out, send one `terminal.sendCommandOwned` (or `terminal.sendCommand` if available) per terminal you launched or the user handed you, and watch with batched `terminal.getStatus` / a bounded `terminal.waitUntilIdleBatch`.',
      ].join("\n");
    },
  },
];

export interface PendingRequest<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  webContentsId: number;
  destroyedCleanup?: () => void;
  /** Dispatches only: how long main still holds the call open for a person (#14989). */
  hold?: DispatchHold;
  /**
   * Dispatches only: the view was sent a "Don't ask again" offer (#16752), so
   * an approval it reports may carry the `delegate` scope.
   */
  offeredDelegation?: true;
  /** Dispatches only: {@link WorkspaceDispatchOptions.onDelegationApproved}, until it runs. */
  onDelegationApproved?: () => void;
  /** Dispatches only: sent with a `confirmationCondition`, so a reported skip is believed (#17917). */
  offeredCondition?: true;
  /** Dispatches only: {@link WorkspaceDispatchOptions.approvalCheck}, asked as an approval lands. */
  approvalCheck?: () => Error | null;
}

/**
 * A dispatch's deadline, which its view may move through the confirmation
 * phases (#14989). `timer` on the pending entry is always the one armed for
 * `deadlineAt`, so whatever settles the entry clears the live timer.
 */
export interface DispatchHold {
  phase: "dispatched" | import("../../../shared/types/ipc/mcpServer.js").McpDispatchHoldPhase;
  deadlineAt: number;
  /**
   * The latest any phase may hold the call (#15699): Infinity for this
   * machine's own call, and inside the deadline of whoever is timing it
   * otherwise, so this machine never holds the call open past the one its
   * caller is told about.
   */
  capAt: number;
  /** Settle the call as timed out: a confirmation timeout while it was asking. */
  expire: () => void;
}

/**
 * The workspace a dispatch actually landed on, resolved from the responding
 * renderer at response time (#11536). Unpinned external sessions follow window
 * focus on every call, so a long-running agent's calls can retarget mid-session
 * when the user switches workspace. Reporting the resolved workspace makes that
 * drift observable to the caller instead of silent.
 *
 * "Workspace" because a renderer view can be backed by a project or by a
 * scratch, which has no Project row; `kind` tells the caller which, so it never
 * has to guess whether the id is resolvable through project APIs. Structurally
 * mirrors `WorkspaceRef` in `electron/window/ProjectViewManager.ts` — the wire
 * contract is declared here so this module stays free of window-layer imports,
 * and rendererBridge assigning one to the other keeps the two in lockstep.
 */
export interface DispatchedWorkspaceRef {
  kind: "project" | "scratch";
  workspaceId: string;
  workspacePath: string;
}

export interface DispatchEnvelope {
  result: ActionDispatchResult;
  confirmationDecision?: McpConfirmationDecision;
  /**
   * How far an `approved` decision reaches (#12692). Only ever `session` or
   * `delegate` (#16752) when the dispatch offered it; absent otherwise.
   */
  approvalScope?: McpApprovalScope;
  /**
   * A relayed call the Shell it came from ran, or let run, under its own
   * assistant's skip preference (#15698): nobody was asked. Never beside a
   * `confirmationDecision`, which says a dialog was raised after all.
   */
  authorization?: "skip-preference";
  /**
   * Absent when identity could not be resolved (view torn down between
   * dispatch and response, or a webContents with no registered workspace).
   * Deliberately optional rather than nullable: "unknown" must not be
   * confusable with "no workspace", and a failed lookup never downgrades an
   * otherwise successful action result.
   */
  dispatchedWorkspace?: DispatchedWorkspaceRef;
}

export interface McpSseSession {
  transport: import("@modelcontextprotocol/sdk/server/sse.js").SSEServerTransport;
  // The per-session `Server` instance. Stored so the tier-decay path can
  // call `sendToolListChanged()` on this exact session when its elevation
  // window expires (#8462) — `McpHttpSession` already carries it for the
  // same reason; the SSE path previously let the reference go out of scope
  // after `server.connect(transport)`.
  server: import("@modelcontextprotocol/sdk/server/index.js").Server;
  /** Absent for a pane or help-session bearer's session, which never idles out (#13635, #18517). */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

export interface McpHttpSession {
  transport: import("@modelcontextprotocol/sdk/server/streamableHttp.js").StreamableHTTPServerTransport;
  server: import("@modelcontextprotocol/sdk/server/index.js").Server;
  /** Absent for a pane or help-session bearer's session, which never idles out (#13635, #18517). */
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * A session a Shell's assistant reaches over the link (#13493), served
 * in-process: no socket, no bearer. The relay that opened it closes it when
 * it goes unused, so the store keeps no idle timer of its own for it.
 */
export interface McpRelaySession {
  transport: import("@modelcontextprotocol/sdk/shared/transport.js").Transport;
  server: import("@modelcontextprotocol/sdk/server/index.js").Server;
}

/**
 * Who a relayed session acts for (#13493), as the host established it: the
 * requesting Shell's link session (its drive-lease identity), the sender it
 * proved, the Shell assistant's own help session, and the Shell's name for
 * display. Never one of this machine's own help sessions, except a `local`
 * caller's: this machine's assistant in another of its projects.
 */
export interface McpRelayCaller {
  linkSessionId: string;
  senderId: string;
  helpSessionId: string;
  shellName: string;
  /**
   * The conversation the calling assistant's lane runs (#17919), as its own
   * machine's main minted it, never the model: what that conversation made
   * here is held under it with the sender, so a resumed one keeps it. Absent
   * from an older Shell, whose creations stay its help session's.
   */
  conversationId?: string;
  /**
   * One of this machine's own assistants reaching another of its projects
   * (#14024), set only by the in-process relay, never from anything a link
   * carries: its standing to change a project is this machine's own views'.
   */
  local?: true;
  /**
   * The calling Shell's global Assistant (#14545), from the relay payload its
   * runtime built from its own lane, never from a tool's arguments. Absent
   * from an older Shell, so such a caller is an ordinary assistant here.
   */
  global?: true;
  /**
   * This host's consent to other machines' assistants (#18255), read again
   * when a person's answer to one of their plugin actions is about to run it.
   * Absent for this machine's own assistants.
   */
  stillAccepted?: () => boolean;
  /**
   * Takes the notices this session's calls arm (#13500), for the Shell to
   * type into the run that asked. Absent, a relayed call can't ask for one.
   */
  deliverNotices?: (notices: readonly RelayedNotice[]) => void;
  /**
   * Puts one of this session's confirm-gated calls to the person at the
   * Shell, in its own window, when no view here can (#13501). Absent, such a
   * call with no view is refused.
   */
  requestApproval?: (
    ask: import("../viewless/index.js").ViewlessApprovalAsk & {
      callId: string;
      /** When the call stops waiting on the answer, on this machine's clock (#15699). */
      holdUntil?: number;
      /** The global Assistant's close of a finished agent it didn't launch (#16750). */
      closeClass?: import("../../../shared/types/assistantControl.js").GlobalCloseClass;
    }
  ) => Promise<import("../viewless/index.js").ViewlessApprovalDecision>;
  /**
   * When one of this session's calls in flight gives up, on this machine's
   * clock (#15699), so everything it waits on ends first; undefined once it
   * has settled, or for a call this session isn't running.
   */
  callDeadline?: (callId: string) => number | undefined;
  /**
   * Whether this machine's assistant may have a call run unasked once the
   * view holding the pane finds it the next own fallback step (#17917). Set
   * only by the in-process relay: another machine's call is matched on its
   * own Shell.
   */
  nextFallback?: RelayNextFallback;
}

/**
 * One of this machine's own `host.call`s matched to a dispatch it runs
 * (#17917): what to call once the view says it ran the move, or null when the
 * move isn't offered.
 */
export type RelayNextFallback = (dispatch: {
  callId: string;
  helpSessionId: string;
  projectId: string;
  actionId: string;
  args: unknown;
}) => (() => void) | null;

const RESOURCE_URI_PATTERN =
  /^daintree:\/\/(worktree|terminal|agent|project|workspace)\/([^/]+)\/(pulse|scrollback|state|issues|binding)$/;

export function parseResourceUri(uri: string): ParsedResourceUri | null {
  const match = RESOURCE_URI_PATTERN.exec(uri);
  if (!match) return null;
  const host = match[1];
  let id: string;
  try {
    id = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  const verb = match[3];
  if (host === "worktree" && verb === "pulse") return { kind: "pulse", id };
  if (host === "terminal" && verb === "scrollback") return { kind: "scrollback", id };
  if (host === "agent" && verb === "state") return { kind: "agentState", id };
  if (host === "project" && id === "current" && verb === "issues") return { kind: "issues", id };
  // `current` only — this resource is about the caller's own binding, so an
  // arbitrary workspace id must not parse. Rejecting it here rather than in the
  // read handler means there is no shape of URI that could reach the reader
  // asking about somebody else's workspace.
  if (host === "workspace" && id === "current" && verb === "binding") {
    return { kind: "binding", id };
  }
  return null;
}

/**
 * Unwrap a successful dispatch result, or throw a structured `McpError` for the
 * failure case. Used inside resource handlers where the SDK serialises thrown
 * errors as JSON-RPC error responses — embedding the action's `code`, `details`
 * and `retriable` flag in `McpError.data` keeps the resource error wire shape
 * aligned with the tool-path JSON envelope.
 */
export function unwrapDispatchResult(envelope: DispatchEnvelope): unknown {
  const result = envelope.result;
  if (result.ok) return result.result;
  const message = `Action failed [${result.error.code}]: ${result.error.message}`;
  throw new McpError(
    ErrorCode.InternalError,
    message,
    buildMcpErrorPayload({
      code: result.error.code,
      message: result.error.message,
      details: result.error.details,
    })
  );
}

export function truncateText(text: string, maxBytes: number = RESOURCE_TEXT_MAX_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  return `${sliced}\n\n[truncated]`;
}

const TAIL_TRUNCATION_MARKER = "[truncated]\n\n";

/**
 * Tail-preserving counterpart of {@link truncateText}, for text whose newest
 * end is the part a reader asked for (#12450). Keeps whole trailing lines within
 * `maxBytes`, marker included; a single line too long to fit keeps its trailing
 * bytes, started on a character boundary. The marker leads so a client that
 * trims the text again cannot cut it off.
 */
export function truncateTextTail(text: string, maxBytes: number = RESOURCE_TEXT_MAX_BYTES): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= limit) return text;
  // The marker is ASCII, so a character slice is a byte slice.
  if (limit <= TAIL_TRUNCATION_MARKER.length) return TAIL_TRUNCATION_MARKER.slice(0, limit);
  const budget = limit - TAIL_TRUNCATION_MARKER.length;
  let start = buffer.length - budget;
  if (buffer[start - 1] !== 0x0a) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline !== -1 && newline + 1 < buffer.length) {
      start = newline + 1;
    } else {
      while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
    }
  }
  return `${TAIL_TRUNCATION_MARKER}${buffer.subarray(start).toString("utf8")}`;
}

export function readStringField(value: unknown, keys: readonly string[]): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const v = record[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

export type {
  McpApprovalScope,
  McpAuditRecord,
  McpAuditResult,
  McpConfirmationDecision,
  McpRuntimeSnapshot,
  McpRuntimeState,
};
