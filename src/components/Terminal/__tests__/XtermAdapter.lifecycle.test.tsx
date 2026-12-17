/**
 * @vitest-environment jsdom
 */
import React, { Suspense } from "react";
import { act, render, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalRefreshTier } from "@/types";
import { actionService } from "@/services/ActionService";
import { keybindingService } from "@/services/KeybindingService";
import type { KeybindingResolutionResult } from "@/services/keybindingUtils";
import type { TerminalPaddingPaint } from "@/services/terminal/terminalPaddingPaint";
import {
  __testing as terminalServiceTesting,
  load as loadTerminalService,
  peek as peekTerminalService,
} from "@/services/terminal/terminalInstanceServiceAccessor";
import { usePanelStore } from "@/store/panelStore";
import { XtermAdapter } from "../XtermAdapter";
import {
  _resetCtrlVImagePasteForTests,
  registerClipboardImagePaster,
} from "../uploads/ctrlVImagePaste";

const mocks = vi.hoisted(() => {
  let keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
  let exitHandler: ((exitCode: number) => void) | null = null;
  let paddingPaintHandler: ((paint: TerminalPaddingPaint) => void) | null = null;
  const platform = { isMac: true, isWindows: false };

  const defaultAppearance = {
    fontSize: 14,
    fontFamily: "JetBrains Mono",
    performanceMode: false,
    scrollbackLines: 1_000,
    projectScrollback: undefined as number | undefined,
    wrapperBackground: "rgb(0, 0, 0)",
    screenReaderMode: false,
  };
  const appearance = { ...defaultAppearance, effectiveTheme: {} as object };

  const managed = {
    terminal: {
      rows: 24,
      cols: 80,
      options: {},
      buffer: {
        active: {
          baseY: 0,
          getLine: () => ({ translateToString: () => "" }),
        },
      },
      attachCustomKeyEventHandler: vi.fn((handler: (event: KeyboardEvent) => boolean) => {
        keyHandler = handler;
      }),
      hasSelection: vi.fn(() => false),
      getSelection: vi.fn(() => ""),
      paste: vi.fn(),
    },
    isDetached: false,
    targetCols: undefined,
    targetRows: undefined,
    isAttaching: false,
    isInputLocked: false,
  };

  const terminalInstanceService = {
    getAltBufferState: vi.fn(() => false),
    getOrCreate: vi.fn(() => managed),
    setInputLocked: vi.fn((_id: string, locked: boolean) => {
      managed.isInputLocked = locked;
    }),
    attach: vi.fn(),
    getAttachGeneration: vi.fn(() => 1),
    setVisible: vi.fn(),
    addExitListener: vi.fn((_id: string, handler: (exitCode: number) => void) => {
      exitHandler = handler;
      return vi.fn();
    }),
    resize: vi.fn(() => ({ cols: 80, rows: 24 })),
    get: vi.fn(() => managed),
    flushResize: vi.fn(),
    detach: vi.fn(),
    updateOptions: vi.fn(),
    updateRefreshTierProvider: vi.fn(),
    applyRendererPolicy: vi.fn(),
    boostRefreshRate: vi.fn(),
    addAltBufferListener: vi.fn(
      (_id: string, _callback: (isAltBuffer: boolean) => void): (() => void) => vi.fn()
    ),
    addPaddingPaintListener: vi.fn(
      (_id: string, handler: (paint: TerminalPaddingPaint) => void) => {
        paddingPaintHandler = handler;
        return vi.fn();
      }
    ),
    fetchAndRestore: vi.fn(() => Promise.resolve(false)),
    notifyUserInput: vi.fn(),
    notifyEnterPressed: vi.fn(),
  };

  // Returns the drag-over flag the adapter renders drop feedback from. Typed
  // with both parameters so tests can assert on the options the adapter passes.
  const useTerminalFileTransfer =
    vi.fn<(containerRef: unknown, options: Record<string, unknown>) => boolean>();

  const createTerminalPaintPlane = vi.fn(() => terminalInstanceService);

  return {
    appearance,
    managed,
    platform,
    terminalInstanceService,
    createTerminalPaintPlane,
    writeTerminalInputOrFleet: vi.fn(),
    useTerminalFileTransfer,
    getKeyHandler: () => keyHandler,
    getExitHandler: () => exitHandler,
    getPaddingPaintHandler: () => paddingPaintHandler,
    resetRuntime: () => {
      keyHandler = null;
      exitHandler = null;
      paddingPaintHandler = null;
      managed.isInputLocked = false;
      managed.isAttaching = false;
      (managed as { keyHandlerInstalled?: boolean }).keyHandlerInstalled = false;
      platform.isMac = true;
      platform.isWindows = false;
      // vi.clearAllMocks() drops calls but keeps implementations, so a test that
      // switches to the alt buffer would otherwise leak into the next one.
      terminalInstanceService.getAltBufferState.mockReturnValue(false);
      // mockReset also drops queued mockReturnValueOnce results, so a drag-state
      // override can never survive into the next test.
      useTerminalFileTransfer.mockReset().mockReturnValue(false);
      Object.assign(appearance, defaultAppearance, { effectiveTheme: {} });
    },
  };
});

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isMac: () => mocks.platform.isMac,
  isWindows: () => mocks.platform.isWindows,
}));

vi.mock("@/services/TerminalInstanceService", () => ({
  createTerminalPaintPlane: () => mocks.createTerminalPaintPlane(),
}));

const { noteOsc52Gesture } = vi.hoisted(() => ({ noteOsc52Gesture: vi.fn() }));
vi.mock("@/services/terminal/osc52", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/terminal/osc52")>()),
  noteOsc52Gesture,
}));

vi.mock("@/services/terminal/fleetInputRouter", () => ({
  writeTerminalInputOrFleet: mocks.writeTerminalInputOrFleet,
}));

vi.mock("../useTerminalFileTransfer", () => ({
  useTerminalFileTransfer: mocks.useTerminalFileTransfer,
}));

vi.mock("@/hooks/useTerminalAppearance", () => ({
  // Reads the mutable appearance object so tests can change appearance values
  // between rerenders (#9929 regression coverage).
  useTerminalAppearance: () => ({ ...mocks.appearance }),
}));

vi.mock("@/config/xtermConfig", () => ({
  getXtermOptions: vi.fn(
    (config: {
      fontSize: number;
      fontFamily: string;
      scrollback: number;
      theme?: object;
      screenReaderMode?: boolean;
    }) => ({
      cursorBlink: true,
      fontSize: config.fontSize,
      fontFamily: config.fontFamily,
      theme: config.theme,
      scrollback: config.scrollback,
      screenReaderMode: config.screenReaderMode ?? false,
    })
  ),
}));

