import { z } from "zod";
import { MAX_ASSISTANT_SLOTS } from "../config/assistantSlots.js";
import {
  CLAUDE_USAGE_STATEMENTS,
  CLAUDE_USAGE_WINDOWS,
  CODEX_QUOTA_UNAVAILABLE_REASONS,
} from "./ipc/agentQuota.js";
import { KEPT_PREFERENCE_MAX_CHARS } from "./assistantKeptPreferences.js";

/**
 * One assistant addressing another (#13496): a help session here, or another
 * machine's assistant reaching this one through its Shell's `host.call`.
 * Finding and starting one are their own tools; everything after that is the
 * agent messaging every caller already uses (`terminal.sendCommand` with
 * `handback`, notices, waits, the last-message read, interrupt and close),
 * taking the terminal id these return. Assistants stay out of every generic
 * terminal listing, and no worker pane, plugin or api-key client may target
 * one on any path.
 */

export const ASSISTANT_LIST_TOOL = "assistant.list";
export const ASSISTANT_START_TOOL = "assistant.start";
/**
 * Reopens the conversation a stopped assistant lane keeps (#16763), in its own
 * slot, on its own agent and in its own folder, or refuses: never a fresh one.
 */
export const ASSISTANT_RESUME_TOOL = "assistant.resume";
/**
 * Forgets the conversation a stopped assistant lane keeps (#18358), once the
 * person confirms it, freeing the slot. The agent's own transcript stays.
 */
export const ASSISTANT_FORGET_TOOL = "assistant.forget";
/**
 * This machine's agent quota as an ordinary tool, so `host.call` reads a
 * host's: the Codex account's own reading and the Claude Code usage messages
 * its panes showed (#15727).
 */
export const AGENT_READ_QUOTA_TOOL = "agent.readQuota";

/**
 * Keeps a standing preference the person told their assistant to keep
 * (#18415), for every later session of the caller's own assistant: its
 * project's, or every project's for the global one. Only this machine's own
 * assistants keep one; a relayed caller is refused.
 */
export const ASSISTANT_KEEP_PREFERENCE_TOOL = "assistant.keepPreference";

/** Offered only to an assistant caller, at any in-app tier. */
export const ASSISTANT_CONTROL_TOOL_IDS: ReadonlySet<string> = new Set([
  ASSISTANT_LIST_TOOL,
  ASSISTANT_START_TOOL,
  ASSISTANT_RESUME_TOOL,
  ASSISTANT_FORGET_TOOL,
  ASSISTANT_KEEP_PREFERENCE_TOOL,
  AGENT_READ_QUOTA_TOOL,
]);

const slotSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_ASSISTANT_SLOTS - 1);

/**
 * Whether its recorded conversation could be reopened after a stop (#18552):
 * false with no id recorded, or nothing under it in the agent's own store.
 * Absent when that can't be told, or from a host that predates it.
 */
const resumableSchema = z.boolean().optional();

/**
 * When its pane last showed a usage-limit banner, held until it works again
 * (#18511). Printed text, not an account fact; absent when not observed.
 */
const usageLimitObservedAtSchema = z.number().optional();

export const AssistantListArgsSchema = z.object({});
export type AssistantListArgs = z.infer<typeof AssistantListArgsSchema>;

export const AssistantEntrySchema = z.object({
  terminalId: z.string().describe("Its terminal: what a send, notice, read or close names."),
  generation: z
    .number()
    .describe("Its run's generation. A send passes it back; a restart changes it."),
  slot: z.number(),
  agentId: z.string().nullable(),
  agentState: z
    .enum(["idle", "working", "waiting", "directing", "completed", "exited"])
    .nullable()
    .describe("As last observed; not proof of what it does."),
  waitingReason: z.enum(["prompt", "question", "approval", "error"]).nullable(),
  usageLimitObservedAt: usageLimitObservedAtSchema,
  /** Shown in a window here; false while it runs with no view. */
  attached: z.boolean(),
  /** Started by this caller, so this caller may close it. */
  startedByYou: z.boolean(),
});
export type AssistantEntry = z.infer<typeof AssistantEntrySchema>;

