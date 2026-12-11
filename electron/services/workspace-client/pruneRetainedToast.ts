import path from "node:path";
import { randomUUID } from "node:crypto";
import { CHANNELS } from "../../ipc/channels.js";
import { pluralize } from "../../../shared/utils/pluralize.js";
import type { MainProcessToastPayload } from "../../../shared/types/ipc/maps.js";
import type { WorktreePruneRetainedEntry } from "../../../shared/types/workspace-host.js";

/** Where a kept entry's submodule repositories are, for the user to push from. */
export function pruneRetainedRecoveryFolder(entry: WorktreePruneRetainedEntry): string {
  return path.join(entry.adminDir, "modules");
}

/**
 * One warning for every entry a sweep newly kept (#18440). The toast stays
 * short and path-free; the inbox row carries each worktree's recovery folder
 * and what its stores hold, with the shared instruction stated once.
 */
export function buildPruneRetainedToast(
  entries: readonly WorktreePruneRetainedEntry[]
): MainProcessToastPayload {
  const many = entries.length > 1;
  const instruction = many
    ? "Their commits may exist nowhere else. Push them from each recovery folder, then delete the worktrees in Daintree."
    : "Their commits may exist nowhere else. Push them from the recovery folder, then delete the worktree in Daintree.";
  const folders = entries.map(pruneRetainedRecoveryFolder);

  const details = entries.map((entry, index) => {
    const name = path.basename(entry.worktreePath ?? entry.adminDir);
    const heading = entry.worktreePath ? `${name} (${entry.worktreePath})` : name;
    return `${heading}\nRecovery folder: ${folders[index]}\nHolds ${entry.loss}`;
  });

  // Shared by every view of the project, so they file one row between them.
  // Also the rate-limit bucket: a sweep never shares one with an earlier sweep,
  // which would leave a later batch inbox-only.
  const historyId = `worktree-prune-retained:${randomUUID()}`;

  return {
    type: "warning",
    title: `Kept submodule repositories for ${pluralize(entries.length, "deleted worktree")}`,
    message: instruction,
    inboxMessage: [instruction, ...details].join("\n\n"),
    historyId,
    rateLimitKey: historyId,
    action: {
      label: many ? "Copy folder paths" : "Copy folder path",
      ipcChannel: CHANNELS.CLIPBOARD_WRITE_TEXT,
      data: folders.join("\n"),
    },
  };
}
