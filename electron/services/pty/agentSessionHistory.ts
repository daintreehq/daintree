// eager-import-allow: reads/writes agent session history via sync fs
import { readFileSync } from "fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  resilientAtomicWriteFile,
  resilientRename,
  resilientRenameSync,
  tightenDirPermissions,
  OWNER_RW_FILE_MODE,
  OWNER_RWX_DIR_MODE,
} from "../../utils/fs.js";
import type {
  AgentSessionBookmarkMetadata,
  AgentSessionRecord,
  AgentSessionRetentionDays,
  AgentSessionTrashClose,
} from "../../../shared/types/ipc/agentSessionHistory.js";
import { rebaseAbsolutePath } from "../../../shared/utils/projectPathRelocation.js";
import { readScheduledRunRef } from "../../../shared/utils/scheduledRunProvenance.js";
import { conversationStoreFor } from "../../../shared/utils/conversationStore.js";

export type { AgentSessionRecord };

const MAX_RECORDS_PER_WORKTREE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const SESSION_HISTORY_TTL_MS = DEFAULT_RETENTION_DAYS * DAY_MS; // 30 days

export { MAX_RECORDS_PER_WORKTREE, SESSION_HISTORY_TTL_MS, DEFAULT_RETENTION_DAYS };

const HISTORY_FILENAME = "agent-session-history.json";

/**
 * Convert a retention window in days to the eviction TTL in ms. `0` (keep
 * forever) maps to `Infinity` so the age filter never drops a record — the
 * per-worktree cap is the only remaining bound. This module stays
 * electron-free: retention arrives as a plain number from the caller (read from
 * the store at the IPC/call-site layer), never read here.
 */
function retentionDaysToMs(retentionDays?: AgentSessionRetentionDays): number {
  if (retentionDays === undefined) return SESSION_HISTORY_TTL_MS;
  return retentionDays > 0 ? retentionDays * DAY_MS : Infinity;
}

function getUserDataDir(): string | null {
  return process.env.DAINTREE_USER_DATA || null;
}

export function getSessionHistoryPath(userData?: string): string | null {
  const dir = userData || getUserDataDir();
  if (!dir) return null;
  return path.join(dir, HISTORY_FILENAME);
}

// Serialize all read-modify-write cycles through a single promise chain. Every
// terminal close path can call persistAgentSession (trash expiry, IPC kill /
// gracefulKill, app quit), and during app quit several fire near-simultaneously.
// Without serialization the read-then-write would lost-update — two callers read
// the same array, each prepends its own record, and the last write drops the
// other. Chaining keeps every record. `.then(fn, fn)` runs the next write whether
// the previous resolved or rejected, so one failure can't wedge the queue.
let writeQueue: Promise<unknown> = Promise.resolve();
function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.catch(() => {});
  return run as Promise<T>;
}

// Truthiness and `typeof`, not the declared shape: the journal is a JSON file
// `normalizeRecords` admits loosely, and one hand-edited row mustn't throw.
function isLaterRunOfSameTerminal(a: AgentSessionRecord, b: AgentSessionRecord): boolean {
  const later = a.terminal;
  const earlier = b.terminal;
  if (!later || !earlier || typeof later.id !== "string" || later.id !== earlier.id) return false;
  return (
    typeof later.spawnedAt === "number" &&
    typeof earlier.spawnedAt === "number" &&
    later.spawnedAt > earlier.spawnedAt
  );
}

/**
 * Makes `winner`, the newest arrival, the later run's record (#18191): a
 * capture delayed past its successor's lands last but describes the earlier
 * launch, whose account, preset and flags a resume must not mix with the later
 * run's. The arrival keeps its place and what describes the session rather
 * than a run: its pin, and the title, run and store the later record lacks.
 */
function becomeLaterRun(winner: AgentSessionRecord, later: AgentSessionRecord): void {
  const landed = { ...winner };
  const fields = winner as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) delete fields[key];
  Object.assign(winner, later, { savedAt: landed.savedAt });
  if (landed.bookmark) winner.bookmark = landed.bookmark;
  if (!winner.title && landed.title) winner.title = landed.title;
  if (!winner.scheduledRun && landed.scheduledRun) winner.scheduledRun = landed.scheduledRun;
  if (!winner.conversationStore && landed.conversationStore) {
    winner.conversationStore = landed.conversationStore;
  }
}

