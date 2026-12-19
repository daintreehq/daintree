import { z } from "zod";
import type { WaitingReason } from "./agent.js";
import { AgentDirectorySchema } from "./agentDirectory.js";
import {
  ASSISTANT_HOST_SETTING_KEYS,
  AssistantHostSettingsPatchFieldsSchema,
} from "./hostSettings.js";
import { HostThrowawayCallSchema } from "./hostThrowaway.js";
import { HostBringBackAnswerSchema } from "./hostWake.js";
import { CANOPY_TRASH_LIMIT } from "../config/trash.js";
import { SshHostKeyGapSchema, SshListenerGapSchema } from "./hostSshHostKeys.js";
import { TerminalStatusEntrySchema, TerminalStatusResultSchema } from "./terminalStatusSchemas.js";

/**
 * This Shell's reach into its Remote Hosts for its own assistants (#13493,
 * #13496): `host.list` to see them, and `host.call` to run one of a host's own
 * Daintree tools there, through the host's own MCP gates. Delegating to a
 * host's assistant is ordinary agent messaging run through `host.call`
 * (`assistant.list`, `assistant.start`, `terminal.sendCommand` with
 * `handback`, notices, the last-message read). Every tool runs in main for one
 * of this machine's own assistants, never through a renderer or a host's MCP key.
 * This machine's own id, `local`, reaches its other projects the same way, in
 * process (#14024).
 *
 * A tool answers with an `outcome` naming what happened. Only a caller that
 * isn't one of this machine's assistants, or arguments that don't parse, are
 * tool errors; a host that is switched off, unreachable or too old, or a call
 * whose fate isn't known yet, is a result the caller can act on.
 */

export const HOST_LIST_TOOL = "host.list";
/**
 * Runs one of a host's own Daintree tools for this Shell's assistant (#13493),
 * over the link the Shell already holds. Offered from the start of every
 * assistant session in one of this machine's views, hosts or not, since a
 * client that reads its tool list once never learns of a host added later.
 */
export const HOST_CALL_TOOL = "host.call";
/**
 * Makes sure the calling assistant's project is on a host (#14140), with
 * nobody clicking: the host's own copy found, else cloned there by the host,
 * and the branch's worktree made when asked. Nothing opens or switches in a
 * window, nothing is pushed or sent, no setup recipe runs and no lease is
 * taken; anything that needs the person comes back as a question.
 */
export const HOST_ENSURE_PROJECT_TOOL = "host.ensureProject";

/**
 * Reads and changes a host's own named settings (#14167), such as turning
 * Canopy on across several hosts, with no project or window there. Every
 * change is previewed first and applied only once the person approves exactly
 * that preview, in a dialog this Shell raises; nothing the caller says counts
 * as approval.
 */
export const HOST_SETTINGS_TOOL = "host.settings";

/**
 * One notice when a host's link or capacity is first observed meeting a
 * condition the caller named (#14463), or when an agent on a host is first
 * seen starting to wait for a reason the caller named (#16188), so an
 * assistant holding work or covering for the person can end its turn.
 * Passive: it reads the link, summaries and agent transitions this Shell
 * already hears, never dials, holds or wakes a host, and acts on nothing when
 * it fires.
 */
export const HOST_WATCH_TOOL = "host.watch";

/**
 * Tries to bring back a host whose link is down (#16170): a wake sent first
 * where one is set up and this machine is on the host's LAN, then a dial that
 * starts Daintree there in Host mode where its Host mode is on. Bounded, one
 * attempt per host that later calls join, and answered with what was
 * observed. Never changes the host's settings or turns Host mode on.
 */
export const HOST_BRING_BACK_TOOL = "host.bringBack";

/**
 * `terminal.getStatus` for terminals in many projects on many hosts, in one
 * answer (#16191). Each project is read as `host.call` would read it there,
 * through the same gates, and every host is read at once. Screen text and
 * handback messages are redacted before they leave the machine they were read
 * on. Directory data stays without text: this is a read the caller asks for.
 */
export const HOST_STATUS_TOOL = "host.status";

/**
 * Opens an agent CLI's own sign-in on a connected host (#18197), as the Sign
 * in on that CLI's row in Settings → Hosts does, in the window showing the
 * calling assistant. The assistant only starts it: the terminal is the
 * person's to read and type into, and nothing it answers says whether the
 * sign-in worked.
 */
export const HOST_START_AGENT_SIGN_IN_TOOL = "host.startAgentSignIn";

/**
 * Reads one connected host's SSH host public keys over the link (#18258), as
 * the Host sees them on its machine, never by scanning the network. Each
 * answer names the trust the link's own ssh connection rests on, since the
 * reading is worth no more than that, and marks the key Daintree pins for it.
 */
export const HOST_SSH_HOST_KEYS_TOOL = "host.sshHostKeys";

/**
 * Hands a named set of this machine's agent runs to the person's own Trash
 * review in Canopy (#18494), nothing ticked: the person looks at each, ticks
 * what goes, and Canopy's Trash closes it. Only the coordinating global
 * Assistant calls it, and its answer is the same whichever runs it names, so
 * it says nothing a refused close didn't.
 */
export const HOST_REVIEW_TRASH_TOOL = "host.reviewTrash";

export const HOST_CONTROL_TOOL_IDS: ReadonlySet<string> = new Set([
  HOST_LIST_TOOL,
  HOST_CALL_TOOL,
  HOST_ENSURE_PROJECT_TOOL,
  HOST_SETTINGS_TOOL,
  HOST_WATCH_TOOL,
  HOST_BRING_BACK_TOOL,
  HOST_STATUS_TOOL,
  HOST_START_AGENT_SIGN_IN_TOOL,
  HOST_SSH_HOST_KEYS_TOOL,
  HOST_REVIEW_TRASH_TOOL,
]);

