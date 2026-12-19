import type { AgentConfig } from "../agentRegistry.js";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The line agy 1.5 draws in its empty input row for a mode, whole or cut
 * short with an ellipsis where the pane is too narrow: any shorter prefix
 * that runs past the mode's name into its first word, and never other words
 * after it. A pane too narrow to show that word is too narrow to work in,
 * and a draft as short as `Plan mode:...` is one a person could type.
 */
function modePlaceholder(line: string): string {
  const named = line.indexOf(" ", line.indexOf(":") + 2);
  const rest = Array.from(line.slice(named, -1));
  const cut = rest.reduceRight((inner, char) => `(?:${escapeRegExp(char)}${inner})?`, "");
  return `^(?:${escapeRegExp(line)}|${escapeRegExp(line.slice(0, named))}${cut}(?:\\.\\.\\.|…))$`;
}

export const config: AgentConfig = {
  id: "antigravity",
  name: "Antigravity",
  command: "agy",
  // agy rejects a bare positional prompt ("Error: empty prompt"), so the
  // mode flag is mandatory: -i (--prompt-interactive) or -p (--print).
  initialPromptForm: {
    interactive: { args: ["-i", "{prompt}"] },
    headless: { args: ["-p", "{prompt}"] },
  },
  // Where Google's standalone installers put the binary. They add it to the
  // user PATH, so these only cover a stale PATH: Electron's often misses
  // ~/.local/bin, and Windows hands the new PATH only to new processes.
  nativePaths: ["~/.local/bin/agy", "%LOCALAPPDATA%\\agy\\bin\\agy.exe"],
  color: "#4285F4",
  iconId: "antigravity",
  supportsContextInjection: true,
  // #11282 phase 5: Daintree resumes Antigravity via `--conversation <id>` (not
  // the path-scoped `-c` shorthand). On agy 1.5.23 that id reopens the
  // conversation from another folder (#18327), but a moved pane's restart and
  // cold restore haven't been checked with `crossDirectoryResume` declared —
  // stay honest rather than overclaim.
  continuity: {
    tier: "unverified",
    detail: "Resuming this conversation after a move isn't confirmed",
  },
  // Help sessions, checked against a live agy 1.5.5 (#16814): agy reads MCP
  // servers from `<cwd>/.agents/mcp_config.json` and expands no env vars in
  // it, so each lane's folder carries its literal bearer; a session-only
  // `--settings` file trusts that folder and allows Daintree's own servers
  // (`--settings` refuses any key it doesn't know, `mcpServers` included).
  // Stable offers it in the assistant picker beside Claude and Codex (#16815).
  supports: {
    mcpInjection: "project-config",
    settingsOverlay: true,
    permissionBypass: true,
    trustDialog: true,
    versionProbe: true,
    tier: "stable",
  },
  // The only release verified to honour the wiring above; `--settings` isn't
  // in agy's changelog, so no earlier floor can be shown.
  assistantMinVersion: "1.5.5",
  tooltip: "Google's CLI",
  version: {
    args: ["--version"],
  },
  // The CLI quickstart is the only Antigravity page with CLI install steps.
  install: {
    docsUrl: "https://antigravity.google/docs/getting-started/",
    byOs: {
      macos: [
        {
          label: "Install script",
          commands: ["curl -fsSL https://antigravity.google/cli/install.sh | bash"],
        },
      ],
      linux: [
        {
          label: "Install script",
          commands: ["curl -fsSL https://antigravity.google/cli/install.sh | bash"],
        },
      ],
      windows: [
        {
          label: "PowerShell",
          commands: ["irm https://antigravity.google/cli/install.ps1 | iex"],
        },
        {
          label: "Command Prompt",
          commands: [
            "curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd",
          ],
        },
      ],
    },
    troubleshooting: [
      "Restart Daintree after installation to update PATH",
      "Verify installation with: agy --version",
    ],
  },
  // `agy models` as of 1.5.5, only for when the installed CLI can't answer
  // (offline, signed out, not installed): `AgentModelCatalogService` asks it
  // first and lets its list decide, so this stays unmarked `curatedModels`.
  models: [
    { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)", shortLabel: "Carbon" },
    { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", shortLabel: "Argon" },
    { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", shortLabel: "Flash 3.8" },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", shortLabel: "Opus 5.5" },
    { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", shortLabel: "Sonnet 5.5" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", shortLabel: "GPT-OSS 120B" },
  ],
  capabilities: {
    scrollback: 10000,
    blockAltScreen: true,
    blockMouseReporting: true,
    resizeStrategy: "settled",
    supportsBracketedPaste: false,
    softNewlineSequence: "\x1b\r",
    ignoredInputSequences: ["\x1b\r"],
    // A line submitted mid-turn is never lost: under `queuedMessages` "queue"
    // (the default) it waits in agy's queued tray for the turn to end, under
    // "send-immediately" the turn reads it after its current step, as Claude
    // Code does. Verified live on agy 1.5.23 with the unbracketed body write
    // and Enter Daintree sends.
    queuesInputWhileWorking: true,
  },
  // Captured from a live `agy` 1.1.22 session (see
  // `scripts/pattern-discovery/corpus/antigravity_sample.jsonl`), not inferred.
  //
  // Scope check before you tune these: for agent terminals (which all run
  // `simpleOutputState`) the working banks carry far less weight than they
  // look like they do. `ActivityMonitor` skips `detectPatternsFromData` for
  // any chunk `isStatusLineRewrite` accepts — which is every braille spinner
  // repaint — and the simple-output polling branch returns before
  // `detectFromLines`. Spinner liveness is already carried by the indicator
  // path (`lastStatusRewriteAt` → the temperature model). Replaying a real
  // capture with these banks emptied produces the same FSM transitions within
  // ~1.5s. They are here because they are correct and verified — an empty
  // array silently means "universal fallthrough", not "opt out" — and because
  // boot/prompt/hint detection below genuinely is load-bearing. Do not expect
  // the working banks alone to move agent state.
  //
  // Working is keyed on the braille status line — `<glyph>  <text>`, cycling
  // ⣷⣯⣟⡿⢿⣻⣽⣾ — and deliberately NOT on the `esc to cancel` footer. Antigravity
  // keeps that footer up while it blocks on an approval prompt, so a footer-
  // keyed working signal would pin a terminal that is actually waiting on the
  // user in `working` forever. The spinner is the honest discriminator: it is
  // absent in every approval frame and every idle frame.
  //
  // Why the universal set misses this agent: its glyph+hint primary wants the
  // interrupt hint on the SAME line as the status glyph (Gemini's
  // `⠼ Thinking (esc to cancel, 14s)`), and Antigravity puts the hint in a
  // separate footer bar. The other two universal primaries key on the hint
  // alone, but require it near end-of-line or closing a paren — Antigravity's
  // footer pads `esc to cancel` out to a right-aligned `Gemini 3.7 Flash · high`
  // with no paren, so the tail shape misses too. That leaves only the universal
  // fallback, which matches solely when the status text starts with a known
  // verb; the text is usually a live thought summary (`⣟  Initial
  // interpretation suggests …`), so it usually did not.
  detection: {
    primaryPatterns: [
      // Observed spinner cycle + the literal two-space gap agy renders before
      // the status text. Spaces are literal, not `\s`: `\s` matches newlines
      // and tabs, and `detectFromLines` rescans visible rows joined with no
      // separator, so a `\s`-gap could be manufactured across a row boundary.
      "[⣷⣯⣟⡿⢿⣻⣽⣾] {2}\\S",
    ],
    fallbackPatterns: [
      // Any non-blank braille glyph in the same shape, so a spinner reskin
      // between releases still reads as working. U+2800 (BRAILLE PATTERN
      // BLANK) is excluded — it renders as whitespace and would match padding.
      "[⠁-⣿] {2}\\S",
    ],
    // `? for shortcuts` is the idle footer, absent during boot and during the
    // folder-trust prompt, so it marks genuinely-ready-for-input. It is not the
    // only way boot can exit — a trust prompt trips the prompt-hint path first,
    // which is the desirable outcome (the agent really is awaiting input).
    //
    // Footer-derived patterns are the softest part of this config: `/statusline`
    // lets a user replace the built-in footer entirely ("Statusline off. Run
    // /statusline to re-enable"). Such a terminal loses `? for shortcuts` and
    // falls back to the boot timeout and the silence path, which is a graceful
    // degradation rather than a wrong state.
    bootCompletePatterns: ["\\?\\s+for\\s+shortcuts"],
    // The bare `>` input line. Anchored empty on purpose: `>` also prefixes the
    // selected row of every menu (`> 1. Yes`) and the echoed user turn (`> hi`),
    // and neither of those means the agent is waiting for a new prompt.
    promptPatterns: ["^\\s*>\\s*$", "\\?\\s+for\\s+shortcuts"],
    // Approval shapes. `↑/↓ Navigate` is common to all three (folder trust,
    // command permission, file edit); the rest name the specific question so
    // `waitingReason` can distinguish approval from ordinary prompt waiting.
    promptHintPatterns: [
      "↑/↓\\s+Navigate",
      "Do you want to proceed\\?",
      "Accept this file edit\\?",
      "Do you trust the contents of this project\\?",
      "Requesting permission for:",
      "shift\\+tab to auto-approve",
    ],
    // The key hint under every selector agy draws (#18324): permissions,
    // commands, file edits, `ask_question` and folder trust. Its highlight is
    // a bare `>`, which only reads as a dialog's under this footer, and the
    // footer sits one blank row under the options, above agy's `esc to
    // cancel` status bar.
    choiceDialogFooterPatterns: ["^\\s*↑/↓\\s+Navigate\\b"],
    // Intentionally empty, and empty here means "no such output exists" rather
    // than "not yet tuned": agy prints no completion banner. A turn ends by the
    // spinner clearing and the prompt box plus `? for shortcuts` returning, so
    // the agent settles into `waiting` and never into `completed`. That is the
    // accurate FSM result, and `waiting` is already a terminal state for
    // `terminal.awaitAll` and `terminal.extract`.
    completionPatterns: [],
    scanLineCount: 10,
    primaryConfidence: 0.95,
    fallbackConfidence: 0.7,
    promptConfidence: 0.85,
    // No `titleStatePatterns`: across both captures agy emitted only OSC 8
    // hyperlinks and no OSC 0/1/2 title sequence, so there is no title glyph to
    // key state on. "By default" is the honest qualifier — the binary carries a
    // `/title` toggle ("Toggle custom terminal window title"), off unless the
    // user turns it on. If that ever ships on by default, revisit this.
  },
  // Captured from 1.5.22 (#18315): the box is a `>` in bright blue (SGR 94)
  // between `─` rules. A sent message's echo opens with a bold blue `>` under a
  // shorter rule, so the glyph's colour is what tells them apart. Outside the
  // default mode the empty box shows the mode in bright black (SGR 90); in the
  // default mode, or once a draft is cleared, it shows nothing. agy draws no
  // suggested next prompt.
  inputSuggestion: {
    label: "Antigravity",
    style: "bright-black",
    promptRowPattern: "^>(?:\\s|$)",
    borderPattern: "^─{3,}\\s*$",
    promptGlyphColor: 12,
    placeholderPatterns: [
      modePlaceholder("Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"),
      modePlaceholder("Plan mode: research & plan only (shift+tab to cycle)"),
      modePlaceholder("Accept-edits mode: file edits auto-approved (shift+tab to cycle)"),
    ],
  },
  // `sessionIdPattern` restored from real captured output. #11851 recorded 0
  // captures in 6 teardowns because the old pattern separated the flag and the
  // id with a SPACE; agy actually prints an equals sign. A live 1.1.22 teardown
  // ends with:
  //
  //   Resume with -c (or command below):
  //   agy --conversation=b0bced34-800c-4859-aaae-81d5f961c0f7
  //
  // The `=` is what the old pattern could never match. `args` keeps the space
  // form because the CLI accepts both, and `-c` remains the latest-restore path.
  //
  // No `refusalPattern`: agy doesn't refuse an id it can't find. Launched with
  // one (1.5.23), it prints `warning: conversation "<id>" not found` as its
  // first line and carries on as a fresh conversation, so there is no ending
  // run whose last lines could say so, and declaring one would offer a
  // conversation-keeping switch that can silently start over (#18328).
  resume: {
    kind: "session-id",
    args: (sessionId: string) => ["--conversation", sessionId],
    resumeLatestArgs: ["-c"],
    sessionIdPattern: "agy --conversation=([\\w-]+)",
    // A gated Ctrl-C instead of `/quit` (#18328), as Codex does (#11851). Typed
    // mid-turn, `/quit` joins agy's message queue, so the teardown ran out of
    // budget with no hint and the conversation was lost. Measured on 1.5.23 in
    // a real PTY:
    //
    // - At the composer, empty or with a draft, the first press only arms the
    //   exit ("press ctrl+c again to exit") and leaves the draft alone; the
    //   second quits.
    // - Mid-turn, the first press interrupts ("⎿  Interrupted · What should
    //   Antigravity CLI do instead?"), the second arms, the third quits.
    // - The quitting press prints the hint banner and id, then repaints the
    //   whole screen, armed footer and any interrupt notice included. The
    //   banner is the quit marker, so that repaint can't release a press.
    // - A conversation with nothing in it quits on the second press silently.
    // - A press before agy takes raw mode (its first ~50ms) is a plain SIGINT.
    //
    // Gates landed within 40ms of each press, but agy draws the interrupt notice
    // before it is ready for another key: pressed again at once, 3 of 18
    // mid-turn runs dropped the second press without a word and stalled. With
    // 50ms or 100ms between gate and press, 20 of 20 quit. 150ms leaves margin
    // for a loaded machine, and 750ms per press keeps two stalled gates, both
    // settles and the final hint inside the 3s teardown budget.
    shutdownSignal: {
      kind: "gated-key-escalation",
      keySequence: "\x03",
      gateTexts: ["⎿  Interrupted ·", "press ctrl+c again to exit"],
      quittingTexts: ["Resume with -c (or command below):"],
      maxPresses: 3,
      perPressTimeoutMs: 750,
      pressSettleMs: 150,
    },
  },
  help: {
    args: [],
  },
  // What agy 1.5.23 accepts (#18332). A Google sign-in lives in the OS keyring,
  // which this check never touches, and leaves no file of agy's own under a
  // name we know, so a keyring-only user reads as sign-in not detected and
  // agy handles it at launch. Gemini CLI's `~/.gemini/oauth_creds.json` and
  // `google_accounts.json` are not agy's: the binary never names them.
  // `GOOGLE_API_KEY` is ignored. `GEMINI_API_KEY` counts only beside
  // `"modelProvider": "gemini"` in agy's settings, which it parses as strict
  // JSON (a BOM is fine, a comment drops the file) with a case-sensitive
  // value. `AGY_ADC_AUTH` is a Go bool, so `1` and `t` turn ADC on and `yes`
  // does not.
  authCheck: {
    envChecks: [
      { envVar: "AGY_ADC_AUTH", values: ["1", "t", "T", "true", "TRUE", "True"] },
      {
        envVar: "GEMINI_API_KEY",
        json: {
          path: ".gemini/antigravity-cli/settings.json",
          key: "modelProvider",
          equals: "gemini",
        },
      },
    ],
  },
  account: { kind: "api-key", keyVars: ["GEMINI_API_KEY"] },
  // agy reads GEMINI_API_KEY only beside "modelProvider": "gemini" in its own
  // settings (see `authCheck`), which Daintree never writes.
  inferenceEndpoints: {
    routes: [
      {
        kind: "env",
        family: "gemini",
        env: { GOOGLE_GEMINI_BASE_URL: { baseUrl: "full" } },
        keyEnv: "GEMINI_API_KEY",
        note: 'Used only with "modelProvider": "gemini" in agy\'s own settings',
      },
    ],
  },
  envSuggestions: [
    {
      key: "GEMINI_API_KEY",
      hint: 'Gemini API key; agy uses it only with "modelProvider": "gemini" in ~/.gemini/antigravity-cli/settings.json',
    },
    {
      key: "GOOGLE_GEMINI_BASE_URL",
      hint: 'Custom Gemini API endpoint, used with GEMINI_API_KEY and "modelProvider": "gemini"',
    },
  ],
  prerequisites: [
    {
      tool: "agy",
      label: "Antigravity CLI",
      versionArgs: ["--version"],
      severity: "fatal",
      installUrl: "https://antigravity.google/docs/getting-started/",
    },
  ],
  // Folders probed against a live agy 1.4.10 with throwaway skills (#15243).
  // agy also reads none of `<project>/.gemini/skills`, `~/.agents/skills`,
  // legacy `.agents/workflows`, or Gemini-style `.gemini/commands/*.toml`, so
  // none of those are offered. No config-dir env override exists for agy.
  completionSources: [
    {
      id: "builtin",
      trigger: "/",
      sourcePrecedence: 0,
      discovery: { method: "static", catalog: "builtin-slash-commands" },
    },
    {
      id: "skills",
      trigger: "/",
      sourcePrecedence: 20,
      discovery: {
        method: "directory",
        parser: "named-skill-dir",
        derive: {
          labelPrefix: "/",
          kind: "skill",
          idNamespace: "skill",
          fallbackDescription: "Skill",
        },
        locations: [
          {
            id: "user:gemini-skills",
            scope: "user",
            base: { type: "homeRelative", segments: [".gemini"] },
            segments: ["skills"],
            locationPrecedence: 0,
          },
          {
            id: "user:antigravity-cli-skills",
            scope: "user",
            base: { type: "homeRelative", segments: [".gemini", "antigravity-cli"] },
            segments: ["skills"],
            locationPrecedence: 1,
          },
          {
            id: "user:gemini-config-skills",
            scope: "user",
            base: { type: "homeRelative", segments: [".gemini", "config"] },
            segments: ["skills"],
            locationPrecedence: 2,
          },
          {
            id: "project:agent-skills",
            scope: "project",
            base: { type: "projectRoot" },
            segments: [".agent", "skills"],
            locationPrecedence: 0,
          },
          {
            id: "project:agents-skills",
            scope: "project",
            base: { type: "projectRoot" },
            segments: [".agents", "skills"],
            locationPrecedence: 1,
          },
        ],
      },
    },
  ],
};