vi.mock("@/config/terminalFont", () => ({
  DEFAULT_TERMINAL_FONT_FAMILY: "monospace",
  DEFAULT_TERMINAL_FONT_SIZE: 12,
  ensureTerminalFontLoaded: () => Promise.resolve(),
  terminalFontReady: Object.assign(Promise.resolve(), { status: "fulfilled", value: undefined }),
}));

vi.mock("@/services/KeybindingService", () => ({
  keybindingService: {
    normalizeKeyForBinding: vi.fn((event: KeyboardEvent) => event.key),
    getPendingChord: vi.fn(() => null),
    resolveKeybinding: vi.fn(() => ({ shouldConsume: false })),
  },
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: vi.fn(),
    get: vi.fn(() => null),
  },
}));

vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
}));

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

/** The element `renderAdapter` mounts, so `rerender` can rebuild it verbatim. */
function adapterElement(props: Partial<React.ComponentProps<typeof XtermAdapter>> = {}) {
  return (
    <Suspense fallback={null}>
      <XtermAdapter
        terminalId="term-1"
        launchAgentId="claude"
        onReady={vi.fn()}
        onExit={vi.fn()}
        onInput={vi.fn()}
        getRefreshTier={() => TerminalRefreshTier.FOCUSED}
        cwd="/repo/initial"
        {...props}
      />
    </Suspense>
  );
}

function renderAdapter(props: Partial<React.ComponentProps<typeof XtermAdapter>> = {}) {
  return render(adapterElement(props));
}

