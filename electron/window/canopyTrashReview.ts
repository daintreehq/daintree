import type {
  CanopyTrashReviewRequest,
  CanopyTrashReviewRun,
} from "../../shared/types/ipc/canopy.js";

/**
 * How long a review the Canopy window hasn't taken waits for it: long enough
 * for a window opened for it to load, short enough that one which never came
 * up doesn't surface minutes later.
 */
export const CANOPY_TRASH_REVIEW_TTL_MS = 60_000;

interface Pending {
  request: CanopyTrashReviewRequest;
  offeredAt: number;
}

let pending: Pending | null = null;
let lastId = 0;

/**
 * Hold a review for the Canopy window to take (#18494), replacing any it hasn't
 * taken yet: the Assistant's newer set is the one it means. Runs named twice
 * are kept once.
 */
export function holdCanopyTrashReview(
  runs: readonly CanopyTrashReviewRun[],
  now: number = Date.now()
): CanopyTrashReviewRequest {
  const seen = new Set<string>();
  const unique = runs.filter((run) => {
    const key = `${run.workspaceId}\u0000${run.runId}\u0000${run.spawnedAt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const request: CanopyTrashReviewRequest = { id: ++lastId, runs: unique };
  pending = { request, offeredAt: now };
  return request;
}

/** The review waiting for the Canopy window, handed over once; null when none is, or it went stale. */
export function takeCanopyTrashReview(now: number = Date.now()): CanopyTrashReviewRequest | null {
  const held = pending;
  pending = null;
  if (held === null || now - held.offeredAt > CANOPY_TRASH_REVIEW_TTL_MS) return null;
  return held.request;
}

/** The window it was held for closed: nothing waits for the next one. */
export function dropCanopyTrashReview(): void {
  pending = null;
}

/** @internal Tests only. */
export function _resetCanopyTrashReviewForTesting(): void {
  pending = null;
  lastId = 0;
}
