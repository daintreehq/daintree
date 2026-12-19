import os from "node:os";
import * as semver from "semver";
import {
  getEffectiveAgentConfig,
  PROMPT_FORM_PLACEHOLDER,
} from "../../shared/config/agentRegistry.js";
import { readAgentLaunchCommand } from "../../shared/utils/agentLaunchCommand.js";
import { AppError } from "../utils/errorTypes.js";

/** Asks the executable a launch starts for its version, now. */
export type LaunchExecutableVersionReader = (
  agentId: string,
  executable: string
) => Promise<string | null>;

/**
 * Refuses an interactive launch of `agentId` whose executable reports a major
 * the registry says rejects the launch form (#18472), before anything is
 * spawned or bound to the pane. The executable is the one `command` starts,
 * asked fresh, so a relink since the CLI was last checked is seen. Anything it
 * can't tell (a command Daintree didn't write, no version printed, a probe that
 * timed out) lets the launch go ahead as it always has.
 */
export async function refuseUnsupportedLaunchVersion(
  agentId: string,
  command: string,
  readVersion: LaunchExecutableVersionReader
): Promise<void> {
  const config = getEffectiveAgentConfig(agentId);
  const majors = config?.version?.unsupportedInteractiveMajors;
  if (!config || !majors?.length) return;
  const launch = readAgentLaunchCommand(command, config.command);
  if (!launch) return;
  const inlineFlag = config.capabilities?.inlineModeFlag;
  if (inlineFlag) {
    const flagAt = launch.args.indexOf(inlineFlag);
    if (flagAt === -1) return;
    // A one-shot (`run <prompt>`) carries no inline flag, so one after its
    // subcommand is the prompt's own text.
    const headless = config.initialPromptForm?.headless;
    const oneShot = (headless && "args" in headless ? headless.args : undefined)?.find(
      (arg) => arg !== PROMPT_FORM_PLACEHOLDER && !arg.startsWith("-")
    );
    if (oneShot !== undefined && launch.args.slice(0, flagAt).includes(oneShot)) return;
  }

  const executable =
    launch.executable === "~" || launch.executable.startsWith("~/")
      ? os.homedir() + launch.executable.slice(1)
      : launch.executable;
  const version = await readVersion(agentId, executable).catch(() => null);
  const parsed = version ? semver.parse(version) : null;
  if (!parsed || !majors.includes(parsed.major)) return;

  const fix = config.version?.unsupportedMajorFix;
  throw new AppError({
    code: "AGENT_VERSION_UNSUPPORTED",
    message: `${config.name} ${parsed.version} rejects Daintree's interactive launch; refused before spawning`,
    userMessage: `This pane would start ${config.name} ${parsed.version}, which Daintree can't open yet.${fix ? ` ${fix}` : ""}`,
  });
}
