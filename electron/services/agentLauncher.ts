import { stat } from "node:fs/promises";
import os from "node:os";

import {
  getEffectiveAgentConfig,
  type AgentPreset,
  type AgentPresetLauncher,
} from "../../shared/config/agentRegistry.js";
import {
  readPresetLauncher,
  type ResolvedAgentLauncher,
} from "../../shared/utils/agentPresetLauncher.js";
import { sanitizePreset } from "../../shared/utils/agentPresets.js";
import { refreshWindowsPathForSpawn } from "../setup/windowsPath.js";
import { AppError } from "../utils/errorTypes.js";
import { findOnPath } from "../utils/findOnPath.js";
import { resolveWindowsCliTarget } from "../utils/windowsCliSpawn.js";
import { filterEnvironment, hasEnvVar, mergeEnvVars } from "./pty/EnvironmentFilter.js";

export function launcherRefusal(message: string): AppError {
  return new AppError({ code: "VALIDATION", message, userMessage: message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The user's own preset `presetId`, read as a launch reads it: the first valid one of the id. */
function ownPreset(
  agentSettings: unknown,
  agentId: string,
  presetId: string
): { name: string; launcher: unknown } | null {
  const agents = isRecord(agentSettings) ? agentSettings.agents : undefined;
  const entry = isRecord(agents) && Object.hasOwn(agents, agentId) ? agents[agentId] : undefined;
  const presets = isRecord(entry) ? entry.customPresets : undefined;
  if (!Array.isArray(presets)) return null;
  for (const raw of presets as unknown[]) {
    if (!isRecord(raw) || raw.id !== presetId || typeof raw.name !== "string") continue;
    const valid = sanitizePreset(raw as unknown as AgentPreset);
    if (valid) return { name: valid.name, launcher: raw.launcher };
  }
  return null;
}

/**
 * The launcher an agent launch runs through (#18595), as the user's own preset
 * names it now, or null for a plain launch. `launcherPresetId` is what the pane
 * recorded when it first ran through one: with that preset or its launcher gone
 * the launch is refused, never run plain, since the launcher may be what picked
 * the backend the conversation belongs to.
 */
export async function resolveAgentLauncher(options: {
  agentSettings: unknown;
  agentId: string;
  presetId: string | undefined;
  launcherPresetId: string | undefined;
  env: NodeJS.ProcessEnv;
}): Promise<(ResolvedAgentLauncher & { presetId: string }) | null> {
  const { agentSettings, agentId, launcherPresetId, env } = options;
  const presetId = launcherPresetId ?? options.presetId;
  if (presetId === undefined) return null;
  const preset = ownPreset(agentSettings, agentId, presetId);
  if (preset?.launcher === undefined || preset.launcher === null) {
    if (launcherPresetId === undefined) return null;
    throw launcherRefusal(
      preset
        ? `This session runs through a launcher that "${preset.name}" no longer has. Add it back in Settings, under Agents, or switch this panel to another preset`
        : "This session runs through a launcher from a preset that was deleted. Switch this panel to another preset, or start a new one"
    );
  }
  const launcher = readPresetLauncher(preset.launcher);
  if (!launcher) {
    throw launcherRefusal(
      `The launcher saved for "${preset.name}" can't be used. Edit the preset in Settings, under Agents`
    );
  }
  const agentCommand = getEffectiveAgentConfig(agentId)?.command;
  if (!agentCommand) {
    throw launcherRefusal(`"${preset.name}" has a launcher, but its agent has no command to run`);
  }
  return {
    presetId,
    executable: await findLauncher(launcher, preset.name, env),
    args: launcher.args ?? [],
    agentCommand,
  };
}

/**
 * Refuses, as the spawn would, a launch whose recorded launcher is gone or not
 * installed. For a caller that stops something first: on Windows the spawn
 * finds a missing executable only after {@link resolveAgentLauncher}.
 * `launchEnv` is what the launch puts over the app's environment.
 */
export async function requireRecordedLauncher(options: {
  agentSettings: unknown;
  agentId: string;
  launcherPresetId: string;
  launchEnv: Record<string, string> | undefined;
  /** A folder on the drive the launch starts on. */
  cwd: string;
}): Promise<void> {
  const { agentSettings, agentId, launcherPresetId, launchEnv = {}, cwd } = options;
  const windows = process.platform === "win32";
  if (windows && !hasEnvVar(launchEnv, "PATH")) {
    await refreshWindowsPathForSpawn().catch((error: unknown) => {
      console.warn("[AgentLauncher] Windows PATH refresh failed; using the current PATH:", error);
    });
  }
  const env = mergeEnvVars(filterEnvironment(process.env), launchEnv);
  const launcher = await resolveAgentLauncher({
    agentSettings,
    agentId,
    presetId: undefined,
    launcherPresetId,
    env,
  });
  if (!launcher || !windows) return;
  const target = await resolveWindowsCliTarget(launcher.executable, { env, cwd }).catch(() => null);
  // The PATH search answers from a listing a few seconds old, so the file is
  // looked at again.
  const file = target?.kind === "batch" ? target.file : target?.command;
  if (file === undefined || (await isMissing(file))) {
    throw launcherNotFound(launcher.executable);
  }
}

/** Gone, no longer a file, or a link to either. A Store alias can't be read, yet it starts. */
async function isMissing(file: string): Promise<boolean> {
  try {
    return !(await stat(file)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function findLauncher(
  launcher: AgentPresetLauncher,
  presetName: string,
  env: NodeJS.ProcessEnv
): Promise<string> {
  const command = launcher.command.startsWith("~/")
    ? os.homedir() + launcher.command.slice(1)
    : launcher.command;
  // The Windows launch script resolves the executable itself, shims included.
  if (process.platform === "win32") return command;
  const found = await findOnPath(command, { env });
  if (found === null) throw launcherNotFound(launcher.command, presetName);
  return found;
}

export function launcherNotFound(command: string, presetName?: string): AppError {
  const owner = presetName === undefined ? "" : ` for "${presetName}"`;
  return launcherRefusal(
    `Couldn't find the launcher "${command}"${owner} on this machine. Install it, or give its full path in Settings, under Agents`
  );
}
