import { getEffectiveAgentConfig } from "@shared/config/agentRegistry";
import {
  buildAgentLaunchPlan,
  findUnloadedLaunchPreset,
  type AgentLaunchPlan,
} from "@shared/utils/agentLaunchPlan";
import { agentClipboardDirectory } from "@shared/types/agentSettings";
import { systemClient } from "@/clients";
import { hostShellDialect, isRemoteWindow, resolveHostTmpDir } from "@/hooks/useHostPlatform";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import {
  getCurrentLaunchCliDetail,
  resolveAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";
import { readLaunchPresetSources, waitForLaunchPresets } from "@/utils/presetInventory";

/**
 * The launch plan for reopening a conversation on the preset and account it
 * ran on, built as a new launch's is, with `env` (the assistant's own) over the
 * preset's. Null when this view can't build it on exactly that preset.
 */
export async function planRecordedResume(
  agentId: string,
  recorded: { presetId?: string | null; accountId?: string | null },
  env: Record<string, string> | undefined,
  agentLaunchFlags: string[]
): Promise<AgentLaunchPlan | null> {
  if (!useAgentSettingsStore.getState().isInitialized) {
    await useAgentSettingsStore.getState().initialize();
  }
  const presetId = recorded.presetId ?? null;
  const input = () => ({
    agentId,
    isAgent: true,
    worktreeId: null,
    settings: useAgentSettingsStore.getState().settings,
    options: {
      presetId,
      accountId: recorded.accountId ?? null,
      ...(env && { env }),
      ...(agentLaunchFlags.length > 0 && { agentLaunchFlags }),
    },
    ...readLaunchPresetSources(agentId, {
      projectId: useProjectStore.getState().currentProject?.id,
      scratchId: useScratchStore.getState().currentScratch?.id,
    }),
  });
  if (!(await waitForLaunchPresets(() => findUnloadedLaunchPreset(input()) === undefined))) {
    return null;
  }
  const plan = await buildAgentLaunchPlan({
    ...input(),
    agentConfig: getEffectiveAgentConfig(agentId),
    shellDialect: hostShellDialect(),
    resolveBaseCommand: (registryCommand, detail) =>
      resolveAgentLaunchBaseCommand(registryCommand, detail),
    getCliDetail: (id) => getCurrentLaunchCliDetail(id),
    getClipboardDirectory: async () =>
      agentClipboardDirectory(
        await resolveHostTmpDir(() => systemClient.getTmpDir()),
        isRemoteWindow()
      ),
  });
  return plan.command && (plan.preset?.id ?? null) === presetId ? plan : null;
}
