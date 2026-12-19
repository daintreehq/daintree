import type { AgentConfig } from "../agentRegistry.js";
import { DAINTREE_INFERENCE_KEY_ENV } from "../inferenceEndpoints.js";
import { buildLaunchMcpInjection } from "../launchMcp.js";

export const config: AgentConfig = {
  id: "opencode",
  name: "OpenCode",
  command: "opencode",
  // A bare positional is a project PATH (verified on 1.14.48): --prompt
  // seeds the TUI, and the run subcommand is the one-shot path.
  initialPromptForm: {
    interactive: { args: ["--prompt", "{prompt}"] },
    headless: { args: ["run", "{prompt}"] },
  },
  // OpenCode's curl installer (https://opencode.ai/install) lands the binary
  // under ~/.opencode/bin when ~/.local/bin and XDG_BIN_DIR are unset;
  // otherwise it uses ~/.local/bin (already covered by getUnixFallbackPaths).
  nativePaths: ["~/.opencode/bin/opencode", "~/.local/bin/opencode"],
  color: "#10b981",
  iconId: "opencode",
  supportsContextInjection: true,
  tooltip: "Open-source CLI",
  usageUrl: "https://opencode.ai/",
  externalLinks: [{ label: "View docs", url: "https://opencode.ai/docs/" }],
  // The registry entry targets the OpenCode 1 CLI (`--mini`, `-s`). OpenCode 2
  // also installs an `opencode` binary, and the unqualified homebrew-core
  // formula is V2, so every install option here must resolve to V1. The
  // version feed uses anomalyco/opencode (opencode-ai/opencode is an archived,
  // unrelated project).
  version: {
    args: ["--version"],
    githubRepo: "anomalyco/opencode",
    npmPackage: "opencode-ai",
    releaseNotesUrl: "https://github.com/anomalyco/opencode/releases",
    // OpenCode 2 moved `--mini` and `-m` under its `mini` subcommand, so this
    // entry's launch prints root help and exits there (#18472).
    unsupportedInteractiveMajors: [2],
    unsupportedMajorFix:
      "Daintree runs OpenCode 1 for now. Put a 1.x copy first on this host with 'npm install -g opencode-ai@latest', or, for Homebrew's 'opencode' formula, 'brew uninstall opencode' and then 'brew install anomalyco/tap/opencode'.",
  },
  update: {
    npm: "npm install -g opencode-ai@latest",
    brew: "brew upgrade anomalyco/tap/opencode",
    curl: "curl -fsSL https://opencode.ai/install | bash",
  },
  signInArgs: ["auth", "login"],
  install: {
    docsUrl: "https://opencode.ai/docs/",
    byOs: {
      macos: [
        {
          label: "curl",
          commands: ["curl -fsSL https://opencode.ai/install | bash"],
        },
        {
          label: "npm",
          commands: ["npm install -g opencode-ai@latest"],
        },
        {
          label: "Homebrew",
          commands: ["brew install anomalyco/tap/opencode"],
        },
      ],
      windows: [
        {
          label: "npm",
          commands: ["npm install -g opencode-ai@latest"],
        },
        {
          label: "Scoop",
          commands: ["scoop install main/opencode"],
        },
        {
          label: "Chocolatey",
          commands: ["choco install opencode"],
        },
      ],
      linux: [
        {
          label: "curl",
          commands: ["curl -fsSL https://opencode.ai/install | bash"],
        },
        {
          label: "npm",
          commands: ["npm install -g opencode-ai@latest"],
        },
        {
          label: "Homebrew",
          commands: ["brew install anomalyco/tap/opencode"],
        },
        {
          label: "Paru (Arch)",
          commands: ["paru -S opencode-bin"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Ensure Node.js is installed for npm-based installation",
      "Verify installation with: opencode --version",
      "Daintree targets OpenCode 1 (1.x); OpenCode 2 uses the same 'opencode' command but is not supported. If 'opencode --version' reports 2.x (e.g. from 'brew install opencode'), run 'brew uninstall opencode' and then 'brew install anomalyco/tap/opencode', or use 'npm install -g opencode-ai@latest'",
      "Run '/connect' in OpenCode to configure LLM provider",
      "For provider setup, authenticate at opencode.ai/auth",
    ],
  },
  capabilities: {
    scrollback: 10000,
    launchMcp: buildLaunchMcpInjection("opencode-config-content"),
    // Bubble Tea full-screen TUI — renderer-side `blockAltScreen` garbles it
    // (same constraint as Crush), so we can't strip the alt-screen escape.
    // Instead default it inline via OpenCode's own `--mini` (the minimal
    // scrollback-native interface): verified to emit no alt-screen enter and no
    // mouse-reporting, so output lands in Daintree's WebGL scrollback and stays
    // selectable with our native selection layer. Every launch is inline (#16356).
    blockAltScreen: false,
    inlineModeFlag: "--mini",
    resizeStrategy: "default",
    supportsBracketedPaste: true,
    softNewlineSequence: "\n",
    ignoredInputSequences: ["\n", "\x1b\r"],
    // Says it outright: "press esc again to interrupt" — the second press is
    // the CLI's own requirement, not a Daintree convention.
    interrupt: "double-escape",
  },
  env: {
    COLORFGBG: "15;0",
  },
  detection: {
    primaryPatterns: [
      // @generated:opencode:primaryPatterns:start
      "[⣾⣽⣻⢿⡿⣟⣯⣷]\\s+[^\\n]{2,80}\\s*\\(.*esc",
      "[·•●]\\s+(Generating|Building tool call|Waiting for tool response)",
      "press\\s+esc\\s+(again\\s+)?to\\s+(interrupt|exit\\s+cancel)",
      "esc\\s*(again\\s+)?to\\s+(interrupt|cancel)",
      // @generated:opencode:primaryPatterns:end
    ],
    fallbackPatterns: [
      // @generated:opencode:fallbackPatterns:start
      "[⣾⣽⣻⢿⡿⣟⣯⣷]\\s+\\w",
      "working[…\\.]+",
      "generating",
      "waiting for tool response",
      "building tool call",
      // @generated:opencode:fallbackPatterns:end
    ],
    bootCompletePatterns: [
      // @generated:opencode:bootCompletePatterns:start
      "Ask anything",
      "Build\\s+OpenCode",
      // @generated:opencode:bootCompletePatterns:end
    ],
    promptPatterns: ["^\\s*[›❯>]\\s*", "Ask anything"],
    promptHintPatterns: ["Ask anything"],
    completionPatterns: [
      // @generated:opencode:completionPatterns:start
      "Task\\s+completed",
      "\\d+\\s+files?\\s+changed",
      // @generated:opencode:completionPatterns:end
    ],
    completionConfidence: 0.9,
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.7,
    promptConfidence: 0.85,
  },
  resume: {
    kind: "session-id",
    args: (sessionId: string) => ["-s", sessionId],
    quitCommand: "/quit",
    sessionIdPattern: "opencode -s ([\\w-]+)",
    resumeLatestArgs: ["--continue"],
  },
  authCheck: {
    // OpenCode v1.4.6+ uses XDG-compliant config paths on all platforms
    configPathsAll: [".config/opencode/opencode.json", ".local/share/opencode/auth.json"],
    // OpenCode is provider-agnostic and accepts provider credentials
    // directly from env vars (ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY),
    // so any of these is a sufficient signal that the CLI is usable.
    envVar: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"],
  },
  account: { kind: "api-key", keyVars: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY"] },
  // OpenCode 1.x `provider.<id>` blocks (opencode.ai/v1/docs/providers), where
  // the AI SDK package decides the protocol. @ai-sdk/anthropic's base ends in
  // /v1, which an Anthropic base for Claude Code leaves off.
  inferenceEndpoints: {
    routes: [
      {
        kind: "opencode-config",
        family: "openai-chat",
        npm: "@ai-sdk/openai-compatible",
        keyEnv: DAINTREE_INFERENCE_KEY_ENV,
        requiresModel: true,
      },
      {
        kind: "opencode-config",
        family: "anthropic-messages",
        npm: "@ai-sdk/anthropic",
        baseUrlSuffix: "/v1",
        keyEnv: DAINTREE_INFERENCE_KEY_ENV,
        requiresModel: true,
      },
      {
        kind: "opencode-config",
        family: "openai-responses",
        npm: "@ai-sdk/openai",
        keyEnv: DAINTREE_INFERENCE_KEY_ENV,
        requiresModel: true,
      },
      // @ai-sdk/google's base ends in /v1beta, which a Gemini base leaves off.
      {
        kind: "opencode-config",
        family: "gemini",
        npm: "@ai-sdk/google",
        baseUrlSuffix: "/v1beta",
        keyEnv: DAINTREE_INFERENCE_KEY_ENV,
        requiresModel: true,
      },
    ],
  },
  prerequisites: [
    {
      tool: "opencode",
      label: "OpenCode CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://opencode.ai/docs/",
    },
  ],
};
