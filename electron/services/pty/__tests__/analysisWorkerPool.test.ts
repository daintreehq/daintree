import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AnalysisWorkerPool, type WorkerLike } from "../analysis/AnalysisWorkerPool.js";
import {
  WorkerAnalysisBackend,
  type AnalysisPoolHost,
  type WorkerAnalysisDelegate,
} from "../analysis/WorkerAnalysisBackend.js";
import { AnalysisWorkerRuntime } from "../analysis/AnalysisWorkerRuntime.js";
import type { HostToWorkerMessage, WorkerToHostMessage } from "../analysisWorkerProtocol.js";
import type { ActivityStateMetadata } from "../../ActivityMonitor.js";

class FakeWorker implements WorkerLike {
  posted: HostToWorkerMessage[] = [];
  private listeners = new Map<string, Array<(arg: never) => void>>();

  postMessage(msg: unknown): void {
    this.posted.push(msg as HostToWorkerMessage);
  }

  on(event: string, cb: (arg: never) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  unref(): void {}

  emit(event: "message", msg: WorkerToHostMessage): void;
  emit(event: "exit", code: number): void;
  emit(event: string, arg: unknown): void {
    for (const cb of this.listeners.get(event) ?? []) {
      (cb as (a: unknown) => void)(arg);
    }
  }

  messagesOfType<T extends HostToWorkerMessage["type"]>(
    type: T
  ): Extract<HostToWorkerMessage, { type: T }>[] {
    return this.posted.filter((m) => m.type === type) as Extract<
      HostToWorkerMessage,
      { type: T }
    >[];
  }
}

// A WorkerLike backed by a real in-process AnalysisWorkerRuntime — lets a test
// drive the full host→worker→host path (real headless serialize) without a
// worker_threads thread.
class RuntimeBackedWorker implements WorkerLike {
  private readonly runtime: AnalysisWorkerRuntime;
  private readonly msgListeners: Array<(msg: WorkerToHostMessage) => void> = [];

  constructor() {
    this.runtime = new AnalysisWorkerRuntime((msg) => {
      for (const cb of this.msgListeners) cb(msg);
    });
  }

  postMessage(msg: unknown): void {
    this.runtime.handleMessage(msg as HostToWorkerMessage);
  }

  on(event: string, cb: (arg: never) => void): void {
    if (event === "message") {
      this.msgListeners.push(cb as (msg: WorkerToHostMessage) => void);
    }
  }

