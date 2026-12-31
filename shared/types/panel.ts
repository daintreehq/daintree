import type {
  AgentState,
  AgentStateChangeTrigger,
  AgentId,
  ApprovalKind,
  WaitingReason,
} from "./agent.js";
import type { TerminalCheckResult } from "./checkResult.js";
import type { TerminalHandback } from "./handback.js";
import type { BrowserHistory } from "./browser.js";
import type { GitStatus, GitDiffSide, DiffChangeSetEntry } from "./git.js";
import type { ScheduledRunRef } from "./scheduledRunRef.js";
import type { UpdateInstalledObservation } from "./ipc/agent.js";
import type { TerminalAgentObservation, TerminalRestoreProvenance } from "./restoreProvenance.js";
import {
  BUILT_IN_PANEL_KINDS,
  panelKindIsDockable,
  type BuiltInPanelKind,
} from "../config/panelKindRegistry.js";

export type { BuiltInPanelKind };

/**
 * Panel kind: distinguishes between terminals, browser panels, and
 * extension-provided panel types. Agent-ness is a dynamic state of a terminal,
 * NOT a distinct panel kind — see `docs/architecture/terminal-identity.md`.
 *
 * Built-in kinds are listed in `BUILT_IN_PANEL_KINDS`.
 * Extensions can register additional kinds as strings.
 *
 * A plugin-contributed kind is `{manifestId}.{kindId}` for a globally installed
 * plugin and `project:{projectId}/{manifestId}/{kindId}` for a project-local
 * one. Layouts never persist the project-qualified form (#12280): they store
 * the portable `{manifestId}.{kindId}` plus a `kindRef` and re-qualify on
 * restore (`shared/utils/panelKindPersistence.ts`), so a re-clone at a
 * different path does not orphan saved panels.
 */
export type PanelKind = BuiltInPanelKind | (string & {});

/**
 * Location of a panel instance in the UI.
 *
 * `"dialog"` is the ephemeral presentation: the panel renders inside a modal
 * via `PanelDialogHost` instead of the grid or dock. Dialog panels are never
 * persisted, never counted toward the panel limit, and never restored on
 * restart — see `excludeFromPersistence`, which they always carry.
 */
export type PanelLocation = "grid" | "dock" | "overlay" | "trash" | "background" | "dialog";

/** Tab group location (subset of PanelLocation, excludes trash) */
export type TabGroupLocation = "grid" | "dock";

/**
 * Maps every `PanelLocation` to whether a panel at that location is a member of
 * the user-visible panel grid. `undefined` (legacy persisted panels written
 * before the `location` field existed) is treated as grid.
 *
 * The `satisfies Record<PanelLocation, boolean>` annotation makes any future
 * widening of `PanelLocation` a compile error here — forcing a placement
 * decision for the new value instead of silently defaulting it into the grid
 * (the root cause of issue #9699, where `"overlay"` leaked into grid filters).
 */
const GRID_MEMBER_BY_LOCATION = {
  grid: true,
  dock: false,
  overlay: false,
  trash: false,
  background: false,
  dialog: false,
} satisfies Record<PanelLocation, boolean>;

/**
 * Whether a panel at this location is a member of the user-visible panel grid.
 *
 * True only for `"grid"` and `undefined` (legacy panels). `"dock"`, `"overlay"`
 * (Daintree Assistant), `"trash"`, `"background"`, and `"dialog"` (modal
 * presentation) are NOT grid members and must be excluded from grid fleet
 * membership, counts, badges, and focus.
 */
export function isGridPanelLocation(location: PanelLocation | undefined): boolean {
  return location === undefined || GRID_MEMBER_BY_LOCATION[location];
}

/**
 * Tab group - a collection of panels displayed as tabs
 *
 * INVARIANT: All panels in a group must have the same worktreeId as the group.
 * Cross-worktree groups are not permitted.
 */
export interface TabGroup {
  /** Unique identifier for this tab group */
  id: string;
  /** Location of the tab group in the UI */
  location: TabGroupLocation;
  /** Worktree this tab group is associated with (undefined for global) */
  worktreeId?: string;
  /** ID of the currently active/visible panel in this group */
  activeTabId: string;
  /** Ordered list of panel IDs in this group (sorted by orderInGroup) */
  panelIds: string[];
}

/** Dock display mode - always expanded (kept as literal type for compatibility) */
export type DockMode = "expanded";

/**
 * Centralized dock render state - computed once and consumed by all dock components.
 * Prevents desync between components computing derived visibility independently.
 */
export interface DockRenderState {
  /** The effective dock mode (always "expanded") */
  effectiveMode: DockMode;
  /** Whether the dock content should render in the layout (takes up space) - true after hydration */
  shouldShowInLayout: boolean;
  /** Density for ContentDock components (always "normal") */
  density: "normal";
  /** Whether hydration is complete */
  isHydrated: boolean;
}

/** Type guard to check if a panel kind is a built-in kind */
export function isBuiltInPanelKind(kind: PanelKind): kind is BuiltInPanelKind {
  return (BUILT_IN_PANEL_KINDS as readonly string[]).includes(kind);
}

/**
 * Renderer refresh rate tiers for terminal UI updates.
 *
 * Maps to backend PtyHostActivityTier:
 * - BURST/FOCUSED/VISIBLE → backend "active" (full visual streaming, 50ms polling)
 * - BACKGROUND → backend "background" (visual streaming suppressed, 500ms polling)
 *                Analysis buffer writes continue for agent state detection
 */
export enum TerminalRefreshTier {
  BURST = 16, // 60fps - only during active typing
  FOCUSED = 100, // 10fps - focused but idle
  VISIBLE = 200, // 5fps
  BACKGROUND = 1000, // 1fps
}

/** Flow-control states emitted by the PTY host. `data-loss` is a transient
 *  pulse fired when the IPC fallback queue discards bytes — it is not a
 *  durable state, must not be persisted as `flowStatus`, and is consumed
 *  by the renderer to inject a discontinuity marker into the xterm buffer.
 *
 *  `suspended` and `paused-user` are FUTURE_SAB skeleton statuses: `suspended`
 *  is only produced by the SharedArrayBuffer transport path, which is
 *  disabled in production (SharedArrayBuffer is not supported in Electron
 *  UtilityProcess — see PR #7724 / issue #7653); `paused-user` has no producer
 *  anywhere. They are kept in the type union so the renderer-side
 *  Suspended pill, the a11y formatter, and the future-sab wake guard
 *  remain type-safe forward-looking code, but they are excluded from
 *  `PersistableFlowStatus` so the buffer/store paths never persist them
 *  as durable state. See issue #9900. */
export type TerminalFlowStatus =
  | "running"
  | "paused-backpressure"
  | "paused-resource-governor"
  // FUTURE_SAB: see note above — no production producer.
  | "paused-user"
  // FUTURE_SAB: see note above — only emitted by the disabled SAB path.
  | "suspended"
  | "data-loss";

/** Future-state SharedArrayBuffer flow statuses. Defined as a named carve-out
 *  so the `Exclude<…, FutureSABFlowStatus>` pattern below is readable and
 *  matches the existing `data-loss` exclusion (#7590). The renderer side
 *  of these statuses is preserved as a forward-looking skeleton — see
 *  `TerminalHeaderContent.tsx` (Suspended pill) and the a11y formatter in
 *  `useAccessibilityAnnouncements.ts` (case "suspended"). The narrowing
 *  in `PersistableFlowStatus` is the load-bearing change: a worker-thread
 *  migration that revives the SAB transport will update the type to add
 *  the new statuses back, restore the `lifecycle.ts` wake branch, and
 *  remove the FUTURE_SAB: markers at every site. */
export type FutureSABFlowStatus = "suspended" | "paused-user";

/** Subset of `TerminalFlowStatus` that is safe to persist as the durable
 *  flow state of a terminal. Two carve-outs:
 *  - `data-loss` is excluded because it is a pulse, not a state (#7590).
 *  - The `FutureSABFlowStatus` set (`suspended` | `paused-user`) is excluded
 *    because the renderer is being rationalized to mark these as forward-looking
 *    code (#9900). Persisting either would freeze the runtime status on a
 *    state that has no production producer. */
export type PersistableFlowStatus = Exclude<TerminalFlowStatus, "data-loss" | FutureSABFlowStatus>;

/** Runtime lifecycle status for terminals (visibility + flow + exit/error).
 *  Derived from a `PersistableFlowStatus`, so `data-loss` and the
 *  `FutureSABFlowStatus` set never appear here. */
export type TerminalRuntimeStatus = PersistableFlowStatus | "background" | "exited" | "error";

