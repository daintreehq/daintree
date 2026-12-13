import { z } from "zod";
import { FALLBACK_CHAIN_MAX } from "@shared/config/agentRegistry";
import { ACCOUNT_NAME_MAX_CHARS } from "@shared/utils/agentAccounts";
import { DANGEROUS_MODES } from "@shared/types/dangerousMode";
import { withWorktreeLocation } from "./locationArgs";
import { AgentIdSchema } from "./schemas";

// Shared by the agent actions' metadata in agentActions.ts and their runs in
// agentActions.impl.ts.
// Named so the bookmark actions can both declare `argsSchema` and `.parse()` in
// run() for typed args without an unsafe `as` cast (#11288).
export const BookmarkAndCloseArgsSchema = z.object({
  terminalId: z.string().trim().min(1),
  label: z.string().trim().min(1).max(120),
});
export const BookmarkMutateArgsSchema = z.object({
  sessionId: z.string().min(1),
  label: z.string().trim().min(1).max(120),
});
export const BookmarkDeleteArgsSchema = z.object({ sessionId: z.string().min(1) });

// Bounds for the two agent-facing session listings (#11530). Deliberately
// tighter than the 50/500 used for log-shaped actions: a session record is an
// order of magnitude heavier than a log line, and an MCP result is billed twice
// (once as text, once as `structuredContent`). 20 matches RESUME_PAGE_SIZE, the
// resume palette's own page size.
export const SESSION_LIST_DEFAULT_LIMIT = 20;
const SESSION_LIST_MAX_LIMIT = 100;
const SessionListLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(SESSION_LIST_MAX_LIMIT)
  .default(SESSION_LIST_DEFAULT_LIMIT)
  .describe(
    `Max records, newest first (default ${SESSION_LIST_DEFAULT_LIMIT}, max ${SESSION_LIST_MAX_LIMIT}).`
  );

// Paired with the limit so a bounded page isn't a one-way door. Bookmarks are
// exempt from every eviction rule, so a project can hold more of them than the
// maximum limit — without an offset those records would be unreachable through
// the action, and their sessionId is the only handle rename/delete accept.
const SessionListOffsetSchema = z
  .number()
  .int()
  .min(0)
  .default(0)
  .describe("Records to skip, for paging (default 0).");

export const BookmarkListArgsSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    limit: SessionListLimitSchema,
    offset: SessionListOffsetSchema,
  })
  .optional();

export const AgentListModelsArgsSchema = z.object({
  agentId: z
    .string()
    .min(1)
    .optional()
    .describe("One agent's models; omit for every listed agent."),
});

export const AgentListAvailableArgsSchema = z
  .object({
    recheck: z
      .boolean()
      .optional()
      .describe(
        "Wait up to 22s for a new CLI check, as after an install. If it fails, recheckError says why."
      ),
  })
  .optional();

export const AgentListPresetsArgsSchema = z.object({
  agentId: AgentIdSchema,
  projectId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Project whose repository presets to include (default: this call's). Another project returns only the other layers, marked incomplete."
    ),
});

// A plain string, as the preset writes take: the run refuses an agent with no
// accounts, and the launch union would cost every account tool its wire budget.
export const AgentListAccountsArgsSchema = z.object({
  agentId: z.string().min(1).describe("Agent id from the agent listing."),
  worktreeId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Also say which account a launch in this worktree uses when it names no account or preset."
    ),
});

/** Rows one `agent.addAccount` call may carry: the checklist scale a batch kill uses. */
export const MAX_ADD_ACCOUNT_ROWS = 32;

// Strict, so a misspelt field is refused rather than dropped: the person
// approves the rows the dialog shows, and a field that never reached main is
// a change nobody approved. The name is refused past what main keeps rather
// than cut, so the dialog never shows a name the caller didn't send.
export const AgentAddAccountArgsSchema = z
  .object({
    accounts: z
      .array(
        z
          .object({
            agentId: z.string().min(1).describe("Agent id from the agent listing."),
            name: z.string().min(1).max(ACCOUNT_NAME_MAX_CHARS),
            folder: z
              .discriminatedUnion("kind", [
                z.object({ kind: z.literal("create") }).strict(),
                z
                  .object({
                    kind: z.literal("existing"),
                    path: z.string().min(1).describe("Full path to a folder already on disk."),
                  })
                  .strict(),
              ])
              .describe("create makes ~/.<cli folder>-<name>; existing uses a folder as it is."),
          })
          .strict()
      )
      .min(1)
      .max(MAX_ADD_ACCOUNT_ROWS)
      .describe(
        `1-${MAX_ADD_ACCOUNT_ROWS} accounts, any agents, put to the user as one checklist.`
      ),
  })
  .strict();

// Worktree-scoped so the caller must assert WHERE the session lives, using the
// shared location vocabulary (#11543) rather than a bespoke `worktreeId` field.
// The selector scopes the lookup; it never chooses the launch directory, which
// the record itself owns (#4781).
export const ResumeSessionArgsSchema = withWorktreeLocation({
  sessionId: z
    .string()
    .min(1)
    .describe(
      "Exact session id from a session-history or bookmark listing; never a title or prefix."
    ),
});

