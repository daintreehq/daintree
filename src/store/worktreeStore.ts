import { create, type StateCreator } from "zustand";
import {
  peek as peekTerminalService,
  with as withTerminalService,
} from "@/services/terminal/terminalInstanceServiceAccessor";
import {
  clearWorktreeRevealObligations,
  replaceWorktreeRevealObligations,
} from "@/services/terminal/worktreeRevealCoordinator";
import { TerminalRefreshTier, isGridPanelLocation, isPtyPanel } from "@shared/types/panel";
import { panelKindHasPty } from "@shared/config/panelKindRegistry";
import type { Issue, PR } from "@shared/types/forge";
import type { FleetScopeToken } from "@shared/types/worktree";
import { useFocusStore } from "@/store/focusStore";
import { usePanelStore } from "@/store/panelStore";
import { useDiffViewedStore } from "@/store/diffViewedStore";
import { logErrorWithContext } from "@/utils/errorContext";
import { logDebug } from "@/utils/logger";
import { noteViewSwitch } from "@/utils/switchTrace";
import { PERF_MARKS } from "@shared/perf/marks";
import { isRendererPerfCaptureEnabled, markRendererPerformance } from "@/utils/performance";
import { getFleetArmedIds, getFleetLastArmedId } from "./storeAccessors";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { pathComparisonKey } from "@shared/utils/path";
import { isHostWindows } from "@/hooks/useHostPlatform";
import {
  getHostOwnedStateEpoch,
  sendHostOwnedWrite,
  supersedeDeferredHostOwnedWrite,
} from "@/store/persistence/hostOwnedWrites";

let createDialogOpenings = 0;

interface CreateDialogState {
  isOpen: boolean;
  initialIssue: Issue | null;
  initialPR: PR | null;
  initialRecipeId: string | null;
  /** A failed creation's request, when this opening is its Retry. */
  restoreDraft: PendingCreationDraft | null;
  onCreated?: (worktreeId: string) => void;
  /**
   * The panel kind of the project plugin's `worktreeCreate` view this opening
   * was handed to. Per opening, so "Standard dialog…" can move one opening to
   * the stock dialog without touching the saved choice; absent, the stock
   * dialog shows.
   */
  surfacePanelKindId?: string;
  /** Identifies this opening, so a plugin view's late `close()` can't end a later one. */
  openingId?: number;
}

/**
 * The request a creation was submitted with, so its Retry reopens the dialog
 * as it was rather than at the defaults. In memory only, like the prompt it
 * carries.
 */
export interface PendingCreationDraft {
  path: string;
  branch: string;
  issue?: Issue | null;
  /**
   * Whether the original dialog was opened for an issue, which picks the
   * remembered setup it reads and writes — not whether an issue got linked.
   */
  openedForIssue?: boolean;
  pr?: PR | null;
  baseBranch?: string;
  branchMode?: "new" | "existing";
  fromRemote?: boolean;
  worktreeMode?: string;
  recipeId?: string | null;
  agentId?: string | null;
  /** What the user typed, without the issue quote it may have gone with. */
  prompt?: string;
  /** Whether the issue was to be quoted ahead of `prompt`. */
  includeIssue?: boolean;
  /** Whether the worktree was to open on its environment's machine once provisioned. */
  openOnMachine?: boolean;
}

export interface PendingCreation extends PendingCreationDraft {
  startedAt: number;
  status: "creating" | "error";
  error?: string;
}

/**
 * The key of the pending creation for `path`, however the two are spelled. The
 * dialog keys a row by the path the user typed, while the host's worktree id is
 * the realpath: on Windows a typed `c:/dev/app-worktrees/x` comes back as
 * `C:\Dev\app-worktrees\x`, backslashed and in the on-disk case.
 */
function findPendingCreationKey(
  pending: Map<string, PendingCreation>,
  path: string
): string | undefined {
  if (pending.has(path)) return path;
  // Off Windows the host reports the spelling the dialog keyed, so an exact
  // match is the whole rule.
  if (pending.size === 0 || !isHostWindows()) return undefined;
  const options = { caseInsensitive: true };
  const target = pathComparisonKey(path, options);
  for (const key of pending.keys()) {
    if (pathComparisonKey(key, options) === target) return key;
  }
  return undefined;
}

/**
 * A worktree whose directory is gone but whose terminals are still alive
 * (#11232). Deleting a worktree used to kill every terminal that belonged to
 * it, which silently destroyed an agent's conversation — most painfully when
 * the agent deleted its *own* worktree via the `worktree.delete` action.
 *
 * The row keeps the sidebar row alive so those terminals have somewhere to
 * live until the user drags them to another worktree or dismisses the row.
 * Only display metadata is snapshotted here: membership is *derived* from the
 * panel store (see `getDeletedWorktreeTerminalIds`), so a terminal leaving by
 * any route — moved, trashed, killed, or exited — shrinks the row without
 * this store having to observe terminal lifecycle events at all.
 */
/**
 * Why a deleted-worktree row's auto-cleanup countdown is holding. Ordered by
 * the precedence the sweep evaluates them in: an open confirm dialog outranks
 * a drag, which outranks a still-working agent.
 */
export type DeletedWorktreeHoldReason = "confirm" | "drag" | "agent";

export interface DeletedWorktree {
  id: string;
  /**
   * Last known display name — the branch, or the directory name when the
   * worktree had no branch to speak of (detached HEAD). Snapshotted because
   * nothing can look it up again: git has forgotten the worktree entirely.
   */
  title: string;
  path: string;
  /**
   * The worktree's `.git/worktrees/<name>` handle, when it was known.
   *
   * Kept because the id is a path and paths are re-minted: a `git worktree
   * move` — or the same worktree spelled through a symlink — produces a "new"
   * worktree that is really this one. The handle is what identifies it across
   * that, so a row recorded for a worktree that turns out to be alive can be
   * withdrawn instead of quietly trashing its agents (#11388, #11911).
   */
  gitDir?: string;
  deletedAt: number;
  /**
   * When the row's auto-cleanup fires (terminals move to trash, row goes).
   * `null` while cleanup is off or the countdown hasn't been armed yet. Owned
   * entirely by the cleanup sweep (`deletedWorktreeCleanup.ts`), which arms,
   * holds, and fires it — nothing else writes this.
   *
   * A row is recorded UNARMED and the sweep arms it on its first tick with the
   * view awake, charging any time since `deletedAt` the view spent cached or
   * hidden at the slowed unobserved rate rather than in real time (#11259,
   * #13538).
   */
  expiresAt: number | null;
  /**
   * Why the countdown is currently held, or `null` while it is running. The
   * sweep pins `expiresAt` to the remaining it had when the hold began, so the
   * row's readout freezes instead of snapping back to full; this field is what
   * lets the card say *why* rather than just appearing stuck (#11259).
   */
  holdReason: DeletedWorktreeHoldReason | null;
  /**
   * The remaining the sweep is holding the countdown at, set exactly while
   * `holdReason` is. `expiresAt` is re-pinned to `now + heldRemainingMs` on
   * every pass against the sweep's own clock, so this is what a held readout
   * shows: the card's clock sleeps through a hold (#17051), and inferring the
   * held value from the deadline cannot follow the sweep's re-arms.
   */
  heldRemainingMs?: number;
  /**
   * Identity anchor for where the row renders: the id of the live worktree that
   * sat immediately after this row in the last published sidebar order (its
   * successor). The successor identity is captured once, at deletion; its
   * current position is re-resolved every render, so the row renders just
   * before that neighbour wherever it now sits — and follows it through a
   * reorder — never trusting a raw index that a later, unrelated worktree could
   * reclaim once the list empties and regrows past it (#11400). `null` when the
   * row was last in the order (no successor) or was not visible at all (filtered
   * out, or deleted before the sidebar rendered it). An anchor that no longer
   * resolves trails the list — or, inside a deleted-worktree group, defers to
   * whichever sibling's anchor still resolves.
   */
  pinnedBeforeWorktreeId: string | null;
}

/**
 * The sidebar's most recent visible worktree order, published by
 * `SidebarContent` so a deleted worktree can anchor its row to the live
 * neighbour it sat above.
 *
 * Deliberately a module-level value rather than store state: it changes on
 * every filter/sort keystroke and is read exactly once (at deletion), so
 * putting it in the store would re-render every subscriber for data nothing
 * renders from.
 */
let lastSidebarWorktreeOrder: readonly string[] = [];

export function recordSidebarWorktreeOrder(ids: readonly string[]): void {
  lastSidebarWorktreeOrder = ids;
}

/**
 * The id of the worktree that immediately followed `worktreeId` in the last
 * published sidebar order — the anchor a deleted row renders before. `null`
 * when `worktreeId` was last (no successor) or absent from the order; both
 * trail. Anchoring to an id rather than an index is what stops a stale slot
 * from being reclaimed after the list empties and regrows (#11400).
 */
