// eager-import-allow: performs sync fs checks during database maintenance
import { powerMonitor } from "electron";
import fs from "node:fs";
import {
  getDbPath,
  getBackupPath,
  getSharedSqlite,
  probeDb,
  probeDbFile,
  attemptRecovery,
  isRecoveryPending,
  markRecoveryPending,
  clearRecoveryPending,
} from "./persistence/db.js";
import { runDbWork } from "./persistence/dbWorkerClient.js";
import { getSystemSleepService } from "./SystemSleepService.js";
import { tightenFilePermissionsSync, OWNER_RW_FILE_MODE } from "../utils/fs.js";
import type { DbProbeResult } from "./persistence/dbWorkerProtocol.js";
import type { DatabaseRecovery } from "../../shared/types/ipc/app.js";

const TICK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const IDLE_THRESHOLD_S = 60; // 60 seconds of system idle
// Shutdown has a 10s hard timeout, but a wedged DB worker only fails its request
// after 30s (dbWorkerClient's REQUEST_TIMEOUT_MS) — so the wait for in-flight
// worker work has to be bounded well inside both. Timing out is safe: the
// candidate probe in runBackup() still refuses to promote an unverified copy,
// and the final backup writes its own candidate, never the worker's.
const WORKER_DRAIN_TIMEOUT_MS = 2000;
// Periodic candidates are written by the DB worker; the final one at quit by
// main. Separate files, so a worker copy that outlived the shutdown drain can
// never be written into while main promotes its own.
const PERIODIC_CANDIDATE_SUFFIX = ".tmp";
const FINAL_CANDIDATE_SUFFIX = ".final.tmp";
// Verification failures are not proof the database is bad (a faulty write can
// mangle only the copy), so a single one re-checks the live DB rather than
// latching. Repeated ones mean something is durably wrong — stop rewriting the
// backup and keep the last good one.
const MAX_BACKUP_VERIFY_FAILURES = 3;

export type BackupFileState =
  | { kind: "saved"; writtenAt: number }
  | { kind: "missing" }
  | { kind: "unreadable" };

/**
 * Backups stopped mid-session. `corruption`: the live database failed its full
 * check, so the next launch will attempt recovery. `verification`: backup
 * candidates kept failing their check while the live database was never found
 * corrupt, so nothing is recovered. `backup` is the preserved file as found
 * when the latch was set.
 */
export interface BackupSuspensionNotice {
  reason: "corruption" | "verification";
  backup: BackupFileState;
}

type BackupSuspensionListener = (notice: BackupSuspensionNotice) => void;

function readBackupFileState(backupPath: string): BackupFileState {
  try {
    return { kind: "saved", writtenAt: fs.statSync(backupPath).mtimeMs };
  } catch (error) {
    // Only a confirmed absence may be reported as "no backup": a file that
    // exists but can't be read is still what the next launch will try.
    return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable" };
  }
}

