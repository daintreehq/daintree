import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVisualOutputRouter, type VisualOutputRouter } from "../visualOutputRouter.js";
import { IpcQueueManager } from "../ipcQueue.js";
import { PtyPauseCoordinator } from "../PtyPauseCoordinator.js";
import { createConnectionHandlers } from "../handlers/connection.js";
import { createTerminalQueryHandlers } from "../handlers/terminalQueries.js";
import type { HandlerMap, HostContext, RendererConnection } from "../handlers/types.js";
import { HIDDEN_VIEW_SKIP_REASON, type PtyHostEvent } from "../../../shared/types/pty-host.js";
import {
  IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES,
  IPC_MAX_PAUSE_MS,
  IPC_TOTAL_QUEUE_HIGH_WATERMARK_BYTES,
} from "../../services/pty/types.js";

// A full-width TUI redraw row: box-drawing characters are 3 bytes in UTF-8.
const REDRAW = "─".repeat(1365) + "\r\n";
const REDRAW_BYTES = Buffer.byteLength(REDRAW, "utf8");
const TICK_MS = 20;

type Terminal = {
  id: string;
  projectId: string;
  contentEpoch: number;
  lastInputTime: number;
  analysisEnabled: boolean;
  launchAgentId?: string;
};

interface Harness {
  router: VisualOutputRouter;
  rendererConnections: Map<number, RendererConnection>;
  ipcQueue: IpcQueueManager;
  connection: HandlerMap;
  queries: HandlerMap;
  events: PtyHostEvent[];
  coordinators: Map<string, PtyPauseCoordinator>;
  rawPauses: Map<string, number>;
  batcherWrite: ReturnType<typeof vi.fn>;
  windowProjectMap: Map<number, string | null>;
  fallbackEligibleProjects: Set<string>;
  frozenViewProjects: Set<string>;
  cachedViewProjects: Set<string>;
  ipcDataMirrorTerminals: Set<string>;
  terminals: Map<string, Terminal>;
}

interface HarnessOptions {
  /** False runs the rollback: only a frozen audience skips plain output. */
  skipPlainCachedViewCopies?: boolean;
  /**
   * False runs the agents' rollback: their copies stay on the hidden budget
   * (#18369). The plain rollback implies it, as in the host.
   */
  skipAgentCachedViewCopies?: boolean;
}

function createHarness(
  terminalIds: string[],
  projectId: string,
  extra: string[] = [],
  {
    skipPlainCachedViewCopies = true,
    skipAgentCachedViewCopies = skipPlainCachedViewCopies,
  }: HarnessOptions = {}
): Harness {
  // `extra` terminals belong to proj-b, the project the window usually shows.
  const terminals = new Map<string, Terminal>(
    [...terminalIds.map((id) => [id, projectId]), ...extra.map((id) => [id, "proj-b"])].map(
      ([id, pid]) => [
        id!,
        { id: id!, projectId: pid!, contentEpoch: 0, lastInputTime: 0, analysisEnabled: false },
      ]
    )
  );
  terminalIds = [...terminalIds, ...extra];
  const events: PtyHostEvent[] = [];
  const sendEvent = (event: PtyHostEvent) => events.push(event);
  const rawPauses = new Map<string, number>();
  const coordinators = new Map<string, PtyPauseCoordinator>();
  for (const id of terminalIds) {
    rawPauses.set(id, 0);
    coordinators.set(
      id,
      new PtyPauseCoordinator({
        pause: () => rawPauses.set(id, rawPauses.get(id)! + 1),
        resume: () => {},
      })
    );
  }
  const getPauseCoordinator = (id: string) => coordinators.get(id);

  const ipcQueue = new IpcQueueManager({
    getTerminal: () => undefined,
    getPauseCoordinator,
    sendEvent,
    metricsEnabled: () => false,
    emitTerminalStatus: vi.fn(),
    emitReliabilityMetric: vi.fn(),
  });

  // One window. Its port belongs to whichever view is on screen, and its
  // batcher always has room — the cached project never reaches it anyway.
  const batcherWrite = vi.fn(() => true);
  const rendererConnections = new Map<number, RendererConnection>([
    [
      1,
      {
        port: { postMessage: vi.fn() },
        batcher: { write: batcherWrite },
        holderWebContentsId: 101,
      } as unknown as RendererConnection,
    ],
  ]);
  const windowProjectMap = new Map<number, string | null>();
  const fallbackEligibleProjects = new Set<string>();
  const frozenViewProjects = new Set<string>();
  const cachedViewProjects = new Set<string>();
  const ipcDataMirrorTerminals = new Set<string>();

  const ptyManager = {
    getTerminal: (id: string) => terminals.get(id),
    getTerminalsForProject: (pid: string) =>
      [...terminals.values()].filter((t) => t.projectId === pid).map((t) => t.id),
    getSerializedStateAsync: vi.fn(async () => "snapshot"),
  };

  const router = createVisualOutputRouter({
    getTerminal: ptyManager.getTerminal as never,
    backpressureManager: { isSuspended: () => false } as never,
    ipcQueueManager: ipcQueue,
    rendererConnections,
    terminalWorkerConnections: new Map(),
    windowProjectMap,
    fallbackEligibleProjects,
    frozenViewProjects,
    cachedViewProjects,
    skipPlainCachedViewCopies,
    skipAgentCachedViewCopies,
    ipcDataMirrorTerminals,
    packetFramer: {} as never,
    getVisualBuffers: () => [],
    getVisualSignalView: () => null,
    getAnalysisBuffer: () => null,
    getPauseCoordinator,
    getOrCreatePauseCoordinator: getPauseCoordinator,
    recordDrop: vi.fn(),
    emitReliabilityMetric: vi.fn(),
    sendEvent,
    metricsEnabled: () => false,
    mayDriveFrom: () => true,
    grantReplies: vi.fn(),
    withdrawReplies: vi.fn(),
  });

  const ctx = {
    ptyManager,
    ipcQueueManager: ipcQueue,
    rendererConnections,
    terminalWorkerConnections: new Map(),
    windowProjectMap,
    fallbackEligibleProjects,
    frozenViewProjects,
    cachedViewProjects,
    windowFocusedTerminalMap: new Map(),
    disconnectWindow: vi.fn(),
    disconnectTerminalWorkerPort: vi.fn(),
    recomputeActivityTiers: vi.fn(),
    createPortQueueManager: vi.fn(),
    createTerminalWorkerPortQueueManager: vi.fn(),
    sendEvent,
    ptyPool: null,
    initialPoolWarmDeferred: false,
  } as unknown as HostContext;

  return {
    router,
    rendererConnections,
    ipcQueue,
    connection: createConnectionHandlers(ctx),
    queries: createTerminalQueryHandlers(ctx),
    events,
    coordinators,
    rawPauses,
    batcherWrite,
    windowProjectMap,
    fallbackEligibleProjects,
    frozenViewProjects,
    cachedViewProjects,
    ipcDataMirrorTerminals,
    terminals,
  };
}

