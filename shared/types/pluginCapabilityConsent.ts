import type { BuiltInPluginCapability, PluginScopeKey } from "./plugin.js";
import type {
  AGENT_LAUNCH_PRESET_CAPABILITY,
  PluginPresetLaunchSummary,
  PluginPresetLaunchTarget,
} from "../utils/agentPresetLaunchConsent.js";

/**
 * Just-in-time (JIT) capability consent for plugin host-API surfaces (#10524).
 *
 * Distinct from the per-tool plugin-MCP TOFU machinery (`pluginMcpConsent.ts`):
 * that gates each `(pluginId, serverId, toolName)` MCP `tools/call` on a
 * fingerprint of the advertised tool surface. This gates the FIRST runtime use
 * of a high-risk host capability — `shell:exec`, `fs:*-write`, `git:write` —
 * on a single `(scopeKey, pluginId, capability)` grant. A plugin declares the capability
 * in its manifest (static gate), but the user is no longer asked to consent at
 * install/activation time; instead the consent prompt is deferred to the first
 * call into that capability and the grant is cached so later calls run silently.
 *
 * The grant is coarse and stable: one `shell:exec` consent covers every
 * `host.process.spawn` the plugin makes for its lifetime, not one per spawn.
 * There is no fingerprint and no rug-pull re-prompt — capabilities are static
 * manifest declarations, so a grant only resets when the plugin is uninstalled
 * (`revokeAllForPlugin`), replaced by a different archive, or the user
 * explicitly revokes it. A replacing install offers back, in one approval, the
 * grants the new version still asks for (#14019).
 */

/**
 * Consent subject for a plugin opening a link in the user's browser. Not a
 * manifest capability, so no `capabilities[]` entry can claim it; the grant it
 * keys is always paired with a `site` and answers for that hostname only.
 */
export const EXTERNAL_LINK_CONSENT = "external-link" as const;

/** What a consent record or prompt is about: a gated capability, or opening links to one site. */
export type PluginConsentSubject = BuiltInPluginCapability | typeof EXTERNAL_LINK_CONSENT;

/**
 * "Show in attention views" (#13821): lets a plugin's panel activity reports
 * appear as their own rows in Pilot, the dock's Waiting and Unread pills and the
 * sidebar's attention filters. A user grant with no manifest token of its own —
 * a panel kind's `reportsActivity` is the declaration, and declaring it turns
 * nothing on — so it lives in the grant store beside the capability grants
 * rather than in {@link BuiltInPluginCapability}.
 */
export const PLUGIN_PANEL_ATTENTION_GRANT = "panel-attention";

/**
 * What a stored grant can be for: a consent subject, or a user switch that has no
 * capability token of its own. Never a prompt's subject — nothing asks for this.
 */
export type PluginGrantKey = PluginConsentSubject | typeof PLUGIN_PANEL_ATTENTION_GRANT;

/**
 * Stable pin-store identity for a single plugin capability grant. Keyed in the
 * store by the JSON-encoded `[scopeKey, pluginId, capability]` triple (see
 * `PluginCapabilityConsentStore.makeKey`) — JSON-encoded, never `::`-joined, so
 * a pluginId containing the separator cannot collide with another plugin's
 * grant (pluginIds are author-controlled in the manifest).
 *
 * The scope is part of the identity so the same plugin id, loaded from a
 * project rather than app-wide, cannot inherit a grant the user made elsewhere.
 */
export interface PluginCapabilityIdentity {
  /** Contributing plugin id (`manifest.name`). */
  pluginId: string;
  /** The high-risk capability being gated, or a user switch with no token of its own. */
  capability: PluginGrantKey;
  /**
   * Lower-cased hostname an {@link EXTERNAL_LINK_CONSENT} grant is for. Required
   * for that subject and absent for every real capability, so a capability grant
   * can never answer a site and one site never answers another.
   */
  site?: string;
  /**
   * The preset an `agent:launch-preset` grant is for (#16324). Required for
   * that capability and absent for every other, so a grant for the capability
   * alone answers for no preset.
   */
  preset?: PluginPresetLaunchTarget;
  /**
   * Scope the grant belongs to. Omitted means `"global"` — the app-wide scope
   * every installed and builtin plugin loads into.
   */
  scopeKey?: PluginScopeKey;
}

