// @vitest-environment jsdom
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { keybindingService } from "@/services/KeybindingService";
import {
  selectEffectiveTheme,
  useTerminalColorSchemeStore,
} from "@/store/terminalColorSchemeStore";
import type { ILinkHandler } from "@xterm/xterm";
import type { CanopyTerminalData, CanopyTerminalView } from "@shared/types/ipc/canopy";
import { LOCAL_HOST_ID } from "@shared/types/remoteHosts";
import { ContextMenuItem } from "@/components/ui/context-menu";
import type { FileLinkRoute } from "@/services/terminal/FileLinksAddon";

/** The OSC 8 link the mock terminal holds: Claude Code prints issue links this way. */
const OSC_URL = vi.hoisted(() => "https://github.com/daintreehq/daintree/issues/15332");

const xterm = vi.hoisted(() => ({
  current: null as null | {
    /** What the user has selected in the terminal. */
    selection: string;
    writes: Array<string | Uint8Array>;
    /** The Unicode version each write landed under. */
    widths: string[];
    resizes: Array<[number, number]>;
    /** `typed` when xterm's own user-input event comes before it, as for a keystroke. */
    emitData: (data: string, typed?: boolean) => void;
    options: Record<string, unknown>;
    /** What the program has drawn: the shown screen's text from its top row, and the cursor's row. */
    draw: (screen: string[], cursorRow: number, cursorShown?: boolean) => void;
    /** xterm painting the rows, as it does in its own animation frame. */
    render: () => void;
    /** The program entering or leaving the alternate screen. */
    switchBuffer: (type: "normal" | "alternate") => void;
    /** The renderer measuring a new cell size, as after a font change. */
    remeasure: () => void;
  },
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown>;
    private screen: string[] = [];
    buffer = {
      active: {
        baseY: 0,
        viewportY: 0,
        cursorY: 0,
        getLine: (y: number) => ({ translateToString: () => this.screen[y] ?? "" }),
      },
      onBufferChange: (listener: (buffer: { type: "normal" | "alternate" }) => void) => {
        this.bufferListeners.add(listener);
        return { dispose: () => this.bufferListeners.delete(listener) };
      },
    };
    private onDataListener: ((data: string) => void) | null = null;
    private userInputListener: (() => void) | null = null;
    _core = {
      coreService: {
        onUserInput: (listener: () => void) => {
          this.userInputListener = listener;
          return { dispose: () => (this.userInputListener = null) };
        },
      },
    };
    private renderListeners = new Set<(rows: { start: number; end: number }) => void>();
    private bufferListeners = new Set<(buffer: { type: "normal" | "alternate" }) => void>();
    private dimensionListeners = new Set<() => void>();
    unicode = { activeVersion: "6" };
    modes = { bracketedPasteMode: false, showCursor: true };
    cols = 80;
    rows = 24;
    /** The renderer's layout, once it has measured a cell. */
    get dimensions() {
      if (cell.current === null) return undefined;
      const { width, height } = cell.current;
      return {
        css: {
          cell: { width, height },
          canvas: { width: this.cols * width, height: this.rows * height },
        },
      };
    }
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      xterm.current = {
        selection: "",
        writes: [],
        widths: [],
        resizes: [],
        emitData: (data, typed = false) => {
          if (typed) this.userInputListener?.();
          this.onDataListener?.(data);
        },
        options: this.options,
        draw: (screen, cursorRow, cursorShown = true) => {
          this.screen = screen;
          this.buffer.active.cursorY = cursorRow;
          this.modes.showCursor = cursorShown;
        },
        render: () => {
          for (const listener of this.renderListeners) listener({ start: 0, end: this.rows - 1 });
        },
        switchBuffer: (type) => {
          for (const listener of this.bufferListeners) listener({ type });
        },
        remeasure: () => {
          for (const listener of this.dimensionListeners) listener();
        },
      };
    }
    element: HTMLElement | undefined;
    // An OSC 8 link, as xterm's own provider answers it: through the link
    // handler the terminal was built with, or else with its `confirm()` prompt.
    open(host: HTMLElement) {
      this.element = host;
      const link = document.createElement("a");
      link.dataset.oscLink = "";
      const range = { start: { x: 1, y: 1 }, end: { x: 40, y: 1 } };
      link.addEventListener("click", (event) => {
        const handler = this.options.linkHandler as ILinkHandler | undefined;
        if (handler) handler.activate(event, OSC_URL, range);
        else window.confirm(`Do you want to navigate to ${OSC_URL}?`);
      });
      link.addEventListener("mouseover", (event) => {
        const handler = this.options.linkHandler as ILinkHandler | undefined;
        handler?.hover?.(event, OSC_URL, range);
      });
      host.appendChild(link);
    }
    focus() {}
    getSelection() {
      return xterm.current!.selection;
    }
    registerLinkProvider() {
      return { dispose() {} };
    }
    reset() {
      xterm.current!.writes.push("<reset>");
    }
    write(data: string | Uint8Array, callback?: () => void) {
      xterm.current!.writes.push(data);
      xterm.current!.widths.push(this.unicode.activeVersion);
      callback?.();
    }
    resize(cols: number, rows: number) {
      this.cols = cols;
      this.rows = rows;
      xterm.current!.resizes.push([cols, rows]);
    }
    onDimensionsChange(listener: () => void) {
      this.dimensionListeners.add(listener);
      return { dispose: () => this.dimensionListeners.delete(listener) };
    }
    onRender(listener: (rows: { start: number; end: number }) => void) {
      this.renderListeners.add(listener);
      return { dispose: () => this.renderListeners.delete(listener) };
    }
    attachCustomKeyEventHandler() {}
    onData(listener: (data: string) => void) {
      this.onDataListener = listener;
      return { dispose: () => (this.onDataListener = null) };
    }
    loadAddon() {}
    dispose() {}
  },
}));
const cell = vi.hoisted(() => ({ current: null as null | { width: number; height: number } }));
vi.mock("@/services/terminal/TerminalResizeController", () => ({
  getXtermCellDimensions: () => cell.current,
}));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("@/utils/rendererGlobalErrorHandlers", () => ({
  reportRendererGlobalError: reportError,
}));
vi.mock("@/services/TerminalInstanceService", () => {
  return {
    createTerminalPaintPlane: () => ({}),
  };
});

const fileRoutes = vi.hoisted(() => [] as Array<FileLinkRoute | undefined>);
vi.mock("@/services/terminal/TerminalAddonManager", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/terminal/TerminalAddonManager")>();
  return {
    ...actual,
    createFileLinksAddon: (...args: Parameters<typeof actual.createFileLinksAddon>) => {
      fileRoutes.push(args[3]);
      return actual.createFileLinksAddon(...args);
    },
  };
});

const search = vi.hoisted(() => ({ findNext: vi.fn(() => true) }));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext = search.findNext;
    findPrevious = vi.fn(() => true);
    clearDecorations = vi.fn();
    onDidChangeResults = () => ({ dispose() {} });
    activate() {}
    dispose() {}
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class {
    activate() {}
    dispose() {}
  },
}));

vi.mock("@xterm/addon-webgl", () => {
  throw new Error("no WebGL in jsdom");
});

import {
  CanopyTerminal,
  _resetCanopyWatchBurstForTests,
  type CanopyStreamState,
} from "../CanopyTerminal";
import type { CanopyTerminalApi } from "../canopyHostSource";
import { ownCanopyTerminalApi } from "../canopyHostSource";
import { TerminalLinkHandler } from "@/services/terminal/TerminalLinkHandler";
import { useCanopyStore } from "@/store/canopyStore";

import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

// The service mock never evaluates the real module, so nothing builds it.
await loadTerminalService();

let pushChunk: (chunk: CanopyTerminalData) => void = () => {};
let openStream: (view: CanopyTerminalView) => void = () => {};
const terminalInput = vi.fn(async () => {});
const terminalResize = vi.fn(async (_watchId: number, _cols: number, _rows: number) => {});
const terminalClaimSize = vi.fn(async (_watchId: number) => {});

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  }
});

