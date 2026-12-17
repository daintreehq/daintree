import React, { useCallback, useEffect, useEffectEvent, useRef, useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import {
  AppPaletteDialog,
  PaletteFooterHints,
  type PaletteCloseReason,
} from "@/components/ui/AppPaletteDialog";
import { FocusHandoffGuard } from "./FocusHandoffGuard";
import { PALETTE_SECTION_LABEL_CLASS } from "@/components/ui/paletteRowStyles";
import { ScrollShadow } from "@/components/ui/ScrollShadow";
import { cn } from "@/lib/utils";
import { useShallow } from "zustand/react/shallow";
import { QuickStateFilterBar } from "./QuickStateFilterBar";
import { WorktreeSidebarSearchBar } from "./WorktreeSidebarSearchBar";
import { WorktreeOverviewColumnHeaders, WorktreeOverviewRow } from "./WorktreeOverviewRow";
import { useWorktreeBulkRemove } from "./useWorktreeBulkRemove";
import { WorktreeBulkRemoveDialog } from "./WorktreeBulkRemoveDialog";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import {
  useWorktreeOverviewKeyboard,
  getWorktreeOverviewCellId,
} from "./useWorktreeOverviewKeyboard";
import type { WorktreeState } from "@/types";
import { useWorktreeFilterStore } from "@/store/worktreeFilterStore";
import { useWorktreeDevServerStore } from "@/store/worktreeDevServerStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { usePanelStore } from "@/store/panelStore";
import { isPtyPanel } from "@shared/types/panel";
import { Skeleton, SkeletonBone } from "@/components/ui/Skeleton";
import { actionService } from "@/services/ActionService";
import { useEffectiveCombo } from "@/hooks/useKeybinding";
import { describeActiveFacets } from "@/lib/worktreeFilterOptions";
import {
  matchesFilters,
  matchesQuickStateFilter,
  sortWorktrees,
  groupByType,
  computeChipCounts,
  type DerivedWorktreeMeta,
  type FilterState,
  type GroupedSection,
  type QuickStateFilter,
} from "@/lib/worktreeFilters";
import { Button } from "@/components/ui/button";
import { isAgentTerminal } from "@/utils/terminalType";
import { isTerminalVisible } from "@/lib/terminalVisibility";
import { useWorktreeIds } from "@/hooks/useTerminalSelectors";
import { computeChipState } from "@/components/Worktree/utils/computeChipState";
import {
  decodeWorktreeAgentBuckets,
  deriveWorktreeAgentBuckets,
  EMPTY_WORKTREE_AGENT_BUCKETS,
  encodeWorktreeAgentBuckets,
  isWorktreeMergedForCleanup,
} from "@/lib/worktreeAgentBuckets";
import { useWorktreeAgentBucketInputs } from "@/hooks/useWorktreeAgentBucketInputs";
import { useWorktreeDiskUsage } from "@/hooks/useWorktreeDiskUsage";
import { orderWorktreesBySize } from "@/lib/worktreeSizeOrder";
import { pluralize } from "@/lib/pluralize";
import { LazyOtherHostsWorktrees } from "@/components/Hosts/Overview/LazyHostOverviewParts";
import { useViewProjectName } from "@/hooks/useViewProjectIdentity";

const LIST_ID = "worktree-overview-list";

const noop = () => {};

const EMPTY_META: DerivedWorktreeMeta = {
  terminalCount: 0,
  hasAgent: false,
  hasWorkingAgent: false,
  hasWaitingAgent: false,
  hasCompletedAgent: false,
  hasExitedAgent: false,
  hasMergeConflict: false,
  buckets: EMPTY_WORKTREE_AGENT_BUCKETS,
  chipState: null,
};

const WORKING_AGENT = 1;
const WAITING_AGENT = 2;
const COMPLETED_AGENT = 4;
const EXITED_AGENT = 8;
const ANY_AGENT = 16;

export interface WorktreeOverviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  worktrees: WorktreeState[];
  isLoading?: boolean;
  activeWorktreeId: string | null;
  onSelectWorktree: (worktreeId: string) => void;
}

/**
 * The worktree overview: every worktree as one row of the sidebar's own
 * vocabulary, with the columns the sidebar has no room for — which agents are
 * in it and what the one that needs you is on, the size of the change, how old
 * it is. A palette at the `overview` tier, the same box as the agent overview,
 * because it is the same kind of surface: a keyboard-driven table you open,
 * read, act on and leave.
 */
