import { z } from "zod";
import { EXCHANGE_STATES } from "../exchange/types.js";
import {
  AGENT_DIRECTORY_ENTRIES_MAX,
  AgentDirectorySchema,
} from "../../../shared/types/agentDirectory.js";
import { GLOBAL_CLOSE_CLASSES } from "../../../shared/types/assistantControl.js";
import {
  HOST_STATUS_MAX_LINES,
  HOST_STATUS_PROJECT_TERMINALS_MAX,
  HOST_STATUS_TARGETS_MAX,
  HOST_WATCH_AGENTS_MAX,
  HostWatchAgentSchema,
} from "../../../shared/types/hostControl.js";
import { TerminalStatusResultSchema } from "../../../shared/types/terminalStatusSchemas.js";
import {
  HOST_THROWAWAY_FAILURES,
  HOST_THROWAWAY_REFUSALS,
  HostThrowawayCallSchema,
  HostThrowawayToolResultSchema,
} from "../../../shared/types/hostThrowaway.js";

/**
 * Session-level methods between a Shell and a host for the Shell's
 * assistants (#13493). They ride every session, including a summary-only one
 * with no view bound. None names who is asking: the host knows the sender
 * from the credential the session authenticated with. A host from before
 * these existed answers UNSUPPORTED.
 *
 * The exchange methods are what a v0.44 Shell still calls for the messages it
 * sent before its hosts were updated (#13496). A host answers them from its
 * retired records, read-only, so accepted work reads as ended rather than
 * silently gone; anything new is UNSUPPORTED, which that Shell reads as "this
 * host doesn't support assistant messaging".
 */
