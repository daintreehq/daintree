// eager-import-allow: reads/writes terminal session snapshots via sync fs
import { readFileSync, statSync, unlinkSync, mkdirSync } from "fs";
import { mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import {
  resilientAtomicWriteFile,
  resilientAtomicWriteFileIf,
  resilientAtomicWriteFileSync,
  syncFileSync,
  syncParentDirectorySync,
  tightenDirPermissions,
  tightenDirPermissionsSync,
  OWNER_RW_FILE_MODE,
  OWNER_RWX_DIR_MODE,
} from "../../utils/fs.js";
import path from "node:path";
import { headlessMirrorScheduler } from "./HeadlessMirrorScheduler.js";
import type { Terminal as HeadlessTerminalType, IMarker } from "@xterm/headless";
import type {
  SerializedTerminalSnapshot,
  TerminalGeometry,
} from "../../../shared/types/terminal.js";
import { isUsableTerminalGeometry } from "../../../shared/types/terminal.js";
import { isScreenNeverSaved } from "../../../shared/config/terminalScreenPersistence.js";
import { withoutCursorAfterScrollRegion } from "./analysis/snapshotCursor.js";

export interface RestoreResult {
  restored: boolean;
  bannerStartMarker: IMarker | null;
  bannerEndMarker: IMarker | null;
}

export const TERMINAL_SESSION_PERSISTENCE_ENABLED: boolean =
  process.env.DAINTREE_TERMINAL_SESSION_PERSISTENCE !== "0";
export const SESSION_SNAPSHOT_DEBOUNCE_MS = 5000;
export const SESSION_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;

// Defence-in-depth reset before replaying a serialized snapshot. DECSTR (\x1b[!p)
// clears DEC private modes the parser holds (e.g. bracketed paste 2004, focus
// events 1004) without touching scrollback. The Kitty keyboard pop (\x1b[=0u) and
// DECSCUSR default (\x1b[0 q) cover the cursor and Kitty state, which neither
// DECSTR nor the serialize addon track. The serialize addon already replays the
// mouse-tracking and bracketed-paste modes that were active when the snapshot was
// taken, so the preamble's role is to clear whatever drift accumulated in the
// parser before the replay reapplies the captured state.
export const RESTORE_PARSER_RESET_PREAMBLE = "\x1b[!p\x1b[=0u\x1b[0 q";

let sessionPersistSuppressed = false;

export function setSessionPersistSuppressed(v: boolean): void {
  sessionPersistSuppressed = v;
}

export function isSessionPersistSuppressed(): boolean {
  return sessionPersistSuppressed;
}

export const SESSION_EVICTION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SESSION_EVICTION_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const EVICTION_TTL_BUFFER_MS = 30_000; // 30s clock-skew safety buffer
const STAT_CHUNK_SIZE = 10;
// Grace period before sweeping orphaned atomic-write `.tmp` files. The atomic
// write retry budget is 10s; 5min gives generous headroom while still reclaiming
// crash artifacts on the next eviction sweep.
const TMP_ORPHAN_TTL_MS = 5 * 60 * 1000;

const SESSION_HEADER_V1 = "DAINTREE_SESSION_v1\n";
const SESSION_HEADER = "DAINTREE_SESSION_v2\n";
const SESSION_HEADER_BYTES = Buffer.byteLength(SESSION_HEADER, "utf8");
// v2 adds a `<cols>x<rows>\n` line after the version line. The writer only ever
// emits a geometry the reader accepts (four digits per dimension
// is already past MAX_TERMINAL_GRID_DIMENSION), so this bounds the whole
// preamble for the size gate.
const SESSION_GEOMETRY_LINE_MAX_BYTES = "9999x9999\n".length;
const SESSION_PREAMBLE_MAX_BYTES = SESSION_HEADER_BYTES + SESSION_GEOMETRY_LINE_MAX_BYTES;
const VERSION_PREFIX = "DAINTREE_SESSION_";

/**
 * A parsed session file: the replayable payload plus the grid it was captured
 * at, when the file records one (#11552).
 *
 * `geometry` is null for v1 and headerless legacy files — those predate the
 * contract and are replayed verbatim, exactly as before. A v2 file whose
 * geometry line is unusable degrades to the SAME null: an unreadable grid costs
 * the alignment, never the scrollback, because replaying without alignment is
 * exactly what v1 did while dropping the file loses a session outright. Only a
 * v2 file with no geometry line at all is rejected — the writer always emits
 * one, so its absence means the preamble is truncated and there is no way to
 * tell where the payload starts (nor, at that length, any payload to save).
 */
interface ParsedSessionFile {
  content: string;
  geometry: TerminalGeometry | null;
}

function extractSessionContent(raw: string): ParsedSessionFile | null {
  if (!raw) return { content: raw, geometry: null };

  if (raw.startsWith(SESSION_HEADER)) {
    const rest = raw.slice(SESSION_HEADER_BYTES);
    const newlineIndex = rest.indexOf("\n");
    if (newlineIndex === -1) {
      console.warn(`[terminalSessionPersistence] v2 session file has no geometry line, rejecting`);
      return null;
    }
    const geometry = parseGeometryLine(rest.slice(0, newlineIndex));
    if (!geometry) {
      console.warn(
        `[terminalSessionPersistence] v2 session file has an unusable geometry line; ` +
          `replaying the session without width alignment`
      );
    }
    return { content: rest.slice(newlineIndex + 1), geometry };
  }

  if (raw.startsWith(SESSION_HEADER_V1)) {
    return { content: raw.slice(Buffer.byteLength(SESSION_HEADER_V1, "utf8")), geometry: null };
  }

  if (raw.startsWith(VERSION_PREFIX)) {
    console.warn(`[terminalSessionPersistence] Unknown session file version, rejecting restore`);
    return null;
  }

  // A truncated write that only got as far as a prefix of the version marker
  // is not payload — reject rather than replaying "DAINTREE_SES" as content.
  if (raw.length < VERSION_PREFIX.length && VERSION_PREFIX.startsWith(raw)) {
    return null;
  }

  return { content: raw, geometry: null };
}

// Digit count is deliberately unbounded here: `isUsableTerminalGeometry` is
// the single bound both ends of this format agree on, and a second, tighter one
// in the regex is how a grid the writer could emit came back unreadable.
//
// A COLLAPSED header is refused because the files written before #12442 are
// still on disk: five of the reporter's seven snapshots recorded a 2x1 capture
// grid, and a header the reader honours parks the mirror — and, via the
// renderer's own alignment, xterm — on that grid at every restore. Refusing it
// degrades the file to the v1 meaning, "no capture geometry", so the scrollback
// still replays and nothing adopts a grid no pane ever had.
//
// Only the collapse floor, though. A capture grid is not an estimate of
// anything: it is the width the serialized bytes were ENCODED at, and
// SerializeAddon's wrap markers only decode against it. Refusing a small but
// real capture would replay those bytes at the wrong width and bake broken line
// breaks into the buffer — the #11552 damage, caused by the guard meant to
// prevent damage.
function parseGeometryLine(line: string): TerminalGeometry | null {
  const match = /^(\d+)x(\d+)$/.exec(line);
  if (!match) return null;
  const geometry = { cols: Number(match[1]), rows: Number(match[2]) };
  return isUsableTerminalGeometry(geometry) ? geometry : null;
}

/**
 * Serialize a snapshot to the on-disk session format.
 *
 * A grid the reader would refuse is written as v1 — the format that already
 * means "no capture geometry" — rather than as a v2 file the next restore would
 * choke on. Both ends therefore agree on exactly one bound
 * (`isUsableTerminalGeometry`), and an unrepresentable grid costs the width
 * alignment while the scrollback still comes back.
 *
 * The payload is kept either way. Geometry and data are indivisible — a header
 * has to describe the exact bytes beneath it — so a collapsed mirror's capture
 * cannot be relabelled with a healthier grid; dropping the header is the only
 * honest option, and it is the one v1 already means.
 */
function formatSessionFile(snapshot: SerializedTerminalSnapshot): string {
  if (!isUsableTerminalGeometry({ cols: snapshot.cols, rows: snapshot.rows })) {
    return `${SESSION_HEADER_V1}${snapshot.data}`;
  }
  return `${SESSION_HEADER}${snapshot.cols}x${snapshot.rows}\n${snapshot.data}`;
}

/**
 * `DAINTREE_USER_DATA` is set only in the environment of forked utility
 * processes. A caller in main must pass `app.getPath("userData")`, or this
 * returns `null` and whatever it was about to do silently does nothing (#18555).
 */
export function getSessionDir(userData?: string): string | null {
  const root = userData || process.env.DAINTREE_USER_DATA;
  if (!root) return null;
  return path.join(root, "terminal-sessions");
}

function normalizeTerminalId(id: string): string | null {
  const trimmed = id.trim();
  if (!trimmed) return null;
  if (
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    path.isAbsolute(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function getSessionPath(id: string): string | null {
  const dir = getSessionDir();
  if (!dir) return null;
  const safeId = normalizeTerminalId(id);
  if (!safeId) return null;
  return path.join(dir, `${safeId}.restore`);
}

const NULL_RESTORE: RestoreResult = {
  restored: false,
  bannerStartMarker: null,
  bannerEndMarker: null,
};

function formatRestoreTimestamp(mtimeMs: number): string {
  const d = new Date(mtimeMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ReplayWindow {
  /** The grid this mirror must end up on once the replay has parsed. */
  target: TerminalGeometry;
}

/**
 * Mirrors with a session replay in flight, and the grid each owes its owner
 * when the replay lands. Keyed by the mirror itself rather than by terminal id
 * so a disposed mirror takes its window with it — the close is driven by an
 * xterm write callback, which a disposal silently cancels.
 */
const replayWindows = new WeakMap<HeadlessTerminalType, ReplayWindow>();

/**
 * The one way to resize a headless mirror (#11552).
 *
 * While a session replay is in flight the mirror is deliberately parked at the
 * snapshot's capture grid so SerializeAddon's wrap encoding decodes the way it
 * was written. A resize applied now would lay the rest of the payload out at
 * the wrong width AND be reverted by the reflow that ends the replay — leaving
 * the mirror on a grid the PTY has already moved off, with nothing to re-sync
 * it (`TerminalProcess.resize` early-returns once the pty dims match). Record
 * the intent instead: it becomes the grid the replay reflows to, so the newest
 * resize wins rather than losing to a value pinned before it arrived.
 *
 * Returns true when the mirror was resized now, false when the resize was
 * parked for the in-flight replay.
 */
export function resizeMirror(
  headlessTerminal: HeadlessTerminalType,
  cols: number,
  rows: number
): boolean {
  const window = replayWindows.get(headlessTerminal);
  if (window) {
    window.target = { cols, rows };
    return false;
  }
  headlessTerminal.resize(cols, rows);
  return true;
}

/**
 * Whether this mirror still owes a resize to reach `cols`x`rows` (#11719).
 *
 * The live grid alone is not the answer. While a replay window is open the
 * mirror is parked at the capture grid and the resize that matters is the
 * PARKED TARGET — the geometry the replay will reflow to when it lands. A
 * mirror whose visible grid happens to match while its parked target is stale
 * is about to diverge, so it needs the re-assert just as much as one whose
 * grid is already wrong.
 *
 * Lives here rather than at the call sites so `replayWindows` stays private.
 */
export function mirrorNeedsResize(
  headlessTerminal: HeadlessTerminalType,
  cols: number,
  rows: number
): boolean {
  const window = replayWindows.get(headlessTerminal);
  if (window) {
    return window.target.cols !== cols || window.target.rows !== rows;
  }
  return headlessTerminal.cols !== cols || headlessTerminal.rows !== rows;
}

/**
 * Whether a session replay currently owns this mirror's grid.
 *
 * Callers need this to tell a mirror that has DRIFTED off the PTY grid from one
 * deliberately parked on a capture grid: the parked mirror's live geometry is
 * expected to disagree, and treating that as divergence produces a false report
 * out of healthy behaviour. It also marks the resizes that will only record an
 * intent, so callers can skip work that only pays off for a resize applying now.
 */
export function mirrorReplayInFlight(headlessTerminal: HeadlessTerminalType): boolean {
  return replayWindows.has(headlessTerminal);
}

/**
 * Whether a session replay holds this mirror on a grid other than the one it
 * will return to, so what the mirror reports about its grid and cursor is not
 * what the PTY's views see (#18364).
 */
export function mirrorParkedOffGrid(headlessTerminal: HeadlessTerminalType): boolean {
  const target =
    replayWindows.get(headlessTerminal)?.target ?? closingReplays.get(headlessTerminal);
  return (
    target !== undefined &&
    (target.cols !== headlessTerminal.cols || target.rows !== headlessTerminal.rows)
  );
}

// The grid a closing replay is resizing to. xterm parses queued writes before a
// resize applies, so output can still be parsed on the parked grid after the
// window has closed.
const closingReplays = new WeakMap<HeadlessTerminalType, { cols: number; rows: number }>();

/**
 * Park `headlessTerminal` on the grid a snapshot was captured at for the
 * duration of its replay, remembering the grid to return to.
 *
 * The window opens even when there is nothing to align to (a v1/legacy file, or
 * a capture grid that already matches): a resize landing mid-replay would
 * garble the unparsed tail whatever the capture width was, and with the window
 * open it is applied once the payload is down instead. Legacy payloads still
 * replay verbatim, exactly as they did before — no worse than the status quo
 * and strictly better than dropping the session.
 */
function openReplayWindow(
  headlessTerminal: HeadlessTerminalType,
  captureGeometry: TerminalGeometry | null
): void {
  replayWindows.set(headlessTerminal, {
    target: { cols: headlessTerminal.cols, rows: headlessTerminal.rows },
  });
  if (!captureGeometry) return;
  if (
    captureGeometry.cols === headlessTerminal.cols &&
    captureGeometry.rows === headlessTerminal.rows
  ) {
    return;
  }
  headlessTerminal.resize(captureGeometry.cols, captureGeometry.rows);
}

/**
 * Close the replay window and put the mirror on the grid it owes: the one it
 * had when the window opened, or whichever resize landed while it was open.
 * Idempotent, and a no-op when the grid already matches.
 */
function closeReplayWindow(headlessTerminal: HeadlessTerminalType): void {
  const window = replayWindows.get(headlessTerminal);
  if (!window) return;
  replayWindows.delete(headlessTerminal);
  const { cols, rows } = window.target;
  if (cols === headlessTerminal.cols && rows === headlessTerminal.rows) return;

  // xterm leaves the cursor's own wrapped group unreflowed unless
  // `reflowCursorLine` is on, so normalizing to a narrower grid would TRUNCATE
  // that row's tail rather than wrap it. Enable it for this one corrective
  // resize and put the configured value straight back — the option is a
  // live-typing ergonomic, not something to change globally.
  const previous = headlessTerminal.options.reflowCursorLine;
  headlessTerminal.options.reflowCursorLine = true;
  closingReplays.set(headlessTerminal, { cols, rows });
  try {
    headlessTerminal.resize(cols, rows);
  } catch (error) {
    console.warn(`[terminalSessionPersistence] Failed to restore session geometry:`, error);
  } finally {
    closingReplays.delete(headlessTerminal);
    headlessTerminal.options.reflowCursorLine = previous;
  }
}

/** Queue the window close behind everything the replay put in flight. */
function scheduleReplayWindowClose(
  headlessTerminal: HeadlessTerminalType,
  terminalId: string
): void {
  // Order the reflow behind anything the mirror scheduler is holding for this
  // terminal, not just behind our own writes. Live PTY chunks reach the mirror
  // through that queue with no gate of their own, and resizing while xterm
  // still has queued entries makes its flushSync re-parse from the head of the
  // write buffer — the same duplication this fix exists to prevent. With no
  // queue registered (the usual cold-start case) flush() degrades to a plain
  // sentinel write.
  headlessMirrorScheduler.flush(terminalId, headlessTerminal, () => {
    // Hop out of the write callback before resizing: it runs inside xterm's
    // parser drain, and changing the grid there re-applies the chunk being
    // drained against the new geometry (a 4-cell write comes back as 8). A
    // microtask lands after the drain and before any live PTY output.
    queueMicrotask(() => closeReplayWindow(headlessTerminal));
  });
}

/**
 * A session file read and validated off disk, ready to replay into a mirror.
 * Reading consumes the terminal's hibernation marker, so a payload is applied
 * once or dropped.
 */
export interface SessionRestorePayload {
  content: string;
  captureGeometry: TerminalGeometry | null;
  mtimeMs: number;
  wasHibernated: boolean;
}

function sessionFileTooLarge(terminalId: string, size: number): boolean {
  if (size <= SESSION_SNAPSHOT_MAX_BYTES + SESSION_PREAMBLE_MAX_BYTES) return false;
  console.warn(
    `[terminalSessionPersistence] Session snapshot too large for ${terminalId} (${size} bytes), skipping restore`
  );
  return true;
}

function parseSessionRead(terminalId: string, raw: string): ParsedSessionFile | null {
  const parsed = extractSessionContent(raw);
  if (parsed === null) return null;
  if (Buffer.byteLength(parsed.content, "utf8") > SESSION_SNAPSHOT_MAX_BYTES) {
    // Belt-and-suspenders: file may have grown between the stat and the read.
    console.warn(
      `[terminalSessionPersistence] Session snapshot grew past size limit for ${terminalId}, skipping restore`
    );
    return null;
  }
  return parsed;
}

function warnRestoreFailure(terminalId: string, error: unknown): void {
  // Stat→read race: file vanished between size gate and read. Treat as the
  // normal "no prior session" path rather than logging restore noise.
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
  console.warn(`[terminalSessionPersistence] Failed to restore session for ${terminalId}:`, error);
}

// The marker only picks the banner's wording, so failing to consume it must
// not cost the scrollback it labels.
function warnMarkerFailure(terminalId: string, error: unknown): void {
  console.warn(
    `[terminalSessionPersistence] Failed to consume the hibernation marker for ${terminalId}:`,
    error
  );
}

/**
 * Read a terminal's session file without blocking the calling thread, for
 * {@link applySessionRestore}. Null when there is nothing usable to replay.
 */
export async function readSessionRestore(
  terminalId: string
): Promise<SessionRestorePayload | null> {
  const sessionPath = getSessionPath(terminalId);
  if (!sessionPath) return null;
  try {
    const { size, mtimeMs } = await stat(sessionPath);
    if (sessionFileTooLarge(terminalId, size)) return null;
    const parsed = parseSessionRead(terminalId, await readFile(sessionPath, "utf8"));
    if (parsed === null) return null;
    let wasHibernated = false;
    try {
      wasHibernated = await takeHibernatedMarker(terminalId);
    } catch (error) {
      warnMarkerFailure(terminalId, error);
    }
    return { content: parsed.content, captureGeometry: parsed.geometry, mtimeMs, wasHibernated };
  } catch (error) {
    warnRestoreFailure(terminalId, error);
    return null;
  }
}

function readSessionRestoreSync(terminalId: string): SessionRestorePayload | null {
  const sessionPath = getSessionPath(terminalId);
  if (!sessionPath) return null;
  try {
    const { size, mtimeMs } = statSync(sessionPath);
    if (sessionFileTooLarge(terminalId, size)) return null;
    const parsed = parseSessionRead(terminalId, readFileSync(sessionPath, "utf8"));
    if (parsed === null) return null;
    let wasHibernated = false;
    try {
      wasHibernated = readAndDeleteHibernatedMarker(terminalId);
    } catch (error) {
      warnMarkerFailure(terminalId, error);
    }
    return { content: parsed.content, captureGeometry: parsed.geometry, mtimeMs, wasHibernated };
  } catch (error) {
    warnRestoreFailure(terminalId, error);
    return null;
  }
}

/** Replay a session read by {@link readSessionRestore} into a fresh mirror. */
export function applySessionRestore(
  headlessTerminal: HeadlessTerminalType,
  terminalId: string,
  payload: SessionRestorePayload
): RestoreResult {
  const { content, captureGeometry, mtimeMs, wasHibernated } = payload;
  try {
    // Replay at the grid the snapshot was captured on, then reflow to the grid
    // this mirror owes its owner (#11552). The mirror is brand new and empty
    // here, so aligning it up front costs nothing — and it must happen BEFORE
    // the writes, because xterm parses asynchronously: content queued now is
    // laid out at whatever cols the terminal has when the parser drains.
    openReplayWindow(headlessTerminal, captureGeometry);

    headlessTerminal.write(RESTORE_PARSER_RESET_PREAMBLE);
    headlessTerminal.write(withoutCursorAfterScrollRegion(content));

    const wasInAlternateScreen = headlessTerminal.buffer.active.type === "alternate";
    if (wasInAlternateScreen) {
      headlessTerminal.write("\x1b[?1049l");
    }

    const ts = mtimeMs ? formatRestoreTimestamp(mtimeMs) : "";
    let label: string;
    if (wasHibernated) {
      // Neutral wording: the marker is a bare flag with no room for a reason,
      // and the same one is written by a user-initiated sleep, by the idle
      // sweep, and by a relocation that keeps the project open. "Auto-hibernated"
      // read as a lie for the deliberate case, and naming the project's state
      // would be wrong for the relocation one — so the copy names what actually
      // happened to this terminal.
      label = wasInAlternateScreen
        ? `─── Restored · ${ts} · session was preserved while the terminal was stopped ───`
        : `─── Session restored · ${ts} · preserved while the terminal was stopped ───`;
    } else {
      label = wasInAlternateScreen
        ? `─── Restored · ${ts} · previous session was in a full-screen app ───`
        : `─── Session restored · ${ts} ───`;
    }

    headlessTerminal.write("\r\n");
    const bannerStartMarker = headlessTerminal.registerMarker(0) ?? null;
    headlessTerminal.write(`\x1b[2m\x1b[38;5;240m${label}\x1b[0m\r\n`);
    const bannerEndMarker = headlessTerminal.registerMarker(0) ?? null;

    if (process.platform === "win32") {
      // ConPTY's first frame clears its entire empty console with absolute
      // cursor moves. Keep the old session above that viewport, including
      // when replay closes onto a taller live grid, then give ConPTY its origin.
      const liveRows = replayWindows.get(headlessTerminal)?.target.rows ?? headlessTerminal.rows;
      headlessTerminal.write("\r\n".repeat(Math.max(headlessTerminal.rows, liveRows)) + "\x1b[H");
    }

    // Queued behind the replay so it runs once the parser has laid the content
    // out at the capture grid. Live PTY output written after this point queues
    // behind the callback and therefore parses at the restored geometry.
    scheduleReplayWindowClose(headlessTerminal, terminalId);

    return { restored: true, bannerStartMarker, bannerEndMarker };
  } catch (error) {
    // A replay that died mid-flight still owns the grid and the resize gate —
    // close the window here or every later resize parks into a window nothing
    // will ever drain.
    closeReplayWindow(headlessTerminal);
    warnRestoreFailure(terminalId, error);
    return NULL_RESTORE;
  }
}

/**
 * Read and replay in one synchronous step, for a caller with no way to hold
 * live output back while an async read is in flight.
 */
export function restoreSessionFromFile(
  headlessTerminal: HeadlessTerminalType,
  terminalId: string
): RestoreResult {
  const payload = readSessionRestoreSync(terminalId);
  return payload ? applySessionRestore(headlessTerminal, terminalId, payload) : NULL_RESTORE;
}

export function persistSessionSnapshotSync(
  terminalId: string,
  snapshot: SerializedTerminalSnapshot
): void {
  // Every writer of a screen ends here, so this is the gate that holds for all of them.
  if (isScreenNeverSaved(terminalId)) return;
  const sessionPath = getSessionPath(terminalId);
  const dir = getSessionDir();
  if (!sessionPath || !dir) return;
  const bytes = Buffer.byteLength(snapshot.data, "utf8");
  if (bytes > SESSION_SNAPSHOT_MAX_BYTES) {
    console.warn(
      `[terminalSessionPersistence] Snapshot for ${terminalId} exceeds cap (${bytes} > ${SESSION_SNAPSHOT_MAX_BYTES} bytes); skipping persist`
    );
    return;
  }

  mkdirSync(dir, { recursive: true, mode: OWNER_RWX_DIR_MODE });
  tightenDirPermissionsSync(dir);
  resilientAtomicWriteFileSync(sessionPath, formatSessionFile(snapshot), "utf8", {
    mode: OWNER_RW_FILE_MODE,
    // At the rename, in the same tick: the directory fsync after it can still
    // throw with this screen in place, and an older async write must not then
    // cover it. A failure before the rename leaves that older write standing.
    onCommitted: () => {
      pendingSessionWrites.delete(sessionPath);
      backgroundSessionWrites.delete(sessionPath);
    },
  });
}

// Session files whose newest write skipped its flushes, so shutdown can flush
// them instead of rewriting them. Paths only: a multi-MB screen is never held.
const backgroundSessionWrites = new Set<string>();

/**
 * The right to commit the next async write of one session file. Identity is
 * the token: a later writer replaces the map entry and a delete clears it, and
 * a write whose claim is no longer the entry drops its temp file instead of
 * landing over a newer screen or bringing a deleted session back (#16806).
 */
export interface SessionWriteClaim {
  readonly terminalId: string;
  readonly sessionPath: string;
  // Set once the payload is known, so pty-host teardown can still land it.
  snapshot: SerializedTerminalSnapshot | null;
  // The payload of the in-flight write this claim superseded, landed in its
  // place if this claim ends up writing nothing.
  fallback: SerializedTerminalSnapshot | null;
}

// Keyed by path, not id: ids are trimmed on the way to a path, so two
// spellings can name one file. Holds only claims not yet written.
const pendingSessionWrites = new Map<string, SessionWriteClaim>();

/**
 * Claim the next write of a terminal's session file ahead of having its
 * payload, superseding any async write already in flight for it. Null when the
 * terminal's screen is never saved. Hand the claim to
 * {@link persistSessionSnapshotAsync}, or to {@link releaseSessionWrite} if no
 * write follows.
 */
export function claimSessionWrite(terminalId: string): SessionWriteClaim | null {
  if (isScreenNeverSaved(terminalId)) return null;
  const sessionPath = getSessionPath(terminalId);
  if (!sessionPath) return null;
  const previous = pendingSessionWrites.get(sessionPath);
  const claim: SessionWriteClaim = {
    terminalId,
    sessionPath,
    snapshot: null,
    fallback: previous?.snapshot ?? previous?.fallback ?? null,
  };
  pendingSessionWrites.set(sessionPath, claim);
  return claim;
}

/**
 * Give up a claim whose own write will not happen. When it superseded a write
 * still in flight, that write's payload lands under this claim instead, so a
 * claim taken ahead of a capture that then fails, or comes out over the cap,
 * costs the file nothing.
 */
export function releaseSessionWrite(claim: SessionWriteClaim): void {
  if (!holdsSessionWrite(claim)) return;
  const fallback =
    claim.snapshot === null && TERMINAL_SESSION_PERSISTENCE_ENABLED && !isSessionPersistSuppressed()
      ? claim.fallback
      : null;
  claim.fallback = null;
  if (fallback) {
    persistSessionSnapshotAsync(claim.terminalId, fallback, claim).catch(() => {
      // best-effort only
    });
    return;
  }
  pendingSessionWrites.delete(claim.sessionPath);
}

function holdsSessionWrite(claim: SessionWriteClaim): boolean {
  return pendingSessionWrites.get(claim.sessionPath) === claim;
}

function dropSessionWrite(claim: SessionWriteClaim): void {
  if (holdsSessionWrite(claim)) pendingSessionWrites.delete(claim.sessionPath);
}

/**
 * Write a snapshot off the event loop. Without `claim` the write claims the
 * file when it is called; with one it writes only if that claim still stands.
 * Either way it commits only while nothing newer has claimed, written or
 * deleted the file since.
 *
 * `durable: false` is for the periodic rewrites of a running terminal: it
 * skips both fsyncs, and {@link flushPendingSessionWritesSync} flushes the
 * file at shutdown instead.
 */
export async function persistSessionSnapshotAsync(
  terminalId: string,
  snapshot: SerializedTerminalSnapshot,
  claim?: SessionWriteClaim,
  options?: { durable?: boolean }
): Promise<void> {
  if (claim) {
    if (!holdsSessionWrite(claim)) return;
  } else if (isScreenNeverSaved(terminalId) || !getSessionPath(terminalId)) {
    return;
  }
  const bytes = Buffer.byteLength(snapshot.data, "utf8");
  if (bytes > SESSION_SNAPSHOT_MAX_BYTES) {
    console.warn(
      `[terminalSessionPersistence] Snapshot for ${terminalId} exceeds cap (${bytes} > ${SESSION_SNAPSHOT_MAX_BYTES} bytes); skipping persist`
    );
    if (claim) releaseSessionWrite(claim);
    return;
  }
  // Claimed only past the cap: a write that will not happen must not void the
  // one already in flight.
  const owned = claim ?? claimSessionWrite(terminalId);
  if (!owned) return;
  owned.snapshot = snapshot;
  try {
    const dir = path.dirname(owned.sessionPath);
    await mkdir(dir, { recursive: true, mode: OWNER_RWX_DIR_MODE });
    await tightenDirPermissions(dir);
    const durable = options?.durable !== false;
    await resilientAtomicWriteFileIf(
      owned.sessionPath,
      formatSessionFile(snapshot),
      () => holdsSessionWrite(owned),
      "utf8",
      {
        mode: OWNER_RW_FILE_MODE,
        durable,
        // At the rename, in the same tick: a durable write's directory sync can
        // still be pending when a newer background write lands over it.
        onCommitted: () => {
          if (durable) backgroundSessionWrites.delete(owned.sessionPath);
          else backgroundSessionWrites.add(owned.sessionPath);
        },
      }
    );
  } finally {
    dropSessionWrite(owned);
  }
}

/**
 * Land every async write whose payload is known, synchronously, and void the
 * rest. pty-host teardown exits without draining promises, so the final screen
 * of a terminal that exited moments before shutdown would otherwise go down
 * with its unfinished write.
 *
 * Then flush every file whose newest write was a non-durable background one:
 * a terminal with nothing new since gets no teardown write of its own.
 */
export function flushPendingSessionWritesSync(): void {
  const claims = [...pendingSessionWrites.values()];
  pendingSessionWrites.clear();
  if (!TERMINAL_SESSION_PERSISTENCE_ENABLED || isSessionPersistSuppressed()) {
    backgroundSessionWrites.clear();
    return;
  }
  for (const claim of claims) {
    const payload = claim.snapshot ?? claim.fallback;
    if (!payload) continue;
    try {
      persistSessionSnapshotSync(claim.terminalId, payload);
    } catch (error) {
      console.warn(
        `[terminalSessionPersistence] Failed to flush pending session for ${claim.terminalId}:`,
        error
      );
    }
  }
  syncBackgroundSessionWritesSync();
}

function syncBackgroundSessionWritesSync(): void {
  const paths = [...backgroundSessionWrites];
  backgroundSessionWrites.clear();
  let synced: string | null = null;
  for (const sessionPath of paths) {
    try {
      if (syncFileSync(sessionPath)) synced = sessionPath;
    } catch (error) {
      console.warn(`[terminalSessionPersistence] Failed to flush ${sessionPath}:`, error);
    }
  }
  if (!synced) return;
  // Every session file shares one directory, so one sync covers all renames.
  try {
    syncParentDirectorySync(synced);
  } catch (error) {
    console.warn(`[terminalSessionPersistence] Failed to flush the session directory:`, error);
  }
}

export async function deleteSessionFile(terminalId: string): Promise<void> {
  const sessionPath = getSessionPath(terminalId);
  if (!sessionPath) return;
  // Before the unlink is issued, so a write still in flight either landed
  // already (and the unlink takes it) or sees its claim gone and stands down.
  pendingSessionWrites.delete(sessionPath);
  backgroundSessionWrites.delete(sessionPath);
  await unlink(sessionPath).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  // Clean up any associated hibernation marker
  const markerPath = getHibernatedMarkerPath(terminalId);
  if (markerPath) {
    await unlink(markerPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
}

export function getHibernatedMarkerPath(terminalId: string, userData?: string): string | null {
  const dir = getSessionDir(userData);
  if (!dir) return null;
  const safeId = normalizeTerminalId(terminalId);
  if (!safeId) return null;
  return path.join(dir, `${safeId}.hibernated`);
}

/**
 * Best-effort; never rejects. The marker only picks the restore banner's
 * wording, so it skips the flushes that would make it survive a power cut.
 */
export async function writeHibernatedMarker(terminalId: string, userData?: string): Promise<void> {
  const markerPath = getHibernatedMarkerPath(terminalId, userData);
  if (!markerPath) return;
  const dir = path.dirname(markerPath);
  try {
    await mkdir(dir, { recursive: true, mode: OWNER_RWX_DIR_MODE });
    await tightenDirPermissions(dir);
    await resilientAtomicWriteFile(markerPath, "", "utf8", {
      mode: OWNER_RW_FILE_MODE,
      durable: false,
    });
  } catch {
    // best-effort
  }
}

async function takeHibernatedMarker(terminalId: string): Promise<boolean> {
  const markerPath = getHibernatedMarkerPath(terminalId);
  if (!markerPath) return false;
  try {
    await unlink(markerPath);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

export function readAndDeleteHibernatedMarker(terminalId: string): boolean {
  const markerPath = getHibernatedMarkerPath(terminalId);
  if (!markerPath) return false;
  try {
    unlinkSync(markerPath);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

interface SessionFileInfo {
  id: string;
  filePath: string;
  size: number;
  mtimeMs: number;
}

async function scanSessionFiles(dir: string): Promise<SessionFileInfo[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }

  const restoreFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".restore"));
  const results: SessionFileInfo[] = [];

  for (let i = 0; i < restoreFiles.length; i += STAT_CHUNK_SIZE) {
    const chunk = restoreFiles.slice(i, i + STAT_CHUNK_SIZE);
    const chunkResults = await Promise.all(
      chunk.map(async (entry) => {
        const filePath = path.join(dir, entry.name);
        try {
          const s = await stat(filePath);
          return {
            id: entry.name.replace(/\.restore$/, ""),
            filePath,
            size: s.size,
            mtimeMs: s.mtimeMs,
          };
        } catch {
          return null;
        }
      })
    );
    for (const r of chunkResults) {
      if (r) results.push(r);
    }
  }

  return results;
}

interface EvictionOutcome {
  status: "deleted" | "gone" | "kept" | "failed";
  /** What the file still takes up on disk. */
  remainingBytes: number;
}

/**
 * The pty-host can replace a snapshot between the scan and its turn here, and
 * unlinking on the scan's word would then take the fresh one. So a file that no
 * longer matches what was scanned is kept.
 */
async function evictSessionFile(file: SessionFileInfo): Promise<EvictionOutcome> {
  try {
    const current = await stat(file.filePath);
    if (current.mtimeMs !== file.mtimeMs || current.size !== file.size) {
      return { status: "kept", remainingBytes: current.size };
    }
    await unlink(file.filePath);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { status: "gone", remainingBytes: 0 };
    console.warn(`[sessionEviction] Failed to delete ${file.filePath}:`, e);
    return { status: "failed", remainingBytes: file.size };
  }
  await unlink(file.filePath.replace(/\.restore$/, ".hibernated")).catch(() => {});
  return { status: "deleted", remainingBytes: 0 };
}

/**
 * Bounds the session directory by age, then by total size, oldest first.
 *
 * Neither pass asks whether a snapshot's terminal is still in a saved layout. A
 * layout is not a complete list of what can be restored: it leaves out trashed
 * panels, panels not saved yet, a disconnected client's held writes, and a crash
 * backup nobody has accepted yet. Files no layout claims simply age out.
 */
export async function evictSessionFiles(opts: {
  ttlMs: number;
  maxBytes: number;
  /** Required from main; see {@link getSessionDir}. */
  userData?: string;
}): Promise<{ deleted: number; bytesFreed: number; failed: number }> {
  let deleted = 0;
  let bytesFreed = 0;
  let failed = 0;

  const dir = getSessionDir(opts.userData);
  if (!dir) return { deleted, bytesFreed, failed };

  const files = await scanSessionFiles(dir);
  const now = Date.now();

  // Clean up orphaned .hibernated markers and stale `.tmp` files left by
  // crashed atomic writes. Both run before the .restore eviction passes so
  // their sweep is opportunistic even when no .restore files exist.
  try {
    const allEntries = await readdir(dir);
    const restoreIds = new Set(files.map((f) => f.id));
    for (const entry of allEntries) {
      if (entry.endsWith(".hibernated")) {
        const id = entry.replace(/\.hibernated$/, "");
        if (!restoreIds.has(id)) {
          await unlink(path.join(dir, entry)).catch(() => {});
        }
        continue;
      }
      if (
        (entry.includes(".restore.") || entry.includes(".hibernated.")) &&
        entry.endsWith(".tmp")
      ) {
        const tmpPath = path.join(dir, entry);
        let size: number;
        let mtimeMs: number;
        try {
          const s = await stat(tmpPath);
          size = s.size;
          mtimeMs = s.mtimeMs;
        } catch {
          continue;
        }
        if (now - mtimeMs < TMP_ORPHAN_TTL_MS) continue;
        try {
          await unlink(tmpPath);
          deleted++;
          bytesFreed += size;
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            failed++;
            console.warn(`[sessionEviction] Failed to delete ${tmpPath}:`, e);
          }
        }
      }
    }
  } catch {
    // best-effort cleanup
  }

  const ttlCutoff = opts.ttlMs + EVICTION_TTL_BUFFER_MS;
  const survivors: SessionFileInfo[] = [];
  let totalSize = 0;

  for (const file of files) {
    if (now - file.mtimeMs <= ttlCutoff) {
      survivors.push(file);
      totalSize += file.size;
      continue;
    }
    const { status, remainingBytes } = await evictSessionFile(file);
    if (status === "deleted") {
      deleted++;
      bytesFreed += file.size;
    } else if (status === "failed") {
      // Left out of the total, so a file nothing can delete never costs a
      // recent snapshot its place under the cap.
      failed++;
    } else {
      totalSize += remainingBytes;
    }
  }

  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const file of survivors) {
    if (totalSize <= opts.maxBytes) break;
    const { status, remainingBytes } = await evictSessionFile(file);
    if (status === "deleted") {
      deleted++;
      bytesFreed += file.size;
    } else if (status === "failed") {
      failed++;
    }
    totalSize += remainingBytes - file.size;
  }

  return { deleted, bytesFreed, failed };
}
