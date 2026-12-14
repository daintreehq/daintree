import { logInfo } from "@/utils/logger";
import { getRecentViewSwitch } from "@/utils/switchTrace";
import type { ManagedTerminal } from "./types";

/** How soon after a switch a person's Redraw counts as repairing the switch. */
export const REDRAW_AFTER_SWITCH_WINDOW_MS = 10_000;

/**
 * Log a person's Redraw that follows a worktree switch or project reveal
 * closely, so the local log shows whether panes still come back garbled after
 * a switch and which kind. Geometry and identity only, never pane contents.
 */
export function logRedrawAfterSwitch(
  terminalId: string,
  readManaged: () => ManagedTerminal | null
): void {
  // A diagnostic must never cost the person their Redraw.
  try {
    const recent = getRecentViewSwitch(REDRAW_AFTER_SWITCH_WINDOW_MS);
    if (!recent) return;
    const managed = readManaged();
    logInfo("[terminal.redraw] Redraw soon after a view switch", {
      terminalId,
      switchKind: recent.kind,
      msSinceSwitch: recent.msSinceSwitch,
      isAltBuffer: managed?.isAltBuffer ?? null,
      agentId: managed?.runtimeAgentId ?? managed?.launchAgentId ?? null,
      cols: managed?.terminal.cols ?? null,
      rows: managed?.terminal.rows ?? null,
    });
  } catch {
    // Nothing to report: the log line is all this would have produced.
  }
}
