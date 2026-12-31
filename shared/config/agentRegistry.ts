import type { PrerequisiteSpec } from "../types/ipc/system.js";
import type { CompletionSourceConfig } from "../types/completionSources.js";
import type { LaunchMcpInjection } from "./launchMcp.js";
import type { AgentInferenceSupport, InferenceEndpointLink } from "./inferenceEndpoints.js";
import type { DangerousMode } from "../types/dangerousMode.js";

export interface AgentHelpConfig {
  args: string[];
  title?: string;
}

export type AgentInstallOS = "macos" | "windows" | "linux" | "generic";

export interface AgentInstallBlock {
  label?: string;
  steps?: string[];
  commands?: string[];
  notes?: string[];
  /**
   * The command hands off to an external/GUI installer and returns before that
   * installer finishes, so a zero exit code does NOT mean the tool is
   * installed. `xcode-select --install` is the canonical case. Callers must
   * surface a "finish it, then re-check" state rather than reporting success.
   */
  opensExternalInstaller?: boolean;
}

export interface AgentInstallHelp {
  docsUrl?: string;
  byOs?: Partial<Record<AgentInstallOS, AgentInstallBlock[]>>;
  troubleshooting?: string[];
}

/**
 * A curated external link surfaced in the agent button context menu.
 * Labels are sentence case with no trailing period ("View usage",
 * "View docs", "Billing settings"). Only declare links to genuinely
 * useful destinations — omit the field rather than pointing at a
 * product homepage.
 */
export interface AgentExternalLink {
  label: string;
  url: string;
}

/**
 * How an agent CLI draws the next prompt it suggests in its empty input box
 * (#16189), so a screen read can tell it from text someone typed. Declared per
 * agent from a captured screen: grey is a legitimate colour for typed text in
 * some themes, so no generic rule applies.
 */
/** How a CLI draws its input box, so a screen read can say what the box holds. */
export type AgentInputSuggestionConfig = AgentPromptBoxConfig | AgentEditorBoxConfig;

/** A box whose first row opens with a prompt glyph. */
export interface AgentPromptBoxConfig {
  /** The CLI as a plain-text read's mark names it: `[suggested by Claude Code: …]`. */
  label: string;
  /**
   * `dim`: the suggestion is SGR 2, its first cell inverse when the CLI paints
   * its own cursor. `bright-black`: the CLI draws no suggestion, only fixed
   * placeholders in SGR 90, so text in that colour is a placeholder (`empty`)
   * when it is the whole box and matches one, and typed text otherwise.
   */
  style: "dim" | "bright-black";
  /**
   * The palette colour (0-255) the live box draws its prompt glyph in. A row
   * whose glyph is drawn in any other colour is never the box: an echo of a
   * sent message that its CLI draws under a rule of its own, for one.
   */
  promptGlyphColor?: number;
  /** The box's first row as plain text: its prompt glyph and the gap after it. */
  promptRowPattern: string;
  /**
   * The row directly above that one, the box's top edge; the box runs down to
   * the next row like it. Echoes of sent messages open with the same glyph but
   * have no edge above them.
   */
  borderPattern: string;
  /** Fixed placeholders an empty box shows, matched against its styled text: they read as `empty`. */
  placeholderPatterns?: string[];
  /**
   * How the box's edges are drawn. `rules` (the default): rows matching
   * `borderPattern` above and below it. `band`: a background of its own, not
   * the terminal's default, opening and closing on rows matching
   * `borderPattern`; every row inside it, blank ones included, is the box.
   */
  frame?: "rules" | "band";
  /** The style echoes of sent messages draw the prompt glyph in: a row whose glyph is drawn so is never the box. */
  echoGlyphStyle?: "dim";
  /**
   * The box always shows one of `placeholderPatterns` when empty, so a box
   * with nothing visible in it holds something not drawn and reads `unknown`.
   */
  emptyShowsPlaceholder?: boolean;
}

/**
 * A box with no prompt glyph (#18476): every row between two rules the CLI
 * draws in a colour or dim, which typed text never is, with the CLI's own
 * cursor drawn as the one inverse cell inside. Anything else inside that is
 * styled means the rules frame something other than the editor (a selector
 * drawn in its place), which reads `unknown`. It reads `empty` only as one row
 * holding nothing but that cursor in its first column, which typed spaces
 * with the cursor moved back to the start also draw; blanks before the cursor
 * are typed spaces or padding, so they read `unknown`. The CLI draws no
 * suggestion or placeholder.
 */
export interface AgentEditorBoxConfig {
  label: string;
  frame: "editor";
  /** A rule above or below the box, as plain text. */
  borderPattern: string;
}

/**
 * Configuration for pattern-based working state detection.
 * Patterns are matched against terminal output to detect when an agent is actively working.
 */
export interface AgentDetectionConfig {
  /**
   * Primary patterns that indicate working state (high confidence).
   * Patterns are matched against the last N lines of terminal output.
   * Use strings that will be converted to RegExp with case-insensitive flag.
   */
  primaryPatterns: string[];

  /**
   * Fallback patterns for early-stage output (medium confidence).
   * Checked when primary patterns don't match.
   */
  fallbackPatterns?: string[];

  /**
   * Patterns that indicate the agent has completed boot and is ready.
   * Use strings that will be converted to RegExp with case-insensitive flag.
   */
  bootCompletePatterns?: string[];

  /**
   * Patterns that indicate the agent is waiting for user input (prompt visible).
   * Use strings that will be converted to RegExp with case-insensitive flag.
   */
  promptPatterns?: string[];

  /**
   * Patterns that indicate an empty input prompt is visible.
   * Safe to scan from visible lines even when the cursor line is active output.
   */
  promptHintPatterns?: string[];

  /**
   * The key-hint row a CLI draws under a select dialog whose options carry no
   * numbers (#16209). Matched against the last row of a screen whose bottom
   * block also holds a highlighted option, it reads the wait as a choice
   * rather than an empty prompt, whatever the dialog asks. It also vouches
   * for a numbered list highlighted with a bare `>` (#18324), with blank rows
   * allowed above it and, under it, one status row naming a key and what it
   * does. Case-insensitive.
   */
  choiceDialogFooterPatterns?: string[];

  /**
   * The note a CLI draws under a numbered menu it opens over a turn it keeps
   * running, one that closes by itself (#18167). Matched against the screen's
   * last paragraph with its rows joined by single spaces, however the pane
   * wraps it, right under the list: the pane stays working with no waiting
   * edge, and sends are held until the menu is gone. Case-insensitive.
   */
  workingDialogFooterPatterns?: string[];

  /**
   * Number of lines from end of output to scan (default: 10).
   */
  scanLineCount?: number;

  /**
   * Number of lines from end of output to scan for prompt detection (default: 6).
   */
  promptScanLineCount?: number;

  /**
   * Activity debounce period in ms — time to wait after last activity before
   * transitioning to idle. `buildActivityMonitorOptions` floors this to
   * AGENT_WAITING_QUIET_MS (8000) to prevent working↔waiting jitter during
   * silent inter-tool-call gaps (#3606); sub-floor values are not honored.
   * Omit to accept the 8000ms default.
   */
  debounceMs?: number;

  /**
   * Minimum quiet-output ms before the prompt fast-path can fire.
   * `buildActivityMonitorOptions` floors this to the effective idle debounce
   * (>= AGENT_WAITING_QUIET_MS, 8000) for the same #3606 jitter guard —
   * sub-floor values are not honored. Omit to accept the default.
   */
  promptFastPathMinQuietMs?: number;

  /**
   * Confidence level when primary pattern matches (default: 0.95).
   */
  primaryConfidence?: number;

  /**
   * Confidence level when fallback pattern matches (default: 0.75).
   */
  fallbackConfidence?: number;

  /**
   * Confidence level when prompt pattern matches (default: 0.85).
   */
  promptConfidence?: number;

  /**
   * Patterns that indicate the agent successfully completed a task.
   * When detected, briefly transition to "completed" state before settling to "waiting".
   * Use strings that will be converted to RegExp with case-insensitive flag.
   */
  completionPatterns?: string[];

  /**
   * Confidence level when completion pattern matches (default: 0.90).
   */
  completionConfidence?: number;

  /**
   * Patterns matched against terminal window title (OSC 0/2) for state detection.
   * Substrings checked via includes() against the title string.
   */
  titleStatePatterns?: {
    working: string[];
    waiting: string[];
  };
}

export interface AgentModelConfig {
  id: string;
  name: string;
  shortLabel: string;
}

/**
 * Passive auth discovery probe. The result is surfaced as
 * `AgentCliDetail.authConfirmed` (true / false / undefined) to drive onboarding
 * UI, but never gates launch — an agent whose binary is on PATH is always
 * `ready`. Registry entries use this to light up setup nudges in the tray and
 * settings when a credential can't be found.
 */
export interface AgentAuthCheck {
  /** Platform-specific config file paths to check (relative to os.homedir()) */
  configPaths?: Partial<Record<"darwin" | "linux" | "win32", string[]>>;
  /** Platform-independent config file paths (relative to os.homedir()) */
  configPathsAll?: string[];
  /**
   * Files under the agent's config folder, the one its `account` declaration
   * names (`kind: "config-folder"`). Checked under `process.env[envVar]` when
   * it is set in Daintree's environment, otherwise under `defaultDir`. Never
   * both: a relocated folder means the default one is not where the CLI looks.
   * A relative value is not probed at all, since it depends on the directory
   * the agent is launched in.
   */
  configHomePaths?: string[];
  /** Environment variable(s) that indicate auth when present */
  envVar?: string | string[];
  /**
   * Environment variables that indicate auth only under a condition, for a CLI
   * that ignores the variable otherwise. Each entry is its own signal: the
   * variable must be non-empty, equal one of `values` when given, and, when
   * `json` is given, that file (relative to os.homedir(), strict JSON, read
   * and never written) must hold `key` at its top level with exactly `equals`.
   */
  envChecks?: readonly AgentAuthEnvCheck[];
}

export interface AgentAuthEnvCheck {
  envVar: string;
  values?: readonly string[];
  json?: { path: string; key: string; equals: string };
}

