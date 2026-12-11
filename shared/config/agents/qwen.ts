import type { AgentConfig } from "../agentRegistry.js";

export const config: AgentConfig = {
  id: "qwen",
  name: "Qwen Code",
  command: "qwen",
  // Qwen Code (Gemini CLI fork): explicit -i/-p flags. Bare-positional
  // semantics have drifted between fork generations; the flags are stable.
  initialPromptForm: {
    interactive: { args: ["-i", "{prompt}"] },
    headless: { args: ["-p", "{prompt}"] },
  },
  npmGlobalPackage: "@qwen-code/qwen-code",
  color: "#615CED",
  iconId: "qwen",
  supportsContextInjection: true,
  tooltip: "Alibaba's CLI",
  version: {
    args: ["--version"],
    githubRepo: "QwenLM/qwen-code",
    npmPackage: "@qwen-code/qwen-code",
    releaseNotesUrl: "https://github.com/QwenLM/qwen-code/releases",
  },
  update: {
    npm: "npm install -g @qwen-code/qwen-code@latest",
  },
  signInPrompt: "/auth",
  install: {
    docsUrl: "https://github.com/QwenLM/qwen-code#readme",
    byOs: {
      macos: [
        {
          label: "npm",
          commands: ["npm install -g @qwen-code/qwen-code"],
        },
      ],
      windows: [
        {
          label: "npm",
          commands: ["npm install -g @qwen-code/qwen-code"],
        },
      ],
      linux: [
        {
          label: "npm",
          commands: ["npm install -g @qwen-code/qwen-code"],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Verify installation with: qwen --version",
      "Set DASHSCOPE_API_KEY (Alibaba ModelStudio) or BAILIAN_CODING_PLAN_API_KEY before launch",
      "DashScope account signup at https://dashscope.console.aliyun.com may require region-specific access",
    ],
  },
  nativePaths: ["~/.local/bin/qwen", "~/.qwen/bin/qwen"],
  models: [
    { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", shortLabel: "Coder Plus" },
    { id: "qwen3-coder-flash", name: "Qwen3 Coder Flash", shortLabel: "Coder Flash" },
  ],
  contextWindow: 1_000_000,
  capabilities: {
    scrollback: 10000,
    launchMcp: { format: "qwen-mcp-config" },
    blockAltScreen: true,
    blockMouseReporting: true,
    resizeStrategy: "settled",
    supportsBracketedPaste: false,
    softNewlineSequence: "\x1b\r",
    ignoredInputSequences: ["\x1b\r"],
  },
  detection: {
    primaryPatterns: [
      // @generated:qwen:primaryPatterns:start
      "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\\s+[^()\\n]{2,80}\\s*\\(esc to cancel",
      "esc to cancel(?:[^)\\n]{0,20}\\)?|[^)\\n]{0,60}\\))$",
      "\\(\\d+s,?\\s*esc to cancel",
      // @generated:qwen:primaryPatterns:end
    ],
    fallbackPatterns: [
      // @generated:qwen:fallbackPatterns:start
      "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\\s+\\w",
      // @generated:qwen:fallbackPatterns:end
    ],
    bootCompletePatterns: [
      // @generated:qwen:bootCompletePatterns:start
      "qwen\\s+code\\s+\\(v",
      "Tips for getting started",
      "type\\s+your\\s+message",
      // @generated:qwen:bootCompletePatterns:end
    ],
    promptPatterns: ["^\\s*>\\s*", "type\\s+your\\s+message"],
    promptHintPatterns: ["type\\s+your\\s+message", "Tips for getting started"],
    completionPatterns: [
      // @generated:qwen:completionPatterns:start
      "Response\\s+complete",
      "Finished\\s+processing",
      // @generated:qwen:completionPatterns:end
    ],
    completionConfidence: 0.9,
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.7,
    promptConfidence: 0.85,
    titleStatePatterns: {
      working: ["✦"],
      waiting: ["◇", "✋"],
    },
  },
  resume: {
    kind: "session-id",
    args: (sessionId: string) => ["--resume", sessionId],
    quitCommand: "/quit",
    sessionIdPattern: "qwen --resume ([\\w-]+)",
    // Sessions live under ~/.qwen/projects/<cwd>/chats, so this is the latest in
    // the launch directory. Bare `--resume` opens a picker.
    resumeLatestArgs: ["--continue"],
  },
  env: {
    QWEN_CLI_ALT_SCREEN: "false",
  },
  help: {
    args: [],
  },
  authCheck: {
    // Qwen Code persists OAuth creds to ~/.qwen/oauth_creds.json (mirrors
    // Gemini-CLI's storage pattern, since Qwen Code is a Gemini-CLI fork).
    // OAuth free tier was discontinued April 15, 2026 — most users now rely
    // on DASHSCOPE_API_KEY, hence its leading position in the env array.
    configPathsAll: [".qwen/oauth_creds.json", ".qwen/settings.json"],
    envVar: ["DASHSCOPE_API_KEY", "BAILIAN_CODING_PLAN_API_KEY", "OPENAI_API_KEY"],
  },
  account: {
    kind: "api-key",
    keyVars: ["DASHSCOPE_API_KEY", "BAILIAN_CODING_PLAN_API_KEY", "OPENAI_API_KEY"],
  },
  // OPENAI_API_KEY alone selects Qwen Code's OpenAI-compatible auth. Its
  // Anthropic and Gemini variables pick no protocol without a choice saved in
  // its settings.json (qwenlm.github.io/qwen-code-docs/en/users/configuration/auth/).
  inferenceEndpoints: {
    routes: [
      {
        kind: "env",
        family: "openai-chat",
        env: { OPENAI_BASE_URL: { baseUrl: "full" }, OPENAI_MODEL: { model: "default" } },
        keyEnv: "OPENAI_API_KEY",
      },
    ],
  },
  prerequisites: [
    {
      tool: "qwen",
      label: "Qwen Code CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://github.com/QwenLM/qwen-code#readme",
    },
  ],
};
