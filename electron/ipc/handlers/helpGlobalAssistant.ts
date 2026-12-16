import { z } from "zod";
import { AppError } from "../../utils/errorTypes.js";
import type { IpcContext } from "../types.js";
import type {
  GlobalAssistantAttachment,
  GlobalAssistantConversationResume,
  GlobalAssistantPastSessions,
  GlobalAssistantReplacement,
  GlobalAssistantView,
  WindowGlobalAssistantPanel,
} from "../../../shared/types/ipc/help.js";
import {
  AssistantHandoffPromptSchema,
  isUsableHandoff,
} from "../../../shared/utils/assistantHandoff.js";
import type { AgentState } from "../../../shared/types/agent.js";
import { AgentDirectorySubjectSchema } from "../../../shared/types/agentDirectory.js";
import { LOCAL_HOST_ID, isLocalHostId } from "../../../shared/types/remoteHosts.js";
import { events } from "../../services/events.js";
import type { GlobalAssistantService } from "../../services/GlobalAssistantService.js";
import {
  getGlobalAssistantService,
  globalAssistantCoordinatorSlot,
  globalAssistantSuccessorSlot,
  handGlobalAssistantCoordination,
  joinNewGlobalAssistantLaunch,
  listGlobalAssistantPastSessions,
  resumeGlobalAssistantConversation,
  setGlobalAssistantKeepRunning,
  startNewGlobalAssistantSession,
  stopGlobalAssistantSession,
  whenGlobalAssistantSessionsReadable,
} from "../../services/globalAssistant.js";
import {
  GLOBAL_ASSISTANT_SLOT,
  GLOBAL_ASSISTANT_SLOTS,
  isGlobalAssistantSlot,
  type GlobalAssistantSlot,
} from "../../../shared/config/globalAssistant.js";
import { getPtyClient } from "../../window/serviceRefs.js";
import { getWindowRegistry } from "../../window/windowRef.js";
import type { ProjectViewManager } from "../../window/ProjectViewManager.js";
import { CHANNELS } from "../channels.js";
import { broadcastToRenderer } from "../utils.js";

/**
 * The global assistant's window-facing surface (#14159). Every call is made by
 * a window; none can name another window's attachment, and none returns the
 * session's credentials. Attaching to a session that is not running is
 * allowed — the panel shows the empty state and asks to start it.
 *
 * Every call names the session it is for by its slot (#18142), the first one
 * when it names none, so a window acts only on the session it shows.
 */

/**
 * The state with the exact subject a view watches the run by. The PTY's launch
 * generation, not the lifecycle's, is what the terminal watch checks.
 */
export function globalAssistantView(service: GlobalAssistantService): GlobalAssistantView {
  const state = service.getState();
  const incarnation = runIncarnation(service);
  const seen = observed.get(service);
  return {
    ...state,
    subject:
      state.terminalId && incarnation !== null
        ? {
            hostId: LOCAL_HOST_ID,
            scope: { kind: "global" },
            terminalId: state.terminalId,
            incarnation,
          }
        : null,
    // Seen on an earlier PTY under the same id, it says nothing of this one.
    agentState:
      seen && seen.terminalId === state.terminalId && seen.incarnation === incarnation
        ? seen.agentState
        : null,
  };
}

/** The running session's PTY launch generation; null while nothing runs. */
function runIncarnation(service: GlobalAssistantService): number | null {
  const { phase, terminalId } = service.getState();
  return phase === "running" && terminalId
    ? (getPtyClient()?.getLiveGeneration(terminalId) ?? null)
    : null;
}

/** What the run's terminal was last seen doing, and on which PTY. */
interface Observation {
  terminalId: string;
  incarnation: number;
  agentState: AgentState;
}

const observed = new WeakMap<GlobalAssistantService, Observation>();
const published = new WeakSet<GlobalAssistantService>();