const PROJECTS = ["proj-a", "proj-b"];

const AGENT_DELIVERY = { skipAgentCachedViewCopies: false };

function launchAgents(h: Harness, ids: string[]): void {
  for (const id of ids) h.terminals.get(id)!.launchAgentId = "claude";
}

/**
 * Show `projectId` in the window as Main does: reactivate its view (which
 * leaves Main's cached set), tell the host, then hand the port to its view,
 * which leaves every other project's cached view portless. Every project has
 * one view per window it was ever shown in, cached unless shown.
 */
function show(h: Harness, projectId: string, windowId = 1): void {
  const shown = new Set([...h.windowProjectMap].filter(([w]) => w !== windowId).map(([, p]) => p));
  shown.add(projectId);
  setCached(
    h,
    PROJECTS.filter((pid) => !shown.has(pid))
  );
  h.connection["project-switch"]!({ type: "project-switch", windowId, projectId } as never);
  h.fallbackEligibleProjects.clear();
  for (const pid of PROJECTS) if (pid !== projectId) h.fallbackEligibleProjects.add(pid);
}

/** A view restores `id` from a host snapshot, which has everything skipped so far. */
function restore(h: Harness, id: string): void {
  h.queries["get-serialized-state"]!({
    type: "get-serialized-state",
    id,
    requestId: `restore-${id}`,
    forView: true,
  } as never);
}

function setCached(h: Harness, projectIds: string[]): void {
  h.connection["set-cached-view-projects"]!({
    type: "set-cached-view-projects",
    projectIds,
  } as never);
}

/**
 * Every terminal redraws once per tick unless its PTY reads are paused — a
 * paused agent blocks on its own writes, exactly as a real one does.
 * Returns how many redraws each terminal got out.
 */
function runAgents(h: Harness, ids: string[], durationMs: number): Map<string, number> {
  const written = new Map(ids.map((id) => [id, 0]));
  for (let t = 0; t < durationMs; t += TICK_MS) {
    for (const id of ids) {
      if (h.coordinators.get(id)!.isReadPaused) continue;
      h.router.routeOutput(id, REDRAW, undefined);
      written.set(id, written.get(id)! + 1);
    }
    vi.advanceTimersByTime(TICK_MS);
  }
  return written;
}

function statusEvents(h: Harness) {
  return h.events.filter(
    (e): e is Extract<PtyHostEvent, { type: "terminal-status" }> => e.type === "terminal-status"
  );
}

function ipcDataFor(h: Harness, id: string) {
  return h.events.filter((e) => e.type === "data" && e.id === id);
}

