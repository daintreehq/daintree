import { randomUUID } from "node:crypto";
import type { HostId } from "../../../shared/types/remoteHosts.js";
import { AppError } from "../../utils/errorTypes.js";
import { senderIdForCredential } from "./hostSenders.js";
import { relayCallArmsNotice } from "../../services/mcp-server/terminalNotify.js";
import type { LinkSession } from "../link/session.js";
import {
  AgentsAnswerSchema,
  AssistantLinkMethod,
  ConversationMcpCallPayloadSchema,
  MAX_STATUS_RUN_MS,
  McpCallAnswerSchema,
  McpCallPayloadSchema,
  RelayApprovePayloadSchema,
  RelayCancelUnconfirmedError,
  RelayPluginActionUnsupportedError,
  RelayApproveTimedPayloadSchema,
  RelayNoticeStatusAnswerSchema,
  RelayNoticesPayloadSchema,
  StatusAnswerSchema,
  ThrowawayCallAnswerSchema,
  WorkerClaimAnswerSchema,
  WorkerOfferPayloadSchema,
  WorkerRevokePayloadSchema,
  type AgentsAnswer,
  type AgentsPayload,
  type McpCallAnswer,
  type RelayCallRequest,
  type RelayApproveAnswer,
  type RelayApprovePayload,
  type RelayApproveTimedPayload,
  type RelayNoticeStatusAnswer,
  type RelayNoticeStatusPayload,
  type RelayNoticesPayload,
  type StatusAnswer,
  type StatusPayload,
  type ThrowawayCallAnswer,
  type ThrowawayCallPayload,
  type ThrowawayReleasePayload,
  type WorkerClaimAnswer,
  type WorkerClaimPayload,
  type WorkerCoordinator,
  type WorkerOfferAnswer,
  type WorkerOfferPayload,
  type WorkerResultPayload,
  type WorkerRevokePayload,
} from "./linkMethods.js";
import { createLogger } from "../../utils/logger.js";
import { pluginCredentialFor } from "../pluginControl/linkMethods.js";

const logger = createLogger("main:HostControlLinkClient");

/** What takes a host's notices, and follows the calls they belong to (#13500, #13930). */
export interface RelayNoticeReceiver {
  receiveNotices(hostId: HostId, payload: RelayNoticesPayload): null;
  /** The calls to a host whose notices are still awaited. */
  noticeCalls(hostId: HostId): RelayNoticeStatusPayload["calls"];
  receiveNoticeStatus(hostId: HostId, answer: RelayNoticeStatusAnswer): void;
}

/** Takes the lines a host offers this Shell's coordinator about its workers (#18343). */
export interface WorkerOfferReceiver {
  receiveOffer(hostId: HostId, payload: WorkerOfferPayload): WorkerOfferAnswer;
  receiveRevoke(hostId: HostId, payload: WorkerRevokePayload): null;
  /** A session to the host opened: it learns this Shell's coordinator afresh. */
  sessionOpened(hostId: HostId): void;
  /** Hosts or their switches changed: each linked one learns the coordinator if that changed. */
  reconcile(): void;
}

export interface HostControlLinkClientDeps {
  /** This Shell's sender credential for a host, minted and saved before it is ever presented. */
  credential(hostId: HostId): string;
  /** The credential already kept for a host, never minting one; null when there is none. */
  existingCredential?(hostId: HostId): string | null;
  /** Delete the credential kept for a host, so the next one presented there is minted afresh. */
  forgetCredential?(hostId: HostId): void;
  /** The host's open session, connecting it if need be; null when the host can't be reached. */
  session(hostId: HostId): Promise<LinkSession | null>;
  /**
   * The host's session if one is open now: never connecting it, and never
   * marking it used. Absent, nothing is read over a link without touching it.
   */
  openSession?(hostId: HostId): LinkSession | null;
  onSessionOpened(listener: (hostId: HostId, session: LinkSession) => void): () => void;
  /** Takes what a host saw of terminals this Shell's assistants asked it about (#13500). */
  noticeReceiver?: () => RelayNoticeReceiver | undefined;
  /**
   * Answers a host asking the person here about one of this Shell's relayed
   * calls (#13501); absent, every ask is refused.
   */
  approvalReceiver?: () =>
    | {
        receiveApproval(
          hostId: HostId,
          payload: RelayApprovePayload | RelayApproveTimedPayload
        ): Promise<RelayApproveAnswer>;
      }
    | undefined;
  /** Takes the lines hosts offer this Shell's coordinator (#18343); absent, each is refused. */
  workerOfferReceiver?: () => WorkerOfferReceiver | undefined;
  callTimeoutMs?: number;
  /** How long after a host's notices it is asked what it still holds. */
  noticeStatusDelayMs?: number;
}

