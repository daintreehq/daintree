import type { AssistantLaunchPresetAnswer } from "../../../shared/types/assistantPreset.js";
import { openWithDefaultApp } from "../../utils/openPath.js";
import { defineIpcNamespace, op } from "../define.js";
import { HELP_METHOD_CHANNELS } from "./help.preload.js";
import type * as HelpServiceModule from "../../services/HelpService.js";
import type * as HelpSessionServiceModule from "../../services/HelpSessionService.js";
import {
  loadedHelpSessionService,
  whenHelpSessionServiceLoads,
} from "../../services/helpSessionRuntime.js";
import { getAgentAvailabilityStore } from "../../services/AgentAvailabilityStore.js";
import { webContents } from "electron";
import { getWindowForWebContents } from "../../window/webContentsRegistry.js";
import {
  isRemoteEndpointHandle,
  type ClientEndpoint,
  type RemoteEndpointCloseCause,
} from "../endpoint.js";
import { getEndpointRegistry } from "../endpointRegistry.js";
import { CHANNELS } from "../channels.js";
import { broadcastToRenderer } from "../utils.js";
import {
  onMcpDriveTargetChange,
  resolveMcpDriveTarget,
} from "../../services/mcp-server/driveTarget.js";
import * as globalAssistant from "./helpGlobalAssistant.js";
import { detachedAdoptionDriver, installDetachedAdoption } from "./helpDetachedAdoption.js";
import { createLogger } from "../../utils/logger.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import { isMainAppRoute } from "../../../shared/utils/trustedRenderer.js";
import type { HelpAssistantTier } from "../../../shared/types/ipc/maps.js";
import type { ActionContext } from "../../../shared/types/actions.js";
import {
  HELP_PAST_SESSIONS_LIMIT,
  type HelpAdoptResult,
  type HelpPastSession,
  type HelpPastSessionsListing,
  type PinnedActionContextSnapshot,
} from "../../../shared/types/ipc/help.js";
import { getPtyClient } from "../../window/serviceRefs.js";
import { peekDriveLeaseService } from "../../services/DriveLeaseService.js";
import {
  ASSISTANT_SLOTS,
  DEFAULT_ASSISTANT_SLOT,
  isValidAssistantSlot,
} from "../../../shared/config/assistantSlots.js";
import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import { keepRunningNotSaved } from "../../services/globalAssistant.js";

/**
 * Resolve a renderer-supplied slot (#12108). Absent means slot 0 — an older
 * renderer, or a caller that only ever had the one lane. Present but invalid
 * returns null so the handler refuses: clamping would silently act on a lane
 * the caller never named, and every one of these ops either displaces a
 * backend or consumes a resume token.
 */
function resolveSlot(value: unknown): number | null {
  // Only ABSENT means slot 0. An explicit `null` from an untyped renderer is a
  // supplied-but-invalid lane, and treating it as 0 would displace lane 0's
  // backend or consume its resume token on a caller that never named a lane.
  if (value === undefined) return DEFAULT_ASSISTANT_SLOT;
  return isValidAssistantSlot(value) ? value : null;
}

let cachedHelpService: typeof HelpServiceModule | null = null;
async function getHelpService(): Promise<typeof HelpServiceModule> {
  if (!cachedHelpService) {
    cachedHelpService = await import("../../services/HelpService.js");
  }
  return cachedHelpService;
}

let cachedHelpSessionService: typeof HelpSessionServiceModule | null = null;
async function getHelpSessionService(): Promise<typeof HelpSessionServiceModule> {
  if (!cachedHelpSessionService) {
    cachedHelpSessionService = await import("../../services/HelpSessionService.js");
  }
  return cachedHelpSessionService;
}

async function handleGetFolderPath(): Promise<string | null> {
  const HelpService = await getHelpService();
  return HelpService.getHelpFolderPath();
}

/**
 * Scaffolds the global assistant content folder (~/.daintree/assistant —
 * README plus the .claude/.agents layout) and opens it in the OS file
 * manager. Returns null when scaffolding failed; otherwise the path plus
 * whether the OS opener accepted it (a broken file-manager association fails
 * silently apart from its error string), so the renderer can tell the user
 * where the folder is instead of showing nothing.
 */
async function handleOpenAssistantContentFolder(): Promise<{
  path: string;
  opened: boolean;
} | null> {
  const { ensureAssistantContentDir } = await import("../../services/AssistantContentMirror.js");
  let dir: string;
  try {
    dir = await ensureAssistantContentDir();
  } catch (err) {
    console.warn("[help] Failed to prepare the assistant content folder:", err);
    return null;
  }
  const openError = await openWithDefaultApp(dir);
  if (openError) {
    console.warn("[help] Failed to open the assistant content folder:", openError);
  }
  return { path: dir, opened: openError === "" };
}

function handleMarkTerminal(terminalId: string): void {
  getAgentAvailabilityStore().markAsHelp(terminalId);
}

function handleUnmarkTerminal(terminalId: string): void {
  getAgentAvailabilityStore().unmarkAsHelp(terminalId);
}

export async function handleProvisionSession(
  ctx: import("../types.js").IpcContext,
  input: {
    projectId: string;
    projectPath: string;
    agentId: string;
    /**
     * Renderer `ActionContext` snapshot captured synchronously when the
     * user launched the assistant. Bound to the MCP session so pinned tool
     * dispatch targets the worktree/terminal focused at launch (#8317).
     */
    context?: ActionContext;
    /** Assistant lane to provision into (#12108). Absent means slot 0. */
    slot?: number;
    /** Refuse rather than displace a session already in that lane. */
    vacantOnly?: boolean;
    /** The stopped conversation being started over; refused if the lane moved on. */
    expectKept?: { agentId: string; agentSessionId: string };
  }
): Promise<{
  sessionId: string;
  sessionPath: string;
  token: string;
  tier: HelpAssistantTier;
  mcpUrl: string | null;
  windowId: number;
} | null> {
  const remote = ctx.senderWindow ? null : ctx.endpoint;
  if (!ctx.senderWindow && remote?.kind !== "remote-view") {
    console.warn("[help] provisionSession invoked without a senderWindow — skipping");
    return null;
  }
  const slot = resolveSlot(input.slot);
  if (slot === null) {
    console.warn("[help] provisionSession: slot out of range — refusing", { slot: input.slot });
    return null;
  }
  const { helpSessionService } = await getHelpSessionService();
  if (remote) return provisionForRemoteView(helpSessionService, remote, input, slot);
  return helpSessionService.provisionSession({
    projectId: input.projectId,
    projectPath: input.projectPath,
    agentId: input.agentId,
    windowId: ctx.senderWindow!.id,
    projectViewWebContentsId: ctx.webContentsId,
    actionContext: input.context,
    slot,
    vacantOnly: input.vacantOnly === true,
    viewDrives: viewDrivesCheck(input.projectId, ctx.endpoint),
    ...expectKeptFrom(input.expectKept),
  });
}

/**
 * Whether the asking view still drives the project, read later when its
 * launch stands in another's way (#14981). The lease service is looked up then,
 * since it can start after the launch was provisioned.
 */
