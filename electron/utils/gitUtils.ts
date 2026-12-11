import { execFile } from "child_process";
import { promises as fsPromises } from "fs";
import { isAbsolute, join as pathJoin } from "path";
import { logWarn } from "./logger.js";
import { Cache } from "./cache.js";
import { resolveExecutableForSpawn } from "./windowsExecutable.js";
import { getSanitizedProcessEnv } from "./gitEnv.js";
import { withTimeout } from "./withTimeout.js";

// The filesystem fast path's lookup is cached while in flight, so a read stuck
// on a stalled mount would hold every later lookup for that path behind it.
const FS_FAST_PATH_TIMEOUT_MS = 5_000;

// worktreePath → gitDir/commonDir is immutable for a live worktree and all
// removal/switch paths invalidate explicitly via clearGitDirCache /
// clearGitCommonDirCache, so successful resolutions never expire — a TTL
// would only force periodic git re-resolution on hot poll paths.
// The cache stores the resolution promise itself so concurrent callers for
// the same worktree share a single git spawn.
const SUCCESS_TTL_MS = Number.POSITIVE_INFINITY;
// A null result is NOT one thing. "This is definitively not a repository" is a
// stable answer worth caching for a long time — non-git folders are a supported
// workspace mode and re-probing them every poll would be pure waste. A spawn
// failure, a timeout, or a permission blip is the opposite: nothing about the
// worktree changed, we simply failed to look. Caching those for the same ten
// minutes is what darkens the git file watcher on Windows for #12042 —
// `GitFileWatcher.start()` bails on a null gitDir, so one transient failure
// leaves `WatcherController` in mode "none" (adaptive poll cadence, ~1.5s on
// the Performance profile) and `GitStatusPass` skips its stat pre-check, which
// is gated on a resolved gitDir. Every retry path then re-reads the same
// cached null. Transient failures therefore expire fast enough that the
// watcher's own 30s re-arm gets a genuine second attempt, without letting the
// poll loop re-spawn `git rev-parse` at its own cadence.
const DEFINITIVE_TTL_MS = 600_000;
// Starting window for a transient failure, doubling per consecutive failure up
// to the definitive TTL. The first retry lands inside `WatcherController`'s 30s
// re-arm so a one-off blip is gone before the watcher tries again, while a
// genuinely unreachable path (disconnected network drive, git removed from
// PATH) decays to the same cadence a definitive answer gets instead of paying
// one `git rev-parse` every 15s per worktree forever.
const TRANSIENT_TTL_BASE_MS = 15_000;
// The streak has to OUTLIVE the longest window it can produce. If it expired
// alongside a capped negative entry, a permanently unreachable path would
// forget it had ever failed and drop straight back to the 15s cadence, so the
// backoff would sawtooth instead of settling.
const TRANSIENT_STREAK_TTL_MS = DEFINITIVE_TTL_MS * 2;

/**
 * One resolution's cache pair. The streak is per-resolution, not per-path:
 * `--git-dir` and `--git-common-dir` are separate probes, so sharing a counter
 * would let two logically-first failures land at 15s and 30s, reach the cap
 * twice as fast, and let a success on one reset the other's history.
 */
interface GitPathCaches {
  results: Cache<string, Promise<string | null>>;
  /** Consecutive transient failures per worktree, driving the backoff above. */
  transientStreak: Cache<string, number>;
}

function makeGitPathCaches(): GitPathCaches {
  return {
    results: new Cache<string, Promise<string | null>>({
      maxSize: 200,
      defaultTTL: DEFINITIVE_TTL_MS,
    }),
    transientStreak: new Cache<string, number>({
      maxSize: 200,
      defaultTTL: TRANSIENT_STREAK_TTL_MS,
    }),
  };
}

const gitDirCaches = makeGitPathCaches();
const gitCommonDirCaches = makeGitPathCaches();

