import { createHash, timingSafeEqual } from "node:crypto";
import type { ActionDispatchResult, ActionManifestEntry } from "../../../shared/types/actions.js";
import { deriveBand, BAND_OVERRIDES } from "../../../shared/utils/actionRiskBand.js";
import { omitWireSchemaArgs, toWireSchema } from "../../../shared/utils/mcpWireSchema.js";
import {
  TERMINAL_LAUNCH_ACTION_ID,
  TERMINAL_LAUNCH_ARGS,
} from "../../../shared/utils/dispatchTerminalCommand.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { mcpPaneConfigService } from "../McpPaneConfigService.js";
import type { HelpTokenValidator } from "./shared.js";
import {
  type McpTier,
  NON_RENDERER_OWNED_TIER_ALLOWLISTS,
  TIER_ALLOWLISTS,
  TIER_NOT_PERMITTED_CODE,
  minimumPermittingTier,
} from "./shared.js";
import {
  ACTIONS_LIST_DEFAULT_LIMIT,
  ACTIONS_LIST_MAX_LIMIT,
  ACTIONS_SEARCH_DEFAULT_LIMIT,
  ACTIONS_SEARCH_MAX_LIMIT,
} from "../../../shared/config/mcpIntrospection.js";
import { isGenericNativeGrantEligible } from "../../../shared/config/nativeGrantUsePolicies.js";
import {
  assistantPolicySkips,
  type AssistantConfirmationPolicy,
} from "../../../shared/utils/assistantDaintreeConfirmations.js";
import { canonicalJson, toCompatibilityShape } from "./compatibilityHash.js";
import type { McpTargetPolicy, McpTargetTier } from "../../../shared/types/mcpTargetPolicy.js";
import type { McpUnavailableActionStub } from "../../../shared/types/mcpIntrospection.js";
import { ASSISTANT_CONTROL_TOOL_IDS } from "../../../shared/types/assistantControl.js";
import { OWNED_TWIN_TOOLS } from "../../../shared/config/helpAssistantTierAllowlists.js";
import { HOST_CONTROL_TOOL_IDS } from "../../../shared/types/hostControl.js";
import { globalAssistantMayRelay } from "../../../shared/config/globalAssistant.js";
import {
  isPluginAssistantReachAction,
  pluginAssistantReachActionIds,
} from "../plugin/pluginAssistantReach.js";

export { deriveBand, BAND_OVERRIDES };

const BEARER_HEADER_PATTERN = /^Bearer[ \t]+(.+)$/i;

export function extractBearerToken(authHeader: string): string | null {
  const match = BEARER_HEADER_PATTERN.exec(authHeader);
  const token = match?.[1]?.replace(/^[ \t]+|[ \t]+$/g, "");
  return token ? token : null;
}

export function precomputeApiKeyBearerHash(apiKey: string | null): Buffer | null {
  if (!apiKey) return null;
  return createHash("sha256").update(`Bearer ${apiKey}`).digest();
}

/**
 * Whether the header is the api key, or the empty header a server with no key
 * admits: an external client either way. Shared by every bearer classifier so
 * they can never disagree on which header that is.
 */
function isExternalClientHeader(authHeader: string, apiKeyBearerHash: Buffer | null): boolean {
  if (!apiKeyBearerHash) return authHeader.length === 0;
  const actualHash = createHash("sha256").update(authHeader).digest();
  return (
    apiKeyBearerHash.length === actualHash.length && timingSafeEqual(actualHash, apiKeyBearerHash)
  );
}

export function isAuthorized(
  authHeader: string,
  apiKeyBearerHash: Buffer | null,
  helpTokenValidator: HelpTokenValidator | null
): boolean {
  if (isExternalClientHeader(authHeader, apiKeyBearerHash)) return true;

  const token = extractBearerToken(authHeader);
  if (token === null) return false;

  if (mcpPaneConfigService.isValidPaneToken(token)) return true;

  if (helpTokenValidator) {
    const tier = helpTokenValidator(token);
    if (tier) return true;
  }

  return false;
}

export function resolveTokenTier(
  authHeader: string,
  apiKeyBearerHash: Buffer | null,
  helpTokenValidator: HelpTokenValidator | null
): McpTier {
  if (isExternalClientHeader(authHeader, apiKeyBearerHash)) return "external";

  const token = extractBearerToken(authHeader);
  if (token === null) return "core";

  const paneTier = mcpPaneConfigService.getTierForToken(token);
  if (paneTier === "core" || paneTier === "full") {
    return paneTier;
  }
  if (helpTokenValidator) {
    const helpTier = helpTokenValidator(token);
    if (helpTier) return helpTier;
  }

  return "core";
}

/**
 * Which kind of credential a bearer is (#16765), checked in the order
 * {@link isAuthorized} admits them. Null for a bearer nothing here
 * recognises, which that has already turned away.
 *
 * Kept apart from the tier because the tier can't say it: an agent pane and a
 * Daintree Assistant both hold `core` or `full`.
 */
export function resolveCredentialKind(
  authHeader: string,
  apiKeyBearerHash: Buffer | null,
  helpTokenValidator: HelpTokenValidator | null
): "external-client" | "agent-pane" | "assistant" | null {
  if (isExternalClientHeader(authHeader, apiKeyBearerHash)) return "external-client";
  const token = extractBearerToken(authHeader);
  if (token === null) return null;
  if (mcpPaneConfigService.isValidPaneToken(token)) return "agent-pane";
  if (helpTokenValidator?.(token)) return "assistant";
  return null;
}

/**
 * `tools/list` gate. The manifest-metadata exclusions are advertisement-only
 * filters layered on top of the tier floor; membership itself defers to
 * {@link isTierPermitted} so exposure and dispatch can never drift apart and
 * advertise a tool the dispatcher then rejects (#7155).
 *
 * Only two things withhold a tier-permitted tool from the listing, and both are
 * genuine ceilings rather than deferrals: `danger: "restricted"` (which
 * `ActionService.dispatch` rejects independently of tier) and
 * `mcpVisibility: "hidden"`. `mcpVisibility: "discoverable"` used to be a third,
 * on the theory that omitted tools stayed reachable through the meta-tools —
 * #11585 established that no shipped client can act on that, so withholding a
 * name is equivalent to revoking it. Tools we do not want an external caller to
 * reach are now cut from the tier allowlist itself, which revokes them honestly
 * at both gates.
 *
 * The first-party existence catalog (#12117) does not touch this gate. What a
 * renderer-owned session additionally learns from `actions.list` / `actions.search`
 * / `actions.getSchema` is that a name EXISTS above its tier and which tier
 * would permit it — never a name it may call. This function still decides the
 * callable set alone.
 *
 * It does not answer the same for every session at one tier: the origin decides
 * whether unscoped terminal input is on the surface at all (#12407), through
 * the same selector the dispatch gate reads.
 */
export function shouldExposeTool(
  entry: ActionManifestEntry,
  tier: McpTier,
  session: SessionSurfacePolicy = UNBOUND_SESSION_SURFACE
): boolean {
  if (entry.danger === "restricted") {
    return false;
  }
  if (entry.mcpVisibility === "hidden") {
    return false;
  }
  if (isWithheldFromBoundSession(entry, tier, session)) {
    return false;
  }
  if (HOST_CONTROL_TOOL_IDS.has(entry.id) && session.hostCall !== true) {
    return false;
  }
  if (isWithheldFromRelayDiscovery(entry.id, session)) {
    return false;
  }
  if (entry.id === PROJECT_RUN_COMMAND_TOOL) return mayRunProjectCommand(tier, session);
  if (ASSISTANT_CONTROL_TOOL_IDS.has(entry.id)) return mayControlAssistants(tier, session);
  return (
    isTierPermitted(
      tier,
      entry.id,
      session.rendererOwnedOrigin === true,
      sessionReachesPluginActions(session)
    ) || isApprovalRequestable(tier, entry.id, session.paneApproval === true)
  );
}

const PROJECT_RUN_COMMAND_TOOL = "project.runCommand";

