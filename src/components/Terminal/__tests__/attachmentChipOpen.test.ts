/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, onTestFinished } from "vitest";

vi.mock("@/lib/trustedTypesPolicy", () => ({
  createTrustedHTML: (s: string) => s,
  setTrustedInnerHTML: (el: Element, html: string) => {
    el.innerHTML = html;
  },
}));

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  addFileDropChip,
  addImageChip,
  createAttachmentChipOpener,
  fileDropChipField,
  imageChipField,
  setImageChipPreview,
  chipPendingDeleteField,
  setChipPendingDelete,
} from "../inputEditorExtensions";

const CLIPBOARD = "/var/folders/xy/T/daintree-clipboard";
const SHOT_A = `${CLIPBOARD}/clipboard-1700000000000-a.png`;
const SHOT_B = `${CLIPBOARD}/clipboard-1700000000000-b.png`;

function makeView() {
  const onOpen = vi.fn<(filePath: string) => void>();
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: "",
      extensions: [
        chipPendingDeleteField,
        imageChipField,
        fileDropChipField,
        createAttachmentChipOpener(onOpen),
      ],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    parent.remove();
  });
  return { view, parent, onOpen };
}

/**
 * Two image chips of different files, back to back so a boundary match would
 * pick the wrong one, then a dropped file whose text is a relative token.
 */
function seedChips(view: EditorView) {
  const token = "@docs/notes.md";
  const text = `${SHOT_A}${SHOT_B}${token} tail`;
  const bFrom = SHOT_A.length;
  const tokenFrom = bFrom + SHOT_B.length;
  view.dispatch({
    changes: { from: 0, insert: text },
    effects: [
      addImageChip.of({ from: 0, to: SHOT_A.length, filePath: SHOT_A, thumbnailUrl: "" }),
      addImageChip.of({
        from: bFrom,
        to: bFrom + SHOT_B.length,
        filePath: SHOT_B,
        thumbnailUrl: "data:image/png;base64,AAAA",
      }),
      addFileDropChip.of({
        from: tokenFrom,
        to: tokenFrom + token.length,
        filePath: "/elsewhere/project/docs/notes.md",
        fileName: "notes.md",
      }),
    ],
  });
}

function press(target: Element, init: MouseEventInit = {}) {
  target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, ...init }));
}

