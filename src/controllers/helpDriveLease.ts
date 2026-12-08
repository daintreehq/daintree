import { getLeaseInputBlock } from "@/services/terminal/inputGate";
import { clientErrorCode } from "@/utils/clientAppError";
import { logWarn } from "@/utils/logger";

/**
 * Another device has control of this workspace, so the host refuses every
 * assistant start, restart, stop and discard from this window (#18396). Read
 * from the input gate, the same lease the panes refuse typing on, so a click
 * is turned away before anything is torn down.
 */
export function isHelpWorkspaceDrivenElsewhere(workspaceId: string | null | undefined): boolean {
  if (!workspaceId) return false;
  const block = getLeaseInputBlock();
  return block?.kind === "driven-elsewhere" && block.projectId === workspaceId;
}

/** The host refused a write because another device took control while it travelled. */
export function isDrivenElsewhereRefusal(error: unknown): boolean {
  return clientErrorCode(error) === "DRIVEN_ELSEWHERE";
}

/**
 * A refusal for control that moved mid-flight is no failure to report: the
 * panel already says who has control and offers it back. Anything else still
 * rejects for the caller's own handling.
 */
export function quietDrivenElsewhere<T>(request: Promise<T>, what: string): Promise<T | undefined> {
  return request.catch((error: unknown) => {
    if (!isDrivenElsewhereRefusal(error)) throw error;
    logWarn(`[HelpSession] ${what} refused: another device has control of the project`);
    return undefined;
  });
}