/** Most projects `host.list` names for one host in one answer: a page. */
export const HOST_LIST_PROJECTS_MAX = 50;
/**
 * Most bytes the project pages of one `host.list` answer take across every
 * host; a page that would go over is cut short, and its cursor goes on from there.
 */
export const HOST_LIST_PROJECT_BYTES_MAX = 32 * 1024;
/** Longest project name a page carries, so one project always fits a page. */
export const HOST_LIST_PROJECT_NAME_MAX = 256;
export const HOST_LIST_PROJECT_QUERY_MAX = 128;
export const HOST_LIST_PROJECT_CURSOR_MAX = 1024;

export const HOST_CONTROL_OUTCOMES = [
  "ok",
  "ambiguous",
  "opted_out",
  "disconnected",
  "unsupported",
  "policy_rejected",
  "expired",
  "not_found",
  "rate_limited",
  "too_large",
  "conflict",
  "confirmation_timeout",
] as const;

export type HostControlOutcomeCode = (typeof HOST_CONTROL_OUTCOMES)[number];

const outcomeSchema = z.enum(HOST_CONTROL_OUTCOMES);
const hostIdSchema = z.string().min(1).max(64).describe("A host id from the host list.");
const idSchema = z.string().min(1).max(256);

const outcomeFields = {
  outcome: outcomeSchema,
  /** Plain words on what the outcome means and what to do next; fixed text. */
  detail: z.string().nullable(),
  /** Set with `rate_limited`: how long until a retry may succeed. */
  retryAfterMs: z.number().nullable(),
};

export const HostListArgsSchema = z.object({
  includeAgents: z
    .boolean()
    .optional()
    .describe(
      "Also list each host's agents: its workers and Daintree Assistants, as observed. Read the coverage before reading an empty list as nothing running."
    ),
  projectId: idSchema
    .optional()
    .describe(
      "With includeAgents, list only the agents of this project (a projectId from the list)."
    ),
  hostId: hostIdSchema.optional().describe("List only this host."),
  projectQuery: z
    .string()
    .min(1)
    .max(HOST_LIST_PROJECT_QUERY_MAX)
    .optional()
    .describe("Only projects whose name contains this, any case."),
  projectCursor: z
    .string()
    .min(1)
    .max(HOST_LIST_PROJECT_CURSOR_MAX)
    .optional()
    .describe("A projectInventory.nextCursor: that host's next page, same query."),
  sampleLocalLoad: z
    .boolean()
    .optional()
    .describe('With hostId "local": sample its load now unless fresh. Up to 3 s.'),
});
export type HostListArgs = z.infer<typeof HostListArgsSchema>;

/** Most installed CLIs `host.list` names for one host; the rest are counted in `omitted`. */
export const HOST_LIST_CLIS_MAX = 32;

const HostListHandshakeSchema = z.object({
  version: z.string(),
  commit: z.string(),
  protocolVersion: z.number(),
  platform: z.enum(["darwin", "linux"]),
  arch: z.enum(["x64", "arm64"]),
});

/** The link as this Shell observed it: flags it saw, never a cause it guessed. */
export const HostListLinkSchema = z.object({
  status: z.enum([
    "local",
    "disconnected",
    "connecting",
    "connected",
    "unreachable",
    "version-mismatch",
    "driven-elsewhere",
  ]),
  attempt: z.number().nullable(),
  restarting: z.boolean().describe("It said it was shutting down; still retried."),
  hostModeOff: z.boolean().describe("ssh got in; no Daintree in Host mode there."),
  stoppedRetrying: z
    .boolean()
    .nullable()
    .describe("Waits for a Connect: login refused, Host mode off or unusable."),
  disconnectedByPerson: z.boolean(),
  quietSince: z.number().nullable().describe("Connected; silent since."),
  mismatch: z
    .object({
      kind: z.enum(["protocol", "version", "commit"]),
      local: z.string(),
      remote: z.string(),
    })
    .nullable()
    .describe("Builds differ; blocking only under version-mismatch."),
});
export type HostListLink = z.infer<typeof HostListLinkSchema>;

export const HostListBuildSchema = z.object({
  source: z.enum(["connected", "rejected", "last-seen", "unknown"]),
  handshake: HostListHandshakeSchema.nullable(),
});
export type HostListBuild = z.infer<typeof HostListBuildSchema>;

export const HostListAgentClisSchema = z
  .object({
    coverage: z.enum(["observed", "stale", "unknown"]),
    sampledAt: z.number().nullable(),
    installed: z
      .array(z.object({ agentId: z.string(), version: z.string().nullable() }))
      .max(HOST_LIST_CLIS_MAX),
    omitted: z.number(),
  })
  .describe("Installed only: sign-in and quota unknown. Absence unproven.");
export type HostListAgentClis = z.infer<typeof HostListAgentClisSchema>;

/**
 * Who changes a host's project right now, as that host reads it for the Shell
 * asking (#18355): that Shell's own view, a window on the host itself, another
 * Shell, nobody (the host runs a relayed change itself), or a holder whose
 * view went and whose place the host is keeping for a moment.
 */
export const HOST_PROJECT_DRIVERS = [
  "this-shell",
  "host",
  "other-shell",
  "vacant",
  "away",
] as const;
export type HostProjectDriver = (typeof HOST_PROJECT_DRIVERS)[number];

