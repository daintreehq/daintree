import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";

const testHomeDir = vi.hoisted(
  () => `${process.cwd()}/.vitest-mcp-adoption-${Math.random().toString(36).slice(2)}`
);

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => testHomeDir),
    setPath: vi.fn(),
    getVersion: vi.fn(() => "0.0.0-test"),
    commandLine: { appendSwitch: vi.fn() },
    on: vi.fn(),
    once: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  ipcMain: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn(), handle: vi.fn() },
  webContents: { fromId: vi.fn(() => null), getAllWebContents: vi.fn(() => []) },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

vi.mock("../../window/windowRef.js", () => ({
  getProjectViewManager: () => null,
  getWindowRegistry: () => null,
  setWindowRegistry: vi.fn(),
}));

vi.mock("../../window/webContentsRegistry.js", () => ({
  getWebContentsForProject: () => [],
  getProjectForWebContents: () => null,
}));

import { McpServerService, mcpServerService } from "../McpServerService.js";
import {
  helpOwnershipPrincipal,
  principalOwnerKey,
  relayConversationKey,
  relayOwnershipPrincipal,
} from "../mcp-server/resourceOwnership.js";
import { supersedeByPluginLaunch } from "../mcp-server/assistantPaneCreations.js";
import { getAgentAvailabilityStore } from "../AgentAvailabilityStore.js";
import { getMcpServerServiceRef, setPtyClientRef } from "../../window/serviceRefs.js";
import { events } from "../events.js";
import {
  _resetAssistantPaneCreationsForTests,
  attachAssistantPaneCreationPersistence,
  isKeptAssistantPane,
} from "../mcp-server/assistantPaneCreations.js";
import type { PtyClient } from "../PtyClient.js";
import type { OrchestratorPaneIdentity } from "../McpPaneConfigService.js";
import { routeHostEvent, type PtyEventRouterDeps } from "../pty/PtyEventRouter.js";
import type { PtyHostSpawnOptions } from "../../../shared/types/pty-host.js";
import type { McpHttpSession } from "../mcp-server/shared.js";
import { helpNotifyKey, paneNotifyKey, workerNotifyKey } from "../mcp-server/terminalNotify.js";

const ORCHESTRATOR: OrchestratorPaneIdentity = {
  principalId: "principal-orch",
  tier: "core",
  workspaceId: "project-a",
};

