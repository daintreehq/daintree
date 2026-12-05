import { spawn } from "node:child_process";
import { getHardenedGitConfig, buildHardenedGitEnv, GIT_BLOCK_TIMEOUT_MS } from "./hardenedGit.js";
import { resolveExecutableForSpawn } from "./windowsExecutable.js";

/**
 * Direct-spawn wrapper around `git check-ignore --stdin -z`.
 *
 * Bypasses simple-git because simple-git 3.36 has no stdin plumbing for
 * `check-ignore` — its `checkIgnoreTask` builds `["check-ignore", ...paths]`
 * as argv, which fails with E2BIG (or ENOMEM) once the OS argv limit is
 * exceeded. Pushing paths over stdin makes the argv constant-size (#10234).
 *
 * The hardened `-c` config flags from `getHardenedGitConfig()` are spread into
 * the argv so the call inherits every security-relevant git override the
 * simple-git factory applies (`core.fsmonitor=false`, `protocol.ext.allow=never`,
 * credential-blocking entries, an app-owned `core.hooksPath`, …). Env comes from
 * `buildHardenedGitEnv` so locale and lock-suppression match the simple-git path.
 *
 * Default mode is deliberate: without `--no-index`, git never reports a
 * TRACKED path as ignored even when it matches an exclude rule ("tracked files
 * are not shown at all since they are not subject to exclude rules"). So the
 * returned set answers "ignored AND untracked" in a single spawn, and callers
 * need no separate index lookup. Negated rules (`!keep.log`) are likewise
 * resolved by git, so plain mode needs none of the `-v` record parsing.
 */

export interface CheckIgnoreOptions {
  signal?: AbortSignal;
  /** Override platform detection — test-only. */
  platform?: NodeJS.Platform;
  /**
   * Deadline for this call. Callers on a latency-sensitive path pass something
   * far below `GIT_BLOCK_TIMEOUT_MS`, which stays the hard ceiling: a wedged
   * git must not hold a decision open for 30 seconds. Clamped to the ceiling.
   */
  timeoutMs?: number;
}

interface RunOptions extends CheckIgnoreOptions {
  /** Written to stdin and closed. Omit for commands that read no input. */
  input?: string;
  /** Exit codes to treat as a successful empty result rather than an error. */
  emptyResultCodes: readonly number[];
  /** Kill the child and reject once stdout exceeds this many bytes. */
  maxStdoutBytes?: number;
}

/** Spawn one hardened git command and return its NUL-separated stdout tokens. */
function runGitTokens(cwd: string, gitArgs: string[], options: RunOptions): Promise<Set<string>> {
  const platform = options.platform ?? process.platform;
  // Windows starts git by the absolute path an asynchronous PATH lookup finds.
  if (platform === "win32") {
    return resolveExecutableForSpawn("git", buildHardenedGitEnv(platform), platform).then((git) =>
      spawnGitTokens(git, cwd, gitArgs, options)
    );
  }
  return spawnGitTokens("git", cwd, gitArgs, options);
}

