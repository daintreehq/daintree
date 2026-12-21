// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const flushPanelPersistenceMock = vi.hoisted(() => vi.fn());
vi.mock("@/store/slices", () => ({
  flushPanelPersistence: flushPanelPersistenceMock,
}));

const flushDraftsMock = vi.hoisted(() => vi.fn());
const draftsIdleMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const stopLiveSyncMock = vi.hoisted(() => vi.fn());
const startLiveSyncMock = vi.hoisted(() => vi.fn(() => stopLiveSyncMock));
const resendOutgoingMock = vi.hoisted(() => vi.fn());
vi.mock("@/store/persistence/draftInputPersistence", () => ({
  draftInputPersistence: {
    flushAll: flushDraftsMock,
    whenIdle: draftsIdleMock,
    startLiveSync: startLiveSyncMock,
    resendOutgoingSaves: resendOutgoingMock,
  },
}));

const updateMetricsMock = vi.hoisted(() => vi.fn());
const monitoring = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/store/resourceMonitoringStore", () => ({
  useResourceMonitoringStore: {
    getState: () => ({ enabled: monitoring.enabled, updateMetrics: updateMetricsMock }),
  },
}));

const { setupResourceListeners, HIDE_FLUSH_SEND_WAIT_MS } = await import("../resource");
const { __resetProjectViewCacheStateForTests } = await import("@/lib/viewCacheState");
const { beginComposerSend, _resetComposerSendsForTesting } =
  await import("@/lib/composerSendsInFlight");
const { useTerminalInputStore } = await import("@/store/terminalInputStore");

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
}

describe("setupResourceListeners — persistence flush on hide (#9914)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as unknown as { window: Window }).window.electron = {
      terminal: {
        onResourceMetrics: vi.fn(() => () => {}),
      },
    } as unknown as Window["electron"];
  });

  afterEach(() => {
    setHidden(false);
  });

  it("flushes panel and draft persistence when the document becomes hidden", () => {
    const d = setupResourceListeners();

    setHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));

    expect(flushPanelPersistenceMock).toHaveBeenCalledTimes(1);
    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it("does not flush while the document is still visible", () => {
    const d = setupResourceListeners();

    setHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));

    expect(flushPanelPersistenceMock).not.toHaveBeenCalled();
    expect(flushDraftsMock).not.toHaveBeenCalled();
    d.dispose();
  });

  it("removes the listener on dispose — no flush after teardown", () => {
    const d = setupResourceListeners();
    d.dispose();

    setHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));

    expect(flushPanelPersistenceMock).not.toHaveBeenCalled();
    expect(flushDraftsMock).not.toHaveBeenCalled();
  });

  it("flushes both immediately when the document is already hidden at registration", () => {
    setHidden(true);
    const d = setupResourceListeners();

    expect(flushPanelPersistenceMock).toHaveBeenCalledTimes(1);
    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it("does not register a beforeunload handler (the unreliable signal it replaced)", () => {
    const windowSpy = vi.spyOn(window, "addEventListener");
    const documentSpy = vi.spyOn(document, "addEventListener");
    const d = setupResourceListeners();

    expect(windowSpy.mock.calls.some(([type]) => type === "beforeunload")).toBe(false);
    expect(documentSpy.mock.calls.some(([type]) => type === "beforeunload")).toBe(false);
    d.dispose();
    windowSpy.mockRestore();
    documentSpy.mockRestore();
  });

  it("keeps drafts syncing live while the listeners are up (#13283)", () => {
    const d = setupResourceListeners();
    expect(startLiveSyncMock).toHaveBeenCalledTimes(1);
    expect(stopLiveSyncMock).not.toHaveBeenCalled();
    d.dispose();
    expect(stopLiveSyncMock).toHaveBeenCalledTimes(1);
  });
});

