/**
 * Agents whose CLI is being replaced right now (#18599). Every PTY spawn reads
 * this: a launch in the middle of an update would start a half-written install,
 * and would be one the update's own check for running panes never saw.
 */
const held = new Map<string, Array<() => void>>();

/** Refuses launches of `agentId` until the returned release is called. */
export function holdAgentLaunches(agentId: string): () => void {
  const waiting: Array<() => void> = [];
  held.set(agentId, waiting);
  return () => {
    if (held.get(agentId) !== waiting) return;
    held.delete(agentId);
    for (const resume of waiting) resume();
  };
}

export function isAgentLaunchHeld(agentId: string | null | undefined): boolean {
  return typeof agentId === "string" && held.has(agentId);
}

/**
 * Keeps a launch that can't be refused, one a restarted PTY host replays, until
 * the hold is released. False when nothing holds the agent, so it can go now.
 */
export function deferWhileAgentHeld(
  agentId: string | null | undefined,
  resume: () => void
): boolean {
  const waiting = typeof agentId === "string" ? held.get(agentId) : undefined;
  if (!waiting) return false;
  waiting.push(resume);
  return true;
}

/** Terminals opened to run an agent's CLI that aren't launched as the agent. */
const cliTerminals = new Map<string, string>();

/** Counts a plain terminal as running `agentId` for as long as it is open. */
export function noteAgentCliTerminal(terminalId: string, agentId: string): void {
  cliTerminals.set(terminalId, agentId);
}

export function forgetAgentCliTerminal(terminalId: string): void {
  cliTerminals.delete(terminalId);
}

export function agentOfCliTerminal(terminalId: string): string | undefined {
  return cliTerminals.get(terminalId);
}