/**
 * Origin that spawned a terminal.
 *
 * `assistant` and `mcp` both arrive over the MCP bridge and are split apart by
 * the session's authenticated origin, not by anything the caller sends (#11808).
 * `assistant` is Daintree's own surface — the assistant panel — starting work
 * the user did not ask for directly; `mcp` is an arbitrary external client.
 * Collapsing them left a terminal the user never started looking identical to
 * one they did.
 *
 * `schedule` is Daintree's scheduler launching a scheduled run (#15977). It
 * always travels with a `ScheduledRunRef` and is never caller-settable:
 * action arguments validate against the narrower caller list, so an MCP or
 * plugin caller can't claim it.
 */
export const TERMINAL_SPAWN_SOURCES = [
  "quickrun",
  "recipe",
  "agent",
  "palette",
  "mcp",
  "assistant",
  "schedule",
] as const;

export type TerminalSpawnSource = (typeof TERMINAL_SPAWN_SOURCES)[number];

export type { ScheduledRunRef };

/** Focus policy for newly-created panels — orthogonal to provenance. */
export type AddPanelFocusPolicy = "auto" | "preserve" | "take";

/**
 * Live process identity detected inside a PTY. This is transient runtime state,
 * not a launch hint and not persisted.
 */
export interface TerminalRuntimeIdentity {
  kind: "agent" | "process";
  /** Stable runtime identity id: agent id for agents, process icon id for processes. */
  id: string;
  /** Icon registry id used by terminal chrome. */
  iconId: string;
  /** Present only when the live process is an agent. */
  agentId?: AgentId;
  /** Present when the detector emitted a process icon id. */
  processId?: string;
}

/**
 * How a panel's title is currently owned — an ownership ladder where higher
 * rungs can never be overwritten by lower ones.
 *
 * - `"default"` — title is derived from live runtime identity and is free to
 *   flip as detection promotes/demotes. The agent's observed task title
 *   (`lastObservedTitle`) composes into the displayed title.
 * - `"custom"` — the title was explicitly named by automation (a preset, a
 *   launch `name`, or an MCP/assistant `terminal.rename`); frozen against
 *   detection rewrites, but task composition still applies and a later
 *   automation rename may replace it.
 * - `"user"` — a human renamed this panel; the title is fully frozen: no
 *   detection rewrite, no task composition, and automation renames bounce.
 *   Only a human rename (or an empty rename, which resets to `"default"`)
 *   changes it.
 *
 * Absent defaults to `"default"` for hydration compatibility.
 */
export const PANEL_TITLE_MODES = ["default", "custom", "user"] as const;

export type PanelTitleMode = (typeof PANEL_TITLE_MODES)[number];

export function isPanelTitleMode(value: unknown): value is PanelTitleMode {
  return PANEL_TITLE_MODES.includes(value as PanelTitleMode);
}

/** Structured error state for terminal restart failures */
export interface TerminalRestartError {
  /** Human-readable error message */
  message: string;
  /** Error code (e.g., ENOENT, EPERM, EACCES) */
  code?: string;
  /** Timestamp when error occurred (milliseconds since epoch) */
  timestamp: number;
  /** Whether this error can be fixed by user action (e.g., changing CWD) */
  recoverable: boolean;
  /** Additional context for debugging */
  context?: {
    /** The CWD that failed */
    failedCwd?: string;
    /** The command that failed */
    command?: string;
    /** Any additional metadata */
    [key: string]: unknown;
  };
}

/** Structured error state for terminal reconnection failures during project switch */
export interface TerminalReconnectError {
  /** Human-readable error message */
  message: string;
  /** Error type: timeout, not_found, or other */
  type: "timeout" | "not_found" | "error";
  /** Timestamp when error occurred (milliseconds since epoch) */
  timestamp: number;
  /** Additional context for debugging */
  context?: {
    /** The terminal ID that failed to reconnect */
    terminalId?: string;
    /** Timeout duration in ms (for timeout errors) */
    timeoutMs?: number;
    /** Any additional metadata */
    [key: string]: unknown;
  };
}

/** Structured error state for scrollback restore failures (issue #8535) */
export interface TerminalScrollbackRestoreError {
  /** Human-readable error message */
  message: string;
  /** Error classification: write timeout, parse error from xterm, or other */
  type: "timeout" | "parse" | "error";
  /** Timestamp when error occurred (milliseconds since epoch) */
  timestamp: number;
}

/** Exit behavior for panels/terminals after process exits */
export type PanelExitBehavior = "keep" | "trash" | "remove" | "restart";

interface BasePanelData {
  /** Unique identifier for this panel */
  id: string;
  /** Panel category */
  kind: PanelKind;
  /** Display title for the panel tab */
  title: string;
  /** How the title is owned. Absent = "default". */
  titleMode?: PanelTitleMode;
  /** The emoji the person gave this panel as a persona (#16213); absent when none. Display only. */
  displayEmoji?: string;
  /** Location in the UI - grid (main view) or dock (minimized) */
  location: PanelLocation;
  /**
   * Where a parked (`location: "background"`) panel returns when restored.
   * Read only while backgrounded; carried on the panel so the saved layout can
   * record it and a reloaded view can rebuild the restore entry.
   */
  backgroundRestoreLocation?: "grid" | "dock";
  /**
   * Set while a plugin panel the user docked sits in the grid only because its
   * kind wasn't registered when it was restored (#13907). The value is the
   * worktree it was docked with: `null` for none (a `scope: "project"` panel).
   * `undefined` means no dock restore is pending.
   */
  pendingDockWorktreeId?: string | null;
  /** ID of the worktree this panel is associated with */
  worktreeId?: string;
  /** Whether the panel pane is currently visible in the viewport */
  isVisible?: boolean;
  /** Opaque state bag for extension panels — survives the save/restore round-trip */
  extensionState?: Record<string, unknown>;
  /**
   * Which version of the owning plugin's state schema {@link extensionState}
   * holds (#12280). Host-owned: stamped from the kind's registered
   * `stateVersion` at the write gate, carried forward untouched when the plugin
   * is not there to re-stamp it. Never read from the plugin's own patch.
   */
  extensionStateVersion?: number;
  /**
   * Extension ID of the plugin that registered this panel's kind, if applicable.
   * Preserved across save/restore so the placeholder can name the missing plugin
   * when its registration is gone.
   */
  pluginId?: string;
  /**
   * The plugin kind a PTY-backed plugin panel was opened as (#13213). Such a
   * panel is created as a `terminal`, so `kind` no longer names its plugin;
   * this does, for the lifecycle feed and the menus that find the kind's
   * plugin. Runtime-only: not persisted, so a restored panel is a terminal.
   */
  pluginPanelKindId?: string;
  /** Persisted creation timestamp (milliseconds since epoch). */
  createdAt?: number;
  /**
   * When true, this panel is excluded from persisted layout snapshots and from
   * user-visible terminal surfaces (counts, switchers, bulk actions). Such
   * panels are never rehydrated on app restart (e.g. Daintree assistant dock
   * terminals, `location: "dialog"` panels). Independent of `removeOnExit`.
   *
   * Lives on the base shape, not `PtyPanelData`: non-PTY panels (the file
   * viewer presented as a dialog) rely on it too, and a PTY-narrowed read
   * would silently ignore the flag for them.
   */
  excludeFromPersistence?: boolean;
  /**
   * Timestamp (ms) of the last user-initiated focus on this panel. Used by
   * panel restore to promote the most-recently-active panel per worktree to
   * the priority restore tier.
   */
  lastActiveAt?: number;
  // Note: Tab membership is now stored in TabGroup objects, not on panels
}

/**
 * A cross-worktree move that left this panel's live agent running somewhere
 * else (#11853).
 *
 * Relabelling a panel does not relocate its process: the agent keeps working —
 * and committing — in the directory it launched from. The notice is what offers
 * the user the one-sentence fix, and it carries the destination *id* rather than
 * a path so delivery resolves the path fresh (a worktree can be physically moved
 * between the drop and the click).
 *
 * Deliberately transient. It is a prompt to act on now, not durable consent:
 * `sessionLostOnRestore` is the same shape and the same reasoning — it lives in
 * `panelsById` so it survives the unmount a worktree switch causes, and it is
 * never serialized, so it does not come back after a quit.
 */
export interface AgentResumeOffer {
  agentId: string;
  sessionId?: string;
  /**
   * The run ended because its CLI couldn't find the conversation it was asked
   * to reopen (#18552), so the pane offers a new one, never that id again.
   */
  refused?: true;
  /** The user has taken a `refused` offer, and its agent hasn't been seen up yet. */
  starting?: true;
}

