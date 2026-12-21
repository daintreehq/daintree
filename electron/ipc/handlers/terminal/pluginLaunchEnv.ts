import { getPluginRecipe } from "../../../services/plugin/PluginRecipeRegistry.js";
import {
  SettingTemplateError,
  substituteSettingsTemplates,
} from "../../../services/settingsTemplateResolver.js";
import type { SettingsRecipeRef } from "../../../../shared/types/panel.js";
import {
  isAgentRecipeType,
  isPluginRecipe,
  type RecipeTerminal,
} from "../../../../shared/types/project.js";
import {
  envHasSettingReference,
  hasSettingReference,
} from "../../../../shared/utils/pluginSettingReference.js";

/**
 * Bounds on the env a plugin resolves for a launch. One value stays within the
 * 8191 characters Windows' cmd.exe keeps of a variable, and the whole set, in
 * bytes, well inside what exec takes for argv and env together on macOS and
 * Linux.
 */
const MAX_PLUGIN_ENV_VALUE_LENGTH = 8191;
const MAX_PLUGIN_ENV_TOTAL_LENGTH = 64 * 1024;

const PLUGIN_CATALOG_WAIT_MS = 5000;
const PROJECT_PLUGINS_WAIT_MS = 5000;

/** The part of `PluginService` this reads, which loads only for a launch that needs it. */
export interface PluginLaunchEnvService {
  resolveSettingTemplate(pluginId: string, settingId: string): Promise<string>;
  waitForCatalogWithin(ms: number): Promise<void>;
  waitForProjectPlugins(projectId: string, timeoutMs: number): Promise<boolean>;
}

/**
 * Expand the `${settings:…}` templates of an env `pluginId` declared, from its
 * own user-scope settings. An unset setting refuses the launch rather than
 * going in blank or as the literal template.
 */
export async function resolvePluginEnvTemplates(
  pluginId: string,
  env: Readonly<Record<string, string>>,
  service: Pick<PluginLaunchEnvService, "resolveSettingTemplate">
): Promise<Record<string, string>> {
  // Each setting is read once per launch, so entries naming it agree even
  // if it changes meanwhile, and bounded before it is substituted, so a
  // template that repeats it can't build strings far past the bounds below.
  const settingReads = new Map<string, Promise<string>>();
  const readSetting = async (settingId: string) => {
    const value = await service.resolveSettingTemplate(pluginId, settingId);
    if (!value) throw new SettingTemplateError(pluginId, settingId);
    if (value.length > MAX_PLUGIN_ENV_VALUE_LENGTH) {
      throw new Error(
        `Plugin "${pluginId}" setting "${settingId}" is over ${MAX_PLUGIN_ENV_VALUE_LENGTH} characters, too long for a terminal's environment.`
      );
    }
    return value;
  };
  const resolveSetting = (settingId: string) => {
    let read = settingReads.get(settingId);
    if (!read) {
      read = readSetting(settingId);
      settingReads.set(settingId, read);
    }
    return read;
  };
  // The manifest bounds its own text, not what a setting expands to. A
  // value past these would be cut short or stop the shell from starting,
  // and a NUL would end it early. One entry at a time, each checked as it
  // expands, so a launch never holds more than one oversized string.
  const resolved: Record<string, string> = {};
  let totalLength = 0;
  for (const [name, template] of Object.entries(env)) {
    const value = await substituteSettingsTemplates(template, resolveSetting);
    if (value.length > MAX_PLUGIN_ENV_VALUE_LENGTH || value.includes("\0")) {
      throw new Error(
        `Plugin "${pluginId}" sets ${name} for this launch to a value over ${MAX_PLUGIN_ENV_VALUE_LENGTH} characters or holding a NUL character; check the settings it names.`
      );
    }
    totalLength += Buffer.byteLength(name) + Buffer.byteLength(value) + 2;
    if (totalLength > MAX_PLUGIN_ENV_TOTAL_LENGTH) {
      throw new Error(
        `Plugin "${pluginId}" sets more than ${MAX_PLUGIN_ENV_TOTAL_LENGTH / 1024} KiB of environment for this launch; check the settings it names.`
      );
    }
    resolved[name] = value;
  }
  return resolved;
}

