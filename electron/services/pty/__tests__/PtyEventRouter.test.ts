import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { routeHostEvent, type PtyEventRouterDeps } from "../PtyEventRouter.js";
import { events } from "../../events.js";
import type {
  PtyHostEvent,
  PtyHostSpawnOptions,
  SpawnResult,
} from "../../../../shared/types/pty-host.js";

interface BrokerCall {
  requestId: string;
  result: unknown;
}

function makeDeps(
  overrides: Partial<PtyEventRouterDeps> = {},
  callbackOverrides: {
    onTerminalPid?: (id: string, pid: number, launchGeneration?: number) => void;
  } = {}
): {
  deps: PtyEventRouterDeps;
  emitter: EventEmitter;
  brokerCalls: BrokerCall[];
  state: PtyEventRouterDeps["state"];
  callbacks: {
    onReadyCount: number;
    onPongCount: number;
    trashIdsRemoved: string[];
    terminalPidCalls: Array<{ id: string; pid: number }>;
  };
} {
  const emitter = new EventEmitter();
  const brokerCalls: BrokerCall[] = [];
  const state: PtyEventRouterDeps["state"] = {
    pendingSpawns: new Map(),
    pendingKillCount: new Map(),
    terminalPids: new Map(),
  };
  const callbacks = {
    onReadyCount: 0,
    onPongCount: 0,
    trashIdsRemoved: [] as string[],
    terminalPidCalls: [] as Array<{ id: string; pid: number }>,
  };
  const deps: PtyEventRouterDeps = {
    isDisposed: () => false,
    broker: {
      resolve: <T>(requestId: string, result: T) => {
        brokerCalls.push({ requestId, result });
        return true;
      },
    },
    emitter,
    state,
    callbacks: {
      onReady: () => {
        callbacks.onReadyCount++;
      },
      onPong: () => {
        callbacks.onPongCount++;
      },
      onTerminalRemovedFromTrash: (id) => {
        callbacks.trashIdsRemoved.push(id);
      },
      onTerminalPid:
        callbackOverrides.onTerminalPid ??
        ((id, pid) => {
          callbacks.terminalPidCalls.push({ id, pid });
        }),
    },
    logWarn: vi.fn(),
    ...overrides,
  };
  return { deps, emitter, brokerCalls, state, callbacks };
}

