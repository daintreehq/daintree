import { spawn, type ChildProcess } from "child_process";
import * as semver from "semver";
import { cliSpawnTarget } from "./windowsCliSpawn.js";
import { killWindowsProcessTreeInBackground, liveChildTreeTarget } from "./windowsTreeKill.js";
import { buildProbeEnv } from "./spawnEnv.js";
import { stripAnsiAndOscCodes } from "../../shared/utils/urlUtils.js";

// Grace window after `exit` for stdout to flush before we settle without
// waiting on `close` (which a pipe-inheriting grandchild can stall forever).
const EXIT_DRAIN_MS = 200;
const MAX_BUFFER = 256 * 1024;

export interface CliVersionProbeOptions {
  /** Wall-clock deadline once the child has spawned. */
  timeoutMs: number;
  /** Aborted before the spawn, the probe resolves empty without starting the CLI. */
  abandoned?: AbortSignal;
  /** Prefix for the probe's own warnings, naming its caller. */
  logTag: string;
  /** Variables set for the probe on top of the probe environment, matched by name without case. */
  lookupEnv?: Record<string, string>;
  /** Directory the probe runs in. */
  cwd?: string;
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return typeof error === "string" && error.trim() ? error : "Unknown error";
}

/**
 * Spawn `<command> --version` and capture its output without ever waiting
 * indefinitely on `close`.
 *
 * The previous `execFile` resolved on `close` (all stdio EOF), which could
 * hang forever: some agent CLIs spawn a background/daemon grandchild that
 * inherits the stdout fd, so the foreground prints its version and exits but
 * the pipe never EOFs. `execFile`'s own `timeout` was ineffective there — it
 * signals the already-exited foreground PID, never the grandchild holding the
 * fd — and a never-settling version probe stranded the assistant launch FSM
 * on "Checking version…" (its phase reset lives in a `finally` that an
 * unsettled await never reaches).
 *
 * Settle order: prefer `close` (full output, the normal fast path, and the
 * only path where every fd-holder has already exited — so it never needs to
 * reap); on `exit` arm a short grace timer (`EXIT_DRAIN_MS`) so a grandchild
 * holding the pipe can't keep us pending past the process actually
 * terminating, while still letting any stdout delivered between `exit` and
 * `close` land. `exit` does NOT guarantee stdout is flushed, so we never
 * finish on it directly. Every settle that bypasses `close` — the exit-grace
 * timer and the hard wall-clock deadline — reaps the whole process group
 * (`detached` SIGKILL on POSIX, a verified tree kill on Windows) so a foreground that
 * exited (or genuinely hangs) leaves no grandchild still holding the pipe,
 * then resolves with whatever was captured (usually the version line, else an
 * empty string → `parseVersion` → null → "indeterminate" → the launch proceeds
 * rather than blocking on an outdated-CLI gate).
 */
