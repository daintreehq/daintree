import { utilityProcess, UtilityProcess, app, MessagePortMain } from "electron";
import { EventEmitter } from "events";
import { createHash } from "crypto";
import path from "path";
import os from "os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "url";
import type {
  WorkspaceHostRequest,
  WorkspaceHostEvent,
  WorkspaceClientConfig,
  MonitorConfig,
  WorkspaceHostDisposePending,
  WorkspaceHostDisposePhase,
  StatusDownloadGate,
} from "../../shared/types/workspace-host.js";
import { PERF_MARKS } from "../../shared/perf/marks.js";
import { BrokerError, RequestResponseBroker } from "./rpc/RequestResponseBroker.js";
import { dispatchForgeRpc } from "./forgeRpcServer.js";
import { WorktreeSetupRpcServer } from "./worktreeSetupRpcServer.js";
import { createLogger, ingestHostLogEvent } from "../utils/logger.js";
import { describeProcessDeath } from "./processDeathDescription.js";
import { mainBootAbsMs, markPerformance } from "../utils/performance.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import { getForgeProviderImplEntries } from "./forgeProviderRegistry.js";
import type { ForgeProviderMatcher } from "../../shared/utils/forgeHostnames.js";
import type { WorkspacePollingPolicy } from "../../shared/types/powerPolicy.js";
import { getTerminationIntent, noteTerminationIntent } from "./processTerminationIntent.js";
import { noteChildProcessFatalError } from "./childProcessExitReport.js";
import { ACTIVE_PRESSURE_STALE_MS, readActiveMemoryPressure } from "./activeMemoryPressure.js";

const logger = createLogger("main:WorkspaceHost");
const logInfo = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.info(msg, ctx) : logger.info(msg);
const logWarn = (msg: string, ctx?: Record<string, unknown>) =>
  ctx ? logger.warn(msg, ctx) : logger.warn(msg);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The host acks and exits ~500ms after `dispose` (its write-tail window) and
// arms its own hard exit at 1s; the margin covers IPC delivery and a host
// whose thread is briefly blocked in a native unsubscribe.
const DISPOSE_KILL_TIMEOUT_MS = 1_500;
// After `disposed` the host exits on its next turn, so the exit is expected
// almost immediately — but an ack is a promise, not proof of death.
const DISPOSE_EXIT_AFTER_ACK_GRACE_MS = 500;

/** Why the pool (or anyone else) retired the host. Logged, never branched on. */
export type WorkspaceHostDisposeReason =
  | "idle-grace"
  | "warm-cap"
  | "memory-pressure"
  | "evicted"
  | "relocation"
  | "git-initialized"
  | "ready-failed"
  | "init-failed"
  | "pool-dispose"
  | "unspecified";

type DisposeKillReason = "no-ack" | "no-exit-after-ack";

interface DisposeTrace {
  reason: WorkspaceHostDisposeReason;
  startedAt: number;
  lastProgress: {
    phase: WorkspaceHostDisposePhase;
    elapsedMs: number;
    pending: WorkspaceHostDisposePending;
  } | null;
  ack: {
    receivedAt: number;
    elapsedMs: number;
    settled: boolean;
    pending: WorkspaceHostDisposePending;
  } | null;
  kill: { sentAt: number; reason: DisposeKillReason } | null;
}

// Caps on the raw stdout/stderr we mirror from the host. The buffer bound stops
// a host that never emits a newline from growing without limit; the line bound
// keeps one runaway line from dominating a log record.
const HOST_LOG_BUFFER_LIMIT = 64 * 1024;
const HOST_LOG_LINE_LIMIT = 4_000;

const RESTART_FLOOR_MS = 100;
const RESTART_CAP_BASE_MS = 1_000;
const RESTART_CAP_MAX_MS = 10_000;

// Monitor-config pushes are fire-and-forget, so no broker entry ever owns the
// response. Keep the required protocol field compact instead of minting an ID.
const UNTRACKED_MONITOR_CONFIG_REQUEST_ID = "";

// Time-windowed crash-loop guard. Mirrors the constants in PtyHostLifecycle
// and CrashLoopGuardService so the three guards follow the same policy: three
// crashes within the window trip the cap, and crashes spread further apart
// decay out lazily at crash-record-time. Duplicated rather than imported
// because the guards operate at independent layers. The alignment test
// (`crashGuardAlignment.test.ts`) asserts the three values stay in lockstep
// so the next person tuning one is forced to consider the others.
const CRASH_THRESHOLD = 3;
export const CRASH_WINDOW_MS = 30 * 60 * 1000;

// Slow-OOM crash-loop detector. The burst guard above only trips when three
// crashes land inside a single *fixed* 30-minute window. A host that OOMs every
// 6-11 minutes restarts cleanly between crashes, and because the OOM cadence is
// jittery (each crash writes a ~55 MB near-heap-limit snapshot, and GC during
// the dump buys irregular extra time) the oldest timestamp routinely decays out
// of the window before the third crash lands — so the burst guard never trips
// and the host loops in "Reconnecting…" forever (#10729).
//
// This secondary detector keys on the *interval between consecutive crashes*
// instead of a fixed window, which is robust to that jitter: when two
// consecutive crashes are each less than `OOM_LOOP_INTERVAL_MS` apart, the
// process is in a slow loop and we give up (emit `host-crash`) instead of
// restarting again. 20 minutes is deliberately wider than the burst guard's
// effective reach (~15-min cadence — at wider spacing the 30-min/3 window can no
// longer hold three entries) so this strictly extends detection to the slow
// loops the burst guard misses, while still covering the reported 6-11 min band.
//
// Intentionally NOT part of the `crashGuardAlignment.test.ts` triad — it tracks
// a distinct concept (inter-crash cadence, not a fixed window) and is named so
// it cannot be confused with the aligned CRASH_WINDOW_MS/CRASH_THRESHOLD pair.
const OOM_LOOP_INTERVAL_MS = 20 * 60 * 1000;
const OOM_LOOP_THRESHOLD = 2;

// A machine swapping hard can page a healthy host out for longer than the
// heartbeat watchdog allows, and every restart misses its heartbeats again, so
// the guards above give it up (#18295). Those kills still count — respawning
// into a stalled machine only adds load — but a give-up caused by one waits for
// the pressure to clear and tries again. The kill counts as caused by pressure
// when the monitor's active-pressure reading said so at it or at an earlier
// kill in the crash window, or, since samples can be five minutes apart, when
// the first newer sample, taken no later than a reading stays fresh, does. The
// retry needs this many consecutive monitor samples taken after the give-up and
// showing no active pressure, so it comes no faster than the monitor samples
// (60s, up to 300s when no window is visible).
export const PRESSURE_RECOVERY_CLEAR_SAMPLES = 2;
const PRESSURE_RECOVERY_POLL_MS = 30_000;
// A recovered host given up again within the crash window waits this long
// before its next retry, doubling each time, so a host whose own startup brings
// the pressure back is not respawned every few minutes.
export const PRESSURE_RECOVERY_BACKOFF_BASE_MS = 5 * 60_000;
// Capped below the slow-loop interval, so a retry still lands while the last
// crashes hold the budget spent and one more kill gives up at once.
const PRESSURE_RECOVERY_BACKOFF_MAX_MS = 15 * 60_000;

