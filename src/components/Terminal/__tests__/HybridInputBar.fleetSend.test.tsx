// @vitest-environment jsdom
/**
 * Enter in an armed pane's composer broadcasts to the fleet. Only the text that
 * went out leaves the draft: what was typed while the broadcast was on its way
 * stays, and a broadcast that reached no one leaves the draft alone (#14946).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const submitMock = vi.hoisted(() => vi.fn<(id: string, text: string) => Promise<void>>());
const submitWithImagesMock = vi.hoisted(() =>
  vi.fn<(id: string, text: string, imagePaths: string[]) => Promise<void>>()
);
// When set, the composer's fleet send is held here instead of broadcast, so a
// test can settle it at an exact point.
const heldFleetSend = vi.hoisted(() => ({
  capture: null as null | ((settle: () => void) => void),
}));
vi.mock("../composerFleetBroadcast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../composerFleetBroadcast")>();
  return {
    ...actual,
    tryComposerFleetBroadcast: (
      ...args: Parameters<typeof actual.tryComposerFleetBroadcast>
    ): boolean => {
      if (!heldFleetSend.capture) return actual.tryComposerFleetBroadcast(...args);
      heldFleetSend.capture(args[3]);
      return true;
    },
  };
});
vi.mock("@/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/clients")>();
  return {
    ...actual,
    terminalClient: {
      ...actual.terminalClient,
      submit: (id: string, text: string) => submitMock(id, text),
      submitWithImages: (id: string, text: string, imagePaths: string[]) =>
        submitWithImagesMock(id, text, imagePaths),
    },
  };
});

import { act, cleanup, render } from "@testing-library/react";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import type { PtyPanelData } from "@shared/types/panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorktreeStoreContext } from "@/contexts/WorktreeStoreContext";
import { createWorktreeStore, setCurrentViewStore } from "@/store/createWorktreeStore";
import { usePanelStore } from "@/store/panelStore";
import { subscribeDraftSettled, useTerminalInputStore } from "@/store/terminalInputStore";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import { subscribeFleetDraftHoldRelease } from "@/store/fleetDraftHoldRelease";
import { useFleetBroadcastProgressStore } from "@/store/fleetBroadcastProgressStore";
import { useFleetFailureStore } from "@/store/fleetFailureStore";
import { useFleetRunStore } from "@/store/fleetRunStore";
import {
  __resetFleetTargetOverridesStoreForTesting,
  useFleetTargetOverridesStore,
} from "@/store/fleetTargetOverridesStore";
import { initBuiltInPanelKinds } from "@/panels/registry";
import { useCommandHistoryStore } from "@/store/commandHistoryStore";
import { HybridInputBar, type HybridInputBarProps } from "../HybridInputBar";
import { addImageChip, readImageChipPaths } from "../inputEditorExtensions";
import { composerUploadSurface, trackUpload } from "../uploads/pendingUploads";

const WT_ID = "/repo/wt";
const originalElectron = Object.getOwnPropertyDescriptor(window, "electron");

// jsdom has no layout: CodeMirror measures text through Range rects it lacks.
const originalRangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
const originalRangeBounds = Range.prototype.getBoundingClientRect;
beforeAll(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterAll(() => {
  if (originalRangeRects)
    Object.defineProperty(Range.prototype, "getClientRects", originalRangeRects);
  else delete (Range.prototype as Partial<Range>).getClientRects;
  Range.prototype.getBoundingClientRect = originalRangeBounds;
});

function agent(id: string): PtyPanelData {
  return {
    id,
    title: id,
    kind: "terminal",
    cwd: WT_ID,
    cols: 120,
    rows: 40,
    worktreeId: WT_ID,
    location: "grid",
    hasPty: true,
    detectedAgentId: "claude",
    launchAgentId: "claude",
    agentState: "waiting",
    runtimeStatus: "running",
  } as PtyPanelData;
}

beforeEach(() => {
  initBuiltInPanelKinds();
  setCurrentViewStore(createWorktreeStore());
  const panels = [agent("term-1"), agent("term-2")];
  usePanelStore.setState({
    panelsById: Object.fromEntries(panels.map((p) => [p.id, p])),
    panelIds: panels.map((p) => p.id),
    panelIdsByWorktreeId: { [WT_ID]: panels.map((p) => p.id) },
    focusedId: "term-1",
  });
  useTerminalInputStore.setState({
    draftInputs: new Map(),
    fleetDraftHolds: new Map(),
    hybridInputAutoFocus: false,
    lastTypedAgentTarget: null,
  });
  useFleetArmingStore.setState({
    armedIds: new Set<string>(),
    armOrder: [],
    armOrderById: {},
    lastArmedId: null,
  });
  useFleetArmingStore.getState().armIds(["term-1", "term-2"]);
  useFleetBroadcastProgressStore.setState({
    completed: 0,
    total: 0,
    failed: 0,
    isActive: false,
    cancelled: false,
  });
  useFleetFailureStore.getState().clear();
  __resetFleetTargetOverridesStoreForTesting();
  useFleetRunStore.getState()._reset();
  submitMock.mockReset().mockResolvedValue(undefined);
  submitWithImagesMock.mockReset().mockResolvedValue(undefined);
  heldFleetSend.capture = null;
  Object.defineProperty(window, "electron", {
    configurable: true,
    writable: true,
    value: {
      notification: { playUiEvent: vi.fn().mockResolvedValue(undefined) },
      runHistory: { append: vi.fn().mockResolvedValue(undefined) },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useFleetArmingStore.setState({ armedIds: new Set(), armOrder: [], armOrderById: {} });
  useFleetRunStore.getState()._reset();
  if (originalElectron) Object.defineProperty(window, "electron", originalElectron);
  else delete (window as { electron?: unknown }).electron;
  document.body.innerHTML = "";
});

async function mount(props: Partial<HybridInputBarProps> = {}) {
  const onSend = vi.fn<HybridInputBarProps["onSend"]>(() => Promise.resolve(true));
  const result = render(
    <TooltipProvider>
      <WorktreeStoreContext.Provider value={createWorktreeStore()}>
        <HybridInputBar
          terminalId="term-1"
          cwd={WT_ID}
          agentId="claude"
          onSend={onSend}
          {...props}
        />
      </WorktreeStoreContext.Provider>
    </TooltipProvider>
  );
  await act(async () => {});
  const view = EditorView.findFromDOM(result.container.querySelector<HTMLElement>(".cm-editor")!)!;
  view.contentDOM.focus();

  const type = async (text: string) => {
    await act(async () => {
      const end = view.state.doc.length;
      view.dispatch({
        changes: { from: end, insert: text },
        selection: { anchor: end + text.length },
        userEvent: "input.type",
      });
    });
  };
  const pressEnter = async () => {
    await act(async () => {
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
    });
  };
  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const draft = (id: string) => useTerminalInputStore.getState().getDraftInput(id, undefined);
  return { view, onSend, type, pressEnter, settle, draft };
}

/** Holds every submit open until `release` lets them land. */
function holdSubmits() {
  const parked: Array<() => void> = [];
  submitMock.mockImplementation(() => new Promise<void>((resolve) => parked.push(resolve)));
  return {
    get count() {
      return parked.length;
    },
    release: () => {
      for (const resolve of parked.splice(0)) resolve();
    },
  };
}

