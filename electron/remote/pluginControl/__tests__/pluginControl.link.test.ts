import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionDispatchResult } from "../../../../shared/types/actions.js";
import type { LinkSession } from "../../link/session.js";
import { makeTempDir, openSessionPair, removeTempDir } from "../../link/__tests__/linkTestUtils.js";
import type { MetricsSessionContext } from "../../metrics/hostMetricsHost.js";
import { HostPluginControlClient } from "../HostPluginControlClient.js";
import {
  installHostPluginControl,
  type HostPluginAuditEntry,
  type HostPluginControlDeps,
} from "../hostPluginControl.js";
import { isPluginControlArgs, pluginCredentialFor, PluginControlMethod } from "../linkMethods.js";
import { MAX_RELAY_ARGS_BYTES } from "../../assistant/linkMethods.js";
import { encodeValue } from "../../link/encoding.js";

const HOST_ID = "studio";
const PROJECT = "p".repeat(64);
const SHELL_SECRET = "s".repeat(43);

let dir: string;
let links: { host: LinkSession; client: LinkSession };

beforeEach(async () => {
  dir = await makeTempDir();
  links = await openSessionPair(dir);
});

afterEach(async () => {
  links.host.close("test");
  links.client.close("test");
  await removeTempDir(dir);
});

function shellClient(session: LinkSession | null = links.client): HostPluginControlClient {
  return new HostPluginControlClient({
    hosts: () => [{ hostId: HOST_ID, name: "Studio", connection: { status: "disconnected" } }],
    listHostProjects: async () => [],
    connect: async () => undefined,
    session: async () => session,
    credential: () => pluginCredentialFor(SHELL_SECRET),
  });
}

function installOnHost(overrides: Partial<HostPluginControlDeps> = {}) {
  const audits: HostPluginAuditEntry[] = [];
  const runWithoutView = vi.fn(async (): Promise<ActionDispatchResult | null> => ({
    ok: true,
    result: { worktrees: [] },
  }));
  const ctx = {
    session: links.host,
    sessionId: "link-1",
    client: { clientName: "Greg's MacBook" },
  } as unknown as MetricsSessionContext;
  const dispose = installHostPluginControl(
    { sessions: [ctx], onSession: () => () => {} } as never,
    {
      acceptsRemoteControl: () => true,
      hasProject: async (projectId) => projectId === PROJECT,
      standing: () => ({ kind: "vacant" }),
      hasViewlessForm: () => true,
      runWithoutView,
      audit: (entry) => audits.push(entry),
      pty: () => null,
      ...overrides,
    }
  );
  return { audits, runWithoutView, dispose };
}

