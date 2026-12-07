import { AppError } from "../../utils/errorTypes.js";
import { createLogger } from "../../utils/logger.js";
import type { LinkSession } from "../link/session.js";
import type { MetricsSessionContext, MetricsSessionSource } from "../metrics/hostMetricsHost.js";
import {
  AGENT_DIRECTORY_BYTES_MAX,
  agentDirectoryForLanes,
  fitAgentDirectory,
  unreadAgentDirectory,
  type AgentDirectory,
} from "../../../shared/types/agentDirectory.js";
import { remoteReadableAssistantSlots } from "../../../shared/config/assistantSlots.js";
import {
  AgentsPayloadSchema,
  AssistantLinkMethod,
  ConversationMcpCallPayloadSchema,
  McpCallPayloadSchema,
  McpCancelPayloadSchema,
  type AgentsAnswer,
  type McpCallAnswer,
  type McpCallPayload,
  RelayNoticeStatusPayloadSchema,
  StatusPayloadSchema,
  type StatusAnswer,
  ThrowawayCallPayloadSchema,
  ThrowawayReleasePayloadSchema,
} from "./linkMethods.js";
import { readProjectStatuses, STATUS_READ_TOOL } from "./projectStatusRead.js";
import {
  createMcpRelayExecutor,
  type McpRelayExecutorDeps,
  type RelayMcpSessionSpec,
} from "./mcpRelayExecutor.js";
import { RelayNoticeOutbox } from "./relayNoticeOutbox.js";
import type { SenderSessions } from "./senderSessions.js";
import { askShellApproval } from "./relayApprovals.js";
import { createThrowawayRelay, type HostThrowawayExecutor } from "./throwawayRelay.js";

export {
  projectRelayResult,
  relayCallerOf,
  type RelayMcpSession,
  type RelayMcpSessionSpec,
} from "./mcpRelayExecutor.js";

const logger = createLogger("main:hostMcpRelay");

export interface HostMcpRelayDeps extends Omit<McpRelayExecutorDeps, "waitingNoticeCalls"> {
  /** Read at each call: the sender host registers it with the authenticate call. */
  senders(): Pick<SenderSessions, "senderOf" | "senderOfSessionId"> | undefined;
  /** This host's throwaway runs (#14445), read at each call; absent or null, they are off. */
  throwawayRuns?(): HostThrowawayExecutor | null;
  /** A Shell's assistant session ended: the messages it held for workers here go (#16187). */
  endHeldSends?(senderId: string, helpSessionId: string): void;
  /** A Shell's assistant session ended: the plugin grants it held here go, and it gets no more (#18256). */
  endPluginGrants?(senderId: string, helpSessionId: string): void;
  /**
   * A Shell's link can't resume: the plugin grants its sessions held go at
   * once (#18256), so no plugin work starts on it while its other calls drain.
   */
  expirePluginGrants?(linkSessionId: string): void;
  /**
   * This host's own agent directory (#14455), the one its own `host.list`
   * reads; absent, a Shell asking for it is told this host can't say.
   */
  readAgents?(options: { projectId?: string }): Promise<AgentDirectory>;
  /**
   * Whether this host's own route takes a waiting worker to one of its project
   * lanes (#18343), promising it back to Shells' watches should none take it.
   * Absent, none is.
   */
  heldForLane?(terminalId: string, incarnation: number): boolean;
}

export interface HostMcpRelaySource extends MetricsSessionSource {
  /** A session's link dropped; it may still resume within its grace window. */
  onSessionDetached?(listener: (info: { sessionId: string }) => void): () => void;
  onSessionExpired(listener: (info: { sessionId: string }) => void): () => void;
}

/**
 * How long before its deadline a STATUS read answers with what it has, so the
 * answer is back before the Shell stops waiting for it.
 */
const STATUS_ANSWER_MARGIN_MS = 250;

/**
 * How long a Shell's throwaway runs outlast its last link dropping (#14447):
 * room for a quick resume, well inside a run's default time limit.
 */
export const THROWAWAY_SHELL_GONE_GRACE_MS = 30_000;

function noSender(): AppError {
  return new AppError({
    code: "PERMISSION",
    message: "This session hasn't authenticated an assistant sender",
  });
}

