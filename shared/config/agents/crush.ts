import type { AgentConfig } from "../agentRegistry.js";

export const config: AgentConfig = {
  id: "crush",
  name: "Crush",
  command: "crush",
  // The run subcommand is the only prompt path. The root TUI has no pre-seed
  // flag, so the interactive positional form is best-effort.
  initialPromptForm: {
    interactive: { args: ["{prompt}"], caveat: "may-be-ignored" },
    headless: { args: ["run", "{prompt}"] },
  },
  // `go install github.com/charmbracelet/crush@latest` lands the binary at
  // ~/go/bin/crush, which is not on PATH for sandboxed Electron processes.
  // Homebrew (charmbracelet/tap/crush) installs to a brew-managed prefix
  // already covered by getUnixFallbackPaths. On Windows, winget/Scoop shims and
  // the npm-global bin are found through PATH and the `packages.npm` probe.
  nativePaths: ["~/go/bin/crush"],
  color: "#E864A4",
  iconId: "crush",
  supportsContextInjection: true,
  // #11282 phase 5: Crush omits `resume` (its `--continue` isn't stable yet), so
  // there's no conversation to preserve across a move by design.
  continuity: {
    tier: "unavailable",
    detail: "Crush doesn't support resuming a conversation",
  },
  tooltip: "Charm's CLI",
  usageUrl: "https://github.com/charmbracelet/crush",
  version: {
    args: ["--version"],
    githubRepo: "charmbracelet/crush",
    releaseNotesUrl: "https://github.com/charmbracelet/crush/releases",
  },
  update: {
    go: "go install github.com/charmbracelet/crush@latest",
    brew: "brew upgrade crush",
  },
  install: {
    docsUrl: "https://github.com/charmbracelet/crush#readme",
    byOs: {
      macos: [
        {
          label: "Homebrew",
          commands: ["brew install charmbracelet/tap/crush"],
        },
        {
          label: "Go",
          commands: ["go install github.com/charmbracelet/crush@latest"],
        },
      ],
      linux: [
        {
          label: "Homebrew",
          commands: ["brew install charmbracelet/tap/crush"],
        },
        {
          label: "Go",
          commands: ["go install github.com/charmbracelet/crush@latest"],
        },
      ],
      windows: [
        {
          label: "winget",
          commands: [
            "winget install --id charmbracelet.crush -e --source winget --accept-source-agreements --accept-package-agreements",
          ],
        },
        {
          label: "Scoop",
          commands: [
            "scoop bucket add charm https://github.com/charmbracelet/scoop-bucket.git",
            "scoop install crush",
          ],
        },
        {
          label: "npm",
          commands: ["npm install -g @charmland/crush"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Verify installation with: crush --version",
      "If installed via `go install`, ensure ~/go/bin is on PATH",
      "Configure providers via the Catwalk catalog inside Crush",
    ],
  },
  packages: {
    go: "github.com/charmbracelet/crush",
    brew: "charmbracelet/tap/crush",
    npm: "@charmland/crush",
    winget: "charmbracelet.crush",
    scoop: { bucket: "charm", name: "crush" },
  },
  capabilities: {
    scrollback: 10000,
    // Crush is a Bubble Tea full-screen TUI — alt-screen MUST stay enabled
    // for the UI to render. Do NOT set `blockAltScreen: true` (see
    // shared/config/__tests__/agentRegistry.test.ts:636 for the opencode
    // precedent and lessons #3417 on Bubble Tea agents).
    blockMouseReporting: true,
    resizeStrategy: "settled",
    supportsBracketedPaste: true,
    softNewlineSequence: "\n",
    ignoredInputSequences: ["\n", "\x1b\r"],
  },
  env: {
    // Suppress Crush's startup provider-catalog auto-update so launches stay
    // deterministic across worktrees and don't race against network state.
    CRUSH_DISABLE_PROVIDER_AUTO_UPDATE: "1",
  },
  envSuggestions: [
    {
      key: "CRUSH_DISABLE_PROVIDER_AUTO_UPDATE",
      hint: "Set to 1 to skip Catwalk provider catalog auto-updates on launch.",
    },
    {
      key: "CRUSH_DISABLE_METRICS",
      hint: "Set to 1 to disable Charm telemetry reporting.",
    },
    {
      key: "CRUSH_SKILLS_DIR",
      hint: "Override the directory Crush loads custom skills from.",
    },
  ],
  detection: {
    primaryPatterns: [
      // Bubble Tea Mini spinner frames followed by a status string
      "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\\s+\\w",
      // Generic working hints that may appear without a spinner frame
      "thinking[…\\.]+",
      "generating",
      "running tool",
    ],
    fallbackPatterns: ["[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\\s", "working[…\\.]+"],
    bootCompletePatterns: ["Remember your first Crush\\?", "Type a message"],
    promptPatterns: ["^\\s*❯\\s*", "^\\s*>\\s*"],
    promptHintPatterns: ["^\\s*❯\\s*$"],
    completionPatterns: ["Task\\s+completed", "\\$\\d+\\.\\d+\\s+·\\s+\\d+\\s+tokens"],
    completionConfidence: 0.9,
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.7,
    promptConfidence: 0.85,
  },
  // Crush has no `/quit` command and Ctrl+C triggers a confirmation dialog,
  // so we omit `resume` and let the PTY host kill the process on shutdown.
  // The `--continue` flag is not part of Crush's stable CLI surface; if/when
  // it ships, switch to `kind: "project-scoped"` with `args: () => ["--continue"]`.
  authCheck: {
    // Crush stores provider credentials under the standard XDG config tree.
    // Catwalk-managed providers also accept env vars (ANTHROPIC_API_KEY etc.)
    // as a sufficient auth signal, mirroring opencode.
    configPathsAll: [".config/crush/crush.json"],
    envVar: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"],
  },
  account: { kind: "api-key", keyVars: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"] },
  inferenceEndpoints: { unsupported: "Crush reads custom providers only from crush.json" },
  prerequisites: [
    {
      tool: "crush",
      label: "Crush CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://github.com/charmbracelet/crush",
    },
  ],
};
