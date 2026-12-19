import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0-test" },
}));

import { createSessionServer, type SessionServerDeps } from "../sessionServer.js";
import {
  CONFIRMATION_REQUIRED_CODE,
  CONFIRMATION_TIMEOUT_CODE,
  RELAY_CALL_ID_META_KEY,
  RESOURCE_NOT_OWNED_CODE,
  USER_REJECTED_CODE,
} from "../shared.js";
import { GlobalWorkerSteer, type WorkerSteerRecord } from "../../assistants/GlobalWorkerSteer.js";
import type { ViewlessApprovalDecision } from "../../viewless/index.js";
import { SessionStore } from "../sessionStore.js";
import {
  callTool,
  fakeDeps,
  makeManifestEntry,
  makeMockTransport,
  toolErrorPayload,
} from "./helpers/sessionServerFixture.js";

/**
 * The global Assistant closing a finished agent it didn't launch (#16750),
 * through the target host's real session gate and a real steer's read of the
 * agent over a fake pty-host, with the calling Shell's answer stubbed.
 */

const SESSION = "relay-session";
const PROJECT = "proj-1";
const CALL_ID = "call-1";
const WORKER = "term-worker";
const OTHER = "term-other";
const SHELL = "term-shell";
const MINE = "term-mine";
const ASSISTANT = "term-assistant";
const HELD = "term-held";

const TOOLS = ["terminal.closeOwned", "terminal.closeMany"];

const EDGE = "────────";
/** A Claude Code screen with its framed input box holding `box`. */
function claudeScreen(box: string): string {
  return `⏺ Done.\r\n${EDGE}\r\n${box}\r\n${EDGE}\r\n  ? for shortcuts`;
}
const EMPTY_BOX = claudeScreen("❯ ");
const TYPED_BOX = claudeScreen("❯ also fix the lint");
const SUGGESTION_BOX = claudeScreen("❯ \x1b[2mopen the PR\x1b[22m");

function atPrompt(extra: Partial<WorkerSteerRecord> = {}): WorkerSteerRecord {
  return {
    projectId: PROJECT,
    detectedAgentId: "claude",
    agentState: "waiting",
    title: "Fix the flaky test",
    lastStateChange: 1_000,
    hasPty: true,
    ...extra,
  };
}

/** A held pane's row, as its project's `terminal.list` reports it (#18406). */
function heldRow(id: string, restored: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: "terminal",
    worktreeId: null,
    title: "Review the auth change",
    location: "grid",
    agentId: "claude",
    agentState: null,
    isInputLocked: false,
    isFocused: false,
    restored: {
      at: 5_000,
      disposition: "held",
      heldReason: "host-ended-uncleanly",
      lastSeen: { agentState: "working", at: 4_000 },
      ...restored,
    },
  };
}

const APPROVED: ViewlessApprovalDecision = {
  decision: "approved",
  deadline: Number.MAX_SAFE_INTEGER,
};
const SKIPPED: ViewlessApprovalDecision = {
  decision: "approved",
  deadline: Number.MAX_SAFE_INTEGER,
  authorization: "skip-preference",
};

const stores: SessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    store.drain();
    store.grantCache.dispose();
  }
});