/**
 * `project.runCommand` runs whatever command it is given, so it answers to its
 * caller, not its tier alone (#13495): Daintree's own assistant, at either
 * in-app tier. That includes another machine's own assistant reaching this
 * host through its Shell's `host.call` (#13501): a relay is only ever offered
 * to that Shell's assistant in one of its own windows, and is held to the
 * drive rule like any change it makes. Not gated on `full`, because the same
 * caller already reaches a shell at `core` — unscoped `terminal.sendCommand`
 * here, and any agent it launches on a host — so withholding the runner kept
 * the capability and lost only its audit and structured result. Never a worker
 * pane or an api-key client, and no grant widens that. Discovery and admission
 * ask this same question.
 */
export function mayRunProjectCommand(
  tier: string | null,
  session: Pick<SessionSurfacePolicy, "rendererOwnedOrigin" | "relay">
): boolean {
  return (
    (tier === "core" || tier === "full") &&
    (session.rendererOwnedOrigin === true || session.relay === true)
  );
}

/**
 * The tools one assistant addresses another with (#13496) answer to their
 * caller, not its tier alone: Daintree's own assistant, here or another
 * machine's through its Shell's `host.call`, at any in-app tier. Never a
 * worker pane or an api-key client, and no grant widens that. Discovery and
 * admission ask this same question.
 */
export function mayControlAssistants(
  tier: string | null,
  session: Pick<SessionSurfacePolicy, "assistantCaller">
): boolean {
  return (tier === "core" || tier === "full") && session.assistantCaller === true;
}

/**
 * The lowest rung a tool that answers its caller is reachable from, for a
 * caller already admitted to it: the command runner and the assistant tools
 * both answer at either in-app tier, so `core`. Null for every other tool,
 * which the tier lists place. A relay's origin is `external`, so the
 * origin-aware lookup finds no rung for these and would fall back to the
 * caller's own tier.
 */
export function callerGatedMinimumTier(id: string): "core" | null {
  return id === PROJECT_RUN_COMMAND_TOOL || ASSISTANT_CONTROL_TOOL_IDS.has(id) ? "core" : null;
}

/** This machine's own assistant-panel tools, which mean nothing to another machine's assistant. */
const RELAY_WITHHELD_TOOL_IDS: ReadonlySet<string> = new Set([
  "help.displayImage",
  // Kept where this machine's own assistant reads them (#18415): another
  // machine's assistant keeps its preferences on its own machine.
  "assistant.keepPreference",
]);

/**
 * What a session another machine's assistant reaches through its Shell
 * (#13493) is never given, at listing, discovery and dispatch alike, whatever
 * its tier or grants: every `host.*` tool, so a host can never reach through
 * here into another machine and a relayed call never chains, and this
 * machine's own assistant-panel tools.
 */
export function isWithheldFromRelaySession(actionId: string): boolean {
  return actionId.startsWith("host.") || RELAY_WITHHELD_TOOL_IDS.has(actionId);
}

/**
 * What a relayed session never finds (#14552): what it is never given, and for
 * the calling Shell's global Assistant, anything its runtime refuses to send.
 * Discovery only; the sender's refusal stays the global Assistant's gate.
 */
export function isWithheldFromRelayDiscovery(
  actionId: string,
  session: Pick<SessionSurfacePolicy, "relay" | "relayGlobal" | "relayPluginReach">
): boolean {
  if (session.relay !== true) return false;
  return (
    isWithheldFromRelaySession(actionId) ||
    (session.relayGlobal === true &&
      !globalAssistantMayRelay(actionId) &&
      !(session.relayPluginReach === true && isPluginAssistantReachAction(actionId)))
  );
}

/**
 * Whether a session reaches the plugin actions that opted into `assistantReach`
 * (#16751): the project Assistant, by its renderer-owned origin, and a global
 * Assistant reaching the project through `host.call`, this machine's (#18153)
 * or another's (#18255).
 */
export function sessionReachesPluginActions(
  session: Pick<SessionSurfacePolicy, "rendererOwnedOrigin" | "relayPluginReach">
): boolean {
  return session.rendererOwnedOrigin === true || session.relayPluginReach === true;
}

export interface SessionSurfacePolicy {
  /**
   * Whether this session routes every call to one workspace it was bound to at
   * handshake (#11789), rather than following window focus.
   */
  workspaceBound: boolean;
  /**
   * Whether the session's ORIGIN is renderer-owned — `sessionStore.isRendererOwnedOrigin`
   * (#12407). Only such a session may be offered unscoped terminal input.
   *
   * Optional, and read as `=== true`, so a caller that never classified the
   * session gets the narrower surface rather than the assistant's.
   */
  rendererOwnedOrigin?: boolean;
  /**
   * Whether the session is an agent pane, authenticated by the per-pane bearer
   * Daintree wrote into its `--mcp-config` (#12692). Only a pane's project tier
   * is an approval line rather than a ceiling: it may ask for anything up to
   * {@link PANE_APPROVAL_CEILING}. Read as `=== true`, so an unclassified
   * session keeps the refusal semantics.
   */
  paneApproval?: boolean;
  /**
   * The pane's project "Skip confirmations" setting, captured at launch
   * (#12876). Only meaningful beside {@link paneApproval} at the `full` tier —
   * see {@link isPaneAutoConfirmed}. Read as `=== true`.
   */
  paneSkipConfirmations?: boolean;
  /**
   * Whether this session is one of this machine's own assistants, hosts or
   * not (#13493). Only then are `host.list` and `host.call` offered; read
   * live per listing, and as `=== true`.
   */
  hostCall?: boolean;
  /**
   * Whether this session is an assistant that may address another (#13496):
   * one of this machine's help sessions, or a relay principal. Only then are
   * the assistant tools offered; read live per listing, and as `=== true`.
   */
  assistantCaller?: boolean;
  /**
   * Whether this session is another machine's assistant reaching this host
   * through its Shell (#13493); see {@link isWithheldFromRelaySession}. Read as
   * `=== true`.
   */
  relay?: boolean;
  /**
   * Whether that relayed assistant is its Shell's global Assistant (#14545);
   * see {@link isWithheldFromRelayDiscovery}. Read as `=== true`.
   */
  relayGlobal?: boolean;
  /**
   * Whether that relayed assistant is a global Assistant: this machine's,
   * calling in process (#18153), or another machine's while this host lets
   * other machines' assistants work here (#18255). Only it, of every external
   * origin, reaches the plugin actions that opted into `assistantReach`; see
   * {@link sessionReachesPluginActions}. Read as `=== true`.
   */
  relayPluginReach?: boolean;
}

/**
 * The most an agent pane can ever ask for (#12692): the `full` surface as a
 * non-renderer-owned origin sees it (#12407). Approval raises a pane to this
 * line and never past it — asking cannot unlock the assistant's unscoped
 * terminal tools, a hidden or restricted action, an external-only tool, or
 * anything outside both tool sets.
 */
export const PANE_APPROVAL_CEILING: ReadonlySet<string> = NON_RENDERER_OWNED_TIER_ALLOWLISTS.full;

/**
 * Whether a pane call above its tier should ask the user rather than be
 * refused (#12692). False for anything the tier already permits — that runs
 * without asking — and for every non-pane session, whose tier stays a hard
 * ceiling.
 */
export function isApprovalRequestable(
  tier: McpTier,
  actionId: string,
  paneApproval: boolean
): boolean {
  if (!paneApproval || tier === "external") return false;
  if (isTierPermitted(tier, actionId, false)) return false;
  return PANE_APPROVAL_CEILING.has(actionId);
}

/**
 * Whether an agent pane's call runs past the ordinary confirmation because its
 * project opted into skipping confirmations at the `full` tier (#12876). The
 * tier alone never waives one. Limited to what the tier itself permits — an
 * above-tier call still asks — and never covers a tool whose dialog is also
 * where the user picks its targets. The D3 typed-name gate on a force delete
 * that would discard changes sits outside this: the bridge re-derives it for
 * every preconfirmed dispatch (#12115).
 */
export function isPaneAutoConfirmed(
  tier: McpTier,
  actionId: string,
  paneApproval: boolean,
  paneSkipConfirmations: boolean
): boolean {
  return (
    paneApproval &&
    paneSkipConfirmations &&
    tier === "full" &&
    isTierPermitted(tier, actionId, false) &&
    isGenericNativeGrantEligible(actionId)
  );
}