beforeEach(() => {
  _resetCanopyWatchBurstForTests();
  terminalInput.mockClear();
  terminalClaimSize.mockClear();
  Object.defineProperty(window, "electron", {
    configurable: true,
    writable: true,
    value: {
      canopy: {
        onTerminalData: (callback: (chunk: CanopyTerminalData) => void) => {
          pushChunk = callback;
          return () => {};
        },
        watchTerminal: () => new Promise<CanopyTerminalView>((resolve) => (openStream = resolve)),
        unwatchTerminal: vi.fn(async () => {}),
        terminalInput,
        terminalResize,
        terminalClaimSize,
      },
    },
  });
});

afterEach(() => {
  cell.current = null;
  useCanopyStore.setState({ listDrag: null, dockDrag: null });
  terminalResize.mockClear();
  xterm.current = null;
});

const data = (watchId: number, text: string, streamEnd?: number): CanopyTerminalData => ({
  kind: "data",
  watchId,
  runId: "run-1",
  data: text,
  ...(streamEnd === undefined ? {} : { streamEnd }),
});

function mount(onGoTo?: () => void) {
  const states: CanopyStreamState[] = [];
  const view = render(
    <CanopyTerminal
      runId="run-1"
      spawnedAt={100}
      onStreamChange={(s) => states.push(s)}
      {...(onGoTo ? { onGoTo } : {})}
    />
  );
  return { ...view, states, frame: view.container.querySelector("[data-canopy-terminal]")! };
}

/** Fractional, as layout reports it: 838.6 × 504.6 holds no more than 838 × 504. */
const paneRect = () =>
  ({ width: 838.6, height: 504.6, top: 0, left: 0, right: 838.6, bottom: 504.6 }) as DOMRect;
const narrowerRect = () => ({ ...paneRect(), width: 638.6, right: 638.6 });

/** Past the pane's size settle, so a hold it would ask for has been asked for. */
const PAST_SIZE_SETTLE_MS = 200;

/** Long enough for xterm's composition timer, and the gesture's, to have run. */
const COMPOSITION_SENT_MS = 10;

async function open(view: CanopyTerminalView) {
  await act(async () => openStream(view));
}

