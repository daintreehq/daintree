import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHandbackInstruction } from "@shared/utils/handback";
import { unknownAgentIdMessage } from "@shared/utils/agentLaunchValidation";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import { isRegisteredAgent } from "@/config/agents";
import { z } from "zod";
import type { ActionCallbacks, ActionRegistry, AnyActionDefinition } from "../../actionTypes";
import type { ActionContext, ActionId } from "@shared/types/actions";
import { UnactionableTargetError } from "../../unactionableTarget";

const panelStoreMock = vi.hoisted(() => ({
  getState: vi.fn(),
}));

const currentViewStoreMock = vi.hoisted(() => ({
  getCurrentViewStore: vi.fn(),
}));

const worktreeSelectionMock = vi.hoisted(() => ({
  useWorktreeSelectionStore: {
    getState: vi.fn<() => { activeWorktreeId: string | null }>(() => ({
      activeWorktreeId: null,
    })),
  },
}));

const agentRegistryMock = vi.hoisted(() => ({
  AGENT_REGISTRY: {
    claude: { name: "Claude" },
    codex: { name: "Codex" },
  },
  getAgentDisplayTitle: vi.fn((id: string) => `Title:${id}`),
}));

const clientsMock = vi.hoisted(() => ({
  agentSettingsClient: {
    get: vi.fn(),
  },
  agentToolbarPinsClient: {
    get: vi.fn(),
  },
  cliAvailabilityClient: {
    get: vi.fn(),
  },
  agentCapabilitiesClient: {
    getRegistry: vi.fn(),
    getResolvedModelList: vi.fn(),
  },
  userAgentRegistryClient: {
    get: vi.fn(),
  },
}));

const agentSettingsStoreMock = vi.hoisted(() => ({
  useAgentSettingsStore: { getState: vi.fn() },
}));

const agentToolbarPinsStoreMock = vi.hoisted(() => ({
  useAgentToolbarPinsStore: { getState: vi.fn() },
}));

const cliAvailabilityStoreMock = vi.hoisted(() => ({
  useCliAvailabilityStore: { getState: vi.fn() },
}));

// Return types are spelled out because `vi.fn` otherwise infers them from the
// default implementation, which narrows `hydratedProjectId` to `null` and makes
// every ownership case below a type error rather than a test.
const ccrPresetsStoreMock = vi.hoisted(() => ({
  useCcrPresetsStore: {
    getState: vi.fn<() => { ccrPresetsByAgent: Record<string, unknown[]>; isInitialized: boolean }>(
      () => ({ ccrPresetsByAgent: {}, isInitialized: true })
    ),
  },
}));

const projectPresetsStoreMock = vi.hoisted(() => ({
  useProjectPresetsStore: {
    getState: vi.fn<
      () => { presetsByAgent: Record<string, unknown[]>; hydratedProjectId: string | null }
    >(() => ({ presetsByAgent: {}, hydratedProjectId: null })),
  },
}));

vi.mock("@/store/panelStore", () => ({ usePanelStore: panelStoreMock }));
vi.mock("@/store/createWorktreeStore", () => currentViewStoreMock);
vi.mock("@/store/worktreeStore", () => worktreeSelectionMock);
vi.mock("@/store/agentSettingsStore", () => agentSettingsStoreMock);
vi.mock("@/store/agentToolbarPinsStore", () => agentToolbarPinsStoreMock);
vi.mock("@/store/cliAvailabilityStore", () => cliAvailabilityStoreMock);
vi.mock("@/store/ccrPresetsStore", () => ccrPresetsStoreMock);
vi.mock("@/store/projectPresetsStore", () => projectPresetsStoreMock);
// Partial rather than whole-module: a factory-built namespace throws on any
// export it did not declare, so replacing the module outright would break the
// moment production code reaches a second symbol in it. Spreading the real
// module also means the preset-identity merge under test here is the real one.
vi.mock("@/config/agents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/config/agents")>();
  return {
    ...actual,
    ...agentRegistryMock,
    isRegisteredAgent: vi.fn(actual.isRegisteredAgent),
  };
});
vi.mock("@/clients/userAgentRegistryClient", () => ({
  userAgentRegistryClient: clientsMock.userAgentRegistryClient,
}));
vi.mock("@/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/clients")>();
  return {
    ...actual,
    agentSettingsClient: clientsMock.agentSettingsClient,
    agentToolbarPinsClient: clientsMock.agentToolbarPinsClient,
    cliAvailabilityClient: clientsMock.cliAvailabilityClient,
    agentCapabilitiesClient: clientsMock.agentCapabilitiesClient,
  };
});

import { registerAgentActions } from "../agentActions";
// The run bodies load on first dispatch (#14268). Evaluate them here, as they
// always were, rather than under the window stub a test swaps in before run().
import "../agentActions.impl";
import { BUILT_IN_AGENT_IDS } from "@shared/config/agentIds";

/**
 * The identity the launcher resolves before spawning and now returns alongside
 * the terminal (#11547). Shared by the callback fixture and the expectations so
 * a field added to one side can't silently drift from the other.
 */
const LAUNCH_IDENTITY = {
  worktreeId: "wt-1",
  worktreePath: "/repo/wt-1",
  branch: "feature/x",
  cwd: "/repo/wt-1",
  cwdOutsideWorktree: false,
};

function makeCallbacks() {
  return {
    onLaunchAgent: vi
      .fn()
      .mockResolvedValue({ terminalId: "term-1", location: "grid", ...LAUNCH_IDENTITY }),
    onOpenQuickSwitcher: vi.fn(),
  } as unknown as ActionCallbacks & {
    onLaunchAgent: ReturnType<typeof vi.fn>;
    onOpenQuickSwitcher: ReturnType<typeof vi.fn>;
  };
}

/** The full public `agent.launch` result for a launch that started an agent. */
function launchedResult(overrides: Record<string, unknown> = {}) {
  return {
    launched: true,
    terminalId: "term-1",
    location: "grid",
    spawnStatus: null,
    ...LAUNCH_IDENTITY,
    panelLimit: null,
    reply: null,
    ...overrides,
  };
}

function setupActions(callbacks: ActionCallbacks) {
  const actions: ActionRegistry = new Map();
  registerAgentActions(actions, callbacks);
  return actions;
}

function getDefinition(actions: ActionRegistry, id: string): AnyActionDefinition {
  const factory = actions.get(id);
  if (!factory) throw new Error(`missing ${id}`);
  return factory() as AnyActionDefinition;
}

function callAction(
  actions: ActionRegistry,
  id: string,
  args?: unknown,
  ctx: Partial<ActionContext> = {}
): Promise<unknown> {
  return getDefinition(actions, id).run(args, ctx as never);
}

/**
 * Parse a result through the action's own declared schema, as dispatch does
 * (it returns the parse, stripping undeclared keys), so the round-trip has to
 * be asserted or `run()` silently drifts from what MCP advertises as the
 * tool's outputSchema.
 */
function parseAgainstSchema(actions: ActionRegistry, id: string, result: unknown) {
  const schema = getDefinition(actions, id).resultSchema;
  if (!schema) throw new Error(`${id} has no resultSchema`);
  return schema.safeParse(result);
}

function setPanelState(
  overrides: {
    focusNextWaiting?: ReturnType<typeof vi.fn>;
    focusNextWorking?: ReturnType<typeof vi.fn>;
    focusNextAgent?: ReturnType<typeof vi.fn>;
    focusPreviousAgent?: ReturnType<typeof vi.fn>;
    focusNextBlockedDock?: ReturnType<typeof vi.fn>;
    isInTrash?: boolean;
    getPanelGroup?: ReturnType<typeof vi.fn>;
  } = {}
) {
  const state = {
    focusNextWaiting: overrides.focusNextWaiting ?? vi.fn(),
    focusNextWorking: overrides.focusNextWorking ?? vi.fn(),
    focusNextAgent: overrides.focusNextAgent ?? vi.fn(),
    focusPreviousAgent: overrides.focusPreviousAgent ?? vi.fn(),
    focusNextBlockedDock: overrides.focusNextBlockedDock ?? vi.fn(),
    isInTrash: overrides.isInTrash ?? false,
    getPanelGroup: overrides.getPanelGroup ?? vi.fn(),
  };
  panelStoreMock.getState.mockReturnValue(state);
  return state;
}

