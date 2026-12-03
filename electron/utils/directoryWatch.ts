import { statSync, watch as fsWatch, type FSWatcher } from "fs";
import { resolve as pathResolve } from "path";

export type DirectoryChangeListener = (eventType: string, filename: string | Buffer | null) => void;

export interface DirectoryWatchLease {
  /** Stop delivering events to this lease. Idempotent. */
  close(): void;
}

interface Subscriber {
  onChange: DirectoryChangeListener;
  onError?: (error: Error) => void;
}

interface DirectoryWatch {
  readonly watcher: FSWatcher;
  readonly subscribers: Set<Subscriber>;
  readonly pooled: boolean;
  /** `dev:ino` of the directory when the handle opened; null when unknown. */
  readonly identity: string | null;
  failed: boolean;
}

/**
 * On macOS a directory `fs.watch` is backed by the single FSEventStream libuv
 * keeps per loop, and closing one makes the JS thread wait (`uv__fsevents_close`
 * → `uv_sem_wait`) while the FSEvents thread rebuilds that stream through
 * fseventsd. A stuck fseventsd turns that wait into a hang the host's watchdog
 * kills it for (#18334). Opening never waits, so macOS handles are shared per
 * directory and, once nothing listens, parked open for the next watch of the
 * same directory instead of closed. The cost is one stream path per directory
 * watched in the process's lifetime.
 *
 * Elsewhere closing is a plain syscall, and inotify watches an inode, so a
 * handle whose directory was recreated would be dead: each lease owns its own
 * handle and closes it, as a bare `fs.watch` would.
 */
const pool = new Map<string, DirectoryWatch>();

/**
 * Watch one directory, non-recursively and without holding the process open.
 * Throws as `fs.watch` does when the directory can't be watched (absent, no
 * permission, watch limit). `onError` receives the handle's runtime errors;
 * after one the handle is dead and the next watch of the directory opens a new
 * one.
 */
export function watchDirectory(
  dir: string,
  onChange: DirectoryChangeListener,
  onError?: (error: Error) => void
): DirectoryWatchLease {
  const pooled = process.platform === "darwin";
  const key = pathResolve(dir);
  let entry = pooled ? pool.get(key) : undefined;
  // A pooled handle outlives its directory. Answer as `fs.watch` would: throw
  // for a directory that's gone, and give a recreated one a handle of its own
  // rather than trust a stream opened on its predecessor.
  if (entry && identityOf(dir) !== entry.identity) {
    pool.delete(key);
    entry = undefined;
  }
  entry ??= openDirectoryWatch(dir, key, pooled);
  const subscriber: Subscriber = { onChange, onError };
  entry.subscribers.add(subscriber);
  let released = false;
  return {
    close() {
      if (released) return;
      released = true;
      release(entry, subscriber);
    },
  };
}

function openDirectoryWatch(dir: string, key: string, pooled: boolean): DirectoryWatch {
  const subscribers = new Set<Subscriber>();
  // Sampled on both sides of the open, so a directory replaced in between
  // leaves the identity unknown instead of stamping this handle with its
  // successor's. Unknown never matches: the next watch opens afresh.
  const before = pooled ? tryIdentityOf(dir) : null;
  // A listener may close its own or another lease mid-dispatch: iterate a copy,
  // and skip whoever left before their turn.
  const watcher = fsWatch(dir, { persistent: false }, (eventType, filename) => {
    if (entry.failed) return;
    for (const subscriber of [...subscribers]) {
      if (subscribers.has(subscriber)) subscriber.onChange(eventType, filename);
    }
  });
  const identity = before !== null && tryIdentityOf(dir) === before ? before : null;
  const entry: DirectoryWatch = { watcher, subscribers, pooled, identity, failed: false };
  watcher.on("error", (error: Error) => {
    // Node has already closed the handle by the time it reports an error.
    entry.failed = true;
    if (pool.get(key) === entry) pool.delete(key);
    for (const subscriber of [...subscribers]) {
      if (subscribers.has(subscriber)) subscriber.onError?.(error);
    }
  });
  if (pooled) pool.set(key, entry);
  return entry;
}

function identityOf(dir: string): string {
  const stat = statSync(dir);
  return `${stat.dev}:${stat.ino}`;
}

function tryIdentityOf(dir: string): string | null {
  try {
    return identityOf(dir);
  } catch {
    return null;
  }
}

function release(entry: DirectoryWatch, subscriber: Subscriber): void {
  entry.subscribers.delete(subscriber);
  // A pooled handle is never closed here, not even after an error (when Node
  // has already closed it and `close()` would be a no-op).
  if (entry.subscribers.size > 0 || entry.pooled) return;
  try {
    entry.watcher.close();
  } catch {
    // Stale handle (directory deleted underneath it, or a Windows EPERM on a
    // double close) — nothing left to close.
  }
}

/** Forget every pooled handle without closing it, so each test starts unshared. */
export function _resetDirectoryWatchesForTesting(): void {
  pool.clear();
}
