import { EditorView, Decoration, WidgetType } from "@codemirror/view";
import type { EditorState, Extension } from "@codemirror/state";
import { StateField, StateEffect } from "@codemirror/state";
import { createChipRemoveControl, formatChipLabel, removeChipRange } from "./base";
import { chipAriaLabel, chipPendingDeleteField, isChipSelected } from "./chipBackspace";
import { mapChipEntry, restoreChipsOnUndo } from "./composerHistory";
import { chipCardOpenHint, chipCardPath, chipHoverTooltip, chipTooltip } from "./chipCard";

interface ImageChipEntry {
  from: number;
  to: number;
  filePath: string;
  /** Empty while the chip has no preview: it still attaches the image. */
  thumbnailUrl: string;
}

class ImageChipWidget extends WidgetType {
  constructor(
    readonly filePath: string,
    readonly thumbnailUrl: string,
    readonly isSelected: boolean
  ) {
    super();
  }

  eq(other: ImageChipWidget) {
    return (
      this.filePath === other.filePath &&
      this.thumbnailUrl === other.thumbnailUrl &&
      this.isSelected === other.isSelected
    );
  }

  /** The parts of the chip a preview or a staged delete changes. */
  private paint(span: HTMLElement) {
    span.className = this.isSelected ? "cm-image-chip cm-chip-pending-delete" : "cm-image-chip";
    span.setAttribute("aria-label", chipAriaLabel(`Image: ${this.filePath}`, this.isSelected));
    let img = span.querySelector<HTMLImageElement>(":scope > img");
    if (this.thumbnailUrl === "") {
      img?.remove();
      return;
    }
    if (!img) {
      img = document.createElement("img");
      img.alt = "";
      img.setAttribute("aria-hidden", "true");
      span.prepend(img);
    }
    if (img.getAttribute("src") !== this.thumbnailUrl) img.src = this.thumbnailUrl;
  }

  toDOM(view: EditorView) {
    const span = document.createElement("span");
    span.setAttribute("role", "img");
    this.paint(span);

    const label = document.createElement("span");
    label.className = "cm-chip-label";
    label.setAttribute("aria-hidden", "true");
    label.textContent = formatChipLabel(this.filePath);
    span.appendChild(label);

    span.appendChild(
      createChipRemoveControl(() => {
        // Position-based lookup so duplicate chips for the same image remove
        // the clicked chip, not the first occurrence (mirrors fileDropChip).
        const entries = view.state.field(imageChipField, false);
        if (!entries) return;
        let pos = -1;
        try {
          pos = view.posAtDOM(span);
        } catch {
          // Widget DOM already detached — fall through to the path match.
        }
        const byPos = pos >= 0 ? entries.find((en) => pos >= en.from && pos < en.to) : undefined;
        const entry = byPos ?? entries.find((en) => en.filePath === this.filePath);
        if (entry) removeChipRange(view, entry.from, entry.to);
      })
    );

    return span;
  }

  /**
   * In place, so a preview or a staged delete arriving mid-press keeps the
   * pressed element: the browser drops the click of a press whose element was
   * replaced, and a chip click opens its file (#18311).
   */
  updateDOM(dom: HTMLElement, _view: EditorView, from: ImageChipWidget) {
    if (from.filePath !== this.filePath) return false;
    this.paint(dom);
    return true;
  }

  ignoreEvent(event: Event) {
    const target = event.target as HTMLElement;
    return !!target.closest?.(".cm-chip-remove");
  }
}

export const addImageChip = StateEffect.define<ImageChipEntry>({ map: mapChipEntry });

/** A preview arrived for `filePath`: every chip of it still without one shows it. */
export const setImageChipPreview = StateEffect.define<{ filePath: string; thumbnailUrl: string }>();

