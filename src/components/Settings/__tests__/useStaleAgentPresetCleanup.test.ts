// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { AgentPreset } from "@/config/agents";
import type { AgentSettings, AgentSettingsEntry } from "@shared/types";
import type { PresetInventoryState } from "@shared/utils/agentPresets";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import { useStaleAgentPresetCleanup } from "../useStaleAgentPresetCleanup";

const updateAgent =
  vi.fn<(agentId: string, updates: Partial<AgentSettingsEntry>) => Promise<void>>();
const onSettingsChange = vi.fn<() => void>();

const EMPTY: Record<string, AgentPreset[]> = {};

function settingsWith(presetId: string): AgentSettings {
  return { agents: { claude: { presetId } } };
}

function renderCleanup(presetId: string, presetInventory: PresetInventoryState) {
  const settings = settingsWith(presetId);
  return renderHook(
    ({ inventory, projectPresetsByAgent }) =>
      useStaleAgentPresetCleanup({
        agentId: "claude",
        settings,
        ccrPresetsByAgent: EMPTY,
        projectPresetsByAgent,
        presetInventory: inventory,
        updateAgent,
        onSettingsChange,
      }),
    { initialProps: { inventory: presetInventory, projectPresetsByAgent: EMPTY } }
  );
}

describe("useStaleAgentPresetCleanup (#15025)", () => {
  beforeEach(() => {
    updateAgent.mockReset().mockResolvedValue(undefined);
    onSettingsChange.mockReset();
  });

  it("keeps a pick the unread project presets could hold, then clears it once they load without it", async () => {
    const { rerender } = renderCleanup("team", { ccr: true, project: false });
    expect(updateAgent).not.toHaveBeenCalled();

    // Only the readiness flag moves: the empty map keeps its identity.
    rerender({ inventory: { ccr: true, project: true }, projectPresetsByAgent: EMPTY });
    await vi.waitFor(() => expect(onSettingsChange).toHaveBeenCalledOnce());
    expect(updateAgent).toHaveBeenCalledExactlyOnceWith("claude", { presetId: undefined });

    rerender({ inventory: { ccr: true, project: true }, projectPresetsByAgent: EMPTY });
    expect(updateAgent).toHaveBeenCalledOnce();
  });

  it("keeps a CCR pick until the routes have been read", async () => {
    const { rerender } = renderCleanup("ccr-opus", { ccr: false, project: true });
    expect(updateAgent).not.toHaveBeenCalled();

    rerender({ inventory: { ccr: true, project: true }, projectPresetsByAgent: EMPTY });
    await vi.waitFor(() =>
      expect(updateAgent).toHaveBeenCalledExactlyOnceWith("claude", { presetId: undefined })
    );
  });

  it("leaves a pick alone when its preset arrives with the load", () => {
    const { rerender } = renderCleanup("team", { ccr: true, project: false });

    rerender({
      inventory: { ccr: true, project: true },
      projectPresetsByAgent: { claude: [{ id: "team", name: "Team" }] },
    });

    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("keeps a pick whose agent's plugin isn't loaded (#18545)", async () => {
    const both = { ccr: true, project: true };
    const render = (agentId: string) =>
      renderHook(() =>
        useStaleAgentPresetCleanup({
          agentId,
          settings: { agents: { [agentId]: { presetId: "fast" } } },
          ccrPresetsByAgent: EMPTY,
          projectPresetsByAgent: EMPTY,
          presetInventory: both,
          updateAgent,
          onSettingsChange,
        })
      );
    render("acme-agent");
    expect(updateAgent).not.toHaveBeenCalled();

    const agent = {
      id: "acme-agent",
      name: "Acme",
      command: "acme",
      color: "#3366ff",
      iconId: "terminal",
    };
    try {
      registerPluginAgents("acme.plugin", [{ ...agent, presets: [{ id: "fast", name: "Fast" }] }]);
      render("acme-agent");
      expect(updateAgent).not.toHaveBeenCalled();

      // Nor is the person's own preset, which the plugin knows nothing of.
      renderHook(() =>
        useStaleAgentPresetCleanup({
          agentId: "acme-agent",
          settings: {
            agents: {
              "acme-agent": { presetId: "mine", customPresets: [{ id: "mine", name: "Mine" }] },
            },
          },
          ccrPresetsByAgent: EMPTY,
          projectPresetsByAgent: EMPTY,
          presetInventory: both,
          updateAgent,
          onSettingsChange,
        })
      );
      expect(updateAgent).not.toHaveBeenCalled();

      // Loaded again without the preset, the pick really is gone.
      registerPluginAgents("acme.plugin", [agent]);
      render("acme-agent");
      await vi.waitFor(() => expect(onSettingsChange).toHaveBeenCalledOnce());
      expect(updateAgent).toHaveBeenCalledExactlyOnceWith("acme-agent", { presetId: undefined });
    } finally {
      clearPluginAgentRegistryForTests();
    }
  });
});
