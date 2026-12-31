import { createHash } from "node:crypto";

import { type AgentPreset, getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import type { ActionDispatchResult } from "../../../shared/types/actions.js";
import {
  resolveDangerousMode,
  resolveEffectivePermissionLevel,
  type AgentSettings,
} from "../../../shared/types/agentSettings.js";
import type { BuiltInPluginCapability, PluginScopeKey } from "../../../shared/types/plugin.js";
import { sanitizeAgentAccounts } from "../../../shared/utils/agentAccounts.js";
import {
  AGENT_LAUNCH_PRESET_CAPABILITY,
  pluginPresetLaunchRequest,
  resolvePresetLaunchParts,
  type HostApprovedPluginPresetLaunch,
  type PluginPresetLaunchSummary,
} from "../../../shared/utils/agentPresetLaunchConsent.js";
import { launcherWords } from "../../../shared/utils/agentPresetLauncher.js";
import { applyPresetBehaviorOverrides } from "../../../shared/utils/agentPresets.js";
import { canContinueAtLimitReset } from "../../../shared/types/codexLimitContinuation.js";

/** The three layers a launch merges presets from, as main reads them. */
export interface PresetLaunchSources {
  settings: AgentSettings | null;
  ccrPresets: AgentPreset[] | undefined;
  projectPresets: AgentPreset[] | undefined;
}

export interface PluginPresetLaunchGateDeps {
  /** Read the presets a launch of `agentId` in this project would merge. */
  readSources(agentId: string, projectId: string | null): Promise<PresetLaunchSources>;
  /** The project an unbound dispatch lands in: the focused view's, or none. */
  ambientProjectId(): string | null;
  ensurePresetLaunchAllowed(
    pluginId: string,
    pluginDisplayName: string,
    summary: PluginPresetLaunchSummary,
    fingerprint: string,
    declaredCapabilities: readonly BuiltInPluginCapability[],
    scopeKey: PluginScopeKey
  ): Promise<void>;
}

export interface PluginPresetLaunchCaller {
  pluginId: string;
  displayName: string;
  declaredCapabilities: readonly BuiltInPluginCapability[];
  /** The instance's own binding, never a parameter the plugin set. */
  scopeKey: PluginScopeKey;
}

export type PluginPresetLaunchGateResult =
  /** Not a preset-only launch, or the plugin doesn't declare the capability: dispatch as is. */
  | { kind: "pass" }
  | { kind: "approved"; approval: HostApprovedPluginPresetLaunch }
  | { kind: "refused"; result: ActionDispatchResult };

/**
 * Main's half of a plugin launching an agent on a preset (#16324): find the
 * preset the launch would use, ask the person about it once, and hand back
 * the approval the renderer checks the launch against.
 *
 * Main reads the presets itself rather than asking the view, so the dialog
 * shows what is on disk and in settings now, not a view's last poll. The view
 * may still resolve something else (a repo pull it hasn't read yet, another
 * focused project); its launch then refuses on the content check rather than
 * running what nobody approved.
 */
export async function gatePluginPresetLaunch(
  caller: PluginPresetLaunchCaller,
  actionId: string,
  args: unknown,
  projectId: string | null,
  deps: PluginPresetLaunchGateDeps
): Promise<PluginPresetLaunchGateResult> {
  const request = pluginPresetLaunchRequest(actionId, args);
  if (request === null) return { kind: "pass" };
  // Without the capability the renderer's refusal stands, word for word.
  if (!caller.declaredCapabilities.includes(AGENT_LAUNCH_PRESET_CAPABILITY)) {
    return { kind: "pass" };
  }
  const { agentId, presetId } = request;
  const agentConfig = getEffectiveAgentConfig(agentId);
  if (!agentConfig) {
    return refused(`"${agentId.slice(0, 100)}" is not an agent this host can launch on a preset`);
  }

  const sources = await deps.readSources(agentId, projectId ?? deps.ambientProjectId());
  const entry = sources.settings?.agents?.[agentId] ?? {};
  const parts = resolvePresetLaunchParts(
    agentId,
    presetId,
    entry.customPresets,
    sources.ccrPresets,
    sources.projectPresets
  );
  if (!parts) {
    return refused(
      `${agentConfig.name} has no preset "${presetId.slice(0, 100)}". Ask for one of its presets by id.`
    );
  }
  const { preset, source, content, fallbacks, merged } = parts;
  // The source and the fallbacks' contents count too: the dialog names the
  // source and a hop runs on a fallback unasked.
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([source, content, fallbacks]))
    .digest("hex");

  // Only the account the preset itself pins: the worktree's or the agent's
  // default would sign in any launch there, plugin or not, and which one wins
  // depends on where the view lands the launch.
  const pinnedAccount = preset.accountId
    ? sanitizeAgentAccounts(entry.accounts).find((account) => account.id === preset.accountId)
    : undefined;
  const summary: PluginPresetLaunchSummary = {
    agentId,
    agentName: agentConfig.name,
    presetId: preset.id,
    presetName: preset.name,
    source,
    ...(preset.launcher ? { launcher: launcherWords(preset.launcher) } : {}),
    args: preset.args ?? [],
    ...(preset.customFlags !== undefined ? { customFlags: preset.customFlags } : {}),
    dangerousMode: resolveDangerousMode(preset),
    permissionLevel: resolveEffectivePermissionLevel(
      applyPresetBehaviorOverrides(entry, preset),
      agentId,
      sources.settings?.globalSkipPermissions
    ),
    ...(pinnedAccount ? { accountName: pinnedAccount.name } : {}),
    envNames: Object.keys(preset.env ?? {}).sort(),
    fallbacks: fallbacks.flatMap(([id]) => {
      const fallback = merged.find((candidate) => candidate.id === id);
      if (!fallback) return [];
      return [
        {
          presetName: fallback.name,
          ...(fallback.launcher ? { launcher: launcherWords(fallback.launcher) } : {}),
          args: fallback.args ?? [],
          ...(fallback.customFlags !== undefined ? { customFlags: fallback.customFlags } : {}),
          dangerousMode: resolveDangerousMode(fallback),
          permissionLevel: resolveEffectivePermissionLevel(
            applyPresetBehaviorOverrides(entry, fallback),
            agentId,
            sources.settings?.globalSkipPermissions
          ),
          envNames: Object.keys(fallback.env ?? {}).sort(),
        },
      ];
    }),
    fallbackOnRateLimit: preset.fallbackOnRateLimit === true,
    // Read from the person's own presets alone, as a launch reads it.
    ...(source === "custom" &&
    preset.continueAtLimitReset === true &&
    canContinueAtLimitReset(agentId)
      ? { continuesAtLimitReset: true }
      : {}),
  };

  await deps.ensurePresetLaunchAllowed(
    caller.pluginId,
    caller.displayName,
    summary,
    fingerprint,
    caller.declaredCapabilities,
    caller.scopeKey
  );
  return {
    kind: "approved",
    approval: { agentId, presetId: preset.id, source, content, fallbacks },
  };
}

