import type { AgentPresetSource } from "../utils/agentPresets.js";
import type {
  PanelKind,
  PanelLocation,
  PanelExitBehavior,
  PanelTitleMode,
  ViewportPresetId,
  FileViewMode,
  DiffSource,
  FileBrowserSortDirection,
  FileBrowserSortKey,
  FileBrowserTreeSnapshot,
  SessionLostReason,
  PanelRestoreRecovery,
  TerminalAgentObservation,
  TerminalRestoreProvenance,
  TerminalScratchpad,
  TerminalFirstPrompt,
} from "./panel.js";
import type { GitStatus, GitDiffSide, DiffChangeSetEntry } from "./git.js";
import type { BrowserHistory } from "./browser.js";
import type { AgentState, AgentId, ApprovalKind, WaitingReason } from "./agent.js";
import type { UpdateInstalledObservation } from "./ipc/agent.js";
import type {
  ConversationStore,
  SettingsRecipeRef,
  TerminalSpawnSource,
  AddPanelFocusPolicy,
  ScheduledRunRef,
} from "./panel.js";
import type { ActionContext } from "./actions.js";
import type { TerminalGeometry } from "./terminal.js";

/** Fields shared by all panel creation requests */
export interface AddPanelOptionsBase {
  kind?: PanelKind;
  title?: string;
  /** How the title is owned. Absent defaults to "default". */
  titleMode?: PanelTitleMode;
  /** The emoji the person gave this panel as a persona (#16213); absent when none. Display only. */
  displayEmoji?: string;
  /** The agent's last observed title, as the host holds it, for a pane rebuilt while its agent runs. */
  lastObservedTitle?: string;
  worktreeId?: string;
  /**
   * How `worktreeId` was determined: `"explicit"` (caller/user chose it, the
   * default when omitted) or `"inferred"` (derived from cwd prefix matching —
   * orphan reconnects, journal resume). Recorded in the lifecycle ledger,
   * whose invariant is that inferred attribution never overwrites a differing
   * explicit one.
   */
  worktreeIdSource?: "explicit" | "inferred";
  cwd?: string;
  location?: PanelLocation;
  /**
   * Restore target for a panel created with `location: "background"`
   * (default grid). Ignored for any other location.
   */
  backgroundRestoreLocation?: "grid" | "dock";
  /**
   * Set while a plugin panel the user docked sits in the grid only because its
   * kind wasn't registered when it was restored (#13907). The value is the
   * worktree it was docked with: `null` for none (a `scope: "project"` panel).
   * `undefined` means no dock restore is pending.
   */
  pendingDockWorktreeId?: string | null;
  /**
   * Opt-in placement hint: land the new panel immediately after this one
   * instead of at the end. Resolved against live store state at commit time,
   * never precomputed as a numeric index — `addPanel` has async gaps (agent
   * settings IPC, project-store resolution) during which the source can be
   * reordered, re-homed, or trashed.
   *
   * Honored only when the source shares the new panel's rendered scope
   * (`panelMatchesWorktreeScope` at the resolved grid/dock location). A source
   * in an explicit tab group anchors to that group's rendered slot — its
   * earliest member — because both grid and dock emit a group at that position;
   * anchoring to a later member would drop the copy past the panels rendered in
   * between. The copy stays ungrouped either way: joining the source's group is
   * `addTabForPanel`'s job, not this hint's.
   *
   * Falls back to the ordinary append whenever the hint can't be honored
   * (absent, out of scope, source gone) and is ignored inside hydration/spawn
   * batches, whose `panelIds` append is deferred to flush.
   */
  insertAfterId?: string;
  /** If provided, request a stable ID when spawning a new backend process */
  requestedId?: string;
  /** If provided, reconnect to existing backend process instead of spawning */
  existingId?: string;
  /** Opaque state bag for extension panels — survives the save/restore round-trip */
  extensionState?: Record<string, unknown>;
  /**
   * Version {@link extensionState} was written against, carried in from a
   * restored snapshot (#12280). Omitted when spawning fresh — `addPanel` stamps
   * the registered kind's current `stateVersion` instead, because a bag built
   * from spawn arguments is by definition current.
   */
  extensionStateVersion?: number;
  /**
   * Extension ID of the plugin that registered this panel's kind, if applicable.
   * Preserved across save/restore so the placeholder can name the missing plugin
   * when its registration is gone.
   */
  pluginId?: string;
  /** Origin that spawned this terminal */
  spawnedBy?: TerminalSpawnSource;
  /** See `PtyPanelData.scheduledRun`. Only a trusted scheduled launch sets it. */
  scheduledRun?: ScheduledRunRef;
  /**
   * Focus policy for the new panel. `"auto"` (default) suppresses focus change
   * only when the assistant has keyboard focus. `"preserve"` always keeps focus
   * where it is (MCP spawns, background batch operations). `"take"` always
   * advances focus to the new panel regardless of context.
   */
  focusPolicy?: AddPanelFocusPolicy;
  /** Bypass rate limiter during session restore (consumes main-process quota) */
  restore?: boolean;
  /** Opaque admission group shared by PTY panels from one bounded recipe operation. */
  spawnBatchId?: string;
  /** Total PTY panels declared by that recipe operation, potentially across worktrees. */
  spawnBatchSize?: number;
  /** Bypass panel limit checks (used during hydration/state restoration) */
  bypassLimits?: boolean;
  /**
   * When true, the panel is excluded from persisted layout snapshots and from
   * user-visible terminal surfaces, and is never rehydrated on app restart. Use
   * for ad-hoc panels whose lifetime is bound to a transient UI surface (e.g.
   * the Daintree assistant in the dock). Independent of `removeOnExit`.
   */
  excludeFromPersistence?: boolean;
  /**
   * When true, the panel is removed immediately when its PTY exits instead of
   * being retained under the trash TTL. Independent of `excludeFromPersistence`.
   */
  removeOnExit?: boolean;
  /**
   * When the panel's *resolved* `location` is `"dock"`, atomically set it as
   * the open dock panel in the same `set()` that commits `panelsById`/
   * `panelIds`. Eliminates the create-then-activate race where the watchdog
   * effect can see `activeDockTerminalId` set across a microtask boundary
   * from the panel commit.
   *
   * Note: location can resolve to `"dock"` even when caller requested
   * `"grid"` if the grid is at capacity (auto-dock). In that case the flag
   * still fires; pass `false` if you specifically want grid-only activation
   * to be skipped on auto-dock.
   *
   * Ignored during hydration batches.
   */
  activateDockOnCreate?: boolean;
  /**
   * Keep the current fullscreen view when this panel lands in the grid and takes
   * focus. Only for callers that immediately fold the new panel into the group
   * that is *already* maximized — the tab-strip "+" adds the panel first and
   * groups it second, so at commit time it isn't a member yet and would
   * otherwise look like a plain new grid cell (#11060).
   *
   * Not a background-spawn switch: a caller that simply doesn't want to disturb
   * the user wants `focusPolicy: "preserve"`, which suppresses focus and leaves
   * maximize untouched on its own.
   */
  preserveMaximize?: boolean;
  // --- PTY-related fields (optional on all types, only used by PTY panel kinds) ---
  shell?: string;
  command?: string;
  /**
   * Launch hint — agent this terminal was launched to run. Not identity.
   * Drives nothing UI-facing. See `docs/architecture/terminal-identity.md`.
   */
  launchAgentId?: AgentId;
  agentState?: AgentState;
  /** Why the agent is waiting, restored from the backend snapshot on reconnect. Only meaningful when `agentState` is "waiting". */
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  /** Store command on instance but don't execute it on spawn */
  skipCommandExecution?: boolean;
  /** Restore input lock state (read-only monitor mode) */
  isInputLocked?: boolean;
  /** Environment variables to set for this terminal */
  env?: Record<string, string>;
  /** Behavior when terminal exits */
  exitBehavior?: PanelExitBehavior;
  /** Captured agent session ID from graceful shutdown (used for session resume) */
  agentSessionId?: string;
  /**
   * Handback code minted for an `agent.launch` prompt (#12488), handed to the
   * spawn and never stored on the panel — a restart does not re-ask.
   */
  handbackCode?: string;
  /**
   * A recipe step's When done (#16172), with `handbackCode` naming the request
   * its launch prompt carries. Handed to the spawn and never stored on the
   * panel, so only this launch is armed.
   */
  whenDone?: "background" | "close";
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
   * the plugin's settings with `${settings:…}` (#18546). Main resolves them
   * against that recipe at every spawn, so `env` holds only the references.
   */
  settingsRecipe?: SettingsRecipeRef;
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /** Sticky "runtime agent ever detected" flag, rehydrated from backend during reconnect. */
  everDetectedAgent?: boolean;
  /**
   * Observed respawn count for the live PTY (#12535). Absent when unobserved —
   * never read absence as zero.
   */
  agentIncarnation?: number;
  /** The host's update-installed observation at hydration time (#17905). */
  updateInstalled?: UpdateInstalledObservation;
  /** Runtime-detected agent identity at hydration time; cleared when the agent exits. Rehydrated from backend reconnect payload. */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, etc.) at hydration time; cleared when the process exits. */
  detectedProcessId?: string;
  /** Preset ID selected at launch time for per-panel preset selection */
  agentPresetId?: string;
  /** Preset brand color (hex) captured at launch time, for the panel's own mark */
  agentPresetColor?: string;
  /** Where an assistant launch's preset is defined (#18600), which its conversation is held to. */
  agentPresetSource?: AgentPresetSource;
  /** The account the launch runs on (#16040); its folder is in `env`. */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Original user-selected preset ID; immutable across fallback hops. */
  originalPresetId?: string;
  /** Whether this panel is currently running on a fallback preset. */
  isUsingFallback?: boolean;
  /** Chain index consumed so far from the primary preset's fallback list. */
  fallbackChainIndex?: number;
  /**
   * PTY-only, transient. Set when session restore fell through to a fresh
   * agent launch because no resume command was usable — either none was
   * available (neither exact-session nor resume-latest), or resume-latest was
   * suppressed because a sibling pane owns this agent+cwd's single slot
   * (#11461) — so the prior conversation is unreachable for this pane. The
   * value names which of those it was (#12182).
   * Drives the "Session no longer reachable" restart banner, and doubles as the
   * "not yet acknowledged" gate: dismissing the banner consumes this flag
   * (#11589), as does the next restart. Never persisted — see
   * `serializePtyPanel` (intentionally omitted).
   */
  sessionLostOnRestore?: SessionLostReason;
  /** PTY-only. Where the conversation began, when the pane runs elsewhere (#12434). */
  conversationCwd?: string;
  /**
   * PTY-only. The config folder holding the conversation `agentSessionId`
   * resumes, when the launch env points at another (#17087).
   */
  conversationStore?: ConversationStore;
  /**
   * PTY-only. The launch promised the conversation in `agentSessionId`: one
   * the spawn can't find is refused, never started afresh under its id. Handed
   * to the spawn and never stored on the panel.
   */
  exactResume?: true;
  /**
   * PTY-only. Commit the pane held for recovery (#12434): no startup slot, no
   * prewarm, no spawn. See `PtyPanelData.restoreRecovery`.
   */
  restoreRecovery?: PanelRestoreRecovery;
  /**
   * PTY-only. This launch replaces a pane held for recovery under the same
   * `requestedId`. The replacement is dropped when that pane was closed, or
   * already launched, while this call was awaiting — a late click must never
   * resurrect a pane or start a second process in it.
   */
  replacesRestoreRecovery?: boolean;
  /**
   * PTY-only. This launch replaces, under the same `requestedId`, a pane whose
   * terminal its host lost (#14184), and names the restart key the pane was
   * lost under. Dropped when the pane has since been restarted, closed or
   * seen to exit: someone got there first.
   */
  replacesLostTerminal?: number;
  /**
   * PTY-only. Restore of a pane whose process had exited with this code
   * (#15941): the pane commits exited, as the exit left it, and nothing is
   * spawned until the user restarts it. With `existingId`, the host record it
   * reattaches to has no process left. Ignored for a hold.
   */
  restoredExitCode?: number;
  /** PTY-only. See `PtyPanelData.restoreProvenance`. */
  restoreProvenance?: TerminalRestoreProvenance;
  /** PTY-only. See `PtyPanelData.lastAgentObservation`. */
  lastAgentObservation?: TerminalAgentObservation;
  /** PTY-only, and only for a pane restore holds. See `PtyPanelData.stopObservation`. */
  stopObservation?: TerminalAgentObservation;
  /** PTY-only. See `PtyPanelData.launchedByPluginId`. */
  launchedByPluginId?: string;
  /** PTY-only. See `PtyPanelData.holdOnRestart`. */
  holdOnRestart?: true;
  /**
   * PTY-only. The terminal's Scratchpad (#12835), carried by restore. A live
   * panel's own notes outrank this when the call lands on an existing record.
   */
  scratchpad?: TerminalScratchpad;
  /**
   * PTY-only. The first prompt a run already has (#14592), carried by restore,
   * a resume or a rollback. A live panel's own record outranks this when the
   * call lands on an existing record.
   */
  firstPrompt?: TerminalFirstPrompt;
  /**
   * PTY-only. The first prompt this launch hands its agent (#14592), recorded
   * on the pane only once its process starts, so a launch that never starts
   * claims nothing.
   */
  launchPrompt?: TerminalFirstPrompt;
  /**
   * User-initiated focus timestamp from the saved snapshot, propagated
   * from the hydration boundary (`statePatcher.ts:buildArgsFor*` →
   * `sanitizeLastActiveAt`) to the live panel. Read by
   * `useAppHydration`'s post-hydration focus picker so the active
   * worktree's most-recently-focused panel wins the boot pick (#9933).
   * Not used for fresh spawns — only hydration paths set it.
   */
  lastActiveAt?: number;
  /**
   * Launch-time `ActionContext` snapshot, captured synchronously by the caller
   * when it initiates the launch. Threaded to `terminal.spawn`, where an agent
   * pane's workspace binding replays it (#12486) so its MCP tool dispatch
   * targets the worktree/terminal focused at launch even if focus later
   * changes. The help-session launch path captures its own snapshot via
   * `help.provisionSession` instead.
   */
  actionContext?: ActionContext;
  /**
   * Grid this PTY panel is known to already be on, supplied by hydration from
   * the persisted `terminalSizes` entry. Used as the xterm CONSTRUCTOR size so a
   * restored pane is born on its real grid.
   *
   * A restored pane in a non-selected worktree is prewarmed but never attached,
   * so nothing ever fits it, yet it stays content-live and parses whatever the
   * surviving PTY streams. Born at xterm's 80×24 default it commits every
   * cursor-addressed repaint from a ~200-column agent into an 80-column grid,
   * and the damage is real cell data that no later fit or Redraw can undo
   * (#11718). Renderer-side only: the PTY it reconnects to is already on this
   * grid, so nothing on this path may resize it.
   *
   * Transient — hydration-only, never persisted, and never a reason to move a
   * surviving PTY. A real fit supersedes it normally once the pane attaches.
   */
  initialTerminalGeometry?: TerminalGeometry;
}

