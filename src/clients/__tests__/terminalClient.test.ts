import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TERMINAL_GRID_DIMENSION } from "@shared/types/terminal";

// Track IPC onData subscriptions so we can simulate IPC data delivery
type IpcDataHandler = (data: string | Uint8Array, streamEnd?: number) => void;
const ipcOnDataHandlers: Array<{ id: string; cb: IpcDataHandler }> = [];
const ipcOnDataCleanups: Array<() => void> = [];

const mockElectronTerminal = {
  onData: vi.fn((id: string, cb: IpcDataHandler) => {
    const entry = { id, cb };
    ipcOnDataHandlers.push(entry);
    const cleanup = () => {
      const idx = ipcOnDataHandlers.indexOf(entry);
      if (idx >= 0) ipcOnDataHandlers.splice(idx, 1);
    };
    ipcOnDataCleanups.push(cleanup);
    return cleanup;
  }),
  spawn: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
  submit: vi.fn(),
  sendKey: vi.fn(),
  kill: vi.fn(),
  trash: vi.fn(),
  restore: vi.fn(),
  onExit: vi.fn(() => () => {}),
  onAgentStateChanged: vi.fn(() => () => {}),
  onAgentDetected: vi.fn(() => () => {}),
  onAgentExited: vi.fn(() => () => {}),
  onActivity: vi.fn(() => () => {}),
  onTrashed: vi.fn(() => () => {}),
  onRestored: vi.fn(() => () => {}),
  setActivityTier: vi.fn(),
  wake: vi.fn(),
  acknowledgeData: vi.fn(),
  getForProject: vi.fn(),
  reconnect: vi.fn(),
  replayHistory: vi.fn(),
  getSerializedState: vi.fn(),
  getSerializedStates: vi.fn(),
  getSharedBuffers: vi.fn(),
  forceResume: vi.fn(),
  onStatus: vi.fn(() => () => {}),
  onBackendCrashed: vi.fn(() => () => {}),
  onBackendRecovering: vi.fn(() => () => {}),
  onBackendReady: vi.fn(() => () => {}),
  onSpawnResult: vi.fn(() => () => {}),
  onReduceScrollback: vi.fn(() => () => {}),
  onRestoreScrollback: vi.fn(() => () => {}),
  restartService: vi.fn(),
};

// Each test re-imports terminalClient fresh via vi.resetModules()
let terminalClient: typeof import("../terminalClient").terminalClient;

// Store window.addEventListener calls so we can fire them
let windowMessageListeners: Array<(e: MessageEvent) => void> = [];

const typedGlobal = globalThis as unknown as Record<string, unknown>;

function fireWindowMessage(data: Record<string, unknown>, ports?: MessagePort[]) {
  const event = {
    data,
    ports: ports || [],
    source: typedGlobal.window,
    origin: "http://localhost",
  } as unknown as MessageEvent;
  for (const listener of windowMessageListeners) {
    listener(event);
  }
}