/**
 * How a CLI holds a second account (#16040), declared so Settings, the
 * launcher and the quota reader all read one answer.
 *
 * - `config-folder`: everything the CLI keeps, login included, lives in one
 *   folder that `envVar` relocates. An account is that folder; Daintree only
 *   hands the variable to a launch and never writes inside the folder.
 *   `defaultDir` is the folder the CLI uses without it, relative to the home
 *   directory.
 * - `api-key`: the CLI is reached with a key in `keyVars`. Such keys stay in
 *   presets for now, beside the endpoint they belong to.
 * - `fixed`: the CLI keeps a single login in one place (the keychain, its own
 *   app data). Not selectable per launch.
 *
 * Absent means nobody has confirmed how the CLI holds one, never that it can't.
 */
export type AgentAccountDeclaration =
  | { kind: "config-folder"; envVar: string; defaultDir: string }
  | { kind: "api-key"; keyVars: readonly string[] }
  | { kind: "fixed" };

/**
 * A command that starts the agent in its place (#18595): `flynn claude …`.
 * Words, never a shell expression.
 */
export interface AgentPresetLauncher {
  /** A command name found on PATH, or an absolute (or `~/`) path. */
  command: string;
  /** Fixed arguments ahead of the agent's command, one element per argument. */
  args?: string[];
}

export interface AgentPreset {
  id: string;
  name: string;
  description?: string;
  env?: Record<string, string>;
  /** Argv elements, each one argument as-is: never re-split on whitespace (#15638). */
  args?: string[];
  /** Legacy per-preset bypass override; superseded by `dangerousMode`. */
  dangerousEnabled?: boolean;
  /**
   * Per-preset permission override (`DangerousMode`), layered on top of the
   * agent's resolved mode: `"off"` and `"auto"` veto the agent/global value,
   * `"inherit"`/absent defers to the agent's Default scope.
   */
  dangerousMode?: DangerousMode;
  /** Per-preset override: extra CLI flags merged on top of agent-level customFlags */
  customFlags?: string;
  /** Optional brand color (CSS hex) this preset's mark inks are derived from */
  color?: string;
  /** Optional free-form panel/button title; falls back to `name` when unset */
  displayTitle?: string;
  /**
   * Ordered list of preset IDs to try when this preset's provider becomes
   * unavailable (connection errors, hard auth failures). Each entry must be
   * an ID of another preset for the SAME agent. Self-references, duplicates,
   * and unknown IDs are stripped by `getMergedPresets` validation. Capped at
   * `FALLBACK_CHAIN_MAX` entries.
   */
  fallbacks?: string[];
  /**
   * Also walk `fallbacks` when the agent hits a plan or rate limit (#14370).
   * Off by default: a hop ends the running conversation and starts a fresh one
   * on the next preset, so turning this on is the consent for that.
   */
  fallbackOnRateLimit?: boolean;
  /**
   * On a usage-limit hop, ask the next preset's CLI to reopen the same
   * conversation instead of starting a new one (#16045). Read with
   * `fallbackOnRateLimit`, from the user's own presets alone; a refusal stops
   * on an offer in the pane rather than walking on.
   */
  keepConversationOnRateLimit?: boolean;
  /**
   * Launch every pane on this preset armed to continue once its usage limit
   * resets (#17912), for agents Daintree can wait out (#17909). Read from the
   * user's own presets alone, like `fallbackOnRateLimit`: arming lets Daintree
   * type into the agent later, which a shared preset can't agree to for them.
   */
  continueAtLimitReset?: boolean;
  /**
   * One of the agent's accounts (#16133) a launch of this preset signs in as,
   * unless the launch or its worktree chooses another. Kept on the user's own
   * presets alone: accounts are this machine's folders, which a shared preset
   * can't name.
   */
  accountId?: string;
  /**
   * The inference endpoint (#18446) this preset launches through. Its URL,
   * model and key are applied by main at every spawn, never stored here, so
   * an edit to the endpoint reaches every preset linked to it. Only the
   * endpoint's own operations set it, and only the user's own presets keep
   * it: a link from a project file or any other bucket is dropped on read.
   */
  inferenceEndpoint?: InferenceEndpointLink;
  /**
   * Runs the agent through another command (#18595). Honoured only on the
   * user's own presets, and applied by the host at spawn, so the commands
   * panes store still start with the agent.
   */
  launcher?: AgentPresetLauncher;
}

/**
 * Max fallback presets that can be chained after the primary. Sized for an
 * account rotation on usage limits (#16587), not just a provider outage.
 */
export const FALLBACK_CHAIN_MAX = 8;

export interface AgentProviderTemplate {
  id: string;
  name: string;
  description?: string;
  env?: Record<string, string>;
  args?: string[];
  dangerousEnabled?: boolean;
  dangerousMode?: DangerousMode;
  customFlags?: string;
}

/**
 * Cross-package-manager install metadata for an agent. Each field names the
 * package as known to that ecosystem; CliAvailabilityService and probe code
 * use these to synthesize default lookup paths when `nativePaths` are not
 * supplied. Fields are additive — none are mutually exclusive — and an agent
 * may declare any subset relevant to how it ships.
 */
export interface AgentPackages {
  /** npm package name (e.g. "@anthropic-ai/claude-code"). Probed via npm-global bin shim. */
  npm?: string;
  /** PyPI package name (e.g. "aider-chat"). Drives uv/pipx path synthesis. */
  pypi?: string;
  /** Homebrew formula name (e.g. "opencode"). Surfaced by install/update help only today. */
  brew?: string;
  /** winget package id (e.g. "Anthropic.Claude"). Surfaced by install/update help only today. */
  winget?: string;
  /** Scoop package coordinates — bucket plus formula name. */
  scoop?: { bucket: string; name: string };
  /** Cargo crate name. Surfaced by install/update help only today. */
  cargo?: string;
  /** Go module path (e.g. "github.com/owner/repo/cmd/agent"). Surfaced by install/update help only today. */
  go?: string;
}

/**
 * Which keystroke a CLI binds to "cancel the turn you are running" (#12338).
 *
 * Declared per agent because it is not guessable: the double-Escape Daintree
 * sends is Claude's and Codex's convention, not a terminal-wide one, and Goose
 * advertises `(Ctrl+C to interrupt)` in the very footer we scrape for its
 * working state. Nothing else in this file records it, so an interrupt aimed at
 * an agent had no way to know whether it was addressing the right key.
 *
 * Evidence is the CLI's own advertised hint — the same standard the detection
 * patterns below are held to. `"double-escape"` means the agent prints an
 * Escape-to-interrupt affordance while working; `"ctrl-c"` means it prints a
 * different key, which is positive evidence that Escape is NOT its cancel.
 *
 * Omit it when the CLI advertises nothing. Absence means unverified, never
 * unsupported: callers that act on it must be able to tell those apart, because
 * treating "we have not looked" as "it does not work" would shrink the roster
 * to whoever happened to get measured.
 */
export type AgentInterruptStrategy = "double-escape" | "ctrl-c";

/**
 * A shutdown signal that escalates one key press at a time, gated on the
 * agent's own output rather than on a fixed press count (#11851).
 *
 * `shutdownKeySequence` is written exactly once, which is safe only for agents
 * where one press is either enough or harmless. Codex is neither: while its
 * Ratatui TUI holds raw mode a Ctrl-C is just a keystroke, but the instant
 * cooked mode returns the next one is a real SIGINT that kills the process
 * before it can print its resume hint. Measured on `codex-cli 0.147.0`: two
 * presses print the hint in 0.76-1.16s depending on state, three print nothing
 * at all. The press count needed varies with state (leftover composer text
 * costs one, being mid-turn costs another), so no constant is correct.
 *
 * `gateTexts` is the escape hatch: the TUI prints something of its own when it
 * absorbs a press without quitting (a confirm-to-quit footer, or the notice for
 * a turn it just interrupted), so a fresh match is positive proof the TUI is
 * still alive and in raw mode — i.e. that the next press is still a keystroke.
 * Send one, wait for a fresh match, and only then send the next.
 *
 * Declaring this REPLACES the `quitCommand` path entirely: no input-clear
 * prelude, no slash command, no fallback. Writing `quitCommand` after a stalled
 * escalation would put the very text into the user's transcript that this
 * exists to keep out.
 *
 * Per-agent evidence only. Do not copy this to another agent without measuring
 * that agent's own TUI — the gate string, the press economics, and the raw-mode
 * boundary are all specific to the CLI that was measured.
 */
export interface AgentGatedKeyEscalation {
  kind: "gated-key-escalation";
  /** Raw bytes written per press (e.g. Ctrl-C). */
  keySequence: string;
  /**
   * Literal substrings (NOT regexes) matched against ANSI-stripped output
   * produced since the last press; any one of them opens the gate. A literal
   * keeps an unescapable TUI glyph from silently compiling into a pattern that
   * never matches. Each must be something the TUI prints only for a press it
   * absorbed, never for one that is quitting it.
   */
  gateTexts: readonly [string, ...string[]];
  /**
   * Literal substrings the TUI prints once a press has started quitting it.
   * Seen once, no further press is sent, even with a gate in the same output:
   * a gate proves only that its text arrived after the press, and held-back
   * reads can deliver one printed before it. Capture keeps listening.
   */
  quittingTexts?: readonly [string, ...string[]];
  /**
   * Hard cap on presses. A safety net, not the mechanism — the gate is what
   * actually decides whether another press is safe. Reaching the cap stops the
   * escalation but does NOT end the teardown.
   */
  maxPresses: number;
  /**
   * How long to wait for a fresh `gateTexts` match after a press. On expiry the
   * escalation stops and the teardown keeps listening for the session pattern
   * on its remaining budget — a press that quit the agent outright, or one that
   * dismissed a modal without redrawing the footer, still gets its hint read.
   */
  perPressTimeoutMs: number;
  /**
   * How long to wait after a gate opens before the next press. For a TUI that
   * prints its acknowledgement before it is ready for another key: agy draws
   * its interrupt notice while still cancelling the turn, and a press landing
   * in that gap is dropped without a word. A quit seen during the wait still
   * stops the press. Counts against the same teardown budget as the presses.
   */
  pressSettleMs?: number;
}

