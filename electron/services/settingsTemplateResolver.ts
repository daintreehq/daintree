import { SETTING_REFERENCE_RE } from "../../shared/utils/pluginSettingReference.js";

/**
 * Minimal settings read surface consumed by the template resolver. This is a
 * structural subset of the full `host.settings` `SettingsApi` (shared/types/
 * plugin.ts, #9279) — a real `SettingsApi` satisfies it, since its `get` widens
 * to an optional `scope` argument and a generic return. Kept narrow here so the
 * resolver only depends on the read it actually performs.
 */
export interface PluginSettingsApi {
  get(key: string): Promise<string | undefined>;
}

export class SettingTemplateError extends Error {
  public readonly code = "UNMATCHED_SETTING";
  public readonly pluginId: string;
  public readonly token: string;

  constructor(pluginId: string, token: string) {
    super(`Unmatched setting template "${token}" for plugin "${pluginId}"`);
    this.name = "SettingTemplateError";
    this.pluginId = pluginId;
    this.token = token;
  }
}

/**
 * Lower-level `${settings:<id>}` substitution: each unique id is resolved once
 * via `resolve`, then a single global pass replaces every occurrence. The
 * caller's `resolve` decides what an unconfigured setting means — return a value
 * to substitute, or throw to abort (e.g. `SettingTemplateError`). Shared by the
 * plugin-scoped {@link resolveSettingsTemplates} and the terminal spawn handler
 * that expands plugin-agent command/args (#10619).
 *
 * Near-miss syntax (`$settings:foo`, `${settings:}`, `${other:foo}`) passes
 * through as literal text — only a non-empty id between the braces matches.
 * Escaped `\${settings:foo}` is left unchanged.
 */
export async function substituteSettingsTemplates(
  text: string,
  resolve: (settingId: string) => Promise<string>
): Promise<string> {
  const matches = [...text.matchAll(SETTING_REFERENCE_RE)];
  if (matches.length === 0) return text;

  const uniqueIds = [...new Set(matches.map((match) => match[1]))];
  const resolved = new Map<string, string>();
  await Promise.all(
    uniqueIds.map(async (id) => {
      resolved.set(id, await resolve(id));
    })
  );

  // Every matched id was resolved above, so `get` always hits — the `?? ""`
  // fallback is unreachable defense for an id the regex matched but the map
  // somehow missed.
  return text.replace(SETTING_REFERENCE_RE, (_match, id) => resolved.get(id) ?? "");
}

/**
 * Scan `text` for `${settings:<id>}` templates and substitute each with the
 * value from the plugin-scoped settings API. Throws `SettingTemplateError` if
 * any referenced setting is not configured — never silently falls back to an
 * empty string.
 *
 * Near-miss syntax (`$settings:foo`, `${settings:}`, `${other:foo}`) passes
 * through as literal text — only a non-empty id between the braces matches.
 * Escaped `\${settings:foo}` is left unchanged.
 */
export async function resolveSettingsTemplates(
  text: string,
  pluginId: string,
  settings: PluginSettingsApi
): Promise<string> {
  return substituteSettingsTemplates(text, async (id) => {
    let value: string | undefined;
    try {
      value = await settings.get(id);
    } catch {
      throw new SettingTemplateError(pluginId, id);
    }
    if (value === undefined) {
      throw new SettingTemplateError(pluginId, id);
    }
    return value;
  });
}
