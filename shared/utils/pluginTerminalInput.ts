import type {
  PluginTerminalInputEvent,
  PluginTerminalInputKind,
  PluginTerminalInputSource,
} from "../types/plugin.js";
import { isNamedInputSource } from "./terminalInputWriter.js";

/** Host-resolved context the value itself does not carry. */
export interface PluginTerminalInputContext {
  terminalId: string;
  /** Owning workspace of the terminal; `null` when it has none. */
  workspaceId: string | null;
  /**
   * Whether the plugin may also read agent state (`agent:read`), which an
   * Enter on a dialog reports (#18538). Absent, the event never carries it.
   */
  readsAgentState?: boolean;
}

const KINDS: ReadonlySet<string> = new Set<PluginTerminalInputKind>(["keys", "paste", "submit"]);

const SOURCES: ReadonlySet<string> = new Set<PluginTerminalInputSource>([
  "person",
  "assistant",
  "plugin",
  "daintree",
  "unknown",
]);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

function project(fields: {
  terminalId: unknown;
  workspaceId: unknown;
  kind: unknown;
  source: unknown;
  principal: unknown;
  broadcast: unknown;
  dialogBeforeWrite: unknown;
  timestamp: unknown;
}): PluginTerminalInputEvent | null {
  const {
    terminalId,
    workspaceId,
    kind,
    source,
    principal,
    broadcast,
    dialogBeforeWrite,
    timestamp,
  } = fields;
  if (!isNonEmptyString(terminalId)) return null;
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null;
  // A sender nobody recognises is unknown, never a person, and has no name to give.
  const known = typeof source === "string" && SOURCES.has(source) && source !== "unknown";
  return Object.freeze({
    terminalId,
    ...(isNonEmptyString(workspaceId) ? { workspaceId } : {}),
    kind: kind as PluginTerminalInputKind,
    source: known ? (source as PluginTerminalInputSource) : "unknown",
    ...(isNamedInputSource(source) && isNonEmptyString(principal) ? { principal } : {}),
    ...(known && broadcast === true ? { broadcast: true as const } : {}),
    // Only ever a reading that keys went to a dialog: anything else is unknown.
    ...(kind === "submit" && dialogBeforeWrite === true
      ? { dialogBeforeWrite: true as const }
      : {}),
    timestamp,
  });
}

/**
 * The frozen event a plugin hears for one write a terminal took, from what the
 * pty host reported (#18528): each field named, never a spread, so nothing the
 * allowlist doesn't list can ride along. `null` when it isn't well formed.
 */
export function pluginTerminalInputEventOf(
  input: unknown,
  context: PluginTerminalInputContext
): PluginTerminalInputEvent | null {
  if (!input || typeof input !== "object") return null;
  const { kind, writer, dialogBeforeWrite, at } = input as Record<string, unknown>;
  const sender = (writer && typeof writer === "object" ? writer : {}) as Record<string, unknown>;
  return project({
    terminalId: context.terminalId,
    workspaceId: context.workspaceId,
    kind,
    source: sender.source,
    principal: sender.principal,
    broadcast: sender.broadcast,
    dialogBeforeWrite: context.readsAgentState === true ? dialogBeforeWrite : undefined,
    timestamp: at,
  });
}

/** The same event rebuilt on the far side of a worker port, or from a test's literal. */
export function toPluginTerminalInputEvent(value: unknown): PluginTerminalInputEvent | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  return project({
    terminalId: raw.terminalId,
    workspaceId: raw.workspaceId,
    kind: raw.kind,
    source: raw.source,
    principal: raw.principal,
    broadcast: raw.broadcast,
    dialogBeforeWrite: raw.dialogBeforeWrite,
    timestamp: raw.timestamp,
  });
}
