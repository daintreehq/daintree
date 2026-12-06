import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("electron", async () => (await import("./harness/fakeElectron.js")).electronMock);

vi.mock("../../../shared/utils/trustedRenderer.js", () => ({
  isTrustedRendererUrl: () => true,
}));

vi.mock("../../services/TelemetryService.js", () => ({
  getCurrentCorrelationId: () => "corr-harness",
}));

vi.mock("../../store.js", async () => ({
  store: (await import("./harness/harnessState.js")).memoryStore,
}));

vi.mock("../../services/ProjectStore.js", async () => ({
  projectStore: (await import("./harness/harnessState.js")).memoryProjectStore,
}));

vi.mock("../../boot/hostServices.js", () => ({
  isWorkspaceClientStarting: () => false,
  ensureWorkspaceClient: async () => undefined,
}));

vi.mock("../host/hostCommands.js", async () => {
  const { harnessState } = await import("./harness/harnessState.js");
  return {
    runCommand: async () => ({ code: 1, stdout: "", stderr: "not in the harness" }),
    spawnOwnedProcess: (file: string, args: readonly string[]) => {
      const record = { file, args, killed: false };
      harnessState.spawned.push(record);
      return { kill: () => (record.killed = true), onExit: () => undefined };
    },
  };
});

vi.mock("../terminal/TerminalStreamBridge.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../terminal/TerminalStreamBridge.js")>();
  const { harnessState } = await import("./harness/harnessState.js");
  class ObservedTerminalStreamBridge extends original.TerminalStreamBridge {
    constructor(options: ConstructorParameters<typeof original.TerminalStreamBridge>[0]) {
      super(options);
      harnessState.bridges.set(options.endpointId, this);
    }
  }
  return { ...original, TerminalStreamBridge: ObservedTerminalStreamBridge };
});

vi.mock("../client/initClient.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../client/initClient.js")>();
  const { harnessState } = await import("./harness/harnessState.js");
  return {
    ...original,
    initRemoteHostsClient: (...args: Parameters<typeof original.initRemoteHostsClient>) => {
      const client = original.initRemoteHostsClient(...args);
      harnessState.client = client;
      return client;
    },
  };
});

vi.mock("../../ipc/handlers/app/state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../ipc/handlers/app/state.js")>()),
  readShellHydrateFields: () => ({ safeMode: false, crashCount: 0 }),
}));

vi.mock("../../services/PluginService.js", async () => ({
  pluginService: (await import("./harness/fakePluginService.js")).fakePluginService,
}));

/**
 * The host's help-session service. The real one writes session folders and
 * probes the MCP server, both covered by its own suite; what crosses the link
 * here is which project, path and pin the host provisions for a remote view.
 */
const helpSessions = vi.hoisted(() => ({
  provisioned: [] as Array<Record<string, unknown>>,
  revoked: [] as number[],
  /** Sessions provisioned and not yet revoked, by the view handle they are pinned to. */
  live: [] as Array<{ handle: number; helpSessionId: string }>,
  detached: [] as number[],
  adopted: [] as Array<{ projectId: string; slot: number; handle: number }>,
}));
vi.mock("../../services/HelpSessionService.js", () => ({
  helpSessionService: {
    provisionSession: async (input: Record<string, unknown>) => {
      helpSessions.provisioned.push(input);
      const helpSessionId = `session-${helpSessions.provisioned.length}`;
      helpSessions.live.push({
        handle: input.projectViewWebContentsId as number,
        helpSessionId,
      });
      return {
        sessionId: helpSessionId,
        sessionPath: "/host/userData/help-sessions/abc",
        token: "bearer-minted-on-the-host",
        tier: "action",
        mcpUrl: "http://127.0.0.1:45454/sse",
        windowId: input.windowId,
      };
    },
    revokeByWebContentsId: async (id: number) => {
      helpSessions.revoked.push(id);
      helpSessions.live = helpSessions.live.filter((session) => session.handle !== id);
    },
    helpSessionRefsForWebContentsId: (id: number) =>
      helpSessions.live
        .filter((session) => session.handle === id)
        .map(({ helpSessionId }) => ({
          helpSessionId,
          terminalId: `terminal-${helpSessionId}`,
          slot: 0,
        })),
    detachByWebContentsId: async (id: number) => {
      helpSessions.detached.push(id);
    },
    adoptDetachedSession: async (projectId: string, slot: number, handle: number) => {
      helpSessions.adopted.push({ projectId, slot, handle });
      return {
        status: "adopted",
        lane: {
          sessionId: "session-1",
          terminalId: "terminal-assistant",
          agentId: "claude",
          cwd: null,
          title: null,
          agentState: null,
          waitingReason: null,
          lastStateChange: null,
          cols: null,
          rows: null,
        },
      };
    },
    revokeSession: async () => undefined,
    detachedProjectIds: () => [],
    detachedSlots: () => [],
    addLaneDetachedListener: () => () => {},
    addSessionEndedListener: () => () => {},
    addKeptLaneForgottenListener: () => () => {},

    addSessionReattachedListener: () => () => {},
    getRunningLaneSession: () => null,
    getAssistantBackends: () => [],
  },
}));

