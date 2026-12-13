// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const { userData, mockIpcMain, mockWebContents, mockProjectViews } = vi.hoisted(() => {
  class IpcMainMock {
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    on(event: string, listener: (...args: unknown[]) => void): this {
      const set = this.listeners.get(event) ?? new Set();
      set.add(listener);
      this.listeners.set(event, set);
      return this;
    }
    removeListener(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event);
      if (!set) return false;
      for (const fn of set) fn(...args);
      return set.size > 0;
    }
    removeAllListeners(): this {
      this.listeners.clear();
      return this;
    }
  }
  return {
    userData: { dir: "" },
    mockIpcMain: new IpcMainMock(),
    mockWebContents: new Map<number, unknown>(),
    mockProjectViews: new Map<string, unknown[]>(),
  };
});

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: (key: string) => {
      if (key === "userData") return userData.dir;
      throw new Error(`unexpected getPath: ${key}`);
    },
  },
  ipcMain: mockIpcMain,
  webContents: { fromId: (id: number) => mockWebContents.get(id) },
}));

vi.mock("../../../window/windowRef.js", () => ({ getProjectViewManager: () => null }));

vi.mock("../../../window/webContentsRegistry.js", () => ({
  getWebContentsForProject: (projectId: string) => mockProjectViews.get(projectId) ?? [],
  getWindowForWebContents: () => null,
  getProjectForWebContents: (id: number) => {
    for (const [projectId, views] of mockProjectViews) {
      if (views.some((view) => (view as { id: number }).id === id)) return projectId;
    }
    return null;
  },
}));

vi.mock("../../../utils/webContentsLifecycle.js", () => ({
  isWebContentsFrozen: () => false,
  unfreezeWebContents: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../services/viewless/index.js", () => ({
  runViewlessAction: vi.fn(),
  describeViewlessWorkspace: vi.fn().mockResolvedValue(undefined),
  hasViewlessImplementation: () => false,
}));

import { CHANNELS } from "../../../ipc/channels.js";
import type { ActionId, ActionManifestEntry } from "../../../../shared/types/actions.js";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import { createRendererBridge } from "../../../services/mcp-server/rendererBridge.js";
import { createSessionServer } from "../../../services/mcp-server/sessionServer.js";
import {
  createSessionServerDeps,
  type SessionServerDepsHost,
  type SessionServerDepsSource,
} from "../../../services/mcp-server/sessionServerDeps.js";
import { SessionStore } from "../../../services/mcp-server/sessionStore.js";
import { relayOwnershipPrincipal } from "../../../services/mcp-server/resourceOwnership.js";
import {
  RELAY_CALL_ID_META_KEY,
  type DispatchEnvelope,
  type McpRelayCaller,
  type PendingRequest,
} from "../../../services/mcp-server/shared.js";
import type { HostStatusArgs } from "../../../../shared/types/hostControl.js";
import type { LinkSession } from "../../link/session.js";
import { makeTempDir, openSessionPair, removeTempDir } from "../../link/__tests__/linkTestUtils.js";
import type { MetricsSessionContext } from "../../metrics/hostMetricsHost.js";
import { HostCallRuntime, type ObservedHost, type OpenRun } from "../HostCallRuntime.js";
import { HostControlLinkClient } from "../HostControlLinkClient.js";
import {
  installHostMcpRelay,
  relayCallerOf,
  type RelayMcpSession,
  type RelayMcpSessionSpec,
} from "../hostMcpRelay.js";
import { installAssistantSenderHostWith } from "../hostSenders.js";
import { createLocalMcpRelay } from "../localMcpRelay.js";
import { SenderSessions } from "../senderSessions.js";

/**
 * Acceptance evidence for #18468: `host.status` reading a project's workers
 * alone, through the real relay, session server and renderer bridge down to
 * the window that shows the project, on this machine and on another across a
 * real link. Its 5 seconds once went entirely to the margin a confirmation's
 * answer is given, so a worker-only read was refused before it was sent and
 * reported as `policy_rejected`.
 */

const HOST_ID = "studio";
const PROJECT = "a".repeat(64);
const CREDENTIAL = "C".repeat(43);
const VIEW_ID = 41;

const HOST: ObservedHost = {
  hostId: HOST_ID,
  name: "studio-01",
  connection: {
    status: "connected",
    rttMs: 12,
    handshake: {
      version: "1.0.0",
      commit: "abc1234",
      protocolVersion: 12,
      platform: "linux",
      arch: "x64",
    },
  },
  lastSeenAt: null,
  summary: null,
};

function entry(id: string, kind: "query" | "command", danger: "safe" | "confirm") {
  return {
    id: id as ActionId,
    name: id,
    title: id,
    description: `description for ${id}`,
    category: "test",
    kind,
    danger,
    enabled: true,
    requiresArgs: false,
    inputSchema: { type: "object", properties: {} },
  } satisfies ActionManifestEntry;
}

