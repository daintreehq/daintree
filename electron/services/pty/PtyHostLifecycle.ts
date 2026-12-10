/**
 * PtyHostLifecycle - Owns the UtilityProcess fork/exit/restart loop for the PTY host.
 *
 * Encapsulates everything tied to a single host run: the `child` reference,
 * the `child-process-gone` deferred-classification race (Electron 37-41), the
 * full-jitter restart backoff, stdout/stderr log forwarding, and the
 * `readyPromise` lifecycle. PtyClient holds business state (broker, pending
 * spawns, watchdog) and reaches into the lifecycle through callbacks.
 *
 * Why this exists:
 *   - The exit handler ran ~70 lines of intertwined concerns inside PtyClient,
 *     mixing setImmediate deferral, restart scheduling, broker teardown, and
 *     orphan cleanup. Splitting the host-managing parts here keeps PtyClient
 *     focused on transport/correlation while still letting the existing
 *     adversarial/handshake/watchdog tests poke `child` for race simulation.
 *   - The `readyPromise` reassignment on each restart is a subtle invariant —
 *     having it owned here next to the resolve/reject pair removes a class of
 *     "wrong promise resolved" bugs.
 *
 * Behavior preserved:
 *   - `pendingChildProcessGoneReason` is consumed via `setImmediate` to bridge
 *     the Electron `exit`/`child-process-gone` ordering race (electron/electron#42283),
 *     where `exit` often fires before `child-process-gone` for utility-process
 *     crashes.
 *   - On Windows, the `child-process-gone` exitCode is preferred over the
 *     `exit` event's code as defense-in-depth for pre-41.0.4 builds and future
 *     regressions of the signed/unsigned mangling bug (fixed in
 *     electron/electron#50386, landed Electron 41.0.4).
 *   - Restart attempts use full jitter with a 100ms floor and a cap of
 *     `min(2^N * 1000ms, 10000ms)` per attempt N.
 *   - If `manualRestart()` already spawned a host during the setImmediate
 *     window, the deferred restart no-ops to avoid orphaning.
 */

import { app, utilityProcess, type UtilityProcess } from "electron";
import os from "os";
import path from "path";
import { performance } from "node:perf_hooks";
import { PERF_MARKS } from "../../../shared/perf/marks.js";
import type { HostLogEvent } from "../../../shared/types/host-log.js";
import type {
  CrashType,
  HostCrashPayload,
  PtyHostEvent,
  PtyHostRequest,
} from "../../../shared/types/pty-host.js";
import { mainBootAbsMs, markPerformance } from "../../utils/performance.js";
import { hostMessageLabel, spanEnd, spanStart } from "../../utils/stallAttribution.js";
import { describeProcessDeath } from "../processDeathDescription.js";
import { ptyHostHeapMb } from "./fabricConfig.js";
import { getTerminationIntent, noteTerminationIntent } from "../processTerminationIntent.js";

/**
 * Map an authoritative `child-process-gone` reason (Electron 37+) to our CrashType.
 * Used when `app.on("child-process-gone")` fires for the PTY host — the reason
 * string is more reliable than the exit-code heuristic in `classifyCrash()`.
 */
export function mapGoneReasonToCrashType(reason: string): CrashType {
  switch (reason) {
    case "oom":
    case "memory-eviction":
      return "OUT_OF_MEMORY";
    case "killed":
      return "SIGNAL_TERMINATED";
    case "clean-exit":
      return "CLEAN_EXIT";
    case "crashed":
    case "abnormal-exit":
    case "launch-failed":
    case "integrity-failure":
    default:
      return "UNKNOWN_CRASH";
  }
}

/**
 * Classify crash type based on exit code and signal.
 * Exit codes 137 (128+9=SIGKILL) and 134 (128+6=SIGABRT) often indicate OOM.
 */