/**
 * The default for every session that did not send a workspace selector, and
 * whose origin is not known to be renderer-owned.
 */
export const UNBOUND_SESSION_SURFACE: SessionSurfacePolicy = { workspaceBound: false };

/**
 * Whether a confirm-gated tool must be withheld from a workspace-bound external
 * session (#11789).
 *
 * A `danger: "confirm"` dispatch is only ever approved by a human in the target
 * renderer's native dialog, which gives up after 28s — inside main's 30s
 * dispatch timeout and the client's 60s request timeout. A session bound to a
 * background workspace has no one watching that view, and no arrangement holds
 * the call open long enough to go find someone. Presenting the dialog in some
 * *other* visible renderer was considered and rejected: it turns approval into a
 * cross-renderer trust boundary needing a one-use nonce bound to the session,
 * workspace generation, target and presenter ids, action id, args hash and
 * deadline, plus presenter re-election mid-dialog — a great deal of machinery to
 * buy back one tool.
 *
 * So the tool is withheld from the session's effective surface *and* refused
 * before dispatch, per the #6653 rule that confirmation is a pre-dispatch
 * protocol primitive rather than something a model is trusted to honour.
 *
 * Derived from the manifest's own `danger` rather than a hand-written id list,
 * so a future confirm-gated addition to `MCP_EXTERNAL_TIER_TOOLS` is covered the
 * day it lands — the drift a second curated allowlist would have guaranteed.
 *
 * Covers only what the manifest declares statically. Confirmation that is
 * elevated per-dispatch from the ARGUMENTS (#11860) is invisible here, because
 * discovery has no args to read; `sessionServer`'s bound-external guard refuses
 * those calls beside this one, where the args are in hand.
 *
 * Keyed on external tier AND bound, never on "this session has a renderer
 * route": the Daintree Assistant is pinned and carries `recipe.run` in its own
 * tier allowlist, so a blanket "routed sessions can't confirm" rule would
 * silently regress it.
 */
export function isWithheldFromBoundSession(
  entry: Pick<ActionManifestEntry, "danger">,
  tier: McpTier,
  session: SessionSurfacePolicy
): boolean {
  return session.workspaceBound && tier === "external" && entry.danger === "confirm";
}

/**
 * The exact allowlist {@link isTierPermitted} consults for a tier. Exposed as a
 * set so discovery filtering can enumerate the tier's surface instead of
 * probing it id-by-id; both callers share this one selector so the discovery
 * gate can never drift from the dispatch gate.
 *
 * `rendererOwnedOrigin` is asked of the session's origin, never inferred from
 * its tier: an agent pane's bearer holds a ladder tier while its origin is
 * `external` (#12407). It defaults to `false`, so a caller that forgets to pass
 * it narrows the assistant's surface rather than widening anyone else's.
 * `pluginReach` ({@link sessionReachesPluginActions}) follows it unless given,
 * and decides only the opted-in plugin actions, never the built-in list.
 */
export function getTierPermittedActionIds(
  tier: McpTier,
  rendererOwnedOrigin = false,
  pluginReach = rendererOwnedOrigin
): ReadonlySet<string> {
  const builtIn = rendererOwnedOrigin
    ? TIER_ALLOWLISTS[tier]
    : NON_RENDERER_OWNED_TIER_ALLOWLISTS[tier];
  if (!reachesPluginActions(tier, pluginReach)) return builtIn;
  const pluginIds = pluginAssistantReachActionIds();
  return pluginIds.length === 0 ? builtIn : new Set([...builtIn, ...pluginIds]);
}

export function isTierPermitted(
  tier: McpTier,
  actionId: string,
  rendererOwnedOrigin = false,
  pluginReach = rendererOwnedOrigin
): boolean {
  const builtIn = rendererOwnedOrigin
    ? TIER_ALLOWLISTS[tier]
    : NON_RENDERER_OWNED_TIER_ALLOWLISTS[tier];
  return (
    builtIn.has(actionId) ||
    (reachesPluginActions(tier, pluginReach) && isPluginAssistantReachAction(actionId))
  );
}

/**
 * Plugin actions that opted in with `assistantReach` (#16751) join the project
 * Assistant's surface at both in-app tiers, and a global Assistant's when it
 * reaches the project through `host.call` (#18153, #18255), and nobody
 * else's: an agent pane or an api-key client is `external` by origin, and so
 * is any other assistant relaying through `host.call`.
 */
function reachesPluginActions(tier: McpTier, pluginReach: boolean): boolean {
  return pluginReach && (tier === "core" || tier === "full");
}

/**
 * The rung an opted-in plugin action is reachable from for a session that
 * reaches them ({@link sessionReachesPluginActions}): `core`, and null for
 * everyone else. Kept apart from `minimumPermittingTier`, which also decides
 * what a grant may name, so a grant never widens a plugin action's reach.
 */
export function pluginActionMinimumTier(id: string, pluginReach: boolean): "core" | null {
  return pluginReach && isPluginAssistantReachAction(id) ? "core" : null;
}

/**
 * Everything a session can reach: its tier, plus — for an agent pane — what it
 * may ask for (#12692). Discovery enumerates this rather than the tier alone,
 * so an ask-reachable tool is both listed and introspectable; hiding it would
 * leave the pane unable to request what the gate would put to the user.
 */
export function getReachableActionIds(
  tier: McpTier,
  rendererOwnedOrigin = false,
  paneApproval = false,
  pluginReach = rendererOwnedOrigin
): ReadonlySet<string> {
  const permitted = getTierPermittedActionIds(tier, rendererOwnedOrigin, pluginReach);
  if (!paneApproval || tier === "external") return permitted;
  return new Set([...permitted, ...PANE_APPROVAL_CEILING]);
}

/**
 * The introspection tools whose results enumerate the action registry, and so
 * must be narrowed to the caller's effective surface (#11525). Discovery that
 * advertises ids the session cannot dispatch just trades a `TIER_NOT_PERMITTED`
 * round-trip for every pick the model makes.
 *
 * `actions.getContext` / `actions.persistedStores` never touch the registry —
 * there is nothing tier-shaped in their results to narrow.
 */
export const ACTIONS_LIST_TOOL_ID = "actions.list";
export const ACTIONS_SEARCH_TOOL_ID = "actions.search";
export const ACTIONS_GET_SCHEMA_TOOL_ID = "actions.getSchema";

export const INTROSPECTION_TOOL_IDS: ReadonlySet<string> = new Set([
  ACTIONS_LIST_TOOL_ID,
  ACTIONS_SEARCH_TOOL_ID,
  ACTIONS_GET_SCHEMA_TOOL_ID,
]);

export {
  ACTIONS_LIST_DEFAULT_LIMIT,
  ACTIONS_LIST_MAX_LIMIT,
  ACTIONS_SEARCH_DEFAULT_LIMIT,
  ACTIONS_SEARCH_MAX_LIMIT,
};

/**
 * The page size an `actions.search` caller asked for, clamped to the tool's
 * contract. Returns null when the caller supplied a `limit` the renderer's own
 * validation will reject, so the over-fetch leaves those args untouched rather
 * than rewriting an out-of-contract request into a legal one.
 */
export function readSearchLimit(args: unknown): number | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return ACTIONS_SEARCH_DEFAULT_LIMIT;
  }
  const limit = (args as { limit?: unknown }).limit;
  if (limit === undefined) return ACTIONS_SEARCH_DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit)) return null;
  if (limit < 1 || limit > ACTIONS_SEARCH_MAX_LIMIT) return null;
  return limit;
}

/**
 * The page window an `actions.list` caller asked for. Returns null when the
 * caller supplied bounds the renderer's own validation will reject, so the
 * handler leaves those args alone instead of rewriting an out-of-contract
 * request into a legal one.
 */
