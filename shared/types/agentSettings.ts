import {
  AGENT_REGISTRY,
  canSelectAgentModel,
  getAgentDisplayTitle,
  getAgentPromptForm,
  promptLaunchMode,
  promptModeDeclinedMessage,
  getEffectiveAgentConfig,
  isRetiredAgentModel,
  PROMPT_FORM_PLACEHOLDER,
} from "../config/agentRegistry.js";
import type { AgentConfig, AgentPromptForm } from "../config/agentRegistry.js";
import type { BuiltInAgentId } from "../config/agentIds.js";
import {
  agentCommandDialect,
  escapeShellArg,
  isSafeUnescaped,
  isSafeShellOption,
  quotePowerShellArg,
} from "../utils/shellEscape.js";
import { systemPromptArgPositions } from "../utils/agentSystemPrompt.js";
import { hasUnclosedQuote, parseShellArgs } from "../utils/shellArgs.js";
import { quoteLaunchPrompt } from "../utils/launchPromptArg.js";
import { HOST_INBOX_DIR_NAME } from "./ipc/fileTransfer.js";
import type { DangerousMode } from "./dangerousMode.js";

/**
 * Quotes one argument of an agent launch command, for the shell it runs under
 * (see agentCommandDialect: a WSL host's is bash even under a Windows Shell).
 * On Windows the command runs through PowerShell: the base command is `& '...'`
 * (agentLaunchCommand.ts) and main launches it with `-EncodedCommand`.
 * cmd-style `"..."` quoting there is a PowerShell expandable string, so a
 * prompt's `$(...)` ran before the agent started and its `$var`s and backticks
 * were rewritten. Single quotes are literal.
 */
function quoteAgentArg(arg: string): string {
  return agentCommandDialect() === "windows"
    ? quotePowerShellArg(arg)
    : escapeShellArg(arg, "posix");
}

/** {@link quoteAgentArg}, leaving a plain word (letters, digits, `_-/`) bare. */
function quoteAgentArgOptional(arg: string): string {
  return arg !== "" && isSafeUnescaped(arg) ? arg : quoteAgentArg(arg);
}

/**
 * The command and the subcommand its options belong to (#18473), which every
 * launch, restart and resume names before any option.
 */
function commandHead(command: string, agentConfig: AgentConfig | undefined): string[] {
  const subcommand = agentConfig?.launchSubcommand;
  return subcommand ? [command, quoteAgentArgOptional(subcommand)] : [command];
}

/**
 * Drops a second copy of the launch subcommand right after the head: one a
 * user's own flags lead with, written to get it in place before #18473. No
 * option precedes it there, so it can't be an option's value.
 */
function dropRepeatedSubcommand(parts: string[], agentConfig: AgentConfig | undefined): void {
  const subcommand = agentConfig?.launchSubcommand;
  if (!subcommand) return;
  const word = parts[2];
  if (word === subcommand || word === quoteAgentArg(subcommand)) parts.splice(2, 1);
}

/**
 * Tokenises an Arguments or Custom arguments field into argv (#15637): quotes
 * group a spaced value into one argument. Text with an unclosed quote keeps
 * the whitespace split it always had, so a bare apostrophe (`O'Brien`) can't
 * swallow every argument after it. A control character left inside an argument
 * becomes a space, because the spawn schema refuses a command that holds one.
 */
function parseLaunchArgs(text: string | undefined): string[] {
  if (!text?.trim()) return [];
  const args = hasUnclosedQuote(text) ? text.trim().split(/\s+/) : parseShellArgs(text);
  // eslint-disable-next-line no-control-regex
  return args.map((arg) => arg.replace(/[\x00-\x1F\x7F]+/g, " "));
}

// Marks where recipe args go in the persisted launch flags while those are
// reconciled. argv elements are C strings, so no real argument holds a NUL.
const RECIPE_ARGS_SLOT = "\0recipe-args";

export { DANGEROUS_MODES, isDangerousMode, type DangerousMode } from "./dangerousMode.js";

/**
 * What a launch does about permission prompts once every scope is resolved:
 * Daintree adds nothing (`"cli-default"`), the agent's declared Auto args, or
 * its bypass args (`"skip"`).
 */
export type PermissionLevel = "cli-default" | "auto" | "skip";

/**
 * One of an agent's accounts (#16040): a config folder its CLI keeps
 * everything in, login included, handed to a launch through the variable the
 * agent's registry `account` declaration names. Daintree never writes inside
 * the folder, and removing the account forgets this entry only.
 */
export interface AgentAccount {
  /** Stable and agent-local; a pane records it. */
  id: string;
  name: string;
  /** Absolute folder on the host. Fixed once added: another folder is another account. */
  configDir: string;
}

export interface AgentSettingsEntry {
  customFlags?: string;
  /** Additional args appended when dangerous mode is enabled */
  dangerousArgs?: string;
  /**
   * Legacy boolean toggle to include dangerousArgs in the final command.
   * Superseded by {@link AgentSettingsEntry.dangerousMode}; still read for
   * back-compat (`true` → `"on"`, `false`/absent → `"inherit"`) by
   * {@link resolveDangerousMode}. New writes set `dangerousMode` and keep this
   * mirrored (`true` only when `"on"`) so boolean readers (toolbar badges,
   * setup wizard) keep working.
   */
  dangerousEnabled?: boolean;
  /**
   * Tri-state permission-bypass intent for this agent's Default scope (#10432
   * follow-up): `"on"` force-enables bypass, `"off"` force-disables it (an
   * explicit veto that beats the global override), `"inherit"`/absent defers to
   * the global "Skip permission prompts for agents" switch. Resolved (with
   * legacy fallback) by {@link resolveDangerousMode}; preset overrides layer on
   * top via {@link combineDangerousModes}.
   */
  dangerousMode?: DangerousMode;
  /** When true, inject --include-directories for the clipboard temp directory (Gemini only) */
  shareClipboardDirectory?: boolean;
  /**
   * Keep the CLI's purely decorative effects (registry
   * `capabilities.decorations`). Absent/`false` injects the agent's `offArgs`
   * on every spawn, restart and resume; `true` leaves the CLI to its own
   * default. Agent-level only — presets do not override it.
   */
  decorativeEffects?: boolean;
  /**
   * Agent-level default preset ID (persists across worktrees). Used as the
   * fallback when a worktree has no scoped override. Set from Settings →
   * Presets; the toolbar dropdown writes to `worktreePresets` instead so
   * picking a preset in one worktree doesn't silently change what launches
   * in another.
   */
  presetId?: string;
  /**
   * Per-worktree preset overrides, keyed by worktreeId. Wins over `presetId`
   * when resolving the effective launch preset. An absent key inherits
   * `presetId`; `null` is the bare agent in that worktree alone, so picking it
   * there leaves every other worktree on the agent-level default (#15054).
   * Updates via `updateWorktreePreset` in the renderer store so the IPC
   * shallow-merge doesn't clobber sibling worktree keys.
   */
  worktreePresets?: Record<string, string | null>;
  /** User-defined custom presets for this agent (persisted, editable from Settings) */
  customPresets?: Array<{
    id: string;
    name: string;
    description?: string;
    env?: Record<string, string>;
    args?: string[];
    dangerousEnabled?: boolean;
    /**
     * Tri-state bypass override for this preset, layered on top of the agent's
     * resolved mode (see {@link combineDangerousModes}). `"off"` vetoes the
     * agent/global value; `"inherit"`/absent defers to the agent's Default
     * scope. Legacy `dangerousEnabled` is read as a fallback.
     */
    dangerousMode?: DangerousMode;
    customFlags?: string;
    color?: string;
    /** Ordered preset IDs to fall over to when provider is unreachable. */
    fallbacks?: string[];
    /** Also fall over when the agent hits a plan or rate limit (#14370). */
    fallbackOnRateLimit?: boolean;
    /** Reopen the same conversation on a usage-limit hop (#16045). */
    keepConversationOnRateLimit?: boolean;
    /** Launch panes armed to continue once their usage limit resets (#17912). */
    continueAtLimitReset?: boolean;
    /** The account a launch of this preset signs in as, unless overridden (#16133). */
    accountId?: string;
  }>;
  /**
   * Environment variables applied to every launch of this agent, regardless of preset.
   * Preset-level env overrides these when keys overlap.
   */
  globalEnv?: Record<string, string>;
  /**
   * This agent's accounts (#16040), chosen separately from the preset. The
   * CLI's own default login is the implicit entry and is never listed.
   * Host-local: the folders are this machine's.
   */
  accounts?: AgentAccount[];
  /**
   * A name the user gave the CLI's own default login (#17080), shown beside
   * "default login" wherever that login is offered. Display only: a launch on
   * the default login still sets no account folder. Host-local, like
   * `accounts`, since each machine's default login is its own.
   */
  defaultLoginName?: string;
  /**
   * Agent-level default account; absent launches on the CLI's default login.
   * A preset's own pinned account wins over it (#16133).
   */
  accountId?: string;
  /**
   * Per-worktree account overrides, keyed by worktreeId, as `worktreePresets`
   * is for presets. An absent key inherits the preset's pin, else `accountId`;
   * `null` is the default login in that worktree alone.
   */
  worktreeAccounts?: Record<string, string | null>;
  [key: string]: unknown;
}

export interface AgentSettings {
  agents: Record<string, AgentSettingsEntry>;
  /**
   * Legacy schema version, read only by migration 039 (#14702): below `1` the
   * store's toolbar pins predate the tri-state fix (#7673) and were never
   * shown, so they don't move to this machine's toolbar pins.
   */
  settingsVersion?: number;
  /**
   * Global "skip permission prompts" switch (#10432, #16414). When `true`,
   * every agent with a terminal bypass flag (see
   * {@link isAgentTerminalBypassSupported}) whose agent and preset modes are
   * left on Default launches in permission-bypass mode; an explicit agent or
   * preset `"off"` still vetoes it. Default off — this is a high-blast-radius,
   * opt-in switch. It is resolved live at flag-generation time (see
   * {@link resolveEffectiveBypass}) and never mutates per-agent settings, so
   * toggling it off immediately stops injecting bypass flags on future
   * spawns/restarts/resumes. Scoped to normal agent terminals; Daintree
   * Assistant / help sessions keep their own independent bypass setting.
   */
  globalSkipPermissions?: boolean;
  /**
   * Every set of permission-bypass args a plugin agent has registered, by agent
   * id (#16374). Strip-only: restore, restart and resume remove these from a
   * pane's saved flags, because a plugin's own declaration can be missing there
   * (its catalog loads after restore), changed by an update, or overlaid by a
   * user agent with the same id. Written by main when a plugin agent registers,
   * kept through a settings reset, and never a source of flags to add.
   */
  pluginBypassArgHistory?: Record<string, string[][]>;
  /**
   * What an agent pane does when Daintree restarts with no live process behind
   * it (#13509). Absent or unrecognised reads as `"always"`, today's behaviour —
   * read it through {@link resolveResumeOnRestart}.
   */
  resumeOnRestart?: ResumeOnRestart;
  /**
   * The agent new terminals and automated workflows launch when none is named
   * (#13345). Absent means never set on this host, which is what lets the
   * one-time move from a machine's localStorage happen; `null` is an explicit
   * "no default". Written only through `electron/services/agentDefaults.ts`,
   * and kept across a full agent-settings reset.
   */
  defaultAgent?: BuiltInAgentId | null;
}

