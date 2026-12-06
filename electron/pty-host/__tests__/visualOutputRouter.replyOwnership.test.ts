import { describe, expect, it, vi } from "vitest";
import { createVisualOutputRouter } from "../visualOutputRouter.js";
import { IpcQueueManager } from "../ipcQueue.js";
import type { RendererConnection, TerminalWorkerConnection } from "../handlers/types.js";
import type { PtyHostEvent } from "../../../shared/types/pty-host.js";
import { IPC_MAX_QUEUE_BYTES } from "../../services/pty/types.js";
import { HOST_SIGN_IN_TERMINAL_PREFIX } from "../../../shared/config/terminalScreenPersistence.js";
import { FALLBACK_REPLY_OWNER } from "../../services/pty/ReplyOwnership.js";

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
  clientAway?: boolean;
  workerEngaged?: boolean;
  drivesFromPort?: boolean;
  drivesLocally?: boolean;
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
    mayDriveLocally: () => options.drivesLocally ?? true,
    grantReplies,
    withdrawReplies,
  });
  let streamEnd = 0;
  const route = (data = "\x1b[6n") => {
    streamEnd += Buffer.byteLength(data);
    return router.routeOutput(terminalId, data, streamEnd);
  };
  const ipcCopies = () => events.filter((event) => event.type === "data").length;
  return {
    route,
    events,
    ipcCopies,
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

  it("is a view whose full port fails over to Main's fallback", () => {
    // Main marks the project eligible once the view holds no confirmed port.
    const eligible = setup({ shown: "proj-a", accepts: false, eligible: ["proj-a"] });
    expect(eligible.route()).toBe(true);
    // The refused port's grant is withdrawn; the fallback's views answer.
    expect(eligible.grants).toEqual([[eligible.terminalId, 0, 4, FALLBACK_REPLY_OWNER]]);
    // A full batcher with no sibling: the primary fallback reaches that view.
    expect(setup({ shown: "proj-a", accepts: false }).route()).toBe(true);
  });

  it("is a cached view the fallback sends the chunk to", () => {
    const cached = setup({ eligible: ["proj-a"] });
    expect(cached.route()).toBe(true);
    expect(cached.grants).toEqual([[cached.terminalId, 0, 4, FALLBACK_REPLY_OWNER]]);
    expect(cached.ipcCopies()).toBeGreaterThan(0);
    // The views still get the copy, but their replies would be refused.
    const refused = setup({ eligible: ["proj-a"], drivesLocally: false });
    expect(refused.route()).toBe(false);
    expect(refused.ipcCopies()).toBeGreaterThan(0);
  });

  it("is the host for a plain terminal whose views are all cached, unless rolled back (#18365)", () => {
    const skipped = setup({ eligible: ["proj-a"], cached: ["proj-a"] });
    expect(skipped.route()).toBe(false);
    expect(skipped.ipcCopies()).toBe(0);
    expect(setup({ eligible: ["proj-a"], cached: ["proj-a"], agent: true }).route()).toBe(true);
    const rollback = setup({ eligible: ["proj-a"], cached: ["proj-a"], plainDelivery: true });
    expect(rollback.route()).toBe(true);
    expect(rollback.ipcCopies()).toBeGreaterThan(0);
  });

  it("is the host for a plain terminal whose cached views may all be frozen", () => {
    expect(setup({ eligible: ["proj-a"], frozen: ["proj-a"] }).route()).toBe(false);
    expect(setup({ eligible: ["proj-a"], frozen: ["proj-a"], agent: true }).route()).toBe(true);
  });

  it("stays the host for every chunk after a cached copy is skipped, until a view restores", () => {
    const { route, ipcQueue, terminalId, ipcCopies } = setup({ eligible: ["proj-a"] });
    expect(route()).toBe(true);
    const copied = ipcCopies();

    ipcQueue.addHiddenBytes(terminalId, 10_000_000);
    expect(route()).toBe(false);
    // The budget drains, but the views missed a chunk: no copy resumes mid-stream.
    ipcQueue.removeBytes(terminalId, 10_000_000);
    expect([route(), route("x"), route()]).toEqual([false, false, false]);
    expect(ipcCopies()).toBe(copied);

    ipcQueue.clearHiddenSkip(terminalId);
    expect(route()).toBe(true);
    expect(ipcCopies()).toBe(copied + 1);
  });

  it("is the view a failed port leaves on Main's fallback, unless the full queue drops it", () => {
    const { route, ipcQueue, terminalId } = setup({ portFailed: true, eligible: ["proj-a"] });
    expect(route()).toBe(true);

    ipcQueue.addBytes(terminalId, IPC_MAX_QUEUE_BYTES);
    expect(route()).toBe(false);
  });

  it("is never a view for an agent's sign-in, which only Main's mirror reads", () => {
    expect(
      setup({
        portFailed: true,
        eligible: ["proj-a"],
        terminalId: `${HOST_SIGN_IN_TERMINAL_PREFIX}claude`,
      }).route()
    ).toBe(false);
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
