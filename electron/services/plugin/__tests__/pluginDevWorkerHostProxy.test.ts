/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

vi.mock("../../../utils/logger.js", () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { PluginDevWorkerHostProxy } from "../pluginDevWorkerHostProxy.js";
import { PluginDevWorkerMainBridge } from "../PluginDevWorkerMainBridge.js";
import { parseWorkerToHostMessage } from "../../../schemas/pluginDevWorker.js";
import { pushListenerObservers } from "../pluginInternalApprovers.js";
import {
  PLUGIN_INVOKE_MAX_RESULT_BYTES,
  PLUGIN_PUSH_MAX_PAYLOAD_BYTES,
} from "../../../../shared/config/pluginBudgets.js";
import {
  PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS,
  PLUGIN_HOST_CALL_TIMEOUT_MS,
} from "../../../../shared/types/plugin.js";

const flush = () => new Promise((r) => setImmediate(r));

const GLOBAL_IDENTITY = {
  instanceId: "acme.demo",
  manifestId: "acme.demo",
  origin: "global" as const,
  projectId: null,
  projectRoot: null,
};

type Proxy = PluginDevWorkerHostProxy;

function makeProxy() {
  const sent: any[] = [];
  const post = vi.fn((msg: any) => {
    sent.push(msg);
  });
  const proxy = new PluginDevWorkerHostProxy("acme.demo", post, GLOBAL_IDENTITY);
  return { proxy, post, sent };
}

describe("PluginDevWorkerHostProxy context providers (#13795)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("notifies main of the descriptor and answers search and resolve in the worker", async () => {
    const { proxy, sent } = makeProxy();
    const impl = {
      search: vi.fn(async (query: string) => [{ id: "1", label: query }]),
      resolve: vi.fn(async (id: string) => ({ text: `card ${id}` })),
    };
    await proxy.host.registerContextProvider({ id: "cards" }, impl);
    expect(sent.find((m) => m.type === "host-notify")).toMatchObject({
      method: "registerContextProvider",
      registrationKey: "contextProvider:cards",
      params: { descriptor: { id: "cards" } },
    });

    proxy.handleMessage({
      type: "invoke",
      requestId: "s1",
      kind: "context-provider-method",
      providerId: "cards",
      method: "search",
      args: ["fix"],
    } as any);
    proxy.handleMessage({
      type: "invoke",
      requestId: "r1",
      kind: "context-provider-method",
      providerId: "cards",
      method: "resolve",
      args: ["7"],
    } as any);
    await flush();

    expect(impl.search).toHaveBeenCalledWith("fix", { signal: expect.any(AbortSignal) });
    expect(sent.find((m) => m.requestId === "s1")).toMatchObject({
      ok: true,
      result: [{ id: "1", label: "fix" }],
    });
    expect(sent.find((m) => m.requestId === "r1")).toMatchObject({
      ok: true,
      result: { text: "card 7" },
    });
  });

  it("aborts the provider's signal on invoke-cancel and posts nothing after", async () => {
    const { proxy, sent } = makeProxy();
    let seen: AbortSignal | undefined;
    let finish: (value: unknown) => void = () => {};
    await proxy.host.registerContextProvider(
      { id: "cards" },
      {
        search: vi.fn(),
        resolve: vi.fn((_id: string, { signal }: { signal: AbortSignal }) => {
          seen = signal;
          return new Promise<any>((resolve) => (finish = resolve));
        }),
      }
    );
    proxy.handleMessage({
      type: "invoke",
      requestId: "r2",
      kind: "context-provider-method",
      providerId: "cards",
      method: "resolve",
      args: ["7"],
    } as any);
    await flush();
    proxy.handleMessage({ type: "invoke-cancel", requestId: "r2" } as any);
    expect(seen?.aborted).toBe(true);
    finish({ text: "late" });
    await flush();
    expect(sent.some((m) => m.type === "invoke-result" && m.requestId === "r2")).toBe(false);
  });

  it("rejects an impl without both methods, and a stale disposer unbinds nothing", async () => {
    const { proxy, sent } = makeProxy();
    await expect(
      proxy.host.registerContextProvider({ id: "cards" }, { search: vi.fn() } as any)
    ).rejects.toThrow(/search\(\) and resolve\(\)/);

    const first = { search: vi.fn(async () => []), resolve: vi.fn(async () => null) };
    const second = { search: vi.fn(async () => []), resolve: vi.fn(async () => null) };
    const disposeFirst = await proxy.host.registerContextProvider({ id: "cards" }, first);
    await proxy.host.registerContextProvider({ id: "cards" }, second);
    disposeFirst();
    expect(
      sent.some((m) => m.type === "host-notify" && m.method === "unregisterContextProvider")
    ).toBe(false);
  });
});

describe("PluginDevWorkerHostProxy worktree delete notes providers (#13805)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("registers with main and answers an invoke from the impl kept in the worker", async () => {
    const { proxy, sent } = makeProxy();
    const impl = { provideNotes: vi.fn(async () => [{ severity: "info" as const, text: "hi" }]) };
    await proxy.host.registerWorktreeDeleteNotesProvider({ id: "notes" }, impl);
    expect(sent.find((m) => m.type === "host-notify")).toMatchObject({
      method: "registerWorktreeDeleteNotesProvider",
      registrationKey: "worktreeDeleteNotesProvider:notes",
      params: { descriptor: { id: "notes" } },
    });

    proxy.handleMessage({
      type: "invoke",
      requestId: "n1",
      kind: "worktree-delete-notes",
      providerId: "notes",
      worktree: { id: "/repo/wt" },
    } as any);
    await flush();
    expect(impl.provideNotes).toHaveBeenCalledWith({ id: "/repo/wt" });
    expect(sent.find((m) => m.type === "invoke-result" && m.requestId === "n1")).toMatchObject({
      ok: true,
      result: [{ severity: "info", text: "hi" }],
    });
  });

  it("a replaced binding's disposer neither drops its successor nor tells main to", async () => {
    const { proxy, sent } = makeProxy();
    const first = { provideNotes: vi.fn(async () => []) };
    const second = { provideNotes: vi.fn(async () => []) };
    const disposeFirst = await proxy.host.registerWorktreeDeleteNotesProvider(
      { id: "notes" },
      first
    );
    const disposeSecond = await proxy.host.registerWorktreeDeleteNotesProvider(
      { id: "notes" },
      second
    );
    disposeFirst();
    expect(
      sent.some(
        (m) => m.type === "host-notify" && m.method === "unregisterWorktreeDeleteNotesProvider"
      )
    ).toBe(false);

    proxy.handleMessage({
      type: "invoke",
      requestId: "n2",
      kind: "worktree-delete-notes",
      providerId: "notes",
      worktree: { id: "/repo/wt" },
    } as any);
    await flush();
    expect(second.provideNotes).toHaveBeenCalled();

    disposeSecond();
    expect(
      sent.find(
        (m) => m.type === "host-notify" && m.method === "unregisterWorktreeDeleteNotesProvider"
      )
    ).toMatchObject({ params: { providerId: "notes" } });
  });

  it("refuses an answer that breaks the note rules before it crosses the port", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerWorktreeDeleteNotesProvider(
      { id: "notes" },
      { provideNotes: async () => [{ severity: "info" as const, text: "x".repeat(100_000) }] }
    );
    proxy.handleMessage({
      type: "invoke",
      requestId: "n3",
      kind: "worktree-delete-notes",
      providerId: "notes",
      worktree: { id: "/repo/wt" },
    } as any);
    await flush();
    const result = sent.find((m) => m.type === "invoke-result" && m.requestId === "n3");
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/at most 200 characters/);
  });

  it("keeps a second registration of the same impl when the first's disposer runs", async () => {
    const { proxy, sent } = makeProxy();
    const impl = { provideNotes: vi.fn(async () => []) };
    const disposeFirst = await proxy.host.registerWorktreeDeleteNotesProvider(
      { id: "notes" },
      impl
    );
    await proxy.host.registerWorktreeDeleteNotesProvider({ id: "notes" }, impl);
    disposeFirst();
    expect(
      sent.some(
        (m) => m.type === "host-notify" && m.method === "unregisterWorktreeDeleteNotesProvider"
      )
    ).toBe(false);
  });

  it("accepts the register and unregister notifications on the worker port", () => {
    for (const method of [
      "registerWorktreeDeleteNotesProvider",
      "unregisterWorktreeDeleteNotesProvider",
    ]) {
      expect(parseWorkerToHostMessage({ type: "host-notify", method, params: {} }).ok).toBe(true);
    }
  });
});

describe("PluginDevWorkerHostProxy file decoration providers", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("notifies main on registerFileDecorationProvider and keeps the impl in the worker", async () => {
    const { proxy, sent } = makeProxy();
    const impl = { provideDecorations: vi.fn(async () => ({})) };
    const dispose = await proxy.host.registerFileDecorationProvider(
      { id: "deco", scopes: ["pr"] },
      impl
    );

    const notify = sent.find((m) => m.type === "host-notify");
    expect(notify).toMatchObject({
      method: "registerFileDecorationProvider",
      registrationKey: "fileDecorationProvider:deco",
      params: { descriptor: { id: "deco", scopes: ["pr"] } },
    });
    expect(typeof dispose).toBe("function");
  });

  it("round-trips a provideDecorations invocation back to the stored impl", async () => {
    const { proxy, sent } = makeProxy();
    const impl = {
      provideDecorations: vi.fn(async (scope: string, paths: string[]) => ({
        [paths[0]]: { badge: scope },
      })),
    };
    proxy.host.registerFileDecorationProvider({ id: "deco" }, impl);

    proxy.handleMessage({
      type: "invoke",
      requestId: "i1",
      kind: "file-decoration-method",
      providerId: "deco",
      method: "provideDecorations",
      args: ["pr", ["a.ts"]],
    } as any);
    await flush();

    expect(impl.provideDecorations).toHaveBeenCalledWith("pr", ["a.ts"]);
    const result = sent.find((m) => m.type === "invoke-result" && m.requestId === "i1");
    expect(result).toMatchObject({ ok: true, result: { "a.ts": { badge: "pr" } } });
  });

  it("replies with an error when invoking an unregistered provider", async () => {
    const { proxy, sent } = makeProxy();
    proxy.handleMessage({
      type: "invoke",
      requestId: "i2",
      kind: "file-decoration-method",
      providerId: "missing",
      method: "provideDecorations",
      args: ["pr", []],
    } as any);
    await flush();
    const result = sent.find((m) => m.type === "invoke-result" && m.requestId === "i2");
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/No file decoration provider/);
  });

  it("notifies unregister and drops the impl on dispose", async () => {
    const { proxy, sent } = makeProxy();
    const impl = { provideDecorations: vi.fn(async () => ({})) };
    const dispose = await proxy.host.registerFileDecorationProvider({ id: "deco" }, impl);
    dispose();

    const unregister = sent.find(
      (m) => m.type === "host-notify" && m.method === "unregisterFileDecorationProvider"
    );
    expect(unregister).toMatchObject({ params: { providerId: "deco" } });

    // After disposal, an invoke for that provider errors (impl was dropped).
    proxy.handleMessage({
      type: "invoke",
      requestId: "i3",
      kind: "file-decoration-method",
      providerId: "deco",
      method: "provideDecorations",
      args: ["pr", []],
    } as any);
    await flush();
    const result = sent.find((m) => m.type === "invoke-result" && m.requestId === "i3");
    expect(result).toMatchObject({ ok: false });
  });

  it("a stale disposer does not drop a re-registered impl on the same id", async () => {
    const { proxy, sent } = makeProxy();
    const implA = { provideDecorations: vi.fn(async () => ({ a: { badge: "A" } })) };
    const implB = { provideDecorations: vi.fn(async () => ({ b: { badge: "B" } })) };
    const disposeA = await proxy.host.registerFileDecorationProvider({ id: "deco" }, implA);
    await proxy.host.registerFileDecorationProvider({ id: "deco" }, implB); // overwrites A
    disposeA(); // stale — must NOT remove B

    proxy.handleMessage({
      type: "invoke",
      requestId: "i9",
      kind: "file-decoration-method",
      providerId: "deco",
      method: "provideDecorations",
      args: ["pr", ["x"]],
    } as any);
    await flush();
    expect(implB.provideDecorations).toHaveBeenCalled();
    const result = sent.find((m) => m.type === "invoke-result" && m.requestId === "i9");
    expect(result).toMatchObject({ ok: true, result: { b: { badge: "B" } } });
  });

  it("rejects an impl missing provideDecorations", () => {
    const { proxy } = makeProxy();
    expect(() => proxy.host.registerFileDecorationProvider({ id: "deco" }, {} as any)).toThrow(
      /provideDecorations/
    );
  });

  it("warns but does not register forge providers (synchronous-contract limitation)", async () => {
    const { proxy, sent } = makeProxy();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dispose = await proxy.host.registerForgeProvider({ id: "gh" } as any, {} as any);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("is not supported"));
    expect(sent.find((m) => m.type === "host-notify")).toBeUndefined();
    expect(typeof dispose).toBe("function");
    expect(dispose()).toBeUndefined();
  });
});

/** Reply to the most recent pending `host-call` of `method` with a success result. */
function resolveCall(proxy: any, sent: any[], method: string, result: unknown): void {
  const call = [...sent].reverse().find((m) => m.type === "host-call" && m.method === method);
  proxy.handleMessage({ type: "host-result", requestId: call.requestId, ok: true, result });
}

describe("PluginDevWorkerHostProxy dispatch target (#13119)", () => {
  it("relays the options argument to main, and leaves it off when absent", async () => {
    const { proxy, sent } = makeProxy();

    const targeted = proxy.host.dispatch("agent.launch", { a: 1 }, { projectId: "p-b" });
    expect([...sent].reverse().find((m) => m.method === "dispatch").params).toEqual({
      actionId: "agent.launch",
      args: { a: 1 },
      options: { projectId: "p-b" },
    });
    resolveCall(proxy, sent, "dispatch", { ok: true, result: "done" });
    await expect(targeted).resolves.toEqual({ ok: true, result: "done" });

    const ambient = proxy.host.dispatch("terminal.focus");
    const params = [...sent].reverse().find((m) => m.method === "dispatch").params;
    expect(params).toEqual({ actionId: "terminal.focus", args: undefined });
    expect("options" in params).toBe(false);
    resolveCall(proxy, sent, "dispatch", { ok: true, result: null });
    await ambient;
  });
});

describe("PluginDevWorkerHostProxy getWorktreesResult (#12174)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays the call and resolves with the union unchanged", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.getWorktreesResult();
    expect(
      sent.find((m) => m.type === "host-call" && m.method === "getWorktreesResult")
    ).toBeDefined();
    const envelope = { status: "ok", projectId: "project-1", worktrees: [] };
    resolveCall(proxy, sent, "getWorktreesResult", envelope);
    await expect(promise).resolves.toEqual(envelope);
  });

  it("resolves to plugin-unloaded for a call made after disposal", async () => {
    // The other callWithGrace branch: nothing is in flight, so the grace value
    // is returned without anything crossing the port.
    const { proxy, sent } = makeProxy();
    proxy.dispose();
    await expect(proxy.host.getWorktreesResult()).resolves.toEqual({
      status: "unavailable",
      reason: "plugin-unloaded",
    });
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });

  it("resolves an in-flight call to plugin-unloaded when the proxy is disposed", async () => {
    // The real host degrades rather than throwing once the plugin unloads, so a
    // dev-hosted plugin must observe the same contract.
    const { proxy } = makeProxy();
    const promise = proxy.host.getWorktreesResult();
    proxy.dispose();
    await expect(promise).resolves.toEqual({
      status: "unavailable",
      reason: "plugin-unloaded",
    });
  });
});

