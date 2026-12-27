import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionManifestEntry } from "../../../../shared/types/actions.js";
import { parsePartialSuccessMessage } from "../../../../shared/utils/partialSuccess.js";

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
  },
}));

import { getViewlessHelpBaseManifest } from "../baseManifest.js";
import { SESSION_OWNERSHIP_NOTE } from "../sessionCallOwnership.js";
import { isLaunchIdHeld } from "../launchIds.js";
import { createSessionServer } from "../sessionServer.js";
import { RELAY_CALL_ID_META_KEY } from "../shared.js";
import { relayNoticePane, type TerminalNotifyHandlers } from "../terminalNotify.js";
import type { SessionServerDeps } from "../sessionServer.js";
import { SessionStore } from "../sessionStore.js";
import {
  callTool,
  fakeDeps,
  makeManifestEntry,
  seedLiveSession,
  toolErrorPayload,
} from "./helpers/sessionServerFixture.js";

const SOURCE = { kind: "newBranch", branchName: "feature/unit-1", fetchBase: true };
const WORKTREE = "/repo/.worktrees/feature-unit-1";

function manifest(): ActionManifestEntry[] {
  return [
    { ...makeManifestEntry("agent.launchInNewWorktree"), kind: "command" },
    { ...makeManifestEntry("worktree.createWithRecipe"), kind: "command" },
    makeManifestEntry("worktree.waitUntilReady"),
    { ...makeManifestEntry("agent.launch"), kind: "command" },
  ];
}

type Envelopes = Record<string, unknown | ((args: Record<string, unknown>) => unknown)>;