describe("terminalClient MessagePort data routing", () => {
  beforeEach(async () => {
    vi.resetModules();
    ipcOnDataHandlers.length = 0;
    ipcOnDataCleanups.length = 0;
    windowMessageListeners = [];

    // Set up minimal window mock
    const windowMock = {
      top: null as unknown,
      electron: { terminal: mockElectronTerminal },
      location: { origin: "http://localhost", protocol: "http:" },
      postMessage: vi.fn(),
      addEventListener: vi.fn((type: string, handler: (e: MessageEvent) => void) => {
        if (type === "message") windowMessageListeners.push(handler);
      }),
    };
    // window.top must === window for the guard
    windowMock.top = windowMock;
    typedGlobal.window = windowMock;

    vi.clearAllMocks();

    const mod = await import("../terminalClient");
    terminalClient = mod.terminalClient;
  });

  afterEach(() => {
    delete typedGlobal.window;
  });

  function acquirePort(): MessagePort {
    const mc = new MessageChannel();
    const port = mc.port1;

    // Simulate token then port delivery (normal order)
    const token = "test-token-" + Math.random();
    fireWindowMessage({ type: "terminal-port-token", token });
    fireWindowMessage({ type: "terminal-port", token }, [mc.port2]);

    return port;
  }

  it("announces readiness after installing the MessagePort listener", () => {
    const windowMock = typedGlobal.window as { postMessage: ReturnType<typeof vi.fn> };

    expect(windowMock.postMessage).toHaveBeenCalledWith(
      { type: "terminal-port-ready" },
      "http://localhost"
    );
    expect(windowMessageListeners).toHaveLength(1);
  });

  it("dispatches MessagePort data to onData callbacks", () => {
    const port = acquirePort();
    const received: string[] = [];

    terminalClient.onData("term-1", (data) => {
      received.push(typeof data === "string" ? data : new TextDecoder().decode(data));
    });

    // Simulate pty-host sending data over the port
    port.postMessage({ type: "data", id: "term-1", data: "hello world", bytes: 11 });

    // MessageChannel is async — use a small delay
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received).toContain("hello world");
        resolve();
      }, 50);
    });
  });

  it("delivers IPC data even when MessagePort is connected (pty-host ensures single path via visualWritten)", () => {
    acquirePort();
    const received: string[] = [];

    terminalClient.onData("term-1", (data) => {
      received.push(typeof data === "string" ? data : "binary");
    });

    // Simulate IPC data delivery
    const handler = ipcOnDataHandlers.find((h) => h.id === "term-1");
    expect(handler).toBeDefined();
    handler!.cb("ipc-data");

    // IPC data is delivered because pty-host ensures each chunk is sent through exactly
    // ONE visual path (MessagePort, SAB, or IPC) via a visualWritten flag, preventing double delivery.
    // Previously IPC was suppressed here, but that caused data loss during project switch when
    // the pty-host routed through IPC instead of MessagePort due to windowProjectMap latency.
    expect(received).toEqual(["ipc-data"]);
  });

  it("delivers IPC data when no MessagePort is connected", () => {
    const received: string[] = [];

    terminalClient.onData("term-1", (data) => {
      received.push(typeof data === "string" ? data : "binary");
    });

    // Simulate IPC data delivery (no port acquired)
    const handler = ipcOnDataHandlers.find((h) => h.id === "term-1");
    expect(handler).toBeDefined();
    handler!.cb("ipc-data");

    expect(received).toEqual(["ipc-data"]);
  });

  it("hands an IPC chunk's stream offset to the subscriber, and none when it carries none (#16259)", () => {
    const callback = vi.fn();
    terminalClient.onData("term-1", callback);

    const handler = ipcOnDataHandlers.find((h) => h.id === "term-1");
    handler!.cb("fenced", 42);
    handler!.cb("unfenced");

    expect(callback.mock.calls).toStrictEqual([["fenced", 42], ["unfenced"]]);
  });

  it("cleans up callback registry on unsubscribe", () => {
    acquirePort();
    const received: string[] = [];

    const unsub = terminalClient.onData("term-1", (data) => {
      received.push(typeof data === "string" ? data : "binary");
    });

    unsub();

    // IPC handler should also be cleaned up
    const handler = ipcOnDataHandlers.find((h) => h.id === "term-1");
    expect(handler).toBeUndefined();
  });

  it("buffers early MessagePort data and flushes on onData registration", () => {
    const port = acquirePort();

    // Send data BEFORE any onData callback is registered
    port.postMessage({ type: "data", id: "term-early", data: "chunk-1", bytes: 7 });
    port.postMessage({ type: "data", id: "term-early", data: "chunk-2", bytes: 7 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        // Now register a callback — buffered data should flush immediately
        const received: string[] = [];
        terminalClient.onData("term-early", (data) => {
          received.push(typeof data === "string" ? data : new TextDecoder().decode(data));
        });

        expect(received).toEqual(["chunk-1", "chunk-2"]);
        resolve();
      }, 50);
    });
  });

  it("drops in-flight chunks for a killed id instead of re-creating its early buffer", async () => {
    const port = acquirePort();
    port.postMessage({ type: "data", id: "term-dead", data: "before", bytes: 6 });
    await new Promise((r) => setTimeout(r, 30));

    void terminalClient.kill("term-dead");
    port.postMessage({ type: "data", id: "term-dead", data: "late", bytes: 4 });
    await new Promise((r) => setTimeout(r, 30));

    const received: string[] = [];
    terminalClient.onData("term-dead", (d) => {
      received.push(typeof d === "string" ? d : "bin");
    });
    expect(received).toEqual([]);

    // Once revived, the id buffers again as normal.
    void terminalClient.kill("term-revived");
    await terminalClient.spawn({ id: "term-revived" } as never);
    port.postMessage({ type: "data", id: "term-revived", data: "fresh", bytes: 5 });
    await new Promise((r) => setTimeout(r, 30));
    const revived: string[] = [];
    terminalClient.onData("term-revived", (d) => {
      revived.push(typeof d === "string" ? d : "bin");
    });
    expect(revived).toEqual(["fresh"]);
  });

  it("evicts the OLDEST early-buffered chunks when the byte cap is exceeded", () => {
    const port = acquirePort();

    // 3 × 200KB chunks exceed the 512KB early-buffer byte cap — the first
    // chunk must be evicted (the head is recoverable from the host snapshot;
    // the live tail is not).
    const big = "x".repeat(200 * 1024);
    port.postMessage({ type: "data", id: "term-early", data: `${big}1`, bytes: 1 });
    port.postMessage({ type: "data", id: "term-early", data: `${big}2`, bytes: 1 });
    port.postMessage({ type: "data", id: "term-early", data: `${big}3`, bytes: 1 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const received: string[] = [];
        terminalClient.onData("term-early", (data) => {
          received.push((data as string).slice(-1));
        });

        expect(received).toEqual(["2", "3"]);
        resolve();
      }, 50);
    });
  });

  it("keeps a single over-cap chunk rather than dropping everything", () => {
    const port = acquirePort();

    const huge = "y".repeat(600 * 1024);
    port.postMessage({ type: "data", id: "term-early", data: huge, bytes: 1 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const received: string[] = [];
        terminalClient.onData("term-early", (data) => {
          received.push(data as string);
        });

        expect(received).toEqual([huge]);
        resolve();
      }, 50);
    });
  });

  it("does NOT send immediate ack when live callbacks are registered", () => {
    const port = acquirePort();

    terminalClient.onData("term-1", () => {});

    port.postMessage({ type: "data", id: "term-1", data: "hello", bytes: 42 });

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack" && msg.id === "term-1") {
          acks.push(msg);
        }
      });
      port.start();

      // Wait and verify no ack arrived — ACK is deferred to xterm write callback
      setTimeout(() => {
        expect(acks).toEqual([]);
        resolve();
      }, 100);
    });
  });

  it("sends immediate ack for early-buffered data (no callbacks registered)", () => {
    const port = acquirePort();

    // No onData registered — data goes to early buffer with immediate ACK
    port.postMessage({ type: "data", id: "term-early", data: "hello", bytes: 42 });

    return new Promise<void>((resolve) => {
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack" && msg.id === "term-early") {
          expect(msg.bytes).toBe(42);
          resolve();
        }
      });
      port.start();
    });
  });

  it("falls back to 0 bytes for early-buffered ack when msg.bytes is missing", () => {
    const port = acquirePort();

    // No onData registered — early buffer path
    port.postMessage({ type: "data", id: "term-early", data: "hello" } as unknown);

    return new Promise<void>((resolve) => {
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack" && msg.id === "term-early") {
          expect(msg.bytes).toBe(0);
          resolve();
        }
      });
      port.start();
    });
  });

  it("acknowledgePortData sends deferred ack with original msg.bytes", () => {
    const port = acquirePort();

    return new Promise<void>((resolve) => {
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack" && msg.id === "term-1") {
          expect(msg.bytes).toBe(42);
          resolve();
        }
      });
      port.start();

      terminalClient.onData("term-1", () => {
        terminalClient.acknowledgePortData("term-1", 999);
      });
      port.postMessage({ type: "data", id: "term-1", data: "hello", bytes: 42 });
    });
  });

  it("acknowledgePortData settles chunkCount FIFO entries as one summed ack, leaving the rest", () => {
    const port = acquirePort();

    terminalClient.onData("term-1", () => {});
    // Three pending entries — a coalesced write of the first two must ack
    // 10 + 20 in ONE message and leave the 12-byte entry queued.
    port.postMessage({ type: "data", id: "term-1", data: "aaaaaaaaaa", bytes: 10 });
    port.postMessage({ type: "data", id: "term-1", data: "bbbbbbbbbbbbbbbbbbbb", bytes: 20 });
    port.postMessage({ type: "data", id: "term-1", data: "cccccccccccc", bytes: 12 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const acks: Record<string, unknown>[] = [];
        port.addEventListener("message", (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown>;
          if (msg?.type === "ack" && msg.id === "term-1") acks.push(msg);
        });
        port.start();

        terminalClient.acknowledgePortData("term-1", 999, 2);
        terminalClient.acknowledgePortData("term-1", 999);
        // FIFO is now empty — an over-counted request degrades to a no-op.
        terminalClient.acknowledgePortData("term-1", 999, 5);

        setTimeout(() => {
          expect(acks).toEqual([
            { type: "ack", id: "term-1", bytes: 30 },
            { type: "ack", id: "term-1", bytes: 12 },
          ]);
          resolve();
        }, 100);
      }, 50);
    });
  });

  it("acknowledgePortData is a no-op when no port is connected", () => {
    // No port acquired — should not throw
    expect(() => terminalClient.acknowledgePortData("term-1", 42)).not.toThrow();
  });

  it("acknowledgePortData is a no-op when byte queue is empty (IPC or early-flush data)", () => {
    const port = acquirePort();

    // Call acknowledgePortData without any prior port data dispatch (simulates
    // IPC data or early-buffer flush reaching writeToTerminal)
    terminalClient.acknowledgePortData("term-1", 100);

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();

      setTimeout(() => {
        expect(acks).toEqual([]);
        resolve();
      }, 100);
    });
  });

  it("discardPortAcks posts a single batched ack with the summed FIFO total and clears the queue", () => {
    const port = acquirePort();

    // Live path: queue three pending ack entries (10 + 20 + 12 bytes).
    terminalClient.onData("term-1", () => {});
    port.postMessage({ type: "data", id: "term-1", data: "aaaaaaaaaa", bytes: 10 });
    port.postMessage({ type: "data", id: "term-1", data: "bbbbbbbbbbbbbbbbbbbb", bytes: 20 });
    port.postMessage({ type: "data", id: "term-1", data: "cccccccccccc", bytes: 12 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const acks: Record<string, unknown>[] = [];
        port.addEventListener("message", (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown>;
          if (msg?.type === "ack" && msg.id === "term-1") acks.push(msg);
        });
        port.start();

        terminalClient.discardPortAcks("term-1");
        // The FIFO is now empty — a follow-up acknowledgePortData must not
        // double-ack the discarded bytes.
        terminalClient.acknowledgePortData("term-1", 999);

        setTimeout(() => {
          expect(acks).toEqual([{ type: "ack", id: "term-1", bytes: 42 }]);
          resolve();
        }, 100);
      }, 50);
    });
  });

  it("discardPortAcks sums the stored pty-host byte counts, not renderer string lengths", () => {
    const port = acquirePort();

    terminalClient.onData("term-1", () => {});
    // UTF-8 multi-byte content: msg.bytes (pty-host count) differs from
    // data.length (UTF-16 code units). The FIFO stores msg.bytes.
    port.postMessage({ type: "data", id: "term-1", data: "a", bytes: 300 });
    port.postMessage({ type: "data", id: "term-1", data: "b", bytes: 7 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const acks: Record<string, unknown>[] = [];
        port.addEventListener("message", (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown>;
          if (msg?.type === "ack" && msg.id === "term-1") acks.push(msg);
        });
        port.start();

        terminalClient.discardPortAcks("term-1");

        setTimeout(() => {
          expect(acks).toEqual([{ type: "ack", id: "term-1", bytes: 307 }]);
          resolve();
        }, 100);
      }, 50);
    });
  });

  it("discardPortAcks is a no-op when the FIFO is empty", () => {
    const port = acquirePort();

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();

      terminalClient.discardPortAcks("term-1");

      setTimeout(() => {
        expect(acks).toEqual([]);
        resolve();
      }, 100);
    });
  });

  it("discardPortAcks does not throw when no port is connected", () => {
    expect(() => terminalClient.discardPortAcks("term-1")).not.toThrow();
  });

  it("discardPortAcks does not leak the FIFO across terminals", () => {
    const port = acquirePort();

    terminalClient.onData("term-1", () => {});
    terminalClient.onData("term-2", () => {});
    port.postMessage({ type: "data", id: "term-1", data: "aaaa", bytes: 4 });
    port.postMessage({ type: "data", id: "term-2", data: "bbbbbb", bytes: 6 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const acks: Record<string, unknown>[] = [];
        port.addEventListener("message", (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown>;
          if (msg?.type === "ack") acks.push(msg);
        });
        port.start();

        terminalClient.discardPortAcks("term-1");
        // term-2's entry must survive and ack normally.
        terminalClient.acknowledgePortData("term-2", 999);

        setTimeout(() => {
          expect(acks).toEqual([
            { type: "ack", id: "term-1", bytes: 4 },
            { type: "ack", id: "term-2", bytes: 6 },
          ]);
          resolve();
        }, 100);
      }, 50);
    });
  });

  describe("grants of a local window's output (#18367)", () => {
    type Received = [string, number | undefined, string | undefined];
    const text = (data: string | Uint8Array) =>
      typeof data === "string" ? data : new TextDecoder().decode(data);

    function collectAcks(port: MessagePort): Record<string, unknown>[] {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();
      return acks;
    }

    const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

    it("delivers a batch cut at its grant edges, and settles it by range", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      const received: Received[] = [];
      terminalClient.onData("term-1", (data, streamEnd, grant) =>
        received.push([text(data), streamEnd, grant])
      );
      // Offsets 100..110; the view answers 102..106 only.
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "aabbbbcccc",
        bytes: 10,
        streamEnd: 110,
        answered: [102, 106],
      });
      await later(50);

      expect(received).toEqual([
        ["aa", 102, "withheld"],
        ["bbbb", 106, "granted"],
        ["cccc", 110, "withheld"],
      ]);

      // One coalesced write of all three runs; the view handed back 104..106.
      terminalClient.acknowledgePortData("term-1", 0, 3, undefined, {
        range: { start: 100, end: 110 },
        returned: [104, 110],
      });
      // Settled once: a repeat finds nothing outstanding and nothing to ack.
      terminalClient.acknowledgePortData("term-1", 0, 0, undefined, {
        range: { start: 100, end: 110 },
        returned: [],
      });
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-1", bytes: 10, settled: [102, 106], returned: [104, 106] },
      ]);
    });

    it("delivers output without grants as before", async () => {
      const port = acquirePort();
      const received: Received[] = [];
      terminalClient.onData("term-1", (data, streamEnd, grant) =>
        received.push([text(data), streamEnd, grant])
      );
      port.postMessage({ type: "data", id: "term-1", data: "abc", bytes: 3, streamEnd: 3 });
      await later(50);

      expect(received).toEqual([["abc", 3, undefined]]);
    });

    it("hands back the grants of output buffered before anyone listens", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      port.postMessage({
        type: "data",
        id: "term-early",
        data: "abcd",
        bytes: 4,
        streamEnd: 4,
        answered: [0, 4],
      });
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-early", bytes: 4, settled: [0, 4], returned: [0, 4] },
      ]);
      const received: Received[] = [];
      terminalClient.onData("term-early", (data, streamEnd, grant) =>
        received.push([text(data), streamEnd, grant])
      );
      // The host answers it now; the pane only what the host can't make.
      expect(received).toEqual([["abcd", 4, "host"]]);
    });

    it("replays a buffered batch as one entry, cut at its grant edges", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      port.postMessage({
        type: "data",
        id: "term-early",
        data: "abcd",
        bytes: 4,
        streamEnd: 4,
        answered: [2, 4],
      });
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-early", bytes: 4, settled: [2, 4], returned: [2, 4] },
      ]);
      const received: Received[] = [];
      terminalClient.onData("term-early", (data, streamEnd, grant) =>
        received.push([text(data), streamEnd, grant])
      );
      expect(received).toEqual([
        ["ab", 2, "withheld"],
        ["cd", 4, "host"],
      ]);
    });

    it("keeps every run's ack when a callback acks synchronously", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      // As the worker divert does: ack each chunk as it arrives.
      terminalClient.onData("term-1", (_data, streamEnd, grant) => {
        const end = streamEnd!;
        const start = end === 2 ? 0 : 2;
        terminalClient.acknowledgePortData(
          "term-1",
          0,
          1,
          undefined,
          grant === "granted"
            ? { range: { start, end }, returned: [start, end] }
            : { range: { start, end }, returned: [] }
        );
      });
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "abcd",
        bytes: 4,
        streamEnd: 4,
        answered: [2, 4],
      });
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-1", bytes: 2 },
        { type: "ack", id: "term-1", bytes: 2, settled: [2, 4], returned: [2, 4] },
      ]);
    });

    it("lets a trashed pane settle what it still parses, and hand back the rest", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      terminalClient.onData("term-1", () => {});
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "abcdefgh",
        bytes: 8,
        streamEnd: 8,
        answered: [0, 8],
      });
      await later(50);

      void terminalClient.trash("term-1");
      await later(50);
      expect(acks).toEqual([]);

      // Its queued write parses, then the pane is torn down.
      terminalClient.acknowledgePortData("term-1", 0, 1, undefined, {
        range: { start: 0, end: 4 },
        returned: [],
      });
      terminalClient.discardPortAcks("term-1");
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-1", bytes: 0, settled: [0, 4] },
        { type: "ack", id: "term-1", bytes: 0, settled: [4, 8], returned: [4, 8] },
      ]);
    });

    it("hands back on discard what is still granted once every byte is acked", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      terminalClient.onData("term-1", () => {});
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "abcd",
        bytes: 4,
        streamEnd: 4,
        answered: [0, 4],
      });
      await later(50);

      // An IPC write's completion took the byte entry, settling no grant.
      terminalClient.acknowledgePortData("term-1", 0, 1);
      terminalClient.discardPortAcks("term-1");
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-1", bytes: 4 },
        { type: "ack", id: "term-1", bytes: 0, settled: [0, 4], returned: [0, 4] },
      ]);
    });

    it("passes on that the host answers a chunk off the IPC path", () => {
      const received: Received[] = [];
      terminalClient.onData("term-1", (data, streamEnd, grant) =>
        received.push([text(data), streamEnd, grant])
      );
      const ipc = ipcOnDataHandlers.find((entry) => entry.id === "term-1")!;
      (ipc.cb as (data: string, streamEnd?: number, grant?: "host") => void)("ab", 2, "host");
      ipc.cb("cd", 4);

      expect(received).toEqual([
        ["ab", 2, "host"],
        ["cd", 4, undefined],
      ]);
    });

    it("hands back on discard what the view was granted and never parsed", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      terminalClient.onData("term-1", () => {});
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "abcd",
        bytes: 4,
        streamEnd: 4,
        answered: [0, 4],
      });
      port.postMessage({
        type: "data",
        id: "term-1",
        data: "efgh",
        bytes: 4,
        streamEnd: 8,
        answered: [4, 8],
      });
      await later(50);

      terminalClient.acknowledgePortData("term-1", 0, 1, undefined, {
        range: { start: 0, end: 4 },
        returned: [],
      });
      terminalClient.discardPortAcks("term-1");
      await later(50);

      expect(acks).toEqual([
        { type: "ack", id: "term-1", bytes: 4, settled: [0, 4] },
        { type: "ack", id: "term-1", bytes: 4, settled: [4, 8], returned: [4, 8] },
      ]);
    });
  });

  it("port replacement clears the pending-ack FIFO — stale entries never debit the fresh generation", () => {
    // Generation A: two chunks delivered live, FIFO holds [10, 20]. The host
    // side of this port (its PortQueueManager ledger) dies with the
    // replacement, so these entries describe bytes no live ledger holds.
    const portA = acquirePort();
    terminalClient.onData("term-1", () => {});
    portA.postMessage({ type: "data", id: "term-1", data: "aaaaaaaaaa", bytes: 10 });
    portA.postMessage({ type: "data", id: "term-1", data: "bbbbbbbbbbbbbbbbbbbb", bytes: 20 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        // Generation B replaces the port, then delivers one fresh chunk (7
        // bytes). Without the activation-time clear, the xterm write
        // completion for a NEW chunk would shift generation A's 10-byte entry
        // and post a wrong-sized ack against B's fresh ledger.
        const portB = acquirePort();
        portB.postMessage({ type: "data", id: "term-1", data: "ccccccc", bytes: 7 });

        setTimeout(() => {
          const acks: Record<string, unknown>[] = [];
          portB.addEventListener("message", (event: MessageEvent) => {
            const msg = event.data as Record<string, unknown>;
            if (msg?.type === "ack" && msg.id === "term-1") acks.push(msg);
          });
          portB.start();

          terminalClient.acknowledgePortData("term-1", 999);
          // FIFO now empty — generation A's entries are gone, not queued behind.
          terminalClient.acknowledgePortData("term-1", 999, 5);

          setTimeout(() => {
            expect(acks).toEqual([{ type: "ack", id: "term-1", bytes: 7 }]);
            resolve();
          }, 100);
        }, 50);
      }, 50);
    });
  });

  it("write completions that fire after a port replacement degrade to no-op acks", () => {
    const portA = acquirePort();
    terminalClient.onData("term-1", () => {});
    portA.postMessage({ type: "data", id: "term-1", data: "old-data", bytes: 42 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const portB = acquirePort();
        const acks: Record<string, unknown>[] = [];
        portB.addEventListener("message", (event: MessageEvent) => {
          const msg = event.data as Record<string, unknown>;
          if (msg?.type === "ack") acks.push(msg);
        });
        portB.start();

        // The stale chunk's write completion arrives AFTER the replacement:
        // its FIFO entry was cleared at activation, so nothing is posted.
        terminalClient.acknowledgePortData("term-1", 42);

        setTimeout(() => {
          expect(acks).toEqual([]);
          resolve();
        }, 100);
      }, 50);
    });
  });

  it("dispatches to correct terminal only", () => {
    const port = acquirePort();
    const received1: string[] = [];
    const received2: string[] = [];

    terminalClient.onData("term-1", (d) => received1.push(d as string));
    terminalClient.onData("term-2", (d) => received2.push(d as string));

    port.postMessage({ type: "data", id: "term-2", data: "for-term-2", bytes: 10 });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received1).toEqual([]);
        expect(received2).toContain("for-term-2");
        resolve();
      }, 50);
    });
  });

  it("dispatches MessagePort tier-changed messages to onTierChanged callbacks", () => {
    const port = acquirePort();
    const received: Array<{ id: string; tier: string }> = [];

    terminalClient.onTierChanged((id, tier) => received.push({ id, tier }));

    port.postMessage({ type: "tier-changed", id: "term-1", tier: "background" });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received).toEqual([{ id: "term-1", tier: "background" }]);
        resolve();
      }, 50);
    });
  });

  it("does NOT ack or buffer tier-changed messages (no byte accounting)", () => {
    const port = acquirePort();

    terminalClient.onTierChanged(() => {});

    // A tier-changed message carries no bytes — it must never enter the ACK loop
    // the way unconsumed data does (which would emit an immediate early-buffer ack).
    port.postMessage({ type: "tier-changed", id: "term-1", tier: "active" });

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();

      setTimeout(() => {
        expect(acks).toEqual([]);
        resolve();
      }, 100);
    });
  });

  it("stops dispatching tier-changed after unsubscribe", () => {
    const port = acquirePort();
    const received: string[] = [];

    const unsub = terminalClient.onTierChanged((id) => received.push(id));
    unsub();

    port.postMessage({ type: "tier-changed", id: "term-1", tier: "background" });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received).toEqual([]);
        resolve();
      }, 50);
    });
  });

  it("dispatches MessagePort terminal-status (data-loss) to onStatus callbacks", () => {
    // Per-window data-loss pulse for a saturated fan-out window (#9891) rides the
    // port, not the IPC broadcast, so it reaches only the affected window.
    const port = acquirePort();
    const received: Array<Record<string, unknown>> = [];

    terminalClient.onStatus((data) => received.push(data as unknown as Record<string, unknown>));

    port.postMessage({
      type: "terminal-status",
      id: "term-1",
      status: "data-loss",
      droppedBytes: 40,
      timestamp: 123,
    });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          id: "term-1",
          status: "data-loss",
          droppedBytes: 40,
          timestamp: 123,
        });
        resolve();
      }, 50);
    });
  });

  it("onStatus subscribes to BOTH the IPC broadcast and the port, and cleanup detaches both", () => {
    const port = acquirePort();
    const received: Array<Record<string, unknown>> = [];

    const unsub = terminalClient.onStatus((data) =>
      received.push(data as unknown as Record<string, unknown>)
    );
    // Dual-registration: the IPC broadcast path is still wired up.
    expect(mockElectronTerminal.onStatus).toHaveBeenCalledTimes(1);

    unsub();
    // After unsubscribe the port path must no longer dispatch to the callback.
    port.postMessage({
      type: "terminal-status",
      id: "term-1",
      status: "data-loss",
      droppedBytes: 5,
      timestamp: 1,
    });

    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(received).toEqual([]);
        resolve();
      }, 50);
    });
  });

  it("does NOT ack or buffer terminal-status messages (no byte accounting)", () => {
    const port = acquirePort();

    terminalClient.onStatus(() => {});

    // Like tier-changed, a terminal-status pulse carries no consumable bytes and
    // must never enter the ACK loop (which would emit a spurious early-buffer ack).
    port.postMessage({
      type: "terminal-status",
      id: "term-1",
      status: "data-loss",
      droppedBytes: 9,
      timestamp: 2,
    });

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();

      setTimeout(() => {
        expect(acks).toEqual([]);
        resolve();
      }, 100);
    });
  });

  it("ignores unknown message types without throwing or emitting acks", () => {
    const port = acquirePort();
    const tierReceived: string[] = [];
    terminalClient.onTierChanged((id) => tierReceived.push(id));

    port.postMessage({ type: "totally-unknown", id: "term-1" } as unknown);

    return new Promise<void>((resolve) => {
      const acks: Record<string, unknown>[] = [];
      port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as Record<string, unknown>;
        if (msg?.type === "ack") acks.push(msg);
      });
      port.start();

      setTimeout(() => {
        expect(acks).toEqual([]);
        expect(tierReceived).toEqual([]);
        resolve();
      }, 100);
    });
  });

  describe("reset from a relayed remote port", () => {
    const PORT_DELIVERY_MS = 30;
    const tick = () => new Promise((resolve) => setTimeout(resolve, PORT_DELIVERY_MS));
    const SNAP = { data: "S", cols: 120, rows: 40 };

    function collectAcks(port: MessagePort): number[] {
      const acks: number[] = [];
      port.addEventListener("message", (event: MessageEvent<unknown>) => {
        const msg = event.data;
        if (msg && typeof msg === "object" && "type" in msg && msg.type === "ack") {
          if ("bytes" in msg && typeof msg.bytes === "number") acks.push(msg.bytes);
        }
      });
      port.start();
      return acks;
    }

    it("clears the terminal and repaints the snapshot through its data path", async () => {
      const port = acquirePort();
      const received: string[] = [];
      terminalClient.onData("term-1", (data) => {
        received.push(typeof data === "string" ? data : new TextDecoder().decode(data));
      });

      port.postMessage({ type: "data", id: "term-1", data: "before", bytes: 6 });
      port.postMessage({
        type: "reset",
        id: "term-1",
        snapshot: { data: "SNAPSHOT", cols: 100, rows: 30 },
      });
      port.postMessage({ type: "data", id: "term-1", data: "after", bytes: 5 });
      await tick();

      expect(received).toEqual(["before", "\x1bcSNAPSHOT", "after"]);
    });

    it("clears without repainting when the snapshot is null", async () => {
      const port = acquirePort();
      const received: string[] = [];
      terminalClient.onData("term-1", (data) => received.push(String(data)));

      port.postMessage({ type: "reset", id: "term-1", snapshot: null });
      await tick();

      expect(received).toEqual(["\x1bc"]);
    });

    it("discards the pending acks queued before the reset and never acks the repaint", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      terminalClient.onData("term-1", () => {});

      port.postMessage({ type: "data", id: "term-1", data: "one", bytes: 3 });
      port.postMessage({ type: "data", id: "term-1", data: "two", bytes: 4 });
      port.postMessage({ type: "reset", id: "term-1", snapshot: SNAP });
      await tick();
      // The repaint write completes, then the stale chunks' writes complete.
      terminalClient.acknowledgePortData("term-1", 0, 3);
      port.postMessage({ type: "data", id: "term-1", data: "new", bytes: 9 });
      await tick();
      terminalClient.acknowledgePortData("term-1", 0);
      await tick();

      expect(acks).toEqual([9]);
    });

    it("marks where its acks for output before a reset end", async () => {
      const port = acquirePort();
      const sent: unknown[] = [];
      port.addEventListener("message", (event: MessageEvent<unknown>) => {
        const msg = event.data;
        if (msg && typeof msg === "object" && "type" in msg) {
          if (msg.type === "ack" || msg.type === "reset-ack") sent.push(msg);
        }
      });
      port.start();
      const received: string[] = [];
      terminalClient.onData("term-1", (data) => received.push(String(data)));

      port.postMessage({ type: "data", id: "term-1", data: "one", bytes: 3 });
      port.postMessage({ type: "data", id: "term-1", data: "two", bytes: 4 });
      await vi.waitFor(() => expect(received).toEqual(["one", "two"]));
      const before = terminalClient.getPortAckGeneration("term-1");
      terminalClient.acknowledgePortData("term-1", 0, 1, before);
      port.postMessage({ type: "reset", id: "term-1", snapshot: SNAP });
      port.postMessage({ type: "data", id: "term-1", data: "after", bytes: 5 });
      await vi.waitFor(() => expect(received).toHaveLength(4));
      // "two" was being written when the reset came: its completion is stale.
      terminalClient.acknowledgePortData("term-1", 0, 1, before);
      // The repaint's zero entry and the chunk after it, written together.
      terminalClient.acknowledgePortData(
        "term-1",
        0,
        2,
        terminalClient.getPortAckGeneration("term-1")
      );

      await vi.waitFor(() => expect(sent).toHaveLength(3));
      expect(sent).toEqual([
        { type: "ack", id: "term-1", bytes: 3 },
        { type: "reset-ack", id: "term-1" },
        { type: "ack", id: "term-1", bytes: 5 },
      ]);
    });

    it("replaces early-buffered output with the repaint when nothing is attached yet", async () => {
      const port = acquirePort();
      port.postMessage({ type: "data", id: "term-1", data: "stale", bytes: 5 });
      port.postMessage({ type: "reset", id: "term-1", snapshot: SNAP });
      await tick();

      const received: string[] = [];
      terminalClient.onData("term-1", (data) => received.push(String(data)));
      expect(received).toEqual(["\x1bcS"]);
    });

    it("hands the reset to a subscriber instead of painting it itself", async () => {
      const port = acquirePort();
      const received: string[] = [];
      const resets: Array<{ id: string; snapshot: unknown }> = [];
      terminalClient.onData("term-1", (data) => received.push(String(data)));
      const unsubscribe = terminalClient.onReset((id, snapshot) => resets.push({ id, snapshot }));

      port.postMessage({ type: "reset", id: "term-1", snapshot: SNAP });
      await tick();
      unsubscribe();

      expect(resets).toEqual([{ id: "term-1", snapshot: { data: "S", cols: 120, rows: 40 } }]);
      expect(received).toEqual([]);
    });

    it("hands the subscriber the snapshot's continuation, and drops a malformed one", async () => {
      const port = acquirePort();
      const resets: unknown[] = [];
      const unsubscribe = terminalClient.onReset((_id, snapshot) => resets.push(snapshot));
      const continuation = { pendingEscapeTail: "\x1b[3", streamOffset: 42 };

      port.postMessage({ type: "reset", id: "term-1", snapshot: { ...SNAP, continuation } });
      port.postMessage({
        type: "reset",
        id: "term-1",
        snapshot: { ...SNAP, continuation: { pendingEscapeTail: "\x1b[", streamOffset: -1 } },
      });
      await tick();
      unsubscribe();

      expect(resets).toEqual([{ ...SNAP, continuation }, SNAP]);
    });

    it("never paints a continuation's escape tail when nobody subscribes", async () => {
      const port = acquirePort();
      const received: string[] = [];
      terminalClient.onData("term-1", (data) => received.push(String(data)));

      port.postMessage({
        type: "reset",
        id: "term-1",
        snapshot: { ...SNAP, continuation: { pendingEscapeTail: "\x1b[3", streamOffset: 42 } },
      });
      await tick();

      expect(received).toEqual(["\x1bcS"]);
    });

    it("keeps a snapshot whose geometry is not a grid, without the geometry", async () => {
      const port = acquirePort();
      const resets: unknown[] = [];
      const unsubscribe = terminalClient.onReset((_id, snapshot) => resets.push(snapshot));

      port.postMessage({
        type: "reset",
        id: "term-1",
        snapshot: { data: "S", cols: -1, rows: 1.5 },
      });
      port.postMessage({ type: "reset", id: "term-1", snapshot: { cols: 80, rows: 24 } });
      await tick();
      unsubscribe();

      expect(resets).toEqual([{ data: "S", cols: 0, rows: 0 }, null]);
    });

    it("never lets a write queued before the reset settle output queued after it", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      const unsubscribe = terminalClient.onReset(() => {});
      terminalClient.onData("term-1", () => {});
      expect(terminalClient.getPortAckGeneration("term-1")).toBe(0);

      port.postMessage({ type: "data", id: "term-1", data: "old", bytes: 3 });
      await tick();
      const oldGeneration = terminalClient.getPortAckGeneration("term-1");

      port.postMessage({ type: "reset", id: "term-1", snapshot: SNAP });
      port.postMessage({ type: "data", id: "term-1", data: "new", bytes: 7 });
      await tick();
      const newGeneration = terminalClient.getPortAckGeneration("term-1");
      expect(newGeneration).toBe(oldGeneration + 1);

      // The pre-reset write completes only now: it must not consume "new".
      terminalClient.acknowledgePortData("term-1", 3, 1, oldGeneration);
      await tick();
      expect(acks).toEqual([]);

      terminalClient.acknowledgePortData("term-1", 7, 1, newGeneration);
      await tick();
      unsubscribe();
      expect(acks).toEqual([7]);
    });

    it("leaves a terminal that never reset on generation 0", async () => {
      const port = acquirePort();
      const acks = collectAcks(port);
      terminalClient.onData("term-2", () => {});
      port.postMessage({ type: "data", id: "term-2", data: "x", bytes: 1 });
      await tick();
      terminalClient.acknowledgePortData("term-2", 1, 1, 0);
      await tick();
      expect(terminalClient.getPortAckGeneration("term-2")).toBe(0);
      expect(acks).toEqual([1]);
    });
  });
});