describe("PluginDevWorkerHostProxy agent handoff", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays agents.list and resolves with the panes", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.list();
    expect(sent.find((m) => m.type === "host-call" && m.method === "agents.list")).toBeDefined();
    const panes = [{ terminalId: "t-1", canDraft: true }];
    resolveCall(proxy, sent, "agents.list", panes);
    await expect(promise).resolves.toEqual(panes);
  });

  it("rebuilds and re-freezes each pane's placement after the clone, keeping main's quote", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.list();
    resolveCall(proxy, sent, "agents.list", [
      {
        terminalId: "t-1",
        canDraft: true,
        band: "needs-you",
        canopy: { readAt: 3, ask: "approval", quote: "Run it?", seen: false },
      },
      { terminalId: "t-2", canDraft: true, band: "urgent", canopy: { readAt: 3 } },
    ]);
    const [placed, malformed] = await promise;
    expect(placed).toEqual({
      terminalId: "t-1",
      canDraft: true,
      band: "needs-you",
      canopy: { readAt: 3, ask: "approval", quote: "Run it?" },
    });
    expect(Object.isFrozen(placed!.canopy)).toBe(true);
    expect(malformed).toEqual({ terminalId: "t-2", canDraft: true });
  });

  it("relays sendToAgent with its text and options, and resolves with the result", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.sendToAgent("Card body", { title: "Fix login", worktreeId: "wt-1" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "sendToAgent");
    expect(call).toMatchObject({
      params: { text: "Card body", options: { title: "Fix login", worktreeId: "wt-1" } },
    });
    resolveCall(proxy, sent, "sendToAgent", { status: "drafted", terminalId: "t-1" });
    await expect(promise).resolves.toEqual({ status: "drafted", terminalId: "t-1" });
  });

  it("relays agents.listAll and re-freezes the allowlisted snapshot after the clone", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.listAll();
    expect(sent.find((m) => m.type === "host-call" && m.method === "agents.listAll")).toBeDefined();
    resolveCall(proxy, sent, "agents.listAll", {
      agents: [
        {
          workspaceId: "p1",
          workspaceKind: "project",
          terminalId: "t-1",
          observedState: "working",
          cwd: "/leaked",
          band: "needs-you",
          canopy: { readAt: 4, ask: "approval", quote: "Run it?", seen: false },
        },
      ],
      degraded: false,
      lastSuccessfulAt: 5,
    });
    const result = await promise;
    expect(result).toEqual({
      agents: [
        {
          workspaceId: "p1",
          workspaceKind: "project",
          terminalId: "t-1",
          observedState: "working",
          // Main decided the quote before the clone; the worker keeps what it sent.
          band: "needs-you",
          canopy: { readAt: 4, ask: "approval", quote: "Run it?" },
        },
      ],
      degraded: false,
      lastSuccessfulAt: 5,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.agents[0])).toBe(true);
    expect(Object.isFrozen(result.agents[0]!.canopy)).toBe(true);
  });

  it.each([
    ["agents.interrupt", (p: Proxy) => p.host.agents.interrupt("t-1"), { terminalId: "t-1" }],
    [
      "agents.sendKeys",
      (p: Proxy) => p.host.agents.sendKeys("t-1", { keys: ["Enter"] }),
      { terminalId: "t-1", input: { keys: ["Enter"] } },
    ],
    [
      "agents.submit",
      (p: Proxy) => p.host.agents.submit("t-1", "continue"),
      { terminalId: "t-1", text: "continue" },
    ],
    // A Remote Host's agent (#16767).
    [
      "agents.interrupt",
      (p: Proxy) => p.host.agents.interrupt("t-1", { hostId: "studio" }),
      { terminalId: "t-1", options: { hostId: "studio" } },
    ],
    [
      "agents.sendKeys",
      (p: Proxy) => p.host.agents.sendKeys("t-1", { keys: ["Enter"] }, { hostId: "studio" }),
      { terminalId: "t-1", input: { keys: ["Enter"] }, options: { hostId: "studio" } },
    ],
    [
      "agents.submit",
      (p: Proxy) => p.host.agents.submit("t-1", "continue", { hostId: "studio" }),
      { terminalId: "t-1", text: "continue", options: { hostId: "studio" } },
    ],
  ] as const)("relays %s to main and resolves its answer", async (method, invoke, params) => {
    const { proxy, sent } = makeProxy();
    const promise = invoke(proxy);
    expect(sent.find((m) => m.type === "host-call" && m.method === method)).toMatchObject({
      params,
    });
    resolveCall(proxy, sent, method, { status: "sent" });
    await expect(promise).resolves.toEqual({ status: "sent" });
  });

  it("relays remoteHosts.list, and answers [] once disposed (#16767)", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.remoteHosts.list();
    expect(
      sent.find((m) => m.type === "host-call" && m.method === "remoteHosts.list")
    ).toBeDefined();
    const hosts = [{ hostId: "studio", name: "Studio", connection: "connected", projects: null }];
    resolveCall(proxy, sent, "remoteHosts.list", hosts);
    await expect(promise).resolves.toEqual(hosts);

    proxy.dispose();
    await expect(proxy.host.remoteHosts.list()).resolves.toEqual([]);
  });

  it("never reports an input call cut off by disposal as unavailable (#14018)", async () => {
    const { proxy } = makeProxy();
    const submit = proxy.host.agents.submit("t-1", "continue");
    proxy.dispose();
    // Main may already have written, so the call fails rather than claiming nothing was.
    await expect(submit).rejects.toThrow();
  });

  it("answers an input call made after disposal as unavailable, sending nothing", async () => {
    const { proxy, sent } = makeProxy();
    proxy.dispose();
    await expect(proxy.host.agents.interrupt("t-1")).resolves.toEqual({ status: "unavailable" });
    expect(sent.some((m) => m.type === "host-call" && m.method === "agents.interrupt")).toBe(false);
  });

  it("relays agents.snapshot and rebuilds the frozen answer after the clone", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.snapshot!();
    expect(
      sent.find((m) => m.type === "host-call" && m.method === "agents.snapshot")
    ).toBeDefined();
    resolveCall(proxy, sent, "agents.snapshot", {
      coverage: "complete",
      agents: [
        {
          terminalId: "t-1",
          agentId: "claude",
          observedState: "working",
          launchedByThisPlugin: true,
          cwd: "/leaked",
        },
      ],
    });
    const result = await promise;
    expect(result).toEqual({
      coverage: "complete",
      agents: [
        {
          terminalId: "t-1",
          agentId: "claude",
          observedState: "working",
          launchedByThisPlugin: true,
        },
      ],
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.agents[0])).toBe(true);
  });

  it("keeps a partial answer partial, frozen all the way down", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.snapshot!();
    resolveCall(proxy, sent, "agents.snapshot", {
      coverage: "partial",
      agents: [{ terminalId: "t-1", launchedByThisPlugin: false }],
    });
    const result = await promise;
    expect(result).toEqual({
      coverage: "partial",
      agents: [{ terminalId: "t-1", launchedByThisPlugin: false }],
    });
    expect(Object.isFrozen(result.agents)).toBe(true);
  });

  it.each([
    ["no terminal id", { agentId: "claude", launchedByThisPlugin: false }],
    ["no launch flag", { terminalId: "t-2" }],
    [
      "a state that isn't one",
      { terminalId: "t-2", observedState: "bogus", launchedByThisPlugin: false },
    ],
    [
      "a worktree that isn't an id",
      { terminalId: "t-2", worktreeId: 7, launchedByThisPlugin: false },
    ],
    ["not a row at all", null],
  ])("never passes a row with %s off as a complete project", async (_name, bad) => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.snapshot!();
    resolveCall(proxy, sent, "agents.snapshot", {
      coverage: "complete",
      agents: [{ terminalId: "t-1", launchedByThisPlugin: true }, bad],
    });
    await expect(promise).resolves.toEqual({
      coverage: "partial",
      agents: [{ terminalId: "t-1", launchedByThisPlugin: true }],
    });
  });

  it.each([
    ["no list", { coverage: "complete" }],
    ["a list that isn't one", { coverage: "complete", agents: {} }],
    ["an unknown coverage", { coverage: "total", agents: [] }],
  ])("reads an answer with %s as unavailable", async (_name, reply) => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.agents.snapshot!();
    resolveCall(proxy, sent, "agents.snapshot", reply);
    await expect(promise).resolves.toEqual({ coverage: "unavailable", agents: [] });
  });

  it("answers a project snapshot asked for after disposal as unavailable, sending nothing", async () => {
    const { proxy, sent } = makeProxy();
    proxy.dispose();
    await expect(proxy.host.agents.snapshot!()).resolves.toEqual({
      coverage: "unavailable",
      agents: [],
    });
    expect(sent.some((m) => m.type === "host-call" && m.method === "agents.snapshot")).toBe(false);
  });

  it("answers an unavailable project snapshot when disposed mid-call", async () => {
    const { proxy } = makeProxy();
    const snapshot = proxy.host.agents.snapshot!();
    proxy.dispose();
    await expect(snapshot).resolves.toEqual({ coverage: "unavailable", agents: [] });
  });

  it("answers an unavailable app-wide list when disposed mid-call", async () => {
    const { proxy } = makeProxy();
    const listAll = proxy.host.agents.listAll();
    proxy.dispose();
    await expect(listAll).resolves.toEqual({ agents: [], degraded: true, lastSuccessfulAt: null });
  });

  it("subscribes all-agents with its debounce and delivers frozen snapshots", async () => {
    const { proxy, sent } = makeProxy();
    const callback = vi.fn();
    await proxy.host.onDidChangeAllAgents(callback, { debounceMs: 0 });
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "all-agents");
    expect(sub).toMatchObject({ debounceMs: 0 });

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        agents: [
          {
            workspaceId: "p1",
            terminalId: "t-1",
            band: "needs-you",
            canopy: { readAt: 2, ask: "question", quote: "Which?", extra: 1 },
          },
          { workspaceId: "p1", terminalId: "t-2", band: "quiet", canopy: { readAt: 4, extra: 1 } },
        ],
        degraded: true,
        lastSuccessfulAt: null,
      },
    });

    expect(callback).toHaveBeenCalledTimes(1);
    const snapshot = callback.mock.calls[0][0];
    expect(snapshot.agents[0]).toEqual({
      workspaceId: "p1",
      workspaceKind: "project",
      terminalId: "t-1",
      band: "needs-you",
      canopy: { readAt: 2, ask: "question", quote: "Which?" },
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.agents[0])).toBe(true);
    expect(Object.isFrozen(snapshot.agents[0].canopy)).toBe(true);
    expect(snapshot.agents[1]).toEqual({
      workspaceId: "p1",
      workspaceKind: "project",
      terminalId: "t-2",
      band: "quiet",
      canopy: { readAt: 4 },
    });
  });

  it("subscribes focused-panel and rebuilds each focus to the allowlist, frozen", async () => {
    const { proxy, sent } = makeProxy();
    const callback = vi.fn();
    await proxy.host.onDidChangeFocusedPanel(callback, { debounceMs: 0 });
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "focused-panel");
    expect(sub).toMatchObject({ debounceMs: 0 });

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        focus: { kind: "terminal", agent: true, worktreeId: "wt-1", extra: "x" },
        observation: { initial: false, observedAt: 1_700_000_000_040, extra: "x" },
      },
    });
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        focus: { kind: "diff", agent: false, worktreeId: null },
        observation: { initial: false, observedAt: 12.5 },
      },
    });

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        focus: { kind: null, agent: false, worktreeId: null },
        observation: { initial: true, observedAt: null },
      },
    });
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        focus: { kind: "file", agent: false, worktreeId: null },
        observation: { initial: "false", observedAt: 40 },
      },
    });

    const [focus, observation] = callback.mock.calls[0];
    expect(focus).toStrictEqual({ kind: "terminal", agent: true, worktreeId: "wt-1" });
    expect(Object.isFrozen(focus)).toBe(true);
    // The host's time survives the port, however late the worker drains it.
    expect(observation).toStrictEqual({ initial: false, observedAt: 1_700_000_000_040 });
    expect(Object.isFrozen(observation)).toBe(true);
    // A time that isn't whole milliseconds is not the host's: order unknown.
    expect(callback.mock.calls[1][1]).toStrictEqual({ initial: false, observedAt: null });
    expect(callback.mock.calls[2][1]).toStrictEqual({ initial: true, observedAt: null });
    // An unreadable observation claims nothing, its time included.
    expect(callback.mock.calls[3][1]).toStrictEqual({ initial: true, observedAt: null });
  });

  it("subscribes project-presence, rebuilds each change frozen and drops a malformed one", async () => {
    const { proxy, sent } = makeProxy();
    const callback = vi.fn();
    await proxy.host.onDidChangeProjectPresence(callback);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "project-presence");
    expect(sub).toBeDefined();
    expect(sub.debounceMs).toBeUndefined();

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { projectId: "p1", state: "foreground", extra: "x" },
    });
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { projectId: "p1", state: "minimised" },
    });

    expect(callback).toHaveBeenCalledTimes(1);
    const presence = callback.mock.calls[0][0];
    expect(presence).toStrictEqual({ projectId: "p1", state: "foreground" });
    expect(Object.isFrozen(presence)).toBe(true);
  });

  it("catches an async presence callback's rejection rather than leaving it unhandled", async () => {
    const { proxy, sent } = makeProxy();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await proxy.host.onDidChangeProjectPresence(async () => {
      throw new Error("async boom");
    });
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "project-presence");
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { projectId: "p1", state: "background" },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("subscription callback threw"),
      expect.any(Error)
    );
    error.mockRestore();
  });

  it("relays terminals.readScreen and resolves with the screen", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.terminals.readScreen("t-1", { lines: 5 });
    const call = sent.find((m) => m.type === "host-call" && m.method === "terminals.readScreen");
    expect(call).toMatchObject({ params: { terminalId: "t-1", options: { lines: 5 } } });
    resolveCall(proxy, sent, "terminals.readScreen", { status: "exited" });
    await expect(promise).resolves.toEqual({ status: "exited" });
  });

  it("answers unavailable for a screen read when the proxy is disposed mid-call", async () => {
    const { proxy } = makeProxy();
    const read = proxy.host.terminals.readScreen("t-1");
    proxy.dispose();
    await expect(read).resolves.toEqual({ status: "unavailable" });
  });

  it("answers the host's own unload values when the proxy is disposed mid-call", async () => {
    const { proxy } = makeProxy();
    const list = proxy.host.agents.list();
    const send = proxy.host.sendToAgent("x");
    proxy.dispose();
    await expect(list).resolves.toEqual([]);
    await expect(send).resolves.toEqual({ status: "cancelled" });
  });
});

