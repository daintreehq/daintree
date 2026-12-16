import { useCallback, useMemo } from "react";
import type { WorktreeSnapshot } from "@/types";
import { useErrorStore, type ErrorRecord } from "@/store";
import { useRecipeStore } from "@/store/recipeStore";
import { logError } from "@/utils/logger";
import { useNotificationStore } from "@/store/notificationStore";
import {
  describeEmptyFileCopy,
  describeEmptyFolderCopy,
  formatCopyResultMessage,
} from "@/lib/formatCopyResult";
import { actionService } from "@/services/ActionService";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import type { ActionSource } from "@shared/types/actions";
import type { CopyTreeRunSource } from "@shared/types";
import type { CopyTreeBudgetStats, CopyTreeOptions } from "@shared/types/ipc/copyTree";

// All three live in a leaf module: `formatCopyResultMessage` because the
// copyTree action definitions need it and importing it from here would close a
// cycle through `actionService` below (#11722), and the two empty-copy
// describers to keep the CopyTree result formatters together. Re-exported from
// their original public home so existing importers are unaffected.
export { describeEmptyFileCopy, describeEmptyFolderCopy, formatCopyResultMessage };

/**
 * Copy a worktree's context with an in-place spinner-to-result toast.
 *
 * `source` is narrowed to the literal `"context-menu"` rather than the full
 * `ActionSource` on purpose: `worktree.copyTree` raises its own completion
 * toast for every other dispatch source and skips this one precisely because
 * this helper already owns the feedback. Any other source would double-toast,
 * so the compiler — not a convention — is what rules it out (#11735).
 */
export async function copyContextWithFeedback(
  // Null copies the workspace root of a scratch or a non-git project (#13210);
  // the caller gates it on the view having no worktree the action could fall
  // back to instead.
  worktreeId: string | null,
  source: Extract<ActionSource, "context-menu">,
  options?: {
    modified?: boolean;
    includePaths?: string[];
    scopePaths?: string[];
    /**
     * What a scoped copy was scoped to, so the progress and empty-result
     * wording can name it. Defaults to `"folder"` — every scoped caller before
     * the shared file-row menu (#11757) scoped a directory, and calling a
     * single file a folder is the kind of lie a transient toast gets away with
     * exactly once. Local to the feedback; never forwarded to the action.
     */
    scopeKind?: "file" | "folder";
  },
  // Which surface this is. `source` can't answer it — the worktree card and the
  // file browser both dispatch as "context-menu" — so callers that know say so.
  copyTreeRunSource?: CopyTreeRunSource
): Promise<void> {
  // Direct store call: this is a spinner-then-update pattern that depends on
  // an unconditional toast id. notify() returns "" when notifications are
  // disabled (or quiet hours apply), which would silently break the
  // updateNotification handoff below. The user just clicked "copy context",
  // so feedback is required regardless of quiet-hour preferences.
  const store = useNotificationStore.getState();
  const isScopedCopy = Boolean(options?.scopePaths?.length || options?.includePaths?.length);
  const isFileScope = isScopedCopy && options?.scopeKind === "file";
  const toastId = openCopyProgressToast(
    options?.modified
      ? "Copying modified files…"
      : isFileScope
        ? "Copying file context…"
        : isScopedCopy
          ? "Copying folder context…"
          : "Copying context…",
    worktreeId
  );

  try {
    const result = await actionService.dispatch(
      "worktree.copyTree",
      {
        ...(worktreeId ? { worktreeId } : {}),
        modified: options?.modified,
        includePaths: options?.includePaths,
        scopePaths: options?.scopePaths,
      },
      { source, copyTreeRunSource }
    );

    if (!result.ok) {
      throw new Error(result.error.message);
    }

    if (!result.result) {
      store.updateNotification(toastId, {
        type: "info",
        message: "No files to copy",
        duration: 3000,
        dismissed: false,
      });
      return;
    }

    const payload = result.result as {
      fileCount: number;
      stats?: (CopyTreeBudgetStats & { totalSize?: number }) | null;
      format?: string;
    };

    // A path the project ignores wholesale still resolves and copies cleanly,
    // it just yields nothing — so say why instead of reporting a bare zero.
    if (isScopedCopy && payload.fileCount === 0) {
      store.updateNotification(toastId, {
        type: "info",
        title: "No files copied",
        message: isFileScope
          ? describeEmptyFileCopy(payload.stats)
          : describeEmptyFolderCopy(payload.stats),
        duration: 5000,
        dismissed: false,
      });
      return;
    }

    store.updateNotification(toastId, {
      type: "success",
      // Same title every other copy-tree completion now uses, so the context
      // menu doesn't read as a different feature from the toolbar (#11735).
      title: "Context copied",
      message: formatCopyResultMessage(payload),
      duration: 3000,
      dismissed: false,
    });
  } catch (e) {
    failCopyContextToast(toastId, worktreeId, e, "WorktreeCard");
  }
}

