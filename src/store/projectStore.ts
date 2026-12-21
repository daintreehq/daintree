import { create, type StateCreator } from "zustand";
import { persist, subscribeWithSelector } from "zustand/middleware";
import type {
  Project,
  ProjectAddOptions,
  ProjectCloseResult,
  ProjectSleepOptions,
  ProjectSleepResult,
  ProjectCreationIdentity,
} from "@shared/types";
import { isAwaitingClone } from "@shared/types/project";
import { reloadView } from "@/utils/reloadView";
import type { ProjectOpenDisposition } from "@shared/types/windowOpen";
import type { ProjectCloneStartRequest } from "@shared/types/ipc/projectClone";
import { projectClient, worktreeClient } from "@/clients";
import type { NonGitFolderStep } from "@/components/Project/NonGitFolderDialog";
import { notify } from "@/lib/notify";
import { notifyPluginWorkStopped } from "@/lib/pluginWorkStoppedNotice";
import {
  setCurrentProjectAwaitingCloneAccessor,
  setCurrentProjectIdAccessor,
  setProjectPathIndexAccessor,
} from "@/store/storeAccessors";
import { actionService } from "@/services/ActionService";
import { logErrorWithContext } from "@/utils/errorContext";
import { logDebug } from "@/utils/logger";
import { useUrlHistoryStore } from "./urlHistoryStore";
import { useHelpPanelStore } from "./helpPanelStore";
import { ASSISTANT_SLOTS, assistantSlotKey } from "../../shared/config/assistantSlots";
import { createSafeJSONStorage, stableProjection } from "./persistence/safeStorage";
import { registerPersistedStore } from "./persistence/persistedStoreRegistry";
import { panelPersistence, panelToSnapshot } from "./persistence/panelPersistence";
import { draftInputPersistence } from "./persistence/draftInputPersistence";
import { useTerminalInputStore } from "./terminalInputStore";
import { isSmokeTestTerminalId } from "@shared/utils/smokeTestTerminals";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { rebaseAbsolutePath } from "@shared/utils/projectPathRelocation";
import { clientErrorCode, isClientAppError } from "@/utils/clientAppError";
import { cancelMemoryPressureHold, PROJECT_OPEN_HOLD_KEY } from "@/store/memoryPressureWaitStore";
import { holdProjectOpenForMemoryPressure } from "@/services/projectOpenMemoryHold";
import {
  getProjectHeldRecovery,
  getProjectOpenFailure,
  PROJECT_OPEN_RECOVERY_LABELS,
  SHOW_IN_OTHER_WINDOW_LABEL,
} from "@shared/utils/projectOpenErrors";
import type { NotificationAction } from "./notificationStore";
import { getViewWorkspaceId } from "./viewWorkspaceId";
import {
  applyOptimisticProjectUpdate,
  rollbackOptimisticProjectUpdate,
  syncProjectFields,
  type OptimisticProjectWrite,
} from "./optimisticProjectWrites";
import {
  clearPanelStoreForSwitchThroughAccessor,
  clearFleetArmingThroughAccessor,
  getPanelStoreSnapshot,
  getWorktreeSelectionSnapshot,
  getWorktreeIdSet,
} from "./storeAccessors";
import type {
  ProjectSwitchEntryPoint,
  ProjectSwitchOutgoingState,
  ProjectSwitchResult,
} from "@shared/types/ipc/project";
import { PERF_MARKS } from "@shared/perf/marks";
import { flushPendingPerfMarks } from "@/utils/performance";
import { beginSwitchTrace, consumeSwitchTrace, markSwitch } from "@/utils/switchTrace";
import { getNarrowPanel } from "@/store/slices/panelRegistry/selectors";
import { isEphemeralPanel } from "./slices/panelRegistry/panelCount";
import { peek as peekTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { isUsableTerminalGeometry } from "@shared/types/terminal";
import { markPanelsCleared } from "@/utils/stateHydration/panelRestoreGate";

type CarrierPanel = Parameters<typeof getNarrowPanel>[0][string];

function shouldPersistTerminal(t: NonNullable<CarrierPanel>): boolean {
  return (
    t.location !== "trash" &&
    // The carrier's kind is the discriminated union of built-in kinds; the
    // runtime can still hand us an assistant panel whose kind escapes the
    // declared union, so widen to string before comparing.
    (t.kind as string) !== "assistant" &&
    !isEphemeralPanel(t) &&
    !isSmokeTestTerminalId(t.id)
  );
}

/**
 * Per-panel grids for the outgoing project, keyed by panel id.
 *
 * Restored by #11718's construction-geometry fix, which reads this map to build
 * each pane's xterm on the grid its PTY is already on instead of xterm's 80×24
 * default. The writer this replaces was deleted as collateral in `30ed7877f`
 * (the per-project WebContentsView rewrite, which replaced `switchProject`
 * wholesale); nothing has written the map since, so it was empty on disk and
 * the August fix silently defaulted every restored pane back to 80×24.
 *
 * Reads `terminal.cols/rows` — the grid xterm is actually on, and therefore the
 * renderer's belief about where the PTY sits — not `latestCols/latestRows`,
 * which is the target cache and can describe a resize that has not been applied
 * (or reached the PTY) yet. Prewarmed panes count: their construction grid is
 * that same belief, and carrying it across the restore is the point. A live
 * reconnect overrides all of this with the PTY's own grid anyway
 * (`resolveRestoreGeometry`); this map is what the no-live-PTY paths fall back
 * to.
 */
function collectTerminalSizes(
  panels: NonNullable<CarrierPanel>[]
): Record<string, { cols: number; rows: number }> {
  const sizes: Record<string, { cols: number; rows: number }> = {};
  for (const panel of panels) {
    const managed = peekTerminalService()?.get(panel.id);
    if (!managed) continue;
    // Mid serialized restore, `terminal.cols` is deliberately the SNAPSHOT's
    // capture grid — a snapshot only decodes at the width it was captured on —
    // and `pendingRestoreGeometry` holds where the pane actually belongs
    // (#11552). Switching projects during a replay would otherwise persist a
    // temporary capture width as the pane's real grid.
    const grid =
      managed.isSerializedRestoreInProgress && managed.pendingRestoreGeometry
        ? managed.pendingRestoreGeometry
        : { cols: managed.terminal.cols, rows: managed.terminal.rows };
    // Main sanitizes too, but a collapsed grid should never reach the wire: a
    // rejected entry restores at the default, a bad one restores wrong. Three
    // of the panes in #12442 persisted at 2x1 through the structural check.
    //
    // Only the collapse floor. This is a RECORD of the grid xterm holds, so a
    // stricter one would drop a small pane's real size — and because Main
    // merges rather than replaces, that pane would then restore at an older,
    // wronger entry instead of at no entry at all.
    if (isUsableTerminalGeometry(grid)) {
      sizes[panel.id] = grid;
    }
  }
  return sizes;
}

/**
 * What a switch clears up front on the assumption that this view is leaving,
 * and that a redirect puts back. Fleet arming is cleared too but deliberately
 * not restored: its orchestrator subscriptions drop per-target overrides, skips
 * and failures along with the membership, and a fleet restored without them
 * could broadcast to a terminal the user had excluded.
 */
interface PreSwitchState {
  error: string | null;
  worktreeLoadError: string | null;
}

/**
 * Settle a switch or reopen that main sent to the window already owning the
 * project (#12596), or that a newer navigation in this window overtook. This renderer stays on screen and nothing will detach it, so
 * unlike a real switch — whose busy flags are left for the reveal to clear — it
 * has to come back to exactly where it was: busy flags down, and what the start
 * of the switch cleared put back. Only into state still empty, since anything set
 * after the switch began is newer than what it would restore.
 */
function settleRedirectedTransition(
  result: ProjectSwitchResult | undefined,
  set: (updater: (state: ProjectState) => Partial<ProjectState>) => void,
  get: () => ProjectState,
  before: PreSwitchState
): void {
  if (
    result?.outcome !== "focused-elsewhere" &&
    result?.outcome !== "activated-elsewhere" &&
    result?.outcome !== "superseded"
  )
    return;
  get().clearSwitching();
  set((state) => ({
    error: state.error ?? before.error,
    worktreeLoadError: state.worktreeLoadError ?? before.worktreeLoadError,
  }));
}

/**
 * The outgoing snapshot, unless this view dropped the project and hasn't
 * restored it yet: the panel store then holds none or only part of its layout,
 * and a snapshot of it would erase the saved one.
 */
function buildOutgoingStateIfHeld(
  projectId: string | undefined
): ProjectSwitchOutgoingState | undefined {
  if (!projectId || isDroppedViewLayoutPending(projectId)) return undefined;
  return buildOutgoingState(projectId);
}

/** The switch carrying `outgoingState` was answered (#18161). */
function settleOutgoingDrafts(
  projectId: string | undefined,
  outgoingState: ProjectSwitchOutgoingState | undefined
): void {
  if (projectId && outgoingState?.draftInputs) {
    draftInputPersistence.forgetOutgoingSave(projectId, outgoingState.draftInputs);
  }
}

function buildOutgoingState(projectId: string): ProjectSwitchOutgoingState {
  const draftInputs = useTerminalInputStore.getState().getProjectDraftInputs(projectId);
  // Diff against this window's last-persisted baseline so Main merges drafts by
  // terminal id rather than full-replacing — otherwise a stale outgoing snapshot
  // silently drops a sibling window's concurrent drafts (#11352). Same delta
  // contract as terminals/tab groups.
  const draftDelta = draftInputPersistence.computeDelta(projectId, draftInputs);
  draftInputPersistence.noteOutgoingSave(projectId, draftInputs, draftDelta.changedIds);
  // Persist the *durable* selection, not whatever is incidentally active. A
  // focus promotion (e.g. a temporary PR worktree spun up by a batch merge)
  // leaves `restoreWorktreeId` pointing at the last deliberate selection, so it
  // round-trips correctly on switch-back (#9512). Validate it against the
  // current view's worktrees: if it was removed before the switch, send
  // `undefined` so hydration falls back to the main worktree instead of
  // resurrecting a stale id. When no view store is mounted (`null`), skip
  // validation and preserve the candidate.
  const restoreId = getWorktreeSelectionSnapshot()?.restoreWorktreeId ?? undefined;
  const knownIds = getWorktreeIdSet();
  const activeWorktreeId =
    restoreId && (knownIds === null || knownIds.has(restoreId)) ? restoreId : undefined;

  // Synchronously snapshot terminal state from the Zustand store before the
  // renderer gets detached.  This captures browser/dev-preview panel state
  // that would otherwise be lost because the debounced persistence hasn't
  // flushed yet.  Uses the same filter as PanelPersistence.save().
  const terminalState = getPanelStoreSnapshot();
  if (!terminalState) {
    return { draftInputs, draftDelta, activeWorktreeId };
  }

  const { panelsById, panelIds, tabGroups } = terminalState;

  // Thread previously-persisted snapshots per panel so the outgoing state
  // preserves kind-specific fields for unregistered kinds (issue #5201).
  // The main process pre-applies this payload to the previous project's
  // persisted state during PROJECT_SWITCH (see projectCrud.ts:184-217), so
  // without preservation here a switch would silently overwrite an extension
  // panel's on-disk fields with a base-only snapshot.
  const prevSnapshotMap = panelPersistence.getPreviousSnapshotMap(projectId);
  const persistablePanels = panelIds
    .map((id) => panelsById[id])
    .filter((t): t is NonNullable<CarrierPanel> => t != null && shouldPersistTerminal(t));
  const terminals = persistablePanels.map((t) => panelToSnapshot(t, prevSnapshotMap?.get(t.id)));
  const terminalSizes = collectTerminalSizes(persistablePanels);

  const tabGroupArray = Array.from(tabGroups.values()).filter((g) => g.panelIds.length > 1);

  // Diff against this window's last-persisted baseline so Main merges these
  // arrays by id rather than full-replacing — otherwise a stale outgoing
  // snapshot silently drops a sibling window's concurrent changes to the same
  // project (#11350). Same delta contract as the debounced autosave path.
  const terminalDelta = panelPersistence.computeTerminalDelta(projectId, terminals);
  const tabGroupDelta = panelPersistence.computeTabGroupDelta(projectId, tabGroupArray);

  return {
    terminals,
    terminalSizes,
    draftInputs,
    tabGroups: tabGroupArray,
    activeWorktreeId,
    terminalDelta,
    tabGroupDelta,
    draftDelta,
  };
}

/**
 * Yield one macrotask so a pending React commit can paint before the caller
 * resumes. A project switch flips the busy flags and then must run the heavy
 * synchronous `buildOutgoingState()` snapshot and fire the switch IPC; doing all
 * of it in one task blocks the event loop so the click press never visually
 * settles until they finish, and the click reads as unresponsive. Awaiting this
 * between the flag flip and the heavy work lets that commit paint first, at the
 * cost of one macrotask before the IPC fires. `setTimeout` (a macrotask), not
 * `queueMicrotask`, because the browser paints between macrotasks, never between
 * microtasks.
 */
function yieldToPaint(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface ProjectState {
  projects: Project[];
  currentProject: Project | null;
  isLoading: boolean;
  /**
   * True while a project switch is in flight (#10736). Distinct from the shared
   * `isLoading`, which also fires for load/add/remove — this scopes the
   * busy state to the switch so `clearSwitching` knows the in-flight load is the
   * switch's own and can reset it on a cached-view reveal-back. Set
   * synchronously in `switchProject` before the fire-and-forget IPC; never
   * cleared on the happy path (the outgoing renderer is detached and replaced),
   * only in the `.catch()` where the outgoing view stays visible. Transient,
   * never persisted.
   */
  isSwitching: boolean;
  /**
   * Id of the project being switched to while `isSwitching` is true.
   * Set/cleared atomically with `isSwitching`.
   */
  switchingToProjectId: string | null;
  error: string | null;
  /**
   * True once the batched boot payload has seeded `projects` + `currentProject`
   * (#10390). The Toolbar's mount effect uses this to skip its redundant
   * initial `loadProjects()` + `getCurrentProject()` IPC pair during the boot
   * window; post-switch refetches are unaffected. Never reset — boot seeding
   * happens once per renderer context.
   */
  isBootstrapped: boolean;
  /**
   * Set when a project switch committed to the new project but its worktree
   * load threw (#8400). Surfaced as a Tier 3 inline recovery banner. Transient
   * — never persisted, cleared on the next switch start or a successful retry.
   */
  worktreeLoadError: string | null;
  gitInitDialogOpen: boolean;
  gitInitDirectoryPath: string | null;
  /**
   * Identity carried in from the create-project dialog so the git-init step it
   * always chains into prefills instead of asking a second time. Null when
   * git-init was reached directly by opening a non-repo folder — that case
   * derives its own suggestion. Cleared with the path, in the same set().
   */
  gitInitIdentity: ProjectCreationIdentity | null;
  /**
   * Group carried in from the create-project dialog alongside
   * {@link gitInitIdentity}, so git-init and "Open without git" file the new
   * project where the user asked. Cleared with the path, in the same set().
   */
  gitInitGroupId: string | null;
  /**
   * Where the folder opens once git-init or "open without git" settles. The
   * create and clone dialogs ask before their work starts (#12594), and the
   * answer has to outlive the prompt they chain into. Cleared with the path, in
   * the same set().
   */
  gitInitDisposition: ProjectOpenDisposition;
  /** Which screen the non-git folder dialog opens on. */
  gitInitDialogStep: NonGitFolderStep;
  createFolderDialogOpen: boolean;
  cloneRepoDialogOpen: boolean;

  loadProjects: () => Promise<void>;
  getCurrentProject: () => Promise<void>;
  addProject: () => Promise<void>;
  addProjectByPath: (
    path: string,
    options?: {
      skipDubiousOwnershipRetry?: boolean;
      gitBacked?: boolean;
      identity?: ProjectCreationIdentity;
      /** Creation group; like the identity, main applies it only to a newly minted row. */
      groupId?: string;
      /**
       * `new` opens the project in an empty or new window and leaves this one
       * exactly as it was (#12594). Anything else opens it here.
       */
      disposition?: ProjectOpenDisposition;
    }
  ) => Promise<void>;
  createProjectFolder: (
    parentPath: string,
    folderName: string,
    emoji?: string,
    options?: {
      disposition?: ProjectOpenDisposition;
      /** A plugin project template to copy in, as the dialog previewed it (#13825). */
      template?: import("@shared/types/plugin").ProjectTemplateSelection;
      groupId?: string;
    }
  ) => Promise<void>;
  switchProject: (
    projectId: string,
    options?: {
      focusIntent?: import("@shared/types/ipc/project").ProjectFocusOnActivateIntent;
      /** Perf-trace entry point when no gesture site minted a trace first. */
      entryPoint?: ProjectSwitchEntryPoint;
      /** Open even at critical memory pressure — the user's "Open anyway" (#13530). */
      ignoreMemoryPressure?: boolean;
      /** Go to the project in the window keeping it cached, as the person chose (#16724). */
      showInOtherWindow?: boolean;
    }
  ) => Promise<void>;
  setWorktreeLoadError: (error: string | null) => void;
  clearSwitching: () => void;
  updateProject: (id: string, updates: Partial<Project>) => Promise<void>;
  enableInRepoSettings: (id: string) => Promise<Project>;
  disableInRepoSettings: (id: string) => Promise<Project>;
  removeProject: (id: string) => Promise<void>;
  closeProject: (
    projectId: string,
    options?: { killTerminals?: boolean }
  ) => Promise<ProjectCloseResult>;
  closeActiveProject: (projectId: string) => Promise<ProjectCloseResult>;
  /**
   * Put a project to sleep — the terminals stop with their sessions preserved
   * and the layout survives, so reopening restores it like a relaunch. When the
   * project is the one on screen this also drops the window to the no-project
   * state, the way {@link closeActiveProject} does but without wiping state.
   * `options` carries what the user's request saw of its agents (#17886).
   */
  sleepProject: (projectId: string, options?: ProjectSleepOptions) => Promise<ProjectSleepResult>;
  /**
   * Drop this window to the no-project state without touching main — the local
   * half of {@link sleepProject}, reused when another window slept the project
   * this one is showing.
   */
  dropToNoProject: () => void;
  reopenProject: (
    projectId: string,
    options?: {
      entryPoint?: ProjectSwitchEntryPoint;
      ignoreMemoryPressure?: boolean;
      showInOtherWindow?: boolean;
    }
  ) => Promise<void>;
  checkMissingProjects: () => Promise<void>;
  locateProject: (projectId: string) => Promise<void>;
  openGitInitDialog: (
    directoryPath: string,
    options?: {
      step?: NonGitFolderStep;
      identity?: ProjectCreationIdentity;
      groupId?: string;
      disposition?: ProjectOpenDisposition;
    }
  ) => void;
  closeGitInitDialog: () => void;
  /**
   * `groupId` is the git-init dialog's own answer: `null` when it was cleared
   * there, `undefined` to keep the group the create dialog carried in.
   */
  handleGitInitSuccess: (
    identity?: ProjectCreationIdentity,
    groupId?: string | null
  ) => Promise<void>;
  openWithoutGit: () => Promise<void>;
  openCreateFolderDialog: () => void;
  closeCreateFolderDialog: () => void;
  openCloneRepoDialog: () => void;
  closeCloneRepoDialog: () => void;
  handleCloneSuccess: (
    clonedPath: string,
    identity?: ProjectCreationIdentity,
    options?: { disposition?: ProjectOpenDisposition; groupId?: string }
  ) => Promise<void>;
  /**
   * Register the project and clone it in the background (#16352), then close
   * the dialog and open the project, which shows the clone in progress. Throws
   * only when the clone couldn't start, so the dialog can show why.
   */
  startBackgroundClone: (
    request: ProjectCloneStartRequest,
    options?: { disposition?: ProjectOpenDisposition }
  ) => Promise<void>;
}

/**
 * Module-reload-resilient state for the renderer's IPC subscriptions.
 *
 * HMR or test re-imports would otherwise re-register the `onUpdated`/
 * `onRemoved` listeners on every module load without ever removing the prior
 * registration, so each project update would fire N times per reload cycle.
 * We store registration state on `globalThis` — persistent across module
 * instances in the same window — and keep mutable `applyUpdated`/
 * `applyRemoved` pointers that the latest module instance rebinds to its
 * own store on import. New module instances reuse the existing subscription
 * but drive the *current* store.
 */
interface ProjectStoreListenerState {
  applyUpdated: ((project: Project) => void) | null;
  applyRemoved: ((projectId: string) => void) | null;
  applyWorktreeLoadStatus:
    | ((payload: { projectId: string; worktreeLoadError: string | null }) => void)
    | null;
  applyOpenGitInitDialog: ((payload: { directoryPath: string }) => void) | null;
  updatedRegistered: boolean;
  removedRegistered: boolean;
  worktreeLoadStatusRegistered: boolean;
  openGitInitDialogRegistered: boolean;
}

const PROJECT_STORE_LISTENER_STATE_KEY = "__daintreeProjectStoreListenerState";

/**
 * Projects this window is currently putting to sleep.
 *
 * Main broadcasts `project:slept` while the IPC is still in flight and every
 * window listens, so the initiating window would otherwise handle its own
 * request twice — once through the ordered path in `sleepProject` (flush →
 * teardown → cancel) and once through the listener's bare drop — and would
 * announce to the user something they just asked for.
 */
const selfInitiatedSleeps = new Set<string>();

/** Whether THIS window asked for `projectId` to be slept (see the set above). */
export function isSelfInitiatedSleep(projectId: string): boolean {
  return selfInitiatedSleeps.has(projectId);
}

/**
 * The project this view was showing when it last dropped to the picker through
 * {@link ProjectState.dropToNoProject}, until its layout is restored here.
 *
 * Main keeps that view bound to the project, so reopening it — from the
 * picker, a restart, or a switch back to the cached view — reuses this
 * renderer, whose one-shot boot hydration has already run. Whoever claims it
 * restores the saved layout (#14179). Until that restore finishes the panel
 * store doesn't hold the project's layout, so nothing here may save it.
 */
let droppedView: { projectId: string; claimed: boolean; generation: number } | null = null;
let dropGeneration = 0;
let viewRestoreInFlight: Promise<void> | null = null;
const droppedViewRestoredListeners = new Set<() => void>();

/** Take the pending restore for `projectId`; true at most once per drop. */
export function claimDroppedViewRestore(projectId: string): boolean {
  if (droppedView?.projectId !== projectId || droppedView.claimed) return false;
  droppedView = { ...droppedView, claimed: true };
  return true;
}

/** Put back a claim whose reopen or restore never landed, so the next one restores. */
export function releaseDroppedViewRestore(projectId: string): void {
  if (droppedView?.projectId === projectId) droppedView = { ...droppedView, claimed: false };
}

/**
 * Run the claimed restore. Its layout counts as pending until it settles, and
 * a sleep of the project waits for it so the teardown can't race the panels
 * it is still adding. Settling only touches the drop it restored: another
 * window can sleep the project mid-restore, and that newer drop stays pending.
 */
export function runDroppedViewRestore(
  projectId: string,
  restore: () => Promise<void>
): Promise<void> {
  const generation = droppedView?.projectId === projectId ? droppedView.generation : null;
  const ownsDrop = () => generation !== null && droppedView?.generation === generation;
  const run = restore().then(
    () => {
      if (!ownsDrop()) return;
      droppedView = null;
      for (const listener of [...droppedViewRestoredListeners]) listener();
    },
    (error: unknown) => {
      if (ownsDrop()) releaseDroppedViewRestore(projectId);
      throw error;
    }
  );
  const settled = run.catch(() => {});
  viewRestoreInFlight = settled;
  void settled.then(() => {
    if (viewRestoreInFlight === settled) viewRestoreInFlight = null;
  });
  return run;
}

/**
 * Whether this view's panel store doesn't yet hold `projectId`'s saved layout:
 * dropped and not yet restored. A snapshot of it would erase that layout.
 */
export function isDroppedViewLayoutPending(projectId: string): boolean {
  return droppedView?.projectId === projectId;
}

/**
 * Whether this view dropped to the picker and its layout, worktree selection
 * included, is still to be put back. Anything that selects on arrival waits
 * for it, or the restore lands on top.
 */
export function isDroppedViewRestorePending(): boolean {
  return droppedView !== null;
}

/** Hear each time a dropped view's layout has been put back. */
export function onDroppedViewRestored(listener: () => void): () => void {
  droppedViewRestoredListeners.add(listener);
  return () => {
    droppedViewRestoredListeners.delete(listener);
  };
}

let projectTransitionRequestId = 0;
let projectListRequestId = 0;
let currentProjectRequestId = 0;

const PROJECT_VIEW_CURRENT_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000, 3000];

function cancelProjectReadRequests(): void {
  projectListRequestId++;
  currentProjectRequestId++;
}

/**
 * Moves a hibernated Assistant conversation from one project id to another,
 * repointing its recorded working directory.
 *
 * Only reachable if main breaks the immutable-id invariant (#11282), so it is
 * strictly a safety net: it must never take the relocation down with it, hence
 * the swallowed failure. Losing the resume pointer costs one conversation;
 * throwing here would abort the caller's project-list refresh too.
 */
function migrateHibernateSession(fromProjectId: string, toProjectId: string, newCwd: string): void {
  try {
    const helpPanel = useHelpPanelStore.getState();
    // Every lane (#12108) — the project may have hibernated more than one
    // conversation, and leaving a sibling keyed to the old project id strands
    // it under an id nothing will ever look up again.
    for (const slot of ASSISTANT_SLOTS) {
      const orphaned = helpPanel.hibernateSessions?.[assistantSlotKey(fromProjectId, slot)];
      if (orphaned) {
        helpPanel.setHibernateSession(toProjectId, slot, { ...orphaned, cwd: newCwd });
      }
      helpPanel.clearHibernateSession(fromProjectId, slot);
    }
  } catch (error) {
    logErrorWithContext(error, {
      operation: "migrate_hibernate_session",
      component: "projectStore",
      details: { fromProjectId, toProjectId },
    });
  }
}

/**
 * Repoint a hibernated Assistant conversation's recorded working directory after
 * its project folder moved (#11282, phase 2). Reattaching keeps the same project
 * id, so — unlike {@link migrateHibernateSession} — this rewrites the cwd in
 * place rather than moving between ids. No-op when there is no hibernated session
 * or its cwd is unaffected by the move. Swallows failure: losing one resume
 * pointer must never abort the project-list refresh that triggered it.
 */
function rebaseHibernateSessionCwd(projectId: string, oldPath: string, newPath: string): void {
  try {
    const helpPanel = useHelpPanelStore.getState();
    // Each lane captured its own cwd under the old root, so each needs its own
    // rebase (#12108).
    for (const slot of ASSISTANT_SLOTS) {
      const session = helpPanel.hibernateSessions?.[assistantSlotKey(projectId, slot)];
      if (!session) continue;
      const nextCwd = rebaseAbsolutePath(session.cwd, oldPath, newPath);
      if (nextCwd === session.cwd) continue;
      helpPanel.setHibernateSession(projectId, slot, { ...session, cwd: nextCwd });
    }
  } catch (error) {
    logErrorWithContext(error, {
      operation: "rebase_hibernate_session_cwd",
      component: "projectStore",
      details: { projectId },
    });
  }
}

function getLocationProjectId(): string | null {
  return getViewWorkspaceId();
}

function getProjectForCurrentLocation(projects: Project[]): Project | null {
  const projectId = getLocationProjectId();
  if (!projectId) return null;

  const project = projects.find((candidate) => candidate.id === projectId);
  if (project?.status === "closed") return null;
  return project ?? null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function getCurrentProjectWithViewRetry(): Promise<Project | null> {
  const expectedProjectId = getLocationProjectId();
  const firstResult = await projectClient.getCurrent();
  if (firstResult || !expectedProjectId) {
    return firstResult;
  }

  for (const delayMs of PROJECT_VIEW_CURRENT_RETRY_DELAYS_MS) {
    await delay(delayMs);
    if (getLocationProjectId() !== expectedProjectId) {
      return null;
    }

    const retryResult = await projectClient.getCurrent();
    if (retryResult) {
      return retryResult;
    }
  }

  return null;
}

function getProjectStoreListenerState(): ProjectStoreListenerState {
  const target = globalThis as typeof globalThis & {
    [PROJECT_STORE_LISTENER_STATE_KEY]?: ProjectStoreListenerState;
  };
  const existing = target[PROJECT_STORE_LISTENER_STATE_KEY];
  if (existing) {
    return existing;
  }

  const created: ProjectStoreListenerState = {
    applyUpdated: null,
    applyRemoved: null,
    applyWorktreeLoadStatus: null,
    applyOpenGitInitDialog: null,
    updatedRegistered: false,
    removedRegistered: false,
    worktreeLoadStatusRegistered: false,
    openGitInitDialogRegistered: false,
  };
  target[PROJECT_STORE_LISTENER_STATE_KEY] = created;
  return created;
}

/**
 * `addProject` classifies this in main and throws `AppError{DUBIOUS_OWNERSHIP}`,
 * so the code is the primary signal — matching on it is what frees main's copy
 * to be reworded without silently killing the "Mark as safe" retry (#11409).
 *
 * The substring fallback stays for the switch/reopen callers, whose git failures
 * come from `GitService` rather than the classified open path and so still
 * arrive as plain errors carrying git's own stderr.
 */
function isDubiousOwnershipError(error: unknown): boolean {
  if (isClientAppError(error) && error.code === "DUBIOUS_OWNERSHIP") return true;
  const message = formatErrorMessage(error, "");
  const lower = message.toLowerCase();
  return lower.includes("dubious ownership") || lower.includes("safe.directory");
}

/**
 * Copy for a failed project open.
 *
 * Classified failures come back from the main process as `AppError` codes and
 * are rendered from the shared table, so this surface and the native menu
 * dialog can't drift the way three independent message matchers did (#11409).
 * `directoryPath` must come from the caller's own state: `sanitizeErrorForRenderer`
 * scrubs absolute paths out of every error message crossing IPC.
 *
 * The substring checks below remain for the switch/reopen callers, whose
 * failures originate outside `addProject`'s classified path.
 */
export function getProjectOpenErrorMessage(error: unknown, directoryPath?: string): string {
  if (isClientAppError(error)) {
    if (error.code === "NOT_A_GIT_REPO") {
      return "The selected directory is not a Git repository.";
    }
    // The folder table's copy for this code is the fallback for a folder that
    // didn't respond; an error main worded itself is about something else, and
    // says so (#16724).
    if (error.code === "PROJECT_OPEN_FAILED" && error.userMessage?.trim()) {
      return error.userMessage;
    }
    const failure = getProjectOpenFailure(error.code, directoryPath);
    if (failure) return failure.message;
    // Main-authored copy, e.g. a switch the paint gate cancelled (#13035) —
    // the technical `message` would otherwise reach the toast below.
    if (error.userMessage?.trim()) return error.userMessage;
  }

  const message = formatErrorMessage(error, "");
  const lower = message.toLowerCase();

  if (lower.includes("spawn git enoent") || lower.includes("git: not found")) {
    return "Git executable not found. Install Git and ensure it is available on your PATH.";
  }

  if (isDubiousOwnershipError(error)) {
    return (
      "Git refused to open this repository due to 'dubious ownership'. " +
      "Mark it as safe.directory in Git settings and try again."
    );
  }

  if (message.includes("Not a git repository")) {
    return "The selected directory is not a Git repository.";
  }

  if (message.includes("Project path must be absolute")) {
    return "Project path must be an absolute path.";
  }

  if (message.includes("ENOENT")) {
    return "The selected directory does not exist.";
  }

  if (message.includes("EACCES") || message.includes("EPERM")) {
    return "Permission denied. You don't have access to this directory.";
  }

  return message || "Couldn't open project.";
}

/**
 * Route a switch/reopen that failed because the target lost its repository into
 * the same choice dialog a path-based open would have shown (#11649).
 *
 * Main refuses to activate a git-backed row whose `.git` is provably gone, so
 * the folder can finally be adopted without git — or have a repository
 * initialized — instead of the row staying stuck claiming worktree capability.
 * Returns whether it handled the error; `false` falls through to the caller's
 * generic toast.
 *
 * The path comes from the store's own row, never the error: `context` is
 * stripped and every message is scrubbed of absolute paths before crossing IPC
 * in a packaged build, so an error-derived path works in dev and silently fails
 * in the builds users run. Without a row there is nothing to name in the dialog,
 * so that case falls through too.
 *
 * Main rejects before it persists, swaps or marks anything active, so clearing
 * the transition flags leaves the sender exactly where it was — cancelling the
 * dialog is a no-op rather than a half-finished switch, and `error` stays null
 * because the dialog IS the surface for this one.
 */
function openNonGitFolderDialogForTransition(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  projectId: string,
  error: unknown
): boolean {
  if (!isClientAppError(error) || error.code !== "NOT_A_GIT_REPO") return false;

  const targetPath = get().projects.find((project) => project.id === projectId)?.path;
  if (!targetPath) return false;

  set({ error: null, isLoading: false, isSwitching: false, switchingToProjectId: null });
  get().openGitInitDialog(targetPath);
  return true;
}

/**
 * Main refused to cold-start the target at critical kernel memory pressure
 * (#13530). Like the non-git refusal above, it rejects before persisting,
 * swapping or marking anything, so this renderer is still the one on screen:
 * clear the transition flags and hold the open until pressure eases or the
 * user opens it anyway.
 */
function holdTransitionForMemoryPressure(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  projectId: string,
  error: unknown,
  open: (ignoreMemoryPressure: boolean) => void
): boolean {
  if (clientErrorCode(error) !== "MEMORY_PRESSURE_CRITICAL") return false;
  set({ error: null, isLoading: false, isSwitching: false, switchingToProjectId: null });
  const projectName = get().projects.find((project) => project.id === projectId)?.name;
  holdProjectOpenForMemoryPressure(projectName, open);
  return true;
}

/**
 * The one recovery a failed switch or reopen offers. Another window keeping
 * the project with a hold that lasts (#16724) can't be waited out, so the
 * person is offered that window instead, never a retry; where this machine
 * can't bring that window to the project, the copy says where it is and
 * nothing is offered.
 */
function transitionRecoveryActions(
  error: unknown,
  retry: () => void,
  showInOtherWindow: () => void
): NotificationAction[] {
  const held = isClientAppError(error) && error.code === "PROJECT_HELD_ELSEWHERE";
  const details =
    held && error.details?.code === "PROJECT_HELD_ELSEWHERE" ? error.details : undefined;
  switch (held ? getProjectHeldRecovery(details) : "retry") {
    case "show-in-other-window":
      return [
        { label: SHOW_IN_OTHER_WINDOW_LABEL, variant: "primary", onClick: showInOtherWindow },
      ];
    case "none":
      return [];
    case "retry":
      return [{ label: "Try again", variant: "primary", onClick: retry }];
  }
}

/**
 * Hand a registered project to main to open in a new window (#12594). Main
 * picks the window: an empty one other than this is reused before another is
 * made, and a window already showing the project is brought forward instead.
 * `showInOtherWindow` is the way there when another window keeps the project
 * with a hold that lasts (#16724).
 */
async function openInNewWindow(projectPath: string, showInOtherWindow: () => void): Promise<void> {
  const result = await actionService.dispatch("app.newWindow", { projectPath }, { source: "user" });
  if (result.ok) return;
  logErrorWithContext(result.error, {
    operation: "open_project_in_new_window",
    component: "projectStore",
    details: { path: projectPath },
  });
  const cause = result.error.details;
  if (isClientAppError(cause) && cause.code === "PROJECT_HELD_ELSEWHERE") {
    notify({
      type: "error",
      title: "Couldn't open a new window",
      message: getProjectOpenErrorMessage(cause),
      priority: "high",
      context: { eventKind: "uiFeedback" },
      actions: transitionRecoveryActions(
        cause,
        () => void openInNewWindow(projectPath, showInOtherWindow),
        showInOtherWindow
      ),
    });
    return;
  }
  notify({
    type: "error",
    title: "Couldn't open a new window",
    message: "The project was added, but no window opened for it. Try again in a moment.",
    // A passive kind resolves to inbox-only; the retry has to be on screen.
    priority: "high",
    context: { eventKind: "uiFeedback" },
    actions: [
      {
        label: "Try again",
        variant: "primary",
        // Serializable too, so the retry survives into the inbox entry.
        actionId: "app.newWindow",
        actionArgs: { projectPath },
        onClick: () => void openInNewWindow(projectPath, showInOtherWindow),
      },
    ],
  });
}

function isPersistedProject(value: unknown): value is Project {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Project>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.name === "string" &&
    typeof candidate.path === "string" &&
    typeof candidate.emoji === "string" &&
    typeof candidate.lastOpened === "number"
  );
}

const createProjectStore: StateCreator<ProjectState> = (set, get) => ({
  projects: [],
  currentProject: null,
  isLoading: false,
  isSwitching: false,
  switchingToProjectId: null,
  isBootstrapped: false,
  gitInitDialogOpen: false,
  gitInitDirectoryPath: null,
  gitInitIdentity: null,
  gitInitGroupId: null,
  gitInitDisposition: "default",
  gitInitDialogStep: "choice",
  createFolderDialogOpen: false,
  cloneRepoDialogOpen: false,
  error: null,
  worktreeLoadError: null,

  addProjectByPath: async (path, options) => {
    set({ isLoading: true, error: null });
    let resolvedPath: string | undefined | null;
    try {
      resolvedPath = path.trim() || (await projectClient.openDialog());
      if (!resolvedPath) {
        set({ isLoading: false });
        return;
      }

      // Built as independent keys rather than one flattened payload: main
      // validates the creation identity as a whole and drops it unless both
      // halves are present, so a lightweight open carrying only `gitBacked`
      // (or a group) must not be routed through that gate.
      const addOptions: ProjectAddOptions = {
        ...(options?.gitBacked === false ? { gitBacked: false } : {}),
        ...(options?.identity ? { identity: options.identity } : {}),
        ...(options?.groupId ? { groupId: options.groupId } : {}),
      };
      const newProject = await projectClient.add(
        resolvedPath,
        Object.keys(addOptions).length > 0 ? addOptions : undefined
      );

      await get().loadProjects();
      if (options?.disposition === "new") {
        // Registered here so identity and the git prompts stay with the dialog
        // that asked, then handed to main to route: this window never switches.
        await openInNewWindow(newProject.path, () => {
          void get().switchProject(newProject.id, { showInOtherWindow: true });
        });
        return;
      }
      await get().switchProject(newProject.id);
    } catch (error) {
      logErrorWithContext(error, {
        operation: "add_project",
        component: "projectStore",
        details: { path: resolvedPath || path },
      });
      const errorMessage = formatErrorMessage(error, "Couldn't open project");

      // Absolute-path check: POSIX (/...), Windows drive letter (C:\... / C:/...),
      // and Windows UNC (\\server\share...) are all "absolute" here.
      const isAbsolutePath = (p: string) =>
        p.startsWith("/") || p.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(p);

      const isNotAGitRepo =
        (isClientAppError(error) && error.code === "NOT_A_GIT_REPO") ||
        errorMessage.includes("Not a git repository");
      if (isNotAGitRepo) {
        const gitInitPath =
          resolvedPath || path.trim() || errorMessage.match(/Not a git repository: (.+)/)?.[1];
        if (gitInitPath && isAbsolutePath(gitInitPath)) {
          set({ isLoading: false });
          get().openGitInitDialog(gitInitPath, {
            identity: options?.identity,
            groupId: options?.groupId,
            disposition: options?.disposition,
          });
          return;
        }
      }

      if (isDubiousOwnershipError(error) && !options?.skipDubiousOwnershipRetry) {
        const targetPath = resolvedPath ?? path.trim();
        if (targetPath && isAbsolutePath(targetPath)) {
          notify({
            type: "error",
            title: "Repository ownership issue",
            message:
              "Git refused to open this repository due to an ownership mismatch. " +
              "You can mark it as trusted to open it.",
            duration: 0,
            actions: [
              {
                label: "Mark as safe",
                variant: "primary",
                onClick: async () => {
                  try {
                    await window.electron.git.markSafeDirectory(targetPath);
                  } catch (markError) {
                    const markMessage = formatErrorMessage(
                      markError,
                      "Couldn't mark directory as safe"
                    );
                    // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
                    notify({
                      type: "error",
                      title: "Couldn't mark as safe",
                      message: markMessage,
                      duration: 6000,
                    });
                    return;
                  }
                  // Pass skipDubiousOwnershipRetry so a persistent dubious
                  // ownership error (e.g., the path we wrote doesn't match
                  // what git canonicalizes to) falls through to the generic
                  // error toast instead of showing the same CTA indefinitely.
                  await get().addProjectByPath(targetPath, {
                    skipDubiousOwnershipRetry: true,
                    identity: options?.identity,
                    groupId: options?.groupId,
                    disposition: options?.disposition,
                  });
                },
              },
              {
                label: "Open logs",
                variant: "secondary",
                actionId: "errors.openLogs",
                onClick: () => {
                  void actionService.dispatch("errors.openLogs", undefined, { source: "user" });
                },
              },
            ],
          });
          set({
            error: "Git refused to open repository due to dubious ownership.",
            isLoading: false,
          });
          return;
        }
      }

      // Capture a frozen snapshot of the actually-resolved path so the retry
      // re-attempts the directory the user picked, not the empty argument
      // value the dialog flow was originally invoked with.
      const retryPath = resolvedPath ?? path.trim();
      const message = getProjectOpenErrorMessage(error, retryPath || undefined);
      // A folder that's missing or isn't a folder won't fix itself, so retrying
      // the same path just reproduces the error — those send the user back to
      // the picker instead.
      const classified = isClientAppError(error)
        ? getProjectOpenFailure(error.code, retryPath || undefined)
        : null;
      const pickAnother = classified?.recovery === "choose-folder";
      notify({
        type: "error",
        title: "Couldn't open project",
        message,
        actions: [
          {
            label: pickAnother
              ? PROJECT_OPEN_RECOVERY_LABELS["choose-folder"]
              : PROJECT_OPEN_RECOVERY_LABELS.retry,
            variant: "primary",
            onClick: () => {
              void (pickAnother
                ? get().addProjectByPath("", { disposition: options?.disposition })
                : get().addProjectByPath(retryPath, {
                    identity: options?.identity,
                    groupId: options?.groupId,
                    disposition: options?.disposition,
                  }));
            },
          },
        ],
      });
      set({ error: message, isLoading: false });
    }
  },

  loadProjects: async () => {
    const requestId = ++projectListRequestId;
    set({ isLoading: true, error: null });
    try {
      const projects = await projectClient.getAll();
      if (requestId !== projectListRequestId) {
        return;
      }
      set((state) => ({
        projects,
        currentProject: state.currentProject ?? getProjectForCurrentLocation(projects),
        isLoading: false,
      }));
      // Check for missing directories in the background after updating the list
      void get().checkMissingProjects();
    } catch (error) {
      if (requestId !== projectListRequestId) {
        return;
      }
      logErrorWithContext(error, {
        operation: "load_projects",
        component: "projectStore",
        errorType: "filesystem",
      });
      set({ error: "Failed to load projects", isLoading: false });
    }
  },

  getCurrentProject: async () => {
    const requestId = ++currentProjectRequestId;
    set({ isLoading: true, error: null });
    try {
      const currentProject = await getCurrentProjectWithViewRetry();
      if (requestId !== currentProjectRequestId) {
        return;
      }
      set((state) => ({
        currentProject: currentProject ?? getProjectForCurrentLocation(state.projects),
        isLoading: false,
      }));
    } catch (error) {
      if (requestId !== currentProjectRequestId) {
        return;
      }
      logErrorWithContext(error, {
        operation: "get_current_project",
        component: "projectStore",
        errorType: "filesystem",
      });
      set({
        error: "Failed to get current project",
        currentProject: null,
        isLoading: false,
      });
    }
  },

  addProject: async () => {
    await get().addProjectByPath("");
  },

  switchProject: async (projectId, options) => {
    if (get().currentProject?.id === projectId) return;
    // A newer open replaces one held for memory pressure.
    cancelMemoryPressureHold(PROJECT_OPEN_HOLD_KEY);
    const requestId = ++projectTransitionRequestId;
    // Adopt the trace the gesture site minted (keydown/click instant), else
    // start one here so every switch is traceable, API-driven ones included.
    const trace = consumeSwitchTrace() ?? beginSwitchTrace(options?.entryPoint ?? "api");
    const traceMeta: Record<string, unknown> = { ...trace };
    markSwitch(PERF_MARKS.PROJECT_SWITCH_INTENT, { ...traceMeta, targetProjectId: projectId });

    const before: PreSwitchState = {
      error: get().error,
      worktreeLoadError: get().worktreeLoadError,
    };
    // Drop fleet arming selections synchronously — the outgoing view's armed
    // set is project-scoped and must not leak if the view is later restored
    // from the LRU cache.
    clearFleetArmingThroughAccessor();

    // Capture the outgoing project id now, while it's still the active project.
    const currentProjectId = get().currentProject?.id;

    // Flip the busy/switch flags FIRST and clear any stale worktree-load banner
    // atomically with the switch start (#8400, mirrors the #4451 atomic-swap
    // fix), THEN yield so the click stays responsive before we run the heavy
    // outgoing-state snapshot and fire the IPC. buildOutgoingState() walks the
    // whole panel graph synchronously; running it inline here blocked the event
    // loop so the click press never visually settled, and the click felt
    // unresponsive for the duration of the snapshot.
    set({
      isLoading: true,
      isSwitching: true,
      switchingToProjectId: projectId,
      error: null,
      worktreeLoadError: null,
    });

    await yieldToPaint();
    markSwitch(PERF_MARKS.PROJECT_SWITCH_BUSY_PAINTED, traceMeta);
    // A newer transition started while we yielded — let it own the switch so a
    // stale snapshot/IPC can't clobber it.
    if (requestId !== projectTransitionRequestId) return;

    // Settle any pending/in-flight layout autosave for the outgoing project so
    // buildOutgoingState's delta is computed against the acknowledged baseline.
    // Otherwise a send still in flight leaves the baseline stale, the delta
    // comes out empty, and Main's merge resurrects an entry the user just
    // removed (#11350).
    if (currentProjectId) {
      panelPersistence.flush();
      await panelPersistence.whenIdle().catch(() => {});
      markSwitch(PERF_MARKS.PROJECT_SWITCH_PERSIST_IDLE, traceMeta);
      if (requestId !== projectTransitionRequestId) return;
    }

    // Capture outgoing state just before firing, after the paint. The outgoing
    // view is not detached until the main process handles the IPC, so the panel
    // store still reflects the outgoing project here.
    const outgoingState = buildOutgoingStateIfHeld(currentProjectId);
    markSwitch(PERF_MARKS.PROJECT_SWITCH_SNAPSHOT_BUILT, {
      ...traceMeta,
      terminalCount: outgoingState?.terminals?.length ?? 0,
      tabGroupCount: outgoingState?.tabGroups?.length ?? 0,
    });

    // Fire-and-forget: the main process swaps WebContentsViews, so this
    // renderer gets detached. Don't write the response into stores — the
    // new view handles its own state independently. The one outcome read here
    // is a redirect to another window, which leaves this renderer on screen.
    markSwitch(PERF_MARKS.PROJECT_SWITCH_IPC_SENT, traceMeta);
    // Drain now: this view is about to be detached and its steady-state flush
    // may never tick again before it is cached or evicted.
    flushPendingPerfMarks();
    const { entryPoint: _entryPoint, ...switchOptions } = options ?? {};
    projectClient.switch(projectId, outgoingState, { ...switchOptions, trace }).then(
      (result) => {
        settleOutgoingDrafts(currentProjectId, outgoingState);
        if (requestId !== projectTransitionRequestId) return;
        settleRedirectedTransition(result, set, get, before);
      },
      (error) => {
        settleOutgoingDrafts(currentProjectId, outgoingState);
        if (requestId !== projectTransitionRequestId) {
          return;
        }
        if (
          holdTransitionForMemoryPressure(set, get, projectId, error, (anyway) => {
            void get().switchProject(projectId, { ...options, ignoreMemoryPressure: anyway });
          })
        ) {
          return;
        }
        if (openNonGitFolderDialogForTransition(set, get, projectId, error)) {
          return;
        }
        logErrorWithContext(error, {
          operation: "switch_project",
          component: "projectStore",
          details: { projectId },
        });
        const message = getProjectOpenErrorMessage(error);
        notify({
          type: "error",
          title: "Couldn't switch project",
          message,
          actions: transitionRecoveryActions(
            error,
            () => {
              // `options` rides the retry. Without it the retry is a different
              // request from the one that failed: a switch launched to open a
              // specific agent (`pilot.openRun` sends the run as a
              // `focusIntent`) succeeded on the second press and landed in the
              // project with nothing opened, which reads as the retry half
              // working.
              void get().switchProject(projectId, options);
            },
            () => void get().switchProject(projectId, { ...options, showInOtherWindow: true })
          ),
        });
        // The switch failed before the view swap, so this outgoing renderer stays
        // visible — clear the busy flag here (a real switch never reaches this
        // renderer again, so only a redirect clears on success).
        set({ error: message, isLoading: false, isSwitching: false, switchingToProjectId: null });
      }
    );
  },

  setWorktreeLoadError: (worktreeLoadError) => {
    set({ worktreeLoadError });
  },

  /**
   * Force-clears the switch busy state (#10736 follow-up). The happy path
   * deliberately leaves `isSwitching`/`isLoading` set on the outgoing renderer
   * (the view is detached and replaced, so it never re-renders) — but that
   * renderer is kept in the LRU view cache and reactivated on a later switch
   * *back*, where it would otherwise resurface its stale flags: `ProjectSwitcher`
   * shows a stuck busy spinner and stays disabled on the stuck `isLoading`. This
   * is the reset `useClearSwitchBusyStateOnReveal` calls when a cached view
   * returns to the foreground.
   *
   * Gated on a switch actually being flagged so it never clobbers an unrelated
   * `isLoading` (load/add/remove also use it); `isLoading` is only reset here
   * because, in that branch, the in-flight load was the switch's own — a
   * reactivated parked view has no other operation running. Idempotent.
   */
  clearSwitching: () => {
    if (!get().isSwitching && get().switchingToProjectId === null) return;
    set({ isSwitching: false, switchingToProjectId: null, isLoading: false });
  },

  updateProject: async (id, updates) => {
    const write: OptimisticProjectWrite = { status: "pending" };

    // Optimistic apply — no isLoading spinner; UI reflects the change immediately
    set((state) => ({
      error: null,
      projects: state.projects.map((p) =>
        p.id === id ? applyOptimisticProjectUpdate(p, updates, write) : p
      ),
      currentProject:
        state.currentProject?.id === id
          ? applyOptimisticProjectUpdate(state.currentProject, updates, write)
          : state.currentProject,
    }));

    try {
      await projectClient.update(id, updates);
      write.status = "saved";
    } catch (error) {
      write.status = "failed";
      // Undo only the fields this write still owns (#17520): other projects'
      // saved edits, a newer selection, and other operations' isLoading stay.
      set((state) => {
        let rolledBack = false;
        const projects = state.projects.map((p) => {
          if (p.id !== id) return p;
          const restored = rollbackOptimisticProjectUpdate(p, write);
          if (restored !== p) rolledBack = true;
          return restored;
        });
        // Reloads replace list rows but never currentProject, so its own write
        // history can predate Main's value. Like the success path, re-sync it
        // from the list row (this write's fields only), or its claims if no row.
        const row = projects.find((p) => p.id === id);
        return {
          projects: rolledBack ? projects : state.projects,
          currentProject:
            state.currentProject?.id === id
              ? row
                ? syncProjectFields(state.currentProject, row, Object.keys(updates))
                : rollbackOptimisticProjectUpdate(state.currentProject, write)
              : state.currentProject,
          error: "Failed to update project",
        };
      });
      logErrorWithContext(error, {
        operation: "update_project",
        component: "projectStore",
        details: { projectId: id, updates },
      });
      throw error;
    }

    // Reconcile with server-side normalization in the background. loadProjects
    // only fills currentProject when it's null, so explicitly re-sync the
    // active project from the reloaded list to pick up any normalization.
    await get().loadProjects();
    if (get().currentProject?.id === id) {
      const reconciled = get().projects.find((p) => p.id === id);
      if (reconciled) set({ currentProject: reconciled });
    }
  },

  enableInRepoSettings: async (id) => {
    const updatedProject = await projectClient.enableInRepoSettings(id);
    set((state) => ({
      projects: state.projects.map((p) => (p.id === id ? updatedProject : p)),
      currentProject: state.currentProject?.id === id ? updatedProject : state.currentProject,
    }));
    return updatedProject;
  },

  disableInRepoSettings: async (id) => {
    const updatedProject = await projectClient.disableInRepoSettings(id);
    set((state) => ({
      projects: state.projects.map((p) => (p.id === id ? updatedProject : p)),
      currentProject: state.currentProject?.id === id ? updatedProject : state.currentProject,
    }));
    return updatedProject;
  },

  removeProject: async (id) => {
    set({ isLoading: true, error: null });
    try {
      await projectClient.remove(id);
      await get().loadProjects();
      if (get().currentProject?.id === id) {
        set({ currentProject: null });
      }
      useUrlHistoryStore.getState().removeProjectHistory(id);
      for (const slot of ASSISTANT_SLOTS) {
        useHelpPanelStore.getState().clearHibernateSession(id, slot);
      }
      set({ isLoading: false });
    } catch (error) {
      logErrorWithContext(error, {
        operation: "remove_project",
        component: "projectStore",
        details: { projectId: id },
      });
      set({ error: "Failed to remove project", isLoading: false });
    }
  },

  closeProject: async (projectId, options) => {
    const currentProjectId = get().currentProject?.id;

    // Prevent closing active project unless explicitly killing terminals (stop mode).
    if (projectId === currentProjectId && !options?.killTerminals) {
      throw new Error("Cannot close the active project. Switch to another project first.");
    }

    try {
      const result = await projectClient.close(projectId, options);

      const action = options?.killTerminals ? "killed" : "backgrounded";
      logDebug("[ProjectStore] Closed project", { action, projectId });

      // Refresh project list to get updated status
      await get().loadProjects();

      return result;
    } catch (error) {
      logErrorWithContext(error, {
        operation: "close_project",
        component: "projectStore",
        details: { projectId, killTerminals: options?.killTerminals },
      });
      throw error;
    }
  },

  closeActiveProject: async (projectId) => {
    const currentProjectId = get().currentProject?.id;
    if (projectId !== currentProjectId) {
      throw new Error("Project is not currently active");
    }

    cancelProjectReadRequests();

    try {
      // Closing the active project deletes its persisted panel state in main.
      // Drop any queued renderer-side saves so a debounce cannot rewrite the
      // just-deleted state while terminals are being killed.
      panelPersistence.cancel();
      const result = await projectClient.close(projectId, { killTerminals: true });
      panelPersistence.cancel();
      cancelProjectReadRequests();

      logDebug("[ProjectStore] Closed active project, transitioning to no-project state", {
        projectId,
      });

      clearFleetArmingThroughAccessor();
      set({ currentProject: null, worktreeLoadError: null });
      clearPanelStoreForSwitchThroughAccessor();
      await get().loadProjects();

      return result;
    } catch (error) {
      logErrorWithContext(error, {
        operation: "close_active_project",
        component: "projectStore",
        details: { projectId },
      });

      if (get().currentProject?.id === projectId) {
        cancelProjectReadRequests();
        set({ currentProject: null });
        void get().loadProjects();
      }

      throw error;
    }
  },

  dropToNoProject: () => {
    // The ids main just captured are written into the saved snapshots; from
    // here any further renderer save would overwrite them with a snapshot taken
    // before the kill.
    panelPersistence.cancel();
    cancelProjectReadRequests();

    // The window's WebContentsView IS this project's renderer, so dropping
    // currentProject re-renders it to the welcome screen. Main deliberately
    // leaves that view alive — destroying it would blank the window, since the
    // unbound first-run welcome view is closed for good once a project paints.
    clearFleetArmingThroughAccessor();
    const droppedProjectId = get().currentProject?.id;
    droppedView = droppedProjectId
      ? { projectId: droppedProjectId, claimed: false, generation: ++dropGeneration }
      : null;
    set({ currentProject: null, worktreeLoadError: null });
    // The project's terminals are gone, so their xterm instances go too: a
    // restore re-adds the same ids, and reusing an instance would carry the dead
    // process's parser state and screen modes into the respawned one.
    clearPanelStoreForSwitchThroughAccessor({ destroyInstances: true });
    // Until this view's layout is put back, an assistant's close reads no
    // panel as missing (#18176).
    markPanelsCleared();
  },

  sleepProject: async (projectId, options) => {
    const isActive = get().currentProject?.id === projectId;

    // Main broadcasts `project:slept` while this call is still in flight, and
    // every window listens. Mark the request as ours so THIS window transitions
    // through the ordered path below (flush → teardown → cancel) instead of the
    // listener's bare drop, and doesn't tell the user about something they just
    // asked for.
    selfInitiatedSleeps.add(projectId);
    try {
      // A restore still adding this project's panels would keep spawning
      // terminals after the teardown below.
      if (isActive && viewRestoreInFlight) await viewRestoreInFlight;
      if (isActive) {
        // Sleep's whole point is that main writes each captured agentSessionId
        // back into the SAVED panel snapshots. A debounced renderer save still
        // in flight would land after that write and clobber the ids, so push
        // the pending layout now and wait for main to acknowledge it BEFORE
        // asking for the teardown. (Close cancels instead — it deletes the
        // state either way.)
        panelPersistence.flush();
        draftInputPersistence.flushAll();
        await Promise.all([
          panelPersistence.whenIdle(),
          // A failed draft write mustn't block the sleep the user asked for.
          draftInputPersistence.whenIdle().catch(() => {}),
        ]);
      }

      const projectName = get().projects.find((p) => p.id === projectId)?.name ?? "the project";
      const result = await projectClient.sleepProject(projectId, options);
      notifyPluginWorkStopped(projectName, result.pluginWorkStopped);

      if (isActive) {
        logDebug("[ProjectStore] Slept active project, transitioning to no-project state", {
          projectId,
        });
        get().dropToNoProject();
      }

      await get().loadProjects();

      return result;
    } catch (error) {
      logErrorWithContext(error, {
        operation: "sleep_project",
        component: "projectStore",
        details: { projectId, isActive },
      });
      throw error;
    } finally {
      selfInitiatedSleeps.delete(projectId);
    }
  },

  reopenProject: async (projectId, options) => {
    cancelMemoryPressureHold(PROJECT_OPEN_HOLD_KEY);
    const requestId = ++projectTransitionRequestId;
    const currentProjectId = get().currentProject?.id;
    const before: PreSwitchState = {
      error: get().error,
      worktreeLoadError: get().worktreeLoadError,
    };
    const trace = consumeSwitchTrace() ?? beginSwitchTrace(options?.entryPoint ?? "api");
    const traceMeta: Record<string, unknown> = { ...trace };
    markSwitch(PERF_MARKS.PROJECT_SWITCH_INTENT, { ...traceMeta, targetProjectId: projectId });

    // Flip the busy/switch flags first, then yield so the click stays responsive
    // before the heavy outgoing-state snapshot + IPC (see switchProject for the why).
    set({
      isLoading: true,
      isSwitching: true,
      switchingToProjectId: projectId,
      error: null,
      worktreeLoadError: null,
    });

    await yieldToPaint();
    markSwitch(PERF_MARKS.PROJECT_SWITCH_BUSY_PAINTED, traceMeta);
    if (requestId !== projectTransitionRequestId) return;

    // Settle pending/in-flight layout autosave so the outgoing delta is
    // computed against the acknowledged baseline (#11350; see switchProject).
    if (currentProjectId) {
      panelPersistence.flush();
      await panelPersistence.whenIdle().catch(() => {});
      markSwitch(PERF_MARKS.PROJECT_SWITCH_PERSIST_IDLE, traceMeta);
      if (requestId !== projectTransitionRequestId) return;
    }

    const outgoingState = buildOutgoingStateIfHeld(currentProjectId);
    markSwitch(PERF_MARKS.PROJECT_SWITCH_SNAPSHOT_BUILT, {
      ...traceMeta,
      terminalCount: outgoingState?.terminals?.length ?? 0,
      tabGroupCount: outgoingState?.tabGroups?.length ?? 0,
    });
    markSwitch(PERF_MARKS.PROJECT_SWITCH_IPC_SENT, traceMeta);
    flushPendingPerfMarks();
    const reopenOptions = {
      trace,
      ignoreMemoryPressure: options?.ignoreMemoryPressure,
      showInOtherWindow: options?.showInOtherWindow,
    };
    projectClient.reopen(projectId, outgoingState, reopenOptions).then(
      (result) => {
        settleOutgoingDrafts(currentProjectId, outgoingState);
        if (requestId !== projectTransitionRequestId) return;
        settleRedirectedTransition(result, set, get, before);
      },
      (error) => {
        settleOutgoingDrafts(currentProjectId, outgoingState);
        if (requestId !== projectTransitionRequestId) {
          return;
        }
        if (
          holdTransitionForMemoryPressure(set, get, projectId, error, (anyway) => {
            void get().reopenProject(projectId, { ...options, ignoreMemoryPressure: anyway });
          })
        ) {
          return;
        }
        if (openNonGitFolderDialogForTransition(set, get, projectId, error)) {
          return;
        }
        logErrorWithContext(error, {
          operation: "reopen_project",
          component: "projectStore",
          details: { projectId },
        });
        const message = getProjectOpenErrorMessage(error);
        notify({
          type: "error",
          title: "Couldn't reopen project",
          message,
          actions: transitionRecoveryActions(
            error,
            () => void get().reopenProject(projectId),
            () => void get().reopenProject(projectId, { ...options, showInOtherWindow: true })
          ),
        });
        // The reopen failed before the view swap, so this outgoing renderer stays
        // visible — clear the busy flag (mirrors switchProject). Guarded by the
        // requestId check above so a superseded reopen never clobbers a newer
        // transition's state.
        set({ error: message, isLoading: false, isSwitching: false, switchingToProjectId: null });
      }
    );
  },

  checkMissingProjects: async () => {
    const requestId = projectListRequestId;
    try {
      await projectClient.checkMissing();
      const projects = await projectClient.getAll();
      if (requestId !== projectListRequestId) {
        return;
      }
      set({ projects });
    } catch (error) {
      logErrorWithContext(error, {
        operation: "check_missing_projects",
        component: "projectStore",
      });
    }
  },

  locateProject: async (projectId) => {
    try {
      const updated = await projectClient.locate(projectId);
      if (updated) {
        // Reattaching preserves the project id (#11282), so the hibernated
        // Assistant conversation is still addressable and must be kept — this
        // used to clear it, which is what made a folder move lose the
        // conversation. Only a main-process invariant break could change the id
        // here; carry the entry over rather than silently dropping it.
        if (updated.id !== projectId) {
          migrateHibernateSession(projectId, updated.id, updated.path);
        }
        const projects = await projectClient.getAll();
        set({ projects });
      }
    } catch (error) {
      logErrorWithContext(error, {
        operation: "locate_project",
        component: "projectStore",
        details: { projectId },
      });
    }
  },

  openGitInitDialog: (
    directoryPath: string,
    options?: {
      step?: NonGitFolderStep;
      identity?: ProjectCreationIdentity;
      groupId?: string;
      disposition?: ProjectOpenDisposition;
    }
  ) => {
    set({
      gitInitDialogOpen: true,
      gitInitDirectoryPath: directoryPath,
      gitInitDialogStep: options?.step ?? "choice",
      gitInitIdentity: options?.identity ?? null,
      gitInitGroupId: options?.groupId ?? null,
      gitInitDisposition: options?.disposition ?? "default",
    });
  },

  closeGitInitDialog: () => {
    set({
      gitInitDialogOpen: false,
      gitInitDirectoryPath: null,
      gitInitIdentity: null,
      gitInitGroupId: null,
      gitInitDisposition: "default",
    });
  },

  handleGitInitSuccess: async (identity, groupId) => {
    // Snapshot before closing — closeGitInitDialog() clears path, identity,
    // group and disposition together, so anything read afterwards is reset.
    const directoryPath = get().gitInitDirectoryPath;
    const carried = identity ?? get().gitInitIdentity ?? undefined;
    const carriedGroupId = (groupId === undefined ? get().gitInitGroupId : groupId) ?? undefined;
    const disposition = get().gitInitDisposition;
    get().closeGitInitDialog();
    if (!directoryPath) return;
    // The folder is a repository now, so this add resolves a git root and clears
    // any lightweight flag the row was carrying. A workspace host already loaded
    // for it enumerated no worktrees, so it needs a reload to pick the new
    // repository up (#11405).
    const wasCurrent = get().currentProject?.path === directoryPath;
    await get().addProjectByPath(directoryPath, {
      identity: carried,
      groupId: carriedGroupId,
      disposition,
    });
    if (wasCurrent) {
      try {
        await worktreeClient.retryProjectLoad();
      } catch (error) {
        logErrorWithContext(error, {
          operation: "reload_after_git_init",
          component: "projectStore",
          details: { path: directoryPath },
        });
      }
    }
  },

  openWithoutGit: async () => {
    const directoryPath = get().gitInitDirectoryPath;
    const groupId = get().gitInitGroupId ?? undefined;
    const disposition = get().gitInitDisposition;
    get().closeGitInitDialog();
    if (directoryPath) {
      await get().addProjectByPath(directoryPath, { gitBacked: false, groupId, disposition });
    }
  },

  openCreateFolderDialog: () => {
    set({ createFolderDialogOpen: true });
  },

  closeCreateFolderDialog: () => {
    set({ createFolderDialogOpen: false });
  },

  createProjectFolder: async (parentPath, folderName, emoji, options) => {
    const newFolderPath = await projectClient.createFolder(
      parentPath,
      folderName,
      options?.template
    );
    // A brand-new folder is never a repo, so this always lands in the
    // NOT_A_GIT_REPO branch below and re-emerges in the git-init dialog — the
    // identity, group and chosen window ride along so that dialog neither
    // re-asks nor forgets where the project was meant to be filed and opened.
    await get().addProjectByPath(newFolderPath, {
      identity: emoji ? { name: folderName, emoji } : undefined,
      groupId: options?.groupId,
      disposition: options?.disposition,
    });
  },

  openCloneRepoDialog: () => {
    set({ cloneRepoDialogOpen: true });
  },

  closeCloneRepoDialog: () => {
    set({ cloneRepoDialogOpen: false });
  },

  handleCloneSuccess: async (clonedPath, identity, options) => {
    get().closeCloneRepoDialog();
    await get().addProjectByPath(clonedPath, {
      identity,
      groupId: options?.groupId,
      disposition: options?.disposition,
    });
  },

  startBackgroundClone: async (request, options) => {
    const { project } = await projectClient.startBackgroundClone(request);
    get().closeCloneRepoDialog();
    // The clone is running whatever happens next: an open that fails leaves it
    // in the switcher, still cloning.
    try {
      await get().loadProjects();
      if (options?.disposition === "new") {
        await openInNewWindow(project.path, () => {
          void get().switchProject(project.id, { showInOtherWindow: true });
        });
        return;
      }
      await get().switchProject(project.id);
    } catch (error) {
      logErrorWithContext(error, {
        operation: "open_cloning_project",
        component: "projectStore",
        details: { projectId: project.id },
      });
    }
  },
});

// Rebuilt only when `projects` changes, so sets of transient fields (`isLoading`,
// `error`) leave the persisted slice unchanged and skip serialization.
const persistedProjects = stableProjection((projects: Project[]) =>
  projects.map(({ lastKnownStats: _lastKnownStats, ...rest }) => rest)
);

export const useProjectStore = create<ProjectState>()(
  subscribeWithSelector(
    persist(
      (...a) => ({
        ...createProjectStore(...a),
      }),
      {
        name: "project-storage",
        storage: createSafeJSONStorage(),
        partialize: (state) => ({
          // `lastKnownStats` is main-owned (issue #11078): it is written to the
          // SQLite project row on a clean stats poll and arrives here via boot
          // hydration and the project-switch broadcast. Persisting it locally
          // too would make this blob a second durable writer — and a lossy one,
          // since every `WebContentsView` serializes the whole `projects` array
          // from its own copy, so a view holding a stale snapshot would clobber
          // a newer one. Strip it and let main stay authoritative.
          projects: persistedProjects(state.projects),
        }),
        merge: (persistedState, currentState) => {
          const persisted = persistedState as { projects?: unknown } | undefined;
          const projects = Array.isArray(persisted?.projects)
            ? persisted.projects.filter(isPersistedProject)
            : currentState.projects;
          return {
            ...currentState,
            projects,
          };
        },
      }
    )
  )
);

registerPersistedStore({
  storeId: "projectStore",
  store: useProjectStore,
  persistedStateType: "{ projects: Project[] }",
});

// Registered here rather than in `rendererStoreOrchestrator` so the accessor
// wiring never forces an eager import of this store singleton into the
// orchestrator's module graph. The closure resolves `getState()` lazily, so it
// always reads the live project list.
setProjectPathIndexAccessor(() => {
  const index = new Map<string, string>();
  for (const project of useProjectStore.getState().projects) {
    if (project.path) index.set(project.id, project.path);
  }
  return index;
});

setCurrentProjectAwaitingCloneAccessor(() =>
  isAwaitingClone(useProjectStore.getState().currentProject)
);

setCurrentProjectIdAccessor(() => useProjectStore.getState().currentProject?.id ?? null);

// Break circular dependency by injecting project ID getter. Falls back to the
// view's own workspace id so a scratch view — which has no Project row, and so
// no `currentProject` — still persists its panel grid instead of silently
// skipping every save (#11484). Same pattern as the PTY-ownership fix in
// `panelRegistry/addPanel` and `restart`.
//
// The fallback is deliberately narrow. `currentProject` is also null for a
// *closed* project, and persisting there would let a view that restored nothing
// overwrite that project's saved grid with an empty one. Only an id that names
// no project row at all is a scratch, which mirrors how Main resolves a sender's
// workspace in `resolveScopedProjectForIpcContext`.
panelPersistence.setProjectIdGetter(() => {
  const { currentProject, projects } = useProjectStore.getState();
  if (currentProject?.id) return currentProject.id;

  const viewWorkspaceId = getViewWorkspaceId();
  if (!viewWorkspaceId) return undefined;
  return projects.some((candidate) => candidate.id === viewWorkspaceId)
    ? undefined
    : viewWorkspaceId;
});

// Keep this renderer's cached project state in sync when another renderer
// (e.g., the welcome view where the onboarding wizard ran) adds, updates,
// or removes a project. Each project view runs its own zustand store, so
// without these subscriptions a stale view will keep showing old project
// names or miss newly-added projects entirely.
if (typeof window !== "undefined" && window.electron?.project) {
  const listenerState = getProjectStoreListenerState();
  listenerState.applyUpdated = (updated) => {
    let priorPath: string | undefined;
    let isCurrentView = false;
    let cloneLanded = false;
    useProjectStore.setState((state) => {
      const prior = state.projects.find((p) => p.id === updated.id);
      priorPath = prior?.path;
      isCurrentView = state.currentProject?.id === updated.id;
      cloneLanded =
        isCurrentView && isAwaitingClone(state.currentProject) && !isAwaitingClone(updated);
      const projects = prior
        ? state.projects.map((p) => (p.id === updated.id ? updated : p))
        : [...state.projects, updated];
      const currentProject =
        state.currentProject?.id === updated.id ? updated : state.currentProject;
      return { projects, currentProject };
    });
    // The clone this view was showing has its checkout now (#16352). Everything
    // a project view loads at start (worktrees, recipes, presets, plugins) was
    // skipped for want of a folder, so the view starts over as a normal project.
    // Main loaded the window's workspace before saying so.
    if (cloneLanded) {
      reloadView();
      return;
    }
    // A folder move/reattach keeps the id but changes the path (#11282); repoint
    // the hibernated Assistant cwd so a later resume lands in the new folder.
    if (priorPath && priorPath !== updated.path) {
      const from = priorPath;
      const to = updated.path;
      rebaseHibernateSessionCwd(updated.id, from, to);
      // Phase 3 relocates an OPEN project without reloading its view, so this
      // view's LIVE panel/worktree stores still hold old-root paths. Rebase them
      // in place so panels stay bound to their (renamed) worktrees. Lazily
      // imported so the panel/worktree stores never enter this module's eval
      // graph (store-init-order); only run for the view actually showing it.
      if (isCurrentView) {
        void import("./rebaseProjectViewRuntimePaths").then((m) =>
          m.rebaseProjectViewRuntimePaths(from, to)
        );
      }
    }
  };
  listenerState.applyRemoved = (projectId) => {
    useProjectStore.setState((state) => {
      const projects = state.projects.filter((p) => p.id !== projectId);
      const currentProject = state.currentProject?.id === projectId ? null : state.currentProject;
      return { projects, currentProject };
    });
  };
  // The worktree-load-status event resolves the banner for the project this
  // view now shows. The production path targets a single view, but the legacy
  // path broadcasts to every view (incl. LRU-cached other-project views), so
  // ignore events whose projectId doesn't match this view's current project.
  // The guard is *permissive*: a cold-started view may receive the event before
  // `getCurrentProject()` has populated `currentProject`, so a null
  // currentProject still accepts the targeted event rather than dropping it.
  listenerState.applyWorktreeLoadStatus = (payload) => {
    useProjectStore.setState((state) => {
      if (state.currentProject && state.currentProject.id !== payload.projectId) {
        return state;
      }
      return { worktreeLoadError: payload.worktreeLoadError };
    });
  };

  // Main pushes this when the user tries to open a folder that isn't a repo yet
  // (Dock drop, Cmd+O, Recent Projects). It reuses the same dialog the renderer
  // opens for its own add-project flow, so confirm/cancel behave identically.
  //
  // Dropping several folders at once fires one event each, and the dialog holds
  // a single path. Ignore arrivals while one is already open rather than
  // swapping the path underneath it: mid-initialization, a swap would init the
  // first folder but hand the second to `handleGitInitSuccess`, leaving the
  // first initialized-but-not-added and the second added without being touched.
  listenerState.applyOpenGitInitDialog = ({ directoryPath }) => {
    if (useProjectStore.getState().gitInitDialogOpen) return;
    useProjectStore.getState().openGitInitDialog(directoryPath);
  };

  const projectApi = window.electron.project;
  if (projectApi.onUpdated && !listenerState.updatedRegistered) {
    listenerState.updatedRegistered = true;
    projectApi.onUpdated((updated) => {
      if (!updated || typeof updated !== "object") return;
      listenerState.applyUpdated?.(updated as Project);
    });
  }
  if (projectApi.onRemoved && !listenerState.removedRegistered) {
    listenerState.removedRegistered = true;
    projectApi.onRemoved((projectId) => {
      listenerState.applyRemoved?.(projectId);
    });
  }
  // Guarded like onUpdated/onRemoved above: partial environments (and test
  // doubles that only stub the methods they exercise) may not expose this.
  if (
    typeof projectClient.onWorktreeLoadStatus === "function" &&
    !listenerState.worktreeLoadStatusRegistered
  ) {
    listenerState.worktreeLoadStatusRegistered = true;
    projectClient.onWorktreeLoadStatus((payload) => {
      listenerState.applyWorktreeLoadStatus?.(payload);
    });
  }
  // Registered at module scope (not in a React effect) so it is wired before the
  // renderer finishes loading — main gates its cold-launch send on
  // `did-finish-load`, which can fire before any component mounts.
  if (
    typeof projectApi.onOpenGitInitDialog === "function" &&
    !listenerState.openGitInitDialogRegistered
  ) {
    listenerState.openGitInitDialogRegistered = true;
    projectApi.onOpenGitInitDialog((payload) => {
      listenerState.applyOpenGitInitDialog?.(payload);
    });
  }
}
