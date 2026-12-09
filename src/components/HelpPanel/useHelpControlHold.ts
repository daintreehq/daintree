import { useSyncExternalStore } from "react";
import { subscribeTerminalInputGate } from "@/services/terminal/inputGate";
import { helpControlHold, type HelpControlHold } from "@/controllers/helpDriveLease";

/** Why this window can't change the assistant's sessions right now, live (#18396). */
export function useHelpControlHold(workspaceId: string | null | undefined): HelpControlHold | null {
  return useSyncExternalStore(
    subscribeTerminalInputGate,
    () => helpControlHold(workspaceId),
    () => null
  );
}
