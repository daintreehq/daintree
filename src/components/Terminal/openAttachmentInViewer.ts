import { actionService } from "@/services/ActionService";
import { reportFileLinkFailure } from "@/services/terminal/FileLinksAddon";
import { grantClickedHostFile } from "@/services/terminal/clickedHostFile";

/**
 * Show the file behind a composer attachment chip in the read-only viewer
 * dialog (#18311), wherever it lives: a pasted image sits in the OS temp
 * folder and a dropped file can come from anywhere, and the viewer reads a file
 * outside every project from its own folder. A remote window's host serves an
 * uploaded copy to this view already, but not a file picked with Attach from
 * host outside the project: the click grants it, as a terminal link's does.
 */
let latestOpen = 0;

export async function openAttachmentInViewer(filePath: string): Promise<void> {
  const open = ++latestOpen;
  // Best effort, as for a terminal link: a grant that fails leaves the viewer
  // to say why it can't show the file.
  await grantClickedHostFile(filePath).catch(() => {});
  // A chip clicked while this grant was out has opened since, or will; this
  // one opening now would replace that newer viewer.
  if (open !== latestOpen) return;
  const result = await actionService.dispatch("file.view", { path: filePath }, { source: "user" });
  if (!result.ok) reportFileLinkFailure("Failed to open file", result.error.details, filePath);
}
