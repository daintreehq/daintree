import type { ForgeProviderEntry } from "@shared/types";
import { makeForgeProviderId } from "@shared/utils/forgeProviderIds";
import type { BuiltinViewSearch } from "@/registry/builtinRendererRegistry";
import type { SettingsSearchEntry } from "./settingsSearchIndex";

const CODE_FORGE = {
  tab: "code-forge",
  tabLabel: "Code forge",
  scope: "global",
} as const;

/** Provider credentials are global settings. */
const FORGE_SETTINGS = ["forgeCredentials"] as const;

/** The id prefix of every provider tab result, kept apart from the static Code forge ids. */
export const FORGE_PROVIDER_RESULT_PREFIX = "forge-provider:";

/**
 * The search rows for each forge provider's own Code forge tab: the tab itself,
 * treated as a page named for the provider, and the headings the tab declares
 * with its view. Only a provider whose tab would actually show gets them — one
 * with a settings tab slot, that can run, and whose slot resolves (its plugin is
 * known and enabled) — so no result opens a fallback form or an empty tab.
 *
 * `resolveSearch` answers for a slot id: null when the view doesn't resolve,
 * else what it declares for search (an empty object for nothing).
 */
export function buildForgeProviderSearchEntries(
  providers: readonly ForgeProviderEntry[],
  resolveSearch: (slotId: string) => BuiltinViewSearch | null
): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [];
  for (const { pluginId, contribution, unavailableReason } of providers) {
    const slot = contribution.slots?.settingsTab;
    if (!slot || unavailableReason !== undefined) continue;
    const search = resolveSearch(slot);
    if (search === null) continue;
    const subtab = makeForgeProviderId(pluginId, contribution.id);
    const name = contribution.name;
    const id = `${FORGE_PROVIDER_RESULT_PREFIX}${subtab}`;
    const shared = {
      ...CODE_FORGE,
      subtab,
      subtabLabel: name,
      settings: FORGE_SETTINGS,
    };
    entries.push({
      ...shared,
      id,
      kind: "tab-nav",
      section: "Settings Navigation",
      title: name,
      description: `How Daintree connects to ${name}`,
      keywords: [name, "forge", "provider", ...(search.keywords ?? [])],
    });
    for (const section of search.sections ?? []) {
      entries.push({
        ...shared,
        id: `${id}:${section.id}`,
        kind: "section",
        section: name,
        title: section.title,
        description: section.description ?? "",
        keywords: [name, ...(section.keywords ?? [])],
        ...(section.anchor !== undefined ? { anchor: section.anchor } : {}),
      });
    }
  }
  return entries;
}