describe("visual routing for a project no window shows (#16497)", () => {
  const AGENTS = ["a1", "a2", "a3", "a4", "a5", "a6"];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps busy agents running behind a cached view that never acks, then starts the next hidden stretch from an empty queue", () => {
    const h = createHarness(AGENTS, "proj-a", [], AGENT_DELIVERY);
    launchAgents(h, AGENTS);
    h.ipcDataMirrorTerminals.add("a1");
    show(h, "proj-b");

    // Several pause windows' worth of sustained TUI output with no acks at all
    // (a frozen or heavily throttled cached view).
    const durationMs = IPC_MAX_PAUSE_MS * 4;
    const written = runAgents(h, AGENTS, durationMs);

    for (const id of AGENTS) {
      // Never held: every tick's redraw left the PTY.
      expect(h.rawPauses.get(id)).toBe(0);
      expect(written.get(id)).toBe(durationMs / TICK_MS);
      // The cached view was fed until its budget filled, and no further, all
      // of it outside the primary ledger.
      expect(h.ipcQueue.getHiddenQueuedBytes(id)).toBeLessThanOrEqual(
        IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES
      );
      expect(h.ipcQueue.getQueuedBytes(id)).toBe(0);
      expect(ipcDataFor(h, id).length).toBe(
        Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
      );
    }
    expect(h.batcherWrite).not.toHaveBeenCalled();

    // One repaint notice per terminal for the whole stretch, and no
    // discontinuity marker anywhere.
    const statuses = statusEvents(h);
    expect(statuses.filter((e) => e.status === "data-loss" && !e.reason)).toHaveLength(0);
    const notices = statuses.filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON);
    expect(notices.map((e) => e.id).sort()).toEqual([...AGENTS].sort());

    // Main-side monitors still see every skipped redraw.
    const mirrored = h.events.filter((e) => e.type === "data-mirror" && e.id === "a1");
    expect(mirrored.length + ipcDataFor(h, "a1").length).toBe(durationMs / TICK_MS);

    // Back on screen: the ledger holds nothing, and output rides the port.
    show(h, "proj-a");
    for (const id of AGENTS) expect(h.ipcQueue.getHiddenQueuedBytes(id)).toBe(0);
    expect(h.ipcQueue.getQueueSnapshot().totalPendingBytes).toBe(0);
    h.events.length = 0;
    runAgents(h, AGENTS, 200);
    expect(h.batcherWrite).toHaveBeenCalled();
    expect(h.events.filter((e) => e.type === "data")).toHaveLength(0);

    // Away again: the cached view is fed from an empty budget, and the next
    // overflow is reported afresh.
    show(h, "proj-b");
    h.events.length = 0;
    runAgents(h, AGENTS, durationMs);
    for (const id of AGENTS) {
      expect(h.rawPauses.get(id)).toBe(0);
      expect(ipcDataFor(h, id).length).toBe(
        Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
      );
    }
    expect(statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON)).toHaveLength(
      AGENTS.length
    );
  });

  it("reports a skip after a view restores from a snapshot again, and only then (#18367)", () => {
    const h = createHarness(["a1"], "proj-a");
    launchAgents(h, ["a1"]);
    show(h, "proj-b");
    runAgents(h, ["a1"], IPC_MAX_PAUSE_MS);
    const notices = () => statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON);
    expect(notices()).toHaveLength(1);

    // A read for anything but a view (an assistant, Canopy) repaints nothing.
    h.queries["get-serialized-state"]!({
      type: "get-serialized-state",
      id: "a1",
      requestId: "r0",
    } as never);
    runAgents(h, ["a1"], 200);
    expect(notices()).toHaveLength(1);

    // The view repaints from a snapshot while the host still has its project
    // hidden (Main reactivates the view before it tells the host).
    h.queries["get-serialized-state"]!({
      type: "get-serialized-state",
      id: "a1",
      requestId: "r1",
      forView: true,
    } as never);
    runAgents(h, ["a1"], 200);
    expect(notices()).toHaveLength(2);
  });

  it("still holds the PTY once the shown project's own copy hits a ledger that filled without a pause", () => {
    const h = createHarness(["a1"], "proj-a");
    show(h, "proj-a");
    // A second window holds a cached, portless view of proj-a, so the IPC copy
    // stays open beside the port: supplementary copies charge without pausing.
    h.fallbackEligibleProjects.add("proj-a");
    runAgents(h, ["a1"], 2 * 60 * 1000);
    expect(h.ipcQueue.isAtCapacity("a1", REDRAW_BYTES)).toBe(true);
    expect(h.rawPauses.get("a1")).toBe(0);

    // Now the port is saturated, so the IPC copy is the only delivery and the
    // full ledger rejects it. The pause it arms is what lets the safety timer
    // clear the stranded debt.
    h.batcherWrite.mockReturnValue(false);
    h.router.routeOutput("a1", REDRAW, undefined);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(true);

    vi.advanceTimersByTime(IPC_MAX_PAUSE_MS);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(false);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
  });

  it("keeps hidden debt out of the aggregate gate that paces the project on screen", () => {
    const hidden = Array.from({ length: 24 }, (_, i) => `h${i}`);
    const h = createHarness(hidden, "proj-a", ["s1"], AGENT_DELIVERY);
    launchAgents(h, hidden);
    show(h, "proj-b");
    // Frozen cached panes fill their budgets: together far past the aggregate
    // high watermark, were they counted toward it.
    const chunksToFill = Math.ceil(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES) + 1;
    for (let i = 0; i < chunksToFill; i++) {
      for (const id of hidden) h.router.routeOutput(id, REDRAW, undefined);
    }
    const hiddenDebt = hidden.reduce((sum, id) => sum + h.ipcQueue.getHiddenQueuedBytes(id), 0);
    expect(hiddenDebt).toBeGreaterThan(IPC_TOTAL_QUEUE_HIGH_WATERMARK_BYTES);

    // The shown terminal's port is saturated, so its copy goes over IPC as the
    // only delivery and is paced by the IPC ledger.
    h.batcherWrite.mockReturnValue(false);
    h.router.routeOutput("s1", REDRAW, undefined);

    expect(h.ipcQueue.getQueuedBytes("s1")).toBe(REDRAW_BYTES);
    expect(h.coordinators.get("s1")!.isReadPaused).toBe(false);
  });

  it("keeps a hidden project hidden when the last port fails", () => {
    const h = createHarness(["a1"], "proj-a");
    show(h, "proj-b");
    h.rendererConnections.clear();

    const durationMs = IPC_MAX_PAUSE_MS * 2;
    const written = runAgents(h, ["a1"], durationMs);

    expect(h.rawPauses.get("a1")).toBe(0);
    expect(written.get("a1")).toBe(durationMs / TICK_MS);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
    expect(statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON)).toHaveLength(1);
  });

  it("never hands an agent CLI sign-in's output to a window's port (#18196)", () => {
    const h = createHarness(["daintree-sign-in-1", "t-plain"], "proj-a");
    // A window showing no project takes every terminal's output.
    h.windowProjectMap.set(1, null);
    h.router.routeOutput("t-plain", "hello", undefined);
    h.router.routeOutput("daintree-sign-in-1", "code ABCD-1234", undefined);
    const written = (h.batcherWrite.mock.calls as unknown[][]).map((call) => call[0]);
    expect(written).toContain("t-plain");
    expect(written).not.toContain("daintree-sign-in-1");
  });

  it("keeps the fallback primary at startup, before any project is routed", () => {
    const h = createHarness(["a1"], "proj-a");
    h.rendererConnections.clear();

    runAgents(h, ["a1"], IPC_MAX_PAUSE_MS * 1.5);

    expect(h.ipcQueue.getHiddenQueuedBytes("a1")).toBe(0);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(true);
  });

  it("treats a project shown in a window whose port failed as on screen", () => {
    const h = createHarness(["a1"], "proj-a");
    // Window 1 shows proj-a but its port is gone; window 2 shows proj-b.
    const conn = h.rendererConnections.get(1)!;
    h.rendererConnections.delete(1);
    h.rendererConnections.set(2, conn);
    show(h, "proj-a", 1);
    show(h, "proj-b", 2);
    h.fallbackEligibleProjects.add("proj-a");

    // Long enough to pass the high watermark, not long enough for the timer.
    const durationMs = IPC_MAX_PAUSE_MS * 1.5;
    const written = runAgents(h, ["a1"], durationMs);

    // The view on screen is a primary IPC consumer: its ledger paces the PTY.
    expect(h.ipcQueue.getHiddenQueuedBytes("a1")).toBe(0);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(true);
    expect(written.get("a1")).toBeLessThan(durationMs / TICK_MS);
    expect(statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON)).toHaveLength(0);
  });

  it("clears a project's IPC debt only when it comes back from being shown nowhere", () => {
    const h = createHarness(["a1"], "proj-a");
    show(h, "proj-a", 1);
    show(h, "proj-b", 2);
    h.ipcQueue.addBytes("a1", 4096);

    // Already on screen in window 1: a second window showing it changes nothing.
    show(h, "proj-a", 2);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(4096);

    show(h, "proj-b", 1);
    show(h, "proj-b", 2);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(4096);

    show(h, "proj-a", 1);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
  });

  it("leaves a paused terminal's debt to its safety timer when its project comes back", () => {
    const h = createHarness(["a1"], "proj-a");
    show(h, "proj-a");
    h.batcherWrite.mockReturnValue(false);
    // Primary IPC with no acks: the ledger pauses the PTY.
    runAgents(h, ["a1"], IPC_MAX_PAUSE_MS * 1.5);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(true);
    const debt = h.ipcQueue.getQueuedBytes("a1");

    show(h, "proj-b");
    show(h, "proj-a");
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(debt);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(true);

    vi.advanceTimersByTime(IPC_MAX_PAUSE_MS);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
    expect(h.coordinators.get("a1")!.isReadPaused).toBe(false);
  });
});

