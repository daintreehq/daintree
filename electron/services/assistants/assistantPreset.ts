import {
  getMergedPresetIdentities,
  settleLaunchPreset,
  type AgentPresetSource,
} from "../../../shared/utils/agentPresets.js";
import { sanitizeAgentAccounts } from "../../../shared/utils/agentAccounts.js";
import {
  composeAgentLaunchEnv,
  findUnloadedLaunchPreset,
} from "../../../shared/utils/agentLaunchPlan.js";
import { resolveAssistantPresetChoice } from "../../../shared/utils/assistantPreset.js";
import { mergeTerminalLaunchEnv } from "../../../shared/utils/terminalLaunchOptions.js";
import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import type {
  AssistantPresetChoices,
  AssistantPresetRefusal,
  KeptConversationPreset,
} from "../../../shared/types/assistantPreset.js";
import { requireRecordedLauncher } from "../agentLauncher.js";
import type { ViewlessDeps } from "../viewless/ViewlessActionExecutor.js";
import { readPresetSources } from "../viewless/viewlessAgents.js";

export interface AssistantPresetRequest {
  projectId: string;
  /** Where the project keeps its own presets; absent for a workspace that can hold none. */
  projectPath: string | undefined;
  agentId: string;
  /** The conversation the launch reopens; absent for a new one. */
  agentSessionId?: string;
}

/** What one assistant launch runs on, as `spawnHostAssistant` takes it. */
export interface AssistantLaunchPreset {
  /** Absent: the launch follows the agent's default preset. */
  presetId?: string | null;
  /** Absent: the launch resolves the account as any other does. */
  accountId?: string | null;
  /** Where the named preset is defined, for the spawn to find the same one. */
  source?: AgentPresetSource;
}

export type AssistantPresetResolution =
  | {
      status: "ok";
      launch: AssistantLaunchPreset;
      recorded: boolean;
      /** The preset's name, the followed default's included; null on none. */
      presetName: string | null;
    }
  | { status: "refused"; reason: AssistantPresetRefusal; recorded: boolean };

export interface AssistantPresetDeps {
  agents: ViewlessDeps["agents"];
  /** The global and project variables a launch runs under. */
  launchEnvLayers: ViewlessDeps["getLaunchEnvLayers"];
  /** The folder assistant sessions live under. */
  sessionsFolder: string;
  choices(): AssistantPresetChoices;
  /** What a conversation ran on; `undefined` for one from before it was kept, `"unread"` when that can't be told. */
  conversationPreset(
    agentId: string,
    agentSessionId: string
  ): Promise<KeptConversationPreset | "unread">;
}

/**
 * The preset an assistant launch runs on (#18600): a reopened conversation goes
 * back to the one it ran on, whatever is chosen now; a new one takes the
 * choice made for its scope. One that is gone refuses the launch rather than
 * letting it reach another backend. A conversation from before presets were
 * kept with it resumes as it did then.
 */
