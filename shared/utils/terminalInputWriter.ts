import type { TerminalInputWriter } from "../types/terminalInputWriter.js";

const SOURCES: ReadonlySet<string> = new Set<TerminalInputWriter["source"]>([
  "person",
  "assistant",
  "plugin",
  "daintree",
]);

const MAX_PRINCIPAL_LENGTH = 256;

/** Whether a sender of this kind has a name to give: a person and Daintree itself never do. */
export function isNamedInputSource(source: unknown): boolean {
  return source === "assistant" || source === "plugin";
}

export const PERSON_WRITER: TerminalInputWriter = Object.freeze({
  source: "person",
});
export const PERSON_BROADCAST_WRITER: TerminalInputWriter = Object.freeze({
  source: "person",
  broadcast: true,
});
export const DAINTREE_WRITER: TerminalInputWriter = Object.freeze({
  source: "daintree",
});

/**
 * The writer a message carried, with only the fields it may hold. Anything
 * malformed names nobody, so it is reported as unknown rather than as a person.
 */
export function terminalInputWriterOf(value: unknown): TerminalInputWriter | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { source, principal, broadcast } = value as Record<string, unknown>;
  if (typeof source !== "string" || !SOURCES.has(source)) return undefined;
  if (
    principal !== undefined &&
    (typeof principal !== "string" ||
      principal.length === 0 ||
      principal.length > MAX_PRINCIPAL_LENGTH)
  ) {
    return undefined;
  }
  return {
    source: source as TerminalInputWriter["source"],
    ...(principal !== undefined && isNamedInputSource(source) ? { principal } : {}),
    ...(broadcast === true ? { broadcast: true as const } : {}),
  };
}
