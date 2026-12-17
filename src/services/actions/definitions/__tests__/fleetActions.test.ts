// @vitest-environment jsdom
import { describe, it, expect, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import type { PtyPanelData } from "@shared/types/panel";
import type { ActionDefinition, ActionId } from "@shared/types/actions";

vi.mock("@/clients", () => ({
  terminalClient: {
    spawn: vi.fn().mockResolvedValue("test-id"),
    write: vi.fn(),
    resize: vi.fn(),
    trash: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn(),
    sendKey: vi.fn(),
    batchDoubleEscape: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    onAgentStateChanged: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
  },
  appClient: {
    setState: vi.fn().mockResolvedValue(undefined),
  },
  agentSettingsClient: {
    get: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    destroy: vi.fn(),
    applyRendererPolicy: vi.fn(),
    onPanelBackgrounded: vi.fn(),
    resize: vi.fn().mockReturnValue({ cols: 80, rows: 24 }),
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

vi.mock("@/store/persistence/panelPersistence", () => ({
  panelPersistence: {
    setProjectIdGetter: vi.fn(),
    save: vi.fn(),
    load: vi.fn().mockReturnValue([]),
  },
}));

vi.mock("@/components/Fleet/fleetExecution", () => ({
  filterEligibleIds: vi.fn((ids: string[]) => ids),
}));

vi.mock("@/components/Fleet/crossHostFleet", () => ({
  needsCrossHostResendConfirmation: vi.fn(() => false),
}));

vi.mock("@/components/Fleet/fleetEnterBroadcast", () => ({
  runManagedFleetBroadcast: vi.fn().mockResolvedValue({
    total: 0,
    successCount: 0,
    failureCount: 0,
    perTarget: [],
    failedIds: [],
    permanentlyFailedIds: [],
    transientlyFailedIds: [],
    cancelled: false,
    skippedCount: 0,
  }),
}));

const { useFleetArmingStore } = await import("@/store/fleetArmingStore");
const { useFleetPendingActionStore } = await import("@/store/fleetPendingActionStore");
const { useFleetFailureStore } = await import("@/store/fleetFailureStore");
const { usePanelStore } = await import("@/store/panelStore");
const { terminalClient } = await import("@/clients");
const { filterEligibleIds } = await import("@/components/Fleet/fleetExecution");
const { runManagedFleetBroadcast } = await import("@/components/Fleet/fleetEnterBroadcast");
const { needsCrossHostResendConfirmation } = await import("@/components/Fleet/crossHostFleet");
const { registerFleetActions } = await import("../fleetActions");
// The run bodies load on first dispatch; load them here, under the mocks above.
await import("../fleetActions.impl");
const { useFleetRunStore } = await import("@/store/fleetRunStore");
const { actionService } = await import("@/services/ActionService");
const { registerActionActions } = await import("../actionActions");

type ActionRegistry = Awaited<
  ReturnType<typeof import("@/services/actions/actionDefinitions").createActionDefinitions>
>;

function makeAgent(id: string, overrides: Partial<PtyPanelData> = {}): PtyPanelData {
  return {
    id,
    title: id,
    kind: "terminal",
    detectedAgentId: "claude",
    worktreeId: "wt-1",
    projectId: "proj-1",
    location: "grid",
    agentState: "waiting",
    hasPty: true,
    ...overrides,
  } as PtyPanelData;
}

function seedPanels(terminals: PtyPanelData[]): void {
  usePanelStore.setState({
    panelsById: Object.fromEntries(terminals.map((t) => [t.id, t])),
    panelIds: terminals.map((t) => t.id),
  });
}

function resetStores(): void {
  useFleetArmingStore.setState({
    armedIds: new Set<string>(),
    armOrder: [],
    armOrderById: {},
    lastArmedId: null,
    crossHostTargets: [],
  });
  useFleetPendingActionStore.setState({ pending: null });
  useFleetFailureStore.getState().clear();
  usePanelStore.setState({
    panelsById: {},
    panelIds: [],
    focusedId: null,
    maximizedId: null,
    commandQueue: [],
  });
}

async function buildRegistry(): Promise<ActionRegistry> {
  const registry: ActionRegistry = new Map();
  registerFleetActions(registry);
  return registry;
}

async function run(
  registry: ActionRegistry,
  id: string,
  args?: unknown,
  ctx: { dispatchSource?: string; inputWriter?: TerminalInputWriter } = {}
): Promise<void> {
  const factory = registry.get(id);
  if (!factory) throw new Error(`action ${id} not registered`);
  const def = factory();
  await def.run(args as never, ctx as never);
}

describe("fleet.trash — close undo keeps whoever asked first (#17107)", () => {
  beforeEach(async () => {
    resetStores();
    vi.clearAllMocks();
    const history = await import("@/services/terminal/panelCloseHistory");
    history.resetPanelCloseHistoryForTests();
    history.connectPanelCloseHistory(usePanelStore);
  });

  afterEach(async () => {
    const history = await import("@/services/terminal/panelCloseHistory");
    history.connectPanelCloseHistory(null);
  });

  async function stageAndConfirm(stagedBy: string) {
    const agents = Array.from({ length: 5 }, (_, i) => makeAgent(`a${i}`));
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
    const registry = await buildRegistry();
    await run(registry, "fleet.trash", undefined, { dispatchSource: stagedBy });
    // The fleet bar clears its confirmation before re-dispatching as the person.
    useFleetPendingActionStore.getState().clear();
    await run(registry, "fleet.trash", { confirmed: true }, { dispatchSource: "user" });
    expect(usePanelStore.getState().panelsById["a0"]?.location).toBe("trash");
  }

  it("keeps an agent's trash the person confirmed out of undo", async () => {
    await stageAndConfirm("agent");
    const { peekUndoCloseStep } = await import("@/services/terminal/panelCloseHistory");
    expect(peekUndoCloseStep()).toBeNull();
  });

  it("records the person's own confirmed trash for undo", async () => {
    await stageAndConfirm("keybinding");
    const { peekUndoCloseStep } = await import("@/services/terminal/panelCloseHistory");
    expect(peekUndoCloseStep()?.panels).toHaveLength(5);
  });
});

describe("fleet actions — threshold confirmation", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  it("fleet.interrupt dispatches immediately when fewer than 3 targets", async () => {
    seedPanels([makeAgent("a"), makeAgent("b")]);
    useFleetArmingStore.getState().armIds(["a", "b"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.interrupt", undefined, { inputWriter: { source: "person" } });
    expect(terminalClient.batchDoubleEscape).toHaveBeenCalledWith(["a", "b"], {
      source: "person",
      broadcast: true,
    });
    expect(useFleetPendingActionStore.getState().pending).toBeNull();
  });

  it("fleet.interrupt opens a confirmation when 3+ targets", async () => {
    seedPanels([makeAgent("a"), makeAgent("b"), makeAgent("c")]);
    useFleetArmingStore.getState().armIds(["a", "b", "c"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.interrupt");
    expect(terminalClient.batchDoubleEscape).not.toHaveBeenCalled();
    const pending = useFleetPendingActionStore.getState().pending;
    expect(pending?.kind).toBe("interrupt");
    expect(pending?.targetCount).toBe(3);
  });

  it("fleet.interrupt skips confirmation when re-dispatched with { confirmed: true }", async () => {
    seedPanels([makeAgent("a"), makeAgent("b"), makeAgent("c")]);
    useFleetArmingStore.getState().armIds(["a", "b", "c"]);
    useFleetPendingActionStore.setState({
      pending: { kind: "interrupt", targetCount: 3, sessionLossCount: 0 },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.interrupt", { confirmed: true });
    expect(terminalClient.batchDoubleEscape).toHaveBeenCalledWith(["a", "b", "c"], undefined);
    expect(useFleetPendingActionStore.getState().pending).toBeNull();
  });

  it("fleet.restart always confirms (even for a single target)", async () => {
    seedPanels([makeAgent("a")]);
    useFleetArmingStore.getState().armIds(["a"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.restart");
    const pending = useFleetPendingActionStore.getState().pending;
    expect(pending?.kind).toBe("restart");
  });

  it("fleet.restart ignores non-agent shells, but terminal-level trash still applies", async () => {
    const observedShell = makeAgent("observed", {
      detectedAgentId: undefined,
      everDetectedAgent: true,
      agentState: "working",
    });
    seedPanels([observedShell]);
    useFleetArmingStore.getState().armIds(["observed"]);
    const registry = await buildRegistry();

    await run(registry, "fleet.restart");
    expect(useFleetPendingActionStore.getState().pending).toBeNull();

    await run(registry, "fleet.trash");
    expect(usePanelStore.getState().panelsById["observed"]?.location).toBe("trash");
  });

  it("fleet.trash dispatches immediately below the 5-target threshold", async () => {
    const agents = Array.from({ length: 4 }, (_, i) => makeAgent(`a${i}`));
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
    const registry = await buildRegistry();
    await run(registry, "fleet.trash");
    expect(useFleetPendingActionStore.getState().pending).toBeNull();
    // All trashed
    expect(usePanelStore.getState().panelsById["a0"]?.location).toBe("trash");
    expect(usePanelStore.getState().panelsById["a3"]?.location).toBe("trash");
  });

  it("fleet.trash opens a confirmation at 5+ targets", async () => {
    const agents = Array.from({ length: 5 }, (_, i) => makeAgent(`a${i}`));
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
    const registry = await buildRegistry();
    await run(registry, "fleet.trash");
    const pending = useFleetPendingActionStore.getState().pending;
    expect(pending?.kind).toBe("trash");
    expect(pending?.targetCount).toBe(5);
    // Not yet trashed
    expect(usePanelStore.getState().panelsById["a0"]?.location).toBe("grid");
  });

  it("fleet.accept writes 'y\\r' only to armed agents in the waiting state", async () => {
    seedPanels([
      makeAgent("a", { agentState: "waiting" }),
      makeAgent("b", { agentState: "working" }),
      makeAgent("c", { agentState: "waiting" }),
    ]);
    useFleetArmingStore.getState().armIds(["a", "b", "c"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.accept", undefined, { inputWriter: { source: "person" } });
    const write = terminalClient.write as ReturnType<typeof vi.fn>;
    const calls = write.mock.calls;
    expect(calls.map((c) => c[0]).sort()).toEqual(["a", "c"]);
    for (const c of calls) {
      expect(c.slice(1)).toEqual(["y\r", { source: "person", broadcast: true }]);
    }
  });

  it("fleet.accept skips waiting observational shells even if stale-armed", async () => {
    seedPanels([
      makeAgent("full", { agentState: "waiting" }),
      makeAgent("observed", {
        detectedAgentId: undefined,
        everDetectedAgent: true,
        agentState: "waiting",
      }),
    ]);
    useFleetArmingStore.getState().armIds(["full", "observed"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.accept");
    const write = terminalClient.write as ReturnType<typeof vi.fn>;
    expect(write.mock.calls.map((c) => c[0])).toEqual(["full"]);
  });

  it("fleet.accept and fleet.reject leave a locked waiting agent alone (#14964)", async () => {
    seedPanels([
      makeAgent("a", { agentState: "waiting" }),
      makeAgent("locked", { agentState: "waiting", isInputLocked: true }),
    ]);
    useFleetArmingStore.getState().armIds(["a", "locked"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.accept");
    await run(registry, "fleet.reject");
    expect(vi.mocked(terminalClient.write).mock.calls.map((c) => c[0])).toEqual(["a", "a"]);
    expect(useFleetArmingStore.getState().armedIds.has("locked")).toBe(true);
  });

  it("fleet.interrupt leaves a locked working agent alone (#14964)", async () => {
    seedPanels([
      makeAgent("a", { agentState: "working" }),
      makeAgent("locked", { agentState: "working", isInputLocked: true }),
    ]);
    useFleetArmingStore.getState().armIds(["a", "locked"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.interrupt");
    expect(terminalClient.batchDoubleEscape).toHaveBeenCalledWith(["a"], undefined);
  });

  it("fleet.accept drops terminals that are no longer eligible at dispatch time", async () => {
    seedPanels([
      makeAgent("a", { agentState: "waiting" }),
      makeAgent("b", { agentState: "waiting", hasPty: false }),
      makeAgent("c", { agentState: "waiting", location: "trash" }),
    ]);
    useFleetArmingStore.getState().armIds(["a", "b", "c"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.accept");
    const write = terminalClient.write as ReturnType<typeof vi.fn>;
    expect(write.mock.calls.map((c) => c[0])).toEqual(["a"]);
  });

  it("fleet.reject writes 'n\\r' and respects the 5-target threshold", async () => {
    // Below threshold — dispatches directly
    const agents = Array.from({ length: 4 }, (_, i) =>
      makeAgent(`a${i}`, { agentState: "waiting" })
    );
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
    const registry = await buildRegistry();
    await run(registry, "fleet.reject", undefined, { inputWriter: { source: "assistant" } });
    const write = terminalClient.write as ReturnType<typeof vi.fn>;
    expect(write.mock.calls.length).toBe(4);
    for (const c of write.mock.calls) {
      expect(c.slice(1)).toEqual(["n\r", { source: "assistant", broadcast: true }]);
    }
    expect(useFleetPendingActionStore.getState().pending).toBeNull();
  });

  it("fleet.reject opens a confirmation at 5+ waiting targets", async () => {
    const agents = Array.from({ length: 5 }, (_, i) =>
      makeAgent(`a${i}`, { agentState: "waiting" })
    );
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
    const registry = await buildRegistry();
    await run(registry, "fleet.reject");
    expect(terminalClient.write).not.toHaveBeenCalled();
    const pending = useFleetPendingActionStore.getState().pending;
    expect(pending?.kind).toBe("reject");
    expect(pending?.targetCount).toBe(5);
  });

  it("fleet.reject no-ops when no waiting agents are armed", async () => {
    // Setup: armed agent exists but is 'working' — nothing to reject.
    seedPanels([makeAgent("a", { agentState: "working" })]);
    useFleetArmingStore.getState().armIds(["a"]);
    const actionServiceModule = await import("@/services/ActionService");
    const dispatchSpy = vi.spyOn(actionServiceModule.actionService, "dispatch");
    const registry = await buildRegistry();
    await run(registry, "fleet.reject");
    // No dispatch to any other action (the old Cmd+N palette fallback is gone)
    // and no keystrokes injected.
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(useFleetPendingActionStore.getState().pending).toBeNull();
    dispatchSpy.mockRestore();
  });

  it("fleet.interrupt only targets working/waiting agents", async () => {
    seedPanels([
      makeAgent("a", { agentState: "working" }),
      makeAgent("b", { agentState: "waiting" }),
      makeAgent("c", { agentState: "working" }),
      makeAgent("d", { agentState: "completed" }),
      makeAgent("e", { agentState: "idle" }),
    ]);
    useFleetArmingStore.getState().armIds(["a", "b", "c", "d", "e"]);
    const registry = await buildRegistry();
    // 3 interrupt candidates (a, b, c) hits the ≥3 threshold → confirmation
    await run(registry, "fleet.interrupt");
    expect(terminalClient.batchDoubleEscape).not.toHaveBeenCalled();
    const pending = useFleetPendingActionStore.getState().pending;
    expect(pending?.kind).toBe("interrupt");
    expect(pending?.targetCount).toBe(3);
    // Confirm and verify only the right subset is interrupted
    await run(registry, "fleet.interrupt", { confirmed: true });
    expect(terminalClient.batchDoubleEscape).toHaveBeenCalledWith(["a", "b", "c"], undefined);
  });

  it("fleet.interrupt skips working observational shells", async () => {
    seedPanels([
      makeAgent("full", { agentState: "working" }),
      makeAgent("observed", {
        detectedAgentId: undefined,
        everDetectedAgent: true,
        agentState: "working",
      }),
    ]);
    useFleetArmingStore.getState().armIds(["full", "observed"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.interrupt");
    expect(terminalClient.batchDoubleEscape).toHaveBeenCalledWith(["full"], undefined);
  });
});

describe("fleet actions never arm action.repeatLast (#17205)", () => {
  const earlierRun = vi.fn().mockResolvedValue(undefined);

  function resetActionService(): void {
    // @ts-expect-error — private field reset for test isolation
    actionService.registry = new Map();
    // @ts-expect-error — private field reset for test isolation
    actionService.lastAction = null;
  }

  beforeEach(async () => {
    resetStores();
    vi.clearAllMocks();
    // action.repeatLast reads the singleton, so the fleet actions go there.
    resetActionService();
    const registry = await buildRegistry();
    registerActionActions(registry);
    for (const factory of registry.values()) actionService.register(factory() as ActionDefinition);
    actionService.register({
      id: "test.earlier" as ActionId,
      title: "Earlier",
      description: "Something the person ran before reaching for the fleet",
      category: "test",
      kind: "command",
      danger: "safe",
      scope: "renderer",
      run: earlierRun,
    });
    await actionService.dispatch("test.earlier" as ActionId, undefined, { source: "user" });
  });

  afterAll(() => {
    resetActionService();
  });

  function armAgents(prefix: string, count: number, agentState: "waiting" | "working"): void {
    const agents = Array.from({ length: count }, (_, i) =>
      makeAgent(`${prefix}${i}`, { agentState })
    );
    seedPanels(agents);
    useFleetArmingStore.getState().armIds(agents.map((a) => a.id));
  }

  async function repeatLast(): Promise<void> {
    const result = await actionService.dispatch("action.repeatLast" as ActionId, undefined, {
      source: "keybinding",
    });
    expect(result.ok).toBe(true);
  }

  function keystrokesSent(): number {
    return (
      (terminalClient.write as ReturnType<typeof vi.fn>).mock.calls.length +
      (terminalClient.batchDoubleEscape as ReturnType<typeof vi.fn>).mock.calls.length
    );
  }

  it.each([
    { id: "fleet.reject", count: 5, agentState: "waiting", confirmSource: "user" },
    { id: "fleet.reject", count: 5, agentState: "waiting", confirmSource: "keybinding" },
    { id: "fleet.interrupt", count: 3, agentState: "working", confirmSource: "user" },
    { id: "fleet.interrupt", count: 3, agentState: "working", confirmSource: "keybinding" },
  ] as const)(
    "$id confirmed by $confirmSource isn't replayed past its prompt",
    async ({ id, count, agentState, confirmSource }) => {
      armAgents("a", count, agentState);
      await actionService.dispatch(id as ActionId, undefined, { source: "keybinding" });
      expect(useFleetPendingActionStore.getState().pending).not.toBeNull();
      // The fleet bar clears its confirmation before re-dispatching as the person.
      useFleetPendingActionStore.getState().clear();
      const confirmed = await actionService.dispatch(
        id as ActionId,
        { confirmed: true },
        { source: confirmSource }
      );
      expect(confirmed.ok).toBe(true);
      expect(keystrokesSent()).toBeGreaterThan(0);

      // A different fleet is armed by the time the person reaches for repeat.
      armAgents("b", count, agentState);
      vi.clearAllMocks();
      await repeatLast();

      expect(keystrokesSent()).toBe(0);
      expect(earlierRun).toHaveBeenCalledTimes(1);
    }
  );

  it("fleet.accept isn't replayed into whichever agents are waiting later", async () => {
    armAgents("a", 1, "waiting");
    await actionService.dispatch("fleet.accept" as ActionId, undefined, { source: "keybinding" });
    expect(terminalClient.write).toHaveBeenCalledWith("a0", "y\r", {
      source: "person",
      broadcast: true,
    });

    armAgents("b", 2, "waiting");
    vi.clearAllMocks();
    await repeatLast();

    expect(terminalClient.write).not.toHaveBeenCalled();
    expect(earlierRun).toHaveBeenCalledTimes(1);
  });

  it("fleet.retryFailures isn't replayed against a later broadcast's failures", async () => {
    useFleetFailureStore.setState({ failedIds: new Set(["t1"]), payload: "ls\r" });
    await actionService.dispatch("fleet.retryFailures" as ActionId, undefined, { source: "user" });
    expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1);

    useFleetFailureStore.setState({ failedIds: new Set(["t2", "t3"]), payload: "git status\r" });
    vi.clearAllMocks();
    await repeatLast();

    expect(runManagedFleetBroadcast).not.toHaveBeenCalled();
    expect(earlierRun).toHaveBeenCalledTimes(1);
  });
});

describe("fleet.armMatchingFilter", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  it("arms agent terminals in the provided worktree ids and skips plain shells", async () => {
    // p1 is a plain shell sharing wt-3 with an agent. The sidebar affordance
    // this action backs is agent-scoped (#11637), so p1 must stay unarmed.
    seedPanels([
      makeAgent("a1", { worktreeId: "wt-1" }),
      makeAgent("a2", { worktreeId: "wt-2" }),
      makeAgent("a3", { worktreeId: "wt-3" }),
      makeAgent("p1", {
        worktreeId: "wt-3",
        detectedAgentId: undefined,
        launchAgentId: undefined,
        runtimeIdentity: undefined,
        agentState: undefined,
        everDetectedAgent: false,
      }),
    ]);
    const registry = await buildRegistry();
    await run(registry, "fleet.armMatchingFilter", { worktreeIds: ["wt-1", "wt-3"] });
    expect([...useFleetArmingStore.getState().armedIds].sort()).toEqual(["a1", "a3"]);
  });

  it("is a no-op when worktreeIds is empty (does not clobber existing armed set)", async () => {
    seedPanels([makeAgent("a1"), makeAgent("a2")]);
    useFleetArmingStore.getState().armIds(["a1"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.armMatchingFilter", { worktreeIds: [] });
    expect([...useFleetArmingStore.getState().armedIds]).toEqual(["a1"]);
  });

  it("preserves prior armed set when filtered worktrees contain no eligible terminals", async () => {
    // Matches the sidebar case where the filter matches worktrees that
    // happen to have no arm-eligible terminals — the button must
    // not silently clear the user's selection.
    seedPanels([makeAgent("a1", { worktreeId: "wt-1" })]);
    useFleetArmingStore.getState().armIds(["a1"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.armMatchingFilter", { worktreeIds: ["wt-9"] });
    expect([...useFleetArmingStore.getState().armedIds]).toEqual(["a1"]);
  });

  it("unions with existing armed set when non-empty", async () => {
    seedPanels([makeAgent("a1", { worktreeId: "wt-1" }), makeAgent("a2", { worktreeId: "wt-2" })]);
    useFleetArmingStore.getState().armIds(["a2"]);
    const registry = await buildRegistry();
    await run(registry, "fleet.armMatchingFilter", { worktreeIds: ["wt-1"] });
    expect([...useFleetArmingStore.getState().armedIds].sort()).toEqual(["a1", "a2"]);
  });
});

describe("fleet scope actions — flag gating", () => {
  beforeEach(async () => {
    resetStores();
    vi.clearAllMocks();
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "legacy", isHydrated: false });
    useWorktreeSelectionStore.setState({
      activeWorktreeId: null,
      isFleetScopeActive: false,
      _previousActiveWorktreeId: null,
    });
  });

  it("fleet.scope.enter is a full no-op in legacy mode (no side effects)", async () => {
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "legacy", isHydrated: true });
    useWorktreeSelectionStore.setState({
      activeWorktreeId: "wt-1",
      focusedWorktreeId: "wt-1",
      isFleetScopeActive: false,
      _previousActiveWorktreeId: null,
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.scope.enter");
    const state = useWorktreeSelectionStore.getState();
    expect(state.isFleetScopeActive).toBe(false);
    expect(state.activeWorktreeId).toBe("wt-1");
    expect(state.focusedWorktreeId).toBe("wt-1");
    expect(state._previousActiveWorktreeId).toBeNull();
  });

  it("fleet.scope.enter activates scope and captures worktree in scoped mode", async () => {
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "scoped", isHydrated: true });
    useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
    const registry = await buildRegistry();
    await run(registry, "fleet.scope.enter");
    const state = useWorktreeSelectionStore.getState();
    expect(state.isFleetScopeActive).toBe(true);
    expect(state._previousActiveWorktreeId).toBe("wt-1");
  });

  it("fleet.scope.exit is a no-op in legacy mode", async () => {
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "legacy", isHydrated: true });
    useWorktreeSelectionStore.setState({
      activeWorktreeId: null,
      isFleetScopeActive: true,
      _previousActiveWorktreeId: "wt-stale",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.scope.exit");
    expect(useWorktreeSelectionStore.getState().isFleetScopeActive).toBe(true);
  });

  it("fleet.scope.exit restores prior worktree in scoped mode", async () => {
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "scoped", isHydrated: true });
    useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
    const registry = await buildRegistry();
    await run(registry, "fleet.scope.enter");
    useWorktreeSelectionStore.setState({ activeWorktreeId: null });
    await run(registry, "fleet.scope.exit");
    const state = useWorktreeSelectionStore.getState();
    expect(state.isFleetScopeActive).toBe(false);
    expect(state.activeWorktreeId).toBe("wt-1");
  });

  it("fleet.scope.enter is a no-op before hydration resolves", async () => {
    // With the "scoped" default, an unhydrated store could let a persisted-legacy
    // user briefly enter scope before hydrate() runs. The isHydrated guard
    // prevents the stuck isFleetScopeActive state that would follow when late
    // hydration flips mode back to "legacy".
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "scoped", isHydrated: false });
    useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
    const registry = await buildRegistry();
    await run(registry, "fleet.scope.enter");
    expect(useWorktreeSelectionStore.getState().isFleetScopeActive).toBe(false);
  });

  it("flag is read at execution time, not at registration time", async () => {
    const { useFleetScopeFlagStore } = await import("@/store/fleetScopeFlagStore");
    const { useWorktreeSelectionStore } = await import("@/store/worktreeStore");
    useFleetScopeFlagStore.setState({ mode: "legacy", isHydrated: true });
    const registry = await buildRegistry();
    // Flip the flag AFTER registry build
    useFleetScopeFlagStore.setState({ mode: "scoped", isHydrated: true });
    useWorktreeSelectionStore.setState({ activeWorktreeId: "wt-1" });
    await run(registry, "fleet.scope.enter");
    expect(useWorktreeSelectionStore.getState().isFleetScopeActive).toBe(true);
  });
});

describe("fleet.armFocused", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  it("arms the focused plain terminal", async () => {
    seedPanels([
      makeAgent("plain", { detectedAgentId: undefined, everDetectedAgent: false }),
      makeAgent("agent"),
    ]);
    usePanelStore.setState({ focusedId: "plain" });
    const registry = await buildRegistry();
    await run(registry, "fleet.armFocused");
    const armed = useFleetArmingStore.getState().armedIds;
    expect(armed.has("plain")).toBe(true);
    expect(armed.size).toBe(1);
  });

  it("disarms the focused pane when it is already armed", async () => {
    seedPanels([makeAgent("a"), makeAgent("b")]);
    useFleetArmingStore.getState().armIds(["a", "b"]);
    usePanelStore.setState({ focusedId: "a" });
    const registry = await buildRegistry();
    await run(registry, "fleet.armFocused");
    const armed = useFleetArmingStore.getState().armedIds;
    expect(armed.has("a")).toBe(false);
    expect(armed.has("b")).toBe(true);
    expect(armed.size).toBe(1);
  });

  it("no-ops when no pane is focused", async () => {
    seedPanels([makeAgent("a"), makeAgent("b")]);
    usePanelStore.setState({ focusedId: null });
    const registry = await buildRegistry();
    await run(registry, "fleet.armFocused");
    expect(useFleetArmingStore.getState().armedIds.size).toBe(0);
  });

  it("no-ops when the focused pane is not fleet-eligible", async () => {
    // location: "trash" disqualifies via isFleetArmEligible — same gate the
    // mouse path uses, so chord and click stay symmetric.
    seedPanels([makeAgent("a", { location: "trash" })]);
    usePanelStore.setState({ focusedId: "a" });
    const registry = await buildRegistry();
    await run(registry, "fleet.armFocused");
    expect(useFleetArmingStore.getState().armedIds.size).toBe(0);
  });

  it("builds up a fleet across successive focus changes", async () => {
    // The keyboard workflow we're enabling: focus A, arm, focus B, arm,
    // focus C, arm — ends up with a 3-pane fleet without touching the mouse.
    seedPanels([makeAgent("a"), makeAgent("b"), makeAgent("c")]);
    const registry = await buildRegistry();

    usePanelStore.setState({ focusedId: "a" });
    await run(registry, "fleet.armFocused");
    usePanelStore.setState({ focusedId: "b" });
    await run(registry, "fleet.armFocused");
    usePanelStore.setState({ focusedId: "c" });
    await run(registry, "fleet.armFocused");

    const armed = useFleetArmingStore.getState().armedIds;
    expect(armed.size).toBe(3);
    expect(armed.has("a")).toBe(true);
    expect(armed.has("b")).toBe(true);
    expect(armed.has("c")).toBe(true);
    // armOrder reflects the chronological add order, so the last-armed
    // becomes the lastArmedId — important for the existing exit-fleet
    // restore-focus behavior.
    expect(useFleetArmingStore.getState().lastArmedId).toBe("c");
  });
});

describe("fleet.retryFailures", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });

  it("no-ops when payload is null (raw-input failures aren't replayable)", async () => {
    // #8705: a `null` payload means "no meaningful retry"; the action must
    // skip the IPC write. An empty-string sentinel would have slipped past
    // the prior `payload == null` guard.
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: null,
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).not.toHaveBeenCalled();
  });

  it("no-ops when failedIds is empty", async () => {
    useFleetFailureStore.setState({
      failedIds: new Set(),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).not.toHaveBeenCalled();
  });

  it("retries the draft as typed, so each target's recipe variables fill in again (#17513)", async () => {
    // #9950: the retry must run through the primary broadcast path so it gets
    // batching, progress, directing-state, and a working Cancel button. The
    // draft goes with no override for an unedited target: an override would
    // skip its variables and send `{{branch_name}}` as braces.
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "Review {{branch_name}}",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1);
    const [draft, targets, overrides, opts] = vi.mocked(runManagedFleetBroadcast).mock.calls[0]!;
    expect(draft).toBe("Review {{branch_name}}");
    expect(targets.slice().sort()).toEqual(["t1", "t2"]);
    expect(overrides).toBeUndefined();
    expect(opts).toMatchObject({ isRetry: true });
  });

  it("sends a deliberately literal edit back as it was, beside a draft that resolves (#17513)", async () => {
    useFleetFailureStore.getState().recordFailure("Review {{branch_name}}", ["t1", "t2"], 0, {
      perTargetOverrides: { t2: "Review {{branch_name}} as written" },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    const [draft, targets, overrides] = vi.mocked(runManagedFleetBroadcast).mock.calls[0]!;
    expect(draft).toBe("Review {{branch_name}}");
    expect(targets.slice().sort()).toEqual(["t1", "t2"]);
    expect(overrides).toEqual({ t2: "Review {{branch_name}} as written" });
  });

  it("keeps an edit that matches the draft word for word as the target's own text (#17513)", async () => {
    useFleetFailureStore.getState().recordFailure("Review {{branch_name}}", ["t1", "t2"], 0, {
      perTargetOverrides: { t2: "Review {{branch_name}}" },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    const [draft, , overrides] = vi.mocked(runManagedFleetBroadcast).mock.calls[0]!;
    expect(draft).toBe("Review {{branch_name}}");
    expect(overrides).toEqual({ t2: "Review {{branch_name}}" });
  });

  it("sends each target its own text again, with the broadcast's images (#15600)", async () => {
    useFleetFailureStore.getState().recordFailure("look at /tmp/shot.png", ["t1", "t2", "t3"], 0, {
      imagePaths: ["/tmp/shot.png"],
      perTargetOverrides: { t2: "described in words", t3: "" },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1);
    const [draft, targets, overrides, opts] = vi.mocked(runManagedFleetBroadcast).mock.calls[0]!;
    expect(draft).toBe("look at /tmp/shot.png");
    expect(targets.slice().sort()).toEqual(["t1", "t2", "t3"]);
    // Only what was edited goes back as its own text, an emptied one included.
    expect(overrides).toEqual({ t2: "described in words", t3: "" });
    expect(opts).toMatchObject({ isRetry: true, imagePaths: ["/tmp/shot.png"] });
  });

  it("asks whether another host may get an agent's own text twice, not the draft", async () => {
    const remote = "host-fleet:studio:r-1";
    vi.mocked(needsCrossHostResendConfirmation).mockImplementation(
      (id, text) => id === remote && text === "described in words"
    );
    useFleetFailureStore.getState().recordFailure("look at /tmp/shot.png", ["t1", remote], 0, {
      imagePaths: ["/tmp/shot.png"],
      perTargetOverrides: { [remote]: "described in words" },
    });
    const registry = await buildRegistry();
    try {
      await run(registry, "fleet.retryFailures");
    } finally {
      vi.mocked(needsCrossHostResendConfirmation).mockImplementation(() => false);
    }
    expect(needsCrossHostResendConfirmation).toHaveBeenCalledWith(remote, "described in words");
    expect(vi.mocked(runManagedFleetBroadcast).mock.calls[0]?.[1]).toEqual(["t1"]);
    // It waits, with the text it was sent, for the person to confirm.
    expect(useFleetFailureStore.getState().failedIds.has(remote)).toBe(true);
    expect(useFleetFailureStore.getState().perTargetOverrides).toEqual({
      [remote]: "described in words",
    });
  });

  it("filters out targets that went ineligible before dispatch", async () => {
    // The primary broadcast path gates eligibility in its caller, not inside
    // executeFleetBroadcast — so the retry action owns the filter. A pane that
    // died since the failure was recorded must not receive bytes.
    (filterEligibleIds as ReturnType<typeof vi.fn>).mockReturnValueOnce(["t1"]);
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
      perTargetOverrides: { t2: "ls -la\r" },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1);
    const call = (runManagedFleetBroadcast as ReturnType<typeof vi.fn>).mock.calls[0];
    const [draft, targets, overrides] = call as [
      string,
      string[],
      Record<string, string> | undefined,
    ];
    expect(draft).toBe("ls\r");
    expect(targets).toEqual(["t1"]);
    expect(overrides).toBeUndefined();
  });

  it("keeps a locked pane's failure for after it's unlocked, while dismissing the retried one", async () => {
    seedPanels([makeAgent("t1"), makeAgent("t2", { isInputLocked: true })]);
    useFleetArmingStore.getState().armIds(["t1", "t2"]);
    vi.mocked(filterEligibleIds).mockReturnValueOnce(["t1"]);
    vi.mocked(runManagedFleetBroadcast).mockResolvedValueOnce({
      total: 1,
      successCount: 1,
      failureCount: 0,
      perTarget: [{ terminalId: "t1", status: "fulfilled" }],
      failedIds: [],
      permanentlyFailedIds: [],
      transientlyFailedIds: [],
      cancelled: false,
      skippedCount: 0,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(vi.mocked(runManagedFleetBroadcast).mock.calls[0]?.[1]).toEqual(["t1"]);
    expect([...useFleetFailureStore.getState().failedIds]).toEqual(["t2"]);
  });

  it("keeps the failure of a pane locked while the retry ran", async () => {
    seedPanels([makeAgent("t1"), makeAgent("t2")]);
    useFleetArmingStore.getState().armIds(["t1", "t2"]);
    // t2 was picked, then locked before its batch went out, so only t1 was sent.
    vi.mocked(runManagedFleetBroadcast).mockResolvedValueOnce({
      total: 1,
      successCount: 1,
      failureCount: 0,
      perTarget: [{ terminalId: "t1", status: "fulfilled" }],
      failedIds: [],
      permanentlyFailedIds: [],
      transientlyFailedIds: [],
      cancelled: false,
      skippedCount: 1,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(vi.mocked(runManagedFleetBroadcast).mock.calls[0]?.[1]).toEqual(["t1", "t2"]);
    expect([...useFleetFailureStore.getState().failedIds]).toEqual(["t2"]);
  });

  it("lets go of the failure of a pane that left the fleet, rather than retrying it forever (#15560)", async () => {
    seedPanels([makeAgent("t1"), makeAgent("t2")]);
    useFleetArmingStore.getState().armIds(["t1"]);
    // t2 failed, then was disarmed: the broadcast skips it as no longer in the fleet.
    vi.mocked(runManagedFleetBroadcast).mockResolvedValueOnce({
      total: 1,
      successCount: 1,
      failureCount: 0,
      perTarget: [{ terminalId: "t1", status: "fulfilled" }],
      failedIds: [],
      permanentlyFailedIds: [],
      transientlyFailedIds: [],
      cancelled: false,
      skippedCount: 1,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(useFleetFailureStore.getState().failedIds.size).toBe(0);
  });

  it("keeps the failure of another host's agent a cancelled retry never reached (#17514)", async () => {
    const reached = "host-fleet:studio:r-1";
    const unreached = "host-fleet:studio:r-2";
    const removed = "host-fleet:studio:r-3";
    seedPanels([makeAgent("t1")]);
    useFleetArmingStore.getState().armIds(["t1"]);
    for (const terminalId of ["r-1", "r-2", "r-3"]) {
      useFleetArmingStore.getState().armCrossHostTarget({
        key: `host-fleet:studio:${terminalId}`,
        hostId: "studio",
        hostName: "Studio",
        terminalId,
        title: terminalId,
      });
    }
    // Cancelled after the first batch: the local pane and one remote agent were
    // sent, and the other two remote agents' batch never went out. One of those
    // left the fleet while the retry ran.
    vi.mocked(runManagedFleetBroadcast).mockImplementationOnce(async () => {
      expect(useFleetArmingStore.getState().crossHostTargets.map((t) => t.key)).toContain(removed);
      useFleetArmingStore.getState().disarmCrossHostTarget(removed);
      expect(useFleetArmingStore.getState().crossHostTargets.map((t) => t.key)).not.toContain(
        removed
      );
      return {
        total: 2,
        successCount: 2,
        failureCount: 0,
        perTarget: [
          { terminalId: "t1", status: "fulfilled" },
          { terminalId: reached, status: "fulfilled" },
        ],
        failedIds: [],
        permanentlyFailedIds: [],
        transientlyFailedIds: [],
        cancelled: true,
        skippedCount: 2,
      };
    });
    useFleetFailureStore.getState().recordFailure("ls\r", ["t1", reached, unreached, removed], 0, {
      perTargetOverrides: { [unreached]: "ls -la\r", [removed]: "pwd\r" },
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(vi.mocked(runManagedFleetBroadcast).mock.calls[0]?.[1]).toEqual([
      "t1",
      reached,
      unreached,
      removed,
    ]);
    const s = useFleetFailureStore.getState();
    expect([...s.failedIds]).toEqual([unreached]);
    // Its Retry still sends what it was sent the first time.
    expect(s.payload).toBe("ls\r");
    expect(s.perTargetOverrides).toEqual({ [unreached]: "ls -la\r" });
  });

  it("leaves out, and keeps failed, another host's agent whose safe retry window has passed", async () => {
    vi.mocked(needsCrossHostResendConfirmation).mockImplementation(
      (id) => id === "host-fleet:h:t2"
    );
    vi.mocked(runManagedFleetBroadcast).mockResolvedValueOnce({
      total: 1,
      successCount: 1,
      failureCount: 0,
      perTarget: [],
      failedIds: [],
      transientlyFailedIds: [],
      permanentlyFailedIds: [],
      cancelled: false,
      skippedCount: 0,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "host-fleet:h:t2"]),
      payload: "ls\r",
    });
    try {
      const registry = await buildRegistry();
      await run(registry, "fleet.retryFailures");
      expect(vi.mocked(runManagedFleetBroadcast).mock.calls[0]?.[1]).toEqual(["t1"]);
      expect(Array.from(useFleetFailureStore.getState().failedIds)).toEqual(["host-fleet:h:t2"]);
    } finally {
      vi.mocked(needsCrossHostResendConfirmation).mockImplementation(() => false);
    }
  });

  it("no-ops when every target is filtered out as ineligible", async () => {
    // All recorded failures point at panes that are gone — skip the broadcast
    // entirely so the progress store isn't spuriously activated for 0 targets.
    (filterEligibleIds as ReturnType<typeof vi.fn>).mockReturnValueOnce([]);
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).not.toHaveBeenCalled();
    // Store is untouched — nothing was retried.
    const s = useFleetFailureStore.getState();
    expect(s.failedIds.size).toBe(2);
    expect(s.payload).toBe("ls\r");
  });

  it("dismisses targets that succeeded on retry and preserves the ones that still fail", async () => {
    (runManagedFleetBroadcast as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      total: 3,
      successCount: 2,
      failureCount: 1,
      perTarget: [],
      failedIds: ["t2"],
      transientlyFailedIds: ["t2"],
      permanentlyFailedIds: [],
      cancelled: false,
      skippedCount: 0,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2", "t3"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    const s = useFleetFailureStore.getState();
    expect(Array.from(s.failedIds)).toEqual(["t2"]);
    expect(s.payload).toBe("ls\r");
  });

  it("clears the store entirely when every target succeeds on retry", async () => {
    (runManagedFleetBroadcast as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      total: 2,
      successCount: 2,
      failureCount: 0,
      perTarget: [],
      failedIds: [],
      transientlyFailedIds: [],
      permanentlyFailedIds: [],
      cancelled: false,
      skippedCount: 0,
    });
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    const s = useFleetFailureStore.getState();
    expect(s.failedIds.size).toBe(0);
    expect(s.payload).toBeNull();
  });

  it("leaves the banner intact when invoked with a null payload (no silent clear)", async () => {
    useFleetFailureStore.setState({
      failedIds: new Set(["t1"]),
      payload: null,
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    const s = useFleetFailureStore.getState();
    expect(s.failedIds.size).toBe(1);
    expect(s.payload).toBeNull();
  });

  it("disarms permanent failures and dismisses them from the retry chip", async () => {
    // Dead PTYs auto-disarm so a future retry doesn't keep firing into the
    // same dead pipes, and the chip clears for them too.
    (runManagedFleetBroadcast as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      total: 2,
      successCount: 0,
      failureCount: 2,
      perTarget: [],
      failedIds: ["t1", "t2"],
      transientlyFailedIds: ["t2"],
      permanentlyFailedIds: ["t1"],
      cancelled: false,
      skippedCount: 0,
    });
    seedPanels([makeAgent("t1"), makeAgent("t2")]);
    useFleetArmingStore.getState().armIds(["t1", "t2"]);
    useFleetFailureStore.setState({
      failedIds: new Set(["t1", "t2"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    await run(registry, "fleet.retryFailures");
    expect(useFleetArmingStore.getState().armedIds.has("t1")).toBe(false);
    expect(useFleetArmingStore.getState().armedIds.has("t2")).toBe(true);
    const s = useFleetFailureStore.getState();
    // t1 dismissed (permanent), t2 retained (still transiently failing).
    expect(Array.from(s.failedIds)).toEqual(["t2"]);
  });

  it("guards against double-dispatch (re-entrant retry while in flight)", async () => {
    type BroadcastResult = {
      perTarget: [];
      failedIds: string[];
      transientlyFailedIds: string[];
      permanentlyFailedIds: string[];
    };
    let resolveBroadcast: ((value: BroadcastResult) => void) | null = null;
    (runManagedFleetBroadcast as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<BroadcastResult>((resolve) => {
          resolveBroadcast = resolve;
        })
    );
    useFleetFailureStore.setState({
      failedIds: new Set(["t1"]),
      payload: "ls\r",
    });
    const registry = await buildRegistry();
    const first = run(registry, "fleet.retryFailures");
    // Second call happens while the first is awaiting the broadcast.
    await vi.waitFor(() => expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1));
    await run(registry, "fleet.retryFailures");
    expect(runManagedFleetBroadcast).toHaveBeenCalledTimes(1);
    (resolveBroadcast as ((value: BroadcastResult) => void) | null)?.({
      perTarget: [],
      failedIds: [],
      transientlyFailedIds: [],
      permanentlyFailedIds: [],
    });
    await first;
  });
});

describe("fleet.getRunStatus", () => {
  beforeEach(() => {
    resetStores();
    useFleetRunStore.getState()._reset();
    vi.clearAllMocks();
  });

  async function dispatchGetRunStatus(): Promise<unknown> {
    const registry = await buildRegistry();
    const factory = registry.get("fleet.getRunStatus");
    if (!factory) throw new Error("fleet.getRunStatus not registered");
    const def = factory();
    const result = await def.run(undefined as never, {} as never);
    // Round-trip through the declared result schema so the advertised MCP
    // outputSchema is proven against what run() actually returns.
    return def.resultSchema ? def.resultSchema.parse(result) : result;
  }

  it("registers as a safe read-only query with a structured output schema", async () => {
    const registry = await buildRegistry();
    const def = registry.get("fleet.getRunStatus")!();
    expect(def.kind).toBe("query");
    expect(def.danger).toBe("safe");
    expect(def.mcpOutputSchema).toBe(true);
    expect(def.resultSchema).toBeDefined();
    expect(def.mcpAnnotations?.readOnlyHint).toBe(true);
    expect(def.mcpAnnotations?.destructiveHint).toBe(false);
  });

  it("returns { run: null } with the armed count when no run is tracked", async () => {
    seedPanels([makeAgent("a"), makeAgent("b")]);
    useFleetArmingStore.getState().armIds(["a", "b"]);
    const result = (await dispatchGetRunStatus()) as { run: null; armedCount: number };
    expect(result.run).toBeNull();
    expect(result.armedCount).toBe(2);
  });

  it("maps the supervised run with counts, per-target outcomes, and live lastCheckResult", async () => {
    const check = {
      command: "npm test",
      passed: false,
      ranAt: 123,
      failureSummary: "2 failed",
      truncated: false,
    };
    seedPanels([
      makeAgent("a", { agentState: "working", lastCheckResult: check }),
      makeAgent("b", { agentState: "working" }),
    ]);
    const runId = useFleetRunStore.getState().beginRun(["a", "b"], { draft: "run tests" });
    useFleetRunStore.getState().applySubmissionResult(runId, {
      total: 2,
      successCount: 1,
      failureCount: 1,
      perTarget: [
        { terminalId: "a", status: "fulfilled" },
        { terminalId: "b", status: "rejected", reason: "EPIPE", kind: "permanent" },
      ],
      failedIds: ["b"],
      permanentlyFailedIds: ["b"],
      transientlyFailedIds: [],
      cancelled: false,
      skippedCount: 0,
    });

    const result = (await dispatchGetRunStatus()) as {
      run: {
        runId: string;
        status: string;
        counts: Record<string, number>;
        targets: Array<Record<string, unknown>>;
      } | null;
      armedCount: number;
    };
    expect(result.run).not.toBeNull();
    expect(result.run!.runId).toBe(runId);
    expect(result.run!.status).toBe("watching");
    expect(result.run!.counts).toMatchObject({ total: 2, sent: 1, sendFailed: 1, working: 1 });
    const [a, b] = result.run!.targets;
    expect(a).toMatchObject({
      terminalId: "a",
      submission: "sent",
      agentState: "working",
      settled: false,
      lastCheckResult: check,
    });
    expect(b).toMatchObject({
      terminalId: "b",
      submission: "failed",
      failureKind: "permanent",
      failureReason: "EPIPE",
      settled: true,
    });
  });
});