/**
 * The env of the registered step a launch env came from: one of `startsLaunch`
 * that declares the names the pane was started with, no more and no fewer, each
 * still set as declared. Matching the whole step keeps a credential from
 * travelling apart from the variables it was declared with, such as the
 * endpoint it belongs to.
 */
function findSourceEnv(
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

/**
 * Take the setting references a plugin recipe declared out of a launch env and
 * resolve them (#18546). `source` says where the env came from, but it only
 * names a recipe: what resolves, and from whose settings, is read off the
 * registered recipe, so a launch env gets nothing its plugin didn't declare.
 *
 * `remaining` is the launch env without those variables, so nothing built from
 * it (a Windows launch script, the MCP wiring) carries a resolved value.
 */
export async function resolveRecipeSettingEnv(
  launch: {
    source: SettingsRecipeRef;
    env: Readonly<Record<string, string>>;
    launchAgentId: string | undefined;
    startsCommand: boolean;
    projectId: string | undefined;
  },
  service: PluginLaunchEnvService
): Promise<{
  remaining: Record<string, string>;
  resolved: Record<string, string>;
}> {
  const { env, launchAgentId, projectId } = launch;
  const { recipeId } = launch.source;
  // Loaded here, as only a launch naming a plugin's settings needs it. The same
  // narrowing as `plugin:recipes-get`: another project's plugin, or one hidden
  // in this project, has no recipe to launch here.
  const { recipeOwner, selectContributionsForProject } =
    await import("../../../services/plugin/PluginContributionBroadcaster.js");
  const findRecipe = () => {
    const found = getPluginRecipe(recipeId);
    return found && selectContributionsForProject([found], recipeOwner, projectId ?? null)[0];
  };
  let recipe = findRecipe();
  // A pane restored at startup can get here before its plugin has loaded, or
  // before the plugin host has started at all.
  if (!recipe) {
    const { startPluginHostOnce } = await import("../../../window/globalServicesInit.js");
    void startPluginHostOnce();
    await service.waitForCatalogWithin(PLUGIN_CATALOG_WAIT_MS);
    recipe = findRecipe();
  }
  if (!recipe && projectId) {
    await service.waitForProjectPlugins(projectId, PROJECT_PLUGINS_WAIT_MS);
    recipe = findRecipe();
  }
  if (!recipe || !isPluginRecipe(recipe)) {
    throw new Error(
      `This terminal takes settings from the plugin recipe "${recipeId}", which isn't loaded in this project. Turn its plugin on, then try again.`
    );
  }
  const stepType = launchAgentId ?? "terminal";
  const envNames = new Set(launch.source.envNames);
  // An agent that quit leaves its pane a plain shell, which can still hold the
  // env the agent was launched with, and be filed under that agent with no
  // command to run: the shell opens, and gets none of its settings.
  const opensAgentShell = launchAgentId !== undefined && !launch.startsCommand;
  const source = opensAgentShell
    ? undefined
    : findSourceEnv(recipe.terminals, envNames, env, (step) => step.type === stepType);
  const leftByAgent =
    !source && (opensAgentShell || launchAgentId === undefined)
      ? findSourceEnv(recipe.terminals, envNames, env, (step) => isAgentRecipeType(step.type))
      : undefined;
  const declared = source ?? leftByAgent;
  if (!declared) {
    throw new Error(
      `The plugin recipe "${recipe.name}" no longer declares the environment this terminal was started with. Run the recipe again.`
    );
  }

  const references = Object.fromEntries(
    Object.entries(declared).filter(([, value]) => hasSettingReference(value))
  );
  const resolved = source
    ? await resolvePluginEnvTemplates(recipe.origin.pluginId, references, service)
    : {};

  // Windows ignores case in names, so a lower layer's other spelling of one the
  // step declares could win over it: over a resolved value, which lands under
  // the launch env, or over the endpoint a credential belongs to.
  const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);
  const declaredNames = new Set(Object.keys(declared).map(fold));
  const remaining = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !declaredNames.has(fold(name)) ||
        (Object.hasOwn(declared, name) && !Object.hasOwn(references, name))
    )
  );
  return { remaining, resolved };
}