function evictRecords(
  records: AgentSessionRecord[],
  now: number,
  retentionMs: number = SESSION_HISTORY_TTL_MS
): AgentSessionRecord[] {
  // Unified newest-wins dedup by sessionId, run BEFORE partitioning so a session
  // that appears as both a bookmarked and an ordinary record collapses to ONE
  // entry (partitioning first could keep two records for the same native
  // session). Records arrive newest-first (prepended on write), so the first
  // occurrence of each sessionId wins the position. A newer record that won the
  // position but lacks a bookmark INHERITS the bookmark from an older duplicate
  // — otherwise resuming a bookmarked session and re-journaling it as ordinary
  // history would silently drop the pin (the maintainer-flagged dedup hazard).
  // An explicit bookmark already on the winner is left untouched, so a
  // deliberate re-bookmark with a fresh `bookmarkedAt` still wins. Winners are
  // cloned; input records are never mutated (readers share cached arrays).
  const winners = new Map<string, AgentSessionRecord>();
  const deduped: AgentSessionRecord[] = [];
  for (const r of records) {
    if (!r.sessionId) {
      deduped.push(r);
      continue;
    }
    const existing = winners.get(r.sessionId);
    if (!existing) {
      const clone = { ...r };
      winners.set(r.sessionId, clone);
      deduped.push(clone);
    } else if (existing.agentId === r.agentId && isLaterRunOfSameTerminal(r, existing)) {
      becomeLaterRun(existing, r);
    } else if (existing.agentId === r.agentId) {
      // Carry a pin forward only within the same agent — a cross-agent sessionId
      // collision must never attach one agent's bookmark to another's record.
      if (!existing.bookmark && r.bookmark) existing.bookmark = r.bookmark;
      // A titleless winner is a session journaled from the id it was launched
      // with, which never knows its own title (#13226). An older record of the
      // same session does, so re-journaling it must not blank its name.
      if (!existing.title && r.title) existing.title = r.title;
      // The conversation a scheduled run started stays that run's when it is
      // resumed from a pane no schedule launched (#15977).
      if (!existing.scheduledRun && r.scheduledRun) existing.scheduledRun = r.scheduledRun;
      // Where the conversation is stored doesn't change with a later record of
      // it (#17087), and one journaled from a pane that no longer knew mustn't
      // lose it.
      if (!existing.conversationStore && r.conversationStore) {
        existing.conversationStore = r.conversationStore;
      }
    }
  }

  // Partition. Bookmarked records are user-pinned and exempt from BOTH the age
  // window and the per-worktree cap; only ordinary history is pruned.
  const bookmarked: AgentSessionRecord[] = [];
  const ordinary: AgentSessionRecord[] = [];
  for (const r of deduped) {
    if (r.bookmark) bookmarked.push(r);
    else ordinary.push(r);
  }

  // Age filter (ordinary only; retentionMs === Infinity ⇒ never age out)
  const fresh = ordinary.filter((r) => now - r.savedAt < retentionMs);

  // Per-worktree cap (ordinary only)
  const buckets = new Map<string, AgentSessionRecord[]>();
  for (const r of fresh) {
    const key = r.worktreeId ?? "__global__";
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = [];
      buckets.set(key, bucket);
    }
    bucket.push(r);
  }

  const result: AgentSessionRecord[] = [...bookmarked];
  for (const bucket of buckets.values()) {
    // Records are ordered newest-first (prepended on write), so slice keeps the most recent
    result.push(...bucket.slice(0, MAX_RECORDS_PER_WORKTREE));
  }

  // Maintain newest-first global order
  result.sort((a, b) => b.savedAt - a.savedAt);
  return result;
}

/** Records that carry bookmark metadata are the user's durable pins. */
function isBookmarked(r: AgentSessionRecord): boolean {
  return r.bookmark !== undefined;
}

/**
 * Thrown by {@link normalizeRecords} when a readable, well-formed JSON document
 * has a root that is not an array (e.g. `{}` or `null`). This is proven content
 * corruption — bytes that can never yield records — so it routes through the
 * same quarantine path as a `JSON.parse` `SyntaxError`, and is deliberately
 * distinct from a transient filesystem error (EACCES/EIO/EMFILE), which must
 * never trigger quarantine or an overwrite. Mirrors `GlobalFileStore.getRecipes`
 * throwing on a non-array root rather than silently degrading to `[]`.
 */