describe("agent.launchInNewWorktree through the session server (#15738)", () => {
  const stores: SessionStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.drain();
      store.grantCache.dispose();
    }
    vi.restoreAllMocks();
  });

  function harness(
    envelopes: Envelopes,
    tier: "core" | "full" | "external" = "core",
    overrides?: Partial<SessionServerDeps>
  ) {
    const store = new SessionStore(() => {});
    stores.push(store);
    seedLiveSession(store, "s-1", tier);
    // The rest are dispatch's confirmation, authorization and relay call id.
    const dispatchAction = vi.fn(
      (actionId: string, args: Record<string, unknown>, ..._rest: unknown[]) => {
        const envelope = envelopes[actionId];
        const value = typeof envelope === "function" ? envelope(args) : envelope;
        return Promise.resolve(value ?? { result: { ok: true, result: null } });
      }
    );
    const deps = fakeDeps({
      sessionStore: store,
      dispatchAction: dispatchAction as unknown as SessionServerDeps["dispatchAction"],
      requestManifest: vi.fn().mockResolvedValue(manifest()),
      getCachedManifest: vi.fn(() => manifest()),
      ...overrides,
    });
    return { store, deps, dispatchAction, server: createSessionServer("s-1", deps) };
  }

  const created = {
    result: {
      ok: true,
      result: {
        worktreeId: WORKTREE,
        worktreePath: WORKTREE,
        branch: "feature/unit-1",
        requestedBranch: "feature/unit-1",
        effectiveBranch: "feature/unit-1",
        recipeLaunched: false,
        spawnedTerminalCount: 0,
        spawnedTerminalIds: [],
        failedTerminalCount: 0,
        setupState: "running",
        startCommit: "abc123",
      },
    },
  };
  const ready = {
    result: {
      ok: true,
      result: {
        worktreeId: WORKTREE,
        setupState: "ready",
        stage: null,
        error: null,
        timedOut: false,
      },
    },
  };
  const launched = (args: Record<string, unknown>) => ({
    result: {
      ok: true,
      result: {
        launched: true,
        terminalId: args.requestedId,
        location: "grid",
        spawnStatus: null,
        worktreeId: args.worktreeId,
        worktreePath: args.worktreeId,
        branch: "feature/unit-1",
        cwd: args.worktreeId,
        cwdOutsideWorktree: false,
        panelLimit: null,
        reply: null,
      },
    },
  });

  it("creates, waits for setup, then launches into the new worktree, and owns both", async () => {
    const { store, dispatchAction, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": launched,
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", name: "Unit 1" },
    });

    expect(result.isError).toBeFalsy();
    expect(dispatchAction.mock.calls.map((call) => call[0])).toEqual([
      "worktree.createWithRecipe",
      "worktree.waitUntilReady",
      "agent.launch",
    ]);
    expect(dispatchAction.mock.calls[0]![1]).toEqual({ source: SOURCE });
    expect(dispatchAction.mock.calls[1]![1]).toMatchObject({ worktreeId: WORKTREE });
    const launchArgs = dispatchAction.mock.calls[2]![1];
    expect(launchArgs).toMatchObject({
      agentId: "claude",
      prompt: "Fix it",
      name: "Unit 1",
      worktreeId: WORKTREE,
    });
    expect(launchArgs).not.toHaveProperty("source");
    // The launch step got the id main mints for an MCP launch, as it would alone.
    expect(typeof launchArgs.requestedId).toBe("string");

    const value = result.structuredContent as Record<string, unknown>;
    expect(value.terminalId).toBe(launchArgs.requestedId);
    expect(value.worktreeId).toBe(WORKTREE);
    expect((value.creation as Record<string, unknown>).startCommit).toBe("abc123");
    expect((value.setup as Record<string, unknown>).setupState).toBe("ready");

    expect(store.resourceOwnership.owns("s-1", "worktree", WORKTREE)).toBe(true);
    expect(store.resourceOwnership.owns("s-1", "terminal", String(launchArgs.requestedId))).toBe(
      true
    );
  });

  it("stops before the launch when setup failed, and still owns the worktree", async () => {
    const { store, dispatchAction, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": {
        result: {
          ok: true,
          result: {
            worktreeId: WORKTREE,
            setupState: "failed",
            stage: "setup-script",
            error: "npm ci exited 1",
            timedOut: false,
          },
        },
      },
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
    });

    expect(result.isError).toBe(true);
    expect(dispatchAction.mock.calls.map((call) => call[0])).not.toContain("agent.launch");
    const payload = toolErrorPayload(result) as unknown as {
      code: string;
      retriable: boolean;
      message: string;
    };
    expect(payload.code).toBe("PARTIAL_SUCCESS");
    expect(payload.retriable).toBe(false);
    const partial = parsePartialSuccessMessage(payload.message)!.partialResult;
    expect(partial).toMatchObject({
      worktreeId: WORKTREE,
      stoppedAt: "setup",
      error: { code: "SETUP_FAILED" },
    });
    expect(store.resourceOwnership.owns("s-1", "worktree", WORKTREE)).toBe(true);
  });

  it("answers a declined launch with the still-owned worktree, not a bare failure", async () => {
    const { store, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": {
        result: {
          ok: true,
          result: {
            launched: false,
            terminalId: null,
            location: null,
            spawnStatus: "missing-cli",
            worktreeId: WORKTREE,
            worktreePath: WORKTREE,
            branch: "feature/unit-1",
            cwd: null,
            cwdOutsideWorktree: null,
            panelLimit: null,
            reply: null,
          },
        },
      },
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
    });

    const payload = toolErrorPayload(result) as unknown as { code: string; message: string };
    expect(payload.code).toBe("PARTIAL_SUCCESS");
    const partial = parsePartialSuccessMessage(payload.message)!.partialResult;
    expect(partial).toMatchObject({
      worktreeId: WORKTREE,
      stoppedAt: "launch",
      error: { code: "LAUNCH_DECLINED" },
      launch: { spawnStatus: "missing-cli" },
    });
    expect(store.resourceOwnership.owns("s-1", "worktree", WORKTREE)).toBe(true);
    expect(store.resourceOwnership.list("s-1").map(({ kind }) => kind)).toEqual(["worktree"]);
    // The ownership note follows only a launch that happened.
    expect(result.content).toHaveLength(1);
  });

  it("is listed to a session on a host with no window, where its steps run viewless", () => {
    const entry = getViewlessHelpBaseManifest().find(
      (candidate) => candidate.id === "agent.launchInNewWorktree"
    );
    const properties = (entry?.inputSchema as { properties?: Record<string, unknown> } | undefined)
      ?.properties;
    expect(Object.keys(properties ?? {})).toEqual(
      expect.arrayContaining(["source", "agentId", "setupTimeoutMs", "notify", "model"])
    );
    expect(properties).not.toHaveProperty("worktreeId");
  });

  it("is not on the external tier, where setup can't be waited on", async () => {
    const { dispatchAction, server } = harness({}, "external");

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
    });

    expect(result.isError).toBe(true);
    expect(toolErrorPayload(result).code).toBe("TIER_NOT_PERMITTED");
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("refuses a worktreeId before anything is created", async () => {
    const { dispatchAction, server } = harness({});

    await expect(
      callTool(server, {
        name: "agent.launchInNewWorktree",
        arguments: { source: SOURCE, agentId: "claude", worktreeId: "/elsewhere" },
      })
    ).rejects.toThrow(/takes no worktreeId/);
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("refuses a panel id already in use before anything is created", async () => {
    const { dispatchAction, server } = harness({}, "core", {
      isTerminalIdInUse: vi.fn((id: string) => id === "taken"),
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", requestedId: "taken" },
    });

    expect(toolErrorPayload(result).code).toBe("VALIDATION_ERROR");
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("answers a completed duplicate from its first run rather than launching again", async () => {
    const { dispatchAction, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": launched,
    });
    const call = {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it" },
    };

    const first = await callTool(server, call);
    const second = await callTool(server, call);

    expect(second.structuredContent).toEqual(first.structuredContent);
    expect(dispatchAction.mock.calls.filter((c) => c[0] === "agent.launch")).toHaveLength(1);
  });

  it("gives a different call naming the same source a worktree of its own", async () => {
    // Without a create key scoped to the call, the second create would be
    // answered from the first one's cache entry and both agents would share
    // one tree.
    let creates = 0;
    const { store, dispatchAction, server } = harness({
      "worktree.createWithRecipe": () => {
        const id = `${WORKTREE}-${++creates}`;
        return { result: { ok: true, result: { ...created.result.result, worktreeId: id } } };
      },
      "worktree.waitUntilReady": ready,
      "agent.launch": launched,
    });

    const first = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
    });
    const second = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "codex" },
    });

    const ids = [first, second].map(
      (result) => (result.structuredContent as Record<string, unknown>).worktreeId
    );
    expect(ids).toEqual([`${WORKTREE}-1`, `${WORKTREE}-2`]);
    expect(
      dispatchAction.mock.calls.filter((c) => c[0] === "agent.launch").map((c) => c[1].worktreeId)
    ).toEqual(ids);
    for (const id of ids)
      expect(store.resourceOwnership.owns("s-1", "worktree", String(id))).toBe(true);
  });

  it("answers a retry of a call that stopped after creating with its first answer", async () => {
    // However long setup ran: the composite's own answer is what is kept,
    // not the create step's entry, which can expire while setup runs.
    const { dispatchAction, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": {
        result: { ok: false, error: { code: "EXECUTION_ERROR", message: "spawn failed" } },
      },
    });
    const call = {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it" },
    };

    const first = await callTool(server, call);
    const second = await callTool(server, call);

    expect(toolErrorPayload(first).code).toBe("PARTIAL_SUCCESS");
    expect(second.isError).toBe(true);
    expect(second.content).toEqual(first.content);
    expect(dispatchAction.mock.calls.map((c) => c[0])).toEqual([
      "worktree.createWithRecipe",
      "worktree.waitUntilReady",
      "agent.launch",
    ]);
  });

  it("names the worktree instead of making another when the agent it launched has closed (#18577)", async () => {
    const { dispatchAction, server, store } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": launched,
    });
    const call = {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it" },
    };

    const first = await callTool(server, call);
    const { terminalId } = first.structuredContent as { terminalId: string };
    const dispatched = dispatchAction.mock.calls.length;
    store.trashedTerminals.add(terminalId);
    const second = await callTool(server, call);

    expect(toolErrorPayload(second).code).toBe("NOT_FOUND");
    expect(toolErrorPayload(second).message).toContain(WORKTREE);
    expect(toolErrorPayload(second).message).toContain(`'${terminalId}'`);
    expect(toolErrorPayload(second).message).toContain("with agent.launch and its worktreeId");
    expect(dispatchAction).toHaveBeenCalledTimes(dispatched);
  });

  it("holds the id it was given from before the worktree is made to its answer (#18577)", async () => {
    let finishSetup!: () => void;
    const setup = new Promise((resolve) => (finishSetup = () => resolve(ready)));
    const { dispatchAction, server, store, deps } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": () => setup,
      "agent.launch": launched,
    });
    seedLiveSession(store, "s-2", "core");
    const other = createSessionServer("s-2", deps);
    const take = () =>
      callTool(other, {
        name: "agent.launch",
        arguments: { agentId: "claude", prompt: "Other work", requestedId: "unit-1" },
      });
    const dispatched = (id: string) => dispatchAction.mock.calls.filter((c) => c[0] === id).length;

    const launching = callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", requestedId: "unit-1" },
    });
    await vi.waitFor(() => expect(dispatched("worktree.waitUntilReady")).toBe(1));
    expect(toolErrorPayload(await take()).code).toBe("VALIDATION_ERROR");
    expect(dispatched("agent.launch")).toBe(0);

    finishSetup();
    const answer = await launching;
    expect(answer.isError).toBeUndefined();
    expect(answer.structuredContent).toMatchObject({ terminalId: "unit-1" });
    expect(toolErrorPayload(await take()).code).toBe("VALIDATION_ERROR");
    expect(dispatched("agent.launch")).toBe(1);

    // Neither hold outlives the calls: only the kept answers kept the id.
    store.dedupResultCache.clear();
    expect((await take()).isError).toBeUndefined();
  });

  it("launches under its id though another launch began during setup (#18577)", async () => {
    let finishSetup!: () => void;
    const setup = new Promise((resolve) => (finishSetup = () => resolve(ready)));
    let finishOther!: () => void;
    const other = new Promise(
      (resolve) => (finishOther = () => resolve({ result: { ok: true, result: null } }))
    );
    const { dispatchAction, server, store } = harness(
      {
        "worktree.createWithRecipe": created,
        "worktree.waitUntilReady": () => setup,
        "agent.launch": launched,
        "terminal.new": () => other,
      },
      "full"
    );
    // An earlier terminal ran under the id and is long gone.
    vi.spyOn(store, "isTerminalClosed").mockImplementation((id) => id === "unit-3");
    const dispatched = (id: string) => dispatchAction.mock.calls.filter((c) => c[0] === id).length;

    const launching = callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", requestedId: "unit-3" },
    });
    await vi.waitFor(() => expect(dispatched("worktree.waitUntilReady")).toBe(1));
    const opening = callTool(server, { name: "terminal.new", arguments: {} });
    await vi.waitFor(() => expect(dispatched("terminal.new")).toBe(1));
    finishSetup();

    expect((await launching).structuredContent).toMatchObject({ terminalId: "unit-3" });
    finishOther();
    await opening;
  });

  it("lets the id go at once when the call was invalid, not when its launch went unanswered (#18577)", async () => {
    const { dispatchAction, server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": () => Promise.reject(new Error("Action dispatch timed out: agent.launch")),
    });
    const call = (source: unknown) =>
      callTool(server, {
        name: "agent.launchInNewWorktree",
        arguments: { source, agentId: "claude", prompt: "Fix it", requestedId: "unit-2" },
      });

    await expect(call("nonsense")).rejects.toThrow();
    expect(isLaunchIdHeld("unit-2")).toBe(false);

    await call(SOURCE);
    expect(dispatchAction.mock.calls.at(-1)![0]).toBe("agent.launch");
    expect(isLaunchIdHeld("unit-2")).toBe(true);
  });

  it("refuses notify with no pane to type it into before anything is created", async () => {
    const { dispatchAction, server } = harness({});

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", notify: true },
    });

    expect(toolErrorPayload(result).code).toBe("NOTIFY_NOT_ELIGIBLE");
    expect(JSON.stringify(result.content)).toContain("Nothing was created");
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("refuses a relayed notify with no call id to pin it to before anything is created", async () => {
    const prepareLaunch = vi.fn();
    const { dispatchAction, server } = harness({}, "core", {
      relay: { shellName: "shell-mbp", refuseWrite: vi.fn(() => null) },
      resolveOwnPane: () =>
        relayNoticePane("relay-principal", {
          projectId: "project-1",
          helpSessionId: "help-1",
          deliver: vi.fn(),
        }),
      terminalNotify: { prepareLaunch } as unknown as TerminalNotifyHandlers,
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", notify: true },
    });

    expect(toolErrorPayload(result).code).toBe("NOTIFY_NOT_ELIGIBLE");
    expect(JSON.stringify(result.content)).toContain("no call id");
    expect(dispatchAction).not.toHaveBeenCalled();
    expect(prepareLaunch).not.toHaveBeenCalled();
  });

  it("arms a relayed launch's notice on the launch step, pinned to the call", async () => {
    const pending = { complete: vi.fn(), cancel: vi.fn() };
    const prepareLaunch = vi.fn().mockResolvedValue(pending);
    const { dispatchAction, server } = harness(
      {
        "worktree.createWithRecipe": created,
        "worktree.waitUntilReady": ready,
        "agent.launch": launched,
      },
      "core",
      {
        relay: { shellName: "shell-mbp", refuseWrite: vi.fn(() => null) },
        resolveOwnPane: () =>
          relayNoticePane("relay-principal", {
            projectId: "project-1",
            helpSessionId: "help-1",
            deliver: vi.fn(),
          }),
        terminalNotify: { prepareLaunch } as unknown as TerminalNotifyHandlers,
      }
    );

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude", prompt: "Fix it", notify: true },
      _meta: { [RELAY_CALL_ID_META_KEY]: "call-8" },
    } as Parameters<typeof callTool>[1]);

    expect(result.isError).toBeFalsy();
    expect(prepareLaunch).toHaveBeenCalledTimes(1);
    expect(prepareLaunch.mock.calls[0]![0].relay).toMatchObject({ callId: "call-8" });
    expect(dispatchAction.mock.calls.map((call) => call[0])).toEqual([
      "worktree.createWithRecipe",
      "worktree.waitUntilReady",
      "agent.launch",
    ]);
  });

  it("carries a relayed call's id to every step it dispatches", async () => {
    const { dispatchAction, server } = harness(
      {
        "worktree.createWithRecipe": created,
        "worktree.waitUntilReady": ready,
        "agent.launch": launched,
      },
      "core",
      { relay: { shellName: "shell-mbp", refuseWrite: vi.fn(() => null) } }
    );

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
      _meta: { [RELAY_CALL_ID_META_KEY]: "call-7" },
    } as Parameters<typeof callTool>[1]);

    expect(result.isError).toBeFalsy();
    expect(dispatchAction).toHaveBeenCalledTimes(3);
    for (const call of dispatchAction.mock.calls) expect(call[4]).toBe("call-7");
  });

  it("tells a session-scoped caller once that it owns what it made", async () => {
    const { server } = harness({
      "worktree.createWithRecipe": created,
      "worktree.waitUntilReady": ready,
      "agent.launch": launched,
    });

    const result = await callTool(server, {
      name: "agent.launchInNewWorktree",
      arguments: { source: SOURCE, agentId: "claude" },
    });

    const texts = (result.content as Array<{ text: string }>).map((block) => block.text);
    expect(texts.filter((text) => text === SESSION_OWNERSHIP_NOTE)).toHaveLength(1);
    expect(texts.at(-1)).toBe(SESSION_OWNERSHIP_NOTE);
  });
});
