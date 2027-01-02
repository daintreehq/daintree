import type { AssistantLaunchPresetAnswer } from "@shared/types/assistantPreset";
import { getMergedPresetIdentities } from "@shared/utils/agentPresets";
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

/** What the host settled a launch on, as far as this view must match it. */
type SettledPreset = Pick<
  Extract<AssistantLaunchPresetAnswer, { status: "ok" }>,
  "presetId" | "accountId" | "source"
>;

const sourcesFor = (agentId: string) => {
  const projectId = useProjectStore.getState().currentProject?.id;
  const scratchId = useScratchStore.getState().currentScratch?.id;
  return {
    workspaceId: projectId ?? scratchId,
    agentId,
    isAgent: true,
    worktreeId: null,
    settings: useAgentSettingsStore.getState().settings,
    ...readLaunchPresetSources(agentId, { projectId, scratchId }),
  };
};

/**
 * Whether this view holds the preset the host settled on, from the same source:
 * its copy can trail the host's, and another preset under that id is another
 * backend. False too once the view has left `workspaceId`.
 */
export async function viewHoldsPreset(
  agentId: string,
  settled: SettledPreset,
  workspaceId: string
): Promise<boolean> {
  if (!useAgentSettingsStore.getState().isInitialized) {
    await useAgentSettingsStore.getState().initialize();
  }
  const presetId = settled.presetId ?? null;
  const loaded = await waitForLaunchPresets(
    () => findUnloadedLaunchPreset({ ...sourcesFor(agentId), options: { presetId } }) === undefined
  );
  const sources = sourcesFor(agentId);
  if (!loaded || sources.workspaceId !== workspaceId) return false;
  if (presetId === null) return true;
  const held = getMergedPresetIdentities(
    agentId,
    sources.settings?.agents?.[agentId]?.customPresets,
    sources.ccrPresets,
    sources.projectPresets
  ).find((preset) => preset.id === presetId);
  return held !== undefined && (settled.source === undefined || held.source === settled.source);
}

/**
 * The launch plan for reopening a conversation on the preset and account it
 * ran on, built as a new launch's is, with `env` (the assistant's own) over the
 * preset's. Null when this view can't build it on exactly that preset.
 */
export async function planRecordedResume(
  agentId: string,
  recorded: SettledPreset,
  env: Record<string, string> | undefined,
  agentLaunchFlags: string[],
  workspaceId: string
): Promise<AgentLaunchPlan | null> {
  if (!(await viewHoldsPreset(agentId, recorded, workspaceId))) return null;
  const presetId = recorded.presetId ?? null;
  const input = {
    ...sourcesFor(agentId),
    options: {
      presetId,
      accountId: recorded.accountId ?? null,
      ...(env && { env }),
      ...(agentLaunchFlags.length > 0 && { agentLaunchFlags }),
    },
  };
  const plan = await buildAgentLaunchPlan({
    ...input,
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