/**
 * The launch a pane ran before a preset or account switch that kept its
 * conversation, which "Back" puts back to reopen the conversation where it was.
 */
export type PresetSwitchPriorLaunch = Pick<
  PtyPanelData,
  | "agentPresetId"
  | "agentPresetColor"
  | "originalPresetId"
  | "isUsingFallback"
  | "fallbackChainIndex"
  | "command"
  | "agentLaunchFlags"
  | "callerLaunchFlags"
  | "agentModelId"
  | "env"
  | "settingsRecipe"
  | "agentAccountId"
  | "agentLauncherPresetId"
  | "conversationCwd"
  | "conversationStore"
> & { cwd: string };

/** The launch fields of `panel` a preset switch replaces, in the shape "Back" restores. */
export function presetSwitchLaunchOf(panel: PtyPanelData): PresetSwitchPriorLaunch {
  return {
    agentPresetId: panel.agentPresetId,
    agentPresetColor: panel.agentPresetColor,
    originalPresetId: panel.originalPresetId,
    isUsingFallback: panel.isUsingFallback,
    fallbackChainIndex: panel.fallbackChainIndex,
    command: panel.command,
    agentLaunchFlags: panel.agentLaunchFlags,
    callerLaunchFlags: panel.callerLaunchFlags,
    agentModelId: panel.agentModelId,
    env: panel.env,
    settingsRecipe: panel.settingsRecipe,
    agentAccountId: panel.agentAccountId,
    agentLauncherPresetId: panel.agentLauncherPresetId,
    conversationCwd: panel.conversationCwd,
    conversationStore: panel.conversationStore,
    cwd: panel.cwd,
  };
}

/**
 * The agent config folder that holds a conversation's transcript, kept once the
 * pane launches on another one (#17087). An account switch moves the pane to
 * another folder, but the CLI goes on writing the conversation where it began,
 * so a relaunch reopens it from there by the transcript's path. Belongs to one
 * conversation: it says nothing about any other session id.
 */
export interface ConversationStore {
  sessionId: string;
  /** The config folder (`CLAUDE_CONFIG_DIR`) the conversation was written under. */
  configDir: string;
}

/**
 * The plugin recipe step a pane's launch env came from, when that env names the
 * plugin's settings (#18546). It grants nothing by itself: main resolves only
 * what a step of the registered recipe still declares under exactly these names.
 */
export interface SettingsRecipeRef {
  /** The recipe's qualified id, as the plugin recipe registry lists it. */
  recipeId: string;
  /** Every variable the step's `env` declares, literals included. */
  envNames: string[];
}

/**
 * What a conversation-keeping switch moved the pane onto: another preset
 * (#16045), or another account with the preset kept (#16135). A `null`
 * account is the CLI's default login.
 */
export type ConversationSwitchTarget =
  | { kind: "preset"; presetId: string }
  | { kind: "account"; accountId: string | null };

/**
 * A preset or account switch that asked the CLI to reopen the pane's
 * conversation (#16045, #16135), held while the run it launched lives so the
 * CLI's own refusal can be told apart from any other end. Transient like
 * `agentResumeOffer`.
 */
export interface PresetSwitchResume {
  agentId: string;
  sessionId: string;
  target: ConversationSwitchTarget;
  prior: PresetSwitchPriorLaunch;
  /** The run printed its CLI's refusal; the pane offers a way out either side. */
  refused?: true;
}

export interface PanelWorktreeMoveNotice {
  /** Worktree the panel was filed under by the move that raised this notice. */
  destinationWorktreeId: string;
  /**
   * Set when a "Tell the agent" click could not put the instruction into the
   * terminal (#11867). The bar stays up and says so rather than disappearing
   * on a delivery that never happened.
   */
  deliveryFailed?: boolean;
}

/**
 * Why a restored pane's prior agent session could not be resumed (#12182).
 *
 * Distinguished because the banner's copy and its "Find session" affordance
 * both depend on which one fired — "a sibling pane already has it" is a
 * fundamentally different message (and a different recovery) than "there was
 * never anything to resume".
 */
export type SessionLostReason =
  /** Had the exact session id and permission to use it, but no resume command could be built. */
  | "no-resume-command"
  /** A sibling pane already holds the exact conversation this pane carried. */
  | "sibling-owns-session-id"
  /** A sibling pane already claimed this agent+folder's resume-latest slot. */
  | "sibling-owns-resume-latest-slot"
  /** No session id was ever captured and no resume-latest fallback exists for this agent. */
  | "no-resume-path";

/**
 * Why restore held a pane instead of launching it (#12434). The first two are
 * the resume election's losers ({@link SessionLostReason}); the next two only
 * occur for an agent that can resume across directories, the next two for
 * any agent, by the user's own setting or by the plugin that launched it, and
 * the last for any agent whose run an unclean end of the app cut short.
 */
export type RestoreRecoveryReason =
  | "sibling-owns-session-id"
  | "sibling-owns-resume-latest-slot"
  /** Filed under another worktree than it began in, with no conversation it could name. */
  | "session-unresolved"
  /** Filed under a worktree this project no longer has. */
  | "destination-unavailable"
  /** The "Resume agents after restart" setting held it (#13509), not anything restore saw. */
  | "resume-deferred"
  /** The plugin that launched the pane asked for it to be held (#14017). */
  | "held-by-plugin"
  /**
   * Held by a hold no plugin set (#18178): its launch asked for one, or the
   * Assistant session that launched it did later.
   */
  | "held-on-restart"
  /** The app was killed with this pane's agent running (#14382); see {@link PanelRestoreRecovery.hostEnd}. */
  | "host-ended-uncleanly";

/**
 * What the app recorded about the unclean end that cut a pane's run short
 * (#14382): the watchdog's own kill flag, or a session that ended without
 * shutting down and with no other cause recorded. Observations from the crash
 * record, never a guess at why.
 */
export interface PanelHostEnd {
  /** The crash record's own token; "unknown" is a marker left with no other sign. */
  cause: "watchdog-deadlock" | "external-kill" | "unknown";
  /** When the app died, as the crash record dates it (epoch ms). */
  at: number;
  /** Heartbeats the watchdog missed before it killed the app. */
  missedBeats?: number;
}

export type {
  TerminalAgentObservation,
  TerminalRestoreDisposition,
  TerminalRestoreProvenance,
} from "./restoreProvenance.js";

/**
 * A terminal's Scratchpad (#12835): throwaway Markdown notes that belong to the
 * pane itself. Absent means the column is not shown. It rides the panel record,
 * so a worktree move, restart or trash-and-restore keeps it, and permanently
 * removing the terminal discards it with the record. Persisted.
 */
export interface TerminalScratchpad {
  /** Markdown source, kept exactly as typed. */
  content: string;
  /** Hidden behind the header's expand control. Only a scratchpad with content collapses. */
  collapsed: boolean;
  /** Column width in px; absent means the default. */
  width?: number;
}

/** How a {@link TerminalFirstPrompt} reached the run. */
export type TerminalFirstPromptVia = "launch" | "send";

/**
 * The first prompt Daintree itself delivered to a run (#14592): the launch
 * argument, or for a run launched with none, the first send through Daintree.
 * Stored as the caller wrote it, before any handback instruction was appended,
 * and never read back out of the command line, the scrollback or an agent's
 * session files. Later prompts never replace it. It rides the panel record, so
 * restarting, resuming or moving the pane keeps it and permanently removing
 * the terminal discards it. Persisted, and never sent off the machine: not
 * logged, not in diagnostics, not returned by any MCP tool.
 */
export interface TerminalFirstPrompt {
  /** The prompt text, cut at `FIRST_PROMPT_MAX_CHARS`. */
  text: string;
  via: TerminalFirstPromptVia;
  /** Epoch ms of the delivery. */
  at: number;
  /** The text was cut at the cap. */
  truncated?: true;
}

export interface PanelRestoreRecovery {
  reason: RestoreRecoveryReason;
  /**
   * The exact conversation restore had in hand but could not launch, because
   * only the destination was in doubt. A candidate, not a claim: it is checked
   * against sibling panes again before it is resumed.
   */
  sessionId?: string;
  /**
   * No directory has been chosen to run in yet. Cleared by moving the pane onto
   * a worktree or by keeping the original folder — never by a guess.
   */
  awaitingDestination?: true;
  /** Present for a "host-ended-uncleanly" hold: what the crash record observed. */
  hostEnd?: PanelHostEnd;
}

