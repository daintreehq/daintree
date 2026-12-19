// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedTerminal } from "../types";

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
    getSharedBuffers: vi.fn(async () => ({
      visualBuffers: [],
      signalBuffer: null,
    })),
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

vi.mock("../TerminalAddonManager", () => ({
  setupTerminalAddons: vi.fn(() => ({
    fitAddon: { fit: vi.fn() },
    serializeAddon: { serialize: vi.fn() },
    imageAddon: { dispose: vi.fn() },
    searchAddon: {},
    fileLinksDisposable: { dispose: vi.fn() },
    webLinksAddon: { dispose: vi.fn() },
  })),
  createImageAddon: vi.fn(() => ({ dispose: vi.fn() })),
  createFileLinksAddon: vi.fn(() => ({ dispose: vi.fn() })),
  createWebLinksAddon: vi.fn(() => ({ dispose: vi.fn() })),
}));

type AttachTestService = {
  instances: Map<string, unknown>;
  offscreenManager: {
    ensureHiddenContainer: () => HTMLDivElement | null;
    getOffscreenSlot: (id: string) => HTMLDivElement | undefined;
  };
  attach: (id: string, container: HTMLElement) => ManagedTerminal | null;
  detach: (id: string, container: HTMLElement | null) => void;
  destroy: (id: string) => void;
  waitForAttachSettled: (id: string, options?: { timeoutMs?: number }) => Promise<void>;
  resizeController: {
    fit: (id: string) => void;
    applyResize: (id: string, cols: number, rows: number) => void;
    lockResize: (id: string, lock: boolean, ms?: number) => void;
    clearResizeJob: (managed: unknown) => void;
    clearResizeLock: (id: string) => void;
    clearSettledTimer: (id: string) => void;
  };
  webGLManager: {
    ensureContext: (id: string, managed: unknown) => void;
    onTerminalDestroyed: (id: string) => void;
  };
  agentStateController: {
    destroy: (id: string) => void;
  };
  restoreController: {
    destroy: (id: string) => void;
  };
  dataBuffer: {
    resetForTerminal: (id: string) => void;
  };
  unseenTracker: {
    destroy: (id: string) => void;
  };
};