class InvalidSessionHistoryShapeError extends Error {
  constructor() {
    super("session history root is not an array");
    this.name = "InvalidSessionHistoryShapeError";
  }
}

function isMissingPathError(error: unknown): boolean {
  return (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * Proven corruption: a readable file whose bytes can never be valid journal
 * content — malformed JSON (`SyntaxError`) or a well-formed non-array root. Only
 * these are quarantined and treated as a fresh-but-empty journal. Every other
 * read failure (EACCES/EIO/EMFILE/EBUSY/…) is transient/unknown: the file may be
 * intact but temporarily unreadable, so it must NOT be quarantined or overwritten.
 */
function isCorruptionError(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof InvalidSessionHistoryShapeError;
}

/**
 * Normalize parsed journal JSON into records, dropping the legacy `snapshot`
 * key. The exit-snapshot feature (#10850/#10855) was removed; journals written
 * while it was enabled still carry a `snapshot` tail on disk. Stripping it on
 * read means no consumer can resurface removed data — and the next
 * `persistAgentSession`/`pruneAgentSessions` rewrite purges it from disk, so the
 * file self-heals without a versioned migration. Stripping here rather than at the
 * read surfaces is still what does the work: the MCP `agentSessionHistory.list`
 * action projects and parses its own result (#11539), but every other consumer of
 * this function gets the record verbatim.
 *
 * Throws {@link InvalidSessionHistoryShapeError} on a non-array root so the
 * caller can quarantine the corrupt file instead of silently overwriting it.
 */
function normalizeRecords(parsed: unknown): AgentSessionRecord[] {
  if (!Array.isArray(parsed)) {
    throw new InvalidSessionHistoryShapeError();
  }
  const records: AgentSessionRecord[] = [];
  for (const raw of parsed) {
    // Drop malformed elements (null, non-object, or missing a string sessionId)
    // rather than passing them to eviction/listing readers that assume a
    // well-formed record — a valid-JSON but garbage array (corrupt, hand-edited,
    // or a newer schema) must degrade gracefully, not crash "never errors" reads.
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof (raw as { sessionId?: unknown }).sessionId !== "string"
    ) {
      continue;
    }
    let record = raw as Record<string, unknown>;
    if ("snapshot" in record) {
      const { snapshot: _snapshot, ...rest } = record;
      record = rest;
    }
    // A run reference that doesn't read as one is no reference (#15977), so
    // the carry-forward in `evictRecords` never inherits a broken one.
    if ("scheduledRun" in record) {
      const { scheduledRun, ...rest } = record;
      const ref = readScheduledRunRef(scheduledRun);
      record = ref ? { ...rest, scheduledRun: ref } : rest;
    }
    // Kept only for the session it names (#17087), so a resume never reopens
    // another conversation's folder.
    if ("conversationStore" in record) {
      const { conversationStore, ...rest } = record;
      const store = conversationStoreFor(conversationStore, rest.sessionId as string);
      record = store ? { ...rest, conversationStore: store } : rest;
    }
    records.push(record as unknown as AgentSessionRecord);
  }
  return records;
}

// In-memory copy of the parsed journal, keyed by resolved file path. The resume
// palette calls listAgentSessionsOrThrow() -> readSessionHistoryResultSync() on
// every open, and that runs on Main's event loop. Main is the journal's only writer and
// every writer replaces the entry with the array it just persisted, so once the
// file has been read the entry IS the journal: a read never touches the disk
// again, not even to stat it. A hand edit made while the app runs is therefore
// seen only after a restart. A write that fails drops the entry, because it may
// have landed before it threw. An absent file is not cached, so a journal that
// appears where there was none (seeded by a test harness) is still found.
// Memory-only — rebuilt from disk on first read after boot.
const historyCache = new Map<string, AgentSessionRecord[]>();

/** Forget every journal read so far, as a restart would. */
export function resetSessionHistoryCacheForTesting(): void {
  historyCache.clear();
}

const writeListeners = new Set<() => void>();

/**
 * Hear every write to the journal, whichever writer made it: a capture, a
 * clear, a prune, a path rewrite, a bookmark or a Trash change. Main is the
 * journal's only writer, so this misses nothing but a hand edit on disk.
 */
export function onSessionHistoryWritten(listener: () => void): () => void {
  writeListeners.add(listener);
  return () => writeListeners.delete(listener);
}

// Every writer's last step, run inside the write queue. The cache takes the
// exact array persisted, so the next read is a hit without a disk round-trip.
async function writeJournal(filePath: string, records: AgentSessionRecord[]): Promise<void> {
  try {
    await resilientAtomicWriteFile(filePath, JSON.stringify(records, null, 2), "utf-8", {
      mode: OWNER_RW_FILE_MODE,
    });
  } catch (error) {
    historyCache.delete(filePath);
    throw error;
  }
  historyCache.set(filePath, records);
  for (const listener of [...writeListeners]) {
    try {
      listener();
    } catch {
      // A listener's failure is its own; the write has landed.
    }
  }
}

/**
 * Tri-state read outcome (per #11348 / lesson #11130 — an ambiguous read must
 * never be treated as "safe to overwrite"):
 * - `ok` with `records` — the journal was read (or is genuinely absent, or was
 *   corrupt-and-successfully-quarantined). Safe to treat as ground truth.
 * - `unreadable` — the file exists but could not be read (transient fs error,
 *   or an unrecoverable failed quarantine). A read-modify-write MUST abort on
 *   this rather than overwrite the still-present on-disk records with `[]`.
 */
type SessionHistoryReadResult =
  | { status: "ok"; records: AgentSessionRecord[] }
  | { status: "unreadable"; error: unknown };

/**
 * Best-effort archive of a corrupt journal to a timestamped sidecar, matching
 * the sibling stores (`GlobalFileStore`/`ProjectFileStore`). Returns whether the
 * rename succeeded: a FAILED quarantine must be surfaced as `unreadable` (never
 * "empty and safe to overwrite"), so the caller preserves the corrupt bytes for
 * a later retry instead of clobbering the file we failed to move aside.
 */
async function quarantineCorruptJournal(filePath: string, error: unknown): Promise<boolean> {
  console.error("[agentSessionHistory] Corrupt session journal:", error);
  try {
    const quarantinePath = `${filePath}.corrupted.${Date.now()}`;
    await resilientRename(filePath, quarantinePath);
    console.warn(`[agentSessionHistory] Corrupted session journal moved to ${quarantinePath}`);
    return true;
  } catch (renameError) {
    if (isMissingPathError(renameError)) {
      // The corrupt file is already gone — a concurrent read (listAgentSessions
      // is not queued) quarantined it, or it was removed out-of-band. There's
      // nothing left to preserve, so report success and let the caller start
      // from a fresh empty journal rather than spuriously refusing to write.
      return true;
    }
    console.error(
      "[agentSessionHistory] Failed to quarantine corrupt session journal:",
      renameError
    );
    return false;
  }
}

function quarantineCorruptJournalSync(filePath: string, error: unknown): boolean {
  console.error("[agentSessionHistory] Corrupt session journal:", error);
  try {
    const quarantinePath = `${filePath}.corrupted.${Date.now()}`;
    resilientRenameSync(filePath, quarantinePath);
    console.warn(`[agentSessionHistory] Corrupted session journal moved to ${quarantinePath}`);
    return true;
  } catch (renameError) {
    if (isMissingPathError(renameError)) {
      // Already quarantined/removed by a concurrent path — treat as handled.
      return true;
    }
    console.error(
      "[agentSessionHistory] Failed to quarantine corrupt session journal:",
      renameError
    );
    return false;
  }
}

/**
 * The error a read-modify-write raises when it refuses to overwrite a journal it
 * could not read. Rejecting (rather than silently resolving) is load-bearing:
 * `journalAgentSession` treats a resolved `persistAgentSession` as a completed
 * write — it emits `agent-session:recorded` and consumes the lifecycle ledger's
 * exactly-once reservation. A silent abort would fire that event and burn the
 * reservation despite writing nothing, blocking any retry. Rejection instead
 * rescinds the reservation and suppresses the event, so a later capture retries.
 */
function unreadableJournalError(error: unknown): Error {
  return new Error(
    "Refusing to overwrite the agent session journal: it exists but could not be read " +
      "(transient filesystem error or unrecoverable quarantine); preserving on-disk records",
    { cause: error }
  );
}

// NOTE: on a cache hit these readers return the cached array BY REFERENCE (that
// shared-instance reuse is the whole point — a copy on every read would defeat
// the cache). Callers MUST treat the result as read-only; never sort/push/splice
// it in place. The list callers (listAgentSessions, listAgentSessionsOrThrow) are
// safe: evictRecords() only reads the input and returns freshly-built arrays.
function readSessionHistoryResultSync(userData?: string): SessionHistoryReadResult {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return { status: "ok", records: [] };
  const cached = historyCache.get(filePath);
  if (cached) return { status: "ok", records: cached };
  try {
    const records = parseJournal(readFileSync(filePath, "utf8"));
    historyCache.set(filePath, records);
    return { status: "ok", records };
  } catch (error) {
    if (isMissingPathError(error)) return { status: "ok", records: [] };
    if (isCorruptionError(error)) {
      return quarantineCorruptJournalSync(filePath, error)
        ? { status: "ok", records: [] }
        : { status: "unreadable", error };
    }
    console.warn("[agentSessionHistory] Failed to read session journal:", error);
    return { status: "unreadable", error };
  }
}

function parseJournal(content: string): AgentSessionRecord[] {
  return normalizeRecords(JSON.parse(content));
}

async function readSessionHistoryResult(userData?: string): Promise<SessionHistoryReadResult> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return { status: "ok", records: [] };
  const cached = historyCache.get(filePath);
  if (cached) return { status: "ok", records: cached };
  try {
    const records = parseJournal(await readFile(filePath, "utf8"));
    historyCache.set(filePath, records);
    return { status: "ok", records };
  } catch (error) {
    if (isMissingPathError(error)) return { status: "ok", records: [] };
    if (isCorruptionError(error)) {
      return (await quarantineCorruptJournal(filePath, error))
        ? { status: "ok", records: [] }
        : { status: "unreadable", error };
    }
    console.warn("[agentSessionHistory] Failed to read session journal:", error);
    return { status: "unreadable", error };
  }
}