export function readListPaging(args: unknown): { offset: number; limit: number } | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { offset: 0, limit: ACTIONS_LIST_DEFAULT_LIMIT };
  }
  const { limit, offset } = args as { limit?: unknown; offset?: unknown };
  let resolvedLimit = ACTIONS_LIST_DEFAULT_LIMIT;
  if (limit !== undefined) {
    if (typeof limit !== "number" || !Number.isInteger(limit)) return null;
    if (limit < 1 || limit > ACTIONS_LIST_MAX_LIMIT) return null;
    resolvedLimit = limit;
  }
  let resolvedOffset = 0;
  if (offset !== undefined) {
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return null;
    resolvedOffset = offset;
  }
  return { offset: resolvedOffset, limit: resolvedLimit };
}

/**
 * Read a manifest entry's id from an untyped result payload. The introspection
 * result schemas declare their entries permissively — `z.unknown()` for the
 * list/search arrays, an open record for `getSchema` — so main re-narrows rather
 * than trusting the renderer's shape.
 */
function readEntryId(entry: unknown): string | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const id = (entry as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/**
 * Whether a discovered manifest entry may be surfaced to a session holding
 * `permittedActionIds`. The `hidden` / `restricted` ceilings are re-applied
 * here even though the renderer already enforces them: this is the host-side
 * authorization boundary, and it does not take the renderer's word for it.
 *
 * This narrows introspection results to the session's *effective* surface, so
 * `actions.search` / `actions.getSchema` describe tools the caller can actually
 * dispatch. It is not a progressive-disclosure escape hatch: since #11585 the
 * tier allowlist is the whole surface, and introspection reports it rather than
 * reaching past it.
 *
 * An entry this rejects is not necessarily one the caller hears nothing about.
 * A renderer-owned session gets an existence stub for it instead
 * ({@link buildUnavailableStub}, #12117) — a name and the tier that would
 * permit it, never a callable entry. The two are deliberately separate
 * functions: this one decides what may be dispatched, that one decides what
 * may be admitted to exist, and only the first ever widens.
 */
function isIntrospectableForSession(
  entry: unknown,
  permittedActionIds: ReadonlySet<string>
): boolean {
  const id = readEntryId(entry);
  if (id === null) return false;
  const record = entry as { mcpVisibility?: unknown; danger?: unknown };
  if (record.mcpVisibility === "hidden") return false;
  if (record.danger === "restricted") return false;
  return permittedActionIds.has(id);
}

/**
 * Shape version of the `actions.getSchema` policy record (#11910). Bump by hand
 * when a field is added, removed, or given new meaning — never for a change in
 * what one target's policy evaluates to, which is what the per-target hash is
 * for.
 *
 * Lives here rather than beside the payload types in `shared/` for the same
 * reason {@link MCP_SURFACE_MANIFEST_VERSION} does: main is the only process
 * that stamps it, so the shared module stays a type-only import from here and
 * its `zod` value import never becomes an eager edge on main's boot path.
 *
 * v3: `minimumTier` and `effectiveTier` took new values when the in-app ladder
 * `workbench`/`action`/`system` became the `core`/`full` tool sets. A client
 * parsing against the v2 enum would reject every in-app record, so the shape
 * moved even though no field was added.
 */
export const MCP_TARGET_POLICY_VERSION = 3;

/**
 * The session facts a target policy is evaluated against, captured once at
 * dispatch start so every field of one record describes the same instant.
 *
 * Passed in rather than read here so this module stays pure and testable
 * without a session store, matching {@link filterIntrospectionResultForSession}.
 */
export interface TargetPolicySessionSnapshot {
  /** The tier the session was admitted at. */
  tier: McpTier;
  /**
   * Whether this session's ORIGIN can hold grants at all —
   * `sessionStore.isRendererOwnedOrigin`.
   *
   * Not derivable from {@link tier}, which is why it is threaded rather than
   * inferred. `resolveTokenTier` falls back to `core` for any bearer token
   * it does not recognise, while `getOrigin` defaults an unknown session to
   * `external`, so a session can hold a ladder tier and a non-renderer origin at
   * once. Grant issuance gates on the origin (`issueGrant` /
   * `issueNativeGrant` both refuse a session that is not renderer-owned), so
   * reporting grantability off the tier would promise an api-key client an
   * approval flow it can never reach.
   */
  rendererOwnedOrigin: boolean;
  /**
   * Whether another machine's assistant reaches this session through its Shell
   * (#13493) — see {@link SessionSurfacePolicy.relay}. Read as `=== true`.
   */
  relay?: boolean;
  /**
   * Whether that relayed assistant is its Shell's global Assistant (#14545) —
   * see {@link SessionSurfacePolicy.relayGlobal}. Read as `=== true`.
   */
  relayGlobal?: boolean;
  /**
   * Whether that relayed assistant is a global Assistant (#18153, #18255) —
   * see {@link SessionSurfacePolicy.relayPluginReach}. Read as `=== true`.
   */
  relayPluginReach?: boolean;
  /**
   * Whether the session is an agent pane (#12692) — see
   * {@link SessionSurfacePolicy.paneApproval}. Optional and read as `=== true`.
   */
  paneApproval?: boolean;
  /**
   * The pane's launch-time "Skip confirmations" setting (#12876) — see
   * {@link SessionSurfacePolicy.paneSkipConfirmations}. Read as `=== true`.
   */
  paneSkipConfirmations?: boolean;
  /**
   * Whether the session is one of this machine's own assistants (#13493). The
   * host tools exist for no other session at any tier, so they are never
   * offered as a stub. Read as `=== true`.
   */
  hostCall?: boolean;
  /**
   * Whether the session is an assistant the assistant tools answer to (#13496),
   * here or another machine's through its Shell — see
   * {@link mayControlAssistants}. Read as `=== true`.
   */
  assistantControl?: boolean;
  /** Live per-tool grants, from the non-evicting snapshot. */
  perToolGrantedActionIds: ReadonlySet<string>;
  /** Live native automation grants' `allowedTools`, unioned. */
  nativeGrantedActionIds: ReadonlySet<string>;
  /**
   * Which of this help session's confirm-gated calls skip the host dialog
   * under its Daintree confirmations (#12874): all, or the ids handed over
   * one by one (#16752), read live. Absent, every one asks.
   */
  confirmationPolicy?: AssistantConfirmationPolicy;
}

/** Swept by an agent, every panel in the worktree: always confirmed (#12881). */
const CLOSE_ALL_TOOL_ID = "terminal.closeAll";

/**
 * The assistant's unscoped closes, which ask the user when a named panel was
 * not created by the session or its agent is mid-task (#12881). Only a
 * renderer-owned origin reaches their unscoped form; every other session
 * closes through `terminal.closeOwned`, which refuses instead of asking.
 */
const ASSISTANT_GUARDED_CLOSE_TOOLS: ReadonlySet<string> = new Set([
  "terminal.close",
  "terminal.closeMany",
]);

/** The `recipeId` argument that elevates a safe dispatch to confirm (#11860). */
const RECIPE_ID_ARG = "recipeId";

function schemaProperties(inputSchema: unknown): Record<string, unknown> | undefined {
  if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    return undefined;
  }
  const properties = (inputSchema as { properties?: unknown }).properties;
  if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
    return undefined;
  }
  return properties as Record<string, unknown>;
}

/**
 * Whether this target's own arguments can raise it from `safe` to
 * confirmation-gated.
 *
 * Read off the declared input schema rather than an action allowlist, mirroring
 * `resolveEffectiveActionDanger`, which keys the recipe elevation on the
 * ARGUMENT for exactly that reason: an allowlist would need updating for every
 * future composite and would silently under-gate the one someone forgets. A
 * target that cannot accept a `recipeId` can never be elevated by one.
 *
 * The shell-launch elevation (#12216) is the one rule that is NOT argument-only
 * — `command` is an ordinary field name, so the resolver scopes it to
 * `terminal.new` by id — and this mirrors that scoping rather than reproducing
 * it, reading the id and the field names from the same module the resolver
 * does. `terminal.new` is statically `safe` and carries no `recipeId`, so
 * without this arm the record would promise no dialog for the one target whose
 * launch arguments always raise one.
 */
function acceptsEscalatingArgs(id: string, inputSchema: unknown): boolean {
  const properties = schemaProperties(inputSchema);
  if (properties === undefined) return false;
  if (RECIPE_ID_ARG in properties) return true;
  return id === TERMINAL_LAUNCH_ACTION_ID && TERMINAL_LAUNCH_ARGS.some((arg) => arg in properties);
}