describe("TerminalInstanceService attach reveal", () => {
  let service: AttachTestService;
  let onRenderCallbacks: Array<() => void>;

  const makeMockManaged = (id: string) => {
    onRenderCallbacks = [];
    const hostElement = document.createElement("div");
    return {
      id,
      terminal: {
        blur: vi.fn(),
        refresh: vi.fn(),
        dispose: vi.fn(),
        resize: vi.fn(),
        open: vi.fn(),
        element: document.createElement("div"),
        rows: 24,
        buffer: { active: { length: 100 } },
        onRender: vi.fn((cb: () => void) => {
          onRenderCallbacks.push(cb);
          return {
            dispose: vi.fn(() => {
              const idx = onRenderCallbacks.indexOf(cb);
              if (idx >= 0) onRenderCallbacks.splice(idx, 1);
            }),
          };
        }),
      },
      hostElement,
      isOpened: true,
      isDetached: false,
      isVisible: true,
      lastAttachAt: 0,
      lastDetachAt: 0,
      lastWidth: 0,
      lastHeight: 0,
      isAttaching: true,
      attachGeneration: 0,
      attachRevealToken: 0,
      listeners: [],
      exitSubscribers: new Set(),
      agentStateSubscribers: new Set(),
      altBufferListeners: new Set(),
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as AttachTestService;
    service.instances.clear();
  });

  afterEach(() => {
    service.instances.clear();
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("sets opacity 0 before reparent and reveals on onRender", () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

    const container = document.createElement("div");
    service.attach("t1", container);

    // Host element should be hidden after reparent
    expect(managed.hostElement.style.opacity).toBe("0");
    expect(managed.hostElement.parentElement).toBe(container);

    // Simulate first rAF (triggers refresh + sets up reveal)
    vi.advanceTimersByTime(16);

    expect(managed.terminal.refresh).toHaveBeenCalledWith(0, 23);
    expect(managed.terminal.onRender).toHaveBeenCalledTimes(1);

    // Still hidden until onRender fires
    expect(managed.hostElement.style.opacity).toBe("0");

    // Fire onRender
    onRenderCallbacks.forEach((cb) => cb());

    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("reveals via safety timeout if onRender never fires", () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

    const container = document.createElement("div");
    service.attach("t1", container);

    expect(managed.hostElement.style.opacity).toBe("0");

    // Simulate first rAF
    vi.advanceTimersByTime(16);

    // Don't fire onRender; instead advance past safety timeout
    vi.advanceTimersByTime(150);

    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("stale onRender callback does not reveal after detach", () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});
    vi.spyOn(service.offscreenManager, "getOffscreenSlot").mockReturnValue(undefined);
    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );

    const container = document.createElement("div");
    service.attach("t1", container);

    // Simulate first rAF
    vi.advanceTimersByTime(16);

    // Detach before onRender fires
    service.detach("t1", container);

    // cancelAttachReveal should have reset opacity
    expect(managed.hostElement.style.opacity).toBe("");

    // Fire stale onRender — should not change anything
    const savedCallbacks = [...onRenderCallbacks];
    savedCallbacks.forEach((cb) => cb());

    // opacity should remain reset (empty string from cancelAttachReveal)
    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("rapid re-attach invalidates old token callbacks", () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});
    vi.spyOn(service.offscreenManager, "getOffscreenSlot").mockReturnValue(undefined);
    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );

    const container1 = document.createElement("div");
    service.attach("t1", container1);

    // First rAF for first attach
    vi.advanceTimersByTime(16);
    const firstRenderCallbacks = [...onRenderCallbacks];

    // Move to offscreen and re-attach to different container
    offscreen.appendChild(managed.hostElement);
    const container2 = document.createElement("div");
    service.attach("t1", container2);

    expect(managed.hostElement.style.opacity).toBe("0");

    // First rAF for second attach
    vi.advanceTimersByTime(16);

    // Fire old onRender callbacks — should be no-ops due to token mismatch
    firstRenderCallbacks.forEach((cb) => cb());
    expect(managed.hostElement.style.opacity).toBe("0");

    // Fire new onRender callbacks
    onRenderCallbacks.forEach((cb) => cb());
    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("non-reparented attach does not set opacity", () => {
    const managed = makeMockManaged("t1");
    const container = document.createElement("div");
    container.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    // Attach to same container (not reparented)
    service.attach("t1", container);

    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("resolves attach-settled waiters after the post-attach fit pass", async () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

    const container = document.createElement("div");
    document.body.appendChild(container);

    service.attach("t1", container);

    let settled = false;
    const settledPromise = service.waitForAttachSettled("t1").then(() => {
      settled = true;
    });

    vi.advanceTimersByTime(16);
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(service.resizeController.fit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(16);
    await settledPromise;

    expect(service.resizeController.fit).toHaveBeenCalledWith("t1", { automatic: true });
    expect(settled).toBe(true);
  });

  describe("a reveal step that throws", () => {
    const attachAndWait = (managed: ReturnType<typeof makeMockManaged>, onPage = true) => {
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set(managed.id, managed);
      const container = document.createElement("div");
      if (onPage) document.body.appendChild(container);
      service.attach(managed.id, container);
      const outcome = { state: "pending" };
      void service.waitForAttachSettled(managed.id, { timeoutMs: 1000 }).then(
        () => (outcome.state = "settled"),
        () => (outcome.state = "rejected")
      );
      return outcome;
    };

    it("still releases its waiters when the post-attach fit throws", async () => {
      const fit = vi.spyOn(service.resizeController, "fit").mockImplementation(() => {
        throw new Error("renderer has no dimensions");
      });
      try {
        const outcome = attachAndWait(makeMockManaged("t1"));

        await vi.advanceTimersByTimeAsync(16);
        expect(outcome.state).toBe("pending");

        // The second frame, well inside the deadline: the settle step releases it.
        await vi.advanceTimersByTimeAsync(16);
        expect(fit).toHaveBeenCalledWith("t1", { automatic: true });
        expect(outcome.state).toBe("settled");
      } finally {
        fit.mockRestore();
      }
    });

    it("still releases its waiters when prepare throws after the attach cleared", async () => {
      const managed = makeMockManaged("t1");
      Object.assign(managed, {
        getRefreshTier: () => {
          throw new Error("tier lookup failed");
        },
      });
      const outcome = attachAndWait(managed);

      await vi.advanceTimersByTimeAsync(16);
      expect(managed.isAttaching).toBe(false);
      expect(outcome.state).toBe("settled");
    });

    it("still releases its waiters when the reveal throws", async () => {
      const managed = makeMockManaged("t1");
      managed.terminal.refresh.mockImplementation(() => {
        throw new Error("refresh failed");
      });
      const outcome = attachAndWait(managed);

      await vi.advanceTimersByTimeAsync(16);
      expect(outcome.state).toBe("settled");
    });

    it("leaves its waiters pending when the attach still hasn't settled", async () => {
      const managed = makeMockManaged("t1");
      managed.terminal.refresh.mockImplementation(() => {
        throw new Error("refresh failed");
      });
      const outcome = attachAndWait(managed, false);

      await vi.advanceTimersByTimeAsync(32);
      expect(outcome.state).toBe("pending");

      // Run it out, so no waiter outlives the test on the shared service.
      await vi.advanceTimersByTimeAsync(1000);
      expect(outcome.state).toBe("rejected");
    });
  });

  describe("early synchronous resize for warm terminals", () => {
    it("applies resize synchronously before rAF when warm terminal has target dimensions", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = true;
      managed.isOpened = true;
      (managed as Record<string, unknown>).targetCols = 120;
      (managed as Record<string, unknown>).targetRows = 40;
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set("t1", managed);

      const applyResizeSpy = vi
        .spyOn(service.resizeController, "applyResize")
        .mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // applyResize called synchronously (no timer advancement needed)
      expect(applyResizeSpy).toHaveBeenCalledWith("t1", 120, 40, { automatic: true });
      expect((managed as Record<string, unknown>).targetCols).toBeUndefined();
      expect((managed as Record<string, unknown>).targetRows).toBeUndefined();
    });

    it("does not double-resize in inner rAF when early resize was applied", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = true;
      managed.isOpened = true;
      (managed as Record<string, unknown>).targetCols = 120;
      (managed as Record<string, unknown>).targetRows = 40;
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set("t1", managed);

      const applyResizeSpy = vi
        .spyOn(service.resizeController, "applyResize")
        .mockImplementation(() => {});
      vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // Advance past both rAFs (outer + inner)
      vi.advanceTimersByTime(32);

      // applyResize should have been called exactly once (synchronously), not again in rAF
      expect(applyResizeSpy).toHaveBeenCalledTimes(1);
    });

    it("uses lock bypass when resize is suppressed during project switch", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = true;
      managed.isOpened = true;
      (managed as Record<string, unknown>).targetCols = 80;
      (managed as Record<string, unknown>).targetRows = 24;
      (managed as Record<string, unknown>).isResizeSuppressed = true;
      (managed as Record<string, unknown>).resizeSuppressionEndTime = Date.now() + 500;
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set("t1", managed);

      vi.spyOn(service.resizeController, "applyResize").mockImplementation(() => {});
      const lockResizeSpy = vi
        .spyOn(service.resizeController, "lockResize")
        .mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // Should unlock before resize, then re-lock after
      expect(lockResizeSpy).toHaveBeenCalledWith("t1", false);
      expect(lockResizeSpy).toHaveBeenCalledWith("t1", true, expect.any(Number));
      const relockCall = lockResizeSpy.mock.calls.find((c) => c[0] === "t1" && c[1] === true);
      expect(relockCall).toBeDefined();
      expect(relockCall![2]).toBeGreaterThanOrEqual(0);
      expect(relockCall![2]).toBeLessThanOrEqual(500);
    });

    it("skips early resize for cold terminals (isOpened=false)", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = true;
      managed.isOpened = false;
      (managed as Record<string, unknown>).targetCols = 120;
      (managed as Record<string, unknown>).targetRows = 40;
      // Cold terminals need terminal.open() mock
      (managed.terminal as Record<string, unknown>).open = vi.fn();
      (managed.terminal as Record<string, unknown>).resize = vi.fn();
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set("t1", managed);

      const applyResizeSpy = vi
        .spyOn(service.resizeController, "applyResize")
        .mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // applyResize should NOT have been called synchronously
      expect(applyResizeSpy).not.toHaveBeenCalled();
    });

    it("seeds xterm with saved dimensions before terminal.open() on cold-start restore", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = false;
      managed.isOpened = false;
      (managed as Record<string, unknown>).targetCols = 152;
      (managed as Record<string, unknown>).targetRows = 38;
      const callOrder: string[] = [];
      (managed.terminal as Record<string, unknown>).resize = vi.fn(() => {
        callOrder.push("resize");
      });
      (managed.terminal as Record<string, unknown>).open = vi.fn(() => {
        callOrder.push("open");
      });
      service.instances.set("t1", managed);

      vi.spyOn(service.resizeController, "applyResize").mockImplementation(() => {});
      vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // resize() is called with the saved dimensions before open() runs,
      // so xterm seeds its cell grid before first paint.
      expect(managed.terminal.resize).toHaveBeenCalledWith(152, 38);
      expect(managed.terminal.open).toHaveBeenCalledWith(managed.hostElement);
      expect(callOrder).toEqual(["resize", "open"]);

      // targetCols/Rows must remain set so the inner rAF still notifies the PTY.
      expect((managed as Record<string, unknown>).targetCols).toBe(152);
      expect((managed as Record<string, unknown>).targetRows).toBe(38);
    });

    it("does not pre-resize xterm when cold-start terminal has no saved dimensions", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = false;
      managed.isOpened = false;
      (managed.terminal as Record<string, unknown>).resize = vi.fn();
      (managed.terminal as Record<string, unknown>).open = vi.fn();
      service.instances.set("t1", managed);

      vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      expect(managed.terminal.resize).not.toHaveBeenCalled();
      expect(managed.terminal.open).toHaveBeenCalledWith(managed.hostElement);
    });

    it("inner rAF still calls applyResize for cold-start restore so PTY learns the size", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = false;
      managed.isOpened = false;
      (managed as Record<string, unknown>).targetCols = 100;
      (managed as Record<string, unknown>).targetRows = 30;
      (managed.terminal as Record<string, unknown>).resize = vi.fn();
      (managed.terminal as Record<string, unknown>).open = vi.fn(() => {
        // Simulate xterm setting isOpened-side state
        (managed.terminal as Record<string, unknown>).element = document.createElement("div");
      });
      service.instances.set("t1", managed);

      const applyResizeSpy = vi
        .spyOn(service.resizeController, "applyResize")
        .mockImplementation(() => {});
      vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // Run both rAFs: outer reveal + inner resize/fit.
      vi.advanceTimersByTime(32);

      expect(applyResizeSpy).toHaveBeenCalledWith("t1", 100, 30, { automatic: true });
    });

    it("skips early resize for warm terminals without target dimensions", () => {
      const managed = makeMockManaged("t1");
      managed.isDetached = true;
      managed.isOpened = true;
      // No targetCols/targetRows set
      const offscreen = document.createElement("div");
      offscreen.appendChild(managed.hostElement);
      service.instances.set("t1", managed);

      const applyResizeSpy = vi
        .spyOn(service.resizeController, "applyResize")
        .mockImplementation(() => {});
      vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});

      const container = document.createElement("div");
      service.attach("t1", container);

      // applyResize should NOT have been called synchronously
      expect(applyResizeSpy).not.toHaveBeenCalled();

      // But fit should be called in the inner rAF
      vi.advanceTimersByTime(32);
      expect(service.resizeController.fit).toHaveBeenCalledWith("t1", { automatic: true });
    });
  });

  it("destroy cleans up attach reveal timer and disposable", () => {
    const managed = makeMockManaged("t1");
    const offscreen = document.createElement("div");
    offscreen.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearResizeLock").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});
    vi.spyOn(service.webGLManager, "onTerminalDestroyed").mockImplementation(() => {});
    vi.spyOn(service.agentStateController, "destroy").mockImplementation(() => {});
    vi.spyOn(service.restoreController, "destroy").mockImplementation(() => {});
    vi.spyOn(service.dataBuffer, "resetForTerminal").mockImplementation(() => {});
    vi.spyOn(service.unseenTracker, "destroy").mockImplementation(() => {});

    const container = document.createElement("div");
    service.attach("t1", container);

    // Simulate first rAF to set up timer/disposable
    vi.advanceTimersByTime(16);

    // Verify timer and disposable are set
    expect((managed as Record<string, unknown>).attachRevealTimer).toBeDefined();
    expect((managed as Record<string, unknown>).attachRevealDisposable).toBeDefined();

    service.destroy("t1");

    // After destroy, timer and disposable should be cleaned up
    expect((managed as Record<string, unknown>).attachRevealTimer).toBeUndefined();
    expect((managed as Record<string, unknown>).attachRevealDisposable).toBeUndefined();
    expect(managed.hostElement.style.opacity).toBe("");
  });

  it("a pane attached during a batch flush waits for its own frame", () => {
    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});
    const a = makeMockManaged("a");
    const b = makeMockManaged("b");
    const c = makeMockManaged("c");
    for (const m of [a, b, c]) {
      document.createElement("div").appendChild(m.hostElement);
      service.instances.set(m.id, m);
    }
    const containerC = document.createElement("div");
    a.terminal.refresh.mockImplementation(() => {
      service.attach("c", containerC);
    });

    service.attach("a", document.createElement("div"));
    service.attach("b", document.createElement("div"));

    // Frame one drains a+b; b's leftover callback must not pull c in early.
    vi.advanceTimersByTime(16);
    expect(a.terminal.refresh).toHaveBeenCalledTimes(1);
    expect(b.terminal.refresh).toHaveBeenCalledTimes(1);
    expect(c.terminal.refresh).not.toHaveBeenCalled();
    expect(c.isAttaching).toBe(true);

    vi.advanceTimersByTime(16);
    expect(c.terminal.refresh).toHaveBeenCalledTimes(1);
    expect(c.isAttaching).toBe(false);
  });
});