// Tolerant read-only consumers (listAgentSessions, listBookmarks) collapse an
// unreadable journal to `[]` — a transient failure degrades their result for
// one read without touching disk. The `agent-session:list` IPC reads through
// listAgentSessionsOrThrow instead, so its callers (the resume palette among
// them) get a failure rather than "nothing closed". The `unreadable` outcome is never
// cached, so the next read re-attempts the file. The read-modify-write paths use
// readSessionHistoryResult directly and ABORT on `unreadable`.
export function readSessionHistorySync(userData?: string): AgentSessionRecord[] {
  const result = readSessionHistoryResultSync(userData);
  return result.status === "ok" ? result.records : [];
}

// On the write queue, so its read can't straddle a write: a cold read that
// finished after a write would cache the bytes from before it, and its
// quarantine of a corrupt file could move the journal that write just made.
export async function readSessionHistory(userData?: string): Promise<AgentSessionRecord[]> {
  const result = await enqueueWrite(() => readSessionHistoryResult(userData));
  return result.status === "ok" ? result.records : [];
}

export async function persistAgentSession(
  record: Omit<AgentSessionRecord, "savedAt">,
  userData?: string,
  retentionDays?: AgentSessionRetentionDays
): Promise<AgentSessionRecord | null> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return null;

  return enqueueWrite(async () => {
    const dir = path.dirname(filePath);
    await mkdir(dir, { recursive: true, mode: OWNER_RWX_DIR_MODE });
    await tightenDirPermissions(dir);

    const now = Date.now();
    const fullRecord: AgentSessionRecord = { ...record, savedAt: now };

    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      // The journal exists but couldn't be read — overwriting now would destroy
      // the on-disk records. Abort so a later capture retries once it's readable.
      throw unreadableJournalError(existing.error);
    }
    // evictRecords carries an existing bookmark forward onto this fresh record
    // when the session was previously pinned, so re-journaling a resumed
    // bookmark never drops the pin.
    const updated = evictRecords(
      [fullRecord, ...existing.records],
      now,
      retentionDaysToMs(retentionDays)
    );

    await writeJournal(filePath, updated);
    // Return the record as it actually landed (bookmark possibly carried
    // forward) so a bookmark capture can echo the durable record to the caller.
    return updated.find((r) => r.sessionId === fullRecord.sessionId) ?? fullRecord;
  });
}