  unref(): void {}
}

function makeDelegate(): WorkerAnalysisDelegate {
  return {
    onActivityState: vi.fn(),
    onWaitingTimeout: vi.fn(),
    onBootComplete: vi.fn(),
    getProcessState: () => null,
    onProcessTreeRefresh: () => () => {},
    getAgentContext: () => ({ agentLive: false, agentState: undefined }),
    onMirrorGeometry: vi.fn(),
    onViewport: vi.fn(),
  };
}

function makeSpec(terminalId: string) {
  return {
    terminalId,
    cols: 80,
    rows: 24,
    scrollback: 1000,
    restore: false,
    spawnedAt: 1000,
  };
}

describe("AnalysisWorkerPool", () => {
  let workers: FakeWorker[];
  let pool: AnalysisWorkerPool;

  beforeEach(() => {
    workers = [];
    pool = new AnalysisWorkerPool(2, () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    });
  });

  afterEach(() => {
    pool.dispose();
    vi.useRealTimers();
  });

  it("assigns terminals sticky and spreads across workers up to the pool size", () => {
    const b1 = pool.createBackend(makeSpec("t1"), makeDelegate());
    const b2 = pool.createBackend(makeSpec("t2"), makeDelegate());
    const b3 = pool.createBackend(makeSpec("t3"), makeDelegate());
    expect(b1 && b2 && b3).toBeTruthy();
    expect(workers).toHaveLength(2);

    // Each backend posted exactly one create to its assigned worker; the
    // third terminal reuses an existing worker (least-loaded), never a third.
    const creates = workers.flatMap((w) => w.messagesOfType("create"));
    expect(creates.map((c) => c.terminalId).sort()).toEqual(["t1", "t2", "t3"]);

    // Sticky routing: data for t1 lands only on t1's worker.
    b1!.feedChunk("hello", { agentLive: false });
    const dataCarriers = workers.filter((w) => w.messagesOfType("data").length > 0);
    expect(dataCarriers).toHaveLength(1);
    expect(dataCarriers[0].messagesOfType("create").some((c) => c.terminalId === "t1")).toBe(true);
  });

  it("resolves requests via correlated responses", async () => {
    const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    const worker = workers[0];

    const promise = backend.serialize();
    const request = worker.messagesOfType("request")[0];
    expect(request.op).toBe("serialize");

    // The worker reports the grid its mirror actually serialized at — here a
    // restored session still parked at its capture width, which is NOT the grid
    // the host created the slot with. The backend must pass that through
    // untouched; inferring it from the last resize the host posted (80x24) is
    // what tagged capture-grid data with the spawn grid (#11552).
    worker.emit("message", {
      type: "response",
      requestId: request.requestId,
      terminalId: "t1",
      result: { data: "SNAPSHOT", cols: 40, rows: 12 },
    });
    await expect(promise).resolves.toEqual({ data: "SNAPSHOT", cols: 40, rows: 12 });
  });

  it("routes worker events to the owning backend", () => {
    const delegate = makeDelegate();
    pool.createBackend(makeSpec("t1"), delegate);
    const worker = workers[0];

    worker.emit("message", {
      type: "activity-state",
      terminalId: "t1",
      spawnedAt: 1000,
      state: "busy",
      metadata: { trigger: "output" },
    });
    expect(delegate.onActivityState).toHaveBeenCalledWith(1000, "busy", { trigger: "output" });
  });

  it("passes on only the reply candidates of the slot's current generation (#18364)", async () => {
    vi.useFakeTimers();
    const delegate = { ...makeDelegate(), onReplyCandidate: vi.fn() };
    pool.createBackend(makeSpec("t1"), delegate);
    const first = workers[0];
    const candidate = (data: string, epoch: number, spawnedAt = 1000) =>
      ({ type: "reply-candidate", terminalId: "t1", data, epoch, spawnedAt, replyTag: 7 }) as const;

    first.emit("message", candidate("A", 0));
    // Other registrations under the same id.
    first.emit("message", candidate("earlier registration", 0, 999));
    first.emit("message", candidate("later registration", 0, 1001));
    expect(delegate.onReplyCandidate.mock.calls).toEqual([["A", 7]]);

    // A rebuilt slot's mirror starts over; what the old generation parsed is gone.
    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    const replacement = workers[1];
    replacement.emit("message", candidate("B", 0));
    replacement.emit("message", candidate("C", 1));
    replacement.emit("message", candidate("D", 2));

    expect(delegate.onReplyCandidate.mock.calls).toEqual([
      ["A", 7],
      ["C", 7],
    ]);
  });

  it("respawns a dead worker once and rebuilds its slots with fresh, persist-suppressed state", async () => {
    vi.useFakeTimers();
    const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    backend.startMonitor({ agentId: "claude", initialState: "idle", skipInitialStateEmit: false });
    const dead = workers[0];

    // In-flight request at crash time resolves empty instead of hanging.
    const inflight = backend.serialize();
    dead.emit("exit", 1);
    await expect(inflight).resolves.toBeNull();

    await vi.advanceTimersByTimeAsync(600);
    expect(workers).toHaveLength(2);
    const replacement = workers[1];

    // Fresh slot: create with restore:false, then monitor-start preserving the
    // agent id but with preserve-state semantics (no boot re-emit).
    const create = replacement.messagesOfType("create")[0];
    expect(create).toMatchObject({ terminalId: "t1", restore: false });
    const monitorStart = replacement.messagesOfType("monitor-start")[0];
    expect(monitorStart).toMatchObject({
      agentId: "claude",
      initialState: "idle",
      skipInitialStateEmit: true,
    });

    // Persistence stays suppressed (fresh empty buffer must not clobber the
    // on-disk snapshot) until real output dirties the new buffer.
    await expect(backend.serializeForPersistence()).resolves.toBeNull();
    expect(replacement.messagesOfType("request")).toHaveLength(0);

    backend.feedChunk("new output", { agentLive: true, agentState: "working" });
    const persistReq = backend.serializeForPersistence();
    const request = replacement.messagesOfType("request")[0];
    expect(request.op).toBe("serialize-persistence");
    replacement.emit("message", {
      type: "response",
      requestId: request.requestId,
      terminalId: "t1",
      result: { data: "PERSISTED", cols: 132, rows: 43 },
    });
    await expect(persistReq).resolves.toEqual({ data: "PERSISTED", cols: 132, rows: 43 });
    vi.useRealTimers();
  });

  it.each([true, false])(
    "carries bracketed paste (%s) into the respawned mirror, which the program won't re-send",
    async (mode) => {
      vi.useFakeTimers();
      const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
      workers[0].emit("message", {
        type: "viewport",
        terminalId: "t1",
        lines: ["❯ "],
        cursorLine: "❯ ",
        bracketedPasteMode: mode,
      });
      expect(backend.isBracketedPasteMode()).toBe(mode);

      workers[0].emit("exit", 1);
      await vi.advanceTimersByTimeAsync(600);
      const replacement = workers[1];

      expect(replacement.messagesOfType("create")[0]).toMatchObject({ bracketedPasteMode: mode });
      expect(backend.isBracketedPasteMode()).toBe(mode);
    }
  );

  it("keeps the bracketed-paste seed for the retry when the respawned create is dropped", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let dropNextCreate = false;
    const local: FakeWorker[] = [];
    const localPool = new AnalysisWorkerPool(1, () => {
      const worker = new FakeWorker();
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (msg: unknown) => {
        if (dropNextCreate && (msg as HostToWorkerMessage).type === "create") {
          dropNextCreate = false;
          throw new Error("dropped");
        }
        post(msg);
      };
      local.push(worker);
      return worker;
    });
    const backend = localPool.createBackend(makeSpec("t1"), makeDelegate())!;
    local[0].emit("message", {
      type: "viewport",
      terminalId: "t1",
      lines: [],
      cursorLine: null,
      bracketedPasteMode: true,
    });

    dropNextCreate = true;
    local[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(local[1].messagesOfType("create")).toHaveLength(0);
    expect(backend.isBracketedPasteMode()).toBe(false);

    // The re-assert finds no session and rebuilds; this create lands.
    backend.resyncGeometry(80, 24);

    expect(local[1].messagesOfType("create")[0]).toMatchObject({ bracketedPasteMode: true });
    expect(backend.isBracketedPasteMode()).toBe(true);
    localPool.dispose();
  });

  it("tells the host a fresh monitor now watches its record (#18538)", async () => {
    vi.useFakeTimers();
    const delegate = { ...makeDelegate(), onMonitorReseeded: vi.fn() };
    const backend = pool.createBackend(makeSpec("t1"), delegate)!;
    backend.startMonitor({ agentId: "claude", initialState: "idle", skipInitialStateEmit: false });
    expect(delegate.onMonitorReseeded).not.toHaveBeenCalled();

    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);

    expect(workers[1].messagesOfType("monitor-start")).toHaveLength(1);
    expect(delegate.onMonitorReseeded).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("lets no superseded generation's read end an approval hold, and still holds sends on it (#18538)", async () => {
    vi.useFakeTimers();
    const delegate = { ...makeDelegate(), onMonitorReseeded: vi.fn() };
    const backend = pool.createBackend(makeSpec("t1"), delegate)!;
    backend.startMonitor({ agentId: "claude", initialState: "idle", skipInitialStateEmit: false });
    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    const replacement = workers[1];
    const epoch = replacement.messagesOfType("create")[0].epoch as number;
    const [[rebuiltAt]] = delegate.onMonitorReseeded.mock.calls;
    delegate.onMonitorReseeded.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    const send = (metadata: ActivityStateMetadata, at: number) =>
      replacement.emit("message", {
        type: "activity-state",
        terminalId: "t1",
        spawnedAt: 1000,
        state: "idle",
        metadata,
        epoch: at,
      });
    const gone: ActivityStateMetadata = { trigger: "pattern", approvalHeld: false, readAt: 5 };
    const reread: ActivityStateMetadata = {
      trigger: "pattern",
      waitingReason: "approval",
      rereadAt: 5,
    };
    const prompt: ActivityStateMetadata = {
      trigger: "pattern",
      waitingReason: "prompt",
      rereadAt: 5,
    };
    const delivered = () => vi.mocked(delegate.onActivityState).mock.calls.map((call) => call[2]);

    send(gone, epoch - 1);
    send(prompt, epoch - 1);
    expect(delivered()).toEqual([prompt]);
    expect(delegate.onMonitorReseeded).not.toHaveBeenCalled();

    // Delivered, so sends stay held off the selector, then held again.
    send(reread, epoch - 1);
    expect(delivered()).toEqual([prompt, reread]);
    // After the reread lands, and dated from the rebuild, not from now.
    expect(delegate.onMonitorReseeded.mock.calls).toEqual([[rebuiltAt]]);
    expect(delegate.onMonitorReseeded.mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(delegate.onActivityState).mock.invocationCallOrder[1]!
    );

    send(gone, epoch);
    send(reread, epoch);
    expect(delivered()).toEqual([prompt, reread, gone, reread]);
    expect(delegate.onMonitorReseeded).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("seeds the respawned monitor busy when the host FSM is mid-work", async () => {
    vi.useFakeTimers();
    const delegate = makeDelegate();
    delegate.getAgentContext = () => ({ agentLive: true, agentState: "working" });
    const backend = pool.createBackend(makeSpec("t1"), delegate)!;
    backend.startMonitor({ agentId: "claude", initialState: "idle", skipInitialStateEmit: false });

    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    const replacement = workers[1];

    // A monitor seeded idle would strand the host in "working": the monitor's
    // idle/completion transitions only run from its internal busy state.
    const monitorStart = replacement.messagesOfType("monitor-start")[0];
    expect(monitorStart).toMatchObject({
      agentId: "claude",
      initialState: "busy",
      skipInitialStateEmit: true,
    });
    vi.useRealTimers();
  });

  it("redistributes terminals to surviving workers once a slot's respawn budget is spent", async () => {
    vi.useFakeTimers();
    const b1 = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    pool.createBackend(makeSpec("t2"), makeDelegate());
    expect(workers).toHaveLength(2);
    const first = workers[0];

    first.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(workers).toHaveLength(3);

    // Second crash of the same slot exhausts the budget → t1 moves to the
    // surviving worker.
    workers[2].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(workers).toHaveLength(3);

    b1.feedChunk("after move", { agentLive: false });
    const survivor = workers[1];
    expect(survivor.messagesOfType("create").some((c) => c.terminalId === "t1")).toBe(true);
    expect(survivor.messagesOfType("data").some((d) => d.terminalId === "t1")).toBe(true);
    vi.useRealTimers();
  });

  it("restarts the observed span when output is lost, and ends it with no worker left (#13854)", async () => {
    vi.useFakeTimers();
    const soloWorkers: FakeWorker[] = [];
    const solo = new AnalysisWorkerPool(1, () => {
      const worker = new FakeWorker();
      soloWorkers.push(worker);
      return worker;
    });
    const backend = solo.createBackend(makeSpec("t1"), makeDelegate())!;
    const createdAt = backend.observedSince();
    expect(createdAt).toBe(Date.now());

    soloWorkers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    // Respawned: the mirror is rebuilt empty, so it has read nothing from before.
    expect(backend.observedSince()).toBeGreaterThan(createdAt!);

    soloWorkers[soloWorkers.length - 1].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(backend.observedSince()).toBeNull();
    solo.dispose();
    vi.useRealTimers();
  });

  it("frees the slot and stops routing after release", () => {
    const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    const worker = workers[0];
    backend.release();
    expect(worker.messagesOfType("free")).toHaveLength(1);

    backend.feedChunk("late", { agentLive: false });
    expect(worker.messagesOfType("data")).toHaveLength(0);
    expect(pool.getStats().terminals).toBe(0);
  });

  it("broadcasts the plugin agent registry to live and future workers", () => {
    pool.createBackend(makeSpec("t1"), makeDelegate());
    const registry = {} as Record<string, never>;
    pool.setPluginAgentRegistry(registry);
    expect(workers[0].messagesOfType("plugin-agent-registry")).toHaveLength(1);

    pool.createBackend(makeSpec("t2"), makeDelegate());
    expect(workers[1].messagesOfType("plugin-agent-registry")).toHaveLength(1);
  });

  it("forwards power-policy changes to live workers and replays a saving level to new ones", () => {
    pool.createBackend(makeSpec("t1"), makeDelegate());
    // A worker boots at `active`, so the pool only speaks up for a change.
    expect(workers[0].messagesOfType("power-policy")).toHaveLength(0);

    pool.setPowerLevel("deep", "deep");
    pool.setPowerLevel("deep", "deep");
    expect(workers[0].messagesOfType("power-policy")).toEqual([
      { type: "power-policy", level: "deep", observationLevel: "deep" },
    ]);

    pool.createBackend(makeSpec("t2"), makeDelegate());
    expect(workers[1].messagesOfType("power-policy")).toEqual([
      { type: "power-policy", level: "deep", observationLevel: "deep" },
    ]);
  });

  it("holds feeds above the high watermark and flushes them coalesced once acks drop below low", () => {
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 100, lowWatermark: 40, holdHardCap: 500 },
      },
      makeDelegate()
    )!;
    const worker = workers[0];

    backend.feedChunk("a".repeat(60), { agentLive: false });
    backend.feedChunk("b".repeat(60), { agentLive: false });
    expect(worker.messagesOfType("data")).toHaveLength(2);

    // Outstanding (120) is above the high watermark — further chunks coalesce
    // host-side instead of being posted.
    backend.feedChunk("c".repeat(30), { agentLive: false }, 150);
    backend.feedChunk("d".repeat(30), { agentLive: true, agentState: "working" }, 180);
    expect(worker.messagesOfType("data")).toHaveLength(2);

    // First ack leaves outstanding (70) above the low watermark — still held.
    worker.emit("message", { type: "data-ack", terminalId: "t1", bytes: 50, epoch: 0 });
    expect(worker.messagesOfType("data")).toHaveLength(2);

    // Second ack drops outstanding (20) below low — the hold flushes as ONE
    // data message carrying the concatenated payload and the latest flags.
    worker.emit("message", { type: "data-ack", terminalId: "t1", bytes: 50, epoch: 0 });
    const dataMessages = worker.messagesOfType("data");
    expect(dataMessages).toHaveLength(3);
    expect(dataMessages[2].data).toBe("c".repeat(30) + "d".repeat(30));
    expect(dataMessages[2].flags).toEqual({ agentLive: true, agentState: "working" });
    // Each chunk keeps its own reply tag, so the worker parses them apart (#18367).
    expect(dataMessages[2].replyTags).toEqual([30, 150, 60, 180]);
  });

  it("drops the hold and rebuilds the slot fresh once the hard cap is exceeded", async () => {
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 50 },
      },
      makeDelegate()
    )!;
    const worker = workers[0];

