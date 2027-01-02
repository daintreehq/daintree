import type { AgentPresetSource } from "../../utils/agentPresets.js";
import type {
  ConversationStore,
  SettingsRecipeRef,
  PanelKind,
  PanelLocation,
  PanelRestoreRecovery,
  PanelTitleMode,
  TerminalAgentObservation,
  TerminalRestoreProvenance,
  TerminalSpawnSource,
  ScheduledRunRef,
} from "../panel.js";
import type { AgentId } from "../agent.js";
import type { AgentState, ApprovalKind, WaitingReason } from "../agent.js";
import type { ActionContext } from "../actions.js";
import type { UpdateInstalledObservation } from "./agent.js";

/** Terminal spawn options */
export interface TerminalSpawnOptions {
  /** Optional custom ID for the terminal */
  id?: string;
  /** Terminal category (only "terminal" makes sense for PTY spawns) */
  kind?: PanelKind;
  /**
   * Launch hint — the agent this terminal is being launched to run. Used
   * only to key agent-specific settings (model, preset, flags, session
   * resume) and to derive the command to auto-inject. NOT an identity.
   * Absent for plain-shell launches. See
   * `docs/architecture/terminal-identity.md`.
   */
  launchAgentId?: AgentId;
  /**
   * The plugin kind a PTY-backed plugin panel was opened as (#13213), which
   * `kind` no longer names once it collapses to `"terminal"`. Main reads only
   * its presence, to report the terminal as a plugin's to lifecycle observers
   * (#13814).
   */
  pluginPanelKindId?: string;
  /** Project ID to associate with the terminal (captured at action time to avoid race conditions) */
  projectId?: string;
  /** Working directory for the terminal */
  cwd?: string;
  /** Shell executable to use (defaults to user's shell) */
  shell?: string;
  /** Environment variables to set */
  env?: Record<string, string>;
  /** Initial number of columns */
  cols: number;
  /** Initial number of rows */
  rows: number;
  /** Display title for the terminal */
  title?: string;
  /** How the title is owned. Absent defaults to "default". */
  titleMode?: PanelTitleMode;
  /** Command to execute after shell starts (e.g., 'claude' for AI agents) */
  command?: string;
  /** Whether to restore previous session content (default: true). Set to false on restart. */
  restore?: boolean;
  /** Opaque ID shared by PTY spawns from one bounded, user-confirmed recipe operation. */
  spawnBatchId?: string;
  /** Total PTY spawns declared by that recipe operation, potentially across worktrees. */
  spawnBatchSize?: number;
  /** Whether to kill the PTY when the frontend disconnects (no terminal registry entry) */
  isEphemeral?: boolean;
  /** Process-level flags captured at launch time */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time */
  agentModelId?: string;
  /**
   * The scheduled run this terminal was launched for (#15977). Kept on the
   * terminal record so a session captured when its agent ends names the run.
   */
  scheduledRun?: ScheduledRunRef;
  /**
   * Session id already known at launch (#11782) — minted by Daintree and passed
   * to the CLI via `resume.assignSessionIdArgs`, or the id this launch resumes.
   * Recorded on the terminal record at spawn so a force quit, crash or SIGKILL
   * can't lose it.
   */
  agentSessionId?: string;
  /**
   * Refuse the spawn rather than start a fresh conversation under the id when
   * the Claude conversation `command` resumes was never written (#12371): the
   * caller needs that exact conversation or nothing (#16019).
   */
  exactResume?: boolean;
  /**
   * The config folder holding the conversation `agentSessionId` names, when the
   * launch's own env points elsewhere (#17087). Main resumes it from there by
   * the transcript's path, and never starts a fresh one under its id.
   */
  conversationStore?: ConversationStore;
  /** Worktree the terminal is spawned in; persisted in agent session history */
  worktreeId?: string;
  /** Preset ID the agent is being launched with (needed for fallback chain lookup on exit). */
  agentPresetId?: string;
  /** The account the launch runs on (#16040), kept so a session it captures names it (#18191). */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Preset brand color captured at launch time. */
  agentPresetColor?: string;
  /** Where an assistant launch's preset is defined (#18600), which its conversation is held to. */
  agentPresetSource?: AgentPresetSource;
  /** Original user-selected preset ID; unchanged across fallback hops. */
  originalAgentPresetId?: string;
  /** Fallback hops the pane has taken from its original preset (#17909: main reads the next one). */
  fallbackChainIndex?: number;
  /**
   * Handback code minted for this launch's initial prompt (#12488); the
   * instruction is already in `command`. Never persisted.
   */
  handbackCode?: string;
  /**
   * A recipe step's When done (#16172): main arms this launch with it, its
   * `handbackCode` as the outstanding request, when the launch is a fresh agent
   * terminal. Never persisted, so a restart doesn't re-arm.
   */
  whenDone?: "background" | "close";
  /**
   * The pane already has its first-prompt record, or this launch hands the
   * agent the prompt that becomes it (#15521). Absent, the first send written
   * to the run is offered as its record.
   */
  hasFirstPrompt?: boolean;
  /**
   * Launch-time `ActionContext` snapshot, captured synchronously in the
   * renderer when the user launched the agent. An agent pane's workspace
   * binding replays it (#12486) so tool dispatch targets the worktree/terminal
   * focused at launch even if focus later changes.
   */
  actionContext?: ActionContext;
  /**
   * Plugin instances whose agent tools this agent launch can't do without
   * (a plugin recipe's `requiresAgentTools`). The launch is refused with
   * `REQUIRED_PLUGIN_TOOLS_UNAVAILABLE` rather than started without them.
   */
  requiredPluginTools?: string[];
  /**
   * The plugin recipe step `env` came from, when it names that plugin's settings with
   * `${settings:…}` (#18546). Main resolves what the registered recipe declares
   * and refuses the launch when it can't; without this the text is literal.
   */
  settingsRecipe?: SettingsRecipeRef;
  /** Start this one launch even if required plugin tools are missing. Never persisted. */
  allowMissingPluginTools?: boolean;
}

