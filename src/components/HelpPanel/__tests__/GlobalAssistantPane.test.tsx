// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { primeRadix } from "@/components/ui/radix-loader";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GlobalAssistantView } from "@shared/types/ipc/help";

const host = vi.hoisted(() => ({ id: null as string | null }));
const canopy = vi.hoisted(() => ({ isOpen: false }));
/** The props the pane last gave the composer, so a test can press Enter or a key as the composer would. */
const composer = vi.hoisted(() => ({
  props: null as {
    isolated?: boolean;
    historyProjectId?: string;
    voiceTarget?: { panelId: string; projectId?: string; surface?: string };
    submitText: (text: string, imagePaths: readonly string[]) => Promise<boolean>;
    onSendKey: (key: string) => void;
  } | null,
}));
/** Every live pane api the pane made: its subject and the input stamp it types under. */
const apis = vi.hoisted(
  () =>
    [] as Array<{
      subject: unknown;
      stamp: unknown;
      disposed: boolean;
      terminalSubmit: ReturnType<typeof vi.fn>;
      terminalSendKey: ReturnType<typeof vi.fn>;
    }>
);
/** What the stream mock reports once it has mounted. */
const stream = vi.hoisted(() => ({
  state: { watchId: 1 as number | null, ended: false, secretPrompt: false },
}));

/** The live view's side of its menu, as the real pane hands it to the menu. */
const menuHandle = vi.hoisted(() => ({
  read: () => ({ selection: "", hoveredUrl: null, hoveredUrlPluginName: null }),
  copy: vi.fn(),
  copyClean: vi.fn(),
  paste: vi.fn(),
  redraw: vi.fn(),
  refocus: vi.fn(),
  openHoveredLink: vi.fn(),
  openLink: vi.fn(),
}));

const dispatchAction = vi.hoisted(() => vi.fn(() => Promise.resolve({ ok: true })));

vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: dispatchAction } }));
const copyTerminalId = vi.hoisted(() => vi.fn());
vi.mock("@/lib/terminalIdCopy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminalIdCopy")>()),
  copyTerminalId,
}));
vi.mock("@/clients/agentDefaultsClient", () => ({ agentDefaultsClient: { set: vi.fn() } }));

vi.mock("@/hooks/useHostConnection", () => ({ getViewHostId: () => host.id }));
vi.mock("@/store/canopyStore", () => ({
  useCanopyStore: (select: (state: { isOpen: boolean }) => unknown) => select(canopy),
}));
vi.mock("@/lib/viewCacheState", () => ({
  isProjectViewCached: () => false,
  subscribeProjectViewLifecycle: () => () => {},
}));
vi.mock("@/config/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/config/agents")>()),
  getAgentConfig: () => ({ name: "Claude Code" }),
}));
vi.mock("@/services/assistantSubject", () => ({
  assistantTerminalApi: (subject: unknown, stamp: unknown) => {
    const api = {
      subject,
      stamp,
      disposed: false,
      terminalSubmit: vi.fn(async () => {}),
      terminalSendKey: vi.fn(async () => {}),
      dispose: () => {
        api.disposed = true;
      },
    };
    apis.push(api);
    return api;
  },
}));
vi.mock("@/components/Canopy/CanopyTerminal", async () => {
  const { useEffect } = await import("react");
  const { CanopyTerminalMenu } = await import("@/components/Canopy/CanopyTerminalMenu");
  const handle = { current: menuHandle };
  return {
    // The stream opens as the real pane's does, once it has mounted, under the real menu.
    CanopyTerminal: ({
      runId,
      onStreamChange,
      menuExtras,
    }: {
      runId: string;
      onStreamChange?: (state: {
        watchId: number | null;
        ended: boolean;
        secretPrompt: boolean;
      }) => void;
      menuExtras?: import("@/components/Canopy/CanopyTerminalMenu").CanopyTerminalMenuExtras;
    }) => {
      useEffect(() => {
        onStreamChange?.(stream.state);
      }, [onStreamChange]);
      return (
        <CanopyTerminalMenu handle={handle} extras={menuExtras}>
          <div data-testid="global-terminal" data-run={runId} />
        </CanopyTerminalMenu>
      );
    },
  };
});
vi.mock("@/components/Terminal/HybridInputBar", () => ({
  HybridInputBar: (props: {
    disabled?: boolean;
    isolated?: boolean;
    historyProjectId?: string;
    submitText: (text: string, imagePaths: readonly string[]) => Promise<boolean>;
    onSendKey: (key: string) => void;
  }) => {
    composer.props = props;
    return <div data-testid="global-composer" data-disabled={String(props.disabled === true)} />;
  },
}));

/** The palette as the pane mounts it: the session it lists, and a pick of one row. */
vi.mock("../HelpPastSessionsPalette", () => ({
  HelpPastSessionsPalette: ({
    global,
  }: {
    global?: {
      slot: number;
      onPick: (session: {
        agentId: "claude";
        sessionId: string;
        title: string;
        updatedAt: number;
      }) => void;
    };
  }) => (
    <button
      type="button"
      data-testid="earlier-palette"
      data-slot={String(global?.slot)}
      onClick={() =>
        global?.onPick({
          agentId: "claude",
          sessionId: "conv-a",
          title: "Planning the release",
          updatedAt: 1,
        })
      }
    />
  ),
}));

const { GlobalAssistantPane } = await import("../GlobalAssistantPane");
const { useHelpPanelStore } = await import("@/store/helpPanelStore");
const { usePaletteStore } = await import("@/store/paletteStore");
const { useGlobalAssistantResumeConfirmStore } =
  await import("@/store/globalAssistantResumeConfirmStore");
const { usePluginContextMenuItemsStore, _resetPluginContextMenuItemsStoreForTest } =
  await import("@/store/pluginContextMenuItemsStore");

const subject = {
  hostId: "local",
  scope: { kind: "global" as const },
  terminalId: "g1",
  incarnation: 2,
};

function viewOf(patch: Partial<GlobalAssistantView> = {}): GlobalAssistantView {
  return {
    slot: 0,
    phase: "absent",
    pinnedAgentId: null,
    coordinating: false,
    keepRunning: false,
    occupied: false,
    generation: 0,
    agentId: null,
    terminalId: null,
    attachments: [],
    inputOwner: null,
    inputEpoch: 0,
    subject: null,
    agentState: null,
    ...patch,
  };
}

const running = (patch: Partial<GlobalAssistantView> = {}) =>
  viewOf({
    slot: 0,
    phase: "running",
    pinnedAgentId: null,
    occupied: true,
    generation: 1,
    agentId: "claude",
    terminalId: "g1",
    subject,
    ...patch,
  });

let listeners: Set<(state: GlobalAssistantView) => void>;

function makeHelp(initial: GlobalAssistantView, attachmentId: string) {
  return {
    attachGlobalAssistant: vi.fn(async () => ({ attachmentId, state: initial })),
    detachGlobalAssistant: vi.fn(async () => {}),
    ensureGlobalAssistant: vi.fn(async () => running({ inputOwner: attachmentId, inputEpoch: 1 })),
    claimGlobalAssistantInput: vi.fn(async () =>
      running({ inputOwner: attachmentId, inputEpoch: 5 })
    ),
    setGlobalAssistantInputEligible: vi.fn(async () => {}),
    restartGlobalAssistant: vi.fn(),
    discardGlobalAssistant: vi.fn(),
    cancelGlobalAssistantLaunch: vi.fn(async () => viewOf()),
    listGlobalAssistantSessions: vi.fn(async (): Promise<GlobalAssistantView[]> => [
      initial,
      viewOf({ slot: 1 }),
    ]),
    startNewGlobalAssistant: vi.fn(async (): Promise<GlobalAssistantView> => {
      throw new Error("no new session in this test");
    }),
    setGlobalAssistantCoordinator: vi.fn(async (): Promise<GlobalAssistantView[]> => []),
    setGlobalAssistantKeepRunning: vi.fn(async (keep: boolean): Promise<GlobalAssistantView> =>
      running({ keepRunning: keep })
    ),
    onGlobalAssistantChanged: vi.fn((callback: (state: GlobalAssistantView) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    }),
  };
}

let help: ReturnType<typeof makeHelp>;

function installHelp(initial: GlobalAssistantView, attachmentId = "a1") {
  listeners = new Set();
  help = makeHelp(initial, attachmentId);
  Object.assign(window, { electron: { help } });
}

function push(state: GlobalAssistantView) {
  act(() => {
    for (const listener of [...listeners]) listener(state);
  });
}

function renderPane(isVisible = true, newSessionAgentIds: readonly string[] = []) {
  // The panel header's slot, where the pane draws its agent and menu.
  const controls = document.createElement("div");
  document.body.appendChild(controls);
  const wrap = (visible: boolean) => (
    <TooltipProvider delayDuration={0}>
      <GlobalAssistantPane
        isVisible={visible}
        controlsHost={controls}
        onOpenDocs={vi.fn()}
        newSessionAgentIds={newSessionAgentIds}
      />
    </TooltipProvider>
  );
  const result = render(wrap(isVisible));
  return { ...result, rerenderVisible: (visible: boolean) => result.rerender(wrap(visible)) };
}

const flush = () => act(async () => {});

/** Long enough for the pane's per-frame focus attempts to land on their target. */
const FOCUS_ATTEMPT_WAIT_MS = 50;

/** A refusal as it arrives from main: an AppError's user message packed into `Error.message`. */
function refusedBy(code: string, userMessage: string): Error {
  return new Error(`[AppError|${code}|${encodeURIComponent(userMessage)}] internal detail`);
}

const failureBanner = () => screen.queryByTestId("help-global-send-failed");