describe("setupResourceListeners — resource metrics", () => {
  let deliver: (data: { metrics: Record<string, unknown>; timestamp: number }) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    monitoring.enabled = true;
    (globalThis as unknown as { window: Window }).window.electron = {
      terminal: {
        onResourceMetrics: vi.fn((callback: typeof deliver) => {
          deliver = callback;
          return () => {};
        }),
      },
    } as unknown as Window["electron"];
  });

  afterEach(() => {
    monitoring.enabled = false;
  });

  it("hands each batch's host sampling time to the store, and only while monitoring is on", () => {
    const d = setupResourceListeners();
    const first = { t1: { cpuPercent: 1, memoryKb: 2, breakdown: [], processCount: 1 } };
    const second = { t1: { cpuPercent: 3, memoryKb: 4, breakdown: [], processCount: 1 } };

    deliver({ metrics: first, timestamp: 1_700_000_002_500 });
    deliver({ metrics: second, timestamp: 1_700_000_017_500 });
    monitoring.enabled = false;
    deliver({ metrics: second, timestamp: 1_700_000_032_500 });

    expect(updateMetricsMock.mock.calls).toEqual([
      [first, 1_700_000_002_500],
      [second, 1_700_000_017_500],
    ]);
    d.dispose();
  });
});

// Mirrors preload: `isViewCached` is the latch, and main's cached edge runs
// every registered flusher and settles once they all have.
function installViewLifecycle(latchedCached = false) {
  const flushers = new Set<() => unknown>();
  let latched = latchedCached;
  vi.stubGlobal("electron", {
    terminal: { onResourceMetrics: vi.fn(() => () => {}) },
    app: {
      isViewCached: () => latched,
      onViewCached: () => () => {},
      onViewCachedFlush: (cb: () => unknown) => {
        const flush = () => cb();
        flushers.add(flush);
        return () => flushers.delete(flush);
      },
      onViewWarmActivated: () => () => {},
      onViewRevealed: () => () => {},
    },
  });
  return {
    cache: () => {
      latched = true;
      return Promise.allSettled(Array.from(flushers, (flush) => flush()));
    },
    flusherCount: () => flushers.size,
  };
}

// A cached view never gets `visibilitychange`: it keeps reporting "visible",
// so main's cached edge is the only cue a project switch gives (#15651).
describe("setupResourceListeners — persistence flush when the view is cached (#15651)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetProjectViewCacheStateForTests();
    setHidden(false);
  });

  afterEach(() => {
    setHidden(false);
    __resetProjectViewCacheStateForTests();
    vi.unstubAllGlobals();
  });

  it("flushes panel and draft persistence on the cached edge, with the document still visible", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();
    expect(flushPanelPersistenceMock).not.toHaveBeenCalled();

    await view.cache();

    expect(document.hidden).toBe(false);
    expect(flushPanelPersistenceMock).toHaveBeenCalledTimes(1);
    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it.each(["layout", "drafts"] as const)(
    "holds main's cached edge until both the layout and draft writes settle (%s first)",
    async (first) => {
      const view = installViewLifecycle();
      let releasePanels!: () => void;
      let releaseDrafts!: () => void;
      flushPanelPersistenceMock.mockReturnValueOnce(
        new Promise<void>((resolve) => (releasePanels = resolve))
      );
      draftsIdleMock.mockReturnValueOnce(new Promise<void>((resolve) => (releaseDrafts = resolve)));
      const d = setupResourceListeners();

      let released = false;
      void view.cache().then(() => (released = true));
      (first === "layout" ? releasePanels : releaseDrafts)();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(released).toBe(false);

      (first === "layout" ? releaseDrafts : releasePanels)();
      await vi.waitFor(() => expect(released).toBe(true));
      // The drafts were queued before their writes were awaited.
      expect(flushDraftsMock.mock.invocationCallOrder[0]).toBeLessThan(
        draftsIdleMock.mock.invocationCallOrder[0]!
      );
      d.dispose();
    }
  );

  it("flushes both immediately when the view is already cached at registration", () => {
    installViewLifecycle(true);
    const d = setupResourceListeners();

    expect(flushPanelPersistenceMock).toHaveBeenCalledTimes(1);
    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it("unregisters the cached-edge flusher on dispose", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();
    expect(view.flusherCount()).toBe(1);
    d.dispose();

    expect(view.flusherCount()).toBe(0);
    await view.cache();
    expect(flushPanelPersistenceMock).not.toHaveBeenCalled();
    expect(flushDraftsMock).not.toHaveBeenCalled();
  });
});

