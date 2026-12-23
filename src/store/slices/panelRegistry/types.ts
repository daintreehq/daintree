import type { StoreApi } from "zustand";
import type {
  AgentState,
  AgentStateChangeTrigger,
  PersistableFlowStatus,
  TerminalRuntimeStatus,
  SpawnError,
  TerminalReconnectError,
  TerminalScrollbackRestoreError,
  TabGroup,
  TabGroupLocation,
  BrowserHistory,
  AddPanelOptions,
} from "@/types";
import type { PanelInstance, PanelWorktreeMoveNotice } from "@shared/types/panel";
import type { UpdateInstalledObservation } from "@shared/types/ipc/agent";
import type { PanelLimitSnapshot } from "@/store/panelLimitStore";

export type { AddPanelOptions };

/**
 * Options accepted by `restartTerminal`. Opaque defaults match existing
 * behaviour; flags are opt-in for specific callers whose intent differs from
 * the standard graceful-restart flow.
 */
/** The account a switch moves a pane to: its folder and the variable that carries it. `null` is the default login. */
export type AccountSwitchTarget = { id: string; envVar: string; configDir: string } | null;

export interface RestartTerminalOptions {
  /**
   * When `false`, suppresses session continuity from the kill: the session id
   * captured by the graceful shutdown is discarded and the "resume the most
   * recent session" fallback is skipped even if the agent declares
   * `resumeLatestArgs`. Used by `UpdateCwdDialog`, where the cwd has changed
   * under the panel and a fresh launch is the intent — silently resuming a
   * session scoped to the old directory would mask the change. A session id
   * already stored on the panel still resumes exactly (pre-existing contract;
   * the update-cwd flow relies on it).
   * Defaults to `true` (resume enabled).
   */
  allowResumeLatest?: boolean;
  /**
   * Relaunch the pane's launch agent into exactly this conversation, even when
   * the agent has already quit to the shell — the one case a demoted pane
   * restarts as its agent rather than a plain shell (#5764). Used to reopen
   * the conversation a launched run ended without (#13226). Ignored for a pane
   * with no launch agent.
   */
  resumeSessionId?: string;
  /**
   * Relaunch the pane's launch agent into a new conversation, even when the
   * agent has already quit to the shell (#18552): the way on from a
   * conversation the CLI couldn't find. The pane keeps its name, worktree and
   * launch settings. Ignored alongside `resumeSessionId`.
   */
  startNewConversation?: boolean;
  /**
   * Start the agent this once even if plugin tools it requires aren't ready
   * (#14096). The user's explicit choice from the refusal banner; never stored.
   */
  allowMissingPluginTools?: boolean;
  /**
   * Start in the pane's `cwd` as it stands, even when it lies in a worktree
   * other than the one the pane is filed under (#14954). For `UpdateCwdDialog`,
   * where the user has just picked that folder; an ordinary restart moves the
   * pane into its own worktree.
   */
  keepCwd?: boolean;
}

export interface PresetRespawnOptions {
  /**
   * Relaunch the pane's conversation by its id under the new preset, rather
   * than a new one (#16045). Refused before anything is torn down for an agent
   * whose CLI refusal Daintree can't recognise, and after the teardown when no
   * id turned up: never quietly a new conversation.
   */
  keepConversation?: boolean;
}

export interface OwnFallbackStepOptions extends PresetRespawnOptions {
  /** When the call asking for the move gave up (#17917): nothing starts after it. */
  deadlineAt?: number;
}

export interface PresetRespawnResult {
  success: boolean;
  error?: string;
  /**
   * The move wasn't the pane's next own fallback step (#17917), and nothing
   * was changed: the caller asks the person instead.
   */
  needsConfirmation?: boolean;
  /**
   * An assistant's hop that claimed the pane and then failed (#17917): the
   * tick authorized it, and the old process may already have been ended.
   */
  admitted?: boolean;
  /** The conversation the relaunch asked the CLI to reopen, when it kept one. */
  resumedSessionId?: string;
}