/**
 * This machine's global Assistant, as a project's assistant may address it
 * (#16410): a send and a status read, nothing else, since it is the person's
 * own conversation. Its state is as last observed; the status read has the rest.
 */
export const GlobalAssistantEntrySchema = z.object({
  terminalId: z.string(),
  generation: z.number(),
  agentState: AssistantEntrySchema.shape.agentState,
  usageLimitObservedAt: usageLimitObservedAtSchema,
});
export type GlobalAssistantEntry = z.infer<typeof GlobalAssistantEntrySchema>;

/**
 * A stopped lane whose conversation the project keeps for the person (#16763):
 * what `assistant.resume` reopens, and a slot no start takes.
 */
export const KeptAssistantSlotSchema = z.object({
  slot: z.number(),
  agentId: z.string(),
  capturedAt: z.number().describe("Last recorded, epoch ms."),
  hasConversationId: z.boolean().describe("False: resume is refused."),
});
export type KeptAssistantSlot = z.infer<typeof KeptAssistantSlotSchema>;

/**
 * A global session's side, which follows coordination (#18280): the one that
 * coordinates acts on the fleet and hears its notices, every other is a
 * conversation. A handover swaps two of them; a lone session is both.
 */
export const GLOBAL_ASSISTANT_ROLES = ["coordinator", "conversation"] as const;
export type GlobalAssistantRole = (typeof GLOBAL_ASSISTANT_ROLES)[number];

/** The calling lane itself, which `assistants` leaves out (#18276). */
export const AssistantSelfSchema = z.object({
  slot: z.number(),
  agentId: z.string(),
  /** A global session's side as of this listing (#18280); absent for a project's lane. */
  role: z.enum(GLOBAL_ASSISTANT_ROLES).optional(),
  resumable: resumableSchema,
  usageLimitObservedAt: usageLimitObservedAtSchema,
});
export type AssistantSelf = z.infer<typeof AssistantSelfSchema>;

/**
 * An assistant as the listing names it. To a global session, its listing's
 * assistants are the other global sessions, each with its side (#18322).
 */
export const AssistantListEntrySchema = AssistantEntrySchema.extend({
  role: z.enum(GLOBAL_ASSISTANT_ROLES).optional(),
  resumable: resumableSchema.describe("False: resume fails."),
});
export type AssistantListEntry = z.infer<typeof AssistantListEntrySchema>;

export const AssistantListResultSchema = z.object({
  projectId: z.string(),
  /** Absent when the caller isn't one of this project's lanes. */
  self: AssistantSelfSchema.optional(),
  assistants: z.array(AssistantListEntrySchema),
  vacantSlots: z.array(z.number()).describe("Slots to start in."),
  keptSlots: z
    .array(KeptAssistantSlotSchema)
    .describe("Stopped slots keeping a conversation: resume one, never start there."),
  /**
   * To a global session (#18280), the coordinator while another session runs
   * it, or for the coordinator its lowest-numbered peer: `assistants` names
   * every one (#18322).
   */
  global: GlobalAssistantEntrySchema.nullable().describe(
    "This machine's global Assistant: send and status only. Null if none runs."
  ),
});
export type AssistantListResult = z.infer<typeof AssistantListResultSchema>;

export const AssistantStartArgsSchema = z.object({
  slot: slotSchema
    .optional()
    .describe("A vacant slot, not a kept one. Omit for the lowest vacant one."),
  agentId: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("claude, codex, copilot or antigravity. Omit for this machine's default."),
});
export type AssistantStartArgs = z.infer<typeof AssistantStartArgsSchema>;

export const AssistantResumeArgsSchema = z.object({
  slot: slotSchema.describe("A slot the assistant listing names as kept."),
});
export type AssistantResumeArgs = z.infer<typeof AssistantResumeArgsSchema>;