const CALL_TIMEOUT_MS = 15_000;
/** How long a cancel waits for the host to take it; past it the call's outcome is unknown. */
const CANCEL_TIMEOUT_MS = 10_000;

/** A relayed call's cancel (#17985): the caller's abort, and who hears that it went to the host. */
export interface RelayCallCancel {
  signal: AbortSignal;
  /** Told once, when the cancel goes to the host for a call already out. */
  onCancel?: () => void;
}
/** Long enough for the host to have taken this Shell's answer to the notices it sent. */
const NOTICE_STATUS_DELAY_MS = 5_000;

/** Asking one session's host after its notices: one ask at a time, and one more if wanted meanwhile. */
interface NoticeFollow {
  asking: boolean;
  again: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function isUnknownOutcome(error: unknown): boolean {
  const code = codeOf(error);
  return code === "OUTCOME_UNKNOWN" || code === "HOST_DISCONNECTED";
}

function unsupported(hostId: HostId, cause: unknown): AppError {
  return new AppError({
    code: "UNSUPPORTED",
    message: `Host ${hostId} can't run tools for this Shell's assistants`,
    userMessage: "This host needs a newer Daintree.",
    cause: cause instanceof Error ? cause : undefined,
  });
}

function cancelledUnsent(): AppError {
  return new AppError({
    code: "CANCELLED",
    message: "The call was cancelled before it was sent",
  });
}

function unreachable(hostId: HostId): AppError {
  return new AppError({
    code: "HOST_DISCONNECTED",
    message: `Host ${hostId} is not connected`,
    userMessage: "Couldn't reach this host. Check that it is on and try again.",
  });
}

function invalidAnswer(hostId: HostId, method: string): AppError {
  return new AppError({
    code: "INTERNAL",
    message: `Host ${hostId} sent an invalid ${method} answer`,
  });
}

/**
 * The Shell's side of `host.call` (#13493): it proves this Shell's sender on
 * each session to a host before relaying a call there, and takes the notices
 * and approval questions the host sends back about those calls.
 */
export class HostControlLinkClient {
  private readonly authenticated = new WeakSet<LinkSession>();
  /** Sessions to a host from before GLOBAL_MCP_CALL; one session is always one host build. */
  private readonly noGlobalCalls = new WeakSet<LinkSession>();
  /** Sessions to a host from before CONVERSATION_MCP_CALL. */
  private readonly noConversationCalls = new WeakSet<LinkSession>();
  private readonly follows = new Map<LinkSession, NoticeFollow>();
  /** The coordinator each session last told its host of (#18343), or that the host can't take it. */
  private readonly enrolled = new WeakMap<LinkSession, string | null | "unsupported">();
  /** This run of the app, so a host takes its enrollments over any an earlier run left. */
  private readonly enrollInstance = randomUUID();
  private enrollRevision = 0;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  private readonly timeoutMs: number;
  private readonly noticeStatusDelayMs: number;

  constructor(private readonly deps: HostControlLinkClientDeps) {
    this.timeoutMs = deps.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.noticeStatusDelayMs = deps.noticeStatusDelayMs ?? NOTICE_STATUS_DELAY_MS;
  }

  /**
   * The sender this Shell is to a host, as that host derives it, for telling
   * its own assistants in what the host reports (#14166). Never mints a
   * credential: a host this Shell never authenticated to knows it as no one.
   */
  senderIdOf(hostId: HostId): string | null {
    const credential = this.deps.existingCredential?.(hostId) ?? null;
    return credential === null ? null : senderIdForCredential(credential);
  }

  /**
   * The credential this Shell's installed plugins prove themselves to a host
   * with (#16767): derived from this Shell's secret for the host, never the
   * one its assistants present.
   */
  pluginCredential(hostId: HostId): string {
    return pluginCredentialFor(this.deps.credential(hostId));
  }

  /**
   * The host was removed or re-pointed (#17207): the secret the machine it
   * named until now was shown goes, so another machine under the same id is
   * never shown it.
   */
  forgetHost(hostId: HostId): void {
    this.deps.forgetCredential?.(hostId);
  }

