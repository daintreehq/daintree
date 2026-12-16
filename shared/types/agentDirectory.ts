import { z } from "zod";
import { MAX_ASSISTANT_SLOTS } from "../config/assistantSlots.js";
import { TERMINAL_NOTIFY_DELIVERY_STATUSES } from "./terminalNotify.js";
import { HANDBACK_REPORTS } from "./handback.js";
import { USAGE_LIMIT_OBSERVED_AT_DESCRIPTION } from "./terminalStatus.js";

/**
 * The agent directory (#14160): one typed, passive list of a host's workers and
 * Daintree Assistants for first-party callers (Canopy, the assistant picker,
 * `host.list`'s optional agent inventory). It is a separate projection from the
 * fleet and the worker listings, which keep excluding assistants; it grants no
 * authority over what it names and starts, resumes or reads nothing to list it.
 *
 * Role is never the agent: a worker and an assistant can both run `claude`.
 * Every field is something main observed or holds; none is a conclusion drawn
 * from them. Terminal contents, handback text, credentials and paths are not
 * directory data.
 */

/** Most entries one host's directory names; the rest are counted in `omitted`. */
export const AGENT_DIRECTORY_ENTRIES_MAX = 256;
/** Longest display label kept; a longer one is cut. */
export const AGENT_DIRECTORY_LABEL_MAX = 120;
/** Most projects whose resumable assistants one read looks up. */
export const AGENT_DIRECTORY_RESUMABLE_PROJECTS_MAX = 50;
/**
 * The compact JSON a full directory fits in. The cap on entries and labels
 * keeps a host under it by construction; it bounds the MCP result, whose text
 * is capped at 50 KiB, with room for the rest of `host.list`.
 */
export const AGENT_DIRECTORY_BYTES_MAX = 48 * 1024;

const hostIdSchema = z.string().min(1).max(64);
const idSchema = z.string().min(1).max(256);
const laneSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_ASSISTANT_SLOTS - 1);

/** A project, or the one global assistant of an install, which is no project and no host's. */
export const AgentDirectoryScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("project"), projectId: idSchema }),
  z.object({ kind: z.literal("global") }),
]);
export type AgentDirectoryScope = z.infer<typeof AgentDirectoryScopeSchema>;

/**
 * A live run, exactly. `incarnation` is the run's launch generation: a terminal
 * id reused after a kill or a restart carries a new one, so a target that
 * named the old run no longer matches. The same terminal id on two hosts is two
 * subjects, told apart by `hostId`.
 */
export const AgentDirectorySubjectSchema = z.object({
  hostId: hostIdSchema,
  scope: AgentDirectoryScopeSchema,
  terminalId: idSchema,
  incarnation: z.number().int().nonnegative(),
  /** A project assistant's lane (slot); absent for a worker. */
  lane: laneSchema.optional(),
});
export type AgentDirectorySubject = z.infer<typeof AgentDirectorySubjectSchema>;

/** Whether two subjects name the same run: one terminal, one PTY launch. A successor never matches. */
export function isSameAssistantRun(
  a: AgentDirectorySubject | null,
  b: AgentDirectorySubject | null
): boolean {
  return (
    a !== null && b !== null && a.terminalId === b.terminalId && a.incarnation === b.incarnation
  );
}

const agentStateSchema = z.enum(["idle", "working", "waiting", "directing", "completed", "exited"]);
const waitingReasonSchema = z.enum(["prompt", "question", "approval", "error"]);

/** Most pending confirmations one assistant's entry names; the rest are counted. */
export const AGENT_DIRECTORY_CONFIRMATIONS_MAX = 4;

/**
 * A Daintree confirmation an assistant's own call is waiting on (#14165): the
 * dialog the person answers in the view the assistant's session is pinned to.
 * Naming it grants nothing — it is answered there or nowhere, and only while
 * that very call waits. Its arguments are not directory data.
 */
export const AgentDirectoryConfirmationSchema = z.object({
  /** The action the call asked to run. */
  actionId: z.string().min(1).max(128),
  /** Epoch ms the call started waiting on the person. */
  since: z.number(),
  /** Epoch ms by which the call has failed if still unanswered; it can end sooner. */
  expiresAt: z.number(),
});
export type AgentDirectoryConfirmation = z.infer<typeof AgentDirectoryConfirmationSchema>;

