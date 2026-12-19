/**
 * PtyEventRouter - Pure-function router for transport-level PTY host events.
 *
 * Mirrors the {@link bridgePtyEvent} pattern: the caller delegates first to the
 * domain-event bridge; if that returns false, this router handles request/response
 * correlation (broker resolves), transport events (`data` / `exit` / `error`),
 * the ready/pong lifecycle, and the small set of unsolicited push events
 * (`spawn-result`, `terminal-pid`, `resource-metrics`, `broadcast-write-result`).
 *
 * State stays in {@link PtyClient}; the router takes shared maps by reference
 * (so the `exit` case mutates the same `pendingSpawns`/`pendingKillCount`/
 * `terminalPids` that `spawn()`/`kill()` read) and reaches everything else
 * through callbacks. The disposed check is delegated via {@link PtyEventRouterDeps.isDisposed}
 * so the router never owns lifecycle state.
 *
 * The `event as any` casts that used to live in `PtyClient.handleHostEvent` are
 * gone here: every broker case narrows via the discriminated union, and the
 * shared {@link isPtyHostResponseEvent} predicate is available for exhaustive
 * switches on `requestId`-bearing events.
 */

import type { EventEmitter } from "events";
import type {
  BroadcastWriteResultPayload,
  FdGrowthPayload,
  PtyHostEvent,
  PtyHostSpawnOptions,
  SpawnResult,
  TerminalResizeResult,
  TerminalResourceBatchPayload,
  TerminalStatusPayload,
} from "../../../shared/types/pty-host.js";
import type { TerminalFirstPrompt } from "../../../shared/types/panel.js";
import type { TerminalInputWritten } from "../../../shared/types/terminalInputWriter.js";
import type { TerminalSnapshot } from "../PtyManager.js";
import { bridgePtyEvent } from "./PtyEventsBridge.js";

/** Minimal broker contract — matches RequestResponseBroker's public surface. */
export interface PtyEventRouterBroker {
  resolve<T>(requestId: string, result: T): boolean;
}

/** Maps shared by reference between PtyClient and the router. */
export interface PtyEventRouterState {
  pendingSpawns: Map<string, PtyHostSpawnOptions>;
  pendingKillCount: Map<string, number>;
  terminalPids: Map<string, number>;
}

/** Callbacks invoked by the router for side effects that span multiple concerns. */
export interface PtyEventRouterCallbacks {
  /**
   * Invoked when the host emits `ready`. Concrete consumer is PtyClient, which
   * resolves its readyPromise, replays log-level overrides, runs respawn /
   * port-flush / project-resync, etc. Returning the set of pending port windowIds
   * lets the router skip them in the project resync (matches the previous
   * inline behavior).
   */
  onReady: () => void;
  /** Invoked on every `pong` so the watchdog can reset its missed-heartbeat counter. */
  onPong: () => void;
  /** Invoked when the host removes a trashed terminal (delegated to the tracker). */
  onTerminalRemovedFromTrash: (id: string) => void;
  /**
   * Optional. Fires after `state.terminalPids` has been updated for a
   * `terminal-pid` event. Consumed by the crash-safe reaper (#7526,
   * #13176), which registers every PTY with the Windows Job Object or POSIX
   * supervisor. Must not throw — the router treats this as a pure side effect.
   */
  onTerminalPid?: (id: string, pid: number, launchGeneration?: number) => void;
  /**
   * Optional. Fires on every `exit` event, a superseded incarnation's
   * included, so the lifecycle ledger can record the close against the
   * exiting incarnation's generation, and main can keep the exit past the
   * host's record of the terminal. Pure side effect.
   */
  onTerminalExit?: (
    id: string,
    exitCode: number,
    launchGeneration?: number,
    signal?: number,
    spawnedAt?: number,
    stopped?: boolean
  ) => void;
  /**
   * Optional. Fires for the current incarnation's exit, after the pending maps
   * settle and before the public `exit`, with whether the host kept the
   * terminal's entry past it (#16811). PtyClient decides from it whether the
   * terminal still owns its shard.
   */
  onCurrentExit?: (id: string, preserved: boolean) => void;
  /** Optional. The host dropped its entry for the terminal (#16811). */
  onTerminalRemoved?: (id: string) => void;
  /**
   * Optional. Fires for each terminal a `graceful-kill-by-project` captures, as
   * it settles rather than when the whole project has. Lets PtyClient answer
   * with partial results for a call that is still in flight (#12180). Pure side
   * effect.
   */
  onGracefulKillProgress?: (
    projectId: string,
    requestId: string,
    result: { id: string; agentSessionId: string | null }
  ) => void;
  /**
   * Optional. Fires on every `spawn-result` (after `pendingSpawns` cleanup on
   * failure) so the lifecycle ledger can record spawn resolution. Pure side
   * effect.
   */
  onSpawnResult?: (id: string, result: SpawnResult) => void;
  /**
   * Optional gate for `resize-result`. Returns false when the echo belongs to a
   * superseded incarnation of `id`, so a resize completing after a kill/respawn
   * never reports a dead PTY's geometry as the successor's (#10950). PtyClient
   * implements it against the lifecycle ledger; when unwired the router forwards
   * every result.
   */
  acceptResizeResult?: (id: string, result: TerminalResizeResult) => boolean;
  /**
   * Optional. A submission's Enter was written to an agent while it carried a
   * first-prompt candidate (#15521). PtyClient decides whether the run still
   * takes it; the record carries prompt text, so it goes nowhere else.
   */
  onFirstPromptWritten?: (
    id: string,
    launchGeneration: number | undefined,
    firstPrompt: TerminalFirstPrompt
  ) => void;
  /** Optional. The pty took a write while input is observed (#18528). */
  onInputWritten?: (id: string, projectId: string | null, input: TerminalInputWritten) => void;
}