/** The progress toast a user-started copy updates in place to its result. */
function openCopyProgressToast(message: string, worktreeId: string | null): string {
  return useNotificationStore.getState().addNotification({
    type: "info",
    message,
    priority: "high",
    duration: 0,
    context: worktreeId ? { worktreeId } : {},
  });
}

/**
 * Turn a copy's progress toast into its failure and record the failure for the
 * Problems panel, which shows `source` verbatim.
 */
function failCopyContextToast(
  toastId: string,
  worktreeId: string | null,
  e: unknown,
  source: string
): void {
  const message = formatErrorMessage(e, "Failed to copy context to clipboard");
  useNotificationStore.getState().updateNotification(toastId, {
    type: "error",
    message: `Copy context failed: ${message}`,
    duration: 5000,
    dismissed: false,
  });

  let errorType: ErrorRecord["type"] = "process";
  if (message.includes("not available") || message.includes("not installed")) {
    errorType = "config";
  } else if (
    message.includes("permission") ||
    message.includes("EACCES") ||
    message.includes("denied")
  ) {
    errorType = "filesystem";
  }

  useErrorStore.getState().addError({
    type: errorType,
    message: `Copy context failed: ${message}`,
    details: e instanceof Error ? e.stack : undefined,
    source,
    context: worktreeId ? { worktreeId } : {},
    retryability: "auto",
    correlationId: crypto.randomUUID(),
  });
}

/**
 * Re-run a stored option set — the recents rows of the file browser's Copy
 * context submenu (#11733, #18514) — with the same in-place progress-to-result
 * toast as {@link copyContextWithFeedback}. The submenu closes on the click, so
 * this toast is the only sign the clipboard changed, and like that helper it
 * goes straight to the store: the user just asked for the copy, so quiet hours
 * must not swallow the answer. The file browser dispatches it as
 * `"context-menu"`, which the action skips its own announcement for, so the
 * completion is reported once.
 *
 * Routed through `copyTree.generateAndCopyFile`, NOT `worktree.copyTree`: that
 * action's args schema is flat and narrow (`format`, `modified`,
 * `includePaths`, `scopePaths`), and Zod object parsing strips unknown keys
 * without erroring — so a record carrying `filter`, `exclude`, `always`,
 * `changed`, the size budgets, `withLineNumbers`, `charLimit` or `sort` would
 * replay as a quietly different copy. `generateAndCopyFile` takes the whole
 * nested options object and validates every field.
 *
 * `options` is passed through verbatim. An empty selection array reads as "no
 * filter" — i.e. the whole worktree — to the SDK, so the schema rejects those
 * at the validated boundary; normalizing them here would reintroduce exactly
 * the fail-open this repo already fixed once.
 *
 * The target is the worktree the caller hands over — the one the file browser
 * shows — rather than `record.worktreeId`. The dedupe key covers options alone,
 * so a record's `worktreeId` adopts whichever worktree ran it last: it is
 * provenance, not a stable original target, and may name a worktree that no
 * longer exists. A null id replays against the workspace root (#13210); the
 * caller gates that on the view having no worktree the action could inherit.
 */
export async function replayCopyTreeWithFeedback(
  worktreeId: string | null,
  options: CopyTreeOptions,
  source: ActionSource,
  copyTreeRunSource?: CopyTreeRunSource
): Promise<void> {
  const store = useNotificationStore.getState();
  const toastId = openCopyProgressToast("Copying context…", worktreeId);

  try {
    const result = await actionService.dispatch(
      "copyTree.generateAndCopyFile",
      worktreeId ? { worktreeId, options } : { options },
      { source, copyTreeRunSource }
    );
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const payload = result.result as {
      fileCount: number;
      stats?: (CopyTreeBudgetStats & { totalSize?: number }) | null;
    };
    store.updateNotification(toastId, {
      type: "success",
      title: "Context copied",
      message: formatCopyResultMessage({
        fileCount: payload.fileCount,
        stats: payload.stats,
        format: options.format,
      }),
      duration: 3000,
      dismissed: false,
    });
  } catch (e) {
    failCopyContextToast(toastId, worktreeId, e, "File browser");
  }
}

