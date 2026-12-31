import type { AgentId, AgentState } from "./agent.js";
import type { BrowserHistory } from "./browser.js";
import type {
  ConversationStore,
  SettingsRecipeRef,
  PanelKind,
  PanelLocation,
  PanelTitleMode,
  TabGroup,
  PanelExitBehavior,
  ViewportPresetId,
  FileViewMode,
  DiffSource,
  FileBrowserSortDirection,
  FileBrowserSortKey,
  FileBrowserTreeSnapshot,
  TerminalSpawnSource,
  ScheduledRunRef,
  PanelRestoreRecovery,
  TerminalAgentObservation,
  TerminalRestoreProvenance,
  TerminalScratchpad,
  TerminalFirstPrompt,
} from "./panel.js";
import type { PersistedPanelKindRef } from "../config/panelKindRegistry.js";
import type { GitignoreTemplateId } from "../config/gitignoreTemplates.js";
import type { GitStatus } from "./git.js";
import type { EditorConfig } from "./editor.js";
import type { NotificationSettings, VoiceDictionaryEntry } from "./ipc/api.js";
import type { TerminalWhenDone } from "./ipc/terminalWhenDone.js";
import type { ProjectLink } from "./projectLinks.js";

/**
 * Project lifecycle status:
 * - `active`: Currently open and in use (only one project can be active at a time)
 * - `background`: Has running processes but not currently displayed
 * - `closed`: No running processes, fully dormant
 * - `missing`: Project directory no longer exists at the stored path
 */
export type ProjectStatus = "active" | "background" | "closed" | "missing";

/**
 * A project registered when its clone started, before there is a checkout
 * (#16352). `cloning` while git runs, `failed` and `cancelled` once it ended
 * without one. Kept apart from {@link ProjectStatus}, which is reconciled from
 * the folder and the running processes and would fight it.
 */
export type ProjectCloneState = "cloning" | "failed" | "cancelled";

/**
 * Last-known repository counts persisted on the project row so the toolbar can
 * render real numbers the instant a project is switched back to, instead of
 * em-dashes that widen into values once a poll lands (issue #11078).
 *
 * Durable facts only — no `loading`/`stale`/`error`/rate-limit/cadence fields.
 * Those describe a single poll, not the repository, and a resurrected error is
 * exactly the failure mode the switch-back cache was built to avoid (#10761).
 *
 * Written by main on a clean poll only; the renderer treats it as a stale seed
 * and always revalidates behind it.
 */
export interface ProjectRepoStats {
  /** Commit count on the checked-out branch (host-computed, local git). */
  commitCount: number;
  /** Open issues, or `null` when no forge provider reported them. */
  issueCount: number | null;
  /** Open pull requests, or `null` when no forge provider reported them. */
  prCount: number | null;
  /**
   * Provider that reported {@link issueCount}/{@link prCount}, or `null` when
   * only the local commit count is known. Forge counts are reusable only when
   * this still matches the project's resolved provider — a repo that now
   * resolves elsewhere must not show the old provider's numbers.
   */
  providerId: string | null;
  /** Epoch ms when these counts were last observed to change. */
  lastUpdated: number | null;
}

/**
 * How a list of projects can be ordered: by decayed frecency, by last opened,
 * or by name. Shared by the switcher's Other band, the Welcome screen and every
 * project group, each of which picks its own.
 */
export const PROJECT_LIST_SORT_MODES = ["mostUsed", "recent", "alphabetical"] as const;

export type ProjectListSortMode = (typeof PROJECT_LIST_SORT_MODES)[number];

export function isProjectListSortMode(value: unknown): value is ProjectListSortMode {
  return (
    typeof value === "string" && (PROJECT_LIST_SORT_MODES as readonly string[]).includes(value)
  );
}

/**
 * A named, user-made section of the project switcher — related repositories
 * filed together (an app, its website, its backend). Groups are one level deep
 * and a project sits in at most one; projects outside every group stay in
 * "Other projects", which always renders after the groups.
 */
export interface ProjectGroup {
  id: string;
  name: string;
  /** Render order among groups, ascending. Dense after every write. */
  position: number;
  /** How this group orders its own projects. */
  sortMode: ProjectListSortMode;
  createdAt: number;
  /**
   * Left out of the switcher's bands while it has no projects, listed under
   * Hidden groups instead. Only an empty group can be hidden, and filing any
   * project into it clears the flag, so it comes back in its own slot.
   * Absent reads as shown.
   */
  hidden?: boolean;
}

/** Longest group name the host accepts, after trimming. */
export const PROJECT_GROUP_NAME_MAX_LENGTH = 40;

/** Workspace managed by Daintree — a git repository, or a plain folder. */
export interface Project {
  /** Unique identifier (UUID or path hash) */
  id: string;
  /** Git repository root, or the adopted folder itself when {@link Project.gitBacked} is false */
  path: string;
  /** User-editable display name */
  name: string;
  /** User-editable emoji (default: tree) */
  emoji: string;
  /** Timestamp of last opening (for sorting) */
  lastOpened: number;
  /** Theme color/gradient (optional) */
  color?: string;
  /** Project lifecycle status (defaults to 'closed' for backward compatibility) */
  status?: ProjectStatus;
  /** Whether a .daintree/project.json was found in the repository root */
  daintreeConfigPresent?: boolean;
  /** Whether in-repo settings mode is enabled (writes to .daintree/ on update) */
  inRepoSettings?: boolean;
  /** Whether the project is pinned to the top of the project switcher */
  pinned?: boolean;
  /** Exempts the project from automatic idle sleep; manual Sleep still works. */
  neverAutoSleep?: boolean;
  /**
   * Epoch ms the user filed this project away. Archived projects leave the
   * switcher's browse bands for a folded "Archived" band, but keep everything
   * else — settings, worktrees, pin, group — so unarchiving puts them back where
   * they were. Live work (the current project, an ask, running agents) still
   * surfaces an archived project. Absent = not archived.
   */
  archivedAt?: number;
  /**
   * The user-made {@link ProjectGroup} this project is filed under, if any. A
   * project belongs to at most one group. An id naming a group that no longer
   * exists reads as ungrouped.
   */
  groupId?: string;
  /** Frecency score for sorting (exponential decay, default 3.0) */
  frecencyScore?: number;
  /** Timestamp (ms) of last frecency update */
  lastAccessedAt?: number;
  /**
   * Epoch ms up to which the user has seen this project's completed agents
   * (stamped after a 2s focused dwell on the project). Completions newer than
   * this hold the project in the switcher's "Needs attention" band, with no
   * time-based expiry. Absent = nothing acknowledged yet.
   */
  lastCompletionSeenAt?: number;
  /**
   * Timestamp (ms) the background-idle auto-close reclaimed this project's
   * memory and marked it `closed`. Absent for projects closed manually or still
   * open; the project switcher surfaces it as a distinct "Suspended to free
   * memory" label. Cleared when the project is reopened.
   */
  autoParkedAt?: number;
  /**
   * How many saved agent panels this project would bring back if you opened it
   * (#11801) — the switcher's grey dot, and the fact behind it.
   *
   * Absent and zero mean different things, and the difference is load-bearing.
   * Absent is "not computed yet": every row predates the field until its state
   * is next written or the deferred maintenance pass reconciles it, and a row
   * that has never been resolved must make no claim rather than claim none.
   * Zero is an answer — the project's state was read and holds no agent panels.
   * Collapsing the two would light up the switcher with false negatives on the
   * first launch after upgrade.
   *
   * Main owns the write. The count is derived from the persisted state at the
   * moment it is saved, so the renderer never reads `state.json` to draw a row.
   */
  resumableAgentCount?: number;
  /**
   * Last-known repository counts, persisted so switch-back seeds the toolbar
   * immediately instead of shifting its pill widths (issue #11078). Main owns
   * the write; absent until the project's first clean stats poll.
   */
  lastKnownStats?: ProjectRepoStats;
  /**
   * `false` for a folder opened without git (issue #11405) — worktrees, review,
   * and diffs don't apply to it. Absent on every repository-backed project and
   * every row predating the field, so absence means git-backed. Read it through
   * {@link isGitBackedProject} rather than testing the field directly.
   */
  gitBacked?: boolean;
  /**
   * Set while the project's repository is still being cloned, or after a clone
   * that ended without a checkout (#16352). Absent on every ready project. Main
   * owns the write; read it through {@link isAwaitingClone}.
   */
  cloneState?: ProjectCloneState;
}