  start(): void {
    this.disposers.push(
      this.deps.onSessionOpened((hostId, session) => {
        // Notices for calls this Shell's assistants made there; nobody to take them drops them.
        session.registerCallHandler(
          AssistantLinkMethod.RELAY_NOTICES,
          RelayNoticesPayloadSchema,
          (payload) => {
            if (this.disposed) return null;
            const taken = this.deps.noticeReceiver?.()?.receiveNotices(hostId, payload) ?? null;
            // Then ask what it still holds, so a call with nothing left lets the link go.
            this.followNoticesLater(hostId, session);
            return taken;
          }
        );
        // A host asking about a call one of this Shell's assistants is making
        // there; nobody to take it refuses it, which approves nothing. Asked
        // the timed way, it also says how long it waits (#15699).
        const answerApproval = (
          payload: RelayApprovePayload | RelayApproveTimedPayload
        ): Promise<RelayApproveAnswer> | RelayApproveAnswer => {
          const receiver = this.disposed ? undefined : this.deps.approvalReceiver?.();
          return (
            receiver?.receiveApproval(hostId, payload) ?? {
              approvalId: payload.approvalId,
              argsHash: payload.argsHash,
              decision: "refused",
            }
          );
        };
        session.registerCallHandler(
          AssistantLinkMethod.RELAY_APPROVE,
          RelayApprovePayloadSchema,
          answerApproval
        );
        session.registerCallHandler(
          AssistantLinkMethod.RELAY_APPROVE_TIMED,
          RelayApproveTimedPayloadSchema,
          answerApproval
        );
        // A host offering a line about one of its workers to this Shell's coordinator (#18343).
        session.registerCallHandler(
          AssistantLinkMethod.WORKER_OFFER,
          WorkerOfferPayloadSchema,
          (payload) => {
            const receiver = this.disposed ? undefined : this.deps.workerOfferReceiver?.();
            return receiver?.receiveOffer(hostId, payload) ?? { queued: false };
          }
        );
        session.registerCallHandler(
          AssistantLinkMethod.WORKER_REVOKE,
          WorkerRevokePayloadSchema,
          (payload) => {
            if (!this.disposed) this.deps.workerOfferReceiver?.()?.receiveRevoke(hostId, payload);
            return null;
          }
        );
        // A new session after one the host couldn't resume: proving the sender
        // again lets the host send what it kept for this Shell, and asking
        // after the calls still awaited finds any it no longer holds (#13930).
        void this.followNotices(hostId, session);
        if (!this.disposed) this.deps.workerOfferReceiver?.()?.sessionOpened(hostId);
      })
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const follow of this.follows.values()) clearTimeout(follow.timer);
    this.follows.clear();
  }

  private followNoticesLater(hostId: HostId, session: LinkSession): void {
    if (this.disposed) return;
    const follow = this.followOf(session);
    if (follow.timer !== undefined) return;
    follow.timer = setTimeout(() => {
      follow.timer = undefined;
      void this.followNotices(hostId, session);
    }, this.noticeStatusDelayMs);
    follow.timer.unref?.();
  }

  private followOf(session: LinkSession): NoticeFollow {
    let follow = this.follows.get(session);
    if (follow === undefined) {
      follow = { asking: false, again: false };
      this.follows.set(session, follow);
    }
    return follow;
  }

  /** Asks the host after the calls whose notices this Shell still awaits there. */
  private async followNotices(hostId: HostId, session: LinkSession): Promise<void> {
    const follow = this.followOf(session);
    if (follow.asking) {
      follow.again = true;
      return;
    }
    follow.asking = true;
    try {
      do {
        follow.again = false;
        await this.askNoticeStatus(hostId, session);
      } while (follow.again && !this.disposed && session.isOpen);
    } finally {
      follow.asking = false;
      if (follow.timer === undefined) this.follows.delete(session);
    }
  }