describe("PluginDevWorkerHostProxy host.actions (#10561)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays list() as an actions.list host-call and resolves with the entries", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.actions.list();
    const call = sent.find((m) => m.type === "host-call" && m.method === "actions.list");
    expect(call).toBeDefined();
    const entries = [{ id: "terminal.new", danger: "safe", requiresArgs: false }];
    resolveCall(proxy, sent, "actions.list", entries);
    await expect(promise).resolves.toEqual(entries);
  });

  it("relays get(id) as an actions.get host-call carrying the action id", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.actions.get("terminal.new");
    const call = sent.find((m) => m.type === "host-call" && m.method === "actions.get");
    expect(call).toMatchObject({ params: { actionId: "terminal.new" } });
    const entry = { id: "terminal.new", danger: "safe", requiresArgs: false };
    resolveCall(proxy, sent, "actions.get", entry);
    await expect(promise).resolves.toEqual(entry);
  });

  it("canDispatch derives the verdict from a single actions.get round-trip", async () => {
    const { proxy, sent } = makeProxy();

    const okPromise = proxy.host.actions.canDispatch("worktree.createWithRecipe");
    // Only actions.get is relayed — there is no dedicated canDispatch host-call.
    expect(sent.some((m) => m.type === "host-call" && m.method === "actions.get")).toBe(true);
    expect(sent.some((m) => m.method === "actions.canDispatch")).toBe(false);
    resolveCall(proxy, sent, "actions.get", { id: "worktree.createWithRecipe", danger: "safe" });
    await expect(okPromise).resolves.toBe("ok");

    const confirmPromise = proxy.host.actions.canDispatch("recipe.run");
    resolveCall(proxy, sent, "actions.get", { id: "recipe.run", danger: "confirm" });
    await expect(confirmPromise).resolves.toBe("confirm");

    const restrictedPromise = proxy.host.actions.canDispatch("nope");
    resolveCall(proxy, sent, "actions.get", null);
    await expect(restrictedPromise).resolves.toBe("restricted");
  });

  it("resolves the empty/absent fallback on dispose instead of rejecting", async () => {
    const { proxy } = makeProxy();
    const listPromise = proxy.host.actions.list();
    const getPromise = proxy.host.actions.get("terminal.new");
    const canPromise = proxy.host.actions.canDispatch("terminal.new");
    proxy.dispose();
    await expect(listPromise).resolves.toEqual([]);
    await expect(getPromise).resolves.toBeNull();
    await expect(canPromise).resolves.toBe("restricted");
  });

  it("canDispatch honors the never-throws contract on a host error result", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.actions.canDispatch("terminal.new");
    const call = sent.find((m) => m.type === "host-call" && m.method === "actions.get");
    // Underlying get() host-call fails — canDispatch must degrade to "restricted",
    // never reject.
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "boom",
    });
    await expect(promise).resolves.toBe("restricted");
  });
});

describe("PluginDevWorkerHostProxy host.db", () => {
  it("rejects malformed schema options before asking main to resolve (and prompt)", async () => {
    const { proxy, sent } = makeProxy();
    await expect(
      proxy.host.db.open("ledger", { migrations: [42] } as unknown as { migrations: string[] })
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      proxy.host.db.open("ledger", { migrations: ["ATTACH 'x.db' AS x"] })
    ).rejects.toMatchObject({ code: "DB_STATEMENT_NOT_ALLOWED" });
    expect(sent.some((m) => m.type === "host-call" && m.method === "db.resolve")).toBe(false);
  });

  it("resolves the location in main and opens the file in the worker", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "proxy-db-"));
    try {
      const { proxy, sent } = makeProxy();
      const opening = proxy.host.db.open("ledger", { migrations: ["CREATE TABLE t (x)"] });
      const call = sent.find((m) => m.type === "host-call" && m.method === "db.resolve");
      expect(call.params).toEqual({ id: "ledger" });
      resolveCall(proxy, sent, "db.resolve", {
        id: "ledger",
        location: "local",
        path: join(dir, "ledger.db"),
        projectRelativePath: null,
        journalMode: "delete",
      });
      const db = await opening;
      await db.run("INSERT INTO t VALUES (1)");
      expect(await db.query("SELECT x FROM t")).toEqual([{ x: 1 }]);
      // A reload disposes the proxy; the connection must not outlive it.
      proxy.dispose();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(db.query("SELECT 1")).rejects.toMatchObject({ code: "DB_CLOSED" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PluginDevWorkerHostProxy host.db write authority", () => {
  it("asks main before each write a call makes to a project database, never for background work", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "proxy-db-lease-"));
    try {
      const { proxy, sent } = makeProxy();
      const opening = proxy.host.db.open("ledger", { migrations: ["CREATE TABLE t (x)"] });
      resolveCall(proxy, sent, "db.resolve", {
        id: "ledger",
        location: "project",
        path: join(dir, "ledger.db"),
        projectRelativePath: ".daintree/data/acme.demo/ledger.db",
        journalMode: "delete",
      });
      const db = await opening;
      await db.run("INSERT INTO t VALUES (1)");
      expect(sent.some((m) => m.method === "db.authorizeWrite")).toBe(false);

      let settled: Promise<unknown> | undefined;
      proxy.host.registerHandler("save", async () => {
        settled = db.run("INSERT INTO t VALUES (2)");
        return null;
      });
      proxy.handleMessage({
        type: "invoke",
        requestId: "i-save",
        kind: "handler",
        channel: "save",
        ctx: { projectId: null, worktreeId: null, webContentsId: 1, pluginId: "acme.demo" },
        args: [],
      });
      await flush();
      const ask = sent.find((m) => m.type === "host-call" && m.method === "db.authorizeWrite");
      expect(ask).toMatchObject({
        params: { id: "ledger", path: join(dir, "ledger.db") },
        invocationId: "i-save",
      });
      proxy.handleMessage({
        type: "host-result",
        requestId: ask.requestId,
        ok: false,
        error: "DRIVEN_ELSEWHERE: greg-mbp has control of this project. Take control first.",
        errorFields: { code: "DRIVEN_ELSEWHERE" },
      });
      await expect(settled).rejects.toMatchObject({ code: "DRIVEN_ELSEWHERE" });
      expect(await db.query("SELECT x FROM t")).toEqual([{ x: 1 }]);
      await db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PluginDevWorkerHostProxy host error fields", () => {
  it("rebuilds a rejected host call with the fields the host attached", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.fs.writeFile("/p/a.json", "{}", { expectedRevision: "old" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.writeFile");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "REVISION_MISMATCH: the file changed",
      errorFields: { code: "REVISION_MISMATCH", currentRevision: "abc123" },
    });
    const error = await promise.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: "REVISION_MISMATCH: the file changed",
      code: "REVISION_MISMATCH",
      currentRevision: "abc123",
    });
  });

  it("never lets a field overwrite the message", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.fs.stat("/p/a.json");
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.stat");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "real message",
      errorFields: { message: "spoofed", code: "ENOENT" },
    });
    await expect(promise).rejects.toMatchObject({ message: "real message", code: "ENOENT" });
  });
});

describe("PluginDevWorkerHostProxy host.process (#10526)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  async function spawnHandle(): Promise<{ proxy: any; sent: any[]; handle: any }> {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("node", { args: ["x.js"] });
    const call = sent.find((m) => m.type === "host-call" && m.method === "process.spawn");
    expect(call).toMatchObject({ params: { command: "node", options: { args: ["x.js"] } } });
    resolveCall(proxy, sent, "process.spawn", { id: "p1" });
    const handle = await promise;
    return { proxy, sent, handle };
  }

  it("kill posts a fire-and-forget process.kill notify keyed by id", async () => {
    const { sent, handle } = await spawnHandle();
    handle.kill();
    expect(sent.find((m) => m.type === "host-notify" && m.method === "process.kill")).toMatchObject(
      {
        params: { processId: "p1" },
      }
    );
  });

  it("restart awaits a process.restart host-call", async () => {
    const { proxy, sent, handle } = await spawnHandle();
    const restarted = handle.restart();
    const call = sent.find((m) => m.type === "host-call" && m.method === "process.restart");
    expect(call).toMatchObject({ params: { processId: "p1" } });
    resolveCall(proxy, sent, "process.restart", undefined);
    await expect(restarted).resolves.toBeUndefined();
  });

  it("onExit opens a processId-scoped subscription and delivers exit events", async () => {
    const { proxy, sent, handle } = await spawnHandle();
    const onExit = vi.fn();
    const dispose = handle.onExit(onExit);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "process-exit");
    expect(sub).toMatchObject({ processId: "p1" });

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { exitCode: 0, signal: null },
    });
    expect(onExit).toHaveBeenCalledWith({ exitCode: 0, signal: null });

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("onCrash opens a process-crash subscription", async () => {
    const { sent, handle } = await spawnHandle();
    const onCrash = vi.fn();
    handle.onCrash(onCrash);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "process-crash");
    expect(sub).toMatchObject({ processId: "p1" });
  });

  it("builds a pipe handle with no writable input when the host reports pipe mode", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("node");
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "pipe" });
    const handle: any = await promise;
    // The shape is what PluginDevWorkerMainBridge's structural check reads, so a
    // pipe handle carrying write/resize would let a fabricated write through.
    expect(handle.write).toBeUndefined();
    expect(handle.resize).toBeUndefined();
    expect(typeof handle.onData).toBe("function");
  });

  it("builds an interactive handle whose write/resize post fire-and-forget notifies", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("flutter", { mode: "pty" });
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "pty" });
    const handle: any = await promise;

    handle.write("q\n");
    handle.resize(120, 40);
    expect(
      sent.find((m) => m.type === "host-notify" && m.method === "process.write")
    ).toMatchObject({ params: { processId: "p1", data: "q\n" } });
    expect(
      sent.find((m) => m.type === "host-notify" && m.method === "process.resize")
    ).toMatchObject({ params: { processId: "p1", cols: 120, rows: 40 } });
  });

  it("builds a duplex handle with write but no resize (#11871)", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("codex", { mode: "duplex" });
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "duplex" });
    const handle: any = await promise;

    expect(typeof handle.write).toBe("function");
    // No terminal behind a duplex child, so no resize to offer.
    expect(handle.resize).toBeUndefined();

    handle.write('{"jsonrpc":"2.0","method":"initialize"}\n');
    expect(
      sent.find((m) => m.type === "host-notify" && m.method === "process.write")
    ).toMatchObject({
      params: { processId: "p1", data: '{"jsonrpc":"2.0","method":"initialize"}\n' },
    });
  });

  it("falls back to the pipe shape when the host reports no mode at all (#11871)", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("codex", { mode: "duplex" });
    // A host that omits the field must yield the LEAST capable shape — a missing
    // value can never manufacture a write() onto a child with no stdin.
    resolveCall(proxy, sent, "process.spawn", { id: "p1" });
    const handle: any = await promise;
    expect(handle.write).toBeUndefined();
    expect(handle.resize).toBeUndefined();
  });

  it("trusts the host's reported mode over what the plugin asked for", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("flutter", { mode: "pty" });
    // The host says it allocated a pipe. Handing back write() anyway would give
    // the plugin a method that silently goes nowhere.
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "pipe" });
    const handle: any = await promise;
    expect(handle.write).toBeUndefined();
  });

  it("onData opens a process-data subscription and delivers chunks", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("node");
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "pipe" });
    const handle = await promise;

    const onData = vi.fn();
    const dispose = handle.onData(onData);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "process-data");
    expect(sub).toMatchObject({ processId: "p1" });

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { stream: "stdout", chunk: "hello" },
    });
    expect(onData).toHaveBeenCalledWith({ stream: "stdout", chunk: "hello" });

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("propagates a spawn rejection (e.g. missing shell:exec capability)", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("node");
    const call = sent.find((m) => m.type === "host-call" && m.method === "process.spawn");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "PERMISSION_REQUIRED: shell:exec",
    });
    await expect(promise).rejects.toThrow(/PERMISSION_REQUIRED/);
  });
});

describe("PluginDevWorkerHostProxy panel lifecycle (#11301)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("opens a panel-lifecycle subscription and routes events to the callback", async () => {
    const { proxy, sent } = makeProxy();
    const onEvent = vi.fn();
    const dispose = await proxy.host.onDidChangePanelLifecycle(onEvent);

    // The kind is the routing key on main — a wrong or missing one would fall
    // through the bridge's chain and be wired to an unrelated host event.
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "panel-lifecycle");
    expect(sub).toBeDefined();

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        panelId: "p1",
        panelKindId: "acme.demo.dash",
        pluginId: "acme.demo",
        phase: "removed",
      },
    } as any);

    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ panelId: "p1", phase: "removed" })
    );

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("freezes the delivered event even though the port hop strips main's freeze", async () => {
    const { proxy, sent } = makeProxy();
    const received: any[] = [];
    await proxy.host.onDidChangePanelLifecycle((e) => received.push(e));
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "panel-lifecycle");

    // A structured-clone payload arrives mutable no matter what main did to it,
    // so the SDK's "events are frozen" contract has to be re-established here or
    // it silently holds only for in-process built-ins.
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: {
        panelId: "p1",
        panelKindId: "acme.demo.dash",
        pluginId: "acme.demo",
        phase: "hidden",
      },
    } as any);

    expect(Object.isFrozen(received[0])).toBe(true);
  });

  it("rejects a subscription opened after the activation window closes", async () => {
    const { proxy } = makeProxy();
    proxy.revoke();
    expect(() => proxy.host.onDidChangePanelLifecycle(vi.fn())).toThrow(
      /onDidChangePanelLifecycle/
    );
  });
});

describe("PluginDevWorkerHostProxy system wake (#12175)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("opens a system-wake subscription and routes events to the callback", async () => {
    const { proxy, sent } = makeProxy();
    const onEvent = vi.fn();
    const dispose = await proxy.host.onDidWake(onEvent);

    // The kind is the routing key on main — a wrong or missing one would fall
    // through the bridge's chain and be wired to an unrelated host event.
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "system-wake");
    expect(sub).toBeDefined();

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { sleepDuration: 42_000, timestamp: 1234 },
    } as any);

    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ sleepDuration: 42_000, timestamp: 1234 })
    );

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("freezes the delivered event even though the port hop strips main's freeze", async () => {
    const { proxy, sent } = makeProxy();
    const received: any[] = [];
    await proxy.host.onDidWake((e) => received.push(e));
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "system-wake");

    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { sleepDuration: 0, timestamp: 7 },
    } as any);

    // Length first: `Object.isFrozen(undefined)` is `true`, so a callback that
    // never fired would pass the freeze assertion on its own.
    expect(received).toHaveLength(1);
    expect(Object.isFrozen(received[0])).toBe(true);
  });

  it("rejects a subscription opened after the activation window closes", async () => {
    const { proxy } = makeProxy();
    proxy.revoke();
    expect(() => proxy.host.onDidWake(vi.fn())).toThrow(/onDidWake/);
  });
});

describe("PluginDevWorkerHostProxy terminal input (#18528)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("subscribes, re-applies the allowlist the port hop strips, and unsubscribes", async () => {
    const { proxy, sent } = makeProxy();
    const received: any[] = [];
    const dispose = await proxy.host.onDidReceiveTerminalInput((event) => received.push(event));
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "terminal-input");
    const deliver = (payload: unknown) =>
      proxy.handleMessage({
        type: "subscription-event",
        subscriptionId: sub.subscriptionId,
        payload,
      } as any);

    deliver({ terminalId: "t1", kind: "submit", source: "person", timestamp: 7, text: "secret" });
    deliver({ terminalId: "t1", kind: "submit", source: "human", timestamp: 8 });
    deliver({ kind: "submit", source: "person", timestamp: 9 });
    deliver({
      terminalId: "t1",
      kind: "submit",
      source: "person",
      dialogBeforeWrite: true,
      timestamp: 10,
    });
    deliver({
      terminalId: "t1",
      kind: "submit",
      source: "person",
      dialogBeforeWrite: 1,
      timestamp: 11,
    });

    expect(received).toEqual([
      { terminalId: "t1", kind: "submit", source: "person", timestamp: 7 },
      { terminalId: "t1", kind: "submit", source: "unknown", timestamp: 8 },
      {
        terminalId: "t1",
        kind: "submit",
        source: "person",
        dialogBeforeWrite: true,
        timestamp: 10,
      },
      { terminalId: "t1", kind: "submit", source: "person", timestamp: 11 },
    ]);
    expect(received.every((event) => Object.isFrozen(event))).toBe(true);

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("rejects a subscription opened after the activation window closes", () => {
    const { proxy } = makeProxy();
    proxy.revoke();
    expect(() => proxy.host.onDidReceiveTerminalInput(vi.fn())).toThrow(
      /onDidReceiveTerminalInput/
    );
  });
});

