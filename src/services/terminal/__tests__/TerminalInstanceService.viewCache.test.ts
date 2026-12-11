// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHED_VIEW_HISTORY_RELEASE_DWELL_MS,
  RELEASED_SCROLLBACK_LINES,
  type ManagedTerminal,
} from "../types";
import type { FetchAndRestoreOptions, ScreenRepaintOutcome } from "../TerminalRestoreController";
import type {
  HistoryBackfillJob,
  HistoryBackfillOutcome,
} from "../TerminalHistoryBackfillController";
import type { SerializedTerminalSnapshot } from "@shared/types/terminal";
import type { ProjectViewLifecyclePhase } from "@/lib/viewCacheState";
import { TerminalRefreshTier } from "@/types";

// Module mock rather than the preload-bridge stub: the service is re-imported
// under vi.resetModules() and subscribes to the lifecycle at construction, so
// the listener it registers has to be captured here.
// Cached and hidden are independent inputs, combined the way the real
// observability helper combines them.
const viewCache = vi.hoisted(() => ({
  cached: false,
  hidden: false,
  listeners: new Set<(phase: ProjectViewLifecyclePhase) => void>(),
  visibilityListeners: new Set<() => void>(),
}));

vi.mock("@/lib/viewCacheState", () => ({
  isProjectViewCached: () => viewCache.cached,
  isProjectViewObservable: () => !viewCache.cached && !viewCache.hidden,
  subscribeProjectViewLifecycle: (listener: (phase: ProjectViewLifecyclePhase) => void) => {
    viewCache.listeners.add(listener);
    return () => viewCache.listeners.delete(listener);
  },
  // Edge-triggered like the real helper: fires only when the combined answer
  // flips, from either a lifecycle phase or a visibilitychange.
  subscribeProjectViewObservability: (listener: (observable: boolean) => void) => {
    const observable = () => !viewCache.cached && !viewCache.hidden;
    let last = observable();
    const check = () => {
      const next = observable();
      if (next === last) return;
      last = next;
      listener(next);
    };
    viewCache.listeners.add(check);
    viewCache.visibilityListeners.add(check);
    return () => {
      viewCache.listeners.delete(check);
      viewCache.visibilityListeners.delete(check);
    };
  },
}));

const renderSuspension = vi.hoisted(() => ({
  suspendXtermRender: vi.fn(() => true),
  resumeXtermRender: vi.fn(),
}));

vi.mock("../xtermRenderSuspension", () => renderSuspension);