export const AssistantLinkMethod = {
  /** Shell → Host: bind this session to the Shell's sender credential for this host. */
  AUTHENTICATE: "assistant.authenticate",
  /**
   * Shell → Host: run one of the host's own MCP tools for one of the Shell's
   * assistants (#13493), in a session the host admits through its own MCP
   * gates for this sender and help session. A resend of a callId never runs
   * it twice. A host from before this answers UNSUPPORTED.
   */
  MCP_CALL: "assistant.mcp-call",
  /**
   * Shell → Host: MCP_CALL for the Shell's global Assistant (#14545), so the
   * session the host admits knows whose it is. Its own method, so a host from
   * before this answers UNSUPPORTED before anything runs, and the Shell sends
   * the call again as MCP_CALL: that host admits it as any assistant's.
   */
  GLOBAL_MCP_CALL: "assistant.global-mcp-call",
  /**
   * Shell → Host: MCP_CALL naming the conversation the caller's lane runs
   * (#17919), from the Shell's main and never the model, so the host holds
   * what it makes under that conversation with the sender and the
   * conversation resumed keeps it. Carries the global Assistant's mark itself.
   * A host from before this answers UNSUPPORTED before anything runs, and the
   * Shell sends the call again by GLOBAL_MCP_CALL or MCP_CALL.
   */
  CONVERSATION_MCP_CALL: "assistant.conversation-mcp-call",
  /**
   * Shell → Host: stop one of the MCP_CALL family's calls (#17985), named by
   * its callId and the help session that sent it, for the sender this session
   * proved. A running call's tool is told to stop; one not yet here starts
   * stopped once its first send arrives; a settled one keeps its answer for a
   * resend. The call's own answer says what came of it. A host from before
   * this answers UNSUPPORTED, and its calls run until done or out of time.
   */
  MCP_CANCEL: "assistant.mcp-cancel",
  /**
   * Host → Shell: what this host saw of terminals one of the Shell's
   * assistants asked to hear about through MCP_CALL (#13500). Each names the
   * call that armed it, so the Shell types it only into the run that made
   * that call. Observations only, never anything read off a screen, and a
   * resent noticeId is typed once. A Shell from before this answers
   * UNSUPPORTED.
   */
  RELAY_NOTICES: "assistant.relay-notices",
  /**
   * Shell → Host: whether this host still holds notices the Shell's calls
   * asked for (#13930), by callId: `watching` while it does, `settled` once it
   * has nothing more for that call, `unknown` for a call it has no record of,
   * as after a restart. Also sends at once what waits for this sender. A host
   * from before this answers UNSUPPORTED.
   */
  RELAY_NOTICE_STATUS: "assistant.relay-notice-status",
  /**
   * Host → Shell: ask the person about one confirm-gated call a Shell
   * assistant is making through MCP_CALL, while no view here can (#13501).
   * Bound to that call, its action and exact arguments, and answered once;
   * the host keeps nothing to reuse. A Shell from before this answers
   * UNSUPPORTED, which leaves the call refused as needing a view.
   */
  RELAY_APPROVE: "assistant.relay-approve",
  /**
   * Host → Shell: RELAY_APPROVE, saying how long the host waits for the answer
   * (#15699), so the Shell's dialog ends inside it. A Shell from before this
   * answers UNSUPPORTED, and is asked by RELAY_APPROVE; a Shell asked that way
   * holds its dialog to the plain deadline.
   */
  RELAY_APPROVE_TIMED: "assistant.relay-approve-timed",
  /**
   * Shell → Host: run one throwaway tool for one of the Shell's assistants
   * (#14444), with no project. Its own method, so a host from before this
   * answers UNSUPPORTED rather than failing MCP_CALL's payload check.
   */
  THROWAWAY_CALL: "assistant.throwaway-call",
  /**
   * Shell → Host: one of the Shell's help sessions ended, so the throwaway
   * runs it launched there go now rather than at their time limits (#14447).
   * The sender is the one the session proved. A host from before this answers
   * UNSUPPORTED, and its runs end on their limits.
   */
  THROWAWAY_RELEASE: "assistant.throwaway-release",
  /**
   * Shell → Host: this host's workers and assistants, as its own directory
   * reads them, for `host.list` with `includeAgents` (#14455). Passive, and
   * naming a run grants nothing over it. A host from before this answers
   * UNSUPPORTED.
   */
  AGENTS: "assistant.agents",
  /**
   * Shell → Host: `terminal.getStatus` in several of this host's projects in
   * one exchange, for `host.status` (#16191). Each project is read in a session
   * the host admits for it, as MCP_CALL's is, and screens and handback
   * messages are redacted here before they leave. A host from before this
   * answers UNSUPPORTED, and the Shell reads each project with MCP_CALL.
   */
  STATUS: "assistant.status",
  /**
   * Shell → Host: which of the Shell's global Assistant sessions coordinates
   * now, or null once none does (#18343), so the host's workers no Assistant
   * of its own hears are offered to it. The latest revision on a link wins. A
   * host from before this answers UNSUPPORTED and keeps its workers' signals.
   */
  WORKER_ENROLL: "assistant.worker-enroll",
  /**
   * Host → Shell: one standing-route line for that coordinator (#18343), held
   * on the host until the Shell claims it just before typing. Observations
   * only. A Shell from before this never enrolls, so is never offered one.
   */
  WORKER_OFFER: "assistant.worker-offer",
  /** Host → Shell: offers the host took back unclaimed, since their waits went elsewhere. */
  WORKER_REVOKE: "assistant.worker-revoke",
  /**
   * Shell → Host: the coordinator's prompt is free for an offer's line. The
   * host grants what it still holds for this Shell, reserved until the
   * Shell's result, or answers that the offer is gone.
   */
  WORKER_CLAIM: "assistant.worker-claim",
  /** Shell → Host: what became of an offer it queued or a grant it claimed. */
  WORKER_RESULT: "assistant.worker-result",
} as const;

/** What a v0.44 Shell calls for the exchanges it sent, answered from retired records (#13496). */
export const RetiredExchangeMethod = {
  /** A resend of a message the host took answers from its record; any other is UNSUPPORTED. */
  SEND: "assistant.send",
  GET_EXCHANGE: "assistant.get-exchange",
  LIST_EXCHANGES: "assistant.list-exchanges",
  CANCEL_EXCHANGE: "assistant.cancel-exchange",
  GET_RESPONSES: "assistant.get-responses",
} as const;

export const MAX_EXCHANGE_BODY_CHARS = 256 * 1024;
export const MAX_EXCHANGE_PAGE = 500;
const MAX_REFERENCE_TASK_IDS = 64;

const id = z.string().min(1).max(256);
const timestamp = z.number().int().min(0);
const nullableTimestamp = timestamp.nullable();

/** 32 random bytes, base64url: only its holder can authenticate as the sender it derives. */
export const SenderCredentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const AuthenticatePayloadSchema = z.object({ credential: SenderCredentialSchema }).strict();

