import { webContents as electronWebContents } from "electron";
import { randomUUID } from "node:crypto";
import type { WindowRegistry } from "../../window/WindowRegistry.js";
import { isRemoteEndpointHandle, type ClientEndpoint } from "../../ipc/endpoint.js";
import { getEndpointRegistry } from "../../ipc/endpointRegistry.js";
import type { IpcContext } from "../../ipc/types.js";
import { onWithContext } from "../../ipc/utils.js";
import {
  MCP_DISPATCH_ACTION_METHOD,
  MCP_GET_MANIFEST_METHOD,
  isMcpHostRoutingEnabled,
  resolveMcpDriveTarget,
} from "./driveTarget.js";
import { relayWriteStanding } from "./relayWriteRule.js";
import {
  describeViewlessWorkspace,
  hasViewlessImplementation,
  runViewlessAction,
  type ViewlessApprovalAsk,
} from "../viewless/index.js";
import {
  hostStartedTerminals,
  noteHeldByView,
  type HostStartedTerminal,
} from "../viewless/hostStartedTerminals.js";
import { getProjectViewManager } from "../../window/windowRef.js";
import { getRemoteService } from "../../remote/runtime.js";
import {
  LOCAL_HOST_ID,
  isLocalHostId,
  parseHostScopedKey,
} from "../../../shared/types/remoteHosts.js";
import { ASSISTANT_PRESET_MOVE_DELEGATE } from "../../../shared/config/assistantConfirmationDelegation.js";
import {
  getProjectForWebContents,
  getWebContentsForProject,
  getWindowForWebContents,
} from "../../window/webContentsRegistry.js";
import { thawThenSend } from "../../utils/thawThenSend.js";
import type { WorkspaceViewLeaseRegistry } from "./workspaceViewLease.js";
import type { RoutedViewWorktreePort } from "./worktreeViewPort.js";
import type {
  ActionContext,
  ActionDispatchResult,
  ActionManifestEntry,
} from "../../../shared/types/actions.js";
import type {
  McpBearerIdentity,
  McpDispatchAuthorization,
  McpDispatchHoldPhase,
  McpDispatchHoldResult,
  McpSessionOrigin,
} from "../../../shared/types/ipc/mcpServer.js";
import { CHANNELS } from "../../ipc/channels.js";
import { maskTerminalInOtherProject } from "../../../shared/utils/terminalInOtherProject.js";
import {
  matchesTerminalLocationFilter,
  type TerminalLocationFilter,
} from "../../../shared/utils/terminalLocationFilter.js";
import type {
  PendingRequest,
  DispatchHold,
  DispatchEnvelope,
  DispatchedWorkspaceRef,
  McpWorkspaceBinding,
  WorkspaceDispatchOptions,
} from "./shared.js";
import {
  CONFIRMATION_TIMEOUT_CODE,
  DISPATCH_NOT_SENT_CODE,
  MCP_MANIFEST_REQUEST_TIMEOUT_MS,
  MCP_DISPATCH_TIMEOUT_MS,
} from "./shared.js";
import {
  MCP_CONFIRM_DECISION_MS,
  MCP_CONFIRM_HOLD_GRACE_MS,
  MCP_CONFIRM_QUEUE_HOLD_MS,
  MCP_REMOTE_CONFIRM_MARGIN_MS,
  MCP_REMOTE_DISPATCH_TIMEOUT_MS,
} from "../../../shared/config/mcpConfirmWindow.js";

/**
 * Base for every "this session's routing target can't be reached" failure, so
 * the one `instanceof` check in `sessionServer` covers both the WebContents-pin
 * and workspace-binding routes (#11789). All of them surface to the client as
 * `SESSION_BINDING_GONE`: the session is bound to a target it cannot reach, and
 * dispatching anywhere else is exactly the retargeting these bindings exist to
 * prevent.
 */
export class McpRouteBindingError extends Error {
  readonly code = "SESSION_BINDING_GONE";
  /**
   * Whether the identical call, with the identical arguments, could succeed
   * later (#12082).
   *
   * Carried on the instance rather than derived from `code`, because both
   * subclasses report the same code and disagree about the answer. A conductor
   * reads this to decide between "wait and try again" and "give up" — and
   * getting it wrong in the recoverable direction is the same bug this issue
   * fixes, one layer down.
   */
  readonly retriable: boolean = false;
}

export class SessionBindingError extends McpRouteBindingError {
  readonly webContentsId: number;

  constructor(webContentsId: number) {
    super(
      `MCP pinned view ${webContentsId} no longer available — the renderer session this MCP session was bound to has been destroyed. Do not retry.`
    );
    this.name = "SessionBindingError";
    this.webContentsId = webContentsId;
  }
}

/**
 * Thrown when a workspace-bound external session (#11789) cannot resolve its
 * workspace to exactly one live view.
 *
 * `not-found` is recoverable in principle — the binding is to a stable workspace
 * id, so a later call succeeds once that workspace has a live view again — but
 * the *current* call fails closed rather than falling back to another window.
 * `ambiguous` means the same workspace is open in more than one view, so "the"
 * target is undefined; guessing would reintroduce the retargeting this binding
 * removes.
 */
export class WorkspaceBindingError extends McpRouteBindingError {
  readonly workspaceId: string;
  readonly reason: "not-found" | "ambiguous";
  /**
   * Always retriable, for both reasons (#12082). The binding is to a stable
   * workspace id that outlives any view, so opening the workspace — or closing
   * the duplicate — makes the very same call route, with nothing changed on the
   * caller's side. That is the definition this flag carries, and it is why
   * `SessionBindingError` answers the opposite: a destroyed pinned WebContents
   * is the session's identity, not a route it can re-resolve.
   */
  readonly retriable = true;

  constructor(workspaceId: string, reason: "not-found" | "ambiguous") {
    super(
      reason === "not-found"
        ? `No live Daintree view is open for workspace ${workspaceId}, which this MCP session is bound to. The call was not routed anywhere else. Reopen that workspace and retry.`
        : `Workspace ${workspaceId} is open in more than one Daintree view, so this MCP session's bound target is ambiguous. The call was not routed anywhere. Close the duplicate view and retry.`
    );
    this.name = "WorkspaceBindingError";
    this.workspaceId = workspaceId;
    this.reason = reason;
  }
}

/**
 * A workspace-bound dispatch found no frontend attached to its workspace — no
 * local view, no remote driver — and the action has no host-side form that
 * could run without one.
 *
 * A `WorkspaceBindingError` with reason `not-found`, because that is exactly
 * what it is to every caller that already handles one: retriable, never routed
 * elsewhere, answered from the base surface at discovery. The tool result is
 * where it differs, reporting `NO_FRONTEND_ATTACHED` so a caller can tell "ask
 * for something the host can do alone" from a route it lost. The message is
 * read by assistants, so it says what runs instead, never what a person should
 * open (#14122).
 */
export class NoFrontendAttachedError extends WorkspaceBindingError {
  readonly frontendCode = "NO_FRONTEND_ATTACHED";
  /** The action that could not run, or undefined when a manifest was asked for. */
  readonly actionId: string | undefined;

  constructor(workspaceId: string, actionId?: string) {
    super(workspaceId, "not-found");
    this.name = "NoFrontendAttachedError";
    this.actionId = actionId;
    this.message =
      actionId === undefined
        ? `No Daintree frontend is attached to workspace ${workspaceId}, so it has no live action surface.`
        : `No Daintree frontend is attached to workspace ${workspaceId}, and '${actionId}' has ` +
          `no form the host runs on its own, so it was not run. Tools the host runs itself, ` +
          `such as launching agents and driving terminals, can still run here.`;
  }
}

/**
 * A status entry for a terminal the answering surface doesn't hold, as the
 * renderer ("Terminal not found") and the pty-host ("Terminal not found or
 * status unavailable") both word it. Any other error is about a terminal it
 * does hold.
 */
function isNotFoundEntry(row: { error?: unknown }): boolean {
  return typeof row.error === "string" && row.error.startsWith("Terminal not found");
}

/**
 * Whether a pane no view holds belongs in a list or fleet read with these
 * filters, by where its spawn placed it: the view's own default leaves the
 * trash and the background out.
 */
function matchesFilters(terminal: HostStartedTerminal, filters: Record<string, unknown>): boolean {
  if (typeof filters.terminalId === "string" && filters.terminalId !== terminal.id) return false;
  if (typeof filters.worktreeId === "string" && filters.worktreeId !== terminal.worktreeId) {
    return false;
  }
  const location =
    typeof filters.location === "string" ? (filters.location as TerminalLocationFilter) : undefined;
  return matchesTerminalLocationFilter(terminal.location, location);
}

/**
 * The workspace has a driver, but it cannot be reached right now: its link
 * dropped or its view went, and the drive lease is holding its place for it,
 * or the lease itself could not be read. Retriable — the holder can come back,
 * or the reservation runs out — and never answered by routing to another
 * renderer or running the call in main, which would act for someone who is
 * not driving.
 */
export class DriveHolderUnavailableError extends McpRouteBindingError {
  readonly workspaceId: string;
  readonly retriable = true;

  constructor(workspaceId: string) {
    super(
      `Workspace ${workspaceId} is driven from a Daintree window that is not reachable right now. ` +
        `The call was not routed anywhere else. Retry shortly.`
    );
    this.name = "DriveHolderUnavailableError";
    this.workspaceId = workspaceId;
  }
}

/**
 * A dispatch its deadline refused before it was sent (#18468): nothing ran in
 * any view. The message keeps the wording callers already match on.
 */
export class DispatchNotSentError extends Error {
  readonly code = DISPATCH_NOT_SENT_CODE;

  constructor(message: string) {
    super(message);
    this.name = "DispatchNotSentError";
  }
}

/**
 * A call one of another machine's assistants relayed here (#13493) would
 * change a workspace its Shell does not drive: someone else's window holds
 * the drive lease, or no window of that Shell's shows it and the host has no
 * form of the action it can run itself. Never retried elsewhere, and never
 * run by main, which would act for whoever drives.
 *
 * `stopped` is a call the host was running itself while nobody drove the
 * project (#13501), stopped by a view that took the lease after part of it
 * had already run. `withoutView` is the same refusal for this host's own
 * assistant running with no view (#13511), which has no Shell to send the
 * person to. `local` is one of this machine's own assistants reaching another
 * of its projects (#14024), stopped by a window it can't act through.
 *
 * `hostWindow` is a holder that is one of the host's own windows rather than
 * another machine's (#18355). Its name is the host's hostname, which would
 * read as someone at the host taking control, so the refusal says what holds
 * the project instead.
 */
export class RelayDrivenElsewhereError extends Error {
  readonly code = "DRIVEN_ELSEWHERE";
  readonly workspaceId: string;
  readonly holderName: string | null;