interface WatchdogKill {
  child: UtilityProcess;
  killedAt: number;
  /** When the active-pressure reading seen at the kill was sampled; null if none. */
  readingAt: number | null;
  /** That reading, or one at an earlier kill in the crash window, said pressure. */
  underPressure: boolean;
}

export class WorkspaceHostProcess extends EventEmitter {
  private child: UtilityProcess | null = null;
  private config: Required<WorkspaceClientConfig>;
  private isInitialized = false;
  private isDisposed = false;
  readonly projectPath: string;
  private readonly serviceName: string;

  private healthCheckInterval: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private disposeTimer: NodeJS.Timeout | null = null;
  /**
   * What happened between sending `dispose` and the child's `exit`: the host's
   * own reports and whether we had to signal it. The outcome is read from this
   * state, never from the exit code, which does not reliably tell a SIGKILL
   * from a clean exit across platforms.
   */
  private disposeTrace: DisposeTrace | null = null;
  /**
   * Sliding window of recent crash timestamps. Lazy-pruned to entries within
   * `CRASH_WINDOW_MS` on each crash — no proactive reset, no setTimeout.
   * Three crashes within the window trip the cap and emit `host-crash`.
   */
  private crashTimestamps: number[] = [];
  /**
   * Timestamp of the previous crash, used by the slow-OOM detector to measure
   * the interval between consecutive crashes. `null` until the first crash.
   */
  private previousCrashAt: number | null = null;
  /**
   * Count of consecutive crashes whose interval from the prior crash was under
   * `OOM_LOOP_INTERVAL_MS`. Reset whenever a crash follows a longer gap. Tripping
   * `OOM_LOOP_THRESHOLD` signals a slow OOM crash-loop (#10729). In-memory only —
   * the loop persists within a single session, so it needs no disk backing.
   */
  private consecutiveShortCrashIntervals = 0;
  /**
   * The child the heartbeat watchdog last killed, and whether the system was
   * reporting memory pressure when it did. Read by that child's exit handler,
   * so a kill is never attributed to a later child.
   */
  private watchdogKill: WatchdogKill | null = null;
  /** Polls for the end of a pressure episode after a give-up it caused (#18295). */
  private pressureRecoveryTimer: NodeJS.Timeout | null = null;
  /** When the last pressure recovery restarted the host; null after a manual restart. */
  private lastPressureRecoveryAt: number | null = null;
  /** Give-ups in a row, each within the crash window of the recovery before it. */
  private pressureRecoveryRepeats = 0;
  /** The last watchdog kill whose active-pressure reading said pressure. */
  private lastPressureKillAt: number | null = null;
  /**
   * Authoritative crash reason captured from `app.on("child-process-gone")`.
   * Consumed by the next `exit` handler via `setImmediate` deferral, since the
   * Electron `exit`/`child-process-gone` ordering race (electron/electron#42283)
   * causes `exit` to often fire before `child-process-gone` for utility-process
   * crashes. This is distinct from the Windows exit-code mangling bug
   * (electron/electron#50386, fixed in Electron 41.0.4).
   */
  private pendingChildProcessGoneReason: { reason: string; exitCode: number } | null = null;
  private childProcessGoneHandler:
    ((event: Electron.Event, details: Electron.Details) => void) | null = null;
  private isHealthCheckPaused = false;
  private isWaitingForHandshake = false;
  private handshakeTimeout: NodeJS.Timeout | null = null;
  private missedHeartbeats = 0;
  private readonly MAX_MISSED_HEARTBEATS = 3;

  private broker = new RequestResponseBroker({
    idPrefix: "workspace",
    // Slow git ops (project-pulse, file-diff, create-worktree) need the legacy
    // 30s ceiling; collapsing to the broker's 5s default would break them.
    defaultTimeoutMs: 30000,
  });

  private readyPromise: Promise<void>;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;

  /** Replayed on every `ready` — the child's message listener isn't attached
   * until after `ready`, so pushing at fork time would silently drop. */
  private logLevelOverridesCache: Record<string, string> = {};

  /** Last GitHub fetch-throttle multiplier relayed from main. Replayed on
   * every `ready` (initial + restarts) so a host restart doesn't silently
   * revert monitor fetch cadence to the unthrottled default. */
  private fetchThrottleMultiplierCache = 1;
  private statusDownloadGateCache: StatusDownloadGate = "open";
  private readonly disposeCallbacks: Array<() => void> = [];

  /** Last forge provider-matcher table relayed from main. Replayed on every
   * `ready` (initial + restarts) so a restarted host can still resolve remote
   * URLs to provider ids. `null` until the first relay — nothing is pushed
   * before the registry has reported, keeping monitors at their unmatched
   * initial state. */
  private forgeProviderMatchersCache: ForgeProviderMatcher[] | null = null;

  /** Accumulated monitor config (poll/fetch intervals, watcher cap) relayed
   * from main. Merged per-field because callers push partial configs (the
   * focus throttle sends poll intervals only; the resource profile adds fetch
   * cadence and watcher cap). Replayed on every `ready` so a host restart
   * doesn't silently revert to the in-host balanced defaults. `null` until
   * the first push. */
  private monitorConfigCache: MonitorConfig | null = null;

  /** The app-wide workspace power policy, replayed on every `ready` alongside
   * the monitor config. Without it a restarted or prewarmed host boots with
   * every permission granted — watching, fetching, unattenuated — regardless
   * of whether the screen is locked or every window is hidden, and stays that
   * way until the next policy change happens to fire. `null` until the first
   * push, which means nothing has ever narrowed it. */
  private workspacePolicyCache: WorkspacePollingPolicy | null = null;

  /** Buffers for line-splitting stdout/stderr from the forked host. Forking
   * with `stdio:"pipe"` (instead of `"inherit"`) isolates the host from the
   * main process's fd 2 — critical on AppImage GUI launches where fd 2 points
   * to a dead pty that returns EIO on write. See issue #5588. */
  /**
   * Drains the *current* child's stdout/stderr remainders. Replaced on every
   * fork, so buffers belong to one child and one stream and can never be
   * flushed into a successor's output.
   */
  private flushCurrentHostOutput: (() => void) | null = null;

  /** Runs plugin worktree setup steps for this host's project (#13807). */
  private readonly worktreeSetupRpc: WorktreeSetupRpcServer;

