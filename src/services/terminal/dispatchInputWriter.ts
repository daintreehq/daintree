import type { ActionDispatchOptions } from "@shared/types/actions";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import { PERSON_WRITER } from "@shared/utils/terminalInputWriter";

/**
 * Who sent what an action writes to a terminal (#18528), from how it was
 * dispatched. A caller that names no source names nobody: only a surface that
 * says a person used it is reported as one.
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
      return PERSON_WRITER;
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