export function WorktreeOverviewModal({
  isOpen,
  onClose,
  worktrees,
  isLoading = false,
  activeWorktreeId,
  onSelectWorktree,
}: WorktreeOverviewModalProps) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const overviewShortcut = useEffectiveCombo("worktree.overview");

  const {
    liveQuery,
    orderBy,
    groupByType: isGroupedByType,
    statusFilters,
    typeFilters,
    prIssueFilters,
    sessionFilters,
    hasAgentFilter,
    activityFilters,
    devServerFilters,
    alwaysShowActive,
    alwaysShowWaiting,
    pinnedWorktrees,
    manualOrder,
    quickStateFilter,
    customTitles,
  } = useWorktreeFilterStore(
    useShallow((state) => ({
      // The field's own value, not the debounced persisted `query`: the list has
      // to agree with what the field says the moment it says it, or a fast
      // type-then-Enter acts on the previous query's results.
      liveQuery: state.liveQuery,
      orderBy: state.orderBy,
      groupByType: state.groupByType,
      statusFilters: state.statusFilters,
      typeFilters: state.typeFilters,
      prIssueFilters: state.prIssueFilters,
      sessionFilters: state.sessionFilters,
      hasAgentFilter: state.hasAgentFilter,
      activityFilters: state.activityFilters,
      devServerFilters: state.devServerFilters,
      alwaysShowActive: state.alwaysShowActive,
      alwaysShowWaiting: state.alwaysShowWaiting,
      pinnedWorktrees: state.pinnedWorktrees,
      manualOrder: state.manualOrder,
      quickStateFilter: state.quickStateFilter,
      customTitles: state.worktreeCustomTitles,
    }))
  );
  const devServerSessions = useWorktreeDevServerStore((s) => s.sessionsByWorktreeId);
  // Main's row is named for the project, so the search finds it by that too (#18533).
  const mainProjectName = useViewProjectName();
  const clearAllFilters = useWorktreeFilterStore((state) => state.clearAll);
  const hasFacetFilters = useWorktreeFilterStore((state) => state.hasFacetFilters);
  const hasFacetFiltersActive = hasFacetFilters();
  const setQuickStateFilter = useWorktreeFilterStore((state) => state.setQuickStateFilter);

  const worktreeIds = useWorktreeIds();

  // Three primitives per worktree, in `worktrees` order: visible terminal
  // count, encoded quick-state buckets, agent-state flags. Streaming agents
  // replace their panel objects on every activity-headline flush; a
  // shallow-equal tally lets those writes pass without recomputing the meta
  // below. The fleet inputs are read through the closure, so a fleet change
  // re-renders this component and the selector re-runs against it.
  const { runsById, pluginByWorktreeId } = useWorktreeAgentBucketInputs();
  const agentTallies = usePanelStore(
    useShallow((state) => {
      const tallies: number[] = [];
      for (const worktree of worktrees) {
        let terminalCount = 0;
        let flags = 0;
        const agentIds: string[] = [];
        for (const id of state.panelIdsByWorktreeId[worktree.id] ?? []) {
          const t = state.panelsById[id];
          if (!t || !isTerminalVisible(t, state.isInTrash, worktreeIds)) continue;
          terminalCount++;
          if (!isAgentTerminal(t)) continue;
          if (!isPtyPanel(t)) continue;
          flags |= ANY_AGENT;
          agentIds.push(id);
          if (t.agentState === "working") flags |= WORKING_AGENT;
          if (t.agentState === "waiting") flags |= WAITING_AGENT;
          if (t.agentState === "completed") flags |= COMPLETED_AGENT;
          if (t.agentState === "exited") flags |= EXITED_AGENT;
        }
        const buckets = deriveWorktreeAgentBuckets(
          agentIds,
          runsById,
          isWorktreeMergedForCleanup(worktree),
          pluginByWorktreeId.get(worktree.id)
        );
        tallies.push(terminalCount, encodeWorktreeAgentBuckets(buckets), flags);
      }
      return tallies;
    })
  );

  const derivedMetaMap = useMemo(() => {
    const map = new Map<string, DerivedWorktreeMeta>();
    worktrees.forEach((worktree, index) => {
      const terminalCount = agentTallies[index * 3] ?? 0;
      const buckets = decodeWorktreeAgentBuckets(agentTallies[index * 3 + 1] ?? 0);
      const flags = agentTallies[index * 3 + 2] ?? 0;
      map.set(worktree.id, {
        terminalCount,
        hasAgent: (flags & ANY_AGENT) !== 0,
        hasWorkingAgent: (flags & WORKING_AGENT) !== 0,
        hasWaitingAgent: (flags & WAITING_AGENT) !== 0,
        hasCompletedAgent: (flags & COMPLETED_AGENT) !== 0,
        hasExitedAgent: (flags & EXITED_AGENT) !== 0,
        hasMergeConflict:
          worktree.worktreeChanges?.changes.some((c) => c.status === "conflicted") ?? false,
        buckets,
        chipState: computeChipState(buckets),
      });
    });
    return map;
  }, [worktrees, agentTallies]);

  const facetFilters = useMemo<FilterState>(
    () => ({
      query: liveQuery,
      statusFilters,
      typeFilters,
      prIssueFilters,
      sessionFilters,
      hasAgentFilter,
      activityFilters,
      devServerFilters,
      customTitles,
      mainProjectName,
    }),
    [
      liveQuery,
      statusFilters,
      typeFilters,
      prIssueFilters,
      sessionFilters,
      hasAgentFilter,
      activityFilters,
      devServerFilters,
      customTitles,
      mainProjectName,
    ]
  );

  const chipCounts = useMemo(
    () =>
      computeChipCounts(
        worktrees,
        derivedMetaMap,
        activeWorktreeId,
        facetFilters,
        devServerSessions
      ),
    [worktrees, derivedMetaMap, activeWorktreeId, facetFilters, devServerSessions]
  );

  const hasNonMainWorktrees = useMemo(() => worktrees.some((w) => !w.isMainWorktree), [worktrees]);

  const { filteredWorktrees, typeSections, quickStateCounts, finishedUnseenCount } = useMemo(() => {
    const hasActiveQuery = liveQuery.trim().length > 0;
    // Counted over what the search and facets leave, before the quick-state
    // narrowing, so each segment says how many rows pressing it would show.
    const counts: Record<QuickStateFilter, number> = {
      all: 0,
      working: 0,
      waiting: 0,
      finished: 0,
    };
    const unseen = { finished: 0 };

    const filtered = worktrees.filter((worktree) => {
      const derived = derivedMetaMap.get(worktree.id) ?? EMPTY_META;
      const isActive = worktree.id === activeWorktreeId;
      const matchesScope = matchesFilters(
        worktree,
        facetFilters,
        derived,
        isActive,
        devServerSessions
      );
      if (matchesScope) {
        counts.all++;
        if (matchesQuickStateFilter("working", derived)) counts.working++;
        if (matchesQuickStateFilter("waiting", derived)) counts.waiting++;
        if (matchesQuickStateFilter("finished", derived)) counts.finished++;
        if (derived.buckets.finishedUnseen) unseen.finished++;
      }

      const bypassesNarrowing =
        !hasActiveQuery && quickStateFilter === "all" && !hasFacetFiltersActive;
      if (alwaysShowActive && isActive && bypassesNarrowing) return true;
      if (alwaysShowWaiting && derived.hasWaitingAgent && bypassesNarrowing) return true;

      if (quickStateFilter !== "all" && !matchesQuickStateFilter(quickStateFilter, derived)) {
        return false;
      }

      return matchesScope;
    });

    const existingWorktreeIds = new Set(worktrees.map((w) => w.id));
    const validPinnedWorktrees = pinnedWorktrees.filter((id) => existingWorktreeIds.has(id));
    const sorted = sortWorktrees(filtered, orderBy, validPinnedWorktrees, manualOrder);

    return {
      filteredWorktrees: sorted,
      typeSections: isGroupedByType ? groupByType(sorted, orderBy, validPinnedWorktrees) : null,
      quickStateCounts: counts,
      finishedUnseenCount: unseen.finished,
    };
  }, [
    worktrees,
    liveQuery,
    facetFilters,
    orderBy,
    isGroupedByType,
    devServerSessions,
    alwaysShowActive,
    alwaysShowWaiting,
    pinnedWorktrees,
    manualOrder,
    derivedMetaMap,
    activeWorktreeId,
    quickStateFilter,
    hasFacetFiltersActive,
  ]);

  // Sizes are measured only while the overview is mounted, and ordering by
  // them is this opening's choice, not the sidebar's persisted order: it gives
  // way to the shared order and grouping again on the next opening.
  const diskUsage = useWorktreeDiskUsage(isOpen, worktrees);
  const [sortBySize, setSortBySize] = useState(false);
  const orderedWorktrees = useMemo(
    () => (sortBySize ? orderWorktreesBySize(filteredWorktrees, diskUsage) : filteredWorktrees),
    [sortBySize, filteredWorktrees, diskUsage]
  );
  const groupedSections = sortBySize ? null : typeSections;

  // ── Multi-select state ────────────────────────────────────────────────
  // Selection lives on the modal so it resets naturally when the modal
  // unmounts. Persistent stores would outlive the modal session and
  // re-surface stale selection on reopen.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Anchor for contiguous range selection. Survives filter changes by design
  // (lesson #4729) — only deliberate actions reset it.
  const selectionAnchorRef = useRef<string | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);

  // Must mirror DOM render order so keyboard navigation indexes into the right
  // row. When grouped, the DOM flattens groupedSections in section order; the
  // flat order in orderedWorktrees does not match.
  const visibleIds = useMemo(
    () =>
      groupedSections
        ? groupedSections.flatMap((s) => s.worktrees.map((w) => w.id))
        : orderedWorktrees.map((w) => w.id),
    [groupedSections, orderedWorktrees]
  );
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);

  // Drop selections that are no longer visible (filter narrowed). The anchor is
  // deliberately not reset — re-widening the filter resumes range selection.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleIdSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [visibleIdSet]);

  const toggleSelection = useCallback((worktreeId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(worktreeId)) {
        next.delete(worktreeId);
      } else {
        next.add(worktreeId);
      }
      return next;
    });
  }, []);

  const selectRangeBetween = useCallback(
    (anchorId: string, targetId: string) => {
      const anchorIdx = visibleIds.indexOf(anchorId);
      const targetIdx = visibleIds.indexOf(targetId);
      if (anchorIdx === -1 || targetIdx === -1) return;
      const [lo, hi] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
      setSelectedIds(new Set(visibleIds.slice(lo, hi + 1)));
    },
    [visibleIds]
  );

  const selectAllVisible = useCallback(() => {
    setSelectedIds(new Set(visibleIds));
  }, [visibleIds]);

  const clearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelectedIds(new Set());
  }, []);

  const selectOnly = useCallback((ids: readonly string[]) => {
    selectionAnchorRef.current = null;
    setSelectedIds(new Set(ids));
  }, []);

  const activateWorktree = useCallback(
    (worktreeId: string) => {
      onSelectWorktree(worktreeId);
      onClose();
    },
    [onSelectWorktree, onClose]
  );

  const hasSelection = selectedIds.size > 0;

  // Snapshot lookup for the bulk-remove hook, taken at confirm-click time
  // rather than re-derived from the filtered list (lesson #4729 — reactive
  // derivations silently shrink as deletes land).
  const worktreeMap = useMemo(() => {
    const map = new Map<string, WorktreeState>();
    for (const w of worktrees) map.set(w.id, w);
    return map;
  }, [worktrees]);

  const bulkRemove = useWorktreeBulkRemove({
    selectedIds,
    worktreeMap,
    clearSelection,
    selectOnly,
  });

  // D1 close-sessions confirm. The id set is snapshotted at click time (lesson
  // #4729) so a selection change before the confirm cannot retarget it.
  const [isCloseSessionsConfirmOpen, setIsCloseSessionsConfirmOpen] = useState(false);
  const closeSessionsIdsRef = useRef<readonly string[]>([]);
  const [closeSessionsCount, setCloseSessionsCount] = useState(0);

  // The panels the action would remove, counted the way `bulkCloseByWorktree`
  // picks them: a selection that owns none has nothing for the button to do.
  const selectedPanelCount = usePanelStore((state) => {
    if (selectedIds.size === 0) return 0;
    let count = 0;
    for (const panelId of state.panelIds) {
      const panel = state.panelsById[panelId];
      if (panel && panel.location !== "dialog" && selectedIds.has(panel.worktreeId ?? "")) count++;
    }
    return count;
  });
  // The main worktree is never a delete target, so a selection of only it (or of
  // rows that have since gone) leaves "Delete worktrees" nothing to open on.
  const hasDeletableSelection = useMemo(() => {
    for (const id of selectedIds) {
      const worktree = worktreeMap.get(id);
      if (worktree && worktree.isMainWorktree !== true) return true;
    }
    return false;
  }, [selectedIds, worktreeMap]);

  const handleCloseSessionsClick = useCallback(() => {
    const snapshot = Array.from(selectedIds);
    closeSessionsIdsRef.current = snapshot;
    setCloseSessionsCount(snapshot.length);
    setIsCloseSessionsConfirmOpen(true);
  }, [selectedIds]);

  const handleCloseSessionsConfirm = useCallback(() => {
    const state = usePanelStore.getState();
    const count = closeSessionsIdsRef.current.length;
    for (const id of closeSessionsIdsRef.current) {
      state.bulkCloseByWorktree(id);
    }
    closeSessionsIdsRef.current = [];
    setIsCloseSessionsConfirmOpen(false);
    clearSelection();
    useAnnouncerStore
      .getState()
      .announce(
        count === 1 ? "Removed panels for 1 worktree" : `Removed panels for ${count} worktrees`
      );
  }, [clearSelection]);

  const handleCloseSessionsCancel = useCallback(() => {
    closeSessionsIdsRef.current = [];
    setIsCloseSessionsConfirmOpen(false);
  }, []);

  /** ArrowDown out of the search field hands keyboard control to the list. */
  const handleArrowIntoResults = useCallback(() => {
    const grid = gridRef.current;
    if (!grid) return;
    grid.focus({ preventScroll: true });
    // A cursor kept from before may have been carried offscreen while the field
    // held focus — sizes arriving reorder the rows under it — so bring it back
    // as the list takes the keys.
    const cursorId = grid.getAttribute("aria-activedescendant");
    if (cursorId) {
      document.getElementById(cursorId)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, []);

  /**
   * The way back: ArrowUp off the top row, `/`, or any printable character
   * typed while the list holds focus. The character is appended rather than
   * dropped, so a user who arrows into the results and then decides to refine
   * the query simply keeps typing.
   */
  const handleReturnToSearch = useCallback((char?: string) => {
    const input = searchInputRef.current;
    if (!input) return;
    input.focus();
    if (char === undefined) return;
    // Through the prototype's native setter so React's onChange sees it —
    // assigning `.value` directly on a controlled input is swallowed.
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, input.value + char);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, []);

  // Section sizes drive section-aware navigation across the header breaks.
  const sectionSizes = useMemo<readonly number[] | undefined>(
    () =>
      groupedSections
        ? groupedSections.map((s: GroupedSection<WorktreeState>) => s.worktrees.length)
        : undefined,
    [groupedSections]
  );

  const { activeDescendantId, handleGridKeyDown, handleGridFocus, setActiveWorktreeId } =
    useWorktreeOverviewKeyboard({
      worktreeIds: visibleIds,
      sectionSizes,
      gridRef,
      selectionAnchorRef,
      onActivate: activateWorktree,
      onToggleSelection: toggleSelection,
      onSelectRange: selectRangeBetween,
      onSelectAll: selectAllVisible,
      onClearSelection: clearSelection,
      // Left to the palette's layer-aware backstop, which yields to an open
      // tooltip or menu; closing from here would bypass it.
      onEscapeWithoutSelection: noop,
      onReturnToSearch: handleReturnToSearch,
      hasSelection,
    });

  const handleRowToggleSelect = useCallback(
    (worktreeId: string, event: React.MouseEvent) => {
      // A click inside an `aria-activedescendant` composite must move the
      // cursor to what was clicked AND pull DOM focus onto the container, or
      // the container's key handler never fires afterwards (APG keyboard
      // interface). Focus first: the focus handler seeds a cursor when there is
      // none, and it must not beat the row the pointer named.
      gridRef.current?.focus({ preventScroll: true });
      setActiveWorktreeId(worktreeId);

      if (event.shiftKey && selectionAnchorRef.current !== null) {
        selectRangeBetween(selectionAnchorRef.current, worktreeId);
        return;
      }
      selectionAnchorRef.current = worktreeId;
      toggleSelection(worktreeId);
    },
    [selectRangeBetween, toggleSelection, setActiveWorktreeId]
  );

  // `aria-activedescendant` is not DOM focus, so the browser does no scrolling
  // of its own — keep the cursor row on screen.
  useEffect(() => {
    if (!isOpen || !activeDescendantId) return;
    const cell = gridRef.current?.querySelector<HTMLElement>(
      `[id="${CSS.escape(activeDescendantId)}"]`
    );
    cell?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isOpen, activeDescendantId]);

  // Sizes arriving while the list is ordered by them move rows under a cursor
  // whose id doesn't change, so the effect above never runs. Keep it in view
  // while the list holds focus; with focus in the field, the cursor isn't drawn.
  useEffect(() => {
    if (!sortBySize || !activeDescendantId) return;
    const grid = gridRef.current;
    if (!grid || document.activeElement !== grid) return;
    grid
      .querySelector<HTMLElement>(`[id="${CSS.escape(activeDescendantId)}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [sortBySize, visibleIds, activeDescendantId]);

  // Reset the range anchor when the window loses focus (lesson #4591), so a
  // stuck Shift after Cmd+Tab cannot produce a phantom range on the next click.
  useEffect(() => {
    if (!isOpen) return;
    const handleWindowBlur = () => {
      selectionAnchorRef.current = null;
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => window.removeEventListener("blur", handleWindowBlur);
  }, [isOpen]);

  // Cmd/Ctrl+A outside the list (the search field excepted, where it selects
  // the text). The list handles its own.
  const handleKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && (e.key === "a" || e.key === "A")) {
      const target = e.target as HTMLElement | null;
      const isEditable =
        !!target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (isEditable) return;
      e.preventDefault();
      e.stopPropagation();
      selectionAnchorRef.current = visibleIds[0] ?? null;
      selectAllVisible();
    }
  });

  useEffect(() => {
    if (!isOpen) return;
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isOpen]);

  // Escape's first press clears a selection; the second closes. The palette
  // routes Escape and a scrim click through the same `onClose` and says which,
  // and only the key is two-stage — a scrim click leaves in one.
  /**
   * Where focus goes when the control holding it leaves — the bulk bar, a
   * row's sessions changing shape, a confirmation closing: the list, or the
   * field if the list went too.
   */
  const handOffFocusToList = useCallback(() => {
    const grid = gridRef.current;
    if (grid?.isConnected) grid.focus({ preventScroll: true });
    else searchInputRef.current?.focus();
  }, []);

  const handleDismiss = useCallback(
    (reason?: PaletteCloseReason) => {
      if (reason === "escape" && hasSelection) {
        clearSelection();
        return;
      }
      onClose();
    },
    [hasSelection, clearSelection, onClose]
  );

  const resolveListFocusTarget = useCallback(
    () => (gridRef.current?.isConnected ? gridRef.current : searchInputRef.current),
    []
  );

  /**
   * The row menu for the keyboard. The list keeps DOM focus while the cursor is
   * an `aria-activedescendant`, so Shift+F10 and the Menu key land here rather
   * than on a row: forward them as a contextmenu event on the cursor row, at the
   * row's own position, which is what opens its menu for a pointer.
   */
  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const isMenuKey = e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
      if (isMenuKey && e.target === e.currentTarget && activeDescendantId) {
        const row = document.getElementById(activeDescendantId);
        if (row && gridRef.current?.contains(row)) {
          e.preventDefault();
          e.stopPropagation();
          const box = row.getBoundingClientRect();
          row.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: box.left + 32,
              clientY: box.top + box.height / 2,
            })
          );
          return;
        }
      }
      handleGridKeyDown(e);
    },
    [activeDescendantId, handleGridKeyDown]
  );

  const handleSearchEscape = useCallback(() => {
    if (!hasSelection) return false;
    clearSelection();
    return true;
  }, [hasSelection, clearSelection]);

  /**
   * Enter in the search field switches to the top result — the one row the
   * user can see it will act on. The list's cursor is not painted while the
   * field has focus, so preferring it here would switch to a row nothing on
   * screen had pointed at.
   */
  const handleSearchSubmit = useCallback(() => {
    const target = visibleIds[0];
    if (target) activateWorktree(target);
  }, [visibleIds, activateWorktree]);

  /**
   * Focus the field before the reset: the button that asked for it unmounts as
   * the results come back, and focus would otherwise fall to the document.
   */
  const handleClearAllFilters = useCallback(() => {
    searchInputRef.current?.focus();
    clearAllFilters();
  }, [clearAllFilters]);

  const activeFacetText = describeActiveFacets({
    statusFilters,
    typeFilters,
    prIssueFilters,
    sessionFilters,
    hasAgentFilter,
    activityFilters,
    devServerFilters,
  });

  const createWorktree = useCallback(() => {
    void actionService.dispatch("worktree.createDialog.open", undefined, { source: "user" });
  }, []);

  const countLabel =
    filteredWorktrees.length === worktrees.length
      ? `${pluralize(worktrees.length, "worktree")}`
      : `${filteredWorktrees.length} of ${worktrees.length}`;

  const renderRow = (worktree: WorktreeState, isLast: boolean) => (
    <WorktreeOverviewRow
      key={worktree.id}
      worktree={worktree}
      cellId={getWorktreeOverviewCellId(worktree.id)}
      chipState={derivedMetaMap.get(worktree.id)?.chipState ?? null}
      isCurrent={worktree.id === activeWorktreeId}
      isSelected={selectedIds.has(worktree.id)}
      isCursor={activeDescendantId === getWorktreeOverviewCellId(worktree.id)}
      isSelecting={hasSelection}
      isLast={isLast}
      diskUsage={diskUsage.get(worktree.id)}
      onActivate={activateWorktree}
      onToggleSelect={handleRowToggleSelect}
      onBeforeMenuAction={onClose}
      onFocusLost={handOffFocusToList}
    />
  );

  return (
    <>
      <AppPaletteDialog
        isOpen={isOpen}
        onClose={handleDismiss}
        ariaLabel="Worktrees"
        tier="workspace"
        // The whole box is budgeted, not just the results: the palette sits
        // 15vh down, so a 60vh list plus header, facet summary and footer ran
        // the footer off a laptop-height window.
        className="flex max-h-[calc(85dvh-16px)] flex-col"
        initialFocusRef={searchInputRef}
      >
        <div data-testid="worktree-overview-modal" className="flex min-h-0 flex-1 flex-col">
          {/* Selection is a mode change, and a screen reader has to hear it. The
              region exists before its text changes, and is atomic so "3 of 13
              selected" is read as one phrase. */}
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {hasSelection ? `${selectedIds.size} of ${filteredWorktrees.length} selected` : ""}
          </div>

          <AppPaletteDialog.Header
            className="shrink-0"
            label="Worktrees"
            shortcut={overviewShortcut}
            trailing={countLabel}
          >
            <WorktreeSidebarSearchBar
              variant="palette"
              inputRef={searchInputRef}
              onArrowIntoResults={handleArrowIntoResults}
              chipCounts={chipCounts}
              onEscape={handleSearchEscape}
              onSubmit={handleSearchSubmit}
              filterSummaryText={activeFacetText || null}
            />
            {/* The sidebar's own quick-state bar, full-bleed under the field
                like the agent overview's, so the header's rule closes the
                narrowing block. */}
            {/* Kept while a quick filter is set even with no non-main worktree
                left, so a filter stranded by a removal can still be cleared here. */}
            {(hasNonMainWorktrees || quickStateFilter !== "all") && (
              <div className="-mx-3 -mb-2 mt-2 border-t border-divider">
                <QuickStateFilterBar
                  className="border-b-0"
                  value={quickStateFilter}
                  onChange={setQuickStateFilter}
                  counts={quickStateCounts}
                  finishedUnseen={finishedUnseenCount}
                  showLabels
                />
              </div>
            )}
          </AppPaletteDialog.Header>

          {filteredWorktrees.length > 0 && (
            <WorktreeOverviewColumnHeaders
              sortBySize={sortBySize}
              onSortBySizeChange={setSortBySize}
            />
          )}

          <ScrollShadow className="min-h-0 flex-1 max-h-[60vh]" scrollClassName="scroll-py-2">
            {isLoading && worktrees.length === 0 ? (
              <Skeleton label="Loading worktrees" className="flex flex-col">
                {Array.from({ length: 4 }).map((_, i) => (
                  <SkeletonBone key={i} heightPx={60} className="border-b border-divider" />
                ))}
              </Skeleton>
            ) : worktrees.length === 0 ? (
              <AppPaletteDialog.Empty query="" emptyMessage="Create a worktree to start">
                <Button variant="subtle" size="sm" onClick={createWorktree}>
                  Create worktree
                </Button>
              </AppPaletteDialog.Empty>
            ) : filteredWorktrees.length === 0 ? (
              <AppPaletteDialog.Empty
                query={liveQuery}
                {...(liveQuery.trim()
                  ? {}
                  : // `filterLabel` is what puts the empty state in its narrowed
                    // branch; without it a filter-only miss read "No items
                    // available" and lost its recovery button.
                    {
                      filterLabel: "filters",
                      noMatchMessage: hasNonMainWorktrees
                        ? "No worktrees match these filters"
                        : "No other worktrees to match these filters",
                    })}
                noMatchContent={
                  <Button variant="subtle" size="sm" onClick={handleClearAllFilters}>
                    Clear all filters
                  </Button>
                }
              />
            ) : (
              <div
                id={LIST_ID}
                ref={gridRef}
                role="grid"
                aria-label="Worktrees"
                tabIndex={0}
                aria-multiselectable="true"
                // Shift+F10 and the Menu key open the cursor row's own menu; the
                // marker tells the global handler not to take them for the
                // focused terminal first.
                data-row-menu=""
                aria-activedescendant={activeDescendantId}
                onKeyDown={handleListKeyDown}
                onFocus={handleGridFocus}
                className={cn(
                  "group/overview-grid grid grid-cols-1",
                  // The container must not paint its own ring — it spans the
                  // whole list. The cursor row paints the indicator instead,
                  // gated on this element's focus (see `WorktreeOverviewRow`).
                  "focus:outline-hidden"
                )}
              >
                {groupedSections
                  ? groupedSections.flatMap((section: GroupedSection<WorktreeState>) => [
                      <div
                        key={`section-header-${section.type}`}
                        role="presentation"
                        className="flex items-baseline gap-1.5 px-3 pt-3 pb-1 border-b border-divider"
                      >
                        <span className={PALETTE_SECTION_LABEL_CLASS}>{section.displayName}</span>
                        <span className="text-3xs tabular-nums text-text-secondary">
                          {section.worktrees.length}
                        </span>
                      </div>,
                      ...section.worktrees.map((worktree, i) =>
                        renderRow(worktree, i === section.worktrees.length - 1)
                      ),
                    ])
                  : orderedWorktrees.map((worktree, i) =>
                      renderRow(worktree, i === orderedWorktrees.length - 1)
                    )}
              </div>
            )}
          </ScrollShadow>

          <LazyOtherHostsWorktrees onNavigate={onClose} />

          {/* The footer is the action bar: the keyboard contract at rest, the
              bulk actions while a selection is active — next to the count they
              apply to. */}
          {hasSelection ? (
            <AppPaletteDialog.Footer className="shrink-0 justify-between">
              <FocusHandoffGuard onFocusLeaving={handOffFocusToList}>
                <div className="flex items-center gap-3 min-w-0">
                  <span className="text-text-primary font-medium tabular-nums">
                    {selectedIds.size} selected
                  </span>
                  <Button variant="ghost" size="sm" onClick={clearSelection}>
                    Clear
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={handleCloseSessionsClick}
                    disabled={selectedPanelCount === 0}
                    data-testid="worktree-bulk-close-sessions"
                  >
                    Remove panels
                  </Button>
                  <Button
                    variant="ghost-danger"
                    size="sm"
                    data-testid="worktree-bulk-remove"
                    onClick={bulkRemove.handleRemoveClick}
                    disabled={bulkRemove.isExecuting || !hasDeletableSelection}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete worktrees
                  </Button>
                </div>
              </FocusHandoffGuard>
            </AppPaletteDialog.Footer>
          ) : filteredWorktrees.length > 0 ? (
            <AppPaletteDialog.Footer className="shrink-0">
              <PaletteFooterHints
                primaryHint={{ keys: "Enter", label: "to switch" }}
                hints={[
                  { keys: "Space", label: "to select" },
                  { keys: "F2", label: "to browse terminals" },
                  { keys: "Shift+F10", label: "to open actions" },
                ]}
              />
            </AppPaletteDialog.Footer>
          ) : null}
        </div>
      </AppPaletteDialog>

      <ConfirmDialog
        isOpen={isCloseSessionsConfirmOpen}
        restoreFocusTo={resolveListFocusTarget}
        onClose={handleCloseSessionsCancel}
        title={
          closeSessionsCount === 1
            ? "Remove panels for 1 worktree?"
            : `Remove panels for ${closeSessionsCount} worktrees?`
        }
        description="Every panel for the selected worktrees is removed for good, wherever it is. Running terminals stop and their scrollback is lost."
        confirmLabel="Remove panels"
        cancelLabel="Cancel"
        variant="destructive"
        zIndex="nested"
        onConfirm={handleCloseSessionsConfirm}
      />

      {/* Bulk remove: typed-name gate and a fresh per-target delete preview
          (#12416), so the confirmation shows the files it is about to discard. */}
      <WorktreeBulkRemoveDialog bulkRemove={bulkRemove} restoreFocusTo={resolveListFocusTarget} />
    </>
  );
}
