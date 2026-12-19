import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAgentDisplayTitle,
  getEffectiveAgentConfig,
  setUserRegistry,
} from "../../config/agentRegistry.js";
import {
  buildLaunchCommandFromFlags,
  stripAssignedSessionIdArgs,
  type AgentSettings,
} from "../../types/agentSettings.js";
import type { PluginAgentContribution } from "../../types/plugin.js";
import { buildAgentLaunchPlan, type AgentLaunchPlanInput } from "../agentLaunchPlan.js";
import { describeLaunchAccount } from "../agentAccounts.js";
import { settleLaunchPreset } from "../agentPresets.js";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "../../config/pluginAgentRegistry.js";

function input(overrides: Partial<AgentLaunchPlanInput> = {}): AgentLaunchPlanInput {
  return {
    agentId: "claude",
    agentConfig: getEffectiveAgentConfig("claude"),
    isAgent: true,
    worktreeId: "/repo-wt/a",
    settings: null,
    ccrPresets: undefined,
    projectPresets: undefined,
    presetInventory: { ccr: true, project: true },
    options: undefined,
    shellDialect: "posix",
    resolveBaseCommand: (command) => command,
    getCliDetail: async () => undefined,
    getClipboardDirectory: async () => "/tmp/daintree-clipboard",
    ...overrides,
  };
}

function settingsWith(entry: Record<string, unknown>): AgentSettings {
  return { agents: { claude: entry } } as unknown as AgentSettings;
}

const PRESETS = [
  { id: "global", name: "Global", env: { WHO: "global" } },
  { id: "scoped", name: "Scoped", env: { WHO: "scoped" } },
];