export interface TrashedTerminalGroupMetadata {
  panelIds: string[];
  activeTabId: string;
  location: TabGroupLocation;
  worktreeId: string | null;
}

export interface TrashedTerminal {
  id: string;
  expiresAt: number;
  originalLocation: "dock" | "grid";
  /** Shared ID for panels trashed together as a group */
  groupRestoreId?: string;
  /** Replicated on every member of a trashed group, holds metadata for recreation */
  groupMetadata?: TrashedTerminalGroupMetadata;
}

export interface BackgroundedTerminal {
  id: string;
  originalLocation: "dock" | "grid";
  /** Shared ID for panels backgrounded together as a group */
  groupRestoreId?: string;
  /** Replicated on every member of a backgrounded group, holds metadata for recreation */
  groupMetadata?: TrashedTerminalGroupMetadata;
}

/**
 * Opaque token returned by `beginHydrationBatch`. Callers must pass the same token
 * to `flushHydrationBatch` so a stale batch from a cancelled hydration cannot be
 * flushed by a later, unrelated caller.
 */
export type HydrationBatchToken = symbol;

export interface PanelMoveOptions {
  /** Defaults to true: a grouped panel moves with its whole group. */
  moveGroup?: boolean;
}

export interface PanelRegistrySlice {
  panelsById: Record<string, PanelInstance>;
  panelIds: string[];
  /**
   * Per-worktree panel id buckets, maintained at write time (add/remove/transfer)
   * so per-row selectors can scope work to one worktree's panels in O(1) without
   * scanning all `panelIds` on every per-terminal field tick. Bucket key for
   * panels with no worktree is the literal "__none__". See issue #7451.
   */
  panelIdsByWorktreeId: Record<string, string[]>;
  trashedTerminals: Map<string, TrashedTerminal>;
  backgroundedTerminals: Map<string, BackgroundedTerminal>;
  /** Explicit tab group storage - single source of truth for tab membership and order */
  tabGroups: Map<string, TabGroup>;

