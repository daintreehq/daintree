import { pluginManifestIdFromInstanceKey } from "@shared/types/plugin";
import { isPluginRecipe, type RecipeTerminal, type TerminalRecipe } from "@shared/types/project";
import { envHasSettingReference } from "@shared/utils/pluginSettingReference";

/**
 * Whether these steps use a step or field that only works inside a plugin's
 * own recipe (#13797): a panel step, a system prompt, or an env that names the
 * plugin's settings (#18546), which nothing resolves in anyone else's recipe.
 */
export function recipeTerminalsUsePluginOnlyFeatures(
  terminals: readonly RecipeTerminal[]
): boolean {
  return terminals.some(
    (terminal) =>
      terminal.type === "plugin-panel" ||
      terminal.systemPrompt !== undefined ||
      envHasSettingReference(terminal.env)
  );
}

/**
 * Whether a copy of this recipe into a user-owned tier would quietly do less
 * than the original: it uses a plugin-only step or field, declares variables
 * (which a copy has no way to fill, so its prompts would carry the tokens as
 * text), or needs its plugin's agent tools, which a copy would stop checking.
 */
export function recipeUsesPluginOnlyFeatures(recipe: TerminalRecipe): boolean {
  return (
    (recipe.pluginVariables?.length ?? 0) > 0 ||
    recipe.requiresAgentTools === true ||
    recipeTerminalsUsePluginOnlyFeatures(recipe.terminals)
  );
}

/** Why a recipe using plugin-only features can't be copied into the user's own recipes. */
export function pluginOnlyCopyRefusal(recipe: TerminalRecipe): string {
  const owner = isPluginRecipe(recipe)
    ? `the ${pluginManifestIdFromInstanceKey(recipe.origin.pluginId)} plugin`
    : "a plugin";
  return `"${recipe.name}" opens ${owner}'s panels, uses its variables or settings, or needs its agent tools, which only work in the plugin's own recipe, so it can't be copied.`;
}

/**
 * The same question for a recipe file about to be imported, read loosely: an
 * exported plugin recipe still carries its plugin-only content, and importing
 * it would make the reduced copy that Duplicate and Save to repo refuse.
 */
export function importedRecipeUsesPluginOnlyFeatures(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (raw.pluginVariables !== undefined || raw.requiresAgentTools !== undefined) return true;
  const terminals: unknown[] = Array.isArray(raw.terminals) ? raw.terminals : [];
  return terminals.some(
    (terminal) =>
      isRecord(terminal) &&
      (terminal.type === "plugin-panel" ||
        terminal.systemPrompt !== undefined ||
        (isRecord(terminal.env) && envHasSettingReference(terminal.env)))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