/**
 * Options for creating a terminal panel.
 *
 * A "Claude terminal" is just a terminal with `launchAgentId: "claude"` and
 * `command: "claude"`; there is no separate panel kind. See
 * `docs/architecture/terminal-identity.md`.
 */
export interface TerminalPanelOptions extends AddPanelOptionsBase {
  kind?: "terminal";
}

/** Options for creating a browser panel */
export interface BrowserPanelOptions extends AddPanelOptionsBase {
  kind: "browser";
  /** Initial URL for the browser pane */
  browserUrl?: string;
  /** Navigation history */
  browserHistory?: BrowserHistory;
  /** Zoom factor */
  browserZoom?: number;
  /** Whether the browser console drawer is open */
  browserConsoleOpen?: boolean;
}

/** Options for creating a dev-preview panel */
export interface DevPreviewPanelOptions extends AddPanelOptionsBase {
  kind: "dev-preview";
  /** Dev server command (e.g., 'npm run dev') */
  devCommand?: string;
  /** Current URL for the preview browser */
  browserUrl?: string;
  /** Navigation history for the preview browser */
  browserHistory?: BrowserHistory;
  /** Zoom factor for the preview browser */
  browserZoom?: number;
  /** Dev server status */
  devServerStatus?: "stopped" | "starting" | "installing" | "running" | "error";
  /** Dev server URL */
  devServerUrl?: string;
  /** Dev server error */
  devServerError?: { type: string; message: string };
  /** Terminal ID associated with dev server */
  devServerTerminalId?: string;
  /** Whether the dev-preview console drawer is open */
  devPreviewConsoleOpen?: boolean;
  /** Active dev-preview console drawer tab ("output" = PTY, "console" = guest-page console) */
  devPreviewConsoleTab?: "output" | "console" | "diagnostics";
  /** Active viewport preset for responsive emulation (undefined = fill) */
  viewportPreset?: ViewportPresetId;
  /** Whether the active viewport preset is rotated to landscape */
  viewportRotated?: boolean;
  /** Device-pixel-ratio override for the active viewport preset */
  viewportDpr?: 1 | 2 | 3;
  /** Whether the viewport is scaled to fit the available pane */
  viewportFit?: boolean;
  /** Preview the worktree's resource environment endpoint instead of running devCommand */
  previewsResourceEndpoint?: boolean;
  /** Last captured scroll position, paired with URL for stale-scroll prevention */
  devPreviewScrollPosition?: { url: string; scrollY: number };
}