describe("PluginDevWorkerHostProxy terminal lifecycle (#13814)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  const subscribeLifecycle = async (onEvent: (e: unknown) => void) => {
    const { proxy, sent } = makeProxy();
    const dispose = await proxy.host.onDidChangeTerminalLifecycle(onEvent);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "terminal-lifecycle");
    const deliver = (payload: unknown) =>
      proxy.handleMessage({
        type: "subscription-event",
        subscriptionId: sub.subscriptionId,
        payload,
      } as any);
    return { proxy, sent, sub, dispose, deliver };
  };

  it("opens a terminal-lifecycle subscription with no window and unsubscribes on dispose", async () => {
    const { sent, sub, dispose } = await subscribeLifecycle(vi.fn());

    expect(sub).toBeDefined();
    expect(sub.debounceMs).toBeUndefined();
    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === sub.subscriptionId)
    ).toBeDefined();
  });

  it("re-applies the allowlist and the freeze the port hop strips", async () => {
    const received: any[] = [];
    const { deliver } = await subscribeLifecycle((e) => received.push(e));

    deliver({
      type: "exited",
      terminalId: "t1",
      workspaceId: "project-1",
      kind: "agent",
      agentId: "claude",
      exitCode: 1,
      timestamp: 7,
      recentOutput: "secret",
      cwd: "/secret",
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      type: "exited",
      terminalId: "t1",
      workspaceId: "project-1",
      kind: "agent",
      agentId: "claude",
      exitCode: 1,
      timestamp: 7,
    });
    expect(Object.isFrozen(received[0])).toBe(true);
  });

  it("hands an async listener's rejection to the dispatcher instead of escaping it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejection = new Error("listener failed");
    const { deliver } = await subscribeLifecycle(() => Promise.reject(rejection));

    deliver({ type: "spawned", terminalId: "t1", kind: "shell", timestamp: 1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("subscription callback"),
      rejection
    );
  });

  it("drops a payload that is not a well-formed event", async () => {
    const onEvent = vi.fn();
    const { deliver } = await subscribeLifecycle(onEvent);

    deliver({ type: "exited", terminalId: "t1", kind: "agent", timestamp: 7 });
    deliver(null);

    expect(onEvent).not.toHaveBeenCalled();
  });

  it("rejects a subscription opened after the activation window closes", async () => {
    const { proxy } = makeProxy();
    proxy.revoke();
    expect(() => proxy.host.onDidChangeTerminalLifecycle(vi.fn())).toThrow(
      /onDidChangeTerminalLifecycle/
    );
  });
});

describe("PluginDevWorkerHostProxy host.fs.watch (#10526)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays watch as a host-call, delivers change events, and disposes via unsubscribe", async () => {
    const { proxy, sent } = makeProxy();
    const onChange = vi.fn();
    const promise = proxy.host.fs.watch(["/repo/a.ts"], onChange);
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.watch");
    expect(call.params.paths).toEqual(["/repo/a.ts"]);
    const subscriptionId = call.params.subscriptionId;
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: undefined,
    });
    const dispose = await promise;

    proxy.handleMessage({ type: "subscription-event", subscriptionId, payload: "/repo/a.ts" });
    expect(onChange).toHaveBeenCalledWith("/repo/a.ts");

    dispose();
    expect(
      sent.find((m) => m.type === "unsubscribe" && m.subscriptionId === subscriptionId)
    ).toBeDefined();
  });

  it("rejects when the host watch fails and stops delivering events", async () => {
    const { proxy, sent } = makeProxy();
    const onChange = vi.fn();
    const promise = proxy.host.fs.watch(["/nope"], onChange);
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.watch");
    const subscriptionId = call.params.subscriptionId;
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "PERMISSION_REQUIRED: fs:project-read",
    });
    await expect(promise).rejects.toThrow(/PERMISSION_REQUIRED/);

    // The change callback was removed on rejection — a late event is a no-op.
    proxy.handleMessage({ type: "subscription-event", subscriptionId, payload: "/nope" });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("PluginDevWorkerHostProxy host.fs revision, mkdir, append and watch options", () => {
  beforeEach(() => vi.clearAllMocks());

  function reply(proxy: any, requestId: string, result: unknown): void {
    proxy.handleMessage({ type: "host-result", requestId, ok: true, result });
  }

  it("relays readFileWithRevision and resolves the host's result", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.fs.readFileWithRevision("/repo/ledger.json");
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.readFileWithRevision");
    expect(call.params).toEqual({ path: "/repo/ledger.json" });
    const result = { contents: "rows", revision: "b".repeat(64) };
    reply(proxy, call.requestId, result);
    await expect(promise).resolves.toEqual(result);
  });

  it("relays mkdir and appendFile with exactly the plugin's arguments", async () => {
    const { proxy, sent } = makeProxy();
    const made = proxy.host.fs.mkdir("/repo/data");
    const appended = proxy.host.fs.appendFile("/repo/data/log.jsonl", "{}\n");
    const mkdirCall = sent.find((m) => m.type === "host-call" && m.method === "fs.mkdir");
    const appendCall = sent.find((m) => m.type === "host-call" && m.method === "fs.appendFile");
    expect(mkdirCall.params).toEqual({ path: "/repo/data" });
    expect(appendCall.params).toEqual({ path: "/repo/data/log.jsonl", contents: "{}\n" });
    reply(proxy, mkdirCall.requestId, undefined);
    reply(proxy, appendCall.requestId, undefined);
    await expect(made).resolves.toBeUndefined();
    await expect(appended).resolves.toBeUndefined();
  });

  it("carries recursive and debounceMs on the watch call only when set", async () => {
    const { proxy, sent } = makeProxy();
    void proxy.host.fs
      .watch(["/repo"], vi.fn(), { recursive: true, debounceMs: 150 })
      .catch(() => undefined);
    void proxy.host.fs.watch(["/repo"], vi.fn()).catch(() => undefined);
    const calls = sent.filter((m) => m.type === "host-call" && m.method === "fs.watch");
    expect(calls[0].params).toMatchObject({ paths: ["/repo"], recursive: true, debounceMs: 150 });
    expect(calls[1].params).not.toHaveProperty("recursive");
    expect(calls[1].params).not.toHaveProperty("debounceMs");
  });

  it("forwards a supplied recursive unchanged so the host can reject a malformed one", () => {
    const { proxy, sent } = makeProxy();
    void proxy.host.fs
      .watch(["/repo"], vi.fn(), { recursive: "true" as unknown as boolean })
      .catch(() => undefined);
    void proxy.host.fs.watch(["/repo"], vi.fn(), { recursive: false }).catch(() => undefined);
    const calls = sent.filter((m) => m.type === "host-call" && m.method === "fs.watch");
    expect(calls[0].params.recursive).toBe("true");
    expect(calls[1].params.recursive).toBe(false);
  });

  it("releases main's watcher when the watch is cancelled", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();
    const promise = proxy.host.fs.watch(["/repo"], vi.fn(), { signal: controller.signal });
    const call = sent.find((m) => m.type === "host-call" && m.method === "fs.watch");
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    // The cancel may reach main after the watch already settled there, when it
    // has no call left to abort; the unsubscribe covers that case.
    const cancelAt = sent.findIndex((m) => m.type === "host-cancel");
    const unsubscribeAt = sent.findIndex(
      (m) => m.type === "unsubscribe" && m.subscriptionId === call.params.subscriptionId
    );
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(unsubscribeAt).toBeGreaterThan(cancelAt);
  });
});

describe("PluginDevWorkerHostProxy host-call post failure (#10526)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects (and drops the pending call) when post throws a DataCloneError", async () => {
    const post = vi.fn(() => {
      throw new Error("DataCloneError: value could not be cloned");
    });
    const proxy = new PluginDevWorkerHostProxy("acme.demo", post, GLOBAL_IDENTITY);
    await expect(proxy.host.getWorktrees()).rejects.toThrow(/could not be cloned/);
    // The proxy isn't wedged — the failed call posted exactly once and rejected.
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("PluginDevWorkerHostProxy prompt cancellation (#12279)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("resolves the dismiss value and posts host-cancel when the signal aborts", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();

    const promise = proxy.host.showConfirm({ title: "Sure?" }, { signal: controller.signal });
    const call = sent.find((m) => m.type === "host-call");
    expect(call.method).toBe("showConfirm");

    controller.abort();

    // A cancelled prompt is a dismissal, not a failure.
    await expect(promise).resolves.toBe(false);
    expect(sent).toContainEqual({ type: "host-cancel", requestId: call.requestId });
  });

  it("never sends an already-aborted prompt", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();
    controller.abort();

    await expect(
      proxy.host.showQuickPick([{ id: "a", label: "A" }], {}, { signal: controller.signal })
    ).resolves.toBeUndefined();
    expect(sent.filter((m) => m.type === "host-call")).toHaveLength(0);
  });

  it("still throws a genuine error when the signal aborts after it (#12279)", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();

    const promise = proxy.host.showConfirm({ title: "Sure?" }, { signal: controller.signal });
    const call = sent.find((m) => m.type === "host-call");

    // The host rejects for a real reason, and only then does the caller give up.
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: "options.title must be a string",
    } as any);
    controller.abort();

    // Settling the grace value on signal state alone would rewrite this real
    // validation failure into a silent dismissal.
    await expect(promise).rejects.toThrow(/options.title must be a string/);
  });
});

describe("PluginDevWorkerHostProxy runtime-surface validation rejects, never throws (#10617)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("postToPanel rejects an empty or colon-bearing channel without notifying main", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.postToPanel("bad:channel", null)).rejects.toThrow(
      /postToPanel: channel/
    );
    await expect(proxy.host.postToPanel("", null)).rejects.toThrow(/postToPanel: channel/);
    // No host-notify for postToPanel was sent — the call rejected before forwarding.
    expect(sent.some((m) => m.type === "host-notify" && m.method === "postToPanel")).toBe(false);
  });

  it("setPanelBadge rejects a non-string panelId without notifying main", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setPanelBadge("", { kind: "dot" })).rejects.toThrow(
      /setPanelBadge: panelId/
    );
    expect(sent.some((m) => m.type === "host-notify" && m.method === "setPanelBadge")).toBe(false);
  });

  it("setToolbarButtonBadge rejects an empty buttonId and forwards a valid call (#13503)", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setToolbarButtonBadge("", { kind: "dot" })).rejects.toThrow(
      /setToolbarButtonBadge: buttonId/
    );
    expect(sent.some((m) => m.type === "host-notify" && m.method === "setToolbarButtonBadge")).toBe(
      false
    );

    await expect(proxy.host.setToolbarButtonBadge("needs", undefined as never)).resolves.toBe(
      undefined
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "host-notify",
        method: "setToolbarButtonBadge",
        params: { buttonId: "needs", badge: null },
      })
    );
  });

  it("setPanelMenuItems vets the list locally and notifies main with a plain copy (#13213)", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setPanelMenuItems("", [])).rejects.toThrow(
      /setPanelMenuItems: panelId/
    );
    await expect(
      proxy.host.setPanelMenuItems("panel-1", [{ actionId: "terminal.kill" }])
    ).rejects.toThrow(/setPanelMenuItems: invalid items/);
    // A field the list does not use never reaches the port, so it cannot fail to clone there.
    await proxy.host.setPanelMenuItems("panel-1", [
      { actionId: "acme.demo.open", label: "Open", extra: () => {} } as never,
    ]);
    await proxy.host.setPanelMenuItems("panel-1", null);
    // Only own data fields count: a label behind a getter is never run, so it
    // cannot throw past the Promise or hand the port something else.
    const label = vi.fn(() => "Lazy");
    const accessorItem = { actionId: "acme.demo.lazy" };
    Object.defineProperty(accessorItem, "label", { get: label, enumerable: true });
    await proxy.host.setPanelMenuItems("panel-2", [accessorItem]);
    expect(label).toHaveBeenCalledTimes(0);
    expect(
      sent
        .filter((m) => m.type === "host-notify" && m.method === "setPanelMenuItems")
        .map((m) => (m as { params: unknown }).params)
    ).toEqual([
      { panelId: "panel-1", items: [{ actionId: "acme.demo.open", label: "Open" }] },
      { panelId: "panel-1", items: [] },
      { panelId: "panel-2", items: [{ actionId: "acme.demo.lazy" }] },
    ]);
  });

  it("invalidateFileDecorations rejects an empty scope without notifying main", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.invalidateFileDecorations("", undefined)).rejects.toThrow(
      /invalidateFileDecorations: scope/
    );
    expect(
      sent.some((m) => m.type === "host-notify" && m.method === "invalidateFileDecorations")
    ).toBe(false);
  });
});