    backend.feedChunk("x".repeat(20), { agentLive: false }); // posted
    backend.feedChunk("y".repeat(30), { agentLive: false }); // held (30)
    expect(worker.messagesOfType("create")).toHaveLength(1);

    backend.feedChunk("z".repeat(30), { agentLive: false }); // held 60 > cap 50
    const creates = worker.messagesOfType("create");
    expect(creates).toHaveLength(2);
    expect(creates[1]).toMatchObject({ terminalId: "t1", restore: false });
    // The held data was dropped, never posted.
    expect(worker.messagesOfType("data")).toHaveLength(1);

    // Persistence suppressed until real output dirties the fresh buffer.
    await expect(backend.serializeForPersistence()).resolves.toBeNull();
    expect(worker.messagesOfType("request")).toHaveLength(0);

    // Ledger reset: the next chunk posts normally and clears suppression.
    backend.feedChunk("w", { agentLive: false });
    expect(worker.messagesOfType("data")).toHaveLength(2);
  });

  it("stops carrying a continuation once a rebuild has cost the mirror output (#12791)", async () => {
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 50 },
      },
      makeDelegate()
    )!;
    const worker = workers[0];
    const reply = {
      data: "SCREEN",
      cols: 80,
      rows: 24,
      continuation: { pendingEscapeTail: "\x1b[3" },
    };
    const serializeWith = (result: typeof reply) => {
      const promise = backend.serialize();
      const request = worker.messagesOfType("request").at(-1)!;
      worker.emit("message", {
        type: "response",
        requestId: request.requestId,
        terminalId: "t1",
        result,
        generation: request.generation,
      });
      return promise;
    };

    await expect(serializeWith(reply)).resolves.toEqual(reply);

    // Past the hard cap the hold is dropped and the slot rebuilt empty: the
    // fresh mirror no longer covers the stream a fence would be measured on.
    backend.feedChunk("x".repeat(20), { agentLive: false });
    backend.feedChunk("y".repeat(30), { agentLive: false });
    backend.feedChunk("z".repeat(30), { agentLive: false });
    expect(worker.messagesOfType("create")).toHaveLength(2);
    backend.feedChunk("w", { agentLive: false });

    await expect(serializeWith(reply)).resolves.toEqual({ data: "SCREEN", cols: 80, rows: 24 });
  });

  it("flushes the coalesced host-side hold before a serialize request reaches the worker", async () => {
    // End-to-end via a real runtime: data held above the high watermark must be
    // posted BEFORE the request, or the serialize would miss it (the runtime
    // barrier only orders already-posted messages — an unflushed hold is
    // invisible to it). This is the SessionSnapshotter pre-kill guarantee.
    const e2ePool = new AnalysisWorkerPool(1, () => new RuntimeBackedWorker());
    const backend = e2ePool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 100_000 },
      },
      makeDelegate()
    )!;

    backend.feedChunk("X".repeat(20), { agentLive: false }); // crosses high watermark
    backend.feedChunk("MARKER-held-bytes\r\n", { agentLive: false }); // held host-side

    const result = await backend.serializeForPersistence();
    expect(result?.data).toContain("MARKER-held-bytes");

    e2ePool.dispose();
  });

  it("reads the screen alone once a held feed has reached the worker (#17984)", async () => {
    const e2ePool = new AnalysisWorkerPool(1, () => new RuntimeBackedWorker());
    const backend = e2ePool.createBackend(
      {
        ...makeSpec("t1"),
        rows: 4,
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 100_000 },
      },
      makeDelegate()
    )!;

    backend.feedChunk("scrolled-away\r\n".repeat(10), { agentLive: false });
    backend.feedChunk("MARKER-held-bytes", { agentLive: false }); // held host-side

    const screen = await backend.serializeScreen();
    expect(screen?.data).toContain("MARKER-held-bytes");
    expect(screen?.data).not.toContain(
      "scrolled-away\r\nscrolled-away\r\nscrolled-away\r\nscrolled-away"
    );
    expect(screen?.partial).toBe(true);

    e2ePool.dispose();
  });

  it("answers no screen when a held feed can't reach the worker (#17984)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 500 },
      },
      makeDelegate()
    )!;
    const worker = workers[0];
    backend.feedChunk("x".repeat(20), { agentLive: false }); // posted
    backend.feedChunk("y".repeat(5), { agentLive: false }); // held
    // Only the held output is lost: a request would still go out.
    const post = worker.postMessage.bind(worker);
    worker.postMessage = (msg: unknown) => {
      if ((msg as HostToWorkerMessage).type === "data") throw new Error("dropped");
      post(msg);
    };

    const reading = backend.serializeScreen();
    expect(worker.messagesOfType("request")).toHaveLength(0);
    await expect(reading).resolves.toBeNull();
  });

  it("moves its observed-since stamp for every loss, two in one millisecond included (#17984)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 50 },
      },
      makeDelegate()
    )!;
    const overflow = () => {
      backend.feedChunk("x".repeat(20), { agentLive: false });
      backend.feedChunk("y".repeat(30), { agentLive: false });
      backend.feedChunk("z".repeat(30), { agentLive: false });
    };
    vi.setSystemTime(20_000);
    overflow();
    const first = backend.observedSince();
    overflow();
    expect(workers[0].messagesOfType("create")).toHaveLength(3);
    expect(first).toBe(20_000);
    expect(backend.observedSince()).toBeGreaterThan(first!);
  });

  it("answers no screen when the slot is rebuilt while it reads (#17984)", async () => {
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 10, lowWatermark: 5, holdHardCap: 50 },
      },
      makeDelegate()
    )!;
    const worker = workers[0];
    const reply = { data: "SCREEN", cols: 80, rows: 24 };
    const answer = (promise: Promise<unknown>) => {
      const request = worker.messagesOfType("request").at(-1)!;
      expect(request.op).toBe("serialize-screen");
      worker.emit("message", {
        type: "response",
        requestId: request.requestId,
        terminalId: "t1",
        result: reply,
        generation: request.generation,
      });
      return promise;
    };

    await expect(answer(backend.serializeScreen())).resolves.toEqual(reply);

    const reading = backend.serializeScreen();
    // Past the hard cap the hold is dropped and the slot rebuilt empty.
    backend.feedChunk("x".repeat(20), { agentLive: false });
    backend.feedChunk("y".repeat(30), { agentLive: false });
    backend.feedChunk("z".repeat(30), { agentLive: false });
    expect(worker.messagesOfType("create")).toHaveLength(2);
    await expect(answer(reading)).resolves.toBeNull();

    // A mirror that lost output before the read covers everything since.
    await expect(answer(backend.serializeScreen())).resolves.toEqual(reply);
  });

  it("discards a worker reply stamped with a superseded generation", async () => {
    const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    const worker = workers[0];

    const promise = backend.serialize();
    const request = worker.messagesOfType("request")[0];
    expect(request.generation).toBe(1);

    // A reply echoing an older worker generation must never settle the
    // request with its payload — it resolves empty instead.
    worker.emit("message", {
      type: "response",
      requestId: request.requestId,
      terminalId: "t1",
      result: { data: "STALE-CONTENT", cols: 80, rows: 24 },
      generation: 0,
    });
    await expect(promise).resolves.toBeNull();
  });

  it("stamps requests with the respawned worker's generation and accepts matching replies", async () => {
    vi.useFakeTimers();
    const backend = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    const replacement = workers[1];

    // Persistence is suppressed after a rebuild; dirty the buffer first.
    backend.feedChunk("output", { agentLive: false });
    const promise = backend.serialize();
    const request = replacement.messagesOfType("request")[0];
    expect(request.generation).toBe(2);

    replacement.emit("message", {
      type: "response",
      requestId: request.requestId,
      terminalId: "t1",
      result: { data: "FRESH", cols: 80, rows: 24 },
      generation: 2,
    });
    await expect(promise).resolves.toEqual({ data: "FRESH", cols: 80, rows: 24 });
    vi.useRealTimers();
  });

  it("reports per-slot governance snapshots with sessions, queue depth, and hard-capped eligibility", async () => {
    const b1 = pool.createBackend(makeSpec("t1"), makeDelegate())!;
    pool.createBackend(makeSpec("t2"), makeDelegate());
    pool.createBackend(makeSpec("t3"), makeDelegate());

    const pending = b1.serialize();
    const snapshots = pool.getGovernanceSnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots.every((s) => s.kind === "analysis-pool")).toBe(true);
    expect(snapshots.every((s) => s.alive)).toBe(true);
    // Persistent worker_threads: trim only — never dispose/restart (Electron
    // worker-churn crash makes terminate/recreate cycles off-limits).
    expect(
      snapshots.every((s) => s.eligibility.trim && !s.eligibility.dispose && !s.eligibility.restart)
    ).toBe(true);
    expect(snapshots.reduce((sum, s) => sum + s.activeSessionCount, 0)).toBe(3);
    expect(snapshots.reduce((sum, s) => sum + s.queueDepth, 0)).toBe(1);

    const request = workers.flatMap((w) => w.messagesOfType("request"))[0];
    workers.forEach((w) =>
      w.emit("message", {
        type: "response",
        requestId: request.requestId,
        terminalId: "t1",
        result: null,
        generation: request.generation,
      })
    );
    await pending;
    expect(pool.getGovernanceSnapshots().reduce((sum, s) => sum + s.queueDepth, 0)).toBe(0);
  });

  it("marks a slot dead in governance snapshots once its respawn budget is spent", async () => {
    vi.useFakeTimers();
    pool.createBackend(makeSpec("t1"), makeDelegate());
    pool.createBackend(makeSpec("t2"), makeDelegate());

    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    workers[2].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(2000);

    const snapshots = pool.getGovernanceSnapshots();
    const dead = snapshots.filter((s) => !s.alive);
    expect(dead).toHaveLength(1);
    expect(dead[0].state).toBe("dead");
    expect(dead[0].activeSessionCount).toBe(0);
    vi.useRealTimers();
  });

  it("ignores a data-ack from a superseded generation after a fresh-slot rebuild", async () => {
    vi.useFakeTimers();
    const backend = pool.createBackend(
      {
        ...makeSpec("t1"),
        flowControl: { highWatermark: 100, lowWatermark: 40, holdHardCap: 100_000 },
      },
      makeDelegate()
    )!;

    // Worker loss → respawn bumps the feed epoch to 1 and rebuilds the slot.
    workers[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(600);
    const worker = workers[1];

    backend.feedChunk("a".repeat(60), { agentLive: false }); // posted, outstanding 60
    backend.feedChunk("b".repeat(60), { agentLive: false }); // posted, outstanding 120
    backend.feedChunk("HELD", { agentLive: false }); // held (120 >= 100)
    const dataBefore = worker.messagesOfType("data").length;

    // A late ack from the OLD generation (epoch 0) must be discarded — it must
    // not debit the fresh ledger or release the hold.
    worker.emit("message", { type: "data-ack", terminalId: "t1", bytes: 100, epoch: 0 });
    expect(worker.messagesOfType("data")).toHaveLength(dataBefore);

    // The current-generation ack (epoch 1) drops outstanding below low and
    // flushes the hold.
    worker.emit("message", { type: "data-ack", terminalId: "t1", bytes: 100, epoch: 1 });
    const dataMsgs = worker.messagesOfType("data");
    expect(dataMsgs).toHaveLength(dataBefore + 1);
    expect(dataMsgs[dataMsgs.length - 1].data).toBe("HELD");
    vi.useRealTimers();
  });

  describe("worker memory accounting", () => {
    const sample = (heapUsedBytes: number) => ({
      type: "memory-sample" as const,
      heapUsedBytes,
      externalBytes: 5_000_000,
      sessionCount: 1,
      sessions: [
        { terminalId: "t1", bufferLines: 480, cols: 120, rows: 40, replayInFlight: false },
      ],
      sampledAt: 111,
    });

    it("caches the latest sample per slot and exposes it with a receipt age", () => {
      pool.createBackend(makeSpec("t1"), makeDelegate());
      workers[0].emit("message", sample(10_000_000));
      workers[0].emit("message", sample(20_000_000));

      const accounting = pool.getMemoryAccounting();
      expect(accounting).toHaveLength(1);
      expect(accounting[0].alive).toBe(true);
      expect(accounting[0].heapUsedBytes).toBe(20_000_000);
      expect(accounting[0].externalBytes).toBe(5_000_000);
      expect(accounting[0].sessions).toEqual([
        { terminalId: "t1", bufferLines: 480, cols: 120, rows: 40, replayInFlight: false },
      ]);
      expect(Number.isFinite(accounting[0].ageMs)).toBe(true);
    });

    it("clears the sample on worker exit and fences samples from a superseded instance", async () => {
      vi.useFakeTimers();
      pool.createBackend(makeSpec("t1"), makeDelegate());
      const original = workers[0];
      original.emit("message", sample(10_000_000));
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(10_000_000);

      // Exit: the isolate is gone — its memory must stop counting immediately.
      original.emit("exit", 1);
      expect(pool.getMemoryAccounting()[0].alive).toBe(false);
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(0);
      expect(pool.getMemoryAccounting()[0].ageMs).toBe(Infinity);

      // Respawn, then a late sample from the SUPERSEDED instance arrives — it
      // must not be attributed to the fresh worker.
      await vi.advanceTimersByTimeAsync(600);
      original.emit("message", sample(99_000_000));
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(0);

      // The fresh instance's own sample is accepted.
      workers[1].emit("message", sample(30_000_000));
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(30_000_000);
      vi.useRealTimers();
    });

    it("fills the governance snapshot memory field from the cached sample", () => {
      pool.createBackend(makeSpec("t1"), makeDelegate());
      const before = pool.getGovernanceSnapshots()[0];
      expect(before.memory).toBeNull();
      expect(before.detail?.memorySampleAgeMs).toBeNull();

      workers[0].emit("message", sample(10_000_000));
      const after = pool.getGovernanceSnapshots()[0];
      expect(after.memory).toEqual({
        rssBytes: null,
        heapUsedBytes: 10_000_000,
        externalBytes: 5_000_000,
      });
      expect(typeof after.detail?.memorySampleAgeMs).toBe("number");
    });

    it("computes sample age from host receipt time, not the worker's sampledAt", () => {
      vi.useFakeTimers();
      pool.createBackend(makeSpec("t1"), makeDelegate());
      // A wildly wrong worker-side clock must not affect the age: receipt
      // time is the host's own clock.
      workers[0].emit("message", { ...sample(10_000_000), sampledAt: 0 });

      vi.advanceTimersByTime(3000);
      expect(pool.getMemoryAccounting()[0].ageMs).toBe(3000);
      vi.useRealTimers();
    });

    it("stops caching samples after pool disposal", () => {
      pool.createBackend(makeSpec("t1"), makeDelegate());
      workers[0].emit("message", sample(10_000_000));
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(10_000_000);

      pool.dispose();
      // A late sample from the (still-running, never-terminated) worker must
      // not keep mutating disposed-pool state.
      workers[0].emit("message", sample(99_000_000));
      expect(pool.getMemoryAccounting()[0].heapUsedBytes).toBe(10_000_000);
    });
  });
});