export function classifyCrash(code: number | null, signal: string | null): CrashType {
  if (code === null) {
    return "SIGNAL_TERMINATED";
  }
  if (code === 0) {
    return "CLEAN_EXIT";
  }
  if (code === 137 || signal === "SIGKILL") {
    return "OUT_OF_MEMORY";
  }
  if (code === 134 || signal === "SIGABRT") {
    return "ASSERTION_FAILURE";
  }
  // POSIX convention: code > 128 encodes signal number (e.g. 143 = 128 + 15 = SIGTERM).
  // On Windows, large exit codes are uint32 NTSTATUS values (e.g. 0xC0000005 = 3221225477
  // for ACCESS_VIOLATION) — they are not signal-encoded and should fall through to
  // UNKNOWN_CRASH instead of misreporting as a POSIX signal termination.
  if (code > 128 && process.platform !== "win32") {
    return "SIGNAL_TERMINATED";
  }
  if (code !== 0) {
    return "UNKNOWN_CRASH";
  }
  return "CLEAN_EXIT";
}

const HOST_LOG_BUFFER_LIMIT = 64 * 1024;
const HOST_LOG_LINE_LIMIT = 4_000;
const RESTART_FLOOR_MS = 100;
const RESTART_CAP_BASE_MS = 1_000;
const RESTART_CAP_MAX_MS = 10_000;
/**
 * How long a disposing host gets to finish its own teardown and exit before
 * the backstop SIGKILLs it. Teardown tree-kills every terminal, trashed ones
 * included, inside one 2s `ps` probe window (`SYNC_PROBE_BUDGET_MS`), and
 * killing the host part way through leaves every terminal it had not reached
 * alive (#13167). Sized to clear that window while keeping the quit chain's
 * worst case — graceful kills, capture delivery and drain, then this wait —
 * inside `CLEANUP_TIMEOUT_MS`.
 */
export const DISPOSE_EXIT_TIMEOUT_MS = 3_000;

// Time-windowed crash-loop guard. Mirrors the constants in
// `CrashLoopGuardService` and `WorkspaceHostProcess` so the three guards
// follow the same policy: three crashes within the window trip the cap, and
// crashes spread further apart decay out lazily at crash-record-time.
// Constants are duplicated rather than imported because the guards operate at
// different layers (disk-persisted app-level vs. in-memory utility-process)
// and shouldn't be coupled. The alignment test
// (`crashGuardAlignment.test.ts`) asserts the three values stay in lockstep
// so the next person tuning one is forced to consider the others.
const CRASH_THRESHOLD = 3;
export const CRASH_WINDOW_MS = 30 * 60 * 1000;

export interface PtyHostLifecycleConfig {
  memoryLimitMb: number;
  electronDir: string;
  /**
   * UtilityProcess serviceName for this host run. Defaults to the legacy
   * "daintree-pty-host". PTY fabric shards pass a per-project name so crash
   * attribution (`child-process-gone` details.name) and process listings
   * identify the owning project; the gone-listener filter matches this exact
   * name, so a shard never consumes a sibling shard's crash reason.
   */
  serviceName?: string;
  /**
   * Read at each fork. When true the host defers its boot-time homedir pool
   * warm — used on project-restoring boots where the set-active-project that
   * follows ready immediately drains the pool to the project path, so the
   * homedir warm would only spawn shells for the drain to kill (#10393).
   */
  deferInitialPoolWarm?: () => boolean;
}

const DEFAULT_SERVICE_NAME = "daintree-pty-host";