/**
 * The authoritative policy record for one already-authorized target (#11910).
 *
 * Returns `null` — never a partial record — for anything it cannot describe
 * truthfully: a malformed entry, a danger outside the two callable values, or a
 * target whose tier membership it cannot establish. The caller collapses that
 * onto the same `NOT_FOUND` an unknown id returns, so missing or malformed
 * policy metadata fails closed rather than shipping a record a client would
 * trust.
 *
 * Only ever called for an id that has already passed
 * {@link isIntrospectableForSession}, so `null` here is a fail-closed backstop
 * rather than the ordinary denial path.
 */
export function buildTargetPolicy(
  entry: unknown,
  snapshot: TargetPolicySessionSnapshot
): McpTargetPolicy | null {
  const id = readEntryId(entry);
  if (id === null) return null;
  const record = entry as Partial<ActionManifestEntry>;

  // `restricted` and `hidden` are already refused upstream; re-checking here
  // keeps this function safe to call on its own and makes the fail-closed
  // contract local rather than inherited.
  if (record.mcpVisibility === "hidden") return null;
  const danger = record.danger;
  if (danger !== "safe" && danger !== "confirm") return null;
  const kind = record.kind;
  if (kind !== "command" && kind !== "query") return null;

  // Grants only count where the origin can hold them. In practice an external
  // session never has any — both issuance paths refuse a non-renderer-owned
  // origin — so this is belt-and-braces against a stale entry outliving the
  // origin that minted it, and it keeps the reported authorization identical to
  // the one the dispatch gate would reach.
  const paneApproval = snapshot.paneApproval === true;
  // A pane holds per-tool grants too, minted only by the user's "Allow for
  // this session" in the approval dialog (#12692). Native grants stay
  // renderer-owned only.
  const grantsReachable = snapshot.rendererOwnedOrigin;
  const perToolGranted =
    (grantsReachable || paneApproval) && snapshot.perToolGrantedActionIds.has(id);
  // Membership in a grant's allowlist is not the same question the gate asks:
  // `peekNativeGrant` refuses a per-resolved-target tool outright (#12121), so
  // reading the allowlist alone would promise a confirmation bypass the gate
  // will not honour. Issuance already rejects such a scope, which makes this
  // unreachable in practice — but the record has to agree with the gate by
  // construction, not by relying on the mint path to stay closed.
  const nativeGranted =
    grantsReachable && snapshot.nativeGrantedActionIds.has(id) && isGenericNativeGrantEligible(id);

  // The caller's own ladder, never a rung it cannot climb. An external
  // allowlist is a flat peer of the in-app ladder, so `minimumPermittingTier` —
  // which answers "how far would an in-app session have to elevate" — reports
  // either a rung this caller can never reach or nothing at all for a tool that
  // is external-only.
  // The command runner answers to its caller, not its tier list (#13501).
  const commandRunner =
    id === PROJECT_RUN_COMMAND_TOOL ? mayRunProjectCommand(snapshot.tier, snapshot) : undefined;
  // So do the assistant tools, for an assistant whose relayed calls hold no ladder tier to place them on.
  // Both are reachable from `core`, so that is the rung either reports.
  const assistantTool =
    ASSISTANT_CONTROL_TOOL_IDS.has(id) && snapshot.assistantControl === true ? true : undefined;
  const minimumTier: McpTargetTier | null =
    commandRunner === true || assistantTool === true
      ? "core"
      : snapshot.tier === "external"
        ? TIER_ALLOWLISTS.external.has(id)
          ? "external"
          : null
        : (minimumPermittingTier(id, snapshot.rendererOwnedOrigin === true) ??
          pluginActionMinimumTier(id, sessionReachesPluginActions(snapshot)));
  // A ladder target with no permitting tier cannot be described honestly, and
  // cannot legitimately be granted either: both issuance paths refuse a tool
  // `minimumPermittingTier` does not place. Fail closed.
  if (minimumTier === null) return null;

  // Resolved in the dispatch gate's own order — static floor, then per-tool
  // grant, then native grant — so a client reading this learns which mechanism
  // would actually admit its next call, and therefore whether that access can
  // lapse.
  const tierPermitted =
    commandRunner ??
    assistantTool ??
    isTierPermitted(
      snapshot.tier,
      id,
      snapshot.rendererOwnedOrigin,
      sessionReachesPluginActions(snapshot)
    );
  const authorizedBy = tierPermitted
    ? "tier"
    : perToolGranted
      ? "grant"
      : nativeGranted
        ? "nativeGrant"
        : isApprovalRequestable(snapshot.tier, id, paneApproval)
          ? "approval"
          : null;
  if (authorizedBy === null) return null;

  // Mirrors `dispatchConfirmed` in `sessionServer`, for a pane: an above-tier
  // call always asks, and the ask IS the confirmation; under a session
  // approval, or the project's "Skip confirmations" setting at `full`, the
  // ordinary dialog is skipped for every tool whose dialog is not also a target
  // picker. No tier skips it on its own.
  const paneConfirmWaived =
    (paneApproval && isGenericNativeGrantEligible(id) && perToolGranted) ||
    isPaneAutoConfirmed(snapshot.tier, id, paneApproval, snapshot.paneSkipConfirmations === true);
  // An agent's `terminal.closeAll` is confirm-gated whatever it declares
  // (#12881), and every caller here is an agent.
  const effectiveDanger = id === CLOSE_ALL_TOOL_ID ? "confirm" : danger;
  // Mirrors the dispatch gate's skip preference (#12874), which covers every
  // confirm-gated tool, target-picking ones included (#12989), or only the
  // ids handed over one by one (#16752).
  const skipConfirmWaived =
    snapshot.confirmationPolicy !== undefined &&
    assistantPolicySkips(snapshot.confirmationPolicy, id);
  const requiresConfirmation =
    authorizedBy === "approval" ||
    (effectiveDanger === "confirm" && !nativeGranted && !paneConfirmWaived && !skipConfirmWaived);

  // Strict rather than `!== false`: a malformed `enabled` (absent, or the
  // string "false") would otherwise be reported as callable, which is the one
  // direction this record must never guess in.
  if (typeof record.enabled !== "boolean") return null;
  const callable = record.enabled;
  const annotations = buildAnnotations(record as ActionManifestEntry);
  const confirmationMayEscalate =
    danger === "safe" &&
    (acceptsEscalatingArgs(id, record.inputSchema) ||
      (snapshot.rendererOwnedOrigin && ASSISTANT_GUARDED_CLOSE_TOOLS.has(id)));

  // The digest covers only what a caller's own code is built against. Live
  // session state is deliberately absent: `callable`, `effectiveTier`,
  // `requiresConfirmation`, `authorizedBy` and `grantable` all move as grants
  // come and go, and a hash that flapped on a timer would describe a target no
  // lookup ever returned. `grantable` is additionally redundant — it is fully
  // determined by `minimumTier` plus the caller's own class.
  //
  // Descriptions are excluded here and inside the schemas, matching
  // `buildSurfaceManifest`: they are model-facing prose that is reworded often,
  // and a compatibility check that cried drift on every wording edit is one
  // clients would learn to ignore.
  //
  // Both schemas are hashed as the LOOKUP HANDS THEM OVER — `entry.inputSchema`
  // and `entry.outputSchema`, unprojected. This diverges from
  // `buildSurfaceManifest`, deliberately: that digest describes `tools/list`, so
  // it hashes `buildToolOutputSchema`, the advertised view. This one accompanies
  // the entry itself, and `buildToolOutputSchema` collapses every schema without
  // a top-level `type: "object"` to nothing — so hashing that view would let a
  // top-level union change its variants, in a field the caller can read right
  // there in the payload, without moving the digest.
  //
  // JSON.stringify throws on a cycle or a BigInt, and a manifest entry is only
  // as well-formed as whatever built it. Fail closed on that rather than letting
  // it escape as a tool-call exception.
  let hash: string;
  try {
    hash = createHash("sha256")
      .update(
        canonicalJson({
          policyVersion: MCP_TARGET_POLICY_VERSION,
          id,
          kind,
          minimumTier,
          danger,
          confirmationMayEscalate,
          dynamicInvocation: "allowed",
          preferredTool: null,
          readOnlyHint: annotations.readOnlyHint ?? null,
          idempotentHint: annotations.idempotentHint ?? null,
          destructiveHint: annotations.destructiveHint ?? null,
          openWorldHint: annotations.openWorldHint ?? null,
          deprecated: record.deprecated ?? null,
          inputSchema: toCompatibilityShape(record.inputSchema ?? null),
          outputSchema: toCompatibilityShape(record.outputSchema ?? null),
        })
      )
      .digest("hex");
  } catch {
    return null;
  }

  return {
    version: MCP_TARGET_POLICY_VERSION,
    hash,
    callable,
    unavailableReason: callable ? null : "DISABLED",
    minimumTier,
    effectiveTier: snapshot.tier,
    danger,
    // A native grant is an explicit user approval of the tool's scope, so it
    // pre-authorises the modal (`dispatchConfirmed` in `sessionServer`). A
    // per-tool grant only widens the floor and never bypasses confirmation —
    // except a pane's, which the user minted from the dialog itself (#12692).
    requiresConfirmation,
    // The hash keeps the target's own answer; this is the live one, and under
    // the skip preference no argument can raise a dialog (#12989).
    confirmationMayEscalate: confirmationMayEscalate && !skipConfirmWaived,
    // Exactly the two checks `issueGrant` enforces, minus the runtime
    // caller-pin: the origin must be able to hold a grant, and the tool must be
    // one some non-external tier already permits. A pane's grant comes from its
    // own approval dialog, so it is grantable up to the pane ceiling.
    grantable:
      (grantsReachable && minimumPermittingTier(id) !== null) ||
      (paneApproval && PANE_APPROVAL_CEILING.has(id) && isGenericNativeGrantEligible(id)),
    authorizedBy,
    dynamicInvocation: "allowed",
    preferredTool: null,
  };
}

