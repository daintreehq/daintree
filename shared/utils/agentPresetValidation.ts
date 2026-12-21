import type { AgentPreset } from "../config/agentRegistry.js";
import { sanitizeAgentEnv, sanitizePreset } from "./agentPresets.js";
import { isValidEnvKey } from "./envVars.js";

/** The preset values a write sets; an absent field isn't checked. */
export interface PresetValuePatch {
  name?: string;
  envSet?: Record<string, string>;
  args?: string[];
  customFlags?: string | null;
  color?: string;
  displayTitle?: string;
}

const SHELL_METACHARS = "; | & > < $( ${ ` \\";

/** Each variable `env` sets that a launch would drop, under `label` in the message. */
export function envValueProblems(env: Record<string, string>, label = "env"): string[] {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!isValidEnvKey(key)) {
      problems.push(
        `${label} "${key}": a name starts with a letter or underscore, then uses only letters, digits and underscores.`
      );
      continue;
    }
    // The sanitiser keeps one, but the process environment ends the value there.
    if (value.includes("\0")) {
      problems.push(`${label} "${key}": a value can't contain a NUL character.`);
      continue;
    }
    const kept = sanitizeAgentEnv(Object.fromEntries([[key, value]]));
    if (!kept || !Object.hasOwn(kept, key) || kept[key] !== value) {
      problems.push(
        `${label} "${key}": PATH and library-loader variables can't be set, and a value can't contain "$(", a backtick, ";" or "|", or run past 10,000 characters.`
      );
    }
  }
  return problems;
}

/**
 * Each value this write sets that the read-time sanitiser would drop or change.
 *
 * Only what the write touches is checked: a stored preset carrying a value the
 * sanitiser already drops keeps behaving as it does today, and an unrelated
 * edit to it isn't refused for something the caller never sent. Each value is
 * probed through the sanitiser itself, so these rules can't drift from it; the
 * messages say what is allowed, never the refused value, which may be a secret.
 */
export function presetValueProblems(
  preset: Pick<AgentPreset, "id" | "name">,
  patch: PresetValuePatch
): string[] {
  const problems: string[] = [];
  const probe = (fields: Partial<AgentPreset>) =>
    sanitizePreset({ id: preset.id, name: "probe", ...fields });

  // A stored name launches already drop counts too: an edit that leaves it
  // would be approved and then never offered.
  const name = patch.name ?? preset.name;
  const keptName = sanitizePreset({ id: preset.id, name })?.name;
  if (keptName === undefined || keptName !== name) {
    problems.push(
      patch.name !== undefined
        ? "name: 1–200 characters, no < or >, and no leading or trailing spaces."
        : "name: the stored name can't be used at launch, so set a new one in the same call."
    );
  }
  problems.push(...envValueProblems(patch.envSet ?? {}));
  if (patch.args !== undefined) {
    patch.args.forEach((arg, index) => {
      if (probe({ args: [arg] })?.args?.[0] !== arg) {
        problems.push(
          `args[${index}]: an argument can't be empty, run past 10,000 characters, or contain control characters or shell metacharacters (${SHELL_METACHARS}).`
        );
      }
    });
  }
  if (typeof patch.customFlags === "string" && patch.customFlags !== "") {
    if (probe({ customFlags: patch.customFlags })?.customFlags !== patch.customFlags) {
      problems.push(
        `customFlags: no shell metacharacters (${SHELL_METACHARS}) and at most 10,000 characters.`
      );
    }
  }
  if (patch.color && probe({ color: patch.color })?.color !== patch.color) {
    problems.push("color: a hex colour of 3, 4, 6 or 8 digits, such as #3b82f6.");
  }
  if (
    patch.displayTitle &&
    probe({ displayTitle: patch.displayTitle })?.displayTitle !== patch.displayTitle
  ) {
    problems.push(
      'displayTitle: up to 100 characters, no < or >, no control characters, and no leading or trailing spaces; "" clears it.'
    );
  }
  return problems;
}
