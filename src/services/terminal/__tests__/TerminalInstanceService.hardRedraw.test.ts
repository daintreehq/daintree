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

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: vi.fn().mockImplementation(() => ({
    dispose: vi.fn(),
    onContextLoss: vi.fn(() => ({ dispose: vi.fn() })),
  })),
}));

interface Snapshot {
  data: string;
  cols: number;
  rows: number;
  partial?: true;
  continuation?: { streamOffset?: number };
  historyRows?: number;
  historyEvicted?: true;
}

type FetchAndRestore = (
  id: string,
  options: {
    authoritative?: boolean;
    beforeReset?: (snapshot: Snapshot) => Promise<boolean>;
  }
) => Promise<boolean>;

type HardRedrawService = {
  instances: Map<string, ManagedTerminal>;
  hardRedraw: (id: string) => Promise<void>;
  resetRenderer: (id: string, options?: { force?: boolean }) => boolean;
  restoreController: { fetchAndRestore: FetchAndRestore };
  resizeController: {
    isResizeLocked: (id: string) => boolean;
    holdGeometry: (id: string) => void;
    releaseGeometry: (id: string) => boolean;
    invalidatePtyGrid: (id: string) => void;
    fit: (id: string) => unknown;
  };
  historyBackfill: { release: (managed: ManagedTerminal) => void };
  workerIngestController: {
    getIngest: (id: string) => { shouldDivert: () => boolean } | undefined;
  };
};

// A fenced host snapshot of `lines` logical lines.
function snapshot(lines: number, overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    data: Array.from({ length: lines }, (_, index) => `line ${index}`).join("\r\n"),
    cols: 80,
    rows: 24,
    continuation: { streamOffset: 1000 },
    ...overrides,
  };
}

