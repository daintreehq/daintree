import type { WorktreeWatchExclusions } from "../../shared/types/workspace-host.js";
import { listDirectoriesHoldingTrackedPaths, listIgnoredDirectories } from "./gitCheckIgnore.js";
import { parcelExclusionSlots, resolveParcelWatcherExclusions } from "./parcelWatcherBackend.js";

/**
 * The single regex entry the recursive worktree watcher gets: `.git` at any
 * depth, tested against the path relative to the watch root with `/`
 * separators. It covers both a linked worktree's `.git` pointer file and a
 * `.git` directory's contents, which the dedicated `fs.watch` handles observe
 * instead. Everything else the watcher leaves out comes from git (#18350): a
 * name list hid tracked `build/` directories and negated exceptions alike.
 * Flagless, because the native matcher receives only the source and the
 * Windows adapter rejects flags.
 */
export const WORKTREE_IGNORE_PATTERN = /(?:^|\/)\.git(?:\/|$)/;

/**
 * Tie-break for OS-level exclusions among directories at the same depth: the
 * names that churn hardest under package managers and builds first. `.git`
 * qualifies because the dedicated `fs.watch` handles, not this stream, observe
 * git state.
 */
const EXCLUSION_NAME_PRIORITY: readonly string[] = [
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "target",
  "coverage",
  ".turbo",
  ".venv",
  "out",
];

/** One discovery spawn on a busy repo; past it the watcher arms without exclusions. */
const DISCOVERY_TIMEOUT_MS = 5_000;
/**
 * `git status` also prints every untracked and individually ignored file, so
 * this has to hold a repo's whole ignored-file list for its directories to be
 * found at all (about 160k records). Past it the watcher arms with none.
 */
const DISCOVERY_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const TRACKED_VETO_MAX_STDOUT_BYTES = 256 * 1024;
/**
 * Only the best-ranked candidates are checked against the index and offered a
 * slot. Bounds the veto's argument list; Linux, the widest backend, has 64.
 */
const VETO_CANDIDATE_LIMIT = 128;
/**
 * Printable ASCII only. A non-ASCII name can differ from its index spelling by
 * a case or normal-form fold git's `icase` pathspec doesn't make, so the veto
 * could miss a tracked file under it; such a directory just stays delivered.
 */
const EXCLUDABLE_NAME = /^[\x20-\x7e]+$/;

/** Directories remembered as busy per worktree, kept ahead of the cold ranking. */
const MAX_HOT_DIRECTORIES = 8;
const MAX_HOT_WORKTREES = 256;

/**
 * Directories that earned an OS-level exclusion by churn, newest first, per
 * worktree. Module state so a watcher rotation keeps what the last one learnt.
 */
const hotDirectoriesByWorktree = new Map<string, string[]>();

/** What the recursive worktree watcher keeps out of its stream. */
export interface WorktreeIgnorePlan {
  /** Watch-root-relative directories passed to Parcel as literal exclusions. */
  readonly excludedDirs: readonly string[];
  /**
   * Ignored directories still delivered to this process: past the platform's
   * cap, or on a platform without literal exclusions. Their churn is what
   * earns a slot.
   */
  readonly promotableDirs: readonly string[];
}

export const EMPTY_IGNORE_PLAN: WorktreeIgnorePlan = Object.freeze({
  excludedDirs: Object.freeze([]) as readonly string[],
  promotableDirs: Object.freeze([]) as readonly string[],
});

/** Whether `relativePath` is `dir` or lies beneath it. */
export function isWithinDirectory(relativePath: string, dir: string): boolean {
  return relativePath === dir || relativePath.startsWith(`${dir}/`);
}

/**
 * Order candidates for the platform's exclusion slots, busiest first. Churn
 * can only be measured for directories still delivered, so the cold order is a
 * proxy: directories remembered as busy, then shallower before deeper (a
 * tool's output root sits near the top), then the names package managers and
 * builds churn hardest, then by name for a stable answer.
 */
