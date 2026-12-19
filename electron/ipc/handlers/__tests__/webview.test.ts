import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

const debuggerMock = vi.hoisted(() => ({
  isAttached: vi.fn(() => false),
  attach: vi.fn(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sendCommand: vi.fn<(...args: any[]) => Promise<any>>(() => Promise.resolve()),
  on: vi.fn(),
  off: vi.fn(),
}));

// The project view whose renderer embeds the guest: every guest push goes here.
const embedderMock = vi.hoisted(() => ({
  id: 7,
  send: vi.fn(),
  isDestroyed: vi.fn(() => false),
}));

const mockWebContents = vi.hoisted(() => ({
  id: 42,
  isDestroyed: vi.fn(() => false),
  debugger: debuggerMock,
  executeJavaScript: vi.fn().mockResolvedValue([]),
  getURL: vi.fn(() => "http://localhost:5173/"),
  once: vi.fn(),
  hostWebContents: embedderMock as unknown,
}));

const webContentsMock = vi.hoisted(() => ({
  fromId: vi.fn(() => mockWebContents),
}));

const browserWindowMock = vi.hoisted(() => ({
  getAllWindows: () => [mainWindowMock],
  fromWebContents: vi.fn((): unknown => null),
}));

const appMock = vi.hoisted(() => ({
  on: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: ipcMainMock,
  webContents: webContentsMock,
  BrowserWindow: browserWindowMock,
  app: appMock,
}));

const mockDialogService = vi.hoisted(() => ({
  registerPanel: vi.fn(),
  resolveDialog: vi.fn(),
  getPanelId: vi.fn<(id: number) => string | undefined>(() => "test-panel"),
  consumeOAuthSessionStorage: vi.fn().mockResolvedValue([]),
}));

vi.mock("../../../services/WebviewDialogService.js", () => ({
  getWebviewDialogService: () => mockDialogService,
}));

const mainWindowMock = vi.hoisted(() => ({
  webContents: {
    send: vi.fn(),
    isDestroyed: vi.fn(() => false),
  },
  isDestroyed: vi.fn(() => false),
}));

// Window-level sends are their own spies: a row routed through one must not
// look delivered just because it landed on the embedder mock.
vi.mock("../../utils.js", () => ({
  sendToRenderer: vi.fn(),
  broadcastToRenderer: vi.fn(),
  sendToWebContents: vi.fn(
    (
      wc: { send: (...a: unknown[]) => void; isDestroyed: () => boolean } | null | undefined,
      channel: string,
      ...args: unknown[]
    ) => {
      if (!wc || wc.isDestroyed()) return false;
      wc.send(channel, ...args);
      return true;
    }
  ),
  typedHandle: (channel: string, handler: unknown) => {
    ipcMainMock.handle(channel, (_e: unknown, ...args: unknown[]) =>
      (handler as (...a: unknown[]) => unknown)(...args)
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleWithContext: (channel: string, handler: unknown) => {
    ipcMainMock.handle(
      channel,
      (event: { sender?: { id?: number } } | null | undefined, ...args: unknown[]) => {
        const ctx = {
          event: event as unknown,
          webContentsId: event?.sender?.id ?? 0,
          senderWindow: null,
          projectId: null,
        };
        return (handler as (...a: unknown[]) => unknown)(ctx, ...args);
      }
    );
    return () => ipcMainMock.removeHandler(channel);
  },
}));

import { registerWebviewHandlers } from "../webview.js";
import { __resetCdpLeasesForTests } from "../../../services/cdp/WebContentsCdpService.js";
import { sendToRenderer, broadcastToRenderer } from "../../utils.js";
import type { HandlerDependencies } from "../../types.js";
import {
  MAX_CONSOLE_ROWS,
  MAX_LIVE_OBJECT_ROWS,
} from "../../../../shared/config/devPreviewConsole.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const deps: HandlerDependencies = { mainWindow: mainWindowMock as any };

function getMessageListener() {
  const call = debuggerMock.on.mock.calls.find(([event]: string[]) => event === "message");
  if (!call) throw new Error("CDP message listener was never bound");
  return call[1] as (event: unknown, method: string, params: unknown) => void;
}

/**
 * Emit one object-bearing console row through the real capture path and return
 * the row id main assigned it — the ownership token `getConsoleProperties`
 * now requires.
 */
async function emitObjectRow(paneId: string, objectId: string, timestamp = 1000) {
  const start = getHandler("webview:start-console-capture");
  await start(null, 42, paneId);
  getMessageListener()({}, "Runtime.consoleAPICalled", {
    type: "log",
    args: [{ type: "object", objectId, className: "Object" }],
    timestamp,
  });
  const sent = embedderMock.send.mock.calls.filter(
    ([channel]: string[]) => channel === "webview:console-message"
  );
  return (sent[sent.length - 1][1] as { id: number }).id;
}

function getHandler(channel: string) {
  const call = ipcMainMock.handle.mock.calls.find(([ch]: string[]) => ch.includes(channel));
  if (!call) throw new Error(`Handler not registered for ${channel}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return call[1] as (...args: any[]) => Promise<any>;
}

describe("registerWebviewHandlers", () => {
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    // Clean up previous registration to reset module-level session state
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    vi.clearAllMocks();
    // The lease registry is module state keyed by the guest's id, which every
    // test here reuses; a leftover entry would hand the next test a session
    // whose domains are already on.
    __resetCdpLeasesForTests();
    // clearAllMocks resets calls but not implementations, so a suite that
    // stubs an unregistered guest would otherwise leak that into every test
    // declared after it.
    mockDialogService.getPanelId.mockReturnValue("test-panel");
    mockWebContents.once.mockImplementation(() => {});
    mockWebContents.getURL.mockReturnValue("http://localhost:5173/");
    debuggerMock.isAttached.mockReturnValue(false);
    debuggerMock.sendCommand.mockResolvedValue(undefined);
    webContentsMock.fromId.mockReturnValue(mockWebContents);
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWebContents.hostWebContents = embedderMock;
    embedderMock.isDestroyed.mockReturnValue(false);
  });

  afterEach(() => {
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
  });

  it("attaches debugger and sends CDP commands in correct order for freeze", async () => {
    const calls: string[] = [];
    debuggerMock.attach.mockImplementation(() => calls.push("attach"));
    debuggerMock.sendCommand.mockImplementation((cmd: string) => {
      calls.push(cmd);
      return Promise.resolve();
    });

    cleanup = registerWebviewHandlers(deps);
    const handler = getHandler("webview:set-lifecycle-state");
    await handler(null, 42, true);

    expect(calls).toEqual(["attach", "Page.enable", "Page.setWebLifecycleState"]);
    expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Page.setWebLifecycleState", {
      state: "frozen",
    });
  });

  it("sends active state when frozen=false to a guest it froze", async () => {
    cleanup = registerWebviewHandlers(deps);
    const handler = getHandler("webview:set-lifecycle-state");
    await handler(null, 42, true);
    debuggerMock.sendCommand.mockClear();
    await handler(null, 42, false);

    expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Page.setWebLifecycleState", {
      state: "active",
    });
  });

  it("sends nothing when frozen=false reaches a guest never frozen (#17036)", async () => {
    const freshDebugger = {
      isAttached: vi.fn(() => false),
      attach: vi.fn(),
      sendCommand: vi.fn(() => Promise.resolve()),
    };
    webContentsMock.fromId.mockReturnValueOnce({
      ...mockWebContents,
      debugger: freshDebugger as unknown as typeof debuggerMock,
    });
    cleanup = registerWebviewHandlers(deps);
    const handler = getHandler("webview:set-lifecycle-state");
    await handler(null, 42, false);

    expect(freshDebugger.attach).not.toHaveBeenCalled();
    expect(freshDebugger.sendCommand).not.toHaveBeenCalled();
  });

  it("returns early if webContents not found", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    webContentsMock.fromId.mockReturnValue(null as any);
    cleanup = registerWebviewHandlers(deps);
    const handler = getHandler("webview:set-lifecycle-state");
    await expect(handler(null, 99, true)).resolves.toBeUndefined();
    expect(debuggerMock.attach).not.toHaveBeenCalled();
  });

  it("throws on invalid argument types", async () => {
    cleanup = registerWebviewHandlers(deps);
    const handler = getHandler("webview:set-lifecycle-state");
    await expect(handler(null, "not-a-number", true)).rejects.toThrow("Invalid arguments");
    await expect(handler(null, 42, "not-a-boolean")).rejects.toThrow("Invalid arguments");
  });

  describe("console capture", () => {
    it("attaches debugger and enables Runtime on startConsoleCapture", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      expect(debuggerMock.attach).toHaveBeenCalledWith("1.3");
      expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Runtime.enable");
      expect(debuggerMock.on).toHaveBeenCalledWith("message", expect.any(Function));
      expect(debuggerMock.on).toHaveBeenCalledWith("detach", expect.any(Function));
    });

    it("forwards consoleAPICalled events to renderer", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      // Get the message listener that was registered
      const messageCall = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      );
      expect(messageCall).toBeDefined();
      const messageListener = messageCall![1];

      // Simulate a CDP consoleAPICalled event
      messageListener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "hello world" }],
        timestamp: 1000,
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          paneId: "pane-1",
          level: "log",
          cdpType: "log",
          summaryText: "hello world",
        })
      );
    });

    it("handles getConsoleProperties", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.resolve({
            result: [
              {
                name: "key",
                value: { type: "string", value: "val" },
                configurable: true,
                enumerable: true,
              },
            ],
          });
        }
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "obj-123");
      const handler = getHandler("webview:get-console-properties");
      const result = await handler(null, 42, "pane-1", rowId, "obj-123");

      expect(result.properties).toHaveLength(1);
      expect(result.properties[0].name).toBe("key");
      expect(result.properties[0].value).toEqual({
        type: "primitive",
        kind: "string",
        value: "val",
      });
    });

    it("marks accessor properties instead of reporting them as undefined", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.resolve({
            result: [
              {
                name: "total",
                get: { type: "function", objectId: "getter-1", description: "get total() {}" },
                set: { type: "undefined" },
                configurable: true,
                enumerable: true,
                isOwn: true,
              },
              {
                name: "sink",
                get: { type: "undefined" },
                set: { type: "function", objectId: "setter-1", description: "set sink(v) {}" },
                configurable: true,
                enumerable: true,
                isOwn: true,
              },
              {
                name: "both",
                get: { type: "function", objectId: "getter-2", description: "get both() {}" },
                set: { type: "function", objectId: "setter-2", description: "set both(v) {}" },
                configurable: true,
                enumerable: true,
                isOwn: true,
              },
              {
                name: "writeOnly",
                set: { type: "function", objectId: "setter-3", description: "set writeOnly(v) {}" },
                configurable: true,
                enumerable: true,
                isOwn: true,
              },
              {
                name: "proxied",
                get: { type: "object", subtype: "proxy", objectId: "proxy-1" },
                set: { type: "undefined" },
                configurable: true,
                enumerable: true,
                isOwn: true,
              },
              {
                name: "missing",
                value: { type: "undefined" },
                configurable: true,
                enumerable: true,
                writable: true,
                isOwn: true,
              },
              { name: "bare", configurable: true, enumerable: true, isOwn: true },
            ],
          });
        }
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "obj-acc");
      const handler = getHandler("webview:get-console-properties");
      const result = await handler(null, 42, "pane-1", rowId, "obj-acc");

      const [total, sink, both, writeOnly, proxied, missing, bare] = result.properties;
      expect(total.value).toBeUndefined();
      expect(total.accessor).toEqual({ getter: true, setter: false });
      expect(sink.value).toBeUndefined();
      expect(sink.accessor).toEqual({ getter: false, setter: true });
      expect(both.accessor).toEqual({ getter: true, setter: true });
      expect(writeOnly.accessor).toEqual({ getter: false, setter: true });
      expect(proxied.accessor).toEqual({ getter: true, setter: false });
      expect(missing.accessor).toBeUndefined();
      expect(missing.value).toEqual({ type: "primitive", kind: "undefined", value: null });
      expect(bare.accessor).toBeUndefined();
      expect(bare.value).toBeUndefined();

      // Expanding never runs the getter: nothing but the property read reaches the page.
      const commands = debuggerMock.sendCommand.mock.calls.map(([cmd]) => cmd);
      expect(commands).not.toContain("Runtime.callFunctionOn");
      expect(commands).not.toContain("Runtime.evaluate");
    });

    it("returns empty properties when object not found", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.reject(new Error("Could not find object with given id"));
        }
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "stale-obj");
      const handler = getHandler("webview:get-console-properties");
      const result = await handler(null, 42, "pane-1", rowId, "stale-obj");

      expect(result.properties).toEqual([]);
      // The CDP call must have been reached — otherwise an ownership rejection
      // would be indistinguishable from the "Could not find object" path.
      expect(debuggerMock.sendCommand).toHaveBeenCalledWith(
        "Runtime.getProperties",
        expect.objectContaining({ objectId: "stale-obj" })
      );
    });

    it("tracks group depth correctly", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      // startGroup → depth 0, then children at depth 1
      messageListener({}, "Runtime.consoleAPICalled", {
        type: "startGroup",
        args: [{ type: "string", value: "group" }],
        timestamp: 1000,
      });

      messageListener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "inside" }],
        timestamp: 1001,
      });

      messageListener({}, "Runtime.consoleAPICalled", {
        type: "endGroup",
        args: [],
        timestamp: 1002,
      });

      messageListener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "outside" }],
        timestamp: 1003,
      });

      const calls = embedderMock.send.mock.calls.filter(
        ([ch]: string[]) => ch === "webview:console-message"
      );
      // endGroup doesn't produce a row, so 3 messages
      expect(calls).toHaveLength(3);
      expect(calls[0][1].groupDepth).toBe(0); // startGroup header at depth 0
      expect(calls[1][1].groupDepth).toBe(1); // child at depth 1
      expect(calls[2][1].groupDepth).toBe(0); // after endGroup, back to depth 0
    });

    it("sends a row nowhere when the guest has no embedder", async () => {
      // Broadcasting would hand the row to every project view, so a guest with
      // no embedder has nobody its rows belong to.
      mockWebContents.hostWebContents = null;

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      getMessageListener()({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "orphan" }],
        timestamp: 3000,
      });

      expect(embedderMock.send).not.toHaveBeenCalled();
      expect(sendToRenderer).not.toHaveBeenCalled();
      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("sends nothing once the embedder is destroyed", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      embedderMock.isDestroyed.mockReturnValue(true);

      getMessageListener()({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "late" }],
        timestamp: 3001,
      });

      expect(embedderMock.send).not.toHaveBeenCalled();
      expect(broadcastToRenderer).not.toHaveBeenCalled();
    });

    it("takes up a live embedder when capture restarts after the cached one was destroyed", async () => {
      cleanup = registerWebviewHandlers(deps);
      const start = getHandler("webview:start-console-capture");
      await start(null, 42, "pane-1");
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      // The session outlives the stop; the embedder it holds does not.
      embedderMock.isDestroyed.mockReturnValue(true);
      const nextEmbedder = { id: 8, send: vi.fn(), isDestroyed: vi.fn(() => false) };
      mockWebContents.hostWebContents = nextEmbedder;
      await start(null, 42, "pane-1");

      getMessageListener()({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "after restart" }],
        timestamp: 3002,
      });

      expect(nextEmbedder.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({ paneId: "pane-1", summaryText: "after restart" })
      );
      expect(embedderMock.send).not.toHaveBeenCalled();
    });

    it("routes rows and context resets to the guest's embedder while another project's view is active", async () => {
      // Project A's view embeds the guest; project B's view is the window's
      // active app view, which is all a window-level send can reach.
      const embedderA = { id: 101, send: vi.fn(), isDestroyed: vi.fn(() => false) };
      const activeB = { id: 202, send: vi.fn(), isDestroyed: vi.fn(() => false) };
      mockWebContents.hostWebContents = embedderA;
      browserWindowMock.fromWebContents.mockReturnValue({
        webContents: activeB,
        isDestroyed: vi.fn(() => false),
      });

      try {
        cleanup = registerWebviewHandlers(deps);
        await getHandler("webview:start-console-capture")(null, 42, "pane-a");
        const messageListener = getMessageListener();

        messageListener({}, "Runtime.consoleAPICalled", {
          type: "error",
          args: [{ type: "string", value: "[vite] hmr failed" }],
          timestamp: 4000,
        });
        messageListener({}, "Runtime.exceptionThrown", {
          timestamp: 4001,
          exceptionDetails: { text: "Uncaught", exception: { type: "string", value: "boom" } },
        });
        messageListener({}, "Log.entryAdded", {
          entry: { source: "network", level: "error", text: "GET /@vite/client 504" },
        });
        messageListener({}, "Runtime.executionContextsCleared", {});
        const detachCall = debuggerMock.on.mock.calls.find(
          ([event]: string[]) => event === "detach"
        );
        (detachCall![1] as (event: unknown, reason: string) => void)({}, "target closed");

        const channelsTo = (target: { send: ReturnType<typeof vi.fn> }) =>
          target.send.mock.calls.map(([channel]: string[]) => channel);
        expect(channelsTo(embedderA)).toEqual([
          "webview:console-message",
          "webview:console-message",
          "webview:console-message",
          "webview:console-context-cleared",
          "webview:console-context-cleared",
        ]);
        const payloads = embedderA.send.mock.calls.map(([, payload]) => payload);
        expect(payloads.slice(0, 3)).toEqual([
          expect.objectContaining({ paneId: "pane-a", summaryText: "[vite] hmr failed" }),
          expect.objectContaining({ paneId: "pane-a", summaryText: "Uncaught" }),
          expect.objectContaining({ paneId: "pane-a", summaryText: "GET /@vite/client 504" }),
        ]);
        const [cleared, detached] = payloads.slice(3) as Array<{
          paneId: string;
          navigationGeneration: number;
        }>;
        expect(cleared.paneId).toBe("pane-a");
        expect(detached).toEqual({
          paneId: "pane-a",
          navigationGeneration: cleared.navigationGeneration + 1,
        });
        expect(activeB.send).not.toHaveBeenCalled();
        expect(embedderMock.send).not.toHaveBeenCalled();
        expect(sendToRenderer).not.toHaveBeenCalled();
        expect(broadcastToRenderer).not.toHaveBeenCalled();
      } finally {
        browserWindowMock.fromWebContents.mockReturnValue(null);
      }
    });

    it("enables Runtime and Log only once across multiple panes", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");
      await handler(null, 42, "pane-2");

      const runtimeEnableCalls = debuggerMock.sendCommand.mock.calls.filter(
        ([cmd]: string[]) => cmd === "Runtime.enable"
      );
      const logEnableCalls = debuggerMock.sendCommand.mock.calls.filter(
        ([cmd]: string[]) => cmd === "Log.enable"
      );
      expect(runtimeEnableCalls).toHaveLength(1);
      expect(logEnableCalls).toHaveLength(1);
    });

    it("disables Log domain when the last pane stops", async () => {
      cleanup = registerWebviewHandlers(deps);
      const startHandler = getHandler("webview:start-console-capture");
      const stopHandler = getHandler("webview:stop-console-capture");
      await startHandler(null, 42, "pane-1");
      await startHandler(null, 42, "pane-2");

      await stopHandler(null, 42, "pane-1");
      expect(debuggerMock.sendCommand).not.toHaveBeenCalledWith("Log.disable");

      await stopHandler(null, 42, "pane-2");
      expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Log.disable");
      expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Runtime.disable");
    });

    it("forwards Runtime.exceptionThrown as an error row", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      messageListener({}, "Runtime.exceptionThrown", {
        timestamp: 5000,
        exceptionDetails: {
          text: "Uncaught",
          exception: { type: "object", description: "TypeError: boom\n  at foo (a.js:1:1)" },
          stackTrace: {
            callFrames: [{ functionName: "foo", url: "a.js", lineNumber: 0, columnNumber: 0 }],
          },
        },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          paneId: "pane-1",
          level: "error",
          cdpType: "error",
          summaryText: "TypeError: boom\n  at foo (a.js:1:1)",
          stackTrace: { callFrames: [expect.objectContaining({ functionName: "foo" })] },
        })
      );
    });

    it("falls back to exceptionDetails.text when description is absent", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      messageListener({}, "Runtime.exceptionThrown", {
        timestamp: 5000,
        exceptionDetails: { text: "Uncaught (in promise) plain string" },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          level: "error",
          cdpType: "error",
          summaryText: "Uncaught (in promise) plain string",
        })
      );
    });

    it("maps Log.entryAdded level and source onto the row", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      messageListener({}, "Log.entryAdded", {
        entry: {
          source: "security",
          level: "error",
          text: "Refused to load script (CSP)",
          timestamp: 6000,
          url: "https://example.com",
          lineNumber: 12,
        },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          paneId: "pane-1",
          level: "error",
          cdpType: "log-entry",
          category: "security",
          summaryText: "Refused to load script (CSP)",
        })
      );
    });

    it("maps verbose Log.entryAdded level to log and unknown source to other", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      messageListener({}, "Log.entryAdded", {
        entry: { source: "appcache", level: "verbose", text: "v", timestamp: 1 },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({ level: "log", cdpType: "log-entry", category: "other" })
      );
    });

    it("still captures Runtime.consoleAPICalled when Log.enable fails", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Log.enable") return Promise.reject(new Error("Log domain unsupported"));
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageCall = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      );
      expect(messageCall).toBeDefined();
      messageCall![1]({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "still works" }],
        timestamp: 1000,
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({ paneId: "pane-1", summaryText: "still works" })
      );
      warnSpy.mockRestore();
    });

    it("fans exceptionThrown and Log.entryAdded out to every pane", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");
      await handler(null, 42, "pane-2");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      messageListener({}, "Runtime.exceptionThrown", {
        timestamp: 1,
        exceptionDetails: { text: "Uncaught Error: x" },
      });
      messageListener({}, "Log.entryAdded", {
        entry: { source: "network", level: "error", text: "failed", timestamp: 2 },
      });

      const rows = embedderMock.send.mock.calls
        .filter((call): call is [string, any] => call[0] === "webview:console-message")
        .map((call) => call[1] as { paneId: string; cdpType: string });
      const exceptionPanes = rows.filter((r) => r.cdpType === "error").map((r) => r.paneId);
      const logPanes = rows.filter((r) => r.cdpType === "log-entry").map((r) => r.paneId);
      expect(exceptionPanes.sort()).toEqual(["pane-1", "pane-2"]);
      expect(logPanes.sort()).toEqual(["pane-1", "pane-2"]);
    });

    it("resets the Log.entryAdded rate-limit window after it elapses", async () => {
      vi.useFakeTimers();
      try {
        cleanup = registerWebviewHandlers(deps);
        const handler = getHandler("webview:start-console-capture");
        await handler(null, 42, "pane-1");

        const messageListener = debuggerMock.on.mock.calls.find(
          ([event]: string[]) => event === "message"
        )![1];

        const evt = {
          entry: {
            source: "network",
            level: "warning",
            text: "slow",
            timestamp: 1,
            url: "https://x.test/a",
            lineNumber: 3,
          },
        };
        for (let i = 0; i < 6; i++) messageListener({}, "Log.entryAdded", evt);
        const countAfterFlood = embedderMock.send.mock.calls.filter(
          (call): call is [string, { cdpType?: string }] =>
            call[0] === "webview:console-message" && (call[1] as any).cdpType === "log-entry"
        ).length;
        expect(countAfterFlood).toBe(5);

        vi.advanceTimersByTime(5_001);
        messageListener({}, "Log.entryAdded", evt);

        const totalAfterReset = embedderMock.send.mock.calls.filter(
          (call): call is [string, { cdpType?: string }] =>
            call[0] === "webview:console-message" && (call[1] as any).cdpType === "log-entry"
        ).length;
        expect(totalAfterReset).toBe(6);
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses the fallback summary for malformed Runtime.exceptionThrown payloads", async () => {
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await handler(null, 42, "pane-1");

      const messageListener = debuggerMock.on.mock.calls.find(
        ([event]: string[]) => event === "message"
      )![1];

      expect(() => messageListener({}, "Runtime.exceptionThrown", null)).not.toThrow();
      messageListener({}, "Runtime.exceptionThrown", {
        timestamp: 1,
        exceptionDetails: { exception: { type: "object" } },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          level: "error",
          cdpType: "error",
          summaryText: "Uncaught (unknown exception)",
          args: [],
        })
      );
    });
  });

  describe("ownership validation", () => {
    it("handleSetLifecycleState returns early for unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:set-lifecycle-state");
      await expect(handler(null, 42, true)).resolves.toBeUndefined();
      expect(debuggerMock.attach).not.toHaveBeenCalled();
      expect(debuggerMock.sendCommand).not.toHaveBeenCalled();
    });

    it("handleStartConsoleCapture returns early for unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:start-console-capture");
      await expect(handler(null, 42, "pane-1")).resolves.toBeUndefined();
      expect(webContentsMock.fromId).not.toHaveBeenCalled();
      expect(debuggerMock.attach).not.toHaveBeenCalled();
      expect(debuggerMock.sendCommand).not.toHaveBeenCalled();
    });

    it("handleStopConsoleCapture returns early for unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:stop-console-capture");
      await expect(handler(null, 42, "pane-1")).resolves.toBeUndefined();
      expect(webContentsMock.fromId).not.toHaveBeenCalled();
    });

    it("handleClearConsoleCapture returns early for unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:clear-console-capture");
      await expect(handler(null, 42, "pane-1")).resolves.toBeUndefined();
      expect(webContentsMock.fromId).not.toHaveBeenCalled();
    });

    it("handleGetConsoleProperties returns empty for unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      const handler = getHandler("webview:get-console-properties");
      const result = await handler(null, 42, "pane-1", 0, "obj-123");
      expect(result).toEqual({ properties: [] });
      expect(debuggerMock.sendCommand).not.toHaveBeenCalled();
    });
  });

  describe("console capture ordering and replay (#12298)", () => {
    /**
     * Chrome replays the guest's buffered console messages as a side effect of
     * `Runtime.enable`, before the command resolves. Modelling that here is the
     * whole point: with the old enable-then-bind ordering the replayed row has
     * nobody listening and is lost.
     */
    function replayOnRuntimeEnable(rows: Array<Record<string, unknown>>) {
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.enable") {
          const call = debuggerMock.on.mock.calls.find(([event]: string[]) => event === "message");
          const listener = call?.[1] as
            | ((event: unknown, method: string, params: unknown) => void)
            | undefined;
          for (const row of rows) listener?.({}, "Runtime.consoleAPICalled", row);
        }
        return Promise.resolve();
      });
    }

    function consoleRows() {
      return embedderMock.send.mock.calls
        .filter(([channel]: string[]) => channel === "webview:console-message")
        .map((call) => call[1] as { summaryText: string });
    }

    it("binds the CDP message listener before enabling the Runtime domain", async () => {
      const order: string[] = [];
      debuggerMock.on.mockImplementation((event: string) => {
        order.push(`on:${event}`);
      });
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        order.push(`send:${cmd}`);
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(order).toContain("on:message");
      expect(order).toContain("send:Runtime.enable");
      expect(order.indexOf("on:message")).toBeLessThan(order.indexOf("send:Runtime.enable"));
      debuggerMock.on.mockReset();
    });

    it("captures console messages replayed during Runtime.enable", async () => {
      replayOnRuntimeEnable([
        { type: "log", args: [{ type: "string", value: "AUDIT_BEFORE_ENABLE" }], timestamp: 1000 },
      ]);

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual(["AUDIT_BEFORE_ENABLE"]);
    });

    it("does not re-deliver replayed messages after a stop/start cycle", async () => {
      const buffered = {
        type: "log",
        args: [{ type: "string", value: "STARTUP" }],
        timestamp: 1000,
      };
      replayOnRuntimeEnable([buffered]);

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      // Pin the first delivery: without it, an ordering-only regression that
      // lost the startup row here and re-delivered it on the second start
      // would still satisfy the combined assertion below.
      expect(consoleRows().map((row) => row.summaryText)).toEqual(["STARTUP"]);
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      // The guest logged again while capture was off; the next enable replays
      // both, and only the newer one is still news to the renderer.
      replayOnRuntimeEnable([
        buffered,
        { type: "log", args: [{ type: "string", value: "WHILE_STOPPED" }], timestamp: 2000 },
      ]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual(["STARTUP", "WHILE_STOPPED"]);
    });

    it("keeps distinct messages that share a millisecond in the first replay", async () => {
      // CDP timestamps are epoch milliseconds and are neither unique nor
      // strictly increasing. A watermark that only compared timestamps would
      // keep the first of these and silently drop the rest — rows the renderer
      // has never seen.
      replayOnRuntimeEnable([
        { type: "log", args: [{ type: "string", value: "first" }], timestamp: 1000 },
        { type: "log", args: [{ type: "string", value: "second" }], timestamp: 1000 },
        { type: "log", args: [{ type: "string", value: "third" }], timestamp: 1000 },
      ]);

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual(["first", "second", "third"]);
    });

    it("reconciles a same-millisecond replay against how many were delivered", async () => {
      const tied = (value: string) => ({
        type: "log",
        args: [{ type: "string", value }],
        timestamp: 1000,
      });
      replayOnRuntimeEnable([tied("first"), tied("second")]);

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      // The guest logged a third message in that same millisecond while
      // capture was off. Two were already delivered, so exactly two are
      // skipped and the third comes through.
      replayOnRuntimeEnable([tied("first"), tied("second"), tied("third")]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual(["first", "second", "third"]);
    });

    it("does not re-deliver replayed exceptions after a stop/start cycle", async () => {
      const thrown = {
        timestamp: 1000,
        exceptionDetails: { exception: { description: "TypeError: boom" } },
      };
      const replayExceptions = (events: Array<Record<string, unknown>>) => {
        debuggerMock.sendCommand.mockImplementation((cmd: string) => {
          if (cmd === "Runtime.enable") {
            const call = debuggerMock.on.mock.calls.find(
              ([event]: string[]) => event === "message"
            );
            const listener = call?.[1] as
              | ((event: unknown, method: string, params: unknown) => void)
              | undefined;
            for (const event of events) listener?.({}, "Runtime.exceptionThrown", event);
          }
          return Promise.resolve();
        });
      };

      replayExceptions([thrown]);
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      replayExceptions([
        thrown,
        {
          timestamp: 2000,
          exceptionDetails: { exception: { description: "ReferenceError: later" } },
        },
      ]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual([
        "TypeError: boom",
        "ReferenceError: later",
      ]);
    });

    it("serializes a start issued while the last stop is still tearing down", async () => {
      let resolveDisable: () => void = () => {};
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.disable") {
          return new Promise<void>((resolve) => {
            resolveDisable = resolve;
          });
        }
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      const stopping = getHandler("webview:stop-console-capture")(null, 42, "pane-1");
      // Let the stop drop its pane and reach the pending Runtime.disable.
      await vi.waitFor(() => {
        expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Runtime.disable");
      });

      // A new pane arrives mid-teardown. Interleaved, it would see the domain
      // still enabled, skip enabling, and then be silently switched off by the
      // stop finishing underneath it. Queued, it runs after the stop and
      // enables the domain for itself.
      const restarting = getHandler("webview:start-console-capture")(null, 42, "pane-2");
      resolveDisable();
      await Promise.all([stopping, restarting]);

      expect(debuggerMock.sendCommand).toHaveBeenCalledWith("Runtime.disable");
      const enableCalls = debuggerMock.sendCommand.mock.calls.filter(
        ([cmd]: string[]) => cmd === "Runtime.enable"
      );
      expect(enableCalls).toHaveLength(2);
    });

    it("re-delivers a new document's startup messages after navigating while stopped", async () => {
      // Navigation with capture off empties the guest's buffer without an
      // executionContextsCleared anyone is listening for. Carrying the old
      // document's bookkeeping across would skip the new page's startup logs.
      mockWebContents.getURL.mockReturnValue("http://localhost:5173/");
      replayOnRuntimeEnable([
        { type: "log", args: [{ type: "string", value: "page-one" }], timestamp: 1000 },
      ]);

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      mockWebContents.getURL.mockReturnValue("http://localhost:5173/other");
      replayOnRuntimeEnable([
        { type: "log", args: [{ type: "string", value: "page-two boot" }], timestamp: 500 },
      ]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual(["page-one", "page-two boot"]);
    });

    it("realigns after console.clear() empties the guest buffer", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      const listener = getMessageListener();

      listener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "before" }],
        timestamp: 1000,
      });
      listener({}, "Runtime.consoleAPICalled", { type: "clear", args: [], timestamp: 1001 });
      listener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "after" }],
        timestamp: 1002,
      });
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      // The guest buffer now holds only the clear and what followed it, so a
      // restart must skip exactly those two and admit nothing twice.
      replayOnRuntimeEnable([
        { type: "clear", args: [], timestamp: 1001 },
        { type: "log", args: [{ type: "string", value: "after" }], timestamp: 1002 },
        { type: "log", args: [{ type: "string", value: "fresh" }], timestamp: 2000 },
      ]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      // The empty string is the `clear` event's own row. Emitting a blank row
      // for console.clear() predates this change — `clear` is not even in
      // CdpConsoleType — and is left alone here.
      expect(consoleRows().map((row) => row.summaryText)).toEqual(["before", "", "after", "fresh"]);
    });

    it("keeps the session usable for a start queued behind a failed one", async () => {
      // The first start's Runtime.enable fails while the guest survives. Its
      // cleanup must not delete the session a queued start already holds, and
      // must null the listener refs so that start rebinds rather than assuming
      // listeners are live.
      let failEnable = true;
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.enable" && failEnable) {
          failEnable = false;
          return Promise.reject(new Error("Target closed"));
        }
        return Promise.resolve();
      });

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      debuggerMock.on.mockClear();
      await getHandler("webview:start-console-capture")(null, 42, "pane-2");

      expect(debuggerMock.on).toHaveBeenCalledWith("message", expect.any(Function));
      const listener = getMessageListener();
      listener({}, "Runtime.consoleAPICalled", {
        type: "log",
        args: [{ type: "string", value: "recovered" }],
        timestamp: 1000,
      });
      expect(consoleRows().map((row) => row.summaryText)).toContain("recovered");
    });

    it("does not re-deliver replayed Log entries after a stop/start cycle", async () => {
      // Log.enable replays the guest's stored entries the same way Runtime does.
      const buffered = {
        entry: { source: "network", level: "error", text: "CSP violation", timestamp: 1000 },
      };
      const replayLogOnEnable = (entries: Array<Record<string, unknown>>) => {
        debuggerMock.sendCommand.mockImplementation((cmd: string) => {
          if (cmd === "Log.enable") {
            const call = debuggerMock.on.mock.calls.find(
              ([event]: string[]) => event === "message"
            );
            const listener = call?.[1] as
              | ((event: unknown, method: string, params: unknown) => void)
              | undefined;
            for (const entry of entries) listener?.({}, "Log.entryAdded", entry);
          }
          return Promise.resolve();
        });
      };

      replayLogOnEnable([buffered]);
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");

      replayLogOnEnable([
        buffered,
        {
          entry: { source: "network", level: "error", text: "later failure", timestamp: 2000 },
        },
      ]);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(consoleRows().map((row) => row.summaryText)).toEqual([
        "CSP violation",
        "later failure",
      ]);
    });

    it("does not rebind listeners across a stop/start cycle", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      const listener = getMessageListener();
      await getHandler("webview:stop-console-capture")(null, 42, "pane-1");
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      // Counting binds no longer isolates this session — the CDP lease service
      // binds its own context tracker per lease cycle — so assert on the
      // session's own listener instead: bound exactly once, never unbound.
      const binds = debuggerMock.on.mock.calls.filter(
        ([event, bound]: unknown[]) => event === "message" && bound === listener
      );
      expect(binds).toHaveLength(1);
      expect(debuggerMock.off).not.toHaveBeenCalledWith("message", listener);
    });

    it("unbinds listeners when Runtime.enable fails for the only pane", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) =>
        cmd === "Runtime.enable" ? Promise.reject(new Error("Target closed")) : Promise.resolve()
      );

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      expect(debuggerMock.off).toHaveBeenCalledWith("message", expect.any(Function));
      expect(debuggerMock.off).toHaveBeenCalledWith("detach", expect.any(Function));
    });
  });

  describe("console object ownership (#12298)", () => {
    function releasedIds() {
      return debuggerMock.sendCommand.mock.calls
        .filter(([cmd]: string[]) => cmd === "Runtime.releaseObject")
        .map((call) => (call[1] as { objectId: string }).objectId);
    }

    function emitObjects(listener: ReturnType<typeof getMessageListener>, ids: string[]) {
      for (const objectId of ids) {
        listener({}, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ type: "object", objectId, className: "Object" }],
          timestamp: 1000,
        });
      }
    }

    function lastRowId(): number {
      const sent = embedderMock.send.mock.calls.filter(
        ([channel]: string[]) => channel === "webview:console-message"
      );
      return (sent[sent.length - 1][1] as { id: number }).id;
    }

    it("releases a row's handles as it ages out of the live window (#17067)", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      const ids = Array.from({ length: MAX_LIVE_OBJECT_ROWS + 2 }, (_, i) => `obj-${i}`);

      emitObjects(getMessageListener(), ids);

      // Only the two rows pushed out of the window let go of their objects;
      // the rows themselves stay on screen as previews.
      expect(releasedIds()).toEqual(["obj-0", "obj-1"]);
    });

    it("never pins more than the live window, however many rows the console keeps", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      const ids = Array.from({ length: MAX_CONSOLE_ROWS + 2 }, (_, i) => `obj-${i}`);

      emitObjects(getMessageListener(), ids);

      // Each handle is released exactly once, when its row ages out — falling
      // off the row cap later releases nothing twice.
      const released = releasedIds();
      expect(new Set(released).size).toBe(released.length);
      expect(released).toEqual(ids.slice(0, ids.length - MAX_LIVE_OBJECT_ROWS));
    });

    it("reports a row aged out of the live window as released (#17067)", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "aged-obj");
      emitObjects(
        getMessageListener(),
        Array.from({ length: MAX_LIVE_OBJECT_ROWS }, (_, i) => `newer-${i}`)
      );

      debuggerMock.sendCommand.mockClear();
      const result = await getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-1",
        rowId,
        "aged-obj"
      );

      expect(result).toEqual({ properties: [], released: true });
      expect(debuggerMock.sendCommand).not.toHaveBeenCalledWith(
        "Runtime.getProperties",
        expect.anything()
      );
    });

    it("keeps an expanded row's handles past the live window until it leaves the row cap", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "inspected-obj");
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.resolve({
            result: [
              {
                name: "nested",
                value: { type: "object", objectId: "nested-obj", className: "Object" },
                enumerable: true,
              },
            ],
          });
        }
        return Promise.resolve();
      });
      await getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-1",
        rowId,
        "inspected-obj"
      );
      const listener = getMessageListener();

      emitObjects(
        listener,
        Array.from({ length: MAX_LIVE_OBJECT_ROWS + 5 }, (_, i) => `newer-${i}`)
      );
      expect(releasedIds()).not.toContain("inspected-obj");
      debuggerMock.sendCommand.mockClear();
      await getHandler("webview:get-console-properties")(null, 42, "pane-1", rowId, "nested-obj");
      expect(debuggerMock.sendCommand).toHaveBeenCalledWith(
        "Runtime.getProperties",
        expect.objectContaining({ objectId: "nested-obj" })
      );

      // The rest of the cap fills behind it, which takes the row off screen.
      emitObjects(
        listener,
        Array.from({ length: MAX_CONSOLE_ROWS }, (_, i) => `filler-${i}`)
      );
      expect(releasedIds()).toContain("inspected-obj");
      expect(releasedIds()).toContain("nested-obj");
    });

    it("keeps a handle another pane on the guest still holds (#17067)", async () => {
      cleanup = registerWebviewHandlers(deps);
      const start = getHandler("webview:start-console-capture");
      await start(null, 42, "pane-1");
      await start(null, 42, "pane-2");
      const listener = getMessageListener();
      emitObjects(listener, ["shared-obj"]);
      const rows = embedderMock.send.mock.calls
        .filter(([channel]: string[]) => channel === "webview:console-message")
        .map((call) => call[1] as { id: number; paneId: string });
      const pane2Row = rows.find((row) => row.paneId === "pane-2")!.id;
      debuggerMock.sendCommand.mockImplementation((cmd: string) =>
        Promise.resolve(cmd === "Runtime.getProperties" ? { result: [] } : undefined)
      );
      await getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-2",
        pane2Row,
        "shared-obj"
      );

      // Both panes age the row out; only pane-1 lets go of it.
      emitObjects(
        listener,
        Array.from({ length: MAX_LIVE_OBJECT_ROWS }, (_, i) => `newer-${i}`)
      );

      expect(releasedIds()).not.toContain("shared-obj");
      // A handle neither pane holds any more still goes.
      emitObjects(listener, ["one-more"]);
      expect(releasedIds()).toContain("newer-0");
    });

    it("records nothing for a pane whose capture is stopping (#17067)", async () => {
      cleanup = registerWebviewHandlers(deps);
      await emitObjectRow("pane-1", "first-obj");
      const listener = getMessageListener();
      let finishRelease: () => void = () => {};
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.releaseObject") {
          return new Promise<void>((resolve) => {
            finishRelease = resolve;
          });
        }
        return Promise.resolve();
      });
      const rowsBefore = lastRowId();

      const stopping = getHandler("webview:stop-console-capture")(null, 42, "pane-1");
      await vi.waitFor(() => expect(releasedIds()).toContain("first-obj"));
      emitObjects(listener, ["late-obj"]);
      finishRelease();
      await stopping;

      // A row logged while the release was in flight would be recorded into a
      // ledger nothing releases any more.
      expect(lastRowId()).toBe(rowsBefore);
    });

    it("attributes nested handles from an expansion to the row that owns them", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "root-obj");

      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.resolve({
            result: [
              {
                name: "nested",
                value: { type: "object", objectId: "nested-obj", className: "Object" },
                enumerable: true,
              },
            ],
          });
        }
        return Promise.resolve();
      });
      await getHandler("webview:get-console-properties")(null, 42, "pane-1", rowId, "root-obj");

      await getHandler("webview:clear-console-capture")(null, 42, "pane-1");

      expect(releasedIds()).toContain("root-obj");
      expect(releasedIds()).toContain("nested-obj");
    });

    it("releases nested handles whose owning row was cleared mid-request", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "root-obj");

      let resolveProperties: (value: unknown) => void = () => {};
      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return new Promise((resolve) => {
            resolveProperties = resolve;
          });
        }
        return Promise.resolve();
      });

      const pending = getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-1",
        rowId,
        "root-obj"
      );
      await getHandler("webview:clear-console-capture")(null, 42, "pane-1");
      resolveProperties({
        result: [
          {
            name: "nested",
            value: { type: "object", objectId: "late-nested", className: "Object" },
            enumerable: true,
          },
        ],
      });
      await pending;

      // The row lost ownership while the request was in flight, so the late
      // descendant must be released rather than resurrect the released row.
      expect(releasedIds()).toContain("late-nested");
    });

    it("evicts one row's handles without touching a row still on screen", async () => {
      // The claim is per-row ownership, not per-pane: pane-wide tracking would
      // satisfy the eviction test above just as well.
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      const listener = getMessageListener();

      const emit = (objectId: string, timestamp: number) => {
        listener({}, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ type: "object", objectId, className: "Object" }],
          timestamp,
        });
      };

      emit("old-obj", 1000);
      // Rows carrying no handles still occupy renderer rows, so they have to
      // count toward the live window or release drifts out of step with the
      // store.
      for (let i = 0; i < MAX_LIVE_OBJECT_ROWS - 1; i++) {
        listener({}, "Runtime.consoleAPICalled", {
          type: "log",
          args: [{ type: "string", value: `filler-${i}` }],
          timestamp: 1001 + i,
        });
      }
      emit("kept-obj", 9000);

      // Exactly one row past the window, so only the oldest is released.
      expect(releasedIds()).toEqual(["old-obj"]);
    });

    it("releases internal and private property handles the UI never renders", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "root-obj");

      debuggerMock.sendCommand.mockImplementation((cmd: string) => {
        if (cmd === "Runtime.getProperties") {
          return Promise.resolve({
            result: [
              {
                name: "visible",
                get: { type: "function", objectId: "getter-obj" },
                enumerable: true,
              },
            ],
            internalProperties: [
              { name: "[[Prototype]]", value: { type: "object", objectId: "proto-obj" } },
            ],
            privateProperties: [
              { name: "#secret", value: { type: "object", objectId: "private-obj" } },
            ],
          });
        }
        return Promise.resolve();
      });
      await getHandler("webview:get-console-properties")(null, 42, "pane-1", rowId, "root-obj");
      await getHandler("webview:clear-console-capture")(null, 42, "pane-1");

      for (const id of ["getter-obj", "proto-obj", "private-obj"]) {
        expect(releasedIds()).toContain(id);
      }
    });

    it("refuses an objectId the named row does not own", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "root-obj");

      debuggerMock.sendCommand.mockClear();
      const result = await getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-1",
        rowId,
        "some-other-objects-handle"
      );

      expect(result).toEqual({ properties: [] });
      expect(debuggerMock.sendCommand).not.toHaveBeenCalledWith(
        "Runtime.getProperties",
        expect.anything()
      );
    });

    it("refuses to expand a row that no longer owns its handles", async () => {
      cleanup = registerWebviewHandlers(deps);
      const rowId = await emitObjectRow("pane-1", "root-obj");
      await getHandler("webview:clear-console-capture")(null, 42, "pane-1");

      debuggerMock.sendCommand.mockClear();
      const result = await getHandler("webview:get-console-properties")(
        null,
        42,
        "pane-1",
        rowId,
        "root-obj"
      );

      // Flagged, so the renderer stops offering an expansion that can only
      // come back empty.
      expect(result).toEqual({ properties: [], released: true });
      expect(debuggerMock.sendCommand).not.toHaveBeenCalledWith(
        "Runtime.getProperties",
        expect.anything()
      );
    });
  });

  describe("session disposal (#12298)", () => {
    it("disposes the session when the guest is destroyed", async () => {
      const destroyCallbacks: Array<() => void> = [];
      mockWebContents.once.mockImplementation((event: string, cb: () => void) => {
        if (event === "destroyed") destroyCallbacks.push(cb);
      });

      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      // The session's own hook, plus the CDP lease service's.
      expect(destroyCallbacks).toHaveLength(2);

      for (const callback of destroyCallbacks) callback();

      // Disposal detached the listeners, so the next start has to bind fresh
      // ones rather than reuse a session for a guest that is gone.
      expect(debuggerMock.off).toHaveBeenCalledWith("message", expect.any(Function));
      debuggerMock.on.mockClear();
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");
      expect(debuggerMock.on).toHaveBeenCalledWith("message", expect.any(Function));
    });
  });

  describe("scroll position sentinel (#12298)", () => {
    it("returns a genuine zero when the page is at the top", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) =>
        cmd === "Page.getLayoutMetrics"
          ? Promise.resolve({ cssLayoutViewport: { pageY: 0 } })
          : Promise.resolve()
      );

      cleanup = registerWebviewHandlers(deps);
      await expect(getHandler("webview:get-scroll-position")(null, 42)).resolves.toBe(0);
    });

    it("returns null when the CDP read fails", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) =>
        cmd === "Page.getLayoutMetrics"
          ? Promise.reject(new Error("Target closed"))
          : Promise.resolve()
      );

      cleanup = registerWebviewHandlers(deps);
      await expect(getHandler("webview:get-scroll-position")(null, 42)).resolves.toBeNull();
    });

    it("returns null when the layout metrics are missing", async () => {
      debuggerMock.sendCommand.mockImplementation((cmd: string) =>
        cmd === "Page.getLayoutMetrics" ? Promise.resolve({}) : Promise.resolve()
      );

      cleanup = registerWebviewHandlers(deps);
      await expect(getHandler("webview:get-scroll-position")(null, 42)).resolves.toBeNull();
    });

    it("returns null for an unregistered webContentsId", async () => {
      mockDialogService.getPanelId.mockReturnValue(undefined);
      cleanup = registerWebviewHandlers(deps);
      await expect(getHandler("webview:get-scroll-position")(null, 42)).resolves.toBeNull();
    });
  });

  describe("stack frame coordinates (#12298)", () => {
    it("converts zero-based CDP line/column to one-based file locations", async () => {
      cleanup = registerWebviewHandlers(deps);
      await getHandler("webview:start-console-capture")(null, 42, "pane-1");

      getMessageListener()({}, "Runtime.consoleAPICalled", {
        type: "error",
        args: [{ type: "string", value: "boom" }],
        timestamp: 1000,
        stackTrace: {
          callFrames: [
            {
              functionName: "boot",
              url: "http://localhost:5173/main.ts",
              lineNumber: 0,
              columnNumber: 0,
            },
            {
              functionName: "run",
              url: "http://localhost:5173/main.ts",
              lineNumber: 41,
              columnNumber: 7,
            },
          ],
        },
      });

      expect(embedderMock.send).toHaveBeenCalledWith(
        "webview:console-message",
        expect.objectContaining({
          stackTrace: {
            callFrames: [
              expect.objectContaining({ lineNumber: 1, columnNumber: 1 }),
              expect.objectContaining({ lineNumber: 42, columnNumber: 8 }),
            ],
          },
        })
      );
    });
  });
});

describe("webview:register-panel ownership", () => {
  let cleanup: (() => void) | null = null;
  const EMBEDDER_ID = 7;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetCdpLeasesForTests();
    webContentsMock.fromId.mockReturnValue(mockWebContents);
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWebContents.hostWebContents = { id: EMBEDDER_ID, isDestroyed: () => false };
    cleanup = registerWebviewHandlers(deps);
  });

  afterEach(() => {
    mockWebContents.hostWebContents = embedderMock;
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
  });

  function register(senderId: number, payload: unknown) {
    return getHandler("webview:register-panel")({ sender: { id: senderId } }, payload);
  }

  it("registers a webview the sender embeds", async () => {
    await register(EMBEDDER_ID, {
      webContentsId: 42,
      panelId: "preview-1",
      kind: "dev-preview",
    });
    expect(mockDialogService.registerPanel).toHaveBeenCalledWith(42, "preview-1", "dev-preview");
  });

  it("refuses a webContents the sender does not embed", async () => {
    // Otherwise any renderer could label another view's guest a dev preview
    // and have `SitePreviewBridge` bind to it.
    await expect(register(EMBEDDER_ID + 1, { webContentsId: 42, panelId: "p" })).rejects.toThrow(
      /does not|not a webview/i
    );
    expect(mockDialogService.registerPanel).not.toHaveBeenCalled();
  });

  it("refuses a webContents that is not an embedded guest at all", async () => {
    mockWebContents.hostWebContents = null;
    await expect(register(EMBEDDER_ID, { webContentsId: 42, panelId: "p" })).rejects.toThrow();
    expect(mockDialogService.registerPanel).not.toHaveBeenCalled();
  });

  it("registers nothing for a guest that has gone away", async () => {
    webContentsMock.fromId.mockReturnValue(null as unknown as typeof mockWebContents);
    await register(EMBEDDER_ID, { webContentsId: 42, panelId: "p" });
    expect(mockDialogService.registerPanel).not.toHaveBeenCalled();
  });

  it("still rejects a payload of the wrong shape", async () => {
    await expect(register(EMBEDDER_ID, { webContentsId: "42", panelId: "p" })).rejects.toThrow(
      /Invalid arguments/
    );
  });
});