/** The nested in-app ladder. `external` is a flat peer of it, never a rung. */
type LadderTier = "core" | "full";

/** Rung order, so "strictly above this session" is a comparison, not a list. */
const LADDER_RANK: Readonly<Record<LadderTier, number>> = {
  core: 0,
  full: 1,
};

/**
 * Whether this session may be told that actions exist above its tier (#12117).
 *
 * Two conditions, both necessary. The caller must be an assistant whose tier a
 * person can raise: a renderer-owned origin — `help`, a pinned panel with a
 * human watching and a first-party prompt that carries the rule for reading a
 * stub — or a relay, an assistant reaching this project through its Shell's
 * `host.call` at the tier its own Tool set gave it (#16764). And the tier must
 * be on the in-app ladder: `external` is a flat peer of that ladder rather than
 * a rung on it, so there is no tier an external caller could be raised to and
 * nothing honest to report.
 *
 * Asked of the ORIGIN, never of the routing. `getOrigin` fails closed to
 * `external` for a session it does not recognise, and a workspace-bound
 * external session can hold a renderer route without being renderer-owned — so
 * "has a renderer" is the wrong question and would open the catalog to
 * api-key clients (#11789). A relay's origin is `external` too; it is admitted
 * only by the relay flag, which main sets when it opens the session and no
 * bearer can present.
 *
 * An absent snapshot is a denial. Every introspection call in `sessionServer`
 * supplies one; its absence means a caller this module cannot classify.
 */
export function isExistenceCatalogVisible<
  T extends Pick<TargetPolicySessionSnapshot, "tier" | "rendererOwnedOrigin" | "relay">,
>(snapshot: T | undefined): snapshot is T & { tier: LadderTier } {
  if (snapshot === undefined) return false;
  if (!snapshot.rendererOwnedOrigin && snapshot.relay !== true) return false;
  // Named positively rather than as `!== "external"`. A second flat peer added
  // to `McpTier` would be admitted by the negative form on the day it landed,
  // with no tier to report and nothing here to notice; this form refuses it
  // until someone puts it on the ladder deliberately.
  return snapshot.tier === "core" || snapshot.tier === "full";
}

/**
 * The Tool set above this session's that would admit `id`, or null when raising
 * it would change nothing (#12117). Asked only of a session that may see the
 * existence catalog ({@link isExistenceCatalogVisible}), and shared by the
 * existence stub and the dispatch refusal (#18163), so `actions.getSchema` and
 * a call to the same id draw the line between "not at your tier" and "not here"
 * in the same place.
 */
export function higherPermittingTier(
  id: string,
  session: Pick<
    TargetPolicySessionSnapshot,
    "rendererOwnedOrigin" | "relay" | "relayGlobal" | "relayPluginReach" | "hostCall"
  > & { readonly tier: LadderTier }
): LadderTier | null {
  // No tier makes these exist for anything but an assistant, so "raise your tier" would be wrong.
  if (HOST_CONTROL_TOOL_IDS.has(id) && session.hostCall !== true) return null;
  if (ASSISTANT_CONTROL_TOOL_IDS.has(id)) return null;
  if (isWithheldFromRelayDiscovery(id, session)) return null;
  const minimumTier = minimumPermittingTier(id, session.rendererOwnedOrigin === true);
  if (minimumTier === null) return null;
  return LADDER_RANK[minimumTier] > LADDER_RANK[session.tier] ? minimumTier : null;
}

/**
 * What a session that may see the existence catalog is told about an id it
 * cannot reach at any tier, from `actions.getSchema` and from a call alike
 * (#18163). Names the owned twin when the caller would be admitted to it.
 */
export function actionNotFoundMessage(id: string, callableTwin: string | undefined): string {
  return callableTwin !== undefined
    ? `No action found with id "${id}" for this session. Use "${callableTwin}", which acts on what this session created or started.`
    : `No action found with id "${id}". Use actions.search to find available actions.`;
}

/**
 * The existence record for one action a renderer-owned session cannot call
 * (#12117).
 *
 * Answers the question the old indistinguishable `NOT_FOUND` made unanswerable:
 * does this capability exist at all, and what would it take to reach it. An
 * assistant that could not tell "no such action" from "not at your tier" had to
 * report the product as lacking a feature it ships, which is what #12117 was
 * filed about.
 *
 * Returns `null` — never a partial record — for everything it cannot describe
 * truthfully, matching {@link buildTargetPolicy}'s fail-closed contract:
 *
 * - a session that may not see the catalog at all;
 * - a malformed entry, or one missing the title or category the record is built
 *   from;
 * - `hidden` and `restricted`, which are ceilings rather than tiers — no
 *   elevation reaches them, so naming them would describe a door with no key;
 * - an id no in-app tier permits for this caller's origin, for the same
 *   reason: a relay's origin is not renderer-owned, so an unscoped panel tool
 *   it reaches only through its owned twin is never offered (#16764);
 * - an id a relay is never given, or that the calling Shell's global Assistant
 *   is never allowed to send ({@link isWithheldFromRelayDiscovery}), since no
 *   tier changes that either;
 * - an id whose minimum tier is not strictly above this session's. The ladder
 *   nests (`full` = core ∪ addons), so a
 *   non-permitted id always has a higher minimum and this is a backstop rather
 *   than a live branch — but it is what makes the record impossible to read as
 *   "raise your tier" when raising it would change nothing.
 *
 * Only ever called for an entry that already failed
 * {@link isIntrospectableForSession}, so it never has to establish that the
 * caller cannot dispatch this id — the caller established that first.
 *
 * The band is DERIVED here rather than read off `entry.band`. This record
 * crosses a tier boundary, so every field on it is computed from inputs this
 * module validated, not from whatever the renderer attached.
 */
export function buildUnavailableStub(
  entry: unknown,
  snapshot: TargetPolicySessionSnapshot | undefined
): McpUnavailableActionStub | null {
  if (!isExistenceCatalogVisible(snapshot)) return null;
  const id = readEntryId(entry);
  if (id === null) return null;
  const record = entry as Partial<ActionManifestEntry>;

  if (record.mcpVisibility === "hidden") return null;
  const danger = record.danger;
  if (danger !== "safe" && danger !== "confirm") return null;
  const { title, category } = record;
  if (typeof title !== "string" || title.length === 0) return null;
  if (typeof category !== "string" || category.length === 0) return null;

  const minimumTier = higherPermittingTier(id, snapshot);
  if (minimumTier === null) return null;

  return {
    id,
    title,
    band: deriveBand({ id, danger, category }),
    minimumTier,
    callable: false,
  };
}

