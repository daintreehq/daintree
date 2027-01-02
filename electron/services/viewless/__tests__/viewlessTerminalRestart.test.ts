import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../ipc/channels.js";
import type { ProjectState, TerminalSnapshot } from "../../../../shared/types/project.js";
import type { ViewlessTerminalRecord } from "../ViewlessActionExecutor.js";
import { restartTerminalWithoutView } from "../viewlessTerminalRestart.js";
import { makeDeps, makePty, PROJECT } from "./viewlessTestDeps.js";

function stateWith(terminal: Partial<TerminalSnapshot> & { id: string }): ProjectState {
  return {
    projectId: PROJECT.id,
    sidebarWidth: 300,
    terminals: [
      { title: "Agent", location: "grid", cwd: "/repo", ...terminal } as TerminalSnapshot,
    ],
    terminalSizes: { [terminal.id]: { cols: 120, rows: 40 } },
  };
}

function setup(
  terminal: Partial<TerminalSnapshot> & { id: string },
  record: ViewlessTerminalRecord,
  killAnswer: string | null = null
) {
  const pty = makePty({ [terminal.id]: { projectId: PROJECT.id, cwd: "/repo", ...record } });
  const made = makeDeps({ getPtyReader: () => pty }, { state: stateWith(terminal) });
  // Detection found Claude on PATH, and nothing for the other agents here.
  made.deps.agents.getCliDetail = async (agentId) =>
    agentId === "claude"
      ? { state: "ready", resolvedPath: "/usr/local/bin/claude", via: "which" }
      : undefined;
  made.invoke.mockImplementation(async (_projectId, channel, args) => {
    if (channel === CHANNELS.TERMINAL_GRACEFUL_KILL) return killAnswer;
    if (channel === CHANNELS.TERMINAL_SPAWN) return (args[0] as { id: string }).id;
    return undefined;
  });
  return made;
}

function channels(invoke: ReturnType<typeof makeDeps>["invoke"]): string[] {
  return invoke.mock.calls.map(([, channel]) => channel);
}

function spawned(invoke: ReturnType<typeof makeDeps>["invoke"]): Record<string, unknown> {
  const call = invoke.mock.calls.find(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN);
  if (!call) throw new Error("nothing was spawned");
  return call[2][0] as Record<string, unknown>;
}