  constructor(projectPath: string, config: Required<WorkspaceClientConfig>) {
    super();
    this.projectPath = projectPath;
    this.config = config;
    this.worktreeSetupRpc = new WorktreeSetupRpcServer(projectPath, (request) =>
      this.send(request)
    );

    const safeName = path
      .basename(projectPath)
      .replace(/[^a-zA-Z0-9_-]/g, "-")
      .slice(0, 40);
    // Hash the full path to disambiguate same-basename projects (e.g.
    // `/workspaces/a/api` and `/workspaces/b/api`). Without this suffix the
    // per-instance `child-process-gone` filter would match both hosts and
    // cross-attribute crash reasons.
    const pathHash = createHash("sha1").update(projectPath).digest("hex").slice(0, 8);
    this.serviceName = `daintree-workspace-host:${safeName}-${pathHash}`;

    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });

    this.registerChildProcessGoneListener();
    this.startHost();
  }

  async waitForReady(): Promise<void> {
    return this.readyPromise;
  }

  isReady(): boolean {
    return this.isInitialized && this.child !== null;
  }

  generateRequestId(): string {
    return this.broker.generateId();
  }

  send(request: WorkspaceHostRequest): boolean {
    if (!this.child) {
      console.warn(`[WorkspaceHost:${this.serviceName}] Cannot send - host not running`);
      return false;
    }
    try {
      this.child.postMessage(request);
      return true;
    } catch (error) {
      console.error(`[WorkspaceHost:${this.serviceName}] Failed to send message:`, error);
      return false;
    }
  }

  /**
   * Transfer a MessagePort for the new worktree port protocol (Phase 1).
   * Supports request/response correlation and scoped event delivery.
   * `portId` names it for {@link detachWorktreePort}: the transfer neuters
   * `port` here, so closing it in this process never reaches the host.
   */
  attachWorktreePort(port: MessagePortMain, portId: number): boolean {
    if (!this.child || this.isDisposed) return false;
    try {
      this.child.postMessage(
        { type: "attach-worktree-port", portId } satisfies WorkspaceHostRequest,
        [port]
      );
      return true;
    } catch (error) {
      console.error(`[WorkspaceHost:${this.serviceName}] Failed to attach worktree port:`, error);
      return false;
    }
  }

  /**
   * Have the host close the worktree port attached as `portId`, so it stops
   * posting into a view that was cached, frozen, or destroyed (#17037). A host
   * that never held it (its previous process did) ignores the id.
   */
  detachWorktreePort(portId: number): void {
    if (!this.child || this.isDisposed) return;
    try {
      this.child.postMessage({
        type: "detach-worktree-port",
        portId,
      } satisfies WorkspaceHostRequest);
    } catch (error) {
      console.error(`[WorkspaceHost:${this.serviceName}] Failed to detach worktree port:`, error);
    }
  }

  sendWithResponse<T>(
    request: WorkspaceHostRequest & { requestId: string },
    timeoutMs: number = 30000
  ): Promise<T> {
    if (this.isDisposed) {
      return Promise.reject(
        new BrokerError("APP_SHUTDOWN", "WorkspaceHostProcess disposed", {
          projectScopeId: this.projectPath,
        })
      );
    }
    if (!this.child) {
      return Promise.reject(
        new BrokerError("HOST_EXITED", "Workspace Host not running", {
          projectScopeId: this.projectPath,
        })
      );
    }

    const promise = this.broker.register<T>(request.requestId, {
      method: request.type,
      timeoutMs,
    });

    try {
      if (!this.child) {
        throw new BrokerError("HOST_EXITED", "Workspace Host not running", {
          projectScopeId: this.projectPath,
        });
      }
      this.child.postMessage(request);
    } catch (error) {
      this.broker.reject(
        request.requestId,
        error instanceof Error ? error : new Error(String(error))
      );
    }

    // The broker emits plain BrokerError("TIMEOUT", ...) on timeout; callers
    // here have always seen projectScopeId on the rejection, so wrap to preserve
    // that contract without re-running the timer.
    return promise.catch((err: unknown) => {
      if (
        err instanceof BrokerError &&
        err.code === "TIMEOUT" &&
        err.projectScopeId === undefined
      ) {
        throw new BrokerError("TIMEOUT", "Request timeout", {
          projectScopeId: this.projectPath,
        });
      }
      throw err;
    });
  }

  /**
   * Update the cached overrides and push immediately if initialized. On
   * restart, `ready` replays the cached map automatically.
   */
  setLogLevelOverrides(overrides: Record<string, string>): void {
    this.logLevelOverridesCache = { ...overrides };
    if (this.isInitialized && this.child) {
      this.send({ type: "set-log-level-overrides", overrides: this.logLevelOverridesCache });
    }
  }

  /**
   * Update the cached fetch-throttle multiplier and push immediately if
   * initialized. On restart, `ready` replays the cached value automatically.
   */
  private async relayForgeCredentialsFromRegistry(): Promise<void> {
    for (const [providerId, impl] of getForgeProviderImplEntries()) {
      try {
        const credentials = await impl.getCredentials();
        if (!credentials) continue;
        if (this.isDisposed || !this.isInitialized) return;
        this.send({ type: "update-forge-credentials", providerId, credentials });
      } catch {
        // A provider that cannot produce credentials must not block the
        // replay of the remaining providers (or the ready handling).
      }
    }
  }

  /**
   * Whether status passes may run, from what Main has seen of `.git`. A restart
   * replays it on `ready`, before its `load-project` can start any pass. Sent
   * only when it changes, since it is re-derived on every change to the counts.
   */
  setStatusDownloadGate(gate: StatusDownloadGate): void {
    if (gate === this.statusDownloadGateCache) return;
    this.statusDownloadGateCache = gate;
    if (this.isInitialized && this.child) {
      this.send({ type: "set-status-download-gate", gate });
    }
  }

  /** `callback` runs once this host is disposed. A crash restart doesn't count. */
  onDispose(callback: () => void): void {
    this.disposeCallbacks.push(callback);
  }

  relayFetchThrottle(multiplier: number): void {
    this.fetchThrottleMultiplierCache = multiplier;
    if (this.isInitialized && this.child) {
      this.send({ type: "apply-fetch-throttle", multiplier: this.fetchThrottleMultiplierCache });
    }
  }

  /**
   * Merge the partial config into the cache and push immediately if
   * initialized. On restart, `ready` replays the merged cache automatically.
   */
  updateMonitorConfig(config: MonitorConfig): void {
    this.monitorConfigCache = { ...this.monitorConfigCache, ...config };
    if (this.isInitialized && this.child) {
      this.send({
        type: "update-monitor-config",
        requestId: UNTRACKED_MONITOR_CONFIG_REQUEST_ID,
        config,
      });
    }
  }

  /**
   * Record the workspace power policy for replay, and optionally deliver it
   * now. The cache is written even when `deliver` is false: a dormant host
   * that is skipped for a grant still has to come back from a restart holding
   * the policy that is actually in force, not the all-permissions default.
   */
  setWorkspacePowerPolicy(policy: WorkspacePollingPolicy, deliver: boolean): void {
    this.workspacePolicyCache = { ...policy };
    if (deliver && this.isInitialized && this.child) {
      this.send({ type: "set-workspace-power-policy", policy });
    }
  }

  /**
   * Deliver the cached policy now. For a host that was skipped for a grant
   * while it sat dormant: it re-attaches holding a withdrawn policy it would
   * otherwise keep reconciling against until an unrelated policy change fired.
   * No-op before the first push — nothing has ever narrowed the default.
   */
  flushWorkspacePowerPolicy(): void {
    if (this.workspacePolicyCache === null) return;
    if (this.isInitialized && this.child) {
      this.send({ type: "set-workspace-power-policy", policy: this.workspacePolicyCache });
    }
  }

  /**
   * Update the cached forge provider-matcher table and push immediately if
   * initialized. On restart, `ready` replays the cached table automatically.
   */
  relayForgeProviderMatchers(matchers: ForgeProviderMatcher[]): void {
    this.forgeProviderMatchersCache = matchers;
    if (this.isInitialized && this.child) {
      this.send({ type: "forge-provider-matchers", matchers: this.forgeProviderMatchersCache });
    }
  }

  pauseHealthCheck(): void {
    if (this.isHealthCheckPaused) return;
    this.isHealthCheckPaused = true;
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.handshakeTimeout) {
      clearTimeout(this.handshakeTimeout);
      this.handshakeTimeout = null;
    }
    this.isWaitingForHandshake = false;
  }

  resumeHealthCheck(): void {
    if (!this.isHealthCheckPaused) return;
    if (!this.isInitialized || !this.child) {
      this.isHealthCheckPaused = false;
      return;
    }

    this.isHealthCheckPaused = false;

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.handshakeTimeout) {
      clearTimeout(this.handshakeTimeout);
      this.handshakeTimeout = null;
    }

    this.isWaitingForHandshake = true;
    this.send({ type: "health-check" });

    this.handshakeTimeout = setTimeout(() => {
      if (this.isWaitingForHandshake) {
        this.isWaitingForHandshake = false;
        this.handshakeTimeout = null;
        this.startHealthCheckInterval();
      }
    }, 5000);
  }

  /**
   * Restart the host after its auto-restart budget has been exhausted.
   * Clears the crash window so future crashes get a fresh budget, respawns
   * the child, and emits `"restarted"` so `WorkspaceClient` can re-broker
   * ports and reload the project — the auto-restart path emits this from its
   * `setTimeout` callback which `manualRestart()` bypasses.
   */
  manualRestart(): void {
    if (this.isDisposed) {
      console.warn(`[WorkspaceHost:${this.serviceName}] Cannot manual restart - already disposed`);
      return;
    }

    if (this.child !== null) {
      console.warn(
        `[WorkspaceHost:${this.serviceName}] Cannot manual restart - host process already exists`
      );
      return;
    }

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.crashTimestamps = [];
    this.previousCrashAt = null;
    this.consecutiveShortCrashIntervals = 0;
    this.lastPressureRecoveryAt = null;
    this.pressureRecoveryRepeats = 0;
    this.lastPressureKillAt = null;

    console.log(`[WorkspaceHost:${this.serviceName}] Manual restart initiated`);
    this.respawnAfterGiveUp();
  }

  private respawnAfterGiveUp(): void {
    this.startHost();

    // Only signal "restarted" when the fork actually produced a child —
    // `startHost()` emits `host-crash` on fork failure and leaves `child`
    // null; emitting `restarted` in that case would poison
    // `reloadProjectAfterRestart` by awaiting a `waitForReady()` that will
    // never resolve.
    if (this.child !== null) {
      this.emit("restarted");
    }
  }

  /**
   * After a give-up whose last crash was a watchdog kill: confirm the kill came
   * under memory pressure, wait for samples showing the pressure has cleared,
   * then start the host again. Without pressure at or just after the kill it
   * stays given up. The crash budget stays spent: one more kill gives up again
   * at once (and, under pressure, waits for the next clearance), so a host that
   * truly hangs is not respawned in a loop.
   */
  private armPressureRecovery(kill: WatchdogKill, givenUpAt: number): void {
    this.cancelPressureRecovery();
    const tag = `[WorkspaceHost:${this.serviceName}]`;
    this.pressureRecoveryRepeats =
      this.lastPressureRecoveryAt !== null &&
      givenUpAt - this.lastPressureRecoveryAt < CRASH_WINDOW_MS
        ? this.pressureRecoveryRepeats + 1
        : 0;
    const backoffMs =
      this.pressureRecoveryRepeats === 0
        ? 0
        : Math.min(
            PRESSURE_RECOVERY_BACKOFF_BASE_MS * 2 ** (this.pressureRecoveryRepeats - 1),
            PRESSURE_RECOVERY_BACKOFF_MAX_MS
          );
    let confirmed = kill.underPressure;
    let clearSamples = 0;
    let lastClearSampleAt = givenUpAt;
    const poll = () => {
      this.pressureRecoveryTimer = null;
      if (this.isDisposed || this.child !== null) return;
      const now = Date.now();
      const reading = readActiveMemoryPressure(now);
      if (!confirmed) {
        // Stamped at the start of its probe, so a sample begun just before the
        // kill can land after it: newer than the one the kill saw is enough.
        if (
          reading !== null &&
          reading.sampledAt > (kill.readingAt ?? Number.NEGATIVE_INFINITY) &&
          reading.sampledAt <= kill.killedAt + ACTIVE_PRESSURE_STALE_MS
        ) {
          if (!reading.active) {
            logInfo(`${tag} No memory pressure after the watchdog kill; staying given up`);
            return;
          }
          confirmed = true;
          logInfo(
            `${tag} Memory pressure reported after the watchdog kill; restarting once it clears`
          );
        } else if (now - kill.killedAt > ACTIVE_PRESSURE_STALE_MS) {
          logInfo(`${tag} No memory pressure sample after the watchdog kill; staying given up`);
          return;
        }
      }
      if (confirmed) {
        if (reading === null || reading.active) {
          clearSamples = 0;
        } else if (reading.sampledAt > lastClearSampleAt) {
          // Two clears either side of a long gap (a sleep) are not consecutive.
          const consecutive =
            clearSamples > 0 && reading.sampledAt - lastClearSampleAt <= ACTIVE_PRESSURE_STALE_MS;
          clearSamples = consecutive || clearSamples === 0 ? clearSamples + 1 : 1;
          lastClearSampleAt = reading.sampledAt;
        }
        if (clearSamples >= PRESSURE_RECOVERY_CLEAR_SAMPLES && now - givenUpAt >= backoffMs) {
          logInfo(
            `${tag} Memory pressure has cleared; restarting the host given up after a watchdog kill under memory pressure`,
            {
              clearSamples,
              givenUpForMs: now - givenUpAt,
              backoffMs,
            }
          );
          this.lastPressureRecoveryAt = now;
          this.respawnAfterGiveUp();
          // A failed fork leaves no child whose exit would arm this again.
          if (!this.isDisposed && this.child === null && this.pressureRecoveryTimer === null) {
            this.armPressureRecovery({ ...kill, underPressure: true }, now);
          }
          return;
        }
      }
      this.pressureRecoveryTimer = setTimeout(poll, PRESSURE_RECOVERY_POLL_MS);
      this.pressureRecoveryTimer.unref?.();
    };
    this.pressureRecoveryTimer = setTimeout(poll, PRESSURE_RECOVERY_POLL_MS);
    this.pressureRecoveryTimer.unref?.();
  }

  private cancelPressureRecovery(): void {
    if (this.pressureRecoveryTimer) {
      clearTimeout(this.pressureRecoveryTimer);
      this.pressureRecoveryTimer = null;
    }
  }

  /**
   * E2E seam: force-kill the host child to exercise the real crash →
   * auto-restart → `restarted` → port re-broker path. Mirrors the health-check
   * watchdog's SIGKILL. Gated to `DAINTREE_E2E_FAULT_MODE` at the main-process
   * call site; never invoked in production. Returns false if there is no live
   * child to kill.
   */
  _crashForTesting(): boolean {
    if (this.isDisposed || !this.child) return false;
    const pid = this.child.pid;
    if (!pid) return false;
    try {
      noteTerminationIntent({ serviceName: this.serviceName }, "e2e fault injection");
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }

  _hasLiveChildForTesting(): boolean {
    return !this.isDisposed && this.child !== null && typeof this.child.pid === "number";
  }

  dispose(reason: WorkspaceHostDisposeReason = "unspecified"): void {
    if (this.isDisposed) return;
    this.isDisposed = true;

    for (const callback of this.disposeCallbacks.splice(0)) callback();

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.cancelPressureRecovery();
    if (this.handshakeTimeout) {
      clearTimeout(this.handshakeTimeout);
      this.handshakeTimeout = null;
    }
    this.isWaitingForHandshake = false;

    if (this.childProcessGoneHandler) {
      app.off("child-process-gone", this.childProcessGoneHandler);
      this.childProcessGoneHandler = null;
    }
    this.pendingChildProcessGoneReason = null;

    if (this.readyReject) {
      this.readyReject(
        new BrokerError("APP_SHUTDOWN", "WorkspaceHostProcess disposed", {
          projectScopeId: this.projectPath,
        })
      );
      this.readyReject = null;
      this.readyResolve = null;
    }

    this.broker.clear(
      new BrokerError("APP_SHUTDOWN", "WorkspaceHostProcess disposed", {
        projectScopeId: this.projectPath,
      })
    );
    this.worktreeSetupRpc.dispose();

    if (this.child) {
      this.disposeTrace = {
        reason,
        startedAt: performance.now(),
        lastProgress: null,
        ack: null,
        kill: null,
      };
      // Armed before the request goes out so any reply finds it in place.
      this.armDisposeKill(DISPOSE_KILL_TIMEOUT_MS, "no-ack");
      this.send({ type: "dispose" });
    }

    this.removeAllListeners();
  }

  /**
   * Force-kill backstop for a disposing host. Unref'd so it never holds the
   * Electron event loop alive after app.quit; cleared by the `exit` handler,
   * and replaced by a shorter one when the host acknowledges.
   */
  private armDisposeKill(delayMs: number, killReason: DisposeKillReason): void {
    if (this.disposeTimer) clearTimeout(this.disposeTimer);
    this.disposeTimer = setTimeout(() => {
      this.disposeTimer = null;
      const pid = this.child?.pid;
      if (!pid) return;
      // Deliberately NOT `child.kill()` (#11069): Electron's
      // `UtilityProcess.kill()` runs `Process::Terminate` +
      // `base::EnsureProcessTerminated`, which on macOS blocks the calling
      // thread — main — for up to 2s waiting for the child to die, freezing
      // window input routing. A raw SIGKILL is non-blocking and cannot be
      // trapped by the child. Matches the health watchdog's force-kill.
      noteTerminationIntent({ serviceName: this.serviceName }, `dispose backstop: ${killReason}`);
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        // ESRCH — the child exited between the pid read and the signal.
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (code !== "ESRCH") {
          console.warn(
            `[WorkspaceHost:${this.serviceName}] Failed to kill host during dispose:`,
            error
          );
        }
        return;
      }
      const trace = this.disposeTrace;
      if (trace) {
        trace.kill = { sentAt: performance.now(), reason: killReason };
        logWarn(
          `[WorkspaceHost:${this.serviceName}] Host did not exit ${Math.round(trace.kill.sentAt - trace.startedAt)}ms after dispose (${killReason}); sent SIGKILL`,
          this.describeDisposeTrace(trace)
        );
      }
      // `this.child` stays set — the `exit` event is the authority on process
      // death and nulls it. Clearing it here would strand that handler.
    }, delayMs);
    this.disposeTimer.unref?.();
  }

  private handleDisposeReport(
    event: Extract<WorkspaceHostEvent, { type: "dispose-progress" | "disposed" }>
  ): void {
    const trace = this.disposeTrace;
    // Only reports answering our `dispose` count, and nothing the host says
    // after the kill may rewrite why it died.
    if (!trace || trace.kill || trace.ack) return;
    if (event.type === "dispose-progress") {
      trace.lastProgress = {
        phase: event.phase,
        elapsedMs: event.elapsedMs,
        pending: event.pending,
      };
      return;
    }
    trace.ack = {
      receivedAt: performance.now(),
      elapsedMs: event.elapsedMs,
      settled: event.settled,
      pending: event.pending,
    };
    this.armDisposeKill(DISPOSE_EXIT_AFTER_ACK_GRACE_MS, "no-exit-after-ack");
  }

  private describeDisposeTrace(trace: DisposeTrace): Record<string, unknown> {
    const last = trace.ack ?? trace.lastProgress;
    return {
      reason: trace.reason,
      lastPhase: trace.ack ? "disposed" : (trace.lastProgress?.phase ?? "no-report"),
      ...(last ? { hostElapsedMs: last.elapsedMs, pending: last.pending } : {}),
      ...(trace.ack
        ? {
            ackMs: Math.round(trace.ack.receivedAt - trace.startedAt),
            settled: trace.ack.settled,
          }
        : {}),
      ...(trace.kill ? { killReason: trace.kill.reason } : {}),
    };
  }

  private logDisposeExit(code: number): void {
    const trace = this.disposeTrace;
    this.disposeTrace = null;
    if (!trace) {
      logInfo(`[WorkspaceHost:${this.serviceName}] Exited with code ${code} after dispose`);
      return;
    }
    const outcome = trace.kill ? "kill" : trace.ack ? "ack" : "exit";
    const durationMs = Math.round(performance.now() - trace.startedAt);
    logInfo(
      `[WorkspaceHost:${this.serviceName}] Exited with code ${code} after dispose (${outcome}, ${durationMs}ms)`,
      { outcome, durationMs, exitCode: code, ...this.describeDisposeTrace(trace) }
    );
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
    // 'exit' fires before the pipes fully drain, so the tail of a crash stack
    // trace can arrive after the exit-time flush would otherwise clear it.
    stdout?.on("close", () => flush("stdout"));
    stderr?.on("close", () => flush("stderr"));
  }

  private logHostOutputLine(kind: "stdout" | "stderr", line: string): void {
    const clamped =
      line.length > HOST_LOG_LINE_LIMIT ? `${line.slice(0, HOST_LOG_LINE_LIMIT)}…` : line;
    const message = `[WorkspaceHost] ${clamped}`;
    if (kind === "stderr") {
      logWarn(message);
    } else {
      logInfo(message);
    }
  }

  private flushHostOutputBuffers(): void {
    this.flushCurrentHostOutput?.();
  }

  private startHost(): void {
    if (this.isDisposed) return;

    this.cancelPressureRecovery();

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    // Defensive: clear any stale crash reason from a prior host cycle. Under
    // normal flow the `exit` handler's setImmediate consumes this, but a
    // missed exit event (or out-of-band listener fire) would otherwise leak
    // into the next crash.
    this.pendingChildProcessGoneReason = null;

    if (this.readyReject && this.isInitialized) {
      this.readyReject(new Error("Workspace Host restarting"));
    }

    this.isInitialized = false;
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Attach a no-op handler so a fork failure (which rejects readyPromise
    // synchronously inside the catch below) doesn't surface as an unhandled
    // rejection on internal restart paths where no external caller is
    // awaiting. Consumers calling waitForReady() still observe the rejection
    // on their own chain because .catch returns a new branched promise.
    this.readyPromise.catch(() => undefined);

    const electronDir = path.basename(__dirname) === "chunks" ? path.dirname(__dirname) : __dirname;
    const hostPath = path.join(electronDir, "workspace-host-bootstrap.js");

    // Anchor cross-process timing for the host's per-phase marks. The child
    // has its own `performance.timeOrigin`, so we ship a wall-clock-aligned
    // float (sub-ms precision) and let the child subtract.
    const forkAbsMs = performance.timeOrigin + performance.now();
    markPerformance(PERF_MARKS.WORKSPACE_HOST_FORK_DISPATCHED, {
      serviceName: this.serviceName,
    });

    try {
      this.child = utilityProcess.fork(hostPath, [], {
        serviceName: this.serviceName,
        stdio: "pipe",
        cwd: os.homedir(),
        // Redirect v8.setHeapSnapshotNearHeapLimit dumps (set in
        // workspace-host.ts) into the app's logs directory.
        execArgv: [
          // 256 MB was marginal for large multi-worktree projects and let the
          // host OOM-loop (#10729). 512 MB raises the headroom while the slow-OOM
          // detector above surfaces any genuine leak instead of looping silently.
          "--max-old-space-size=512",
          // Cap the young generation: git-status polling churns short-lived
          // strings per poll; an uncapped nursery (RAM-scaled by V8) commits
          // slack per project's host. One host per project multiplies it.
          "--max-semi-space-size=8",
          `--diagnostic-dir=${app.getPath("logs")}`,
          "--report-exclude-env",
        ],
        env: {
          ...(process.env as Record<string, string>),
          DAINTREE_USER_DATA: app.getPath("userData"),
          DAINTREE_UTILITY_PROCESS_KIND: "workspace-host",
          DAINTREE_PERF_FORK_ABS_MS: String(forkAbsMs),
          DAINTREE_PERF_MAIN_BOOT_ABS_MS: String(mainBootAbsMs),
          // Per-instance label so concurrent workspace-host marks (two projects
          // open) remain distinguishable in the shared NDJSON.
          DAINTREE_WORKSPACE_SERVICE_NAME: this.serviceName,
        },
      });
    } catch (error) {
      console.error(`[WorkspaceHost:${this.serviceName}] Failed to fork:`, error);
      if (this.readyReject) {
        const errorMessage = formatErrorMessage(error, "Workspace host failed to fork");
        this.readyReject(new Error(`Workspace host failed to fork: ${errorMessage}`));
        this.readyReject = null;
      }
      this.emit("host-crash", -1);
      return;
    }

    this.installHostLogForwarding();

    this.child.on("message", (msg: WorkspaceHostEvent) => {
      this.handleHostEvent(msg);
    });

    this.child.on("error", (error) => {
      logWarn(`[WorkspaceHost:${this.serviceName}] Error event: ${String(error)}`);
      if (this.readyReject) {
        this.readyReject(new Error(`Workspace host error: ${String(error)}`));
        this.readyReject = null;
      }
      this.emit("host-crash", -1);
    });

    // Electron assigns `pid` only once the child has spawned.
    const launchedChild = this.child;
    let hostPid = launchedChild.pid;
    launchedChild.on("spawn", () => {
      hostPid = launchedChild.pid;
    });
    this.child.on("exit", (code) => {
      this.flushHostOutputBuffers();
      // A disposed host exiting is the cooperative path, not a crash — every
      // eviction ends here, so warning on it would read as a fault. An
      // unexpected exit is logged once the authoritative reason arrives below:
      // the `exit` code alone reads as a clean exit even for a SIGTERM.
      if (this.isDisposed) {
        this.logDisposeExit(code);
      }

      if (this.healthCheckInterval) {
        clearInterval(this.healthCheckInterval);
        this.healthCheckInterval = null;
      }
      if (this.handshakeTimeout) {
        clearTimeout(this.handshakeTimeout);
        this.handshakeTimeout = null;
      }
      // The process is gone — retire the force-kill backstop so it cannot
      // signal a pid the OS may have already recycled.
      if (this.disposeTimer) {
        clearTimeout(this.disposeTimer);
        this.disposeTimer = null;
      }
      this.isWaitingForHandshake = false;
      this.missedHeartbeats = 0;
      this.isInitialized = false;
      this.child = null;
      // Nobody is waiting on these any more; a restarted host starts its own.
      this.worktreeSetupRpc.abortAll();

      this.broker.clear(
        new BrokerError("HOST_EXITED", "Workspace Host crashed", {
          projectScopeId: this.projectPath,
        })
      );

      if (this.readyReject) {
        this.readyReject(
          new BrokerError("HOST_EXITED", `Workspace Host crashed (exit code ${code})`, {
            projectScopeId: this.projectPath,
          })
        );
        this.readyReject = null;
      }

      if (this.isDisposed) {
        this.pendingChildProcessGoneReason = null;
        return;
      }

      // Fire the recovery signal before restart scheduling so the renderer can
      // reject in-flight requests immediately instead of waiting up to ~10s for
      // the per-request timeout.
      this.emit("host-recovering", code);

      // `exit`/`child-process-gone` ordering race (electron/electron#42283):
      // `exit` often fires before `child-process-gone` for utility-process
      // crashes. Defer the restart decision by one event loop tick so the
      // authoritative reason and exit code can arrive; fall back to the
      // exit-code from the `exit` event when no reason was captured in time.
      setImmediate(() => {
        const gone = this.pendingChildProcessGoneReason;
        this.pendingChildProcessGoneReason = null;
        // Prefer the authoritative exit code from `child-process-gone` over
        // the (sometimes unreliable) one from `exit` — defense-in-depth for
        // pre-41.0.4 builds and future regressions of the Windows signed/unsigned
        // mangling bug (fixed in electron/electron#50386, landed Electron 41.0.4).
        const reportedCode = gone ? gone.exitCode : code;
        // The host was live when it exited, so this is unexpected even if a
        // dispose landed during the defer — and nothing else records it.
        const disposedDuringDefer = this.isDisposed;
        logWarn(
          `[WorkspaceHost:${this.serviceName}] Host process ${
            gone
              ? describeProcessDeath(gone.reason, gone.exitCode, {
                  intent: getTerminationIntent({ serviceName: this.serviceName }),
                })
              : `exited with code ${code} (no reason reported)`
          }`,
          {
            pid: hostPid ?? null,
            reason: gone?.reason ?? null,
            exitCode: reportedCode,
            ...(disposedDuringDefer ? { disposedDuringDefer: true } : {}),
          }
        );
        if (disposedDuringDefer) return;

        const watchdogKill = this.watchdogKill?.child === launchedChild ? this.watchdogKill : null;
        if (watchdogKill) this.watchdogKill = null;

        // If `manualRestart()` or some other path already spawned a new host
        // during the defer window, don't schedule a second auto-restart — it
        // would orphan that host.
        if (this.child !== null) return;

        // Time-windowed sliding crash counter. Lazy-prune entries older than
        // the window, then append the current crash. Three crashes within the
        // window trip the cap; crashes spread further apart decay out.
        const crashAt = Date.now();
        this.crashTimestamps = this.crashTimestamps.filter((t) => crashAt - t < CRASH_WINDOW_MS);
        this.crashTimestamps.push(crashAt);

        // Slow-OOM detector: track consecutive crashes that land close together
        // even when they never accumulate three inside the burst window. A short
        // gap from the prior crash increments the counter; a long gap resets it.
        const interCrashGap = this.previousCrashAt !== null ? crashAt - this.previousCrashAt : null;
        if (interCrashGap !== null && interCrashGap < OOM_LOOP_INTERVAL_MS) {
          this.consecutiveShortCrashIntervals++;
        } else {
          this.consecutiveShortCrashIntervals = 0;
        }
        this.previousCrashAt = crashAt;
        const slowOomLoop = this.consecutiveShortCrashIntervals >= OOM_LOOP_THRESHOLD;

        if (this.crashTimestamps.length < CRASH_THRESHOLD && !slowOomLoop) {
          const windowAttempt = this.crashTimestamps.length;
          const cap = Math.min(
            RESTART_CAP_BASE_MS * Math.pow(2, windowAttempt),
            RESTART_CAP_MAX_MS
          );
          const delay =
            RESTART_FLOOR_MS + Math.floor(Math.random() * Math.max(0, cap - RESTART_FLOOR_MS));
          logInfo(
            `[WorkspaceHost:${this.serviceName}] Restarting in ${delay}ms (attempt ${windowAttempt}/${CRASH_THRESHOLD - 1} in window)`
          );

          if (this.restartTimer) clearTimeout(this.restartTimer);
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (this.isDisposed || this.child !== null) return;
            this.startHost();
            if (this.child !== null) {
              this.emit("restarted");
            }
          }, delay);
          this.restartTimer.unref?.();
        } else {
          // A watchdog kill is Daintree's own SIGKILL of a host that stopped
          // answering, not an out-of-memory death, whatever the cadence says.
          const lastCrash = watchdogKill
            ? watchdogKill.underPressure
              ? "last was a watchdog kill under memory pressure"
              : "last was a watchdog kill"
            : "likely OOM";
          const cause = slowOomLoop
            ? `slow crash-loop (${this.consecutiveShortCrashIntervals + 1} crashes under ${OOM_LOOP_INTERVAL_MS / 60_000}min apart — ${lastCrash})`
            : `${CRASH_THRESHOLD} crashes in ${CRASH_WINDOW_MS / 60_000}min${watchdogKill ? ` — ${lastCrash}` : ""}`;
          logWarn(
            `[WorkspaceHost:${this.serviceName}] Max restart attempts reached (${cause}), ${
              watchdogKill?.underPressure ? "giving up until memory pressure clears" : "giving up"
            }`
          );
          // Armed before the event so a listener that restarts the host
          // synchronously cancels it.
          if (watchdogKill) this.armPressureRecovery(watchdogKill, crashAt);
          this.emit("host-crash", reportedCode);
        }
      });
    });

    this.startHealthCheckInterval();
  }

  private startHealthCheckInterval(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }

    if (this.isHealthCheckPaused || !this.child) return;

    this.missedHeartbeats = 0;

    this.healthCheckInterval = setInterval(() => {
      if (!this.isInitialized || !this.child || this.isHealthCheckPaused) return;

      if (this.missedHeartbeats >= this.MAX_MISSED_HEARTBEATS) {
        const missedMs = this.missedHeartbeats * this.config.healthCheckIntervalMs;
        console.error(
          `[WorkspaceHost:${this.serviceName}] Watchdog: unresponsive for ${missedMs}ms. Force killing.`
        );

        const child = this.child;
        if (child.pid) {
          noteTerminationIntent({ serviceName: this.serviceName }, "unresponsive to health checks");
          try {
            process.kill(child.pid, "SIGKILL");
            const killedAt = Date.now();
            const reading = readActiveMemoryPressure(killedAt);
            if (reading?.active) this.lastPressureKillAt = killedAt;
            this.watchdogKill = {
              child,
              killedAt,
              readingAt: reading?.sampledAt ?? null,
              underPressure:
                this.lastPressureKillAt !== null &&
                killedAt - this.lastPressureKillAt < CRASH_WINDOW_MS,
            };
          } catch {
            // Process may have already exited
          }
        }
        if (this.healthCheckInterval) {
          clearInterval(this.healthCheckInterval);
          this.healthCheckInterval = null;
        }
        this.missedHeartbeats = 0;
        return;
      }

      this.missedHeartbeats++;
      this.send({ type: "health-check" });
    }, this.config.healthCheckIntervalMs);
  }

  /**
   * Register the `child-process-gone` listener once. Filtered to this host's
   * unique per-instance `serviceName` (each WorkspaceHostProcess scopes its
   * own host). The handler only records the reason; the `exit` handler
   * consumes it via setImmediate.
   */
  private registerChildProcessGoneListener(): void {
    if (this.childProcessGoneHandler) return;
    const handler = (_event: Electron.Event, details: Electron.Details): void => {
      if (this.isDisposed) return;
      if (details.type !== "Utility") return;
      // Electron 41 populates `name` from `serviceName` at runtime, but both
      // fields are typed as optional. Accept either to stay resilient to
      // future runtime changes or edge cases where only one is set.
      const matchesHost =
        details.name === this.serviceName || details.serviceName === this.serviceName;
      if (!matchesHost) return;
      this.pendingChildProcessGoneReason = {
        reason: details.reason,
        exitCode: details.exitCode,
      };
    };
    this.childProcessGoneHandler = handler;
    app.on("child-process-gone", handler);
  }

  private handleHostEvent(event: WorkspaceHostEvent): void {
    try {
      this.processHostEvent(event);
    } catch (error) {
      const eventType = (event as { type?: string })?.type ?? "unknown";
      console.error(`[WorkspaceHost:${this.serviceName}] Error processing "${eventType}":`, error);

      const requestId = (event as { requestId?: string })?.requestId;
      if (requestId) {
        this.broker.reject(
          requestId,
          error instanceof Error ? error : new Error(`Event processing failed: ${eventType}`)
        );
      }
    }
  }

  private processHostEvent(event: WorkspaceHostEvent): void {
    // The host already wrote this entry to the shared log file; Main only
    // mirrors it into its buffer and the renderer's live view. Handled ahead
    // of the dispose guard so a teardown's own logs still arrive, and ahead of
    // the domain switch so a log can never reach the broker or the plugin bus.
    if (event.type === "log") {
      ingestHostLogEvent(event);
      return;
    }
    // Teardown reports only exist after dispose, so they precede the guard.
    if (event.type === "dispose-progress" || event.type === "disposed") {
      this.handleDisposeReport(event);
      return;
    }
    if (this.isDisposed) return;

    switch (event.type) {
      case "ready": {
        if (!this.child) return;
        this.isInitialized = true;
        // Do NOT clear `crashTimestamps` here — clearing on ready would
        // defeat the sliding window for a crash-ready-crash-ready loop,
        // where each fresh ready would wipe the history right before the
        // next crash. The window decays lazily at crash-record-time in the
        // `exit` handler. This is the fix for #8553 (preserved) and #8683
        // (no proactive reset timer).

        // Replay every registered provider's credentials into the (re)started
        // host. Pulled from the forge registry so this stays provider-neutral;
        // hosts that become ready before a provider plugin activates are
        // covered by the plugin's activation-time credential push.
        void this.relayForgeCredentialsFromRegistry();

        // Replay cached log-level overrides on every ready (initial + restarts).
        this.send({ type: "set-log-level-overrides", overrides: this.logLevelOverridesCache });

        // Replay the cached fetch-throttle multiplier on every ready — a
        // restarted host would otherwise run unthrottled until the next
        // rate-limit state change, which can be hours away.
        this.send({
          type: "apply-fetch-throttle",
          multiplier: this.fetchThrottleMultiplierCache,
        });

        // A fresh process starts open, so only a closed gate needs replaying.
        if (this.statusDownloadGateCache !== "open") {
          this.send({ type: "set-status-download-gate", gate: this.statusDownloadGateCache });
        }

        // Replay the cached provider-matcher table so a restarted host can
        // resolve remote URLs without waiting for the next registry change.
        if (this.forgeProviderMatchersCache !== null) {
          this.send({
            type: "forge-provider-matchers",
            matchers: this.forgeProviderMatchersCache,
          });
        }

        // Replay the merged monitor config so a restarted host doesn't run
        // the in-host balanced defaults until the next profile transition or
        // focus event.
        if (this.monitorConfigCache !== null) {
          this.send({
            type: "update-monitor-config",
            requestId: UNTRACKED_MONITOR_CONFIG_REQUEST_ID,
            config: this.monitorConfigCache,
          });
        }

        // And the policy those cadences were derived for, or the host would
        // watch and fetch at full permission behind a locked screen.
        if (this.workspacePolicyCache !== null) {
          this.send({
            type: "set-workspace-power-policy",
            policy: this.workspacePolicyCache,
          });
        }

        if (this.readyResolve) {
          this.readyResolve();
          this.readyResolve = null;
        }
        this.startHealthCheckInterval();
        break;
      }

      case "pong":
        this.missedHeartbeats = 0;
        if (this.isWaitingForHandshake) {
          this.isWaitingForHandshake = false;
          if (this.handshakeTimeout) {
            clearTimeout(this.handshakeTimeout);
            this.handshakeTimeout = null;
          }
          this.startHealthCheckInterval();
        }
        break;

      case "error":
        console.error(`[WorkspaceHost:${this.serviceName}] Host error:`, event.error);
        if (event.fatal) noteChildProcessFatalError(this.serviceName, event.error);
        if (event.requestId) {
          this.broker.reject(event.requestId, new Error(event.error));
        }
        break;

      // Request/response results - resolve pending promises
      case "load-project-result":
      case "sync-result":
      case "project-switch-result":
      case "set-active-result":
      case "refresh-result":
      case "refresh-prs-result":
      case "get-pr-status-result":
      case "reset-pr-state-result":
      case "create-worktree-result":
      case "delete-worktree-result":
      case "fetch-pr-branch-result":
        this.handleRequestResult(event);
        break;

      case "all-states":
        this.handleRequestResult(this.toResult(event, true));
        break;

      case "monitor":
      case "active-worktree-id":
      case "delete-preview-result":
        this.handleRequestResult(this.toResult(event, true));
        break;

      case "fetch-worktree-result":
      case "list-branches-result":
      case "get-recent-branches-result":
      case "get-file-diff-result":
      case "file-tree-result":
      case "resource-action-result":
      case "has-resource-config-result":
      case "update-monitor-config-result":
        this.handleRequestResult(this.toResult(event));
        break;

      case "copytree:complete":
      case "copytree:test-config-result":
        this.handleRequestResult(this.toResult(event, true));
        break;

      case "governance:snapshot-result":
        this.handleRequestResult(this.toResult(event, true));
        break;

      case "copytree:error":
        this.handleRequestResult({
          requestId: event.requestId,
          success: false,
          error: event.error,
        });
        break;

      case "git:project-pulse":
      case "idle-pause-result":
        this.handleRequestResult(this.toResult(event, true));
        break;

      case "git:project-pulse-error":
        this.handleRequestResult(this.toResult(event, false));
        break;

      // Forge RPC request from the workspace-host — dispatch against the
      // local registry and send the result back. Provider impls live here
      // (registered by `PluginService` on plugin activate), so the
      // workspace-host has to round-trip through this server for any PR /
      // CI / rate-limit call. See `docs/architecture/forge-provider-abstraction.md`.
      case "forge:rpc":
        void dispatchForgeRpc(
          {
            forgeRequestId: event.forgeRequestId,
            method: event.method,
            namespacedId: event.namespacedId,
            args: event.args,
          },
          (request) => this.send(request)
        );
        break;

      case "worktree-setup:list":
        this.worktreeSetupRpc.handleList(event.setupRequestId);
        break;

      case "worktree-setup:run":
        this.worktreeSetupRpc.handleRun(event.setupRequestId, event.step, event.target);
        break;

      case "worktree-setup:cancel":
        this.worktreeSetupRpc.handleCancel(event.setupRequestId);
        break;

      // Spontaneous events - re-emit for the manager to route. The relay is
      // dumb: it passes `event` through verbatim (including the `silent` flag)
      // and lets WorkspaceHostEventRouter own routing/suppression.
      // `worktree-activated` (router emits to the plugin bus unless silent) and
      // `lifecycle-setup-error` (router calls notifyError) were both dropped
      // here before #10778, so their downstream router cases never fired.
      case "worktree-update":
      case "worktree-tick":
      case "worktree-removed":
      case "worktree-activated":
      case "pr-detected":
      case "pr-cleared":
      case "issue-detected":
      case "issue-not-found":
      case "lifecycle-setup-error":
      case "worktree-prune-retained":
      case "copytree:progress":
      case "inotify-limit-reached":
      case "emfile-limit-reached":
      case "watcher-recovered":
      case "topology-watcher-dark":
      case "topology-watcher-recovered":
      case "forge-rate-limit-changed":
      case "forge-token-health-changed":
      case "forge-remote-changed":
      case "switch-status-timing":
        this.emit("host-event", event);
        break;

      // Renderer-only event: the utility process forwards every event to this
      // parent port, but `fetch-auth-failure-confirmed` is consumed solely via
      // the DIRECT_RENDERER_EVENTS MessagePort fan-out (WorktreeStoreContext).
      // There is no WorkspaceHostEventRouter case for it, so it is intentionally
      // not relayed as `host-event`. Swallow it here so it does not trip the
      // `default` "Unknown event" warn — that warn historically flagged a real
      // dropped event and would cause false-alarm triage (#10778).
      case "fetch-auth-failure-confirmed":
        break;

      default:
        console.warn(
          `[WorkspaceHost:${this.serviceName}] Unknown event:`,
          (event as { type: string }).type
        );
    }
  }

  private handleRequestResult(event: {
    requestId: string;
    success?: boolean;
    error?: string;
    gitStarted?: true;
  }): void {
    if (event.success === false || event.error) {
      const error = new Error(event.error || "Operation failed");
      // Read by the merged-worktree rule: a failure after git started may
      // still have removed the checkout.
      if (event.gitStarted) Object.assign(error, { gitStarted: true });
      this.broker.reject(event.requestId, error);
    } else {
      this.broker.resolve(event.requestId, event);
    }
  }

  private toResult<T extends { requestId: string; error?: string }>(
    event: T,
    success?: boolean
  ): T & { success: boolean } {
    return {
      ...event,
      success: success ?? !event.error,
    };
  }
}