export function getPinnedDeletedWorktreeAnchorId(worktreeId: string): string | null {
  const index = lastSidebarWorktreeOrder.indexOf(worktreeId);
  return index === -1 ? null : (lastSidebarWorktreeOrder[index + 1] ?? null);
}

/**
 * Build the row a deleted worktree's surviving terminals live on.
 *
 * Shared because three paths reach this state and must produce byte-identical
 * records: the `worktree-removed` event, the map-diff backstop that catches
 * removals which never fired one, and hydration rebuilding a row whose store
 * died with the project view. `addDeletedWorktree` is first-write-wins, so
 * whichever path arrives first decides the row — and on a normal removal the
 * backstop fires FIRST, synchronously inside `applyRemove`'s `set()`, before
 * the event handler that used to be the only author. Anything the backstop
 * couldn't reconstruct would therefore be silently lost, not merely deferred.
 *
 * `title` and `path` fall back to the id because a worktree id IS its path:
 * git has forgotten the worktree, so the id is the only surviving description
 * of it, and the basename is the closest thing to the branch name that's left.
 */
export function createDeletedWorktreeRecord(
  worktreeId: string,
  metadata?: { title?: string | null; path?: string | null; gitDir?: string | null }
): DeletedWorktree {
  const path = metadata?.path ?? worktreeId;
  return {
    id: worktreeId,
    title: metadata?.title ?? basenameOf(path) ?? "Unknown",
    path,
    ...(metadata?.gitDir ? { gitDir: metadata.gitDir } : {}),
    deletedAt: Date.now(),
    // Recorded UNARMED: the sweep arms it on its first tick with the view
    // awake, charging unobserved time at the slowed rate. A wall-clock
    // deadline stamped here would spend that time in real time instead, and
    // the sweep cannot write deadlines for a view nobody can see (#11259).
    expiresAt: null,
    holdReason: null,
    pinnedBeforeWorktreeId: getPinnedDeletedWorktreeAnchorId(worktreeId),
  };
}

/** Last path segment, or null when the path is empty or all separators. */
function basenameOf(path: string): string | null {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? null;
}

/**
 * Terminals still held by a deleted worktree's row.
 *
 * Mirrors `bulkTrashByWorktree`'s filter exactly (trash + overlay + dialog
 * excluded) so
 * the count shown in the dismiss confirm always matches what dismissing
 * actually closes (#9699). Overlay panels are the Daintree Assistant, not
 * worktree sessions.
 */
export function getDeletedWorktreeTerminalIds(worktreeId: string): string[] {
  return selectDeletedWorktreeTerminalIds(usePanelStore.getState(), worktreeId);
}

/** {@link getDeletedWorktreeTerminalIds} over a given panel-store state, for selectors. */
export function selectDeletedWorktreeTerminalIds(
  state: Pick<ReturnType<typeof usePanelStore.getState>, "panelIdsByWorktreeId" | "panelsById">,
  worktreeId: string
): string[] {
  const { panelIdsByWorktreeId, panelsById } = state;
  const ids = panelIdsByWorktreeId[worktreeId];
  if (!ids || ids.length === 0) return [];
  return ids.filter((id) => {
    const panel = panelsById[id];
    return (
      panel != null &&
      panel.location !== "trash" &&
      panel.location !== "overlay" &&
      panel.location !== "dialog"
    );
  });
}

/**
 * Deleted rows collapse into a single summary row once this many pile up
 * (#11260). A lone deleted worktree keeps the familiar full card; the second
 * one forms the group, because two full-height ghost cards is already the
 * point where the sidebar stops being readable.
 */
export const DELETED_WORKTREE_GROUP_THRESHOLD = 2;

/**
 * Latch the group shut once the cohort can no longer form one, so the next
 * burst opens collapsed instead of inheriting an expansion from the last one.
 */
function collapseGroupBelowThreshold(
  state: { deletedWorktreeGroupExpanded: boolean },
  remaining: number
): { deletedWorktreeGroupExpanded?: boolean } {
  if (remaining >= DELETED_WORKTREE_GROUP_THRESHOLD) return {};
  return state.deletedWorktreeGroupExpanded ? { deletedWorktreeGroupExpanded: false } : {};
}

interface QuickCreateState {
  isOpen: boolean;
  issue: Issue | null;
  pr: PR | null;
}

interface BulkCreateDialogState {
  isOpen: boolean;
  mode: "issue" | "pr";
  selectedIssues: Issue[];
  selectedPRs: PR[];
  onComplete?: () => void;
}

interface CrossDiffDialogState {
  isOpen: boolean;
  initialWorktreeId: string | null;
}

interface WorktreeSelectionState {
  activeWorktreeId: string | null;
  /**
   * The last *durable* worktree selection — the one that should round-trip
   * across project switches. Diverges from `activeWorktreeId` when a worktree
   * becomes active incidentally (a terminal in another worktree gains focus;
   * see `selectWorktree({ source: "focus" })`). Such focus promotions update
   * `activeWorktreeId` for the session but must not become the persisted
   * restore point, or an unrelated operation (e.g. a batch PR merge spinning up
   * temporary worktrees) could leave the project restoring a stray temp
   * worktree instead of root (#9512).
   */
  restoreWorktreeId: string | null;
  focusedWorktreeId: string | null;
  pendingWorktreeId: string | null;
  pendingCreations: Map<string, PendingCreation>;
  /**
   * Deleted worktrees whose terminals outlived them, keyed by the former
   * worktree id (#11232). In-memory only — a deleted directory no longer
   * exists and git has forgotten the worktree, so there is nothing for the
   * restore pipeline's cwd inference to resolve on the next launch.
   */
  deletedWorktrees: Map<string, DeletedWorktree>;
  /**
   * Whether the collapsed deleted-worktree group is showing its member cards
   * (#11260). Session-only, like `expandedTerminals` — `deletedWorktrees` is
   * itself in-memory, so persisting this would outlive everything it describes.
   * Latches back to `false` whenever the cohort drops below the group
   * threshold, so a later burst never inherits a stale expansion.
   */
  deletedWorktreeGroupExpanded: boolean;
  expandedWorktrees: Set<string>;
  expandedTerminals: Set<string>;
  createDialog: CreateDialogState;
  bulkCreateDialog: BulkCreateDialogState;
  quickCreate: QuickCreateState;
  crossDiffDialog: CrossDiffDialogState;
  _policyGeneration: number;
  lastFocusedTerminalByWorktree: Map<string, string>;
  /**
   * Maximize state for every worktree that is *not* the active one (#11183).
   *
   * The panel store's `maximizedId`/`maximizeTarget`/`preMaximizeLayout` are
   * flat singular fields describing what the grid is showing *right now*, so
   * they can only ever describe one worktree. Left alone across a switch, they
   * keep pointing at a panel the incoming worktree doesn't own — `ContentGrid`
   * takes its maximize branch, fails to find the target among the active
   * worktree's grid panels, and renders nothing.
   *
   * Invariant: a worktree's maximize lives in exactly ONE place — the panel
   * store's flat fields while it is active, this map while it is not. Switching
   * out writes the outgoing worktree's slot; switching in deletes the incoming
   * one (restorable or not) and moves it back into the flat fields.
   */
  maximizeByWorktree: Map<string, WorktreeMaximizeSnapshot>;
  isFleetScopeActive: boolean;
  _previousActiveWorktreeId: string | null;
  /** Durable selection captured at fleet-scope entry, restored on exit (#9512). */
  _previousRestoreWorktreeId: string | null;
  _fleetScopeToken: FleetScopeToken | null;