const MANIFEST: ActionManifestEntry[] = [
  entry("terminal.getStatus", "query", "safe"),
  entry("terminal.list", "query", "safe"),
];

/** The window that shows the project: it answers each status read for the terminals it names. */
class ProjectWindow {
  readonly reads: Array<{ terminalIds: unknown; includeOutput: unknown }> = [];

  readonly webContents = {
    id: VIEW_ID,
    isDestroyed: () => false,
    once: vi.fn(),
    removeListener: vi.fn(),
    send: (channel: string, payload: Record<string, unknown>) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      queueMicrotask(() => this.answer(payload));
    },
  };

  private answer(payload: Record<string, unknown>): void {
    const requestId = payload.requestId as string;
    const args = (payload.args ?? {}) as { terminalIds?: string[]; includeOutput?: unknown };
    const result =
      payload.actionId === "terminal.getStatus"
        ? {
            terminals: (args.terminalIds ?? []).map((terminalId) => ({
              terminalId,
              agentId: "pi",
              agentState: "waiting",
              recentOutput: `${terminalId} is waiting`,
            })),
            source: "renderer",
            unavailableFields: [],
          }
        : null;
    if (payload.actionId === "terminal.getStatus") {
      this.reads.push({ terminalIds: args.terminalIds, includeOutput: args.includeOutput });
    }
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: VIEW_ID } },
      { requestId, result: { ok: true, result } }
    );
  }

  show(): void {
    mockWebContents.set(VIEW_ID, this.webContents);
    mockProjectViews.set(PROJECT, [this.webContents]);
  }
}

/** The machine that has the project: its own MCP session server and bridge per relay principal. */
class ProjectMachine {
  readonly store = new SessionStore(() => {});
  readonly pending = new Map<string, PendingRequest<DispatchEnvelope>>();
  readonly bridge = createRendererBridge(new Map(), this.pending, () => null);
  readonly window = new ProjectWindow();
  readonly asked: unknown[] = [];
  private next = 0;

  constructor() {
    this.bridge.setupListeners([]);
  }

