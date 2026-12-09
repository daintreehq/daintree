import type { DaintreeEventMap } from "../../services/events.js";
import type { AgentWaitingPayload } from "./linkMethods.js";

/** What this machine's pty client says of a terminal, read with no screen. */
export interface WaitingTerminalFacts {
  getTerminalProjectId(id: string): string | null;
  getTerminalLaunchAttribution(id: string): { worktreeId?: string } | null;
  getLiveGeneration(id: string): number | null;
}

/**
 * An agent's transition into waiting, or a change of its reason while it
 * already waited, as observations only (#16188); null for any other
 * transition. Both generations are kept: the PTY launch the agent directory
 * names, and the agent run inside it that `terminal.getStatus` answers.
 */
export function agentWaitingOf(
  payload: DaintreeEventMap["agent:state-changed"],
  facts: WaitingTerminalFacts | null | undefined
): AgentWaitingPayload | null {
  if (payload.state !== "waiting") return null;
  const terminalId = payload.terminalId;
  if (!terminalId) return null;
  return {
    ...seenOf(payload, facts, terminalId),
    waitingReason: payload.waitingReason ?? null,
    ...(payload.waitingReason === "approval" && payload.approvalKind !== undefined
      ? { approvalKind: payload.approvalKind }
      : {}),
    refined: payload.previousState === "waiting",
  };
}

/** An agent's turn that ended at `idle` or `completed` rather than at a wait (#18343). */
export interface AgentTurnEnd extends AgentWaitingPayload {
  stoppedAs: "idle" | "completed";
}

/**
 * An agent leaving `working` for `idle` or `completed`, as observations only
 * (#18343); null for any other transition, and for one made while Daintree
 * was ending its terminal, which is the terminal going away.
 */
export function agentTurnEndOf(
  payload: DaintreeEventMap["agent:state-changed"],
  facts: WaitingTerminalFacts | null | undefined
): AgentTurnEnd | null {
  if (payload.state !== "idle" && payload.state !== "completed") return null;
  if (payload.previousState !== "working" || payload.terminalClosing === true) return null;
  const terminalId = payload.terminalId;
  if (!terminalId) return null;
  return {
    ...seenOf(payload, facts, terminalId),
    waitingReason: null,
    refined: false,
    stoppedAs: payload.state,
  };
}

function seenOf(
  payload: DaintreeEventMap["agent:state-changed"],
  facts: WaitingTerminalFacts | null | undefined,
  terminalId: string
): Pick<
  AgentWaitingPayload,
  "terminalId" | "projectId" | "worktreeId" | "incarnation" | "agentIncarnation" | "seenAt"
> {
  return {
    terminalId,
    projectId: facts?.getTerminalProjectId(terminalId) ?? null,
    worktreeId:
      payload.worktreeId || facts?.getTerminalLaunchAttribution(terminalId)?.worktreeId || null,
    incarnation: facts?.getLiveGeneration(terminalId) ?? null,
    agentIncarnation:
      typeof payload.agentIncarnation === "number" ? payload.agentIncarnation : null,
    seenAt: payload.timestamp,
  };
}

/**
 * One agent's wait as this Shell heard it. `event`: the host's own report, or
 * this machine's. `attention`: the person's attention notice from a host too
 * old to send that, which names no reason, run or time.
 */
export interface AgentWaitingHeard extends Omit<AgentWaitingPayload, "seenAt"> {
  source: "event" | "attention";
  seenAt: number | null;
  /** A wait its host said a lane there held, and handed back when none took it (#18343). */
  handedBack?: true;
}

export type AgentWaitingListener = (hostId: string, heard: AgentWaitingHeard) => void;