/**
 * Options for creating a review panel. Mounts the worktree's Review & Commit
 * surface in a grid cell or as a dialog. `worktreeId` from `AddPanelOptionsBase`
 * is the sole persisted binding — the worktree path is resolved at render time
 * from the worktree store. Both fields below are open-time hints; neither is
 * persisted.
 */
export interface ReviewPanelOptions extends AddPanelOptionsBase {
  kind: "review";
  /**
   * Commit message to seed the composer with on first open. Open-time hint;
   * never persisted. Must carry no fallback — see `ReviewPanelData` (#7884).
   */
  initialCommitMessage?: string;
  /** Stage all unstaged files on open when nothing is staged. Open-time hint. */
  autoStageOnOpen?: boolean;
  /** Open straight into the "Since review" view. Open-time hint. */
  initialMode?: "since-review";
}

/** Options for creating a file viewer panel */
export interface FilePanelOptions extends AddPanelOptionsBase {
  kind: "file";
  /** Absolute path of the file to view */
  filePath?: string;
  /** Initial view mode; defaults to "source" (rendered applies to Markdown and HTML) */
  fileViewMode?: FileViewMode;
  /** 1-based line to scroll to on first render. Open-time hint; never persisted. */
  initialLine?: number;
  /** Explicit containment root for every read of the file; see `FilePanelData`. Never persisted. */
  fileContainmentRoot?: string;
  /** The editor Edit mode opens with; see `FilePanelData`. Never persisted. */
  fileEditorChoice?: string;
}