function click(target: Element, init: MouseEventInit = {}) {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function pressAndClick(target: Element) {
  press(target);
  return click(target);
}

function chips(view: EditorView, selector = ".cm-image-chip"): Element[] {
  return [...view.dom.querySelectorAll(selector)];
}

function labelOf(chip: Element): Element {
  return chip.querySelector(".cm-chip-label")!;
}

describe("createAttachmentChipOpener (#18311)", () => {
  it("opens each chip's own file, outside the project included", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const [first, second] = chips(view);

    pressAndClick(labelOf(second!));
    pressAndClick(first!);
    pressAndClick(labelOf(chips(view, ".cm-file-drop-chip")[0]!));

    expect(onOpen.mock.calls.map(([path]) => path)).toEqual([
      SHOT_B,
      SHOT_A,
      // The entry's absolute path, not the chip's relative `@file` text.
      "/elsewhere/project/docs/notes.md",
    ]);
  });

  it("keeps the pressed element when a preview lands mid-press", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const before = chips(view)[0]!;
    expect(before.querySelector("img")).toBeNull();

    press(before);
    view.dispatch({
      effects: setImageChipPreview.of({ filePath: SHOT_A, thumbnailUrl: "data:x" }),
    });
    const after = chips(view)[0]!;
    // The browser drops the click of a press whose element was replaced.
    expect(after).toBe(before);
    expect(after.querySelector("img")?.getAttribute("src")).toBe("data:x");
    click(after);

    expect(onOpen.mock.calls).toEqual([[SHOT_A]]);
  });

  it.each([".cm-image-chip", ".cm-file-drop-chip"])(
    "keeps a %s element when it is staged and unstaged mid-press",
    (selector) => {
      const { view, onOpen } = makeView();
      seedChips(view);
      const chip = chips(view, selector)[0]!;
      const entry = [
        ...view.state.field(imageChipField),
        ...view.state.field(fileDropChipField),
      ].find((e) => view.posAtDOM(chip) === e.from)!;

      press(chip);
      view.dispatch({ effects: setChipPendingDelete.of({ from: entry.from, to: entry.to }) });
      expect(chips(view, selector)[0]).toBe(chip);
      expect(chip.classList.contains("cm-chip-pending-delete")).toBe(true);
      view.dispatch({ effects: setChipPendingDelete.of(null) });
      expect(chip.classList.contains("cm-chip-pending-delete")).toBe(false);
      click(chip);

      expect(onOpen.mock.calls).toEqual([[entry.filePath]]);
    }
  );

  it("leaves the draft, its chips and the caret alone", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const before = view.state.doc.toString();

    pressAndClick(labelOf(chips(view)[0]!));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(view.state.field(imageChipField)).toHaveLength(2);
    expect(view.state.field(fileDropChipField)).toHaveLength(1);
  });

  it("keeps the handled click from reaching the composer's refocus", () => {
    const { view, parent, onOpen } = makeView();
    seedChips(view);
    const outer = vi.fn();
    parent.addEventListener("click", outer);

    pressAndClick(chips(view)[0]!);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("only removes the chip from its remove control", () => {
    const { view, onOpen } = makeView();
    seedChips(view);

    pressAndClick(chips(view)[0]!.querySelector(".cm-chip-remove")!);

    expect(onOpen).not.toHaveBeenCalled();
    expect(view.state.field(imageChipField).map((e) => e.filePath)).toEqual([SHOT_B]);
  });

  it("doesn't open after a press on the remove control released over the chip", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = chips(view)[0]!;

    // An earlier press on the body that never became a click (released off
    // the editor) must not stand in for the remove control's own press.
    press(chip);
    // On the icon inside the control, where a real press lands.
    press(chip.querySelector(".cm-chip-remove svg")!);
    click(chip);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("doesn't open a chip the press started on another chip of the same file", () => {
    const { view, onOpen } = makeView();
    const text = `${SHOT_A}${SHOT_A}`;
    view.dispatch({
      changes: { from: 0, insert: text },
      effects: [0, SHOT_A.length].map((from) =>
        addImageChip.of({ from, to: from + SHOT_A.length, filePath: SHOT_A, thumbnailUrl: "" })
      ),
    });
    const [first, second] = chips(view);

    press(first!);
    click(second!);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("needs a press of its own for every open", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = chips(view)[0]!;

    click(chip);
    pressAndClick(chip);
    click(chip);

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Shift", { shiftKey: true }],
    ["Mod", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Alt", { altKey: true }],
  ] as const)("leaves %s at the press or at the click to the editor", (_name, modifier) => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = chips(view)[0]!;

    // CodeMirror reads the modifier from the press; a key let go before the
    // release still made that press a selection gesture.
    press(chip, modifier);
    click(chip);
    press(chip);
    const event = click(chip, modifier);

    expect(onOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it.each([2, 3])("leaves click %i of a run to the editor", (detail) => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = chips(view)[0]!;

    press(chip);
    click(chip, { detail });

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("ignores other buttons and clicks off the chips", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = chips(view)[0]!;

    press(chip, { button: 2 });
    click(chip);
    press(chip, { button: 1 });
    click(chip);
    press(chip);
    click(chip, { button: 1 });
    pressAndClick(view.contentDOM.querySelector(".cm-line")!);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("stops watching presses when the editor goes", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const content = view.contentDOM;
    const chip = chips(view)[0]!;
    const remove = vi.spyOn(content, "removeEventListener");

    view.destroy();

    expect(remove).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    pressAndClick(chip);
    expect(onOpen).not.toHaveBeenCalled();
  });
});