/**
 * - `always`: every restored agent pane relaunches, resuming its conversation.
 * - `on-focus`: panes come back held, and one resumes when it is first focused.
 * - `never`: panes come back held until the user resumes or starts them.
 */
export const RESUME_ON_RESTART_VALUES = ["always", "on-focus", "never"] as const;

export type ResumeOnRestart = (typeof RESUME_ON_RESTART_VALUES)[number];

export const DEFAULT_RESUME_ON_RESTART: ResumeOnRestart = "always";

export function isResumeOnRestart(value: unknown): value is ResumeOnRestart {
  return (
    typeof value === "string" && (RESUME_ON_RESTART_VALUES as readonly string[]).includes(value)
  );
}

export function resolveResumeOnRestart(
  settings: Pick<AgentSettings, "resumeOnRestart"> | null | undefined
): ResumeOnRestart {
  const value = settings?.resumeOnRestart;
  return isResumeOnRestart(value) ? value : DEFAULT_RESUME_ON_RESTART;
}

export const DEFAULT_DANGEROUS_ARGS: Record<string, string> = {
  claude: "--dangerously-skip-permissions",
  gemini: "--yolo",
  antigravity: "--dangerously-skip-permissions",
  codex: "--dangerously-bypass-approvals-and-sandbox",
  grok: "--always-approve",
  cursor: "--force",
  interpreter: "--dangerously-bypass-approvals-and-sandbox",
  amp: "--dangerously-allow-all",
  aider: "--yes-always",
  qwen: "--yolo",
  kimi: "--yolo",
  crush: "--yolo",
  kiro: "--trust-all-tools",
  // opencode intentionally absent: --dangerously-skip-permissions exists only
  // on the `run` subcommand, not the bare TUI launch (verified on 1.14.48)
};

/**
 * The agent's own "approve without asking me, inside its rules" mode (#17435),
 * declared beside its bypass flag and offered only where one exists. Codex's
 * routes approval requests to its automatic reviewer and keeps its
 * workspace-write sandbox, where its bypass flag turns the sandbox off.
 * Antigravity's keeps its terminal sandbox and runs as its default mode on an
 * account without Auto (#18330). Plugin agents declare none.
 */
export const DEFAULT_AUTO_ARGS: Readonly<Record<string, readonly string[]>> = {
  claude: ["--permission-mode", "auto"],
  codex: ["--approve-for-me"],
  antigravity: ["--mode", "auto"],
};

/**
 * Bypass flags an agent's default used to be, before its CLI stopped accepting
 * them. Settings seeded from the old default, config bundles exported from
 * them, and captured launch flags all outlive the change, so a retired value
 * reads as unset and a restore strips it instead of relaunching into a CLI that
 * rejects it.
 */
const RETIRED_DANGEROUS_ARGS: Readonly<Record<string, readonly string[]>> = {
  // The Python program's flag; the current Rust product rejects it (#15567).
  interpreter: ["--auto_run"],
};

// Own keys only: a custom agent's id can name an Object.prototype member
// ("toString"), which a plain index would hand back as a function.
function ownEntry<T>(map: Readonly<Record<string, T>>, agentId: string | undefined): T | undefined {
  return agentId !== undefined && Object.hasOwn(map, agentId) ? map[agentId] : undefined;
}

/**
 * The bypass flag an agent launches with when its settings name none: a
 * built-in's {@link DEFAULT_DANGEROUS_ARGS} entry, or the args a plugin agent
 * declares for its CLI (#16374), space-separated as `dangerousArgs` is.
 */
export function getDefaultDangerousArgs(agentId: string | undefined): string {
  if (agentId === undefined) return "";
  const builtIn = ownEntry(DEFAULT_DANGEROUS_ARGS, agentId);
  if (builtIn !== undefined) return builtIn.trim();
  return getEffectiveAgentConfig(agentId)?.permissionBypassArgs?.join(" ") ?? "";
}

/** The args that put `agentId` in its own Auto permission mode, or none. */
export function getPermissionAutoArgs(agentId: string | undefined): readonly string[] {
  return ownEntry(DEFAULT_AUTO_ARGS, agentId) ?? [];
}

/**
 * Whether `token` names the mode option of an option-and-value Auto group
 * (Claude's `--permission-mode`, Antigravity's `--mode`), spaced or fused with
 * any value. A launch whose own args choose a mode keeps that one as its only
 * mode: an Auto level never adds a second, conflicting value beside it (#18330).
 */
function isAutoModeOption(token: string, autoArgs: readonly string[]): boolean {
  if (autoArgs.length !== 2) return false;
  const option = autoArgs[0] as string;
  return token === option || token.startsWith(`${option}=`);
}

/**
 * The bypass args plugins have declared for `agentId` (#16374), from
 * {@link AgentSettings.pluginBypassArgHistory}: strip candidates for
 * {@link reconcileBypassFlags}, never args to add. Malformed entries are dropped.
 */
export function getPluginBypassArgHistory(
  settings: { pluginBypassArgHistory?: unknown } | null | undefined,
  agentId: string
): string[][] {
  const history = settings?.pluginBypassArgHistory;
  if (history === null || typeof history !== "object" || !Object.hasOwn(history, agentId)) {
    return [];
  }
  const declarations = (history as Record<string, unknown>)[agentId];
  if (!Array.isArray(declarations)) return [];
  return declarations.filter(
    (args): args is string[] =>
      Array.isArray(args) &&
      args.length > 0 &&
      args.every((arg) => typeof arg === "string" && arg.length > 0)
  );
}

/** The written `dangerousArgs`, or the agent's default when unset or retired. */
function resolveDangerousArgs(written: string | undefined, agentId: string | undefined): string {
  const value = written?.trim() ?? "";
  if (value && !ownEntry(RETIRED_DANGEROUS_ARGS, agentId)?.includes(value)) return value;
  return getDefaultDangerousArgs(agentId);
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  agents: Object.fromEntries(
    (Object.keys(AGENT_REGISTRY) as BuiltInAgentId[]).map((id) => [
      id,
      {
        customFlags: "",
        dangerousArgs: DEFAULT_DANGEROUS_ARGS[id] ?? "",
        dangerousEnabled: false,
      },
    ])
  ),
  globalSkipPermissions: false,
};

/**
 * Whether an agent's Daintree Assistant wiring opts into permission bypass
 * (`supports.permissionBypass === true`). Strict — agents that omit the field
 * or set it `false` are NOT bypass-supported. This is the help-session
 * capability; terminal launches ask {@link isAgentTerminalBypassSupported}.
 */
export function isAgentBypassSupported(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const supports = getEffectiveAgentConfig(agentId)?.supports;
  // `supports` is `AssistantSupports | false | undefined`; only the structured
  // form carries `permissionBypass`.
  return supports !== false && supports?.permissionBypass === true;
}

/**
 * Whether the global "Skip permission prompts" switch reaches an agent's
 * terminal launches (#16414): it has a default bypass flag from
 * {@link getDefaultDangerousArgs} (a built-in's {@link DEFAULT_DANGEROUS_ARGS}
 * entry, Gemini's `--yolo` included whatever its retired assistant wiring
 * declares, or a plugin agent's `permissionBypassArgs`, #16374), or it opts in
 * through `supports.permissionBypass`, the only way a user-defined agent can. A
 * written `dangerousArgs` alone never makes an agent eligible, so OpenCode,
 * whose bare TUI has no bypass flag, never gets one from the global switch.
 */
export function isAgentTerminalBypassSupported(agentId: string | undefined): boolean {
  if (!agentId) return false;
  return !!getDefaultDangerousArgs(agentId) || isAgentBypassSupported(agentId);
}

/**
 * Reads the tri-state {@link DangerousMode} from a settings entry or preset,
 * falling back to the legacy `dangerousEnabled` boolean. Legacy `true` →
 * `"on"`; legacy `false`/absent → `"inherit"` (the historical "fall through to
 * the global override" semantics). An explicit `"off"` veto is reachable only
 * via the newer `dangerousMode` field, so legacy stores never gain a veto they
 * didn't ask for.
 */
export function resolveDangerousMode(source: {
  dangerousMode?: DangerousMode;
  dangerousEnabled?: boolean;
}): DangerousMode {
  return source.dangerousMode ?? (source.dangerousEnabled ? "on" : "inherit");
}

/**
 * Layers a preset's mode on top of the agent's resolved mode: the preset wins
 * unless it defers (`"inherit"`). This makes preset `"off"` a true veto over an
 * agent `"on"`, and preset `"on"` an override of an agent `"off"` — the
 * specific-overrides-general rule applied one level down.
 */
export function combineDangerousModes(
  agentMode: DangerousMode,
  presetMode?: DangerousMode
): DangerousMode {
  return presetMode && presetMode !== "inherit" ? presetMode : agentMode;
}

/**
 * Brings a persisted `agentLaunchFlags` snapshot to inline (#10876, #16356):
 * one captured while alt-screen was still a choice can carry the agent's
 * `altScreenFlag` (Grok's `--fullscreen`), or no inline flag at all. Exactly
 * one token survives: the first of the agent's two screen-mode tokens found is
 * rewritten in place to its `inlineModeFlag` (keeping its position, so an
 * already-correct snapshot is untouched), later ones are dropped, and the
 * inline flag is appended when the snapshot carried neither. Idempotent across
 * every spawn/restart/restore/resume. An agent with no inline flag is left
 * untouched: it rides its own CLI default, full-screen included (Crush, Goose).
 */
export function reconcileInlineModeFlag(flags: readonly string[], agentId: string): string[] {
  const capabilities = getEffectiveAgentConfig(agentId)?.capabilities;
  const inlineFlag = capabilities?.inlineModeFlag;
  if (!inlineFlag) return [...flags];
  const managed = new Set([inlineFlag, capabilities?.altScreenFlag].filter((f) => !!f));

  const reconciled: string[] = [];
  let placed = false;
  for (const flag of flags) {
    if (!managed.has(flag)) {
      reconciled.push(flag);
      continue;
    }
    if (!placed) {
      reconciled.push(inlineFlag);
      placed = true;
    }
  }
  if (!placed) reconciled.push(inlineFlag);
  return reconciled;
}

/** Whether the user keeps the agent's decorative effects (default: no). */
export function resolveKeepDecorations(entry: AgentSettingsEntry): boolean {
  return entry.decorativeEffects === true;
}