describe("PluginDevWorkerHostProxy host.postToPanel (#10618)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("forwards panelId in the host-notify so main can route per-instance", async () => {
    const { proxy, sent } = makeProxy();

    await proxy.host.postToPanel("tick", { count: 3 }, "panel-a");
    expect(sent.find((m) => m.type === "host-notify" && m.method === "postToPanel")).toMatchObject({
      method: "postToPanel",
      params: { channel: "tick", payload: { count: 3 }, panelId: "panel-a" },
    });
  });

  it("forwards an undefined panelId (broadcast) — the real host coerces it", async () => {
    const { proxy, sent } = makeProxy();

    await proxy.host.postToPanel("tick", { count: 1 });
    const notify = sent.find((m) => m.type === "host-notify" && m.method === "postToPanel");
    expect(notify.params.channel).toBe("tick");
    expect(notify.params.panelId).toBeUndefined();
  });

  it("rejects an empty-string panelId before posting", async () => {
    const { proxy, post } = makeProxy();

    // Rejected, not thrown, so a non-awaited call's `.catch()` sees it (#10617).
    let result: Promise<void> | undefined;
    expect(() => {
      result = proxy.host.postToPanel("tick", { n: 1 }, "");
    }).not.toThrow();
    await expect(result).rejects.toThrow(/postToPanel: panelId/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("PluginDevWorkerHostProxy host.system / clipboard.writeImage (#11299)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["openPath", "system.openPath"],
    ["showItemInFolder", "system.showItemInFolder"],
  ])("relays host.system.%s with the path intact", async (method, wireMethod) => {
    const { proxy, sent } = makeProxy();
    const promise = (proxy.host.system as any)[method]("/tmp/data/shot.png");

    const call = sent.find((m) => m.type === "host-call" && m.method === wireMethod);
    expect(call.params).toEqual({ targetPath: "/tmp/data/shot.png" });
    resolveCall(proxy, sent, wireMethod, undefined);
    await expect(promise).resolves.toBeUndefined();
  });

  it("relays host.system.openExternal with the url intact", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.system.openExternal("https://example.com/a");

    const call = sent.find((m) => m.type === "host-call" && m.method === "system.openExternal");
    expect(call.params).toEqual({ url: "https://example.com/a" });
    resolveCall(proxy, sent, "system.openExternal", undefined);
    await expect(promise).resolves.toBeUndefined();
  });

  it("relays host.settings.unset with the key and an omitted scope", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.settings.unset("token");

    const call = sent.find((m) => m.type === "host-call" && m.method === "settings.unset");
    expect(call.params).toEqual({ key: "token", scope: undefined });
    resolveCall(proxy, sent, "settings.unset", undefined);
    await expect(promise).resolves.toBeUndefined();
  });

  it("relays host.documents.renderPdf with the options intact and resolves the host's result", async () => {
    const { proxy, sent } = makeProxy();
    const options = {
      htmlPath: "/tmp/data/invoice.html",
      outputPath: "/tmp/data/invoice.pdf",
      pageSize: "Letter" as const,
      margins: { top: 0.5 },
    };
    const promise = proxy.host.documents.renderPdf(options);

    const call = sent.find((m) => m.type === "host-call" && m.method === "documents.renderPdf");
    expect(call.params).toEqual({ options });
    const result = { path: "/tmp/data/invoice.pdf", bytes: 2048, revision: "b".repeat(64) };
    resolveCall(proxy, sent, "documents.renderPdf", result);
    await expect(promise).resolves.toEqual(result);
  });

  it("relays an artifact download as a handle, its progress as a subscription, its cancel as host-cancel", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();
    const onProgress = vi.fn();
    const promise = proxy.host.artifacts.download(
      { url: "https://api.example.com/a.mp4", headers: { authorization: "t" } },
      { attempts: 2, signal: controller.signal, onProgress }
    );
    const call = sent.find((m) => m.type === "host-call" && m.method === "artifacts.download");
    // Neither the signal nor the callback can be cloned, so neither travels.
    expect(call.params).toEqual({
      target: { url: "https://api.example.com/a.mp4", headers: { authorization: "t" } },
      options: { attempts: 2 },
      progressSubscriptionId: expect.any(String),
    });
    const progress = { transferredBytes: 10, totalBytes: 20, attempt: 1 };
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: call.params.progressSubscriptionId,
      payload: progress,
    });
    expect(onProgress).toHaveBeenCalledWith(progress);
    controller.abort();
    expect(sent).toContainEqual({ type: "host-cancel", requestId: call.requestId });
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    // The subscription goes with the call: a late report reaches nobody.
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: call.params.progressSubscriptionId,
      payload: progress,
    });
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("codes a worker-side cancel ABORT_ERR whatever reason it was aborted with", async () => {
    const { proxy } = makeProxy();
    const controller = new AbortController();
    const promise = proxy.host.artifacts.import(
      { path: "/data/a.mp4" },
      { signal: controller.signal }
    );
    controller.abort(new Error("changed my mind"));
    await expect(promise).rejects.toMatchObject({ code: "ABORT_ERR", name: "AbortError" });
  });

  it("rejects a malformed artifact call before it crosses the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(
      proxy.host.artifacts.upload("a".repeat(32), { url: "https://x" }, { onProgress: 3 as never })
    ).rejects.toThrow(/VALIDATION/);
    expect(sent.some((m) => m.type === "host-call" && m.method === "artifacts.upload")).toBe(false);
  });

  it("relays clipboard.writeImage with the typed array's own bytes", async () => {
    // A subarray is the case that breaks if anything copies `.buffer`
    // wholesale — the wire payload must carry this view, not its backing
    // store, or the host decodes the wrong 64 bytes.
    const backing = new Uint8Array(64).fill(7);
    const view = backing.subarray(16, 32);
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.clipboard.writeImage(view);

    const call = sent.find((m) => m.type === "host-call" && m.method === "clipboard.writeImage");
    expect(call.params.pngData.byteLength).toBe(16);
    resolveCall(proxy, sent, "clipboard.writeImage", undefined);
    await expect(promise).resolves.toBeUndefined();
  });

  it("carries an action's requires across the port, including an empty array", async () => {
    // The bridge rebuilds the descriptor field by field, so a dropped
    // `requires` wouldn't fail to compile — it would silently send a dev
    // plugin's one-click action back to whole-manifest elevation, visible
    // only in the dev loop.
    const { proxy, sent } = makeProxy();
    proxy.host.registerAction(
      {
        id: "open-panel",
        title: "Open Panel",
        description: "Opens it",
        category: "Test",
        kind: "command",
        danger: "safe",
        requires: [],
      } as any,
      async () => undefined
    );

    const notify = sent.find((m) => m.type === "host-notify" && m.method === "registerAction");
    expect(notify.params.descriptor.requires).toEqual([]);
  });

  it("does not invent a requires array when the action declared none", async () => {
    // Omitted must stay omitted: `[]` is the meaningful de-escalation, so
    // manufacturing one here would silently relax every dev-plugin action.
    const { proxy, sent } = makeProxy();
    proxy.host.registerAction(
      {
        id: "run-build",
        title: "Run Build",
        description: "Builds",
        category: "Test",
        kind: "command",
        danger: "safe",
      } as any,
      async () => undefined
    );

    const notify = sent.find((m) => m.type === "host-notify" && m.method === "registerAction");
    expect(notify.params.descriptor.requires).toBeUndefined();
  });

  it("carries an action's assistantReach across the port (#16751)", async () => {
    // Rebuilt field by field like `requires`: dropped here, a worker plugin's
    // opt-in would vanish and the Assistant would never be offered the action.
    const { proxy, sent } = makeProxy();
    proxy.host.registerAction(
      {
        id: "resume",
        title: "Resume",
        description: "Lifts a stop",
        category: "Test",
        kind: "command",
        danger: "confirm",
        assistantReach: "confirm-only",
      },
      async () => undefined
    );

    const notify = sent.find((m) => m.type === "host-notify" && m.method === "registerAction");
    expect(notify.params.descriptor.assistantReach).toBe("confirm-only");
  });

  it("hands a registered action's handler a frozen copy of the context (#16751)", async () => {
    const { proxy, sent } = makeProxy();
    const handler = vi.fn(async () => "resumed");
    proxy.host.registerAction(
      {
        id: "resume",
        title: "Resume",
        description: "Lifts a stop",
        category: "Test",
        kind: "command",
        danger: "confirm",
      },
      handler
    );
    const context = { dispatchSource: "user", approval: "person" };

    proxy.handleMessage({
      type: "invoke",
      requestId: "a1",
      kind: "action",
      namespacedId: "acme.demo.resume",
      args: { id: 7 },
      context,
    } as any);
    await vi.waitFor(() => {
      expect(sent.find((m) => m.type === "invoke-result" && m.requestId === "a1")).toBeDefined();
    });

    expect(sent.find((m) => m.type === "invoke-result")).toMatchObject({
      ok: true,
      result: "resumed",
    });
    const received = (handler.mock.calls[0] as unknown[])[1];
    expect(received).toEqual(context);
    expect(received).not.toBe(context);
    expect(Object.isFrozen(received)).toBe(true);
  });

  it.each([
    ["an unknown field", { dispatchSource: "user", approval: "person", hostConfirmed: true }],
    [
      "a plugin dispatch claiming a person's approval",
      { dispatchSource: "plugin", approval: "person" },
    ],
    ["no context", undefined],
  ])(
    "refuses a registered action's invoke with %s, without running it (#16751)",
    async (_l, context) => {
      const { proxy, sent } = makeProxy();
      const handler = vi.fn(async () => "resumed");
      proxy.host.registerAction(
        {
          id: "resume",
          title: "Resume",
          description: "Lifts a stop",
          category: "Test",
          kind: "command",
          danger: "confirm",
        },
        handler
      );

      proxy.handleMessage({
        type: "invoke",
        requestId: "a1",
        kind: "action",
        namespacedId: "acme.demo.resume",
        args: {},
        context,
      } as any);
      await vi.waitFor(() => {
        expect(sent.find((m) => m.type === "invoke-result" && m.requestId === "a1")).toBeDefined();
      });

      expect(sent.find((m) => m.type === "invoke-result")).toMatchObject({ ok: false });
      expect(handler).not.toHaveBeenCalled();
    }
  );

  it("carries an action's resultSchema across the port for main to enforce", async () => {
    // Dropped here, a worker plugin's results would go unchecked and its
    // catalog entry would publish no contract, with nothing failing to say so.
    const resultSchema = { type: "object", properties: { total: { type: "integer" } } };
    const { proxy, sent } = makeProxy();
    proxy.host.registerAction(
      {
        id: "summary",
        title: "Summary",
        description: "Summarises",
        category: "Test",
        kind: "query",
        danger: "safe",
        resultSchema,
      } as any,
      async () => ({ total: 1 })
    );

    const notify = sent.find((m) => m.type === "host-notify" && m.method === "registerAction");
    expect(notify.params.descriptor.resultSchema).toEqual(resultSchema);
  });
});

describe("PluginDevWorkerHostProxy manifest commands (#12274)", () => {
  let cmdDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const os = await import("node:os");
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    cmdDir = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-cmd-proxy-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const fs = await import("node:fs/promises");
    await fs.rm(cmdDir, { recursive: true, force: true });
  });

  /** Write a handler module and return its absolute path. */
  async function writeHandler(name: string, source: string): Promise<string> {
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    await fs.writeFile(path.join(cmdDir, `${name}.mjs`), source);
    return path.join(cmdDir, `${name}.mjs`);
  }

  function dispatch(
    proxy: PluginDevWorkerHostProxy,
    requestId: string,
    resolvedPath: string,
    args: unknown,
    context: unknown = { dispatchSource: "user" }
  ): void {
    proxy.handleMessage({
      type: "invoke",
      requestId,
      kind: "command",
      namespacedId: "acme.demo.run",
      resolvedPath,
      args,
      context,
    } as any);
  }

  /**
   * `handleInvoke` is fired-and-forgotten, and this path awaits a REAL
   * filesystem ESM import — far more turns than the microtask flush the
   * in-memory tests use. Resolve off `post` rather than polling, so the wait is
   * bounded by vitest's own test timeout instead of a hand-picked deadline that
   * could expire before the production 5s import budget does.
   */
  function makeCommandProxy() {
    const sent: any[] = [];
    const waiters = new Map<string, (msg: any) => void>();
    const post = vi.fn((msg: any) => {
      sent.push(msg);
      if (msg.type === "invoke-result") waiters.get(msg.requestId)?.(msg);
    });
    const proxy = new PluginDevWorkerHostProxy("acme.demo", post, GLOBAL_IDENTITY);
    const resultOf = (requestId: string): Promise<any> => {
      const already = sent.find((m) => m.type === "invoke-result" && m.requestId === requestId);
      if (already) return Promise.resolve(already);
      return new Promise((resolve) => waiters.set(requestId, resolve));
    };
    return { proxy, post, sent, resultOf };
  }

  it("imports the module main resolved and calls its default export", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler("ok", `export default async (args) => ({ echoed: args })`);

    dispatch(proxy, "c1", file, { n: 1 });

    expect(await resultOf("c1")).toMatchObject({
      type: "invoke-result",
      ok: true,
      result: { echoed: { n: 1 } },
    });
  });

  it("hands the handler a frozen dispatch context rebuilt from the message (#16751)", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler(
      "context",
      `export default async (_args, context) => ({ context, frozen: Object.isFrozen(context) })`
    );

    dispatch(proxy, "c1", file, {}, { dispatchSource: "agent", origin: "assistant" });

    expect(await resultOf("c1")).toMatchObject({
      ok: true,
      result: { context: { dispatchSource: "agent", origin: "assistant" }, frozen: true },
    });
  });

  it("refuses a command whose context carries more than the contract names (#16751)", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler("context-extra", `export default async () => "ran"`);

    dispatch(proxy, "c1", file, {}, { dispatchSource: "user", approval: "person", extra: 1 });

    const result = await resultOf("c1");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/unknown field "extra"/);
  });

  it("replies with an error when the module has no callable default export", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler("nodef", `export const named = 1`);

    dispatch(proxy, "c1", file, {});

    const result = await resultOf("c1");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no callable default export/);
  });

  it("replies with an error when the module cannot be imported", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    const path = await import("node:path");

    dispatch(proxy, "c1", path.join(cmdDir, "does-not-exist.mjs"), {});

    expect(await resultOf("c1")).toMatchObject({ ok: false });
  });

  it("does not cache a failed import, so a later dispatch can succeed", async () => {
    // Only a timeout is genuinely transient, but caching the rejection would
    // turn one slow first import into a permanently dead command.
    const { proxy, resultOf } = makeCommandProxy();
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const file = path.join(cmdDir, "late.mjs");

    dispatch(proxy, "c1", file, {});
    expect(await resultOf("c1")).toMatchObject({ ok: false });

    await fs.writeFile(file, `export default () => "arrived"`);
    dispatch(proxy, "c2", file, {});
    expect(await resultOf("c2")).toMatchObject({ ok: true, result: "arrived" });
  });

  it("keeps concurrent dispatches of one command independent", async () => {
    // Native ESM already coalesces module EVALUATION, so this does not prove the
    // single-flight map; what it does prove is that two dispatches sharing one
    // import each get their own call and their own result, correlated correctly.
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler("concurrent", `export default async (args) => args.id`);

    dispatch(proxy, "c1", file, { id: "first" });
    dispatch(proxy, "c2", file, { id: "second" });

    expect(await resultOf("c1")).toMatchObject({ ok: true, result: "first" });
    expect(await resultOf("c2")).toMatchObject({ ok: true, result: "second" });
  });

  it("does not run the handler when the plugin was disposed mid-import", async () => {
    const { proxy, resultOf } = makeCommandProxy();
    // The module records its own invocation, so "did not run" is asserted, not
    // merely implied by the error text.
    const file = await writeHandler(
      "disposed",
      `export const calls = []; export default () => { calls.push(1); return "should not run"; };`
    );

    dispatch(proxy, "c1", file, {});
    // `await` yields even on an already-settled promise, so a synchronous
    // dispose here always lands before the handler would be called — the
    // ordering does not depend on how slow the import is.
    proxy.dispose();

    const result = await resultOf("c1");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/disposed before command/);
    const { pathToFileURL } = await import("node:url");
    const mod = (await import(pathToFileURL(file).href)) as { calls: number[] };
    expect(mod.calls).toHaveLength(0);
  });

  it("appends the arity hint against the plugin's own handler (#12214)", async () => {
    // Main only ever sees the synthetic RPC thunk, so the hint has to be
    // applied here, where the author's real closure is.
    const { proxy, resultOf } = makeCommandProxy();
    const file = await writeHandler("arity", `export default (ctx, args) => args.payload.value`);

    dispatch(proxy, "c1", file, { payload: { value: 1 } });

    const result = await resultOf("c1");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Daintree hint:/);
    expect(result.error).toMatch(/called as \(args, context\)/);
  });
});

describe("PluginDevWorkerHostProxy reloadPanel (#12610)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays only the panel id and resolves with the host's acknowledgment", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.reloadPanel("p1");
    const call = sent.find((m) => m.type === "host-call" && m.method === "reloadPanel");
    expect(call?.params).toEqual({ panelId: "p1" });
    resolveCall(proxy, sent, "reloadPanel", "scheduled");
    await expect(promise).resolves.toBe("scheduled");
  });

  it("passes a host rejection through, so a foreign target still fails", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.reloadPanel("theirs");
    const call = sent.find((m) => m.type === "host-call" && m.method === "reloadPanel");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: 'Plugin "acme" reloadPanel: panel "theirs" belongs to another plugin',
    });
    await expect(promise).rejects.toThrow(/belongs to another plugin/);
  });

  it("rejects an empty panel id without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.reloadPanel("  ")).rejects.toThrow(
      /panelId must be a non-empty string/
    );
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });

  it("resolves unavailable once the proxy is disposed", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.reloadPanel("p1");
    proxy.dispose();
    await expect(promise).resolves.toBe("unavailable");
  });
});

