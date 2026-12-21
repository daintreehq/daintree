import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import type { CliAgentSettings } from "../../../../shared/types/pluginCli.js";
import { sendCliRequest } from "../ipc/client.js";
import { parseJsonText } from "../lib/parseJsonText.js";

/** One agent's user presets and launch env var names, from the running Daintree. */
export function runAgentSettingsGet(agentId: string): Promise<CliAgentSettings> {
  return request("plugin.agentSettings.get", { agentId });
}

/**
 * Apply a JSON patch (`{ customPresets?, globalEnv? }`) to one agent's settings
 * in the running Daintree. `file` is a path, or `-` for stdin, so a secret
 * never has to sit in a file or on the command line. The host validates the
 * patch and applies all of it or none.
 */
export async function runAgentSettingsPatch(
  agentId: string,
  opts: { file: string; stdin?: NodeJS.ReadableStream }
): Promise<CliAgentSettings> {
  const fromStdin = opts.file === "-";
  const source = fromStdin
    ? await text((opts.stdin ?? process.stdin) as NodeJS.ReadStream)
    : await fs.readFile(path.resolve(process.cwd(), opts.file), "utf8");
  const label = fromStdin ? "The patch on stdin" : opts.file;
  let patch: unknown;
  try {
    patch = parseJsonText(source);
  } catch {
    // The parser's message quotes the text, which may hold a secret.
    throw new Error(`${label} isn't valid JSON`);
  }
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
    throw new Error(`${label} must be a JSON object with customPresets, globalEnv or both`);
  }
  if ("agentId" in patch && patch.agentId !== agentId) {
    throw new Error(`${label} names another agent than "${agentId}"`);
  }
  return request("plugin.agentSettings.patch", { ...patch, agentId });
}

async function request(method: string, params: unknown): Promise<CliAgentSettings> {
  try {
    return (await sendCliRequest(method, params)) as CliAgentSettings;
  } catch (err) {
    if ((err as Error).message.includes(`Unknown method: ${method}`)) {
      throw new Error("This Daintree is too old for agent-settings. Update it and try again.", {
        cause: err,
      });
    }
    throw err;
  }
}
