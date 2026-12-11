import type { AgentSettingsEntry, StagingStatus, TabGroup, WorktreeSnapshot } from "@shared/types";
import { getNarrowPanel } from "./slices/panelRegistry/selectors";

// Carrier element from the legacy `panelsById` shape, sourced through
// `getNarrowPanel`'s parameter so this file doesn't import the deprecated
// `TerminalInstance` alias by name. The carrier itself flips to
// `PanelInstance` in #8957 step 5; this alias auto-resolves through.
type CarrierPanel = Parameters<typeof getNarrowPanel>[0][string];

export interface PanelStoreSnapshot {
  panelsById: Record<string, CarrierPanel>;
  panelIds: string[];
  tabGroups: Map<string, TabGroup>;
}

export interface WorktreeSelectionSnapshot {
  activeWorktreeId: string | null;
  /** Durable selection that should round-trip across project switches (#9512). */
  restoreWorktreeId: string | null;
  /**
   * Worktrees that are gone but still hold surviving panels on a sidebar row
   * (#11232). Exposed because these ids are destinations nothing should be
   * moved TO: the row's cleanup sweep trashes whatever it holds, so a panel
   * relocated onto one is scheduled for death (#11911).
   *
   * Optional so a harness that only cares about selection can keep supplying
   * the two ids. Absent reads as "no rows", which is the pre-#11911 behavior.
   */
  deletedWorktreeIds?: ReadonlySet<string>;
}

/** What Daintree has observed of a worktree's files, for Viewed marks to compare against. */
export interface ViewedMarkSources {
  /** The current project view's worktrees, or `null` when no view store is mounted. */
  worktrees: ReadonlyMap<string, WorktreeSnapshot> | null;
  /** The last accepted staging read for the worktree, or `null` when there is none. */
  stagingStatus: StagingStatus | null;
}

let _getPanelStoreState: (() => PanelStoreSnapshot) | null = null;
let _getWorktreeSelectionState: (() => WorktreeSelectionSnapshot) | null = null;
let _getWorktreeIdSet: (() => Set<string> | null) | null = null;
let _getWorktreeGitDirById: ((worktreeId: string) => string | undefined) | null = null;
let _getWorktreePathIndex: (() => ReadonlyMap<string, string> | null) | null = null;
let _getProjectPathIndex: (() => ReadonlyMap<string, string> | null) | null = null;
let _isCurrentProjectAwaitingClone: (() => boolean) | null = null;
let _getCurrentProjectId: (() => string | null) | null = null;
let _getViewedMarkSources: ((worktreePath: string) => ViewedMarkSources) | null = null;
let _setPanelExtensionState: ((panelId: string, patch: Record<string, unknown>) => boolean) | null =
  null;
let _setPanelTitle: ((panelId: string, title: string) => void) | null = null;
let _clearPanelStoreForSwitch: ((options?: { destroyInstances?: boolean }) => void) | null = null;
let _clearFleetArming: (() => void) | null = null;
let _getFleetArmedIds: (() => Set<string>) | null = null;
let _getFleetLastArmedId: (() => string | null) | null = null;
let _getAgentSettingsEntry: ((agentId: string) => AgentSettingsEntry | undefined) | null = null;
let _exitProjectHome: (() => void) | null = null;
let _isProjectHomePresented: (() => boolean) | null = null;
let _panelMaximize: { isMaximized: () => boolean; exit: () => void } | null = null;

let _getGlobalSkipPermissions: (() => boolean) | null = null;

export function setGlobalSkipPermissionsAccessor(getter: () => boolean): void {
  _getGlobalSkipPermissions = getter;
}

/**
 * This view's global "Skip permission prompts", or `null` when the agent
 * settings store isn't mounted. Lets the preset restart hold an assistant's
 * unasked move (#17917) to what this view knows now.
 */
export function getGlobalSkipPermissionsSnapshot(): boolean | null {
  return _getGlobalSkipPermissions?.() ?? null;
}

export function setAgentSettingsEntryAccessor(
  getter: (agentId: string) => AgentSettingsEntry | undefined
): void {
  _getAgentSettingsEntry = getter;
}

/**
 * The persisted per-agent settings entry, or `null` when the agent settings
 * store is not mounted. Lets controllers that launch agents outside the normal
 * panel path (help sessions) honour per-agent launch choices without importing
 * the store module at eval.
 */
export function getAgentSettingsEntrySnapshot(agentId: string): AgentSettingsEntry | null {
  return _getAgentSettingsEntry?.(agentId) ?? null;
}

export function setPanelStoreAccessor(getter: () => PanelStoreSnapshot): void {
  _getPanelStoreState = getter;
}

export function getPanelStoreSnapshot(): PanelStoreSnapshot | null {
  return _getPanelStoreState?.() ?? null;
}

export function setWorktreeSelectionAccessor(getter: () => WorktreeSelectionSnapshot): void {
  _getWorktreeSelectionState = getter;
}