  private async askNoticeStatus(hostId: HostId, session: LinkSession): Promise<void> {
    const receiver = this.disposed ? undefined : this.deps.noticeReceiver?.();
    const calls = receiver?.noticeCalls(hostId) ?? [];
    if (receiver === undefined || calls.length === 0 || !session.isOpen) return;
    try {
      await this.authenticate(hostId, session);
      if (this.disposed || !session.isOpen) return;
      const parsed = RelayNoticeStatusAnswerSchema.safeParse(
        await this.call(hostId, session, AssistantLinkMethod.RELAY_NOTICE_STATUS, { calls })
      );
      if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.RELAY_NOTICE_STATUS);
      if (!this.disposed) receiver.receiveNoticeStatus(hostId, parsed.data);
    } catch (error) {
      // A host from before this can't say; its link still stays open for them.
      if (codeOf(error) === "UNSUPPORTED") return;
      logger.warn("Couldn't ask a host after its notices", { error });
    }
  }

  /**
   * Run one of the host's own MCP tools for one of this Shell's assistants
   * (#13493), once this Shell's sender is proven on the session. The host
   * records the call by its callId, so a resend after a lost answer is safe.
   *
   * `cancel` is the caller's (#17985): aborted before the call goes out, it
   * goes nowhere (CANCELLED); once it has, the host is asked to stop it and
   * the call's own answer, which comes once the host has, says what came of
   * it. A host that doesn't take the cancel lets the call run on, so neither
   * its answer nor a lost one can say the cancel held: CANCEL_UNCONFIRMED,
   * carrying the answer when there is one.
   */
  async relayCall(
    hostId: HostId,
    request: RelayCallRequest,
    timeoutMs: number,
    cancel?: RelayCallCancel
  ): Promise<McpCallAnswer> {
    const { global, conversationId, ...payload } = request;
    const signal = cancel?.signal;
    if (signal?.aborted) throw cancelledUnsent();
    const session = await this.open(hostId);
    try {
      await this.authenticate(hostId, session);
    } catch (error) {
      // Nothing of the call left yet, whatever became of the proof.
      if (isUnknownOutcome(error)) throw unreachable(hostId);
      throw error;
    }
    // Whether the host took the cancel, once one is sent: asked once, however many sends.
    const sent: { taken: Promise<boolean> | null } = { taken: null };
    const onAbort = () => {
      if (sent.taken !== null) return;
      cancel?.onCancel?.();
      sent.taken = this.call(
        hostId,
        session,
        AssistantLinkMethod.MCP_CANCEL,
        { helpSessionId: payload.helpSessionId, callId: payload.callId },
        CANCEL_TIMEOUT_MS
      ).then(
        () => true,
        (error: unknown) => {
          logger.debug("A host didn't take a relayed call's cancel", { error });
          return false;
        }
      );
    };
    const send = async (method: string, body: unknown): Promise<unknown> => {
      // An answered UNSUPPORTED ran nothing, so a cancel meanwhile stops the next send.
      if (signal?.aborted) throw cancelledUnsent();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await this.call(hostId, session, method, body, timeoutMs);
      } catch (error) {
        // No answer, after a cancel the host didn't take: it ran on, for all this Shell knows.
        if (codeOf(error) === "OUTCOME_UNKNOWN" && sent.taken !== null && !(await sent.taken)) {
          throw new RelayCancelUnconfirmedError();
        }
        // Refused as a payload this Shell's own schema takes, before any
        // handler: a host too old for the field (#18255).
        if (
          payload.pluginAction === true &&
          codeOf(error) === "VALIDATION" &&
          (method === AssistantLinkMethod.CONVERSATION_MCP_CALL
            ? ConversationMcpCallPayloadSchema
            : McpCallPayloadSchema
          ).safeParse(body).success
        ) {
          throw new RelayPluginActionUnsupportedError();
        }
        throw error;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };
    let answer: unknown;
    let answered = false;
    if (conversationId !== undefined && !this.noConversationCalls.has(session)) {
      try {
        answer = await send(AssistantLinkMethod.CONVERSATION_MCP_CALL, {
          ...payload,
          conversationId,
          ...(global === true ? { global } : {}),
        });
        answered = true;
      } catch (error) {
        // Refused before anything ran, as GLOBAL_MCP_CALL's is: the same call
        // goes again the way an older host takes it.
        if (codeOf(error) !== "UNSUPPORTED") throw error;
        this.noConversationCalls.add(session);
      }
    }
    if (!answered && global === true && !this.noGlobalCalls.has(session)) {
      try {
        answer = await send(AssistantLinkMethod.GLOBAL_MCP_CALL, payload);
        answered = true;
      } catch (error) {
        // An unknown method is refused before anything runs, so the same call,
        // resend flag and all, goes again as one any assistant could make.
        if (codeOf(error) !== "UNSUPPORTED") throw error;
        this.noGlobalCalls.add(session);
      }
    }
    if (!answered) {
      answer = await send(AssistantLinkMethod.MCP_CALL, payload);
    }
    const parsed = McpCallAnswerSchema.safeParse(answer);
    if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.MCP_CALL);
    const taken = sent.taken === null || (await sent.taken);
    // A call can arm nothing, or have its notice answered by its own reply
    // wait, without a notice ever coming: ask, so its link need not wait on it.
    // Asked once the call is no longer out, cancel answered or not.
    if (relayCallArmsNotice(payload.tool, payload.args)) this.followNoticesLater(hostId, session);
    if (!taken) throw new RelayCancelUnconfirmedError(parsed.data);
    return parsed.data;
  }

  /**
   * Run one throwaway tool on the host for one of this Shell's assistants
   * (#14446), with no project. Recorded by callId there as `relayCall` is; a
   * host from before throwaway agents answers UNSUPPORTED.
   */
  async throwawayCall(
    hostId: HostId,
    payload: ThrowawayCallPayload,
    timeoutMs: number
  ): Promise<ThrowawayCallAnswer> {
    const session = await this.open(hostId);
    try {
      await this.authenticate(hostId, session);
    } catch (error) {
      if (isUnknownOutcome(error)) throw unreachable(hostId);
      throw error;
    }
    const parsed = ThrowawayCallAnswerSchema.safeParse(
      await this.call(hostId, session, AssistantLinkMethod.THROWAWAY_CALL, payload, timeoutMs)
    );
    if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.THROWAWAY_CALL);
    return parsed.data;
  }

  /** Tells the host one of this Shell's help sessions ended, so its throwaway runs there go (#14447). */
  async throwawayRelease(hostId: HostId, payload: ThrowawayReleasePayload): Promise<void> {
    const session = await this.open(hostId);
    await this.authenticate(hostId, session);
    // No deadline: a release that settles unsent is dropped, and its runs live on to their own limits.
    await this.call(hostId, session, AssistantLinkMethod.THROWAWAY_RELEASE, payload, 0);
  }

  /**
   * The host's workers and assistants as its own directory reads them
   * (#14455), for `host.list`. A host from before this answers UNSUPPORTED.
   */
  async agents(hostId: HostId, payload: AgentsPayload, timeoutMs?: number): Promise<AgentsAnswer> {
    const session = await this.open(hostId);
    try {
      await this.authenticate(hostId, session);
    } catch (error) {
      if (isUnknownOutcome(error)) throw unreachable(hostId);
      throw error;
    }
    return this.readAgents(hostId, session, payload, timeoutMs);
  }

  /**
   * The same read for an agent `host.watch` arm (#16188), over a link only
   * if it is open now: it never connects the host or marks its link used,
   * and presents a credential only if one is already kept, never minting one.
   * Unreachable when there is no such link or credential.
   */
  async agentsOnOpenLink(
    hostId: HostId,
    payload: AgentsPayload,
    timeoutMs?: number
  ): Promise<AgentsAnswer> {
    const session = this.deps.openSession?.(hostId) ?? null;
    if (!session || !session.isOpen) throw unreachable(hostId);
    if (!this.authenticated.has(session)) {
      const credential = this.deps.existingCredential?.(hostId) ?? null;
      if (credential === null) throw unreachable(hostId);
      try {
        await this.call(hostId, session, AssistantLinkMethod.AUTHENTICATE, { credential });
      } catch (error) {
        if (isUnknownOutcome(error)) throw unreachable(hostId);
        throw error;
      }
      this.authenticated.add(session);
    }
    return this.readAgents(hostId, session, payload, timeoutMs);
  }

  private async readAgents(
    hostId: HostId,
    session: LinkSession,
    payload: AgentsPayload,
    timeoutMs: number | undefined
  ): Promise<AgentsAnswer> {
    const parsed = AgentsAnswerSchema.safeParse(
      await this.call(hostId, session, AssistantLinkMethod.AGENTS, payload, timeoutMs)
    );
    if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.AGENTS);
    return parsed.data;
  }

  /**
   * `terminal.getStatus` in several of the host's projects in one exchange
   * (#16191), for `host.status`. A host from before this answers UNSUPPORTED.
   */
  async status(
    hostId: HostId,
    payload: Omit<StatusPayload, "runMs">,
    timeoutMs: number
  ): Promise<StatusAnswer> {
    const startedAt = Date.now();
    const session = await this.open(hostId);
    try {
      await this.authenticate(hostId, session);
    } catch (error) {
      if (isUnknownOutcome(error)) throw unreachable(hostId);
      throw error;
    }
    // The host is given what is left of the wait once the link is proved, so it answers inside it.
    const leftMs = timeoutMs - (Date.now() - startedAt);
    if (leftMs < 1) throw unreachable(hostId);
    const runMs = Math.min(MAX_STATUS_RUN_MS, Math.floor(leftMs));
    const parsed = StatusAnswerSchema.safeParse(
      await this.call(hostId, session, AssistantLinkMethod.STATUS, { ...payload, runMs }, leftMs)
    );
    if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.STATUS);
    return parsed.data;
  }

  /**
   * Tells the host which run coordinates here now, or that none does
   * (#18343), over its link only if one is open now: never connecting the
   * host. Sent first on each session, a withdrawal included, since the host
   * keeps what a session it resumed last heard, then once for each change;
   * a host from before this is asked no more on that session.
   */
  async enrollWorkers(
    hostId: HostId,
    coordinator: WorkerCoordinator | null,
    refresh = false
  ): Promise<void> {
    const session = this.deps.openSession?.(hostId) ?? null;
    if (this.disposed || !session || !session.isOpen) return;
    const want = coordinator === null ? null : JSON.stringify(coordinator);
    const known = this.enrolled.get(session);
    if (known === "unsupported" || (known === want && !refresh)) return;
    this.enrolled.set(session, want);
    // Numbered now, so of two sends racing through authentication the later change wins.
    const revision = ++this.enrollRevision;
    try {
      await this.authenticate(hostId, session);
      await this.call(hostId, session, AssistantLinkMethod.WORKER_ENROLL, {
        instance: this.enrollInstance,
        revision,
        coordinator,
      });
    } catch (error) {
      if (codeOf(error) === "UNSUPPORTED") {
        this.enrolled.set(session, "unsupported");
        return;
      }
      // Told again on the next change, or the next session.
      if (this.enrolled.get(session) === want) this.enrolled.delete(session);
      logger.debug("Couldn't tell a host which run coordinates here", { hostId, error });
    }
  }

  /** Claims a line a host offered (#18343), over its link only if one is open now. */
  async claimWorkerOffer(hostId: HostId, payload: WorkerClaimPayload): Promise<WorkerClaimAnswer> {
    const session = this.deps.openSession?.(hostId) ?? null;
    if (!session || !session.isOpen) throw unreachable(hostId);
    await this.authenticate(hostId, session);
    const parsed = WorkerClaimAnswerSchema.safeParse(
      await this.call(hostId, session, AssistantLinkMethod.WORKER_CLAIM, payload)
    );
    if (!parsed.success) throw invalidAnswer(hostId, AssistantLinkMethod.WORKER_CLAIM);
    return parsed.data;
  }

  /** Tells a host what became of a line it offered (#18343), over its link only if one is open now. */
  async reportWorkerOffer(hostId: HostId, payload: WorkerResultPayload): Promise<void> {
    const session = this.deps.openSession?.(hostId) ?? null;
    if (!session || !session.isOpen) throw unreachable(hostId);
    await this.authenticate(hostId, session);
    await this.call(hostId, session, AssistantLinkMethod.WORKER_RESULT, payload);
  }

  private async open(hostId: HostId): Promise<LinkSession> {
    const session = await this.deps.session(hostId);
    if (!session || !session.isOpen) throw unreachable(hostId);
    return session;
  }

  private async authenticate(hostId: HostId, session: LinkSession): Promise<void> {
    if (this.authenticated.has(session)) return;
    // Saved before it is ever presented, so a host never knows a sender this Shell forgot.
    const credential = this.deps.credential(hostId);
    await this.call(hostId, session, AssistantLinkMethod.AUTHENTICATE, { credential });
    this.authenticated.add(session);
  }

  private async call(
    hostId: HostId,
    session: LinkSession,
    method: string,
    payload: unknown,
    timeoutMs = this.timeoutMs
  ): Promise<unknown> {
    try {
      return await session.call(method, payload, { timeoutMs });
    } catch (error) {
      if (codeOf(error) === "UNSUPPORTED") throw unsupported(hostId, error);
      throw error;
    }
  }
}