describe("buildAgentLaunchPlan", () => {
  it("prefers the worktree's saved preset over the agent default", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          presetId: "global",
          worktreePresets: { "/repo-wt/a": "scoped" },
          customPresets: PRESETS,
        }),
      })
    );

    expect(plan.preset?.id).toBe("scoped");
    expect(plan.env).toEqual({ WHO: "scoped" });
    expect(plan.title).toBe("Claude [Scoped]");
    expect(plan.titleMode).toBe("custom");
  });

  it("falls back to the agent default when the worktree's pick is gone, and reports the stale slot first", async () => {
    const events: string[] = [];
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          presetId: "global",
          worktreePresets: { "/repo-wt/a": "deleted" },
          customPresets: PRESETS,
        }),
        onStalePreset: (scope) => events.push(`stale:${scope}`),
        getCliDetail: async () => {
          events.push("probe");
          return undefined;
        },
      })
    );

    expect(plan.preset?.id).toBe("global");
    // Cleared before the probe's await, so a selection made meanwhile survives.
    expect(events).toEqual(["stale:worktree", "probe"]);
  });

  it("reports a stale agent-level default", async () => {
    const onStalePreset = vi.fn();
    await buildAgentLaunchPlan(
      input({
        settings: settingsWith({ presetId: "deleted", customPresets: PRESETS }),
        onStalePreset,
      })
    );

    expect(onStalePreset).toHaveBeenCalledExactlyOnceWith("agent");
  });

  it("drops a saved Vibe Plan default, whose agent Vibe 3 removed, instead of launching it (#15568)", async () => {
    const onStalePreset = vi.fn();
    const plan = await buildAgentLaunchPlan(
      input({
        agentId: "mistral",
        agentConfig: getEffectiveAgentConfig("mistral"),
        settings: { agents: { mistral: { presetId: "plan" } } } as unknown as AgentSettings,
        onStalePreset,
      })
    );

    expect(plan.preset).toBeUndefined();
    expect(plan.command).toBeDefined();
    expect(plan.command).not.toContain("--agent");
    expect(onStalePreset).toHaveBeenCalledExactlyOnceWith("agent");
  });

  describe("a preset whose inventory hasn't loaded (#15025)", () => {
    const TEAM = { id: "team", name: "Team", env: { WHO: "team" } };

    it("refuses before any fallback, cleanup or probe while the project's presets are unread", async () => {
      const onStalePreset = vi.fn();
      const getCliDetail = vi.fn(async () => undefined);
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            presetId: "global",
            worktreePresets: { "/repo-wt/a": "team" },
            customPresets: PRESETS,
          }),
          presetInventory: { ccr: true, project: false },
          onStalePreset,
          getCliDetail,
        })
      );

      expect(plan.unloadedPresetId).toBe("team");
      expect(plan.command).toBeUndefined();
      expect(plan.preset).toBeUndefined();
      expect(onStalePreset).not.toHaveBeenCalled();
      expect(getCliDetail).not.toHaveBeenCalled();
    });

    it("resolves the same pick once the project's presets have loaded", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ worktreePresets: { "/repo-wt/a": "team" } }),
          projectPresets: [TEAM],
        })
      );

      expect(plan.unloadedPresetId).toBeUndefined();
      expect(plan.preset?.id).toBe("team");
      expect(plan.env).toEqual({ WHO: "team" });
    });

    it("holds an explicitly requested id the unread inventory might still hold", async () => {
      const plan = await buildAgentLaunchPlan(
        input({ options: { presetId: "team" }, presetInventory: { ccr: true, project: false } })
      );

      expect(plan.unloadedPresetId).toBe("team");
    });

    it("waits on unread CCR routes only for a CCR id", async () => {
      const onStalePreset = vi.fn();
      const unread = { ccr: false, project: true };
      const ccrPick = await buildAgentLaunchPlan(
        input({ settings: settingsWith({ presetId: "ccr-opus" }), presetInventory: unread })
      );
      const customPick = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ presetId: "user-gone", customPresets: PRESETS }),
          presetInventory: unread,
          onStalePreset,
        })
      );

      expect(ccrPick.unloadedPresetId).toBe("ccr-opus");
      expect(customPick.unloadedPresetId).toBeUndefined();
      expect(onStalePreset).toHaveBeenCalledExactlyOnceWith("agent");
    });

    it("holds a stale worktree pick whose agent-default fallback is still unread", async () => {
      const onStalePreset = vi.fn();
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            presetId: "ccr-opus",
            worktreePresets: { "/repo-wt/a": "user-gone" },
          }),
          presetInventory: { ccr: false, project: true },
          onStalePreset,
        })
      );

      expect(plan.unloadedPresetId).toBe("ccr-opus");
      expect(onStalePreset).not.toHaveBeenCalled();
    });

    it("holds a CCR match that an unread project preset of the same id would outrank", async () => {
      const opus = { id: "ccr-opus", name: "CCR: Opus", env: { WHO: "ccr" } };
      const unread = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ presetId: "ccr-opus" }),
          ccrPresets: [opus],
          presetInventory: { ccr: true, project: false },
        })
      );
      const loaded = await buildAgentLaunchPlan(
        input({ settings: settingsWith({ presetId: "ccr-opus" }), ccrPresets: [opus] })
      );

      expect(unread.unloadedPresetId).toBe("ccr-opus");
      expect(loaded.preset?.id).toBe("ccr-opus");
    });

    it("judges a custom entry by the merge, so an invalid one can't vouch for a CCR match", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            presetId: "ccr-opus",
            customPresets: [{ id: "ccr-opus", name: "" }],
          }),
          ccrPresets: [{ id: "ccr-opus", name: "CCR: Opus" }],
          presetInventory: { ccr: true, project: false },
        })
      );

      expect(plan.unloadedPresetId).toBe("ccr-opus");
    });

    it("holds a built-in registry match while the project's presets could still outrank it", async () => {
      const mistral = (project: boolean) =>
        buildAgentLaunchPlan(
          input({
            agentId: "mistral",
            agentConfig: getEffectiveAgentConfig("mistral"),
            settings: {
              agents: { mistral: { presetId: "accept-edits" } },
            } as unknown as AgentSettings,
            presetInventory: { ccr: true, project },
          })
        );

      expect((await mistral(false)).unloadedPresetId).toBe("accept-edits");
      expect((await mistral(true)).preset?.id).toBe("accept-edits");
    });

    it("never holds a custom match, which nothing unread can outrank", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ presetId: "global", customPresets: PRESETS }),
          presetInventory: { ccr: false, project: false },
        })
      );

      expect(plan.unloadedPresetId).toBeUndefined();
      expect(plan.preset?.id).toBe("global");
    });

    it("doesn't wait on the saved fallback for an explicit pick that is really gone", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            presetId: "ccr-opus",
            worktreePresets: { "/repo-wt/a": "user-gone" },
          }),
          options: { presetId: "user-gone" },
          presetInventory: { ccr: false, project: true },
        })
      );

      expect(plan.unloadedPresetId).toBeUndefined();
      expect(plan.preset).toBeUndefined();
    });

    it("uses a fallback that is already on hand while CCR is still unread", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            presetId: "ccr-opus",
            worktreePresets: { "/repo-wt/a": "user-gone" },
          }),
          ccrPresets: [{ id: "ccr-opus", name: "CCR: Opus" }],
          presetInventory: { ccr: false, project: true },
        })
      );

      expect(plan.unloadedPresetId).toBeUndefined();
      expect(plan.preset?.id).toBe("ccr-opus");
    });

    it("never holds a launch that asks for no preset", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ presetId: "team" }),
          options: { presetId: null },
          presetInventory: { ccr: false, project: false },
        })
      );

      expect(plan.unloadedPresetId).toBeUndefined();
      expect(plan.command).toBeDefined();
    });
  });

  it("launches the bare agent for an explicit null, ignoring every saved pick", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({ presetId: "global", customPresets: PRESETS }),
        options: { presetId: null },
      })
    );

    expect(plan.preset).toBeUndefined();
    expect(plan.title).toBe("Claude");
    expect(plan.titleMode).toBeUndefined();
  });

  it("launches the bare agent from a worktree saved as null while other worktrees inherit (#15054)", async () => {
    const onStalePreset = vi.fn();
    const settings = settingsWith({
      presetId: "global",
      worktreePresets: { "/repo-wt/a": null },
      customPresets: PRESETS,
    });

    const bare = await buildAgentLaunchPlan(input({ settings, onStalePreset }));
    expect(bare.preset).toBeUndefined();
    expect(bare.env).toBeUndefined();
    expect(bare.title).toBe("Claude");
    // A deliberate bare pick is not a vanished preset.
    expect(onStalePreset).not.toHaveBeenCalled();

    const inheriting = await buildAgentLaunchPlan(
      input({ settings, worktreeId: "/repo-wt/b", onStalePreset })
    );
    expect(inheriting.preset?.id).toBe("global");
  });

  describe("with a registry default preset", () => {
    const AGENT_ID = "registry-default-agent";
    afterEach(() => setUserRegistry({}));

    it("keeps the registry default out of a worktree saved as null", async () => {
      const config = {
        ...getEffectiveAgentConfig("claude")!,
        id: AGENT_ID,
        name: "Registry Agent",
        presets: [{ id: "registry", name: "Registry", env: { WHO: "registry" } }],
        defaultPresetId: "registry",
      };
      setUserRegistry({ [AGENT_ID]: config });
      const launch = (worktreeId: string) =>
        buildAgentLaunchPlan(
          input({
            agentId: AGENT_ID,
            agentConfig: config,
            worktreeId,
            settings: {
              agents: { [AGENT_ID]: { worktreePresets: { "/repo-wt/a": null } } },
            },
          })
        );

      // An inheriting worktree with nothing saved gets the registry default...
      expect((await launch("/repo-wt/b")).preset?.id).toBe("registry");
      // ...and the worktree that chose the bare agent does not.
      const bare = await launch("/repo-wt/a");
      expect(bare.preset).toBeUndefined();
      expect(bare.env).toBeUndefined();
    });
  });

  it("lets an explicitly named preset override a worktree saved as null", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          presetId: "global",
          worktreePresets: { "/repo-wt/a": null },
          customPresets: PRESETS,
        }),
        options: { presetId: "scoped" },
      })
    );

    expect(plan.preset?.id).toBe("scoped");
  });

  describe("a Vibe launch that asks for a model (#15569)", () => {
    const vibe = (options: AgentLaunchPlanInput["options"]) =>
      buildAgentLaunchPlan(
        input({ agentId: "mistral", agentConfig: getEffectiveAgentConfig("mistral"), options })
      );

    it("claims no model for an interactive launch, whose command can't select one", async () => {
      const plan = await vibe({ modelId: "devstral-small", prompt: "Fix the bug" });

      expect(plan.command).not.toContain("--model");
      expect(plan.launchFlags).not.toContain("--model");
      expect(plan.modelId).toBeUndefined();
      expect(plan.title).toBe("Mistral Vibe");
    });

    it("selects and records the model for a headless run, but never persists it for replay", async () => {
      const plan = await vibe({
        modelId: "devstral-small",
        prompt: "Fix the bug",
        interactive: false,
      });

      expect(plan.command).toContain("--model devstral-small --prompt");
      expect(plan.modelId).toBe("devstral-small");
      expect(plan.title).toBe("Mistral Vibe (Small)");
      expect(plan.launchFlags).not.toContain("--model");
    });

    it("keeps a caller's own --model on a headless run's command, not in its replay flags", async () => {
      const plan = await vibe({
        prompt: "Fix the bug",
        interactive: false,
        agentLaunchFlags: ["--model", "devstral-2", "--agent", "auto-approve"],
      });

      expect(plan.command).toContain("--model devstral-2");
      expect(plan.launchFlags).toEqual(["--trust", "--agent", "auto-approve"]);
      expect(plan.callerLaunchFlags).toEqual(["--agent", "auto-approve"]);
    });

    it("claims no model for a headless launch with no prompt, which runs interactive", async () => {
      const plan = await vibe({ modelId: "devstral-small", prompt: "  ", interactive: false });

      expect(plan.command).not.toContain("--model");
      expect(plan.modelId).toBeUndefined();
    });

    it("leaves other agents' interactive model selection as it was", async () => {
      const plan = await buildAgentLaunchPlan(input({ options: { modelId: "opus" } }));

      expect(plan.command).toContain("--model opus");
      expect(plan.launchFlags).toEqual(expect.arrayContaining(["--model", "opus"]));
      expect(plan.modelId).toBe("opus");
    });
  });

  describe("a model only the runtime catalog lists (#16783)", () => {
    const CATALOG = {
      models: [{ id: "gpt-5.5", name: "GPT-5.5 (Codex)", shortLabel: "GPT-5.5" }],
    };
    const codex = (
      options: AgentLaunchPlanInput["options"],
      overrides: Partial<AgentLaunchPlanInput> = {}
    ) =>
      buildAgentLaunchPlan(
        input({
          agentId: "codex",
          agentConfig: getEffectiveAgentConfig("codex"),
          options,
          ...overrides,
        })
      );

    it("titles a Codex launch with the model's short label, left unpinned", async () => {
      const getModelCatalog = vi.fn().mockResolvedValue(CATALOG);

      const plan = await codex({ modelId: "gpt-5.5" }, { getModelCatalog });

      expect(plan.title).toBe("Codex (GPT-5.5)");
      expect(plan.titleMode).toBeUndefined();
      expect(plan.modelId).toBe("gpt-5.5");
      expect(getModelCatalog).toHaveBeenCalledWith("codex");
    });

    it("stamps the preset after the model, as a bundled model's title is", async () => {
      const plan = await codex(
        { modelId: "gpt-5.5" },
        {
          getModelCatalog: async () => CATALOG,
          settings: {
            agents: { codex: { presetId: "fast", customPresets: [{ id: "fast", name: "Fast" }] } },
          } as unknown as AgentSettings,
        }
      );

      expect(plan.title).toBe("Codex (GPT-5.5) [Fast]");
      expect(plan.titleMode).toBe("custom");
    });

    it("keeps the bare agent name for an id the catalog doesn't list, or a catalog that fails", async () => {
      expect(
        (await codex({ modelId: "gpt-4-gone" }, { getModelCatalog: async () => CATALOG })).title
      ).toBe("Codex");
      expect(
        (
          await codex(
            { modelId: "gpt-5.5" },
            { getModelCatalog: () => Promise.reject(new Error("catalog unavailable")) }
          )
        ).title
      ).toBe("Codex");
      expect((await codex({ modelId: "gpt-5.5" })).title).toBe("Codex");
    });

    it("never reads the catalog when a caller's name wins or the model is bundled", async () => {
      const getModelCatalog = vi.fn().mockResolvedValue(CATALOG);

      const named = await codex({ modelId: "gpt-5.5", name: "Review API" }, { getModelCatalog });
      const bundled = await buildAgentLaunchPlan(
        input({ options: { modelId: "opus" }, getModelCatalog })
      );

      expect(named.title).toBe("Review API");
      expect(named.titleMode).toBe("custom");
      expect(bundled.title).toBe(getAgentDisplayTitle("claude", "opus"));
      expect(getModelCatalog).not.toHaveBeenCalled();
    });
    it("reads the catalog when the caller's name sanitizes to nothing", async () => {
      const getModelCatalog = vi.fn().mockResolvedValue(CATALOG);

      const plan = await codex({ modelId: "gpt-5.5", name: " \u0007 " }, { getModelCatalog });

      expect(plan.title).toBe("Codex (GPT-5.5)");
      expect(getModelCatalog).toHaveBeenCalledWith("codex");
    });

    it("never reads the catalog for a preset whose own title is stamped verbatim", async () => {
      const getModelCatalog = vi.fn().mockResolvedValue(CATALOG);

      const plan = await codex(
        { modelId: "gpt-5.5" },
        {
          getModelCatalog,
          settings: {
            agents: {
              codex: {
                presetId: "review",
                customPresets: [{ id: "review", name: "Review", displayTitle: "Code review" }],
              },
            },
          } as unknown as AgentSettings,
        }
      );

      expect(plan.title).toBe("Code review");
      expect(getModelCatalog).not.toHaveBeenCalled();
    });
  });

  it("layers the caller's environment over the agent's and the preset's", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          presetId: "global",
          customPresets: PRESETS,
          globalEnv: { BASE: "1", WHO: "agent" },
        }),
        options: { env: { WHO: "caller" } },
      })
    );

    expect(plan.env).toEqual({ BASE: "1", WHO: "caller" });
  });

  it("appends the caller's flags last, and records them apart for resume", async () => {
    const plan = await buildAgentLaunchPlan(
      input({ options: { agentLaunchFlags: ["--model", "opus"] } })
    );

    expect(plan.command?.endsWith("--model opus")).toBe(true);
    expect(plan.launchFlags?.slice(-2)).toEqual(["--model", "opus"]);
    expect(plan.callerLaunchFlags).toEqual(["--model", "opus"]);
  });

  it("doesn't name Kiro's chat twice when the caller's flags lead with it (#18473)", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        agentId: "kiro",
        agentConfig: getEffectiveAgentConfig("kiro"),
        options: { agentLaunchFlags: ["chat", "--trust-all-tools"] },
      })
    );

    expect(plan.command).toBe("kiro-cli chat --trust-all-tools");
    expect(plan.callerLaunchFlags).toEqual(["--trust-all-tools"]);
    expect(plan.launchFlags).toEqual(["--trust-all-tools"]);

    const bare = await buildAgentLaunchPlan(
      input({
        agentId: "kiro",
        agentConfig: getEffectiveAgentConfig("kiro"),
        options: { agentLaunchFlags: ["chat"] },
      })
    );
    expect(bare.command).toBe("kiro-cli chat");
    expect(bare.callerLaunchFlags).toBeUndefined();
  });

  it("launches a multi-word preset element as one argument, as its resume flags replay it (#15638)", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          presetId: "prompted",
          customPresets: [
            { id: "prompted", name: "Prompted", args: ["--system-prompt", "two words"] },
          ],
        }),
      })
    );

    expect(plan.command).toContain("--system-prompt 'two words'");
    expect(plan.launchFlags).toEqual(["--system-prompt", "two words"]);
    expect(stripAssignedSessionIdArgs(plan.command!, "claude")).toBe(
      buildLaunchCommandFromFlags("claude", "claude", plan.launchFlags!)
    );
  });

  it("mints a fresh session id per launch and runs the command it was resolved to", async () => {
    const resolveBaseCommand = vi.fn(() => "'/opt/claude'");
    const first = await buildAgentLaunchPlan(input({ resolveBaseCommand }));
    const second = await buildAgentLaunchPlan(input({ resolveBaseCommand }));

    expect(first.command?.startsWith("'/opt/claude'")).toBe(true);
    expect(first.assignedSessionId).toEqual(expect.any(String));
    expect(first.assignedSessionId).not.toBe(second.assignedSessionId);
  });

  it("pins a caller's name as the title, with control characters stripped", async () => {
    const plan = await buildAgentLaunchPlan(input({ options: { name: "Claude:\n tests\x1b" } }));

    expect(plan.title).toBe("Claude: tests");
    expect(plan.titleMode).toBe("custom");
  });

  it("plans nothing to run for a plain terminal", async () => {
    const plan = await buildAgentLaunchPlan(
      input({ agentId: "terminal", agentConfig: undefined, isAgent: false })
    );

    expect(plan.command).toBeUndefined();
    expect(plan.assignedSessionId).toBeUndefined();
    expect(plan.title).toBe("Terminal");
  });
});