/**
 * List retained sessions, newest-first. Both filters are optional and additive:
 * omitting BOTH returns the whole retained journal, which the resume palette
 * deliberately relies on (`useAgentSessionRecords` fetches unscoped and filters
 * client-side). `projectId` was added for #11530 so an agent-facing scoped read
 * is narrowed in main rather than shipping every project's records across IPC.
 */
export function listAgentSessions(
  worktreeId?: string,
  userData?: string,
  retentionDays?: AgentSessionRetentionDays,
  projectId?: string
): AgentSessionRecord[] {
  return scopeAgentSessions(readSessionHistorySync(userData), worktreeId, retentionDays, projectId);
}

/**
 * The same list as {@link listAgentSessions}, except that a journal which exists
 * but could not be read throws instead of reading as empty. The `agent-session:list`
 * IPC uses it so the resume UI can tell "nothing closed" from "history unreadable"
 * and offer a retry. The message is fixed: it crosses IPC to MCP clients, so it
 * names no path. An absent journal is still an ordinary empty list.
 */
export function listAgentSessionsOrThrow(
  worktreeId?: string,
  userData?: string,
  retentionDays?: AgentSessionRetentionDays,
  projectId?: string
): AgentSessionRecord[] {
  const result = readSessionHistoryResultSync(userData);
  if (result.status === "unreadable") {
    throw new Error(
      "The session history couldn't be read. It's left untouched on disk, so try again.",
      { cause: result.error }
    );
  }
  return scopeAgentSessions(result.records, worktreeId, retentionDays, projectId);
}

