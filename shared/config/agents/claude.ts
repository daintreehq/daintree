import type { AgentConfig } from "../agentRegistry.js";
import { standardConfigLocations } from "./completionSourceHelpers.js";

export const config: AgentConfig = {
  id: "claude",
  name: "Claude",
  command: "claude",
  // Claude: a bare positional seeds the TUI; -p is print mode.
  initialPromptForm: {
    interactive: { args: ["{prompt}"] },
    headless: { args: ["-p", "{prompt}"] },
  },
  // Anthropic's native installer places the symlink at ~/.local/bin/claude
  // on macOS/Linux (with a versioned binary under ~/.local/share/claude) and
  // the binary at %USERPROFILE%\.local\bin\claude.exe on Windows. The first
  // entry covers both: `~` is the user profile on Windows and the probe
  // appends executable extensions there. WinGet links claude.exe into its
  // user-scope or machine-scope Links directory instead. Probing these keeps
  // users from being reported "missing" when none of them is on the Electron
  // process PATH.
  nativePaths: [
    "~/.local/bin/claude",
    "%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\claude.exe",
    "%ProgramFiles%\\WinGet\\Links\\claude.exe",
  ],
  npmGlobalPackage: "@anthropic-ai/claude-code",
  color: "#CC785C",
  iconId: "claude",
  tooltip: "Anthropic's CLI",
  supportsContextInjection: true,
  // #11282 phase 5: Claude Code stores sessions per-folder under
  // ~/.claude/projects/<cwd-slug>/ with no cross-path resume and no documented
  // migration command; Daintree must not touch that private store (#4100).
  //
  // #11949 scopes that: the prohibition is on *writing* — moving a conversation
  // between paths, or planting hooks and settings to make one behave. Opening
  // the files Claude Code has already written, and only for the session id
  // Daintree itself minted below, is a different act and is allowed. It is also
  // the only route left for showing subagents: the documented alternatives
  // write the user's settings.json or run Claude headless. See
  // electron/services/claude/ClaudeSubagentReader.ts, which reads and never
  // writes.
  continuity: {
    tier: "provider-migration",
    detail: "Claude Code stores this conversation per-folder and can't resume it after the move",
  },
  supports: {
    mcpInjection: "project-config",
    settingsOverlay: true,
    permissionBypass: true,
    trustDialog: true,
    versionProbe: true,
    tier: "stable",
  },
  assistantMinVersion: "1.0.0",
  shortcut: "Cmd/Ctrl+Alt+C",
  usageUrl: "https://claude.ai/settings/usage",
  externalLinks: [{ label: "View usage", url: "https://claude.ai/settings/usage" }],
  version: {
    args: ["--version"],
    githubRepo: "anthropics/claude-code",
    npmPackage: "@anthropic-ai/claude-code",
    releaseNotesUrl: "https://github.com/anthropics/claude-code/releases/tag/v{version}",
  },
  update: {
    npm: "npm install -g @anthropic-ai/claude-code@latest",
  },
  // The commands follow https://code.claude.com/docs/en/setup. npm stays each
  // platform's first block, which is Agent Setup's one-click default, so an
  // install that worked keeps working. The native installer comes next: a
  // standalone binary in ~/.local/bin that needs no Node, no Homebrew and no
  // root, which makes it what the npm permission callout offers when a system
  // Node (apt, NodeSource, the nodejs.org installer) keeps its global packages
  // in a root-owned folder. It pipes into a shell, so it stays copy-only. On
  // macOS and Windows the package manager (Homebrew, WinGet), which runs without
  // a shell, comes last.
  signInArgs: ["auth", "login"],
  // `claude auth login` arrived in 2.1.41; before it, those words were a prompt.
  signInMinVersion: "2.1.41",
  signInPrompt: "/login",
  install: {
    docsUrl: "https://code.claude.com/docs/en/setup",
    byOs: {
      macos: [
        {
          label: "npm",
          commands: ["npm install -g @anthropic-ai/claude-code"],
        },
        {
          label: "curl",
          commands: ["curl -fsSL https://claude.ai/install.sh | bash"],
        },
        {
          label: "Homebrew",
          commands: ["brew install --cask claude-code"],
        },
      ],
      windows: [
        {
          label: "npm",
          commands: ["npm install -g @anthropic-ai/claude-code"],
        },
        {
          label: "PowerShell",
          commands: ["irm https://claude.ai/install.ps1 | iex"],
        },
        {
          label: "winget",
          // The agreement flags are part of the canonical command, as for every
          // other winget install here, so the copied and the one-click command
          // are the same string: without them winget waits on a source-agreement
          // prompt that piped stdio never shows.
          commands: [
            "winget install --id Anthropic.ClaudeCode -e --source winget --accept-source-agreements --accept-package-agreements",
          ],
        },
      ],
      linux: [
        {
          label: "npm",
          commands: ["npm install -g @anthropic-ai/claude-code"],
        },
        {
          label: "curl",
          commands: ["curl -fsSL https://claude.ai/install.sh | bash"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "npm installs need Node.js 22 or later; the native installer, Homebrew and WinGet don't",
      "Verify installation with: claude --version",
      "Run 'claude auth login' to authenticate after installing",
    ],
  },
  // `claude --model` takes either a full name (`claude-fable-5`) or an alias
  // for the latest model in a family. Aliases are the right shape here: a
  // pinned ID goes stale on every release, an alias never does.
  models: [
    { id: "opus", name: "Opus", shortLabel: "Opus" },
    { id: "fable", name: "Fable", shortLabel: "Fable" },
    { id: "haiku", name: "Haiku", shortLabel: "Haiku" },
    { id: "sonnet", name: "Sonnet", shortLabel: "Sonnet" },
  ],
  curatedModels: true,
  contextWindow: 200_000,
  capabilities: {
    scrollback: 10000,
    launchMcp: { format: "claude-mcp-config" },
    resizeStrategy: "default",
    // Claude Code picks its fullscreen (alternate-screen) renderer from the
    // user's `tui` setting, `CLAUDE_CODE_NO_FLICKER=1` or its own rollout gates.
    // This variable outranks all three (verified against 2.1.319). Stripping
    // DECSET 1049 instead would leave that renderer drawing absolute frames
    // onto the main buffer, the garbling OpenCode hit.
    inlineModeEnv: { CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "1" },
    inlineModeCommand: "/tui default",
    supportsBracketedPaste: true,
    // Composer shows `[Image #N]` for a lone bracketed-pasted image path (#12792).
    imageInput: "bracketed-path",
    softNewlineSequence: "\x1b\r",
    ignoredInputSequences: ["\x1b\r"],
    // Switch model, toggle extended thinking, toggle fast mode
    // (code.claude.com/docs/en/interactive-mode).
    altChords: ["p", "t", "o"],
    quitSubmitMode: "single-write",
    // Prints "esc to interrupt" in its own working footer — the same hint the
    // primary patterns below match on.
    interrupt: "double-escape",
    // A message submitted mid-turn shows as queued and is read at the next
    // step, so a terminal notice need not wait for this pane to settle.
    queuesInputWhileWorking: true,
    // Not reliably carried by `--resume`, so it rides the persisted launch
    // flags and is re-passed on every relaunch.
    appendSystemPrompt: { flag: "--append-system-prompt" },
  },
  detection: {
    primaryPatterns: [
      // @generated:claude:primaryPatterns:start
      "[·*✢✳✶✻✽●✼✾⟡◇◆○]\\s+[^()\\n]{2,80}\\s*\\(esc to interrupt",
      "esc to interrupt(?:[^)\\n]{0,20}\\)?|[^)\\n]{0,60}\\))$",
      "\\(\\d+s\\s*[·•]\\s*esc to interrupt",
      // @generated:claude:primaryPatterns:end
    ],
    fallbackPatterns: [
      // @generated:claude:fallbackPatterns:start
      "[✢✳✶✻✽●]\\s+\\w+…",
      // @generated:claude:fallbackPatterns:end
    ],
    bootCompletePatterns: [
      // @generated:claude:bootCompletePatterns:start
      "claude\\s+code\\s+v?\\d",
      // @generated:claude:bootCompletePatterns:end
    ],
    promptPatterns: ["^\\s*>\\s*", "^\\s*❯\\s*"],
    promptHintPatterns: ["bypass permissions", "^\\s*>\\s+Try\\b"],
    // Its generic select footer ("↑/↓ choose · ←/→ change size · enter
    // confirm · esc not now"), drawn under every unnumbered option list, such
    // as the autocompact choice, whatever the dialog asks (#16209).
    choiceDialogFooterPatterns: ["^\\s*↑/↓\\s.*\\benter\\s+(?:to\\s+)?confirm\\b"],
    completionPatterns: [
      // @generated:claude:completionPatterns:start
      "[✢✳✶✻✽●]\\s+\\w+\\s+for\\s+\\d",
      "Total cost:\\s+\\$\\d",
      "Total duration",
      "\\$\\d+\\.\\d+\\s*·\\s*\\d+\\s*tokens",
      "Task\\s+completed",
      // @generated:claude:completionPatterns:end
    ],
    completionConfidence: 0.9,
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.75,
    promptConfidence: 0.85,
  },
  // Captured from 2.1.317 (#16189): the prompt is `❯` and a no-break space at
  // column 0, framed by `─` rules. The generated suggestion and the static
  // `Try "…"` placeholder are drawn by one renderer, so only the placeholder's
  // fixed wording tells them apart.
  inputSuggestion: {
    label: "Claude Code",
    style: "dim",
    promptRowPattern: "^❯(?:\\s|$)",
    borderPattern: "^─{3,}",
    placeholderPatterns: ['^Try ".*"$'],
  },
  // Captured from 2.1.348 (#18516): while a request waits on the API, the
  // banner takes the working row's place and only its minute countdown moves.
  liveRequestStatus: {
    rowPattern: "^[·*✢✳✶✻✽●✼✾⟡◇◆○]?\\s*Waiting for API response\\b",
    interruptFooterPattern: "^esc to interrupt\\b",
  },
  resume: {
    kind: "session-id",
    args: (sessionId: string) => ["--resume", sessionId],
    quitCommand: "/quit",
    sessionIdPattern: "claude --resume ([\\w-]+)",
    // Interactive and `-p` alike, then exit 1. Verified against Claude Code 2.1.316.
    refusalPattern: "No conversation found with session ID",
    resumeLatestArgs: ["--continue"],
    // #11782: Claude Code accepts the session id up front, so we mint it at
    // launch instead of scraping it back out at teardown. `--resume` reuses
    // that same id on every later relaunch (only `--fork-session` mints a new
    // one), which makes the id stable for the life of the conversation. Until
    // the first message there is no conversation to resume, but the CLI accepts
    // the same id again, which is how spawn restores an untouched pane (#12371).
    // The run can still leave it: `/resume` and `/clear` move the CLI to
    // another id, which only the exit farewell names (#16377, 2.1.319).
    assignSessionIdArgs: (sessionId: string) => ["--session-id", sessionId],
  },
  help: {
    args: [],
  },
  authCheck: {
    // Claude Code CLI persists auth/session state in ~/.claude.json (the
    // single file), not ~/.claude/config.json. ANTHROPIC_API_KEY is also a
    // first-class auth signal supported directly by the CLI.
    configPathsAll: [".claude.json", ".claude/config.json"],
    envVar: "ANTHROPIC_API_KEY",
  },
  // CLAUDE_CONFIG_DIR gives each folder its own settings, history and login,
  // and keys the macOS Keychain entry to the folder too.
  account: { kind: "config-folder", envVar: "CLAUDE_CONFIG_DIR", defaultDir: ".claude" },
  // Claude Code appends /v1/messages to ANTHROPIC_BASE_URL and sends
  // ANTHROPIC_AUTH_TOKEN as a Bearer token. An inherited ANTHROPIC_API_KEY or
  // ANTHROPIC_CUSTOM_HEADERS would go to the gateway too, so both are cleared
  // (code.claude.com/docs/en/env-vars, /docs/en/llm-gateway-connect).
  inferenceEndpoints: {
    routes: [
      {
        kind: "env",
        family: "anthropic-messages",
        env: {
          ANTHROPIC_BASE_URL: { baseUrl: "full" },
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_CUSTOM_HEADERS: "",
          ANTHROPIC_MODEL: { model: "default" },
          ANTHROPIC_DEFAULT_OPUS_MODEL: { model: "opus" },
          ANTHROPIC_DEFAULT_SONNET_MODEL: { model: "sonnet" },
          ANTHROPIC_DEFAULT_HAIKU_MODEL: { model: "haiku" },
        },
        keyEnv: "ANTHROPIC_AUTH_TOKEN",
      },
    ],
  },
  prerequisites: [
    {
      tool: "claude",
      label: "Claude CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://code.claude.com/docs/en/setup",
    },
  ],
  envSuggestions: [
    { key: "ANTHROPIC_AUTH_TOKEN", hint: "API key or auth token" },
    {
      key: "ANTHROPIC_BASE_URL",
      hint: "Override API base URL (e.g. https://api.z.ai/api/anthropic)",
    },
    { key: "ANTHROPIC_DEFAULT_OPUS_MODEL", hint: "Override Opus model ID" },
    { key: "ANTHROPIC_DEFAULT_SONNET_MODEL", hint: "Override Sonnet model ID" },
    { key: "ANTHROPIC_DEFAULT_HAIKU_MODEL", hint: "Override Haiku model ID" },
    { key: "API_TIMEOUT_MS", hint: "Request timeout in ms (e.g. 3000000)" },
    {
      key: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
      hint: "Any value stops telemetry and updates, and hides Monitor",
    },
  ],
  // Each routed template follows its provider's published Claude Code setup.
  // Claude Code appends `/v1/messages` to ANTHROPIC_BASE_URL, so the base is
  // never an OpenAI-style `/v1` path. The key goes in ANTHROPIC_AUTH_TOKEN,
  // left blank for the user to fill; an empty ANTHROPIC_API_KEY keeps an
  // inherited Anthropic key from taking over where the provider's guide says so.
  providerTemplates: [
    {
      id: "anthropic-native",
      name: "Anthropic (native)",
      description: "Direct Anthropic API connection.",
    },
    {
      id: "zai",
      name: "Z.AI",
      description: "Anthropic-compatible via Z.AI.",
      env: {
        ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: "",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.2",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-4.7",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-4.5-air",
        API_TIMEOUT_MS: "3000000",
      },
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      description: "Model routing via OpenRouter.",
      env: {
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
        ANTHROPIC_AUTH_TOKEN: "",
        ANTHROPIC_API_KEY: "",
      },
    },
    {
      id: "deepseek",
      name: "DeepSeek",
      description: "Anthropic-compatible via DeepSeek.",
      env: {
        ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
        ANTHROPIC_AUTH_TOKEN: "",
      },
    },
    {
      id: "ollama",
      name: "Ollama (local)",
      description: "Local models via Ollama.",
      env: {
        ANTHROPIC_BASE_URL: "http://localhost:11434",
        // Ollama's documented non-secret placeholder; the local server ignores it.
        ANTHROPIC_AUTH_TOKEN: "ollama",
        ANTHROPIC_API_KEY: "",
      },
    },
    {
      id: "custom-anthropic",
      name: "Custom (Anthropic-compatible)",
      description: "Custom endpoint serving the Anthropic Messages API.",
    },
  ],
  completionSources: [
    {
      id: "builtin",
      trigger: "/",
      sourcePrecedence: 0,
      discovery: { method: "static", catalog: "builtin-slash-commands" },
    },
    {
      id: "commands",
      trigger: "/",
      sourcePrecedence: 10,
      discovery: {
        method: "directory",
        parser: "markdown-frontmatter",
        derive: { labelPrefix: "/", kind: "command", fallbackDescription: "Custom command" },
        locations: standardConfigLocations({
          dotDir: ".claude",
          sub: "commands",
          configDirEnv: "CLAUDE_CONFIG_DIR",
          lowerName: "claude",
          appName: "Claude",
        }),
      },
    },
    {
      // Native Claude skills only. Claude Code declined the `.agents/skills`
      // convention (anthropics/claude-code#56193) — Daintree translates that
      // shared tree into `.claude/skills` for assistant sessions
      // (AssistantContentMirror), so a regular Claude terminal reads only
      // `.claude/skills`. Codex is the agent that reads `.agents/skills`.
      id: "skills",
      trigger: "/",
      sourcePrecedence: 20,
      discovery: {
        method: "directory",
        parser: "skill-dir",
        derive: {
          labelPrefix: "/",
          kind: "skill",
          idNamespace: "skill",
          fallbackDescription: "Skill",
        },
        locations: standardConfigLocations({
          dotDir: ".claude",
          sub: "skills",
          configDirEnv: "CLAUDE_CONFIG_DIR",
          lowerName: "claude",
          appName: "Claude",
        }),
      },
    },
  ],
};