  addPanel: (options: AddPanelOptions, commit?: AddPanelCommitOptions) => Promise<string | null>;
  /**
   * Hydration-only: collect subsequent `addPanel` mutations into one batched commit
   * instead of applying each individually. Every `addPanel` between begin and flush
   * still returns its final id and runs per-panel side effects, but store mutations
   * are deferred until `flushHydrationBatch` fires exactly one `set()` +
   * `saveNormalized()` for all collected panels. Collapses an N-panel restore phase
   * from N re-renders into 1.
   */
  beginHydrationBatch: () => HydrationBatchToken;
  /** Apply all panels collected since `beginHydrationBatch` in a single `set()` call. */
  flushHydrationBatch: (token: HydrationBatchToken) => void;
  /**
   * Recipe/worktree spawn variant of {@link beginHydrationBatch}. Reuses the same
   * single-commit machinery so an N-panel recipe run collapses to one `panelIds`
   * render (one CSS Grid reflow) instead of N. Unlike hydration, it refuses to
   * supersede an already-active batch (returns `null`) because recipe runs can
   * overlap; a `null` token is a safe no-op at flush time. See issue #9165.
   */
  beginSpawnBatch: () => HydrationBatchToken | null;
  /** Apply all panels collected since `beginSpawnBatch` in a single `set()`. No-op for a `null` token. */
  flushSpawnBatch: (token: HydrationBatchToken | null) => void;
  /**
   * Remove a panel and its backing resources. `backendAlreadyClosed` skips ONLY
   * the redundant backend `terminal.kill` — used by Bookmark and close (#11288),
   * where main's prepareBookmark already gracefully shut the agent down. All
   * renderer cleanup (ledger close, xterm disposal, store/tab-group removal,
   * middleware) still runs, and skipping the second kill avoids racing a
   * same-id successor that may have respawned during capture.
   */
  removePanel: (id: string, options?: { backendAlreadyClosed?: boolean }) => void;
  emptyTrash: (ids: string[]) => void;
  /**
   * Rename a panel. `source` is the ownership rung doing the write: `"user"`
   * (default — inline editors, rename dialog) locks the title as
   * `titleMode: "user"`; `"automation"` (MCP/assistant `terminal.rename`)
   * writes `titleMode: "custom"` and is a no-op against a user lock. An empty
   * `newTitle` resets to the identity-derived default and unlocks.
   */
  updateTitle: (id: string, newTitle: string, source?: "user" | "automation") => void;
  /**
   * Give a panel a persona emoji (#16213), or none with `undefined`. Display
   * only and apart from the title, so neither one resets the other.
   */
  setDisplayEmoji: (id: string, emoji: string | undefined) => void;
  updateLastObservedTitle: (id: string, title: string) => void;
  updateAgentState: (
    id: string,
    agentState: AgentState,
    error?: string,
    lastStateChange?: number,
    trigger?: AgentStateChangeTrigger,
    confidence?: number,
    waitingReason?: import("@shared/types/agent.js").WaitingReason,
    sessionCost?: number,
    sessionTokens?: number,
    approvalKind?: import("@shared/types/agent.js").ApprovalKind
  ) => void;
  /**
   * Record a state the host reported without showing it: the pane keeps an
   * overlay (directing) on screen, but the report still bounds what may follow
   * and is what the next restore calls last seen.
   */
  noteAgentObservation: (id: string, agentState: AgentState, at: number) => void;
  /**
   * Copy the host's count of agent sessions in a terminal, down as well as up.
   * Written before the state it came with, by the live listener and by resync
   * alike, so the pane never names the wrong session beside that state.
   */
  setAgentIncarnation: (id: string, agentIncarnation: number) => void;
  /**
   * Copy the host's update-installed observation for a terminal (#17905);
   * undefined clears it. Written by the live listener and by resync alike.
   */
  setUpdateInstalled: (id: string, updateInstalled: UpdateInstalledObservation | undefined) => void;
  updateActivity: (
    id: string,
    headline: string,
    status: "working" | "waiting" | "success" | "failure",
    type: "interactive" | "background" | "idle",
    lastCommand?: string
  ) => void;
  updateLastCommand: (id: string, lastCommand: string) => void;
  updateVisibility: (id: string, isVisible: boolean) => void;
  /**
   * Stamp `lastActiveAt = Date.now()` on the panel. Called from user-intent
   * focus paths (`setFocused`, `activateTerminal`, `openDockTerminal`) so
   * panel restore can promote the most-recently-active panel per worktree
   * to the priority tier. Idempotent on missing panels.
   */
  stampLastActive: (id: string) => void;
  getTerminal: (id: string) => PanelInstance | undefined;

  /** `moveGroup: false` moves only this panel, detaching it from its tab group. */
  moveTerminalToDock: (id: string, options?: PanelMoveOptions) => void;
  moveTerminalToGrid: (id: string, options?: PanelMoveOptions) => boolean;
  /**
   * Promote a `location: "dialog"` panel into the grid, keeping the same panel
   * id so the content the user is already reading carries over intact.
   *
   * Distinct from `moveTerminalToGrid`, which is a pure layout move with no
   * admission check (#8805 removed the grid's fit cap). A dialog panel was
   * never counted against the panel limit, so promoting it genuinely admits a
   * new panel — this re-checks the hard ceiling and clears the ephemeral
   * `excludeFromPersistence` flag in the same atomic commit.
   *
   * Returns false (leaving state untouched) if the panel is missing, is not a
   * dialog panel, or the hard limit is already reached.
   */
  promoteDialogPanelToGrid: (id: string) => boolean;
  toggleTerminalLocation: (id: string) => void;

