import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import type { TerminalCreationHolder } from "../../../shared/types/terminalStatus.js";
import { LOCAL_HOST_ID } from "../../../shared/types/remoteHosts.js";
import { assistantPrincipalOf, conversationOf } from "./resourceOwnership.js";

/** Where main finds this machine's Assistant lanes: `HelpSessionService` in production. */
export interface AssistantLaneLookup {
  laneOfConversation(
    conversationOwnershipId: string
  ): { projectId: string; slot: number; previous: boolean } | null;
  getSessionLane(helpSessionId: string): { projectId: string; slot: number } | null;
  /** Whether the lane pointers this launch loaded could resume the conversation: what a restore admits. */
  resumableAtBoot(conversationOwnershipId: string): boolean;
}

const NONE: TerminalCreationHolder = { kind: "none" };

/** A status row's "not found" error, as every producer spells it; a partial read's error names a found pane. */
function isNotFound(error: unknown): boolean {
  return typeof error === "string" && error.startsWith("Terminal not found");
}

function laneHolder(
  lane: { projectId: string; slot: number },
  previous: boolean
): TerminalCreationHolder {
  const base: TerminalCreationHolder = isGlobalAssistantId(lane.projectId)
    ? { kind: "global", slot: lane.slot }
    : { kind: "assistant", projectId: lane.projectId, slot: lane.slot };
  return previous ? { ...base, previous: true } : base;
}

/**
 * Whose Assistant a creation record's holder is (#18407), read from the owner
 * key main minted for it: a conversation, by the lane that keeps it; a live
 * Assistant's own principal, by the lane it runs in; another machine's
 * assistant, by nothing more than that. Anything else (a pane's bearer, an
 * api-key session, a conversation no lane keeps) is no Assistant's.
 */
export function creationHolderOf(
  holder: string | undefined,
  lanes: AssistantLaneLookup | undefined
): TerminalCreationHolder {
  if (holder === undefined) return NONE;
  const conversation = conversationOf(holder);
  if (conversation !== null) {
    if (conversation.kind === "relay" && conversation.senderId !== LOCAL_HOST_ID) {
      return { kind: "remote" };
    }
    const lane = lanes?.laneOfConversation(conversation.conversationId) ?? null;
    return lane === null ? NONE : laneHolder(lane, lane.previous);
  }
  const principal = assistantPrincipalOf(holder);
  if (principal === null) return NONE;
  if (principal.kind === "relay" && principal.senderId !== LOCAL_HOST_ID) {
    return { kind: "remote" };
  }
  const lane = lanes?.getSessionLane(principal.helpSessionId) ?? null;
  return lane === null ? NONE : laneHolder(lane, false);
}

/**
 * A `terminal.list` or `terminal.getStatus` answer with each row's
 * `creationHeldBy` (#18407). Rows are matched by `id` on a listing and by
 * `terminalId` on a status read; a status row for a terminal that wasn't
 * found names no pane, and stays as it was. The answer itself when nothing is
 * added.
 */
export function withCreationHolders(
  result: Record<string, unknown>,
  idKey: "id" | "terminalId",
  holderOf: (terminalId: string) => TerminalCreationHolder
): Record<string, unknown> {
  const terminals = result.terminals;
  if (!Array.isArray(terminals)) return result;
  let added = false;
  const rows = terminals.map((row: unknown) => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return row;
    const entry = row as Record<string, unknown>;
    const id = entry[idKey];
    if (typeof id !== "string" || isNotFound(entry.error)) return row;
    added = true;
    return { ...entry, creationHeldBy: holderOf(id) };
  });
  return added ? { ...result, terminals: rows } : result;
}
