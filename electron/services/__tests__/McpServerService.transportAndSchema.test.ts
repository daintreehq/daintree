import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ElicitRequestSchema,
  type ElicitResult,
  type ClientCapabilities,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  ActionDispatchResult,
  ActionManifestEntry,
  ActionId,
  ActionKind,
  ActionDanger,
} from "../../../shared/types/actions.js";
import { CHANNELS } from "../../ipc/channels.js";

const testHomeDir = vi.hoisted(
  () => `${process.cwd()}/.vitest-mcp-home-${Math.random().toString(36).slice(2)}`
);

const electronMocks = vi.hoisted(() => {
  class IpcMainMock {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    handle = vi.fn();
    removeHandler = vi.fn();

    on(event: string, listener: (...args: unknown[]) => void): this {
      const eventListeners = this.listeners.get(event) ?? new Set();
      eventListeners.add(listener);
      this.listeners.set(event, eventListeners);
      return this;
    }

    removeListener(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }

    emit(event: string, ...args: unknown[]): boolean {
      const eventListeners = this.listeners.get(event);
      if (!eventListeners) {
        return false;
      }

      for (const listener of eventListeners) {
        listener(...args);
      }
      return eventListeners.size > 0;
    }

    removeAllListeners(): this {
      this.listeners.clear();
      return this;
    }
  }

  const ipcMain = new IpcMainMock();
  // Lookup table that backs the mocked `webContents.fromId(id)` — populated by
  // `createMockWindow` so per-session pinned dispatch (#7002) can resolve a
  // specific WebContents at MCP tool-call time, the same way Electron does.
  const webContentsById = new Map<number, unknown>();

  return {
    ipcMain,
    webContentsById,
  };
});

const storeState = vi.hoisted(() => ({
  mcpServer: {
    enabled: true,
    port: 0,
    apiKey: "",
    auditEnabled: true,
    auditMaxRecords: 500,
  },
}));

const storeMocks = vi.hoisted(() => ({
  get: vi.fn((key: string) => {
    if (key !== "mcpServer") {
      throw new Error(`Unexpected store key: ${key}`);
    }
    return storeState.mcpServer;
  }),
  set: vi.fn((key: string, value: typeof storeState.mcpServer) => {
    if (key !== "mcpServer") {
      throw new Error(`Unexpected store key: ${key}`);
    }
    storeState.mcpServer = value;
  }),
}));

const auditLogsState = vi.hoisted(() => ({
  mcpAuditLog: [] as Array<Record<string, unknown>>,
  mcpTurnOutcomeLog: [] as Array<Record<string, unknown>>,
}));

const auditLogsStoreMocks = vi.hoisted(() => ({
  get: vi.fn((key: string) => {
    if (key !== "mcpAuditLog" && key !== "mcpTurnOutcomeLog") {
      throw new Error(`Unexpected audit-logs store key: ${key}`);
    }
    return auditLogsState[key as keyof typeof auditLogsState];
  }),
  set: vi.fn((key: string, value: Array<Record<string, unknown>>) => {
    if (key !== "mcpAuditLog" && key !== "mcpTurnOutcomeLog") {
      throw new Error(`Unexpected audit-logs store key: ${key}`);
    }
    auditLogsState[key as keyof typeof auditLogsState] = value;
  }),
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const mocked = {
    ...actual,
    homedir: () => testHomeDir,
  };
  return {
    ...mocked,
    default: mocked,
  };
});

vi.mock("electron", () => ({
  ipcMain: electronMocks.ipcMain,
  webContents: {
    fromId: (id: number) => electronMocks.webContentsById.get(id),
  },
  BrowserWindow: class BrowserWindow {},
  app: { getVersion: () => "0.0.0-test" },
}));

vi.mock("../../store.js", () => ({
  store: {
    get: storeMocks.get,
    set: storeMocks.set,
  },
  auditLogsStore: {
    get: auditLogsStoreMocks.get,
    set: auditLogsStoreMocks.set,
  },
}));

vi.mock("../persistence/auditRingStore.js", () => ({
  auditRingStore: {
    readAll: (ring: string) => {
      if (ring !== "mcpAuditLog" && ring !== "mcpTurnOutcomeLog") {
        throw new Error(`Unexpected audit ring: ${ring}`);
      }
      return auditLogsState[ring as keyof typeof auditLogsState];
    },
    writeAll: (ring: string, records: Array<Record<string, unknown>>) => {
      if (ring !== "mcpAuditLog" && ring !== "mcpTurnOutcomeLog") {
        throw new Error(`Unexpected audit ring: ${ring}`);
      }
      auditLogsStoreMocks.set(ring, records);
    },
  },
}));

const paneTokenTiers = vi.hoisted(() => new Map<string, "core" | "full">());

vi.mock("../McpPaneConfigService.js", () => ({
  mcpPaneConfigService: {
    isValidPaneToken: (token: string) => paneTokenTiers.has(token),
    getTierForToken: (token: string) => paneTokenTiers.get(token),
  },
}));

vi.mock("../SystemSleepService.js", () => ({
  getSystemSleepService: vi.fn(() => ({
    getAwakeTimeSince: vi.fn(() => Number.MAX_SAFE_INTEGER),
    onWake: vi.fn(() => () => {}),
  })),
}));

import { McpServerService } from "../McpServerService.js";
import { NO_VIEW_HANDLE } from "../../ipc/endpoint.js";

type DispatchRequest = {
  requestId: string;
  actionId: string;
  args?: unknown;
  confirmed?: boolean;
  callerInfo?: { token4LastChars: string; userAgent: string };
  approvalOnly?: boolean;
  approvalReason?: string;
  requester?: unknown;
};

type TextToolResult = {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
};

function createManifestEntry(entry: {
  id: string;
  title: string;
  description: string;
  name?: string;
  category?: string;
  kind?: ActionKind;
  danger?: ActionDanger;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  enabled?: boolean;
  disabledReason?: string;
  requiresArgs?: boolean;
  mcpAnnotations?: ActionManifestEntry["mcpAnnotations"];
}): ActionManifestEntry {
  return {
    id: entry.id as ActionId,
    name: entry.name ?? entry.id,
    title: entry.title,
    description: entry.description,
    category: entry.category ?? "test",
    kind: entry.kind ?? "command",
    danger: entry.danger ?? "safe",
    inputSchema: entry.inputSchema,
    outputSchema: entry.outputSchema,
    enabled: entry.enabled ?? true,
    disabledReason: entry.disabledReason,
    requiresArgs: entry.requiresArgs ?? false,
    ...(entry.mcpAnnotations ? { mcpAnnotations: entry.mcpAnnotations } : {}),
  };
}

let nextWebContentsId = 100;

function createMockWindow(options?: {
  getManifest?: () => ActionManifestEntry[];
  dispatchAction?: (payload: DispatchRequest) =>
    | ActionDispatchResult
    | {
        result: ActionDispatchResult;
        confirmationDecision?: "approved" | "rejected" | "timeout";
      };
  senderIdOverride?: number;
  hostShellWebContentsId?: number;
}) {
  const getManifest = options?.getManifest ?? (() => []);
  const dispatchAction =
    options?.dispatchAction ??
    (() => ({
      ok: true,
      result: "ok",
    }));

  const projectViewWcId = nextWebContentsId++;
  const hostShellWcId = options?.hostShellWebContentsId ?? nextWebContentsId++;
  const senderId = options?.senderIdOverride ?? projectViewWcId;
  const destroyedListeners = new Set<() => void>();

  const webContents: {
    id: number;
    isDestroyed: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    removeListener: ReturnType<typeof vi.fn>;
    triggerDestroyed: () => void;
  } = {
    id: projectViewWcId,
    isDestroyed: vi.fn(() => false),
    send: vi.fn(
      (channel: string, payload: { requestId: string; actionId?: string; args?: unknown }) => {
        if (channel === CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) {
          queueMicrotask(() => {
            electronMocks.ipcMain.emit(
              CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
              { sender: { id: senderId } },
              {
                requestId: payload.requestId,
                manifest: getManifest(),
              }
            );
          });
          return;
        }

        if (channel === CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) {
          queueMicrotask(() => {
            const dispatched = dispatchAction(payload as DispatchRequest);
            const isEnvelope =
              typeof dispatched === "object" && dispatched !== null && !("ok" in dispatched);
            const envelope = isEnvelope
              ? (dispatched as {
                  result: ActionDispatchResult;
                  confirmationDecision?: "approved" | "rejected" | "timeout";
                })
              : { result: dispatched as ActionDispatchResult };
            electronMocks.ipcMain.emit(
              CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
              { sender: { id: senderId } },
              {
                requestId: payload.requestId,
                result: envelope.result,
                confirmationDecision: envelope.confirmationDecision,
              }
            );
          });
        }
      }
    ),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === "destroyed") {
        destroyedListeners.add(listener);
      }
    }),
    removeListener: vi.fn((event: string, listener: () => void) => {
      if (event === "destroyed") {
        destroyedListeners.delete(listener);
      }
    }),
    triggerDestroyed: () => {
      const listeners = Array.from(destroyedListeners);
      destroyedListeners.clear();
      for (const listener of listeners) listener();
    },
  };

  const hostShellWebContents = {
    id: hostShellWcId,
    isDestroyed: vi.fn(() => false),
    send: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
  };

  const browserWindow = {
    isDestroyed: vi.fn(() => false),
    webContents: hostShellWebContents,
  };

  const projectViewManager = {
    getActiveView: vi.fn((): { webContents: typeof webContents } | null => ({ webContents })),

    getWorkspaceRefForWebContents: vi.fn(() => null),
  };

  const windowContext = {
    windowId: 1,
    webContentsId: hostShellWcId,
    browserWindow,
    projectPath: null,
    abortController: new AbortController(),
    services: { projectViewManager },
    cleanup: [],
  };

  const registry = {
    all: () => [windowContext],
    focusOrder: () => [windowContext],
    getPrimary: () => windowContext,
    getByWindowId: () => windowContext,
    getByWebContentsId: () => windowContext,
    size: 1,
  };

  // Register the project-view WebContents in the shared lookup so per-session
  // pinned dispatch (#7002) can resolve it via `webContents.fromId()`.
  electronMocks.webContentsById.set(projectViewWcId, webContents);

  return {
    window: registry as never,
    webContents,
    hostShellWebContents,
    projectViewManager,
    windowContext,
  };
}