  /**
   * Move a panel to the trash and tell the PTY host. `hostTrashed` is for a
   * terminal main has already trashed on the host: the pane follows without a
   * second host trash, which after an Undo elsewhere would trash it again.
   */
  trashPanel: (id: string, options?: { hostTrashed?: boolean }) => void;
  /** Trash all panels in a group together, storing group metadata for restoration */
  trashPanelGroup: (panelId: string) => void;
  /**
   * Bring a panel back from the trash and tell the PTY host. `hostRestored` is
   * for a terminal main has already restored on the host: the pane follows
   * without a second host restore, which could undo a trash made since.
   * `keepFocus` leaves focus where it is, for a restore made while an overlay
   * holds the keyboard: the pane comes back without taking it from behind.
   */
  restoreTerminal: (
    id: string,
    targetWorktreeId?: string,
    options?: { hostRestored?: boolean; keepFocus?: boolean }
  ) => void;
  /** Restore all panels with the given groupRestoreId, recreating the tab group */
  restoreTrashedGroup: (groupRestoreId: string, targetWorktreeId?: string) => void;
  markAsTrashed: (id: string, expiresAt: number, originalLocation: "dock" | "grid") => void;
  markAsRestored: (id: string) => void;
  isInTrash: (id: string) => boolean;

  backgroundTerminal: (id: string) => void;
  /** Background all panels in a group together, storing group metadata for restoration */
  backgroundPanelGroup: (panelId: string) => void;
  restoreBackgroundTerminal: (id: string, targetWorktreeId?: string) => void;
  /** Restore all panels with the given groupRestoreId, recreating the tab group */
  restoreBackgroundGroup: (groupRestoreId: string, targetWorktreeId?: string) => void;
  isInBackground: (id: string) => boolean;

  reorderTerminals: (
    fromIndex: number,
    toIndex: number,
    location?: "grid" | "dock",
    worktreeId?: string | null
  ) => void;
  moveTerminalToPosition: (
    id: string,
    toIndex: number,
    location: "grid" | "dock",
    worktreeId?: string | null
  ) => void;
  restoreTerminalOrder: (orderedIds: string[]) => void;

