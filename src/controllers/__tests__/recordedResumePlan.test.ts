import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/agentLaunchCommand", () => ({
  getCurrentLaunchCliDetail: vi.fn(async () => undefined),
  resolveAgentLaunchBaseCommand: (registryCommand: string) => registryCommand,
}));

import { planRecordedResume, viewHoldsPreset } from "../recordedResumePlan";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useProjectStore } from "@/store/projectStore";

beforeEach(() => {
  useAgentSettingsStore.setState({
    isInitialized: true,
    settings: {
      agents: {
        claude: {
          presetId: "worker",
          customPresets: [
            {
              id: "worker",
              name: "Worker",
              env: { ANTHROPIC_BASE_URL: "https://worker" },
            },
            {
              id: "sub",
              name: "Subscription",
              env: {
                ANTHROPIC_BASE_URL: "https://sub",
                DAINTREE_MCP_TOKEN: "from-preset",
              },
              args: ["--model", "preset-model"],
            },
          ],
        },
      },
    },
  } as never);
  useCcrPresetsStore.setState({
    isInitialized: true,
    ccrPresetsByAgent: {},
  } as never);
  useProjectPresetsStore.setState({
    hydratedProjectId: "p1",
    presetsByAgent: {},
  });
  useProjectStore.setState({
    currentProject: { id: "p1", path: "/repo" },
  } as never);
});

const assistantEnv = { DAINTREE_MCP_TOKEN: "session" };

describe("planRecordedResume (#18600)", () => {
  it("builds the resume on the preset it ran on, under the assistant's own env and model", async () => {
    const plan = await planRecordedResume(
      "claude",
      { presetId: "sub" },
      assistantEnv,
      ["--model", "assistant-model"],
      "p1"
    );

    expect(plan).toMatchObject({ preset: { id: "sub" }, presetSource: "custom" });
    expect(plan?.env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://sub",
      DAINTREE_MCP_TOKEN: "session",
    });
    const flags = plan?.launchFlags ?? [];
    expect(flags).toContain("preset-model");
    expect(flags[flags.lastIndexOf("--model") + 1]).toBe("assistant-model");
  });

  it("keeps a conversation that ran on no preset off the agent's default", async () => {
    const plan = await planRecordedResume("claude", { presetId: null }, assistantEnv, [], "p1");

    expect(plan).not.toBeNull();
    expect(plan?.preset).toBeUndefined();
    expect(plan?.env).not.toHaveProperty("ANTHROPIC_BASE_URL");
  });

  it("builds nothing when this view has no such preset", async () => {
    await expect(
      planRecordedResume("claude", { presetId: "deleted" }, assistantEnv, [], "p1")
    ).resolves.toBeNull();
  });

  it("matches the host's preset only from the same source, in the same workspace", async () => {
    useProjectPresetsStore.setState({
      hydratedProjectId: "p1",
      presetsByAgent: { claude: [{ id: "team", name: "Team" }] },
    });
    const holds = (source: "custom" | "project", workspace = "p1") =>
      viewHoldsPreset("claude", { presetId: "team", source }, workspace);

    await expect(holds("project")).resolves.toBe(true);
    await expect(holds("custom")).resolves.toBe(false);
    await expect(holds("project", "p2")).resolves.toBe(false);
  });
});
