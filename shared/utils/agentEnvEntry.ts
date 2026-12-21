const MAX_ENV_VALUE_LENGTH = 10000;
const REFUSED_NAMES = new Set(["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"]);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Whether `sanitizeAgentEnv` keeps an entry. Apart from it, so the plugin
 * manifest check, which the author CLI bundles, can hold a recipe's env to the
 * same rule without the agent registry.
 */
export function isSafeAgentEnvEntry(name: string, value: string): boolean {
  return (
    !PROTOTYPE_KEYS.has(name) &&
    !REFUSED_NAMES.has(name.toUpperCase()) &&
    value.length <= MAX_ENV_VALUE_LENGTH &&
    !["$(", "`", ";", "|"].some((pattern) => value.includes(pattern))
  );
}