export interface PtyEventRouterDeps {
  isDisposed: () => boolean;
  broker: PtyEventRouterBroker;
  emitter: EventEmitter;
  state: PtyEventRouterState;
  callbacks: PtyEventRouterCallbacks;
  /** Logger for warnings — keeps the router free of console.* coupling. */
  logWarn: (message: string) => void;
  /** True for a terminal Main owns on a different shard than this router's. */
  isForeignTerminal?: (terminalId: string) => boolean;
}

/**
 * Route one host event. Returns true if the event was handled (either by the
 * domain bridge or this router); false for unknown event types so the caller
 * can decide whether to log.
 */
export function routeHostEvent(event: PtyHostEvent, deps: PtyEventRouterDeps): boolean {
  if (deps.isDisposed()) {
    return true;
  }

  const bridged = bridgePtyEvent(event, {
    onTerminalStatus: (payload) => {
      const statusPayload: TerminalStatusPayload = {
        id: payload.id,
        status: payload.status,
        bufferUtilization: payload.bufferUtilization,
        pauseDuration: payload.pauseDuration,
        reason: payload.reason,
        droppedBytes: payload.droppedBytes,
        timestamp: payload.timestamp,
      };
      deps.emitter.emit("terminal-status", statusPayload);
    },
    onHostThrottled: (payload) => {
      deps.emitter.emit("host-throttled", payload);
    },
    isForeignTerminal: deps.isForeignTerminal,
  });

  if (bridged) {
    return true;
  }

  const { broker, emitter, state, callbacks } = deps;

  switch (event.type) {
    case "ready": {
      callbacks.onReady();
      return true;
    }

    case "data":
      // The routing hints only exist when the host kept the fallback open for
      // a port-less view, or is recovering one window's failed port flush
      // (#12557); emitting them as trailing `undefined`s otherwise would
      // change the arity every listener sees on the ordinary path for no gain.
      if (
        event.portDeliveredWebContentsIds !== undefined ||
        event.portRecoveryWebContentsId !== undefined ||
        event.hostAnswers === true
      ) {
        const routing = {
          portDeliveredWebContentsIds: event.portDeliveredWebContentsIds,
          portRecoveryWebContentsId: event.portRecoveryWebContentsId,
          ...(event.hostAnswers === true ? { hostAnswers: true as const } : {}),
        };
        if (event.streamEnd === undefined) emitter.emit("data", event.id, event.data, routing);
        else emitter.emit("data", event.id, event.data, routing, event.streamEnd);
      } else if (event.streamEnd !== undefined) {
        emitter.emit("data", event.id, event.data, undefined, event.streamEnd);
      } else {
        emitter.emit("data", event.id, event.data);
      }
      return true;

    // A window's renderer connection is gone — Main drops its port-holder
    // record so that view is treated as fallback-eligible again (#12557).
    case "port-disconnected":
      emitter.emit("port-disconnected", event.windowId, event.reason, event.holderWebContentsId);
      return true;

    // Main-process-only mirror copy (the renderer already received this chunk
    // on its visual path, or the background gate suppressed it). Routed on its
    // own event so the TERMINAL_DATA broadcast in ipc/handlers/terminal/events
    // never re-delivers it to renderers.
    case "data-mirror":
      emitter.emit("data-mirror", event.id, event.data, event.streamEnd);
      return true;

    // Typing that reached the PTY over a renderer's MessagePort, which Main
    // never sees otherwise; re-emitted as PtyClient's own `terminal-input`.
    case "terminal-input":
      emitter.emit("terminal-input", event.id, { answer: event.answer });
      return true;

    case "exit": {
      const currentGeneration = state.pendingSpawns.get(event.id)?.launchGeneration;
      const superseded =
        event.launchGeneration !== undefined &&
        currentGeneration !== undefined &&
        event.launchGeneration !== currentGeneration;
      if (!superseded) callbacks.onTerminalRemovedFromTrash(event.id);
      const killCount = state.pendingKillCount.get(event.id) ?? 0;
      // Daintree ended it (a kill, or a respawn under the same id), so its
      // status is the teardown's, not the command's.
      const stopped = killCount > 0 || superseded;
      if (killCount > 0) {
        // Exit from a kill() call — a new spawn() may have already
        // re-registered this id; don't clear pendingSpawns.
        const remaining = killCount - 1;
        if (remaining > 0) {
          state.pendingKillCount.set(event.id, remaining);
        } else {
          state.pendingKillCount.delete(event.id);
        }
      } else if (!superseded) {
        // Normal exit (process ended on its own)
        state.pendingSpawns.delete(event.id);
      }
      if (!superseded) state.terminalPids.delete(event.id);
      if (callbacks.onTerminalExit) {
        try {
          callbacks.onTerminalExit(
            event.id,
            event.exitCode,
            event.launchGeneration,
            event.signal,
            event.spawnedAt,
            stopped
          );
        } catch (err) {
          deps.logWarn(`[PtyClient] onTerminalExit threw for ${event.id}: ${String(err)}`);
        }
      }
      // A kill returns before the host delivers its exit. Restart may already
      // have registered a successor with the same id: retire the old kill and
      // ledger/reaper above, but never clear the successor's PID/trash state or
      // broadcast an id-only exit that would auto-trash its live renderer pane.
      if (superseded) return true;
      callbacks.onCurrentExit?.(event.id, event.preserved === true);
      emitter.emit("exit", event.id, event.exitCode, event.signal, event.preserveSession);
      return true;
    }

    case "terminal-removed":
      callbacks.onTerminalRemoved?.(event.id);
      return true;

    // Facts only: the id belongs to the successor, so nothing keyed by it moves.
    case "superseded-exit":
      emitter.emit("incarnation-exit", {
        terminalId: event.id,
        spawnedAt: event.spawnedAt,
        exitCode: event.exitCode,
        signal: event.signal ?? null,
        stopped: true,
      });
      return true;

    case "error":
      emitter.emit("error", event.id, event.error);
      return true;

    case "submit-status":
      emitter.emit("submit-status", { id: event.id, state: event.state });
      return true;

    case "observed-title":
      emitter.emit("observed-title", event.id, event.title);
      return true;

    case "first-prompt-written":
      callbacks.onFirstPromptWritten?.(event.id, event.launchGeneration, event.firstPrompt);
      return true;

    case "input-written":
      callbacks.onInputWritten?.(event.id, event.projectId, event.input);
      return true;

    case "snapshot":
      broker.resolve<TerminalSnapshot | null>(event.requestId, event.snapshot ?? null);
      return true;

    case "all-snapshots":
      broker.resolve<TerminalSnapshot[]>(event.requestId, event.snapshots ?? []);
      return true;

    case "transition-result":
      broker.resolve(event.requestId, event.success);
      return true;

    case "pong":
      callbacks.onPong();
      return true;

    case "terminals-for-project":
      broker.resolve(event.requestId, event.terminalIds ?? []);
      return true;

    case "project-terminals":
      broker.resolve(event.requestId, event.terminals ?? []);
      return true;

    case "terminal-info":
      broker.resolve(event.requestId, event.terminal ?? null);
      return true;

    case "terminal-status-fields":
      broker.resolve(event.requestId, event.terminals ?? []);
      return true;

    case "replay-history-result":
      broker.resolve(event.requestId, event.replayed ?? 0);
      return true;

    case "reset-terminal-modes-result":
      broker.resolve(event.requestId, event.reset === true);
      return true;

    case "check-limit-stop-result":
      broker.resolve(event.requestId, typeof event.shown === "boolean" ? event.shown : null);
      return true;

    case "continue-codex-limit-result":
      broker.resolve(event.requestId, event.result);
      return true;

    case "codex-limit-stopped":
      emitter.emit("codex-limit-stopped", {
        terminalId: event.terminalId,
        run: event.run,
        seq: event.seq,
      });
      return true;

    case "available-terminals":
      broker.resolve(event.requestId, event.terminals ?? []);
      return true;

    case "terminals-by-state":
      broker.resolve(event.requestId, event.terminals ?? []);
      return true;

    case "all-terminals":
      // Passed on as sent: the completeness read counts a reply with no list as
      // a host that failed, never as one that holds nothing.
      broker.resolve(event.requestId, event.terminals);
      return true;

    case "semantic-search-result":
      broker.resolve(event.requestId, event.matches ?? []);
      return true;

    case "serialized-state":
      broker.resolve(event.requestId, event.state ?? null);
      return true;

    case "kill-by-project-result":
      broker.resolve(event.requestId, event.killed ?? 0);
      return true;

    case "graceful-kill-result":
      broker.resolve(event.requestId, {
        sessionId: event.agentSessionId ?? null,
      });
      return true;

    case "end-trash-grace-result":
      broker.resolve(event.requestId, event.status);
      return true;

    case "graceful-kill-by-project-result":
      broker.resolve(event.requestId, event.results ?? []);
      return true;

    case "graceful-kill-by-project-progress":
      // Not a broker resolve: the request stays open until the aggregate result
      // arrives. This only records the capture so a caller that abandons the
      // wait still has it (#12180).
      if (callbacks.onGracefulKillProgress) {
        callbacks.onGracefulKillProgress(event.projectId, event.requestId, event.result);
      }
      return true;

    case "project-stats": {
      // The host sends the per-agent map as `detectedAgents`, but PtyClient's
      // public stats type exposes it as `terminalTypes`. Normalize here at the
      // transport boundary so the resolved value matches the promised shape:
      // the relocation preview reads `terminalTypes` to classify conversation
      // continuity (#11282 phase 5), and the raw `detectedAgents` payload never
      // carried a `terminalTypes` key, so the map silently arrived as
      // `undefined` before this fix.
      const stats = event.stats;
      broker.resolve(
        event.requestId,
        stats
          ? {
              terminalCount: stats.terminalCount,
              processIds: stats.processIds,
              terminalTypes: stats.detectedAgents,
            }
          : { terminalCount: 0, processIds: [], terminalTypes: {} }
      );
      return true;
    }

    case "memory-rollup":
      broker.resolve(event.requestId, event.rollup);
      return true;

    case "process-inventory":
      broker.resolve(event.requestId, event.inventory);
      return true;

    case "closed-terminal-processes-killed":
      broker.resolve(event.requestId, event.result);
      return true;

    case "trim-state-result":
      broker.resolve(event.requestId, event.result);
      return true;

    case "session-captures-finished":
      broker.resolve(event.requestId, event.result);
      return true;

    case "terminal-diagnostic-info":
      broker.resolve(event.requestId, event.info);
      return true;

    case "flow-control-snapshot":
      broker.resolve(event.requestId, event.snapshot);
      return true;

    case "worker-governance-snapshot":
      broker.resolve(event.requestId, event.snapshot);
      return true;

    case "terminal-pid":
      // Defense-in-depth: the pty-host already gates invalid PIDs, but the
      // router must never store a non-positive PID (Windows ConPTY `pid: 0`).
      if (!Number.isInteger(event.pid) || event.pid <= 0) {
        deps.logWarn(`[PtyClient] Ignoring invalid terminal-pid for ${event.id}: ${event.pid}`);
        return true;
      }
      state.terminalPids.set(event.id, event.pid);
      if (callbacks.onTerminalPid) {
        try {
          callbacks.onTerminalPid(event.id, event.pid, event.launchGeneration);
        } catch (err) {
          // Hardens the documented "must not throw" contract — a future
          // callback that does throw must not break unrelated PTY routing.
          deps.logWarn(`[PtyClient] onTerminalPid threw for ${event.id}: ${String(err)}`);
        }
      }
      return true;

    case "spawn-result": {
      const spawnResultEvent: { id: string; result: SpawnResult } = event;
      if (!spawnResultEvent.result.success) {
        // Remove from pending spawns since spawn failed — but only when the
        // failure belongs to the entry we still hold. A stale failure from a
        // killed predecessor (same id, older launchGeneration) must not clear
        // the live successor's replay entry.
        const pending = state.pendingSpawns.get(spawnResultEvent.id);
        const resultGeneration = spawnResultEvent.result.launchGeneration;
        if (
          pending === undefined ||
          resultGeneration === undefined ||
          pending.launchGeneration === undefined ||
          pending.launchGeneration === resultGeneration
        ) {
          state.pendingSpawns.delete(spawnResultEvent.id);
        }
      }
      if (callbacks.onSpawnResult) {
        try {
          callbacks.onSpawnResult(spawnResultEvent.id, spawnResultEvent.result);
        } catch (err) {
          deps.logWarn(
            `[PtyClient] onSpawnResult threw for ${spawnResultEvent.id}: ${String(err)}`
          );
        }
      }
      emitter.emit("spawn-result", spawnResultEvent.id, spawnResultEvent.result);
      return true;
    }

    case "resize-result": {
      const resizeEvent: { id: string; result: TerminalResizeResult } = event;
      if (callbacks.acceptResizeResult) {
        let accepted = false;
        try {
          accepted = callbacks.acceptResizeResult(resizeEvent.id, resizeEvent.result);
        } catch (err) {
          deps.logWarn(
            `[PtyClient] acceptResizeResult threw for ${resizeEvent.id}: ${String(err)}`
          );
        }
        if (!accepted) return true;
      }
      emitter.emit("resize-result", resizeEvent.id, resizeEvent.result);
      return true;
    }

    case "resource-metrics": {
      const rmEvent: { metrics: TerminalResourceBatchPayload; timestamp: number } = event;
      emitter.emit("resource-metrics", rmEvent.metrics, rmEvent.timestamp);
      return true;
    }

    case "host-memory-warning": {
      emitter.emit("host-memory-warning", {
        isWarning: event.isWarning,
        utilizationPercent: event.utilizationPercent,
        heapMb: event.heapMb,
        externalMb: event.externalMb,
        workerHeapMb: event.workerHeapMb,
        workerExternalMb: event.workerExternalMb,
        timestamp: event.timestamp,
      });
      return true;
    }

    case "fd-growth": {
      const { type: _type, ...fdGrowth } = event;
      const fdEvent: FdGrowthPayload = fdGrowth;
      emitter.emit("fd-growth", fdEvent);
      return true;
    }

    case "broadcast-write-result": {
      const brEvent: BroadcastWriteResultPayload = event;
      emitter.emit("broadcast-write-result", { results: brEvent.results });
      return true;
    }

    // Raw plugin-PTY lane (#11300). The router carries no state for these —
    // they are forwarded verbatim on one event so `PluginPtyTransport` can do
    // its own `(id, generation)` filtering. Deliberately NOT folded into the
    // terminal `data`/`exit` cases: a plugin PTY has no terminal-owner entry,
    // no lifecycle-ledger generation, and no pendingSpawns bookkeeping.
    case "plugin-pty-spawn-result":
    case "plugin-pty-data":
    case "plugin-pty-exit":
      emitter.emit("plugin-pty", event);
      return true;

    default: {
      const unknownType = (event as { type: string }).type;
      deps.logWarn(`[PtyClient] Unknown event type: ${unknownType}`);
      return false;
    }
  }
}