/**
 * What an `agent:launch-preset` grant holds beyond its key: the fingerprint of
 * the preset's content as approved, checked again at every launch, and the
 * name it had, so the revoke row reads even once the preset is gone.
 */
export interface PluginPresetGrant extends PluginPresetLaunchTarget {
  /** SHA-256 of the source and the preset's content as approved. */
  fingerprint: string;
  presetName: string;
}

/**
 * Persisted grant record. Minted on `approved-and-pin`. No fingerprint — the
 * grant is for the capability, which is a static manifest declaration.
 */
export interface PluginCapabilityConsentRecord {
  pluginId: string;
  capability: PluginGrantKey;
  /** Hostname of an {@link EXTERNAL_LINK_CONSENT} grant; absent otherwise. */
  site?: string;
  /** The preset an `agent:launch-preset` grant is for; absent otherwise. */
  preset?: PluginPresetGrant;
  /**
   * Scope the grant was minted in. Records written before the key widened have
   * no `scopeKey` on disk and read back as `"global"`.
   */
  scopeKey: PluginScopeKey;
  /** Wall-clock epoch millis the grant was minted. */
  approvedAt: number;
}

/**
 * User decision returned by the consent dialog. `rejected` aborts the gated
 * host call (the closure throws a `PERMISSION_REQUIRED:` error); `approved-once`
 * runs the call without persisting; `approved-and-pin` runs it and writes the
 * grant so future calls skip the prompt. `timeout` is settled by the consent
 * bridge when an abandoned prompt outlives
 * {@link PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS}; it fails closed exactly like
 * `rejected` (the gated call still throws `PERMISSION_REQUIRED:`) but is
 * distinguished for diagnostics so a walked-away dialog reads differently from a
 * deliberate refusal in the logs.
 *
 * Every member of this union describes something that happened *in the dialog*.
 * A prompt that never reached a renderer at all is not a decision — see
 * {@link PluginCapabilityConsentOutcome}.
 */
export type PluginCapabilityConsentDecision =
  | "approved-once"
  | "approved-and-pin"
  | "rejected"
  | "timeout";

/**
 * What the main-process consent bridge resolves with — every
 * {@link PluginCapabilityConsentDecision} plus `undeliverable`, which covers
 * every way a prompt can fail to *reach and stay in front of* a user (#11708):
 * no window to host it, no receipt acknowledgement within
 * {@link PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS}, the push threw, the
 * handler was torn down, or the renderer holding it was destroyed — before or
 * after acknowledging. The last case did display a dialog, but it vanished
 * unanswered, so it is grouped here rather than with the decisions.
 *
 * The split exists because `webContents.send()` to a document with no listener
 * is a silent no-op — nothing throws and nothing logs — so before #11708 an
 * undeliverable prompt was indistinguishable from a user who sat on the dialog
 * for five minutes, and both surfaced to the plugin as "was denied". The
 * renderer never produces this value; it is minted only by the bridge.
 *
 * All outcomes still fail closed: the gated host call throws
 * `PERMISSION_REQUIRED:` regardless. Only the wording and the timing differ.
 */
export type PluginCapabilityConsentOutcome = PluginCapabilityConsentDecision | "undeliverable";

/**
 * How long a pushed plugin-capability consent prompt may stay unanswered before
 * the bridge settles it as `"timeout"` and frees the pending entry. Mirrors the
 * plugin-MCP timeout: a five-minute safety net for an abandoned dialog so the
 * gating promise (and the renderer dialog) never hangs forever. Both the
 * main-process bridge and the renderer confirm store arm an independent timer at
 * this duration.
 *
 * As with the MCP timeout, the clock starts when the prompt is raised, not when
 * the dialog becomes visible — a queued prompt shares this window rather than
 * getting its own per-display clock. The timeout is an abandonment backstop, and
 * the rare queued-then-expired case fails closed (denied), the safe direction.
 *
 * Main and the renderer arm this independently and from slightly different
 * origins: the renderer at enqueue, main once delivery is acknowledged. The
 * renderer therefore expires first, by however long delivery took (bounded by
 * {@link PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS}), and its `"timeout"`
 * reply settles main's copy. That ordering is deliberate — a decision reply
 * beats a main-side guess — and the skew is immaterial against five minutes.
 */
