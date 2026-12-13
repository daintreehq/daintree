import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILT_IN_ACTION_IDS } from "../../../../shared/config/actionIds.js";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
  },
}));

import { createSessionServer } from "../sessionServer.js";
import { setPluginAssistantReachSource } from "../../plugin/pluginAssistantReach.js";
import type { SessionServerDeps } from "../sessionServer.js";
import {
  callTool,
  fakeDeps,
  fakeSessionStore,
  listTools,
  makeManifestEntry,
  makeMockTransport,
} from "./helpers/sessionServerFixture.js";

// What agy 1.5.30 holds `mcp_<server>_<tool>` to, and the server name
// Daintree's Antigravity lanes register (#18461).
const AGY_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const agyName = (name: string) => `mcp_daintree_${name}`;

const MANIFEST = BUILT_IN_ACTION_IDS.map((id) => makeManifestEntry(id));
const ASSISTANT_SESSION = "agy-assistant";
const PROJECT_PLUGIN_ACTION = `project__${"a".repeat(64)}__acme.ledger.stages.run`;

function underscoreDeps(overrides?: Partial<SessionServerDeps>): SessionServerDeps {
  return fakeDeps({
    sessionStore: fakeSessionStore("full"),
    toolNameStyle: "underscore",
    requestManifest: vi.fn().mockResolvedValue(MANIFEST),
    ...overrides,
  });
}

async function connected(id: string, deps: SessionServerDeps) {
  const server = createSessionServer(id, deps);
  await server.connect(makeMockTransport());
  return server;
}

describe("sessionServer tool names for a client that refuses dots (#18461)", () => {
  let uninstallReach: () => void = () => {};

  afterEach(() => {
    uninstallReach();
    uninstallReach = () => {};
    vi.restoreAllMocks();
  });

  it("lists every tool under a name agy accepts", async () => {
    const server = await connected("agy-list", underscoreDeps());

    const names = (await listTools(server)).tools.map((tool) => tool.name);

    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(agyName(name)).toMatch(AGY_TOOL_NAME);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("worktree_list");
    expect(names).not.toContain("worktree.list");
  });

  it("dispatches a listed name as its canonical id", async () => {
    const deps = underscoreDeps();
    const server = await connected("agy-call", deps);
    await listTools(server);

    await callTool(server, { name: "worktree_list", arguments: {} });

    expect(deps.dispatchAction).toHaveBeenCalledWith("worktree.list", expect.any(Object), false);
    expect(deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ toolId: "worktree.list" })
    );
  });

  it("resolves a name called before any listing", async () => {
    const deps = underscoreDeps();
    const server = await connected("agy-cold", deps);

    await callTool(server, { name: "worktree_list", arguments: {} });

    expect(deps.dispatchAction).toHaveBeenCalledWith("worktree.list", expect.any(Object), false);
  });

  it("still takes a canonical dotted id", async () => {
    const deps = underscoreDeps();
    const server = await connected("agy-dotted", deps);
    await listTools(server);

    await callTool(server, { name: "worktree.list", arguments: {} });

    expect(deps.dispatchAction).toHaveBeenCalledWith("worktree.list", expect.any(Object), false);
  });

  /** A project Assistant's session, reaching the plugin actions `reach` names (#16751). */
  function assistantDeps(
    reach: Set<string>,
    requestManifest: SessionServerDeps["requestManifest"]
  ) {
    uninstallReach = setPluginAssistantReachSource({
      has: (id) => reach.has(id),
      ids: () => [...reach],
    });
    const deps = underscoreDeps({ requestManifest });
    deps.sessionStore.sessionOriginMap.set(ASSISTANT_SESSION, "help");
    return deps;
  }

  it("lists a project plugin action past agy's budget under a short name that reaches it", async () => {
    const reach = new Set([PROJECT_PLUGIN_ACTION]);
    const deps = assistantDeps(
      reach,
      vi.fn().mockResolvedValue([...MANIFEST, makeManifestEntry(PROJECT_PLUGIN_ACTION)])
    );
    const server = await connected(ASSISTANT_SESSION, deps);

    const names = (await listTools(server)).tools.map((tool) => tool.name);
    for (const name of names) expect(agyName(name)).toMatch(AGY_TOOL_NAME);
    const short = names.find((name) => name.includes("acme_ledger_stages_run"));
    expect(short).toBeDefined();

    await callTool(server, { name: short!, arguments: {} });
    expect(deps.dispatchAction).toHaveBeenCalledWith(
      PROJECT_PLUGIN_ACTION,
      expect.any(Object),
      expect.anything()
    );
  });

  it("keeps naming the tool it listed when the surface changes under it", async () => {
    const reach = new Set(["acme.ops.stage.run", "acme.ops.stage_run"]);
    const requestManifest = vi
      .fn()
      .mockResolvedValueOnce([makeManifestEntry("acme.ops.stage.run")])
      .mockResolvedValue([makeManifestEntry("acme.ops.stage_run")]);
    const deps = assistantDeps(reach, requestManifest);
    const server = await connected(ASSISTANT_SESSION, deps);
    const first = (await listTools(server)).tools.map((tool) => tool.name);
    const second = (await listTools(server)).tools.map((tool) => tool.name);

    expect(first).toEqual(["acme_ops_stage_run"]);
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe("acme_ops_stage_run");

    // A client still holding the first listing never reaches the newcomer.
    await callTool(server, { name: "acme_ops_stage_run", arguments: {} });
    expect(deps.dispatchAction).not.toHaveBeenCalledWith(
      "acme.ops.stage_run",
      expect.anything(),
      expect.anything()
    );
  });

  it("reports the surface under the names it lists", async () => {
    const server = await connected("agy-surface", underscoreDeps());
    const listed = (await listTools(server)).tools.map((tool) => tool.name);

    const result = await callTool(server, { name: "mcp_surface", arguments: {} });

    expect(result.isError).not.toBe(true);
    const reported = (result.structuredContent as { tools: Array<{ id: string }> }).tools.map(
      (tool) => tool.id
    );
    expect(new Set(reported)).toEqual(new Set(listed));
  });

  it("leaves a session that did not ask on the dotted ids", async () => {
    const deps = fakeDeps({
      sessionStore: fakeSessionStore("full"),
      requestManifest: vi.fn().mockResolvedValue(MANIFEST),
    });
    const server = await connected("default-names", deps);

    const names = (await listTools(server)).tools.map((tool) => tool.name);
    expect(names).toContain("worktree.list");
    expect(names).not.toContain("worktree_list");

    await callTool(server, { name: "worktree_list", arguments: {} });
    expect(deps.dispatchAction).not.toHaveBeenCalledWith(
      "worktree.list",
      expect.anything(),
      expect.anything()
    );
  });
});
