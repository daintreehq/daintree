import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientEndpoint } from "../../endpoint.js";

/** This machine's views by WebContents id, as `webContents.fromId` finds them. */
const views = vi.hoisted(
  () => new Map<number, { loading: boolean; crashed: boolean; destroyed: boolean; url: string }>()
);
vi.mock("electron", () => ({
  webContents: {
    fromId: (id: number) => {
      const view = views.get(id);
      return view
        ? {
            isDestroyed: () => view.destroyed,
            isCrashed: () => view.crashed,
            isLoadingMainFrame: () => view.loading,
            getURL: () => view.url,
          }
        : undefined;
    },
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  app: { getPath: () => "/tmp", isPackaged: false, on: vi.fn() },
}));
vi.mock("../../../window/webContentsRegistry.js", () => ({
  getWindowForWebContents: () => ({ id: 7 }),
}));

/**
 * The help-session service, reduced to the lanes it holds with no view and
 * the take-overs asked of it. Its own suite covers the take-over itself.
 */
const lanes = vi.hoisted(() => ({
  detached: new Map<string, number[]>(),
  detachedListeners: new Set<(projectId: string) => void>(),
  adopt: vi.fn(),
}));
vi.mock("../../../services/HelpSessionService.js", () => ({
  helpSessionService: {
    detachedProjectIds: () => [...lanes.detached].filter(([, s]) => s.length > 0).map(([p]) => p),
    detachedSlots: (projectId: string) => lanes.detached.get(projectId) ?? [],
    addLaneDetachedListener: (listener: (projectId: string) => void) => {
      lanes.detachedListeners.add(listener);
      return () => lanes.detachedListeners.delete(listener);
    },
    adoptDetachedSession: lanes.adopt,
    noteViewReady: () => {
      for (const [projectId] of lanes.detached) {
        for (const listener of [...lanes.detachedListeners]) listener(projectId);
      }
    },
    addKeptLaneForgottenListener: () => () => {},
    revokeByWebContentsId: vi.fn(async () => {}),
    revokeSession: vi.fn(async () => {}),
  },
}));

/** Whether a view here can list its actions, as the MCP server asks it. */
const listsActions = vi.hoisted(() => vi.fn(async (_handle: number) => true));
vi.mock("../../../services/McpServerService.js", () => ({
  mcpServerService: { viewListsActions: listsActions },
}));

const { registerHelpHandlers } = await import("../help.js");
const { getEndpointRegistry, _resetEndpointRegistryForTesting } =
  await import("../../endpointRegistry.js");
const { setMcpDriveTargetResolver } = await import("../../../services/mcp-server/driveTarget.js");
const { publishHelpSessionService, resetHelpSessionRuntimeForTests } =
  await import("../../../services/helpSessionRuntime.js");

function localView(handle: number, projectId: string) {
  views.set(handle, {
    loading: false,
    crashed: false,
    destroyed: false,
    url: "app://daintree/index.html",
  });
  let closed = false;
  const closeListeners = new Set<() => void>();
  const endpoint = {
    endpointId: `local-${handle}`,
    clientId: "local",
    projectId,
    kind: "local-view",
    handle,
    send: () => {},
    request: async () => undefined,
    onClose: (cb: () => void) => {
      closeListeners.add(cb);
      return { dispose: () => closeListeners.delete(cb) };
    },
    isClosed: () => closed,
  } as unknown as ClientEndpoint;
  return {
    endpoint,
    close: () => {
      closed = true;
      for (const cb of [...closeListeners]) cb();
    },
  };
}

function laneDetached(projectId: string, slots: number[]): void {
  lanes.detached.set(projectId, slots);
  for (const listener of [...lanes.detachedListeners]) listener(projectId);
}

const adoptedLane = (sessionId: string) => ({
  status: "adopted" as const,
  lane: {
    sessionId,
    terminalId: `t-${sessionId}`,
    agentId: "claude",
    cwd: null,
    title: null,
    agentState: null,
    waitingReason: null,
    lastStateChange: null,
    cols: null,
    rows: null,
  },
});

/** Lets every queued pass, and the take-overs it awaits, run to the end. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("a window here taking over its project's assistant left with no view (#18165)", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(async () => {
    resetHelpSessionRuntimeForTests();
    _resetEndpointRegistryForTesting();
    const { helpSessionService } = await import("../../../services/HelpSessionService.js");
    publishHelpSessionService(helpSessionService as never);
    lanes.adopt.mockImplementation(async (_projectId: string, slot: number) =>
      adoptedLane(`s${slot}`)
    );
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    views.clear();
    lanes.detached.clear();
    lanes.detachedListeners.clear();
    lanes.adopt.mockReset();
    listsActions.mockReset().mockResolvedValue(true);
  });

  it("never hands it to a crashed view's recovery page, only to the app reloaded in its place", async () => {
    const view = localView(42, "proj");
    views.get(42)!.url = "app://daintree/recovery.html?reason=crash-loop";
    getEndpointRegistry().add(view.endpoint);
    cleanups.push(registerHelpHandlers());

    laneDetached("proj", [0]);
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();

    views.get(42)!.url = "app://daintree/index.html";
    laneDetached("proj", [0]);
    await vi.waitFor(() => expect(lanes.adopt).toHaveBeenCalledTimes(1));
  });

  it("takes it over with Host mode off as soon as it is left with no view, panel closed", async () => {
    const view = localView(42, "proj");
    getEndpointRegistry().add(view.endpoint);
    cleanups.push(registerHelpHandlers());

    laneDetached("proj", [0]);
    await vi.waitFor(() => expect(lanes.adopt).toHaveBeenCalledTimes(1));
    expect(lanes.adopt).toHaveBeenCalledWith("proj", 0, 42, expect.any(Function), {
      keepRestoreIntent: true,
      windowId: 7,
    });
  });

  it("waits for a window that is still loading, and takes it over once that view is ready", async () => {
    const view = localView(42, "proj");
    views.get(42)!.loading = true;
    getEndpointRegistry().add(view.endpoint);
    cleanups.push(registerHelpHandlers());

    laneDetached("proj", [0]);
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();

    // As `noteViewReady` announces each project with an assistant left with no view.
    views.get(42)!.loading = false;
    laneDetached("proj", [0]);
    await vi.waitFor(() => expect(lanes.adopt).toHaveBeenCalledTimes(1));
  });

  it("leaves it its connection until the loaded view can list its actions, then takes it over unprompted (#18553)", async () => {
    vi.useFakeTimers();
    try {
      listsActions.mockResolvedValue(false);
      getEndpointRegistry().add(localView(42, "proj").endpoint);
      cleanups.push(registerHelpHandlers());
      laneDetached("proj", [0]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(listsActions.mock.calls.length).toBeGreaterThan(1);
      expect(lanes.adopt).not.toHaveBeenCalled();

      listsActions.mockResolvedValue(true);
      lanes.adopt.mockImplementation(async () => {
        lanes.detached.clear();
        return adoptedLane("s-1");
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(listsActions).toHaveBeenLastCalledWith(42);
      expect(lanes.adopt).toHaveBeenCalledTimes(1);
      expect(lanes.adopt.mock.calls[0]!.slice(0, 3)).toEqual(["proj", 0, 42]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "does nothing more once unregistered while the view was being asked, answering %s (#18553)",
    async (answer) => {
      vi.useFakeTimers();
      try {
        let reply!: (lists: boolean) => void;
        listsActions.mockImplementation(() => new Promise((resolve) => (reply = resolve)));
        getEndpointRegistry().add(localView(42, "proj").endpoint);
        const unregister = registerHelpHandlers();
        laneDetached("proj", [0]);
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(listsActions).toHaveBeenCalled());
        unregister();
        reply(answer);
        await vi.advanceTimersByTimeAsync(0);
        expect(lanes.adopt).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("doesn't hand it to a view that closed while it was being asked (#18553)", async () => {
    const view = localView(42, "proj");
    listsActions.mockImplementation(async () => {
      view.close();
      return true;
    });
    getEndpointRegistry().add(view.endpoint);
    cleanups.push(registerHelpHandlers());
    laneDetached("proj", [0]);
    await settle();
    expect(listsActions).toHaveBeenCalled();
    expect(lanes.adopt).not.toHaveBeenCalled();
  });

  it("leaves it alone while Host-mode routing finds nobody driving, and takes it over once routing is off", async () => {
    const view = localView(42, "proj");
    getEndpointRegistry().add(view.endpoint);
    const offRouting = setMcpDriveTargetResolver(() => ({ state: "vacant" }));
    cleanups.push(offRouting);
    cleanups.push(registerHelpHandlers());

    laneDetached("proj", [0]);
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();

    // Nothing else moves: turning routing off alone must start the pass.
    offRouting();
    await vi.waitFor(() => expect(lanes.adopt).toHaveBeenCalledTimes(1));
    expect(lanes.adopt.mock.calls[0]!.slice(0, 3)).toEqual(["proj", 0, 42]);
  });

  it("takes it over when the project's window opens after it was left with no view", async () => {
    cleanups.push(registerHelpHandlers());
    laneDetached("proj", [0, 1]);
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();

    getEndpointRegistry().add(localView(42, "proj").endpoint);
    await vi.waitFor(() => expect(lanes.adopt).toHaveBeenCalledTimes(2));
    expect(
      lanes.adopt.mock.calls.map(([projectId, slot, handle]) => [projectId, slot, handle])
    ).toEqual([
      ["proj", 0, 42],
      ["proj", 1, 42],
    ]);
  });

  it("never hands it to another project's window, and stops taking over once unregistered", async () => {
    getEndpointRegistry().add(localView(41, "other").endpoint);
    let registered = true;
    const unregister = registerHelpHandlers();
    cleanups.push(() => {
      if (registered) unregister();
    });
    laneDetached("proj", [0]);
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();

    registered = false;
    unregister();
    getEndpointRegistry().add(localView(42, "proj").endpoint);
    laneDetached("proj", [0]);
    // Routing turning on and off again, which a registered take-over follows.
    setMcpDriveTargetResolver(() => ({ state: "vacant" }))();
    await settle();
    expect(lanes.adopt).not.toHaveBeenCalled();
  });
});