export const HostListEntrySchema = z.object({
  hostId: z.string(),
  name: z.string(),
  connection: z.enum(["connected", "connecting", "disconnected"]),
  link: HostListLinkSchema,
  build: HostListBuildSchema,
  agentClis: HostListAgentClisSchema,
  rttMs: z.number().nullable(),
  lastSeenAt: z.number().nullable(),
  load: z
    .object({
      sampledAt: z.number(),
      receivedAt: z.number().nullable(),
      ageMs: z.number().nullable().describe("At most this old. Null: unknown."),
      stale: z.boolean().describe("Untrusted: live figures are null, not zero."),
      staleReason: z
        .enum(["age-limit", "clock-uncertain", "earlier-link"])
        .nullable()
        .describe(
          "clock-uncertain: no age bound, timestamp off this clock. earlier-link: prior link's."
        ),
      platform: z.enum(["darwin", "linux"]),
      cpuPercent: z.number().nullable(),
      cpuLogicalCores: z.number().nullable(),
      cpuBusyCores: z
        .number()
        .nullable()
        .describe(
          "cpuPercent of the cores it is a share of: all logical cores, or a cgroup quota."
        ),
      cpuIdleCores: z.number().nullable(),
      memoryTotalBytes: z.number().nullable(),
      memoryUsedBytes: z.number().nullable(),
      memoryAvailableBytes: z.number().nullable().describe("Total minus used, as the host counts."),
      memoryCapacityReported: z
        .boolean()
        .describe("False: an older host whose used memory includes file cache, so none is given."),
      memoryPressure: z.enum(["normal", "warn", "critical"]).nullable(),
      thermal: z.enum(["nominal", "fair", "serious", "critical"]).nullable(),
      metricsScope: z.enum(["host", "cgroup"]).nullable().optional(),
      memoryPressureSomeAvg10: z.number().nullable().optional(),
      temperatureCelsius: z.number().nullable().optional(),
      temperatureZone: z.string().nullable().optional(),
    })
    .nullable()
    .describe(
      "Null: no sample; locally, nothing sampling: ask sampleLocalLoad. Null fields: unknown, never zero or unlimited."
    ),
  agentsObserved: z
    .object({ working: z.number(), waiting: z.number(), idle: z.number() })
    .nullable(),
  /** Its projects while connected, most used first: the projectIds `host.call` takes. */
  projects: z
    .array(
      z.object({
        projectId: z.string(),
        name: z.string(),
        frontendAttached: z
          .boolean()
          .nullable()
          .describe(
            "A frontend is attached: a view there or a driving Shell. If false, only tools the host runs itself run. Null: unknown."
          ),
        driver: z
          .enum(HOST_PROJECT_DRIVERS)
          .optional()
          .describe(
            "Who has control: this-shell, host (its own window), other-shell, vacant (host runs supported changes as you), away (retry soon)."
          ),
      })
    )
    .nullable(),
  /** How much of the host's project list `projects` is; null exactly when `projects` is. */
  projectInventory: z
    .object({
      complete: z
        .boolean()
        .describe(
          "This answer names every match. With a total, pages walked to a null nextCursor name them all."
        ),
      total: z.number().nullable().describe("Null: past the host's own list limit."),
      offset: z.number(),
      omitted: z
        .number()
        .nullable()
        .describe("Matching projects not named here, earlier pages too."),
      nextCursor: z.string().nullable().describe("projectCursor for the next page."),
      listChanged: z.boolean().describe("The list changed since the cursor: its first page again."),
    })
    .nullable(),
  /** This Shell's "assistant control" switch for the host: whether `host.call` may reach it. */
  control: z.boolean(),
  /** Present only when `includeAgents` asked for it (#14160). */
  agents: AgentDirectorySchema.optional(),
});
export type HostListEntry = z.infer<typeof HostListEntrySchema>;

export const HostListResultSchema = z.object({ hosts: z.array(HostListEntrySchema) });
export type HostListResult = z.infer<typeof HostListResultSchema>;

/** A call names exactly one target: one of the host's projects, or a throwaway agent (#14444). */
function namesOneTarget(args: { projectId?: string; throwaway?: true }): boolean {
  return (args.projectId === undefined) !== (args.throwaway === undefined);
}

export const HostCallArgsSchema = z
  .object({
    hostId: hostIdSchema,
    projectId: idSchema.optional().describe("A projectId from the host list. The call runs there."),
    throwaway: z
      .literal(true)
      .optional()
      .describe(
        "Instead of projectId: a short-lived agent this session owns, in a host folder. Tools: throwaway.launch, status, output, sendCommand, sendKeys, close."
      ),
    // A project plugin's action id carries its 64-character project id
    // (#18153), on this machine or another one (#18255).
    tool: z
      .string()
      .min(1)
      .max(256)
      .describe("A Daintree tool on the host, by id. Search the host's own tools through this."),
    args: z.record(z.string(), z.unknown()).optional().describe("The tool's own arguments."),
    callId: idSchema
      .optional()
      .describe("Resend an ambiguous call under its callId. It never runs twice."),
    newCallId: idSchema
      .optional()
      .describe(
        "Your own fresh UUID for a write; with no answer back, resend under it as callId. Never both."
      ),
  })
  // A caller-chosen id names a first send, a callId a resend: one call is never both (#14240).
  // Each rule's `reason` is the fixed text a refusal names it by (#18164).
  .refine((args) => args.callId === undefined || args.newCallId === undefined, {
    path: ["newCallId"],
    params: { reason: "can't be sent with callId" },
  })
  .refine(namesOneTarget, {
    params: { reason: "should name one target: a projectId, or throwaway: true" },
  })
  // A throwaway target takes only its own tools, with their own arguments.
  .refine(
    (args) =>
      args.throwaway === undefined ||
      HostThrowawayCallSchema.safeParse({ tool: args.tool, args: args.args ?? {} }).success,
    { params: { reason: "should name a throwaway tool with only its own args" } }
  );
export type HostCallArgs = z.infer<typeof HostCallArgsSchema>;