/** Terminal state for app state persistence */
export interface TerminalState {
  /** Terminal ID */
  id: string;
  /** Terminal category */
  kind?: PanelKind;
  /**
   * Launch hint — the agent this terminal was launched to run. Persisted so
   * restart/crash-recovery can re-inject the right command. Not identity.
   * See `docs/architecture/terminal-identity.md`.
   */
  launchAgentId?: AgentId;
  /** Display title */
  title: string;
  /** How the title is owned. Absent defaults to "default". */
  titleMode?: PanelTitleMode;
  /** Current working directory (required for PTY panels, optional for non-PTY) */
  cwd?: string;
  /** Associated worktree ID */
  worktreeId?: string;
  /**
   * The worktree's stable `.git/worktrees/<name>` admin-dir handle persisted at
   * save time (#11388). Used at restore to remap a `worktreeId` whose path
   * changed via `git worktree move` back to the worktree's new id. Absent on
   * legacy snapshots.
   */
  worktreeGitDir?: string;
  /** Location in the UI - grid or dock */
  location?: PanelLocation;
  /** Restore target of a parked panel; written only with `location: "background"`. */
  backgroundRestoreLocation?: "grid" | "dock";
  /** See `BasePanelData.pendingDockWorktreeId`. */
  pendingDockWorktreeId?: string | null;
  /** Command to execute after shell starts (e.g., 'claude' for AI agents) */
  command?: string;
  isInputLocked?: boolean;
  /** Current URL for browser/dev-preview panes */
  browserUrl?: string;
  /** Navigation history for browser/dev-preview panes */
  browserHistory?: import("../browser.js").BrowserHistory;
  /** Zoom factor for browser/dev-preview panes */
  browserZoom?: number;
  /** Dev command override for dev-preview panels */
  devCommand?: string;
  /** Dev server status for dev-preview panels */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  /** Dev server URL for dev-preview panels */
  devServerUrl?: string;
  /** Dev server error for dev-preview panels */
  devServerError?: { type: string; message: string };
  /** Terminal ID associated with dev server for dev-preview panels */
  devServerTerminalId?: string;
  /** Whether the browser console drawer is open */
  browserConsoleOpen?: boolean;
  /** Whether the dev-preview console drawer is open */
  devPreviewConsoleOpen?: boolean;
  /** Behavior when terminal exits */
  exitBehavior?: import("../panel.js").PanelExitBehavior;
  /** Captured agent session ID from graceful shutdown */
  agentSessionId?: string;
  /** Process-level flags captured at launch time, persisted for session resume */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /** Surface that spawned this terminal, captured at creation (#12419). */
  spawnedBy?: TerminalSpawnSource;
  /** The scheduled run a `schedule`-spawned terminal belongs to (#15977). */
  scheduledRun?: ScheduledRunRef;
  /** Preset ID selected at launch time */
  agentPresetId?: string;
  /** Preset brand color captured at launch time */
  agentPresetColor?: string;
  /** Original user-selected preset ID; unchanged across fallback hops */
  originalPresetId?: string;
  /** Captured launch env replayed on restore so a session keeps its provider environment (#10922) */
  env?: Record<string, string>;
  /** The account the pane launched on (#16040); its folder is in `env` */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Whether this panel is currently running on a fallback preset */
  isUsingFallback?: boolean;
  /** How many fallback hops have been consumed */
  fallbackChainIndex?: number;
  /** Where the conversation began, when the pane runs elsewhere (#12434) */
  conversationCwd?: string;
  /** Where the conversation is stored, when the pane launches on another folder (#17087) */
  conversationStore?: ConversationStore;
  /** Held for recovery instead of launched (#12434). Untrusted until sanitized. */
  restoreRecovery?: PanelRestoreRecovery;
  /** How restore last rebuilt the pane (#14017). Untrusted until sanitized. */
  restoreProvenance?: TerminalRestoreProvenance;
  /** The last agent state the host reported for the pane (#14017). Untrusted until sanitized. */
  lastAgentObservation?: TerminalAgentObservation;
  /** What was observed when Main last stopped the pane's process (#17886). Untrusted until sanitized. */
  stopObservation?: TerminalAgentObservation;
  /** The plugin whose `agent.launch` created the pane (#14017). Untrusted until sanitized. */
  launchedByPluginId?: string;
  /** The launching plugin asked restore to hold the pane (#14017). Untrusted until sanitized. */
  holdOnRestart?: true;
  /** The exit the pane still showed when saved (#15941). Untrusted until sanitized. */
  exitCode?: number;
  /**
   * Extension ID of the plugin that registered this panel's kind, if applicable.
   * Preserved across save/restore so the placeholder can name the missing plugin
   * when its registration is gone.
   */
  pluginId?: string;
  /**
   * Timestamp (ms) of the last user-initiated focus on this panel. Used by
   * panel restore to promote the most-recently-active panel per worktree to
   * the priority restore tier.
   */
  lastActiveAt?: number;
}

