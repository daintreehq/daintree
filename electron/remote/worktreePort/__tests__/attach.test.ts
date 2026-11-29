import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("events") as typeof import("events");
  const broker = {
    override: null as ((wcId: number) => unknown) | null,
    setHostOverride: vi.fn((fn: (wcId: number) => unknown) => {
      broker.override = fn;
      return () => {
        if (broker.override === fn) broker.override = null;
      };
    }),
    brokerEndpointPort: vi.fn((_host: unknown, _handle: number, _receive: unknown) => true),
    receivers: new Map<number, unknown>(),
    expectEndpointPort: vi.fn((handle: number, receive: unknown) => {
      broker.receivers.set(handle, receive);
    }),
    connectEndpointPort: vi.fn((host: unknown, handle: number) =>
      broker.brokerEndpointPort(host, handle, broker.receivers.get(handle))
    ),
    releaseEndpointPort: vi.fn(),
    brokerPort: vi.fn(() => true),
    closePortsForView: vi.fn(),
  };
  const state = {
    broker,
    workspaceHost: null as unknown,
    hostDown: undefined as string | undefined,
    hostLoaded: true,
    projects: new Map<string, { path: string }>([
      ["p1", { path: "/srv/p1" }],
      ["p2", { path: "/srv/p2" }],
    ]),
    client: null as unknown as InstanceType<typeof EventEmitter> & {
      getHostForProject(path: string): unknown;
      getHostDownState(path: string): string | undefined;
      isProjectHostLoaded(path: string): boolean;
    },
  };
  state.client = Object.assign(new EventEmitter(), {
    getHostForProject: (path: string) => (path === "/srv/p1" ? state.workspaceHost : undefined),
    getHostDownState: (path: string) => (path === "/srv/p1" ? state.hostDown : undefined),
    isProjectHostLoaded: (path: string) =>
      path === "/srv/p1" && state.hostLoaded && state.hostDown === undefined,
  });
  return state;
});

vi.mock("../../../window/serviceRefs.js", () => ({
  getWorktreePortBrokerRef: () => m.broker,
  getWorkspaceClientRef: () => m.client,
}));
vi.mock("../../../services/ProjectStore.js", () => ({
  projectStore: { getProjectById: (id: string) => m.projects.get(id) ?? null },
}));
vi.mock("../../../ipc/endpointRegistry.js", () => ({
  getEndpointRegistry: () => ({ onChange: () => () => {} }),
}));

import {
  attachClientWorktreeRelay,
  attachWorktreePortBridge,
  detachWorktreePortBridge,
  disposeAllClientWorktreeRelays,
  installClientWorktreePortOverride,
  redeliverClientWorktreePort,
} from "../attach.js";
import type { RemoteStreamEndpoint } from "../../terminal/hostAttach.js";
import type { WorktreePortHost } from "../../../services/WorktreePortBroker.js";
import { fakeSession, fakeWebContents } from "../../terminal/__tests__/fakeSession.js";
import type { LinkSession } from "../../link/session.js";
import { Lane } from "../../link/frames.js";
import { InteractiveKind } from "../../link/messages.js";

/** What the bridge told the Shell about its workspace host over this session. */
function hostStates(session: LinkSession): string[] {
  return (session.post as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map(([frame]) => (frame as { body: { message: { type?: string; state?: string } } }).body)
    .filter((body) => body.message.type === "host-state")
    .map((body) => body.message.state!);
}

function fakeEndpoint(endpointId: string, projectId = "p1", handle = -5): RemoteStreamEndpoint {
  return {
    endpointId,
    clientEndpointId: endpointId.split(":").at(-1)!,
    handle,
    projectId,
    isClosed: () => false,
    onClose: () => ({ dispose: () => {} }),
  } as unknown as RemoteStreamEndpoint;
}

beforeEach(() => {
  vi.useFakeTimers();
  m.workspaceHost = null;
  m.hostDown = undefined;
  m.hostLoaded = true;
  vi.clearAllMocks();
  m.broker.brokerEndpointPort.mockImplementation(() => true);
});

afterEach(() => {
  detachWorktreePortBridge("remote:s1:view-11");
  detachWorktreePortBridge("remote:s1:view-12");
  detachWorktreePortBridge("remote:s1:view-13");
  disposeAllClientWorktreeRelays();
  vi.useRealTimers();
});

const retry = { retryInitialMs: 10, retryMaxMs: 40, retryAttempts: 10 };

describe("host worktree bridge attach", () => {
  it("connects at once when the project's workspace host is resident", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), retry);
    expect(m.broker.brokerEndpointPort).toHaveBeenCalledTimes(1);
  });

  it("retries until the project's workspace host is ready instead of giving up", () => {
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), retry);
    expect(m.broker.brokerEndpointPort).not.toHaveBeenCalled();
    vi.advanceTimersByTime(30);
    expect(m.broker.brokerEndpointPort).not.toHaveBeenCalled();

    m.workspaceHost = { projectPath: "/srv/p1" };
    vi.advanceTimersByTime(40);
    expect(m.broker.brokerEndpointPort).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    expect(m.broker.brokerEndpointPort).toHaveBeenCalledTimes(1);
  });

  it("retries a host that refuses the port while it restarts", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.broker.brokerEndpointPort.mockReturnValueOnce(false);
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), retry);
    vi.advanceTimersByTime(10);
    expect(m.broker.brokerEndpointPort).toHaveBeenCalledTimes(2);
  });

  it("stops retrying once the endpoint's bridge is gone", () => {
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), retry);
    detachWorktreePortBridge("remote:s1:view-11");
    m.workspaceHost = { projectPath: "/srv/p1" };
    vi.advanceTimersByTime(1_000);
    expect(m.broker.brokerEndpointPort).not.toHaveBeenCalled();
  });

  it("gives up after its attempts are spent", () => {
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), {
      ...retry,
      retryAttempts: 2,
    });
    vi.advanceTimersByTime(10_000);
    m.workspaceHost = { projectPath: "/srv/p1" };
    vi.advanceTimersByTime(10_000);
    expect(m.broker.brokerEndpointPort).not.toHaveBeenCalled();
  });
});

