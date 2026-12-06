import { describe, expect, it, vi } from "vitest";
import { createVisualOutputRouter } from "../visualOutputRouter.js";
import { IpcQueueManager } from "../ipcQueue.js";
import type { RendererConnection, TerminalWorkerConnection } from "../handlers/types.js";
import type { PtyHostEvent } from "../../../shared/types/pty-host.js";

const OWNER = 7;
const SECOND_OWNER = 8;

interface Options {
  /** The project window 1 shows, if it has a port; omitted, no window port. */
  shown?: string | null;
  /** Window 1 shows the terminal's project but its port failed. */
  portFailed?: boolean;
  /** Whether window 1's batcher takes the chunk. */
  accepts?: boolean;
  /** A second window, holding its own port, shows the terminal's project too. */
  secondWindow?: boolean;
  /** Projects with views that hold no port, as Main reports them. */
  eligible?: string[];
  frozen?: string[];
  /** Projects whose every view is cached, as Main reports them (#18365). */
  cached?: string[];
  /** The rollback: plain terminals' cached views are fed again. */
  plainDelivery?: boolean;
  /** The agents' rollback: their cached views are fed again (#18369). */
  agentDelivery?: boolean;
  clientAway?: boolean;
  workerEngaged?: boolean;
  drivesFromPort?: boolean;
  agent?: boolean;
  terminalId?: string;
}

function setup(options: Options = {}) {
  const terminalId = options.terminalId ?? "t1";
  const terminal = {
    id: terminalId,
    projectId: "proj-a",
    contentEpoch: 0,
    lastInputTime: 0,
    analysisEnabled: false,
    ...(options.agent ? { launchAgentId: "claude" } : {}),
  };
  const events: PtyHostEvent[] = [];
  const sendEvent = (event: PtyHostEvent) => events.push(event);
  const batcherWrite = vi.fn(() => options.accepts ?? true);
  const workerBatcherWrite = vi.fn(() => true);
  const secondBatcherWrite = vi.fn(() => true);
  const grants: Array<[string, number, number, number]> = [];
  const grantReplies = vi.fn((id: string, start: number, end: number, owner: number) => {
    grants.push([id, start, end, owner]);
  });
  const withdrawReplies = vi.fn((id: string, start: number, end: number, owner: number) => {
    const last = grants[grants.length - 1];
    if (last && last[0] === id && last[1] === start && last[2] === end && last[3] === owner) {
      grants.pop();
    }
  });
  const rendererConnections = new Map<number, RendererConnection>();
  const windowProjectMap = new Map<number, string | null>();
  const terminalWorkerConnections = new Map<number, Map<string, TerminalWorkerConnection>>();
  if (options.shown !== undefined) {
    rendererConnections.set(1, {
      port: { postMessage: vi.fn() },
      batcher: { write: batcherWrite },
      holderWebContentsId: 101,
      replyOwner: OWNER,
      ...(options.clientAway ? { clientAway: true } : {}),
    } as unknown as RendererConnection);
    windowProjectMap.set(1, options.shown);
    if (options.secondWindow) {
      rendererConnections.set(2, {
        port: { postMessage: vi.fn() },
        batcher: { write: secondBatcherWrite },
        holderWebContentsId: 102,
        replyOwner: SECOND_OWNER,
      } as unknown as RendererConnection);
      windowProjectMap.set(2, options.shown);
    }
    if (options.workerEngaged) {
      terminalWorkerConnections.set(
        1,
        new Map([
          [
            terminalId,
            {
              engaged: true,
              batcher: { write: workerBatcherWrite },
            } as unknown as TerminalWorkerConnection,
          ],
        ])
      );
    }
  } else if (options.portFailed) {
    // The window keeps its project through a failed port.
    windowProjectMap.set(1, "proj-a");
  } else {
    // A window that shows another project, so this one is shown nowhere.
    windowProjectMap.set(2, "proj-other");
  }
  const ipcQueue = new IpcQueueManager({
    getTerminal: () => undefined,
    getPauseCoordinator: () => undefined,
    sendEvent,
    metricsEnabled: () => false,
    emitTerminalStatus: vi.fn(),
    emitReliabilityMetric: vi.fn(),
  });
  const router = createVisualOutputRouter({
    getTerminal: ((id: string) => (id === terminalId ? terminal : undefined)) as never,
    backpressureManager: { isSuspended: () => false } as never,
    ipcQueueManager: ipcQueue,
    rendererConnections,
    terminalWorkerConnections,
    windowProjectMap,
    fallbackEligibleProjects: new Set(options.eligible ?? []),
    frozenViewProjects: new Set(options.frozen ?? []),
    cachedViewProjects: new Set(options.cached ?? []),
    skipPlainCachedViewCopies: options.plainDelivery !== true,
    skipAgentCachedViewCopies: options.plainDelivery !== true && options.agentDelivery !== true,
    ipcDataMirrorTerminals: new Set(),
    packetFramer: {} as never,
    getVisualBuffers: () => [],
    getVisualSignalView: () => null,
    getAnalysisBuffer: () => null,
    getPauseCoordinator: () => undefined,
    getOrCreatePauseCoordinator: () => undefined,
    recordDrop: vi.fn(),
    emitReliabilityMetric: vi.fn(),
    sendEvent,
    metricsEnabled: () => false,
    mayDriveFrom: () => options.drivesFromPort ?? true,
    grantReplies,
    withdrawReplies,
  });
  let streamEnd = 0;
  const route = (data = "\x1b[6n") => {
    streamEnd += Buffer.byteLength(data);
    return router.routeOutput(terminalId, data, streamEnd);
  };
  const ipcCopies = () => events.filter((event) => event.type === "data").length;
  // Every IPC copy leaves the chunk's queries to the host.
  const hostAnswered = () =>
    events.every((event) => event.type !== "data" || event.hostAnswers === true);
  return {
    route,
    events,
    ipcCopies,
    hostAnswered,
    ipcQueue,
    terminalId,
    rendererConnections,
    windowProjectMap,
    batcherWrite,
    secondBatcherWrite,
    workerBatcherWrite,
    grants,
  };
}