export const SessionHistoryListArgsSchema = z
  .object({
    // `.min(1)`: an empty string would fall through the bridge's `if
    // (!worktreeId)` guard to an unfiltered listing — a surprising result for a
    // caller that passed a (blank) id expecting a scoped one.
    worktreeId: z.string().min(1).optional().describe("Only this worktree."),
    projectId: z
      .string()
      .min(1)
      .optional()
      .describe("Only this project; combines with `worktreeId`."),
    limit: SessionListLimitSchema,
    offset: SessionListOffsetSchema,
  })
  .optional();

// The three user-preset writes (#16047). Strict, so a misspelt field is refused
// rather than dropped: the user approves what the preview shows, and a field
// the caller meant to set but that never reached the preset is a change nobody
// approved. No transforms (no `.trim()`): `planAgentPresetMutation` reports
// anything the launch-time sanitiser would change instead of applying it. The
// agent id is a plain string, unlike `AgentIdSchema`'s launch union: the plan
// refuses anything but a registered agent, and the union alone would put most
// of these tools over the wire budget.
const PresetAgentIdSchema = z.string().min(1).describe("Agent id from the agent listing.");
const PresetEnvSchema = z.record(z.string(), z.string());
const PresetModeSchema = z.enum(DANGEROUS_MODES);
const PRESET_ARGS_DESCRIPTION = "CLI argv, one argument each.";
const PRESET_SKIP_DESCRIPTION = "on skips prompts; auto is the agent's Auto mode.";
const PRESET_COLOR_DESCRIPTION = "Hex colour, e.g. #3b82f6.";
const PRESET_TITLE_DESCRIPTION = "Panel title; defaults to the name.";
const PRESET_FALLBACKS_DESCRIPTION = `Up to ${FALLBACK_CHAIN_MAX} of this agent's preset ids, tried if its provider fails.`;
const PRESET_RATE_LIMIT_DESCRIPTION = "Also fall back on usage limits, ending the conversation.";
const PRESET_ACCOUNT_DESCRIPTION = "Account id to sign in as";

const PresetIdArgSchema = z
  .string()
  .min(1)
  .describe("A user preset's id (source custom) from the preset listing.");

export const AgentCreatePresetArgsSchema = z.strictObject({
  agentId: PresetAgentIdSchema,
  name: z.string().describe("Shown in the preset picker."),
  env: PresetEnvSchema.optional().describe("Env vars the agent launches with."),
  args: z.array(z.string()).optional().describe(PRESET_ARGS_DESCRIPTION),
  customFlags: z.string().optional().describe("Flags used instead of the agent's own."),
  dangerousMode: PresetModeSchema.optional().describe(PRESET_SKIP_DESCRIPTION),
  color: z.string().optional().describe(PRESET_COLOR_DESCRIPTION),
  displayTitle: z.string().optional().describe(PRESET_TITLE_DESCRIPTION),
  fallbacks: z.array(z.string()).optional().describe(PRESET_FALLBACKS_DESCRIPTION),
  fallbackOnRateLimit: z.boolean().optional().describe(PRESET_RATE_LIMIT_DESCRIPTION),
  accountId: z.string().optional().describe(`${PRESET_ACCOUNT_DESCRIPTION}.`),
});

// A patch, never a whole preset: the listing returns no env or flags, so a
// caller could only replace a preset by being handed every value, secrets
// included. Omitted keeps a field; an empty value or "inherit" clears it, and
// `customFlags: null` hands the flags back to the agent's own (an empty string
// is a real value there: no flags at all). `accountId: null` clears the pin.
export const AgentUpdatePresetArgsSchema = z.strictObject({
  agentId: PresetAgentIdSchema,
  presetId: PresetIdArgSchema,
  name: z.string().optional().describe("New name."),
  envSet: PresetEnvSchema.optional().describe("Env vars to add or replace; the rest are kept."),
  envUnset: z.array(z.string()).optional().describe("Env var names to remove."),
  args: z.array(z.string()).optional().describe(PRESET_ARGS_DESCRIPTION),
  customFlags: z
    .string()
    .nullable()
    .optional()
    .describe("Flags used instead of the agent's own; null restores them."),
  dangerousMode: PresetModeSchema.optional().describe(PRESET_SKIP_DESCRIPTION),
  color: z.string().optional().describe(PRESET_COLOR_DESCRIPTION),
  displayTitle: z.string().optional().describe(PRESET_TITLE_DESCRIPTION),
  fallbacks: z.array(z.string()).optional().describe(PRESET_FALLBACKS_DESCRIPTION),
  fallbackOnRateLimit: z.boolean().optional().describe(PRESET_RATE_LIMIT_DESCRIPTION),
  accountId: z
    .string()
    .nullable()
    .optional()
    .describe(`${PRESET_ACCOUNT_DESCRIPTION}; null clears.`),
});

export const AgentDeletePresetArgsSchema = z.strictObject({
  agentId: PresetAgentIdSchema,
  presetId: PresetIdArgSchema,
});
