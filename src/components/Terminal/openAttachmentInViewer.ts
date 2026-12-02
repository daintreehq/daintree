import { actionService } from "@/services/ActionService";
import { reportFileLinkFailure } from "@/services/terminal/FileLinksAddon";

/**
 * Show the file behind a composer attachment chip in the read-only viewer
 * dialog (#18311), wherever it lives: a pasted image sits in the OS temp
 * folder and a dropped file can come from anywhere, and the viewer reads a file
 * outside every project from its own folder. A remote window's attachments are
 * the host's uploaded copies, which the host already serves to this view.
 */
export async function openAttachmentInViewer(filePath: string): Promise<void> {
  const result = await actionService.dispatch("file.view", { path: filePath }, { source: "user" });
  if (!result.ok) reportFileLinkFailure("Failed to open file", result.error.details, filePath);
}