describe("HybridInputBar's fleet send", () => {
  it("composes for the fleet when its only peer is another host's agent (#17182)", async () => {
    useFleetArmingStore.getState().armIds(["term-1"]);
    const remote = "host-fleet:studio:r-1";
    useFleetArmingStore.getState().armCrossHostTarget({
      key: remote,
      hostId: "studio",
      hostName: "Studio",
      terminalId: "r-1",
      title: "remote",
    });
    const fleetChrome = () => document.querySelector("[data-fleet-armed='true']");
    await mount();
    expect(fleetChrome()).not.toBeNull();

    act(() => useFleetArmingStore.getState().disarmCrossHostTarget(remote));
    expect(fleetChrome()).toBeNull();
  });

  it("claims no single-agent routing while typing to another host's agent too", async () => {
    Object.assign(window, { __DAINTREE_INITIAL_PROJECT__: { id: "proj-1" } });
    try {
      useFleetArmingStore.getState().armIds(["term-1"]);
      const remote = "host-fleet:studio:r-1";
      useFleetArmingStore.getState().armCrossHostTarget({
        key: remote,
        hostId: "studio",
        hostName: "Studio",
        terminalId: "r-1",
        title: "remote",
      });
      const prior = { terminalId: "term-2", workspaceId: "proj-1" };
      useTerminalInputStore.setState({ lastTypedAgentTarget: prior });
      const { type } = await mount();

      await type("to the fleet");
      expect(useTerminalInputStore.getState().lastTypedAgentTarget).toEqual(prior);

      act(() => useFleetArmingStore.getState().disarmCrossHostTarget(remote));
      await type(" and now just here");
      expect(useTerminalInputStore.getState().lastTypedAgentTarget).toMatchObject({
        terminalId: "term-1",
        workspaceId: "proj-1",
      });
    } finally {
      Reflect.deleteProperty(window, "__DAINTREE_INITIAL_PROJECT__");
    }
  });

  it("clears the draft once the broadcast has gone out", async () => {
    const { view, type, pressEnter, settle, onSend, draft } = await mount();
    await type("to everyone");
    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock.mock.calls.map(([id]) => id).sort()).toEqual(["term-1", "term-2"]);
    expect(view.state.doc.toString()).toBe("");
    expect(draft("term-1")).toBe("");
    expect(draft("term-2")).toBe("");
  });

  it("keeps what was typed while the broadcast was on its way, here and in the followers", async () => {
    const submits = holdSubmits();
    const { view, type, pressEnter, settle, draft } = await mount();
    try {
      await type("first");
      await pressEnter();
      await settle();
      expect(submits.count).toBe(2);

      await type(" and the next one");
    } finally {
      await act(async () => submits.release());
    }
    await settle();

    expect(view.state.doc.toString()).toBe("first and the next one");
    expect(draft("term-1")).toBe("first and the next one");
    expect(draft("term-2")).toBe("first and the next one");
  });

  it("keeps a write from outside that reached the draft but not yet the editor", async () => {
    let delivered: (() => void) | null = null;
    heldFleetSend.capture = (settle) => {
      delivered = settle;
    };
    const { view, type, pressEnter, settle, draft } = await mount();
    await type("first");
    await pressEnter();
    expect(delivered).not.toBeNull();

    // A handoff or dictation writes the store first and reaches the editor an
    // effect later; the broadcast settles in between.
    act(() => {
      const inputs = useTerminalInputStore.getState();
      inputs.setDraftInput("term-1", "first, then the logs", undefined);
      inputs.bumpExternalDraftRevision();
      expect(view.state.doc.toString()).toBe("first");
      delivered!();
      expect(draft("term-1")).toBe("first, then the logs");
    });
    await settle();

    expect(view.state.doc.toString()).toBe("first, then the logs");
    expect(draft("term-2")).toBe("first, then the logs");
  });

  it("keeps the draft when every target is excluded", async () => {
    useFleetTargetOverridesStore.getState().setSkipped("term-1", true);
    useFleetTargetOverridesStore.getState().setSkipped("term-2", true);
    const { view, type, pressEnter, settle, onSend, draft } = await mount();
    await type("not yet");
    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("not yet");
    expect(draft("term-1")).toBe("not yet");
    expect(draft("term-2")).toBe("not yet");
  });

  it.each([
    ["was unreachable", "EPIPE"],
    ["refused it for now", "ENOSPC: disk full"],
  ])("keeps the draft when every target %s", async (_, reason) => {
    submitMock.mockRejectedValue(new Error(reason));
    const { view, type, pressEnter, settle, draft } = await mount();
    await type("try again");
    await pressEnter();
    await settle();

    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(view.state.doc.toString()).toBe("try again");
    expect(draft("term-1")).toBe("try again");
    expect(draft("term-2")).toBe("try again");
  });

  // Enter on a `/` row runs it; the fleet gets it, as it gets a typed Enter (#14948).
  it("runs a slash command picked from the menu on every armed pane", async () => {
    const { view, type, pressEnter, settle, onSend, draft } = await mount();
    await type("/compa");
    await settle();
    expect(document.querySelector('[role="option"]')?.textContent).toContain("/compact");

    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock.mock.calls.sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ["term-1", "/compact"],
      ["term-2", "/compact"],
    ]);
    expect(view.state.doc.toString()).toBe("");
    expect(draft("term-1")).toBe("");
    expect(draft("term-2")).toBe("");
  });

  it("runs a slash command from the menu on every armed pane when Enter arrives as input", async () => {
    const { view, type, settle, onSend } = await mount();
    await type("/compa");
    await settle();

    await act(async () => {
      view.contentDOM.dispatchEvent(
        new InputEvent("beforeinput", { inputType: "insertLineBreak", cancelable: true })
      );
    });
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock.mock.calls.map(([id, text]) => `${id} ${text}`).sort()).toEqual([
      "term-1 /compact",
      "term-2 /compact",
    ]);
  });

  it.each([
    ["armed alone", "term-2"],
    ["not armed", "term-1"],
  ])("runs a slash command from the menu on this pane when it is %s", async (_, disarmed) => {
    useFleetArmingStore.getState().disarmId(disarmed);
    const { view, type, pressEnter, settle, onSend } = await mount();
    await type("/compa");
    await settle();

    await pressEnter();
    await settle();

    expect(submitMock).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toMatchObject({ text: "/compact" });
    expect(view.state.doc.toString()).toBe("");
  });

  it("runs a slash command from the menu on no pane when every target is excluded", async () => {
    useFleetTargetOverridesStore.getState().setSkipped("term-1", true);
    useFleetTargetOverridesStore.getState().setSkipped("term-2", true);
    const { view, type, pressEnter, settle, onSend, draft } = await mount();
    await type("/compa");
    await settle();
    expect(document.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      "/compact"
    );

    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("/compa");
    expect(draft("term-1")).toBe("/compa");
  });

  it("runs a slash command from the menu on no pane while an upload is on its way", async () => {
    let finishUpload!: () => void;
    const upload = trackUpload(
      composerUploadSurface("term-1"),
      "shot.png",
      () => new Promise<void>((resolve) => (finishUpload = resolve))
    );
    const { view, type, pressEnter, settle, onSend } = await mount();
    try {
      await type("/compa");
      await settle();
      expect(
        document.querySelector('[role="option"][aria-selected="true"]')?.textContent
      ).toContain("/compact");

      await pressEnter();
      await settle();

      expect(onSend).not.toHaveBeenCalled();
      expect(submitMock).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe("/compa");
    } finally {
      finishUpload();
      await upload;
    }
  });

  it("keeps what was typed while a slash command from the menu was on its way", async () => {
    const submits = holdSubmits();
    const { view, type, pressEnter, settle, draft } = await mount();
    try {
      await type("/compa");
      await settle();
      await pressEnter();
      await settle();
      expect(submits.count).toBe(2);

      await type(" then summarize");
    } finally {
      await act(async () => submits.release());
    }
    await settle();

    expect(submitMock.mock.calls.map(([, text]) => text)).toEqual(["/compact", "/compact"]);
    expect(view.state.doc.toString()).toBe("/compa then summarize");
    expect(draft("term-1")).toBe("/compa then summarize");
  });
});

