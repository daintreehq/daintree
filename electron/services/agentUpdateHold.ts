/**
 * Agents whose CLI is being replaced right now (#18599). Every PTY spawn reads
 * this: a launch in the middle of an update would start a half-written install,
 * and would be one the update's own check for running panes never saw.
 */
const held = new Set<string>();

/** Refuses launches of `agentId` until the returned release is called. */
export function holdAgentLaunches(agentId: string): () => void {
  held.add(agentId);
  return () => {
    held.delete(agentId);
  };
}

export function isAgentLaunchHeld(agentId: string | null | undefined): boolean {
  return typeof agentId === "string" && held.has(agentId);
}