  /**
   * `persist: false` makes the activation session-scoped: the in-memory
   * selection moves, but neither `restoreWorktreeId` nor the main-process
   * `activeWorktreeId` slot is written. That slot is app-global — shared by
   * every project — so a worktree-less workspace clearing it would wipe the
   * saved selection of the git-backed project that owns it. `stateHydration`
   * makes the same call by skipping the write outright (#11654).
   */
  setActiveWorktree: (id: string | null, options?: { persist?: boolean }) => void;
  setFocusedWorktree: (id: string | null) => void;
  /**
   * `focusedPanelId` is diagnostic only — the panel whose focus triggered a
   * `"focus"`-sourced promotion, so the switch trace can name it (#12370).
   */
  selectWorktree: (
    id: string,
    options?: { source?: "user" | "focus"; focusedPanelId?: string }
  ) => void;
  setPendingWorktree: (id: string | null) => void;
  applyPendingWorktreeSelection: (worktreeId: string) => void;
  addPendingCreation: (path: string, meta: Omit<PendingCreationDraft, "path">) => void;
  resolvePendingCreation: (path: string) => void;
  failPendingCreation: (path: string, error: string) => void;
  dismissPendingCreation: (path: string) => void;
  /** Takes the failed row down and reopens the create dialog with its request. */
  retryPendingCreation: (path: string) => void;
  addDeletedWorktree: (worktree: DeletedWorktree) => void;
  dismissDeletedWorktree: (worktreeId: string) => void;
  setDeletedWorktreeCleanupState: (
    worktreeId: string,
    next: {
      expiresAt: number | null;
      holdReason: DeletedWorktreeHoldReason | null;
      heldRemainingMs?: number;
    }
  ) => void;
  clearRestoreTarget: (worktreeId: string) => void;
  retargetParkedFleetSelection: (worktreeId: string) => void;
  /**
   * Retire rows that are no longer deleted worktrees. `liveGitDirs` catches the
   * ones whose id was re-minted (a move, or a symlink spelling), which id
   * comparison alone cannot see.
   */
  pruneDeletedWorktrees: (
    liveWorktreeIds: ReadonlySet<string>,
    liveGitDirs?: ReadonlySet<string>
  ) => void;
  toggleDeletedWorktreeGroupExpanded: () => void;
  toggleWorktreeExpanded: (id: string) => void;
  setWorktreeExpanded: (id: string, expanded: boolean) => void;
  collapseAllWorktrees: () => void;
  toggleTerminalsExpanded: (id: string) => void;
  setTerminalsExpanded: (id: string, expanded: boolean) => void;
  openCreateDialog: (
    initialIssue?: Issue | null,
    options?: {
      initialRecipeId?: string | null;
      restoreDraft?: PendingCreationDraft | null;
      onCreated?: (worktreeId: string) => void;
      surfacePanelKindId?: string;
    }
  ) => void;
  /** Moves the open create dialog to the stock dialog, keeping what it was opened with. */
  showStockCreateDialog: () => void;
  /** Closes the plugin-owned create dialog only if it is still the opening `openingId`. */
  closeSurfaceCreateDialog: (openingId: number | undefined) => void;
  openCreateDialogForPR: (pr: PR) => void;
  closeCreateDialog: () => void;
  openBulkCreateDialog: (selectedIssues: Issue[], onComplete?: () => void) => void;
  openBulkCreateDialogForPRs: (selectedPRs: PR[], onComplete?: () => void) => void;
  closeBulkCreateDialog: () => void;
  openQuickCreate: (context?: { issue?: Issue | null; pr?: PR | null }) => void;
  closeQuickCreate: () => void;
  openCrossWorktreeDiff: (initialWorktreeId?: string | null) => void;
  closeCrossWorktreeDiff: () => void;
  trackTerminalFocus: (worktreeId: string, terminalId: string) => void;
  clearWorktreeFocusTracking: (worktreeId: string) => void;
  clearWorktreeMaximizeTracking: (worktreeId: string) => void;
  enterFleetScope: () => FleetScopeToken;
  exitFleetScope: (token: FleetScopeToken) => void;
  reset: () => void;
}

type ClientsModule = typeof import("@/clients");

let clientsModulePromise: Promise<ClientsModule> | null = null;
let lastPersistedActiveWorktreeId: string | null | undefined;
let pendingPersistActiveWorktreeId: string | null | undefined;
let persistRequestVersion = 0;

/** The host-state epoch each "last persisted" value was acknowledged in; stale once it moves. */
let lastPersistedActiveWorktreeEpoch = 0;
let lastPersistedMruEpoch = 0;

let lastPersistedMruList: string[] | undefined;
let pendingPersistMruList: string[] | undefined;
let pendingPersistMruWrite: Promise<void> = Promise.resolve();
let mruPersistVersion = 0;
let mruRecordingSuppressed = false;

/** Call before app/project hydration to prevent hydration focus events from corrupting MRU. */
export function suppressMruRecording(suppress: boolean): void {
  mruRecordingSuppressed = suppress;
}

export function isMruRecordingSuppressed(): boolean {
  return mruRecordingSuppressed;
}

function mruListsEqual(a: string[] | undefined, b: string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const MRU_WRITE_KEY = "app-state:mruList";
const ACTIVE_WORKTREE_WRITE_KEY = "app-state:activeWorktreeId";

/**
 * Resolves once the write this list needs has settled — sent, held for replay,
 * or failed and logged — so a caller holding the view open can wait for it.
 * Never rejects.
 */
export function persistMruList(list: string[]): Promise<void> {
  const epoch = getHostOwnedStateEpoch();
  const acknowledged = lastPersistedMruEpoch === epoch ? lastPersistedMruList : undefined;
  // On its way already: that write stays the one to hold if the link loses it.
  if (pendingPersistMruList !== undefined && mruListsEqual(pendingPersistMruList, list)) {
    return pendingPersistMruWrite;
  }
  if (pendingPersistMruList === undefined && mruListsEqual(acknowledged, list)) {
    // The host has it: anything held from before is older.
    supersedeDeferredHostOwnedWrite(MRU_WRITE_KEY);
    return Promise.resolve();
  }

  pendingPersistMruList = list;
  const requestVersion = ++mruPersistVersion;

  const write = loadClientsModule()
    .then(({ appClient }) =>
      sendHostOwnedWrite(
        MRU_WRITE_KEY,
        () => appClient.setState({ mruList: list }),
        () => persistMruList(list)
      )
    )
    .then((outcome) => {
      if (requestVersion === mruPersistVersion) {
        if (outcome === "sent") {
          lastPersistedMruList = list;
          lastPersistedMruEpoch = epoch;
        }
        pendingPersistMruList = undefined;
      }
    })
    .catch((error) => {
      if (requestVersion === mruPersistVersion) {
        pendingPersistMruList = undefined;
      }
      logErrorWithContext(error, {
        operation: "persist_mru_list",
        component: "worktreeStore",
        errorType: "filesystem",
        details: { listLength: list.length },
      });
    });
  pendingPersistMruWrite = write;
  return write;
}

function loadClientsModule(): Promise<ClientsModule> {
  if (!clientsModulePromise) {
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    markRendererPerformance("dynamic_import_start", { module: "@/clients" });
    clientsModulePromise = import("@/clients")
      .then((module) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        markRendererPerformance("dynamic_import_end", {
          module: "@/clients",
          durationMs: Number((now - startedAt).toFixed(3)),
          ok: true,
        });
        return module;
      })
      .catch((error) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        markRendererPerformance("dynamic_import_end", {
          module: "@/clients",
          durationMs: Number((now - startedAt).toFixed(3)),
          ok: false,
          error: formatErrorMessage(error, "Failed to load @/clients module"),
        });
        throw error;
      });
  }
  return clientsModulePromise;
}

// Double-rAF after the selection commit lands the paint-anchored companion to
// WORKTREE_SWITCH_END (which measures store mutation + terminal policy, not
// when the user sees the new panels). Scheduling is skipped entirely unless a
// capture run or consumer buffer is active, so the steady-state cost is one
// boolean check per switch.
function scheduleWorktreeSwitchPaintedMark(
  fromWorktreeId: string | null,
  toWorktreeId: string | null,
  switchStartedAt: number
): void {
  if (typeof window === "undefined" || typeof requestAnimationFrame === "undefined") return;
  if (!isRendererPerfCaptureEnabled() && !Array.isArray(window.__DAINTREE_PERF_MARKS__)) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      markRendererPerformance(PERF_MARKS.WORKTREE_SWITCH_PAINTED, {
        fromWorktreeId,
        toWorktreeId,
        durationMs: Date.now() - switchStartedAt,
      });
    });
  });
}

function persistActiveWorktree(id: string | null): void {
  const epoch = getHostOwnedStateEpoch();
  // What the host was last known to hold, unless another screen may have
  // driven the project since, or a different pick is still on its way there.
  const acknowledged =
    lastPersistedActiveWorktreeEpoch === epoch ? lastPersistedActiveWorktreeId : undefined;
  // On its way already: that write stays the one to hold if the link loses it.
  if (id === pendingPersistActiveWorktreeId) return;
  if (pendingPersistActiveWorktreeId === undefined && id === acknowledged) {
    // The host has it: anything held from before is older.
    supersedeDeferredHostOwnedWrite(ACTIVE_WORKTREE_WRITE_KEY);
    return;
  }

  pendingPersistActiveWorktreeId = id;
  const requestVersion = ++persistRequestVersion;

  const payload = { activeWorktreeId: id ?? undefined };

  void loadClientsModule()
    .then(({ appClient }) =>
      sendHostOwnedWrite(
        ACTIVE_WORKTREE_WRITE_KEY,
        () => appClient.setState(payload),
        () => persistActiveWorktree(id)
      )
    )
    .then((outcome) => {
      if (requestVersion === persistRequestVersion && outcome === "sent") {
        lastPersistedActiveWorktreeId = id;
        lastPersistedActiveWorktreeEpoch = epoch;
      }
    })
    .catch((error) => {
      if (requestVersion === persistRequestVersion) {
        pendingPersistActiveWorktreeId = undefined;
      }
      logErrorWithContext(error, {
        operation: "persist_active_worktree",
        component: "worktreeStore",
        errorType: "filesystem",
        details: { worktreeId: id },
      });
    })
    .finally(() => {
      if (pendingPersistActiveWorktreeId === id) {
        pendingPersistActiveWorktreeId = undefined;
      }
    });
}