export interface PtyHostLifecycleCallbacks {
  /** Forward each message from the child. PtyClient routes these via {@link routeHostEvent}. */
  onMessage: (event: PtyHostEvent) => void;
  /**
   * Called synchronously inside the exit handler, before the setImmediate
   * deferral. PtyClient uses this to: stop the watchdog, reject readyPromise
   * if !wasReady, run a first-pass orphan cleanup with the heuristic crash
   * type, clear the broker, and set shouldResyncProjectContext.
   */
  onExitSync: (info: {
    code: number | null;
    wasReady: boolean;
    fallbackCrashType: CrashType;
  }) => void;
  /**
   * Called inside the setImmediate deferral with the final crash classification.
   * PtyClient uses this to run a second orphan cleanup with the authoritative
   * crash type and to emit `host-crash-details` when crashType !== CLEAN_EXIT.
   */
  onCrashClassified: (info: {
    reportedCode: number | null;
    crashType: CrashType;
    signal: string | null;
    payload: HostCrashPayload | null;
  }) => void;
  /** Called when the restart cap is hit. PtyClient emits `host-crash`. */
  onMaxRestartsReached: (code: number | null) => void;
  /**
   * Called when `utilityProcess.fork()` itself throws. PtyClient emits
   * `host-crash` with code -1.
   */
  onForkFailed: (error: unknown) => void;
  /**
   * Called just before each *restart* fork (not the initial start). PtyClient
   * sets `needsRespawn=true` so its `ready` handler will replay pending spawns.
   */
  onBeforeRestart: () => void;
  /**
   * Work the next auto-restart fork must wait for. PtyClient returns the
   * crashed host's in-flight lineage reap: the replacement replays every
   * terminal on `ready`, so forking first would run a fresh copy beside a
   * survivor the reap has not killed yet (#13166).
   */
  restartBarrier?: () => Promise<void> | null;
  /** Returns whether PtyClient.isDisposed is true. */
  isDisposed: () => boolean;
  /**
   * Receive a structured entry the host already wrote to the shared log file.
   * Intercepted ahead of {@link onMessage} so a log never reaches the event
   * router, the domain bus, or the broker. PtyClient mirrors it into Main's
   * buffer and the renderer without writing it again (#12544).
   */
  onHostLog: (event: HostLogEvent) => void;
  /** Logger functions. Decoupled from any specific logger implementation. */
  logInfo: (message: string) => void;
  logWarn: (message: string) => void;
}

export class PtyHostLifecycle {
  /** Active UtilityProcess; null between exit and the next fork. Public for test access. */
  child: UtilityProcess | null = null;
  /** Public for test access — read by `isReady()` on PtyClient and the watchdog tick. */
  isInitialized = false;
  /**
   * Sliding window of recent crash timestamps. Lazy-pruned to entries within
   * `CRASH_WINDOW_MS` on each crash — no proactive reset, no setTimeout.
   * Public for test access.
   */
  crashTimestamps: number[] = [];
  /** Active restart timer; cleared on dispose / start / manualRestart. */
  restartTimer: NodeJS.Timeout | null = null;
  /** Force-kill backstop timer scheduled by dispose(); cleared by the child's `exit`. */
  private disposeTimer: NodeJS.Timeout | null = null;
  /**
   * Settles once a disposing host is gone: `true` when it exited cleanly on its
   * own, `false` when it crashed or the backstop had to SIGKILL it.
   */
  private disposeExit: Promise<boolean> | null = null;
  private resolveDisposeExit: ((exitedOnItsOwn: boolean) => void) | null = null;
  /** A SIGKILL asked for before the host spawned, held until it has a pid to signal. */
  private spawnKill: { child: UtilityProcess; onSpawn: () => void } | null = null;
  /**
   * Authoritative crash reason captured from `app.on("child-process-gone")`.
   * Consumed by the next `exit` handler via `setImmediate` deferral, since
   * Electron 37-41 has a documented race where `exit` often fires before
   * `child-process-gone` for utility-process crashes.
   */
  pendingChildProcessGoneReason: { reason: string; exitCode: number } | null = null;

  private childProcessGoneHandler:
    | ((event: Electron.Event, details: Electron.Details) => void)
    | null = null;

  /**
   * Drains the *current* child's stdout/stderr remainders. Replaced on every
   * fork, so buffers belong to one child and one stream and can never be
   * flushed into a successor's output.
   */
  private flushCurrentHostOutput: (() => void) | null = null;

  private readyPromise: Promise<void>;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;

  constructor(
    private readonly config: PtyHostLifecycleConfig,
    private readonly callbacks: PtyHostLifecycleCallbacks
  ) {
    this.readyPromise = this.createReadyPromise();
    this.registerChildProcessGoneListener();
  }