/**
 * Split one enumerating result's entries into the callable ones and, for a
 * session that may see the catalog, existence stubs for the rest (#12117).
 *
 * `unavailable` is `null` — not an empty array — for every session the catalog
 * is closed to, and the callers key the presence of the response field on that.
 * An external client's payload therefore keeps the exact key set it had before
 * this existed, rather than gaining a field that is always empty and inviting
 * a client to wonder when it might not be.
 *
 * Source order is preserved in both collections: the list handler sorts by id
 * before paging and the search handler ranks by score, and a stub belongs at
 * the same place in that order as the entry it replaced.
 */
function partitionEntries(
  entries: readonly unknown[],
  permittedActionIds: ReadonlySet<string>,
  snapshot: TargetPolicySessionSnapshot | undefined
): { permitted: unknown[]; unavailable: McpUnavailableActionStub[] | null } {
  const permitted: unknown[] = [];
  if (!isExistenceCatalogVisible(snapshot)) {
    for (const entry of entries) {
      if (isIntrospectableForSession(entry, permittedActionIds)) permitted.push(entry);
    }
    return { permitted, unavailable: null };
  }

  const unavailable: McpUnavailableActionStub[] = [];
  for (const entry of entries) {
    if (isIntrospectableForSession(entry, permittedActionIds)) {
      permitted.push(entry);
      continue;
    }
    // A live grant put the id in `permittedActionIds`, so it took the branch
    // above and cannot also appear here — the two collections are disjoint by
    // construction rather than by a second membership check.
    const stub = buildUnavailableStub(entry, snapshot);
    if (stub !== null) unavailable.push(stub);
  }
  return { permitted, unavailable };
}

/**
 * Narrow an introspection tool's result to the ids the calling session can
 * actually dispatch. Pure: takes one immutable permission snapshot, returns a
 * new payload, and never reads the session store or the grant cache.
 *
 * `permittedActionIds` is the session's *effective* surface — its static tier
 * allowlist widened by any live grants — so a tool the user has approved stays
 * discoverable for as long as the approval lasts.
 */
export function filterIntrospectionResultForSession(
  actionId: string,
  result: ActionDispatchResult,
  permittedActionIds: ReadonlySet<string>,
  options: {
    callerLimit: number;
    requestedActionId?: string;
    listPaging?: { offset: number; limit: number };
    /**
     * The session facts `actions.getSchema`'s policy record is built from
     * (#11910). Absent means no policy can be built, and a schema read without
     * one collapses to `NOT_FOUND` — the same fail-closed direction a malformed
     * entry takes, so a caller can never receive an entry whose policy is
     * silently missing.
     */
    policySnapshot?: TargetPolicySessionSnapshot;
  }
): ActionDispatchResult {
  if (!result.ok) return result;

  // Every branch below rebuilds the payload from scratch rather than spreading
  // the renderer's, and treats an unrecognised shape as a denial. Nothing
  // validates these payloads at runtime — not the IPC bridge, not
  // `ActionService.dispatch` — so passing an unexpected shape through would
  // hand back an unfiltered result, and spreading would forward any extra
  // field the renderer attached alongside the one being filtered.
  if (actionId === ACTIONS_LIST_TOOL_ID) {
    const payload = result.result as { actions?: unknown } | null | undefined;
    const entries = Array.isArray(payload?.actions) ? payload.actions : [];
    const { permitted, unavailable } = partitionEntries(
      entries,
      permittedActionIds,
      options.policySnapshot
    );
    // `entries` is the COMPLETE match set — the handler walked every renderer
    // page before calling this. Paging the permitted set here (rather than
    // filtering a page the renderer already cut) is what keeps `total` and
    // `hasMore` describing the surface the caller can actually reach: a page
    // sliced before the tier filter would come back short, and its `total`
    // would count actions this session can never dispatch (#11529 + #11525).
    const { offset, limit } = options.listPaging ?? {
      offset: 0,
      limit: ACTIONS_LIST_DEFAULT_LIMIT,
    };
    return {
      ok: true,
      result: {
        actions: permitted.slice(offset, offset + limit),
        total: permitted.length,
        limit,
        offset,
        hasMore: offset + limit < permitted.length,
        // `total` and `hasMore` keep their callable-only meaning: a client that
        // pages on them walks the surface it can dispatch, exactly as before.
        // The catalog is paged by the same window but counted and continued
        // separately, so neither collection's length can move the other's
        // cursor (#12117).
        //
        // `unavailableHasMore` is why the second flag exists rather than
        // leaving the client to compare `offset + limit` itself: with 5
        // callable entries and 60 out-of-tier ones at `limit: 50`, `hasMore`
        // is already false on the first page while 10 stubs are still
        // unfetched. A client paging on `hasMore` alone would stop there and
        // conclude the catalog was exhaustive — the exact wrong conclusion for
        // a surface whose whole job is to prove a capability exists.
        ...(unavailable === null
          ? {}
          : {
              unavailable: unavailable.slice(offset, offset + limit),
              unavailableTotal: unavailable.length,
              unavailableHasMore: offset + limit < unavailable.length,
            }),
      },
    };
  }

  if (actionId === ACTIONS_SEARCH_TOOL_ID) {
    const payload = result.result as { results?: unknown } | null | undefined;
    const entries = Array.isArray(payload?.results) ? payload.results : [];
    const { permitted, unavailable } = partitionEntries(
      entries,
      permittedActionIds,
      options.policySnapshot
    );
    // `totalMatches` counts the permitted matches main actually saw. The
    // handler over-fetches to ACTIONS_SEARCH_MAX_LIMIT so that window is the
    // complete match set for any query matching at most that many actions —
    // the common case, where this count is exact. A broader query truncates
    // the window and the count becomes a lower bound, which is the safe
    // direction: discovery never advertises more surface than it can show.
    return {
      ok: true,
      result: {
        totalMatches: permitted.length,
        results: permitted.slice(0, options.callerLimit),
        // The caller's own limit applies to each collection independently, so
        // a page full of out-of-tier matches can never crowd out the callable
        // ones the client actually asked for. `unavailableTotalMatches` is a
        // lower bound on the same terms `totalMatches` is (#12117).
        ...(unavailable === null
          ? {}
          : {
              unavailable: unavailable.slice(0, options.callerLimit),
              unavailableTotalMatches: unavailable.length,
            }),
      },
    };
  }

  if (actionId === ACTIONS_GET_SCHEMA_TOOL_ID) {
    const payload = result.result as { ok?: unknown; entry?: unknown } | null | undefined;
    // Authorize the id the CALLER asked for, never the one the payload
    // carries: a mismatch means the renderer answered a different question,
    // and honouring the payload's id would let a permitted id vouch for a
    // denied entry's schema. An absent request id fails closed — the tool's
    // schema requires one, so its absence means this is not an answer to a
    // well-formed request.
    const requestedId = options.requestedActionId;
    const answersTheRequest =
      payload?.ok === true &&
      requestedId !== undefined &&
      readEntryId(payload.entry) === requestedId;
    // Resolved once and branched on below, never asked twice. An entry that IS
    // introspectable but whose policy cannot be built must fall to the
    // fail-closed NOT_FOUND, not to the catalog: it is reachable right now —
    // through a live grant, say — so reporting a tier it would need would be a
    // lie about access the caller already has.
    const introspectable =
      answersTheRequest && isIntrospectableForSession(payload?.entry, permittedActionIds);
    if (introspectable) {
      // The renderer has no session, tier, or grant state, so it returns
      // `policy: null` and main substitutes the real record here — the same
      // rebuild-from-scratch point that strips any sibling key the renderer
      // attached. A snapshot that cannot produce a policy denies the read
      // rather than returning an entry a client would treat as unrestricted.
      const policy = options.policySnapshot
        ? buildTargetPolicy(payload.entry, options.policySnapshot)
        : null;
      if (policy !== null) {
        return { ok: true, result: { ok: true, entry: payload.entry, policy, error: null } };
      }
    }

    // A renderer-owned or relayed session asking about a real action above
    // its tier is told so, and told which tier would permit it (#12117,
    // #16764). This is the lookup the issue was filed about: the
    // indistinguishable denial below left an assistant unable to tell "no such
    // action" from "not at your tier", so it reported `worktree.delete` as a
    // capability Daintree lacks.
    //
    // Still a DENIAL — `ok: false`, no entry, no policy, no schemas. The
    // reasoning against a tier-specific error stands for everyone else and is
    // unchanged for them: naming an id an external client cannot act on only
    // tells it about a door it has no key to. These sessions do have one — the
    // Tool set of the assistant they belong to — which is what makes the answer
    // worth giving here and nowhere else.
    if (answersTheRequest && !introspectable) {
      const unavailable = buildUnavailableStub(payload?.entry, options.policySnapshot);
      if (unavailable !== null) {
        return {
          ok: true,
          result: {
            ok: false,
            entry: null,
            policy: null,
            unavailable,
            error: {
              code: TIER_NOT_PERMITTED_CODE,
              message: `Action "${unavailable.id}" exists but requires the ${unavailable.minimumTier} tier; this session cannot call it. Tell the user which tier it needs rather than reporting the capability as missing.`,
            },
          },
        };
      }
    }

    // Collapse onto the shape the renderer already returns for an unknown,
    // hidden, or restricted id rather than minting a tier-specific error: a
    // distinct error would confirm the id exists while offering no way to
    // reach it (grants are issued off a denied *dispatch*, not a schema read).
    // The renderer's own denial is rebuilt rather than forwarded, so the
    // message can only ever name the id the caller asked about.
    //
    // `entry` and `policy` are present-and-null rather than absent, matching
    // the renderer's own denial: one shape for both branches means a client
    // reads `ok` rather than probing for which keys arrived. `unavailable` is
    // the one exception — absent rather than null, so this payload stays
    // byte-for-byte what every caller received before #12117. An unscoped
    // tool this session reaches through its owned twin names the twin, so a
    // caller isn't left searching for the call that would work.
    const twin =
      requestedId !== undefined
        ? (OWNED_TWIN_TOOLS as Readonly<Record<string, string>>)[requestedId]
        : undefined;
    return {
      ok: true,
      result: {
        ok: false,
        entry: null,
        policy: null,
        error: {
          code: "NOT_FOUND",
          message: actionNotFoundMessage(
            requestedId ?? "unknown",
            twin !== undefined && permittedActionIds.has(twin) ? twin : undefined
          ),
        },
      },
    };
  }

  return result;
}

