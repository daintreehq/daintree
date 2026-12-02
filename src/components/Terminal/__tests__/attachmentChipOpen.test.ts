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
      extensions: [imageChipField, fileDropChipField, createAttachmentChipOpener(onOpen)],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    parent.remove();
  });
  return { view, parent, onOpen };
}

/** Two image chips of different files, then a dropped file whose text is a relative token. */
function seedChips(view: EditorView) {
  const token = "@docs/notes.md";
  const text = `${SHOT_A} ${SHOT_B} ${token} tail`;
  const bFrom = SHOT_A.length + 1;
  const tokenFrom = bFrom + SHOT_B.length + 1;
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

function pressAndClick(target: Element, init: MouseEventInit = {}) {
  press(target, init);
  return click(target, init);
}

function labelOf(chip: Element): Element {
  return chip.querySelector(".cm-chip-label")!;
}

describe("createAttachmentChipOpener (#18311)", () => {
  it("opens each chip's own file, outside the project included", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const images = view.dom.querySelectorAll(".cm-image-chip");
    const fileChip = view.dom.querySelector(".cm-file-drop-chip")!;

    pressAndClick(labelOf(images[1]!));
    pressAndClick(images[0]!);
    pressAndClick(labelOf(fileChip));

    expect(onOpen.mock.calls.map(([path]) => path)).toEqual([
      SHOT_B,
      SHOT_A,
      // The entry's absolute path, not the chip's relative `@file` text.
      "/elsewhere/project/docs/notes.md",
    ]);
  });

  it("opens the clicked one of two chips for the same file", () => {
    const { view, onOpen } = makeView();
    const text = `${SHOT_A}${SHOT_A}`;
    view.dispatch({
      changes: { from: 0, insert: text },
      effects: [
        addImageChip.of({ from: 0, to: SHOT_A.length, filePath: SHOT_A, thumbnailUrl: "" }),
        addImageChip.of({
          from: SHOT_A.length,
          to: text.length,
          filePath: SHOT_A,
          thumbnailUrl: "",
        }),
      ],
    });
    const spy = vi.spyOn(view, "posAtDOM");

    pressAndClick(view.dom.querySelectorAll(".cm-image-chip")[1]!);

    expect(onOpen).toHaveBeenCalledWith(SHOT_A);
    expect(spy).toHaveReturnedWith(SHOT_A.length);
  });

  it("leaves the draft and its chips alone", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const before = view.state.doc.toString();

    pressAndClick(labelOf(view.dom.querySelector(".cm-image-chip")!));

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(view.state.doc.toString()).toBe(before);
    expect(view.state.field(imageChipField)).toHaveLength(2);
    expect(view.state.field(fileDropChipField)).toHaveLength(1);
  });

  it("keeps the handled click from reaching the composer's refocus", () => {
    const { view, parent } = makeView();
    seedChips(view);
    const outer = vi.fn();
    parent.addEventListener("click", outer);

    const event = pressAndClick(view.dom.querySelector(".cm-image-chip")!);

    expect(outer).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("only removes the chip from its remove control", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const remove = view.dom.querySelector(".cm-image-chip .cm-chip-remove")!;

    pressAndClick(remove);

    expect(onOpen).not.toHaveBeenCalled();
    expect(view.state.field(imageChipField).map((e) => e.filePath)).toEqual([SHOT_B]);
  });

  it("doesn't open after a press on the remove control released over the label", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = view.dom.querySelector(".cm-image-chip")!;

    press(chip.querySelector(".cm-chip-remove")!);
    click(labelOf(chip));

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("doesn't open a chip the press started on another chip", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const [first, second] = view.dom.querySelectorAll(".cm-image-chip");

    press(first!);
    click(second!);

    expect(onOpen).not.toHaveBeenCalled();
  });

  it("needs a press of its own for every open", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = view.dom.querySelector(".cm-image-chip")!;

    pressAndClick(chip);
    click(chip);

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Shift", { shiftKey: true }],
    ["Mod", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Alt", { altKey: true }],
    ["a repeat", { detail: 2 }],
  ] as const)("leaves %s clicks to the editor", (_name, init) => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = view.dom.querySelector(".cm-image-chip")!;

    const event = pressAndClick(chip, init);

    expect(onOpen).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("ignores a secondary button and clicks off the chips", () => {
    const { view, onOpen } = makeView();
    seedChips(view);
    const chip = view.dom.querySelector(".cm-image-chip")!;

    press(chip, { button: 2 });
    click(chip);
    pressAndClick(view.contentDOM.querySelector(".cm-line")!);

    expect(onOpen).not.toHaveBeenCalled();
  });
});