describe("TerminalInstanceService detach blur", () => {
  type DetachTestService = {
    instances: Map<string, unknown>;
    offscreenManager: {
      ensureHiddenContainer: () => HTMLDivElement | null;
      getOffscreenSlot: (id: string) => HTMLDivElement | undefined;
    };
    detach: (id: string, container: HTMLElement | null) => void;
    detachForProjectSwitch: (id: string) => void;
    resizeController: {
      clearResizeJob: (managed: unknown) => void;
      clearSettledTimer: (id: string) => void;
    };
  };

  let service: DetachTestService;

  const makeMockManaged = (id: string) => {
    const hostElement = document.createElement("div");
    return {
      id,
      terminal: {
        blur: vi.fn(),
        buffer: { active: { length: 100 } },
      },
      hostElement,
      isDetached: false,
      isVisible: true,
      lastDetachAt: 0,
      hoveredLink: null as unknown,
      latestCols: 0,
      latestRows: 0,
      targetCols: undefined as number | undefined,
      targetRows: undefined as number | undefined,
    };
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as DetachTestService;
    service.instances.clear();
  });

  afterEach(() => {
    service.instances.clear();
  });

  it("detach() calls terminal.blur()", () => {
    const managed = makeMockManaged("t1");
    const container = document.createElement("div");
    container.appendChild(managed.hostElement);
    service.instances.set("t1", managed);

    vi.spyOn(service.offscreenManager, "getOffscreenSlot").mockReturnValue(undefined);
    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );

    service.detach("t1", container);

    expect(managed.terminal.blur).toHaveBeenCalledTimes(1);
    expect(managed.isDetached).toBe(true);
  });

  it("detachForProjectSwitch() calls terminal.blur()", () => {
    const managed = makeMockManaged("t2");
    const parent = document.createElement("div");
    parent.appendChild(managed.hostElement);
    service.instances.set("t2", managed);

    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});

    service.detachForProjectSwitch("t2");

    expect(managed.terminal.blur).toHaveBeenCalledTimes(1);
    expect(managed.isDetached).toBe(true);
  });

  it("detach() clears hoveredLink", () => {
    const managed = makeMockManaged("t3");
    managed.hoveredLink = { text: "https://example.com", range: {}, activate: vi.fn() };
    const container = document.createElement("div");
    container.appendChild(managed.hostElement);
    service.instances.set("t3", managed);

    vi.spyOn(service.offscreenManager, "getOffscreenSlot").mockReturnValue(undefined);
    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );

    service.detach("t3", container);

    expect(managed.hoveredLink).toBeNull();
  });

  it("detachForProjectSwitch() clears hoveredLink", () => {
    const managed = makeMockManaged("t4");
    managed.hoveredLink = { text: "/file.tsx:1:1", range: {}, activate: vi.fn() };
    const parent = document.createElement("div");
    parent.appendChild(managed.hostElement);
    service.instances.set("t4", managed);

    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});

    service.detachForProjectSwitch("t4");

    expect(managed.hoveredLink).toBeNull();
  });

  it("detachForProjectSwitch() backfills target dims from latest geometry when unset (#10070)", () => {
    const managed = makeMockManaged("t5");
    managed.latestCols = 120;
    managed.latestRows = 40;
    const parent = document.createElement("div");
    parent.appendChild(managed.hostElement);
    service.instances.set("t5", managed);

    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});

    service.detachForProjectSwitch("t5");

    // Background-tier resizes only update latest dims; the warm-attach path
    // needs target dims, so detach must seed them so reattach paints at size.
    expect(managed.targetCols).toBe(120);
    expect(managed.targetRows).toBe(40);
  });

  it("detachForProjectSwitch() preserves existing target dims (#10070)", () => {
    const managed = makeMockManaged("t6");
    managed.latestCols = 120;
    managed.latestRows = 40;
    managed.targetCols = 100;
    managed.targetRows = 30;
    const parent = document.createElement("div");
    parent.appendChild(managed.hostElement);
    service.instances.set("t6", managed);

    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});

    service.detachForProjectSwitch("t6");

    // An explicit saved target (e.g. from setTargetSize) must not be clobbered.
    expect(managed.targetCols).toBe(100);
    expect(managed.targetRows).toBe(30);
  });

  it("detachForProjectSwitch() leaves target dims unset when no geometry was measured (#10070)", () => {
    const managed = makeMockManaged("t7");
    // latestCols/latestRows stay 0 — terminal was never measured.
    const parent = document.createElement("div");
    parent.appendChild(managed.hostElement);
    service.instances.set("t7", managed);

    vi.spyOn(service.offscreenManager, "ensureHiddenContainer").mockReturnValue(
      document.createElement("div")
    );
    vi.spyOn(service.resizeController, "clearResizeJob").mockImplementation(() => {});
    vi.spyOn(service.resizeController, "clearSettledTimer").mockImplementation(() => {});

    service.detachForProjectSwitch("t7");

    // A 0-width backfill would poison the cold-seed resize before open().
    expect(managed.targetCols).toBeUndefined();
    expect(managed.targetRows).toBeUndefined();
  });
});