describe("WorkerAnalysisBackend feed accounting", () => {
  function stubBackend() {
    const posted: HostToWorkerMessage[] = [];
    // A message the pool REFUSED never reached the worker. Recording it in
    // `posted` alone would make a dropped post indistinguishable from a
    // delivered one, so anything asserting on delivery reads `delivered`.
    const delivered: HostToWorkerMessage[] = [];
    const control = { sendSucceeds: true };
    const pool: AnalysisPoolHost = {
      post: (_id, msg) => {
        posted.push(msg);
        if (control.sendSucceeds) delivered.push(msg);
        return control.sendSucceeds;
      },
      request: () => Promise.resolve(null),
      unregister: () => {},
    };
    const backend = new WorkerAnalysisBackend(
      {
        terminalId: "t1",
        cols: 80,
        rows: 24,
        scrollback: 1000,
        restore: false,
        spawnedAt: 1,
        flowControl: { highWatermark: 100, lowWatermark: 40, holdHardCap: 100_000 },
      },
      makeDelegate(),
      pool
    );
    backend.init();
    const dataMessages = () => posted.filter((m) => m.type === "data") as Array<{ data: string }>;
    return { backend, control, dataMessages, posted, delivered };
  }

  /** Push the backend above its high watermark so the next chunk is held. */
  function holdOutput(backend: WorkerAnalysisBackend, held: string) {
    backend.feedChunk("A".repeat(200), { agentLive: false });
    backend.feedChunk(held, { agentLive: false });
  }

  it("credits outstanding bytes only when the post was actually sent", () => {
    const { backend, control, dataMessages } = stubBackend();

    // A failed post must not credit outstanding — phantom bytes would push the
    // ledger over the high watermark and wrongly start holding real output.
    control.sendSucceeds = false;
    backend.feedChunk("X".repeat(200), { agentLive: false });
    control.sendSucceeds = true;

    // Outstanding is still 0, so this posts rather than coalescing into a hold.
    backend.feedChunk("Y".repeat(10), { agentLive: false });
    expect(dataMessages().some((m) => m.data.startsWith("Y"))).toBe(true);
  });

  describe("geometry ordering (#11719)", () => {
    it("flushes held output ahead of a resize so it parses at the old grid", () => {
      const { backend, posted } = stubBackend();
      holdOutput(backend, "OLD-WIDTH");

      backend.resize(120, 40);

      // The hold was emitted at the old grid. If the resize overtakes it the
      // mirror parses old-width output at the new width — geometry right,
      // buffer corrupt.
      const heldIndex = posted.findIndex((m) => m.type === "data" && m.data === "OLD-WIDTH");
      const resizeIndex = posted.findIndex((m) => m.type === "resize");
      expect(heldIndex).toBeGreaterThanOrEqual(0);
      expect(resizeIndex).toBeGreaterThan(heldIndex);
    });

    it("restores an undelivered hold instead of dropping it", async () => {
      const { backend, control, delivered } = stubBackend();
      holdOutput(backend, "HELD");

      // A serialize flushes the hold — but the post is refused, so the worker
      // never saw it and the data is still owed.
      control.sendSucceeds = false;
      await backend.serialize();
      expect(delivered.some((m) => m.type === "data" && m.data === "HELD")).toBe(false);

      // Dropping it here would silently lose output; it must still be waiting.
      control.sendSucceeds = true;
      await backend.serialize();
      expect(delivered.some((m) => m.type === "data" && m.data === "HELD")).toBe(true);
    });

    it("rebuilds at the new grid rather than merging output from two grids", () => {
      const { backend, control, delivered } = stubBackend();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      holdOutput(backend, "OLD-WIDTH");

      // The flush across the geometry boundary fails. Keeping the hold would
      // let post-resize output concatenate onto it — the host coalesces held
      // output into ONE string, so the merged blob would later parse at a
      // single grid, which is the corruption in a new disguise.
      control.sendSucceeds = false;
      backend.resize(120, 40);
      control.sendSucceeds = true;
      backend.feedChunk("NEW-WIDTH", { agentLive: false });

      // Nothing may be delivered that carries both grids' output.
      const merged = delivered.find(
        (m) => m.type === "data" && m.data.includes("OLD-WIDTH") && m.data.includes("NEW-WIDTH")
      );
      expect(merged).toBeUndefined();

      // And the recovery recreates the session at the grid actually requested,
      // not the one the dropped resize left behind.
      backend.resyncGeometry(120, 40);
      const creates = delivered.filter((m) => m.type === "create") as Array<{
        cols: number;
        rows: number;
      }>;
      expect(creates.length).toBeGreaterThan(0);
      expect(creates[creates.length - 1]).toMatchObject({ cols: 120, rows: 40 });
      consoleError.mockRestore();
    });

    it("recreates the session when the initial create never reached the worker", () => {
      const posted: HostToWorkerMessage[] = [];
      const control = { sendSucceeds: false };
      const pool: AnalysisPoolHost = {
        post: (_id, msg) => {
          if (control.sendSucceeds) posted.push(msg);
          return control.sendSucceeds;
        },
        request: () => Promise.resolve(null),
        unregister: () => {},
      };
      const backend = new WorkerAnalysisBackend(
        { terminalId: "t1", cols: 80, rows: 24, scrollback: 1000, restore: false, spawnedAt: 1 },
        makeDelegate(),
        pool
      );
      backend.init();

      // The worker has no session for this terminal at all, so an
      // `ensure-geometry` would be routed nowhere and repair nothing.
      control.sendSucceeds = true;
      backend.resyncGeometry(80, 24);
      expect(posted.filter((m) => m.type === "ensure-geometry")).toHaveLength(0);
      expect(posted.filter((m) => m.type === "create")).toHaveLength(1);
    });

    it("retries a dropped resize on the next re-assert of the same grid", () => {
      const { backend, control, posted } = stubBackend();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      control.sendSucceeds = false;
      backend.resize(120, 40);
      control.sendSucceeds = true;

      // Same grid re-asserted. Without tracking the dropped post this looks
      // like a no-op and the mirror stays diverged forever.
      backend.resyncGeometry(120, 40);
      expect(posted.filter((m) => m.type === "ensure-geometry")).toHaveLength(1);

      // Now that a geometry post has landed, further re-asserts are free.
      backend.resyncGeometry(120, 40);
      expect(posted.filter((m) => m.type === "ensure-geometry")).toHaveLength(1);
      consoleError.mockRestore();
    });

    it("re-asserts when the worker reports a grid the host did not ask for", () => {
      const { backend, posted } = stubBackend();
      backend.resize(120, 40);

      // Believed converged: nothing to do.
      backend.resyncGeometry(120, 40);
      expect(posted.some((m) => m.type === "ensure-geometry")).toBe(false);

      // The worker's own sample says otherwise — a rows-only split still
      // corrupts cursor addressing, so it must count.
      backend.noteMirrorGeometry(120, 24);
      backend.resyncGeometry(120, 40);
      expect(posted.filter((m) => m.type === "ensure-geometry")).toHaveLength(1);
    });
  });

  describe("mode reset ordering (#17328)", () => {
    const RESET = "\x1b[!p";

    it("parses behind output still held under flow control", () => {
      const { backend, delivered } = stubBackend();
      holdOutput(backend, "\x1b[?2004h");

      expect(backend.feedModeReset(RESET)).toBe(true);

      // Overtaking the hold would let the program's own `?2004h` land after
      // the reset and put the cleared mode back in the mirror.
      const heldIndex = delivered.findIndex((m) => m.type === "data" && m.data === "\x1b[?2004h");
      const resetIndex = delivered.findIndex((m) => m.type === "prelude" && m.data === RESET);
      expect(heldIndex).toBeGreaterThanOrEqual(0);
      expect(resetIndex).toBeGreaterThan(heldIndex);
    });

    it("writes nothing when the hold can't reach the worker first", () => {
      const { backend, control, posted } = stubBackend();
      holdOutput(backend, "HELD");

      control.sendSucceeds = false;
      expect(backend.feedModeReset(RESET)).toBe(false);
      control.sendSucceeds = true;

      // Not even attempted: a reset posted past an undelivered hold would parse
      // ahead of output the pane has already shown.
      expect(posted.some((m) => m.type === "prelude")).toBe(false);
    });

    it("refuses, and keeps reporting the program's paste mode, when the reset itself can't be posted", () => {
      const { backend, control, posted } = stubBackend();
      backend.handleWorkerEvent({
        type: "viewport",
        terminalId: "t1",
        lines: [],
        cursorLine: null,
        bracketedPasteMode: true,
      });

      control.sendSucceeds = false;
      expect(backend.feedModeReset(RESET)).toBe(false);

      expect(posted.some((m) => m.type === "prelude" && m.data === RESET)).toBe(true);
      expect(backend.isBracketedPasteMode()).toBe(true);
    });

    it("stops reporting bracketed paste as soon as the reset is accepted", () => {
      const { backend } = stubBackend();
      backend.handleWorkerEvent({
        type: "viewport",
        terminalId: "t1",
        lines: [],
        cursorLine: null,
        bracketedPasteMode: true,
      });
      expect(backend.isBracketedPasteMode()).toBe(true);

      backend.feedModeReset(RESET);

      expect(backend.isBracketedPasteMode()).toBe(false);
    });
  });
});

