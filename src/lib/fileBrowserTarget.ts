/**
 * Kept free of stores so the eagerly loaded action definitions can import it
 * without pulling in the lazily loaded run bodies.
 */

/** The refusals `resolveFileBrowserTarget` throws, matched by the UI's refusal toast. */
export const FILE_BROWSER_NO_FOLDER_ERROR = "No folder to browse";
export const FILE_BROWSER_WORKTREE_NOT_FOUND_PREFIX = "Worktree not found: ";

/** The view's worktree list hasn't arrived yet, as opposed to a stopped service. */
export function isWorktreeListPending(view: {
  isInitialized: boolean;
  isLoading?: boolean;
}): boolean {
  return !view.isInitialized && view.isLoading !== false;
}

export type AmbientWorktreeTarget =
  | { kind: "none" }
  | { kind: "live"; worktreeId: string; redirectedFrom?: string }
  | { kind: "pending"; worktreeId: string }
  | { kind: "gone"; worktreeId: string };

/**
 * The worktree a launch that names none opens in: the focused one, else the
 * active one, while it still exists. When the selection is a worktree that's
 * gone (a deleted one whose row is still selected for its leftover terminals),
 * the launch goes to `fallback()`'s live worktree instead of a folder that no
 * longer exists (#18436). Before the list first arrives a missing id is
 * pending, not gone, so nothing is redirected on a guess.
 */
export function resolveAmbientWorktree(
  focusedWorktreeId: string | null | undefined,
  activeWorktreeId: string | null | undefined,
  view: {
    worktrees: ReadonlyMap<string, unknown>;
    isInitialized: boolean;
    isLoading?: boolean;
  } | null,
  fallback: () => string | null
): AmbientWorktreeTarget {
  const requested = focusedWorktreeId ?? activeWorktreeId ?? undefined;
  if (requested === undefined) return { kind: "none" };
  if (view === null) return { kind: "pending", worktreeId: requested };
  for (const id of [focusedWorktreeId, activeWorktreeId]) {
    if (id && view.worktrees.has(id)) return { kind: "live", worktreeId: id };
  }
  if (isWorktreeListPending(view)) return { kind: "pending", worktreeId: requested };
  const fallbackId = fallback();
  return fallbackId === null
    ? { kind: "gone", worktreeId: requested }
    : { kind: "live", worktreeId: fallbackId, redirectedFrom: requested };
}
