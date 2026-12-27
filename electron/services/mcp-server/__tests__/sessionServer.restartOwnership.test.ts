import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionManifestEntry } from "../../../../shared/types/actions.js";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
  },
}));

import { createSessionServer, type SessionServerDeps } from "../sessionServer.js";
import { SessionStore as RealSessionStore } from "../sessionStore.js";
import { MCP_DEDUP_TTL_MS } from "../shared.js";
import {
  helpConversationKey,
  helpOwnershipPrincipal,
  relayConversationKey,
  relayOwnershipPrincipal,
} from "../resourceOwnership.js";
import type { TerminalProcessRecord } from "../worktreeProcessGuard.js";
import type { WorktreeGitObservation } from "../worktreeRetirementGit.js";
import {
  _resetAssistantPaneCreationsForTests,
  _setWorktreeIdentityReaderForTests,
  admitRestoredAssistantPanes,
  assistantPaneCreationLedgerFor,
  assistantPaneCreationObserver,
  attachAssistantPaneCreationLedger,
  attachAssistantPaneCreationPersistence,
  isKeptAssistantPane,
} from "../assistantPaneCreations.js";
import {
  callTool,
  fakeDeps,
  makeManifestEntry,
  seedLiveSession,
  toolErrorPayload,
} from "./helpers/sessionServerFixture.js";

const PROJECT = { kind: "project" as const, workspaceId: "proj-1", workspacePath: "/repo" };
/** Two Shells' proven senders, shaped as the host derives them. */
const SHELL_A = "a".repeat(64);
const SHELL_B = "b".repeat(64);

function manifest(): ActionManifestEntry[] {
  return [
    makeManifestEntry("agent.launch"),
    { ...makeManifestEntry("terminal.closeOwned"), kind: "command", danger: "safe" as const },
  ];
}