interface AgentSessionIdResumeBase {
  kind: "session-id";
  /** Returns CLI args for resuming a captured session (e.g. ["--resume", id]). */
  args: (sessionId: string) => string[];
  /**
   * Regex with a single capture group for the session ID emitted post-quit.
   *
   * OMIT when the agent prints no resume hint this tree can match against real
   * output. An omitted pattern skips the teardown capture loop outright, which
   * is the honest shape for an agent whose id can't be observed: a fabricated
   * pattern spends the whole shutdown budget matching nothing and reports
   * `exited-no-match`, which reads as a broken regex rather than as an agent
   * that never had a hint to scrape (#11851 — Antigravity, 0 captures in 6).
   * `resumeLatestArgs` stays available to such an agent as its resume path.
   */
  sessionIdPattern?: string;
  /**
   * CLI args for resuming the most recent session without a captured ID
   * (e.g. ["--continue"] for Claude, ["-r", "latest"] for Gemini,
   * ["resume", "--last"] for Codex). When present, the relaunch path uses
   * these args as a fallback when `sessionIdPattern` capture missed
   * (timeout, no match). Scoped to the launch CWD by the underlying CLI.
   * Omit for agents that have no resume-latest flag, or whose "latest" is
   * machine-wide rather than per directory (Copilot `--continue`): the restore
   * election hands out one fallback per agent and directory, so a global latest
   * would reopen whichever project's conversation closed last.
   */
  resumeLatestArgs?: string[];
  /**
   * CLI args that ASSIGN a caller-supplied session id at launch, for CLIs
   * that accept one (e.g. Claude's `--session-id <uuid>`). Declaring this
   * inverts how the id is obtained (#11782): instead of scraping it out of
   * the TUI during teardown, Daintree mints the id up front and hands it to
   * the CLI, so the id is known before the session exists.
   *
   * That removes the scrape's whole failure surface for this agent. The
   * teardown scrape only works when the agent is idle and unblocked at the
   * exact moment we tear it down — a mid-turn agent swallows `quitCommand`
   * as chat text, a modal (trust/approval prompt) eats the keystrokes, and
   * an empty session exits without printing a hint at all. A pre-assigned
   * id also survives the paths the scrape can never reach: force quit, a
   * crash, a SIGKILL, or a pty-host death, none of which run a teardown.
   *
   * ONE-SHOT, NOT IDEMPOTENT. The id may only be assigned when creating a
   * NEW conversation — re-sending an already-used id is an error, not a
   * resume (`claude --session-id <used>` exits with "Session ID <id> is
   * already in use"). Resuming that conversation later goes through
   * {@link AgentResume.args} (`--resume <id>`), which reuses the original
   * id rather than minting a new one. So: assign once at fresh launch,
   * resume by id forever after, and mint a DISTINCT id for a duplicated
   * pane (see `buildAssignedSessionIdArgs`).
   *
   * A plugin's CLI can differ (#16470): Pi's `--session-id` opens the id's
   * conversation or creates it, and declares the same args for both, which
   * {@link assignmentReopensSession} reads. A copy still gets its own id: a
   * flag that won't refuse a shared id only makes sharing one quieter.
   *
   * Omit for CLIs that only hand out their own ids — those keep the
   * `sessionIdPattern` teardown scrape as their sole capture path.
   */
  assignSessionIdArgs?: (sessionId: string) => string[];
  /**
   * `args(id)` resumes the conversation in the directory the process is
   * launched in, even when the conversation began in another one (#12434).
   * Declare only when that is verified against the real CLI — a pane moved
   * onto another worktree is cold-launched there on the strength of it, and an
   * agent whose resume is path-coupled (Claude, Gemini: #4781) would reopen
   * nothing, or prompt, instead.
   */
  crossDirectoryResume?: true;
  /**
   * Regex for what the CLI prints when `args(id)` names a conversation it
   * can't find from where it was launched, matched against the last lines the
   * run printed before it ended. Declared from the interactive launch Daintree
   * runs, not the headless form, whose wording can differ. A switch that keeps
   * the conversation (#16045) offers the user a way out on a match; an agent
   * without one is never offered that switch.
   */
  refusalPattern?: string;
}

/**
 * `session-id` resume, with its shutdown protocol as a closed choice: EITHER
 * the structured gated escalation OR the one-shot `quitCommand` (plus optional
 * `shutdownKeySequence`) that every other scrape agent uses. The two are
 * mutually exclusive at the type level because combining them is always a bug —
 * a gated Ctrl-C exists precisely to avoid writing a slash command, so a config
 * carrying both would defeat itself on the fallback path.
 */
export type AgentSessionIdResume = AgentSessionIdResumeBase &
  (
    | {
        shutdownSignal: AgentGatedKeyEscalation;
        quitCommand?: never;
        shutdownKeySequence?: never;
      }
    | {
        shutdownSignal?: never;
        /** Command sent to the running agent to trigger graceful exit (e.g. "/quit"). */
        quitCommand: string;
        /** Optional raw key sequence sent before `quitCommand` (e.g. Ctrl-C). */
        shutdownKeySequence?: string;
      }
  );

/**
 * Discriminated union describing how an agent's prior session can be resumed.
 * The `kind` field selects the shape:
 *
 * - `session-id` — agent resumes an exact session by ID (Claude/Gemini/Codex/etc.).
 *   `quitCommand` is sent to the running process; `sessionIdPattern` (a regex
 *   with one capture group) is matched against the post-quit output to harvest
 *   the ID, which is then passed to `args(id)` on the next launch. An agent that
 *   prints no ID omits the pattern and resumes by `resumeLatestArgs` (Cursor).
 * - `rolling-history` — agent has no session model but records a chronological
 *   history that can be resumed in order. `args()` returns the resume flags;
 *   no ID is captured, so on restore they are the agent's resume-latest form
 *   and must reopen the most recent history in the launch directory. Leave
 *   them empty when the CLI only offers a picker.
 * - `named-target` — agent resumes a user-named target (e.g. a plan name).
 *   `argsForTarget(name)` produces the launch args for the chosen target.
 * - `project-scoped` — agent stores session state on disk keyed by project
 *   directory. `args()` returns the resume flags; nothing is captured at
 *   shutdown. Used by directory-aware CLIs like Kiro.
 *
 * `quitCommand` and `shutdownKeySequence` apply to all kinds — the PTY host
 * sends the quit command (or the key sequence, if provided) on graceful
 * shutdown. `sessionIdPattern` and `shutdownSignal` apply only to `session-id`;
 * `sessionIdPattern` is the only field that triggers the PTY host's
 * pattern-match capture loop.
 */
export type AgentResume =
  | AgentSessionIdResume
  | {
      kind: "rolling-history";
      args: () => string[];
      quitCommand?: string;
      shutdownKeySequence?: string;
    }
  | {
      kind: "named-target";
      argsForTarget: (target: string) => string[];
      quitCommand?: string;
      shutdownKeySequence?: string;
    }
  | {
      kind: "project-scoped";
      args: () => string[];
      quitCommand?: string;
      shutdownKeySequence?: string;
    };

/**
 * Where a session id sits in an agent's command line, as positional parsing
 * rather than a pattern over the whole text: only the subcommand's first
 * positional counts, so an id mentioned anywhere else (a prompt, a `fork`
 * source) is never read as the conversation that runs. Plain data, so it
 * survives the structured clone that plugin agent configs go through.
 *
 * Every rule fails closed: an option it doesn't know, an id of the wrong
 * shape or an excluded flag reads as no id at all, never as a guess.
 */
export interface AgentResumeArgv {
  /** The subcommand that resumes, which must be the first positional (`resume`). */
  subcommand: string;
  /** Regex the subcommand's first positional must match in full to be an id. */
  sessionIdPattern: string;
  /**
   * Options that consume the argument after them, so their value is not read
   * as a positional (`-c key=value resume <id>`). The `--option=value` form
   * needs no entry.
   */
  optionsWithValue?: string[];
  /** Flags that change what the positional means (`--last` makes it a prompt). */
  excludedFlags?: string[];
}

/**
 * The plain-data form of {@link AgentResume} a plugin manifest declares (#13687).
 * A `session-id` template carries the literal `{sessionId}` placeholder in one
 * of its args. Kept as data on {@link AgentConfig.resumeTemplate} because the
 * plugin agent snapshot is structured-cloned into the renderer, pty-host and
 * analysis worker, and a function would not survive the copy;
 * {@link getEffectiveRegistry} expands it into `resume` in each process.
 */
export type AgentResumeTemplate =
  | {
      kind: "session-id";
      args: string[];
      /** Expands into {@link AgentResume} `assignSessionIdArgs` (#16470). */
      assignSessionIdArgs?: string[];
      sessionIdPattern?: string;
      /** {@link AgentResume} `refusalPattern`, as the plugin declares it (#18552). */
      refusalPattern?: string;
      quitCommand?: string;
      resumeLatestArgs?: string[];
    }
  | {
      kind: "project-scoped";
      args: string[];
      quitCommand?: string;
    };

const SESSION_ID_PLACEHOLDER = "{sessionId}";

function fillSessionIdPlaceholder(args: readonly string[], sessionId: string): string[] {
  // A replacer function, so `$&` or `$1` inside a captured id is inserted
  // literally instead of being read as a replacement pattern.
  return args.map((arg) => arg.replace(SESSION_ID_PLACEHOLDER, () => sessionId));
}

function expandResumeTemplate(template: AgentResumeTemplate): AgentResume {
  const args = [...template.args];
  if (template.kind === "project-scoped") {
    return {
      kind: "project-scoped",
      args: () => [...args],
      ...(template.quitCommand ? { quitCommand: template.quitCommand } : {}),
    };
  }
  const resumeLatestArgs = template.resumeLatestArgs ? [...template.resumeLatestArgs] : undefined;
  const assignArgs = template.assignSessionIdArgs ? [...template.assignSessionIdArgs] : undefined;
  return {
    kind: "session-id",
    args: (sessionId) => fillSessionIdPlaceholder(args, sessionId),
    ...(assignArgs
      ? {
          assignSessionIdArgs: (sessionId: string) =>
            fillSessionIdPlaceholder(assignArgs, sessionId),
        }
      : {}),
    ...(template.sessionIdPattern ? { sessionIdPattern: template.sessionIdPattern } : {}),
    ...(template.refusalPattern ? { refusalPattern: template.refusalPattern } : {}),
    ...(resumeLatestArgs ? { resumeLatestArgs } : {}),
    // The type wants a quit command on every non-escalating `session-id`
    // resume. An empty one is the "nothing to send" case graceful shutdown
    // already treats as `no-quit-signal`, so an agent without one skips the
    // teardown scrape and still resumes by a known id or `resumeLatestArgs`.
    quitCommand: template.quitCommand ?? "",
  };
}

