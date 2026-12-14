import type { BuiltinViewSearch } from "@/registry/builtinRendererRegistry";

/**
 * What settings search finds on Code forge → GitHub, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders.
 */
export const GITHUB_SETTINGS_SEARCH: BuiltinViewSearch = {
  keywords: ["github.com", "gh"],
  sections: [
    {
      id: "authentication",
      title: "Authentication",
      description: "The token Daintree uses for GitHub and whether one is saved",
      keywords: ["auth", "sign in", "status", "connect"],
      anchor: "github-token",
    },
    {
      id: "token",
      title: "GitHub personal access token",
      description: "Test checks a token without saving it; Save checks it, then stores it",
      keywords: ["PAT", "access token", "classic", "fine-grained"],
      anchor: "github-token",
    },
    {
      id: "get-token",
      title: "Get a GitHub token",
      description: "Create a token with the scopes Daintree needs",
      keywords: ["new token", "create", "scopes"],
      anchor: "github-token",
    },
    {
      id: "stored-token",
      title: "Stored GitHub token",
      description: "The token Daintree keeps for github.com, and clearing it",
      keywords: ["saved", "clear", "remove"],
      anchor: "github-token",
    },
    {
      id: "gh-cli",
      title: "GitHub CLI sign-in",
      description: "Also sign in the gh CLI with the saved token",
      keywords: ["gh", "gh cli", "cli", "auth login"],
      anchor: "github-token",
    },
    {
      id: "enterprise",
      title: "GitHub Enterprise Server",
      description: "The server host and its own token, only ever sent to that host",
      keywords: ["enterprise", "GHES", "server host", "host", "token", "self-hosted"],
      anchor: "github-enterprise",
    },
  ],
};