  constructor(
    workspaceId: string,
    holderName: string | null,
    options?: {
      stopped?: boolean;
      withoutView?: boolean;
      local?: boolean;
      pluginAction?: boolean;
      hostWindow?: boolean;
    }
  ) {
    const holder = holderName ?? "Another window";
    const hostWindow = options?.hostWindow === true && options.local !== true;
    super(
      hostWindow && options?.pluginAction !== true
        ? options?.withoutView === true
          ? options.stopped === true
            ? `A window on this machine took control of this project, so this call stopped before changing anything more. Part of it may already have run. Your calls go through that window once it takes this assistant over.`
            : `A window on this machine has control of this project, so this call can't change it. Nothing was run. Your calls go through that window once it takes this assistant over.`
          : options?.stopped === true
            ? `A window on the host itself took control of this project, so this call stopped before changing anything more. Part of it may already have run. The person can take control back in a window on this Shell.`
            : `A window on the host itself has control of this project, not this Shell, so this call can't change it. Nothing was run. The person can open the project on the host in a window on this Shell and take control there.`
        : options?.pluginAction === true
          ? `${holder} has control of this project, so this plugin action can't run: its dialog is answered in a window on the host. Nothing was run. The person can take control back in a window there.`
          : options?.local === true
            ? options.stopped === true
              ? `${holder} took control of this project, so this call stopped before changing anything more. Part of it may already have run. The person can take it back in a window here.`
              : `${holder} has control of this project, so this call can't change it. Nothing was run. The person can take it back in a window here.`
            : options?.withoutView === true
              ? options.stopped === true
                ? `${holder} took control of this project, so this call stopped before changing anything more. Part of it may already have run. Your calls go through their window once it takes this assistant over.`
                : holderName !== null
                  ? `${holderName} has control of this project, so this call can't change it. Nothing was run. Your calls go through their window once it takes this assistant over.`
                  : `This assistant isn't attached to a window of this project, and with Host mode off it can only change the project through one. Nothing was run. Open the project in one window here, which takes this assistant over, and retry once it has.`
              : options?.stopped === true
                ? `${holder} took control of this project on the host, so this call stopped before changing anything more. Part of it may already have run. The person can take control in a window on this Shell.`
                : holderName !== null
                  ? `${holderName} has control of this project on the host, so this call can't change it. Nothing was run. The person can take control in a window on this Shell.`
                  : `No window on this Shell has control of this project on the host, so this call can't change it. Nothing was run. The person can open the project on the host in a window here.`
    );
    this.name = "RelayDrivenElsewhereError";
    this.workspaceId = workspaceId;
    this.holderName = holderName;
  }
}

// Thrown when an unpinned dispatch can't reach any live renderer to route a
// tool call through. For confirm-gated tools this is the "no confirmation
// channel reachable" case: a headless conductor with no Daintree window open
// has nowhere to surface the native ConfirmDialog. The caller reclassifies it
// to CONFIRMATION_REQUIRED for confirm-gated tools (#10640) so the assistant
// learns it needs human approval it can't currently obtain, rather than seeing
// an opaque, retriable EXECUTION_ERROR.
export class RendererBridgeUnavailableError extends Error {
  constructor() {
    super("MCP renderer bridge unavailable");
    this.name = "RendererBridgeUnavailableError";
  }
}

/**
 * Thrown when an unbound session finds only windows on a remote host. This
 * machine's MCP server drives this machine's projects: a host's project runs
 * under that host's own MCP tier and audit, so nothing is routed there.
 */
export class RemoteHostWindowOnlyError extends Error {
  readonly hostId: string;

  constructor(hostId: string, hostName: string) {
    super(
      `The Daintree window in focus shows a project on ${hostName}, and this machine's MCP server ` +
        `only drives projects on this machine. Open a project on this machine, or connect to ` +
        `${hostName}'s own MCP server to work there. The call was not run.`
    );
    this.name = "RemoteHostWindowOnlyError";
    this.hostId = hostId;
  }
}

/**
 * Which binding a bridge operation is routed by, or `undefined` for the
 * unpinned focused-window path (#11790).
 *
 * A routed operation targets a view the user is not looking at, which is what
 * makes it different in three ways at once, all handled off this one value:
 *
 * 1. The target may be CDP-frozen by the efficiency profile, so it must be
 *    thawed before the dispatch IPC — a frozen renderer cannot run JS and the
 *    message would sit in Mojo until the bridge deadline fired.
 * 2. It must hold an eviction lease while the request is outstanding, or a
 *    memory-pressure pass can destroy the very view being awaited.
 * 3. Losing the target is a *binding* failure (`SESSION_BINDING_GONE`), not a
 *    generic retriable execution error — the same classification the resolver
 *    already applies when the target is gone before the send.
 *
 * The unpinned path opts out of all three: it resolves the active view, which
 * is never frozen and never an eviction candidate, so thawing it would spend a
 * CDP round trip per tool call for nothing.
 */
type BridgeRoute =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "pinned"; webContentsId: number };

/**
 * The error a routed operation should fail with when its target dies while the
 * request is in flight. Mirrors what the resolver throws when the target is
 * already gone, so "destroyed just before" and "destroyed just after" report
 * the same thing instead of the second one degrading to `EXECUTION_ERROR`.
 */
function routeLostError(route: BridgeRoute): McpRouteBindingError {
  return route.kind === "workspace"
    ? new WorkspaceBindingError(route.workspaceId, "not-found")
    : new SessionBindingError(route.webContentsId);
}

/**
 * What a call still waiting on the person resolves with when main's hold on it
 * runs out (#14989). Normally the view answers first; this is for a view that
 * went quiet, or a prompt that never reached the screen.
 */
function confirmationExpiredResult(phase: "queued" | "shown"): ActionDispatchResult {
  return {
    ok: false,
    error: {
      code: CONFIRMATION_TIMEOUT_CODE,
      message:
        phase === "queued"
          ? "Confirmation timed out before it reached the screen, behind other requests or in a hidden view. Nothing was declined, and nothing ran."
          : "Confirmation timed out before the user responded. Nothing ran.",
    },
  };
}

const HOLD_PHASE_ORDER: Record<DispatchHold["phase"], number> = {
  dispatched: 0,
  queued: 1,
  shown: 2,
  approved: 3,
};

/** Names the unreachable target in a deadline message, so a timeout says which view went quiet. */
function routeTimeoutSuffix(route: BridgeRoute | undefined, timeoutMs: number): string {
  if (!route) return "";
  const target =
    route.kind === "workspace"
      ? `workspace ${route.workspaceId}`
      : `pinned view ${route.webContentsId}`;
  return ` — the view bound to ${target} did not answer within ${Math.round(timeoutMs / 1000)}s`;
}

/**
 * The dispatch request a renderer answers, less the correlation id: the local
 * IPC send adds a `requestId`, while a remote driver's endpoint correlates the
 * request itself.
 */
function buildDispatchPayload(
  actionId: string,
  args: unknown,
  confirmed: boolean,
  sessionOrigin: McpSessionOrigin,
  contextOverride?: ActionContext,
  callerInfo?: McpBearerIdentity,
  approval?: Pick<
    WorkspaceDispatchOptions,
    | "offerSessionApproval"
    | "approvalOnly"
    | "approvalReason"
    | "authorization"
    | "hostPreview"
    | "confirmationCondition"
    | "inputPrincipal"
  >
) {
  return {
    actionId,
    args,
    confirmed,
    // Only help/assistant-pinned and agent-pane dispatch pass a
    // contextOverride; the external/api-key paths leave this undefined so the
    // renderer keeps its live context (#8317, #12486).
    context: contextOverride,
    // Display-only requesting-bearer identity for the confirm dialog (#9157).
    // Only the unpinned external path supplies it; absent for pinned
    // help-session dispatch so the dialog stays provenance-free.
    callerInfo,
    // How the dispatching session authenticated (#11808), so the renderer can
    // stamp a spawn it creates as assistant-launched rather than lumping every
    // MCP-borne spawn under one origin. Always present: main resolves it, the
    // caller never sends it.
    sessionOrigin,
    // Agent-pane approval controls (#12692). Main decides both; the renderer
    // only honours them.
    ...(approval?.offerSessionApproval ? { offerSessionApproval: true } : {}),
    ...(approval?.approvalOnly ? { approvalOnly: true } : {}),
    ...(approval?.approvalOnly && approval.approvalReason
      ? { approvalReason: approval.approvalReason }
      : {}),
    // Another machine's own preview of a call it runs itself (#13501); only
    // ever shown, and only beside a question that dispatches nothing.
    ...(approval?.approvalOnly && approval.hostPreview
      ? { hostPreview: approval.hostPreview }
      : {}),
    // Why a `confirmed` dispatch needs no dialog (#12874). Main decides; the
    // renderer reads it only to tell the skip preference, which also waives
    // the typed-name gate, from a native grant, which does not.
    ...(confirmed && approval?.authorization ? { authorization: approval.authorization } : {}),
    // When an unconfirmed dispatch may run unasked (#17917). Main decides; the
    // view only settles whether the pane meets it.
    ...(offersConfirmationCondition(confirmed, approval)
      ? { confirmationCondition: approval!.confirmationCondition }
      : {}),
    // The session's opaque name, for who a terminal's input is reported as
    // (#18528). Attribution only: it grants nothing.
    ...(approval?.inputPrincipal !== undefined ? { inputPrincipal: approval.inputPrincipal } : {}),
  };
}

/** Whether a dispatch carries its condition: only an unconfirmed one that may run. */
function offersConfirmationCondition(
  confirmed: boolean,
  approval: Pick<WorkspaceDispatchOptions, "approvalOnly" | "confirmationCondition"> | undefined
): boolean {
  return !confirmed && approval?.confirmationCondition !== undefined && !approval.approvalOnly;
}

/** Whether a rejection means the endpoint went away before it answered. */
function isEndpointGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "HOST_DISCONNECTED" || code === "STALE_GENERATION";
}

