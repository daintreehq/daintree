import { describe, it, expect } from "vitest";
import type { ForgeProviderEntry } from "@shared/types";
import type { LoadedPluginInfo, PluginManifest } from "@shared/types/plugin";
import { makeForgeProviderId } from "@shared/utils/forgeProviderIds";
import type { BuiltinViewSearch } from "@/registry/builtinRendererRegistry";
import githubManifest from "../../../../plugins/builtin/github/plugin.json";
import gitlabManifest from "../../../../plugins/builtin/gitlab/plugin.json";
import jiraManifest from "../../../../plugins/builtin/jira/plugin.json";
import linearManifest from "../../../../plugins/builtin/linear/plugin.json";
import { GITHUB_SETTINGS_SEARCH } from "../../../../plugins/builtin/github/renderer/settingsSearch";
import { GITLAB_SETTINGS_SEARCH } from "../../../../plugins/builtin/gitlab/renderer/settingsSearch";
import { JIRA_SETTINGS_SEARCH } from "../../../../plugins/builtin/jira/renderer/settingsSearch";
import {
  buildForgeProviderSearchEntries,
  FORGE_PROVIDER_RESULT_PREFIX,
} from "../forgeProviderSettingsSearch";
import { buildPluginSettingsSearchEntries } from "../pluginSettingsSearch";
import { SETTINGS_SEARCH_INDEX, type SettingsSearchEntry } from "../settingsSearchIndex";
import { filterSettings } from "../settingsSearchUtils";

const MANIFESTS = [githubManifest, gitlabManifest, jiraManifest, linearManifest].map(
  (m) => m as unknown as PluginManifest
);

const VIEW_SEARCH: Record<string, BuiltinViewSearch> = {
  "github.forgeSettingsTab": GITHUB_SETTINGS_SEARCH,
  "gitlab.forgeSettingsTab": GITLAB_SETTINGS_SEARCH,
  "jira.forgeSettingsTab": JIRA_SETTINGS_SEARCH,
};

/** Every slot resolves, as when each plugin is enabled. */
const resolveAll = (slotId: string): BuiltinViewSearch | null => VIEW_SEARCH[slotId] ?? null;

function providersOf(manifests: readonly PluginManifest[]): ForgeProviderEntry[] {
  return manifests.flatMap((manifest) =>
    (manifest.contributes.forgeProviders ?? []).map((contribution) => ({
      pluginId: manifest.name,
      contribution,
    }))
  );
}

const providerId = (manifest: PluginManifest) =>
  makeForgeProviderId(manifest.name, manifest.contributes.forgeProviders![0]!.id);

const GITHUB_ID = providerId(githubManifest as unknown as PluginManifest);
const GITLAB_ID = providerId(gitlabManifest as unknown as PluginManifest);
const JIRA_ID = providerId(jiraManifest as unknown as PluginManifest);

/** The index the dialog searches with every builtin forge plugin enabled. */
function fullIndex(): SettingsSearchEntry[] {
  return [
    ...SETTINGS_SEARCH_INDEX,
    ...buildForgeProviderSearchEntries(providersOf(MANIFESTS), resolveAll),
    ...buildPluginSettingsSearchEntries(
      MANIFESTS.map((manifest) => ({
        plugin: {
          instanceId: manifest.name,
          origin: "global",
          projectId: null,
          isBuiltin: true,
          manifest,
        } as unknown as LoadedPluginInfo,
        name: manifest.displayName ?? manifest.name,
      }))
    ),
  ];
}

const search = (query: string) => filterSettings(fullIndex(), query, { scope: "global" });

