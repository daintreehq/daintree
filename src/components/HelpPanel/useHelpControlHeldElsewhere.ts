import { useSyncExternalStore } from "react";
import { subscribeTerminalInputGate } from "@/services/terminal/inputGate";
import { isHelpWorkspaceDrivenElsewhere } from "@/controllers/helpDriveLease";

/** Whether another device has control of the assistant's workspace, live (#18396). */
export function useHelpControlHeldElsewhere(workspaceId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeTerminalInputGate,
    () => isHelpWorkspaceDrivenElsewhere(workspaceId),
    () => false
  );
}
