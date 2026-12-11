import type { AgentConfig } from "../agentRegistry.js";

export const config: AgentConfig = {
  id: "amp",
  name: "Amp",
  command: "amp",
  // -x/--execute runs one-shot. The TUI ignores positionals, so the
  // interactive positional form is best-effort.
  initialPromptForm: {
    interactive: { args: ["{prompt}"], caveat: "may-be-ignored" },
    headless: { args: ["-x", "{prompt}"] },
  },
  color: "#F34E3F",
  iconId: "amp",
  supportsContextInjection: true,
  tooltip: "Sourcegraph's CLI",
  usageUrl: "https://ampcode.com/",
  externalLinks: [{ label: "View docs", url: "https://ampcode.com/manual" }],
  packages: {
    npm: "@ampcode/cli",
  },
  // The native installer drops the binary at ~/.amp/bin/amp and symlinks
  // ~/.local/bin/amp. Probe both — the symlink may not be on PATH for
  // GUI-launched Electron processes.
  nativePaths: ["~/.amp/bin/amp", "~/.local/bin/amp"],
  // Amp has no native Windows binary today. Setting supportsWsl makes WSL
  // installations surface in availability diagnostics; npm install also works
  // on Windows directly.
  supportsWsl: true,
  version: {
    args: ["--version"],
    npmPackage: "@ampcode/cli",
  },
  update: {
    curl: "curl -fsSL https://ampcode.com/install.sh | bash",
    npm: "npm install -g @ampcode/cli@latest",
  },
  signInArgs: ["login"],
  install: {
    docsUrl: "https://ampcode.com/manual",
    byOs: {
      macos: [
        {
          label: "curl",
          commands: ["curl -fsSL https://ampcode.com/install.sh | bash"],
        },
        {
          label: "npm",
          commands: ["npm install -g @ampcode/cli"],
        },
      ],
      linux: [
        {
          label: "curl",
          commands: ["curl -fsSL https://ampcode.com/install.sh | bash"],
        },
        {
          label: "npm",
          commands: ["npm install -g @ampcode/cli"],
        },
      ],
      windows: [
        {
          label: "npm",
          commands: ["npm install -g @ampcode/cli"],
          notes: ["Native Windows binary is not published — npm or WSL is required"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Verify installation with: amp --version",
      "Run 'amp login' to authenticate, or set AMP_API_KEY for headless use",
      "Amp is a paid product — an active ampcode.com account is required",
    ],
  },
  capabilities: {
    scrollback: 10000,
    launchMcp: { format: "amp-mcp-config" },
    blockMouseReporting: true,
    resizeStrategy: "settled",
    supportsBracketedPaste: true,
    softNewlineSequence: "\x1b\r",
    ignoredInputSequences: ["\x1b\r"],
  },
  detection: {
    // Amp ships with empty primary/fallback patterns until on-device PTY
    // capture confirms the actual spinner glyphs and working strings emitted
    // by the Ink TUI; speculative patterns risk wrong-Unicode regressions
    // (see #3941). Note: empty primaryPatterns is fallthrough, not opt-out —
    // buildPatternConfig returns undefined (dropping fallbackPatterns too)
    // and the universal pattern set applies. Opt-out semantics are #9873's
    // scope. Boot/prompt patterns are conservative and self-validating.
    primaryPatterns: [
      // @generated:amp:primaryPatterns:start
      // @generated:amp:primaryPatterns:end
    ],
    fallbackPatterns: [
      // @generated:amp:fallbackPatterns:start
      // @generated:amp:fallbackPatterns:end
    ],
    bootCompletePatterns: [
      // @generated:amp:bootCompletePatterns:start
      "amp\\s+v?\\d",
      // @generated:amp:bootCompletePatterns:end
    ],
    // Anchor-bound to avoid matching `> npm test` or other tool-result
    // chevrons; mirrors Copilot, the closest-prompt analog.
    promptPatterns: ["^\\s*>\\s*$", "^\\s*>\\s"],
    promptHintPatterns: ["^\\s*>\\s*$"],
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.75,
    promptConfidence: 0.85,
  },
  // Amp resumes a thread by ID via `amp threads continue <id>`. There's no
  // session-ID emission on quit and no slash-quit command — Ctrl+C is the
  // graceful exit signal. Without an id, `threads continue` takes the account's
  // latest thread from any folder, so there's no resume-latest form to restore.
  resume: {
    kind: "named-target",
    argsForTarget: (target: string) => ["threads", "continue", target],
    shutdownKeySequence: "\x03",
  },
  help: {
    args: [],
  },
  authCheck: {
    // Amp documents its credentials file as ~/.local/share/amp/secrets.json
    // (home-relative on macOS, Linux and Windows; https://ampcode.com/security).
    // Existence-only: the file is never read. ~/.amp/oauth is kept as a legacy
    // fallback. Installs with neither get `authConfirmed: false` but remain
    // launchable.
    configPathsAll: [".local/share/amp/secrets.json", ".amp/oauth"],
    envVar: "AMP_API_KEY",
  },
  // No variable moves an Amp login on its own: AMP_HOME is the install
  // directory, and secrets.json sits in ~/.local/share/amp (under
  // XDG_DATA_HOME on Linux only, which the other tools the agent runs read
  // too). `amp account switch` picks the account for every later amp process,
  // not one launch. An access token in AMP_API_KEY takes precedence over the
  // saved login, so a preset carrying one runs on that token's account.
  account: { kind: "api-key", keyVars: ["AMP_API_KEY"] },
  inferenceEndpoints: { unsupported: "Amp runs only on Amp's own service" },
  prerequisites: [
    {
      tool: "amp",
      label: "Amp CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://ampcode.com/manual",
    },
  ],
  envSuggestions: [
    {
      key: "AMP_API_KEY",
      hint: "Amp access token, used instead of the amp login (headless use, or another account)",
    },
    { key: "AMP_HOME", hint: "Override Amp install directory (default: ~/.amp)" },
  ],
};
