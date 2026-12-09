import { logWarn } from "@/utils/logger";

// Module state is per project view: each view runs its own renderer context.
let pendingPortRefresh: (() => void) | null = null;

/**
 * Re-issue a refresh the port wasn't there to take. Re-attaching only re-reads
 * cached snapshots, so without this a refresh asked for while the port was
 * missing would never run. Repeated misses coalesce into one pending refresh.
 */
export function refreshWhenPortReady(): void {
  if (pendingPortRefresh !== null) return;
  let fired = false;
  const unsubscribe = window.electron.worktreePort.onReady(() => {
    if (fired) return;
    fired = true;
    pendingPortRefresh = null;
    // Deferred: preload is iterating its ready callbacks when this runs, and
    // removing one mid-loop would skip the next listener. It also covers
    // onReady calling back synchronously, before `unsubscribe` is assigned.
    queueMicrotask(() => unsubscribe());
    window.electron.worktreePort.request("refresh").catch((error: unknown) => {
      logWarn("Deferred worktree refresh failed", { error });
    });
  });
  if (!fired) pendingPortRefresh = unsubscribe;
}
