import type { BuiltInPanelKind } from "../config/panelKindRegistry.js";
import type {
  PluginFocusedPanel,
  PluginFocusedPanelKind,
  PluginFocusedPanelObservation,
} from "../types/plugin.js";

/** Nothing that is a panel has focus, or Daintree is not the foreground window. */
export const NO_FOCUSED_PANEL: PluginFocusedPanel = Object.freeze({
  kind: null,
  agent: false,
  worktreeId: null,
});

// A typed record rather than the registry's array: importing the registry as a
// value drags its theme graph into main and the worker. The key type keeps it
// exhaustive.
const BUILT_IN_KINDS: Record<BuiltInPanelKind, true> = {
  terminal: true,
  browser: true,
  "dev-preview": true,
  review: true,
  file: true,
  "file-browser": true,
  diff: true,
};
const BUILT_IN_KIND_SET: ReadonlySet<string> = new Set(Object.keys(BUILT_IN_KINDS));

/** The kinds the host can still report: every {@link PluginFocusedPanelKind} but the retired `"portal"`. */
export type ReportedPluginFocusedPanelKind = Exclude<PluginFocusedPanelKind, "portal">;

/**
 * Collapse any panel kind to what a plugin may see: a built-in kind as-is,
 * and every other string to `"plugin"`. A plugin kind is `{manifestId}.{kindId}`
 * or `project:{projectId}/…`, so passing it through would name another plugin
 * and the project. The retired `"portal"` reads as no kind: nothing here
 * reports it any more, but a remote Shell on an older build can still relay
 * one, and it was never a plugin's panel.
 */
export function toPluginFocusedPanelKind(kind: unknown): ReportedPluginFocusedPanelKind | null {
  if (typeof kind !== "string" || kind.length === 0 || kind === "portal") return null;
  if (BUILT_IN_KIND_SET.has(kind)) return kind as ReportedPluginFocusedPanelKind;
  return "plugin";
}

/**
 * Build a frozen {@link PluginFocusedPanel} from an untrusted value (a renderer
 * report, or a payload rebuilt by the worker port's structured clone) by
 * explicit assignment, never a spread, so no extra field survives.
 */
export function toPluginFocusedPanel(value: unknown): PluginFocusedPanel {
  if (!value || typeof value !== "object") return NO_FOCUSED_PANEL;
  const raw = value as { kind?: unknown; agent?: unknown; worktreeId?: unknown };
  const focusKind = toPluginFocusedPanelKind(raw.kind);
  if (focusKind === null) return NO_FOCUSED_PANEL;
  return Object.freeze({
    kind: focusKind,
    // Agent-ness is a terminal state, so no other kind can carry it.
    agent: focusKind === "terminal" && raw.agent === true,
    worktreeId:
      typeof raw.worktreeId === "string" && raw.worktreeId.length > 0 ? raw.worktreeId : null,
  });
}

export function pluginFocusedPanelEquals(a: PluginFocusedPanel, b: PluginFocusedPanel): boolean {
  return a.kind === b.kind && a.agent === b.agent && a.worktreeId === b.worktreeId;
}

/**
 * Build a frozen {@link PluginFocusedPanelObservation} from an untrusted value
 * (the worker port's structured clone). Anything unreadable is an initial
 * delivery with no observed time: the reading that claims the least.
 */
export function toPluginFocusedPanelObservation(value: unknown): PluginFocusedPanelObservation {
  const raw = (value && typeof value === "object" ? value : {}) as {
    initial?: unknown;
    observedAt?: unknown;
  };
  const observedAt = raw.observedAt;
  if (typeof raw.initial !== "boolean") return Object.freeze({ initial: true, observedAt: null });
  return Object.freeze({
    initial: raw.initial,
    observedAt: Number.isSafeInteger(observedAt) ? (observedAt as number) : null,
  });
}