export interface PtyPanelData extends BasePanelData {
  kind: "terminal";
  /**
   * Durable launch affinity — the agent this terminal was launched to run, if any.
   *
   * It is the "which agent's command did we inject at spawn time" record, kept so:
   *   - Restart can re-inject the same command.
   *   - Session resume can look up the agent's resume flags.
   *   - Persisted settings (model, preset, launch flags) have a key.
   *   - Chrome/activity can stay agent-branded across renderer restore before
   *     transient runtime detection rehydrates.
   *
   * Live detection wins when present. A strong exit signal (`agentState:
   * "exited"`, terminal exit/error, or exitCode) demotes back to shell chrome.
   * Absent for plain-shell launches.
   */
  launchAgentId?: AgentId;
  /** Current working directory of the terminal */
  cwd: string;
  /** Process ID of the underlying PTY process */
  pid?: number;
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /** Last meaningful OSC title observed from the running agent — survives the trash window for display. */
  lastObservedTitle?: string;
  /** Number of columns in the terminal */
  cols: number;
  /** Number of rows in the terminal */
  rows: number;
  /** Current agent lifecycle state (only meaningful while an agent is detected) */
  agentState?: AgentState;
  /** Timestamp when agentState last changed (milliseconds since epoch) */
  lastStateChange?: number;
  /** What triggered the most recent state change */
  stateChangeTrigger?: AgentStateChangeTrigger;
  /** Confidence in the most recent state detection (0.0-1.0) */
  stateChangeConfidence?: number;
  /** Why the agent is waiting (only meaningful while agentState is "waiting") */
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  /** Error code or message from agent state transitions (e.g., "ECONNRESET", "EPIPE") */
  error?: string;
  /** Extracted session cost in dollars from the last completed agent run */
  sessionCost?: number;
  /** Extracted session token count from the last completed agent run */
  sessionTokens?: number;
  /** AI-generated activity headline (e.g., "Installing dependencies") */
  activityHeadline?: string;
  /** Semantic activity status (working, waiting, success, failure) */
  activityStatus?: "working" | "waiting" | "success" | "failure";
  /** Terminal task type (interactive, background, idle) */
  activityType?: "interactive" | "background" | "idle";
  /** Last detected command for this terminal (e.g., 'npm run dev') */
  lastCommand?: string;
  /** Command to execute after shell starts (e.g., 'claude --model sonnet-4' for AI agents) */
  command?: string;
  /**
   * Caller-resolved launch environment (preset/recipe/caller layers) captured at
   * spawn time. Persisted so a restored session replays the same provider env it
   * launched with instead of re-deriving from a preset that may no longer resolve
   * (#10922). Sanitized via `sanitizeAgentEnv` on the serialize/restore boundary.
   * The live global/project env layer is re-merged fresh at spawn, not stored here.
   */
  env?: Record<string, string>;
  /** Counter incremented on restart to trigger React re-render without unmounting parent */
  restartKey?: number;
  /** Guard flag to prevent auto-trash during restart flow (exit event race condition) */
  isRestarting?: boolean;
  /** Restart failure error - set when restart fails, cleared on success or manual action */
  restartError?: TerminalRestartError;
  /** Reconnection failure error - set when reconnection fails during project switch */
  reconnectError?: TerminalReconnectError;
  /** Scrollback restore failure - set when deferred scrollback replay fails */
  scrollbackRestoreError?: TerminalScrollbackRestoreError;
  /** Renderer attach failure (#11776) — the xterm instance could not be opened,
   *  so the pane cannot paint even though the PTY is healthy and streaming.
   *  Deliberately not persisted: a restart builds a fresh terminal anyway, and
   *  a restored banner would describe a failure that no longer exists. */
  attachError?: string;
  /** Error that occurred when spawning the PTY process */
  spawnError?: import("./pty-host.js").SpawnError;
  /** Flow control status - indicates if terminal is paused/suspended due to backpressure or safety policy.
   *  Excludes `data-loss` (transient pulse only — never persisted as state)
   *  and the `FutureSABFlowStatus` set (`suspended` | `paused-user`,
   *  no production producer — see #9900). */
  flowStatus?: PersistableFlowStatus;
  /** Combined lifecycle status for UI + diagnostics */
  runtimeStatus?: TerminalRuntimeStatus;
  /** Timestamp when flow status last changed */
  flowStatusTimestamp?: number;
  /** Whether user input is locked (read-only monitor mode) */
  isInputLocked?: boolean;
  /**
   * Pending "your agent is still in the old worktree" prompt for this pane
   * (#11853). Set by a cross-worktree move that left a live agent off its
   * launch root; cleared by telling the agent or dismissing. Never serialized —
   * see `serializePtyPanel`.
   */
  worktreeMoveNotice?: PanelWorktreeMoveNotice;
  /**
   * Hold the "running full-screen" notice back for this pane's lifetime once
   * the user closes it (#16357). Never serialized, so the next app start offers
   * the notice again.
   */
  altScreenNoticeDismissed?: boolean;
  /**
   * Held duration gauge for currently-paused terminals, sampled by the
   * `pause-duration-gauge` reliability metric (2s tick). Distinct from
   * `flowStatus` (a transition) and from `pauseDuration` on the
   * `terminal-status` event (a one-shot at transition time) — this is a
   * continuous observation that updates while the terminal is paused and
   * is cleared on `pause-end`. Surfaced in the Tier-1 status pill
   * tooltip so users can tell "5s pause for a big burst" from
   * "renderer wedged for two minutes".
   */
  heldDurationMs?: number;
  /** Current URL for browser/dev-preview panels */
  browserUrl?: string;
  /** Navigation history for browser/dev-preview panels */
  browserHistory?: BrowserHistory;
  /** Zoom factor for browser/dev-preview panels */
  browserZoom?: number;
  /** Dev command override for dev-preview panels */
  devCommand?: string;
  /** Dev server status for dev-preview panels */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  /** Dev server phase label for dev-preview panels */
  devServerPhaseLabel?: string | null;
  /** Dev server URL for dev-preview panels */
  devServerUrl?: string;
  /** Dev server error for dev-preview panels */
  devServerError?: { type: string; message: string };
  /** Terminal ID associated with dev server for dev-preview panels */
  devServerTerminalId?: string;
  /** Whether the dev-preview console drawer is open */
  devPreviewConsoleOpen?: boolean;
  /** Active dev-preview console drawer tab ("output" = PTY, "console" = guest-page console) */
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  /** Behavior when terminal exits: "keep" preserves for review, "trash" sends to trash, "remove" deletes completely */
  exitBehavior?: PanelExitBehavior;
  /** Detected process icon ID for dynamic terminal icons (transient, not persisted) */
  detectedProcessId?: string;
  /** Canonical live runtime identity for terminal chrome (transient, not persisted) */
  runtimeIdentity?: TerminalRuntimeIdentity;
  /**
   * Sticky live-session flag. True once runtime detection fires in this session,
   * even if no agent is currently detected. Enables "this terminal hosted an
   * agent at some point" decisions (exit preservation, chrome demotion).
   *
   * Not persisted; rehydrated from backend reconnect payload.
   */
  everDetectedAgent?: boolean;
  /**
   * Live detected identity — the agent currently running in this terminal.
   *
   * Live detected identity — highest-precedence runtime evidence for UI
   * chrome, fleet eligibility, hybrid-input visibility, and focus routing.
   * When absent, durable `launchAgentId` can still provide agent affinity until
   * a strong exit signal demotes the terminal back to shell chrome.
   *
   * Not persisted; rehydrated from backend reconnect payload.
   * See `docs/architecture/terminal-identity.md`.
   */
  detectedAgentId?: AgentId;
  /**
   * How many times the pty-host has observed a new agent session take over this
   * terminal's PTY after a prior one exited (#12535).
   *
   * `startedAt` is the PTY generation, so it cannot move when a user relaunches
   * an agent in the shell their last one left behind — the PTY, its pid and its
   * restart count all hold. This is the only field that moves for that, which
   * is what lets a queued agent request tell the session it bound to from its
   * successor. Owned by the host and only ever copied here; the renderer never
   * increments it.
   *
   * Not persisted, and cleared when a restart re-stamps `startedAt`. An
   * observation, not proof of process identity — a relaunch the detector never
   * classified leaves it unchanged.
   */
  agentIncarnation?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905), owned by the host and only ever copied here. Not persisted, and
   * cleared when the run ends or a restart re-stamps `startedAt`.
   */
  updateInstalled?: UpdateInstalledObservation;
  /** Captured agent session ID from graceful shutdown (used for session resume) */
  agentSessionId?: string;
  /** Process-level flags captured at launch time, persisted for session resume */
  agentLaunchFlags?: string[];
  /**
   * The flags the `agent.launch` caller passed verbatim (#13046) — the tail of
   * `agentLaunchFlags`, recorded so restart/restore/recovery can rebuild or
   * reconcile the settings-derived part and re-append these untouched.
   */
  callerLaunchFlags?: string[];
  /**
   * Plugin instances whose agent tools this agent can't do without, from a
   * plugin recipe's `requiresAgentTools` (#14096). Carried to every relaunch of
   * the pane so a retry is held to the same requirement. Runtime only.
   */
  requiredPluginTools?: string[];
  /**
   * The plugin recipe step this pane's `env` came from, set only when that env names
   * the plugin's settings with `${settings:…}` (#18546). Persisted. Main resolves them
   * against that recipe at every spawn, so `env` holds only the references.
   */
  settingsRecipe?: SettingsRecipeRef;
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /** Preset ID used at launch time, for live color lookup */
  agentPresetId?: string;
  /** Preset brand color (hex) captured at launch time; overridden by live settings lookup */
  agentPresetColor?: string;
  /**
   * The account this pane launched on (#16040), recorded rather than resolved
   * again later: a relaunch keeps its folder, read back from `env`. Absent is
   * the CLI's default login. Persisted.
   */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Origin that spawned this terminal */
  spawnedBy?: TerminalSpawnSource;
  /** The scheduled run this terminal was launched for; present exactly when `spawnedBy` is `"schedule"`. */
  scheduledRun?: ScheduledRunRef;
  /** Focus policy applied when this panel was created. */
  focusPolicy?: AddPanelFocusPolicy;
  /**
   * When true, this panel is removed immediately when its PTY exits instead of
   * being retained under the trash TTL. Independent of `excludeFromPersistence`.
   */
  removeOnExit?: boolean;
  /** Timestamp when this terminal was created */
  startedAt?: number;
  /**
   * Exit code from the last process exit. Persisted while the pane shows a
   * natural exit (#15941), so a reload doesn't bring it back as a live shell;
   * cleared by a restart.
   */
  exitCode?: number;
  /**
   * The last exit came from a session-preserving project teardown (sleep,
   * hibernation, idle close, quit), so the pane keeps its place and is not
   * auto-restarted. Live-only, never persisted; cleared by the next exit or a
   * restart.
   */
  sessionPreservingExit?: boolean;
  /**
   * Parsed test/lint/build result from the most recent recognized check
   * summary (issue #10682). Best-effort, not an authoritative exit code — see
   * `TerminalCheckResult`. Surfaced over MCP via `terminal.getStatus`.
   * Live-only: set from `agent:state-changed`, never persisted.
   */
  lastCheckResult?: TerminalCheckResult;
  /**
   * The handback marker the agent most recently printed for a submission that
   * asked for one (#12488). Surfaced over MCP via `terminal.getStatus`.
   * Live-only: set from `agent:state-changed`, never persisted.
   */
  lastHandback?: TerminalHandback;
  /**
   * Live-only spawn lifecycle state. "spawning" from the moment the optimistic
   * placeholder lands in `panelsById` until the PTY IPC round-trip resolves;
   * then "ready". Absent (undefined) on hydrated panels — treat as "ready".
   * Never serialized — see `serializePtyPanel`.
   */
  spawnStatus?: "spawning" | "ready" | "missing-cli" | "failed";
  /**
   * Live-only render hint: mount the visible xterm immediately instead of
   * waiting for spawnStatus to flip "ready". Stamped at creation for a
   * single active-grid launch (startup queue idle), where realizing the
   * xterm concurrently with the spawn IPC shaves the round-trip off the
   * time-to-visible path. Burst spawns (queue non-idle) stay gated so many
   * panels never realize in the same frame. Never serialized.
   */
  eagerAttach?: boolean;
  /**
   * Original user-selected preset ID. Set on first spawn, never overwritten
   * when a fallback activates. Used to display "was {original} → {active}".
   */
  originalPresetId?: string;
  /** Whether this panel is currently running on a fallback preset. */
  isUsingFallback?: boolean;
  /** How many fallback hops have been consumed from the primary's chain (0-based index into fallbacks[]). */
  fallbackChainIndex?: number;
  /**
   * Live-only restore signal. Set on first mount when the saved agent session
   * could not be safely resumed — unreachable, or resume-latest suppressed
   * because a sibling pane owns the slot (#11461) — and a fresh session was
   * launched instead. The value names which cause it was (#12182). Drives the
   * "Session no longer reachable" restart banner. Cleared on restart, and when
   * the user dismisses the banner (#11589) — dismissal consumes this signal
   * rather than shadowing it with a second flag, so the acknowledgement
   * survives the unmount a worktree switch causes. Never serialized — see
   * `serializePtyPanel`.
   */
  sessionLostOnRestore?: SessionLostReason;
  /**
   * Live-only: the run Daintree launched in this pane ended without leaving a
   * resume hint, so nothing in the pane offers its conversation back (#13226).
   * `sessionId` is the conversation the run was launched with — absent for an
   * anonymous resume-latest launch, which can only be offered a picker. Not a
   * claim that the run ended in that conversation. Cleared by restart, by
   * dismissal, and when a new agent starts in the pane. Never serialized, like
   * `sessionLostOnRestore`.
   */
  agentResumeOffer?: AgentResumeOffer;
  /**
   * Live-only: a preset switch kept this pane's conversation and the run it
   * launched hasn't ended yet, or ended on its CLI's refusal (#16045). Cleared
   * by any other end of that run, by a restart, by a new agent starting in the
   * pane, and by dismissal. Never serialized.
   */
  presetSwitchResume?: PresetSwitchResume;
  /**
   * Directory this pane's conversation began in, recorded only once the pane
   * runs somewhere else (#12434) — a pane moved onto another worktree resumes
   * there, but its conversation is still filed under the folder it started in.
   * Session lookup and the resume election key off this, never off `cwd`. Only
   * set for agents that resume across directories; cleared when a new
   * conversation starts. Persisted.
   */
  conversationCwd?: string;
  /**
   * Where the conversation in `agentSessionId` is stored, when a switch that
   * kept it moved the pane onto another account's folder (#17087). Read only
   * for that same session id. Persisted.
   */
  conversationStore?: ConversationStore;
  /**
   * Restore held this pane instead of launching it (#12434): the pane exists,
   * with its title, placement and launch settings, but has no process until
   * the user picks a conversation or starts a new one. Persisted, so a restart
   * before that choice holds it again rather than launching fresh.
   */
  restoreRecovery?: PanelRestoreRecovery;
  /** See {@link TerminalRestoreProvenance}. Persisted. */
  restoreProvenance?: TerminalRestoreProvenance;
  /**
   * The last agent state the host reported for this pane (#14017), kept apart
   * from `agentState`, which also carries renderer overlays. The next restore
   * reports it as last seen. Persisted, held panes included: it describes the
   * pane, not a process the hold would start.
   */
  lastAgentObservation?: TerminalAgentObservation;
  /**
   * What was observed of the agent when Main last stopped its process for a
   * quit or Sleep (#17886): the reading just before the kill, or the working
   * reading taken when the user asked for a Sleep that then waited for the
   * agent to settle. Main writes it into the saved snapshot; the restore after
   * it judges the continue-note offer by it. The live store keeps it only on a
   * pane restore held, which has run nothing since. Persisted.
   */
  stopObservation?: TerminalAgentObservation;
  /**
   * The plugin whose `agent.launch` created this pane (#14017), taken from the
   * host-stamped dispatch context, never from arguments. Only that plugin may
   * change {@link holdOnRestart}. Persisted.
   */
  launchedByPluginId?: string;
  /**
   * Restore holds this pane rather than start it, whatever "Resume agents
   * after restart" says: the launching plugin asked (#14017), or the launch or
   * the Assistant session that launched it did (#18178). Cleared when the user
   * starts the pane from a hold. Persisted.
   */
  holdOnRestart?: true;
  /** Notes column beside the terminal (#12835). Persisted. */
  scratchpad?: TerminalScratchpad;
  /** See {@link TerminalFirstPrompt}. Persisted. */
  firstPrompt?: TerminalFirstPrompt;
}