export const AssistantForgetArgsSchema = z.object({
  slot: slotSchema.describe("A slot the assistant listing names as kept."),
});
export type AssistantForgetArgs = z.infer<typeof AssistantForgetArgsSchema>;

/** The kept conversation a confirmed forget let go (#18358); its slot is vacant now. */
export const AssistantForgetResultSchema = z.object({
  slot: z.number(),
  agentId: z.string(),
  capturedAt: z.number(),
});
export type AssistantForgetResult = z.infer<typeof AssistantForgetResultSchema>;

export const AssistantKeepPreferenceArgsSchema = z.object({
  text: z
    .string()
    .min(1)
    .max(KEPT_PREFERENCE_MAX_CHARS)
    .describe("One preference, in the user's words."),
});
export type AssistantKeepPreferenceArgs = z.infer<typeof AssistantKeepPreferenceArgsSchema>;

export const AssistantKeepPreferenceResultSchema = z.object({
  kept: z.string(),
  scope: z.enum(["project", "global"]).describe("This project, or every project."),
  alreadyKept: z.boolean(),
});
export type AssistantKeepPreferenceResult = z.infer<typeof AssistantKeepPreferenceResultSchema>;

export const ASSISTANT_NOT_READY_REASONS = ["timed-out", "agent-error", "tools-not-ready"] as const;

export const AssistantStartResultSchema = z.object({
  assistant: AssistantEntrySchema,
  ready: z
    .boolean()
    .describe("At its prompt, tools connected. False: it runs; don't start another."),
  notReadyReason: z.enum(ASSISTANT_NOT_READY_REASONS).nullable(),
});
export type AssistantStartResult = z.infer<typeof AssistantStartResultSchema>;

export const AgentReadQuotaArgsSchema = z.object({});
export type AgentReadQuotaArgs = z.infer<typeof AgentReadQuotaArgsSchema>;

const codexQuotaWindowSchema = z.object({
  usedPercent: z.number().describe("Percent of this window's limit used, 0-100."),
  windowDurationMins: z.number().describe("The window's length in minutes; 300 is 5 hours."),
  resetsAt: z.number().nullable().describe("When it resets, epoch ms; null when Codex didn't say."),
});

const claudeUsageReadingSchema = z.object({
  window: z.enum(CLAUDE_USAGE_WINDOWS).describe("The limit as Claude Code named it."),
  statement: z
    .enum(CLAUDE_USAGE_STATEMENTS)
    .describe("used: usedPercent exact. over: past usedPercent. reached: limit hit."),
  usedPercent: z.number().nullable(),
  resetsAt: z
    .number()
    .nullable()
    .describe("Printed reset in epoch ms or null. At or before now, the window is over."),
  terminalId: z.string().describe("The pane that showed it."),
  observedAt: z.number().describe("When it showed, epoch ms."),
});

export const AgentReadQuotaResultSchema = z.object({
  claude: z.object({
    source: z
      .literal("seen-in-panes")
      .describe("Claude Code's own messages in this machine's panes, not a live account reading."),
    readings: z.array(claudeUsageReadingSchema).describe("Latest per limit, if seen."),
  }),
  codex: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      planType: z.string().nullable(),
      windows: z.array(codexQuotaWindowSchema).describe("Shortest window first."),
      fetchedAt: z.number().describe("When it was read from Codex, epoch ms; cached up to 30 s."),
    }),
    z.object({
      status: z.literal("unavailable"),
      reason: z.enum(CODEX_QUOTA_UNAVAILABLE_REASONS),
      fetchedAt: z.number(),
    }),
  ]),
});
export type AgentReadQuotaResult = z.infer<typeof AgentReadQuotaResultSchema>;