function spawnGitTokens(
  git: string,
  cwd: string,
  gitArgs: string[],
  options: RunOptions
): Promise<Set<string>> {
  const platform = options.platform ?? process.platform;
  const env = buildHardenedGitEnv(platform);
  // `git check-ignore` is the one command that cannot run under the hardened
  // env as-is: it refuses pathspec magic outright, so every call dies with
  // `fatal: pathspec magic not supported by this command: 'literal'` (exit
  // 128) while GIT_LITERAL_PATHSPECS is set. Dropping it is safe for the way
  // these commands are used here. Elsewhere a wildmatch metacharacter in a
  // legal filename makes git SELECT the wrong files (`pages/[...slug].tsx`
  // resolving to `pages/s.tsx`); check-ignore selects nothing — it matches the
  // literal pathname it was handed against the repo's ignore PATTERNS and
  // echoes that token back. Verified against git 2.55.0: `secre?.txt`,
  // `secre[t].txt`, `secret.*` and `{secret,plain}.txt` all report NOTHING
  // while `secret.txt` is ignored, so no metacharacter yields a false
  // positive. Pathspec magic needs a LEADING `:`, which callers here cannot
  // produce (see the absolute-path contract on `checkIgnoredPaths`), and an
  // unparseable pathname still fails closed as exit 128.
  delete env.GIT_LITERAL_PATHSPECS;
  const timeoutMs = Math.min(options.timeoutMs ?? GIT_BLOCK_TIMEOUT_MS, GIT_BLOCK_TIMEOUT_MS);

  const configArgs = getHardenedGitConfig(platform).flatMap((entry) => ["-c", entry]);
  const args = [...configArgs, ...gitArgs];

  return new Promise<Set<string>>((resolve, reject) => {
    const child = spawn(git, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      signal: options.signal,
    });

    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      // Kill the child so `close` fires, but reject here directly: a caller
      // blocked on this promise must be released even if the child is stuck in
      // an uninterruptible syscall.
      try {
        child.kill("SIGTERM");
      } catch {
        // already exited
      }
      settle(() => reject(new Error(`git ${gitArgs[0]} timed out after ${timeoutMs}ms`)));
    }, timeoutMs);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let stdoutBytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (options.maxStdoutBytes !== undefined && stdoutBytes > options.maxStdoutBytes) {
        // A partial listing is never trusted, so stop git and drop the output.
        stdoutChunks.length = 0;
        try {
          child.kill("SIGTERM");
        } catch {
          // already exited
        }
        settle(() =>
          reject(new Error(`git ${gitArgs[0]} output exceeded ${options.maxStdoutBytes} bytes`))
        );
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    // Swallow stdin EPIPE: when git exits before we finish writing the body
    // (fast failure, e.g. an unknown flag triggers an early exit), the stdin
    // stream emits `error` after the process is already gone. The `close`
    // handler is the source of truth; any stdio error here is already terminal.
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      settle(() => reject(err));
    });

    child.on("close", (code, signal) => {
      if (signal !== null) {
        settle(() => reject(new Error(`git ${gitArgs[0]} killed by ${signal}`)));
        return;
      }
      if (code === 0) {
        // Chunks are concatenated before decoding, never decoded one at a
        // time: a multi-byte UTF-8 sequence can straddle a chunk boundary.
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const tokens = new Set<string>();
        for (const entry of stdout.split("\0")) {
          if (entry) tokens.add(entry);
        }
        settle(() => resolve(tokens));
        return;
      }
      if (code !== null && options.emptyResultCodes.includes(code)) {
        settle(() => resolve(new Set()));
        return;
      }
      // Everything else is a real failure: 128 for a fatal (a path outside the
      // repository), 129 for a usage error. A fatal can arrive mid-batch with
      // partial stdout already written, so the output is discarded rather than
      // trusted. Gated on the caller's empty-result list, never `code === 128`.
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      settle(() => reject(new Error(`git ${gitArgs[0]} failed: exit ${code}: ${stderr.trim()}`)));
    });

    if (options.input === undefined) {
      child.stdin?.end();
    } else {
      child.stdin?.end(options.input);
    }
  });
}

/**
 * Which of `paths` git considers ignored AND untracked.
 *
 * CONTRACT: every path must be ABSOLUTE and inside `cwd`'s worktree. git parses
 * these as pathspecs, so a token with a leading `:` would be read as pathspec
 * magic (`:!foo` excludes, `:/foo` is repo-root-relative) rather than as a
 * filename. An absolute path cannot start with `:`, which is what makes the
 * literal reading safe; relative input has no such guarantee and is not
 * supported. The returned tokens are the submitted strings verbatim, so
 * callers compare by exact equality.
 */
export async function checkIgnoredPaths(
  cwd: string,
  paths: readonly string[],
  options: CheckIgnoreOptions = {}
): Promise<Set<string>> {
  if (paths.length === 0) {
    return new Set();
  }
  // `git check-ignore -z` reads NUL-separated paths from stdin. A trailing NUL
  // terminates the last path even when no further data follows (matching the
  // output convention of `-z`). Over stdin rather than argv so the argv stays
  // constant-size: simple-git's argv-based checkIgnoreTask hits E2BIG on a
  // large burst (#10234).
  return runGitTokens(cwd, ["check-ignore", "--stdin", "-z"], {
    ...options,
    input: paths.join("\0") + "\0",
    // Exit 1 means none of the supplied paths are ignored — a valid empty
    // result, not a failure.
    emptyResultCodes: [1],
  });
}

/**
 * Whether the repo contains any TRACKED file that also matches an ignore rule.
 *
 * This is the hazard set for `checkIgnoredPaths`' tracked-file exemption. git
 * exempts tracked paths from check-ignore by looking them up in the index, and
 * that lookup is case-SENSITIVE even when the filesystem is not. So on APFS or
 * NTFS a file force-added as `.output/Keep.txt` and then renamed on disk to
 * `.output/keep.txt` is still tracked, still shows as modified in `git status`,
 * and yet check-ignore reports the on-disk spelling as ignored — verified
 * against git 2.55.0. A caller that skips work on "ignored" would miss a real
 * change.
 *
 * Empty for essentially every repository, which is why the caller can treat a
 * cached "no hazard" as licence to trust check-ignore outright, and only pay
 * this spawn again when the index changes.
 */