describe("a Shell plugin's call over a real link (#16767)", () => {
  it("arrives on the host as that plugin from that Shell, and its answer comes back", async () => {
    const host = installOnHost();

    const result = await shellClient().dispatch(
      { hostId: HOST_ID, pluginId: "acme.beads" },
      { projectId: PROJECT, actionId: "worktree.list", args: {} }
    );

    expect(result).toEqual({ ok: true, result: { worktrees: [] } });
    expect(host.runWithoutView).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: PROJECT, actionId: "worktree.list", source: "plugin" })
    );
    expect(host.audits).toEqual([
      expect.objectContaining({ pluginId: "acme.beads", shellName: "Greg's MacBook" }),
    ]);
    host.dispose();
  });

  it("carries a host-side refusal back to the plugin as its answer", async () => {
    const host = installOnHost({ acceptsRemoteControl: () => false });
    const result = await shellClient().dispatch(
      { hostId: HOST_ID, pluginId: "acme.beads" },
      { projectId: PROJECT, actionId: "worktree.list", args: {} }
    );
    expect(result).toMatchObject({ ok: false, error: { code: "HOST_REFUSED" } });
    expect(host.runWithoutView).not.toHaveBeenCalled();
    host.dispose();
  });

  it("hears HOST_REFUSED from a host from before plugins could reach it", async () => {
    // Nothing installed on the host: the method is unknown there.
    const client = shellClient();
    const result = await client.dispatch(
      { hostId: HOST_ID, pluginId: "acme.beads" },
      { projectId: PROJECT, actionId: "worktree.list", args: {} }
    );
    expect(result).toMatchObject({ ok: false, error: { code: "HOST_REFUSED" } });
    expect(
      await client.agentInput({ hostId: HOST_ID, pluginId: "acme.beads" }, "t-1", {
        op: "interrupt",
      })
    ).toMatchObject({ status: "refused" });
  });

  it("sends nothing when the host can't be reached", async () => {
    const result = await shellClient(null).dispatch(
      { hostId: HOST_ID, pluginId: "acme.beads" },
      { projectId: PROJECT, actionId: "worktree.list", args: {} }
    );
    expect(result).toMatchObject({ ok: false, error: { code: "HOST_UNREACHABLE" } });
  });

  /** A client whose session stays pending until the test opens it, and whose credential it sets meanwhile. */
  function connectingClient(initial: string | null) {
    const state: { secret: string | null; open: (session: LinkSession) => void } = {
      secret: initial,
      open: () => {},
    };
    const sent: unknown[] = [];
    const call = links.client.call.bind(links.client);
    vi.spyOn(links.client, "call").mockImplementation((method, payload, options) => {
      sent.push(payload);
      return call(method, payload, options);
    });
    const client = new HostPluginControlClient({
      hosts: () => [{ hostId: HOST_ID, name: "Studio", connection: { status: "disconnected" } }],
      listHostProjects: async () => [],
      connect: async () => undefined,
      session: () => new Promise<LinkSession | null>((resolve) => (state.open = resolve)),
      credential: () => (state.secret === null ? null : pluginCredentialFor(state.secret)),
    });
    const dispatch = () =>
      client.dispatch(
        { hostId: HOST_ID, pluginId: "acme.beads" },
        { projectId: PROJECT, actionId: "worktree.list", args: {} }
      );
    return { state, sent, dispatch };
  }

  it("proves itself with the credential kept once the link is up, never one read while it connected (#17207)", async () => {
    const host = installOnHost();
    const before = "o".repeat(43);
    const { state, sent, dispatch } = connectingClient(before);

    const result = dispatch();
    await new Promise((resolve) => setImmediate(resolve));
    // Re-pointed while it connected: the old machine's secret was forgotten and a new one kept.
    state.secret = SHELL_SECRET;
    state.open(links.client);

    expect(await result).toEqual({ ok: true, result: { worktrees: [] } });
    expect(sent).toEqual([
      expect.objectContaining({ credential: pluginCredentialFor(SHELL_SECRET) }),
    ]);
    expect(JSON.stringify(sent)).not.toContain(pluginCredentialFor(before));
    host.dispose();
  });

  it("sends nothing when the credential is gone by the time the link is up (#17207)", async () => {
    const host = installOnHost();
    const { state, sent, dispatch } = connectingClient("o".repeat(43));

    const result = dispatch();
    await new Promise((resolve) => setImmediate(resolve));
    // Being re-pointed: none is minted or presented until that settles.
    state.secret = null;
    state.open(links.client);

    expect(await result).toMatchObject({ ok: false, error: { code: "HOST_UNREACHABLE" } });
    expect(sent).toEqual([]);
    expect(host.runWithoutView).not.toHaveBeenCalled();
    host.dispose();
  });

  it("dials nothing when no credential can be kept here", async () => {
    const session = vi.fn(async () => links.client);
    const client = new HostPluginControlClient({
      hosts: () => [{ hostId: HOST_ID, name: "Studio", connection: { status: "disconnected" } }],
      listHostProjects: async () => [],
      connect: async () => undefined,
      session,
      credential: () => null,
    });
    const result = await client.dispatch(
      { hostId: HOST_ID, pluginId: "acme.beads" },
      { projectId: PROJECT, actionId: "worktree.list", args: {} }
    );
    expect(result).toMatchObject({ ok: false, error: { code: "HOST_UNREACHABLE" } });
    expect(session).not.toHaveBeenCalled();
  });

  it("answers not-found on the host for an agent its plugin never launched there", async () => {
    const host = installOnHost();
    expect(
      await shellClient().agentInput({ hostId: HOST_ID, pluginId: "acme.beads" }, "t-1", {
        op: "submit",
        text: "continue",
      })
    ).toEqual({ status: "not-found" });
    host.dispose();
  });

  it("carries every input shape to the host, which checks its own record of the launch", async () => {
    const pty = {
      write: vi.fn(),
      submit: vi.fn(),
      batchDoubleEscape: vi.fn(),
      getTerminalAsync: vi.fn(async (id: string) => ({
        id,
        cwd: "/srv",
        spawnedAt: 1,
        kind: "terminal",
        hasPty: true,
        detectedAgentId: "claude",
        agentState: "working",
      })),
      getSerializedStateAsync: vi.fn(async () => ({ data: "" })),
      getTerminalProjectId: () => PROJECT,
    };
    const host = installOnHost({
      runWithoutView: async () => ({ ok: true, result: { launched: true, terminalId: "t-9" } }),
      pty: () => pty as unknown as ReturnType<HostPluginControlDeps["pty"]>,
    });
    const client = shellClient();
    const target = { hostId: HOST_ID, pluginId: "acme.beads" };
    await client.dispatch(target, {
      projectId: PROJECT,
      actionId: "agent.launch",
      args: { agentId: "claude" },
    });

    expect((await client.agentInput(target, "t-9", { op: "interrupt" })).status).toBe("sent");
    expect(pty.batchDoubleEscape).toHaveBeenCalledWith(["t-9"], undefined, {
      source: "plugin",
      principal: "acme.beads",
    });
    expect(await client.agentInput(target, "t-9", { op: "sendKeys", keys: ["Escape"] })).toEqual({
      status: "sent",
      keys: ["Escape"],
    });
    expect(pty.write).toHaveBeenCalledTimes(1);
    // A choice reads the screen to find its label; this one shows none.
    expect((await client.agentInput(target, "t-9", { op: "sendKeys", choose: "Yes" })).status).toBe(
      "refused"
    );
    expect(pty.getSerializedStateAsync).toHaveBeenCalled();
    expect(await client.agentInput(target, "t-9", { op: "submit", text: "continue" })).toEqual({
      status: "sent",
    });
    expect(pty.submit).toHaveBeenCalledWith(
      "t-9",
      "continue",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { source: "plugin", principal: "acme.beads" }
    );
    expect(
      await client.agentInput({ ...target, pluginId: "acme.other" }, "t-9", { op: "interrupt" })
    ).toEqual({ status: "not-found" });
    host.dispose();
  });
});

