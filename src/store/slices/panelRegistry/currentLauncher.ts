import type { AddPanelOptions } from "./types";
import { getAgentSettingsEntrySnapshot } from "@/store/storeAccessors";
import { presetLauncherId } from "@shared/utils/agentPresetLauncher";
import { getMergedPreset } from "@shared/utils/agentPresets";

/**
 * Records the launcher a pane's preset has now (#18595), for a launch replayed
 * from a pane saved before the preset had one. The host refuses a launch that
 * would run through a launcher it doesn't name.
 */
export function withCurrentLauncher(options: AddPanelOptions): AddPanelOptions {
  const { launchAgentId, agentPresetId, agentLauncherPresetId } = options;
  if (!launchAgentId || !agentPresetId || agentLauncherPresetId) return options;
  const customPresets = getAgentSettingsEntrySnapshot(launchAgentId)?.customPresets;
  if (!Array.isArray(customPresets)) return options;
  const launcherPresetId = presetLauncherId(
    getMergedPreset(launchAgentId, agentPresetId, customPresets, [])
  );
  return launcherPresetId ? { ...options, agentLauncherPresetId: launcherPresetId } : options;
}
