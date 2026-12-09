/**
 * A forge row's assignee stack: up to three 16px faces, overlapping, with any
 * more collapsed into a count beside them, so the rail keeps one bounded width
 * however many people are on the issue. The plugin kit's `IssueRow` and the
 * built-in GitHub list each draw one, from these, so the two cannot drift.
 */
export const ASSIGNEE_STACK_MAX_FACES = 3;

/** 3px of overlap between neighbouring 16px faces. */
export const ASSIGNEE_STACK_OVERLAP = "-space-x-0.75";

/**
 * Each face but the rightmost gives up a crescent where its right-hand
 * neighbour sits: a 3px overlap puts that neighbour's centre 21px from this
 * face's left edge, and the cut is 1px wider than it, so it starts 12px in.
 * That leaves a centred 10px initial whole on a face whose picture failed,
 * the same fit `KitAvatarGroup` pins for its xs discs.
 *
 * A mask, not a ring in the surface colour: a row's fill changes on hover and
 * selection, which no one ring colour matches, and forced colors drops
 * box-shadow rings outright, whereas a mask shows whatever is behind.
 */
export const ASSIGNEE_STACK_CUTOUT =
  "[mask-image:radial-gradient(circle_at_21px_50%,transparent_9px,black_9.5px)]";

/**
 * The faces in drawing order, left to right: the lead is last, so it sits
 * rightmost and holds one column down the list while the others stack
 * leftwards from it. `hidden` is how many fold into the count.
 */
export function assigneeStack<T>(people: readonly T[]): { faces: T[]; hidden: number } {
  const faces = people.slice(0, ASSIGNEE_STACK_MAX_FACES).reverse();
  return { faces, hidden: people.length - faces.length };
}