/** Exit code git uses for a fatal error, including "not a git repository". */
const GIT_FATAL_EXIT_CODE = 128;
// The ONE diagnostic that proves the path is durably not a repository. 128 is
// git's generic `die()` status, so it is worthless on its own: a broken
// `.git` pointer file, an unreadable object store, malformed config, an
// unsafe-ownership refusal and an unsupported flag all exit 128 too, and none
// of those say the worktree isn't a repo — caching them as if they did is the
// ten-minute blackout this change exists to remove. `execGit` forces LC_ALL=C
// so this message can't be translated out from under the match.
const NOT_A_REPOSITORY_PATTERN = /not a git repository|this operation must be run in a work tree/i;

type FailureKind = "definitive" | "transient";

type GitPathResolution = { path: string } | { path: null; failure: FailureKind };

/**
 * Decide whether a failed `git rev-parse` is a verdict about the worktree or a
 * failure to reach one. Conservative by construction: ONLY git's own "not a
 * repository" diagnostic, delivered as a clean fatal exit, counts as a verdict.
 * Everything else — spawn failures (ENOENT when git isn't on PATH,
 * EPERM/EACCES/EBUSY when an AV scanner or a filesystem holds the path),
 * timeouts, and every other fatal — is treated as "we failed to look", because
 * mistaking one of those for a verdict re-creates the bug: `GitFileWatcher`
 * bails on a null gitDir, so a long-cached wrong null keeps the watcher dark
 * and the poll loop forcing `git status` at the profile cadence.
 */
function classifyGitFailure(error: unknown, stderr: string): FailureKind {
  const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
  // Timed out (execFile's `timeout` kills the child) or killed by a signal.
  if (err?.killed === true || (err?.signal !== undefined && err.signal !== null)) {
    return "transient";
  }
  // Spawn-level failure: `code` is an errno string, not an exit status.
  if (typeof err?.code === "string") return "transient";
  if (err?.code !== GIT_FATAL_EXIT_CODE) return "transient";
  return NOT_A_REPOSITORY_PATTERN.test(stderr) ? "definitive" : "transient";
}

/**
 * TTL for a transient failure on `worktreePath`, doubling per consecutive
 * failure and capped at the definitive TTL so a permanently unreachable path
 * costs no more than a non-repo one.
 */
function nextTransientTtlMs(caches: GitPathCaches, worktreePath: string): number {
  const streak = (caches.transientStreak.get(worktreePath) ?? 0) + 1;
  caches.transientStreak.set(worktreePath, streak);
  return Math.min(TRANSIENT_TTL_BASE_MS * 2 ** (streak - 1), DEFINITIVE_TTL_MS);
}

export interface GitDirOptions {
  cache?: boolean;
  timeout?: number;
  logErrors?: boolean;
  cacheErrors?: boolean;
}

/**
 * Error carrying the stderr git printed alongside it, so callers can tell a
 * "not a git repository" verdict from a fatal that only looks like one.
 */
class GitExecError extends Error {
  constructor(
    readonly originalError: unknown,
    readonly stderr: string
  ) {
    super((originalError as Error)?.message ?? "git failed");
    this.name = "GitExecError";
  }
}

async function execGit(args: string[], cwd: string, timeout: number): Promise<string> {
  let git: string;
  try {
    git = await resolveExecutableForSpawn("git");
  } catch (error) {
    throw new GitExecError(error, "");
  }
  return new Promise((resolve, reject) => {
    // windowsHide keeps the probe from flashing a console window: libuv only
    // sets CREATE_NO_WINDOW when the flag is passed, and Windows 11's default
    // "let Windows decide" terminal host escalates an unhidden spawn into a
    // full Windows Terminal window (#12042).
    execFile(
      git,
      args,
      {
        cwd,
        timeout,
        encoding: "utf-8",
        windowsHide: true,
        // Pin the diagnostic language: `classifyGitFailure` reads stderr to tell
        // "not a repository" from every other fatal, and a translated message
        // would silently fall through to the transient branch. Output is a
        // filesystem path either way, so the locale can't affect what we parse.
        env: { ...getSanitizedProcessEnv(), LC_ALL: "C", LANG: "C" },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new GitExecError(error, typeof stderr === "string" ? stderr : ""));
        } else {
          resolve(typeof stdout === "string" ? stdout : String(stdout));
        }
      }
    );
  });
}