/** Terminal data payload for IPC */
export interface TerminalDataPayload {
  id: string;
  data: string;
}

/** Terminal resize payload for IPC */
export interface TerminalResizePayload {
  id: string;
  cols: number;
  rows: number;
}

/** Terminal kill payload for IPC */
export interface TerminalKillPayload {
  id: string;
}

/** Terminal exit payload for IPC */
export interface TerminalExitPayload {
  id: string;
  exitCode: number;
}

/** Terminal error payload for IPC */
export interface TerminalErrorPayload {
  id: string;
  error: string;
}

/** Terminal info from backend for reconnection */
export interface BackendTerminalInfo {
  id: string;
  projectId?: string;
  kind?: PanelKind;
  /** Launch hint — agent this terminal was launched to run. See `docs/architecture/terminal-identity.md`. */
  launchAgentId?: AgentId;
  title?: string;
  titleMode?: PanelTitleMode;
  /** The agent's last observed title, which the host holds (#18369). */
  lastObservedTitle?: string;
  cwd: string;
  /**
   * The grid the surviving PTY is actually on, as of this response (#11718).
   *
   * Authoritative for restore: a renderer rebuilding a pane (cold boot, or a
   * project view recreated after eviction) constructs its xterm at 80×24 and
   * has no other way to learn where the live PTY sits. Absent when the record
   * has no pty handle left.
   */
  ptyCols?: number;
  ptyRows?: number;
  agentState?: AgentState;
  /** Why the agent is waiting; only meaningful while agentState is "waiting" */
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  spawnedAt: number;
  isTrashed?: boolean;
  trashExpiresAt?: number;
  /** Current activity tier: "active" (foreground) or "background" (project switched away) */
  activityTier?: "active" | "background";
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /** Captured agent session ID from graceful shutdown */
  agentSessionId?: string;
  /** Process-level flags captured at launch time */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time */
  agentModelId?: string;
  /** Preset ID selected at launch time */
  agentPresetId?: string;
  /** Preset brand color captured at launch time */
  agentPresetColor?: string;
  /** Original user-selected preset ID; unchanged across fallback hops */
  originalAgentPresetId?: string;
  /** The account the launch runs on (#16040). */
  agentAccountId?: string;
  /** The folder that account's launch env named, set only beside `agentAccountId` (#18598). */
  agentAccountDir?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /**
   * Sticky live-session flag. True once runtime detection fires in this
   * session, even if no agent is currently detected. Not persisted;
   * rehydrated here on reconnect.
   */
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905). Absent when not seen, or once that run ended.
   */
  updateInstalled?: UpdateInstalledObservation;
  /**
   * Live detected identity — the agent currently running in this terminal.
   * The single source of truth for chrome. Not persisted; rehydrated here on
   * reconnect. See `docs/architecture/terminal-identity.md`.
   */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, etc.). Cleared when the process exits. */
  detectedProcessId?: string;
}