/** The argv element of an {@link AgentPromptForm} that stands for the prompt itself. */
export const PROMPT_FORM_PLACEHOLDER = "{prompt}";

/**
 * How a CLI takes the prompt a launch opens with, in one mode (#16367). Plain
 * data, like {@link AgentResumeTemplate}, so a form survives the structured
 * clone plugin agent configs go through.
 */
export interface AgentPromptForm {
  /**
   * The arguments that carry the prompt, appended after every other launch
   * argument. The element `{prompt}` stands for the prompt, quoted as one
   * argument, and appears exactly once.
   */
  args: readonly string[];
  /**
   * A subcommand the prompted launch runs instead of one among the registry's
   * own `args`: `name` takes the place of `replaces` there, or goes straight
   * after the command when the registry carries no `replaces`. Goose's
   * `session` takes no prompt, so a prompted launch runs `run` instead.
   */
  subcommand?: { name: string; replaces: string };
  /**
   * Set when the CLI is known not to open this mode on the prompt, as the
   * CLI itself was observed to behave:
   * - `may-be-ignored`: the CLI can start without acting on it (a TUI that
   *   drops positionals, or one with no flag to pre-seed its input).
   * - `exits-after-reply`: the CLI answers the prompt and exits instead of
   *   staying in the mode.
   * Omitted means no limitation is recorded, not that the form was verified.
   */
  caveat?: "may-be-ignored" | "exits-after-reply";
  /** Optional and changes nothing: only {@link AgentPromptFormDeclined}'s `false` declines. */
  supported?: true;
}

/**
 * A launch mode that takes no first prompt (#18536): a launch in it with a
 * nonblank prompt is refused before a terminal opens, while one without a
 * prompt launches as usual. Only the literal `false` declines, so a misspelt
 * or omitted mode is never read as one.
 */
export interface AgentPromptFormDeclined {
  supported: false;
}

/** One launch mode's entry in {@link AgentInitialPromptForm}. */
export type AgentPromptModeForm = AgentPromptForm | AgentPromptFormDeclined;

/** An agent's {@link AgentPromptForm} for each launch mode. */
export interface AgentInitialPromptForm {
  interactive: AgentPromptModeForm;
  headless: AgentPromptModeForm;
}

export type AgentPromptLaunchMode = "interactive" | "headless";

/** Whether a mode's entry declines first prompts rather than giving a form. */
export function isPromptFormDeclined(form: AgentPromptModeForm): form is AgentPromptFormDeclined {
  return form.supported === false;
}

const POSITIONAL_PROMPT_FORM: AgentPromptForm = Object.freeze({
  args: Object.freeze([PROMPT_FORM_PLACEHOLDER]),
});

/**
 * A declaration's form for `mode`: the declared form, a bare positional
 * argument when nothing is declared, or `null` for a declined mode.
 */
function promptFormFor(
  declared: AgentInitialPromptForm | undefined,
  mode: AgentPromptLaunchMode
): AgentPromptForm | null {
  const form = declared?.[mode];
  if (!form) return POSITIONAL_PROMPT_FORM;
  return isPromptFormDeclined(form) ? null : form;
}

/**
 * How `agentId` takes a launch prompt in the given mode: its declared
 * {@link AgentConfig.initialPromptForm}, a bare positional argument for an
 * agent that declares none, or `null` for a mode the agent declines.
 */
export function getAgentPromptForm(
  agentId: string | undefined,
  mode: AgentPromptLaunchMode
): AgentPromptForm | null {
  return promptFormFor(
    agentId ? getEffectiveAgentConfig(agentId)?.initialPromptForm : undefined,
    mode
  );
}

/** The launch mode a launch's `interactive` option selects, interactive when unset. */
export function promptLaunchMode(interactive: boolean | undefined): AgentPromptLaunchMode {
  return (interactive ?? true) ? "interactive" : "headless";
}

/**
 * The refusal for a launch that carries a nonblank first prompt in a mode the
 * agent declines (#18536), or `undefined` when the launch can go ahead. Names
 * the agent id and the mode so a caller can choose a route the agent takes.
 */
export function promptModeDeclinedMessage(
  agentId: string,
  launch: { interactive?: boolean; prompt?: string }
): string | undefined {
  return declaredPromptModeRefusal(
    agentId,
    launch,
    getEffectiveAgentConfig(agentId)?.initialPromptForm
  );
}

/**
 * {@link promptModeDeclinedMessage} against a declaration the caller read
 * itself (main's catalog, where a view's copy can be missing or stale).
 */
export function declaredPromptModeRefusal(
  agentId: string,
  launch: { interactive?: boolean; prompt?: string },
  declared: AgentInitialPromptForm | undefined
): string | undefined {
  if (!launch.prompt?.trim()) return undefined;
  const mode = promptLaunchMode(launch.interactive);
  if (promptFormFor(declared, mode) !== null) return undefined;
  const other: AgentPromptLaunchMode = mode === "interactive" ? "headless" : "interactive";
  return (
    `Agent '${agentId}' takes no first prompt in ${mode} mode. ` +
    (promptFormFor(declared, other) !== null
      ? `Launch it with interactive: ${other === "interactive"} to send the prompt, or launch without a prompt.`
      : `Launch it without a prompt.`)
  );
}

/**
 * How an agent's conversation history fares when its project folder is moved or
 * renamed (#11282, phase 5). Surfaced in the relocation preview so the user is
 * warned BEFORE a move when a conversation can't be resumed at the new path.
 *
 * The tier is a static property of the provider's resume mechanism, computed
 * live from this config at preview time and never persisted (a captured tier
 * would go stale as CLIs change). `resume.kind` alone is NOT a reliable
 * discriminator: two agents can both be `kind: "session-id"` yet differ — Codex
 * resumes by a globally-addressable id, while Claude's store is path-slug-scoped
 * and can't resume at a new path.
 *
 * - `preserved` — a captured session resumes automatically at the new path
 *   (globally-addressable session ids, e.g. Codex, Copilot).
 * - `project-local` — the history physically lives inside the project folder, so
 *   it travels with the move and resumes at the new path (e.g. Aider, which
 *   writes `.aider.chat.history.md` into the git root). A cwd-scoped LOOKUP into
 *   a home-dir store is NOT this tier — that's `provider-migration`.
 * - `provider-migration` — the conversation persists on disk but the provider
 *   can't resume it at the new path, and Daintree must never touch the
 *   provider's private store (#4100), so recovery needs a manual provider step
 *   (e.g. Claude Code's path-slug store, Kiro's absolute-path-keyed SQLite).
 * - `unavailable` — the agent has no usable resume path for a moved folder
 *   (e.g. Gemini's retired CLI, Crush which omits `resume` entirely).
 * - `unverified` — continuity across a move hasn't been confirmed for this
 *   provider; the default for any unclassified agent so we never overclaim.
 *
 * `CONVERSATION_CONTINUITY_TIERS` below is the canonical runtime list; the type
 * is derived from it so a single source of truth backs both. Tests iterate that
 * tuple instead of re-declaring the union (which would just duplicate a typed
 * literal).
 */
export const CONVERSATION_CONTINUITY_TIERS = [
  "preserved",
  "project-local",
  "provider-migration",
  "unavailable",
  "unverified",
] as const;

export type ConversationContinuityTier = (typeof CONVERSATION_CONTINUITY_TIERS)[number];

export interface AgentContinuity {
  tier: ConversationContinuityTier;
  /**
   * One short, provider-specific sentence shown beneath the tier in the
   * relocation preview. Sentence case, no trailing period. Omit to let the UI
   * fall back to a generic per-tier line.
   */
  detail?: string;
}

/**
 * Capability shape describing how an agent participates in the Daintree
 * assistant overlay. Each field captures a distinct wiring concern; the older
 * `supportsAssistant: boolean` collapsed all of them into one bit and
 * couldn't represent partial wiring.
 *
 * Three fields gate behaviour at runtime: `tier` and `mcpInjection` decide
 * admission (`getAssistantWiredAgentIds`), and `permissionBypass` decides
 * whether the help-session launch path appends the agent's dangerous flag. The
 * remaining three — `settingsOverlay`, `trustDialog`, `versionProbe` — are
 * descriptive: nothing dispatches on them, and they are pinned against the
 * wiring the code really performs by the assistant-support tests rather than
 * consulted at runtime. Keep that distinction when adding a field; a
 * declaration nobody reads and nothing checks silently rots (#12262).
 */
export interface AssistantSupports {
  /**
   * How MCP servers are injected into the agent's session.
   * - `"project-config"`: written to config files in the session directory
   *   (e.g. Claude's per-lane `--mcp-config` file plus the `.claude/settings.json`
   *   overlay; Copilot's `.mcp.json`).
   * - `"cli-flags"`: passed as `-c key=value` flags at spawn time (e.g. Codex).
   * - `"env-only"`: connection details are passed purely through PTY env vars
   *   the agent reads itself (`DAINTREE_MCP_URL`, `DAINTREE_MCP_TOKEN`, …) —
   *   no config file written, no CLI flags (e.g. Daintree Assistant).
   *
   * Read by `hasAssistantMcpImplementation` as an admission precondition, not
   * as a strategy selector: Claude and Copilot both declare `"project-config"`
   * yet write different files, so the mode alone cannot choose an
   * implementation. Declaring a mode Daintree implements for no such agent is
   * refused at provision instead of silently launching unwired.
   */
  mcpInjection: "project-config" | "cli-flags" | "env-only";
  /**
   * Whether the agent reads a session-dir settings overlay that bakes in
   * permissions / project-MCP trust (e.g. Claude's `.claude/settings.json`
   * with `enableAllProjectMcpServers: true`).
   *
   * Descriptive: the overlay is written from the agent's own branch in
   * `HelpSessionService`, not gated on this field.
   */
  settingsOverlay: boolean;
  /**
   * Whether this agent exposes a `--dangerously-skip-*` CLI flag that the
   * help-session launch path appends when the user turns on bypass
   * permissions. Keyed off the `bypassPermissions` snapshot, not the MCP
   * capability tier — the two controls are orthogonal. Corresponds to entries
   * in `DEFAULT_DANGEROUS_ARGS`.
   */
  permissionBypass: boolean;
  /**
   * Whether the agent's workspace-trust dialog is fully handled by the
   * session-dir overlay (so the user is never re-prompted inside the agent
   * after Daintree has launched it).
   *
   * Descriptive: a property of what that overlay contains, not a switch.
   */
  trustDialog: boolean;
  /**
   * Whether version-probe data is wired up for this agent's CLI.
   *
   * Descriptive: `AgentVersionService` probes off the agent's own `version`
   * block, so this mirrors that block rather than enabling anything.
   */
  versionProbe: boolean;
  /**
   * Visibility tier in the assistant settings dropdown.
   * - `"stable"`: shown to users; this is the path the old `true` boolean
   *   took. Maintained and supported.
   * - `"experimental"`: structurally enabled but hidden from the picker
   *   until promoted. Use for partial wiring that hasn't been validated end
   *   to end yet.
   * - `"deprecated"`: was wired, now retired from the assistant overlay. The
   *   wiring shape is preserved for historical reference, but the agent is
   *   excluded from both the picker and the help-session launch path. The
   *   agent still launches normally from the main toolbar.
   */
  tier: "stable" | "experimental" | "deprecated";
}