/**
 * The service, with every change of it told to the windows: who holds input
 * moves under a window without it asking, and it must hear so at once.
 *
 * So does what its terminal is seen doing, which a window shows on the scope
 * switch without attaching. Every transition reaches main whoever is
 * watching; a run already going when this is first wired, or respawned by a
 * PTY host recovery, is read once off its terminal to start from.
 */
function service(slot: GlobalAssistantSlot = GLOBAL_ASSISTANT_SLOT): GlobalAssistantService {
  const instance = getGlobalAssistantService(slot);
  if (!published.has(instance)) {
    published.add(instance);
    const publish = () =>
      broadcastToRenderer(CHANNELS.HELP_GLOBAL_ASSISTANT_CHANGED, globalAssistantView(instance));
    // Bumped by every transition seen, so a read that left before one can't undo it.
    let transitions = 0;
    let reading: string | null = null;
    const seed = () => {
      const { terminalId } = instance.getState();
      const incarnation = runIncarnation(instance);
      const pty = getPtyClient();
      if (!pty || !terminalId || incarnation === null) return;
      const seen = observed.get(instance);
      if (seen?.terminalId === terminalId && seen.incarnation === incarnation) return;
      const key = `${terminalId}:${incarnation}`;
      if (reading === key) return;
      reading = key;
      const since = transitions;
      void pty.getTerminalAsync(terminalId).then(
        (info) => {
          if (reading === key) reading = null;
          if (transitions !== since || !info?.agentState) return;
          if (instance.getState().terminalId !== terminalId) return;
          if (runIncarnation(instance) !== incarnation) return;
          observed.set(instance, { terminalId, incarnation, agentState: info.agentState });
          publish();
        },
        () => {
          if (reading === key) reading = null;
        }
      );
    };
    instance.onChange(() => {
      publish();
      seed();
    });
    // A PTY host recovery respawns the run's terminal under a new launch
    // generation with no lifecycle change: the subject a view watches moves.
    getPtyClient()?.on("spawn-result", (id: string) => {
      if (id !== instance.getState().terminalId) return;
      publish();
      seed();
    });
    events.on("agent:state-changed", ({ terminalId, state }) => {
      if (!terminalId || terminalId !== instance.getState().terminalId) return;
      const incarnation = runIncarnation(instance);
      if (incarnation === null) return;
      transitions++;
      observed.set(instance, { terminalId, incarnation, agentState: state });
      publish();
    });
    seed();
  }
  return instance;
}

function requireWindow(ctx: IpcContext): { webContentsId: number; windowId: number } {
  if (!ctx.senderWindow) {
    throw new AppError({
      code: "UNSUPPORTED",
      message: "The global assistant is shown by a window of this machine.",
    });
  }
  return { webContentsId: ctx.webContentsId, windowId: ctx.senderWindow.id };
}

function requireId(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new AppError({ code: "VALIDATION", message: "An attachment id is required." });
  }
  return value;
}

function requireSlot(value: unknown): GlobalAssistantSlot {
  if (value === undefined) return GLOBAL_ASSISTANT_SLOT;
  if (!isGlobalAssistantSlot(value)) {
    throw new AppError({ code: "VALIDATION", message: "Invalid global assistant session." });
  }
  return value;
}

function requireEligible(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new AppError({ code: "VALIDATION", message: "Whether the view can type is required." });
  }
  return value;
}

/**
 * Start the session, or resume the conversation it last left. With
 * `launchGeneration`, only join the launch a new session began then (#18142):
 * one that ended or was stopped meanwhile is never started again here.
 */
export async function handleEnsureGlobalAssistant(
  ctx: IpcContext,
  slot?: number,
  launchGeneration?: number
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const at = requireSlot(slot);
  const instance = service(at);
  if (launchGeneration === undefined) {
    await instance.ensureSession();
  } else {
    if (!Number.isSafeInteger(launchGeneration)) {
      throw new AppError({ code: "VALIDATION", message: "Invalid generation" });
    }
    await joinNewGlobalAssistantLaunch(at, launchGeneration);
    // Joined late, after a clear or stop moved the session on: that run isn't the one asked about.
    if (instance.getState().generation !== launchGeneration) {
      throw new AppError({
        code: "CANCELLED",
        message: "The global assistant session moved on since it started.",
      });
    }
  }
  return globalAssistantView(instance);
}