// The rollback's path: with plain copies skipped for every cached view, the
// frozen set adds nothing for plain terminals.
describe("visual routing for a project whose every view is frozen (#17038)", () => {
  const rollback = { skipPlainCachedViewCopies: false };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function freeze(h: Harness, projectIds: string[]): void {
    h.connection["set-frozen-view-projects"]!({
      type: "set-frozen-view-projects",
      projectIds,
    } as never);
  }

  const notices = (h: Harness) =>
    statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON);

  it("copies nothing of a plain terminal's output, with one repaint notice for the stretch", () => {
    const h = createHarness(["t1"], "proj-a", [], rollback);
    h.ipcDataMirrorTerminals.add("t1");
    show(h, "proj-b");
    freeze(h, ["proj-a"]);

    const written = runAgents(h, ["t1"], 1000);

    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    expect(h.ipcQueue.getHiddenQueuedBytes("t1")).toBe(0);
    expect(h.rawPauses.get("t1")).toBe(0);
    expect(notices(h).map((e) => e.id)).toEqual(["t1"]);
    // Main-side monitors still see every chunk.
    expect(h.events.filter((e) => e.type === "data-mirror")).toHaveLength(written.get("t1")!);
  });

  it("keeps an agent terminal's copies on the hidden budget", () => {
    const h = createHarness(["a1"], "proj-a", [], rollback);
    h.terminals.get("a1")!.launchAgentId = "claude";
    show(h, "proj-b");
    freeze(h, ["proj-a"]);

    h.router.routeOutput("a1", REDRAW, undefined);
    expect(ipcDataFor(h, "a1")).toHaveLength(1);
    expect(h.ipcQueue.getHiddenQueuedBytes("a1")).toBe(REDRAW_BYTES);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
    expect(notices(h)).toHaveLength(0);

    // Sustained output fills the hidden budget and no further, never holding the agent.
    runAgents(h, ["a1"], IPC_MAX_PAUSE_MS * 2);
    expect(ipcDataFor(h, "a1")).toHaveLength(
      Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
    );
    expect(h.rawPauses.get("a1")).toBe(0);
    expect(notices(h)).toHaveLength(1);
  });

  it("copies again once the project's views thaw and one repaints, not before (#18367)", () => {
    const h = createHarness(["t1"], "proj-a", [], rollback);
    show(h, "proj-b");
    freeze(h, ["proj-a"]);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);

    // Thawed views missed what was skipped, so they get nothing mid-stream.
    freeze(h, []);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);

    h.queries["get-serialized-state"]!({
      type: "get-serialized-state",
      id: "t1",
      requestId: "r1",
      forView: true,
    } as never);
    h.router.routeOutput("t1", REDRAW, undefined);

    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    expect(notices(h)).toHaveLength(1);
  });

  it("leaves a project on screen to its port whatever the set says", () => {
    const h = createHarness(["t1"], "proj-a", [], rollback);
    show(h, "proj-a");
    freeze(h, ["proj-a"]);

    h.router.routeOutput("t1", REDRAW, undefined);

    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(notices(h)).toHaveLength(0);
  });

  it("keeps the current set when a payload is not a list of project ids", () => {
    const h = createHarness(["t1"], "proj-a", [], rollback);
    show(h, "proj-b");
    freeze(h, ["proj-a"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    freeze(h, ["proj-a", 7] as never);
    warn.mockRestore();

    expect([...h.frozenViewProjects]).toEqual(["proj-a"]);
  });
});