export async function resolveAssistantLaunchPreset(
  request: AssistantPresetRequest,
  deps: AssistantPresetDeps
): Promise<AssistantPresetResolution> {
  const { agentId, projectId, agentSessionId } = request;
  const kept = agentSessionId ? await deps.conversationPreset(agentId, agentSessionId) : undefined;
  if (kept === "unread") return { status: "refused", reason: "unread", recorded: true };
  // It ran on something, and what can't be told: no backend is known to be its own.
  if (kept === "forgotten") return { status: "refused", reason: "missing", recorded: true };
  const recorded = kept !== undefined;
  const presetId = kept
    ? kept.presetId
    : agentSessionId
      ? undefined
      : resolveAssistantPresetChoice(
          deps.choices(),
          isGlobalAssistantId(projectId) ? { kind: "global" } : { kind: "project", projectId },
          agentId
        );
  // `readPresetSources` rejects nothing; what it couldn't read it says.
  const sources = await readPresetSources(
    agentId,
    isGlobalAssistantId(projectId) ? undefined : request.projectPath,
    { agents: deps.agents },
    { strict: true }
  );
  const { settings, ccrPresets, projectPresets } = sources;
  const entry =
    settings?.agents && Object.hasOwn(settings.agents, agentId) ? settings.agents[agentId] : {};
  const identities = getMergedPresetIdentities(
    agentId,
    entry?.customPresets,
    ccrPresets,
    projectPresets
  );
  if (presetId === undefined) {
    const preset = settleLaunchPreset(
      agentId,
      entry ?? {},
      null,
      undefined,
      ccrPresets,
      projectPresets
    ).preset;
    return {
      status: "ok",
      launch: {},
      recorded,
      presetName: preset?.name ?? null,
    };
  }

  const refused = (reason: AssistantPresetRefusal): AssistantPresetResolution => ({
    status: "refused",
    reason,
    recorded,
  });
  const needsSettings = presetId !== null || kept?.accountId || kept?.launcherPresetId;
  if (needsSettings && !sources.settingsRead) return refused("unread");
  const identity = identities.find((preset) => preset.id === presetId);
  if (presetId !== null) {
    const unread = findUnloadedLaunchPreset({
      agentId,
      isAgent: true,
      worktreeId: null,
      settings,
      ccrPresets,
      projectPresets,
      presetInventory: sources.presetInventory,
      options: { presetId },
    });
    if (unread !== undefined) return refused("unread");
    if (!identity || (kept?.source && kept.source !== identity.source)) return refused("missing");
  }
  // The login a preset chosen for the assistant signs in with is part of the
  // choice, so no worktree's own account takes its place.
  const accountId = kept
    ? kept.accountId
    : identity?.source === "custom"
      ? entry?.customPresets?.find((preset) => preset.id === presetId)?.accountId
      : undefined;
  if (
    typeof accountId === "string" &&
    !sanitizeAgentAccounts(entry?.accounts).some((account) => account.id === accountId)
  ) {
    return refused("missing");
  }
  if (kept?.launcherPresetId) {
    // The spawn resolves it again; asked here, under the environment the spawn
    // will have, so nothing is stopped for a conversation that can't be reopened.
    const { preset } = settleLaunchPreset(
      agentId,
      entry ?? {},
      null,
      presetId,
      ccrPresets,
      projectPresets
    );
    const layers = await deps.launchEnvLayers(projectId).catch((error: unknown) => {
      console.warn("[AssistantPreset] Could not read environment variables:", error);
      return null;
    });
    try {
      await requireRecordedLauncher({
        agentSettings: settings,
        agentId,
        launcherPresetId: kept.launcherPresetId,
        cwd: deps.sessionsFolder,
        launchEnv: mergeTerminalLaunchEnv(
          layers?.global,
          layers?.project,
          composeAgentLaunchEnv(entry ?? {}, preset, undefined, undefined)
        ),
      });
    } catch {
      return refused("missing");
    }
  }
  return {
    status: "ok",
    launch: {
      presetId,
      ...(accountId !== undefined && { accountId }),
      ...(identity && { source: identity.source }),
    },
    recorded,
    presetName: identity?.name ?? null,
  };
}

/** A refusal in words for the person, shared by every start with a surface to say it on. */
export function assistantPresetRefusalMessage(refusal: {
  reason: AssistantPresetRefusal;
  recorded: boolean;
}): string {
  if (refusal.reason === "unread") {
    return "Daintree couldn't read the assistant's preset, so nothing was started. Try again.";
  }
  return refusal.recorded
    ? "The preset, account or launcher this conversation ran on is no longer available, so it wasn't reopened. Restore it in Settings, or start a new conversation."
    : "The preset chosen for this assistant is no longer available, so nothing was started. Choose another in Settings > Daintree Assistant.";
}

/** {@link resolveAssistantLaunchPreset} with the app's own services. */
export async function resolveAssistantLaunchPresetLive(
  request: AssistantPresetRequest
): Promise<AssistantPresetResolution> {
  const [{ app }, { liveLaunchSources }, { readAssistantPresetChoices }, { helpSessionService }] =
    await Promise.all([
      import("electron"),
      import("../viewless/index.js"),
      import("../assistantPresetChoices.js"),
      import("../HelpSessionService.js"),
    ]);
  return resolveAssistantLaunchPreset(request, {
    ...(await liveLaunchSources()),
    sessionsFolder: app.getPath("userData"),
    choices: readAssistantPresetChoices,
    conversationPreset: async (agentId, agentSessionId) =>
      (await helpSessionService.whenPendingHibernationStoreWired())
        ? helpSessionService.conversationLaunchPreset(agentId, agentSessionId)
        : "unread",
  });
}
