import { getAgentConfig } from "../../../shared/config/agentRegistry.js";
import type { TerminalInfo, TerminalPublicState } from "./types.js";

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

/**
 * True when a view's xterm drops display modes this agent sets that the host
 * mirror keeps: the alternate screen or mouse reporting
 * (`TerminalParserHandler`). A repaint from the mirror would then not be the
 * screen the view shows, so such an agent's cached views keep receiving its
 * output. Built-in config only, as the renderer reads it; launch affinity counts
 * as well as detection, so the renderer's later promotion is covered too.
 */
export function rendererBlocksDisplayModes(
  t: Pick<TerminalPublicState, "detectedAgentId" | "launchAgentId">
): boolean {
  const agentId = t.detectedAgentId ?? t.launchAgentId;
  if (agentId === undefined) return false;
  const capabilities = getAgentConfig(agentId)?.capabilities;
  return capabilities?.blockAltScreen === true || capabilities?.blockMouseReporting === true;
}

/**
 * True when a repaint from the host mirror may not be the screen this
 * terminal's views show: its agent's views drop display modes now, or did for
 * an agent detected earlier in this PTY, whose screen and modes outlive it.
 */
export function mirrorMayDifferFromViews(
  t: Pick<TerminalInfo, "detectedAgentId" | "launchAgentId" | "everBlockedDisplayModes">
): boolean {
  return t.everBlockedDisplayModes === true || rendererBlocksDisplayModes(t);
}