describe("CanopyTerminal", () => {
  it("follows a palette changed elsewhere, and stops following once gone", async () => {
    const view = mount();
    await vi.waitFor(() => expect(xterm.current).not.toBeNull());
    const options = xterm.current!.options;
    const before = options.theme;
    const scheme = useTerminalColorSchemeStore.getState().selectedSchemeId;

    act(() => useTerminalColorSchemeStore.getState().setSelectedSchemeId("dracula"));

    expect(options.theme).not.toBe(before);
    expect(options.theme).toBe(selectEffectiveTheme(useTerminalColorSchemeStore.getState()));

    const shown = options.theme;
    view.unmount();
    act(() => useTerminalColorSchemeStore.getState().setSelectedSchemeId(scheme));
    expect(options.theme).toBe(shown);
  });

  it("paints the snapshot, then only the early output it does not already hold", async () => {
    mount();
    // Arrives before the call that opened the stream has returned.
    pushChunk(data(7, "abc", 8));
    pushChunk(data(7, "defgh", 13));
    await open({
      watchId: 7,
      snapshot: {
        data: "SCREEN",
        cols: 100,
        rows: 30,
        continuation: { pendingEscapeTail: "", streamOffset: 10 },
      },
    });
    expect(xterm.current!.resizes).toEqual([[100, 30]]);
    // 0–8 is covered; of 8–13 only what lies past 10 is new.
    expect(xterm.current!.writes).toEqual(["SCREEN", "fgh"]);
    // Laid out at the widths the grid records, from the snapshot's first write.
    expect(xterm.current!.widths).toEqual(["11", "11"]);
  });

  it("drops early output it cannot fence rather than risk drawing it twice", async () => {
    mount();
    pushChunk(data(7, "maybe twice", 8));
    await open({ watchId: 7, snapshot: { data: "SCREEN", cols: 80, rows: 24 } });
    pushChunk(data(7, "after"));
    expect(xterm.current!.writes).toEqual(["SCREEN", "after"]);
  });

  it("ignores output from a stream the view has moved on from", async () => {
    mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    pushChunk(data(6, "stale"));
    expect(xterm.current!.writes).toEqual([""]);
  });

  it("follows the PTY's size", async () => {
    mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 132, rows: 40 });
    expect(xterm.current!.resizes.at(-1)).toEqual([132, 40]);
  });

  it("sends what the user types, never the terminal's own replies to the program", async () => {
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });

    // A cursor-position report xterm generates while parsing output.
    xterm.current!.emitData("\x1b[24;1R");
    expect(terminalInput).not.toHaveBeenCalled();

    fireEvent.keyDown(frame, { key: "y" });
    xterm.current!.emitData("y");
    expect(terminalInput).toHaveBeenCalledWith(7, "y", false);
  });

  it("takes text an input method composes, which xterm sends a task after the composition ends", async () => {
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    fireEvent.compositionEnd(frame, { data: "é" });
    // xterm's own composition timer, queued after the gesture's.
    setTimeout(() => xterm.current!.emitData("é", true), 0);
    await act(() => new Promise((resolve) => setTimeout(resolve, COMPOSITION_SENT_MS)));
    expect(terminalInput).toHaveBeenCalledWith(7, "é", true);
  });

  it("never sends the terminal's own replies, even inside a gesture", async () => {
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    fireEvent.keyDown(frame, { key: "y" });
    // A cursor-position report parsed while the key was going in.
    xterm.current!.emitData("\x1b[24;1R");
    xterm.current!.emitData("y", true);
    // Focusing the view tells the agent nothing.
    fireEvent.mouseDown(frame);
    xterm.current!.emitData("\x1b[I");
    expect(terminalInput.mock.calls).toEqual([[7, "y", true]]);
  });

  describe("a drag the program reports", () => {
    // SGR reports, as xterm sends them for Claude Code's fullscreen renderer.
    const PRESS = "\x1b[<0;10;5M";
    const MOTION = "\x1b[<32;14;5M";
    const MIDDLE_MOTION = "\x1b[<33;14;5M";
    const HOVER = "\x1b[<35;14;5M";
    const RELEASE = "\x1b[<0;14;5m";
    /** Past the gesture's own timer, so the next event has to open the gate itself. */
    const nextTask = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const stops: Array<() => void> = [];
    afterEach(() => {
      for (const stop of stops.splice(0)) stop();
    });

    /**
     * Mouse reporting as xterm's MouseService does it: the press and hover from
     * its element, then the drag's motion and release from its document, bound
     * by a press and unbound only by a release with no button left held.
     */
    function reportLikeXterm(frame: Element) {
      const inner = frame.firstElementChild!;
      const doc = inner.ownerDocument;
      const drag = (event: MouseEvent) => {
        if (event.buttons === 0) return;
        xterm.current!.emitData(event.buttons & 1 ? MOTION : MIDDLE_MOTION);
      };
      const release = (event: MouseEvent) => {
        xterm.current!.emitData(RELEASE);
        if (event.buttons === 0) unbind();
      };
      const unbind = () => {
        doc.removeEventListener("mousemove", drag);
        doc.removeEventListener("mouseup", release);
      };
      const press = () => {
        xterm.current!.emitData(PRESS);
        doc.addEventListener("mousemove", drag);
        doc.addEventListener("mouseup", release);
      };
      const hover = (event: Event) => {
        if (event instanceof MouseEvent && event.buttons === 0) xterm.current!.emitData(HOVER);
      };
      inner.addEventListener("mousedown", press);
      inner.addEventListener("mousemove", hover);
      stops.push(() => {
        unbind();
        inner.removeEventListener("mousedown", press);
        inner.removeEventListener("mousemove", hover);
      });
      return inner;
    }

    async function openWithXterm() {
      const { frame } = mount();
      await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
      return reportLikeXterm(frame);
    }

    async function pressIn(inner: Element, buttons = 1) {
      fireEvent.mouseDown(inner, { button: 0, buttons });
      await nextTask();
    }

    it("sends the motion and the release, which xterm takes at the document", async () => {
      const inner = await openWithXterm();
      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      await nextTask();
      // Released past the panel's edge.
      fireEvent.mouseUp(document.body, { button: 0, buttons: 0 });

      expect(terminalInput.mock.calls).toEqual([
        [7, PRESS, false],
        [7, MOTION, false],
        [7, RELEASE, false],
      ]);
    });

    it("keeps following while another button is still held", async () => {
      const inner = await openWithXterm();
      await pressIn(inner, 5);
      fireEvent.mouseUp(document.body, { button: 0, buttons: 4 });
      await nextTask();
      fireEvent.mouseMove(document.body, { buttons: 4 });
      await nextTask();
      fireEvent.mouseUp(document.body, { button: 1, buttons: 0 });

      expect(terminalInput.mock.calls).toEqual([
        [7, PRESS, false],
        [7, RELEASE, false],
        [7, MIDDLE_MOTION, false],
        [7, RELEASE, false],
      ]);
    });

    it("stops following once the button is up, and follows the next press again", async () => {
      const inner = await openWithXterm();
      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      fireEvent.mouseUp(document.body, { button: 0, buttons: 0 });
      await nextTask();
      expect(terminalInput.mock.calls.at(-1)).toEqual([7, RELEASE, false]);
      terminalInput.mockClear();

      fireEvent.mouseMove(document.body, { buttons: 1 });
      xterm.current!.emitData(MOTION);
      expect(terminalInput).not.toHaveBeenCalled();
      await nextTask();

      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      expect(terminalInput.mock.calls).toEqual([
        [7, PRESS, false],
        [7, MOTION, false],
      ]);
    });

    it("ends a drag whose release it never saw at the next move with no button held", async () => {
      const inner = await openWithXterm();
      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      await nextTask();
      expect(terminalInput.mock.calls.at(-1)).toEqual([7, MOTION, false]);
      terminalInput.mockClear();

      // The move that notices the button is up opens no gesture of its own.
      const probe = () => xterm.current!.emitData("x");
      document.addEventListener("mousemove", probe);
      fireEvent.mouseMove(document.body, { buttons: 0 });
      document.removeEventListener("mousemove", probe);
      await nextTask();
      fireEvent.mouseMove(document.body, { buttons: 1 });
      xterm.current!.emitData(MOTION);
      expect(terminalInput).not.toHaveBeenCalled();
      await nextTask();

      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      expect(terminalInput.mock.calls.at(-1)).toEqual([7, MOTION, false]);
    });

    it("sends nothing from a drag begun elsewhere that crosses the view", async () => {
      const inner = await openWithXterm();
      // A release lost off the window's edge: xterm still follows that drag.
      await pressIn(inner);
      fireEvent.mouseMove(document.body, { buttons: 0 });
      await nextTask();
      terminalInput.mockClear();

      fireEvent.mouseDown(document.body, { button: 0, buttons: 1 });
      await nextTask();
      fireEvent.mouseMove(inner, { buttons: 1 });
      await nextTask();
      fireEvent.mouseUp(inner, { button: 0, buttons: 0 });
      expect(terminalInput).not.toHaveBeenCalled();
    });

    it("follows nothing that started outside the view", async () => {
      mount();
      await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
      fireEvent.mouseDown(document.body, { button: 0, buttons: 1 });
      fireEvent.mouseMove(document.body, { buttons: 1 });
      fireEvent.mouseUp(document.body, { button: 0, buttons: 0 });
      xterm.current!.emitData(MOTION);
      expect(terminalInput).not.toHaveBeenCalled();
    });

    it("sends hover over the view, never hover elsewhere", async () => {
      const inner = await openWithXterm();
      fireEvent.mouseMove(inner, { buttons: 0 });
      await nextTask();
      fireEvent.mouseMove(document.body, { buttons: 0 });
      xterm.current!.emitData(HOVER);
      expect(terminalInput.mock.calls).toEqual([[7, HOVER, false]]);
    });

    it("never sends the terminal's own replies in the middle of a drag", async () => {
      const inner = await openWithXterm();
      await pressIn(inner);
      // Parsed while the motion was going in, after xterm's own report.
      const replies = () => {
        xterm.current!.emitData("\x1b[24;1R");
        xterm.current!.emitData("\x1b[O");
      };
      document.addEventListener("mousemove", replies);
      fireEvent.mouseMove(document.body, { buttons: 1 });
      document.removeEventListener("mousemove", replies);
      expect(terminalInput.mock.calls).toEqual([
        [7, PRESS, false],
        [7, MOTION, false],
      ]);
    });

    it("removes the listeners it put on the document once the view is gone", async () => {
      const { frame, unmount } = mount();
      await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
      const added = vi.spyOn(document, "addEventListener");
      const removed = vi.spyOn(document, "removeEventListener");
      try {
        fireEvent.mouseDown(frame, { button: 0, buttons: 1 });
        const follows = added.mock.calls.filter(
          ([type, , capture]) => (type === "mousemove" || type === "mouseup") && capture === true
        );
        expect(follows.map(([type]) => type).sort()).toEqual(["mousemove", "mouseup"]);
        unmount();
        for (const [type, listener] of follows) {
          expect(removed).toHaveBeenCalledWith(type, listener, true);
        }
      } finally {
        added.mockRestore();
        removed.mockRestore();
      }
    });
  });

  it("takes a key an input method holds, which xterm sends a task later", async () => {
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    fireEvent.keyDown(frame, { key: "Process", keyCode: 229 });
    setTimeout(() => xterm.current!.emitData("あ", true), 0);
    await act(() => new Promise((resolve) => setTimeout(resolve, COMPOSITION_SENT_MS)));
    expect(terminalInput).toHaveBeenCalledWith(7, "あ", true);
  });

  it("opens a stream at once, but waits out a burst of selections for the one that settles", () => {
    vi.useFakeTimers();
    try {
      const watch = vi.fn(() => new Promise<CanopyTerminalView>(() => {}));
      window.electron.canopy.watchTerminal = watch;
      mount().unmount();
      expect(watch).toHaveBeenCalledTimes(1);
      mount().unmount();
      const settled = mount();
      expect(watch).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(watch).toHaveBeenCalledTimes(2);
      settled.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes no input before the stream opens or after its terminal ends", async () => {
    const { frame, states } = mount();
    fireEvent.keyDown(frame, { key: "y" });
    xterm.current!.emitData("y");
    expect(terminalInput).not.toHaveBeenCalled();

    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    expect(states.at(-1)?.watchId).toBe(7);
    await act(async () => pushChunk({ kind: "ended", watchId: 7, runId: "run-1" }));
    expect(states.at(-1)).toMatchObject({ watchId: null, ended: true });
    fireEvent.keyDown(frame, { key: "y" });
    xterm.current!.emitData("y");
    expect(terminalInput).not.toHaveBeenCalled();
  });

  it("scrolls a grid wider than the pane sideways, before xterm can take the gesture", async () => {
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 400, rows: 24 } });
    Object.defineProperty(frame, "scrollWidth", { configurable: true, value: 2000 });
    Object.defineProperty(frame, "clientWidth", { configurable: true, value: 800 });
    const inner = frame.firstElementChild!;
    const reachedXterm = vi.fn();
    inner.addEventListener("wheel", reachedXterm);

    inner.dispatchEvent(new WheelEvent("wheel", { deltaX: 120, deltaY: 4, bubbles: true }));
    expect(frame.scrollLeft).toBe(120);
    expect(reachedXterm).not.toHaveBeenCalled();

    // Mostly vertical: xterm's own scrolling, untouched.
    inner.dispatchEvent(new WheelEvent("wheel", { deltaX: 2, deltaY: 60, bubbles: true }));
    expect(frame.scrollLeft).toBe(120);
    expect(reachedXterm).toHaveBeenCalledTimes(1);
  });

  describe("sizing the PTY to the pane", () => {
    async function openSized(
      resize: (watchId: number, cols: number, rows: number) => Promise<void> = async () => {}
    ) {
      terminalResize.mockImplementation(resize);
      cell.current = { width: 8, height: 16 };
      const view = mount();
      view.frame.getBoundingClientRect = paneRect;
      await open({ watchId: 7, snapshot: { data: "", cols: 200, rows: 60 } });
      await settle();
      return view;
    }
    const settle = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("asks for the grid its pane fits at the user's font, once the stream is open", async () => {
      await openSized();
      // (838 − 24 inset − 15 scrollbar) / 8 = 99 columns; (504 − 24) / 16 = 30 rows.
      expect(terminalResize).toHaveBeenCalledTimes(1);
      expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
      expect(xterm.current!.resizes.at(-1)).toEqual([99, 30]);
    });

    it("asks once: the PTY's echo settles it", async () => {
      await openSized();
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 99, rows: 30 })
      );
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(1);
    });

    it("asks again when the terminal's own pane resizes the PTY out from under it", async () => {
      await openSized();
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 99, rows: 30 })
      );
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 140, rows: 40 })
      );
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(2);
      expect(terminalResize).toHaveBeenLastCalledWith(7, 99, 30);
    });

    it("holds the PTY while the list's edge is dragged, and asks once the edge lands", async () => {
      const view = await openSized();
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 99, rows: 30 })
      );
      act(() => useCanopyStore.getState().setListDrag(600));
      // The pane narrows under the drag, and the PTY moves out from under it.
      view.frame.getBoundingClientRect = () =>
        ({ width: 638.6, height: 504.6, top: 0, left: 0, right: 638.6, bottom: 504.6 }) as DOMRect;
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 140, rows: 40 })
      );
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(1);

      act(() => useCanopyStore.getState().setListDrag(null));
      await settle();
      // (638 − 24 inset − 15 scrollbar) / 8 = 74 columns, at the width the drag left.
      expect(terminalResize).toHaveBeenCalledTimes(2);
      expect(terminalResize).toHaveBeenLastCalledWith(7, 74, 30);
    });

    it("opened mid-drag, waits for the edge to land before asking for its grid", async () => {
      act(() => useCanopyStore.getState().setListDrag(600));
      await openSized();
      expect(terminalResize).not.toHaveBeenCalled();
      act(() => useCanopyStore.getState().setListDrag(null));
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(1);
      expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
    });

    it("holds the PTY while the dock's edge is dragged, until the last edge lands (#16214)", async () => {
      act(() => useCanopyStore.getState().setDockDrag(500));
      await openSized();
      act(() => useCanopyStore.getState().setListDrag(600));
      expect(terminalResize).not.toHaveBeenCalled();
      // The list's edge lands while the dock's still moves: nothing yet.
      act(() => useCanopyStore.getState().setListDrag(null));
      await settle();
      expect(terminalResize).not.toHaveBeenCalled();
      act(() => useCanopyStore.getState().setDockDrag(null));
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(1);
      expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
    });

    it("asks for a grid the PTY already has, as holding it is what stills the other views", async () => {
      cell.current = { width: 8, height: 16 };
      const view = mount();
      view.frame.getBoundingClientRect = paneRect;
      await open({ watchId: 7, snapshot: { data: "", cols: 99, rows: 30 } });
      await settle();
      expect(terminalResize).toHaveBeenCalledTimes(1);
      expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
    });

    describe("while another surface has the size (#16333)", () => {
      const following = (cols: number, rows: number) =>
        act(async () =>
          pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols, rows, following: true })
        );

      it("draws the PTY's grid and asks for nothing, whatever moves", async () => {
        const view = await openSized();
        terminalResize.mockClear();
        await following(140, 40);
        await settle();
        expect(xterm.current!.resizes.at(-1)).toEqual([140, 40]);

        // The panel's own box moves, and the PTY with it: neither is the user's doing here.
        view.frame.getBoundingClientRect = narrowerRect;
        await following(120, 36);
        await settle();
        expect(terminalResize).not.toHaveBeenCalled();
        expect(xterm.current!.resizes.at(-1)).toEqual([120, 36]);
      });

      it("takes the size on a click, not on the other buttons", async () => {
        const view = await openSized();
        await following(140, 40);
        fireEvent.mouseDown(view.frame, { button: 1 });
        fireEvent.mouseDown(view.frame, { button: 2 });
        expect(terminalClaimSize).not.toHaveBeenCalled();
        fireEvent.mouseDown(view.frame, { button: 0 });
        expect(terminalClaimSize).toHaveBeenCalledWith(7);
      });

      it("takes the size on a keystroke, never on what a program or a glance sends", async () => {
        const view = await openSized();
        await following(140, 40);
        // Window focus tells the program, and it asks where the cursor is: no gesture at all.
        xterm.current!.emitData("\x1b[I");
        xterm.current!.emitData("\x1b[24;1R");
        expect(terminalClaimSize).not.toHaveBeenCalled();
        // Hovering over a program that asks for every motion goes out as input.
        fireEvent.mouseMove(view.frame, { buttons: 0 });
        xterm.current!.emitData("\x1b[<35;14;5M");
        expect(terminalInput).toHaveBeenCalledWith(7, "\x1b[<35;14;5M", false);
        expect(terminalClaimSize).not.toHaveBeenCalled();

        fireEvent.keyDown(view.frame, { key: "y" });
        xterm.current!.emitData("y");
        expect(terminalClaimSize).toHaveBeenCalledWith(7);
      });

      it("stays on the PTY's grid when a claim is refused, and claims again on the next click", async () => {
        const view = await openSized();
        await following(140, 40);
        terminalResize.mockClear();
        terminalClaimSize.mockRejectedValueOnce(new Error("refused"));

        fireEvent.mouseDown(view.frame, { button: 0 });
        await settle();
        expect(terminalResize).not.toHaveBeenCalled();
        expect(xterm.current!.resizes.at(-1)).toEqual([140, 40]);

        fireEvent.mouseDown(view.frame, { button: 0 });
        expect(terminalClaimSize).toHaveBeenCalledTimes(2);
      });

      it("claims nothing while it has the size", async () => {
        const view = await openSized();
        fireEvent.mouseDown(view.frame, { button: 0 });
        fireEvent.keyDown(view.frame, { key: "y" });
        xterm.current!.emitData("y");
        expect(terminalClaimSize).not.toHaveBeenCalled();
      });

      it("asks for its grid once main says the size is its again, even one the PTY has", async () => {
        await openSized();
        await following(99, 30);
        terminalResize.mockClear();
        await settle();
        expect(terminalResize).not.toHaveBeenCalled();

        await act(async () =>
          pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 99, rows: 30 })
        );
        await settle();
        expect(terminalResize).toHaveBeenCalledTimes(1);
        expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
      });
    });

    describe("shown where only use takes the size (#16339)", () => {
      it("draws the PTY's grid from the start when main says it follows, and takes the size on a click", async () => {
        cell.current = { width: 8, height: 16 };
        const view = mount();
        view.frame.getBoundingClientRect = paneRect;
        await open({ watchId: 7, snapshot: { data: "", cols: 200, rows: 60 }, following: true });
        await settle();
        expect(terminalResize).not.toHaveBeenCalled();
        expect(xterm.current!.resizes.at(-1)).toEqual([200, 60]);

        fireEvent.mouseDown(view.frame, { button: 0 });
        expect(terminalClaimSize).toHaveBeenCalledWith(7);
        // Main says the size is the panel's now, and it asks for its grid.
        await act(async () =>
          pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 200, rows: 60 })
        );
        await settle();
        expect(terminalResize).toHaveBeenCalledTimes(1);
        expect(terminalResize).toHaveBeenCalledWith(7, 99, 30);
      });

      it("claims once the stream opens for a click made while it was opening", async () => {
        cell.current = { width: 8, height: 16 };
        const view = mount();
        view.frame.getBoundingClientRect = paneRect;
        fireEvent.mouseDown(view.frame, { button: 0 });
        expect(terminalClaimSize).not.toHaveBeenCalled();

        await open({ watchId: 7, snapshot: { data: "", cols: 200, rows: 60 }, following: true });
        expect(terminalClaimSize).toHaveBeenCalledWith(7);
      });
    });

    it("puts its grid back to the PTY's when the size is refused", async () => {
      await openSized(async () => {
        throw new Error("rate limited");
      });
      await settle();
      expect(xterm.current!.resizes.at(-1)).toEqual([200, 60]);
    });
  });

  describe("a followed grid taller than its pane (#16595)", () => {
    // 504 − 24 inset = 480px of pane, 30 rows of 16; the PTY's own pane gave it 60.
    const AVAILABLE = 480;
    const ROWS = 60;
    const ROW_HEIGHT = 16;
    const SHOWN = AVAILABLE / ROW_HEIGHT;
    /** A fresh Claude Code: its banner and prompt in the top dozen rows, nothing below. */
    const FRESH = Array.from({ length: 12 }, (_, row) => `banner and prompt ${row}`);
    const FULL = Array.from({ length: ROWS }, (_, row) => `output ${row}`);

    const realResizeObserver = globalThis.ResizeObserver;
    /** The pane laid out at a content height, as the browser reports it after layout. */
    let layOut: (height?: number) => void = () => {};
    beforeEach(() => {
      vi.useFakeTimers();
      cell.current = { width: 8, height: ROW_HEIGHT };
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private readonly callback: ResizeObserverCallback) {}
          observe() {
            layOut = (height = AVAILABLE) =>
              this.callback(
                [{ contentRect: { height } } as ResizeObserverEntry],
                this as unknown as ResizeObserver
              );
          }
          unobserve() {}
          disconnect() {}
        }
      );
    });
    afterEach(() => {
      vi.stubGlobal("ResizeObserver", realResizeObserver);
      vi.useRealTimers();
    });

    /** A stream opening on the PTY's taller grid, which xterm then paints. */
    async function paintFollowed(screen: string[], cursorRow: number, cursorShown = true) {
      xterm.current!.draw(screen, cursorRow, cursorShown);
      await open({
        watchId: 7,
        snapshot: { data: "SCREEN", cols: 200, rows: ROWS },
        following: true,
      });
      // The grid the PTY's own pane gave it, not one this pane fits.
      expect(xterm.current!.resizes.at(-1)).toEqual([200, ROWS]);
      xterm.current!.render();
    }
    /** The pane laid out, then a followed stream opened and painted in it. */
    async function openFollowed(screen: string[], cursorRow: number, cursorShown = true) {
      const view = mount();
      const frame = view.frame as HTMLElement;
      frame.getBoundingClientRect = paneRect;
      act(() => layOut());
      await paintFollowed(screen, cursorRow, cursorShown);
      return { ...view, frame };
    }
    const settle = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });

    /** The rows wholly inside the pane: the grid sits at its top, moved by its own top margin. */
    function shownRows(
      frame: HTMLElement,
      { rows = ROWS, available = AVAILABLE, rowHeight = ROW_HEIGHT } = {}
    ): { first: number; last: number } {
      const top = Number.parseFloat((frame.firstElementChild as HTMLElement).style.marginTop) || 0;
      return {
        first: Math.max(0, Math.ceil(-top / rowHeight)),
        last: Math.min(rows - 1, Math.floor((available - top) / rowHeight) - 1),
      };
    }

    it("shows a fresh agent's top rows, where all it has drawn is, and sizes nothing", async () => {
      const { frame } = await openFollowed(FRESH, 11);
      await settle();
      expect(shownRows(frame)).toEqual({ first: 0, last: SHOWN - 1 });
      expect(terminalResize).not.toHaveBeenCalled();
      expect(terminalClaimSize).not.toHaveBeenCalled();
    });

    it("keeps a full screen's bottom rows in view", async () => {
      const { frame } = await openFollowed(FULL, ROWS - 1);
      await settle();
      expect(shownRows(frame)).toEqual({ first: ROWS - SHOWN, last: ROWS - 1 });
    });

    it("is in place as xterm paints the rows, waiting on no timer or render of its own", async () => {
      const { frame } = await openFollowed(FULL, ROWS - 1);
      expect(shownRows(frame)).toEqual({ first: ROWS - SHOWN, last: ROWS - 1 });
    });

    it("keeps a shown cursor's row in view below the last row with text", async () => {
      const { frame } = await openFollowed(FRESH, 40);
      expect(shownRows(frame)).toEqual({ first: 41 - SHOWN, last: 40 });
    });

    it("keeps nothing for a hidden cursor below the last row with text", async () => {
      const { frame } = await openFollowed(FRESH, 40, false);
      expect(shownRows(frame)).toEqual({ first: 0, last: SHOWN - 1 });
    });

    it("follows the agent's drawing down the screen, and back up when it clears", async () => {
      const { frame } = await openFollowed(FRESH, 11);

      const longer = [...FRESH, ...Array.from({ length: 33 }, (_, row) => `reply ${row}`)];
      xterm.current!.draw(longer, 44);
      xterm.current!.render();
      expect(shownRows(frame)).toEqual({ first: 45 - SHOWN, last: 44 });

      xterm.current!.draw(FRESH.slice(0, 3), 2);
      xterm.current!.render();
      expect(shownRows(frame)).toEqual({ first: 0, last: SHOWN - 1 });
    });

    it("moves only with what xterm has painted, as the pane resizes under output it holds back", async () => {
      const { frame } = await openFollowed(FULL, ROWS - 1);
      const shorter = AVAILABLE - 2 * ROW_HEIGHT;
      // Parsed, not painted: synchronized output holds the full screen on view.
      xterm.current!.draw(FRESH, 11);
      act(() => layOut(shorter));
      expect(shownRows(frame, { available: shorter })).toEqual({
        first: ROWS - SHOWN + 2,
        last: ROWS - 1,
      });

      xterm.current!.render();
      expect(shownRows(frame, { available: shorter })).toEqual({ first: 0, last: SHOWN - 3 });
    });

    it("places a grid xterm painted before the pane was laid out, as the layout arrives", async () => {
      const frame = mount().frame as HTMLElement;
      await paintFollowed(FULL, ROWS - 1);
      act(() => layOut());
      expect(shownRows(frame)).toEqual({ first: ROWS - SHOWN, last: ROWS - 1 });
    });

    it("rises again for a cell the renderer measures afresh, as after a font change", async () => {
      const { frame } = await openFollowed(FULL, ROWS - 1);
      cell.current = { width: 10, height: 20 };
      xterm.current!.remeasure();
      expect(shownRows(frame, { rowHeight: 20 })).toEqual({
        first: ROWS - AVAILABLE / 20,
        last: ROWS - 1,
      });
    });

    it("sits at the top again once the grid fits the pane", async () => {
      const { frame } = await openFollowed(FULL, ROWS - 1);
      await act(async () =>
        pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 99, rows: SHOWN })
      );
      xterm.current!.render();
      await settle();
      expect(shownRows(frame, { rows: SHOWN })).toEqual({ first: 0, last: SHOWN - 1 });
    });

    it("starts the terminal it reopens at the pane's top, on the normal buffer's padding", async () => {
      let resync: () => void = () => {};
      const api: CanopyTerminalApi = {
        ...ownCanopyTerminalApi,
        onResync: (callback) => {
          resync = callback;
          return () => {};
        },
      };
      const view = render(<CanopyTerminal runId="run-1" spawnedAt={100} api={api} />);
      const frame = view.container.querySelector<HTMLElement>("[data-canopy-terminal]")!;
      frame.getBoundingClientRect = paneRect;
      const host = frame.firstElementChild;
      act(() => layOut());
      await paintFollowed(FULL, ROWS - 1);
      // A full-screen program, flush to the pane's edges on the alternate screen.
      act(() => xterm.current!.switchBuffer("alternate"));
      act(() => layOut(AVAILABLE + 24));
      xterm.current!.render();
      expect(frame.classList.contains("terminal-alt-buffer")).toBe(true);
      expect(shownRows(frame, { available: AVAILABLE + 24 })).toEqual({
        first: Math.ceil((ROWS * ROW_HEIGHT - AVAILABLE - 24) / ROW_HEIGHT),
        last: ROWS - 1,
      });

      const reopened = xterm.current;
      act(() => resync());
      expect(xterm.current).not.toBe(reopened);
      expect(frame.firstElementChild).toBe(host);
      expect(frame.classList.contains("terminal-alt-buffer")).toBe(false);
      expect(shownRows(frame)).toEqual({ first: 0, last: SHOWN - 1 });
    });

    it("never scrolls the grid in the pane, so a focus can't move it off its rise", async () => {
      const { frame } = await openFollowed(FRESH, 11);
      let scrollTop = 0;
      Object.defineProperty(frame, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => (scrollTop = value),
      });
      // The textarea, at the cursor's row, revealed as it takes focus.
      scrollTop = 64;
      frame.dispatchEvent(new Event("scroll"));
      expect(scrollTop).toBe(0);
    });
  });

  it("lets go of a stream that opens only after the view went away", async () => {
    const { unmount } = mount();
    unmount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    // Only the stream it was answered with: never a view-wide release, which
    // would end a stream another pane opened meanwhile (#14454).
    expect(vi.mocked(window.electron.canopy.unwatchTerminal).mock.calls).toEqual([[7]]);
  });

  it("lets go of its own stream by id when it unmounts", async () => {
    const { unmount } = mount();
    await open({ watchId: 9, snapshot: { data: "", cols: 80, rows: 24 } });
    unmount();
    expect(vi.mocked(window.electron.canopy.unwatchTerminal).mock.calls).toEqual([[9]]);
  });

  it.each([
    [
      "a host whose link is down, reporting nothing",
      "[AppError|HOST_DISCONNECTED] Host studio is not connected",
      0,
    ],
    ["anything else, reporting it", "[AppError|INTERNAL] stream lost", 1],
  ] as const)(
    "ends quietly when ending its stream fails on %s",
    async (_case, message, reports) => {
      window.electron.canopy.unwatchTerminal = vi.fn(async () => {
        throw new Error(message);
      });
      const { unmount } = mount();
      await open({ watchId: 9, snapshot: { data: "", cols: 80, rows: 24 } });
      unmount();
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(reportError).toHaveBeenCalledTimes(reports);

      reportError.mockClear();
      _resetCanopyWatchBurstForTests();
      const late = mount();
      late.unmount();
      await open({ watchId: 11, snapshot: { data: "", cols: 80, rows: 24 } });
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(reportError).toHaveBeenCalledTimes(reports);
    }
  );

  it("says it couldn't show a terminal the host had no screen for, with the way to see it", async () => {
    const onGoTo = vi.fn();
    const { container } = mount(onGoTo);
    await open({ watchId: 7, snapshot: null });
    expect(container.textContent).toContain("Couldn't show this terminal");
    // The stream main opened for it is let go at once, not left running (#16214).
    expect(vi.mocked(window.electron.canopy.unwatchTerminal).mock.calls).toEqual([[7]]);
    const goTo = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Go to terminal"
    );
    goTo?.click();
    expect(onGoTo).toHaveBeenCalledTimes(1);
  });

  describe("a run on another host (#13387)", () => {
    function remoteApi() {
      const opens: Array<(view: CanopyTerminalView) => void> = [];
      let resync: () => void = () => {};
      let push: (chunk: CanopyTerminalData) => void = () => {};
      const api: CanopyTerminalApi = {
        holdsSize: false,
        hostOf: () => "other-host",
        watchTerminal: vi.fn(
          () => new Promise<CanopyTerminalView>((resolve) => opens.push(resolve))
        ),
        unwatchTerminal: vi.fn(async () => {}),
        terminalInput: vi.fn(async () => {}),
        terminalResize: vi.fn(async () => {}),
        terminalClaimSize: vi.fn(async () => {}),
        terminalSubmit: vi.fn(async () => {}),
        terminalSendKey: vi.fn(async () => {}),
        submitReply: vi.fn(async () => {}),
        answer: vi.fn(async () => {}),
        onTerminalData: (callback) => {
          push = callback;
          return () => {};
        },
        onResync: (callback) => {
          resync = callback;
          return () => {};
        },
      };
      return {
        api,
        opens,
        resync: () => resync(),
        push: (chunk: CanopyTerminalData) => push(chunk),
      };
    }

    function mountRemote(remote: ReturnType<typeof remoteApi>, reconnecting = false) {
      const states: CanopyStreamState[] = [];
      const element = (down: boolean) => (
        <CanopyTerminal
          runId="run-1"
          spawnedAt={100}
          api={remote.api}
          reconnecting={down}
          onStreamChange={(state) => states.push(state)}
        />
      );
      const view = render(element(reconnecting));
      return {
        ...view,
        states,
        setReconnecting: (down: boolean) => view.rerender(element(down)),
        frame: view.container.querySelector("[data-canopy-terminal]")!,
      };
    }

    it("sizes a terminal its host says it takes the size of, at the user's font (#14497)", async () => {
      cell.current = { width: 8, height: 16 };
      const remote = remoteApi();
      const view = mountRemote(remote);
      view.frame.getBoundingClientRect = paneRect;
      await act(async () =>
        remote.opens[0]!({
          watchId: 3,
          snapshot: { data: "S", cols: 200, rows: 60 },
          holdsSize: true,
        })
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, PAST_SIZE_SETTLE_MS));
      });
      expect(remote.api.terminalResize).toHaveBeenCalledWith(3, 99, 30);
      // Drawn at the host's grid until the host says the PTY took the new one.
      expect(xterm.current!.resizes).toEqual([[200, 60]]);
      await act(async () =>
        remote.push({ kind: "resize", watchId: 3, runId: "run-1", cols: 99, rows: 30 })
      );
      expect(xterm.current!.resizes.at(-1)).toEqual([99, 30]);
      expect(terminalResize).not.toHaveBeenCalled();
    });

    it("follows the size the host's own window gave the terminal, sizing nothing", async () => {
      cell.current = { width: 8, height: 16 };
      const remote = remoteApi();
      const view = mountRemote(remote);
      // A pane that fits a grid other than the PTY's: the window's own host would ask for it.
      view.frame.getBoundingClientRect = paneRect;
      await act(async () =>
        // A host that predates sizing says nothing of it, and is never asked.
        remote.opens[0]!({ watchId: 3, snapshot: { data: "S", cols: 90, rows: 30 } })
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, PAST_SIZE_SETTLE_MS));
      });
      expect(remote.api.terminalResize).not.toHaveBeenCalled();
      expect(xterm.current!.resizes).toEqual([[90, 30]]);
      remote.push({ kind: "data", watchId: 3, runId: "run-1", data: "x" });
      expect(xterm.current!.writes).toEqual(["S", "x"]);
      // Nor does the local window's own channel hear any of it.
      expect(terminalResize).not.toHaveBeenCalled();
    });

    it("sizes the terminal when the route says the run is this machine's", async () => {
      cell.current = { width: 8, height: 16 };
      const remote = remoteApi();
      remote.api.ownSizedId = (key) => (key === "own:run-1" ? "run-1" : null);
      const view = render(
        <CanopyTerminal
          runId="own:run-1"
          spawnedAt={100}
          api={remote.api}
          reconnecting={false}
          onStreamChange={() => {}}
        />
      );
      view.container.querySelector("[data-canopy-terminal]")!.getBoundingClientRect = paneRect;
      await act(async () =>
        remote.opens[0]!({ watchId: 3, snapshot: { data: "S", cols: 90, rows: 30 } })
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, PAST_SIZE_SETTLE_MS));
      });
      expect(remote.api.terminalResize).toHaveBeenCalledWith(3, 99, 30);
    });

    describe("in a window where only use takes the size (#16339)", () => {
      function mountUnused(remote: ReturnType<typeof remoteApi>, uses = 0) {
        const element = (count: number) => (
          <CanopyTerminal
            runId="run-1"
            spawnedAt={100}
            api={remote.api}
            sizesOnUse
            uses={count}
            onStreamChange={() => {}}
          />
        );
        const view = render(element(uses));
        const frame = view.container.querySelector<HTMLElement>("[data-canopy-terminal]")!;
        frame.getBoundingClientRect = paneRect;
        return { ...view, frame, setUses: (count: number) => view.rerender(element(count)) };
      }
      const openSizable = (remote: ReturnType<typeof remoteApi>, index = 0) =>
        act(async () =>
          remote.opens[index]!({
            watchId: 3 + index,
            snapshot: { data: "S", cols: 200, rows: 60 },
            holdsSize: true,
          })
        );
      const pastSettle = () =>
        act(async () => {
          await new Promise((resolve) => setTimeout(resolve, PAST_SIZE_SETTLE_MS));
        });

      beforeEach(() => {
        cell.current = { width: 8, height: 16 };
      });

      it("sizes another host's terminal on no selection or hover, only on the user's first keystroke", async () => {
        const remote = remoteApi();
        const view = mountUnused(remote);
        await openSizable(remote);
        fireEvent.mouseMove(view.frame, { buttons: 0 });
        xterm.current!.emitData("\x1b[<35;14;5M");
        await pastSettle();
        expect(remote.api.terminalResize).not.toHaveBeenCalled();
        expect(xterm.current!.resizes).toEqual([[200, 60]]);

        fireEvent.keyDown(view.frame, { key: "y" });
        xterm.current!.emitData("y");
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledTimes(1);
        expect(remote.api.terminalResize).toHaveBeenCalledWith(3, 99, 30);
      });

      it("takes a send from beside the terminal as a use, but no count from before it opened", async () => {
        const remote = remoteApi();
        const view = mountUnused(remote, 2);
        await openSizable(remote);
        await pastSettle();
        expect(remote.api.terminalResize).not.toHaveBeenCalled();

        view.setUses(3);
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledWith(3, 99, 30);
      });

      it("counts a send made while the stream was opening, once it opens", async () => {
        const remote = remoteApi();
        const view = mountUnused(remote, 2);
        view.setUses(3);
        await openSizable(remote);
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledTimes(1);
        expect(remote.api.terminalResize).toHaveBeenCalledWith(3, 99, 30);
      });

      it("waits for a use again on a stream opened afresh when the link comes back", async () => {
        const remote = remoteApi();
        const view = mountUnused(remote);
        // Used while the first stream was still opening: that use is the first stream's alone.
        fireEvent.mouseDown(view.frame, { button: 0 });
        await openSizable(remote);
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledTimes(1);

        await act(async () => remote.resync());
        await openSizable(remote, 1);
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledTimes(1);

        view.setUses(1);
        await pastSettle();
        expect(remote.api.terminalResize).toHaveBeenCalledTimes(2);
        expect(remote.api.terminalResize).toHaveBeenLastCalledWith(4, 99, 30);
      });
    });

    it("stops input while the link is down, says so, and starts again from a fresh screen", async () => {
      const remote = remoteApi();
      const view = mountRemote(remote);
      await act(async () =>
        remote.opens[0]!({ watchId: 3, snapshot: { data: "OLD", cols: 80, rows: 24 } })
      );
      expect(view.states.at(-1)?.watchId).toBe(3);

      view.setReconnecting(true);
      expect(view.states.at(-1)?.watchId).toBeNull();
      expect(view.container.querySelector("[data-canopy-reconnecting]")?.textContent).toBe(
        "Reconnecting…"
      );
      // Typed at a screen the agent may no longer show: never sent, then or later.
      fireEvent.keyDown(view.frame, { key: "y" });
      xterm.current!.emitData("y");
      expect(remote.api.terminalInput).not.toHaveBeenCalled();

      // The link's return: the old stream died with it, so a new one is opened,
      // on a new xterm — the old one's parser may be mid-sequence.
      const oldScreen = xterm.current!;
      _resetCanopyWatchBurstForTests();
      await act(async () => remote.resync());
      expect(remote.opens).toHaveLength(2);
      expect(xterm.current).not.toBe(oldScreen);
      // Output still in flight for the old stream lands on nothing.
      remote.push({ kind: "data", watchId: 3, runId: "run-1", data: "late" });
      await act(async () =>
        remote.opens[1]!({ watchId: 4, snapshot: { data: "NEW", cols: 80, rows: 24 } })
      );
      expect(xterm.current!.writes).toEqual(["NEW"]);
      // Shown, but not typed into until the link reads as up.
      expect(view.states.at(-1)?.watchId ?? null).toBeNull();
      fireEvent.keyDown(view.frame, { key: "y" });
      xterm.current!.emitData("y");
      expect(remote.api.terminalInput).not.toHaveBeenCalled();

      view.setReconnecting(false);
      expect(view.states.at(-1)?.watchId).toBe(4);
      expect(view.container.querySelector("[data-canopy-reconnecting]")).toBeNull();
      // One stream: the link reading as up doesn't open another.
      expect(remote.opens).toHaveLength(2);
      expect(remote.api.terminalInput).not.toHaveBeenCalled();
    });

    it("opens nothing the link dropped before its burst wait was over", async () => {
      vi.useFakeTimers();
      try {
        const first = remoteApi();
        const view = mountRemote(first);
        // Another row picked at once waits out the burst before asking for a stream.
        view.unmount();
        const second = remoteApi();
        const next = mountRemote(second);
        next.setReconnecting(true);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        });
        expect(second.opens).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("leaves a run that exited while the link was coming back ended, not live", async () => {
      const remote = remoteApi();
      const view = mountRemote(remote);
      await act(async () =>
        remote.opens[0]!({ watchId: 3, snapshot: { data: "S", cols: 80, rows: 24 } })
      );
      view.setReconnecting(true);
      _resetCanopyWatchBurstForTests();
      await act(async () => remote.resync());
      // Opened while the link still reads as down: held, then the run exits.
      await act(async () =>
        remote.opens[1]!({ watchId: 4, snapshot: { data: "S", cols: 80, rows: 24 } })
      );
      await act(async () => remote.push({ kind: "ended", watchId: 4, runId: "run-1" }));
      view.setReconnecting(false);
      expect(view.states.at(-1)).toMatchObject({ watchId: null, ended: true });
      expect(view.container.textContent).toContain("This terminal has exited");
    });

    it("ignores the answer to a stream it asked for before the link dropped", async () => {
      const remote = remoteApi();
      const view = mountRemote(remote);
      _resetCanopyWatchBurstForTests();
      await act(async () => remote.resync());
      await act(async () =>
        remote.opens[1]!({ watchId: 5, snapshot: { data: "NEW", cols: 80, rows: 24 } })
      );
      await act(async () =>
        remote.opens[0]!({ watchId: 4, snapshot: { data: "OLD", cols: 80, rows: 24 } })
      );
      expect(view.states.at(-1)?.watchId).toBe(5);
      expect(xterm.current!.writes).toEqual(["NEW"]);
    });

    it("offers to try again when it couldn't show the terminal, there being no pane here to go to", async () => {
      const remote = remoteApi();
      const { container } = mountRemote(remote);
      await act(async () => remote.opens[0]!({ watchId: 3, snapshot: null }));
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Retry"
      );
      _resetCanopyWatchBurstForTests();
      await act(async () => retry?.click());
      expect(remote.opens).toHaveLength(2);
    });
  });
});

