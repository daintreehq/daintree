import type { WebContents } from "electron";
import type { WorkspaceHostProcess } from "../WorkspaceHostProcess.js";
import type { CopyTreeProgress } from "../../../shared/types/ipc.js";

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

/** Sends to every live view of the project; returns how many sends went through. */
export function sendToEntryWindows(
  entry: ProcessEntry,
  channel: string,
  ...args: unknown[]
): number {
  let delivered = 0;
  for (const [wcId, wc] of entry.directPortViews) {
    if (wc.isDestroyed()) {
      entry.directPortViews.delete(wcId);
      continue;
    }
    try {
      wc.send(channel, ...args);
      delivered += 1;
    } catch {
      // Silently ignore send failures during window initialization/disposal.
    }
  }
  return delivered;
}