/** A v0.44 send, read only for its messageId: a resend of one the host took. */
export const SendPayloadSchema = z
  .object({
    messageId: id,
    contextId: id,
    referenceTaskIds: z.array(id).max(MAX_REFERENCE_TASK_IDS),
    projectId: id,
    slot: z.number().int().min(0),
    generation: id,
    body: z.string().min(1).max(MAX_EXCHANGE_BODY_CHARS),
  })
  .strict();

export const MessageIdPayloadSchema = z.object({ messageId: id }).strict();

export const ListExchangesPayloadSchema = z
  .object({
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    limit: z.number().int().min(1).max(MAX_EXCHANGE_PAGE).optional(),
  })
  .strict();

export const ExchangeRecordSchema = z
  .object({
    taskId: id,
    senderId: id,
    messageId: id,
    contextId: id,
    referenceTaskIds: z.array(id).max(MAX_REFERENCE_TASK_IDS),
    receiver: z.object({ hostId: id, laneId: id, enrollmentGeneration: id }).strip(),
    state: z.enum(EXCHANGE_STATES),
    outcome: z.string().max(64).nullable(),
    bodyDigest: z.string().max(128),
    bodyBytes: z.number().int().min(0),
    replyDigest: z.string().max(128).nullable(),
    replyBytes: z.number().int().min(0).nullable(),
    delivery: z
      .object({
        attemptedAt: nullableTimestamp,
        acceptedAt: nullableTimestamp,
        wakeTypedAt: nullableTimestamp,
        inboxFetchedAt: nullableTimestamp,
        replyReceivedAt: nullableTimestamp,
        ambiguousAt: nullableTimestamp,
      })
      .strip(),
    cancelRequestedAt: nullableTimestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    expiresAt: timestamp,
    terminalAt: nullableTimestamp,
    tombstonedAt: nullableTimestamp,
    revision: timestamp,
  })
  .strip();

export const SendResultSchema = z
  .object({
    disposition: z.enum(["created", "existing", "tombstoned"]),
    record: ExchangeRecordSchema,
  })
  .strip();

export const ExchangeChangesSchema = z
  .object({
    records: z.array(ExchangeRecordSchema).max(MAX_EXCHANGE_PAGE),
    cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    hasMore: z.boolean(),
    reset: z.boolean(),
  })
  .strip();

/** Longest a relayed call may run on its host: `project.runCheck`'s own ceiling, with room. */
export const MAX_RELAY_RUN_MS = 65 * 60_000;
/** Serialized bytes a relayed call's arguments may take. */
export const MAX_RELAY_ARGS_BYTES = 256 * 1024;
/** Serialized bytes a relayed call's answer may take; a host's own results stay well under. */
export const MAX_RELAY_RESULT_BYTES = 192 * 1024;

/** The longest tool id a relayed call carries, on this machine or over a link. */
export const MAX_RELAY_TOOL_ID_CHARS = 256;

export const McpCallPayloadSchema = z
  .object({
    /** The Shell assistant's own help session: with the sender, who owns what the call makes. */
    helpSessionId: id,
    projectId: id,
    tier: z.enum(["core", "full"]),
    callId: id,
    /** Set on every send after the first: a resend never starts a call the host has no record of. */
    resend: z.boolean(),
    /** Up to 256: a project plugin's action id carries its 64-character project id (#18255). */
    tool: z.string().min(1).max(MAX_RELAY_TOOL_ID_CHARS),
    args: z
      .record(z.string(), z.unknown())
      .refine((args) => Buffer.byteLength(JSON.stringify(args), "utf8") <= MAX_RELAY_ARGS_BYTES),
    /** How long the host may let the tool run; the Shell waits a little longer. */
    runMs: z.number().int().min(1_000).max(MAX_RELAY_RUN_MS),
    /**
     * The Shell's global Assistant sent this only as one of the host's plugin
     * actions that opted into `assistantReach` (#18255): the host runs it only
     * if its own registry says so. A host from before it refuses the field, so
     * such a call never runs on one as anything else.
     */
    pluginAction: z.literal(true).optional(),
  })
  .strict();
export type McpCallPayload = z.infer<typeof McpCallPayloadSchema>;

/** CONVERSATION_MCP_CALL's payload: MCP_CALL's, with the caller's conversation and global mark. */
export const ConversationMcpCallPayloadSchema = McpCallPayloadSchema.extend({
  conversationId: id,
  global: z.literal(true).optional(),
}).strict();