export function viewDrivesCheck(
  projectId: string,
  endpoint: ClientEndpoint | undefined
): () => boolean {
  return () => {
    const lease = peekDriveLeaseService();
    return !lease || !endpoint || lease.isDriving(projectId, endpoint);
  };
}

/** A well-formed expected conversation, or nothing: a malformed one isn't a guard. */
function expectKeptFrom(
  value: unknown
): { expectKept: { agentId: string; agentSessionId: string } } | Record<string, never> {
  if (!value || typeof value !== "object") return {};
  const { agentId, agentSessionId } = value as Record<string, unknown>;
  return typeof agentId === "string" &&
    agentId !== "" &&
    typeof agentSessionId === "string" &&
    agentSessionId !== ""
    ? { expectKept: { agentId, agentSessionId } }
    : {};
}

/**
 * The project each remote view's help sessions were provisioned for. A
 * session is pinned to the view's endpoint handle, and an endpoint can be
 * rebound to another project without closing: its sessions go when it moves,
 * so an assistant launched for one project never acts in another. When it
 * closes they are detached instead, and outlive it (#13360).
 */
const remoteSessionProjects = new WeakMap<ClientEndpoint, { projectId: string | null }>();

const logger = createLogger("main:Help");

/**
 * Why a remote view's assistant is going. The kill that follows logs only a
 * terminal id and a graceful shutdown, which reads like a user closing an
 * agent; this line names the endpoint, its link session and the cause.
 */
type RemoteViewRevokeCause =
  | { cause: RemoteEndpointCloseCause | null }
  | { cause: "project-rebound"; previousProjectId: string | null };

function remoteViewFields(endpoint: ClientEndpoint, why: RemoteViewRevokeCause) {
  return {
    sessionId: endpoint.linkSessionId ?? null,
    clientId: endpoint.clientId,
    endpointId: endpoint.endpointId,
    handle: endpoint.handle,
    projectId: endpoint.projectId,
    ...why,
  };
}

function revokeRemoteViewSessions(
  helpSessionService: HelpSessionServiceModule.HelpSessionService,
  endpoint: ClientEndpoint,
  why: RemoteViewRevokeCause
): Promise<void> {
  const view = remoteViewFields(endpoint, why);
  const helpSessions = helpSessionService.helpSessionRefsForWebContentsId(endpoint.handle);
  if (helpSessions.length > 0) {
    logger.info("Revoking a remote view's help sessions", { ...view, helpSessions });
  }
  return helpSessionService.revokeByWebContentsId(endpoint.handle).catch((err: unknown) => {
    logger.warn("Revoking a remote view's help sessions failed", {
      ...view,
      reason: formatErrorMessage(err, "revoke failed"),
    });
  });
}

/**
 * The view went, and its running assistants outlive it (#13360). Logged like a
 * revoke, so the trail says they were kept rather than leaving their absence
 * from the kill log to be inferred.
 */
function detachRemoteViewSessions(
  helpSessionService: HelpSessionServiceModule.HelpSessionService,
  endpoint: ClientEndpoint,
  why: { cause: RemoteEndpointCloseCause | null }
): Promise<void> {
  const view = remoteViewFields(endpoint, why);
  const helpSessions = helpSessionService.helpSessionRefsForWebContentsId(endpoint.handle);
  if (helpSessions.length > 0) {
    logger.info("Detaching a remote view's help sessions", { ...view, helpSessions });
  }
  return helpSessionService.detachByWebContentsId(endpoint.handle).catch((err: unknown) => {
    logger.warn("Detaching a remote view's help sessions failed", {
      ...view,
      reason: formatErrorMessage(err, "detach failed"),
    });
  });
}

function trackRemoteViewSessions(
  helpSessionService: HelpSessionServiceModule.HelpSessionService,
  endpoint: ClientEndpoint,
  projectId: string
): void {
  const existing = remoteSessionProjects.get(endpoint);
  if (existing) {
    existing.projectId = projectId;
    return;
  }
  const tracked = { projectId: projectId as string | null };
  remoteSessionProjects.set(endpoint, tracked);
  const offChange = getEndpointRegistry().onChange(() => {
    if (endpoint.isClosed() || endpoint.projectId === tracked.projectId) return;
    const previousProjectId = tracked.projectId;
    tracked.projectId = endpoint.projectId;
    void revokeRemoteViewSessions(helpSessionService, endpoint, {
      cause: "project-rebound",
      previousProjectId,
    });
  });
  // A remote view has no WebContents here to be destroyed or evicted; its
  // endpoint closing is that moment. The assistant it launched is a process on
  // this host, though, and keeps running like the host's grid agents do: the
  // next view of the project takes it over (#13360).
  endpoint.onClose(() => {
    offChange();
    void detachRemoteViewSessions(helpSessionService, endpoint, {
      cause: endpoint.closeCause ?? null,
    });
  });
}

/**
 * Whether the PTY behind a detached assistant still runs, and what a pane
 * needs to show it. `hasTerminal` is main's own spawn registry, the same
 * liveness the eviction and idle-sweep floors read; the pty-host's record only
 * fills in the display fields, so a slow answer never reads as an exit.
 */
async function probeAssistantTerminal(
  terminalId: string
): Promise<HelpSessionServiceModule.HelpAdoptProbe | null> {
  const ptyClient = getPtyClient();
  if (!ptyClient?.hasTerminal(terminalId)) return null;
  const info = await ptyClient.getTerminalAsync(terminalId);
  // It can exit while the record is fetched; main's registry is the answer.
  if (info?.hasPty === false || !ptyClient.hasTerminal(terminalId)) return null;
  return {
    cwd: info?.cwd,
    title: info?.title,
    agentState: info?.agentState,
    waitingReason: info?.waitingReason,
    lastStateChange: info?.lastStateChange,
    cols: info?.ptyCols,
    rows: info?.ptyRows,
  };
}

function isAssistantTerminalLive(terminalId: string): boolean {
  return getPtyClient()?.hasTerminal(terminalId) === true;
}

/**
 * A view taking over the running assistant of its own project's lane
 * (#13360), ahead of any launch that would displace it: another machine's, or
 * since #13511 one of this machine's own windows. The project is the one the
 * view is bound to on this host, never the caller's word, so a view can only
 * ever reach its own project's assistant.
 */
