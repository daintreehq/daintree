import type { AgentPreset, AgentPresetLauncher } from "../config/agentRegistry.js";
import { readAgentLaunchCommand, rebaseAgentLaunchCommand } from "./agentLaunchCommand.js";
import { escapeShellArgOptional, isSafeShellOption, quotePowerShellArg } from "./shellEscape.js";

const MAX_COMMAND_LENGTH = 4096;
const MAX_ARGS = 100;
const MAX_ARG_LENGTH = 10000;

const BARE_COMMAND = /^[A-Za-z0-9_.@+][A-Za-z0-9_.@+-]*$/;
const ABSOLUTE_PATH = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/;

function hasControlCharacter(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1F\x7F]/.test(value);
}

/** Why `command` can't name a launcher, in words for the user, or null when it can. */
export function launcherCommandProblem(command: string): string | null {
  if (command.length > MAX_COMMAND_LENGTH || hasControlCharacter(command)) {
    return "That isn't a usable command";
  }
  if (BARE_COMMAND.test(command) || ABSOLUTE_PATH.test(command)) return null;
  return "Start with a command name or a full path";
}

/**
 * The launcher a stored preset names, or null for anything malformed. All or
 * nothing: a launcher with one argument quietly dropped could start the agent
 * on another backend.
 */
export function readPresetLauncher(value: unknown): AgentPresetLauncher | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { command, args } = value as Record<string, unknown>;
  if (typeof command !== "string" || launcherCommandProblem(command) !== null) return null;
  if (args === undefined) return { command };
  if (!Array.isArray(args) || args.length > MAX_ARGS) return null;
  const words: string[] = [];
  for (const arg of args as unknown[]) {
    if (typeof arg !== "string" || arg === "" || arg.length > MAX_ARG_LENGTH) return null;
    if (hasControlCharacter(arg)) return null;
    words.push(arg);
  }
  return words.length > 0 ? { command, args: words } : { command };
}

/** The launcher as the words it puts ahead of the agent's command, for display. */
export function launcherWords(launcher: AgentPresetLauncher): string[] {
  return [launcher.command, ...(launcher.args ?? [])];
}

/** What a pane launched on `preset` records, so losing the launcher later refuses it. */
export function presetLauncherId(
  preset: Pick<AgentPreset, "id" | "launcher"> | undefined
): string | undefined {
  return preset?.launcher ? preset.id : undefined;
}

/** A launcher resolved on the host that runs it. */
export interface ResolvedAgentLauncher {
  /** The executable's path, or the command as written where the launch script finds it. */
  executable: string;
  args: string[];
  /** The agent's registry command, which the launcher is handed as a word of its own. */
  agentCommand: string;
}

/**
 * `command` run through `launcher`: `flynn claude <the rest, verbatim>`. Null
 * when the command doesn't start with a copy of the agent, so nothing
 * unrecognised is ever wrapped or run plain by mistake.
 */
export function applyAgentLauncher(
  command: string,
  launcher: ResolvedAgentLauncher,
  dialect: "posix" | "windows"
): string | null {
  if (readAgentLaunchCommand(command, launcher.agentCommand) === null) return null;
  const word = (value: string): string => {
    if (isSafeShellOption(value)) return value;
    return dialect === "windows"
      ? quotePowerShellArg(value)
      : escapeShellArgOptional(value, "posix");
  };
  const executable =
    dialect === "windows"
      ? `& ${quotePowerShellArg(launcher.executable)}`
      : escapeShellArgOptional(launcher.executable, "posix");
  const head = [executable, ...launcher.args.map(word), word(launcher.agentCommand)].join(" ");
  return rebaseAgentLaunchCommand(command, launcher.agentCommand, head);
}