/**
 * A relayed call as the Shell's runtime hands it on (#14545): its payload,
 * and whether the Shell's global Assistant made it, which the runtime knows
 * from its own lane and never from the model's arguments. That travels as
 * the method a call is sent by, GLOBAL_MCP_CALL, never as a payload field.
 * With it, the conversation the caller's lane runs (#17919), from main's own
 * record of the lane, which travels by CONVERSATION_MCP_CALL.
 */
export type RelayCallRequest = McpCallPayload & { global?: true; conversationId?: string };

/** MCP_CANCEL's payload: the call, and the help session that sent it. */
export const McpCancelPayloadSchema = z.object({ helpSessionId: id, callId: id }).strict();
export type McpCancelPayload = z.infer<typeof McpCancelPayloadSchema>;

/**
 * A relayed call cancelled after it went out, whose cancel the host didn't
 * take (#17985): too old to know it, or no answer to it. The call ran on to
 * its own end, so the cancel can't be said to have held. `answer` is what the
 * host answered the call with, when it did, for what the Shell keeps of it.
 */
export class RelayCancelUnconfirmedError extends Error {
  readonly code = "CANCEL_UNCONFIRMED";
  constructor(readonly answer?: McpCallAnswer) {
    super("The host didn't confirm the cancel of a relayed call");
  }
}

/**
 * A host from before plugin actions for another machine's global Assistant
 * (#18255) refused such a call's payload: nothing ran, and a resend can't
 * change that.
 */
export class RelayPluginActionUnsupportedError extends Error {
  readonly code = "PLUGIN_ACTION_UNSUPPORTED";
  constructor() {
    super("The host doesn't take plugin actions from another machine's global Assistant");
  }
}

export const RELAY_REFUSALS = ["control-off", "no-project", "server-off"] as const;
export type RelayRefusal = (typeof RELAY_REFUSALS)[number];

const relayInnerResultSchema = z
  .object({
    isError: z.boolean(),
    structured: z.record(z.string(), z.unknown()).nullable(),
    text: z.string().nullable(),
  })
  .strip();

export const McpCallAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), result: relayInnerResultSchema }).strip(),
  /** A resend the host holds no record of: it may have run, or never arrived. Nothing ran now. */
  z.object({ status: z.literal("unknown") }).strip(),
  /** That callId already named a different call. */
  z.object({ status: z.literal("conflict") }).strip(),
  /**
   * Its Shell cancelled it (#17985): `before` the host handed it to the tool,
   * so nothing ran, or `after`, so the tool was told to stop and may have
   * acted first. Only a Shell that sent MCP_CANCEL is answered this; one
   * downgraded since that resends the call reads it as unreadable, so unknown.
   */
  z.object({ status: z.literal("cancelled"), dispatch: z.enum(["before", "after"]) }).strip(),
  /** Refused before anything ran; a newer host may name a reason this Shell doesn't know. */
  z
    .object({
      status: z.literal("refused"),
      reason: z.union([
        z.enum(RELAY_REFUSALS),
        z
          .string()
          .max(64)
          .transform(() => "server-off" as const),
      ]),
    })
    .strip(),
]);
export type McpCallAnswer = z.infer<typeof McpCallAnswerSchema>;

export const ThrowawayCallPayloadSchema = z
  .object({
    /** With the sender the host authenticated, the only owner of what the call launches. */
    helpSessionId: id,
    tier: z.enum(["core", "full"]),
    callId: id,
    resend: z.boolean(),
    call: HostThrowawayCallSchema,
    /** How long this one call may run on the host; a run's own time limit is its launch's. */
    runMs: z.number().int().min(1_000).max(MAX_RELAY_RUN_MS),
  })
  .strict();
export type ThrowawayCallPayload = z.infer<typeof ThrowawayCallPayloadSchema>;

export const ThrowawayCallAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), result: HostThrowawayToolResultSchema }).strip(),
  /** The tool ran and failed; `not-found` too for a run that isn't the caller's. */
  z.object({ status: z.literal("failed"), reason: z.enum(HOST_THROWAWAY_FAILURES) }).strip(),
  z.object({ status: z.literal("unknown") }).strip(),
  z.object({ status: z.literal("conflict") }).strip(),
  /** Refused before anything ran; a reason this Shell doesn't know reads as turned off. */
  z
    .object({
      status: z.literal("refused"),
      reason: z.union([
        z.enum(HOST_THROWAWAY_REFUSALS),
        z
          .string()
          .max(64)
          .transform(() => "throwaway-off" as const),
      ]),
    })
    .strip(),
]);
export type ThrowawayCallAnswer = z.infer<typeof ThrowawayCallAnswerSchema>;