/** A host tool's answer: structured when it is a JSON object, schema or not, else its text. */
const hostCallInnerSchema = z.object({
  isError: z.boolean(),
  structured: z.record(z.string(), z.unknown()).nullable(),
  text: z.string().nullable(),
});
export type HostCallInnerResult = z.infer<typeof hostCallInnerSchema>;

export const HostCallResultSchema = z.object({
  ...outcomeFields,
  callId: z.string().nullable(),
  result: hostCallInnerSchema.nullable(),
});
export type HostCallResult = z.infer<typeof HostCallResultSchema>;

/** What the person may agree to go past, by the question that asked. */
export const HOST_ENSURE_ACCEPTABLE = ["unpushed", "lfs_missing"] as const;
export type HostEnsureAcceptable = (typeof HOST_ENSURE_ACCEPTABLE)[number];

/** Answers `copy` takes besides a candidate's path: clone a fresh copy. */
export const HOST_ENSURE_NEW_COPY = "new";

export const HostEnsureProjectArgsSchema = z.object({
  hostId: hostIdSchema,
  worktree: z
    .boolean()
    .optional()
    .describe("Also make the branch's worktree there, at the remote's commit."),
  worktreePath: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe("Which of this project's worktrees has the branch. Default: the project folder."),
  copy: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe('The person\'s answer to a copies question: a path it named, or "new" to clone.'),
  accept: z
    .array(z.enum(HOST_ENSURE_ACCEPTABLE))
    .max(HOST_ENSURE_ACCEPTABLE.length)
    .optional()
    .describe("Questions the person agreed to go past, up to 2."),
});
export type HostEnsureProjectArgs = z.infer<typeof HostEnsureProjectArgsSchema>;

export const HOST_ENSURE_QUESTIONS = [
  "unpushed",
  "branch_not_on_remote",
  "detached",
  "remote_unreachable",
  "lfs_missing",
  "no_remote",
  "multiple_copies",
  "committed_id_only",
  "destination_taken",
  "driven_elsewhere",
  "branch_not_placed",
] as const;
export type HostEnsureQuestionReason = (typeof HOST_ENSURE_QUESTIONS)[number];

const hostEnsureQuestionSchema = z.object({
  reason: z.enum(HOST_ENSURE_QUESTIONS),
  /** What to put to the person, in plain words. */
  detail: z.string(),
  /** Pass this in `accept` once the person agrees; null when only they can resolve it. */
  accept: z.enum(HOST_ENSURE_ACCEPTABLE).nullable(),
  /** The copies the person chooses between, by path for `copy`. */
  copies: z
    .array(
      z.object({
        path: z.string(),
        name: z.string(),
        registered: z.boolean(),
        matchedBy: z.enum(["remote-url", "committed-id"]),
      })
    )
    .nullable(),
});
export type HostEnsureQuestion = z.infer<typeof hostEnsureQuestionSchema>;

const hostEnsureReadySchema = z.object({
  projectId: z.string(),
  name: z.string(),
  path: z.string(),
  /** The branch's worktree on the host, when one was asked for and made or found. */
  worktreePath: z.string().nullable(),
  how: z.enum(["existing", "registered", "cloned"]),
  /** Changes on this machine that stayed here: nothing is pushed or sent. */
  leftHere: z.object({
    uncommittedChanges: z.number(),
    unpushedCommits: z.number().nullable(),
  }),
  /** Setup recipes the project carries. None was run. */
  setupRecipes: z.array(z.string()),
  /** What the host said about the branch, when it made no worktree. */
  note: z.string().nullable(),
});

/** Where an ensure stands, as the Shell's switch service answers it. */
export const HostEnsureAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), project: hostEnsureReadySchema }),
  z.object({ status: z.literal("question"), questions: z.array(hostEnsureQuestionSchema) }),
  /** Still cloning: call again with the same arguments, which joins it. */
  z.object({ status: z.literal("working") }),
  /** A git step failed on the host; `note` is git's own words there. */
  z.object({ status: z.literal("failed"), note: z.string() }),
]);
export type HostEnsureAnswer = z.infer<typeof HostEnsureAnswerSchema>;

export const HostEnsureProjectResultSchema = z.object({
  ...outcomeFields,
  hostId: z.string(),
  answer: HostEnsureAnswerSchema.nullable(),
});
export type HostEnsureProjectResult = z.infer<typeof HostEnsureProjectResultSchema>;

/** Most hosts one `host.settings` read or preview names. */
export const HOST_SETTINGS_HOSTS_MAX = 8;

export const HostSettingsArgsSchema = z.object({
  operation: z
    .enum(["read", "preview", "apply"])
    .describe(
      "read: current values. preview: what patch would change, and a ticket. apply: run it."
    ),
  hostIds: z
    .array(hostIdSchema)
    .min(1)
    .max(HOST_SETTINGS_HOSTS_MAX)
    .optional()
    .describe("For read and preview: the exact hosts, up to 8."),
  keys: z
    .array(z.enum(ASSISTANT_HOST_SETTING_KEYS))
    .max(ASSISTANT_HOST_SETTING_KEYS.length)
    .optional()
    .describe(
      `For read: which settings, up to ${ASSISTANT_HOST_SETTING_KEYS.length}. Default: all.`
    ),
  patch: AssistantHostSettingsPatchFieldsSchema.optional().describe(
    "For preview: values to set on every host named."
  ),
  ticket: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("For apply: a preview's ticket. The person approves it in a dialog here first."),
});
export type HostSettingsArgs = z.infer<typeof HostSettingsArgsSchema>;

const settingValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const HostSettingsResultSchema = z.object({
  ...outcomeFields,
  ticket: z.string().nullable(),
  hosts: z.array(
    z.object({
      hostId: z.string(),
      name: z.string(),
      outcome: outcomeSchema,
      detail: z.string().nullable(),
      settings: z.array(
        z.object({
          key: z.enum(ASSISTANT_HOST_SETTING_KEYS),
          value: settingValueSchema,
          proposed: settingValueSchema.optional(),
        })
      ),
    })
  ),
});
export type HostSettingsResult = z.infer<typeof HostSettingsResultSchema>;

/** How long a watch stays armed when the caller doesn't say. */
export const HOST_WATCH_EXPIRES_DEFAULT_S = 30 * 60;
export const HOST_WATCH_EXPIRES_MIN_S = 60;
export const HOST_WATCH_EXPIRES_MAX_S = 6 * 60 * 60;
/** Watches one assistant run may hold at once: armed, or fired with the notice not yet settled. */
export const HOST_WATCHES_PER_RUN_MAX = 8;
/** Watches armed across every assistant on this Shell. */
export const HOST_WATCHES_TOTAL_MAX = 64;
/** Ended watches a run's `list` still shows, newest first. */
export const HOST_WATCH_HISTORY_MAX = 16;
/** How long a link must stay in the watched state before the watch fires, so a flap doesn't. */
export const HOST_WATCH_CONNECTION_SETTLE_MS = 5_000;
/** Longest note a watch echoes back. */
export const HOST_WATCH_NOTE_MAX = 160;
/** Why an agent waits, as its host observed it; the order a watch names them in. */
export const HOST_WATCH_WAITING_REASONS = [
  "approval",
  "question",
  "prompt",
  "error",
] as const satisfies readonly WaitingReason[];
/**
 * What an agent watch hears when the caller names no reasons. `prompt` is the
 * fallback and every finished turn, and input may not unblock `error`, so both
 * are asked for by name.
 */
export const HOST_WATCH_DEFAULT_WAITING_REASONS = ["approval", "question"] as const;
/** Agents one agent watch's notice names; the rest are counted. */
export const HOST_WATCH_AGENTS_MAX = 8;
/** Agents already waiting that one arm names; the rest are counted. */
export const HOST_WATCH_MATCHES_MAX = 16;
/** Longest plugin instance id a plugin-notification watch names, as the plugin settings take one. */
export const HOST_WATCH_PLUGIN_ID_MAX = 512;

const waitingReasonSchema = z.enum(HOST_WATCH_WAITING_REASONS);

export const HostWatchArgsSchema = z.object({
  operation: z
    .enum(["arm", "cancel", "list", "read"])
    .describe(
      "arm: one notice when first observed. cancel: end one. list: yours. read: a notification's text."
    ),
  hostId: hostIdSchema
    .optional()
    .describe(
      "For arm: the host; with agentsWaiting, omit for all, local too. For list: only that host."
    ),
  connection: z
    .enum(["connected", "disconnected"])
    .optional()
    .describe("Arm on the link: fires once it is seen in this state for 5s."),
  memoryAvailableBytesAtLeast: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Arm on capacity instead: all given figures met by a fresh sample."),
  cpuIdleCoresAtLeast: z.number().min(0).max(4096).optional(),
  memoryPressureAtMost: z.enum(["normal", "warn"]).optional(),
  agentsWaiting: z
    .literal(true)
    .optional()
    .describe(
      "Arm on agents instead: fires as one starts to wait. Arm names those already waiting."
    ),
  waitingReasons: z
    .array(z.enum([...HOST_WATCH_WAITING_REASONS, "any"]))
    .min(1)
    .max(HOST_WATCH_WAITING_REASONS.length + 1)
    .optional()
    .describe('Up to 5. Default approval, question. "any" also hears older hosts that send none.'),
  projectId: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe("Only that project's agents or notifications."),
  pluginNotifications: z
    .literal(true)
    .optional()
    .describe("Arm on plugin notifications for assistants. Arm returns untaken ones."),
  pluginId: z
    .string()
    .min(1)
    .max(HOST_WATCH_PLUGIN_ID_MAX)
    .optional()
    .describe("Only that plugin."),
  notificationId: z.string().max(64).optional().describe("For read."),
  expiresInSeconds: z
    .number()
    .int()
    .min(HOST_WATCH_EXPIRES_MIN_S)
    .max(HOST_WATCH_EXPIRES_MAX_S)
    .optional()
    .describe("Default 1800."),
  note: z.string().max(HOST_WATCH_NOTE_MAX).optional().describe("Echoed in the notice."),
  watchId: z.string().min(1).max(64).optional().describe("For cancel."),
});
export type HostWatchArgs = z.infer<typeof HostWatchArgsSchema>;

const hostWatchConditionSchema = z.object({
  connection: z.enum(["connected", "disconnected"]).nullable(),
  memoryAvailableBytesAtLeast: z.number().nullable(),
  cpuIdleCoresAtLeast: z.number().nullable(),
  memoryPressureAtMost: z.enum(["normal", "warn"]).nullable(),
  /** An agent watch: the reasons it fires on (`["any"]`: every one), and its one project, if any. */
  agentsWaiting: z
    .object({
      waitingReasons: z.array(z.enum([...HOST_WATCH_WAITING_REASONS, "any"])),
      projectId: z.string().nullable(),
    })
    .nullable(),
  /** A plugin-notification watch (#18154): its one project and one plugin, if any. */
  pluginNotifications: z
    .object({ projectId: z.string().nullable(), pluginId: z.string().nullable() })
    .nullable(),
});
export type HostWatchCondition = z.infer<typeof hostWatchConditionSchema>;
export type HostWatchWaitingReasons = NonNullable<
  HostWatchCondition["agentsWaiting"]
>["waitingReasons"];

/**
 * An agent a host was seen waiting on (#16188), as observed: never a verdict
 * that it still waits, or on what. Read its status and screen before acting.
 */