describe("XtermAdapter lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resetRuntime();

    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      cb(0);
      return 1;
    }) as typeof globalThis.requestAnimationFrame;
    globalThis.cancelAnimationFrame = vi.fn() as typeof globalThis.cancelAnimationFrame;
    globalThis.ResizeObserver = class ResizeObserver {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    } as unknown as typeof ResizeObserver;

    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => 240,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 120,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("does not detach and reattach when hot callbacks and runtime props change", async () => {
    const firstOnReady = vi.fn();
    const secondOnReady = vi.fn();
    const firstOnInput = vi.fn();
    const secondOnInput = vi.fn();
    const firstOnExit = vi.fn();
    const secondOnExit = vi.fn();

    const view = renderAdapter({
      onReady: firstOnReady,
      onInput: firstOnInput,
      onExit: firstOnExit,
      cwd: "/repo/initial",
      isInputLocked: false,
      detectedAgentId: "claude",
    });

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
    expect(firstOnReady).toHaveBeenCalledTimes(1);

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          detectedAgentId="codex"
          isInputLocked={true}
          onReady={secondOnReady}
          onExit={secondOnExit}
          onInput={secondOnInput}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/next"
        />
      </Suspense>
    );

    await waitFor(() =>
      expect(mocks.terminalInstanceService.setInputLocked).toHaveBeenLastCalledWith("term-1", true)
    );

    expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1);
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
    expect(
      mocks.terminalInstanceService.setVisible.mock.calls.some(([, visible]) => visible === false)
    ).toBe(false);
    expect(secondOnReady).not.toHaveBeenCalled();

    const getOrCreateCall = mocks.terminalInstanceService.getOrCreate.mock.calls[0] as
      | unknown[]
      | undefined;
    const cwdProvider = getOrCreateCall?.[5];
    expect(typeof cwdProvider).toBe("function");
    expect((cwdProvider as () => string)()).toBe("/repo/next");
  });

  it("announces each attach after forcing the service visible (#11445)", async () => {
    const onAttached = vi.fn();

    renderAdapter({ onAttached });

    await waitFor(() => expect(onAttached).toHaveBeenCalledTimes(1));

    // The pane re-arms its visibility observer on this signal, so it has to
    // land after the attach that bumped the generation — and after the forced
    // service-side visibility, so the two never disagree at the moment the
    // observer re-captures.
    const attachOrder = mocks.terminalInstanceService.attach.mock.invocationCallOrder[0]!;
    const visibleOrder = mocks.terminalInstanceService.setVisible.mock.invocationCallOrder[0]!;
    const attachedOrder = onAttached.mock.invocationCallOrder[0]!;
    expect(attachedOrder).toBeGreaterThan(attachOrder);
    expect(attachedOrder).toBeGreaterThan(visibleOrder);
  });

  it("announces the attach before it has settled, so consumers must gate on settle (#11640)", async () => {
    // attach() defers clearing isAttaching into a rAF for a reparented terminal,
    // so onAttached can land while the attach is still in flight. The worktree
    // reveal coordinator relies on this being a re-arm signal rather than a
    // paint trigger: repaintForReveal has no isAttaching guard, so painting
    // straight from this callback would race the terminal's own post-attach fit.
    mocks.terminalInstanceService.attach.mockImplementation(() => {
      mocks.managed.isAttaching = true;
    });
    let attachingAtAnnounce: boolean | undefined;
    const onAttached = vi.fn(() => {
      attachingAtAnnounce = mocks.managed.isAttaching;
    });

    renderAdapter({ onAttached });

    await waitFor(() => expect(onAttached).toHaveBeenCalledTimes(1));
    expect(attachingAtAnnounce).toBe(true);
  });

  it("does not re-announce an attach when only hot callbacks change (#11445)", async () => {
    const onAttached = vi.fn();

    const view = renderAdapter({ onAttached, onInput: vi.fn() });
    await waitFor(() => expect(onAttached).toHaveBeenCalledTimes(1));

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          onAttached={onAttached}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    // A re-announce with no attach behind it would re-arm the observer for
    // nothing, and an identity-unstable callback would do it on every render.
    expect(onAttached).toHaveBeenCalledTimes(1);
    expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1);
  });

  it("uses the latest input and exit callbacks without reinstalling the terminal", async () => {
    const firstOnInput = vi.fn();
    const secondOnInput = vi.fn();
    const firstOnExit = vi.fn();
    const secondOnExit = vi.fn();

    const view = renderAdapter({
      onInput: firstOnInput,
      onExit: firstOnExit,
      detectedAgentId: "claude",
    });

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          detectedAgentId="codex"
          onInput={secondOnInput}
          onExit={secondOnExit}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    const keyHandler = mocks.getKeyHandler();
    expect(keyHandler).toBeTruthy();
    keyHandler?.(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
      })
    );

    expect(mocks.writeTerminalInputOrFleet).toHaveBeenCalledWith("term-1", "\r", undefined);
    expect(firstOnInput).not.toHaveBeenCalled();
    expect(secondOnInput).toHaveBeenCalledWith("\r");
    // Plain Enter must close the synthetic `directing` state explicitly —
    // the custom key handler returns `false` before xterm's onKey/onData
    // fires, bypassing the listener-installed onEnterPressed path (#8255).
    expect(mocks.terminalInstanceService.notifyUserInput).toHaveBeenCalledWith("term-1");
    expect(mocks.terminalInstanceService.notifyEnterPressed).toHaveBeenCalledWith("term-1");

    mocks.getExitHandler()?.(7);
    expect(firstOnExit).not.toHaveBeenCalled();
    expect(secondOnExit).toHaveBeenCalledWith(7);
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
  });

  it("opens the OSC 52 window on a key the handler consumes and on a pointer press", async () => {
    const view = renderAdapter();
    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    // Plain Enter returns false before xterm's onData, so the stamp can't live there.
    const enter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", cancelable: true });
    expect(mocks.getKeyHandler()?.(enter)).toBe(false);
    expect(noteOsc52Gesture).toHaveBeenCalledWith(mocks.managed, enter);

    mocks.getKeyHandler()?.(new KeyboardEvent("keyup", { key: "Enter" }));
    expect(noteOsc52Gesture).toHaveBeenCalledTimes(1);

    const output = view.container.querySelector<HTMLElement>('[aria-label="Terminal output"]');
    for (const type of ["pointerdown", "pointerup"]) {
      const event = new MouseEvent(type, { bubbles: true });
      output?.dispatchEvent(event);
      expect(noteOsc52Gesture).toHaveBeenLastCalledWith(mocks.managed, event);
    }

    view.unmount();
    noteOsc52Gesture.mockClear();
    output?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(noteOsc52Gesture).not.toHaveBeenCalled();
  });

  it("keeps Tab and Shift+Tab as xterm-owned input without dispatching focus-region actions (#9082)", async () => {
    renderAdapter();
    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    const keyHandler = mocks.getKeyHandler();
    expect(keyHandler).toBeTruthy();

    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      code: "Tab",
      bubbles: true,
      cancelable: true,
    });
    const preventDefaultSpy = vi.spyOn(tabEvent, "preventDefault");
    const stopPropagationSpy = vi.spyOn(tabEvent, "stopPropagation");
    const tabResult = keyHandler?.(tabEvent);
    expect(tabResult).toBe(true);
    expect(preventDefaultSpy).toHaveBeenCalled();
    expect(stopPropagationSpy).toHaveBeenCalled();

    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      code: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const shiftTabPreventDefaultSpy = vi.spyOn(shiftTabEvent, "preventDefault");
    const shiftTabStopPropagationSpy = vi.spyOn(shiftTabEvent, "stopPropagation");
    const shiftTabResult = keyHandler?.(shiftTabEvent);
    expect(shiftTabResult).toBe(true);
    expect(shiftTabPreventDefaultSpy).toHaveBeenCalled();
    expect(shiftTabStopPropagationSpy).toHaveBeenCalled();

    // Held Tab (key-repeat) must also pass through — shell autocomplete and
    // many TUIs rely on sustained Tab presses.
    const repeatedTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      code: "Tab",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const repeatedTabPreventDefaultSpy = vi.spyOn(repeatedTabEvent, "preventDefault");
    const repeatedTabStopPropagationSpy = vi.spyOn(repeatedTabEvent, "stopPropagation");
    const repeatedTabResult = keyHandler?.(repeatedTabEvent);
    expect(repeatedTabResult).toBe(true);
    expect(repeatedTabPreventDefaultSpy).toHaveBeenCalled();
    expect(repeatedTabStopPropagationSpy).toHaveBeenCalled();

    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it("leaves Alt+F4 to Windows so a focused terminal does not keep the window open", async () => {
    mocks.platform.isMac = false;
    mocks.platform.isWindows = true;
    renderAdapter();
    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
    const keyHandler = mocks.getKeyHandler();

    const altF4 = new KeyboardEvent("keydown", {
      key: "F4",
      code: "F4",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    const preventDefaultSpy = vi.spyOn(altF4, "preventDefault");
    expect(keyHandler?.(altF4)).toBe(false);
    expect(preventDefaultSpy).not.toHaveBeenCalled();

    // Alt+Shift+F4 and plain F4 are still the program's.
    const altShiftF4 = new KeyboardEvent("keydown", {
      key: "F4",
      code: "F4",
      altKey: true,
      shiftKey: true,
    });
    expect(keyHandler?.(altShiftF4)).toBe(true);
    expect(keyHandler?.(new KeyboardEvent("keydown", { key: "F4", code: "F4" }))).toBe(true);
  });

  it("keeps Alt+F4 as terminal input off Windows", async () => {
    mocks.platform.isMac = false;
    renderAdapter();
    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
    const keyHandler = mocks.getKeyHandler();
    expect(
      keyHandler?.(new KeyboardEvent("keydown", { key: "F4", code: "F4", altKey: true }))
    ).toBe(true);
  });

  it("captures bare F11 so Electron's fullscreen accelerator does not fire (#9104)", async () => {
    // The regression condition is xterm v6's screen-reader mode, which skips
    // its internal preventDefault on handled keys and lets F11 bubble to the
    // Electron menu accelerator. The guard itself is unconditional, so this
    // test exercises the same handler path regardless of screenReaderMode.
    renderAdapter();
    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    const keyHandler = mocks.getKeyHandler();
    expect(keyHandler).toBeTruthy();

    const f11Event = new KeyboardEvent("keydown", {
      key: "F11",
      code: "F11",
      bubbles: true,
      cancelable: true,
    });
    const preventDefaultSpy = vi.spyOn(f11Event, "preventDefault");
    const stopPropagationSpy = vi.spyOn(f11Event, "stopPropagation");
    const f11Result = keyHandler?.(f11Event);
    expect(f11Result).toBe(true);
    expect(preventDefaultSpy).toHaveBeenCalled();
    expect(stopPropagationSpy).toHaveBeenCalled();

    // F11 with modifiers must still reach TUIs that bind them (e.g. Ctrl+F11).
    const ctrlF11Event = new KeyboardEvent("keydown", {
      key: "F11",
      code: "F11",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const ctrlPreventDefaultSpy = vi.spyOn(ctrlF11Event, "preventDefault");
    const ctrlStopPropagationSpy = vi.spyOn(ctrlF11Event, "stopPropagation");
    keyHandler?.(ctrlF11Event);
    expect(ctrlPreventDefaultSpy).not.toHaveBeenCalled();
    expect(ctrlStopPropagationSpy).not.toHaveBeenCalled();

    const shiftF11Event = new KeyboardEvent("keydown", {
      key: "F11",
      code: "F11",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const shiftPreventDefaultSpy = vi.spyOn(shiftF11Event, "preventDefault");
    const shiftStopPropagationSpy = vi.spyOn(shiftF11Event, "stopPropagation");
    keyHandler?.(shiftF11Event);
    expect(shiftPreventDefaultSpy).not.toHaveBeenCalled();
    expect(shiftStopPropagationSpy).not.toHaveBeenCalled();

    // Some input methods report key="Unidentified" with code/keyCode intact.
    // xterm still emits F11 to the PTY via keyCode 122, so the guard must too.
    const unidentifiedF11Event = new KeyboardEvent("keydown", {
      key: "Unidentified",
      code: "F11",
      keyCode: 122,
      bubbles: true,
      cancelable: true,
    });
    const unidentifiedPreventDefaultSpy = vi.spyOn(unidentifiedF11Event, "preventDefault");
    const unidentifiedStopPropagationSpy = vi.spyOn(unidentifiedF11Event, "stopPropagation");
    const unidentifiedResult = keyHandler?.(unidentifiedF11Event);
    expect(unidentifiedResult).toBe(true);
    expect(unidentifiedPreventDefaultSpy).toHaveBeenCalled();
    expect(unidentifiedStopPropagationSpy).toHaveBeenCalled();

    expect(actionService.dispatch).not.toHaveBeenCalled();
  });

  it("re-applies renderer policy when a stable tier provider returns a new tier", async () => {
    let tier = TerminalRefreshTier.BACKGROUND;
    const getRefreshTier = vi.fn(() => tier);

    const view = renderAdapter({ getRefreshTier });

    await waitFor(() =>
      expect(mocks.terminalInstanceService.applyRendererPolicy).toHaveBeenLastCalledWith(
        "term-1",
        TerminalRefreshTier.BACKGROUND
      )
    );

    mocks.terminalInstanceService.applyRendererPolicy.mockClear();
    tier = TerminalRefreshTier.VISIBLE;

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          getRefreshTier={getRefreshTier}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    await waitFor(() =>
      expect(mocks.terminalInstanceService.applyRendererPolicy).toHaveBeenLastCalledWith(
        "term-1",
        TerminalRefreshTier.VISIBLE
      )
    );
    expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1);
  });

  it("applies theme changes in-place without detaching or reattaching (#9929)", async () => {
    const view = renderAdapter();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
    // Mount applies options through getOrCreate — no redundant updateOptions
    // call. (The real getOrCreate routes existing instances through
    // updateOptions internally; the adapter records what it passed to
    // getOrCreate as applied, which is what keeps this assertion valid with
    // the simplified mock.)
    expect(mocks.terminalInstanceService.updateOptions).not.toHaveBeenCalled();

    const newTheme = { background: "#ff0000" };
    mocks.appearance.effectiveTheme = newTheme;

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    // Theme-only change forwards exactly the theme key — including unchanged
    // fontSize/fontFamily would trigger a refit of every mounted terminal.
    await waitFor(() =>
      expect(mocks.terminalInstanceService.updateOptions).toHaveBeenCalledWith("term-1", {
        theme: newTheme,
      })
    );
    expect(mocks.terminalInstanceService.updateOptions).toHaveBeenCalledTimes(1);

    // The attach lifecycle must not re-run: no detach (which blurs the focused
    // terminal), no re-attach, no visibility flicker, no instance re-creation.
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
    expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1);
    expect(mocks.terminalInstanceService.getOrCreate).toHaveBeenCalledTimes(1);
    expect(
      mocks.terminalInstanceService.setVisible.mock.calls.some(([, visible]) => visible === false)
    ).toBe(false);

    // Real unmount still tears down through detach exactly once.
    view.unmount();
    expect(mocks.terminalInstanceService.detach).toHaveBeenCalledTimes(1);
  });

  it("applies font size changes via updateOptions without an attach cycle (#9929)", async () => {
    const view = renderAdapter();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    mocks.appearance.fontSize = 16;

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    await waitFor(() =>
      expect(mocks.terminalInstanceService.updateOptions).toHaveBeenCalledWith("term-1", {
        fontSize: 16,
      })
    );
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
    expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1);
  });

  it("does not call updateOptions when appearance is unchanged across rerenders (#9929)", async () => {
    const view = renderAdapter();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/next"
        />
      </Suspense>
    );

    expect(mocks.terminalInstanceService.updateOptions).not.toHaveBeenCalled();
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
    expect(mocks.terminalInstanceService.getOrCreate).toHaveBeenCalledTimes(1);
  });

  it("batches simultaneous appearance changes into a single delta call (#9929)", async () => {
    const view = renderAdapter();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));

    const newTheme = { background: "#00ff00" };
    mocks.appearance.effectiveTheme = newTheme;
    mocks.appearance.fontSize = 18;

    view.rerender(
      <Suspense fallback={null}>
        <XtermAdapter
          terminalId="term-1"
          launchAgentId="claude"
          onReady={vi.fn()}
          onExit={vi.fn()}
          onInput={vi.fn()}
          getRefreshTier={() => TerminalRefreshTier.FOCUSED}
          cwd="/repo/initial"
        />
      </Suspense>
    );

    await waitFor(() =>
      expect(mocks.terminalInstanceService.updateOptions).toHaveBeenCalledWith("term-1", {
        theme: newTheme,
        fontSize: 18,
      })
    );
    expect(mocks.terminalInstanceService.updateOptions).toHaveBeenCalledTimes(1);
    expect(mocks.terminalInstanceService.detach).not.toHaveBeenCalled();
  });

  describe("Option+Arrow word navigation (#11154)", () => {
    function resolution(shouldConsume: boolean): KeybindingResolutionResult {
      return { match: undefined, chordPrefix: false, shouldConsume };
    }

    beforeEach(() => {
      // vi.clearAllMocks() keeps implementations and queued `Once` values, so the
      // chord tests below would otherwise bleed into each other. mockReset drops
      // both; re-establish the pass-through defaults.
      vi.mocked(keybindingService.getPendingChord).mockReset().mockReturnValue(null);
      vi.mocked(keybindingService.resolveKeybinding).mockReset().mockReturnValue(resolution(false));
    });

    async function mountAndGetKeyHandler(props: Parameters<typeof renderAdapter>[0] = {}) {
      renderAdapter(props);
      await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
      const keyHandler = mocks.getKeyHandler();
      expect(keyHandler).toBeTruthy();
      return keyHandler!;
    }

    function optionArrow(key: "ArrowLeft" | "ArrowRight", init: KeyboardEventInit = {}) {
      return new KeyboardEvent("keydown", {
        key,
        code: key,
        altKey: true,
        bubbles: true,
        cancelable: true,
        ...init,
      });
    }

    it.each([
      ["ArrowLeft", "\x1bb"],
      ["ArrowRight", "\x1bf"],
    ] as const)("writes the word-navigation sequence for Option+%s", async (key, sequence) => {
      const onInput = vi.fn();
      const keyHandler = await mountAndGetKeyHandler({ onInput });

      const event = optionArrow(key);
      const preventDefaultSpy = vi.spyOn(event, "preventDefault");
      const stopPropagationSpy = vi.spyOn(event, "stopPropagation");

      // `false` suppresses xterm's own CSI modifier arrow, which readline ignores.
      expect(keyHandler(event)).toBe(false);
      expect(preventDefaultSpy).toHaveBeenCalled();
      expect(stopPropagationSpy).toHaveBeenCalled();
      expect(mocks.writeTerminalInputOrFleet).toHaveBeenCalledWith("term-1", sequence, undefined);
      // `return false` bypasses xterm's onData, so input tracking is replicated here.
      expect(mocks.terminalInstanceService.notifyUserInput).toHaveBeenCalledWith("term-1");
      expect(onInput).toHaveBeenCalledWith(sequence);
    });

    it("does not turn modified arrows into word-navigation input", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      keyHandler(optionArrow("ArrowLeft", { shiftKey: true }));
      keyHandler(optionArrow("ArrowRight", { ctrlKey: true }));
      keyHandler(optionArrow("ArrowLeft", { metaKey: true }));

      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
      expect(mocks.terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
    });

    it("keeps writing while the key is held", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      // The shared `event.repeat` early return would otherwise hand repeats back
      // to xterm, so a held Option+Left would jump one word and then stall.
      expect(keyHandler(optionArrow("ArrowLeft", { repeat: true }))).toBe(false);
      expect(mocks.writeTerminalInputOrFleet).toHaveBeenCalledWith("term-1", "\x1bb", undefined);
    });

    it("keeps a held Option+Arrow out of the chord state machine", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      // A chord IS pending and would consume the key — an auto-repeat must not
      // reach it, or a held arrow completes a chord the user never re-pressed.
      vi.mocked(keybindingService.getPendingChord).mockReturnValue("Cmd+K");
      vi.mocked(keybindingService.resolveKeybinding).mockReturnValue(resolution(true));

      expect(keyHandler(optionArrow("ArrowLeft", { repeat: true }))).toBe(false);

      expect(keybindingService.getPendingChord).not.toHaveBeenCalled();
      expect(keybindingService.resolveKeybinding).not.toHaveBeenCalled();
      expect(mocks.writeTerminalInputOrFleet).toHaveBeenCalledWith("term-1", "\x1bb", undefined);
    });

    it("leaves Option+Arrow to a full-screen TUI on the alt buffer", async () => {
      const onInput = vi.fn();
      const keyHandler = await mountAndGetKeyHandler({ onInput });

      // Flipped after the handler is installed: the handler is installed once, so
      // reading the buffer mode at install time would silently freeze it.
      mocks.terminalInstanceService.getAltBufferState.mockReturnValue(true);

      // A TUI decodes xterm's CSI modifier arrow itself; rewriting it would hand
      // the app a Meta+B/F instead of the Alt+Arrow it bound.
      expect(keyHandler(optionArrow("ArrowLeft"))).toBe(true);
      expect(keyHandler(optionArrow("ArrowRight", { repeat: true }))).toBe(true);
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
      expect(onInput).not.toHaveBeenCalled();

      // ...and word jump resumes when the TUI exits back to the shell.
      mocks.terminalInstanceService.getAltBufferState.mockReturnValue(false);
      expect(keyHandler(optionArrow("ArrowLeft"))).toBe(false);
      expect(mocks.writeTerminalInputOrFleet).toHaveBeenCalledWith("term-1", "\x1bb", undefined);
    });

    it("leaves Option+Arrow to xterm's composition handling during IME input", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      expect(keyHandler(optionArrow("ArrowLeft", { isComposing: true }))).toBe(true);
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
    });

    it("leaves Option+Arrow to xterm off macOS, including on repeat", async () => {
      mocks.platform.isMac = false;
      const onInput = vi.fn();
      const keyHandler = await mountAndGetKeyHandler({ onInput });

      expect(keyHandler(optionArrow("ArrowLeft"))).toBe(true);
      expect(keyHandler(optionArrow("ArrowRight", { repeat: true }))).toBe(true);
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
      expect(mocks.terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
      expect(onInput).not.toHaveBeenCalled();
    });

    it("swallows Option+Arrow without writing while input is locked", async () => {
      const onInput = vi.fn();
      const keyHandler = await mountAndGetKeyHandler({ isInputLocked: true, onInput });
      mocks.managed.isInputLocked = true;

      expect(keyHandler(optionArrow("ArrowLeft"))).toBe(false);
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
      expect(mocks.terminalInstanceService.notifyUserInput).not.toHaveBeenCalled();
      expect(onInput).not.toHaveBeenCalled();
    });

    it("lets a pending chord consume Option+Arrow before word navigation", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      vi.mocked(keybindingService.getPendingChord).mockReturnValueOnce("Cmd+K");
      vi.mocked(keybindingService.resolveKeybinding).mockReturnValueOnce(resolution(true));

      expect(keyHandler(optionArrow("ArrowLeft"))).toBe(false);
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
    });
  });

  describe("a shortcut bound to an action whose palette pick redirects", () => {
    beforeEach(() => {
      vi.mocked(keybindingService.getPendingChord).mockReset().mockReturnValue("Cmd+K");
      vi.mocked(keybindingService.resolveKeybinding)
        .mockReset()
        .mockReturnValue({
          match: { actionId: "git.commit" },
          chordPrefix: false,
          shouldConsume: true,
        } as KeybindingResolutionResult);
      vi.mocked(actionService.get).mockImplementation(((actionId: string) =>
        actionId === "git.commit"
          ? { enabled: true, paletteRedirectTo: "worktree.openReviewHub" }
          : null) as unknown as typeof actionService.get);
      vi.mocked(actionService.dispatch).mockResolvedValue({ ok: true, result: undefined });
    });

    afterEach(() => {
      vi.mocked(keybindingService.getPendingChord).mockReset().mockReturnValue(null);
      vi.mocked(keybindingService.resolveKeybinding)
        .mockReset()
        .mockReturnValue({ match: undefined, chordPrefix: false, shouldConsume: false });
      vi.mocked(actionService.get).mockReset().mockReturnValue(null);
      vi.mocked(actionService.dispatch).mockReset();
    });

    it("runs the redirect target and keeps the key from the terminal", async () => {
      renderAdapter();
      await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
      const keyHandler = mocks.getKeyHandler()!;

      const handled = keyHandler(
        new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true, cancelable: true })
      );

      expect(handled).toBe(false);
      expect(actionService.dispatch).toHaveBeenCalledTimes(1);
      expect(actionService.dispatch).toHaveBeenCalledWith(
        "worktree.openReviewHub",
        undefined,
        expect.objectContaining({ source: "keybinding" })
      );
      expect(mocks.writeTerminalInputOrFleet).not.toHaveBeenCalled();
    });
  });

  describe("terminal clipboard keys (Windows/Linux conventions)", () => {
    function resolution(shouldConsume: boolean): KeybindingResolutionResult {
      return { match: undefined, chordPrefix: false, shouldConsume };
    }

    const clipboard = {
      writeText: vi.fn<(text: string) => Promise<void>>(() => Promise.resolve()),
      readText: vi.fn<() => Promise<string>>(() => Promise.resolve("pasted-text")),
    };

    beforeEach(() => {
      vi.mocked(keybindingService.getPendingChord).mockReset().mockReturnValue(null);
      vi.mocked(keybindingService.resolveKeybinding).mockReset().mockReturnValue(resolution(false));
      clipboard.writeText.mockClear().mockResolvedValue(undefined);
      clipboard.readText.mockClear().mockResolvedValue("pasted-text");
      Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
      mocks.platform.isMac = false;
    });

    async function mountAndGetKeyHandler() {
      renderAdapter();
      await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
      const keyHandler = mocks.getKeyHandler();
      expect(keyHandler).toBeTruthy();
      return keyHandler!;
    }

    function key(init: KeyboardEventInit) {
      return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    }

    it("copies the selection on Ctrl+Shift+C and consumes the event", async () => {
      const keyHandler = await mountAndGetKeyHandler();
      mocks.managed.terminal.hasSelection.mockReturnValue(true);
      mocks.managed.terminal.getSelection.mockReturnValue("selected output");

      expect(keyHandler(key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }))).toBe(
        false
      );

      expect(clipboard.writeText).toHaveBeenCalledWith("selected output");
      expect(keybindingService.resolveKeybinding).not.toHaveBeenCalled();
    });

    it("consumes Ctrl+Shift+C with no selection without writing or firing app shortcuts", async () => {
      const keyHandler = await mountAndGetKeyHandler();
      mocks.managed.terminal.hasSelection.mockReturnValue(false);

      expect(keyHandler(key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }))).toBe(
        false
      );

      expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(keybindingService.resolveKeybinding).not.toHaveBeenCalled();
    });

    it("pastes through terminal.paste on Ctrl+Shift+V", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      expect(keyHandler(key({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true }))).toBe(
        false
      );

      await waitFor(() => expect(mocks.managed.terminal.paste).toHaveBeenCalledWith("pasted-text"));
    });

    it("pastes on Shift+Insert", async () => {
      const keyHandler = await mountAndGetKeyHandler();

      expect(keyHandler(key({ key: "Insert", code: "Insert", shiftKey: true }))).toBe(false);

      await waitFor(() => expect(mocks.managed.terminal.paste).toHaveBeenCalledWith("pasted-text"));
    });

    describe("with an image on the clipboard", () => {
      const pasteKey = () => key({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
      let unregister: () => void = () => {};

      afterEach(() => {
        unregister();
        _resetCtrlVImagePasteForTests();
      });

      function registerPaster(outcome: Promise<"inserted" | "empty" | "failed">) {
        const paster = vi.fn<() => Promise<"inserted" | "empty" | "failed">>(() => outcome);
        unregister = registerClipboardImagePaster("term-1", paster);
        return paster;
      }

      it("pastes the image when Ctrl+Shift+V finds no text", async () => {
        clipboard.readText.mockResolvedValue("");
        const paster = registerPaster(Promise.resolve("inserted"));
        const keyHandler = await mountAndGetKeyHandler();

        expect(keyHandler(pasteKey())).toBe(false);

        await waitFor(() => expect(paster).toHaveBeenCalledTimes(1));
        expect(mocks.managed.terminal.paste).not.toHaveBeenCalled();
      });

      it("pastes the image on Shift+Insert too", async () => {
        clipboard.readText.mockResolvedValue("");
        const paster = registerPaster(Promise.resolve("inserted"));
        const keyHandler = await mountAndGetKeyHandler();

        keyHandler(key({ key: "Insert", code: "Insert", shiftKey: true }));

        await waitFor(() => expect(paster).toHaveBeenCalledTimes(1));
      });

      it("pastes the text when the clipboard carries both", async () => {
        const paster = registerPaster(Promise.resolve("inserted"));
        const keyHandler = await mountAndGetKeyHandler();

        keyHandler(pasteKey());

        await waitFor(() =>
          expect(mocks.managed.terminal.paste).toHaveBeenCalledWith("pasted-text")
        );
        expect(paster).not.toHaveBeenCalled();
      });

      it("sends one image while the first is still saving", async () => {
        clipboard.readText.mockResolvedValue("");
        let finish!: (outcome: "inserted") => void;
        const paster = registerPaster(
          new Promise((resolve) => {
            finish = resolve;
          })
        );
        const keyHandler = await mountAndGetKeyHandler();

        keyHandler(pasteKey());
        await waitFor(() => expect(paster).toHaveBeenCalledTimes(1));
        keyHandler(pasteKey());
        await waitFor(() => expect(clipboard.readText).toHaveBeenCalledTimes(2));
        await Promise.resolve();
        expect(paster).toHaveBeenCalledTimes(1);

        await act(async () => {
          finish("inserted");
        });
        keyHandler(pasteKey());
        await waitFor(() => expect(paster).toHaveBeenCalledTimes(2));
      });

      it("drops the image when input locks while the clipboard is read", async () => {
        let resolveText!: (text: string) => void;
        clipboard.readText.mockReturnValue(
          new Promise((resolve) => {
            resolveText = resolve;
          })
        );
        const paster = registerPaster(Promise.resolve("inserted"));
        const keyHandler = await mountAndGetKeyHandler();

        keyHandler(pasteKey());
        mocks.managed.isInputLocked = true;
        await act(async () => {
          resolveText("");
        });

        expect(paster).not.toHaveBeenCalled();
      });

      it("leaves a text-less clipboard alone when no paster is registered", async () => {
        clipboard.readText.mockResolvedValue("");
        const keyHandler = await mountAndGetKeyHandler();

        expect(keyHandler(pasteKey())).toBe(false);

        await waitFor(() => expect(clipboard.readText).toHaveBeenCalled());
        expect(mocks.managed.terminal.paste).not.toHaveBeenCalled();
      });
    });

    it("never pastes while input is locked", async () => {
      const keyHandler = await mountAndGetKeyHandler();
      mocks.managed.isInputLocked = true;

      expect(keyHandler(key({ key: "V", code: "KeyV", ctrlKey: true, shiftKey: true }))).toBe(
        false
      );

      await Promise.resolve();
      expect(clipboard.readText).not.toHaveBeenCalled();
      expect(mocks.managed.terminal.paste).not.toHaveBeenCalled();
    });

    it("leaves Ctrl+Shift+C to normal resolution on macOS", async () => {
      mocks.platform.isMac = true;
      const keyHandler = await mountAndGetKeyHandler();

      keyHandler(key({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true }));

      expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(keybindingService.resolveKeybinding).toHaveBeenCalled();
    });
  });

  describe("file drop overlay", () => {
    function overlayIn(container: HTMLElement): HTMLElement {
      const overlay = container.querySelector<HTMLElement>("[data-visible]");
      if (!overlay) throw new Error("drop overlay not rendered");
      return overlay;
    }

    it("stays mounted while hidden so the exit transition can play", async () => {
      mocks.useTerminalFileTransfer.mockReturnValue(false);
      const { container } = renderAdapter();
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      expect(overlayIn(container).dataset.visible).toBe("false");
    });

    it("becomes visible while files are dragged over the terminal", async () => {
      mocks.useTerminalFileTransfer.mockReturnValue(true);
      const { container } = renderAdapter();
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      expect(overlayIn(container).dataset.visible).toBe("true");
    });

    it("stays hidden while input is locked, even mid-drag", async () => {
      mocks.useTerminalFileTransfer.mockReturnValue(true);
      const { container } = renderAdapter({ isInputLocked: true });
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      expect(overlayIn(container).dataset.visible).toBe("false");
    });

    it("is decorative — the drag itself is the announcement", async () => {
      mocks.useTerminalFileTransfer.mockReturnValue(true);
      const { container } = renderAdapter();
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      const overlay = overlayIn(container);
      expect(overlay.getAttribute("aria-hidden")).toBe("true");
      expect(overlay.getAttribute("role")).toBeNull();
    });

    it("forwards the runtime agent identity that decides the drop format", async () => {
      renderAdapter({ launchAgentId: "claude", detectedAgentId: "codex", agentState: "working" });
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      const [, options] = mocks.useTerminalFileTransfer.mock.calls.at(-1)!;
      expect(options).toMatchObject({
        launchAgentId: "claude",
        detectedAgentId: "codex",
        agentState: "working",
      });
    });

    // The hook can only select the panel a drop landed on if the owner's
    // callback reaches it — and the option is optional, so losing this wiring
    // would compile, leave every hook-level test green, and quietly restore
    // #11809. Consumers whose xterm owns no selectable panel (the Assistant,
    // the Dev Preview console) pass nothing, so absence has to survive too.
    it("forwards the owner's drop-selection callback, and its absence", async () => {
      const onDropSelect = vi.fn();
      const { rerender } = renderAdapter({ onDropSelect });
      await waitFor(() => expect(mocks.useTerminalFileTransfer).toHaveBeenCalled());

      const [, withOwner] = mocks.useTerminalFileTransfer.mock.calls.at(-1)!;
      expect(withOwner.onDropSelect).toBe(onDropSelect);

      rerender(adapterElement({}));
      await waitFor(() => {
        const [, withoutOwner] = mocks.useTerminalFileTransfer.mock.calls.at(-1)!;
        expect(withoutOwner.onDropSelect).toBeUndefined();
      });
    });
  });

  describe("padding paint (#13160)", () => {
    const painted: TerminalPaddingPaint = {
      top: "#141414",
      right: "#141414",
      bottom: "#191919",
      left: null,
      gridWidth: 720,
      gridHeight: 408,
    };

    async function mountWithScrollable() {
      const view = renderAdapter();
      await waitFor(() => expect(mocks.getPaddingPaintHandler()).not.toBeNull());
      const host = view.container.querySelector<HTMLElement>('[aria-label="Terminal output"]')!;
      const scrollable = document.createElement("div");
      scrollable.className = "xterm-scrollable-element";
      host.appendChild(scrollable);
      const wrapper = host.parentElement!;
      return { view, wrapper, scrollable };
    }

    it("extends app-painted edges into the padding and the grid remainder", async () => {
      const { wrapper, scrollable } = await mountWithScrollable();
      expect(wrapper.style.backgroundImage).toBe("");

      act(() => mocks.getPaddingPaintHandler()!(painted));

      expect(wrapper.style.backgroundColor).toBe("rgb(0, 0, 0)");
      // jsdom normalises the colours to rgb().
      expect(wrapper.style.backgroundImage).toContain("rgb(20, 20, 20)");
      expect(wrapper.style.backgroundImage).toContain("rgb(25, 25, 25)");
      expect(wrapper.className).toContain("pl-3");
      // The right remainder sits on xterm's scrollable element, past the grid.
      expect(scrollable.style.backgroundImage).toContain("rgb(20, 20, 20)");
      expect(scrollable.style.backgroundPosition).toContain("720px");

      // Back to the default background: every layer clears.
      act(() =>
        mocks.getPaddingPaintHandler()!({
          top: null,
          right: null,
          bottom: null,
          left: null,
          gridWidth: 0,
          gridHeight: 0,
        })
      );
      expect(wrapper.style.backgroundImage).toBe("");
      expect(scrollable.style.backgroundImage).toBe("");
    });

    it("leaves the alt buffer's unpadded layout untouched", async () => {
      mocks.terminalInstanceService.getAltBufferState.mockReturnValue(true);
      const { wrapper, scrollable } = await mountWithScrollable();

      act(() => mocks.getPaddingPaintHandler()!(painted));

      expect(wrapper.className).toContain("terminal-alt-buffer");
      expect(wrapper.style.backgroundImage).toBe("");
      expect(scrollable.style.backgroundImage).toBe("");
    });

    it("unsubscribes on unmount", async () => {
      const { view } = await mountWithScrollable();
      const unsubscribe =
        mocks.terminalInstanceService.addPaddingPaintListener.mock.results[0]!.value;
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
  });
});