/** Both armed panes' composers, as the grid mounts them. */
async function mountBoth() {
  const store = createWorktreeStore();
  const result = render(
    <TooltipProvider>
      <WorktreeStoreContext.Provider value={store}>
        {["term-1", "term-2"].map((id) => (
          <HybridInputBar
            key={id}
            terminalId={id}
            cwd={WT_ID}
            agentId="claude"
            onSend={() => Promise.resolve(true)}
          />
        ))}
      </WorktreeStoreContext.Provider>
    </TooltipProvider>
  );
  await act(async () => {});
  const views = [...result.container.querySelectorAll<HTMLElement>(".cm-editor")].map((el) =>
    EditorView.findFromDOM(el)!
  );
  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const type = async (view: EditorView, text: string) => {
    await act(async () => {
      const end = view.state.doc.length;
      view.dispatch({
        changes: { from: end, insert: text },
        selection: { anchor: end + text.length },
        userEvent: "input.type",
      });
    });
    await settle();
  };
  const pressEnter = async (view: EditorView) => {
    await act(async () => {
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
    });
    await settle();
  };
  const shown = () => ({
    editors: views.map((view) => view.state.doc.toString()),
    drafts: ["term-1", "term-2"].map((id) =>
      useTerminalInputStore.getState().getDraftInput(id, undefined)
    ),
  });
  return { views, type, pressEnter, settle, shown };
}

