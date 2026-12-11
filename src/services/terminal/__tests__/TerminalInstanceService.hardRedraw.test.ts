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

type FetchAndRestore = (
  id: string,
  options: { authoritative?: boolean; beforeReset?: () => Promise<boolean> }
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
    fit: (id: string) => unknown;
  };
  historyBackfill: { release: (managed: ManagedTerminal) => void };
};

function makeManaged(overrides: Partial<ManagedTerminal> = {}): ManagedTerminal {
  return {
    terminal: {
      cols: 80,
      rows: 24,
      // Every write the pane accepted has parsed by the time the callback runs.
      write: vi.fn((_data: string, callback?: () => void) => callback?.()),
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
    resetRenderer = vi.fn(() => {
      order.push("renderer");
      return true;
    });
    service.resetRenderer = resetRenderer as unknown as HardRedrawService["resetRenderer"];
    fetchAndRestore = vi.fn<FetchAndRestore>(async (_id, options) => {
      order.push("restore");
      return (await options.beforeReset?.()) ?? true;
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
    expect(fetchAndRestore).toHaveBeenCalledTimes(1);
    expect(fetchAndRestore.mock.calls[0]?.[1]).toMatchObject({ authoritative: true });
    expect(order).toEqual(["renderer", "restore"]);
    // The main screen is an inline app's, which a resize would duplicate.
    expect(resize).not.toHaveBeenCalled();
  });

  it("asks a full-screen app for its own frame after the snapshot lands", async () => {
    const managed = makeManaged({ isAltBuffer: true });
    service.instances.set("t1", managed);
    const hold = vi.spyOn(service.resizeController, "holdGeometry");
    const release = vi.spyOn(service.resizeController, "releaseGeometry");

    await service.hardRedraw("t1");

    // One row taller at the same width, then back to the grid the pane shows.
    expect(order).toEqual(["renderer", "restore", "pty 80x25", "pty 80x24"]);
    expect(hold).toHaveBeenCalledWith("t1");
    expect(release).toHaveBeenCalledWith("t1");
    // The pane's own grid never moved.
    expect(managed.terminal.rows).toBe(24);
  });

  it.each([
    ["a Windows host", () => (hostPlatform.windows = true)],
    ["a remote window", () => (hostPlatform.remote = true)],
  ])("leaves the app alone from %s, after still rebuilding the pane", async (_label, setUp) => {
    setUp();
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));

    await service.hardRedraw("t1");

    expect(fetchAndRestore).toHaveBeenCalledTimes(1);
    expect(resize).not.toHaveBeenCalled();
  });

  it("leaves the app alone while something else owns the pane's grid", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    vi.spyOn(service.resizeController, "isResizeLocked").mockReturnValue(true);

    await service.hardRedraw("t1");

    expect(resize).not.toHaveBeenCalled();
  });

  it("doesn't nudge the app when the rebuild failed", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    fetchAndRestore.mockResolvedValue(false);

    await service.hardRedraw("t1");

    expect(resize).not.toHaveBeenCalled();
  });

  it("keeps an exited pane as it is past the renderer repair", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true, ptyExited: true }));

    await service.hardRedraw("t1");

    expect(resetRenderer).toHaveBeenCalledWith("t1", { force: true });
    expect(fetchAndRestore).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it("does nothing more for a pane the renderer repair couldn't reach", async () => {
    service.instances.set("t1", makeManaged({ isAltBuffer: true }));
    resetRenderer.mockReturnValue(false);

    await service.hardRedraw("t1");

    expect(fetchAndRestore).not.toHaveBeenCalled();
    expect(resize).not.toHaveBeenCalled();
  });

  it("resolves quietly for a pane it doesn't have", async () => {
    await expect(service.hardRedraw("missing")).resolves.toBeUndefined();
    expect(resetRenderer).not.toHaveBeenCalled();
  });

  it("shares one run between Redraws pressed while it's under way", async () => {
    service.instances.set("t1", makeManaged());
    let finish: (restored: boolean) => void = () => {};
    fetchAndRestore.mockImplementation(() => new Promise<boolean>((resolve) => (finish = resolve)));

    const first = service.hardRedraw("t1");
    const second = service.hardRedraw("t1");
    expect(second).toBe(first);
    finish(true);
    await first;

    expect(resetRenderer).toHaveBeenCalledTimes(1);
    expect(fetchAndRestore).toHaveBeenCalledTimes(1);

    // Once it has settled, the next Redraw runs afresh.
    const third = service.hardRedraw("t1");
    expect(third).not.toBe(first);
    finish(true);
    await third;
    expect(fetchAndRestore).toHaveBeenCalledTimes(2);
  });

  it("drops history backfill only once the reset is certain", async () => {
    const managed = makeManaged();
    service.instances.set("t1", managed);
    const release = vi.spyOn(service.historyBackfill, "release");
    fetchAndRestore.mockImplementation(async () => false);

    await service.hardRedraw("t1");
    expect(release).not.toHaveBeenCalled();

    fetchAndRestore.mockImplementation(
      async (_id, options) => (await options.beforeReset?.()) ?? true
    );
    await service.hardRedraw("t1");
    expect(release).toHaveBeenCalledWith(managed);
  });
});