/**
 * The terminal notices an assistant asked for, as main holds them for it. A
 * zero `pending` says only that it watches nothing now: not that it stopped
 * working, or failed to.
 */
export const AgentDirectoryNoticesSchema = z.object({
  /** Terminals it is waiting to hear about. */
  pending: z.number().int().nonnegative(),
  /** Notices that fired and have not reached its prompt yet. */
  ready: z.number().int().nonnegative(),
  /** Where its next delivery stands. */
  delivery: z.enum(TERMINAL_NOTIFY_DELIVERY_STATUSES),
});
export type AgentDirectoryNotices = z.infer<typeof AgentDirectoryNoticesSchema>;

export const AgentDirectoryLiveEntrySchema = z.object({
  state: z.literal("live"),
  role: z.enum(["worker", "assistant"]),
  subject: AgentDirectorySubjectSchema,
  /** The agent implementation, as last observed or launched; not the role. */
  agentId: z.string().nullable(),
  agentState: agentStateSchema.nullable(),
  waitingReason: waitingReasonSchema.nullable(),
  /**
   * Which selector an approval wait shows, when its screen named it (#18170);
   * absent otherwise, and for a kind a later host adds.
   */
  approvalKind: z.literal("trust").optional().catch(undefined),
  /** Epoch ms of the last observed state change. */
  since: z.number().nullable(),
  /**
   * When its pane last showed a usage-limit banner, held until it works again
   * (#18511): printed text, not an account fact. Absent when not observed, and
   * from a host that doesn't report it.
   */
  usageLimitObservedAt: z
    .number()
    .optional()
    .catch(undefined)
    .describe(USAGE_LIMIT_OBSERVED_AT_DESCRIPTION),
  /** The pane's own title, cut to a short label; null when it has none. */
  label: z.string().nullable(),
  /** An assistant shown in a window here; false while it runs with no view; null for a worker. */
  attached: z.boolean().nullable(),
  /**
   * The run's last handback marker, without its text; null if never observed.
   * `report` is which marker the agent printed, its own claim; a host that
   * doesn't report it leaves it out.
   */
  handback: z
    .object({ observedAt: z.number(), report: z.enum(HANDBACK_REPORTS).optional() })
    .nullable(),
  /**
   * An assistant's Daintree confirmations still waiting, oldest first; absent
   * for a worker, and from a host that doesn't report them.
   */
  confirmations: z
    .object({
      waiting: z.array(AgentDirectoryConfirmationSchema).max(AGENT_DIRECTORY_CONFIRMATIONS_MAX),
      /** Waiting ones left out for the cap. */
      omitted: z.number().int().nonnegative(),
    })
    .optional(),
  /** An assistant's terminal notices; null when it holds none, absent where not reported. */
  notices: AgentDirectoryNoticesSchema.nullable().optional(),
  /** The name the person gave an assistant (#16213); absent when none. Display only. */
  personaName: z.string().optional(),
  /** The emoji the person gave an assistant; absent when none. Display only. */
  personaEmoji: z.string().optional(),
});
export type AgentDirectoryLiveEntry = z.infer<typeof AgentDirectoryLiveEntrySchema>;

/**
 * An assistant conversation main holds a resume pointer for, with no process
 * running. It names no terminal and no incarnation, so nothing can target it
 * as a live run; resuming it is the person's own explicit action.
 */
export const AgentDirectoryResumableEntrySchema = z.object({
  state: z.literal("resumable"),
  role: z.literal("assistant"),
  hostId: hostIdSchema,
  scope: z.object({ kind: z.literal("project"), projectId: idSchema }),
  lane: laneSchema,
  agentId: z.string().nullable(),
  /** Epoch ms the pointer was recorded. */
  capturedAt: z.number(),
});
export type AgentDirectoryResumableEntry = z.infer<typeof AgentDirectoryResumableEntrySchema>;

export const AgentDirectoryEntrySchema = z.discriminatedUnion("state", [
  AgentDirectoryLiveEntrySchema,
  AgentDirectoryResumableEntrySchema,
]);
export type AgentDirectoryEntry = z.infer<typeof AgentDirectoryEntrySchema>;