async function handleAdoptDetachedSession(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot?: number
): Promise<HelpAdoptResult | null> {
  if (typeof projectId !== "string" || !projectId) return null;
  const slot = resolveSlot(rawSlot);
  if (slot === null) return null;
  if (ctx.senderWindow) return adoptForLocalView(ctx, ctx.senderWindow.id, projectId, slot);
  const endpoint = ctx.endpoint;
  if (endpoint?.kind !== "remote-view") return { status: "absent" };
  if (endpoint.projectId === null || endpoint.projectId !== projectId) {
    console.warn("[help] adoptDetachedSession: project is not the remote view's — refusing", {
      requested: projectId,
      fromView: endpoint.projectId,
    });
    return null;
  }
  const { helpSessionService } = await getHelpSessionService();
  trackRemoteViewSessions(helpSessionService, endpoint, projectId);
  const result = await helpSessionService.adoptDetachedSession(
    projectId,
    slot,
    endpoint.handle,
    probeAssistantTerminal
  );
  if (result.status !== "adopted") return result;
  // The view went while this ran. Closed, its close already found nothing
  // pinned to it, so hand the assistant back to the detached state; moved to
  // another project, it must not keep an assistant of this one.
  if (endpoint.isClosed()) {
    await detachRemoteViewSessions(helpSessionService, endpoint, {
      cause: endpoint.closeCause ?? null,
    });
    return null;
  }
  if (endpoint.projectId !== projectId) {
    await helpSessionService.revokeSession(result.lane.sessionId);
    return null;
  }
  return result;
}

/**
 * One of this machine's own windows taking over its project's assistant
 * (#13511). Its WebContents going is when the assistant is left with no view
 * again (`revokeByWebContentsId`), so a view torn down while this ran hands
 * it straight back.
 */
async function adoptForLocalView(
  ctx: import("../types.js").IpcContext,
  windowId: number,
  projectId: string,
  slot: number
): Promise<HelpAdoptResult | null> {
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn("[help] adoptDetachedSession: project is not the view's — refusing", {
      requested: projectId,
      fromView: ctx.projectId,
    });
    return null;
  }
  const { helpSessionService } = await getHelpSessionService();
  const result = await helpSessionService.adoptDetachedSession(
    projectId,
    slot,
    ctx.webContentsId,
    probeAssistantTerminal,
    { windowId }
  );
  if (result.status !== "adopted") return result;
  if (ctx.endpoint.isClosed()) {
    await helpSessionService.revokeByWebContentsId(ctx.webContentsId);
    return null;
  }
  return result;
}

/**
 * The assistant for a view on another machine runs here, as an agent PTY on
 * this host: the session directory, the bearer and the MCP config are this
 * host's own, written under its own userData and pointing at its own MCP
 * server, which is where the assistant's process will run. The project is the
 * one the endpoint is bound to, read from this host's records; the view names
 * it but cannot choose another, nor where it lives. The endpoint's handle
 * stands in for both the window and the view the session is pinned to, so the
 * assistant's tool calls go back to that view through its endpoint.
 */
async function provisionForRemoteView(
  helpSessionService: HelpSessionServiceModule.HelpSessionService,
  endpoint: ClientEndpoint,
  input: {
    projectId: string;
    agentId: string;
    context?: ActionContext;
    vacantOnly?: boolean;
    expectKept?: { agentId: string; agentSessionId: string };
  },
  slot: number
): Promise<HelpSessionServiceModule.ProvisionResult | null> {
  // Loaded on use: the project store reads Electron's paths as it loads.
  const { projectStore } = await import("../../services/ProjectStore.js");
  const project =
    endpoint.projectId !== null && endpoint.projectId === input.projectId
      ? projectStore.getProjectById(endpoint.projectId)
      : null;
  if (!project) {
    console.warn("[help] provisionSession: project is not the remote view's — refusing", {
      requested: input.projectId,
      fromView: endpoint.projectId,
    });
    return null;
  }
  trackRemoteViewSessions(helpSessionService, endpoint, project.id);
  const result = await helpSessionService.provisionSession({
    projectId: project.id,
    projectPath: project.path,
    agentId: input.agentId,
    windowId: endpoint.handle,
    projectViewWebContentsId: endpoint.handle,
    actionContext: input.context,
    slot,
    vacantOnly: input.vacantOnly === true,
    viewDrives: viewDrivesCheck(project.id, endpoint),
    ...expectKeptFrom(input.expectKept),
  });
  // The view closed or moved while this ran: the revoke for that found no
  // session yet, so this one would be left live with nobody to end it.
  if (result && (endpoint.isClosed() || endpoint.projectId !== project.id)) {
    await helpSessionService.revokeSession(result.sessionId);
    return null;
  }
  return result;
}

/**
 * Projects an `ActionContext` onto the narrow, display-only snapshot the
 * HelpPanel footer renders (#8772). Always reads the *active* worktree triple
 * together — `ActionContext` only carries name/branch for the active worktree,
 * so mixing in `focusedWorktreeId` would yield an id that doesn't match the
 * name/branch beside it. The session's tool calls target the active worktree
 * anyway. Returns null when the snapshot carries no identifying target (neither
 * worktree nor terminal), so the chip is suppressed rather than rendered empty.
 */
export function pinnedSnapshotFromContext(
  context: ActionContext | null
): PinnedActionContextSnapshot | null {
  if (!context) return null;
  const worktreeId = context.activeWorktreeId ?? null;
  const worktreeName = context.activeWorktreeName ?? null;
  const worktreeBranch = context.activeWorktreeBranch ?? null;
  const terminalId = context.focusedTerminalId ?? null;
  if (worktreeId === null && terminalId === null) return null;
  return { worktreeId, worktreeName, worktreeBranch, terminalId };
}

async function handleGetPinnedActionContext(
  ctx: import("../types.js").IpcContext,
  sessionId: string
): Promise<PinnedActionContextSnapshot | null> {
  if (typeof sessionId !== "string" || !sessionId) return null;
  const { helpSessionService } = await getHelpSessionService();
  // Per-window pin (#7002): only the renderer that minted the session may
  // read its pinned context. The data is display-only (no token), but
  // refusing cross-window reads keeps the namespace consistent with the rest
  // of the per-view isolation discipline.
  const ownerWebContentsId = helpSessionService.getWebContentsIdForSessionId(sessionId);
  if (ownerWebContentsId !== null && ownerWebContentsId !== ctx.webContentsId) {
    console.warn(
      "[help] getPinnedActionContext: webContents mismatch — refusing cross-window read",
      { fromWebContents: ctx.webContentsId, owner: ownerWebContentsId }
    );
    return null;
  }
  return pinnedSnapshotFromContext(helpSessionService.getActionContextForSessionId(sessionId));
}

async function handleRevokeSession(sessionId: string): Promise<void> {
  const { helpSessionService } = await getHelpSessionService();
  await helpSessionService.revokeSession(sessionId);
}

async function handlePeekPendingHibernation(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot?: number
): Promise<{
  agentId: string;
  agentSessionId: string;
  cwd: string;
  // #10815: in-memory-only flag stamped on eviction capture. Drives the
  // renderer's pull-on-mount cold switch-back auto-resume; disk-loaded
  // prior-session entries lack it (→ false) so app restart never auto-resumes.
  panelWasOpen: boolean;
  // #13360: the lane's assistant is still running, detached from the view that
  // went; the renderer takes it over rather than resuming a transcript.
  live?: boolean;
  // #18308: the running lane's terminal, so its tab can copy the id before
  // the view takes it over.
  terminalId?: string;
} | null> {
  if (typeof projectId !== "string" || !projectId) return null;
  // Same cross-project guard as the take handler below: a pending entry holds
  // an agent's resume token, so refuse reads for any project other than the
  // one bound to this renderer's webContents.
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(
      "[help] peekPendingHibernation: projectId mismatch — refusing cross-project read",
      { requested: projectId, fromView: ctx.projectId, webContentsId: ctx.webContentsId }
    );
    return null;
  }
  const slot = resolveSlot(rawSlot);
  if (slot === null) return null;
  const { helpSessionService } = await getHelpSessionService();
  return helpSessionService.peekPendingHibernation(projectId, slot, liveLaneOptions(ctx));
}