/** The waiting workers a directory about to be sent names that the route takes to a lane here (#18343). */
function heldForLaneIn(
  directory: AgentDirectory,
  heldForLane: HostMcpRelayDeps["heldForLane"]
): NonNullable<Extract<AgentsAnswer, { status: "done" }>["heldForLane"]> {
  if (heldForLane === undefined) return [];
  const held: Array<{ terminalId: string; incarnation: number }> = [];
  for (const entry of directory.entries) {
    if (entry.state !== "live" || entry.role !== "worker" || entry.agentState !== "waiting") {
      continue;
    }
    const { terminalId, incarnation } = entry.subject;
    try {
      if (heldForLane(terminalId, incarnation)) held.push({ terminalId, incarnation });
    } catch (error) {
      logger.warn("Couldn't read whether a lane holds a wait", { error });
    }
  }
  return held;
}

/**
 * The host's side of `host.call` (#13493): each authenticated Shell may run
 * this host's own MCP tools for one of its assistants. Every call goes
 * through a real MCP session this host admits for that Shell's sender and
 * help session, bound to one project, so its tier, grants, ownership, drive
 * lease and audit are this host's own gates, not the relay's. Calls are at
 * most once per callId (see RelayCallLedger); a session goes once unused,
 * and with the link session it was opened for.
 */
