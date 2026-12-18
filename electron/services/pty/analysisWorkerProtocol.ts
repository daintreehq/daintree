import type { AgentState } from "../../../shared/types/agent.js";
import type { ActivityStateMetadata } from "../ActivityMonitor.js";
import type { AgentConfig } from "../../../shared/config/agentRegistry.js";
import type { SerializedTerminalSnapshot } from "../../../shared/types/terminal.js";
import type { PowerPolicyLevel } from "../../../shared/types/powerPolicy.js";
import type { TerminalSubmissionOutput } from "../../../shared/types/terminalSubmission.js";

// Typed message protocol between the pty-host main thread and the analysis
// worker_threads pool. All payloads must be structured-clone-safe.

export interface AnalysisCreateSpec {
  terminalId: string;
  cols: number;
  rows: number;
  scrollback: number;
  /** Replay the persisted session snapshot into the fresh headless buffer. */
  restore: boolean;
  spawnedAt: number;
  /**
   * Monotonic slot generation. Bumped by the host on every fresh-slot rebuild
   * (worker loss, feed overflow). The worker stamps it onto `data-ack` so the
   * host can discard acks from a superseded generation.
   */
  epoch: number;
  /**
   * Bracketed paste as the mirror this one replaces last saw it. A program
   * turns it on once and never says so again, so a rebuilt mirror starts
   * from it rather than from xterm's default.
   */
  bracketedPasteMode?: boolean;
}

export interface AnalysisMonitorStartSpec {
  agentId?: string;
  initialState: "busy" | "idle";
  skipInitialStateEmit: boolean;
  /** Whether the host has a live process-state validator to mirror. */
  hasProcessValidator: boolean;
  pollingIntervalMs?: number;
}

export interface AnalysisChunkFlags {
  agentLive: boolean;
  agentState?: AgentState;
}

/**
 * `serialize-screen` is the visible screen alone, read once every byte the
 * worker holds has parsed (#17984). Host-internal: no view or plugin read asks
 * for it.
 */
export type AnalysisRequestOp =
  | "serialize"
  | "serialize-screen"
  | "serialize-history"
  | "serialize-persistence"
  | "final-snapshot";

export type HostToWorkerMessage =
  | ({ type: "create" } & AnalysisCreateSpec)
  | {
      type: "data";
      terminalId: string;
      data: string;
      flags: AnalysisChunkFlags;
      epoch: number;
      /**
       * Where each chunk in `data` ends and the tag of the renderer-stream chunk
       * it is, as `ReplyTagSegments` (#18367). Absent for untagged output.
       */
      replyTags?: number[];
    }
  | { type: "prelude"; terminalId: string; data: string; replyTag?: number }
  | { type: "resize"; terminalId: string; cols: number; rows: number }
  | {
      /**
       * Repair-only geometry re-assert (#11719). Applies the grid if the
       * mirror has drifted off it — including a stale replay target — and
       * otherwise does nothing. Unlike `resize` it fires no monitor resize
       * suppression or temperature event, because the PTY did not move.
       */
      type: "ensure-geometry";
      terminalId: string;
      cols: number;
      rows: number;
    }
  | { type: "input"; terminalId: string; data: string }
  | { type: "focus"; terminalId: string }
  | { type: "submission"; terminalId: string }
  | { type: "submission-capture-start"; terminalId: string; captureId: number; text: string }
  | { type: "submission-capture-close"; terminalId: string }
  | ({ type: "monitor-start"; terminalId: string } & AnalysisMonitorStartSpec)
  | { type: "monitor-stop"; terminalId: string }
  | { type: "monitor-reconfigure"; terminalId: string; agentId: string }
  | { type: "set-polling-interval"; terminalId: string; intervalMs: number }
  | { type: "agent-context"; terminalId: string; agentLive: boolean; agentState?: AgentState }
  | {
      type: "process-state";
      terminalId: string;
      hasActiveChildren: boolean;
      cpuUsage: number;
    }
  | { type: "set-scrollback"; terminalId: string; lines: number }
  | { type: "free"; terminalId: string }
  | { type: "plugin-agent-registry"; registry: Record<string, AgentConfig> }
  | { type: "power-policy"; level: PowerPolicyLevel; observationLevel: PowerPolicyLevel }
  | {
      /**
       * `generation` is the pool slot's worker generation at post time (bumped
       * on every respawn). The worker echoes it on the response so the host
       * can discard a reply produced by a superseded worker instance — the
       * request/response counterpart of the data-path `epoch` fence.
       */
      type: "request";
      requestId: number;
      terminalId: string;
      op: AnalysisRequestOp;
      generation: number;
      /** `serialize` only: cap the read to this many scrollback rows. */
      tailRows?: number;
      /** `serialize` with `tailRows: 0` only: mark the rows above the screen. */
      markHistory?: true;
      /** `serialize-history` only: the mark whose rows to read. */
      historyMark?: number;
    };