/**
 * A view is also told about its project's assistants that outlived their last
 * view (#13360), so a cold one can bring them back rather than launch beside
 * them: another machine's view, and since #13511 one of this machine's own.
 */
function liveLaneOptions(
  ctx: import("../types.js").IpcContext
): { isTerminalLive: (terminalId: string) => boolean; viewHandle: number } | undefined {
  if (ctx.senderWindow) {
    return { isTerminalLive: isAssistantTerminalLive, viewHandle: ctx.webContentsId };
  }
  return ctx.endpoint.kind === "remote-view"
    ? { isTerminalLive: isAssistantTerminalLive, viewHandle: ctx.endpoint.handle }
    : undefined;
}

/**
 * Which lanes of this project hold an eviction-captured resume entry (#12108).
 *
 * A cold renderer has no memory of lanes 1+, so without this their captured
 * conversations would be stranded on disk with no tab to reach them from.
 * Same cross-project guard as the rest of the hibernation namespace; the reply
 * carries only slot numbers, never entry data.
 */
async function handleListPendingHibernationSlots(
  ctx: import("../types.js").IpcContext,
  projectId: string
): Promise<number[]> {
  if (typeof projectId !== "string" || !projectId) return [];
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(
      "[help] listPendingHibernationSlots: projectId mismatch — refusing cross-project read",
      { requested: projectId, fromView: ctx.projectId, webContentsId: ctx.webContentsId }
    );
    return [];
  }
  const { helpSessionService } = await getHelpSessionService();
  return helpSessionService.listPendingHibernationSlots(projectId, liveLaneOptions(ctx));
}

/**
 * Past assistant conversations for this project (#13206), read from the agents'
 * own transcript stores. Same cross-project guard as the hibernation reads:
 * titles are conversation text, so only the view bound to the project may ask.
 *
 * Bare rows unless the caller asks for the listing (#14984): a shell on an
 * older build reaches this host over a remote link and expects an array.
 */
export async function handleListPastSessions(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  options?: { listing?: boolean }
): Promise<HelpPastSessionsListing | HelpPastSession[]> {
  const listing = await listPastSessionsFor(ctx, projectId);
  return options?.listing === true ? listing : listing.sessions;
}

async function listPastSessionsFor(
  ctx: import("../types.js").IpcContext,
  projectId: string
): Promise<HelpPastSessionsListing> {
  // A refusal reads as no history at all, never as history that failed to load.
  const nothing: HelpPastSessionsListing = { sessions: [], unreadable: [], truncated: false };
  if (typeof projectId !== "string" || !projectId) return nothing;
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn("[help] listPastSessions: projectId mismatch — refusing cross-project read", {
      requested: projectId,
      fromView: ctx.projectId,
      webContentsId: ctx.webContentsId,
    });
    return nothing;
  }
  const [
    { helpSessionService },
    lister,
    claudeStore,
    codex,
    agyStore,
    { projectStore },
    { scratchStore },
  ] = await Promise.all([
    getHelpSessionService(),
    import("../../services/helpPastSessions.js"),
    import("../../services/claude/ClaudeSessionStore.js"),
    import("../../services/codex/CodexSubagentService.js"),
    import("../../services/antigravitySummaryStore.js"),
    import("../../services/ProjectStore.js"),
    import("../../services/ScratchStore.js"),
  ]);
  // The path comes from main's own record of the view's workspace, never the
  // renderer: a path it supplied could name another project's history.
  const projectPath =
    projectStore.getProjectById(projectId)?.path ?? scratchStore.getScratchById(projectId)?.path;
  if (!projectPath) return nothing;
  const codexPath = helpSessionService.getSessionPathForProject(projectPath, "codex");
  const legacyPath = helpSessionService.getLegacySessionPathForProject(projectPath);
  const paths = {
    claude: helpSessionService.getSessionPathForProject(projectPath, "claude"),
    codex: codexPath === legacyPath ? [codexPath] : [codexPath, legacyPath],
    antigravity: ASSISTANT_SLOTS.map((slot) =>
      helpSessionService.getSessionPathForProject(projectPath, "antigravity", slot)
    ),
  };
  return lister.listHelpPastSessions(paths, {
    claudeProjectsRoot:
      claudeStore.resolvePaneClaudeProjectsRoot() ?? lister.defaultClaudeProjectsRoot(),
    listCodexSessions: (cwd) =>
      codex.listCodexSessionsForCwd(cwd, undefined, HELP_PAST_SESSIONS_LIMIT),
    readAntigravitySummaries: (terms) => agyStore.readAntigravitySummaries(terms),
  });
}

/**
 * The project's own starter prompts for the assistant's empty state. The path
 * comes from main's record of the view's workspace, never the renderer, and a
 * view may only ask about the project it is bound to.
 */
async function handleGetStarterPrompts(
  ctx: import("../types.js").IpcContext,
  projectId: string
): Promise<string[]> {
  if (typeof projectId !== "string" || !projectId) return [];
  if (!ctx.projectId || ctx.projectId !== projectId) return [];
  const [{ loadProjectStarterPrompts }, { projectStore }, { scratchStore }] = await Promise.all([
    import("../../services/AssistantUserConfig.js"),
    import("../../services/ProjectStore.js"),
    import("../../services/ScratchStore.js"),
  ]);
  const projectPath =
    projectStore.getProjectById(projectId)?.path ?? scratchStore.getScratchById(projectId)?.path;
  if (!projectPath) return [];
  return loadProjectStarterPrompts(projectPath);
}

export async function handleTakePendingHibernation(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot?: number,
  rawForToken?: string
): Promise<{
  agentId: string;
  agentSessionId: string;
  cwd: string;
  // #11477: opaque handle for putting this entry back if the launch aborts.
  claimId: string;
} | null> {
  if (typeof projectId !== "string" || !projectId) return null;
  // Derive the calling project from the renderer's webContents binding and
  // refuse cross-project pulls. Pending entries hold an agent's resume token
  // — leaking another project's token across processes would let a
  // compromised renderer continue a stranger's conversation. The renderer
  // still passes its projectId (for shape parity with the rest of the
  // namespace), but it must match the view-mapped id or we drop the call.
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(
      "[help] takePendingHibernation: projectId mismatch — refusing cross-project pull",
      { requested: projectId, fromView: ctx.projectId, webContentsId: ctx.webContentsId }
    );
    return null;
  }
  const slot = resolveSlot(rawSlot);
  if (slot === null) return null;
  const { helpSessionService } = await getHelpSessionService();
  // The owner is the view's own id from context, never renderer-supplied — it
  // binds the resulting claim to this view so no other can release it (#11477).
  // With lanes the claim is keyed by (slot, claimId, owner), so one view
  // holding claims on several lanes keeps them independent.
  // A take for a launch the view already provisioned names its token, tying
  // the claim to that launch (#14981); main checks the launch is this view's.
  if (rawForToken !== undefined && (typeof rawForToken !== "string" || !rawForToken)) return null;
  const forToken = rawForToken;
  if (forToken === undefined) {
    return helpSessionService.takePendingHibernation(projectId, slot, ctx.webContentsId);
  }
  return helpSessionService.takePendingHibernation(projectId, slot, ctx.webContentsId, forToken);
}