/** Result from terminal reconnect operation */
export interface TerminalReconnectResult {
  exists: boolean;
  /**
   * Set when the terminal is alive but owned by another workspace (#11652).
   * `exists` is false either way — the caller gets no metadata — but restore
   * must not respawn under this id: it is still live, so reusing it would
   * re-place the owner's PTY in `PtyClient.terminalOwners` before the host
   * rejects the duplicate, stranding a terminal that belongs to someone else.
   */
  conflict?: boolean;
  id?: string;
  projectId?: string;
  kind?: PanelKind;
  /** In the host's trash, which leaves it off the project's terminal list. */
  isTrashed?: boolean;
  /** Launch hint — agent this terminal was launched to run. See `docs/architecture/terminal-identity.md`. */
  launchAgentId?: AgentId;
  title?: string;
  titleMode?: PanelTitleMode;
  /** See {@link BackendTerminalInfo.lastObservedTitle}. */
  lastObservedTitle?: string;
  cwd?: string;
  /** Live PTY grid — see {@link BackendTerminalInfo.ptyCols}. */
  ptyCols?: number;
  ptyRows?: number;
  agentState?: AgentState;
  /** Why the agent is waiting; only meaningful while agentState is "waiting" */
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  spawnedAt?: number;
  activityTier?: "active" | "background";
  hasPty?: boolean;
  agentSessionId?: string;
  agentLaunchFlags?: string[];
  agentModelId?: string;
  agentPresetId?: string;
  agentPresetColor?: string;
  originalAgentPresetId?: string;
  /** The account the launch runs on (#16040). */
  agentAccountId?: string;
  /** The folder that account's launch env named, set only beside `agentAccountId` (#18598). */
  agentAccountDir?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Sticky live-session flag. Rehydrated on reconnect. */
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905). Absent when not seen, or once that run ended.
   */
  updateInstalled?: UpdateInstalledObservation;
  /** Live detected identity; the single chrome source of truth. See `docs/architecture/terminal-identity.md`. */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, etc.). Cleared when the process exits. */
  detectedProcessId?: string;
}

/**
 * Where a terminal lives, answered by main from the pty-host record (#13120).
 *
 * `found` means a running PTY attributed to a workspace, trashed or not — never
 * the owner map alone, which outlives the process. A failed host query folds
 * into `found: false`, so a miss means "nothing live was observed", not proof
 * the terminal is gone. `viewResident` is whether any window still holds a live
 * view of `projectId`; an evicted view keeps its PTYs running without one.
 */
