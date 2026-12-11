import { CHANNELS } from "../ipc/channels.js";
import { getAllAppWebContents, isCachedViewWebContents } from "../window/webContentsRegistry.js";
import type { MainProcessToastPayload } from "../../shared/types/ipc/maps.js";
import {
  getDatabaseMaintenanceService,
  type BackupFileState,
  type BackupSuspensionNotice,
} from "./DatabaseMaintenanceService.js";

/**
 * The one notice a session gets when database backups stop mid-session. Boot-
 * time recovery has its own notices (recoveryNotifications.ts); these cover
 * the time in between, when every change lands past the last recovery point.
 */
const CORRUPTION_KEY = "database-backups-suspended:corruption";
const VERIFICATION_KEY = "database-backups-suspended:verification";

let unsubscribe: (() => void) | null = null;
let pending: MainProcessToastPayload | null = null;
// Views register before they load, so a live WebContents is no proof its toast
// listener is mounted. Only one that has reported first-interactive is, and
// only while it isn't loading a new document or crashed. Checked at send time
// rather than with navigation listeners: a project view already carries close
// to Node's ten-listener limit for these events.
const readyRenderers = new Set<number>();

export function formatBackupTime(writtenAt: number): string {
  return new Date(writtenAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

interface NoticeCopy {
  /** The toast: what happened to the data and what to do about it. */
  message: string;
  /** The Notification Center row: the whole explanation, kept after the toast goes. */
  inboxMessage: string;
}

function corruptionCopy(backup: BackupFileState): NoticeCopy {
  const intact = "Your repositories and worktrees on disk aren't affected.";
  if (backup.kind === "missing") {
    return {
      message:
        "There's no earlier backup. Relaunch to try setting the damaged database aside and starting fresh.",
      inboxMessage: `Daintree found damage in its database and has stopped backing it up. There's no earlier backup to recover from, so relaunching will try to set the damaged database aside and start a fresh one. ${intact}`,
    };
  }
  const saved = backup.kind === "saved" ? ` (saved ${formatBackupTime(backup.writtenAt)})` : "";
  return {
    message: "Changes since the last backup may be lost. Relaunch to try recovering from it.",
    inboxMessage: `Daintree found damage in its database and has stopped backing it up, to keep the last backup${saved} intact. Relaunching will try to recover from that backup. A successful restore won't include changes made since it was saved, and if the backup can't be used, the database starts fresh. ${intact}`,
  };
}

function verificationCopy(backup: BackupFileState): NoticeCopy {
  const failing = "New backups kept failing their integrity check";
  const stopped =
    "New database backups kept failing their integrity check, so Daintree has stopped making them.";
  switch (backup.kind) {
    case "saved": {
      const when = formatBackupTime(backup.writtenAt);
      return {
        message: `${failing}. Changes made since ${when} aren't backed up.`,
        inboxMessage: `${stopped} The existing backup, saved ${when}, is kept as it is; changes made since then aren't backed up.`,
      };
    }
    case "unreadable":
      return {
        message: `${failing}. Changes made since the last backup aren't backed up.`,
        inboxMessage: `${stopped} The existing backup is kept as it is; changes made since it was saved aren't backed up.`,
      };
    case "missing":
      return {
        message: `${failing}, and there's no earlier one, so nothing is backed up.`,
        inboxMessage: `${stopped} No earlier backup exists, so nothing is backed up.`,
      };
  }
}

export function buildDatabaseBackupNotice(notice: BackupSuspensionNotice): MainProcessToastPayload {
  // Persistent: the idle tick that sets these latches runs while the user is
  // away, so a timed toast would be gone before anyone saw it.
  if (notice.reason === "corruption") {
    // Urgent: every minute it waits behind quiet hours is more work past the
    // last recovery point.
    return {
      type: "warning",
      title: "Database damage detected",
      ...corruptionCopy(notice.backup),
      duration: 0,
      rateLimitKey: CORRUPTION_KEY,
      urgent: true,
    };
  }
  return {
    type: "warning",
    title: "Database backups stopped",
    ...verificationCopy(notice.backup),
    duration: 0,
    rateLimitKey: VERIFICATION_KEY,
  };
}

/**
 * Local windows only: this is this machine's database, which a remote client
 * viewing it has no way to relaunch, and boot-time recovery is withheld from
 * remote shells for the same reason. One copy where the user is looking,
 * since cached project views would each raise their own.
 */
function deliver(payload: MainProcessToastPayload): boolean {
  const ready = getAllAppWebContents().filter(
    (wc) =>
      !wc.isDestroyed() && readyRenderers.has(wc.id) && !wc.isLoadingMainFrame() && !wc.isCrashed()
  );
  const visible = ready.filter((wc) => !isCachedViewWebContents(wc.id));
  let delivered = false;
  for (const wc of visible.length > 0 ? visible : ready) {
    try {
      wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
      delivered = true;
    } catch {
      // A view torn down mid-send; the others still get it.
    }
  }
  return delivered;
}

export function showDatabaseBackupNotice(notice: BackupSuspensionNotice): void {
  const payload = buildDatabaseBackupNotice(notice);
  if (deliver(payload)) return;
  // No window ready to show it: macOS keeps running with every window closed,
  // and a reopened one may still be loading. Hold the notice for the next
  // ready renderer rather than tell no one; corruption outranks a held
  // "backups stopped".
  if (pending?.rateLimitKey !== CORRUPTION_KEY) pending = payload;
}

/**
 * A renderer reported first-interactive, so its toast listener is mounted. A
 * reloaded or recovered renderer reports it again, which releases anything
 * held while it was loading.
 */
export function noteDatabaseNoticeRendererReady(webContentsId: number): void {
  // Remote shells report first-interactive too, but are never sent this notice.
  if (!getAllAppWebContents().some((wc) => wc.id === webContentsId && !wc.isDestroyed())) return;
  readyRenderers.add(webContentsId);
  if (pending && deliver(pending)) pending = null;
}

/** Idempotent. Install before maintenance starts, so no latch fires unheard. */
export function installDatabaseBackupNotice(): void {
  if (unsubscribe) return;
  unsubscribe = getDatabaseMaintenanceService().onBackupsSuspended(showDatabaseBackupNotice);
}

/** Test-only: a fresh session. */
export function resetDatabaseBackupNoticeForTest(): void {
  unsubscribe?.();
  unsubscribe = null;
  pending = null;
  readyRenderers.clear();
}