describe("PluginDevWorkerHostProxy setContext (#13506)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays the vetted key and value as a call, normalizing a clear to null", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setContext("needsYou", true);
    const call = sent.find((m) => m.type === "host-call" && m.method === "setContext");
    expect(call?.params).toEqual({ key: "needsYou", value: true });
    resolveCall(proxy, sent, "setContext", undefined);
    await expect(set).resolves.toBeUndefined();

    const clear = proxy.host.setContext("needsYou", undefined as never);
    const clears = sent.filter((m) => m.type === "host-call" && m.method === "setContext");
    expect(clears.at(-1)?.params).toEqual({ key: "needsYou", value: null });
    resolveCall(proxy, sent, "setContext", undefined);
    await expect(clear).resolves.toBeUndefined();
  });

  it("passes main's cap rejection back to the caller", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.setContext("k33", true);
    const call = sent.find((m) => m.type === "host-call" && m.method === "setContext");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: 'Plugin "acme" setContext: at most 32 keys per plugin',
    });
    await expect(promise).rejects.toThrow(/at most 32 keys per plugin/);
  });

  it("rejects a bad key or value without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setContext("a.b", true)).rejects.toThrow(/setContext: key "a\.b"/);
    await expect(proxy.host.setContext("k", 1 as never)).rejects.toThrow(/setContext: value/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });

  it("resolves once the proxy is disposed, like the in-process no-op after unload", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.setContext("k", true);
    proxy.dispose();
    await expect(promise).resolves.toBeUndefined();
    await expect(proxy.host.setContext("k", true)).resolves.toBeUndefined();
    // Even an invalid call is a silent no-op once torn down, as in process.
    await expect(proxy.host.setContext("a.b", 7 as never)).resolves.toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy setToolbarButtonState (#13785)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays a plain copy of the state as a call, normalizing a clear to null", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setToolbarButtonState("sync", { pressed: true, busy: undefined });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setToolbarButtonState");
    expect(call?.params).toEqual({ buttonId: "sync", state: { pressed: true } });
    resolveCall(proxy, sent, "setToolbarButtonState", undefined);
    await expect(set).resolves.toBeUndefined();

    const clear = proxy.host.setToolbarButtonState("sync", undefined as never);
    const clears = sent.filter(
      (m) => m.type === "host-call" && m.method === "setToolbarButtonState"
    );
    expect(clears.at(-1)?.params).toEqual({ buttonId: "sync", state: null });
    resolveCall(proxy, sent, "setToolbarButtonState", undefined);
    await expect(clear).resolves.toBeUndefined();
  });

  it("relays a menu as plain entries, and rejects one it can't read (#13786)", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setToolbarButtonState("sync", {
      menu: [{ actionId: "acme.pull", label: "Pull" }],
    });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setToolbarButtonState");
    expect(call?.params).toEqual({
      buttonId: "sync",
      state: { menu: [{ actionId: "acme.pull", label: "Pull" }] },
    });
    resolveCall(proxy, sent, "setToolbarButtonState", undefined);
    await expect(set).resolves.toBeUndefined();

    const throwing = {
      get actionId(): string {
        throw new Error("boom");
      },
    };
    let rejected: Promise<void> | undefined;
    expect(() => {
      rejected = proxy.host.setToolbarButtonState("sync", { menu: [throwing] });
    }).not.toThrow();
    await expect(rejected).rejects.toThrow(/invalid state — boom/);
  });

  it("passes main's ownership rejection back to the caller", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.setToolbarButtonState("other", { pressed: true });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setToolbarButtonState");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: `Plugin "acme" setToolbarButtonState: "other" is not one of this plugin's contributes.toolbarButtons`,
    });
    await expect(promise).rejects.toThrow(/is not one of this plugin's/);
  });

  it("rejects an empty id or an uncloneable field without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setToolbarButtonState("", { pressed: true })).rejects.toThrow(
      /setToolbarButtonState: buttonId/
    );
    await expect(
      proxy.host.setToolbarButtonState("sync", { tooltip: (() => "x") as never })
    ).rejects.toThrow(/setToolbarButtonState: invalid state — tooltip/);
    await expect(proxy.host.setToolbarButtonState("sync", [] as never)).rejects.toThrow(
      /state must be an object/
    );
    const throwing = {
      get tooltip(): string {
        throw new Error("boom");
      },
    };
    let call: Promise<void> | undefined;
    expect(() => {
      call = proxy.host.setToolbarButtonState("sync", throwing);
    }).not.toThrow();
    await expect(call).rejects.toThrow(/invalid state — boom/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });

  it("reads an inherited getter and keeps a __proto__ key, as the in-process schema does", () => {
    const { proxy, sent } = makeProxy();
    class Busy {
      get busy(): boolean {
        return true;
      }
    }
    void proxy.host.setToolbarButtonState("sync", new Busy()).catch(() => {});
    void proxy.host
      .setToolbarButtonState("sync", JSON.parse('{"__proto__":false}') as never)
      .catch(() => {});
    const calls = sent.filter(
      (m) => m.type === "host-call" && m.method === "setToolbarButtonState"
    );
    expect(calls[0]?.params.state).toEqual({ busy: true });
    expect(Object.keys(calls[1]?.params.state ?? {})).toEqual(["__proto__"]);
  });

  it("carries an unknown key to main even when it is undefined, so the strict schema refuses it", () => {
    const { proxy, sent } = makeProxy();
    void proxy.host.setToolbarButtonState("sync", { label: undefined } as never).catch(() => {});
    const call = sent.find((m) => m.type === "host-call" && m.method === "setToolbarButtonState");
    expect(Object.keys(call?.params.state ?? {})).toEqual(["label"]);
  });

  it("resolves once the proxy is disposed, like the in-process no-op after unload", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.setToolbarButtonState("sync", { busy: true });
    proxy.dispose();
    await expect(promise).resolves.toBeUndefined();
    await expect(proxy.host.setToolbarButtonState("", null)).resolves.toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy setWorktreeReviewChecks (#13806)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays the vetted list as a call, normalizing a clear to null", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setWorktreeReviewChecks("/repo/wt", [
      { label: " broken ", severity: "warning", detail: "" },
    ]);
    const call = sent.find((m) => m.type === "host-call" && m.method === "setWorktreeReviewChecks");
    expect(call?.params).toEqual({
      worktreeId: "/repo/wt",
      checks: [{ label: "broken", severity: "warning" }],
    });
    resolveCall(proxy, sent, "setWorktreeReviewChecks", undefined);
    await expect(set).resolves.toBeUndefined();

    const clear = proxy.host.setWorktreeReviewChecks("/repo/wt", []);
    const calls = sent.filter(
      (m) => m.type === "host-call" && m.method === "setWorktreeReviewChecks"
    );
    expect(calls.at(-1)?.params).toEqual({ worktreeId: "/repo/wt", checks: null });
    resolveCall(proxy, sent, "setWorktreeReviewChecks", undefined);
    await expect(clear).resolves.toBeUndefined();
  });

  it("passes main's foreign-worktree rejection back to the caller", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.setWorktreeReviewChecks("/other/wt", [
      { label: "x", severity: "info" },
    ]);
    const call = sent.find((m) => m.type === "host-call" && m.method === "setWorktreeReviewChecks");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error:
        'Plugin "acme" setWorktreeReviewChecks: "/other/wt" is not a worktree this plugin can see',
    });
    await expect(promise).rejects.toThrow(/is not a worktree this plugin can see/);
  });

  it("rejects a bad list without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(
      proxy.host.setWorktreeReviewChecks("/wt", [{ label: "x", severity: "blocker" } as never])
    ).rejects.toThrow(/setWorktreeReviewChecks: checks\[0\]\.severity/);
    await expect(
      proxy.host.setWorktreeReviewChecks("/wt", [
        { label: "x", severity: "info", command: "other.open" },
      ])
    ).rejects.toThrow(/setWorktreeReviewChecks: checks\[0\]\.command "other.open" must be one of/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy setTerminalStatus (#13802)", () => {
  it("relays the vetted status as a call and passes main's refusal back", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setTerminalStatus("term-1", { label: " up ", tooltip: "" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setTerminalStatus");
    expect(call?.params).toEqual({ terminalId: "term-1", status: { label: "up" } });
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: 'Plugin "acme" setTerminalStatus: "term-1" is not a terminal this plugin can see',
    });
    await expect(set).rejects.toThrow(/is not a terminal this plugin can see/);
  });

  it("rejects a bad id or status without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setTerminalStatus("", { label: "x" })).rejects.toThrow(
      /setTerminalStatus: terminalId/
    );
    await expect(
      proxy.host.setTerminalStatus("t", { label: "x", command: "other.open" })
    ).rejects.toThrow(/setTerminalStatus: status.command "other.open" must be one of/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy setPanelActivity (#13820)", () => {
  it("relays the vetted report as a call and passes main's refusal back", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setPanelActivity("panel-1", { state: "waiting", reason: " Pick one " });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setPanelActivity");
    expect(call?.params).toEqual({
      panelId: "panel-1",
      activity: { state: "waiting", reason: "Pick one" },
    });
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: 'Plugin "acme" setPanelActivity: panel "panel-1" belongs to another plugin',
    });
    await expect(set).rejects.toThrow(/belongs to another plugin/);
  });

  it("relays a clear as a null report", () => {
    const { proxy, sent } = makeProxy();
    void proxy.host.setPanelActivity("panel-1", null);
    const call = sent.find((m) => m.type === "host-call" && m.method === "setPanelActivity");
    expect(call?.params).toEqual({ panelId: "panel-1", activity: null });
  });

  it("rejects a bad id or report without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setPanelActivity("", { state: "working" })).rejects.toThrow(
      /setPanelActivity: panelId/
    );
    await expect(
      proxy.host.setPanelActivity("p", { state: "working", reason: "a\nb" })
    ).rejects.toThrow(/setPanelActivity: activity\.reason must be a single line/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy setWorktreeCardStatus (#13704)", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("relays the vetted status as a call, normalizing a clear to null", async () => {
    const { proxy, sent } = makeProxy();
    const set = proxy.host.setWorktreeCardStatus("/repo/wt", { label: " up ", tooltip: "" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setWorktreeCardStatus");
    expect(call?.params).toEqual({ worktreeId: "/repo/wt", status: { label: "up" } });
    resolveCall(proxy, sent, "setWorktreeCardStatus", undefined);
    await expect(set).resolves.toBeUndefined();

    const clear = proxy.host.setWorktreeCardStatus("/repo/wt", undefined as never);
    const clears = sent.filter(
      (m) => m.type === "host-call" && m.method === "setWorktreeCardStatus"
    );
    expect(clears.at(-1)?.params).toEqual({ worktreeId: "/repo/wt", status: null });
    resolveCall(proxy, sent, "setWorktreeCardStatus", undefined);
    await expect(clear).resolves.toBeUndefined();
  });

  it("passes main's foreign-worktree rejection back to the caller", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.setWorktreeCardStatus("/other/wt", { label: "x" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setWorktreeCardStatus");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error:
        'Plugin "acme" setWorktreeCardStatus: "/other/wt" is not a worktree this plugin can see',
    });
    await expect(promise).rejects.toThrow(/is not a worktree this plugin can see/);
  });

  it("rejects a bad id or status without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.setWorktreeCardStatus("", { label: "x" })).rejects.toThrow(
      /setWorktreeCardStatus: worktreeId/
    );
    await expect(
      proxy.host.setWorktreeCardStatus("/wt", { label: "x", color: "red" } as never)
    ).rejects.toThrow(/setWorktreeCardStatus: status has an unsupported field/);
    await expect(
      proxy.host.setWorktreeCardStatus("/wt", { label: "x", command: "other.open" })
    ).rejects.toThrow(/setWorktreeCardStatus: status.command "other.open" must be one of/);
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();
  });

  it("sends a project plugin's command in its authored form, for main to qualify (#13776)", () => {
    const sent: any[] = [];
    const instanceId = "project__proj-a__acme.demo";
    const proxy = new PluginDevWorkerHostProxy(instanceId, (msg: any) => sent.push(msg), {
      instanceId,
      manifestId: "acme.demo",
      origin: "project",
      projectId: "proj-a",
      projectRoot: "/repo",
    });
    void proxy.host.setWorktreeCardStatus("/repo/wt", { label: "up", command: "acme.demo.open" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "setWorktreeCardStatus");
    expect(call?.params).toEqual({
      worktreeId: "/repo/wt",
      status: { label: "up", command: "acme.demo.open" },
    });
    proxy.dispose();
  });

  it("resolves once the proxy is disposed, like the in-process no-op after unload", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.setWorktreeCardStatus("/wt", { label: "x" });
    proxy.dispose();
    await expect(promise).resolves.toBeUndefined();
    await expect(proxy.host.setWorktreeCardStatus("", { label: "" })).resolves.toBeUndefined();
  });
});

describe("PluginDevWorkerHostProxy invocation id", () => {
  it("stamps each host call with the invocation whose handler made it", async () => {
    const { proxy, sent } = makeProxy();
    let releaseA!: () => void;
    const aWaits = new Promise<void>((resolve) => (releaseA = resolve));
    proxy.host.registerHandler("go", async (_ctx: unknown, which: unknown) => {
      if (which === "a") await aWaits;
      void proxy.host.showConfirm({ title: String(which) });
      return null;
    });
    // A timer or subscription outside any invocation.
    void proxy.host.showConfirm({ title: "background" });

    const ctx = { projectId: null, worktreeId: null, webContentsId: 1, pluginId: "acme.demo" };
    proxy.handleMessage({
      type: "invoke",
      requestId: "i1",
      kind: "handler",
      channel: "go",
      ctx,
      args: ["a"],
    });
    proxy.handleMessage({
      type: "invoke",
      requestId: "i2",
      kind: "handler",
      channel: "go",
      ctx,
      args: ["b"],
    });
    await flush();
    releaseA();
    await flush();

    const calls = sent.filter((m) => m.type === "host-call" && m.method === "showConfirm");
    const byTitle = Object.fromEntries(
      calls.map((m) => [m.params.options.title, m.invocationId ?? null])
    );
    expect(byTitle).toEqual({ background: null, a: "i1", b: "i2" });
  });

  it("stamps a process write, resize and kill with it too, and leaves background ones bare (#15792)", async () => {
    const { proxy, sent } = makeProxy();
    const spawned = proxy.host.process.spawn("sh", { mode: "pty" });
    resolveCall(proxy, sent, "process.spawn", { id: "p1", mode: "pty" });
    const handle = await spawned;
    let wroteLater!: () => void;
    const later = new Promise<void>((resolve) => (wroteLater = resolve));
    proxy.host.registerHandler("type", () => {
      handle.write("ls\r");
      handle.resize(40, 10);
      handle.kill();
      // Left running after the handler returns: still that call's work.
      setTimeout(() => {
        handle.write("after return");
        wroteLater();
      }, 0);
      return null;
    });
    handle.write("background");

    const ctx = { projectId: null, worktreeId: null, webContentsId: 1, pluginId: "acme.demo" };
    proxy.handleMessage({
      type: "invoke",
      requestId: "i7",
      kind: "handler",
      channel: "type",
      ctx,
      args: [],
    });
    await flush();
    expect(sent.some((m) => m.type === "invoke-result" && m.requestId === "i7")).toBe(true);
    await later;

    const notifies = sent.filter(
      (m) => m.type === "host-notify" && m.method.startsWith("process.")
    );
    expect(notifies.map((m) => [m.method, m.params.data ?? null, m.invocationId ?? null])).toEqual([
      ["process.write", "background", null],
      ["process.write", "ls\r", "i7"],
      ["process.resize", null, "i7"],
      ["process.kill", null, "i7"],
      ["process.write", "after return", "i7"],
    ]);
    expect("invocationId" in notifies[0]).toBe(false);
  });
});

