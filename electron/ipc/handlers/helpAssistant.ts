// eager-import-allow: reads help-assistant settings via store.get synchronously in the IPC handler
import { store } from "../../store.js";
import { z } from "zod";
import { defineIpcNamespace, op, opValidated } from "../define.js";
import type { IpcContext } from "../types.js";
import { HELP_ASSISTANT_METHOD_CHANNELS } from "./helpAssistant.preload.js";
import type {
  HelpAssistantAuditRetention,
  HelpAssistantCoordinatorUsageLimit,
  HelpAssistantIdleHibernateMinutes,
  HelpAssistantSettings,
  HelpSessionLiveStatus,
} from "../../../shared/types/ipc/api.js";
import type { HelpAssistantTier } from "../../../shared/types/ipc/maps.js";
import {
  DEFAULT_HELP_ASSISTANT_TIER,
  normalizeHelpAssistantTier,
} from "../../../shared/config/helpAssistantTierAllowlists.js";
import { hasShellMetachar } from "../../../shared/utils/shellEscape.js";
import { AppError } from "../../utils/errorTypes.js";
import { isHelpAssistantDaintreeConfirmations as isValidDaintreeConfirmations } from "../../../shared/utils/assistantDaintreeConfirmations.js";
import { sanitizeDelegatedConfirmations } from "../../../shared/config/assistantConfirmationDelegation.js";
import { noteAssistantConfirmationsEdited } from "../../services/mcp-server/assistantConfirmationsPreference.js";
import { applyModelIdPatch, sanitizeModelIdMap } from "../../utils/helpAssistantModels.js";
import type * as McpServerServiceModule from "../../services/McpServerService.js";
import type {
  AssistantIdentities,
  SetAssistantIdentityRequest,
} from "../../../shared/types/displayIdentity.js";
import {
  readAssistantIdentities,
  writeAssistantIdentity,
} from "../../services/assistantIdentity.js";
import type {
  AssistantPresetChoices,
  SetAssistantPresetChoiceRequest,
} from "../../../shared/types/assistantPreset.js";
import {
  readAssistantPresetChoices,
  writeAssistantPresetChoice,
} from "../../services/assistantPresetChoices.js";
import { CHANNELS } from "../channels.js";
import { broadcastToRenderer } from "../utils.js";

type McpServerSingleton = typeof McpServerServiceModule.mcpServerService;

let cachedMcpServerService: McpServerSingleton | null = null;
async function getMcpServerService(): Promise<McpServerSingleton> {
  if (!cachedMcpServerService) {
    const mod = await import("../../services/McpServerService.js");
    cachedMcpServerService = mod.mcpServerService;
  }
  return cachedMcpServerService;
}

const CUSTOM_ARGS_MAX_LEN = 10000;
const CUSTOM_ARGS_REFUSED_MESSAGE =
  "Custom CLI args can't contain these characters: ; | & > < $( ${ ` \\";

const HELP_ASSISTANT_DEFAULTS: HelpAssistantSettings = {
  docSearch: true,
  daintreeControl: true,
  runbookSearch: true,
  tier: DEFAULT_HELP_ASSISTANT_TIER,
  bypassPermissions: false,
  auditRetention: 7,
  modelIds: {},
  customArgs: "",
  idleHibernateMinutes: 5,
  loadGlobalHooksAndServers: false,
  daintreeConfirmations: "inherit",
  daintreeConfirmationsExcept: [],
  acceptRemoteControl: true,
  coordinatorUsageLimit: "ask",
};

const HELP_ASSISTANT_KEYS = [
  "docSearch",
  "daintreeControl",
  "runbookSearch",
  "tier",
  "bypassPermissions",
  "auditRetention",
  "modelIds",
  "customArgs",
  "idleHibernateMinutes",
  "loadGlobalHooksAndServers",
  "daintreeConfirmations",
  "daintreeConfirmationsExcept",
  "acceptRemoteControl",
  "coordinatorUsageLimit",
] as const satisfies ReadonlyArray<keyof HelpAssistantSettings>;

const KNOWN_KEYS: ReadonlySet<string> = new Set(HELP_ASSISTANT_KEYS);

