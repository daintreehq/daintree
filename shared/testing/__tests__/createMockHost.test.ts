import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os, { homedir } from "node:os";
import path, { join } from "node:path";
import { z } from "zod";
import { createMockHost } from "../createMockHost.js";
import type {
  PluginActionContribution,
  PluginProcessHandle,
  PluginPtyProcessHandle,
  PluginWorktreeSnapshot,
} from "../../types/plugin.js";
import type { PluginActionManifestEntry } from "../../types/actions.js";
import { PLUGIN_CONTEXT_KEYS_MAX } from "../../types/plugin.js";

const sampleSnapshot: PluginWorktreeSnapshot = {
  id: "wt-1",
  worktreeId: "wt-1",
  path: "/tmp/repo",
  name: "main",
  customTitle: null,
  isCurrent: true,
  linked: null,
  status: null,
  headOid: null,
  gitOperation: null,
  setup: null,
};

const otherSnapshot: PluginWorktreeSnapshot = {
  id: "wt-2",
  worktreeId: "wt-2",
  path: "/tmp/repo-feature",
  name: "feature",
  customTitle: null,
  isCurrent: false,
  linked: null,
  status: null,
  headOid: null,
  gitOperation: null,
  setup: null,
};

const safeCatalogEntry: PluginActionManifestEntry = {
  id: "core.openFile",
  title: "Open file",
  description: "Open a file in the editor",
  category: "Files",
  kind: "command",
  danger: "safe",
  requiresArgs: true,
};

const confirmCatalogEntry: PluginActionManifestEntry = {
  id: "core.deleteWorktree",
  title: "Delete worktree",
  description: "Remove a worktree",
  category: "Worktrees",
  kind: "command",
  danger: "confirm",
  requiresArgs: true,
};

const sampleAction: PluginActionContribution = {
  id: "greet",
  title: "Greet",
  description: "Say hello",
  category: "Hello",
  kind: "command",
  danger: "safe",
};

