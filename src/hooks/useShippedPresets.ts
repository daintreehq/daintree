import { useMemo, useSyncExternalStore } from "react";
import { subscribeToPluginAgentRegistry } from "@shared/config/pluginAgentRegistry";
import {
  getEffectiveAgentConfig,
  type AgentConfig,
  type AgentPreset,
} from "@shared/config/agentRegistry";
import { shippedPresetsOf, type ShippedPresets } from "@/utils/shippedPresets";

/** `agentId`'s registry entry, kept current as plugins load, update and unload. */
export function useEffectiveAgentConfig(agentId: string): AgentConfig | undefined {
  const readConfig = (): AgentConfig | undefined => getEffectiveAgentConfig(agentId);
  return useSyncExternalStore(subscribeToPluginAgentRegistry, readConfig, readConfig);
}

/**
 * The presets `agentId` comes with, from Daintree or from the plugin that
 * registered it (#18545), kept current as plugins load, update and unload.
 * `registryPresets` is what to hand a merge that has no CCR routes: passing it
 * makes a registry change an input the React Compiler can see.
 */
export function useShippedPresets(
  agentId: string,
  customPresets: AgentPreset[] | undefined,
  ccrPresets: AgentPreset[] | undefined,
  projectPresets: AgentPreset[] | undefined
): {
  registryPresets: AgentPreset[] | undefined;
  shipped: ShippedPresets | undefined;
} {
  const config = useEffectiveAgentConfig(agentId);
  const shipped = useMemo(
    () => shippedPresetsOf(config, customPresets, ccrPresets, projectPresets),
    [config, customPresets, ccrPresets, projectPresets]
  );
  return { registryPresets: config?.presets, shipped };
}