function setWorktreeMap(entries: Array<[string, { worktreeId?: string }]>) {
  currentViewStoreMock.getCurrentViewStore.mockReturnValue({
    getState: () => ({ worktrees: new Map(entries) }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setPanelState();
  setWorktreeMap([]);
});

describe("agentActions adversarial", () => {
  it("agent.launch remaps 'model' arg to 'modelId' in the callback", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", {
      agentId: "claude",
      location: "grid",
      cwd: "/repo",
      worktreeId: "wt-1",
      prompt: "hello",
      interactive: true,
      model: "gpt-5",
    });

    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith("claude", {
      location: "grid",
      cwd: "/repo",
      worktreeId: "wt-1",
      prompt: "hello",
      interactive: true,
      modelId: "gpt-5",
      onDecline: expect.any(Function),
    });
    expect(result).toEqual(launchedResult());
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  // A person's launch follows a redirect out of a deleted worktree; an agent's
  // or a plugin's never moves the view (#18436).
  it.each([
    ["agent.launch", { agentId: "claude" }],
    ["agent.terminal", undefined],
    ["agent.browser", undefined],
    ["agent.claude", undefined],
  ])("%s follows a redirect only for a person's dispatch", async (id, args) => {
    for (const [source, follows] of [
      ["user", true],
      ["keybinding", true],
      ["agent", false],
      ["plugin", false],
      [undefined, false],
    ] as const) {
      const callbacks = makeCallbacks();
      await callAction(setupActions(callbacks), id, args, { dispatchSource: source });
      const options = vi.mocked(callbacks.onLaunchAgent).mock.calls[0]![1] as {
        followRedirect?: boolean;
      };
      expect(options.followRedirect === true, `${id} from ${String(source)}`).toBe(follows);
    }
  });

  // Only the host's dispatch options make a launch a scheduled run's (#15977):
  // neither an argument an MCP or plugin caller writes nor a forged source can.
  it("agent.launch hands the launcher the host's scheduled run and no argument's", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const run = { scheduleId: "schedule-1", runId: "run-1" };

    await callAction(actions, "agent.launch", { agentId: "claude" }, { scheduledRun: run });
    await callAction(actions, "agent.launch", {
      agentId: "claude",
      scheduledRun: { scheduleId: "schedule-2", runId: "run-2" },
    });

    expect(callbacks.onLaunchAgent.mock.calls.map(([, options]) => options.scheduledRun)).toEqual([
      run,
      undefined,
    ]);
  });

  // Only a plugin dispatch's host-stamped context carries a preset approval to
  // the launcher, which holds the launch to it (#16324).
  it("agent.launch hands the launcher a plugin dispatch's preset approval and no other", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const approval = {
      agentId: "claude",
      presetId: "zai",
      source: "custom" as const,
      content: "[1]",
      fallbacks: [],
    };

    await callAction(
      actions,
      "agent.launch",
      { agentId: "claude", presetId: "zai" },
      {
        dispatchSource: "plugin",
        callerPluginId: "beads",
        hostApprovedPluginPresetLaunch: approval,
      }
    );
    await callAction(
      actions,
      "agent.launch",
      { agentId: "claude", presetId: "zai" },
      { dispatchSource: "agent", hostApprovedPluginPresetLaunch: approval }
    );

    expect(
      callbacks.onLaunchAgent.mock.calls.map(([, options]) => options.approvedPluginPreset)
    ).toEqual([approval, undefined]);
  });

  it("agent.launch refuses a schedule source in its arguments", () => {
    const schema = getDefinition(setupActions(makeCallbacks()), "agent.launch").argsSchema;
    if (!schema) throw new Error("agent.launch has no argsSchema");

    expect(schema.safeParse({ agentId: "claude", spawnedBy: "schedule" }).success).toBe(false);
    expect(schema.safeParse({ agentId: "claude", spawnedBy: "mcp" }).success).toBe(true);
  });

  // A requested id is a request for a new panel; one this view already holds
  // would have the launcher overwrite a live panel's record (#12407).
  it("agent.launch refuses a requested id an existing panel already uses", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    panelStoreMock.getState.mockReturnValue({ panelsById: { "user-shell": { id: "user-shell" } } });

    await expect(
      callAction(actions, "agent.launch", { agentId: "claude", requestedId: "user-shell" })
    ).rejects.toThrow(/already exists/);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();

    await callAction(actions, "agent.launch", { agentId: "claude", requestedId: "fresh-id" });
    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ requestedId: "fresh-id" })
    );
  });

  it.each(["browser", "dev-preview"])(
    "agent.launch hands a %s launch the caller's panel options, refusing a used id (#17221)",
    async (agentId) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);
      panelStoreMock.getState.mockReturnValue({ panelsById: { taken: { id: "taken" } } });

      await expect(
        callAction(actions, "agent.launch", { agentId, requestedId: "taken" })
      ).rejects.toThrow(/already exists/);
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();

      await callAction(
        actions,
        "agent.launch",
        {
          agentId,
          requestedId: "fresh-id",
          name: "Staging",
          focusPolicy: "preserve",
          excludeFromPersistence: true,
          removeOnExit: true,
        },
        { dispatchSource: "plugin", callerPluginId: "acme.orchestrator" }
      );
      expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
        agentId,
        expect.objectContaining({
          requestedId: "fresh-id",
          name: "Staging",
          focusPolicy: "preserve",
          excludeFromPersistence: true,
          removeOnExit: true,
          launchedByPluginId: "acme.orchestrator",
        })
      );
    }
  );

  // #12431: one agent-neutral field, mapped per CLI by the registry.
  it("agent.launch maps systemPrompt onto the agent's own append arguments", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", {
      agentId: "claude",
      prompt: "first turn",
      systemPrompt: "Infer the best option\nfrom context.",
      agentLaunchFlags: ["--verbose"],
    });
    expect(callbacks.onLaunchAgent).toHaveBeenLastCalledWith(
      "claude",
      expect.objectContaining({
        prompt: "first turn",
        systemPromptArgs: ["--append-system-prompt", "Infer the best option from context."],
        agentLaunchFlags: ["--verbose"],
      })
    );

    await callAction(actions, "agent.launch", { agentId: "codex", systemPrompt: "Be terse" });
    expect(callbacks.onLaunchAgent).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({
        systemPromptArgs: ["-c", 'developer_instructions="Be terse"'],
      })
    );
  });

  // #12488: the instruction rides the prompt and the code rides the spawn.
  it("agent.launch appends the handback instruction to the prompt and hands the code to the launcher", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", {
      agentId: "claude",
      prompt: "Fix the flaky test",
      handback: true,
    });

    const options: unknown = callbacks.onLaunchAgent.mock.calls[0]?.[1];
    const code: unknown =
      typeof options === "object" && options !== null
        ? Reflect.get(options, "handbackCode")
        : undefined;
    expect(code).toEqual(expect.stringMatching(/^[a-z0-9]{6}$/));
    expect(options).toMatchObject({
      // Every handback request offers needs-you beside done (#16190).
      prompt: `Fix the flaky test\n\n${buildHandbackInstruction(String(code), "run")}`,
      // The pane records what the caller wrote, never the instruction (#14592).
      promptAsWritten: "Fix the flaky test",
    });
    // The public result is unchanged: the caller never sees the code.
    expect(result).toEqual(launchedResult());
  });

  it("agent.launch refuses handback without a prompt, before launching", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await expect(
      callAction(actions, "agent.launch", { agentId: "claude", handback: true })
    ).rejects.toThrow(/needs a non-empty `prompt`/);
    await expect(
      callAction(actions, "agent.launch", { agentId: "claude", prompt: "  \n", handback: true })
    ).rejects.toThrow(/needs a non-empty `prompt`/);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.launch refuses handback for a launch that starts no agent", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    for (const agentId of ["terminal", "browser", "dev-preview", "not-an-agent"]) {
      await expect(
        callAction(actions, "agent.launch", { agentId, prompt: "do it", handback: true })
      ).rejects.toBeInstanceOf(UnactionableTargetError);
    }
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.launch names a misspelt agent id as unknown when handback or notify rides with it", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    for (const flags of [{ handback: true }, { notify: true }]) {
      await expect(
        callAction(actions, "agent.launch", { agentId: "anti-gravity", prompt: "do it", ...flags })
      ).rejects.toThrow(/Unknown agent ID 'anti-gravity'\. Call agent\.listAvailable/);
    }
    await expect(
      callAction(actions, "agent.launch", { agentId: "terminal", prompt: "do it", handback: true })
    ).rejects.toThrow(/not a registered agent/);
    await expect(
      callAction(actions, "agent.launch", {
        agentId: "anti\u202e\u2060\u061cgravity",
        prompt: "do it",
        handback: true,
      })
    ).rejects.toThrow("Unknown agent ID 'antigravity'.");
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.launch refuses handback for a panel id even when a registry entry shares it", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const actual = await vi.importActual<typeof import("@/config/agents")>("@/config/agents");
    vi.mocked(isRegisteredAgent).mockImplementation(() => true);

    try {
      await expect(
        callAction(actions, "agent.launch", { agentId: "browser", prompt: "do it", handback: true })
      ).rejects.toBeInstanceOf(UnactionableTargetError);
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isRegisteredAgent).mockImplementation(actual.isRegisteredAgent);
    }
  });

  it("agent.launch refuses notify for a launch that starts no agent", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    for (const agentId of ["terminal", "browser", "dev-preview", "not-an-agent"]) {
      await expect(
        callAction(actions, "agent.launch", { agentId, prompt: "do it", notify: true })
      ).rejects.toBeInstanceOf(UnactionableTargetError);
    }
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.launch launches an agent asked to notify exactly as it would otherwise", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "claude", prompt: "hi", notify: true });

    const options: unknown = callbacks.onLaunchAgent.mock.calls[0]?.[1];
    expect(options).toMatchObject({ prompt: "hi" });
    expect(options).not.toHaveProperty("notify");
  });

  it("agent.launch leaves the prompt alone when handback is not asked for", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "claude", prompt: "hi", handback: false });

    const options: unknown = callbacks.onLaunchAgent.mock.calls[0]?.[1];
    expect(options).toMatchObject({ prompt: "hi" });
    expect(options).not.toHaveProperty("handbackCode");
  });

  it("agent.launch treats a blank systemPrompt as absent, for any agent", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "gemini", systemPrompt: "  \n " });
    const options = callbacks.onLaunchAgent.mock.calls[0]?.[1];
    expect(options?.systemPromptArgs).toBeUndefined();
  });

  it("agent.launch refuses systemPrompt for an agent that cannot append one, before launching", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    const launch = callAction(actions, "agent.launch", {
      agentId: "gemini",
      systemPrompt: "Do not ask multiple-choice questions.",
    });
    await expect(launch).rejects.toBeInstanceOf(UnactionableTargetError);
    await expect(launch).rejects.toThrow(/Gemini has no launch option that appends/);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it.each([
    ["an interactive launch", { model: "devstral-small", prompt: "Fix the bug" }],
    ["a headless launch with no prompt", { model: "devstral-small", interactive: false }],
    ["a model in its verbatim flags", { agentLaunchFlags: ["--model=devstral-small"] }],
    ["a two-word model flag", { agentLaunchFlags: ["--model", "devstral-small"] }],
  ])(
    "agent.launch refuses a Vibe model on %s, which Vibe ignores or rejects (#15569)",
    async (_label, args) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      const launch = callAction(actions, "agent.launch", { agentId: "mistral", ...args });
      await expect(launch).rejects.toBeInstanceOf(UnactionableTargetError);
      await expect(launch).rejects.toThrow(
        /Mistral Vibe applies a model only to a new headless run/
      );
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    }
  );

  describe("a plugin agent whose prompt form ends options with -- (#18469)", () => {
    beforeEach(() =>
      registerPluginAgents("acme.agents", [
        {
          id: "hermes",
          name: "Hermes",
          command: "hermes",
          color: "#3366ff",
          iconId: "claude",
          initialPromptForm: {
            interactive: { args: ["--query", "{prompt}"] },
            headless: { args: ["--print", "--", "{prompt}"] },
          },
        },
      ])
    );
    afterEach(() => clearPluginAgentRegistryForTests());

    const FLAGS = ["--thinking", "high", "--no-tools"];

    it("agent.launch refuses a headless prompt with caller flags, before launching", async () => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      const launch = callAction(actions, "agent.launch", {
        agentId: "hermes",
        prompt: "READY",
        interactive: false,
        agentLaunchFlags: FLAGS,
      });
      await expect(launch).rejects.toBeInstanceOf(UnactionableTargetError);
      await expect(launch).rejects.toThrow(
        /headless prompt form holds "--".*terminal\.sendCommand/
      );
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    });

    it.each([
      ["an interactive prompt, whose form has no --", { prompt: "READY" }],
      ["no prompt", { interactive: false }],
    ])("agent.launch passes the flags through with %s", async (_label, args) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      await callAction(actions, "agent.launch", {
        agentId: "hermes",
        agentLaunchFlags: FLAGS,
        ...args,
      });
      expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
        "hermes",
        expect.objectContaining({ agentLaunchFlags: FLAGS })
      );
    });
  });

  describe("a plugin agent that declines a mode's first prompt (#18536)", () => {
    beforeEach(() =>
      registerPluginAgents("acme.oneway", [
        {
          id: "oneway",
          name: "One Way",
          command: "oneway",
          color: "#3366ff",
          iconId: "claude",
          initialPromptForm: {
            interactive: { supported: false },
            headless: { args: ["--print", "{prompt}"] },
          },
        },
      ])
    );
    afterEach(() => clearPluginAgentRegistryForTests());

    it.each([
      ["the mode unset", {}],
      ["interactive: true", { interactive: true }],
    ])(
      "agent.launch refuses an interactive prompt with %s and no flags, before launching",
      async (_label, mode) => {
        const callbacks = makeCallbacks();
        const actions = setupActions(callbacks);

        const launch = callAction(actions, "agent.launch", {
          agentId: "oneway",
          prompt: "Fix it",
          ...mode,
        });
        await expect(launch).rejects.toBeInstanceOf(UnactionableTargetError);
        await expect(launch).rejects.toThrow(/'oneway'.*interactive mode.*interactive: false/);
        expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
      }
    );

    it.each([
      ["a headless prompt", { prompt: "Fix it", interactive: false }],
      ["an interactive launch with a blank prompt", { prompt: "  ", interactive: true }],
    ])("agent.launch launches %s", async (_label, args) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      await callAction(actions, "agent.launch", { agentId: "oneway", ...args });
      expect(callbacks.onLaunchAgent).toHaveBeenCalledWith("oneway", expect.objectContaining(args));
    });
  });

  describe("a plugin agent whose assigning args reopen its session (#18512)", () => {
    beforeEach(() =>
      registerPluginAgents("acme.pi", [
        {
          id: "pi",
          name: "Pi",
          command: "pi",
          color: "#3366ff",
          iconId: "claude",
          resume: {
            kind: "session-id",
            args: ["--session-id", "{sessionId}"],
            assignSessionIdArgs: ["--session-id", "{sessionId}"],
            resumeLatestArgs: ["--continue"],
          },
        },
      ])
    );
    afterEach(() => clearPluginAgentRegistryForTests());

    it("agent.launch refuses its resume-latest flag beside the assigned id, before launching", async () => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      const launch = callAction(actions, "agent.launch", {
        agentId: "pi",
        prompt: "Carry on with the task",
        agentLaunchFlags: ["--continue"],
      });
      await expect(launch).rejects.toBeInstanceOf(UnactionableTargetError);
      await expect(launch).rejects.toThrow(/Pi to continue its latest conversation \(--continue\)/);
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    });

    it("agent.launch passes other flags through, whatever the prompt says", async () => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      await callAction(actions, "agent.launch", {
        agentId: "pi",
        prompt: "--continue where the last run stopped",
        agentLaunchFlags: ["--no-banner"],
      });
      expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
        "pi",
        expect.objectContaining({ agentLaunchFlags: ["--no-banner"] })
      );
    });
  });

  it("agent.launch passes a Vibe model through for a headless run with a prompt", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", {
      agentId: "mistral",
      model: "devstral-small",
      prompt: "Fix the bug",
      interactive: false,
    });
    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "mistral",
      expect.objectContaining({
        modelId: "devstral-small",
        interactive: false,
        prompt: "Fix the bug",
      })
    );
  });

  it("agent.launch refuses a systemPrompt that starts with a dash", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await expect(
      callAction(actions, "agent.launch", { agentId: "claude", systemPrompt: "--yolo" })
    ).rejects.toBeInstanceOf(UnactionableTargetError);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.launch refuses systemPrompt alongside the same instruction in agentLaunchFlags", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await expect(
      callAction(actions, "agent.launch", {
        agentId: "codex",
        systemPrompt: "Be terse",
        agentLaunchFlags: ["-c", "developer_instructions=Be verbose"],
      })
    ).rejects.toThrow(/not both/);
    // Other spellings the CLIs accept set the same instruction.
    await expect(
      callAction(actions, "agent.launch", {
        agentId: "codex",
        systemPrompt: "Be terse",
        agentLaunchFlags: ["--config", "developer_instructions=Be verbose"],
      })
    ).rejects.toBeInstanceOf(UnactionableTargetError);
    await expect(
      callAction(actions, "agent.launch", {
        agentId: "claude",
        systemPrompt: "Be terse",
        agentLaunchFlags: ["--append-system-prompt=Be verbose"],
      })
    ).rejects.toBeInstanceOf(UnactionableTargetError);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();

    // Unrelated overrides through the same flag are fine.
    await callAction(actions, "agent.launch", {
      agentId: "codex",
      systemPrompt: "Be terse",
      agentLaunchFlags: ["-c", "model_reasoning_effort=high"],
    });
    expect(callbacks.onLaunchAgent).toHaveBeenCalledTimes(1);
  });

  it("agent.launch advertises systemPrompt as an optional, length-bounded string", () => {
    const actions = setupActions(makeCallbacks());
    const schema = getDefinition(actions, "agent.launch").argsSchema;
    if (!schema) throw new Error("agent.launch has no argsSchema");
    const json = z
      .object({
        properties: z.record(
          z.string(),
          z.object({
            type: z.union([z.string(), z.array(z.string())]).optional(),
            maxLength: z.number().optional(),
            description: z.string().optional(),
          })
        ),
        required: z.array(z.string()),
      })
      .parse(z.toJSONSchema(schema, { io: "input" }));
    expect(json.properties.systemPrompt).toMatchObject({ type: "string", maxLength: 2000 });
    expect(json.properties.systemPrompt?.description).toMatch(/Claude and Codex only/);
    expect(json.required).toContain("agentId");
    expect(json.required).not.toContain("systemPrompt");
    expect(schema.safeParse({ agentId: "claude", systemPrompt: "x".repeat(2001) }).success).toBe(
      false
    );
  });

  it("agent.launch returns the identity the launcher resolved (#11547)", async () => {
    const callbacks = makeCallbacks();
    callbacks.onLaunchAgent.mockResolvedValueOnce({
      terminalId: "term-9",
      location: "dock",
      worktreeId: "wt-42",
      worktreePath: "/repo/wt-42",
      branch: "feature/parallel",
      cwd: "/repo/wt-42/packages/app",
      cwdOutsideWorktree: false,
    });
    const actions = setupActions(callbacks);

    // The point of the widening: a caller firing several launches at once maps
    // a terminal back to its worktree without re-resolving the target itself.
    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    expect(result).toEqual({
      launched: true,
      terminalId: "term-9",
      location: "dock",
      spawnStatus: null,
      worktreeId: "wt-42",
      worktreePath: "/repo/wt-42",
      branch: "feature/parallel",
      cwd: "/repo/wt-42/packages/app",
      cwdOutsideWorktree: false,
      panelLimit: null,
      reply: null,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("agent.launch has no host agent limit status or field (#14810)", async () => {
    const actions = setupActions(makeCallbacks());
    const result = launchedResult();

    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
    expect(
      parseAgainstSchema(actions, "agent.launch", { ...result, spawnStatus: "host-agent-limit" })
        .success
    ).toBe(false);
    const parsed = parseAgainstSchema(actions, "agent.launch", {
      ...result,
      hostAgentLimit: { host: "Studio", count: 12, limit: 10 },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(result);
  });

  it("agent.launch reports a cwd outside the worktree it filed under (#13130)", async () => {
    const callbacks = makeCallbacks();
    // cwd is not a worktree selector: a launch into another repo still files
    // under the active worktree, and the result has to say the two disagree.
    callbacks.onLaunchAgent.mockResolvedValueOnce({
      terminalId: "term-4",
      location: "grid",
      worktreeId: "wt-trackb",
      worktreePath: "/work/bundle-trackb",
      branch: "feature/trackb",
      cwd: "/work/other-repo",
      cwdOutsideWorktree: true,
    });
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", {
      agentId: "claude",
      cwd: "/work/other-repo",
    });

    expect(result).toMatchObject({
      launched: true,
      worktreeId: "wt-trackb",
      cwd: "/work/other-repo",
      cwdOutsideWorktree: true,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("agent.launch reports a launch outside a worktree with null identity fields", async () => {
    const callbacks = makeCallbacks();
    callbacks.onLaunchAgent.mockResolvedValueOnce({
      terminalId: "term-3",
      location: "grid",
      worktreeId: null,
      worktreePath: null,
      branch: null,
      cwd: "/home/user/scratch",
      cwdOutsideWorktree: null,
    });
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    // cwd is still real — it is where the PTY actually started, which is the
    // only locator a scratch/project-root launch has.
    expect(result).toMatchObject({
      launched: true,
      worktreeId: null,
      worktreePath: null,
      branch: null,
      cwd: "/home/user/scratch",
      cwdOutsideWorktree: null,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("agent.launch preserves the atomic missing-CLI diagnostic discriminant", async () => {
    const callbacks = makeCallbacks();
    callbacks.onLaunchAgent.mockResolvedValueOnce({
      terminalId: "diagnostic-panel",
      location: "grid",
      spawnStatus: "missing-cli",
      ...LAUNCH_IDENTITY,
      reply: null,
    });
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    // A diagnostic panel is a real panel but no agent started, so `launched` is
    // false while terminalId still points at something the caller can open.
    expect(result).toEqual({
      launched: false,
      terminalId: "diagnostic-panel",
      location: "grid",
      spawnStatus: "missing-cli",
      ...LAUNCH_IDENTITY,
      panelLimit: null,
      reply: null,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("agent.launch reports a declined launch as launched:false, not null (#11547)", async () => {
    const callbacks = makeCallbacks();
    // A launcher that declines without naming why is still a failure to start.
    callbacks.onLaunchAgent.mockResolvedValueOnce(null);
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    // A bare null read to an MCP client as a success with no terminal, and left
    // the declared object output schema unsatisfiable.
    expect(result).toEqual({
      launched: false,
      terminalId: null,
      location: null,
      spawnStatus: "spawn-failed",
      worktreeId: null,
      worktreePath: null,
      branch: null,
      cwd: null,
      cwdOutsideWorktree: null,
      panelLimit: null,
      reply: null,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("agent.launch names a hard-limit refusal and the limits it was judged on (#13382)", async () => {
    const callbacks = makeCallbacks();
    const panelLimit = {
      count: 32,
      softWarningLimit: 12,
      confirmationLimit: 20,
      hardLimit: 32,
      tier: "hard" as const,
    };
    callbacks.onLaunchAgent.mockImplementationOnce(
      async (_agentId: string, options?: { onDecline?: (d: unknown) => void }) => {
        options?.onDecline?.({ reason: "panel-limit", panelLimit });
        return null;
      }
    );
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    expect(result).toMatchObject({
      launched: false,
      terminalId: null,
      spawnStatus: "panel-limit",
      panelLimit,
    });
    // Dispatch returns the schema's parse, which strips undeclared keys: the
    // snapshot has to survive it, not just validate.
    const parsed = parseAgainstSchema(actions, "agent.launch", result);
    expect(parsed.success && parsed.data).toEqual(result);
  });

  it("agent.launch tells a re-entrant launch of the same agent apart from a failure (#13382)", async () => {
    const callbacks = makeCallbacks();
    callbacks.onLaunchAgent.mockImplementationOnce(
      async (_agentId: string, options?: { onDecline?: (d: unknown) => void }) => {
        options?.onDecline?.({ reason: "already-launching", panelLimit: null });
        return null;
      }
    );
    const actions = setupActions(callbacks);

    const result = await callAction(actions, "agent.launch", { agentId: "claude" });

    expect(result).toMatchObject({
      launched: false,
      spawnStatus: "already-launching",
      panelLimit: null,
    });
    expect(parseAgainstSchema(actions, "agent.launch", result).success).toBe(true);
  });

  it("each generated agent.<id> launches its own agent id (no closure capture bug)", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.claude");
    await callAction(actions, "agent.codex");
    await callAction(actions, "agent.terminal");
    await callAction(actions, "agent.browser");

    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(1, "claude", {
      location: undefined,
      spawnedBy: undefined,
    });
    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(2, "codex", {
      location: undefined,
      spawnedBy: undefined,
    });
    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(3, "terminal", {
      location: undefined,
      spawnedBy: undefined,
    });
    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(4, "browser", {
      location: undefined,
      spawnedBy: undefined,
    });
  });

  it.each(["auto", "preserve", "take", undefined] as const)(
    "agent.browser hands focus policy %s to the launcher, as agent.terminal does (#17221)",
    async (focusPolicy) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      await callAction(actions, "agent.terminal", { focusPolicy });
      await callAction(actions, "agent.browser", { focusPolicy });

      const [terminalCall, browserCall] = vi.mocked(callbacks.onLaunchAgent).mock.calls;
      expect(terminalCall?.[0]).toBe("terminal");
      expect(terminalCall?.[1]?.focusPolicy).toBe(focusPolicy);
      expect(browserCall?.[0]).toBe("browser");
      expect(browserCall?.[1]?.focusPolicy).toBe(focusPolicy);
    }
  );

  it("shortcut launch actions accept omitted args through ActionService dispatch", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);

    for (const [, factory] of registry) {
      service.register(factory());
    }

    const terminal = await service.dispatch("agent.terminal", undefined, { source: "keybinding" });
    const browser = await service.dispatch("agent.browser", undefined, { source: "keybinding" });

    expect(terminal.ok).toBe(true);
    expect(browser.ok).toBe(true);
    // A keybinding is a person's launch, so it follows a redirect (#18436).
    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(1, "terminal", {
      location: undefined,
      spawnedBy: undefined,
      followRedirect: true,
    });
    expect(callbacks.onLaunchAgent).toHaveBeenNthCalledWith(2, "browser", {
      location: undefined,
      spawnedBy: undefined,
      followRedirect: true,
    });
  });

  it("agent.launch accepts 'name' through ActionService schema validation", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);
    for (const [, factory] of registry) service.register(factory());

    const result = await service.dispatch(
      "agent.launch",
      { agentId: "claude", name: "Claude: auth refactor" },
      { source: "agent" }
    );

    expect(result.ok).toBe(true);
    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ name: "Claude: auth refactor" })
    );
  });

  it("agent.launch rejects a 'name' longer than the 200-char cap", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);
    for (const [, factory] of registry) service.register(factory());

    const result = await service.dispatch(
      "agent.launch",
      { agentId: "claude", name: "x".repeat(201) },
      { source: "agent" }
    );

    expect(result.ok).toBe(false);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("agent.palette only opens the quick switcher and does not launch", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    await callAction(actions, "agent.palette");

    expect(callbacks.onOpenQuickSwitcher).toHaveBeenCalledTimes(1);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("focusNextWaiting passes isInTrash + the valid-worktree Set (both map key and nested worktreeId)", async () => {
    const focusNextWaiting = vi.fn();
    setPanelState({ focusNextWaiting, isInTrash: true });
    setWorktreeMap([
      ["key-a", { worktreeId: "alias-a" }],
      ["key-b", {}],
    ]);

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    await callAction(actions, "agent.focusNextWaiting");

    expect(focusNextWaiting).toHaveBeenCalledTimes(1);
    const [isInTrash, set] = focusNextWaiting.mock.calls[0]!;
    expect(isInTrash).toBe(true);
    expect(set instanceof Set).toBe(true);
    expect([...(set as Set<string>)].sort()).toEqual(["alias-a", "key-a", "key-b"]);
  });

  it("focusNextWorking and focusPreviousAgent both respect the same trash mode + id set", async () => {
    const focusNextWorking = vi.fn();
    const focusPreviousAgent = vi.fn();
    setPanelState({ focusNextWorking, focusPreviousAgent, isInTrash: false });
    setWorktreeMap([["k", { worktreeId: "k" }]]);

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.focusNextWorking");
    await callAction(actions, "agent.focusPreviousAgent");

    expect(focusNextWorking).toHaveBeenCalledWith(false, expect.any(Set));
    expect(focusPreviousAgent).toHaveBeenCalledWith(false, expect.any(Set));
  });

  it("dock.focusNextWaiting normalizes null activeWorktreeId to undefined for focusNextBlockedDock", async () => {
    const focusNextBlockedDock = vi.fn();
    const getPanelGroup = vi.fn();
    setPanelState({ focusNextBlockedDock, getPanelGroup });
    worktreeSelectionMock.useWorktreeSelectionStore.getState.mockReturnValue({
      activeWorktreeId: null,
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    await callAction(actions, "dock.focusNextWaiting");

    expect(focusNextBlockedDock).toHaveBeenCalledWith(undefined, getPanelGroup);
  });

  it("dock.focusNextWaiting forwards a real activeWorktreeId unchanged", async () => {
    const focusNextBlockedDock = vi.fn();
    const getPanelGroup = vi.fn();
    setPanelState({ focusNextBlockedDock, getPanelGroup });
    worktreeSelectionMock.useWorktreeSelectionStore.getState.mockReturnValue({
      activeWorktreeId: "wt-live",
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    await callAction(actions, "dock.focusNextWaiting");

    expect(focusNextBlockedDock).toHaveBeenCalledWith("wt-live", getPanelGroup);
  });

  it("agent.launch surfaces a worktree-not-found launcher error as ok:false through ActionService (#10812)", async () => {
    // Regression guard: a worktree-not-found launch must reach the MCP layer as a
    // dispatch failure (ok:false), NOT as a terminal-less success ({ok:true,result:null}).
    // The hook throws on an unknown worktreeId; ActionService converts the throw to
    // an EXECUTION_ERROR result, which sessionServer serializes with isError:true.
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    callbacks.onLaunchAgent.mockRejectedValueOnce(
      new Error("Worktree 'main' not found. Available worktree IDs: wt-1, wt-2")
    );
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);
    for (const [, factory] of registry) service.register(factory());

    const result = await service.dispatch(
      "agent.launch",
      { agentId: "claude", worktreeId: "main" },
      { source: "agent" }
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("EXECUTION_ERROR");
      expect(result.error.message).toContain("Worktree 'main' not found");
      expect(result.error.message).toContain("wt-1, wt-2");
    }
  });

  it("agent.getState returns matching panel data when launchAgentId matches", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-a", "term-b"],
      panelsById: {
        "term-a": {
          id: "term-a",
          launchAgentId: "claude",
          agentState: "working",
          lastStateChange: 1717000000000,
        },
        "term-b": {
          id: "term-b",
          launchAgentId: "codex",
          agentState: "idle",
          lastStateChange: 1717000005000,
        },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "codex" });

    expect(result).toEqual({
      agentId: "codex",
      state: "idle",
      waitingReason: null,
      lastTransitionAt: 1717000005000,
      exitCode: null,
      spawnedAt: null,
      terminalId: "term-b",
      found: true,
    });
  });

  it("agent.getState returns runtime-detected agent state without launch affinity", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-runtime"],
      panelsById: {
        "term-runtime": {
          id: "term-runtime",
          detectedAgentId: "claude",
          agentState: "working",
          lastStateChange: 1717000009000,
        },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "claude" });

    expect(result).toEqual({
      agentId: "claude",
      state: "working",
      waitingReason: null,
      lastTransitionAt: 1717000009000,
      exitCode: null,
      spawnedAt: null,
      terminalId: "term-runtime",
      found: true,
    });
  });

  it("agent.getState carries a working agent's update footer, leaving its state alone (#17905)", async () => {
    const updateInstalled = { observedAt: 1717000010000, namesRestart: true };
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-runtime"],
      panelsById: {
        "term-runtime": {
          id: "term-runtime",
          detectedAgentId: "claude",
          agentState: "working",
          lastStateChange: 1717000009000,
          updateInstalled,
        },
      },
    });

    const actions = setupActions(makeCallbacks());
    const result = await callAction(actions, "agent.getState", { agentId: "claude" });

    expect(result).toMatchObject({ state: "working", waitingReason: null, updateInstalled });
    // What a caller receives: the result as the registered schema parses it.
    const def = actions.get("agent.getState")!() as {
      resultSchema?: { parse: (v: unknown) => unknown };
    };
    expect(def.resultSchema?.parse(result)).toMatchObject({ updateInstalled });
  });

  it("agent.getState returns found:false with null fields when no panel matches", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-a"],
      panelsById: {
        "term-a": { id: "term-a", launchAgentId: "claude", agentState: "working" },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "gemini" });

    expect(result).toEqual({
      agentId: "gemini",
      state: null,
      waitingReason: null,
      lastTransitionAt: null,
      exitCode: null,
      spawnedAt: null,
      terminalId: null,
      found: false,
    });
  });

  it("agent.getState returns the first matching panel when multiple share an agentId", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-first", "term-second"],
      panelsById: {
        "term-first": {
          id: "term-first",
          launchAgentId: "claude",
          agentState: "waiting",
          lastStateChange: 100,
        },
        "term-second": {
          id: "term-second",
          launchAgentId: "claude",
          agentState: "working",
          lastStateChange: 200,
        },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "claude" });

    expect(result).toMatchObject({ terminalId: "term-first", state: "waiting" });
  });

  it("agent.getState tolerates panels missing agentState/lastStateChange", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-a"],
      panelsById: {
        "term-a": { id: "term-a", launchAgentId: "claude" },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "claude" });

    expect(result).toEqual({
      agentId: "claude",
      state: null,
      waitingReason: null,
      lastTransitionAt: null,
      exitCode: null,
      spawnedAt: null,
      terminalId: "term-a",
      found: true,
    });
  });

  it("agent.getState skips ephemeral panels even when their launchAgentId matches", async () => {
    panelStoreMock.getState.mockReturnValue({
      panelIds: ["term-ephemeral", "term-real"],
      panelsById: {
        "term-ephemeral": {
          id: "term-ephemeral",
          launchAgentId: "claude",
          agentState: "working",
          excludeFromPersistence: true,
        },
        "term-real": {
          id: "term-real",
          launchAgentId: "claude",
          agentState: "idle",
          lastStateChange: 999,
        },
      },
    });

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    const result = await callAction(actions, "agent.getState", { agentId: "claude" });

    expect(result).toMatchObject({ terminalId: "term-real", state: "idle", found: true });
  });

  it("agent.getState rejects empty agentId at the schema layer", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();
    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);
    for (const [, factory] of registry) {
      service.register(factory());
    }

    const result = await service.dispatch("agent.getState", { agentId: "" }, { source: "user" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("focusNextAgent builds the Set from both map keys and nested worktreeIds (aliases added)", async () => {
    const focusNextAgent = vi.fn();
    setPanelState({ focusNextAgent });
    setWorktreeMap([
      ["primary", { worktreeId: "backup" }],
      ["other", {}],
    ]);

    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);
    await callAction(actions, "agent.focusNextAgent");

    const [, set] = focusNextAgent.mock.calls[0]!;
    expect([...(set as Set<string>)].sort()).toEqual(["backup", "other", "primary"]);
  });
});

describe("agent.launch dispatch integration", () => {
  it("rejects an empty agentId with a VALIDATION_ERROR targeting agentId and never invokes the callback", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);

    for (const [, factory] of registry) {
      service.register(factory());
    }

    // An empty string is the genuinely-malformed case: the schema now accepts
    // arbitrary non-empty ids (plugin-contributed agents, #10560), but still
    // rejects empty/missing ids at the boundary.
    const result = await service.dispatch("agent.launch", { agentId: "" }, { source: "user" });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("VALIDATION_ERROR");
      expect(JSON.stringify(result.error.details)).toContain("agentId");
    }
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });

  it("accepts a non-built-in agentId through the schema and forwards it for downstream resolution (#10560)", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);

    for (const [, factory] of registry) {
      service.register(factory());
    }

    // Plugin agent ids are dynamic and unknown at schema-definition time, so the
    // schema must let them through; existence is resolved downstream in the
    // launcher, which rejects an id that resolves to no agent (#11498) rather
    // than degrading it to a plain terminal.
    const result = await service.dispatch(
      "agent.launch",
      { agentId: "acme-agent", worktreeId: "wt-1", location: "grid" },
      { source: "user" }
    );

    expect(result.ok).toBe(true);
    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "acme-agent",
      expect.objectContaining({ worktreeId: "wt-1", location: "grid" })
    );
  });

  it("accepts overlay location through the schema so Assistant launches don't silently fail (#9640)", async () => {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();

    const callbacks = makeCallbacks();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);

    for (const [, factory] of registry) {
      service.register(factory());
    }

    const result = await service.dispatch(
      "agent.launch",
      { agentId: "claude", cwd: "/help", location: "overlay", excludeFromPersistence: true },
      { source: "user" }
    );

    expect(result.ok).toBe(true);
    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ location: "overlay" })
    );
  });
});