describe("XtermAdapter with the terminal service unloaded", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resetRuntime();
    terminalServiceTesting.reset();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        disconnect = vi.fn();
        unobserve = vi.fn();
      }
    );
  });

  afterEach(async () => {
    cleanup();
    vi.unstubAllGlobals();
    await loadTerminalService();
  });

  it("loads the service before creating the terminal", async () => {
    const serviceAtCreate: unknown[] = [];
    mocks.terminalInstanceService.getOrCreate.mockImplementationOnce(() => {
      serviceAtCreate.push(peekTerminalService());
      return mocks.managed;
    });

    expect(peekTerminalService()).toBeNull();
    renderAdapter();
    expect(mocks.terminalInstanceService.getOrCreate).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalled());
    expect(serviceAtCreate).toEqual([mocks.terminalInstanceService]);
  });

  it("creates synchronously within the mount once the service is loaded", async () => {
    await loadTerminalService();

    renderAdapter();

    // Later layout effects (renderer policy) must find the terminal already
    // placed, so a loaded service may not add a microtask before creation.
    expect(mocks.terminalInstanceService.getOrCreate).toHaveBeenCalledTimes(1);
    expect(mocks.terminalInstanceService.getOrCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.terminalInstanceService.applyRendererPolicy.mock.invocationCallOrder[0]!
    );
  });

  it("follows the alt buffer from the terminal it created, and stops on unmount", async () => {
    let onAltBuffer: ((isAltBuffer: boolean) => void) | null = null;
    const unsubscribe = vi.fn();
    mocks.terminalInstanceService.addAltBufferListener.mockImplementationOnce(
      (_id: string, callback: (isAltBuffer: boolean) => void) => {
        onAltBuffer = callback;
        return unsubscribe;
      }
    );

    const view = renderAdapter();
    await waitFor(() => expect(onAltBuffer).not.toBeNull());
    // Subscribed to the instance it created, not before it existed.
    expect(
      mocks.terminalInstanceService.addAltBufferListener.mock.invocationCallOrder[0]
    ).toBeGreaterThan(mocks.terminalInstanceService.getOrCreate.mock.invocationCallOrder[0]!);
    const wrapper = view.container.querySelector('[aria-label="Terminal output"]')!.parentElement!;
    expect(wrapper.className).not.toContain("terminal-alt-buffer");

    act(() => onAltBuffer!(true));
    expect(wrapper.className).toContain("terminal-alt-buffer");
    act(() => onAltBuffer!(false));
    expect(wrapper.className).not.toContain("terminal-alt-buffer");

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("locks a terminal mounted locked once the service has created it", async () => {
    renderAdapter({ isInputLocked: true });
    expect(peekTerminalService()).toBeNull();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalled());
    expect(mocks.terminalInstanceService.setInputLocked).toHaveBeenCalledWith("term-1", true);
    expect(
      mocks.terminalInstanceService.setInputLocked.mock.invocationCallOrder.at(-1)
    ).toBeGreaterThan(mocks.terminalInstanceService.getOrCreate.mock.invocationCallOrder[0]!);
    expect(mocks.managed.isInputLocked).toBe(true);
  });

  it("keeps a lock switched on while the service loads", async () => {
    const view = renderAdapter({ isInputLocked: false });
    view.rerender(adapterElement({ isInputLocked: true }));
    // The lock effect ran with nothing to apply it to.
    expect(peekTerminalService()).toBeNull();
    expect(mocks.terminalInstanceService.setInputLocked).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalled());
    expect(mocks.terminalInstanceService.setInputLocked).toHaveBeenCalledWith("term-1", true);
    expect(mocks.managed.isInputLocked).toBe(true);
  });

  it("does not lock an unlocked terminal when attaching it", async () => {
    renderAdapter({ isInputLocked: false });

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalled());
    expect(mocks.terminalInstanceService.setInputLocked).not.toHaveBeenCalledWith("term-1", true);
    expect(mocks.managed.isInputLocked).toBe(false);
  });

  it("raises the attach error when the service fails to load, and attaches on retry", async () => {
    const setAttachError = vi.spyOn(usePanelStore.getState(), "setTerminalAttachError");
    const clearAttachError = vi.spyOn(usePanelStore.getState(), "clearTerminalAttachError");
    mocks.createTerminalPaintPlane.mockImplementationOnce(() => {
      throw new Error("chunk failed to load");
    });

    renderAdapter();

    await waitFor(() =>
      expect(setAttachError).toHaveBeenCalledWith("term-1", "chunk failed to load")
    );
    expect(peekTerminalService()).toBeNull();
    expect(mocks.terminalInstanceService.getOrCreate).not.toHaveBeenCalled();

    // The banner's Retry loads the service again.
    await act(async () => {
      await loadTerminalService();
    });

    await waitFor(() => expect(mocks.terminalInstanceService.attach).toHaveBeenCalledTimes(1));
    expect(mocks.terminalInstanceService.getOrCreate).toHaveBeenCalledTimes(1);
    expect(clearAttachError).toHaveBeenCalledWith("term-1");

    setAttachError.mockRestore();
    clearAttachError.mockRestore();
  });

  it("does not create the terminal when it unmounts while the service loads", async () => {
    const view = renderAdapter();
    view.unmount();

    await loadTerminalService();
    await act(async () => {});

    expect(mocks.terminalInstanceService.getOrCreate).not.toHaveBeenCalled();
    expect(mocks.terminalInstanceService.attach).not.toHaveBeenCalled();
  });
});