// A send pressed just before a switch clears its draft once it lands, after
// the cached edge has saved the draft: the removal has to go before main may
// evict the view, or the next cold load shows the sent prompt again (#18161).
describe("setupResourceListeners — sends still on their way at the cached edge (#18161)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetProjectViewCacheStateForTests();
    _resetComposerSendsForTesting();
    useTerminalInputStore.setState({ voiceSubmittingPanels: new Set() });
    setHidden(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    setHidden(false);
    _resetComposerSendsForTesting();
    useTerminalInputStore.setState({ voiceSubmittingPanels: new Set() });
    __resetProjectViewCacheStateForTests();
    vi.unstubAllGlobals();
  });

  it("sends the drafts a switch carried again on the cached edge, before the flush", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();

    await view.cache();

    expect(resendOutgoingMock).toHaveBeenCalledTimes(1);
    expect(resendOutgoingMock.mock.invocationCallOrder[0]).toBeLessThan(
      flushDraftsMock.mock.invocationCallOrder[0]!
    );
    d.dispose();
  });

  it("holds the edge until a composer send settles and its removal has landed", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();
    const settleSend = beginComposerSend();
    draftsIdleMock.mockReturnValueOnce(Promise.resolve());
    let landRemoval!: () => void;
    draftsIdleMock.mockReturnValueOnce(new Promise<void>((resolve) => (landRemoval = resolve)));

    let released = false;
    void view.cache().then(() => (released = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(draftsIdleMock).toHaveBeenCalledTimes(1);
    expect(released).toBe(false);

    settleSend();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(draftsIdleMock).toHaveBeenCalledTimes(2);
    expect(released).toBe(false);

    landRemoval();
    await vi.waitFor(() => expect(released).toBe(true));
    // The clear queued its own removal; the edge waits for it, and sends
    // nothing more itself, so a Sleep meanwhile can't turn into deletions.
    expect(draftsIdleMock).toHaveBeenCalledTimes(2);
    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });

  it("holds the edge through a dictated send's wait and the composer send it hands over to", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();
    useTerminalInputStore.getState().setVoiceSubmitting("t1", true);

    let released = false;
    void view.cache().then(() => (released = true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(released).toBe(false);

    // The wait hands the text to the composer before it ends.
    const settleSend = beginComposerSend();
    useTerminalInputStore.getState().setVoiceSubmitting("t1", false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(released).toBe(false);
    expect(draftsIdleMock).toHaveBeenCalledTimes(1);

    settleSend();
    await vi.waitFor(() => expect(released).toBe(true));
    expect(draftsIdleMock).toHaveBeenCalledTimes(2);
    d.dispose();
  });

  it("lets the edge go after a bounded wait when a send never settles", async () => {
    vi.useFakeTimers();
    const view = installViewLifecycle();
    const d = setupResourceListeners();
    beginComposerSend();

    let released = false;
    void view.cache().then(() => (released = true));
    await vi.advanceTimersByTimeAsync(HIDE_FLUSH_SEND_WAIT_MS - 1);
    expect(released).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(released).toBe(true);
    d.dispose();
  });

  it("waits on the hidden window's edge too, without sending a switch's drafts again", async () => {
    installViewLifecycle();
    const d = setupResourceListeners();
    const settleSend = beginComposerSend();

    setHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
    settleSend();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(draftsIdleMock).toHaveBeenCalledTimes(2);
    expect(resendOutgoingMock).not.toHaveBeenCalled();
    d.dispose();
  });

  it("flushes once and waits for nothing with no send on its way", async () => {
    const view = installViewLifecycle();
    const d = setupResourceListeners();

    await view.cache();

    expect(flushDraftsMock).toHaveBeenCalledTimes(1);
    d.dispose();
  });
});
