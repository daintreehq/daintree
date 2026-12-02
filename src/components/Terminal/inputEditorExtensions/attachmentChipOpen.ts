import { EditorView, closeHoverTooltips } from "@codemirror/view";
import type { Extension, StateField } from "@codemirror/state";
import { imageChipField } from "./imageChip";
import { fileDropChipField } from "./fileDropChip";

type AttachmentField = StateField<readonly { from: number; to: number; filePath: string }[]>;

const ATTACHMENT_CHIPS: readonly [selector: string, field: AttachmentField][] = [
  [".cm-image-chip", imageChipField],
  [".cm-file-drop-chip", fileDropChipField],
];

const CHIP_SELECTOR = ATTACHMENT_CHIPS.map(([selector]) => selector).join(", ");

/** The attachment chip `target` sits in, or `null` for its remove control or anything else. */
function attachmentChipOf(target: EventTarget | null): Element | null {
  if (!(target instanceof Element) || target.closest(".cm-chip-remove")) return null;
  return target.closest(CHIP_SELECTOR);
}

/**
 * The file behind the attachment chip `target` sits in, resolved by the chip's
 * document position so duplicate chips of one file each resolve to their own
 * entry. The entry's path, never the chip's text: a dropped file's text can be
 * a cwd-relative `@file` token.
 */
export function attachmentChipPathAt(view: EditorView, target: EventTarget | null): string | null {
  const chip = attachmentChipOf(target);
  if (!chip || !view.contentDOM.contains(chip)) return null;
  const field = ATTACHMENT_CHIPS.find(([selector]) => chip.matches(selector))?.[1];
  if (!field) return null;
  let pos: number;
  try {
    pos = view.posAtDOM(chip);
  } catch {
    return null;
  }
  const entries = view.state.field(field, false) ?? [];
  return entries.find((entry) => entry.from === pos)?.filePath ?? null;
}

/**
 * A plain primary click on an image or dropped-file chip opens its file
 * (#18311). Shift, Mod and Alt clicks stay CodeMirror's selection gestures, and
 * a repeat click is left alone so a double click doesn't open the file twice.
 * The press has to start on the same chip's body: a press on the remove
 * control dragged onto the label is a cancelled removal, not a request to
 * look. `pointerdown`, because the remove control swallows `mousedown`. The
 * handled click stops here: the composer's own click refocuses the editor a
 * frame later, which would pull focus back out of the viewer.
 */
export function createAttachmentChipOpener(onOpen: (filePath: string) => void): Extension {
  let pressed: Element | null = null;
  return EditorView.domEventHandlers({
    pointerdown(event) {
      pressed = event.button === 0 ? attachmentChipOf(event.target) : null;
      return false;
    },
    click(event, view) {
      const pressedChip = pressed;
      pressed = null;
      if (event.button !== 0 || event.detail > 1) return false;
      if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
      if (!pressedChip || attachmentChipOf(event.target) !== pressedChip) return false;
      const filePath = attachmentChipPathAt(view, event.target);
      if (filePath === null) return false;
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({ effects: closeHoverTooltips });
      onOpen(filePath);
      return true;
    },
  });
}