function findTokenSequence(flags: readonly string[], sequence: readonly string[]): number {
  if (sequence.length === 0) return -1;
  for (let i = 0; i + sequence.length <= flags.length; i += 1) {
    let matched = true;
    for (let j = 0; j < sequence.length; j += 1) {
      if (flags[i + j] !== sequence[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

/**
 * Reconciles a persisted `agentLaunchFlags` snapshot against the current
 * `decorativeEffects` decision — the decorations analog of
 * {@link reconcileInlineModeFlag}. The registry `offArgs` are a multi-token
 * sequence, so they are matched and removed as a unit: an already-correct
 * snapshot is returned untouched (position preserved), a stale one loses the
 * tokens, and a snapshot that predates the capability gains them at the end.
 * Agents declaring no decorations are left alone.
 */
export function reconcileDecorationFlags(
  flags: readonly string[],
  agentId: string,
  keepDecorations: boolean
): string[] {
  const offArgs = getEffectiveAgentConfig(agentId)?.capabilities?.decorations?.offArgs;
  if (!offArgs?.length) return [...flags];
  // Every occurrence is removed, not just the first: a preset's args can carry
  // the pair alongside the generated one, and reconciliation has to converge
  // on exactly one copy (or none) whatever the snapshot arrived with.
  const stripped: string[] = [];
  let firstAt = -1;
  for (let i = 0; i < flags.length;) {
    if (findTokenSequence(flags.slice(i, i + offArgs.length), offArgs) === 0) {
      if (firstAt === -1) firstAt = stripped.length;
      i += offArgs.length;
      continue;
    }
    stripped.push(flags[i]!);
    i += 1;
  }
  if (keepDecorations) return stripped;
  if (firstAt === -1) return [...stripped, ...offArgs];
  return [...stripped.slice(0, firstAt), ...offArgs, ...stripped.slice(firstAt)];
}

/**
 * Resolves the effective permission-bypass decision for a launch from the
 * (already preset-merged) effective entry's tri-state mode:
 *
 * - `"on"`  → bypass (unguarded — honours an explicit choice even for an
 *   agent the global switch doesn't reach).
 * - `"off"` → no bypass; an explicit veto that beats the global override.
 * - `"inherit"` → defer to the global "Skip permission prompts" switch, which
 *   only applies to agents with a terminal bypass flag
 *   ({@link isAgentTerminalBypassSupported}) so it can't inject a dangerous
 *   flag into an agent that has none.
 *
 * Callers that resolve a launch from a preset must bake the combined mode onto
 * the entry first (see `applyPresetBehaviorOverrides`) so this single chokepoint
 * sees the final intent.
 *
 * @param entry - The effective settings entry (after preset overrides applied).
 */
export function resolveEffectiveBypass(
  entry: AgentSettingsEntry,
  agentId: string | undefined,
  globalSkipPermissions?: boolean
): boolean {
  return resolveEffectivePermissionLevel(entry, agentId, globalSkipPermissions) === "skip";
}

/**
 * The full permission decision behind {@link resolveEffectiveBypass}: an
 * explicit `"auto"` is Auto where the agent declares Auto args and the CLI's
 * default where it doesn't, never Skip all, so a saved Auto the agent can't
 * honour (a user agent, a CLI that dropped the flag) still vetoes the global
 * switch instead of falling through to it.
 */
export function resolveEffectivePermissionLevel(
  entry: AgentSettingsEntry,
  agentId: string | undefined,
  globalSkipPermissions?: boolean
): PermissionLevel {
  const mode = resolveDangerousMode(entry);
  if (mode === "on") return "skip";
  if (mode === "off") return "cli-default";
  if (mode === "auto") return getPermissionAutoArgs(agentId).length > 0 ? "auto" : "cli-default";
  return globalSkipPermissions && isAgentTerminalBypassSupported(agentId) ? "skip" : "cli-default";
}

/**
 * The args a launch at `level` adds for permissions: the resolved bypass args
 * for Skip all, the declared Auto args, or nothing.
 */
export function permissionArgsForLevel(
  level: PermissionLevel,
  entry: Pick<AgentSettingsEntry, "dangerousArgs">,
  agentId: string | undefined
): string[] {
  if (level === "auto") return [...getPermissionAutoArgs(agentId)];
  if (level === "cli-default") return [];
  return resolveDangerousArgs(entry.dangerousArgs, agentId).split(/\s+/).filter(Boolean);
}

/** Splits args into options, each paired with the non-option value after it. */
function optionGroups(tokens: readonly string[]): string[][] {
  const groups: string[][] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    const next = tokens[index + 1];
    if (token.startsWith("-") && next !== undefined && !next.startsWith("-")) {
      groups.push([token, next]);
      index += 1;
    } else {
      groups.push([token]);
    }
  }
  return groups;
}

/**
 * Every declaration of `agentId`'s permission bypass, as argv: the resolved
 * `dangerousArgs`, the registry default (a snapshot captured before the user
 * customized `dangerousArgs` carries it), retired defaults, and every plugin
 * declaration on record.
 */
function bypassArgSources(
  agentId: string,
  resolved: string,
  pluginBypassArgHistory: readonly (readonly string[])[]
): (readonly string[])[] {
  return [
    ...[
      resolved,
      getDefaultDangerousArgs(agentId),
      ...(ownEntry(RETIRED_DANGEROUS_ARGS, agentId) ?? []),
    ].map((source) => source.trim().split(/\s+/).filter(Boolean)),
    ...pluginBypassArgHistory,
  ];
}

/** The distinct option groups of every bypass declaration, longest first. */
function bypassArgGroups(sources: readonly (readonly string[])[]): string[][] {
  const groups: string[][] = [];
  for (const tokens of sources) {
    for (const group of optionGroups(tokens)) {
      if (!groups.some((known) => known.join(" ") === group.join(" "))) groups.push(group);
    }
  }
  // Longest first, so an option/value pair wins over a lone token of its own.
  return groups.sort((a, b) => b.length - a.length);
}

/**
 * Whether `group` starts at `index` of `flags`. A standing instruction is free
 * text that can equal a bypass token, and Codex's shares a `-c` with
 * config-override bypass args (#12431), so neither half of one ever matches.
 */
function bypassGroupAt(
  flags: readonly string[],
  index: number,
  group: readonly string[],
  instruction: ReadonlySet<number>
): boolean {
  return group.every(
    (token, offset) => flags[index + offset] === token && !instruction.has(index + offset)
  );
}

/**
 * Reconciles a persisted `agentLaunchFlags` snapshot against the current
 * effective bypass setting (#10432, the "resume trap"); the boolean form of
 * {@link reconcilePermissionFlags}, `true` being Skip all and `false` the CLI
 * default.
 */
export function reconcileBypassFlags(
  flags: readonly string[],
  agentId: string,
  effectiveBypass: boolean,
  bypassArgs?: string,
  pluginBypassArgHistory: readonly (readonly string[])[] = []
): string[] {
  return reconcilePermissionFlags(flags, agentId, effectiveBypass ? "skip" : "cli-default", {
    bypassArgs,
    pluginBypassArgHistory,
  });
}

/**
 * The args the user put on a launch themselves, for
 * {@link reconcilePermissionFlags}: the effective entry's custom flags (a
 * preset's replace the agent's) and the preset's own args.
 */
export function userPermissionArgs(
  entry: Pick<AgentSettingsEntry, "customFlags">,
  presetArgs?: readonly string[]
): string[] {
  return [...(presetArgs ?? []), ...parseLaunchArgs(entry.customFlags)];
}

/**
 * Whether `args` (the user's own, {@link userPermissionArgs}) choose a mode
 * other than Auto through the option of `agentId`'s Auto group, like
 * `--mode plan`: an Auto launch then runs in that mode and adds no Auto args
 * (#18330), so previews of an Auto launch shouldn't promise Auto for it.
 */
export function argsChooseOtherPermissionMode(
  args: readonly string[],
  agentId: string | undefined
): boolean {
  const autoArgs = getPermissionAutoArgs(agentId);
  if (autoArgs.length !== 2) return false;
  const [option, value] = autoArgs as [string, string];
  const options = optionArgs(args);
  return options.some((token, index) => {
    if (token === option) return options[index + 1] !== value;
    return token.startsWith(`${option}=`) && token !== `${option}=${value}`;
  });
}

/**
 * The options of an argv list: what comes before a `--` terminator, after
 * which a token that looks like a flag is a positional argument.
 */
function optionArgs(args: readonly string[] | undefined): readonly string[] {
  if (!args) return [];
  const end = args.indexOf("--");
  return end === -1 ? args : args.slice(0, end);
}

export interface ReconcilePermissionFlagsOptions {
  /** The agent's currently-resolved dangerous args; falls back to {@link getDefaultDangerousArgs}. */
  bypassArgs?: string;
  /**
   * Every bypass declaration a plugin has made for the agent
   * ({@link getPluginBypassArgHistory}), stripped but never re-added, so a
   * saved flag is recognised while the plugin's own declaration is absent.
   */
  pluginBypassArgHistory?: readonly (readonly string[])[];
  /**
   * The user's own args today ({@link userPermissionArgs}). When they carry
   * the agent's Auto group, the snapshot's copy is theirs and stays.
   */
  userArgs?: readonly string[];
  /**
   * Args the launch carries outside the snapshot (the caller's verbatim tail,
   * #13046). An Auto group among them is the launch's one copy, so none is
   * added to the snapshot.
   */
  carriedArgs?: readonly string[];
}

/**
 * The permission level a launch-flag snapshot was captured at, read from the
 * args it carries: the agent's bypass args (any declaration
 * {@link reconcilePermissionFlags} strips) make it Skip all, its Auto args
 * Auto, neither the CLI default.
 */
export function capturedPermissionLevel(
  flags: readonly string[],
  agentId: string,
  options: Pick<ReconcilePermissionFlagsOptions, "bypassArgs" | "pluginBypassArgHistory"> = {}
): PermissionLevel {
  const resolved = resolveDangerousArgs(options.bypassArgs, agentId);
  const groups = bypassArgGroups(
    bypassArgSources(agentId, resolved, options.pluginBypassArgHistory ?? [])
  );
  const autoArgs = getPermissionAutoArgs(agentId);
  const instruction = systemPromptArgPositions(flags, agentId);
  const at = (group: readonly string[]) =>
    group.length > 0 && flags.some((_, index) => bypassGroupAt(flags, index, group, instruction));
  if (autoArgs.length > 0 && at(autoArgs)) return "auto";
  return groups.some(at) ? "skip" : "cli-default";
}

/** The less permissive of two levels: the CLI default, then Auto, then Skip all. */
export function lesserPermissionLevel(a: PermissionLevel, b: PermissionLevel): PermissionLevel {
  const order: readonly PermissionLevel[] = ["cli-default", "auto", "skip"];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}

/**
 * Reconciles a persisted `agentLaunchFlags` snapshot against the current
 * permission level (#10432 the "resume trap", #17435).
 *
 * The bypass args (the resolved `dangerousArgs`, the registry default — a
 * snapshot may predate a custom `dangerousArgs` — retired defaults and every
 * plugin declaration) and the agent's declared Auto args are stripped, then the
 * args the level wants take the first stripped slot, or go on the end when the
 * snapshot held none. Every spawn/restart/restore/resume is idempotent: flipping
 * the level replaces what a snapshot carries instead of stacking on it.
 *
 * Args are matched one option group at a time — an option together with the
 * value that follows it — never token by token: a custom Codex bypass like
 * `-c approval_policy=never` shares its `-c` with every other config override
 * in the list, and stripping that `-c` alone would orphan the value that
 * followed it (#13046). Groups rather than the whole sequence, so a bypass
 * whose other half another reconciler already rewrote is still recognised. A
 * standing instruction is free text that can equal a bypass token, and Codex's
 * shares a `-c` with config-override bypass args (#12431), so neither half of
 * one ever matches.
 *
 * An Auto group the user's own args carry is theirs, as a fresh launch would
 * carry it whatever the level: it is never stripped, and at Auto it stands in
 * for Daintree's copy. A launch carries at most one copy (Codex rejects
 * `--approve-for-me` given twice), so later copies go, and none is added when
 * the snapshot or the caller's tail already has one. The Auto group is matched
 * before the bypass groups, so a custom bypass that spells it is still one
 * group, read the same way on every pass. Where the Auto group is a mode
 * option, another value of that option in the snapshot or the caller's tail
 * (`--mode plan`) is the launch's chosen mode: at Auto it stays the only one,
 * and Daintree's copy goes (#18330).
 */
export function reconcilePermissionFlags(
  flags: readonly string[],
  agentId: string,
  level: PermissionLevel,
  options: ReconcilePermissionFlagsOptions = {}
): string[] {
  const resolved = resolveDangerousArgs(options.bypassArgs, agentId);
  const groups = bypassArgGroups(
    bypassArgSources(agentId, resolved, options.pluginBypassArgHistory ?? [])
  );
  const autoArgs = getPermissionAutoArgs(agentId);
  if (groups.length === 0 && autoArgs.length === 0) return [...flags];
  const instruction = systemPromptArgPositions(flags, agentId);
  const bypassLengthAt = (index: number): number =>
    groups.find((group) => bypassGroupAt(flags, index, group, instruction))?.length ?? 0;
  // After a `--` every token is positional, the caller's tail included.
  const terminator = flags.indexOf("--");
  const optionEnd = terminator === -1 ? flags.length : terminator;
  const autoAt = (index: number): boolean =>
    autoArgs.length > 0 &&
    index + autoArgs.length <= optionEnd &&
    bypassGroupAt(flags, index, autoArgs, instruction);
  // A mode the launch chose for itself, outside the Auto and bypass groups,
  // is its only mode: at Auto none is added and Daintree's copy goes.
  let explicitMode =
    terminator === -1 &&
    optionArgs(options.carriedArgs).some((token) => isAutoModeOption(token, autoArgs));
  for (let index = 0; index < optionEnd && !explicitMode;) {
    if (autoAt(index)) {
      index += autoArgs.length;
      continue;
    }
    const bypassLength = bypassLengthAt(index);
    if (bypassLength > 0) {
      index += bypassLength;
      continue;
    }
    explicitMode = !instruction.has(index) && isAutoModeOption(flags[index] as string, autoArgs);
    index += 1;
  }
  const keepAuto =
    (level === "auto" && !explicitMode) ||
    (autoArgs.length > 0 && findTokenSequence(optionArgs(options.userArgs), autoArgs) !== -1);
  // A copy in the caller's tail is the launch's one copy, so the snapshot keeps none.
  const carried =
    autoArgs.length > 0 &&
    terminator === -1 &&
    findTokenSequence(optionArgs(options.carriedArgs), autoArgs) !== -1;
  const autoPresent =
    level === "auto" && (explicitMode || carried || flags.some((_, index) => autoAt(index)));

  // The level's args replace the first stripped group in place, preserving flag
  // order so a snapshot that already carries them is left untouched.
  const wanted =
    level === "skip"
      ? resolved.split(/\s+/).filter(Boolean)
      : level === "auto" && !autoPresent
        ? [...autoArgs]
        : [];
  const reconciled: string[] = [];
  let inserted = false;
  let autoKept = false;
  const fillSlot = () => {
    if (inserted) return;
    reconciled.push(...wanted);
    inserted = true;
  };
  for (let index = 0; index < flags.length;) {
    if (autoAt(index)) {
      if (keepAuto && !autoKept && !carried) {
        reconciled.push(...autoArgs);
        autoKept = true;
      } else if (!keepAuto) {
        fillSlot();
      }
      index += autoArgs.length;
      continue;
    }
    const bypassLength = bypassLengthAt(index);
    if (bypassLength > 0) {
      fillSlot();
      index += bypassLength;
    } else {
      reconciled.push(flags[index] as string);
      index += 1;
    }
  }
  if (!inserted) reconciled.push(...wanted);
  return reconciled;
}

export function getAgentSettingsEntry(
  settings: AgentSettings | null | undefined,
  agentId: string
): AgentSettingsEntry {
  if (!settings || !settings.agents) return {};
  return settings.agents[agentId] ?? {};
}

/**
 * Resolves the effective preset ID for a launch: worktree-scoped override
 * wins, then agent-level default, else `undefined`. A worktree slot holding
 * `null` resolves to `undefined` without falling through — the bare agent in
 * that worktree only. Single source of truth shared by `useAgentLauncher` and
 * the toolbar components so resolution can't drift between call sites.
 */
export function resolveEffectivePresetId(
  entry: AgentSettingsEntry | null | undefined,
  worktreeId: string | null | undefined
): string | undefined {
  if (!entry) return undefined;
  const scoped =
    worktreeId && entry.worktreePresets ? entry.worktreePresets[worktreeId] : undefined;
  if (scoped === null) return undefined;
  return scoped ?? entry.presetId;
}

export interface GenerateAgentFlagsOptions {
  /** Absolute path to the clipboard temp directory (e.g. /tmp/daintree-clipboard) */
  clipboardDirectory?: string;
  /**
   * Global skip-permissions switch (#10432). When true, an agent whose
   * agent/preset mode is left on Default and that has a terminal bypass flag
   * launches with it; see {@link resolveEffectiveBypass}.
   */
  globalSkipPermissions?: boolean;
  /**
   * Args the command carries ahead of these flags (a preset's, a recipe's) and
   * after them (the caller's). An Auto group among their options, or among the
   * custom flags, is left as the only copy: Codex rejects `--approve-for-me`
   * given twice. Read in launch order, so a `--` makes what follows positional.
   */
  precedingArgs?: readonly string[];
  followingArgs?: readonly string[];
}

export function generateAgentFlags(
  entry: AgentSettingsEntry,
  agentId?: string,
  options?: GenerateAgentFlagsOptions
): string[] {
  const flags: string[] = [];
  const customFlags = entry.customFlags ? parseLaunchArgs(entry.customFlags) : [];
  const level = resolveEffectivePermissionLevel(entry, agentId, options?.globalSkipPermissions);
  const permissionArgs = permissionArgsForLevel(level, entry, agentId);
  const launchOrder = [
    ...(options?.precedingArgs ?? []),
    ...customFlags,
    ...(options?.followingArgs ?? []),
  ];
  const launchOptions = optionArgs(launchOrder);
  const alreadyCarried =
    level === "auto" &&
    (findTokenSequence(launchOptions, permissionArgs) !== -1 ||
      launchOptions.some((token) => isAutoModeOption(token, permissionArgs)));
  if (!alreadyCarried) flags.push(...permissionArgs);
  flags.push(...customFlags);

  // Decorative-effect opt-out (e.g. Codex's composer sparkles): the registry
  // args ride every launch unless the user keeps the effects. Custom flags
  // that already carry the exact tokens are left as the single copy.
  const decorations = agentId
    ? getEffectiveAgentConfig(agentId)?.capabilities?.decorations
    : undefined;
  if (
    decorations &&
    !resolveKeepDecorations(entry) &&
    findTokenSequence(flags, decorations.offArgs) === -1
  ) {
    flags.push(...decorations.offArgs);
  }

  // Inject --include-directories for Gemini clipboard image access
  if (
    agentId === "gemini" &&
    entry.shareClipboardDirectory !== false &&
    options?.clipboardDirectory
  ) {
    const dir = options.clipboardDirectory;
    // Deduplicate: skip if user already added this exact directory in custom flags
    const alreadyIncluded = flags.some(
      (f, i) => f === "--include-directories" && flags[i + 1] === dir
    );
    if (!alreadyIncluded) {
      flags.push("--include-directories", dir);
    }
  }

  return flags;
}

export interface GenerateAgentCommandOptions {
  /** Initial prompt to pass to the agent CLI */
  initialPrompt?: string;
  /** If true, agent runs in interactive mode (default). If false, runs one-shot/print mode. */
  interactive?: boolean;
  /** Absolute path to the clipboard temp directory for --include-directories injection */
  clipboardDirectory?: string;
  /** Model ID to pass via --model flag (e.g., "claude-opus-4-6") */
  modelId?: string;
  /**
   * Raw argv pair carrying a standing instruction (#12431), from
   * `resolveSystemPromptArgs` or `extractSystemPromptArgs`. Quoted here.
   */
  systemPromptArgs?: readonly string[];
  /**
   * The recipe terminal's Arguments field, tokenised by {@link parseLaunchArgs}
   * so quotes group a spaced value into one argument.
   */
  recipeArgs?: string;
  /**
   * The agent preset's argv elements. Each element is one argument, quoted
   * whole like the persisted launch flags, so first launch and resume agree.
   */
  presetArgs?: readonly string[];
  /** Global skip-permissions override (#10432); forwarded to {@link generateAgentFlags}. */
  globalSkipPermissions?: boolean;
  /**
   * The caller's verbatim flags (#13046), appended after this command by the
   * launch plan. Read only so an Auto group they carry isn't doubled.
   */
  callerArgs?: readonly string[];
  /**
   * Session id to ASSIGN to this launch, for agents declaring
   * `resume.assignSessionIdArgs` (#11782). Mint it with
   * {@link mintAssignedSessionId} and persist the same value on the panel, so
   * the conversation is addressable even if the process is force-killed before
   * any teardown runs.
   *
   * Only valid for a launch that starts a NEW conversation — the flag is
   * rejected by the CLI when the id already exists. Resume paths pass the id
   * through {@link buildResumeCommand} instead. Ignored for agents that don't
   * declare the capability.
   */
  sessionId?: string;
}

/**
 * Generates a complete agent command string including base command, flags, and optional initial prompt.
 *
 * @param baseCommand - The base command for the agent (e.g., "claude", "gemini")
 * @param entry - Agent settings entry containing flags configuration
 * @param agentId - The agent identifier (e.g., "claude", "gemini", "codex")
 * @param options - Optional configuration including initial prompt and interactive mode
 * @returns The complete command string to spawn the agent
 *
 * @example
 * // Claude interactive with prompt
 * generateAgentCommand("claude", entry, "claude", { initialPrompt: "Fix the bug" });
 * // => "claude --flags 'Fix the bug'"
 *
 * // Claude one-shot (print mode)
 * generateAgentCommand("claude", entry, "claude", { initialPrompt: "Fix the bug", interactive: false });
 * // => "claude --flags -p 'Fix the bug'"
 */
export function generateAgentCommand(
  baseCommand: string,
  entry: AgentSettingsEntry,
  agentId?: string,
  options?: GenerateAgentCommandOptions
): string {
  const flags = generateAgentFlags(entry, agentId, {
    clipboardDirectory: options?.clipboardDirectory,
    globalSkipPermissions: options?.globalSkipPermissions,
    precedingArgs: [...(options?.presetArgs ?? []), ...parseLaunchArgs(options?.recipeArgs)],
    followingArgs: options?.callerArgs,
  });
  const agentConfig = agentId ? getEffectiveAgentConfig(agentId) : undefined;
  const parts: string[] = commandHead(baseCommand, agentConfig);
  let registryArgsEnd = parts.length;

  // Add default args from agent registry (before user flags)
  if (agentId) {
    if (agentConfig?.args?.length) {
      // Apply same escaping logic as user flags
      for (const arg of agentConfig.args) {
        if (isSafeShellOption(arg)) {
          parts.push(arg);
        } else {
          parts.push(quoteAgentArg(arg));
        }
      }
    }
    registryArgsEnd = parts.length;

    // Every agent with an inline flag launches inline (#16356). Screen mode
    // only applies to the interactive TUI, so a headless one-shot
    // (`interactive: false` — e.g. opencode's `run` subcommand, which rejects
    // `--mini`) carries none.
    const inlineFlag = agentConfig?.capabilities?.inlineModeFlag;
    if (inlineFlag && (options?.interactive ?? true)) parts.push(inlineFlag);

    // Pre-assigned session id (#11782). Emitted here — ahead of user flags and
    // well ahead of the positional prompt appended at the end — so the id can
    // never be parsed as the prompt itself.
    if (options?.sessionId) {
      for (const arg of buildAssignedSessionIdArgs(agentId, options.sessionId) ?? []) {
        parts.push(isSafeShellOption(arg) ? arg : quoteAgentArg(arg));
      }
    }
  }

  // A launch whose shape the CLI ignores `--model` on (#15569) carries none:
  // not the selected model, nor one a preset, recipe or settings flag adds.
  const selectsModel = canSelectAgentModel(agentId, {
    interactive: options?.interactive,
    initialPrompt: options?.initialPrompt,
  });
  const keepArgs = (args: readonly string[]): readonly string[] =>
    selectsModel ? args : (withoutModelArgs(args, anyModel, identityWord, new Set()) ?? args);

  // Add --model flag if a specific model was selected for this launch
  if (options?.modelId && selectsModel) {
    parts.push(
      "--model",
      /^[A-Za-z0-9_.:/-]+$/.test(options.modelId) ? options.modelId : quoteAgentArg(options.modelId)
    );
  }

  // Add preset-level args (env overrides applied separately via spawn env)
  for (const arg of keepArgs(options?.presetArgs ?? [])) {
    parts.push(isSafeShellOption(arg) ? arg : quoteAgentArg(arg));
  }

  // Add recipe-level args (per-terminal overrides from recipe editor)
  for (const arg of keepArgs(parseLaunchArgs(options?.recipeArgs))) {
    parts.push(isSafeShellOption(arg) ? arg : quoteAgentArg(arg));
  }

  // Add flags, escaping non-flag values
  for (const flag of keepArgs(flags)) {
    if (isSafeShellOption(flag)) {
      parts.push(flag);
    } else {
      parts.push(quoteAgentArg(flag));
    }
  }

  // The caller's standing instruction (#12431) goes after preset, recipe and
  // settings args so it wins over one they carry — the CLI keeps the last. It
  // is one argv token even when it holds spaces, so it is quoted whole rather
  // than split like the recipe string above.
  for (const arg of options?.systemPromptArgs ?? []) {
    parts.push(isSafeShellOption(arg) ? arg : quoteAgentArg(arg));
  }
  dropRepeatedSubcommand(parts, agentConfig);

  const prompt = options?.initialPrompt?.trim();
  if (prompt) {
    const form = getAgentPromptForm(agentId, promptLaunchMode(options?.interactive));
    // Every launch builds its command here, so a declined mode is refused
    // even on a path with no refusal of its own: dropping the prompt would
    // open a pane that never gets the task.
    if (!form) {
      throw new Error(
        promptModeDeclinedMessage(agentId ?? "", {
          interactive: options?.interactive,
          prompt,
        })
      );
    }
    appendPromptForm(parts, registryArgsEnd, form, quoteLaunchPrompt(prompt));
  }

  return parts.join(" ");
}

/**
 * Adds a launch prompt to `parts` in the agent's declared form. A form word is
 * quoted unless it is an option or a plain word, so every built-in form stays
 * bare and a declared word can never reach the shell unquoted.
 */
function appendPromptForm(
  parts: string[],
  registryArgsEnd: number,
  form: AgentPromptForm,
  quotedPrompt: string
): void {
  const word = (arg: string) => (isSafeShellOption(arg) ? arg : quoteAgentArgOptional(arg));
  if (form.subcommand) {
    // Only the registry's own args are searched: the same word in a preset,
    // recipe or settings arg is a value there, not the subcommand.
    const { name, replaces } = form.subcommand;
    const quoted = quoteAgentArg(replaces);
    const at = parts.findIndex(
      (part, index) =>
        index > 0 && index < registryArgsEnd && (part === replaces || part === quoted)
    );
    if (at !== -1) {
      parts[at] = word(name);
    } else {
      parts.splice(1, 0, word(name));
    }
  }
  for (const arg of form.args) {
    parts.push(arg === PROMPT_FORM_PLACEHOLDER ? quotedPrompt : word(arg));
  }
}

/**
 * Builds the array of process-level launch flags to persist alongside the session ID.
 * These flags must be re-supplied on every CLI invocation (they are not embedded in the session).
 *
 * Includes: registry default args, inline mode flag, dangerous args, custom flags.
 * Excludes: clipboard directory (dynamic runtime value), initial prompt.
 */
export function buildAgentLaunchFlags(
  entry: AgentSettingsEntry,
  agentId: string,
  options?: {
    modelId?: string;
    systemPromptArgs?: readonly string[];
    presetArgs?: string[];
    recipeArgs?: string;
    globalSkipPermissions?: boolean;
    /** As {@link GenerateAgentCommandOptions.callerArgs}. */
    callerArgs?: readonly string[];
  }
): string[] {
  const agentConfig = getEffectiveAgentConfig(agentId);
  const flags: string[] = [];

  // Registry default args (e.g. fixed CLI flags)
  if (agentConfig?.args?.length) {
    flags.push(...agentConfig.args);
  }

  // The inline flag, as in generateAgentCommand (#16356). No interactive gate:
  // these flags are persisted for the interactive restart/resume paths that
  // replay them.
  const inlineFlag = agentConfig?.capabilities?.inlineModeFlag;
  if (inlineFlag) flags.push(inlineFlag);

  // Model flag for per-panel model selection. These flags only ever replay a
  // restart or resume, so an agent whose flag is headless-only keeps none.
  if (options?.modelId && canSelectAgentModel(agentId)) {
    flags.push("--model", options.modelId);
  }

  // Preset-level args are process-level launch configuration. Persist them so
  // restart/resume paths reproduce the same provider/mode selection as launch.
  if (options?.presetArgs?.length) {
    flags.push(...options.presetArgs);
  }

  // Recipe args sit between preset args and settings flags, as in
  // generateAgentCommand, so a restart replays them in launch order. A slot
  // holds their place through the decoration reconciliation below, which
  // must leave an explicit recipe override (Codex's `-c tui.whimsy=false`)
  // in place, as the launch command does.
  const recipeArgs = parseLaunchArgs(options?.recipeArgs);
  if (recipeArgs.length) flags.push(RECIPE_ARGS_SLOT);

  // Dangerous args and custom flags (from generateAgentFlags, excluding clipboard dir)
  const settingsFlags = generateAgentFlags(entry, agentId, {
    globalSkipPermissions: options?.globalSkipPermissions,
    precedingArgs: [...(options?.presetArgs ?? []), ...recipeArgs],
    followingArgs: options?.callerArgs,
  });
  flags.push(...settingsFlags);

  // Standing instruction (#12431), last for the same reason as in
  // generateAgentCommand. The CLI doesn't carry it into a resumed session on
  // its own, so it is persisted with the rest.
  if (options?.systemPromptArgs?.length) {
    flags.push(...options.systemPromptArgs);
  }

  // generateAgentFlags dedupes the decorations pair against its own output
  // only; a preset's args (pushed above) can carry it too. Converge on one.
  const launchFlags = reconcileDecorationFlags(
    flags,
    agentId,
    resolveKeepDecorations(entry)
  ).flatMap((flag) => (flag === RECIPE_ARGS_SLOT ? recipeArgs : [flag]));
  // A preset, recipe or settings flag can name a model too.
  return replayableLaunchFlags(launchFlags, agentId) ?? launchFlags;
}

/**
 * Builds a resume command for an agent using a previously captured session ID.
 * When launchFlags are provided, they are prepended before the resume args
 * to restore the original process-level configuration.
 *
 * Dispatches on `resume.kind` (see {@link AgentResume}). The `sessionId`
 * parameter is passed verbatim — for `named-target` it is reinterpreted as
 * the user-named target — so existing call sites that pass a session ID
 * positionally continue to work without an API change.
 *
 * @returns The resume command string, or undefined if the agent has no resume config.
 */
export function buildResumeCommand(
  agentId: string,
  sessionId: string,
  launchFlags?: string[],
  baseCommand?: string
): string | undefined {
  const agentConfig = getEffectiveAgentConfig(agentId);
  const resume = agentConfig?.resume;
  if (!agentConfig || !resume) return undefined;
  launchFlags = replayableLaunchFlags(launchFlags, agentId);

  const parts = commandHead(baseCommand ?? agentConfig.command, agentConfig);

  // Prepend persisted launch flags (original process-level flags)
  if (launchFlags?.length) {
    for (const flag of launchFlags) {
      if (isSafeShellOption(flag)) {
        parts.push(flag);
      } else {
        parts.push(quoteAgentArg(flag));
      }
    }
  }
  dropRepeatedSubcommand(parts, agentConfig);

  let args: string[];
  switch (resume.kind) {
    case "session-id":
      args = resume.args(sessionId);
      break;
    case "rolling-history":
      args = resume.args();
      break;
    case "named-target":
      args = resume.argsForTarget(sessionId);
      break;
    case "project-scoped":
      args = resume.args();
      break;
    default: {
      const _exhaustive: never = resume;
      void _exhaustive;
      return undefined;
    }
  }

  for (const arg of args) {
    if (isSafeShellOption(arg)) {
      parts.push(arg);
    } else {
      parts.push(quoteAgentArgOptional(arg));
    }
  }
  return parts.join(" ");
}

/** Whether `run` appears in `tokens` as one contiguous sequence. Empty is always present. */
function containsTokenRun(tokens: readonly string[] | undefined, run: readonly string[]): boolean {
  if (run.length === 0) return true;
  if (!tokens) return false;
  for (let i = 0; i + run.length <= tokens.length; i++) {
    if (run.every((token, offset) => tokens[i + offset] === token)) return true;
  }
  return false;
}

/**
 * Builds a "resume the most recent session" launch command for agents whose
 * `session-id` resume config declares `resumeLatestArgs`, or whose resume is
 * `project-scoped` or `rolling-history` (their args are already the
 * latest-in-directory form). Used as a fallback
 * when the graceful-shutdown pattern-match capture loop failed to harvest a
 * session ID — instead of launching fresh and losing the user's context, the
 * CLI's own "continue last" flag picks up the prior conversation in the
 * launch CWD (Claude `--continue`, Gemini `-r latest`, Codex `resume --last`,
 * etc.).
 *
 * Persisted launch flags are prepended using the same shell-escape rules as
 * {@link buildResumeCommand} (raw for `-`-prefixed tokens, escaped for
 * positional values).
 *
 * @returns The resume-latest command string, or `undefined` if the agent
 *   has no resume config, or is a `session-id` agent without
 *   `resumeLatestArgs`, or is a `named-target` agent, or its args are empty.
 */
export function buildResumeLatestCommand(
  agentId: string,
  launchFlags?: string[],
  baseCommand?: string
): string | undefined {
  const agentConfig = getEffectiveAgentConfig(agentId);
  const resume = agentConfig?.resume;
  if (!agentConfig || !resume) return undefined;
  // A `project-scoped` or `rolling-history` resume IS the latest-in-directory
  // form — it captures no id, so without this a restore had nothing to rebuild
  // for it (#13687, #13847). It shares the restore election with
  // `resumeLatestArgs`, so a second pane in the same directory starts fresh
  // instead of reopening the same session. `named-target` has no latest form:
  // its args need the target it names.
  const fallbackArgs =
    resume.kind === "session-id"
      ? resume.resumeLatestArgs
      : resume.kind === "project-scoped" || resume.kind === "rolling-history"
        ? resume.args()
        : undefined;
  if (!fallbackArgs || fallbackArgs.length === 0) return undefined;
  launchFlags = replayableLaunchFlags(launchFlags, agentId);

  const parts = commandHead(baseCommand ?? agentConfig.command, agentConfig);

  // Registry defaults ride every launch (Aider's `--no-auto-commits` keeps it
  // off the user's history), but a pane whose captured flags were voided — a
  // deleted preset, a snapshot from before flags were kept — hands over none.
  // A fresh launch builds them in, so the resume standing in for one must too.
  // Matched as one run, never token by token: a plugin's `--profile latest`
  // would otherwise lose its value to a fallback that also says `latest`.
  const defaults = agentConfig.args ?? [];
  if (!containsTokenRun(launchFlags, defaults) && !containsTokenRun(fallbackArgs, defaults)) {
    for (const arg of defaults) {
      parts.push(isSafeShellOption(arg) ? arg : quoteAgentArg(arg));
    }
  }

  if (launchFlags?.length) {
    for (const flag of launchFlags) {
      if (isSafeShellOption(flag)) {
        parts.push(flag);
      } else {
        parts.push(quoteAgentArg(flag));
      }
    }
  }
  dropRepeatedSubcommand(parts, agentConfig);

  for (const arg of fallbackArgs) {
    if (isSafeShellOption(arg)) {
      parts.push(arg);
    } else {
      parts.push(quoteAgentArgOptional(arg));
    }
  }
  return parts.join(" ");
}

/**
 * Args that assign `sessionId` to a NEW conversation at launch, or `undefined`
 * when the agent doesn't accept a caller-supplied id (#11782).
 *
 * See {@link AgentResume} `assignSessionIdArgs`: assignment is one-shot, so
 * this belongs only on a launch that starts a fresh conversation. Resuming an
 * existing one goes through {@link buildResumeCommand}.
 */
export function buildAssignedSessionIdArgs(
  agentId: string,
  sessionId: string
): string[] | undefined {
  if (!sessionId) return undefined;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  if (!resume || resume.kind !== "session-id") return undefined;
  return resume.assignSessionIdArgs?.(sessionId);
}

/**
 * True when this agent's session id can actually be OBSERVED for a specific
 * pane — either scraped at teardown via `sessionIdPattern` or minted at launch
 * via `assignSessionIdArgs`.
 *
 * `resume.kind === "session-id"` alone does not imply this. An agent can resume
 * by exact id (so `args(id)` is meaningful for an id it already holds) while
 * having no way to learn one in the first place (#11851). Callers that need a
 * concrete id for THIS pane must gate on this, not on the kind.
 */
export function supportsExactSessionCapture(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  if (resume?.kind !== "session-id") return false;
  return Boolean(resume.sessionIdPattern) || typeof resume.assignSessionIdArgs === "function";
}

/**
 * Whether an exact-id resume of `agentId` runs in the launch directory even
 * when the conversation began elsewhere (#12434). The gate for cold-launching a
 * moved pane in its destination worktree, and for holding it for recovery when
 * its conversation can't be named.
 */
export function supportsCrossDirectoryResume(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  return resume?.kind === "session-id" && resume.crossDirectoryResume === true;
}

/**
 * Whether a preset switch may ask `agentId` to reopen the pane's conversation
 * by id (#16045): the CLI resumes an exact id and Daintree knows the words it
 * refuses one with, so a refusal is offered back to the user rather than read
 * as an ordinary exit.
 */
export function supportsConversationKeepingSwitch(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  return resume?.kind === "session-id" && !!resume.refusalPattern;
}

/**
 * Whether `agentId` lets Daintree choose the session id at launch, making the
 * teardown scrape unnecessary for it (#11782).
 */
export function supportsSessionIdAssignment(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  return resume?.kind === "session-id" && typeof resume.assignSessionIdArgs === "function";
}

/**
 * Whether `agentId`'s assigning args are also its resume args (#16470): one flag
 * that opens the id's conversation or creates it, like Pi's `--session-id`.
 * Offering such an id again reopens the conversation instead of being refused,
 * so a replay of the same pane has nothing to disarm. It says nothing about a
 * copy, which is a new conversation whatever the CLI would accept.
 */
export function assignmentReopensSession(agentId: string | undefined): boolean {
  if (!agentId) return false;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  if (resume?.kind !== "session-id" || !resume.assignSessionIdArgs) return false;
  const assigning = resume.assignSessionIdArgs(SESSION_ID_SLOT);
  const resuming = resume.args(SESSION_ID_SLOT);
  return (
    assigning.length === resuming.length &&
    assigning.every((token, offset) => token === resuming[offset])
  );
}

/**
 * Mints a session id for a fresh launch of `agentId`, or `undefined` when the
 * agent captures its id the old way (teardown scrape).
 *
 * Always mint per launch — never reuse a persisted id here. Re-assigning an
 * existing id is rejected by the CLI ("Session ID <id> is already in use"),
 * which would take down the launch, so a duplicated pane and a restore that
 * falls through to a fresh start each need their own new id. The one exception
 * is an id the CLI never wrote a conversation for, which it accepts again — see
 * {@link relaunchResumeAsAssignedSession}.
 */
export function mintAssignedSessionId(agentId: string | undefined): string | undefined {
  return supportsSessionIdAssignment(agentId) ? crypto.randomUUID() : undefined;
}

/** Sentinel used to locate the id slot among an agent's assigning args. */
const SESSION_ID_SLOT = "\0daintree-session-id-slot\0";

/**
 * Split a command into shell words, keeping quoted runs whole (quotes and all).
 *
 * Enough to tell a real argument from text that merely looks like one: a prompt
 * such as `'Explain --session-id foo'` stays a SINGLE word, so the scan for the
 * assigning flag below can't reach inside it. A regex over the raw string can,
 * and would cut that prompt in half and leave an unbalanced quote behind.
 *
 * Unquoted backslash escapes are honoured because `escapeShellArg` emits
 * `'\''` for every apostrophe: read without them, that sequence leaves the
 * quote state inverted and splits an ordinary prompt like `don't` mid-word.
 */
function scanShellWords(command: string): { words: string[]; unterminated: boolean } {
  const words: string[] = [];
  let current = "";
  let started = false;
  let escaped = false;
  let quote: '"' | "'" | null = null;

  for (const char of command) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (escaped) {
      current += char;
      escaped = false;
      started = true;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        words.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (started) words.push(current);
  return { words, unterminated: quote !== null };
}

function splitShellWords(command: string): string[] {
  return scanShellWords(command).words;
}

/** Does one command word fill this slot of the agent's assigning-arg shape? */
function shapeWordMatches(shapeToken: string, word: string): boolean {
  if (!shapeToken.includes(SESSION_ID_SLOT)) return word === shapeToken;
  // Covers a separate `--flag <id>` and a fused `--flag=<id>` alike.
  const [prefix = "", suffix = ""] = shapeToken.split(SESSION_ID_SLOT);
  return (
    word.length > prefix.length + suffix.length && word.startsWith(prefix) && word.endsWith(suffix)
  );
}

/**
 * Removes the session-id-assigning arguments from a launch command (#11782).
 *
 * For paths that COPY or REPLAY a pane's command instead of rebuilding it —
 * reopen-last, duplication's settings-failure fallback, a restart that abandons
 * the session, a crash respawn — carrying the flag across re-offers an id the
 * CLI has already issued, and that launch is rejected outright. Stripping
 * leaves the plain fresh launch those paths actually mean.
 *
 * Matches on the flag's SHAPE rather than on a known id, which matters because
 * callers reach here with the id already cleared: the worktree-move flow drops
 * `agentSessionId` before restarting precisely because it wants a fresh launch,
 * and a strip that needed the id would silently no-op exactly there. The shape
 * comes from the agent's own `assignSessionIdArgs`, so the id slot is located
 * rather than guessed.
 *
 * Works on shell WORDS, not raw text, so a prompt that merely contains the flag
 * is left alone and a quoted argument keeps its internal spacing.
 *
 * Returns `command` untouched when no assigning form is present.
 */
export function stripAssignedSessionIdArgs(command: string, agentId: string | undefined): string {
  if (!command || !agentId) return command;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  if (!resume || resume.kind !== "session-id") return command;
  const shape = resume.assignSessionIdArgs?.(SESSION_ID_SLOT);
  if (!shape?.length) return command;

  const words = splitShellWords(command);
  for (let i = 0; i + shape.length <= words.length; i++) {
    if (shape.every((token, offset) => shapeWordMatches(token, words[i + offset] ?? ""))) {
      words.splice(i, shape.length);
      return words.join(" ");
    }
  }
  return command;
}

/**
 * Removes the agent's declared Auto args (#17435) from a launch command: the
 * option and its value as separate words or fused as `--option=value`, and a
 * lone flag with any `=value` after it. Works on shell words like
 * {@link stripAssignedSessionIdArgs}, so a prompt that mentions the flag is
 * one quoted word and stays. A command with a quote left open is returned
 * as it is, since its words can't be told apart.
 */
export function stripPermissionAutoArgs(command: string, agentId: string | undefined): string {
  const [option, ...values] = getPermissionAutoArgs(agentId);
  if (!command || option === undefined) return command;
  const { words, unterminated } = scanShellWords(command);
  if (unterminated) return command;
  const plain = words.map(unquoteShellWord);
  const fused = values.length === 1 ? `${option}=${values[0]}` : undefined;
  const lengthAt = (at: number): number => {
    const word = plain[at] ?? "";
    if (values.length === 0) return word === option || word.startsWith(`${option}=`) ? 1 : 0;
    if (word === fused) return 1;
    return [option, ...values].every((arg, offset) => plain[at + offset] === arg)
      ? values.length + 1
      : 0;
  };
  const kept: string[] = [];
  let stripped = false;
  for (let at = 0; at < words.length;) {
    const length = lengthAt(at);
    if (length > 0) {
      stripped = true;
      at += length;
    } else {
      kept.push(words[at] as string);
      at += 1;
    }
  }
  return stripped ? kept.join(" ") : command;
}

/**
 * Drops the arguments that pick a conversation — the agent's own resume, assign
 * and resume-latest shapes — from a list of launch flags. For a respawn that
 * promises a new conversation (#13746): a caller's verbatim `--continue` would
 * otherwise reopen whichever conversation the new home has last.
 */
export function stripConversationSelectorFlags(
  flags: readonly string[],
  agentId: string | undefined
): string[] {
  const resume = agentId ? getEffectiveAgentConfig(agentId)?.resume : undefined;
  if (!resume || resume.kind !== "session-id") return [...flags];
  // A shape of nothing but the id (a plugin's `args: ["{sessionId}"]`) would
  // match every word, so it can't pick anything out.
  const shapes = [
    resume.args(SESSION_ID_SLOT),
    resume.assignSessionIdArgs?.(SESSION_ID_SLOT) ?? [],
    resume.resumeLatestArgs ?? [],
  ].filter((shape) => shape.some((token) => token !== SESSION_ID_SLOT));
  const kept: string[] = [];
  for (let i = 0; i < flags.length;) {
    if (flags[i] === "--") {
      kept.push(...flags.slice(i));
      break;
    }
    const shape = shapes.find((candidate) =>
      candidate.every((token, offset) => {
        const word = flags[i + offset] ?? "";
        // A rebuilt command quotes a subcommand (`codex 'resume' --last`), but
        // writes every option bare, so a quoted option is a prompt's text.
        const subcommand = /^\w[\w-]*$/.test(token);
        return shapeWordMatches(token, subcommand ? unquoteShellWord(word) : word);
      })
    );
    if (shape) {
      i += shape.length;
      continue;
    }
    if (agentId === "claude" && CLAUDE_CONVERSATION_SELECTOR.test(flags[i]!)) {
      const value = CLAUDE_SELECTOR_WITH_VALUE.test(flags[i]!) ? flags[i + 1] : undefined;
      // Several words are a prompt, never the id or number these take.
      i += value !== undefined && !/^-|\s/.test(unquoteShellWord(value)) ? 2 : 1;
      continue;
    }
    kept.push(flags[i]!);
    i++;
  }
  return kept;
}

/** Claude Code's other spellings of a selector, which no registry shape names (#18552). */
const CLAUDE_CONVERSATION_SELECTOR =
  /^(?:-c|-r|--continue|--fork-session|(?:--resume|--from-pr|--session-id)(?:=.*)?)$/s;
const CLAUDE_SELECTOR_WITH_VALUE = /^(?:-r|--resume|--from-pr|--session-id)$/;

/**
 * {@link stripConversationSelectorFlags} over a stored command, for a copy that
 * can't be rebuilt (#16470). A restore stores its resume command, so the source
 * can hold any selector, and each would open the source's conversation. The
 * binary is never a candidate, and a quoted prompt stays one word that no
 * selector matches.
 */
export function stripConversationSelectorArgs(
  command: string,
  agentId: string | undefined
): string {
  const [binary, ...args] = splitShellWords(command);
  if (binary === undefined) return command;
  const kept = stripConversationSelectorFlags(args, agentId);
  return kept.length === args.length ? command : [binary, ...kept].join(" ");
}

/** Whether `word` holds `id` with no id character on either side of it. */
function holdsSessionIdToken(word: string, id: string): boolean {
  for (let at = word.indexOf(id); at !== -1; at = word.indexOf(id, at + 1)) {
    if (!/[\w-]/.test(word[at - 1] ?? "") && !/[\w-]/.test(word[at + id.length] ?? "")) return true;
  }
  return false;
}

/**
 * Whether a stored command's arguments name `sessionId`, in any form a selector
 * can take when nothing could recognise it to strip (#16470). A captured id can
 * be short, so it only counts as a token of its own, and a prompt that mentions
 * it is prose rather than a selector.
 */
export function commandNamesSession(command: string, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  const [, ...args] = splitShellWords(command);
  return args.some((word) => {
    const bare = unquoteShellWord(word);
    if (bare === sessionId || bare.endsWith(`=${sessionId}`)) return true;
    return !/\s/.test(bare) && holdsSessionIdToken(bare, sessionId);
  });
}

const MODEL_FLAG = "--model";

/**
 * Drops each `--model <id>` / `--model=<id>` whose id `shouldDrop` picks from a
 * run of argument words. `unquote` reads a command's shell-quoted words for the
 * id. Returns undefined when nothing was dropped. Stops at `--`: what follows
 * it is positional, never a flag.
 */
function withoutModelArgs(
  words: readonly string[],
  shouldDrop: (modelId: string) => boolean,
  unquote: (word: string) => string,
  dropped: Set<string>
): string[] | undefined {
  const kept: string[] = [];
  let changed = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === "--") {
      kept.push(...words.slice(i));
      break;
    }
    if (word === MODEL_FLAG && i + 1 < words.length && words[i + 1] !== "--") {
      const modelId = unquote(words[i + 1]!);
      if (shouldDrop(modelId)) {
        dropped.add(modelId);
        changed = true;
        i++;
        continue;
      }
    } else if (word === MODEL_FLAG) {
      // No value follows: an empty id, which only a drop-everything rule takes.
      if (shouldDrop("")) {
        changed = true;
        continue;
      }
    } else if (word.startsWith(`${MODEL_FLAG}=`)) {
      const modelId = unquote(word.slice(MODEL_FLAG.length + 1));
      if (shouldDrop(modelId)) {
        dropped.add(modelId);
        changed = true;
        continue;
      }
    }
    kept.push(word);
  }
  return changed ? kept : undefined;
}

/** The fields a pane or launch keeps its model choice in. */
export interface SavedAgentModelLaunch {
  agentModelId?: string;
  agentLaunchFlags?: string[];
  callerLaunchFlags?: string[];
  command?: string;
}

/**
 * Takes a retired model (`AgentConfig.retiredModels`) out of a saved launch
 * before it is replayed, so the run starts on the CLI default instead of
 * failing on `--model <retired id>` every time (#15652).
 *
 * The choice is saved in up to four places — the scalar id, the replayed
 * flags, the caller's verbatim tail of them, and the command itself — and a
 * relaunch path can take any of them, so all four are cleaned together. An id
 * that is offered, unknown, or simply missing from the bundled list is left
 * alone: only a declared retirement drops anything.
 *
 * Returns the same `launch` object, with no ids, when nothing is retired.
 */
export function dropRetiredAgentModel<T extends SavedAgentModelLaunch>(
  agentId: string | undefined,
  launch: T
): { launch: T; droppedModelIds: string[] } {
  if (!agentId || !getEffectiveAgentConfig(agentId)?.retiredModels) {
    return { launch, droppedModelIds: [] };
  }
  const dropped = new Set<string>();
  const next: T = { ...launch };
  if (isRetiredAgentModel(agentId, launch.agentModelId)) {
    dropped.add(launch.agentModelId!);
    next.agentModelId = undefined;
  }
  const retired = (modelId: string) => isRetiredAgentModel(agentId, modelId);
  if (launch.agentLaunchFlags) {
    const flags = withoutModelArgs(launch.agentLaunchFlags, retired, identityWord, dropped);
    if (flags) next.agentLaunchFlags = flags;
  }
  if (launch.callerLaunchFlags) {
    const flags = withoutModelArgs(launch.callerLaunchFlags, retired, identityWord, dropped);
    if (flags) next.callerLaunchFlags = flags.length > 0 ? flags : undefined;
  }
  if (launch.command) {
    const words = withoutModelArgs(
      splitShellWords(launch.command),
      retired,
      unquoteShellWord,
      dropped
    );
    if (words) next.command = words.join(" ");
  }
  if (dropped.size === 0) return { launch, droppedModelIds: [] };
  return { launch: next, droppedModelIds: [...dropped] };
}

const identityWord = (word: string) => word;
const anyModel = () => true;

/**
 * Persisted flags as a replay may pass them on: without a `--model` for an
 * agent that takes one only on a new headless run (#15569), which a restart or
 * resume never is. Saved panes from before that rule still carry one.
 */
export function replayableLaunchFlags(
  flags: readonly string[] | undefined,
  agentId: string
): string[] | undefined {
  if (!flags) return undefined;
  if (canSelectAgentModel(agentId)) return [...flags];
  return withoutModelArgs(flags, anyModel, identityWord, new Set()) ?? [...flags];
}

/**
 * Takes a model choice the launch doesn't make out of a saved launch, for an
 * agent whose `--model` only a new headless run takes
 * (`AgentConfig.modelSelection`, #15569). Its replayed flags never keep one,
 * since a restart or resume is never such a run. `agentModelId` stays only
 * while `command` passes it as `--model`, so a duplicate or recipe rebuilt as
 * an interactive launch stops claiming the model its source ran headless
 * with, and a title that is just the one generated for that model goes back
 * to the agent's name.
 *
 * `replay` is for a launch that is itself a replay (a restart): the model
 * comes out of `command` too. Otherwise the command is left as it is, because
 * a fresh headless launch arrives the same way as a replayed one.
 *
 * Returns the same `launch` object when nothing changed.
 */
export function dropUnselectedAgentModel<
  T extends SavedAgentModelLaunch & { title?: string; titleMode?: string },
>(agentId: string | undefined, launch: T, options: { replay?: boolean } = {}): T {
  if (!agentId || canSelectAgentModel(agentId)) return launch;
  const ignored = new Set<string>();
  const next: T = { ...launch };
  let changed = false;
  if (launch.agentLaunchFlags) {
    const flags = withoutModelArgs(launch.agentLaunchFlags, anyModel, identityWord, ignored);
    if (flags) {
      next.agentLaunchFlags = flags;
      changed = true;
    }
  }
  if (launch.callerLaunchFlags) {
    const flags = withoutModelArgs(launch.callerLaunchFlags, anyModel, identityWord, ignored);
    if (flags) {
      next.callerLaunchFlags = flags.length > 0 ? flags : undefined;
      changed = true;
    }
  }
  if (options.replay && launch.command) {
    const words = withoutModelArgs(
      splitShellWords(launch.command),
      anyModel,
      unquoteShellWord,
      ignored
    );
    if (words) {
      next.command = words.join(" ");
      changed = true;
    }
  }
  const modelId = launch.agentModelId;
  const selected =
    modelId !== undefined &&
    next.command !== undefined &&
    withoutModelArgs(
      splitShellWords(next.command),
      (id) => id === modelId,
      unquoteShellWord,
      ignored
    ) !== undefined;
  if (modelId !== undefined && !selected) {
    next.agentModelId = undefined;
    changed = true;
    const generated = launch.titleMode === undefined || launch.titleMode === "default";
    const modelTitle = getAgentDisplayTitle(agentId, modelId);
    const bareTitle = getAgentDisplayTitle(agentId);
    // Also when decorated after it, as a duplicate's " (copy)" is.
    if (generated && modelTitle !== bareTitle && launch.title?.startsWith(modelTitle)) {
      next.title = bareTitle + launch.title.slice(modelTitle.length);
    }
  }
  return changed ? next : launch;
}

const ASSIGNABLE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `sessionId` has the one shape an id-assigning CLI takes or mints: a UUID. */
export function isAssignableSessionId(sessionId: string): boolean {
  return ASSIGNABLE_SESSION_ID_PATTERN.test(sessionId);
}

/**
 * Words that pick or refuse a conversation in the CLIs' own spellings, which an
 * assigned id would contradict: Claude Code refuses `--session-id` beside
 * `--continue`, for one.
 */
const CONVERSATION_SELECTOR_WORD =
  /^(?:-c|-r|--continue|--resume|--session|--session-id|--from-pr|--fork-session|--no-session-persistence)(?:=|$)/;

export interface FreshSessionLaunch {
  command: string;
  /** The id the command assigns; absent when it assigns none. */
  sessionId?: string;
}

/**
 * A stored or rebuilt command made ready to start a new conversation under an
 * id of its own (#18552): any id it already assigned goes, and a new one is put
 * where {@link generateAgentCommand} puts it, after the agent's own leading
 * arguments and ahead of everything else, prompt included.
 *
 * Only for the command about to be spawned, never the stored one, and the id
 * belongs on the same launch's record. Assigns nothing, and says so by leaving
 * `sessionId` out, when the agent takes no id, the command names a conversation
 * some other way, or its executable isn't the `baseCommand` it was built from.
 */
export function assignFreshSession(
  command: string,
  agentId: string | undefined,
  baseCommand?: string
): FreshSessionLaunch {
  const cleared = stripAssignedSessionIdArgs(command, agentId);
  const sessionId = mintAssignedSessionId(agentId);
  const agentConfig = agentId ? getEffectiveAgentConfig(agentId) : undefined;
  if (!agentId || !agentConfig || !sessionId) return { command: cleared };
  const assigning = buildAssignedSessionIdArgs(agentId, sessionId);
  const { words, unterminated } = scanShellWords(cleared);
  if (!assigning?.length || unterminated) return { command: cleared };

  const wordsOf = (text: string) => scanShellWords(text).words;
  const startsWith = (head: readonly string[]) =>
    head.length > 0 && head.every((word, at) => words[at] === word);
  const head = [baseCommand, agentConfig.command]
    .filter((base): base is string => !!base)
    .map((base) => wordsOf(commandHead(base, agentConfig).join(" ")))
    .find(startsWith);
  if (!head) return { command: cleared };

  const plain = words.map(unquoteShellWord);
  const terminator = plain.indexOf("--", head.length);
  const options = plain.slice(head.length, terminator === -1 ? undefined : terminator);
  if (
    options.some((word) => CONVERSATION_SELECTOR_WORD.test(word)) ||
    stripConversationSelectorArgs(cleared, agentId) !== cleared
  ) {
    return { command: cleared };
  }

  let at = head.length;
  for (const arg of agentConfig.args ?? []) {
    if (plain[at] !== arg) break;
    at += 1;
  }
  words.splice(
    at,
    0,
    ...assigning.map((arg) => (isSafeShellOption(arg) ? arg : quoteAgentArg(arg)))
  );
  return { command: words.join(" "), sessionId };
}

/** Drop one layer of matching quotes, the kind `escapeShellArg` wraps a word in. */
function unquoteShellWord(word: string): string {
  const quote = word[0];
  if (word.length >= 2 && (quote === "'" || quote === '"') && word.endsWith(quote)) {
    return word.slice(1, -1);
  }
  return word;
}

export interface AssignedSessionRelaunch {
  /** The id the command was resuming. */
  sessionId: string;
  /** The same command, assigning that id to a new conversation instead. */
  command: string;
}

/**
 * Rewrites an exact-id resume into an assignment of that same id (#12371).
 *
 * An agent that takes its id at launch only writes the conversation once the
 * user sends something, so a pane nobody typed into leaves an id `--resume`
 * can't find. The CLI still accepts that id for a NEW conversation — the "already
 * in use" rejection {@link mintAssignedSessionId} warns about only applies once a
 * conversation exists — so the pane can come back as a working fresh session
 * under the id the rest of the app already has on record. Proving no
 * conversation exists is the caller's job; this only reshapes the command.
 *
 * Matches the agent's own resume args on shell words, like
 * {@link stripAssignedSessionIdArgs}, so a prompt that merely mentions the flag
 * is left alone. Only a UUID qualifies, since the CLI assigns nothing else.
 *
 * Returns `undefined` when the agent can't assign ids or the command resumes no
 * such id.
 */
export function relaunchResumeAsAssignedSession(
  command: string,
  agentId: string | undefined
): AssignedSessionRelaunch | undefined {
  if (!command || !agentId || !supportsSessionIdAssignment(agentId)) return undefined;
  const selector = findExactResumeSelector(command, agentId);
  if (!selector) return undefined;
  const { words, at, shapeLength, sessionId } = selector;
  const assigning = buildAssignedSessionIdArgs(agentId, sessionId);
  if (!assigning?.length) return undefined;
  words.splice(
    at,
    shapeLength,
    ...assigning.map((arg) => (isSafeShellOption(arg) ? arg : quoteAgentArgOptional(arg)))
  );
  return { sessionId, command: words.join(" ") };
}

/**
 * Rewrites an exact-id resume to name the conversation's transcript file in
 * place of its id (#17087). Claude Code takes either after `--resume`, and a
 * path is found wherever it lies, where an id is looked up only in the config
 * folder the CLI runs on: a conversation kept across an account switch lives
 * in the folder it began in.
 *
 * Only the one selector `command` resumes `sessionId` with is touched, matched
 * on shell words as {@link relaunchResumeAsAssignedSession} matches it.
 * Returns `undefined` when the command resumes no such id.
 */
export function resumeByTranscriptPath(
  command: string,
  agentId: string | undefined,
  sessionId: string,
  transcriptPath: string
): string | undefined {
  if (!command || !agentId || !transcriptPath) return undefined;
  const selector = findExactResumeSelector(command, agentId);
  if (!selector || selector.sessionId !== sessionId) return undefined;
  const { words, at, slotOffset, prefix, suffix } = selector;
  words[at + slotOffset] = quoteAgentArgOptional(`${prefix}${transcriptPath}${suffix}`);
  return words.join(" ");
}

/** The session id `command` resumes exactly, or undefined when it resumes none unambiguously. */
export function exactResumeSessionId(
  command: string,
  agentId: string | undefined
): string | undefined {
  if (!command || !agentId) return undefined;
  return findExactResumeSelector(command, agentId)?.sessionId;
}

interface ExactResumeSelector {
  /** The command's shell words, for the caller to rewrite. */
  words: string[];
  /** Where the agent's resume args start among them. */
  at: number;
  shapeLength: number;
  /** Which of those args holds the id, and the text fused around it. */
  slotOffset: number;
  prefix: string;
  suffix: string;
  sessionId: string;
}

/** The one resume of an exact session id in `command`, or nothing when it isn't unambiguous. */
function findExactResumeSelector(
  command: string,
  agentId: string
): ExactResumeSelector | undefined {
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  if (resume?.kind !== "session-id") return undefined;
  const shape = resume.args(SESSION_ID_SLOT);
  const slotOffset = shape.findIndex((token) => token.includes(SESSION_ID_SLOT));
  if (slotOffset === -1) return undefined;
  const [prefix = "", suffix = ""] = (shape[slotOffset] ?? "").split(SESSION_ID_SLOT);

  const { words, unterminated } = scanShellWords(command);
  // A quote left open reads differently in a POSIX shell, where a backslash can
  // escape it, than in PowerShell, where it can't. There is no telling which
  // words are real arguments then, so nothing is rewritten.
  if (unterminated) return undefined;
  const matchesAt = (tokens: readonly string[], at: number): boolean =>
    tokens.length > 0 &&
    tokens.every((token, offset) => shapeWordMatches(token, words[at + offset] ?? ""));

  // One unambiguous selector or nothing. A second resume, an id already being
  // assigned, or a resume-latest flag each mean the CLI picks the conversation
  // some other way, and swapping one flag would leave it contradicting the rest.
  const resumeAt = words.flatMap((_, at) => (matchesAt(shape, at) ? [at] : []));
  const [at] = resumeAt;
  if (at === undefined || resumeAt.length > 1) return undefined;
  const assignShape = resume.assignSessionIdArgs?.(SESSION_ID_SLOT) ?? [];
  const latestShape = resume.resumeLatestArgs ?? [];
  if (words.some((_, i) => matchesAt(assignShape, i) || matchesAt(latestShape, i))) {
    return undefined;
  }

  const slotWord = words[at + slotOffset] ?? "";
  const sessionId = unquoteShellWord(
    slotWord.slice(prefix.length, slotWord.length - suffix.length)
  );
  if (!ASSIGNABLE_SESSION_ID_PATTERN.test(sessionId)) return undefined;
  return { words, at, shapeLength: shape.length, slotOffset, prefix, suffix, sessionId };
}

export interface BuildLaunchCommandFromFlagsOptions {
  /** Absolute path to the clipboard temp directory (re-injected for agents that support it) */
  clipboardDirectory?: string;
  /**
   * Current `shareClipboardDirectory` setting for the agent entry. When not `false`
   * and the agent supports clipboard injection (e.g. Gemini), `--include-directories
   * <clipboardDirectory>` is appended if not already present.
   */
  shareClipboardDirectory?: boolean;
}

/**
 * Reconstructs an agent launch command from persisted launch flags.
 *
 * Used on respawn/restart paths when no resumable session is available but
 * the original `agentLaunchFlags` are persisted. Mirrors the shell-escaping
 * rules of `buildResumeCommand` (raw for flag-style `-`-prefixed tokens,
 * `escapeShellArg` for positional values).
 *
 * Re-injects runtime-dynamic values that `buildAgentLaunchFlags` deliberately
 * excluded at capture time — today, only Gemini's `--include-directories
 * <clipboardDirectory>` (with dedup if already present in the persisted flags).
 */
export function buildLaunchCommandFromFlags(
  baseCommand: string,
  agentId: string,
  launchFlags: readonly string[],
  options?: BuildLaunchCommandFromFlagsOptions
): string {
  const flags: string[] = [...(replayableLaunchFlags(launchFlags, agentId) ?? [])];

  if (
    agentId === "gemini" &&
    options?.shareClipboardDirectory !== false &&
    options?.clipboardDirectory
  ) {
    const dir = options.clipboardDirectory;
    const alreadyIncluded = flags.some(
      (flag, i) => flag === "--include-directories" && flags[i + 1] === dir
    );
    if (!alreadyIncluded) {
      flags.push("--include-directories", dir);
    }
  }

  // Deliberately no session-id assignment here. This builder's contract is to
  // reproduce the CAPTURED launch configuration, and an assigned id is a
  // one-shot per-launch value rather than part of that configuration (#11782).
  // Fresh launches that should carry one go through `generateAgentCommand`.
  const agentConfig = getEffectiveAgentConfig(agentId);
  const parts: string[] = commandHead(baseCommand, agentConfig);
  for (const flag of flags) {
    if (isSafeShellOption(flag)) {
      parts.push(flag);
    } else {
      parts.push(quoteAgentArg(flag));
    }
  }
  dropRepeatedSubcommand(parts, agentConfig);
  return parts.join(" ");
}

/** The temp folder pasted images land in on this machine. */
export const LOCAL_CLIPBOARD_DIR_NAME = "daintree-clipboard";

/**
 * The folder an agent is given read access to for pasted and dropped files
 * (Gemini's `--include-directories`), under the temp dir of the machine the
 * agent runs on. A window attached to a remote host drops into that host's
 * inbox, which holds pasted images and uploaded files alike; this machine
 * keeps its clipboard folder.
 */
export function agentClipboardDirectory(tmpDir: string, remote: boolean): string {
  return `${tmpDir}/${remote ? HOST_INBOX_DIR_NAME : LOCAL_CLIPBOARD_DIR_NAME}`;
}
