import { actionService } from "@/services/ActionService";
import { isPanelLimitError } from "@/services/actions/definitions/panelLimitError";
import { getCurrentViewStoreOrNull } from "@/store/createWorktreeStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { notify } from "@/lib/notify";
import { pickFallbackWorktreeId } from "@/lib/pickFallbackWorktree";
import {
  FILE_BROWSER_NO_FOLDER_ERROR,
  FILE_BROWSER_WORKTREE_NOT_FOUND_PREFIX,
  isWorktreeListPending,
} from "@/lib/fileBrowserTarget";

const TITLE = "Couldn't open the file browser";

/**
 * Browse files with no explicit worktree, from a control the user pressed.
 * `dispatch` turns the action's refusal into `ok: false` rather than a
 * rejection, so without the report the press would do nothing at all.
 */
export function openFileBrowserFromUi(): void {
  void actionService
    .dispatch("worktree.openFileBrowserPanel", undefined, { source: "user" })
    .then((result) => {
      if (!result.ok) reportFileBrowserRefusal(result.error);
    });
}

function fallbackWorktreeId(): string | null {
  const view = getCurrentViewStoreOrNull()?.getState();
  return view ? pickFallbackWorktreeId(view.worktrees) : null;
}

function goToFallbackWorktree(): void {
  // Picked again at click time: the list can change while the toast is up.
  const targetId = fallbackWorktreeId();
  if (targetId === null) {
    openWorkspaceSwitcher();
    return;
  }
  const selection = useWorktreeSelectionStore.getState();
  if (selection.activeWorktreeId === targetId) {
    // `selectWorktree` returns early for the active worktree and would leave
    // a stale focus pointing at the deleted one.
    selection.setFocusedWorktree(targetId);
    return;
  }
  selection.selectWorktree(targetId);
}

function openWorkspaceSwitcher(): void {
  void actionService.dispatch("project.switcherPalette", undefined, { source: "user" });
}

/**
 * The toast for a Browse files refusal, naming its real cause with a recovery
 * that works (#18436). Neither a deleted worktree nor a missing workspace is
 * transient, so neither offers Retry. `retry` repeats the caller's own launch
 * (a dock placement, say) where a refusal is transient.
 */
export function reportFileBrowserRefusal(
  error: { message: string },
  retry: () => void = openFileBrowserFromUi
): void {
  // `uiFeedback` is a passive kind that resolves to `priority: "low"` (inbox
  // only), which would leave the refusal with no visible signal at all.
  const base = { type: "error", title: TITLE, priority: "high" } as const;
  const context = { eventKind: "uiFeedback" } as const;

  // Ahead of the panel-limit test: a worktree id is a path, and one whose
  // folder name ends like the limit sentinel must still be reported.
  if (error.message.startsWith(FILE_BROWSER_WORKTREE_NOT_FOUND_PREFIX)) {
    const view = getCurrentViewStoreOrNull()?.getState() ?? null;
    if (view === null || isWorktreeListPending(view)) {
      // A restored selection the list hasn't delivered yet, not a deletion.
      notify({
        ...base,
        message: "Worktrees are still loading.",
        context,
        action: { label: "Retry", onClick: retry },
      });
      return;
    }
    const targetId = pickFallbackWorktreeId(view.worktrees);
    const isMain = targetId !== null && view.worktrees.get(targetId)?.isMainWorktree === true;
    notify({
      ...base,
      message: "This worktree was deleted, so there's no folder left to browse.",
      context,
      action:
        targetId === null
          ? { label: "Open project or scratch", onClick: openWorkspaceSwitcher }
          : {
              label: isMain ? "Go to main worktree" : "Go to another worktree",
              onClick: goToFallbackWorktree,
            },
    });
    return;
  }

  // A full grid is the one refusal `addPanel` has already reported, with an
  // accurate message and the actual recovery (#11666).
  if (isPanelLimitError(error.message)) return;

  if (error.message === FILE_BROWSER_NO_FOLDER_ERROR) {
    notify({
      ...base,
      message: "Open a project or scratch to browse its files.",
      context,
      action: { label: "Open project or scratch", onClick: openWorkspaceSwitcher },
    });
    return;
  }

  notify({
    ...base,
    message: "Something went wrong opening the panel.",
    context,
    action: { label: "Retry", onClick: retry },
  });
}