describe("visual routing for a plain terminal in a cached view that isn't frozen (#18365)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const notices = (h: Harness) =>
    statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON);

  it("copies nothing of its output, with one repaint notice for the stretch", () => {
    const h = createHarness(["t1"], "proj-a");
    h.ipcDataMirrorTerminals.add("t1");
    show(h, "proj-b");

    const written = runAgents(h, ["t1"], 1000);

    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    expect(h.ipcQueue.getHiddenQueuedBytes("t1")).toBe(0);
    expect(h.rawPauses.get("t1")).toBe(0);
    expect(h.batcherWrite).not.toHaveBeenCalled();
    expect(notices(h).map((e) => e.id)).toEqual(["t1"]);
    // Main-side monitors still see every chunk.
    expect(h.events.filter((e) => e.type === "data-mirror")).toHaveLength(written.get("t1")!);
  });

  it("feeds the cached view up to its budget again under the rollback", () => {
    const h = createHarness(["t1"], "proj-a", [], { skipPlainCachedViewCopies: false });
    show(h, "proj-b");

    runAgents(h, ["t1"], IPC_MAX_PAUSE_MS * 2);

    expect(ipcDataFor(h, "t1")).toHaveLength(
      Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
    );
    expect(h.rawPauses.get("t1")).toBe(0);
    expect(notices(h)).toHaveLength(1);
  });

  it("leaves the queries to the host whether a cached view's copy is skipped or sent (#18367)", () => {
    const skip = createHarness(["t1"], "proj-a");
    show(skip, "proj-b");
    expect(skip.router.routeOutput("t1", REDRAW, 4)).toBe(false);
    expect(ipcDataFor(skip, "t1")).toHaveLength(0);

    const rollbackDelivery = createHarness(["t1"], "proj-a", [], {
      skipPlainCachedViewCopies: false,
    });
    show(rollbackDelivery, "proj-b");
    expect(rollbackDelivery.router.routeOutput("t1", REDRAW, 4)).toBe(false);
    // The copy carries no grant its views could settle; they answer only what the host can't.
    expect(ipcDataFor(rollbackDelivery, "t1")).toEqual([
      expect.objectContaining({ streamEnd: 4, hostAnswers: true }),
    ]);
  });

  it("keeps an agent's copies on the hidden budget under the agents' rollback, and skips again once the agent is gone", () => {
    const h = createHarness(["t1"], "proj-a", [], AGENT_DELIVERY);
    show(h, "proj-b");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);

    // An agent started in the shell. Its views missed the plain output, so
    // they stay unfed until one restores from a snapshot (#18367); from then
    // on its copies are back on the budget.
    h.terminals.get("t1")!.launchAgentId = "claude";
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    restore(h, "t1");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    expect(h.ipcQueue.getHiddenQueuedBytes("t1")).toBe(REDRAW_BYTES);

    h.terminals.get("t1")!.launchAgentId = undefined;
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    // A new run of skips since the restore, so the views are told again.
    expect(notices(h)).toHaveLength(2);
  });

  it("skips the copy beside a project picker's port, which shows no project", () => {
    for (const skipPlainCachedViewCopies of [true, false]) {
      const h = createHarness(["t1"], "proj-a", [], { skipPlainCachedViewCopies });
      // Window 1 is a project picker, routed every project's bytes on its
      // port; window 2 shows proj-b and caches proj-a without a port.
      h.windowProjectMap.set(1, null);
      h.windowProjectMap.set(2, "proj-b");
      h.fallbackEligibleProjects.add("proj-a");
      setCached(h, ["proj-a"]);

      h.router.routeOutput("t1", REDRAW, undefined);

      expect(h.batcherWrite).toHaveBeenCalledTimes(1);
      expect(ipcDataFor(h, "t1")).toHaveLength(skipPlainCachedViewCopies ? 0 : 1);
      expect(notices(h)).toHaveLength(skipPlainCachedViewCopies ? 1 : 0);
    }
  });

  it("moves primary debt off the aggregate gate when the first hidden chunk is skipped", () => {
    const h = createHarness(["t1"], "proj-a");
    show(h, "proj-a");
    // The port is saturated, so the view on screen takes the copy over IPC.
    h.batcherWrite.mockReturnValue(false);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(h.ipcQueue.getQueuedBytes("t1")).toBe(REDRAW_BYTES);

    show(h, "proj-b");
    h.router.routeOutput("t1", REDRAW, undefined);

    expect(h.ipcQueue.getQueuedBytes("t1")).toBe(0);
    // Its acks still come back from the view that took it.
    expect(h.ipcQueue.getHiddenQueuedBytes("t1")).toBe(REDRAW_BYTES);
    expect(notices(h)).toHaveLength(1);
  });

  it("leaves primary debt where it was under the rollback, as before (#18365)", () => {
    const h = createHarness(["t1"], "proj-a", [], { skipPlainCachedViewCopies: false });
    show(h, "proj-a");
    h.batcherWrite.mockReturnValue(false);
    h.router.routeOutput("t1", REDRAW, undefined);
    show(h, "proj-b");
    h.connection["set-frozen-view-projects"]!({
      type: "set-frozen-view-projects",
      projectIds: ["proj-a"],
    } as never);

    h.router.routeOutput("t1", REDRAW, undefined);

    expect(notices(h)).toHaveLength(1);
    expect(h.ipcQueue.getQueuedBytes("t1")).toBe(REDRAW_BYTES);
    expect(h.ipcQueue.getHiddenQueuedBytes("t1")).toBe(0);
  });

  it("skips for a shard with no window left once Main says the project is all cached", () => {
    // The shard's last window moved to a project on another shard.
    const h = createHarness(["t1"], "proj-a");
    h.rendererConnections.clear();
    h.windowProjectMap.clear();
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);

    setCached(h, ["proj-a"]);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    expect(notices(h)).toHaveLength(1);

    // Main withdrew the project before the returning window is mapped here:
    // the view missed a copy, so it gets nothing until it repaints.
    setCached(h, []);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    restore(h, "t1");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(2);
  });

  it("keeps a windowless shard on today's delivery under the rollback", () => {
    const h = createHarness(["t1"], "proj-a", [], { skipPlainCachedViewCopies: false });
    h.rendererConnections.clear();
    h.windowProjectMap.clear();
    setCached(h, ["proj-a"]);
    h.router.routeOutput("t1", REDRAW, undefined);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(2);
    expect(notices(h)).toHaveLength(0);
    expect(h.ipcQueue.getQueuedBytes("t1")).toBe(2 * REDRAW_BYTES);
  });

  it("remembers a skip through the project being shown and a view restoring, until exit", () => {
    const h = createHarness(["t1"], "proj-a");
    show(h, "proj-b");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(h.ipcQueue.hasSkippedHidden("t1")).toBe(true);

    // Showing clears the notice latch, but the panes repaint one at a time,
    // and a snapshot read can still be in flight at exit.
    show(h, "proj-a");
    expect(h.ipcQueue.isSkippingHidden("t1")).toBe(false);
    restore(h, "t1");
    expect(h.ipcQueue.hasSkippedHidden("t1")).toBe(true);

    h.ipcQueue.forgetRepaint("t1");
    expect(h.ipcQueue.hasSkippedHidden("t1")).toBe(false);
  });

  it("feeds nothing beside a picker's port until a view restores, once a copy was skipped", () => {
    const h = createHarness(["t1"], "proj-a");
    h.windowProjectMap.set(1, null);
    h.windowProjectMap.set(2, "proj-b");
    h.fallbackEligibleProjects.add("proj-a");
    setCached(h, ["proj-a"]);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(notices(h)).toHaveLength(1);

    // Main reactivated the view, but it has not repainted yet: a copy now
    // would land on a parser that missed the skipped bytes.
    setCached(h, []);
    expect(h.router.routeOutput("t1", REDRAW, 8)).toBe(false);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);

    restore(h, "t1");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    expect(notices(h)).toHaveLength(1);
  });

  it("keeps a project shown in any window, or a startup with no project routed, on today's delivery", () => {
    const shown = createHarness(["t1"], "proj-a");
    show(shown, "proj-a", 1);
    show(shown, "proj-b", 2);
    shown.router.routeOutput("t1", REDRAW, undefined);
    expect(shown.batcherWrite).toHaveBeenCalledTimes(1);
    expect(notices(shown)).toHaveLength(0);

    const startup = createHarness(["t1"], "proj-a");
    startup.rendererConnections.clear();
    startup.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(startup, "t1")).toHaveLength(1);
    expect(notices(startup)).toHaveLength(0);
  });

  it("feeds a view Main has reactivated before the host hears of the switch", () => {
    const h = createHarness(["t1"], "proj-a");
    show(h, "proj-b");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(notices(h)).toHaveLength(1);

    // Main reactivated proj-a's view: it is no longer cached, though the
    // project switch that moves the window's port has not reached the host.
    // The view repaints from a snapshot for the skip it was told of, and is
    // fed from there instead of being told of another.
    setCached(h, []);
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    restore(h, "t1");
    h.router.routeOutput("t1", REDRAW, undefined);

    expect(ipcDataFor(h, "t1")).toHaveLength(1);
    expect(h.rawPauses.get("t1")).toBe(0);
    expect(notices(h)).toHaveLength(1);
  });

  it("keeps the current cached set when a payload is not a list of project ids", () => {
    const h = createHarness(["t1"], "proj-a");
    show(h, "proj-b");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setCached(h, [7] as never);
    warn.mockRestore();

    expect([...h.cachedViewProjects]).toEqual(["proj-a"]);
  });

  it("feeds the view again from the port once its project is shown", () => {
    const h = createHarness(["t1"], "proj-a");
    show(h, "proj-b");
    runAgents(h, ["t1"], 200);
    expect(h.batcherWrite).not.toHaveBeenCalled();

    show(h, "proj-a");
    h.router.routeOutput("t1", REDRAW, undefined);

    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
  });
});