// attach() runs inside useLayoutEffect: any layout read here forces a
// synchronous style/layout pass on the mount path, debug logging on or off.
describe("TerminalInstanceService attach layout reads", () => {
  let service: AttachTestService;

  beforeEach(async () => {
    vi.clearAllMocks();
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as AttachTestService;
    vi.useFakeTimers();
    service.instances.clear();
  });

  afterEach(() => {
    service.instances.clear();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not measure the container synchronously while attaching", () => {
    const hostElement = document.createElement("div");
    const offscreen = document.createElement("div");
    offscreen.appendChild(hostElement);
    service.instances.set("t1", {
      id: "t1",
      terminal: {
        blur: vi.fn(),
        refresh: vi.fn(),
        dispose: vi.fn(),
        resize: vi.fn(),
        open: vi.fn(),
        element: document.createElement("div"),
        rows: 24,
        buffer: { active: { length: 100 } },
        onRender: vi.fn(() => ({ dispose: vi.fn() })),
      },
      hostElement,
      isOpened: true,
      isDetached: false,
      isVisible: true,
      lastAttachAt: 0,
      lastDetachAt: 0,
      lastWidth: 0,
      lastHeight: 0,
      isAttaching: true,
      attachGeneration: 0,
      attachRevealToken: 0,
      listeners: [],
      exitSubscribers: new Set(),
      agentStateSubscribers: new Set(),
      altBufferListeners: new Set(),
    });
    vi.spyOn(service.resizeController, "fit").mockImplementation(() => {});
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");

    service.attach("t1", document.createElement("div"));

    process.stderr.write(
      `[bench:attach-layout-read] ${JSON.stringify({ getBoundingClientRect: rectSpy.mock.calls.length })}` +
        "\n"
    );
    expect(rectSpy).not.toHaveBeenCalled();
  });
});