export interface AgentConfig {
  id: string;
  name: string;
  command: string;
  /**
   * The subcommand every launch option belongs to, named right after the
   * command on every launch, restart and resume (Kiro's `chat`, #18473). It is
   * part of the command's shape, not a launch flag, so it is never captured
   * with the flags a restart replays.
   */
  launchSubcommand?: string;
  /** Default CLI arguments to pass at spawn (before user flags) */
  args?: string[];
  color: string;
  iconId: string;
  /** Available models for per-panel model selection at launch time */
  models?: AgentModelConfig[];
  /**
   * Marks {@link models} as the authoritative set this CLI accepts, not just an
   * offline fallback. `AgentModelCatalogService` then lets the remote
   * models.dev catalog enrich these entries (names, context windows) but never
   * contribute IDs of its own, because models.dev groups by *provider* — every
   * model OpenAI or Anthropic publishes — not by what the CLI's `--model` flag
   * takes. Use it for a list of the CLI's own aliases (Claude's `opus`,
   * Gemini's `pro`), which never go stale. Leave unset for agents whose list is
   * a partial seed and should keep growing from remote discovery.
   */
  curatedModels?: boolean;
  /**
   * Model IDs the CLI once took that its maker has since retired, each with
   * the day it was retired. A pane or recipe that saved one of these relaunches
   * without it, with a notice naming it, instead of failing on every start
   * (#15652), so a plan that still serves one sees what changed. Declared
   * rather than inferred from {@link models}: an ID the list doesn't carry may
   * still be one the CLI accepts, so absence alone never drops a saved choice.
   */
  retiredModels?: Readonly<Record<string, string>>;
  /**
   * Narrows which launches the CLI's `--model` takes effect on. Unset, every
   * launch takes it. `"new-headless-session"`: only a one-shot run that starts
   * a new conversation, as Mistral Vibe's flag (3.0.4+) does; its interactive
   * sessions ignore the flag, earlier releases reject it, and a resume refuses
   * it, so no restart or resume may replay one (#15569).
   */
  modelSelection?: "new-headless-session";
  /**
   * Model the Daintree assistant launches this agent with until the user picks
   * one (no entry in `HelpAssistantSettings.modelIds`). Unset means the CLI's own
   * default.
   */
  assistantDefaultModel?: string;
  supportsContextInjection: boolean;
  /**
   * Per-concern wiring shape for the Daintree assistant overlay. Replaces the
   * older `supportsAssistant?: boolean`, which collapsed several distinct
   * concerns (MCP injection mechanism, settings overlay, permission bypass,
   * trust dialog, version probe) into a single yes/no and prevented
   * representing partial wiring.
   *
   * Use `false` for agents that are structurally ineligible (e.g. an MCP
   * server rather than a client) — leave a comment explaining why. Use
   * `undefined` for agents that simply aren't wired yet.
   *
   * `tier` controls visibility in the assistant dropdown: `"stable"` is
   * shown (this is the path the old `true` boolean took); `"experimental"`
   * is structurally enabled but hidden from the picker until promoted.
   */
  supports?: AssistantSupports | false;
  /**
   * A plugin agent's flag for skipping its CLI's permission prompts (#16374),
   * standing in for a built-in's `DEFAULT_DANGEROUS_ARGS` entry. It makes the
   * agent eligible for the global skip switch and is the default bypass a
   * launch adds when the resolved setting is on. Kept apart from
   * {@link supports}, whose other fields admit an agent to the assistant.
   */
  permissionBypassArgs?: readonly string[];
  /**
   * A plugin agent's executable names (#16469): the process names that promote
   * a plain terminal running them to this agent. Already resolved by main, so
   * the names here are the ones this agent holds alone — a name two plugins
   * claim is in neither's list. Built-in agents are matched through their
   * command instead and never carry this.
   */
  executableNames?: readonly string[];
  /**
   * Minimum installed CLI semver required for the Daintree Assistant launch
   * path. Compared against the live `AgentVersionService.getVersion()` probe
   * before `provisionHelpSession` runs — when the installed version is
   * definitively below this floor, `HelpPanel` surfaces an inline upgrade
   * prompt instead of minting a session token. A `null` probe result (CLI
   * missing or version unparseable) passes through so existing missing-CLI
   * surfaces handle it. Omit when no minimum applies.
   */
  assistantMinVersion?: string;
  shortcut?: string | null;
  tooltip?: string;
  usageUrl?: string;
  /** Curated links shown in the agent button context menu; omit when none apply */
  externalLinks?: AgentExternalLink[];
  help?: AgentHelpConfig;
  install?: AgentInstallHelp;
  /**
   * The CLI's own sign-in command, as arguments after {@link command}, run in
   * a terminal on a host when the person asks to sign it in there (#18196).
   * Unset, the CLI opens as it is, and signs in from its own first-run screen
   * or command. Daintree only starts it: it never reads what the CLI saves.
   */
  signInArgs?: readonly string[];
  /**
   * The oldest CLI version that has {@link signInArgs}: an older copy opens as
   * it is instead, where {@link signInPrompt} signs it in.
   */
  signInMinVersion?: string;
  /**
   * What the person types at the CLI's own prompt to sign in, for when the
   * CLI opens without asking (already signed in, or a build older than its
   * sign-in command). Shown beside a host's sign-in, never typed for them.
   */
  signInPrompt?: string;
  capabilities?: {
    scrollback?: number;
    blockAltScreen?: boolean;
    blockMouseReporting?: boolean;
    /** Use `settled` for sticky cursor-relative TUIs that should receive one stable final grid. */
    resizeStrategy?: "default" | "settled";
    /**
     * CLI flag that keeps the agent off the alternate screen (e.g.
     * "--no-alt-screen"). Every launch, restart and resume of an agent that
     * declares one carries it (#16356); there is no setting to turn it off.
     */
    inlineModeFlag?: string;
    /**
     * The CLI's opposite-polarity full-screen flag (e.g. "--fullscreen"), for a
     * build of Daintree that once launched the agent with it (#11423). Never
     * injected: a saved launch snapshot carrying it is rewritten to
     * {@link inlineModeFlag} on restart, restore and resume (#16356), so it is
     * read only beside one.
     */
    altScreenFlag?: string;
    /**
     * Environment that keeps the CLI's renderer on the main screen whatever its
     * own config picks, for a CLI whose full-screen mode is chosen in the user's
     * settings rather than by a flag (#16355). Unlike {@link inlineModeFlag} no
     * setting governs it: the spawn handler sets it on every launch of the agent,
     * over any value the launch env already carries. Display-only, and never a
     * write to the user's config.
     */
    inlineModeEnv?: Readonly<Record<string, string>>;
    /**
     * The command typed inside the CLI that switches its renderer back to the
     * main screen, for a CLI that has one (#16357). Shown by the pane's
     * full-screen notice; Daintree never sends it.
     */
    inlineModeCommand?: string;
    /**
     * Purely decorative TUI effects the CLI draws regardless of work progress,
     * and the launch arguments that switch them off. Injected on every spawn,
     * restart and resume unless the user's per-agent `decorativeEffects`
     * setting keeps them (default off — see `generateAgentFlags`). Codex's
     * composer sparkles are the motivating case: ~13 KB/s of repaint from an
     * idle agent, paid by every pane in the view. `label`/`description` are
     * the Settings copy for the toggle.
     */
    decorations?: { offArgs: string[]; label: string; description: string };
    /**
     * How a launch hands this agent Daintree's MCP servers: the orchestration
     * server when the project's tier is not `off`, and the plugin endpoints the
     * project turned on. Every format adds beside the user's own servers and
     * writes nothing into the agent's config or the repository (see
     * `launchMcp.ts`). Absent means the agent launches without them.
     */
    launchMcp?: LaunchMcpInjection;
    /**
     * How the CLI takes a standing instruction appended to its own system
     * prompt — the agent-neutral `systemPrompt` argument of `agent.launch`
     * (#12431). `flag` is followed by the text itself or, when `configKey` is
     * set, by a TOML `configKey="text"` override (Codex's `-c`). Declare it only
     * for a true append: a CLI that can only replace its whole system prompt
     * (Gemini's `GEMINI_SYSTEM_MD`) leaves it undeclared, so the launch is
     * refused rather than silently discarding the CLI's own instructions.
     */
    appendSystemPrompt?: { flag: string; configKey?: string };
    /**
     * Regex source for the line the CLI prints when its own startup updater
     * finished and it exited asking to be started again (#13226). Observed at
     * the end of the agent's output only; it never changes how the CLI is
     * launched. A launched run that ends on this line is relaunched once into
     * the conversation it was opened with.
     */
    selfUpdateSuccessPattern?: string;
    /** Whether the agent CLI supports bracketed paste input (default: true) */
    supportsBracketedPaste?: boolean;
    /**
     * How the CLI turns an image file into an attachment, as verified against
     * the CLI itself. `bracketed-path`: one bracketed paste whose whole payload
     * is the image's raw absolute path — a path inside prose, or behind `@`,
     * stays literal text. Omitted means unverified: images are sent as the
     * text reference every other file gets (#12792).
     */
    imageInput?: "bracketed-path";
    /** Escape sequence sent for Shift+Enter / soft newline (default: "\x1b\r") */
    softNewlineSequence?: string;
    /** Input sequences the activity monitor should ignore (default: ["\x1b\r"]) */
    ignoredInputSequences?: string[];
    /**
     * Option/Alt+letter chords the CLI documents as commands of its own, as
     * lowercase letters (Claude Code's Option+P model switcher is `"p"`). The
     * composer sends each to the agent as the terminal would, ESC and the
     * letter, instead of typing the character Option makes of it. List only
     * documented commands: Option types real characters on many layouts, and
     * any chord left out keeps typing them. Chords that edit the CLI's own
     * prompt (word jumps, word deletes) stay out, since the composer is the
     * prompt.
     */
    altChords?: string[];
    /**
     * Which key this CLI binds to cancelling the turn it is running, as the CLI
     * itself advertises it. See {@link AgentInterruptStrategy} — omitted means
     * unverified, not unsupported.
     */
    interrupt?: AgentInterruptStrategy;
    /**
     * The CLI queues a message submitted while it is mid-turn and reads it once
     * the turn allows, rather than dropping or garbling it. Daintree then types
     * a terminal notice into a working pane at once instead of holding it for
     * the pane's next settle. Omitted means unverified: the notice waits.
     */
    queuesInputWhileWorking?: boolean;
    /**
     * The CLI takes down its input line while it works, so a message typed
     * mid-turn is lost or misread. The pane composer then holds a mid-turn
     * send for the agent's next prompt (#16872). Omitted means the line stays
     * up and a mid-turn send is typed at once.
     */
    noInputLineWhileWorking?: boolean;
    /** Delay in ms before sending Enter key after body write (default: 200) */
    submitEnterDelayMs?: number;
    /**
     * How the graceful-shutdown path submits the quit command to the agent
     * PTY. Ink-based TUIs (Claude) treat any gap between the command body
     * and Enter as deliberate slow typing and never submit the slash
     * command, so they require a single combined write. Ratatui-based TUIs
     * (Codex) read the PTY buffer atomically and conflate a combined write
     * as a paste, so they require the body and Enter as separate writes.
     * Default: split-write — safe for Codex and readline-based CLIs.
     */
    quitSubmitMode?: "single-write" | "split-write";
  };
  /**
   * Configuration for pattern-based working state detection.
   * If not specified, built-in patterns for the agent ID are used.
   */
  detection?: AgentDetectionConfig;
  /** How the CLI draws its suggested next prompt; absent, its input box reads as `unknown`. */
  inputSuggestion?: AgentInputSuggestionConfig;
  /**
   * The status row a CLI draws directly above its input box while a request
   * it sent is still waiting on an answer, and the hint it draws under the box
   * only while the turn runs (#18516). Seen together, the pane stays working
   * however long that row sits unchanged. Read with `inputSuggestion`'s
   * prompt row and border, which frame the box. Case-insensitive.
   */
  liveRequestStatus?: {
    rowPattern: string;
    interruptFooterPattern: string;
  };
  /**
   * Version detection configuration.
   */
  version?: {
    /** Command arguments to get version (e.g., ["--version"]) */
    args: string[];
    /** npm package name for version lookup (e.g., "@anthropic-ai/claude-code") */
    npmPackage?: string;
    /**
     * PyPI package name for version lookup (e.g., "aider-chat"). When
     * set, AgentVersionService queries https://pypi.org/pypi/<pkg>/json after
     * github/npm fall through.
     */
    pypiPackage?: string;
    /** GitHub repository for version lookup (e.g., "owner/repo") */
    githubRepo?: string;
    /** Release notes URL template (use {version} placeholder) */
    releaseNotesUrl?: string;
    /**
     * Majors of the CLI that reject this entry's interactive launch form. A pane
     * launch is refused before it spawns when the executable it starts reports
     * one, asked fresh at every launch, with {@link unsupportedMajorFix} as the
     * way out. A launch is interactive when it carries the inline flag, as every
     * interactive launch does (#16356); a headless one-shot isn't checked.
     */
    unsupportedInteractiveMajors?: readonly number[];
    /** What the person can do about a refused major, ending in a full stop. */
    unsupportedMajorFix?: string;
    /**
     * A different program that answers to the same command, told apart by what
     * it prints for {@link args}. Discovery asks the copy it would launch, and a
     * line starting with `name` and a version at or above `fromVersion` keeps
     * that copy from launching, with `message` as the reason. Output that says
     * neither, or no answer in time, leaves the copy launchable.
     */
    incompatible?: {
      /** The product name the other program prints before its version. */
      name: string;
      /** The other program's lowest version; this agent's own CLI reports below it. */
      fromVersion: string;
      /** Why the copy can't launch and what to do instead. */
      message: string;
    };
  };
  /**
   * Update command configuration. Each key names the install method whose
   * upgrade command lives in the value (e.g. `npm: "npm install -g foo@latest"`).
   * Recognised keys mirror {@link AgentPackages} plus shell-script flavours
   * (`curl`, `powershell`); unknown keys are surfaced verbatim by the UI.
   */
  update?: Partial<Record<keyof AgentPackages | "curl" | "powershell" | (string & {}), string>>;
  /**
   * Approximate context window size in tokens for this agent's model.
   * Used to warn when context usage is high.
   */
  contextWindow?: number;
  /**
   * Per-agent env vars (reserved for future use; currently unused because all
   * terminals share a universal env — see
   * `docs/architecture/terminal-identity.md`).
   */
  env?: Record<string, string>;
  /**
   * Resume + graceful-shutdown configuration. The `kind` discriminator
   * selects how the PTY host treats this agent on quit: only `session-id`
   * runs the post-quit pattern-match capture loop; the other kinds send
   * `quitCommand` (or `shutdownKeySequence`) and exit without scraping IDs.
   *
   * See {@link AgentResume} for the full shape per variant.
   */
  resume?: AgentResume;
  /**
   * A plugin agent's declared resume, as data (#13687). Never read directly:
   * {@link getEffectiveRegistry} turns it into {@link resume} for the effective
   * config, leaving the cloneable snapshot untouched.
   */
  resumeTemplate?: AgentResumeTemplate;
  /**
   * How a run's own command line names the conversation it resumes, so a run
   * the user starts by hand in the pane's shell (`codex resume <id>`) is
   * recorded as exactly as one Daintree launched (#15994). Read off the
   * process census, never off typed input.
   */
  resumeArgv?: AgentResumeArgv;
  /**
   * How the CLI takes the prompt a launch opens with, interactive and headless
   * (#16367). Unset, the prompt goes last as a bare positional argument. Read
   * through {@link getAgentPromptForm}.
   */
  initialPromptForm?: AgentInitialPromptForm;
  /**
   * How this agent's conversation history fares across a project-folder move
   * (#11282, phase 5). Read live by the relocation preview via
   * {@link resolveAgentContinuity}; unset ⇒ `unverified`, so an unclassified
   * agent never claims its conversation survives. See
   * {@link ConversationContinuityTier}.
   */
  continuity?: AgentContinuity;
  /**
   * Prerequisites required for this agent to function.
   * Merged with baseline prerequisites during health checks.
   */
  prerequisites?: PrerequisiteSpec[];
  /**
   * Authentication check configuration.
   * Used by CliAvailabilityService to distinguish "installed" from "ready".
   */
  authCheck?: AgentAuthCheck;
  /** How the CLI holds a second account (#16040). */
  account?: AgentAccountDeclaration;
  /**
   * Absolute filesystem paths to probe when PATH-based lookup (`which`/`where`)
   * fails. Used to detect agents installed by native installers into locations
   * the Electron process may not inherit in PATH — notably `~/.local/bin/claude`
   * for Anthropic's native installer, and WinGet's
   * `%LOCALAPPDATA%\Microsoft\WinGet\Links\claude.exe` on Windows.
   *
   * Tilde (`~`) is expanded to `os.homedir()` and Windows `%VAR%` tokens are
   * expanded against `process.env` by CliAvailabilityService before probing
   * (see `expandWindowsEnvVars()` in electron/setup/environment.ts). On Windows
   * an entry without a launchable extension is probed with `.cmd`, `.exe`,
   * `.bat` and `.com` appended instead of as written, so a POSIX-style entry
   * also covers a Windows install that shares its layout, while a `/` entry is
   * skipped there because it names no drive. Paths are tried in listed order;
   * first accessible file wins.
   */
  nativePaths?: string[];
  /**
   * Cross-package-manager install metadata. When set, the relevant
   * `CliAvailabilityService` probes are activated automatically:
   *  - `packages.npm` → npm-global bin-shim probe (replaces `npmGlobalPackage`).
   *  - `packages.pypi` → uv/pipx/local-bin path synthesis on macOS/Linux and
   *    `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%` paths on Windows.
   *  - Other fields (`brew`/`winget`/`scoop`/`cargo`/`go`) are surfaced today
   *    only by install-help UI; probe synthesis for those ecosystems may be
   *    added later.
   *
   * Prefer `packages` over the deprecated top-level `npmGlobalPackage` when
   * authoring new agents.
   */
  packages?: AgentPackages;
  /**
   * @deprecated Use `packages.npm` instead. Kept as a backward-compatible
   * alias so persisted `UserAgentRegistryService` entries continue to work
   * during the transition. Will be removed in a future release.
   *
   * npm package name to use as a last-resort detection probe. When PATH and
   * native-path probes both miss, `CliAvailabilityService` queries
   * `npm config get prefix` and checks whether the package's installed bin
   * shim exists at `<prefix>/bin/<command>` (POSIX) or `<prefix>\<command>.cmd`
   * (Windows). This positively confirms the binary is globally installed and
   * launchable from a plain shell — unlike the earlier npx-cache probe, which
   * produced false positives whenever the package had been run once via
   * `npx <pkg>` (the ephemeral `~/.npm/_npx` cache hits even when no global
   * bin shim exists).
   *
   * Omit this field to opt out of the npm-global probe for agents not
   * distributed via npm.
   */
  npmGlobalPackage?: string;
  /**
   * When `true`, CliAvailabilityService will additionally probe WSL on Windows
   * if all other probes fail. Used for agents (e.g. Codex) that may only be
   * available via a WSL distribution on Windows hosts. WSL detection is
   * exposed through `AgentCliDetail.via === "wsl"` for diagnostics; actual
   * launch routing via `wsl.exe` is out of scope for the detection service.
   */
  supportsWsl?: boolean;
  /**
   * Available presets for this agent — variants sharing the same base CLI
   * but differing in env overrides, args, or routing (e.g. CCR-routed models).
   * Populated at runtime by services like CcrConfigService.
   */
  presets?: AgentPreset[];
  /**
   * The display name of the plugin `presets` came from (#18545), for the
   * pickers to credit. Set by the plugin agent registry alone, so its presence
   * is what tells a plugin's presets from ones Daintree ships.
   */
  presetsPluginName?: string;
  /**
   * ID of the preset to use when none is explicitly selected.
   * If omitted, the first preset in the array is the default.
   */
  defaultPresetId?: string;
  /**
   * Suggested environment variable overrides for this agent, shown as UI hints
   * in the preset and global-env editors. Discovery-only — no default values.
   */
  envSuggestions?: Array<{ key: string; hint: string }>;
  /**
   * Named provider templates for preset creation. When present, the "Add Preset"
   * dialog offers a "From template" option that pre-fills non-secret env vars
   * (base URL, model aliases, timeout) but leaves API-key fields blank.
   */
  providerTemplates?: AgentProviderTemplate[];
  /**
   * How the CLI reaches a user's own inference gateway at launch (#18446),
   * from the CLI's own documentation, or why it can't. Built-in agents only.
   */
  inferenceEndpoints?: AgentInferenceSupport;
  /**
   * Declarative input-bar completion sources. The Main-process discovery engine
   * (`electron/services/completions/`) resolves these path templates, scans them
   * with the named parser, and merges/dedupes generically — replacing the
   * per-`agentId` branching in the former `SlashCommandService`. Omit for agents
   * with no discoverable completions. See {@link CompletionSourceConfig}.
   */
  completionSources?: readonly CompletionSourceConfig[];
}

