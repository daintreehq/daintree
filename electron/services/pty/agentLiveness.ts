import type { TerminalPublicState } from "./types.js";

/**
 * True when an agent is observed in this PTY. Detection wins, and durable
 * launch affinity keeps a cold-launched or restored agent counted until an
 * explicit exit signal arrives.
 */
export function isTerminalAgentLive(
  t: Pick<TerminalPublicState, "detectedAgentId" | "agentState" | "isExited" | "launchAgentId">
): boolean {
  if (t.detectedAgentId !== undefined) return true;
  if (t.agentState === "exited" || t.isExited) return false;
  return t.launchAgentId !== undefined;
}
