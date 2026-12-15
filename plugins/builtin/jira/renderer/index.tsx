import { lazy } from "react";
import { registerBuiltinView, type BuiltinViewSearch } from "@/registry/builtinRendererRegistry";
import { JiraIcon } from "@/components/icons/brands";

// The kit loads with the tab: its components render nothing until it is ready,
// and waiting for it here keeps the tab's first frame whole. Dynamic, because
// this entry is eager and the kit must stay off the startup path.
const JiraSettingsTab = lazy(() =>
  Promise.all([
    import("./components/JiraSettingsTab"),
    import("@daintreehq/plugin-ui").then((kit) => kit.whenPluginUiReady()),
  ]).then(([m]) => ({ default: m.JiraSettingsTab }))
);

/**
 * What settings search finds on Code forge → Jira, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders. It lives in this registration stub because
 * it must load at startup, and a default-disabled plugin may put nothing else there.
 */
export const JIRA_SETTINGS_SEARCH: BuiltinViewSearch = {
  keywords: ["atlassian", "atlassian.net"],
  sections: [
    {
      id: "authentication",
      title: "Authentication",
      description: "The site, account and token Daintree uses for Jira",
      keywords: ["auth", "sign in", "status", "connect"],
      anchor: "jira-authentication",
    },
    {
      id: "deployment",
      title: "Jira deployment",
      description: "Jira Cloud, or your own Jira Server or Data Center",
      keywords: ["cloud", "data center", "server", "self-hosted"],
      anchor: "jira-authentication",
    },
    {
      id: "site",
      title: "Jira site URL",
      description: "The address your Jira is reached at",
      keywords: ["url", "host", "site"],
      anchor: "jira-authentication",
    },
    {
      id: "email",
      title: "Jira account email",
      description: "The Atlassian account the API token belongs to",
      keywords: ["email", "account", "atlassian account"],
      anchor: "jira-authentication",
    },
    {
      id: "token",
      title: "Jira API token",
      description: "An API token on Jira Cloud, a personal access token on Server or Data Center",
      keywords: ["API token", "personal access token", "PAT"],
      anchor: "jira-authentication",
    },
    {
      id: "get-token",
      title: "Get a Jira token",
      description: "Create a token on Atlassian, or in Jira under Personal Access Tokens",
      keywords: ["new token", "create"],
      anchor: "jira-authentication",
    },
    {
      id: "stored-token",
      title: "Stored Jira token",
      description: "The token Daintree keeps for the site, and clearing it",
      keywords: ["saved", "clear", "remove"],
      anchor: "jira-authentication",
    },
  ],
};

// The ids must match the manifest's `slots` values exactly. The project key is a
// project setting, so the host's own form edits it.
registerBuiltinView("jira.forgeSettingsTab", JiraSettingsTab, {
  pluginId: "daintree.jira",
  search: JIRA_SETTINGS_SEARCH,
});
registerBuiltinView("jira.providerIcon", JiraIcon, { pluginId: "daintree.jira" });