export async function handleGetGlobalAssistantState(slot?: number): Promise<GlobalAssistantView> {
  const at = requireSlot(slot);
  // Answered once a kept conversation can be read, so the session isn't told free when it isn't.
  await whenGlobalAssistantSessionsReadable();
  return globalAssistantView(service(at));
}

/** Every session the machine may hold, first session first, running or not. */
export async function handleListGlobalAssistantSessions(): Promise<GlobalAssistantView[]> {
  await whenGlobalAssistantSessionsReadable();
  return GLOBAL_ASSISTANT_SLOTS.map((slot) => globalAssistantView(service(slot)));
}

/**
 * Start a new session on the agent the person chose (#18142), in the first
 * the machine has free; refused with the reason once every one is in use. Answers
 * as soon as the session is claimed: the window shows it starting, and joins
 * its launch with an ensure quoting that session and generation.
 */
export async function handleStartNewGlobalAssistant(
  ctx: IpcContext,
  agentId: string
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  if (typeof agentId !== "string" || !agentId) {
    throw new AppError({ code: "VALIDATION", message: "An agent is required." });
  }
  const instance = await startNewGlobalAssistantSession(agentId);
  return globalAssistantView(service(instance.slot));
}

/**
 * `eligible` says whether the attaching view could type to the run now; one
 * that can't (Canopy covers it) is never handed input that nobody holds.
 */
export async function handleAttachGlobalAssistant(
  ctx: IpcContext,
  eligible?: boolean,
  slot?: number
): Promise<GlobalAssistantAttachment> {
  const { webContentsId, windowId } = requireWindow(ctx);
  const canType = eligible === undefined ? true : requireEligible(eligible);
  // Attached at once, with no await a closing view could slip through: the
  // session says its state again once its kept conversation can be read.
  const instance = service(requireSlot(slot));
  const attachmentId = instance.attach(webContentsId, windowId, canType);
  return { attachmentId, state: globalAssistantView(instance) };
}

/** The attachment's view can, or can no longer, type to the run; it may fill a vacancy. */
export async function handleSetGlobalAssistantInputEligible(
  ctx: IpcContext,
  attachmentId: string,
  eligible: boolean,
  slot?: number
): Promise<void> {
  const { webContentsId } = requireWindow(ctx);
  service(requireSlot(slot)).setEligible(
    requireId(attachmentId),
    webContentsId,
    requireEligible(eligible)
  );
}

export async function handleDetachGlobalAssistant(
  ctx: IpcContext,
  attachmentId: string,
  slot?: number
): Promise<void> {
  const { webContentsId } = requireWindow(ctx);
  service(requireSlot(slot)).detach(requireId(attachmentId), webContentsId);
}

export async function handleClaimGlobalAssistantInput(
  ctx: IpcContext,
  attachmentId: string,
  /** Move it only from this attachment of the same view, while it still holds it. */
  from?: string,
  slot?: number
): Promise<GlobalAssistantView> {
  const { webContentsId } = requireWindow(ctx);
  const instance = service(requireSlot(slot));
  instance.claimInput(
    requireId(attachmentId),
    webContentsId,
    from === undefined ? undefined : requireId(from)
  );
  return globalAssistantView(instance);
}

export async function handleReleaseGlobalAssistantInput(
  ctx: IpcContext,
  attachmentId: string,
  slot?: number
): Promise<GlobalAssistantView> {
  const { webContentsId } = requireWindow(ctx);
  const instance = service(requireSlot(slot));
  instance.releaseInput(requireId(attachmentId), webContentsId);
  return globalAssistantView(instance);
}