function scopeAgentSessions(
  records: AgentSessionRecord[],
  worktreeId: string | undefined,
  retentionDays: AgentSessionRetentionDays | undefined,
  projectId: string | undefined
): AgentSessionRecord[] {
  const now = Date.now();
  const fresh = evictRecords(records, now, retentionDaysToMs(retentionDays));

  if (!worktreeId && !projectId) return fresh;
  return fresh.filter(
    (r) => (!worktreeId || r.worktreeId === worktreeId) && (!projectId || r.projectId === projectId)
  );
}

/**
 * Prune the journal to the given retention window immediately, rewriting the
 * file through the shared write queue so it can't interleave with an in-flight
 * persist. Used when the user shortens the retention setting — mirrors
 * `helpAssistant`'s `pruneAuditByRetention` so a tighter privacy window takes
 * effect at once rather than lazily on the next persist/list.
 */
export async function pruneAgentSessions(
  retentionDays: AgentSessionRetentionDays,
  userData?: string
): Promise<void> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return;

  await enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      // Don't prune to `[]` over a journal we couldn't read; abort and retry later.
      throw unreadableJournalError(existing.error);
    }
    const pruned = evictRecords(existing.records, Date.now(), retentionDaysToMs(retentionDays));
    await writeJournal(filePath, pruned);
  });
}

/**
 * Rebase the absolute `worktreeId` and `cwd` of one project's records after a
 * folder move/rename (#11282, phase 2), so a relocated project's captured agent
 * sessions stay grouped under the moved worktrees and resume in the right place.
 * Only records whose non-null `projectId` matches are touched — legacy
 * `projectId: null` records are left alone rather than guessing their owner.
 * Shares the write queue so it can't interleave with an in-flight persist, and
 * skips the disk write entirely when nothing changed.
 */
export async function rewriteAgentSessionPathsForProject(
  projectId: string,
  oldRoot: string,
  newRoot: string,
  userData?: string
): Promise<void> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath || !projectId || !oldRoot || !newRoot || oldRoot === newRoot) return;

  await enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      // Rebasing an unreadable journal would rewrite it from `[]`; abort instead.
      throw unreadableJournalError(existing.error);
    }
    let changed = false;
    const rewritten = existing.records.map((r) => {
      if (r.projectId !== projectId) return r;
      const nextWorktreeId =
        r.worktreeId !== null ? rebaseAbsolutePath(r.worktreeId, oldRoot, newRoot) : r.worktreeId;
      const nextCwd = r.cwd !== undefined ? rebaseAbsolutePath(r.cwd, oldRoot, newRoot) : r.cwd;
      if (nextWorktreeId === r.worktreeId && nextCwd === r.cwd) return r;
      changed = true;
      return { ...r, worktreeId: nextWorktreeId, cwd: nextCwd };
    });
    if (!changed) return;
    await writeJournal(filePath, rewritten);
  });
}