class DatabaseMaintenanceService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private removeSuspendListener: (() => void) | null = null;
  private backupPromise: Promise<void> | null = null;
  private disposed = false;
  private initialized = false;
  private deferredQuickCheckPending = false;
  private deferredQuickCheckInFlight: Promise<boolean> | null = null;
  private pendingRecovery: DatabaseRecovery | null = null;
  // Latched when the live database is confirmed corrupt, or when candidates keep
  // failing verification. Recovery cannot run mid-session (the DB is open), so
  // the safe move is to stop backing up entirely and preserve the last good
  // backup for the next boot's probe to restore from. Only confirmed corruption
  // is persisted (markRecoveryPending) — verification failures alone are not
  // proof the live DB is bad, so they never force the next boot to recover.
  private backupsSuspended = false;
  private consecutiveVerifyFailures = 0;
  private workerUnavailableLogged = false;
  private readonly suspensionListeners = new Set<BackupSuspensionListener>();
  private readonly suspensionsAnnounced = new Set<BackupSuspensionNotice["reason"]>();

  initialize(wasCleanExit = false): void {
    if (this.initialized) return;
    this.initialized = true;

    const dbPath = getDbPath();

    // Retroactively tighten a legacy .backup written by a pre-fix version before
    // recovery reads or copies it. runBackup rewrites it 0o600 on every tick, but
    // this closes the boot→first-tick window and the corruption-recovery path.
    tightenFilePermissionsSync(getBackupPath());

    // Clean-exit boots skip the O(size) page scan and do a cheap open instead;
    // the full quick_check runs from the idle maintenance tick. On unclean exits
    // (crash, power loss, SIGKILL) run the full scan immediately so recovery
    // happens before getSharedDb() opens the file. A recovery left pending by an
    // earlier session always gets the full scan.
    if (isRecoveryPending(dbPath)) {
      this.resolvePendingRecovery(dbPath);
    } else if (!probeDb(dbPath, !wasCleanExit)) {
      this.recoverCorruptDb(dbPath);
    } else if (wasCleanExit) {
      // Clean-exit boots skip the O(size) quick_check; run it once from the
      // first idle tick on the DB worker thread instead.
      this.deferredQuickCheckPending = true;
    }

    console.log("[DatabaseMaintenance] Initialized (probe complete)");
  }

  /**
   * A previous session confirmed corruption it could not recover from while the
   * DB was open, so this boot runs the full scan whatever kind of exit preceded
   * it. Only a proven "ok" clears that verdict: probeDb's fail-open `true` on an
   * unreadable file is not evidence the corruption is gone, and neither is it
   * grounds to quarantine a file this boot could not check.
   */
  private resolvePendingRecovery(dbPath: string): void {
    const verdict = probeDbFile(dbPath);
    if (verdict === "ok") {
      clearRecoveryPending(dbPath);
      console.log(
        "[DatabaseMaintenance] Database passed its full check — clearing pending recovery"
      );
    } else if (verdict === "corrupt") {
      this.recoverCorruptDb(dbPath);
    } else {
      this.backupsSuspended = true;
      console.warn(
        "[DatabaseMaintenance] Could not verify a database previously found corrupt — backups suspended, recovery stays pending"
      );
    }
  }

  private recoverCorruptDb(dbPath: string): void {
    console.error("[DatabaseMaintenance] Database corruption detected, attempting recovery");
    const recovery = attemptRecovery(dbPath);
    if (recovery === null) {
      // The corrupt file is still the one getSharedDb() will open: keep the last
      // good backup out of reach and make the next boot try again.
      this.backupsSuspended = true;
      markRecoveryPending(dbPath);
      console.error(
        "[DatabaseMaintenance] Recovery failed — corrupt database may still be in place; backups suspended until a later boot recovers"
      );
      return;
    }

    clearRecoveryPending(dbPath);
    this.pendingRecovery = recovery;
    if (recovery.kind === "restored-from-backup") {
      console.log("[DatabaseMaintenance] Recovery successful — restored from backup");
    } else {
      console.warn(
        "[DatabaseMaintenance] No usable backup to restore — fresh database will be created"
      );
    }
  }

  /**
   * One-shot read of the boot-time recovery outcome, consumed by the first
   * `app:hydrate` so the renderer can tell the user exactly once. Mirrors
   * `consumePendingSettingsRecovery()` in store.ts.
   */
  consumeRecovery(): DatabaseRecovery | null {
    const recovery = this.pendingRecovery;
    this.pendingRecovery = null;
    return recovery;
  }

  /**
   * Hand a consumed recovery back when its payload is about to be thrown away.
   * `app:boot` is fired before the crash-recovery gate resolves, and the renderer
   * discards that payload and re-hydrates whenever a crash was pending — which is
   * precisely the boot where the database gets corrupted, so without this the
   * notification would be lost exactly when it matters most.
   */
  restoreRecovery(recovery: DatabaseRecovery): void {
    this.pendingRecovery ??= recovery;
  }

  /**
   * Told once per reason when backups stop mid-session. Boot-time suspensions
   * are not reported here: they precede any renderer, and a recovery that ran
   * reaches the user through `consumeRecovery()`.
   */
  onBackupsSuspended(listener: BackupSuspensionListener): () => void {
    this.suspensionListeners.add(listener);
    return () => {
      this.suspensionListeners.delete(listener);
    };
  }

  private announceSuspension(reason: BackupSuspensionNotice["reason"]): void {
    // A latch reached while dispose() drains belongs to the next launch, whose
    // recovery (or deferred check) reports it there.
    if (this.disposed || this.suspensionsAnnounced.has(reason)) return;
    // Corruption is the stronger claim; a later "backups stopped" would only
    // muddy it.
    if (reason === "verification" && this.suspensionsAnnounced.has("corruption")) return;
    this.suspensionsAnnounced.add(reason);

    const notice: BackupSuspensionNotice = { reason, backup: readBackupFileState(getBackupPath()) };
    for (const listener of this.suspensionListeners) {
      try {
        listener(notice);
      } catch (error) {
        console.warn("[DatabaseMaintenance] Backup suspension listener failed:", error);
      }
    }
  }

  startMaintenance(): void {
    // Defensive: dispose() may run before startMaintenance() drains from the
    // deferred queue (window closed before first-interactive). The timer/listener
    // installation must not happen post-dispose.
    if (this.disposed) return;
    if (this.timer) return;

    this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS);

    try {
      this.removeSuspendListener = getSystemSleepService().onSuspend(() => {
        void runDbWork({ op: "checkpoint", mode: "PASSIVE" }, () => this.checkpoint("PASSIVE"));
      });
    } catch {
      // SystemSleepService may not be initialized yet at early startup.
      // The suspend hook is best-effort — periodic timer covers the gap.
    }

    console.log("[DatabaseMaintenance] Maintenance started");
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.removeSuspendListener) {
      this.removeSuspendListener();
      this.removeSuspendListener = null;
    }

    // Let an outstanding integrity check finish first — if it is about to report
    // corruption, the final backup must not run at all. Bounded: a wedged worker
    // would otherwise hold this for the client's 30s request timeout, blowing
    // past shutdown's own 10s cap. Giving up early is safe — the candidate probe
    // below still refuses to promote an unverified copy.
    if (this.deferredQuickCheckInFlight) {
      await waitBounded(this.deferredQuickCheckInFlight);
    }

    // A periodic backup still copying on the worker is abandoned: it is never
    // promoted once dispose() has started (see runBackup), and the final
    // backup below writes a candidate of its own.
    if (this.backupPromise) {
      await waitBounded(this.backupPromise);
    }

    // Final backup + TRUNCATE checkpoint (DB is NOT closed here —
    // shutdown.ts may still need it for project state saves afterward).
    // A DB already known to be corrupt is never backed up: the existing backup
    // is the only good copy left and the next boot's probe will restore from it.
    if (this.backupsSuspended) {
      console.warn(
        "[DatabaseMaintenance] Skipping final backup — database corruption was detected this session"
      );
    } else {
      await this.runBackup(true);
    }
    this.optimize();
    this.checkpoint("TRUNCATE");
    console.log("[DatabaseMaintenance] Disposed — optimize + checkpoint complete");
  }

  private tick(): void {
    try {
      const idleTime = powerMonitor.getSystemIdleTime();
      if (idleTime < IDLE_THRESHOLD_S) return;
    } catch {
      // powerMonitor may not be ready; skip this tick
      return;
    }

    const sqlite = getSharedSqlite();
    if (!sqlite) return;

    // PASSIVE at runtime: a TRUNCATE/RESTART checkpoint from the worker
    // connection blocks concurrent writers while it waits out readers, which
    // would spin a main-thread write on its busy_timeout. The full TRUNCATE
    // runs once, on main, from dispose() at shutdown.
    void runDbWork({ op: "checkpoint", mode: "PASSIVE" }, () => this.checkpoint("PASSIVE"));

    // Confirmed corruption: never overwrite the last good backup with it.
    if (this.backupsSuspended) return;

    // Gate the backup on the deferred integrity check, but only while one is
    // actually outstanding. Once the DB has passed (or on unclean-exit boots,
    // where initialize() already ran the full scan), the backup fires
    // synchronously from this tick exactly as before — no added latency.
    const quickCheck = this.runDeferredQuickCheck();
    if (quickCheck) {
      void quickCheck.then((ok) => {
        if (ok && !this.disposed && !this.backupsSuspended) {
          this.backupPromise = this.runBackup();
        }
      });
      return;
    }

    this.backupPromise = this.runBackup();
  }

  /**
   * Runs the deferred full quick_check, at most one at a time. Resolves to
   * whether the backup may proceed; returns null when no check is outstanding.
   *
   * The pending flag only clears on an exact "ok" — a check that never succeeded
   * must never look like one that did, so a worker-unavailable result leaves it
   * set for a later idle tick to retry. That case still allows the backup
   * (which then skips itself while the worker is down): the candidate probe in
   * runBackup() is the real guard against promoting a corrupt copy. Only
   * confirmed corruption stops backups, via `backupsSuspended`.
   */
  private runDeferredQuickCheck(): Promise<boolean> | null {
    if (this.deferredQuickCheckInFlight) return this.deferredQuickCheckInFlight;
    if (!this.deferredQuickCheckPending) return null;

    // Never on main — when the worker is unavailable the fallback skips the scan
    // rather than stalling the event loop for it.
    const inFlight = runDbWork<string | null>({ op: "quickCheck" }, () => null)
      .then((result) => {
        if (result === "ok") {
          this.deferredQuickCheckPending = false;
          return true;
        }
        if (result === null) {
          console.warn(
            "[DatabaseMaintenance] Deferred quick_check skipped — DB worker unavailable; will retry next idle tick"
          );
          return true;
        }
        this.backupsSuspended = true;
        // Even mid-dispose: the next boot only sees this verdict through the marker.
        markRecoveryPending(getDbPath());
        console.error(
          `[DatabaseMaintenance] Deferred quick_check reported corruption in ${getDbPath()} — backups suspended to preserve the existing backup:`,
          result
        );
        this.announceSuspension("corruption");
        return false;
      })
      .catch((error: unknown) => {
        console.warn("[DatabaseMaintenance] Deferred quick_check failed; will retry:", error);
        return true;
      })
      .finally(() => {
        this.deferredQuickCheckInFlight = null;
      });

    this.deferredQuickCheckInFlight = inFlight;
    return inFlight;
  }

  private checkpoint(mode: "PASSIVE" | "TRUNCATE"): void {
    const sqlite = getSharedSqlite();
    if (!sqlite) return;

    try {
      sqlite.pragma(`wal_checkpoint(${mode})`);
    } catch (error) {
      console.warn(`[DatabaseMaintenance] WAL checkpoint (${mode}) failed:`, error);
    }
  }

  private optimize(): void {
    const sqlite = getSharedSqlite();
    if (!sqlite) return;

    try {
      sqlite.pragma("optimize");
    } catch (error) {
      console.warn("[DatabaseMaintenance] PRAGMA optimize failed:", error);
    }
  }

  /**
   * Periodic backups copy and verify on the DB worker, so the page copy and
   * the candidate's fsync never stall main; when the worker can't take them,
   * the backup is skipped rather than run here. `final` is set by dispose():
   * shutdown.ts drains the DB worker before it calls us, so the last backup
   * copies and probes on main, as dispose() already runs synchronous
   * optimize + TRUNCATE there.
   */
  private async runBackup(final = false): Promise<void> {
    if (this.backupPromise && !this.disposed) {
      // Another backup is already in flight from a tick — skip
      return this.backupPromise;
    }

    const sqlite = getSharedSqlite();
    if (!sqlite) return;

    const backupPath = getBackupPath();
    const tmpPath = backupPath + (final ? FINAL_CANDIDATE_SUFFIX : PERIODIC_CANDIDATE_SUFFIX);

    try {
      // Pre-create the candidate owner-only so it is never world-readable during
      // the (potentially slow) page copy — the temp is a verbatim copy of the
      // whole database. "w" truncates any stale temp from a crashed run; better-
      // sqlite3 backs up correctly into a pre-existing empty file. POSIX-only.
      // The worker creates its own candidate the same way.
      if (final && process.platform !== "win32") {
        try {
          fs.closeSync(fs.openSync(tmpPath, "w", OWNER_RW_FILE_MODE));
        } catch {
          // best-effort; the post-backup chmod below still tightens the result
        }
      }

      // sqlite.backup() copies pages verbatim and never validates them, so a
      // corrupt source yields a corrupt copy with no error at all. Probe the
      // candidate before it replaces the last known-good backup. Note this uses
      // probeDbFile (the worker's probePath), NOT probeDb: probeDb is fail-open
      // on unreadable files, and promoting an unverifiable candidate over the
      // only good backup is exactly the destruction this guards against.
      let verdict: DbProbeResult;
      if (final) {
        await sqlite.backup(tmpPath);
        verdict = probeDbFile(tmpPath);
      } else {
        // The fallback never copies on main. A timed-out worker may still be
        // writing the candidate, so it is left alone too: the next copy into it
        // truncates it, and the worker removes one it failed to finish.
        const result = await runDbWork<DbProbeResult | null>(
          { op: "backup", destPath: tmpPath },
          () => null
        );
        if (result === null) {
          if (!this.workerUnavailableLogged) {
            this.workerUnavailableLogged = true;
            console.warn(
              "[DatabaseMaintenance] Periodic backup skipped — DB worker unavailable; the final backup still runs at quit"
            );
          }
          return;
        }
        // dispose() has started its own final backup; an older copy landing
        // after it would replace the newer one.
        if (this.disposed) {
          this.discardTempBackup(tmpPath);
          return;
        }
        verdict = result;
      }

      // Re-assert owner-only after the copy (exactness + covers the win32/no-
      // precreate path) before the rename promotes it to the final .backup path.
      tightenFilePermissionsSync(tmpPath);

      if (verdict !== "ok") {
        this.discardTempBackup(tmpPath);
        this.onBackupVerifyFailed(verdict, backupPath);
        return;
      }

      fs.renameSync(tmpPath, backupPath);
      this.consecutiveVerifyFailures = 0;
    } catch (error) {
      console.warn("[DatabaseMaintenance] Backup failed:", error);
      this.discardTempBackup(tmpPath);
    } finally {
      this.backupPromise = null;
    }
  }

  /**
   * A candidate that failed verification tells us the COPY is unusable — not, on
   * its own, that the live database is. A faulty write can mangle only the temp
   * file. So re-run the full check against the live DB and let THAT decide
   * whether to stop backing up, rather than condemning a healthy database on
   * indirect evidence. Repeated failures give up regardless: something is
   * durably wrong, and rewriting the backup from a suspect source is not worth
   * the risk to the last good copy.
   */
  private onBackupVerifyFailed(verdict: DbProbeResult, backupPath: string): void {
    this.consecutiveVerifyFailures += 1;

    if (verdict === "corrupt") {
      this.deferredQuickCheckPending = true;
      console.error(
        `[DatabaseMaintenance] New backup failed its integrity check — discarding it, keeping the existing backup at ${backupPath}, and re-checking the live database`
      );
    } else {
      console.warn(
        `[DatabaseMaintenance] Could not verify the new backup — discarding it and keeping the existing backup at ${backupPath}; will retry`
      );
    }

    if (this.consecutiveVerifyFailures >= MAX_BACKUP_VERIFY_FAILURES) {
      this.backupsSuspended = true;
      console.error(
        `[DatabaseMaintenance] ${this.consecutiveVerifyFailures} backups in a row failed verification — suspending backups to preserve the existing backup at ${backupPath}`
      );
      this.announceSuspension("verification");
    }
  }

  private discardTempBackup(tmpPath: string): void {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (error) {
      console.warn(`[DatabaseMaintenance] Failed to remove temp backup ${tmpPath}:`, error);
    }
  }
}

function waitBounded(work: Promise<unknown>): Promise<void> {
  return Promise.race([
    work.then(
      () => undefined,
      () => undefined
    ),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, WORKER_DRAIN_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

let instance: DatabaseMaintenanceService | null = null;

export function getDatabaseMaintenanceService(): DatabaseMaintenanceService {
  if (!instance) {
    instance = new DatabaseMaintenanceService();
  }
  return instance;
}

export function initializeDatabaseMaintenance(wasCleanExit = false): DatabaseMaintenanceService {
  const service = getDatabaseMaintenanceService();
  service.initialize(wasCleanExit);
  return service;
}

export { DatabaseMaintenanceService };