/**
 * What a read of one host covered. Only `ok` with `complete` and no `omitted`
 * is a full inventory, the one an absent entry may be read from; an empty list
 * under anything else says nothing about what runs.
 *
 * - `ok`: read now.
 * - `stale`: the read failed; the entries are the last known, from `observedAt`.
 * - `unreachable`: no link, nothing known to show, or reading it isn't
 *   allowed now: this Shell's control switch for the host, or the host's own
 *   consent, is off.
 * - `unsupported`: the host can't be read this way: it runs a Daintree from
 *   before agent directories could be read remotely.
 */
export const AGENT_DIRECTORY_COVERAGE = ["ok", "stale", "unreachable", "unsupported"] as const;
export type AgentDirectoryCoverage = (typeof AGENT_DIRECTORY_COVERAGE)[number];

export const AgentDirectorySchema = z.object({
  coverage: z.enum(AGENT_DIRECTORY_COVERAGE),
  /** Epoch ms the entries were observed; not when they were returned. Null with no entries known. */
  observedAt: z.number().nullable(),
  /** Every source answered. False when a pty shard did not, so entries may be missing. */
  complete: z.boolean(),
  /**
   * Entries left out, after the project filter: for the cap on entries, for
   * the byte budget, and for lanes the reading Shell's build can't name.
   */
  omitted: z.number().int().nonnegative(),
  entries: z.array(AgentDirectoryEntrySchema),
});
export type AgentDirectory = z.infer<typeof AgentDirectorySchema>;

/** Never a full inventory: nothing was read, or what was read can't be the whole. */
export function unreadAgentDirectory(
  coverage: Exclude<AgentDirectoryCoverage, "ok" | "stale">
): AgentDirectory {
  return { coverage, observedAt: null, complete: false, omitted: 0, entries: [] };
}

/** Whether an empty `entries` may be read as "nothing runs". */
export function isFullAgentDirectory(directory: AgentDirectory): boolean {
  return directory.coverage === "ok" && directory.complete && directory.omitted === 0;
}

/**
 * A directory as the host it was read from is addressed here: its own entries
 * name it `local`, and a Shell knows it by its own id for it. Scope, lane,
 * terminal and incarnation are kept exactly.
 */
export function agentDirectoryAs(hostId: string, directory: AgentDirectory): AgentDirectory {
  return {
    ...directory,
    entries: directory.entries.map((entry): AgentDirectoryEntry =>
      entry.state === "live"
        ? { ...entry, subject: { ...entry.subject, hostId } }
        : { ...entry, hostId }
    ),
  };
}

/**
 * The directory a Shell that reads lanes below `laneCount` can parse: entries
 * in a higher lane are counted in `omitted` rather than sent, since one such
 * lane fails that Shell's whole answer. Workers carry no lane and always stay.
 */
export function agentDirectoryForLanes(
  directory: AgentDirectory,
  laneCount: number
): AgentDirectory {
  const entries = directory.entries.filter((entry) => {
    const lane = entry.state === "live" ? entry.subject.lane : entry.lane;
    return lane === undefined || lane < laneCount;
  });
  if (entries.length === directory.entries.length) return directory;
  return {
    ...directory,
    omitted: directory.omitted + directory.entries.length - entries.length,
    entries,
  };
}

export function cutAgentLabel(label: string | undefined | null): string | null {
  const text = label?.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > AGENT_DIRECTORY_LABEL_MAX
    ? `${text.slice(0, AGENT_DIRECTORY_LABEL_MAX - 1)}…`
    : text;
}

/**
 * Keeps the leading entries whose compact JSON fits `maxBytes`, counting the
 * rest in `omitted`; live entries lead, so resumable ones are cut first. The
 * cut is measured with its `omitted` at the most it can grow to, so a count
 * that gains digits never carries it past the budget.
 */
export function fitAgentDirectory(
  directory: AgentDirectory,
  maxBytes: number = AGENT_DIRECTORY_BYTES_MAX
): AgentDirectory {
  const encoder = new TextEncoder();
  const bytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
  if (bytes(directory) <= maxBytes) return directory;
  let used = bytes({
    ...directory,
    omitted: directory.omitted + directory.entries.length,
    entries: [],
  });
  let kept = 0;
  for (const entry of directory.entries) {
    used += bytes(entry) + (kept > 0 ? 1 : 0);
    if (used > maxBytes) break;
    kept += 1;
  }
  return {
    ...directory,
    omitted: directory.omitted + directory.entries.length - kept,
    entries: directory.entries.slice(0, kept),
  };
}