describe("terminalClient resize normalization (#11641)", () => {
  beforeEach(async () => {
    vi.resetModules();
    windowMessageListeners = [];

    const windowMock = {
      top: null as unknown,
      electron: { terminal: mockElectronTerminal },
      location: { origin: "http://localhost", protocol: "http:" },
      postMessage: vi.fn(),
      addEventListener: vi.fn((type: string, handler: (e: MessageEvent) => void) => {
        if (type === "message") windowMessageListeners.push(handler);
      }),
    };
    windowMock.top = windowMock;
    typedGlobal.window = windowMock;

    vi.clearAllMocks();

    const mod = await import("../terminalClient");
    terminalClient = mod.terminalClient;
  });

  afterEach(() => {
    delete typedGlobal.window;
  });

  it("sends a wide grid through IPC without a legacy column cap", async () => {
    // An ultrawide display at a small font legitimately exceeds the old 500
    // ceiling. Capping only this transport left the PTY narrower than xterm.
    terminalClient.resize("t1", 640, 60);

    expect(mockElectronTerminal.resize).toHaveBeenCalledWith("t1", 640, 60);
  });

  it("normalizes identically on the MessagePort and IPC transports", async () => {
    const mc = new MessageChannel();
    const token = "resize-token";
    fireWindowMessage({ type: "terminal-port-token", token });
    fireWindowMessage({ type: "terminal-port", token }, [mc.port2]);

    const viaPort: Array<Record<string, unknown>> = [];
    mc.port1.addEventListener("message", (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>;
      if (msg?.type === "resize") viaPort.push(msg);
    });
    mc.port1.start();

    // Far past the shared ceiling: the two transports must agree on what the
    // PTY is told, otherwise which grid the backend adopts depends on whether a
    // port happened to be live.
    terminalClient.resize("t1", 9000, 9000);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(viaPort).toHaveLength(1);
    const portDims = { cols: viaPort[0]?.cols, rows: viaPort[0]?.rows };
    // Both transports agreeing is necessary but not sufficient — with no
    // normalization at all they would agree on 9000. Pin them to the bound the
    // xterm half is also normalized to, which is what makes the grids match.
    expect(portDims).toEqual({
      cols: MAX_TERMINAL_GRID_DIMENSION,
      rows: MAX_TERMINAL_GRID_DIMENSION,
    });

    // Drop the port so the same request takes the IPC fallback.
    mc.port1.close();
    mc.port2.close();
    vi.resetModules();
    const mod = await import("../terminalClient");
    mod.terminalClient.resize("t1", 9000, 9000);

    const ipcCall = mockElectronTerminal.resize.mock.calls.at(-1);
    expect({ cols: ipcCall?.[1], rows: ipcCall?.[2] }).toEqual(portDims);
  });
});