describe("agent.launch into the background (#13661)", () => {
  async function dispatch(
    actionId: ActionId,
    args: Record<string, unknown>,
    callbacks = makeCallbacks()
  ) {
    const { ActionService } = await import("../../../ActionService");
    const service = new ActionService();
    const registry: ActionRegistry = new Map();
    registerAgentActions(registry, callbacks);
    for (const [, factory] of registry) {
      service.register(factory());
    }
    const result = await service.dispatch(actionId, args, { source: "user" });
    return { result, callbacks };
  }

  it("passes a background location through to the launcher and reports it back", async () => {
    const callbacks = makeCallbacks();
    vi.mocked(callbacks.onLaunchAgent).mockResolvedValue({
      terminalId: "term-bg",
      location: "background",
      ...LAUNCH_IDENTITY,
    });

    const { result } = await dispatch(
      "agent.launch",
      { agentId: "claude", location: "background" },
      callbacks
    );

    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ location: "background" })
    );
    expect(result).toMatchObject({
      ok: true,
      result: { launched: true, terminalId: "term-bg", location: "background" },
    });
  });

  it.each(["browser", "dev-preview"])(
    "refuses to park a %s panel, which the background list cannot show",
    async (agentId) => {
      const { result, callbacks } = await dispatch("agent.launch", {
        agentId,
        location: "background",
      });

      expect(result.ok).toBe(false);
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    }
  );

  it("keeps background off the per-agent shortcut actions", async () => {
    const { result, callbacks } = await dispatch("agent.claude", { location: "background" });

    expect(result.ok).toBe(false);
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });
});