function harness(
  options: {
    global?: boolean;
    answer?: ViewlessApprovalDecision;
    refuseWrite?:
      | { code: string; message: string }
      | (() => { code: string; message: string } | null);
    readCloseWorktrees?: SessionServerDeps["readCloseWorktrees"];
    readClosedPaneWorktrees?: SessionServerDeps["readClosedPaneWorktrees"];
    /** The pty-host is there to ask, so a held pane with no process can be read (#18406). */
    ptyAvailable?: boolean;
    /** The host reads each closed process, and `terminal.waitForExit` is offered (#18471). */
    exits?: Pick<SessionServerDeps, "readClosedPanelProcess" | "waitForClosedPanelExits">;
  } = {}
) {
  const records = new Map<string, WorkerSteerRecord>([
    [WORKER, atPrompt()],
    [OTHER, atPrompt({ agentState: "completed" })],
    [SHELL, atPrompt({ detectedAgentId: undefined, agentState: "idle" })],
    [MINE, atPrompt()],
    [ASSISTANT, atPrompt()],
  ]);
  const screens = new Map<string, string>([
    [WORKER, EMPTY_BOX],
    [OTHER, EMPTY_BOX],
    [SHELL, "$ "],
    [MINE, EMPTY_BOX],
    [ASSISTANT, EMPTY_BOX],
  ]);
  const generations = new Map<string, number>([
    [WORKER, 4],
    [OTHER, 2],
    [SHELL, 1],
    [MINE, 1],
    [ASSISTANT, 1],
  ]);
  // The project's panels as its view lists them: only the held ones are read from here.
  const panels = new Map<string, Record<string, unknown>>([[HELD, heldRow(HELD)]]);
  const steer = new GlobalWorkerSteer({
    isPtyAvailable: () => options.ptyAvailable === true,
    getTerminalProjectId: (id) => (records.has(id) ? PROJECT : null),
    getLiveGeneration: (id) => generations.get(id) ?? null,
    isAssistantTerminal: (id) => id === ASSISTANT,
    getTerminal: async (id) => {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
    serializedState: async (id) => {
      const data = screens.get(id);
      return data === undefined ? null : { data };
    },
    submit: vi.fn(),
    write: vi.fn(),
    doubleEscape: vi.fn(),
    sleep: async () => {},
  });
  const store = new SessionStore(() => {}, {
    launchGenerationOf: (id) => generations.get(id) ?? null,
  });
  stores.push(store);
  store.sessionTierMap.set(SESSION, "core");
  store.sessionOriginMap.set(SESSION, "external");
  store.sessionWorkspaceMap.set(SESSION, PROJECT);
  store.resourceOwnership.bindPrincipal(SESSION, "relay-principal");
  const owner = store.resourceOwnership.ownerOf(SESSION);
  store.resourceOwnership.record(owner, [{ kind: "terminal", id: MINE }]);
  const askClose = vi.fn(
    async (
      _callId: string,
      _ask: Parameters<NonNullable<NonNullable<SessionServerDeps["relay"]>["askClose"]>>[1]
    ): Promise<ViewlessApprovalDecision> => options.answer ?? APPROVED
  );
  // Run just before the view checks a held pane's hold, as a start landing then would.
  const beforeHeldClose = vi.fn((_terminalId: string) => {});
  const dispatchAction = vi.fn(async (id: string, args: unknown) => {
    const { terminalId } = args as { terminalId: string };
    if (id === "terminal.list") {
      // As the view lists: with no location, the trash and the background are left out.
      const row = panels.get(terminalId);
      const everywhere = (args as { location?: string }).location === "all";
      const listed =
        row !== undefined &&
        (everywhere || !["trash", "background"].includes(String(row.location)));
      return { result: { ok: true as const, result: { terminals: listed ? [row] : [] } } };
    }
    if (id === "terminal.closeOwned") {
      beforeHeldClose(terminalId);
      const { held } = args as { held: { reason: string; restoredAt: number } };
      const restored = panels.get(terminalId)?.restored as
        | { disposition: string; heldReason?: string; at: number }
        | undefined;
      const stillHeld =
        restored?.disposition === "held" &&
        restored.heldReason === held.reason &&
        restored.at === held.restoredAt;
      if (stillHeld) panels.delete(terminalId);
      return {
        result: { ok: true as const, result: { closedIds: stillHeld ? [terminalId] : [] } },
      };
    }
    return { result: { ok: true as const, result: { closedIds: [terminalId] } } };
  });
  const deps = fakeDeps({
    sessionStore: store,
    requestManifest: vi
      .fn()
      .mockResolvedValue([
        ...TOOLS.map(makeManifestEntry),
        ...(options.exits !== undefined
          ? [{ ...makeManifestEntry("terminal.waitForExit"), kind: "command", danger: "safe" }]
          : []),
      ]),
    dispatchAction: dispatchAction as unknown as SessionServerDeps["dispatchAction"],
    relay: {
      shellName: "studio-01",
      ...(options.global !== false ? { global: true as const } : {}),
      refuseWrite: () =>
        typeof options.refuseWrite === "function"
          ? options.refuseWrite()
          : (options.refuseWrite ?? null),
      askClose,
    },
    globalSteer: steer,
    terminalGenerationOf: (id) => generations.get(id),
    ...(options.readCloseWorktrees !== undefined
      ? { readCloseWorktrees: options.readCloseWorktrees }
      : {}),
    ...(options.readClosedPaneWorktrees !== undefined
      ? { readClosedPaneWorktrees: options.readClosedPaneWorktrees }
      : {}),
    ...options.exits,
  });
  return {
    deps,
    store,
    owner,
    records,
    screens,
    generations,
    panels,
    askClose,
    dispatchAction,
    beforeHeldClose,
  };
}

/** The calls that would close something, leaving out the reads of the project's panels. */
function closeCalls(dispatchAction: ReturnType<typeof harness>["dispatchAction"]) {
  return dispatchAction.mock.calls.filter(([id]) => id !== "terminal.list");
}

async function serve(deps: SessionServerDeps) {
  const server = createSessionServer(SESSION, deps);
  const transport = makeMockTransport();
  deps.sessionStore.relaySessions.set(SESSION, { transport, server } as never);
  await server.connect(transport);
  return server;
}

/** A relayed call, as `openRelaySession` sends one: under its Shell's callId. */
function relayed(name: string, args: Record<string, unknown>) {
  return { name, arguments: args, _meta: { [RELAY_CALL_ID_META_KEY]: CALL_ID } } as {
    name: string;
    arguments: Record<string, unknown>;
  };
}

/** A batch's per-item answers, as its text carries them. */
function batchAnswer(result: { content: unknown }): {
  results: Array<{ target: string; ok: boolean; error?: { code?: string }; result?: unknown }>;
} {
  const [first] = result.content as Array<{ text: string }>;
  return JSON.parse(first!.text);
}

/** A host that sees every closed process still in the trash, and whose waits find it running. */
function exitsOf() {
  return {
    readClosedPanelProcess: vi.fn(async (terminalId: string) => ({
      terminalId,
      exited: false,
      trashExpiresAt: 90_000,
    })),
    waitForClosedPanelExits: vi.fn<NonNullable<SessionServerDeps["waitForClosedPanelExits"]>>(
      async (targets) => ({
        processes: targets.map(({ terminalId }) => ({ terminalId, outcome: "running" as const })),
      })
    ),
  };
}

describe("the global Assistant closing an agent it didn't launch (#16750)", () => {
  it("trashes a palette-launched agent waiting at its prompt once the Shell approves", async () => {
    const { deps, store, owner, askClose, dispatchAction } = harness();
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(result.isError).toBeFalsy();
    expect(askClose).toHaveBeenCalledTimes(1);
    const [callId, ask] = askClose.mock.calls[0]!;
    expect(callId).toBe(CALL_ID);
    expect(ask).toMatchObject({
      actionId: "terminal.close",
      args: { terminalId: WORKER },
      subject: "Fix the flaky test",
      closeClass: "handback",
    });
    expect(ask.lines.join("\n")).toContain(WORKER);
    expect(dispatchAction).toHaveBeenCalledTimes(1);
    expect(dispatchAction.mock.calls[0]![0]).toBe("terminal.close");
    expect(dispatchAction.mock.calls[0]![1]).toEqual({ terminalId: WORKER });
    // Nothing of it is the assistant's: no record released, no wait gained.
    expect(store.resourceOwnership.get(owner, "terminal", WORKER)).toBeUndefined();
    expect(store.resourceOwnership.closedRecord(owner, WORKER)).toBeUndefined();
    expect(store.resourceOwnership.get(owner, "terminal", MINE)).toBeDefined();
    expect(deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: "terminal.closeOwned",
        admission: "global-close",
        confirmationDecision: "approved",
      })
    );
  });

  it("closes a finished agent without asking anyone when the Shell's preference skips", async () => {
    const { deps, dispatchAction } = harness({ answer: SKIPPED });
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: OTHER }));

    expect(result.isError).toBeFalsy();
    expect(dispatchAction).toHaveBeenCalledWith(
      "terminal.close",
      { terminalId: OTHER },
      false,
      "skip-preference",
      CALL_ID
    );
    expect(deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ admission: "global-close", authorization: "skip-preference" })
    );
  });

  it("closes one whose input box holds only the CLI's own suggestion", async () => {
    const { deps, screens, dispatchAction } = harness();
    screens.set(WORKER, SUGGESTION_BOX);
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(result.isError).toBeFalsy();
    expect(dispatchAction).toHaveBeenCalledTimes(1);
  });

  it("closes nothing once the answer's time has run out", async () => {
    const { deps, dispatchAction } = harness({
      answer: { decision: "approved", deadline: Date.now() - 1 },
    });
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(toolErrorPayload(result).code).toBe(CONFIRMATION_TIMEOUT_CODE);
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("answers a project driven elsewhere alike for every id, before reading any", async () => {
    const { deps, askClose, dispatchAction } = harness({
      refuseWrite: { code: "DRIVEN_ELSEWHERE", message: "Another machine drives this project." },
    });
    const server = await serve(deps);

    const eligible = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));
    const missing = await callTool(
      server,
      relayed("terminal.closeOwned", { terminalId: "term-nope" })
    );

    expect(toolErrorPayload(eligible)).toEqual(toolErrorPayload(missing));
    expect(toolErrorPayload(eligible).code).toBe("DRIVEN_ELSEWHERE");
    expect(askClose).not.toHaveBeenCalled();
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("asks nobody once the drive moves while the agent is read, alike for every id", async () => {
    let checks = 0;
    const { deps, askClose, dispatchAction } = harness({
      // Free for the first check of each call, taken by the second.
      refuseWrite: () =>
        ++checks % 2 === 1
          ? null
          : { code: "DRIVEN_ELSEWHERE", message: "Another machine drives this project." },
    });
    const server = await serve(deps);

    const eligible = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));
    const missing = await callTool(
      server,
      relayed("terminal.closeOwned", { terminalId: "term-nope" })
    );

    expect(toolErrorPayload(eligible).code).toBe("DRIVEN_ELSEWHERE");
    expect(toolErrorPayload(missing)).toEqual(toolErrorPayload(eligible));
    expect(askClose).not.toHaveBeenCalled();
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("settles a record its own launch of the very run made while it asked", async () => {
    const h = harness({ exits: exitsOf() });
    h.askClose.mockImplementationOnce(async () => {
      h.store.resourceOwnership.record(h.owner, [{ kind: "terminal", id: WORKER }]);
      h.store.workerCreations.note(h.owner, [WORKER]);
      return APPROVED;
    });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(result.isError).toBeFalsy();
    expect(h.store.resourceOwnership.get(h.owner, "terminal", WORKER)).toBeUndefined();
    expect(h.store.resourceOwnership.closedRecord(h.owner, WORKER)?.launchGeneration).toBe(4);
    // That run was the caller's, so its process can be waited on.
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      processes: [{ terminalId: WORKER, waitable: true }],
    });
  });

  it.each([
    ["this very run, restored since, as waitable", 4, true],
    ["an earlier run under the id as not waitable", 3, false],
  ])("reports a receipt it already held for %s (#18471)", async (_what, generation, waitable) => {
    const h = harness({ exits: exitsOf() });
    // What its own close of the id left before the run was handed back.
    h.store.resourceOwnership.noteClosed(h.owner, [
      { terminalId: WORKER, launchGeneration: generation },
    ]);
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
      processes: [{ terminalId: WORKER, waitable }],
    });
    // A global close writes nothing over it.
    expect(h.store.resourceOwnership.closedRecord(h.owner, WORKER)?.launchGeneration).toBe(
      generation
    );
  });

  it("leaves a record it can't tie to the run it closed", async () => {
    const h = harness();
    h.askClose.mockImplementationOnce(async () => {
      h.store.resourceOwnership.record(h.owner, [{ kind: "terminal", id: WORKER }]);
      return APPROVED;
    });
    const server = await serve(h.deps);

    await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(h.store.resourceOwnership.get(h.owner, "terminal", WORKER)).toBeDefined();
    expect(h.store.resourceOwnership.closedRecord(h.owner, WORKER)).toBeUndefined();
  });

  it("puts an agent stopped on an error to the person, and no skip closes it", async () => {
    const { deps, records, askClose, dispatchAction } = harness({ answer: SKIPPED });
    records.set(WORKER, atPrompt({ waitingReason: "error" }));
    const server = await serve(deps);

    const skipped = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(askClose.mock.calls[0]![1].closeClass).toBe("requires-person");
    expect(toolErrorPayload(skipped).code).toBe(CONFIRMATION_REQUIRED_CODE);
    expect(dispatchAction).not.toHaveBeenCalled();

    askClose.mockResolvedValueOnce(APPROVED);
    const approved = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));
    expect(approved.isError).toBeFalsy();
    expect(dispatchAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["working", { agentState: "working" as const }, EMPTY_BOX],
    ["waiting on an approval", { waitingReason: "approval" as const }, EMPTY_BOX],
    ["waiting on a question", { waitingReason: "question" as const }, EMPTY_BOX],
    ["idle", { agentState: "idle" as const }, EMPTY_BOX],
    ["holding a typed draft", {}, TYPED_BOX],
    ["with a submission still going in", { hasPendingSubmission: true }, EMPTY_BOX],
    ["with an unreadable input box", {}, "$ "],
  ])(
    "refuses an agent %s as the ledger refuses an id it doesn't hold",
    async (_why, extra, screen) => {
      const { deps, records, screens, askClose, dispatchAction } = harness();
      records.set(WORKER, atPrompt(extra));
      screens.set(WORKER, screen);
      const server = await serve(deps);

      const refused = await callTool(
        server,
        relayed("terminal.closeOwned", { terminalId: WORKER })
      );
      const missing = await callTool(
        server,
        relayed("terminal.closeOwned", { terminalId: "term-nope" })
      );

      expect(toolErrorPayload(refused).code).toBe(RESOURCE_NOT_OWNED_CODE);
      // One refusal for every miss: nothing tells a finished agent apart from no agent.
      expect(toolErrorPayload(refused).message.replace(WORKER, "<id>")).toBe(
        toolErrorPayload(missing).message.replace("term-nope", "<id>")
      );
      expect(askClose).not.toHaveBeenCalled();
      expect(dispatchAction).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["a plain shell", SHELL],
    ["an assistant", ASSISTANT],
  ])("refuses %s without asking", async (_what, terminalId) => {
    const { deps, askClose, dispatchAction } = harness();
    const server = await serve(deps);

    const refused = await callTool(server, relayed("terminal.closeOwned", { terminalId }));

    expect(toolErrorPayload(refused).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(askClose).not.toHaveBeenCalled();
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it.each([
    ["declines", { decision: "rejected" as const }, USER_REJECTED_CODE],
    ["doesn't answer in time", { decision: "timeout" as const }, CONFIRMATION_TIMEOUT_CODE],
    ["can't be asked", { decision: "unavailable" as const }, CONFIRMATION_REQUIRED_CODE],
  ])("closes nothing when the person %s", async (_how, answer, code) => {
    const { deps, dispatchAction } = harness({ answer });
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(toolErrorPayload(result).code).toBe(code);
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the person typed while it was asked",
      (h: ReturnType<typeof harness>) => {
        h.records.set(WORKER, atPrompt({ lastTypedInputAt: 1_500 }));
        h.screens.set(WORKER, TYPED_BOX);
      },
    ],
    [
      "a key reached it before its echo",
      (h: ReturnType<typeof harness>) =>
        h.records.set(WORKER, atPrompt({ lastTypedInputAt: 1_500 })),
    ],
    [
      "the run was replaced under its id",
      (h: ReturnType<typeof harness>) => h.generations.set(WORKER, 5),
    ],
    [
      "the agent took another turn and stopped again",
      (h: ReturnType<typeof harness>) =>
        h.records.set(WORKER, atPrompt({ lastStateChange: 1_800 })),
    ],
    [
      "its hand-back stop became an error",
      (h: ReturnType<typeof harness>) =>
        h.records.set(WORKER, atPrompt({ waitingReason: "error" })),
    ],
  ])("closes nothing when %s", async (_what, change) => {
    const h = harness();
    h.askClose.mockImplementationOnce(async () => {
      change(h);
      return APPROVED;
    });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    // Asked, so the refusal came from the read after the answer.
    expect(h.askClose).toHaveBeenCalledTimes(1);
    expect(toolErrorPayload(result).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(h.dispatchAction).not.toHaveBeenCalled();
  });

  it("keeps a project assistant's relayed close on the ledger", async () => {
    const { deps, askClose, dispatchAction } = harness({ global: false });
    const server = await serve(deps);

    const refused = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

    expect(toolErrorPayload(refused).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(toolErrorPayload(refused).message).not.toContain("global Assistant");
    expect(askClose).not.toHaveBeenCalled();
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it("closes what it launched on the owned path, asking nobody", async () => {
    const { deps, store, owner, askClose, dispatchAction } = harness();
    const server = await serve(deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: MINE }));

    expect(result.isError).toBeFalsy();
    expect(askClose).not.toHaveBeenCalled();
    expect(dispatchAction).toHaveBeenCalledTimes(1);
    expect(store.resourceOwnership.get(owner, "terminal", MINE)).toBeUndefined();
  });

  it("asks once about a batch and closes only the finished agents in it", async () => {
    const { deps, askClose, dispatchAction } = harness();
    const server = await serve(deps);
    const terminalIds = [WORKER, SHELL, MINE, OTHER];

    const result = await callTool(server, relayed("terminal.closeMany", { terminalIds }));

    expect(result.isError).toBeFalsy();
    expect(askClose).toHaveBeenCalledTimes(1);
    const [, ask] = askClose.mock.calls[0]!;
    // Asked about the call as the Shell made it, naming only what it would close.
    expect(ask).toMatchObject({
      actionId: "terminal.closeMany",
      args: { terminalIds },
      closeClass: "handback",
    });
    expect(ask.lines.join("\n")).toContain(WORKER);
    expect(ask.lines.join("\n")).toContain(OTHER);
    expect(ask.lines.join("\n")).not.toContain(SHELL);
    expect(ask.lines.join("\n")).not.toContain(MINE);
    expect(ask.lines.join("\n")).toContain("also closes up to 1 panel the assistant launched");
    expect(
      dispatchAction.mock.calls.map(([, args]) => (args as { terminalId: string }).terminalId)
    ).toEqual([WORKER, MINE, OTHER]);
    const { results } = batchAnswer(result);
    expect(results.map(({ target, ok, error }) => [target, ok, error?.code])).toEqual([
      [WORKER, true, undefined],
      [SHELL, false, RESOURCE_NOT_OWNED_CODE],
      [MINE, true, undefined],
      [OTHER, true, undefined],
    ]);
  });

  it("says which closed processes it can wait on, and waits on only those (#18471)", async () => {
    const exits = exitsOf();
    const { deps } = harness({ exits });
    const server = await serve(deps);

    const closed = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [MINE, WORKER] })
    );

    expect(closed.isError).toBeFalsy();
    const processesOf = (results: Array<{ result?: unknown }>) =>
      results.map(({ result }) => (result as { processes?: unknown }).processes);
    const expected = [
      [{ terminalId: MINE, exited: false, trashExpiresAt: 90_000, waitable: true }],
      [{ terminalId: WORKER, exited: false, trashExpiresAt: 90_000, waitable: false }],
    ];
    expect(processesOf(batchAnswer(closed).results)).toEqual(expected);
    expect(
      processesOf((closed.structuredContent as { results: Array<{ result?: unknown }> }).results)
    ).toEqual(expected);

    // The handed-back worker refuses the whole wait, as any id it didn't close does.
    const both = await callTool(
      server,
      relayed("terminal.waitForExit", { terminalIds: [MINE, WORKER], endGrace: true })
    );
    expect(toolErrorPayload(both).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(exits.waitForClosedPanelExits).not.toHaveBeenCalled();

    const mine = await callTool(
      server,
      relayed("terminal.waitForExit", { terminalIds: [MINE], timeoutMs: 0 })
    );
    expect(mine.isError).toBeFalsy();
    expect(exits.waitForClosedPanelExits).toHaveBeenCalledExactlyOnceWith(
      [{ terminalId: MINE, launchGeneration: 1 }],
      expect.objectContaining({ timeoutMs: 0, endGrace: false })
    );
  });

  it("keeps a batch item on the admission its question read, whatever the ledger says later", async () => {
    const h = harness();
    h.askClose.mockImplementationOnce(async () => {
      // The run is replaced and a record lands under its id while asked.
      h.generations.set(WORKER, 9);
      h.store.resourceOwnership.record(h.owner, [{ kind: "terminal", id: WORKER }]);
      return APPROVED;
    });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeMany", { terminalIds: [WORKER] }));

    expect(batchAnswer(result).results).toMatchObject([
      { target: WORKER, ok: false, error: { code: RESOURCE_NOT_OWNED_CODE } },
    ]);
    expect(h.dispatchAction).not.toHaveBeenCalled();
    expect(h.store.resourceOwnership.get(h.owner, "terminal", WORKER)).toBeDefined();
  });

  it("keeps a batch item it read as ineligible refused, whatever the ledger says later", async () => {
    const h = harness();
    h.askClose.mockImplementationOnce(async () => {
      h.store.resourceOwnership.record(h.owner, [{ kind: "terminal", id: SHELL }]);
      return APPROVED;
    });
    const server = await serve(h.deps);

    const result = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [WORKER, SHELL] })
    );

    expect(batchAnswer(result).results.map(({ target, ok }) => [target, ok])).toEqual([
      [WORKER, true],
      [SHELL, false],
    ]);
    expect(
      h.dispatchAction.mock.calls.map(([, args]) => (args as { terminalId: string }).terminalId)
    ).toEqual([WORKER]);
  });

  it("makes a batch holding an agent stopped on an error the person's question", async () => {
    const { deps, records, askClose, dispatchAction } = harness({ answer: SKIPPED });
    records.set(OTHER, atPrompt({ waitingReason: "error" }));
    const server = await serve(deps);

    const result = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [WORKER, OTHER, MINE] })
    );

    expect(askClose).toHaveBeenCalledTimes(1);
    expect(askClose.mock.calls[0]![1].closeClass).toBe("requires-person");
    // The skip answered nothing, and a question nobody approved closes nothing,
    // the assistant's own panel included.
    expect(toolErrorPayload(result).code).toBe(CONFIRMATION_REQUIRED_CODE);
    expect(dispatchAction).not.toHaveBeenCalled();
  });

  it.each([
    ["declined", { decision: "rejected" as const }, USER_REJECTED_CODE],
    ["unanswered", { decision: "timeout" as const }, CONFIRMATION_TIMEOUT_CODE],
  ])("closes nothing of a batch whose question was %s", async (_how, answer, code) => {
    const { deps, dispatchAction } = harness({ answer });
    const server = await serve(deps);

    const result = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [WORKER, MINE] })
    );

    expect(toolErrorPayload(result).code).toBe(code);
    expect(dispatchAction).not.toHaveBeenCalled();
    expect(deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ toolId: "terminal.closeMany", admission: "global-close" })
    );
  });

  describe("its worktree's local work (#18151)", () => {
    const observed = (unpushedCommits: number, changedEntries: number) => ({
      kind: "observed" as const,
      unpushedCommits,
      changedEntries,
      hiddenFromStatus: 0,
    });

    it("says what only this machine holds in the panel's worktree, and returns it with the close", async () => {
      const readCloseWorktrees = vi.fn(
        async (_projectId: string, ids: ReadonlyArray<string | undefined>) =>
          ids.map(() => observed(72, 0))
      );
      const h = harness({ readCloseWorktrees });
      h.records.set(WORKER, atPrompt({ worktreeId: "/wt/worker" }));
      h.askClose.mockImplementationOnce(async () => {
        // A push while the question is out changes nothing about the answer.
        readCloseWorktrees.mockImplementation(async (_p, ids) => ids.map(() => observed(0, 0)));
        return APPROVED;
      });
      const server = await serve(h.deps);

      const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

      expect(result.isError).toBeFalsy();
      expect(readCloseWorktrees).toHaveBeenCalledTimes(1);
      expect(readCloseWorktrees.mock.calls[0]!.slice(0, 2)).toEqual([PROJECT, ["/wt/worker"]]);
      const [, ask] = h.askClose.mock.calls[0]!;
      expect(ask.lines.join("\n")).toMatch(
        /^Agent: [^\n]+, waiting at its prompt — 72 commits on no remote$/m
      );
      expect(h.dispatchAction).toHaveBeenCalledTimes(1);
      const [first] = result.content as Array<{ text: string }>;
      expect(JSON.parse(first!.text)).toMatchObject({
        closedIds: [WORKER],
        worktree: observed(72, 0),
      });
    });

    describe("beside its own agents' closes (#18173)", () => {
      // What the host records of each panel, as the close reads it.
      const paneReader = (records: Map<string, WorkerSteerRecord>) =>
        vi.fn(async (terminalId: string) => {
          const record = records.get(terminalId);
          return record === undefined
            ? null
            : {
                terminalId,
                projectId: PROJECT,
                ...(record.worktreeId !== undefined ? { worktreeId: record.worktreeId } : {}),
              };
        });
      type ReadPanes = NonNullable<SessionServerDeps["readClosedPaneWorktrees"]>;

      it("keeps what its question read, while its own agent is read once the batch closed", async () => {
        const readCloseWorktrees = vi.fn(
          async (_projectId: string, ids: ReadonlyArray<string | undefined>) =>
            ids.map(() => observed(72, 0))
        );
        const readClosedPaneWorktrees = vi.fn<ReadPanes>(async (panes) =>
          panes.map(() => observed(1, 0))
        );
        const h = harness({ readCloseWorktrees, readClosedPaneWorktrees });
        const readClosingAgentPane = paneReader(h.records);
        h.deps.readClosingAgentPane = readClosingAgentPane;
        h.records.set(WORKER, atPrompt({ worktreeId: "/wt/worker" }));
        h.records.set(MINE, atPrompt({ worktreeId: "/wt/mine" }));
        const server = await serve(h.deps);

        const result = await callTool(
          server,
          relayed("terminal.closeMany", { terminalIds: [WORKER, MINE] })
        );

        const { results } = batchAnswer(result) as unknown as {
          results: Array<{
            target: string;
            ok: boolean;
            result?: { closedIds?: string[]; worktree?: unknown };
          }>;
        };
        expect(
          results.map(({ target, ok, result: answer }) => [
            target,
            ok,
            answer?.closedIds,
            answer?.worktree,
          ])
        ).toEqual([
          [WORKER, true, [WORKER], observed(72, 0)],
          [MINE, true, [MINE], observed(1, 0)],
        ]);
        // The agent it didn't launch is read once, for the question; only its
        // own agent is read again, after the close.
        expect(readCloseWorktrees).toHaveBeenCalledTimes(1);
        expect(readClosingAgentPane.mock.calls.map(([id]) => id)).toEqual([MINE]);
        expect(readClosedPaneWorktrees).toHaveBeenCalledTimes(1);
        expect(readClosedPaneWorktrees.mock.calls[0]![0]).toEqual([
          { projectId: PROJECT, worktreeId: "/wt/mine" },
        ]);
        expect(readClosedPaneWorktrees.mock.invocationCallOrder[0]!).toBeGreaterThan(
          Math.max(...h.dispatchAction.mock.invocationCallOrder)
        );
      });

      it("reads a worktree it shares with the agent asked about once, and both say the same", async () => {
        const readCloseWorktrees = vi.fn(
          async (_projectId: string, ids: ReadonlyArray<string | undefined>) =>
            ids.map(() => observed(3, 0))
        );
        const readClosedPaneWorktrees = vi.fn<ReadPanes>(async (panes) =>
          panes.map(() => observed(0, 0))
        );
        const h = harness({ readCloseWorktrees, readClosedPaneWorktrees });
        h.deps.readClosingAgentPane = paneReader(h.records);
        h.records.set(WORKER, atPrompt({ worktreeId: "/wt/shared" }));
        h.records.set(MINE, atPrompt({ worktreeId: "/wt/shared" }));
        const server = await serve(h.deps);

        const result = await callTool(
          server,
          relayed("terminal.closeMany", { terminalIds: [WORKER, MINE] })
        );

        // A read after the close would say otherwise; the question's stands.
        const { results } = batchAnswer(result) as unknown as {
          results: Array<{ target: string; result?: { worktree?: unknown } }>;
        };
        expect(results.map(({ target, result: answer }) => [target, answer?.worktree])).toEqual([
          [WORKER, observed(3, 0)],
          [MINE, observed(3, 0)],
        ]);
        expect(readCloseWorktrees).toHaveBeenCalledTimes(1);
        expect(readClosedPaneWorktrees).not.toHaveBeenCalled();
      });
    });

    it("still refuses a panel moved to another worktree while asked", async () => {
      const h = harness({ readCloseWorktrees: async (_p, ids) => ids.map(() => observed(0, 0)) });
      h.records.set(WORKER, atPrompt({ worktreeId: "/wt/worker" }));
      h.askClose.mockImplementationOnce(async () => {
        h.records.set(WORKER, atPrompt({ worktreeId: "/wt/elsewhere" }));
        return APPROVED;
      });
      const server = await serve(h.deps);

      const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

      // Asked first, so the refusal is the move's and not an earlier miss.
      expect(h.askClose).toHaveBeenCalledTimes(1);
      expect(toolErrorPayload(result).code).toBe(RESOURCE_NOT_OWNED_CODE);
      expect(h.dispatchAction).not.toHaveBeenCalled();
    });

    it("reads a batch's worktrees in one call and puts each panel's state on its line", async () => {
      const readCloseWorktrees = vi.fn(
        async (_projectId: string, ids: ReadonlyArray<string | undefined>) =>
          ids.map((id) => (id === "/wt/dirty" ? observed(0, 3) : observed(0, 0)))
      );
      const h = harness({ readCloseWorktrees });
      h.records.set(WORKER, atPrompt({ worktreeId: "/wt/dirty" }));
      h.records.set(OTHER, atPrompt({ agentState: "completed", worktreeId: "/wt/clean" }));
      const server = await serve(h.deps);

      const result = await callTool(
        server,
        relayed("terminal.closeMany", { terminalIds: [WORKER, OTHER] })
      );

      expect(readCloseWorktrees).toHaveBeenCalledTimes(1);
      expect(readCloseWorktrees.mock.calls[0]!.slice(0, 2)).toEqual([
        PROJECT,
        ["/wt/dirty", "/wt/clean"],
      ]);
      const [, ask] = h.askClose.mock.calls[0]!;
      const workerLine = ask.lines.find((line) => line.includes(WORKER))!;
      const otherLine = ask.lines.find((line) => line.includes(OTHER))!;
      expect(workerLine).toMatch(/waiting at its prompt — 3 changed or untracked paths$/);
      expect(otherLine).toMatch(/finished its task$/);
      const { results } = batchAnswer(result) as unknown as {
        results: Array<{ target: string; ok: boolean; result?: { worktree?: unknown } }>;
      };
      expect(results.map(({ target, result: answer }) => [target, answer?.worktree])).toEqual([
        [WORKER, observed(0, 3)],
        [OTHER, observed(0, 0)],
      ]);
    });

    it("says a worktree it couldn't read is unreadable, never clean, and leaves the close to the person", async () => {
      const h = harness({
        readCloseWorktrees: async () => {
          throw new Error("git went away");
        },
      });
      h.records.set(WORKER, atPrompt({ worktreeId: "/wt/worker" }));
      const server = await serve(h.deps);

      const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

      expect(result.isError).toBeFalsy();
      const [, ask] = h.askClose.mock.calls[0]!;
      expect(ask.lines.join("\n")).toContain("— Worktree state unreadable");
      expect(h.dispatchAction).toHaveBeenCalledTimes(1);
      const [first] = result.content as Array<{ text: string }>;
      expect(JSON.parse(first!.text)).toMatchObject({ worktree: { kind: "unreadable" } });
    });

    it("reads nothing for a panel in no worktree", async () => {
      const readCloseWorktrees = vi.fn(async () => []);
      const h = harness({ readCloseWorktrees });
      const server = await serve(h.deps);

      const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: WORKER }));

      expect(result.isError).toBeFalsy();
      expect(h.dispatchAction).toHaveBeenCalledTimes(1);
      expect(readCloseWorktrees).not.toHaveBeenCalled();
      const [, ask] = h.askClose.mock.calls[0]!;
      expect(ask.lines.join("\n")).not.toContain("—");
    });
  });
});

