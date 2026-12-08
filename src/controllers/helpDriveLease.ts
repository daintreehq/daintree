import { getLeaseInputBlock } from "@/services/terminal/inputGate";
import { getViewWorkspaceId } from "@/store/viewWorkspaceId";
import { clientErrorCode, isClientAppError } from "@/utils/clientAppError";
import { logWarn } from "@/utils/logger";
import { notify } from "@/lib/notify";

/**
 * Why this window can't change the workspace's assistant sessions (#18396):
 * another device has control of it, or a remote view is still waiting for the
 * host to say who has. Either way the host refuses every assistant start,
 * restart, stop and discard from here. Read from the input gate, the same lease
 * the panes refuse typing on, so a click is turned away before anything is
 * torn down.
 */
export type HelpControlHold = "driven-elsewhere" | "unknown";

export function helpControlHold(workspaceId: string | null | undefined): HelpControlHold | null {
  if (!workspaceId) return null;
  const block = getLeaseInputBlock();
  if (block?.kind === "driven-elsewhere") {
    return block.projectId === workspaceId ? "driven-elsewhere" : null;
  }
  // Only a remote view is ever unknown, and only about the project it was opened for.
  if (block?.kind === "lease-unknown") {
    return workspaceId === getViewWorkspaceId() ? "unknown" : null;
  }
  return null;
}

export function isHelpControlHeld(workspaceId: string | null | undefined): boolean {
  return helpControlHold(workspaceId) !== null;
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

/**
 * For a session change asked for away from the panel, where its banner may not
 * be in view: who has control, and the offer to take it. A refusal that beat
 * the lease event here names the holder in the host's own words.
 */
export function notifyHelpControlHeld(workspaceId: string, title: string, refusal?: unknown): void {
  const block = getLeaseInputBlock();
  const hostWords = isClientAppError(refusal) ? refusal.userMessage : undefined;
  const message =
    block?.kind === "driven-elsewhere"
      ? `${block.driverIsHostScreen ? `${block.driverName}'s own screen` : block.driverName} has control of this project. Take control to change its assistant sessions here.`
      : hostWords;
  if (message === undefined) {
    notify({
      type: "warning",
      title,
      message: "This window is waiting for the host to say who has control of this project.",
      context: { eventKind: "uiFeedback" },
    });
    return;
  }
  notify({
    type: "warning",
    title,
    message,
    context: { eventKind: "uiFeedback" },
    action: {
      label: "Take control",
      onClick: () =>
        void import("@/components/Recovery/takeControl").then(({ takeControl }) =>
          takeControl(workspaceId)
        ),
    },
  });
}