export const ThrowawayReleasePayloadSchema = z.object({ helpSessionId: id }).strict();
export type ThrowawayReleasePayload = z.infer<typeof ThrowawayReleasePayloadSchema>;

export const AgentsPayloadSchema = z.object({ projectId: id.optional() }).strict();
export type AgentsPayload = z.infer<typeof AgentsPayloadSchema>;

export const AgentsAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("done"),
      directory: AgentDirectorySchema,
      /**
       * This host sends `host.agent-waiting` for its agents' waits (#16188).
       * Absent from a host from before it, which a watch hears only through
       * the person's attention notices.
       */
      waitingEvents: z.boolean().optional(),
      /**
       * The waiting workers in `directory` this host's own route takes to one
       * of its project lanes (#18343), as `host.agent-waiting`'s `heldFor`
       * says of a wait, and hands back should none take them. Absent from an
       * older host, and a list it can't read is read as absent.
       */
      heldForLane: z
        .array(
          z
            .object({ terminalId: id, incarnation: z.number().int().nonnegative() })
            .strip()
        )
        .max(AGENT_DIRECTORY_ENTRIES_MAX)
        .optional()
        .catch(undefined),
    })
    .strip(),
  /** This host doesn't take work from other machines' assistants; nothing was read. */
  z
    .object({
      status: z.literal("refused"),
      reason: z.union([
        z.literal("control-off"),
        z
          .string()
          .max(64)
          .transform(() => "control-off" as const),
      ]),
    })
    .strip(),
]);
export type AgentsAnswer = z.infer<typeof AgentsAnswerSchema>;

/** Longest a host may take over a STATUS read: well past any Shell's own wait for one. */
export const MAX_STATUS_RUN_MS = 60_000;

export const StatusOutputSchema = z
  .object({
    lines: z.number().int().min(1).max(HOST_STATUS_MAX_LINES),
    stripAnsi: z.boolean(),
  })
  .strict();
export type StatusOutput = z.infer<typeof StatusOutputSchema>;

export const StatusProjectSchema = z
  .object({
    projectId: id,
    /** Absent: every agent the host's own directory lists in the project. */
    terminalIds: z.array(id).min(1).max(HOST_STATUS_PROJECT_TERMINALS_MAX).optional(),
  })
  .strict();
export type StatusProject = z.infer<typeof StatusProjectSchema>;

export const StatusPayloadSchema = z
  .object({
    /** The Shell assistant's own help session, as MCP_CALL names it. */
    helpSessionId: id,
    tier: z.enum(["core", "full"]),
    /**
     * The Shell's global Assistant (#14545), from the Shell runtime's own lane.
     * A field here, not a method as GLOBAL_MCP_CALL is: every host that knows
     * this method knows a global Assistant's sessions.
     */
    global: z.literal(true).optional(),
    projects: z.array(StatusProjectSchema).min(1).max(HOST_STATUS_TARGETS_MAX),
    /** Null for state alone. */
    includeOutput: StatusOutputSchema.nullable(),
    /** How long the host may take before answering with what it has read. */
    runMs: z.number().int().min(1).max(MAX_STATUS_RUN_MS),
  })
  .strict();
export type StatusPayload = z.infer<typeof StatusPayloadSchema>;

/**
 * Why one project's read gave nothing: its status read answered with an error
 * (`tool-error`) or with something that isn't a status (`unreadable`); its
 * agents couldn't be listed when no terminals were named, just now
 * (`agents-unread`) or ever on this host (`agents-unsupported`); or it didn't
 * answer in time (`timeout`). A Shell reading an older host project by project
 * also meets a link it can't use (`unreachable`), a host that runs no tools for
 * other machines' assistants (`unsupported`), one that turned this Shell's
 * sender away (`sender-refused`) and one taking no more calls just now
 * (`rate-limited`).
 */
export const PROJECT_STATUS_FAILURES = [
  "tool-error",
  "unreadable",
  "agents-unread",
  "agents-unsupported",
  "timeout",
  "unreachable",
  "unsupported",
  "sender-refused",
  "rate-limited",
] as const;
export type ProjectStatusFailure = (typeof PROJECT_STATUS_FAILURES)[number];

const KnownProjectStatusAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("done"),
      projectId: id,
      /** As `terminal.getStatus` answered there, its text redacted; null when it lists no agents. */
      result: TerminalStatusResultSchema.nullable(),
      /** Every agent was listed: always true for named terminals. */
      complete: z.boolean(),
      /** Agents the directory left out, for its cap. */
      omitted: z.number().int().min(0),
    })
    .strip(),
  z
    .object({
      status: z.literal("refused"),
      projectId: id,
      reason: z.union([
        z.enum(RELAY_REFUSALS),
        z
          .string()
          .max(64)
          .transform(() => "server-off" as const),
      ]),
    })
    .strip(),
  z
    .object({
      status: z.literal("failed"),
      projectId: id,
      reason: z.union([
        z.enum(PROJECT_STATUS_FAILURES),
        z
          .string()
          .max(64)
          .transform(() => "unreadable" as const),
      ]),
    })
    .strip(),
]);

/**
 * One project's read. A project answered in a way this Shell can't read, a
 * status a newer host added included, is that project unreadable: its
 * siblings in the same answer still count.
 */
export const ProjectStatusAnswerSchema = z.union([
  KnownProjectStatusAnswerSchema,
  z
    .object({ projectId: id })
    .strip()
    .transform(({ projectId }) => ({
      status: "failed" as const,
      projectId,
      reason: "unreadable" as const,
    })),
]);
export type ProjectStatusAnswer = z.infer<typeof ProjectStatusAnswerSchema>;

export const StatusAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("done"),
      projects: z.array(ProjectStatusAnswerSchema).max(HOST_STATUS_TARGETS_MAX),
    })
    .strip(),
  /** This host doesn't take work from other machines' assistants; nothing was read. */
  z
    .object({
      status: z.literal("refused"),
      reason: z.union([
        z.literal("control-off"),
        z
          .string()
          .max(64)
          .transform(() => "control-off" as const),
      ]),
    })
    .strip(),
]);
export type StatusAnswer = z.infer<typeof StatusAnswerSchema>;

/** Notices one relay-notices call carries; the host sends the rest in the next. */
export const MAX_RELAY_NOTICES_PER_CALL = 32;

const agentStateSchema = z.enum(["idle", "working", "waiting", "directing", "completed", "exited"]);
const waitingReasonSchema = z.enum(["prompt", "question", "approval", "error"]);

/** A host's observation of a terminal, as `terminalNotify`'s NoticeObservation has it. */
const relayObservationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("state"),
      state: agentStateSchema,
      waitingReason: waitingReasonSchema.optional(),
      // A kind a later host adds is read as absent, never refused with its batch.
      approvalKind: z.literal("trust").optional().catch(undefined),
      handback: z.boolean(),
    })
    .strip(),
  z
    .object({
      kind: z.literal("exit"),
      exitCode: z.number().int().optional(),
      handback: z.boolean(),
    })
    .strip(),
  z.object({ kind: z.literal("closed") }).strip(),
  z
    .object({
      kind: z.literal("not-written"),
      phase: z.enum(["failed", "cancelled", "unknown", "unconfirmed"]),
    })
    .strip(),
  z.object({ kind: z.literal("handback") }).strip(),
]);

export const RelayNoticeSchema = z
  .object({
    /** The host's own id for it, the same on every resend. */
    noticeId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    helpSessionId: id,
    /** The MCP_CALL that armed it. */
    callId: id,
    terminalId: id,
    observation: relayObservationSchema,
    /** It stopped without the done marker its prompt asked for; one more notice may follow. */
    awaitingHandback: z.boolean().optional(),
    /**
     * The host's `lastStateChange` for the state the notice reports, on the
     * host's clock: what `terminal.getStatus` on the host answers as
     * `lastTransitionAt`. Null when no transition matches the observation;
     * absent from a host that predates it. A Shell that predates it strips it.
     * One that is not a time is dropped rather than refusing the batch, which
     * the host would take as final and lose every notice in it.
     */
    lastTransitionAt: z.number().nullable().optional().catch(undefined),
  })
  .strip();
export type RelayNotice = z.infer<typeof RelayNoticeSchema>;

export const RelayNoticesPayloadSchema = z
  .object({ notices: z.array(RelayNoticeSchema).min(1).max(MAX_RELAY_NOTICES_PER_CALL) })
  .strip();
export type RelayNoticesPayload = z.infer<typeof RelayNoticesPayloadSchema>;

/**
 * How long a relayed call's notices are taken (#13500), and so how long its
 * host keeps them for the Shell, across any session the Shell holds (#13930).
 */