/**
 * Resolve the git dir for `worktreePath` from the `.git` entry alone — a
 * directory (regular repo) or a `gitdir: <path>` pointer file (linked
 * worktree / submodule) — without a subprocess. Both shapes are sanity-checked
 * by requiring `HEAD` inside the resolved dir, mirroring git's own repository
 * discovery, so a stray/corrupt `.git` falls back to the subprocess (which
 * then fails exactly as before). Returns `null` for every shape this helper
 * can't prove (no `.git` entry, subdirectory of a repo, bare repo) — the
 * caller MUST fall back to `git rev-parse`, never treat null as "not a repo".
 */
export async function resolveGitDirFromFs(worktreePath: string): Promise<string | null> {
  const dotGit = pathJoin(worktreePath, ".git");
  try {
    const stat = await fsPromises.stat(dotGit);
    if (stat.isDirectory()) {
      await fsPromises.access(pathJoin(dotGit, "HEAD"));
      return dotGit;
    }
    if (!stat.isFile()) return null;
    const content = (await fsPromises.readFile(dotGit, "utf-8")).trim();
    if (!content.startsWith("gitdir:")) return null;
    const target = content.slice("gitdir:".length).trim();
    if (!target) return null;
    // git resolves a relative pointer from the real location of the `.git`
    // file. Under a symlinked path the literal join can land somewhere else
    // entirely, so that shape is left to the subprocess.
    if (!isAbsolute(target) && (await fsPromises.realpath(worktreePath)) !== worktreePath) {
      return null;
    }
    const resolved = isAbsolute(target) ? target : pathJoin(worktreePath, target);
    await fsPromises.access(pathJoin(resolved, "HEAD"));
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Common-dir variant: resolve the git dir from the filesystem, then follow
 * the `commondir` pointer (absent for the main worktree, where the git dir is
 * the common dir). Only trusts the unambiguous shapes; anything else returns
 * `null` so the caller falls back to `git rev-parse --git-common-dir`.
 */
export async function resolveCommonDirFromFs(worktreePath: string): Promise<string | null> {
  const gitDir = await resolveGitDirFromFs(worktreePath);
  if (!gitDir) return null;
  try {
    const content = (await fsPromises.readFile(pathJoin(gitDir, "commondir"), "utf-8")).trim();
    if (!content) return gitDir;
    return isAbsolute(content) ? content : pathJoin(gitDir, content);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return gitDir;
    return null;
  }
}

async function resolveGitPath(
  revParseFlag: string,
  worktreePath: string,
  timeout: number,
  logErrors: boolean,
  warnMessage: string
): Promise<GitPathResolution> {
  // Filesystem fast path: covers the regular-repo and linked-worktree shapes
  // without forking git. A null here is "can't prove it cheaply", not "not a
  // repo" — the subprocess below stays the source of truth for those.
  const fastResolver =
    revParseFlag === "--git-dir"
      ? resolveGitDirFromFs
      : revParseFlag === "--git-common-dir"
        ? resolveCommonDirFromFs
        : null;
  if (fastResolver) {
    // A timeout is "can't prove it cheaply" too: the subprocess carries its own.
    const fast = await withTimeout(
      fastResolver(worktreePath),
      FS_FAST_PATH_TIMEOUT_MS,
      `git dir fast path timed out: ${worktreePath}`
    ).catch(() => null);
    if (fast !== null) return { path: fast };
  }
  try {
    const result = (await execGit(["rev-parse", revParseFlag], worktreePath, timeout)).trim();
    return { path: isAbsolute(result) ? result : pathJoin(worktreePath, result) };
  } catch (error) {
    const execError = error instanceof GitExecError ? error : null;
    // Unwrap so the log keeps reporting git's own message, not the wrapper's.
    const rootCause = execError ? execError.originalError : error;
    if (logErrors) {
      logWarn(warnMessage, {
        path: worktreePath,
        error: (rootCause as Error | undefined)?.message ?? String(rootCause),
      });
    }
    return {
      path: null,
      failure: classifyGitFailure(rootCause, execError?.stderr ?? ""),
    };
  }
}

function cachedResolveGitPath(
  caches: GitPathCaches,
  revParseFlag: string,
  warnMessage: string,
  worktreePath: string,
  options: GitDirOptions
): Promise<string | null> {
  const { cache = true, timeout = 5000, logErrors = false, cacheErrors = true } = options;
  const cacheStore = caches.results;

  if (cache) {
    const cached = cacheStore.get(worktreePath);
    if (cached !== undefined) {
      return cached;
    }
  }

  const resolution = resolveGitPath(revParseFlag, worktreePath, timeout, logErrors, warnMessage);
  const promise = resolution.then((resolved) => resolved.path);

  if (cache) {
    // Insert at the definitive TTL while in flight; on settlement re-stamp with
    // the TTL the outcome actually earns — permanent for a success, the short
    // window for a transient failure, unchanged for a definitive one — or drop
    // the entry when errors shouldn't be cached.
    cacheStore.set(worktreePath, promise);
    void resolution.then((resolved) => {
      if (cacheStore.get(worktreePath) !== promise) {
        return;
      }
      if (resolved.path !== null) {
        caches.transientStreak.invalidate(worktreePath);
        cacheStore.set(worktreePath, promise, SUCCESS_TTL_MS);
      } else if (!cacheErrors) {
        cacheStore.invalidate(worktreePath);
      } else if (resolved.failure === "transient") {
        cacheStore.set(worktreePath, promise, nextTransientTtlMs(caches, worktreePath));
      } else {
        caches.transientStreak.invalidate(worktreePath);
      }
    });
  }

  return promise;
}

export function getGitDir(
  worktreePath: string,
  options: GitDirOptions = {}
): Promise<string | null> {
  return cachedResolveGitPath(
    gitDirCaches,
    "--git-dir",
    "Failed to resolve git directory",
    worktreePath,
    options
  );
}

/**
 * Resolve `--git-common-dir` for a worktree. Linked worktrees share the main
 * repo's `.git` directory; common-dir returns that shared path, while
 * `--git-dir` returns the per-worktree `.git/worktrees/<name>` location.
 *
 * The shared path is the correct serialization key for any operation that
 * touches `.git/objects` or `packed-refs` — most importantly background
 * fetches across sibling worktrees.
 */
export function getGitCommonDir(
  worktreePath: string,
  options: GitDirOptions = {}
): Promise<string | null> {
  return cachedResolveGitPath(
    gitCommonDirCaches,
    "--git-common-dir",
    "Failed to resolve git common directory",
    worktreePath,
    options
  );
}

/**
 * Uncached `--git-common-dir` that keeps the failure kind: `definitive` is
 * git's own "not a repository", `transient` is every failure to look (timeout,
 * spawn error, any other fatal), for a caller that must not read the second as
 * the first.
 */
export function probeGitCommonDir(
  worktreePath: string,
  timeout: number
): Promise<{ path: string } | { path: null; failure: "definitive" | "transient" }> {
  return resolveGitPath(
    "--git-common-dir",
    worktreePath,
    timeout,
    false,
    "Failed to resolve git common directory"
  );
}

/**
 * What a branch read found. `unreadable: false` is git's own answer: the branch
 * HEAD is on (even one with no commits yet), or `null` for a detached HEAD or a
 * folder git says isn't a repository. `unreadable: true` is a failure to look
 * (timeout, spawn error, any other fatal), which says nothing about the branch.
 */
export type GitBranchReading =
  | { branch: string | null; unreadable: false }
  | { branch: null; unreadable: true };

/**
 * Older git says "not a git repository: <target>" for a `.git` file whose
 * target is gone or unreachable: a worktree it couldn't open, not a folder
 * outside git.
 */
const UNREACHABLE_GITFILE_PATTERN = /not a git repository: /i;

const BRANCH_REF_PREFIX = "refs/heads/";

/** Git's output without its line ending: a branch name may hold other whitespace. */
function withoutLineEnding(output: string): string {
  return output.replace(/\r?\n$/, "");
}

/**
 * The branch HEAD names, from the ref it points at, or `null` for anything
 * else: a detached HEAD, a broken ref store and a failed read are all silent
 * here, so only the positive answer means anything. Never throws.
 */
async function readBranchRef(worktreePath: string, timeout: number): Promise<string | null> {
  try {
    const ref = withoutLineEnding(
      await execGit(["symbolic-ref", "--quiet", "HEAD"], worktreePath, timeout)
    );
    return ref.startsWith(BRANCH_REF_PREFIX) && ref.length > BRANCH_REF_PREFIX.length
      ? ref.slice(BRANCH_REF_PREFIX.length)
      : null;
  } catch {
    return null;
  }
}

/**
 * Read the checked-out branch of a worktree, keeping a failed read apart from
 * a branchless answer, for a caller that must not take one for the other. Not
 * cached: unlike the git dir, the branch is mutable over a worktree's life.
 * Never throws.
 */
export async function readGitBranch(
  worktreePath: string,
  options: { timeout?: number } = {}
): Promise<GitBranchReading> {
  const { timeout = 500 } = options;
  try {
    const name = withoutLineEnding(
      await execGit(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath, timeout)
    );
    if (name === "HEAD") return { branch: null, unreadable: false };
    return name ? { branch: name, unreadable: false } : { branch: null, unreadable: true };
  } catch (error) {
    const execError = error instanceof GitExecError ? error : null;
    const failure = execError ? execError.originalError : error;
    const stderr = execError?.stderr ?? "";
    if (
      classifyGitFailure(failure, stderr) === "definitive" &&
      !UNREACHABLE_GITFILE_PATTERN.test(stderr)
    ) {
      return { branch: null, unreadable: false };
    }
    // Git ran and gave up, as `rev-parse` does on a branch with no commits yet
    // (fresh or orphaned), where `symbolic-ref` still names the branch. A
    // timeout or a failed spawn isn't asked twice.
    if ((failure as { code?: unknown } | null)?.code === GIT_FATAL_EXIT_CODE) {
      const branch = await readBranchRef(worktreePath, timeout);
      if (branch) return { branch, unreadable: false };
    }
    return { branch: null, unreadable: true };
  }
}

/**
 * Resolve the currently checked-out branch name for a worktree. Returns `null`
 * for a detached HEAD (git emits the literal "HEAD") or on any failure. Not
 * cached: unlike the git dir, the branch is mutable over a worktree's life.
 * Used best-effort at terminal-close time to stamp a resume sanity-check onto
 * the journal record, so it runs with a short default timeout and never throws.
 */
export async function getGitBranch(
  worktreePath: string,
  options: { timeout?: number } = {}
): Promise<string | null> {
  const { timeout = 500 } = options;
  try {
    const result = (
      await execGit(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath, timeout)
    ).trim();
    if (!result || result === "HEAD") return null;
    return result;
  } catch {
    return null;
  }
}

export function clearGitDirCache(worktreePath?: string): void {
  if (worktreePath) {
    gitDirCaches.results.invalidate(worktreePath);
    gitDirCaches.transientStreak.invalidate(worktreePath);
  } else {
    gitDirCaches.results.clear();
    gitDirCaches.transientStreak.clear();
  }
}

export function clearGitCommonDirCache(worktreePath?: string): void {
  if (worktreePath) {
    gitCommonDirCaches.results.invalidate(worktreePath);
    gitCommonDirCaches.transientStreak.invalidate(worktreePath);
  } else {
    gitCommonDirCaches.results.clear();
    gitCommonDirCaches.transientStreak.clear();
  }
}

export async function getGitNotePath(
  worktreePath: string,
  filename: string = "daintree/note"
): Promise<string | null> {
  const gitDir = await getGitDir(worktreePath);
  return gitDir ? pathJoin(gitDir, filename) : null;
}