describe("inline-only launches (#16356)", () => {
  it("launches grok inline from settings an older build saved with alt screen chosen", async () => {
    const settings = {
      agents: {
        grok: {
          inlineMode: "off",
          presetId: "old",
          customPresets: [{ id: "old", name: "Old", inlineMode: false, env: { WHO: "old" } }],
        },
      },
      globalUseAltScreen: true,
    } as unknown as AgentSettings;
    const plan = await buildAgentLaunchPlan(
      input({ agentId: "grok", agentConfig: getEffectiveAgentConfig("grok"), settings })
    );

    expect(plan.command?.split(" ")).toContain("--no-alt-screen");
    expect(plan.command).not.toContain("--fullscreen");
    expect(plan.launchFlags).toContain("--no-alt-screen");
    expect(plan.launchFlags).not.toContain("--fullscreen");
    // The preset still applies everything else it sets.
    expect(plan.env).toMatchObject({ WHO: "old" });
  });
});

describe("a plugin agent's declared prompt form (#16404)", () => {
  afterEach(() => clearPluginAgentRegistryForTests());

  function plan(
    options: AgentLaunchPlanInput["options"],
    initialPromptForm?: PluginAgentContribution["initialPromptForm"]
  ) {
    registerPluginAgents("acme.agents", [
      {
        id: "hermes",
        name: "Hermes",
        command: "hermes",
        color: "#3366ff",
        iconId: "claude",
        ...(initialPromptForm ? { initialPromptForm } : {}),
      },
    ]);
    return buildAgentLaunchPlan(
      input({
        agentId: "hermes",
        agentConfig: getEffectiveAgentConfig("hermes"),
        options,
        settings: { agents: {} } as unknown as AgentSettings,
      })
    );
  }

  const FORM = {
    interactive: { args: ["--query", "{prompt}"] },
    headless: { args: ["--print", "{prompt}"] },
  };

  it("launches with the prompt after the flag for the launch's mode, kept out of the replayed flags", async () => {
    const interactive = await plan({ prompt: "Fix it" }, FORM);
    expect(interactive.command).toBe("hermes --query 'Fix it'");
    expect(interactive.launchFlags).toEqual([]);

    const headless = await plan({ prompt: "Fix it", interactive: false }, FORM);
    expect(headless.command).toBe("hermes --print 'Fix it'");
    expect(headless.launchFlags).toEqual([]);
  });

  it("still hands the prompt over positionally when the agent declares no form", async () => {
    expect((await plan({ prompt: "Fix it" })).command).toBe("hermes 'Fix it'");
    expect((await plan({ prompt: "Fix it", interactive: false })).command).toBe("hermes 'Fix it'");
  });

  it("adds nothing of the form to a launch with no prompt", async () => {
    expect((await plan({}, FORM)).command).toBe("hermes");
  });

  // Why the docs warn against ending a form on `--` for an agent launched with
  // caller flags: they land after the form, as they do after a positional prompt.
  it("appends a caller's flags after the form", async () => {
    const result = await plan({ prompt: "Fix it", agentLaunchFlags: ["--model", "fast"] }, FORM);
    expect(result.command).toBe("hermes --query 'Fix it' --model fast");
    expect(result.launchFlags).toEqual(["--model", "fast"]);
  });
});

