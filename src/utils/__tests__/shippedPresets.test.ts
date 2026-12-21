import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearPluginAgentRegistryForTests,
  registerPluginAgents,
} from "@shared/config/pluginAgentRegistry";
import { getEffectiveAgentConfig } from "@shared/config/agentRegistry";
import { getMergedPresetIdentities, getMergedPresets } from "@/config/agents";
import { resolveAgentRuntimeSettings } from "../agentRuntimeSettings";
import { shippedPresetsOf } from "../shippedPresets";

const AGENT = {
  id: "acme-agent",
  name: "Acme Agent",
  command: "acme",
  color: "#3366ff",
  iconId: "terminal",
};
const FAST = {
  id: "fast",
  name: "Fast",
  env: { ACME_MODE: "fast" },
  args: ["--small"],
};
const DEEP = { id: "deep", name: "Deep" };

function load(): void {
  registerPluginAgents("acme.plugin", [{ ...AGENT, presets: [FAST, DEEP] }], undefined, "Acme");
}

describe("presets a plugin ships (#18545)", () => {
  beforeEach(() => {
    clearPluginAgentRegistryForTests();
    load();
  });
  afterEach(() => clearPluginAgentRegistryForTests());

  it("list under the person's and the project's, which win on the same id", () => {
    const mine = [{ id: "fast", name: "My fast" }];
    const team = [{ id: "team", name: "Team" }];
    expect(getMergedPresetIdentities("acme-agent", mine, undefined, team)).toEqual([
      { id: "fast", name: "My fast", source: "custom" },
      { id: "team", name: "Team", source: "project" },
      { id: "deep", name: "Deep", source: "plugin" },
    ]);
    const config = getEffectiveAgentConfig("acme-agent");
    expect(shippedPresetsOf(config, mine, undefined, team)).toEqual({
      presets: [DEEP],
      label: "From Acme",
      pluginName: "Acme",
    });
  });

  it("give way to the project's preset of the same id, payload included", () => {
    const team = [{ id: "fast", name: "Team fast", env: { ACME_MODE: "team" } }];
    const config = getEffectiveAgentConfig("acme-agent");
    expect(shippedPresetsOf(config, undefined, undefined, team)?.presets).toEqual([DEEP]);
    const merged = getMergedPresets("acme-agent", undefined, undefined, team);
    expect(merged.find((preset) => preset.id === "fast")?.env).toEqual({ ACME_MODE: "team" });
  });

  it("stay in the group when the preset sharing their id is one a merge drops", () => {
    const broken = [{ id: "fast", name: "" }];
    const shipped = shippedPresetsOf(
      getEffectiveAgentConfig("acme-agent"),
      broken,
      undefined,
      undefined
    );
    const merged = getMergedPresets("acme-agent", broken);
    expect(shipped?.presets.map((preset) => preset.id)).toEqual(merged.map((preset) => preset.id));
  });

  it("give way to CCR routes, which replace the whole layer", () => {
    const config = getEffectiveAgentConfig("acme-agent");
    expect(shippedPresetsOf(config, undefined, [], undefined)).toBeUndefined();
    const route = [{ id: "ccr-a", name: "CCR: A" }];
    expect(shippedPresetsOf(config, undefined, route, undefined)).toBeUndefined();
    expect(getMergedPresets("acme-agent", undefined, [])).toEqual([]);
  });

  it("credit Daintree's own as built in", () => {
    const shipped = shippedPresetsOf(
      getEffectiveAgentConfig("mistral"),
      undefined,
      undefined,
      undefined
    );
    expect(shipped?.label).toBe("Built in");
    expect(shipped?.pluginName).toBeUndefined();
  });

  it("change a launch only once picked", () => {
    const entry = { globalEnv: { ACME_MODE: "agent", KEEP: "1" } };
    const bare = resolveAgentRuntimeSettings({ agentId: "acme-agent", entry });
    expect(bare.preset).toBeUndefined();
    expect(bare.env).toEqual(entry.globalEnv);

    const picked = resolveAgentRuntimeSettings({
      agentId: "acme-agent",
      presetId: "fast",
      entry,
    });
    expect(picked.preset?.args).toEqual(["--small"]);
    expect(picked.env).toEqual({ ACME_MODE: "fast", KEEP: "1" });
  });

  it("don't read as deleted while their plugin is unloaded, only once it's back without them", () => {
    const stale = () =>
      resolveAgentRuntimeSettings({ agentId: "acme-agent", presetId: "gone" }).presetWasStale;
    expect(stale()).toBe(true);
    clearPluginAgentRegistryForTests();
    expect(stale()).toBe(false);
  });
});
