import { Annotation, StateField, Transaction, type EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { minimalDocChange, type TextChange } from "@/lib/textRangeMapping";
import { CHIP_CLASSES } from "./base";

interface ChipRange {
  from: number;
  to: number;
}

/** Where the fleet's mirrored edit left off, or null when that can't be told. */
const mirroredEditPoint = Annotation.define<number | null>();

/**
 * Where the primary is typing in a draft mirrored here. This pane's own caret
 * says nothing about that, so without it an `@file` being typed in the primary
 * would be a new chip here on every letter. Lasts until this pane's own caret
 * or text moves.
 */
export const mirroredEditField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    const point = tr.annotation(mirroredEditPoint);
    if (point !== undefined) return point;
    return tr.selection || tr.docChanged ? null : value;
  },
});

/** The pane stopped following: what is being typed goes by its own caret again. */
export function endMirroredEdit(view: EditorView): void {
  if ((view.state.field(mirroredEditField, false) ?? null) === null) return;
  // A selection, even the same one, has every chip look at the caret again.
  view.dispatch({ selection: view.state.selection });
}

/** Where the draft is being typed, here or in the fleet's primary; null while text is selected. */
export function typingCaret(state: EditorState): number | null {
  const mirrored = state.field(mirroredEditField, false) ?? null;
  if (mirrored !== null) return mirrored;
  const { main } = state.selection;
  return main.empty ? main.head : null;
}

function shownChips(view: EditorView): ChipRange[] {
  const ranges: ChipRange[] = [];
  for (const getRanges of view.state.facet(EditorView.atomicRanges)) {
    getRanges(view).between(0, view.state.doc.length, (from, to) => {
      if (from < to) ranges.push({ from, to });
    });
  }
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const chips: ChipRange[] = [];
  for (const range of ranges) {
    const last = chips[chips.length - 1];
    if (!last || range.from >= last.to) chips.push(range);
  }
  return chips;
}

/** Whether a chip's text still ends here in the new draft, rather than running on into a longer word. */
function keepsEdge(was: string | undefined, now: string | undefined): boolean {
  return now === undefined || now === was || /\s/.test(now);
}

/**
 * `/codex ` put before `/commit` reads just as well as `dex /co` put inside it.
 * Of the places an insertion or deletion could have happened, takes the last
 * one that leaves every chip whole, a word of its own, and not drawn again:
 * CodeMirror redraws a widget when a change ends right where it starts.
 */
function clearOfChips(
  current: string,
  next: string,
  change: TextChange,
  chips: readonly ChipRange[]
): TextChange {
  const removed = change.to - change.from;
  const added = change.insert.length;
  if (removed > 0 && added > 0) return change;
  const harm = (from: number) => {
    const to = from + removed;
    let worst = 0;
    for (const chip of chips) {
      if ((chip.from < from && from < chip.to) || (chip.from < to && to < chip.to)) return 3;
      if (chip.to === from && !keepsEdge(current[chip.to], next[from])) worst = 2;
      else if (chip.from === to) worst = Math.max(worst, 1);
    }
    return worst;
  };
  const longer = removed > 0 ? current : next;
  let best = change.from;
  let least = harm(best);
  for (let from = change.from; least > 0 && from > 0;) {
    if (current[from - 1] !== longer[from - 1 + removed + added]) break;
    from--;
    const here = harm(from);
    if (here < least) {
      best = from;
      least = here;
    }
  }
  return {
    from: best,
    to: best + removed,
    insert: next.slice(best, best + added),
  };
}

/**
 * The changes that turn `current` into `next` around the chips both have. A
 * chip a change covers is drawn again, entrance animation and all (#18601), so
 * an edit on both sides of one goes in as an edit on each side.
 */
export function changesAroundChips(
  current: string,
  next: string,
  chips: readonly ChipRange[]
): TextChange[] {
  const minimal = minimalDocChange(current, next);
  if (!minimal) return [];
  const change = clearOfChips(current, next, minimal, chips);

  const touched = chips.filter((chip) => chip.from < change.to && chip.to > change.from);
  const last = touched[touched.length - 1];
  if (!last) return [change];

  const nextEnd = next.length - (current.length - Math.max(change.to, last.to));
  const changes: TextChange[] = [];
  let at = 0;
  let nextAt = 0;
  const replaceUpTo = (to: number, nextTo: number, chip?: ChipRange) => {
    const was = current.slice(at, to);
    const now = next.slice(nextAt, nextTo);
    const gap = minimalDocChange(was, now);
    if (!gap) return;
    const offset = at;
    const ahead = chip ? [{ from: chip.from - offset, to: chip.to - offset }] : [];
    const placed = clearOfChips(was, now, gap, ahead);
    changes.push({
      from: placed.from + offset,
      to: placed.to + offset,
      insert: placed.insert,
    });
  };
  const kept = chips.filter((chip) => chip.to <= change.from);
  const before = kept[kept.length - 1];
  if (before) at = nextAt = before.to;
  for (const chip of touched) {
    const found = findChip(current, next, chip, nextAt, nextEnd);
    if (found < 0) continue;
    const foundEnd = found + (chip.to - chip.from);
    replaceUpTo(chip.to, foundEnd, chip);
    at = chip.to;
    nextAt = foundEnd;
  }
  replaceUpTo(current.length, next.length);
  return changes;
}

function findChip(
  current: string,
  next: string,
  chip: ChipRange,
  from: number,
  end: number
): number {
  const text = current.slice(chip.from, chip.to);
  for (let found = next.indexOf(text, from); found >= 0; found = next.indexOf(text, found + 1)) {
    if (found + text.length > end) return -1;
    if (
      keepsEdge(current[chip.from - 1], next[found - 1]) &&
      keepsEdge(current[chip.to], next[found + text.length])
    ) {
      return found;
    }
  }
  return -1;
}

const CHIP_SELECTOR = CHIP_CLASSES.join(", ");

const chipElements = (view: EditorView) => [
  ...view.contentDOM.querySelectorAll<HTMLElement>(CHIP_SELECTOR),
];

const chipKey = (chip: HTMLElement) => `${chip.className}\n${chip.textContent}`;

/**
 * Brings a fleet follower's editor to the primary's `draft`, leaving the chips
 * they share in place. The edits are the primary's, so they stay out of this
 * pane's undo. Its caret goes where replacing the whole draft would put it: it
 * also decides which completion menu is open, and following the edit would open
 * the primary's menu in every pane.
 */
export function applyMirroredDraft(view: EditorView, draft: string): void {
  const { state } = view;
  const changes = changesAroundChips(state.doc.toString(), draft, shownChips(view));
  const only = changes.length === 1 ? changes[0] : undefined;
  // Text arriving with spaces in it was pasted, or is a whole draft: whatever
  // it ends on isn't being typed.
  const point = only && !/\s/.test(only.insert) ? only.from + only.insert.length : null;
  const before = new Set(chipElements(view));
  view.dispatch({
    changes,
    selection: state.selection.map(state.changes({ from: 0, to: state.doc.length, insert: draft })),
    annotations: [Transaction.addToHistory.of(false), mirroredEditPoint.of(point)],
  });

  // A chip that had to be drawn again (text put right in front of one that
  // opens the draft, one moved past another) isn't new to the draft.
  const after = new Set(chipElements(view));
  const gone = [...before].filter((chip) => !after.has(chip)).map(chipKey);
  for (const chip of after) {
    if (before.has(chip)) continue;
    const index = gone.indexOf(chipKey(chip));
    if (index < 0) continue;
    gone.splice(index, 1);
    chip.style.animation = "none";
  }
}