/**
 * What the launch a view was provisioned for must run on (#18600): the preset
 * the conversation it reopens ran on, or the one chosen for the project's
 * assistant. The session's spawn is held to the answer.
 */
export async function handleResolveLaunchPreset(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  token: string,
  agentSessionId?: string
): Promise<AssistantLaunchPresetAnswer> {
  const unread = {
    status: "refused",
    reason: "unread",
    recorded: false,
  } as const;
  if (typeof projectId !== "string" || !projectId || ctx.projectId !== projectId) return unread;
  if (typeof token !== "string" || !token) return unread;
  if (agentSessionId !== undefined && typeof agentSessionId !== "string") return unread;
  const { helpSessionService } = await getHelpSessionService();
  const launch = helpSessionService.launchOfToken(token, projectId);
  if (!launch) return unread;
  const [{ resolveAssistantLaunchPresetLive }, { projectStore }] = await Promise.all([
    import("../../services/assistants/assistantPreset.js"),
    import("../../services/ProjectStore.js"),
  ]);
  const resolved = await resolveAssistantLaunchPresetLive({
    projectId,
    projectPath: projectStore.getProjectById(projectId)?.path,
    agentId: launch.agentId,
    ...(agentSessionId ? { agentSessionId } : {}),
  });
  if (resolved.status === "refused") return resolved;
  const { presetId, accountId } = resolved.launch;
  helpSessionService.holdLaunchToPreset(token, {
    ...(presetId !== undefined && { presetId }),
    ...(agentSessionId && !resolved.recorded && { unrecorded: agentSessionId }),
  });
  return {
    status: "ok",
    ...(presetId !== undefined && { presetId }),
    ...(accountId !== undefined && { accountId }),
    recorded: resolved.recorded,
  };
}

async function handleRestorePendingHibernation(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  claimId: string,
  rawSlot?: number
): Promise<boolean> {
  if (typeof projectId !== "string" || !projectId) return false;
  if (typeof claimId !== "string" || !claimId) return false;
  // Same cross-project guard as the peek/take handlers. The entry itself never
  // crosses the bridge — main restores from its own take-side stash — so this
  // only has to establish that the caller is the view that took it.
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(
      "[help] restorePendingHibernation: projectId mismatch — refusing cross-project restore",
      { requested: projectId, fromView: ctx.projectId, webContentsId: ctx.webContentsId }
    );
    return false;
  }
  const slot = resolveSlot(rawSlot);
  if (slot === null) return false;
  const { helpSessionService } = await getHelpSessionService();
  return helpSessionService.restorePendingHibernation(projectId, slot, claimId, ctx.webContentsId);
}

/**
 * The user explicitly discarded a lane's conversation — Stop, Restart
 * conversation, or closing its tab (#13205). The only renderer path that clears
 * a lane's durable resume pointer; CLI exits and crashes leave it in place.
 */
export async function handleDiscardConversation(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot?: number,
  /** A clear starts the lane over, still kept running across restarts (#18177). */
  options?: { keepRunningChoice?: boolean }
): Promise<void> {
  // A global session's conversation is its own service's to forget (#18177).
  if (typeof projectId !== "string" || !projectId || isGlobalAssistantId(projectId)) return;
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(
      "[help] discardConversation: projectId mismatch — refusing cross-project discard",
      { requested: projectId, fromView: ctx.projectId, webContentsId: ctx.webContentsId }
    );
    return;
  }
  const slot = resolveSlot(rawSlot);
  if (slot === null) return;
  const { helpSessionService } = await getHelpSessionService();
  await helpSessionService.discardConversation(
    projectId,
    slot,
    options?.keepRunningChoice === true ? { keepRunningChoice: true } : undefined
  );
}

/** What the kept-conversations dialog shows of one stopped lane (#18358). */
/**
 * The sender's project's stopped lanes that keep a conversation (#18358), for
 * the person to look over and let go of. Another project's are never read.
 */
export async function handleListKeptConversations(
  ctx: import("../types.js").IpcContext,
  projectId: string
): Promise<import("../../../shared/types/ipc/help.js").KeptConversationRow[]> {
  if (typeof projectId !== "string" || !projectId || isGlobalAssistantId(projectId)) return [];
  if (!ctx.projectId || ctx.projectId !== projectId) return [];
  const { helpSessionService } = await getHelpSessionService();
  return helpSessionService.listStoppedKeptLanes(projectId);
}

/**
 * The preferences the person's Assistants keep (#18415): every project's, and
 * the project the asking view shows. Settings is where they are read, edited
 * and removed.
 */
export async function handleListKeptPreferences(
  ctx: import("../types.js").IpcContext,
  projectId: string | null
): Promise<import("../../../shared/types/assistantKeptPreferences.js").KeptPreferencesListing> {
  const store = await import("../../services/AssistantKeptPreferences.js");
  return readKeptPreferencesListing(store, keptPreferencesProject(ctx, projectId));
}

function keptPreferencesProject(
  ctx: import("../types.js").IpcContext,
  projectId: unknown
): string | null {
  if (typeof projectId !== "string" || !projectId || isGlobalAssistantId(projectId)) return null;
  // Only the project the asking view shows: a stale view never reaches another's.
  return ctx.projectId === projectId ? projectId : null;
}

async function readKeptPreferencesListing(
  store: typeof import("../../services/AssistantKeptPreferences.js"),
  projectId: string | null
): Promise<import("../../../shared/types/assistantKeptPreferences.js").KeptPreferencesListing> {
  const [global, project] = await Promise.all([
    store.readKeptPreferences({ scope: "global", projectId: null }),
    projectId === null
      ? Promise.resolve(null)
      : store.readKeptPreferences({ scope: "project", projectId }),
  ]);
  return { global, project };
}

/**
 * The person edited or removed a kept preference in Settings (#18415). The
 * store is the one source every session is provisioned from, so a removal
 * here is what every later session sees.
 */
