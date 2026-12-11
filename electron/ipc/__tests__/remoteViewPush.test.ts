import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { sendToRemoteViewsByProject } from "../remoteViewPush.js";
import { getEndpointRegistry, _resetEndpointRegistryForTesting } from "../endpointRegistry.js";
import type { ClientEndpoint, EndpointGroup, HostFrame } from "../endpoint.js";

function endpoint(
  handle: number,
  projectId: string | null,
  options: { kind?: ClientEndpoint["kind"]; group?: EndpointGroup; closed?: boolean } = {}
): ClientEndpoint & { send: Mock<(frame: HostFrame) => void> } {
  const kind = options.kind ?? "remote-view";
  return {
    endpointId: `${kind}:${handle}`,
    clientId: kind === "remote-view" ? "client-b" : "local",
    projectId,
    kind,
    handle,
    send: vi.fn<(frame: HostFrame) => void>(),
    request: vi.fn(),
    onClose: () => ({ dispose: () => undefined }),
    isClosed: () => options.closed === true,
    ...(options.group ? { group: options.group } : {}),
  };
}

function group(): EndpointGroup & { sendToAll: Mock<(frame: HostFrame) => void> } {
  return { sendToAll: vi.fn<(frame: HostFrame) => void>() };
}

const frame = (projectId: string | null): HostFrame => ({
  type: "event",
  channel: "plugin:push",
  args: [{ projectId }],
});

const argsFor = (projectId: string | null) => [{ projectId }];

beforeEach(() => {
  _resetEndpointRegistryForTesting();
});

describe("sendToRemoteViewsByProject", () => {
  it("gives each remote view its own project's arguments, skipping projects already sent", () => {
    const registry = getEndpointRegistry();
    const sent = endpoint(-1, "proj-1");
    const other = endpoint(-2, "proj-2");
    const unbound = endpoint(-3, null);
    const closed = endpoint(-4, "proj-2", { closed: true });
    const local = endpoint(5, "proj-2", { kind: "local-view" });
    for (const e of [sent, other, unbound, closed, local]) registry.add(e);

    sendToRemoteViewsByProject("plugin:push", argsFor, new Set(["proj-1"]));

    expect(sent.send).not.toHaveBeenCalled();
    expect(closed.send).not.toHaveBeenCalled();
    expect(local.send).not.toHaveBeenCalled();
    expect(other.send).toHaveBeenCalledExactlyOnceWith(frame("proj-2"));
    expect(unbound.send).toHaveBeenCalledExactlyOnceWith(frame(null));
  });

  it("builds each project's arguments once however many views it has", () => {
    const registry = getEndpointRegistry();
    for (const handle of [-1, -2, -3]) registry.add(endpoint(handle, "proj-1"));
    const build = vi.fn(argsFor);

    sendToRemoteViewsByProject("plugin:push", build, new Set());

    expect(build).toHaveBeenCalledExactlyOnceWith("proj-1");
  });

  it("sends a link session one frame when all its views get the same arguments", () => {
    const registry = getEndpointRegistry();
    const session = group();
    const views = [-1, -2, -3].map((handle) => endpoint(handle, "proj-1", { group: session }));
    for (const view of views) registry.add(view);

    sendToRemoteViewsByProject("plugin:push", argsFor, new Set());

    expect(session.sendToAll).toHaveBeenCalledExactlyOnceWith(frame("proj-1"));
    for (const view of views) expect(view.send).not.toHaveBeenCalled();
  });

  it("addresses each view of a session whose views differ, or that has one skipped", () => {
    const registry = getEndpointRegistry();
    const mixed = group();
    const a = endpoint(-1, "proj-1", { group: mixed });
    const b = endpoint(-2, "proj-2", { group: mixed });
    const partial = group();
    const kept = endpoint(-3, "proj-3", { group: partial });
    const skipped = endpoint(-4, "proj-4", { group: partial });
    for (const e of [a, b, kept, skipped]) registry.add(e);

    sendToRemoteViewsByProject("plugin:push", argsFor, new Set(["proj-4"]));

    expect(mixed.sendToAll).not.toHaveBeenCalled();
    expect(partial.sendToAll).not.toHaveBeenCalled();
    expect(a.send).toHaveBeenCalledExactlyOnceWith(frame("proj-1"));
    expect(b.send).toHaveBeenCalledExactlyOnceWith(frame("proj-2"));
    expect(kept.send).toHaveBeenCalledExactlyOnceWith(frame("proj-3"));
    expect(skipped.send).not.toHaveBeenCalled();
  });

  it("keeps delivering when one view's send throws", () => {
    const registry = getEndpointRegistry();
    const broken = endpoint(-1, "proj-1");
    broken.send.mockImplementation(() => {
      throw new Error("link closing");
    });
    const next = endpoint(-2, "proj-2");
    registry.add(broken);
    registry.add(next);

    sendToRemoteViewsByProject("plugin:push", argsFor, new Set());

    expect(next.send).toHaveBeenCalledExactlyOnceWith(frame("proj-2"));
  });

  it("does nothing with no remote view attached", () => {
    const build = vi.fn(argsFor);
    sendToRemoteViewsByProject("plugin:push", build, new Set());
    expect(build).not.toHaveBeenCalled();
  });
});
