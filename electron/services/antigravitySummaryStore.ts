import { copyFile, lstat, mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";

/**
 * agy's conversation summary store (#18327), read and never written. Checked
 * against agy 1.5.23: `conversation_summaries` in
 * `~/.gemini/antigravity-cli/conversation_summaries.db` keeps one row per
 * conversation, and `workspace_uris` is a JSON list of realpath'd,
 * percent-encoded `file://` URIs naming the folder it started in.
 *
 * The store is in WAL mode, and even a read-only open writes read marks into
 * its `-shm`, or creates the sidecars when agy isn't running. So the database
 * and its WAL are copied into a private folder while neither changes, and the
 * copy is what gets opened.
 */

/** Larger than any summary store a person accumulates; past it, reading costs too much. */
const STORE_MAX_BYTES = 256 * 1024 * 1024;
/** Copies retried when agy writes mid-copy, before the store counts as unreadable. */
const SNAPSHOT_ATTEMPTS = 3;
const TABLE = "conversation_summaries";
const WANTED_COLUMNS = [
  "conversation_id",
  "title",
  "last_modified_time",
  "workspace_uris",
  "parent_conversation_id",
  "nesting_depth",
] as const;

/** One summary row; the store is uncontracted, so nothing in it is trusted. */
export type AntigravitySummaryRow = Partial<Record<(typeof WANTED_COLUMNS)[number], unknown>>;

export function defaultAntigravitySummaryStore(home: string = os.homedir()): string {
  return path.join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
}

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

interface FileStamp {
  size: number;
  mtimeMs: number;
}

/** The file's size and time, null when it isn't there; anything but a file throws. */
async function stamp(filePath: string): Promise<FileStamp | null> {
  try {
    const stats = await lstat(filePath);
    // A symlink planted in agy's folder is not a store this follows.
    if (!stats.isFile()) throw new Error(`${path.basename(filePath)} is not a file`);
    return { size: stats.size, mtimeMs: stats.mtimeMs };
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

const sameStamp = (a: FileStamp | null, b: FileStamp | null) =>
  a === b || (a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs);

/**
 * Copies the store and its WAL to `copyPath` while neither changes. False when
 * there is no store; throws when it never held still or can't be copied.
 */
async function snapshotStore(storePath: string, copyPath: string): Promise<boolean> {
  const walPath = `${storePath}-wal`;
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    const [store, wal] = await Promise.all([stamp(storePath), stamp(walPath)]);
    if (store === null) return false;
    if (store.size + (wal?.size ?? 0) > STORE_MAX_BYTES) {
      throw new Error("The summary store is too large to read");
    }
    await rm(`${copyPath}-wal`, { force: true });
    try {
      await copyFile(storePath, copyPath);
      if (wal !== null) await copyFile(walPath, `${copyPath}-wal`);
    } catch (error) {
      // agy checkpointing on exit removes the WAL between the stat and the copy.
      if (!isAbsent(error)) throw error;
      continue;
    }
    const [storeAfter, walAfter] = await Promise.all([stamp(storePath), stamp(walPath)]);
    if (sameStamp(store, storeAfter) && sameStamp(wal, walAfter)) return true;
  }
  throw new Error("The summary store kept changing while it was copied");
}

/**
 * The rows whose `workspace_uris` mention any of `terms` (folder names, which
 * percent-encoding leaves alone), or null when agy has no store here. Throws
 * when the store exists but can't be read.
 */
export async function readAntigravitySummaries(
  terms: readonly string[],
  storePath: string = defaultAntigravitySummaryStore()
): Promise<AntigravitySummaryRow[] | null> {
  if (terms.length === 0) return [];
  const dir = await mkdtemp(path.join(os.tmpdir(), "daintree-agy-history-"));
  let db: import("better-sqlite3").Database | null = null;
  try {
    const copyPath = path.join(dir, "conversation_summaries.db");
    if (!(await snapshotStore(storePath, copyPath))) return null;
    const Database = (await import("better-sqlite3")).default;
    db = new Database(copyPath, { fileMustExist: true });
    const present = new Set(
      (db.prepare(`PRAGMA table_info(${TABLE})`).all() as Array<{ name?: unknown }>).map(
        (column) => column.name
      )
    );
    if (!present.has("conversation_id") || !present.has("workspace_uris")) {
      throw new Error("The summary store has an unknown shape");
    }
    const columns = WANTED_COLUMNS.filter((column) => present.has(column));
    return db
      .prepare(
        `SELECT ${columns.map((column) => `"${column}"`).join(", ")} FROM ${TABLE} WHERE ${terms
          .map(() => "instr(workspace_uris, ?) > 0")
          .join(" OR ")}`
      )
      .all(...terms) as AntigravitySummaryRow[];
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a copy about to be deleted can't lose anything.
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