vi.mock("../../window/webContentsRegistry.js", async () => {
  const { liveViews, projectKeys } = await import("./harness/fakeView.js");
  return {
    getWindowForWebContents: () => null,
    getProjectForWebContents: (id: number) => projectKeys.get(id) ?? null,
    getAppWebContents: () => null,
    getAllAppWebContents: () => [],
    getWebContentsForProject: () => [],
    hasRegisteredProjectViews: () => false,
    isCachedViewWebContents: () => false,
    resolveLiveWebContents: (id: number) => liveViews.get(id)?.webContents ?? null,
    registerPortHolderWebContents: () => undefined,
    clearPortHolderWebContents: () => undefined,
    clearPortHolderWebContentsIfCurrent: () => undefined,
    getPortHolderWebContentsId: () => undefined,
  };
});

import type { IpcEnvelope } from "../../../shared/types/ipc/errors.js";
import { CHANNELS } from "../../ipc/channels.js";
import { getEndpointRegistry } from "../../ipc/endpointRegistry.js";
import { registerHelpHandlers } from "../../ipc/handlers/help.js";
import { registerWorktreeLifecycleHandlers } from "../../ipc/handlers/worktree/lifecycle.js";
import type { HandlerDependencies } from "../../ipc/types.js";
import { logBuffer } from "../../services/LogBuffer.js";
import { _resetHostResidencyForTesting } from "../../services/ProjectSwitchService.js";
import type { WorkspaceClient } from "../../services/WorkspaceClient.js";
import { PluginRendererDispatcher } from "../../services/plugin/PluginRendererDispatcher.js";
import { getWorktreePortBrokerRef, setWorkspaceClientRef } from "../../window/serviceRefs.js";
import { requireRemoteService } from "../runtime.js";
import { fakePluginService } from "./harness/fakePluginService.js";
import type { FakeView } from "./harness/fakeView.js";
import type { FakeWorkspaceHost } from "./harness/fakeWorkspaceHost.js";
import { waitUntil } from "./harness/poll.js";
import { HOST_ID, startRemoteHarness, type RemoteHarness } from "./harness/remoteHarness.js";
import {
  publishHelpSessionService,
  resetHelpSessionRuntimeForTests,
} from "../../services/helpSessionRuntime.js";

// The service publishes itself as its module loads; its mock is published in
// its place, so code reading the loaded service finds the mock.
beforeEach(async () => {
  resetHelpSessionRuntimeForTests();
  const { helpSessionService } = await import("../../services/HelpSessionService.js");
  publishHelpSessionService(helpSessionService);
});

const VIEW_A = 11; // studio-01:proj-1
const VIEW_B = 12; // studio-01:proj-2
const TEST_TIMEOUT_MS = 60_000;

let h: RemoteHarness | null = null;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await h?.dispose();
  h = null;
  _resetHostResidencyForTesting();
  helpSessions.provisioned.length = 0;
  helpSessions.revoked.length = 0;
  helpSessions.live.length = 0;
  helpSessions.detached.length = 0;
  helpSessions.adopted.length = 0;
});

async function harness(): Promise<RemoteHarness> {
  h = await startRemoteHarness();
  await h.connect();
  return h;
}

