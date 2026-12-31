// eager-import-allow: reads AI provider settings via store.get synchronously in the IPC handler
import { CHANNELS } from "../channels.js";
import { invalidateStoreValueCache, store } from "../../store.js";
import type { HandlerDependencies } from "../types.js";
import {
  DEFAULT_AGENT_SETTINGS,
  type AgentSettings,
  type UserAgentConfig,
} from "../../../shared/types/index.js";
import { isResumeOnRestart, type ResumeOnRestart } from "../../../shared/types/agentSettings.js";
import { sanitizeLoginName } from "../../../shared/utils/agentAccounts.js";
import {
  keepStoredEndpointLinks,
  keepStoredLaunchers,
  keepStoredLimitResets,
} from "../../../shared/utils/agentPresets.js";
import { AgentHelpService } from "../../services/AgentHelpService.js";
import { UserAgentRegistryService } from "../../services/UserAgentRegistryService.js";
import type { AgentHelpRequest, AgentHelpResult } from "../../../shared/types/ipc/agent.js";
import { broadcastToRenderer, typedHandle } from "../utils.js";
import { defineIpcNamespace, op } from "../define.js";
import { isStorableDefaultAgent } from "../../../shared/types/ipc/agentDefaults.js";
import { createApplicationMenu } from "../../menu.js";
import { registerConfigReloader } from "../../services/configBundleRuntime.js";