function getServiceApiKey(): string {
  const key = currentService?.getStatus().apiKey ?? "";
  return key;
}

async function connectClient(
  port: number,
  headers?: Record<string, string>,
  options?: {
    capabilities?: ClientCapabilities;
    onElicit?: (request: { params: { message: string } }) => Promise<ElicitResult> | ElicitResult;
  }
): Promise<{ client: Client; transport: SSEClientTransport }> {
  const apiKey = getServiceApiKey();
  const mergedHeaders: Record<string, string> = {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(headers ?? {}),
  };
  const hasHeaders = Object.keys(mergedHeaders).length > 0;
  const client = new Client(
    { name: "mcp-test-client", version: "1.0.0" },
    options?.capabilities ? { capabilities: options.capabilities } : undefined
  );
  if (options?.onElicit) {
    const handler = options.onElicit;
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      return handler(request as { params: { message: string } });
    });
  }
  const transport = new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`), {
    eventSourceInit: hasHeaders ? ({ headers: mergedHeaders } as never) : undefined,
    requestInit: hasHeaders ? { headers: mergedHeaders } : undefined,
  });
  await client.connect(transport);
  return { client, transport };
}

async function connectHttpClient(
  port: number,
  headers?: Record<string, string>
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const apiKey = getServiceApiKey();
  const mergedHeaders: Record<string, string> = {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    ...(headers ?? {}),
  };
  const hasHeaders = Object.keys(mergedHeaders).length > 0;
  const client = new Client({ name: "mcp-test-http-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: hasHeaders ? { headers: mergedHeaders } : undefined,
  });
  await client.connect(transport);
  return { client, transport };
}

let currentService: McpServerService | null = null;

async function requestMcp(
  port: number,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {}
): Promise<{ status: number; body: string }> {
  const method = options.method ?? "POST";
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method,
        headers: options.headers ?? {},
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
      }
    );

    req.on("error", reject);
    if (options.body !== undefined) {
      req.end(options.body);
    } else {
      req.end();
    }
  });
}

function getTextResult(result: unknown): TextToolResult {
  return result as TextToolResult;
}

describe("McpServerService", () => {
  let service: McpServerService;
  const transports: SSEClientTransport[] = [];
  const httpTransports: StreamableHTTPClientTransport[] = [];
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    storeState.mcpServer = {
      enabled: true,
      port: 0,
      apiKey: "",
      auditEnabled: true,
      auditMaxRecords: 500,
    };
    auditLogsState.mcpAuditLog = [];
    auditLogsState.mcpTurnOutcomeLog = [];
    storeMocks.get.mockClear();
    storeMocks.set.mockClear();
    auditLogsStoreMocks.get.mockClear();
    auditLogsStoreMocks.set.mockClear();
    paneTokenTiers.clear();
    electronMocks.ipcMain.removeAllListeners();
    electronMocks.webContentsById.clear();
    electronMocks.ipcMain.handle.mockClear();
    electronMocks.ipcMain.removeHandler.mockClear();
    transports.length = 0;
    httpTransports.length = 0;
    await fs.rm(path.join(testHomeDir, ".daintree"), { recursive: true, force: true });
    await fs.mkdir(testHomeDir, { recursive: true });
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    service = new McpServerService();
    currentService = service;
  });

  afterEach(async () => {
    for (const transport of transports) {
      await transport.close().catch(() => {});
    }
    for (const transport of httpTransports) {
      await transport.close().catch(() => {});
    }
    if (service.isRunning) {
      await service.stop();
    }
    currentService = null;
    consoleLogSpy.mockRestore();
  });

  afterAll(async () => {
    await fs.rm(testHomeDir, { recursive: true, force: true });
  });

  it("returns safe text output for circular tool results", async () => {
    const circularResult: Record<string, unknown> = { ok: true };
    circularResult.self = circularResult;

    const { window } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "terminal.list" as ActionId,
          title: "List Terminals",
          description: "Read the terminal list",
        }),
      ],
      dispatchAction: () => ({
        ok: true,
        result: circularResult,
      }),
    });

    await service.start(window);
    const { client, transport } = await connectClient(service.currentPort!);
    transports.push(transport);

    const result = getTextResult(
      await client.callTool({
        name: "terminal.list",
        arguments: {},
      })
    );

    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, self: "[Circular]" });
  });

  it("routes IPC bounce to the active project view, not the host shell", async () => {
    const { window, webContents, hostShellWebContents } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "actions.list" as ActionId,
          title: "List Actions",
          description: "Read the action registry",
          kind: "query",
        }),
      ],
    });

    await service.start(window);
    const requestManifest = (
      service as never as { requestManifest: () => Promise<ActionManifestEntry[]> }
    ).requestManifest.bind(service);

    await requestManifest();

    expect(webContents.send).toHaveBeenCalledWith(
      CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST,
      expect.objectContaining({ requestId: expect.any(String) })
    );
    expect(hostShellWebContents.send).not.toHaveBeenCalled();
  });

  it("rejects IPC responses from a sender that did not originate the request", async () => {
    const { window, webContents } = createMockWindow({
      senderIdOverride: 99999, // simulate a response coming from the wrong webContents
    });

    await service.start(window);
    const requestManifest = (
      service as never as { requestManifest: () => Promise<ActionManifestEntry[]> }
    ).requestManifest.bind(service);

    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      const promise = requestManifest();
      // Attach the rejection assertion synchronously so the eventual reject
      // is not flagged as an unhandled rejection when the timer fires below.
      const assertion = expect(promise).rejects.toThrow("Manifest request timed out");
      // Flush the queueMicrotask in send() so the wrong-sender response lands.
      await Promise.resolve();
      // Advance past the 5s manifest timeout.
      await vi.advanceTimersByTimeAsync(5_001);
      await assertion;
      expect(webContents.send).toHaveBeenCalledTimes(1);
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("unexpected sender 99999")
      );
    } finally {
      vi.useRealTimers();
      consoleWarnSpy.mockRestore();
    }
  });

  it("fails closed when no project view is active", async () => {
    const { window, webContents, projectViewManager } = createMockWindow();
    projectViewManager.getActiveView.mockReturnValue(null);

    await service.start(window);
    const requestManifest = (
      service as never as { requestManifest: () => Promise<unknown> }
    ).requestManifest.bind(service);
    const dispatchAction = (
      service as never as {
        dispatchAction: (actionId: string, args: unknown, confirmed?: boolean) => Promise<unknown>;
      }
    ).dispatchAction.bind(service);

    await expect(requestManifest()).rejects.toThrow("MCP renderer bridge unavailable");
    await expect(dispatchAction("actions.list", {}, false)).rejects.toThrow(
      "MCP renderer bridge unavailable"
    );
    expect(webContents.send).not.toHaveBeenCalled();
  });

  it("rejects pending requests when the target webContents is destroyed mid-flight", async () => {
    const { window, webContents } = createMockWindow({
      // Manifest mock won't fire — we simulate a destroy before the response arrives.
      getManifest: () => {
        throw new Error("should not be called");
      },
    });
    // Override send to a no-op so the destroyed event has time to land.
    webContents.send.mockImplementation(() => {});

    await service.start(window);
    const requestManifest = (
      service as never as { requestManifest: () => Promise<unknown> }
    ).requestManifest.bind(service);

    const promise = requestManifest();

    // Trigger the once("destroyed") listener that the service registered.
    webContents.triggerDestroyed();

    await expect(promise).rejects.toThrow("MCP renderer bridge destroyed");
  });

  it("reuses the same Streamable HTTP session for follow-up tool calls", async () => {
    const dispatchMock = vi.fn((payload: DispatchRequest): ActionDispatchResult => ({
      ok: true,
      result: { dispatched: payload.actionId },
    }));

    const { window } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "actions.list" as ActionId,
          title: "List Actions",
          description: "Read the action registry",
          kind: "query",
        }),
      ],
      dispatchAction: dispatchMock,
    });

    await service.start(window);
    const { client, transport } = await connectHttpClient(service.currentPort!);
    httpTransports.push(transport);

    await client.callTool({ name: "actions.list", arguments: {} });

    const httpSessions = (service as unknown as { _httpSessions: Map<string, unknown> })
      ._httpSessions;
    const sessionIdsAfterFirst = Array.from(httpSessions.keys());
    expect(sessionIdsAfterFirst).toHaveLength(1);

    await client.callTool({ name: "actions.list", arguments: {} });

    const sessionIdsAfterSecond = Array.from(httpSessions.keys());
    expect(sessionIdsAfterSecond).toEqual(sessionIdsAfterFirst);
    expect(dispatchMock).toHaveBeenCalledTimes(2);
  });

  it("returns 404 on /mcp requests with an unknown mcp-session-id header", async () => {
    const { window } = createMockWindow();
    await service.start(window);

    const port = service.currentPort!;
    const result = await requestMcp(port, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${service.getStatus().apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "definitely-not-a-real-session",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(result.status).toBe(404);
    const parsed = JSON.parse(result.body) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.error.code).toBe(-32001);
    expect(parsed.error.message).toBe("Session not found");
    expect(parsed.id).toBeNull();
  });

  it("refuses an api-key bearer reusing a pane-token Streamable session id, for POST and DELETE", async () => {
    const { window } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "actions.list" as ActionId,
          title: "List Actions",
          description: "Read the action registry",
          kind: "query",
        }),
      ],
    });
    await service.start(window);
    paneTokenTiers.set("pane-token", "full");
    const port = service.currentPort!;

    const pane = await connectHttpClient(port, { Authorization: "Bearer pane-token" });
    httpTransports.push(pane.transport);
    const paneSessionId = pane.transport.sessionId!;
    const httpSessions = (service as unknown as { _httpSessions: Map<string, unknown> })
      ._httpSessions;
    const credentials = (
      service as unknown as { sessionStore: { sessionCredentialMap: Map<string, string> } }
    ).sessionStore.sessionCredentialMap;
    expect(credentials.has(paneSessionId)).toBe(true);

    const foreignHeaders = {
      Authorization: `Bearer ${service.getStatus().apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-session-id": paneSessionId,
    };
    const post = await requestMcp(port, {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const del = await requestMcp(port, { method: "DELETE", headers: foreignHeaders });

    for (const result of [post, del]) {
      expect(result.status).toBe(404);
      expect((JSON.parse(result.body) as { error: { message: string } }).error.message).toBe(
        "Session not found"
      );
    }
    expect(httpSessions.has(paneSessionId)).toBe(true);
    const tools = await pane.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("actions.list");

    // The creator's own DELETE still ends the session, and the binding with it.
    await pane.transport.terminateSession();
    await vi.waitFor(() => expect(credentials.has(paneSessionId)).toBe(false));
    expect(httpSessions.has(paneSessionId)).toBe(false);
  });

  it("keeps a pane bearer's terminals across a reconnect and a restart, until the bearer is revoked (#12487)", async () => {
    const listing = {
      terminals: [{ id: "terminal-pane" }, { id: "terminal-users-own" }],
    };
    const { window, webContents } = createMockWindow({
      getManifest: () => [
        createManifestEntry({ id: "terminal.new", title: "New", description: "Open a terminal" }),
        createManifestEntry({
          id: "terminal.list",
          title: "List",
          description: "List terminals",
          kind: "query",
        }),
      ],
      dispatchAction: ({ actionId }) =>
        actionId === "terminal.new"
          ? { ok: true, result: { terminalId: "terminal-pane" } }
          : { ok: true, result: listing },
    });
    paneTokenTiers.set("pane-token", "full");
    service.setPaneOwnershipPrincipalResolver((token) =>
      token === "pane-token" ? "principal-pane" : null
    );
    await service.start(window);
    const paneAuth = { Authorization: "Bearer pane-token" };
    const ownedIds = async (client: Client): Promise<string[]> => {
      const result = getTextResult(
        await client.callTool({ name: "terminal.list", arguments: { owned: true } })
      );
      expect(result.isError).not.toBe(true);
      return (JSON.parse(result.content[0].text) as typeof listing).terminals.map((t) => t.id);
    };

    // Created over SSE, the transport Claude panes use.
    const first = await connectClient(service.currentPort!, paneAuth);
    transports.push(first.transport);
    await first.client.callTool({ name: "terminal.new", arguments: {} });
    await first.client.close();
    await vi.waitFor(() => expect(service._sessions.size).toBe(0));

    // The same bearer, reconnecting on a different transport, still owns it.
    const second = await connectHttpClient(service.currentPort!, paneAuth);
    httpTransports.push(second.transport);
    expect(await ownedIds(second.client)).toEqual(["terminal-pane"]);

    // An api-key client owns none of it.
    const apiKeyClient = await connectHttpClient(service.currentPort!);
    httpTransports.push(apiKeyClient.transport);
    expect(await ownedIds(apiKeyClient.client)).toEqual([]);

    // A server restart revokes no pane bearer, so it keeps the terminal too.
    await service.stop();
    await service.start(window);
    const third = await connectHttpClient(service.currentPort!, paneAuth);
    httpTransports.push(third.transport);
    expect(await ownedIds(third.client)).toEqual(["terminal-pane"]);

    // Revoking the bearer's principal takes the authority, and nothing else.
    const sentBeforeRevoke = webContents.send.mock.calls.length;
    service.revokeOwnershipPrincipal("principal-pane");
    expect(webContents.send.mock.calls.length).toBe(sentBeforeRevoke);
    expect(await ownedIds(third.client)).toEqual([]);
  });

  it("writes no session binding for a handshake the SDK refuses before initializing", async () => {
    // The binding is written from `onsessioninitialized`, so a pre-initialize
    // refusal must leave no row behind for an id nobody was ever given.
    const { window } = createMockWindow();
    await service.start(window);

    const refused = await requestMcp(service.currentPort!, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${service.getStatus().apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "no-accept", version: "1.0.0" },
        },
      }),
    });

    expect(refused.status).toBe(406);
    const store = (
      service as unknown as {
        sessionStore: {
          sessionCredentialMap: Map<string, string>;
          httpSessions: Map<string, unknown>;
        };
      }
    ).sessionStore;
    expect(store.httpSessions.size).toBe(0);
    expect(store.sessionCredentialMap.size).toBe(0);
  });

  it("retires a help transport that registered after a take-over moved its pin (#13360)", async () => {
    const { window } = createMockWindow();
    await service.start(window);
    const helpToken = "help-token-taken-over";
    service.setHelpTokenValidator((token) => (token === helpToken ? "core" : false));
    // The handshake reads the pin once; a view taking the assistant over
    // re-pins it before the transport registers, so every later read sees the
    // new view. That transport was not among the ones the take-over retired.
    const pins = [-3, -4];
    service.setHelpSessionWebContentsResolver((token) =>
      token === helpToken ? (pins.length > 1 ? pins.shift()! : pins[0]!) : null
    );
    service.setHelpSessionIdResolver((token) => (token === helpToken ? "help-1" : null));
    const httpSessions = (
      service as unknown as { sessionStore: { httpSessions: Map<string, unknown> } }
    ).sessionStore.httpSessions;

    await connectHttpClient(service.currentPort!, { Authorization: `Bearer ${helpToken}` }).then(
      ({ transport }) => httpTransports.push(transport),
      // Retired straight after initializing, the client's follow-up may 404.
      () => undefined
    );
    expect(httpSessions.size).toBe(0);

    // Reconnecting, it resolves the new pin and stays.
    const again = await connectHttpClient(service.currentPort!, {
      Authorization: `Bearer ${helpToken}`,
    });
    httpTransports.push(again.transport);
    expect(httpSessions.size).toBe(1);
  });

  it("counts an Assistant's own listing, over each transport, as having its tools (#18553)", async () => {
    let answers = true;
    const { window } = createMockWindow({
      getManifest: () =>
        answers
          ? [
              createManifestEntry({
                id: "terminal.list",
                title: "List terminals",
                description: "List terminals",
              }),
            ]
          : [],
    });
    await service.start(window);
    const pinned = [...electronMocks.webContentsById.keys()].at(-1)!;
    const sessions: Record<string, string> = { "tok-sse": "help-sse", "tok-http": "help-http" };
    service.setHelpTokenValidator((token) => (token in sessions ? "full" : false));
    service.setHelpSessionWebContentsResolver((token) => (token in sessions ? pinned : null));
    service.setHelpSessionIdResolver((token) => sessions[token] ?? null);
    const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
    const overSse = async () => {
      const connection = await connectClient(service.currentPort!, auth("tok-sse"));
      transports.push(connection.transport);
      return connection.client;
    };
    const overHttp = async () => {
      const connection = await connectHttpClient(service.currentPort!, auth("tok-http"));
      httpTransports.push(connection.transport);
      return connection.client;
    };

    // Started without Daintree's tools, a session waits for none.
    expect(service.helpAwaitsTools("help-sse")).toBe(false);
    // What a readiness probe lists before the CLI starts isn't the CLI's.
    await (await overSse()).listTools();
    service.expectHelpTools("help-sse");
    service.expectHelpTools("help-http");
    expect(service.helpAwaitsTools("help-sse")).toBe(true);

    // Connected is not listed, and a listing with nothing in it hands over nothing.
    const sse = await overSse();
    const http = await overHttp();
    answers = false;
    await sse.listTools();
    expect(service.helpAwaitsTools("help-sse")).toBe(true);
    answers = true;
    expect((await sse.listTools()).tools.map((tool) => tool.name)).toContain("terminal.list");
    expect(service.helpAwaitsTools("help-sse")).toBe(false);
    expect(service.helpAwaitsTools("help-http")).toBe(true);
    await http.listTools();
    expect(service.helpAwaitsTools("help-http")).toBe(false);

    // A view taking them over cuts both connections. Claude, over SSE, has no
    // tools until it has listed again; Codex keeps the list it has, and only
    // connects again once it calls one.
    service.resetHelpTransports("tok-sse");
    service.resetHelpTransports("tok-http");
    expect(service.helpAwaitsTools("help-sse")).toBe(true);
    expect(service.helpAwaitsTools("help-http")).toBe(false);
    await (await overSse()).listTools();
    expect(service.helpAwaitsTools("help-sse")).toBe(false);

    // The same bearer in another terminal is another CLI.
    const old = await overHttp();
    service.restartHelpTools("tok-http", "help-http");
    expect(service.helpAwaitsTools("help-http")).toBe(true);
    // The one before it is cut off, so nothing it asks for counts for this one.
    await expect(old.listTools()).rejects.toThrow();
    expect(service.helpAwaitsTools("help-http")).toBe(true);
    // Its pane is held on the same answer.
    service.setSessionIdResolver((terminalId) => (terminalId === "t-http" ? "help-http" : null));
    const { awaitsTools } = (
      service as unknown as {
        terminalNotify: { deps: { awaitsTools: (terminalId: string) => boolean } };
      }
    ).terminalNotify.deps;
    expect(awaitsTools("t-http")).toBe(true);
    expect(awaitsTools("t-worker")).toBe(false);
    // One that never waited isn't made to by starting again.
    service.restartHelpTools("tok-off", "help-off");
    expect(service.helpAwaitsTools("help-off")).toBe(false);

    service.disconnectHelpBearer("tok-http", "help-http");
    expect(service.helpAwaitsTools("help-http")).toBe(false);
  });

  it("says a view lists its actions only once it answers with some (#18553)", async () => {
    let manifest: () => ActionManifestEntry[] = () => [];
    const { window, webContents } = createMockWindow({ getManifest: () => manifest() });
    await service.start(window);
    expect(await service.viewListsActions(webContents.id)).toBe(false);
    // Gone, its request is refused rather than answered.
    expect(await service.viewListsActions(987_654)).toBe(false);
    manifest = () => [
      createManifestEntry({ id: "terminal.list", title: "List", description: "List" }),
    ];
    expect(await service.viewListsActions(webContents.id)).toBe(true);
  });

  it("asks a viewless assistant's close question in the window that took it over (#18176)", async () => {
    const closeManifest = () => [
      createManifestEntry({
        id: "terminal.close",
        title: "Close panel",
        description: "Close a panel",
      }),
    ];
    // The focused window, which never shows this project: nothing may reach it.
    const elsewhere: DispatchRequest[] = [];
    const { window } = createMockWindow({
      getManifest: closeManifest,
      dispatchAction: (payload) => {
        elsewhere.push(payload);
        return { ok: true, result: null };
      },
    });
    // The project's window, which takes the assistant over.
    const requests: DispatchRequest[] = [];
    const { webContents } = createMockWindow({
      getManifest: closeManifest,
      dispatchAction: (payload) => {
        requests.push(payload);
        return payload.approvalOnly === true
          ? {
              result: { ok: true, result: { selectedTargetIds: ["terminal-user"] } },
              confirmationDecision: "approved",
            }
          : { ok: true, result: { closedIds: ["terminal-user"] } };
      },
    });
    await service.start(window);
    const httpSessions = (
      service as unknown as { sessionStore: { httpSessions: Map<string, unknown> } }
    ).sessionStore.httpSessions;
    const helpToken = "help-token-viewless";
    let pin = NO_VIEW_HANDLE;
    service.setHelpTokenValidator((token) => (token === helpToken ? "core" : false));
    service.setHelpSessionWebContentsResolver((token) => (token === helpToken ? pin : null));
    service.setHelpSessionViewlessProjectResolver((token) =>
      token === helpToken ? "project-a" : null
    );
    service.setHelpSessionIdResolver((token) => (token === helpToken ? "help-1" : null));
    const auth = { Authorization: `Bearer ${helpToken}` };
    // A panel the person opened: the assistant has no record of launching it.
    const close = async (client: Client) =>
      getTextResult(
        await client.callTool({
          name: "terminal.close",
          arguments: { terminalId: "terminal-user" },
        })
      );

    // Started with no view, nobody can be asked yet, and it is told how a window comes to.
    const viewless = await connectHttpClient(service.currentPort!, auth);
    httpTransports.push(viewless.transport);
    const refused = await close(viewless.client);
    expect(refused.isError).toBe(true);
    const refusal = JSON.parse(refused.content[0].text) as {
      code: string;
      message: string;
      details?: { confirmationChannel?: string };
    };
    expect(refusal.code).toBe("CONFIRMATION_REQUIRED");
    expect(refusal.details?.confirmationChannel).toBe("unavailable");
    expect(refusal.message).toMatch(/Opening the project in one window here takes it over/);
    expect(requests).toEqual([]);
    expect(elsewhere).toEqual([]);

    // The project's window takes it over: re-pinned, and its transports
    // retired so the client reconnects onto that window.
    expect(httpSessions.size).toBe(1);
    pin = webContents.id;
    service.resetHelpTransports(helpToken);
    await vi.waitFor(() => expect(httpSessions.size).toBe(0));
    const adopted = await connectHttpClient(service.currentPort!, auth);
    httpTransports.push(adopted.transport);
    const closed = await close(adopted.client);

    expect(closed.isError).not.toBe(true);
    expect(elsewhere).toEqual([]);
    expect(
      requests.map(({ actionId, args, approvalOnly, approvalReason, requester }) => ({
        actionId,
        args,
        approvalOnly,
        approvalReason,
        requester,
      }))
    ).toEqual([
      {
        actionId: "terminal.close",
        args: { terminalIds: ["terminal-user"] },
        approvalOnly: true,
        approvalReason: "protected-close",
        requester: { kind: "assistant", helpSessionId: "help-1" },
      },
      {
        actionId: "terminal.close",
        args: { terminalId: "terminal-user" },
        approvalOnly: undefined,
        approvalReason: undefined,
        requester: { kind: "assistant", helpSessionId: "help-1" },
      },
    ]);
  });

  it("requires a fresh session after api-key rotation rather than adopting the old one", async () => {
    // Rotation closes the old key's sessions and refuses the key outright; the
    // new key is a different credential, so it cannot pick up a session the
    // old key opened — the client re-initializes, as MCP clients do on a 404.
    const { window } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "actions.list" as ActionId,
          title: "List Actions",
          description: "Read the action registry",
          kind: "query",
        }),
      ],
    });
    await service.start(window);
    const port = service.currentPort!;
    const oldKey = service.getStatus().apiKey;
    const before = await connectHttpClient(port);
    httpTransports.push(before.transport);
    const oldSessionId = before.transport.sessionId!;

    const newKey = await service.rotateApiKey();
    const followUp = (key: string) =>
      requestMcp(port, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": oldSessionId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

    expect((await followUp(oldKey)).status).toBe(401);
    expect((await followUp(newKey)).status).toBe(404);

    const after = await connectHttpClient(port);
    httpTransports.push(after.transport);
    expect(after.transport.sessionId).not.toBe(oldSessionId);
    expect((await after.client.listTools()).tools.map((tool) => tool.name)).toContain(
      "actions.list"
    );
  });

  it("closes an initialize admitted under the old key that registers after rotation (#17213)", async () => {
    const { window } = createMockWindow();
    await service.start(window);
    const port = service.currentPort!;
    const oldKey = service.getStatus().apiKey;

    // Headers first, body held back: the handshake is admitted and its rows
    // written, but the SDK cannot initialize (and file) the session until the
    // body arrives, by which time the key has rotated.
    let resolveResponse!: (value: { status: number; sessionId: string | undefined }) => void;
    let rejectResponse!: (err: unknown) => void;
    const response = new Promise<{ status: number; sessionId: string | undefined }>(
      (resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
      }
    );
    // Observed early so a failure before the await below can't go unhandled.
    response.catch(() => {});
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          Authorization: `Bearer ${oldKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
      },
      (res) => {
        const header = res.headers["mcp-session-id"];
        res.resume();
        res.on("end", () =>
          resolveResponse({
            status: res.statusCode ?? 0,
            sessionId: Array.isArray(header) ? header[0] : header,
          })
        );
      }
    );
    req.on("error", rejectResponse);
    try {
      req.flushHeaders();
      await vi.waitFor(() => {
        expect(service._sessionTierMap.size).toBe(1);
      });
      expect(service._httpSessions.size).toBe(0);

      await service.rotateApiKey();
      req.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "late-initialize", version: "1.0.0" },
          },
        })
      );
      // The SDK did initialize it: this is the late-registration path, not a
      // refused handshake that never filed anything.
      const answered = await response;
      expect(answered.status).toBe(200);
      expect(answered.sessionId).toBeTruthy();
    } finally {
      req.destroy();
    }

    await vi.waitFor(() => {
      expect(service._httpSessions.size).toBe(0);
    });
    expect(service._sessionTierMap.size).toBe(0);
    expect(service.listActiveClients()).toHaveLength(0);
    expect(service.listActiveBearers()).toHaveLength(0);
  });

  it("returns 405 with an Allow header for unsupported methods on /mcp", async () => {
    const { window } = createMockWindow();
    await service.start(window);

    const port = service.currentPort!;
    const result = await new Promise<{ status: number; allow: string | undefined }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path: "/mcp",
            method: "PUT",
            headers: { Authorization: `Bearer ${service.getStatus().apiKey}` },
          },
          (res) => {
            const allow = res.headers["allow"];
            resolve({
              status: res.statusCode ?? 0,
              allow: Array.isArray(allow) ? allow[0] : allow,
            });
            res.resume();
          }
        );
        req.on("error", reject);
        req.end();
      }
    );

    expect(result.status).toBe(405);
    expect(result.allow).toBe("GET, POST, DELETE");
  });

  it("rejects /mcp requests that fail auth, host, or origin checks", async () => {
    storeState.mcpServer.apiKey = "secret";
    const { window } = createMockWindow();
    await service.start(window);

    const port = service.currentPort!;

    const unauthorized = await requestMcp(port, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauthorized.status).toBe(401);

    const wrongOrigin = await requestMcp(port, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret",
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(wrongOrigin.status).toBe(403);

    const wrongHost = await requestMcp(port, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret",
        Host: "evil.example",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(wrongHost.status).toBe(403);
  });

  it("closes idle Streamable HTTP sessions after the application-level timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { window } = createMockWindow();
      await service.start(window);

      const httpSessions = (
        service as unknown as {
          _httpSessions: Map<string, { transport: { close: () => Promise<void> } }>;
        }
      )._httpSessions;

      const transport = {
        sessionId: "http-test-session",
        close: vi.fn(async () => {}),
      };
      const createHttpIdleTimer = (
        service as unknown as {
          createHttpIdleTimer: (sessionId: string) => ReturnType<typeof setTimeout>;
        }
      ).createHttpIdleTimer.bind(service);

      const idleTimer = createHttpIdleTimer("http-test-session");
      httpSessions.set("http-test-session", {
        transport,
        idleTimer,
      } as never);

      expect(httpSessions.has("http-test-session")).toBe(true);

      vi.advanceTimersByTime(30 * 60 * 1000 + 1);

      expect(httpSessions.has("http-test-session")).toBe(false);
      expect(transport.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a pane bearer's Streamable HTTP session through idle time and wake, and reaps the rest (#13635)", async () => {
    // Real HTTP runs under these fake timers: with a frozen clock, requests on
    // reused connections never left the macos-15 runner. Real time still moves
    // the clock, and only advanceTimersByTime reaches the 30-minute idle deadline.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "actions.list" as ActionId,
            title: "List Actions",
            description: "Read the action registry",
            kind: "query",
          }),
        ],
      });
      paneTokenTiers.set("pane-token", "full");
      service.setPaneOwnershipPrincipalResolver((token) =>
        token === "pane-token" ? "principal-pane" : null
      );
      service.setPaneTerminalResolver((token) => (token === "pane-token" ? "terminal-pane" : null));
      await service.start(window);
      const port = service.currentPort!;
      const httpSessions = (service as unknown as { _httpSessions: Map<string, unknown> })
        ._httpSessions;

      const pane = await connectHttpClient(port, { Authorization: "Bearer pane-token" });
      httpTransports.push(pane.transport);
      const apiKey = await connectHttpClient(port);
      httpTransports.push(apiKey.transport);
      // Claude panes reach the server over SSE, so the pane lifetime covers it too.
      const paneSse = await connectClient(port, { Authorization: "Bearer pane-token" });
      transports.push(paneSse.transport);
      const paneSessionId = pane.transport.sessionId!;
      const apiKeySessionId = apiKey.transport.sessionId!;

      vi.advanceTimersByTime(30 * 60 * 1000 + 1);
      expect(httpSessions.has(apiKeySessionId)).toBe(false);
      expect(httpSessions.has(paneSessionId)).toBe(true);
      expect(service._sessions.size).toBe(1);

      // The wake path reaps by awake time on its own, so it must spare the pane too.
      (
        service as unknown as { sessionStore: { recomputeIdleTimers: () => void } }
      ).sessionStore.recomputeIdleTimers();
      expect(httpSessions.has(paneSessionId)).toBe(true);

      const tools = await pane.client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("actions.list");
      vi.advanceTimersByTime(30 * 60 * 1000 + 1);
      expect(httpSessions.has(paneSessionId)).toBe(true);

      // With no reaper, revoking the pane's bearer is what ends its session.
      service.revokePaneBearer("principal-pane");
      expect(httpSessions.has(paneSessionId)).toBe(false);
      expect(service._sessions.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers an Assistant's owned read after idle time and wake, on both transports, until its bearer is revoked (#18517)", async () => {
    const listing = { terminals: [{ id: "terminal-worker" }, { id: "terminal-users-own" }] };
    const { window, webContents } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "terminal.list" as ActionId,
          title: "List Terminals",
          description: "Read the terminal list",
          kind: "query",
        }),
      ],
      dispatchAction: () => ({ ok: true, result: listing }),
    });
    const live = new Set(["help-token"]);
    service.setHelpTokenValidator((token) => (live.has(token) ? "core" : false));
    service.setHelpSessionWebContentsResolver((token) => (live.has(token) ? webContents.id : null));
    service.setHelpSessionIdResolver((token) => (live.has(token) ? "help-1" : null));
    await service.start(window);
    const port = service.currentPort!;
    const store = service._sessionStore;

    // Claude Code's Assistant reads over SSE; every other one over /mcp. The
    // second spelling of the header sits in a bearer-register row of its own.
    const sse = await connectClient(port, { Authorization: "Bearer help-token" });
    transports.push(sse.transport);
    const http = await connectHttpClient(port, { Authorization: "bearer help-token" });
    httpTransports.push(http.transport);
    const opened = [...store.sessions.keys(), ...store.httpSessions.keys()];
    expect(opened).toHaveLength(2);
    store.resourceOwnership.record(store.resourceOwnership.ownerOf(opened[0]!), [
      { kind: "terminal", id: "terminal-worker" },
    ]);

    for (let check = 0; check < 2; check++) {
      // Every session counts as idle past the limit here (the mocked sleep
      // service). Jumping a fake clock instead would also fire the HTTP client's
      // own body timeout and drop the SSE stream.
      store.recomputeIdleTimers();
      for (const client of [sse.client, http.client]) {
        const result = getTextResult(
          await client.callTool({ name: "terminal.list", arguments: { owned: true } })
        );
        expect(result.isError).not.toBe(true);
        const { terminals } = JSON.parse(result.content[0].text) as typeof listing;
        expect(terminals.map((t) => t.id)).toEqual(["terminal-worker"]);
      }
    }
    // The sessions it opened, not ones a client quietly replaced them with.
    expect([...store.sessions.keys(), ...store.httpSessions.keys()]).toEqual(opened);
    for (const session of [...store.sessions.values(), ...store.httpSessions.values()]) {
      expect(session.idleTimer).toBeUndefined();
    }

    // With no reaper, the help session's end is what closes them.
    live.delete("help-token");
    service.disconnectHelpBearer("help-token", "help-1");
    expect(store.sessions.size).toBe(0);
    expect(store.httpSessions.size).toBe(0);
  });

  /** Assistants named by token, each its own help session, as main resolves them. */
  function useAssistants(webContentsId: number, tokens: string[]): Set<string> {
    const live = new Set(tokens);
    service.setHelpTokenValidator((token) => (live.has(token) ? "core" : false));
    service.setHelpSessionWebContentsResolver((token) => (live.has(token) ? webContentsId : null));
    service.setHelpSessionIdResolver((token) => (live.has(token) ? `session-${token}` : null));
    return live;
  }

  it("closes every transport of a taken-over Assistant, however its header was spelled, and no one else's (#18517)", async () => {
    const { window, webContents } = createMockWindow();
    await service.start(window);
    useAssistants(webContents.id, ["help-token", "other-help"]);
    const port = service.currentPort!;
    const { sessions, httpSessions } = service._sessionStore;

    const http = await connectHttpClient(port, { Authorization: "Bearer help-token" });
    httpTransports.push(http.transport);
    const sse = await connectClient(port, { Authorization: "bearer help-token" });
    transports.push(sse.transport);
    const otherHttp = await connectHttpClient(port, { Authorization: "Bearer other-help" });
    httpTransports.push(otherHttp.transport);
    const sseBefore = new Set(sessions.keys());
    const otherSse = await connectClient(port, { Authorization: "Bearer other-help" });
    transports.push(otherSse.transport);
    const otherSseId = [...sessions.keys()].find((id) => !sseBefore.has(id));

    service.resetHelpTransports("help-token");

    expect([...httpSessions.keys()]).toEqual([otherHttp.transport.sessionId]);
    expect([...sessions.keys()]).toEqual([otherSseId]);
  });

  it("holds an Assistant to eight sessions across both endpoints, sparing its SSE stream (#18517)", async () => {
    const { window, webContents } = createMockWindow();
    await service.start(window);
    useAssistants(webContents.id, ["help-token", "other-help"]);
    const port = service.currentPort!;
    const { sessions, httpSessions } = service._sessionStore;
    const open = async (Authorization: string): Promise<string> => {
      const { transport } = await connectHttpClient(port, { Authorization });
      httpTransports.push(transport);
      return transport.sessionId!;
    };

    const sse = await connectClient(port, { Authorization: "Bearer help-token" });
    transports.push(sse.transport);
    const other = await open("Bearer other-help");
    const calls: string[] = [];
    for (let i = 0; i < 7; i++) {
      calls.push(await open(i % 2 === 0 ? "Bearer help-token" : "bearer help-token"));
    }
    expect([...httpSessions.keys()]).toEqual([other, ...calls]);

    calls.push(await open("Bearer help-token"));

    expect([...httpSessions.keys()]).toEqual([other, ...calls.slice(1)]);
    expect(sessions.size).toBe(1);
  });

  it("keeps nothing for an Assistant revoked while its /mcp handshake was out (#18517)", async () => {
    const { window, webContents } = createMockWindow();
    await service.start(window);
    const live = useAssistants(webContents.id, ["help-token"]);
    const store = service._sessionStore;
    const bind = vi.spyOn(store, "bindSessionCredential");
    bind.mockImplementationOnce((sessionId, digest) => {
      live.delete("help-token");
      service.disconnectHelpBearer("help-token", "session-help-token");
      store.bindSessionCredential(sessionId, digest);
    });
    try {
      await connectHttpClient(service.currentPort!, { Authorization: "Bearer help-token" }).then(
        ({ transport }) => httpTransports.push(transport),
        // Retired straight after initializing, the client's follow-up is refused.
        () => undefined
      );
      expect(bind).toHaveBeenCalled();
      expect(store.httpSessions.size).toBe(0);
      expect(store.sessionCredentialMap.size).toBe(0);
    } finally {
      bind.mockRestore();
    }
  });

  it("arms the idle reaper for a session filed once its help session no longer resolves (#18517)", async () => {
    const { window, webContents } = createMockWindow();
    await service.start(window);
    useAssistants(webContents.id, ["help-token"]);
    const store = service._sessionStore;
    const bind = vi.spyOn(store, "bindSessionCredential");
    // Only the id goes, between the handshake's first reads and the filing, so
    // the pin check after the handshake has nothing to retire it on.
    bind.mockImplementationOnce((sessionId, digest) => {
      service.setHelpSessionIdResolver(() => null);
      store.bindSessionCredential(sessionId, digest);
    });
    try {
      const { transport } = await connectHttpClient(service.currentPort!, {
        Authorization: "Bearer help-token",
      });
      httpTransports.push(transport);
      expect(store.httpSessions.get(transport.sessionId!)?.idleTimer).toBeDefined();
    } finally {
      bind.mockRestore();
    }
  });

  it("keeps the SSE transport functional after Streamable HTTP is in use", async () => {
    const { window } = createMockWindow({
      getManifest: () => [
        createManifestEntry({
          id: "actions.list" as ActionId,
          title: "List Actions",
          description: "Read the action registry",
          kind: "query",
        }),
      ],
    });

    await service.start(window);

    const { client: httpClient, transport: httpTransport } = await connectHttpClient(
      service.currentPort!
    );
    httpTransports.push(httpTransport);
    const httpResult = await httpClient.listTools();
    expect(httpResult.tools.map((t) => t.name)).toContain("actions.list");

    const { client: sseClient, transport: sseTransport } = await connectClient(
      service.currentPort!
    );
    transports.push(sseTransport);
    const sseResult = await sseClient.listTools();
    expect(sseResult.tools.map((t) => t.name)).toContain("actions.list");
  });

  it("emits the Streamable HTTP config snippet with type 'http' and /mcp", async () => {
    const { window } = createMockWindow();
    await service.start(window);

    const snippet = JSON.parse(service.getConfigSnippet()) as {
      mcpServers: Record<
        string,
        { type: string; url: string; headers?: { Authorization: string } }
      >;
    };

    expect(snippet.mcpServers.daintree.type).toBe("http");
    expect(snippet.mcpServers.daintree.url).toBe(`http://127.0.0.1:${service.currentPort}/mcp`);
    expect(snippet.mcpServers.daintree.headers).toEqual({
      Authorization: `Bearer ${service.getStatus().apiKey}`,
    });
  });

  describe("outputSchema and structuredContent", () => {
    const objectSchema = {
      type: "object",
      properties: {
        count: { type: "number" },
        label: { type: "string" },
      },
      required: ["count", "label"],
    };

    const primitiveSchema = {
      type: "string",
    };

    it("advertises outputSchema in listTools for actions with an object resultSchema", async () => {
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "terminal.getStatus" as ActionId,
            title: "Get Log Entries",
            description: "Returns log entries",
            kind: "query",
            outputSchema: objectSchema,
          }),
          createManifestEntry({
            id: "worktree.createWithRecipe" as ActionId,
            title: "Create Worktree",
            description: "Create a worktree",
            kind: "command",
            outputSchema: primitiveSchema,
          }),
          createManifestEntry({
            id: "actions.list" as ActionId,
            title: "List Actions",
            description: "Read the action registry",
            kind: "query",
          }),
        ],
      });

      await service.start(window);
      const { client, transport } = await connectClient(service.currentPort!);
      transports.push(transport);

      const result = await client.listTools();
      const objectTool = result.tools.find((t) => t.name === "terminal.getStatus");
      const primitiveTool = result.tools.find((t) => t.name === "worktree.createWithRecipe");
      const noSchemaTool = result.tools.find((t) => t.name === "actions.list");

      expect(objectTool).toBeDefined();
      expect(primitiveTool).toBeDefined();
      expect(noSchemaTool).toBeDefined();
      expect(objectTool?.outputSchema).toEqual(objectSchema);
      expect(primitiveTool?.outputSchema).toBeUndefined();
      expect(noSchemaTool?.outputSchema).toBeUndefined();
    });

    it("emits structuredContent on callTool when the action has an object outputSchema and an object result", async () => {
      const objectResult = { count: 7, label: "ok" };
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "terminal.getStatus" as ActionId,
            title: "Get Log Entries",
            description: "Returns log entries",
            kind: "query",
            outputSchema: objectSchema,
          }),
        ],
        dispatchAction: () => ({ ok: true, result: objectResult }),
      });

      await service.start(window);
      const { client, transport } = await connectClient(service.currentPort!);
      transports.push(transport);

      await client.listTools();
      const result = (await client.callTool({
        name: "terminal.getStatus",
        arguments: {},
      })) as {
        content: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
      };

      expect(result.structuredContent).toEqual(objectResult);
      expect(result.content[0]?.type).toBe("text");
      expect(JSON.parse(result.content[0]!.text)).toEqual(objectResult);
    });

    it("omits structuredContent when the action has no resultSchema", async () => {
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "terminal.list" as ActionId,
            title: "List Terminals",
            description: "Read the terminal list",
            kind: "query",
          }),
        ],
        dispatchAction: () => ({ ok: true, result: { foo: "bar" } }),
      });

      await service.start(window);
      const { client, transport } = await connectClient(service.currentPort!);
      transports.push(transport);

      await client.listTools();
      const result = (await client.callTool({
        name: "terminal.list",
        arguments: {},
      })) as {
        content: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
      };

      expect(result.structuredContent).toBeUndefined();
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ foo: "bar" });
    });

    it("warms the manifest cache and emits structuredContent on a cold callTool (no prior listTools)", async () => {
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "terminal.list" as ActionId,
            title: "List Terminals",
            description: "Read the terminal list",
            kind: "query",
            outputSchema: objectSchema,
          }),
        ],
        dispatchAction: () => ({ ok: true, result: { count: 1, label: "cold" } }),
      });

      await service.start(window);
      const { client, transport } = await connectClient(service.currentPort!);
      transports.push(transport);

      // The destructive-action gate requires the manifest, so the call
      // handler now lazy-fetches it on first use. As a side effect, the
      // structured output schema is also resolved without requiring the
      // client to call `tools/list` beforehand.
      const result = (await client.callTool({
        name: "terminal.list",
        arguments: {},
      })) as {
        content: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
      };

      expect(result.structuredContent).toEqual({ count: 1, label: "cold" });
      expect(JSON.parse(result.content[0]!.text)).toEqual({ count: 1, label: "cold" });
    });

    it("does not emit structuredContent on failed tool calls", async () => {
      const { window } = createMockWindow({
        getManifest: () => [
          createManifestEntry({
            id: "terminal.getStatus" as ActionId,
            title: "Get Log Entries",
            description: "Returns log entries",
            kind: "query",
            outputSchema: objectSchema,
          }),
        ],
        dispatchAction: () => ({
          ok: false,
          error: { code: "EXECUTION_ERROR", message: "boom" },
        }),
      });

      await service.start(window);
      const { client, transport } = await connectClient(service.currentPort!);
      transports.push(transport);

      await client.listTools();
      const result = (await client.callTool({
        name: "terminal.getStatus",
        arguments: {},
      })) as {
        content: Array<{ type: string; text: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      };

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content[0]?.text).toContain("boom");
    });
  });
});