export const PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How long the bridge waits for a renderer to acknowledge receipt of a pushed
 * consent prompt before settling it `undeliverable` (#11708).
 *
 * This is a *delivery* bound, not a decision bound: it only has to cover the
 * gap between the push and the consent hook's `useEffect` running in the target
 * renderer. It is generous enough to absorb a cold project switch, whose React
 * boot `ProjectViewSwitchController` documents at ~1.5-4s, plus slack for the
 * Efficiency resource profile — and the bridge re-pushes every
 * {@link PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS} within the window, so a
 * renderer that mounts late still gets the prompt rather than losing it.
 *
 * Once a receipt lands, {@link PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS} takes over
 * and the user gets the full five minutes to decide.
 */
export const PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS = 10 * 1000;

/**
 * How often the bridge re-pushes an unacknowledged consent prompt to the same
 * target renderer, until either a receipt arrives or
 * {@link PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS} elapses (#11708).
 *
 * The target is resolved once and never re-resolved, so re-pushes cannot drift
 * to a different window or invalidate the response sender pin. The renderer
 * de-duplicates by `requestId` and simply re-acknowledges a prompt it already
 * holds, so a re-push that races a receipt is a no-op rather than a second
 * dialog.
 */
export const PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS = 2 * 1000;

/**
 * What a replacing install can offer back (#14019): anything a manifest asks
 * for. A site is never one — no manifest declares the sites it opens, so each
 * asks again on first use — and neither is a preset: declaring the capability
 * says nothing about which presets the new code may use.
 */
export type PluginRestorableGrant = Exclude<
  PluginGrantKey,
  typeof EXTERNAL_LINK_CONSENT | typeof AGENT_LAUNCH_PRESET_CAPABILITY
>;

/**
 * Display-safe consent prompt pushed from main to the renderer over the typed
 * event bus (`plugin-capability:consent-request`) when a plugin first exercises
 * a gated capability. Unlike the MCP consent payload there is no args preview or
 * danger tier — the capability itself names the risk. The renderer enqueues it
 * into the consent dialog FIFO and replies via `plugin-capability:resolve-consent`,
 * correlated by `requestId`.
 */
export interface PluginCapabilityFirstUseRequestEvent {
  /** Correlation id for the matching `plugin-capability:resolve-consent` reply. */
  requestId: string;
  pluginId: string;
  /** Human-readable plugin display name (manifest `displayName ?? name`). */
  pluginDisplayName: string;
  /** The capability the plugin is asking to use for the first time. */
  capability: PluginConsentSubject;
  /** Hostname the plugin wants to open links to; set only for {@link EXTERNAL_LINK_CONSENT}. */
  site?: string;
  /** What the preset turns on; set only for `agent:launch-preset` (#16324). */
  preset?: PluginPresetLaunchSummary;
  /** Plugin's manifest `capabilities[]` list — surfaced for transparency. */
  declaredCapabilities: readonly BuiltInPluginCapability[];
  restore?: undefined;
}

/**
 * The offer-back after a replacing install (#14019), on the same push and the
 * same reply as a first-use prompt. The new code is a new trust decision, so
 * nothing carries over on its own; this asks once whether the grants the
 * previous version held, and this version still asks for, should come back.
 * `approved-and-pin` restores them all and anything else leaves them off.
 */
export interface PluginCapabilityRestoreRequestEvent {
  requestId: string;
  pluginId: string;
  pluginDisplayName: string;
  /** Never empty. What each grant is for, not which scope holds it: main keeps those. */
  restore: readonly PluginRestorableGrant[];
  declaredCapabilities: readonly BuiltInPluginCapability[];
  capability?: undefined;
  site?: undefined;
  preset?: undefined;
}

export type PluginCapabilityConsentRequestEvent =
  | PluginCapabilityFirstUseRequestEvent
  | PluginCapabilityRestoreRequestEvent;

/**
 * Renderer → main receipt for a `plugin-capability:consent-request` push
 * (#11708). Sent as soon as the prompt is enqueued into the dialog FIFO, well
 * before the user decides — it answers "did this reach a renderer that can show
 * it", which a bare `webContents.send()` cannot, since a push into a document
 * with no listener neither throws nor logs.
 *
 * Until this arrives the bridge treats the prompt as undelivered and re-pushes;
 * after it arrives the five-minute decision clock starts. Acknowledgements are
 * sender-pinned exactly like the decision reply, so a sibling window cannot
 * acknowledge another window's prompt.
 */
export interface PluginCapabilityAcknowledgeConsentInput {
  requestId: string;
}

/** Renderer → main reply to a `plugin-capability:consent-request` push. */
export interface PluginCapabilityResolveConsentInput {
  requestId: string;
  decision: PluginCapabilityConsentDecision;
}

/**
 * Renderer → main read of an app-wide plugin's "Allow project targeting"
 * switch (#13119) — the `project:dispatch` grant in the `"global"` scope.
 */
export interface PluginProjectTargetingQuery {
  pluginId: string;
}

/** Renderer → main write of the "Allow project targeting" switch (#13119). */
export interface PluginProjectTargetingUpdate {
  pluginId: string;
  enabled: boolean;
}

/**
 * Renderer → main read of an app-wide plugin's "Allow host targeting" switch
 * (#16767) — the `host:dispatch` grant in the `"global"` scope.
 */
export interface PluginHostTargetingQuery {
  pluginId: string;
}

/** Renderer → main write of the "Allow host targeting" switch (#16767). */
export interface PluginHostTargetingUpdate {
  pluginId: string;
  enabled: boolean;
}

/**
 * Renderer → main read of a plugin's "Allow OS notifications" switch (#13505)
 * — the `notification:os` grant in the `"global"` scope, keyed by the plugin's
 * instance id, so each project's instance of a project plugin has its own.
 */
export interface PluginOsNotificationsQuery {
  pluginId: string;
}

/** Renderer → main write of the "Allow OS notifications" switch (#13505). */
export interface PluginOsNotificationsUpdate {
  pluginId: string;
  enabled: boolean;
}

/** Renderer → main read of the "Show notes when deleting a worktree" switch (#13805). */
export interface PluginWorktreeDeleteNotesQuery {
  pluginId: string;
}

/** Renderer → main write of the "Show notes when deleting a worktree" switch (#13805). */
export interface PluginWorktreeDeleteNotesUpdate {
  pluginId: string;
  enabled: boolean;
}

/**
 * Renderer → main read of a plugin's "Show in attention views" switch (#13821)
 * — the {@link PLUGIN_PANEL_ATTENTION_GRANT} grant in the `"global"` scope,
 * keyed by the plugin's instance id, so each project's instance of a project
 * plugin has its own.
 */
export interface PluginPanelAttentionQuery {
  pluginId: string;
}

/** Renderer → main write of the "Show in attention views" switch (#13821). */
export interface PluginPanelAttentionUpdate {
  pluginId: string;
  enabled: boolean;
}

/** Renderer → main read of the preset grants a plugin holds (#16324). */
export interface PluginPresetGrantsQuery {
  pluginId: string;
}

/** One preset grant, as the Permissions tab lists it. */
export interface PluginPresetGrantEntry extends PluginPresetLaunchTarget {
  presetName: string;
  scopeKey: PluginScopeKey;
  approvedAt: number;
}

/** Renderer → main revoke of one preset grant (#16324). */
export interface PluginPresetGrantRevoke extends PluginPresetLaunchTarget {
  pluginId: string;
  scopeKey: PluginScopeKey;
}