export const RELAY_NOTICE_WINDOW_MS = 24 * 60 * 60_000;
/** Calls one notice-status ask names: as many as a Shell follows notices for. */
export const MAX_RELAY_NOTICE_STATUS_CALLS = 256;

const relayNoticeCallSchema = z.object({ helpSessionId: id, callId: id }).strip();

export const RelayNoticeStatusPayloadSchema = z
  .object({ calls: z.array(relayNoticeCallSchema).min(1).max(MAX_RELAY_NOTICE_STATUS_CALLS) })
  .strip();
export type RelayNoticeStatusPayload = z.infer<typeof RelayNoticeStatusPayloadSchema>;

export const RelayNoticeStatusAnswerSchema = z
  .object({
    calls: z
      .array(
        relayNoticeCallSchema.extend({ status: z.enum(["watching", "settled", "unknown"]) }).strip()
      )
      .max(MAX_RELAY_NOTICE_STATUS_CALLS),
  })
  .strip();
export type RelayNoticeStatusAnswer = z.infer<typeof RelayNoticeStatusAnswerSchema>;

/** Lines a relayed approval's preview may carry, and how long each may be. */
export const MAX_RELAY_APPROVAL_LINES = 200;
const MAX_RELAY_APPROVAL_LINE_CHARS = 1_000;

const argsHash = z.string().regex(/^[0-9a-f]{64}$/);

export const RelayApprovePayloadSchema = z
  .object({
    /** The host's own id for this ask; the answer echoes it. */
    approvalId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    helpSessionId: id,
    /** The MCP_CALL being made. */
    callId: id,
    projectId: id,
    /** The action the host would run: the call's own tool, or the one an owned tool stands in for. */
    actionId: z.string().min(1).max(128),
    args: z
      .record(z.string(), z.unknown())
      .refine((args) => Buffer.byteLength(JSON.stringify(args), "utf8") <= MAX_RELAY_ARGS_BYTES),
    /** The canonical hash of `args`, which the answer echoes. */
    argsHash,
    /** What the dialog's question names, read on the host. */
    subject: z.string().min(1).max(256).optional(),
    /** What the call would do, read on the host from the target it acts on. */
    lines: z.array(z.string().max(MAX_RELAY_APPROVAL_LINE_CHARS)).max(MAX_RELAY_APPROVAL_LINES),
    /**
     * Set on, and only on, the global Assistant's close of a finished agent it
     * didn't launch (#16750): how the host read that agent's stop. A Shell from
     * before it rejects the field, which approves nothing.
     */
    closeClass: z.enum(GLOBAL_CLOSE_CLASSES).optional(),
  })
  .strict();
export type RelayApprovePayload = z.infer<typeof RelayApprovePayloadSchema>;

export const RelayApproveTimedPayloadSchema = RelayApprovePayloadSchema.extend({
  /** How long the host waits for the answer, from when it asked. */
  holdBudgetMs: z.number().int().positive(),
}).strict();
export type RelayApproveTimedPayload = z.infer<typeof RelayApproveTimedPayloadSchema>;

/**
 * `refused`: the Shell couldn't put it to anyone — the call isn't one of its
 * own in flight, its assistant's window is gone, or it doesn't ask about that
 * action. Nothing was approved. `skip-preference`: nobody was asked, because
 * the assistant that made the call runs with Daintree's confirmations skipped
 * on the Shell (#15698); it covers the call as an approval would. A host from
 * before it reads it as no answer, and refuses the call.
 */
export const RelayApproveAnswerSchema = z
  .object({
    approvalId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    argsHash,
    decision: z.enum(["approved", "rejected", "timeout", "refused", "skip-preference"]),
  })
  .strip();
export type RelayApproveAnswer = z.infer<typeof RelayApproveAnswerSchema>;

/** Short enough that the Shell's `ho-` prefix keeps it a valid lane wake id. */
const workerOfferId = z.string().regex(/^[A-Za-z0-9-]{1,61}$/);
/** Offers one revoke names; the host sends the rest in the next. */
export const MAX_WORKER_REVOKE_OFFERS = 64;

/** The Shell's coordinating run: its help session, and the PTY launch it runs on there. */
const workerCoordinatorSchema = z
  .object({
    helpSessionId: id,
    terminalId: id,
    launchGeneration: z.number().int().min(0),
  })
  .strip();
export type WorkerCoordinator = z.infer<typeof workerCoordinatorSchema>;