/** A new conversation, under one id on the command and the record alike (#18552). */
function expectFreshLaunch(
  launch: { command?: string; agentSessionId?: string },
  command: string,
  executable = "claude"
): void {
  expect(launch.agentSessionId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(launch.command).toBe(
    command.replace(executable, `${executable} --session-id '${launch.agentSessionId}'`)
  );
}

describe("restartTerminalWithoutView", () => {
  it("quits an agent gracefully and relaunches the same id resuming its captured session", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude", agentLaunchFlags: [] },
      { agentState: "working", launchAgentId: "claude" },
      "sess-123"
    );

    // Told once, before the kill (#15918).
    const beforeChange = vi.fn(() => expect(invoke).not.toHaveBeenCalled());
    await expect(
      restartTerminalWithoutView(PROJECT.id, "t1", deps, { beforeChange })
    ).resolves.toBe("restarted");

    expect(beforeChange).toHaveBeenCalledTimes(1);
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_GRACEFUL_KILL, CHANNELS.TERMINAL_SPAWN]);
    expect(invoke.mock.calls[0]?.[2]).toEqual(["t1", { forRestart: true }]);
    const spawn = spawned(invoke);
    expect(spawn).toMatchObject({
      id: "t1",
      projectId: PROJECT.id,
      cwd: "/repo",
      cols: 120,
      rows: 40,
      launchAgentId: "claude",
    });
    expect(String(spawn.command)).toContain("sess-123");
    expect(spawn.actionContext).toMatchObject({ projectId: PROJECT.id, focusedTerminalId: "t1" });
  });

  it("relaunches on the pane's own account and preset, named to the host (#18191)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        agentPresetId: "zai",
        agentAccountId: "work",
        env: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" },
      },
      { agentState: "working", launchAgentId: "claude" },
      "sess-123"
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    const spawn = spawned(invoke);
    expect(spawn).toMatchObject({ agentPresetId: "zai", agentAccountId: "work" });
    expect((spawn.env as Record<string, string>).CLAUDE_CONFIG_DIR).toBe("/Users/me/.claude-work");
  });

  it("leaves the agent running when the launcher it ran through is gone (#18595)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        agentLauncherPresetId: "deleted",
      },
      { agentState: "working", launchAgentId: "claude" },
      "sess-123"
    );
    const beforeChange = vi.fn();

    await expect(
      restartTerminalWithoutView(PROJECT.id, "t1", deps, { beforeChange })
    ).resolves.toBe("unsupported");
    expect(beforeChange).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "saves the launcher a preset gained since the pane was saved (#18595)",
    async () => {
      const { deps, invoke, store } = setup(
        { id: "t1", launchAgentId: "claude", command: "claude", agentPresetId: "local" },
        { agentState: "working", launchAgentId: "claude" },
        "sess-123"
      );
      const launcher = { command: process.execPath };
      deps.agents.getSettings = async () => ({
        agents: { claude: { customPresets: [{ id: "local", name: "Local", launcher }] } },
      });

      await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
      expect(spawned(invoke).agentLauncherPresetId).toBe("local");
      expect(store.read()?.terminals[0]).toMatchObject({
        agentSessionId: "sess-123",
        agentLauncherPresetId: "local",
      });
    }
  );

  describe("a pane whose saved env lost its account's folder (#18598)", () => {
    const lost = {
      id: "t1",
      launchAgentId: "claude",
      command: "claude",
      agentAccountId: "work",
      env: { SHARED: "1" },
    };

    it("relaunches in the folder the account has in the settings, and saves it", async () => {
      const { deps, invoke, store } = setup(
        lost,
        { agentState: "working", launchAgentId: "claude" },
        "sess-123"
      );
      deps.agents.getSettings = async () => ({
        agents: {
          claude: {
            accounts: [{ id: "work", name: "Work", configDir: "/home/me/.claude-work" }],
          },
        },
      });
      const env = { SHARED: "1", CLAUDE_CONFIG_DIR: "/home/me/.claude-work" };

      await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");

      expect(spawned(invoke)).toMatchObject({ agentAccountId: "work", env });
      expect(store.read()?.terminals[0]).toMatchObject({
        agentAccountId: "work",
        env,
      });
    });

    it("leaves the agent running when the account is gone from the settings", async () => {
      const { deps, invoke } = setup(
        lost,
        { agentState: "working", launchAgentId: "claude" },
        "sess-123"
      );

      await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("unsupported");

      expect(invoke).not.toHaveBeenCalled();
    });
  });

  it("relaunches on the account the running process reports, over an earlier one in the snapshot (#18598)", async () => {
    const { deps, invoke, store } = setup(
      {
        id: "t1",
        launchAgentId: "codex",
        command: "codex",
        agentAccountId: "company",
        env: { CODEX_HOME: "/home/me/.codex-company" },
      },
      {
        agentState: "working",
        launchAgentId: "codex",
        agentAccountId: "personal",
        agentAccountDir: "/home/me/.codex-personal",
      },
      "sess-123"
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");

    const account = {
      agentAccountId: "personal",
      env: { CODEX_HOME: "/home/me/.codex-personal" },
    };
    expect(spawned(invoke)).toMatchObject(account);
    expect(store.read()?.terminals[0]).toMatchObject(account);
  });

  it("relaunches with the recipe step the saved env's setting references came from (#18546)", async () => {
    const env = { ACME_KEY: "${settings:apiKey}" };
    const settingsRecipe = {
      recipeId: "acme.provider",
      envNames: ["ACME_KEY"],
    };
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        env,
        settingsRecipe,
      },
      { agentState: "working", launchAgentId: "claude" },
      "sess-123"
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    expect(spawned(invoke)).toMatchObject({ env, settingsRecipe });
  });

  it("records the resumed session for the pane's next restore", async () => {
    const { deps, store } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude", agentSessionId: "old" },
      { agentState: "working" },
      "sess-123"
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    expect(store.read()?.terminals[0]?.agentSessionId).toBe("sess-123");
  });

  it("relaunches the saved command when no session was captured", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude --model opus" },
      { agentState: "working" }
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    // The stored arguments, started with the copy a launch starts now.
    expectFreshLaunch(
      spawned(invoke),
      "/usr/local/bin/claude --model opus",
      "/usr/local/bin/claude"
    );
  });

  // A pane launched before another copy was chosen starts over with the chosen
  // one, prompt and arguments intact (#16399).
  it("starts over with the copy chosen since the pane launched", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "'/old copy/claude' --model opus 'Fix the login bug'",
      },
      { agentState: "working" }
    );
    deps.agents.getCliDetail = async () => ({
      state: "missing",
      resolvedPath: null,
      via: null,
      chosenPath: "/opt/chosen/claude",
    });

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    expectFreshLaunch(
      spawned(invoke),
      "/opt/chosen/claude --model opus 'Fix the login bug'",
      "/opt/chosen/claude"
    );
  });

  // #15977: the pane is still the scheduled run's, so the host's record keeps
  // the run whether the restart resumes or starts over.
  it.each([
    ["resumed", "sess-123"],
    ["started over", null],
  ])("hands a scheduled run's ids to the respawn when %s", async (_label, killAnswer) => {
    const run = { scheduleId: "schedule-1", runId: "run-1" };
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        spawnedBy: "schedule",
        scheduledRun: run,
      },
      { agentState: "working", launchAgentId: "claude" },
      killAnswer
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    expect(spawned(invoke).scheduledRun).toEqual(run);
  });

  it("hands no run to a respawn whose saved pane has only half the pair", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        spawnedBy: "mcp",
        scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
      },
      { agentState: "working", launchAgentId: "claude" }
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);
    expect(spawned(invoke)).not.toHaveProperty("scheduledRun");
  });

  it("leaves a pane saved with a retired model for a view to restart (#15652)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "copilot",
        command: "copilot --model claude-opus-4.6",
        agentModelId: "claude-opus-4.6",
        agentLaunchFlags: ["--model", "claude-opus-4.6"],
      },
      { agentState: "working", launchAgentId: "copilot" },
      "sess-123"
    );

    const beforeChange = vi.fn();
    await expect(
      restartTerminalWithoutView(PROJECT.id, "t1", deps, { beforeChange })
    ).resolves.toBe("unsupported");
    expect(invoke).not.toHaveBeenCalled();
    // Nothing changed, so nothing is told (#15918).
    expect(beforeChange).not.toHaveBeenCalled();
  });

  it("leaves a pane holding a Vibe model a restart can't select for a view to restart (#15569)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "mistral",
        title: "Mistral Vibe (Small)",
        command: "vibe --trust --model devstral-small",
        agentModelId: "devstral-small",
        agentLaunchFlags: ["--trust"],
      },
      { agentState: "working", launchAgentId: "mistral" },
      "sess-123"
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("unsupported");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("resumes inline from a snapshot saved with alt screen chosen (#16356)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "grok",
        command: "grok --fullscreen",
        agentLaunchFlags: ["--fullscreen", "--model", "grok-build"],
      },
      { agentState: "working", launchAgentId: "grok" },
      "sess-123"
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    const spawn = spawned(invoke);
    const tokens = String(spawn.command).split(" ");
    expect(tokens).toContain("--no-alt-screen");
    expect(tokens).not.toContain("--fullscreen");
    expect(spawn.agentLaunchFlags).toEqual(["--no-alt-screen", "--model", "grok-build"]);
  });

  it("keeps an empty snapshot empty, while the resume still launches inline (#16356)", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "codex", command: "codex", agentLaunchFlags: [] },
      { agentState: "working", launchAgentId: "codex" },
      "sess-123"
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    const spawn = spawned(invoke);
    expect(String(spawn.command).split(" ")).toContain("--no-alt-screen");
    expect(spawn.agentLaunchFlags).toEqual([]);
  });

  it("relaunches a Vibe pane that holds no model", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "mistral",
        command: "vibe --trust",
        agentLaunchFlags: ["--trust"],
      },
      { agentState: "working", launchAgentId: "mistral" },
      null
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    expect(spawned(invoke).command).toBe("vibe --trust");
  });

  it("relaunches a pane on a model Copilot still offers (#15652)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "copilot",
        command: "copilot --model gpt-6.1-sol",
        agentModelId: "gpt-6.1-sol",
      },
      { agentState: "working", launchAgentId: "copilot" }
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("restarted");
    expect(spawned(invoke)).toMatchObject({
      command: "copilot --model gpt-6.1-sol",
      agentModelId: "gpt-6.1-sol",
    });
  });

  it("keeps the run's first prompt across a resume (#15521)", async () => {
    const firstPrompt = { text: "Fix the login bug", via: "send" as const, at: 5 };
    const { deps, invoke, store } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude", firstPrompt },
      { agentState: "working" },
      "sess-123"
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    expect(spawned(invoke).hasFirstPrompt).toBe(true);
    expect(store.read()?.terminals[0]?.firstPrompt).toEqual(firstPrompt);
  });

  it("drops a sent first prompt when the restart starts a new conversation (#15521)", async () => {
    const { deps, invoke, store } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        command: "claude",
        firstPrompt: { text: "Fix the login bug", via: "send", at: 5 },
      },
      { agentState: "working" }
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    // The new run offers its own first send instead.
    expect(spawned(invoke)).not.toHaveProperty("hasFirstPrompt");
    expect(store.read()?.terminals[0]).not.toHaveProperty("firstPrompt");
  });

  it.each([
    ["keeps it when the restart resumes that run", "sess-123", true],
    ["drops it when the restart starts a new conversation", null, false],
  ])(
    "for a first prompt the old run took while being stopped, %s (#15521)",
    async (_when, captured, kept) => {
      const firstPrompt = { text: "Fix the login bug", via: "send" as const, at: 5 };
      const { deps, invoke, store } = setup(
        { id: "t1", launchAgentId: "claude", command: "claude" },
        { agentState: "working" },
        captured
      );
      // Its Enter lands, and main saves the record, while the quit is under way.
      const quit = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (projectId, channel, args) => {
        if (channel === CHANNELS.TERMINAL_GRACEFUL_KILL) {
          await store.enqueueProjectStateUpdate(projectId, (state) => ({
            ...state!,
            terminals: state!.terminals.map((t) => ({ ...t, firstPrompt })),
          }));
        }
        return quit(projectId, channel, args);
      });

      await restartTerminalWithoutView(PROJECT.id, "t1", deps);

      expect(store.read()?.terminals[0]?.firstPrompt).toEqual(kept ? firstPrompt : undefined);
      // A kept record is the resumed run's, so none of its sends is offered.
      expect(spawned(invoke).hasFirstPrompt).toBe(kept ? true : undefined);
    }
  );

  it("keeps a launch prompt when the restart replays the command that carries it", async () => {
    const firstPrompt = { text: "Fix the login bug", via: "launch" as const, at: 5 };
    const { deps, invoke, store } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude 'Fix the login bug'", firstPrompt },
      { agentState: "working" }
    );

    await restartTerminalWithoutView(PROJECT.id, "t1", deps);

    expect(spawned(invoke).hasFirstPrompt).toBe(true);
    expect(store.read()?.terminals[0]?.firstPrompt).toEqual(firstPrompt);
  });

  it("kills and respawns a plain terminal with its command", async () => {
    const { deps, invoke } = setup({ id: "t2", title: "Dev", command: "npm run dev" }, {});

    await expect(restartTerminalWithoutView(PROJECT.id, "t2", deps)).resolves.toBe("restarted");
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_KILL, CHANNELS.TERMINAL_SPAWN]);
    expect(spawned(invoke)).toMatchObject({ id: "t2", command: "npm run dev" });
    expect(spawned(invoke)).not.toHaveProperty("launchAgentId");
  });

  it("leaves a terminal waiting for input alone", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude" },
      { agentState: "waiting" }
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("waiting");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("stops before the kill when the terminal was relaunched during its checks", async () => {
    const { deps, invoke } = setup({ id: "t2", command: "npm run dev" }, {});
    let current = true;
    const read = deps.getProjectState;
    deps.getProjectState = async (projectId) => {
      const state = await read(projectId);
      current = false;
      return state;
    };

    await expect(
      restartTerminalWithoutView(PROJECT.id, "t2", deps, { isCurrent: () => current })
    ).resolves.toBe("stale");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("stops before the kill when the restart stopped being wanted during its checks", async () => {
    const { deps, invoke } = setup({ id: "t2", command: "npm run dev" }, {});
    let wanted = true;
    const read = deps.getProjectState;
    deps.getProjectState = async (projectId) => {
      const state = await read(projectId);
      wanted = false;
      return state;
    };
    const beforeChange = vi.fn();

    await expect(
      restartTerminalWithoutView(PROJECT.id, "t2", deps, {
        stillWanted: () => wanted,
        beforeChange,
      })
    ).resolves.toBe("stale");
    expect(invoke).not.toHaveBeenCalled();
    expect(beforeChange).not.toHaveBeenCalled();
  });

  it("finishes the respawn of a restart that stopped being wanted during the kill", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude" },
      { agentState: "working" },
      "sess-123"
    );
    let wanted = true;
    const kill = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      const answer = await kill(projectId, channel, args);
      if (channel === CHANNELS.TERMINAL_GRACEFUL_KILL) wanted = false;
      return answer;
    });

    await expect(
      restartTerminalWithoutView(PROJECT.id, "t1", deps, { stillWanted: () => wanted })
    ).resolves.toBe("restarted");
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_GRACEFUL_KILL, CHANNELS.TERMINAL_SPAWN]);
    expect(spawned(invoke)).toMatchObject({ id: "t1" });
  });

  it("doesn't respawn when the terminal was relaunched or its decision's service stopped during the kill", async () => {
    const { deps, invoke, store } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude", agentSessionId: "kept" },
      { agentState: "working" },
      "sess-123"
    );
    let current = true;
    const kill = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      const answer = await kill(projectId, channel, args);
      if (channel === CHANNELS.TERMINAL_GRACEFUL_KILL) current = false;
      return answer;
    });

    await expect(
      restartTerminalWithoutView(PROJECT.id, "t1", deps, { isCurrent: () => current })
    ).resolves.toBe("stale");
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_GRACEFUL_KILL]);
    expect(store.read()?.terminals[0]?.agentSessionId).toBe("kept");
  });

  it("leaves an agent that already quit to its shell alone", async () => {
    const { deps, invoke } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude" },
      { agentState: "exited" }
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("unsupported");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("leaves the shell a view already restarted a quit agent's pane as (#18546)", async () => {
    const { deps, invoke } = setup(
      {
        id: "t1",
        launchAgentId: "claude",
        env: { ACME_KEY: "${settings:apiKey}" },
        settingsRecipe: { recipeId: "acme.provider", envNames: ["ACME_KEY"] },
      },
      {}
    );

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("unsupported");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does nothing for a live terminal the project's saved layout doesn't hold", async () => {
    const { deps, invoke } = setup({ id: "t1", command: "npm run dev" }, {});
    const pty = makePty({ t1: { projectId: PROJECT.id }, other: { projectId: PROJECT.id } });
    deps.getPtyReader = () => pty;

    await expect(restartTerminalWithoutView(PROJECT.id, "other", deps)).resolves.toBe("gone");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the captured session when the relaunch fails after the quit", async () => {
    const { deps, invoke, store } = setup(
      { id: "t1", launchAgentId: "claude", command: "claude", agentSessionId: "old" },
      { agentState: "working" },
      "sess-123"
    );
    const kill = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) => {
      if (channel === CHANNELS.TERMINAL_SPAWN) {
        throw new Error("spawn failed");
      }
      return kill(projectId, channel, args);
    });

    await expect(restartTerminalWithoutView(PROJECT.id, "t1", deps)).resolves.toBe("failed");
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_GRACEFUL_KILL, CHANNELS.TERMINAL_SPAWN]);
    const kept = store.read()?.terminals[0];
    expect(kept).toMatchObject({ id: "t1", launchAgentId: "claude", command: "claude" });
    expect(kept?.agentSessionId).toBe("sess-123");
  });

  it("doesn't spawn when the terminal couldn't be stopped", async () => {
    const { deps, invoke } = setup({ id: "t2", command: "npm run dev" }, {});
    invoke.mockImplementation(async (_projectId, channel) => {
      if (channel === CHANNELS.TERMINAL_KILL) throw new Error("host gone");
      return undefined;
    });

    await expect(restartTerminalWithoutView(PROJECT.id, "t2", deps)).resolves.toBe("failed");
    expect(channels(invoke)).toEqual([CHANNELS.TERMINAL_KILL]);
  });
});
