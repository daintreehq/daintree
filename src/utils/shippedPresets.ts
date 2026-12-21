import type { AgentConfig, AgentPreset } from "@shared/config/agentRegistry";
import { sanitizePreset } from "@shared/utils/agentPresets";

/** The presets an agent comes with that a merge keeps, and who to credit for them. */
export interface ShippedPresets {
  presets: AgentPreset[];
  /** Heading for the group in a picker. */
  label: string;
  /** The plugin they came with; absent for presets Daintree ships. */
  pluginName?: string;
}

/**
 * The registry's presets left standing once the person's own and the project's
 * have won their ids, as `getMergedPresets` leaves them. CCR routes replace the
 * whole bucket there, so they leave none here.
 */
export function shippedPresetsOf(
  config: Pick<AgentConfig, "presets" | "presetsPluginName"> | undefined,
  customPresets: AgentPreset[] | undefined,
  ccrPresets: AgentPreset[] | undefined,
  projectPresets: AgentPreset[] | undefined
): ShippedPresets | undefined {
  if (!config?.presets?.length || Array.isArray(ccrPresets)) return undefined;
  const taken = new Set(
    [customPresets, projectPresets]
      .flatMap((presets) => (Array.isArray(presets) ? presets : []))
      .filter((preset) => sanitizePreset(preset) !== null)
      .map((preset) => preset.id)
  );
  const presets = config.presets.filter(
    (preset) => !taken.has(preset.id) && sanitizePreset(preset) !== null
  );
  if (presets.length === 0) return undefined;
  const pluginName = config.presetsPluginName;
  return pluginName === undefined
    ? { presets, label: "Built in" }
    : { presets, label: `From ${pluginName}`, pluginName };
}