/**
 * A confirmation names the run it was asked about: one answered after that run
 * was already replaced must not end its successor.
 */
function requireGeneration(instance: GlobalAssistantService, expected: unknown): void {
  if (expected === undefined) return;
  if (!Number.isSafeInteger(expected)) {
    throw new AppError({ code: "VALIDATION", message: "Invalid generation" });
  }
  if (instance.getState().generation !== expected) {
    throw new AppError({
      code: "STALE_GENERATION",
      message: "The global assistant changed since this was asked",
      userMessage: "The global assistant changed since you asked. Nothing was stopped.",
    });
  }
}

export async function handleRestartGlobalAssistant(
  ctx: IpcContext,
  expectedGeneration?: number,
  slot?: number
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const instance = service(requireSlot(slot));
  requireGeneration(instance, expectedGeneration);
  await instance.restart();
  return globalAssistantView(instance);
}

/**
 * Whether a hand-off to `agentId` could replace the run (#18140), asked before
 * the person is, so they're never asked about one main would refuse.
 */
export async function handleCanRunGlobalAssistant(
  ctx: IpcContext,
  agentId: string
): Promise<boolean> {
  requireWindow(ctx);
  if (typeof agentId !== "string" || !agentId || agentId.length > 64) return false;
  return service().canRun(agentId);
}

const GlobalAssistantReplacementSchema = z.object({
  agentId: z.string().min(1).max(64),
  prompt: AssistantHandoffPromptSchema.refine(isUsableHandoff),
  expected: z.object({
    generation: z.number().int().nonnegative(),
    phase: z.enum(["absent", "launching", "running"]),
  }),
  slot: z.literal(GLOBAL_ASSISTANT_SLOTS).optional(),
});

/**
 * Replace the run with one on another agent that starts from a hand-off
 * (#18140), once the person approved it in this window. The run they were
 * shown is named, so an answer given after it changed replaces nothing.
 */
export async function handleReplaceGlobalAssistant(
  ctx: IpcContext,
  replacement: GlobalAssistantReplacement
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const parsed = GlobalAssistantReplacementSchema.safeParse(replacement);
  if (!parsed.success) {
    throw new AppError({ code: "VALIDATION", message: "Invalid global assistant replacement." });
  }
  const { agentId, prompt, expected } = parsed.data;
  // The session that coordinated when the person was asked (#18143): one
  // handed coordination over since is no longer the one they were shown.
  const at = parsed.data.slot ?? GLOBAL_ASSISTANT_SLOT;
  const instance = service(at);
  try {
    await instance.replace(
      { agentId, prompt },
      expected,
      () => globalAssistantCoordinatorSlot() === at
    );
  } catch (err) {
    if (err instanceof AppError && err.code === "STALE_GENERATION") {
      throw new AppError({
        code: "STALE_GENERATION",
        message: err.message,
        userMessage: "The global assistant changed since you were asked. Nothing was replaced.",
      });
    }
    if (err instanceof AppError && err.code === "INTERNAL") {
      throw new AppError({
        code: "INTERNAL",
        message: err.message,
        userMessage:
          "Its new agent didn't start. Start the global assistant again from the Assistant panel.",
      });
    }
    throw err;
  }
  return globalAssistantView(instance);
}

/**
 * The session's earlier conversations it can reopen (#18169). Titles are
 * conversation text, so only a window of this machine, which shows the global
 * assistant itself, may read them.
 */
export async function handleListGlobalAssistantPastSessions(
  ctx: IpcContext,
  slot?: number
): Promise<GlobalAssistantPastSessions> {
  requireWindow(ctx);
  return listGlobalAssistantPastSessions(requireSlot(slot));
}

const GlobalAssistantConversationResumeSchema = z.object({
  slot: z.literal(GLOBAL_ASSISTANT_SLOTS),
  agentSessionId: z.string().min(1).max(256),
  expected: z.object({
    generation: z.number().int().nonnegative(),
    phase: z.enum(["absent", "launching", "running"]),
  }),
});

