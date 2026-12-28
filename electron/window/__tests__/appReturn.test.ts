import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow, WebContents } from "electron";
import type { WindowContext, WindowRegistry } from "../WindowRegistry.js";

type Handler = () => void;

const electronMock = vi.hoisted(() => ({
  appHandlers: new Map<string, Set<() => void>>(),
  focused: null as { id: number } | null,
}));

vi.mock("electron", () => ({
  app: {
    on: (event: string, handler: Handler) => {
      const handlers = electronMock.appHandlers.get(event) ?? new Set();
      handlers.add(handler);
      electronMock.appHandlers.set(event, handlers);
    },
    removeListener: (event: string, handler: Handler) => {
      electronMock.appHandlers.get(event)?.delete(handler);
    },
  },
  BrowserWindow: { getFocusedWindow: () => electronMock.focused },
}));

const views = vi.hoisted(() => new Map<number, unknown>());

vi.mock("../webContentsRegistry.js", () => ({
  getAppWebContents: (win: { id: number }) => views.get(win.id),
}));

const { setupAppReturn } = await import("../appReturn.js");
const { resetPowerPolicyForTesting, updatePowerObservations } = await import("../powerPolicy.js");

interface FakeView {
  wc: WebContents;
  send: ReturnType<typeof vi.fn>;
}

function fakeView(): FakeView {
  const send = vi.fn();
  return {
    send,
    wc: { isDestroyed: () => false, send } as unknown as WebContents,
  };
}

function fakeWindow(id: number): BrowserWindow {
  return { id, isDestroyed: () => false } as unknown as BrowserWindow;
}

function returns(view: FakeView): unknown[] {
  return view.send.mock.calls.map(([, envelope]) => envelope);
}