export function getWorktreeSelectionSnapshot(): WorktreeSelectionSnapshot | null {
  return _getWorktreeSelectionState?.() ?? null;
}

export function setWorktreeIdSetAccessor(getter: () => Set<string> | null): void {
  _getWorktreeIdSet = getter;
}

/**
 * The set of worktree IDs known to the current project view, or `null` when no
 * view store is mounted (validation should be skipped). Lets the outgoing-state
 * builder drop a stale restore target that no longer exists (#9512).
 */
export function getWorktreeIdSet(): Set<string> | null {
  return _getWorktreeIdSet?.() ?? null;
}

export function setWorktreeGitDirAccessor(
  getter: (worktreeId: string) => string | undefined
): void {
  _getWorktreeGitDirById = getter;
}

/**
 * The stable `.git/worktrees/<name>` handle for a worktree in the current view,
 * or `undefined` when unknown / no view store is mounted. Persisted with each
 * panel so restore can survive a worktree path change (#11388).
 */
export function getWorktreeGitDirById(worktreeId: string): string | undefined {
  return _getWorktreeGitDirById?.(worktreeId);
}

export function setWorktreePathIndexAccessor(
  getter: () => ReadonlyMap<string, string> | null
): void {
  _getWorktreePathIndex = getter;
}

/**
 * Worktree id → absolute worktree path for the current project view, or `null`
 * when no view store is mounted. Backs the shared location-argument resolver
 * (#11543) so an action can accept either `worktreeId` or `worktreePath` and
 * hand its IPC whichever half that call actually needs.
 */
export function getWorktreePathIndex(): ReadonlyMap<string, string> | null {
  return _getWorktreePathIndex?.() ?? null;
}

export function setViewedMarkSourcesAccessor(
  getter: (worktreePath: string) => ViewedMarkSources
): void {
  _getViewedMarkSources = getter;
}

/** `null` until registered; Viewed marks then keep no baseline and never lapse. */
export function getViewedMarkSources(worktreePath: string): ViewedMarkSources | null {
  return _getViewedMarkSources?.(worktreePath) ?? null;
}

export function setProjectPathIndexAccessor(
  getter: () => ReadonlyMap<string, string> | null
): void {
  _getProjectPathIndex = getter;
}

/**
 * Project id → absolute project path, or `null` when the project store has not
 * loaded. Lets the shared location resolver turn an explicit `projectId` into
 * the path a project-scoped IPC needs, so naming a NON-active project actually
 * targets it instead of silently falling back to the active one (#11543).
 */
export function getProjectPathIndex(): ReadonlyMap<string, string> | null {
  return _getProjectPathIndex?.() ?? null;
}

/**
 * Lets a plugin panel's view persist state onto its panel record without the
 * plugin view host importing the panel store.
 *
 * The indirection is not ceremony: `PluginViewHost` is imported by a component
 * test that stubs the panel graph, and a static store import there drags the
 * client and service modules in behind it. Routing through the accessor keeps
 * the host a leaf, which is the same reason every other cross-store read in the
 * renderer goes through this module.
 */
export function setCurrentProjectIdAccessor(getter: () => string | null): void {
  _getCurrentProjectId = getter;
}

/** The id of the project this view shows; `null` until the project store registers and loads. */
export function getCurrentProjectId(): string | null {
  return _getCurrentProjectId?.() ?? null;
}

export function setCurrentProjectAwaitingCloneAccessor(getter: () => boolean): void {
  _isCurrentProjectAwaitingClone = getter;
}

/**
 * Whether this view's project has no checkout yet because its clone is running
 * or ended without one (#16352). `false` until the project store registers.
 */
export function isCurrentProjectAwaitingClone(): boolean {
  return _isCurrentProjectAwaitingClone?.() ?? false;
}

export function setPanelExtensionStateAccessor(
  setter: (panelId: string, patch: Record<string, unknown>) => boolean
): void {
  _setPanelExtensionState = setter;
}

/**
 * Returns whether the state is now what the caller asked for. `false` before
 * the orchestrator has registered the setter, which is the honest answer: no
 * store exists yet to have accepted it.
 */
export function persistPanelExtensionStateThroughAccessor(
  panelId: string,
  patch: Record<string, unknown>
): boolean {
  return _setPanelExtensionState?.(panelId, patch) ?? false;
}

/**
 * Lets a plugin view name its own panel (`PanelViewProps.setTitle`) without the
 * plugin view host importing the panel store, for the reason
 * {@link setPanelExtensionStateAccessor} gives. The registered setter writes as
 * automation, so a name the user typed is never overwritten.
 */
export function setPanelTitleAccessor(setter: (panelId: string, title: string) => void): void {
  _setPanelTitle = setter;
}

