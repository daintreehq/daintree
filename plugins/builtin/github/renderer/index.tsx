import { lazy } from "react";
import { registerBuiltinView, type BuiltinViewSearch } from "@/registry/builtinRendererRegistry";
import { GitHubIcon } from "@/components/icons/brands";
import {
  LazyGitHubStatsDropdown,
  preloadGitHubStatsDropdown,
} from "./components/LazyGitHubStatsDropdown";
import { useGitHubConfigStore } from "./stores/githubConfigStore";
import { withPluginUi } from "./withPluginUi";

const BulkCreateWorktreeDialog = lazy(() =>
  withPluginUi(() => import("./components/BulkCreateWorktreeDialog")).then((m) => ({
    default: m.BulkCreateWorktreeDialog,
  }))
);
const IssueSelector = lazy(() =>
  withPluginUi(() => import("./components/IssueSelector")).then((m) => ({
    default: m.IssueSelector,
  }))
);
const GitHubSettingsTab = lazy(() =>
  withPluginUi(() => import("./components/GitHubSettingsTab")).then((m) => ({
    default: m.GitHubSettingsTab,
  }))
);

// Registration stays synchronous while infrequently used views load only when rendered.
registerBuiltinView("github.bulkCreateWorktreeDialog", BulkCreateWorktreeDialog, {
  pluginId: "daintree.github",
  label: "Bulk worktree form",
});
registerBuiltinView("github.issueSelector", IssueSelector, {
  pluginId: "daintree.github",
  label: "Issue picker",
});
/**
 * What settings search finds on Code forge → GitHub, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders. It lives in this registration stub because
 * it must load at startup, and a default-disabled plugin may put nothing else there.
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

registerBuiltinView("github.forgeSettingsTab", GitHubSettingsTab, {
  pluginId: "daintree.github",
  label: "GitHub settings",
  search: GITHUB_SETTINGS_SEARCH,
});
registerBuiltinView("github.providerIcon", GitHubIcon, {
  pluginId: "daintree.github",
  label: "GitHub icon",
});
registerBuiltinView("github.statsDropdown", LazyGitHubStatsDropdown, {
  pluginId: "daintree.github",
  label: "GitHub list",
  preload: preloadGitHubStatsDropdown,
});

// E2E backdoor (gated on the preload-injected __DAINTREE_E2E_MODE__ flag, set
// only under DAINTREE_E2E_MODE=1 on non-packaged builds): refreshes the GitHub
// config store from the main process. Used by fault-mode tests to pick up a
// token seeded via __daintreeSeedGitHubToken so the no-token empty state
// doesn't short-circuit IPC fault paths. Lives in the plugin renderer so the
// host carries no reference to plugin-owned stores.
if (typeof window !== "undefined" && window.__DAINTREE_E2E_MODE__ === true) {
  window.__DAINTREE_E2E_REFRESH_GITHUB_CONFIG__ = () => useGitHubConfigStore.getState().refresh();
}