describe("createMockHost", () => {
  it("defaults pluginId when none is provided", () => {
    const host = createMockHost();
    expect(host.pluginId).toBe("test.mock");
  });

  it("records registerAction calls", async () => {
    const host = createMockHost();
    const handler = vi.fn();
    await host.registerAction(sampleAction, handler);
    expect(host.registeredActions).toHaveLength(1);
    expect(host.registeredActions[0]?.descriptor).toEqual(sampleAction);
    expect(host.registeredActions[0]?.handler).toBe(handler);
  });

  it("registerAction replaces a prior registration with the same id", async () => {
    const host = createMockHost({ pluginId: "daintree.hello" });
    const h1 = vi.fn(async () => "v1");
    const h2 = vi.fn(async () => "v2");
    await host.registerAction(sampleAction, h1);
    await host.registerAction(sampleAction, h2);
    expect(host.registeredActions).toHaveLength(1);
    expect(host.registeredActions[0]?.handler).toBe(h2);
    const result = await host.dispatch("daintree.hello.greet");
    expect(result).toEqual({ ok: true, result: "v2" });
    expect(h1).not.toHaveBeenCalled();
  });

  it("dispatches to a registered handler with a frozen plugin-source context (#16751)", async () => {
    const host = createMockHost({ pluginId: "daintree.hello" });
    const handler = vi.fn(async () => "hi");
    await host.registerAction(sampleAction, handler);

    await host.dispatch("daintree.hello.greet", { name: "x" });

    const [args, context] = handler.mock.calls[0] as unknown as [unknown, unknown];
    expect(args).toEqual({ name: "x" });
    // A plugin's own dispatch says nothing about a person or an assistant.
    expect(context).toEqual({ dispatchSource: "plugin" });
    expect(Object.isFrozen(context)).toBe(true);
  });

  it("validates assistantReach as the host does (#16751)", () => {
    const host = createMockHost();
    const handler = vi.fn() as unknown as Parameters<typeof host.registerAction>[1];
    expect(() =>
      host.registerAction({ ...sampleAction, assistantReach: "confirm-only" }, handler)
    ).toThrow(/needs danger "confirm"/);
    expect(() =>
      host.registerAction(
        { ...sampleAction, danger: "confirm", assistantReach: "always" as "confirm-only" },
        handler
      )
    ).toThrow(/assistantReach "always" is invalid/);
    expect(() =>
      host.registerAction(
        { ...sampleAction, danger: "confirm", assistantReach: "confirm-only" },
        handler
      )
    ).not.toThrow();
  });

  describe("registerAction validation", () => {
    it("rejects null/undefined/non-object descriptors", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          null as unknown as Parameters<typeof host.registerAction>[0],
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: descriptor must be an object");
      expect(() =>
        host.registerAction(
          undefined as unknown as Parameters<typeof host.registerAction>[0],
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor must be an object/);
      expect(() =>
        host.registerAction(
          "greet" as unknown as Parameters<typeof host.registerAction>[0],
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor must be an object/);
    });

    it("rejects non-function handlers", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          sampleAction,
          null as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: handler must be a function");
    });

    it("rejects missing or empty descriptor.id", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: "" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: descriptor.id must be a non-empty string");
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: undefined as unknown as string },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.id must be a non-empty string/);
    });

    it("rejects a descriptor.id that already starts with the plugin prefix", () => {
      const host = createMockHost({ pluginId: "daintree.hello" });
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: "daintree.hello.greet" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/must not include the plugin prefix/);
    });

    it("accepts a descriptor.id that merely contains the plugin id as a substring", () => {
      // Substring ≠ prefix: "hello.greet" against pluginId "daintree.hello"
      // is not a prefixed form, so the host namespaces it to
      // "daintree.hello.hello.greet". The real PluginService enforces the
      // startsWith check, not a containment check.
      const host = createMockHost({ pluginId: "daintree.hello" });
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: "hello.greet" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).not.toThrow();
      expect(host.registeredActions).toHaveLength(1);
    });

    it("accepts a descriptor.id where the FULL plugin id appears as a substring but not a prefix", () => {
      // Stronger than the "hello.greet" test: the entire plugin id
      // "daintree.hello" is contained in the descriptor id, but the id does
      // not start with the plugin prefix. Catches a regression to a
      // `includes(pluginId)` check, which would silently reject this case.
      const host = createMockHost({ pluginId: "daintree.hello" });
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: "x.daintree.hello.greet" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).not.toThrow();
      expect(host.registeredActions).toHaveLength(1);
    });

    it("rejects a namespaced id that violates the id-format regex", () => {
      // The production regex requires a dot in the namespaced id
      // (`{pluginId}.{actionId}`). "Bad Id" — when namespaced against
      // `daintree.hello` becomes `daintree.hello.Bad Id`, which contains a
      // space and uppercase middle characters that fail the regex.
      const host = createMockHost({ pluginId: "daintree.hello" });
      expect(() =>
        host.registerAction(
          { ...sampleAction, id: "Bad Id" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/is invalid/);
    });

    it("rejects a non-string/empty/whitespace-only title", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, title: "" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: descriptor.title must be a non-empty string");
      expect(() =>
        host.registerAction(
          { ...sampleAction, title: "   " },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.title must be a non-empty string/);
      expect(() =>
        host.registerAction(
          { ...sampleAction, title: 42 as unknown as string },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.title must be a non-empty string/);
    });

    it("rejects a non-string description", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, description: 42 as unknown as string },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: descriptor.description must be a string");
    });

    it("rejects a non-string/empty/whitespace-only category", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, category: "" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow("registerAction: descriptor.category must be a non-empty string");
      expect(() =>
        host.registerAction(
          { ...sampleAction, category: "   " },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.category must be a non-empty string/);
    });

    it("rejects an unknown kind", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, kind: "bogus" as unknown as "command" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.kind/);
    });

    it("rejects a danger outside the safe|confirm set", () => {
      const host = createMockHost();
      expect(() =>
        host.registerAction(
          { ...sampleAction, danger: "restricted" as unknown as "safe" },
          vi.fn() as unknown as Parameters<typeof host.registerAction>[1]
        )
      ).toThrow(/descriptor\.danger/);
    });
  });

  it("records registerHandler calls", async () => {
    const host = createMockHost();
    const handler = vi.fn();
    await host.registerHandler("ping", handler);
    expect(host.registeredHandlers).toHaveLength(1);
    expect(host.registeredHandlers[0]).toEqual({ channel: "ping", handler });
  });

  it("refuses a registerHandler channel with a colon, as the host does", () => {
    const host = createMockHost();
    const handler = vi.fn();
    expect(() => host.registerHandler("ledger:list", handler)).toThrow(
      "Plugin channel must not contain colons: ledger:list"
    );
    const schema = { args: z.null(), result: z.null() };
    expect(() => host.registerHandler("ledger:totals", schema, async () => null)).toThrow(
      "Plugin channel must not contain colons: ledger:totals"
    );
    expect(host.registeredHandlers).toEqual([]);
  });

  it("records broadcastToRenderer calls", async () => {
    const host = createMockHost();
    await host.broadcastToRenderer("evt", { foo: 1 });
    expect(host.broadcastCalls).toEqual([{ channel: "evt", payload: { foo: 1 } }]);
  });

  it("records showToast calls and rejects empty messages", async () => {
    const host = createMockHost();
    await host.showToast({ message: "hi", type: "info", durationMs: 100 });
    expect(host.shownToasts).toEqual([{ message: "hi", type: "info", durationMs: 100 }]);
    await expect(host.showToast({ message: "" })).rejects.toThrow(/non-empty/);
  });

  it("lists the Remote Hosts it was given, held to host:dispatch and an installed plugin (#16767)", async () => {
    const remoteHosts = [
      {
        hostId: "studio",
        name: "Studio",
        connection: "connected" as const,
        projects: [{ projectId: "p1", name: "beads" }],
      },
    ];
    const allowed = createMockHost({
      pluginId: "acme.demo",
      capabilities: ["host:dispatch"],
      remoteHosts,
    });
    await expect(allowed.remoteHosts.list()).resolves.toEqual(remoteHosts);

    const undeclared = createMockHost({ pluginId: "acme.demo", remoteHosts });
    await expect(undeclared.remoteHosts.list()).rejects.toThrow(/"host:dispatch"/);

    const projectPlugin = createMockHost({
      pluginId: "project__b6700c7a__acme.demo",
      capabilities: ["host:dispatch"],
      remoteHosts,
    });
    await expect(projectPlugin.remoteHosts.list()).rejects.toThrow(/only an installed plugin/);
  });

  it("keeps a host's launched agents apart from this machine's (#16767)", async () => {
    const host = createMockHost({
      pluginId: "acme.demo",
      capabilities: ["host:dispatch", "agent:input"],
      dispatch: async () => ({ ok: true, result: { launched: true, terminalId: "t-1" } }),
    });
    await host.dispatch(
      "agent.launch",
      { agentId: "claude" },
      { hostId: "studio", projectId: "p" }
    );

    await expect(host.agents.interrupt("t-1")).resolves.toEqual({ status: "not-found" });
    await expect(host.agents.interrupt("t-1", { hostId: "other" })).resolves.toEqual({
      status: "not-found",
    });
    await expect(host.agents.interrupt("t-1", { hostId: "studio" })).resolves.toMatchObject({
      status: "sent",
    });
    expect(host.agentInputCalls.at(-1)).toMatchObject({ terminalId: "t-1", hostId: "studio" });

    const undeclared = createMockHost({ pluginId: "acme.demo", capabilities: ["agent:input"] });
    await expect(
      undeclared.dispatch("worktree.list", {}, { hostId: "studio", projectId: "p" })
    ).rejects.toThrow(/"host:dispatch"/);
    await expect(undeclared.agents.submit("t-1", "go", { hostId: "studio" })).rejects.toThrow(
      /"host:dispatch"/
    );
  });

  it("records notify calls with a fresh id each (#13505)", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    const options = {
      title: "Run needs you",
      body: "Approve",
      actions: [{ id: "open", label: "Open", actionId: "acme.demo.openRun", args: { r: 1 } }],
      dedupeKey: "r1",
    };
    const first = await host.notify(options);
    const second = await host.notify({ title: "t", body: "b" });

    expect(first.id).not.toBe(second.id);
    expect(host.notifications).toEqual([
      { id: first.id, options },
      { id: second.id, options: { title: "t", body: "b" } },
    ]);
  });

  it("rejects notify options the real host would reject", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    const action = (id: string, actionId = `acme.demo.${id}`) => ({ id, label: id, actionId });

    await expect(host.notify({ title: "", body: "b" })).rejects.toThrow(/title/);
    await expect(
      host.notify({ title: "t", body: "b", actions: [action("a"), action("b"), action("c")] })
    ).rejects.toThrow(/at most 2/);
    await expect(
      host.notify({ title: "t", body: "b", actions: [action("a", "other.open")] })
    ).rejects.toThrow(/own actions/);
    await expect(
      host.notify({ title: "t", body: "b", actions: [action("a"), action("a")] })
    ).rejects.toThrow(/unique/);
    await expect(host.notify({ title: "t", body: "b", sound: true } as never)).rejects.toThrow(
      /unrecognized/
    );
    await expect(host.notify({ title: "t", body: "b", os: true })).rejects.toThrow(
      /PERMISSION_REQUIRED/
    );
    await expect(
      host.notify({ title: "t", body: "b", audience: "everyone" as "assistant" })
    ).rejects.toThrow(/audience/);
    expect(host.notifications).toEqual([]);
    // One marked for an assistant is a shape the real host takes (#18154).
    const marked = createMockHost({ pluginId: "acme.demo" });
    await marked.notify({ title: "t", body: "b", audience: "assistant" });
    expect(marked.notifications[0]?.options).toMatchObject({ audience: "assistant" });

    const withArgs = (args: unknown) =>
      host.notify({
        title: "t",
        body: "b",
        actions: [{ id: "a", label: "A", actionId: "acme.demo.a", args } as never],
      });
    await expect(withArgs([1])).rejects.toThrow(/args/);
    await expect(withArgs(new Date(0))).rejects.toThrow(/args/);
    await expect(withArgs({ text: "界".repeat(2000) })).rejects.toThrow(/args/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(withArgs(circular)).rejects.toThrow(/args/);
    await expect(
      host.notify({
        title: "t",
        body: "b",
        actions: [action("open"), { ...action("x"), id: " open " }],
      })
    ).rejects.toThrow(/unique/);

    const paging = createMockHost({ pluginId: "acme.demo", capabilities: ["notification:os"] });
    await expect(paging.notify({ title: "t", body: "b", os: true })).resolves.toEqual({
      id: expect.any(String),
    });
  });

  it("holds severity, delivery and target to the host's rules (#13818)", async () => {
    const host = createMockHost({ pluginId: "acme.demo", capabilities: ["notification:os"] });
    const retry = { id: "retry", label: "Retry", actionId: "acme.demo.retry" };

    await expect(host.notify({ title: "t", body: "b", severity: "error" })).rejects.toThrow(
      /exactly one action/
    );
    await expect(
      host.notify({
        title: "t",
        body: "b",
        severity: "error",
        actions: [retry, { ...retry, id: "again" }],
      })
    ).rejects.toThrow(/exactly one action/);
    await expect(
      host.notify({
        title: "t",
        body: "b",
        severity: "error",
        delivery: "passive",
        actions: [retry],
      })
    ).rejects.toThrow(/can't be passive/);
    await expect(
      host.notify({ title: "t", body: "b", delivery: "passive", os: true })
    ).rejects.toThrow(/can't page the OS/);
    await expect(
      host.notify({ title: "t", body: "b", severity: "fatal" as never })
    ).rejects.toThrow(/severity/);
    await expect(
      host.notify({ title: "t", body: "b", target: { panelId: "p", worktreeId: "w" } as never })
    ).rejects.toThrow(/target/);
    await expect(host.notify({ title: "t", body: "b", target: { panelId: "" } })).rejects.toThrow(
      /target/
    );
    expect(host.notifications).toEqual([]);

    await host.notify({ title: "t", body: "b", severity: "error", actions: [retry] });
    await host.notify({
      title: "t",
      body: "b",
      severity: "warning",
      delivery: "passive",
      target: { worktreeId: "/repo/feature" },
    });
    expect(host.notifications.map((n) => n.options.severity)).toEqual(["error", "warning"]);
  });

  it("rejects toast options the production schema would reject (#10617)", async () => {
    const host = createMockHost();
    // Message past the 2000-char cap.
    await expect(host.showToast({ message: "x".repeat(2001) })).rejects.toThrow(
      /showToast: invalid options/
    );
    // Unknown toast type.
    await expect(host.showToast({ message: "hi", type: "fatal" as never })).rejects.toThrow(
      /type:/
    );
    // durationMs out of bounds / non-integer.
    await expect(host.showToast({ message: "hi", durationMs: 0 })).rejects.toThrow(/durationMs:/);
    await expect(host.showToast({ message: "hi", durationMs: 60_001 })).rejects.toThrow(
      /durationMs:/
    );
    await expect(host.showToast({ message: "hi", durationMs: 1.5 })).rejects.toThrow(/durationMs:/);
    // Nothing recorded for any rejected call.
    expect(host.shownToasts).toEqual([]);
  });

  it("records invalidateFileDecorations calls", async () => {
    const host = createMockHost();
    await host.invalidateFileDecorations("hello:*");
    await host.invalidateFileDecorations("hello:active", ["/a", "/b"]);
    expect(host.invalidationCalls).toEqual([
      { scope: "hello:*", paths: undefined },
      { scope: "hello:active", paths: ["/a", "/b"] },
    ]);
  });

  it("records setPanelBadge calls, normalizing a cleared badge to null", async () => {
    const host = createMockHost();
    await host.setPanelBadge("panel-1", { kind: "label", text: "CI", color: "success" });
    await host.setPanelBadge("panel-1", null);
    expect(host.setPanelBadgeCalls).toEqual([
      { panelId: "panel-1", badge: { kind: "label", text: "CI", color: "success" } },
      { panelId: "panel-1", badge: null },
    ]);
  });

  it("records setContext calls and tracks the keys held, with the host's own cap (#13506)", async () => {
    const host = createMockHost();
    await host.setContext("needsYou", true);
    await host.setContext("view", "triage");
    await host.setContext("needsYou", null);
    expect(host.setContextCalls).toEqual([
      { key: "needsYou", value: true },
      { key: "view", value: "triage" },
      { key: "needsYou", value: null },
    ]);
    expect([...host.contextKeys]).toEqual([["view", "triage"]]);

    for (let i = host.contextKeys.size; i < PLUGIN_CONTEXT_KEYS_MAX; i++) {
      await host.setContext(`k${i}`, true);
    }
    const recorded = host.setContextCalls.length;
    await expect(host.setContext("overflow", true)).rejects.toThrow(/setContext: at most/);
    await expect(host.setContext("a.b", true)).rejects.toThrow(/setContext: key/);
    await expect(host.setContext("k", 3 as never)).rejects.toThrow(/setContext: value/);
    expect(host.setContextCalls).toHaveLength(recorded);
  });

  it("records setWorktreeCardStatus calls against the seeded worktrees (#13704)", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot, otherSnapshot] });
    await host.setWorktreeCardStatus("wt-1", { label: " 2 containers ", tooltip: "api, db" });
    await host.setWorktreeCardStatus("wt-2", { label: "stopped" });
    await host.setWorktreeCardStatus("wt-2", null);
    expect(host.setWorktreeCardStatusCalls).toEqual([
      { worktreeId: "wt-1", status: { label: "2 containers", tooltip: "api, db" } },
      { worktreeId: "wt-2", status: { label: "stopped" } },
      { worktreeId: "wt-2", status: null },
    ]);
    expect([...host.worktreeCardStatuses]).toEqual([
      ["wt-1", { label: "2 containers", tooltip: "api, db" }],
    ]);
  });

  it("records setWorktreeReviewChecks calls against the seeded worktrees (#13806)", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot, otherSnapshot] });
    await host.setWorktreeReviewChecks("wt-1", [
      { label: " 2 broken links ", severity: "warning", detail: "in docs" },
    ]);
    await host.setWorktreeReviewChecks("wt-2", [{ label: "ok", severity: "info" }]);
    await host.setWorktreeReviewChecks("wt-2", null);
    expect(host.setWorktreeReviewChecksCalls).toEqual([
      {
        worktreeId: "wt-1",
        checks: [{ label: "2 broken links", severity: "warning", detail: "in docs" }],
      },
      { worktreeId: "wt-2", checks: [{ label: "ok", severity: "info" }] },
      { worktreeId: "wt-2", checks: null },
    ]);
    expect([...host.worktreeReviewChecks.keys()]).toEqual(["wt-1"]);
  });

  it("setWorktreeReviewChecks rejects what the real host rejects, recording nothing (#13806)", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot] });
    await expect(
      host.setWorktreeReviewChecks("wt-9", [{ label: "x", severity: "info" }])
    ).rejects.toThrow(/"wt-9" is not a worktree this plugin can see/);
    await expect(
      host.setWorktreeReviewChecks("wt-1", [{ label: "x", severity: "blocker" } as never])
    ).rejects.toThrow(/setWorktreeReviewChecks: checks\[0\]\.severity/);
    expect(host.setWorktreeReviewChecksCalls).toEqual([]);
  });

  it("setTerminalStatus records calls for terminals agents.list names, with production's gates (#13802)", async () => {
    const pane = {
      terminalId: "term-1",
      title: "Claude",
      agentId: "claude",
      worktree: null,
      isFocused: true,
      canDraft: true,
    };
    const host = createMockHost({ agents: [pane] });
    await host.setTerminalStatus("term-1", { label: " INV-1 ", tooltip: "detail" });
    await host.setTerminalStatus("term-1", { label: "INV-2" });
    expect(host.setTerminalStatusCalls).toEqual([
      { terminalId: "term-1", status: { label: "INV-1", tooltip: "detail" } },
      { terminalId: "term-1", status: { label: "INV-2" } },
    ]);
    expect([...host.terminalStatuses]).toEqual([["term-1", { label: "INV-2" }]]);

    await host.setTerminalStatus("term-1", null);
    expect(host.terminalStatuses.size).toBe(0);
    await expect(host.setTerminalStatus("term-9", { label: "x" })).rejects.toThrow(
      /not a terminal this plugin can see/
    );
    await expect(host.setTerminalStatus("term-1", { label: "" })).rejects.toThrow(
      /setTerminalStatus: status.label/
    );
    const many = createMockHost({
      agents: Array.from({ length: 257 }, (_, i) => ({ ...pane, terminalId: `t-${i}` })),
    });
    for (let i = 0; i < 256; i++) await many.setTerminalStatus(`t-${i}`, { label: "x" });
    await expect(many.setTerminalStatus("t-256", { label: "x" })).rejects.toThrow(/at most 256/);
    await expect(many.setTerminalStatus("t-0", { label: "y" })).resolves.toBeUndefined();
    await expect(
      createMockHost({ agents: [pane], capabilities: ["agent:input"] }).setTerminalStatus(
        "term-1",
        {
          label: "x",
        }
      )
    ).rejects.toThrow(/PERMISSION_REQUIRED/);
  });

  it("setPanelActivity records reports with production's gates (#13820)", async () => {
    const host = createMockHost({ reportsActivityPanelIds: ["chat"] });
    await host.setPanelActivity("p1", { state: "working", reason: " Importing " });
    await host.setPanelActivity("p1", { state: "finished" });
    expect(host.setPanelActivityCalls).toEqual([
      { panelId: "p1", activity: { state: "working", reason: "Importing" } },
      { panelId: "p1", activity: { state: "finished" } },
    ]);
    expect([...host.panelActivity]).toEqual([["p1", { state: "finished" }]]);
    await host.setPanelActivity("p1", null);
    expect(host.panelActivity.size).toBe(0);

    await expect(host.setPanelActivity("p1", { state: "idle" } as never)).rejects.toThrow(
      /setPanelActivity: activity\.state/
    );
    host.simulatePanelLifecycleChange({
      panelId: "theirs",
      panelKindId: "other.chat",
      pluginId: "other",
      phase: "mounted",
    });
    await expect(host.setPanelActivity("theirs", { state: "working" })).rejects.toThrow(
      /belongs to another plugin/
    );
    host.simulatePanelLifecycleChange({
      panelId: "notes",
      panelKindId: "test.mock.notes",
      pluginId: "test.mock",
      phase: "mounted",
    });
    await expect(host.setPanelActivity("notes", { state: "working" })).rejects.toThrow(
      /does not declare reportsActivity/
    );
    await expect(
      createMockHost({ reportsActivityPanelIds: [] }).setPanelActivity("p", { state: "working" })
    ).rejects.toThrow(/none of this plugin's contributes\.panels/);

    const project = createMockHost({
      pluginId: "project__b6700c7a__acme.chat",
      reportsActivityPanelIds: ["chat"],
    });
    project.simulatePanelLifecycleChange({
      panelId: "mine",
      panelKindId: project.panelKindId("chat"),
      pluginId: "project__b6700c7a__acme.chat",
      phase: "mounted",
    });
    await expect(project.setPanelActivity("mine", { state: "waiting" })).resolves.toBeUndefined();

    const many = createMockHost();
    for (let i = 0; i < 256; i++) await many.setPanelActivity(`p${i}`, { state: "working" });
    await expect(many.setPanelActivity("p256", { state: "working" })).rejects.toThrow(
      /already reported on 256 panels/
    );
    await expect(many.setPanelActivity("p0", { state: "failed" })).resolves.toBeUndefined();
  });

  it("setWorktreeCardStatus keys a status by the snapshot id, whichever id is passed (#13704)", async () => {
    const host = createMockHost({
      worktrees: [{ ...sampleSnapshot, id: "/tmp/repo", worktreeId: "wt-stable" }],
    });
    await host.setWorktreeCardStatus("wt-stable", { label: "up" });
    expect([...host.worktreeCardStatuses.keys()]).toEqual(["/tmp/repo"]);
    expect(host.setWorktreeCardStatusCalls).toEqual([
      { worktreeId: "/tmp/repo", status: { label: "up" } },
    ]);
  });

  it("setWorktreeCardStatus rejects what the real host rejects, recording nothing (#13704)", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot] });
    await expect(host.setWorktreeCardStatus("wt-9", { label: "x" })).rejects.toThrow(
      /"wt-9" is not a worktree this plugin can see/
    );
    await expect(host.setWorktreeCardStatus("wt-1", { label: "" })).rejects.toThrow(
      /setWorktreeCardStatus: status.label/
    );
    host.simulateWorktreesResult({ status: "unavailable", reason: "workspace-unavailable" });
    await expect(host.setWorktreeCardStatus("wt-1", { label: "x" })).rejects.toThrow(
      /worktrees are unavailable/
    );
    expect(host.setWorktreeCardStatusCalls).toEqual([]);
  });

  it("setWorktreeCardStatus qualifies a command and refuses another namespace's (#13776)", async () => {
    const host = createMockHost({
      pluginId: "project__proj-a__acme.status",
      worktrees: [sampleSnapshot],
    });
    await host.setWorktreeCardStatus("wt-1", { label: "Draft", command: "acme.status.open" });
    expect([...host.worktreeCardStatuses]).toEqual([
      ["wt-1", { label: "Draft", command: "project__proj-a__acme.status.open" }],
    ]);
    await expect(
      host.setWorktreeCardStatus("wt-1", { label: "x", command: "acme.other.open" })
    ).rejects.toThrow(/setWorktreeCardStatus: status.command "acme.other.open" must be one of/);
    expect(host.setWorktreeCardStatusCalls).toHaveLength(1);
  });

  it("records setToolbarButtonBadge calls, normalizing a cleared badge to null (#13503)", async () => {
    const host = createMockHost();
    await host.setToolbarButtonBadge("needs", { kind: "label", text: "12", color: "warning" });
    await host.setToolbarButtonBadge("needs", null);
    expect(host.setToolbarButtonBadgeCalls).toEqual([
      { buttonId: "needs", badge: { kind: "label", text: "12", color: "warning" } },
      { buttonId: "needs", badge: null },
    ]);
  });

  it("setToolbarButtonBadge rejects what the real host rejects, recording nothing (#13503)", async () => {
    const host = createMockHost({ toolbarButtonIds: ["needs"] });
    await expect(host.setToolbarButtonBadge("", { kind: "dot" })).rejects.toThrow(
      /setToolbarButtonBadge: buttonId/
    );
    await expect(host.setToolbarButtonBadge("other", { kind: "dot" })).rejects.toThrow(
      /"other" is not one of this plugin's contributes\.toolbarButtons/
    );
    await expect(
      host.setToolbarButtonBadge("needs", { kind: "label", text: "TOOLONG" })
    ).rejects.toThrow(/^setToolbarButtonBadge: invalid badge — text:/);
    expect(host.setToolbarButtonBadgeCalls).toEqual([]);
  });

  it("records setToolbarButtonState calls, normalizing a cleared state to null (#13785)", async () => {
    const host = createMockHost();
    await host.setToolbarButtonState("sync", { pressed: true, tooltip: "Syncing on save" });
    await host.setToolbarButtonState("sync", null);
    expect(host.setToolbarButtonStateCalls).toEqual([
      { buttonId: "sync", state: { pressed: true, tooltip: "Syncing on save" } },
      { buttonId: "sync", state: null },
    ]);
  });

  it("setToolbarButtonState rejects what the real host rejects, recording nothing (#13785)", async () => {
    const host = createMockHost({ toolbarButtonIds: ["sync"] });
    await expect(host.setToolbarButtonState("", { pressed: true })).rejects.toThrow(
      /setToolbarButtonState: buttonId/
    );
    await expect(host.setToolbarButtonState("other", { pressed: true })).rejects.toThrow(
      /"other" is not one of this plugin's contributes\.toolbarButtons/
    );
    await expect(host.setToolbarButtonState("sync", { disabled: true })).rejects.toThrow(
      /needs a disabledReason/
    );
    await expect(
      host.setToolbarButtonState("sync", { disabledReason: "Sign in first" })
    ).rejects.toThrow(/only valid with disabled: true/);
    await expect(host.setToolbarButtonState("sync", { label: "Renamed" } as never)).rejects.toThrow(
      /label: unrecognized key/
    );
    await expect(host.setToolbarButtonState("sync", [] as never)).rejects.toThrow(
      /state must be an object/
    );
    await expect(host.setToolbarButtonState("sync", { tooltip: "x".repeat(201) })).rejects.toThrow(
      /tooltip: must be a non-empty string/
    );
    expect(host.setToolbarButtonStateCalls).toEqual([]);
  });

  it("setToolbarButtonState vets a menu as the real host does (#13786)", async () => {
    const host = createMockHost({ pluginId: "acme", toolbarButtonIds: ["sync"] });
    await host.setToolbarButtonState("sync", { menu: [{ actionId: "acme.pull" }] });
    await host.setToolbarButtonState("sync", { menu: [] });
    await expect(
      host.setToolbarButtonState("sync", { menu: [{ actionId: "other.run" }] })
    ).rejects.toThrow(/menu: .*own actions/);
    await expect(
      host.setToolbarButtonState("sync", {
        menu: Array.from({ length: 6 }, (_, i) => ({ actionId: `acme.cmd${i}` })),
      })
    ).rejects.toThrow(/menu: at most 5/);
    await expect(host.setToolbarButtonState("sync", { menu: null } as never)).rejects.toThrow(
      /menu: must be an array/
    );
    await expect(
      host.setToolbarButtonState("sync", { menu: [{ actionId: "acme.pull", args: 1 }] } as never)
    ).rejects.toThrow(/args: unrecognized key/);
    await expect(
      host.setToolbarButtonState("sync", { menu: [{ actionId: "acme.pull", label: " " }] })
    ).rejects.toThrow(/label: must be a non-empty string/);
    expect(host.setToolbarButtonStateCalls).toHaveLength(2);
  });

  it("records reloadPanel calls and answers from simulated lifecycle phases (#12610)", async () => {
    const host = createMockHost({ pluginId: "acme" });
    await expect(host.reloadPanel("p1")).resolves.toBe("not-mounted");

    host.simulatePanelLifecycleChange({
      panelId: "p1",
      panelKindId: "acme.dash",
      pluginId: "acme",
      phase: "mounted",
    });
    await expect(host.reloadPanel("p1")).resolves.toBe("scheduled");

    host.simulatePanelLifecycleChange({
      panelId: "p1",
      panelKindId: "acme.dash",
      pluginId: "acme",
      phase: "hidden",
    });
    await expect(host.reloadPanel("p1")).resolves.toBe("not-mounted");

    host.simulatePanelLifecycleChange({
      panelId: "p2",
      panelKindId: "other.dash",
      pluginId: "other",
      phase: "mounted",
    });
    await expect(host.reloadPanel("p2")).rejects.toThrow(/belongs to another plugin/);

    await expect(host.reloadPanel("")).rejects.toThrow(/panelId must be a non-empty string/);
    expect(host.reloadPanelCalls).toEqual(["p1", "p1", "p1", "p2"]);
  });

  it("lets a test decide the reloadPanel outcome", async () => {
    const host = createMockHost({ reloadPanel: () => "rate-limited" });
    await expect(host.reloadPanel("p1")).resolves.toBe("rate-limited");
    expect(host.reloadPanelCalls).toEqual(["p1"]);
  });

  it("records restartWorker answers, scheduled unless a test decides otherwise (#13410)", async () => {
    const host = createMockHost();
    await expect(host.restartWorker()).resolves.toBe("scheduled");
    const limited = createMockHost({ restartWorker: async () => "rate-limited" as const });
    await expect(limited.restartWorker()).resolves.toBe("rate-limited");
    expect(host.restartWorkerCalls).toEqual(["scheduled"]);
    expect(limited.restartWorkerCalls).toEqual(["rate-limited"]);
  });

  it("returns initial worktree snapshots", async () => {
    const host = createMockHost({
      activeWorktree: sampleSnapshot,
      worktrees: [sampleSnapshot],
    });
    expect(await host.getActiveWorktree()).toEqual(sampleSnapshot);
    expect(await host.getWorktrees()).toEqual([sampleSnapshot]);
  });

  it("derives an authoritative worktrees result from the seeded snapshots", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot] });
    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: "test-project",
      worktrees: [sampleSnapshot],
    });
  });

  it("can be driven to an unavailable result without disturbing the legacy getters", async () => {
    const host = createMockHost({
      // Both seeded, so the assertions below fail if the override stops driving
      // the legacy getters rather than passing on an already-null default.
      activeWorktree: sampleSnapshot,
      worktrees: [sampleSnapshot],
      worktreesResult: { status: "unavailable", reason: "scope-unresolved" },
    });
    expect(await host.getWorktreesResult()).toEqual({
      status: "unavailable",
      reason: "scope-unresolved",
    });
    // Coupled, as production is: one unavailable read cannot leave the legacy
    // getters handing back a list the real host would have flattened to [].
    expect(await host.getWorktrees()).toEqual([]);
    expect(await host.getActiveWorktree()).toBeNull();

    host.simulateWorktreesResult(null);
    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: "test-project",
      worktrees: [sampleSnapshot],
    });
    expect(await host.getWorktrees()).toEqual([sampleSnapshot]);
  });

  it("keeps the derived result in step with simulateWorktreesChange", async () => {
    const host = createMockHost({ worktrees: [sampleSnapshot] });
    host.simulateWorktreesChange([]);
    expect(await host.getWorktreesResult()).toEqual({
      status: "ok",
      projectId: "test-project",
      worktrees: [],
    });
  });

  it("delivers active-worktree updates and supports idempotent disposal", async () => {
    const host = createMockHost();
    const cb = vi.fn();
    const dispose = await host.onDidChangeActiveWorktree(cb);
    host.simulateActiveWorktreeChange(sampleSnapshot);
    host.simulateActiveWorktreeChange(null);
    expect(cb).toHaveBeenCalledTimes(2);
    dispose();
    dispose(); // no-op
    host.simulateActiveWorktreeChange(sampleSnapshot);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it("delivers worktree-set updates", async () => {
    const host = createMockHost();
    const cb = vi.fn();
    await host.onDidChangeWorktrees(cb);
    host.simulateWorktreesChange([sampleSnapshot]);
    expect(cb).toHaveBeenCalledWith([sampleSnapshot], {
      added: [sampleSnapshot.id],
      removed: [],
      changed: [],
    });
  });

  it("reports a custom title rename and clear as a changed worktree", async () => {
    const host = createMockHost();
    const cb = vi.fn();
    await host.onDidChangeWorktrees(cb);
    host.simulateWorktreesChange([sampleSnapshot]);
    host.simulateWorktreesChange([{ ...sampleSnapshot, customTitle: "Release prep" }]);
    host.simulateWorktreesChange([sampleSnapshot]);
    expect(cb.mock.calls.map(([, change]) => change.changed)).toEqual([
      [],
      [sampleSnapshot.id],
      [sampleSnapshot.id],
    ]);
  });

  it("delivers agent-state updates and reflects the last one in getAgentState", async () => {
    const host = createMockHost();
    const cb = vi.fn();
    const dispose = await host.onDidChangeAgentState(cb);
    const snapshot = {
      agentId: "a1",
      terminalId: "term-1",
      workspaceId: "project-1",
      state: "working" as const,
      previousState: "idle" as const,
      running: true,
      timestamp: 7,
    };
    host.simulateAgentStateChange(snapshot);
    expect(cb).toHaveBeenCalledWith(snapshot);
    expect(await host.getAgentState()).toEqual(snapshot);
    dispose();
    dispose(); // no-op
    host.simulateAgentStateChange({ ...snapshot, state: "idle", running: false });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("pushes a frozen wake to onDidWake subscribers and stops on dispose (#12175)", async () => {
    const host = createMockHost();
    const cb = vi.fn();
    const dispose = await host.onDidWake(cb);

    host.simulateSystemWake({ sleepDuration: 42_000, timestamp: 1234 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ sleepDuration: 42_000, timestamp: 1234 });
    expect(Object.isFrozen(cb.mock.calls[0]?.[0])).toBe(true);

    dispose();
    dispose(); // no-op
    host.simulateSystemWake({ sleepDuration: 1, timestamp: 2 });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  describe("onDidReceiveTerminalInput (#18528)", () => {
    const capabilities = ["terminal:input-provenance" as const];
    const typed = {
      terminalId: "term-1",
      workspaceId: "proj-a",
      kind: "submit" as const,
      source: "person" as const,
      timestamp: 3,
    };

    it("delivers frozen events through the production allowlist and stops on dispose", async () => {
      const host = createMockHost({ capabilities });
      const cb = vi.fn();
      const dispose = await host.onDidReceiveTerminalInput(cb);

      host.simulateTerminalInput({ ...typed, ...({ text: "secret" } as object) });
      expect(cb.mock.calls).toEqual([[typed]]);
      expect(Object.isFrozen(cb.mock.calls[0]?.[0])).toBe(true);

      dispose();
      dispose(); // no-op
      host.simulateTerminalInput(typed);
      expect(cb).toHaveBeenCalledTimes(1);
    });

    it("says an Enter met a dialog only with agent:read too (#18538)", async () => {
      const onDialog = { ...typed, dialogBeforeWrite: true as const };
      const both = createMockHost({ capabilities: [...capabilities, "agent:read"] });
      const alone = createMockHost({ capabilities });
      const told = vi.fn();
      const untold = vi.fn();
      await both.onDidReceiveTerminalInput(told);
      await alone.onDidReceiveTerminalInput(untold);

      both.simulateTerminalInput(onDialog);
      alone.simulateTerminalInput(onDialog);

      expect(told.mock.calls).toEqual([[onDialog]]);
      expect(untold.mock.calls).toEqual([[typed]]);
    });

    it("needs its own capability", () => {
      const host = createMockHost({ capabilities: ["agent:read", "terminal:read"] });
      expect(() => host.onDidReceiveTerminalInput(vi.fn())).toThrow(/PERMISSION_REQUIRED/);
    });

    it("scopes a project plugin to its own project", async () => {
      const host = createMockHost({ pluginId: "project__proj-a__acme.timer", capabilities });
      const cb = vi.fn();
      await host.onDidReceiveTerminalInput(cb);

      host.simulateTerminalInput({ ...typed, workspaceId: "proj-b" });
      host.simulateTerminalInput(typed);

      expect(cb.mock.calls).toEqual([[typed]]);
    });

    it("throws on a malformed event instead of delivering it", () => {
      const host = createMockHost({ capabilities });
      expect(() => host.simulateTerminalInput({ ...typed, kind: "typed" } as never)).toThrow(
        /well-formed/
      );
    });
  });

  describe("onDidChangeTerminalLifecycle (#13814)", () => {
    const spawned = {
      type: "spawned" as const,
      terminalId: "term-1",
      workspaceId: "proj-a",
      kind: "shell" as const,
      timestamp: 3,
    };

    it("delivers frozen events through the production allowlist and stops on dispose", async () => {
      const host = createMockHost();
      const cb = vi.fn();
      const dispose = await host.onDidChangeTerminalLifecycle(cb);

      host.simulateTerminalLifecycleChange({
        ...spawned,
        ...({ cwd: "/secret" } as object),
      });
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0]?.[0]).toEqual(spawned);
      expect(Object.isFrozen(cb.mock.calls[0]?.[0])).toBe(true);

      dispose();
      dispose(); // no-op
      host.simulateTerminalLifecycleChange(spawned);
      expect(cb).toHaveBeenCalledTimes(1);
    });

    it("rejects PERMISSION_REQUIRED without agent:read", () => {
      const host = createMockHost({ capabilities: [] });
      expect(() => host.onDidChangeTerminalLifecycle(vi.fn())).toThrow(/PERMISSION_REQUIRED/);
    });

    it("scopes a project plugin to its own project, failing closed", async () => {
      const host = createMockHost({ pluginId: "project__proj-a__acme.status" });
      const cb = vi.fn();
      await host.onDidChangeTerminalLifecycle(cb);

      host.simulateTerminalLifecycleChange({ ...spawned, workspaceId: "proj-b" });
      host.simulateTerminalLifecycleChange({
        type: "spawned",
        terminalId: "term-2",
        kind: "shell",
        timestamp: 4,
      });
      host.simulateTerminalLifecycleChange(spawned);

      expect(cb.mock.calls.map(([event]) => event.workspaceId)).toEqual(["proj-a"]);
    });

    it("throws on a malformed event instead of delivering it", async () => {
      const host = createMockHost();
      expect(() =>
        host.simulateTerminalLifecycleChange({ ...spawned, type: "exited" } as never)
      ).toThrow(/well-formed/);
    });
  });

  it("does not replay an earlier wake to a later onDidWake subscriber", async () => {
    const host = createMockHost();
    host.simulateSystemWake({ sleepDuration: 42_000, timestamp: 1234 });

    const cb = vi.fn();
    await host.onDidWake(cb);

    expect(cb).not.toHaveBeenCalled();
  });

  describe("registerForgeProvider", () => {
    it("replaces a prior registration with the same id (replace-by-id)", async () => {
      const host = createMockHost();
      const impl1 = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      const impl2 = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      await host.registerForgeProvider({ id: "ghe" }, impl1);
      await host.registerForgeProvider({ id: "ghe" }, impl2);
      expect(host.registeredForgeProviders).toHaveLength(1);
      expect(host.registeredForgeProviders[0]?.impl).toBe(impl2);
    });

    it("makes the prior disposer inert when the id is re-registered with a different impl", async () => {
      // Matches `unregisterForgeProviderImpl(pluginId, contributionId, expected)`
      // semantics: a stale disposer (captured against the first impl) must not
      // remove the second impl that has overwritten the slot.
      const host = createMockHost();
      const impl1 = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      const impl2 = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      const dispose1 = await host.registerForgeProvider({ id: "ghe" }, impl1);
      const dispose2 = await host.registerForgeProvider({ id: "ghe" }, impl2);
      dispose1(); // stale — should no-op
      expect(host.registeredForgeProviders).toHaveLength(1);
      expect(host.registeredForgeProviders[0]?.impl).toBe(impl2);
      dispose2(); // fresh — should remove
      expect(host.registeredForgeProviders).toHaveLength(0);
    });

    it("removes the active entry when the same impl is re-registered and the prior disposer fires", async () => {
      // Pinned case: if the second registration passes the same impl, the
      // identity guard's `currentImpl === capturedImpl` check matches and the
      // prior disposer does remove. This mirrors the production
      // `expected` argument's identity comparison, not a "newer wins" rule.
      const host = createMockHost();
      const impl = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      const dispose1 = await host.registerForgeProvider({ id: "ghe" }, impl);
      const dispose2 = await host.registerForgeProvider({ id: "ghe" }, impl);
      expect(host.registeredForgeProviders).toHaveLength(1);
      dispose1();
      expect(host.registeredForgeProviders).toHaveLength(0);
      // The second disposer is now stale (its identity-guard misses) — it
      // must be a no-op, not a throw.
      expect(() => dispose2()).not.toThrow();
      expect(host.registeredForgeProviders).toHaveLength(0);
    });

    it("disposer is idempotent (calling twice is a no-op)", async () => {
      const host = createMockHost();
      const impl = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      const dispose = await host.registerForgeProvider({ id: "ghe" }, impl);
      dispose();
      dispose();
      expect(host.registeredForgeProviders).toHaveLength(0);
    });

    it("rejects null/non-object descriptors", () => {
      const host = createMockHost();
      const impl = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      expect(() =>
        host.registerForgeProvider(
          null as unknown as Parameters<typeof host.registerForgeProvider>[0],
          impl
        )
      ).toThrow(/descriptor must be an object/);
      expect(() =>
        host.registerForgeProvider(
          "ghe" as unknown as Parameters<typeof host.registerForgeProvider>[0],
          impl
        )
      ).toThrow(/descriptor must be an object/);
    });

    it("rejects missing or empty descriptor.id", () => {
      const host = createMockHost();
      const impl = { parseRemote: vi.fn() } as unknown as Parameters<
        typeof host.registerForgeProvider
      >[1];
      expect(() => host.registerForgeProvider({ id: "" }, impl)).toThrow(
        "registerForgeProvider: descriptor.id must be a non-empty string"
      );
      // Boundary: "0" is a non-empty string and should be accepted — pins
      // against a `!descriptor.id` regression.
      expect(() => host.registerForgeProvider({ id: "0" }, impl)).not.toThrow();
    });

    it("rejects null/non-object impls", () => {
      const host = createMockHost();
      expect(() =>
        host.registerForgeProvider(
          { id: "ghe" },
          null as unknown as Parameters<typeof host.registerForgeProvider>[1]
        )
      ).toThrow(/impl must be an object/);
      expect(() =>
        host.registerForgeProvider(
          { id: "ghe" },
          "not-an-object" as unknown as Parameters<typeof host.registerForgeProvider>[1]
        )
      ).toThrow(/impl must be an object/);
    });
  });

  describe("mcp.registerTools", () => {
    const tool = (result: unknown) => ({
      description: "Lists rows.",
      inputSchema: { type: "object" as const },
      execute: vi.fn(() => result),
    });

    it("records the roster so a test can call a tool's execute directly", async () => {
      const host = createMockHost();
      const listRows = tool(["row"]);
      await host.mcp.registerTools("data", { list_rows: listRows });

      expect(host.registeredMcpTools).toHaveLength(1);
      const record = host.registeredMcpTools[0];
      expect(record?.endpointId).toBe("data");
      const caller = { credentialId: "c", projectId: "p", terminalId: "t" };
      const signal = new AbortController().signal;
      expect(record?.tools.list_rows?.execute({ q: 1 }, caller, signal)).toEqual(["row"]);
      expect(listRows.execute).toHaveBeenCalledWith({ q: 1 }, caller, signal);
    });

    it("replaces a roster per endpoint and makes the replaced disposer inert", async () => {
      const host = createMockHost();
      const disposeFirst = await host.mcp.registerTools("data", { first: tool(1) });
      const disposeSecond = await host.mcp.registerTools("data", { second: tool(2) });
      await host.mcp.registerTools("reports", { summary: tool(3) });

      disposeFirst();
      expect(host.registeredMcpTools.map((r) => Object.keys(r.tools))).toEqual([
        ["second"],
        ["summary"],
      ]);

      disposeSecond();
      expect(host.registeredMcpTools.map((r) => r.endpointId)).toEqual(["reports"]);
    });

    it("rejects an empty endpoint id and a tool without execute", () => {
      const host = createMockHost();
      expect(() => host.mcp.registerTools("", { list_rows: tool(1) })).toThrow(/endpointId/);
      expect(() =>
        host.mcp.registerTools("data", {
          list_rows: { description: "d", inputSchema: { type: "object" } } as never,
        })
      ).toThrow(/execute/);
      expect(host.registeredMcpTools).toHaveLength(0);
    });
  });

  describe("registerWorktreeSetupStep (#13807)", () => {
    it("records the handler so a test can run the step as the host would", async () => {
      const host = createMockHost();
      const handler = vi.fn(async () => undefined);
      await host.registerWorktreeSetupStep("provision-db", handler);

      const record = host.registeredWorktreeSetupSteps[0];
      expect(record?.stepId).toBe("provision-db");
      const context = {
        projectId: "p",
        worktreeId: "/wt",
        worktreePath: "/wt",
        branch: null,
        signal: new AbortController().signal,
      };
      await record?.handler(context);
      expect(handler).toHaveBeenCalledWith(context);
    });

    it("replaces by id, and a stale disposer leaves the replacement bound", async () => {
      const host = createMockHost();
      const first = vi.fn();
      const second = vi.fn();
      const disposeFirst = await host.registerWorktreeSetupStep("db", first);
      const disposeSecond = await host.registerWorktreeSetupStep("db", second);

      disposeFirst();
      expect(host.registeredWorktreeSetupSteps.map((r) => r.handler)).toEqual([second]);
      disposeSecond();
      expect(host.registeredWorktreeSetupSteps).toHaveLength(0);
    });

    it("rejects a missing id or a non-function handler", () => {
      const host = createMockHost();
      expect(() => host.registerWorktreeSetupStep("", vi.fn())).toThrow(/stepId/);
      expect(() => host.registerWorktreeSetupStep("db", {} as never)).toThrow(/handler/);
    });
  });

  describe("registerCloudProvider (#17351)", () => {
    it("records the binding so a test can call it, replacing by id with an inert prior disposer", async () => {
      const host = createMockHost();
      const impl = () => ({ validate: vi.fn(async () => ({ identity: null })) }) as never;
      const first = impl();
      const second = impl();
      const disposeFirst = await host.registerCloudProvider({ id: "ec2" }, first);
      const disposeSecond = await host.registerCloudProvider({ id: "ec2" }, second);
      expect(host.registeredCloudProviders).toHaveLength(1);
      disposeFirst();
      expect(host.registeredCloudProviders[0]?.impl).toBe(second);
      disposeSecond();
      expect(host.registeredCloudProviders).toHaveLength(0);
    });

    it("refuses what the real host refuses structurally", () => {
      const host = createMockHost();
      expect(() => host.registerCloudProvider({ id: "" }, {} as never)).toThrow(/descriptor.id/);
      expect(() => host.registerCloudProvider({ id: "ec2" }, null as never)).toThrow(/impl/);
    });
  });

  describe("registerWorktreeDeleteNotesProvider (#13805)", () => {
    it("records the binding so a test can ask it, replacing by id with an inert prior disposer", async () => {
      const host = createMockHost();
      const first = { provideNotes: vi.fn(async () => []) };
      const second = {
        provideNotes: vi.fn(async () => [{ severity: "info" as const, text: "hi" }]),
      };
      const disposeFirst = await host.registerWorktreeDeleteNotesProvider({ id: "notes" }, first);
      const disposeSecond = await host.registerWorktreeDeleteNotesProvider({ id: "notes" }, second);
      expect(host.registeredWorktreeDeleteNotesProviders).toHaveLength(1);
      disposeFirst();
      expect(host.registeredWorktreeDeleteNotesProviders[0]?.impl).toBe(second);
      disposeSecond();
      expect(host.registeredWorktreeDeleteNotesProviders).toHaveLength(0);
    });

    it("refuses what the real host refuses structurally", () => {
      const host = createMockHost();
      expect(() =>
        host.registerWorktreeDeleteNotesProvider({ id: "" }, { provideNotes: async () => [] })
      ).toThrow(/descriptor.id/);
      expect(() => host.registerWorktreeDeleteNotesProvider({ id: "n" }, {} as never)).toThrow(
        /provideNotes/
      );
    });
  });

  describe("registerFileDecorationProvider", () => {
    it("replaces a prior registration with the same id (replace-by-id)", async () => {
      const host = createMockHost();
      const impl1 = { provideDecorations: vi.fn(async () => ({})) };
      const impl2 = { provideDecorations: vi.fn(async () => ({})) };
      await host.registerFileDecorationProvider({ id: "hello" }, impl1);
      await host.registerFileDecorationProvider({ id: "hello" }, impl2);
      expect(host.registeredFileDecorationProviders).toHaveLength(1);
      expect(host.registeredFileDecorationProviders[0]?.impl).toBe(impl2);
    });

    it("makes the prior disposer inert when the id is re-registered with a different impl", async () => {
      const host = createMockHost();
      const impl1 = { provideDecorations: vi.fn(async () => ({})) };
      const impl2 = { provideDecorations: vi.fn(async () => ({})) };
      const dispose1 = await host.registerFileDecorationProvider({ id: "hello" }, impl1);
      const dispose2 = await host.registerFileDecorationProvider({ id: "hello" }, impl2);
      dispose1(); // stale — should no-op
      expect(host.registeredFileDecorationProviders).toHaveLength(1);
      expect(host.registeredFileDecorationProviders[0]?.impl).toBe(impl2);
      dispose2(); // fresh — should remove
      expect(host.registeredFileDecorationProviders).toHaveLength(0);
    });

    it("removes the active entry when the same impl is re-registered and the prior disposer fires", async () => {
      const host = createMockHost();
      const impl = { provideDecorations: vi.fn(async () => ({})) };
      const dispose1 = await host.registerFileDecorationProvider({ id: "hello" }, impl);
      const dispose2 = await host.registerFileDecorationProvider({ id: "hello" }, impl);
      expect(host.registeredFileDecorationProviders).toHaveLength(1);
      dispose1();
      expect(host.registeredFileDecorationProviders).toHaveLength(0);
      // The second disposer is now stale — must be a no-op, not a throw.
      expect(() => dispose2()).not.toThrow();
      expect(host.registeredFileDecorationProviders).toHaveLength(0);
    });

    it("disposer is idempotent (calling twice is a no-op)", async () => {
      const host = createMockHost();
      const impl = { provideDecorations: vi.fn(async () => ({})) };
      const dispose = await host.registerFileDecorationProvider({ id: "hello" }, impl);
      dispose();
      dispose();
      expect(host.registeredFileDecorationProviders).toHaveLength(0);
    });

    it("rejects null/non-object descriptors", () => {
      const host = createMockHost();
      const impl = { provideDecorations: vi.fn(async () => ({})) };
      expect(() =>
        host.registerFileDecorationProvider(
          null as unknown as Parameters<typeof host.registerFileDecorationProvider>[0],
          impl
        )
      ).toThrow(/descriptor must be an object/);
    });

    it("rejects missing or empty descriptor.id", () => {
      const host = createMockHost();
      const impl = { provideDecorations: vi.fn(async () => ({})) };
      expect(() => host.registerFileDecorationProvider({ id: "" }, impl)).toThrow(
        "registerFileDecorationProvider: descriptor.id must be a non-empty string"
      );
      // Boundary: "0" is a non-empty string and should be accepted.
      expect(() => host.registerFileDecorationProvider({ id: "0" }, impl)).not.toThrow();
    });

    it("rejects impls missing the provideDecorations function", () => {
      const host = createMockHost();
      expect(() =>
        host.registerFileDecorationProvider(
          { id: "hello" },
          {} as unknown as Parameters<typeof host.registerFileDecorationProvider>[1]
        )
      ).toThrow(/provideDecorations/);
      expect(() =>
        host.registerFileDecorationProvider({ id: "hello" }, {
          provideDecorations: "not a fn",
        } as unknown as Parameters<typeof host.registerFileDecorationProvider>[1])
      ).toThrow(/provideDecorations/);
    });

    it("rejects null/non-object impls", () => {
      const host = createMockHost();
      expect(() =>
        host.registerFileDecorationProvider(
          { id: "hello" },
          null as unknown as Parameters<typeof host.registerFileDecorationProvider>[1]
        )
      ).toThrow(/provideDecorations/);
    });
  });

  describe("settings", () => {
    it("round-trips values within the default user scope", async () => {
      const host = createMockHost();
      await host.settings.set("greeting", "world");
      expect(await host.settings.get<string>("greeting")).toBe("world");
    });

    it("isolates user and project scopes", async () => {
      const host = createMockHost({
        settings: { user: { mode: "alpha" }, project: { mode: "beta" } },
      });
      expect(await host.settings.get("mode", "user")).toBe("alpha");
      expect(await host.settings.get("mode", "project")).toBe("beta");
    });

    it("rejects undefined writes", async () => {
      const host = createMockHost();
      await expect(host.settings.set("k", undefined)).rejects.toThrow(/undefined/);
    });

    it("fires onDidChange only on value changes and respects disposal", async () => {
      const host = createMockHost();
      const cb = vi.fn();
      const dispose = await host.settings.onDidChange<string>("k", cb);
      await host.settings.set("k", "v1");
      await host.settings.set("k", "v1"); // unchanged → no fire
      await host.settings.set("k", "v2");
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb).toHaveBeenNthCalledWith(1, "v1");
      expect(cb).toHaveBeenNthCalledWith(2, "v2");
      dispose();
      await host.settings.set("k", "v3");
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it("scopes onDidChange subscriptions independently per scope", async () => {
      const host = createMockHost();
      const user = vi.fn();
      const project = vi.fn();
      await host.settings.onDidChange("k", user, "user");
      await host.settings.onDidChange("k", project, "project");
      await host.settings.set("k", "uv", "user");
      await host.settings.set("k", "pv", "project");
      expect(user).toHaveBeenCalledWith("uv");
      expect(user).not.toHaveBeenCalledWith("pv");
      expect(project).toHaveBeenCalledWith("pv");
    });

    // #10586: loose mode (no manifestSettings) keeps the silent "user" default;
    // manifest-aware mode resolves a key's declared scope on read.
    it("loose mode reads the user scope by default regardless of where a value is seeded", async () => {
      const host = createMockHost({
        settings: { user: {}, project: { ref: "from-project" } },
      });
      // No manifestSettings → a no-scope read targets "user", which is empty here.
      expect(await host.settings.get("ref")).toBeUndefined();
      expect(await host.settings.get("ref", "project")).toBe("from-project");
    });

    it("manifest-aware mode resolves a project-scoped key on a no-scope read", async () => {
      const host = createMockHost({
        settings: { project: { ref: "from-project" } },
        manifestSettings: [{ id: "ref", type: "string", scope: "project" }],
      });
      expect(await host.settings.get<string>("ref")).toBe("from-project");
    });

    it("manifest-aware mode throws when the explicit scope conflicts with the declaration", async () => {
      const host = createMockHost({
        settings: { project: { ref: "from-project" } },
        manifestSettings: [{ id: "ref", type: "string", scope: "project" }],
      });
      await expect(host.settings.get("ref", "user")).rejects.toThrow(
        /settings\.get: key "ref" is declared in "project" scope, not "user"/
      );
    });

    it("manifest-aware mode falls back to the caller scope for an undeclared key", async () => {
      const host = createMockHost({
        settings: { user: { loose: "u" }, project: { loose: "p" } },
        manifestSettings: [{ id: "ref", type: "string", scope: "project" }],
      });
      // "loose" isn't declared, so it keeps the supplied (or default) scope.
      expect(await host.settings.get("loose")).toBe("u");
      expect(await host.settings.get("loose", "project")).toBe("p");
    });
  });

  describe("settings.unset", () => {
    it("clears a declared key, notifies with the default, and lists a required key as missing", async () => {
      const host = createMockHost({
        settings: { user: { token: "t", region: "us" } },
        manifestSettings: [
          { id: "token", type: "secret", required: true },
          { id: "region", type: "string", default: "eu" },
        ],
      });
      const heard: unknown[] = [];
      await host.settings.onDidChange("token", (v) => heard.push(["token", v]));
      await host.settings.onDidChange("region", (v) => heard.push(["region", v]));

      await host.settings.unset("token");
      await host.settings.unset("region");
      await host.settings.unset("region");

      expect(heard).toEqual([
        ["token", undefined],
        ["region", "eu"],
      ]);
      expect(await host.settings.get("region")).toBe("eu");
      expect(await host.settings.missingRequired()).toEqual(["token"]);
    });

    it("lets a throwing subscriber fail neither the clear nor the others", async () => {
      const host = createMockHost({
        settings: { user: { token: "t" } },
        manifestSettings: [{ id: "token", type: "secret" }],
      });
      const heard: unknown[] = [];
      await host.settings.onDidChange("token", () => {
        throw new Error("boom");
      });
      await host.settings.onDidChange("token", (v) => heard.push(v));
      await expect(host.settings.unset("token")).resolves.toBeUndefined();
      expect(heard).toEqual([undefined]);
    });

    it("rejects an undeclared key and a conflicting scope", async () => {
      const host = createMockHost({
        manifestSettings: [{ id: "ref", type: "string", scope: "project" }],
      });
      await expect(host.settings.unset("nope")).rejects.toThrow(/not declared/);
      await expect(host.settings.unset("ref", "user")).rejects.toThrow(/declared in "project"/);
    });
  });

  describe("system.openExternal", () => {
    it("records the normalised https url and refuses everything else", async () => {
      const host = createMockHost();
      await host.system.openExternal("https://Example.com/a b");
      expect(host.systemOpenExternalCalls).toEqual(["https://example.com/a%20b"]);
      await expect(host.system.openExternal("http://example.com")).rejects.toThrow(/INVALID_URL/);
      expect(host.systemOpenExternalCalls).toHaveLength(1);
    });
  });

  describe("dispatch", () => {
    it("routes through registered action handler and records the call", async () => {
      const host = createMockHost({ pluginId: "daintree.hello" });
      await host.registerAction(sampleAction, async (args) => ({ echoed: args }));
      const result = await host.dispatch("daintree.hello.greet", { name: "ada" });
      expect(host.dispatchedActions).toEqual([
        { actionId: "daintree.hello.greet", args: { name: "ada" } },
      ]);
      expect(result).toEqual({ ok: true, result: { echoed: { name: "ada" } } });
    });

    it("returns NOT_FOUND for unregistered actions", async () => {
      const host = createMockHost();
      const result = await host.dispatch("unknown");
      expect(result).toEqual({
        ok: false,
        error: { code: "NOT_FOUND", message: "Action not found: unknown" },
      });
    });

    it("requires the plugin-id prefix when the host has one bound", async () => {
      const host = createMockHost({ pluginId: "daintree.hello" });
      await host.registerAction(sampleAction, async () => "ok");
      // Real host receives the fully-namespaced id; an unprefixed local id is
      // not a valid built-in action and must not silently resolve.
      const result = await host.dispatch("greet");
      expect(result.ok).toBe(false);
    });

    it("returns EXECUTION_ERROR when the handler throws", async () => {
      const host = createMockHost();
      await host.registerAction(sampleAction, async () => {
        throw new Error("boom");
      });
      const result = await host.dispatch("test.mock.greet");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("EXECUTION_ERROR");
        expect(result.error.message).toBe("boom");
      }
    });

    it("honors setDispatchResult overrides", async () => {
      const host = createMockHost();
      host.setDispatchResult("daintree.hello.greet", {
        ok: false,
        error: { code: "RESTRICTED", message: "nope" },
      });
      const result = await host.dispatch("daintree.hello.greet");
      expect(result).toEqual({
        ok: false,
        error: { code: "RESTRICTED", message: "nope" },
      });
    });

    it("uses a custom dispatch resolver when provided", async () => {
      const dispatch = vi.fn(async () => ({ ok: true as const, result: 42 }));
      const host = createMockHost({ dispatch });
      const result = await host.dispatch("anything", { x: 1 });
      expect(dispatch).toHaveBeenCalledWith("anything", { x: 1 });
      expect(result).toEqual({ ok: true, result: 42 });
    });

    it("records and forwards a dispatch target (#13119)", async () => {
      const dispatch = vi.fn(async () => ({ ok: true as const, result: 1 }));
      const host = createMockHost({ dispatch });
      await host.dispatch("agent.launch", { agentId: "claude" }, { projectId: "p-b" });
      expect(dispatch).toHaveBeenCalledWith(
        "agent.launch",
        { agentId: "claude" },
        { projectId: "p-b" }
      );
      expect(host.dispatchedActions.at(-1)).toEqual({
        actionId: "agent.launch",
        args: { agentId: "claude" },
        options: { projectId: "p-b" },
      });
    });
  });

  describe("actions catalog", () => {
    it("returns an empty catalog with no verdicts until seeded", async () => {
      const host = createMockHost();
      expect(await host.actions.list()).toEqual([]);
      expect(await host.actions.get("core.openFile")).toBeNull();
      expect(await host.actions.canDispatch("core.openFile")).toBe("restricted");
    });

    it("lists and looks up seeded entries", async () => {
      const host = createMockHost();
      host.seedActionCatalog([safeCatalogEntry, confirmCatalogEntry]);
      expect(await host.actions.list()).toEqual([safeCatalogEntry, confirmCatalogEntry]);
      expect(await host.actions.get("core.openFile")).toEqual(safeCatalogEntry);
      expect(await host.actions.get("core.deleteWorktree")).toEqual(confirmCatalogEntry);
      expect(await host.actions.get("core.missing")).toBeNull();
    });

    it("derives canDispatch from each entry's danger", async () => {
      const host = createMockHost();
      host.seedActionCatalog([safeCatalogEntry, confirmCatalogEntry]);
      expect(await host.actions.canDispatch("core.openFile")).toBe("ok");
      expect(await host.actions.canDispatch("core.deleteWorktree")).toBe("confirm");
      // Unknown id resolves restricted, never throws.
      expect(await host.actions.canDispatch("core.missing")).toBe("restricted");
    });

    it("replaces (does not merge) the catalog on each seed", async () => {
      const host = createMockHost();
      host.seedActionCatalog([safeCatalogEntry, confirmCatalogEntry]);
      host.seedActionCatalog([safeCatalogEntry]);
      expect(await host.actions.list()).toEqual([safeCatalogEntry]);
      expect(await host.actions.get("core.deleteWorktree")).toBeNull();
      // Seeding [] resets to empty.
      host.seedActionCatalog([]);
      expect(await host.actions.list()).toEqual([]);
    });
  });

  describe("storage worktree scope", () => {
    it("isolates values per active worktree across simulateActiveWorktreeChange", async () => {
      const host = createMockHost({ activeWorktree: sampleSnapshot });
      await host.storage.set("draft", "from-A", "worktree");
      expect(await host.storage.get("draft", "worktree")).toBe("from-A");

      // Switching worktrees re-points the worktree-scope store; the key from A
      // is invisible under B.
      host.simulateActiveWorktreeChange(otherSnapshot);
      expect(await host.storage.get("draft", "worktree")).toBeUndefined();
      await host.storage.set("draft", "from-B", "worktree");
      expect(await host.storage.get("draft", "worktree")).toBe("from-B");

      // Switching back restores A's value.
      host.simulateActiveWorktreeChange(sampleSnapshot);
      expect(await host.storage.get("draft", "worktree")).toBe("from-A");
    });

    it("seeds initial worktree-scope values into the active worktree", async () => {
      const host = createMockHost({
        activeWorktree: sampleSnapshot,
        storage: { worktree: { seeded: "value" } },
      });
      expect(await host.storage.get("seeded", "worktree")).toBe("value");
    });

    it("drops the worktree seed when no worktree is active at construction", async () => {
      // With no active worktree there is no target to seed; the value is not
      // smuggled into the first worktree activated later.
      const host = createMockHost({ storage: { worktree: { seeded: "value" } } });
      host.simulateActiveWorktreeChange(sampleSnapshot);
      expect(await host.storage.get("seeded", "worktree")).toBeUndefined();
    });

    it("throws on set when no worktree is active", async () => {
      const host = createMockHost();
      await expect(host.storage.set("k", "v", "worktree")).rejects.toThrow(
        /no active worktree — "worktree" scope has no target/
      );
    });

    it("resolves get to undefined and no-ops delete when no worktree is active", async () => {
      const host = createMockHost();
      expect(await host.storage.get("k", "worktree")).toBeUndefined();
      // delete is a no-op (resolves without throwing).
      await expect(host.storage.delete("k", "worktree")).resolves.toBeUndefined();
    });

    it("keeps onDidChange subscriptions alive across a worktree switch", async () => {
      const host = createMockHost({ activeWorktree: sampleSnapshot });
      const cb = vi.fn();
      await host.storage.onDidChange("draft", cb, "worktree");
      await host.storage.set("draft", "from-A", "worktree");
      expect(cb).toHaveBeenLastCalledWith("from-A");

      // The subscription survives the switch and fires for the new worktree.
      host.simulateActiveWorktreeChange(otherSnapshot);
      await host.storage.set("draft", "from-B", "worktree");
      expect(cb).toHaveBeenCalledTimes(2);
      expect(cb).toHaveBeenLastCalledWith("from-B");
    });
  });

  describe("process.spawn handle parity (#11871)", () => {
    /**
     * The widest handle shape, with every mode-specific method optional — the
     * view a runtime check needs, without reaching for `any`.
     */
    type MaybeWritableHandle = PluginProcessHandle & Partial<PluginPtyProcessHandle>;

    // The mock's handle shape is what a plugin's own tests assert against, so it
    // has to match the real host per mode — otherwise a plugin can "pass" a test
    // calling a method production would never have given it.
    it("gives pipe mode no writable input", async () => {
      const host = createMockHost();
      const handle: MaybeWritableHandle = await host.process.spawn("node", { args: ["x.js"] });
      expect(handle.write).toBeUndefined();
      expect(handle.resize).toBeUndefined();
    });

    it("gives duplex mode write but not resize", async () => {
      const host = createMockHost();
      const handle: MaybeWritableHandle = await host.process.spawn("codex", { mode: "duplex" });
      expect(typeof handle.write).toBe("function");
      expect(handle.resize).toBeUndefined();
    });

    it("gives pty mode both write and resize", async () => {
      const host = createMockHost();
      const handle: MaybeWritableHandle = await host.process.spawn("flutter", { mode: "pty" });
      expect(typeof handle.write).toBe("function");
      expect(typeof handle.resize).toBe("function");
    });

    it("records every spawn with the options it was given", async () => {
      const host = createMockHost();
      await host.process.spawn("codex", { mode: "duplex", args: ["app-server"] });
      await host.process.spawn("node");
      expect(host.spawnCalls).toEqual([
        { command: "codex", options: { mode: "duplex", args: ["app-server"] } },
        { command: "node", options: undefined },
      ]);
    });
  });

  describe("fs.watch", () => {
    it("fires every watcher covering the change, and only those", async () => {
      const host = createMockHost();
      const a = vi.fn();
      const b = vi.fn();
      const other = vi.fn();
      await host.fs.watch(["/repo"], a);
      await host.fs.watch(["/elsewhere", "/repo/"], b);
      await host.fs.watch(["/other"], other);
      host.simulateFsWatch("/repo/changed");
      expect(a).toHaveBeenCalledWith("/repo/changed");
      expect(b).toHaveBeenCalledWith("/repo/changed");
      expect(other).not.toHaveBeenCalled();
    });

    it("reaches a nested path only through a recursive watch", async () => {
      const host = createMockHost();
      const plain = vi.fn();
      const deep = vi.fn();
      await host.fs.watch(["/repo"], plain);
      await host.fs.watch(["/repo"], deep, { recursive: true });
      host.simulateFsWatch("/repo/cards/todo/a.md");
      expect(plain).not.toHaveBeenCalled();
      expect(deep).toHaveBeenCalledExactlyOnceWith("/repo/cards/todo/a.md");
    });

    it("coalesces a burst into one trailing callback with debounceMs", async () => {
      vi.useFakeTimers();
      try {
        const host = createMockHost();
        const cb = vi.fn();
        await host.fs.watch(["/repo"], cb, { debounceMs: 100 });
        host.simulateFsWatch("/repo/a");
        host.simulateFsWatch("/repo/b");
        vi.advanceTimersByTime(99);
        host.simulateFsWatch("/repo/c");
        expect(cb).not.toHaveBeenCalled();
        vi.advanceTimersByTime(100);
        expect(cb).toHaveBeenCalledExactlyOnceWith("/repo/c");
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a pending debounced callback on dispose", async () => {
      vi.useFakeTimers();
      try {
        const host = createMockHost();
        const cb = vi.fn();
        const dispose = await host.fs.watch(["/repo"], cb, { debounceMs: 100 });
        host.simulateFsWatch("/repo/a");
        dispose();
        vi.advanceTimersByTime(500);
        expect(cb).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("rejects malformed watch options, as the host does", async () => {
      const host = createMockHost();
      await expect(
        host.fs.watch(["/repo"], vi.fn(), { recursive: "yes" as unknown as boolean })
      ).rejects.toThrow(/recursive must be a boolean/);
      await expect(host.fs.watch(["/repo"], vi.fn(), { debounceMs: Infinity })).rejects.toThrow(
        /debounceMs/
      );
      await expect(host.fs.watch(["/repo"], vi.fn(), { debounceMs: -1 })).rejects.toThrow(
        /debounceMs/
      );
    });

    it("stops firing after the disposer runs, and is idempotent", async () => {
      const host = createMockHost();
      const cb = vi.fn();
      const dispose = await host.fs.watch(["/tmp"], cb);
      dispose();
      dispose(); // idempotent — no throw, no double-removal effect
      host.simulateFsWatch("/tmp/file.ts");
      expect(cb).not.toHaveBeenCalled();
    });

    it("throws if the abort signal is already aborted", async () => {
      const host = createMockHost();
      await expect(
        host.fs.watch(["/tmp"], vi.fn(), { signal: AbortSignal.abort() })
      ).rejects.toThrow();
    });

    it("rejects a non-function callback (matches production)", async () => {
      const host = createMockHost();
      await expect(host.fs.watch(["/tmp"], null as unknown as (p: string) => void)).rejects.toThrow(
        /callback must be a function/
      );
    });

    it("rejects an empty paths array (matches production)", async () => {
      const host = createMockHost();
      await expect(host.fs.watch([], vi.fn())).rejects.toThrow(/paths must be a non-empty array/);
    });

    it("propagates a throwing watcher callback", async () => {
      const host = createMockHost();
      await host.fs.watch(["/tmp"], () => {
        throw new Error("watcher boom");
      });
      expect(() => host.simulateFsWatch("/tmp/file.ts")).toThrow(/watcher boom/);
    });
  });
});

describe("createMockHost production-parity validation (#10617)", () => {
  it("setPanelBadge rejects an invalid panelId or badge shape", async () => {
    const host = createMockHost();
    await expect(host.setPanelBadge("", { kind: "dot" })).rejects.toThrow(/setPanelBadge: panelId/);
    await expect(host.setPanelBadge("p1", { kind: "bogus" } as never)).rejects.toThrow(
      /invalid badge/
    );
    // Label text past the 6-char cap is rejected (not truncated), matching prod.
    await expect(host.setPanelBadge("p1", { kind: "label", text: "TOOLONG" })).rejects.toThrow(
      /text:/
    );
    // A valid badge still records.
    await host.setPanelBadge("p1", { kind: "label", text: "CI" });
    expect(host.setPanelBadgeCalls).toEqual([
      { panelId: "p1", badge: { kind: "label", text: "CI" } },
    ]);
  });

  it("invalidateFileDecorations rejects an empty scope", async () => {
    const host = createMockHost();
    await expect(host.invalidateFileDecorations("")).rejects.toThrow(
      /invalidateFileDecorations: scope/
    );
    // A non-empty scope still records (the mock has no manifest model to gate on).
    await host.invalidateFileDecorations("hello:*");
    expect(host.invalidationCalls).toEqual([{ scope: "hello:*", paths: undefined }]);
  });

  it("rejects unknown keys on toast and badge options (production schemas are strict)", async () => {
    const host = createMockHost();
    await expect(host.showToast({ message: "hi", priority: "low" } as never)).rejects.toThrow(
      /unrecognized option/
    );
    await expect(host.setPanelBadge("p1", { kind: "dot", extra: true } as never)).rejects.toThrow(
      /unrecognized key/
    );
    expect(host.shownToasts).toEqual([]);
    expect(host.setPanelBadgeCalls).toEqual([]);
  });

  it("postToPanel and broadcastToRenderer reject colon-bearing channels", async () => {
    const host = createMockHost();
    await expect(host.postToPanel("bad:channel", null)).rejects.toThrow(/postToPanel: channel/);
    await expect(host.postToPanel("", null)).rejects.toThrow(/postToPanel: channel/);
    await expect(host.broadcastToRenderer("bad:channel", null)).rejects.toThrow(
      /broadcastToRenderer: channel/
    );
    // No invalid call was recorded.
    expect(host.postToPanelCalls).toEqual([]);
    expect(host.broadcastCalls).toEqual([]);
  });

  it("getAgentState rejects PERMISSION_REQUIRED without the agent:read capability", async () => {
    const host = createMockHost({ capabilities: [] });
    await expect(host.getAgentState()).rejects.toThrow(/PERMISSION_REQUIRED/);
  });

  it("getAgentState resolves when agent:read is declared", async () => {
    const host = createMockHost({ capabilities: ["agent:read"] });
    expect(await host.getAgentState()).toBeNull();
  });

  it("sendToActiveAgent rejects PERMISSION_REQUIRED without the agent:input capability", async () => {
    const host = createMockHost({ capabilities: ["agent:read"] });
    await expect(host.sendToActiveAgent("hello")).rejects.toThrow(/PERMISSION_REQUIRED/);
  });

  it("sendToActiveAgent rejects NO_ACTIVE_AGENT when no agent is active", async () => {
    const host = createMockHost({ hasActiveAgent: false });
    await expect(host.sendToActiveAgent("hello")).rejects.toThrow(/NO_ACTIVE_AGENT/);
  });

  it("sendToActiveAgent records a valid call with the default permissive capabilities", async () => {
    const host = createMockHost();
    await host.sendToActiveAgent("run it", { submit: true });
    expect(host.sentToActiveAgentCalls).toEqual([{ text: "run it", submit: true }]);
  });

  describe("input to launched agents (#14018)", () => {
    it("reaches an agent the plugin's own agent.launch started, and nothing else", async () => {
      const host = createMockHost({
        dispatch: async () => ({ ok: true, result: { launched: true, terminalId: "t-mine" } }),
      });
      await host.dispatch("agent.launch", { agentId: "claude" });

      await expect(host.agents.submit("t-mine", "/compact")).resolves.toEqual({
        status: "sent",
      });
      await expect(host.agents.sendKeys("t-mine", { keys: ["Down", "Enter"] })).resolves.toEqual({
        status: "sent",
        keys: ["Down", "Enter"],
      });
      await expect(host.agents.interrupt("t-users")).resolves.toEqual({ status: "not-found" });
      expect(host.agentInputCalls.map((c) => [c.method, c.terminalId, c.result.status])).toEqual([
        ["submit", "t-mine", "sent"],
        ["sendKeys", "t-mine", "sent"],
        ["interrupt", "t-users", "not-found"],
      ]);
    });

    it("counts no launch that started no agent", async () => {
      const host = createMockHost({
        dispatch: async () => ({ ok: true, result: { launched: false, terminalId: "gate" } }),
      });
      await host.dispatch("agent.launch", { agentId: "claude" });
      await expect(host.agents.interrupt("gate")).resolves.toEqual({ status: "not-found" });
    });

    it("counts no launch that named its own panel id, as production", async () => {
      const host = createMockHost({
        dispatch: async () => ({ ok: true, result: { launched: true, terminalId: "chosen" } }),
      });
      await host.dispatch("agent.launch", { agentId: "claude", requestedId: "chosen" });
      await expect(host.agents.interrupt("chosen")).resolves.toEqual({ status: "not-found" });
    });

    it("rejects a sparse key list, as production", async () => {
      const host = createMockHost();
      host.simulateAgentLaunched("t-1");
      await expect(host.agents.sendKeys("t-1", { keys: new Array<string>(1) })).rejects.toThrow(
        /agents\.sendKeys/
      );
    });

    it("lets a test mark an agent as launched", async () => {
      const host = createMockHost();
      host.simulateAgentLaunched("t-1");
      await expect(host.agents.interrupt("t-1")).resolves.toEqual({
        status: "sent",
        cancelKey: "advertised",
      });
    });

    it("gates on agent:input and validates like production", async () => {
      const denied = createMockHost({ capabilities: ["agent:read"] });
      await expect(denied.agents.interrupt("t-1")).rejects.toThrow(/PERMISSION_REQUIRED/);

      const host = createMockHost();
      host.simulateAgentLaunched("t-1");
      await expect(host.agents.submit("t-1", "  ")).rejects.toThrow(/non-empty/);
      await expect(host.agents.sendKeys("t-1", { keys: ["Ctrl+C"] })).rejects.toThrow(
        /agents\.sendKeys/
      );
      await expect(
        host.agents.sendKeys("t-1", { keys: ["Enter"], choose: "Yes" } as never)
      ).rejects.toThrow(/exactly one/);
      await expect(host.agents.interrupt("")).rejects.toThrow(/terminalId/);
      expect(host.agentInputCalls).toEqual([]);
    });
  });

  describe("agent handoff", () => {
    const panes = [
      {
        terminalId: "t-1",
        title: "Claude: auth",
        agentId: "claude",
        worktree: { id: "wt-1", name: "main" },
        isFocused: true,
        canDraft: true,
      },
      {
        terminalId: "t-2",
        title: "Codex: docs",
        agentId: "codex",
        worktree: null,
        isFocused: false,
        canDraft: false,
        draftRefusal: "input-locked" as const,
      },
    ];

    it("agents.list gates on agent:read and reports the configured panes", async () => {
      await expect(createMockHost({ capabilities: ["agent:input"] }).agents.list()).rejects.toThrow(
        /PERMISSION_REQUIRED/
      );
      const host = createMockHost({ agents: panes });
      await expect(host.agents.list()).resolves.toEqual(
        panes.map((pane) => ({ ...pane, launchedByThisPlugin: false }))
      );
      host.simulateAgentsChange([]);
      await expect(host.agents.list()).resolves.toEqual([]);
    });

    it("agents.list marks the panes this plugin launched, as production (#16845)", async () => {
      const host = createMockHost({
        agents: panes,
        dispatch: async () => ({ ok: true, result: { launched: true, terminalId: "t-2" } }),
      });
      host.simulateAgentLaunched("t-1");
      const launched = async () =>
        (await host.agents.list()).filter((p) => p.launchedByThisPlugin).map((p) => p.terminalId);
      await expect(launched()).resolves.toEqual(["t-1"]);
      await host.dispatch("agent.launch", { agentId: "codex" });
      await expect(launched()).resolves.toEqual(["t-1", "t-2"]);
    });

    it("agents.listAll and onDidChangeAllAgents mirror production's gates and shape", async () => {
      await expect(
        createMockHost({ capabilities: ["agent:input"] }).agents.listAll()
      ).rejects.toThrow(/PERMISSION_REQUIRED/);
      const projectHost = createMockHost({ pluginId: `project__${"a".repeat(64)}__acme.board` });
      await expect(projectHost.agents.listAll()).rejects.toThrow(/project plugin/);
      expect(() => projectHost.onDidChangeAllAgents(() => {})).toThrow(/project plugin/);

      const host = createMockHost();
      await expect(host.agents.listAll()).resolves.toEqual({
        agents: [],
        degraded: false,
        lastSuccessfulAt: 0,
      });

      const received: unknown[] = [];
      const dispose = await host.onDidChangeAllAgents((s) => received.push(s), { debounceMs: 0 });
      expect(host.subscriptionOptions.at(-1)).toEqual({ kind: "all-agents", debounceMs: 0 });

      host.simulateAllAgentsChange({
        agents: [
          {
            workspaceId: "12345678-1234-4abc-8def-123456789abc",
            workspaceKind: "project",
            terminalId: "t-1",
            observedState: "waiting",
            cwd: "/leak",
          } as never,
        ],
        degraded: false,
        lastSuccessfulAt: 9,
      });
      const listed = await host.agents.listAll();
      expect(listed.agents).toEqual([
        {
          workspaceId: "12345678-1234-4abc-8def-123456789abc",
          workspaceKind: "scratch",
          terminalId: "t-1",
          observedState: "waiting",
        },
      ]);
      expect(Object.isFrozen(listed.agents[0])).toBe(true);
      expect(received).toEqual([listed]);

      dispose();
      dispose();
      host.simulateAllAgentsChange({ agents: [], degraded: true, lastSuccessfulAt: null });
      expect(received).toHaveLength(1);

      // The same callback twice is two subscriptions; disposing one keeps the other.
      const twice = vi.fn();
      const first = await host.onDidChangeAllAgents(twice);
      await host.onDidChangeAllAgents(twice);
      first();
      host.simulateAllAgentsChange({ agents: [], degraded: false, lastSuccessfulAt: 1 });
      expect(twice).toHaveBeenCalledTimes(1);
    });

    it("agents.snapshot mirrors production's gates, coverage and launch record", async () => {
      const PROJECT_PLUGIN = `project__${"a".repeat(64)}__acme.board`;
      await expect(
        createMockHost({ pluginId: PROJECT_PLUGIN, capabilities: ["agent:input"] }).agents
          .snapshot!()
      ).rejects.toThrow(/PERMISSION_REQUIRED:.*agent:read/);
      await expect(createMockHost().agents.snapshot!()).rejects.toThrow(
        /PERMISSION_REQUIRED:.*project plugin/
      );
      await expect(createMockHost({ capabilities: [] }).agents.snapshot!()).rejects.toThrow(
        /PERMISSION_REQUIRED:.*agent:read/
      );

      const seeded = createMockHost({
        pluginId: PROJECT_PLUGIN,
        projectAgents: { coverage: "complete", agents: [{ terminalId: "t-9", agentId: "codex" }] },
      });
      await expect(seeded.agents.snapshot!()).resolves.toEqual({
        coverage: "complete",
        agents: [{ terminalId: "t-9", agentId: "codex", launchedByThisPlugin: false }],
      });
      seeded.simulateProjectAgentsChange({ coverage: "complete", agents: null as never });
      await expect(seeded.agents.snapshot!()).resolves.toEqual({
        coverage: "unavailable",
        agents: [],
      });
      seeded.simulateProjectAgentsChange({ coverage: "complete", agents: [null as never] });
      await expect(seeded.agents.snapshot!()).resolves.toEqual({ coverage: "partial", agents: [] });

      const host = createMockHost({ pluginId: PROJECT_PLUGIN, agents: panes });
      await expect(host.agents.snapshot!()).resolves.toEqual({ coverage: "complete", agents: [] });

      host.simulateAgentLaunched("t-2");
      host.simulateProjectAgentsChange({
        coverage: "partial",
        agents: [
          { terminalId: "t-1", agentId: "claude", cwd: "/leak" } as never,
          { terminalId: "t-2", worktreeId: "wt-1", observedState: "waiting" },
        ],
      });
      const partial = await host.agents.snapshot!();
      expect(partial).toEqual({
        coverage: "partial",
        agents: [
          { terminalId: "t-1", agentId: "claude", launchedByThisPlugin: false },
          {
            terminalId: "t-2",
            worktreeId: "wt-1",
            observedState: "waiting",
            launchedByThisPlugin: true,
          },
        ],
      });
      expect(Object.isFrozen(partial)).toBe(true);
      expect(Object.isFrozen(partial.agents[0])).toBe(true);
      // Its own inventory: the panes `agents.list()` reports don't move it.
      host.simulateAgentsChange([]);
      expect((await host.agents.snapshot!()).agents).toHaveLength(2);

      host.simulateProjectAgentsChange({
        coverage: "unavailable",
        agents: [{ terminalId: "t-1" }],
      });
      await expect(host.agents.snapshot!()).resolves.toEqual({
        coverage: "unavailable",
        agents: [],
      });
    });

    it("reports a seeded band and Canopy note, quoting Canopy only with terminal:read", async () => {
      const canopy = { readAt: 5, ask: "question" as const, quote: "Which branch?" };
      const placed = { ...panes[0]!, band: "needs-you" as const, canopy };
      const run = {
        workspaceId: "12345678-1234-4abc-8def-123456789abc",
        workspaceKind: "scratch" as const,
        terminalId: "t-1",
        band: "needs-you" as const,
        canopy: { ...canopy, seen: false } as typeof canopy,
      };
      const seed = { agents: [run], degraded: false, lastSuccessfulAt: 1 };

      const reader = createMockHost({
        capabilities: ["agent:read", "terminal:read"],
        agents: [placed],
        allAgents: seed,
      });
      expect((await reader.agents.list())[0]).toMatchObject({ band: "needs-you", canopy });
      const listed = (await reader.agents.listAll()).agents[0]!;
      expect(listed.canopy).toEqual(canopy);
      expect(Object.isFrozen(listed.canopy)).toBe(true);

      const blind = createMockHost({ agents: [placed] });
      const pane = (await blind.agents.list())[0]!;
      expect(pane.band).toBe("needs-you");
      expect(pane.canopy).toEqual({ readAt: 5, ask: "question" });
      const pushed: unknown[] = [];
      await blind.onDidChangeAllAgents((s) => pushed.push(s), { debounceMs: 0 });
      blind.simulateAllAgentsChange(seed);
      const blindRun = (await blind.agents.listAll()).agents[0]!;
      expect(blindRun.band).toBe("needs-you");
      expect(blindRun.canopy).toEqual({ readAt: 5, ask: "question" });
      expect(pushed).toHaveLength(1);
    });

    it("onDidChangeFocusedPanel gates, replays and dedupes like production", async () => {
      expect(() => createMockHost().onDidChangeFocusedPanel(() => {})).toThrow(
        /PERMISSION_REQUIRED:.*panel:focus-read/
      );

      const host = createMockHost({
        capabilities: ["panel:focus-read"],
        focusedPanel: { kind: "diff", agent: false, worktreeId: "wt-1" },
      });
      const received: unknown[] = [];
      const dispose = await host.onDidChangeFocusedPanel((f) => received.push(f));
      expect(host.subscriptionOptions.at(-1)).toEqual({ kind: "focused-panel", debounceMs: 250 });
      await Promise.resolve();
      expect(received).toEqual([{ kind: "diff", agent: false, worktreeId: "wt-1" }]);

      host.simulateFocusedPanelChange({ kind: "acme.view", agent: true, worktreeId: "w" } as never);
      host.simulateFocusedPanelChange({ kind: "plugin", agent: false, worktreeId: "w" });
      expect(received).toEqual([
        { kind: "diff", agent: false, worktreeId: "wt-1" },
        { kind: "plugin", agent: false, worktreeId: "w" },
      ]);
      expect(Object.isFrozen(received[1])).toBe(true);

      dispose();
      host.simulateFocusedPanelChange({ kind: null, agent: false, worktreeId: null });
      expect(received).toHaveLength(2);
    });

    it("onDidChangeFocusedPanel passes the observation like production", async () => {
      const host = createMockHost({
        capabilities: ["panel:focus-read"],
        focusedPanel: { kind: "diff", agent: false, worktreeId: "wt-1" },
      });
      const received: unknown[] = [];
      await host.onDidChangeFocusedPanel((_f, o) => received.push(o));
      await Promise.resolve();
      host.simulateFocusedPanelChange({ kind: "file", agent: false, worktreeId: "w" }, 40);
      host.simulateFocusedPanelChange({ kind: "file", agent: false, worktreeId: "w" }, 60);

      expect(received).toEqual([
        { initial: true, observedAt: null },
        { initial: false, observedAt: 40 },
      ]);
      expect(Object.isFrozen(received[1])).toBe(true);
    });

    it("onDidChangeFocusedPanel replays the found focus with no time when the same focus is simulated first", async () => {
      const host = createMockHost({
        capabilities: ["panel:focus-read"],
        focusedPanel: { kind: "diff", agent: false, worktreeId: "wt-1" },
      });
      const received: unknown[] = [];
      const subscribed = host.onDidChangeFocusedPanel((f, o) => received.push([f, o]));
      host.simulateFocusedPanelChange({ kind: "diff", agent: false, worktreeId: "wt-1" }, 40);
      await subscribed;
      await Promise.resolve();

      expect(received).toEqual([
        [
          { kind: "diff", agent: false, worktreeId: "wt-1" },
          { initial: true, observedAt: null },
        ],
      ]);
    });

    it("onDidChangeFocusedPanel delivers a change simulated before the replay as the first, timed delivery", async () => {
      const host = createMockHost({ capabilities: ["panel:focus-read"] });
      const received: unknown[] = [];
      const subscribed = host.onDidChangeFocusedPanel((f, o) => received.push([f.kind, o]));
      host.simulateFocusedPanelChange({ kind: "file", agent: false, worktreeId: "w" }, 40);
      await subscribed;
      await Promise.resolve();

      expect(received).toEqual([["file", { initial: true, observedAt: 40 }]]);
    });

    it("onDidChangeFocusedPanel never delivers the retired portal kind to an installed plugin", async () => {
      const host = createMockHost({
        capabilities: ["panel:focus-read"],
        focusedPanel: { kind: "portal", agent: false, worktreeId: "w" },
      });
      const received: unknown[] = [];
      await host.onDidChangeFocusedPanel((f) => received.push(f));
      await Promise.resolve();
      host.simulateFocusedPanelChange({ kind: "file", agent: false, worktreeId: "w" });
      host.simulateFocusedPanelChange({ kind: "portal", agent: false, worktreeId: "w" });

      expect(received).toEqual([
        { kind: null, agent: false, worktreeId: null },
        { kind: "file", agent: false, worktreeId: "w" },
        { kind: null, agent: false, worktreeId: null },
      ]);
    });

    it("onDidChangeFocusedPanel reads the retired portal kind as no panel and survives a throw", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const host = createMockHost({
        pluginId: `project__${"a".repeat(64)}__acme.board`,
        capabilities: ["panel:focus-read"],
        focusedPanel: { kind: "portal", agent: false, worktreeId: null },
      });
      const received: unknown[] = [];
      await host.onDidChangeFocusedPanel((f) => {
        received.push(f);
        throw new Error("boom");
      });
      await Promise.resolve();
      host.simulateFocusedPanelChange({ kind: "file", agent: false, worktreeId: "w" });
      host.simulateFocusedPanelChange({ kind: "portal", agent: false, worktreeId: "w" });

      expect(received).toEqual([
        { kind: null, agent: false, worktreeId: null },
        { kind: "file", agent: false, worktreeId: "w" },
        { kind: null, agent: false, worktreeId: null },
      ]);
      expect(errors).toHaveBeenCalled();

      // An async listener's rejection is caught too, not left unhandled.
      errors.mockClear();
      const asyncHost = createMockHost({ capabilities: ["panel:focus-read"] });
      await asyncHost.onDidChangeFocusedPanel(async () => {
        throw new Error("async boom");
      });
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(errors).toHaveBeenCalledTimes(1);
      errors.mockRestore();
    });

    it("onDidChangeProjectPresence replays every open project to an installed plugin", async () => {
      const alpha = "a".repeat(64);
      const beta = "b".repeat(64);
      const host = createMockHost({
        capabilities: [],
        projectPresence: [
          { projectId: alpha, state: "foreground" },
          { projectId: beta, state: "background" },
        ],
      });
      const received: unknown[] = [];
      const dispose = await host.onDidChangeProjectPresence((p) => received.push(p));
      expect(host.subscriptionOptions.at(-1)).toEqual({
        kind: "project-presence",
        debounceMs: 100,
      });
      await Promise.resolve();
      expect(received).toEqual([
        { projectId: alpha, state: "foreground" },
        { projectId: beta, state: "background" },
      ]);

      host.simulateProjectPresenceChange({ projectId: alpha, state: "foreground" });
      host.simulateProjectPresenceChange({ projectId: beta, state: "closed" });
      // Never seen open, so never told it closed.
      host.simulateProjectPresenceChange({ projectId: "c".repeat(64), state: "closed" });
      expect(received.slice(2)).toEqual([{ projectId: beta, state: "closed" }]);
      expect(Object.isFrozen(received[2])).toBe(true);

      dispose();
      host.simulateProjectPresenceChange({ projectId: alpha, state: "background" });
      expect(received).toHaveLength(3);

      // A close drops the project from a later subscription's replay.
      const later: unknown[] = [];
      await host.onDidChangeProjectPresence((p) => later.push(p));
      await Promise.resolve();
      expect(later).toEqual([{ projectId: alpha, state: "background" }]);
      expect(() =>
        host.simulateProjectPresenceChange({ projectId: alpha, state: "minimised" } as never)
      ).toThrow(/simulateProjectPresenceChange/);
    });

    it("onDidChangeProjectPresence never shows an installed plugin a scratch", async () => {
      const scratch = "11111111-2222-4333-8444-555555555555";
      const host = createMockHost({
        projectPresence: [{ projectId: scratch, state: "foreground" }],
      });
      const received: unknown[] = [];
      await host.onDidChangeProjectPresence((p) => received.push(p));
      await Promise.resolve();
      host.simulateProjectPresenceChange({ projectId: scratch, state: "background" });

      expect(received).toEqual([]);
    });

    it("onDidChangeProjectPresence shows a project plugin its own project only", async () => {
      const own = "a".repeat(64);
      const host = createMockHost({ pluginId: `project__${own}__acme.board` });
      const received: unknown[] = [];
      await host.onDidChangeProjectPresence((p) => received.push(p));
      await Promise.resolve();

      host.simulateProjectPresenceChange({ projectId: "b".repeat(64), state: "foreground" });
      host.simulateProjectPresenceChange({ projectId: own, state: "background" });
      host.simulateProjectPresenceChange({ projectId: own, state: "closed" });

      expect(received).toEqual([
        { projectId: own, state: "foreground" },
        { projectId: own, state: "background" },
        { projectId: own, state: "closed" },
      ]);

      const unlisted = createMockHost({
        pluginId: `project__${own}__acme.board`,
        projectPresence: [],
      });
      const replay: unknown[] = [];
      await unlisted.onDidChangeProjectPresence((p) => replay.push(p));
      await Promise.resolve();
      expect(replay).toEqual([{ projectId: own, state: "closed" }]);
    });

    it("sendToAgent gates on agent:input and validates like production", async () => {
      await expect(
        createMockHost({ capabilities: ["agent:read"] }).sendToAgent("x")
      ).rejects.toThrow(/PERMISSION_REQUIRED/);
      const host = createMockHost({ agents: panes });
      await expect(host.sendToAgent("  ")).rejects.toThrow(/non-empty/);
      await expect(host.sendToAgent("x", { title: "t".repeat(121) })).rejects.toThrow(/limit/);
      await expect(host.sendToAgent("x", { terminalId: "" })).rejects.toThrow(/terminalId/);
      await expect(host.sendToAgent("x", { worktreeId: "w".repeat(513) })).rejects.toThrow(
        /worktreeId/
      );
      await expect(host.sendToAgent("x", { terminalId: "t".repeat(512) })).resolves.toEqual({
        status: "refused",
        reason: "unknown-terminal",
      });
      expect(host.sentToAgentCalls).toHaveLength(1);
    });

    it("sendToAgent drafts into a named pane, and refuses one that cannot take it", async () => {
      const host = createMockHost({ agents: panes });
      await expect(host.sendToAgent("x", { terminalId: "t-1" })).resolves.toEqual({
        status: "drafted",
        terminalId: "t-1",
      });
      await expect(host.sendToAgent("x", { terminalId: "t-2" })).resolves.toEqual({
        status: "refused",
        reason: "input-locked",
      });
      await expect(host.sendToAgent("x", { terminalId: "nope" })).resolves.toEqual({
        status: "refused",
        reason: "unknown-terminal",
      });
      expect(host.sentToAgentCalls.map((call) => call.result.status)).toEqual([
        "drafted",
        "refused",
        "refused",
      ]);
    });

    it("sendToAgent's picker is dismissed unless a pick is configured", async () => {
      const host = createMockHost({ agents: panes });
      await expect(host.sendToAgent("x")).resolves.toEqual({ status: "cancelled" });
      host.simulateSendToAgentPick("t-1");
      await expect(host.sendToAgent("x", { worktreeId: "wt-1" })).resolves.toEqual({
        status: "drafted",
        terminalId: "t-1",
      });
    });
  });

  describe("imperative UI prompts", () => {
    it("showQuickPick validates items, records the call, and returns the configured response", async () => {
      const host = createMockHost();
      // Duplicate ids are rejected like production.
      await expect(
        host.showQuickPick([
          { id: "a", label: "A" },
          { id: "a", label: "A2" },
        ])
      ).rejects.toThrow(/duplicate item id/);

      host.simulateQuickPickResponse({ id: "a", label: "A" });
      const picked = await host.showQuickPick([{ id: "a", label: "A" }], { title: "Pick" });
      expect(picked).toEqual({ id: "a", label: "A" });
      expect(host.showQuickPickCalls).toEqual([
        { items: [{ id: "a", label: "A" }], options: { title: "Pick" } },
      ]);
    });

    it("showQuickPick defaults to undefined (the dismiss value)", async () => {
      const host = createMockHost();
      expect(await host.showQuickPick([{ id: "a", label: "A" }])).toBeUndefined();
    });

    it("showInputBox records the call and returns the configured response", async () => {
      const host = createMockHost();
      expect(await host.showInputBox({ title: "Name" })).toBeUndefined();
      host.simulateInputBoxResponse("typed value");
      expect(await host.showInputBox({ title: "Name" })).toBe("typed value");
      expect(host.showInputBoxCalls).toEqual([
        { options: { title: "Name" } },
        { options: { title: "Name" } },
      ]);
    });

    it("showConfirm validates options, records the call, and returns the configured response", async () => {
      const host = createMockHost();
      await expect(host.showConfirm({} as never)).rejects.toThrow(/options.title/);
      expect(await host.showConfirm({ title: "Sure?" })).toBe(false);
      host.simulateConfirmResponse(true);
      expect(await host.showConfirm({ title: "Sure?" })).toBe(true);
      expect(host.showConfirmCalls).toEqual([
        { options: { title: "Sure?" } },
        { options: { title: "Sure?" } },
      ]);
    });
  });

  describe("fs.writeFile checked path (#12323)", () => {
    it("reports a revision and honours expectedRevision, null and mismatch", async () => {
      const host = createMockHost();
      const first = await host.fs.writeFile("/repo/doc.md", "v1");
      expect(first.revision).toMatch(/^[0-9a-f]{64}$/);
      const second = await host.fs.writeFile("/repo/doc.md", "v2", {
        expectedRevision: first.revision,
      });
      expect(second.revision).not.toBe(first.revision);
      await expect(
        host.fs.writeFile("/repo/doc.md", "v3", { expectedRevision: first.revision })
      ).rejects.toMatchObject({ code: "REVISION_MISMATCH", currentRevision: second.revision });
      await expect(
        host.fs.writeFile("/repo/doc.md", "v3", { expectedRevision: null })
      ).rejects.toMatchObject({ code: "TARGET_EXISTS" });
      await expect(
        host.fs.writeFile("/repo/new.md", "v1", { expectedRevision: "a".repeat(64) })
      ).rejects.toMatchObject({ code: "TARGET_UNAVAILABLE" });
      expect(await host.fs.readFile("/repo/doc.md")).toBe("v2");
    });
  });

  describe("fs.readFileWithRevision, mkdir and appendFile", () => {
    it("reads a revision that writeFile accepts as expectedRevision", async () => {
      const host = createMockHost();
      const { revision: written } = await host.fs.writeFile("/repo/doc.md", "v1");
      const read = await host.fs.readFileWithRevision("/repo/doc.md");
      expect(read).toEqual({ contents: "v1", revision: written });
      await expect(
        host.fs.writeFile("/repo/doc.md", "v2", { expectedRevision: read.revision })
      ).resolves.toMatchObject({ revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
      await expect(host.fs.readFileWithRevision("/repo/missing.md")).rejects.toThrow(/ENOENT/);
    });

    it("appends to a file, creating it, and records each append", async () => {
      const host = createMockHost();
      await host.fs.mkdir("/repo");
      await host.fs.appendFile("/repo/log.jsonl", "a\n");
      await host.fs.appendFile("/repo/log.jsonl", "b\n");
      expect(await host.fs.readFile("/repo/log.jsonl")).toBe("a\nb\n");
      expect(host.fsAppendCalls).toEqual([
        { path: "/repo/log.jsonl", contents: "a\n" },
        { path: "/repo/log.jsonl", contents: "b\n" },
      ]);
      expect(host.fsWriteCalls).toEqual([]);
      await expect(host.fs.appendFile("/repo/log.jsonl", 1 as unknown as string)).rejects.toThrow(
        /contents must be a string/
      );
    });

    it("records mkdir and lists the directory it made", async () => {
      const host = createMockHost();
      await host.fs.mkdir("/repo/data/2026");
      expect(host.fsMkdirCalls).toEqual(["/repo/data/2026"]);
      expect((await host.fs.stat("/repo/data/2026")).isDirectory).toBe(true);
      expect(await host.fs.readdir("/repo/data")).toEqual([
        { name: "2026", isDirectory: true, isFile: false, isSymbolicLink: false },
      ]);
      await host.fs.writeFile("/repo/taken", "x");
      await expect(host.fs.mkdir("/repo/taken")).rejects.toMatchObject({ code: "TARGET_EXISTS" });
      await expect(host.fs.mkdir("/repo/taken/inner")).rejects.toMatchObject({ code: "ENOTDIR" });
    });

    it("creates every missing ancestor on mkdir, like the host", async () => {
      const host = createMockHost();
      await host.fs.mkdir("/repo/data/2026/09");
      for (const dir of ["/repo", "/repo/data", "/repo/data/2026", "/repo/data/2026/09"]) {
        expect((await host.fs.stat(dir)).isDirectory).toBe(true);
      }
    });

    it("refuses an append to a directory or under a missing parent", async () => {
      const host = createMockHost();
      await host.fs.mkdir("/repo/logs");
      await expect(host.fs.appendFile("/repo/logs", "x")).rejects.toMatchObject({
        code: "TARGET_UNAVAILABLE",
      });
      await expect(host.fs.appendFile("/repo/missing/log.jsonl", "x")).rejects.toThrow(/ENOENT/);
      expect(host.fsAppendCalls).toEqual([]);
    });

    it("treats a worktree root as an existing parent", async () => {
      const host = createMockHost({
        activeWorktree: { path: "/wt/main" } as unknown as PluginWorktreeSnapshot,
      });
      await host.fs.appendFile("/wt/main/log.jsonl", "x");
      expect(await host.fs.readFile("/wt/main/log.jsonl")).toBe("x");
    });

    it("grows missing parents inside the plugin data dir, as writeFile does there", async () => {
      const dataDir = "/home/me/.daintree/plugin-data/acme.habits";
      const host = createMockHost({ pluginId: "acme.habits", pluginDataDir: dataDir });
      await host.fs.appendFile(`${dataDir}/2026/log.jsonl`, "x");
      expect((await host.fs.stat(`${dataDir}/2026`)).isDirectory).toBe(true);
    });

    it("matches the data dir at its root only, with either separator", async () => {
      const host = createMockHost({
        pluginId: "acme.habits",
        pluginDataDir: "C:\\Users\\me\\.daintree\\plugin-data\\acme.habits",
      });
      await host.fs.appendFile(
        "C:\\Users\\me\\.daintree\\plugin-data\\acme.habits\\2026\\log.jsonl",
        "x"
      );
      // The same fragment inside a project path is not the data dir.
      await expect(
        host.fs.appendFile("/repo/.daintree/plugin-data/acme.habits/2026/log.jsonl", "x")
      ).rejects.toThrow(/ENOENT/);
    });

    it("never lets one path be both a file and a directory", async () => {
      const dataDir = "/home/me/.daintree/plugin-data/acme.habits";
      const host = createMockHost({ pluginId: "acme.habits", pluginDataDir: dataDir });
      await host.fs.writeFile(`${dataDir}/notes`, "file");

      // Growing parents stops at a file, with the code the host gives.
      await expect(host.fs.appendFile(`${dataDir}/notes/log.jsonl`, "x")).rejects.toMatchObject({
        code: "TARGET_EXISTS",
      });
      await expect(
        host.fs.appendFile(`${dataDir}/notes/2026/log.jsonl`, "x")
      ).rejects.toMatchObject({ code: "ENOTDIR" });
      await expect(host.fs.writeFile(`${dataDir}/notes/a.md`, "x")).rejects.toMatchObject({
        code: "TARGET_EXISTS",
      });
      expect((await host.fs.stat(`${dataDir}/notes`)).isFile).toBe(true);
      expect(await host.fs.readFile(`${dataDir}/notes`)).toBe("file");

      // Outside the data dir the lookup fails on the file ancestor.
      await host.fs.writeFile("/repo/readme", "file");
      await expect(host.fs.appendFile("/repo/readme/log.jsonl", "x")).rejects.toMatchObject({
        code: "ENOTDIR",
      });
      await expect(host.fs.writeFile("/repo/readme/a.md", "x")).rejects.toMatchObject({
        code: "ENOTDIR",
      });

      // A directory is never overwritten by a file.
      await host.fs.mkdir("/repo/cards");
      await expect(
        host.fs.writeFile("/repo/cards", "x", { expectedRevision: null })
      ).rejects.toMatchObject({ code: "TARGET_EXISTS" });
      await expect(host.fs.writeFile("/repo/cards", "x")).rejects.toThrow(/EISDIR/);
      expect((await host.fs.stat("/repo/cards")).isDirectory).toBe(true);
      expect(host.fsWriteCalls.map((call) => call.path)).toEqual([
        `${dataDir}/notes`,
        "/repo/readme",
      ]);
      expect(host.fsAppendCalls).toEqual([]);
    });

    it("defaults the data dir to the host's location under the home directory", async () => {
      const host = createMockHost({ pluginId: "acme.habits" });
      const dataDir = join(homedir(), ".daintree", "plugin-data", "acme.habits");
      await host.fs.appendFile(join(dataDir, "log.jsonl"), "x");
      expect(host.fsAppendCalls).toHaveLength(1);
    });
  });

  describe("documents.renderPdf", () => {
    it("records the call and leaves a placeholder PDF the plugin can read back", async () => {
      const host = createMockHost();
      await host.fs.writeFile("/data/invoice.html", "<h1>Invoice</h1>");
      const result = await host.documents.renderPdf({
        htmlPath: "/data/invoice.html",
        outputPath: "/data/invoice.pdf",
        pageSize: "Letter",
      });
      expect(host.documentsRenderPdfCalls).toEqual([
        { htmlPath: "/data/invoice.html", outputPath: "/data/invoice.pdf", pageSize: "Letter" },
      ]);
      const stored = await host.fs.readFile("/data/invoice.pdf");
      expect(stored.startsWith("%PDF-")).toBe(true);
      expect(result.path).toBe("/data/invoice.pdf");
      expect(result.bytes).toBe(new TextEncoder().encode(stored).byteLength);
      expect(result.revision).toMatch(/^[0-9a-f]{64}$/);
      // Not a text write: the fs.writeFile recording stays about writeFile.
      expect(host.fsWriteCalls.map((c) => c.path)).toEqual(["/data/invoice.html"]);
    });

    it("validates options exactly as the real host does", async () => {
      const host = createMockHost();
      await expect(
        host.documents.renderPdf({ html: "<p/>", outputPath: "relative/a.pdf" })
      ).rejects.toThrow(/outputPath must be an absolute path/);
      await expect(
        host.documents.renderPdf({
          html: "<p/>",
          outputPath: "/data/a.pdf",
          pageSize: "B5" as never,
        })
      ).rejects.toThrow(/pageSize must be one of/);
      await expect(
        host.documents.renderPdf({
          html: "x".repeat(5 * 1024 * 1024 + 1),
          outputPath: "/data/a.pdf",
        })
      ).rejects.toThrow(/byte limit/);
      expect(host.documentsRenderPdfCalls).toEqual([]);
    });

    it("refuses the argument shapes the real host refuses, recording nothing", async () => {
      const host = createMockHost();
      await expect(host.documents.renderPdf({ outputPath: "/data/a.pdf" })).rejects.toThrow(
        /VALIDATION: .*exactly one of html or htmlPath/
      );
      await expect(
        host.documents.renderPdf({ html: "<p/>", htmlPath: "/x.html", outputPath: "/data/a.pdf" })
      ).rejects.toThrow(/exactly one of html or htmlPath/);
      await expect(
        host.documents.renderPdf({ html: "<p/>", outputPath: "/data/a.html" })
      ).rejects.toThrow(/outputPath must end in \.pdf/);
      await expect(
        host.documents.renderPdf({ htmlPath: "/missing.html", outputPath: "/data/a.pdf" })
      ).rejects.toThrow(/INVALID_PATH/);
      expect(host.documentsRenderPdfCalls).toEqual([]);
    });
  });

  describe("fs.readdir", () => {
    it("lists files and subdirectories previously written under the directory", async () => {
      const host = createMockHost();
      await host.fs.writeFile("/repo/a.ts", "1");
      await host.fs.writeFile("/repo/b.ts", "2");
      await host.fs.writeFile("/repo/sub/c.ts", "3");
      const entries = await host.fs.readdir("/repo");
      const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
      expect(Object.keys(byName).sort()).toEqual(["a.ts", "b.ts", "sub"]);
      expect(byName["a.ts"]).toMatchObject({ isFile: true, isDirectory: false });
      expect(byName.sub).toMatchObject({ isFile: false, isDirectory: true });
    });

    it("returns an empty list for a directory with no written files", async () => {
      const host = createMockHost();
      expect(await host.fs.readdir("/empty")).toEqual([]);
    });
  });
});

describe("createMockHost host.db", () => {
  it("backs databases with real SQLite files and honours the declared list", async () => {
    const host = createMockHost({ databases: { declared: ["ledger"] } });
    const db = await host.db.open("ledger", { migrations: ["CREATE TABLE t (x INTEGER)"] });
    await db.run("INSERT INTO t VALUES (?)", [3]);
    expect(await db.query("SELECT x FROM t")).toEqual([{ x: 3 }]);
    await db.close();
    await expect(host.db.open("other")).rejects.toThrow(/DB_NOT_DECLARED/);
  });

  it("holds a writable open to a declared schemaVersion, as the real host does", async () => {
    const host = createMockHost({ databases: { schemaVersions: { ledger: 2 } } });
    await expect(
      host.db.open("ledger", { migrations: ["CREATE TABLE a (x)"] })
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await host.db.resolve("ledger")).schemaVersion).toBe(2);

    const db = await host.db.open("ledger", {
      migrations: ["CREATE TABLE a (x)", "CREATE TABLE b (x)"],
    });
    expect(await db.get("PRAGMA user_version")).toEqual({ user_version: 2 });
    await db.close();
    // An id with no declared version, or one only the prototype has, makes no claim.
    expect((await host.db.resolve("constructor")).schemaVersion).toBeUndefined();
  });
});

describe("createMockHost host.db readonly", () => {
  it("creates nothing for a readonly open of a missing database", async () => {
    const host = createMockHost();
    await expect(host.db.open("ledger", { readonly: true })).rejects.toThrow(/DB_NOT_FOUND/);
    await expect(host.db.resolve("ledger", { readonly: true })).rejects.toThrow(/DB_NOT_FOUND/);
    await (await host.db.open("ledger", { migrations: ["CREATE TABLE t (x)"] })).close();
    const reader = await host.db.open("ledger", { readonly: true });
    await expect(reader.run("INSERT INTO t VALUES (1)")).rejects.toThrow(/DB_READONLY/);
    await reader.close();
  });
});

describe("createMockHost host.db location parity", () => {
  // The mock resolves a database the way the real host does, so a plugin's own
  // tests see the same refusals production would give.
  let base: string;
  let directory: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "mock-host-db-"));
    directory = path.join(base, "databases");
    fs.mkdirSync(directory);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("refuses a symlinked database file, readonly or not", async () => {
    const elsewhere = path.join(base, "elsewhere.db");
    fs.writeFileSync(elsewhere, "");
    fs.symlinkSync(elsewhere, path.join(directory, "ledger.db"));
    const host = createMockHost({ databases: { directory } });
    await expect(host.db.resolve("ledger", { readonly: true })).rejects.toMatchObject({
      code: "TARGET_IS_SYMLINK",
    });
    await expect(host.db.open("ledger")).rejects.toMatchObject({ code: "TARGET_IS_SYMLINK" });
  });

  it("refuses something at the database's name that is not a regular file", async () => {
    fs.mkdirSync(path.join(directory, "ledger.db"));
    const host = createMockHost({ databases: { directory } });
    await expect(host.db.resolve("ledger", { readonly: true })).rejects.toMatchObject({
      code: "TARGET_UNAVAILABLE",
    });
  });

  // Windows does not allow renaming a directory containing an open SQLite file.
  it.skipIf(process.platform === "win32")(
    "refuses to reopen through a directory swapped for a link",
    async () => {
      const host = createMockHost({ databases: { directory } });
      const db = await host.db.open("ledger", { migrations: ["CREATE TABLE t (x INTEGER)"] });
      await db.run("INSERT INTO t VALUES (1)");
      const other = path.join(base, "other");
      fs.mkdirSync(other);
      fs.copyFileSync(path.join(directory, "ledger.db"), path.join(other, "ledger.db"));
      fs.renameSync(directory, `${directory}-moved`);
      fs.symlinkSync(other, directory);
      await expect(db.query("SELECT x FROM t")).rejects.toMatchObject({
        code: "TARGET_UNAVAILABLE",
      });
      await db.close();
    }
  );
});

describe("createMockHost settings.open and settings.missingRequired", () => {
  it("records open as the dispatch the real host sends, for its own plugin", async () => {
    const host = createMockHost({ pluginId: "acme.linear" });

    await host.settings.open("apiKey");
    await host.settings.open();

    expect(host.dispatchedActions).toEqual([
      { actionId: "plugin.openSettings", args: { pluginId: "acme.linear", key: "apiKey" } },
      { actionId: "plugin.openSettings", args: { pluginId: "acme.linear" } },
    ]);
    await expect(host.settings.open("")).rejects.toThrow(/non-empty/);
  });

  it("lists required settings still unset, and a default never counts", async () => {
    const host = createMockHost({
      manifestSettings: [
        { id: "apiKey", type: "secret", required: true },
        { id: "team", scope: "project", required: true, default: "core" },
        { id: "optional" },
      ],
    });

    expect(await host.settings.missingRequired()).toEqual(["apiKey", "team"]);
    await host.settings.set("apiKey", "sk");
    await host.settings.set("team", "infra", "project");
    expect(await host.settings.missingRequired()).toEqual([]);
  });
});

describe("createMockHost required secrets", () => {
  it("counts a stored secret as set whatever its value, as the host does without decrypting", async () => {
    const host = createMockHost({
      manifestSettings: [
        { id: "token", type: "secret", required: true },
        { id: "legacy", secret: true, required: true },
        { id: "name", type: "string", required: true },
      ],
    });
    await host.settings.set("token", "");
    await host.settings.set("legacy", "");
    await host.settings.set("name", "");

    expect(await host.settings.missingRequired()).toEqual(["name"]);
  });
});

describe("createMockHost settings follow the declarations", () => {
  it("writes and subscribes in the declared scope, and reads the declared default while unset", async () => {
    const host = createMockHost({
      manifestSettings: [{ id: "channel", type: "string", scope: "project", default: "blog" }],
    });
    const heard: unknown[] = [];
    await host.settings.onDidChange("channel", (v) => heard.push(v));

    expect(await host.settings.get("channel")).toBe("blog");
    await host.settings.set("channel", "x");

    expect(await host.settings.get("channel", "project")).toBe("x");
    expect(heard).toEqual(["x"]);
    await expect(host.settings.set("channel", "y", "user")).rejects.toThrow(
      /declared in "project"/
    );
    // Synchronous, like the real host's subscribe guard.
    expect(() => host.settings.onDidChange("channel", () => {}, "local")).toThrow(
      /declared in "project"/
    );
  });
});

describe("createMockHost fs.readFiles", () => {
  it("reads what was written, per path and in order, with NOT_FOUND for the rest", async () => {
    const host = createMockHost();
    await host.fs.writeFile("/repo/a.txt", "alpha");
    const results = await host.fs.readFiles!(["/repo/missing", "/repo/a.txt"]);
    expect(results).toEqual([
      {
        path: "/repo/missing",
        ok: false,
        error: { code: "NOT_FOUND", message: expect.stringContaining("ENOENT") },
      },
      { path: "/repo/a.txt", ok: true, content: "alpha" },
    ]);
  });

  it("mirrors the host's encoding, per-file cap and validation", async () => {
    const host = createMockHost();
    await host.fs.writeFile("/repo/big.txt", "x".repeat(20));
    const [bytes] = await host.fs.readFiles!(["/repo/big.txt"], { encoding: "bytes" });
    expect(bytes?.ok === true && bytes.content instanceof Uint8Array).toBe(true);
    const [capped] = await host.fs.readFiles!(["/repo/big.txt"], { maxBytesPerFile: 5 });
    expect(capped).toMatchObject({ ok: false, error: { code: "TOO_LARGE" } });
    const call = host.fs.readFiles as (p: unknown, o?: unknown) => Promise<unknown>;
    await expect(call(new Array(1025).fill("/a"))).rejects.toThrow(/at most 1024/);
    await expect(call(["/a"], { encoding: "latin1" })).rejects.toThrow(/encoding/);
  });
});

describe("createMockHost listener signal", () => {
  it("reports every channel listened to until a test says otherwise", () => {
    const host = createMockHost();
    const seen: boolean[] = [];
    const dispose = host.onDidChangeListeners!("tick", (has) => seen.push(has));
    expect(host.hasListeners!("tick")).toBe(true);
    host.simulateListenersChange("tick", false);
    host.simulateListenersChange("tick", false);
    expect(host.hasListeners!("tick")).toBe(false);
    expect(host.hasListeners!("other")).toBe(true);
    host.simulateListenersChange("tick", true);
    dispose();
    host.simulateListenersChange("tick", false);
    expect(seen).toEqual([false, true]);
  });

  it("validates the channel like the host", () => {
    const host = createMockHost();
    expect(() => host.hasListeners!("a:b")).toThrow(/channel/);
    expect(() => host.onDidChangeListeners!("", () => {})).toThrow(/channel/);
  });
});

describe("createMockHost fs.walk", () => {
  async function seeded() {
    const host = createMockHost();
    await host.fs.mkdir("/root/empty");
    await host.fs.mkdir("/root/src/deep");
    await host.fs.writeFile("/root/src/deep/x.ts", "xx");
    await host.fs.writeFile("/root/src/y.js", "y");
    await host.fs.writeFile("/root/z.ts", "zzz");
    await host.fs.writeFile("/elsewhere/q.ts", "q");
    return host;
  }

  it("lists the tree under the root in the host's order", async () => {
    const host = await seeded();
    const result = await host.fs.walk!("/root");
    expect(result).toEqual({
      entries: [
        { path: "empty", type: "dir" },
        { path: "src", type: "dir" },
        { path: "src/deep", type: "dir" },
        { path: "src/deep/x.ts", type: "file" },
        { path: "src/y.js", type: "file" },
        { path: "z.ts", type: "file" },
      ],
      truncated: false,
    });
  });

  it("applies include, exclude, maxDepth, limit and includeSize", async () => {
    const host = await seeded();
    const paths = async (options: Parameters<NonNullable<typeof host.fs.walk>>[1]) =>
      (await host.fs.walk!("/root", options)).entries.map((e) => e.path);
    expect(await paths({ include: ["**/*.ts"] })).toEqual(["src/deep/x.ts", "z.ts"]);
    expect(await paths({ exclude: ["src"] })).toEqual(["empty", "z.ts"]);
    expect(await paths({ maxDepth: 1 })).toEqual(["empty", "src", "z.ts"]);
    const limited = await host.fs.walk!("/root", { limit: 2 });
    expect(limited.truncated).toBe(true);
    expect(limited.entries.map((e) => e.path)).toEqual(["empty", "src"]);
    const sized = await host.fs.walk!("/root", { include: ["z.ts"], includeSize: true });
    expect(sized.entries).toEqual([{ path: "z.ts", type: "file", size: 3 }]);
  });

  it("rejects bad options and a missing root", async () => {
    const host = await seeded();
    await expect(host.fs.walk!("/root", { limit: 0 })).rejects.toThrow(/VALIDATION/);
    await expect(host.fs.walk!("/nope")).rejects.toThrow(/ENOENT/);
  });
});

describe("createMockHost terminals.readScreen", () => {
  it("gates on terminal:read, not agent:read", async () => {
    await expect(
      createMockHost({ capabilities: ["agent:read"] }).terminals.readScreen("t-1")
    ).rejects.toThrow(/PERMISSION_REQUIRED: .*"terminal:read"/);
  });

  it("validates arguments like production", async () => {
    const host = createMockHost({ capabilities: ["terminal:read"] });
    await expect(host.terminals.readScreen("")).rejects.toThrow(/terminalId/);
    await expect(host.terminals.readScreen("t-1", { lines: 0 })).rejects.toThrow(/lines/);
    await expect(host.terminals.readScreen("t-1", { lines: 101 })).rejects.toThrow(/lines/);
    await expect(
      host.terminals.readScreen("t-1", { lines: null as unknown as number })
    ).rejects.toThrow(/lines/);
    expect(host.readScreenCalls).toEqual([]);
  });

  it("reports configured screens, trimmed to the requested lines, and records each call", async () => {
    const host = createMockHost({
      capabilities: ["terminal:read"],
      terminalScreens: {
        "t-1": { status: "ok", text: "a\nb\nc", lineCount: 3, truncated: false },
        "t-2": { status: "exited" },
      },
    });

    await expect(host.terminals.readScreen("t-1", { lines: 2 })).resolves.toEqual({
      status: "ok",
      text: "b\nc",
      lineCount: 2,
      truncated: true,
    });
    await expect(host.terminals.readScreen("t-2")).resolves.toEqual({ status: "exited" });
    await expect(host.terminals.readScreen("t-3")).resolves.toEqual({ status: "not-found" });
    expect(host.readScreenCalls.map((c) => [c.terminalId, c.lines])).toEqual([
      ["t-1", 2],
      ["t-2", 20],
      ["t-3", 20],
    ]);

    host.simulateTerminalScreen("t-3", { status: "ok", text: "", lineCount: 0, truncated: false });
    await expect(host.terminals.readScreen("t-3")).resolves.toMatchObject({
      status: "ok",
      text: "",
    });
    host.simulateTerminalScreen("t-1", null);
    await expect(host.terminals.readScreen("t-1")).resolves.toEqual({ status: "not-found" });
  });

  it("hands back a fixture's input box unchanged, whatever lines are kept", async () => {
    const inputLine = { state: "suggestion", text: "run the gate table" } as const;
    const host = createMockHost({
      capabilities: ["terminal:read"],
      terminalScreens: {
        "t-1": {
          status: "ok",
          text: "⏺ Done.\n❯ run the gate table\n? for shortcuts",
          lineCount: 3,
          truncated: false,
          inputLine,
        },
      },
    });
    await expect(host.terminals.readScreen("t-1", { lines: 1 })).resolves.toEqual({
      status: "ok",
      text: "? for shortcuts",
      lineCount: 1,
      truncated: true,
      inputLine,
    });
    host.simulateTerminalScreen("t-2", {
      status: "ok",
      text: "",
      lineCount: 0,
      truncated: false,
      inputLine: { state: "empty", text: "" },
    });
    await expect(host.terminals.readScreen("t-2")).resolves.toMatchObject({
      inputLine: { state: "empty", text: "" },
    });
    expect(host.readScreenCalls.map((c) => c.result)).toMatchObject([
      { inputLine },
      { inputLine: { state: "empty" } },
    ]);
  });
});

describe("createMockHost tasks (#13819)", () => {
  const retry = { actionId: "acme.demo.import", args: { source: "csv" } };

  it("records a task as the plugin reports and finishes it, raising the host's failure", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    const task = await host.tasks.start({ title: "Importing records", retry });

    task.report({ fraction: 0.5, detail: "5 of 10" });
    task.report({ detail: "" });
    await task.finish({ outcome: "failed", message: "Offline" });
    task.report({ fraction: 1 });

    expect(host.startedTasks).toEqual([
      {
        id: task.id,
        options: { title: "Importing records", cancellable: false, fraction: null, retry },
        state: "failed",
        fraction: 0.5,
        detail: undefined,
        reports: [{ fraction: 0.5, detail: "5 of 10" }, { detail: "" }],
        result: { outcome: "failed", message: "Offline" },
      },
    ]);
    expect(host.notifications.map((n) => n.options)).toEqual([
      {
        title: "Importing records failed",
        body: "Offline",
        severity: "error",
        actions: [{ id: "retry", label: "Retry", ...retry }],
        dedupeKey: `task:${task.id}`,
      },
    ]);
  });

  it("files a passive entry only for a success with a message", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    await (await host.tasks.start({ title: "Quiet", retry })).finish({ outcome: "succeeded" });
    const told = await host.tasks.start({ title: "Import", retry });
    await told.finish({ outcome: "succeeded", message: "Imported 10" });

    expect(host.notifications.map((n) => n.options)).toEqual([
      { title: "Import", body: "Imported 10", delivery: "passive", dedupeKey: `task:${told.id}` },
    ]);
  });

  it("simulates the user's Cancel, after which the task shows nothing", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    const task = await host.tasks.start({ title: "Sync", cancellable: true, retry });

    host.simulateTaskCancel(task.id);
    expect(task.signal.aborted).toBe(true);
    expect(task.signal.reason).toMatchObject({ cause: "cancelled" });
    expect(host.startedTasks[0]?.state).toBe("cancelling");
    await task.finish({ outcome: "failed", message: "Stopped" });
    expect(host.notifications).toEqual([]);
    expect(() => host.simulateTaskCancel(task.id)).toThrow(/not a running cancellable task/);
  });

  it("simulates an interruption, after which nothing the plugin does lands", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    const task = await host.tasks.start({ title: "Sync", retry });

    host.simulateTaskInterrupt(task.id);
    expect(task.signal.reason).toMatchObject({ cause: "interrupted" });
    task.report({ fraction: 0.5 });
    await task.finish({ outcome: "failed", message: "Stopped" });
    expect(host.startedTasks[0]).toMatchObject({ state: "interrupted", reports: [] });
    expect(host.notifications).toEqual([]);
    expect(() => host.simulateTaskInterrupt(task.id)).toThrow(/not a running task/);
  });

  it("refuses what the real host refuses", async () => {
    const host = createMockHost({ pluginId: "acme.demo" });
    await expect(host.tasks.start({ title: "", retry })).rejects.toThrow(/title/);
    await expect(
      host.tasks.start({ title: "T", retry: { actionId: "other.import" } })
    ).rejects.toThrow(/own actions/);
    const task = await host.tasks.start({ title: "T", retry });
    expect(() => task.report({ fraction: 3 })).toThrow(/fraction/);
    await expect(task.finish({ outcome: "failed" } as never)).rejects.toThrow(/message/);
    const uncancellable = await host.tasks.start({ title: "U", retry });
    expect(() => host.simulateTaskCancel(uncancellable.id)).toThrow(/cancellable/);
  });
});