/** A blank `title` goes back to the kind's default. Does nothing before registration. */
export function setPanelTitleThroughAccessor(panelId: string, title: string): void {
  _setPanelTitle?.(panelId, title);
}

export function setPanelStoreClearForSwitchAccessor(
  callback: (options?: { destroyInstances?: boolean }) => void
): void {
  _clearPanelStoreForSwitch = callback;
}

/** `destroyInstances` also disposes the panels' xterm instances (their PTYs are gone). */
export function clearPanelStoreForSwitchThroughAccessor(options?: {
  destroyInstances?: boolean;
}): void {
  _clearPanelStoreForSwitch?.(options);
}

export function setFleetArmingClearAccessor(callback: () => void): void {
  _clearFleetArming = callback;
}

export function clearFleetArmingThroughAccessor(): void {
  _clearFleetArming?.();
}

export function setFleetArmedIdsAccessor(getter: () => Set<string>): void {
  _getFleetArmedIds = getter;
}

export function getFleetArmedIds(): Set<string> | null {
  return _getFleetArmedIds?.() ?? null;
}

export function setFleetLastArmedIdAccessor(getter: () => string | null): void {
  _getFleetLastArmedId = getter;
}

export function getFleetLastArmedId(): string | null {
  return _getFleetLastArmedId?.() ?? null;
}

export function setProjectHomeExitAccessor(callback: () => void): void {
  _exitProjectHome = callback;
}

/**
 * Put this project's main area back on the grid when Home alone is hiding it;
 * a split already shows the grid and is left as it is. Called wherever a grid panel
 * is revealed on purpose — focused, spawned, moved or restored into the grid —
 * the same places that leave a maximize (#11060), because a panel landing
 * behind Home is just as invisible as one behind a maximized cell. Never from
 * bookkeeping that merely moves focus (a neighbour after a close, a restore
 * pass): that is not the user asking for the grid. A no-op until the store
 * orchestrator has registered it.
 */
export function exitProjectHome(): void {
  _exitProjectHome?.();
}

export function setProjectHomePresentedAccessor(getter: () => boolean): void {
  _isProjectHomePresented = getter;
}

/**
 * Whether this view's Home is drawing in place of the grid right now, so no
 * grid panel is on screen. A split shows the grid and reads false. `false`
 * until registered.
 */
export function isProjectHomePresented(): boolean {
  return _isProjectHomePresented?.() ?? false;
}

export function setPanelMaximizeAccessor(accessor: {
  isMaximized: () => boolean;
  exit: () => void;
}): void {
  _panelMaximize = accessor;
}

/** Whether a maximized panel or group is drawing over the main area. `false` until registered. */
export function isPanelMaximized(): boolean {
  return _panelMaximize?.isMaximized() ?? false;
}

/** Leave a maximize, so the main area underneath shows. A no-op until registered. */
export function exitPanelMaximize(): void {
  _panelMaximize?.exit();
}

export function resetStoreAccessorsForTesting(): void {
  _getPanelStoreState = null;
  _getWorktreeSelectionState = null;
  _getWorktreeIdSet = null;
  _getWorktreeGitDirById = null;
  _getWorktreePathIndex = null;
  _getProjectPathIndex = null;
  _isCurrentProjectAwaitingClone = null;
  _getViewedMarkSources = null;
  _setPanelExtensionState = null;
  _setPanelTitle = null;
  _clearPanelStoreForSwitch = null;
  _clearFleetArming = null;
  _getFleetArmedIds = null;
  _getFleetLastArmedId = null;
  _exitProjectHome = null;
  _isProjectHomePresented = null;
  _panelMaximize = null;
  _launchRedirector = null;
}

interface LaunchRedirector {
  redirect: (
    follow: boolean,
    worktreeId?: string | null
  ) => { worktreeId: string; path: string } | null;
  follow: (fromWorktreeId: string, toWorktreeId: string, options?: { addsPanel?: boolean }) => void;
}
let _launchRedirector: LaunchRedirector | null = null;

export function setLaunchRedirectAccessor(redirector: LaunchRedirector): void {
  _launchRedirector = redirector;
}

/**
 * The live worktree a launch should place its panel in when `worktreeId` (by
 * default the selection) is a deleted worktree's row, following it when
 * `follow`; null when there's nothing to redirect (#18436). Reached through
 * here so the launcher model modules and the eagerly registered action
 * definitions never load the worktree stores to ask.
 */
export function redirectLaunchFromDeletedWorktree(
  follow: boolean,
  worktreeId?: string | null
): { worktreeId: string; path: string } | null {
  return _launchRedirector?.redirect(follow, worktreeId) ?? null;
}

/** Take the user from a deleted worktree's row to where their launch went (#18436). */
export function followLaunchRedirectThroughAccessor(
  fromWorktreeId: string,
  toWorktreeId: string,
  options?: { addsPanel?: boolean }
): void {
  _launchRedirector?.follow(fromWorktreeId, toWorktreeId, options);
}