describe("agent.listToolbar (#10838)", () => {
  type ToolbarRow = {
    id: string;
    displayName: string;
    pinned?: boolean;
    installed: boolean;
    visible: boolean;
  };

  // Drive the normalized renderer stores the toolbar itself reads from, with
  // `hasRealData: true` so the action takes the store path (not the client
  // fallback) — the steady-state case.
  // This machine's toolbar pins (#14702); null models pins not yet hydrated.
  function setStores(
    pins: Record<string, unknown> | null,
    availability: Record<string, string>,
    hasRealData = true,
    // Defaults to the steady state (a live probe has completed). Pass false to
    // model the cache-hydrated window, where `availability` is synthesized and
    // must not be certified.
    isInitialized = true
  ): void {
    agentToolbarPinsStoreMock.useAgentToolbarPinsStore.getState.mockReturnValue({
      pins: pins ?? {},
      revision: pins ? 0 : -1,
    });
    cliAvailabilityStoreMock.useCliAvailabilityStore.getState.mockReturnValue({
      availability,
      hasRealData,
      isInitialized,
    });
  }

  async function listToolbar(
    pins: Record<string, unknown>,
    availability: Record<string, string>
  ): Promise<ToolbarRow[]> {
    setStores(pins, availability);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agent.listToolbar")) as { agents: ToolbarRow[] };
    return result.agents;
  }

  function rowFor(rows: ToolbarRow[], id: string): ToolbarRow {
    const row = rows.find((r) => r.id === id);
    if (!row) throw new Error(`no row for ${id}`);
    return row;
  }

  it("returns one row per built-in agent, in registry order", async () => {
    const rows = await listToolbar({}, {});
    expect(rows.map((r) => r.id)).toEqual([...BUILT_IN_AGENT_IDS]);
  });

  it("explicit pin (pinned:true) wins over a missing binary — visible:true, installed:false", async () => {
    const rows = await listToolbar({ claude: true }, { claude: "missing" });
    const claude = rowFor(rows, "claude");
    expect(claude.pinned).toBe(true);
    expect(claude.installed).toBe(false);
    expect(claude.visible).toBe(true);
  });

  it("explicit unpin (pinned:false) wins over an installed binary — visible:false, installed:true", async () => {
    const rows = await listToolbar({ codex: false }, { codex: "ready" });
    const codex = rowFor(rows, "codex");
    expect(codex.pinned).toBe(false);
    expect(codex.installed).toBe(true);
    expect(codex.visible).toBe(false);
  });

  it("omits pinned and follows live availability when no setting is present", async () => {
    const rows = await listToolbar({}, { gemini: "ready", aider: "missing" });
    const gemini = rowFor(rows, "gemini");
    expect(gemini).not.toHaveProperty("pinned");
    expect(gemini.installed).toBe(true);
    expect(gemini.visible).toBe(true);

    const aider = rowFor(rows, "aider");
    expect(aider).not.toHaveProperty("pinned");
    expect(aider.installed).toBe(false);
    expect(aider.visible).toBe(false);
  });

  it.each([
    ["ready", true, true],
    ["installed", true, true],
    ["blocked", true, true],
    ["unauthenticated", true, true],
    ["missing", false, false],
  ] as const)(
    "with no pin, availability %s -> installed:%s visible:%s",
    async (state, installed, visible) => {
      const rows = await listToolbar({}, { gemini: state });
      const gemini = rowFor(rows, "gemini");
      expect(gemini.installed).toBe(installed);
      expect(gemini.visible).toBe(visible);
    }
  );

  it("treats undefined availability (no entry) as not installed / not visible", async () => {
    const rows = await listToolbar({}, {});
    const gemini = rowFor(rows, "gemini");
    expect(gemini.installed).toBe(false);
    expect(gemini.visible).toBe(false);
  });

  it("never reads agent settings — only the toolbar shape is returned", async () => {
    const rows = await listToolbar({ claude: true }, { claude: "ready" });
    expect(Object.keys(rowFor(rows, "claude")).sort()).toEqual(
      ["displayName", "id", "installed", "pinned", "visible"].sort()
    );
    expect(agentSettingsStoreMock.useAgentSettingsStore.getState).not.toHaveBeenCalled();
    expect(clientsMock.agentSettingsClient.get).not.toHaveBeenCalled();
  });

  it("treats a non-boolean pinned (corrupted config) as absent — never forwarded", async () => {
    const rows = await listToolbar({ claude: null as unknown as boolean }, { claude: "ready" });
    const claude = rowFor(rows, "claude");
    expect(claude).not.toHaveProperty("pinned");
    // Falls through to availability since the bad pin is ignored.
    expect(claude.visible).toBe(true);
  });

  it("reads from the renderer stores without probing the IPC clients in steady state", async () => {
    await listToolbar({}, {});
    expect(agentToolbarPinsStoreMock.useAgentToolbarPinsStore.getState).toHaveBeenCalledTimes(1);
    expect(cliAvailabilityStoreMock.useCliAvailabilityStore.getState).toHaveBeenCalledTimes(1);
    expect(clientsMock.agentToolbarPinsClient.get).not.toHaveBeenCalled();
    expect(clientsMock.cliAvailabilityClient.get).not.toHaveBeenCalled();
  });

  it("falls back to the cache-aware clients when the stores have not hydrated", async () => {
    setStores(null, {}, false);
    clientsMock.agentToolbarPinsClient.get.mockResolvedValue({
      pins: { codex: true },
      revision: 0,
    });
    clientsMock.cliAvailabilityClient.get.mockResolvedValue({ codex: "missing" });
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agent.listToolbar")) as { agents: ToolbarRow[] };
    expect(clientsMock.agentToolbarPinsClient.get).toHaveBeenCalledTimes(1);
    expect(clientsMock.cliAvailabilityClient.get).toHaveBeenCalledTimes(1);
    const codex = rowFor(result.agents, "codex");
    expect(codex.pinned).toBe(true);
    expect(codex.visible).toBe(true);
  });

  it("rejects without a partial result when the pins read fails", async () => {
    setStores(null, {}, true);
    clientsMock.agentToolbarPinsClient.get.mockRejectedValue(new Error("IPC error"));
    const actions = setupActions(makeCallbacks());
    await expect(callAction(actions, "agent.listToolbar")).rejects.toThrow("IPC error");
  });
});

