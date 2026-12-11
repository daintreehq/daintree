import type { WorktreeSnapshot } from "@shared/types";
import { getNormalizedWorktreeList } from "@/hooks/useWorktrees";

// Main first, else the head of the list as `useWorktrees` orders it. The sort
// only runs for a Map without a main worktree.
export function pickFallbackWorktreeId(worktrees: Map<string, WorktreeSnapshot>): string | null {
  for (const worktree of worktrees.values()) {
    if (worktree.isMainWorktree) return worktree.id;
  }
  return getNormalizedWorktreeList(worktrees)[0]?.id ?? null;
}