export async function handleEditKeptPreference(
  ctx: import("../types.js").IpcContext,
  scope: import("../../../shared/types/assistantKeptPreferences.js").KeptPreferenceScope,
  projectId: string | null,
  edit: import("../../../shared/types/assistantKeptPreferences.js").KeptPreferenceEdit
): Promise<import("../../../shared/types/assistantKeptPreferences.js").KeptPreferenceEditResult> {
  const invalid = {
    status: "refused",
    reason: "invalid",
    message: "That change can't be made.",
  } as const;
  const project = keptPreferencesProject(ctx, projectId);
  if (scope !== "global" && (scope !== "project" || project === null)) return invalid;
  if (
    typeof edit !== "object" ||
    edit === null ||
    typeof edit.id !== "string" ||
    typeof edit.keptAt !== "number" ||
    (edit.kind !== "delete" && (edit.kind !== "update" || typeof edit.text !== "string"))
  ) {
    return invalid;
  }
  const store = await import("../../services/AssistantKeptPreferences.js");
  const bucket = { scope, projectId: scope === "global" ? null : project };
  try {
    if (edit.kind === "delete") await store.deleteKeptPreference(bucket, edit.id, edit.keptAt);
    else await store.updateKeptPreference(bucket, edit.id, edit.text, Date.now(), edit.keptAt);
  } catch (err) {
    if (err instanceof store.KeptPreferenceError) {
      return { status: "refused", reason: err.reason, message: err.message };
    }
    logger.warn(`Couldn't edit a kept preference: ${formatErrorMessage(err, "unknown error")}`);
    return {
      status: "refused",
      reason: "error",
      message: formatErrorMessage(err, "Couldn't save the change."),
    };
  }
  // The change is made: a read that fails now must not report it as refused.
  try {
    return { status: "ok", listing: await readKeptPreferencesListing(store, project) };
  } catch {
    return { status: "ok", listing: null };
  }
}

/**
 * The person let go of a stopped lane's kept conversation from the panel
 * (#18358): cleared as closing its tab would, only while the lane still keeps
 * the conversation the dialog showed them.
 */
export async function handleForgetKeptConversation(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot: number,
  expected: { agentId: string; agentSessionId: string; capturedAt: number; revision: number }
): Promise<
  { status: "forgotten" } | { status: "refused"; reason: "none" | "running" | "busy" | "changed" }
> {
  const refusedNone = { status: "refused", reason: "none" } as const;
  if (typeof projectId !== "string" || !projectId || isGlobalAssistantId(projectId)) {
    return refusedNone;
  }
  if (!ctx.projectId || ctx.projectId !== projectId) return refusedNone;
  // A discard names its lane: an omitted one is never read as lane 0.
  const slot = rawSlot === undefined ? null : resolveSlot(rawSlot);
  if (
    slot === null ||
    typeof expected !== "object" ||
    expected === null ||
    typeof expected.agentId !== "string" ||
    typeof expected.agentSessionId !== "string" ||
    typeof expected.capturedAt !== "number" ||
    typeof expected.revision !== "number"
  ) {
    return refusedNone;
  }
  const { helpSessionService } = await getHelpSessionService();
  return helpSessionService.forgetKeptLane(projectId, slot, {
    agentId: expected.agentId,
    agentSessionId: expected.agentSessionId,
    capturedAt: expected.capturedAt,
    revision: expected.revision,
  });
}

/** A lane of the sender's own project, or null when it names another or no lane. */
function ownLane(
  ctx: import("../types.js").IpcContext,
  projectId: unknown,
  rawSlot: unknown,
  what: string
): { projectId: string; slot: number } | null {
  // A global session is set through its own channel, from a window (#18177).
  if (typeof projectId !== "string" || !projectId || isGlobalAssistantId(projectId)) return null;
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn(`[help] ${what}: projectId mismatch — refusing a cross-project call`, {
      requested: projectId,
      fromView: ctx.projectId,
      webContentsId: ctx.webContentsId,
    });
    return null;
  }
  const slot = resolveSlot(rawSlot);
  return slot === null ? null : { projectId, slot };
}

/** Whether the person chose to keep a lane of this project running across restarts (#18177). */
export async function handleGetKeepRunning(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot?: number
): Promise<boolean> {
  const lane = ownLane(ctx, projectId, rawSlot, "getKeepRunning");
  if (!lane) return false;
  const { helpSessionService } = await getHelpSessionService();
  await helpSessionService.whenPendingHibernationStoreWired();
  return helpSessionService.isLaneKeptRunning(lane.projectId, lane.slot);
}

/**
 * Keep a lane of this project running across restarts, or stop keeping it
 * (#18177). Answers with the choice now held; refused when it wasn't saved,
 * though the choice is held and saved again with the next write.
 */
export async function handleSetKeepRunning(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  rawSlot: number,
  keep: boolean
): Promise<boolean> {
  const lane = ownLane(ctx, projectId, rawSlot, "setKeepRunning");
  if (!lane || typeof keep !== "boolean") return false;
  const { helpSessionService } = await getHelpSessionService();
  if (!(await helpSessionService.setLaneKeepRunning(lane.projectId, lane.slot, keep))) {
    throw keepRunningNotSaved();
  }
  return helpSessionService.isLaneKeptRunning(lane.projectId, lane.slot);
}

async function handleReportPanelOpen(
  ctx: import("../types.js").IpcContext,
  projectId: string,
  isOpen: boolean,
  /**
   * Whether the panel is actually ON SCREEN. Focus mode parks it off-canvas
   * with `isOpen` left true, and a parked assistant is one the project tallies
   * must stop reporting. Optional so an older renderer (or a caller that has
   * only the one fact) still reports exactly what it always did.
   */
  isVisible?: boolean
): Promise<void> {
  if (typeof projectId !== "string" || !projectId) return;
  if (typeof isOpen !== "boolean") return;
  const visible = typeof isVisible === "boolean" ? isVisible : isOpen;
  // Same cross-project guard as the hibernation handlers: only the renderer
  // bound to this project's webContents may report its panel state. A
  // mismatched report would let one view's open-state drive another's
  // cold-resume decision (#10815).
  if (!ctx.projectId || ctx.projectId !== projectId) {
    console.warn("[help] reportPanelOpen: projectId mismatch — refusing cross-project report", {
      requested: projectId,
      fromView: ctx.projectId,
      webContentsId: ctx.webContentsId,
    });
    return;
  }
  const { helpSessionService } = await getHelpSessionService();
  if (!helpSessionService.reportPanelOpen(projectId, isOpen, visible)) return;
  // Visibility moved, and nothing else will notice: the stats poll is driven by
  // agent, terminal and snooze events, none of which fire when a panel slides
  // away. Without this the row keeps reporting a hidden assistant until the
  // next tick — and a switcher opened inside that window freezes its band
  // membership around the stale answer.
  const { getProjectStatsService } = await import("./projectCrud/stats.js");
  const stats = getProjectStatsService();
  if (stats?.isStarted) stats.refresh();
}

