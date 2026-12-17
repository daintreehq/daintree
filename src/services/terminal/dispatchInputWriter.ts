import type { ActionDispatchOptions } from "@shared/types/actions";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import { PERSON_WRITER } from "@shared/utils/terminalInputWriter";

/** Whether a key press that script made, not a person, is being handled right now. */
function isScriptedKeyPress(): boolean {
  const event = typeof window === "undefined" ? undefined : window.event;
  return event?.type === "keydown" && !event.isTrusted;
}

/**
 * Who sent what an action writes to a terminal (#18528), from how it was
 * dispatched. A caller that names no source names nobody: only a surface that
 * says a person used it is reported as one, and not for a key press script
 * made. Asked as the dispatch starts, while its event is still the current one.
 */
export function dispatchInputWriter(
  options: ActionDispatchOptions | undefined
): TerminalInputWriter | undefined {
  switch (options?.source) {
    case "agent":
      return {
        source: "assistant",
        ...(options.inputPrincipal !== undefined ? { principal: options.inputPrincipal } : {}),
      };
    case "plugin":
      return {
        source: "plugin",
        ...(options.callerPluginId !== undefined ? { principal: options.callerPluginId } : {}),
      };
    case "user":
    case "keybinding":
    case "menu":
    case "context-menu":
      return isScriptedKeyPress() ? undefined : PERSON_WRITER;
    default:
      return undefined;
  }
}

/** The same sender, for input that goes to a whole fleet at once. */
export function asBroadcast(
  writer: TerminalInputWriter | undefined
): TerminalInputWriter | undefined {
  return writer === undefined ? undefined : { ...writer, broadcast: true };
}