describe("the global Assistant closing a held pane (#18406)", () => {
  const REASONS = [
    "host-ended-uncleanly",
    "held-on-restart",
    "held-by-plugin",
    "destination-unavailable",
    "resume-deferred",
    "session-unresolved",
    "sibling-owns-session-id",
    "sibling-owns-resume-latest-slot",
    "a-reason-a-later-release-adds",
  ];

  it.each(REASONS)("closes a pane held for %s once the person says yes", async (heldReason) => {
    const h = harness({ ptyAvailable: true });
    h.panels.set(HELD, heldRow(HELD, { heldReason }));
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(result.isError).toBeFalsy();
    expect(h.askClose).toHaveBeenCalledTimes(1);
    const [, ask] = h.askClose.mock.calls[0]!;
    expect(ask).toMatchObject({
      actionId: "terminal.close",
      args: { terminalId: HELD },
      subject: "Review the auth change",
      closeClass: "requires-person",
    });
    expect(ask.lines.join("\n")).toMatch(/^Agent: Claude[^\n]*, held on restart: /m);
    expect(ask.lines.join("\n")).not.toContain("input box");
    expect(closeCalls(h.dispatchAction)).toEqual([
      [
        "terminal.closeOwned",
        { terminalId: HELD, held: { reason: heldReason, restoredAt: 5_000 } },
        false,
        undefined,
        CALL_ID,
      ],
    ]);
    const [first] = result.content as Array<{ text: string }>;
    expect(JSON.parse(first!.text)).toMatchObject({ closedIds: [HELD] });
    expect(h.store.resourceOwnership.closedRecord(h.owner, HELD)).toBeUndefined();
    expect(h.deps.appendAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: "terminal.closeOwned",
        admission: "global-close",
        confirmationDecision: "approved",
      })
    );
  });

  it("says what was last seen before the hold, and when", async () => {
    const h = harness({ ptyAvailable: true });
    const server = await serve(h.deps);

    await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    const [, ask] = h.askClose.mock.calls[0]!;
    expect(ask.lines.join("\n")).toContain(
      "Daintree ended uncleanly while it ran; last seen working since 1970-01-01 00:00 UTC"
    );
  });

  it.each([
    ["the confirmations preference skips", SKIPPED, CONFIRMATION_REQUIRED_CODE],
    ["the person declines", { decision: "rejected" as const }, USER_REJECTED_CODE],
    ["nobody answers in time", { decision: "timeout" as const }, CONFIRMATION_TIMEOUT_CODE],
  ])("closes nothing when %s", async (_how, answer, code) => {
    const h = harness({ ptyAvailable: true, answer });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(toolErrorPayload(result).code).toBe(code);
    expect(closeCalls(h.dispatchAction)).toEqual([]);
    expect(h.panels.has(HELD)).toBe(true);
  });

  it.each([
    ["it gained a process", (h: ReturnType<typeof harness>) => h.generations.set(HELD, 1)],
    [
      "it was started and left the hold",
      (h: ReturnType<typeof harness>) =>
        h.panels.set(HELD, { ...heldRow(HELD), restored: { at: 5_000, disposition: "resume" } }),
    ],
    [
      "a later restore held it again",
      (h: ReturnType<typeof harness>) => h.panels.set(HELD, heldRow(HELD, { at: 9_000 })),
    ],
    [
      "it was moved to the trash",
      (h: ReturnType<typeof harness>) =>
        h.panels.set(HELD, { ...heldRow(HELD), location: "trash" }),
    ],
  ])("closes nothing when %s while the question was out", async (_what, change) => {
    const h = harness({ ptyAvailable: true });
    h.askClose.mockImplementationOnce(async () => {
      change(h);
      return APPROVED;
    });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));
    const missing = await callTool(
      server,
      relayed("terminal.closeOwned", { terminalId: "term-nope" })
    );

    expect(h.askClose).toHaveBeenCalledTimes(1);
    expect(toolErrorPayload(result).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(toolErrorPayload(result).message.replace(HELD, "<id>")).toBe(
      toolErrorPayload(missing).message.replace("term-nope", "<id>")
    );
    expect(closeCalls(h.dispatchAction)).toEqual([]);
  });

  it("closes nothing when the pane is started as the close reaches its view", async () => {
    const h = harness({ ptyAvailable: true });
    h.beforeHeldClose.mockImplementationOnce((terminalId) => {
      h.panels.set(terminalId, {
        ...heldRow(terminalId),
        restored: { at: 5_000, disposition: "resume" },
      });
    });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(toolErrorPayload(result).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(closeCalls(h.dispatchAction)).toHaveLength(1);
    expect(h.panels.has(HELD)).toBe(true);
  });

  it("closes a held pane sent to the background", async () => {
    const h = harness({ ptyAvailable: true });
    h.panels.set(HELD, { ...heldRow(HELD), location: "background" });
    const server = await serve(h.deps);

    const result = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(result.isError).toBeFalsy();
    expect(h.askClose).toHaveBeenCalledTimes(1);
    expect(h.panels.has(HELD)).toBe(false);
  });

  it("asks nothing about a held pane that starts while its listing is read", async () => {
    const h = harness({ ptyAvailable: true });
    const listing = h.dispatchAction.getMockImplementation()!;
    h.dispatchAction.mockImplementationOnce(async (id, args) => {
      const answer = await listing(id, args);
      h.generations.set(HELD, 1);
      return answer;
    });
    const server = await serve(h.deps);

    const refused = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(toolErrorPayload(refused).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(h.askClose).not.toHaveBeenCalled();
    expect(closeCalls(h.dispatchAction)).toEqual([]);
  });

  it("refuses a held pane as any miss while the pty-host can't be asked", async () => {
    const h = harness({ ptyAvailable: false });
    const server = await serve(h.deps);

    const refused = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));

    expect(toolErrorPayload(refused).code).toBe(RESOURCE_NOT_OWNED_CODE);
    expect(h.askClose).not.toHaveBeenCalled();
    expect(h.dispatchAction).not.toHaveBeenCalled();
  });

  it("says in its refusal that a held pane is within reach, the same for every id", async () => {
    const h = harness({ ptyAvailable: true });
    h.panels.set(HELD, { ...heldRow(HELD), location: "trash" });
    const server = await serve(h.deps);

    const trashed = await callTool(server, relayed("terminal.closeOwned", { terminalId: HELD }));
    const missing = await callTool(
      server,
      relayed("terminal.closeOwned", { terminalId: "term-nope" })
    );

    expect(toolErrorPayload(trashed).message).toContain("restore held with no process");
    expect(toolErrorPayload(trashed).message.replace(HELD, "<id>")).toBe(
      toolErrorPayload(missing).message.replace("term-nope", "<id>")
    );
    expect(h.askClose).not.toHaveBeenCalled();
  });

  it("asks once about a batch mixing held and live panes, and only the person answers it", async () => {
    const h = harness({ ptyAvailable: true });
    const server = await serve(h.deps);

    const result = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [WORKER, HELD, MINE] })
    );

    expect(h.askClose).toHaveBeenCalledTimes(1);
    const [, ask] = h.askClose.mock.calls[0]!;
    expect(ask.closeClass).toBe("requires-person");
    const lines = ask.lines.join("\n");
    expect(lines).toMatch(new RegExp(`\\(${WORKER}\\): [^,]+, waiting at its prompt$`, "m"));
    expect(lines).toMatch(new RegExp(`\\(${HELD}\\): [^,]+, held on restart: `));
    expect(lines).toContain("The held ones have no process behind them");
    expect(batchAnswer(result).results.map(({ target, ok }) => [target, ok])).toEqual([
      [WORKER, true],
      [HELD, true],
      [MINE, true],
    ]);
    expect(
      closeCalls(h.dispatchAction).map(([id, args]) => [
        id,
        (args as { terminalId: string }).terminalId,
      ])
    ).toEqual([
      ["terminal.close", WORKER],
      ["terminal.closeOwned", HELD],
      ["terminal.close", MINE],
    ]);
  });

  it("closes nothing of a mixed batch the confirmations preference tried to answer", async () => {
    const h = harness({ ptyAvailable: true, answer: SKIPPED });
    const server = await serve(h.deps);

    const result = await callTool(
      server,
      relayed("terminal.closeMany", { terminalIds: [WORKER, HELD, MINE] })
    );

    expect(toolErrorPayload(result).code).toBe(CONFIRMATION_REQUIRED_CODE);
    expect(closeCalls(h.dispatchAction)).toEqual([]);
  });
});