describe("client worktree port override", () => {
  const hosts = new Map<number, string>();
  const hostForView = (id: number) => hosts.get(id) ?? null;

  afterEach(() => hosts.clear());

  it("leaves local views to their local workspace host", () => {
    const uninstall = installClientWorktreePortOverride(hostForView);
    expect(m.broker.override!(11)).toBeNull();
    expect(m.broker.closePortsForView).not.toHaveBeenCalled();
    uninstall();
  });

  it("gives a remote view with no relay yet nothing, and drops its local port", () => {
    const uninstall = installClientWorktreePortOverride(hostForView);
    hosts.set(11, "studio-01");
    const host = m.broker.override!(11) as WorktreePortHost;
    expect(host).not.toBeNull();
    expect(host.attachWorktreePort({} as never, 1)).toBe(false);
    expect(m.broker.closePortsForView).toHaveBeenCalledWith(11);
    uninstall();
  });

  it("routes a remote view to its relay, and re-posts it on reload or reactivation", () => {
    const uninstall = installClientWorktreePortOverride(hostForView);
    hosts.set(11, "studio-01");
    const wc = fakeWebContents(11);
    attachClientWorktreeRelay(fakeSession(), wc, "view-11", "studio-01");
    const relayHost = m.broker.override!(11) as WorktreePortHost;
    expect(relayHost.projectPath).toContain("view-11");
    // Attaching posts the view its first relayed port.
    expect(m.broker.brokerPort).toHaveBeenCalledWith(relayHost, wc, { force: true });

    m.broker.brokerPort.mockClear();
    redeliverClientWorktreePort(wc);
    expect(m.broker.brokerPort).toHaveBeenCalledWith(relayHost, wc, { force: true });

    // Moved to another host: the old relay is retired and the view waits.
    hosts.set(11, "studio-02");
    const waiting = m.broker.override!(11) as WorktreePortHost;
    expect(waiting).not.toBe(relayHost);
    m.broker.brokerPort.mockClear();
    redeliverClientWorktreePort(wc);
    expect(m.broker.brokerPort).not.toHaveBeenCalled();
    uninstall();
  });
});