function data<T>(envelope: IpcEnvelope): T {
  if (!envelope.ok) throw new Error(`call failed: ${envelope.error.message}`);
  return envelope.data as T;
}

function eventsOn(view: FakeView, channel: string): unknown[][] {
  return view.events.filter((event) => event.channel === channel).map((event) => event.args);
}

/**
 * The renderer's worktree port receipt, as the preload sends it for every port
 * it attaches: counted, and acknowledged to the Shell's broker.
 */
function ackWorktreePorts(r: RemoteHarness, view: FakeView): { received: () => number } {
  let received = 0;
  const post = view.webContents.postMessage;
  view.webContents.postMessage = (channel, message, transfer) => {
    post(channel, message, transfer);
    if (channel !== "worktree-port") return;
    received++;
    const token = (message as { token: number }).token;
    queueMicrotask(() => r.send(CHANNELS.WORKTREE_PORT_ACK, view, { token }));
  };
  return { received: () => received };
}

/**
 * The host's workspace pool, over the harness's fake workspace hosts: a
 * project's host exists only once `loadProject` succeeded for it, and a load
 * can be made to fail, as a workspace host that couldn't start does.
 */
function gatedWorkspace(r: RemoteHarness) {
  const byPath = new Map<string, FakeWorkspaceHost>();
  for (const [id, host] of r.workspaceHosts) byPath.set(r.projects.get(id)!.path, host);
  const loaded = new Set<string>();
  const state = {
    failLoads: true,
    loads: [] as Array<[string, number]>,
    restarts: [] as string[],
    /** Projects whose workspace host has given up, as the pool records it. */
    down: new Set<string>(),
  };
  const announce = (projectPath: string, hostState: string) => {
    const projectId = [...r.projects].find(([, p]) => p.path === projectPath)![0];
    events.emit("project-host-state", { projectPath, projectId, state: hostState });
  };
  const events = new EventEmitter();
  const client = {
    getHostForProject: (projectPath: string) => {
      const host = loaded.has(projectPath) ? byPath.get(projectPath) : undefined;
      return host
        ? Object.assign(host, {
            manualRestart: () => {
              state.restarts.push(projectPath);
              if (!state.down.delete(projectPath)) return;
              // The pool announces the host back once the replacement has
              // reloaded the project, after its re-broker.
              queueMicrotask(() => announce(projectPath, "ready"));
            },
          })
        : undefined;
    },
    getHostDownState: (projectPath: string) => (state.down.has(projectPath) ? "fatal" : undefined),
    isProjectHostLoaded: (projectPath: string) =>
      loaded.has(projectPath) && !state.down.has(projectPath),
    async loadProject(projectPath: string, residentId: number) {
      state.loads.push([projectPath, residentId]);
      if (state.failLoads) throw new Error("workspace host failed to start");
      loaded.add(projectPath);
      return "cold";
    },
    resumeProject: () => undefined,
    unregisterWindow: () => undefined,
    isWindowAttached: (_residentId: number, projectPath: string) => loaded.has(projectPath),
    on: (...args: Parameters<EventEmitter["on"]>) => events.on(...args),
    off: (...args: Parameters<EventEmitter["off"]>) => events.off(...args),
    prewarmProject: () => undefined,
    waitForReady: async () => undefined,
    isWorktreeOwnedByProject: async () => null,
  };
  setWorkspaceClientRef(client as unknown as WorkspaceClient);
  const giveUp = (projectId: string) => {
    const projectPath = r.projects.get(projectId)!.path;
    state.down.add(projectPath);
    announce(projectPath, "recovering");
    announce(projectPath, "fatal");
  };
  return { client, state, giveUp };
}