describe("agent.listAvailable", () => {
  type AvailableRow = {
    id: string;
    displayName: string;
    source: "built-in" | "user" | "plugin";
    launchable?: boolean;
    availability?: string;
    installed?: boolean;
    pinned?: boolean;
    toolbarVisible?: boolean;
  };

  const CHECKED_AT = 1_765_000_000_000;
  // The recheck's own bound, and a check that finishes just inside it.
  const RECHECK_BOUND_MS = 22_000;
  const LATE_CHECK_MS = 21_500;
  // Long enough that a read started after the recheck would miss the deadline.
  const SLOW_REGISTRY_MS = 5_000;
  const recheck = vi.fn<() => Promise<void>>();

  afterEach(() => {
    recheck.mockReset();
  });

  // This machine's toolbar pins (#14702); null models pins not yet hydrated.
  function setStores(
    pins: Record<string, unknown> | null,
    availability: Record<string, string>,
    hasRealData = true,
    // Defaults to the steady state (the view holds a check the host published).
    // Pass null to model the cache-hydrated window, where `availability` is
    // synthesized and must not be certified.
    checkedAt: number | null = CHECKED_AT,
    details: Record<string, unknown> = {}
  ): void {
    agentToolbarPinsStoreMock.useAgentToolbarPinsStore.getState.mockReturnValue({
      pins: pins ?? {},
      revision: pins ? 0 : -1,
    });
    cliAvailabilityStoreMock.useCliAvailabilityStore.getState.mockReturnValue({
      availability,
      details,
      hasRealData,
      checkedAt,
      recheck,
    });
  }

  function useRegistry(registry: Record<string, { name: string }>): void {
    clientsMock.agentCapabilitiesClient.getRegistry.mockResolvedValue(registry);
    clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
  }

  it("returns the complete effective registry with toolbar fields only for built-ins", async () => {
    setStores({ claude: true }, { claude: "ready", "custom-agent": "missing" });
    clientsMock.agentCapabilitiesClient.getRegistry.mockResolvedValue({
      "plugin-agent": { name: "Plugin" },
      "custom-agent": { name: "Custom" },
      claude: { name: "Claude" },
    });
    clientsMock.userAgentRegistryClient.get.mockResolvedValue({
      "custom-agent": { name: "Custom" },
    });
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agent.listAvailable")) as {
      complete: boolean;
      availabilityComplete: boolean;
      agents: AvailableRow[];
    };

    expect(result.complete).toBe(true);
    expect(result.availabilityComplete).toBe(false);
    expect(result.agents.map((row) => row.id)).toEqual(["claude", "custom-agent", "plugin-agent"]);
    const claude = result.agents[0];
    expect(claude).toMatchObject({
      source: "built-in",
      availability: "ready",
      installed: true,
      launchable: true,
      pinned: true,
      toolbarVisible: true,
    });
    expect(result.agents[1]).toMatchObject({
      source: "user",
      availability: "missing",
      installed: false,
      launchable: false,
    });
    expect(result.agents[1]).not.toHaveProperty("toolbarVisible");
    expect(result.agents[2]).toMatchObject({
      source: "plugin",
      displayName: "Plugin",
    });
    expect(result.agents[2]).not.toHaveProperty("availability");
    expect(result.agents[2]).not.toHaveProperty("installed");
    expect(result.agents[2]).not.toHaveProperty("launchable");
    expect(result.agents[2]).not.toHaveProperty("pinned");
  });

  it("omits availability and never certifies completeness from a still-hydrating cache", async () => {
    // hasRealData is true (cache hydrated) but the live probe has not finished:
    // the availability map here is the synthesized cache, so "missing" must not
    // leak out as an authoritative probe result.
    setStores({ claude: true }, { claude: "ready", "new-builtin": "missing" }, true, null);
    clientsMock.agentCapabilitiesClient.getRegistry.mockResolvedValue({
      claude: { name: "Claude" },
    });
    clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agent.listAvailable")) as {
      availabilityComplete: boolean;
      agents: AvailableRow[];
    };

    expect(result.availabilityComplete).toBe(false);
    const claude = result.agents[0]!;
    // Membership and toolbar visibility still resolve; the unproven probe fields do not.
    expect(claude).toMatchObject({ id: "claude", source: "built-in", pinned: true });
    expect(claude).toHaveProperty("toolbarVisible");
    expect(claude).not.toHaveProperty("availability");
    expect(claude).not.toHaveProperty("installed");
    expect(claude).not.toHaveProperty("launchable");
  });

  it("says when the check it reports ran, and never probes for a routine read", async () => {
    setStores({}, { claude: "missing" });
    useRegistry({ claude: { name: "Claude" } });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable");

    expect(result).toMatchObject({ availabilityComplete: true, checkedAt: CHECKED_AT });
    expect(result).not.toHaveProperty("recheckError");
    expect(recheck).not.toHaveBeenCalled();
    expect(clientsMock.cliAvailabilityClient.get).not.toHaveBeenCalled();
    expect(parseAgainstSchema(actions, "agent.listAvailable", result).success).toBe(true);
  });

  it("reports no time and certifies nothing before this view took a live check", async () => {
    setStores({}, { claude: "missing" }, true, null);
    useRegistry({ claude: { name: "Claude" } });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable");

    expect(result).toMatchObject({ checkedAt: null, availabilityComplete: false });
    expect(result).not.toHaveProperty(["agents", 0, "installed"]);
  });

  // The check carried this agent's earlier state over rather than seeing it again.
  it("gives no verdict for an agent the check didn't observe", async () => {
    setStores({}, { claude: "ready", codex: "missing" }, true, CHECKED_AT, {
      claude: { state: "ready", resolvedPath: "/bin/claude", via: "which" },
      codex: { state: "missing", resolvedPath: null, via: null, unconfirmed: "timeout" },
    });
    useRegistry({ claude: { name: "Claude" }, codex: { name: "Codex" } });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable");

    expect(result).toMatchObject({
      availabilityComplete: false,
      agents: [
        { id: "claude", installed: true },
        { id: "codex", source: "built-in" },
      ],
    });
    expect(result).not.toHaveProperty(["agents", 1, "installed"]);
    expect(result).not.toHaveProperty(["agents", 1, "launchable"]);
  });

  it("waits for a recheck and reports the check it ran (#18466)", async () => {
    setStores({}, { claude: "missing" });
    useRegistry({ claude: { name: "Claude" } });
    recheck.mockImplementation(async () => {
      setStores({}, { claude: "unauthenticated" }, true, CHECKED_AT + 60_000);
    });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(recheck).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      checkedAt: CHECKED_AT + 60_000,
      agents: [{ id: "claude", installed: true, launchable: true }],
    });
    expect(result).not.toHaveProperty("recheckError");
    expect(parseAgainstSchema(actions, "agent.listAvailable", result).success).toBe(true);
  });

  it("keeps the earlier result and its time when the recheck fails", async () => {
    setStores({}, { claude: "missing" });
    useRegistry({ claude: { name: "Claude" } });
    recheck.mockRejectedValue(new Error("CLI detection isn't available"));
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(result).toMatchObject({
      recheckError: "CLI detection isn't available",
      checkedAt: CHECKED_AT,
      agents: [{ id: "claude", installed: false }],
    });
    expect(parseAgainstSchema(actions, "agent.listAvailable", result).success).toBe(true);
  });

  it("names the agents a finished recheck couldn't confirm", async () => {
    setStores({}, { claude: "missing", codex: "missing" });
    useRegistry({ claude: { name: "Claude" }, codex: { name: "Codex" } });
    recheck.mockImplementation(async () => {
      setStores({}, { claude: "ready", codex: "missing" }, true, CHECKED_AT + 60_000, {
        claude: { state: "ready", resolvedPath: "/bin/claude", via: "which" },
        codex: { state: "missing", resolvedPath: null, via: null, unconfirmed: "error" },
      });
    });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(result).toMatchObject({
      availabilityComplete: false,
      checkedAt: CHECKED_AT + 60_000,
      recheckError: "The check couldn't confirm codex",
      agents: [{ id: "claude", installed: true }, { id: "codex" }],
    });
    expect(result).not.toHaveProperty(["agents", 1, "installed"]);
  });

  // The check starts after the call, so it probed every agent registered by then.
  it("lists the registry as of the call", async () => {
    setStores({}, { claude: "missing" });
    useRegistry({ claude: { name: "Claude" } });
    recheck.mockImplementation(async () => {
      useRegistry({ claude: { name: "Claude" }, "plugin-agent": { name: "Plugin" } });
      setStores({}, { claude: "ready", "plugin-agent": "ready" }, true, CHECKED_AT + 60_000);
    });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(result).toMatchObject({
      availabilityComplete: true,
      checkedAt: CHECKED_AT + 60_000,
      agents: [{ id: "claude", installed: true }],
    });
    expect(result).not.toHaveProperty("recheckError");
    expect(clientsMock.agentCapabilitiesClient.getRegistry).toHaveBeenCalledTimes(1);
  });

  // An agent with no entry at all, as one the check's registry no longer had.
  it("names an agent a finished recheck has no state for", async () => {
    setStores({}, { claude: "missing", "plugin-agent": "missing" });
    useRegistry({ claude: { name: "Claude" }, "plugin-agent": { name: "Plugin" } });
    recheck.mockImplementation(async () => {
      setStores({}, { claude: "ready" }, true, CHECKED_AT + 60_000);
    });
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(result).toMatchObject({
      availabilityComplete: false,
      recheckError: "The check couldn't confirm plugin-agent",
    });
  });

  // A registry that is slow to answer must not take the recheck's answer with it.
  it("answers within the deadline when the recheck ran it nearly out", async () => {
    vi.useFakeTimers();
    try {
      setStores({}, { claude: "missing" });
      clientsMock.agentCapabilitiesClient.getRegistry.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ claude: { name: "Claude" } }), SLOW_REGISTRY_MS);
          })
      );
      clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
      recheck.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error("No check finished within 22s")), RECHECK_BOUND_MS);
          })
      );
      const actions = setupActions(makeCallbacks());

      const pending = callAction(actions, "agent.listAvailable", { recheck: true });
      const settled = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await settled).toMatchObject({
        value: { recheckError: "No check finished within 22s", checkedAt: CHECKED_AT },
      });
      expect(clientsMock.agentCapabilitiesClient.getRegistry).toHaveBeenCalledTimes(1);
    } finally {
      clientsMock.agentCapabilitiesClient.getRegistry.mockReset();
      vi.useRealTimers();
    }
  });

  it("answers within the deadline when a check finished late and the registry is slow", async () => {
    vi.useFakeTimers();
    try {
      setStores({}, { claude: "missing" });
      clientsMock.agentCapabilitiesClient.getRegistry.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ claude: { name: "Claude" } }), SLOW_REGISTRY_MS);
          })
      );
      clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
      recheck.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              setStores({}, { claude: "ready" }, true, CHECKED_AT + 60_000);
              resolve();
            }, LATE_CHECK_MS);
          })
      );
      const actions = setupActions(makeCallbacks());

      const settled = callAction(actions, "agent.listAvailable", { recheck: true }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await settled).toMatchObject({
        value: { checkedAt: CHECKED_AT + 60_000, agents: [{ id: "claude", installed: true }] },
      });
    } finally {
      clientsMock.agentCapabilitiesClient.getRegistry.mockReset();
      vi.useRealTimers();
    }
  });

  it("reads the registries again after a recheck when the first read failed", async () => {
    setStores({}, { claude: "missing" });
    clientsMock.agentCapabilitiesClient.getRegistry
      .mockRejectedValueOnce(new Error("link dropped"))
      .mockResolvedValueOnce({ claude: { name: "Claude" } });
    clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
    recheck.mockRejectedValue(new Error("No check finished within 22s"));
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(result).toMatchObject({
      recheckError: "No check finished within 22s",
      agents: [{ id: "claude" }],
    });
    expect(clientsMock.agentCapabilitiesClient.getRegistry).toHaveBeenCalledTimes(2);
  });

  // A cold read would wait on the very check the recheck gave up on.
  it("answers at once after a failed recheck with no check held", async () => {
    setStores({}, { claude: "missing" }, false, null);
    useRegistry({ claude: { name: "Claude" } });
    recheck.mockRejectedValue(new Error("No check finished within 22s"));
    const actions = setupActions(makeCallbacks());

    const result = await callAction(actions, "agent.listAvailable", { recheck: true });

    expect(clientsMock.cliAvailabilityClient.get).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      checkedAt: null,
      availabilityComplete: false,
      recheckError: "No check finished within 22s",
    });
    expect(result).not.toHaveProperty(["agents", 0, "installed"]);
  });

  it("refuses a recheck that isn't a boolean", async () => {
    setStores({}, { claude: "missing" });
    useRegistry({ claude: { name: "Claude" } });
    const actions = setupActions(makeCallbacks());

    await expect(callAction(actions, "agent.listAvailable", { recheck: "yes" })).rejects.toThrow();
    expect(recheck).not.toHaveBeenCalled();
  });

  it("registers as a narrow read with a structured MCP result", () => {
    const actions = setupActions(makeCallbacks());
    const def = actions.get("agent.listAvailable")?.() as AnyActionDefinition;
    expect(def.kind).toBe("query");
    expect(def.danger).toBe("safe");
    expect(def.scope).toBe("renderer");
    // Was `discoverable` — see the tier tests for where it is actually reachable
    // (every in-app tier plus `external`, which needs it to resolve launchable
    // agent ids for `agent.launch`).
    expect(def.mcpVisibility).toBeUndefined();
    expect(def.mcpOutputSchema).toBe(true);
  });

  it("re-reads authoritative registry membership and never leaks registry/settings details", async () => {
    agentSettingsStoreMock.useAgentSettingsStore.getState.mockReturnValue({
      settings: {
        agents: {
          claude: {
            env: { SECRET: "shh" },
            customFlags: "--dangerous",
            presets: [{ id: "private" }],
          },
        },
      },
    });
    setStores({ claude: false }, { claude: "ready", "plugin-agent": "blocked" });
    clientsMock.agentCapabilitiesClient.getRegistry
      .mockResolvedValueOnce({
        claude: { name: "Claude", command: "claude", env: { TOKEN: "secret" } },
        "plugin-agent": {
          name: "Plugin Agent",
          command: "private-command",
          args: ["--secret"],
        },
      })
      .mockResolvedValueOnce({ claude: { name: "Claude" } });
    clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
    const actions = setupActions(makeCallbacks());

    const first = (await callAction(actions, "agent.listAvailable")) as {
      availabilityComplete: boolean;
      agents: AvailableRow[];
    };
    expect(first.availabilityComplete).toBe(true);
    expect(first.agents.map((row) => row.id)).toEqual(["claude", "plugin-agent"]);
    expect(Object.keys(first.agents[0]!).sort()).toEqual(
      [
        "availability",
        "displayName",
        "id",
        "installed",
        "launchable",
        "pinned",
        "source",
        "toolbarVisible",
      ].sort()
    );
    expect(Object.keys(first.agents[1]!).sort()).toEqual(
      ["availability", "displayName", "id", "installed", "launchable", "source"].sort()
    );
    expect(JSON.stringify(first)).not.toContain("secret");
    expect(JSON.stringify(first)).not.toContain("private-command");
    expect(JSON.stringify(first)).not.toContain("dangerous");

    const second = (await callAction(actions, "agent.listAvailable")) as {
      agents: AvailableRow[];
    };
    expect(second.agents.map((row) => row.id)).toEqual(["claude"]);
    expect(clientsMock.agentCapabilitiesClient.getRegistry).toHaveBeenCalledTimes(2);
  });

  describe("discovery-read deadline (#11795)", () => {
    // Belt and braces with the per-test `finally`: if the deadline regresses,
    // `advanceTimersToNextTimerAsync` no-ops, the awaited assertion never
    // settles, and vitest kills the test externally — which unwinds nothing, so
    // the local `finally` never runs and fake timers would leak into the rest
    // of the file.
    afterEach(() => {
      vi.useRealTimers();
      clientsMock.agentCapabilitiesClient.getRegistry.mockReset();
    });

    /**
     * Prime the dynamic `import()`s inside `readAgentDiscoveryState` under real
     * timers. They are mocked, but vitest registers mocks lazily and the first
     * import still traverses the module runner, which can stall under fake
     * timers — the hazard `fakeTimersImportOrder.contract.test.ts` exists for.
     * Importing the modules directly rather than running the whole action keeps
     * the warm-up from arming a real 25s timer.
     */
    async function primeDiscoveryImports(): Promise<void> {
      await Promise.all([
        import("@/store/agentToolbarPinsStore"),
        import("@/store/cliAvailabilityStore"),
      ]);
    }

    it("settles instead of hanging when a discovery read never resolves", async () => {
      await primeDiscoveryImports();
      setStores({}, { claude: "ready" });
      clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
      // Exactly the shape that shipped broken: an IPC leg that never settles
      // rather than rejecting. Main abandons the dispatch at 30s without
      // cancelling the renderer, so this promise stayed pending indefinitely
      // and held its focus-suppression lease with it.
      clientsMock.agentCapabilitiesClient.getRegistry.mockReturnValue(new Promise(() => {}));
      const actions = setupActions(makeCallbacks());

      vi.useFakeTimers();
      try {
        const startedAt = Date.now();
        const pending = callAction(actions, "agent.listAvailable");
        // Assert before advancing: attaching the handler afterwards races the
        // rejection and trips vitest's unhandled-rejection guard.
        const rejects = expect(pending).rejects.toThrow(/still waiting on: agentRegistry$/);
        // The deadline must be the only timer in flight, so advancing to "next"
        // provably lands on it rather than on something scheduled nearby. It
        // arms once the lazily loaded run body starts, not synchronously.
        await vi.dynamicImportSettled();
        expect(vi.getTimerCount()).toBe(1);

        await vi.advanceTimersToNextTimerAsync();
        await rejects;

        // The bound is only correct relative to two constants in other files;
        // pinning the elapsed window catches drift in either direction that a
        // bare "it rejected" assertion would sail past. Lower bound: the real
        // cold-read ceiling, refreshPath's 10s (electron/setup/environment.ts
        // REFRESH_TIMEOUT_MS) plus CliAvailabilityService's 10s CHECK_TIMEOUT_MS,
        // below which a slow cold start fails spuriously. Upper bound:
        // MCP_DISPATCH_TIMEOUT_MS (electron/services/mcp-server/shared.ts), past
        // which main has already abandoned the dispatch and the bound is moot.
        const elapsed = Date.now() - startedAt;
        expect(elapsed).toBeGreaterThan(20_000);
        expect(elapsed).toBeLessThan(30_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it("disarms the deadline once the reads succeed", async () => {
      await primeDiscoveryImports();
      setStores({}, { claude: "ready" });
      clientsMock.agentCapabilitiesClient.getRegistry.mockResolvedValue({
        claude: { name: "Claude" },
      });
      clientsMock.userAgentRegistryClient.get.mockResolvedValue({});
      const actions = setupActions(makeCallbacks());

      vi.useFakeTimers();
      try {
        await callAction(actions, "agent.listAvailable");

        // A deadline that resolves the action but leaves its timer armed would
        // keep the renderer awake for 25s after every call.
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("agentSessionHistory.list (#10854)", () => {
  const SAMPLE_SESSIONS = [
    {
      sessionId: "sess-1",
      agentId: "claude",
      worktreeId: "wt-1",
      title: "Auth refactor",
      projectId: "proj-1",
      savedAt: 1_700_000_000_000,
      agentLaunchFlags: ["--model", "opus"],
      agentModelId: "claude-opus",
      cwd: "/repo",
      branch: "feature/auth",
    },
    {
      // Minimal record: nullable fields null, all optionals absent.
      sessionId: "sess-2",
      agentId: "codex",
      worktreeId: null,
      title: null,
      projectId: null,
      savedAt: 1_699_000_000_000,
    },
  ];

  const listMock = vi.fn();

  beforeEach(() => {
    listMock.mockReset();
    listMock.mockResolvedValue(SAMPLE_SESSIONS);
    // @ts-expect-error - minimal window.electron stub for the renderer IPC call
    globalThis.window = { electron: { agentSessionHistory: { list: listMock } } };
  });

  afterEach(() => {
    // @ts-expect-error - tear down the stub so it doesn't leak to other suites
    delete globalThis.window;
  });

  function getDef(): AnyActionDefinition {
    const def = setupActions(makeCallbacks()).get("agentSessionHistory.list")?.() as
      | AnyActionDefinition
      | undefined;
    if (!def) throw new Error("agentSessionHistory.list not registered");
    return def;
  }

  it("forwards the worktreeId arg to the bridge and wraps the result in { sessions }", async () => {
    const actions = setupActions(makeCallbacks());
    const result = await callAction(actions, "agentSessionHistory.list", { worktreeId: "wt-1" });
    expect(listMock).toHaveBeenCalledWith("wt-1", undefined);
    expect(result).toEqual({ sessions: SAMPLE_SESSIONS, total: 2, hasMore: false });
  });

  // #11530 — the action used to fall open to every worktree of every project
  // when no scope was given. Scope is now resolved args-first, then context.
  it("scopes to an explicit projectId when no worktreeId is given", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(actions, "agentSessionHistory.list", { projectId: "proj-1" });
    expect(listMock).toHaveBeenCalledWith(undefined, "proj-1");
  });

  it("combines an explicit worktreeId and projectId rather than dropping one", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      projectId: "proj-1",
    });
    expect(listMock).toHaveBeenCalledWith("wt-1", "proj-1");
  });

  it("falls back to the context's active worktree when no scope arg is given", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(actions, "agentSessionHistory.list", {}, { activeWorktreeId: "ctx-wt" });
    expect(listMock).toHaveBeenCalledWith("ctx-wt", undefined);
  });

  it("falls back to the context's project when there is no active worktree", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(actions, "agentSessionHistory.list", {}, { projectId: "ctx-proj" });
    expect(listMock).toHaveBeenCalledWith(undefined, "ctx-proj");
  });

  // A worktree id is a normalized absolute path, so the same worktree opened as
  // its own project journals records under a different projectId. Scoping by the
  // context's worktree alone would surface that other project's sessions.
  it("carries BOTH context ids so a shared worktree path can't leak another project", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(
      actions,
      "agentSessionHistory.list",
      {},
      { activeWorktreeId: "/repo/wt-feature", projectId: "ctx-proj" }
    );
    expect(listMock).toHaveBeenCalledWith("/repo/wt-feature", "ctx-proj");
  });

  it("uses an explicit worktreeId verbatim instead of narrowing it with context", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(
      actions,
      "agentSessionHistory.list",
      { worktreeId: "arg-wt" },
      { activeWorktreeId: "ctx-wt", projectId: "ctx-proj" }
    );
    expect(listMock).toHaveBeenCalledWith("arg-wt", undefined);
  });

  it("uses an explicit projectId verbatim even when the context has a worktree", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(
      actions,
      "agentSessionHistory.list",
      { projectId: "arg-proj" },
      { activeWorktreeId: "ctx-wt", projectId: "ctx-proj" }
    );
    expect(listMock).toHaveBeenCalledWith(undefined, "arg-proj");
  });

  it("throws without reading the journal when no scope can be resolved", async () => {
    const actions = setupActions(makeCallbacks());
    await expect(callAction(actions, "agentSessionHistory.list", {})).rejects.toThrow(/scope/i);
    // The point of the guard is not shipping the cross-project payload at all —
    // an empty return would still have paid for the read.
    expect(listMock).not.toHaveBeenCalled();
  });

  // A scratch view has no project and no git worktrees, so its context carries
  // only scratchId — yet its terminals ARE journaled, under that opaque id as
  // their ownership stamp. Without the fallback the scope guard above turns
  // every scratch into a dead end, and no agent-visible arg can escape it.
  it("scopes to the context's scratch id rather than dead-ending a scratch workspace", async () => {
    const actions = setupActions(makeCallbacks());
    const result = await callAction(
      actions,
      "agentSessionHistory.list",
      {},
      { scratchId: "scratch-7" }
    );
    expect(listMock).toHaveBeenCalledWith(undefined, "scratch-7");
    expect(result).toEqual({
      sessions: SAMPLE_SESSIONS,
      total: SAMPLE_SESSIONS.length,
      hasMore: false,
    });
  });

  it("prefers a resolved project over the scratch id when the context carries both", async () => {
    const actions = setupActions(makeCallbacks());
    await callAction(
      actions,
      "agentSessionHistory.list",
      {},
      { projectId: "ctx-proj", scratchId: "scratch-7" }
    );
    expect(listMock).toHaveBeenCalledWith(undefined, "ctx-proj");
  });

  it("returns an empty page for a scoped but empty journal (never throws)", async () => {
    listMock.mockResolvedValue([]);
    const actions = setupActions(makeCallbacks());
    const result = await callAction(actions, "agentSessionHistory.list", { worktreeId: "wt-1" });
    expect(result).toEqual({ sessions: [], total: 0, hasMore: false });
  });

  // #11539 — dispatch parses results against `resultSchema`, but the journal's
  // own `normalizeRecords` deliberately admits any object with a string
  // sessionId so a corrupt, hand-edited or newer-schema file degrades instead of
  // crashing reads. Without a filter here, one such row rejects the whole page.
  it("drops a record the advertised shape cannot carry instead of failing the page", async () => {
    listMock.mockResolvedValue([
      SAMPLE_SESSIONS[0],
      // Everything the schema requires beyond `sessionId` is missing.
      { sessionId: "sess-degraded" },
      SAMPLE_SESSIONS[1],
    ]);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<{ sessionId: string }>; total: number; hasMore: boolean };

    expect(result.sessions.map((s) => s.sessionId)).toEqual(["sess-1", "sess-2"]);
    // `total` still counts what the journal holds, and `hasMore` is computed
    // before the drop — a dropped row must not read as "end of list" and strand
    // the records behind it.
    expect(result).toMatchObject({ total: 3, hasMore: false });
  });

  // Read the declared default off the schema rather than copying the constant,
  // so the assertion stays exact without pinning the product decision.
  function declaredDefaults(): { limit: number; offset: number } {
    const parsed = getDef().argsSchema?.parse({ worktreeId: "wt-1" }) as {
      limit: number;
      offset: number;
    };
    return parsed;
  }

  it("truncates to exactly the default limit and reports the untruncated total", async () => {
    const { limit: defaultLimit } = declaredDefaults();
    const many = Array.from({ length: defaultLimit + 2 }, (_, i) => ({
      ...SAMPLE_SESSIONS[0],
      sessionId: `sess-${i}`,
    }));
    listMock.mockResolvedValue(many);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<{ sessionId: string }>; total: number; hasMore: boolean };
    // Exact prefix — a "return all but one" implementation would still grow
    // linearly with the journal and must not pass.
    expect(result.sessions.map((s) => s.sessionId)).toEqual(
      many.slice(0, defaultLimit).map((s) => s.sessionId)
    );
    expect(result.total).toBe(many.length);
    expect(result.hasMore).toBe(true);
  });

  it("reports hasMore false when the result exactly fills the limit", async () => {
    const many = Array.from({ length: 4 }, (_, i) => ({
      ...SAMPLE_SESSIONS[0],
      sessionId: `sess-${i}`,
    }));
    listMock.mockResolvedValue(many);
    const actions = setupActions(makeCallbacks());
    const exact = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      limit: many.length,
    })) as { sessions: unknown[]; total: number; hasMore: boolean };
    // `hasMore: total >= limit` would wrongly claim another page exists.
    expect(exact.sessions).toHaveLength(many.length);
    expect(exact.hasMore).toBe(false);

    // A limit past the end returns everything and still says there's no more.
    const over = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      limit: many.length + 2,
    })) as { sessions: unknown[]; hasMore: boolean };
    expect(over.sessions).toHaveLength(many.length);
    expect(over.hasMore).toBe(false);
  });

  it("pages past the limit with offset so no record is unreachable", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...SAMPLE_SESSIONS[0],
      sessionId: `sess-${i}`,
    }));
    listMock.mockResolvedValue(many);
    const actions = setupActions(makeCallbacks());
    const page2 = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      limit: 2,
      offset: 2,
    })) as { sessions: Array<{ sessionId: string }>; total: number; hasMore: boolean };
    expect(page2.sessions.map((s) => s.sessionId)).toEqual(["sess-2", "sess-3"]);
    expect(page2).toMatchObject({ total: 5, hasMore: true });

    // The final page reports no more even though it is shorter than the limit.
    const tail = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      limit: 2,
      offset: 4,
    })) as { sessions: Array<{ sessionId: string }>; hasMore: boolean };
    expect(tail.sessions.map((s) => s.sessionId)).toEqual(["sess-4"]);
    expect(tail.hasMore).toBe(false);

    // An offset past the end is empty, not an error.
    const beyond = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
      offset: 99,
    })) as { sessions: unknown[]; total: number; hasMore: boolean };
    expect(beyond).toEqual({ sessions: [], total: 5, hasMore: false });
  });

  it("strips pane-presentation bookmark fields while keeping the actionable ones", async () => {
    const bookmarked = {
      ...SAMPLE_SESSIONS[0],
      bookmark: {
        bookmarkedAt: 1_700_000_000_001,
        label: "Pinned auth work",
        // Distinct values throughout, and isInputLocked deliberately opposite
        // to isUsingFallback, so a mis-wired projection can't coincidentally match.
        sourceLocation: "dock",
        agentPresetId: "preset-resolved",
        originalPresetId: "preset-requested",
        isInputLocked: true,
        // Pane-presentation only — must not reach an agent (#11530).
        sourcePanelId: "panel-1",
        titleMode: "custom",
        agentPresetColor: "#ff0000",
        isUsingFallback: false,
        fallbackChainIndex: 2,
      },
    };
    listMock.mockResolvedValue([bookmarked]);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<{ bookmark?: Record<string, unknown> }> };
    const bookmark = result.sessions[0]?.bookmark ?? {};
    // Whole-object equality, with every retained value distinct and the two
    // booleans opposite: a projection that swapped agentPresetId with
    // originalPresetId, hardcoded "grid", or sourced isInputLocked from
    // isUsingFallback would pass a key-set check but fails here.
    expect(bookmark).toEqual({
      bookmarkedAt: 1_700_000_000_001,
      label: "Pinned auth work",
      sourceLocation: "dock",
      agentPresetId: "preset-resolved",
      originalPresetId: "preset-requested",
      isInputLocked: true,
    });
    // The source record is shared with the cache in main — never mutate it.
    expect(bookmarked.bookmark.agentPresetColor).toBe("#ff0000");
  });

  it("keeps a minimal bookmark to just its required fields", async () => {
    listMock.mockResolvedValue([
      { ...SAMPLE_SESSIONS[0], bookmark: { bookmarkedAt: 7, label: "Bare" } },
    ]);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<{ bookmark?: Record<string, unknown> }> };
    expect(result.sessions[0]?.bookmark).toEqual({ bookmarkedAt: 7, label: "Bare" });
  });

  it("survives a hand-edited record whose bookmark is null", async () => {
    // The journal is a plain JSON file and normalizeRecords admits any object
    // with a string sessionId, so `"bookmark": null` can reach the projection.
    // It must not take down the whole listing.
    listMock.mockResolvedValue([{ ...SAMPLE_SESSIONS[0], bookmark: null }]);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<Record<string, unknown>> };
    expect(result.sessions).toHaveLength(1);
    expect(Object.hasOwn(result.sessions[0] ?? {}, "bookmark")).toBe(false);
  });

  it("omits absent optional fields rather than emitting explicit undefined", async () => {
    listMock.mockResolvedValue([SAMPLE_SESSIONS[1]]);
    const actions = setupActions(makeCallbacks());
    const result = (await callAction(actions, "agentSessionHistory.list", {
      worktreeId: "wt-1",
    })) as { sessions: Array<Record<string, unknown>> };
    expect(Object.keys(result.sessions[0] ?? {}).sort()).toEqual([
      "agentId",
      "projectId",
      "savedAt",
      "sessionId",
      "title",
      "worktreeId",
    ]);
  });

  it("registers as a read-only query action advertising an MCP output schema", () => {
    const def = getDef();
    expect(def.kind).toBe("query");
    expect(def.danger).toBe("safe");
    expect(def.scope).toBe("renderer");
    expect(def.mcpOutputSchema).toBe(true);
  });

  it("resultSchema accepts both a full record and a null/absent-optional record", () => {
    const parsed = getDef().resultSchema?.safeParse({
      sessions: SAMPLE_SESSIONS,
      total: SAMPLE_SESSIONS.length,
      hasMore: false,
    });
    expect(parsed?.success).toBe(true);
  });

  it("resultSchema rejects a session missing the required sessionId", () => {
    const parsed = getDef().resultSchema?.safeParse({
      sessions: [{ agentId: "claude", worktreeId: null, title: null, projectId: null, savedAt: 1 }],
      total: 1,
      hasMore: false,
    });
    expect(parsed?.success).toBe(false);
  });

  it("resultSchema requires BOTH truncation metadata fields", () => {
    // Advertised as the MCP outputSchema, so an agent reads it to learn whether
    // a listing can be partial. Each field is checked on its own — asserting
    // only `{ sessions: [] }` would pass if just one of them were dropped.
    const schema = getDef().resultSchema;
    expect(schema?.safeParse({ sessions: [], total: 0, hasMore: false }).success).toBe(true);
    expect(schema?.safeParse({ sessions: [], hasMore: false }).success).toBe(false);
    expect(schema?.safeParse({ sessions: [], total: 0 }).success).toBe(false);
  });

  it("resultSchema advertises the lean bookmark, not the stored one", () => {
    // The schema doesn't enforce the projection (nothing parses the real
    // return), but it IS the documentation an agent plans against — it must not
    // promise fields run() strips.
    const withStripped = getDef().resultSchema?.safeParse({
      sessions: [
        {
          ...SAMPLE_SESSIONS[0],
          bookmark: { bookmarkedAt: 1, label: "L", agentPresetColor: "#fff" },
        },
      ],
      total: 1,
      hasMore: false,
    }) as { success: boolean; data?: { sessions: Array<{ bookmark?: Record<string, unknown> }> } };
    // zod strips unknown keys, so a stripped field must not survive parsing.
    expect(withStripped.success).toBe(true);
    expect(withStripped.data?.sessions[0]?.bookmark).toEqual({ bookmarkedAt: 1, label: "L" });
  });

  it("argsSchema accepts an omitted scope and either scope arg", () => {
    const schema = getDef().argsSchema;
    // `{}` still parses — the scope requirement is enforced in run(), where the
    // dispatch context (which the schema cannot see) gets its chance to supply one.
    expect(schema?.safeParse(undefined).success).toBe(true);
    expect(schema?.safeParse({}).success).toBe(true);
    expect(schema?.safeParse({ worktreeId: "wt-1" }).success).toBe(true);
    expect(schema?.safeParse({ projectId: "proj-1" }).success).toBe(true);
  });

  it("argsSchema rejects an empty scope id (would silently unfilter the listing)", () => {
    expect(getDef().argsSchema?.safeParse({ worktreeId: "" }).success).toBe(false);
    expect(getDef().argsSchema?.safeParse({ projectId: "" }).success).toBe(false);
  });

  it("argsSchema bounds limit to a positive integer under a ceiling", () => {
    const schema = getDef().argsSchema;
    expect(schema?.safeParse({ worktreeId: "wt-1", limit: 1 }).success).toBe(true);
    expect(schema?.safeParse({ worktreeId: "wt-1", limit: 0 }).success).toBe(false);
    expect(schema?.safeParse({ worktreeId: "wt-1", limit: -5 }).success).toBe(false);
    expect(schema?.safeParse({ worktreeId: "wt-1", limit: 2.5 }).success).toBe(false);
    expect(schema?.safeParse({ worktreeId: "wt-1", limit: 100_000 }).success).toBe(false);
  });
});