/**
 * Reopen an earlier conversation in the session's place (#18169), once the
 * person approved it in this window. The session they were shown is named,
 * so an answer given after it changed switches nothing.
 */
export async function handleResumeGlobalAssistantConversation(
  ctx: IpcContext,
  request: GlobalAssistantConversationResume
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const parsed = GlobalAssistantConversationResumeSchema.safeParse(request);
  if (!parsed.success) {
    throw new AppError({ code: "VALIDATION", message: "Invalid conversation to reopen." });
  }
  const { slot, agentSessionId, expected } = parsed.data;
  const instance = service(slot);
  try {
    await resumeGlobalAssistantConversation(slot, agentSessionId, expected);
  } catch (err) {
    if (err instanceof AppError && err.code === "STALE_GENERATION") {
      throw new AppError({
        code: "STALE_GENERATION",
        message: err.message,
        userMessage:
          "The global assistant changed since you chose that conversation. Nothing was switched.",
      });
    }
    if (err instanceof AppError && err.code === "INTERNAL") {
      throw new AppError({
        code: "INTERNAL",
        message: err.message,
        userMessage: "That conversation didn't open, and the one it replaced is kept.",
      });
    }
    throw err;
  }
  return globalAssistantView(instance);
}

/**
 * `expectedRunning` says whether the session was running when the person was
 * asked: a session started since (same generation, no longer idle), or one
 * that stopped since, is not the one they agreed to stop. `expectedHandsTo`
 * is the session they were told takes over coordination and the workers
 * (#18143), or null when they were told none does (#18322): a stop that would
 * now hand over otherwise is not what they agreed to either.
 */
export async function handleDiscardGlobalAssistant(
  ctx: IpcContext,
  expectedGeneration?: number,
  slot?: number,
  expectedRunning?: boolean,
  expectedHandsTo?: number | null
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const at = requireSlot(slot);
  const instance = service(at);
  if (expectedRunning !== undefined && typeof expectedRunning !== "boolean") {
    throw new AppError({ code: "VALIDATION", message: "Invalid expected phase" });
  }
  if (
    expectedHandsTo !== undefined &&
    expectedHandsTo !== null &&
    (!isGlobalAssistantSlot(expectedHandsTo) || expectedHandsTo === at)
  ) {
    throw new AppError({ code: "VALIDATION", message: "Invalid global assistant session." });
  }
  // Checked again just before the stop: a coordinator's stop first loads what
  // hands its work over, and the session may move on meanwhile.
  const changed = () =>
    new AppError({
      code: "STALE_GENERATION",
      message: "The global assistant changed since this was asked",
      userMessage: "The global assistant changed since you asked. Nothing was stopped.",
    });
  await stopGlobalAssistantSession(at, () => {
    requireGeneration(instance, expectedGeneration);
    if (expectedHandsTo !== undefined) {
      const handsTo =
        globalAssistantCoordinatorSlot() === at ? globalAssistantSuccessorSlot(at) : null;
      if (handsTo !== expectedHandsTo) throw changed();
    }
    if (expectedRunning === undefined) return;
    const phase = instance.getState().phase;
    if ((phase === "running") !== expectedRunning || phase === "launching") throw changed();
  });
  return globalAssistantView(instance);
}

/**
 * Hand coordination to the session at `slot`, as the person asked in this
 * window (#18143), from the session at `from` only, when given (#18510).
 * Answers with every session, each saying whether it coordinates now.
 */
/** The runs a usage-limit offer was made for (#18510): two session ids. */
function isOfferedRuns(value: unknown): value is { from: string; to: string } {
  if (typeof value !== "object" || value === null) return false;
  const { from, to } = value as Record<string, unknown>;
  const id = (part: unknown) => typeof part === "string" && part.length > 0 && part.length <= 200;
  return id(from) && id(to);
}