describe("host handlers with no window here, over the real link", () => {
  it(
    "worktree Retry from a remote view reloads its project on the host and hands the view a working port",
    async () => {
      const r = await harness();
      const { client, state } = gatedWorkspace(r);
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      const ports = ackWorktreePorts(r, view);
      await r.openStreams(view);

      // The view's first activation failed: it holds a port with nothing behind it.
      await waitUntil(
        () => eventsOn(view, CHANNELS.PROJECT_WORKTREE_LOAD_STATUS).length > 0,
        "the failed load reported to the view"
      );
      expect(eventsOn(view, CHANNELS.PROJECT_WORKTREE_LOAD_STATUS)[0]![0]).toMatchObject({
        projectId: "proj-1",
        worktreeLoadError: expect.stringContaining("workspace host failed to start"),
      });
      await waitUntil(() => view.hasWorktreePort, "the view's relayed worktree port");
      const stuck = await view.worktreeRequest("before", "get-all-states");
      expect(stuck.error).toBe("Worktree host is not connected");
      const portsBefore = ports.received();

      state.failLoads = false;
      data(await r.invoke(CHANNELS.WORKTREE_RETRY_PROJECT_LOAD, view));

      // Reloaded for this view's endpoint: its negative handle is the resident.
      const endpoint = getEndpointRegistry().getRemote()[0]!;
      expect(state.loads.at(-1)).toEqual([r.projects.get("proj-1")!.path, endpoint.handle]);
      // The Shell posted the view a fresh port, which the renderer confirmed…
      expect(ports.received()).toBe(portsBefore + 1);
      // …and it now reaches the reloaded workspace host.
      const answer = await view.worktreeRequest("after", "get-all-states");
      expect(answer.result).toMatchObject({ epoch: "epoch-1" });
      expect(r.workspaceHosts.get("proj-1")!.requests.map((q) => q.action)).toContain(
        "get-all-states"
      );
    },
    TEST_TIMEOUT_MS
  );

  it(
    "worktree Retry still fails visibly when the reload fails again",
    async () => {
      const r = await harness();
      const { client } = gatedWorkspace(r);
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      ackWorktreePorts(r, view);
      await r.openStreams(view);

      const envelope = await r.invoke(CHANNELS.WORKTREE_RETRY_PROJECT_LOAD, view);
      expect(envelope.ok).toBe(false);
      if (envelope.ok) return;
      expect(envelope.error.message).not.toMatch(/identify the window/);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "worktree restart from a remote view restarts its own project's workspace host",
    async () => {
      const r = await harness();
      const { client, state } = gatedWorkspace(r);
      state.failLoads = false;
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      await r.openStreams(view);
      await waitUntil(() => state.loads.length > 0, "the view's project activated on the host");

      data(await r.invoke(CHANNELS.WORKTREE_RESTART_SERVICE, view));
      expect(state.restarts).toEqual([r.projects.get("proj-1")!.path]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "a remote view hears that its project's workspace host gave up, and hydrates again once restarted from it (#18293)",
    async () => {
      const r = await harness();
      const { client, state, giveUp } = gatedWorkspace(r);
      state.failLoads = false;
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      const other = r.addView(VIEW_B, "proj-2");
      const ports = ackWorktreePorts(r, view);
      await r.openStreams(view);
      await r.openStreams(other);
      await waitUntil(
        () => view.hasWorktreePort && other.hasWorktreePort,
        "both views' relayed worktree ports"
      );
      await waitUntil(() => state.loads.length >= 2, "both projects activated on the host");
      expect((await view.worktreeRequest("up", "get-all-states")).result).toBeDefined();

      giveUp("proj-1");
      await waitUntil(
        () => eventsOn(view, CHANNELS.WORKTREE_HOST_DISCONNECTED).length > 0,
        "the fatal signal on the remote view"
      );
      expect(eventsOn(view, CHANNELS.WORKTREE_HOST_DISCONNECTED)).toEqual([[{ fatal: true }]]);
      await waitUntil(() => !view.hasWorktreePort, "the view's port closed with its host");
      expect(eventsOn(other, CHANNELS.WORKTREE_HOST_DISCONNECTED)).toEqual([]);
      expect(other.hasWorktreePort).toBe(true);
      const portsBefore = ports.received();

      data(await r.invoke(CHANNELS.WORKTREE_RESTART_SERVICE, view));
      expect(state.restarts).toEqual([r.projects.get("proj-1")!.path]);
      await waitUntil(() => ports.received() === portsBefore + 1, "a fresh port after the restart");
      const answer = await view.worktreeRequest("after", "get-all-states");
      expect(answer.result).toMatchObject({ epoch: "epoch-1" });
      expect(eventsOn(view, CHANNELS.WORKTREE_HOST_DISCONNECTED)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "a worktree Retry after the give-up still hands the remote view a working port (#18293)",
    async () => {
      const r = await harness();
      const { client, state, giveUp } = gatedWorkspace(r);
      state.failLoads = false;
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      const ports = ackWorktreePorts(r, view);
      await r.openStreams(view);
      await waitUntil(() => view.hasWorktreePort, "the view's relayed worktree port");

      // The host gave up and its entry went with it: no "ready" will follow.
      giveUp("proj-1");
      await waitUntil(() => !view.hasWorktreePort, "the view's port closed with its host");
      const portsBefore = ports.received();

      data(await r.invoke(CHANNELS.WORKTREE_RETRY_PROJECT_LOAD, view));
      expect(ports.received()).toBe(portsBefore + 1);
      const answer = await view.worktreeRequest("after", "get-all-states");
      expect(answer.result).toMatchObject({ epoch: "epoch-1" });
    },
    TEST_TIMEOUT_MS
  );

  it(
    "worktree restart from a remote view whose project has no host left starts one, as Retry does (#18293)",
    async () => {
      const r = await harness();
      const { client, state } = gatedWorkspace(r);
      cleanups.push(
        registerWorktreeLifecycleHandlers({
          worktreeService: client,
          worktreePortBroker: getWorktreePortBrokerRef()!,
        } as unknown as HandlerDependencies)
      );
      const view = r.addView(VIEW_A, "proj-1");
      const ports = ackWorktreePorts(r, view);
      await r.openStreams(view);
      // The project's first load failed: no host is left to restart.
      await waitUntil(() => state.loads.length > 0, "the view's failed activation");
      const loadsBefore = state.loads.length;
      const portsBefore = ports.received();

      state.failLoads = false;
      data(await r.invoke(CHANNELS.WORKTREE_RESTART_SERVICE, view));
      expect(state.restarts).toEqual([]);
      expect(state.loads.length).toBe(loadsBefore + 1);
      expect(ports.received()).toBe(portsBefore + 1);
      const answer = await view.worktreeRequest("after", "get-all-states");
      expect(answer.result).toMatchObject({ epoch: "epoch-1" });
    },
    TEST_TIMEOUT_MS
  );

  it(
    "help: a remote view's assistant is provisioned on the host for the view's own project and pinned to its endpoint",
    async () => {
      const r = await harness();
      cleanups.push(registerHelpHandlers());
      const view = r.addView(VIEW_A, "proj-1");
      await r.openStreams(view);
      const endpoint = getEndpointRegistry().getRemote()[0]!;

      const session = data<{ token: string; mcpUrl: string; windowId: number } | null>(
        await r.invoke(CHANNELS.HELP_PROVISION_SESSION, view, {
          projectId: "proj-1",
          // The Shell's idea of where the project lives is not the host's.
          projectPath: "/Users/someone-else/proj-1",
          agentId: "claude",
        })
      );
      expect(session).toMatchObject({
        token: "bearer-minted-on-the-host",
        mcpUrl: "http://127.0.0.1:45454/sse",
        windowId: endpoint.handle,
      });
      expect(helpSessions.provisioned).toEqual([
        expect.objectContaining({
          projectId: "proj-1",
          projectPath: r.projects.get("proj-1")!.path,
          windowId: endpoint.handle,
          projectViewWebContentsId: endpoint.handle,
        }),
      ]);

      // Another project than the view's is refused, not provisioned.
      const foreign = data<unknown>(
        await r.invoke(CHANNELS.HELP_PROVISION_SESSION, view, {
          projectId: "proj-2",
          projectPath: r.projects.get("proj-2")!.path,
          agentId: "claude",
        })
      );
      expect(foreign).toBeNull();
      expect(helpSessions.provisioned).toHaveLength(1);

      // Moved to another project, the endpoint's sessions go: an assistant
      // launched for proj-1 never acts in proj-2.
      logBuffer.clear();
      getEndpointRegistry().rebind(endpoint.endpointId, "proj-2");
      expect(helpSessions.revoked).toEqual([endpoint.handle]);
      const helpLog = () => logBuffer.getFiltered({ sources: ["main:Help"] });
      expect(helpLog().map((entry) => entry.context)).toEqual([
        expect.objectContaining({
          sessionId: endpoint.linkSessionId,
          endpointId: endpoint.endpointId,
          handle: endpoint.handle,
          projectId: "proj-2",
          cause: "project-rebound",
          previousProjectId: "proj-1",
          helpSessions: [{ helpSessionId: "session-1", terminalId: "terminal-session-1", slot: 0 }],
        }),
      ]);

      // An assistant for the project it shows now.
      data(
        await r.invoke(CHANNELS.HELP_PROVISION_SESSION, view, {
          projectId: "proj-2",
          projectPath: r.projects.get("proj-2")!.path,
          agentId: "claude",
        })
      );
      expect(helpSessions.provisioned).toHaveLength(2);

      // The view going (its endpoint closes on the host) leaves its assistant
      // running, detached, for the next view of the project (#13360), and the
      // host's log says the Shell closed it.
      logBuffer.clear();
      view.destroy();
      await waitUntil(
        () => helpSessions.detached.length === 1,
        "the remote view's help sessions detached"
      );
      expect(helpLog().map((entry) => entry.context)).toEqual([
        expect.objectContaining({
          sessionId: endpoint.linkSessionId,
          endpointId: endpoint.endpointId,
          projectId: "proj-2",
          cause: "client-closed",
          helpSessions: [{ helpSessionId: "session-2", terminalId: "terminal-session-2", slot: 0 }],
        }),
      ]);
      // The assistant's bearer is the host's own and never reaches the log.
      expect(JSON.stringify(helpLog())).not.toContain("bearer-minted-on-the-host");
      expect(
        logBuffer
          .getFiltered({ sources: ["main:SessionHost"] })
          .find((entry) => entry.message === "Remote view endpoint closed")?.context
      ).toMatchObject({ endpointId: endpoint.endpointId, cause: "client-closed" });
      expect(helpLog().map((entry) => entry.message)).toEqual([
        "Detaching a remote view's help sessions",
      ]);
      expect(helpSessions.detached).toEqual([endpoint.handle]);
      expect(helpSessions.revoked).toEqual([endpoint.handle]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "help: the next remote view of a project takes over its running assistant; another project's can't",
    async () => {
      const r = await harness();
      cleanups.push(registerHelpHandlers());
      const view = r.addView(VIEW_A, "proj-1");
      await r.openStreams(view);
      const endpoint = getEndpointRegistry().getRemote()[0]!;

      const adopted = data<{ status: string; lane?: { terminalId: string } } | null>(
        await r.invoke(CHANNELS.HELP_ADOPT_DETACHED_SESSION, view, "proj-1", 0)
      );
      expect(adopted).toMatchObject({
        status: "adopted",
        lane: { terminalId: "terminal-assistant" },
      });
      // The host's binding of the view decides whose assistant it may take.
      expect(helpSessions.adopted).toEqual([
        { projectId: "proj-1", slot: 0, handle: endpoint.handle },
      ]);

      const foreign = data<unknown>(
        await r.invoke(CHANNELS.HELP_ADOPT_DETACHED_SESSION, view, "proj-2", 0)
      );
      expect(foreign).toBeNull();
      expect(helpSessions.adopted).toHaveLength(1);

      // Taken over, the assistant is the view's like one it launched: its
      // endpoint closing detaches it again.
      view.destroy();
      await waitUntil(
        () => helpSessions.detached.length === 1,
        "the adopting view's sessions detached"
      );
      expect(helpSessions.detached).toEqual([endpoint.handle]);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "plugins: host.dispatch and the action catalog reach the driving remote view; with nobody attached dispatch is NO_FRONTEND_ATTACHED",
    async () => {
      const r = await harness();
      const view = r.addView(VIEW_A, "proj-1");
      await r.openStreams(view);
      // The plugin's main code runs on the host; its dispatcher is the host's.
      const dispatcher = new PluginRendererDispatcher({ isDisposed: () => false });
      cleanups.push(() => dispatcher.dispose());

      const dispatched = dispatcher.sendDispatchToRenderer(
        "worktree.refresh",
        { worktreeId: "wt-1" },
        "proj-1",
        "acme.graph"
      );
      await waitUntil(
        () => eventsOn(view, CHANNELS.PLUGIN_DISPATCH_ACTION_REQUEST).length === 1,
        "the dispatch in the driving view"
      );
      const [request] = eventsOn(view, CHANNELS.PLUGIN_DISPATCH_ACTION_REQUEST)[0] as [
        { requestId: string; actionId: string; args: unknown },
      ];
      expect(request).toMatchObject({ actionId: "worktree.refresh", args: { worktreeId: "wt-1" } });
      // A host's plugin id carries no host provenance here, so the Shell's own
      // audit log never files a record under it (#13759).
      expect(request).not.toHaveProperty("pluginId");
      r.send(CHANNELS.PLUGIN_DISPATCH_ACTION_RESPONSE, view, {
        requestId: request.requestId,
        result: { ok: true, result: "refreshed" },
      });
      await expect(dispatched).resolves.toEqual({ ok: true, result: "refreshed" });

      const listed = dispatcher.sendActionsListToRenderer("proj-1", "acme.graph");
      await waitUntil(
        () => eventsOn(view, CHANNELS.PLUGIN_ACTIONS_LIST_REQUEST).length === 1,
        "the catalog request in the driving view"
      );
      const [listRequest] = eventsOn(view, CHANNELS.PLUGIN_ACTIONS_LIST_REQUEST)[0] as [
        { requestId: string },
      ];
      const entry = { id: "worktree.refresh", title: "Refresh", danger: "safe" };
      r.send(CHANNELS.PLUGIN_ACTIONS_LIST_RESPONSE, view, {
        requestId: listRequest.requestId,
        entries: [entry],
      });
      await expect(listed).resolves.toEqual([entry]);

      const got = dispatcher.sendActionsGetToRenderer("worktree.refresh", "proj-1", "acme.graph");
      await waitUntil(
        () => eventsOn(view, CHANNELS.PLUGIN_ACTIONS_GET_REQUEST).length === 1,
        "the catalog lookup in the driving view"
      );
      const [getRequest] = eventsOn(view, CHANNELS.PLUGIN_ACTIONS_GET_REQUEST)[0] as [
        { requestId: string; actionId: string },
      ];
      expect(getRequest.actionId).toBe("worktree.refresh");
      r.send(CHANNELS.PLUGIN_ACTIONS_GET_RESPONSE, view, {
        requestId: getRequest.requestId,
        entry,
      });
      await expect(got).resolves.toEqual(entry);

      // A project nobody drives, then the only driver gone.
      await expect(
        dispatcher.sendDispatchToRenderer("worktree.refresh", {}, "proj-2", "acme.graph")
      ).resolves.toMatchObject({ ok: false, error: { code: "NO_FRONTEND_ATTACHED" } });
      await r.dropLink();
      await expect(
        dispatcher.sendDispatchToRenderer("worktree.refresh", {}, "proj-1", "acme.graph")
      ).resolves.toMatchObject({ ok: false, error: { code: "NO_FRONTEND_ATTACHED" } });
      await expect(dispatcher.sendActionsListToRenderer("proj-1", "acme.graph")).resolves.toEqual(
        []
      );
      expect(eventsOn(view, CHANNELS.PLUGIN_DISPATCH_ACTION_REQUEST)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS
  );

  it(
    "site preview: the Shell asks the host, over the link, whether an adapter's plugin is loaded there",
    async () => {
      const loadedOnHost = new Set(["daintree.sveltekit-builder"]);
      const service = fakePluginService as typeof fakePluginService & {
        hasPlugin?: (pluginId: string) => boolean;
      };
      service.hasPlugin = (pluginId) => loadedOnHost.has(pluginId);
      cleanups.push(() => delete service.hasPlugin);
      await harness();
      const parity = requireRemoteService("pluginParityClient");

      await expect(
        parity.isPluginLoadedOnHost(HOST_ID, "daintree.sveltekit-builder")
      ).resolves.toBe(true);
      await expect(parity.isPluginLoadedOnHost(HOST_ID, "acme.absent")).resolves.toBe(false);
    },
    TEST_TIMEOUT_MS
  );
});
