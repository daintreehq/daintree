import { z } from "zod";
import {
  getEffectiveAgentConfig,
  isEffectivelyRegisteredAgent,
  type AgentPreset,
} from "../../../shared/config/agentRegistry.js";
import { CCR_PRESET_ID_PREFIX, sanitizePreset } from "../../../shared/utils/agentPresets.js";
import type { CliAgentSettings } from "../../../shared/types/pluginCli.js";
import {
  envValueProblems,
  presetValueProblems,
} from "../../../shared/utils/agentPresetValidation.js";

/**
 * What the plugin CLI socket may read and change in an agent's settings
 * (#18547): the user's own presets and the env vars every launch gets.
 *
 * An allowlist down to the preset field. Arguments, flags, permission modes,
 * fallbacks, accounts and endpoint links are never written here, and a preset
 * that has them keeps them. Reads name env vars without their values, which
 * are often secrets.
 */

type Entry = Record<string, unknown>;
type EnvPatch = Record<string, string | null>;

function isRecord(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Not `z.record`: it skips an own `__proto__` key, so a patch naming one would
// be applied without it rather than refused.
const EnvPatchSchema = z.custom<EnvPatch>(
  (value) =>
    isRecord(value) &&
    Object.values(value).every((entry) => entry === null || typeof entry === "string"),
  "expected an object of strings, with null for a variable to remove"
);

const AgentIdSchema = z.string().min(1);

export const AgentSettingsGetParamsSchema = z.strictObject({
  agentId: AgentIdSchema,
});

export const AgentSettingsPatchParamsSchema = z
  .strictObject({
    agentId: AgentIdSchema,
    /** Each one updates the user preset with its id, or adds it. */
    customPresets: z
      .array(
        z.strictObject({
          id: z.string(),
          name: z.string().optional(),
          env: EnvPatchSchema.optional(),
          color: z.string().nullable().optional(),
          displayTitle: z.string().nullable().optional(),
        })
      )
      .min(1)
      .optional(),
    globalEnv: EnvPatchSchema.optional(),
  })
  .refine((patch) => patch.customPresets !== undefined || patch.globalEnv !== undefined, {
    message: "nothing to change: name customPresets or globalEnv",
  });

export type AgentSettingsGetParams = z.infer<typeof AgentSettingsGetParamsSchema>;
export type AgentSettingsPatchParams = z.infer<typeof AgentSettingsPatchParamsSchema>;
type PresetPatch = NonNullable<AgentSettingsPatchParams["customPresets"]>[number];

export function assertKnownAgent(agentId: string): void {
  if (!isEffectivelyRegisteredAgent(agentId)) {
    throw new Error(
      `There's no agent "${agentId}". An agent from a plugin exists only while that plugin is enabled.`
    );
  }
}

/** One agent's stored entry as the socket reports it, presets without an id and name left out. */
export function describeAgentEntry(agentId: string, entry: unknown): CliAgentSettings {
  const stored = isRecord(entry) ? entry : {};
  const presets = Array.isArray(stored.customPresets) ? stored.customPresets : [];
  return {
    agentId,
    customPresets: presets.flatMap((preset: unknown) => {
      if (!isRecord(preset)) return [];
      const { id, name, color, displayTitle, env } = preset;
      if (typeof id !== "string" || typeof name !== "string") return [];
      return [
        {
          id,
          name,
          ...(typeof color === "string" ? { color } : {}),
          ...(typeof displayTitle === "string" ? { displayTitle } : {}),
          envNames: envNames(env),
        },
      ];
    }),
    globalEnvNames: envNames(stored.globalEnv),
  };
}

function envNames(env: unknown): string[] {
  return isRecord(env) ? Object.keys(env).sort() : [];
}

/**
 * The fields of `entry` that `patch` changes, or a throw naming every problem:
 * a patch lands whole or not at all. A value a launch would drop is refused
 * rather than stored.
 */
export function applyAgentSettingsPatch(entry: Entry, patch: AgentSettingsPatchParams): Entry {
  const problems: string[] = [];
  const changes: Entry = {};

  if (patch.globalEnv !== undefined) {
    if (entry.globalEnv !== undefined && !isRecord(entry.globalEnv)) {
      problems.push("globalEnv: the stored value isn't a set of variables; fix it in Settings.");
    } else {
      problems.push(...envValueProblems(setVariables(patch.globalEnv), "globalEnv"));
      changes.globalEnv = mergeEnv(entry.globalEnv, patch.globalEnv);
    }
  }

  if (patch.customPresets !== undefined) {
    if (entry.customPresets !== undefined && !Array.isArray(entry.customPresets)) {
      problems.push("customPresets: the stored value isn't a list of presets; fix it in Settings.");
    } else {
      const next: unknown[] = [...((entry.customPresets as unknown[] | undefined) ?? [])];
      const seen = new Set<string>();
      const chosen = chosenPresetIds(entry);
      for (const presetPatch of patch.customPresets) {
        const refuse = (problem: string) =>
          problems.push(`customPresets "${presetPatch.id}": ${problem}`);
        if (seen.has(presetPatch.id)) {
          refuse("named twice.");
          continue;
        }
        seen.add(presetPatch.id);
        upsertPreset(next, presetPatch, patch.agentId, chosen, refuse);
      }
      changes.customPresets = next;
    }
  }

  if (problems.length > 0) {
    throw new Error(`Nothing was changed.\n${problems.map((p) => `- ${p}`).join("\n")}`);
  }
  return changes;
}

function upsertPreset(
  presets: unknown[],
  patch: PresetPatch,
  agentId: string,
  chosen: ReadonlySet<unknown>,
  refuse: (problem: string) => void
): void {
  if (sanitizePreset({ id: patch.id, name: "id" }) === null) {
    refuse("an id is 1–100 letters, digits, underscores, dots and hyphens.");
    return;
  }
  const indexes = presets.flatMap((preset, index) =>
    isRecord(preset) && preset.id === patch.id ? [index] : []
  );
  // A launch uses the first one it can read, so which was meant is a guess.
  if (indexes.length > 1) {
    refuse(`the agent has ${indexes.length} presets with this id; remove the extras in Settings.`);
    return;
  }
  const index = indexes[0];
  const base = index === undefined ? undefined : (presets[index] as Entry);
  if (base === undefined) {
    if (patch.name === undefined) {
      refuse("a new preset needs a name.");
      return;
    }
    // A user preset shadows a built-in or discovered one with its id.
    if (
      patch.id.startsWith(CCR_PRESET_ID_PREFIX) ||
      getEffectiveAgentConfig(agentId)?.presets?.some((preset) => preset.id === patch.id)
    ) {
      refuse("this id belongs to a preset the agent already comes with; use another.");
      return;
    }
    // A default naming an id no user preset has means a repository's preset.
    // One added here would win over it, and so change what launches.
    if (chosen.has(patch.id)) {
      refuse("this id is already a chosen default for the agent; use another.");
      return;
    }
  } else if (patch.env !== undefined && base.env !== undefined && !isRecord(base.env)) {
    refuse("env: the stored value isn't a set of variables; fix it in Settings.");
    return;
  }

  for (const problem of presetValueProblems(
    { id: patch.id, name: typeof base?.name === "string" ? base.name : "" },
    {
      name: patch.name,
      envSet: patch.env && setVariables(patch.env),
      color: patch.color ?? undefined,
      displayTitle: patch.displayTitle ?? undefined,
    }
  )) {
    refuse(problem);
  }

  const next: Entry = { ...base, id: patch.id };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.env !== undefined) {
    const env = mergeEnv(base?.env, patch.env);
    if (env) next.env = env;
    else delete next.env;
  }
  for (const field of ["color", "displayTitle"] as const satisfies readonly (keyof AgentPreset)[]) {
    if (patch[field] === undefined) continue;
    if (patch[field]) next[field] = patch[field];
    else delete next[field];
  }
  if (index === undefined) presets.push(next);
  else presets[index] = next;
}

/** The preset ids the agent's default and its worktrees' defaults name. */
function chosenPresetIds(entry: Entry): ReadonlySet<unknown> {
  const worktrees = isRecord(entry.worktreePresets) ? Object.values(entry.worktreePresets) : [];
  return new Set([entry.presetId, ...worktrees]);
}

function setVariables(patch: EnvPatch): Record<string, string> {
  return Object.fromEntries(
    Object.entries(patch).filter((entry): entry is [string, string] => entry[1] !== null)
  );
}

/** `patch` over the stored variables; undefined when none are left. */
function mergeEnv(current: unknown, patch: EnvPatch): Entry | undefined {
  const env = new Map(Object.entries(isRecord(current) ? current : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) env.delete(key);
    else env.set(key, value);
  }
  return env.size > 0 ? Object.fromEntries(env) : undefined;
}
