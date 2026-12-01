import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Lane } from "../../link/frames.js";
import { InteractiveKind } from "../../link/messages.js";
import { DEFAULT_LANE_LIMITS } from "../../link/scheduler.js";
import type { LinkSession } from "../../link/session.js";
import {
  makeTempDir,
  openSessionPair,
  removeTempDir,
  waitFor,
} from "../../link/__tests__/linkTestUtils.js";
import { FakePeer } from "../../terminal/__tests__/streamTestUtils.js";
import { WorktreePortClientRelay, WorktreePortHostBridge } from "../WorktreePortBridge.js";

let dir: string;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  dir = await makeTempDir();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await removeTempDir(dir);
});

const PROJECT_ROOT = "/repos/project-a";

const event = (type: string) => ({ type: "event", event: { type, worktree: { id: "w" } } });

const VIEW_PORT_OPEN = { type: "view-port", open: true };
const VIEW_PORT_CLOSED = { type: "view-port", open: false };

const isViewPort = (open: boolean) => (message: unknown) =>
  (message as { type?: unknown; open?: unknown }).type === "view-port" &&
  (message as { open?: unknown }).open === open;

/** Record what crosses the link for the endpoint, in each direction, from now on. */
function tap(h: { hostSession(): LinkSession; clientSession(): LinkSession }) {
  const shellFrames: unknown[] = [];
  const hostHeard: unknown[] = [];
  h.clientSession().on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, (body) => {
    if (body.endpointId === "ep-1") shellFrames.push(body.message);
  });
  h.hostSession().on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, (body) => {
    if (body.endpointId === "ep-1") hostHeard.push(body.message);
  });
  return { shellFrames, hostHeard };
}

async function setup(projectRoot: string | null = PROJECT_ROOT, mayDrive?: () => boolean) {
  let workspace: FakePeer | null = null;
  let renderer: FakePeer | null = null;
  const opened: string[] = [];
  let released = 0;
  let closedViews = 0;
  let fatals = 0;

  const bridge: WorktreePortHostBridge = new WorktreePortHostBridge({
    endpointId: "ep-1",
    open: (projectId) => {
      opened.push(projectId);
      workspace?.close();
      workspace = new FakePeer();
      bridge.setPort(workspace.port);
    },
    release: () => {
      released++;
      workspace?.close();
    },
    resolveProjectRoot: (projectId) => (projectId === "project-a" ? projectRoot : null),
    ...(mayDrive ? { mayDrive } : {}),
  });
  let delivers = true;
  let cached = false;
  const deliver = () => {
    if (!delivers) return;
    renderer?.close();
    renderer = new FakePeer();
    relay.setRendererPort(renderer.port);
  };
  const relay: WorktreePortClientRelay = new WorktreePortClientRelay({
    endpointId: "ep-1",
    deliver,
    close: () => {
      closedViews++;
      renderer?.close();
    },
    fatal: () => {
      fatals++;
    },
    isCached: () => cached,
  });
  bridge.setProject("project-a");
  cleanups.push(() => {
    relay.dispose();
    bridge.dispose();
    workspace?.close();
    renderer?.close();
  });

  let host: LinkSession | null = null;
  let client: LinkSession | null = null;
  return {
    bridge,
    relay,
    workspace: () => workspace!,
    renderer: () => renderer!,
    opened,
    released: () => released,
    closedViews: () => closedViews,
    fatals: () => fatals,
    /** The workspace host's replacement comes up and the endpoint is re-brokered to it. */
    restartWorkspace() {
      workspace?.close();
      workspace = new FakePeer();
      bridge.setPort(workspace.port);
    },
    /** Post the view a fresh port, as a cached view's reactivation does. */
    redeliver: deliver,
    /** Mark the view cached, as parking it does. */
    setCached(value: boolean) {
      cached = value;
    },
    /** Deliver no port from now on, as when the view is gone or the broker refuses it. */
    failDelivery() {
      delivers = false;
    },
    hostSession: () => host!,
    clientSession: () => client!,
    async connect(
      clientOptions: Parameters<typeof openSessionPair>[2] = {},
      hostOptions: Parameters<typeof openSessionPair>[1] = {}
    ) {
      const pair = await openSessionPair(dir, hostOptions, clientOptions);
      host = pair.host;
      client = pair.client;
      cleanups.push(() => {
        pair.host.close("test done");
        pair.client.close("test done");
      });
      bridge.attach(pair.host);
      relay.attach(pair.client);
    },
    async drop() {
      const closed = new Promise((resolve) => host!.onClose(resolve));
      client!.close("network gone");
      await closed;
      await waitFor(() => !relay.isAttached);
    },
  };
}