import { config as claudeConfig } from "./agents/claude.js";
import { config as opencodeConfig } from "./agents/opencode.js";
import { config as aiderConfig } from "./agents/aider.js";
import { config as geminiConfig } from "./agents/gemini.js";
import { config as antigravityConfig } from "./agents/antigravity.js";
import { config as codexConfig } from "./agents/codex.js";
import { config as grokConfig } from "./agents/grok.js";
import { config as cursorConfig } from "./agents/cursor.js";
import { config as copilotConfig } from "./agents/copilot.js";
import { config as gooseConfig } from "./agents/goose.js";
import { config as ampConfig } from "./agents/amp.js";
import { config as crushConfig } from "./agents/crush.js";
import { config as qwenConfig } from "./agents/qwen.js";
import { config as kimiConfig } from "./agents/kimi.js";
import { config as interpreterConfig } from "./agents/interpreter.js";
import { config as mistralConfig } from "./agents/mistral.js";
import { config as kiroConfig } from "./agents/kiro.js";

// Built-in agent registry. Per-agent configs live in `./agents/<id>.ts`
// (mirroring `src/services/actions/definitions/`). When adding a new agent,
// create the per-agent file, import it here, add the entry below, and add
// the ID to `BUILT_IN_AGENT_IDS` in `agentIds.ts` — the `Record<BuiltInAgentId,
// AgentConfig>` type enforces exact-key match at compile time.
//
// Key order matches `BUILT_IN_AGENT_IDS` (most popular -> least popular).
// Iteration order does not affect runtime — UI sites iterate
// `BUILT_IN_AGENT_IDS` directly — but we mirror the order for readability.
import { BUILT_IN_AGENT_IDS, isBuiltInAgentId } from "./agentIds.js";
import type { BuiltInAgentId } from "./agentIds.js";
import { getPluginAgentRegistry } from "./pluginAgentRegistry.js";