export interface BrowserPanelData extends BasePanelData {
  kind: "browser";
  /** Current URL for browser panes */
  browserUrl?: string;
  /** Navigation history for browser panes */
  browserHistory?: BrowserHistory;
  /** Zoom factor for browser panes */
  browserZoom?: number;
  /** Whether the browser console drawer is open */
  browserConsoleOpen?: boolean;
}

/** Viewport preset IDs for dev-preview responsive emulation */
export type ViewportPresetId = "iphone" | "pixel" | "ipad" | "galaxy";

export interface DevPreviewPanelData extends BasePanelData {
  kind: "dev-preview";
  /** Current working directory for the dev server */
  cwd: string;
  /** Dev server command (e.g., 'npm run dev') */
  devCommand?: string;
  /** Current URL for the preview browser */
  browserUrl?: string;
  /** Navigation history for the preview browser */
  browserHistory?: BrowserHistory;
  /** Zoom factor for the preview browser */
  browserZoom?: number;
  /** Whether the console drawer is open */
  devPreviewConsoleOpen?: boolean;
  /** Active dev-preview console drawer tab ("output" = PTY, "console" = guest-page console) */
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  /** Dev server status */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  /** Dev server phase label */
  devServerPhaseLabel?: string | null;
  /** Dev server URL */
  devServerUrl?: string;
  /** Dev server error */
  devServerError?: { type: string; message: string };
  /** Terminal ID associated with dev server */
  devServerTerminalId?: string;
  /** Behavior when dev server exits */
  exitBehavior?: PanelExitBehavior;
  /** Active viewport preset (undefined = fill/full-width) */
  viewportPreset?: ViewportPresetId;
  /** Whether the active viewport preset is rotated to landscape (width/height swapped) */
  viewportRotated?: boolean;
  /** Device-pixel-ratio override for the active viewport preset (visual change deferred to #8278) */
  viewportDpr?: 1 | 2 | 3;
  /** Whether the viewport is scaled down to fit the available pane (zoom-to-fit) */
  viewportFit?: boolean;
  /** Last captured scroll position, paired with URL for stale-scroll prevention */
  devPreviewScrollPosition?: { url: string; scrollY: number };
  /** Previews the worktree's resource environment endpoint instead of running devCommand */
  previewsResourceEndpoint?: boolean;
}

