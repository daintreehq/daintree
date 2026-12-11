/**
 * The one availability rule for `worktree.openFileBrowserPanel` dispatched
 * without an explicit worktree: the palette gate, the toolbar button, the
 * overflow rows and both `+` launchers all ask this, so none of them can offer
 * the action while another refuses it (#18436). Kept free of stores so the
 * eagerly loaded action definitions can import it without pulling in the
 * lazily loaded run bodies.
 */

/** The refusals `resolveFileBrowserTarget` throws, matched by the UI's refusal toast. */
export const FILE_BROWSER_NO_FOLDER_ERROR = "No folder to browse";
export const FILE_BROWSER_WORKTREE_NOT_FOUND_PREFIX = "Worktree not found: ";

export const FILE_BROWSER_WORKTREE_DELETED_REASON = "Worktree deleted";
export const FILE_BROWSER_WORKTREES_LOADING_REASON = "Loading worktrees…";

/** What the action targets with no explicit id: focus first, then the active worktree. */
export function fileBrowserContextWorktreeId(
  focusedWorktreeId: string | null | undefined,
  activeWorktreeId: string | null | undefined
): string | undefined {
  return focusedWorktreeId ?? activeWorktreeId ?? undefined;
}

/** The view's worktree list hasn't arrived yet, as opposed to a stopped service (#18436). */
export function isWorktreeListPending(view: {
  isInitialized: boolean;
  isLoading?: boolean;
}): boolean {
  return !view.isInitialized && view.isLoading !== false;
}

/**
 * Why the targeted worktree can't be browsed, or `undefined` when it can (or
 * when nothing is targeted, which browses the workspace root instead).
 *
 * An id the view's live map doesn't hold is never a cue to browse another
 * folder. Before the list first arrives, a restored selection is pending
 * rather than deleted, and saying "deleted" then would name the wrong cause.
 */
export function fileBrowserTargetUnavailableReason(
  targetWorktreeId: string | null | undefined,
  view: {
    worktrees: ReadonlyMap<string, unknown>;
    isInitialized: boolean;
    isLoading?: boolean;
  } | null
): string | undefined {
  if (targetWorktreeId === null || targetWorktreeId === undefined) return undefined;
  if (view === null) return FILE_BROWSER_WORKTREES_LOADING_REASON;
  if (view.worktrees.has(targetWorktreeId)) return undefined;
  return isWorktreeListPending(view)
    ? FILE_BROWSER_WORKTREES_LOADING_REASON
    : FILE_BROWSER_WORKTREE_DELETED_REASON;
}