/**
 * The action id an `actions.getSchema` caller asked about, so the filter can
 * authorize the request rather than whatever id the answer came back carrying.
 */
export function readRequestedActionId(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const actionId = (args as { actionId?: unknown }).actionId;
  return typeof actionId === "string" && actionId.length > 0 ? actionId : undefined;
}

/**
 * The advertised half of a tool's schema — the wire view.
 *
 * `toWireSchema` drops the value-range keywords, which a constrained-decoding
 * backend never enforces and which therefore reach the model as prompt text
 * billed on every turn. Nothing is weakened by their absence: `argsSchema` is
 * what actually validates a dispatch, and it is untouched by this projection.
 * See `shared/utils/mcpWireSchema.ts` for the full reasoning and for why
 * `additionalProperties: false` is deliberately not in the stripped set.
 */
export function buildToolInputSchema(
  entry: ActionManifestEntry,
  omittedArgs?: readonly string[]
): Record<string, unknown> {
  if (
    entry.inputSchema &&
    typeof entry.inputSchema === "object" &&
    !Array.isArray(entry.inputSchema) &&
    entry.inputSchema["type"] === "object"
  ) {
    const { ["$schema"]: _dialect, ...projected } = toWireSchema(entry.inputSchema) as Record<
      string,
      unknown
    >;
    // MCP already fixes the input schema dialect. Repeating its URI on every
    // tool adds no instruction or validation, but is billed on every turn.
    projected["additionalProperties"] = false;
    return omittedArgs === undefined ? projected : omitWireSchemaArgs(projected, omittedArgs);
  }
  return {
    type: "object",
    additionalProperties: false,
  };
}

export function buildAnnotations(entry: ActionManifestEntry): ToolAnnotations {
  const overrides = entry.mcpAnnotations;
  const isQuery = entry.kind === "query";
  return {
    title: entry.title,
    readOnlyHint: overrides?.readOnlyHint ?? isQuery,
    idempotentHint: overrides?.idempotentHint ?? isQuery,
    destructiveHint: overrides?.destructiveHint ?? entry.danger === "confirm",
    openWorldHint: overrides?.openWorldHint ?? true,
  };
}

/**
 * The advertised return shape, emitted verbatim.
 *
 * Deliberately NOT projected through {@link toWireSchema}, even though it rides
 * `tools/list` and costs bytes on every turn like the input half. An output
 * schema is not advertisement — it is an enforced contract. The MCP SDK compiles
 * every advertised `outputSchema` and validates `structuredContent` against it
 * with AJV on the client side, and AJV genuinely enforces the value-range family
 * that constrained decoding ignores.
 *
 * Stripping them would therefore delete real validation rather than dead prompt
 * text, and it would bite hardest where there is no second line of defence: a
 * main-process tool returns its result without going through `ActionService`, so
 * it never gets the `resultSchema` check that covers renderer-dispatched
 * actions, and the client's AJV pass is the only validation there is. That gap
 * is live, not hypothetical: `terminal.waitUntilIdle` and
 * `terminal.waitUntilIdleBatch` short-circuit in `sessionServer` and attach
 * `structuredContent` themselves, and both opt into `mcpOutputSchema` (#12339),
 * so this projection is all that stands between their payloads and the client's
 * AJV check.
 */
export function buildToolOutputSchema(
  entry: ActionManifestEntry
): Record<string, unknown> | undefined {
  const schema = entry.outputSchema;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  if (schema["type"] !== "object") return undefined;
  return schema;
}

export function buildStructuredContent(
  entry: ActionManifestEntry | undefined,
  result: unknown
): Record<string, unknown> | undefined {
  if (!entry || !buildToolOutputSchema(entry)) return undefined;
  if (
    result === null ||
    result === undefined ||
    typeof result !== "object" ||
    Array.isArray(result) ||
    result instanceof Error
  ) {
    return undefined;
  }
  return result as Record<string, unknown>;
}

/**
 * Maximum accepted length for the optional `requestKey` dedup hint. A
 * generous cap that comfortably fits UUIDs, ULIDs, hashes, and short
 * descriptive labels while preventing a caller from pinning arbitrarily
 * large strings in the per-session dedup map for the TTL window.
 */
export const MAX_REQUEST_KEY_LENGTH = 256;

/**
 * Parse the raw `tools/call` arguments shape, stripping MCP-protocol-only
 * fields (`_meta`) and the per-call idempotency hint (`requestKey`) so they
 * never reach `dispatchAction`. The extracted `requestKey` is returned to
 * the caller so the dedup guard can use it as an explicit cache key.
 *
 * `requestKey` must be a non-empty string of at most `MAX_REQUEST_KEY_LENGTH`
 * characters to be honored — anything else (number, object, empty string,
 * over-long string) falls through to the auto-computed canonical-args hash,
 * matching the `readStringField` convention.
 */
export function parseToolArguments(rawArgs: unknown): {
  args: unknown;
  requestKey: string | undefined;
} {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { args: {}, requestKey: undefined };
  }

  const argsRecord = rawArgs as Record<string, unknown>;
  if (!("_meta" in argsRecord) && !("requestKey" in argsRecord)) {
    return { args: rawArgs, requestKey: undefined };
  }

  const { _meta: _ignored, requestKey: rawRequestKey, ...actionArgs } = argsRecord;
  const requestKey =
    typeof rawRequestKey === "string" &&
    rawRequestKey.length > 0 &&
    rawRequestKey.length <= MAX_REQUEST_KEY_LENGTH
      ? rawRequestKey
      : undefined;
  return {
    args: Object.keys(actionArgs).length > 0 ? actionArgs : {},
    requestKey,
  };
}