describe("PluginDevWorkerHostProxy transport limits", () => {
  beforeEach(() => vi.clearAllMocks());

  const schema = {
    args: { safeParse: (v: unknown) => ({ success: true, data: v }) },
    result: { safeParse: (v: unknown) => ({ success: true, data: v }) },
  } as any;

  it("forwards a legacy handler's timeoutMs to main", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("slow", () => null, { timeoutMs: 0 });
    expect(sent.find((m) => m.method === "registerHandler")).toMatchObject({
      params: { channel: "slow", hasSchema: false, timeoutMs: 0 },
    });
  });

  it("forwards a typed handler's timeoutMs to main", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("typed", schema, () => null, { timeoutMs: 30_000 });
    expect(sent.find((m) => m.method === "registerHandler")).toMatchObject({
      params: { channel: "typed", hasSchema: true, timeoutMs: 30_000 },
    });
  });

  it("omits timeoutMs when the handler declares none", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("plain", () => null);
    const params = sent.find((m) => m.method === "registerHandler").params;
    expect("timeoutMs" in params).toBe(false);
  });

  it("throws at the call site for an invalid timeoutMs", () => {
    const { proxy, sent } = makeProxy();
    expect(() => proxy.host.registerHandler("bad", () => null, { timeoutMs: -5 })).toThrow(
      /timeoutMs must be a number/
    );
    expect(sent.some((m) => m.method === "registerHandler")).toBe(false);
  });

  it("rejects an oversize postToPanel payload before it crosses the port", async () => {
    const { proxy, sent } = makeProxy();
    const huge = "x".repeat(PLUGIN_PUSH_MAX_PAYLOAD_BYTES + 1);
    await expect(proxy.host.postToPanel("tick", huge, "panel-a")).rejects.toThrow(
      /^PLUGIN_PAYLOAD_TOO_LARGE: /
    );
    expect(sent.some((m) => m.method === "postToPanel")).toBe(false);
  });

  it("throws on an oversize broadcastToRenderer payload without notifying main", () => {
    const { proxy, sent } = makeProxy();
    const huge = { blob: "x".repeat(PLUGIN_PUSH_MAX_PAYLOAD_BYTES) };
    expect(() => proxy.host.broadcastToRenderer("tick", huge)).toThrow(/PLUGIN_PAYLOAD_TOO_LARGE/);
    expect(sent.some((m) => m.method === "broadcastToRenderer")).toBe(false);
  });
});

describe("PluginDevWorkerHostProxy invoke results", () => {
  beforeEach(() => vi.clearAllMocks());

  const ctx = { projectId: null, worktreeId: null, webContentsId: 1, pluginId: "acme.demo" };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it("refuses an oversize handler result in the worker, before it crosses the port", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("big", () => "x".repeat(PLUGIN_INVOKE_MAX_RESULT_BYTES + 1));
    proxy.handleMessage({
      type: "invoke",
      requestId: "i1",
      kind: "handler",
      channel: "big",
      ctx,
      args: [],
    } as any);
    await tick();
    const result = sent.find((m) => m.type === "invoke-result");
    expect(result).toMatchObject({ requestId: "i1", ok: false });
    expect(result.error).toMatch(/^PLUGIN_PAYLOAD_TOO_LARGE: .*result of "big"/);
  });

  it("posts nothing for an invoke main cancelled while it ran", async () => {
    const { proxy, sent } = makeProxy();
    let release: (value: string) => void = () => {};
    await proxy.host.registerHandler("slow", () => new Promise((resolve) => (release = resolve)));
    proxy.handleMessage({
      type: "invoke",
      requestId: "i2",
      kind: "handler",
      channel: "slow",
      ctx,
      args: [],
    } as any);
    await tick();
    proxy.handleMessage({ type: "invoke-cancel", requestId: "i2" } as any);
    release("late");
    await tick();
    expect(sent.some((m) => m.type === "invoke-result" && m.requestId === "i2")).toBe(false);
  });

  it("releases a cancelled invoke's entry at once, even if its handler never settles", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("hang", () => new Promise(() => {}));
    proxy.handleMessage({
      type: "invoke",
      requestId: "i4",
      kind: "handler",
      channel: "hang",
      ctx,
      args: [],
    } as any);
    await tick();
    expect(proxy.runningInvokeCount()).toBe(1);
    proxy.handleMessage({ type: "invoke-cancel", requestId: "i4" } as any);
    expect(proxy.runningInvokeCount()).toBe(0);
    expect(sent.some((m) => m.type === "invoke-result" && m.requestId === "i4")).toBe(false);
  });

  it("forgets running invokes on dispose", async () => {
    const { proxy } = makeProxy();
    await proxy.host.registerHandler("hang", () => new Promise(() => {}));
    proxy.handleMessage({
      type: "invoke",
      requestId: "i5",
      kind: "handler",
      channel: "hang",
      ctx,
      args: [],
    } as any);
    await tick();
    expect(proxy.runningInvokeCount()).toBe(1);
    proxy.dispose();
    expect(proxy.runningInvokeCount()).toBe(0);
  });

  it("still answers an invoke that was not cancelled", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerHandler("fast", () => "ok");
    proxy.handleMessage({
      type: "invoke",
      requestId: "i3",
      kind: "handler",
      channel: "fast",
      ctx,
      args: [],
    } as any);
    await tick();
    expect(sent.find((m) => m.type === "invoke-result")).toMatchObject({
      requestId: "i3",
      ok: true,
      result: "ok",
    });
  });
});

describe("PluginDevWorkerHostProxy coalesced subscriptions and readFiles", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("leaves debounceMs absent when the plugin passed none, so main applies its default", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.onDidChangeWorktrees(vi.fn());
    await proxy.host.onDidChangeActiveWorktree(vi.fn());
    await proxy.host.onDidChangeAgentState(vi.fn());
    const subs = sent.filter((m) => m.type === "subscribe");
    expect(subs.map((m) => m.kind)).toEqual(["worktrees", "active-worktree", "agent-state"]);
    for (const sub of subs) expect(sub.debounceMs).toBeUndefined();
  });

  it("forwards an explicit debounceMs on every coalesced kind", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.onDidChangeWorktrees(vi.fn(), { debounceMs: 0 });
    await proxy.host.onDidChangeActiveWorktree(vi.fn(), { debounceMs: 250 });
    await proxy.host.onDidChangeAgentState(vi.fn(), { debounceMs: 0 });
    const subs = sent.filter((m) => m.type === "subscribe");
    expect(subs.map((m) => m.debounceMs)).toEqual([0, 250, 0]);
  });

  it("unpacks the worktrees event into the list and the change set", async () => {
    const { proxy, sent } = makeProxy();
    const callback = vi.fn();
    await proxy.host.onDidChangeWorktrees(callback);
    const sub = sent.find((m) => m.type === "subscribe" && m.kind === "worktrees");
    const change = { added: ["w1"], removed: [], changed: [] };
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: { snapshots: [{ id: "w1" }], change },
    });
    expect(callback).toHaveBeenCalledWith([{ id: "w1" }], change);
  });

  it("relays readFiles in one host call, forwarding only the options that were set", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.fs.readFiles!(["/repo/a", "/repo/b"]);
    void proxy.host.fs.readFiles!(["/repo/c"], { encoding: "bytes", maxBytesPerFile: 10 }).catch(
      () => undefined
    );
    const calls = sent.filter((m) => m.type === "host-call" && m.method === "fs.readFiles");
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual({ paths: ["/repo/a", "/repo/b"] });
    expect(calls[1].params).toEqual({ paths: ["/repo/c"], encoding: "bytes", maxBytesPerFile: 10 });
    const result = [
      { path: "/repo/a", ok: true, content: "a" },
      { path: "/repo/b", ok: false, error: { code: "NOT_FOUND", message: "x" } },
    ];
    proxy.handleMessage({ type: "host-result", requestId: calls[0].requestId, ok: true, result });
    await expect(promise).resolves.toEqual(result);
  });
});

class FakeWorkerHost extends EventEmitter {
  sent: any[] = [];
  deliver: ((msg: any) => void) | null = null;
  send = vi.fn((msg: any) => {
    const cloned = structuredClone(msg);
    this.sent.push(cloned);
    this.deliver?.(cloned);
    return true;
  });
  isReady = () => true;
  off = this.removeListener;
  dispose = vi.fn();
}

/**
 * A main-side host whose listener state a test flips per channel. `watchers`
 * are the plugin's own `onDidChangeListeners` registrations (counted by idle
 * governance); `observers` are the untracked observations behind a worker's
 * `hasListeners` cache.
 */
function makeListenerHost() {
  const state = new Map<string, boolean>();
  const watchers = new Map<string, Set<(has: boolean) => void>>();
  const observers = new Map<string, Set<(has: boolean) => void>>();
  const host = {
    pluginId: "acme.demo",
    hasListeners: vi.fn((channel: string) => state.get(channel) ?? true),
    onDidChangeListeners: vi.fn((channel: string, cb: (has: boolean) => void) => {
      let set = watchers.get(channel);
      if (!set) watchers.set(channel, (set = new Set()));
      set.add(cb);
      return vi.fn(() => set!.delete(cb));
    }),
    fs: {
      walk: vi.fn(async () => ({ entries: [{ path: "a.ts", type: "file" }], truncated: false })),
    },
  };
  pushListenerObservers.set(host as never, (channel, cb) => {
    let set = observers.get(channel);
    if (!set) observers.set(channel, (set = new Set()));
    set.add(cb);
    return { current: state.get(channel) ?? true, dispose: () => void set.delete(cb) };
  });
  const set = (channel: string, has: boolean) => {
    if ((state.get(channel) ?? true) === has) return;
    state.set(channel, has);
    for (const cb of [...(watchers.get(channel) ?? [])]) cb(has);
    for (const cb of [...(observers.get(channel) ?? [])]) cb(has);
  };
  return { host, set, watchers, observers };
}

function connect(host: any) {
  const workerHost = new FakeWorkerHost();
  new PluginDevWorkerMainBridge({
    pluginId: "acme.demo",
    host,
    workerHost: workerHost as any,
    getCapabilities: () => [],
    clearPriorRegistrations: vi.fn(),
    onActivationResult: vi.fn(),
    onTerminalFailure: vi.fn(),
    onPushRejected: vi.fn(),
  });
  const wire: any[] = [];
  const proxy = new PluginDevWorkerHostProxy(
    "acme.demo",
    (msg) => {
      const cloned = structuredClone(msg);
      wire.push(cloned);
      const parsed = parseWorkerToHostMessage(cloned);
      if (!parsed.ok) throw new Error(`schema rejected: ${parsed.issues}`);
      workerHost.emit("worker-message", parsed.message);
    },
    {
      instanceId: "acme.demo",
      manifestId: "acme.demo",
      origin: "global",
      projectId: null,
      projectRoot: null,
    }
  );
  workerHost.deliver = (msg) => proxy.handleMessage(msg);
  return { proxy, workerHost, wire };
}

describe("worker host.hasListeners / onDidChangeListeners", () => {
  it("answers true before main reports, then tracks main's answer", async () => {
    const { host, set } = makeListenerHost();
    set("tick", false);
    const { proxy, wire } = connect(host);
    // The subscribe and main's first answer cross synchronously in this
    // harness; in a real worker the first read can precede the answer.
    expect(proxy.host.hasListeners!("tick")).toBe(false);
    expect(
      wire.filter((m) => m.type === "subscribe" && m.kind === "push-listeners-observe")
    ).toEqual([expect.objectContaining({ key: "tick" })]);
    set("tick", true);
    expect(proxy.host.hasListeners!("tick")).toBe(true);
  });

  it("backs reads with an untracked observation, never a plugin event subscription", async () => {
    const { host, observers } = makeListenerHost();
    const { proxy, wire } = connect(host);
    proxy.host.hasListeners!("tick");
    proxy.host.hasListeners!("tick");
    await flush();
    expect(wire.filter((m) => m.kind === "push-listeners-observe")).toHaveLength(1);
    expect(wire.filter((m) => m.kind === "push-listeners")).toHaveLength(0);
    expect(host.onDidChangeListeners).not.toHaveBeenCalled();
    expect(observers.get("tick")?.size).toBe(1);
  });

  it("holds one real subscription while callbacks exist and releases it with the last", async () => {
    const { host, watchers, observers } = makeListenerHost();
    const { proxy, wire } = connect(host);
    const first = proxy.host.onDidChangeListeners!("tick", () => {});
    const second = proxy.host.onDidChangeListeners!("tick", () => {});
    await flush();
    expect(wire.filter((m) => m.kind === "push-listeners")).toHaveLength(1);
    expect(host.onDidChangeListeners).toHaveBeenCalledTimes(1);
    expect(watchers.get("tick")?.size).toBe(1);
    first();
    first();
    expect(wire.filter((m) => m.type === "unsubscribe")).toHaveLength(0);
    second();
    await flush();
    expect(wire.filter((m) => m.type === "unsubscribe")).toHaveLength(1);
    expect(watchers.get("tick")?.size).toBe(0);
    // The read-side observation stays for the worker's life.
    expect(observers.get("tick")?.size).toBe(1);
    proxy.host.onDidChangeListeners!("tick", () => {});
    await flush();
    expect(host.onDidChangeListeners).toHaveBeenCalledTimes(2);
  });

  it("calls back on each change and stops after dispose", async () => {
    const { host, set } = makeListenerHost();
    const { proxy } = connect(host);
    const seen: boolean[] = [];
    const dispose = proxy.host.onDidChangeListeners!("tick", (has) => seen.push(has));
    await flush();
    set("tick", false);
    set("tick", true);
    dispose();
    set("tick", false);
    // Both of main's streams carry each change; the callback sees it once.
    expect(seen).toEqual([false, true]);
  });

  it("starts from true in the worker until the first report", () => {
    const sent: any[] = [];
    const proxy = new PluginDevWorkerHostProxy("acme.demo", (m) => void sent.push(m), {
      instanceId: "acme.demo",
      manifestId: "acme.demo",
      origin: "global",
      projectId: null,
      projectRoot: null,
    });
    const seen: boolean[] = [];
    proxy.host.onDidChangeListeners!("tick", (has) => seen.push(has));
    expect(proxy.host.hasListeners!("tick")).toBe(true);
    const sub = sent.find((m) => m.kind === "push-listeners-observe");
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: true,
    });
    expect(seen).toEqual([]);
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: sub.subscriptionId,
      payload: false,
    });
    expect(seen).toEqual([false]);
    expect(proxy.host.hasListeners!("tick")).toBe(false);
    proxy.dispose();
    expect(proxy.host.hasListeners!("tick")).toBe(false);
  });

  it("validates the channel in the worker", () => {
    const { host } = makeListenerHost();
    const { proxy } = connect(host);
    expect(() => proxy.host.hasListeners!("a:b")).toThrow(/channel/);
    expect(() => proxy.host.onDidChangeListeners!("tick", null as never)).toThrow(/callback/);
  });

  it("answers true on a host without listener tracking", async () => {
    const { proxy } = connect({ pluginId: "acme.demo", fs: {} });
    await flush();
    expect(proxy.host.hasListeners!("tick")).toBe(true);
  });
});

describe("worker host.fs.walk", () => {
  it("relays the call with its options and the bridge's signal", async () => {
    const { host } = makeListenerHost();
    const { proxy } = connect(host);
    const result = await proxy.host.fs.walk!("/repo", {
      include: ["**/*.ts"],
      limit: 5,
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ entries: [{ path: "a.ts", type: "file" }], truncated: false });
    expect(host.fs.walk).toHaveBeenCalledWith(
      "/repo",
      expect.objectContaining({ include: ["**/*.ts"], limit: 5, signal: expect.any(AbortSignal) })
    );
  });

  it("forwards a malformed options value for the host to reject", async () => {
    const { host } = makeListenerHost();
    const { proxy } = connect(host);
    await proxy.host.fs.walk!("/repo", null as never);
    expect(host.fs.walk).toHaveBeenCalledWith("/repo", null);
  });
});