export function rankExclusionCandidates(
  candidates: readonly string[],
  hot: readonly string[] = []
): string[] {
  const hotRank = new Map(hot.map((dir, index) => [dir, index]));
  const nameRank = (dir: string): number => {
    const index = EXCLUSION_NAME_PRIORITY.indexOf(dir.slice(dir.lastIndexOf("/") + 1));
    return index === -1 ? EXCLUSION_NAME_PRIORITY.length : index;
  };
  const depth = (dir: string): number => dir.split("/").length;
  return [...new Set(candidates)].sort((a, b) => {
    const hotA = hotRank.get(a) ?? Number.POSITIVE_INFINITY;
    const hotB = hotRank.get(b) ?? Number.POSITIVE_INFINITY;
    if (hotA !== hotB) return hotA - hotB;
    const byDepth = depth(a) - depth(b);
    if (byDepth !== 0) return byDepth;
    const byName = nameRank(a) - nameRank(b);
    if (byName !== 0) return byName;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

export function getHotDirectories(worktreePath: string): readonly string[] {
  return hotDirectoriesByWorktree.get(worktreePath) ?? [];
}

/**
 * Whether a busy directory may take a slot in `plan`. Never by displacing one
 * that earned its slot the same way: an excluded directory can't be measured
 * again, so two equally busy ones would swap places on every rediscovery.
 */
export function hasFreeHotSlot(worktreePath: string, plan: WorktreeIgnorePlan): boolean {
  const excludedHot = getHotDirectories(worktreePath).filter((dir) =>
    plan.excludedDirs.includes(dir)
  );
  // Bounded by what history can hold too: past that, a newcomer would evict a
  // remembered directory, which would then fall back into the stream.
  return excludedHot.length < Math.min(parcelExclusionSlots(), MAX_HOT_DIRECTORIES);
}

/** Remember `dir` as busy in `worktreePath`, ahead of anything learnt earlier. */
export function promoteHotDirectory(worktreePath: string, dir: string): void {
  const previous = hotDirectoriesByWorktree.get(worktreePath) ?? [];
  hotDirectoriesByWorktree.delete(worktreePath);
  hotDirectoriesByWorktree.set(
    worktreePath,
    [dir, ...previous.filter((entry) => entry !== dir)].slice(0, MAX_HOT_DIRECTORIES)
  );
  for (const oldest of hotDirectoriesByWorktree.keys()) {
    if (hotDirectoriesByWorktree.size <= MAX_HOT_WORKTREES) break;
    hotDirectoriesByWorktree.delete(oldest);
  }
}

/** Test-only: forget every worktree's busy directories. */
export function resetHotDirectoriesForTests(): void {
  hotDirectoriesByWorktree.clear();
}

/**
 * Directories git ignores as a whole, best-ranked first. Any failure answers
 * "none": watching too much costs events, never correctness.
 */
async function discoverIgnoredDirectories(
  worktreePath: string,
  signal: AbortSignal
): Promise<string[]> {
  try {
    const discovered = await listIgnoredDirectories(worktreePath, {
      signal,
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      maxStdoutBytes: DISCOVERY_MAX_STDOUT_BYTES,
    });
    return discovered.filter((dir) => EXCLUDABLE_NAME.test(dir));
  } catch {
    return [];
  }
}

/**
 * Decide which directories the recursive watcher on `watchRoot` (the worktree,
 * or its canonical path on macOS) keeps out of its stream, from the repo's own
 * ignore rules.
 *
 * Only whole directories are ever excluded, and never one holding a tracked
 * path. An ignored file such as `.env`, and a negated exception such as
 * `!.env.example`, keep reaching the flush, which classifies them per burst.
 */
export async function resolveWorktreeIgnorePlan(
  worktreePath: string,
  watchRoot: string,
  signal: AbortSignal
): Promise<WorktreeIgnorePlan> {
  // Windows applies no literal exclusions, so there is nothing to discover.
  if (parcelExclusionSlots() === 0) return EMPTY_IGNORE_PLAN;
  const hot = getHotDirectories(worktreePath);
  const ranked = rankExclusionCandidates(
    await discoverIgnoredDirectories(worktreePath, signal),
    hot
  );
  const head = ranked.slice(0, VETO_CANDIDATE_LIMIT);
  let safe: string[] = [];
  let delivered: string[] = [];
  if (head.length > 0) {
    try {
      const holdingTracked = await listDirectoriesHoldingTrackedPaths(worktreePath, head, {
        signal,
        timeoutMs: DISCOVERY_TIMEOUT_MS,
        maxStdoutBytes: TRACKED_VETO_MAX_STDOUT_BYTES,
      });
      safe = head.filter((dir) => !holdingTracked.has(dir));
      // Past the head nothing was checked; promotion moves one into it.
      delivered = [...safe, ...ranked.slice(VETO_CANDIDATE_LIMIT)];
    } catch {
      // An unchecked directory may hold a tracked file: offer none.
    }
  }
  const excludedDirs = await resolveParcelWatcherExclusions(
    watchRoot,
    rankExclusionCandidates([".git", ...safe], hot)
  );
  const promotableDirs = delivered.filter(
    (dir) => !excludedDirs.some((excluded) => isWithinDirectory(dir, excluded))
  );
  return { excludedDirs, promotableDirs };
}

export function sameExclusions(a: WorktreeIgnorePlan, b: WorktreeIgnorePlan): boolean {
  return (
    a.excludedDirs.length === b.excludedDirs.length &&
    a.excludedDirs.every((dir, index) => dir === b.excludedDirs[index])
  );
}

/**
 * Whether moving from `previous` to `next` starts watching something that was
 * hidden. Whatever changed there while hidden was never reported.
 */
export function ignorePlanExpandsCoverage(
  previous: WorktreeIgnorePlan,
  next: WorktreeIgnorePlan
): boolean {
  return previous.excludedDirs.some(
    (dir) => !next.excludedDirs.some((kept) => isWithinDirectory(dir, kept))
  );
}

/** What the renderer needs to know it must poll instead of waiting for a tick. */
export function toWatchExclusions(plan: WorktreeIgnorePlan): WorktreeWatchExclusions {
  return { dirs: plan.excludedDirs.filter((dir) => dir !== ".git") };
}