describe("HybridInputBar's fleet send settling after the user moved on (#18161)", () => {
  const EMPTY = { editors: ["", ""], drafts: ["", ""] };

  it("leaves the sent prompt in no pane when another armed pane was selected meanwhile", async () => {
    const submits = holdSubmits();
    const { views, type, pressEnter, settle, shown } = await mountBoth();
    try {
      await type(views[0]!, "to everyone");
      await pressEnter(views[0]!);
      expect(submits.count).toBe(2);
      act(() => usePanelStore.setState({ focusedId: "term-2" }));
      await settle();
    } finally {
      await act(async () => submits.release());
    }
    await settle();
    expect(shown()).toEqual(EMPTY);
  });

  it("says every pane's draft is settled, so a saved copy of the mirrored prompt goes too", async () => {
    const { views, type, pressEnter, shown } = await mountBoth();
    await type(views[0]!, "to everyone");
    const settled: string[] = [];
    const stop = subscribeDraftSettled((id) => settled.push(id));
    try {
      await pressEnter(views[0]!);
    } finally {
      stop();
    }
    expect(shown()).toEqual(EMPTY);
    expect([...new Set(settled)].sort()).toEqual(["term-1", "term-2"]);
  });

  it("leaves the sent prompt in no pane when the fleet was cleared meanwhile, as a project switch does", async () => {
    const stop = subscribeFleetDraftHoldRelease();
    const submits = holdSubmits();
    const { views, type, pressEnter, settle, shown } = await mountBoth();
    try {
      await type(views[0]!, "to everyone");
      await pressEnter(views[0]!);
      act(() => useFleetArmingStore.getState().clear());
      await settle();
    } finally {
      await act(async () => submits.release());
      stop();
    }
    await settle();
    expect(shown()).toEqual(EMPTY);
  });

  it.each(["private notes", "to everyone"])(
    "leaves a pane that left the fleet meanwhile its own draft (%s)",
    async (own) => {
      useTerminalInputStore.getState().setDraftInput("term-2", own, undefined);
      const stop = subscribeFleetDraftHoldRelease();
      const submits = holdSubmits();
      const { views, type, pressEnter, settle, shown } = await mountBoth();
      try {
        await type(views[0]!, "to");
        await type(views[0]!, " everyone");
        expect(shown().drafts).toEqual(["to everyone", "to everyone"]);
        await pressEnter(views[0]!);
        expect(submits.count).toBe(2);
        act(() => useFleetArmingStore.getState().clear());
        await settle();
        expect(shown().drafts).toEqual(["to everyone", own]);
      } finally {
        await act(async () => submits.release());
        stop();
      }
      await settle();
      expect(shown()).toEqual({ editors: ["", own], drafts: ["", own] });
    }
  );

  it("clears the panes still armed when the sender got its own draft back meanwhile", async () => {
    useFleetArmingStore.getState().clear();
    usePanelStore.setState((state) => ({
      panelsById: { ...state.panelsById, "term-3": agent("term-3") },
      panelIds: [...state.panelIds, "term-3"],
      panelIdsByWorktreeId: { [WT_ID]: [...state.panelIds, "term-3"] },
    }));
    const inputs = useTerminalInputStore.getState();
    // The sender followed another pane first, over a draft of its own.
    inputs.setDraftInput("term-1", "mine", undefined);
    const stop = subscribeFleetDraftHoldRelease();
    usePanelStore.setState({ focusedId: "term-2" });
    useFleetArmingStore.getState().armIds(["term-1", "term-2", "term-3"]);
    const submits = holdSubmits();
    const { views, type, pressEnter, settle, shown } = await mountBoth();
    try {
      await type(views[1]!, "to ");
      act(() => usePanelStore.setState({ focusedId: "term-1" }));
      await settle();
      await type(views[0]!, "everyone");
      await pressEnter(views[0]!);
      expect(submits.count).toBe(3);
      act(() => usePanelStore.setState({ focusedId: "term-2" }));
      await settle();
      act(() => useFleetArmingStore.getState().armIds(["term-2", "term-3"]));
      await settle();
      expect(shown().drafts).toEqual(["mine", "to everyone"]);
    } finally {
      await act(async () => submits.release());
      stop();
    }
    await settle();
    expect(shown()).toEqual({ editors: ["mine", ""], drafts: ["mine", ""] });
    expect(useTerminalInputStore.getState().getDraftInput("term-3", undefined)).toBe("");
  });

  it("clears the other panes of text sent before the sender's own draft was saved", async () => {
    const submits = holdSubmits();
    const { views, type, settle, shown } = await mountBoth();
    try {
      await type(views[0]!, "to everyone");
      await act(async () => {
        const view = views[0]!;
        view.dispatch({
          changes: { from: view.state.doc.length, insert: "!" },
          userEvent: "input.type",
        });
        expect(shown().drafts).toEqual(["to everyone", "to everyone!"]);
        runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      });
      await settle();
      expect(submits.count).toBe(2);
      act(() => usePanelStore.setState({ focusedId: "term-2" }));
      await settle();
    } finally {
      await act(async () => submits.release());
    }
    await settle();
    expect(shown()).toEqual(EMPTY);
  });

  it("clears a slash command picked from the menu out of the pane selected meanwhile", async () => {
    const submits = holdSubmits();
    const { views, type, pressEnter, settle, shown } = await mountBoth();
    try {
      views[0]!.contentDOM.focus();
      await type(views[0]!, "/compa");
      await pressEnter(views[0]!);
      expect(submitMock.mock.calls.map(([, text]) => text)).toEqual(["/compact", "/compact"]);
      act(() => usePanelStore.setState({ focusedId: "term-2" }));
      await settle();
      expect(shown().drafts).toEqual(["/compa", "/compa"]);
    } finally {
      await act(async () => submits.release());
    }
    await settle();
    expect(shown()).toEqual(EMPTY);
  });

  it("empties a composer rebuilt while its broadcast was on its way", async () => {
    const submits = holdSubmits();
    const first = await mount();
    await first.type("to everyone");
    await first.pressEnter();
    await first.settle();
    expect(submits.count).toBe(2);
    cleanup();
    const second = await mount();
    expect(second.view.state.doc.toString()).toBe("to everyone");
    await act(async () => submits.release());
    await second.settle();
    expect(second.view.state.doc.toString()).toBe("");
    expect(second.draft("term-1")).toBe("");
    expect(second.draft("term-2")).toBe("");
  });

  it("leaves the sent prompt in no pane when another pane was selected and the fleet then cleared", async () => {
    const stop = subscribeFleetDraftHoldRelease();
    const submits = holdSubmits();
    const { views, type, pressEnter, settle, shown } = await mountBoth();
    try {
      await type(views[0]!, "to everyone");
      await pressEnter(views[0]!);
      act(() => usePanelStore.setState({ focusedId: "term-2" }));
      await settle();
      act(() => useFleetArmingStore.getState().clear());
      await settle();
    } finally {
      await act(async () => submits.release());
      stop();
    }
    await settle();
    expect(shown()).toEqual(EMPTY);
  });
});