describe("who answers a chunk's queries, as the router hands it out (#18367)", () => {
  it("is the view whose port takes the chunk for the project it shows", () => {
    const { route, batcherWrite, grants, terminalId } = setup({ shown: "proj-a" });
    expect(route()).toBe(true);
    expect(route("\x1b[5n")).toBe(true);
    expect(grants).toEqual([
      [terminalId, 0, 4, OWNER],
      [terminalId, 4, 8, OWNER],
    ]);
    // The grant travels with the chunk, so the view knows to answer it.
    expect(batcherWrite.mock.calls.map((call) => (call as unknown[])[7])).toEqual([true, true]);
  });

  it("is only the first of two views that could answer", () => {
    const { route, batcherWrite, secondBatcherWrite, grants, terminalId } = setup({
      shown: "proj-a",
      secondWindow: true,
    });
    expect(route()).toBe(true);
    expect(grants).toEqual([[terminalId, 0, 4, OWNER]]);
    expect((batcherWrite.mock.calls[0] as unknown[])[7]).toBe(true);
    // The other still paints the chunk, told not to answer it.
    expect((secondBatcherWrite.mock.calls[0] as unknown[])[7]).toBe(false);
  });

  it("is the host when no view is sent the chunk", () => {
    const { route, grants } = setup();
    expect(route()).toBe(false);
    expect(grants).toEqual([]);
  });

  it("is the host when the only port shows another project or none", () => {
    expect(setup({ shown: "proj-b" }).route()).toBe(false);
    // A project picker is routed every terminal's bytes but hydrates none.
    expect(setup({ shown: null }).route()).toBe(false);
  });

  it("is the host while a remote client is away, though its port stays open", () => {
    expect(setup({ shown: "proj-a", clientAway: true }).route()).toBe(false);
  });

  it("is the host once the terminal moved onto a parse worker", () => {
    const { route, batcherWrite, workerBatcherWrite } = setup({
      shown: "proj-a",
      workerEngaged: true,
    });
    expect(route()).toBe(false);
    expect(workerBatcherWrite).toHaveBeenCalledTimes(1);
    expect(batcherWrite).not.toHaveBeenCalled();
  });

  it("is the host when the view's input would be refused", () => {
    const { route, batcherWrite, grants } = setup({
      shown: "proj-a",
      drivesFromPort: false,
    });
    expect(route()).toBe(false);
    // The spectator still paints the chunk.
    expect(batcherWrite).toHaveBeenCalledTimes(1);
    expect(grants).toEqual([]);
  });

  it("is the host for a chunk a full port leaves to Main's fallback", () => {
    // Main marks the project eligible once the view holds no confirmed port.
    const eligible = setup({ shown: "proj-a", accepts: false, eligible: ["proj-a"] });
    expect(eligible.route()).toBe(false);
    // The refused port's grant is withdrawn, and the copy grants nothing.
    expect(eligible.grants).toEqual([]);
    expect(eligible.ipcCopies()).toBe(1);
    expect(eligible.hostAnswered()).toBe(true);
    // A full batcher with no sibling: the primary fallback reaches that view.
    const alone = setup({ shown: "proj-a", accepts: false });
    expect(alone.route()).toBe(false);
    expect(alone.hostAnswered()).toBe(true);
  });

  it("is the host for every copy the fallback sends a cached view", () => {
    const cached = setup({ eligible: ["proj-a"] });
    expect(cached.route()).toBe(false);
    expect(cached.grants).toEqual([]);
    expect(cached.ipcCopies()).toBe(1);
    expect(cached.hostAnswered()).toBe(true);
    const agent = setup({
      eligible: ["proj-a"],
      cached: ["proj-a"],
      agent: true,
      agentDelivery: true,
    });
    expect(agent.route()).toBe(false);
    expect(agent.ipcCopies()).toBe(1);
    expect(agent.hostAnswered()).toBe(true);
  });

  it("skips an agent's copies to views that are all cached, unless rolled back (#18369)", () => {
    const skipped = setup({ eligible: ["proj-a"], cached: ["proj-a"], agent: true });
    expect(skipped.route()).toBe(false);
    expect(skipped.ipcCopies()).toBe(0);
    expect(skipped.grants).toEqual([]);
    for (const rollback of [{ agentDelivery: true }, { plainDelivery: true }]) {
      const fed = setup({ eligible: ["proj-a"], cached: ["proj-a"], agent: true, ...rollback });
      expect(fed.route()).toBe(false);
      expect(fed.ipcCopies()).toBe(1);
      expect(fed.hostAnswered()).toBe(true);
    }
  });

  it("is the host beside a port's view, whose sibling's copy grants nothing", () => {
    const { route, grants, terminalId, ipcCopies, hostAnswered } = setup({
      shown: "proj-a",
      eligible: ["proj-a"],
    });
    expect(route()).toBe(true);
    expect(grants).toEqual([[terminalId, 0, 4, OWNER]]);
    expect(ipcCopies()).toBe(1);
    expect(hostAnswered()).toBe(true);
  });

  it("skips a plain terminal's copies to views that are all cached, unless rolled back (#18365)", () => {
    const skipped = setup({ eligible: ["proj-a"], cached: ["proj-a"] });
    expect(skipped.route()).toBe(false);
    expect(skipped.ipcCopies()).toBe(0);
    const rollback = setup({ eligible: ["proj-a"], cached: ["proj-a"], plainDelivery: true });
    expect(rollback.route()).toBe(false);
    expect(rollback.ipcCopies()).toBe(1);
    expect(rollback.hostAnswered()).toBe(true);
  });

  it("sends no copy mid-stream after a cached copy is skipped, until a view restores", () => {
    const { route, ipcQueue, terminalId, ipcCopies, hostAnswered, grants } = setup({
      eligible: ["proj-a"],
    });
    route();
    const copied = ipcCopies();

    ipcQueue.addHiddenBytes(terminalId, 10_000_000);
    route();
    // The budget drains, but the views missed a chunk: no copy resumes mid-stream.
    ipcQueue.removeBytes(terminalId, 10_000_000);
    route();
    route("x");
    expect(ipcCopies()).toBe(copied);

    ipcQueue.clearHiddenSkip(terminalId);
    route();
    expect(ipcCopies()).toBe(copied + 1);
    expect(hostAnswered()).toBe(true);
    expect(grants).toEqual([]);
  });

  it("is the host for a failed port's chunks on Main's fallback", () => {
    const { route, ipcCopies, hostAnswered, grants } = setup({
      portFailed: true,
      eligible: ["proj-a"],
    });
    expect(route()).toBe(false);
    expect(ipcCopies()).toBe(1);
    expect(hostAnswered()).toBe(true);
    expect(grants).toEqual([]);
  });

  it("follows each chunk through rapid flapping of a remote client and the shown project", () => {
    const { route, rendererConnections, windowProjectMap } = setup({ shown: "proj-a" });
    const conn = rendererConnections.get(1)!;
    const expected: boolean[] = [];
    const results: boolean[] = [];
    for (let i = 0; i < 60; i++) {
      conn.clientAway = i % 3 === 1;
      windowProjectMap.set(1, i % 5 === 4 ? "proj-b" : "proj-a");
      expected.push(i % 3 !== 1 && i % 5 !== 4);
      results.push(route());
    }
    expect(results).toEqual(expected);
  });
});