const settingsListeners = new Set<() => void>();

/** Hear every settings write, after it lands; for main-process readers that act on a change. */
export function onHelpAssistantSettingsChanged(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => {
    settingsListeners.delete(listener);
  };
}

function notifySettingsChanged(): void {
  for (const listener of [...settingsListeners]) {
    try {
      listener();
    } catch (err) {
      console.warn("[HelpAssistant] Settings listener failed:", err);
    }
  }
}

function isValidAuditRetention(value: unknown): value is HelpAssistantAuditRetention {
  return value === 0 || value === 7 || value === 30;
}

function isValidIdleHibernateMinutes(value: unknown): value is HelpAssistantIdleHibernateMinutes {
  return (
    value === 0 || value === 5 || value === 15 || value === 30 || value === 60 || value === 120
  );
}

function isValidCoordinatorUsageLimit(value: unknown): value is HelpAssistantCoordinatorUsageLimit {
  return value === "ask" || value === "hand-over";
}

function isValidHelpAssistantTier(value: unknown): value is HelpAssistantTier {
  return value === "core" || value === "full";
}

function sanitizeCustomArgs(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const collapsed = value.replace(/[\r\n]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
  if (hasShellMetachar(collapsed)) return undefined;
  return collapsed.slice(0, CUSTOM_ARGS_MAX_LEN);
}

function sanitizeStored(stored: unknown): Partial<HelpAssistantSettings> {
  if (!stored || typeof stored !== "object") return {};
  const out: Partial<HelpAssistantSettings> = {};
  const record = stored as Record<string, unknown>;
  if (typeof record.docSearch === "boolean") out.docSearch = record.docSearch;
  if (typeof record.daintreeControl === "boolean") out.daintreeControl = record.daintreeControl;
  if (typeof record.runbookSearch === "boolean") out.runbookSearch = record.runbookSearch;
  if (typeof record.loadGlobalHooksAndServers === "boolean") {
    out.loadGlobalHooksAndServers = record.loadGlobalHooksAndServers;
  }
  if (typeof record.acceptRemoteControl === "boolean") {
    out.acceptRemoteControl = record.acceptRemoteControl;
  }
  if (isValidCoordinatorUsageLimit(record.coordinatorUsageLimit)) {
    out.coordinatorUsageLimit = record.coordinatorUsageLimit;
  }
  // Read-time migration from the legacy `skipPermissions` boolean: if the
  // new fields aren't stored, derive them from the old boolean. New writes
  // never touch `skipPermissions`, so once a user has saved the new fields
  // the legacy fallback is dormant.
  // A tier stored before the core/full split is read onto the new pair.
  const storedTier = normalizeHelpAssistantTier(record.tier);
  if (storedTier) {
    out.tier = storedTier;
  } else if (typeof record.skipPermissions === "boolean") {
    out.tier = record.skipPermissions ? "full" : "core";
  }
  if (typeof record.bypassPermissions === "boolean") {
    out.bypassPermissions = record.bypassPermissions;
  } else if (typeof record.skipPermissions === "boolean") {
    out.bypassPermissions = record.skipPermissions;
  }
  if (isValidAuditRetention(record.auditRetention)) out.auditRetention = record.auditRetention;
  if (isValidDaintreeConfirmations(record.daintreeConfirmations)) {
    out.daintreeConfirmations = record.daintreeConfirmations;
  }
  if (Array.isArray(record.daintreeConfirmationsExcept)) {
    out.daintreeConfirmationsExcept = sanitizeDelegatedConfirmations(
      record.daintreeConfirmationsExcept
    );
  }
  if (isValidIdleHibernateMinutes(record.idleHibernateMinutes)) {
    out.idleHibernateMinutes = record.idleHibernateMinutes;
  }
  const sanitizedModelIds = sanitizeModelIdMap(record.modelIds);
  if (sanitizedModelIds !== undefined) out.modelIds = sanitizedModelIds;
  const sanitizedArgs = sanitizeCustomArgs(record.customArgs);
  if (sanitizedArgs !== undefined) out.customArgs = sanitizedArgs;
  return out;
}

export function getHelpAssistantSettings(): HelpAssistantSettings {
  const stored = store.get("helpAssistant");
  return { ...HELP_ASSISTANT_DEFAULTS, ...sanitizeStored(stored) };
}

// Safe "no live session" snapshot returned when the caller has no pinned help
// session — the renderer renders this as a quiet idle state, never a spinner.
const DISCONNECTED_LIVE_STATUS: HelpSessionLiveStatus = {
  connected: false,
  tier: DEFAULT_HELP_ASSISTANT_TIER,
  activeGrants: [],
};

// The session-store tier is an `McpTier` which also admits `"external"` for
// api-key/loopback sessions. Help-session bearers are never external, but
// narrow defensively so the IPC surface only ever exposes a HelpAssistantTier.
function narrowToHelpAssistantTier(tier: string): HelpAssistantTier {
  return isValidHelpAssistantTier(tier) ? tier : "core";
}

export const helpAssistantNamespace = defineIpcNamespace({
  name: "helpAssistant",
  ops: {
    getSettings: op(
      HELP_ASSISTANT_METHOD_CHANNELS.getSettings,
      async (): Promise<HelpAssistantSettings> => {
        return getHelpAssistantSettings();
      }
    ),
    setSettings: op(
      HELP_ASSISTANT_METHOD_CHANNELS.setSettings,
      async (patch: Partial<HelpAssistantSettings>): Promise<void> => {
        if (!patch || typeof patch !== "object") return;
        // A refused value is reported before anything in the patch is written:
        // resolving after skipping it read as a save the renderer couldn't tell apart.
        let sanitizedCustomArgs: string | undefined;
        if (typeof patch.customArgs === "string") {
          sanitizedCustomArgs = sanitizeCustomArgs(patch.customArgs);
          if (sanitizedCustomArgs === undefined) {
            throw new AppError({
              code: "VALIDATION",
              message: CUSTOM_ARGS_REFUSED_MESSAGE,
              userMessage: CUSTOM_ARGS_REFUSED_MESSAGE,
            });
          }
        }
        let daintreeControlTurnedOn = false;
        let auditRetentionWritten: HelpAssistantAuditRetention | null = null;
        const updates: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(patch)) {
          if (value === undefined) continue;
          if (!KNOWN_KEYS.has(field)) continue;
          if (field === "auditRetention" && !isValidAuditRetention(value)) continue;
          if (field === "idleHibernateMinutes" && !isValidIdleHibernateMinutes(value)) continue;
          if (field === "tier" && !isValidHelpAssistantTier(value)) continue;
          if (field === "coordinatorUsageLimit" && !isValidCoordinatorUsageLimit(value)) continue;
          if (field === "daintreeConfirmations" && !isValidDaintreeConfirmations(value)) continue;
          if (field === "daintreeConfirmationsExcept" && !Array.isArray(value)) continue;
          if (
            (field === "docSearch" ||
              field === "daintreeControl" ||
              field === "runbookSearch" ||
              field === "bypassPermissions" ||
              field === "loadGlobalHooksAndServers" ||
              field === "acceptRemoteControl") &&
            typeof value !== "boolean"
          ) {
            continue;
          }
          let storedValue: unknown = value;
          if (field === "customArgs") {
            if (sanitizedCustomArgs === undefined) continue;
            storedValue = sanitizedCustomArgs;
          }
          // Only ids that may be handed over are ever stored (#16752).
          if (field === "daintreeConfirmationsExcept") {
            storedValue = sanitizeDelegatedConfirmations(value);
          }
          if (field === "modelIds") {
            // Merged per agent against what's stored, never a whole-map
            // replace, so a stale renderer snapshot can't erase another
            // agent's choice. Written as one object under a fixed path so a
            // dotted agent ID stays a literal key.
            const current = sanitizeModelIdMap(store.get("helpAssistant")?.modelIds) ?? {};
            const next = applyModelIdPatch(current, value);
            if (next === undefined) continue;
            storedValue = next;
          }
          if (field === "daintreeControl" && value === true) {
            const previous = store.get("helpAssistant")?.daintreeControl ?? true;
            if (previous !== true) daintreeControlTurnedOn = true;
          }
          if (field === "auditRetention") {
            auditRetentionWritten = storedValue as HelpAssistantAuditRetention;
          }
          updates[field] = storedValue;
        }
        if (Object.keys(updates).length > 0) {
          // One write for the whole patch: a set per field rewrote and fsynced
          // all of config.json once per field. Merged into what's stored so
          // fields the settings UI never sends (identities, agentId) survive.
          store.set("helpAssistant", { ...store.get("helpAssistant"), ...updates });
          // A tick approved in a confirm dialog before this doesn't land (#16752).
          if ("daintreeConfirmations" in updates || "daintreeConfirmationsExcept" in updates) {
            noteAssistantConfirmationsEdited();
          }
          notifySettingsChanged();
        }

        // Apply the new retention window to the assistant audit rings
        // immediately so a shortened (or "Off"→on) setting takes effect now,
        // not only on the next periodic-cleanup tick. Fire-and-forget with a
        // logged catch — pruning failures must not block the settings write;
        // the periodic sweep retries on its own cadence. Mirrors the
        // daintreeControl auto-couple below.
        if (auditRetentionWritten !== null) {
          const days = auditRetentionWritten;
          void getMcpServerService()
            .then((svc) => svc.pruneAuditByRetention(days))
            .catch((err) => {
              console.warn("[HelpAssistant] auditRetention prune failed:", err);
            });
        }

        // Auto-couple: turning on Daintree control implies the in-process MCP
        // server must be running, since the assistant talks to Daintree
        // exclusively through that server. Without this, the contradictory
        // shipped defaults (`daintreeControl: true`, `mcpServer.enabled: false`)
        // would silently launch the assistant with no daintree MCP wired —
        // exactly the failure mode this auto-coupling was added to prevent.
        // Failures are logged but do not block the settings write; the renderer
        // observes the failure via the runtime-state push and surfaces it
        // through the dock pip and the Settings tab's status panel.
        if (daintreeControlTurnedOn) {
          try {
            const svc = await getMcpServerService();
            if (!svc.isEnabled()) {
              await svc.setEnabled(true);
            }
          } catch (err) {
            console.warn(
              "[HelpAssistant] Auto-enable of MCP server after daintreeControl=on failed:",
              err
            );
          }
        }
      }
    ),
    getLiveSessionStatus: opValidated(
      HELP_ASSISTANT_METHOD_CHANNELS.getLiveSessionStatus,
      z.object({ sessionId: z.string().min(1) }),
      async (
        ctx: IpcContext,
        { sessionId }: { sessionId: string }
      ): Promise<HelpSessionLiveStatus> => {
        const svc = await getMcpServerService();
        const live = svc.getHelpSessionLiveStatus(sessionId, ctx.webContentsId);
        if (!live) return DISCONNECTED_LIVE_STATUS;
        return {
          connected: true,
          tier: narrowToHelpAssistantTier(live.tier),
          activeGrants: live.activeGrants,
        };
      },
      { withContext: true }
    ),
    getIdentities: op(
      HELP_ASSISTANT_METHOD_CHANNELS.getIdentities,
      async (): Promise<AssistantIdentities> => readAssistantIdentities()
    ),
    setIdentity: op(
      HELP_ASSISTANT_METHOD_CHANNELS.setIdentity,
      async (request: SetAssistantIdentityRequest): Promise<AssistantIdentities> => {
        const identities = writeAssistantIdentity(request);
        // Every view names the assistant, and only the one that saved knows it changed.
        broadcastToRenderer(CHANNELS.HELP_ASSISTANT_IDENTITIES_CHANGED, identities);
        return identities;
      }
    ),
    getPresetChoices: op(
      HELP_ASSISTANT_METHOD_CHANNELS.getPresetChoices,
      async (): Promise<AssistantPresetChoices> => readAssistantPresetChoices()
    ),
    setPresetChoice: op(
      HELP_ASSISTANT_METHOD_CHANNELS.setPresetChoice,
      async (request: SetAssistantPresetChoiceRequest): Promise<AssistantPresetChoices> =>
        writeAssistantPresetChoice(request)
    ),
  },
});

export function registerHelpAssistantHandlers(): () => void {
  return helpAssistantNamespace.register();
}