/** The panel-store fields that together describe one worktree's maximize. */
type PanelMaximizeFields = Pick<
  ReturnType<typeof usePanelStore.getState>,
  "maximizedId" | "maximizeTarget" | "preMaximizeLayout"
>;

/** What the swap needs to read to decide whether a stashed maximize still holds. */
type PanelMaximizeLookup = Pick<
  ReturnType<typeof usePanelStore.getState>,
  "panelsById" | "tabGroups" | "focusedId"
>;

/**
 * A stashed maximize. Both halves of the pair are non-null by construction:
 * `ContentGrid` only takes its maximize branch when `maximizedId` AND
 * `maximizeTarget` are set, and a half-populated pair is the stale-target bug
 * class of #9935. `preMaximizeLayout` rides along so unmaximizing after a
 * round-trip restores the column count the worktree had before it maximized.
 */
export interface WorktreeMaximizeSnapshot {
  maximizedId: string;
  maximizeTarget: NonNullable<PanelMaximizeFields["maximizeTarget"]>;
  preMaximizeLayout: PanelMaximizeFields["preMaximizeLayout"];
}

const CLEARED_MAXIMIZE: PanelMaximizeFields = {
  maximizedId: null,
  maximizeTarget: null,
  preMaximizeLayout: null,
};

function captureMaximizeSnapshot(panels: PanelMaximizeFields): WorktreeMaximizeSnapshot | null {
  const { maximizedId, maximizeTarget, preMaximizeLayout } = panels;
  if (!maximizedId || !maximizeTarget) return null;
  return { maximizedId, maximizeTarget, preMaximizeLayout };
}

/**
 * Is a stashed maximize still renderable in `worktreeId`? Returns the snapshot
 * to write back (normalized), or null to clear.
 *
 * Runs *before* the flat fields are written, unlike `validateMaximizeTarget`,
 * which repairs already-live state from a render effect — too late to stop the
 * grid painting a blank frame. The panel must be a grid panel *of this
 * worktree*: a docked, backgrounded or trashed panel can't satisfy
 * `ContentGrid`'s maximize branch either, and a panel that has since moved to
 * another worktree is no longer ours to show.
 */
export function resolveMaximizeForWorktree(
  snapshot: WorktreeMaximizeSnapshot,
  worktreeId: string,
  panels: PanelMaximizeLookup
): WorktreeMaximizeSnapshot | null {
  const panel = panels.panelsById[snapshot.maximizedId];
  if (!panel || panel.worktreeId !== worktreeId || !isGridPanelLocation(panel.location)) {
    return null;
  }

  // The layout snapshot is stamped with the worktree it was captured in; one
  // from elsewhere would restore a foreign column count. Drop just that field
  // rather than the whole maximize — the grid recomputes columns from scratch.
  const preMaximizeLayout =
    snapshot.preMaximizeLayout?.worktreeId === worktreeId ? snapshot.preMaximizeLayout : null;

  if (snapshot.maximizeTarget.type === "panel") {
    if (snapshot.maximizeTarget.id !== snapshot.maximizedId) return null;
    return { ...snapshot, preMaximizeLayout };
  }

  const group = panels.tabGroups.get(snapshot.maximizeTarget.id);
  if (
    !group ||
    group.location !== "grid" ||
    group.worktreeId !== worktreeId ||
    !group.panelIds.includes(snapshot.maximizedId)
  ) {
    return null;
  }
  if (group.panelIds.length === 1) {
    // The group shrank to a single panel while we were away. Downgrade to a
    // panel maximize rather than dropping the maximize entirely, mirroring
    // `validateMaximizeTarget`'s repair of the same case on live state.
    return {
      maximizedId: snapshot.maximizedId,
      maximizeTarget: { type: "panel", id: snapshot.maximizedId },
      preMaximizeLayout,
    };
  }
  return { ...snapshot, preMaximizeLayout };
}

/** Would this maximize leave `panelId` on screen? */
function maximizeShowsPanel(
  snapshot: WorktreeMaximizeSnapshot,
  panelId: string,
  panels: PanelMaximizeLookup
): boolean {
  if (snapshot.maximizeTarget.type === "panel") {
    return snapshot.maximizeTarget.id === panelId;
  }
  return panels.tabGroups.get(snapshot.maximizeTarget.id)?.panelIds.includes(panelId) ?? false;
}

/**
 * Move maximize state across a worktree switch: stash the outgoing worktree's,
 * restore the incoming worktree's.
 *
 * Returns the next map plus the patch to write to the panel store. The caller
 * writes the worktree store first so any panel-store subscriber woken by the
 * patch already sees the new `activeWorktreeId`. Both writes land synchronously
 * in the same tick (React 19 batches them), so the grid never paints a frame
 * where the trio points at a panel the active worktree can't render.
 *
 * Restore is skipped — and the stash dropped — when:
 *  - the snapshot no longer resolves in the incoming worktree (stale target), or
 *  - the switch is a `"focus"` promotion whose focused panel this maximize would
 *    bury. A promotion means "reveal this panel" — it is how `useTypeAnywhere`,
 *    panel spawning and the quick switcher surface a panel living in a worktree
 *    the user isn't looking at, and those callers' defensive `exitMaximize()`
 *    only clears the *outgoing* worktree's. Restoring a maximize that does show
 *    the panel (navigating straight back to it) is still correct.
 *
 * Worktree switches *inside* fleet scope don't swap at all — they clear the flat
 * trio and leave the parked maximizes alone (see the call sites). Fleet scope
 * spans every worktree, so no single worktree owns the grid while it's up;
 * `exitFleetScope` is the one fleet caller that does swap, reconciling the trio
 * for the worktree being returned to.
 */
function prepareWorktreeMaximizeSwap(
  state: WorktreeSelectionState,
  fromWorktreeId: string | null,
  toWorktreeId: string | null,
  source: "user" | "focus"
): { maximizeByWorktree: Map<string, WorktreeMaximizeSnapshot>; panelPatch: PanelMaximizeFields } {
  const panels = usePanelStore.getState();
  const next = new Map(state.maximizeByWorktree);

  if (fromWorktreeId) {
    const outgoing = captureMaximizeSnapshot(panels);
    if (outgoing) {
      next.set(fromWorktreeId, outgoing);
    } else {
      next.delete(fromWorktreeId);
    }
  }

  let restored: WorktreeMaximizeSnapshot | null = null;
  if (toWorktreeId) {
    const stashed = next.get(toWorktreeId);
    // The incoming worktree becomes active, so its maximize moves back into the
    // flat fields — drop the slot whether or not it survives validation.
    next.delete(toWorktreeId);
    if (stashed) {
      const candidate = resolveMaximizeForWorktree(stashed, toWorktreeId, panels);
      const buriesFocusedPanel =
        source === "focus" &&
        (panels.focusedId === null ||
          !maximizeShowsPanel(candidate ?? stashed, panels.focusedId, panels));
      if (candidate && !buriesFocusedPanel) {
        restored = candidate;
      }
    }
  }

  return { maximizeByWorktree: next, panelPatch: restored ?? CLEARED_MAXIMIZE };
}