export const HostWatchAgentSchema = z.object({
  hostId: z.string(),
  projectId: z.string().nullable(),
  worktreeId: z.string().nullable(),
  terminalId: z.string(),
  /** The terminal's PTY launch, as the agent directory names it; null when not said. */
  incarnation: z.number().nullable(),
  /** The agent run inside it, as `terminal.getStatus` answers it; null when not said. */
  agentIncarnation: z.number().nullable(),
  /** Null from a host too old to say why. */
  waitingReason: waitingReasonSchema.nullable(),
  /** Which selector an approval wait showed, when its screen named it (#18170); absent otherwise. */
  approvalKind: z.literal("trust").optional(),
  /** When it was seen waiting, by that host's own clock; null when the host didn't say. */
  seenAt: z.number().nullable(),
});
export type HostWatchAgent = z.infer<typeof HostWatchAgentSchema>;

/**
 * A plugin's notification for an assistant (#18154), as Daintree recorded it:
 * which plugin raised it, for which project, and when. Never its text, which
 * only `read` returns.
 */
export const HostWatchNotificationSchema = z.object({
  notificationId: z.string(),
  pluginId: z.string(),
  pluginName: z.string(),
  projectId: z.string(),
  dedupeKey: z.string().nullable(),
  severity: z.enum(["info", "warning", "error"]),
  createdAt: z.number(),
});
export type HostWatchNotification = z.infer<typeof HostWatchNotificationSchema>;

/**
 * How an agent watch hears one host. `events`: every waiting transition, with
 * its reason. `attention`: a host too old to send them, heard by "any" alone
 * through the person's notices, once a minute per agent at most, with no
 * reason. Not heard now: `link-down` (watch its connection too),
 * `host-refused` (it takes no assistants' work), `older-host` (only "any"
 * hears it). `unread`: its link is up, but it didn't say whether it sends them.
 */
export const HOST_WATCH_HEARING = [
  "events",
  "attention",
  "link-down",
  "host-refused",
  "older-host",
  "unread",
] as const;
export const HostWatchHostCoverageSchema = z.object({
  hostId: z.string(),
  name: z.string(),
  hears: z.enum(HOST_WATCH_HEARING),
});
export type HostWatchHostCoverage = z.infer<typeof HostWatchHostCoverageSchema>;

/** A host as this Shell saw it at one moment: observations, never a promise it can take work. */
export const HostWatchObservedSchema = z.object({
  /** When this Shell read it, by its own clock. */
  observedAt: z.number(),
  link: HostListLinkSchema.shape.status,
  lastSeenAt: z.number().nullable(),
  /** The last sample's time, by the host's clock; null when none is held. */
  sampledAt: z.number().nullable(),
  /** Too old to trust: the figures below are null. */
  stale: z.boolean(),
  memoryAvailableBytes: z.number().nullable(),
  cpuIdleCores: z.number().nullable(),
  memoryPressure: z.enum(["normal", "warn", "critical"]).nullable(),
});
export type HostWatchObserved = z.infer<typeof HostWatchObservedSchema>;

export const HOST_WATCH_STATUSES = ["armed", "fired", "expired", "cancelled", "lost"] as const;
export type HostWatchStatus = (typeof HOST_WATCH_STATUSES)[number];
export const HOST_WATCH_LOST_REASONS = ["host-removed", "control-off"] as const;
export type HostWatchLostReason = (typeof HOST_WATCH_LOST_REASONS)[number];
/**
 * Where the notice a watch ended with stands. `none`: it ended with no notice
 * (armed, or cancelled). `withdrawn`: cancelled before it was typed.
 * `ambiguous` is never typed again.
 */
export const HOST_WATCH_DELIVERIES = [
  "none",
  "queued",
  "held",
  "delivered",
  "unavailable",
  "ambiguous",
  "withdrawn",
] as const;
export type HostWatchDelivery = (typeof HOST_WATCH_DELIVERIES)[number];

export const HostWatchSchema = z.object({
  watchId: z.string(),
  /** Null for an agent watch on every host the caller controls. */
  hostId: z.string().nullable(),
  hostName: z.string().nullable(),
  condition: hostWatchConditionSchema,
  note: z.string().nullable(),
  armedAt: z.number(),
  expiresAt: z.number(),
  status: z.enum(HOST_WATCH_STATUSES),
  endedAt: z.number().nullable(),
  lostReason: z.enum(HOST_WATCH_LOST_REASONS).nullable(),
  /** What it fired, expired or was lost on; null while armed or once cancelled. */
  observed: HostWatchObservedSchema.nullable(),
  delivery: z.enum(HOST_WATCH_DELIVERIES),
});
export type HostWatch = z.infer<typeof HostWatchSchema>;

export const HostWatchResultSchema = z.object({
  ...outcomeFields,
  /** An arm left a watch armed. False with `ok`: already observed, so none was armed. */
  armed: z.boolean(),
  /** The watch armed or cancelled; for list, this run's, armed first, then ended newest first. */
  watches: z.array(HostWatchSchema),
  /** arm: the host as observed when it was asked. */
  observed: HostWatchObservedSchema.nullable(),
  /**
   * An agent arm only: who was already seen waiting as it was armed (no notice
   * comes for them), and how each host is heard.
   */
  agents: z
    .object({
      matches: z.array(HostWatchAgentSchema),
      /** Matches past the cap. */
      omitted: z.number(),
      hosts: z.array(HostWatchHostCoverageSchema),
    })
    .optional(),
  /**
   * A plugin-notification arm: those no assistant had taken, now yours; no
   * notice comes for them. A list: the latest this run was given (#18154).
   */
  notifications: z
    .object({ matches: z.array(HostWatchNotificationSchema), omitted: z.number() })
    .optional(),
  /** read only: the plugin's own words, as it sent them. */
  notification: HostWatchNotificationSchema.extend({
    title: z.string(),
    body: z.string(),
  }).optional(),
});
export type HostWatchResult = z.infer<typeof HostWatchResultSchema>;