export const helpNamespace = defineIpcNamespace({
  name: "help",
  ops: {
    getFolderPath: op(HELP_METHOD_CHANNELS.getFolderPath, handleGetFolderPath),
    openAssistantContentFolder: op(
      HELP_METHOD_CHANNELS.openAssistantContentFolder,
      handleOpenAssistantContentFolder
    ),
    markTerminal: op(HELP_METHOD_CHANNELS.markTerminal, handleMarkTerminal),
    unmarkTerminal: op(HELP_METHOD_CHANNELS.unmarkTerminal, handleUnmarkTerminal),
    provisionSession: op(HELP_METHOD_CHANNELS.provisionSession, handleProvisionSession, {
      withContext: true,
    }),
    resolveLaunchPreset: op(HELP_METHOD_CHANNELS.resolveLaunchPreset, handleResolveLaunchPreset, {
      withContext: true,
    }),
    revokeSession: op(HELP_METHOD_CHANNELS.revokeSession, handleRevokeSession),
    ensureGlobalAssistant: op(
      HELP_METHOD_CHANNELS.ensureGlobalAssistant,
      globalAssistant.handleEnsureGlobalAssistant,
      { withContext: true }
    ),
    getGlobalAssistantState: op(
      HELP_METHOD_CHANNELS.getGlobalAssistantState,
      globalAssistant.handleGetGlobalAssistantState
    ),
    listGlobalAssistantSessions: op(
      HELP_METHOD_CHANNELS.listGlobalAssistantSessions,
      globalAssistant.handleListGlobalAssistantSessions
    ),
    startNewGlobalAssistant: op(
      HELP_METHOD_CHANNELS.startNewGlobalAssistant,
      globalAssistant.handleStartNewGlobalAssistant,
      { withContext: true }
    ),
    setGlobalAssistantCoordinator: op(
      HELP_METHOD_CHANNELS.setGlobalAssistantCoordinator,
      globalAssistant.handleSetGlobalAssistantCoordinator,
      { withContext: true }
    ),
    setGlobalAssistantKeepRunning: op(
      HELP_METHOD_CHANNELS.setGlobalAssistantKeepRunning,
      globalAssistant.handleSetGlobalAssistantKeepRunning,
      { withContext: true }
    ),
    attachGlobalAssistant: op(
      HELP_METHOD_CHANNELS.attachGlobalAssistant,
      globalAssistant.handleAttachGlobalAssistant,
      { withContext: true }
    ),
    detachGlobalAssistant: op(
      HELP_METHOD_CHANNELS.detachGlobalAssistant,
      globalAssistant.handleDetachGlobalAssistant,
      { withContext: true }
    ),
    claimGlobalAssistantInput: op(
      HELP_METHOD_CHANNELS.claimGlobalAssistantInput,
      globalAssistant.handleClaimGlobalAssistantInput,
      { withContext: true }
    ),
    releaseGlobalAssistantInput: op(
      HELP_METHOD_CHANNELS.releaseGlobalAssistantInput,
      globalAssistant.handleReleaseGlobalAssistantInput,
      { withContext: true }
    ),
    setGlobalAssistantInputEligible: op(
      HELP_METHOD_CHANNELS.setGlobalAssistantInputEligible,
      globalAssistant.handleSetGlobalAssistantInputEligible,
      { withContext: true }
    ),
    restartGlobalAssistant: op(
      HELP_METHOD_CHANNELS.restartGlobalAssistant,
      globalAssistant.handleRestartGlobalAssistant,
      { withContext: true }
    ),
    canRunGlobalAssistant: op(
      HELP_METHOD_CHANNELS.canRunGlobalAssistant,
      globalAssistant.handleCanRunGlobalAssistant,
      { withContext: true }
    ),
    replaceGlobalAssistant: op(
      HELP_METHOD_CHANNELS.replaceGlobalAssistant,
      globalAssistant.handleReplaceGlobalAssistant,
      { withContext: true }
    ),
    listGlobalAssistantPastSessions: op(
      HELP_METHOD_CHANNELS.listGlobalAssistantPastSessions,
      globalAssistant.handleListGlobalAssistantPastSessions,
      { withContext: true }
    ),
    resumeGlobalAssistantConversation: op(
      HELP_METHOD_CHANNELS.resumeGlobalAssistantConversation,
      globalAssistant.handleResumeGlobalAssistantConversation,
      { withContext: true }
    ),
    discardGlobalAssistant: op(
      HELP_METHOD_CHANNELS.discardGlobalAssistant,
      globalAssistant.handleDiscardGlobalAssistant,
      { withContext: true }
    ),
    cancelGlobalAssistantLaunch: op(
      HELP_METHOD_CHANNELS.cancelGlobalAssistantLaunch,
      globalAssistant.handleCancelGlobalAssistantLaunch,
      { withContext: true }
    ),
    getWindowGlobalAssistantPanel: op(
      HELP_METHOD_CHANNELS.getWindowGlobalAssistantPanel,
      globalAssistant.handleGetWindowGlobalAssistantPanel,
      { withContext: true }
    ),
    reportWindowGlobalAssistantPanel: op(
      HELP_METHOD_CHANNELS.reportWindowGlobalAssistantPanel,
      globalAssistant.handleReportWindowGlobalAssistantPanel,
      { withContext: true }
    ),
    getPinnedActionContext: op(
      HELP_METHOD_CHANNELS.getPinnedActionContext,
      handleGetPinnedActionContext,
      { withContext: true }
    ),
    peekPendingHibernation: op(
      HELP_METHOD_CHANNELS.peekPendingHibernation,
      handlePeekPendingHibernation,
      { withContext: true }
    ),
    takePendingHibernation: op(
      HELP_METHOD_CHANNELS.takePendingHibernation,
      handleTakePendingHibernation,
      { withContext: true }
    ),
    listPendingHibernationSlots: op(
      HELP_METHOD_CHANNELS.listPendingHibernationSlots,
      handleListPendingHibernationSlots,
      { withContext: true }
    ),
    adoptDetachedSession: op(
      HELP_METHOD_CHANNELS.adoptDetachedSession,
      handleAdoptDetachedSession,
      { withContext: true }
    ),
    restorePendingHibernation: op(
      HELP_METHOD_CHANNELS.restorePendingHibernation,
      handleRestorePendingHibernation,
      { withContext: true }
    ),
    discardConversation: op(HELP_METHOD_CHANNELS.discardConversation, handleDiscardConversation, {
      withContext: true,
    }),
    listKeptConversations: op(
      HELP_METHOD_CHANNELS.listKeptConversations,
      handleListKeptConversations,
      { withContext: true }
    ),
    forgetKeptConversation: op(
      HELP_METHOD_CHANNELS.forgetKeptConversation,
      handleForgetKeptConversation,
      { withContext: true }
    ),
    listKeptPreferences: op(HELP_METHOD_CHANNELS.listKeptPreferences, handleListKeptPreferences, {
      withContext: true,
    }),
    editKeptPreference: op(HELP_METHOD_CHANNELS.editKeptPreference, handleEditKeptPreference, {
      withContext: true,
    }),
    getKeepRunning: op(HELP_METHOD_CHANNELS.getKeepRunning, handleGetKeepRunning, {
      withContext: true,
    }),
    setKeepRunning: op(HELP_METHOD_CHANNELS.setKeepRunning, handleSetKeepRunning, {
      withContext: true,
    }),
    listPastSessions: op(HELP_METHOD_CHANNELS.listPastSessions, handleListPastSessions, {
      withContext: true,
    }),
    getStarterPrompts: op(HELP_METHOD_CHANNELS.getStarterPrompts, handleGetStarterPrompts, {
      withContext: true,
    }),
    reportPanelOpen: op(HELP_METHOD_CHANNELS.reportPanelOpen, handleReportPanelOpen, {
      withContext: true,
    }),
  },
});