describe("routeHostEvent", () => {
  afterEach(() => {
    events.removeAllListeners();
  });

  it("returns true and skips routing when disposed", () => {
    const { deps, emitter } = makeDeps({ isDisposed: () => true });
    const dataListener = vi.fn();
    emitter.on("data", dataListener);

    const handled = routeHostEvent({ type: "data", id: "t1", data: "hello" }, deps);

    expect(handled).toBe(true);
    expect(dataListener).not.toHaveBeenCalled();
  });

  it("forwards heap, external, and worker-isolate memory on host-memory-warning", () => {
    const { deps, emitter } = makeDeps();
    const warningListener = vi.fn();
    emitter.on("host-memory-warning", warningListener);

    const handled = routeHostEvent(
      {
        type: "host-memory-warning",
        isWarning: true,
        utilizationPercent: 75,
        heapMb: 300,
        externalMb: 276,
        workerHeapMb: 120,
        workerExternalMb: 90,
        timestamp: 1000,
      } as PtyHostEvent,
      deps
    );

    expect(handled).toBe(true);
    expect(warningListener).toHaveBeenCalledWith({
      isWarning: true,
      utilizationPercent: 75,
      heapMb: 300,
      externalMb: 276,
      workerHeapMb: 120,
      workerExternalMb: 90,
      timestamp: 1000,
    });
  });

  it("delegates domain events to bridgePtyEvent first", () => {
    const { deps } = makeDeps();
    const agentStateEvents: unknown[] = [];
    events.on("agent:state-changed", (payload) => {
      agentStateEvents.push(payload);
    });

    const handled = routeHostEvent(
      {
        type: "agent-state",
        id: "t1",
        state: "working",
        previousState: "idle",
        timestamp: 1000,
        trigger: "activity",
        confidence: 1,
      } as PtyHostEvent,
      deps
    );

    expect(handled).toBe(true);
    expect(agentStateEvents).toHaveLength(1);
  });

  it("emits transport-level data/exit/error events on the emitter", () => {
    const { deps, emitter } = makeDeps();
    const dataListener = vi.fn();
    const exitListener = vi.fn();
    const errorListener = vi.fn();
    emitter.on("data", dataListener);
    emitter.on("exit", exitListener);
    emitter.on("error", errorListener);

    routeHostEvent({ type: "data", id: "t1", data: "x" }, deps);
    routeHostEvent({ type: "exit", id: "t1", exitCode: 0 }, deps);
    routeHostEvent({ type: "error", id: "t1", error: "boom" }, deps);

    expect(dataListener).toHaveBeenCalledWith("t1", "x");
    expect(exitListener).toHaveBeenCalledWith("t1", 0, undefined, undefined);
    expect(errorListener).toHaveBeenCalledWith("t1", "boom");
  });

  it("forwards a session-preserving teardown's mark with the exit (#13841)", () => {
    const { deps, emitter } = makeDeps();
    const exitListener = vi.fn();
    emitter.on("exit", exitListener);

    routeHostEvent(
      { type: "exit", id: "t1", exitCode: 0, signal: 15, preserveSession: true },
      deps
    );

    expect(exitListener).toHaveBeenCalledExactlyOnceWith("t1", 0, 15, true);
  });

  it("forwards the host's delivered-view list on a data event (#12557)", () => {
    // Main uses it to drop the views that already read the chunk off their
    // MessagePort, so the cached duplicate the fallback exists for is the only
    // one that parses it. Dropping the list here would double-deliver instead.
    const { deps, emitter } = makeDeps();
    const dataListener = vi.fn();
    emitter.on("data", dataListener);

    routeHostEvent({ type: "data", id: "t1", data: "x", portDeliveredWebContentsIds: [303] }, deps);

    expect(dataListener).toHaveBeenCalledWith("t1", "x", {
      portDeliveredWebContentsIds: [303],
      portRecoveryWebContentsId: undefined,
    });
  });

  it("forwards a port-flush recovery view on a data event (#12557)", () => {
    const { deps, emitter } = makeDeps();
    const dataListener = vi.fn();
    emitter.on("data", dataListener);

    routeHostEvent({ type: "data", id: "t1", data: "x", portRecoveryWebContentsId: 202 }, deps);

    expect(dataListener).toHaveBeenCalledWith("t1", "x", {
      portDeliveredWebContentsIds: undefined,
      portRecoveryWebContentsId: 202,
    });
  });

  it("forwards that the host answers a chunk's queries (#18367)", () => {
    const { deps, emitter } = makeDeps();
    const dataListener = vi.fn();
    emitter.on("data", dataListener);

    routeHostEvent({ type: "data", id: "t1", data: "x", streamEnd: 9, hostAnswers: true }, deps);

    expect(dataListener).toHaveBeenCalledWith(
      "t1",
      "x",
      {
        portDeliveredWebContentsIds: undefined,
        portRecoveryWebContentsId: undefined,
        hostAnswers: true,
      },
      9
    );
  });

  it("forwards a port-disconnected notice so Main can drop its holder (#12557)", () => {
    // Main uses it to stop treating that window's view as reachable by
    // MessagePort; without it a failed port leaves the view ineligible for the
    // IPC fallback it now depends on.
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    emitter.on("port-disconnected", listener);

    routeHostEvent({ type: "port-disconnected", windowId: 4, reason: "postMessage-error" }, deps);

    expect(listener).toHaveBeenCalledWith(4, "postMessage-error", undefined);
  });

  it("re-emits an answer typed over a MessagePort, which Main never saw", () => {
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    emitter.on("terminal-input", listener);

    routeHostEvent({ type: "terminal-input", id: "t1", answer: "submit" }, deps);

    expect(listener).toHaveBeenCalledWith("t1", { answer: "submit" });
  });

  it("forwards the departing holder id so Main can identity-match the clear (#12557)", () => {
    // A port-replace teardown reaches Main after the replacement holder is
    // already registered; without the departing identity Main cannot tell the
    // two apart and wipes the live record.
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    emitter.on("port-disconnected", listener);

    routeHostEvent(
      { type: "port-disconnected", windowId: 4, reason: "port-replace", holderWebContentsId: 101 },
      deps
    );

    expect(listener).toHaveBeenCalledWith(4, "port-replace", 101);
  });

  it("emits submit-status as a single typed payload, not an error string", () => {
    // #11875. The state has to survive the host->Main hop as a closed union the
    // renderer can switch on; folding it into the `error` string carrier is
    // exactly what this event exists to avoid.
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    const errorListener = vi.fn();
    emitter.on("submit-status", listener);
    emitter.on("error", errorListener);

    routeHostEvent({ type: "submit-status", id: "t1", state: "slow" }, deps);
    routeHostEvent({ type: "submit-status", id: "t1", state: "settled" }, deps);

    expect(listener).toHaveBeenNthCalledWith(1, { id: "t1", state: "slow" });
    expect(listener).toHaveBeenNthCalledWith(2, { id: "t1", state: "settled" });
    expect(errorListener).not.toHaveBeenCalled();
  });

  it("hands a written first prompt to PtyClient and nowhere else (#15521)", () => {
    const { deps, emitter } = makeDeps();
    const onFirstPromptWritten = vi.fn();
    deps.callbacks.onFirstPromptWritten = onFirstPromptWritten;
    const emit = vi.spyOn(emitter, "emit");
    const firstPrompt = { text: "Fix the login bug", via: "send" as const, at: 5 };

    routeHostEvent(
      { type: "first-prompt-written", id: "t1", launchGeneration: 3, firstPrompt },
      deps
    );

    expect(onFirstPromptWritten).toHaveBeenCalledWith("t1", 3, firstPrompt);
    expect(emit).not.toHaveBeenCalled();
  });

  it("calls onReady when the host emits ready", () => {
    const { deps, callbacks } = makeDeps();
    routeHostEvent({ type: "ready" }, deps);
    expect(callbacks.onReadyCount).toBe(1);
  });

  it("calls onPong when the host emits pong", () => {
    const { deps, callbacks } = makeDeps();
    routeHostEvent({ type: "pong" }, deps);
    expect(callbacks.onPongCount).toBe(1);
  });

  it("decrements pendingKillCount on exit when a kill was queued", () => {
    const { deps, state } = makeDeps();
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24 } as PtyHostSpawnOptions);
    state.pendingKillCount.set("t1", 2);
    state.terminalPids.set("t1", 999);

    routeHostEvent({ type: "exit", id: "t1", exitCode: 0 }, deps);

    expect(state.pendingKillCount.get("t1")).toBe(1);
    // pendingSpawns NOT cleared — kill was queued
    expect(state.pendingSpawns.has("t1")).toBe(true);
    expect(state.terminalPids.has("t1")).toBe(false);
  });

  it("clears pendingSpawns on exit when no kill was queued", () => {
    const { deps, state } = makeDeps();
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24 } as PtyHostSpawnOptions);

    routeHostEvent({ type: "exit", id: "t1", exitCode: 0 }, deps);

    expect(state.pendingSpawns.has("t1")).toBe(false);
  });

  it("reports whether the host kept the entry, after the pending spawn settles and before the public exit (#16811)", () => {
    const { deps, emitter, state } = makeDeps();
    const order: string[] = [];
    deps.callbacks.onCurrentExit = (id, preserved) =>
      order.push(`current:${id}:${preserved}:${state.pendingSpawns.has(id)}`);
    emitter.on("exit", (id: string) => order.push(`exit:${id}`));
    state.pendingSpawns.set("kept", { cwd: "/", cols: 80, rows: 24 });
    state.pendingSpawns.set("dropped", { cwd: "/", cols: 80, rows: 24 });

    routeHostEvent({ type: "exit", id: "kept", exitCode: 0, preserved: true }, deps);
    routeHostEvent({ type: "exit", id: "dropped", exitCode: 1 }, deps);

    expect(order).toEqual([
      "current:kept:true:false",
      "exit:kept",
      "current:dropped:false:false",
      "exit:dropped",
    ]);
  });

  it("keeps a superseded exit away from the current incarnation's exit callback (#16811)", () => {
    const { deps, state } = makeDeps();
    const onCurrentExit = vi.fn();
    deps.callbacks.onCurrentExit = onCurrentExit;
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24, launchGeneration: 2 });

    routeHostEvent(
      { type: "exit", id: "t1", exitCode: 0, launchGeneration: 1, preserved: true },
      deps
    );

    expect(onCurrentExit).not.toHaveBeenCalled();
  });

  it("hands a host's entry removal to its callback without a public event (#16811)", () => {
    const { deps, emitter } = makeDeps();
    const onTerminalRemoved = vi.fn();
    deps.callbacks.onTerminalRemoved = onTerminalRemoved;
    const emitted = vi.spyOn(emitter, "emit");

    expect(routeHostEvent({ type: "terminal-removed", id: "t1" }, deps)).toBe(true);

    expect(onTerminalRemoved).toHaveBeenCalledExactlyOnceWith("t1");
    expect(emitted).not.toHaveBeenCalled();
  });

  it.each([0, 1])("preserves a successor on a stale exit with %i pending kills", (killCount) => {
    const { deps, emitter, state, callbacks } = makeDeps();
    const successor: PtyHostSpawnOptions = { cwd: "/", cols: 80, rows: 24, launchGeneration: 2 };
    state.pendingSpawns.set("t1", successor);
    state.terminalPids.set("t1", 999);
    if (killCount > 0) state.pendingKillCount.set("t1", killCount);
    const onExit = vi.fn();
    const recordExit = vi.fn();
    emitter.on("exit", onExit);
    deps.callbacks.onTerminalExit = recordExit;

    routeHostEvent(
      { type: "exit", id: "t1", exitCode: 0, launchGeneration: 1, spawnedAt: 100 },
      deps
    );

    expect(state.pendingSpawns.get("t1")).toBe(successor);
    expect(state.terminalPids.get("t1")).toBe(999);
    expect(state.pendingKillCount.has("t1")).toBe(false);
    expect(callbacks.trashIdsRemoved).toEqual([]);
    expect(onExit).not.toHaveBeenCalled();
    // The superseded incarnation's exit still reaches main, named by its spawn
    // time, and as stopped: a successor replaced it, so its status isn't its own.
    expect(recordExit).toHaveBeenCalledExactlyOnceWith("t1", 0, 1, undefined, 100, true);

    routeHostEvent(
      { type: "exit", id: "t1", exitCode: 0, signal: 9, launchGeneration: 2, spawnedAt: 200 },
      deps
    );

    expect(state.pendingSpawns.has("t1")).toBe(false);
    expect(state.terminalPids.has("t1")).toBe(false);
    expect(callbacks.trashIdsRemoved).toEqual(["t1"]);
    expect(onExit).toHaveBeenCalledExactlyOnceWith("t1", 0, 9, undefined);
    expect(recordExit).toHaveBeenLastCalledWith("t1", 0, 2, 9, 200, false);
  });

  it("marks an exit a kill was asked for as stopped, and one that came by itself as not (#16202)", () => {
    const { deps, state } = makeDeps();
    const recordExit = vi.fn();
    deps.callbacks.onTerminalExit = recordExit;
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24 });

    routeHostEvent({ type: "exit", id: "t1", exitCode: 0, spawnedAt: 100 }, deps);
    expect(recordExit).toHaveBeenLastCalledWith("t1", 0, undefined, undefined, 100, false);

    state.pendingKillCount.set("t2", 1);
    routeHostEvent({ type: "exit", id: "t2", exitCode: 0, spawnedAt: 200 }, deps);
    expect(recordExit).toHaveBeenLastCalledWith("t2", 0, undefined, undefined, 200, true);
  });

  it("hands a host-replaced incarnation's exit to main as its facts alone (#15976)", () => {
    const { deps, emitter, state, callbacks } = makeDeps();
    const successor: PtyHostSpawnOptions = { cwd: "/", cols: 80, rows: 24, launchGeneration: 2 };
    state.pendingSpawns.set("t1", successor);
    state.pendingKillCount.set("t1", 1);
    state.terminalPids.set("t1", 999);
    const onExit = vi.fn();
    const facts = vi.fn();
    const recordExit = vi.fn();
    emitter.on("exit", onExit);
    emitter.on("incarnation-exit", facts);
    deps.callbacks.onTerminalExit = recordExit;
    const onCurrentExit = vi.fn();
    deps.callbacks.onCurrentExit = onCurrentExit;

    routeHostEvent(
      {
        type: "superseded-exit",
        id: "t1",
        exitCode: 143,
        signal: 15,
        launchGeneration: 1,
        spawnedAt: 100,
      },
      deps
    );

    expect(facts).toHaveBeenCalledExactlyOnceWith({
      terminalId: "t1",
      spawnedAt: 100,
      exitCode: 143,
      signal: 15,
      stopped: true,
    });
    expect(onExit).not.toHaveBeenCalled();
    expect(recordExit).not.toHaveBeenCalled();
    expect(onCurrentExit).not.toHaveBeenCalled();
    expect(state.pendingSpawns.get("t1")).toBe(successor);
    expect(state.pendingKillCount.get("t1")).toBe(1);
    expect(state.terminalPids.get("t1")).toBe(999);
    expect(callbacks.trashIdsRemoved).toEqual([]);
  });

  it("removes the pendingKillCount entry once it reaches zero", () => {
    const { deps, state } = makeDeps();
    state.pendingKillCount.set("t1", 1);

    routeHostEvent({ type: "exit", id: "t1", exitCode: 0 }, deps);

    expect(state.pendingKillCount.has("t1")).toBe(false);
  });

  it("resolves broker for snapshot events", () => {
    const { deps, brokerCalls } = makeDeps();
    routeHostEvent({ type: "snapshot", id: "t1", requestId: "req-1", snapshot: null }, deps);
    expect(brokerCalls).toEqual([{ requestId: "req-1", result: null }]);
  });

  it("resolves broker with terminalIds default for terminals-for-project", () => {
    const { deps, brokerCalls } = makeDeps();
    routeHostEvent(
      { type: "terminals-for-project", requestId: "req-2", terminalIds: ["a", "b"] },
      deps
    );
    expect(brokerCalls).toEqual([{ requestId: "req-2", result: ["a", "b"] }]);
  });

  it("resolves broker with a project's terminal records, defaulting to none", () => {
    const { deps, brokerCalls } = makeDeps();
    const record = { id: "a", projectId: "p1", kind: "terminal" } as never;
    routeHostEvent({ type: "project-terminals", requestId: "req-3", terminals: [record] }, deps);
    routeHostEvent(
      { type: "project-terminals", requestId: "req-4" } as unknown as Parameters<
        typeof routeHostEvent
      >[0],
      deps
    );
    expect(brokerCalls).toEqual([
      { requestId: "req-3", result: [record] },
      { requestId: "req-4", result: [] },
    ]);
  });

  it("preserves the legacy terminalTypes fallback shape on missing project-stats", () => {
    const { deps, brokerCalls } = makeDeps();
    routeHostEvent(
      // Force a missing-stats path by spreading a partial shape — the runtime can
      // observe `event.stats === undefined` even though the type forbids it.
      {
        type: "project-stats",
        requestId: "req-ps",
        stats: undefined as unknown as {
          terminalCount: number;
          processIds: number[];
          detectedAgents: Record<string, number>;
        },
      },
      deps
    );
    expect(brokerCalls[0]?.result).toEqual({
      terminalCount: 0,
      processIds: [],
      terminalTypes: {},
    });
  });

  it("normalizes the host's detectedAgents map to the public terminalTypes shape", () => {
    // Regression for #11282 phase 5: the host emits the per-agent map as
    // `detectedAgents`, but PtyClient's public stats type (and the relocation
    // preview) read `terminalTypes`. Without normalization here the map arrives
    // as `undefined` and the continuity breakdown is silently empty.
    const { deps, brokerCalls } = makeDeps();
    routeHostEvent(
      {
        type: "project-stats",
        requestId: "req-ps2",
        stats: {
          terminalCount: 3,
          processIds: [11, 22],
          detectedAgents: { claude: 2, terminal: 1 },
        },
      },
      deps
    );
    expect(brokerCalls[0]?.result).toEqual({
      terminalCount: 3,
      processIds: [11, 22],
      terminalTypes: { claude: 2, terminal: 1 },
    });
  });

  it("ignores a non-positive terminal-pid without storing or notifying (#10787)", () => {
    const logWarn = vi.fn();
    const { deps, state, callbacks } = makeDeps({ logWarn });

    for (const pid of [0, -1]) {
      const handled = routeHostEvent({ type: "terminal-pid", id: "t1", pid }, deps);
      expect(handled).toBe(true);
    }

    expect(state.terminalPids.has("t1")).toBe(false);
    expect(callbacks.terminalPidCalls).toEqual([]);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("invalid terminal-pid"));
  });

  it("stores a valid terminal-pid arriving after a prior invalid one (#10787)", () => {
    const { deps, state, callbacks } = makeDeps();

    routeHostEvent({ type: "terminal-pid", id: "t1", pid: 0 }, deps);
    routeHostEvent({ type: "terminal-pid", id: "t1", pid: 777 }, deps);

    expect(state.terminalPids.get("t1")).toBe(777);
    expect(callbacks.terminalPidCalls).toEqual([{ id: "t1", pid: 777 }]);
  });

  it("retains a stored valid PID when later invalid events arrive (#10787)", () => {
    const { deps, state, callbacks } = makeDeps();

    routeHostEvent({ type: "terminal-pid", id: "t1", pid: 555 }, deps);
    for (const pid of [0, -1, NaN, Infinity]) {
      routeHostEvent({ type: "terminal-pid", id: "t1", pid }, deps);
    }

    expect(state.terminalPids.get("t1")).toBe(555);
    expect(callbacks.terminalPidCalls).toEqual([{ id: "t1", pid: 555 }]);
  });

  it("forwards the host-stamped launch generation to onTerminalPid (#13176)", () => {
    const onTerminalPid = vi.fn();
    const { deps } = makeDeps({}, { onTerminalPid });
    routeHostEvent({ type: "terminal-pid", id: "t1", pid: 4242, launchGeneration: 5 }, deps);
    expect(onTerminalPid).toHaveBeenCalledWith("t1", 4242, 5);
  });

  it("invokes onTerminalPid with id and pid after updating the state map (#7526)", () => {
    const { deps, state, callbacks } = makeDeps();
    routeHostEvent({ type: "terminal-pid", id: "t1", pid: 4242 }, deps);
    expect(state.terminalPids.get("t1")).toBe(4242);
    expect(callbacks.terminalPidCalls).toEqual([{ id: "t1", pid: 4242 }]);
  });

  it("swallows a throwing onTerminalPid and logs without breaking routing (#7526)", () => {
    const logWarn = vi.fn();
    const { deps, state } = makeDeps(
      { logWarn },
      {
        onTerminalPid: () => {
          throw new Error("boom");
        },
      }
    );

    const handled = routeHostEvent({ type: "terminal-pid", id: "t1", pid: 42 }, deps);

    expect(handled).toBe(true);
    expect(state.terminalPids.get("t1")).toBe(42);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("onTerminalPid threw"));
  });

  it("does not throw when onTerminalPid is omitted from callbacks", () => {
    const emitter = new EventEmitter();
    const state: PtyEventRouterDeps["state"] = {
      pendingSpawns: new Map(),
      pendingKillCount: new Map(),
      terminalPids: new Map(),
    };
    const deps: PtyEventRouterDeps = {
      isDisposed: () => false,
      broker: { resolve: () => true },
      emitter,
      state,
      callbacks: {
        onReady: () => {},
        onPong: () => {},
        onTerminalRemovedFromTrash: () => {},
      },
      logWarn: vi.fn(),
    };

    expect(() => routeHostEvent({ type: "terminal-pid", id: "t1", pid: 99 }, deps)).not.toThrow();
    expect(state.terminalPids.get("t1")).toBe(99);
  });

  it("emits spawn-result and clears pendingSpawns on failed spawn", () => {
    const { deps, emitter, state } = makeDeps();
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24 } as PtyHostSpawnOptions);
    const spawnListener = vi.fn();
    emitter.on("spawn-result", spawnListener);

    const failedResult: SpawnResult = {
      success: false,
      id: "t1",
      error: { code: "ENOENT", message: "shell not found" },
    };
    routeHostEvent({ type: "spawn-result", id: "t1", result: failedResult }, deps);

    expect(state.pendingSpawns.has("t1")).toBe(false);
    expect(spawnListener).toHaveBeenCalledWith("t1", failedResult);
  });

  it("emits spawn-result and keeps pendingSpawns intact on successful spawn", () => {
    const { deps, emitter, state } = makeDeps();
    state.pendingSpawns.set("t1", { cwd: "/", cols: 80, rows: 24 } as PtyHostSpawnOptions);
    const spawnListener = vi.fn();
    emitter.on("spawn-result", spawnListener);

    routeHostEvent(
      {
        type: "spawn-result",
        id: "t1",
        result: { success: true, id: "t1" },
      },
      deps
    );

    expect(state.pendingSpawns.has("t1")).toBe(true);
    expect(spawnListener).toHaveBeenCalled();
  });

  it.each(["elevated", "recovered"] as const)(
    "forwards a %s fd-growth transition without the discriminant",
    (state) => {
      const { deps, emitter } = makeDeps();
      const listener = vi.fn();
      emitter.on("fd-growth", listener);

      const payload = {
        state,
        hostPid: 4242,
        terminals: 25,
        pooledPtys: 2,
        pluginPtys: 1,
        analysisWorkers: 3,
        fdCount: 140,
        expectedFds: 62,
        baselineFds: 37,
        growth: 41,
        sustainedSamples: 3,
        sampleIntervalMs: 30000,
        episodeStartedAt: 900,
        ...(state === "elevated"
          ? {
              descriptorTypes: {
                charDevice: 30,
                socket: 4,
                fifo: 60,
                file: 40,
                directory: 4,
                other: 1,
                unavailable: 1,
              },
            }
          : {}),
        timestamp: 1000,
      };
      const handled = routeHostEvent({ type: "fd-growth", ...payload }, deps);

      expect(handled).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(payload);
    }
  );

  it("emits resource-metrics with timestamp", () => {
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    emitter.on("resource-metrics", listener);

    routeHostEvent(
      {
        type: "resource-metrics",
        metrics: { t1: { cpuPercent: 5, memoryKb: 1000, breakdown: [] } },
        timestamp: 12345,
      },
      deps
    );

    expect(listener).toHaveBeenCalledWith(
      { t1: { cpuPercent: 5, memoryKb: 1000, breakdown: [] } },
      12345
    );
  });

  it("forwards droppedBytes on data-loss terminal-status events", () => {
    const { deps, emitter } = makeDeps();
    const listener = vi.fn();
    emitter.on("terminal-status", listener);

    const handled = routeHostEvent(
      {
        type: "terminal-status",
        id: "t1",
        status: "data-loss",
        bufferUtilization: 100,
        droppedBytes: 2048,
        timestamp: 12345,
      } as PtyHostEvent,
      deps
    );

    expect(handled).toBe(true);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "t1",
        status: "data-loss",
        droppedBytes: 2048,
        bufferUtilization: 100,
        timestamp: 12345,
      })
    );
  });

  it("resolves a trim-state-result to its pending request (#11674)", () => {
    const { deps, brokerCalls } = makeDeps();

    const handled = routeHostEvent(
      {
        type: "trim-state-result",
        requestId: "trim-7",
        result: { trimmed: 3, skipped: 4 },
      } as PtyHostEvent,
      deps
    );

    expect(handled).toBe(true);
    expect(brokerCalls).toEqual([{ requestId: "trim-7", result: { trimmed: 3, skipped: 4 } }]);
  });

  it("resolves a session-captures-finished reply to its pending request (#12433)", () => {
    const { deps, brokerCalls } = makeDeps();

    const handled = routeHostEvent(
      {
        type: "session-captures-finished",
        requestId: "finish-3",
        result: { complete: false, pending: 1 },
      },
      deps
    );

    expect(handled).toBe(true);
    expect(brokerCalls).toEqual([
      { requestId: "finish-3", result: { complete: false, pending: 1 } },
    ]);
  });

  it("drops pause-duration entries for terminals its shard no longer owns (#17575)", () => {
    const { deps } = makeDeps({ isForeignTerminal: (id) => id === "moved" });
    const seen: unknown[] = [];
    events.on("terminal:reliability-metric", (payload) => seen.push(payload.perTerminalHeld));

    routeHostEvent(
      {
        type: "terminal-reliability-metric",
        payload: {
          terminalId: "resource-governor",
          metricType: "pause-duration-gauge",
          timestamp: 1,
          perTerminalHeld: [
            { terminalId: "own", heldDurationMs: 2000 },
            { terminalId: "moved", heldDurationMs: 3000 },
          ],
        },
      },
      deps
    );

    expect(seen).toEqual([[{ terminalId: "own", heldDurationMs: 2000 }]]);
  });

  it("logs and returns false for unknown event types", () => {
    const logWarn = vi.fn();
    const { deps } = makeDeps({ logWarn });
    const handled = routeHostEvent({ type: "totally-unknown" } as unknown as PtyHostEvent, deps);
    expect(handled).toBe(false);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("totally-unknown"));
  });
});