describe("buildForgeProviderSearchEntries", () => {
  it("gives each provider with a settings tab a page on Code forge named for it", () => {
    const pages = buildForgeProviderSearchEntries(providersOf(MANIFESTS), resolveAll).filter(
      (e) => e.kind === "tab-nav"
    );
    expect(
      pages.map((e) => [e.title, e.tab, e.tabLabel, e.subtab, e.subtabLabel, e.scope])
    ).toEqual([
      ["GitHub", "code-forge", "Code forge", GITHUB_ID, "GitHub", "global"],
      ["GitLab", "code-forge", "Code forge", GITLAB_ID, "GitLab", "global"],
      ["Jira", "code-forge", "Code forge", JIRA_ID, "Jira", "global"],
    ]);
    // A page opens by tab navigation, never through the plugin manager.
    expect(pages.every((e) => e.plugin === undefined)).toBe(true);
    expect(pages.every((e) => e.id.startsWith(FORGE_PROVIDER_RESULT_PREFIX))).toBe(true);
  });

  it("lands every declared heading on an anchor, under its own provider's tab", () => {
    const sections = buildForgeProviderSearchEntries(providersOf(MANIFESTS), resolveAll).filter(
      (e) => e.kind === "section"
    );
    const declared = [GITHUB_SETTINGS_SEARCH, GITLAB_SETTINGS_SEARCH, JIRA_SETTINGS_SEARCH]
      .flatMap((search) => search.sections ?? [])
      .filter((section) => section.anchor !== undefined).length;
    expect(sections.filter((e) => e.anchor !== undefined)).toHaveLength(declared);
    // Each heading names the provider its tab belongs to, not another's.
    for (const entry of sections) expect(entry.keywords?.[0]).toBe(entry.subtabLabel);
  });

  it("files every declared heading under the provider's tab, landing on its anchor", () => {
    const github = buildForgeProviderSearchEntries(providersOf(MANIFESTS), resolveAll).filter(
      (e) => e.kind === "section" && e.subtab === GITHUB_ID
    );
    expect(github.map((e) => e.title)).toEqual(
      GITHUB_SETTINGS_SEARCH.sections!.map((section) => section.title)
    );
    expect(github.find((e) => e.title === "GitHub Enterprise Server")?.anchor).toBe(
      "github-enterprise"
    );
    expect(new Set(github.map((e) => e.id)).size).toBe(github.length);
  });

  it("leaves out a provider whose tab wouldn't show", () => {
    const [github, gitlab, jira] = providersOf(MANIFESTS);
    const asked: string[] = [];
    const entries = buildForgeProviderSearchEntries(
      [
        // Can't run: its tab is only a warning, whatever its view declares.
        { ...github!, unavailableReason: "Needs a newer Daintree" },
        // Its plugin is disabled, or its enablement isn't known yet: the slot is null.
        gitlab!,
        jira!,
        // Linear ships no settings tab of its own, so there is no slot to ask about.
        ...providersOf([linearManifest as unknown as PluginManifest]),
      ],
      (slotId) => {
        asked.push(slotId);
        if (slotId === "gitlab.forgeSettingsTab") return null;
        return VIEW_SEARCH[slotId] ?? {};
      }
    );
    expect(new Set(entries.map((e) => e.subtab))).toEqual(new Set([JIRA_ID]));
    expect(asked).toEqual(["gitlab.forgeSettingsTab", "jira.forgeSettingsTab"]);
  });

  it("still lists the page of a tab that declares nothing for search", () => {
    const entries = buildForgeProviderSearchEntries(
      providersOf([githubManifest as unknown as PluginManifest]),
      () => ({})
    );
    expect(entries.map((e) => [e.kind, e.title])).toEqual([["tab-nav", "GitHub"]]);
  });
});

describe("searching settings for a forge provider", () => {
  it.each([
    ["github", GITHUB_ID, "plugin:daintree.github:@home:manager"],
    ["gitlab", GITLAB_ID, "plugin:daintree.gitlab:@home:manager"],
    ["jira", JIRA_ID, "plugin:daintree.jira:@home:manager"],
    ["GitHub", GITHUB_ID, "plugin:daintree.github:@home:manager"],
  ])(
    "puts Code forge → its tab first for %s, the plugin manager's home below",
    (query, id, home) => {
      const results = search(query);
      expect(results[0]).toMatchObject({
        kind: "tab-nav",
        tab: "code-forge",
        subtab: id,
      });
      const homeAt = results.findIndex((e) => e.id === home);
      expect(homeAt).toBeGreaterThan(0);
    }
  );

  it("leads a token query for a provider to that provider's tab", () => {
    expect(search("github token")[0]).toMatchObject({
      tab: "code-forge",
      subtab: GITHUB_ID,
      title: "GitHub personal access token",
    });
    expect(search("gitlab token")[0]).toMatchObject({
      tab: "code-forge",
      subtab: GITLAB_ID,
    });
    expect(search("jira token")[0]).toMatchObject({
      tab: "code-forge",
      subtab: JIRA_ID,
    });
  });

  it("leads an Enterprise token query to the Enterprise Server section on Code forge", () => {
    expect(search("enterprise token")[0]).toMatchObject({
      tab: "code-forge",
      subtab: GITHUB_ID,
      anchor: "github-enterprise",
    });
  });

  it("no longer offers the plugin manager's ignored Enterprise token field", () => {
    expect(fullIndex().some((e) => e.id === "plugin:daintree.github:enterpriseToken")).toBe(false);
    // The rest of the form is still found where it is.
    expect(fullIndex().some((e) => e.id === "plugin:daintree.github:enterpriseHost")).toBe(true);
  });

  it("finds each provider's headings by the words on the tab", () => {
    expect(new Set(search("get a token").map((e) => e.id))).toEqual(
      new Set([GITHUB_ID, GITLAB_ID, JIRA_ID].map((id) => `forge-provider:${id}:get-token`))
    );
    expect(search("stored token")[0]?.id).toMatch(/^forge-provider:.*:stored-token$/);
    expect(search("github enterprise server")[0]).toMatchObject({
      anchor: "github-enterprise",
    });
  });

  it("keeps the routed credentials result first for a token query naming no provider", () => {
    expect(search("token")[0]?.id).toBe("forge-access-token");
  });

  it("still finds the Code forge page itself first by its own name", () => {
    expect(search("code forge")[0]?.id).toBe("tab-nav-code-forge");
  });
});
