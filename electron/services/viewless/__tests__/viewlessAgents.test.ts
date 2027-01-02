import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../ipc/channels.js";
import type { AgentSettings } from "../../../../shared/types/agentSettings.js";
import type { AgentAvailabilityState } from "../../../../shared/types/ipc/system.js";
import { executeViewlessAction } from "../ViewlessActionExecutor.js";
import { runAgentLaunch, spawnHostAssistant } from "../viewlessAgents.js";
import { buildHandbackInstruction } from "../../../../shared/utils/handback.js";
import { listedAgentIds } from "../../../../shared/utils/agentListing.js";
import { getEffectiveRegistry } from "../../../../shared/config/agentRegistry.js";
import { resolveLaunchCodexHome } from "../../codex/codexLaunchHome.js";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "../../../../shared/config/pluginAgentRegistry.js";
import {
  makeDeps,
  makeHosts,
  makePty,
  makeWorktree,
  PROJECT,
  request,
} from "./viewlessTestDeps.js";

const WORKTREE = makeWorktree({
  id: "/repo-wt/feature",
  worktreeId: "/repo-wt/feature",
  path: "/repo-wt/feature",
  branch: "feature",
  isMainWorktree: false,
  isCurrent: false,
});

function launchDeps(overrides: Parameters<typeof makeDeps>[0] = {}) {
  return makeDeps(
    { getPtyReader: () => makePty(), getWorkspaceHosts: () => makeHosts(), ...overrides },
    { worktrees: [makeWorktree(), WORKTREE] }
  );
}

type SpawnPayload = Record<string, unknown> & { id: string; command?: string };

function spawned(invoke: ReturnType<typeof makeDeps>["invoke"]): SpawnPayload {
  const call = invoke.mock.calls.find(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN);
  if (!call) throw new Error("nothing was spawned");
  return call[2][0] as SpawnPayload;
}

describe("agent.launch with no frontend", () => {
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

  it("spawns the agent in the named worktree and records it as a view would", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "claude",
        worktreeId: "/repo-wt/feature",
        prompt: "Run the tests",
        name: "Claude: tests",
      }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: {
        launched: true,
        location: "grid",
        spawnStatus: null,
        worktreeId: "/repo-wt/feature",
        worktreePath: "/repo-wt/feature",
        branch: "feature",
        cwd: "/repo-wt/feature",
        cwdOutsideWorktree: false,
      },
    });
    const payload = spawned(invoke);
    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    expect(payload).toMatchObject({
      id: terminalId,
      kind: "terminal",
      projectId: PROJECT.id,
      cwd: "/repo-wt/feature",
      launchAgentId: "claude",
      worktreeId: "/repo-wt/feature",
      title: "Claude: tests",
      titleMode: "custom",
    });
    expect(payload.command).toContain("claude");
    expect(payload.agentSessionId).toEqual(expect.any(String));
    // Claude's MCP session replays the pane's own launch context.
    expect(payload.actionContext).toMatchObject({
      projectId: PROJECT.id,
      activeWorktreeId: "/repo-wt/feature",
      focusedTerminalId: terminalId,
    });

    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot).toMatchObject({
      kind: "terminal",
      launchAgentId: "claude",
      title: "Claude: tests",
      titleMode: "custom",
      worktreeId: "/repo-wt/feature",
      location: "grid",
      cwd: "/repo-wt/feature",
      agentSessionId: payload.agentSessionId,
      spawnedBy: "mcp",
    });
    // The one-use session id never rides a persisted command.
    expect(snapshot?.command ?? "").not.toContain(String(payload.agentSessionId));
    // Detected state is observed later, never invented at launch.
    expect(snapshot).not.toHaveProperty("agentState");
  });

  it("resolves the user's saved preset as a view's launcher does", async () => {
    const settings = {
      agents: {
        claude: {
          presetId: "zai",
          customPresets: [
            {
              id: "zai",
              name: "Z.ai",
              env: { ANTHROPIC_BASE_URL: "https://z.example" },
              color: "#123456",
            },
          ],
        },
      },
    } as unknown as AgentSettings;
    const { deps, invoke, store } = launchDeps();
    deps.agents.getSettings = async () => settings;

    await executeViewlessAction(request("agent.launch", { agentId: "claude" }), deps);

    const payload = spawned(invoke);
    expect(payload).toMatchObject({
      title: "Claude [Z.ai]",
      titleMode: "custom",
      agentPresetId: "zai",
      agentPresetColor: "#123456",
      env: { ANTHROPIC_BASE_URL: "https://z.example" },
    });
    expect(store.read()?.terminals[0]).toMatchObject({
      agentPresetId: "zai",
      originalPresetId: "zai",
      env: { ANTHROPIC_BASE_URL: "https://z.example" },
    });
  });

  it("refuses rather than launch without a saved preset whose project presets failed to read (#15025)", async () => {
    const settings = {
      agents: { claude: { presetId: "team", customPresets: [{ id: "zai", name: "Z.ai" }] } },
    } as unknown as AgentSettings;
    const { deps, invoke, store } = launchDeps();
    deps.agents.getSettings = async () => settings;
    deps.agents.getProjectPresets = async () => {
      throw new Error("EACCES");
    };

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { launched: false, spawnStatus: "presets-loading", terminalId: null },
    });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
    expect(store.read()?.terminals ?? []).toEqual([]);
  });

  it("refuses a saved CCR route when the routes failed to read, but not a pick CCR could never hold", async () => {
    const failCcr = (presetId: string) => {
      const { deps, invoke } = launchDeps();
      deps.agents.getSettings = async () =>
        ({ agents: { claude: { presetId } } }) as unknown as AgentSettings;
      deps.agents.getCcrPresets = async () => {
        throw new Error("EACCES");
      };
      return { deps, invoke };
    };
    const route = failCcr("ccr-opus");
    const gone = failCcr("user-gone");

    const routeResult = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      route.deps
    );
    const goneResult = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      gone.deps
    );

    expect(routeResult).toMatchObject({
      result: { launched: false, spawnStatus: "presets-loading" },
    });
    expect(goneResult).toMatchObject({ result: { launched: true, spawnStatus: null } });
    expect(spawned(gone.invoke).title).toBe("Claude");
  });

  it("launches a custom preset even when the project's presets failed to read", async () => {
    const { deps, invoke } = launchDeps();
    deps.agents.getSettings = async () =>
      ({
        agents: { claude: { presetId: "zai", customPresets: [{ id: "zai", name: "Z.ai" }] } },
      }) as unknown as AgentSettings;
    deps.agents.getProjectPresets = async () => {
      throw new Error("EACCES");
    };

    await executeViewlessAction(request("agent.launch", { agentId: "claude" }), deps);

    expect(spawned(invoke)).toMatchObject({ agentPresetId: "zai" });
  });

  it("launches against the bare agent when asked for no preset", async () => {
    const settings = {
      agents: { claude: { presetId: "zai", customPresets: [{ id: "zai", name: "Z.ai" }] } },
    } as unknown as AgentSettings;
    const { deps, invoke } = launchDeps();
    deps.agents.getSettings = async () => settings;

    await executeViewlessAction(
      request("agent.launch", { agentId: "claude", presetId: null }),
      deps
    );

    expect(spawned(invoke)).not.toHaveProperty("agentPresetId", "zai");
    expect(spawned(invoke).title).toBe("Claude");
  });

  it("files under the layout's active worktree when none is named", async () => {
    const { deps, invoke } = makeDeps(
      { getPtyReader: () => makePty(), getWorkspaceHosts: () => makeHosts() },
      {
        worktrees: [makeWorktree(), WORKTREE],
        state: {
          projectId: PROJECT.id,
          sidebarWidth: 350,
          terminals: [],
          activeWorktreeId: WORKTREE.id,
        },
      }
    );

    await executeViewlessAction(request("agent.launch", { agentId: "claude" }), deps);

    expect(spawned(invoke)).toMatchObject({ worktreeId: WORKTREE.id, cwd: WORKTREE.path });
  });

  it("reports a CLI that cannot launch, and starts nothing", async () => {
    const { deps, invoke, store } = launchDeps();
    deps.agents.getCliDetail = async () => ({ state: "missing" }) as never;

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { launched: false, spawnStatus: "missing-cli", terminalId: null },
    });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
    expect(store.read()).toBeNull();
  });

  it("holds the launch to the hard panel limit a fresh view would apply", async () => {
    const records: Record<string, Record<string, unknown>> = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => [`t-${i}`, { kind: "terminal" }])
    );
    const { deps, invoke } = launchDeps({ getPtyReader: () => makePty(records) });
    deps.hostPlatform = { ...deps.hostPlatform, totalMemoryBytes: 8 * 1024 ** 3 };

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: {
        launched: false,
        spawnStatus: "panel-limit",
        panelLimit: { count: 24, tier: "hard" },
      },
    });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
  });

  it("counts what a view counts: not the assistant's terminal, not a saved panel twice", async () => {
    const records: Record<string, Record<string, unknown>> = Object.fromEntries(
      Array.from({ length: 23 }, (_, i) => [`t-${i}`, { kind: "terminal" }])
    );
    records["t-help"] = { kind: "terminal", isAssistantTerminal: true };
    const { deps, invoke } = makeDeps(
      { getPtyReader: () => makePty(records), getWorkspaceHosts: () => makeHosts() },
      {
        worktrees: [makeWorktree(), WORKTREE],
        state: {
          projectId: PROJECT.id,
          sidebarWidth: 350,
          terminals: [{ id: "t-0", kind: "terminal", title: "Saved", location: "grid" }],
        },
      }
    );
    deps.hostPlatform = { ...deps.hostPlatform, totalMemoryBytes: 8 * 1024 ** 3 };

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      deps
    );

    expect(result).toMatchObject({ ok: true, result: { launched: true } });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(true);
  });

  it("launches past what the host's RAM once allowed, with no host limit in the answer (#14810)", async () => {
    const records: Record<string, Record<string, unknown>> = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [
        `t-${i}`,
        { kind: "terminal", launchAgentId: "claude" },
      ])
    );
    const { deps, invoke } = launchDeps({ getPtyReader: () => makePty(records) });
    deps.hostPlatform = { ...deps.hostPlatform, totalMemoryBytes: 8 * 1024 ** 3 };
    // The dependency the ceiling was read through, full: a check restored here
    // would decline the launch on it.
    const readHostAgentLimit = vi.fn(() => ({ host: "Studio", count: 12, limit: 2 }));
    Object.assign(deps, { readHostAgentLimit });

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude" }),
      deps
    );

    expect(result).toMatchObject({ ok: true, result: { launched: true, spawnStatus: null } });
    expect((result as { result: object }).result).not.toHaveProperty("hostAgentLimit");
    expect(readHostAgentLimit).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(true);
  });

  it("parks an agent launched into the background and records its grid restore target", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude", location: "background" }),
      deps
    );

    expect(result).toMatchObject({
      ok: true,
      result: { launched: true, location: "background", spawnStatus: null },
    });
    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    expect(spawned(invoke).id).toBe(terminalId);
    expect(store.read()?.terminals.find((t) => t.id === terminalId)).toMatchObject({
      location: "background",
      backgroundRestoreLocation: "grid",
    });
  });

  it("writes no restore target for a launch to the dock", async () => {
    const { deps, store } = launchDeps();

    await executeViewlessAction(
      request("agent.launch", { agentId: "claude", location: "dock" }),
      deps
    );

    const snapshot = store.read()?.terminals[0];
    expect(snapshot?.location).toBe("dock");
    expect(snapshot).not.toHaveProperty("backgroundRestoreLocation");
  });

  it("records the worktree's stable handle so restore follows a worktree move", async () => {
    const moved = makeWorktree({ ...WORKTREE, gitDir: "/repo/.git/worktrees/feature" });
    const { deps, store } = makeDeps(
      { getPtyReader: () => makePty(), getWorkspaceHosts: () => makeHosts() },
      { worktrees: [makeWorktree(), moved] }
    );

    await executeViewlessAction(
      request("agent.launch", { agentId: "claude", worktreeId: moved.id }),
      deps
    );

    expect(store.read()?.terminals[0]).toMatchObject({
      worktreeId: moved.id,
      worktreeGitDir: "/repo/.git/worktrees/feature",
    });
  });

  it("names the worktrees there are when the one asked for is not one", async () => {
    const { deps } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude", worktreeId: "/repo-wt/gone" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
    expect((result as { error: { message: string } }).error.message).toContain("/repo-wt/feature");
  });

  it("refuses a requested id a panel already holds", async () => {
    const { deps } = launchDeps({
      getPtyReader: () => makePty({ "t-taken": { kind: "terminal" } }),
    });

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude", requestedId: "t-taken" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "EXECUTION_ERROR" } });
  });

  it.each([
    ["a browser panel", { agentId: "browser" }],
    ["an overlay", { agentId: "claude", location: "overlay" }],
    ["a panel hidden from persistence", { agentId: "claude", excludeFromPersistence: true }],
    ["a panel removed on exit", { agentId: "claude", removeOnExit: true }],
    ["a handback with no prompt", { agentId: "claude", handback: true }],
    ["a notice from an unregistered agent", { agentId: "anti-gravity", notify: true }],
    ["an interactive Vibe launch with a model", { agentId: "mistral", model: "devstral-small" }],
  ])("refuses %s before anything launches", async (_label, args) => {
    const { deps, invoke } = launchDeps();

    const result = await executeViewlessAction(request("agent.launch", args), deps);

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
  });

  it("refuses caller flags behind a headless prompt form's -- before anything launches (#18469)", async () => {
    const { deps, invoke } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "hermes",
        prompt: "READY",
        interactive: false,
        agentLaunchFlags: ["--thinking", "high"],
      }),
      deps
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: expect.stringMatching(/headless prompt form holds "--".*terminal\.sendCommand/),
      },
    });
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
  });

  it("launches caller flags with an interactive prompt whose form has no -- (#18469)", async () => {
    const { deps, invoke } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "hermes",
        prompt: "READY",
        agentLaunchFlags: ["--thinking", "high"],
      }),
      deps
    );

    expect(result).toMatchObject({ ok: true });
    expect(spawned(invoke).command).toMatch(/ --query 'READY' --thinking high$/);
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
            interactive: { args: ["--", "{prompt}"] },
            headless: { supported: false },
          },
        },
      ])
    );

    const launch = async (args: Record<string, unknown>) => {
      const { deps, invoke } = launchDeps();
      const result = await executeViewlessAction(
        request("agent.launch", { agentId: "oneway", ...args }),
        deps
      );
      const didSpawn = invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN);
      return { result, didSpawn, invoke };
    };

    it("refuses a prompted headless launch with no flags, spawning nothing", async () => {
      const { result, didSpawn } = await launch({ prompt: "Fix it", interactive: false });
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: expect.stringMatching(/'oneway'.*headless mode.*interactive: true/),
        },
      });
      expect(didSpawn).toBe(false);
    });

    it("launches the prompt interactively and a blank headless launch", async () => {
      const interactive = await launch({ prompt: "Fix it" });
      expect(interactive.result).toMatchObject({ ok: true });
      expect(spawned(interactive.invoke).command).toMatch(/ -- 'Fix it'$/);

      const blank = await launch({ prompt: "   ", interactive: false });
      expect(blank.result).toMatchObject({ ok: true });
      // The bare executable, with no form and no prompt after it.
      expect(spawned(blank.invoke).command).not.toContain(" ");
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

    it("refuses its resume-latest flag beside the assigned id before anything launches", async () => {
      const { deps, invoke } = launchDeps();

      const result = await executeViewlessAction(
        request("agent.launch", {
          agentId: "pi",
          prompt: "Carry on with the task",
          agentLaunchFlags: ["--continue"],
        }),
        deps
      );

      expect(result).toMatchObject({
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: expect.stringMatching(/Pi to continue its latest conversation \(--continue\)/),
        },
      });
      expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
        false
      );
    });

    it("assigns one id to an ordinary launch and records it on the pane", async () => {
      const { deps, invoke } = launchDeps();

      const result = await executeViewlessAction(
        request("agent.launch", { agentId: "pi", agentLaunchFlags: ["--no-banner"] }),
        deps
      );

      expect(result).toMatchObject({ ok: true });
      const payload = spawned(invoke);
      const ids = [...String(payload.command).matchAll(/--session-id '?([\w-]+)'?/g)].map(
        (m) => m[1]
      );
      expect(ids).toEqual([payload.agentSessionId]);
      expect(payload.command).toMatch(/ --no-banner$/);
      expect(payload.command).not.toContain("--continue");
    });
  });

  it("records a headless Vibe run's model where its command selects it (#15569)", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "mistral",
        worktreeId: "/repo-wt/feature",
        model: "devstral-small",
        prompt: "Fix the bug",
        interactive: false,
      }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    const payload = spawned(invoke);
    expect(payload.command).toContain("--model devstral-small --prompt");
    expect(payload).toMatchObject({
      agentModelId: "devstral-small",
      title: "Mistral Vibe (Small)",
    });
    expect(payload.agentLaunchFlags).not.toContain("--model");
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot?.agentModelId).toBe("devstral-small");
  });

  it("titles the pane with a model only the host's catalog lists (#16783)", async () => {
    const { deps, invoke, store } = launchDeps();
    const answer = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (projectId, channel, args) =>
      channel === CHANNELS.AGENT_CAPABILITIES_GET_RESOLVED_MODEL_LIST
        ? {
            agentId: args[0],
            models: [{ id: "gpt-5.5", name: "GPT-5.5 (Codex)", shortLabel: "GPT-5.5" }],
            contextWindow: null,
            source: "remote",
          }
        : answer(projectId, channel, args)
    );

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "codex",
        worktreeId: "/repo-wt/feature",
        model: "gpt-5.5",
      }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    expect(invoke).toHaveBeenCalledWith(
      PROJECT.id,
      CHANNELS.AGENT_CAPABILITIES_GET_RESOLVED_MODEL_LIST,
      ["codex"]
    );
    expect(spawned(invoke)).toMatchObject({ agentModelId: "gpt-5.5", title: "Codex (GPT-5.5)" });
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot?.title).toBe("Codex (GPT-5.5)");
  });

  it("records the prompt as the caller wrote it, without the handback instruction (#14592)", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "claude",
        worktreeId: "/repo-wt/feature",
        prompt: "Fix the flaky test\nthen push",
        handback: true,
      }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    // The spawn still carries the instruction; only the record goes without it.
    expect(spawned(invoke).command).toContain("DAINTREE-DONE-");
    // Any handback launch offers needs-you too, not only a scheduled run's (#16190).
    expect(spawned(invoke).command).toContain("DAINTREE-NEEDS-YOU-");
    // The prompt is the run's first, so none of its sends is offered (#15521).
    expect(spawned(invoke).hasFirstPrompt).toBe(true);
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot?.firstPrompt).toEqual({
      text: "Fix the flaky test\nthen push",
      via: "launch",
      at: expect.any(Number),
    });
    // Never handed back to the caller.
    expect(JSON.stringify(result)).not.toContain("Fix the flaky test");
  });

  it("writes no record for a launch with no prompt (#14592)", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "claude", worktreeId: "/repo-wt/feature" }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot).toBeDefined();
    expect(snapshot).not.toHaveProperty("firstPrompt");
    // Its first send written becomes the record instead (#15521).
    expect(spawned(invoke)).not.toHaveProperty("hasFirstPrompt");
  });

  it("opens a plain shell for the terminal id", async () => {
    const { deps, invoke } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "terminal" }),
      deps
    );

    expect(result).toMatchObject({ ok: true, result: { launched: true } });
    expect(spawned(invoke)).not.toHaveProperty("launchAgentId");
    expect(spawned(invoke).title).toBe("Terminal");
  });

  // The view that later opens the project restores from this record, so the
  // hold has to be in it from the first write (#18178).
  it("records a hold asked for at launch, as a view's panel would carry it", async () => {
    const { deps, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "claude",
        worktreeId: "/repo-wt/feature",
        holdOnRestart: true,
      }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot).toMatchObject({ launchAgentId: "claude", holdOnRestart: true });
    expect(snapshot).not.toHaveProperty("launchedByPluginId");
  });

  it.each([false, undefined])("records no hold for holdOnRestart %s", async (hold) => {
    const { deps, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "claude",
        worktreeId: "/repo-wt/feature",
        holdOnRestart: hold,
      }),
      deps
    );

    const terminalId = (result as { result: { terminalId: string } }).result.terminalId;
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === terminalId);
    expect(snapshot).toBeDefined();
    expect(snapshot).not.toHaveProperty("holdOnRestart");
  });

  it("refuses a hold for a plain shell before spawning anything", async () => {
    const { deps, invoke } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", { agentId: "terminal", holdOnRestart: true }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(JSON.stringify(result)).toContain("holdOnRestart");
    expect(invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)).toBe(
      false
    );
  });
});