export async function handleSetGlobalAssistantCoordinator(
  ctx: IpcContext,
  slot: number,
  from?: number,
  runs?: { from: string; to: string }
): Promise<GlobalAssistantView[]> {
  requireWindow(ctx);
  if (!isGlobalAssistantSlot(slot) || (from !== undefined && !isGlobalAssistantSlot(from))) {
    throw new AppError({ code: "VALIDATION", message: "Invalid global assistant session." });
  }
  if (runs !== undefined && (from === undefined || !isOfferedRuns(runs))) {
    throw new AppError({ code: "VALIDATION", message: "Invalid offered sessions." });
  }
  await (from === undefined
    ? handGlobalAssistantCoordination(slot)
    : runs === undefined
      ? handGlobalAssistantCoordination(slot, from)
      : handGlobalAssistantCoordination(slot, from, { from: runs.from, to: runs.to }));
  return GLOBAL_ASSISTANT_SLOTS.map((at) => globalAssistantView(service(at)));
}

/** Keep the session running across restarts, or stop keeping it (#18177). */
export async function handleSetGlobalAssistantKeepRunning(
  ctx: IpcContext,
  keep: boolean,
  slot?: number
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  if (typeof keep !== "boolean") {
    throw new AppError({ code: "VALIDATION", message: "Whether to keep it running is required." });
  }
  const at = requireSlot(slot);
  await setGlobalAssistantKeepRunning(at, keep);
  return globalAssistantView(service(at));
}

/**
 * Stop the launch the person watched start, keeping the conversation it was
 * picking up. A launch that has become the run by now is left running.
 */
export async function handleCancelGlobalAssistantLaunch(
  ctx: IpcContext,
  expectedGeneration?: number,
  slot?: number
): Promise<GlobalAssistantView> {
  requireWindow(ctx);
  const instance = service(requireSlot(slot));
  requireGeneration(instance, expectedGeneration);
  await instance.cancelLaunch();
  return globalAssistantView(instance);
}

const WindowGlobalAssistantPanelSchema = z.object({
  showing: z.boolean(),
  target: AgentDirectorySubjectSchema.nullable(),
  slot: z.literal(GLOBAL_ASSISTANT_SLOTS).optional(),
});

/** The sender's own window's view manager, when the sender is one of that window's views. */
function senderViewManager(ctx: IpcContext): ProjectViewManager | null {
  const windowId = ctx.senderWindow?.id;
  if (windowId === undefined) return null;
  const manager = getWindowRegistry()?.getByWindowId(windowId)?.services.projectViewManager;
  return manager?.ownsView(ctx.webContentsId) ? manager : null;
}

/**
 * Whether the sender's window last showed the global assistant in its panel
 * (#16099). Every switch entry point — the switcher, a notification, File →
 * Recent Projects — lands the incoming view here, which is why it's held in
 * main and read by the view rather than handed over by whoever switched.
 */
export async function handleGetWindowGlobalAssistantPanel(
  ctx: IpcContext
): Promise<WindowGlobalAssistantPanel | null> {
  return senderViewManager(ctx)?.getGlobalAssistantPanel() ?? null;
}

/**
 * The sender's panel, for its window to carry over a project switch. Ignored
 * from any view but the one the window shows: a late report from a view just
 * switched away from must not overwrite what the incoming view said.
 */
export async function handleReportWindowGlobalAssistantPanel(
  ctx: IpcContext,
  panel: WindowGlobalAssistantPanel
): Promise<void> {
  const parsed = WindowGlobalAssistantPanelSchema.safeParse(panel);
  if (
    !parsed.success ||
    (parsed.data.target !== null &&
      (parsed.data.target.scope.kind !== "global" || !isLocalHostId(parsed.data.target.hostId)))
  ) {
    throw new AppError({ code: "VALIDATION", message: "Invalid global assistant panel state." });
  }
  senderViewManager(ctx)?.recordGlobalAssistantPanel(ctx.webContentsId, parsed.data);
}