  /**
   * Mint a fresh readyPromise for the next fork. The no-op catch marks the
   * promise handled without consuming the rejection for real awaiters —
   * fork/pre-ready-crash rejections on a run nobody awaits (restart cycles,
   * fabric project shards) must not surface as unhandled rejections.
   */
  private createReadyPromise(): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    promise.catch(() => {});
    return promise;
  }

  /** Wait for the host to emit `ready`. Re-creates per fork; safe across restarts. */
  waitForReady(): Promise<void> {
    return this.readyPromise;
  }

  /**
   * Mark the host as ready. Called by PtyClient's `onReady` callback from the
   * event router. Returns false if the host is already dead (late ready event).
   */
  markReady(): boolean {
    if (!this.child) return false;
    this.isInitialized = true;
    // Do NOT clear `crashTimestamps` here — clearing on ready would defeat
    // the sliding window for a crash-ready-crash-ready loop, where each fresh
    // ready would wipe the history right before the next crash. The window
    // decays lazily at crash-record-time in `handleExit()`.
    if (this.readyResolve) {
      this.readyResolve();
      this.readyResolve = null;
      this.readyReject = null;
    }
    return true;
  }

  /** Whether the lifecycle is currently running a host. */
  isRunning(): boolean {
    return this.isInitialized && this.child !== null;
  }

  /**
   * User-initiated restart (e.g., from the renderer). Clears the crash window
   * so the new cycle starts with a fresh budget. No-ops if already disposed
   * or already running.
   */
  manualRestart(): void {
    if (this.callbacks.isDisposed()) {
      this.callbacks.logWarn("[PtyClient] Cannot manual restart - already disposed");
      return;
    }

    if (this.child !== null) {
      this.callbacks.logWarn("[PtyClient] Cannot manual restart - host process already exists");
      return;
    }

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.crashTimestamps = [];
    this.callbacks.logInfo("[PtyClient] Manual restart initiated");
    // Same barrier as the auto-restart: a user retry is just as able to replay
    // terminals beside survivors the crashed host's reap has not killed yet.
    const restart = () => {
      if (this.callbacks.isDisposed() || this.child !== null) return;
      // Again here: a crash classified while we waited (the deferred
      // setImmediate pass) must not eat into the fresh budget.
      this.crashTimestamps = [];
      this.callbacks.onBeforeRestart();
      this.start();
    };
    const barrier = this.callbacks.restartBarrier?.();
    if (barrier) {
      void barrier.then(restart, restart);
    } else {
      restart();
    }
  }

  /** Start the host. Used both for the initial spawn and subsequent restarts. */
  start(): void {
    if (this.callbacks.isDisposed()) {
      console.warn("[PtyClient] Cannot start host - already disposed");
      return;
    }

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    // Defensive: clear any stale crash reason from a prior host cycle. Under
    // normal flow the `exit` handler's setImmediate consumes this, but a missed
    // exit event (or out-of-band listener fire) would otherwise leak into the
    // next crash.
    this.pendingChildProcessGoneReason = null;

    this.isInitialized = false;
    this.readyPromise = this.createReadyPromise();

    const hostPath = path.join(this.config.electronDir, "pty-host-bootstrap.js");
    const heapMb = ptyHostHeapMb(this.config.memoryLimitMb);

    // Anchor cross-process timing for the host's per-phase marks. The child
    // has its own `performance.timeOrigin`, so we ship a wall-clock-aligned
    // float (sub-ms precision) and let the child subtract.
    const forkAbsMs = performance.timeOrigin + performance.now();
    markPerformance(PERF_MARKS.PTY_HOST_FORK_DISPATCHED);

    try {
      this.child = utilityProcess.fork(hostPath, [], {
        serviceName: this.config.serviceName ?? DEFAULT_SERVICE_NAME,
        stdio: "pipe",
        cwd: os.homedir(),
        // `--diagnostic-dir` redirects v8.setHeapSnapshotNearHeapLimit dumps
        // (set in pty-host.ts) into the app's logs directory instead of the
        // utility process CWD (homedir).
        execArgv: [
          `--max-old-space-size=${heapMb}`,
          // Cap the young generation: PTY relay churns short-lived strings with
          // a tiny live set, so an uncapped nursery (V8 scales it with machine
          // RAM) just commits slack pages per shard. 8 MB keeps scavenges
          // sub-millisecond at this allocation profile.
          "--max-semi-space-size=8",
          `--diagnostic-dir=${app.getPath("logs")}`,
          "--report-exclude-env",
        ],
        env: {
          ...(process.env as Record<string, string>),
          DAINTREE_USER_DATA: app.getPath("userData"),
          // Keep the host's ResourceGovernor budget in lockstep with the V8
          // cap above — the cap is RAM-scaled per shard, and a governor still
          // assuming 512 would throttle a 2 GB host at 25%.
          DAINTREE_PTY_HEAP_BUDGET_MB: String(heapMb),
          // Shard identity for per-process file scoping (emergency log) —
          // Electron does not expose serviceName to the child itself.
          DAINTREE_PTY_SHARD_SERVICE: this.config.serviceName ?? DEFAULT_SERVICE_NAME,
          // Forward packaged-build state to the pty host so dev-only diagnostics
          // (e.g. agent CLI CPU profiling via `DAINTREE_PROFILE_AGENT_STARTUP`)
          // can gate themselves on `!== "0"` without touching `app.isPackaged`.
          DAINTREE_IS_PACKAGED: app.isPackaged ? "1" : "0",
          DAINTREE_UTILITY_PROCESS_KIND: "pty-host",
          DAINTREE_PERF_FORK_ABS_MS: String(forkAbsMs),
          DAINTREE_PERF_MAIN_BOOT_ABS_MS: String(mainBootAbsMs),
          ...(this.config.deferInitialPoolWarm?.() ? { DAINTREE_PTY_DEFER_POOL_WARM: "1" } : {}),
          // node-pty 1.x hangs intermittently on Linux kernels with io_uring
          // enabled (microsoft/node-pty#630, closed as not planned). The fix
          // is permanent and must be set inside the explicit env object — a
          // mutation on process.env wouldn't survive utilityProcess.fork's
          // env override.
          ...(process.platform === "linux" ? { UV_USE_IO_URING: "0" } : {}),
        },
      });
    } catch (error) {
      console.error("[PtyClient] Failed to fork Pty Host:", error);
      if (this.readyReject) {
        this.readyReject(new Error("PTY host failed to start"));
        this.readyResolve = null;
        this.readyReject = null;
      }
      this.callbacks.onForkFailed(error);
      return;
    }

    this.installHostLogForwarding();

    this.child.on("message", (msg: PtyHostEvent) => {
      if (msg.type === "log") {
        this.callbacks.onHostLog(msg);
        return;
      }
      const startedAt = spanStart();
      try {
        this.callbacks.onMessage(msg);
      } finally {
        spanEnd(startedAt, "pty-host", hostMessageLabel(msg));
      }
    });

    // A fatal V8 error in the host, such as its heap cap. UtilityProcess is an
    // EventEmitter, so with no listener this would throw in main. The exit that
    // always follows owns crash accounting and the restart; the diagnostic
    // report stays out of the log.
    const child = this.child;
    child.on("error", (type, location) => {
      this.callbacks.logWarn(
        `[PtyClient] Pty Host ${this.serviceName} fatal error (pid=${child.pid ?? "unknown"}, heapMb=${heapMb}, type=${type}, location=${location})`
      );
    });

    child.on("exit", (code) => {
      this.dropSpawnKill(child);
      this.handleExit(code);
    });
  }

  private get serviceName(): string {
    return this.config.serviceName ?? DEFAULT_SERVICE_NAME;
  }

  /** Send one request to the host. Treats `postMessage` failure as a crash. */
  postMessage(request: PtyHostRequest): void {
    const child = this.child;
    if (!child) {
      console.warn("[PtyClient] Cannot send - host not running");
      return;
    }
    try {
      child.postMessage(request);
    } catch (error) {
      console.error("[PtyClient] postMessage failed:", error);
      if (this.child === child) this.forceKill(child, "postMessage failed");
    }
  }

  /**
   * Tear down the lifecycle. Called from PtyClient.dispose() — clears timers,
   * removes the child-process-gone listener and asks the host to dispose. The
   * returned promise settles `true` when the host exits cleanly on its own, or
   * `false` when it dies otherwise or the backstop SIGKILLs it after
   * {@link DISPOSE_EXIT_TIMEOUT_MS}.
   */
  dispose(): Promise<boolean> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    if (this.childProcessGoneHandler) {
      app.off("child-process-gone", this.childProcessGoneHandler);
      this.childProcessGoneHandler = null;
    }
    this.pendingChildProcessGoneReason = null;

    if (this.disposeExit) return this.disposeExit;
    if (!this.child) return Promise.resolve(true);

    this.disposeExit = new Promise<boolean>((resolve) => {
      this.resolveDisposeExit = resolve;
    });
    // Armed before the request goes out so an immediate exit finds it in place.
    // Unref'd so the backstop never holds the Electron event loop alive.
    this.disposeTimer = setTimeout(() => {
      this.disposeTimer = null;
      this.forceKillDisposingHost();
      this.settleDisposeExit(false);
    }, DISPOSE_EXIT_TIMEOUT_MS);
    this.disposeTimer.unref?.();
    this.postMessage({ type: "dispose" });
    return this.disposeExit;
  }

  private forceKillDisposingHost(): void {
    const child = this.child;
    if (!child) return;
    if (this.forceKill(child, "dispose backstop") !== "sent") return;
    console.warn(
      `[PtyClient] ${this.serviceName} did not exit ${DISPOSE_EXIT_TIMEOUT_MS}ms after dispose; sent SIGKILL`
    );
  }

  /**
   * Deliberately NOT `child.kill()` (#11069): on macOS `UtilityProcess.kill()`
   * blocks main for up to 2s waiting for the child to die, and on POSIX its
   * SIGTERM would cut the host's terminal teardown short anyway. A raw SIGKILL
   * is non-blocking. `this.child` stays set — the `exit` event nulls it.
   *
   * A host that has not spawned has no pid yet, so the signal waits for
   * `spawn`; repeated asks while it waits share the one listener, and an exit
   * before spawn drops it. The intent is noted when the signal actually goes
   * out, so a late spawn cannot outlive its TTL.
   */
  private forceKill(
    child: UtilityProcess,
    reason: string
  ): "sent" | "deferred" | "gone" | "failed" {
    const pid = child.pid;
    if (pid === undefined) {
      if (this.spawnKill?.child === child) return "deferred";
      const onSpawn = (): void => {
        if (this.spawnKill?.onSpawn !== onSpawn) return;
        this.spawnKill = null;
        this.forceKill(child, reason);
      };
      this.spawnKill = { child, onSpawn };
      child.once("spawn", onSpawn);
      return "deferred";
    }
    noteTerminationIntent({ serviceName: this.serviceName }, reason);
    try {
      process.kill(pid, "SIGKILL");
      return "sent";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "gone";
      console.warn(`[PtyClient] Failed to kill host (${reason}):`, error);
      return "failed";
    }
  }

  private dropSpawnKill(child: UtilityProcess): void {
    const pending = this.spawnKill;
    if (pending?.child !== child) return;
    this.spawnKill = null;
    child.off("spawn", pending.onSpawn);
  }

  private settleDisposeExit(exitedOnItsOwn: boolean): void {
    if (this.disposeTimer) {
      clearTimeout(this.disposeTimer);
      this.disposeTimer = null;
    }
    const resolve = this.resolveDisposeExit;
    this.resolveDisposeExit = null;
    resolve?.(exitedOnItsOwn);
  }

  /**
   * Register the `child-process-gone` listener once. Filtered to our PTY host
   * by `type === "Utility"` and `name === "daintree-pty-host"`. The handler
   * only records the reason; the `exit` handler consumes it via setImmediate.
   */
  private registerChildProcessGoneListener(): void {
    if (this.childProcessGoneHandler) return;
    const handler = (_event: Electron.Event, details: Electron.Details): void => {
      if (this.callbacks.isDisposed()) return;
      if (details.type !== "Utility") return;
      // Electron 41 populates `name` from `serviceName` at runtime, but both
      // fields are typed as optional. Accept either to stay resilient to
      // future runtime changes or edge cases where only one is set. Matches
      // this lifecycle's own serviceName exactly so fabric shards never
      // consume a sibling shard's crash reason.
      const expectedName = this.config.serviceName ?? DEFAULT_SERVICE_NAME;
      const matchesHost = details.name === expectedName || details.serviceName === expectedName;
      if (!matchesHost) return;
      this.pendingChildProcessGoneReason = {
        reason: details.reason,
        exitCode: details.exitCode,
      };
    };
    this.childProcessGoneHandler = handler;
    app.on("child-process-gone", handler);
  }

  private handleExit(code: number | null): void {
    // Only a clean exit means the host finished its teardown; a crash, signal
    // or failed cleanup mid-dispose did not.
    this.settleDisposeExit(code === 0);
    this.flushHostOutputBuffers();
    // UtilityProcess exit event doesn't provide signal, but we can infer from
    // the POSIX exit-code convention (`code = 128 + signum`). On Windows, exit
    // codes above 128 are uint32 NTSTATUS values (e.g. 0xC0000005 = 3221225477
    // for ACCESS_VIOLATION), so the heuristic would emit nonsense like
    // "SIG3221225349" into host-crash-details — gate it to non-Windows only.
    const signal =
      code !== null && code > 128 && process.platform !== "win32" ? `SIG${code - 128}` : null;
    const fallbackCrashType = classifyCrash(code, signal);

    const wasReady = this.isInitialized;
    this.isInitialized = false;
    this.child = null; // Prevent posting to dead process

    if (this.callbacks.isDisposed()) {
      // Expected shutdown - drop any buffered reason so it can't leak.
      this.pendingChildProcessGoneReason = null;
      this.callbacks.onExitSync({ code, wasReady, fallbackCrashType });
      return;
    }

    // If host crashed before ready, reject the promise so startup doesn't hang
    if (!wasReady && this.readyReject) {
      this.readyReject(new Error("PTY host exited before ready"));
      this.readyResolve = null;
      this.readyReject = null;
    }

    this.callbacks.onExitSync({ code, wasReady, fallbackCrashType });

    // `exit`/`child-process-gone` ordering race (electron/electron#42283): `exit`
    // often fires before `child-process-gone` for utility-process crashes. Defer
    // crash classification by one event loop tick so the authoritative reason
    // can arrive; fall back to the exit-code heuristic when no reason was
    // captured in time.
    setImmediate(() => {
      if (this.callbacks.isDisposed()) {
        this.pendingChildProcessGoneReason = null;
        return;
      }

      const gone = this.pendingChildProcessGoneReason;
      this.pendingChildProcessGoneReason = null;
      const crashType: CrashType = gone ? mapGoneReasonToCrashType(gone.reason) : fallbackCrashType;
      // Prefer the authoritative exit code from `child-process-gone` over the
      // (sometimes unreliable) one from `exit` — defense-in-depth for pre-41.0.4
      // builds and future regressions of the Windows signed/unsigned mangling
      // bug (fixed in electron/electron#50386, landed Electron 41.0.4).
      const reportedCode = gone ? gone.exitCode : code;

      const serviceName = this.serviceName;
      this.callbacks.logWarn(
        gone
          ? `[PtyClient] Pty Host ${serviceName} ${describeProcessDeath(
              gone.reason,
              gone.exitCode,
              {
                intent: getTerminationIntent({ serviceName }),
              }
            )}`
          : `[PtyClient] Pty Host ${serviceName} exited with code ${reportedCode}` +
              (crashType !== "CLEAN_EXIT" ? ` (${crashType})` : "")
      );

      const payload: HostCrashPayload | null =
        crashType !== "CLEAN_EXIT"
          ? {
              code: reportedCode,
              // When we have an authoritative reason, trust it and clear the
              // derived-from-exit-code signal string.
              signal: gone ? null : signal,
              crashType,
              timestamp: Date.now(),
            }
          : null;

      this.callbacks.onCrashClassified({
        reportedCode,
        crashType,
        signal: gone ? null : signal,
        payload,
      });

      // If `manualRestart()` already spawned a new host during the defer
      // window, don't schedule a second auto-restart — it would orphan that host.
      if (this.child !== null) return;

      // Time-windowed sliding crash counter. Lazy-prune entries older than
      // the window, then append the current crash. Three crashes within the
      // window trip the cap; crashes spread further apart decay out.
      const crashAt = Date.now();
      this.crashTimestamps = this.crashTimestamps.filter((t) => crashAt - t < CRASH_WINDOW_MS);
      this.crashTimestamps.push(crashAt);

      if (this.crashTimestamps.length < CRASH_THRESHOLD) {
        const windowAttempt = this.crashTimestamps.length;
        // Full jitter with floor: break deterministic retry lockstep while
        // keeping a minimum wait so instant-fail crashes don't spin the CPU.
        const cap = Math.min(RESTART_CAP_BASE_MS * Math.pow(2, windowAttempt), RESTART_CAP_MAX_MS);
        const delay =
          RESTART_FLOOR_MS + Math.floor(Math.random() * Math.max(0, cap - RESTART_FLOOR_MS));

        if (this.restartTimer) {
          clearTimeout(this.restartTimer);
        }
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null;
          const restart = () => {
            if (this.callbacks.isDisposed() || this.child !== null) return;
            this.callbacks.onBeforeRestart();
            this.start();
          };
          const barrier = this.callbacks.restartBarrier?.();
          if (barrier) {
            void barrier.then(restart, restart);
          } else {
            restart();
          }
        }, delay);
        this.restartTimer.unref?.();
      } else {
        console.error(
          `[PtyClient] Max restart attempts reached (${CRASH_THRESHOLD} crashes in ${CRASH_WINDOW_MS}ms), giving up`
        );
        this.callbacks.onMaxRestartsReached(reportedCode);
      }
    });
  }

  private installHostLogForwarding(): void {
    if (!this.child) return;

    // Buffers live with the child that produced them. A restart installs a
    // fresh pair, so a dead pipe draining late can neither be silently
    // dropped nor flush its successor's partial line.
    const buffers: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };

    const append = (kind: "stdout" | "stderr", chunk: Buffer): void => {
      buffers[kind] += chunk.toString("utf8");
      if (buffers[kind].length > HOST_LOG_BUFFER_LIMIT) {
        buffers[kind] = buffers[kind].slice(-HOST_LOG_BUFFER_LIMIT);
      }

      const lines = buffers[kind].split(/\r?\n/);
      buffers[kind] = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (!trimmed) continue;
        this.logHostOutputLine(kind, trimmed);
      }
    };

    // Flush one stream only: the other may still be mid-line, and clearing it
    // here would split a crash trace across two records.
    const flush = (kind: "stdout" | "stderr"): void => {
      const remainder = buffers[kind].trim();
      buffers[kind] = "";
      if (remainder) this.logHostOutputLine(kind, remainder);
    };

    this.flushCurrentHostOutput = () => {
      flush("stdout");
      flush("stderr");
    };

    const stdout = (this.child as unknown as { stdout?: NodeJS.ReadableStream }).stdout;
    const stderr = (this.child as unknown as { stderr?: NodeJS.ReadableStream }).stderr;

    stdout?.on("data", (chunk: Buffer) => append("stdout", chunk));
    stderr?.on("data", (chunk: Buffer) => append("stderr", chunk));
    // Swallow post-exit pipe errors so an unhandled Readable error can't
    // surface as an uncaughtException after the host is already shutting down.
    stdout?.on("error", () => {});
    stderr?.on("error", () => {});
    // 'exit' fires before the pipes finish draining, so the tail of a crash
    // trace arrives after the exit-time flush has already run.
    stdout?.on("close", () => flush("stdout"));
    stderr?.on("close", () => flush("stderr"));
  }

  private logHostOutputLine(kind: "stdout" | "stderr", line: string): void {
    const clamped =
      line.length > HOST_LOG_LINE_LIMIT ? `${line.slice(0, HOST_LOG_LINE_LIMIT)}…` : line;
    const message = `[PtyHost] ${clamped}`;
    if (kind === "stderr") {
      this.callbacks.logWarn(message);
    } else {
      this.callbacks.logInfo(message);
    }
  }

  private flushHostOutputBuffers(): void {
    this.flushCurrentHostOutput?.();
  }
}