function refused(message: string): PluginPresetLaunchGateResult {
  return { kind: "refused", result: { ok: false, error: { code: "VALIDATION_ERROR", message } } };
}

/**
 * The gate's production wiring, imported only when a plugin names a preset,
 * so a host where no plugin does pays nothing for it.
 */
export async function createPluginPresetLaunchGateDeps(): Promise<PluginPresetLaunchGateDeps> {
  const [
    { store },
    { CcrConfigService },
    { projectStore },
    { resolveTargetWebContents },
    { getProjectForWebContents },
    { getPluginCapabilityConsentService },
  ] = await Promise.all([
    import("../../store.js"),
    import("../CcrConfigService.js"),
    import("../ProjectStore.js"),
    import("./rendererTargeting.js"),
    import("../../window/webContentsRegistry.js"),
    import("../plugin-capability/instances.js"),
  ]);
  return {
    readSources: async (agentId, projectId) => {
      // Discovered presets exist for Claude only, as the view holds them.
      const ccr = agentId === "claude" ? await CcrConfigService.getInstance().loadAndApply() : [];
      const path = projectId ? projectStore.getProjectById(projectId)?.path : undefined;
      const projectPresets = path
        ? (await projectStore.readInRepoPresets(path))[agentId]
        : undefined;
      return {
        settings: store.get("agentSettings") ?? null,
        ccrPresets: ccr.length > 0 ? ccr : undefined,
        projectPresets,
      };
    },
    ambientProjectId: () => {
      try {
        const webContents = resolveTargetWebContents(null, "Plugin preset launch");
        return webContents ? getProjectForWebContents(webContents.id) : null;
      } catch {
        return null;
      }
    },
    ensurePresetLaunchAllowed: (...params) =>
      getPluginCapabilityConsentService().ensurePresetLaunchAllowed(...params),
  };
}
