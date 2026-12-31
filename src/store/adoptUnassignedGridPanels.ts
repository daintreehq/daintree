import { usePanelStore } from "@/store/panelStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { NO_WORKTREE } from "@/store/slices/panelRegistry/worktreeIndex";

/**
 * File every grid panel that belongs to no worktree under `worktreeId`.
 *
 * A folder opened without git shows its panels with no worktree selected. Once
 * it becomes a repository its main worktree is selected, and the grid renders
 * only that worktree's panels, so whatever was open would vanish with its
 * processes still running (#18591). The folder is the main worktree, so filing
 * the panels there is a statement of fact, not a move.
 *
 * Docked panels stay as they are: one without a worktree shows in every dock. So
 * does a panel only waiting in the grid for its plugin to register, which goes
 * back to the dock it came from.
 */
export function adoptUnassignedGridPanels(worktreeId: string): void {
  const before = usePanelStore.getState();
  const unassigned = (before.panelIdsByWorktreeId[NO_WORKTREE] ?? []).filter((id) => {
    const panel = before.panelsById[id];
    if (!panel || before.trashedTerminals.has(id)) return false;
    if (panel.pendingDockWorktreeId !== undefined) return false;
    return panel.location === "grid" || panel.location === undefined;
  });
  if (unassigned.length === 0) return;

  const { maximizedId, maximizeTarget, preMaximizeLayout } = before;

  // A grouped panel takes its whole group along, so later members are no-ops.
  for (const id of unassigned) {
    usePanelStore.getState().moveTerminalToWorktree(id, worktreeId);
  }

  if (!maximizedId || !maximizeTarget || !unassigned.includes(maximizedId)) return;
  const maximize = {
    maximizedId,
    maximizeTarget,
    preMaximizeLayout: preMaximizeLayout && {
      ...preMaximizeLayout,
      worktreeId,
    },
  };
  const selection = useWorktreeSelectionStore.getState();
  if (selection.activeWorktreeId === worktreeId) {
    usePanelStore.setState(maximize);
    return;
  }
  // Selecting the worktree restores the maximize parked for it.
  useWorktreeSelectionStore.setState({
    maximizeByWorktree: new Map(selection.maximizeByWorktree).set(worktreeId, maximize),
  });
}
