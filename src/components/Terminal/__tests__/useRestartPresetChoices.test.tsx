// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { DEFAULT_AGENT_SETTINGS } from "@shared/types";
import { useRestartPresetChoices } from "../restartOnPresetChoices";

vi.mock("@/hooks/useCodexQuota", () => ({ useCodexQuota: () => ({ profiles: undefined }) }));

describe("useRestartPresetChoices — presets a plugin ships (#18545)", () => {
  afterEach(() => {
    clearPluginAgentRegistryForTests();
    useAgentSettingsStore.setState({ settings: DEFAULT_AGENT_SETTINGS });
  });

  it("lists them once the plugin loads, credited to it, beside the person's own", () => {
    useAgentSettingsStore.setState({
      settings: {
        ...DEFAULT_AGENT_SETTINGS,
        agents: { "acme-agent": { customPresets: [{ id: "mine", name: "Mine" }] } },
      },
    });
    const { result } = renderHook(() => useRestartPresetChoices("acme-agent", undefined, true));
    act(() =>
      registerPluginAgents(
        "acme.plugin",
        [
          {
            id: "acme-agent",
            name: "Acme",
            command: "acme",
            color: "#3366ff",
            iconId: "terminal",
            presets: [{ id: "fast", name: "Fast" }],
          },
        ],
        undefined,
        "Acme"
      )
    );
    expect(result.current.map(({ id, hint }) => [id, hint])).toEqual([
      ["mine", undefined],
      ["fast", "From Acme"],
    ]);
  });
});
