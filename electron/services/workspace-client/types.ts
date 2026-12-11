import type { WebContents } from "electron";
import type { WorkspaceHostProcess } from "../WorkspaceHostProcess.js";
import type { CopyTreeProgress } from "../../../shared/types/ipc.js";
import type { MainProcessToastPayload } from "../../../shared/types/ipc/maps.js";
import { CHANNELS } from "../../ipc/channels.js";
import { isMainAppRoute } from "../../../shared/utils/trustedRenderer.js";
import { getWindowRegistry } from "../../window/windowRef.js";

export type CopyTreeProgressCallback = (progress: CopyTreeProgress) => void;

export interface ProcessEntry {
  host: WorkspaceHostProcess;
  refCount: number;
  initPromise: Promise<void>;
  currentReadyPromise: Promise<void>;
  cleanupTimeout: NodeJS.Timeout | null;
  windowIds: Set<number>;
  projectPath: string;
  /**
   * Immutable project id (`resolveProjectIdForPath`), resolved once at entry
   * construction. Sent on every `load-project` and used for id-keyed broadcasts
   * so a relocated project's events aren't dropped by a stale path hash (#11282).
   */
  projectId: string;
  directPortViews: Map<number, WebContents>;
  /**
   * Set while the current host is down: restarting after a crash, or given up
   * on. Cleared once a replacement has loaded the project again. A remote view
   * that attaches meanwhile reads it, since it missed the announcement.
   */
  hostDown?: WorkspaceHostDownState;
  /**
   * The current host has the project loaded. A host accepts worktree ports as
   * soon as its process is up, before `load-project` finishes, so a view told
   * the host is back before this would refetch an empty list.
   */
  loaded?: boolean;
}

export type WorkspaceHostDownState = "recovering" | "fatal";

/**
 * A project's workspace host went down or came back, for views the local
 * `WORKTREE_HOST_DISCONNECTED` broadcast cannot reach (a remote view's port
 * lives under a negative broker handle, never in `directPortViews`).
 */
export interface ProjectHostStateEvent {
  projectPath: string;
  projectId: string;
  state: WorkspaceHostDownState | "ready";
}

export const PROJECT_HOST_STATE_EVENT = "project-host-state";

export function sendToEntryWindows(entry: ProcessEntry, channel: string, ...args: unknown[]): void {
  for (const [wcId, wc] of entry.directPortViews) {
    if (wc.isDestroyed()) {
      entry.directPortViews.delete(wcId);
      continue;
    }
    try {
      wc.send(channel, ...args);
    } catch {
      // Silently ignore send failures during window initialization/disposal.
    }
  }
}

/**
 * Whether the view shows the entry's project, as far as its window's view
 * manager knows. Views join an entry by window, and a window's mapping moves
 * to a new project only once that project's host is ready, so during a switch
 * an entry can hold another project's view (#18440).
 */
function viewShowsProject(projectIds: readonly string[], wc: WebContents): boolean {
  if (projectIds.length === 0) return true;
  const viewProjectId = getWindowRegistry()
    ?.getByWebContentsId(wc.id)
    ?.services?.projectViewManager?.getProjectIdForWebContents(wc.id);
  return !viewProjectId || projectIds.includes(viewProjectId);
}

/**
 * Sends a toast to the project's live views and returns how many took it. A
 * view whose App hasn't subscribed yet still gets it: the preload holds toasts
 * until the first listener. A caller that counts the toast as shown only on a
 * nonzero return can show it again once a view attaches (#18440).
 */
export function sendToastToEntryWindows(
  entry: ProcessEntry,
  payload: MainProcessToastPayload,
  projectIds: readonly string[] = [entry.projectId]
): number {
  let delivered = 0;
  for (const [wcId, wc] of entry.directPortViews) {
    if (wc.isDestroyed()) {
      entry.directPortViews.delete(wcId);
      continue;
    }
    // A dead renderer or the crash-recovery page would drop it; the app
    // document that replaces either attaches afresh.
    if (wc.isCrashed() || !isMainAppRoute(wc.getURL())) continue;
    if (!viewShowsProject(projectIds, wc)) continue;
    try {
      wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
      delivered += 1;
    } catch {
      // Torn down mid-send; the other views still get it.
    }
  }
  return delivered;
}