/** Press Enter in the composer the way it does: through the pane's `submitText`. */
async function sendFromComposer(text = "hello", imagePaths: readonly string[] = []) {
  let accepted: boolean | undefined;
  await act(async () => {
    accepted = await composer.props?.submitText(text, imagePaths);
  });
  return accepted;
}

/** The next call of `method` stays pending until the test settles it. */
function holdNext(method: ReturnType<typeof vi.fn>) {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  method.mockImplementationOnce(
    () =>
      new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      })
  );
  return {
    accept: () => act(async () => resolve()),
    refuse: (error: unknown) => act(async () => reject(error)),
  };
}

/** Press Enter without waiting for main, as a send still on its way. */
function startSending(text = "hello"): () => Promise<boolean> {
  let sent: Promise<boolean> | undefined;
  act(() => {
    sent = composer.props?.submitText(text, []);
  });
  return () => sent!;
}

async function pressKey(key: string) {
  await act(async () => {
    composer.props?.onSendKey(key);
  });
}

async function renderOwned() {
  installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
  renderPane();
  await flush();
  return apis.at(-1)!;
}

describe("GlobalAssistantPane (#14454)", () => {
  beforeAll(async () => {
    await primeRadix();
  });

  beforeEach(() => {
    host.id = null;
    canopy.isOpen = false;
    composer.props = null;
    stream.state = { watchId: 1, ended: false, secretPrompt: false };
    apis.length = 0;
    useHelpPanelStore.setState({
      isOpen: true,
      globalSelected: true,
      globalTarget: null,
      globalSlot: 0,
      focusRequest: 0,
      globalFocusHandledThrough: -1,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("attaches to read and starts nothing until Start is pressed", async () => {
    installHelp(viewOf());
    renderPane();
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenCalledTimes(1);
    expect(help.ensureGlobalAssistant).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("help-global-start"));
    await flush();
    expect(help.ensureGlobalAssistant).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g1");
  });

  it("takes the keyboard when shown, unless a project switch brought it back (#16099)", async () => {
    const frames = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, FOCUS_ATTEMPT_WAIT_MS)));
    installHelp(viewOf());
    const shownByHand = renderPane();
    await flush();
    await frames();
    expect(document.activeElement).toBe(screen.getByTestId("help-global-start"));
    shownByHand.unmount();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();

    // As `applyWindowGlobalPanel` leaves it: the request it found counts as served.
    useHelpPanelStore.setState({ globalFocusHandledThrough: 0 });
    installHelp(viewOf());
    renderPane();
    await flush();
    await frames();
    expect(document.activeElement).toBe(document.body);

    // A request made after it still brings the keyboard here.
    act(() => useHelpPanelStore.getState().requestFocus());
    await frames();
    expect(document.activeElement).toBe(screen.getByTestId("help-global-start"));
  });

  it("lets its reader go when hidden or unmounted, and never ends the run", async () => {
    installHelp(running());
    const { rerenderVisible, unmount } = renderPane();
    await flush();
    rerenderVisible(false);
    await flush();
    expect(help.detachGlobalAssistant).toHaveBeenCalledWith("a1", 0);
    rerenderVisible(true);
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenCalledTimes(2);
    unmount();
    expect(help.detachGlobalAssistant).toHaveBeenCalledTimes(2);
    expect(help.discardGlobalAssistant).not.toHaveBeenCalled();
    expect(help.restartGlobalAssistant).not.toHaveBeenCalled();
    expect(help.ensureGlobalAssistant).not.toHaveBeenCalled();
  });

  it("lets go of an attachment that answers after the pane is gone", async () => {
    installHelp(running());
    let answer!: (value: { attachmentId: string; state: GlobalAssistantView }) => void;
    help.attachGlobalAssistant.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const { unmount } = renderPane();
    unmount();
    await act(async () => answer({ attachmentId: "late", state: running() }));
    expect(help.detachGlobalAssistant).toHaveBeenCalledWith("late", 0);
  });

  it("types only under the ownership it holds, and reopens the stream when that moves", async () => {
    installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
    renderPane();
    await flush();
    expect(apis.at(-1)?.stamp).toEqual({ attachmentId: "a1", inputEpoch: 3 });
    expect(screen.getByTestId("global-composer").getAttribute("data-disabled")).toBe("false");

    // Another window takes input: this pane reads only, on a fresh stream.
    push(running({ inputOwner: "b1", inputEpoch: 4 }));
    await flush();
    expect(apis.at(-2)?.disposed).toBe(true);
    expect(apis.at(-1)?.stamp).toBeUndefined();
    expect(screen.getByTestId("global-composer").getAttribute("data-disabled")).toBe("true");
    expect(screen.getByTestId("help-global-input-elsewhere").textContent).toContain(
      "Another window"
    );

    // Taking it back is explicit, and is a new ownership, not the old one.
    fireEvent.click(screen.getByTestId("help-global-take-input"));
    await flush();
    expect(help.claimGlobalAssistantInput).toHaveBeenCalledWith("a1", undefined, 0);
    expect(apis.at(-1)?.stamp).toEqual({ attachmentId: "a1", inputEpoch: 5 });
  });

  it("keeps its composer's draft apart and its prompts in the global assistant's own history", async () => {
    const { GLOBAL_ASSISTANT_HISTORY_ID } = await import("@/store/commandHistoryStore");
    installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
    renderPane();
    await flush();

    expect(composer.props?.isolated).toBe(true);
    expect(composer.props?.historyProjectId).toBe(GLOBAL_ASSISTANT_HISTORY_ID);
  });

  it("takes dictation under its own draft only while this window holds its input (#18401)", async () => {
    const {
      globalAssistantHoldsInput,
      resolveFocusedGlobalAssistantDictation,
      resolveGlobalAssistantDictation,
    } = await import("@/services/globalAssistantDictation");
    const { makeDraftKey } = await import("@/lib/draftKey");
    installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
    const { unmount } = renderPane();
    await flush();

    // Its own dictation id, the same key its isolated draft is kept under, of no project.
    const voiceTarget = composer.props?.voiceTarget;
    expect(voiceTarget?.surface).toBe("global-assistant");
    expect(voiceTarget?.projectId).toBeUndefined();
    expect(voiceTarget?.panelId).toBe(makeDraftKey("g1", "isolated-composer"));
    // The key finds it from inside the composer.
    expect(resolveFocusedGlobalAssistantDictation(screen.getByTestId("global-composer"))).toEqual(
      expect.objectContaining({ ok: true, target: voiceTarget })
    );
    expect(globalAssistantHoldsInput(voiceTarget!.panelId)).toBe(true);

    // Another window takes input: no dictation here, for the reason typing gives,
    // and one already going here stops.
    push(running({ inputOwner: "b1", inputEpoch: 4 }));
    await flush();
    expect(resolveGlobalAssistantDictation()).toEqual({
      ok: false,
      message: "Another window has this assistant's input.",
    });
    expect(globalAssistantHoldsInput(voiceTarget!.panelId)).toBe(false);
    // The key pressed on Take input says the same.
    expect(
      resolveFocusedGlobalAssistantDictation(screen.getByTestId("help-global-take-input"))
    ).toEqual({ ok: false, message: "Another window has this assistant's input." });
    push(running({ inputOwner: null, inputEpoch: 5 }));
    await flush();
    expect(resolveGlobalAssistantDictation()).toEqual({
      ok: false,
      message: "No window has this assistant's input.",
    });
    expect(globalAssistantHoldsInput(voiceTarget!.panelId)).toBe(false);

    // Taken back: it holds the input again.
    fireEvent.click(screen.getByTestId("help-global-take-input"));
    await flush();
    expect(globalAssistantHoldsInput(voiceTarget!.panelId)).toBe(true);

    unmount();
    expect(resolveGlobalAssistantDictation()).toBeNull();
    expect(globalAssistantHoldsInput(voiceTarget!.panelId)).toBe(false);
  });

  it("types under input main hands it when the holder goes, without asking (#16098)", async () => {
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    renderPane();
    await flush();
    push(running({ inputOwner: "a1", inputEpoch: 5 }));
    await flush();
    expect(apis.at(-1)?.stamp).toEqual({ attachmentId: "a1", inputEpoch: 5 });
    expect(screen.getByTestId("global-composer").getAttribute("data-disabled")).toBe("false");
    expect(screen.queryByTestId("help-global-input-elsewhere")).toBeNull();
    expect(help.claimGlobalAssistantInput).not.toHaveBeenCalled();
  });

  it("attaches behind Canopy as a view that can't type, and says when it can, still attached", async () => {
    canopy.isOpen = true;
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    const { rerenderVisible } = renderPane();
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();

    canopy.isOpen = false;
    rerenderVisible(true);
    await flush();
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledTimes(1);
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledWith("a1", true, 0);
    expect(help.attachGlobalAssistant).toHaveBeenCalledTimes(1);
    expect(help.detachGlobalAssistant).not.toHaveBeenCalled();

    canopy.isOpen = true;
    rerenderVisible(true);
    await flush();
    expect(help.setGlobalAssistantInputEligible).toHaveBeenLastCalledWith("a1", false, 0);
  });

  it("tells main of a change made while its attach was on its way", async () => {
    canopy.isOpen = true;
    installHelp(running());
    let answer!: (value: { attachmentId: string; state: GlobalAssistantView }) => void;
    help.attachGlobalAssistant.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const { rerenderVisible } = renderPane();
    await flush();
    canopy.isOpen = false;
    rerenderVisible(true);
    await flush();
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();
    await act(async () => answer({ attachmentId: "a1", state: running() }));
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledTimes(1);
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledWith("a1", true, 0);
  });

  it("attaches again as it can type now, not as it could when it let go", async () => {
    canopy.isOpen = true;
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    const { rerenderVisible } = renderPane();
    await flush();
    rerenderVisible(false);
    await flush();
    canopy.isOpen = false;
    rerenderVisible(true);
    await flush();
    expect(help.attachGlobalAssistant.mock.calls).toEqual([
      [false, 0],
      [true, 0],
    ]);
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();
  });

  it("tells main nothing when hidden in the same moment it could type again", async () => {
    canopy.isOpen = true;
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    const { rerenderVisible } = renderPane();
    await flush();
    canopy.isOpen = false;
    rerenderVisible(false);
    await flush();
    expect(help.detachGlobalAssistant).toHaveBeenCalledWith("a1", 0);
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();
  });

  it("tells main nothing when a change made during the attach is undone before it answers", async () => {
    canopy.isOpen = true;
    installHelp(running());
    let answer!: (value: { attachmentId: string; state: GlobalAssistantView }) => void;
    help.attachGlobalAssistant.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const { rerenderVisible } = renderPane();
    await flush();
    canopy.isOpen = false;
    rerenderVisible(true);
    await flush();
    canopy.isOpen = true;
    rerenderVisible(true);
    await flush();
    await act(async () => answer({ attachmentId: "a1", state: running() }));
    await flush();
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();
  });

  it("keeps one stream while input moves between other windows", async () => {
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    renderPane();
    await flush();
    const made = apis.length;
    push(running({ inputOwner: "c1", inputEpoch: 6 }));
    await flush();
    expect(apis.length).toBe(made);
  });

  it("says a chosen run ended rather than showing its successor, and starts nothing", async () => {
    useHelpPanelStore.setState({ globalTarget: { ...subject, incarnation: 1 } });
    installHelp(running());
    renderPane();
    await flush();
    expect(screen.queryByTestId("global-terminal")).toBeNull();
    expect(screen.getByTestId("help-global-show-current")).not.toBeNull();
    expect(help.ensureGlobalAssistant).not.toHaveBeenCalled();
    // It can't type to the successor it hides, so input nobody holds passes it
    // over, from the attach on: the chosen run isn't known to be running yet.
    expect(help.attachGlobalAssistant).toHaveBeenCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("help-global-show-current"));
    await flush();
    expect(useHelpPanelStore.getState().globalTarget).toBeNull();
    expect(screen.getByTestId("global-terminal")).not.toBeNull();
    expect(help.setGlobalAssistantInputEligible).toHaveBeenLastCalledWith("a1", true, 0);
  });

  it("offers no restart, stop or input for a successor hidden behind an ended run", async () => {
    useHelpPanelStore.setState({ globalTarget: { ...subject, incarnation: 1 } });
    installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
    renderPane();
    await flush();
    // The menu stays for docs; it offers nothing that would act on the hidden successor.
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    await screen.findByText("Open docs");
    expect(screen.queryByText("Clear conversation")).toBeNull();
    expect(screen.queryByText("Stop global assistant")).toBeNull();
    expect(screen.queryByTestId("help-global-take-input")).toBeNull();
  });

  it("follows the replacement after an explicit restart of the chosen run", async () => {
    useHelpPanelStore.setState({ globalTarget: subject });
    installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
    help.restartGlobalAssistant.mockResolvedValue(
      running({ generation: 8, subject: { ...subject, terminalId: "g2" }, terminalId: "g2" })
    );
    renderPane();
    await flush();
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Clear conversation"));
    fireEvent.click(await screen.findByRole("button", { name: "Clear conversation" }));
    await flush();
    expect(useHelpPanelStore.getState().globalTarget).toBeNull();
    expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g2");
  });

  it("keeps restart and stop for a run whose terminal couldn't be brought back", async () => {
    installHelp(running({ subject: null, inputOwner: "a1", inputEpoch: 3 }));
    renderPane();
    await flush();
    expect(screen.queryByTestId("global-terminal")).toBeNull();
    expect(screen.getByTestId("help-global-more")).not.toBeNull();
  });

  it("shows the chosen run when it is the one running", async () => {
    useHelpPanelStore.setState({ globalTarget: subject });
    installHelp(running());
    renderPane();
    await flush();
    expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g1");
    // Seen running, the chosen run can take input nobody holds.
    expect(help.attachGlobalAssistant).toHaveBeenCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledWith("a1", true, 0);
  });

  it("attaches again behind a chosen run as unable to type until main shows it running", async () => {
    useHelpPanelStore.setState({ globalTarget: subject });
    installHelp(running());
    const { rerenderVisible } = renderPane();
    await flush();
    expect(help.setGlobalAssistantInputEligible.mock.calls).toEqual([["a1", true, 0]]);

    // The run it last saw is no evidence of the run now: it asks as unable to
    // type, and says it can once the answer shows the chosen run still going.
    rerenderVisible(false);
    await flush();
    rerenderVisible(true);
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenLastCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible.mock.calls).toEqual([
      ["a1", true, 0],
      ["a1", true, 0],
    ]);

    // Replaced while the pane looked away: it never says it can type to the successor.
    rerenderVisible(false);
    await flush();
    help.attachGlobalAssistant.mockImplementationOnce(async () => ({
      attachmentId: "a2",
      state: running({ subject: { ...subject, incarnation: 3 } }),
    }));
    rerenderVisible(true);
    await flush();
    expect(help.attachGlobalAssistant).toHaveBeenLastCalledWith(false, 0);
    expect(help.setGlobalAssistantInputEligible).toHaveBeenCalledTimes(2);
  });

  it("attaches nothing from a window bound to another host", async () => {
    host.id = "studio";
    installHelp(running());
    renderPane();
    await flush();
    expect(help.attachGlobalAssistant).not.toHaveBeenCalled();
  });

  it("confirms a restart against the run it was asked about", async () => {
    installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
    help.restartGlobalAssistant.mockResolvedValue(running({ generation: 8 }));
    renderPane();
    await flush();
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Clear conversation"));
    expect(help.restartGlobalAssistant).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Clear conversation" }));
    await flush();
    expect(help.restartGlobalAssistant).toHaveBeenCalledWith(7, 0);
  });

  it("confirms a stop without claiming the conversation is gone or in past sessions (#14979)", async () => {
    installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
    help.discardGlobalAssistant.mockResolvedValue(true);
    renderPane();
    await flush();
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Stop global assistant"));
    const body = (await screen.findByRole("alertdialog")).textContent ?? "";
    // The transcript stays in the agent's own store, and the global assistant has
    // no picker to resume it from: neither "discarded" nor "past sessions" holds.
    expect(body).not.toMatch(/discard|delet|past session/i);
    expect(body).toContain("new conversation");
    expect(help.discardGlobalAssistant).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Stop global assistant" }));
    await flush();
    expect(help.discardGlobalAssistant).toHaveBeenCalledWith(7, 0, true, null);
  });

  it("says no session takes over only once every session is known (#18322)", async () => {
    const lone = running({ generation: 7, coordinating: true });
    installHelp(lone);
    help.listGlobalAssistantSessions.mockResolvedValue([
      lone,
      viewOf({ slot: 1 }),
      viewOf({ slot: 2 }),
    ]);
    help.discardGlobalAssistant.mockResolvedValue(true);
    renderPane();
    await flush();
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Stop global assistant"));
    fireEvent.click(await screen.findByRole("button", { name: "Stop global assistant" }));
    await flush();
    expect(help.discardGlobalAssistant).toHaveBeenLastCalledWith(7, 0, true, null);
    cleanup();

    // The listing failed: what else is open is unknown, so nothing is claimed.
    installHelp(lone);
    help.listGlobalAssistantSessions.mockRejectedValue(new Error("unreadable"));
    help.discardGlobalAssistant.mockResolvedValue(true);
    renderPane();
    await flush();
    fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByText("Stop global assistant"));
    fireEvent.click(await screen.findByRole("button", { name: "Stop global assistant" }));
    await flush();
    expect(help.discardGlobalAssistant.mock.lastCall).toEqual([7, 0, true]);
  });

  describe("while it starts (#16603)", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const cancelButton = () => screen.queryByRole("button", { name: "Cancel" });
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    /** The options Start was focused with, by whatever focused it. */
    function startFocusOptions(focus: ReturnType<typeof vi.spyOn>) {
      const start = screen.getByTestId("help-global-start");
      const at = focus.mock.contexts.indexOf(start);
      return at === -1 ? undefined : focus.mock.calls[at]![0];
    }
    /** A launch long enough for Cancel, with Cancel's answer held until the test gives it. */
    async function heldCancel() {
      vi.useFakeTimers();
      installHelp(viewOf({ phase: "launching", generation: 4, agentId: "claude" }));
      let answer!: (state: GlobalAssistantView) => void;
      help.cancelGlobalAssistantLaunch.mockImplementationOnce(
        () => new Promise<GlobalAssistantView>((resolve) => (answer = resolve))
      );
      const pane = renderPane();
      await flush();
      advance(5_000);
      return { pane, answer: (state: GlobalAssistantView) => act(async () => answer(state)) };
    }

    it("offers Cancel once the wait runs long, and stops that launch without forgetting the conversation", async () => {
      vi.useFakeTimers();
      installHelp(viewOf({ phase: "launching", generation: 4, agentId: "claude" }));
      renderPane();
      await flush();
      expect(cancelButton()).toBeNull();

      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      // Cancel holds the keyboard, and loses it as the launch goes.
      act(() => cancelButton()!.focus());
      fireEvent.click(cancelButton()!);
      await flush();
      expect(help.cancelGlobalAssistantLaunch).toHaveBeenCalledWith(4, 0);
      expect(help.discardGlobalAssistant).not.toHaveBeenCalled();
      expect(help.restartGlobalAssistant).not.toHaveBeenCalled();
      advance(50);
      expect(document.activeElement).toBe(screen.getByTestId("help-global-start"));
    });

    it("hands a click's Cancel on to Start without a ring", async () => {
      const { answer } = await heldCancel();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      try {
        // jsdom reads a dispatched click as a pointer press, as Chromium does.
        act(() => cancelButton()!.focus());
        fireEvent.click(cancelButton()!);
        push(viewOf({ generation: 5 }));
        await answer(viewOf({ generation: 5 }));
        advance(50);
        expect(startFocusOptions(focus)).toMatchObject({ focusVisible: false });
      } finally {
        focus.mockRestore();
      }
    });

    it("waits for the launching state to go when main answers before it has", async () => {
      const { answer } = await heldCancel();
      act(() => cancelButton()!.focus());
      fireEvent.click(cancelButton()!);
      // Answered while every view still shows the launch: Cancel keeps the keyboard a frame or two.
      await answer(viewOf({ phase: "launching", generation: 4, agentId: "claude" }));
      advance(20);
      expect(document.activeElement).toBe(cancelButton());
      push(viewOf({ generation: 5 }));
      advance(50);
      expect(document.activeElement).toBe(screen.getByTestId("help-global-start"));
    });

    it("moves no keyboard once the pane is gone, as a switch to a project leaves it", async () => {
      const { pane, answer } = await heldCancel();
      const { focusRequest } = useHelpPanelStore.getState();
      act(() => cancelButton()!.focus());
      fireEvent.click(cancelButton()!);
      pane.unmount();
      await answer(viewOf({ generation: 5 }));
      advance(200);
      expect(useHelpPanelStore.getState().focusRequest).toBe(focusRequest);
      expect(document.activeElement).toBe(document.body);
    });

    it("leaves the keyboard where it went if it moved on before the launch stopped", async () => {
      vi.useFakeTimers();
      installHelp(viewOf({ phase: "launching", generation: 4, agentId: "claude" }));
      const elsewhere = document.createElement("button");
      document.body.appendChild(elsewhere);
      try {
        let answerCancel!: (state: GlobalAssistantView) => void;
        help.cancelGlobalAssistantLaunch.mockImplementationOnce(
          () => new Promise<GlobalAssistantView>((resolve) => (answerCancel = resolve))
        );
        renderPane();
        await flush();
        act(() => {
          vi.advanceTimersByTime(5_000);
        });
        act(() => cancelButton()!.focus());
        fireEvent.click(cancelButton()!);
        act(() => elsewhere.focus());
        push(viewOf({ generation: 5 }));
        await act(async () => answerCancel(viewOf({ generation: 5 })));
        act(() => {
          vi.advanceTimersByTime(50);
        });
        expect(document.activeElement).toBe(elsewhere);
      } finally {
        elsewhere.remove();
      }
    });

    it("says nothing went wrong when the launch it asked for is cancelled, but says why one failed", async () => {
      installHelp(viewOf());
      help.ensureGlobalAssistant.mockRejectedValueOnce(
        new Error("[AppError|CANCELLED] The global assistant was stopped while starting.")
      );
      renderPane();
      await flush();
      fireEvent.click(screen.getByTestId("help-global-start"));
      await flush();
      expect(screen.queryByText(/stopped while starting|didn't start/)).toBeNull();
      expect(screen.getByTestId("help-global-start")).toBeTruthy();

      help.ensureGlobalAssistant.mockRejectedValueOnce(
        refusedBy("INTERNAL", "Its agent couldn't be found.")
      );
      fireEvent.click(screen.getByTestId("help-global-start"));
      await flush();
      expect(screen.getByText("Its agent couldn't be found.")).toBeTruthy();
    });

    it("offers Start again once a launch is cancelled anywhere, before that launch has wound down", async () => {
      installHelp(viewOf({ generation: 2 }));
      const first = holdNext(help.ensureGlobalAssistant);
      let answerSecond!: (state: GlobalAssistantView) => void;
      help.ensureGlobalAssistant.mockImplementationOnce(
        () => new Promise<GlobalAssistantView>((resolve) => (answerSecond = resolve))
      );
      renderPane();
      await flush();
      const startButton = () => screen.getByTestId("help-global-start") as HTMLButtonElement;
      fireEvent.click(startButton());
      await flush();
      expect(startButton().disabled).toBe(true);
      push(viewOf({ phase: "launching", generation: 2, agentId: "claude" }));
      expect(screen.queryByTestId("help-global-start")).toBeNull();

      // Cancelled from another window: main moves on while this Start is still answering.
      push(viewOf({ generation: 3 }));
      expect(startButton().disabled).toBe(false);
      fireEvent.click(startButton());
      await flush();
      expect(help.ensureGlobalAssistant).toHaveBeenCalledTimes(2);
      expect(startButton().disabled).toBe(true);

      // The first Start answering at last neither shows an error nor frees the second's guard.
      await first.refuse(
        new Error("[AppError|CANCELLED] The global assistant was stopped while starting.")
      );
      expect(screen.queryByText(/stopped while starting|didn't start/)).toBeNull();
      expect(startButton().disabled).toBe(true);

      await act(async () =>
        answerSecond(running({ generation: 3, inputOwner: "a1", inputEpoch: 1 }))
      );
      expect(screen.getByTestId("global-terminal")).toBeTruthy();
    });

    it("says in main's words why it couldn't attach", async () => {
      installHelp(viewOf());
      help.attachGlobalAssistant.mockRejectedValueOnce(
        refusedBy("UNSUPPORTED", "Global assistants aren't available here.")
      );
      renderPane();
      await flush();
      expect(screen.getByText("Global assistants aren't available here.")).toBeTruthy();
    });
  });

  describe("a refused send or key (#14977)", () => {
    it("says why a refused message didn't go, and that the draft is still there", async () => {
      const api = await renderOwned();
      expect(failureBanner()).toBeNull();
      api.terminalSubmit.mockRejectedValueOnce(
        refusedBy("PERMISSION", "Another window has this assistant's input.")
      );

      expect(await sendFromComposer()).toBe(false);
      expect(api.terminalSubmit).toHaveBeenCalledTimes(1);
      const banner = failureBanner()!;
      expect(banner.getAttribute("role")).toBe("status");
      expect(banner.textContent).toContain("Couldn't send to assistant");
      expect(banner.textContent).toContain("Another window has this assistant's input.");
      expect(banner.textContent).toContain("Your message is still in the box; press Enter");
      expect(banner.textContent).not.toContain("internal detail");
    });

    it("shows the words of a plain rejection and a fallback for one with none", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("That agent isn't running any more."));
      await sendFromComposer();
      expect(failureBanner()!.textContent).toContain("That agent isn't running any more.");

      api.terminalSubmit.mockRejectedValueOnce(undefined);
      await sendFromComposer();
      expect(failureBanner()!.textContent).toContain("The assistant didn't take it.");

      api.terminalSubmit.mockRejectedValueOnce(new Error("   "));
      await sendFromComposer();
      expect(failureBanner()!.textContent).toContain("The assistant didn't take it.");
    });

    it("clears on an accepted send, which still carries its images", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      expect(failureBanner()).not.toBeNull();

      expect(await sendFromComposer("again", ["/tmp/a.png"])).toBe(true);
      expect(failureBanner()).toBeNull();
      expect(api.terminalSubmit).toHaveBeenLastCalledWith(1, "again", ["/tmp/a.png"]);
    });

    it("clears a key's banner once a message is accepted", async () => {
      const api = await renderOwned();
      api.terminalSendKey.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await pressKey("escape");
      expect(failureBanner()).not.toBeNull();

      const held = holdNext(api.terminalSubmit);
      const sent = startSending();
      expect(failureBanner()).not.toBeNull();
      await held.accept();
      expect(await sent()).toBe(true);
      expect(failureBanner()).toBeNull();
    });

    it("says a refused key didn't go, without claiming a draft", async () => {
      const api = await renderOwned();
      api.terminalSendKey.mockRejectedValueOnce(
        refusedBy("NOT_FOUND", "That assistant isn't running any more.")
      );

      await pressKey("escape");
      const banner = failureBanner()!;
      expect(banner.textContent).toContain("Couldn't send key to assistant");
      expect(banner.textContent).toContain("That assistant isn't running any more.");
      expect(banner.textContent).not.toContain("still in the box");

      await pressKey("up");
      expect(failureBanner()).toBeNull();
      expect(api.terminalSendKey).toHaveBeenLastCalledWith(1, "up");
    });

    it("keeps an unsent message's banner through a key that goes", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      await pressKey("down");
      expect(api.terminalSendKey).toHaveBeenCalledTimes(1);
      expect(failureBanner()!.textContent).toContain("Couldn't send to assistant");
    });

    it("lets a newer refusal stand when an older send settles after it", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSubmit);
      const first = startSending("one");
      api.terminalSubmit.mockRejectedValueOnce(new Error("Newer."));
      await sendFromComposer("two");
      expect(failureBanner()!.textContent).toContain("Newer.");

      await older.refuse(new Error("Older."));
      expect(await first()).toBe(false);
      expect(failureBanner()!.textContent).toContain("Newer.");
      expect(failureBanner()!.textContent).not.toContain("Older.");
    });

    it("keeps a newer refusal when an older send turns out to have gone", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSubmit);
      const first = startSending("one");
      api.terminalSubmit.mockRejectedValueOnce(new Error("Newer."));
      await sendFromComposer("two");

      await older.accept();
      expect(await first()).toBe(true);
      expect(failureBanner()!.textContent).toContain("Newer.");
    });

    it("lets a newer send that went hold off an older refusal", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSubmit);
      const first = startSending("one");
      expect(await sendFromComposer("two")).toBe(true);

      await older.refuse(new Error("Too late."));
      expect(await first()).toBe(false);
      expect(failureBanner()).toBeNull();
    });

    it("keeps a newer key refusal when an older key turns out to have gone", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSendKey);
      await pressKey("up");
      api.terminalSendKey.mockRejectedValueOnce(new Error("Newer."));
      await pressKey("down");
      expect(failureBanner()!.textContent).toContain("Newer.");

      await older.accept();
      expect(failureBanner()!.textContent).toContain("Newer.");
    });

    it("keeps a newer key refusal when an older key is refused after it", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSendKey);
      await pressKey("up");
      api.terminalSendKey.mockRejectedValueOnce(new Error("Newer."));
      await pressKey("down");

      await older.refuse(new Error("Older."));
      expect(failureBanner()!.textContent).toContain("Newer.");
      expect(failureBanner()!.textContent).not.toContain("Older.");
    });

    it("lets a newer key that went hold off an older key's refusal", async () => {
      const api = await renderOwned();
      const older = holdNext(api.terminalSendKey);
      await pressKey("up");
      await pressKey("down");
      expect(api.terminalSendKey).toHaveBeenCalledTimes(2);

      await older.refuse(new Error("Too late."));
      expect(failureBanner()).toBeNull();
    });

    it("keeps a message's attempts apart from a key's", async () => {
      const api = await renderOwned();
      const held = holdNext(api.terminalSubmit);
      const sent = startSending();
      api.terminalSendKey.mockRejectedValueOnce(new Error("Key trouble."));
      await pressKey("escape");
      expect(failureBanner()!.textContent).toContain("Key trouble.");

      // The message is still its own newest: it went, so the draft and every banner are done.
      await held.accept();
      expect(await sent()).toBe(true);
      expect(failureBanner()).toBeNull();
    });

    it("keeps an unsent message's banner when a key is refused after it", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Message trouble."));
      await sendFromComposer();
      api.terminalSendKey.mockRejectedValueOnce(new Error("Key trouble."));
      await pressKey("escape");

      const banner = failureBanner()!;
      expect(banner.textContent).toContain("Couldn't send to assistant");
      expect(banner.textContent).toContain("Message trouble.");
      await pressKey("up");
      expect(failureBanner()!.textContent).toContain("Message trouble.");
    });

    it("drops the old banner while the next send is on its way", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      expect(failureBanner()).not.toBeNull();

      api.terminalSubmit.mockImplementationOnce(() => new Promise(() => {}));
      act(() => {
        void composer.props?.submitText("again", []);
      });
      expect(failureBanner()).toBeNull();
    });

    it("keeps the refusal when input moves, and points at taking it back", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(
        refusedBy("PERMISSION", "Another window has this assistant's input.")
      );
      await sendFromComposer();

      push(running({ inputOwner: "b1", inputEpoch: 4 }));
      await flush();
      expect(apis.at(-1)).not.toBe(api);
      const banner = failureBanner()!;
      expect(banner.textContent).toContain("Another window has this assistant's input.");
      expect(banner.textContent).toContain("take input to send it again");
      expect(screen.getByTestId("help-global-take-input")).not.toBeNull();

      fireEvent.click(screen.getByTestId("help-global-take-input"));
      await flush();
      expect(failureBanner()!.textContent).toContain("press Enter to try again");
    });

    it("lands a refusal that arrives after input moved", async () => {
      const api = await renderOwned();
      const held = holdNext(api.terminalSubmit);
      const sent = startSending();
      push(running({ inputOwner: "b1", inputEpoch: 4 }));
      await flush();
      expect(api.disposed).toBe(true);
      expect(apis.at(-1)).not.toBe(api);

      await held.refuse(refusedBy("PERMISSION", "Another window has this assistant's input."));
      expect(await sent()).toBe(false);
      expect(failureBanner()!.textContent).toContain("Another window has this assistant's input.");
    });

    it.each([
      ["a different terminal", { terminalId: "g2", incarnation: 2 }],
      ["a new incarnation of the same terminal", { terminalId: "g1", incarnation: 3 }],
    ])("forgets the refusal once the run becomes %s", async (_name, next) => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      expect(failureBanner()).not.toBeNull();

      // Nothing else about the session moves, so only the run's identity can drop it.
      push(
        running({
          terminalId: next.terminalId,
          subject: { ...subject, ...next },
          inputOwner: "a1",
          inputEpoch: 3,
        })
      );
      await flush();
      expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe(next.terminalId);
      expect(failureBanner()).toBeNull();
    });

    it("ignores what a replaced run's send settles with", async () => {
      const api = await renderOwned();
      const held = holdNext(api.terminalSubmit);
      const sent = startSending();

      push(
        running({
          terminalId: "g2",
          subject: { ...subject, terminalId: "g2" },
          inputOwner: "a1",
          inputEpoch: 3,
        })
      );
      await flush();
      apis.at(-1)!.terminalSendKey.mockRejectedValueOnce(new Error("New run trouble."));
      await pressKey("escape");
      expect(failureBanner()!.textContent).toContain("New run trouble.");

      await held.refuse(new Error("Old run trouble."));
      expect(await sent()).toBe(false);
      expect(failureBanner()!.textContent).toContain("New run trouble.");
    });

    const TAKE_INPUT = "Your message is still in the box; take input to send it again.";
    const KEPT = "Your message is still in the box.";
    const nowhereToType = [
      [
        "another window holds input",
        { inputOwner: "b1" },
        {},
        "Another window has this assistant's input.",
        TAKE_INPUT,
      ],
      [
        "no window holds input",
        { inputOwner: null },
        {},
        "No window has this assistant's input.",
        TAKE_INPUT,
      ],
      [
        "the stream ended",
        { inputOwner: "a1" },
        { watchId: null, ended: true },
        "That assistant isn't running any more.",
        KEPT,
      ],
      [
        "the stream is still opening",
        { inputOwner: "a1" },
        { watchId: null, ended: false },
        "The assistant's terminal isn't ready yet.",
        KEPT,
      ],
    ] as const;

    async function renderWhereNothingTypes(
      owner: { inputOwner: string | null },
      streamState: Partial<typeof stream.state>
    ) {
      stream.state = { ...stream.state, ...streamState };
      installHelp(running({ ...owner, inputEpoch: 3 }));
      renderPane();
      await flush();
      return apis.at(-1)!;
    }

    it.each(nowhereToType)(
      "says why a message can't go when %s, without calling main",
      async (_name, owner, streamState, reason, recovery) => {
        const api = await renderWhereNothingTypes(owner, streamState);
        expect(await sendFromComposer()).toBe(false);
        expect(failureBanner()!.textContent).toContain("Couldn't send to assistant");
        expect(failureBanner()!.textContent).toContain(reason);
        expect(failureBanner()!.textContent).toContain(recovery);
        expect(failureBanner()!.textContent).not.toContain("press Enter");
        expect(api.terminalSubmit).not.toHaveBeenCalled();
        expect(api.terminalSendKey).not.toHaveBeenCalled();
      }
    );

    it.each(nowhereToType)(
      "says why a key can't go when %s, without calling main",
      async (_name, owner, streamState, reason) => {
        const api = await renderWhereNothingTypes(owner, streamState);
        await pressKey("escape");
        expect(failureBanner()!.textContent).toContain("Couldn't send key to assistant");
        expect(failureBanner()!.textContent).toContain(reason);
        expect(api.terminalSubmit).not.toHaveBeenCalled();
        expect(api.terminalSendKey).not.toHaveBeenCalled();
      }
    );

    it("sends nothing to a terminal asking for a secret, and takes no dictation (#18401)", async () => {
      const { globalAssistantHoldsInput } = await import("@/services/globalAssistantDictation");
      stream.state = { watchId: 1, ended: false, secretPrompt: true };
      const api = await renderOwned();
      expect(await sendFromComposer("hunter2")).toBe(false);
      expect(api.terminalSubmit).not.toHaveBeenCalled();
      expect(failureBanner()!.textContent).toContain("asking for a secret");
      expect(globalAssistantHoldsInput(composer.props!.voiceTarget!.panelId)).toBe(false);
    });

    it("forwards the stream the pane is reading", async () => {
      stream.state = { watchId: 7, ended: false, secretPrompt: false };
      const api = await renderOwned();
      await sendFromComposer("hello");
      await pressKey("up");
      expect(api.terminalSubmit).toHaveBeenCalledWith(7, "hello", undefined);
      expect(api.terminalSendKey).toHaveBeenCalledWith(7, "up");
    });

    it("points at Enter only while the composer would take it", async () => {
      const api = await renderOwned();
      api.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      expect(failureBanner()!.textContent).toContain("press Enter to try again");
      cleanup();

      // A terminal asking for a secret takes no composer input, but the draft is still kept.
      stream.state = { watchId: 1, ended: false, secretPrompt: true };
      const locked = await renderOwned();
      expect(screen.getByTestId("global-composer").getAttribute("data-disabled")).toBe("true");
      locked.terminalSubmit.mockRejectedValueOnce(new Error("Couldn't reach it."));
      await sendFromComposer();
      expect(failureBanner()!.textContent).toContain("Your message is still in the box.");
      expect(failureBanner()!.textContent).not.toContain("press Enter");
      expect(failureBanner()!.textContent).not.toContain("take input");
    });
  });

  describe("the terminal's own menu (#18451)", () => {
    const openTerminalMenu = async () => {
      fireEvent.contextMenu(screen.getByTestId("global-terminal"));
      return screen.findByRole("menu");
    };
    /** Each row's own words, without the shortcut or the id drawn beside them. */
    const rows = (menu: HTMLElement) =>
      Array.from(menu.querySelectorAll('[role="menuitem"], [role="separator"]')).map((el) =>
        el.getAttribute("role") === "separator"
          ? "—"
          : Array.from(el.childNodes)
              .filter((node) => node.nodeType === Node.TEXT_NODE)
              .map((node) => node.textContent)
              .join("")
      );

    beforeEach(() => {
      menuHandle.redraw.mockClear();
      copyTerminalId.mockClear();
    });

    it("adds Redraw, Clear conversation and Copy terminal ID after the output items", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      const menu = await openTerminalMenu();
      expect(rows(menu)).toEqual([
        "Copy",
        "Copy clean text",
        "Paste",
        "—",
        "Redraw",
        "—",
        "Clear conversation",
        "—",
        "Copy terminal ID",
      ]);
      // No grid-only rows, and no reset this window can't do on the run.
      expect(within(menu).queryByText("Reset terminal modes")).toBeNull();
      expect(within(menu).queryByText(/Trash|Kill|Rename/)).toBeNull();

      fireEvent.click(within(menu).getByRole("menuitem", { name: "Redraw" }));
      expect(menuHandle.redraw).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      fireEvent.click(within(await openTerminalMenu()).getByTestId("help-global-terminal-copy-id"));
      expect(copyTerminalId).toHaveBeenCalledExactlyOnceWith("g1");
    });

    it("clears the conversation through the header's own confirm, for the run it opened on", async () => {
      installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
      help.restartGlobalAssistant.mockResolvedValue(running({ generation: 8 }));
      renderPane();
      await flush();
      const menu = await openTerminalMenu();
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Clear conversation" }));
      const confirm = await screen.findByRole("button", { name: "Clear conversation" });
      expect(screen.getByText("Clear the global assistant's conversation?")).toBeTruthy();
      expect(help.restartGlobalAssistant).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await flush();
      expect(help.restartGlobalAssistant).toHaveBeenCalledWith(7, 0);
    });

    it("keeps Paste off where another window holds the input", async () => {
      installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
      renderPane();
      await flush();
      const menu = await openTerminalMenu();
      expect(
        within(menu).getByRole("menuitem", { name: /Paste/ }).getAttribute("aria-disabled")
      ).toBe("true");
    });

    it("offers only what still applies once the stream has ended", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      stream.state = { watchId: null, ended: true, secretPrompt: false };
      renderPane();
      await flush();
      const menu = await openTerminalMenu();
      expect(within(menu).queryByText("Redraw")).toBeNull();
      expect(within(menu).queryByTestId("help-global-terminal-copy-id")).toBeNull();
      expect(
        within(menu).getByRole("menuitem", { name: /Paste/ }).getAttribute("aria-disabled")
      ).toBe("true");
    });
  });

  describe("plugin assistant items (#18138)", () => {
    const contributions = [
      {
        pluginId: "acme",
        item: {
          actionId: "acme.worker",
          label: "Continue in another agent…",
          location: "terminal" as const,
        },
      },
      {
        pluginId: "acme",
        item: {
          actionId: "acme.lane",
          label: "Lane only",
          location: "assistant" as const,
          when: "assistantScope == 'project'",
        },
      },
      {
        pluginId: "acme",
        item: {
          actionId: "acme.global",
          label: "Hand this run on…",
          location: "assistant" as const,
          when: "assistantScope == 'global'",
        },
      },
    ];

    const openMenu = async () => {
      fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
      return screen.findByRole("menu");
    };
    const rows = (menu: HTMLElement) =>
      Array.from(menu.querySelectorAll('[role="menuitem"]')).map((row) => row.textContent);
    const structure = (menu: HTMLElement) =>
      Array.from(
        menu.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="separator"]')
      ).map((el) => (el.getAttribute("role") === "separator" ? "—" : el.textContent));
    const closeMenu = async (menu: HTMLElement) => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Open docs" }));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    };

    beforeEach(() => {
      _resetPluginContextMenuItemsStoreForTest();
      usePluginContextMenuItemsStore.setState({ entries: contributions });
      dispatchAction.mockClear();
    });

    afterEach(() => {
      _resetPluginContextMenuItemsStoreForTest();
    });

    it("puts the global run's items between Open docs and Stop, for the run on screen", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      copyTerminalId.mockClear();
      fireEvent.click(within(await openMenu()).getByTestId("help-global-copy-id"));
      expect(copyTerminalId).toHaveBeenCalledExactlyOnceWith("g1");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      const menu = await openMenu();
      expect(structure(menu)).toEqual([
        "Clear conversation",
        "—",
        "Resume an earlier conversation…",
        "Copy terminal ID…g1",
        "Open docs",
        "—",
        "Hand this run on…",
        "—",
        "Keep running across restarts",
        "—",
        "Stop global assistant",
      ]);

      fireEvent.click(screen.getByRole("menuitem", { name: "Hand this run on…" }));
      expect(dispatchAction).toHaveBeenCalledWith(
        "acme.global",
        { assistantScope: "global", terminalId: "g1", incarnation: 2, agentId: "claude" },
        { source: "menu" }
      );
    });

    it("keeps an open menu on its run through a restart, and offers the new run once reopened", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      const menu = await openMenu();
      expect(rows(menu)).toContain("Hand this run on…");

      // A restart from another window: a gap with no run, then its successor.
      push(running({ subject: null, inputOwner: "a1", inputEpoch: 3 }));
      expect(rows(menu)).not.toContain("Hand this run on…");
      push(running({ subject: { ...subject, incarnation: 3 }, inputOwner: "a1", inputEpoch: 3 }));
      expect(rows(menu)).not.toContain("Hand this run on…");

      await closeMenu(menu);
      fireEvent.click(
        within(await openMenu()).getByRole("menuitem", { name: "Hand this run on…" })
      );
      expect(dispatchAction).toHaveBeenCalledWith(
        "acme.global",
        { assistantScope: "global", terminalId: "g1", incarnation: 3, agentId: "claude" },
        { source: "menu" }
      );
    });

    it("offers none once the pane is hidden, though it still holds the run it saw", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      const { rerenderVisible } = renderPane();
      await flush();
      rerenderVisible(false);
      await flush();
      expect(rows(await openMenu())).toEqual([
        "Clear conversation",
        "Resume an earlier conversation…",
        "Open docs",
        "Stop global assistant",
      ]);
    });

    it("offers none for a successor hidden behind an ended run", async () => {
      useHelpPanelStore.setState({ globalTarget: { ...subject, incarnation: 1 } });
      installHelp(running({ inputOwner: "b1", inputEpoch: 4 }));
      renderPane();
      await flush();
      expect(rows(await openMenu())).toEqual(["Open docs"]);
    });

    it("offers none for a run whose terminal couldn't be brought back", async () => {
      installHelp(running({ subject: null, inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      expect(rows(await openMenu())).toEqual([
        "Clear conversation",
        "Resume an earlier conversation…",
        "Open docs",
        "Stop global assistant",
      ]);
    });
  });

  describe("an earlier conversation (#18169)", () => {
    const openMenu = async () => {
      fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });
      return screen.findByRole("menu");
    };
    const earlierItem = () => screen.queryByTestId("help-global-resume-earlier");

    beforeEach(() => {
      useGlobalAssistantResumeConfirmStore.setState({ current: null, requestSeq: 0 });
    });

    afterEach(() => {
      act(() => usePaletteStore.getState().closePalette("global-assistant-sessions"));
    });

    it("opens the session's own list and asks about the one picked, as the run was shown", async () => {
      installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
      const resumeGlobalAssistantConversation = vi.fn();
      Object.assign(help, { resumeGlobalAssistantConversation });
      renderPane();
      await flush();

      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Resume an earlier conversation…" }));
      expect(usePaletteStore.getState().activePaletteId).toBe("global-assistant-sessions");
      const palette = await screen.findByTestId("earlier-palette");
      expect(palette.getAttribute("data-slot")).toBe("0");
      fireEvent.click(palette);

      expect(useGlobalAssistantResumeConfirmStore.getState().current).toMatchObject({
        slot: 0,
        agentId: "claude",
        agentSessionId: "conv-a",
        title: "Planning the release",
        expected: { generation: 7, phase: "running" },
        pluginName: null,
        namesSession: false,
      });
      // Only the dialog's answer reopens it.
      expect(resumeGlobalAssistantConversation).not.toHaveBeenCalled();
    });

    it("puts the list away, asking nothing, once the run it was opened on is replaced", async () => {
      installHelp(running({ generation: 7, inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Resume an earlier conversation…" }));
      const palette = await screen.findByTestId("earlier-palette");

      // Restarted from another window: a successor the pane never showed.
      push(running({ generation: 8, inputOwner: "a1", inputEpoch: 3 }));
      await flush();
      expect(usePaletteStore.getState().activePaletteId).toBeNull();
      fireEvent.click(palette);
      expect(useGlobalAssistantResumeConfirmStore.getState().current).toBeNull();
    });

    it("puts the list away when the pane is hidden", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      const { rerenderVisible } = renderPane();
      await flush();
      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Resume an earlier conversation…" }));
      expect(usePaletteStore.getState().activePaletteId).toBe("global-assistant-sessions");

      rerenderVisible(false);
      await flush();
      expect(usePaletteStore.getState().activePaletteId).toBeNull();
    });

    it("is offered while the first session keeps nothing running, but not while one starts", async () => {
      installHelp(viewOf());
      renderPane();
      await flush();
      await openMenu();
      expect(earlierItem()).not.toBeNull();
      fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });

      push(viewOf({ phase: "launching", occupied: true, agentId: "claude" }));
      await openMenu();
      expect(earlierItem()).toBeNull();
    });

    it("isn't offered for an agent whose conversations can't be listed", async () => {
      installHelp(running({ agentId: "gemini", inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      await openMenu();
      await screen.findByText("Open docs");
      expect(earlierItem()).toBeNull();
    });

    it("is offered for an Antigravity session, whose conversations agy's store lists (#18327)", async () => {
      installHelp(running({ agentId: "antigravity", inputOwner: "a1", inputEpoch: 3 }));
      renderPane();
      await flush();
      await openMenu();
      await screen.findByText("Open docs");
      expect(earlierItem()).not.toBeNull();
    });

    it("isn't offered in a window bound to another host", async () => {
      host.id = "studio-02";
      installHelp(running());
      renderPane();
      await flush();
      await openMenu();
      await screen.findByText("Open docs");
      expect(earlierItem()).toBeNull();
    });
  });

  describe("a second session beside the first (#18142)", () => {
    const second = (patch: Partial<GlobalAssistantView> = {}) =>
      running({
        slot: 1,
        generation: 3,
        agentId: "codex",
        pinnedAgentId: "codex",
        terminalId: "g2",
        subject: { ...subject, terminalId: "g2" },
        ...patch,
      });
    const third = (patch: Partial<GlobalAssistantView> = {}) =>
      running({
        slot: 2,
        generation: 5,
        agentId: "antigravity",
        pinnedAgentId: "antigravity",
        terminalId: "g3",
        subject: { ...subject, terminalId: "g3" },
        ...patch,
      });
    const openMenu = () =>
      fireEvent.pointerDown(screen.getByTestId("help-global-more"), { button: 0, ctrlKey: false });

    it("starts a new session on the agent chosen and shows the one it claimed", async () => {
      installHelp(running({ inputOwner: "a1", inputEpoch: 3 }));
      help.startNewGlobalAssistant.mockResolvedValue(second({ phase: "launching", subject: null }));
      help.ensureGlobalAssistant.mockResolvedValue(second());
      renderPane(true, ["codex", "antigravity"]);
      await flush();

      openMenu();
      fireEvent.click(await screen.findByTestId("help-global-new-codex"));
      await flush();

      expect(help.startNewGlobalAssistant).toHaveBeenCalledWith("codex");
      expect(useHelpPanelStore.getState().globalSlot).toBe(1);
      // Joins exactly the launch the claim began.
      expect(help.ensureGlobalAssistant).toHaveBeenCalledWith(1, 3);
      expect(help.attachGlobalAssistant).toHaveBeenLastCalledWith(true, 1);
    });

    it("offers a third session beside two, and says why a fourth can't start (#18322)", async () => {
      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([running(), second()]);
      renderPane(true, ["codex"]);
      await flush();

      openMenu();
      const open = await screen.findByTestId("help-global-new-codex");
      expect(open.getAttribute("aria-disabled")).toBeNull();
      expect(open.textContent).not.toContain("maximum for one machine");
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      cleanup();

      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([running(), second(), third()]);
      renderPane(true, ["codex"]);
      await flush();

      openMenu();
      const row = await screen.findByTestId("help-global-new-codex");
      expect(row.getAttribute("aria-disabled")).toBe("true");
      expect(row.textContent).toContain("3 of 3 open");
      expect(row.textContent).toContain("maximum for one machine");
    });

    it("shows the session refused when a fourth is asked for", async () => {
      installHelp(running());
      help.startNewGlobalAssistant.mockRejectedValue(
        refusedBy(
          "VALIDATION",
          "This machine already has 3 global assistant sessions. Stop one to start another."
        )
      );
      renderPane(true, ["codex"]);
      await flush();

      openMenu();
      fireEvent.click(await screen.findByTestId("help-global-new-codex"));
      await flush();
      expect(screen.getByText(/already has 3 global assistant sessions/)).not.toBeNull();
      expect(useHelpPanelStore.getState().globalSlot).toBe(0);
    });

    it("switches between the sessions and stops only the one on screen", async () => {
      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([running(), second()]);
      help.discardGlobalAssistant.mockResolvedValue(second({ phase: "absent", occupied: false }));
      renderPane();
      await flush();

      const tabs = screen.getAllByRole("tab");
      expect(tabs.map((tab) => tab.textContent)).toEqual([
        "Session 1Claude Code",
        "Session 2Claude Code",
      ]);
      help.attachGlobalAssistant.mockResolvedValue({ attachmentId: "b1", state: second() });
      fireEvent.click(tabs[1]!);
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(1);
      expect(help.detachGlobalAssistant).toHaveBeenCalledWith("a1", 0);
      expect(help.attachGlobalAssistant).toHaveBeenLastCalledWith(true, 1);
      expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g2");

      openMenu();
      fireEvent.click(await screen.findByText("Stop session 2"));
      expect((await screen.findByRole("alertdialog")).textContent).toContain(
        "Stop global assistant session 2?"
      );
      fireEvent.click(await screen.findByRole("button", { name: "Stop session 2" }));
      await flush();
      expect(help.discardGlobalAssistant).toHaveBeenCalledWith(3, 1, true, null);
    });

    it("copies another session's terminal id from its tab without switching to it (#18308)", async () => {
      copyTerminalId.mockClear();
      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([
        running(),
        second({ subject: { ...subject, terminalId: "global-term-0123456789" } }),
      ]);
      renderPane();
      await flush();

      fireEvent.contextMenu(screen.getAllByRole("tab")[1]!);
      const copy = await screen.findByTestId("help-global-copy-id-1");
      expect(copy.textContent).toContain("…456789");
      fireEvent.click(copy);
      expect(copyTerminalId).toHaveBeenCalledExactlyOnceWith("global-term-0123456789");
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(0);

      // The tab on screen offers its own run, not the other's.
      copyTerminalId.mockClear();
      fireEvent.contextMenu(screen.getAllByRole("tab")[0]!);
      fireEvent.click(await screen.findByTestId("help-global-copy-id-0"));
      expect(copyTerminalId).toHaveBeenCalledExactlyOnceWith("g1");
    });

    it("offers no copy on the tab of a session that isn't running (#18308)", async () => {
      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([
        running(),
        // A launch that already names its terminal still has no run to address.
        second({ phase: "launching" }),
      ]);
      renderPane();
      await flush();

      fireEvent.contextMenu(screen.getAllByRole("tab")[1]!);
      await flush();
      expect(screen.queryByTestId("help-global-copy-id-1")).toBeNull();
    });

    it("keeps the session on screen running across restarts from its menu, checked as main holds it (#18177)", async () => {
      installHelp(running());
      renderPane();
      await flush();

      openMenu();
      const toggle = await screen.findByRole("menuitemcheckbox", {
        name: "Keep running across restarts",
      });
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(toggle);
      await flush();
      expect(help.setGlobalAssistantKeepRunning).toHaveBeenCalledExactlyOnceWith(true, 0);

      // Another window turning it off is heard here too.
      push(running({ keepRunning: false }));
      push(running({ keepRunning: true }));
      openMenu();
      expect(
        (
          await screen.findByRole("menuitemcheckbox", { name: "Keep running across restarts" })
        ).getAttribute("aria-checked")
      ).toBe("true");
    });

    it("offers no keep-running choice for a session nobody is using (#18177)", async () => {
      installHelp(viewOf());
      renderPane();
      await flush();

      openMenu();
      await screen.findByText("Open docs");
      expect(
        screen.queryByRole("menuitemcheckbox", { name: "Keep running across restarts" })
      ).toBeNull();
    });

    it("marks the session that coordinates and hands coordination over from either menu (#18143)", async () => {
      installHelp(running({ coordinating: true }));
      help.listGlobalAssistantSessions.mockResolvedValue([
        running({ coordinating: true }),
        second({ coordinating: false }),
      ]);
      help.setGlobalAssistantCoordinator.mockResolvedValue([
        running({ coordinating: false }),
        second({ coordinating: true }),
      ]);
      renderPane();
      await flush();

      expect(screen.getByTestId("help-global-coordinating-0").textContent).toContain(
        "Coordinating"
      );
      expect(screen.queryByTestId("help-global-coordinating-1")).toBeNull();

      openMenu();
      fireEvent.click(await screen.findByText("Hand coordination to session 2"));
      await flush();
      expect(help.setGlobalAssistantCoordinator).toHaveBeenCalledWith(1);

      push(running({ coordinating: false }));
      push(second({ coordinating: true }));
      await flush();
      expect(screen.queryByTestId("help-global-coordinating-0")).toBeNull();
      expect(screen.getByTestId("help-global-coordinating-1")).not.toBeNull();
      // The session that handed it over can take it back from its own menu.
      openMenu();
      expect(await screen.findByText("Hand coordination to session 1")).not.toBeNull();
    });

    it("offers no handover with one session, and says who takes over when the coordinator stops", async () => {
      installHelp(running({ coordinating: true }));
      renderPane();
      await flush();
      openMenu();
      await screen.findByTestId("help-global-stop");
      expect(screen.queryByText(/^Hand coordination to session/)).toBeNull();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      cleanup();

      installHelp(running({ coordinating: true }));
      help.listGlobalAssistantSessions.mockResolvedValue([
        running({ coordinating: true }),
        second({ coordinating: false }),
      ]);
      renderPane();
      await flush();
      openMenu();
      fireEvent.click(await screen.findByText("Stop session 1"));
      expect((await screen.findByRole("alertdialog")).textContent).toContain(
        "Session 2 takes over coordination and the workers this one launched"
      );
      help.discardGlobalAssistant.mockResolvedValue(running({ phase: "absent", occupied: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Stop session 1" }));
      await flush();
      // Main is told which session the person was promised takes over.
      expect(help.discardGlobalAssistant).toHaveBeenCalledWith(1, 0, true, 1);
    });

    it("offers coordination to every other open session, and stops the coordinator onto the lowest left (#18322)", async () => {
      installHelp(running({ coordinating: true }));
      help.listGlobalAssistantSessions.mockResolvedValue([
        running({ coordinating: true }),
        second({ coordinating: false }),
        third({ coordinating: false }),
      ]);
      help.setGlobalAssistantCoordinator.mockResolvedValue([
        running({ coordinating: false }),
        second({ coordinating: false }),
        third({ coordinating: true }),
      ]);
      renderPane();
      await flush();

      expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
        expect.stringContaining("Session 1"),
        expect.stringContaining("Session 2"),
        expect.stringContaining("Session 3"),
      ]);
      openMenu();
      expect(await screen.findByText("Hand coordination to session 2")).not.toBeNull();
      fireEvent.click(await screen.findByText("Hand coordination to session 3"));
      await flush();
      expect(help.setGlobalAssistantCoordinator).toHaveBeenCalledWith(2);
      cleanup();

      // Another session's menu offers coordination to that session alone.
      useHelpPanelStore.setState({ globalSlot: 1 });
      installHelp(second({ coordinating: false }), "b1");
      help.listGlobalAssistantSessions.mockResolvedValue([
        running({ coordinating: false }),
        second({ coordinating: false }),
        third({ coordinating: true }),
      ]);
      renderPane();
      await flush();
      openMenu();
      expect(await screen.findByText("Hand coordination to session 2")).not.toBeNull();
      expect(screen.queryByText("Hand coordination to session 1")).toBeNull();
      expect(screen.queryByText("Hand coordination to session 3")).toBeNull();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      cleanup();

      // The coordinator in the last session hands over to the lowest-numbered one left.
      useHelpPanelStore.setState({ globalSlot: 2 });
      installHelp(third({ coordinating: true }), "c1");
      help.listGlobalAssistantSessions.mockResolvedValue([
        running({ coordinating: false }),
        second({ coordinating: false }),
        third({ coordinating: true }),
      ]);
      renderPane();
      await flush();
      openMenu();
      fireEvent.click(await screen.findByText("Stop session 3"));
      expect((await screen.findByRole("alertdialog")).textContent).toContain(
        "Session 1 takes over coordination and the workers this one launched"
      );
      help.discardGlobalAssistant.mockResolvedValue(third({ phase: "absent", occupied: false }));
      fireEvent.click(await screen.findByRole("button", { name: "Stop session 3" }));
      await flush();
      expect(help.discardGlobalAssistant).toHaveBeenCalledWith(5, 2, true, 0);
    });

    it("goes back to the first session once the second is stopped anywhere", async () => {
      useHelpPanelStore.setState({ globalSlot: 1 });
      installHelp(second(), "b1");
      renderPane();
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(1);

      push(second({ phase: "absent", occupied: false, pinnedAgentId: null, subject: null }));
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(0);
    });

    it("goes to the lowest-numbered session still open once a later one is stopped (#18322)", async () => {
      useHelpPanelStore.setState({ globalSlot: 2 });
      installHelp(third(), "c1");
      help.listGlobalAssistantSessions.mockResolvedValue([
        viewOf({ occupied: false }),
        second(),
        third(),
      ]);
      renderPane();
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(2);

      push(third({ phase: "absent", occupied: false, pinnedAgentId: null, subject: null }));
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(1);
    });

    it("never shows the first session's state as the second's while switching", async () => {
      installHelp(running());
      help.listGlobalAssistantSessions.mockResolvedValue([running(), second()]);
      renderPane();
      await flush();
      help.attachGlobalAssistant.mockImplementationOnce(() => new Promise(() => {}));

      act(() => useHelpPanelStore.getState().selectGlobal(null, 1));
      await flush();
      // Still attaching: nothing of session 1 stands in for it.
      expect(screen.queryByTestId("global-terminal")).toBeNull();
      push(running({ generation: 9 }));
      expect(screen.queryByTestId("global-terminal")).toBeNull();
    });

    it("puts a confirmation down when another session is shown", async () => {
      installHelp(running({ generation: 7 }));
      help.listGlobalAssistantSessions.mockResolvedValue([running({ generation: 7 }), second()]);
      renderPane();
      await flush();

      openMenu();
      fireEvent.click(await screen.findByText("Clear conversation"));
      await screen.findByRole("alertdialog");
      act(() => useHelpPanelStore.getState().selectGlobal(null, 1));
      await flush();
      await vi.waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      act(() => useHelpPanelStore.getState().selectGlobal(null, 0));
      await flush();
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(help.restartGlobalAssistant).not.toHaveBeenCalled();
    });

    it("offers to stop a session that keeps a conversation with nothing running", async () => {
      installHelp(viewOf({ occupied: true, generation: 5 }));
      help.discardGlobalAssistant.mockResolvedValue(viewOf({ generation: 6 }));
      renderPane();
      await flush();

      openMenu();
      expect(screen.queryByText("Clear conversation")).toBeNull();
      fireEvent.click(await screen.findByText("Stop global assistant"));
      expect((await screen.findByRole("alertdialog")).textContent).toContain(
        "kept conversation is forgotten"
      );
      fireEvent.click(await screen.findByRole("button", { name: "Stop global assistant" }));
      await flush();
      expect(help.discardGlobalAssistant).toHaveBeenCalledWith(5, 0, false, null);
    });

    it("keeps a late answer about one session off the other's pane", async () => {
      installHelp(running({ generation: 7 }));
      help.listGlobalAssistantSessions.mockResolvedValue([running({ generation: 7 }), second()]);
      let clear!: (view: GlobalAssistantView) => void;
      help.restartGlobalAssistant.mockImplementationOnce(
        () =>
          new Promise<GlobalAssistantView>((resolve) => {
            clear = resolve;
          })
      );
      renderPane();
      await flush();
      openMenu();
      fireEvent.click(await screen.findByText("Clear conversation"));
      fireEvent.click(await screen.findByRole("button", { name: "Clear conversation" }));
      await flush();

      help.attachGlobalAssistant.mockResolvedValue({ attachmentId: "b1", state: second() });
      act(() => useHelpPanelStore.getState().selectGlobal(null, 1));
      await flush();
      expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g2");

      // The first session's restart answers after the switch, with its own state.
      await act(async () =>
        clear(
          running({ generation: 8, terminalId: "g9", subject: { ...subject, terminalId: "g9" } })
        )
      );
      await flush();
      expect(screen.getByTestId("global-terminal").getAttribute("data-run")).toBe("g2");
    });

    it("leaves the panel where the person went when a new session is claimed late", async () => {
      installHelp(running());
      let claim!: (view: GlobalAssistantView) => void;
      help.startNewGlobalAssistant.mockImplementation(
        () =>
          new Promise<GlobalAssistantView>((resolve) => {
            claim = resolve;
          })
      );
      help.ensureGlobalAssistant.mockResolvedValue(second());
      renderPane(true, ["codex"]);
      await flush();
      openMenu();
      fireEvent.click(await screen.findByTestId("help-global-new-codex"));
      await flush();

      act(() => useHelpPanelStore.getState().setActiveSlot(0));
      await act(async () => claim(second({ phase: "launching", subject: null })));
      await flush();
      expect(useHelpPanelStore.getState()).toMatchObject({ globalSelected: false, globalSlot: 0 });
      // Its launch is still joined, so a failure would still be said.
      expect(help.ensureGlobalAssistant).toHaveBeenCalledWith(1, 3);
    });

    it("keeps the session a closed panel remembers when a new session is claimed late", async () => {
      installHelp(running());
      let claim!: (view: GlobalAssistantView) => void;
      help.startNewGlobalAssistant.mockImplementation(
        () =>
          new Promise<GlobalAssistantView>((resolve) => {
            claim = resolve;
          })
      );
      help.ensureGlobalAssistant.mockResolvedValue(second());
      renderPane(true, ["codex"]);
      await flush();
      openMenu();
      fireEvent.click(await screen.findByTestId("help-global-new-codex"));
      await flush();

      act(() => useHelpPanelStore.getState().setOpen(false));
      await act(async () => claim(second({ phase: "launching", subject: null })));
      await flush();
      expect(useHelpPanelStore.getState()).toMatchObject({ isOpen: false, globalSlot: 0 });
    });

    it("offers no new session in a window bound to another host", async () => {
      host.id = "studio-02";
      installHelp(running());
      renderPane(true, ["codex"]);
      await flush();
      openMenu();
      await screen.findByText("Open docs");
      expect(screen.queryByTestId("help-global-new-codex")).toBeNull();
    });

    it("shows a reused second session it just claimed, never bouncing off its old vacancy", async () => {
      useHelpPanelStore.setState({ globalSlot: 1 });
      installHelp(second(), "b1");
      renderPane(true, ["codex"]);
      await flush();
      // The first session answers at once; the second's next attach never does.
      help.attachGlobalAssistant.mockImplementation(async (_eligible?: boolean, at?: number) =>
        at === 1 ? new Promise<never>(() => {}) : { attachmentId: "a1", state: running() }
      );
      // Stopped: the pane goes back to the first session, keeping what it heard.
      push(second({ phase: "absent", occupied: false, pinnedAgentId: null, subject: null }));
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(0);

      help.startNewGlobalAssistant.mockResolvedValue(
        second({ generation: 5, phase: "launching", subject: null })
      );
      help.ensureGlobalAssistant.mockImplementation(() => new Promise(() => {}));
      openMenu();
      fireEvent.click(await screen.findByTestId("help-global-new-codex"));
      await flush();
      expect(useHelpPanelStore.getState().globalSlot).toBe(1);
      expect(help.ensureGlobalAssistant).toHaveBeenCalledWith(1, 5);
    });
  });
});