describe("terminalClient.submitWithImages (#12792)", () => {
  beforeEach(async () => {
    vi.resetModules();
    const windowMock = {
      top: null as unknown,
      electron: { terminal: mockElectronTerminal },
      location: { origin: "http://localhost", protocol: "http:" },
      postMessage: vi.fn(),
      addEventListener: vi.fn(),
    };
    windowMock.top = windowMock;
    typedGlobal.window = windowMock;
    vi.clearAllMocks();
    terminalClient = (await import("../terminalClient")).terminalClient;
  });

  afterEach(() => {
    delete typedGlobal.window;
  });

  it("passes attachable image paths as the trailing argument", async () => {
    await terminalClient.submitWithImages("t1", "see /a/shot.png", ["/a/shot.png"]);

    expect(mockElectronTerminal.submit).toHaveBeenCalledWith(
      "t1",
      "see /a/shot.png",
      undefined,
      undefined,
      ["/a/shot.png"]
    );
  });

  it("carries a submission token with or without an attachable path", async () => {
    await terminalClient.submitWithImages("t1", "see /a/shot.png", ["/a/shot.png"], "tok");
    expect(mockElectronTerminal.submit).toHaveBeenLastCalledWith(
      "t1",
      "see /a/shot.png",
      "tok",
      undefined,
      ["/a/shot.png"]
    );

    await terminalClient.submitWithImages(
      "t1",
      "see \\\\srv\\s\\a.png",
      ["\\\\srv\\s\\a.png"],
      "tok"
    );
    expect(mockElectronTerminal.submit).toHaveBeenLastCalledWith(
      "t1",
      "see \\\\srv\\s\\a.png",
      "tok"
    );
  });

  it("drops paths main would refuse, keeping the draft as a plain submit", async () => {
    await terminalClient.submitWithImages("t1", "see \\\\srv\\s\\a.png", ["\\\\srv\\s\\a.png"]);

    expect(mockElectronTerminal.submit).toHaveBeenCalledWith("t1", "see \\\\srv\\s\\a.png");
  });
});