/**
 * Whether the project has no checkout yet because its clone is running or
 * ended without one. Nothing that reads the repository, its worktrees or its
 * folder applies until the clone succeeds.
 */
export function isAwaitingClone(project: Pick<Project, "cloneState"> | null | undefined): boolean {
  return project?.cloneState !== undefined && project?.cloneState !== null;
}

/** Options for registering a folder as a workspace. */
export interface ProjectAddOptions {
  /**
   * `false` adopts a folder that isn't a git repository. Omitted keeps the
   * strict git-root requirement, so an unknown non-repo still fails with
   * `NOT_A_GIT_REPO` and drives the choice dialog.
   */
  gitBacked?: boolean;
  /**
   * Name/emoji chosen in a creation dialog, applied only where a brand-new row
   * is minted. Kept as its own key rather than flattened alongside
   * {@link ProjectAddOptions.gitBacked}: the main-process validator drops a
   * creation identity whole unless both halves are present, so a flattened
   * payload carrying only `gitBacked` would be discarded silently.
   */
  identity?: ProjectCreationIdentity;
  /**
   * The {@link ProjectGroup} a creation dialog chose to file the project under.
   * Like {@link ProjectAddOptions.identity} it applies only where a brand-new
   * row is minted, and it is its own key so a bad id never discards a good
   * identity. An id that names no group by the time the row is written lands
   * the project ungrouped rather than pointing at a missing group.
   */
  groupId?: string;
}

/**
 * Whether git-backed surfaces (worktrees, review, diffs, branch labels) apply.
 * Absence means git-backed — legacy rows carry no discriminator.
 */
export function isGitBackedProject(
  project: Pick<Project, "gitBacked"> | null | undefined
): boolean {
  return project?.gitBacked !== false;
}

/**
 * Identity chosen in a creation dialog and applied when the project row is
 * first minted. Only consulted on that branch — an already-registered path, an
 * adopted move, or an in-repo `.daintree/project.json` all keep their own
 * identity, so this can never be used to rename by re-adding a folder.
 */
export interface ProjectCreationIdentity {
  name: string;
  emoji: string;
}