describe("HybridInputBar's fleet send in prompt history (#18419)", () => {
  const PROJECT_ID = "project-18419";
  const recorded = () =>
    useCommandHistoryStore
      .getState()
      .getProjectHistory(PROJECT_ID)
      .map((entry) => entry.prompt);

  beforeEach(() => {
    useCommandHistoryStore.setState({ history: {} });
  });

  it("records the draft the broadcast sent", async () => {
    const { type, pressEnter, settle } = await mount({ historyProjectId: PROJECT_ID });
    await type("to everyone, typed after the dictation");
    await pressEnter();
    await settle();

    expect(submitMock.mock.calls.map(([, text]) => text)).toEqual([
      "to everyone, typed after the dictation",
      "to everyone, typed after the dictation",
    ]);
    expect(recorded()).toEqual(["to everyone, typed after the dictation"]);
  });

  it("records what each agent was given when the fleet preview edited one's text", async () => {
    useFleetTargetOverridesStore
      .getState()
      .setPayloadOverride("term-2", "Check the logout redirect");
    const { type, pressEnter, settle } = await mount({ historyProjectId: PROJECT_ID });
    await type("Review the login redirect");
    await pressEnter();
    await settle();

    expect(recorded().sort()).toEqual(["Check the logout redirect", "Review the login redirect"]);
  });

  it("records only the edited text when the pane it was typed in is left out", async () => {
    useFleetTargetOverridesStore
      .getState()
      .setPayloadOverride("term-2", "Check the logout redirect");
    useFleetTargetOverridesStore.getState().setSkipped("term-1", true);
    const { type, pressEnter, settle } = await mount({ historyProjectId: PROJECT_ID });
    await type("Review the login redirect");
    await pressEnter();
    await settle();

    expect(submitMock.mock.calls).toEqual([["term-2", "Check the logout redirect"]]);
    expect(recorded()).toEqual(["Check the logout redirect"]);
  });

  it("records what reached the agents that took it when another refused", async () => {
    submitMock.mockImplementation((id) =>
      id === "term-2" ? Promise.reject(new Error("gone")) : Promise.resolve()
    );
    const { type, pressEnter, settle } = await mount({ historyProjectId: PROJECT_ID });
    await type("half the fleet");
    await pressEnter();
    await settle();

    expect(recorded()).toEqual(["half the fleet"]);
  });

  it("records nothing for a broadcast that reached no one", async () => {
    submitMock.mockRejectedValue(new Error("gone"));
    const { type, pressEnter, settle } = await mount({ historyProjectId: PROJECT_ID });
    await type("to nobody");
    await pressEnter();
    await settle();

    expect(submitMock).toHaveBeenCalled();
    expect(recorded()).toEqual([]);
  });

  it("records a slash command picked from the menu and run on every armed pane", async () => {
    const { type, pressEnter, settle, onSend } = await mount({ historyProjectId: PROJECT_ID });
    await type("/compa");
    await settle();
    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock.mock.calls.map(([id, text]) => `${id} ${text}`).sort()).toEqual([
      "term-1 /compact",
      "term-2 /compact",
    ]);
    expect(recorded()).toEqual(["/compact"]);
  });
});

