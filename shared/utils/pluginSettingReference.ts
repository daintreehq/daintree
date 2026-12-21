import type { PtyPanelData, SettingsRecipeRef } from "../types/panel.js";
import type { RecipeTerminal } from "../types/project.js";

/**
 * A `${settings:<id>}` reference to one of a plugin's settings (#18546), in the
 * grammar the spawn path substitutes: any run of non-`}` characters, since the
 * manifest check is what holds an id to the safe grammar, with an empty id and
 * an escaped `\${settings:…}` left as literal text. Global, so only for `matchAll` and `replace`, which don't
 * carry `lastIndex` between calls.
 */
export const SETTING_REFERENCE_RE = /(?<!\\)\$\{settings:([^}]+)\}/g;

export function hasSettingReference(value: string): boolean {
  return value.includes("${settings:") && !value.matchAll(SETTING_REFERENCE_RE).next().done;
}

export function envHasSettingReference(
  env: Readonly<Record<string, unknown>> | undefined
): boolean {
  return (
    env !== undefined &&
    Object.values(env).some((value) => typeof value === "string" && hasSettingReference(value))
  );
}

/** A {@link SettingsRecipeRef} read from anything persisted, or undefined when it isn't one. */
export function readSettingsRecipe(value: unknown): SettingsRecipeRef | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { recipeId, envNames } = value as Record<string, unknown>;
  if (typeof recipeId !== "string" || recipeId === "" || !Array.isArray(envNames)) return undefined;
  if (!envNames.every((name) => typeof name === "string")) return undefined;
  return { recipeId, envNames };
}

/** What a relaunch carries so main can resolve a pane's setting references again. */
export interface CarriedRecipeEnv {
  env: Record<string, string>;
  settingsRecipe: SettingsRecipeRef;
}

/**
 * The launch env of a pane started by a plugin recipe whose env names the
 * plugin's settings, for a relaunch that otherwise rebuilds env from settings:
 * a restart without it would drop the plugin's credential and quietly start
 * the agent on another login. `undefined` for any other pane, and for one a
 * preset or account switch has since moved off the recipe's env.
 */
export function carriedRecipeEnv(
  panel: Pick<PtyPanelData, "env" | "settingsRecipe">
): CarriedRecipeEnv | undefined {
  const { env, settingsRecipe } = panel;
  return settingsRecipe !== undefined && env !== undefined && envHasSettingReference(env)
    ? { env, settingsRecipe }
    : undefined;
}

/**
 * The env of the registered step a launch env came from: one of `startsLaunch`
 * that declares the names the pane was started with, no more and no fewer, each
 * still set as declared. Matching the whole step keeps a credential from
 * travelling apart from the variables it was declared with, such as the
 * endpoint it belongs to.
 */
export function findSourceEnv(
  steps: readonly RecipeTerminal[],
  envNames: ReadonlySet<string>,
  env: Readonly<Record<string, string>>,
  startsLaunch: (step: RecipeTerminal) => boolean
): Record<string, string> | undefined {
  return steps.find((step) => {
    if (!step.env || !startsLaunch(step) || !envHasSettingReference(step.env)) return false;
    const declared = Object.entries(step.env);
    return (
      declared.length === envNames.size &&
      declared.every(
        ([name, value]) => envNames.has(name) && Object.hasOwn(env, name) && env[name] === value
      )
    );
  })?.env;
}