/** Panel snapshot for state preservation. */
export interface PanelSnapshot {
  /** Terminal ID */
  id: string;
  /** Terminal category */
  kind?: PanelKind;
  /**
   * Launch hint — agent this terminal was launched to run. Persisted so
   * restart re-injects the same command. Not identity. See
   * `docs/architecture/terminal-identity.md`.
   */
  launchAgentId?: AgentId;
  /** Display title */
  title: string;
  /** How the title is owned. Absent defaults to "default". */
  titleMode?: PanelTitleMode;
  /** The emoji the person gave this panel as a persona (#16213); absent when none. Display only. */
  displayEmoji?: string;
  /** Working directory - only present for PTY panels */
  cwd?: string;
  /** Associated worktree ID */
  worktreeId?: string;
  /**
   * The worktree's stable `.git/worktrees/<name>` admin-dir handle, captured at
   * save time (#11388). A worktree id is its normalized path, which changes on
   * `git worktree move`; this handle survives the move, so restore can match a
   * stale `worktreeId` to the worktree's new path instead of orphaning the panel
   * and re-homing it to the active worktree. Absent on legacy snapshots.
   */
  worktreeGitDir?: string;
  /** Location in the UI - grid or dock */
  location: PanelLocation;
  /** Restore target of a parked panel; written only with `location: "background"`. */
  backgroundRestoreLocation?: "grid" | "dock";
  /**
   * Set while a plugin panel the user docked sits in the grid only because its
   * kind wasn't registered when it was restored (#13907). The value is the
   * worktree it was docked with: `null` for none (a `scope: "project"` panel).
   * `undefined` means no dock restore is pending.
   */
  pendingDockWorktreeId?: string | null;
  /** Command to execute after shell starts (e.g., 'claude --model sonnet-4' for AI agents) */
  command?: string;
  /** Current URL for browser/dev-preview panes */
  browserUrl?: string;
  /** Navigation history for browser/dev-preview panes */
  browserHistory?: BrowserHistory;
  /** Zoom factor for browser/dev-preview panes */
  browserZoom?: number;
  /** Whether the browser console drawer is open */
  browserConsoleOpen?: boolean;
  /** Dev server status for dev-preview panels */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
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
  /** Active viewport preset for dev-preview responsive emulation */
  viewportPreset?: ViewportPresetId;
  /** Whether the active dev-preview viewport preset is rotated to landscape */
  viewportRotated?: boolean;
  /** Device-pixel-ratio override for the active dev-preview viewport preset */
  viewportDpr?: 1 | 2 | 3;
  /** Whether the dev-preview viewport is scaled to fit the available pane */
  viewportFit?: boolean;
  /** Whether the dev preview shows the worktree's resource endpoint instead of running a command */
  previewsResourceEndpoint?: boolean;
  /** Last captured dev-preview scroll position, paired with URL for stale-scroll prevention */
  devPreviewScrollPosition?: { url: string; scrollY: number };
  /** Absolute path of the file shown in a file panel */
  filePath?: string;
  /** Active view mode for a file panel */
  fileViewMode?: FileViewMode;
  /** Status a diff panel was opened against */
  fileStatus?: GitStatus;
  /** Which change set a diff panel reviews */
  diffSource?: DiffSource;
  /** Base ref for a diff panel with `diffSource: "base-branch"` */
  baseBranch?: string;
  /** Worktree-relative path selected in a file browser panel */
  browserSelectedPath?: string;
  /** Worktree-relative directories expanded in a file browser panel */
  browserExpandedPaths?: string[];
  /** Whether a file browser panel hides dot-prefixed entries */
  browserHideDotfiles?: boolean;
  /** Worktree-relative directory a file browser panel is rooted at */
  browserRootPath?: string;
  /** Whether a file browser panel's tree sidebar is collapsed (only `true` persisted) */
  browserSidebarCollapsed?: boolean;
  /** Whether a file browser panel's viewer column is collapsed (only `true` persisted) */
  browserViewerCollapsed?: boolean;
  /** Last-known tree structure of a file browser panel (#11367) */
  browserTreeSnapshot?: FileBrowserTreeSnapshot;
  /** File browser tree column width in px (only a non-default, in-range value persisted) */
  browserSidebarWidth?: number;
  /** What a file browser panel orders entries by (#11620; only a non-default value persisted) */
  browserSortKey?: FileBrowserSortKey;
  /** Direction for `browserSortKey` (only `desc` persisted) */
  browserSortDirection?: FileBrowserSortDirection;
  /**
   * Whether a file browser panel browses the view's workspace root rather than
   * its `worktreeId`, which for such a panel is grid placement only (#11489).
   * Only `true` is persisted.
   */
  browserWorkspaceRooted?: boolean;
  /** Legacy pre-file-panel field: absolute path shown in a markdown panel */
  markdownFilePath?: string;
  /** Legacy pre-file-panel field: markdown panel view mode */
  markdownViewMode?: FileViewMode;
  /** Behavior when terminal exits */
  exitBehavior?: PanelExitBehavior;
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
   * Caller-resolved launch env (preset/recipe/caller layers) captured at launch,
   * persisted so a restored session replays the same provider environment it
   * launched with rather than re-deriving it from a preset that may no longer
   * resolve (#10922). Sanitized via `sanitizeAgentEnv` on write and read.
   */
  env?: Record<string, string>;
  /** The plugin recipe step whose setting references `env` holds (#18546), only beside them. */
  settingsRecipe?: SettingsRecipeRef;
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /**
   * Which surface spawned this terminal, captured once at creation. Persisted
   * so Terminal Info can still name the origin after a restart and QuickRun
   * panes stay in Running Tasks (#12419). Absent on legacy snapshots — there
   * is no way to infer it after the fact, so those stay unattributed.
   */
  spawnedBy?: TerminalSpawnSource;
  /**
   * The scheduled run a `schedule`-spawned terminal belongs to (#15977). Read
   * back only as a pair with `spawnedBy`, through `readSpawnProvenance`.
   */
  scheduledRun?: ScheduledRunRef;
  /** Preset ID active at launch time, used to restore colored icon on reload */
  agentPresetId?: string;
  /** Preset hex color captured at launch time; fallback when preset is later deleted */
  agentPresetColor?: string;
  /** The account the pane launched on (#16040); its folder is in `env`. */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Original user-selected preset ID; immutable across fallback hops. */
  originalPresetId?: string;
  /** Whether this panel is currently running on a fallback preset. */
  isUsingFallback?: boolean;
  /** How many fallback hops have been consumed from the primary's chain. */
  fallbackChainIndex?: number;
  /**
   * Directory the pane's conversation began in, recorded only once the pane
   * runs somewhere else (#12434). Session lookup searches here.
   */
  conversationCwd?: string;
  /**
   * The config folder holding the conversation, once a switch that kept it
   * moved the pane onto another account's (#17087). Untrusted on read.
   */
  conversationStore?: ConversationStore;
  /**
   * The pane was held for recovery rather than launched (#12434), so the next
   * restore holds it again instead of starting a fresh conversation.
   */
  restoreRecovery?: PanelRestoreRecovery;
  /** How restore last rebuilt the pane (#14017). Untrusted on read — sanitized at restore. */
  restoreProvenance?: TerminalRestoreProvenance;
  /** The last agent state the host reported for the pane (#14017). Untrusted on read. */
  lastAgentObservation?: TerminalAgentObservation;
  /** What was observed when Main last stopped the pane's process (#17886). Untrusted on read. */
  stopObservation?: TerminalAgentObservation;
  /** The plugin whose `agent.launch` created the pane (#14017). */
  launchedByPluginId?: string;
  /** The launching plugin asked restore to hold the pane (#14017). */
  holdOnRestart?: true;
  /** The terminal's Scratchpad notes (#12835). Untrusted on read — sanitized at restore. */
  scratchpad?: TerminalScratchpad;
  /** The first prompt Daintree delivered to the run (#14592). Untrusted on read — sanitized at restore. */
  firstPrompt?: TerminalFirstPrompt;
  /**
   * The code a pane's process exited with on its own, while the pane still
   * shows that exit (#15941). Restore brings a pane that would relaunch no
   * agent back exited instead of starting a new process. Untrusted on read.
   */
  exitCode?: number;
  /** Last known agent state for crash recovery display */
  agentState?: AgentState;
  /** Timestamp of last agent state change */
  lastStateChange?: number;
  /** Opaque state bag for extension panels — survives the save/restore round-trip */
  extensionState?: Record<string, unknown>;
  /**
   * Which version of the owning plugin's state schema `extensionState` was
   * written against (#12280). Stamped by the host from the kind's registered
   * `stateVersion` at the moment the plugin writes, never from the plugin's own
   * patch — a plugin can only reach inside `extensionState`, so it cannot claim
   * a version its bag is not. Absent on bags written before versioning existed,
   * which read as version 0.
   *
   * Restore refuses to hand the view a bag stamped ABOVE what the installed
   * plugin declares: that is a downgrade, and the alternative to an error the
   * user can act on is the plugin quietly rewriting state it misread. The bag
   * itself is retained either way — see `decodePanelExtensionState`.
   */
  extensionStateVersion?: number;
  /**
   * Extension ID of the plugin that registered this panel's kind, if applicable.
   * Preserved across save/restore so the placeholder can name the missing plugin
   * when its registration is gone.
   */
  pluginId?: string;
  /**
   * Portable identity of a plugin-contributed panel kind: origin, manifest id
   * and bare kind id (#12280).
   *
   * `kind` alone cannot express a project-local plugin's kind portably — its
   * runtime form is `project:{projectId}/{manifestId}/{kindId}`, so persisting
   * it verbatim writes this machine's project id into the layout and every
   * plugin panel orphans the moment the layout is opened under a different
   * identity. `kind` therefore stores the project id STRIPPED — leaving the
   * dotted `{manifestId}.{kindId}`, which also keeps the missing-plugin escape
   * hatch tripping — and this ref carries what restore needs to qualify it
   * again against whichever project it is being restored into.
   *
   * Absent for built-ins, and for legacy snapshots whose `kind` still carries
   * the qualified form — `requalifyPersistedKind` migrates those on read.
   */
  kindRef?: PersistedPanelKindRef;
  /**
   * Timestamp (ms) of the last user-initiated focus on this panel. Used by
   * panel restore to promote the most-recently-active panel per worktree to
   * the priority restore tier.
   */
  lastActiveAt?: number;
  /** Legacy persisted creation timestamp (milliseconds since epoch). */
  createdAt?: number;
  // Note: Tab membership is now stored in ProjectState.tabGroups, not on terminals
}

/** @deprecated Use PanelSnapshot instead. */
export type TerminalSnapshot = PanelSnapshot;

/** Terminal layout metadata */
export interface TerminalLayout {
  /** Grid configuration (optional for future use) */
  grid?: {
    rows: number;
    cols: number;
  };
  /** Focused terminal ID */
  focusedTerminalId?: string;
  /** Maximized terminal ID */
  maximizedTerminalId?: string;
}

/** Focus panel state saved before entering focus mode */
export interface FocusPanelState {
  /** Sidebar width before focus mode */
  sidebarWidth: number;
  /** Whether diagnostics dock was open */
  diagnosticsOpen: boolean;
}

/** Per-project state snapshot */
export interface ProjectState {
  /** ID of the project this state belongs to */
  projectId: string;
  /** Active worktree ID */
  activeWorktreeId?: string;
  /** Sidebar width */
  sidebarWidth: number;
  /** Terminal snapshots */
  terminals: TerminalSnapshot[];
  /** Tab groups - explicit groups only (single panels are implicit) */
  tabGroups?: TabGroup[];
  /** Terminal layout metadata */
  terminalLayout?: TerminalLayout;
  /** Whether focus mode is active (panels collapsed for max terminal space) */
  focusMode?: boolean;
  /** Saved panel state before entering focus mode (for restoration) */
  focusPanelState?: FocusPanelState;
  /** Terminal dimensions per terminal ID (preserved across project switches) */
  terminalSizes?: Record<string, { cols: number; rows: number }>;
  /** Hybrid input bar draft text per terminal ID (preserved across project switches) */
  draftInputs?: Record<string, string>;
  /** Quick-switcher MRU list (terminal:/worktree: ids) — per-project so opening another project's view can't gut it */
  mruList?: string[];
}

/**
 * Recipe terminal type. `plugin-panel` opens one of the contributing plugin's
 * own panels (#13797) and exists only in plugin recipes: every other recipe
 * tier's sanitizer drops it.
 */
export type RecipeTerminalType = AgentId | "terminal" | "dev-preview" | "plugin-panel";

/** Whether a recipe step launches an agent rather than a shell, a dev preview or a panel. */
export function isAgentRecipeType(type: string): boolean {
  return type !== "terminal" && type !== "dev-preview" && type !== "plugin-panel";
}

/**
 * Whether a launch prompt can carry the When done instruction (#16172): text
 * for the agent to work on. An empty prompt asks nothing, and an agent CLI's
 * slash command would take the instruction as its arguments, so neither is
 * armed, as a send of either isn't (#16171).
 */
export function promptCarriesWhenDone(prompt: string | undefined): boolean {
  const trimmed = prompt?.trim() ?? "";
  return trimmed !== "" && !trimmed.startsWith("/");
}

/**
 * Whether a recipe prompt opens with a variable, so only the filled-in prompt
 * says whether {@link promptCarriesWhenDone} holds: it may fill in empty, or
 * as a path that reads as a slash command.
 */
export function promptStartsWithVariable(prompt: string | undefined): boolean {
  return prompt?.trimStart().startsWith("{{") ?? false;
}

/** A single terminal definition within a recipe */
export interface RecipeTerminal {
  /** Type of terminal to spawn */
  type: RecipeTerminalType;
  /** Custom title for this terminal (optional) */
  title?: string;
  /** Command to execute for custom terminal types (optional) */
  command?: string;
  /** Environment variables to set (optional) */
  env?: Record<string, string>;
  /** Initial prompt to send to agent terminals after boot (optional). Supports {{issue_number}}, {{issue_title}}, {{pr_number}}, {{number}}, {{worktree_path}}, {{branch_name}} variables replaced at runtime, and a plugin recipe's {{plugin.<name>}} variables. */
  initialPrompt?: string;
  /**
   * Standing instruction appended to an agent's system prompt (#13797). Plugin
   * recipes only, and substituted like `initialPrompt`.
   */
  systemPrompt?: string;
  /** The runtime panel kind a `plugin-panel` step opens, always one of its own plugin's. */
  panelKindId?: string;
  /** Handed to a `plugin-panel` step's view as `initialArgs`, or as `openRequest` to a panel it reuses. */
  panelArgs?: Record<string, unknown>;
  /** Additional CLI arguments for agent terminals (e.g., "--model sonnet"). Whitespace-separated; applied at spawn time only. */
  args?: string;
  /** Dev server command for dev-preview terminals (optional). Falls back to project devServerCommand if not set. */
  devCommand?: string;
  /** Behavior when terminal exits: "keep" preserves for review, "trash" sends to trash, "remove" deletes completely (optional, defaults to "keep") */
  exitBehavior?: PanelExitBehavior;
  /**
   * What an agent step's terminal does once its agent reports `done` (#16172):
   * the When done choice of #16171, armed on the terminal this recipe launches
   * and on no other. Absent means keep, which is never stored. Agent types only.
   */
  whenDone?: Exclude<TerminalWhenDone, "keep">;
  /** Per-panel model override captured at launch (agent types only). Transient — stripped before disk persistence. */
  agentModelId?: string;
  /** Process-level launch flags captured at launch (agent types only). Transient — stripped before disk persistence. */
  agentLaunchFlags?: string[];
  /** Clone-layout placement. Transient — stripped before disk persistence. Only "dock" is captured; absence means grid. */
  location?: "dock";
}

/** A saved terminal recipe */
export interface TerminalRecipe {
  /** Unique identifier for the recipe */
  id: string;
  /** Human-readable name for the recipe */
  name: string;
  /** Project ID this recipe belongs to; undefined means global (not tied to any project) */
  projectId?: string;
  /** Associated worktree ID (optional for worktree-specific recipes) */
  worktreeId?: string;
  /** List of terminals to spawn when recipe is executed */
  terminals: RecipeTerminal[];
  /** Timestamp when recipe was created (milliseconds since epoch) */
  createdAt: number;
  /** Whether this recipe should appear in the empty state as a primary launcher */
  showInEmptyState?: boolean;
  /** Timestamp of last run (milliseconds since epoch) */
  lastUsedAt?: number;
  /** Timestamps of recent runs for frecency scoring (capped at 20 entries) */
  usageHistory?: number[];
  /** Controls whether the linked GitHub issue is auto-assigned during quick worktree creation */
  autoAssign?: RecipeAutoAssign;
  /** Set at merge time when this recipe is shadowed by a higher-tier recipe with the same name */
  shadowedBy?: string;
  /**
   * Marks a recipe as living in `.daintree/recipes/`. Set at load time and on
   * creation of in-repo recipes. Decouples scope detection from the recipe id,
   * which is now an opaque UUID for in-repo recipes rather than a name-derived
   * `inrepo-<slug>` string (legacy ids still carry the prefix). See
   * {@link isInRepoRecipeId}.
   */
  scope?: "inrepo";
  /**
   * Where a recipe came from when it is not user-authored. Absent for every
   * user-owned recipe (global, project-local, in-repo), which is what makes
   * `projectId === undefined` a safe global inference only AFTER this field has
   * been checked — a plugin recipe also carries no `projectId` and would
   * otherwise route its writes into `GlobalFileStore` (#11860).
   *
   * Stamped exclusively by the main-process plugin recipe registry. Never
   * derived by splitting {@link TerminalRecipe.id}: a plugin id is itself
   * dotted (`publisher.name`), so the qualified id is ambiguous to a parser
   * (#10109). Stripped from every disk-loaded user tier and from
   * import/export, so a hand-edited `recipes.json` cannot impersonate a plugin.
   */
  origin?: PluginRecipeOrigin;
  /**
   * The `{{plugin.<name>}}` variables a plugin recipe declares (#13797), which
   * `host.runRecipe` may fill. Plugin recipes only.
   */
  pluginVariables?: string[];
  /**
   * The recipe's agents need its plugin's agent tools, so a launch while those
   * are off in the project is refused rather than starting without them.
   * Plugin recipes only; never grants access.
   */
  requiresAgentTools?: true;
}

/** How a recipe's `autoAssign` behaviour is spelled everywhere it is carried. */
export type RecipeAutoAssign = "always" | "never" | "prompt";

/**
 * Provenance for a plugin-contributed recipe (#11860). `pluginId` and
 * `contributionId` are stored as real fields rather than recovered from the
 * qualified id, which cannot be split unambiguously.
 */
export interface PluginRecipeOrigin {
  kind: "plugin";
  pluginId: string;
  contributionId: string;
}

/** Narrows a recipe to one contributed by a plugin. */
export function isPluginRecipe(
  recipe: TerminalRecipe
): recipe is TerminalRecipe & { origin: PluginRecipeOrigin } {
  return recipe.origin?.kind === "plugin";
}

/**
 * The user-owned half of a plugin recipe, kept in a sidecar rather than in the
 * plugin's manifest: contributed content is immutable, but every run still
 * writes frecency and the user can still pin one or change its auto-assign
 * behaviour. An absent field means "use the manifest's declared default".
 *
 * `pluginId` and `contributionId` are stored explicitly so uninstall cleanup
 * and reconciliation never have to parse the record's qualified-id key.
 */
export interface PluginRecipeMetadata {
  pluginId: string;
  contributionId: string;
  lastUsedAt?: number;
  usageHistory?: number[];
  showInEmptyState?: boolean;
  autoAssign?: RecipeAutoAssign;
}

/**
 * The user-settable half of {@link PluginRecipeMetadata}. `null` clears the
 * override and restores the manifest default; an absent key is not part of the
 * patch at all.
 */
export interface PluginRecipeMetadataPatch {
  showInEmptyState?: boolean | null;
  autoAssign?: RecipeAutoAssign | null;
}

/**
 * Describes a `.daintree/recipes/` filename collision discovered during
 * reconciliation: two distinct recipes whose names slugify to the same
 * filename. Only one can own the file, so the other cannot be promoted to the
 * shared in-repo store. Surfaced to the renderer (instead of a silent
 * `console.error`) so the user can rename one to resolve it.
 */
export interface RecipeNameCollision {
  /** The filename slug both recipes resolve to. */
  filename: string;
  /** Id of the recipe that owns the filename. */
  keptId: string;
  /** Id of the recipe that could not be promoted. */
  droppedId: string;
  /** Display name of the recipe that could not be promoted. */
  droppedName: string;
}

/** Returns the effective autoAssign mode for a recipe, defaulting to "always" for legacy recipes */
export function getAutoAssign(recipe: TerminalRecipe): RecipeAutoAssign {
  return recipe.autoAssign ?? "always";
}

/** Run command definition */
export interface RunCommand {
  /** Unique identifier for this command */
  id: string;
  /** Display name (e.g. "Dev server" or "Run Tests") */
  name: string;
  /** Command to execute (e.g. "npm run dev" or "php artisan test") */
  command: string;
  /** Optional icon name for UI display */
  icon?: string;
  /** Optional description (e.g. the script content from package.json) */
  description?: string;
  /** Preferred panel location when running this command */
  preferredLocation?: "dock" | "grid";
  /** Whether to auto-restart the command on exit */
  preferredAutoRestart?: boolean;
  /** True when the detector identified this script as the canonical dev script
   * for a known framework signature (e.g. `start` for Create React App). Lets
   * the renderer trust the upstream framework-aware ordering instead of
   * re-imposing name-only priority. */
  isFrameworkDefault?: boolean;
}

/** CopyTree context generation settings */
export interface CopyTreeSettings {
  /** Maximum total context size in bytes. Undefined falls back to CopyTree's 100MB ceiling */
  maxContextSize?: number;
  /** Per-file size gate in bytes. CopyTree's unliftable 10MB ceiling applies regardless */
  maxFileSize?: number;
  /** Character budget across all file content, not per file */
  charLimit?: number;
  /** Retention order when a budget drops files: "all" (path order) or "modified" (newest first) */
  strategy?: "all" | "modified";
  /** Glob patterns to always include, overriding excludes and the per-file size limit */
  alwaysInclude?: string[];
  /** Glob patterns to always exclude from context */
  alwaysExclude?: string[];
}

/** Resource environment configuration for remote compute hooks */
export type ResourceEnvironment = {
  /** Commands to provision the remote environment */
  provision?: string[];
  /** Commands to destroy the remote environment */
  teardown?: string[];
  /** Commands to resume a paused environment */
  resume?: string[];
  /** Commands to pause the environment without destroying */
  pause?: string[];
  /** Single command that outputs JSON with { "status": "<string>" } */
  status?: string;
  /** Command to open a shell session (ssh, docker exec, etc.) */
  connect?: string;
  /** Lucide icon name for visual identification in the UI */
  icon?: string;
};

/** Snapshot fleet scope: stores the exact pane IDs at save time. Missing IDs are silently dropped on recall. */
export interface SnapshotFleetSavedScope {
  kind: "snapshot";
  id: string;
  name: string;
  terminalIds: string[];
  createdAt: number;
  /** Timestamp of last run (milliseconds since epoch) */
  lastUsedAt?: number;
  /** Timestamps of recent runs for frecency scoring (capped at 20 entries) */
  usageHistory?: number[];
}

/** Predicate fleet scope: stores a filter rule that is re-evaluated against the current panel set on recall. */
export interface PredicateFleetSavedScope {
  kind: "predicate";
  id: string;
  name: string;
  scope: "current" | "all";
  /** "all" maps to armAll(scope); "working"/"waiting"/"finished" map to armByState(preset, scope, false). */
  stateFilter: "all" | "working" | "waiting" | "finished";
  createdAt: number;
  /** Timestamp of last run (milliseconds since epoch) */
  lastUsedAt?: number;
  /** Timestamps of recent runs for frecency scoring (capped at 20 entries) */
  usageHistory?: number[];
}

/** A saved fleet scope — a named selection persisted per-project for quick recall. */
export type FleetSavedScope = SnapshotFleetSavedScope | PredicateFleetSavedScope;

/** Per-project terminal configuration overrides */
export interface ProjectTerminalSettings {
  /** Override shell executable path */
  shell?: string;
  /** Override shell arguments (replaces default args when set) */
  shellArgs?: string[];
  /** Override default working directory for new terminals */
  defaultWorkingDirectory?: string;
  /** Override scrollback line count (100–10,000) */
  scrollbackLines?: number;
}

/**
 * Classifies how a `ProjectSettings` (or sub-field) field is persisted.
 * - `shareable`: written to `.daintree/settings.json` (committed to git, shared with teammates)
 * - `local`: persisted only in the machine-local project store, never written to the repo file
 * - `transient`: runtime-only, never persisted to disk
 *
 * The shareability tables (`PROJECT_SETTINGS_SHAREABILITY`,
 * `PROJECT_TERMINAL_SETTINGS_SHAREABILITY`) are the single source of truth — adding a new
 * field to `ProjectSettings` without classifying it here is a build error.
 */
export type FieldShareability = "shareable" | "local" | "transient";

/**
 * Shareability classification for each field of `ProjectTerminalSettings`.
 *
 * `shell` and `defaultWorkingDirectory` are both machine-local: the reader
 * (`parseTerminalSettings`) requires an absolute path, and absolute paths
 * are inherently per-machine. Teammates cannot meaningfully share either.
 */
export const PROJECT_TERMINAL_SETTINGS_SHAREABILITY = {
  shell: "local",
  shellArgs: "shareable",
  defaultWorkingDirectory: "local",
  scrollbackLines: "shareable",
} as const satisfies Record<keyof ProjectTerminalSettings, FieldShareability>;

/** Project-level settings that persist per repository */
export interface ProjectSettings {
  /** List of custom run commands for this project */
  runCommands: RunCommand[];
  /** Environment variables to set */
  environmentVariables?: Record<string, string>;
  /** List of env var keys stored separately from settings.json */
  secureEnvironmentVariables?: string[];
  /** List of env var keys found in plaintext that should be migrated */
  insecureEnvironmentVariables?: string[];
  /** List of secure keys that couldn't be decrypted */
  unresolvedSecureEnvironmentVariables?: string[];
  /** Paths to exclude from monitoring */
  excludedPaths?: string[];
  /** Raw SVG text for project icon (max 250KB, validated/sanitized) */
  projectIconSvg?: string;
  /** ID of the default recipe to run when creating new worktrees */
  defaultWorktreeRecipeId?: string;
  /** Dev server command (e.g., "npm run dev") for the toolbar button */
  devServerCommand?: string;
  /** User dismissed dev server discovery for this project (not a web project) */
  devServerDismissed?: boolean;
  /** Dev server command was auto-detected (vs manually configured) */
  devServerAutoDetected?: boolean;
  /** User dismissed cloud sync folder warning for this project */
  cloudSyncWarningDismissed?: boolean;
  /** Timeout in seconds before a slow-loading dev preview is automatically reloaded (default: 30, max: 120) */
  devServerLoadTimeout?: number;
  /** Whether to auto-inject --turbopack for Next.js 15+ projects (default: true) */
  turbopackEnabled?: boolean;
  /** CopyTree context generation configuration */
  copyTreeSettings?: CopyTreeSettings;
  /** Git initialization defaults */
  gitInitDefaults?: {
    /** Create an initial commit (default: true) */
    createInitialCommit?: boolean;
    /** Initial commit message (default: "Initial commit") */
    initialCommitMessage?: string;
    /** Create a .gitignore file (default: true) */
    createGitignore?: boolean;
    /** Gitignore template to use (default: "minimal") */
    gitignoreTemplate?: GitignoreTemplateId;
  };
  /** Preferred external editor for this project */
  preferredEditor?: EditorConfig;
  /** Preferred image viewer for this project */
  preferredImageViewer?: {
    mode: "os" | "custom";
    customCommand?: string;
  };
  /** Branch prefix mode for new worktrees */
  branchPrefixMode?: "none" | "username" | "custom";
  /** Custom branch prefix string when branchPrefixMode is "custom" (e.g., "feature/") */
  branchPrefixCustom?: string;