export const HostBringBackArgsSchema = z.object({ hostId: hostIdSchema });
export type HostBringBackArgs = z.infer<typeof HostBringBackArgsSchema>;

export const HostBringBackResultSchema = z.object({
  ...outcomeFields,
  /** What the attempt observed; null when the host couldn't be tried (not found, control off). */
  answer: HostBringBackAnswerSchema.nullable(),
});
export type HostBringBackResult = z.infer<typeof HostBringBackResultSchema>;

export const HostStartAgentSignInArgsSchema = z.object({
  hostId: hostIdSchema,
  agentId: z.string().min(1).max(256).describe("Installed CLI id from the host list."),
});
export type HostStartAgentSignInArgs = z.infer<typeof HostStartAgentSignInArgsSchema>;

/** `ok` when the window showing the assistant opened the sign-in's terminal; never that it worked. */
export const HostStartAgentSignInResultSchema = z.object({ ...outcomeFields });
export type HostStartAgentSignInResult = z.infer<typeof HostStartAgentSignInResultSchema>;

export const HostReviewTrashArgsSchema = z.object({
  hostId: hostIdSchema.describe('Where the runs are. Only "local" (this machine) for now.'),
  runs: z
    .array(
      z.object({
        projectId: idSchema.describe("The run's projectId."),
        terminalId: idSchema,
        spawnedAt: z
          .number()
          .int()
          .nonnegative()
          .describe("As its status gave it: a respawned terminal isn't listed."),
      })
    )
    .min(1)
    .max(CANOPY_TRASH_LIMIT)
    .describe(`Up to ${CANOPY_TRASH_LIMIT} agents.`),
});
export type HostReviewTrashArgs = z.infer<typeof HostReviewTrashArgsSchema>;

/** `ok` when Canopy took the review to show; never what is listed, ticked or trashed. */
export const HostReviewTrashResultSchema = z.object({ ...outcomeFields });
export type HostReviewTrashResult = z.infer<typeof HostReviewTrashResultSchema>;

export const HostSshHostKeysArgsSchema = z.object({ hostId: hostIdSchema });
export type HostSshHostKeysArgs = z.infer<typeof HostSshHostKeysArgsSchema>;

/**
 * What the link's own ssh connection to the host rests on (#18188): the
 * person's ssh config and known_hosts for a host added by hand, a pin
 * Daintree keeps for a cloud machine (the provider's key, the one the person
 * confirmed, or either where the provider may give one), the provider's
 * tunnel, or `wsl.exe` on this machine. `unknown` when it can't be told.
 */
export const HOST_SSH_TRUST_BASES = [
  "own-ssh-config",
  "provider-pin",
  "person-confirmed-pin",
  "provider-or-person-pin",
  "provider-tunnel",
  "local-wsl",
  "unknown",
] as const;
export type HostSshTrustBasis = (typeof HOST_SSH_TRUST_BASES)[number];

export const HostSshTrustSchema = z.object({
  basis: z.enum(HOST_SSH_TRUST_BASES),
  /** The cloud provider's id; null for a host added by hand or a WSL distro. */
  providerId: z.string().nullable(),
  /** `SHA256:…`, the key Daintree pins for the link; null when it pins none. */
  pinnedFingerprint: z.string().nullable(),
});
export type HostSshTrust = z.infer<typeof HostSshTrustSchema>;

export const HostSshHostKeySchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("read"),
    type: z.string(),
    /** `type base64`, as a known_hosts line takes it. */
    publicKey: z.string(),
    /** `SHA256:…`, as `ssh-keygen -lf` prints it. */
    fingerprint: z.string(),
    /** Null when Daintree pins no key for the link. */
    matchesPin: z.boolean().nullable(),
  }),
  z.object({
    outcome: SshHostKeyGapSchema,
    publicKeyPath: z.string(),
  }),
]);
export type HostSshHostKey = z.infer<typeof HostSshHostKeySchema>;

export const HostSshListenerSchema = z.object({
  /** Stable across restarts; null when it can't be told apart. */
  listenerId: z.string().nullable(),
  complete: z.boolean(),
  gaps: z.array(SshListenerGapSchema),
  listenAddresses: z.array(z.string()),
  keys: z.array(HostSshHostKeySchema),
});
export type HostSshListener = z.infer<typeof HostSshListenerSchema>;

/**
 * The Host's own answer, with each key it read held against Daintree's pin;
 * any other status is the Host saying why it read none.
 */
/** Why the Host read no keys, in its own answer's words. */
export const HOST_SSH_UNREAD_STATUSES = [
  "no-sshd-visible",
  "discovery-failed",
  "timed-out",
  "unsupported-platform",
] as const;
export const HOST_SSH_READING_STATUSES = ["reading", ...HOST_SSH_UNREAD_STATUSES] as const;

export const HostSshReadingSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("reading"),
    complete: z.boolean(),
    /** Listeners or keys were left out, by the Host or to fit this answer. */
    truncated: z.boolean(),
    listeners: z.array(HostSshListenerSchema),
  }),
  z.object({
    status: z.enum(HOST_SSH_UNREAD_STATUSES),
  }),
]);
export type HostSshReading = z.infer<typeof HostSshReadingSchema>;

/** `ok` carries the Host's reading and the link's trust; every other outcome carries neither. */
export const HostSshHostKeysResultSchema = z.object({
  ...outcomeFields,
  trust: HostSshTrustSchema.nullable(),
  reading: HostSshReadingSchema.nullable(),
});
export type HostSshHostKeysResult = z.infer<typeof HostSshHostKeysResultSchema>;

