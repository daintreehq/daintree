import { copyFile, lstat, mkdtemp, open, rm } from "fs/promises";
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
/** Rows read at most, newest first: far past what a picker shows, short of what stalls main. */
const ROWS_MAX = 500;
const TITLE_MAX_CHARS = 1024;
/** The WAL header: its checkpoint sequence and salts change whenever agy restarts the log. */
const WAL_HEADER_BYTES = 32;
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

export interface AntigravitySummaries {
  /** Newest first. */
  rows: AntigravitySummaryRow[];
  /** Older matching rows exist past the ones read. */
  more: boolean;
}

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
  /** The leading bytes, for a file whose header says more than its size and time. */
  head: string;
}

/**
 * The file's size, time and first `headBytes`, null when it isn't there;
 * anything but a file throws.
 */
async function stamp(filePath: string, headBytes = 0): Promise<FileStamp | null> {
  try {
    const stats = await lstat(filePath);
    // A symlink planted in agy's folder is not a store this follows.
    if (!stats.isFile()) throw new Error(`${path.basename(filePath)} is not a file`);
    let head = "";
    if (headBytes > 0) {
      const handle = await open(filePath, "r");
      try {
        const buffer = Buffer.alloc(headBytes);
        const { bytesRead } = await handle.read(buffer, 0, headBytes, 0);
        head = buffer.subarray(0, bytesRead).toString("hex");
      } finally {
        await handle.close();
      }
    }
    return { size: stats.size, mtimeMs: stats.mtimeMs, head };
  } catch (error) {
    if (isAbsent(error)) return null;
    throw error;
  }
}

const sameStamp = (a: FileStamp | null, b: FileStamp | null) =>
  a === b ||
  (a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs && a.head === b.head);

/**
 * Copies the store and its WAL to `copyPath` while neither changes. False when
 * there is no store; throws when it never held still or can't be copied.
 *
 * A checkpoint mid-copy leaves the copied WAL still holding every page it
 * moved, so the pair stays consistent; only restarting the log can tear it,
 * and that rewrites the WAL header's salts even when the file's size and a
 * coarse modification time stay put.
 */
async function snapshotStore(storePath: string, copyPath: string): Promise<boolean> {
  const walPath = `${storePath}-wal`;
  const stamps = () => Promise.all([stamp(storePath), stamp(walPath, WAL_HEADER_BYTES)]);
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    const [store, wal] = await stamps();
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
    const [storeAfter, walAfter] = await stamps();
    if (sameStamp(store, storeAfter) && sameStamp(wal, walAfter)) return true;
  }
  throw new Error("The summary store kept changing while it was copied");
}

const inFlight = new Map<string, Promise<AntigravitySummaries | null>>();

/**
 * The newest rows whose `workspace_uris` mention any of `terms` (folder names,
 * which percent-encoding leaves alone), or null when agy has no store here.
 * Throws when the store exists but can't be read. Asked again while a read is
 * under way, it answers with that read rather than copying the store twice.
 */
export function readAntigravitySummaries(
  terms: readonly string[],
  storePath: string = defaultAntigravitySummaryStore()
): Promise<AntigravitySummaries | null> {
  const key = JSON.stringify([storePath, [...terms].sort()]);
  const running = inFlight.get(key);
  if (running) return running;
  const read = readSummaries(terms, storePath).finally(() => inFlight.delete(key));
  inFlight.set(key, read);
  return read;
}

async function readSummaries(
  terms: readonly string[],
  storePath: string
): Promise<AntigravitySummaries | null> {
  if (terms.length === 0) return { rows: [], more: false };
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
    const columns = WANTED_COLUMNS.filter((column) => present.has(column)).map((column) =>
      column === "title" ? `substr("title", 1, ${TITLE_MAX_CHARS}) AS "title"` : `"${column}"`
    );
    // Case folded: a Windows path matches whatever case agy recorded it in.
    const filters = [
      `(${terms.map(() => "instr(lower(workspace_uris), lower(?)) > 0").join(" OR ")})`,
    ];
    // Subagents are left out here, not after the bound, so a burst of them
    // can't push a lane's own conversations out of the rows read.
    if (present.has("parent_conversation_id")) {
      filters.push(`trim(coalesce(CAST("parent_conversation_id" AS TEXT), '')) = ''`);
    }
    if (present.has("nesting_depth")) {
      filters.push(`coalesce(CAST("nesting_depth" AS INTEGER), 0) <= 0`);
    }
    const where = filters.join(" AND ");
    const order = present.has("last_modified_time") ? `ORDER BY "last_modified_time" DESC` : "";
    const rows = db
      .prepare(`SELECT ${columns.join(", ")} FROM ${TABLE} WHERE ${where} ${order} LIMIT ?`)
      .all(...terms, ROWS_MAX + 1) as AntigravitySummaryRow[];
    return { rows: rows.slice(0, ROWS_MAX), more: rows.length > ROWS_MAX };
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a copy about to be deleted can't lose anything.
    }
    // Retried: a Windows scanner holding the copy open would strand it.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