export async function hasTrackedIgnoredPaths(
  cwd: string,
  options: CheckIgnoreOptions = {}
): Promise<boolean> {
  const tokens = await runGitTokens(cwd, ["ls-files", "-z", "-i", "-c", "--exclude-standard"], {
    ...options,
    emptyResultCodes: [],
  });
  return tokens.size > 0;
}

/**
 * Untracked files under `cwd` that match the gitignore-syntax patterns in
 * `patternFile`, as repo-relative paths with `/` separators.
 *
 * `patternFile` is deliberately the ONLY pattern source: `--exclude-from`
 * stacks with `--exclude-standard` as a union, so adding the repo's real ignore
 * rules here would widen the match rather than narrow it. Callers that need
 * "matches the pattern file AND git ignores it" intersect this with
 * `checkIgnoredPaths`. No `--directory`, so a matched directory is expanded to
 * the individual files beneath it.
 */
export async function listUntrackedMatchingPatternFile(
  cwd: string,
  patternFile: string,
  options: CheckIgnoreOptions & { maxStdoutBytes?: number } = {}
): Promise<Set<string>> {
  return runGitTokens(cwd, ["ls-files", "-z", "-o", "-i", `--exclude-from=${patternFile}`], {
    ...options,
    emptyResultCodes: [],
  });
}

/**
 * Directories git ignores as a whole, worktree-relative with `/` separators and
 * no trailing slash, honouring every ignore source git does: nested
 * `.gitignore` files, `info/exclude`, `core.excludesFile` and negations.
 *
 * `--ignored=matching` is what makes the answer safe to stop watching: it names
 * a directory only when a rule matches the directory itself, never a parent
 * whose current contents merely all happen to be ignored (`scratch/` holding
 * only `*.log` today would hide tomorrow's `scratch/README.md`). git never
 * collapses a directory that holds a tracked file, so a force-added
 * `.tmp/keep.ts` keeps `.tmp/` off the list. Nor does it descend into a matched
 * directory, so a 900k-file scratch tree costs one entry.
 *
 * `GIT_OPTIONAL_LOCKS=0` (from the hardened env) keeps this read from
 * refreshing the index, whose write the caller's own watcher would hear.
 */
export async function listIgnoredDirectories(
  cwd: string,
  options: CheckIgnoreOptions & { maxStdoutBytes?: number } = {}
): Promise<string[]> {
  const tokens = await runGitTokens(
    cwd,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--ignored=matching",
      "--untracked-files=normal",
      "--no-renames",
      "--ignore-submodules=all",
    ],
    { ...options, emptyResultCodes: [] }
  );
  const directories: string[] = [];
  for (const token of tokens) {
    if (!token.startsWith("!! ") || !token.endsWith("/")) continue;
    const directory = token.slice(3, -1);
    if (directory) directories.push(directory);
  }
  return directories;
}

/**
 * Which of `dirs` (worktree-relative, `/` separators) hold a tracked path, as a
 * cross-check on `listIgnoredDirectories`. git's own directory collapse skips a
 * directory holding a tracked file only when the index spells it the same way:
 * on APFS an index entry `Café/keep.ts` (NFC) under an on-disk `café/` (NFD), or
 * `Build/x` under `build/`, can slip past it. Pathspecs match case-insensitively
 * and in both normal forms, and the answer is mapped back the same way.
 *
 * Normally prints nothing, since the candidates are ignored directories; a
 * caller caps the output and treats an overflow as "all of them".
 */
export async function listDirectoriesHoldingTrackedPaths(
  cwd: string,
  dirs: readonly string[],
  options: CheckIgnoreOptions & { maxStdoutBytes?: number } = {}
): Promise<Set<string>> {
  const held = new Set<string>();
  if (dirs.length === 0) return held;
  const pathspecs = new Set<string>();
  for (const dir of dirs) {
    for (const spelling of [dir, dir.normalize("NFC"), dir.normalize("NFD")]) {
      pathspecs.add(`:(literal,icase)${spelling}/`);
    }
  }
  const tokens = await runGitTokens(cwd, ["ls-files", "-z", "--cached", "--", ...pathspecs], {
    ...options,
    emptyResultCodes: [],
  });
  if (tokens.size === 0) return held;
  const fold = (value: string): string => value.normalize("NFC").toLowerCase();
  const tracked = [...tokens].map(fold);
  for (const dir of dirs) {
    const prefix = `${fold(dir)}/`;
    if (tracked.some((path) => path.startsWith(prefix))) held.add(dir);
  }
  return held;
}