vi.mock("@/clients", () => ({
  terminalClient: {
    resize: vi.fn(),
    onData: vi.fn(() => vi.fn()),
    onExit: vi.fn(() => vi.fn()),
    onTierChanged: vi.fn(() => vi.fn()),
    onReset: vi.fn(() => vi.fn()),
    write: vi.fn(),
    setActivityTier: vi.fn(),
    wake: vi.fn(),
    getSerializedState: vi.fn(),
    getSharedBuffers: vi.fn(async () => ({ visualBuffers: [], signalBuffer: null })),
    acknowledgeData: vi.fn(),
    acknowledgePortData: vi.fn(),
    getPortAckGeneration: vi.fn(() => 0),
    discardPortAcks: vi.fn(),
  },
  systemClient: { openExternal: vi.fn() },
  appClient: { getHydrationState: vi.fn() },
  projectClient: {
    getTerminals: vi.fn().mockResolvedValue([]),
    setTerminals: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: vi.fn().mockImplementation(() => ({
    dispose: vi.fn(),
    onContextLoss: vi.fn(() => ({ dispose: vi.fn() })),
  })),
}));

type ViewCacheTestService = {
  instances: Map<string, ManagedTerminal>;
  ensureSearchAddon: (id: string) => Promise<ManagedTerminal["searchAddon"]>;
  rendererPolicy: {
    applyRendererPolicy: (id: string, tier: TerminalRefreshTier) => void;
    reassertBackgroundTier: (id: string) => void;
    getLastBackendTier: (id: string) => "active" | "background" | undefined;
    deps: {
      onTierApplied?: (id: string, tier: TerminalRefreshTier, managed: ManagedTerminal) => void;
    };
  };
  webGLPolicy: {
    wantsWebGLAtTier: (
      managed: ManagedTerminal,
      tier: TerminalRefreshTier | undefined,
      opts?: { trustDomVisibility?: boolean }
    ) => boolean;
  };
  burstController: { onPtyWrite: (id: string) => void };
  scheduleWhySlowReport: () => void;
  webGLManager: {
    releaseContext: (id: string) => void;
    pinFocus: (id: string, managed: ManagedTerminal) => void;
  };
  noteHiddenOutputSkipped: (id: string) => void;
  restoreController: {
    fetchAndRestore: (id: string, options?: FetchAndRestoreOptions) => Promise<boolean>;
    repaintScreen: (
      id: string,
      onParsed?: (snapshot: SerializedTerminalSnapshot) => void,
      onReset?: () => void
    ) => Promise<ScreenRepaintOutcome>;
  };
  historyBackfill: {
    reserve: (managed: ManagedTerminal, snapshot: SerializedTerminalSnapshot) => void;
    run: (id: string, managed: ManagedTerminal) => Promise<HistoryBackfillOutcome>;
    release: (managed: ManagedTerminal) => void;
    whenSettled: (managed: ManagedTerminal, timeoutMs: number) => Promise<void>;
  };
  historyRelease: {
    sync: (id: string) => void;
    refillBehindScreen: (
      id: string,
      restore: (ready: () => Promise<boolean>) => Promise<boolean>
    ) => Promise<boolean>;
  };
  dispose: () => void;
};

// Swallows per-listener errors like the real emitter: the service's sibling
// controllers subscribe too, and a stub instance may not satisfy them.
function emit(phase: ProjectViewLifecyclePhase): void {
  viewCache.cached = phase === "cached";
  for (const listener of Array.from(viewCache.listeners)) {
    try {
      listener(phase);
    } catch {
      // ignore
    }
  }
}

function setHidden(hidden: boolean): void {
  viewCache.hidden = hidden;
  for (const listener of Array.from(viewCache.visibilityListeners)) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

function makeManaged(overrides: Partial<ManagedTerminal> = {}): ManagedTerminal {
  return {
    isOpened: true,
    isFocused: false,
    terminal: {} as ManagedTerminal["terminal"],
    getRefreshTier: () => TerminalRefreshTier.VISIBLE,
    ...overrides,
  } as ManagedTerminal;
}

describe("TerminalInstanceService project-view cache and window visibility (#12514, #12798)", () => {
  let service: ViewCacheTestService;
  let applyPolicy: ReturnType<typeof vi.fn<(id: string, tier: TerminalRefreshTier) => void>>;
  let releaseContext: ReturnType<typeof vi.fn<(id: string) => void>>;
  let pinFocus: ReturnType<typeof vi.fn<(id: string, managed: ManagedTerminal) => void>>;

  beforeEach(async () => {
    vi.resetModules();
    viewCache.cached = false;
    viewCache.hidden = false;
    viewCache.listeners.clear();
    viewCache.visibilityListeners.clear();
    renderSuspension.suspendXtermRender.mockClear();
    renderSuspension.resumeXtermRender.mockClear();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as ViewCacheTestService;
    // Only after the import: a frozen clock on the module loader path can
    // stall the import in CI (fakeTimersImportOrder contract). Nothing here
    // needs a load-time timer faked — the cache dwell is armed per test.
    vi.useFakeTimers();
    service.instances.clear();
    applyPolicy = vi.fn();
    releaseContext = vi.fn();
    pinFocus = vi.fn();
    vi.spyOn(service.rendererPolicy, "applyRendererPolicy").mockImplementation(applyPolicy);
    vi.spyOn(service.webGLManager, "releaseContext").mockImplementation(releaseContext);
    vi.spyOn(service.webGLManager, "pinFocus").mockImplementation(pinFocus);
  });

  afterEach(() => {
    service.instances.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    // Each test imports a fresh singleton whose watchdog and reflow heartbeat
    // armed real intervals at construction.
    service.dispose();
  });

  it("suspends painting and demotes every terminal when the view is cached", () => {
    const opened = makeManaged();
    const unopened = makeManaged({ isOpened: false });
    service.instances.set("a", opened);
    service.instances.set("b", unopened);

    emit("cached");

    expect(renderSuspension.suspendXtermRender).toHaveBeenCalledTimes(1);
    expect(renderSuspension.suspendXtermRender).toHaveBeenCalledWith(opened.terminal);
    expect(applyPolicy).toHaveBeenCalledWith("a", TerminalRefreshTier.BACKGROUND);
    expect(applyPolicy).toHaveBeenCalledWith("b", TerminalRefreshTier.BACKGROUND);
  });

  it("re-asserts the background cadence for a pane that was already background", () => {
    // Another window showing this project may have raised the host cadence
    // since this view last sent it; the policy alone would send nothing.
    // Called through: the reassert records the background baseline, so the
    // suppression pass that follows does not send it twice.
    const resend = vi.spyOn(service.rendererPolicy, "reassertBackgroundTier");
    service.instances.set(
      "hidden",
      makeManaged({ lastAppliedTier: TerminalRefreshTier.BACKGROUND })
    );
    service.instances.set("shown", makeManaged({ lastAppliedTier: TerminalRefreshTier.VISIBLE }));

    emit("cached");

    expect(resend.mock.calls).toEqual([["hidden"]]);
    expect(applyPolicy.mock.calls).toEqual([["shown", TerminalRefreshTier.BACKGROUND]]);
  });

  it("keeps measured sizes through a cache-driven demotion but not an ordinary one", () => {
    // Background window resizes scale a cached view's panes from lastWidth /
    // lastHeight; zeroing them on the cache demotion would skip every pane.
    vi.spyOn(service, "scheduleWhySlowReport").mockImplementation(() => {});
    const onTierApplied = service.rendererPolicy.deps.onTierApplied;
    const managed = makeManaged({
      isVisible: true,
      lastWidth: 800,
      lastHeight: 600,
      terminal: { options: {} } as ManagedTerminal["terminal"],
    });

    viewCache.cached = true;
    onTierApplied?.("a", TerminalRefreshTier.BACKGROUND, managed);
    expect([managed.lastWidth, managed.lastHeight]).toEqual([800, 600]);

    // Hidden windows scale from them too.
    viewCache.cached = false;
    viewCache.hidden = true;
    onTierApplied?.("a", TerminalRefreshTier.BACKGROUND, managed);
    expect([managed.lastWidth, managed.lastHeight]).toEqual([800, 600]);

    viewCache.hidden = false;
    onTierApplied?.("a", TerminalRefreshTier.BACKGROUND, managed);
    expect([managed.lastWidth, managed.lastHeight]).toEqual([0, 0]);
  });

  it("keeps WebGL contexts through the dwell and releases them once it lapses", () => {
    service.instances.set("a", makeManaged());
    emit("cached");

    vi.advanceTimersByTime(19_999);
    expect(releaseContext).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(releaseContext).toHaveBeenCalledWith("a");
  });

  it("keeps WebGL contexts for a view reactivated inside the dwell", () => {
    service.instances.set("a", makeManaged());
    emit("cached");
    vi.advanceTimersByTime(5_000);

    emit("active");
    vi.advanceTimersByTime(60_000);

    expect(releaseContext).not.toHaveBeenCalled();
  });

  it("resumes painting, re-derives tiers and re-pins focus on reactivation", () => {
    const focused = makeManaged({
      isFocused: true,
      getRefreshTier: () => TerminalRefreshTier.FOCUSED,
    });
    const other = makeManaged();
    service.instances.set("focused", focused);
    service.instances.set("other", other);
    emit("cached");
    applyPolicy.mockClear();

    emit("active");

    expect(renderSuspension.resumeXtermRender).toHaveBeenCalledWith(focused.terminal);
    expect(renderSuspension.resumeXtermRender).toHaveBeenCalledWith(other.terminal);
    expect(applyPolicy).toHaveBeenCalledWith("focused", TerminalRefreshTier.FOCUSED);
    expect(applyPolicy).toHaveBeenCalledWith("other", TerminalRefreshTier.VISIBLE);
    expect(pinFocus).toHaveBeenCalledTimes(1);
    expect(pinFocus).toHaveBeenCalledWith("focused", focused);
  });

  it("treats a lone revealed as reactivation", () => {
    service.instances.set("a", makeManaged());
    emit("cached");

    applyPolicy.mockClear();
    emit("revealed");

    expect(renderSuspension.resumeXtermRender).toHaveBeenCalledTimes(1);
    expect(applyPolicy).toHaveBeenCalledWith("a", TerminalRefreshTier.VISIBLE);
    vi.advanceTimersByTime(60_000);
    expect(releaseContext).not.toHaveBeenCalled();
  });

  it("stops listening and cancels the release on dispose", () => {
    emit("cached");
    service.dispose();
    renderSuspension.suspendXtermRender.mockClear();
    releaseContext.mockClear();

    // An instance added after dispose would be swept by a surviving timer or
    // suspended by a surviving listener.
    service.instances.set("late", makeManaged());
    vi.advanceTimersByTime(60_000);
    emit("cached");

    expect(releaseContext).not.toHaveBeenCalled();
    expect(renderSuspension.suspendXtermRender).not.toHaveBeenCalled();
  });
  it("demotes every terminal without suspending painting when the window hides", () => {
    service.instances.set("a", makeManaged({ getRefreshTier: () => TerminalRefreshTier.FOCUSED }));
    service.instances.set("b", makeManaged());

    setHidden(true);

    expect(applyPolicy.mock.calls).toEqual([
      ["a", TerminalRefreshTier.BACKGROUND],
      ["b", TerminalRefreshTier.BACKGROUND],
    ]);
    expect(renderSuspension.suspendXtermRender).not.toHaveBeenCalled();
  });

  it("releases WebGL once the dwell lapses in a hidden window", () => {
    service.instances.set("a", makeManaged());
    setHidden(true);

    vi.advanceTimersByTime(19_999);
    expect(releaseContext).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(releaseContext).toHaveBeenCalledWith("a");
  });

  it("restores tiers and the focus pin on reveal without touching painting", () => {
    const focused = makeManaged({
      isFocused: true,
      getRefreshTier: () => TerminalRefreshTier.FOCUSED,
    });
    service.instances.set("focused", focused);
    service.instances.set("other", makeManaged());
    setHidden(true);
    vi.advanceTimersByTime(5_000);
    applyPolicy.mockClear();

    setHidden(false);

    expect(applyPolicy.mock.calls).toEqual([
      ["focused", TerminalRefreshTier.FOCUSED],
      ["other", TerminalRefreshTier.VISIBLE],
    ]);
    expect(pinFocus.mock.calls).toEqual([["focused", focused]]);
    expect(renderSuspension.resumeXtermRender).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(releaseContext).not.toHaveBeenCalled();
  });

  it("gives a second hide its own full dwell", () => {
    service.instances.set("a", makeManaged());
    setHidden(true);
    vi.advanceTimersByTime(15_000);
    setHidden(false);
    setHidden(true);

    vi.advanceTimersByTime(19_999);
    expect(releaseContext).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(releaseContext).toHaveBeenCalledWith("a");
  });

  it("keeps a cached view suppressed when its window is shown", () => {
    service.instances.set("a", makeManaged());
    setHidden(true);
    emit("cached");
    applyPolicy.mockClear();

    setHidden(false);

    expect(applyPolicy).not.toHaveBeenCalled();
    expect(pinFocus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(releaseContext).toHaveBeenCalledWith("a");
  });

  it("does not restart the dwell when a hidden window's view is cached", () => {
    service.instances.set("a", makeManaged());
    setHidden(true);
    vi.advanceTimersByTime(15_000);

    emit("cached");
    // The cache still owns painting, whatever the window is doing.
    expect(renderSuspension.suspendXtermRender).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(releaseContext).toHaveBeenCalledWith("a");
  });

  it("resumes painting but stays demoted when reactivated in a hidden window", () => {
    const focused = makeManaged({ isFocused: true });
    service.instances.set("a", focused);
    emit("cached");
    setHidden(true);
    applyPolicy.mockClear();

    emit("active");

    expect(renderSuspension.resumeXtermRender).toHaveBeenCalledWith(focused.terminal);
    expect(applyPolicy).not.toHaveBeenCalled();
    expect(pinFocus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(releaseContext).toHaveBeenCalledWith("a");

    setHidden(false);
    expect(applyPolicy).toHaveBeenCalledWith("a", TerminalRefreshTier.VISIBLE);
    expect(pinFocus).toHaveBeenCalledWith("a", focused);
  });

  it("vetoes WebGL wants and write bursts while the window is hidden", () => {
    const managed = makeManaged({ isVisible: true });
    service.instances.set("a", managed);
    expect(service.webGLPolicy.wantsWebGLAtTier(managed, TerminalRefreshTier.FOCUSED)).toBe(true);

    setHidden(true);
    applyPolicy.mockClear();

    expect(service.webGLPolicy.wantsWebGLAtTier(managed, TerminalRefreshTier.FOCUSED)).toBe(false);
    expect(
      service.webGLPolicy.wantsWebGLAtTier(managed, TerminalRefreshTier.FOCUSED, {
        trustDomVisibility: true,
      })
    ).toBe(false);
    service.burstController.onPtyWrite("a");
    expect(applyPolicy).not.toHaveBeenCalled();
  });

  it("tells the host a hidden window's already-background panes are background", () => {
    // A cold-created BACKGROUND pane records its backend tier as "active".
    const resend = vi
      .spyOn(service.rendererPolicy, "reassertBackgroundTier")
      .mockImplementation(() => {});
    vi.spyOn(service.rendererPolicy, "getLastBackendTier").mockImplementation((id) =>
      id === "seeded" ? "active" : "background"
    );
    service.instances.set(
      "seeded",
      makeManaged({ lastAppliedTier: TerminalRefreshTier.BACKGROUND })
    );
    service.instances.set(
      "settled",
      makeManaged({ lastAppliedTier: TerminalRefreshTier.BACKGROUND })
    );
    service.instances.set("shown", makeManaged({ lastAppliedTier: TerminalRefreshTier.VISIBLE }));

    setHidden(true);

    expect(resend.mock.calls).toEqual([["seeded"]]);
    expect(applyPolicy.mock.calls).toEqual([["shown", TerminalRefreshTier.BACKGROUND]]);
  });

  it("restores tiers once for a cached view that goes active then revealed", () => {
    const focused = makeManaged({
      isFocused: true,
      getRefreshTier: () => TerminalRefreshTier.FOCUSED,
    });
    service.instances.set("a", focused);
    emit("cached");
    applyPolicy.mockClear();

    emit("active");
    emit("revealed");

    expect(applyPolicy.mock.calls).toEqual([["a", TerminalRefreshTier.FOCUSED]]);
    expect(pinFocus).toHaveBeenCalledTimes(1);
  });

  it("stops following window visibility after dispose", () => {
    service.instances.set("a", makeManaged());
    setHidden(true);
    // dispose() destroys every instance, and these stubs have no DOM.
    service.instances.clear();
    service.dispose();
    service.instances.set("a", makeManaged());
    applyPolicy.mockClear();

    vi.advanceTimersByTime(60_000);
    setHidden(false);

    expect(releaseContext).not.toHaveBeenCalled();
    expect(applyPolicy).not.toHaveBeenCalled();
  });
});

describe("TerminalInstanceService built inside a cached or hidden view (#14267)", () => {
  let report: ReturnType<typeof vi.fn>;

  async function build(): Promise<ViewCacheTestService> {
    vi.resetModules();
    report = vi.fn(() => Promise.resolve());
    vi.stubGlobal("window", {
      electron: { system: { reportTerminalRendererDiagnostics: report } },
    });
    const { createTerminalPaintPlane } = await import("../TerminalInstanceService");
    // Reached through Reflect: the test drives members the public type hides.
    const built: object = { plane: createTerminalPaintPlane() };
    const service: ViewCacheTestService = Reflect.get(built, "plane");
    return service;
  }

  beforeEach(() => {
    viewCache.cached = false;
    viewCache.hidden = false;
    viewCache.listeners.clear();
    viewCache.visibilityListeners.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts cached: reports its buffers and releases WebGL after the dwell", async () => {
    viewCache.cached = true;
    const service = await build();
    const releaseContext = vi
      .spyOn(service.webGLManager, "releaseContext")
      .mockImplementation(() => {});

    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        terminalCount: 0,
        bufferMemory: { sampledAt: expect.any(Number), terminals: [] },
      })
    );

    service.instances.set("a", makeManaged());
    vi.advanceTimersByTime(20_000);
    expect(releaseContext).toHaveBeenCalledWith("a");

    service.instances.clear();
    service.dispose();
  });

  it("starts hidden but not cached: releases WebGL after the dwell without a cache report", async () => {
    viewCache.hidden = true;
    const service = await build();
    const releaseContext = vi
      .spyOn(service.webGLManager, "releaseContext")
      .mockImplementation(() => {});

    service.instances.set("a", makeManaged());
    vi.advanceTimersByTime(20_000);

    expect(releaseContext).toHaveBeenCalledWith("a");
    expect(report).not.toHaveBeenCalledWith(
      expect.objectContaining({ bufferMemory: expect.anything() })
    );

    service.instances.clear();
    service.dispose();
  });

  it("starts in a visible, active view without suppressing anything", async () => {
    const service = await build();
    const releaseContext = vi
      .spyOn(service.webGLManager, "releaseContext")
      .mockImplementation(() => {});

    service.instances.set("a", makeManaged());
    vi.advanceTimersByTime(20_000);

    expect(releaseContext).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalledWith(
      expect.objectContaining({ bufferMemory: expect.anything() })
    );

    service.instances.clear();
    service.dispose();
  });
});

describe("TerminalInstanceService repaint after a hidden-view skip (#16497)", () => {
  type Pass = "screen" | "history" | "backfill";
  let service: ViewCacheTestService;
  // A screen pass settles true for a screen that held the whole buffer,
  // "history-owed" for one with history behind it, false for a failure.
  let restores: Array<{
    id: string;
    pass: Pass;
    settle: (ok: boolean | "history-owed" | HistoryBackfillOutcome) => void;
    restore?: (ready: () => Promise<boolean>) => Promise<boolean>;
  }>;
  const passes = () => restores.map((r) => `${r.pass}:${r.id}`);

  async function settleMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  beforeEach(async () => {
    vi.resetModules();
    viewCache.cached = false;
    viewCache.hidden = false;
    viewCache.listeners.clear();
    viewCache.visibilityListeners.clear();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as ViewCacheTestService;
    service.instances.clear();
    restores = [];
    // Each restore stays open until the test settles it, so the order and
    // overlap of restores is observable.
    vi.spyOn(service.restoreController, "repaintScreen").mockImplementation(
      (id: string) =>
        new Promise<ScreenRepaintOutcome>((resolve) => {
          restores.push({
            id,
            pass: "screen",
            settle: (ok) =>
              resolve(
                ok === true ? "complete" : ok === false ? "failed" : (ok as ScreenRepaintOutcome)
              ),
          });
        })
    );
    vi.spyOn(service.historyRelease, "refillBehindScreen").mockImplementation(
      (id: string, restore: (ready: () => Promise<boolean>) => Promise<boolean>) =>
        new Promise<boolean>((resolve) => {
          restores.push({ id, pass: "history", settle: (ok) => resolve(ok === true), restore });
        })
    );
    vi.spyOn(service.restoreController, "fetchAndRestore").mockResolvedValue(true);
  });

  afterEach(() => {
    service.instances.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    service.dispose();
  });

  it("repaints the screen, then restores the history behind it authoritatively (#18363)", async () => {
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a"]);
    expect(service.restoreController.fetchAndRestore).not.toHaveBeenCalled();

    restores[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "history:a"]);
    const ready = vi.fn(async () => true);
    await expect(restores[1]!.restore!(ready)).resolves.toBe(true);
    expect(service.restoreController.fetchAndRestore).toHaveBeenCalledWith("a", {
      authoritative: true,
      beforeReset: expect.any(Function),
    });
    const beforeReset = vi.mocked(service.restoreController.fetchAndRestore).mock.calls[0]?.[1]
      ?.beforeReset;
    const snapshot = { data: "", cols: 80, rows: 24 };
    await expect(beforeReset?.(snapshot)).resolves.toBe(true);
    expect(ready).toHaveBeenCalledOnce();
    emit("cached");
    await expect(beforeReset?.(snapshot)).resolves.toBe(false);
    emit("active");
    vi.mocked(service.restoreController.fetchAndRestore).mockResolvedValueOnce(false);
    await expect(restores[1]!.restore!(ready)).resolves.toBe(false);

    restores[1]!.settle(true);
    await settleMicrotasks();
    emit("revealed");
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "history:a"]);
  });

  it("owes no history when the screen held the whole buffer", async () => {
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    restores[0]!.settle(true);
    await settleMicrotasks();

    expect(passes()).toEqual(["screen:a"]);
  });

  it("paints every marked pane's screen, visible ones first, before any history", async () => {
    service.instances.set("a", makeManaged({ isVisible: false }));
    service.instances.set("b", makeManaged({ isVisible: true }));
    service.instances.set("c", makeManaged({ isVisible: true }));
    emit("cached");
    for (const id of ["a", "b", "c"]) service.noteHiddenOutputSkipped(id);

    emit("active");
    await settleMicrotasks();
    for (let i = 0; i < 3; i++) {
      restores.at(-1)!.settle("history-owed");
      await settleMicrotasks();
    }
    expect(passes()).toEqual(["screen:b", "screen:c", "screen:a", "history:b"]);

    restores.at(-1)!.settle(true);
    await settleMicrotasks();
    restores.at(-1)!.settle(true);
    await settleMicrotasks();
    expect(passes()).toEqual([
      "screen:b",
      "screen:c",
      "screen:a",
      "history:b",
      "history:c",
      "history:a",
    ]);
  });

  it("restores a scrolled-back reader's history directly, keeping their place", async () => {
    service.instances.set("a", makeManaged({ isUserScrolledBack: true }));
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();

    expect(passes()).toEqual(["history:a"]);
    expect(service.restoreController.repaintScreen).not.toHaveBeenCalled();
  });

  it("retries a failed history together with its screen", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    restores[0]!.settle("history-owed");
    await settleMicrotasks();
    restores[1]!.settle(false);
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "history:a"]);

    vi.advanceTimersByTime(1000);
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "history:a", "screen:a"]);
  });

  it("leaves a history the view was cached before for its next activation", async () => {
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    emit("cached");
    service.noteHiddenOutputSkipped("a");
    service.noteHiddenOutputSkipped("b");
    emit("active");
    await settleMicrotasks();
    restores.at(-1)!.settle("history-owed");
    await settleMicrotasks();
    restores.at(-1)!.settle("history-owed");
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "screen:b", "history:a"]);

    emit("cached");
    restores.at(-1)!.settle(true);
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "screen:b", "history:a"]);

    emit("active");
    await settleMicrotasks();
    expect(passes()).toEqual(["screen:a", "screen:b", "history:a", "screen:b"]);
  });

  it("keeps the retry count of a history the view was cached again during", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    restores.at(-1)!.settle(false);
    await settleMicrotasks();
    vi.advanceTimersByTime(1000);
    await settleMicrotasks();
    restores.at(-1)!.settle("history-owed");
    await settleMicrotasks();
    emit("cached");
    restores.at(-1)!.settle(false);
    await settleMicrotasks();

    emit("active");
    await settleMicrotasks();
    restores.at(-1)!.settle(false);
    await settleMicrotasks();
    vi.advanceTimersByTime(1000);
    await settleMicrotasks();
    // One failure before the recache and one after: a timed retry is left.
    expect(passes()).toEqual(["screen:a", "screen:a", "history:a", "screen:a", "screen:a"]);
  });

  it("repaints a pane whole again when it skips more output during its history", async () => {
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    restores[0]!.settle("history-owed");
    await settleMicrotasks();

    service.noteHiddenOutputSkipped("a");
    restores[1]!.settle(true);
    await settleMicrotasks();

    expect(passes()).toEqual(["screen:a", "history:a", "screen:a"]);
  });

  describe("with history rows reserved behind the screen (#18366)", () => {
    const SCREEN: SerializedTerminalSnapshot = {
      data: "",
      cols: 80,
      rows: 24,
      historyMark: { token: 1, lines: 50 },
    };

    beforeEach(() => {
      // The screen pass reserves rows the moment its snapshot parses.
      vi.mocked(service.restoreController.repaintScreen).mockImplementation(
        (id, onParsed) =>
          new Promise<ScreenRepaintOutcome>((resolve) => {
            restores.push({
              id,
              pass: "screen",
              settle: (ok) => {
                if (ok === "history-owed") onParsed?.(SCREEN);
                resolve(
                  ok === true ? "complete" : ok === false ? "failed" : (ok as ScreenRepaintOutcome)
                );
              },
            });
          })
      );
      vi.spyOn(service.historyBackfill, "reserve").mockImplementation((managed) => {
        managed.historyBackfill = {
          terminal: managed.terminal,
          marker: null,
          subscriptions: [],
          cancelled: false,
          settled: Promise.resolve(),
          settle: () => {},
        } as unknown as HistoryBackfillJob;
      });
      vi.spyOn(service.historyBackfill, "run").mockImplementation(
        (id, managed) =>
          new Promise<HistoryBackfillOutcome>((resolve) => {
            restores.push({
              id,
              pass: "backfill",
              settle: (outcome) => {
                managed.historyBackfill = undefined;
                resolve(outcome as HistoryBackfillOutcome);
              },
            });
          })
      );
    });

    it("fills them instead of restoring the pane in full", async () => {
      const managed = makeManaged();
      service.instances.set("a", managed);
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      expect(service.historyBackfill.reserve).toHaveBeenCalledWith(managed, SCREEN);
      expect(passes()).toEqual(["screen:a", "backfill:a"]);

      restores[1]!.settle("filled");
      await settleMicrotasks();
      emit("revealed");
      await settleMicrotasks();
      expect(passes()).toEqual(["screen:a", "backfill:a"]);
      expect(service.historyRelease.refillBehindScreen).not.toHaveBeenCalled();
    });

    it("restores the history in full when the rows can't be filled exactly", async () => {
      service.instances.set("a", makeManaged());
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      restores[1]!.settle("restore");
      await settleMicrotasks();
      expect(passes()).toEqual(["screen:a", "backfill:a", "history:a"]);
    });

    it("owes the pane a repaint on its next activation when the view is cached during the fill", async () => {
      service.instances.set("a", makeManaged());
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      emit("cached");
      restores[1]!.settle("cancelled");
      await settleMicrotasks();
      expect(passes()).toEqual(["screen:a", "backfill:a"]);

      emit("active");
      await settleMicrotasks();
      expect(passes()).toEqual(["screen:a", "backfill:a", "screen:a"]);
    });

    it("holds a search until the rows hold their history", async () => {
      const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
      const managed = makeManaged({ searchAddon: addon });
      service.instances.set("a", managed);
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      let settle: () => void = () => {};
      const whenSettled = vi.spyOn(service.historyBackfill, "whenSettled").mockReturnValue(
        new Promise<void>((resolve) => {
          settle = resolve;
        })
      );

      let found: ManagedTerminal["searchAddon"] | undefined;
      void service.ensureSearchAddon("a").then((result) => {
        found = result;
      });
      await settleMicrotasks();
      expect(whenSettled).toHaveBeenCalledWith(managed, expect.any(Number));
      expect(found).toBeUndefined();
      settle();
      await settleMicrotasks();
      expect(found).toBe(addon);
    });

    it("drops the rows when the worker mirror takes the pane over before they are filled", async () => {
      const managed = makeManaged();
      service.instances.set("a", managed);
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      const release = vi.spyOn(service.historyBackfill, "release");
      const ingest = (
        service as unknown as {
          workerIngestController: { getIngest(id: string): { shouldDivert(): boolean } | null };
        }
      ).workerIngestController;
      vi.spyOn(ingest, "getIngest").mockReturnValue({ shouldDivert: () => true });

      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      expect(release).toHaveBeenCalledWith(managed);
      expect(managed.historyBackfill).toBeUndefined();
      // A host restore would race the worker's own snapshots.
      expect(passes()).toEqual(["screen:a"]);
    });

    it("gives the fill up for a whole repaint when the pane skips more output", async () => {
      const managed = makeManaged();
      service.instances.set("a", managed);
      service.noteHiddenOutputSkipped("a");
      await settleMicrotasks();
      restores[0]!.settle("history-owed");
      await settleMicrotasks();
      const job = managed.historyBackfill;
      const release = vi.spyOn(service.historyBackfill, "release");

      service.noteHiddenOutputSkipped("a");
      // Its blank rows go now, not when the next repaint resets the pane.
      expect(release).toHaveBeenCalledWith(managed);
      expect(job?.cancelled).toBe(true);
      expect(managed.historyBackfill).toBeUndefined();
      restores[1]!.settle("cancelled");
      await settleMicrotasks();
      expect(passes()).toEqual(["screen:a", "backfill:a", "screen:a"]);
      expect(service.historyRelease.refillBehindScreen).not.toHaveBeenCalled();
    });
  });

  it("keeps a failed repaint's obligation and retries it a bounded number of times", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();

    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(restores).toHaveLength(attempt);
      restores.at(-1)!.settle(false);
      await settleMicrotasks();
      vi.advanceTimersByTime(999);
      await settleMicrotasks();
      expect(restores).toHaveLength(attempt);
      vi.advanceTimersByTime(1);
      await settleMicrotasks();
    }
    // Out of timed retries: the next reactivation tries again.
    expect(restores).toHaveLength(3);
    emit("revealed");
    await settleMicrotasks();
    expect(restores).toHaveLength(4);

    restores.at(-1)!.settle(true);
    await settleMicrotasks();
    vi.advanceTimersByTime(5000);
    emit("revealed");
    await settleMicrotasks();
    expect(restores).toHaveLength(4);
  });

  it("spends timed retries only on panes that have them left", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    for (let attempt = 1; attempt <= 3; attempt++) {
      restores.at(-1)!.settle(false);
      await settleMicrotasks();
      vi.advanceTimersByTime(1000);
      await settleMicrotasks();
    }
    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a"]);

    // Another pane's notice and its timed retry leave the exhausted one alone.
    service.noteHiddenOutputSkipped("b");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a", "b"]);
    restores.at(-1)!.settle(false);
    await settleMicrotasks();
    vi.advanceTimersByTime(1000);
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a", "b", "b"]);

    // A reactivation retries it.
    restores.at(-1)!.settle(true);
    await settleMicrotasks();
    emit("revealed");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a", "b", "b", "a"]);
  });

  it("lets a fresh notice's successful repaint stand over an earlier failure", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();

    // Another skip is reported while the first repaint is still running.
    service.noteHiddenOutputSkipped("a");
    restores[0]!.settle(false);
    await settleMicrotasks();
    expect(restores).toHaveLength(2);
    restores[1]!.settle(true);
    await settleMicrotasks();

    vi.advanceTimersByTime(5000);
    await settleMicrotasks();
    expect(restores).toHaveLength(2);
  });

  it("runs a reactivation that arrives mid-pass once the pass ends", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    for (let attempt = 1; attempt <= 3; attempt++) {
      restores.at(-1)!.settle(false);
      await settleMicrotasks();
      vi.advanceTimersByTime(1000);
      await settleMicrotasks();
    }
    service.noteHiddenOutputSkipped("b");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a", "b"]);

    // The view is cached and comes back while b's repaint is in flight.
    emit("cached");
    emit("active");
    restores.at(-1)!.settle(true);
    await settleMicrotasks();

    expect(restores.map((r) => r.id)).toEqual(["a", "a", "a", "b", "a"]);
  });

  it("does not hand a failed repaint to a pane recreated under the same id", async () => {
    vi.useFakeTimers();
    service.instances.set("a", makeManaged());
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();

    service.instances.set("a", makeManaged());
    restores[0]!.settle(false);
    await settleMicrotasks();
    vi.advanceTimersByTime(5000);
    emit("revealed");
    await settleMicrotasks();

    expect(restores).toHaveLength(1);
  });

  it("waits for the view to come back, then repaints each skipped pane once, one at a time", async () => {
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    service.instances.set("c", makeManaged());
    emit("cached");

    service.noteHiddenOutputSkipped("a");
    service.noteHiddenOutputSkipped("b");
    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    expect(restores).toHaveLength(0);

    emit("active");
    emit("revealed");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a"]);

    restores[0]!.settle(true);
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "b"]);

    restores[1]!.settle(true);
    await settleMicrotasks();
    emit("revealed");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("repaints at once when the notice reaches a view that is already back", async () => {
    service.instances.set("a", makeManaged());

    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();

    expect(restores.map((r) => r.id)).toEqual(["a"]);
  });

  it("leaves the rest for the next reactivation when the view is cached mid-repaint", async () => {
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    emit("cached");
    service.noteHiddenOutputSkipped("a");
    service.noteHiddenOutputSkipped("b");

    emit("active");
    await settleMicrotasks();
    emit("cached");
    restores[0]!.settle(true);
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a"]);

    emit("active");
    await settleMicrotasks();
    expect(restores.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("skips a pane that went away before its view came back", async () => {
    service.instances.set("a", makeManaged());
    service.instances.set("b", makeManaged());
    emit("cached");
    service.noteHiddenOutputSkipped("a");
    service.noteHiddenOutputSkipped("b");
    service.instances.delete("a");

    emit("active");
    await settleMicrotasks();

    expect(restores.map((r) => r.id)).toEqual(["b"]);
  });
});

describe("TerminalInstanceService history released while its view is cached (#18368)", () => {
  const SCREEN: SerializedTerminalSnapshot = {
    data: "",
    cols: 180,
    rows: 24,
    historyMark: { token: 1, lines: 4000 },
  };
  let service: ViewCacheTestService;
  let screens: Array<{
    id: string;
    released: boolean | undefined;
    capacity: number | undefined;
    reset: () => void;
    settle: (outcome: ScreenRepaintOutcome) => void;
  }>;
  let agentCeiling: number;

  async function settleMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  function makeReleasable(overrides: Partial<ManagedTerminal> = {}): ManagedTerminal {
    const normal = { length: 3000 };
    return makeManaged({
      isVisible: true,
      kind: "terminal",
      runtimeAgentId: "claude",
      terminal: {
        options: { scrollback: 5000 },
        rows: 24,
        cols: 180,
        buffer: { active: normal, normal, alternate: { length: 24 } },
        hasSelection: () => false,
        write: vi.fn((_data: unknown, callback?: () => void) => callback?.()),
      } as unknown as ManagedTerminal["terminal"],
      ...overrides,
    });
  }

  function releaseWhileCached(managed: ManagedTerminal): void {
    service.instances.set("a", managed);
    emit("cached");
    vi.advanceTimersByTime(CACHED_VIEW_HISTORY_RELEASE_DWELL_MS);
    expect(managed.historyReleased).toBe(true);
    expect(managed.terminal.options.scrollback).toBe(RELEASED_SCROLLBACK_LINES);
  }

  beforeEach(async () => {
    vi.resetModules();
    viewCache.cached = false;
    viewCache.hidden = false;
    viewCache.listeners.clear();
    viewCache.visibilityListeners.clear();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as ViewCacheTestService;
    const { useScrollbackStore } = await import("@/store/scrollbackStore");
    const { getScrollbackForType } = await import("@/utils/scrollbackConfig");
    agentCeiling = getScrollbackForType(true, useScrollbackStore.getState().scrollbackLines);
    vi.useFakeTimers();
    service.instances.clear();
    vi.spyOn(service.rendererPolicy, "applyRendererPolicy").mockImplementation(() => {});
    vi.spyOn(service.rendererPolicy, "reassertBackgroundTier").mockImplementation(() => {});
    vi.spyOn(service.webGLManager, "releaseContext").mockImplementation(() => {});
    vi.spyOn(service.webGLManager, "pinFocus").mockImplementation(() => {});
    screens = [];
    vi.spyOn(service.restoreController, "repaintScreen").mockImplementation(
      (id, onParsed, onReset) =>
        new Promise<ScreenRepaintOutcome>((resolve) => {
          const managed = service.instances.get(id);
          let wasReset = false;
          const reset = () => {
            if (wasReset) return;
            wasReset = true;
            onReset?.();
          };
          screens.push({
            id,
            released: managed?.historyReleased,
            capacity: managed?.terminal.options.scrollback,
            reset,
            settle: (outcome) => {
              if (outcome !== "failed") reset();
              if (outcome === "history-owed") onParsed?.(SCREEN);
              resolve(outcome);
            },
          });
        })
    );
    vi.spyOn(service.historyBackfill, "reserve").mockImplementation((managed) => {
      managed.historyBackfill = {
        terminal: managed.terminal,
        marker: null,
        subscriptions: [],
        cancelled: false,
        settled: Promise.resolve(),
        settle: () => {},
      } as unknown as HistoryBackfillJob;
    });
    vi.spyOn(service.historyBackfill, "run").mockImplementation(async (_id, managed) => {
      managed.historyBackfill = undefined;
      return "filled";
    });
    vi.spyOn(service.historyRelease, "refillBehindScreen").mockResolvedValue(true);
    vi.spyOn(service.restoreController, "fetchAndRestore").mockResolvedValue(true);
  });

  afterEach(() => {
    for (const managed of service.instances.values()) {
      clearTimeout(managed.historyReleaseTimer);
      clearTimeout(managed.cachedReleaseTimer);
    }
    service.instances.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    service.dispose();
  });

  it("repaints the screen at full capacity on return, then fills the history behind it", async () => {
    const managed = makeReleasable();
    releaseWhileCached(managed);
    expect(managed.cachedHistoryOwed).toBe("pending");

    emit("active");
    await settleMicrotasks();
    expect(screens.map((screen) => screen.id)).toEqual(["a"]);
    // Capacity back before the snapshot parses, or only the floor's worth of
    // rows could be reserved behind it.
    expect(screens[0]!.released).toBe(false);
    expect(screens[0]!.capacity).toBe(agentCeiling);
    // Nothing went through the refill that holds typing.
    expect(service.restoreController.fetchAndRestore).not.toHaveBeenCalled();
    expect(managed.isInputLocked).toBeFalsy();

    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyBackfill.reserve).toHaveBeenCalledWith(managed, SCREEN);
    expect(service.historyBackfill.run).toHaveBeenCalledWith("a", managed);
    expect(service.historyRelease.refillBehindScreen).not.toHaveBeenCalled();
    expect(managed.cachedHistoryOwed).toBeUndefined();

    emit("revealed");
    await settleMicrotasks();
    expect(screens).toHaveLength(1);
  });

  it("starts the cached dwell for a background pane in a window that was already hidden", () => {
    const managed = makeReleasable({
      isVisible: false,
      lastAppliedTier: TerminalRefreshTier.BACKGROUND,
    });
    service.instances.set("a", managed);
    setHidden(true);
    // Hiding the window started no cached dwell.
    expect(managed.cachedReleaseTimer).toBeUndefined();
    releaseWhileCached(managed);
    expect(managed.cachedHistoryOwed).toBe("pending");
  });

  it("keeps a hidden pane in an active view whose window is hidden", () => {
    const managed = makeReleasable({ isVisible: false });
    service.instances.set("a", managed);
    service.historyRelease.sync("a");
    setHidden(true);
    // Well past the hidden-pane dwell as well as the cached one.
    vi.advanceTimersByTime(CACHED_VIEW_HISTORY_RELEASE_DWELL_MS * 6);
    expect(managed.historyReleased).toBeFalsy();
    expect(managed.terminal.options.scrollback).toBe(5000);
  });

  it("leaves a pane hidden at return at the floor until it is shown", async () => {
    const managed = makeReleasable({ isVisible: false });
    releaseWhileCached(managed);

    emit("active");
    await settleMicrotasks();
    expect(screens).toEqual([]);
    expect(managed.terminal.options.scrollback).toBe(RELEASED_SCROLLBACK_LINES);

    managed.isVisible = true;
    service.historyRelease.sync("a");
    await settleMicrotasks();
    expect(screens.map((screen) => screen.id)).toEqual(["a"]);
    expect(service.restoreController.fetchAndRestore).not.toHaveBeenCalled();
  });

  it("holds a search until its screen is repainted and the rows behind it reserved", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ searchAddon: addon });
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();
    vi.mocked(service.historyBackfill.run).mockReturnValue(new Promise(() => {}));
    let settleRows: () => void = () => {};
    const whenSettled = vi.spyOn(service.historyBackfill, "whenSettled").mockReturnValue(
      new Promise<void>((resolve) => {
        settleRows = resolve;
      })
    );

    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });
    await settleMicrotasks();
    expect(found).toBeUndefined();
    expect(whenSettled).not.toHaveBeenCalled();

    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(whenSettled).toHaveBeenCalledWith(managed, expect.any(Number));
    expect(found).toBeUndefined();
    settleRows();
    await settleMicrotasks();
    expect(found).toBe(addon);
  });

  it("still owes the history when the view is cached again during the repaint", async () => {
    const managed = makeReleasable();
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();

    emit("cached");
    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyBackfill.run).not.toHaveBeenCalled();
    expect(managed.cachedHistoryOwed).toBe("queued");
    expect(managed.historyBackfill).toBeUndefined();

    emit("active");
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
    expect(managed.cachedHistoryOwed).toBe("queued");
    screens[1]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyBackfill.run).toHaveBeenCalledOnce();
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("starts the repaint only once the return has restored tiers and their deferred resizes", async () => {
    const managed = makeReleasable();
    releaseWhileCached(managed);
    const order: string[] = [];
    vi.mocked(service.rendererPolicy.applyRendererPolicy).mockImplementation(() => {
      order.push("tier");
    });
    vi.mocked(service.restoreController.repaintScreen).mockImplementation(async () => {
      order.push("screen");
      return "complete";
    });

    emit("active");
    await settleMicrotasks();
    expect(order).toEqual(["tier", "screen"]);
  });

  it.each([
    ["uncapped", false],
    ["pressure-capped", true],
  ])(
    "repaints a skipped %s pane hidden at return at the floor, and owes it the rest when shown",
    async (_label, capped) => {
      const managed = makeReleasable({ isVisible: false, scrollbackPressureCapped: capped });
      releaseWhileCached(managed);
      // A skip notice repaints its stale screen on return even though it is hidden.
      service.noteHiddenOutputSkipped("a");
      emit("active");
      await settleMicrotasks();
      expect(screens).toHaveLength(1);
      expect(screens[0]!.released).toBe(true);
      expect(screens[0]!.capacity).toBe(RELEASED_SCROLLBACK_LINES);
      screens[0]!.settle("history-owed");
      await settleMicrotasks();
      expect(service.historyBackfill.run).toHaveBeenCalledOnce();
      expect(managed.cachedHistoryOwed).toBe("pending");

      // Shown mid-way through a pressure-capped reveal: the cap is still set.
      managed.isVisible = true;
      service.historyRelease.sync("a");
      await settleMicrotasks();
      expect(screens).toHaveLength(2);
      expect(screens[1]!.released).toBe(false);
      expect(screens[1]!.capacity).toBe(agentCeiling);
      screens[1]!.settle("history-owed");
      await settleMicrotasks();
      expect(managed.cachedHistoryOwed).toBeUndefined();
    }
  );

  it("gives a pane shown after its skip repaints ran out a fresh attempt", async () => {
    const managed = makeReleasable({ isVisible: false });
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();
    const repaints = (service as unknown as { hiddenSkipRepaints: Map<string, number> })
      .hiddenSkipRepaints;
    repaints.set("a", 3);

    managed.isVisible = true;
    service.historyRelease.sync("a");
    await settleMicrotasks();
    expect(screens.map((screen) => screen.id)).toEqual(["a"]);
  });

  function noteExit(line: string): void {
    (
      service.historyRelease as unknown as { noteExit: (id: string, line: string) => void }
    ).noteExit("a", line);
  }

  it("writes the exit marker back over the reset of a later screen repaint", async () => {
    const managed = makeReleasable();
    managed.terminal.write = vi.fn() as unknown as ManagedTerminal["terminal"]["write"];
    const exitLine = "\r\n[Process exited with code 1]\r\n";
    const markers = () =>
      vi.mocked(managed.terminal.write).mock.calls.filter(([data]) => data === exitLine).length;
    service.instances.set("a", managed);
    noteExit(exitLine);
    expect(markers()).toBe(1);

    service.noteHiddenOutputSkipped("a");
    await settleMicrotasks();
    screens[0]!.settle("complete");
    await settleMicrotasks();
    expect(markers()).toBe(2);
  });

  it.each([
    ["reset before the exit", true, "complete"],
    ["reset after the exit", false, "complete"],
    ["a read that fails", false, "failed"],
  ] as const)(
    "holds the marker of an exit during a screen read until the screen lands: %s",
    async (_label, resetFirst, outcome) => {
      const managed = makeReleasable();
      managed.terminal.write = vi.fn() as unknown as ManagedTerminal["terminal"]["write"];
      const exitLine = "\r\n[Process exited with code 0]\r\n";
      const markers = () =>
        vi.mocked(managed.terminal.write).mock.calls.filter(([data]) => data === exitLine).length;
      releaseWhileCached(managed);
      emit("active");
      await settleMicrotasks();
      if (resetFirst) screens[0]!.reset();
      noteExit(exitLine);
      // Queued now, it could parse after the reset and land twice.
      expect(markers()).toBe(0);

      screens[0]!.settle(outcome);
      await settleMicrotasks();
      expect(markers()).toBe(1);
      expect(managed.screenRepaintPending).toBeUndefined();
    }
  );

  it("holds the exit-time refill of a pane still released until its screen read lands", async () => {
    const managed = makeReleasable({ isVisible: false });
    releaseWhileCached(managed);
    service.noteHiddenOutputSkipped("a");
    emit("active");
    await settleMicrotasks();
    expect(managed.historyReleased).toBe(true);
    const refill = vi
      .spyOn(service.historyRelease as unknown as { refill: () => void }, "refill")
      .mockImplementation(() => {});

    noteExit("\r\n[Process exited with code 0]\r\n");
    // Shown before the read returns: its reveal leaves the refill to the exit.
    managed.isVisible = true;
    service.historyRelease.sync("a");
    // The screen's reset would land on the refill's replay and fail it.
    expect(refill).not.toHaveBeenCalled();

    screens[0]!.settle("complete");
    await settleMicrotasks();
    expect(refill).toHaveBeenCalledExactlyOnceWith("a", managed);
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("repaints a capped pane at full capacity once it is shown during its floor repaint", async () => {
    const managed = makeReleasable({ isVisible: false, scrollbackPressureCapped: true });
    releaseWhileCached(managed);
    // DOM focus queued it before layout reported it visible.
    managed.cachedHistoryOwed = "queued";
    service.noteHiddenOutputSkipped("a");
    emit("active");
    await settleMicrotasks();
    expect(screens).toHaveLength(1);
    expect(screens[0]!.capacity).toBe(RELEASED_SCROLLBACK_LINES);

    // Its reveal lifts the cap, and finds it already queued.
    managed.isVisible = true;
    managed.scrollbackPressureCapped = undefined;
    service.historyRelease.sync("a");
    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
    expect(screens[1]!.capacity).toBe(agentCeiling);
    screens[1]!.settle("history-owed");
    await settleMicrotasks();
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("holds a search past rows reserved at the floor until the full-capacity repaint", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ isVisible: false, searchAddon: addon });
    let fillFloor = (): void => {};
    vi.mocked(service.historyBackfill.run).mockImplementationOnce(
      (_id, owner) =>
        new Promise((resolve) => {
          fillFloor = () => {
            owner.historyBackfill = undefined;
            resolve("filled");
          };
        })
    );
    vi.spyOn(service.historyBackfill, "whenSettled").mockResolvedValue(undefined);
    releaseWhileCached(managed);
    service.noteHiddenOutputSkipped("a");
    emit("active");
    await settleMicrotasks();
    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(managed.historyBackfill).toBeDefined();

    // Shown while the floor-sized fill is still reading.
    managed.isVisible = true;
    service.historyRelease.sync("a");
    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });
    fillFloor();
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
    expect(found).toBeUndefined();

    screens[1]!.settle("complete");
    await settleMicrotasks();
    expect(found).toBe(addon);
  });

  it("holds a search until the attempt that started after the pane was shown", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ isVisible: false, searchAddon: addon });
    releaseWhileCached(managed);
    service.noteHiddenOutputSkipped("a");
    emit("active");
    await settleMicrotasks();
    expect(screens).toHaveLength(1);

    // Shown while the repaint that started hidden is still reading.
    managed.isVisible = true;
    service.historyRelease.sync("a");
    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });
    screens[0]!.settle("complete");
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
    expect(found).toBeUndefined();

    screens[1]!.settle("complete");
    await settleMicrotasks();
    expect(found).toBe(addon);
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("holds a search through a newer notice's repaint", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ searchAddon: addon });
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();
    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });

    service.noteHiddenOutputSkipped("a");
    screens[0]!.settle("complete");
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
    expect(found).toBeUndefined();

    screens[1]!.settle("complete");
    await settleMicrotasks();
    expect(found).toBe(addon);
  });

  it("tries the history again when a reset cancels its fill", async () => {
    const managed = makeReleasable();
    releaseWhileCached(managed);
    vi.mocked(service.historyBackfill.run).mockImplementationOnce(async (_id, owner) => {
      owner.historyBackfill = undefined;
      return "cancelled";
    });
    emit("active");
    await settleMicrotasks();
    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyBackfill.run).toHaveBeenCalledOnce();
    expect(managed.cachedHistoryOwed).toBe("queued");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(screens).toHaveLength(2);
    screens[1]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyBackfill.run).toHaveBeenCalledTimes(2);
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("has the primary report the buffers when only an auxiliary surface's pane releases", async () => {
    const report = vi.fn((_sample: { bufferMemory?: { terminals: unknown[] } }) =>
      Promise.resolve()
    );
    vi.stubGlobal("electron", { system: { reportTerminalRendererDiagnostics: report } });
    const { createTerminalPaintPlane } = await import("../TerminalInstanceService");
    const built: object = { plane: createTerminalPaintPlane() };
    const plane: ViewCacheTestService = Reflect.get(built, "plane");
    vi.spyOn(plane.webGLManager, "releaseContext").mockImplementation(() => {});
    vi.spyOn(plane.rendererPolicy, "applyRendererPolicy").mockImplementation(() => {});
    vi.spyOn(plane.rendererPolicy, "reassertBackgroundTier").mockImplementation(() => {});
    const managed = makeReleasable();
    plane.instances.set("aux", managed);
    try {
      emit("cached");
      await settleMicrotasks();
      report.mockClear();

      vi.advanceTimersByTime(CACHED_VIEW_HISTORY_RELEASE_DWELL_MS);
      expect(managed.historyReleased).toBe(true);
      await settleMicrotasks();
      expect(report).toHaveBeenCalledOnce();
      expect(report.mock.calls[0]![0].bufferMemory?.terminals).toContainEqual(
        expect.objectContaining({ terminalId: "aux" })
      );
    } finally {
      clearTimeout(managed.historyReleaseTimer);
      clearTimeout(managed.cachedReleaseTimer);
      plane.instances.clear();
      plane.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("lets a search go after three seconds when the screen repaint stalls", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ searchAddon: addon });
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();

    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(found).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(found).toBe(addon);
  });

  it("holds a search through the full restore when no rows could be reserved", async () => {
    const addon = {} as NonNullable<ManagedTerminal["searchAddon"]>;
    const managed = makeReleasable({ searchAddon: addon });
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();
    vi.mocked(service.historyBackfill.reserve).mockImplementation(() => {});
    let restore: (restored: boolean) => void = () => {};
    vi.mocked(service.historyRelease.refillBehindScreen).mockReturnValue(
      new Promise<boolean>((resolve) => {
        restore = resolve;
      })
    );

    let found: ManagedTerminal["searchAddon"] | undefined;
    void service.ensureSearchAddon("a").then((result) => {
      found = result;
    });
    screens[0]!.settle("history-owed");
    await settleMicrotasks();
    expect(service.historyRelease.refillBehindScreen).toHaveBeenCalledOnce();
    expect(found).toBeUndefined();

    restore(true);
    await settleMicrotasks();
    expect(found).toBe(addon);
    expect(managed.cachedHistoryOwed).toBeUndefined();
  });

  it("releases the pane again after another cached dwell, and owes it again", async () => {
    const managed = makeReleasable();
    releaseWhileCached(managed);
    emit("active");
    await settleMicrotasks();
    screens[0]!.settle("complete");
    await settleMicrotasks();
    expect(managed.cachedHistoryOwed).toBeUndefined();

    emit("cached");
    vi.advanceTimersByTime(CACHED_VIEW_HISTORY_RELEASE_DWELL_MS);
    expect(managed.historyReleased).toBe(true);
    expect(managed.cachedHistoryOwed).toBe("pending");
    emit("active");
    await settleMicrotasks();
    expect(screens).toHaveLength(2);
  });
});