describe("HostPluginControlClient before anything is sent (#16767)", () => {
  it("refuses arguments that aren't plain JSON within the bound, sending nothing", async () => {
    const call = vi.spyOn(links.client, "call");
    const client = shellClient();
    for (const args of [{ ids: new Map([["a", 1]]) }, { big: 1n }, { text: "x".repeat(300_000) }]) {
      expect(
        await client.dispatch(
          { hostId: HOST_ID, pluginId: "acme.beads" },
          { projectId: PROJECT, actionId: "worktree.list", args }
        )
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it("sends nothing when the plugin's admission fails once the link is open", async () => {
    const host = installOnHost();
    await expect(
      shellClient().dispatch(
        {
          hostId: HOST_ID,
          pluginId: "acme.beads",
          admit: () => {
            throw new Error("PERMISSION_REQUIRED: switched off");
          },
        },
        { projectId: PROJECT, actionId: "worktree.list", args: {} }
      )
    ).rejects.toThrow(/switched off/);
    expect(host.runWithoutView).not.toHaveBeenCalled();
    expect(host.audits).toEqual([]);
    host.dispose();
  });
});

function deepNest(levels: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < levels; i++) value = { next: value };
  return value;
}

describe("isPluginControlArgs (#16767)", () => {
  it("takes plain JSON, undefined fields and shared values within the bound", () => {
    const shared = { branch: "main" };
    expect(isPluginControlArgs(undefined)).toBe(true);
    expect(isPluginControlArgs({ agentId: "claude", prompt: undefined, n: 1, ok: null })).toBe(
      true
    );
    expect(isPluginControlArgs({ a: shared, b: shared, list: [1, "two", [3]] })).toBe(true);
    expect(isPluginControlArgs(Object.assign(Object.create(null) as object, { a: 1 }))).toBe(true);
  });

  it("refuses what the link would carry but JSON would not, and anything past the bound", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cyclicList: unknown[] = [];
    cyclicList.push(cyclicList);
    for (const args of [
      cyclic,
      cyclicList,
      { when: new Date(0) },
      { ids: new Set([1]) },
      { big: 1n },
      { n: Number.NaN },
      { ["k".repeat(300_000)]: undefined },
      { text: "x".repeat(300_000) },
      new Array(400_000).fill(0),
      // Small as JSON, but the encoder writes a length per key and nine bytes per float.
      Object.fromEntries(Array.from({ length: 19_000 }, (_, i) => [`k${i}`, 0.5])),
      // One lone surrogate makes the encoder carry the whole string as UTF-16.
      { prompt: `${"a".repeat(200_000)}\uD800` },
      { ["\uD800"]: 1 },
      deepNest(80),
    ]) {
      expect(isPluginControlArgs(args)).toBe(false);
    }
  });

  it("passes what the link encoder writes within the bound, and nothing it writes past it", () => {
    const floats = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 0.5]));
    for (const args of [{ prompt: "a".repeat(120_000) }, floats(14_381), deepNest(40)]) {
      expect(isPluginControlArgs(args)).toBe(true);
      expect(encodeValue(args).byteLength).toBeLessThanOrEqual(MAX_RELAY_ARGS_BYTES);
    }
    // One entry more and the encoder writes past the bound.
    expect(encodeValue(floats(14_382)).byteLength).toBeGreaterThan(MAX_RELAY_ARGS_BYTES);
    expect(isPluginControlArgs(floats(14_382))).toBe(false);
  });
});