  async open(spec: RelayMcpSessionSpec): Promise<RelayMcpSession> {
    const store = this.store;
    const sessionId = `relay-${++this.next}`;
    store.sessionTierMap.set(sessionId, spec.tier);
    store.sessionOriginMap.set(sessionId, "external");
    store.resourceOwnership.bindPrincipal(
      sessionId,
      relayOwnershipPrincipal(spec.senderId, spec.helpSessionId)
    );
    store.sessionWorkspaceMap.set(sessionId, spec.projectId);
    const deadlines = new Map<string, number>();
    const caller: McpRelayCaller = {
      ...relayCallerOf(spec),
      requestApproval: async (ask) => {
        this.asked.push(ask);
        return { decision: "rejected" };
      },
      callDeadline: (callId) => deadlines.get(callId),
    };
    store.sessionRelayMap.set(sessionId, caller);
    const source = {
      sessionStore: store,
      auditService: { append: vi.fn() },
      turnOutcomeService: { getCurrentTurnIdForSession: () => undefined },
      abusePolicy: {},
      requestManifest: async () => MANIFEST,
      requestManifestForWorkspace: async () => MANIFEST,
      getCachedManifest: () => MANIFEST,
      getCachedManifestForWorkspace: () => MANIFEST,
      dispatchAction: vi.fn(),
      dispatchActionForWorkspace: this.bridge.dispatchActionForWorkspace,
      isAgentPaneInWorkspace: async () => false,
    } as unknown as SessionServerDepsSource;
    const host: SessionServerDepsHost = {
      registry: () => null,
      assistantControlBinding: () => null,
      helpSessionTerminalResolver: () => null,
      getBearerInfoForSession: () => null,
      // No terminal here is an assistant: every id named is a worker's.
      assistantControl: {
        isAssistantTerminal: () => false,
      } as unknown as SessionServerDepsHost["assistantControl"],
    };
    const server = createSessionServer(
      sessionId,
      createSessionServerDeps(source, host, {
        sessionId,
        role: "relay",
        workspaceBinding: { workspaceId: spec.projectId },
        relay: caller,
      })
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    store.relaySessions.set(sessionId, { transport: serverTransport, server });
    serverTransport.onclose = () => store.revokeSession(sessionId);
    const client = new Client({ name: "daintree-host-call", version: "0.0.0-test" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      isOpen: () => store.relaySessions.has(sessionId),
      callTool: async (tool, args, options) => {
        deadlines.set(options.callId, Date.now() + options.timeoutMs);
        try {
          return (await client.callTool(
            { name: tool, arguments: args, _meta: { [RELAY_CALL_ID_META_KEY]: options.callId } },
            undefined,
            { timeout: options.timeoutMs }
          )) as never;
        } finally {
          deadlines.delete(options.callId);
        }
      },
      close: () => {
        store.revokeSession(sessionId);
        void client.close().catch(() => {});
      },
    };
  }
}

const GLOBAL_RUN: OpenRun = {
  projectId: GLOBAL_ASSISTANT_ID,
  slot: 0,
  sessionId: "help-g",
  terminalId: "t-g",
  launchGeneration: 1,
  conversationOwnershipId: "conv-g",
};

function lanes() {
  const runs = new Map([[GLOBAL_RUN.sessionId, GLOBAL_RUN]]);
  return {
    getSessionLane: (id: string) => {
      const run = runs.get(id);
      return run ? { projectId: run.projectId, slot: run.slot } : null;
    },
    callerRun: (id: string) => runs.get(id) ?? null,
  };
}

let dir: string;
let machine: ProjectMachine;
let runtime: HostCallRuntime;
let disposeAll: () => void;

beforeEach(async () => {
  dir = await makeTempDir();
  userData.dir = dir;
  mockIpcMain.removeAllListeners();
  mockWebContents.clear();
  mockProjectViews.clear();
  machine = new ProjectMachine();
  machine.window.show();
});

afterEach(async () => {
  disposeAll();
  await removeTempDir(dir);
});

/** This machine's global Assistant reading one of this machine's own projects. */
function onThisMachine(): string {
  const relay = createLocalMcpRelay({
    machineName: () => "this-mac",
    hasProject: async (projectId) => projectId === PROJECT,
    openSession: (spec) => machine.open(spec),
    receiveNotices: () => {},
    receiveApproval: async () => {
      throw new Error("never asked");
    },
  });
  runtime = new HostCallRuntime({
    ...lanes(),
    client: () => null,
    hosts: () => [],
    inLocalView: () => true,
    controlEnabled: () => true,
    local: {
      name: () => "this-mac",
      projects: async () => [],
      relayCall: vi.fn(),
      status: relay.status,
    },
  });
  disposeAll = () => {
    runtime.dispose();
    relay.dispose();
  };
  return "local";
}

/** This machine's global Assistant reading a project on another machine, across a real link. */
async function onAnotherMachine(): Promise<string> {
  const links: { host: LinkSession; client: LinkSession } = await openSessionPair(dir);
  const senders = new SenderSessions();
  const ctx = {
    session: links.host,
    sessionId: "link-1",
    client: { clientName: "greg-mbp" },
  } as unknown as MetricsSessionContext;
  const source = { sessions: [ctx], onSession: () => () => {}, onSessionExpired: () => () => {} };
  const offSenders = installAssistantSenderHostWith(source, { senders });
  const relay = installHostMcpRelay(source, {
    senders: () => senders,
    acceptsRemoteControl: () => true,
    hasProject: async (projectId) => projectId === PROJECT,
    openSession: (spec) => machine.open(spec),
  });
  let ids = 0;
  const client = new HostControlLinkClient({
    credential: () => CREDENTIAL,
    session: async () => links.client,
    onSessionOpened: (listener) => {
      listener(HOST_ID, links.client);
      return () => {};
    },
    noticeReceiver: () => runtime,
    approvalReceiver: () => runtime,
    noticeStatusDelayMs: 60_000,
  });
  runtime = new HostCallRuntime({
    ...lanes(),
    client: () => client,
    hosts: () => [HOST],
    inLocalView: () => true,
    controlEnabled: (hostId) => hostId === HOST_ID,
    askApproval: async () => ({ decision: "rejected" }),
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  });
  client.start();
  disposeAll = () => {
    runtime.dispose();
    client.dispose();
    relay.dispose();
    offSenders();
    links.host.close("test");
    links.client.close("test");
  };
  return HOST_ID;
}

describe.each([
  ["on this machine", async () => onThisMachine()],
  ["on another machine", onAnotherMachine],
])("host.status reading a project's workers alone %s (#18468)", (_label, connect) => {
  it.each([[["w-1"]], [["w-2"]], [["w-1", "w-2"]]])(
    "reads %j from the window that shows the project, as it would with its Assistant named",
    async (terminalIds) => {
      const hostId = await connect();
      const args: HostStatusArgs = {
        targets: [{ hostId, projectId: PROJECT, terminalIds }],
        includeOutput: { lines: 10, stripAnsi: true },
      };

      const settled = await runtime.status(GLOBAL_RUN.sessionId, args, { tier: "core" });

      if (!settled.ok) throw new Error(`refused: ${JSON.stringify(settled)}`);
      expect(settled.value.targets).toEqual([
        expect.objectContaining({ hostId, projectId: PROJECT, outcome: "ok" }),
      ]);
      expect(settled.value.terminals.map((terminal) => terminal.terminalId)).toEqual(terminalIds);
      expect(settled.value.terminals[0]).toMatchObject({ agentState: "waiting" });
      expect(machine.window.reads).toEqual([
        { terminalIds, includeOutput: expect.objectContaining({ lines: 10 }) },
      ]);
      // A safe read asks nobody.
      expect(machine.asked).toEqual([]);
    }
  );
});