/** Refusal codes the assistant tools and assistant targets answer with. */
export const ASSISTANT_TARGET_REFUSALS = {
  /** No assistant in the caller's project runs under that terminal id. */
  notFound: "ASSISTANT_NOT_FOUND",
  /** The run named by `generation` is not the one running now. */
  restarted: "ASSISTANT_RESTARTED",
  /** Mid-turn, a draft in its composer, or stopped on something only a person answers. */
  busy: "ASSISTANT_BUSY",
  /** Its CLI hasn't been served Daintree's tools yet (#18553): nothing was sent. */
  toolsNotReady: "ASSISTANT_TOOLS_NOT_READY",
  /** Only an assistant this caller started may be closed by it. */
  notStarter: "ASSISTANT_NOT_STARTED_BY_YOU",
  /** Starting one was refused: no project, no vacant slot, a kept slot, or it could not launch. */
  startRefused: "ASSISTANT_START_REFUSED",
  /** Reopening a kept conversation was refused (#16763): nothing started, fresh or otherwise. */
  resumeRefused: "ASSISTANT_RESUME_REFUSED",
  /** Forgetting a kept conversation was refused or declined (#18358): the slot still keeps it. */
  forgetRefused: "ASSISTANT_FORGET_REFUSED",
  /** The global Assistant takes a project assistant's send or status read, nothing else (#16410). */
  globalSendOnly: "ASSISTANT_GLOBAL_SEND_ONLY",
} as const;

/**
 * The run an input tool names (#13496, #14551): an assistant by the
 * generation `assistant.list` gave, a worker the global Assistant didn't
 * launch by the `incarnation` from `host.list`. Both are its launch generation.
 */
export const RunGenerationArgSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Run you read: assistant-listing generation or host-listing incarnation.");

/** Refusal codes the global Assistant's steer of a worker answers with (#14551). */
export const WORKER_STEER_REFUSALS = {
  /** No terminal of the call's project runs under that id, or it can't be read. */
  notFound: "WORKER_NOT_FOUND",
  /** A plain shell, an ended process, or an assistant: no worker agent to steer. */
  notAgent: "WORKER_NOT_AGENT",
  /** The run named by `generation` is not the one running now. */
  restarted: "WORKER_RESTARTED",
  /** Input since its agent settled, or a submission still going in: a person's turn. */
  typing: "WORKER_TYPED_INPUT",
  /** Not where a prompt is admitted, or another call is writing to it. */
  busy: "WORKER_BUSY",
  /** Some keys went in before a check stopped the rest. */
  partial: "WORKER_KEYS_PARTIAL",
  /** A slash command that isn't one of the fixed forms its agent takes from a steer (#16101). */
  commandNotAllowed: "WORKER_COMMAND_NOT_ALLOWED",
} as const;

/**
 * How a finished agent the global Assistant didn't launch may be closed
 * (#16750), as the host it runs on read it. `handback`: its stop handed the
 * work back, so the person's Daintree confirmations decide. `requires-person`:
 * it stopped on an error, such as a usage limit it can resume from, or it is a
 * held pane with no process behind it (#18406), so only the person's own yes
 * closes it: neither Never ask nor a tick reaches it.
 */
export const GLOBAL_CLOSE_CLASSES = ["handback", "requires-person"] as const;
export type GlobalCloseClass = (typeof GLOBAL_CLOSE_CLASSES)[number];

/**
 * The hold the person said yes to closing (#18406): its reason and when
 * restore held the pane, as its listing reported them. Main sends it with the
 * owned close it dispatches for a held pane, and the pane's view or its saved
 * layout closes the pane only while it is still held exactly so, checked in the
 * same step as the close, so a pane started since is never closed.
 */
export const GlobalHeldCloseGuardSchema = z.object({
  reason: z.string().min(1),
  restoredAt: z.number(),
});
export type GlobalHeldCloseGuard = z.infer<typeof GlobalHeldCloseGuardSchema>;

/** The owned close main dispatches for a held pane: the pane and its hold. */
export const GlobalHeldCloseArgsSchema = z.object({
  terminalId: z.string().min(1),
  held: GlobalHeldCloseGuardSchema,
});
