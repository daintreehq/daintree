import { app, BrowserWindow } from "electron";
import { CHANNELS } from "../ipc/channels.js";
import type { PowerPolicySnapshot } from "../../shared/types/powerPolicy.js";
import { getPowerPolicy, subscribePowerPolicy } from "./powerPolicy.js";
import { getAppWebContents } from "./webContentsRegistry.js";
import type { WindowRegistry } from "./WindowRegistry.js";

/** Shorter than this is a glance elsewhere, not an absence. */
const MIN_ABSENCE_MS = 3000;

/** How often a return that landed mid-switch checks whether the switch has settled. */
const SWITCH_SETTLE_POLL_MS = 100;

function isPresent(policy: PowerPolicySnapshot): boolean {
  return policy.anyWindowFocused && !policy.screenLocked;
}

/**
 * Tells one view that the user is back in Daintree, and since when they were
 * gone, for its re-entry summary.
 *
 * Main keeps the absence because a view can't: a project switch blurs one view
 * and focuses the next, which from inside either looks like the user leaving
 * and returning (#18583). Each absence is sent once, to the view on screen in
 * the window the user came back to. Absences never overlap, so a row dated in
 * one isn't reported for another; the hook covers a row filed late.
 */
export function setupAppReturn(
  windowRegistry: Pick<WindowRegistry, "all" | "getByWindowId">
): () => void {
  let awaySince: number | null = null;
  let returnedAt = 0;
  // A finished absence no view has been told about yet. A later one replaces it.
  let untold: { awaySince: number; returnedAt: number } | null = null;
  let pending: NodeJS.Timeout | null = null;

  const deliver = (): void => {
    pending = null;
    // A focus that was gone again by now was no return: the absence it
    // interrupted keeps its start.
    if (!isPresent(getPowerPolicy())) return;
    const win = BrowserWindow.getFocusedWindow();
    if (!win || win.isDestroyed()) return;
    if (awaySince !== null) {
      if (returnedAt - awaySince >= MIN_ABSENCE_MS) untold = { awaySince, returnedAt };
      awaySince = null;
    }
    if (untold === null) return;
    const ctx = windowRegistry.getByWindowId(win.id);
    if (!ctx) {
      // Canopy, or a window with no project, has nowhere to show a summary, so
      // it waits for a project window. With none open there is none to return to.
      if (windowRegistry.all().length === 0) untold = null;
      return;
    }
    // Mid-switch the outgoing view covers the incoming one, which may yet fail
    // and roll back: whichever is left on screen is the one to tell.
    if (ctx.services.projectViewManager?.isSwitchBridged()) {
      pending = setTimeout(deliver, SWITCH_SETTLE_POLL_MS);
      return;
    }
    const payload = untold;
    untold = null;
    const wc = getAppWebContents(win);
    if (wc.isDestroyed()) return;
    try {
      wc.send(CHANNELS.EVENTS_PUSH, { name: "app:returned", payload });
    } catch {
      // The view went away under the send; its rows are still in the inbox.
    }
  };

  // Next turn, because the focus event can come before getFocusedWindow() and
  // the policy agree with it.
  const schedule = (): void => {
    if (awaySince === null && untold === null) return;
    pending ??= setTimeout(deliver, 0);
  };

  const unsubscribe = subscribePowerPolicy((next, previous, observedAt) => {
    if (!isPresent(next)) {
      // The earliest of them: a blur is confirmed late, so a lock right after it
      // is heard first.
      awaySince = Math.min(awaySince ?? observedAt, observedAt);
      return;
    }
    if (isPresent(previous)) return;
    returnedAt = observedAt;
    schedule();
  });
  app.on("browser-window-focus", schedule);

  return () => {
    unsubscribe();
    app.removeListener("browser-window-focus", schedule);
    if (pending) clearTimeout(pending);
    pending = null;
  };
}
