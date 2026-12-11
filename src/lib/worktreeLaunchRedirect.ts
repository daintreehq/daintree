import { getCurrentViewStoreOrNull } from "@/store/createWorktreeStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { notify } from "@/lib/notify";

/**
 * Take the user along when a launch they started left a deleted worktree for
 * a live one (#18436). The grid draws only the active worktree's panels, so
 * without the switch the new panel would open out of sight. Call it before the
 * panel is added: `addPanel` backgrounds a grid panel outside the active
 * worktree. Launches an agent or plugin started never call it, so they never
 * move the user's view.
 */
export function followLaunchRedirect(fromWorktreeId: string, toWorktreeId: string): void {
  const selection = useWorktreeSelectionStore.getState();
  if (selection.activeWorktreeId !== toWorktreeId) {
    selection.selectWorktree(toWorktreeId, { source: "user" });
  }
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