describe("a scheduled run's agent launched with no frontend (#15977)", () => {
  const RUN = { scheduleId: "schedule-1", runId: "run-1" };

  it("marks the PTY and the saved panel with the schedule and its run", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await runAgentLaunch(
      request("agent.launch", { agentId: "claude", prompt: "Nightly triage" }),
      PROJECT,
      deps,
      { scheduledRun: RUN }
    );

    expect(result).toMatchObject({ ok: true, result: { launched: true } });
    const payload = spawned(invoke);
    expect(payload.scheduledRun).toEqual(RUN);
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === payload.id);
    expect(snapshot).toMatchObject({ spawnedBy: "schedule", scheduledRun: RUN });
  });

  it("never takes the schedule from the arguments, so an MCP caller can't claim it", async () => {
    const { deps, invoke, store } = launchDeps();

    const result = await executeViewlessAction(
      request("agent.launch", {
        agentId: "claude",
        spawnedBy: "schedule",
        scheduledRun: RUN,
      }),
      deps
    );

    expect(result).toMatchObject({ ok: true, result: { launched: true } });
    const payload = spawned(invoke);
    expect(payload).not.toHaveProperty("scheduledRun");
    const snapshot = store.read()?.terminals.find((terminal) => terminal.id === payload.id);
    expect(snapshot?.spawnedBy).toBe("mcp");
    expect(snapshot).not.toHaveProperty("scheduledRun");
  });
});

describe("a schedule's Assistant spawned with no frontend (#16169)", () => {
  const RUN = { scheduleId: "schedule-1", runId: "run-1" };
  const spec = {
    terminalId: "terminal-assistant",
    agentId: "claude",
    cwd: "/help-sessions/abc",
    env: { DAINTREE_MCP_TOKEN: "bearer" },
    prompt: "Pick a host and run the nightly checks.",
    agentLaunchFlags: [],
  };

  it("adds the run's handback instruction, and hands the spawn the run and its code", async () => {
    const { deps, invoke } = launchDeps();

    await expect(spawnHostAssistant(PROJECT, { ...spec, scheduledRun: RUN }, deps)).resolves.toBe(
      true
    );

    const payload = spawned(invoke);
    expect(payload.scheduledRun).toEqual(RUN);
    const code = payload.handbackCode;
    if (typeof code !== "string") throw new Error("no handback code");
    const command = String(payload.command);
    const instruction = buildHandbackInstruction(code, "run");
    const count = (text: string, inText: string) => inText.split(text).length - 1;
    // One complete run instruction, after the prompt as written.
    for (const marker of [`DAINTREE-DONE-${code}`, `DAINTREE-NEEDS-YOU-${code}`, `END-${code}`]) {
      expect(count(marker, command)).toBe(count(marker, instruction));
    }
    expect(count(`DAINTREE-DONE-${code}`, instruction)).toBe(1);
    expect(command.indexOf("Pick a host and run the nightly checks.")).toBeLessThan(
      command.indexOf(`DAINTREE-DONE-${code}`)
    );
  });

  it("spawns an Assistant on its own preset, not the workers', under its own env (#18600)", async () => {
    const preset = (id: string) => ({
      id,
      name: id,
      env: {
        ANTHROPIC_BASE_URL: `https://${id}`,
        DAINTREE_MCP_TOKEN: "from-preset",
      },
    });
    const settings = {
      agents: {
        claude: {
          presetId: "worker",
          customPresets: [preset("worker"), preset("sub")],
        },
      },
    };
    const { deps, invoke } = launchDeps();
    deps.agents.getSettings = (async () => settings) as never;
    const held = vi.fn();
    deps.holdAssistantLaunch = held;

    await spawnHostAssistant(
      PROJECT,
      { ...spec, preset: { presetId: "sub", source: "custom" } },
      deps
    );
    expect(held).toHaveBeenCalledWith(spec.env.DAINTREE_MCP_TOKEN, {
      presetId: "sub",
      accountId: null,
      sources: new Map([["sub", "custom"]]),
    });
    expect(spawned(invoke)).toMatchObject({
      agentPresetId: "sub",
      env: {
        ANTHROPIC_BASE_URL: "https://sub",
        DAINTREE_MCP_TOKEN: spec.env.DAINTREE_MCP_TOKEN,
      },
    });

    invoke.mockClear();
    await spawnHostAssistant(PROJECT, { ...spec, preset: { presetId: null } }, deps);
    expect(spawned(invoke).agentPresetId).toBeUndefined();
    expect(spawned(invoke).env).not.toHaveProperty("ANTHROPIC_BASE_URL");

    invoke.mockClear();
    for (const gone of [{ presetId: "deleted" }, { presetId: "sub", source: "project" as const }]) {
      await expect(spawnHostAssistant(PROJECT, { ...spec, preset: gone }, deps)).resolves.toBe(
        false
      );
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it("spawns an Assistant no schedule started with neither", async () => {
    const { deps, invoke } = launchDeps();

    await spawnHostAssistant(PROJECT, spec, deps);

    const payload = spawned(invoke);
    expect(payload).not.toHaveProperty("scheduledRun");
    expect(payload).not.toHaveProperty("handbackCode");
    expect(String(payload.command)).not.toContain("DAINTREE-");
  });
});

describe("an Assistant reopening one exact conversation with no frontend (#16753)", () => {
  const spec = {
    terminalId: "terminal-assistant",
    agentId: "claude",
    cwd: "/help-sessions/abc",
    env: { DAINTREE_MCP_TOKEN: "bearer" },
    prompt: "",
    agentLaunchFlags: [],
  };

  it("asks the spawn to refuse rather than open an empty conversation under the id", async () => {
    const { deps, invoke } = launchDeps();

    await expect(
      spawnHostAssistant(
        PROJECT,
        { ...spec, resumeAgentSessionId: "conv-7", exactResume: true },
        deps
      )
    ).resolves.toBe(true);

    const payload = spawned(invoke);
    expect(payload).toMatchObject({ agentSessionId: "conv-7", exactResume: true });
    expect(String(payload.command)).toContain("conv-7");
  });

  it("passes on a conversation its store doesn't have, and no other failure (#18552)", async () => {
    const resume = {
      ...spec,
      resumeAgentSessionId: "conv-7",
      exactResume: true as const,
    };
    const missing = Object.assign(new Error("gone"), {
      code: "CLAUDE_CONVERSATION_NOT_FOUND",
    });
    const failing = (error: Error) => {
      const launch = launchDeps();
      const invoke = launch.invoke.getMockImplementation();
      launch.invoke.mockImplementation(async (...args: Parameters<NonNullable<typeof invoke>>) => {
        if (args[1] === CHANNELS.TERMINAL_SPAWN) throw error;
        return invoke?.(...args);
      });
      return launch.deps;
    };

    await expect(spawnHostAssistant(PROJECT, resume, failing(missing))).rejects.toBe(missing);
    await expect(spawnHostAssistant(PROJECT, spec, failing(missing))).resolves.toBe(false);
    await expect(spawnHostAssistant(PROJECT, resume, failing(new Error("no")))).resolves.toBe(
      false
    );
  });

  it("reopens a conversation asked for itself without the fork its flags would make (#18169)", async () => {
    const { deps, invoke } = launchDeps();
    const flags = ["--fork-session", "--verbose"];

    await spawnHostAssistant(
      PROJECT,
      {
        ...spec,
        agentLaunchFlags: flags,
        resumeAgentSessionId: "conv-9",
        exactResume: true,
        exactConversation: true,
      },
      deps
    );
    const itself = spawned(invoke);
    expect(itself.agentLaunchFlags).toContain("--verbose");
    expect(itself.agentLaunchFlags).not.toContain("--fork-session");
    expect(String(itself.command)).not.toContain("--fork-session");

    const other = launchDeps();
    await spawnHostAssistant(
      PROJECT,
      { ...spec, agentLaunchFlags: flags, resumeAgentSessionId: "conv-9", exactResume: true },
      other.deps
    );
    expect(spawned(other.invoke).agentLaunchFlags).toContain("--fork-session");
  });

  it("refuses a Codex conversation asked for itself on another account's home (#18169)", async () => {
    const elsewhere = launchDeps({
      getLaunchEnvLayers: async () => ({
        global: { CODEX_HOME: "/accounts/work/.codex" },
        project: {},
      }),
    });
    const codexSpec = {
      ...spec,
      agentId: "codex",
      resumeAgentSessionId: "thread-9",
      exactResume: true as const,
      exactConversation: true as const,
    };

    await expect(spawnHostAssistant(PROJECT, codexSpec, elsewhere.deps)).resolves.toBe(false);
    expect(
      elsewhere.invoke.mock.calls.some(([, channel]) => channel === CHANNELS.TERMINAL_SPAWN)
    ).toBe(false);

    const home = launchDeps();
    await expect(spawnHostAssistant(PROJECT, codexSpec, home.deps)).resolves.toBe(true);
    expect(String(spawned(home.invoke).command)).toContain("thread-9");

    // A layer naming this process's own home is no other account's.
    const ownHome = resolveLaunchCodexHome(process.env);
    if (!ownHome) throw new Error("expected this process's Codex home");
    const named = launchDeps({
      getLaunchEnvLayers: async () => ({ global: { CODEX_HOME: ownHome }, project: {} }),
    });
    await expect(spawnHostAssistant(PROJECT, codexSpec, named.deps)).resolves.toBe(true);
  });

  it("leaves a resume that didn't ask for it as it was", async () => {
    const { deps, invoke } = launchDeps();

    await spawnHostAssistant(PROJECT, { ...spec, resumeAgentSessionId: "conv-8" }, deps);

    const payload = spawned(invoke);
    expect(payload).not.toHaveProperty("exactResume");
    expect(payload.agentSessionId).toBe("conv-8");
    expect(String(payload.command)).toContain("conv-8");
  });

  // The session-file lookup names the transcript of the id on the record
  // (#18139), so a fresh conversation must be launched under that same id.
  it("starts a fresh conversation under the id it records", async () => {
    const { deps, invoke } = launchDeps();

    await spawnHostAssistant(PROJECT, spec, deps);

    const payload = spawned(invoke);
    const id = String(payload.agentSessionId);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(String(payload.command)).toMatch(new RegExp(`--session-id '?${id}'?(\\s|$)`));
  });
});

describe("agent.listAvailable with no frontend", () => {
  /** A host check that observed every registered agent, as one does. */
  const everyAgent = (states: Record<string, AgentAvailabilityState>) => ({
    ...Object.fromEntries(
      listedAgentIds(getEffectiveRegistry()).map((id): [string, AgentAvailabilityState] => [
        id,
        "missing",
      ])
    ),
    ...states,
  });

  it("reports the registry with the host's own probe", async () => {
    const { deps } = makeDeps();
    const getAvailability = vi.fn(async (_options?: { wait?: boolean }) => ({
      availability: { claude: "ready" as const },
      checkedAt: 5_000,
    }));
    deps.agents.getAvailability = getAvailability;

    const result = await executeViewlessAction(request("agent.listAvailable", undefined), deps);

    // An ordinary listing waits for a first check when none has published.
    expect(getAvailability).toHaveBeenCalledWith({ wait: true });

    const listing = (
      result as {
        result: { checkedAt: number | null; agents: Array<{ id: string; launchable?: boolean }> };
      }
    ).result;
    expect(listing.checkedAt).toBe(5_000);
    expect(listing).not.toHaveProperty("recheckError");
    expect(listing.agents.find((agent) => agent.id === "claude")).toMatchObject({
      launchable: true,
      source: "built-in",
    });
  });

  // #18466: the host's own check, started after the call.
  it("waits for a recheck and reports what it found", async () => {
    const { deps } = makeDeps();
    let found: Awaited<ReturnType<typeof deps.agents.getAvailability>> = {
      availability: everyAgent({}),
      checkedAt: 5_000,
    };
    deps.agents.getAvailability = async () => found;
    deps.agents.recheckAvailability = vi.fn(async () => {
      await Promise.resolve();
      found = { availability: everyAgent({ claude: "unauthenticated" }), checkedAt: 9_000 };
    });

    const result = await executeViewlessAction(
      request("agent.listAvailable", { recheck: true }),
      deps
    );

    expect(deps.agents.recheckAvailability).toHaveBeenCalledTimes(1);
    expect((result as { result: unknown }).result).not.toHaveProperty("recheckError");
    expect((result as { result: unknown }).result).toMatchObject({
      checkedAt: 9_000,
      agents: expect.arrayContaining([
        expect.objectContaining({ id: "claude", installed: true, launchable: true }),
      ]),
    });
  });

  it("keeps the earlier result and its time when the recheck fails", async () => {
    const { deps } = makeDeps();
    const getAvailability = vi.fn(async (_options?: { wait?: boolean }) => ({
      availability: { claude: "missing" as const },
      checkedAt: 5_000,
    }));
    deps.agents.getAvailability = getAvailability;
    deps.agents.recheckAvailability = async () => {
      throw new Error("CLI detection isn't available");
    };

    const result = await executeViewlessAction(
      request("agent.listAvailable", { recheck: true }),
      deps
    );

    expect((result as { result: unknown }).result).toMatchObject({
      recheckError: "CLI detection isn't available",
      checkedAt: 5_000,
    });
    // A first check would be the one the recheck gave up on.
    expect(getAvailability).toHaveBeenCalledWith({ wait: false });
  });

  it("refuses a recheck that isn't a boolean", async () => {
    const { deps } = makeDeps();
    deps.agents.recheckAvailability = vi.fn(async () => {});

    const result = await executeViewlessAction(
      request("agent.listAvailable", { recheck: "yes" }),
      deps
    );

    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
    expect(deps.agents.recheckAvailability).not.toHaveBeenCalled();
  });

  it("reports this machine's toolbar pins, not the agent settings (#14702)", async () => {
    const { deps } = makeDeps();
    deps.agents.getAvailability = async () => ({
      availability: { claude: "ready", gemini: "missing", codex: "ready" },
      checkedAt: 5_000,
    });
    deps.agents.getToolbarPins = async () => ({ gemini: true, codex: false });

    const result = await executeViewlessAction(request("agent.listAvailable", undefined), deps);

    const agents = (
      result as {
        result: { agents: Array<{ id: string; pinned?: boolean; toolbarVisible?: boolean }> };
      }
    ).result.agents;
    const byId = (id: string) => agents.find((agent) => agent.id === id);
    expect(byId("gemini")).toMatchObject({ pinned: true, toolbarVisible: true });
    expect(byId("codex")).toMatchObject({ pinned: false, toolbarVisible: false });
    expect(byId("claude")).not.toHaveProperty("pinned");
    expect(byId("claude")).toMatchObject({ toolbarVisible: true });
  });
});