/**
 * Options for creating a file browser panel. Everything is optional — the
 * browser only needs the `worktreeId` from `AddPanelOptionsBase` to open on a
 * worktree root, and the rest are seeds for restoring a remembered view.
 */
export interface FileBrowserPanelOptions extends AddPanelOptionsBase {
  kind: "file-browser";
  /** Worktree-relative path to select on open */
  browserSelectedPath?: string;
  /** Worktree-relative directory paths to expand on open */
  browserExpandedPaths?: string[];
  /** Whether dot-prefixed entries start hidden; defaults to false (dotfiles visible) */
  browserHideDotfiles?: boolean;
  /** Worktree-relative directory to root the tree at; "" or absent = worktree root */
  browserRootPath?: string;
  /** Whether the tree sidebar starts collapsed; absent or false = open */
  browserSidebarCollapsed?: boolean;
  /** Whether the viewer column starts collapsed; absent or false = open (#11496) */
  browserViewerCollapsed?: boolean;
  /** Last-known tree structure to paint before the first live listing (#11367) */
  browserTreeSnapshot?: FileBrowserTreeSnapshot;
  /** Tree column width in px to restore; absent or 288 = the default width */
  browserSidebarWidth?: number;
  /**
   * Restores a workspace-rooted panel whose `worktreeId` is grid placement
   * only (#11489). On a fresh open it is the absence of `worktreeId` that
   * decides this, so openers never pass it.
   */
  browserWorkspaceRooted?: boolean;
  /**
   * Order to restore the tree and folder listing in (#11620); absent = the
   * `name`/`asc` default. Present here, not just on the panel record, because
   * restoring a panel goes snapshot → deserializer → *these options* →
   * `createFileBrowserDefaults`, and a field this type does not name is
   * dropped on that last hop no matter how faithfully it was persisted.
   */
  browserSortKey?: FileBrowserSortKey;
  /** Direction for `browserSortKey`; absent = `asc`. */
  browserSortDirection?: FileBrowserSortDirection;
}