const createWorktreeSelectionStore: StateCreator<WorktreeSelectionState> = (set, get) => ({
  activeWorktreeId: null,
  restoreWorktreeId: null,
  focusedWorktreeId: null,
  pendingWorktreeId: null,
  pendingCreations: new Map<string, PendingCreation>(),
  deletedWorktrees: new Map<string, DeletedWorktree>(),
  deletedWorktreeGroupExpanded: false,
  expandedWorktrees: new Set<string>(),
  expandedTerminals: new Set<string>(),
  createDialog: {
    isOpen: false,
    initialIssue: null,
    initialPR: null,
    initialRecipeId: null,
    restoreDraft: null,
    onCreated: undefined,
  },
  bulkCreateDialog: {
    isOpen: false,
    mode: "issue",
    selectedIssues: [],
    selectedPRs: [],
    onComplete: undefined,
  },
  quickCreate: { isOpen: false, issue: null, pr: null },
  crossDiffDialog: { isOpen: false, initialWorktreeId: null },
  _policyGeneration: 0,
  lastFocusedTerminalByWorktree: new Map<string, string>(),
  maximizeByWorktree: new Map<string, WorktreeMaximizeSnapshot>(),
  isFleetScopeActive: false,
  _previousActiveWorktreeId: null,
  _previousRestoreWorktreeId: null,
  _fleetScopeToken: null,

  setActiveWorktree: (id, options) => {
    // Both the durable slot and the persisted one ride this flag together: the
    // restore target is the in-memory half of the same app-global selection, so
    // a session-scoped activation that nulled it would still lose the durable
    // pick the moment anything else re-persisted from it (#11654).
    const persist = options?.persist ?? true;
    const previousId = get().activeWorktreeId;
    const generation = get()._policyGeneration + 1;
    const switchStartedAt = Date.now();
    logDebug("[WorktreeStore] setActiveWorktree", { from: previousId, to: id, persist });
    // Hydration starts from no worktree, and a fleet scope keeps its grid:
    // neither shows the person different panes.
    if (previousId && previousId !== id && !get().isFleetScopeActive) noteViewSwitch("worktree");
    markRendererPerformance(PERF_MARKS.WORKTREE_SWITCH_START, {
      fromWorktreeId: previousId ?? null,
      toWorktreeId: id ?? null,
    });

    // Auto-collapse terminals accordion when switching worktrees
    const updates: Partial<WorktreeSelectionState> = {
      activeWorktreeId: id,
      focusedWorktreeId: id,
      _policyGeneration: generation,
    };

    if (!persist) {
      // Leave the durable selection exactly as it was.
    } else if (id !== null) {
      // An explicit activation is a durable selection — make it the restore
      // target so switching projects round-trips back to it (#9512).
      updates.restoreWorktreeId = id;
    } else if (previousId !== null && previousId === get().restoreWorktreeId) {
      // Active worktree cleared (e.g. it was removed) AND it was the durable
      // selection: drop the restore target so the project falls back to the
      // main worktree on return. If the cleared worktree was only incidentally
      // active (focus-promoted), the durable selection is left intact (#9512).
      updates.restoreWorktreeId = null;
    }

    // An explicit activation is a deliberate selection, so it restores the
    // incoming worktree's maximize the same way `selectWorktree({source:"user"})`
    // does. Guarded on an actual change: re-activating the current worktree must
    // not round-trip its live maximize through the map (#11183).
    let panelPatch: PanelMaximizeFields | null = null;
    if (previousId !== id) {
      updates.expandedTerminals = new Set<string>();
      if (get().isFleetScopeActive) {
        // Inside fleet scope: clear the trio, but leave the parked maximizes
        // alone — the user hasn't left the fleet view, so an inactive worktree's
        // maximize is still owed to them on their way back.
        //
        // The clear is not optional. It is tempting to skip it because the fleet
        // branch renders ahead of the maximize branch, but `isFleetScopeRender`
        // also requires a non-empty armed set (useContentGridContext) — clearing
        // the fleet selection without leaving scope drops straight through to the
        // maximize branch, where a trio left describing the *previous* worktree
        // resolves against this one's panels and renders nothing (#11183).
        panelPatch = CLEARED_MAXIMIZE;
      } else {
        const swap = prepareWorktreeMaximizeSwap(get(), previousId, id, "user");
        updates.maximizeByWorktree = swap.maximizeByWorktree;
        panelPatch = swap.panelPatch;
      }
    }

    set(updates);
    if (panelPatch) {
      usePanelStore.setState(panelPatch);
    }
    scheduleWorktreeSwitchPaintedMark(previousId ?? null, id ?? null, switchStartedAt);

    if (persist) {
      persistActiveWorktree(id);
    }

    applyWorktreeTerminalPolicy(get, set, id, generation, () => {
      markRendererPerformance(PERF_MARKS.WORKTREE_SWITCH_END, {
        fromWorktreeId: previousId ?? null,
        toWorktreeId: id ?? null,
        durationMs: Date.now() - switchStartedAt,
      });
    });
  },

  setFocusedWorktree: (id) => set({ focusedWorktreeId: id }),

  selectWorktree: (id, options) => {
    // `"user"` (default) is a deliberate selection: it becomes the durable
    // restore target, is persisted to the main-process store, and is recorded
    // in the MRU. `"focus"` is an incidental promotion (a terminal in another
    // worktree gained focus) — it updates the active worktree for the session
    // only, so it never pollutes the persisted restore point or the MRU (#9512).
    const source = options?.source ?? "user";

    // Skip if already active to prevent terminal reload flicker.
    // Also clear any pending selection for this ID — it's already active,
    // so the terminal policy was applied when we first selected it.
    if (get().activeWorktreeId === id) {
      if (get().pendingWorktreeId === id) {
        set({ pendingWorktreeId: null });
      }
      // A deliberate re-selection of the already-active worktree still confirms
      // it as the durable restore target (it may have been activated only via
      // focus promotion before).
      const confirmedRestore = source === "user" && get().restoreWorktreeId !== id;
      if (confirmedRestore) {
        set({ restoreWorktreeId: id });
        persistActiveWorktree(id);
      }
      // `selectionSource`, not `source`: the main-process log sink stamps
      // `source: "Renderer"` over every renderer context.
      logDebug("[WorktreeStore] selectWorktree", {
        outcome: "already-active",
        selectionSource: source,
        id,
        confirmedRestore,
      });
      return;
    }

    const previousId = get().activeWorktreeId;
    const generation = get()._policyGeneration + 1;
    const switchStartedAt = Date.now();
    // Every switch is traceable with its source: focus-sourced promotions
    // leave nothing in persisted state, so without this a focus ping-pong
    // shows up only as its symptoms (#12370).
    logDebug("[WorktreeStore] selectWorktree", {
      outcome: "switched",
      selectionSource: source,
      from: previousId,
      to: id,
      focusedPanelId: options?.focusedPanelId,
    });
    markRendererPerformance(PERF_MARKS.WORKTREE_SWITCH_START, {
      fromWorktreeId: previousId ?? null,
      toWorktreeId: id,
    });
    if (previousId && !get().isFleetScopeActive) noteViewSwitch("worktree");
    const maximizeSwap = get().isFleetScopeActive
      ? null
      : prepareWorktreeMaximizeSwap(get(), previousId, id, source);
    // Auto-collapse terminals accordion when switching worktrees
    set({
      activeWorktreeId: id,
      focusedWorktreeId: id,
      _policyGeneration: generation,
      expandedTerminals: new Set<string>(),
      ...(maximizeSwap ? { maximizeByWorktree: maximizeSwap.maximizeByWorktree } : {}),
      ...(source === "user" ? { restoreWorktreeId: id } : {}),
    });
    // Hand the incoming worktree's maximize (or a clear) to the panel store in
    // the same tick as the switch, and before the terminal policy / focus
    // restore below — a frame in between would render the outgoing worktree's
    // maximize target against this worktree's grid, i.e. nothing at all (#11183).
    usePanelStore.setState(maximizeSwap?.panelPatch ?? CLEARED_MAXIMIZE);
    scheduleWorktreeSwitchPaintedMark(previousId ?? null, id, switchStartedAt);

    if (source === "user") {
      persistActiveWorktree(id);

      // Record worktree MRU on explicit selection (suppressed during hydration)
      if (!mruRecordingSuppressed) {
        usePanelStore.getState().recordMru(`worktree:${id}`);
        void persistMruList(usePanelStore.getState().mruList);
      }
    }

    applyWorktreeTerminalPolicy(get, set, id, generation, () => {
      markRendererPerformance(PERF_MARKS.WORKTREE_SWITCH_END, {
        fromWorktreeId: previousId ?? null,
        toWorktreeId: id,
        durationMs: Date.now() - switchStartedAt,
      });
    });

    // Restore the last focused terminal for this worktree. Runs synchronously
    // in the same tick as the set() above, so the prior generation/active
    // guards are now dead — nothing between the set() and here can change
    // them. Only the terminal-validity checks remain load-bearing.
    const lastFocusedTerminalId = get().lastFocusedTerminalByWorktree.get(id);
    if (lastFocusedTerminalId) {
      const terminal = usePanelStore.getState().panelsById[lastFocusedTerminalId];
      // Validate terminal still exists, belongs to this worktree, and isn't in
      // trash or parked — focusing a parked panel would restore it unasked.
      if (
        terminal &&
        terminal.worktreeId === id &&
        terminal.location !== "trash" &&
        terminal.location !== "background"
      ) {
        usePanelStore.getState().setFocused(lastFocusedTerminalId);
      }
    }
  },

  setPendingWorktree: (id) => set({ pendingWorktreeId: id }),

  applyPendingWorktreeSelection: (worktreeId) => {
    const state = get();
    if (state.pendingWorktreeId !== worktreeId) {
      return;
    }
    // Always clear pending — if the active worktree has since changed, this pending is stale.
    set({ pendingWorktreeId: null });
    // Only apply terminal policy if this worktree is still the active one.
    if (state.activeWorktreeId !== worktreeId) {
      return;
    }
    // Read _policyGeneration WITHOUT incrementing: this applies a pending
    // selection that was queued before the active worktree settled, so it
    // must not supersede an in-flight explicit transition that bumped the
    // generation after the pending was set — passing the current value lets
    // applyWorktreeTerminalPolicy's guard bail if that happened.
    const generation = state._policyGeneration;
    applyWorktreeTerminalPolicy(get, set, worktreeId, generation);
  },

  addPendingCreation: (path, meta) => {
    set((state) => {
      // Idempotent for in-flight creations (StrictMode-safe). An error entry is
      // replaced so a retry resubmission resets status to "creating".
      const existingKey = findPendingCreationKey(state.pendingCreations, path);
      const existing =
        existingKey === undefined ? undefined : state.pendingCreations.get(existingKey);
      if (existing && existing.status === "creating") return state;
      const next = new Map(state.pendingCreations);
      if (existingKey !== undefined && existingKey !== path) next.delete(existingKey);
      next.set(path, {
        ...meta,
        path,
        startedAt: Date.now(),
        status: "creating",
      });
      return { pendingCreations: next };
    });
  },

  resolvePendingCreation: (path) => {
    set((state) => {
      const key = findPendingCreationKey(state.pendingCreations, path);
      if (key === undefined) return state;
      const next = new Map(state.pendingCreations);
      next.delete(key);
      return { pendingCreations: next };
    });
  },

  failPendingCreation: (path, error) => {
    set((state) => {
      const key = findPendingCreationKey(state.pendingCreations, path);
      const existing = key === undefined ? undefined : state.pendingCreations.get(key);
      if (key === undefined || !existing) return state;
      const next = new Map(state.pendingCreations);
      next.set(key, { ...existing, status: "error", error });
      return { pendingCreations: next };
    });
  },

  dismissPendingCreation: (path) => {
    set((state) => {
      const key = findPendingCreationKey(state.pendingCreations, path);
      if (key === undefined) return state;
      const next = new Map(state.pendingCreations);
      next.delete(key);
      return { pendingCreations: next };
    });
  },

  retryPendingCreation: (path) => {
    const key = findPendingCreationKey(get().pendingCreations, path);
    const entry = key === undefined ? undefined : get().pendingCreations.get(key);
    if (!entry) return;
    const { startedAt: _startedAt, status: _status, error: _error, ...draft } = entry;
    get().dismissPendingCreation(entry.path);
    get().openCreateDialog(draft.issue ?? null, { restoreDraft: draft });
  },

  addDeletedWorktree: (worktree) => {
    set((state) => {
      // Re-recording an id already present would reset `deletedAt` and reorder
      // the row for no user-visible gain; the first record wins.
      if (state.deletedWorktrees.has(worktree.id)) return state;
      const next = new Map(state.deletedWorktrees);
      next.set(worktree.id, worktree);
      return { deletedWorktrees: next };
    });
    useDiffViewedStore.getState().clearWorktree(worktree.path);
  },

  dismissDeletedWorktree: (worktreeId) => {
    set((state) => {
      if (!state.deletedWorktrees.has(worktreeId)) return state;
      const next = new Map(state.deletedWorktrees);
      next.delete(worktreeId);
      return { deletedWorktrees: next, ...collapseGroupBelowThreshold(state, next.size) };
    });
  },

  // Deadline and hold reason move together: a held tick rewrites the pinned
  // expiry every second, and splitting these into two mutators would re-render
  // the sidebar twice for what is one logical state change.
  setDeletedWorktreeCleanupState: (worktreeId, { expiresAt, holdReason, heldRemainingMs }) => {
    set((state) => {
      const entry = state.deletedWorktrees.get(worktreeId);
      if (!entry) return state;
      if (
        entry.expiresAt === expiresAt &&
        entry.holdReason === holdReason &&
        entry.heldRemainingMs === heldRemainingMs
      ) {
        return state;
      }
      const next = new Map(state.deletedWorktrees);
      next.set(worktreeId, { ...entry, expiresAt, holdReason, heldRemainingMs });
      return { deletedWorktrees: next };
    });
  },

  // Demote a worktree from the durable restore target without touching the
  // session-active selection. Used when a deleted worktree lives on as a ghost
  // row: it may stay ACTIVE (the user is mid-cleanup on it), but a deleted id
  // must never persist as the restore point — deletedWorktrees is in-memory
  // only, so after a restart the id would resolve to nothing. The fleet-parked
  // snapshot is scrubbed too: exitFleetScope restores `_previousRestoreWorktreeId`
  // into the durable slot, which would resurrect the deleted id.
  clearRestoreTarget: (worktreeId) => {
    const updates: Partial<WorktreeSelectionState> = {};
    if (get().restoreWorktreeId === worktreeId) updates.restoreWorktreeId = null;
    if (get()._previousRestoreWorktreeId === worktreeId) updates._previousRestoreWorktreeId = null;
    if (Object.keys(updates).length === 0) return;
    set(updates);
    persistActiveWorktree(null);
  },

  // Fleet scope parks the pre-scope selection and restores it verbatim on exit.
  // A rescue performed while scoped (#11273) retires the parked id — its row is
  // pruned the moment the last terminal leaves — so exiting would restore a
  // worktree that no longer exists and hand the user back to main, undoing the
  // follow. Retarget both slots so the destination survives the scope cycle.
  retargetParkedFleetSelection: (worktreeId) => {
    if (!get().isFleetScopeActive) return;
    set({ _previousActiveWorktreeId: worktreeId, _previousRestoreWorktreeId: worktreeId });
  },

  pruneDeletedWorktrees: (liveWorktreeIds, liveGitDirs) => {
    set((state) => {
      if (state.deletedWorktrees.size === 0) return state;
      const stale: string[] = [];
      for (const [id, row] of state.deletedWorktrees) {
        // A row dies when its last terminal leaves (silently — the row
        // simply stops being useful), or when a real worktree reclaims the id,
        // which happens when the workspace host restarts and re-hydrates a
        // worktree we had already deleted.
        //
        // A live worktree claiming the row's HANDLE retires it too. The host
        // tears the old monitor down before standing the new one up, so a
        // moved worktree is announced as a removal first and only reappears
        // under its new id a moment later — too late for the adoption-time
        // check, but well inside the row's countdown. Without this the row
        // would sit there looking deleted and hand still-live agents to the
        // cleanup sweep 60 seconds on.
        if (
          liveWorktreeIds.has(id) ||
          (row.gitDir !== undefined && liveGitDirs?.has(row.gitDir) === true) ||
          getDeletedWorktreeTerminalIds(id).length === 0
        ) {
          stale.push(id);
        }
      }
      if (stale.length === 0) return state;
      const next = new Map(state.deletedWorktrees);
      for (const id of stale) next.delete(id);
      return { deletedWorktrees: next, ...collapseGroupBelowThreshold(state, next.size) };
    });
  },

  toggleDeletedWorktreeGroupExpanded: () =>
    set((state) => ({ deletedWorktreeGroupExpanded: !state.deletedWorktreeGroupExpanded })),

  toggleWorktreeExpanded: (id) =>
    set((state) => {
      const next = new Set(state.expandedWorktrees);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { expandedWorktrees: next };
    }),

  setWorktreeExpanded: (id, expanded) =>
    set((state) => {
      const next = new Set(state.expandedWorktrees);
      if (expanded) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return { expandedWorktrees: next };
    }),

  collapseAllWorktrees: () => set({ expandedWorktrees: new Set<string>() }),

  toggleTerminalsExpanded: (id) =>
    set((state) => {
      const next = new Set(state.expandedTerminals);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { expandedTerminals: next };
    }),

  setTerminalsExpanded: (id, expanded) =>
    set((state) => {
      const next = new Set(state.expandedTerminals);
      if (expanded) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return { expandedTerminals: next };
    }),

  openCreateDialog: (initialIssue = null, options) => {
    // Restore the worktree sidebar (only) before opening a dialog that needs
    // it visible. The assistant gesture is left alone — dialogs don't depend
    // on the assistant. The sidebar's xterm resize suppression is handled by
    // a window event so the renderer side can call into sidebarToggle without
    // forcing a circular import (sidebarToggle reads worktree state, which
    // would otherwise require this store to depend on the lib).
    if (useFocusStore.getState().gestureSidebarHidden) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("daintree:suppress-sidebar-resizes"));
      }
      useFocusStore.getState().clearSidebarGesture();
    }
    set({
      createDialog: {
        isOpen: true,
        initialIssue,
        initialPR: options?.restoreDraft?.pr ?? null,
        initialRecipeId: options?.initialRecipeId ?? null,
        restoreDraft: options?.restoreDraft ?? null,
        onCreated: options?.onCreated,
        surfacePanelKindId: options?.surfacePanelKindId,
        openingId: ++createDialogOpenings,
      },
    });
  },

  closeSurfaceCreateDialog: (openingId) => {
    const { createDialog } = get();
    if (
      !createDialog.isOpen ||
      createDialog.surfacePanelKindId === undefined ||
      createDialog.openingId !== openingId
    ) {
      return;
    }
    get().closeCreateDialog();
  },

  showStockCreateDialog: () =>
    set((state) => ({
      createDialog: { ...state.createDialog, surfacePanelKindId: undefined },
    })),

  openCreateDialogForPR: (pr) => {
    // Restore the worktree sidebar (only) before opening a dialog that needs
    // it visible. The assistant gesture is left alone — dialogs don't depend
    // on the assistant. The sidebar's xterm resize suppression is handled by
    // a window event so the renderer side can call into sidebarToggle without
    // forcing a circular import (sidebarToggle reads worktree state, which
    // would otherwise require this store to depend on the lib).
    if (useFocusStore.getState().gestureSidebarHidden) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("daintree:suppress-sidebar-resizes"));
      }
      useFocusStore.getState().clearSidebarGesture();
    }
    set({
      createDialog: {
        isOpen: true,
        initialIssue: null,
        initialPR: pr,
        initialRecipeId: null,
        restoreDraft: null,
        onCreated: undefined,
      },
    });
  },

  closeCreateDialog: () =>
    set({
      createDialog: {
        isOpen: false,
        initialIssue: null,
        initialPR: null,
        initialRecipeId: null,
        restoreDraft: null,
        onCreated: undefined,
      },
    }),

  openBulkCreateDialog: (selectedIssues, onComplete) => {
    // Restore the worktree sidebar (only) before opening a dialog that needs
    // it visible. The assistant gesture is left alone — dialogs don't depend
    // on the assistant. The sidebar's xterm resize suppression is handled by
    // a window event so the renderer side can call into sidebarToggle without
    // forcing a circular import (sidebarToggle reads worktree state, which
    // would otherwise require this store to depend on the lib).
    if (useFocusStore.getState().gestureSidebarHidden) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("daintree:suppress-sidebar-resizes"));
      }
      useFocusStore.getState().clearSidebarGesture();
    }
    set({
      bulkCreateDialog: {
        isOpen: true,
        mode: "issue",
        selectedIssues,
        selectedPRs: [],
        onComplete,
      },
    });
  },

  openBulkCreateDialogForPRs: (selectedPRs, onComplete) => {
    // Restore the worktree sidebar (only) before opening a dialog that needs
    // it visible. The assistant gesture is left alone — dialogs don't depend
    // on the assistant. The sidebar's xterm resize suppression is handled by
    // a window event so the renderer side can call into sidebarToggle without
    // forcing a circular import (sidebarToggle reads worktree state, which
    // would otherwise require this store to depend on the lib).
    if (useFocusStore.getState().gestureSidebarHidden) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("daintree:suppress-sidebar-resizes"));
      }
      useFocusStore.getState().clearSidebarGesture();
    }
    set({
      bulkCreateDialog: {
        isOpen: true,
        mode: "pr",
        selectedIssues: [],
        selectedPRs,
        onComplete,
      },
    });
  },

  closeBulkCreateDialog: () =>
    set((s) => ({
      bulkCreateDialog: { ...s.bulkCreateDialog, isOpen: false, onComplete: undefined },
    })),

  openQuickCreate: (context) => {
    // Restore the worktree sidebar (only) before opening a dialog that needs
    // it visible. The assistant gesture is left alone — dialogs don't depend
    // on the assistant. The sidebar's xterm resize suppression is handled by
    // a window event so the renderer side can call into sidebarToggle without
    // forcing a circular import (sidebarToggle reads worktree state, which
    // would otherwise require this store to depend on the lib).
    if (useFocusStore.getState().gestureSidebarHidden) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("daintree:suppress-sidebar-resizes"));
      }
      useFocusStore.getState().clearSidebarGesture();
    }
    set({
      quickCreate: {
        isOpen: true,
        issue: context?.issue ?? null,
        pr: context?.pr ?? null,
      },
    });
  },

  closeQuickCreate: () => set({ quickCreate: { isOpen: false, issue: null, pr: null } }),

  openCrossWorktreeDiff: (initialWorktreeId = null) =>
    set({ crossDiffDialog: { isOpen: true, initialWorktreeId } }),

  closeCrossWorktreeDiff: () =>
    set({ crossDiffDialog: { isOpen: false, initialWorktreeId: null } }),

  // Mutated in place without set(): this map is only ever read imperatively
  // via getState(), so notifying would just re-run every selector on this
  // store on each focus move.
  trackTerminalFocus: (worktreeId, terminalId) => {
    get().lastFocusedTerminalByWorktree.set(worktreeId, terminalId);
  },

  clearWorktreeFocusTracking: (worktreeId) =>
    set((state) => {
      const next = new Map(state.lastFocusedTerminalByWorktree);
      next.delete(worktreeId);
      return { lastFocusedTerminalByWorktree: next };
    }),

  clearWorktreeMaximizeTracking: (worktreeId) =>
    set((state) => {
      const next = new Map(state.maximizeByWorktree);
      next.delete(worktreeId);
      return { maximizeByWorktree: next };
    }),

  enterFleetScope: () => {
    // Idempotent: first pre-scope activeWorktreeId wins so the restoration
    // target isn't corrupted by a double-enter. Return the existing token so
    // a caller that re-enters still holds a token that matches the live scope.
    if (get().isFleetScopeActive) {
      // Non-null in this branch: an active scope always has a live token.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- branded token narrowing
      return get()._fleetScopeToken as FleetScopeToken;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- branding an opaque uuid
    const token = crypto.randomUUID() as FleetScopeToken;
    const activeWorktreeId = get().activeWorktreeId;
    const generation = get()._policyGeneration + 1;
    set({
      isFleetScopeActive: true,
      _previousActiveWorktreeId: activeWorktreeId,
      // Snapshot the durable selection too so exiting scope can't downgrade an
      // incidentally-active worktree into the persisted restore target (#9512).
      _previousRestoreWorktreeId: get().restoreWorktreeId,
      _fleetScopeToken: token,
      _policyGeneration: generation,
    });
    // Clear any active maximize so the fleet-scope render path isn't shadowed
    // by the single-panel/group maximize branch in ContentGrid. Also clear the
    // preMaximizeLayout snapshot so exiting scope later doesn't restore a
    // stale layout captured against a different worktree. The earlier
    // idempotency guard already ensures we only reach here when scope is
    // active, so no further re-check is needed now that this runs in-tick
    // (the token-equality guard the dynamic-import path used inside its
    // microtask callback was solely to protect against a back-to-back
    // exit+re-enter that drained later — that race is structurally gone now).
    usePanelStore.setState({
      maximizedId: null,
      maximizeTarget: null,
      preMaximizeLayout: null,
    });
    // Promote armed cross-worktree terminals to VISIBLE so their xterm
    // instances actually stream live output inside the fleet grid. The
    // policy function consults `isFleetScopeActive` + the armed set.
    applyWorktreeTerminalPolicy(get, set, activeWorktreeId, generation);
    return token;
  },

  exitFleetScope: (token) => {
    // Token-equality guard: a stale exit whose async caller fired after a
    // newer `enterFleetScope()` carries an outdated token and is structurally
    // a no-op here — it can't restore against the wrong scope. This replaces
    // the prior `isFleetScopeActive` boolean check, which couldn't tell a
    // stale exit apart from a legitimate one.
    if (get()._fleetScopeToken !== token) return;
    const restoreId = get()._previousActiveWorktreeId;
    const previousRestoreId = get()._previousRestoreWorktreeId;
    const generation = get()._policyGeneration + 1;
    // Snapshot the primary (most-recently-armed) terminal BEFORE `set()` so
    // the value used for focus restore is stable against any reads/writes
    // the in-tick clears below might trigger.
    const primaryTerminalId = getFleetLastArmedId();
    // Reconcile maximize for the worktree we're returning to (#11183). Scope
    // entry cleared the trio, but `activeWorktreeId` can move *during* scope (a
    // fleet panel in another worktree gains focus and promotes it), and
    // `terminal.maximize` still works while scoped — so the flat trio can now
    // describe a worktree we're about to leave. Restoring `restoreId` to the
    // active slot without reconciling would strand that foreign target and
    // blank the grid, which is the very bug this map exists to fix. A maximize
    // made *during* scope is discarded rather than stashed: the fleet branch
    // renders ahead of the maximize branch, so it was never visible anyway.
    const maximizeSwap = prepareWorktreeMaximizeSwap(get(), null, restoreId, "user");
    set({
      isFleetScopeActive: false,
      _previousActiveWorktreeId: null,
      _previousRestoreWorktreeId: null,
      _fleetScopeToken: null,
      activeWorktreeId: restoreId,
      maximizeByWorktree: maximizeSwap.maximizeByWorktree,
      // Restore the durable selection captured at entry so a focus-promotion
      // that happened before scope entry survives the cycle (#9512).
      restoreWorktreeId: previousRestoreId,
      focusedWorktreeId: restoreId,
      _policyGeneration: generation,
    });
    // The parked active id can have become a ghost row while scope was open
    // (its worktree deleted with surviving terminals). Restoring the session
    // selection to it is fine — persisting it is not: deletedWorktrees is
    // in-memory only, so the id resolves to nothing after a restart.
    persistActiveWorktree(
      restoreId !== null && get().deletedWorktrees.has(restoreId) ? null : restoreId
    );
    // Hand the restored worktree its own maximize back, or clear the trio
    // outright. Either way `preMaximizeLayout` is replaced, so a snapshot that
    // survived scope entry can no longer restore a foreign column count.
    usePanelStore.setState(maximizeSwap.panelPatch);
    // Focus the primary (most-recently-armed) terminal so the user lands on
    // a known pane instead of whatever `focusedId` happened to be during
    // fleet scope. Runs in-tick now, so the prior token/generation guards
    // inside the async callback are structurally dead — the set() above
    // already cleared `_fleetScopeToken` and bumped the generation in the
    // same tick, and nothing between that set() and here can mutate them.
    // Still guarded by:
    //   - worktreeId match: the user's scope-exit intent is "restore the
    //     pre-scope worktree". If the primary lives elsewhere, focusing it
    //     would let `rendererStoreOrchestrator`'s focusedId subscription
    //     call `selectWorktree(primary.worktreeId)` and undo the restore.
    //   - location: skip trashed/backgrounded/docked primaries — a dock
    //     focus would activate the dock rather than a grid pane, and
    //     trashed/background terminals aren't valid focus targets.
    if (primaryTerminalId && restoreId) {
      const terminal = usePanelStore.getState().panelsById[primaryTerminalId];
      if (
        terminal &&
        terminal.worktreeId === restoreId &&
        terminal.location !== "trash" &&
        terminal.location !== "background" &&
        terminal.location !== "dock"
      ) {
        usePanelStore.getState().setFocused(primaryTerminalId);
      }
    }
    // Reconcile terminal streaming tiers: consumers may have mutated
    // activeWorktreeId during scope, so the renderer policy must be
    // reapplied for the restored worktree.
    applyWorktreeTerminalPolicy(get, set, restoreId, generation);
  },

  reset: () => {
    // Reveal obligations are keyed by policy generation but held outside the
    // store, so the generation bump below cannot invalidate them on its own.
    clearWorktreeRevealObligations();
    set({
      activeWorktreeId: null,
      restoreWorktreeId: null,
      focusedWorktreeId: null,
      pendingWorktreeId: null,
      pendingCreations: new Map<string, PendingCreation>(),
      deletedWorktrees: new Map<string, DeletedWorktree>(),
      deletedWorktreeGroupExpanded: false,
      expandedWorktrees: new Set<string>(),
      expandedTerminals: new Set<string>(),
      createDialog: {
        isOpen: false,
        initialIssue: null,
        initialPR: null,
        initialRecipeId: null,
        restoreDraft: null,
        onCreated: undefined,
      },
      bulkCreateDialog: {
        isOpen: false,
        mode: "issue",
        selectedIssues: [],
        selectedPRs: [],
        onComplete: undefined,
      },
      quickCreate: { isOpen: false, issue: null, pr: null },
      crossDiffDialog: { isOpen: false, initialWorktreeId: null },
      lastFocusedTerminalByWorktree: new Map<string, string>(),
      maximizeByWorktree: new Map<string, WorktreeMaximizeSnapshot>(),
      isFleetScopeActive: false,
      _previousActiveWorktreeId: null,
      _previousRestoreWorktreeId: null,
      _fleetScopeToken: null,
      // Bump the generation so any in-flight deferred policy/focus-restore
      // microtask (which captured an older generation) sees a mismatch and
      // bails — clearing the token alone can't invalidate them because the
      // post-reset token is null and the exit-side guard compares against
      // null.
      _policyGeneration: get()._policyGeneration + 1,
    });
  },
});

