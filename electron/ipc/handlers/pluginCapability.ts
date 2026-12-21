import { randomUUID } from "node:crypto";
import { BrowserWindow } from "electron";
import type { BuiltInPluginCapability } from "../../../shared/types/plugin.js";
import { defineIpcNamespace, op } from "../define.js";
import type { IpcContext } from "../types.js";
import { CHANNELS } from "../channels.js";
import { broadcastToRenderer } from "../utils.js";
import { PLUGIN_CAPABILITY_METHOD_CHANNELS } from "./pluginCapability.preload.js";
import {
  getPluginCapabilityConsentService,
  getPluginCapabilityConsentStore,
} from "../../services/plugin-capability/instances.js";
import type {
  PluginCapabilityConsentBridge,
  PluginCapabilityConsentRequest,
  PluginCapabilityFirstUseRequest,
} from "../../services/plugin-capability/PluginCapabilityConsentService.js";
import { getMainWindow, getWindowRegistry } from "../../window/windowRef.js";
import {
  getAppView,
  getAppWebContents,
  getWebContentsForProject,
  getWindowForWebContents,
  isCachedViewWebContents,
} from "../../window/webContentsRegistry.js";
import { isProjectlessWindow } from "../../window/projectlessViews.js";
import { onWebContentsDestroyed } from "../../window/webContentsDestroyed.js";
import type { ClientEndpoint } from "../endpoint.js";
import {
  getPluginInvokeOrigin,
  resolvePluginFrontend,
} from "../../services/plugin/pluginFrontendRouting.js";
import {
  isRemoteHostView,
  resolveAmbientWebContents,
} from "../../services/plugin/rendererTargeting.js";
import {
  PluginConsentOutcomeSchema,
  PluginFrontendMethod,
} from "../../services/plugin/pluginFrontendRequests.js";
import {
  isSafePluginInstanceId,
  projectIdFromPluginInstanceKey,
} from "../../services/plugin/projectPluginIdentity.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import {
  EXTERNAL_LINK_CONSENT,
  PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS,
  PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS,
  PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS,
  PLUGIN_PANEL_ATTENTION_GRANT,
  type PluginCapabilityAcknowledgeConsentInput,
  type PluginCapabilityConsentOutcome,
  type PluginCapabilityResolveConsentInput,
  type PluginOsNotificationsQuery,
  type PluginOsNotificationsUpdate,
  type PluginPanelAttentionQuery,
  type PluginPanelAttentionUpdate,
  type PluginPresetGrantEntry,
  type PluginPresetGrantRevoke,
  type PluginPresetGrantsQuery,
  type PluginHostTargetingQuery,
  type PluginHostTargetingUpdate,
  type PluginProjectTargetingQuery,
  type PluginProjectTargetingUpdate,
  type PluginWorktreeDeleteNotesQuery,
  type PluginWorktreeDeleteNotesUpdate,
} from "../../../shared/types/pluginCapabilityConsent.js";
import {
  isWorktreeDeleteNotesMuted,
  setWorktreeDeleteNotesEnabled,
} from "../../services/plugin/pluginWorktreeDeleteNoteMutes.js";

// --- Consent bridge (main → renderer prompt, renderer → main decision) --------
//
// `PluginCapabilityConsentService.ensureAllowed` blocks on an injected bridge
// when a first-use prompt is required. Unlike the plugin-MCP consent bridge,
// the gated call originates in the plugin's own utility process — there is no
// initiating renderer to pin to — so a project's plugin asks in a view showing
// that project, and an app-global one in the focused window, falling back to
// the primary window (#17214 bounds both to this machine's views). The
// renderer replies via `plugin-capability:resolve-consent`, correlated by
// `requestId`.
//
// Which WebContents *inside* that window matters (#11708). The BrowserWindow is
// only a shell — it stays at `about:blank` with no preload attached — while the
// React app lives in a child WebContentsView registered through
// `webContentsRegistry`. Pushing to `win.webContents` therefore delivered every
// prompt into an empty document: `send()` to a listener-less renderer neither
// throws nor logs, so the failure was invisible until the five-minute timeout
// fired and reported itself to the plugin as a user denial. `getAppWebContents`
// is the established lookup for "the renderer actually running the app".
//
// Because that class of failure is silent by construction, routing correctly is
// not enough to *know* it worked. The renderer acknowledges receipt as soon as
// it enqueues the prompt, and the bridge re-pushes until that receipt arrives —
// which also covers a cold project switch, where the app view is registered
// before React has mounted the consent listener. An unacknowledged prompt
// settles `undeliverable` in seconds instead of failing closed as a denial the
// user never made.