/**
 * Mapping from `models.dev/api.json` provider keys to our agent IDs. The
 * remote catalog groups models by provider (e.g. `"anthropic"` → claude),
 * which is the inverse of how the local registry is keyed. Only agents whose
 * model lists are covered by the remote catalog appear here; agents like
 * `copilot` (multi-provider) and `aider` (broker without a single provider)
 * stay on their bundled snapshot.
 */
export const PROVIDER_TO_AGENT_ID: Record<string, BuiltInAgentId> = {
  anthropic: "claude",
  openai: "codex",
  google: "gemini",
  alibaba: "qwen",
  mistral: "mistral",
};

export const AGENT_REGISTRY: Record<BuiltInAgentId, AgentConfig> = {
  claude: claudeConfig,
  opencode: opencodeConfig,
  aider: aiderConfig,
  gemini: geminiConfig,
  antigravity: antigravityConfig,
  codex: codexConfig,
  grok: grokConfig,
  cursor: cursorConfig,
  copilot: copilotConfig,
  goose: gooseConfig,
  amp: ampConfig,
  crush: crushConfig,
  qwen: qwenConfig,
  kimi: kimiConfig,
  interpreter: interpreterConfig,
  mistral: mistralConfig,
  kiro: kiroConfig,
};

export function getAgentIds(): string[] {
  return Object.keys(AGENT_REGISTRY);
}

export function getAgentConfig(agentId: string): AgentConfig | undefined {
  return isBuiltInAgentId(agentId) ? AGENT_REGISTRY[agentId] : undefined;
}

let userRegistry: Record<string, AgentConfig> = {};

export function setUserRegistry(registry: Record<string, AgentConfig>): void {
  userRegistry = registry;
  cachedEffectiveRegistry = null;
}

export function getUserRegistry(): Record<string, AgentConfig> {
  return userRegistry;
}

let cachedEffectiveRegistry: Record<string, AgentConfig> | null = null;
let cachedPluginSnapshot: Record<string, AgentConfig> | null = null;

/** Invalidate the memoized effective registry (tests that patch `AGENT_REGISTRY` entries). */
export function invalidateEffectiveRegistryCache(): void {
  cachedEffectiveRegistry = null;
}

/**
 * Plugin entries with a declared {@link AgentConfig.resumeTemplate}, copied with
 * the function-shaped `resume` every consumer reads. Runs once per snapshot in
 * whichever process builds its effective registry, so the snapshot itself —
 * the object that crosses process boundaries — stays plain data.
 */
function withExpandedResumeTemplates(
  snapshot: Record<string, AgentConfig>
): Record<string, AgentConfig> {
  const entries = Object.entries(snapshot);
  if (!entries.some(([, config]) => config.resumeTemplate)) return snapshot;
  return Object.fromEntries(
    entries.map(([id, config]) =>
      config.resumeTemplate
        ? [id, Object.freeze({ ...config, resume: expandResumeTemplate(config.resumeTemplate) })]
        : [id, config]
    )
  );
}

export function getEffectiveRegistry(): Record<string, AgentConfig> {
  // Memoized: invalidated by `setUserRegistry` and whenever the plugin snapshot
  // reference changes (it is replaced wholesale on every plugin mutation).
  // `AGENT_REGISTRY` entries are never reassigned in production code.
  const pluginSnapshot = getPluginAgentRegistry();
  if (cachedEffectiveRegistry === null || cachedPluginSnapshot !== pluginSnapshot) {
    // Merge order is priority order (later spreads win): plugin agents are the
    // lowest tier (additive, never shadowing), user-registry overlays them, and
    // built-ins always win last so a plugin or user can never patch a built-in.
    cachedEffectiveRegistry = {
      ...withExpandedResumeTemplates(pluginSnapshot),
      ...userRegistry,
      ...AGENT_REGISTRY,
    };
    cachedPluginSnapshot = pluginSnapshot;
  }
  return cachedEffectiveRegistry;
}

export function getEffectiveAgentIds(): string[] {
  return Object.keys(getEffectiveRegistry());
}

export function getEffectiveAgentConfig(agentId: string): AgentConfig | undefined {
  // Own-key check to match `isEffectivelyRegisteredAgent` below: `agentId` can
  // come from a plugin manifest, and a bare index would return an inherited
  // `Object.prototype` member (e.g. `toString`) as a truthy "config".
  const registry = getEffectiveRegistry();
  return Object.hasOwn(registry, agentId) ? registry[agentId] : undefined;
}

export function isEffectivelyRegisteredAgent(agentId: string): boolean {
  return Object.prototype.hasOwnProperty.call(getEffectiveRegistry(), agentId);
}

/**
 * Resolve an agent's conversation-continuity classification for the relocation
 * preview (#11282, phase 5). Reads the effective registry so plugin/user agents
 * resolve too, and defaults to `unverified` for any agent that hasn't declared a
 * `continuity` block — we never assume a conversation survives a move. Pure and
 * side-effect free; computed live at preview time, never cached or persisted.
 */
export function resolveAgentContinuity(agentId: string): AgentContinuity {
  return getEffectiveAgentConfig(agentId)?.continuity ?? { tier: "unverified" };
}

/**
 * The config folder an agent's accounts are made of (#16040), or `undefined`
 * when its CLI holds no account Daintree can choose per launch.
 */
export function getAgentConfigFolderAccount(
  agentId: string
): Extract<AgentAccountDeclaration, { kind: "config-folder" }> | undefined {
  const account = getEffectiveAgentConfig(agentId)?.account;
  return account?.kind === "config-folder" ? account : undefined;
}

export function isBuiltInAgent(agentId: string): boolean {
  // Own-key check: a user agent legitimately named `toString` passes the
  // safe-id rules, and `in` would falsely reject it as a built-in.
  return Object.hasOwn(AGENT_REGISTRY, agentId);
}

export function getAgentModelConfig(
  agentId: string,
  modelId: string
): AgentModelConfig | undefined {
  const config = getEffectiveAgentConfig(agentId);
  return config?.models?.find((m) => m.id === modelId);
}