describe("worktree port over the link", () => {
  it("carries a request to the workspace host and its response back", async () => {
    const h = await setup();
    await h.connect();

    h.renderer().post({ id: "worktree-1", action: "get-all-states", payload: {} });
    await waitFor(() => h.workspace().received.length === 1);
    expect(h.workspace().received[0]).toEqual({
      id: "worktree-1",
      action: "get-all-states",
      payload: {},
    });

    h.workspace().post({ id: "worktree-1", result: { states: [{ id: "w1" }] } });
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received[0]).toEqual({
      id: "worktree-1",
      result: { states: [{ id: "w1" }] },
    });
  });

  it("lets only the project's driver change its worktrees, while anyone may read them", async () => {
    let driving = false;
    const h = await setup(PROJECT_ROOT, () => driving);
    await h.connect();
    h.renderer().post({
      id: "del",
      action: "delete-worktree",
      payload: { worktreeId: "/w/a", force: true },
    });
    h.renderer().post({ id: "read", action: "get-all-states", payload: {} });
    await waitFor(() => h.renderer().received.length === 1 && h.workspace().received.length === 1);
    expect(h.renderer().received[0]).toMatchObject({
      id: "del",
      error: expect.stringContaining("has control of this project"),
    });
    expect(h.workspace().received).toEqual([{ id: "read", action: "get-all-states", payload: {} }]);

    driving = true;
    h.renderer().post({ id: "del2", action: "delete-worktree", payload: { worktreeId: "/w/a" } });
    await waitFor(() => h.workspace().received.length === 2);
    expect(h.workspace().received[1]).toMatchObject({ id: "del2", action: "delete-worktree" });
  });

  it("holds every action that changes the project to the lease, and lets a resource's status through", async () => {
    const h = await setup(PROJECT_ROOT, () => false);
    await h.connect();
    const changes: Array<[string, unknown]> = [
      [
        "create-worktree",
        { rootPath: PROJECT_ROOT, options: { baseBranch: "main", newBranch: "x", path: "/w/x" } },
      ],
      ["delete-worktree", { worktreeId: "/w/a" }],
      ["set-active", { worktreeId: "/w/a" }],
      ["run-lifecycle-setup", { worktreeId: "/w/a" }],
      ["approve-lifecycle-commands", { worktreeId: "/w/a", fingerprint: "f" }],
      ["switch-worktree-environment", { worktreeId: "/w/a", envKey: "dev" }],
      ["resource-action", { worktreeId: "/w/a", action: "teardown" }],
    ];
    changes.forEach(([action, payload], i) => h.renderer().post({ id: `c${i}`, action, payload }));
    h.renderer().post({
      id: "status",
      action: "resource-action",
      payload: { worktreeId: "/w/a", action: "status" },
    });
    await waitFor(
      () => h.renderer().received.length === changes.length && h.workspace().received.length === 1
    );
    expect(
      h.renderer().received.every((m) => typeof (m as { error?: unknown }).error === "string")
    ).toBe(true);
    expect(h.workspace().received).toEqual([
      {
        id: "status",
        action: "resource-action",
        payload: { worktreeId: "/w/a", action: "status" },
      },
    ]);
  });

  it("carries error responses and pushed events", async () => {
    const h = await setup();
    await h.connect();

    h.workspace().post({ id: "worktree-2", error: "boom" });
    h.workspace().post({
      type: "event",
      event: { type: "worktree-update", worktree: { id: "w" } },
    });
    await waitFor(() => h.renderer().received.length === 2);
    expect(h.renderer().received).toEqual([
      { id: "worktree-2", error: "boom" },
      { type: "event", event: { type: "worktree-update", worktree: { id: "w" } } },
    ]);
  });

  it("drops malformed requests instead of passing them to the workspace host", async () => {
    const h = await setup();
    await h.connect();

    h.renderer().post({ action: "get-all-states" });
    h.renderer().post("not an object");
    h.renderer().post({ id: "ok", action: "refresh" });
    await waitFor(() => h.workspace().received.length === 1);
    expect(h.workspace().received[0]).toMatchObject({ id: "ok", action: "refresh" });
  });

  it("closes the view's port when the link drops and posts a fresh one on reconnect", async () => {
    const h = await setup();
    await h.connect();
    const firstRenderer = h.renderer();

    await h.drop();
    expect(h.closedViews()).toBe(1);
    expect(h.released()).toBe(1);

    await h.connect();
    expect(h.renderer()).not.toBe(firstRenderer);
    expect(h.opened).toEqual(["project-a", "project-a"]);

    h.renderer().post({ id: "worktree-3", action: "refresh" });
    await waitFor(() => h.workspace().received.length === 1);
  });

  it("sends no worktree events for a view whose port is closed until it gets a fresh one", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);

    // Caching closes the view's port.
    h.renderer().close();
    await waitFor(() => t.hostHeard.some(isViewPort(false)));
    h.workspace().post(event("worktree-update"));
    h.workspace().post(event("worktree-tick"));
    h.workspace().post(event("pr-detected"));
    h.workspace().post({ id: "late", result: null });
    await waitFor(() => t.shellFrames.length > 0);
    expect(t.shellFrames).toEqual([{ id: "late", result: null }]);
    expect(h.bridge.hasPort).toBe(true);
    expect(h.released()).toBe(0);

    // Reactivation: the resume is on the link before the view holds its end,
    // so it goes ahead of the view's first request.
    const posted = vi.spyOn(h.clientSession(), "post");
    h.redeliver();
    expect(posted).toHaveBeenCalledWith(
      expect.objectContaining({ body: { endpointId: "ep-1", message: VIEW_PORT_OPEN } })
    );
    h.renderer().post({ id: "refetch", action: "get-all-states", payload: {} });
    await waitFor(() => h.workspace().received.length === 1);
    expect(t.hostHeard).toEqual([
      VIEW_PORT_CLOSED,
      VIEW_PORT_OPEN,
      { id: "refetch", action: "get-all-states", payload: {} },
    ]);
    h.workspace().post(event("worktree-update"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received).toEqual([event("worktree-update")]);
  });

  it("retries a resume the full link refused, before the view asks for anything", async () => {
    const h = await setup();
    await h.connect({
      laneLimits: {
        ...DEFAULT_LANE_LIMITS,
        [Lane.INTERACTIVE]: { ...DEFAULT_LANE_LIMITS[Lane.INTERACTIVE], maxFrames: 1 },
      },
    });
    const t = tap(h);
    h.renderer().close();
    await waitFor(() => t.hostHeard.some(isViewPort(false)));

    // Another endpoint's frame fills the lane, so the resume is refused.
    expect(
      h.clientSession().post({
        lane: Lane.INTERACTIVE,
        kind: InteractiveKind.WORKTREE_PORT,
        body: { endpointId: "ep-other", message: { id: "x", action: "refresh" } },
      })
    ).not.toBe("refused");
    h.redeliver();
    await waitFor(() => t.hostHeard.some(isViewPort(true)));
    h.workspace().post(event("worktree-tick"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received).toEqual([event("worktree-tick")]);
    expect(t.hostHeard).toEqual([VIEW_PORT_CLOSED, VIEW_PORT_OPEN]);
  });

  it("takes the view's request as its resume when the resume itself was refused", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    h.renderer().close();
    await waitFor(() => t.hostHeard.some(isViewPort(false)));

    vi.spyOn(h.clientSession(), "post").mockImplementationOnce(() => "refused");
    h.redeliver();
    h.renderer().post({ id: "r", action: "refresh" });
    await waitFor(() => h.workspace().received.length === 1);
    h.workspace().post(event("worktree-tick"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received).toEqual([event("worktree-tick")]);

    // The host already resumed, so no resume follows, and the next close pauses it again.
    h.renderer().close();
    await waitFor(() => t.hostHeard.length === 3);
    expect(t.hostHeard).toEqual([
      VIEW_PORT_CLOSED,
      { id: "r", action: "refresh" },
      VIEW_PORT_CLOSED,
    ]);
  });

  it("starts every session sending events, whatever the last one was told", async () => {
    const h = await setup();
    await h.connect();
    const first = tap(h);
    h.renderer().close();
    await waitFor(() => first.hostHeard.some(isViewPort(false)));

    await h.drop();
    await h.connect();
    const t = tap(h);
    h.workspace().post(event("worktree-update"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received).toEqual([event("worktree-update")]);
    expect(t.hostHeard).toEqual([]);
  });

  it("pauses a new session's events when the view gets no port from it", async () => {
    const h = await setup();
    await h.connect();
    await h.drop();
    h.failDelivery();
    await h.connect();
    const t = tap(h);
    await waitFor(() => t.hostHeard.some(isViewPort(false)));

    h.workspace().post(event("worktree-update"));
    h.workspace().post({ id: "late", result: null });
    await waitFor(() => t.shellFrames.length > 0);
    expect(t.shellFrames).toEqual([{ id: "late", result: null }]);
  });

  it("forgets the view's port when the link drops, even if its close never comes", async () => {
    const h = await setup();
    await h.connect();
    const stuck = { postMessage() {}, onMessage() {}, onClose() {}, close: vi.fn() };
    h.relay.setRendererPort(stuck);
    await h.drop();
    expect(stuck.close).toHaveBeenCalled();

    h.failDelivery();
    await h.connect();
    const t = tap(h);
    await waitFor(() => t.hostHeard.some(isViewPort(false)));
  });

  it("keeps sending events to a view whose port was replaced", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    const closed = (peer: FakePeer) =>
      new Promise<void>((resolve) => peer.port.onClose(() => resolve()));

    const firstClosed = closed(h.renderer());
    h.redeliver();
    const secondClosed = closed(h.renderer());
    h.redeliver();
    await Promise.all([firstClosed, secondClosed]);

    h.workspace().post(event("worktree-update"));
    h.workspace().post({ id: "fence", result: null });
    await waitFor(() => h.renderer().received.length === 2);
    expect(h.renderer().received).toEqual([
      event("worktree-update"),
      { id: "fence", result: null },
    ]);
    h.renderer().post({ id: "still-here", action: "refresh" });
    await waitFor(() => h.workspace().received.length === 1);
    expect(t.hostHeard).toEqual([{ id: "still-here", action: "refresh" }]);
  });

  it("answers at once when the workspace host is not connected", async () => {
    const h = await setup();
    await h.connect();
    h.workspace().close();
    await waitFor(() => !h.bridge.hasPort);

    h.renderer().post({ id: "worktree-4", action: "refresh" });
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received[0]).toMatchObject({ id: "worktree-4" });
    expect(typeof h.renderer().received[0]!.error).toBe("string");
  });
});