describe("PluginDevWorkerHostProxy host-call deadline (#13410)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function lastCall(sent: any[], method: string) {
    return [...sent].reverse().find((m) => m.type === "host-call" && m.method === method);
  }

  it("rejects a call main never answers with a typed TIMEOUT and cancels it on main", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.storage.get("k");
    const outcome = promise.then(
      () => "resolved",
      (err) => err
    );
    const call = lastCall(sent, "storage.get");

    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS - 1);
    expect(sent.some((m) => m.type === "host-cancel")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const err = await outcome;
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("TIMEOUT");
    expect(err.message).toMatch(/^TIMEOUT: .*storage\.get/);
    expect(sent).toContainEqual({ type: "host-cancel", requestId: call.requestId });
  });

  it("ignores main's late answer to a call that already timed out", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.storage.get("k");
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    const call = lastCall(sent, "storage.get");
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    await rejected;

    expect(
      proxy.handleMessage({ type: "host-result", requestId: call.requestId, ok: true, result: 1 })
    ).toBe(true);
  });

  it("clears the deadline once main answers", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.storage.get("k");
    expect(vi.getTimerCount()).toBe(1);
    resolveCall(proxy, sent, "storage.get", "v");
    await expect(promise).resolves.toBe("v");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the deadline when the worker is disposed", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.reloadPanel("p1");
    proxy.dispose();
    await expect(promise).resolves.toBe("unavailable");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a grace-bearing call on timeout instead of answering its fallback", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.reloadPanel("p1");
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    await rejected;
  });

  it("gives a call that may wait on a consent dialog longer than an ordinary one", async () => {
    const { proxy } = makeProxy();
    let settled = false;
    const promise = proxy.host.terminals.readScreen("t1");
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    void promise.catch(() => undefined).finally(() => (settled = true));

    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(
      PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS - PLUGIN_HOST_CALL_TIMEOUT_MS
    );
    await rejected;
  });

  it("never times out a prompt waiting on the person", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.showConfirm({ title: "Go?", message: "Go?" });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS * 10);
    resolveCall(proxy, sent, "showConfirm", true);
    await expect(promise).resolves.toBe(true);
  });

  it("bounds a cancelled call main still owes an answer for", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();
    const promise = proxy.host.sendToAgent(
      "hi",
      { terminalId: "t1" },
      {
        signal: controller.signal,
      }
    );
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    controller.abort();
    expect(sent.filter((m) => m.type === "host-cancel")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS);
    await rejected;
  });

  it("clears the deadline when the call cannot be posted", async () => {
    const { proxy, post } = makeProxy();
    post.mockImplementationOnce(() => {
      throw new Error("DataCloneError");
    });
    await expect(proxy.host.storage.get("k")).rejects.toThrow(/DataCloneError/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds main's answer to an aborted picker, which has no deadline of its own", async () => {
    const { proxy, sent } = makeProxy();
    const controller = new AbortController();
    const promise = proxy.host.sendToAgent("hi", undefined, { signal: controller.signal });
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS * 10);

    controller.abort();
    expect(sent.filter((m) => m.type === "host-cancel")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    await rejected;
  });

  it("kills a process whose spawn answer arrives after the worker gave up on it", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.process.spawn("node", { args: ["x.js"] });
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    const call = lastCall(sent, "process.spawn");
    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS);
    await rejected;

    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: { id: "orphan", mode: "pipe" },
    });
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "host-notify",
        method: "process.kill",
        params: { processId: "orphan" },
      })
    );
    // Only once: a duplicate answer finds nothing left to kill.
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: { id: "orphan", mode: "pipe" },
    });
    expect(sent.filter((m) => m.method === "process.kill")).toHaveLength(1);
  });

  it("releases main's watcher when a watch times out", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.fs.watch(["/repo/a.ts"], vi.fn());
    const rejected = expect(promise).rejects.toMatchObject({ code: "TIMEOUT" });
    const subscriptionId = lastCall(sent, "fs.watch").params.subscriptionId;

    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    await rejected;
    expect(sent).toContainEqual({ type: "unsubscribe", subscriptionId });
  });
});

describe("PluginDevWorkerHostProxy restartWorker (#13410)", () => {
  it("relays the request and resolves with main's answer", async () => {
    const { proxy, sent } = makeProxy();
    const promise = proxy.host.restartWorker();
    expect(sent.find((m) => m.type === "host-call" && m.method === "restartWorker")).toBeDefined();
    resolveCall(proxy, sent, "restartWorker", "scheduled");
    await expect(promise).resolves.toBe("scheduled");
  });

  it("resolves unavailable when the worker is torn down before main answers", async () => {
    const { proxy } = makeProxy();
    const promise = proxy.host.restartWorker();
    proxy.dispose();
    await expect(promise).resolves.toBe("unavailable");
  });
});

describe("PluginDevWorkerHostProxy worktree setup steps (#13807)", () => {
  const context = {
    projectId: "project-1",
    worktreeId: "/repo/wt",
    worktreePath: "/repo/wt",
    branch: "feature/x",
  };

  it("notifies main on register, keeps the handler in the worker, and unregisters on dispose", async () => {
    const { proxy, sent } = makeProxy();
    const dispose = await proxy.host.registerWorktreeSetupStep("db", vi.fn());

    expect(sent.find((m) => m.type === "host-notify")).toMatchObject({
      method: "registerWorktreeSetupStep",
      registrationKey: "worktreeSetupStep:db",
      params: { stepId: "db" },
    });
    dispose();
    expect(sent.at(-1)).toMatchObject({
      method: "unregisterWorktreeSetupStep",
      params: { stepId: "db" },
    });
  });

  it("runs the handler with the context and a signal of its own, and reports success", async () => {
    const { proxy, sent } = makeProxy();
    const handler = vi.fn(async () => undefined);
    await proxy.host.registerWorktreeSetupStep("db", handler);

    proxy.handleMessage({
      type: "invoke",
      requestId: "s1",
      kind: "worktree-setup-step",
      stepId: "db",
      context,
    } as any);
    await flush();

    expect(handler).toHaveBeenCalledWith({ ...context, signal: expect.any(AbortSignal) });
    expect(sent.find((m) => m.type === "invoke-result")).toMatchObject({
      requestId: "s1",
      ok: true,
    });
  });

  it("reports a throwing handler as a failure with its message", async () => {
    const { proxy, sent } = makeProxy();
    await proxy.host.registerWorktreeSetupStep("db", async () => {
      throw new Error("quota exceeded");
    });

    proxy.handleMessage({
      type: "invoke",
      requestId: "s2",
      kind: "worktree-setup-step",
      stepId: "db",
      context,
    } as any);
    await flush();

    expect(sent.find((m) => m.type === "invoke-result")).toMatchObject({
      requestId: "s2",
      ok: false,
      error: "quota exceeded",
    });
  });

  it("aborts the handler's signal on invoke-cancel and posts nothing after", async () => {
    const { proxy, sent } = makeProxy();
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    await proxy.host.registerWorktreeSetupStep("db", (ctx) => {
      signal = ctx.signal;
      return new Promise<void>((resolve) => (finish = resolve));
    });

    proxy.handleMessage({
      type: "invoke",
      requestId: "s3",
      kind: "worktree-setup-step",
      stepId: "db",
      context,
    } as any);
    await flush();
    proxy.handleMessage({ type: "invoke-cancel", requestId: "s3" } as any);
    finish();
    await flush();

    expect(signal?.aborted).toBe(true);
    expect(sent.some((m) => m.type === "invoke-result" && m.requestId === "s3")).toBe(false);
  });

  it("leaves the replacement bound in main when an overwritten binding's disposer runs", async () => {
    const { proxy, sent } = makeProxy();
    const disposeFirst = await proxy.host.registerWorktreeSetupStep("db", vi.fn());
    await proxy.host.registerWorktreeSetupStep("db", vi.fn());

    disposeFirst();

    expect(
      sent.some((m) => m.type === "host-notify" && m.method === "unregisterWorktreeSetupStep")
    ).toBe(false);
  });

  it("keeps a replacement that reuses the same callback when the first disposer runs", async () => {
    const { proxy, sent } = makeProxy();
    const handler = vi.fn(async () => undefined);
    const disposeFirst = await proxy.host.registerWorktreeSetupStep("db", handler);
    await proxy.host.registerWorktreeSetupStep("db", handler);

    disposeFirst();

    expect(
      sent.some((m) => m.type === "host-notify" && m.method === "unregisterWorktreeSetupStep")
    ).toBe(false);
    proxy.handleMessage({
      type: "invoke",
      requestId: "s9",
      kind: "worktree-setup-step",
      stepId: "db",
      context,
    } as any);
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("refuses registration once activation has closed", () => {
    const { proxy } = makeProxy();
    proxy.revoke();
    expect(() => proxy.host.registerWorktreeSetupStep("db", vi.fn())).toThrow(/revoked/);
  });
});

describe("PluginDevWorkerHostProxy tasks (#13819)", () => {
  afterEach(() => vi.useRealTimers());

  const RETRY = { actionId: "acme.demo.import" };

  async function startTask(proxy: PluginDevWorkerHostProxy, sent: any[], cancellable = true) {
    const started = proxy.host.tasks.start({ title: " Importing ", cancellable, retry: RETRY });
    const call = sent.find((m) => m.type === "host-call" && m.method === "tasks.start");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: { id: "t-1" },
    });
    return { task: await started, call };
  }

  it("relays the vetted options with a cancel subscription that aborts the plugin's signal", async () => {
    const { proxy, sent } = makeProxy();
    const { task, call } = await startTask(proxy, sent);

    expect(call.params).toEqual({
      subscriptionId: expect.any(String),
      options: { title: "Importing", cancellable: true, fraction: null, retry: RETRY },
    });
    expect(task.id).toBe("t-1");
    expect(task.signal.aborted).toBe(false);
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: call.params.subscriptionId,
      payload: { cause: "cancelled" },
    });
    expect(task.signal.aborted).toBe(true);
    expect(task.signal.reason).toMatchObject({ name: "AbortError", cause: "cancelled" });
  });

  it("reads an abort without a cause as an interruption, never a cancel", async () => {
    const { proxy, sent } = makeProxy();
    const { task, call } = await startTask(proxy, sent);
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: call.params.subscriptionId,
      payload: null,
    });
    expect(task.signal.reason).toMatchObject({ name: "AbortError", cause: "interrupted" });
  });

  it("sends one report per window per task, the latest fields winning", async () => {
    vi.useFakeTimers();
    const { proxy, sent } = makeProxy();
    const { task } = await startTask(proxy, sent);

    task.report({ fraction: 0.1, detail: "1 of 10" });
    task.report({ fraction: 0.2 });
    task.report({ fraction: 0.3 });
    expect(sent.filter((m) => m.method === "tasks.report")).toEqual([]);
    vi.advanceTimersByTime(150);

    expect(sent.filter((m) => m.method === "tasks.report")).toEqual([
      {
        type: "host-notify",
        method: "tasks.report",
        params: { reports: [{ taskId: "t-1", progress: { fraction: 0.3, detail: "1 of 10" } }] },
      },
    ]);
  });

  it("finishes without the progress still waiting, and ignores everything after", async () => {
    vi.useFakeTimers();
    const { proxy, sent } = makeProxy();
    const { task, call } = await startTask(proxy, sent);

    task.report({ fraction: 0.5 });
    const finished = task.finish({ outcome: "failed", message: "Offline" });
    const finishCall = sent.find((m) => m.type === "host-call" && m.method === "tasks.finish");
    expect(finishCall.params).toEqual({
      taskId: "t-1",
      result: { outcome: "failed", message: "Offline" },
    });
    proxy.handleMessage({
      type: "host-result",
      requestId: finishCall.requestId,
      ok: true,
      result: undefined,
    });
    await finished;

    task.report({ fraction: 0.9 });
    await task.finish({ outcome: "succeeded" });
    vi.advanceTimersByTime(300);
    expect(sent.filter((m) => m.method === "tasks.report")).toEqual([]);
    expect(sent.filter((m) => m.method === "tasks.finish")).toHaveLength(1);
    // The cancel subscription went with the task.
    proxy.handleMessage({
      type: "subscription-event",
      subscriptionId: call.params.subscriptionId,
      payload: null,
    });
    expect(task.signal.aborted).toBe(false);
  });

  it("rejects bad options and throws on bad progress without crossing the port", async () => {
    const { proxy, sent } = makeProxy();
    await expect(proxy.host.tasks.start({ title: "", retry: RETRY })).rejects.toThrow(
      /tasks\.start: title must not be empty/
    );
    expect(sent.find((m) => m.type === "host-call")).toBeUndefined();

    const { task } = await startTask(proxy, sent);
    expect(() => task.report({ fraction: -1 })).toThrow(/task\.report: progress\.fraction/);
    await expect(task.finish({ outcome: "nope" } as never)).rejects.toThrow(/task\.finish/);
  });

  it("hands back an inert handle when main says the plugin unloaded, or after dispose", async () => {
    const { proxy, sent } = makeProxy();
    const started = proxy.host.tasks.start({ title: "T", retry: RETRY });
    const call = sent.find((m) => m.type === "host-call" && m.method === "tasks.start");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: { id: "t-x", inert: true },
    });
    expect((await started).signal.aborted).toBe(true);

    proxy.dispose();
    const late = await proxy.host.tasks.start({ title: "T", retry: RETRY });
    expect(late.signal.aborted).toBe(true);
  });

  it("drops the cancel subscription when the start is refused", async () => {
    const { proxy, sent } = makeProxy();
    const started = proxy.host.tasks.start({ title: "T", retry: RETRY });
    const call = sent.find((m) => m.type === "host-call" && m.method === "tasks.start");
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: false,
      error: 'Plugin "acme.demo" tasks.start: already has 16 unfinished tasks',
    });
    await expect(started).rejects.toThrow(/unfinished tasks/);
    const subscriptions = Reflect.get(Reflect.get(proxy, "rpc"), "subscriptions") as Map<
      string,
      unknown
    >;
    expect(subscriptions.has(call.params.subscriptionId)).toBe(false);
  });

  it("ends a task whose start answered only after the worker gave up on it", async () => {
    vi.useFakeTimers();
    const { proxy, sent } = makeProxy();
    const started = proxy.host.tasks.start({ title: "T", retry: RETRY });
    const rejected = expect(started).rejects.toMatchObject({ code: "TIMEOUT" });
    const call = sent.find((m) => m.type === "host-call" && m.method === "tasks.start");

    await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
    await rejected;
    proxy.handleMessage({
      type: "host-result",
      requestId: call.requestId,
      ok: true,
      result: { id: "orphan" },
    });

    expect(
      sent.filter((m) => m.type === "host-call" && m.method === "tasks.finish").map((m) => m.params)
    ).toEqual([{ taskId: "orphan", result: { outcome: "cancelled" } }]);
  });

  it("posts messages the main-side schema accepts", async () => {
    vi.useFakeTimers();
    const { proxy, sent } = makeProxy();
    const { task } = await startTask(proxy, sent);
    task.report({ detail: "halfway" });
    vi.advanceTimersByTime(150);
    void task.finish({ outcome: "cancelled" });
    for (const message of sent) expect(parseWorkerToHostMessage(message).ok).toBe(true);
  });
});