export interface WorktreeActions {
  /** A null worktree copies the workspace root — a non-git project or scratch (#13210). */
  handleCopyTree: (
    worktree: WorktreeSnapshot | null,
    copyTreeRunSource?: CopyTreeRunSource
  ) => Promise<void>;
  handleOpenEditor: (worktree: WorktreeSnapshot) => void;
  handleOpenIssue: (worktree: WorktreeSnapshot) => void;
  handleOpenPR: (worktree: WorktreeSnapshot) => void;
  handleSaveLayout: (worktree: WorktreeSnapshot) => void;
  handleLaunchAgent: (worktreeId: string, agentId: string) => void;
}

export function useWorktreeActions(): WorktreeActions {
  const addError = useErrorStore((state) => state.addError);

  const reportCopyFailure = useCallback(
    (worktreeId: string | undefined, e: unknown): void => {
      const message = formatErrorMessage(e, "Failed to copy context to clipboard");
      const details = e instanceof Error ? e.stack : undefined;

      let errorType: ErrorRecord["type"] = "process";
      if (message.includes("not available") || message.includes("not installed")) {
        errorType = "config";
      } else if (
        message.includes("permission") ||
        message.includes("EACCES") ||
        message.includes("denied")
      ) {
        errorType = "filesystem";
      }

      addError({
        type: errorType,
        message: `Copy context failed: ${message}`,
        details,
        source: "WorktreeCard",
        context: {
          worktreeId,
        },
        retryability: "auto",
        correlationId: crypto.randomUUID(),
      });

      logError("Failed to copy context", undefined, { message });
    },
    [addError]
  );

  // Resolves once the copy has settled; the completion toast belongs to the
  // `worktree.copyTree` action so the keybinding and palette routes — which
  // never reach this hook — are covered by the same call (#11735).
  const handleCopyTree = useCallback(
    async (
      worktree: WorktreeSnapshot | null,
      copyTreeRunSource?: CopyTreeRunSource
    ): Promise<void> => {
      try {
        const result = await actionService.dispatch(
          "worktree.copyTree",
          worktree ? { worktreeId: worktree.id } : undefined,
          { source: "user", copyTreeRunSource }
        );
        if (!result.ok) {
          throw new Error(result.error.message);
        }
      } catch (e) {
        reportCopyFailure(worktree?.id, e);
      }
    },
    [reportCopyFailure]
  );

  const handleOpenEditor = useCallback((worktree: WorktreeSnapshot) => {
    void actionService.dispatch(
      "worktree.openEditor",
      { worktreeId: worktree.id },
      { source: "user" }
    );
  }, []);

  const handleOpenIssue = useCallback((worktree: WorktreeSnapshot) => {
    if (worktree.issueNumber) {
      void actionService.dispatch(
        "worktree.openIssue",
        { worktreeId: worktree.id },
        { source: "user" }
      );
    }
  }, []);

  const handleOpenPR = useCallback((worktree: WorktreeSnapshot) => {
    if (worktree.linked?.pr?.url) {
      void actionService.dispatch(
        "worktree.openPR",
        { worktreeId: worktree.id },
        { source: "user" }
      );
    }
  }, []);

  const handleSaveLayout = useCallback(
    (worktree: WorktreeSnapshot) => {
      const { terminals, omitted } = useRecipeStore.getState().captureRecipeFromLayout(worktree.id);

      if (terminals.length === 0) {
        addError({
          type: "config",
          message: "No active terminals to save in this worktree.",
          source: "Save Layout",
          retryability: "auto",
          correlationId: crypto.randomUUID(),
        });
        return;
      }

      // The editor lives in the project dialog host, not under whichever
      // surface offered Save Layout, so the handoff is the same event the
      // recipe actions fire.
      window.dispatchEvent(
        new CustomEvent("daintree:open-recipe-editor", {
          detail: {
            worktreeId: worktree.id,
            initialTerminals: terminals,
            layoutOmissions: omitted,
          },
        })
      );
    },
    [addError]
  );

  const handleLaunchAgent = useCallback((worktreeId: string, agentId: string) => {
    void actionService.dispatch(
      "agent.launch",
      { agentId, worktreeId, location: "grid" },
      { source: "user" }
    );
  }, []);

  return useMemo(
    () => ({
      handleCopyTree,
      handleOpenEditor,
      handleOpenIssue,
      handleOpenPR,
      handleSaveLayout,
      handleLaunchAgent,
    }),
    [
      handleCopyTree,
      handleOpenEditor,
      handleOpenIssue,
      handleOpenPR,
      handleSaveLayout,
      handleLaunchAgent,
    ]
  );
}
