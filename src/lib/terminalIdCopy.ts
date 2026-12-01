import { copyWithToast } from "@/lib/copyWithToast";

/** Enough of an id to tell two panels apart at a glance, never to address one. */
export function terminalIdTail(terminalId: string): string {
  return terminalId.slice(-6);
}

/**
 * Copies a panel's MCP `terminalId` raw (#18308), so it pastes straight into a
 * conversation or a tool argument.
 */
export function copyTerminalId(terminalId: string): void {
  copyWithToast("Terminal ID", terminalId);
}