export async function clearAgentSessions(worktreeId?: string, userData?: string): Promise<void> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return;

  // Guard the destructive scope: ONLY an explicit `undefined` means "clear all".
  // A provided-but-empty worktreeId is a malformed scope (e.g. from the
  // unvalidated IPC/MCP boundary) — refuse it rather than let `!worktreeId`
  // silently escalate a scoped clear into wiping every worktree's history
  // (the #7880 "no silent fallback default on a destructive submit" rule).
  if (worktreeId === "") {
    throw new Error("clearAgentSessions: worktreeId must be a non-empty string or undefined");
  }

  // Share the write queue with persistAgentSession so a clear can't interleave
  // with an in-flight persist's read-modify-write and resurrect a cleared record.
  await enqueueWrite(async () => {
    // "Clear session history" spares bookmarks (#11288): they are the user's
    // durable pins and only a deliberate Delete bookmark (or a full app-data
    // reset) removes them. This applies to both the clear-all and scoped-clear
    // branches, so even clear-all must read first to discover which records are
    // bookmarked rather than blindly overwriting with `[]`.
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      // A failed read must not wipe on-disk records (all worktrees for clear-all,
      // or every other worktree for a scoped clear); abort so the journal survives.
      throw unreadableJournalError(existing.error);
    }
    const retained =
      worktreeId === undefined
        ? existing.records.filter(isBookmarked)
        : existing.records.filter((r) => r.worktreeId !== worktreeId || isBookmarked(r));
    await writeJournal(filePath, retained);
  });
}

/**
 * Pin an existing history record as a bookmark in place, keyed by `sessionId`
 * (#11288). Preserves the record's full resume data; a bookmarked record is
 * exempt from age pruning and the per-worktree cap. Re-promoting an already
 * bookmarked session updates its label but keeps the original `bookmarkedAt`.
 * Returns the promoted record, or `null` when no record with that session id
 * exists (the caller maps that to `SESSION_NOT_FOUND`). Shares the write queue.
 */
export async function promoteBookmark(
  sessionId: string,
  label: string,
  userData?: string
): Promise<AgentSessionRecord | null> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return null;

  return enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      throw unreadableJournalError(existing.error);
    }
    let promoted: AgentSessionRecord | null = null;
    const next = existing.records.map((r) => {
      // Records are newest-first and deduped by sessionId, so the first match is
      // the newest; the guard keeps a pathological duplicate from double-promoting.
      if (r.sessionId !== sessionId || promoted) return r;
      const bookmark: AgentSessionBookmarkMetadata = r.bookmark
        ? { ...r.bookmark, label }
        : { bookmarkedAt: Date.now(), label };
      promoted = { ...r, bookmark };
      return promoted;
    });
    if (!promoted) return null;
    await writeJournal(filePath, next);
    return promoted;
  });
}

/**
 * Rename a bookmark's label without touching any resume field (#11288). Only a
 * record that is already bookmarked can be renamed. Returns the renamed record,
 * or `null` when no bookmarked record with that session id exists. Shares the
 * write queue.
 */
export async function renameBookmark(
  sessionId: string,
  label: string,
  userData?: string
): Promise<AgentSessionRecord | null> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return null;

  return enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      throw unreadableJournalError(existing.error);
    }
    let renamed: AgentSessionRecord | null = null;
    const next = existing.records.map((r) => {
      if (r.sessionId !== sessionId || !r.bookmark || renamed) return r;
      renamed = { ...r, bookmark: { ...r.bookmark, label } };
      return renamed;
    });
    if (!renamed) return null;
    await writeJournal(filePath, next);
    return renamed;
  });
}