describe("createMockHost artifacts (#14100)", () => {
  it("imports from the mock fs, downloads from the seeded bodies, and expires on demand", async () => {
    const host = createMockHost({
      artifactDownloads: { "https://api.example.com/v1/clip.mp4": new Uint8Array(12) },
    });
    await host.fs.writeFile("/data/song.mp3", "abc");
    const imported = await host.artifacts.import({ path: "/data/song.mp3" });
    expect(imported).toMatchObject({ name: "song.mp3", mimeType: "audio/mpeg", size: 3 });

    const onProgress = vi.fn();
    const downloaded = await host.artifacts.download(
      { url: "https://api.example.com/v1/clip.mp4" },
      { onProgress }
    );
    expect(downloaded).toMatchObject({ name: "clip.mp4", mimeType: "video/mp4", size: 12 });
    expect(onProgress).toHaveBeenLastCalledWith({
      transferredBytes: 12,
      totalBytes: 12,
      attempt: 1,
    });
    await expect(host.artifacts.download({ url: "https://api.example.com/v1/x" })).rejects.toThrow(
      /ARTIFACT_TRANSFER_FAILED/
    );

    expect((await host.artifacts.list()).map((a) => a.id)).toEqual([imported.id, downloaded.id]);
    await host.artifacts.upload(downloaded.id, { url: "https://api.example.com/v1/up" });
    expect(host.artifactUploadCalls).toEqual([
      { artifactId: downloaded.id, url: "https://api.example.com/v1/up", method: "PUT" },
    ]);

    host.simulateArtifactExpiry(downloaded.id);
    expect(await host.artifacts.stat(downloaded.id)).toBeNull();
    await expect(
      host.artifacts.upload(downloaded.id, { url: "https://api.example.com/v1/up" })
    ).rejects.toThrow(/ARTIFACT_NOT_FOUND/);
    expect(await host.artifacts.release(imported.id)).toBe(true);
    expect(host.artifactRecords.size).toBe(0);
  });
});