describe("CanopyTerminal links, as the run's grid pane opens them (#15332)", () => {
  let openLink: MockInstance<TerminalLinkHandler["openLink"]>;
  let confirm: MockInstance<typeof window.confirm>;

  beforeEach(() => {
    fileRoutes.length = 0;
    openLink = vi.spyOn(TerminalLinkHandler.prototype, "openLink").mockImplementation(() => {});
    confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  });

  afterEach(() => {
    openLink.mockRestore();
    confirm.mockRestore();
  });

  /** Another host's run, read through a stream that host serves. */
  const otherHostApi = (): CanopyTerminalApi => ({
    ...ownCanopyTerminalApi,
    holdsSize: false,
    hostOf: () => "other-host",
    watchTerminal: () => new Promise<CanopyTerminalView>(() => {}),
    onTerminalData: () => () => {},
  });

  const openMenu = (frame: Element) =>
    act(() => {
      frame.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });

  it("opens an OSC 8 link through the grid's link handler, never xterm's confirm prompt", () => {
    const { container } = mount();
    fireEvent.click(container.querySelector("[data-osc-link]")!);
    expect(confirm).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledWith(OSC_URL, "run-1", expect.any(MouseEvent), {
      hostId: "local",
    });
  });

  it("opens another host's link from that host, for a terminal this view doesn't hold", () => {
    const { container } = render(<CanopyTerminal runId="r" spawnedAt={1} api={otherHostApi()} />);
    fireEvent.click(container.querySelector("[data-osc-link]")!);
    expect(confirm).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledWith(OSC_URL, null, expect.any(MouseEvent), {
      hostId: "other-host",
    });
  });

  it("opens the run's files in the viewer dialog, and another host's not at all", async () => {
    render(<CanopyTerminal runId="run-1" spawnedAt={1} cwd="/repo" />);
    render(<CanopyTerminal runId="r" spawnedAt={1} api={otherHostApi()} />);
    await vi.waitFor(() => expect(fileRoutes).toHaveLength(2));
    const [own, other] = fileRoutes;
    expect(own?.dialogOnly).toBe(true);
    expect(own?.refusal()).toBeNull();
    expect(other?.refusal()).toMatch(/another host/);
  });

  it("adds only the rows its host asks for, and redraws from a fresh snapshot (#18451)", async () => {
    const plain = mount();
    openMenu(plain.frame);
    expect(screen.getAllByRole("menuitem").map((row) => row.textContent)).not.toContain("Redraw");
    plain.unmount();

    const watch = vi.fn(() => new Promise<CanopyTerminalView>(() => {}));
    window.electron.canopy.watchTerminal = watch;
    const { container } = render(
      <CanopyTerminal
        runId="run-1"
        spawnedAt={100}
        menuExtras={{
          pasteLocked: true,
          render: ({ redraw }) => <ContextMenuItem onSelect={redraw}>Redraw</ContextMenuItem>,
        }}
      />
    );
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    openMenu(container.querySelector("[data-canopy-terminal]")!);
    expect(screen.getByRole("menuitem", { name: /Paste/ }).getAttribute("aria-disabled")).toBe(
      "true"
    );
    await act(async () => screen.getByRole("menuitem", { name: "Redraw" }).click());
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
  });

  it("offers the hovered link from its menu, and opens it from the run's host", async () => {
    const { container, frame } = mount();
    fireEvent.mouseOver(container.querySelector("[data-osc-link]")!);
    openMenu(frame);
    expect(screen.getByText("Copy link address")).toBeTruthy();
    await act(async () => screen.getByText("Open link").click());
    await vi.waitFor(() => expect(openLink).toHaveBeenCalled());
    expect(openLink).toHaveBeenCalledWith(OSC_URL, "run-1", expect.any(MouseEvent), {
      hostId: "local",
    });
  });

  it("offers no file to open for a selected path, this machine's run or another host's", () => {
    // Files open in a project window's viewer and panels, which the Canopy window has none of.
    const own = mount();
    xterm.current!.selection = "/repo/src/app.ts";
    openMenu(own.frame);
    expect(screen.getByText("Copy")).toBeTruthy();
    expect(screen.queryByText("View file")).toBeNull();
    own.unmount();

    const { container } = render(<CanopyTerminal runId="r" spawnedAt={1} api={otherHostApi()} />);
    xterm.current!.selection = "/repo/src/app.ts";
    openMenu(container.querySelector("[data-canopy-terminal]")!);
    expect(screen.getByText("Copy")).toBeTruthy();
    expect(screen.queryByText("View file")).toBeNull();
  });

  it("copies the selection cleaned from its menu, and plain Copy verbatim", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { frame } = mount();
    xterm.current!.selection = "⏺ Release notes:   \n  - Added a clean copy";
    openMenu(frame);
    await act(async () => screen.getByText("Copy clean text").click());
    expect(writeText).toHaveBeenLastCalledWith("Release notes:\n- Added a clean copy");

    openMenu(frame);
    await act(async () => screen.getByText("Copy").click());
    expect(writeText).toHaveBeenLastCalledWith("⏺ Release notes:   \n  - Added a clean copy");

    // What the menu opened on, as its Copy does, even once the selection has moved.
    openMenu(frame);
    xterm.current!.selection = "  something else";
    await act(async () => screen.getByText("Copy clean text").click());
    expect(writeText).toHaveBeenLastCalledWith("Release notes:\n- Added a clean copy");
  });

  // The frame keeps app shortcuts away from the run, so the shortcut the grid's
  // menu shows on this row never reaches it (#18132).
  it("shows no shortcut on Copy clean text", () => {
    expect(keybindingService.getEffectiveCombo("terminal.copyClean")).toBeTruthy();
    const { frame } = mount();
    xterm.current!.selection = "some output";
    openMenu(frame);
    const row = screen.getByText("Copy clean text").closest('[role="menuitem"]')!;
    expect(row.querySelectorAll("kbd")).toHaveLength(0);
    expect(row.hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  describe("clean copy of a Claude Code run (#15527)", () => {
    const answer = "Run the **build** first.";
    let findReplySpan: ReturnType<typeof vi.fn<(payload: unknown) => Promise<string | null>>>;
    let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;

    beforeEach(() => {
      writeText = vi.fn(async (_text: string) => {});
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      findReplySpan = vi.fn(async (_payload: unknown) => answer);
      Object.assign(window.electron, { claude: { findReplySpan } });
    });

    afterEach(() => {
      delete window.__DAINTREE_HOST_ID__;
    });

    async function copyClean(frame: Element) {
      xterm.current!.selection = "⏺ Run the build first.";
      openMenu(frame);
      // What the menu opened on is what's asked about, even once the selection has moved.
      xterm.current!.selection = "  something else";
      await act(async () => screen.getByText("Copy clean text").click());
    }

    it("asks this machine's host for the reply the selection shows", async () => {
      await copyClean(mount().frame);

      expect(findReplySpan).toHaveBeenCalledWith({
        terminalId: "run-1",
        selection: "⏺ Run the build first.",
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(answer);
    });

    it("names the local terminal, not the routed run, for a run on this machine", async () => {
      const routed: CanopyTerminalApi = {
        ...otherHostApi(),
        hostOf: () => LOCAL_HOST_ID,
        ownSizedId: (runId) => (runId === "local:run-1" ? "pty-7" : null),
      };
      const { container } = render(
        <CanopyTerminal runId="local:run-1" spawnedAt={1} api={routed} />
      );

      await copyClean(container.querySelector("[data-canopy-terminal]")!);

      expect(findReplySpan).toHaveBeenCalledWith({
        terminalId: "pty-7",
        selection: "⏺ Run the build first.",
      });
    });

    it("copies another host's run as drawn, without asking", async () => {
      const { container } = render(<CanopyTerminal runId="r" spawnedAt={1} api={otherHostApi()} />);

      await copyClean(container.querySelector("[data-canopy-terminal]")!);

      expect(findReplySpan).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledWith("Run the build first.");
    });

    it("copies as drawn in a window bound to another machine", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "host-2" };

      await copyClean(mount().frame);

      expect(findReplySpan).not.toHaveBeenCalled();
      expect(writeText).toHaveBeenCalledWith("Run the build first.");
    });
  });

  it("pastes from its menu through the open stream", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "ls", writeText: async () => {} },
    });
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    openMenu(frame);
    await act(async () => screen.getByText("Paste").click());
    expect(terminalInput).toHaveBeenCalledWith(7, "ls", true);
  });

  it("takes the size back for what it pastes from its menu (#16333)", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "ls", writeText: async () => {} },
    });
    const { frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    await act(async () =>
      pushChunk({ kind: "resize", watchId: 7, runId: "run-1", cols: 80, rows: 24, following: true })
    );
    openMenu(frame);
    await act(async () => screen.getByText("Paste").click());
    expect(terminalClaimSize).toHaveBeenCalledWith(7);
    expect(terminalInput).toHaveBeenCalledWith(7, "ls", true);
  });

  it("answers Find itself, with a search of its own terminal, and sends the key nowhere", async () => {
    const { container, frame } = mount();
    await open({ watchId: 7, snapshot: { data: "", cols: 80, rows: 24 } });
    const textarea = document.createElement("textarea");
    frame.appendChild(textarea);
    const reachedTerminal = vi.fn();
    textarea.addEventListener("keydown", reachedTerminal);
    fireEvent.keyDown(textarea, { key: "f", code: "KeyF", ctrlKey: true, metaKey: true });
    expect(reachedTerminal).not.toHaveBeenCalled();
    // The bar's chunk loads the first time a search opens, and whenever it
    // lands the keyboard goes to the bar.
    const input = await vi.waitFor(() => {
      const found = container.querySelector<HTMLInputElement>("[data-terminal-search-input]");
      expect(found).not.toBeNull();
      expect(document.activeElement).toBe(found);
      return found;
    });
    fireEvent.change(input!, { target: { value: "needle" } });
    await vi.waitFor(() =>
      expect(search.findNext).toHaveBeenCalledWith("needle", expect.anything())
    );
    fireEvent.keyDown(input!, { key: "Escape" });
    expect(container.querySelector("[data-terminal-search-input]")).toBeNull();
    expect(terminalInput).not.toHaveBeenCalled();
  });
});