export async function runCliVersionProbe(
  command: string,
  args: string[],
  { timeoutMs, abandoned, logTag, lookupEnv, cwd }: CliVersionProbeOptions
): Promise<string> {
  // An npm-installed agent is a `.cmd` shim on Windows (see windowsCliSpawn).
  const env = buildProbeEnv();
  for (const [name, value] of Object.entries(lookupEnv ?? {})) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === name.toUpperCase()) delete env[key];
    }
    env[name] = value;
  }
  const target = await cliSpawnTarget(command, args, process.platform, {
    env,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  if (abandoned?.aborted) return "";
  return new Promise<string>((resolve, reject) => {
    // `detached` puts the child in its own process group (POSIX) so the
    // deadline can SIGKILL the entire tree, including a grandchild that
    // inherited the stdout pipe. Windows tree-kills while the root lives.
    const useGroup = process.platform !== "win32";
    let child: ChildProcess;
    try {
      child = spawn(target.command, target.args, {
        shell: target.shell,
        windowsVerbatimArguments: target.windowsVerbatimArguments,
        windowsHide: true,
        env: { ...env, ...target.env },
        ...(cwd !== undefined ? { cwd } : {}),
        detached: useGroup,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    // Detached + unref'd so an in-flight probe can't pin main-process teardown
    // during `app.quit()`. unref only drops the event-loop ref-count; the
    // ChildProcess object stays referenced here and its events still deliver.
    child.unref();

    let stdout = "";
    let stderr = "";
    let settled = false;
    let probeExitCode: number | null | undefined;
    const capturedVersion = (): string =>
      probeExitCode === undefined || probeExitCode === 0 ? stdout || stderr : "";
    // Set when `exit` fires before `close`. `exit` does NOT guarantee all
    // stdout has been delivered (Node only guarantees that by `close`), so we
    // don't finish on `exit` directly — we give the pipes a short grace to
    // flush. If `close` arrives in that window we finish with the full output;
    // if it never comes (a grandchild is holding the pipe open), the grace
    // timer reaps the group and finishes with whatever the foreground printed.
    let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const killTree = (): void => {
      const pid = child.pid;
      if (typeof pid !== "number") return;
      if (!useGroup) {
        // Windows has no process groups here: `child.kill()` TerminateProcess-es
        // only the foreground, orphaning the inherited-pipe grandchild. Reap
        // the whole tree with the creation-time-verified kill, never
        // `taskkill /T`, which can follow a reused parent PID. In the
        // background: this runs on Main, and the probe settles with what it
        // captured without waiting on the kill. Only while the root lives:
        // after its exit the PID is free for reuse, and nothing can walk
        // from a dead root to the grandchild it left holding the pipe.
        const target = liveChildTreeTarget(child);
        if (target) {
          void killWindowsProcessTreeInBackground(target, logTag, {
            timeoutMs: 3000,
          });
        }
        return;
      }
      try {
        // Negative pid → signal the whole process group (the grandchild
        // holding the pipe lives here unless it properly daemonized via
        // setsid, in which case it has escaped the hang anyway).
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // ESRCH: the group is already gone — nothing to reap, silent. EPERM/
        // EINVAL mean the tree may still be alive and the operator needs to
        // know, so surface them rather than swallowing every failure.
        if (code !== "ESRCH") {
          console.warn(`${logTag} SIGKILL group pid=${pid}: ${errorText(error)}`);
        }
      }
    };

    // `finish` is a hoisted declaration so the timer callback below can
    // reference it while `timer` stays a `const` it can clear in turn.
    const timer = setTimeout(() => {
      if (settled) return;
      // A genuinely hung foreground (or a grandchild keeping us alive) — reap
      // the tree and resolve with whatever the CLI managed to print first.
      killTree();
      finish(capturedVersion());
    }, timeoutMs);
    // Don't let the deadline timer pin event-loop teardown (the optional call
    // guards Vitest fake-timer objects that lack `unref`).
    timer.unref?.();

    function cleanup(): void {
      clearTimeout(timer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      // Drop only the `data` handlers so a post-settle chunk can't re-enter
      // killTree/finish — but KEEP the no-op `error` sinks (added below): the
      // `destroy()` calls can surface a pending EIO/EBADF on the next tick,
      // and an unhandled stream `error` is fatal in the main process. A blanket
      // removeAllListeners() here would strip those sinks and reopen #5648.
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }

    function finish(value: string): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    // A rare pipe error (EBADF/EIO on a dead/closed fd) on a piped stream
    // becomes an uncaughtException if unhandled (lesson from #5648). These
    // sinks must outlive cleanup()'s destroy() — which can itself surface a
    // pending error on the next tick — so cleanup() only removes `data`.
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length >= MAX_BUFFER) return;
      stdout += chunk.toString();
      if (stdout.length >= MAX_BUFFER) {
        // Enough to parse a version line — stop reading and reap so a chatty
        // CLI can't stream past the cap and keep us alive.
        killTree();
        finish(capturedVersion());
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length >= MAX_BUFFER) return;
      stderr += chunk.toString();
    });

    // `close` fires after the process exited AND all stdio reached EOF, so it
    // carries the complete output — the preferred settle in the common case.
    child.on("close", (code) => {
      probeExitCode = code;
      finish(capturedVersion());
    });

    // `exit` fires when the process terminates but BEFORE stdio is guaranteed
    // flushed/closed. The crux of the hang fix is that we never wait on `close`
    // alone: arm a short grace timer so a daemon grandchild holding the pipe
    // can't keep us pending. `close` (if it comes) clears this via `cleanup`.
    child.on("exit", (code) => {
      probeExitCode = code;
      if (settled || exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => {
        // `close` never came within the grace window, so a grandchild is still
        // holding the pipe open — reap the whole group before settling, else
        // the detached process the probe exists to kill leaks. (The `close`
        // path stays kill-free: it fires only once every fd-holder has exited.)
        killTree();
        finish(capturedVersion());
      }, EXIT_DRAIN_MS);
      exitGraceTimer.unref?.();
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
}

/**
 * The version `output` reports for the different program `rule` describes: a
 * line that starts with its name and a version at or above `fromVersion`.
 * Null when no line says so, which includes this agent's own CLI reporting a
 * lower version under the same name.
 */
export function reportedIncompatibleVersion(
  output: string,
  rule: { name: string; fromVersion: string }
): string | null {
  for (const rawLine of stripAnsiAndOscCodes(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(rule.name)) continue;
    const match = /^\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/.exec(
      line.slice(rule.name.length)
    );
    const version = match?.[1] ? semver.valid(match[1]) : null;
    if (version && semver.gte(version, rule.fromVersion)) return version;
  }
  return null;
}