/**
 * Review panel — mounts the worktree's Review & Commit surface, in a grid cell
 * or as a dialog. Carries no kind-specific *persisted* fields: `worktreeId`
 * from `BasePanelData` is the sole binding, and the worktree path is resolved
 * fresh from the worktree store at render time so renames or moves don't leave
 * a stale reference. The two fields below are open-time hints, deliberately
 * absent from `serializeReview`.
 */
export interface ReviewPanelData extends BasePanelData {
  kind: "review";
  /**
   * Commit message to seed the composer with on first open — the worktree
   * card's AI-note first line. An open-time hint only; never persisted, so a
   * restored panel opens with an empty composer rather than a stale message.
   *
   * Deliberately has no fallback anywhere in its chain: a silently substituted
   * commit message caused a real bad push (#7884). Empty means empty.
   */
  initialCommitMessage?: string;
  /**
   * Stage all unstaged files on open when nothing is staged yet, so opening
   * from the worktree card lands in a ready-to-commit state. An open-time hint
   * only; never persisted, so a restored panel never re-stages behind the user.
   */
  autoStageOnOpen?: boolean;
  /**
   * Open straight into the hub's "Since review" view (#14586). An open-time
   * hint only; never persisted.
   */
  initialMode?: "since-review";
}

/**
 * The two modes that render the file's own bytes. Separate from `FileViewMode`
 * so document viewers can't be handed "diff", which they'd silently treat as
 * "rendered" (every non-"source" value takes their rendered branch).
 */
export type FileRenderMode = "rendered" | "source";

/**
 * View mode shared by the file viewer surfaces (panel + dialog). "rendered"
 * only applies to markdown and HTML files; "diff" only to files with local
 * worktree changes; "edit" only to files a built-in editor plugin claims
 * (#12323), and only in the panel — the dialog stays read-only. Every other
 * file is source-only. Availability is derived per file at render time, so a
 * persisted mode whose capability is gone falls back to "source" rather than
 * being rewritten.
 */
export type FileViewMode = FileRenderMode | "diff" | "edit";

/**
 * File panel — read-only viewer for a repo file in a grid cell. Markdown and
 * HTML files additionally get a rendered-document mode, and locally changed
 * files get a diff mode. `filePath` is absolute; the effective read root is
 * resolved at render time (the panel's worktree when the file is inside one,
 * else the file's parent directory) so worktree renames don't strand the panel.
 */
export interface FilePanelData extends BasePanelData {
  kind: "file";
  /** Absolute path of the file being viewed; absent = picker empty state */
  filePath?: string;
  /** Active view mode. Absent defaults to "source". */
  fileViewMode?: FileViewMode;
  /**
   * 1-based line to scroll to on first render. An open-time hint only —
   * deliberately absent from `serializeFile`, so it never persists and a
   * restored panel opens at the top rather than at a stale position.
   */
  initialLine?: number;
  /**
   * An explicit containment root the opener pinned for untrusted input, such
   * as a link clicked in rendered Markdown. When set, it replaces the inferred
   * worktree/project/parent-directory root, so every read of this file is
   * realpath-contained to it. Open-time only, like `initialLine`: absent from
   * `serializeFile`, and dropped when the panel moves to another file.
   */
  fileContainmentRoot?: string;
  /**
   * The editor Edit mode opens with, as an "Edit with…" answer
   * (`{pluginInstanceKey}/{editorId}`), ahead of the answer remembered for the
   * file's type. Set when a project plugin's default editor opened the panel
   * (#13811), and by picking another editor in it. Open-time only, like
   * `fileContainmentRoot` — a restored panel opens in Source anyway.
   */
  fileEditorChoice?: string;
}

/**
 * Which set of changes a diff panel is reviewing. Selects both the change-set
 * derivation (which files appear in the workspace sidebar) and the fetch path:
 * the working-tree sources diff against the index via `git.getFileDiff`, while
 * "base-branch" compares the branch against its merge base and "since-review"
 * sets the reviewed version of a file against the current one (#14587).
 */
export type DiffSource = "working-tree" | "staged" | "unstaged" | "base-branch" | "since-review";

/**
 * Diff panel — renders one file's diff, plus the multi-file review workspace
 * (sidebar, viewed markers, cross-file stepping) when its source resolves to
 * more than one changed file.
 *
 * Every field is optional so a partially-restored panel degrades to an empty
 * state rather than a type error, mirroring `FilePanelData.filePath`. The
 * change set itself is deliberately absent: it is rebuilt live from the
 * worktree store on every render, so a restored panel never shows files that
 * have since been committed or reverted (the `ReviewPanelData` rationale).
 */
export interface DiffPanelData extends BasePanelData {
  kind: "diff";
  /** Worktree-relative path of the file being diffed; absent = empty state. */
  filePath?: string;
  /**
   * Status the diff was opened against. Persisted as the fallback used before
   * live change data resolves, and when the file has left the change set.
   */
  fileStatus?: GitStatus;
  /** Which change set this panel reviews. Absent defaults to "working-tree". */
  diffSource?: DiffSource;
  /**
   * Base ref for `diffSource: "base-branch"`. The *current* branch is
   * deliberately not persisted — it is resolved live from the worktree, so a
   * branch switch can't strand the panel comparing against a stale ref.
   */
  baseBranch?: string;
  /**
   * Files the review workspace steps through. Runtime-only — deliberately
   * absent from `serializeDiff`, so a restored panel opens on its single file
   * rather than replaying a change set whose files may since have been
   * committed or reverted.
   *
   * Pushed by whichever surface opened the panel (the change list, the review
   * hub, the base-branch compare) rather than derived here: each of those
   * orders and keys its files differently, and the base-branch set arrives
   * from a `compareWorktrees` fetch that has no worktree-store equivalent.
   * Keeping one owner per set is what stops the two from drifting.
   */
  changeSet?: DiffChangeSetEntry[];
  /**
   * Cursor into `changeSet` for the open file, with `fileSide`. Runtime-only
   * (never serialized), because it only means anything alongside the live set.
   */
  viewedKey?: string;
  /**
   * The open entry's `side`. Partial staging lists the same file in both the
   * staged and unstaged sections with the same path, status and Viewed key
   * (one mark per file), so only the side tells them apart. Without it the
   * panel resolves to the first twin, and selecting the unstaged copy shows
   * the staged diff. Runtime-only, like `viewedKey`.
   */
  fileSide?: GitDiffSide;
}

/**
 * The file-browser tree snapshot and sort types live in their own narrow module
 * and are re-exported here, so the persisted panel fields below and the tree
 * model that produces them are one definition rather than two that can drift.
 * The plugin SDK ships that model and imports the same module directly — it
 * cannot import `panel.ts`, which would drag the whole renderer type graph into
 * a dependency-free package.
 */