export function installHostMcpRelay(
  server: HostMcpRelaySource,
  deps: HostMcpRelayDeps
): {
  dispose(): void;
} {
  // What relayed calls ask to hear about goes back to their Shell's sender,
  // over whichever of its sessions is open when it fires.
  const notices = new RelayNoticeOutbox({
    server,
    senders: () => deps.senders(),
    now: deps.now ?? Date.now,
    onDropped: (senderId, dropped) =>
      runner.noticesDropped(
        senderId,
        dropped.map(({ callId }) => callId)
      ),
  });
  const runner = createMcpRelayExecutor({
    ...deps,
    waitingNoticeCalls: (senderId, helpSessionId) => notices.waitingCalls(senderId, helpSessionId),
  });
  // Throwaway runs belong to the host, not a project: no session, project or view is opened.
  const throwaway = createThrowawayRelay({
    acceptsRemoteControl: deps.acceptsRemoteControl,
    executor: () => deps.throwawayRuns?.() ?? null,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const wired = new WeakSet<LinkSession>();
  let disposed = false;
  // Each link's latest transport, and the sender any of its transports proved,
  // so a link that left the server's sessions, or resumed and dropped before
  // proving it again, still names its sender, whether or not it made a throwaway call.
  const linkSessions = new Map<string, LinkSession>();
  const linkSenders = new Map<string, string>();
  const shellGoneTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const senderOfLink = (linkSessionId: string): string | undefined => {
    const session = linkSessions.get(linkSessionId);
    const senders = deps.senders();
    const senderId =
      (session === undefined ? undefined : senders?.senderOf(session)) ??
      senders?.senderOfSessionId(linkSessionId) ??
      linkSenders.get(linkSessionId);
    if (senderId !== undefined) linkSenders.set(linkSessionId, senderId);
    return senderId;
  };
  const senderLinked = (senderId: string): boolean =>
    server.sessions.some(
      (ctx) => ctx.session.isOpen && deps.senders()?.senderOf(ctx.session) === senderId
    );
  const cancelShellGone = (senderId: string): void => {
    clearTimeout(shellGoneTimers.get(senderId));
    shellGoneTimers.delete(senderId);
  };
  // Nobody is left to close what a Shell with no link here launched, so its runs go.
  const endShellGone = (senderId: string): void => {
    cancelShellGone(senderId);
    if (senderLinked(senderId)) return;
    deps.throwawayRuns?.()?.endOwner({ senderId }, "shell-gone");
  };

  const liveLink = (linkSessionId: string): LinkSession | null => {
    for (const ctx of server.sessions) {
      if (ctx.sessionId === linkSessionId && ctx.session.isOpen) return ctx.session;
    }
    return null;
  };

  const wire = ({ session, sessionId, client }: MetricsSessionContext): void => {
    linkSessions.set(sessionId, session);
    if (wired.has(session)) return;
    wired.add(session);
    // One spec for each principal and project, whichever method it came by:
    // sessions are kept by who they act for, so a read opens the one a call reuses.
    const specFor = (
      senderId: string,
      target: {
        helpSessionId: string;
        conversationId?: string;
        projectId: string;
        tier: "core" | "full";
      },
      global: boolean
    ): RelayMcpSessionSpec => ({
      linkSessionId: sessionId,
      senderId,
      helpSessionId: target.helpSessionId,
      // Named by the sender this session proved, and held under it (#17919).
      ...(target.conversationId !== undefined ? { conversationId: target.conversationId } : {}),
      projectId: target.projectId,
      tier: target.tier,
      shellName: client?.clientName || "Remote Shell",
      ...(global ? { global: true as const } : {}),
      stillAccepted: () => !disposed && deps.acceptsRemoteControl(),
      deliverNotices: (fired) => notices.enqueue(senderId, fired),
      // Asked over whichever session is live for this link when the call needs it.
      requestApproval: (ask) =>
        askShellApproval(liveLink(sessionId), {
          ...ask,
          helpSessionId: target.helpSessionId,
          projectId: target.projectId,
        }),
    });
    const relayCall =
      (global: boolean) =>
      async (payload: McpCallPayload & { conversationId?: string }): Promise<McpCallAnswer> => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        // This session proved the sender, so what waited for it can go over it.
        notices.flushSender(senderId);
        return runner.call(specFor(senderId, payload, global), payload);
      };
    session.registerCallHandler(
      AssistantLinkMethod.MCP_CALL,
      McpCallPayloadSchema,
      relayCall(false)
    );
    // The Shell's global Assistant (#14545): which method a call came by is
    // the Shell runtime's word, since nothing the model passes picks it.
    session.registerCallHandler(
      AssistantLinkMethod.GLOBAL_MCP_CALL,
      McpCallPayloadSchema,
      relayCall(true)
    );
    // The caller's conversation (#17919), as the Shell's main named it, with
    // the global mark carried as a field rather than by the method.
    session.registerCallHandler(
      AssistantLinkMethod.CONVERSATION_MCP_CALL,
      ConversationMcpCallPayloadSchema,
      ({ global, ...payload }) => relayCall(global === true)(payload)
    );
    // A cancel (#17985) reaches only this session's sender's calls from the
    // help session it names, whichever of its sessions sent them. Taken even
    // with control off since: stopping a call needs no consent.
    session.registerCallHandler(
      AssistantLinkMethod.MCP_CANCEL,
      McpCancelPayloadSchema,
      (payload) => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        if (runner.cancel(senderId, payload.helpSessionId, payload.callId) === "full") {
          throw new AppError({
            code: "RATE_LIMITED",
            message: "This host already holds as many cancels for calls not yet here as it keeps",
          });
        }
        return {};
      }
    );
    session.registerCallHandler(
      AssistantLinkMethod.THROWAWAY_CALL,
      ThrowawayCallPayloadSchema,
      async (payload) => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        notices.flushSender(senderId);
        linkSenders.set(sessionId, senderId);
        cancelShellGone(senderId);
        return throwaway.call(senderId, payload);
      }
    );
    session.registerCallHandler(
      AssistantLinkMethod.THROWAWAY_RELEASE,
      ThrowawayReleasePayloadSchema,
      (payload) => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        deps
          .throwawayRuns?.()
          ?.endOwner({ senderId, helpSessionId: payload.helpSessionId }, "session-ended");
        // Sent when the session ends, so what it held for a worker goes with it.
        try {
          deps.endHeldSends?.(senderId, payload.helpSessionId);
        } catch (error) {
          logger.warn("Couldn't drop an ended session's held messages", { error });
        }
        try {
          deps.endPluginGrants?.(senderId, payload.helpSessionId);
        } catch (error) {
          logger.warn("Couldn't drop an ended session's plugin grants", { error });
        }
        return {};
      }
    );
    session.registerCallHandler(
      AssistantLinkMethod.AGENTS,
      AgentsPayloadSchema,
      async (payload): Promise<AgentsAnswer> => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        const read = deps.readAgents;
        if (!read) {
          throw new AppError({ code: "UNSUPPORTED", message: "This host doesn't list its agents" });
        }
        // The same consent its tools are run under: a host that takes no work
        // from other machines' assistants doesn't show them its runs either.
        if (!deps.acceptsRemoteControl()) return { status: "refused", reason: "control-off" };
        const options = payload.projectId === undefined ? {} : { projectId: payload.projectId };
        const directory = await Promise.resolve()
          .then(() => read(options))
          .catch(() => unreadAgentDirectory("unreachable"));
        // Consent withdrawn while it was read: what was read isn't sent.
        if (disposed || !deps.acceptsRemoteControl()) {
          return { status: "refused", reason: "control-off" };
        }
        const sent = fitAgentDirectory(
          agentDirectoryForLanes(directory, remoteReadableAssistantSlots(client.assistantSlots)),
          AGENT_DIRECTORY_BYTES_MAX
        );
        const heldForLane = heldForLaneIn(sent, deps.heldForLane);
        return {
          status: "done",
          directory: sent,
          // Its metrics host sends every attached Shell its agents' waits (#16188).
          waitingEvents: true,
          ...(heldForLane.length > 0 ? { heldForLane } : {}),
        };
      }
    );
    // `host.status` (#16191): each project read in the session its own MCP_CALL
    // would be admitted to, and what the screens showed redacted here.
    session.registerCallHandler(
      AssistantLinkMethod.STATUS,
      StatusPayloadSchema,
      async (payload): Promise<StatusAnswer> => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        notices.flushSender(senderId);
        if (!deps.acceptsRemoteControl()) return { status: "refused", reason: "control-off" };
        const read = deps.readAgents;
        const projects = await readProjectStatuses(
          {
            getStatus: (projectId, args, runMs) =>
              runner.read(
                specFor(
                  senderId,
                  { helpSessionId: payload.helpSessionId, projectId, tier: payload.tier },
                  payload.global === true
                ),
                { tool: STATUS_READ_TOOL, args, runMs }
              ),
            ...(read ? { readAgents: (projectId) => read({ projectId }) } : {}),
            hasProject: deps.hasProject,
            ...(deps.now ? { now: deps.now } : {}),
          },
          payload.projects,
          payload.includeOutput,
          Math.max(0, payload.runMs - STATUS_ANSWER_MARGIN_MS)
        );
        // Consent withdrawn while it was read: what was read isn't sent.
        if (disposed || !deps.acceptsRemoteControl()) {
          return { status: "refused", reason: "control-off" };
        }
        // Tails are shared out once, on the Shell, across every host's terminals:
        // each project's read is already held to one MCP result, and the link
        // carries a long answer in fragments.
        return { status: "done", projects };
      }
    );
    session.registerCallHandler(
      AssistantLinkMethod.RELAY_NOTICE_STATUS,
      RelayNoticeStatusPayloadSchema,
      (payload) => {
        if (disposed) throw noSender();
        const senderId = deps.senders()?.senderOf(session);
        if (!senderId) throw noSender();
        notices.flushSender(senderId);
        return runner.noticeStatus(senderId, payload.calls);
      }
    );
  };

  for (const ctx of server.sessions) wire(ctx);
  const offSession = server.onSession(wire);
  // A Shell that can't resume its link takes its sessions with it; a new one opens its
  // own. A call still running finishes first, so a resend can still read its answer.
  // The notices its calls armed stay: they belong to its sender and help session,
  // which the Shell's next session proves again (#13930).
  const offDetached =
    server.onSessionDetached?.(({ sessionId }) => {
      if (disposed) return;
      const senderId = senderOfLink(sessionId);
      if (senderId === undefined || senderLinked(senderId)) return;
      // Each last link gone gets the whole grace, however recently another went.
      cancelShellGone(senderId);
      const timer = setTimeout(() => endShellGone(senderId), THROWAWAY_SHELL_GONE_GRACE_MS);
      timer.unref?.();
      shellGoneTimers.set(senderId, timer);
    }) ?? (() => {});
  const offExpired = server.onSessionExpired(({ sessionId }) => {
    try {
      deps.expirePluginGrants?.(sessionId);
    } catch (error) {
      logger.warn("Couldn't drop an expired link's plugin grants", { error });
    }
    runner.expireLink(sessionId);
    const senderId = senderOfLink(sessionId);
    linkSessions.delete(sessionId);
    linkSenders.delete(sessionId);
    if (senderId !== undefined && !disposed) endShellGone(senderId);
  });

  return {
    dispose: () => {
      disposed = true;
      offSession();
      offDetached();
      offExpired();
      for (const timer of shellGoneTimers.values()) clearTimeout(timer);
      shellGoneTimers.clear();
      linkSessions.clear();
      linkSenders.clear();
      notices.dispose();
      runner.dispose();
      throwaway.dispose();
    },
  };
}