/**
 * How long a host keeps a grant reserved for its Shell with no result and
 * no fresh claim (#18343). Past it the line may have been typed, so it counts
 * as told; a Shell types well inside it.
 */
export const WORKER_GRANT_HOLD_MS = 2 * 60_000;

export const WorkerEnrollPayloadSchema = z
  .object({
    /** The Shell's run of this app: a new one supersedes whatever an earlier one enrolled. */
    instance: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    /** Rises with each enrollment one instance sends, on any link; an older one arriving late is ignored. */
    revision: z.number().int().min(0),
    /** Null withdraws. */
    coordinator: workerCoordinatorSchema.nullable(),
  })
  .strip();
export type WorkerEnrollPayload = z.infer<typeof WorkerEnrollPayloadSchema>;

/**
 * One agent an offer names, as the host's standing route saw it, with what
 * it counts from on the host's clock: a watch of the coordinator's that saw
 * it since has already told it. The Shell knows which host it is on.
 */
const workerOfferAgentSchema = HostWatchAgentSchema.omit({ hostId: true })
  .extend({
    // Read as absent rather than refusing the offer, which the host would take as final.
    approvalKind: z.literal("trust").optional().catch(undefined),
    stoppedAs: z.enum(["idle", "completed"]).optional().catch(undefined),
    since: z.number(),
  })
  .strip();
export type WorkerOfferAgent = z.infer<typeof workerOfferAgentSchema>;
const workerOfferAgentsSchema = z.array(workerOfferAgentSchema).min(1).max(HOST_WATCH_AGENTS_MAX);

export const WorkerOfferPayloadSchema = z
  .object({
    /** The host's id for the line, the same on every claim and result. */
    offerId: workerOfferId,
    /** The run it is offered to, as the Shell enrolled it. */
    coordinator: workerCoordinatorSchema,
    signal: z.enum(["wait", "lane", "finish", "ask"]),
    agents: workerOfferAgentsSchema,
  })
  .strip();
export type WorkerOfferPayload = z.infer<typeof WorkerOfferPayloadSchema>;

/** `queued`: on the coordinator's notice line; false when the Shell can't take it. */
export const WorkerOfferAnswerSchema = z.object({ queued: z.boolean() }).strip();
export type WorkerOfferAnswer = z.infer<typeof WorkerOfferAnswerSchema>;

export const WorkerRevokePayloadSchema = z
  .object({ offerIds: z.array(workerOfferId).min(1).max(MAX_WORKER_REVOKE_OFFERS) })
  .strip();
export type WorkerRevokePayload = z.infer<typeof WorkerRevokePayloadSchema>;

/** A Shell's claims of one offer, numbered from 1: a later one says no earlier grant was typed under. */
const workerClaimNumber = z.number().int().min(1);

export const WorkerClaimPayloadSchema = z
  .object({ offerId: workerOfferId, claim: workerClaimNumber })
  .strip();
export type WorkerClaimPayload = z.infer<typeof WorkerClaimPayloadSchema>;

/** `granted`: type exactly these, now; `withdrawn`: nothing of the offer is to be typed. */
export const WorkerClaimAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("granted"),
      claim: workerClaimNumber,
      agents: workerOfferAgentsSchema,
    })
    .strip(),
  z.object({ status: z.literal("withdrawn") }).strip(),
]);
export type WorkerClaimAnswer = z.infer<typeof WorkerClaimAnswerSchema>;

/**
 * `delivered` / `ambiguous`: its line was written, or may have been.
 * `covered`: the coordinator's own watches told all of it. `unused`: the
 * grant `claim` names lapsed untyped, so the host may take the offer back.
 * `stopped`: the person stopped the coordinator's notices. `unavailable`: it
 * ended untyped and the Shell holds it no longer.
 */
export const WORKER_RESULT_OUTCOMES = [
  "delivered",
  "ambiguous",
  "covered",
  "unused",
  "stopped",
  "unavailable",
] as const;
export type WorkerResultOutcome = (typeof WORKER_RESULT_OUTCOMES)[number];

export const WorkerResultPayloadSchema = z
  .object({
    offerId: workerOfferId,
    outcome: z.enum(WORKER_RESULT_OUTCOMES),
    /** The grant an `unused` gives back. */
    claim: workerClaimNumber.optional(),
  })
  .strip();
export type WorkerResultPayload = z.infer<typeof WorkerResultPayloadSchema>;