interface PendingConsent {
  resolve: (outcome: PluginCapabilityConsentOutcome) => void;
  /** Response sender pin — only this WebContents may acknowledge or answer. */
  webContentsId: number;
  cleanup: () => void;
  /** Re-push tick; cleared on receipt. Null once acknowledged. */
  resendTimer: ReturnType<typeof setInterval> | null;
  /** Deadline for the receipt; cleared on receipt. Null once acknowledged. */
  deliveryTimer: ReturnType<typeof setTimeout> | null;
  /** Five-minute decision clock; armed only once delivery is proven. */
  decisionTimer: ReturnType<typeof setTimeout> | null;
  acknowledged: boolean;
}

const pendingConsents = new Map<string, PendingConsent>();
let consentBridgeInstalled = false;

/**
 * The renderer a local plugin's consent prompt opens in, or null when nobody
 * on this machine can answer it (#17214).
 *
 * A view of a Remote Host's project never qualifies: its dialog names the
 * host, while approving grants a plugin running here. A project's plugin asks
 * only in a view showing that project, so the answer can't read as one about
 * the project in front. An app-global plugin asks wherever the person is.
 */
function resolvePromptWebContents(projectId: string | null): Electron.WebContents | null {
  if (projectId !== null) return resolveShownProjectView(projectId);
  for (const win of [BrowserWindow.getFocusedWindow(), getMainWindow()]) {
    // A window with no project mounts no consent dialog, so it goes unanswered there.
    if (!win || win.isDestroyed() || isProjectlessWindow(win)) continue;
    // The app renderer is the window's registered WebContentsView, not the
    // BrowserWindow shell — see the note above (#11708).
    const wc = getAppWebContents(win);
    if (!wc.isDestroyed() && !isRemoteHostView(wc.id)) return wc;
  }
  return resolveAmbientWebContents();
}

/**
 * A view of `projectId` on this machine that a window has on screen, the
 * focused window's first, then the primary window's, then any other. With no
 * view on screen the prompt is undeliverable rather than shown over another
 * project, or into a view nobody can see: a cached one, or one still restoring
 * in the background, which is neither attached nor cached until it hydrates.
 */
