import type { WorktreeWatchExclusions } from "@shared/types";

/**
 * Which visible paths a worktree's recursive watcher cannot report, so a pane
 * polls them instead of waiting for a tick that never comes (#18350). Paths are
 * worktree-relative with `/` separators; `""` is the worktree root.
 */

function isWithin(relativePath: string, dir: string): boolean {
  return relativePath === dir || relativePath.startsWith(`${dir}/`);
}

function parentOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash === -1 ? "" : relativePath.slice(0, slash);
}

/** Whether a write at `relativePath` raises no worktree tick. */
export function isWatchExcluded(
  relativePath: string,
  exclusions: WorktreeWatchExclusions | undefined
): boolean {
  if (!exclusions || relativePath === "") return false;
  return exclusions.dirs.some((dir) => isWithin(relativePath, dir));
}

/**
 * Whether a directory's own listing can change unheard: it lies inside an
 * exclusion, or it holds one directly. The excluded directory's own entry is
 * silenced with its contents, so the listing that shows its row cannot hear it
 * being created, deleted or replaced either.
 */
export function isListingWatchExcluded(
  relativeDir: string,
  exclusions: WorktreeWatchExclusions | undefined
): boolean {
  if (!exclusions) return false;
  return (
    isWatchExcluded(relativeDir, exclusions) ||
    exclusions.dirs.some((dir) => parentOf(dir) === relativeDir)
  );
}

export function sameWatchExclusions(
  a: WorktreeWatchExclusions | undefined,
  b: WorktreeWatchExclusions | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.dirs.length !== b.dirs.length) return false;
  return a.dirs.every((dir, index) => dir === b.dirs[index]);
}
