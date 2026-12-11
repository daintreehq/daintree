import type { RingRow } from "./auditRingSql.js";

export interface DbWorkerData {
  dbPath: string;
}

/**
 * Verdict on a SQLite file's integrity. "unknown" (could not be verified — the
 * file is missing, locked, or unreadable) is deliberately distinct from
 * "corrupt" (quick_check proved it bad): a caller about to overwrite the last
 * known-good backup must treat both as "do not promote", but only "corrupt" is
 * evidence that the source database itself is damaged.
 */
export type DbProbeResult = "ok" | "corrupt" | "unknown";

export type DbWorkerOp =
  | { op: "checkpoint"; mode: "PASSIVE" | "TRUNCATE" }
  | { op: "quickCheck" }
  // Full quick_check against an arbitrary SQLite file (not the worker's own
  // connection) — used to verify a freshly written backup before it replaces
  // the last known-good one. Resolves true only on an exact "ok".
  | { op: "probePath"; dbPath: string }
  // Copies the database into `destPath` with SQLite's backup API, then runs
  // probePath on the copy and resolves its verdict. Never promotes the copy:
  // main owns the rename over the last known-good backup.
  | { op: "backup"; destPath: string }
  // Atomic full replacement of a ring (first write, recovery, reordering).
  | { op: "ringWriteAll"; ring: string; rows: RingRow[]; maxRecords: number }
  // Keyed delta against the ring's last acknowledged contents.
  | { op: "ringApply"; ring: string; upserts: RingRow[]; deletes: string[] }
  | { op: "close" };

// `fence` is the write-fence epoch (PRAGMA user_version — unused elsewhere in
// the schema) current when the request was posted. The worker re-reads
// user_version inside its immediate write transaction and no-ops any ring
// write whose epoch no longer matches — this is how main invalidates stale
// queued snapshots after a degrade or a shutdown-drain timeout. Idempotent ops
// (checkpoint, quickCheck, probePath, backup) ignore it.
export type DbWorkerRequest = DbWorkerOp & { id: number; fence: number };

export type DbWorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };
