import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  setWorktreePathIndexAccessor,
  resetStoreAccessorsForTesting,
} from "@/store/storeAccessors";
import type { PanelInstance, PtyPanelData } from "@shared/types/panel";
import type { AddPanelOptions } from "@/store/slices/panelRegistry/types";
import type { BrowserPanelOptions, DevPreviewPanelOptions } from "@shared/types/addPanelOptions";

// The launch executable comes from this view's CLI detection, which these tests
// don't load: stand it in directly.
vi.mock("@/utils/agentLaunchCommand", () => ({
  resolveCurrentAgentLaunchBaseCommand: vi.fn(async () => undefined),
  getCurrentLaunchCliDetail: vi.fn(async () => undefined),
  resolveAgentLaunchBaseCommand: vi.fn((registryCommand: string) => registryCommand),
  rebaseToCurrentAgentLaunch: vi.fn(async (command: string) => command),
}));

vi.mock("@/clients", () => ({
  agentSettingsClient: {
    get: vi.fn(),
  },
  systemClient: {
    getTmpDir: vi.fn().mockResolvedValue("/tmp"),
  },
}));

vi.mock("@shared/types", async () => {
  const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
  return {
    ...actual,
    generateAgentCommand: vi.fn(
      (_cmd: string, _entry: unknown, agentId: string) => `generated-${agentId}-command`
    ),
    buildAgentLaunchFlags: vi.fn((_entry: unknown, _agentId: string, options?: unknown) => {
      const presetArgs = (options as { presetArgs?: string[] } | undefined)?.presetArgs ?? [];
      return [...presetArgs];
    }),
  };
});

const getMergedPresetMock = vi.hoisted(() => vi.fn());

vi.mock("@/config/agents", () => ({
  isRegisteredAgent: vi.fn((id: string) => id === "claude" || id === "gemini"),
  getAgentConfig: vi.fn((id: string) =>
    id === "claude"
      ? { command: "claude-cmd", name: "Claude" }
      : id === "gemini"
        ? { command: "gemini-cmd", name: "Gemini" }
        : undefined
  ),
  getMergedPreset: (...args: unknown[]) => getMergedPresetMock(...args),
  // Pass-through sanitizer: in production this blocks PATH/LD_PRELOAD etc.,
  // but for these tests we just need it to return the input unchanged
  // (filtered to string values) so the service can merge globalEnv + presetEnv.
  sanitizeAgentEnv: (env: Record<string, unknown> | undefined) => {
    if (!env || typeof env !== "object") return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string") out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  },
}));

vi.mock("@/store/ccrPresetsStore", () => ({
  useCcrPresetsStore: {
    getState: vi.fn(() => ({ ccrPresetsByAgent: {} })),
  },
}));

vi.mock("@/store/projectPresetsStore", () => ({
  useProjectPresetsStore: {
    getState: vi.fn(() => ({ presetsByAgent: {} })),
  },
}));

afterEach(() => {
  resetStoreAccessorsForTesting();
});

function makePanel(overrides: Partial<PtyPanelData> | Partial<PanelInstance> = {}): PanelInstance {
  return {
    id: "panel-1",
    title: "Test Panel",
    location: "grid",
    kind: "terminal",
    cwd: "/home/user",
    ...overrides,
  } as PanelInstance;
}

describe("buildPanelSnapshotOptions", () => {
  let buildPanelSnapshotOptions: (panel: PanelInstance) => AddPanelOptions | null;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("../panelDuplicationService");
    buildPanelSnapshotOptions = mod.buildPanelSnapshotOptions;
  });

  it("copies base fields for a plain terminal", () => {
    const panel = makePanel({
      command: "bash",
      worktreeId: "wt-1",
      exitBehavior: "keep",
      isInputLocked: true,
      agentModelId: "opus",
      agentLaunchFlags: ["--flag"],
    });

    const result = buildPanelSnapshotOptions(panel);

    expect(result).toMatchObject({
      kind: "terminal",
      cwd: "/home/user",
      worktreeId: "wt-1",
      exitBehavior: "keep",
      isInputLocked: true,
      agentModelId: "opus",
      command: "bash",
    });
    // agentLaunchFlags should be a new array (deep copy)
    expect(result!.agentLaunchFlags).toEqual(["--flag"]);
    expect(result!.agentLaunchFlags).not.toBe((panel as PtyPanelData).agentLaunchFlags);
  });

  it("keeps the account a closed agent ran on, without the rest of its env (#18598)", () => {
    const result = buildPanelSnapshotOptions(
      makePanel({
        launchAgentId: "claude",
        command: "claude",
        agentAccountId: "personal",
        env: { CLAUDE_CONFIG_DIR: "/home/me/.claude-personal", OTHER: "1" },
      })
    );

    expect(result).toMatchObject({ agentAccountId: "personal" });
    expect((result as PtyPanelData).env).toEqual({
      CLAUDE_CONFIG_DIR: "/home/me/.claude-personal",
    });
  });

  it("drops a spent session-id flag so reopening a closed agent pane can launch", () => {
    // Assignment is one-shot (#11782): reopening with the id the closed pane
    // already used is rejected by the CLI, so the pane would come back dead.
    const sessionId = "4c5d6e7f-8a9b-4c1d-8e2f-3a4b5c6d7e8f";
    const panel = makePanel({
      launchAgentId: "claude",
      command: `claude --session-id '${sessionId}' --verbose`,
    });

    const result = buildPanelSnapshotOptions(panel);

    expect(result!.command).not.toContain("--session-id");
    expect(result!.command).not.toContain(sessionId);
    // Everything else about the launch still reopens as it was.
    expect(result!.command).toContain("--verbose");
  });

  it("carries the title ownership rung verbatim (reopen-last is a restore, not a copy)", () => {
    const locked = makePanel({ command: "bash", title: "My debug shell", titleMode: "user" });
    expect(buildPanelSnapshotOptions(locked)).toMatchObject({
      title: "My debug shell",
      titleMode: "user",
    });

    const pinned = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude-cmd",
      title: "Auth worker",
      titleMode: "custom",
    });
    expect(buildPanelSnapshotOptions(pinned)).toMatchObject({
      title: "Auth worker",
      titleMode: "custom",
    });
  });

  it("reopens a closed agent pane with its persona emoji (#16213)", () => {
    const agent = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude-cmd",
      title: "Auth worker",
      displayEmoji: "🦊",
    });
    expect(buildPanelSnapshotOptions(agent)?.displayEmoji).toBe("🦊");
    expect(
      buildPanelSnapshotOptions(makePanel({ command: "bash", displayEmoji: "🐚" }))?.displayEmoji
    ).toBe("🐚");
    expect(buildPanelSnapshotOptions(makePanel({ command: "bash" }))).not.toHaveProperty(
      "displayEmoji"
    );
  });

  it("does not include location in the snapshot", () => {
    const panel = makePanel({ location: "dock" });
    const result = buildPanelSnapshotOptions(panel);
    expect(result!.location).toBeUndefined();
  });

  it("includes kind-specific fields for browser panels", () => {
    const panel = makePanel({
      kind: "browser",
      browserUrl: "https://example.com",
      browserConsoleOpen: true,
    });
    const result = buildPanelSnapshotOptions(panel) as BrowserPanelOptions;
    expect(result.browserUrl).toBe("https://example.com");
    expect(result.browserConsoleOpen).toBe(true);
  });

  it("returns null for broken agent terminals (missing command)", () => {
    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: undefined,
    });
    expect(buildPanelSnapshotOptions(panel)).toBeNull();
  });

  it("returns a valid agent terminal snapshot when command and agentId are present", () => {
    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude --flag",
      agentModelId: "opus",
      agentLaunchFlags: ["--verbose"],
    });
    const result = buildPanelSnapshotOptions(panel);
    expect(result).toMatchObject({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude --flag",
      agentModelId: "opus",
      agentLaunchFlags: ["--verbose"],
    });
  });

  it("reopens with the launch record, since the stored command carries its prompt (#14592)", () => {
    const firstPrompt = { text: "Port the parser", via: "launch" as const, at: 1_000 };
    const reopened = buildPanelSnapshotOptions(
      makePanel({ launchAgentId: "claude", command: "claude 'Port the parser'", firstPrompt })
    );
    expect(reopened?.launchPrompt).toEqual(firstPrompt);

    const sent = buildPanelSnapshotOptions(
      makePanel({
        launchAgentId: "claude",
        command: "claude",
        firstPrompt: { text: "Port the parser", via: "send", at: 1_000 },
      })
    );
    expect(sent).not.toHaveProperty("launchPrompt");
  });

  it("keeps a recipe agent's required plugin tools on the reopened pane (#14096)", () => {
    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude",
      requiredPluginTools: ["acme.tools"],
    });
    expect(buildPanelSnapshotOptions(panel)?.requiredPluginTools).toEqual(["acme.tools"]);
  });
});

describe("panelDuplicationService", () => {
  let buildPanelDuplicateOptions: (
    panel: PanelInstance,
    location: "grid" | "dock"
  ) => Promise<AddPanelOptions>;

  beforeEach(async () => {
    vi.clearAllMocks();
    const { useProjectPresetsStore } = await import("@/store/projectPresetsStore");
    (useProjectPresetsStore.getState as ReturnType<typeof vi.fn>).mockReturnValue({
      presetsByAgent: {},
    });
    const mod = await import("../panelDuplicationService");
    buildPanelDuplicateOptions = mod.buildPanelDuplicateOptions;
  });

  it("copies base options for a plain terminal", async () => {
    const panel = makePanel({
      command: "bash",
      worktreeId: "wt-1",
      exitBehavior: "keep",
      isInputLocked: true,
    });

    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result).toMatchObject({
      kind: "terminal",
      cwd: "/home/user",
      worktreeId: "wt-1",
      location: "grid",
      exitBehavior: "keep",
      isInputLocked: true,
      command: "bash",
    });
  });

  it("gives a copy the source's persona emoji, agent or plain terminal (#16213)", async () => {
    const agent = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude-cmd",
      displayEmoji: "🦊",
    });
    expect((await buildPanelDuplicateOptions(agent, "grid")).displayEmoji).toBe("🦊");
    const plain = makePanel({ command: "bash", displayEmoji: "🐚" });
    expect((await buildPanelDuplicateOptions(plain, "grid")).displayEmoji).toBe("🐚");
  });

  it("uses target location rather than source location", async () => {
    const panel = makePanel({ location: "grid" });
    const result = await buildPanelDuplicateOptions(panel, "dock");
    expect(result.location).toBe("dock");
  });

  it("generates agent command for registered agents", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: { model: "opus" } },
    });

    const panel = makePanel({ kind: "terminal", launchAgentId: "claude", command: "old-cmd" });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.command).toBe("generated-claude-command");
  });

  it("duplicates and reopens a plugin recipe's agent on the env that names its settings (#18546)", async () => {
    const { buildPanelSnapshotOptions } = await import("../panelDuplicationService");
    const env = {
      ACME_BASE_URL: "https://api.acme.test",
      ACME_KEY: "${settings:apiKey}",
    };
    const settingsRecipe = {
      recipeId: "acme.provider",
      envNames: Object.keys(env),
    };
    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude",
      env,
      settingsRecipe,
    });
    expect(await buildPanelDuplicateOptions(panel, "grid")).toMatchObject({
      env,
      settingsRecipe,
    });
    expect(buildPanelSnapshotOptions(panel)).toMatchObject({
      env,
      settingsRecipe,
    });

    // Moved off the recipe's env by a preset switch since: nothing to resolve.
    const moved = { ...panel, env: { ACME_BASE_URL: "https://other.test" } };
    expect(buildPanelSnapshotOptions(moved)).not.toHaveProperty("settingsRecipe");
  });

  it("holds a duplicated recipe agent to the same required plugin tools (#14096)", async () => {
    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "old-cmd",
      requiredPluginTools: ["acme.tools"],
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.requiredPluginTools).toEqual(["acme.tools"]);
  });

  // #13046: settings rebuild the duplicate's flags, but the caller's own flags
  // have no setting behind them and ride last in both command and flags.
  it("carries the source's caller flags onto the rebuilt command and flags", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: { claude: {} } });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "old-cmd",
      agentLaunchFlags: ["--old", "--effort", "high"],
      callerLaunchFlags: ["--effort", "high"],
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.command).toBe("generated-claude-command --effort high");
    expect(result).toMatchObject({
      agentLaunchFlags: ["--effort", "high"],
      callerLaunchFlags: ["--effort", "high"],
    });
  });

  it("falls back to existing command when agent settings fetch fails", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("network error")
    );

    const panel = makePanel({ launchAgentId: "claude", command: "fallback-cmd" });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.command).toBe("fallback-cmd");
  });

  it("hands a copy that replays the stored command its launch record (#14592)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockRejectedValue(new Error("network error"));
    const firstPrompt = { text: "Port the parser", via: "launch" as const, at: 1_000 };

    const result = await buildPanelDuplicateOptions(
      makePanel({ launchAgentId: "claude", command: "claude 'Port the parser'", firstPrompt }),
      "grid"
    );

    expect(result.command).toBe("claude 'Port the parser'");
    expect(result.launchPrompt).toMatchObject({ text: "Port the parser", via: "launch" });
    expect(result.launchPrompt?.at).toBeGreaterThan(firstPrompt.at);
  });

  it("gives a copy rebuilt from settings no record, since it was never handed the prompt (#14592)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockResolvedValue({ agents: { claude: {} } });

    const result = await buildPanelDuplicateOptions(
      makePanel({
        launchAgentId: "claude",
        command: "claude 'Port the parser'",
        firstPrompt: { text: "Port the parser", via: "launch", at: 1_000 },
      }),
      "grid"
    );

    expect(result.command).toBe("generated-claude-command");
    expect(result).not.toHaveProperty("launchPrompt");
  });

  it("uses existing command for unregistered agents", async () => {
    const panel = makePanel({ launchAgentId: "custom-agent", command: "my-cmd" });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.command).toBe("my-cmd");
  });

  it("includes browserUrl for browser panels", async () => {
    const panel = makePanel({ kind: "browser", browserUrl: "https://example.com" });
    const result = (await buildPanelDuplicateOptions(panel, "grid")) as BrowserPanelOptions;

    expect(result.browserUrl).toBe("https://example.com");
    expect((result as unknown as Record<string, unknown>).devCommand).toBeUndefined();
  });

  it("includes devCommand and browserUrl for dev-preview panels", async () => {
    const panel = makePanel({
      kind: "dev-preview",
      devCommand: "npm run dev",
      browserUrl: "http://localhost:3000",
      devPreviewConsoleOpen: true,
    } as Partial<PanelInstance>);

    const result = (await buildPanelDuplicateOptions(panel, "grid")) as DevPreviewPanelOptions;

    expect(result.devCommand).toBe("npm run dev");
    expect(result.browserUrl).toBe("http://localhost:3000");
    expect(result.devPreviewConsoleOpen).toBe(true);
  });

  it("defaults kind to 'terminal' when panel.kind is undefined", async () => {
    const panel = makePanel({ kind: undefined });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.kind).toBe("terminal");
  });

  it("defaults cwd to empty string when panel.cwd is undefined", async () => {
    const panel = makePanel({ cwd: undefined });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.cwd).toBe("");
  });

  it("throws when duplicating agent terminal with missing command", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("settings unavailable")
    );

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "unknown-agent",
      command: undefined,
    });
    await expect(buildPanelDuplicateOptions(panel, "grid")).rejects.toThrow(
      /Cannot duplicate agent terminal.*command/
    );
  });

  it("duplicates without agent identity when launchAgentId is absent (plain terminal path)", async () => {
    const panel = makePanel({
      kind: "terminal",
      command: "claude --flag",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.kind).toBe("terminal");
    expect(result.launchAgentId).toBeUndefined();
    expect(result.command).toBe("claude --flag");
  });

  it("propagates preset env from resolveCommandForPanel into duplicate options", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "My Preset",
      env: { MY_VAR: "val", ANOTHER: "one" },
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toEqual({ MY_VAR: "val", ANOTHER: "one" });
  });

  it("has no env when preset has no env block", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue({ id: "user-abc", name: "No Env" });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toBeUndefined();
  });

  it("has no env when agentPresetId is absent", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: undefined,
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toBeUndefined();
  });

  // Regression: duplicating must carry forward the agent's globalEnv. The
  // previous implementation only propagated preset.env, so duplicates silently
  // ran against the default backend instead of the user-configured env (e.g.
  // ANTHROPIC_BASE_URL pointed at a proxy).
  it("merges agent globalEnv into duplicate options (not just preset env)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: {
        claude: {
          globalEnv: { ANTHROPIC_BASE_URL: "https://proxy.example.com" },
        },
      },
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: undefined,
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: "https://proxy.example.com" });
  });

  it("preset env overrides globalEnv on key conflict (mirrors useAgentLauncher)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: {
        claude: {
          globalEnv: { SHARED_KEY: "global-wins-when-no-preset", EXTRA: "globalExtra" },
        },
      },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "Preset",
      env: { SHARED_KEY: "preset-wins", PRESET_ONLY: "yes" },
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toEqual({
      EXTRA: "globalExtra",
      SHARED_KEY: "preset-wins",
      PRESET_ONLY: "yes",
    });
  });

  it("resolves project presets when duplicating a preset-backed agent terminal", async () => {
    const { agentSettingsClient } = await import("@/clients");
    const { useProjectPresetsStore } = await import("@/store/projectPresetsStore");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    (useProjectPresetsStore.getState as ReturnType<typeof vi.fn>).mockReturnValue({
      presetsByAgent: {
        claude: [
          {
            id: "team-blue",
            name: "Team Blue",
            color: "#3366ff",
            env: { TEAM_PROVIDER: "blue" },
            args: ["--provider", "blue"],
          },
        ],
      },
    });
    getMergedPresetMock.mockImplementation(
      (
        _agentId: string,
        presetId: string,
        _custom: unknown,
        _ccr: unknown,
        projectPresets?: Array<{ id: string }>
      ) => projectPresets?.find((preset) => preset.id === presetId)
    );

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "team-blue",
      agentPresetColor: "#old",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.env).toEqual({ TEAM_PROVIDER: "blue" });
    expect(result.agentPresetColor).toBe("#3366ff");
    expect(result.agentLaunchFlags).toEqual(["--provider", "blue"]);
  });

  // Regression: when a saved agentPresetId no longer resolves (deleted custom
  // preset, CCR route removed), we must not carry stale presetId/color/title
  // forward — otherwise a duplicated default-env panel will be mislabeled as
  // "Claude (Deleted)" and keep the blue swatch from the missing preset.
  it("clears stale preset fields when agentPresetId no longer resolves", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    // Simulate a deleted preset: agentPresetId is set, but getMergedPreset returns undefined.
    getMergedPresetMock.mockReturnValue(undefined);

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-deleted",
      agentPresetColor: "#ff00ff",
      title: "Claude (Deleted Preset)",
    });
    const result = (await buildPanelDuplicateOptions(panel, "grid")) as {
      agentPresetId?: string;
      agentPresetColor?: string;
      title?: string;
    };

    expect(result.agentPresetId).toBeUndefined();
    expect(result.agentPresetColor).toBeUndefined();
    expect(result.title).not.toContain("(Deleted");
  });

  // Ownership rung on duplicates: an explicit name stays pinned on the copy
  // (otherwise detection rewrites "X (copy)" back to the registry name), but
  // a user lock demotes to "custom" — the human named the source, not the copy.
  it("demotes a user-locked rung to custom on the copy", async () => {
    const panel = makePanel({ command: "bash", title: "My debug shell", titleMode: "user" });
    const result = await buildPanelDuplicateOptions(panel, "grid");
    expect(result.titleMode).toBe("custom");
  });

  it("keeps a custom rung pinned and leaves default unpinned on the copy", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });

    const pinned = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude-cmd",
      title: "Auth worker",
      titleMode: "custom",
    });
    expect((await buildPanelDuplicateOptions(pinned, "grid")).titleMode).toBe("custom");

    const unpinned = makePanel({ command: "bash", title: "Terminal" });
    expect((await buildPanelDuplicateOptions(unpinned, "grid")).titleMode).toBeUndefined();
  });

  it("drops the rung with the stale-preset strip (title fell back to the registry name)", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue(undefined);

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-deleted",
      title: "Claude (Deleted Preset)",
      titleMode: "custom",
    });
    expect((await buildPanelDuplicateOptions(panel, "grid")).titleMode).toBeUndefined();
  });
});

// ── adversarial: behavioral overrides must reach generateAgentCommand ─────────
// These tests assert on the arguments passed to the generateAgentCommand spy to
// prove that preset dangerousEnabled / customFlags / inlineMode / args are
// actually merged before the command is built.  Without these tests a silently
// ignored settings arg would hide the bug.

describe("adversarial: behavioral overrides flow to generateAgentCommand in duplication", () => {
  let buildPanelDuplicateOptions: (
    panel: PanelInstance,
    location: "grid" | "dock"
  ) => Promise<AddPanelOptions>;

  beforeEach(async () => {
    vi.clearAllMocks();
    const { useProjectPresetsStore } = await import("@/store/projectPresetsStore");
    (useProjectPresetsStore.getState as ReturnType<typeof vi.fn>).mockReturnValue({
      presetsByAgent: {},
    });
    const mod = await import("../panelDuplicationService");
    buildPanelDuplicateOptions = mod.buildPanelDuplicateOptions;
  });

  async function getGenerateAgentCommandSpy() {
    const mod = await import("@shared/types");
    return vi.mocked(mod.generateAgentCommand);
  }

  it("starts the source's command with the copy a launch starts now when settings can't be read", async () => {
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("IPC"));
    const { rebaseToCurrentAgentLaunch } = await import("@/utils/agentLaunchCommand");
    vi.mocked(rebaseToCurrentAgentLaunch).mockResolvedValueOnce("/chosen/claude --model opus");

    const result = await buildPanelDuplicateOptions(
      makePanel({ kind: "terminal", launchAgentId: "claude", command: "claude --model opus" }),
      "grid"
    );

    expect(rebaseToCurrentAgentLaunch).toHaveBeenCalledWith("claude --model opus", "claude");
    expect(result.command).toBe("/chosen/claude --model opus");
  });

  // A copy starts what a launch of its agent starts now, the chosen copy
  // included, not the bare registry command (#16399).
  it("starts the executable a launch of the agent starts now", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { resolveCurrentAgentLaunchBaseCommand } = await import("@/utils/agentLaunchCommand");
    vi.mocked(resolveCurrentAgentLaunchBaseCommand).mockResolvedValueOnce("/chosen/claude");
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({ agents: {} });

    await buildPanelDuplicateOptions(
      makePanel({ kind: "terminal", launchAgentId: "claude" }),
      "grid"
    );

    expect(resolveCurrentAgentLaunchBaseCommand).toHaveBeenCalledWith("claude");
    expect(spy.mock.calls.at(-1)?.[0]).toBe("/chosen/claude");
  });

  it("dangerousEnabled=true from preset overrides base false in effectiveEntry", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: { dangerousEnabled: false } },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "Dangerous",
      dangerousEnabled: true,
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    expect(spy).toHaveBeenCalled();
    const entry = spy.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.dangerousEnabled).toBe(true);
  });

  it("customFlags from preset overrides empty base in effectiveEntry", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: { customFlags: "" } },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "Flagged",
      customFlags: "--extra-flag",
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    const entry = spy.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.customFlags).toBe("--extra-flag");
  });

  it("never layers a preset's stored alt-screen choice onto effectiveEntry (#16356)", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: { inlineMode: true } },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "OldAltScreen",
      inlineMode: false,
      customFlags: "--kept",
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    const entry = spy.mock.calls[0]![1] as Record<string, unknown>;
    // The agent's own stored value rides along untouched and unread; the
    // preset's is never baked over it.
    expect(entry.inlineMode).toBe(true);
    // Everything else the preset sets still applies.
    expect(entry.customFlags).toBe("--kept");
  });

  it("preset.dangerousEnabled=undefined does NOT clobber base true (undefined guard)", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: { dangerousEnabled: true } },
    });
    getMergedPresetMock.mockReturnValue({ id: "user-abc", name: "NoOverride" });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    const entry = spy.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.dangerousEnabled).toBe(true);
  });

  it("preset.args are passed as presetArgs element by element (#15638)", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "WithArgs",
      args: ["--verbose", "--trace"],
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    const opts = spy.mock.calls[0]![3] as Record<string, unknown>;
    expect(opts.presetArgs).toEqual(["--verbose", "--trace"]);
  });

  it("duplicates a multi-word preset element as one argument in both the command and its launch flags (#15638)", async () => {
    const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
    const mod = await import("@shared/types");
    vi.mocked(mod.generateAgentCommand).mockImplementationOnce(actual.generateAgentCommand);
    vi.mocked(mod.buildAgentLaunchFlags).mockImplementationOnce(actual.buildAgentLaunchFlags);
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue({
      id: "user-abc",
      name: "Prompted",
      args: ["--system-prompt", "two words"],
    });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    const result = await buildPanelDuplicateOptions(panel, "grid");

    expect(result.command).toContain("--system-prompt 'two words'");
    expect(result.agentLaunchFlags).toEqual(["--system-prompt", "two words"]);
    expect(actual.stripAssignedSessionIdArgs(result.command!, "claude")).toBe(
      actual.buildLaunchCommandFromFlags("claude-cmd", "claude", result.agentLaunchFlags!)
    );
  });

  it("presetArgs is undefined when preset has no args", async () => {
    const spy = await getGenerateAgentCommandSpy();
    const { agentSettingsClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agents: { claude: {} },
    });
    getMergedPresetMock.mockReturnValue({ id: "user-abc", name: "NoArgs" });

    const panel = makePanel({
      kind: "terminal",
      launchAgentId: "claude",
      agentPresetId: "user-abc",
    });
    await buildPanelDuplicateOptions(panel, "grid");

    const opts = spy.mock.calls[0]![3] as Record<string, unknown>;
    expect(opts.presetArgs).toBeUndefined();
  });
});

describe("inherited worktree cwd resolution (#11854)", () => {
  const stalePath = "/worktrees/source";
  const filedPath = "/worktrees/destination";
  const filedId = "wt-destination";

  let resolveInheritedPanelCwd: (panel: { cwd?: string; worktreeId?: string }) => string;
  let buildPanelSnapshotOptions: (panel: PanelInstance) => AddPanelOptions | null;
  let buildPanelDuplicateOptions: (
    panel: PanelInstance,
    location: "grid" | "dock"
  ) => Promise<AddPanelOptions>;
  let indexReads = 0;

  beforeEach(async () => {
    vi.clearAllMocks();
    indexReads = 0;
    const { agentSettingsClient, systemClient } = await import("@/clients");
    (agentSettingsClient.get as ReturnType<typeof vi.fn>).mockResolvedValue({ agents: {} });
    (systemClient.getTmpDir as ReturnType<typeof vi.fn>).mockResolvedValue("/tmp");
    const { useCcrPresetsStore } = await import("@/store/ccrPresetsStore");
    (useCcrPresetsStore.getState as ReturnType<typeof vi.fn>).mockReturnValue({
      ccrPresetsByAgent: {},
    });
    const { useProjectPresetsStore } = await import("@/store/projectPresetsStore");
    (useProjectPresetsStore.getState as ReturnType<typeof vi.fn>).mockReturnValue({
      presetsByAgent: {},
    });
    const mod = await import("../panelDuplicationService");
    resolveInheritedPanelCwd = mod.resolveInheritedPanelCwd;
    buildPanelSnapshotOptions = mod.buildPanelSnapshotOptions;
    buildPanelDuplicateOptions = mod.buildPanelDuplicateOptions;
  });

  // Counting reads is what separates "returned the inherited cwd because the
  // index said so" from "never consulted the index at all".
  function useIndex(entries: Array<[string, string]> | null): void {
    setWorktreePathIndexAccessor(() => {
      indexReads += 1;
      return entries === null ? null : new Map(entries);
    });
  }

  describe("resolveInheritedPanelCwd", () => {
    it("reroots a launch root that belongs to a different worktree", () => {
      useIndex([
        [filedId, filedPath],
        ["wt-source", stalePath],
      ]);

      expect(resolveInheritedPanelCwd({ cwd: stalePath, worktreeId: filedId })).toBe(filedPath);
    });

    it("keeps a subdirectory of the filed worktree, which the user chose deliberately", () => {
      useIndex([[filedId, filedPath]]);
      const subdirectory = `${filedPath}/packages/api`;

      expect(resolveInheritedPanelCwd({ cwd: subdirectory, worktreeId: filedId })).toBe(
        subdirectory
      );
    });

    it("does not treat a sibling worktree whose path merely extends the filed one as inside it", () => {
      useIndex([
        [filedId, filedPath],
        ["wt-sibling", `${filedPath}-other`],
      ]);

      expect(resolveInheritedPanelCwd({ cwd: `${filedPath}-other/src`, worktreeId: filedId })).toBe(
        filedPath
      );
    });

    it("keeps a launch root that belongs to no known worktree, which no drag could produce", () => {
      useIndex([[filedId, filedPath]]);

      expect(resolveInheritedPanelCwd({ cwd: "/tmp/scratch", worktreeId: filedId })).toBe(
        "/tmp/scratch"
      );
    });

    it("adopts the filed worktree when the panel carries no launch root at all", () => {
      useIndex([[filedId, filedPath]]);

      expect(resolveInheritedPanelCwd({ cwd: undefined, worktreeId: filedId })).toBe(filedPath);
    });

    it("keeps the launch root when no view store is mounted", () => {
      useIndex(null);

      expect(resolveInheritedPanelCwd({ cwd: stalePath, worktreeId: filedId })).toBe(stalePath);
      expect(indexReads).toBeGreaterThan(0);
    });

    it("keeps the launch root when the filed worktree is no longer indexed", () => {
      useIndex([["wt-unrelated", "/worktrees/unrelated"]]);

      expect(resolveInheritedPanelCwd({ cwd: stalePath, worktreeId: filedId })).toBe(stalePath);
      expect(indexReads).toBeGreaterThan(0);
    });

    it("never consults the index for a worktree-less panel", () => {
      useIndex([[filedId, filedPath]]);

      expect(resolveInheritedPanelCwd({ cwd: stalePath, worktreeId: undefined })).toBe(stalePath);
      expect(indexReads).toBe(0);
    });
  });

  // Every kind whose cwd is a real spawn directory, so each of the changed
  // `cwd:` sites in the duplicate builder is distinguished.
  const spawningPanels: Array<[string, Partial<PanelInstance>]> = [
    ["agent terminal", { kind: "terminal", launchAgentId: "claude", command: "claude --flag" }],
    ["plain terminal", { kind: "terminal", command: "bash" }],
    ["dev-preview", { kind: "dev-preview", devCommand: "npm run dev" }],
  ];

  describe.each(spawningPanels)("buildPanelDuplicateOptions: %s", (_label, overrides) => {
    it("launches in the worktree it is filed under, not the source worktree", async () => {
      useIndex([
        [filedId, filedPath],
        ["wt-source", stalePath],
      ]);
      const panel = makePanel({ ...overrides, cwd: stalePath, worktreeId: filedId });

      const options = await buildPanelDuplicateOptions(panel, "grid");

      expect(options.cwd).toBe(filedPath);
      expect(options.cwd).not.toBe(stalePath);
      // The filing id is the input to the fix, never an output of it.
      expect(options.worktreeId).toBe(panel.worktreeId);
    });

    it("keeps a launch root already inside the filed worktree", async () => {
      useIndex([[filedId, filedPath]]);
      const subdirectory = `${filedPath}/packages/api`;
      const panel = makePanel({ ...overrides, cwd: subdirectory, worktreeId: filedId });

      expect((await buildPanelDuplicateOptions(panel, "grid")).cwd).toBe(subdirectory);
    });
  });

  describe.each(spawningPanels)("buildPanelSnapshotOptions: %s", (_label, overrides) => {
    it("leaves the trash-time launch root untouched for the reopen consumer to resolve", () => {
      useIndex([
        [filedId, filedPath],
        ["wt-source", stalePath],
      ]);
      const panel = makePanel({ ...overrides, cwd: stalePath, worktreeId: filedId });

      // Resolving here would freeze one answer into stored state; `terminal.duplicate`
      // re-resolves at reopen against a fresher index.
      expect(buildPanelSnapshotOptions(panel)?.cwd).toBe(stalePath);
      expect(indexReads).toBe(0);
    });
  });

  it("never resolves a directory for browser panels, which own none", async () => {
    useIndex([[filedId, filedPath]]);
    const panel = makePanel({
      kind: "browser",
      browserUrl: "https://example.com",
      cwd: stalePath,
      worktreeId: filedId,
    } as Partial<PanelInstance>);

    const options = await buildPanelDuplicateOptions(panel, "grid");

    expect(options.cwd).not.toBe(filedPath);
    expect(indexReads).toBe(0);
  });
});