/** Most projects one `host.status` reads, across every host. */
export const HOST_STATUS_TARGETS_MAX = 64;
/** Most terminals one project's read names: `terminal.getStatus`'s own bound. */
export const HOST_STATUS_PROJECT_TERMINALS_MAX = 256;
/** Most terminals one `host.status` answer carries; the rest are counted in their target's `omitted`. */
export const HOST_STATUS_TERMINALS_MAX = 256;
/** Lines of output per terminal by default: fewer than one project's read, since many share the answer. */
export const HOST_STATUS_DEFAULT_LINES = 10;
export const HOST_STATUS_MAX_LINES = 50;
/**
 * Most bytes the hosts and projects one `host.status` names may take
 * together, as its answer's JSON writes them. Each is echoed back with its outcome, so this keeps every
 * target's answer inside one MCP result whatever its terminals take; 64 real
 * project ids and host ids use well under it.
 */
export const HOST_STATUS_TARGET_ID_BYTES_MAX = 8 * 1024;

const utf8 = new TextEncoder();
/** What a string takes in the answer's JSON, escapes included, quotes not. */
const jsonBytes = (text: string): number => utf8.encode(JSON.stringify(text)).length - 2;

const HostStatusTargetSchema = z.object({
  hostId: hostIdSchema,
  projectId: idSchema.describe("A projectId from the host list."),
  terminalIds: z
    .array(idSchema)
    .min(1)
    .max(HOST_STATUS_PROJECT_TERMINALS_MAX)
    .optional()
    .describe("1-256 terminals in that project. Omit for every agent it lists."),
});

export const HostStatusArgsSchema = z.object({
  targets: z
    .array(HostStatusTargetSchema)
    .min(1)
    .max(HOST_STATUS_TARGETS_MAX)
    // One read per project: a second target for it would be read twice.
    .refine(
      (targets) =>
        new Set(targets.map(({ hostId, projectId }) => `${hostId}\u0000${projectId}`)).size ===
        targets.length,
      { params: { reason: "should name each project once" } }
    )
    .refine(
      (targets) =>
        targets.reduce(
          (sum, { hostId, projectId }) => sum + jsonBytes(hostId) + jsonBytes(projectId),
          0
        ) <= HOST_STATUS_TARGET_ID_BYTES_MAX,
      {
        params: {
          reason: `should name at most ${HOST_STATUS_TARGET_ID_BYTES_MAX} bytes of host and project ids`,
        },
      }
    )
    .describe("1-64 projects, each named once, on any hosts."),
  includeOutput: z
    .union([
      z.boolean(),
      z.object({
        lines: z
          .number()
          .int()
          .min(1)
          .max(HOST_STATUS_MAX_LINES)
          .default(HOST_STATUS_DEFAULT_LINES)
          .describe("Trailing lines per terminal (max 50, default 10)."),
        stripAnsi: z.boolean().default(true).describe("Strip ANSI (default true)."),
      }),
    ])
    .optional()
    .describe(
      "`true` or options: adds `recentOutput`, `lastOutputChangeAt` and `lastTypedInputAt`. Tails share one 50 KiB answer."
    ),
});
export type HostStatusArgs = z.infer<typeof HostStatusArgsSchema>;

/**
 * What a host's read covered: `ok`, it answered; `unreachable`, no link, no
 * answer in time, or reading it isn't allowed now; `unsupported`, it runs a
 * Daintree that can't be read this way. Never `stale`: nothing read is kept.
 */
export const HOST_STATUS_COVERAGE = ["ok", "unreachable", "unsupported"] as const;
export type HostStatusCoverage = (typeof HOST_STATUS_COVERAGE)[number];

const statusShape = TerminalStatusResultSchema.shape;

export const HostStatusTargetResultSchema = z.object({
  hostId: z.string(),
  projectId: z.string(),
  ...outcomeFields,
  source: statusShape.source.nullable(),
  unavailableFields: statusShape.unavailableFields.nullable(),
  complete: z
    .boolean()
    .describe(
      "Every terminal asked for, or every agent listed, is here; else absence proves nothing."
    ),
  omitted: z.number().describe("Its terminals left out of this answer, to fit it."),
});
export type HostStatusTargetResult = z.infer<typeof HostStatusTargetResultSchema>;

/** An entry as `terminal.getStatus` reads it there; never a `submission`, since no token is asked after. */
export const HostStatusTerminalSchema = TerminalStatusEntrySchema.omit({ submission: true }).extend(
  {
    hostId: z.string(),
    projectId: z.string(),
  }
);
export type HostStatusTerminal = z.infer<typeof HostStatusTerminalSchema>;

export const HostStatusResultSchema = z.object({
  hosts: z.array(z.object({ hostId: z.string(), coverage: z.enum(HOST_STATUS_COVERAGE) })),
  targets: z.array(HostStatusTargetResultSchema),
  terminals: z.array(HostStatusTerminalSchema),
});
export type HostStatusResult = z.infer<typeof HostStatusResultSchema>;

/** Why a host tool refused outright: the caller isn't this machine's assistant, or its arguments don't parse. */
export type HostControlRefusalCode = "NOT_ELIGIBLE" | "INVALID_ARGS" | "UNAVAILABLE";

export type HostControlToolResult =
  | HostListResult
  | HostCallResult
  | HostEnsureProjectResult
  | HostSettingsResult
  | HostWatchResult
  | HostBringBackResult
  | HostStatusResult
  | HostStartAgentSignInResult
  | HostSshHostKeysResult
  | HostReviewTrashResult;

export type HostControlOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: HostControlRefusalCode; message: string };