describe("WorkerAnalysisBackend process-state mirror (#17043)", () => {
  type ProcessState = { hasActiveChildren: boolean; cpuUsage: number };

  afterEach(() => {
    vi.useRealTimers();
  });

  function processStateBackend(initial: ProcessState | null) {
    const delivered: HostToWorkerMessage[] = [];
    const control = { sendSucceeds: true };
    let current = initial;
    const listeners = new Set<() => void>();
    const getProcessState = vi.fn(() => current);
    const delegate: WorkerAnalysisDelegate = {
      ...makeDelegate(),
      getProcessState,
      onProcessTreeRefresh: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const pool: AnalysisPoolHost = {
      post: (_id, msg) => {
        if (control.sendSucceeds) delivered.push(msg);
        return control.sendSucceeds;
      },
      request: () => Promise.resolve(null),
      unregister: () => {},
    };
    const backend = new WorkerAnalysisBackend(makeSpec("t1"), delegate, pool);
    backend.init();
    return {
      backend,
      control,
      listeners,
      getProcessState,
      delivered,
      pushes: () =>
        delivered.filter((m) => m.type === "process-state") as Array<
          Extract<HostToWorkerMessage, { type: "process-state" }>
        >,
      refresh: () => {
        for (const listener of Array.from(listeners)) listener();
      },
      setState: (next: ProcessState | null) => {
        current = next;
      },
    };
  }

  const monitor = { agentId: "claude", initialState: "idle", skipInitialStateEmit: false } as const;

  it("pushes the first reading, then only readings that changed", () => {
    const { backend, pushes, refresh, setState, delivered, getProcessState } = processStateBackend({
      hasActiveChildren: true,
      cpuUsage: 0,
    });
    backend.startMonitor(monitor);
    expect(delivered.find((m) => m.type === "monitor-start")).toMatchObject({
      hasProcessValidator: true,
    });
    // One read answers both the validator flag and the first push.
    expect(getProcessState).toHaveBeenCalledTimes(1);
    // The worker's own default is {true, 0}; the first push still goes.
    expect(pushes()).toHaveLength(1);

    refresh();
    refresh();
    expect(pushes()).toHaveLength(1);

    setState({ hasActiveChildren: true, cpuUsage: 12.5 });
    refresh();
    setState({ hasActiveChildren: false, cpuUsage: 12.5 });
    refresh();
    refresh();
    expect(pushes().map((m) => [m.hasActiveChildren, m.cpuUsage])).toEqual([
      [true, 0],
      [true, 12.5],
      [false, 12.5],
    ]);
  });

  it("does no process-state work between census refreshes", async () => {
    vi.useFakeTimers();
    const { backend, pushes, getProcessState } = processStateBackend({
      hasActiveChildren: false,
      cpuUsage: 0,
    });
    backend.startMonitor(monitor);
    getProcessState.mockClear();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(getProcessState).not.toHaveBeenCalled();
    expect(pushes()).toHaveLength(1);
    backend.release();
  });

  it("never subscribes when the host has no validator to mirror", () => {
    const { backend, listeners, delivered } = processStateBackend(null);
    backend.startMonitor(monitor);

    expect(listeners.size).toBe(0);
    expect(delivered.find((m) => m.type === "monitor-start")).toMatchObject({
      hasProcessValidator: false,
    });
    expect(delivered.some((m) => m.type === "process-state")).toBe(false);
  });

  it("retries an undelivered reading on the next refresh", () => {
    const { backend, control, pushes, refresh, setState } = processStateBackend({
      hasActiveChildren: true,
      cpuUsage: 0,
    });
    backend.startMonitor(monitor);
    setState({ hasActiveChildren: false, cpuUsage: 0 });
    control.sendSucceeds = false;
    refresh();
    control.sendSucceeds = true;

    refresh();

    expect(pushes().map((m) => m.hasActiveChildren)).toEqual([true, false]);
  });

  it("starts each monitor and each rebuilt slot from a fresh push", () => {
    const { backend, listeners, pushes } = processStateBackend({
      hasActiveChildren: false,
      cpuUsage: 3,
    });
    backend.startMonitor(monitor);
    backend.stopMonitor();
    expect(listeners.size).toBe(0);

    backend.startMonitor(monitor);
    expect(listeners.size).toBe(1);
    expect(pushes()).toHaveLength(2);

    // The replacement session starts from its own default, whatever the old one held.
    backend.handleWorkerLost();
    expect(listeners.size).toBe(1);
    expect(pushes()).toHaveLength(3);
  });

  it.each([
    ["release", (b: WorkerAnalysisBackend) => b.release()],
    ["detach", (b: WorkerAnalysisBackend) => b.handleDetached()],
  ] as const)("drops its census subscription on %s", (_label, end) => {
    const { backend, listeners, pushes, refresh, setState } = processStateBackend({
      hasActiveChildren: true,
      cpuUsage: 0,
    });
    backend.startMonitor(monitor);
    expect(listeners.size).toBe(1);

    end(backend);
    setState({ hasActiveChildren: false, cpuUsage: 50 });
    refresh();

    expect(listeners.size).toBe(0);
    expect(pushes()).toHaveLength(1);
  });
});

describe("WorkerAnalysisBackend history marks (#18366)", () => {
  function markingBackend() {
    let latest = 0;
    const pool: AnalysisPoolHost = {
      post: () => true,
      request: (_id, op, read) => {
        if (op === "serialize") {
          latest++;
          return Promise.resolve({
            data: "screen",
            cols: 80,
            rows: 24,
            partial: true,
            continuation: { pendingEscapeTail: "" },
            historyMark: { token: latest, lines: 5 },
          });
        }
        if (op === "serialize-history") {
          // The worker keeps only the newest mark.
          return Promise.resolve(
            read?.historyMark === latest
              ? { data: "rows", cols: 80, rows: 24, historyLines: 5 }
              : null
          );
        }
        return Promise.resolve(null);
      },
      unregister: () => {},
    };
    const backend = new WorkerAnalysisBackend(makeSpec("t1"), makeDelegate(), pool);
    backend.init();
    return backend;
  }

  it("leaves a newer mark readable after a superseded token is refused", async () => {
    const backend = markingBackend();
    const first = await backend.serialize({ tailRows: 0, markHistory: true });
    const second = await backend.serialize({ tailRows: 0, markHistory: true });
    expect(await backend.serializeHistory(first!.historyMark!.token)).toBeNull();
    expect(await backend.serializeHistory(second!.historyMark!.token)).toMatchObject({
      historyLines: 5,
    });
    // Spent.
    expect(await backend.serializeHistory(second!.historyMark!.token)).toBeNull();
  });
});