/**
 * The MCP injection mode Daintree has actually written host-side wiring for,
 * per agent id. `claude`, `copilot` and `antigravity` each get a config writer
 * in `AssistantSessionFiles` plus a launch-arg getter that `lifecycle.ts`
 * appends; `codex` gets `-c` args built at provision time. Any other id can only be
 * wired through the env contract described in `supportsImplementedMcpInjection`.
 *
 * An id listed here must declare the mode its branch implements — a `claude`
 * claiming `"env-only"` would be admitted on the open contract while its
 * literal-id branches went on writing project config, which is exactly the
 * drift this table exists to catch. Add an entry in the same commit as its
 * branch (#12262).
 */
const NATIVE_MCP_IMPLEMENTATIONS: Readonly<Record<string, AssistantSupports["mcpInjection"]>> = {
  claude: "project-config",
  copilot: "project-config",
  codex: "cli-flags",
  antigravity: "project-config",
};

function supportsImplementedMcpInjection(
  agentId: string,
  supports: AgentConfig["supports"]
): boolean {
  if (!supports) return false;
  // Own-property check: a user-defined id is free-form, so a plain `[]` lookup
  // would inherit `constructor` and friends off Object.prototype.
  const native = Object.prototype.hasOwnProperty.call(NATIVE_MCP_IMPLEMENTATIONS, agentId)
    ? NATIVE_MCP_IMPLEMENTATIONS[agentId]
    : undefined;
  if (native !== undefined) return supports.mcpInjection === native;
  // `env-only` is the one open mode: every help launch already carries
  // `DAINTREE_MCP_URL` and `DAINTREE_MCP_TOKEN` in its spawn env (see
  // `HelpSessionProvisioner.buildHelpEnv`), so an agent that reads them is
  // wired with no host-side code at all. `project-config` and `cli-flags` both
  // need a writer or an arg-builder that exists for no id but the three above.
  return supports.mcpInjection === "env-only";
}

/**
 * Whether Daintree can deliver the MCP wiring an agent's `supports.mcpInjection`
 * asks for. This is the one place that field is load-bearing.
 *
 * Without it an agent could clear the tier gate, provision a session directory,
 * a bearer and a probed MCP port, then match none of the literal-id branches in
 * `HelpSessionService` and `lifecycle.ts` and launch with no wiring whatsoever
 * while `provisionSession` still handed the caller an `mcpUrl` (#12262).
 */
export function hasAssistantMcpImplementation(agentId: string): boolean {
  return supportsImplementedMcpInjection(agentId, getEffectiveAgentConfig(agentId)?.supports);
}

/**
 * Whether the agent declares assistant wiring at a tier that is still active —
 * the admission set as it stood before `mcpInjection` became a precondition.
 *
 * `lifecycle.ts` needs this rather than `getAssistantWiredAgentIds` for its
 * help-token rejection: an agent newly excluded for an unimplemented injection
 * mode must still be refused rather than falling through to the ordinary launch
 * path, but a `deprecated`-tier agent was never admitted in the first place and
 * must keep launching normally even if the user happens to carry a
 * `DAINTREE_MCP_TOKEN` in their own environment.
 */
export function declaresActiveAssistantTier(agentId: string): boolean {
  const supports = getEffectiveAgentConfig(agentId)?.supports;
  if (!supports) return false;
  return supports.tier === "stable" || supports.tier === "experimental";
}

/**
 * IDs of agents (built-in and user-defined) whose assistant wiring is at the
 * `"stable"` tier. Used by the HelpPanel agent picker to filter the visible
 * options and by the `helpPanelStore` rehydration guard to drop stale
 * persisted preferences for agents that aren't wired for the assistant overlay.
 *
 * Built-in agents appear first (in `BUILT_IN_AGENT_IDS` popularity order),
 * followed by user-defined agents in registration order. Built-in entries
 * shadow user-defined entries with the same ID (enforced by `getEffectiveRegistry`).
 *
 * Excludes agents marked `supports: false` (structurally ineligible),
 * `supports: undefined` (not yet wired), `tier: "experimental"`, and
 * `tier: "deprecated"`.
 *
 * Derived from `getAssistantWiredAgentIds` rather than re-deriving eligibility,
 * so the picker can never offer an agent the provision gate will refuse — the
 * ordering is identical because both walk built-ins before user-defined ones.
 */
export function getAssistantSupportedAgentIds(): string[] {
  const effective = getEffectiveRegistry();
  return getAssistantWiredAgentIds().filter((id) => {
    const supports = effective[id]?.supports;
    return supports !== false && supports?.tier === "stable";
  });
}

/**
 * IDs of agents (built-in and user-defined) whose assistant wiring is
 * structurally complete and active (tier `"stable"` or `"experimental"`).
 * Used by `HelpSessionService`'s provision validator and `lifecycle.ts`'s
 * help-launch detector — both must accept experimental agents so a help
 * session can spawn under them, even though the picker (driven by
 * `getAssistantSupportedAgentIds`) keeps them hidden until promoted.
 *
 * Built-in agents appear first (in `BUILT_IN_AGENT_IDS` popularity order),
 * followed by user-defined agents in registration order.
 *
 * Uses a positive allow-list (tier is `"stable"` or `"experimental"`), so it
 * excludes `supports: false` (structurally ineligible), `supports: undefined`
 * (not yet wired), and `tier: "deprecated"` (retired from the overlay). Any
 * future tier addition is excluded by default until explicitly allow-listed.
 *
 * Tier alone is not enough: it admitted any agent that merely claimed a wiring
 * shape, so a user-defined `"stable"` entry declaring `"project-config"` used
 * to provision a full session and then launch with nothing written for it. The
 * declared `mcpInjection` mode must also be one Daintree implements for that
 * agent (#12262).
 */
export function getAssistantWiredAgentIds(): string[] {
  const effective = getEffectiveRegistry();
  const wired = new Set<string>();
  const isWired = (id: string, supports: AgentConfig["supports"]): boolean =>
    supports !== false &&
    supports !== undefined &&
    (supports.tier === "stable" || supports.tier === "experimental") &&
    supportsImplementedMcpInjection(id, supports);
  for (const id of BUILT_IN_AGENT_IDS) {
    if (isWired(id, effective[id]?.supports)) {
      wired.add(id);
    }
  }
  for (const id of Object.keys(effective)) {
    if (wired.has(id)) continue;
    if (isWired(id, effective[id]?.supports)) {
      wired.add(id);
    }
  }
  return [...wired];
}

/**
 * `agentId`'s own saved assistant model from a per-agent map, or `null` when
 * it has none (its recommended model). Never falls back to another agent's
 * entry — model IDs are agent-specific.
 */
export function getSavedAssistantModelId(
  modelIds: Readonly<Record<string, string | null>> | undefined,
  agentId: string
): string | null {
  if (!modelIds || !Object.prototype.hasOwnProperty.call(modelIds, agentId)) return null;
  return modelIds[agentId] ?? null;
}

/**
 * The model the assistant launches `agentId` with: the saved choice, or — when
 * nothing is saved (`null`) — the agent's recommended assistant model. An
 * empty string means the CLI's own default (no `--model` flag). Pass the
 * resolved catalog's IDs when known: a recommendation the installed CLI
 * doesn't offer (an older Codex without GPT-6) falls back to the CLI default
 * rather than launching with a model it can't serve.
 */
export function resolveAssistantModelId(
  agentId: string,
  modelId: string | null,
  availableIds?: readonly string[]
): string {
  if (modelId !== null) return modelId;
  const recommended = getEffectiveAgentConfig(agentId)?.assistantDefaultModel ?? "";
  if (recommended && availableIds && availableIds.length > 0) {
    return availableIds.includes(recommended) ? recommended : "";
  }
  return recommended;
}

/** Whether `agentId` declares `modelId` retired (see `AgentConfig.retiredModels`). */
/** The shape of one launch, as far as model selection cares. */
export interface AgentModelLaunchShape {
  /** Omitted means interactive, the default for every launch. */
  interactive?: boolean;
  /** The prompt the command carries; a headless run needs one to be headless. */
  initialPrompt?: string;
}

/**
 * Whether a launch of this shape can select a model with `--model` (see
 * `AgentConfig.modelSelection`). With no shape, the question is about a
 * replay (a restart or resume), which is never a new headless run.
 */
export function canSelectAgentModel(
  agentId: string | undefined,
  launch: AgentModelLaunchShape = {}
): boolean {
  if (!agentId) return true;
  const selection = getEffectiveAgentConfig(agentId)?.modelSelection;
  if (selection === "new-headless-session") {
    return launch.interactive === false && Boolean(launch.initialPrompt?.trim());
  }
  return true;
}

export function isRetiredAgentModel(
  agentId: string | undefined,
  modelId: string | undefined
): boolean {
  if (!agentId || !modelId) return false;
  const retired = getEffectiveAgentConfig(agentId)?.retiredModels;
  return retired !== undefined && Object.hasOwn(retired, modelId);
}

/**
 * The agent's name, with the model's short label when `modelId` is one it
 * knows: its bundled list first, then `resolvedModels`, the runtime catalog
 * that is the only list some agents have (Codex) (#16783). An id neither
 * names stays the bare agent name.
 */
export function getAgentDisplayTitle(
  agentId: string,
  modelId?: string,
  resolvedModels?: ReadonlyArray<Pick<AgentModelConfig, "id" | "name"> & { shortLabel?: string }>
): string {
  const config = getEffectiveAgentConfig(agentId);
  const baseName = config?.name ?? agentId;
  if (!modelId) return baseName;
  const model =
    config?.models?.find((m) => m.id === modelId) ?? resolvedModels?.find((m) => m.id === modelId);
  const label = model ? model.shortLabel?.trim() || model.name.trim() : "";
  return label ? `${baseName} (${label})` : baseName;
}

export function getAgentPreset(agentId: string, presetId?: string): AgentPreset | undefined {
  const config = getEffectiveAgentConfig(agentId);
  if (!config?.presets?.length) return undefined;
  if (!presetId) {
    const defaultId = config.defaultPresetId;
    if (defaultId) return config.presets.find((f) => f.id === defaultId);
    return config.presets[0];
  }
  return config.presets.find((f) => f.id === presetId);
}

export function setAgentPresets(agentId: string, presets: AgentPreset[]): void {
  if (!isBuiltInAgentId(agentId)) return;
  const config = AGENT_REGISTRY[agentId];
  if (config) {
    (config as { presets?: AgentPreset[] }).presets = presets;
  }
}
