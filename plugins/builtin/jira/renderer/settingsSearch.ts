import type { BuiltinViewSearch } from "@/registry/builtinRendererRegistry";

/**
 * What settings search finds on Code forge → Jira, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders.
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