describe("HybridInputBar's fleet send with context tokens (#14953)", () => {
  it("sends every pane the diff instead of the token", async () => {
    const getWorkingDiff = vi.fn(async (cwd: string) => `diff --git in ${cwd}`);
    Object.assign(window.electron, { git: { getWorkingDiff } });
    const { view, type, pressEnter, settle } = await mount();
    await type("Review @diff now");
    await pressEnter();
    await settle();

    expect(submitMock).toHaveBeenCalledTimes(2);
    for (const [, payload] of submitMock.mock.calls) {
      expect(payload).toContain(`diff --git in ${WT_ID}`);
      expect(payload).not.toContain("@diff");
    }
    expect(view.state.doc.toString()).toBe("");
  });

  it("keeps the draft and says why when the token would reach another host", async () => {
    useFleetArmingStore.getState().armCrossHostTarget({
      key: "host-fleet:studio:r-1",
      hostId: "studio",
      hostName: "Studio",
      terminalId: "r-1",
      title: "remote",
    });
    const { view, type, pressEnter, settle, draft, onSend } = await mount();
    await type("Review @diff now");
    await pressEnter();
    await settle();

    expect(submitMock).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("Review @diff now");
    expect(draft("term-1")).toBe("Review @diff now");
    expect(document.querySelector("[data-send-refused-caption]")?.textContent).toContain(
      "another host"
    );
    expect(document.querySelector("[role='status']")?.textContent).toContain("another host");

    await type(" please");
    expect(document.querySelector("[data-send-refused-caption]")).toBeNull();
  });
});

