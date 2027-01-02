import { useMemo } from "react";
import {
  getMergedPresetIdentities,
  settleLaunchPreset,
  type AgentPresetIdentity,
} from "@shared/utils/agentPresets";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import { ownedProjectPresets, presetInventoryState } from "@/utils/presetInventory";

/** This view's own project's presets for an agent, and whether they have been read. */
function useOwnProjectPresets(agentId: string | null) {
  const projectId = useProjectStore((s) => s.currentProject?.id);
  const scratchId = useScratchStore((s) => s.currentScratch?.id);
  const held = useProjectPresetsStore((s) => (agentId ? s.presetsByAgent[agentId] : undefined));
  const hydratedProjectId = useProjectPresetsStore((s) => s.hydratedProjectId);
  const scope = { projectId, scratchId };
  return {
    presets: ownedProjectPresets(held, hydratedProjectId, scope),
    read: presetInventoryState(true, hydratedProjectId, scope).project,
  };
}

export interface AgentPresetIdentities {
  presets: AgentPresetIdentity[];
  /** The preset a launch with no choice lands on, by name; null on none. */
  defaultName: string | null;
  /** Whether every source has been read, so a preset not listed is really gone. */
  settled: boolean;
}

/** An agent's presets as this view holds them, with or without the project's own. */
export function useAgentPresetIdentities(
  agentId: string | null,
  options: { withProject?: boolean } = {}
): AgentPresetIdentities {
  const { withProject = true } = options;
  const settings = useAgentSettingsStore((s) => s.settings);
  const ccrPresets = useCcrPresetsStore((s) =>
    agentId ? s.ccrPresetsByAgent[agentId] : undefined
  );
  const ccrRead = useCcrPresetsStore((s) => s.isInitialized);
  const own = useOwnProjectPresets(agentId);
  const projectPresets = withProject ? own.presets : undefined;
  const projectRead = own.read;
  return useMemo(() => {
    if (!agentId) return { presets: [], defaultName: null, settled: false };
    const entry = settings?.agents?.[agentId] ?? {};
    return {
      presets: getMergedPresetIdentities(agentId, entry.customPresets, ccrPresets, projectPresets),
      defaultName:
        settleLaunchPreset(agentId, entry, null, undefined, ccrPresets, projectPresets).preset
          ?.name ?? null,
      settled: settings !== null && ccrRead && (!withProject || projectRead),
    };
  }, [agentId, settings, ccrPresets, ccrRead, projectPresets, projectRead, withProject]);
}

/** What one of an agent's presets is called; null for none, or one this view doesn't hold. */
export function useAgentPresetName(
  agentId: string | null,
  presetId: string | undefined
): string | null {
  const customPresets = useAgentSettingsStore((s) =>
    agentId ? s.settings?.agents?.[agentId]?.customPresets : undefined
  );
  const ccrPresets = useCcrPresetsStore((s) =>
    agentId ? s.ccrPresetsByAgent[agentId] : undefined
  );
  const { presets: projectPresets } = useOwnProjectPresets(agentId);
  return useMemo(() => {
    if (!agentId || !presetId) return null;
    return (
      getMergedPresetIdentities(agentId, customPresets, ccrPresets, projectPresets).find(
        (preset) => preset.id === presetId
      )?.name ?? null
    );
  }, [agentId, presetId, customPresets, ccrPresets, projectPresets]);
}