export function createRendererBridge(
  pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>,
  pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>,
  getRegistry: () => WindowRegistry | null,
  /**
   * Eviction leases for routed operations (#11790). Optional so a bridge built
   * without one (tests, older construction paths) simply takes no leases —
   * views then stay ordinary eviction candidates, the pre-#11790 behavior.
   */
  viewLeases?: WorkspaceViewLeaseRegistry,
  /**
   * Restores a cached view's worktree port for routed dispatch (#13348).
   * Optional for the same reason as `viewLeases`: without it a routed dispatch
   * reaches the view with whatever port it has, the pre-#13348 behavior. Used
   * only alongside `viewLeases`, whose count is what says a cached view is idle
   * again — without it there is no safe moment to close a restored port.
   */
  worktreePort?: RoutedViewWorktreePort
) {
  const routedWorktreePort = viewLeases ? worktreePort : undefined;
  let cachedManifest: ActionManifestEntry[] | null = null;

  // Per-WebContents manifest cache for pinned help sessions (#9887). The shared
  // `cachedManifest` is bypassed for pinned routing (#7002) so window A's
  // manifest can never be served to a session pinned to window B — but with no
  // replacement, every CallTool dispatch re-fetched the full ~287-entry
  // manifest over IPC (lookupManifestEntry in sessionServer.ts). These per-id
  // maps restore a cache while keeping the cross-window isolation: each entry
  // is keyed strictly by `webContentsId`, so a pinned session only ever reads
  // its own window's manifest. The manifest is the full, tier-independent
  // action list (tier filtering happens server-side), so it stays valid for the
  // view's lifetime — invalidation is by WebContents teardown and server
  // stop/restart only, not by tier elevation/decay.
  const perWebContentsCache = new Map<number, ActionManifestEntry[]>();
  // In-flight fetches, for singleflight coalescing of concurrent callers. This
  // is read-only for freshness: callers never short-circuit on the resolved
  // `perWebContentsCache`, only on a live in-flight promise, so a pinned
  // `tools/list` always reflects runtime action-set changes (plugin
  // enable/disable) exactly as the unpinned shared path does. Each entry pairs
  // the coalesced promise with a stable identity `token`; the resurrection
  // guard compares tokens (not the promise itself) so it never reads a
  // not-yet-assigned `const` and stays correct even if a fetch were to resolve
  // synchronously.
  const perWebContentsInflight = new Map<
    number,
    { token: object; promise: Promise<ActionManifestEntry[]> }
  >();
  // WebContents ids that already have a teardown-eviction listener wired, so we
  // never double-register one across repeated fetches or a server restart.
  const perWebContentsEvictionWired = new Set<number>();
  // In-flight unpinned fetches by target WebContents id, for coalescing.
  const unpinnedInflight = new Map<
    number,
    { promise: Promise<ActionManifestEntry[]>; extendDeadline: () => void }
  >();
  // A remote driving view's manifest, keyed by endpoint and project: the same warm cache
  // the per-WebContents map gives a local view, so a bound session driven from
  // another machine does not pay a link round trip for every call's lookup.
  const remoteManifestCache = new Map<string, ActionManifestEntry[]>();
  const remoteManifestEvictionWired = new Set<string>();

  // One-shot latch so a persistently broken workspace lookup can't flood the
  // log on every dispatch (#11536).
  let warnedWorkspaceResolveFailure = false;

  // One `destroyed` listener per WebContents, fanned out to every request still
  // waiting on it. A listener per request tripped Node's MaxListeners warning as
  // soon as a workflow had more than ten calls in flight to one view (parallel
  // waits and notices); raising the limit would only move that threshold.
  const destroyedWatchers = new Map<
    number,
    { callbacks: Set<() => void>; listener: () => void; webContents: Electron.WebContents }
  >();

  /**
   * Runs `callback` if `webContents` is destroyed; the returned function
   * unwatches. The shared listener is removed with its last watcher, so a view
   * with nothing in flight carries none.
   */
  function watchDestroyed(webContents: Electron.WebContents, callback: () => void): () => void {
    const id = webContents.id;
    let watcher = destroyedWatchers.get(id);
    if (!watcher || watcher.webContents !== webContents) {
      const callbacks = new Set<() => void>();
      const listener = () => {
        if (destroyedWatchers.get(id)?.listener === listener) destroyedWatchers.delete(id);
        for (const cb of [...callbacks]) cb();
      };
      watcher = { callbacks, listener, webContents };
      destroyedWatchers.set(id, watcher);
      webContents.once("destroyed", listener);
    }
    const current = watcher;
    current.callbacks.add(callback);
    return () => {
      if (!current.callbacks.delete(callback) || current.callbacks.size > 0) return;
      if (destroyedWatchers.get(id) === current) destroyedWatchers.delete(id);
      try {
        current.webContents.removeListener("destroyed", current.listener);
      } catch {
        // best-effort cleanup; webContents may already be gone
      }
    };
  }

  /**
   * The host a view's calls go to, or null for a view on this machine. A
   * project view's host is in its key, which outlives Remote Hosts stopping at
   * quit; a view with no project follows its window.
   */
  function remoteHostOf(webContents: Electron.WebContents): string | null {
    const key = getProjectForWebContents(webContents.id);
    const hostId =
      key !== null
        ? parseHostScopedKey(key).hostId
        : getRemoteService("windowHosts")?.viewHost(webContents.id);
    return hostId === undefined || isLocalHostId(hostId) ? null : hostId;
  }

  /**
   * The view an unbound session acts on: the most recently focused window's
   * active view on this machine. A window on a remote host is passed over, so
   * the session moves to a local window rather than reaching the host's
   * project; with only remote windows open, the error names the host.
   */
  function getActiveProjectWebContents(): Electron.WebContents {
    let remoteHostId: string | null = null;
    for (const webContents of activeViewCandidates()) {
      if (webContents.isDestroyed()) continue;
      const hostId = remoteHostOf(webContents);
      if (hostId === null) return webContents;
      remoteHostId ??= hostId;
    }
    if (remoteHostId !== null) {
      const hostName = getRemoteService("windowHosts")?.hostName?.(remoteHostId) ?? remoteHostId;
      throw new RemoteHostWindowOnlyError(remoteHostId, hostName);
    }
    throw new RendererBridgeUnavailableError();
  }

  /**
   * Each window's active view, most-recently-focused first, not registration
   * order (#11536). With `all()` an unpinned external/api-key client drove
   * whichever window happened to register first, regardless of what the user
   * was looking at. `focusOrder()` keeps never-focused windows (appended in
   * registration order) and falls back to registration order before the first
   * focus event, so single-window and cold-start behaviour is unchanged — only
   * the multi-window pick moves to the focused window. The module-singleton
   * manager's active view comes last.
   *
   * The window Electron reports focused right now goes ahead of the history
   * (#13667): the history is only as current as the last focus event, and a
   * call landing just after a dialog closed in the focused window could reach
   * a window the user never moved to. Read per window rather than through
   * `getFocusedWindow()`, so a focused DevTools window simply matches nothing.
   */
  function* activeViewCandidates(): Generator<Electron.WebContents> {
    const registry = getRegistry();
    if (registry) {
      const focusOrder = registry.focusOrder();
      const focused = focusOrder.find(
        (ctx) =>
          !ctx.browserWindow.isDestroyed() &&
          typeof ctx.browserWindow.isFocused === "function" &&
          ctx.browserWindow.isFocused()
      );
      const ordered = focused
        ? [focused, ...focusOrder.filter((ctx) => ctx !== focused)]
        : focusOrder;
      for (const ctx of ordered) {
        if (ctx.browserWindow.isDestroyed()) continue;
        const webContents = ctx.services.projectViewManager?.getActiveView()?.webContents;
        if (webContents) yield webContents;
      }
    }
    const fallback = getProjectViewManager()?.getActiveView()?.webContents;
    if (fallback) yield fallback;
  }

  /**
   * Resolves a renderer WebContents by id, throwing if the view is missing or
   * destroyed. Used by per-session pinned dispatch (#7002) so an MCP tool
   * call from window A's assistant fails closed rather than silently routing
   * to window B when window A's view has been torn down.
   */
  function getPinnedWebContents(id: number): Electron.WebContents {
    const wc = electronWebContents.fromId(id);
    if (!wc || wc.isDestroyed()) {
      throw new SessionBindingError(id);
    }
    return wc;
  }

  /**
   * Resolve a workspace-bound session's target renderer (#11789).
   *
   * Re-resolved for every operation rather than pinned once at handshake,
   * because a WebContents id is only stable for the life of one view: a warm
   * project switch reuses the same view, but LRU eviction destroys it and a
   * later cold start registers a *new* id under the same workspace id
   * (`ProjectViewSwitchController`). Caching the handshake id would leave the
   * session permanently `SESSION_BINDING_GONE` even after its workspace came
   * back; the workspace id is the identity that survives.
   *
   * Deliberately side-effect free — `getWebContentsForProject` is a registry
   * read that includes cached/frozen views without attaching, thawing,
   * activating, focusing, or switching anything. Binding a background workspace
   * must never disturb what the user is looking at.
   *
   * Exactly one match, or nothing: zero and many both fail closed. There is no
   * "pick the first" branch, because that is the focus-order guessing this
   * whole binding replaces. Dispatching into a *frozen* view is #11790; this
   * resolver is correct whenever the bound view is live.
   *
   * The one exception is a named preference, not a guess: an agent pane's
   * binding carries the view that launched it (#12486), which wins while it is
   * still one of the workspace's live views. Once that view is gone the
   * preference simply stops matching, and the rules above decide.
   */
  function getWorkspaceWebContents(
    workspaceId: string,
    preferredWebContentsId?: number
  ): Electron.WebContents {
    const matches = getWebContentsForProject(workspaceId).filter((wc) => !wc.isDestroyed());
    if (preferredWebContentsId !== undefined) {
      const preferred = matches.find((wc) => wc.id === preferredWebContentsId);
      if (preferred) return preferred;
    }
    if (matches.length === 0) throw new WorkspaceBindingError(workspaceId, "not-found");
    if (matches.length > 1) throw new WorkspaceBindingError(workspaceId, "ambiguous");
    return matches[0];
  }

  /**
   * Resolve the view a reveal should run in (#12315).
   *
   * The window that already holds a view for the destination workspace, at
   * whichever project that window currently shows. Not the focused window, and
   * not the destination's own view — both are wrong, in different ways.
   *
   * Not the destination's own view, because a reveal is a switch, and only the
   * view being REPLACED can snapshot its drafts and layout on the way out.
   * Asking the destination to switch to itself detaches the visible view with
   * nothing to persist it, and caching fires no `visibilitychange` for a child
   * view to catch it later.
   *
   * Not simply the focused window, because switching THAT window to the
   * destination opens the workspace a second time while the original view
   * survives elsewhere — and a workspace open in two views is `ambiguous` to
   * `getWorkspaceWebContents`, so the reveal would break every later call the
   * revealing session makes, its own binding included.
   *
   * Falls back to the active view when the workspace has no view anywhere: a
   * workspace nothing holds cannot be duplicated, and the switch cold-starts it
   * for whoever is asking.
   *
   * An agent pane's launch view is tried first when it is one of the holders
   * (#12486): the pane's dispatches land there, so that is the view whose panel
   * store holds the runs it created.
   */
  function resolveRevealTarget(
    workspaceId: string | undefined,
    preferredWebContentsId?: number
  ): Electron.WebContents {
    if (workspaceId !== undefined) {
      const holders = getWebContentsForProject(workspaceId).filter((wc) => !wc.isDestroyed());
      const preferred = holders.findIndex((wc) => wc.id === preferredWebContentsId);
      if (preferred > 0) holders.unshift(...holders.splice(preferred, 1));
      for (const holder of holders) {
        const win = getWindowForWebContents(holder);
        if (!win || win.isDestroyed()) continue;
        const registry = getRegistry();
        const active = registry
          ?.getByWindowId(win.id)
          ?.services.projectViewManager?.getActiveView()?.webContents;
        // A window now showing a host's project would read this machine's
        // workspace id against the host's projects.
        if (active && !active.isDestroyed() && remoteHostOf(active) === null) return active;
      }
    }
    return getActiveProjectWebContents();
  }

  /**
   * Take the user to a run, and bring the window it lands in with them (#12315).
   *
   * The one route on this bridge that is allowed to disturb what the user is
   * looking at, and it is a separate function for exactly that reason. Every
   * other resolver here — `getWorkspaceWebContents`, `thawThenSend` — is
   * side-effect free on purpose, because a bound session driving project A must
   * never move the user; relaxing either of those would apply that to all of
   * them. This one is reached only from `terminal.revealOwned`, after main has
   * verified the panel belongs to the calling session.
   *
   * The dispatch and the raise live together here because they must agree on
   * one window. Resolving it twice is not the same as resolving it once: the
   * dispatch is awaited, and the user can focus another window while it is in
   * flight, so a second lookup can raise a window the switch never touched and
   * report that it worked.
   *
   * Switching alone would not be enough even when it lands: it changes which
   * view a window shows and does nothing at all when that window is minimised
   * or behind another application — which is where the client asking for this
   * usually finds it.
   */
  async function revealOwnedRun(
    workspaceId: string | undefined,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    preferredWebContentsId?: number
  ): Promise<{ envelope: DispatchEnvelope; raised: boolean }> {
    const target = resolveRevealTarget(workspaceId, preferredWebContentsId);
    // Routed as pinned, so the view holds an eviction lease and is thawed for
    // the duration. It is about to be swapped out by its own switch, and a
    // response that never comes back is indistinguishable to the caller from a
    // reveal that never happened.
    const envelope = await dispatchActionForWebContents(
      target.id,
      actionId,
      args,
      confirmed,
      undefined,
      sessionOrigin
    );
    if (!envelope.result.ok) return { envelope, raised: false };

    // The window is looked up from the view that was dispatched INTO, captured
    // before the await. A switch replaces the view inside a window; it never
    // moves a view between windows, so this identity outlives the dispatch.
    const win = getWindowForWebContents(target);
    if (!win || win.isDestroyed()) return { envelope, raised: false };
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return { envelope, raised: true };
    } catch {
      return { envelope, raised: false };
    }
  }

  function normalizeError(err: unknown, fallback: string): Error {
    return err instanceof Error ? err : new Error(fallback);
  }

  /**
   * Resolve which workspace a dispatch landed on, for the response envelope
   * (#11536). Routed through the owning window's own ProjectViewManager so the
   * answer is sender-scoped — never `getCurrentProjectId()`, which reports the
   * most-recently-switched project rather than this webContents'.
   *
   * The module-singleton manager is only an identity fallback for a dispatch
   * that was already routed through it (the registry-less branch of
   * `getActiveProjectWebContents`); it is deliberately not a routing fallback.
   *
   * Never throws. Identity is decoration on an already-completed action, and
   * the caller has by now cleared the pending entry's timer, so letting an
   * exception escape would strand the awaiting promise. Ordinary teardown is
   * not an error — the accessor already converts a destroyed view to `null`, so
   * only genuinely unexpected throws are logged, once, to keep a future
   * refactor from silently degrading this to "never stamps".
   */
  function resolveDispatchedWorkspace(webContentsId: number): DispatchedWorkspaceRef | undefined {
    // The whole lookup is guarded, not just the accessor call: the registry
    // read, the window lookup and the service property access can each throw on
    // a torn-down window, and by this point the caller has already cleared the
    // pending entry's timer — so an escaping exception would strand the
    // awaiting promise rather than merely lose the stamp.
    try {
      const registry = getRegistry();
      const projectViewManager =
        registry?.getByWebContentsId(webContentsId)?.services.projectViewManager ??
        getProjectViewManager();
      // A host whose manager predates this accessor is an expected shape, not a
      // failure — resolve to "unknown" without logging.
      if (typeof projectViewManager?.getWorkspaceRefForWebContents !== "function") return undefined;
      return projectViewManager.getWorkspaceRefForWebContents(webContentsId) ?? undefined;
    } catch (err) {
      if (!warnedWorkspaceResolveFailure) {
        warnedWorkspaceResolveFailure = true;
        console.warn("[MCP] Failed to resolve the dispatched workspace for a tool result:", err);
      }
      return undefined;
    }
  }

  /**
   * Hand a routed view's worktree port back to the cache once its last routed
   * request settles. Manifest requests restore nothing but still count: one can
   * be the last request out after a dispatch restored the port.
   */
  function releaseWorktreePort(webContentsId: number): void {
    if (!routedWorktreePort || viewLeases?.has(webContentsId)) return;
    try {
      routedWorktreePort.release(webContentsId);
    } catch (err) {
      console.warn("[MCP] Failed to close a cached view's worktree port:", err);
    }
  }

  function sendManifestRequest(
    resolveWebContents: () => Electron.WebContents,
    onResolved: (manifest: ActionManifestEntry[]) => void,
    route?: BridgeRoute,
    /**
     * Receives controls for the request once it is registered: whether it is
     * still awaiting its answer, and a handle that restarts its deadline.
     */
    onArmed?: (controls: { isPending: () => boolean; extendDeadline: () => void }) => void
  ): Promise<ActionManifestEntry[]> {
    return new Promise((resolve, reject) => {
      let webContents: Electron.WebContents;
      try {
        webContents = resolveWebContents();
      } catch (err) {
        reject(normalizeError(err, "MCP renderer bridge unavailable"));
        return;
      }

      const requestId = randomUUID();
      const webContentsId = webContents.id;
      const onTimeout = () => {
        const pending = pendingManifests.get(requestId);
        pending?.destroyedCleanup?.();
        pendingManifests.delete(requestId);
        reject(
          new Error(
            `Manifest request timed out${routeTimeoutSuffix(route, MCP_MANIFEST_REQUEST_TIMEOUT_MS)}`
          )
        );
      };
      const timer = setTimeout(onTimeout, MCP_MANIFEST_REQUEST_TIMEOUT_MS);

      const onDestroyed = () => {
        const pending = pendingManifests.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingManifests.delete(requestId);
        settle();
        pending.reject(route ? routeLostError(route) : new Error("MCP renderer bridge destroyed"));
      };
      const unwatchDestroyed = watchDestroyed(webContents, onDestroyed);
      // Idempotent: a request can settle through the response, the deadline,
      // WebContents destruction, or a synchronous `send()` throw, and more than
      // one of those can run for the same request. A double release would
      // decrement another caller's lease; a missed one would pin the view for
      // the rest of the session, quietly recreating the permanent eviction
      // floor #11790 exists to avoid.
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        unwatchDestroyed();
        releaseLease?.();
        if (route) releaseWorktreePort(webContentsId);
      };

      // Taken after every listener that could throw is wired, so a failed setup
      // can never strand a lease with no settle path left to release it — and
      // still synchronously, before the thaw round trip below, so the window
      // between picking this view and sending to it is covered. An eviction
      // pass landing inside that CDP round trip would otherwise destroy the
      // target we just resolved. `tools/list` is usually a bound session's
      // first operation and has the shorter deadline, so it is the more
      // exposed of the two.
      const releaseLease = route ? (viewLeases?.acquire(webContentsId) ?? null) : null;

      pendingManifests.set(requestId, {
        resolve: (manifest) => {
          onResolved(manifest);
          resolve(manifest);
        },
        reject,
        timer,
        webContentsId,
        destroyedCleanup: settle,
      });

      onArmed?.({
        isPending: () => pendingManifests.has(requestId),
        extendDeadline: () => {
          const pending = pendingManifests.get(requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          pending.timer = setTimeout(onTimeout, MCP_MANIFEST_REQUEST_TIMEOUT_MS);
        },
      });

      const send = () => {
        try {
          webContents.send(CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST, { requestId });
        } catch (err) {
          clearTimeout(pendingManifests.get(requestId)?.timer ?? timer);
          settle();
          pendingManifests.delete(requestId);
          reject(normalizeError(err, "Failed to request action manifest"));
        }
      };

      if (route) {
        thawThenSend(webContents, () => pendingManifests.has(requestId), send);
      } else {
        send();
      }
    });
  }

  /**
   * A dispatch a local view answers. Its `terminal.list` and
   * `terminal.getStatus` also read what main started for its project that it
   * never adopted (#14473), whichever route reached it.
   */
  async function sendDispatchRequest(
    resolveWebContents: () => Electron.WebContents,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    contextOverride?: ActionContext,
    callerInfo?: McpBearerIdentity,
    route?: BridgeRoute,
    approval?: Pick<
      WorkspaceDispatchOptions,
      | "offerSessionApproval"
      | "approvalOnly"
      | "approvalReason"
      | "authorization"
      | "hostPreview"
      | "fixedDeadline"
      | "holdUntil"
      | "requester"
      | "delegationOffer"
      | "onDelegationApproved"
      | "actionsListWalk"
      | "confirmationCondition"
      | "inputPrincipal"
      | "callerOrigin"
      | "approvalCheck"
    >
  ): Promise<DispatchEnvelope> {
    let viewId: number | undefined;
    const envelope = await requestFromView(
      () => {
        const wc = resolveWebContents();
        viewId = wc.id;
        return wc;
      },
      actionId,
      args,
      confirmed,
      sessionOrigin,
      contextOverride,
      callerInfo,
      route,
      approval
    );
    if (viewId === undefined || approval?.approvalOnly) return envelope;
    if (actionId !== "terminal.list" && actionId !== "terminal.getStatus") return envelope;
    const projectId = getProjectForWebContents(viewId);
    if (projectId === null) return envelope;
    return withHostStartedTerminals(projectId, viewId, actionId, args, sessionOrigin, envelope);
  }

  function requestFromView(
    resolveWebContents: () => Electron.WebContents,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    contextOverride?: ActionContext,
    callerInfo?: McpBearerIdentity,
    route?: BridgeRoute,
    approval?: Pick<
      WorkspaceDispatchOptions,
      | "offerSessionApproval"
      | "approvalOnly"
      | "approvalReason"
      | "authorization"
      | "hostPreview"
      | "fixedDeadline"
      | "holdUntil"
      | "requester"
      | "delegationOffer"
      | "onDelegationApproved"
      | "actionsListWalk"
      | "confirmationCondition"
      | "inputPrincipal"
      | "callerOrigin"
      | "approvalCheck"
    >
  ): Promise<DispatchEnvelope> {
    return new Promise((resolve, reject) => {
      let webContents: Electron.WebContents;
      try {
        webContents = resolveWebContents();
      } catch (err) {
        reject(normalizeError(err, "MCP renderer bridge unavailable"));
        return;
      }

      const startedAt = Date.now();
      const capAt = Math.min(
        approval?.fixedDeadline === true ? startedAt + MCP_DISPATCH_TIMEOUT_MS : Infinity,
        approval?.holdUntil ?? Infinity
      );
      const deadlineAt = Math.min(startedAt + MCP_DISPATCH_TIMEOUT_MS, capAt);
      if (deadlineAt <= startedAt) {
        // Whoever times it has already given up: sent now, it could run unseen.
        reject(
          new DispatchNotSentError(
            `Action dispatch timed out: ${actionId} — its deadline passed before it was sent`
          )
        );
        return;
      }

      const requestId = randomUUID();
      const webContentsId = webContents.id;
      const hold: DispatchHold = {
        phase: "dispatched",
        deadlineAt,
        capAt,
        expire: () => {
          const pending = pendingDispatches.get(requestId);
          if (pending?.hold !== hold) return;
          clearTimeout(pending.timer);
          pending.destroyedCleanup?.();
          pendingDispatches.delete(requestId);
          // A call still waiting on the person is answered as the confirmation
          // timeout it is, whatever the view managed to say: the view may have
          // gone quiet, but nothing ran.
          if (hold.phase === "queued" || hold.phase === "shown") {
            pending.resolve({
              result: confirmationExpiredResult(hold.phase),
              confirmationDecision: "timeout",
            });
            return;
          }
          reject(
            new Error(
              `Action dispatch timed out: ${actionId}${routeTimeoutSuffix(route, hold.deadlineAt - startedAt)}`
            )
          );
        },
      };
      const timer = setTimeout(hold.expire, deadlineAt - startedAt);

      const onDestroyed = () => {
        const pending = pendingDispatches.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingDispatches.delete(requestId);
        settle();
        pending.reject(route ? routeLostError(route) : new Error("MCP renderer bridge destroyed"));
      };
      const unwatchDestroyed = watchDestroyed(webContents, onDestroyed);
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        unwatchDestroyed();
        releaseLease?.();
        if (route) releaseWorktreePort(webContentsId);
      };

      // See sendManifestRequest: after the listener wiring so a throwing setup
      // can't strand it, before the thaw so the resolve → send window is
      // covered. Released by `settle()` on every outcome.
      const releaseLease = route ? (viewLeases?.acquire(webContentsId) ?? null) : null;

      pendingDispatches.set(requestId, {
        // A routed session is bound to one view, so a terminal in another
        // project reads as the ordinary miss, as for a bound plugin (#13120).
        resolve: route
          ? (envelope: DispatchEnvelope) =>
              resolve({ ...envelope, result: maskTerminalInOtherProject(envelope.result) })
          : resolve,
        reject,
        timer,
        webContentsId,
        destroyedCleanup: settle,
        hold,
        ...(approval?.delegationOffer
          ? {
              offeredDelegation: true as const,
              ...(approval.onDelegationApproved
                ? { onDelegationApproved: approval.onDelegationApproved }
                : {}),
            }
          : {}),
        ...(offersConfirmationCondition(confirmed, approval) ? { offeredCondition: true } : {}),
        ...(approval?.approvalCheck ? { approvalCheck: approval.approvalCheck } : {}),
      });

      const send = () => {
        try {
          webContents.send(CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST, {
            requestId,
            ...buildDispatchPayload(
              actionId,
              args,
              confirmed,
              sessionOrigin,
              contextOverride,
              callerInfo,
              approval
            ),
            // Which of this machine's panes or Assistant tabs asked (#14992).
            // Only on this local send: another machine's view has none of
            // this machine's panes to look the id up in.
            ...(approval?.requester ? { requester: approval.requester } : {}),
            // "Don't ask again for this kind of action" (#16752). Local-only
            // as well: it writes this machine's preference, which another
            // machine's view has no business offering to change.
            ...(approval?.delegationOffer ? { delegationOffer: approval.delegationOffer } : {}),
            // When this call ends unless the view reports a confirm (#15648),
            // capped by whoever is timing it. Also local-only: it is an
            // instant on this machine's clock, which another machine's isn't.
            dispatchDeadlineAt: hold.deadlineAt,
            // Main's own `actions.list` walk (#17036). Local-only too: another
            // machine's view pages at the public maximum, which the walk reads
            // off each page.
            ...(approval?.actionsListWalk === true && actionId === "actions.list"
              ? { actionsListWalk: true }
              : {}),
            // This machine's global Assistant asked, through `host.call` (#18153).
            // Local-only: it names an assistant of this machine's.
            ...(approval?.callerOrigin === "global-assistant"
              ? { callerOrigin: "global-assistant" as const }
              : {}),
          });
        } catch (err) {
          clearTimeout(pendingDispatches.get(requestId)?.timer ?? timer);
          settle();
          pendingDispatches.delete(requestId);
          reject(normalizeError(err, `Failed to dispatch action: ${actionId}`));
        }
      };

      if (route) {
        const isPending = () => pendingDispatches.has(requestId);
        thawThenSend(webContents, isPending, () => {
          if (!routedWorktreePort) {
            send();
            return;
          }
          // A cached view's worktree store went quiet when its port closed, so
          // an action reading it would miss every worktree made since (#13348).
          // Sent whatever the outcome: most actions never read that store, and
          // refusing would fail them over a port they do not need.
          void Promise.resolve()
            .then(() =>
              routedWorktreePort.prepare(webContents, resolveDispatchedWorkspace(webContentsId))
            )
            .catch(() => false)
            .then(() => {
              if (!isPending() || webContents.isDestroyed()) return;
              send();
            });
        });
      } else {
        send();
      }
    });
  }

  /**
   * Unpinned manifest fetch from the focused project view. Concurrent callers
   * targeting the same view coalesce onto one in-flight request — a burst of
   * session handshakes otherwise has the renderer rebuild and ship the full
   * manifest once per session. Keyed by the resolved WebContents so a focus
   * change mid-flight starts a fresh fetch rather than answering from the
   * previous view. Like the pinned path, a settled fetch is never reused.
   *
   * Each caller keeps the full deadline it had with a request of its own: a
   * joiner pushes the shared request's deadline out to its own, and every
   * caller times out on its own clock, so a late joiner is never failed early
   * by the first caller's expiring budget.
   */
  function requestManifest(): Promise<ActionManifestEntry[]> {
    let webContents: Electron.WebContents;
    try {
      webContents = getActiveProjectWebContents();
    } catch (err) {
      return Promise.reject(normalizeError(err, "MCP renderer bridge unavailable"));
    }
    const id = webContents.id;
    let flight = unpinnedInflight.get(id);
    if (flight) {
      flight.extendDeadline();
    } else {
      let controls: { isPending: () => boolean; extendDeadline: () => void } | undefined;
      const promise = sendManifestRequest(
        () => webContents,
        (manifest) => {
          cachedManifest = manifest;
        },
        undefined,
        (armed) => {
          controls = armed;
        }
      );
      const created = { promise, extendDeadline: () => controls?.extendDeadline() };
      // A send that threw has already settled the request; registering it
      // would hand a same-turn caller that failure instead of its own attempt.
      if (controls?.isPending()) {
        unpinnedInflight.set(id, created);
        const clearInflight = () => {
          if (unpinnedInflight.get(id) === created) unpinnedInflight.delete(id);
        };
        promise.then(clearInflight, clearInflight);
      }
      flight = created;
    }
    return withCallerDeadline(flight.promise);
  }

  function withCallerDeadline(
    shared: Promise<ActionManifestEntry[]>
  ): Promise<ActionManifestEntry[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Manifest request timed out")),
        MCP_MANIFEST_REQUEST_TIMEOUT_MS
      );
      shared.then(
        (manifest) => {
          clearTimeout(timer);
          resolve(manifest);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  function dispatchAction(
    actionId: string,
    args: unknown,
    confirmed = false,
    callerInfo?: McpBearerIdentity,
    sessionOrigin: McpSessionOrigin = "external",
    authorization?: McpDispatchAuthorization,
    options?: Pick<WorkspaceDispatchOptions, "actionsListWalk" | "inputPrincipal">
  ): Promise<DispatchEnvelope> {
    return sendDispatchRequest(
      () => getActiveProjectWebContents(),
      actionId,
      args,
      confirmed,
      sessionOrigin,
      undefined,
      callerInfo,
      undefined,
      { authorization, ...options }
    );
  }

  /** Evict every cached manifest reference for a torn-down WebContents. */
  function evictWebContentsManifest(id: number): void {
    perWebContentsCache.delete(id);
    perWebContentsInflight.delete(id);
  }

  /**
   * Wire a one-shot teardown listener that drops the pinned view's cached
   * manifest when its WebContents is destroyed (LRU eviction, window close).
   * Registered once per id — `perWebContentsEvictionWired` guards against
   * double-registration across repeated fetches and survives a server restart
   * (the listener is still live, so `clearCache()` leaves the set intact).
   */
  function ensureManifestEviction(id: number): void {
    if (perWebContentsEvictionWired.has(id)) return;
    const wc = electronWebContents.fromId(id);
    if (!wc || wc.isDestroyed()) return;
    perWebContentsEvictionWired.add(id);
    wc.once("destroyed", () => {
      evictWebContentsManifest(id);
      perWebContentsEvictionWired.delete(id);
    });
  }

  /**
   * Manifest fetch pinned to a specific renderer WebContents (per-session
   * routing for #7002). Writes a per-id cache (#9887) — keyed by
   * `webContentsId` so a session pinned to window B never reads window A's
   * manifest, preserving the isolation the shared `cachedManifest` bypass was
   * meant to protect. Concurrent callers coalesce onto one in-flight fetch, but
   * a fully resolved cache never short-circuits a new call: each invocation
   * still fetches fresh (mirroring the unpinned `requestManifest`) so a pinned
   * `tools/list` reflects runtime action-set changes. The cache it populates is
   * read back by `getCachedManifestForWebContents`, which is what the per-call
   * `lookupManifestEntry` hot path consults to avoid re-fetching every dispatch.
   */
  function requestManifestForWebContents(id: number): Promise<ActionManifestEntry[]> {
    if (isRemoteEndpointHandle(id)) return requestManifestForPinnedEndpoint(id);
    const inflight = perWebContentsInflight.get(id);
    if (inflight) return inflight.promise;

    // Stable identity for this fetch, created before the request so the
    // resurrection guard never dereferences a not-yet-assigned binding.
    const token: object = {};
    const fetchPromise = sendManifestRequest(
      () => getPinnedWebContents(id),
      (manifest) => {
        // Resurrection guard (#7554): only publish to the cache if this fetch
        // is still the live in-flight request for the id. A view destroyed (or
        // a `clearCache()`) mid-flight drops the inflight entry, so a late
        // resolve must not repopulate a dead/cleared id.
        if (perWebContentsInflight.get(id)?.token === token) {
          perWebContentsCache.set(id, manifest);
          perWebContentsInflight.delete(id);
        }
      },
      // A pinned view is a project view like any other: it can be cached,
      // frozen and evicted while its help session is still live (#11790).
      // Callers that coalesce onto this in-flight fetch inherit its thaw and
      // its lease — the lease covers the fetch, not the caller, so one is
      // enough for all of them.
      { kind: "pinned", webContentsId: id }
    );
    perWebContentsInflight.set(id, { token, promise: fetchPromise });
    // Drop the inflight marker on failure so the next call retries — never cache
    // errors. Identity-guarded so a stale rejection can't evict a newer fetch.
    fetchPromise.catch(() => {
      if (perWebContentsInflight.get(id)?.token === token) {
        perWebContentsInflight.delete(id);
      }
    });
    ensureManifestEviction(id);
    return fetchPromise;
  }

  /**
   * Action dispatch pinned to a specific renderer WebContents (#7002).
   * Throws fail-closed when the pinned view is destroyed so the assistant
   * sees an explicit error rather than silently re-routing to the focused
   * window.
   */
  function dispatchActionForWebContents(
    id: number,
    actionId: string,
    args: unknown,
    confirmed = false,
    contextOverride?: ActionContext,
    sessionOrigin: McpSessionOrigin = "external",
    approval?: Pick<
      WorkspaceDispatchOptions,
      | "offerSessionApproval"
      | "approvalOnly"
      | "approvalReason"
      | "authorization"
      | "hostPreview"
      | "fixedDeadline"
      | "holdUntil"
      | "requester"
      | "delegationOffer"
      | "onDelegationApproved"
      | "actionsListWalk"
      | "confirmationCondition"
      | "inputPrincipal"
    >,
    callerInfo?: McpBearerIdentity
  ): Promise<DispatchEnvelope> {
    if (isRemoteEndpointHandle(id)) {
      return dispatchToPinnedEndpoint(id, actionId, args, confirmed, sessionOrigin, {
        ...(contextOverride ? { contextOverride } : {}),
        ...approval,
      });
    }
    return sendDispatchRequest(
      () => getPinnedWebContents(id),
      actionId,
      args,
      confirmed,
      sessionOrigin,
      contextOverride,
      callerInfo,
      { kind: "pinned", webContentsId: id },
      approval
    );
  }

  /**
   * Who drives a workspace, according to the drive lease, or `null` when no
   * lease is installed and routing is exactly what it was before leases
   * existed.
   *
   * A remote driver is the only answer that bypasses local resolution: its
   * renderer is on another machine and is reached through its endpoint, never
   * through "the focused window". A local driver is a preference — the view the
   * lease names wins over the pane's launch view and settles a workspace that
   * is open in more than one local view — but it is still resolved as a local
   * view. A driver the lease is holding a place for, but that cannot be reached,
   * throws: routing around it would act for someone who is not driving.
   */
  function resolveDriver(workspaceId: string): {
    remote?: ClientEndpoint;
    localWebContentsId?: number;
    holderName?: string;
    /** One of this machine's own windows holds the lease. */
    hostWindow?: true;
    /** Nobody holds the lease. */
    vacant?: true;
  } | null {
    const target = resolveMcpDriveTarget(workspaceId);
    if (target === null) return null;
    if (target.state === "unavailable") throw new DriveHolderUnavailableError(workspaceId);
    if (target.state === "vacant") return { vacant: true };
    const driver = target.endpoint;
    const named = target.holderName !== undefined ? { holderName: target.holderName } : {};
    if (driver.kind === "remote-view") return { remote: driver, ...named };
    const own = { ...named, hostWindow: true as const };
    const wc = electronWebContents.fromId(driver.handle);
    return wc && !wc.isDestroyed() ? { localWebContentsId: wc.id, ...own } : own;
  }

  /**
   * Where a relayed call that changes something runs (#13493): in the
   * requesting Shell's own driving view, or — while nobody drives the project
   * — on this host as that Shell, through the host's own form of the action
   * (#13501), never in a window here that only shows it. Asked of the driver
   * this dispatch resolved, so a takeover between the caller's check and here
   * still refuses; the driving view's calls back are lease-checked again as
   * they land, and a host-run call before each change it makes.
   *
   * True when the call runs on the host itself.
   */
  function admitRelayedWrite(
    workspaceId: string,
    actionId: string,
    driver: ReturnType<typeof resolveDriver>,
    relay: WorkspaceDispatchOptions["relay"]
  ): boolean {
    if (relay === undefined) return false;
    if (relay.local === true) return admitLocalRelay(workspaceId, actionId, driver, relay.readOnly);
    // Another machine's global Assistant calling one of this host's plugin
    // actions (#18255): asked in a window here, as this machine's own is,
    // never in the Shell's view or at the Shell.
    if (relay.pluginAction === true) {
      return admitLocalRelay(workspaceId, actionId, driver, false, { pluginAction: true });
    }
    if (relay.readOnly) return false;
    if (driver?.remote !== undefined && driver.remote.linkSessionId === relay.linkSessionId) {
      return false;
    }
    if (driver?.vacant === true) {
      if (hasViewlessImplementation(actionId)) return true;
      // Nobody drives it and no window here shows it: what stops the call is
      // that the host can't run it alone, which holds for a read the catalog
      // couldn't describe as much as for a change.
      const shown = getWebContentsForProject(workspaceId).some((wc) => !wc.isDestroyed());
      if (!shown) throw new NoFrontendAttachedError(workspaceId, actionId);
    }
    throw new RelayDrivenElsewhereError(workspaceId, driver?.holderName ?? null, {
      hostWindow: driver?.hostWindow === true,
    });
  }

  /**
   * Where a call one of this machine's own assistants makes in another of its
   * projects (#14024) runs: in this machine's own view of the project while
   * one shows or drives it, and otherwise here, through the host's own form
   * of the action, reads included, so a project nobody has open is still
   * reachable. A change while another machine drives it is refused, naming
   * that machine; a read goes to its view as any bound read does.
   *
   * True when the call runs on the host itself.
   */
  function admitLocalRelay(
    workspaceId: string,
    actionId: string,
    driver: ReturnType<typeof resolveDriver>,
    readOnly: boolean,
    refusal: { local: true } | { pluginAction: true } = { local: true }
  ): boolean {
    if (driver?.remote !== undefined) {
      if (readOnly) return false;
      throw new RelayDrivenElsewhereError(workspaceId, driver.holderName ?? null, refusal);
    }
    if (driver !== null && driver.vacant !== true) return false;
    if (getWebContentsForProject(workspaceId).some((wc) => !wc.isDestroyed())) return false;
    if (hasViewlessImplementation(actionId)) return true;
    throw new NoFrontendAttachedError(workspaceId, actionId);
  }

  /**
   * The check a relayed call the host runs itself makes right before each
   * change (#13501): still nobody else's to drive. The requesting Shell's own
   * view taking it over is not a refusal; anyone else's is, naming them.
   */
  function relayWriteCheck(
    workspaceId: string,
    relay: NonNullable<WorkspaceDispatchOptions["relay"]>
  ): (changed: boolean) => Error | null {
    return writeCheckFor(workspaceId, relay.linkSessionId, relay.local === true);
  }

  /**
   * A caller on this machine changing a project no view here shows is never
   * refused for it, but the lease hears of each change, as of a relayed one:
   * the project's last driver no longer comes back to it as it left it.
   */
  function noteHostChange(workspaceId: string): (changed: boolean) => null {
    return () => {
      resolveMcpDriveTarget(workspaceId, { linkSessionId: null });
      return null;
    };
  }

  /**
   * The same check for this host's own assistant running with no view
   * (#13511), with no Shell whose view could drive for it: only a project
   * nobody drives is one it may change.
   */
  function writeCheckFor(
    workspaceId: string,
    linkSessionId: string | null,
    local = false
  ): (changed: boolean) => Error | null {
    const withoutView = linkSessionId === null;
    return (changed) => {
      const standing = relayWriteStanding(workspaceId, linkSessionId, local);
      switch (standing.kind) {
        case "vacant":
        case "own-view":
          return null;
        case "unavailable":
          return changed
            ? new RelayDrivenElsewhereError(workspaceId, null, {
                stopped: true,
                withoutView,
                local,
              })
            : new DriveHolderUnavailableError(workspaceId);
        case "elsewhere":
          return new RelayDrivenElsewhereError(workspaceId, standing.holderName, {
            stopped: changed,
            withoutView,
            local,
            hostWindow: standing.hostWindow,
          });
      }
    };
  }

  /**
   * A remote endpoint can be rebound to another project without closing, so its
   * manifest is keyed by the project it described as well: a rebound view never
   * serves the previous project's actions, or their danger, to this one.
   */
  function remoteManifestKey(endpoint: ClientEndpoint, workspaceId: string): string {
    return `${endpoint.endpointId}\0${workspaceId}`;
  }

  /**
   * Evict a remote driver's cached manifest when its endpoint closes. Wired
   * once per endpoint, as the per-WebContents eviction is.
   */
  function ensureRemoteManifestEviction(endpoint: ClientEndpoint): void {
    if (remoteManifestEvictionWired.has(endpoint.endpointId)) return;
    remoteManifestEvictionWired.add(endpoint.endpointId);
    endpoint.onClose(() => {
      const prefix = `${endpoint.endpointId}\0`;
      for (const key of remoteManifestCache.keys()) {
        if (key.startsWith(prefix)) remoteManifestCache.delete(key);
      }
      remoteManifestEvictionWired.delete(endpoint.endpointId);
    });
  }

  async function requestManifestFromEndpoint(
    endpoint: ClientEndpoint,
    workspaceId: string
  ): Promise<ActionManifestEntry[]> {
    let answer: unknown;
    try {
      answer = await endpoint.request(
        MCP_GET_MANIFEST_METHOD,
        {},
        { timeoutMs: MCP_MANIFEST_REQUEST_TIMEOUT_MS }
      );
    } catch (err) {
      // The driver left mid-request: the same retriable binding failure a
      // local view torn down mid-fetch reports.
      if (isEndpointGone(err)) throw new WorkspaceBindingError(workspaceId, "not-found");
      throw normalizeError(err, "Failed to request action manifest");
    }
    const manifest = Array.isArray(answer) ? (answer as ActionManifestEntry[]) : [];
    if (!endpoint.isClosed()) {
      remoteManifestCache.set(remoteManifestKey(endpoint, workspaceId), manifest);
      ensureRemoteManifestEviction(endpoint);
    }
    return manifest;
  }

  /**
   * Read a remote driver's answer to a dispatch. The endpoint already checked
   * that it came from the view it asked; this checks its shape, strictly as the
   * local response handler does, so a remote view can report no more than a
   * local one can.
   */
  function readDispatchAnswer(answer: unknown, actionId: string): DispatchEnvelope {
    const payload = answer as {
      result?: { ok?: unknown };
      confirmationDecision?: unknown;
      approvalScope?: unknown;
      authorization?: unknown;
    } | null;
    if (
      payload === null ||
      typeof payload !== "object" ||
      payload.result === null ||
      typeof payload.result !== "object" ||
      typeof payload.result.ok !== "boolean"
    ) {
      throw new Error(`Malformed answer to ${actionId} from the driving view`);
    }
    const confirmationDecision =
      typeof payload.confirmationDecision === "string"
        ? (payload.confirmationDecision as DispatchEnvelope["confirmationDecision"])
        : undefined;
    return {
      result: payload.result as DispatchEnvelope["result"],
      ...(confirmationDecision !== undefined ? { confirmationDecision } : {}),
      ...(confirmationDecision === "approved" && payload.approvalScope === "session"
        ? { approvalScope: "session" as const }
        : {}),
      ...(confirmationDecision === undefined && payload.authorization === "skip-preference"
        ? { authorization: "skip-preference" as const }
        : {}),
    };
  }

  async function dispatchToEndpoint(
    endpoint: ClientEndpoint,
    workspaceId: string,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    options: WorkspaceDispatchOptions
  ): Promise<DispatchEnvelope> {
    // Long enough for a whole confirmation in the driving view, inside the
    // relayed call's own deadline when it has one (#15699). The view is told,
    // and holds its dialog inside this less the trip back; a call that never
    // asks still ends there at the plain deadline, and so does every call
    // a Shell too old to read it holds.
    const holdBudgetMs = Math.floor(
      Math.min(
        MCP_REMOTE_DISPATCH_TIMEOUT_MS,
        options.holdUntil !== undefined ? options.holdUntil - Date.now() : Infinity
      )
    );
    // A Shell too old to read the budget holds the plain deadline whatever it
    // is told, so a shorter wait here could give up on a dialog it still runs.
    if (holdBudgetMs < MCP_DISPATCH_TIMEOUT_MS + MCP_REMOTE_CONFIRM_MARGIN_MS) {
      throw new DispatchNotSentError(
        `Action dispatch timed out: ${actionId} — too little of the call's deadline was left to send it`
      );
    }
    let answer: unknown;
    try {
      answer = await endpoint.request(
        MCP_DISPATCH_ACTION_METHOD,
        {
          ...buildDispatchPayload(
            actionId,
            args,
            confirmed,
            sessionOrigin,
            options.contextOverride,
            undefined,
            options
          ),
          // Display only: the Shell's dialog says its own assistant asked, through this host.
          ...(options.relay ? { relayed: true } : {}),
          // The Shell's own call, for it to match before its own preference skips the dialog (#15698).
          ...(options.relay?.call ? { relayCall: options.relay.call } : {}),
          holdBudgetMs,
        },
        { timeoutMs: holdBudgetMs }
      );
    } catch (err) {
      if (isEndpointGone(err)) throw new WorkspaceBindingError(workspaceId, "not-found");
      throw normalizeError(err, `Failed to dispatch action: ${actionId}`);
    }
    const envelope = readDispatchAnswer(answer, actionId);
    const dispatchedWorkspace = await describeViewlessWorkspace(workspaceId).catch(() => undefined);
    return { ...envelope, ...(dispatchedWorkspace ? { dispatchedWorkspace } : {}) };
  }

  /**
   * A workspace with no frontend attached: run the action in main when the
   * host has its own form of it, and otherwise say so rather than guess.
   *
   * An approval request never runs anything, so it keeps the plain binding
   * failure it always reported — there is no dialog to raise, and nothing here
   * could stand in for the user's answer.
   */
  async function dispatchWithoutFrontend(
    workspaceId: string,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    options: WorkspaceDispatchOptions,
    checkWrite = options.relay
      ? relayWriteCheck(workspaceId, options.relay)
      : isMcpHostRoutingEnabled()
        ? noteHostChange(workspaceId)
        : undefined
  ): Promise<DispatchEnvelope> {
    if (options.approvalOnly) throw new WorkspaceBindingError(workspaceId, "not-found");
    if (!hasViewlessImplementation(actionId)) {
      throw new NoFrontendAttachedError(workspaceId, actionId);
    }
    const relay = options.relay;
    const askRelay = relay?.requestApproval;
    let confirmationDecision: DispatchEnvelope["confirmationDecision"];
    let authorization: DispatchEnvelope["authorization"];
    const result = await runViewlessAction({
      workspaceId,
      actionId,
      args,
      confirmed,
      sessionOrigin,
      ...(options.contextOverride ? { context: options.contextOverride } : {}),
      ...(confirmed && options.authorization ? { authorization: options.authorization } : {}),
      inputWriter: {
        source: "assistant",
        ...(options.inputPrincipal !== undefined ? { principal: options.inputPrincipal } : {}),
      },
      // A relayed change runs here only while nobody else drives the project
      // (#13501), asked again right before each change, whatever the tool
      // advertised. Its confirmation is the requesting Shell's to ask for.
      ...(checkWrite ? { checkWrite } : {}),
      ...(askRelay
        ? {
            requestApproval: async (ask: ViewlessApprovalAsk) => {
              const answer = await askRelay(ask);
              // The Shell's own "Never ask" ran it, not a person's approval (#15698).
              if (answer.decision === "approved" && answer.authorization === "skip-preference") {
                authorization = answer.authorization;
              } else if (answer.decision !== "unavailable") {
                confirmationDecision = answer.decision;
              }
              return answer;
            },
          }
        : {}),
    });
    if (result === null) throw new NoFrontendAttachedError(workspaceId, actionId);
    const dispatchedWorkspace = await describeViewlessWorkspace(workspaceId).catch(() => undefined);
    return {
      result,
      ...(confirmationDecision !== undefined ? { confirmationDecision } : {}),
      ...(authorization !== undefined ? { authorization } : {}),
      ...(dispatchedWorkspace ? { dispatchedWorkspace } : {}),
    };
  }

  /**
   * A local view's answer to `terminal.list` or `terminal.getStatus`, with the
   * terminals main started for its project that it never adopted (#14473). A
   * relayed launch, or this host's own assistant with no view, spawns on the
   * host even while a window here shows the project, and that window's panel
   * store learns of it only when it next hydrates.
   *
   * Read off the pty-host with the caller's own arguments, and only when one
   * of them could be in the answer, so a poll that has none pays nothing. A
   * list gains the rows the view didn't give: a list row says nothing of where
   * it was read. A status answer is one surface's reading throughout, so it is
   * the pty-host's, `source: "pty"`, once one of these is in it, kept to what
   * the view showed plus these: a pane the view hides stays hidden. A failed
   * read keeps the view's answer.
   */
  async function withHostStartedTerminals(
    projectId: string,
    viewId: number,
    actionId: "terminal.list" | "terminal.getStatus",
    args: unknown,
    sessionOrigin: McpSessionOrigin,
    envelope: DispatchEnvelope
  ): Promise<DispatchEnvelope> {
    if (!envelope.result.ok) return envelope;
    const started = hostStartedTerminals(projectId);
    if (started.length === 0) return envelope;
    const answer = envelope.result.result as { terminals?: unknown } | undefined;
    if (!Array.isArray(answer?.terminals)) return envelope;
    const rows = answer.terminals as Array<{ id?: unknown; terminalId?: unknown; error?: unknown }>;
    const isList = actionId === "terminal.list";
    const shown = new Set<string>();
    const notFound = new Set<string>();
    for (const row of rows) {
      const id = isList ? row.id : row.terminalId;
      if (typeof id !== "string") continue;
      if (!isList && isNotFoundEntry(row)) notFound.add(id);
      else shown.add(id);
    }
    noteHeldByView(projectId, shown, viewId);
    const filters = (args ?? {}) as Record<string, unknown>;
    const named = !isList && filters.terminalIds !== undefined;
    const missing = new Set(
      started
        .filter(
          (terminal) =>
            !terminal.heldBy.has(viewId) &&
            !shown.has(terminal.id) &&
            (named ? notFound.has(terminal.id) : matchesFilters(terminal, filters))
        )
        .map((terminal) => terminal.id)
    );
    if (missing.size === 0) return envelope;

    let read: Awaited<ReturnType<typeof runViewlessAction>>;
    try {
      read = await runViewlessAction({
        workspaceId: projectId,
        actionId,
        args,
        confirmed: false,
        sessionOrigin,
      });
    } catch (err) {
      console.warn(`[MCP] Couldn't read host-started terminals for ${actionId}:`, err);
      return envelope;
    }
    if (!read?.ok) return envelope;
    const readAnswer = read.result as { terminals?: unknown } | undefined;
    if (!Array.isArray(readAnswer?.terminals)) return envelope;
    const readRows = readAnswer.terminals as Array<{
      id?: unknown;
      terminalId?: unknown;
      error?: unknown;
    }>;

    if (isList) {
      const added = readRows.filter((row) => typeof row.id === "string" && missing.has(row.id));
      if (added.length === 0) return envelope;
      return {
        ...envelope,
        result: { ok: true, result: { ...answer, terminals: [...rows, ...added] } },
      };
    }

    const missingRows = readRows.filter(
      (row) => typeof row.terminalId === "string" && missing.has(row.terminalId)
    );
    if (missingRows.every(isNotFoundEntry)) return envelope;
    const terminals = named
      ? readRows.map((row) =>
          typeof row.terminalId === "string" &&
          !shown.has(row.terminalId) &&
          !missing.has(row.terminalId)
            ? {
                terminalId: row.terminalId,
                agentId: null,
                agentState: null,
                error: "Terminal not found",
              }
            : row
        )
      : readRows.filter(
          (row) =>
            typeof row.terminalId === "string" &&
            (shown.has(row.terminalId) || missing.has(row.terminalId))
        );
    return { ...envelope, result: { ok: true, result: { ...readAnswer, terminals } } };
  }

  /**
   * A session pinned to a view on another machine (the assistant a remote
   * Shell launched on this host) is pinned to that view's endpoint handle.
   * Its calls go to that endpoint, never to whichever view here shows the
   * project, and fail closed, as a destroyed local pin does, once it closes.
   */
  function getPinnedEndpoint(id: number): ClientEndpoint {
    const endpoint = getEndpointRegistry().getByHandle(id);
    if (!endpoint || endpoint.kind !== "remote-view" || endpoint.isClosed()) {
      throw new SessionBindingError(id);
    }
    return endpoint;
  }

  async function requestManifestForPinnedEndpoint(id: number): Promise<ActionManifestEntry[]> {
    const endpoint = getPinnedEndpoint(id);
    let manifest: ActionManifestEntry[];
    try {
      manifest = await requestManifestFromEndpoint(endpoint, endpoint.projectId ?? "");
    } catch (err) {
      if (err instanceof WorkspaceBindingError) throw new SessionBindingError(id);
      throw err;
    }
    if (!endpoint.isClosed()) {
      perWebContentsCache.set(id, manifest);
      if (!perWebContentsEvictionWired.has(id)) {
        perWebContentsEvictionWired.add(id);
        endpoint.onClose(() => {
          evictWebContentsManifest(id);
          perWebContentsEvictionWired.delete(id);
        });
      }
    }
    return manifest;
  }

  async function dispatchToPinnedEndpoint(
    id: number,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    options: WorkspaceDispatchOptions
  ): Promise<DispatchEnvelope> {
    const endpoint = getPinnedEndpoint(id);
    try {
      return await dispatchToEndpoint(
        endpoint,
        endpoint.projectId ?? "",
        actionId,
        args,
        confirmed,
        sessionOrigin,
        options
      );
    } catch (err) {
      if (err instanceof WorkspaceBindingError) throw new SessionBindingError(id);
      throw err;
    }
  }

  /**
   * Manifest fetch for a workspace-bound external session (#11789). Resolves
   * the workspace's current view, then reuses the per-WebContents fetch and
   * cache the pinned path already uses — so a bound session gets the same
   * cross-window isolation and the same warm cache, keyed by whichever view
   * currently owns its workspace. A remote driver answers through its endpoint.
   */
  function requestManifestForWorkspace(
    workspaceId: string,
    preferredWebContentsId?: number
  ): Promise<ActionManifestEntry[]> {
    let driver: ReturnType<typeof resolveDriver>;
    try {
      driver = resolveDriver(workspaceId);
    } catch (err) {
      return Promise.reject(err);
    }
    if (driver?.remote) return requestManifestFromEndpoint(driver.remote, workspaceId);
    let id: number;
    try {
      id = getWorkspaceWebContents(
        workspaceId,
        driver?.localWebContentsId ?? preferredWebContentsId
      ).id;
    } catch (err) {
      // With Host-mode routing, nothing attached at all is answered differently
      // from a route that was lost: discovery falls back to the base surface
      // either way, but a call can still run in main.
      if (driver && err instanceof WorkspaceBindingError && err.reason === "not-found") {
        return Promise.reject(new NoFrontendAttachedError(workspaceId));
      }
      return Promise.reject(normalizeError(err, "MCP workspace binding unavailable"));
    }
    return requestManifestForWebContents(id).catch((err: unknown) => {
      // The shared fetch reports a mid-flight teardown as a dead *pin* — "do
      // not retry", which is right for a help session whose window closed but
      // wrong for a workspace binding. The workspace id outlives the view, so
      // reopening it makes the very same call work (#11790).
      if (err instanceof SessionBindingError) {
        throw new WorkspaceBindingError(workspaceId, "not-found");
      }
      throw err;
    });
  }

  /**
   * Where {@link requestManifestForWorkspace} would answer from right now, as a
   * key that changes exactly when that answer's source does (#13350): a remote
   * driver, a local view, or nowhere, which is the base surface. Read
   * synchronously and without a fetch, so it can be re-read on every routing
   * event without waking a view.
   */
  function describeWorkspaceRoute(workspaceId: string, preferredWebContentsId?: number): string {
    let driver: ReturnType<typeof resolveDriver>;
    try {
      driver = resolveDriver(workspaceId);
    } catch {
      return "unavailable";
    }
    if (driver?.remote) return `remote:${driver.remote.endpointId}`;
    try {
      const wc = getWorkspaceWebContents(
        workspaceId,
        driver?.localWebContentsId ?? preferredWebContentsId
      );
      return `local:${wc.id}`;
    } catch {
      return "none";
    }
  }

  /**
   * Action dispatch for a workspace-bound session (#11789). An external
   * session passes no `contextOverride`: it has no launch moment to replay, and
   * the bound view's own live context already describes the right workspace.
   * An agent pane does (#12486) — it replays the snapshot taken when it was
   * launched, as a help session does, so "current worktree" means its own.
   *
   * Targets the workspace's driver: a remote driving view through its endpoint,
   * a local one as the preferred view. With no frontend attached at all, the
   * host runs the action itself when it can (see `dispatchWithoutFrontend`).
   */
  async function dispatchActionForWorkspace(
    workspaceId: string,
    actionId: string,
    args: unknown,
    confirmed = false,
    sessionOrigin: McpSessionOrigin = "external",
    options: WorkspaceDispatchOptions = {}
  ): Promise<DispatchEnvelope> {
    const driver = resolveDriver(workspaceId);
    const relay = options.relay;
    if (relay?.pluginAction === true) {
      options = { ...options, approvalCheck: () => pluginApprovalRefusal(workspaceId, relay) };
    }
    if (admitRelayedWrite(workspaceId, actionId, driver, options.relay)) {
      return dispatchWithoutFrontend(
        workspaceId,
        actionId,
        args,
        confirmed,
        sessionOrigin,
        options
      );
    }
    if (driver === null) {
      return sendLocalWorkspaceDispatch(
        () => getWorkspaceWebContents(workspaceId, options.preferredWebContentsId),
        workspaceId,
        actionId,
        args,
        confirmed,
        sessionOrigin,
        options
      );
    }
    if (driver.remote) {
      return dispatchToEndpoint(
        driver.remote,
        workspaceId,
        actionId,
        args,
        confirmed,
        sessionOrigin,
        options
      );
    }
    let target: Electron.WebContents;
    try {
      target = getWorkspaceWebContents(
        workspaceId,
        driver.localWebContentsId ?? options.preferredWebContentsId
      );
    } catch (err) {
      if (err instanceof WorkspaceBindingError && err.reason === "not-found") {
        return dispatchWithoutFrontend(
          workspaceId,
          actionId,
          args,
          confirmed,
          sessionOrigin,
          options
        );
      }
      throw err;
    }
    return sendLocalWorkspaceDispatch(
      () => target,
      workspaceId,
      actionId,
      args,
      confirmed,
      sessionOrigin,
      options
    );
  }

  /**
   * A workspace dispatch sent to a view on this machine. A `host.call` from one
   * of this machine's own assistants to another of its projects (#17917) may
   * offer its preset move as one the view runs unasked once it finds it the
   * pane's next own step: matched to that assistant's call here as a host's
   * dispatch is matched on its Shell, and read from this machine's preference.
   */
  async function sendLocalWorkspaceDispatch(
    resolveWebContents: () => Electron.WebContents,
    workspaceId: string,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    sessionOrigin: McpSessionOrigin,
    options: WorkspaceDispatchOptions
  ): Promise<DispatchEnvelope> {
    const ran = offersLocalNextFallback(resolveWebContents, actionId, args, confirmed, options);
    const envelope = await sendDispatchRequest(
      resolveWebContents,
      actionId,
      args,
      confirmed,
      sessionOrigin,
      options.contextOverride,
      undefined,
      { kind: "workspace", workspaceId },
      ran !== null ? { ...options, confirmationCondition: "next-own-fallback" } : options
    );
    if (ran !== null && envelope.authorization === "skip-preference") ran();
    return envelope;
  }

  /**
   * A local `host.call`'s preset move offered to its view as one it may run
   * unasked: what to call once the view ran it, or null when not offered.
   */
  function offersLocalNextFallback(
    resolveWebContents: () => Electron.WebContents,
    actionId: string,
    args: unknown,
    confirmed: boolean,
    options: WorkspaceDispatchOptions
  ): (() => void) | null {
    const nextFallback = options.relay?.nextFallback;
    if (
      confirmed ||
      options.approvalOnly === true ||
      options.relay?.local !== true ||
      nextFallback === undefined ||
      actionId !== ASSISTANT_PRESET_MOVE_DELEGATE
    ) {
      return null;
    }
    let key: string | null;
    try {
      key = getProjectForWebContents(resolveWebContents().id);
    } catch {
      return null;
    }
    if (key === null) return null;
    const view = parseHostScopedKey(key);
    return view.hostId === LOCAL_HOST_ID ? nextFallback(view.projectId, actionId, args) : null;
  }

  /**
   * Action dispatch for this host's own assistant running with no view
   * (#13511): started from main, or left by the view it ran through until
   * another takes it over. Every call runs here, through the host's own form
   * of the action, never in a window that only shows the project; one with
   * no such form is NO_FRONTEND_ATTACHED. A change runs only while nobody
   * drives the project, and is asked again right before each change it makes,
   * as a relayed one is; while someone does, it is DRIVEN_ELSEWHERE, naming
   * them. Its confirmations are the assistant's own skip preference or none.
   */
  function dispatchActionWithoutView(
    workspaceId: string,
    actionId: string,
    args: unknown,
    confirmed = false,
    sessionOrigin: McpSessionOrigin = "help",
    options: WorkspaceDispatchOptions = {}
  ): Promise<DispatchEnvelope> {
    return dispatchWithoutFrontend(
      workspaceId,
      actionId,
      args,
      confirmed,
      sessionOrigin,
      options,
      writeCheckFor(workspaceId, null)
    );
  }

  // Both response handlers read the sender off the IPC context rather than a
  // raw event, so they are registered with the dispatcher too: a response that
  // arrives over a link carries its endpoint's handle, never a WebContents, and
  // can match only a request that was addressed to that handle.
  const manifestHandler = (ctx: IpcContext, payload: { requestId: string; manifest: unknown }) => {
    if (!payload || typeof payload.requestId !== "string") return;
    const pending = pendingManifests.get(payload.requestId);
    if (!pending) return;
    if (ctx.webContentsId !== pending.webContentsId) {
      console.warn(
        `[MCP] Ignoring manifest response from unexpected sender ${ctx.webContentsId} (expected ${pending.webContentsId}, requestId=${payload.requestId})`
      );
      return;
    }
    clearTimeout(pending.timer);
    pending.destroyedCleanup?.();
    pendingManifests.delete(payload.requestId);
    const manifest = Array.isArray(payload.manifest)
      ? (payload.manifest as ActionManifestEntry[])
      : [];
    // The cache write happens inside the resolve wrapper attached at request
    // time — non-pinned helpers populate `cachedManifest`, pinned helpers
    // (#7002) deliberately do not, so window A's manifest can never be
    // served to a session pinned to window B.
    pending.resolve(manifest);
  };

  const dispatchHandler = (
    ctx: IpcContext,
    payload: {
      requestId: string;
      result: import("../../../shared/types/actions.js").ActionDispatchResult;
      confirmationDecision?: import("../../../shared/types/ipc/mcpServer.js").McpConfirmationDecision;
      approvalScope?: unknown;
      authorization?: unknown;
    }
  ) => {
    if (!payload || typeof payload.requestId !== "string") return;
    const pending = pendingDispatches.get(payload.requestId);
    if (!pending) return;
    if (ctx.webContentsId !== pending.webContentsId) {
      console.warn(
        `[MCP] Ignoring dispatch response from unexpected sender ${ctx.webContentsId} (expected ${pending.webContentsId}, requestId=${payload.requestId})`
      );
      return;
    }
    clearTimeout(pending.timer);
    pending.destroyedCleanup?.();
    pendingDispatches.delete(payload.requestId);
    // An approval nothing claimed first, such as an approval-only question's.
    if (payload.confirmationDecision === "approved") noteDelegationApproved(pending);
    // Snapshot the workspace identity here, synchronously, off the sender we
    // just validated (#11536). Resolving it later — after the awaiting caller
    // in sessionServer resumes — would race view eviction and workspace
    // switching, and could report a workspace the dispatch never ran against.
    const dispatchedWorkspace = resolveDispatchedWorkspace(pending.webContentsId);
    pending.resolve({
      result: payload.result,
      confirmationDecision: payload.confirmationDecision,
      // Read strictly: only an approval that was offered the session scope can
      // report it, and main checks that again before minting anything.
      ...(payload.confirmationDecision === "approved" && payload.approvalScope === "session"
        ? { approvalScope: "session" as const }
        : {}),
      // Only for a request this bridge sent the offer with (#16752): a view
      // can't hand over an action on a request it was never asked to.
      ...(payload.confirmationDecision === "approved" &&
      payload.approvalScope === "delegate" &&
      pending.offeredDelegation === true
        ? { approvalScope: "delegate" as const }
        : {}),
      // A condition the view found met (#17917): believed only for a request
      // sent with one, and never beside a dialog's decision.
      ...(pending.offeredCondition === true &&
      payload.confirmationDecision === undefined &&
      payload.authorization === "skip-preference"
        ? { authorization: "skip-preference" as const }
        : {}),
      ...(dispatchedWorkspace ? { dispatchedWorkspace } : {}),
    });
  };

  /**
   * Move a confirm-gated dispatch's deadline to the phase its view reports
   * (#14989). Only the view the dispatch was sent to may hold it, phases only
   * move forward, and a hold that arrives after the deadline settles the call
   * there and then instead of reviving it: an `approved` claim main refuses is
   * an approval that must not run.
   */
  function holdDispatch(
    webContentsId: number,
    requestId: string,
    phase: McpDispatchHoldPhase
  ): McpDispatchHoldResult {
    const pending = pendingDispatches.get(requestId);
    const hold = pending?.hold;
    if (!pending || !hold || pending.webContentsId !== webContentsId) return { held: false };
    const now = Date.now();
    if (now >= hold.deadlineAt) {
      hold.expire();
      return { held: false };
    }
    if (phase === "approved") {
      // What let the call reach this view may have gone while the person
      // read the dialog (#18255): then their approval runs nothing.
      const refused = approvalRefusal(pending);
      if (refused !== null) {
        clearTimeout(pending.timer);
        pending.destroyedCleanup?.();
        pendingDispatches.delete(requestId);
        pending.reject(refused);
        return { held: false };
      }
      // The approval stands from here, before its action runs (#16752).
      noteDelegationApproved(pending);
    }
    if (HOLD_PHASE_ORDER[phase] > HOLD_PHASE_ORDER[hold.phase]) {
      hold.phase = phase;
      // The decision window and the run each start afresh when they begin,
      // so neither is charged for the wait before it; only the queue is
      // capped from where the call already stood. None outlasts whoever is
      // timing the call (#15699).
      const deadlineAt = Math.min(
        hold.capAt,
        phase === "queued"
          ? Math.max(hold.deadlineAt, now + MCP_CONFIRM_QUEUE_HOLD_MS)
          : phase === "shown"
            ? now + MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS
            : now + MCP_DISPATCH_TIMEOUT_MS
      );
      if (deadlineAt !== hold.deadlineAt) {
        hold.deadlineAt = deadlineAt;
        clearTimeout(pending.timer);
        pending.timer = setTimeout(hold.expire, deadlineAt - now);
      }
    }
    return { held: true, remainingMs: hold.deadlineAt - now };
  }

  /** Tells the offer's owner the person approved, once. */
  function approvalRefusal(pending: PendingRequest<DispatchEnvelope>): Error | null {
    if (!pending.approvalCheck) return null;
    try {
      return pending.approvalCheck();
    } catch (err) {
      return normalizeError(err, "Couldn't tell whether this call may still run, so it didn't");
    }
  }

  /**
   * Why a person's approval of a global Assistant's plugin action may no
   * longer run it (#18255): its caller stopped waiting on it, this host
   * stopped taking other machines' assistants, or another machine took the
   * project over, while the dialog was open. Each would have refused the call
   * before it was asked.
   */
  function pluginApprovalRefusal(
    workspaceId: string,
    relay: NonNullable<WorkspaceDispatchOptions["relay"]>
  ): Error | null {
    if (relay.callLive?.() === false) {
      return new Error(
        "This call ended before the dialog was answered, so the plugin action didn't run. Nothing was run."
      );
    }
    if (relay.stillAccepted?.() === false) {
      return new Error(
        "This host stopped letting other machines' assistants work here before the dialog was answered, so the plugin action didn't run. Nothing was run."
      );
    }
    const driver = resolveDriver(workspaceId);
    if (driver?.remote === undefined) return null;
    return new RelayDrivenElsewhereError(
      workspaceId,
      driver.holderName ?? null,
      relay.local === true ? { local: true } : { pluginAction: true }
    );
  }

  function noteDelegationApproved(pending: PendingRequest<DispatchEnvelope>): void {
    const approved = pending.onDelegationApproved;
    if (approved === undefined) return;
    pending.onDelegationApproved = undefined;
    try {
      approved();
    } catch (err) {
      console.warn("[MCP] A hand-over's approval hook failed:", err);
    }
  }

  function setupListeners(cleanupListeners: Array<() => void>): void {
    cleanupListeners.push(
      onWithContext(CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE, manifestHandler),
      onWithContext(CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE, dispatchHandler)
    );
  }

  return {
    setupListeners,
    requestManifest,
    dispatchAction,
    requestManifestForWebContents,
    dispatchActionForWebContents,
    requestManifestForWorkspace,
    describeWorkspaceRoute,
    dispatchActionForWorkspace,
    dispatchActionWithoutView,
    holdDispatch,
    revealOwnedRun,
    /**
     * Validate a handshake workspace selector and describe what it resolved to
     * (#11789). Throws {@link WorkspaceBindingError} when the workspace has no
     * live view or more than one. That is no longer a refusal (#12082): the
     * caller binds identity-only and reports the unreachable route per call,
     * because which windows are open is not a fact about the selector.
     *
     * The descriptive fields are best-effort: `workspaceId` is the routing
     * identity and is always returned, while `kind`/`workspacePath` come from
     * the same accessor that stamps `org.daintree/resolved-workspace` and are
     * omitted if it can't answer.
     */
    resolveWorkspaceBinding: (workspaceId: string): McpWorkspaceBinding => {
      const wc = getWorkspaceWebContents(workspaceId);
      const ref = resolveDispatchedWorkspace(wc.id);
      return ref ? { ...ref, workspaceId } : { workspaceId };
    },
    getCachedManifest: () => cachedManifest,
    getCachedManifestForWebContents: (id: number): ActionManifestEntry[] | null =>
      perWebContentsCache.get(id) ?? null,
    /**
     * Warm-cache read for a workspace-bound session (#11789). Fails closed to
     * `null` when the workspace has no single live view, so a bound session can
     * never fall back to the shared cache and serve another workspace's tool
     * surface — the same isolation `getCachedManifestForWebContents` gives the
     * pinned path. A remote driver reads its own endpoint's entry.
     */
    getCachedManifestForWorkspace: (
      workspaceId: string,
      preferredWebContentsId?: number
    ): ActionManifestEntry[] | null => {
      try {
        const driver = resolveDriver(workspaceId);
        if (driver?.remote) {
          return remoteManifestCache.get(remoteManifestKey(driver.remote, workspaceId)) ?? null;
        }
        return (
          perWebContentsCache.get(
            getWorkspaceWebContents(
              workspaceId,
              driver?.localWebContentsId ?? preferredWebContentsId
            ).id
          ) ?? null
        );
      } catch {
        return null;
      }
    },
    clearCache: () => {
      cachedManifest = null;
      // Drop all per-WebContents manifest knowledge in lockstep (#9887) so a
      // server stop/restart can't leave a stale pinned manifest alive. The
      // teardown-eviction listeners stay registered (they self-remove on real
      // WebContents destruction and only ever evict their own id), so
      // `perWebContentsEvictionWired` is deliberately left intact to avoid
      // double-registering on the next fetch.
      perWebContentsCache.clear();
      perWebContentsInflight.clear();
      unpinnedInflight.clear();
      remoteManifestCache.clear();
    },
  };
}