// A pane whose normal buffer holds `lines` logical lines, the last `wrapped`
// of them continued over a second row each.
function makeManaged(
  overrides: Partial<ManagedTerminal> = {},
  buffer: { lines?: number; wrapped?: number } = {}
): ManagedTerminal {
  const rows: Array<{ isWrapped: boolean }> = [];
  for (let index = 0; index < (buffer.lines ?? 24); index += 1) {
    rows.push({ isWrapped: false });
    if (index >= (buffer.lines ?? 24) - (buffer.wrapped ?? 0)) rows.push({ isWrapped: true });
  }
  return {
    terminal: {
      cols: 80,
      rows: 24,
      buffer: {
        normal: {
          length: rows.length,
          baseY: Math.max(0, rows.length - 24),
          getLine: (index: number) => rows[index],
        },
      },
      options: { scrollback: 5000 },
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
  let fetchAndRestore: ReturnType<typeof vi.fn<FetchAndRestore>>;
  let hostSnapshot: Snapshot;
  // The pane's input lock as each reset began.
  let lockedAtReset: Array<boolean | undefined>;

  beforeEach(async () => {
    vi.resetModules();
    hostPlatform.windows = false;
    hostPlatform.remote = false;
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
    hostSnapshot = snapshot(24);
    resetRenderer = vi.fn(() => {
      order.push("renderer");
      return true;
    });
    service.resetRenderer = resetRenderer as unknown as HardRedrawService["resetRenderer"];
    // Resolves as the real restore does: false when beforeReset declines.
    fetchAndRestore = vi.fn<FetchAndRestore>(async (id, options) => {
      if (options.beforeReset && !(await options.beforeReset(hostSnapshot))) return false;
      lockedAtReset.push(service.instances.get(id)?.isInputLocked);
      order.push("restore");
      return true;
    });
    service.restoreController.fetchAndRestore = fetchAndRestore;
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

  it("rebuilds the pane from the host's copy after the forced renderer repair", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
    expect(fetchAndRestore).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({ authoritative: true })
    );
    expect(order).toEqual(["renderer", "restore"]);
    // Typing is held while the buffer is replaced, and given back after.
    expect(lockedAtReset).toEqual([true]);
    expect(managed.isInputLocked).toBe(false);
    // The main screen is an inline app's, which a resize would duplicate.
    expect(resize).not.toHaveBeenCalled();
  });

  it.each([
    ["has no stream fence", () => snapshot(24, { continuation: {} })],
    ["is partial", () => snapshot(24, { partial: true })],
  ])("keeps the pane's own buffer when the snapshot %s", async (_label, make) => {
    hostSnapshot = make();
    const managed = makeManaged();
    service.instances.set("t1", managed);
    const release = vi.spyOn(service.historyBackfill, "release");

    await service.hardRedraw("t1");

    expect(fetchAndRestore).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["renderer"]);
    expect(release).not.toHaveBeenCalled();
    expect(managed.isInputLocked).toBeFalsy();
  });

  it("keeps the pane's longer history when the host dropped rows of its own", async () => {
    hostSnapshot = snapshot(100, { historyRows: 76, historyEvicted: true });
    const managed = makeManaged({}, { lines: 500 });
    service.instances.set("t1", managed);
    const release = vi.spyOn(service.historyBackfill, "release");

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer"]);
    expect(release).not.toHaveBeenCalled();
    expect(managed.isInputLocked).toBeFalsy();
  });

  it("rebuilds from a host that never dropped a row, whatever the pane gained", async () => {
    // The pane's extra rows are output the host never saw.
    hostSnapshot = snapshot(100, { historyRows: 76 });
    service.instances.set("t1", makeManaged({}, { lines: 500, wrapped: 300 }));

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "restore"]);
  });

  it("takes a fence at offset zero as a fence", async () => {
    hostSnapshot = snapshot(24, { continuation: { streamOffset: 0 } });
    service.instances.set("t1", makeManaged());

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "restore"]);
  });

  it("settles a history refill still owed, so no second restore follows", async () => {
    const managed = makeManaged({ historyRefillPending: true });
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    expect(managed.historyRefillPending).toBe(false);
    expect(fetchAndRestore).toHaveBeenCalledTimes(1);
  });

  it("keeps a refill owed by a pane revealed while its capped replay ran", async () => {
    const managed = makeManaged({ historyRefillPending: true, scrollbackPressureCapped: true });
    service.instances.set("t1", managed);
    fetchAndRestore.mockImplementation(async (_id, options) => {
      if (options.beforeReset && !(await options.beforeReset(hostSnapshot))) return false;
      // The reveal lifts the cap partway through the replay.
      managed.scrollbackPressureCapped = false;
      return true;
    });

    await service.hardRedraw("t1");

    expect(managed.historyRefillPending).toBe(true);
  });

  it("keeps a refill owed by a pane whose replay was capped", async () => {
    const managed = makeManaged({ historyRefillPending: true, scrollbackPressureCapped: true });
    service.instances.set("t1", managed);

    await service.hardRedraw("t1");

    expect(managed.historyRefillPending).toBe(true);
  });

  it("drops history backfill only once the reset is certain", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);
    const release = vi.spyOn(service.historyBackfill, "release");

    hostSnapshot = snapshot(24, { partial: true });
    await service.hardRedraw("t1");
    expect(release).not.toHaveBeenCalled();

    hostSnapshot = snapshot(24);
    await service.hardRedraw("t1");
    expect(release).toHaveBeenCalledWith(managed);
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
    fetchAndRestore.mockResolvedValue(false);

    await service.hardRedraw("t1");

    expect(order).toEqual(["renderer", "pty 80x25", "pty 80x24"]);
  });

  it("takes only the echo of the grid it sent, and re-asserts a return it never saw", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    const invalidate = vi.spyOn(service.resizeController, "invalidatePtyGrid");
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
  });

  it.each([
    ["a Windows host", () => (hostPlatform.windows = true)],
    ["a remote window", () => (hostPlatform.remote = true)],
  ])("leaves the app alone from %s, after still rebuilding the pane", async (_label, setUp) => {
    setUp();
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));

    await service.hardRedraw("t1");

    expect(fetchAndRestore).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({ authoritative: true })
    );
    expect(order).toEqual(["renderer", "restore"]);
  });

  it("leaves the app alone while another restore is replaying into the pane", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    fetchAndRestore.mockImplementation(async (id) => {
      // An attach's restore took the pane over; the rebuild declined.
      const managed = service.instances.get(id);
      if (managed) managed.isSerializedRestoreInProgress = true;
      return false;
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
    expect(fetchAndRestore).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it("resolves quietly for a pane it doesn't have", async () => {
    await expect(service.hardRedraw("missing")).resolves.toBeUndefined();
    expect(resetRenderer).not.toHaveBeenCalled();
    expect(fetchAndRestore).not.toHaveBeenCalled();
  });

  it("never rejects, even when the rebuild throws", async () => {
    service.instances.set("t1", makeManaged());
    fetchAndRestore.mockRejectedValue(new Error("host gone"));

    await expect(service.hardRedraw("t1")).resolves.toBeUndefined();
    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
  });

  it("shares one run between Redraws pressed while it's under way", async () => {
    service.instances.set("t1", makeManaged());
    let finish: (restored: boolean) => void = () => {};
    fetchAndRestore.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));

    const first = service.hardRedraw("t1");
    const second = service.hardRedraw("t1");
    expect(second).toBe(first);
    // Let the run reach the host read before answering it.
    await vi.waitFor(() => expect(fetchAndRestore).toHaveBeenCalledTimes(1));
    finish(true);
    await first;
    expect(resetRenderer).toHaveBeenCalledTimes(1);

    // Once it has settled, the next Redraw runs afresh.
    const third = service.hardRedraw("t1");
    expect(third).not.toBe(first);
    await vi.waitFor(() => expect(fetchAndRestore).toHaveBeenCalledTimes(2));
    finish(true);
    await third;
  });

  it("gives a pane replaced under the same id a run of its own", async () => {
    service.instances.set("t1", makeManaged());
    let finish: (restored: boolean) => void = () => {};
    fetchAndRestore.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));

    const first = service.hardRedraw("t1");
    service.instances.set("t1", makeManaged());
    const second = service.hardRedraw("t1");

    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(fetchAndRestore).toHaveBeenCalledTimes(2));
    finish(true);
    await second;
  });
});