describe("a plugin agent's declared permission-bypass args (#16374)", () => {
  afterEach(() => clearPluginAgentRegistryForTests());

  async function plan(entry: Record<string, unknown>, globalSkipPermissions: boolean) {
    registerPluginAgents("acme.agents", [
      {
        id: "hermes",
        name: "Hermes",
        command: "hermes",
        color: "#3366ff",
        iconId: "claude",
        permissionBypassArgs: ["--approval", "never"],
      },
    ]);
    return buildAgentLaunchPlan(
      input({
        agentId: "hermes",
        agentConfig: getEffectiveAgentConfig("hermes"),
        settings: {
          agents: { hermes: { customPresets: PRESETS, ...entry } },
          globalSkipPermissions,
        } as unknown as AgentSettings,
      })
    );
  }

  it("launches and records them when the global switch is on", async () => {
    const result = await plan({}, true);
    expect(result.command).toBe("hermes --approval 'never'");
    expect(result.launchFlags).toEqual(["--approval", "never"]);
  });

  it("leaves them off when the global switch is off", async () => {
    const result = await plan({}, false);
    expect(result.command).toBe("hermes");
    expect(result.launchFlags).toEqual([]);
  });

  it("honours an agent setting of 'off' over the global switch", async () => {
    const result = await plan({ dangerousMode: "off" }, true);
    expect(result.command).toBe("hermes");
    expect(result.launchFlags).toEqual([]);
  });

  it("honours a preset of 'off' over the global switch", async () => {
    const result = await plan(
      { presetId: "veto", customPresets: [{ id: "veto", name: "Veto", dangerousMode: "off" }] },
      true
    );
    expect(result.preset?.id).toBe("veto");
    expect(result.command).toBe("hermes");
    expect(result.launchFlags).toEqual([]);
  });
});