export interface AnalysisFinalSnapshot {
  /** Full-buffer serialize (banner included) for the preserved snapshot. */
  snapshot: SerializedTerminalSnapshot | null;
  /** Banner-stripped serialize for on-disk session persistence. */
  persistence: SerializedTerminalSnapshot | null;
  /**
   * Set when `persistence` would be identical to `snapshot` (no restore banner);
   * the worker then omits it so the buffer crosses the thread boundary once.
   */
  persistenceMatchesSnapshot?: boolean;
}

/**
 * Isolate-scoped memory self-report, posted by each analysis worker on an
 * interval. Worker threads are separate V8 isolates, so the pty-host main
 * thread's `process.memoryUsage()` cannot see their heap or ArrayBuffer
 * backing stores — the headless mirror buffers (the host's dominant memory
 * consumer, ~12 bytes/cell) are invisible to it. This sample is the only
 * signal that lets ResourceGovernor account for that memory.
 */
export interface AnalysisWorkerMemorySample {
  /** `process.memoryUsage().heapUsed` inside the worker isolate, bytes. */
  heapUsedBytes: number;
  /**
   * `process.memoryUsage().external` inside the worker isolate, bytes.
   * Includes the xterm buffer typed-array backing stores.
   */
  externalBytes: number;
  /** Live AnalysisSessions on this worker at sample time. */
  sessionCount: number;
  /**
   * Actual per-session buffer occupancy (lines really held, not the
   * configured scrollback cap) so the governor's targeted trim can rank by
   * real usage instead of assuming every buffer is full.
   *
   * `cols`/`rows` are the mirror's LIVE grid, read off the headless terminal
   * at sample time. They are the host's only view of the geometry a worker
   * mirror is really parsing at, so this sample doubles as the divergence
   * signal for #11719 — hence rows, which buffer accounting itself never needs.
   */
  sessions: Array<{
    terminalId: string;
    bufferLines: number;
    cols: number;
    rows: number;
    /**
     * A session replay owns the grid right now, so `cols`/`rows` are the
     * capture grid it is parked on rather than a grid it owes the PTY. The
     * host must not read that expected disagreement as divergence.
     */
    replayInFlight: boolean;
  }>;
  /** Worker-side epoch ms when the sample was taken. */
  sampledAt: number;
}

/**
 * Serialization results carry the grid they were produced at (#11552).
 *
 * The geometry cannot be inferred on the pty-host side from the last resize it
 * posted: the worker's own `AnalysisSession` constructor replays a persisted
 * session, which sizes the mirror to the SNAPSHOT's grid and reflows home
 * asynchronously — with no host-posted resize to observe. A serialize landing
 * inside that window returns capture-grid data, so only the worker can say what
 * grid it came off. Reading `terminal.cols`/`rows` in the same synchronous step
 * as `addon.serialize()` is the same contract the in-thread backend has always
 * had (`terminalSerialization.withGeometry`).
 */
export type AnalysisRequestResult = SerializedTerminalSnapshot | null | AnalysisFinalSnapshot;

export type WorkerToHostMessage =
  | { type: "ready" }
  | ({ type: "memory-sample" } & AnalysisWorkerMemorySample)
  | {
      /**
       * Batched flow-control ack: `bytes` of data-message payload (string
       * length, the same unit the host counts) have been fully parsed by this
       * terminal's mirror. The host decrements its outstanding-unacked counter
       * and releases held feeds once below the low watermark. `epoch` echoes
       * the slot generation the acked data belonged to — the host ignores acks
       * from a superseded generation so a late pre-reset ack can't debit the
       * fresh slot's ledger.
       */
      type: "data-ack";
      terminalId: string;
      bytes: number;
      epoch: number;
    }
  | {
      type: "activity-state";
      terminalId: string;
      spawnedAt: number;
      state: "busy" | "idle" | "completed";
      metadata?: ActivityStateMetadata;
      /** The slot generation whose mirror the monitor read (#18538). */
      epoch?: number;
    }
  | { type: "waiting-timeout"; terminalId: string; spawnedAt: number }
  | { type: "boot-complete"; terminalId: string; spawnedAt: number; timestamp: number }
  | {
      /**
       * The reply the renderer's xterm would give a query in this terminal's
       * output (#18364), sent for every query whoever answers it. `epoch` is
       * the slot generation whose output the mirror was parsing, `replyTag`
       * the tag of the chunk the query ended in (#18367).
       */
      type: "reply-candidate";
      terminalId: string;
      data: string;
      epoch: number;
      spawnedAt: number;
      replyTag?: number;
    }
  | {
      /**
       * A title the program set, as the mirror parsed it (#18369). `epoch`
       * and `spawnedAt` name the output it came from, as for a reply.
       */
      type: "title";
      terminalId: string;
      title: string;
      epoch: number;
      spawnedAt: number;
    }
  | {
      /** A submission capture's output, as it grows and when it ends (#16210). */
      type: "submission-capture";
      terminalId: string;
      captureId: number;
      output: TerminalSubmissionOutput;
    }
  | {
      type: "viewport";
      terminalId: string;
      lines: string[];
      cursorLine: string | null;
      bracketedPasteMode: boolean;
    }
  | {
      type: "response";
      requestId: number;
      terminalId: string;
      result: AnalysisRequestResult;
      error?: string;
      /** Echo of the request's worker generation; absent from legacy workers. */
      generation?: number;
    };
