/**
 * Removes the directories Daintree's own V8 compile cache leaves behind in
 * `<userData>/compile-cache` (#18557).
 *
 * Node keys a directory by runtime version, build and V8 flags and never evicts
 * one, so each app update that changes the runtime strands the previous one.
 * Main and every utility process resolve to the same directory, so the one main
 * is using is the only one worth keeping. Age is no guide: a fully warm cache is
 * never written to, so the live directory's mtime can be arbitrarily old.
 *
 * Deleting a cache is always safe: Node recompiles on a miss. At worst, going
 * back to an older build costs it one slower launch.
 */
import fs from "node:fs/promises";
import { getCompileCacheDir } from "node:module";
import path from "node:path";
import { app } from "electron";
import { logError, logInfo } from "../utils/logger.js";

/** Node's `v<version>-<arch>-<tag>`, plus `-<uid>` on POSIX. Nothing else is ours to delete. */
const VERSION_DIR_PATTERN = /^(v\d+\.\d+\.\d+-(?:arm64|x64)-[0-9a-f]{8})(?:-\d+)?$/;

/** The directory name without its uid, or null when Node did not name it. */
function runtimeTag(name: string): string | null {
  return VERSION_DIR_PATTERN.exec(name)?.[1] ?? null;
}

export interface OwnCompileCacheCleanupResult {
  removed: number;
  /** Directories whose removal failed (logged, retried on the next launch). */
  failed: number;
}

export async function runOwnCompileCacheCleanup(
  root: string = path.join(app.getPath("userData"), "compile-cache"),
  currentDir: string | undefined = getCompileCacheDir()
): Promise<OwnCompileCacheCleanupResult> {
  const result: OwnCompileCacheCleanupResult = { removed: 0, failed: 0 };
  if (!currentDir) return result;

  // Without a live directory inside this root (NODE_COMPILE_CACHE, or the
  // bootstrap's tmpdir fallback) nothing here can be told apart from a cache
  // still in use, so leave it all. Real paths, so a relocated userData compares
  // equal however it is spelled.
  let realRoot: string;
  let realCurrent: string;
  try {
    [realRoot, realCurrent] = await Promise.all([fs.realpath(root), fs.realpath(currentDir)]);
  } catch {
    return result;
  }
  if (path.dirname(realCurrent) !== realRoot) return result;
  // Compared without the uid: newer Node drops it under NODE_COMPILE_CACHE_PORTABLE,
  // which main can inherit while a plugin worker's minimal environment does not.
  const currentTag = runtimeTag(path.basename(realCurrent));
  if (!currentTag) return result;

  const entries = await fs.readdir(realRoot, { withFileTypes: true });
  for (const entry of entries) {
    // isDirectory() is false for a symlink, so `fs.rm` never follows one out.
    if (!entry.isDirectory()) continue;
    const tag = runtimeTag(entry.name);
    if (!tag || tag === currentTag) continue;
    const dir = path.join(realRoot, entry.name);
    try {
      await fs.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      result.removed += 1;
    } catch (error) {
      result.failed += 1;
      logError(`[OwnCompileCacheCleanup] Failed to remove ${dir}`, error);
    }
  }

  if (result.removed > 0 || result.failed > 0) {
    logInfo(
      `[OwnCompileCacheCleanup] removed ${result.removed} stale directories, ${result.failed} failed`
    );
  }
  return result;
}

/** Fire-and-forget boot entry point. Never throws into the deferred queue. */
export function initializeOwnCompileCacheCleanup(): void {
  // A smoke run skips the lock, so another build may be live on this profile.
  if (!app.hasSingleInstanceLock()) return;
  runOwnCompileCacheCleanup().catch((err) => {
    logError("[OwnCompileCacheCleanup] sweep threw", err);
  });
}