describe("createMockHost account connections (#14102)", () => {
  it('keeps each named connection apart and defaults to "default"', async () => {
    const host = createMockHost({ account: { accessToken: "synthetic-default" } });
    const heardWork: unknown[] = [];
    const heardDefault: unknown[] = [];
    host.account.onDidChange((state) => void heardWork.push(state), { connection: "work" });
    host.account.onDidChange((state) => void heardDefault.push(state));

    host.simulateAccountChange({
      connected: true,
      identity: "octo",
      accessToken: "synthetic-work",
      connection: "work",
    });

    expect((await host.account.getAccessToken())?.accessToken).toBe("synthetic-default");
    expect((await host.account.getAccessToken({ connection: "work" }))?.accessToken).toBe(
      "synthetic-work"
    );
    expect(await host.account.getState({ connection: "work" })).toEqual({
      connected: true,
      identity: "octo",
    });
    expect(heardWork).toEqual([{ connected: true, identity: "octo" }]);
    expect(heardDefault).toEqual([]);

    host.simulateAccountChange({ connected: false, connection: "work" });
    expect(await host.account.getAccessToken({ connection: "work" })).toBeNull();
    expect((await host.account.getState()).connected).toBe(true);
  });
});

describe("services (#14105)", () => {
  it("records a registered service, replaces it by name, and ignores a stale disposer", async () => {
    const host = createMockHost();
    const first = { lookup: () => "first" };
    const disposeFirst = await host.registerService("acme.jira.issues", first);
    const second = { lookup: () => "second" };
    await host.registerService("acme.jira.issues", second);
    disposeFirst();
    expect(host.registeredServices).toEqual([{ name: "acme.jira.issues", handlers: second }]);
    await expect(host.registerService("acme.jira.issues", { lookup: 1 } as never)).rejects.toThrow(
      '"lookup" must be a function'
    );
  });

  it("calls a stood-in provider as this plugin, on copies, and records the call", async () => {
    const host = createMockHost({
      pluginId: "acme.app",
      services: {
        "acme.jira.issues": {
          version: "1.4.0",
          methods: {
            lookup: (args, ctx) => ({ args, caller: ctx.caller }),
            fail: () => {
              throw new Error("Jira said no");
            },
          },
        },
      },
    });
    const args = { key: "A-1" };
    const result = await host.services.call("acme.jira.issues", "lookup", args);
    expect(result).toEqual({
      ok: true,
      value: { args, caller: { pluginId: "acme.app", projectId: null } },
    });
    expect(result.ok && (result.value as { args: unknown }).args).not.toBe(args);
    expect(host.serviceCalls).toEqual([{ name: "acme.jira.issues", method: "lookup", args }]);

    await expect(host.services.call("acme.jira.issues", "fail", {})).resolves.toMatchObject({
      ok: false,
      reason: "provider-error",
      message: "Jira said no",
    });
    await expect(host.services.status("acme.jira.issues")).resolves.toMatchObject({
      available: true,
      provider: { pluginId: "acme.jira", version: "1.4.0", methods: ["lookup", "fail"] },
    });
  });

  it("settles a cancelled call at once and aborts the provider's signal", async () => {
    let providerSignal: AbortSignal | undefined;
    const host = createMockHost({
      services: {
        "acme.jira.issues": {
          methods: {
            lookup: (_args, ctx) => {
              providerSignal = ctx.signal;
              return new Promise(() => {});
            },
          },
        },
      },
    });
    const controller = new AbortController();
    const result = host.services.call(
      "acme.jira.issues",
      "lookup",
      {},
      {
        signal: controller.signal,
      }
    );
    controller.abort();
    await expect(result).resolves.toMatchObject({ ok: false, reason: "cancelled" });
    expect(providerSignal?.aborted).toBe(true);
    await expect(
      host.services.call("acme.jira.issues", "lookup", { fn: () => 1 })
    ).resolves.toMatchObject({ ok: false, reason: "invalid" });
  });

  it("answers unavailable for a service nobody stands in for", async () => {
    const host = createMockHost();
    await expect(host.services.call("acme.jira.issues", "lookup", {})).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    await expect(host.services.status("acme.jira.issues")).resolves.toMatchObject({
      available: false,
      reason: "unavailable",
    });
  });
});