export type {
  FileBrowserSnapshotNode,
  FileBrowserTreeSnapshotEntry,
  FileBrowserTreeSnapshot,
  FileBrowserSortKey,
  FileBrowserSortDirection,
} from "./fileBrowserTree.js";

import type {
  FileBrowserTreeSnapshot,
  FileBrowserSortKey,
  FileBrowserSortDirection,
} from "./fileBrowserTree.js";

/**
 * File browser panel — a lazily-expanded directory tree over one folder with a
 * read-only viewer beside it. Every field is relative rather than absolute (the
 * root comes from `worktreeId`, like `DiffPanelData.filePath`), so moving or
 * renaming the folder can't strand the panel on a dead path.
 *
 * A panel opened without a worktree is rooted at the *view's own workspace* —
 * the project or scratch folder it was created for (#11482) — and records that
 * as `browserWorkspaceRooted`, because grid promotion later stamps a
 * placement `worktreeId` onto it (#11290) and absence alone would stop
 * answering (#11489). Deliberately no absolute root is stored for that case
 * either: main derives it from the same sender binding it authorizes against,
 * so resolving it fresh on both sides is what keeps them from ever disagreeing.
 *
 * Every field persists: the issue's contract is that a pinned panel keeps its
 * expansion, selection and layout, and `promoteDialogPanelToGrid` reuses the
 * same panel record, so anything stored here also survives dialog → grid
 * promotion without a side channel.
 */
export interface FileBrowserPanelData extends BasePanelData {
  kind: "file-browser";
  /** Worktree-relative path of the selected file; absent = nothing selected. */
  browserSelectedPath?: string;
  /**
   * Worktree-relative directory paths the user has expanded. A list rather
   * than a Set because panel data round-trips through JSON persistence.
   */
  browserExpandedPaths?: string[];
  /**
   * Whether dot-prefixed entries are hidden in this panel. Absent defaults to
   * false — dotfiles are visible by default; the toolbar toggle hides them
   * (#11330). Replaces the old `browserShowIgnored` field, which is
   * intentionally not migrated: its meaning was inverted, so an old panel that
   * showed gitignored files must not silently start hiding dotfiles.
   */
  browserHideDotfiles?: boolean;
  /**
   * Directory the tree is rooted at, relative to the base. Absent or "" = the
   * base itself. Always relative, in both modes — `canonicalizeRootPath`
   * collapses anything traversal-shaped, so it structurally cannot carry an
   * absolute path.
   */
  browserRootPath?: string;
  /**
   * Whether the tree sidebar is collapsed. Absent or `false` = open (the
   * default); only `true` is persisted, so an open panel stays sparse.
   */
  browserSidebarCollapsed?: boolean;
  /**
   * Whether the viewer column is collapsed, leaving the tree as the whole
   * panel (#11496). Absent or `false` = open; only `true` is persisted.
   *
   * Independent of `browserSidebarCollapsed` on disk, but the two are mutually
   * exclusive on screen: each column's toggle lives in the *other* column's
   * header, so a reachable gesture can never hide both. A record holding both
   * flags resolves tree-hidden/viewer-visible at read time in the pane.
   */
  browserViewerCollapsed?: boolean;
  /**
   * Last-known tree structure, captured when the view goes away and painted
   * back instantly on restore while a live refresh runs (#11367). Derived
   * data, unlike every other field here — but it must live on the panel
   * record because the renderer (and any cache in it) is destroyed on LRU
   * eviction; only the persisted record survives.
   */
  browserTreeSnapshot?: FileBrowserTreeSnapshot;
  /**
   * Dragged width of the tree column in px. Absent = the 288px default; only a
   * non-default, in-range width is persisted, so an unresized panel stays
   * sparse. Independent of both collapse flags: collapsing either column never
   * clears it, so re-opening restores the last-dragged split (#11331, #11496).
   * Governs the split layout only — as the sole column the tree simply fills
   * the panel, so the width is remembered rather than applied.
   */
  browserSidebarWidth?: number;
  /**
   * Whether the tree is rooted at the view's workspace folder — a scratch or
   * worktree-less project root (#11482) — rather than at `worktreeId`.
   *
   * Decided once at creation from the absence of a requested worktree, and
   * never changed by a placement gesture. Promotion into the grid adopts the
   * active worktree so the panel lands in a rendered index bucket (#11290);
   * for a workspace-rooted panel that id is placement metadata only, and
   * re-deriving the browse root from it silently re-roots the tree to a folder
   * the user never asked for (#11489). Only `true` is persisted.
   */
  browserWorkspaceRooted?: boolean;
  /**
   * What the tree and the folder listing are ordered by (#11620). Absent = the
   * `name`/`asc` default, which is the order the listing service already
   * returns, so only a non-default choice earns a persisted field.
   *
   * One setting drives both surfaces deliberately: the sort menu is a single
   * control, and letting the two columns disagree about the order of the same
   * directory would make the listing read as a different folder.
   */
  browserSortKey?: FileBrowserSortKey;
  /** Direction for `browserSortKey`. Absent = `asc`; only `desc` is persisted. */
  browserSortDirection?: FileBrowserSortDirection;
}

export type PanelInstance =
  | PtyPanelData
  | BrowserPanelData
  | DevPreviewPanelData
  | ReviewPanelData
  | FilePanelData
  | FileBrowserPanelData
  | DiffPanelData;

export function isPtyPanel(panel: PanelInstance | TerminalInstance): panel is PtyPanelData {
  const kind = panel.kind ?? "terminal";
  // eslint-disable-next-line no-restricted-syntax -- sanctioned panel-kind type guard
  return kind === "terminal";
}

export function isBrowserPanel(panel: PanelInstance | TerminalInstance): panel is BrowserPanelData {
  const kind = panel.kind ?? "terminal";
  // eslint-disable-next-line no-restricted-syntax -- sanctioned panel-kind type guard
  return kind === "browser";
}

export function isDevPreviewKind(kind: PanelKind | undefined): boolean {
  // eslint-disable-next-line no-restricted-syntax -- sanctioned panel-kind type guard
  return kind === "dev-preview";
}

export function isDevPreviewPanel(
  panel: PanelInstance | TerminalInstance
): panel is DevPreviewPanelData {
  return isDevPreviewKind(panel.kind);
}

export function isReviewPanel(panel: PanelInstance | TerminalInstance): panel is ReviewPanelData {
  const kind = panel.kind ?? "terminal";

  return kind === "review";
}

export function isFilePanel(panel: PanelInstance | TerminalInstance): panel is FilePanelData {
  const kind = panel.kind ?? "terminal";

  return kind === "file";
}

export function isFileBrowserPanel(
  panel: PanelInstance | TerminalInstance
): panel is FileBrowserPanelData {
  const kind = panel.kind ?? "terminal";

  return kind === "file-browser";
}

export function isDiffPanel(panel: PanelInstance | TerminalInstance): panel is DiffPanelData {
  const kind = panel.kind ?? "terminal";

  return kind === "diff";
}

/**
 * A panel known to be dockable. Dockability is runtime registry state, not a
 * fixed kind list: any registered kind is dockable unless it declares
 * `dockable: false` (see `panelKindIsDockable`), including plugin kinds cast
 * into `PanelInstance` at creation. So this is `PanelInstance` — the guarantee
 * lives in `isDockPanel`'s runtime check, and the dock render path narrows per
 * kind (`isPtyPanel` for the terminal chip, `DockedNonPtyPanelItem` for the
 * rest) rather than trusting this type to enumerate members.
 */
export type DockPanelData = PanelInstance;

export function isDockPanel(panel: PanelInstance | TerminalInstance): panel is DockPanelData {
  return panelKindIsDockable(panel.kind ?? "terminal");
}

/**
 * Legacy interface for backward compatibility with persisted state.
 * New code should use the PanelInstance discriminated union.
 *
 * Note: PTY-specific fields (cwd, cols, rows) are optional to support
 * non-PTY panels like browser.
 */
