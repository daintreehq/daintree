import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { useWorktreeStoreOptional } from "@/hooks/useWorktreeStore";
import {
  FILE_BROWSER_WORKTREES_LOADING_REASON,
  fileBrowserContextWorktreeId,
  fileBrowserTargetUnavailableReason,
} from "@/lib/fileBrowserTarget";

/**
 * Reactive form of {@link fileBrowserTargetUnavailableReason}: why the worktree
 * Browse files would open with no explicit id can't be browsed, or `undefined`.
 * Selects a string, not the Map, so git-status ticks in other worktrees don't
 * re-render the toolbar and the launchers.
 */
export function useFileBrowserTargetReason(): string | undefined {
  const targetWorktreeId = useWorktreeSelectionStore((s) =>
    fileBrowserContextWorktreeId(s.focusedWorktreeId, s.activeWorktreeId)
  );
  return useWorktreeStoreOptional(
    (s) => fileBrowserTargetUnavailableReason(targetWorktreeId, s),
    // No view store mounted: the action can't resolve a named worktree either.
    targetWorktreeId === undefined ? undefined : FILE_BROWSER_WORKTREES_LOADING_REASON
  );
}