function resolveShownProjectView(projectId: string): Electron.WebContents | null {
  const focused = BrowserWindow.getFocusedWindow();
  const primary = getMainWindow();
  let best: Electron.WebContents | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const wc of getWebContentsForProject(projectId)) {
    if (isCachedViewWebContents(wc.id) || isRemoteHostView(wc.id)) continue;
    const win = getWindowForWebContents(wc);
    if (!win || win.isDestroyed() || !isShownInWindow(win, wc, projectId)) continue;
    const rank = win === focused ? 0 : win === primary ? 1 : 2;
    if (rank < bestRank) {
      best = wc;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Whether `win` has `wc` on screen: its app view, or, while it switches away
 * from `projectId`, the outgoing view it keeps up until the incoming one paints.
 */
function isShownInWindow(win: BrowserWindow, wc: Electron.WebContents, projectId: string): boolean {
  if (getAppView(win)?.webContents === wc) return true;
  const manager = getWindowRegistry()?.getByWindowId(win.id)?.services.projectViewManager;
  return (
    manager?.getOutgoingBridgeProjectId() === projectId &&
    manager.getProjectIdForWebContents(wc.id) === projectId
  );
}

/**
 * The single terminal path for a pending prompt. Drops the entry first so any
 * re-entrant or late event (a re-push tick, a destroy signal, a straggling
 * reply) becomes a no-op, then disarms every timer the entry owns — which of
 * the three are live depends on whether delivery was ever acknowledged.
 */
function settleConsent(requestId: string, outcome: PluginCapabilityConsentOutcome): void {
  const pending = pendingConsents.get(requestId);
  if (!pending) return;
  pendingConsents.delete(requestId);
  if (pending.resendTimer) clearInterval(pending.resendTimer);
  if (pending.deliveryTimer) clearTimeout(pending.deliveryTimer);
  if (pending.decisionTimer) clearTimeout(pending.decisionTimer);
  pending.cleanup();
  pending.resolve(outcome);
}

/**
 * Where a first-use consent question goes. Without Host-mode routing it is a
 * view on this machine: the plugin's project's, or for an app-global plugin
 * the focused one. With it, the frontend that drives the plugin's project
 * answers — on another machine, through its Shell — and with nobody attached
 * the question cannot be asked, which fails closed as a denial rather than
 * waiting for someone who may never come.
 */
const consentBridge: PluginCapabilityConsentBridge = (request: PluginCapabilityConsentRequest) => {
  const ownProjectId = projectIdFromPluginInstanceKey(request.pluginId);
  const frontend = resolvePluginFrontend(ownProjectId, request.pluginId);
  if (frontend.kind === "remote") {
    // The remote consent wire carries one capability only. A link opens in this
    // host's browser, which `system.openExternal` already refuses for a remote
    // driver, so a site prompt reaching here has no one to ask; an offer-back
    // after a replacing install has no remote form, so its grants stay off.
    // Neither has a preset prompt (#16324): a dialog without the preset's
    // summary would ask the person to approve something they can't see.
    if (request.restore !== undefined) return Promise.resolve("undeliverable");
    const { capability } = request;
    if (request.site !== undefined || capability === EXTERNAL_LINK_CONSENT) {
      return Promise.resolve("undeliverable");
    }
    if (request.preset !== undefined) return Promise.resolve("undeliverable");
    return requestRemoteConsent(frontend.endpoint, frontend.leaseId, { ...request, capability });
  }
  if (frontend.kind === "none") {
    console.warn(
      `[plugin-capability] Nobody is attached to answer the consent prompt for plugin "${request.pluginId}" ${describeRequest(request)} — denying it`
    );
    return Promise.resolve("undeliverable");
  }
  // An app-global plugin's question inside a call belongs to the caller's
  // project, the one the routing above answered for.
  const wc = resolvePromptWebContents(
    ownProjectId ?? getPluginInvokeOrigin(request.pluginId)?.projectId ?? null
  );
  if (!wc || wc.isDestroyed()) {
    // Fail closed, but say so honestly: there is no surface to prompt on, which
    // is not the same as a user refusing.
    return Promise.resolve("undeliverable");
  }
  return requestConsentInWebContents(wc, request);
};

/**
 * Ask a remote driving frontend. Its Shell shows the dialog and runs the same
 * delivery receipt and decision clock as a local one; this side only bounds
 * the whole exchange so a Shell that never answers still fails closed.
 */
async function requestRemoteConsent(
  endpoint: ClientEndpoint,
  leaseId: number | undefined,
  request: PluginCapabilityFirstUseRequest & { capability: BuiltInPluginCapability }
): Promise<PluginCapabilityConsentOutcome> {
  try {
    const answer = await endpoint.request(
      PluginFrontendMethod.CONSENT,
      {
        pluginId: request.pluginId,
        pluginDisplayName: request.pluginDisplayName,
        capability: request.capability,
        declaredCapabilities: [...request.declaredCapabilities],
      },
      {
        timeoutMs:
          PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS + PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS,
      }
    );
    const parsed = PluginConsentOutcomeSchema.safeParse(answer);
    if (!parsed.success) return "undeliverable";
    // An approval only counts from whoever still drives the project: a window
    // that lost the lease while its dialog was open no longer speaks for it.
    if (parsed.data === "approved-once" || parsed.data === "approved-and-pin") {
      const now = resolvePluginFrontend(
        projectIdFromPluginInstanceKey(request.pluginId),
        request.pluginId
      );
      if (now.kind !== "remote" || now.endpoint !== endpoint || now.leaseId !== leaseId) {
        return "undeliverable";
      }
    }
    return parsed.data;
  } catch (error) {
    console.warn(
      `[plugin-capability] The driving frontend did not answer the consent prompt for plugin "${request.pluginId}" capability "${request.capability}":`,
      formatErrorMessage(error, "request failed")
    );
    return "undeliverable";
  }
}

/**
 * Show one consent prompt in a known renderer and settle with its outcome.
 * The local path of the bridge, and how a Shell puts a host's consent question
 * in front of the view that drives it.
 */
export function requestConsentInWebContents(
  wc: Electron.WebContents,
  request: PluginCapabilityConsentRequest
): Promise<PluginCapabilityConsentOutcome> {
  if (wc.isDestroyed()) return Promise.resolve("undeliverable");
  return new Promise<PluginCapabilityConsentOutcome>((resolve) => {
    const requestId = randomUUID();
    // A renderer that goes away can no longer show or answer the prompt. Before
    // acknowledgement that is a delivery failure; after it, the dialog the user
    // was looking at vanished — neither is a decision they made.
    const cleanup = onWebContentsDestroyed(wc, () => settleConsent(requestId, "undeliverable"));

    const push = () => {
      wc.send(CHANNELS.EVENTS_PUSH, {
        name: "plugin-capability:consent-request",
        payload:
          request.restore !== undefined
            ? {
                requestId,
                pluginId: request.pluginId,
                pluginDisplayName: request.pluginDisplayName,
                restore: request.restore,
                declaredCapabilities: request.declaredCapabilities,
              }
            : {
                requestId,
                pluginId: request.pluginId,
                pluginDisplayName: request.pluginDisplayName,
                capability: request.capability,
                ...(request.site !== undefined ? { site: request.site } : {}),
                ...(request.preset !== undefined ? { preset: request.preset } : {}),
                declaredCapabilities: request.declaredCapabilities,
              },
      });
    };

    // Re-push the same prompt to the same renderer until it acknowledges. This
    // is what carries a prompt across a cold project switch: the app view is
    // registered before React mounts the consent listener, so the first push
    // can land in a renderer that is not listening yet. The renderer keys on
    // `requestId` and re-acknowledges rather than queueing a second dialog.
    const resendTimer = setInterval(() => {
      const pending = pendingConsents.get(requestId);
      if (!pending || pending.acknowledged) return;
      if (wc.isDestroyed()) {
        settleConsent(requestId, "undeliverable");
        return;
      }
      try {
        push();
      } catch {
        settleConsent(requestId, "undeliverable");
      }
    }, PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS);

    // No receipt in time: the prompt is not on screen anywhere, so fail now
    // rather than holding the plugin for the full five-minute decision window.
    const deliveryTimer = setTimeout(() => {
      console.warn(
        `[plugin-capability] No renderer acknowledged the consent prompt for plugin "${request.pluginId}" ${describeRequest(request)} within ${PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS}ms — treating it as undeliverable`
      );
      settleConsent(requestId, "undeliverable");
    }, PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS);

    pendingConsents.set(requestId, {
      resolve,
      webContentsId: wc.id,
      cleanup,
      resendTimer,
      deliveryTimer,
      decisionTimer: null,
      acknowledged: false,
    });
    try {
      push();
    } catch {
      settleConsent(requestId, "undeliverable");
    }
  });
}

/** What a prompt is about, for the logs. */
function describeRequest(request: PluginCapabilityConsentRequest): string {
  return request.restore !== undefined
    ? `offer-back of ${request.restore.length} permission(s)`
    : `capability "${request.capability}"`;
}

/** Install the consent bridge once, lazily — keeps an unused boot path bridge-free. */
function ensureConsentBridge(): void {
  if (consentBridgeInstalled) return;
  consentBridgeInstalled = true;
  getPluginCapabilityConsentService().setConsentBridge(consentBridge);
}

/** Test-only: drop installed-bridge state and fail any pending prompts closed. */
export function _resetCapabilityConsentBridgeForTest(): void {
  for (const requestId of [...pendingConsents.keys()]) {
    settleConsent(requestId, "undeliverable");
  }
  // Detach from the service too, mirroring the disposer. Clearing only the flag
  // would leave the service holding a bridge that a later disposer then skips
  // detaching, because the flag says it was never installed.
  if (consentBridgeInstalled) {
    getPluginCapabilityConsentService().setConsentBridge(null);
  }
  consentBridgeInstalled = false;
}

/**
 * Renderer receipt for a `plugin-capability:consent-request` push (#11708).
 * Proves the prompt reached a renderer that can display it, which the push
 * itself cannot: `send()` into a listener-less document is a silent no-op.
 *
 * Stops the re-push loop and hands the request over to the five-minute decision
 * clock, which deliberately starts here rather than at push time — a prompt
 * that took two seconds to land should still get the full window to answer in.
 * Sender-pinned like the decision reply, and one-shot: duplicate receipts (the
 * renderer re-acknowledges a re-push it already holds) are no-ops rather than
 * re-arming the clock.
 */
export async function handleAcknowledgeConsent(
  ctx: IpcContext,
  input: PluginCapabilityAcknowledgeConsentInput
): Promise<void> {
  const pending = pendingConsents.get(input.requestId);
  if (!pending) return;
  if (ctx.webContentsId !== pending.webContentsId) {
    console.warn(
      `[plugin-capability] Ignoring consent receipt from unexpected sender ${ctx.webContentsId} (expected ${pending.webContentsId}, requestId=${input.requestId})`
    );
    return;
  }
  if (pending.acknowledged) return;
  pending.acknowledged = true;
  if (pending.resendTimer) {
    clearInterval(pending.resendTimer);
    pending.resendTimer = null;
  }
  if (pending.deliveryTimer) {
    clearTimeout(pending.deliveryTimer);
    pending.deliveryTimer = null;
  }
  // Safety net: an abandoned prompt settles itself as "timeout" so the gating
  // promise never hangs and the pending entry is freed (#10841).
  pending.decisionTimer = setTimeout(
    () => settleConsent(input.requestId, "timeout"),
    PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS
  );
}

/**
 * Renderer reply to a `plugin-capability:consent-request` push. The pending
 * consent is dropped (resolving the bridge promise) only when the responding
 * WebContents is the one the prompt was sent to — a sibling window cannot answer
 * another window's prompt.
 *
 * A decision arriving before the receipt is itself proof of delivery, so it
 * settles normally; `settleConsent` disarms the delivery and re-push timers
 * whether or not they were ever superseded.
 */
export async function handleResolveConsent(
  ctx: IpcContext,
  input: PluginCapabilityResolveConsentInput
): Promise<void> {
  const pending = pendingConsents.get(input.requestId);
  if (!pending) return;
  if (ctx.webContentsId !== pending.webContentsId) {
    console.warn(
      `[plugin-capability] Ignoring consent reply from unexpected sender ${ctx.webContentsId} (expected ${pending.webContentsId}, requestId=${input.requestId})`
    );
    return;
  }
  settleConsent(input.requestId, input.decision);
}

function projectTargetingIdentity(pluginId: unknown) {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error("pluginId must be a non-empty string");
  }
  // Always the app-wide scope: a project-bound plugin can never target another
  // project, so there is nothing for a project-scoped switch to grant.
  return { pluginId, capability: "project:dispatch", scopeKey: "global" } as const;
}

/** Read an app-wide plugin's "Allow project targeting" switch (#13119). */
export async function handleGetProjectTargeting(
  input: PluginProjectTargetingQuery
): Promise<boolean> {
  return getPluginCapabilityConsentStore().hasGrant(projectTargetingIdentity(input?.pluginId));
}

/**
 * Flip an app-wide plugin's "Allow project targeting" switch (#13119) and
 * return the persisted state. Off revokes the grant outright; uninstall purges
 * it with the plugin's other grants, so a reinstall starts off.
 */
export async function handleSetProjectTargeting(
  input: PluginProjectTargetingUpdate
): Promise<boolean> {
  const identity = projectTargetingIdentity(input?.pluginId);
  if (typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  const store = getPluginCapabilityConsentStore();
  if (!store.setGrant(identity, input.enabled)) {
    throw new Error("The project targeting setting could not be saved");
  }
  return store.hasGrant(identity);
}

function hostTargetingIdentity(pluginId: unknown) {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error("pluginId must be a non-empty string");
  }
  // Always the app-wide scope: a project plugin can never target a host.
  return { pluginId, capability: "host:dispatch", scopeKey: "global" } as const;
}

/** Read an app-wide plugin's "Allow host targeting" switch (#16767). */
export async function handleGetHostTargeting(input: PluginHostTargetingQuery): Promise<boolean> {
  return getPluginCapabilityConsentStore().hasGrant(hostTargetingIdentity(input?.pluginId));
}

/**
 * Flip an app-wide plugin's "Allow host targeting" switch (#16767) and return
 * the persisted state. One switch covers every host; off revokes the grant
 * outright, and uninstall purges it with the plugin's other grants.
 */
export async function handleSetHostTargeting(input: PluginHostTargetingUpdate): Promise<boolean> {
  const identity = hostTargetingIdentity(input?.pluginId);
  if (typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  const store = getPluginCapabilityConsentStore();
  if (!store.setGrant(identity, input.enabled)) {
    throw new Error("The host targeting setting could not be saved");
  }
  return store.hasGrant(identity);
}

function osNotificationsIdentity(pluginId: unknown) {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error("pluginId must be a non-empty string");
  }
  // The instance id already tells one project's instance of a project plugin
  // from another's, so the app-wide scope is the whole key.
  return { pluginId, capability: "notification:os", scopeKey: "global" } as const;
}

/** Read a plugin's "Allow OS notifications" switch (#13505). */
export async function handleGetOsNotifications(
  input: PluginOsNotificationsQuery
): Promise<boolean> {
  return getPluginCapabilityConsentStore().hasGrant(osNotificationsIdentity(input?.pluginId));
}

/**
 * Flip a plugin's "Allow OS notifications" switch (#13505) and return the
 * persisted state. Uninstall purges it with the plugin's other grants.
 */
export async function handleSetOsNotifications(
  input: PluginOsNotificationsUpdate
): Promise<boolean> {
  const identity = osNotificationsIdentity(input?.pluginId);
  if (typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  const store = getPluginCapabilityConsentStore();
  if (!store.setGrant(identity, input.enabled)) {
    throw new Error("The OS notifications setting could not be saved");
  }
  return store.hasGrant(identity);
}

function worktreeDeleteNotesPluginId(pluginId: unknown): string {
  if (typeof pluginId !== "string" || !isSafePluginInstanceId(pluginId)) {
    throw new Error("pluginId must be a plugin instance id");
  }
  return pluginId;
}

/** Read a plugin's "Show notes when deleting a worktree" switch (#13805). On unless turned off. */
export async function handleGetWorktreeDeleteNotes(
  input: PluginWorktreeDeleteNotesQuery
): Promise<boolean> {
  return !isWorktreeDeleteNotesMuted(worktreeDeleteNotesPluginId(input?.pluginId));
}

/** Flip a plugin's "Show notes when deleting a worktree" switch (#13805) and return it as stored. */
export async function handleSetWorktreeDeleteNotes(
  input: PluginWorktreeDeleteNotesUpdate
): Promise<boolean> {
  const pluginId = worktreeDeleteNotesPluginId(input?.pluginId);
  if (typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  return setWorktreeDeleteNotesEnabled(pluginId, input.enabled);
}

function panelAttentionIdentity(pluginId: unknown) {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error("pluginId must be a non-empty string");
  }
  // Instance-keyed like OS notifications: each project's instance of a project
  // plugin is switched on separately.
  return { pluginId, capability: PLUGIN_PANEL_ATTENTION_GRANT, scopeKey: "global" } as const;
}

/** Read a plugin's "Show in attention views" switch (#13821). */
export async function handleGetPanelAttention(input: PluginPanelAttentionQuery): Promise<boolean> {
  return getPluginCapabilityConsentStore().hasGrant(panelAttentionIdentity(input?.pluginId));
}

/**
 * Every plugin instance with "Show in attention views" on (#13821). The
 * attention views join reports against this set, so they never read the
 * switch one plugin at a time.
 */
export async function handleListPanelAttention(): Promise<string[]> {
  return getPluginCapabilityConsentStore()
    .list()
    .filter(
      (record) => record.capability === PLUGIN_PANEL_ATTENTION_GRANT && record.scopeKey === "global"
    )
    .map((record) => record.pluginId);
}

/**
 * Flip a plugin's "Show in attention views" switch (#13821) and return the
 * persisted state. Every view re-reads the granted set on a provenance change,
 * so the flip is announced as one — after a failed write too, since a failed
 * "off" is still revoked in memory and the rows must go now.
 */
export async function handleSetPanelAttention(input: PluginPanelAttentionUpdate): Promise<boolean> {
  const identity = panelAttentionIdentity(input?.pluginId);
  if (typeof input.enabled !== "boolean") {
    throw new Error("enabled must be a boolean");
  }
  const store = getPluginCapabilityConsentStore();
  const saved = store.setGrant(identity, input.enabled);
  broadcastToRenderer(CHANNELS.EVENTS_PUSH, { name: "plugin:provenance-changed", payload: {} });
  if (!saved) {
    throw new Error("The attention views setting could not be saved");
  }
  return store.hasGrant(identity);
}

const PRESET_SOURCES: ReadonlySet<string> = new Set([
  "custom",
  "project",
  "ccr",
  "registry",
  "plugin",
]);

function presetGrantPluginId(pluginId: unknown): string {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new Error("pluginId must be a non-empty string");
  }
  return pluginId;
}

/** The presets a plugin may launch agents on, one entry per grant (#16324). */
export async function handleListPresetGrants(
  input: PluginPresetGrantsQuery
): Promise<PluginPresetGrantEntry[]> {
  return getPluginCapabilityConsentService().listPresetGrants(presetGrantPluginId(input?.pluginId));
}

/**
 * Withdraw one preset grant (#16324). Only ever takes a grant away, so the
 * renderer naming it is enough; the next launch on that preset asks again.
 */
export async function handleRevokePresetGrant(input: PluginPresetGrantRevoke): Promise<void> {
  const pluginId = presetGrantPluginId(input?.pluginId);
  const { agentId, presetId, source, scopeKey } = input;
  if (
    typeof agentId !== "string" ||
    typeof presetId !== "string" ||
    typeof source !== "string" ||
    !PRESET_SOURCES.has(source) ||
    typeof scopeKey !== "string" ||
    scopeKey === ""
  ) {
    throw new Error("A preset grant is named by its agent, preset, source and scope");
  }
  if (
    !getPluginCapabilityConsentService().revokePresetGrant(
      pluginId,
      { agentId, presetId, source },
      scopeKey
    )
  ) {
    throw new Error("The preset permission could not be removed");
  }
}

export const pluginCapabilityNamespace = defineIpcNamespace({
  name: "pluginCapability",
  ops: {
    resolveConsent: op(PLUGIN_CAPABILITY_METHOD_CHANNELS.resolveConsent, handleResolveConsent, {
      withContext: true,
    }),
    acknowledgeConsent: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.acknowledgeConsent,
      handleAcknowledgeConsent,
      { withContext: true }
    ),
    getProjectTargeting: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.getProjectTargeting,
      handleGetProjectTargeting
    ),
    setProjectTargeting: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.setProjectTargeting,
      handleSetProjectTargeting
    ),
    getHostTargeting: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.getHostTargeting,
      handleGetHostTargeting
    ),
    setHostTargeting: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.setHostTargeting,
      handleSetHostTargeting
    ),
    getOsNotifications: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.getOsNotifications,
      handleGetOsNotifications
    ),
    setOsNotifications: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.setOsNotifications,
      handleSetOsNotifications
    ),
    getWorktreeDeleteNotes: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.getWorktreeDeleteNotes,
      handleGetWorktreeDeleteNotes
    ),
    setWorktreeDeleteNotes: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.setWorktreeDeleteNotes,
      handleSetWorktreeDeleteNotes
    ),
    getPanelAttention: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.getPanelAttention,
      handleGetPanelAttention
    ),
    setPanelAttention: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.setPanelAttention,
      handleSetPanelAttention
    ),
    listPanelAttention: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.listPanelAttention,
      handleListPanelAttention
    ),
    listPresetGrants: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.listPresetGrants,
      handleListPresetGrants
    ),
    revokePresetGrant: op(
      PLUGIN_CAPABILITY_METHOD_CHANNELS.revokePresetGrant,
      handleRevokePresetGrant
    ),
  },
});

export function registerPluginCapabilityHandlers(): () => void {
  ensureConsentBridge();
  const unregister = pluginCapabilityNamespace.register();
  return () => {
    unregister();
    // Tear down the consent bridge so a re-registration reinstalls cleanly and
    // no stale prompt resolves against a torn-down renderer. Pending prompts
    // fail closed rather than being left dangling — as "undeliverable", since
    // the surface was pulled out from under them and no user ever answered.
    if (consentBridgeInstalled) {
      getPluginCapabilityConsentService().setConsentBridge(null);
      consentBridgeInstalled = false;
    }
    for (const requestId of [...pendingConsents.keys()]) {
      settleConsent(requestId, "undeliverable");
    }
  };
}
