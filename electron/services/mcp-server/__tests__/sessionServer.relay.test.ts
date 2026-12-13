import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ActionId, ActionManifestEntry } from "../../../../shared/types/actions.js";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0-test" },
}));

import { globalAssistantMayRelay } from "../../../../shared/config/globalAssistant.js";
import { createSessionServer, type SessionServerDeps } from "../sessionServer.js";
import { SessionStore } from "../sessionStore.js";
import { DispatchNotSentError, RelayDrivenElsewhereError } from "../rendererBridge.js";
import { RELAY_CALL_ID_META_KEY } from "../shared.js";
import { relayNoticePane, type OwnPane, type TerminalNotifyHandlers } from "../terminalNotify.js";
import { relayOwnershipPrincipal } from "../resourceOwnership.js";
import type { HostCallContext } from "../hostControlTools.js";
import { setPluginAssistantReachSource } from "../../plugin/pluginAssistantReach.js";

function entry(
  id: string,
  kind: "query" | "command" = "query",
  danger: "safe" | "confirm" = "safe"
): ActionManifestEntry {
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
  };
}

const MANIFEST = [
  entry("terminal.list"),
  entry("agent.launch", "command"),
  entry("project.runCheck", "command"),
  entry("project.runCommand", "command"),
  entry("host.switch", "command", "confirm"),
  entry("host.call", "command"),
  entry("help.displayImage", "command"),
  entry("terminal.notifyWhenIdle", "command"),
  entry("terminal.closeOwned", "command"),
  entry("terminal.waitForExit", "command"),
  entry("agent.resumeOwned", "command"),
];

interface Harness {
  client: Client;
  store: SessionStore;
  deps: SessionServerDeps;
  close(): Promise<void>;
}

const open: Harness[] = [];

afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
  vi.restoreAllMocks();
});

/** A relayed session as `openRelaySession` admits one: external origin, bound, at the caller's tier. */
async function relayed(
  tier: "core" | "full",
  overrides: Partial<SessionServerDeps> = {},
  relay: boolean = true,
  bound: { store?: SessionStore; sessionId?: string; projectId?: string } = {}
): Promise<Harness> {
  const store = bound.store ?? new SessionStore(() => {});
  const sessionId = bound.sessionId ?? "relay-session";
  const projectId = bound.projectId ?? "project-1";
  store.sessionTierMap.set(sessionId, tier);
  store.sessionOriginMap.set(sessionId, "external");
  store.sessionWorkspaceMap.set(sessionId, projectId);
  const deps: SessionServerDeps = {
    sessionStore: store,
    sessionRole: "relay",
    workspaceBinding: { workspaceId: projectId },
    requestManifest: vi.fn().mockResolvedValue(MANIFEST),
    dispatchAction: vi.fn().mockResolvedValue({ result: { ok: true, result: { ran: true } } }),
    handleWaitUntilIdle: vi.fn(),
    handleWaitUntilIdleBatch: vi.fn(),
    handleSkillsSearch: vi.fn(() => ({ skills: [] })),
    handleSkillsLoad: vi.fn(),
    handleProjectRunCheck: vi.fn().mockResolvedValue({ passed: true }),
    handleProjectRunCommand: vi.fn(),
    handleAgentResumeOwned: vi.fn(),
    handleTerminalGetStatusViewless: vi
      .fn()
      .mockResolvedValue({ terminals: [], source: "pty", unavailableFields: [] }),
    handleTerminalReadLastMessageOwned: vi
      .fn()
      .mockResolvedValue({ status: "unavailable", reason: "no-message" }),
    isTerminalIdInUse: vi.fn(() => false),
    appendAuditRecord: vi.fn(),
    getCachedManifest: vi.fn(() => MANIFEST),
    resolveOwnPane: () => null,
    ...(relay
      ? {
          relay: {
            shellName: "greg-mbp",
            refuseWrite: vi.fn(() => null),
          },
        }
      : {}),
    ...overrides,
  };
  const server = createSessionServer(sessionId, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  store.relaySessions.set(sessionId, { transport: serverTransport, server });
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const harness = {
    client,
    store,
    deps,
    close: async () => {
      await client.close();
      if (bound.store !== undefined) return;
      store.drain();
      store.grantCache.dispose();
    },
  };
  open.push(harness);
  return harness;
}

function errorCode(result: { content: unknown }): string {
  const [first] = result.content as Array<{ text: string }>;
  return (JSON.parse(first!.text) as { code: string }).code;
}

describe("telling a relayed assistant which tier an action needs (#16764)", () => {
  const SCHEMA_MANIFEST = [...MANIFEST, entry("actions.getSchema")];
  const GLOBAL_RELAY = {
    shellName: "greg-mbp",
    global: true as const,
    refuseWrite: vi.fn(() => null),
  };

  /** A relay whose view answers `actions.getSchema` with `target`, as the renderer does. */
  function schemaRead(target: ActionManifestEntry): Partial<SessionServerDeps> {
    return {
      requestManifest: vi.fn().mockResolvedValue(SCHEMA_MANIFEST),
      getCachedManifest: vi.fn(() => SCHEMA_MANIFEST),
      dispatchAction: vi.fn().mockResolvedValue({
        result: { ok: true, result: { ok: true, entry: target, policy: null, error: null } },
      }),
    };
  }

  async function readSchema(relay: Harness, actionId: string) {
    const result = await relay.client.callTool({
      name: "actions.getSchema",
      arguments: { actionId },
    });
    const [first] = result.content as Array<{ text: string }>;
    return JSON.parse(first!.text) as {
      ok: boolean;
      entry: unknown;
      unavailable?: { id: string; minimumTier: string; callable: boolean };
      error: { code: string } | null;
    };
  }

  it("names the full tier to the global Assistant's core relay", async () => {
    const relay = await relayed("core", {
      ...schemaRead(entry("recipe.run", "command", "confirm")),
      relay: GLOBAL_RELAY,
    });

    const body = await readSchema(relay, "recipe.run");

    expect(body.ok).toBe(false);
    expect(body.entry).toBeNull();
    expect(body.error?.code).toBe("TIER_NOT_PERMITTED");
    expect(body.unavailable).toEqual(
      expect.objectContaining({ id: "recipe.run", minimumTier: "full", callable: false })
    );
  });

  it("keeps the unknown-id denial for what the global Assistant never sends", async () => {
    const relay = await relayed("core", {
      ...schemaRead(entry("agentSessionHistory.resume", "command")),
      relay: GLOBAL_RELAY,
    });

    const body = await readSchema(relay, "agentSessionHistory.resume");

    expect(body.error?.code).toBe("NOT_FOUND");
    expect(body.unavailable).toBeUndefined();
  });

  it("names the full tier to a project assistant's relay for the same id", async () => {
    const relay = await relayed("core", schemaRead(entry("agentSessionHistory.resume", "command")));

    const body = await readSchema(relay, "agentSessionHistory.resume");

    expect(body.error?.code).toBe("TIER_NOT_PERMITTED");
    expect(body.unavailable?.minimumTier).toBe("full");
  });

  // A call draws the line where the lookup does (#18163).
  it("tells the global Assistant's core relay a call it never sends isn't there", async () => {
    const recordDenial = vi.fn(() => ({ tripped: false }));
    const notifyTierMismatch = vi.fn(() => true);
    const relay = await relayed("core", { relay: GLOBAL_RELAY, recordDenial, notifyTierMismatch });

    const called = await relay.client.callTool({
      name: "agentSessionHistory.resume",
      arguments: {},
      _meta: { [RELAY_CALL_ID_META_KEY]: "call-miss" },
    });

    expect(errorCode(called as { content: unknown })).toBe("NOT_FOUND");
    expect(recordDenial).not.toHaveBeenCalled();
    expect(notifyTierMismatch).not.toHaveBeenCalled();
    expect(relay.deps.dispatchAction).not.toHaveBeenCalled();
    // One record, a lookup miss rather than a refusal, still naming the Shell's call.
    expect(relay.deps.appendAuditRecord).toHaveBeenCalledTimes(1);
    expect(relay.deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: "agentSessionHistory.resume",
        relayCallId: "call-miss",
        outcome: {
          kind: "result",
          value: expect.objectContaining({
            ok: false,
            error: expect.objectContaining({ code: "NOT_FOUND" }),
          }),
        },
      })
    );
  });

  it("refuses the same call to a project assistant's core relay as a tier gap", async () => {
    const recordDenial = vi.fn(() => ({ tripped: false }));
    const relay = await relayed("core", { recordDenial });

    const called = await relay.client.callTool({
      name: "agentSessionHistory.resume",
      arguments: {},
    });

    expect(errorCode(called as { content: unknown })).toBe("TIER_NOT_PERMITTED");
    expect(recordDenial).toHaveBeenCalledWith("relay-session", "tierMismatch");
    expect(relay.deps.dispatchAction).not.toHaveBeenCalled();
  });
});

