import { getCurrentViewStoreOrNull } from "@/store/createWorktreeStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { usePanelStore } from "@/store/panelStore";
import { buildPanelLimitSnapshot, usePanelLimitStore } from "@/store/panelLimitStore";
import { countPanelLimitUsage } from "@/store/slices/panelRegistry/panelCount";
import { notify } from "@/lib/notify";
import { pickFallbackWorktreeId } from "@/lib/pickFallbackWorktree";
import { isWorktreeListPending } from "@/lib/fileBrowserTarget";
import { setLaunchRedirectAccessor } from "@/store/storeAccessors";

/** `addPanel` would refuse a new panel outright, with its own toast. */
function isAtHardPanelLimit(): boolean {
  const { softWarningLimit, confirmationLimit, hardLimit } = usePanelLimitStore.getState();
  return (
    buildPanelLimitSnapshot(countPanelLimitUsage(usePanelStore.getState()), {
      softWarningLimit,
      confirmationLimit,
      hardLimit,
    }).tier === "hard"
  );
}

/**
 * Take the user along when a launch they started left a deleted worktree for
 * a live one (#18436). The grid draws only the active worktree's panels, so
 * without the switch the new panel would open out of sight. Call it before the
 * panel is added: `addPanel` backgrounds a grid panel outside the active
 * worktree. Launches an agent or plugin started never call it, so they never
 * move the user's view. A launch the hard panel limit will refuse moves no one:
 * the user stays with the terminals they were rescuing.
 */
export function followLaunchRedirect(
  fromWorktreeId: string,
  toWorktreeId: string,
  { addsPanel = true }: { addsPanel?: boolean } = {}
): void {
  if (addsPanel && isAtHardPanelLimit()) return;
  const selection = useWorktreeSelectionStore.getState();
  // Also when focus already promoted it: a deliberate selection is what makes
  // it the durable restore target.
  selection.selectWorktree(toWorktreeId, { source: "user" });
  const target = getCurrentViewStoreOrNull()?.getState().worktrees.get(toWorktreeId);
  const targetName = target?.isMainWorktree
    ? "main worktree"
    : (target?.branch ?? target?.name ?? "another worktree");
  const deletedName = selection.deletedWorktrees.get(fromWorktreeId)?.title;
  notify({
    type: "info",
    // `uiFeedback` alone resolves to inbox only, and the switch needs saying
    // where it happens, screen readers included.
    priority: "high",
    context: { eventKind: "uiFeedback" },
    title: `Switched to ${targetName}`,
    message: deletedName
      ? `${deletedName} was deleted, so new panels open here.`
      : "That worktree was deleted, so new panels open here.",
  });
}

/**
 * For launches that place a panel themselves rather than through the agent
 * launcher: the live worktree to use when `worktreeId` (by default the current
 * selection) is a deleted worktree's row, following it when `follow`, or null
 * when there's nothing to redirect (#18436).
 */
export function redirectFromDeletedWorktree(
  follow: boolean,
  worktreeId: string | null | undefined = useWorktreeSelectionStore.getState().activeWorktreeId
): { worktreeId: string; path: string } | null {
  if (!worktreeId || !useWorktreeSelectionStore.getState().deletedWorktrees.has(worktreeId)) {
    return null;
  }
  const view = getCurrentViewStoreOrNull()?.getState();
  if (!view || view.worktrees.has(worktreeId) || isWorktreeListPending(view)) return null;
  const toId = pickFallbackWorktreeId(view.worktrees);
  const target = toId === null ? undefined : view.worktrees.get(toId);
  if (toId === null || !target) return null;
  if (follow) followLaunchRedirect(worktreeId, toId);
  return { worktreeId: toId, path: target.path };
}

setLaunchRedirectAccessor({
  redirect: redirectFromDeletedWorktree,
  follow: followLaunchRedirect,
});

/** What the selected deleted worktree's row tells the user before they launch anything. */
export function launchRedirectNotice(
  worktrees: ReadonlyMap<string, { isMainWorktree?: boolean; branch?: string; name: string }>,
  fallbackId: string | null
): string | null {
  if (fallbackId === null) return null;
  const target = worktrees.get(fallbackId);
  if (!target) return null;
  return target.isMainWorktree
    ? "New panels open in the main worktree"
    : `New panels open in ${target.branch ?? target.name}`;
}
