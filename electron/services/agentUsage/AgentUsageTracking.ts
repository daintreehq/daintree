// eager-import-allow: reads this machine's switch and sidebar clears via store.get synchronously, so a follow and the check that admits it, and a clear and the snapshot it changes, share one turn
import { store } from "../../store.js";
import { CHANNELS } from "../../ipc/channels.js";
import { broadcastToRenderer } from "../../ipc/utils.js";
import { peekAgentUsageWatch } from "./AgentUsageWatch.js";
import type {
  AgentUsageReading,
  AgentUsageSidebarClears,
  AgentUsageTrackingSnapshot,
} from "../../../shared/types/ipc/agentUsage.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("main:agentUsage");

type Listener = (enabled: boolean) => void;

let revision = 0;
const listeners = new Set<Listener>();

/**
 * Whether this machine tracks its agents' usage (#17981). Off, no window drawn
 * here shows Usage, nothing here watches usage, and no host is asked to; a
 * host's own switch off keeps it from reading usage for any Shell.
 */
export function isAgentUsageTrackingEnabled(): boolean {
  return store.get("agentUsageTrackingEnabled") !== false;
}

export function readAgentUsageTracking(): AgentUsageTrackingSnapshot {
  return { enabled: isAgentUsageTrackingEnabled(), revision };
}

/** Told after the switch changed, before any view hears of it. */
export function onAgentUsageTrackingChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setAgentUsageTracking(enabled: boolean): AgentUsageTrackingSnapshot {
  if (typeof enabled !== "boolean") throw new Error("Invalid enabled value");
  if (isAgentUsageTrackingEnabled() === enabled) return readAgentUsageTracking();
  store.set("agentUsageTrackingEnabled", enabled);
  revision += 1;
  const snapshot = { enabled, revision };
  if (!enabled) peekAgentUsageWatch()?.trackingTurnedOff();
  for (const listener of [...listeners]) {
    try {
      listener(enabled);
    } catch (error) {
      logger.warn("An agent usage tracking listener threw", { error });
    }
  }
  broadcastToRenderer(CHANNELS.AGENT_USAGE_TRACKING_CHANGED, snapshot);
  return snapshot;
}

const USAGE_AGENT_IDS: ReadonlySet<string> = new Set<AgentUsageReading["agentId"]>([
  "codex",
  "claude",
  "antigravity",
]);

/** The sidebar's clears on this device (#18425), less anything malformed. */
export function readAgentUsageSidebarClears(): AgentUsageSidebarClears {
  const stored: unknown = store.get("agentUsageSidebarClears");
  const out: AgentUsageSidebarClears = {};
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return out;
  for (const [hostId, agents] of Object.entries(stored)) {
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) continue;
    const kept: Partial<Record<AgentUsageReading["agentId"], number>> = {};
    for (const [agentId, through] of Object.entries(agents)) {
      if (!USAGE_AGENT_IDS.has(agentId)) continue;
      if (typeof through !== "number" || !Number.isFinite(through)) continue;
      kept[agentId as AgentUsageReading["agentId"]] = through;
    }
    if (Object.keys(kept).length > 0) out[hostId] = kept;
  }
  return out;
}

export function writeAgentUsageSidebarClears(clears: AgentUsageSidebarClears): void {
  store.set("agentUsageSidebarClears", clears as Record<string, Record<string, number>>);
}

export function _resetAgentUsageTrackingForTests(): void {
  revision = 0;
  listeners.clear();
}
