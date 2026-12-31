// @vitest-environment jsdom
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlainPasteKeymap } from "../inputEditorExtensions/base";
import { advanceComposerDraft } from "../inputEditorExtensions/composerDraftGeneration";

let view: EditorView | undefined;

function pasteInto(readText: () => Promise<string>): EditorView {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
  view = new EditorView({ doc: "draft ", extensions: [createPlainPasteKeymap()] });
  view.dispatch({ selection: { anchor: 6 } });
  const mac = /Mac/.test(navigator.platform);
  const event = new KeyboardEvent("keydown", {
    key: "V",
    code: "KeyV",
    keyCode: 86,
    shiftKey: true,
    metaKey: mac,
    ctrlKey: !mac,
  });
  expect(runScopeHandlers(view, event, "editor")).toBe(true);
  return view;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => view?.destroy());

describe("plain paste", () => {
  it("inserts the clipboard text at the caret", async () => {
    const editor = pasteInto(async () => "text");
    await settle();
    expect(editor.state.doc.toString()).toBe("draft text");
  });

  it("drops text that arrives after the draft was sent", async () => {
    let arrive!: (text: string) => void;
    const editor = pasteInto(() => new Promise((resolve) => (arrive = resolve)));
    advanceComposerDraft(editor);
    arrive("text");
    await settle();
    expect(editor.state.doc.toString()).toBe("draft ");
  });

  it("leaves the draft alone when the read is refused", async () => {
    const readText = vi.fn(async () => {
      throw new DOMException("refused", "NotAllowedError");
    });
    const editor = pasteInto(readText);
    await settle();
    expect(readText).toHaveBeenCalled();
    expect(editor.state.doc.toString()).toBe("draft ");
  });
});