describe("accounts (#16040)", () => {
  const COMPANY = { id: "company", name: "Company", configDir: "/Users/me/.claude-company" };
  const PERSONAL = { id: "personal", name: "Personal", configDir: "/Users/me/.claude-personal" };

  it("sets the account's folder after the preset's env, so the account wins for its own variable", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({
          accounts: [COMPANY],
          accountId: "company",
          presetId: "zai",
          customPresets: [
            {
              id: "zai",
              name: "Z.ai",
              env: { ANTHROPIC_BASE_URL: "https://api.z.ai", CLAUDE_CONFIG_DIR: "/legacy" },
            },
          ],
        }),
        options: { env: { DAINTREE_MCP_TOKEN: "t", claude_config_dir: "/caller" } },
      })
    );

    expect(plan.account?.id).toBe("company");
    expect(plan.preset?.id).toBe("zai");
    expect(plan.env).toEqual({
      ANTHROPIC_BASE_URL: "https://api.z.ai",
      DAINTREE_MCP_TOKEN: "t",
      CLAUDE_CONFIG_DIR: COMPANY.configDir,
    });
  });

  it("prefers the worktree's account over the agent's, and the caller's over both", async () => {
    const settings = settingsWith({
      accounts: [COMPANY, PERSONAL],
      accountId: "personal",
      worktreeAccounts: { "/repo-wt/a": "company" },
    });

    const scoped = await buildAgentLaunchPlan(input({ settings }));
    expect(scoped.account?.id).toBe("company");

    const elsewhere = await buildAgentLaunchPlan(input({ settings, worktreeId: "/repo-wt/b" }));
    expect(elsewhere.account?.id).toBe("personal");

    const requested = await buildAgentLaunchPlan(
      input({ settings, options: { accountId: "personal" } })
    );
    expect(requested.account?.id).toBe("personal");
    expect(requested.env?.CLAUDE_CONFIG_DIR).toBe(PERSONAL.configDir);
  });

  it("launches on the default login for an explicit null and for a worktree saved as null", async () => {
    const settings = settingsWith({
      accounts: [COMPANY],
      accountId: "company",
      worktreeAccounts: { "/repo-wt/a": null },
    });

    const scoped = await buildAgentLaunchPlan(input({ settings }));
    expect(scoped.account).toBeUndefined();
    expect(scoped.env?.CLAUDE_CONFIG_DIR).toBeUndefined();

    const explicit = await buildAgentLaunchPlan(
      input({ settings, worktreeId: "/repo-wt/b", options: { accountId: null } })
    );
    expect(explicit.account).toBeUndefined();
  });

  it("refuses a launch whose account is gone instead of running it on another login", async () => {
    const getCliDetail = vi.fn(async () => undefined);
    const plan = await buildAgentLaunchPlan(
      input({
        settings: settingsWith({ accounts: [COMPANY], accountId: "removed" }),
        getCliDetail,
      })
    );

    expect(plan.missingAccountId).toBe("removed");
    expect(plan.command).toBeUndefined();
    expect(plan.env).toBeUndefined();
    expect(getCliDetail).not.toHaveBeenCalled();
  });

  describe("a preset's pinned account (#16133)", () => {
    const pinnedPresets = [
      { id: "work", name: "Work", accountId: "company", env: { CLAUDE_CONFIG_DIR: "/legacy" } },
      { id: "plain", name: "Plain" },
    ];

    it("launches the preset on its pin over the agent's default, the account's folder last", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            accounts: [COMPANY, PERSONAL],
            accountId: "personal",
            presetId: "work",
            customPresets: pinnedPresets,
          }),
        })
      );

      expect(plan.preset?.id).toBe("work");
      expect(plan.account?.id).toBe("company");
      expect(plan.env).toEqual({ CLAUDE_CONFIG_DIR: COMPANY.configDir });
    });

    it("yields the pin to the launch's choice and to the worktree's", async () => {
      const settings = settingsWith({
        accounts: [COMPANY, PERSONAL],
        presetId: "work",
        customPresets: pinnedPresets,
        worktreeAccounts: { "/repo-wt/a": "personal", "/repo-wt/c": null },
      });

      const worktree = await buildAgentLaunchPlan(input({ settings }));
      expect(worktree.account?.id).toBe("personal");

      const defaultLogin = await buildAgentLaunchPlan(
        input({ settings, worktreeId: "/repo-wt/c" })
      );
      expect(defaultLogin.account).toBeUndefined();
      // The preset's own env is all that remains: no account folder is laid over it.
      expect(defaultLogin.env).toEqual({ CLAUDE_CONFIG_DIR: "/legacy" });

      const requested = await buildAgentLaunchPlan(
        input({ settings, worktreeId: "/repo-wt/b", options: { accountId: "personal" } })
      );
      expect(requested.account?.id).toBe("personal");

      const pinned = await buildAgentLaunchPlan(input({ settings, worktreeId: "/repo-wt/b" }));
      expect(pinned.account?.id).toBe("company");
    });

    // The listing's worktree answer (#17079) has to be the account this very
    // plan launches on, across every step that can choose it.
    it.each([
      ["the worktree's pick", { presetId: "work", worktreeAccounts: { "/repo-wt/a": "personal" } }],
      ["the worktree's CLI login", { presetId: "work", worktreeAccounts: { "/repo-wt/a": null } }],
      ["the agent preset's pin", { accountId: "personal", presetId: "work" }],
      ["a worktree preset's pin", { worktreePresets: { "/repo-wt/a": "work" } }],
      [
        "the pin after a stale worktree preset",
        { presetId: "work", worktreePresets: { "/repo-wt/a": "deleted" } },
      ],
      ["the agent's default", { accountId: "personal", presetId: "plain" }],
      [
        "a worktree's bare CLI over a pinned default",
        { presetId: "work", worktreePresets: { "/repo-wt/a": null } },
      ],
      ["the CLI's login", {}],
    ])("lists the account a plain launch uses: %s", async (_label, choices) => {
      const settings = settingsWith({
        accounts: [COMPANY, PERSONAL],
        customPresets: pinnedPresets,
        ...choices,
      });
      const plan = await buildAgentLaunchPlan(input({ settings }));
      const entry = settings.agents.claude ?? {};
      const settled = settleLaunchPreset("claude", entry, "/repo-wt/a", undefined);

      expect(settled.preset?.id).toBe(plan.preset?.id);
      expect(describeLaunchAccount(entry, "/repo-wt/a", settled.preset).accountId).toBe(
        plan.account?.id ?? null
      );
    });

    it("reads the pin of the preset the launch settled on, after a stale worktree pick falls back", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            accounts: [COMPANY],
            presetId: "work",
            worktreePresets: { "/repo-wt/a": "deleted" },
            customPresets: pinnedPresets,
          }),
        })
      );

      expect(plan.preset?.id).toBe("work");
      expect(plan.account?.id).toBe("company");
    });

    it("leaves the pin out of a launch of another preset or of the bare agent", async () => {
      const settings = settingsWith({
        accounts: [COMPANY, PERSONAL],
        accountId: "personal",
        presetId: "work",
        customPresets: pinnedPresets,
      });

      const plain = await buildAgentLaunchPlan(input({ settings, options: { presetId: "plain" } }));
      expect(plain.account?.id).toBe("personal");

      const bare = await buildAgentLaunchPlan(input({ settings, options: { presetId: null } }));
      expect(bare.account?.id).toBe("personal");
    });

    it("refuses a launch whose pinned account is gone, before probing the CLI", async () => {
      const getCliDetail = vi.fn(async () => undefined);
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({
            accounts: [COMPANY],
            accountId: "company",
            presetId: "gone-pin",
            customPresets: [{ id: "gone-pin", name: "Gone", accountId: "removed" }],
          }),
          getCliDetail,
        })
      );

      expect(plan.missingAccountId).toBe("removed");
      expect(plan.command).toBeUndefined();
      expect(plan.env).toBeUndefined();
      expect(getCliDetail).not.toHaveBeenCalled();
    });

    it("takes no pin from a repository's preset", async () => {
      const plan = await buildAgentLaunchPlan(
        input({
          settings: settingsWith({ accounts: [COMPANY], presetId: "shared" }),
          projectPresets: [{ id: "shared", name: "Shared", accountId: "company" }],
        })
      );

      expect(plan.preset?.id).toBe("shared");
      expect(plan.account).toBeUndefined();
      expect(plan.missingAccountId).toBeUndefined();
    });
  });

  it("ignores accounts for an agent whose CLI can't hold one per launch", async () => {
    const plan = await buildAgentLaunchPlan(
      input({
        agentId: "cursor",
        agentConfig: getEffectiveAgentConfig("cursor"),
        settings: {
          agents: { cursor: { accounts: [COMPANY], accountId: "company" } },
        } as unknown as AgentSettings,
      })
    );

    expect(plan.missingAccountId).toBeUndefined();
    expect(plan.account).toBeUndefined();
  });
});