export type TerminalLocation =
  | { found: false }
  | { found: true; projectId: string; viewResident: boolean };

/**
 * Terminal information payload for diagnostic display.
 * Consumed exclusively by `TerminalInfoDialog.tsx`.
 */
export interface TerminalInfoPayload {
  id: string;
  projectId?: string;
  worktreeId?: string;
  kind?: PanelKind;
  /** Launch hint — agent this terminal was launched to run. Not identity. */
  launchAgentId?: AgentId;
  title?: string;
  titleMode?: PanelTitleMode;
  cwd: string;
  shell?: string;
  /** Command submitted immediately after shell spawn, if any. */
  command?: string;
  agentState?: AgentState;
  spawnedAt: number;
  lastInputTime: number;
  lastOutputTime: number;
  lastStateChange?: number;
  activityTier: "focused" | "visible" | "background";
  semanticBufferLines: number;
  restartCount: number;
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /** Captured agent session ID from graceful shutdown */
  agentSessionId?: string;
  /**
   * The Claude Code config folder the launch env names (#16269), `~/.claude`
   * when it names none. Absent when it names one that can't be resolved.
   */
  claudeConfigDir?: string;
  /** Live detected identity — the agent currently running. Source of truth for chrome. */
  detectedAgentId?: AgentId;
  /**
   * The program reading the PTY has bracketed paste on, as the host's mirror
   * last parsed it. False when nothing reads the output.
   */
  bracketedPasteMode?: boolean;
  /** Whether semantic analysis is enabled for this terminal */
  analysisEnabled?: boolean;
  /** Resize strategy: "default" (immediate) or "settled" (batched for TUI agents) */
  resizeStrategy?: "default" | "settled";
  /** PTY process PID */
  ptyPid?: number;
  /** PTY column count */
  ptyCols?: number;
  /** PTY row count */
  ptyRows?: number;
  /** Current foreground process name */
  ptyForegroundProcess?: string;
  /** TTY device path (e.g., /dev/ttys004) */
  ptyTty?: string;
  /** Resolved argv passed to pty.spawn() at launch time */
  spawnArgs?: string[];
  /** Process-level flags captured at launch time (agent terminals only) */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time (agent terminals only) */
  agentModelId?: string;
  /** Preset ID selected at launch time */
  agentPresetId?: string;
  /** Preset brand color captured at launch time */
  agentPresetColor?: string;
  /** Original user-selected preset ID; unchanged across fallback hops */
  originalAgentPresetId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Exit code when terminal has exited */
  exitCode?: number;
  /**
   * Sticky live-session flag. True once runtime detection fires in this
   * session, even if no agent is currently detected.
   */
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  /**
   * When the pane last showed an agent's usage-limit banner, held until its
   * agent works again or a new session starts (#16136). An observation of
   * printed text, kept far longer than the header chip's window.
   */
  usageLimitObservedAt?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905). Absent when not seen, or once that run ended.
   */
  updateInstalled?: UpdateInstalledObservation;
}

import type { TerminalActivityPayload } from "../terminal.js";

/** Payload for terminal activity events */
export { TerminalActivityPayload };

/**
 * Snippet match returned by the semantic-buffer search.
 * `line` is ANSI-stripped; `matchStart`/`matchEnd` index into `line`.
 */
export interface SemanticSearchMatch {
  terminalId: string;
  line: string;
  matchStart: number;
  matchEnd: number;
}

/**
 * Answer to a semantic-buffer search. `complete` is false when at least one
 * pty-host shard's output went unsearched (it failed, timed out, or was
 * restarting), so an empty `matches` is not evidence that nothing matched.
 */
export interface SemanticSearchResult {
  matches: SemanticSearchMatch[];
  complete: boolean;
}

/** Most terminal ids one scoped semantic-buffer search accepts. */
export const SEMANTIC_SEARCH_TERMINAL_IDS_MAX = 256;