describe("waiting on a relayed close (#15728)", () => {
  // One Shell assistant's sessions on this host share a relay principal, one
  // per project it drives here, so a close in one project must not let a
  // session in another end that panel's grace past the first project's drive rule.
  it("asks the drive rule of the project a panel was closed in, not the asking session's", async () => {
    const store = new SessionStore(() => {});
    const principal = relayOwnershipPrincipal("shell-1", "help-1");
    // The contract: null while this Shell drives the bound project and a named
    // project is that one.
    const refuseWriteFor = (bound: string) =>
      vi.fn((projectId: string | undefined) =>
        projectId === undefined || projectId === bound
          ? null
          : { code: "VALIDATION_ERROR", message: `This call can only act in project ${bound}.` }
      );
    const waitForClosedPanelExits = vi.fn(async () => ({
      processes: [{ terminalId: "t-1", outcome: "running" as const, graceEnded: true }],
    }));
    const inA = await relayed(
      "core",
      {
        relay: { shellName: "greg-mbp", refuseWrite: refuseWriteFor("project-1") },
        waitForClosedPanelExits,
        terminalGenerationOf: () => 4,
        dispatchAction: vi.fn().mockResolvedValue({
          result: { ok: true, result: { closedIds: ["t-1"] } },
          dispatchedWorkspace: { kind: "project", workspaceId: "project-1", workspacePath: "/a" },
        }),
      },
      true,
      { store, sessionId: "relay-a", projectId: "project-1" }
    );
    const inB = await relayed(
      "core",
      {
        relay: { shellName: "greg-mbp", refuseWrite: refuseWriteFor("project-2") },
        waitForClosedPanelExits,
      },
      true,
      { store, sessionId: "relay-b", projectId: "project-2" }
    );
    store.resourceOwnership.bindPrincipal("relay-a", principal);
    store.resourceOwnership.bindPrincipal("relay-b", principal);
    store.resourceOwnership.record(store.resourceOwnership.ownerOf("relay-a"), [
      { kind: "terminal", id: "t-1" },
    ]);

    const closed = await inA.client.callTool({
      name: "terminal.closeOwned",
      arguments: { terminalId: "t-1" },
    });
    expect(closed.isError).not.toBe(true);

    const fromB = await inB.client.callTool({
      name: "terminal.waitForExit",
      arguments: { terminalIds: ["t-1"], endGrace: true },
    });
    expect(errorCode(fromB as { content: unknown })).toBe("VALIDATION_ERROR");
    expect(waitForClosedPanelExits).not.toHaveBeenCalled();

    const fromA = await inA.client.callTool({
      name: "terminal.waitForExit",
      arguments: { terminalIds: ["t-1"], endGrace: true },
    });
    expect(fromA.isError).not.toBe(true);
    expect(waitForClosedPanelExits).toHaveBeenCalledExactlyOnceWith(
      [{ terminalId: "t-1", launchGeneration: 4 }],
      expect.objectContaining({ endGrace: true })
    );

    store.drain();
    store.grantCache.dispose();
  });
});