/**
 * Delete one bookmark by stripping its `bookmark` metadata and demoting the
 * record back to ordinary history (#11288). It does NOT remove the resume
 * record itself — a record promoted from history returns to history, and a
 * bookmark-and-closed record stays resumable for the normal retention window.
 * The demoted record is immediately re-evicted so a record that survived only
 * because it was pinned ages out or loses its per-worktree cap contest at once.
 * Never touches the provider transcript. Returns `true` when a bookmark was
 * removed, `false` when no bookmarked record with that session id exists (the
 * caller maps that to `SESSION_NOT_FOUND`). Shares the write queue.
 */
export async function deleteBookmark(
  sessionId: string,
  userData?: string,
  retentionDays?: AgentSessionRetentionDays
): Promise<boolean> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return false;

  return enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      throw unreadableJournalError(existing.error);
    }
    const hasTarget = existing.records.some((r) => r.sessionId === sessionId && r.bookmark);
    if (!hasTarget) return false;

    const stripped = existing.records.map((r) => {
      if (r.sessionId !== sessionId || !r.bookmark) return r;
      const { bookmark: _bookmark, ...rest } = r;
      return rest;
    });
    const now = Date.now();
    const evicted = evictRecords(stripped, now, retentionDaysToMs(retentionDays));
    await writeJournal(filePath, evicted);
    return true;
  });
}

function closesTerminal(
  record: AgentSessionRecord,
  terminal: { id: string; spawnedAt: number }
): boolean {
  return record.terminal?.id === terminal.id && record.terminal.spawnedAt === terminal.spawnedAt;
}

/**
 * Take user closes out of Canopy's Trash, each named by the terminal
 * incarnation it closed. The records stay, for the Resume Sessions palette;
 * only their trash says it was removed. Returns how many it took out. Shares
 * the write queue.
 */
export async function removeFromCanopyTrash(
  terminals: ReadonlyArray<{ id: string; spawnedAt: number }>,
  userData?: string
): Promise<number> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath || terminals.length === 0) return 0;

  return enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      throw unreadableJournalError(existing.error);
    }
    const now = Date.now();
    let removed = 0;
    const next = existing.records.map((r) => {
      const trash = r.trash;
      if (!trash || trash.removedAt !== undefined) return r;
      if (!terminals.some((terminal) => closesTerminal(r, terminal))) return r;
      removed += 1;
      return { ...r, trash: { ...trash, removedAt: now } };
    });
    if (removed === 0) return 0;
    await writeJournal(filePath, next);
    return removed;
  });
}

/**
 * The user closed a pane whose session was journaled before its close: the
 * agent had already quit, or its own exit capture beat the close's. That
 * record becomes the close, so Canopy's Trash keeps the run. Only the
 * incarnation's newest record, and only one no close has claimed. Returns
 * whether one was. Shares the write queue.
 */
export async function adoptCanopyTrashClose(
  terminal: { id: string; spawnedAt: number },
  trash: AgentSessionTrashClose,
  userData?: string
): Promise<boolean> {
  const filePath = getSessionHistoryPath(userData);
  if (!filePath) return false;

  return enqueueWrite(async () => {
    const existing = await readSessionHistoryResult(userData);
    if (existing.status === "unreadable") {
      throw unreadableJournalError(existing.error);
    }
    const index = existing.records.findIndex((r) => closesTerminal(r, terminal));
    const record = index === -1 ? undefined : existing.records[index];
    if (!record || record.trash) return false;
    const next = [...existing.records];
    next[index] = { ...record, closedBy: "user", trash };
    await writeJournal(filePath, next);
    return true;
  });
}

/**
 * List the user's bookmarks, newest-first by `bookmarkedAt` (#11288). Read-only
 * and project-scoped when `projectId` is supplied. Runs eviction so the result
 * is deduped and any carried-forward bookmark is reflected; bookmarks are exempt
 * from pruning, so retention has no effect here. Never errors — returns `[]`
 * when the journal is empty or unreadable.
 */
export function listBookmarks(projectId?: string, userData?: string): AgentSessionRecord[] {
  const records = readSessionHistorySync(userData);
  const evicted = evictRecords(records, Date.now());
  const bookmarks = evicted.filter(isBookmarked);
  const scoped = projectId ? bookmarks.filter((r) => r.projectId === projectId) : bookmarks;
  return scoped.sort((a, b) => (b.bookmark?.bookmarkedAt ?? 0) - (a.bookmark?.bookmarkedAt ?? 0));
}