export interface TerminalInstance {
  id: string;
  worktreeId?: string;
  kind?: PanelKind;
  /**
   * Launch hint — the agent this terminal was *launched to run*. Not identity.
   * See `PtyPanelData.launchAgentId` for the full contract.
   */
  launchAgentId?: AgentId;
  title: string;
  /** How the title is owned. Absent = "default". */
  titleMode?: PanelTitleMode;
  /** The emoji the person gave this panel as a persona (#16213); absent when none. Display only. */
  displayEmoji?: string;
  /** Last meaningful OSC title observed from the running agent — survives the trash window for display. */
  lastObservedTitle?: string;
  /** Working directory - only present for PTY panels */
  cwd?: string;
  pid?: number;
  /** Terminal columns - only present for PTY panels */
  cols?: number;
  /** Terminal rows - only present for PTY panels */
  rows?: number;
  agentState?: AgentState;
  lastStateChange?: number;
  stateChangeTrigger?: AgentStateChangeTrigger;
  stateChangeConfidence?: number;
  waitingReason?: WaitingReason;
  approvalKind?: ApprovalKind;
  /** Error code or message from agent state transitions (e.g., "ECONNRESET", "EPIPE") */
  error?: string;
  /** Extracted session cost in dollars from the last completed agent run */
  sessionCost?: number;
  /** Extracted session token count from the last completed agent run */
  sessionTokens?: number;
  activityHeadline?: string;
  activityStatus?: "working" | "waiting" | "success" | "failure";
  activityType?: "interactive" | "background" | "idle";
  lastCommand?: string;
  location: PanelLocation;
  backgroundRestoreLocation?: "grid" | "dock";
  /** See `BasePanelData.pendingDockWorktreeId`. */
  pendingDockWorktreeId?: string | null;
  command?: string;
  isVisible?: boolean;
  restartKey?: number;
  isRestarting?: boolean;
  restartError?: TerminalRestartError;
  /** Error that occurred during reconnection (e.g., timeout, not found) */
  reconnectError?: TerminalReconnectError;
  /** Error that occurred when spawning the PTY process */
  spawnError?: import("./pty-host.js").SpawnError;
  /** Error that occurred during deferred scrollback restore (issue #8535) */
  scrollbackRestoreError?: TerminalScrollbackRestoreError;
  flowStatus?: PersistableFlowStatus;
  runtimeStatus?: TerminalRuntimeStatus;
  flowStatusTimestamp?: number;
  isInputLocked?: boolean;
  worktreeMoveNotice?: PanelWorktreeMoveNotice;
  altScreenNoticeDismissed?: boolean;
  browserUrl?: string;
  browserHistory?: BrowserHistory;
  browserZoom?: number;
  /** Whether the browser console drawer is open */
  browserConsoleOpen?: boolean;
  /** Dev command override for dev-preview panels */
  devCommand?: string;
  /** Dev server status for dev-preview panels */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  /** Dev server phase label for dev-preview panels */
  devServerPhaseLabel?: string | null;
  /** Dev server URL for dev-preview panels */
  devServerUrl?: string;
  /** Dev server error for dev-preview panels */
  devServerError?: { type: string; message: string };
  /** Terminal ID associated with dev server for dev-preview panels */
  devServerTerminalId?: string;
  /** Whether the dev-preview console drawer is open */
  devPreviewConsoleOpen?: boolean;
  /** Active dev-preview console drawer tab ("output" = PTY, "console" = guest-page console) */
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  /** Behavior when terminal exits: "keep" preserves for review, "trash" sends to trash, "remove" deletes completely */
  exitBehavior?: PanelExitBehavior;
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /** Detected process icon ID for dynamic terminal icons (transient, not persisted) */
  detectedProcessId?: string;
  /** Canonical live runtime identity for terminal chrome (transient, not persisted) */
  runtimeIdentity?: TerminalRuntimeIdentity;
  /**
   * Sticky live-session flag; set once on first runtime detection, never cleared.
   * See `PtyPanelData.everDetectedAgent` for full contract.
   */
  everDetectedAgent?: boolean;
  /**
   * Live detected identity — the agent currently running in this terminal.
   * See `PtyPanelData.detectedAgentId` for full contract.
   */
  detectedAgentId?: AgentId;
  /** Captured agent session ID from graceful shutdown (used for session resume) */
  agentSessionId?: string;
  /** Process-level flags captured at launch time, persisted for session resume */
  agentLaunchFlags?: string[];
  /**
   * The flags the `agent.launch` caller passed verbatim (#13046) — the tail of
   * `agentLaunchFlags`, recorded so restart/restore/recovery can rebuild or
   * reconcile the settings-derived part and re-append these untouched.
   */
  callerLaunchFlags?: string[];
  /**
   * Plugin instances whose agent tools this agent can't do without, from a
   * plugin recipe's `requiresAgentTools` (#14096). Carried to every relaunch of
   * the pane so a retry is held to the same requirement. Runtime only.
   */
  requiredPluginTools?: string[];
  /**
   * The plugin recipe step this pane's `env` came from, set only when that env names
   * the plugin's settings with `${settings:…}` (#18546). Persisted. Main resolves them
   * against that recipe at every spawn, so `env` holds only the references.
   */
  settingsRecipe?: SettingsRecipeRef;
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /** Preset ID used at launch time, for live color lookup */
  agentPresetId?: string;
  /** Preset brand color (hex) captured at launch time; overridden by live settings lookup */
  agentPresetColor?: string;
  /**
   * The account this pane launched on (#16040), recorded rather than resolved
   * again later: a relaunch keeps its folder, read back from `env`. Absent is
   * the CLI's default login. Persisted.
   */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Origin that spawned this terminal */
  spawnedBy?: TerminalSpawnSource;
  /** The scheduled run this terminal was launched for; present exactly when `spawnedBy` is `"schedule"`. */
  scheduledRun?: ScheduledRunRef;
  /** Focus policy applied when this panel was created. */
  focusPolicy?: AddPanelFocusPolicy;
  /**
   * When true, this panel is excluded from persisted layout snapshots and from
   * user-visible terminal surfaces (counts, switchers, bulk actions). Such
   * panels are never rehydrated on app restart (e.g. Daintree assistant dock
   * terminals).
   */
  excludeFromPersistence?: boolean;
  /** Timestamp when this terminal was created */
  startedAt?: number;
  /**
   * Exit code from the last process exit. Persisted while the pane shows a
   * natural exit (#15941), so a reload doesn't bring it back as a live shell;
   * cleared by a restart.
   */
  exitCode?: number;
  /**
   * The last exit came from a session-preserving project teardown (sleep,
   * hibernation, idle close, quit), so the pane keeps its place and is not
   * auto-restarted. Live-only, never persisted; cleared by the next exit or a
   * restart.
   */
  sessionPreservingExit?: boolean;
  /**
   * Live-only spawn lifecycle state. "spawning" from the moment the optimistic
   * placeholder lands in `panelsById` until the PTY IPC round-trip resolves;
   * then "ready". Absent (undefined) on hydrated panels — treat as "ready".
   * Never serialized — see `serializePtyPanel`.
   */
  spawnStatus?: "spawning" | "ready" | "missing-cli" | "failed";
  /** Original user-selected preset ID; immutable across fallback hops. */
  originalPresetId?: string;
  /** Whether this panel is currently running on a fallback preset. */
  isUsingFallback?: boolean;
  /** How many fallback hops have been consumed from the primary's chain. */
  fallbackChainIndex?: number;
  /** Opaque state bag for extension panels — survives the save/restore round-trip */
  extensionState?: Record<string, unknown>;
  /**
   * Which version of the owning plugin's state schema {@link extensionState}
   * holds (#12280). Host-owned: stamped from the kind's registered
   * `stateVersion` at the write gate, carried forward untouched when the plugin
   * is not there to re-stamp it. Never read from the plugin's own patch.
   */
  extensionStateVersion?: number;
  /**
   * Extension ID of the plugin that registered this panel's kind, if applicable.
   * Preserved across save/restore so the placeholder can name the missing plugin
   * when its registration is gone.
   */
  pluginId?: string;
  /** Legacy persisted creation timestamp (milliseconds since epoch). */
  createdAt?: number;
  /**
   * Timestamp (ms) of the last user-initiated focus on this panel. Used by
   * panel restore to promote the most-recently-active panel per worktree to
   * the priority restore tier.
   */
  lastActiveAt?: number;
  // Note: Tab membership is now stored in TabGroup objects, not on panels
}

/** Options for spawning a new PTY process */
export interface PtySpawnOptions {
  /** Working directory for the new process */
  cwd: string;
  /** Shell executable to use (defaults to user's shell) */
  shell?: string;
  /** Arguments to pass to the shell */
  args?: string[];
  /** Environment variables to set */
  env?: Record<string, string>;
  /** Initial number of columns */
  cols: number;
  /** Initial number of rows */
  rows: number;
}

/** Terminal dimensions for resize operations */
export interface TerminalDimensions {
  /** Terminal width in columns */
  width: number;
  /** Terminal height in rows */
  height: number;
}