// #16845: an Assistant's conversation still owns what it launched after the
// app restarts and the conversation resumes on a new bearer. Each run is a new
// SessionStore over the same kept records, as a restart is.
describe("an Assistant's panes across a restart (#16845)", () => {
  const liveStores: RealSessionStore[] = [];
  let saved: unknown;
  const disk = {
    load: () => saved,
    save: (records: unknown) => {
      saved = JSON.parse(JSON.stringify(records));
    },
  };

  function startRun() {
    _resetAssistantPaneCreationsForTests();
    const store = new RealSessionStore(() => {}, {
      ownershipObserver: assistantPaneCreationObserver,
    });
    liveStores.push(store);
    attachAssistantPaneCreationPersistence(disk);
    attachAssistantPaneCreationLedger(store.resourceOwnership);
    // The launch takes the id main wrote into its arguments, as the renderer does.
    const dispatchAction = vi.fn().mockImplementation((actionId: string, args: unknown) => {
      const { requestedId, terminalId } = (args ?? {}) as Record<string, string>;
      if (actionId === "agent.launch") {
        return Promise.resolve({
          result: { ok: true, result: { launched: true, terminalId: requestedId } },
          dispatchedWorkspace: PROJECT,
        });
      }
      if (actionId === "terminal.close") {
        return Promise.resolve({ result: { ok: true, result: { closedIds: [terminalId] } } });
      }
      return Promise.resolve({ result: { ok: true, result: null } });
    });
    const deps = fakeDeps({
      sessionStore: store,
      dispatchAction,
      requestManifest: vi.fn().mockResolvedValue(manifest()),
      getCachedManifest: vi.fn(() => manifest()),
    });
    return { store, deps, dispatchAction };
  }

  function helpBearer(
    run: ReturnType<typeof startRun>,
    sessionId: string,
    helpSessionId: string,
    conversationId: string
  ) {
    seedLiveSession(run.store, sessionId, "external");
    run.store.sessionOriginMap.set(sessionId, "external");
    const principal = helpOwnershipPrincipal(helpSessionId);
    run.store.resourceOwnership.bindPrincipal(sessionId, principal);
    run.store.resourceOwnership.attachConversation(principal, helpConversationKey(conversationId));
    return createSessionServer(sessionId, run.deps);
  }

  function localRelayBearer(
    run: ReturnType<typeof startRun>,
    sessionId: string,
    helpSessionId: string,
    conversationId: string
  ) {
    seedLiveSession(run.store, sessionId, "external");
    run.store.sessionOriginMap.set(sessionId, "external");
    const principal = relayOwnershipPrincipal("local", helpSessionId);
    run.store.resourceOwnership.bindPrincipal(sessionId, principal);
    run.store.resourceOwnership.attachConversation(
      principal,
      relayConversationKey("local", conversationId)
    );
    return createSessionServer(sessionId, run.deps);
  }

  function relayBearer(
    run: ReturnType<typeof startRun>,
    sessionId: string,
    senderId: string,
    helpSessionId: string,
    conversationId: string
  ) {
    seedLiveSession(run.store, sessionId, "external");
    run.store.sessionOriginMap.set(sessionId, "external");
    const principal = relayOwnershipPrincipal(senderId, helpSessionId);
    run.store.resourceOwnership.bindPrincipal(sessionId, principal);
    run.store.resourceOwnership.attachConversation(
      principal,
      relayConversationKey(senderId, conversationId)
    );
    return createSessionServer(sessionId, run.deps);
  }

  /** The id main minted for the run's one launch. */
  function launchedId(run: ReturnType<typeof startRun>): string {
    const launch = run.dispatchAction.mock.calls.find(([actionId]) => actionId === "agent.launch");
    return (launch?.[1] as { requestedId: string }).requestedId;
  }

  afterEach(() => {
    while (liveStores.length > 0) {
      const store = liveStores.pop()!;
      store.drain();
      store.grantCache.dispose();
    }
    saved = undefined;
    _resetAssistantPaneCreationsForTests();
    vi.restoreAllMocks();
  });

  it("lets the resumed conversation close the pane it launched before the restart", async () => {
    const before = startRun();
    const launcher = helpBearer(before, "s-help-a", "help-a", "conv-1");
    await callTool(launcher, { name: "agent.launch", arguments: { agentId: "claude" } });
    const id = launchedId(before);
    expect(id).toMatch(/^claude-[0-9a-f]{4}$/);
    await Promise.resolve();

    const after = startRun();
    admitRestoredAssistantPanes("proj-1", [{ id, spawnedBy: "assistant" }], new Set(["conv-1"]));
    const resumed = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const closed = await callTool(resumed, {
      name: "terminal.closeOwned",
      arguments: { terminalId: id },
    });

    expect(closed.isError).toBeUndefined();
    expect(after.dispatchAction).toHaveBeenCalledWith(
      "terminal.close",
      expect.objectContaining({ terminalId: id }),
      false
    );
    // Closed, so the next restart gives it to no one.
    await Promise.resolve();
    expect(saved).toEqual({});
  });

  it("lets the global Assistant's resumed relay conversation close what it launched", async () => {
    const before = startRun();
    const launcher = localRelayBearer(before, "r-help-a", "help-global", "conv-g");
    await callTool(launcher, { name: "agent.launch", arguments: { agentId: "claude" } });
    const id = launchedId(before);
    await Promise.resolve();

    const after = startRun();
    admitRestoredAssistantPanes("proj-1", [{ id, spawnedBy: "mcp" }], new Set(["conv-g"]));
    const resumed = localRelayBearer(after, "r-help-b", "help-global-2", "conv-g");
    const closed = await callTool(resumed, {
      name: "terminal.closeOwned",
      arguments: { terminalId: id },
    });

    expect(closed.isError).toBeUndefined();
  });

  it("gives a fresh conversation nothing after the restart", async () => {
    const before = startRun();
    const launcher = helpBearer(before, "s-help-a", "help-a", "conv-1");
    await callTool(launcher, { name: "agent.launch", arguments: { agentId: "claude" } });
    const id = launchedId(before);
    await Promise.resolve();

    const after = startRun();
    admitRestoredAssistantPanes("proj-1", [{ id, spawnedBy: "assistant" }], new Set(["conv-1"]));
    const fresh = helpBearer(after, "s-help-c", "help-c", "conv-2");
    const refused = await callTool(fresh, {
      name: "terminal.closeOwned",
      arguments: { terminalId: id },
    });

    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");
  });

  it("keeps a launch that named its own id past the restart too (#18314)", async () => {
    const before = startRun();
    const launcher = helpBearer(before, "s-help-a", "help-a", "conv-1");
    const launched = await callTool(launcher, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "mine-1" },
    });
    expect(launched.isError).toBeUndefined();
    expect(
      before.store.resourceOwnership.get(
        before.store.resourceOwnership.ownerOf("s-help-a"),
        "terminal",
        "mine-1"
      )
    ).toBeDefined();
    await Promise.resolve();

    const after = startRun();
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "mine-1", spawnedBy: "assistant" }],
      new Set(["conv-1"])
    );
    // Another conversation still gets nothing under the name.
    const other = helpBearer(after, "s-help-c", "help-c", "conv-2");
    const refused = await callTool(other, {
      name: "terminal.closeOwned",
      arguments: { terminalId: "mine-1" },
    });
    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");

    const resumed = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const closed = await callTool(resumed, {
      name: "terminal.closeOwned",
      arguments: { terminalId: "mine-1" },
    });

    expect(closed.isError).toBeUndefined();
    expect(after.dispatchAction).toHaveBeenCalledWith(
      "terminal.close",
      expect.objectContaining({ terminalId: "mine-1" }),
      false
    );
  });

  it("holds a caller-named id while its launch dispatches, then until its answer is forgotten", async () => {
    const run = startRun();
    let finish!: () => void;
    run.dispatchAction.mockImplementationOnce(
      (_actionId: string, args: unknown) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              result: {
                ok: true,
                result: {
                  launched: true,
                  terminalId: (args as { requestedId: string }).requestedId,
                },
              },
              dispatchedWorkspace: PROJECT,
            });
        })
    );
    const first = relayBearer(run, "r-remote-a", SHELL_A, "help-a", "conv-a");
    const second = relayBearer(run, "r-remote-b", SHELL_B, "help-b", "conv-b");
    const launching = callTool(first, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "batch-7" },
    });
    await vi.waitFor(() => expect(run.dispatchAction).toHaveBeenCalledTimes(1));

    const refused = await callTool(second, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "batch-7" },
    });
    expect(toolErrorPayload(refused).code).toBe("VALIDATION_ERROR");
    expect(run.dispatchAction).toHaveBeenCalledTimes(1);

    finish();
    expect((await launching).isError).toBeUndefined();
    const again = () =>
      callTool(second, {
        name: "agent.launch",
        arguments: { agentId: "claude", requestedId: "batch-7" },
      });
    // Settled, but a repeat of the first launch would still be answered with
    // the id, so no other launch takes it until that answer expires (#18577).
    expect(toolErrorPayload(await again()).code).toBe("VALIDATION_ERROR");
    expect(run.dispatchAction).toHaveBeenCalledTimes(1);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + MCP_DEDUP_TTL_MS + 1);
    try {
      expect((await again()).isError).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it("holds a caller-named id a while after its launch went unanswered", async () => {
    vi.useFakeTimers();
    const run = startRun();
    run.dispatchAction.mockRejectedValueOnce(new Error("Action dispatch timed out: agent.launch"));
    const first = relayBearer(run, "r-remote-a", SHELL_A, "help-a", "conv-a");
    const second = relayBearer(run, "r-remote-b", SHELL_B, "help-b", "conv-b");
    const launch = () =>
      callTool(second, {
        name: "agent.launch",
        arguments: { agentId: "claude", requestedId: "batch-7" },
      });

    const timedOut = await callTool(first, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "batch-7" },
    });
    expect(timedOut.isError).toBe(true);
    // The renderer may still be launching under it.
    expect(toolErrorPayload(await launch()).code).toBe("VALIDATION_ERROR");

    await vi.advanceTimersByTimeAsync(60_000);
    expect((await launch()).isError).toBeUndefined();
    vi.useRealTimers();
  });

  it("refuses a launch under a caller-named id a restart kept", async () => {
    const before = startRun();
    const launcher = relayBearer(before, "r-remote-a", SHELL_A, "help-a", "conv-r");
    await callTool(launcher, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "batch-7" },
    });
    await Promise.resolve();

    const after = startRun();
    vi.mocked(after.deps.isTerminalIdInUse).mockImplementation(isKeptAssistantPane);
    // Another conversation retrying under the same name, before the pane is back.
    const other = relayBearer(after, "r-remote-x", SHELL_A, "help-x", "conv-other");
    const refused = await callTool(other, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "batch-7" },
    });

    expect(toolErrorPayload(refused).code).toBe("VALIDATION_ERROR");
    expect(after.dispatchAction).not.toHaveBeenCalledWith(
      "agent.launch",
      expect.anything(),
      expect.anything()
    );
  });

  it("lets another machine's resumed conversation close what it launched before this host restarted (#18314)", async () => {
    const before = startRun();
    const launcher = relayBearer(before, "r-remote-a", SHELL_A, "help-a", "conv-r");
    const launched = await callTool(launcher, {
      name: "agent.launch",
      arguments: { agentId: "claude", requestedId: "wb0954-u3041" },
    });
    expect(launched.isError).toBeUndefined();
    await Promise.resolve();

    const after = startRun();
    // The host has no lane pointer for another machine's conversation.
    admitRestoredAssistantPanes("proj-1", [{ id: "wb0954-u3041", spawnedBy: "mcp" }], new Set());
    // Another Shell naming the same conversation id gets nothing.
    const spoof = relayBearer(after, "r-remote-x", SHELL_B, "help-x", "conv-r");
    const refused = await callTool(spoof, {
      name: "terminal.closeOwned",
      arguments: { terminalId: "wb0954-u3041" },
    });
    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");

    const resumed = relayBearer(after, "r-remote-b", SHELL_A, "help-b", "conv-r");
    const closed = await callTool(resumed, {
      name: "terminal.closeOwned",
      arguments: { terminalId: "wb0954-u3041" },
    });
    expect(closed.isError).toBeUndefined();
    expect(after.dispatchAction).toHaveBeenCalledWith(
      "terminal.close",
      expect.objectContaining({ terminalId: "wb0954-u3041" }),
      false
    );
  });

  it("lets a launch that lands after its session was gone end what an earlier run kept for the id", async () => {
    const before = startRun();
    const launcher = helpBearer(before, "s-help-a", "help-a", "conv-1");
    await callTool(launcher, { name: "agent.launch", arguments: { agentId: "claude" } });
    const id = launchedId(before);
    await Promise.resolve();
    expect(Object.keys(saved as object)).toEqual([id]);

    // Next run: an api-key client's launch lands under the same id, and its
    // session is gone by the time the result does.
    const after = startRun();
    seedLiveSession(after.store, "s-api", "external");
    after.store.sessionOriginMap.set("s-api", "external");
    const api = createSessionServer("s-api", after.deps);
    after.dispatchAction.mockImplementationOnce(async () => {
      after.store.sessions.delete("s-api");
      return {
        result: { ok: true, result: { launched: true, terminalId: id } },
        dispatchedWorkspace: PROJECT,
      };
    });
    await callTool(api, { name: "agent.launch", arguments: { agentId: "claude" } });
    admitRestoredAssistantPanes("proj-1", [{ id, spawnedBy: "assistant" }], new Set(["conv-1"]));
    const resumed = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const refused = await callTool(resumed, {
      name: "terminal.closeOwned",
      arguments: { terminalId: id },
    });

    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");
    expect(after.store.resourceOwnership.creatorOf("terminal", id)).toBeUndefined();
  });
});