describe("setupAppReturn (#18583)", () => {
  const START = 1_000_000;
  const main = fakeWindow(1);
  const second = fakeWindow(2);
  const canopy = fakeWindow(9);
  let projectWindows: BrowserWindow[];
  let bridged: boolean;
  let teardown: () => void;

  /** Puts a window's focus event and the policy's answer to it through, as powerMonitor does. */
  function focus(win: BrowserWindow): void {
    electronMock.focused = win;
    updatePowerObservations({ anyWindowFocused: true, screenLocked: false });
    for (const handler of electronMock.appHandlers.get("browser-window-focus") ?? []) handler();
  }

  function leaveApp(): void {
    electronMock.focused = null;
    updatePowerObservations({ anyWindowFocused: false });
  }

  /** Runs the turn a return waits for. */
  function settle(): void {
    vi.advanceTimersByTime(1);
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    resetPowerPolicyForTesting();
    electronMock.appHandlers.clear();
    electronMock.focused = main;
    views.clear();
    projectWindows = [main, second];
    bridged = false;
    const registry = {
      all: () => projectWindows.map((win) => ({ windowId: win.id }) as WindowContext),
      getByWindowId: (id: number) =>
        projectWindows.some((win) => win.id === id)
          ? ({
              windowId: id,
              services: {
                projectViewManager: { isSwitchBridged: () => bridged },
              },
            } as unknown as WindowContext)
          : undefined,
    } satisfies Pick<WindowRegistry, "all" | "getByWindowId">;
    teardown = setupAppReturn(registry);
  });

  afterEach(() => {
    teardown();
    resetPowerPolicyForTesting();
    vi.useRealTimers();
  });

  it("sends an absence once, to the view on screen at the return, and nothing on later switches", () => {
    const a = fakeView();
    const b = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);

    // The user switches to B, and focus lands on the window again.
    views.set(1, b.wc);
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(b.send).not.toHaveBeenCalled();

    // B's own absence starts after the return A was told about, so nothing A
    // summarized can fall inside it.
    vi.advanceTimersByTime(60_000);
    const leftAgainAt = Date.now();
    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(returns(b)).toEqual([
      { name: "app:returned", payload: { awaySince: leftAgainAt, returnedAt: expect.any(Number) } },
    ]);
    expect(a.send).toHaveBeenCalledTimes(1);
  });

  it("tells the view shown at the return, not the one the user left", () => {
    const a = fakeView();
    const b = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(30_000);
    views.set(1, b.wc);
    vi.advanceTimersByTime(30_000);
    focus(main);
    settle();

    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).toHaveBeenCalledTimes(1);
  });

  it("waits out a switch it lands in, and tells the view the switch leaves on screen", () => {
    const incoming = fakeView();
    const restored = fakeView();
    views.set(1, incoming.wc);
    bridged = true;

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    vi.advanceTimersByTime(5_000);
    expect(incoming.send).not.toHaveBeenCalled();

    // The incoming view never painted, so the switch rolled back.
    views.set(1, restored.wc);
    bridged = false;
    vi.advanceTimersByTime(1_000);

    expect(incoming.send).not.toHaveBeenCalled();
    expect(returns(restored)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);
  });

  it("doesn't count moving between two Daintree windows", () => {
    const a = fakeView();
    const b = fakeView();
    views.set(1, a.wc);
    views.set(2, b.wc);

    focus(second);
    settle();
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();

    expect(a.send).not.toHaveBeenCalled();
    expect(b.send).not.toHaveBeenCalled();
  });

  it("ignores an absence under three seconds, and doesn't add it to the next", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(2_000);
    focus(main);
    settle();
    expect(a.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    leaveApp();
    vi.advanceTimersByTime(2_000);
    focus(main);
    settle();
    expect(a.send).not.toHaveBeenCalled();
  });

  it("keeps a short absence's start when the focus that ended it doesn't last", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(2_000);
    focus(main);
    leaveApp();
    settle();
    vi.advanceTimersByTime(60_000);
    focus(main);
    const returnedAt = Date.now();
    settle();

    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt } },
    ]);
  });

  it("starts from a blur whose confirmation comes after a lock", () => {
    const a = fakeView();
    views.set(1, a.wc);

    vi.advanceTimersByTime(50);
    updatePowerObservations({ screenLocked: true });
    vi.advanceTimersByTime(50);
    electronMock.focused = null;
    updatePowerObservations({ anyWindowFocused: false }, START);
    vi.advanceTimersByTime(60_000);
    focus(main);
    const returnedAt = Date.now();
    settle();

    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt } },
    ]);
  });

  it("counts a screen lock, which takes no focus (#14885)", () => {
    const a = fakeView();
    views.set(1, a.wc);

    updatePowerObservations({ screenLocked: true });
    vi.advanceTimersByTime(60_000);
    settle();
    expect(a.send).not.toHaveBeenCalled();
    updatePowerObservations({ screenLocked: false });
    settle();

    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);
  });

  it("counts from whichever of the blur and the lock came first, and waits for both to end", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(10_000);
    updatePowerObservations({ screenLocked: true });
    vi.advanceTimersByTime(60_000);
    updatePowerObservations({ screenLocked: false });
    settle();
    expect(a.send).not.toHaveBeenCalled();

    focus(main);
    settle();
    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);
  });

  it("keeps the absence's start when a focus doesn't last", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    leaveApp();
    settle();
    expect(a.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);
  });

  it("holds a return into a window with no project until a project window has focus", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(canopy);
    const returnedAt = Date.now();
    settle();
    expect(a.send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt } },
    ]);
  });

  it("doesn't stretch a held return over a later absence", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(canopy);
    const returnedAt = Date.now();
    settle();

    // A glance away leaves the held return as it is.
    vi.advanceTimersByTime(60_000);
    leaveApp();
    vi.advanceTimersByTime(1_000);
    focus(main);
    settle();
    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt } },
    ]);
    a.send.mockClear();

    // An absence of its own takes the held one's place.
    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(canopy);
    settle();
    vi.advanceTimersByTime(60_000);
    const leftAgainAt = Date.now();
    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    const returnedAgainAt = Date.now();
    settle();
    expect(returns(a)).toEqual([
      {
        name: "app:returned",
        payload: { awaySince: leftAgainAt, returnedAt: returnedAgainAt },
      },
    ]);
  });

  it("drops an absence that ends with no project window open", () => {
    const a = fakeView();
    projectWindows = [];

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();

    projectWindows = [main];
    views.set(1, a.wc);
    focus(main);
    settle();
    expect(a.send).not.toHaveBeenCalled();
  });

  it("dates an absence from when it was observed, not when it was confirmed", () => {
    const a = fakeView();
    views.set(1, a.wc);

    electronMock.focused = null;
    vi.advanceTimersByTime(100);
    updatePowerObservations({ anyWindowFocused: false }, START);
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();

    expect(returns(a)).toEqual([
      { name: "app:returned", payload: { awaySince: START, returnedAt: expect.any(Number) } },
    ]);
  });

  it("stops watching on teardown", () => {
    const a = fakeView();
    views.set(1, a.wc);

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    teardown();
    settle();
    expect(a.send).not.toHaveBeenCalled();

    leaveApp();
    vi.advanceTimersByTime(60_000);
    focus(main);
    settle();
    expect(a.send).not.toHaveBeenCalled();
    expect(electronMock.appHandlers.get("browser-window-focus")?.size).toBe(0);
  });
});
