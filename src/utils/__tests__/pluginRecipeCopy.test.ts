import { describe, expect, it } from "vitest";
import type { TerminalRecipe } from "@shared/types/project";
import {
  importedRecipeUsesPluginOnlyFeatures,
  recipeUsesPluginOnlyFeatures,
} from "../pluginRecipeCopy";

const recipe = (env: Record<string, string>): TerminalRecipe => ({
  id: "acme.plugin.provider",
  name: "Provider",
  createdAt: 0,
  terminals: [{ type: "claude", env }],
  origin: {
    kind: "plugin",
    pluginId: "acme.plugin",
    contributionId: "provider",
  },
});

describe("recipes whose env names a plugin's settings (#18546)", () => {
  it.each([
    ["a reference", { ACME_KEY: "Bearer ${settings:apiKey}" }, true],
    ["a literal", { ACME_KEY: "value" }, false],
    ["an escaped reference", { ACME_KEY: "\\${settings:apiKey}" }, false],
  ])("treats %s as plugin-only: copy and import agree", (_name, env, pluginOnly) => {
    expect(recipeUsesPluginOnlyFeatures(recipe(env))).toBe(pluginOnly);
    expect(importedRecipeUsesPluginOnlyFeatures(recipe(env))).toBe(pluginOnly);
  });

  it("reads a damaged env in an imported file without throwing", () => {
    for (const env of [null, "text", [1], { A: 1 }]) {
      expect(
        importedRecipeUsesPluginOnlyFeatures({
          terminals: [{ type: "claude", env }],
        })
      ).toBe(false);
    }
  });
});
