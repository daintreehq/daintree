import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "../../config/pluginAgentRegistry.js";
import type { PluginAgentContribution } from "../../types/plugin.js";
import { launchPromptFormRefusal } from "../agentLaunchValidation.js";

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
