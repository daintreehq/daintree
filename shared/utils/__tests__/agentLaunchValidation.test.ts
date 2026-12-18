import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "../../config/pluginAgentRegistry.js";
import type { PluginAgentContribution } from "../../types/plugin.js";
import {
  launchConversationSelectorRefusal,
  launchPromptFormRefusal,
  launchPromptModeRefusal,
} from "../agentLaunchValidation.js";

function register(initialPromptForm?: PluginAgentContribution["initialPromptForm"]) {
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
}

const TERMINATED = {
  interactive: { args: ["--", "{prompt}"] },
  headless: { args: ["--print", "--", "{prompt}"] },
};
const FLAGS = ["--thinking", "high", "--no-tools"];

describe("launchPromptFormRefusal (#18469)", () => {
  afterEach(() => clearPluginAgentRegistryForTests());

  describe("with a form that ends options before the prompt", () => {
    beforeEach(() => register(TERMINATED));

    it.each<[string, Parameters<typeof launchPromptFormRefusal>[1]]>([
      ["an interactive launch", { prompt: "READY", agentLaunchFlags: FLAGS }],
      [
        "a launch that leaves the mode unset",
        { prompt: "READY", interactive: undefined, agentLaunchFlags: FLAGS },
      ],
      ["a headless launch", { prompt: "READY", interactive: false, agentLaunchFlags: FLAGS }],
      [
        "a prompt that starts with a hyphen",
        { prompt: "-v is the flag to check", agentLaunchFlags: FLAGS },
      ],
      ["flags mixed with empty ones", { prompt: "READY", agentLaunchFlags: ["", "--no-tools"] }],
    ])("refuses caller flags on %s", (_label, launch) => {
      const refusal = launchPromptFormRefusal("hermes", launch);
      expect(refusal).toMatch(/^Hermes's \w+ prompt form holds "--"/);
      expect(refusal).toMatch(/terminal\.sendCommand/);
    });

    it("names the mode whose form holds the terminator", () => {
      expect(
        launchPromptFormRefusal("hermes", { prompt: "READY", agentLaunchFlags: FLAGS })
      ).toMatch(/interactive prompt form/);
      expect(
        launchPromptFormRefusal("hermes", {
          prompt: "READY",
          interactive: false,
          agentLaunchFlags: FLAGS,
        })
      ).toMatch(/headless prompt form/);
    });

    it("names neither the prompt nor the flags", () => {
      const refusal = launchPromptFormRefusal("hermes", {
        prompt: "secret-prompt-text",
        agentLaunchFlags: ["--token", "secret-flag-value"],
      });
      expect(refusal).toBeDefined();
      expect(refusal).not.toMatch(/secret-prompt-text|secret-flag-value|--token/);
    });

    it.each([
      ["no caller flags", { prompt: "READY" }],
      ["an empty flag list", { prompt: "READY", agentLaunchFlags: [] }],
      ["only empty flags, which the launch drops", { prompt: "READY", agentLaunchFlags: [""] }],
      ["no prompt", { agentLaunchFlags: FLAGS }],
      ["a blank prompt, which the launch drops", { prompt: " \t\n", agentLaunchFlags: FLAGS }],
    ])("allows %s", (_label, launch) => {
      expect(launchPromptFormRefusal("hermes", launch)).toBeUndefined();
    });
  });

  it("refuses a form that ends with the terminator after the prompt", () => {
    register({
      interactive: { args: ["{prompt}", "--"] },
      headless: { args: ["{prompt}", "--"] },
    });
    expect(
      launchPromptFormRefusal("hermes", { prompt: "READY", agentLaunchFlags: FLAGS })
    ).toBeDefined();
  });

  it("refuses only in the mode whose form holds the terminator", () => {
    register({
      interactive: { args: ["--query", "{prompt}"] },
      headless: { args: ["--print", "--", "{prompt}"] },
    });
    expect(
      launchPromptFormRefusal("hermes", { prompt: "READY", agentLaunchFlags: FLAGS })
    ).toBeUndefined();
    expect(
      launchPromptFormRefusal("hermes", {
        prompt: "READY",
        interactive: true,
        agentLaunchFlags: FLAGS,
      })
    ).toBeUndefined();
    expect(
      launchPromptFormRefusal("hermes", {
        prompt: "READY",
        interactive: false,
        agentLaunchFlags: FLAGS,
      })
    ).toMatch(/headless prompt form/);
  });

  it("allows caller flags behind a positional prompt with no terminator", () => {
    register();
    expect(
      launchPromptFormRefusal("hermes", { prompt: "READY", agentLaunchFlags: FLAGS })
    ).toBeUndefined();
  });

  it("allows caller flags on a built-in agent", () => {
    expect(
      launchPromptFormRefusal("claude", { prompt: "READY", agentLaunchFlags: FLAGS })
    ).toBeUndefined();
  });
});

describe("launchConversationSelectorRefusal (#18512)", () => {
  afterEach(() => clearPluginAgentRegistryForTests());

  function registerPi(resume: NonNullable<PluginAgentContribution["resume"]>) {
    registerPluginAgents("acme.pi", [
      {
        id: "pi",
        name: "Pi",
        command: "pi",
        color: "#3366ff",
        iconId: "claude",
        resume,
      },
    ]);
  }

  type Resume = NonNullable<PluginAgentContribution["resume"]>;
  const piResume = (overrides: Partial<Extract<Resume, { kind: "session-id" }>> = {}): Resume => ({
    kind: "session-id",
    args: ["--session-id", "{sessionId}"],
    assignSessionIdArgs: ["--session-id", "{sessionId}"],
    resumeLatestArgs: ["--continue"],
    ...overrides,
  });

  describe("for an agent whose assigning args reopen the session", () => {
    beforeEach(() => registerPi(piResume()));

    it.each([
      ["the selector alone", ["--continue"]],
      ["the selector among other flags", ["--no-banner", "--continue", "--thinking", "high"]],
      ["the selector beside empty flags", ["", "--continue"]],
    ])("refuses %s", (_label, agentLaunchFlags) => {
      const refusal = launchConversationSelectorRefusal("pi", {
        agentLaunchFlags,
      });
      expect(refusal).toMatch(/continue its latest conversation \(--continue\)/);
      expect(refusal).toMatch(/assigned its own session id/);
    });

    it.each<[string, string[] | undefined]>([
      ["no flags", undefined],
      ["empty flags", ["", ""]],
      ["unrelated flags", ["--no-banner", "--thinking", "high"]],
      ["the selector only after --", ["--no-banner", "--", "--continue"]],
      ["a fused form the agent never declared", ["--continue=true"]],
      ["the selector inside another word", ["--continue-on-error"]],
    ])("allows %s", (_label, agentLaunchFlags) => {
      expect(launchConversationSelectorRefusal("pi", { agentLaunchFlags })).toBeUndefined();
    });

    it("matches a multiword selector only as one run", () => {
      registerPi(piResume({ resumeLatestArgs: ["--resume", "latest"] }));
      expect(
        launchConversationSelectorRefusal("pi", {
          agentLaunchFlags: ["--no-banner", "--resume", "latest"],
        })
      ).toMatch(/\(--resume latest\)/);
      expect(
        launchConversationSelectorRefusal("pi", {
          agentLaunchFlags: ["--resume", "--profile", "latest"],
        })
      ).toBeUndefined();
    });
  });

  it("allows the selector for an agent whose assigning args differ from its resume args", () => {
    registerPi(piResume({ args: ["--resume", "{sessionId}"] }));
    expect(
      launchConversationSelectorRefusal("pi", {
        agentLaunchFlags: ["--continue"],
      })
    ).toBeUndefined();
  });

  it("allows the selector for an agent that assigns no id", () => {
    registerPi(piResume({ assignSessionIdArgs: undefined }));
    expect(
      launchConversationSelectorRefusal("pi", {
        agentLaunchFlags: ["--continue"],
      })
    ).toBeUndefined();
  });

  it("leaves Claude's --continue to the CLI, which can fork it into the assigned id", () => {
    expect(
      launchConversationSelectorRefusal("claude", {
        agentLaunchFlags: ["--continue", "--fork-session"],
      })
    ).toBeUndefined();
  });
});

describe("launchPromptModeRefusal (#18536)", () => {
  afterEach(() => clearPluginAgentRegistryForTests());

  const FORM = { args: ["--task", "{prompt}"] };

  it("refuses a prompt in a declined interactive mode and lets headless take it", () => {
    register({ interactive: { supported: false }, headless: FORM });
    for (const launch of [{ prompt: "Fix it" }, { prompt: "Fix it", interactive: true }]) {
      const refusal = launchPromptModeRefusal("hermes", launch);
      expect(refusal).toContain("'hermes'");
      expect(refusal).toContain("interactive mode");
      expect(refusal).toContain("interactive: false");
    }
    expect(
      launchPromptModeRefusal("hermes", { prompt: "Fix it", interactive: false })
    ).toBeUndefined();
  });

  it("refuses a prompt in a declined headless mode and lets interactive take it", () => {
    register({ interactive: FORM, headless: { supported: false } });
    const refusal = launchPromptModeRefusal("hermes", { prompt: "Fix it", interactive: false });
    expect(refusal).toContain("'hermes'");
    expect(refusal).toContain("headless mode");
    expect(refusal).toContain("interactive: true");
    expect(launchPromptModeRefusal("hermes", { prompt: "Fix it" })).toBeUndefined();
  });

  it("offers no other mode when both are declined", () => {
    register({ interactive: { supported: false }, headless: { supported: false } });
    for (const interactive of [true, false]) {
      const refusal = launchPromptModeRefusal("hermes", { prompt: "Fix it", interactive });
      expect(refusal).toContain("without a prompt");
      expect(refusal).not.toContain("interactive:");
    }
  });

  it("lets a launch with a blank prompt through in a declined mode", () => {
    register({ interactive: { supported: false }, headless: { supported: false } });
    for (const prompt of [undefined, "", "  \n "]) {
      expect(launchPromptModeRefusal("hermes", { prompt })).toBeUndefined();
      expect(launchPromptModeRefusal("hermes", { prompt, interactive: false })).toBeUndefined();
    }
  });

  it("refuses nothing for an agent that declares no prompt form, or a built-in", () => {
    register();
    for (const interactive of [true, false]) {
      expect(launchPromptModeRefusal("hermes", { prompt: "Fix it", interactive })).toBeUndefined();
      expect(launchPromptModeRefusal("claude", { prompt: "Fix it", interactive })).toBeUndefined();
    }
  });

  it("leaves the -- refusal to a declined mode's launch alone", () => {
    register({ interactive: { supported: false }, headless: FORM });
    expect(
      launchPromptFormRefusal("hermes", { prompt: "READY", agentLaunchFlags: FLAGS })
    ).toBeUndefined();
  });
});
