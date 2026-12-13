import type { PluginProjectAgentRun, PluginProjectAgentsSnapshot } from "../types/plugin.js";
import type { AgentState } from "../types/agent.js";

/** The answer when no read could be taken, and after the plugin is gone. */
export const UNAVAILABLE_PLUGIN_PROJECT_AGENTS_SNAPSHOT: PluginProjectAgentsSnapshot =
  Object.freeze({
    coverage: "unavailable" as const,
    agents: Object.freeze([]) as readonly [],
  });

export type PluginProjectAgentRunFields = {
  terminalId?: unknown;
  worktreeId?: unknown;
  agentId?: unknown;
  observedState?: unknown;
  launchedByThisPlugin?: unknown;
};

/**
 * Build one frozen run by explicit assignment, never a spread: a terminal
 * record also carries its cwd, titles, launch flags and session ids, none of
 * which `agent:read` exposes here. Null for a row with no usable id.
 */
export function buildPluginProjectAgentRun(
  fields: PluginProjectAgentRunFields
): PluginProjectAgentRun | null {
  if (typeof fields.terminalId !== "string" || fields.terminalId.length === 0) return null;
  const run: {
    terminalId: string;
    worktreeId?: string;
    agentId?: string;
    observedState?: AgentState;
    launchedByThisPlugin: boolean;
  } = {
    terminalId: fields.terminalId,
    launchedByThisPlugin: fields.launchedByThisPlugin === true,
  };
  if (typeof fields.worktreeId === "string") run.worktreeId = fields.worktreeId;
  if (typeof fields.agentId === "string") run.agentId = fields.agentId;
  if (typeof fields.observedState === "string") {
    run.observedState = fields.observedState as AgentState;
  }
  return Object.freeze(run);
}

/** Freeze an answer whose rows were already built. */
export function freezePluginProjectAgentsSnapshot(
  coverage: "complete" | "partial",
  agents: PluginProjectAgentRun[]
): PluginProjectAgentsSnapshot {
  return Object.freeze({
    coverage,
    agents: Object.freeze(agents) as readonly PluginProjectAgentRun[],
  });
}

/**
 * Rebuild and freeze an answer that crossed a structured clone (worker IPC
 * drops frozenness) or came from a test seed. A malformed answer reads as
 * unavailable, and one with a row that can't be rebuilt is never complete:
 * a dropped row must not leave the rest looking like everything.
 */
export function normalizePluginProjectAgentsSnapshot(value: unknown): PluginProjectAgentsSnapshot {
  if (typeof value !== "object" || value === null) {
    return UNAVAILABLE_PLUGIN_PROJECT_AGENTS_SNAPSHOT;
  }
  const raw = value as { coverage?: unknown; agents?: unknown };
  if (raw.coverage !== "complete" && raw.coverage !== "partial") {
    return UNAVAILABLE_PLUGIN_PROJECT_AGENTS_SNAPSHOT;
  }
  if (!Array.isArray(raw.agents)) return UNAVAILABLE_PLUGIN_PROJECT_AGENTS_SNAPSHOT;
  let coverage: "complete" | "partial" = raw.coverage;
  const agents: PluginProjectAgentRun[] = [];
  for (const entry of raw.agents as unknown[]) {
    const run =
      typeof entry === "object" && entry !== null
        ? buildPluginProjectAgentRun(entry as PluginProjectAgentRunFields)
        : null;
    if (run === null) {
      coverage = "partial";
      continue;
    }
    agents.push(run);
  }
  return freezePluginProjectAgentsSnapshot(coverage, agents);
}