describe("agent.listModels", () => {
  const ModelsResultShape = z.object({
    agents: z.array(
      z.looseObject({
        agentId: z.string(),
        models: z.array(z.looseObject({ id: z.string(), name: z.string() })),
      })
    ),
  });

  function catalogFor(agentId: string) {
    const models =
      agentId === "codex"
        ? [
            { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", shortLabel: "GPT-6.1-Sol" },
            { id: "gpt-6-luna", name: "GPT-6-Luna", shortLabel: "GPT-6-Luna" },
          ]
        : agentId === "claude"
          ? [{ id: "opus", name: "Opus", shortLabel: "Opus" }]
          : [];
    return {
      agentId,
      models,
      modelUpgrades: agentId === "codex" ? { "gpt-5.6-sol": "gpt-6-sol" } : undefined,
      contextWindow: 400_000,
      source: "merged",
    };
  }

  beforeEach(() => {
    clientsMock.agentCapabilitiesClient.getRegistry.mockResolvedValue({
      claude: { name: "Claude" },
      codex: { name: "Codex" },
      "my-plugin-agent": { name: "Plugin agent" },
    });
    clientsMock.agentCapabilitiesClient.getResolvedModelList.mockImplementation(
      async (agentId: string) => catalogFor(agentId)
    );
  });

  async function listModels(args: Record<string, unknown> = {}) {
    const actions = setupActions(makeCallbacks());
    const result = await callAction(actions, "agent.listModels", args);
    expect(parseAgainstSchema(actions, "agent.listModels", result).success).toBe(true);
    return ModelsResultShape.parse(result);
  }

  it("registers as a narrow read with a structured MCP result", () => {
    const def = getDefinition(setupActions(makeCallbacks()), "agent.listModels");
    expect(def.kind).toBe("query");
    expect(def.danger).toBe("safe");
    expect(def.scope).toBe("renderer");
    expect(def.mcpOutputSchema).toBe(true);
  });

  it("returns one agent's models as ids and names only", async () => {
    const { agents } = await listModels({ agentId: "codex" });

    expect(agents).toEqual([
      {
        agentId: "codex",
        models: [
          { id: "gpt-6.1-sol", name: "GPT-6.1-Sol" },
          { id: "gpt-6-luna", name: "GPT-6-Luna" },
        ],
      },
    ]);
  });

  it("lists every registered agent in launcher order, plugin agents included", async () => {
    const { agents } = await listModels();

    const ids = agents.map((a) => a.agentId);
    expect(ids).toEqual([
      ...BUILT_IN_AGENT_IDS.filter((id) => id === "claude" || id === "codex"),
      "my-plugin-agent",
    ]);
    expect(agents.find((a) => a.agentId === "my-plugin-agent")?.models).toEqual([]);
  });

  it("refuses an id no registry entry carries", async () => {
    await expect(listModels({ agentId: "__proto__" })).rejects.toThrow(/Unknown agent ID/);
    await expect(listModels({ agentId: "not-an-agent" })).rejects.toThrow(/agent\.listAvailable/);
    expect(clientsMock.agentCapabilitiesClient.getResolvedModelList).not.toHaveBeenCalled();
  });

  it("surfaces a failed catalog read instead of reporting no models", async () => {
    clientsMock.agentCapabilitiesClient.getResolvedModelList.mockRejectedValue(
      new Error("ipc down")
    );

    await expect(listModels({ agentId: "codex" })).rejects.toThrow("ipc down");
  });
});

describe("agent.listPresets", () => {
  const SECRET = "sk-live-do-not-leak";

  /**
   * Narrow the dispatch result without a type assertion, and deliberately
   * loosely: a row that smuggled an extra field has to survive parsing so the
   * key allowlist below can see it. A strict schema would strip the leak and
   * make the very test that hunts for it pass.
   */
  const PRESET_ROW_KEYS = new Set(["id", "name", "source", "description"]);

  const PresetsResultShape = z.object({
    presetsComplete: z.boolean(),
    presets: z.array(z.looseObject({ id: z.string(), name: z.string(), source: z.string() })),
  });

  beforeEach(() => {
    clientsMock.agentSettingsClient.get.mockResolvedValue({ agents: {} });
    setSources({});
  });

  function setSources(options: {
    settings?: { agents?: Record<string, unknown> } | null;
    ccrPresetsByAgent?: Record<string, unknown[]>;
    ccrInitialized?: boolean;
    presetsByAgent?: Record<string, unknown[]>;
    hydratedProjectId?: string | null;
  }): void {
    agentSettingsStoreMock.useAgentSettingsStore.getState.mockReturnValue({
      settings: options.settings === undefined ? { agents: {} } : options.settings,
    });
    ccrPresetsStoreMock.useCcrPresetsStore.getState.mockReturnValue({
      ccrPresetsByAgent: options.ccrPresetsByAgent ?? {},
      isInitialized: options.ccrInitialized ?? true,
    });
    projectPresetsStoreMock.useProjectPresetsStore.getState.mockReturnValue({
      presetsByAgent: options.presetsByAgent ?? {},
      hydratedProjectId: options.hydratedProjectId ?? null,
    });
  }

  // Defaults to a scratch scope: a view that has resolved its workspace and
  // genuinely has no project. Tests that mean "the view resolved nothing" pass
  // an explicit empty context instead.
  async function listPresets(
    args: Record<string, unknown> = { agentId: "claude" },
    ctx: Partial<ActionContext> = { scratchId: "scratch-1" }
  ) {
    const actions = setupActions(makeCallbacks());
    return PresetsResultShape.parse(await callAction(actions, "agent.listPresets", args, ctx));
  }

  it("registers as a narrow read with a structured MCP result", () => {
    const def = getDefinition(setupActions(makeCallbacks()), "agent.listPresets");
    expect(def.kind).toBe("query");
    expect(def.danger).toBe("safe");
    expect(def.scope).toBe("renderer");
    expect(def.mcpVisibility).toBeUndefined();
    expect(def.mcpOutputSchema).toBe(true);
  });

  it("returns rows the declared result schema accepts", async () => {
    setSources({
      settings: { agents: { claude: { customPresets: [{ id: "zai", name: "Z.AI" }] } } },
    });
    const actions = setupActions(makeCallbacks());
    const result = await callAction(
      actions,
      "agent.listPresets",
      { agentId: "claude" },
      { scratchId: "scratch-1" }
    );

    // `resultSchema` is parsed at dispatch, so a run() that drifts from it
    // fails as a validation error rather than shipping the extra field.
    expect(parseAgainstSchema(actions, "agent.listPresets", result).success).toBe(true);
    expect(result).toEqual({
      presetsComplete: true,
      presets: [{ id: "zai", name: "Z.AI", source: "custom" }],
    });
  });

  it("never leaks a preset's launch payload", async () => {
    setSources({
      settings: {
        agents: {
          claude: {
            customPresets: [
              {
                id: "zai",
                name: "Z.AI",
                description: "Routes through Z.AI",
                env: { ANTHROPIC_API_KEY: SECRET },
                args: ["--secret-flag"],
                customFlags: "--dangerous",
                dangerousMode: "on",
              },
            ],
          },
        },
      },
    });

    const result = await listPresets();

    expect(Object.keys(result.presets[0]!).sort()).toEqual(
      ["description", "id", "name", "source"].sort()
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain("--secret-flag");
    expect(serialized).not.toContain("dangerous");
  });

  it("merges the three layers in launch precedence and tags each one", async () => {
    setSources({
      settings: { agents: { claude: { customPresets: [{ id: "shared", name: "Custom" }] } } },
      ccrPresetsByAgent: { claude: [{ id: "ccr-route", name: "CCR route" }] },
      presetsByAgent: {
        claude: [
          { id: "shared", name: "Project" },
          { id: "team", name: "Team" },
        ],
      },
      hydratedProjectId: "proj-1",
    });

    expect(await listPresets({ agentId: "claude" }, { projectId: "proj-1" })).toEqual({
      presetsComplete: true,
      presets: [
        { id: "shared", name: "Custom", source: "custom" },
        { id: "team", name: "Team", source: "project" },
        { id: "ccr-route", name: "CCR route", source: "ccr" },
      ],
    });
  });

  it("prefers an explicit project over the dispatch context", async () => {
    setSources({
      presetsByAgent: { claude: [{ id: "team", name: "Team" }] },
      hydratedProjectId: "proj-explicit",
    });

    expect(
      await listPresets(
        { agentId: "claude", projectId: "proj-explicit" },
        { projectId: "proj-ambient" }
      )
    ).toEqual({
      presetsComplete: true,
      presets: [{ id: "team", name: "Team", source: "project" }],
    });

    // The ambient project would have been the wrong scope for this snapshot.
    expect(await listPresets({ agentId: "claude" }, { projectId: "proj-ambient" })).toEqual({
      presetsComplete: false,
      presets: [],
    });
  });

  it("withholds another project's presets rather than answering for the wrong one", async () => {
    setSources({
      presetsByAgent: { claude: [{ id: "team", name: "Team" }] },
      hydratedProjectId: "proj-1",
    });

    expect(await listPresets({ agentId: "claude" }, { projectId: "proj-2" })).toEqual({
      presetsComplete: false,
      presets: [],
    });
  });

  it("reports completeness per unproven source", async () => {
    // A project in scope whose snapshot has not landed.
    setSources({ hydratedProjectId: null });
    expect(
      (await listPresets({ agentId: "claude" }, { projectId: "proj-1" })).presetsComplete
    ).toBe(false);

    // CCR discovery still in flight.
    setSources({ ccrInitialized: false });
    expect((await listPresets()).presetsComplete).toBe(false);

    // No project in scope: there are no repository presets to be missing.
    setSources({});
    expect((await listPresets()).presetsComplete).toBe(true);
  });

  it("names client-fallback presets without certifying them", async () => {
    setSources({ settings: null });
    clientsMock.agentSettingsClient.get.mockResolvedValue({
      agents: { claude: { customPresets: [{ id: "zai", name: "Z.AI" }] } },
    });

    // The launcher resolves a preset id against the settings store, not this
    // client. Naming the preset early is useful; certifying it would promise an
    // id a launch in this same window would not find.
    expect(await listPresets()).toEqual({
      presetsComplete: false,
      presets: [{ id: "zai", name: "Z.AI", source: "custom" }],
    });
    expect(clientsMock.agentSettingsClient.get).toHaveBeenCalled();
  });

  it("reports an unreadable settings layer as incomplete", async () => {
    setSources({ settings: null });
    clientsMock.agentSettingsClient.get.mockResolvedValue(null);

    expect((await listPresets()).presetsComplete).toBe(false);
  });

  it("degrades to the proven layers when the settings client rejects", async () => {
    setSources({
      settings: null,
      ccrPresetsByAgent: { claude: [{ id: "ccr-route", name: "CCR route" }] },
    });
    clientsMock.agentSettingsClient.get.mockRejectedValue(new Error("ipc down"));

    // A read-only query that already carries a completeness flag has a better
    // answer than failing outright: report what is proven and say so.
    expect(await listPresets()).toEqual({
      presetsComplete: false,
      presets: [{ id: "ccr-route", name: "CCR route", source: "ccr" }],
    });
  });

  it("keeps built-in presets when the CCR store holds no key for the agent", async () => {
    // An absent key is not an empty bucket: `[]` would replace the built-in
    // presets, so the action must pass absence through as absence.
    setSources({ ccrPresetsByAgent: {} });

    const result = await listPresets({ agentId: "mistral" });

    expect(result.presets.length).toBeGreaterThan(0);
    expect(result.presets.every((row) => row.source === "registry")).toBe(true);
    // Asserted against the key allowlist rather than a sentinel from the
    // registry fixture, so editing that agent's presets cannot quietly retire
    // the leak check.
    for (const row of result.presets) {
      expect(Object.keys(row).every((key) => PRESET_ROW_KEYS.has(key))).toBe(true);
    }
  });

  it("passes an own empty CCR bucket through as a replacement", async () => {
    // The mirror of the case above: an own `[]` is real data meaning "CCR
    // discovery cleared this agent", and it must still displace the built-ins.
    setSources({ ccrPresetsByAgent: { mistral: [] } });

    expect(await listPresets({ agentId: "mistral" })).toEqual({
      presetsComplete: true,
      presets: [],
    });
  });

  it("does not treat an inherited key as a preset bucket", async () => {
    setSources({});

    // `agentId` is unconstrained, so `__proto__` would otherwise resolve to
    // `Object.prototype` and throw on the first array operation.
    for (const agentId of ["__proto__", "constructor", "toString", "valueOf"]) {
      expect(await listPresets({ agentId })).toEqual({ presetsComplete: true, presets: [] });
    }
  });

  it("reads a corrupted bucket as absent, the same way a launch would", async () => {
    setSources({
      ccrPresetsByAgent: { claude: "not-an-array" as unknown as unknown[] },
      presetsByAgent: { claude: 7 as unknown as unknown[] },
      hydratedProjectId: "proj-1",
    });

    // Certifying this is honest only because the launch-facing merge now reads
    // a malformed bucket as absent too — the listing and the launcher agree.
    expect(await listPresets({ agentId: "claude" }, { projectId: "proj-1" })).toEqual({
      presetsComplete: true,
      presets: [],
    });
  });

  it("still returns the proven layers while another source is incomplete", async () => {
    // Guards the lazy implementation that empties the list whenever the flag is
    // false — the flag qualifies the list, it does not replace it.
    setSources({
      settings: { agents: { claude: { customPresets: [{ id: "zai", name: "Z.AI" }] } } },
      ccrInitialized: false,
    });

    expect(await listPresets()).toEqual({
      presetsComplete: false,
      presets: [{ id: "zai", name: "Z.AI", source: "custom" }],
    });

    setSources({
      settings: { agents: { claude: { customPresets: [{ id: "zai", name: "Z.AI" }] } } },
      presetsByAgent: { claude: [{ id: "team", name: "Team" }] },
      hydratedProjectId: "other-project",
    });

    expect(await listPresets({ agentId: "claude" }, { projectId: "proj-1" })).toEqual({
      presetsComplete: false,
      presets: [{ id: "zai", name: "Z.AI", source: "custom" }],
    });
  });

  it("treats an owned but empty project snapshot as complete", async () => {
    setSources({ presetsByAgent: {}, hydratedProjectId: "proj-1" });

    expect(
      (await listPresets({ agentId: "claude" }, { projectId: "proj-1" })).presetsComplete
    ).toBe(true);
  });

  it("does not certify a view that has resolved no workspace at all", async () => {
    setSources({});

    // A scratch is a real "no repository presets" answer; no pointer at all is
    // an unresolved view, where an absent project layer is a gap.
    expect(
      (await listPresets({ agentId: "claude" }, { scratchId: "scratch-1" })).presetsComplete
    ).toBe(true);
    expect((await listPresets({ agentId: "claude" }, {})).presetsComplete).toBe(false);
  });

  it("advertises an item shape that cannot carry launch payload", async () => {
    const def = getDefinition(setupActions(makeCallbacks()), "agent.listPresets");
    const withPayload = {
      presetsComplete: true,
      presets: [{ id: "zai", name: "Z.AI", source: "custom", env: { KEY: "secret" } }],
    };

    // The schema is parsed at dispatch and strips what it does not declare, so
    // this proves the advertised contract itself has no room for a payload.
    const parsed = def.resultSchema!.parse(withPayload);
    expect(JSON.stringify(parsed)).not.toContain("secret");
  });
});

describe("agent.launch records the plugin that launched it (#14017)", () => {
  it("stamps the host-attested plugin behind a plugin dispatch", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(
      actions,
      "agent.launch",
      { agentId: "claude" },
      { dispatchSource: "plugin", callerPluginId: "acme.orchestrator" }
    );

    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ launchedByPluginId: "acme.orchestrator" })
    );
  });

  it.each([
    { dispatchSource: "agent", callerPluginId: "acme.orchestrator" },
    { dispatchSource: "user" },
    {},
  ] as Partial<ActionContext>[])("stamps no plugin for any other dispatch (%o)", async (ctx) => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "claude" }, ctx);

    expect(callbacks.onLaunchAgent.mock.calls[0]?.[1]?.launchedByPluginId).toBeUndefined();
  });

  it("takes no owner from the arguments", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", {
      agentId: "claude",
      launchedByPluginId: "acme.orchestrator",
    });

    expect(callbacks.onLaunchAgent.mock.calls[0]?.[1]?.launchedByPluginId).toBeUndefined();
  });
});