  restartTerminal: (id: string, options?: RestartTerminalOptions) => Promise<void>;
  clearTerminalError: (id: string) => void;
  updateTerminalCwd: (id: string, cwd: string) => void;
  /**
   * Settle where a pane held for recovery will run (#12434): moved onto a
   * worktree (`cwd` is its path), or kept in the folder it was launched in (no
   * `cwd`). Clears `awaitingDestination`; the hold itself stays until the user
   * picks a conversation or starts a new one.
   */
  confirmRestoreRecoveryDestination: (id: string, cwd?: string) => void;
  moveTerminalToWorktree: (id: string, worktreeId: string) => void;
  /**
   * Create a worktree and file this panel under it. The process is never
   * restarted: relabelling is instant and the running agent is told where to go
   * by the pane's own banner, if the user asks for it (#11853).
   */
  moveToNewWorktree: (id: string) => void;
  /**
   * Raise or clear this pane's "your agent is still in the old worktree" prompt
   * (#11853). Pass `undefined` to clear — telling the agent and dismissing are
   * the same store write, because nothing should mark the panel afterwards.
   * Never persisted: the notice is a prompt to act on now, not durable consent.
   */
  setWorktreeMoveNotice: (id: string, notice: PanelWorktreeMoveNotice | undefined) => void;
  updateFlowStatus: (id: string, status: PersistableFlowStatus, timestamp: number) => void;
  setRuntimeStatus: (id: string, status: TerminalRuntimeStatus) => void;
  setInputLocked: (id: string, locked: boolean) => void;
  toggleInputLocked: (id: string) => void;
  /**
   * Set or clear the launching plugin's request that restore hold this pane
   * (#14017). Takes effect from the next restore; a pane already held stays
   * held either way. Ownership is the caller's to check.
   */
  setHoldOnRestart: (id: string, hold: boolean) => void;
  /**
   * Kill the current PTY and respawn it in the same panel slot using a
   * different preset. Fires as part of the fallback chain when a preset's
   * provider is unavailable. A new conversation unless `keepConversation`
   * (#16045): only a usage-limit hop on a preset that opted in asks for it.
   */
  activateFallbackPreset: (
    id: string,
    nextPresetId: string,
    originalPresetId: string,
    options?: PresetRespawnOptions
  ) => Promise<PresetRespawnResult>;
  /**
   * Respawn an agent pane in place on another preset of the same agent
   * (#13746). A new conversation by default: a session stored under one
   * preset's config folder usually can't be found from another's.
   * `keepConversation` (#16045) asks the CLI to reopen the same one instead.
   * The chosen preset becomes the pane's own — fallback marking is reset — and
   * its env replaces the saved launch layer so a cold restore comes back on it.
   */
  restartTerminalOnPreset: (
    id: string,
    presetId: string,
    options?: PresetRespawnOptions
  ) => Promise<PresetRespawnResult>;
  /**
   * Hop a pane to `presetId` as a usage-limit hop would, keeping its root and
   * advancing its index, only when that is the next step of the chain on one
   * of the person's own presets it walks (#17917). Any other move changes
   * nothing and reports `needsConfirmation`.
   */
  restartTerminalOnOwnFallbackStep: (
    id: string,
    presetId: string,
    options?: OwnFallbackStepOptions
  ) => Promise<PresetRespawnResult>;
  /**
   * Respawn an agent pane in place on another account (#16040), keeping its
   * preset, model and flags. A new conversation by default: a session stored
   * in one account's folder usually can't be found from another's.
   * `keepConversation` (#16135) asks the CLI to reopen the same one instead.
   * `null` is the CLI's default login. The account's folder replaces the one
   * in the saved launch layer so a cold restore comes back on it.
   */
  restartTerminalOnAccount: (
    id: string,
    account: AccountSwitchTarget,
    options?: PresetRespawnOptions
  ) => Promise<PresetRespawnResult>;
  /** Open a terminal's Scratchpad column (#12835), or expand a collapsed one. */
  showScratchpad: (id: string) => void;
  /** Collapse the Scratchpad; an empty one is removed instead. */
  collapseScratchpad: (id: string) => void;
  setScratchpadContent: (id: string, content: string) => void;
  setScratchpadWidth: (id: string, width: number) => void;
  /** Give notes to a terminal that has none — for a pane that replaces another. */
  seedScratchpad: (
    id: string,
    scratchpad: import("@shared/types/panel.js").TerminalScratchpad
  ) => void;
  setBrowserUrl: (id: string, url: string) => void;
  setBrowserHistory: (id: string, history: BrowserHistory) => void;
  setBrowserZoom: (id: string, zoom: number) => void;
  setBrowserConsoleOpen: (id: string, isOpen: boolean) => void;
  setDevPreviewConsoleOpen: (id: string, isOpen: boolean) => void;
  setDevPreviewConsoleTab: (id: string, tab: "output" | "console" | "diagnostics") => void;
  showDevPreviewOutput: (id: string) => void;
  setViewportPreset: (
    id: string,
    preset: import("@shared/types/panel.js").ViewportPresetId | undefined
  ) => void;
  setViewportRotated: (id: string, rotated: boolean) => void;
  setViewportDpr: (id: string, dpr: 1 | 2 | 3) => void;
  setViewportFit: (id: string, fit: boolean) => void;
  /** Give a dev preview its own command, which wins over the project default. */
  setDevPreviewCommand: (id: string, command: string) => void;
  setDevPreviewScrollPosition: (
    id: string,
    position: { url: string; scrollY: number } | undefined
  ) => void;
  /**
   * Swap a file panel's file; `viewMode`, when given, is written with it in one
   * update, and `null` leaves the new file's mode unset for the pane to decide.
   */
  setFilePanelPath: (
    id: string,
    filePath: string,
    viewMode?: import("@shared/types/panel.js").FileViewMode | null
  ) => void;
  setFileViewMode: (id: string, viewMode: import("@shared/types/panel.js").FileViewMode) => void;
  /** Pin the editor a file panel's Edit mode opens with, as an "Edit with…" answer. */
  setFileEditorChoice: (id: string, choice: string) => void;
  /**
   * Merge a patch into a plugin panel's `extensionState` — the write half of
   * the bag its view reads as `PanelViewProps.initialArgs`. No-op for a
   * built-in kind, which has its own typed setters.
   *
   * Returns whether the state is now what the caller asked for — `false` when
   * the update was rejected (unknown panel, not plugin-owned, over the size
   * cap, or not JSON round-trippable), `true` when it was applied or was
   * already stored.
   */
  setPanelExtensionState: (id: string, patch: Record<string, unknown>) => boolean;
  /**
   * Replace the one `extensionState` key an external MCP client owns (#12340).
   *
   * The counterpart to `setPanelExtensionState`, and deliberately not a
   * relaxation of it: the two policies are disjoint, differing in who may
   * write, what they may write, and whether the state version moves. This one
   * reaches only built-in terminals, only under
   * `MCP_CLIENT_METADATA_KEY`, and never restamps `extensionStateVersion` —
   * the caller has written nothing the panel's own schema describes.
   *
   * `null` deletes the key. Everything else in the bag is preserved, so a
   * terminal's `presetEnv` survives the write.
   */
  setPanelClientMetadata: (
    id: string,
    value: Record<string, unknown> | null
  ) =>
    | { ok: true; changed: boolean }
    | {
        ok: false;
        reason: import("@shared/utils/mcpClientMetadata.js").ClientMetadataRejection;
      };
  setDiffPanelFile: (
    id: string,
    filePath: string,
    fileStatus: import("@shared/types/git.js").GitStatus,
    viewedKey?: string,
    fileSide?: import("@shared/types/git.js").GitDiffSide
  ) => void;
  setDiffPanelChangeSet: (
    id: string,
    changeSet: import("@shared/types/git.js").DiffChangeSetEntry[]
  ) => void;
  setFileBrowserView: (id: string, patch: import("./fileBrowser.js").FileBrowserViewPatch) => void;
  setDevServerState: (
    id: string,
    status: "stopped" | "starting" | "installing" | "running" | "error",
    url: string | null,
    error: { type: string; message: string } | null,
    terminalId: string | null
  ) => void;
  setSpawnError: (id: string, error: SpawnError) => void;
  clearSpawnError: (id: string) => void;
  setReconnectError: (id: string, error: TerminalReconnectError) => void;
  clearReconnectError: (id: string) => void;
  setScrollbackRestoreError: (id: string, error: TerminalScrollbackRestoreError) => void;
  clearScrollbackRestoreError: (id: string) => void;
  /** Renderer attach failure (#11776) — the pane cannot paint at all. */
  setTerminalAttachError: (id: string, error: string) => void;
  clearTerminalAttachError: (id: string) => void;
  /**
   * Acknowledge the "Session no longer reachable" signal for one panel by
   * clearing `sessionLostOnRestore` (issue #11589). Lives in the store rather
   * than component state so the acknowledgement survives the unmount a
   * worktree switch causes.
   */
  dismissSessionLost: (id: string) => void;
  /**
   * Hide the "running full-screen" notice for the rest of this panel's life
   * (#16357). Kept on the panel, not in component state, so the grid dropping
   * the pane on a worktree switch cannot bring the notice back.
   */
  dismissAltScreenNotice: (id: string) => void;
  /**
   * Acknowledge the session-lost signal on every PTY panel carrying it, across
   * all worktrees in this project view (issue #11589). Scoping to the active
   * worktree would leave banners waiting behind a worktree switch — the exact
   * behaviour this fixes.
   */
  dismissAllSessionLost: () => void;

