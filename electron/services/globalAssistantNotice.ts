import { CHANNELS } from "../ipc/channels.js";
import type { MainProcessToastPayload } from "../../shared/types/ipc/maps.js";
import { getAllAppWebContents, isCachedViewWebContents } from "../window/webContentsRegistry.js";
import { isRemoteView } from "../window/webviewSrcGate.js";

/**
 * Show a notice about this machine's global assistant sessions (#18510) in
 * this machine's own views: where the person is looking, else every one. A
 * view bound to a remote host is left out, since what it shows and what its
 * buttons reach are that host's sessions.
 */
export function sendGlobalAssistantNotice(toast: MainProcessToastPayload): boolean {
  const local = getAllAppWebContents().filter((wc) => !wc.isDestroyed() && !isRemoteView(wc.id));
  const shown = local.filter((wc) => !isCachedViewWebContents(wc.id));
  let sent = false;
  for (const wc of shown.length > 0 ? shown : local) {
    try {
      wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, toast);
      sent = true;
    } catch {
      // Torn down mid-send; the other views still get it.
    }
  }
  return sent;
}