describe("worktree requests from a remote endpoint", () => {
  it("forwards a request naming the endpoint's own project root", async () => {
    const h = await setup();
    await h.connect();

    h.renderer().post({ id: "b-1", action: "list-branches", payload: { rootPath: PROJECT_ROOT } });
    h.renderer().post({
      id: "b-2",
      action: "has-resource-config",
      payload: { rootPath: `${PROJECT_ROOT}/` },
    });
    await waitFor(() => h.workspace().received.length === 2);
    expect(h.workspace().received[0]).toEqual({
      id: "b-1",
      action: "list-branches",
      payload: { rootPath: PROJECT_ROOT },
    });
  });

  it.each([
    ["another project's root", "/repos/project-b"],
    ["a parent of the root", "/repos"],
    ["a path under the root", `${PROJECT_ROOT}/sub`],
    ["a relative path", "project-a"],
    ["a traversal back out", `${PROJECT_ROOT}/../project-b`],
  ])("refuses %s and fails the request instead of forwarding it", async (_label, rootPath) => {
    const h = await setup();
    await h.connect();

    h.renderer().post({
      id: "c-1",
      action: "create-worktree",
      payload: { rootPath, options: { baseBranch: "main", newBranch: "x", path: "/tmp/x" } },
    });
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received[0]).toEqual({ id: "c-1", error: "Path is outside this project" });
    expect(h.workspace().received).toEqual([]);
  });

  it("refuses every path-bearing request when the project has no known root", async () => {
    const h = await setup(null);
    await h.connect();

    h.renderer().post({ id: "r-1", action: "get-recent-branches", payload: { rootPath: "/x" } });
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received[0]).toMatchObject({ id: "r-1", error: expect.any(String) });
    expect(h.workspace().received).toEqual([]);
  });

  it("refuses actions outside the protocol and payloads that don't match it", async () => {
    const h = await setup();
    await h.connect();

    h.renderer().post({ id: "x-1", action: "run-shell", payload: { cmd: "rm -rf /" } });
    h.renderer().post({ id: "x-2", action: "set-active", payload: {} });
    h.renderer().post({
      id: "x-3",
      action: "resource-action",
      payload: { worktreeId: "w", action: "format-disk" },
    });
    h.renderer().post({ id: "x-4", action: "delete-worktree", payload: { worktreeId: 7 } });
    await waitFor(() => h.renderer().received.length === 4);
    for (const reply of h.renderer().received) {
      expect(typeof (reply as { error?: unknown }).error).toBe("string");
    }
    expect(h.workspace().received).toEqual([]);
  });

  it("forwards only the fields the protocol defines", async () => {
    const h = await setup();
    await h.connect();

    h.renderer().post({
      id: "d-1",
      action: "delete-worktree",
      payload: { worktreeId: "/repos/wt", force: true, rootPath: "/elsewhere" },
    });
    await waitFor(() => h.workspace().received.length === 1);
    expect(h.workspace().received[0]).toEqual({
      id: "d-1",
      action: "delete-worktree",
      payload: { worktreeId: "/repos/wt", force: true },
    });
  });
});