// A duplicate rebuilds its launch from settings; the source pane's standing
// instruction came from its launch caller and has to be carried over (#12431).
describe("duplicating keeps the source pane's standing instruction", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getMergedPresetMock.mockReturnValue(undefined);
    // Back to the module mocks' defaults: no project presets, no saved settings.
    const { useProjectPresetsStore } = await import("@/store/projectPresetsStore");
    vi.mocked(useProjectPresetsStore.getState).mockReset();
    const { agentSettingsClient } = await import("@/clients");
    vi.mocked(agentSettingsClient.get).mockReset();
  });

  it("passes the captured pair to both the command and the persisted flags", async () => {
    const { buildPanelDuplicateOptions } = await import("../panelDuplicationService");
    const shared = await import("@shared/types");
    const pair = ["--append-system-prompt", "Infer the best option"];

    const options = await buildPanelDuplicateOptions(
      makePanel({
        kind: "terminal",
        launchAgentId: "claude",
        agentLaunchFlags: ["--model", "opus", ...pair],
      }),
      "grid"
    );

    expect(vi.mocked(shared.generateAgentCommand)).toHaveBeenCalledWith(
      "claude-cmd",
      expect.anything(),
      "claude",
      expect.objectContaining({ systemPromptArgs: pair })
    );
    expect(vi.mocked(shared.buildAgentLaunchFlags)).toHaveBeenCalledWith(
      expect.anything(),
      "claude",
      expect.objectContaining({ systemPromptArgs: pair })
    );
    expect(options).toMatchObject({ command: "generated-claude-command" });
  });

  it("passes no pair when the source pane had none", async () => {
    const { buildPanelDuplicateOptions } = await import("../panelDuplicationService");
    const shared = await import("@shared/types");

    await buildPanelDuplicateOptions(
      makePanel({ kind: "terminal", launchAgentId: "claude", agentLaunchFlags: ["--verbose"] }),
      "grid"
    );

    const options = vi.mocked(shared.generateAgentCommand).mock.calls[0]?.[3];
    expect(options?.systemPromptArgs).toEqual([]);
  });
});
