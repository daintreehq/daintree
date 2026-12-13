import { z } from "zod";
import { WorktreeLocalWorkWireSchema } from "./worktreeLocalWork.js";

/**
 * What the pty-host reported about a closed panel's process when the close
 * returned (#14474). A close trashes the panel and its process keeps running
 * through the trash grace, so `closedIds` alone says nothing about the process.
 * Main reads these after the close; the renderer never produces them.
 */
export const ClosedPanelProcessSchema = z.object({
  terminalId: z.string(),
  exited: z.boolean().nullable().describe("The host saw it exit; false: not yet; null: unknown."),
  trashExpiresAt: z
    .number()
    .nullable()
    .describe("Unix ms the host starts stopping it unless restored; null: unknown."),
  // Whether this close noted the id for the caller's exit wait (#18471). The
  // close and wait descriptions say what it means, so it spends no bytes here.
  waitable: z.boolean().optional(),
});

export type ClosedPanelProcess = z.infer<typeof ClosedPanelProcessSchema>;

export const PanelCloseResultSchema = z.object({
  closedIds: z
    .array(z.string())
    .describe(
      "Panels closed. Empty means nothing closed (none to act on, already in the trash, or teardown failed): treat it as a failed close."
    ),
  processes: z
    .array(ClosedPanelProcessSchema)
    .optional()
    .describe("Each closed process: closed is not stopped."),
  worktree: WorktreeLocalWorkWireSchema.optional().describe(
    "A closed agent pane's worktree. unpushedCommits: on no remote at last fetch (null: none yet); changedEntries: changed or untracked paths."
  ),
});
