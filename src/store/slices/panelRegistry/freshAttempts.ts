import type { FreshSessionLaunch } from "@shared/types";
import type { PanelInstance } from "@shared/types/panel";
import { isPtyPanel } from "@shared/types/panel";

/** A relaunch into a new conversation whose process hasn't been seen to start. */
export interface FreshAttempt {
  restartKey: number;
  /** The id it was assigned, which names nothing if it never starts. */
  sessionId: string | undefined;
  /** The user asked for a new conversation, so a retry is for one too. */
  startNew: boolean;
}

/**
 * Per pane, because main can refuse a spawn after its call has answered
 * (#18552): by then the restart is over, and only the retry can act on it.
 */
const attempts = new Map<string, FreshAttempt>();

export function noteFreshAttempt(
  panel: PanelInstance | undefined,
  fresh: FreshSessionLaunch | undefined,
  startNew: boolean
): void {
  if (!panel || !isPtyPanel(panel)) return;
  if (!fresh) {
    attempts.delete(panel.id);
    return;
  }
  attempts.set(panel.id, {
    restartKey: panel.restartKey ?? 0,
    sessionId: fresh.sessionId,
    startNew,
  });
}

/** The process started, so its id is a real conversation's from here on. */
export function forgetFreshAttempt(id: string): void {
  attempts.delete(id);
}

/** The attempt `panel` last made, while the pane still shows that it failed. */
export function failedFreshAttempt(panel: PanelInstance): FreshAttempt | undefined {
  if (!isPtyPanel(panel) || !launchFailed(panel)) return undefined;
  const attempt = attempts.get(panel.id);
  return attempt?.restartKey === (panel.restartKey ?? 0) ? attempt : undefined;
}

export function launchFailed(panel: PanelInstance): boolean {
  return (
    isPtyPanel(panel) &&
    (panel.restartError !== undefined ||
      panel.spawnError !== undefined ||
      panel.spawnStatus === "failed")
  );
}
