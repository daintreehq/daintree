import { lazy } from "react";
import { registerBuiltinView, type BuiltinViewSearch } from "@/registry/builtinRendererRegistry";
import { GitLabIcon } from "@/components/icons/brands";

// The kit loads with the tab: its components render nothing until it is ready,
// and waiting for it here keeps the tab's first frame whole. Dynamic, because
// this entry is eager and the kit must stay off the startup path.
const GitLabSettingsTab = lazy(() =>
  Promise.all([
    import("./components/GitLabSettingsTab"),
    import("@daintreehq/plugin-ui").then((kit) => kit.whenPluginUiReady()),
  ]).then(([m]) => ({ default: m.GitLabSettingsTab }))
);

/**
 * What settings search finds on Code forge → GitLab, read without loading the tab.
 * Titles name the provider so a query with its name leads here; anchors are the
 * section and row ids the tab renders. It lives in this registration stub because
 * it must load at startup, and a default-disabled plugin may put nothing else there.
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

// Registration stays synchronous while the settings view loads only when
// rendered. The ids must match the manifest's `slots` values exactly.
registerBuiltinView("gitlab.forgeSettingsTab", GitLabSettingsTab, {
  pluginId: "daintree.gitlab",
  search: GITLAB_SETTINGS_SEARCH,
});
registerBuiltinView("gitlab.providerIcon", GitLabIcon, { pluginId: "daintree.gitlab" });