  /** Git remote name to use for forge integration (defaults to "origin") */
  forgeRemote?: string;
  /**
   * @deprecated Use `forgeRemote` instead. Kept for one-cycle migration of existing project files.
   * Normalized to `forgeRemote` on read by the project settings codec.
   */
  githubRemote?: string;
  /**
   * Pinned forge provider for this project. When set, overrides hostname auto-detection
   * for forge integrations. `null` (or absent) = auto-detect. Stores the bare `contribution.id` of a
   * provider registered via the forge provider registry.
   */
  forgeProviderOverride?: string | null;
  /**
   * Provider serving this project's issues when it isn't the code forge
   * (#13700) — an issues-only tracker paired with the forge that keeps PRs and
   * CI. Canonical `{pluginId}.{contributionId}` id. `null` (or absent) = the
   * code forge serves issues too. A set id that no longer names an enabled
   * issues provider leaves the project with no issues provider rather than
   * falling back to the code forge's.
   */
  issueProviderOverride?: string | null;
  /** Per-project worktree path pattern override (uses global default when unset) */
  worktreePathPattern?: string;
  /** Saved fleet scopes for quick arm/recall */
  fleetSavedScopes?: FleetSavedScope[];
  /** Per-project terminal configuration overrides */
  terminalSettings?: ProjectTerminalSettings;
  /** Per-project notification overrides */
  notificationOverrides?: Partial<NotificationSettings>;
  /** @deprecated Use resourceEnvironments instead. Kept for migration only. */
  resourceEnvironment?: ResourceEnvironment;
  /** Named resource environment configurations for remote compute hooks */
  resourceEnvironments?: Record<string, ResourceEnvironment>;
  /** Name of the currently active resource environment (defaults to "default") */
  activeResourceEnvironment?: string;
  /** Default worktree mode for new worktrees ("local" or an environment key from resourceEnvironments) */
  defaultWorktreeMode?: string;
  /** Hostnames the user approved for the browser panel beyond the implicit local/private allow-list */
  browserAllowedHosts?: string[];
  /**
   * The project's dictation vocabulary, oldest first. Main owns every write
   * (the `voiceDictionary` project operations); a settings save keeps what is
   * stored rather than the copy it carries.
   */
  voiceDictionary?: VoiceDictionaryEntry[];
  /**
   * This project's own links, in order. Main owns every write
   * (`project-links:change`); a settings save keeps what is stored rather
   * than the copy it carries. Stored as `portalLinks` before #17243.
   */
  links?: ProjectLink[];
  /**
   * Daintree MCP tool set exposed to agents launched in this project's worktrees.
   * - `off` (default): no MCP server injected
   * - `core`: orchestration — create worktrees, launch agents, prompt, read, wait on, move and close the terminals the agent's own session opened, and read issues and PRs
   * - `full`: core + recipes, workflows, project checks, git activity, context tools, and diagnostics
   */
  daintreeMcpTier?: DaintreeMcpTier;
  /**
   * Whether an agent pane at the `full` tier runs the destructive actions its
   * tier permits without the confirmation dialog. Independent of the tier so no
   * tier skips a confirm on its own; a project stored at the pre-split `system`
   * tier, which auto-confirmed, reads as `true` until the user changes it. A
   * force delete that would discard changes still asks for the typed name.
   */
  daintreeMcpSkipConfirmations?: boolean;
  /**
   * Remove this project's worktrees once their PR has merged (#17321): standing
   * consent, given in Project Settings and nowhere else, to removals that lose
   * nothing. Only `true` turns it on. Written through its own setter, so a
   * whole-settings save keeps what is stored and no agent can change it.
   */
  removeMergedWorktrees?: boolean;
  /**
   * @deprecated Use `daintreeMcpTier` instead. Kept for one-cycle migration of existing project files.
   * `true` migrates to `core` on read; `false`/undefined migrates to `off`.
   */
  exposeDaintreeMcpToAgents?: boolean;
}

/**
 * Shareability classification for each field of `ProjectSettings`.
 *
 * The `satisfies Record<keyof ProjectSettings, FieldShareability>` constraint makes adding
 * a new `ProjectSettings` field without a classification entry a compile-time error.
 *
 * `terminalSettings` is marked `shareable` because it contains shareable sub-fields; the
 * nested object is filtered through `PROJECT_TERMINAL_SETTINGS_SHAREABILITY` by the writer.
 */
export const PROJECT_SETTINGS_SHAREABILITY = {
  runCommands: "shareable",
  environmentVariables: "local",
  secureEnvironmentVariables: "local",
  insecureEnvironmentVariables: "transient",
  unresolvedSecureEnvironmentVariables: "transient",
  excludedPaths: "shareable",
  projectIconSvg: "local",
  defaultWorktreeRecipeId: "local",
  devServerCommand: "shareable",
  devServerDismissed: "local",
  devServerAutoDetected: "local",
  cloudSyncWarningDismissed: "local",
  devServerLoadTimeout: "shareable",
  turbopackEnabled: "shareable",
  copyTreeSettings: "shareable",
  gitInitDefaults: "local",
  preferredEditor: "local",
  preferredImageViewer: "local",
  branchPrefixMode: "local",
  branchPrefixCustom: "local",
  forgeRemote: "local",
  githubRemote: "local",
  forgeProviderOverride: "local",
  issueProviderOverride: "local",
  worktreePathPattern: "shareable",
  fleetSavedScopes: "local",
  terminalSettings: "shareable",
  notificationOverrides: "local",
  resourceEnvironment: "local",
  resourceEnvironments: "local",
  activeResourceEnvironment: "local",
  defaultWorktreeMode: "local",
  browserAllowedHosts: "local",
  voiceDictionary: "shareable",
  links: "local",
  daintreeMcpTier: "local",
  daintreeMcpSkipConfirmations: "local",
  removeMergedWorktrees: "local",
  exposeDaintreeMcpToAgents: "local",
} as const satisfies Record<keyof ProjectSettings, FieldShareability>;

/**
 * Whether a `ProjectSettings` field may cross an agent-facing boundary (the
 * `project.getSettings` action, which is reachable from every MCP tier).
 *
 * This is a disclosure policy and is deliberately separate from
 * `PROJECT_SETTINGS_SHAREABILITY`, which is a persistence policy: `local` does
 * not imply secret, and `shareable` does not imply safe to hand an agent.
 */
export type ProjectSettingsAgentExposure = "exposed" | "internal";

/**
 * Disclosure classification for each field of `ProjectSettings`.
 *
 * The `satisfies Record<keyof ProjectSettings, ...>` constraint makes adding a new
 * `ProjectSettings` field without classifying it a compile-time error, so the agent
 * surface cannot widen by accident. Classify new fields `internal` unless an agent
 * can genuinely act on them.
 *
 * `internal` covers four kinds of field:
 * - Secrets and bulk data: the environment-variable maps (`getProjectSettings` resolves
 *   secure storage into `environmentVariables` in plaintext) and `projectIconSvg` (250KB
 *   of markup). `resourceEnvironments` joins them because it stores raw provisioning and
 *   `connect` shell strings that routinely embed credentials.
 * - Access-control state: `daintreeMcpTier` and `daintreeMcpSkipConfirmations` (`project.saveSettings` already strips them from
 *   writes to block self-elevation; it should not be readable either) and
 *   `browserAllowedHosts`, which is the browser panel's approval list.
 * - Renderer-only UI state: dismissal flags, editor/viewer preferences, saved fleet scopes.
 * - Fields with an agent surface of their own: `links`, read and changed through the
 *   `project.links.*` actions, which hold the Assistant to the links it added.
 * - Deprecated aliases normalized away on read.
 *
 * Accepted residual exposure: `runCommands`, `devServerCommand` and `terminalSettings`
 * carry user-authored command strings, which a user *could* have inlined a credential
 * into (`API_TOKEN=… npm run dev`). They stay `exposed` because they are the operational
 * core of this surface — the "runner config" the action exists to report — and unlike
 * `resourceEnvironments` they describe local repo commands rather than remote access.
 */
export const PROJECT_SETTINGS_AGENT_EXPOSURE = {
  runCommands: "exposed",
  environmentVariables: "internal",
  secureEnvironmentVariables: "internal",
  insecureEnvironmentVariables: "internal",
  unresolvedSecureEnvironmentVariables: "internal",
  excludedPaths: "exposed",
  projectIconSvg: "internal",
  defaultWorktreeRecipeId: "exposed",
  devServerCommand: "exposed",
  devServerDismissed: "internal",
  devServerAutoDetected: "internal",
  cloudSyncWarningDismissed: "internal",
  devServerLoadTimeout: "exposed",
  turbopackEnabled: "exposed",
  copyTreeSettings: "exposed",
  gitInitDefaults: "internal",
  preferredEditor: "internal",
  preferredImageViewer: "internal",
  branchPrefixMode: "exposed",
  branchPrefixCustom: "exposed",
  forgeRemote: "exposed",
  githubRemote: "internal",
  forgeProviderOverride: "exposed",
  issueProviderOverride: "exposed",
  worktreePathPattern: "exposed",
  fleetSavedScopes: "internal",
  terminalSettings: "exposed",
  notificationOverrides: "exposed",
  resourceEnvironment: "internal",
  resourceEnvironments: "internal",
  activeResourceEnvironment: "exposed",
  defaultWorktreeMode: "exposed",
  browserAllowedHosts: "internal",
  voiceDictionary: "internal",
  links: "internal",
  daintreeMcpTier: "internal",
  daintreeMcpSkipConfirmations: "internal",
  removeMergedWorktrees: "internal",
  exposeDaintreeMcpToAgents: "internal",
} as const satisfies Record<keyof ProjectSettings, ProjectSettingsAgentExposure>;

/**
 * Keys of `ProjectSettings` classified `exposed` in `PROJECT_SETTINGS_AGENT_EXPOSURE`.
 *
 * The `-?` is load-bearing: most `ProjectSettings` fields are optional, and indexing a
 * mapped type that preserves optionality would union `undefined` into the key type.
 */
export type AgentVisibleProjectSettingsKey = {
  [K in keyof ProjectSettings]-?: (typeof PROJECT_SETTINGS_AGENT_EXPOSURE)[K] extends "exposed"
    ? K
    : never;
}[keyof ProjectSettings];

/** The subset of `ProjectSettings` an agent-facing surface may return. */
export type AgentVisibleProjectSettings = Pick<ProjectSettings, AgentVisibleProjectSettingsKey>;

/**
 * Fields of a `RunCommand` an agent-facing surface may see.
 *
 * `runCommands` needs its own pass because the settings codec keeps each entry whole
 * after checking only `id` and `command`, so an entry persisted with extra keys would
 * otherwise ride along inside an `exposed` field.
 */
const AGENT_VISIBLE_RUN_COMMAND_FIELDS = {
  id: (v: unknown) => typeof v === "string",
  name: (v: unknown) => typeof v === "string",
  command: (v: unknown) => typeof v === "string",
  icon: (v: unknown) => typeof v === "string",
  description: (v: unknown) => typeof v === "string",
  preferredLocation: (v: unknown) => v === "dock" || v === "grid",
  preferredAutoRestart: (v: unknown) => typeof v === "boolean",
  isFrameworkDefault: (v: unknown) => typeof v === "boolean",
} as const satisfies Record<keyof RunCommand, (value: unknown) => boolean>;

/**
 * Project one run command, dropping any value whose type doesn't match.
 *
 * The type check is not belt-and-braces: nothing below this point enforces it.
 * `decode` in `projectSettingsCodec` keeps an entry whole once `id` and
 * `command` are strings, and the agent-callable `project.saveSettings` types
 * `runCommands` as `z.array(z.unknown())`, so a persisted row can carry
 * `preferredLocation: "sidebar"` or a numeric `name` from an agent write, a
 * legacy file, or a hand edit. Since `ActionService.dispatch` parses results
 * against `resultSchema` (#11539), forwarding one of those would fail
 * `project.getSettings` outright for that project — permanently, since the bad
 * value is on disk. Dropping the field degrades the row instead.
 */
function pickAgentVisibleRunCommand(command: RunCommand): RunCommand {
  const visible: Partial<Record<keyof RunCommand, unknown>> = {};
  for (const [key, isValid] of Object.entries(AGENT_VISIBLE_RUN_COMMAND_FIELDS) as Array<
    [keyof RunCommand, (value: unknown) => boolean]
  >) {
    const value = command[key];
    if (value === undefined || !isValid(value)) continue;
    visible[key] = value;
  }
  return visible as RunCommand;
}

/**
 * Build a fresh, agent-safe view of a project's settings.
 *
 * Iterating the classification table rather than the input object is what makes this
 * fail closed: a key present at runtime but absent from the table (a field added to the
 * persisted payload, or anything a caller tacked on) is dropped rather than forwarded.
 *
 * Always returns a new object — callers hand this the renderer's cached settings value,
 * so filtering in place would corrupt the cache every other consumer reads.
 *
 * `runCommands` is always present, matching both `ProjectSettings` and the schema
 * `project.getSettings` advertises; a nullish or malformed payload yields an empty list
 * rather than an absent key.
 */
export function pickAgentVisibleProjectSettings(
  settings: ProjectSettings | null | undefined
): AgentVisibleProjectSettings {
  const visible: Partial<Record<keyof ProjectSettings, unknown>> = {};
  for (const key of Object.keys(PROJECT_SETTINGS_AGENT_EXPOSURE) as Array<keyof ProjectSettings>) {
    if (PROJECT_SETTINGS_AGENT_EXPOSURE[key] !== "exposed") continue;
    const value = settings?.[key];
    if (value === undefined) continue;
    // Widening assignment: `value` came straight off `settings[key]`, so the key and
    // value types line up per-iteration — the cast is the loop's genericity concession,
    // matching `ProjectIdentityFiles.writeInRepoSettings`.
    visible[key] = value;
  }
  const runCommands = settings?.runCommands;
  visible.runCommands = Array.isArray(runCommands)
    ? runCommands
        // `id` and `command` are the two fields the advertised shape requires,
        // so a row missing either is dropped rather than emitted incomplete —
        // one unusable row costs less than failing the whole read.
        .filter(
          (c) =>
            c !== null &&
            typeof c === "object" &&
            typeof (c as RunCommand).id === "string" &&
            typeof (c as RunCommand).command === "string"
        )
        .map(pickAgentVisibleRunCommand)
    : [];
  return visible as AgentVisibleProjectSettings;
}

/** Daintree MCP tool set exposed to agents in a project. */
export type DaintreeMcpTier = "off" | "core" | "full";

/**
 * Map a stored tier onto the current enum. The pre-split ladder values are
 * read in place — `workbench` and `action` become `core`, `system` becomes
 * `full` — so a project file written by an older build keeps working without a
 * rewrite. Anything unrecognised is `null`.
 */
export function normalizeDaintreeMcpTier(value: unknown): DaintreeMcpTier | null {
  switch (value) {
    case "off":
    case "core":
    case "full":
      return value;
    case "workbench":
    case "action":
      return "core";
    case "system":
      return "full";
    default:
      return null;
  }
}

/** Resolve the stored tier, or the legacy boolean field, into the current enum. */
export function resolveDaintreeMcpTier(settings: {
  daintreeMcpTier?: unknown;
  exposeDaintreeMcpToAgents?: boolean;
}): DaintreeMcpTier {
  const tier = normalizeDaintreeMcpTier(settings.daintreeMcpTier);
  if (tier !== null) return tier;
  if (settings.exposeDaintreeMcpToAgents === true) return "core";
  return "off";
}