describe("workspace host state for remote endpoints (#18293)", () => {
  const announce = (projectId: string, state: string) =>
    m.client.emit("project-host-state", {
      projectPath: m.projects.get(projectId)!.path,
      projectId,
      state,
    });

  it("passes a give-up and the recovery to every endpoint of the project, and no other", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    const s1 = fakeSession();
    const s2 = fakeSession();
    const s3 = fakeSession();
    attachWorktreePortBridge(s1, fakeEndpoint("remote:s1:view-11"), retry);
    attachWorktreePortBridge(s2, fakeEndpoint("remote:s1:view-12", "p2", -6), retry);
    attachWorktreePortBridge(s3, fakeEndpoint("remote:s1:view-13", "p1", -7), retry);

    announce("p1", "recovering");
    announce("p1", "fatal");
    announce("p2", "recovering");
    announce("p1", "ready");
    expect(hostStates(s1)).toEqual(["recovering", "fatal", "ready"]);
    expect(hostStates(s3)).toEqual(["recovering", "fatal", "ready"]);
    expect(hostStates(s2)).toEqual(["recovering"]);
    detachWorktreePortBridge("remote:s1:view-13");
  });

  it("replays a restart in progress to an endpoint that attaches during it", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.hostDown = "recovering";
    const session = fakeSession();
    attachWorktreePortBridge(session, fakeEndpoint("remote:s1:view-11"), retry);
    expect(hostStates(session)).toEqual(["recovering"]);
  });

  it("tells an endpoint that attaches while its host is down", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.hostDown = "fatal";
    const session = fakeSession();
    attachWorktreePortBridge(session, fakeEndpoint("remote:s1:view-11"), retry);
    expect(hostStates(session)).toEqual(["fatal"]);
  });

  it("connects an endpoint whose open retries ran out while its host was down", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.hostDown = "fatal";
    m.broker.brokerEndpointPort.mockReturnValue(false);
    const session = fakeSession();
    attachWorktreePortBridge(session, fakeEndpoint("remote:s1:view-11"), {
      ...retry,
      retryAttempts: 2,
    });
    vi.advanceTimersByTime(10_000);
    const attempts = m.broker.brokerEndpointPort.mock.calls.length;

    const order: string[] = [];
    m.broker.brokerEndpointPort.mockImplementation(() => {
      order.push("connected");
      return true;
    });
    (session.post as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (frame: { body: { message: { type?: string } } }) => {
        if (frame.body.message.type === "host-state") order.push("told");
        return "queued";
      }
    );
    m.hostDown = undefined;
    announce("p1", "ready");
    expect(m.broker.brokerEndpointPort).toHaveBeenCalledTimes(attempts + 1);
    expect(m.broker.brokerEndpointPort.mock.calls.at(-1)?.[1]).toBe(-5);
    expect(hostStates(session)).toEqual(["fatal", "ready"]);
    // The Shell refetches on hearing it, so the port has to be there first.
    expect(order).toEqual(["connected", "told"]);
  });

  it("holds the recovery back from an endpoint the host refuses, until it connects", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.hostDown = "fatal";
    const session = fakeSession();
    attachWorktreePortBridge(session, fakeEndpoint("remote:s1:view-11"), retry);
    m.hostDown = undefined;
    m.broker.brokerEndpointPort.mockReturnValue(false);
    announce("p1", "ready");
    expect(hostStates(session)).toEqual(["fatal"]);

    m.broker.brokerEndpointPort.mockReturnValue(true);
    vi.advanceTimersByTime(10);
    expect(hostStates(session)).toEqual(["fatal", "ready"]);
  });

  it("stops listening once the last endpoint is gone", () => {
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-11"), retry);
    expect(m.client.listenerCount("project-host-state")).toBe(1);
    attachWorktreePortBridge(fakeSession(), fakeEndpoint("remote:s1:view-12", "p2", -6), retry);
    expect(m.client.listenerCount("project-host-state")).toBe(1);
    detachWorktreePortBridge("remote:s1:view-11");
    expect(m.client.listenerCount("project-host-state")).toBe(1);
    detachWorktreePortBridge("remote:s1:view-12");
    expect(m.client.listenerCount("project-host-state")).toBe(0);
  });

  it("gives a Shell view the fatal signal a local window gets", () => {
    const session = fakeSession();
    const wc = Object.assign(fakeWebContents(11), { send: vi.fn() });
    attachClientWorktreeRelay(session, wc, "view-11", "studio-01");
    const onFrame = (session.on as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
      ([lane, kind]) => lane === Lane.INTERACTIVE && kind === InteractiveKind.WORKTREE_PORT
    )![2] as (body: { endpointId: string; message: unknown }) => void;

    onFrame({ endpointId: "view-11", message: { type: "host-state", state: "recovering" } });
    expect(wc.send).not.toHaveBeenCalled();
    onFrame({ endpointId: "view-12", message: { type: "host-state", state: "fatal" } });
    expect(wc.send).not.toHaveBeenCalled();
    onFrame({ endpointId: "view-11", message: { type: "host-state", state: "fatal" } });
    expect(wc.send).toHaveBeenCalledTimes(1);
    expect(wc.send).toHaveBeenCalledWith("worktree:host-disconnected", { fatal: true });
  });

  it("tells the Shell the host is back only once it has the project loaded", () => {
    m.workspaceHost = { projectPath: "/srv/p1" };
    m.hostDown = "fatal";
    const session = fakeSession();
    attachWorktreePortBridge(session, fakeEndpoint("remote:s1:view-11"), retry);

    // The replacement is up and takes the port, but is still loading.
    m.hostDown = undefined;
    m.hostLoaded = false;
    vi.advanceTimersByTime(10_000);
    announce("p1", "ready");
    expect(hostStates(session)).toEqual(["fatal"]);

    m.hostLoaded = true;
    announce("p1", "ready");
    expect(hostStates(session)).toEqual(["fatal", "ready"]);
  });
});