describe("agent.launch holds the pane it creates on restart (#18178)", () => {
  it.each([
    { dispatchSource: "agent" },
    { dispatchSource: "plugin", callerPluginId: "acme.orchestrator" },
    { dispatchSource: "user" },
  ] as Partial<ActionContext>[])("passes the hold through for any caller (%o)", async (ctx) => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "claude", holdOnRestart: true }, ctx);

    expect(callbacks.onLaunchAgent).toHaveBeenCalledWith(
      "claude",
      expect.objectContaining({ holdOnRestart: true })
    );
  });

  it.each([false, undefined])("asks for no hold when holdOnRestart is %s", async (hold) => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await callAction(actions, "agent.launch", { agentId: "claude", holdOnRestart: hold });

    expect(callbacks.onLaunchAgent).toHaveBeenCalledOnce();
    expect(callbacks.onLaunchAgent.mock.calls[0]?.[1]?.holdOnRestart).toBeUndefined();
  });

  it.each(["terminal", "browser", "dev-preview"])(
    "refuses a hold for %s before launching, since restore never holds one",
    async (agentId) => {
      const callbacks = makeCallbacks();
      const actions = setupActions(callbacks);

      await expect(
        callAction(actions, "agent.launch", { agentId, holdOnRestart: true })
      ).rejects.toThrow(/holdOnRestart/);
      expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
    }
  );

  it("names a misspelt agent rather than blaming the hold", async () => {
    const callbacks = makeCallbacks();
    const actions = setupActions(callbacks);

    await expect(
      callAction(actions, "agent.launch", { agentId: "claud", holdOnRestart: true })
    ).rejects.toThrow(unknownAgentIdMessage("claud"));
    expect(callbacks.onLaunchAgent).not.toHaveBeenCalled();
  });
});