/**
 * Options for creating a diff panel. `filePath` is worktree-relative (the
 * worktree root comes from `worktreeId`) so a worktree move can't strand the
 * panel on a dead absolute path. The change set is not passed in — the panel
 * derives it live from the worktree store using `diffSource`.
 */
export interface DiffPanelOptions extends AddPanelOptionsBase {
  kind: "diff";
  /** Worktree-relative path of the file to diff */
  filePath?: string;
  /** Status the diff is opened against; defaults to "modified" */
  fileStatus?: GitStatus;
  /** Which change set to review; defaults to "working-tree" */
  diffSource?: DiffSource;
  /** Base ref, required when `diffSource` is "base-branch" */
  baseBranch?: string;
  /**
   * Files the review workspace steps through. Runtime-only; the opener keeps
   * it current via `setDiffPanelChangeSet` for as long as the panel is open.
   */
  changeSet?: DiffChangeSetEntry[];
  /**
   * `changeSet` entry the panel opens on, by its Viewed key and, with
   * `fileSide`, its side. Pass both whenever the set can list one file twice
   * (partial staging): the twins share path, status and key and differ only by
   * side. Runtime-only, like the set itself.
   */
  viewedKey?: string;
  fileSide?: GitDiffSide;
}

/**
 * Options for extension-provided panel kinds.
 *
 * NOTE: intentionally excluded from the `AddPanelOptions` union below. Including
 * `kind: string & {}` as a union member defeats discriminated-union narrowing
 * for built-in kinds (any literal string satisfies `string & {}`, so TypeScript
 * silently picks this variant and skips the stricter built-in shapes). Extensions
 * that need to spawn panels with a custom kind should widen via an explicit cast
 * at their integration boundary.
 */
export interface ExtensionPanelOptions extends AddPanelOptionsBase {
  kind: string & {};
}

/** Discriminated union of all built-in panel creation option types */
export type AddPanelOptions =
  | TerminalPanelOptions
  | BrowserPanelOptions
  | DevPreviewPanelOptions
  | ReviewPanelOptions
  | FilePanelOptions
  | FileBrowserPanelOptions
  | DiffPanelOptions;