export const useWorktreeSelectionStore = create<WorktreeSelectionState>()(
  createWorktreeSelectionStore
);

function applyWorktreeTerminalPolicy(
  get: () => WorktreeSelectionState,
  _set: (partial: Partial<WorktreeSelectionState>) => void,
  targetWorktreeId: string | null,
  generation: number,
  onComplete?: () => void
) {
  // Reliability: terminals from inactive worktrees should not stream output to the renderer.
  // They remain alive in the backend headless model and will be restored on wake.
  // Terminals in the active worktree must be activated to resume streaming.
  //
  // Runs synchronously: callers invoke this immediately after their own set(),
  // so the generation/active guards below are defensive (they no longer guard a
  // microtask boundary, but are kept because applyPendingWorktreeSelection
  // passes a generation captured at a different point).
  if (get()._policyGeneration !== generation) return;
  if ((get().activeWorktreeId ?? null) !== (targetWorktreeId ?? null)) return;

  const { panelsById, panelIds } = usePanelStore.getState();
  const activeDockTerminalId = usePanelStore.getState().activeDockTerminalId;

  // Fleet scope pins armed grid/agent terminals to VISIBLE regardless of
  // worktree affiliation — the whole point of the scope view is to see
  // live output across worktrees. Without this, cross-worktree armed
  // terminals would get demoted to BACKGROUND and show stale/frozen
  // content even though they are mounted in the fleet grid. We fetch the
  // armed set through the shared accessor module to avoid a cyclic import.
  const fleetActive = get().isFleetScopeActive;
  const armedIds = fleetActive ? getFleetArmedIds() : null;

  // Terminals whose wake could not paint because this runs BEFORE React
  // re-renders — their hosts are still parked in the offscreen container under
  // `content-visibility: hidden`. Handed to the reveal coordinator, which
  // discharges each one from its XtermAdapter mount (#11640).
  const revealObligations: string[] = [];

  for (const id of panelIds) {
    const terminal = panelsById[id];
    if (!terminal) continue;
    const isInActiveWorktree = (terminal.worktreeId ?? null) === (targetWorktreeId ?? null);

    const location = terminal.location ?? "grid";
    // A parked panel stays quiet whichever worktree is selected: only a restore
    // brings it back on screen.
    const isOffGrid = location === "dock" || location === "trash" || location === "background";

    // Let DockedTerminalItem manage open/closed dock policy, but if the active dock
    // terminal is not in the active worktree, force it to BACKGROUND.
    if (terminal.id === activeDockTerminalId && isOffGrid && isInActiveWorktree) {
      continue;
    }

    const isArmedInFleetScope = armedIds?.has(terminal.id) && !isOffGrid;

    const targetTier =
      isArmedInFleetScope || (isInActiveWorktree && !isOffGrid)
        ? TerminalRefreshTier.VISIBLE
        : TerminalRefreshTier.BACKGROUND;

    // Apply appropriate renderer policy based on worktree membership.
    // Avoid waking dock/trash terminals - they manage their own visibility.
    // `applyRendererPolicy(VISIBLE)` only restores on a real
    // BACKGROUND->active transition. It returns early on same-tier VISIBLE,
    // so pair active grid promotion with an explicit wake to pull any bytes
    // that arrived while the renderer was hidden or not yet mounted.
    withTerminalService(
      (service) => service.applyRendererPolicy(terminal.id, targetTier),
      terminal.id
    );
    if (
      targetTier !== TerminalRefreshTier.BACKGROUND &&
      (!isPtyPanel(terminal) || terminal.hasPty !== false) &&
      panelKindHasPty(terminal.kind ?? "terminal")
    ) {
      // The wake still runs first: for a terminal that IS already mounted and
      // paintable (fleet-scope re-entry, a re-selected worktree) it is the
      // cheapest correct correction and settles in-tick.
      //
      // Only an EXPLICIT false (or a throw) becomes an obligation. `wake` is
      // typed boolean, so in production this is identical to `!wake(...)` — but
      // a bare `vi.fn()` service mock returns `undefined`, and the loose test
      // would arm the coordinator across every suite that stubs the service.
      let wakeVerdict: boolean | undefined;
      try {
        wakeVerdict = peekTerminalService()?.wake(terminal.id);
      } catch (error) {
        wakeVerdict = false;
        logErrorWithContext(error, {
          operation: "wake_visible_worktree_terminal",
          component: "worktreeStore",
          errorType: "process",
          details: { terminalId: terminal.id, targetWorktreeId, generation },
        });
      }
      // Only grid-owned panels are tracked. Dock/trash manage their own
      // visibility, and the overlay-hosted Assistant already has a dedicated
      // reveal owner (createAssistantRevealCoordinator) that must not be
      // double-driven — neither surface routes through TerminalPane's
      // `onAttached`, so an obligation for one could never be discharged.
      if (wakeVerdict === false && isGridPanelLocation(location)) {
        revealObligations.push(terminal.id);
      }
    }
  }

  // Replace wholesale, even when empty: this is what drops a previous
  // generation's obligations for terminals that never mounted, so the tracked
  // set can never outgrow the last policy pass's targets.
  replaceWorktreeRevealObligations(generation, revealObligations);

  onComplete?.();
}