describe("the workspace host going down under a remote view (#18293)", () => {
  async function snapshotRoundTrip(h: Awaited<ReturnType<typeof setup>>) {
    const asked = h.workspace().received.length;
    h.renderer().post({ id: "snap", action: "get-all-states", payload: {} });
    await waitFor(() => h.workspace().received.length === asked + 1);
    h.workspace().post({ id: "snap", result: { states: [{ id: "w1" }] } });
    await waitFor(() => h.renderer().received.some((m) => m.id === "snap"));
  }

  it("tells the view its workspace host gave up, and gives it a fresh port once it is back", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    const firstRenderer = h.renderer();

    h.workspace().close();
    h.bridge.setHostState("recovering");
    await waitFor(() => h.closedViews() === 1);
    expect(h.fatals()).toBe(0);
    h.bridge.setHostState("fatal");
    await waitFor(() => h.fatals() === 1);

    // Restarted from the Shell: the replacement loads and the endpoint is re-brokered.
    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => h.renderer() !== firstRenderer);
    await snapshotRoundTrip(h);
    expect(h.renderer().received).toEqual([{ id: "snap", result: { states: [{ id: "w1" }] } }]);
    expect(t.shellFrames.filter((m) => (m as { type?: unknown }).type === "host-state")).toEqual([
      { type: "host-state", state: "recovering" },
      { type: "host-state", state: "fatal" },
      { type: "host-state", state: "ready" },
    ]);
    expect(h.fatals()).toBe(1);
  });

  it("keeps a transient restart to a lost port, with no fatal signal", async () => {
    const h = await setup();
    await h.connect();
    const firstRenderer = h.renderer();

    h.workspace().close();
    h.bridge.setHostState("recovering");
    await waitFor(() => h.closedViews() === 1);
    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => h.renderer() !== firstRenderer);
    await snapshotRoundTrip(h);
    expect(h.fatals()).toBe(0);
  });

  it("tells a Shell that attaches after the give-up", async () => {
    const h = await setup();
    h.bridge.setHostState("fatal");
    await h.connect();
    await waitFor(() => h.fatals() === 1);
    const shown = h.renderer();

    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => h.renderer() !== shown);
    await snapshotRoundTrip(h);
  });

  it("does not post a cached view a port when the host comes back", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    h.renderer().close();
    await waitFor(() => t.hostHeard.some(isViewPort(false)));
    const cached = h.renderer();

    h.bridge.setHostState("recovering");
    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => t.shellFrames.length === 2);
    expect(h.renderer()).toBe(cached);
    expect(h.closedViews()).toBe(0);
  });

  it("says nothing to the Shell while the host stays up", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    h.bridge.setHostState("ready");
    h.workspace().post(event("worktree-tick"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(t.shellFrames).toEqual([event("worktree-tick")]);
  });

  it("never hands the host-state message to the view as a reply or event", async () => {
    const h = await setup();
    await h.connect();
    h.clientSession().on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, () => {});
    h.hostSession().post({
      lane: Lane.INTERACTIVE,
      kind: InteractiveKind.WORKTREE_PORT,
      body: { endpointId: "ep-1", message: { type: "host-state", state: "ready" } },
    });
    h.workspace().post(event("worktree-tick"));
    await waitFor(() => h.renderer().received.length === 1);
    expect(h.renderer().received).toEqual([event("worktree-tick")]);
  });

  it("refuses a reloaded view a port while the host is down, tells it again, and gives it one when back", async () => {
    const h = await setup();
    await h.connect();
    h.workspace().close();
    h.bridge.setHostState("fatal");
    await waitFor(() => h.fatals() === 1);

    // The view reloads: its new document asks for a port.
    h.redeliver();
    expect(h.fatals()).toBe(2);
    const refused = h.renderer();
    refused.post({ id: "lost", action: "refresh" });

    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => h.renderer() !== refused);
    await snapshotRoundTrip(h);
    expect(h.workspace().received.map((m) => m.id)).toEqual(["snap"]);
  });

  it("leaves a view cached during the outage to take its port when it is shown", async () => {
    const h = await setup();
    await h.connect();
    const t = tap(h);
    h.workspace().close();
    h.bridge.setHostState("recovering");
    await waitFor(() => h.closedViews() === 1);
    const lost = h.renderer();
    h.setCached(true);

    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => t.shellFrames.length === 2);
    expect(h.renderer()).toBe(lost);

    h.setCached(false);
    h.redeliver();
    await snapshotRoundTrip(h);
  });

  it("still tells the Shell of a restart whose down notice the full link refused", async () => {
    const h = await setup();
    await h.connect(
      {},
      {
        laneLimits: {
          ...DEFAULT_LANE_LIMITS,
          [Lane.INTERACTIVE]: { ...DEFAULT_LANE_LIMITS[Lane.INTERACTIVE], maxFrames: 1 },
        },
      }
    );
    const t = tap(h);
    const firstRenderer = h.renderer();

    // Another endpoint's frame fills the lane, so the down notice is refused.
    expect(
      h.hostSession().post({
        lane: Lane.INTERACTIVE,
        kind: InteractiveKind.WORKTREE_PORT,
        body: { endpointId: "ep-other", message: event("filler") },
      })
    ).not.toBe("refused");
    h.workspace().close();
    h.bridge.setHostState("recovering");
    h.restartWorkspace();
    h.bridge.setHostState("ready");

    await waitFor(() => h.renderer() !== firstRenderer);
    expect(t.shellFrames.filter((m) => (m as { type?: unknown }).type === "host-state")).toEqual([
      { type: "host-state", state: "recovering" },
      { type: "host-state", state: "ready" },
    ]);
    await snapshotRoundTrip(h);
  });

  const oneFrameLane = {
    laneLimits: {
      ...DEFAULT_LANE_LIMITS,
      [Lane.INTERACTIVE]: { ...DEFAULT_LANE_LIMITS[Lane.INTERACTIVE], maxFrames: 1 },
    },
  };
  const fillLane = (h: Awaited<ReturnType<typeof setup>>) =>
    expect(
      h.hostSession().post({
        lane: Lane.INTERACTIVE,
        kind: InteractiveKind.WORKTREE_PORT,
        body: { endpointId: "ep-other", message: event("filler") },
      })
    ).not.toBe("refused");
  const hostStates = (frames: unknown[]) =>
    frames.filter((m) => (m as { type?: unknown }).type === "host-state");

  it("still sends the recovery when the give-up the Shell never heard was refused after a restart notice", async () => {
    const h = await setup();
    await h.connect({}, oneFrameLane);
    const t = tap(h);
    const firstRenderer = h.renderer();
    h.workspace().close();
    h.bridge.setHostState("recovering");
    await waitFor(() => hostStates(t.shellFrames).length === 1);

    fillLane(h);
    h.bridge.setHostState("fatal");
    h.restartWorkspace();
    h.bridge.setHostState("ready");

    await waitFor(() => h.renderer() !== firstRenderer);
    expect(hostStates(t.shellFrames)).toEqual([
      { type: "host-state", state: "recovering" },
      { type: "host-state", state: "ready" },
    ]);
    await snapshotRoundTrip(h);
  });

  it("holds a recovery the link refused for the old project once the endpoint moves to another", async () => {
    const h = await setup();
    await h.connect({}, oneFrameLane);
    const t = tap(h);
    let drained = false;
    h.clientSession().on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, (body) => {
      if (body.endpointId === "ep-other") drained = true;
    });
    h.bridge.setHostState("fatal");
    await waitFor(() => hostStates(t.shellFrames).length === 1);

    fillLane(h);
    h.bridge.setHostState("ready");
    h.bridge.setProject("project-b");
    await waitFor(() => drained);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hostStates(t.shellFrames)).toEqual([{ type: "host-state", state: "fatal" }]);

    // The new project's endpoint connected: now the Shell hears it.
    h.bridge.setHostState("ready");
    await waitFor(() => hostStates(t.shellFrames).length === 2);
  });

  it("takes the port the host asks it to post after reloading the view's project", async () => {
    const h = await setup();
    await h.connect();
    h.workspace().close();
    h.bridge.setHostState("fatal");
    await waitFor(() => h.fatals() === 1);
    h.redeliver();
    expect(h.fatals()).toBe(2);

    // A Retry reloaded the project on the host and asks for a fresh port.
    h.restartWorkspace();
    h.relay.hostRecovered();
    h.redeliver();
    await snapshotRoundTrip(h);
    expect(h.fatals()).toBe(2);
  });

  it("refreshes a port a stale redeliver posted during the give-up once the host is back", async () => {
    const h = await setup();
    await h.connect();
    h.workspace().close();
    h.bridge.setHostState("fatal");
    await waitFor(() => h.fatals() === 1);

    // A re-spawn's redeliver, queued before the give-up, lands after it.
    h.relay.hostRecovered();
    h.redeliver();
    const stale = h.renderer();

    h.restartWorkspace();
    h.bridge.setHostState("ready");
    await waitFor(() => h.renderer() !== stale);
    await snapshotRoundTrip(h);
  });
});
