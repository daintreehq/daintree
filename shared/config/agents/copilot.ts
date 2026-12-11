import type { AgentConfig } from "../agentRegistry.js";

export const config: AgentConfig = {
  id: "copilot",
  name: "GitHub Copilot",
  command: "copilot",
  // Copilot: -i seeds the interactive session, -p is one-shot.
  initialPromptForm: {
    interactive: { args: ["-i", "{prompt}"] },
    headless: { args: ["-p", "{prompt}"] },
  },
  color: "#8957e5",
  iconId: "copilot",
  supportsContextInjection: true,
  // #11282 phase 5: `--resume=<id>` reads the LOCAL home-dir store
  // (~/.copilot/session-state/<uuid>/events.jsonl, indexed by
  // ~/.copilot/session-store.db) — the GitHub cloud sync is a history-query /
  // cross-machine feature, not the resume path. The store is global rather than
  // path-keyed, so a captured id resumes from any cwd. Caveat: the session's
  // workspace.yaml keeps the ORIGINAL absolute path and recent CLIs auto-cd back
  // to it, so a resumed session may need `/cwd <new path>` to follow the move.
  continuity: {
    tier: "preserved",
    detail: "Copilot can resume this conversation by session ID from any folder",
  },
  // Copilot help sessions read MCP from `.mcp.json` written into the
  // per-session cwd (root key `mcpServers`, `type: "http"`, `$VAR` env-var
  // substitution in headers). Held at `"experimental"` until end-to-end
  // validation lands.
  supports: {
    mcpInjection: "project-config",
    settingsOverlay: false,
    permissionBypass: false,
    trustDialog: false,
    versionProbe: true,
    tier: "experimental",
  },
  // Oldest Copilot CLI validated for help sessions.
  assistantMinVersion: "1.0.40",
  tooltip: "GitHub's CLI",
  usageUrl: "https://github.com/features/copilot",
  externalLinks: [{ label: "Billing settings", url: "https://github.com/settings/billing" }],
  contextWindow: 160_000,
  // The only source of Copilot's model IDs: it is multi-provider, so models.dev
  // can't speak for it, and the CLI has no catalog command. Pinned IDs go stale
  // as GitHub retires models, and `--model` errors on a retired one, so keep
  // this in step with the "Supported models" table of the Copilot CLI reference
  // (docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference).
  // Omitting `--model` is the CLI default and is not an entry. Claude Sonnet
  // 4.6 stays out although annual-plan subscribers keep it: the CLI reference
  // does not list it.
  models: [
    { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", shortLabel: "Sonnet 5.5" },
    { id: "claude-opus-5.5", name: "Claude Opus 5.5", shortLabel: "Opus 5.5" },
    { id: "claude-haiku-5.5", name: "Claude Haiku 5.5", shortLabel: "Haiku 5.5" },
    { id: "claude-haiku-4.5", name: "Claude Haiku 4.5", shortLabel: "Haiku 4.5" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", shortLabel: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra", shortLabel: "GPT-6 Astra" },
    { id: "gpt-6-luna", name: "GPT-6 Luna", shortLabel: "GPT-6 Luna" },
    { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", shortLabel: "GPT-5.3" },
    { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", shortLabel: "Gem 3.8 Flash" },
  ],
  // Earlier bundled IDs GitHub has deprecated, from its changelog. Panes and
  // recipes that saved one relaunch without it, with a notice naming it,
  // because `--model <retired id>` fails the launch.
  retiredModels: {
    "gemini-3-pro-preview": "2026-03-26",
    "gpt-5.2": "2026-06-05",
    "gemini-2.5-pro": "2026-07-31",
    "gemini-3.1-pro-preview": "2026-09-01",
    "claude-opus-4.5": "2026-09-01",
    "claude-opus-4.6": "2026-09-01",
    "claude-sonnet-4.5": "2026-09-01",
    // Individual annual-plan subscribers keep it, everyone else is refused; the
    // drop's notice names it, so a subscriber sees what changed.
    "claude-sonnet-4.6": "2026-09-01",
    "gpt-5.4": "2026-10-19",
    "gpt-5.4-mini": "2026-10-19",
    "gpt-5-mini": "2026-10-19",
  },
  version: {
    args: ["--version"],
    npmPackage: "@github/copilot",
    githubRepo: "github/copilot-cli",
    releaseNotesUrl: "https://github.com/github/copilot-cli/releases",
  },
  update: {
    npm: "npm install -g @github/copilot@latest",
  },
  signInArgs: ["login"],
  install: {
    docsUrl: "https://github.com/github/copilot-cli#readme",
    byOs: {
      macos: [
        {
          label: "npm",
          commands: ["npm install -g @github/copilot"],
        },
      ],
      linux: [
        {
          label: "npm",
          commands: ["npm install -g @github/copilot"],
        },
        // GitHub's install script: run without sudo it installs to
        // ~/.local/bin, so it needs neither npm nor root.
        {
          label: "curl",
          commands: ["curl -fsSL https://gh.io/copilot-install | bash"],
        },
      ],
      windows: [
        {
          label: "npm",
          commands: ["npm install -g @github/copilot"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Verify installation with: copilot --version",
      "Run 'copilot login' to authenticate after installing",
    ],
  },
  capabilities: {
    scrollback: 10000,
    launchMcp: { format: "copilot-additional-mcp-config" },
    blockMouseReporting: true,
    resizeStrategy: "settled",
    supportsBracketedPaste: true,
    // Ink TUI needs a gap between pasted body and the CR submit; see issue #5830.
    submitEnterDelayMs: 200,
    // Same Ink-TUI constraint applies to /exit on shutdown: the body and CR must
    // arrive as one write, or Copilot treats the gap as slow typing and never
    // submits the slash command. Matches Claude (also Ink-based).
    quitSubmitMode: "single-write",
  },
  detection: {
    primaryPatterns: ["\\(Esc to cancel\\)", "[∙∘○◎◉]\\s+.+\\(Esc to cancel\\)"],
    fallbackPatterns: ["[∙∘○◎◉]\\s+\\w"],
    bootCompletePatterns: ["Loading environment:"],
    promptPatterns: ["^\\s*>\\s*$", "^\\s*>\\s"],
    promptHintPatterns: ["^\\s*>\\s*$"],
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.75,
    promptConfidence: 0.85,
  },
  resume: {
    kind: "session-id",
    args: (sessionId: string) => ["--resume=" + sessionId],
    quitCommand: "/exit",
    sessionIdPattern: "copilot --resume=([\\w-]+)",
    // No `resumeLatestArgs`: `--continue` can land on a session from another
    // folder, which would reopen another project's conversation here.
  },
  authCheck: {
    // GitHub Copilot CLI primarily stores auth in the OS keychain
    // (macOS Keychain under "copilot-cli", Linux libsecret/GNOME Keyring).
    // ~/.copilot/config.json is written as a fallback when the keychain
    // is unavailable (headless Linux, CI). We intentionally do NOT probe
    // ~/.config/gh/hosts.yml — that file is populated by any `gh auth login`
    // for general GitHub CLI use, not specifically Copilot, so presence
    // does not imply a Copilot subscription or active auth. Keychain-auth
    // users get `authConfirmed: false` but remain launchable.
    configPathsAll: [".copilot/config.json"],
  },
  account: { kind: "fixed" },
  // COPILOT_PROVIDER_TYPE, _BASE_URL, _API_KEY and _WIRE_API name one
  // provider for a launch, with COPILOT_MODEL its model
  // (docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-byok-models).
  // _API_KEY_COMMAND and _BEARER_TOKEN outrank _API_KEY, so whichever the
  // route doesn't give the key is cleared, along with _HEADERS.
  // The Anthropic route sends the key as a Bearer token, as Claude Code does
  // (`copilot help providers`).
  inferenceEndpoints: {
    routes: [
      {
        kind: "env",
        family: "openai-chat",
        env: {
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_WIRE_API: "completions",
          COPILOT_PROVIDER_BASE_URL: { baseUrl: "full" },
          COPILOT_PROVIDER_API_KEY_COMMAND: "",
          COPILOT_PROVIDER_HEADERS: "",
          COPILOT_PROVIDER_BEARER_TOKEN: "",
          COPILOT_MODEL: { model: "default" },
        },
        keyEnv: "COPILOT_PROVIDER_API_KEY",
        requiresModel: true,
      },
      {
        kind: "env",
        family: "anthropic-messages",
        env: {
          COPILOT_PROVIDER_TYPE: "anthropic",
          COPILOT_PROVIDER_BASE_URL: { baseUrl: "full" },
          COPILOT_PROVIDER_API_KEY_COMMAND: "",
          COPILOT_PROVIDER_HEADERS: "",
          COPILOT_PROVIDER_API_KEY: "",
          COPILOT_MODEL: { model: "default" },
        },
        keyEnv: "COPILOT_PROVIDER_BEARER_TOKEN",
        requiresModel: true,
      },
      {
        kind: "env",
        family: "openai-responses",
        env: {
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_WIRE_API: "responses",
          COPILOT_PROVIDER_BASE_URL: { baseUrl: "full" },
          COPILOT_PROVIDER_API_KEY_COMMAND: "",
          COPILOT_PROVIDER_HEADERS: "",
          COPILOT_PROVIDER_BEARER_TOKEN: "",
          COPILOT_MODEL: { model: "default" },
        },
        keyEnv: "COPILOT_PROVIDER_API_KEY",
        requiresModel: true,
      },
    ],
  },
  prerequisites: [
    {
      tool: "copilot",
      label: "GitHub Copilot CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://github.com/github/copilot-cli",
    },
  ],
};