// Hand-over decisions (#12490) are made in the service from main-side facts
// alone — the pane's bearer, the pty-host's spawn tracking and the ownership
// ledger — so this suite drives the service with those facts and nothing the
// renderer could forge.
describe("McpServerService terminal hand-over (#12490)", () => {
  const service = new McpServerService();
  const terminals = new Map<string, string | null>();
  const generations = new Map<string, number>();
  const gone = new Set<string>();

  beforeEach(() => {
    gone.clear();
    terminals.clear();
    generations.clear();
    terminals.set("terminal-1", "project-a");
    terminals.set("pane-orch", "project-a");
    generations.set("terminal-1", 3);
    setPtyClientRef({
      isTerminalGone: (id: string) => gone.has(id),
      hasTerminal: (id: string) => terminals.has(id),
      getTerminalProjectId: (id: string) => terminals.get(id) ?? null,
      getLaunchGeneration: (id: string) => generations.get(id) ?? null,
    } as unknown as PtyClient);
  });

  afterEach(() => {
    for (const adoption of service.listTerminalAdoptions()) {
      service.releaseTerminalAdoption(adoption.terminalId);
    }
    service._sessionStore.resourceOwnership.revokePrincipal(ORCHESTRATOR.principalId);
    setPtyClientRef(null);
  });

  afterAll(() => {
    service._sessionStore.drain();
    service._sessionStore.grantCache.dispose();
  });

  function adopt(overrides: Partial<Parameters<McpServerService["adoptTerminal"]>[0]> = {}) {
    return service.adoptTerminal({
      terminalId: "terminal-1",
      orchestratorPaneId: "pane-orch",
      orchestrator: ORCHESTRATOR,
      callerWorkspaceId: "project-a",
      ...overrides,
    });
  }

  it("hands a running terminal to a pane that can submit input", () => {
    const result = adopt();

    expect(result).toEqual({
      status: "handed-over",
      adoption: {
        terminalId: "terminal-1",
        orchestratorPaneId: "pane-orch",
        adoptedAt: expect.any(Number),
      },
    });
    expect(service.listTerminalAdoptions().map((a) => a.terminalId)).toEqual(["terminal-1"]);
  });

  it("refuses a pane with no bearer, and one whose tier cannot submit input", () => {
    expect(adopt({ orchestrator: null })).toEqual({
      status: "refused",
      reason: "not-orchestrator",
    });
    // Both tool sets carry `terminal.sendCommandOwned` for a pane bearer, so
    // `off` is the one tier left that could only read a handed-over terminal.
    expect(adopt({ orchestrator: { ...ORCHESTRATOR, tier: "off" } })).toEqual({
      status: "refused",
      reason: "not-orchestrator",
    });
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses the pane itself, a terminal that is gone, and a terminal in another project", () => {
    expect(adopt({ terminalId: "pane-orch" })).toMatchObject({ reason: "self" });
    expect(adopt({ terminalId: "terminal-gone" })).toMatchObject({ reason: "terminal-gone" });

    terminals.set("terminal-elsewhere", "project-b");
    expect(adopt({ terminalId: "terminal-elsewhere" })).toMatchObject({ reason: "other-project" });
    // The view the user acted in counts too: one project's view cannot hand
    // over a terminal that belongs to another.
    expect(adopt({ callerWorkspaceId: "project-b" })).toMatchObject({ reason: "other-project" });
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses a terminal another client launched, and says so when the pane launched it itself", () => {
    const ownership = service._sessionStore.resourceOwnership;
    ownership.record("s-api", [{ kind: "terminal", id: "terminal-1" }]);
    expect(adopt()).toMatchObject({ reason: "launched-by-another" });
    ownership.clearSession("s-api");

    ownership.bindPrincipal("s-orch", ORCHESTRATOR.principalId);
    ownership.record(ownership.ownerOf("s-orch"), [{ kind: "terminal", id: "terminal-1" }]);
    expect(adopt()).toMatchObject({ reason: "launched-by-orchestrator" });
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses a second pane and names the one already driving the terminal", () => {
    adopt();

    const second = adopt({
      orchestratorPaneId: "pane-other",
      orchestrator: { ...ORCHESTRATOR, principalId: "principal-other" },
    });

    expect(second).toEqual({
      status: "refused",
      reason: "already-handed",
      heldByPaneId: "pane-orch",
    });
  });

  it("ends when the orchestrator's bearer is revoked, as a relaunch does", () => {
    adopt();

    service.revokeOwnershipPrincipal(ORCHESTRATOR.principalId);

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("drops what a revoked pane bearer held for its own workers, unfenced (#18172)", () => {
    const revoke = vi.spyOn(service.getWorkerSteerQueue(), "revokePrincipal");

    service.revokeOwnershipPrincipal(ORCHESTRATOR.principalId);

    // Under the owner key the pane's calls held them by, as `ownerOf` gives it.
    expect(revoke).toHaveBeenCalledWith(principalOwnerKey(ORCHESTRATOR.principalId));
    revoke.mockRestore();
  });

  it("lets no restart give a trashed pane back to the conversation that launched it (#16845)", () => {
    _resetAssistantPaneCreationsForTests();
    attachAssistantPaneCreationPersistence({
      load: () => ({
        "terminal-9": { scope: "help", conversationId: "c", projectId: "p", seenAt: Date.now() },
      }),
      save: () => {},
    });
    expect(isKeptAssistantPane("terminal-9")).toBe(true);

    events.emit("terminal:trashed", { id: "terminal-9", expiresAt: Date.now() + 60_000 });

    expect(isKeptAssistantPane("terminal-9")).toBe(false);
    _resetAssistantPaneCreationsForTests();
  });

  it("ends what an earlier run kept for an id once it starts in another project (#16845)", () => {
    const ownership = (
      service as unknown as {
        sessionStore: {
          resourceOwnership: import("../mcp-server/resourceOwnership.js").ResourceOwnershipLedger;
        };
      }
    ).sessionStore.resourceOwnership;
    ownership.restoreIfUnclaimed(
      "conversation\u0000help\u0000c",
      { kind: "terminal", id: "kept-1" },
      "proj-a"
    );

    events.emit("terminal:lifecycle", {
      type: "spawned",
      terminalId: "kept-1",
      projectId: "proj-a",
      kind: "agent",
      timestamp: Date.now(),
    });
    expect(ownership.creatorOf("terminal", "kept-1")).toBeDefined();
    events.emit("terminal:lifecycle", {
      type: "spawned",
      terminalId: "kept-1",
      projectId: "proj-b",
      kind: "agent",
      timestamp: Date.now(),
    });

    expect(ownership.creatorOf("terminal", "kept-1")).toBeUndefined();
  });

  it("knows a launched terminal is closed from the trash until it opens again, and once it is gone (#18577)", () => {
    const store = service._sessionStore;
    expect(store.isTerminalClosed("terminal-7")).toBe(false);

    const trash = () => events.emit("terminal:trashed", { id: "terminal-7", expiresAt: 1 });
    trash();
    expect(store.isTerminalClosed("terminal-7")).toBe(true);
    // Its grace ran out, and it is still shutting down.
    events.emit("terminal:trash-cleared", { id: "terminal-7", expiresAt: 1 });
    expect(store.isTerminalClosed("terminal-7")).toBe(true);

    events.emit("terminal:restored", { id: "terminal-7" });
    expect(store.isTerminalClosed("terminal-7")).toBe(false);

    trash();
    events.emit("terminal:lifecycle", {
      type: "spawned",
      terminalId: "terminal-7",
      kind: "agent",
      timestamp: 1,
    });
    expect(store.isTerminalClosed("terminal-7")).toBe(false);

    gone.add("terminal-7");
    expect(store.isTerminalClosed("terminal-7")).toBe(true);
  });

  it("retires a launch's remembered answer when a plugin's launch takes its id (#18577)", () => {
    const opened = (terminalId: string) => ({ terminalId, endsWithPanel: true });
    const entry = (terminalId: string) => ({
      result: { content: [] },
      expiresAt: Date.now() + 60_000,
      argsHash: terminalId,
      opened: opened(terminalId) as { terminalId: string; superseded?: boolean } & ReturnType<
        typeof opened
      >,
    });
    const taken = entry("terminal-7");
    const other = entry("terminal-8");
    const cache = service._sessionStore.dedupResultCache;
    cache.set("s-1", new Map([["a", taken]]));
    cache.set("s-2", new Map([["b", other]]));
    try {
      const launched = (launchedAs: string | null) =>
        ({ ok: true, result: { terminalId: launchedAs } }) as const;
      supersedeByPluginLaunch("agent.launch", launched(null), "project-b");
      expect(taken.opened.superseded).toBeUndefined();
      supersedeByPluginLaunch("agent.launch", launched("terminal-7"), "project-b");
      expect(taken.opened.superseded).toBe(true);
      expect(other.opened.superseded).toBeUndefined();
    } finally {
      cache.clear();
    }
  });

  it("ends when the handed-over terminal is trashed", () => {
    adopt();

    events.emit("terminal:trashed", { id: "terminal-1", expiresAt: Date.now() + 60_000 });

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  const spawned = (launchGeneration: number) => ({ success: true, launchGeneration });
  const failed = (launchGeneration: number, code = "ENOENT") => ({
    success: false,
    launchGeneration,
    error: { code },
  });

  it("survives the spawn result of the launch it was made against, and earlier ones", () => {
    // A terminal can be handed over while its own spawn is still pending; the
    // confirmation of that very launch is not a new process.
    adopt();

    service.handleTerminalSpawnResult("terminal-1", spawned(3));
    service.handleTerminalSpawnResult("terminal-1", spawned(2));
    service.handleTerminalSpawnResult("terminal-1", failed(2));
    // A respawn refused because the process is still running leaves it running.
    service.handleTerminalSpawnResult("terminal-1", failed(4, "TERMINAL_ALREADY_LIVE"));

    expect(service.listTerminalAdoptions().map((a) => a.terminalId)).toEqual(["terminal-1"]);
  });

  it("ends when a later launch takes the id, or the handed-over launch never starts", () => {
    adopt();
    service.handleTerminalSpawnResult("terminal-1", spawned(4));
    expect(service.listTerminalAdoptions()).toEqual([]);

    adopt();
    service.handleTerminalSpawnResult("terminal-1", failed(3));
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("ends when crash recovery fails to bring the process back", () => {
    // A pty-host crash reports no exit for the process it lost; the failed
    // respawn is the only word that it is gone.
    adopt();

    service.handleTerminalSpawnResult("terminal-1", failed(4));

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("ends on a spawn result it cannot place", () => {
    generations.delete("terminal-1");
    adopt();

    service.handleTerminalSpawnResult("terminal-1", spawned(3));

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("ends when the handed-over process exits", () => {
    adopt();
    // A natural exit or a kill leaves nothing tracked under the id.
    terminals.delete("terminal-1");
    generations.delete("terminal-1");

    service.handleTerminalExit("terminal-1");

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  /**
   * An exit is placed by what main still tracks under the id, which holds only
   * because of how the pty event router treats `pendingSpawns` on the way out.
   * These two cases drive the real router over the maps the fake PtyClient
   * reads, so the difference between a process that ended on its own and one
   * whose kill is still in flight is the router's, not this suite's.
   */
  function routerOver(state: {
    pendingSpawns: Map<string, PtyHostSpawnOptions>;
    pendingKillCount: Map<string, number>;
  }): PtyEventRouterDeps {
    const emitter = new EventEmitter();
    emitter.on("exit", (id: string) => {
      service.handleTerminalExit(id);
    });
    setPtyClientRef({
      hasTerminal: (id: string) => state.pendingSpawns.has(id),
      getTerminalProjectId: () => "project-a",
      getLaunchGeneration: (id: string) => state.pendingSpawns.get(id)?.launchGeneration ?? null,
    } as unknown as PtyClient);
    return {
      isDisposed: () => false,
      broker: { resolve: () => true },
      emitter,
      state: { ...state, terminalPids: new Map() },
      callbacks: {
        onReady: () => {},
        onPong: () => {},
        onTerminalRemovedFromTrash: () => {},
      },
      logWarn: () => {},
    };
  }

  const tracking = (launchGeneration: number) =>
    new Map<string, PtyHostSpawnOptions>([
      ["terminal-1", { id: "terminal-1", launchGeneration } as unknown as PtyHostSpawnOptions],
    ]);

  it("ends when the handed-over process exits on its own", () => {
    const deps = routerOver({ pendingSpawns: tracking(3), pendingKillCount: new Map() });
    adopt();

    routeHostEvent({ type: "exit", id: "terminal-1", exitCode: 0 }, deps);

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("outlives a predecessor's exit that the router routes as a queued kill", () => {
    // kill() dropped generation 3 and the respawn registered 4 under the id
    // before 3's exit landed, so the exit decrements the queued kill and
    // leaves the successor — the handed-over process — tracked.
    const deps = routerOver({
      pendingSpawns: tracking(4),
      pendingKillCount: new Map([["terminal-1", 1]]),
    });
    adopt();

    routeHostEvent({ type: "exit", id: "terminal-1", exitCode: 0 }, deps);

    expect(service.listTerminalAdoptions().map((a) => a.terminalId)).toEqual(["terminal-1"]);
  });

  it("outlives a killed predecessor's exit that lands after the successor was handed over", () => {
    // Kill generation 2, respawn as generation 3, hand 3 over, then 2's exit.
    adopt();

    service.handleTerminalExit("terminal-1");

    expect(service.listTerminalAdoptions().map((a) => a.terminalId)).toEqual(["terminal-1"]);
  });

  it("ends when a restart has already replaced the handed-over process", () => {
    adopt();
    generations.set("terminal-1", 4);

    service.handleTerminalExit("terminal-1");

    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("tells subscribers the whole list on every change", () => {
    const listener = vi.fn();
    const off = service.onTerminalAdoptionsChange(listener);

    adopt();
    service.releaseTerminalAdoption("terminal-1");
    off();
    adopt();

    expect(listener.mock.calls.map(([adoptions]) => adoptions.length)).toEqual([1, 0]);
  });

  it("offers only panes that can submit input and are still tracked by the host", () => {
    terminals.set("pane-reader", "project-a");
    terminals.set("pane-full", "project-a");

    expect(
      service.filterOrchestratorPanes([
        { paneId: "pane-orch", ...ORCHESTRATOR },
        { paneId: "pane-full", ...ORCHESTRATOR, tier: "full" },
        { paneId: "pane-reader", ...ORCHESTRATOR, tier: "off" },
        { paneId: "pane-exited", ...ORCHESTRATOR },
      ])
    ).toEqual(["pane-orch", "pane-full"]);
  });
});

describe("McpServerService help-bearer revocation (#12993)", () => {
  const service = new McpServerService();

  it("revokes the help session's principal even when no transport is connected", () => {
    const ledger = service._sessionStore.resourceOwnership;
    const principal = helpOwnershipPrincipal("help-session-1");
    const other = helpOwnershipPrincipal("help-session-2");
    ledger.bindPrincipal("transport-1", principal);
    ledger.bindPrincipal("transport-2", other);
    ledger.record(ledger.ownerOf("transport-1"), [{ kind: "worktree", id: "/repo/wt-1" }]);
    ledger.record(ledger.ownerOf("transport-2"), [{ kind: "worktree", id: "/repo/wt-2" }]);
    // The help session's last transport already dropped: only the principal is left.
    ledger.clearAllSessions();

    service.disconnectHelpBearer("help-token-never-connected", "help-session-1");

    expect(ledger.creatorOf("worktree", "/repo/wt-1")).toBeUndefined();
    expect(ledger.creatorOf("worktree", "/repo/wt-2")).toBe(principalOwnerKey(other));
    ledger.revokePrincipal(other);
  });

  it("still tears the bearer's transports down when revoking the principal throws", () => {
    const lookup = vi
      .spyOn(
        (service as unknown as { httpLifecycle: { findHelpBearerHash(t: string): string | null } })
          .httpLifecycle,
        "findHelpBearerHash"
      )
      .mockReturnValue("hash-help");
    const teardown = vi
      .spyOn(service, "disconnectBearer")
      .mockReturnValue({ tokenHash: "hash-help", disconnected: true });
    const revoke = vi.spyOn(service, "revokeOwnershipPrincipal").mockImplementation(() => {
      throw new Error("ledger failed");
    });
    try {
      expect(() => service.disconnectHelpBearer("help-token", "help-session-3")).toThrow(
        "ledger failed"
      );
      expect(lookup).toHaveBeenCalledWith("help-token");
      expect(teardown).toHaveBeenCalledWith("hash-help");
    } finally {
      teardown.mockRestore();
      revoke.mockRestore();
      lookup.mockRestore();
    }
  });

  it("retires a taken-over assistant's transports and keeps what it owns (#13360)", () => {
    const ledger = service._sessionStore.resourceOwnership;
    const principal = helpOwnershipPrincipal("help-session-4");
    ledger.bindPrincipal("transport-4", principal);
    ledger.record(ledger.ownerOf("transport-4"), [{ kind: "worktree", id: "/repo/wt-4" }]);
    const lookup = vi
      .spyOn(
        (service as unknown as { httpLifecycle: { findHelpBearerHash(t: string): string | null } })
          .httpLifecycle,
        "findHelpBearerHash"
      )
      .mockReturnValue("hash-help-4");
    const teardown = vi
      .spyOn(service, "disconnectBearer")
      .mockReturnValue({ tokenHash: "hash-help-4", disconnected: true });
    const revoke = vi.spyOn(service, "revokeOwnershipPrincipal");
    try {
      service.resetHelpTransports("help-token-4");

      expect(lookup).toHaveBeenCalledWith("help-token-4");
      expect(teardown).toHaveBeenCalledWith("hash-help-4");
      expect(revoke).not.toHaveBeenCalled();
      // Unlike a revoke, the principal survives: the worktree it made is still its own.
      expect(ledger.creatorOf("worktree", "/repo/wt-4")).toBe(principalOwnerKey(principal));
    } finally {
      teardown.mockRestore();
      revoke.mockRestore();
      lookup.mockRestore();
      ledger.revokePrincipal(principal);
    }
  });
});

function fakeHttpSession(): McpHttpSession {
  return {
    transport: {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as McpHttpSession["transport"],
    server: {} as McpHttpSession["server"],
    idleTimer: setTimeout(() => {}, 1_000_000),
  };
}

// The composition seam #11790 depends on spans three layers that are otherwise
// only ever tested in isolation: SessionStore's binding predicate, the bridge's
// lease registry, and the accessor ProjectViewManager reads through the
// callback main.ts injects. Every layer can be correct while the seam is wired
// backwards, so this suite exercises the seam itself.
describe("McpServerService.getWorkspaceViewActivity (#11790)", () => {
  // One service for the suite, reset between tests. Construction subscribes to
  // the global event bus and the sleep service, and `stop()` deliberately keeps
  // those (they must survive a server restart) — so a fresh instance per test
  // would leave every previous one subscribed and reachable.
  const service: McpServerService = new McpServerService();

  beforeEach(() => {
    service._sessionStore.drain();
    service._viewLeases.clear();
  });

  afterAll(() => {
    service._sessionStore.drain();
    service._sessionStore.grantCache.dispose();
  });

  /** Register a live, workspace-bound external session the way a handshake does. */
  function bindLiveSession(sessionId: string, workspaceId: string): void {
    service._sessionStore.httpSessions.set(sessionId, fakeHttpSession());
    service._sessionStore.sessionOriginMap.set(sessionId, "external");
    service._sessionStore.sessionWorkspaceMap.set(sessionId, workspaceId);
  }

  it("reports nothing protected when there are no sessions and no calls", () => {
    expect(service.getWorkspaceViewActivity("ws-a", 101)).toEqual({
      dispatchLease: false,
      liveBinding: false,
    });
  });

  it("surfaces a live binding, keyed by workspace id", () => {
    bindLiveSession("s1", "ws-a");

    expect(service.getWorkspaceViewActivity("ws-a", 101).liveBinding).toBe(true);
    // Keyed by workspace, so an unrelated workspace on the same view is unaffected.
    expect(service.getWorkspaceViewActivity("ws-b", 101).liveBinding).toBe(false);
  });

  it("surfaces a dispatch lease, keyed by WebContents id", () => {
    const release = service._viewLeases.acquire(101);

    // The two halves must not be crossed: the lease answers for the view, the
    // binding for the workspace.
    expect(service.getWorkspaceViewActivity("ws-a", 101).dispatchLease).toBe(true);
    expect(service.getWorkspaceViewActivity("ws-a", 202).dispatchLease).toBe(false);
    expect(service.getWorkspaceViewActivity("ws-a", 101).liveBinding).toBe(false);

    release();
    expect(service.getWorkspaceViewActivity("ws-a", 101).dispatchLease).toBe(false);
  });

  it("reports both halves independently for the same workspace and view", () => {
    bindLiveSession("s1", "ws-a");
    service._viewLeases.acquire(101);

    expect(service.getWorkspaceViewActivity("ws-a", 101)).toEqual({
      dispatchLease: true,
      liveBinding: true,
    });
  });

  it("drops the binding when the session is revoked, without touching leases", () => {
    bindLiveSession("s1", "ws-a");
    service._viewLeases.acquire(101);

    service._sessionStore.revokeSession("s1");

    expect(service.getWorkspaceViewActivity("ws-a", 101)).toEqual({
      dispatchLease: true,
      liveBinding: false,
    });
  });

  it("stop() drops leases so a view is not pinned for a renderer that will never answer", async () => {
    service._viewLeases.acquire(101);

    await service.stop();

    expect(service.getWorkspaceViewActivity("ws-a", 101).dispatchLease).toBe(false);
  });

  it("publishes the singleton to serviceRefs at module scope", () => {
    // main.ts reads the activity callback through this ref. If the publication
    // is dropped, every ProjectViewManager silently sees "not protected" and
    // both defects come back with the whole suite still green.
    expect(getMcpServerServiceRef()).toBe(mcpServerService);
  });
});

// A host's MCP server reaches the local view that drives its project through
// this machine's renderer bridge. The bridge's response listeners otherwise
// exist only while this machine's own server runs, so the passthrough has to
// bring them up itself, once.
describe("McpServerService terminal hand-over to the global assistant (#14161)", () => {
  const service = new McpServerService();
  const terminals = new Map<string, string | null>();
  const generations = new Map<string, number>();
  const GLOBAL = { sessionId: "help-global", terminalId: "terminal-global" };
  const globalOwner = principalOwnerKey(relayOwnershipPrincipal("local", GLOBAL.sessionId));

  beforeEach(() => {
    terminals.clear();
    generations.clear();
    terminals.set("terminal-1", "project-a");
    generations.set("terminal-1", 3);
    setPtyClientRef({
      hasTerminal: (id: string) => terminals.has(id),
      getTerminalProjectId: (id: string) => terminals.get(id) ?? null,
      getLaunchGeneration: (id: string) => generations.get(id) ?? null,
    } as unknown as PtyClient);
  });

  afterEach(() => {
    for (const adoption of service.listTerminalAdoptions()) {
      service.releaseTerminalAdoption(adoption.terminalId);
    }
    setPtyClientRef(null);
  });

  afterAll(() => {
    service._sessionStore.drain();
    service._sessionStore.grantCache.dispose();
  });

  function adoptGlobal(
    overrides: Partial<Parameters<McpServerService["adoptTerminalForGlobalAssistant"]>[0]> = {}
  ) {
    return service.adoptTerminalForGlobalAssistant({
      terminalId: "terminal-1",
      global: GLOBAL,
      callerWorkspaceId: "project-a",
      ...overrides,
    });
  }

  it("holds the hand-over by the principal its host.call sessions in that project bind", () => {
    expect(adoptGlobal()).toEqual({
      status: "handed-over",
      adoption: {
        terminalId: "terminal-1",
        orchestratorPaneId: GLOBAL.terminalId,
        recipient: "global-assistant",
        adoptedAt: expect.any(Number),
      },
    });
    const ownership = service._sessionStore.resourceOwnership;
    ownership.bindPrincipal("relay-session", relayOwnershipPrincipal("local", GLOBAL.sessionId));
    expect(ownership.ownerOf("relay-session")).toBe(globalOwner);
    expect(
      service._sessionStore.terminalAdoption.get(globalOwner, "terminal-1")?.launchGeneration
    ).toBe(3);
    // Another of this machine's assistants holds nothing by it.
    const other = principalOwnerKey(relayOwnershipPrincipal("local", "help-other"));
    expect(service._sessionStore.terminalAdoption.get(other, "terminal-1")).toBeUndefined();
    ownership.clearSession("relay-session");
  });

  it("moves the coordinator's hand-overs to the session taking over, or back to the person (#18143)", () => {
    adoptGlobal();
    const NEXT = { sessionId: "help-global-2", terminalId: "terminal-global-2" };
    const nextOwner = principalOwnerKey(relayOwnershipPrincipal("local", NEXT.sessionId));
    const adoption = service._sessionStore.terminalAdoption;

    service.handOverGlobalAssistantWork(GLOBAL.sessionId, NEXT);

    expect(adoption.get(globalOwner, "terminal-1")).toBeUndefined();
    expect(adoption.get(nextOwner, "terminal-1")).toMatchObject({
      orchestratorPaneId: NEXT.terminalId,
      recipient: "global-assistant",
      launchGeneration: 3,
    });
    expect(service.listTerminalAdoptions()).toEqual([
      expect.objectContaining({ terminalId: "terminal-1", orchestratorPaneId: NEXT.terminalId }),
    ]);

    // To a session that isn't running, nothing can drive it: the person has it back.
    service.handOverGlobalAssistantWork(NEXT.sessionId, null);
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses with no assistant running, its own PTY, and an assistant's terminal", () => {
    expect(adoptGlobal({ global: null })).toMatchObject({ reason: "not-orchestrator" });
    terminals.set(GLOBAL.terminalId, null);
    expect(adoptGlobal({ terminalId: GLOBAL.terminalId })).toMatchObject({ reason: "self" });
    terminals.set("terminal-help", "project-a");
    generations.set("terminal-help", 1);
    const store = getAgentAvailabilityStore();
    vi.spyOn(store, "isHelpTerminal").mockImplementation((id) => id === "terminal-help");
    expect(adoptGlobal({ terminalId: "terminal-help" })).toMatchObject({
      reason: "assistant-terminal",
    });
    vi.mocked(store.isHelpTerminal).mockRestore();
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("knows an assistant by main's own binding, before any view marks it", () => {
    terminals.set("terminal-headless", "project-a");
    generations.set("terminal-headless", 1);
    service.setSessionIdResolver((id) => (id === "terminal-headless" ? "help-headless" : null));
    try {
      expect(adoptGlobal({ terminalId: "terminal-headless" })).toMatchObject({
        reason: "assistant-terminal",
      });
      expect(
        service.adoptTerminal({
          terminalId: "terminal-headless",
          orchestratorPaneId: "pane-orch",
          orchestrator: { principalId: "principal-orch", tier: "core", workspaceId: "project-a" },
          callerWorkspaceId: "project-a",
        })
      ).toMatchObject({ reason: "assistant-terminal" });
    } finally {
      service.setSessionIdResolver(() => null);
    }
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses a terminal in no project or another view's, and one whose launch main can't name", () => {
    terminals.set("terminal-loose", null);
    generations.set("terminal-loose", 1);
    expect(adoptGlobal({ terminalId: "terminal-loose" })).toMatchObject({
      reason: "other-project",
    });
    expect(adoptGlobal({ callerWorkspaceId: "project-b" })).toMatchObject({
      reason: "other-project",
    });
    generations.delete("terminal-1");
    expect(adoptGlobal()).toMatchObject({ reason: "terminal-gone" });
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("refuses what someone else launched, and what it launched itself", () => {
    const ownership = service._sessionStore.resourceOwnership;
    ownership.record("s-api", [{ kind: "terminal", id: "terminal-1" }]);
    expect(adoptGlobal()).toMatchObject({ reason: "launched-by-another" });
    ownership.clearSession("s-api");

    ownership.bindPrincipal("relay-session", relayOwnershipPrincipal("local", GLOBAL.sessionId));
    ownership.record(globalOwner, [{ kind: "terminal", id: "terminal-1" }]);
    expect(adoptGlobal()).toMatchObject({ reason: "launched-by-orchestrator" });
    ownership.revokePrincipal(relayOwnershipPrincipal("local", GLOBAL.sessionId));
    ownership.clearSession("relay-session");
  });

  // #17919: what its conversation launched before a resume is still its own,
  // and the conversation forgotten, what it held is no one's.
  it("refuses what its conversation launched before a resume as its own, until the lane forgets it", () => {
    const ownership = service._sessionStore.resourceOwnership;
    const before = relayOwnershipPrincipal("local", "help-before-resume");
    ownership.bindPrincipal("relay-before", before);
    ownership.attachConversation(before, relayConversationKey("local", "conv-g"));
    ownership.record(principalOwnerKey(before), [{ kind: "terminal", id: "terminal-1" }]);
    service.retireRelayPrincipal("local", "help-before-resume", true);
    ownership.clearSession("relay-before");
    expect(adoptGlobal()).toMatchObject({ reason: "launched-by-another" });

    ownership.bindPrincipal("relay-session", relayOwnershipPrincipal("local", GLOBAL.sessionId));
    ownership.attachConversation(
      relayOwnershipPrincipal("local", GLOBAL.sessionId),
      relayConversationKey("local", "conv-g")
    );
    expect(adoptGlobal()).toMatchObject({ reason: "launched-by-orchestrator" });

    service.forgetAssistantConversation("conv-g");
    expect(adoptGlobal()).toMatchObject({ status: "handed-over" });
    ownership.revokePrincipal(relayOwnershipPrincipal("local", GLOBAL.sessionId));
    ownership.clearSession("relay-session");
  });

  it("ends with the assistant's session, however that session ended", () => {
    adoptGlobal();
    service.releaseRelayAdoptions("local", "help-other");
    expect(service.listTerminalAdoptions()).toHaveLength(1);
    service.releaseRelayAdoptions("local", GLOBAL.sessionId);
    expect(service.listTerminalAdoptions()).toEqual([]);

    adoptGlobal();
    service.retireRelayPrincipal("local", GLOBAL.sessionId);
    expect(service.listTerminalAdoptions()).toEqual([]);
  });

  it("drops the prompts the ended session held for workers, and no other session's (#16187)", () => {
    const queue = service.getWorkerSteerQueue();
    const revoke = vi.spyOn(queue, "revokePrincipal");

    // Held by the owner key a relayed session's calls run under, as `ownerOf` gives it.
    service.retireRelayPrincipal("local", GLOBAL.sessionId);
    expect(revoke).toHaveBeenLastCalledWith(globalOwner);

    // A remote session's end is fenced: its calls still being admitted hold nothing.
    service.endRelayHeldSends("sender-b", "help-b");
    expect(revoke).toHaveBeenLastCalledWith(
      principalOwnerKey(relayOwnershipPrincipal("sender-b", "help-b")),
      { fence: true }
    );
    revoke.mockRestore();
  });

  it("holds a prompt for an assistant on its own notice line, a worker's on the worker's (#16620)", () => {
    service.setSessionIdResolver((id) => (id === "terminal-headless" ? "help-headless" : null));
    service.setWorkerPrincipalResolver((id) => (id === "terminal-loose" ? null : "principal-w"));
    try {
      // The key the assistant's own notices and incoming wakes ride, ahead of any launcher's.
      expect(service.workerNoticePane("terminal-headless")).toEqual({
        key: helpNotifyKey("help-headless"),
        terminalId: "terminal-headless",
      });
      expect(service.workerNoticePane("terminal-1")).toEqual({
        key: paneNotifyKey("principal-w"),
        terminalId: "terminal-1",
      });
      expect(service.workerNoticePane("terminal-loose")).toEqual({
        key: workerNotifyKey("terminal-loose"),
        terminalId: "terminal-loose",
      });
    } finally {
      service.setSessionIdResolver(() => null);
      service.setWorkerPrincipalResolver(null);
    }
  });

  it("a replacement run is a new principal, handed nothing the old one held", () => {
    adoptGlobal();
    service.releaseRelayAdoptions("local", GLOBAL.sessionId);
    const next = { sessionId: "help-global-2", terminalId: "terminal-global-2" };
    const nextOwner = principalOwnerKey(relayOwnershipPrincipal("local", next.sessionId));
    expect(service._sessionStore.terminalAdoption.get(nextOwner, "terminal-1")).toBeUndefined();
    expect(adoptGlobal({ global: next })).toMatchObject({ status: "handed-over" });
  });
});

describe("McpServerService host passthroughs", () => {
  const service = new McpServerService();

  afterAll(() => {
    service._sessionStore.drain();
    service._sessionStore.grantCache.dispose();
  });

  it("dispatches into the named view with the host's approval options, listening once", async () => {
    const bridge = service._bridge;
    const setupListeners = vi.spyOn(bridge, "setupListeners").mockImplementation(() => {});
    const envelope = { result: { ok: true as const, result: null } };
    const dispatch = vi
      .spyOn(bridge, "dispatchActionForWebContents")
      .mockResolvedValue(envelope as never);
    const manifest = vi.spyOn(bridge, "requestManifestForWebContents").mockResolvedValue([]);

    await expect(
      service.dispatchActionForHost(11, "terminal.new", { a: 1 }, true, undefined, "external", {
        approvalOnly: true,
      })
    ).resolves.toBe(envelope);
    await service.requestManifestForHost(11);

    expect(dispatch).toHaveBeenCalledWith(
      11,
      "terminal.new",
      { a: 1 },
      true,
      undefined,
      "external",
      {
        approvalOnly: true,
      }
    );
    expect(manifest).toHaveBeenCalledWith(11);
    expect(setupListeners).toHaveBeenCalledTimes(1);
  });
});
