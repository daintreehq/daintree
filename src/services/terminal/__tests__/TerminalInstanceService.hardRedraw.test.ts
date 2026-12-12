// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedTerminal } from "../types";

const hostPlatform = vi.hoisted(() => ({ windows: false, remote: false }));
vi.mock("@/hooks/useHostPlatform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useHostPlatform")>()),
  isHostWindows: () => hostPlatform.windows,
  isRemoteWindow: () => hostPlatform.remote,
}));

type ResizeResultListener = (
  id: string,
  result: { appliedCols: number | null; appliedRows: number | null; outcome: string }
) => void;

const resizeResultListeners = vi.hoisted(() => new Set<ResizeResultListener>());

vi.mock("@/clients", () => ({
  terminalClient: {
    // The host echoes every resize it applies, as the pty host does.
    resize: vi.fn((id: string, cols: number, rows: number) => {
      for (const listener of [...resizeResultListeners]) {
        listener(id, { appliedCols: cols, appliedRows: rows, outcome: "applied" });
      }
    }),
    onResizeResult: vi.fn((listener: ResizeResultListener) => {
      resizeResultListeners.add(listener);
      return () => resizeResultListeners.delete(listener);
    }),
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

const replayFits = vi.hoisted(() => ({ value: true }));
vi.mock("../screenReplayProbe", () => ({
  screenReplayStaysOnScreen: vi.fn(async () => replayFits.value),
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: vi.fn().mockImplementation(() => ({
    dispose: vi.fn(),
    onContextLoss: vi.fn(() => ({ dispose: vi.fn() })),
  })),
}));

type RepaintScreen = (
  id: string,
  options: {
    signal?: AbortSignal;
    beforeWrite?: (snapshot: { data: string; cols: number; rows: number }) => Promise<boolean>;
  }
) => Promise<"painted" | "moved" | "declined">;

type HardRedrawService = {
  instances: Map<string, ManagedTerminal>;
  hardRedraw: (id: string) => Promise<void>;
  resetRenderer: (id: string, options?: { force?: boolean }) => boolean;
  restoreController: { repaintScreenKeepingHistory: RepaintScreen };
  resizeController: {
    isResizeLocked: (id: string) => boolean;
    holdGeometry: (id: string) => void;
    releaseGeometry: (id: string) => boolean;
    invalidatePtyGrid: (id: string) => void;
    fit: (id: string) => unknown;
  };
  runResizePass: (ids: string[], options?: { immediate?: boolean }) => void;
  followsPty: (id: string) => boolean;
  historyBackfill: { release: (managed: ManagedTerminal) => void };
  workerIngestController: {
    getIngest: (id: string) => { shouldDivert: () => boolean } | undefined;
  };
};

function makeManaged(overrides: Partial<ManagedTerminal> = {}): ManagedTerminal {
  return {
    terminal: {
      cols: 80,
      rows: 24,
      buffer: { active: { type: "normal", baseY: 100 } },
      // Every write the pane accepted has parsed by the time the callback runs.
      write: vi.fn((_data: unknown, callback?: () => void) => callback?.()),
    } as unknown as ManagedTerminal["terminal"],
    isAltBuffer: false,
    ptyCols: 80,
    ptyRows: 24,
    ...overrides,
  } as unknown as ManagedTerminal;
}

describe("TerminalInstanceService hardRedraw (#18452)", () => {
  let service: HardRedrawService;
  let resize: ReturnType<typeof vi.fn>;
  let order: string[];
  let resetRenderer: ReturnType<typeof vi.fn>;
  let repaint: ReturnType<typeof vi.fn<RepaintScreen>>;
  // The pane's input lock as each repaint was written.
  let lockedAtReset: Array<boolean | undefined>;
  // Whether the pane's grid was held as each read began.
  let heldAtRepaint: boolean[];

  beforeEach(async () => {
    vi.resetModules();
    hostPlatform.windows = false;
    hostPlatform.remote = false;
    replayFits.value = true;
    resizeResultListeners.clear();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    service = (await (
      await import("../terminalInstanceServiceAccessor")
    ).load()) as unknown as HardRedrawService;
    ({
      terminalClient: { resize },
    } = (await import("@/clients")) as unknown as {
      terminalClient: { resize: ReturnType<typeof vi.fn> };
    });
    resize.mockClear();
    service.instances.clear();

    order = [];
    lockedAtReset = [];
    heldAtRepaint = [];
    resetRenderer = vi.fn(() => {
      order.push("renderer");
      return true;
    });
    service.resetRenderer = resetRenderer as unknown as HardRedrawService["resetRenderer"];
    // Resolves as the real repaint does: false when beforeWrite declines.
    repaint = vi.fn<RepaintScreen>(async (id, options) => {
      heldAtRepaint.push(service.resizeController.isResizeLocked(id));
      const snapshot = { data: "screen", cols: 80, rows: 24 };
      if (options.beforeWrite && !(await options.beforeWrite(snapshot))) return "declined";
      lockedAtReset.push(service.instances.get(id)?.isInputLocked);
      order.push("restore");
      return "painted";
    });
    service.restoreController.repaintScreenKeepingHistory = repaint;
    resize.mockImplementation((id: string, cols: number, rows: number) => {
      order.push(`pty ${cols}x${rows}`);
      for (const listener of [...resizeResultListeners]) {
        listener(id, { appliedCols: cols, appliedRows: rows, outcome: "applied" });
      }
    });
  });

  afterEach(() => {
    service.instances.clear();
  });

  it("repaints the screen from the host's copy after the forced renderer repair", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
    expect(repaint).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(order).toEqual(["renderer", "restore"]);
    // Typing is held while the screen is replaced, and given back after.
    expect(lockedAtReset).toEqual([true]);
    expect(managed.isInputLocked).toBe(false);
    // The main screen is an inline app's, which a resize would duplicate.
    expect(resize).not.toHaveBeenCalled();
  });

  it("holds the pane's grid while it repaints, and measures it afresh after", async () => {
    const managed = makeManaged({ lastWidth: 800 });
    service.instances.set("t1", managed);
    const fit = vi.spyOn(service.resizeController, "fit");
    const pass = vi.spyOn(service, "runResizePass").mockImplementation(() => {
      order.push(`measure held=${service.resizeController.isResizeLocked("t1")}`);
    });

    await service.hardRedraw("t1");

    // A resize inside the restore window would be parked, or applied by the
    // replay's exit from the alternate screen, and could reflow history.
    expect(heldAtRepaint).toEqual([true]);
    expect(order).toEqual(["renderer", "restore", "measure held=false"]);
    // As an observer tick would, debounced: an immediate fit would commit a
    // resize the person was about to reverse, and reflow history.
    expect(pass).toHaveBeenCalledWith(["t1"]);
    expect(fit).not.toHaveBeenCalled();
    // The hold cancelled any resize queued for the cached box, so the pass
    // must not dedup against it.
    expect(managed.lastWidth).toBe(0);
    expect(service.resizeController.isResizeLocked("t1")).toBe(false);
  });

  it("stops its read when the pane starts following another view", async () => {
    service.instances.set("t1", makeManaged());
    let following = false;
    vi.spyOn(service, "followsPty").mockImplementation(() => following);
    let signal: AbortSignal | undefined;
    repaint.mockImplementation(async (_id, options) => {
      signal = options.signal;
      // Another view takes the pane over while the host answers.
      following = true;
      (service as unknown as { watchTerminal: (id: string, m: unknown) => void }).watchTerminal(
        "t1",
        service.instances.get("t1")
      );
      const snapshot = { data: "screen", cols: 80, rows: 24 };
      if (options.beforeWrite && !(await options.beforeWrite(snapshot))) return "declined";
      order.push("restore");
      return "painted";
    });

    await service.hardRedraw("t1");

    expect(signal?.aborted).toBe(true);
    expect(order).toEqual(["renderer"]);
  });

  it("leaves a pane that follows another view's grid to that view", async () => {
    service.instances.set("t1", makeManaged());
    vi.spyOn(service, "followsPty").mockReturnValue(true);

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
  });

  it("gives the grid back when the repaint throws", async () => {
    service.instances.set("t1", makeManaged());
    repaint.mockRejectedValue(new Error("host gone"));

    await service.hardRedraw("t1");

    expect(service.resizeController.isResizeLocked("t1")).toBe(false);
  });

  it("leaves the pane's history and any refill it owes as they are", async () => {
    const managed = makeManaged({ historyRefillPending: true });
    service.instances.set("t1", managed);
    const release = vi.spyOn(service.historyBackfill, "release");

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "restore"]);
    expect(release).not.toHaveBeenCalled();
    expect(managed.historyRefillPending).toBe(true);
  });

  it("reads again while output moves the stream past the read", async () => {
    service.instances.set("t1", makeManaged());
    const painted = repaint.getMockImplementation()!;
    repaint.mockResolvedValueOnce("moved").mockResolvedValueOnce("moved");
    repaint.mockImplementation(painted);

    await service.hardRedraw("t1");

    expect(repaint).toHaveBeenCalledTimes(3);
    expect(order).toEqual(["renderer", "restore"]);
  });

  it("keeps the pane's screen when the stream never holds still", async () => {
    const managed = makeManaged({ isAltBuffer: true });
    service.instances.set("t1", managed);
    repaint.mockResolvedValue("moved");

    await service.hardRedraw("t1");

    expect(repaint).toHaveBeenCalledTimes(3);
    // The app is still asked for its frame.
    expect(order).toEqual(["renderer", "pty 80x25", "pty 80x24"]);
    expect(managed.isInputLocked).toBeFalsy();
  });

  it("keeps the pane's screen when replaying the host's would scroll its history", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);
    replayFits.value = false;

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
    expect(managed.isInputLocked).toBeFalsy();
  });

  it.each([
    ["on the screen", 123, true],
    ["on the screen's top row", 100, true],
    ["wholly in history", 99, false],
  ])("keeps the screen when an image is %s", async (_label, imageRow, kept) => {
    const managed = makeManaged({
      imageAddon: {
        storageUsage: 1,
        getImageAtBufferCell: (x: number, y: number) =>
          x === 79 && y === imageRow ? ({} as HTMLCanvasElement) : undefined,
      } as unknown as ManagedTerminal["imageAddon"],
    });
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    expect(order).toEqual(kept ? ["renderer"] : ["renderer", "restore"]);
  });

  it("repaints a pane on the alternate screen whose only image is off its screen", async () => {
    const managed = makeManaged({
      isAltBuffer: true,
      imageAddon: {
        storageUsage: 1,
        getImageAtBufferCell: () => undefined,
      } as unknown as ManagedTerminal["imageAddon"],
    });
    (managed.terminal.buffer.active as { type: string }).type = "alternate";
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    // The repaint touches only the alternate screen, so the image is safe.
    expect(order).toEqual(["renderer", "restore", "pty 80x25", "pty 80x24"]);
  });

  it("gives typing back when the host's screen can't be used", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);
    repaint.mockImplementation(async () => "declined");

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
    expect(managed.isInputLocked).toBeFalsy();
  });

  it("asks a full-screen app for its own frame after the snapshot lands", async () => {
    const managed = makeManaged({ isAltBuffer: true });
    service.instances.set("t1", managed);
    const hold = vi.spyOn(service.resizeController, "holdGeometry");
    const release = vi.spyOn(service.resizeController, "releaseGeometry");
    const invalidate = vi.spyOn(service.resizeController, "invalidatePtyGrid");

    await service.hardRedraw("t1");

    // One row taller at the same width, then back to the grid the pane shows.
    expect(order).toEqual(["renderer", "restore", "pty 80x25", "pty 80x24"]);
    expect(hold).toHaveBeenCalledWith("t1");
    expect(release).toHaveBeenCalledWith("t1");
    expect(invalidate).not.toHaveBeenCalled();
    // The pane's own grid never moved.
    expect(managed.terminal.rows).toBe(24);
  });

  it("still asks the app for its frame when the host couldn't rebuild the pane", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    repaint.mockResolvedValue("declined");

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "pty 80x25", "pty 80x24"]);
  });

  it("takes only the echo of the grid it sent, and re-asserts a return it never saw", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    const invalidate = vi.spyOn(service.resizeController, "invalidatePtyGrid");
    const fit = vi.spyOn(service.resizeController, "fit");
    const pass = vi.spyOn(service, "runResizePass").mockImplementation(() => {});
    // The host answers every request with an earlier grid, as a stale echo would.
    resize.mockImplementation((id: string, cols: number, rows: number) => {
      order.push(`pty ${cols}x${rows}`);
      for (const listener of [...resizeResultListeners]) {
        listener(id, { appliedCols: cols, appliedRows: 30, outcome: "applied" });
      }
    });
    vi.useFakeTimers();
    try {
      const run = service.hardRedraw("t1");
      // Past both echo deadlines and the dwell.
      await vi.advanceTimersByTimeAsync(5000);
      await run;
    } finally {
      vi.useRealTimers();
    }

    // The grow never echoed, so the return goes straight out.
    expect(order).toEqual(["renderer", "restore", "pty 80x25", "pty 80x24"]);
    expect(invalidate).toHaveBeenCalledWith("t1");
    // Re-asserted by the ordinary pass, which an immediate fit would skip
    // past the debounce for a box the person may be about to change back.
    expect(service.instances.get("t1")?.reassertPtyGrid).toBe(true);
    expect(pass).toHaveBeenCalledWith(["t1"]);
    expect(fit).not.toHaveBeenCalled();
  });

  it.each([
    ["a Windows host", () => (hostPlatform.windows = true)],
    ["a remote window", () => (hostPlatform.remote = true)],
  ])("leaves the app alone from %s, after still rebuilding the pane", async (_label, setUp) => {
    setUp();
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));

    await service.hardRedraw("t1");

    expect(repaint).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["renderer", "restore"]);
  });

  it("leaves the app alone while another restore is replaying into the pane", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    repaint.mockImplementation(async (id) => {
      // An attach's restore took the pane over; the rebuild declined.
      const managed = service.instances.get(id);
      if (managed) managed.isSerializedRestoreInProgress = true;
      return "declined";
    });

    await service.hardRedraw("t1");

    expect(resize).not.toHaveBeenCalled();
  });

  it("leaves the app alone while something else owns the pane's grid", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    vi.spyOn(service.resizeController, "isResizeLocked").mockReturnValue(true);

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "restore"]);
  });

  it("keeps an exited pane as it is past the renderer repair", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true, ptyExited: true }));

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
  });

  it("leaves a pane the worker mirror paints to the worker", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    vi.spyOn(service.workerIngestController, "getIngest").mockReturnValue({
      shouldDivert: () => true,
    });

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
  });

  it("does nothing more for a pane the renderer repair couldn't reach", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    resetRenderer.mockReturnValue(false);

    await service.hardRedraw("t1");

    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
    expect(repaint).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it("resolves quietly for a pane it doesn't have", async () => {
    await expect(service.hardRedraw("missing")).resolves.toBeUndefined();
    expect(resetRenderer).not.toHaveBeenCalled();
    expect(repaint).not.toHaveBeenCalled();
  });

  it("never rejects, even when the rebuild throws", async () => {
    service.instances.set("t1", makeManaged());
    repaint.mockRejectedValue(new Error("host gone"));

    await expect(service.hardRedraw("t1")).resolves.toBeUndefined();
    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
  });

  it("shares one run between Redraws pressed while it's under way", async () => {
    service.instances.set("t1", makeManaged());
    let finish: (outcome: "painted") => void = () => {};
    repaint.mockImplementation(() => new Promise((resolve) => (finish = resolve)));

    const first = service.hardRedraw("t1");
    const second = service.hardRedraw("t1");
    expect(second).toBe(first);
    // Let the run reach the host read before answering it.
    await vi.waitFor(() => expect(repaint).toHaveBeenCalledTimes(1));
    finish("painted");
    await first;
    expect(resetRenderer).toHaveBeenCalledTimes(1);

    // Once it has settled, the next Redraw runs afresh.
    const third = service.hardRedraw("t1");
    expect(third).not.toBe(first);
    await vi.waitFor(() => expect(repaint).toHaveBeenCalledTimes(2));
    finish("painted");
    await third;
  });

  it("gives a pane replaced under the same id a run of its own", async () => {
    service.instances.set("t1", makeManaged());
    let finish: (outcome: "painted") => void = () => {};
    repaint.mockImplementation(() => new Promise((resolve) => (finish = resolve)));

    const first = service.hardRedraw("t1");
    service.instances.set("t1", makeManaged());
    const second = service.hardRedraw("t1");

    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(repaint).toHaveBeenCalledTimes(2));
    finish("painted");
    await second;
  });
});