describe("the host's own check on a plugin call's arguments (#16767)", () => {
  it("refuses a payload past the bound sent straight over the link, running nothing", async () => {
    const host = installOnHost();
    await expect(
      links.client.call(PluginControlMethod.DISPATCH, {
        credential: pluginCredentialFor(SHELL_SECRET),
        pluginId: "acme.beads",
        projectId: PROJECT,
        actionId: "worktree.list",
        args: { ["k".repeat(300_000)]: undefined },
      })
    ).rejects.toThrow();
    expect(host.runWithoutView).not.toHaveBeenCalled();
    host.dispose();
  });
});

describe("HostPluginControlClient.listHosts (#16767)", () => {
  it("dials an idle host, leaves one the person disconnected, and lists connected hosts' projects", async () => {
    const states = new Map<string, "connected" | "disconnected">([
      ["idle", "disconnected"],
      ["off", "disconnected"],
      ["up", "connected"],
    ]);
    const connect = vi.fn(async (hostId: string) => {
      states.set(hostId, "connected");
    });
    const client = new HostPluginControlClient({
      hosts: () =>
        [...states].map(([hostId, status]) => ({
          hostId,
          name: hostId.toUpperCase(),
          connection: status === "connected" ? { status, rttMs: null } : { status },
          disconnectedByPerson: hostId === "off",
        })) as never,
      listHostProjects: async (hostId) => [
        { id: `${hostId}-project`, name: `${hostId} project`, path: `/srv/${hostId}` },
      ],
      connect,
      session: async () => null,
      credential: () => null,
    });

    const hosts = await client.listHosts();

    expect(connect.mock.calls.map(([hostId]) => hostId)).toEqual(["idle"]);
    expect(hosts).toEqual([
      {
        hostId: "idle",
        name: "IDLE",
        connection: "connected",
        projects: [{ projectId: "idle-project", name: "idle project" }],
      },
      { hostId: "off", name: "OFF", connection: "disconnected", projects: null },
      {
        hostId: "up",
        name: "UP",
        connection: "connected",
        projects: [{ projectId: "up-project", name: "up project" }],
      },
    ]);
  });
});
