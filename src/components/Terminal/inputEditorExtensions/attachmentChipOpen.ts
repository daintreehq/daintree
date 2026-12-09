import { EditorView, ViewPlugin, closeHoverTooltips } from "@codemirror/view";
import type { Extension, StateField } from "@codemirror/state";
import { imageChipField } from "./imageChip";
import { fileDropChipField } from "./fileDropChip";

type AttachmentField = StateField<readonly { from: number; to: number; filePath: string }[]>;

const ATTACHMENT_CHIPS: readonly [selector: string, field: AttachmentField][] = [
  [".cm-image-chip", imageChipField],
  [".cm-file-drop-chip", fileDropChipField],
];

const CHIP_SELECTOR = ATTACHMENT_CHIPS.map(([selector]) => selector).join(", ");

interface ChipHit {
  field: AttachmentField;
  pos: number;
}

/**
 * The attachment chip `target` sits in, as its field and document position,
 * or `null` for its remove control, a detached widget, or anything else. A
 * position rather than the element: a chip whose thumbnail lands mid-press is
 * redrawn as a new element at the same place.
 */
function chipHitAt(view: EditorView, target: EventTarget | null): ChipHit | null {
  if (!(target instanceof Element) || target.closest(".cm-chip-remove")) return null;
  const chip = target.closest(CHIP_SELECTOR);
  if (!chip || !view.contentDOM.contains(chip)) return null;
  const field = ATTACHMENT_CHIPS.find(([selector]) => chip.matches(selector))?.[1];
  if (!field) return null;
  try {
    return { field, pos: view.posAtDOM(chip) };
  } catch {
    return null;
  }
}

function hasModifier(event: MouseEvent): boolean {
  return event.shiftKey || event.metaKey || event.ctrlKey || event.altKey;
}

/**
 * The file behind the attachment chip `target` sits in, resolved by the chip's
 * document position so duplicate chips of one file each resolve to their own
 * entry. The entry's path, never the chip's text: a dropped file's text can be
 * a cwd-relative `@file` token.
 */
export function attachmentChipPathAt(view: EditorView, target: EventTarget | null): string | null {
  const hit = chipHitAt(view, target);
  if (!hit) return null;
  const entries = view.state.field(hit.field, false) ?? [];
  return entries.find((entry) => entry.from === hit.pos)?.filePath ?? null;
}

/**
 * A plain primary click on an image or dropped-file chip opens its file
 * (#18311). Shift, Mod and Alt stay CodeMirror's selection gestures, read at
 * the press as CodeMirror reads them, and a repeat click is left alone so a
 * double click doesn't open the file twice. The press has to start on the same
 * chip's body: a press on the remove control dragged onto the label is a
 * cancelled removal, not a request to look. Presses are watched in the capture
 * phase because the chip hands its remove control's events to no handler of
 * the editor's, which would leave an earlier press standing in for that one.
 * The handled click stops here: the composer's own click refocuses the editor
 * a frame later, which would pull focus back out of the viewer.
 */
export function createAttachmentChipOpener(onOpen: (filePath: string) => void): Extension {
  return ViewPlugin.define(
    (view) => {
      let pressed: ChipHit | null = null;
      const onPointerDown = (event: PointerEvent) => {
        pressed = event.button === 0 && !hasModifier(event) ? chipHitAt(view, event.target) : null;
      };
      view.contentDOM.addEventListener("pointerdown", onPointerDown, true);
      return {
        takePress() {
          const press = pressed;
          pressed = null;
          return press;
        },
        destroy() {
          view.contentDOM.removeEventListener("pointerdown", onPointerDown, true);
        },
      };
    },
    {
      eventHandlers: {
        click(event, view) {
          const press = this.takePress();
          if (!press || event.button !== 0 || event.detail > 1 || hasModifier(event)) return false;
          const hit = chipHitAt(view, event.target);
          if (!hit || hit.field !== press.field || hit.pos !== press.pos) return false;
          const filePath = attachmentChipPathAt(view, event.target);
          if (filePath === null) return false;
          event.preventDefault();
          event.stopPropagation();
          view.dispatch({ effects: closeHoverTooltips });
          onOpen(filePath);
          return true;
        },
      },
    }
  );
}
