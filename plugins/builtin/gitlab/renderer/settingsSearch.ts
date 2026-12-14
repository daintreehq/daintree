import type { BuiltinViewSearch } from "@/registry/builtinRendererRegistry";

/**
 * What settings search finds on Code forge → GitLab, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders.
 */
export const GITLAB_SETTINGS_SEARCH: BuiltinViewSearch = {
  keywords: ["gitlab.com", "merge request"],
  sections: [
    {
      id: "authentication",
      title: "Authentication",
      description: "The instance and token Daintree uses for GitLab",
      keywords: ["auth", "sign in", "status", "connect"],
      anchor: "gitlab-authentication",
    },
    {
      id: "instance",
      title: "GitLab instance URL",
      description: "gitlab.com or your own self-managed instance",
      keywords: ["self-managed", "self-hosted", "host", "server", "url"],
      anchor: "gitlab-instance",
    },
    {
      id: "token",
      title: "GitLab personal access token",
      description: "Test checks a token without saving it; Save checks it, then stores it",
      keywords: ["PAT", "access token"],
      anchor: "gitlab-token",
    },
    {
      id: "get-token",
      title: "Get a GitLab token",
      description: "Create a token with the scopes Daintree needs",
      keywords: ["new token", "create", "scopes"],
      anchor: "gitlab-authentication",
    },
    {
      id: "stored-token",
      title: "Stored GitLab token",
      description: "The token Daintree keeps for the instance, and clearing it",
      keywords: ["saved", "clear", "remove"],
      anchor: "gitlab-authentication",
    },
  ],
};