describe("a relayed session (#13493)", () => {
  it("is live for its tier only while the relay holds its transport", async () => {
    const { store } = await relayed("full");
    expect(store.getTier("relay-session")).toBe("full");
    store.revokeSession("relay-session");
    expect(store.getTier("relay-session")).toBeNull();
    expect(store.sessionWorkspaceMap.has("relay-session")).toBe(false);
  });

  it("is never offered a host tool or this machine's panel tools, whatever its tier", async () => {
    const relay = await relayed("full");
    const listed = (await relay.client.listTools()).tools.map((tool) => tool.name);

    expect(listed).toContain("terminal.list");
    expect(listed).toContain("agent.launch");
    expect(listed).not.toContain("host.switch");
    expect(listed).not.toContain("host.call");
    expect(listed).not.toContain("help.displayImage");

    // The same session without the relay is offered the host switch its tier allows.
    const plain = await relayed("full", {}, false);
    expect((await plain.client.listTools()).tools.map((tool) => tool.name)).toContain(
      "host.switch"
    );
  });

  it("refuses a host tool at the call too, before anything is dispatched", async () => {
    const relay = await relayed("full");
    const result = await relay.client.callTool({ name: "host.switch", arguments: {} });

    // No tier gives a relay one, so it isn't there for it (#18163).
    expect(result.isError).toBe(true);
    expect(errorCode(result as { content: unknown })).toBe("NOT_FOUND");
    expect(relay.deps.dispatchAction).not.toHaveBeenCalled();
  });

  it("refuses a notice before anything is sent when its relay has no way back to the Shell", async () => {
    const relay = await relayed("core");
    const result = await relay.client.callTool({
      name: "agent.launch",
      arguments: { agentId: "claude", prompt: "fix it", notify: true },
    });

    expect(result.isError).toBe(true);
    expect(errorCode(result as { content: unknown })).toBe("NOTIFY_NOT_ELIGIBLE");
    expect(relay.deps.dispatchAction).not.toHaveBeenCalled();
  });

  describe("notices, typed on the Shell into the run that asked (#13500)", () => {
    const routePane = (): OwnPane =>
      relayNoticePane("relay-principal", {
        projectId: "project-1",
        helpSessionId: "help-1",
        deliver: vi.fn(),
      });

    function notifyHandlers() {
      const pending = { complete: vi.fn(), cancel: vi.fn() };
      const handlers = {
        whenIdle: vi.fn().mockResolvedValue({ armed: true, terminalId: "t-1" }),
        prepareSend: vi.fn().mockResolvedValue(pending),
        prepareLaunch: vi.fn().mockResolvedValue(pending),
        prepareKeys: vi.fn().mockResolvedValue(pending),
        forgetTarget: vi.fn(),
        holdTarget: vi.fn(),
        settleTargetHold: vi.fn(),
        supersede: vi.fn(),
        releaseHold: vi.fn(),
      } satisfies TerminalNotifyHandlers;
      return { handlers, pending };
    }

    it("arms a relayed launch's notice on the relay principal's pane, pinned to its callId", async () => {
      const { handlers, pending } = notifyHandlers();
      const relay = await relayed("core", {
        terminalNotify: handlers,
        resolveOwnPane: routePane,
      });
      const result = await relay.client.callTool({
        name: "agent.launch",
        arguments: { agentId: "claude", prompt: "fix it", notify: true },
        _meta: { [RELAY_CALL_ID_META_KEY]: "call-9" },
      });

      expect(result.isError).not.toBe(true);
      const [pane] = handlers.prepareLaunch.mock.calls[0]!;
      expect(pane.relay).toMatchObject({ helpSessionId: "help-1", callId: "call-9" });
      expect(relay.deps.dispatchAction).toHaveBeenCalledTimes(1);
      expect(pending.complete).toHaveBeenCalledWith({ ran: true });
    });

    it("arms terminal.notifyWhenIdle the same way", async () => {
      const { handlers } = notifyHandlers();
      const relay = await relayed("core", {
        terminalNotify: handlers,
        resolveOwnPane: routePane,
      });
      const result = await relay.client.callTool({
        name: "terminal.notifyWhenIdle",
        arguments: { terminalId: "t-1" },
        _meta: { [RELAY_CALL_ID_META_KEY]: "call-10" },
      });

      expect(result.isError).not.toBe(true);
      const [pane, args] = handlers.whenIdle.mock.calls[0]!;
      expect(pane.relay?.callId).toBe("call-10");
      expect(args).toMatchObject({ terminalId: "t-1" });
    });
  });

  it("reports a change refused where its Shell doesn't drive as DRIVEN_ELSEWHERE", async () => {
    const relay = await relayed("core", {
      dispatchAction: vi
        .fn()
        .mockRejectedValue(new RelayDrivenElsewhereError("project-1", "studio-02")),
    });
    const result = await relay.client.callTool({
      name: "agent.launch",
      arguments: { agentId: "claude" },
    });

    expect(result.isError).toBe(true);
    expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
    expect(JSON.stringify(result.content)).toContain("studio-02");
  });

  // #18468: a status read the clock refused unsent reads as that, not as the action failing.
  it("reports a dispatch its deadline refused unsent as DISPATCH_NOT_SENT, safe to retry", async () => {
    const relay = await relayed("core", {
      dispatchAction: vi
        .fn()
        .mockRejectedValue(
          new DispatchNotSentError(
            "Action dispatch timed out: terminal.list — its deadline passed before it was sent"
          )
        ),
    });
    const result = await relay.client.callTool({ name: "terminal.list", arguments: {} });

    expect(result.isError).toBe(true);
    const [first] = result.content as Array<{ text: string }>;
    expect(JSON.parse(first!.text)).toMatchObject({ code: "DISPATCH_NOT_SENT", retriable: true });
  });

  it("runs a check only where it is bound, and only while its Shell drives there", async () => {
    const refuseWrite = vi.fn((projectId: string | undefined) =>
      projectId === "elsewhere"
        ? { code: "VALIDATION_ERROR", message: "This call can only act in project project-1." }
        : { code: "DRIVEN_ELSEWHERE", message: "studio-02 has control of this project." }
    );
    const relay = await relayed("full", {
      relay: { shellName: "greg-mbp", refuseWrite },
    });

    const elsewhere = await relay.client.callTool({
      name: "project.runCheck",
      arguments: { projectId: "elsewhere", runnerId: "test" },
    });
    expect(errorCode(elsewhere as { content: unknown })).toBe("VALIDATION_ERROR");
    const driven = await relay.client.callTool({
      name: "project.runCheck",
      arguments: { projectId: "project-1", runnerId: "test" },
    });
    expect(errorCode(driven as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
    expect(relay.deps.handleProjectRunCheck).not.toHaveBeenCalled();

    refuseWrite.mockReturnValue(null as never);
    const ran = await relay.client.callTool({
      name: "project.runCheck",
      arguments: { projectId: "project-1", runnerId: "test" },
    });
    expect(ran.isError).not.toBe(true);
    expect(relay.deps.handleProjectRunCheck).toHaveBeenCalledTimes(1);
  });

  it("asks once more right before a check spawns, refusing if its Shell lost control meanwhile", async () => {
    const refuseWrite = vi.fn(() => null as { code: string; message: string } | null);
    const handleProjectRunCheck = vi.fn(
      async (_args: unknown, _signal: AbortSignal, authorize?: () => void) => {
        // A takeover lands while the check resolves its runner.
        refuseWrite.mockReturnValue({
          code: "DRIVEN_ELSEWHERE",
          message: "studio-02 has control of this project.",
        });
        authorize?.();
        return { passed: true };
      }
    );
    const relay = await relayed("full", {
      relay: { shellName: "greg-mbp", refuseWrite },
      handleProjectRunCheck: handleProjectRunCheck as never,
    });

    const result = await relay.client.callTool({
      name: "project.runCheck",
      arguments: { projectId: "project-1", runnerId: "test" },
    });
    expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
    expect(refuseWrite).toHaveBeenCalledTimes(2);
  });

  // #13501, and in `core` since a core relay already reaches a shell through any agent it launches.
  it.each(["core", "full"] as const)(
    "lists and runs the command runner for a Shell's assistant at the %s tier",
    async (tier) => {
      const handleProjectRunCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
      const relay = await relayed(tier, { handleProjectRunCommand });

      const listed = (await relay.client.listTools()).tools.map((tool) => tool.name);
      expect(listed).toContain("project.runCommand");

      const result = await relay.client.callTool({
        name: "project.runCommand",
        arguments: { projectId: "project-1", command: "git status" },
      });
      expect(result.isError).not.toBe(true);
      expect(handleProjectRunCommand).toHaveBeenCalledTimes(1);
      // Still the session's own: its origin stays `external`.
      expect(relay.store.getOrigin("relay-session")).toBe("external");
    }
  );

  describe("reopening a saved session as an owned pane (#16341)", () => {
    const RESUME = {
      name: "agent.resumeOwned",
      arguments: { worktreeId: "wt-1", agentId: "claude", sessionId: "sess-1" },
    };
    const ANSWER = {
      terminalId: "terminal-1",
      savedInLayout: null,
      reason: null,
      message: null,
    };
    const answered = (status: "launched" | "existing") =>
      vi.fn().mockResolvedValue({
        result: { ok: true, result: { ...ANSWER, status } },
        dispatchedWorkspace: { kind: "project", workspaceId: "project-1", workspacePath: "/p" },
      });

    it("gives the caller the pane it started, so its owned tools reach it", async () => {
      const relay = await relayed("full", { handleAgentResumeOwned: answered("launched") });

      const result = await relay.client.callTool(RESUME);

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: "launched",
        terminalId: "terminal-1",
      });
      expect(relay.deps.dispatchAction).not.toHaveBeenCalled();
      expect(
        relay.store.resourceOwnership.get("relay-session", "terminal", "terminal-1")
      ).toMatchObject({ workspaceId: "project-1" });
    });

    it("never claims a pane that already held the session", async () => {
      const relay = await relayed("full", { handleAgentResumeOwned: answered("existing") });

      const result = await relay.client.callTool(RESUME);

      expect(result.structuredContent).toMatchObject({
        status: "existing",
        terminalId: "terminal-1",
      });
      expect(
        relay.store.resourceOwnership.get("relay-session", "terminal", "terminal-1")
      ).toBeUndefined();
    });

    it("asks nothing of the journal while another machine drives the project", async () => {
      const refuseWrite = vi.fn(() => ({
        code: "DRIVEN_ELSEWHERE",
        message: "studio-02 has control of this project.",
      }));
      const relay = await relayed("full", { relay: { shellName: "greg-mbp", refuseWrite } });

      const result = await relay.client.callTool(RESUME);

      expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
      expect(relay.deps.handleAgentResumeOwned).not.toHaveBeenCalled();
    });

    it("asks once more right before the spawn, and records nothing when refused", async () => {
      const refuseWrite = vi.fn(() => null as { code: string; message: string } | null);
      const handleAgentResumeOwned = vi.fn(
        async (_args: unknown, _signal: AbortSignal, authorize?: (projectId: string) => void) => {
          // A takeover lands while the journal and the worktrees are read.
          refuseWrite.mockReturnValue({
            code: "DRIVEN_ELSEWHERE",
            message: "studio-02 has control of this project.",
          });
          authorize?.("project-1");
          return { result: { ok: true, result: { ...ANSWER, status: "launched" } } };
        }
      );
      const relay = await relayed("full", {
        relay: { shellName: "greg-mbp", refuseWrite },
        handleAgentResumeOwned: handleAgentResumeOwned as never,
      });

      const result = await relay.client.callTool(RESUME);

      expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
      expect(refuseWrite).toHaveBeenCalledTimes(2);
      expect(refuseWrite).toHaveBeenLastCalledWith("project-1");
      expect(
        relay.store.resourceOwnership.get("relay-session", "terminal", "terminal-1")
      ).toBeUndefined();
    });

    it("reaches the calling Shell's global Assistant, which withholds the view's resume", async () => {
      const relay = await relayed("full", {
        handleAgentResumeOwned: answered("launched"),
        relay: { shellName: "greg-mbp", global: true, refuseWrite: vi.fn(() => null) },
      });

      const result = await relay.client.callTool(RESUME);

      expect(result.structuredContent).toMatchObject({ status: "launched" });
      expect(
        relay.store.resourceOwnership.get("relay-session", "terminal", "terminal-1")
      ).toBeDefined();
      expect(globalAssistantMayRelay("agentSessionHistory.resume")).toBe(false);
    });

    it("reaches the global Assistant's relay at the core tier (#16764)", async () => {
      const relay = await relayed("core", {
        handleAgentResumeOwned: answered("launched"),
        relay: { shellName: "greg-mbp", global: true, refuseWrite: vi.fn(() => null) },
      });

      const listed = (await relay.client.listTools()).tools.map((tool) => tool.name);
      expect(listed).toContain("agent.resumeOwned");

      const result = await relay.client.callTool(RESUME);

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ status: "launched" });
    });

    it("holds a session in a view to the view's drive rule", async () => {
      const refuseViewWrite = vi.fn(() => ({
        code: "DRIVEN_ELSEWHERE",
        message: "studio-02 has control of this project.",
      }));
      const inView = await relayed("full", { refuseViewWrite }, false);

      const result = await inView.client.callTool(RESUME);

      expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
      expect(inView.deps.handleAgentResumeOwned).not.toHaveBeenCalled();
    });
  });

  // A relay is admitted to the runner (#13501); these hold it to the drive rule.
  describe("the command runner, past its own caller gate", () => {
    const admitted = (overrides: Partial<SessionServerDeps>) => relayed("core", overrides);

    it("runs only where it is bound, and only while its Shell drives there", async () => {
      const refuseWrite = vi.fn((projectId: string | undefined) =>
        projectId === "elsewhere"
          ? { code: "VALIDATION_ERROR", message: "This call can only act in project project-1." }
          : { code: "DRIVEN_ELSEWHERE", message: "studio-02 has control of this project." }
      );
      const handleProjectRunCommand = vi.fn().mockResolvedValue({ exitCode: 0 });
      const relay = await admitted({
        relay: { shellName: "greg-mbp", refuseWrite },
        handleProjectRunCommand,
      });

      const elsewhere = await relay.client.callTool({
        name: "project.runCommand",
        arguments: { projectId: "elsewhere", command: "git status" },
      });
      expect(errorCode(elsewhere as { content: unknown })).toBe("VALIDATION_ERROR");
      const driven = await relay.client.callTool({
        name: "project.runCommand",
        arguments: { projectId: "project-1", command: "git status" },
      });
      expect(errorCode(driven as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
      expect(handleProjectRunCommand).not.toHaveBeenCalled();

      refuseWrite.mockReturnValue(null as never);
      const ran = await relay.client.callTool({
        name: "project.runCommand",
        arguments: { projectId: "project-1", command: "git status" },
      });
      expect(ran.isError).not.toBe(true);
      expect(handleProjectRunCommand).toHaveBeenCalledTimes(1);
      expect(typeof handleProjectRunCommand.mock.calls[0]?.[2]).toBe("function");
    });

    it("asks once more right before the spawn, refusing if its Shell lost control meanwhile", async () => {
      const refuseWrite = vi.fn(() => null as { code: string; message: string } | null);
      const handleProjectRunCommand = vi.fn(
        async (_args: unknown, _signal: AbortSignal, authorize?: () => void) => {
          // A takeover lands while the command resolves its project.
          refuseWrite.mockReturnValue({
            code: "DRIVEN_ELSEWHERE",
            message: "studio-02 has control of this project.",
          });
          authorize?.();
          return { exitCode: 0 };
        }
      );
      const relay = await admitted({
        relay: { shellName: "greg-mbp", refuseWrite },
        handleProjectRunCommand: handleProjectRunCommand as never,
      });

      const result = await relay.client.callTool({
        name: "project.runCommand",
        arguments: { projectId: "project-1", command: "git status" },
      });
      expect(errorCode(result as { content: unknown })).toBe("DRIVEN_ELSEWHERE");
      expect(refuseWrite).toHaveBeenCalledTimes(2);
    });
  });

  it("stamps the Shell's callId on this host's audit record of the call", async () => {
    const relay = await relayed("core");
    await relay.client.callTool({
      name: "terminal.list",
      arguments: {},
      _meta: { [RELAY_CALL_ID_META_KEY]: "call-123" },
    });

    expect(relay.deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ toolId: "terminal.list", relayCallId: "call-123" })
    );
  });

  it("records a call its Shell ran under its own assistant's Never ask as that, not as unasked (#15698)", async () => {
    // A recipe makes an agent's create confirm-gated.
    const manifest = [...MANIFEST, entry("worktree.createWithRecipe", "command")];
    const skipped = {
      result: { ok: true, result: { ran: true } },
      authorization: "skip-preference",
    };
    const answering = (answer: unknown) => ({
      requestManifest: vi.fn().mockResolvedValue(manifest),
      getCachedManifest: vi.fn(() => manifest),
      dispatchAction: vi.fn().mockResolvedValue(answer),
    });
    const create = (harness: Harness) =>
      harness.client.callTool({
        name: "worktree.createWithRecipe",
        arguments: { recipeId: "inrepo-work" },
        _meta: { [RELAY_CALL_ID_META_KEY]: "call-123" },
      });
    const recorded = (harness: Harness) =>
      (harness.deps.appendAuditRecord as ReturnType<typeof vi.fn>).mock.calls.map(
        ([record]) => record as Record<string, unknown>
      );

    const relay = await relayed("full", answering(skipped));
    await create(relay);
    // Its Shell's answer that says no skip records none.
    const asked = await relayed("full", answering({ result: { ok: true, result: { ran: true } } }));
    await create(asked);
    // The same answer for a session that isn't relayed speaks for nobody's preference.
    const plain = await relayed("full", answering(skipped), false);
    await create(plain);

    expect(relay.deps.dispatchAction).toHaveBeenCalledWith(
      "worktree.createWithRecipe",
      expect.objectContaining({ recipeId: "inrepo-work" }),
      false,
      undefined,
      "call-123"
    );
    expect(recorded(relay)).toEqual([
      expect.objectContaining({
        toolId: "worktree.createWithRecipe",
        authorization: "skip-preference",
      }),
    ]);
    expect(recorded(asked)).toHaveLength(1);
    expect(recorded(asked)[0]).not.toHaveProperty("authorization");
    expect(recorded(plain)).toHaveLength(1);
    expect(recorded(plain)[0]).not.toHaveProperty("authorization");
  });

  it("ignores a callId on a session that isn't relayed", async () => {
    const plain = await relayed("core", {}, false);
    await plain.client.callTool({
      name: "terminal.list",
      arguments: {},
      _meta: { [RELAY_CALL_ID_META_KEY]: "call-123" },
    });

    const [input] = (plain.deps.appendAuditRecord as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(input).not.toHaveProperty("relayCallId");
  });
});