/** Between looks at a view that has loaded but can't list its actions yet. */
const VIEW_NOT_LISTING_RETRY_MS = 2_000;

function localViewIsUp(handle: number): boolean {
  const view = webContents.fromId(handle);
  return (
    view !== undefined &&
    !view.isDestroyed() &&
    !view.isCrashed() &&
    !view.isLoadingMainFrame() &&
    // A crash loop leaves the recovery page in the same view, still bound to
    // its project, and it can answer none of an assistant's calls.
    isMainAppRoute(view.getURL())
  );
}

/**
 * A view of a project coming back takes over that project's detached
 * assistants at once (#13389), its panel open or not: another machine's, or
 * since #13511 one of this machine's own windows. Until then the assistant's
 * Daintree tools run on the host with no view, and a change is refused while
 * someone drives the project, so an assistant left working, or one other
 * machines' assistants are messaging, would be held back until someone opened
 * its panel. Nothing launches. Only the view that drives the project takes
 * one (see `detachedAdoptionDriver`): with Host mode off, this machine's
 * window of it (#18165). The service re-checks everything under the lane's
 * lock.
 */
function installDetachedAssistantAdoption(): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let uninstalled = false;
  const retryLater = (): void => {
    if (uninstalled) return;
    retry ??= setTimeout(() => {
      retry = undefined;
      loadedHelpSessionService()?.noteViewReady();
    }, VIEW_NOT_LISTING_RETRY_MS);
    retry.unref?.();
  };
  // A window here whose renderer crashed or is reloading keeps its id, but
  // has nothing to run the assistant's calls yet; its load finishing runs
  // this again (`noteViewReady`).
  const endpointsFor = (projectId: string): ClientEndpoint[] =>
    getEndpointRegistry()
      .getForProject(projectId)
      .filter((endpoint) => endpoint.kind === "remote-view" || localViewIsUp(endpoint.handle));
  const uninstall = installDetachedAdoption({
    detachedProjects: () => loadedHelpSessionService()?.detachedProjectIds() ?? [],
    endpointsFor,
    drivingEndpointId: (projectId) =>
      detachedAdoptionDriver(resolveMcpDriveTarget(projectId), endpointsFor(projectId)),
    detachedSlots: (projectId) => loadedHelpSessionService()?.detachedSlots(projectId) ?? [],
    adopt: async (projectId, slot, endpoint) => {
      const { helpSessionService } = await getHelpSessionService();
      const view = isRemoteEndpointHandle(endpoint.handle)
        ? undefined
        : webContents.fromId(endpoint.handle);
      const windowId = view ? getWindowForWebContents(view)?.id : undefined;
      // Taking it over cuts its connection and sends its next listing to this
      // view, so until the view can answer one the assistant keeps the
      // host's tools it has (#18553).
      if (view) {
        const { mcpServerService } = await import("../../services/McpServerService.js");
        if (!(await mcpServerService.viewListsActions(endpoint.handle))) {
          retryLater();
          return { status: "occupied" };
        }
        // Asking took time: the view may have closed, moved or stopped driving.
        if (
          uninstalled ||
          endpoint.isClosed() ||
          endpoint.projectId !== projectId ||
          detachedAdoptionDriver(resolveMcpDriveTarget(projectId), endpointsFor(projectId)) !==
            endpoint.endpointId
        ) {
          return { status: "occupied" };
        }
      }
      return helpSessionService.adoptDetachedSession(
        projectId,
        slot,
        endpoint.handle,
        probeAssistantTerminal,
        { keepRestoreIntent: true, ...(windowId !== undefined ? { windowId } : {}) }
      );
    },
    release: async (endpoint, projectId, adopted) => {
      const { helpSessionService } = await getHelpSessionService();
      // As the IPC path does: closed, back to detached; moved, never kept by another project.
      if (endpoint.kind !== "remote-view") {
        if (endpoint.isClosed()) await helpSessionService.revokeByWebContentsId(endpoint.handle);
      } else if (endpoint.isClosed()) {
        await detachRemoteViewSessions(helpSessionService, endpoint, {
          cause: endpoint.closeCause ?? null,
        });
      } else if (endpoint.projectId !== projectId) {
        await helpSessionService.revokeSession(adopted.lane.sessionId);
      }
    },
    adopted: (endpoint, projectId, slot, adopted) => {
      // A window here going is its WebContents going, which main already
      // follows; a remote view's endpoint is watched from here.
      const service = loadedHelpSessionService();
      if (service && endpoint.kind === "remote-view") {
        trackRemoteViewSessions(service, endpoint, projectId);
      }
      logger.info("A returning view took over its project's running assistant", {
        ...remoteViewFields(endpoint, { cause: null }),
        slot,
        helpSessionId: adopted.lane.sessionId,
      });
    },
    onChange: (listener) => {
      // Host-mode routing turning on or off, and in Host mode every change of
      // who drives: a returning Shell gets the lease back after its view
      // attaches, and with routing off this machine's window drives instead.
      const offDriveTarget = onMcpDriveTargetChange(listener);
      const offRegistry = getEndpointRegistry().onChange(listener);
      // An assistant left with no view while someone already drives its
      // project. Watched from the moment the service loads, which is before it
      // can hold an assistant, so nothing is missed by not loading it here.
      let offDetached: (() => void) | null = null;
      const cancelWatch = whenHelpSessionServiceLoads((helpSessionService) => {
        offDetached = helpSessionService.addLaneDetachedListener(listener);
      });
      return () => {
        cancelWatch();
        offRegistry();
        offDriveTarget();
        offDetached?.();
      };
    },
    onFailure: (err) => {
      logger.warn("Taking over a returning view's assistant failed", {
        reason: formatErrorMessage(err, "adopt failed"),
      });
    },
  });
  return () => {
    uninstalled = true;
    clearTimeout(retry);
    uninstall();
  };
}

/**
 * Every view drops its mirror of a kept conversation forgotten on purpose
 * (#18358), whichever project it shows: the mirror is one store every view
 * persists into, so any view holding the entry can take it off disk.
 */
function installKeptConversationForgottenBroadcast(): () => void {
  let off: (() => void) | null = null;
  const cancelWatch = whenHelpSessionServiceLoads((helpSessionService) => {
    off = helpSessionService.addKeptLaneForgottenListener((projectId, slot, conversation) => {
      broadcastToRenderer(CHANNELS.HELP_KEPT_CONVERSATION_FORGOTTEN, {
        projectId,
        slot,
        ...conversation,
      });
    });
  });
  return () => {
    cancelWatch();
    off?.();
  };
}

export function registerHelpHandlers(): () => void {
  const unregister = helpNamespace.register();
  const offAdoption = installDetachedAssistantAdoption();
  const offForgotten = installKeptConversationForgottenBroadcast();
  return () => {
    offForgotten();
    offAdoption();
    unregister();
  };
}