// #18318: a conversation still retires or deletes a worktree it created before
// the restart, and only that worktree. Each run is a new SessionStore over the
// same kept records; what sits at the path is `atPath`, read as main reads the
// worktree's creation stamp.
describe("an Assistant's worktrees across a restart (#18318)", () => {
  const WORKTREE = "/repo-worktrees/feature";
  const CLEAN: WorktreeGitObservation = {
    headOid: "a".repeat(40),
    branch: "feature",
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    changedEntries: 0,
    hiddenFromStatus: 0,
    unpushedCommits: 0,
  };
  const liveStores: RealSessionStore[] = [];
  let saved: unknown;
  let savedWorktrees: unknown;
  let atPath: string | null;
  let identityReads: number;
  /** What happens while a retirement waits for its panes to exit. */
  let onExitWait: () => void;
  const disk = {
    load: () => saved,
    save: (records: unknown) => {
      saved = JSON.parse(JSON.stringify(records));
    },
    loadWorktrees: () => savedWorktrees,
    saveWorktrees: (records: unknown) => {
      savedWorktrees = JSON.parse(JSON.stringify(records));
    },
  };
  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  function manifest(): ActionManifestEntry[] {
    return [
      makeManifestEntry("agent.launch"),
      { ...makeManifestEntry("terminal.closeOwned"), kind: "command", danger: "safe" as const },
      { ...makeManifestEntry("worktree.deleteOwned"), kind: "command", danger: "confirm" as const },
      { ...makeManifestEntry("worktree.retireOwned"), kind: "command", danger: "confirm" as const },
    ];
  }

  /**
   * One run: main tracks each pane under `generation`, a hydrate's restore of
   * a saved pane started `restoreGeneration`, and the census is `processes`.
   */
  function startRun(generation = 1, restoreGeneration: number | null = null) {
    _resetAssistantPaneCreationsForTests();
    _setWorktreeIdentityReaderForTests(async () => {
      identityReads += 1;
      return atPath;
    });
    const store = new RealSessionStore(() => {}, {
      ownershipObserver: assistantPaneCreationObserver,
      launchGenerationOf: () => generation,
      restoreGenerationOf: () => restoreGeneration,
    });
    liveStores.push(store);
    attachAssistantPaneCreationPersistence(disk);
    attachAssistantPaneCreationLedger(
      assistantPaneCreationLedgerFor(
        store.resourceOwnership,
        store.terminalAdoption,
        () => null,
        (conversationKey, terminalId, record) =>
          store.workerCreations.noteRestored(conversationKey, terminalId, record)
      )
    );
    const census: { processes: TerminalProcessRecord[] } = { processes: [] };
    const dispatchAction = vi.fn<NonNullable<SessionServerDeps["dispatchAction"]>>(
      async (actionId, args) => {
        if (actionId === "terminal.close") {
          const terminalId = (args as { terminalId: string }).terminalId;
          census.processes = census.processes.map((record) =>
            record.id === terminalId ? { ...record, isTrashed: true } : record
          );
          return { result: { ok: true, result: { closedIds: [terminalId] } } };
        }
        return { result: { ok: true, result: null } };
      }
    );
    const deps = fakeDeps({
      sessionStore: store,
      dispatchAction,
      requestManifest: vi.fn().mockResolvedValue(manifest()),
      getCachedManifest: vi.fn(() => manifest()),
      readTerminalProcesses: vi.fn(async () => census.processes),
      readWorktreeGit: vi.fn(async () => CLEAN),
      terminalGenerationOf: () => generation,
      waitForClosedPanelExits: vi.fn<NonNullable<SessionServerDeps["waitForClosedPanelExits"]>>(
        async (targets) => {
          onExitWait();
          const ids = new Set(targets.map((target) => target.terminalId));
          census.processes = census.processes.map((record) =>
            ids.has(record.id) ? { ...record, isExited: true } : record
          );
          return {
            processes: targets.map(({ terminalId }) => ({
              terminalId,
              outcome: "exited" as const,
              exitCode: 0,
              graceEnded: true,
            })),
          };
        }
      ),
    });
    return { store, deps, census, dispatchAction };
  }

  function helpBearer(
    run: ReturnType<typeof startRun>,
    sessionId: string,
    helpSessionId: string,
    conversationId: string
  ) {
    seedLiveSession(run.store, sessionId, "core");
    run.store.sessionOriginMap.set(sessionId, "external");
    const principal = helpOwnershipPrincipal(helpSessionId);
    run.store.resourceOwnership.bindPrincipal(sessionId, principal);
    run.store.resourceOwnership.attachConversation(principal, helpConversationKey(conversationId));
    return {
      server: createSessionServer(sessionId, run.deps),
      owner: run.store.resourceOwnership.ownerOf(sessionId),
    };
  }

  /** Run one: the conversation creates the worktree and a pane in it. */
  async function createdBeforeRestart() {
    const before = startRun();
    const { owner } = helpBearer(before, "s-help-a", "help-a", "conv-1");
    before.store.resourceOwnership.record(
      owner,
      [
        { kind: "worktree", id: WORKTREE },
        { kind: "terminal", id: "claude-7f3a" },
      ],
      "proj-1"
    );
    await settle();
  }

  const ownPane = (launchGeneration: number): TerminalProcessRecord => ({
    id: "claude-7f3a",
    worktreeId: WORKTREE,
    cwd: WORKTREE,
    isExited: false,
    launchGeneration,
  });

  beforeEach(() => {
    atPath = "stamp-1";
    identityReads = 0;
    onExitWait = () => {};
  });

  afterEach(() => {
    while (liveStores.length > 0) {
      const store = liveStores.pop()!;
      store.drain();
      store.grantCache.dispose();
    }
    saved = undefined;
    savedWorktrees = undefined;
    _resetAssistantPaneCreationsForTests();
    vi.restoreAllMocks();
  });

  it("lets the resumed conversation delete the worktree it created before the restart", async () => {
    await createdBeforeRestart();

    const after = startRun();
    const { server } = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const deleted = await callTool(server, {
      name: "worktree.deleteOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(deleted.isError).toBeUndefined();
    expect(after.dispatchAction).toHaveBeenCalledWith(
      "worktree.delete",
      expect.objectContaining({ worktreeId: WORKTREE }),
      false
    );
    await settle();
    expect(savedWorktrees).toEqual({});
  });

  it("refuses a worktree made again at the path, as every miss reads", async () => {
    await createdBeforeRestart();
    atPath = "stamp-2";

    const after = startRun();
    const { server } = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const refused = await callTool(server, {
      name: "worktree.deleteOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");
    expect(after.dispatchAction).not.toHaveBeenCalled();
    await settle();
    expect(savedWorktrees).toEqual({});
  });

  it("refuses another conversation the worktree", async () => {
    await createdBeforeRestart();

    const after = startRun();
    identityReads = 0;
    const { server } = helpBearer(after, "s-help-c", "help-c", "conv-2");
    const refused = await callTool(server, {
      name: "worktree.retireOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(toolErrorPayload(refused).code).toBe("RESOURCE_NOT_OWNED");
    expect(after.dispatchAction).not.toHaveBeenCalled();
    // Nothing about the path was read for it, and the owner's record stands.
    expect(identityReads).toBe(0);
    expect(after.deps.readWorktreeGit).not.toHaveBeenCalled();
    expect((savedWorktrees as Record<string, unknown>)[WORKTREE]).toBeDefined();
  });

  it("retires it, counting the pane the restore started as the conversation's own", async () => {
    await createdBeforeRestart();

    const after = startRun(3, 3);
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "claude-7f3a", spawnedBy: "assistant" }],
      new Set(["conv-1"])
    );
    after.census.processes = [ownPane(3)];
    const { server } = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const retired = await callTool(server, {
      name: "worktree.retireOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(retired.isError).toBeUndefined();
    expect(after.dispatchAction.mock.calls.map(([id]) => id)).toEqual([
      "terminal.close",
      "worktree.delete",
    ]);
  });

  it("refuses the retire while a run the person started under the pane's id is there", async () => {
    await createdBeforeRestart();

    const after = startRun(4, 3);
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "claude-7f3a", spawnedBy: "assistant" }],
      new Set(["conv-1"])
    );
    // The person restarted the pane since, or a crash replayed it: a run the
    // conversation never launched.
    after.census.processes = [ownPane(4)];
    const { server } = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const refused = await callTool(server, {
      name: "worktree.retireOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(toolErrorPayload(refused)).toMatchObject({
      code: "DISABLED",
      details: {
        check: "processes",
        terminals: [
          expect.objectContaining({ terminalId: "claude-7f3a", createdByThisSession: false }),
        ],
      },
    });
    expect(after.dispatchAction).not.toHaveBeenCalled();
  });

  it("stops before the delete when the worktree is replaced while its panes exit", async () => {
    await createdBeforeRestart();

    const after = startRun(3, 3);
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "claude-7f3a", spawnedBy: "assistant" }],
      new Set(["conv-1"])
    );
    after.census.processes = [ownPane(3)];
    onExitWait = () => {
      atPath = "stamp-2";
    };
    const { server } = helpBearer(after, "s-help-b", "help-b", "conv-1");
    const refused = await callTool(server, {
      name: "worktree.retireOwned",
      arguments: { worktreeId: WORKTREE },
    });

    expect(refused.isError).toBe(true);
    expect(after.dispatchAction.mock.calls.map(([id]) => id)).toEqual(["terminal.close"]);
    await settle();
    expect(savedWorktrees).toEqual({});
    expect(after.store.resourceOwnership.creatorOf("worktree", WORKTREE)).toBeUndefined();
  });
});