describe("host.call on this machine's own assistant session (#13493)", () => {
  it("is listed from the session's start, hosts or not, and carries the session's tier", async () => {
    const store = new SessionStore(() => {});
    const sessionId = "help-transport";
    store.sessionTierMap.set(sessionId, "full");
    store.sessionOriginMap.set(sessionId, "help");
    store.sessionHelpIdMap.set(sessionId, "help-1");
    const run = vi.fn(async () => ({
      ok: true as const,
      value: {
        outcome: "ok" as const,
        detail: null,
        retryAfterMs: null,
        callId: "c1",
        result: { isError: false, structured: { terminals: [] }, text: null },
      },
    }));
    const server = createSessionServer(sessionId, {
      sessionStore: store,
      sessionRole: "relay",
      requestManifest: vi.fn().mockResolvedValue(MANIFEST),
      dispatchAction: vi.fn(),
      handleWaitUntilIdle: vi.fn(),
      handleWaitUntilIdleBatch: vi.fn(),
      handleSkillsSearch: vi.fn(() => ({ skills: [] })),
      handleSkillsLoad: vi.fn(),
      handleProjectRunCheck: vi.fn(),
      handleProjectRunCommand: vi.fn(),
      handleAgentResumeOwned: vi.fn(),
      handleTerminalGetStatusViewless: vi.fn(),
      handleTerminalReadLastMessageOwned: vi.fn(),
      isTerminalIdInUse: vi.fn(() => false),
      appendAuditRecord: vi.fn(),
      getCachedManifest: vi.fn(() => MANIFEST),
      hostControl: {
        isCallReachable: () => true,
        run,
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    store.relaySessions.set(sessionId, { transport: serverTransport, server });
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    open.push({
      client,
      store,
      deps: {} as SessionServerDeps,
      close: async () => {
        await client.close();
        store.drain();
        store.grantCache.dispose();
      },
    });

    // Listed from the session's start, whether or not a host exists yet.
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("host.call");

    const args = { hostId: "studio", projectId: "p", tool: "terminal.list", args: {} };
    const result = await client.callTool({ name: "host.call", arguments: args });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ outcome: "ok", callId: "c1" });
    expect(run).toHaveBeenCalledWith("host.call", args, {
      tier: "full",
      noteSkipPreference: expect.any(Function),
      // The request's own abort, so a cancelled host.call is cancelled on its host (#17985).
      signal: expect.any(AbortSignal),
    });

    // Cancelling the request aborts that very signal, while the call is still out.
    let heard: AbortSignal | undefined;
    // Widened: this answer isn't the plain `ok` the mock was first given.
    (run as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_toolId, _args, context) => {
      heard = (context as { signal: AbortSignal }).signal;
      await new Promise((resolve) => heard!.addEventListener("abort", resolve, { once: true }));
      return {
        ok: true as const,
        value: {
          outcome: "ambiguous" as const,
          detail: "cancelled",
          retryAfterMs: null,
          callId: "c2",
          result: null,
        },
      };
    });
    const controller = new AbortController();
    const cancelled = client.callTool({ name: "host.call", arguments: args }, undefined, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(heard).toBeDefined());
    expect(heard!.aborted).toBe(false);
    controller.abort();
    await expect(cancelled).rejects.toThrow();
    await vi.waitFor(() => expect(heard!.aborted).toBe(true));
  });

  it("records a host.call whose call ran there under this machine's own Never ask (#15698)", async () => {
    const store = new SessionStore(() => {});
    const sessionId = "help-transport";
    store.sessionTierMap.set(sessionId, "full");
    store.sessionOriginMap.set(sessionId, "help");
    store.sessionHelpIdMap.set(sessionId, "help-1");
    let skipOnCall = true;
    const run = vi.fn(async (_tool: string, _args: unknown, context?: HostCallContext) => {
      if (skipOnCall) context?.noteSkipPreference?.();
      return {
        ok: true as const,
        value: {
          outcome: "ok" as const,
          detail: null,
          retryAfterMs: null,
          callId: "c1",
          result: { isError: false, structured: {}, text: null },
        },
      };
    });
    const appendAuditRecord = vi.fn();
    const server = createSessionServer(sessionId, {
      sessionStore: store,
      sessionRole: "relay",
      requestManifest: vi.fn().mockResolvedValue(MANIFEST),
      dispatchAction: vi.fn(),
      handleWaitUntilIdle: vi.fn(),
      handleWaitUntilIdleBatch: vi.fn(),
      handleSkillsSearch: vi.fn(() => ({ skills: [] })),
      handleSkillsLoad: vi.fn(),
      handleProjectRunCheck: vi.fn(),
      handleProjectRunCommand: vi.fn(),
      handleAgentResumeOwned: vi.fn(),
      handleTerminalGetStatusViewless: vi.fn(),
      handleTerminalReadLastMessageOwned: vi.fn(),
      isTerminalIdInUse: vi.fn(() => false),
      appendAuditRecord,
      getCachedManifest: vi.fn(() => MANIFEST),
      hostControl: { isCallReachable: () => true, run },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    store.relaySessions.set(sessionId, { transport: serverTransport, server });
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    open.push({
      client,
      store,
      deps: {} as SessionServerDeps,
      close: async () => {
        await client.close();
        store.drain();
        store.grantCache.dispose();
      },
    });

    const args = {
      hostId: "studio",
      projectId: "p",
      tool: "worktree.deleteOwned",
      args: { worktreeId: "/wt/x" },
    };
    await client.callTool({ name: "host.call", arguments: args });
    skipOnCall = false;
    await client.callTool({ name: "host.call", arguments: args });

    const [skipped, asked] = appendAuditRecord.mock.calls.map(([record]) => record);
    expect(skipped).toMatchObject({ toolId: "host.call", authorization: "skip-preference" });
    expect(asked).toMatchObject({ toolId: "host.call" });
    expect(asked).not.toHaveProperty("authorization");
  });

  it("records a host.settings apply the person handed over as the skip preference (#16752)", async () => {
    const store = new SessionStore(() => {});
    const sessionId = "help-settings";
    store.sessionTierMap.set(sessionId, "full");
    store.sessionOriginMap.set(sessionId, "help");
    store.sessionHelpIdMap.set(sessionId, "help-1");
    let skipOnCall = true;
    const run = vi.fn(async (_tool: string, _args: unknown, context?: HostCallContext) => {
      if (skipOnCall) context?.noteSkipPreference?.();
      return {
        ok: true as const,
        value: {
          outcome: "ok" as const,
          detail: null,
          retryAfterMs: null,
          ticket: null,
          hosts: [],
        },
      };
    });
    const appendAuditRecord = vi.fn();
    const manifest = [...MANIFEST, entry("host.settings", "command")];
    const server = createSessionServer(sessionId, {
      sessionStore: store,
      sessionRole: "relay",
      requestManifest: vi.fn().mockResolvedValue(manifest),
      dispatchAction: vi.fn(),
      handleWaitUntilIdle: vi.fn(),
      handleWaitUntilIdleBatch: vi.fn(),
      handleSkillsSearch: vi.fn(() => ({ skills: [] })),
      handleSkillsLoad: vi.fn(),
      handleProjectRunCheck: vi.fn(),
      handleProjectRunCommand: vi.fn(),
      handleAgentResumeOwned: vi.fn(),
      handleTerminalGetStatusViewless: vi.fn(),
      handleTerminalReadLastMessageOwned: vi.fn(),
      isTerminalIdInUse: vi.fn(() => false),
      appendAuditRecord,
      getCachedManifest: vi.fn(() => manifest),
      hostControl: { isCallReachable: () => true, run },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    store.relaySessions.set(sessionId, { transport: serverTransport, server });
    const client = new Client({ name: "test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    open.push({
      client,
      store,
      deps: {} as SessionServerDeps,
      close: async () => {
        await client.close();
        store.drain();
        store.grantCache.dispose();
      },
    });

    const args = { operation: "apply", ticket: "t-1" };
    await client.callTool({ name: "host.settings", arguments: args });
    skipOnCall = false;
    await client.callTool({ name: "host.settings", arguments: args });

    expect(run).toHaveBeenCalledWith("host.settings", args, {
      tier: "full",
      noteSkipPreference: expect.any(Function),
    });
    const [skipped, asked] = appendAuditRecord.mock.calls.map(([record]) => record);
    expect(skipped).toMatchObject({ toolId: "host.settings", authorization: "skip-preference" });
    expect(asked).toMatchObject({ toolId: "host.settings" });
    expect(asked).not.toHaveProperty("authorization");
  });
});

// #14552: the global Assistant's runtime refuses what it may not relay, so the target never names it.
describe("a relayed session for the calling Shell's global Assistant", () => {
  const SEARCH_RESULTS = {
    totalMatches: 4,
    results: [
      entry("terminal.list"),
      entry("agent.launch", "command"),
      entry("project.runCommand", "command"),
      entry("project.runCheck", "command"),
    ],
  };

  async function searched(global: boolean) {
    const relay = await relayed("full", {
      dispatchAction: vi.fn().mockResolvedValue({ result: { ok: true, result: SEARCH_RESULTS } }),
      relay: {
        shellName: "greg-mbp",
        ...(global ? { global: true as const } : {}),
        refuseWrite: vi.fn(() => null),
      },
    });
    const result = await relay.client.callTool({
      name: "actions.search",
      arguments: { query: "run" },
    });
    const [first] = result.content as Array<{ text: string }>;
    const ids = (JSON.parse(first!.text) as { results: ActionManifestEntry[] }).results.map(
      (found) => found.id
    );
    const listed = (await relay.client.listTools()).tools.map((tool) => tool.name);
    return { ids, listed };
  }

  it("finds only the tools the global Assistant may call through host.call", async () => {
    const { ids, listed } = await searched(true);
    expect(ids).toEqual(["terminal.list", "agent.launch"]);
    expect(listed).toEqual(expect.arrayContaining(["terminal.list", "agent.launch"]));
    for (const withheld of ["project.runCommand", "project.runCheck"]) {
      expect(listed).not.toContain(withheld);
    }
  });

  it("leaves another machine's project assistant finding the command runner", async () => {
    const { ids, listed } = await searched(false);
    expect(ids).toEqual([
      "terminal.list",
      "agent.launch",
      "project.runCommand",
      "project.runCheck",
    ]);
    expect(listed).toContain("project.runCommand");
  });
});

// #18153: this machine's global Assistant reaches a project's plugin actions
// that opted into `assistantReach`, through `host.call`; no other relay does.
describe("plugin actions for a global Assistant (#18153, #18255)", () => {
  const REACH = "acme.stages.resume";
  const PLUGIN_MANIFEST = [
    ...MANIFEST,
    { ...entry(REACH, "command", "confirm"), pluginId: "acme.stages" },
  ];
  let uninstall: () => void = () => {};

  afterEach(() => uninstall());

  function install(): void {
    uninstall = setPluginAssistantReachSource({
      has: (id) => id === REACH,
      ids: () => [REACH],
    });
  }

  async function open(tier: "core" | "full", caller: { global?: true; local?: true }) {
    const dispatchAction = vi.fn(async (actionId: string, _args: unknown) =>
      actionId === "actions.search"
        ? {
            result: {
              ok: true as const,
              result: { totalMatches: PLUGIN_MANIFEST.length, results: PLUGIN_MANIFEST },
            },
          }
        : { result: { ok: true as const, result: { ran: true } } }
    );
    const relay = await relayed(tier, {
      requestManifest: vi.fn().mockResolvedValue(PLUGIN_MANIFEST),
      getCachedManifest: vi.fn(() => PLUGIN_MANIFEST),
      dispatchAction,
      relay: { shellName: "greg-mbp", ...caller, refuseWrite: vi.fn(() => null) },
    });
    // Read the surface, a search and a call the way a relayed `host.call` sends one.
    const probe = async (callId: string) => {
      const listed = (await relay.client.listTools()).tools.map((tool) => tool.name);
      const search = await relay.client.callTool({
        name: "actions.search",
        arguments: { query: "stages" },
      });
      const [first] = search.content as Array<{ text: string }>;
      const searched = (JSON.parse(first!.text) as { results: ActionManifestEntry[] }).results.map(
        (hit) => hit.id
      );
      const called = (await relay.client.callTool({
        name: REACH,
        arguments: { stageId: "s1" },
        _meta: { [RELAY_CALL_ID_META_KEY]: callId },
      })) as { content: unknown; isError?: boolean };
      return { listed, searched, called };
    };
    const dispatchedReach = () =>
      dispatchAction.mock.calls.filter(([actionId]) => actionId === REACH).length;
    return { probe, dispatchAction, dispatchedReach };
  }

  it.each(
    (["core", "full"] as const).flatMap((tier) =>
      (
        [
          ["this machine's global Assistant", { global: true as const, local: true as const }],
          // Reaching here at all means this host lets other machines' assistants work here.
          ["another machine's global Assistant", { global: true as const }],
        ] as const
      ).map(([label, caller]) => [label, tier, caller] as const)
    )
  )(
    "lists, finds and dispatches it unconfirmed for %s, so the project's view asks, at %s",
    async (_label, tier, caller) => {
      install();
      const session = await open(tier, caller);
      const { listed, searched, called } = await session.probe("call-1");
      expect(listed).toContain(REACH);
      expect(searched).toContain(REACH);
      expect(called.isError).not.toBe(true);
      expect(session.dispatchAction).toHaveBeenCalledWith(
        REACH,
        { stageId: "s1" },
        false,
        undefined,
        "call-1"
      );
    }
  );

  it.each(
    (["core", "full"] as const).flatMap((tier) =>
      (
        [
          ["one of this machine's project assistants", { local: true as const }],
          ["another machine's project assistant", {}],
        ] as const
      ).map(([label, caller]) => [label, tier, caller] as const)
    )
  )("keeps it from %s at %s", async (_label, tier, caller) => {
    install();
    const session = await open(tier, caller);
    const { listed, searched, called } = await session.probe("call-1");
    expect(listed).not.toContain(REACH);
    expect(searched).not.toContain(REACH);
    expect(called.isError).toBe(true);
    expect(errorCode(called)).toBe("NOT_FOUND");
    expect(session.dispatchedReach()).toBe(0);
  });

  it("reaches nothing on the same session once the plugin stops naming it", async () => {
    install();
    const session = await open("full", { global: true, local: true });
    expect((await session.probe("call-1")).called.isError).not.toBe(true);

    uninstall();
    const { listed, searched, called } = await session.probe("call-2");
    expect(listed).not.toContain(REACH);
    expect(searched).not.toContain(REACH);
    expect(called.isError).toBe(true);
    expect(errorCode(called)).toBe("NOT_FOUND");
    expect(session.dispatchedReach()).toBe(1);
  });
});