const RESERVED_AGENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface NormalizedAgentSettings {
  root: Record<string, unknown>;
  agents: Record<string, Record<string, unknown>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateAgentType(agentType: unknown): string {
  if (typeof agentType !== "string") {
    throw new Error("Invalid agentType");
  }
  const trimmed = agentType.trim();
  if (!trimmed) {
    throw new Error("Invalid agentType");
  }
  if (RESERVED_AGENT_KEYS.has(trimmed)) {
    throw new Error(`Invalid agentType: reserved key "${trimmed}"`);
  }
  return trimmed;
}

function normalizeAgentSettings(value: unknown): NormalizedAgentSettings {
  const root = isPlainRecord(value) ? { ...(value as Record<string, unknown>) } : {};

  const agents: Record<string, Record<string, unknown>> = {};
  const rawAgents = root.agents;
  if (isPlainRecord(rawAgents)) {
    for (const [agentId, entry] of Object.entries(rawAgents as Record<string, unknown>)) {
      if (!agentId || RESERVED_AGENT_KEYS.has(agentId)) {
        continue;
      }
      if (isPlainRecord(entry)) {
        agents[agentId] = { ...(entry as Record<string, unknown>) };
      }
    }
  }

  return { root, agents };
}

// Every write tells every view of this host (#14700): a view that kept its
// boot copy would launch an agent with options another view has changed.
function notifyAgentSettingsChanged(): void {
  broadcastToRenderer(CHANNELS.AGENT_SETTINGS_CHANGED, store.get("agentSettings"));
}

/**
 * Lay the fields `change` returns over one agent's stored settings, save them
 * and tell every view. `change` gets the entry as stored now and runs in the
 * same synchronous step as the save, so nothing lands in between; what it
 * throws leaves the store alone. Shared by the settings IPC and the plugin CLI
 * socket (#18547), so both keep the same protected fields.
 */
export function writeAgentEntry(
  agentId: string,
  change: (current: Record<string, unknown>) => Record<string, unknown>,
  options: { lockContinueAtLimitReset: boolean }
) {
  const currentSettings = normalizeAgentSettings(
    store.get("agentSettings", DEFAULT_AGENT_SETTINGS)
  );
  const currentEntry = currentSettings.agents[agentId] ?? {};
  const settings = change(currentEntry);
  // A writer that may not arm panes (#17912), the agent-settings action that
  // MCP reaches, keeps each preset's stored switch: checked against the
  // stored presets in this same synchronous merge, so a switch the user
  // changed a moment ago can't be written back from an older read. Nor may it
  // choose the executable a preset launches through (#18595).
  const storedPresets = currentEntry.customPresets;
  const lockedResets =
    options.lockContinueAtLimitReset && Array.isArray(settings.customPresets)
      ? keepStoredLaunchers(
          keepStoredLimitResets(settings.customPresets, storedPresets),
          storedPresets
        )
      : settings.customPresets;
  // No writer here may link a preset to an inference endpoint, or move or
  // drop a link (#18446): only the endpoint's own operations do, since a
  // link is what hands a launch the endpoint's key.
  const written = Array.isArray(lockedResets)
    ? {
        ...settings,
        customPresets: keepStoredEndpointLinks(lockedResets, storedPresets),
      }
    : settings;
  const merged = {
    ...currentEntry,
    ...written,
  };
  // Strip retired keys — never persist them back. `pinned` lives in this
  // machine's toolbar pins now (#14702), so a write from an older Shell or an
  // agent's settings action can't bring it back as agent configuration.
  const { selected: _s, enabled: _e, pinned: _p, ...safeEntry } = merged as Record<string, unknown>;
  // The default login's name (#17080) is saved as clean as a rename saves it,
  // whoever writes it here.
  if ("defaultLoginName" in safeEntry) {
    const name = sanitizeLoginName(safeEntry.defaultLoginName);
    if (name) safeEntry.defaultLoginName = name;
    else delete safeEntry.defaultLoginName;
  }
  const updatedAgents = {
    ...currentSettings.agents,
    [agentId]: safeEntry,
  };
  // Write the agents record at slice.field level rather than the whole slice,
  // so other agentSettings root defaults aren't baked into config.json. We can't
  // address per-agent leaves via dot-path because user-defined agent IDs may
  // contain dots, which dot-prop would interpret as nested keys.
  store.set("agentSettings.agents", updatedAgents);
  notifyAgentSettingsChanged();
  return {
    ...currentSettings.root,
    agents: updatedAgents,
  };
}

export function registerAiHandlers(deps: HandlerDependencies): () => void {
  const handlers: Array<() => void> = [];
  const agentHelpService = new AgentHelpService();
  const userAgentRegistryService = new UserAgentRegistryService();

  const handleAgentSettingsGet = async () => {
    return store.get("agentSettings");
  };
  handlers.push(typedHandle(CHANNELS.AGENT_SETTINGS_GET, handleAgentSettingsGet));

  const handleAgentSettingsSet = async (payload: {
    agentType: string;
    settings: Record<string, unknown>;
    lockContinueAtLimitReset?: boolean;
  }) => {
    if (!isPlainRecord(payload)) {
      throw new Error("Invalid payload");
    }
    const { agentType, settings } = payload;
    const safeAgentType = validateAgentType(agentType);
    if (!isPlainRecord(settings)) {
      throw new Error("Invalid settings object");
    }
    return writeAgentEntry(safeAgentType, () => settings, {
      lockContinueAtLimitReset: payload.lockContinueAtLimitReset === true,
    });
  };
  handlers.push(typedHandle(CHANNELS.AGENT_SETTINGS_SET, handleAgentSettingsSet));

  // Sets the global skip-permissions override (#10432). Registered via
  // defineIpcNamespace so its IpcInvokeMap entry is codegen-generated rather
  // than hand-written (the hand-written map is ratcheted). Written via dot-path
  // leaf so the rest of the agentSettings slice (per-agent records, version)
  // isn't rewritten with first-launch defaults (#6106).
  const agentSettingsGlobalNamespace = defineIpcNamespace({
    name: "agentSettingsGlobal",
    ops: {
      setGlobal: op(
        CHANNELS.AGENT_SETTINGS_SET_GLOBAL,
        async (value: boolean): Promise<AgentSettings> => {
          if (typeof value !== "boolean") {
            throw new Error("Invalid globalSkipPermissions");
          }
          const currentSettings = normalizeAgentSettings(
            store.get("agentSettings", DEFAULT_AGENT_SETTINGS)
          );
          store.set("agentSettings.globalSkipPermissions", value);
          notifyAgentSettingsChanged();
          return {
            ...currentSettings.root,
            globalSkipPermissions: value,
            agents: currentSettings.agents,
          } as AgentSettings;
        }
      ),
      // What restored agent panes do after a restart (#13509). Same dot-path
      // leaf write as the switches above.
      setResumeOnRestart: op(
        CHANNELS.AGENT_SETTINGS_SET_RESUME_ON_RESTART,
        async (value: ResumeOnRestart): Promise<AgentSettings> => {
          if (!isResumeOnRestart(value)) {
            throw new Error("Invalid resumeOnRestart");
          }
          const currentSettings = normalizeAgentSettings(
            store.get("agentSettings", DEFAULT_AGENT_SETTINGS)
          );
          store.set("agentSettings.resumeOnRestart", value);
          notifyAgentSettingsChanged();
          return {
            ...currentSettings.root,
            resumeOnRestart: value,
            agents: currentSettings.agents,
          } as AgentSettings;
        }
      ),
    },
  });
  handlers.push(agentSettingsGlobalNamespace.register());

  // Stamps `settingsVersion` on the persisted store. The renderer's pin
  // migration (#7673) called this only after every per-agent pin clear had
  // succeeded. Pins are this machine's since #14702 and no renderer here calls
  // it; it stays for an older Shell's window on this host.
  const handleAgentSettingsStampVersion = async (version: unknown) => {
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
      throw new Error("Invalid settingsVersion");
    }
    const currentRaw = store.get("agentSettings", DEFAULT_AGENT_SETTINGS);
    const current = (isPlainRecord(currentRaw) ? currentRaw : {}) as Record<string, unknown>;
    const currentVersion = current.settingsVersion;
    if (typeof currentVersion === "number" && currentVersion >= version) {
      return current;
    }
    store.set("agentSettings.settingsVersion", version);
    notifyAgentSettingsChanged();
    return { ...current, settingsVersion: version };
  };
  handlers.push(
    typedHandle(CHANNELS.AGENT_SETTINGS_STAMP_VERSION, handleAgentSettingsStampVersion)
  );

  const handleAgentSettingsReset = async (agentType?: unknown) => {
    if (agentType !== undefined) {
      const safeAgentType = validateAgentType(agentType);
      const currentSettings = normalizeAgentSettings(
        store.get("agentSettings", DEFAULT_AGENT_SETTINGS)
      );
      const updatedAgents = {
        ...currentSettings.agents,
        [safeAgentType]: DEFAULT_AGENT_SETTINGS.agents[safeAgentType] ?? {},
      };
      store.set("agentSettings.agents", updatedAgents);
      notifyAgentSettingsChanged();
      return {
        ...currentSettings.root,
        agents: updatedAgents,
      };
    } else {
      // Full reset: replace the whole slice with defaults intentionally, except
      // the default agent. It has its own control, and before #13345 it lived
      // outside this slice, so a reset never touched it. Presence is kept too:
      // an unset default must stay unset, not become a clear.
      const current = store.get("agentSettings");
      const defaults: AgentSettings =
        isPlainRecord(current) && Object.hasOwn(current, "defaultAgent")
          ? {
              ...DEFAULT_AGENT_SETTINGS,
              defaultAgent: isStorableDefaultAgent(current.defaultAgent)
                ? current.defaultAgent
                : null,
            }
          : DEFAULT_AGENT_SETTINGS;
      // Cleanup data rather than a choice: a pane saved under a plugin's bypass
      // declaration still needs it stripped after a reset (#16374).
      const bypassHistory = isPlainRecord(current) ? current.pluginBypassArgHistory : undefined;
      const reset: AgentSettings = isPlainRecord(bypassHistory)
        ? {
            ...defaults,
            pluginBypassArgHistory: bypassHistory as AgentSettings["pluginBypassArgHistory"],
          }
        : defaults;
      store.set("agentSettings", reset);
      notifyAgentSettingsChanged();
      return reset;
    }
  };
  handlers.push(typedHandle(CHANNELS.AGENT_SETTINGS_RESET, handleAgentSettingsReset));

  const handleAgentHelpGet = async (request: AgentHelpRequest): Promise<AgentHelpResult> => {
    if (!request || typeof request !== "object") {
      throw new Error("Invalid request");
    }
    const { agentId, refresh = false } = request;
    if (typeof agentId !== "string" || !agentId) {
      throw new Error("Invalid agentId");
    }
    if (refresh !== undefined && typeof refresh !== "boolean") {
      throw new Error("Invalid refresh parameter");
    }
    return agentHelpService.getHelp(agentId, refresh);
  };
  handlers.push(typedHandle(CHANNELS.AGENT_HELP_GET, handleAgentHelpGet));

  const handleUserAgentRegistryGet = async () => {
    return userAgentRegistryService.getRegistry();
  };
  handlers.push(typedHandle(CHANNELS.USER_AGENT_REGISTRY_GET, handleUserAgentRegistryGet));

  const handleUserAgentRegistryAdd = async (config: UserAgentConfig) => {
    if (!config || typeof config !== "object") {
      throw new Error("Invalid config");
    }
    return userAgentRegistryService.addAgent(config);
  };
  handlers.push(
    // @ts-expect-error: handler returns {success: false, error} — pending migration to throw AppError. See #6020.
    typedHandle(CHANNELS.USER_AGENT_REGISTRY_ADD, handleUserAgentRegistryAdd)
  );

  const handleUserAgentRegistryUpdate = async (payload: {
    id: string;
    config: UserAgentConfig;
  }) => {
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid payload");
    }
    const { id, config } = payload;
    if (typeof id !== "string" || !id.trim()) {
      throw new Error("Invalid id");
    }
    if (!config || typeof config !== "object") {
      throw new Error("Invalid config");
    }
    return userAgentRegistryService.updateAgent(id, config);
  };
  handlers.push(
    // @ts-expect-error: handler returns {success: false, error} — pending migration to throw AppError. See #6020.
    typedHandle(CHANNELS.USER_AGENT_REGISTRY_UPDATE, handleUserAgentRegistryUpdate)
  );

  const handleUserAgentRegistryRemove = async (id: string) => {
    if (!id || typeof id !== "string") {
      throw new Error("Invalid id");
    }
    return userAgentRegistryService.removeAgent(id);
  };
  handlers.push(
    // @ts-expect-error: handler returns {success: false, error} — pending migration to throw AppError. See #6020.
    typedHandle(CHANNELS.USER_AGENT_REGISTRY_REMOVE, handleUserAgentRegistryRemove)
  );

  const handleReloadConfig = async () => {
    // Pick up edits made outside the app: the store serves a cached snapshot,
    // and the next write would otherwise save that snapshot over them.
    invalidateStoreValueCache();
    userAgentRegistryService.reload();

    if (deps.mainWindow && !deps.mainWindow.isDestroyed()) {
      createApplicationMenu(deps.mainWindow, deps.cliAvailabilityService);
    }

    if (deps.events) {
      deps.events.emit("sys:config:reload");
    }

    broadcastToRenderer(CHANNELS.APP_CONFIG_RELOADED);

    return { success: true };
  };
  handlers.push(
    // @ts-expect-error: handler returns {success: true} — pending migration to throw AppError on failure and return void on success. See #6020.
    typedHandle(CHANNELS.APP_RELOAD_CONFIG, handleReloadConfig)
  );
  // Settings copied to this machine as a host reload this same registry instance.
  handlers.push(registerConfigReloader(handleReloadConfig));

  return () => handlers.forEach((cleanup) => cleanup());
}
