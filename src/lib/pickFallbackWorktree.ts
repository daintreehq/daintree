import type { WorktreeSnapshot } from "@shared/types";
import { compareWorktreeNames } from "@/lib/worktreeFilters";
import { isValidPastTimestamp } from "@/utils/timestamps";

/**
 * Main first, else the worktree `useWorktrees` lists first: most recent
 * activity, then name. One pass with the list's own comparator rather than the
 * hook's sorted list, so the action bodies that call this don't load the hook
 * module and its view-store context.
 */
export function pickFallbackWorktreeId(worktrees: Map<string, WorktreeSnapshot>): string | null {
  const now = Date.now();
  const activity = (w: WorktreeSnapshot) =>
    isValidPastTimestamp(w.lastActivityTimestamp, now) ? (w.lastActivityTimestamp ?? 0) : 0;
  let best: WorktreeSnapshot | null = null;
  for (const worktree of worktrees.values()) {
    if (worktree.isMainWorktree) return worktree.id;
    if (
      best === null ||
      activity(worktree) > activity(best) ||
      (activity(worktree) === activity(best) && compareWorktreeNames(worktree.name, best.name) < 0)
    ) {
      best = worktree;
    }
  }
  return best?.id ?? null;
}