describe("HybridInputBar's fleet send with image chips (#15600)", () => {
  const IMAGE = "/tmp/daintree/shot.png";

  async function pasteImage(
    view: EditorView,
    at = view.state.doc.length,
    image = IMAGE
  ): Promise<void> {
    await act(async () => {
      view.dispatch({
        changes: { from: at, insert: image },
        effects: addImageChip.of({
          from: at,
          to: at + image.length,
          filePath: image,
          thumbnailUrl: "data:image/png;base64,",
        }),
        selection: { anchor: at + image.length },
      });
    });
  }

  function armRemote(): string {
    const key = "host-fleet:studio:r-1";
    useFleetArmingStore.getState().armCrossHostTarget({
      key,
      hostId: "studio",
      hostName: "Studio",
      terminalId: "r-1",
      title: "remote",
    });
    return key;
  }

  const sentWithImages = () =>
    submitWithImagesMock.mock.calls
      .map(([id, text, paths]) => ({ id, text, paths }))
      .sort((a, b) => a.id.localeCompare(b.id));

  it("attaches the draft's images on every armed pane", async () => {
    const { view, type, pressEnter, settle, onSend } = await mount();
    await type("look at ");
    await pasteImage(view);
    await type(" please");
    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(sentWithImages()).toEqual([
      { id: "term-1", text: `look at ${IMAGE} please`, paths: [IMAGE] },
      { id: "term-2", text: `look at ${IMAGE} please`, paths: [IMAGE] },
    ]);
    expect(view.state.doc.toString()).toBe("");
  });

  it("attaches each pane its images in the order its own text names them", async () => {
    const SECOND = "/tmp/daintree/a-second.png";
    useFleetTargetOverridesStore.getState().setPayloadOverride("term-2", `${SECOND} vs ${IMAGE}`);
    const { view, type, pressEnter, settle } = await mount();
    await type("compare ");
    await pasteImage(view);
    await type(" with ");
    await pasteImage(view, view.state.doc.length, SECOND);
    await pressEnter();
    await settle();

    expect(sentWithImages()).toEqual([
      { id: "term-1", text: `compare ${IMAGE} with ${SECOND}`, paths: [IMAGE, SECOND] },
      { id: "term-2", text: `${SECOND} vs ${IMAGE}`, paths: [SECOND, IMAGE] },
    ]);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("attaches nothing for a pane whose own text leaves the image out", async () => {
    useFleetTargetOverridesStore.getState().setPayloadOverride("term-2", "no picture for you");
    const { view, type, pressEnter, settle } = await mount();
    await type("look at ");
    await pasteImage(view);
    await pressEnter();
    await settle();

    expect(sentWithImages()).toEqual([{ id: "term-1", text: `look at ${IMAGE}`, paths: [IMAGE] }]);
    expect(submitMock.mock.calls).toEqual([["term-2", "no picture for you"]]);
  });

  it("keeps the draft and says why when the image would reach another host", async () => {
    useFleetArmingStore.getState().armCrossHostTarget({
      key: "host-fleet:studio:r-1",
      hostId: "studio",
      hostName: "Studio",
      terminalId: "r-1",
      title: "remote",
    });
    const remoteSubmit = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.electron, { hostMetrics: { submitFleet: remoteSubmit } });
    const { view, type, pressEnter, settle, draft, onSend } = await mount();
    await type("look at ");
    await pasteImage(view);
    await pressEnter();
    await settle();

    expect(remoteSubmit).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(submitWithImagesMock).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(`look at ${IMAGE}`);
    expect(draft("term-1")).toBe(`look at ${IMAGE}`);
    expect(document.querySelector("[data-send-refused-caption]")?.textContent).toContain(
      "another host"
    );
  });

  it("sends when the other host's agent is given text without the image", async () => {
    const remote = "host-fleet:studio:r-1";
    useFleetArmingStore.getState().armCrossHostTarget({
      key: remote,
      hostId: "studio",
      hostName: "Studio",
      terminalId: "r-1",
      title: "remote",
    });
    useFleetTargetOverridesStore.getState().setPayloadOverride(remote, "described in words");
    const remoteSubmit = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.electron, { hostMetrics: { submitFleet: remoteSubmit } });
    const { view, type, pressEnter, settle } = await mount();
    await type("look at ");
    await pasteImage(view);
    await pressEnter();
    await settle();

    expect(remoteSubmit).toHaveBeenCalledTimes(1);
    expect(remoteSubmit.mock.calls[0]![0]).toMatchObject({ text: "described in words" });
    expect(sentWithImages().map(({ id, paths }) => [id, paths])).toEqual([
      ["term-1", [IMAGE]],
      ["term-2", [IMAGE]],
    ]);
  });

  it("attaches the draft's images to a slash command picked from the menu", async () => {
    const { view, type, pressEnter, settle, onSend } = await mount();
    await type("/compa");
    await pasteImage(view, view.state.doc.length);
    await act(async () => {
      view.dispatch({ changes: { from: 6, insert: " " }, selection: { anchor: 6 } });
    });
    await settle();
    expect(document.querySelector('[role="option"]')?.textContent).toContain("/compact");

    await pressEnter();
    await settle();

    expect(onSend).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(sentWithImages()).toEqual([
      { id: "term-1", text: `/compact ${IMAGE}`, paths: [IMAGE] },
      { id: "term-2", text: `/compact ${IMAGE}`, paths: [IMAGE] },
    ]);
  });

  it("runs a slash command from the menu nowhere, and says why, when its image would reach another host", async () => {
    armRemote();
    const remoteSubmit = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.electron, { hostMetrics: { submitFleet: remoteSubmit } });
    const { view, type, pressEnter, settle, onSend, draft } = await mount();
    await type("/compa");
    await pasteImage(view, view.state.doc.length);
    await act(async () => {
      view.dispatch({ changes: { from: 6, insert: " " }, selection: { anchor: 6 } });
    });
    await settle();
    expect(document.querySelector('[role="option"]')?.textContent).toContain("/compact");

    await pressEnter();
    await settle();

    expect(remoteSubmit).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(submitWithImagesMock).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(`/compa ${IMAGE}`);
    expect(draft("term-1")).toBe(`/compa ${IMAGE}`);
    expect(readImageChipPaths(view)).toEqual([IMAGE]);
    expect(document.querySelector("[data-send-refused-caption]")?.textContent).toContain(
      "Images can't reach another host"
    );
  });

  it("attaches the draft's images to a slash command picked from the menu on this pane alone", async () => {
    useFleetArmingStore.getState().disarmId("term-2");
    const { view, type, pressEnter, settle, onSend } = await mount();
    await type("/compa");
    await pasteImage(view, view.state.doc.length);
    await act(async () => {
      view.dispatch({ changes: { from: 6, insert: " " }, selection: { anchor: 6 } });
    });
    await settle();

    await pressEnter();
    await settle();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]![0]).toMatchObject({
      text: `/compact ${IMAGE}`,
      imagePaths: [IMAGE],
    });
  });
});