describe("visual routing for an agent terminal in a cached view (#18369)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const notices = (h: Harness) =>
    statusEvents(h).filter((e) => e.reason === HIDDEN_VIEW_SKIP_REASON);

  it("copies nothing of a busy agent's output, never holds it, and owes one repaint", () => {
    const h = createHarness(["a1"], "proj-a");
    launchAgents(h, ["a1"]);
    h.ipcDataMirrorTerminals.add("a1");
    show(h, "proj-b");

    const durationMs = IPC_MAX_PAUSE_MS * 4;
    const written = runAgents(h, ["a1"], durationMs);

    expect(written.get("a1")).toBe(durationMs / TICK_MS);
    expect(h.rawPauses.get("a1")).toBe(0);
    expect(ipcDataFor(h, "a1")).toHaveLength(0);
    expect(h.ipcQueue.getHiddenQueuedBytes("a1")).toBe(0);
    expect(h.ipcQueue.getQueuedBytes("a1")).toBe(0);
    expect(h.batcherWrite).not.toHaveBeenCalled();
    expect(notices(h).map((e) => e.id)).toEqual(["a1"]);
    expect(h.ipcQueue.hasSkippedHidden("a1")).toBe(true);
    // Main-side monitors still see every chunk.
    expect(h.events.filter((e) => e.type === "data-mirror")).toHaveLength(written.get("a1")!);
  });

  it("feeds the cached view up to its budget under either rollback", () => {
    for (const rollback of [AGENT_DELIVERY, { skipPlainCachedViewCopies: false }]) {
      const h = createHarness(["a1"], "proj-a", [], rollback);
      launchAgents(h, ["a1"]);
      show(h, "proj-b");

      runAgents(h, ["a1"], IPC_MAX_PAUSE_MS * 2);

      expect(ipcDataFor(h, "a1")).toHaveLength(
        Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
      );
      expect(h.rawPauses.get("a1")).toBe(0);
      expect(notices(h)).toHaveLength(1);
    }
  });

  it("feeds an agent whose views drop display modes the mirror keeps, by launch or detection", () => {
    for (const agent of [
      { launchAgentId: "codex" },
      { launchAgentId: "claude", detectedAgentId: "qwen" },
    ] as const) {
      const h = createHarness(["a1"], "proj-a");
      Object.assign(h.terminals.get("a1")!, agent);
      show(h, "proj-b");

      runAgents(h, ["a1"], IPC_MAX_PAUSE_MS * 2);

      expect(ipcDataFor(h, "a1")).toHaveLength(
        Math.floor(IPC_HIDDEN_VIEW_MAX_QUEUE_BYTES / REDRAW_BYTES)
      );
      expect(h.rawPauses.get("a1")).toBe(0);
    }
  });

  it("keeps feeding a pane that ran such an agent, for whatever runs there after it", () => {
    for (const after of [{ detectedAgentId: "claude" }, { detectedAgentId: undefined }] as const) {
      const h = createHarness(["t1"], "proj-a");
      Object.assign(h.terminals.get("t1")!, { ...after, everBlockedDisplayModes: true });
      show(h, "proj-b");

      h.router.routeOutput("t1", REDRAW, undefined);

      expect(ipcDataFor(h, "t1")).toHaveLength(1);
      expect(notices(h)).toHaveLength(0);
    }
  });

  it("treats an agent detected in a shell as an agent, with no launch behind it", () => {
    for (const [settings, delivered] of [
      [undefined, 0],
      [AGENT_DELIVERY, 1],
    ] as const) {
      const h = createHarness(["t1"], "proj-a", [], settings);
      Object.assign(h.terminals.get("t1")!, { detectedAgentId: "claude", agentState: "working" });
      show(h, "proj-b");

      h.router.routeOutput("t1", REDRAW, undefined);

      expect(ipcDataFor(h, "t1")).toHaveLength(delivered);
    }
  });

  it("leaves a plain terminal skipped under the agents' rollback", () => {
    const h = createHarness(["t1"], "proj-a", [], AGENT_DELIVERY);
    show(h, "proj-b");
    h.router.routeOutput("t1", REDRAW, undefined);
    expect(ipcDataFor(h, "t1")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
  });

  it("keeps an agent in a project shown in any window on today's delivery", () => {
    const h = createHarness(["a1"], "proj-a");
    launchAgents(h, ["a1"]);
    show(h, "proj-a", 1);
    show(h, "proj-b", 2);
    h.router.routeOutput("a1", REDRAW, undefined);
    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(notices(h)).toHaveLength(0);
  });

  it("skips an agent's copy beside a project picker's port", () => {
    const h = createHarness(["a1"], "proj-a");
    launchAgents(h, ["a1"]);
    h.windowProjectMap.set(1, null);
    h.windowProjectMap.set(2, "proj-b");
    h.fallbackEligibleProjects.add("proj-a");
    setCached(h, ["proj-a"]);

    h.router.routeOutput("a1", REDRAW, undefined);

    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(ipcDataFor(h, "a1")).toHaveLength(0);
    expect(notices(h)).toHaveLength(1);
  });

  it("feeds the view from the port once its project is shown, and skips again when hidden", () => {
    const h = createHarness(["a1"], "proj-a");
    launchAgents(h, ["a1"]);
    show(h, "proj-b");
    runAgents(h, ["a1"], 200);
    expect(notices(h)).toHaveLength(1);

    show(h, "proj-a");
    restore(h, "a1");
    h.router.routeOutput("a1", REDRAW, undefined);
    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(ipcDataFor(h, "a1")).toHaveLength(0);

    show(h, "proj-b");
    h.router.routeOutput("a1", REDRAW, undefined);
    expect(h.batcherWrite).toHaveBeenCalledTimes(1);
    expect(ipcDataFor(h, "a1")).toHaveLength(0);
    expect(notices(h)).toHaveLength(2);
  });
});