export const imageChipField = StateField.define<ImageChipEntry[]>({
  create() {
    return [];
  },
  update(entries, tr) {
    if (tr.docChanged) {
      const surviving: ImageChipEntry[] = [];
      for (const e of entries) {
        let edited = false;
        tr.changes.iterChangedRanges((fromA, toA) => {
          if (fromA < e.to && toA > e.from) edited = true;
        });
        if (edited) continue;
        const from = tr.changes.mapPos(e.from, 1);
        const to = tr.changes.mapPos(e.to, -1);
        if (from < to) surviving.push({ ...e, from, to });
      }
      entries = surviving;
    }
    for (const effect of tr.effects) {
      if (effect.is(addImageChip)) {
        entries = [...entries, effect.value];
      } else if (effect.is(setImageChipPreview)) {
        const { filePath, thumbnailUrl } = effect.value;
        entries = entries.map((e) =>
          e.filePath === filePath && e.thumbnailUrl === "" ? { ...e, thumbnailUrl } : e
        );
      }
    }
    return entries;
  },
  provide: (f) => [
    restoreChipsOnUndo(f, addImageChip),
    EditorView.decorations.of((view) => {
      const entries = view.state.field(f, false);
      if (!entries || entries.length === 0) return Decoration.none;
      const pending = view.state.field(chipPendingDeleteField, false) ?? null;
      const ranges = entries.map((e) => {
        const selected = isChipSelected(pending, e.from, e.to);
        return Decoration.replace({
          widget: new ImageChipWidget(e.filePath, e.thumbnailUrl, selected),
        }).range(e.from, e.to);
      });
      return Decoration.set(ranges, true);
    }),
    EditorView.atomicRanges.of((view) => {
      const entries = view.state.field(f, false);
      if (!entries || entries.length === 0) return Decoration.none;
      const ranges = entries.map((e) => Decoration.mark({}).range(e.from, e.to));
      return Decoration.set(ranges, true);
    }),
  ],
});

/**
 * Paths of the image chips still in `view`'s document, in document order
 * (#12792). A chip whose range no longer spells its path — an edit that
 * slipped past the field's own pruning — is left out, so what is sent as an
 * attachment is always something the text also says.
 */
export function readImageChipPaths(view: EditorView | null | undefined): string[] {
  if (!view) return [];
  const entries = view.state.field(imageChipField, false);
  if (!entries || entries.length === 0) return [];
  return [...entries]
    .sort((a, b) => a.from - b.from)
    .filter((entry) => view.state.doc.sliceString(entry.from, entry.to) === entry.filePath)
    .map((entry) => entry.filePath);
}

/**
 * Chips for `images`, previewless, wherever `state`'s text still spells the
 * path and no chip already sits: a draft that changed on its way to the
 * editor gets no chip on text that isn't the image's.
 */
export function restoredImageChipEffects(
  state: EditorState,
  images: readonly { from: number; to: number; filePath: string }[]
): StateEffect<ImageChipEntry>[] {
  const entries = state.field(imageChipField, false);
  if (!entries) return [];
  return images
    .filter(
      ({ from, to, filePath }) =>
        to <= state.doc.length &&
        state.doc.sliceString(from, to) === filePath &&
        !entries.some((e) => e.from < to && e.to > from)
    )
    .map(({ from, to, filePath }) => addImageChip.of({ from, to, filePath, thumbnailUrl: "" }));
}

export function createImageChipTooltip() {
  return chipHoverTooltip((view, pos) => {
    const entries = view.state.field(imageChipField, false);
    if (!entries || entries.length === 0) return null;

    const entry = entries.find((e) => pos >= e.from && pos <= e.to);
    if (!entry) return null;

    return chipTooltip(entry, ".cm-image-chip", () => {
      const path = chipCardPath(entry.filePath);
      if (entry.thumbnailUrl === "") return [path, chipCardOpenHint()];
      const img = document.createElement("img");
      img.src = entry.thumbnailUrl;
      img.alt = "Image preview";
      img.className = "block max-h-[180px] max-w-[240px] rounded-[var(--radius-sm)] object-contain";
      path.classList.add("mt-1.5");
      return [img, path, chipCardOpenHint()];
    });
  });
}

export function createImagePasteHandler(onImagePaste: (view: EditorView) => void): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const items = event.clipboardData?.items;
      if (!items) return false;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          event.preventDefault();
          onImagePaste(view);
          return true;
        }
      }
      return false;
    },
  });
}