  // Tab grouping methods - TabGroup is the single source of truth
  /** Get all panels in a group, ordered by group's panelIds array. Location param is deprecated. */
  getTabGroupPanels: (groupId: string, location?: TabGroupLocation) => PanelInstance[];
  /** Get all tab groups for a location/worktree */
  getTabGroups: (location: TabGroupLocation, worktreeId?: string) => TabGroup[];
  /** Get the group a panel belongs to, if any */
  getPanelGroup: (panelId: string) => TabGroup | undefined;
  /** Create a new tab group with initial panels */
  createTabGroup: (
    location: TabGroupLocation,
    worktreeId: string | undefined,
    panelIds: string[],
    activeTabId?: string
  ) => string;
  /** Add a panel to an existing group at optional index. Returns true if the panel is a member after the call, false if the add was rejected (missing group/panel, worktree mismatch). */
  addPanelToGroup: (groupId: string, panelId: string, index?: number) => boolean;
  /** Remove a panel from its group (group deleted if only 1 panel remains) */
  removePanelFromGroup: (panelId: string) => void;
  /** Reorder panels within a group */
  reorderPanelsInGroup: (groupId: string, panelIds: string[]) => void;
  /** Delete a tab group (panels become ungrouped) */
  deleteTabGroup: (groupId: string) => void;
  /** Move an entire tab group to a new location (grid/dock), updating all member panels */
  moveTabGroupToLocation: (groupId: string, location: TabGroupLocation) => boolean;
  /** Move an entire tab group to a new worktree, updating all member panels */
  moveTabGroupToWorktree: (groupId: string, worktreeId: string) => boolean;
  /** Reorder tab groups within a location. Moves all panels in each group together. */
  reorderTabGroups: (
    fromGroupIndex: number,
    toGroupIndex: number,
    location: TabGroupLocation,
    worktreeId?: string | null
  ) => void;
  /** Set the active tab for a tab group (single source of truth) */
  setActiveTab: (groupId: string, panelId: string) => void;
  /** Get the active tab ID for a tab group, returns null if not found */
  getActiveTabId: (groupId: string) => string | null;
  /** Hydrate tab groups from persisted state, sanitizing invalid data */
  hydrateTabGroups: (tabGroups: TabGroup[], options?: { skipPersist?: boolean }) => void;
  /** @deprecated Use createTabGroup/addPanelToGroup instead */
  setTabGroupInfo: (
    id: string,
    tabGroupId: string | undefined,
    orderInGroup: number | undefined
  ) => void;
}

export type PanelRegistryMiddleware = {
  onTerminalRemoved?: (
    id: string,
    removedIndex: number,
    remainingIds: string[],
    removedTerminal: PanelInstance | undefined
  ) => void;
};

export type PanelRegistryStoreApi = StoreApi<PanelRegistrySlice>;

/** Renderer-internal extras for the store wrapper's call into the registry. */
export interface AddPanelCommitOptions {
  /**
   * Focus the new panel in the same `set()` that adds it, when it lands in the
   * grid. Focusing in a follow-up `set()` after the registry returns costs a
   * second full grid render before the new pane's first frame.
   */
  focus?: {
    previousFocusedId: string | null;
    /**
     * Re-checked inside the commit: the add awaits before committing, and a
     * panel maximized in that gap must keep focus until the wrapper leaves
     * fullscreen.
     */
    stillApplies: () => boolean;
  };
  /**
   * Told when this call is refused at the hard panel limit, with the count and
   * limits the refusal was judged on. The return value alone is `null` for
   * several unrelated reasons, so a caller that must report why reads it here.
   */
  onLimitRefused?: (snapshot: PanelLimitSnapshot) => void;
}
