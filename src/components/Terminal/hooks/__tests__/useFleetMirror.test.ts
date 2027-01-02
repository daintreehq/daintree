// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useLayoutEffect } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isolateHistory, undo, undoDepth } from "@codemirror/commands";
import { createComposerHistory } from "../../inputEditorExtensions/composerHistory";
import { createSlashChipField } from "../../inputEditorExtensions/slashChip";
import { createFileChipField } from "../../inputEditorExtensions/fileChip";
import { addImageChip, imageChipField } from "../../inputEditorExtensions/imageChip";
import { mirroredEditField } from "../../inputEditorExtensions/mirroredDraft";
import { useFleetMirror } from "../useFleetMirror";
import { useTerminalInputStore } from "@/store/terminalInputStore";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import { useFleetResolutionPreviewStore } from "@/store/fleetResolutionPreviewStore";

vi.mock("@/store/fleetResolutionPreviewStore", () => ({
  useFleetResolutionPreviewStore: vi.fn(),
}));

type MirrorParams = Parameters<typeof useFleetMirror>[0];

describe("useFleetMirror", () => {
  let setDraft: ReturnType<typeof vi.fn>;
  let clear: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let editorViewRef: { current: any };
  let views: EditorView[];

  beforeEach(() => {
    views = [];
    setDraft = vi.fn();
    clear = vi.fn();
    setValue = vi.fn();
    editorViewRef = {
      current: {
        state: { doc: { toString: () => "hello" } },
        dispatch: vi.fn(),
      },
    };

    useTerminalInputStore.setState({ draftInputs: new Map(), fleetDraftHolds: new Map() });
    useFleetArmingStore.getState().armIds(["term-1", "term-2"]);

    vi.mocked(useFleetResolutionPreviewStore).mockImplementation((_selector: unknown) => {
      return undefined as any;
    });

    (useFleetResolutionPreviewStore as any).getState = vi.fn(() => ({
      setDraft,
      clear,
    }));
  });

  afterEach(() => {
    cleanup();
    for (const view of views) view.destroy();
    useFleetArmingStore.getState().clear();
  });

  function makeView(): EditorView {
    const view = new EditorView({
      parent: document.createElement("div"),
      state: EditorState.create({ doc: "", extensions: [createComposerHistory()] }),
    });
    views.push(view);
    return view;
  }

  function params(overrides: Partial<MirrorParams> = {}): MirrorParams {
    return {
      editorViewRef: editorViewRef as any,
      terminalId: "term-1",
      projectId: "proj-1",
      value: "hello",
      setValue: setValue as any,
      isFleetPrimary: false,
      isFleetFollower: false,
      disabled: false,
      lastEmittedValueRef: { current: "hello" } as any,
      syncedDraftRef: { current: "hello" } as any,
      ...overrides,
    };
  }

  function render(overrides: Partial<MirrorParams> = {}) {
    return renderHook((props: MirrorParams) => useFleetMirror(props), {
      initialProps: params(overrides),
    });
  }

  const draftOf = (id: string) => useTerminalInputStore.getState().getDraftInput(id, "proj-1");

  const REMOTE = "host-fleet:studio:r-1";
  const armRemote = (key = REMOTE) =>
    useFleetArmingStore.getState().armCrossHostTarget({
      key,
      hostId: "studio",
      hostName: "Studio",
      terminalId: key.slice(key.lastIndexOf(":") + 1),
      title: "remote",
    });

  it("primary pushes draft to other armed panes", () => {
    useFleetArmingStore.getState().armIds(["term-1", "term-2", "term-3"]);

    render({ isFleetPrimary: true, value: "test draft" });

    expect(draftOf("term-2")).toBe("test draft");
    expect(draftOf("term-3")).toBe("test draft");
    expect(draftOf("term-1")).toBe("");
    expect(setDraft).toHaveBeenCalledWith("test draft");
  });

  it("mirrors typing before the owner's value prop renders", () => {
    const hook = render({ isFleetPrimary: true, value: "previous draft" });

    act(() => {
      hook.result.current.mirrorDraft("typed draft");
      expect(draftOf("term-2")).toBe("typed draft");
    });

    expect(draftOf("term-1")).toBe("");
  });

  /** Renders a primary of {term-1, term-2} whose fleet becomes `live` before its effects run. */
  function renderPrimaryOvertakenBy(live: string[], value: string) {
    return renderHook(() => {
      useLayoutEffect(() => {
        useFleetArmingStore.getState().armIds(live);
      }, []);
      return useFleetMirror(params({ isFleetPrimary: true, value }));
    });
  }

  it.each([
    ["cleared", []],
    ["left with only this pane", ["term-1"]],
    ["armed without this pane", ["term-2", "term-3"]],
  ])("pushes nothing from a primary whose fleet was %s before its effect ran", (_, live) => {
    useTerminalInputStore.getState().setDraftInput("term-2", "b's own", "proj-1");

    renderPrimaryOvertakenBy(live, "stale draft");

    expect(draftOf("term-2")).toBe("b's own");
    expect(useTerminalInputStore.getState().fleetDraftHolds.size).toBe(0);
    expect(setDraft).not.toHaveBeenCalled();
  });

  it("pushes to the fleet as it is when its effect runs, not as it rendered", () => {
    useTerminalInputStore.getState().setDraftInput("term-2", "b's own", "proj-1");

    renderPrimaryOvertakenBy(["term-1", "term-3"], "fresh draft");

    expect(draftOf("term-2")).toBe("b's own");
    expect(draftOf("term-3")).toBe("fresh draft");
  });

  it("primary pushes its draft to a pane that joins the fleet afterwards", () => {
    render({ isFleetPrimary: true, value: "test draft" });
    expect(draftOf("term-3")).toBe("");

    act(() => {
      useFleetArmingStore.getState().armIds(["term-1", "term-2", "term-3"]);
    });

    expect(draftOf("term-3")).toBe("test draft");
  });

  it("publishes the preview from a primary whose only peer is on another host (#17182)", () => {
    useFleetArmingStore.getState().armIds(["term-1"]);
    armRemote();

    const hook = render({ isFleetPrimary: true, value: "remote draft" });

    expect(setDraft).toHaveBeenCalledWith("remote draft");
    expect(useTerminalInputStore.getState().draftInputs.size).toBe(0);
    expect([...useTerminalInputStore.getState().fleetDraftHolds.values()]).toEqual([
      { terminalId: "term-1", draft: null },
    ]);
    act(() => {
      expect(hook.result.current.mirrorDraft("typed")).toBe(true);
    });
  });

  it("pushes nothing from a lone pane once its peer on another host leaves", () => {
    useFleetArmingStore.getState().armIds(["term-1"]);
    armRemote();
    const hook = render({ isFleetPrimary: true, value: "draft" });

    act(() => {
      useFleetArmingStore.getState().disarmCrossHostTarget(REMOTE);
    });
    act(() => {
      expect(hook.result.current.mirrorDraft("typed")).toBe(false);
    });
  });

  it("rebuilds the preview when another host's agents join or leave mid-draft", () => {
    useFleetArmingStore.getState().armIds(["term-1"]);
    armRemote();
    render({ isFleetPrimary: true, value: "same draft" });
    setDraft.mockClear();

    act(() => armRemote("host-fleet:studio:r-2"));
    expect(setDraft).toHaveBeenCalledTimes(1);
    expect(setDraft).toHaveBeenLastCalledWith("same draft");

    act(() => {
      useFleetArmingStore.getState().disarmCrossHostTarget(REMOTE);
    });
    expect(setDraft).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["not in the fleet", {}],
    ["a follower", { isFleetFollower: true, value: "" }],
  ])("does not re-render a pane that is %s when fleet membership changes", (_, overrides) => {
    let renders = 0;
    renderHook(() => {
      renders++;
      return useFleetMirror(params(overrides));
    });
    const before = renders;

    act(() => {
      useFleetArmingStore.getState().armIds(["term-1", "term-2", "term-3"]);
    });
    act(() => armRemote());
    act(() => {
      useFleetArmingStore.getState().clear();
    });

    expect(renders).toBe(before);
  });

  it("pushes nothing from a disabled primary", () => {
    useTerminalInputStore.getState().setDraftInput("term-2", "b's own", "proj-1");

    render({ isFleetPrimary: true, disabled: true, value: "draft" });

    expect(draftOf("term-2")).toBe("b's own");
    expect(useTerminalInputStore.getState().fleetDraftHolds.size).toBe(0);
  });

  it("clears resolution preview when not primary or disabled", () => {
    render({ isFleetPrimary: false, disabled: false });
    expect(clear).toHaveBeenCalled();
  });

  it("follower takes the primary's draft without making it, or its own past edits, undoable", () => {
    const view = makeView();
    view.dispatch({ changes: { from: 0, insert: "mine" }, userEvent: "input.type" });
    view.dispatch({ annotations: isolateHistory.of("after") });
    // An own deletion: undoing it would put "in" back into the mirrored text.
    view.dispatch({ changes: { from: 1, to: 3 }, userEvent: "delete" });
    editorViewRef.current = view;
    useTerminalInputStore.getState().setDraftInput("term-1", "driver text", "proj-1");

    render({ isFleetFollower: true, value: "me" });

    expect(view.state.doc.toString()).toBe("driver text");
    expect(undoDepth(view.state)).toBe(0);
    expect(undo(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("driver text");
  });

  /** A pane holding `own`, mirrored the fleet's `shared`, then focused to edit it. */
  function heldPaneTakingFocus(own: string, shared: string) {
    const view = makeView();
    editorViewRef.current = view;
    const store = useTerminalInputStore.getState();
    store.setDraftInput("term-1", own, "proj-1");
    store.mirrorFleetDraft("term-2", shared, new Set(["term-1", "term-2"]), "proj-1");
    const hook = render({ isFleetFollower: true, value: own });
    expect(view.state.doc.toString()).toBe(shared);
    hook.rerender(params({ isFleetPrimary: true, value: shared }));
    return { view, hook };
  }

  function leaveFleet(hook: ReturnType<typeof render>, value: string) {
    act(() => {
      useFleetArmingStore.getState().clear();
      useTerminalInputStore.getState().releaseFleetDraftHolds(new Set());
    });
    hook.rerender(params({ value }));
  }

  it("gives a pane leaving the fleet its own draft back, with none of the fleet's edits to undo into", () => {
    const { view, hook } = heldPaneTakingFocus("my own", "driver text");
    // Deleted from the fleet's draft: undone, it would come back into this one.
    view.dispatch({ changes: { from: 0, to: 7 }, userEvent: "delete" });
    hook.rerender(params({ isFleetPrimary: true, value: "text" }));
    expect(draftOf("term-2")).toBe("text");
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    leaveFleet(hook, "text");

    expect(setValue).toHaveBeenLastCalledWith("my own");
    expect(view.state.doc.toString()).toBe("my own");
    expect(undo(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("my own");
  });

  it("leaves none of the fleet's edits to undo into when they ended on the pane's own text", () => {
    const { view, hook } = heldPaneTakingFocus("my own", "my own, shared");
    view.dispatch({ changes: { from: 6, to: 14 }, userEvent: "delete" });
    hook.rerender(params({ isFleetPrimary: true, value: "my own" }));
    expect(undoDepth(view.state)).toBeGreaterThan(0);

    leaveFleet(hook, "my own");

    expect(view.state.doc.toString()).toBe("my own");
    expect(undo(view)).toBe(false);
    expect(view.state.doc.toString()).toBe("my own");
  });

  it("leaves a pane whose draft became the fleet's as it is when the fleet ends", () => {
    const view = makeView();
    view.dispatch({ changes: { from: 0, insert: "shared" }, userEvent: "input.type" });
    editorViewRef.current = view;
    const hook = render({ isFleetPrimary: true, value: "shared" });
    setValue.mockClear();

    leaveFleet(hook, "shared");

    expect(setValue).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("shared");
    expect(undoDepth(view.state)).toBe(1);
  });

  describe("chips in a mirrored draft (#18601)", () => {
    const commands = ["/commit", "/codex"].map((label) => ({
      id: label,
      label,
      description: label,
      scope: "user" as const,
      agentId: "claude" as const,
    }));

    /** A follower already showing `shown`, and how it takes the next mirrored draft. */
    function followerShowing(shown: string) {
      const view = new EditorView({
        parent: document.createElement("div"),
        state: EditorState.create({
          doc: shown,
          extensions: [
            createComposerHistory(),
            mirroredEditField,
            createSlashChipField({
              commandMap: new Map(commands.map((c) => [c.label, c])),
            }),
            createFileChipField(),
            imageChipField,
          ],
        }),
      });
      views.push(view);
      editorViewRef.current = view;
      const store = useTerminalInputStore.getState();
      store.setDraftInput("term-1", shown, "proj-1");
      const hook = render({ isFleetFollower: true, value: shown });
      const mirror = (draft: string) => {
        act(() => useTerminalInputStore.getState().setDraftInput("term-1", draft, "proj-1"));
        hook.rerender(params({ isFleetFollower: true, value: draft }));
        expect(view.state.doc.toString()).toBe(draft);
      };
      return { view, mirror, hook };
    }

    const chipsIn = (view: EditorView) => [
      ...view.contentDOM.querySelectorAll(".cm-slash-command-chip, .cm-file-chip, .cm-image-chip"),
    ];

    const SHOWN = "first /commit then some longer text /codex and @src/app.ts last";

    it.each([
      ["before", "now first /commit then some longer text /codex and @src/app.ts last"],
      ["between", "first /commit then some much longer text /codex and @src/app.ts last"],
      ["after", "first /commit then some longer text /codex and @src/app.ts last one"],
      ["deleted between", "first /commit then text /codex and @src/app.ts last"],
    ])("leaves the chips' elements in place for an edit %s them", (_, next) => {
      const { view, mirror } = followerShowing(SHOWN);
      const before = chipsIn(view);
      expect(before).toHaveLength(3);

      mirror(next);

      const after = chipsIn(view);
      expect(after).toHaveLength(3);
      after.forEach((chip, index) => expect(chip).toBe(before[index]));
    });

    it.each([
      ["a chip starting the same way goes in before it", "a /commit", "a /codex /commit"],
      ["a word starting with it goes in before it", "a /commit", "a /commitment /commit"],
      ["a chip starting the same way is taken out before it", "a /codex /commit", "a /commit"],
      ["text replaces what is on both sides of it", "a /commit b", "x /commit y"],
    ])("keeps a chip when %s", (_, shown, next) => {
      const { view, mirror } = followerShowing(shown);
      const kept = chipsIn(view).at(-1);
      expect(kept).toBeDefined();

      mirror(next);

      expect(chipsIn(view).at(-1)).toBe(kept);
    });

    // CodeMirror draws a chip again when text is put right in front of it.
    it("doesn't animate a chip that opened the draft when text goes in before it", () => {
      const { view, mirror } = followerShowing("/commit");

      mirror("/codex /commit /commit");

      const animations = (chipsIn(view) as HTMLElement[]).map((chip) => chip.style.animation);
      expect(animations).toHaveLength(3);
      expect(animations.filter((animation) => animation === "none")).toHaveLength(1);
      expect(animations[0]).toBe("");
    });

    it("animates a second copy of a chip already shown", () => {
      const { view, mirror } = followerShowing("run /commit");
      const [shown] = chipsIn(view);

      mirror("run /commit then /commit");

      const [first, second] = chipsIn(view) as HTMLElement[];
      expect(first).toBe(shown);
      expect(second?.style.animation).toBe("");
    });

    it("keeps a chip that text is moved across", () => {
      const { view, mirror } = followerShowing("please check then /commit the whole thing");
      const [chip] = chipsIn(view);

      mirror("check then /commit the whole thing please");

      expect(chipsIn(view)).toEqual([chip]);
      expect(chipsIn(view)[0]).toBe(chip);
    });

    it("keeps an image chip between two edits made at once", () => {
      const { view, mirror } = followerShowing("look at /tmp/shot.png and then fix it");
      act(() =>
        view.dispatch({
          effects: addImageChip.of({
            from: 8,
            to: 21,
            filePath: "/tmp/shot.png",
            thumbnailUrl: "",
          }),
        })
      );
      const [chip] = chipsIn(view);
      expect(chip).toBeDefined();

      mirror("now look closely at /tmp/shot.png and fix it");

      expect(chipsIn(view)).toHaveLength(1);
      expect(chipsIn(view)[0]).toBe(chip);
      expect(view.state.field(imageChipField)).toMatchObject([{ from: 20, to: 33 }]);
    });

    it.each([
      ["at the end", "see ", ""],
      ["mid-draft", "see ", " and /commit it"],
    ])("adds an @file typed %s as one chip, once it is finished", (_, head, tail) => {
      const { view, mirror } = followerShowing(head + tail);
      const files = () => view.contentDOM.querySelectorAll(".cm-file-chip");

      for (let length = 1; length <= "@src/app".length; length++) {
        mirror(head + "@src/app".slice(0, length) + tail);
        expect([...files()].map((chip) => chip.textContent)).toEqual([]);
      }
      mirror(`${head}@src/app ${tail}`);
      const [chip] = files();
      expect(chip).toBeDefined();
      mirror(`${head}@src/app n${tail}`);

      expect(files()).toHaveLength(1);
      expect(files()[0]).toBe(chip);
    });

    it.each([
      ["becomes the primary", { isFleetPrimary: true }],
      ["leaves the fleet", {}],
    ])("shows a reference the primary left unfinished once the pane %s", (_, role) => {
      const { view, mirror, hook } = followerShowing("see ");
      mirror("see @src/ap");
      mirror("see @src/app");
      expect(chipsIn(view)).toHaveLength(0);

      hook.rerender(params({ ...role, value: "see @src/app" }));

      expect(chipsIn(view)).toHaveLength(1);
      expect(undoDepth(view.state)).toBe(0);
    });

    it("doesn't mark a command the primary is still typing as unknown", () => {
      const { view, mirror } = followerShowing("run ");
      const unknown = () => view.contentDOM.querySelector(".cm-slash-command-chip-invalid");

      mirror("run /");
      mirror("run /co");
      expect(unknown()).toBeNull();

      mirror("run /co ");
      expect(unknown()).not.toBeNull();
    });

    it.each(["look at @src/app.ts", "look\n@src/app.ts"])(
      "shows the chips of a whole draft that arrives at once: %j",
      (draft) => {
        const { view, mirror } = followerShowing("");

        mirror(draft);

        expect(chipsIn(view)).toHaveLength(1);
      }
    );

    it("leaves the caret where replacing the whole draft would", () => {
      const { view, mirror } = followerShowing("fix the");
      view.dispatch({ selection: { anchor: 7 } });
      mirror("fix the test");
      expect(view.state.selection.main.head).toBe(12);

      view.dispatch({ selection: { anchor: 3 } });
      mirror("fix the tests");
      expect(view.state.selection.main.head).toBe(0);
    });
  });

  it("clears resolution preview when primary but disabled", () => {
    render({ isFleetPrimary: true, disabled: true });
    expect(clear).toHaveBeenCalled();
  });
});
