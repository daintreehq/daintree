import type { AgentPreset } from "@/config/agents";
import {
  isPresetAbsenceSettled,
  sanitizePreset,
  type PresetInventoryState,
} from "@shared/utils/agentPresets";
import {
  combineDangerousModes,
  resolveDangerousMode,
  resolveEffectivePermissionLevel,
  type AgentSettingsEntry,
  type PermissionLevel,
} from "@shared/types";

export type ScopeKind = "default" | "custom" | "project" | "ccr" | "shipped";

export function stripCcrPrefix(name: string): string {
  return name.replace(/^CCR:\s*/, "");
}

export function isBoolModified(v: boolean | undefined): boolean {
  return typeof v === "boolean";
}

export function isStringModified(v: string | undefined): boolean {
  return v !== undefined;
}

export function getEffectiveBool(override: boolean | undefined, agentDefault: boolean): boolean {
  return override ?? agentDefault;
}

/**
 * Where a saved preset id stands against the presets on hand: there, really
 * gone (so it can be cleared), or not loaded yet, when it has to be kept and
 * shown as loading rather than as Default (#15025).
 */
export function savedPresetStatus(
  presetId: string | undefined,
  allPresets: AgentPreset[],
  inventory: PresetInventoryState
): "none" | "found" | "missing" | "loading" {
  if (!presetId) return "none";
  if (allPresets.some((preset) => preset.id === presetId)) return "found";
  return isPresetAbsenceSettled(presetId, inventory) ? "missing" : "loading";
}

export function resolveScopeKind(
  selectedPreset: AgentPreset | undefined,
  customPresets: AgentPreset[] | undefined,
  projectPresets: AgentPreset[] | undefined,
  shippedPresets?: AgentPreset[]
): {
  scopeKind: ScopeKind;
  selectedIsCustom: boolean;
  selectedIsProject: boolean;
  selectedIsCcr: boolean;
} {
  // A custom preset with the same ID overrides CCR/project in
  // getMergedPresets, so membership in customPresets is the
  // canonical signal for "selected is custom" — prefix-based
  // checks would mis-classify a project preset that happened to
  // start with "user-".
  // Source precedence for display classification (custom > project > CCR):
  // membership checks must beat the ccr- prefix heuristic so that a
  // project preset whose id happens to start with "ccr-" is still
  // surfaced under its true source in the detail view.
  const selectedIsCustom =
    !!selectedPreset && (customPresets ?? []).some((f) => f.id === selectedPreset.id);
  const selectedIsProject =
    !!selectedPreset &&
    !selectedIsCustom &&
    (projectPresets ?? []).some((f) => f.id === selectedPreset.id);
  const selectedIsCcr =
    !!selectedPreset &&
    !selectedIsCustom &&
    !selectedIsProject &&
    selectedPreset.id.startsWith("ccr-");
  // What the agent comes with (#18545): read-only, like the other two.
  const selectedIsShipped =
    !!selectedPreset && (shippedPresets ?? []).some((f) => f.id === selectedPreset.id);

  const scopeKind: ScopeKind = !selectedPreset
    ? "default"
    : selectedIsCustom
      ? "custom"
      : selectedIsProject
        ? "project"
        : selectedIsShipped
          ? "shipped"
          : selectedIsCcr
            ? "ccr"
            : "default";

  return { scopeKind, selectedIsCustom, selectedIsProject, selectedIsCcr };
}

/**
 * What a launch does about permission prompts, resolved the way launching resolves it:
 * the preset's own mode wins unless it defers, then the agent's, and an agent left on
 * Default follows the global switch when it has a terminal bypass flag.
 */
export function resolvePermissionLevel(
  agentId: string,
  entry: AgentSettingsEntry,
  preset: AgentPreset | undefined,
  globalSkipPermissions: boolean
): PermissionLevel {
  const mode = combineDangerousModes(
    resolveDangerousMode(entry),
    preset ? resolveDangerousMode(preset) : undefined
  );
  return resolveEffectivePermissionLevel({ dangerousMode: mode }, agentId, globalSkipPermissions);
}

/** Whether a launch skips every permission prompt; see {@link resolvePermissionLevel}. */
export function resolveSkipPermissions(
  agentId: string,
  entry: AgentSettingsEntry,
  preset: AgentPreset | undefined,
  globalSkipPermissions: boolean
): boolean {
  return resolvePermissionLevel(agentId, entry, preset, globalSkipPermissions) === "skip";
}

/**
 * The fallback list saved on the custom preset the merge picked for `presetId`,
 * before the read capped it. The merge skips entries it rejects, so the first
 * id match isn't always the one being edited.
 */
export function storedFallbacksFor(
  customPresets: AgentPreset[] | undefined,
  presetId: string
): unknown {
  return customPresets?.find((preset) => preset.id === presetId && sanitizePreset(preset) !== null)
    ?.fallbacks;
}
