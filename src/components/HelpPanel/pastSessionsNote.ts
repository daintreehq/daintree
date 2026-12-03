import { useState } from "react";
import { getAgentConfig } from "@/config/agents";
import { HELP_PAST_SESSION_AGENT_IDS, type HelpPastSession } from "@shared/types/ipc/help";

/** Whether "Resume a past session…" can bring this agent's conversations back. */
export function isListedAssistantAgent(
  agentId: string | null | undefined
): agentId is HelpPastSession["agentId"] {
  return (HELP_PAST_SESSION_AGENT_IDS as readonly (string | null | undefined)[]).includes(agentId);
}

/**
 * A confirm body for ending a lane's run (#14979). Ending one clears only the
 * lane's resume pointer: the transcript stays in the agent's own store, which
 * "Resume a past session…" reads for Claude, Codex and Antigravity. Any other agent's
 * conversation has nowhere in the app to come back from, so its body says only
 * what ends.
 */
export function withPastSessionsNote(consequence: string, agentId: string | null | undefined) {
  return isListedAssistantAgent(agentId)
    ? `${consequence}. The current conversation stays in past sessions.`
    : consequence;
}

/** What closing a lane would cost, frozen when the close was asked for. */
export interface PendingCloseCost {
  /** The lane's agent is mid-turn. */
  working: boolean;
  agentId: string | null;
  /** A tab restored for a captured conversation: there is no agent to stop. */
  dormant: boolean;
  /** The last tab, whose close also slides the panel away. */
  sole: boolean;
}

/**
 * The close confirm's body (#15385). Only a conversation the app has no way to
 * bring back asks, so the body says that is why, after what the close ends.
 */
export function closeSessionDescription({ working, agentId, dormant, sole }: PendingCloseCost) {
  const agentName = agentId ? (getAgentConfig(agentId)?.name ?? agentId) : "The agent";
  const ends = working
    ? `${agentName} is working. Closing stops its current turn and closes this session.`
    : dormant
      ? "This session closes."
      : `${agentName} stops and this session closes.`;
  return `${ends} You can't resume this conversation in Daintree.${sole ? " The assistant panel closes too." : ""}`;
}

/**
 * Keeps a dialog's body as it was last shown while open. Confirming or cancelling
 * clears the pending lane (and a stop clears its agent) before the fade ends, so
 * the body must not change under the exit.
 */
export function useLatchedWhileOpen(open: boolean, body: string) {
  const [shown, setShown] = useState(body);
  if (open && body !== shown) setShown(body);
  return open ? body : shown;
}

/** `withPastSessionsNote` for a dialog that stays rendered through its exit. */
export function usePastSessionsNote(
  open: boolean,
  consequence: string,
  agentId: string | null | undefined
) {
  return useLatchedWhileOpen(open, withPastSessionsNote(consequence, agentId));
}
