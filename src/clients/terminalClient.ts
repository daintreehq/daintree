import type {
  TerminalSpawnOptions,
  TerminalKillOptions,
  TerminalExitContext,
  AgentStateChangePayload,
  AgentDetectedPayload,
  AgentExitedPayload,
  AgentFallbackTriggeredPayload,
  TerminalActivityPayload,
  BackendTerminalInfo,
  TerminalReconnectResult,
  TerminalStatusPayload,
  TerminalSubmitStatusPayload,
  BroadcastWriteResultPayload,
  SpawnResult,
  SerializedTerminalSnapshot,
  TerminalLocation,
} from "@shared/types";
import type { TerminalInfoPayload } from "@shared/types/ipc/terminal";
import type { PaneNotifyState } from "@shared/types/terminalNotify";
import type {
  HostMemoryPauseSnapshot,
  PtyHostToRendererMessage,
  TerminalFirstPromptPayload,
  TerminalObservedTitlePayload,
  TerminalReliabilityMetricPayload,
  TerminalResizeResult,
} from "@shared/types/pty-host";
import type { PanelTitleMode } from "@shared/types/panel";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import type { TerminalSubmissionLookup } from "@shared/types/terminalSubmission";
import type { TerminalOutputActivityLookup } from "@shared/types/terminalStatus";
import {
  isValidTerminalGeometry,
  normalizeTerminalGridDimension,
  toSnapshotContinuation,
  type SerializeReadOptions,
} from "@shared/types/terminal";
import { isImageAttachmentPath, MAX_SUBMIT_IMAGE_PATHS } from "@shared/utils/imageAttachmentInput";
import { PERF_MARKS } from "@shared/perf/marks";
import { logDebug, logWarn } from "@/utils/logger";
import { isRendererPerfCaptureEnabled, markRendererPerformance } from "@/utils/performance";
import { markSwitch } from "@/utils/switchTrace";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import {
  getTerminalInputBlock,
  isTerminalInputBlocked,
  isTerminalReplyBlocked,
  noteRefusedInput,
  terminalInputBlockedError,
} from "@/services/terminal/inputGate";
import type { ReplyGrant, StreamRange } from "@/services/terminal/streamFence";
import { sliceBytes, utf8Length } from "@/services/terminal/streamFence";
import { grantSegments, intersectRanges, OutstandingGrants, readAnswered } from "./replyGrants";

let messagePort: MessagePort | null = null;
let expectedToken: string | null = null;
let pendingPort: MessagePort | null = null;
let pendingToken: string | null = null;

// `grant` is set only for output from a local window port, which says who
// answers the queries in it (#18367); see streamFence's ReplyGrant.
type TerminalDataCallback = (
  data: string | Uint8Array,
  streamEnd?: number,
  grant?: ReplyGrant
) => void;

const dataCallbacks = new Map<string, Set<TerminalDataCallback>>();
// `answered` holds a port chunk's grants, already handed back to the host.
const earlyDataBuffer = new Map<
  string,
  Array<{ data: string | Uint8Array; streamEnd?: number; answered?: number[] }>
>();
const earlyDataBufferBytes = new Map<string, number>();
const pendingPortAckBytes = new Map<string, number[]>();
const outstandingGrants = new OutstandingGrants();

// An ack that hands `grants` back to the host (#18367): the view will answer
// none of the queries in them.
function returningAck(id: string, bytes: number, grants: number[]) {
  return grants.length > 0
    ? { type: "ack" as const, id, bytes, settled: grants, returned: grants }
    : { type: "ack" as const, id, bytes };
}

function deliver(
  cbs: Iterable<TerminalDataCallback>,
  data: string | Uint8Array,
  streamEnd: number | undefined,
  grant: ReplyGrant | undefined
): void {
  for (const cb of cbs) {
    if (streamEnd === undefined) cb(data);
    else if (grant === undefined) cb(data, streamEnd);
    else cb(data, streamEnd, grant);
  }
}
// Ids the renderer just killed/trashed. The host can still have data chunks in
// flight on the MessagePort when kill() lands; without this they would find no
// dataCallbacks and re-create an early buffer (up to MAX_EARLY_BUFFER_BYTES)
// for an id nobody will ever attach to. Bounded, oldest-first: the in-flight
// window is milliseconds. Cleared when the id is revived (spawn, reconnect,
// restore, onData).
const closedIds = new Set<string>();
const MAX_CLOSED_IDS = 4096;

function markClosed(id: string): void {
  closedIds.delete(id);
  closedIds.add(id);
  if (closedIds.size > MAX_CLOSED_IDS) {
    const oldest = closedIds.values().next().value;
    if (oldest !== undefined) closedIds.delete(oldest);
  }
}
// The early buffer only needs to cover the spawn→attach race window — late
// attachers recover full history through the serialized-state restore path.
// Cap both chunk count and retained bytes, evicting the OLDEST chunks: the
// dropped head is recoverable from the host snapshot, the live tail is not,
// and without a byte cap a never-attached terminal (e.g. a dev server whose
// console pane is never opened) retains up to 500 × 64KB batches for the
// whole app session.
const MAX_EARLY_BUFFER_CHUNKS = 500;
const MAX_EARLY_BUFFER_BYTES = 512 * 1024;

function earlyChunkSize(data: string | Uint8Array): number {
  return typeof data === "string" ? data.length : data.byteLength;
}

// Single global subscriber set — the host pushes tier-changed reconciliation
// messages for any terminal, and the lone consumer (TerminalInstanceService)
// routes by id internally. No per-terminal map and no ACK accounting: these
// control messages carry no byte count and must never enter pendingPortAckBytes.
const tierChangedCallbacks = new Set<(id: string, tier: "active" | "background") => void>();

// Engage-barrier markers from the host (issue #10960): the routing switch to a
// terminal's dedicated worker-ingest port completed, FIFO behind the final
// window-routed chunk. Control pulses — no ACK accounting. The lone consumer
// (the live worker-ingest controller) routes by id internally.
const workerIngestEngagedCallbacks = new Set<(id: string) => void>();

// Pending dedicated worker-port requests (issue #10960). The IPC invoke
// returns a handshake token; the port itself arrives via a
// `terminal-worker-port` window message carrying the same token — either can
// land first, so both halves park here until they pair (or the timeout fires).
interface PendingWorkerPortRequest {
  token: string | null;
  port: MessagePort | null;
  portToken: string | null;
  resolve: (port: MessagePort | null) => void;
  timeout: ReturnType<typeof setTimeout>;
}
const pendingWorkerPortRequests = new Map<string, PendingWorkerPortRequest>();
const WORKER_PORT_REQUEST_TIMEOUT_MS = 5000;

function settleWorkerPortRequest(id: string, port: MessagePort | null): void {
  const pending = pendingWorkerPortRequests.get(id);
  if (!pending) {
    if (port) {
      try {
        port.close();
      } catch {
        // already closed
      }
    }
    return;
  }
  pendingWorkerPortRequests.delete(id);
  clearTimeout(pending.timeout);
  if (port === null && pending.port) {
    try {
      pending.port.close();
    } catch {
      // already closed
    }
  }
  pending.resolve(port);
}

// Per-window terminal-status pulses delivered on the MessagePort (currently the
// `data-loss` signal for a saturated window in the multi-window fan-out case,
// issue #9891). The Main-process `onStatus` broadcast can't target one window,
// so these ride the saturated window's own port and are dispatched to the same
// `onStatus` subscribers as the IPC path. No ACK, no byte accounting — pulses.
const terminalStatusCallbacks = new Set<(data: TerminalStatusPayload) => void>();

// Resets from a remote host's relayed port: the host could not replay output
// this view missed, so the terminal must be cleared and repainted from the
// snapshot. A subscriber (the restore path) takes over when present;
// otherwise the reset is painted through the terminal's own data path.
const resetCallbacks = new Set<(id: string, snapshot: SerializedTerminalSnapshot | null) => void>();

// Per-terminal port-ack generation, bumped by each reset. The host settles its
// flow control for everything before a reset, so an xterm write queued before
// it must not settle a FIFO entry that belongs to output after it — the write
// callback carries the generation it was queued under and is dropped once that
// is stale. Absent means 0: only relayed remote ports ever reset, so a local
// view's generation never moves and its acks behave exactly as before.
const portAckGenerations = new Map<string, number>();

function currentPortAckGeneration(id: string): number {
  return portAckGenerations.get(id) ?? 0;
}

// Full reset (RIS): clears the screen, scrollback and modes — what the restore
// path does with terminal.reset() before replaying a snapshot.
const FULL_RESET_SEQUENCE = "\x1bc";

/**
 * The reset's snapshot, or null. Geometry that is not a whole grid is dropped
 * to 0×0 rather than rejecting the payload: the restore path treats an
 * unusable grid as "no geometry" and replays verbatim, which beats losing the
 * repaint over a bad size. A malformed continuation is dropped the same way.
 */
function parseResetSnapshot(raw: unknown): SerializedTerminalSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const { data, cols, rows, continuation } = raw as {
    data?: unknown;
    cols?: unknown;
    rows?: unknown;
    continuation?: unknown;
  };
  if (typeof data !== "string") return null;
  const geometry = { cols, rows };
  const snapshot: SerializedTerminalSnapshot = isValidTerminalGeometry(geometry)
    ? { data, cols: geometry.cols, rows: geometry.rows }
    : { data, cols: 0, rows: 0 };
  const checked = toSnapshotContinuation(continuation);
  if (checked) snapshot.continuation = checked;
  return snapshot;
}

function handlePortReset(id: string, snapshot: SerializedTerminalSnapshot | null): void {
  // The host settled its flow control for everything before the reset, so
  // queued acks must not reach it; and buffered output predates the snapshot.
  pendingPortAckBytes.delete(id);
  outstandingGrants.delete(id);
  portAckGenerations.set(id, currentPortAckGeneration(id) + 1);
  earlyDataBuffer.delete(id);
  earlyDataBufferBytes.delete(id);
  // Tells the host where its acks for output before the reset end, so it
  // knows the next ones are for output after it.
  try {
    messagePort?.postMessage({ type: "reset-ack", id });
  } catch {
    // Port closed: the host falls back to counting acks.
  }

  if (resetCallbacks.size > 0) {
    for (const cb of resetCallbacks) {
      cb(id, snapshot);
    }
    return;
  }

  // Never the continuation's escape tail: nothing on this path fences the
  // output after it, and a chunk the snapshot holds could complete the tail.
  const repaint = FULL_RESET_SEQUENCE + (snapshot?.data ?? "");
  const cbs = dataCallbacks.get(id);
  if (cbs) {
    // A zero-byte FIFO entry keeps the consumer's per-chunk ack count aligned
    // without acking anything for the repaint.
    pendingPortAckBytes.set(id, [0]);
    for (const cb of cbs) {
      cb(repaint);
    }
    return;
  }
  earlyDataBuffer.set(id, [{ data: repaint }]);
  earlyDataBufferBytes.set(id, earlyChunkSize(repaint));
}

// Sampled keystroke→echo probe (DAINTREE_PERF_CAPTURE only): ~1/32 port
// writes stamp performance.now(); the next port data chunk for the same
// terminal closes the pair as INPUT_ECHO_LATENCY. Pairs older than 250ms are
// discarded — that's ambient output, not echo. Env is fixed per session, so
// the gate is read once; when disabled the write path pays one boolean check.
let echoProbeEnabled: boolean | null = null;
let echoProbeCounter = 0;
const pendingEchoProbes = new Map<string, number>();
const ECHO_PROBE_SAMPLE_INTERVAL = 32;
const ECHO_PROBE_MAX_PAIR_MS = 250;

function maybeStartEchoProbe(id: string): void {
  // DAINTREE_PERF_CAPTURE is a build-time flag in the sandboxed renderer, so
  // the E2E interactivity bench (launch-time env only) arms the probe via the
  // preload-injected E2E marker instead; marks still only record once the spec
  // seeds __DAINTREE_PERF_MARKS__ (see markRendererPerformance's gate).
  echoProbeEnabled ??= isRendererPerfCaptureEnabled() || window.__DAINTREE_E2E_MODE__ === true;
  if (!echoProbeEnabled) return;
  // E2E interactivity bench (PERF-120..122): sample every write so each paced
  // round yields a transport-attribution pair; production keeps 1/32 sampling.
  const sampleInterval = window.__DAINTREE_E2E_MODE__ === true ? 1 : ECHO_PROBE_SAMPLE_INTERVAL;
  if (++echoProbeCounter % sampleInterval !== 0) return;
  if (pendingEchoProbes.has(id)) return;
  pendingEchoProbes.set(id, performance.now());
}

function maybeFinishEchoProbe(id: string): void {
  if (pendingEchoProbes.size === 0) return;
  const startedAt = pendingEchoProbes.get(id);
  if (startedAt === undefined) return;
  pendingEchoProbes.delete(id);
  const latencyMs = performance.now() - startedAt;
  if (latencyMs > ECHO_PROBE_MAX_PAIR_MS) return;
  markRendererPerformance(PERF_MARKS.INPUT_ECHO_LATENCY, { terminalId: id, latencyMs });
}

function installPortDataHandler(port: MessagePort): void {
  port.addEventListener("message", (event: MessageEvent) => {
    const msg = event.data as PtyHostToRendererMessage;
    if (msg?.type === "tier-changed" && typeof msg.id === "string") {
      // Host-pushed tier reconciliation — no ACK, no byte accounting.
      for (const cb of tierChangedCallbacks) {
        cb(msg.id, msg.tier);
      }
      return;
    }
    if (msg?.type === "worker-ingest-engaged" && typeof msg.id === "string") {
      // Engage-barrier marker — no ACK, no byte accounting.
      for (const cb of workerIngestEngagedCallbacks) {
        cb(msg.id);
      }
      return;
    }
    if (msg?.type === "terminal-status" && typeof msg.id === "string") {
      // Per-window flow-status pulse (e.g. data-loss for a saturated window).
      // Routed to the same subscribers as the IPC broadcast path.
      for (const cb of terminalStatusCallbacks) {
        cb({
          id: msg.id,
          status: msg.status,
          bufferUtilization: msg.bufferUtilization,
          droppedBytes: msg.droppedBytes,
          timestamp: msg.timestamp,
        });
      }
      return;
    }
    if (msg?.type === "reset" && typeof msg.id === "string") {
      handlePortReset(msg.id, parseResetSnapshot(msg.snapshot));
      return;
    }
    if (msg?.type === "data" && typeof msg.id === "string") {
      maybeFinishEchoProbe(msg.id);
      const byteCount = msg.bytes ?? 0;
      const streamEnd: number | undefined = msg.streamEnd;
      // Present on a local window port's output: the ranges whose queries
      // this view answers (#18367). The rest of the batch is withheld.
      const answered = streamEnd === undefined ? undefined : readAnswered(msg.answered);
      const start = answered ? streamEnd! - utf8Length(msg.data) : 0;

      const cbs = dataCallbacks.get(msg.id);
      if (cbs) {
        // Live-callback path: defer ACK until xterm write callback fires.
        // Queue the original byte count so acknowledgePortData() uses the pty-host's
        // UTF-8 byte count (msg.bytes) rather than JS string.length.
        let queue = pendingPortAckBytes.get(msg.id);
        if (!queue) {
          queue = [];
          pendingPortAckBytes.set(msg.id, queue);
        }
        if (!answered) {
          queue.push(byteCount);
          deliver(cbs, msg.data, streamEnd, undefined);
          return;
        }
        // A batch whose grant changes partway is delivered as one chunk per
        // run, so every write is answered one way; each run keeps its own
        // ack entry, and their byte counts add up to the batch's.
        // Every run is queued before any is delivered: a callback can ack
        // synchronously and retire the queue array under a later run.
        const segments = grantSegments(start, streamEnd!, answered);
        for (const segment of segments) {
          queue.push(segments.length === 1 ? byteCount : segment.end - segment.start);
          if (segment.granted) outstandingGrants.add(msg.id, segment.start, segment.end);
        }
        for (const segment of segments) {
          const data =
            segments.length === 1
              ? msg.data
              : sliceBytes(msg.data, segment.start - start, segment.end - start);
          deliver(cbs, data, segment.end, segment.granted ? "granted" : "withheld");
        }
      } else {
        // Early-buffer path: no xterm write will happen yet, ACK immediately
        // to keep the PTY host queue draining during startup. A buffered chunk
        // may be evicted before anything parses it, so its grants go back.
        const grants = answered ? intersectRanges(answered, [start, streamEnd!]) : [];
        try {
          port.postMessage(returningAck(msg.id, byteCount, grants));
        } catch {
          // Port closed — ack lost, safety timeout will resume PTY
        }

        if (closedIds.has(msg.id)) return;
        let buf = earlyDataBuffer.get(msg.id);
        if (!buf) {
          buf = [];
          earlyDataBuffer.set(msg.id, buf);
        }
        buf.push(
          answered ? { data: msg.data, streamEnd, answered: grants } : { data: msg.data, streamEnd }
        );
        let bytes = (earlyDataBufferBytes.get(msg.id) ?? 0) + earlyChunkSize(msg.data);
        // Evict oldest-first so the buffer holds the most recent output; the
        // attach-time flush is best-effort anyway and the serialized restore
        // replays anything older.
        while (buf.length > MAX_EARLY_BUFFER_CHUNKS || bytes > MAX_EARLY_BUFFER_BYTES) {
          if (buf.length === 1) break;
          bytes -= earlyChunkSize(buf.shift()!.data);
        }
        earlyDataBufferBytes.set(msg.id, bytes);
      }
    }
  });
}

function activatePort(port: MessagePort): void {
  if (messagePort) {
    messagePort.close();
  }
  // Port-generation boundary: the pending-ack FIFO describes chunks delivered
  // on the OUTGOING port, whose host-side ledger is being torn down with it
  // (disconnectWindow disposes that window's PortQueueManager). Carrying the
  // entries across would let stale xterm write completions settle them against
  // the NEW port's ledger — debiting bytes the fresh generation actually has
  // in flight and permanently misaligning the per-chunk FIFO. Stale write
  // callbacks that fire after this clear degrade to no-op acks instead
  // (acknowledgePortData shifts at most what is queued).
  pendingPortAckBytes.clear();
  // The host settles the outgoing port's grants as this view's when it lets
  // that port go: what reached the view stays its own to answer.
  outstandingGrants.clear();
  messagePort = port;
  installPortDataHandler(port);
  markSwitch(PERF_MARKS.PROJECT_SWITCH_PTY_PORT_READY);
  port.addEventListener("close", () => {
    if (messagePort === port) {
      messagePort = null;
    }
  });
  port.start();
}

if (typeof window !== "undefined") {
  window.addEventListener("message", (event) => {
    if (window.top !== window) return;
    if (event.source !== window) {
      return;
    }

    const eventOrigin = event.origin;
    const windowOrigin = window.location.origin;
    const isFile = window.location.protocol === "file:";
    const originOk =
      eventOrigin === windowOrigin || (isFile && eventOrigin === "null" && windowOrigin === "null");

    if (!originOk) {
      return;
    }

    if (event.data?.type === "terminal-port-token" && typeof event.data?.token === "string") {
      expectedToken = event.data.token;

      if (pendingPort && pendingToken === expectedToken) {
        activatePort(pendingPort);
        pendingPort = null;
        pendingToken = null;
        expectedToken = null;
        logDebug("[TerminalClient] MessagePort acquired via postMessage (out-of-order)");
      }
      return;
    }

    if (event.data?.type === "terminal-port" && event.ports?.[0]) {
      const receivedToken = event.data?.token;

      if (!receivedToken) {
        if (event.ports[0]) event.ports[0].close();
        return;
      }

      if (!expectedToken) {
        if (pendingPort) pendingPort.close();
        pendingPort = event.ports[0];
        pendingToken = receivedToken;
        return;
      }

      if (receivedToken !== expectedToken) {
        if (event.ports[0]) event.ports[0].close();
        return;
      }

      activatePort(event.ports[0]);
      expectedToken = null;
      logDebug("[TerminalClient] MessagePort acquired via postMessage");
      return;
    }

    if (event.data?.type === "terminal-worker-port" && event.ports?.[0]) {
      const port = event.ports[0];
      const terminalId = event.data?.terminalId;
      const receivedToken = event.data?.token;
      if (typeof terminalId !== "string" || typeof receivedToken !== "string") {
        port.close();
        return;
      }
      const pending = pendingWorkerPortRequests.get(terminalId);
      if (!pending) {
        // Unsolicited (request already timed out or released) — never adopt.
        port.close();
        return;
      }
      if (pending.token === null) {
        // Port beat the invoke result; park it until the token arrives.
        if (pending.port) pending.port.close();
        pending.port = port;
        pending.portToken = receivedToken;
        return;
      }
      if (pending.token !== receivedToken) {
        port.close();
        return;
      }
      settleWorkerPortRequest(terminalId, port);
    }
  });

  try {
    window.postMessage({ type: "terminal-port-ready" }, window.location.origin);
  } catch {
    // Non-fatal: IPC/SAB fallbacks still work if the ready handshake cannot be posted.
  }
}

function sendInput(id: string, data: string, writer?: TerminalInputWriter): void {
  if (messagePort) {
    maybeStartEchoProbe(id);
    try {
      messagePort.postMessage(
        writer === undefined ? { type: "write", id, data } : { type: "write", id, data, writer }
      );
    } catch (error) {
      logWarn("[TerminalClient] MessagePort write failed, clearing port", { error });
      messagePort = null;

      sendInputOverIpc(id, data, writer);
    }
  } else {
    sendInputOverIpc(id, data, writer);
  }
}

function sendInputOverIpc(id: string, data: string, writer?: TerminalInputWriter): void {
  if (writer === undefined) window.electron.terminal.write(id, data);
  else window.electron.terminal.write(id, data, writer);
}

export const terminalClient = {
  spawn: (options: TerminalSpawnOptions): Promise<string> => {
    if (options.id) closedIds.delete(options.id);
    return window.electron.terminal.spawn(options);
  },

  /**
   * `writer` names who sent the input (#18528), for a plugin observing it. Pass
   * one only where that is known: input without one is reported as nobody's.
   */
  write: (id: string, data: string, writer?: TerminalInputWriter): void => {
    // Typed input is dropped, not queued, while the host is out of reach or
    // another frontend drives: replaying it later would land keystrokes the
    // user can no longer see the context for. The pane it was meant for says
    // why, in place.
    if (isTerminalInputBlocked()) {
      noteRefusedInput(id);
      return;
    }
    sendInput(id, data, writer);
  },

  /**
   * A reply xterm writes on the terminal's own behalf (a cursor or device
   * report, a focus change). It still goes while the window is on its way to
   * another host: the terminal is live and on screen until the switch lands,
   * and a program left waiting on its query can hang.
   */
  writeReply: (id: string, data: string): void => {
    if (isTerminalReplyBlocked()) return;
    sendInput(id, data);
  },

  /**
   * Submit text as a command to the terminal.
   * This handles bracketed paste wrapping and CR timing on the backend
   * for reliable command execution across all CLIs.
   *
   * Resolving means the submission was accepted onto the terminal's lane, not
   * that it was written — that has always been true and is the gap #12337
   * closes. Pass `submissionToken` to have the outcome tracked, then read it
   * back with {@link getSubmissions} or `terminal.getStatus`.
   *
   * `handbackCode` rides along when the caller asked for a handback (#12488);
   * its instruction must already be in `text`. Passed only when present, so an
   * ordinary submit crosses the bridge exactly as before.
   *
   * `guard: "no-choice-dialog"` refuses the text while the agent is observed
   * waiting on a choice dialog (#16209), which would take it.
   *
   * `writer` is as in `write`.
   */
  submit: (
    id: string,
    text: string,
    submissionToken?: string,
    handbackCode?: string,
    guard?: "no-choice-dialog",
    writer?: TerminalInputWriter
  ): Promise<void> => {
    const blocked = getTerminalInputBlock();
    if (blocked) {
      noteRefusedInput(id);
      return Promise.reject(terminalInputBlockedError(blocked));
    }
    if (writer !== undefined) {
      return window.electron.terminal.submit(
        id,
        text,
        submissionToken,
        handbackCode,
        undefined,
        guard,
        writer
      );
    }
    if (guard !== undefined) {
      return window.electron.terminal.submit(
        id,
        text,
        submissionToken,
        handbackCode,
        undefined,
        guard
      );
    }
    return handbackCode === undefined
      ? window.electron.terminal.submit(id, text, submissionToken)
      : window.electron.terminal.submit(id, text, submissionToken, handbackCode);
  },

  /**
   * {@link submit} for a composer draft carrying image chips (#12792).
   * `imagePaths` are absolute and each also appears in `text`, in order; an
   * agent that takes a lone pasted path as an image attachment gets each one
   * that way, and every other agent gets `text` exactly as `submit` sends it.
   */
  submitWithImages: (
    id: string,
    text: string,
    imagePaths: string[],
    submissionToken?: string,
    writer?: TerminalInputWriter
  ): Promise<void> => {
    // Main refuses the whole submission over one path it cannot attach, so a
    // chip that could never be an attachment (a UNC share, say) is dropped
    // here and simply stays text — the draft still goes out.
    const blocked = getTerminalInputBlock();
    if (blocked) {
      noteRefusedInput(id);
      return Promise.reject(terminalInputBlockedError(blocked));
    }
    const attachable = imagePaths.filter(isImageAttachmentPath).slice(0, MAX_SUBMIT_IMAGE_PATHS);
    if (writer !== undefined) {
      return window.electron.terminal.submit(
        id,
        text,
        submissionToken,
        undefined,
        attachable.length > 0 ? attachable : undefined,
        undefined,
        writer
      );
    }
    if (attachable.length > 0) {
      return window.electron.terminal.submit(id, text, submissionToken, undefined, attachable);
    }
    return submissionToken === undefined
      ? window.electron.terminal.submit(id, text)
      : window.electron.terminal.submit(id, text, submissionToken);
  },

  /**
   * Resolve one submission token across several terminals (#12337). Answers
   * `found` / `absent` / `unreadable` per id, so a terminal that could not be
   * read is never mistaken for one holding no record.
   */
  getSubmissions: (
    terminalIds: string[],
    submissionToken: string
  ): Promise<Record<string, TerminalSubmissionLookup>> => {
    return window.electron.terminal.getSubmissions(terminalIds, submissionToken);
  },

  /**
   * Read `lastOutputChangeAt` across several terminals (#12495). Answers
   * `read` / `unreadable` per id, so a terminal that could not be read is never
   * mistaken for one whose screen has not changed.
   */
  getOutputActivity: (
    terminalIds: string[]
  ): Promise<Record<string, TerminalOutputActivityLookup>> => {
    return window.electron.terminal.getOutputActivity(terminalIds);
  },

  /**
   * Send a single key chord to the terminal (e.g. "escape", "ctrl+c").
   */
  sendKey: (id: string, key: string, writer?: TerminalInputWriter): void => {
    if (isTerminalInputBlocked()) return;
    if (writer === undefined) window.electron.terminal.sendKey(id, key);
    else window.electron.terminal.sendKey(id, key, writer);
  },

  /**
   * Mirror a panel rename onto the pty-host's terminal record. The renderer
   * store is the display source, but the fleet overview, session journal and
   * shutdown records all read the pty-host copy — without this they keep
   * naming the run by its launch title (#11830).
   */
  updateWorktreeId: (id: string, worktreeId: string | null): void => {
    window.electron.terminal.updateWorktreeId(id, worktreeId);
  },

  updateTitle: (id: string, title: string, titleMode: PanelTitleMode): void => {
    window.electron.terminal.updateTitle(id, title, titleMode);
  },

  /**
   * Send a double-Escape to each terminal in the batch, with a per-PTY delay
   * scheduled inside the PTY host utility process. Used by fleet.interrupt to
   * drop each armed agent out of sub-menus/dialogs without the sub-10ms
   * timing collapse that renderer-side setTimeout exhibits under IPC jitter.
   */
  batchDoubleEscape: (ids: string[], writer?: TerminalInputWriter): void => {
    if (ids.length === 0 || isTerminalInputBlocked()) return;
    if (writer === undefined) window.electron.terminal.batchDoubleEscape(ids);
    else window.electron.terminal.batchDoubleEscape(ids, writer);
  },

  /**
   * Fan one data payload to every armed PTY in a single IPC round-trip.
   * Used by fleet broadcast: for each keystroke we send one main→host
   * message, the host writes to each PTY in a tight loop. Keeps renderer
   * latency bounded regardless of fleet size.
   */
  broadcast: (
    ids: string[],
    data: string,
    reportSuccess = false,
    writer?: TerminalInputWriter
  ): void => {
    if (ids.length === 0 || data.length === 0 || isTerminalInputBlocked()) return;
    if (writer === undefined) {
      window.electron.terminal.broadcastWrite(ids, data, reportSuccess);
    } else {
      window.electron.terminal.broadcastWrite(ids, data, reportSuccess, writer);
    }
  },

  /**
   * Listen for per-target results emitted after a fleet broadcast write that
   * failed somewhere, or that was asked to report successes.
   * Used by `fleetRawInputBroadcast` to surface the failure chip and to
   * auto-disarm targets whose pty is permanently gone (EPIPE/EIO/EBADF/
   * ECONNRESET).
   */
  onBroadcastResult: (callback: (data: BroadcastWriteResultPayload) => void): (() => void) => {
    return window.electron.terminal.onBroadcastWriteResult(callback);
  },

  /**
   * Geometry the PTY actually holds after each resize.
   */
  onResizeResult: (callback: (id: string, result: TerminalResizeResult) => void): (() => void) => {
    return window.electron.terminal.onResizeResult(callback);
  },

  resize: (id: string, cols: number, rows: number): void => {
    // Normalized here rather than downstream: the MessagePort path reaches the
    // pty-host without passing through Main, so a clamp applied only in the IPC
    // handler would bound the fallback transport and not the primary one —
    // leaving the PTY at a width xterm never adopts (#11641).
    const normalizedCols = normalizeTerminalGridDimension(cols);
    const normalizedRows = normalizeTerminalGridDimension(rows);
    if (messagePort) {
      try {
        messagePort.postMessage({
          type: "resize",
          id,
          cols: normalizedCols,
          rows: normalizedRows,
        });
      } catch (error) {
        logWarn("[TerminalClient] MessagePort resize failed, clearing port", { error });
        messagePort = null;

        window.electron.terminal.resize(id, normalizedCols, normalizedRows);
      }
    } else {
      window.electron.terminal.resize(id, normalizedCols, normalizedRows);
    }
  },

  kill: (id: string, options?: TerminalKillOptions): Promise<void> => {
    markClosed(id);
    earlyDataBuffer.delete(id);
    earlyDataBufferBytes.delete(id);
    pendingPortAckBytes.delete(id);
    outstandingGrants.delete(id);
    portAckGenerations.delete(id);
    pendingEchoProbes.delete(id);
    settleWorkerPortRequest(id, null);
    return options ? window.electron.terminal.kill(id, options) : window.electron.terminal.kill(id);
  },

  locate: (id: string): Promise<TerminalLocation> => window.electron.terminal.locate(id),

  gracefulKill: (id: string, options?: TerminalKillOptions): Promise<string | null> => {
    markClosed(id);
    earlyDataBuffer.delete(id);
    earlyDataBufferBytes.delete(id);
    pendingPortAckBytes.delete(id);
    outstandingGrants.delete(id);
    portAckGenerations.delete(id);
    pendingEchoProbes.delete(id);
    settleWorkerPortRequest(id, null);
    return options
      ? window.electron.terminal.gracefulKill(id, options)
      : window.electron.terminal.gracefulKill(id);
  },

  trash: (id: string): Promise<void> => {
    markClosed(id);
    earlyDataBuffer.delete(id);
    earlyDataBufferBytes.delete(id);
    pendingPortAckBytes.delete(id);
    // Its grants stay: a trashed pane keeps parsing what it had queued and
    // settles them as it goes, or hands them back when it is torn down (#18367).
    portAckGenerations.delete(id);
    pendingEchoProbes.delete(id);
    settleWorkerPortRequest(id, null);
    return window.electron.terminal.trash(id);
  },

  restore: (id: string): Promise<boolean> => {
    closedIds.delete(id);
    return window.electron.terminal.restore(id);
  },

  onData: (id: string, callback: TerminalDataCallback): (() => void) => {
    closedIds.delete(id);
    // Register in per-terminal callback set for MessagePort data dispatch
    let cbs = dataCallbacks.get(id);
    if (!cbs) {
      cbs = new Set();
      dataCallbacks.set(id, cbs);
    }
    cbs.add(callback);

    // Flush any data that arrived before callbacks were registered
    const buffered = earlyDataBuffer.get(id);
    if (buffered) {
      earlyDataBuffer.delete(id);
      earlyDataBufferBytes.delete(id);
      for (const chunk of buffered) {
        if (chunk.answered === undefined) {
          deliver([callback], chunk.data, chunk.streamEnd, undefined);
          continue;
        }
        // What this view was granted went back with the early ack: the host
        // answers it now, and the pane only what the host can't make (#18367).
        const end = chunk.streamEnd!;
        const begin = end - utf8Length(chunk.data);
        const segments = grantSegments(begin, end, chunk.answered);
        for (const segment of segments) {
          const data =
            segments.length === 1
              ? chunk.data
              : sliceBytes(chunk.data, segment.start - begin, segment.end - begin);
          deliver([callback], data, segment.end, segment.granted ? "host" : "withheld");
        }
      }
    }

    // IPC fallback: always dispatch IPC data. The pty-host ensures each data chunk is sent
    // through exactly ONE visual path (MessagePort, SAB, or IPC) via a `visualWritten` flag,
    // so there is no double-delivery risk. Previously this path was suppressed when
    // messagePortConnected was true, but that caused data loss when the pty-host's per-window
    // project filter routed data through IPC instead of MessagePort (e.g., during project
    // switch when windowProjectMap hasn't updated yet).
    const ipcCleanup = window.electron.terminal.onData(
      id,
      (data: string | Uint8Array, streamEnd?: number, grant?: "host") => {
        if (streamEnd === undefined) callback(data);
        else if (grant === undefined) callback(data, streamEnd);
        else callback(data, streamEnd, grant);
      }
    );

    return () => {
      const set = dataCallbacks.get(id);
      if (set) {
        set.delete(callback);
        if (set.size === 0) dataCallbacks.delete(id);
      }
      ipcCleanup();
    };
  },

  /**
   * Subscribe to host-pushed activity-tier reconciliation messages.
   * The PTY host emits these whenever it rewrites a terminal's tier on its own
   * (window connect/disconnect/project switch) so the renderer can re-arm its
   * dedupe baseline (TerminalRendererPolicy.initializeBackendTier) before the
   * producer gate suppresses output. Rides the per-window MessagePort, so it is
   * FIFO-ordered ahead of subsequent data chunks. Returns a cleanup function.
   */
  onTierChanged: (callback: (id: string, tier: "active" | "background") => void): (() => void) => {
    tierChangedCallbacks.add(callback);
    return () => {
      tierChangedCallbacks.delete(callback);
    };
  },

  /**
   * Request a dedicated worker-ingest MessagePort for one terminal (issue
   * #10960). Resolves with the port — which the caller must transfer into the
   * parse worker WITHOUT reading — or null (no pty client, window teardown,
   * timeout). One request in flight per terminal.
   */
  requestWorkerIngestPort: (id: string): Promise<MessagePort | null> => {
    if (pendingWorkerPortRequests.has(id)) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const pending: PendingWorkerPortRequest = {
        token: null,
        port: null,
        portToken: null,
        resolve,
        timeout: setTimeout(
          () => settleWorkerPortRequest(id, null),
          WORKER_PORT_REQUEST_TIMEOUT_MS
        ),
      };
      pendingWorkerPortRequests.set(id, pending);
      window.electron.terminal
        .requestWorkerIngestPort(id)
        .then((result) => {
          if (pendingWorkerPortRequests.get(id) !== pending) return;
          if (!result?.token) {
            settleWorkerPortRequest(id, null);
            return;
          }
          pending.token = result.token;
          if (!pending.port) return;
          if (pending.portToken === result.token) {
            settleWorkerPortRequest(id, pending.port);
          } else {
            // Token mismatch — spoofed or stale delivery. Drop the port and
            // let the timeout settle the request.
            try {
              pending.port.close();
            } catch {
              // already closed
            }
            pending.port = null;
            pending.portToken = null;
          }
        })
        .catch(() => {
          if (pendingWorkerPortRequests.get(id) === pending) {
            settleWorkerPortRequest(id, null);
          }
        });
    });
  },

  /**
   * Release a terminal's dedicated worker-ingest port: settles any pending
   * request as null and tells Main to close the pair (the pty-host tears its
   * side down via the port-close event).
   */
  releaseWorkerIngestPort: (id: string): void => {
    settleWorkerPortRequest(id, null);
    // Main-side cleanup is best-effort; the host's port-close handler is the
    // backstop.
    safeFireAndForget(window.electron.terminal.releaseWorkerIngestPort(id), {
      context: "release worker ingest port",
    });
  },

  /** Ask the host to route this terminal's bytes to its dedicated port. */
  sendWorkerIngestEngage: (id: string): boolean => {
    if (!messagePort) return false;
    try {
      messagePort.postMessage({ type: "worker-ingest-engage", id });
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Ask the host to route this terminal's bytes back to the window port. The
   * host answers with an `ingest-detached` sentinel (carrying `drainId`) on
   * the dedicated port, which the worker converts to a `port-drained` response.
   */
  sendWorkerIngestRelease: (id: string, drainId: number): boolean => {
    if (!messagePort) return false;
    try {
      messagePort.postMessage({ type: "worker-ingest-release", id, drainId });
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Subscribe to resets from a remote host's relayed port: clear the terminal
   * and repaint it from `snapshot` (null: leave it cleared). Pending acks and
   * buffered output for the terminal are already discarded when this fires.
   * While nobody subscribes, the reset is painted through the data path.
   */
  onReset: (
    callback: (id: string, snapshot: SerializedTerminalSnapshot | null) => void
  ): (() => void) => {
    resetCallbacks.add(callback);
    return () => {
      resetCallbacks.delete(callback);
    };
  },

  /** Subscribe to engage-barrier markers (see sendWorkerIngestEngage). */
  onWorkerIngestEngaged: (callback: (id: string) => void): (() => void) => {
    workerIngestEngagedCallbacks.add(callback);
    return () => {
      workerIngestEngagedCallbacks.delete(callback);
    };
  },

  onExit: (
    callback: (id: string, exitCode: number, context?: TerminalExitContext) => void
  ): (() => void) => {
    return window.electron.terminal.onExit(callback);
  },

  onAgentStateChanged: (callback: (data: AgentStateChangePayload) => void): (() => void) => {
    return window.electron.terminal.onAgentStateChanged(callback);
  },

  onAgentDetected: (callback: (data: AgentDetectedPayload) => void): (() => void) => {
    return window.electron.terminal.onAgentDetected(callback);
  },

  onAgentExited: (callback: (data: AgentExitedPayload) => void): (() => void) => {
    return window.electron.terminal.onAgentExited(callback);
  },

  onFallbackTriggered: (callback: (data: AgentFallbackTriggeredPayload) => void): (() => void) => {
    return window.electron.terminal.onFallbackTriggered(callback);
  },

  onActivity: (callback: (data: TerminalActivityPayload) => void): (() => void) => {
    return window.electron.terminal.onActivity(callback);
  },

  onTrashed: (callback: (data: { id: string; expiresAt: number }) => void): (() => void) => {
    return window.electron.terminal.onTrashed(callback);
  },

  onRestored: (callback: (data: { id: string }) => void): (() => void) => {
    return window.electron.terminal.onRestored(callback);
  },

  setActivityTier: (
    id: string,
    tier: "active" | "background",
    pollingIntervalMs?: number
  ): void => {
    window.electron.terminal.setActivityTier(id, tier, pollingIntervalMs);
  },

  /**
   * Report the UI-focused terminal (or null) to the backend so the pty-host
   * can prioritize it in per-window backpressure and output batching. A soft
   * hint — fire-and-forget, deduped upstream by the focus subscription.
   */
  setFocusedTerminal: (id: string | null): void => {
    window.electron.terminal.setFocused(id);
  },

  /**
   * Acknowledge processed data bytes to the backend (Flow Control — IPC path).
   */
  acknowledgeData: (id: string, length: number): void => {
    window.electron.terminal.acknowledgeData(id, length);
  },

  /**
   * Acknowledge processed data bytes via the MessagePort (Flow Control — port path).
   * Called from TerminalInstanceService.writeToTerminal() after xterm consumes the chunk.
   * Uses the original pty-host byte counts queued by installPortDataHandler, not the
   * caller's byte count, to avoid UTF-16 vs UTF-8 length mismatches.
   * `chunkCount` is how many host-sent chunks the completed write coalesced —
   * that many FIFO entries are settled and summed into ONE ack message (the
   * host's removeBytes accepts aggregate counts, same as discardPortAcks).
   * Shifts at most what is queued: entries for IPC or early-buffer-flushed
   * data never exist, so over-counted requests degrade to a no-op.
   * `generation` is {@link getPortAckGeneration} as it stood when the chunk was
   * queued for writing; a reset since then retired its entries, so the ack is
   * dropped rather than allowed to settle output that arrived after the reset.
   */
  acknowledgePortData: (
    id: string,
    _bytes: number,
    chunkCount = 1,
    generation?: number,
    settlement?: { range: StreamRange; returned: readonly number[] }
  ): void => {
    if (!messagePort) return;
    if (generation !== undefined && generation !== currentPortAckGeneration(id)) return;
    const queue = pendingPortAckBytes.get(id);
    let bytes = 0;
    if (queue && queue.length > 0) {
      const take = Math.min(chunkCount, queue.length);
      for (let i = 0; i < take; i++) {
        bytes += queue[i]!;
      }
      queue.splice(0, take);
      // Clean up empty queue to prevent unbounded map growth
      if (queue.length === 0) {
        pendingPortAckBytes.delete(id);
      }
    }
    // Settled by range, not by FIFO position: IPC and early-buffered writes
    // shift entries they never queued (#18367).
    const settled = settlement
      ? outstandingGrants.take(id, settlement.range.start, settlement.range.end)
      : [];
    if (bytes === 0 && settled.length === 0) return;
    const returned = settled.length > 0 ? intersectRanges(settled, settlement!.returned) : [];
    try {
      messagePort.postMessage(
        settled.length === 0
          ? { type: "ack", id, bytes }
          : returned.length === 0
            ? { type: "ack", id, bytes, settled }
            : { type: "ack", id, bytes, settled, returned }
      );
    } catch {
      // Port closed — ack lost, safety timeout will resume PTY
    }
  },

  /**
   * The terminal's port-ack generation (see acknowledgePortData). Always 0 for
   * a terminal that never received a remote reset.
   */
  getPortAckGeneration: (id: string): number => currentPortAckGeneration(id),

  /**
   * Drain the entire pending port-ack FIFO for a terminal as one batched ack.
   * Called when a queued port chunk is dropped without ever reaching xterm
   * (renderer-side destroy without a prior kill — project close, LRU
   * eviction) — the pty-host's queuedBytes ledger still counts them, so
   * dropping the queue without acking leaves a permanent deficit that degrades
   * every backpressure pause to the 10s safety timeout (#9910). The FIFO entry
   * is always deleted, even when the port is gone or postMessage throws: stale
   * entries would be re-summed into phantom acks on the next discard.
   */
  discardPortAcks: (id: string): void => {
    // Nothing will parse the output the view was granted and hasn't answered.
    const grants = outstandingGrants.takeAll(id);
    const queue = pendingPortAckBytes.get(id);
    pendingPortAckBytes.delete(id);
    let bytes = 0;
    for (const entry of queue ?? []) {
      bytes += entry;
    }
    if (!messagePort || (bytes === 0 && grants.length === 0)) return;
    try {
      messagePort.postMessage(returningAck(id, bytes, grants));
    } catch {
      // Port closed — ack lost, safety timeout will resume PTY
    }
  },

  /**
   * Query backend for terminals belonging to a specific project.
   * Used during state hydration to reconcile UI with backend processes.
   */
  getForProject: (projectId: string): Promise<BackendTerminalInfo[]> => {
    return window.electron.terminal.getForProject(projectId);
  },

  /** One terminal's live record, including the grid its PTY is on now. */
  getInfo: (id: string): Promise<TerminalInfoPayload> => {
    return window.electron.terminal.getInfo(id);
  },

  /**
   * Every terminal the host knows of, assistants included — unlike
   * {@link getForProject}, whose inventory leaves them out. A shard that fails
   * to answer contributes nothing rather than an error.
   */
  getAll: (): Promise<BackendTerminalInfo[]> => {
    return window.electron.terminal.getAllTerminals();
  },

  /**
   * Reconnect to an existing terminal process in the backend.
   * Returns the terminal info if it exists, error otherwise.
   */
  reconnect: (terminalId: string): Promise<TerminalReconnectResult> => {
    closedIds.delete(terminalId);
    return window.electron.terminal.reconnect(terminalId);
  },

  /**
   * Probe reconnect state for many terminals in a single round-trip.
   * Returns a map keyed by terminal ID; missing/failed IDs report
   * `{ exists: false }`. Used by the cold-boot panel-restore prefetch.
   */
  reconnectBulk: (terminalIds: string[]): Promise<Record<string, TerminalReconnectResult>> => {
    for (const id of terminalIds) closedIds.delete(id);
    return window.electron.terminal.reconnectBulk(terminalIds);
  },

  /**
   * Replay terminal history from backend semantic buffer.
   * Used after reconnecting to restore terminal output.
   */
  replayHistory: (terminalId: string, maxLines?: number): Promise<{ replayed: number }> => {
    return window.electron.terminal.replayHistory(terminalId, maxLines);
  },

  /**
   * Get serialized terminal state from headless xterm backend.
   * Returns full terminal state including colors, formatting, cursor position.
   * Used for fast restoration on app reload.
   */
  getSerializedState: (
    terminalId: string,
    options?: SerializeReadOptions
  ): Promise<SerializedTerminalSnapshot | null> => {
    return options === undefined
      ? window.electron.terminal.getSerializedState(terminalId)
      : window.electron.terminal.getSerializedState(terminalId, options);
  },

  /**
   * Get serialized terminal states in a single round-trip.
   * Returns a map keyed by terminal ID with null for missing states.
   */
  getSerializedStates: (
    panelIds: string[]
  ): Promise<Record<string, SerializedTerminalSnapshot | null>> => {
    return window.electron.terminal.getSerializedStates(panelIds);
  },

  /**
   * Get SharedArrayBuffers for zero-copy terminal I/O.
   * Returns empty arrays if SharedArrayBuffer is unavailable (fallback to IPC).
   */
  getSharedBuffers: (): Promise<{
    visualBuffers: SharedArrayBuffer[];
    signalBuffer: SharedArrayBuffer | null;
  }> => {
    return window.electron.terminal.getSharedBuffers();
  },

  /**
   * Force resume a terminal that may be paused due to backpressure.
   * User-initiated action to unblock a terminal.
   */
  forceResume: (id: string): Promise<void> => {
    return window.electron.terminal.forceResume(id);
  },

  /** Reset the input modes a dead program left on, without writing to the process. */
  resetModes: (id: string): Promise<boolean> => {
    return window.electron.terminal.resetModes(id);
  },

  /**
   * Listen for terminal status changes (flow control state).
   *
   * Subscribes to both delivery paths: the Main-process IPC broadcast and the
   * per-window MessagePort pulses (data-loss for a saturated window in the
   * multi-window fan-out, issue #9891). A window only receives port pulses meant
   * for it, so the discontinuity marker lands in the right place.
   */
  onStatus: (callback: (data: TerminalStatusPayload) => void): (() => void) => {
    terminalStatusCallbacks.add(callback);
    const ipcCleanup = window.electron.terminal.onStatus(callback);
    return () => {
      terminalStatusCallbacks.delete(callback);
      ipcCleanup();
    };
  },

  /**
   * Listen for submit-lane status on any terminal (#11875). Unlike `onStatus`
   * this is a plain event-bus passthrough — there is no MessagePort path,
   * because a slow submit is a rare per-terminal transition rather than a
   * throughput pulse. Callers filter by `payload.id` themselves.
   */
  onSubmitStatus: (callback: (data: TerminalSubmitStatusPayload) => void): (() => void) =>
    window.electron.terminal.onSubmitStatus(callback),

  /**
   * Listen for the first send written to an agent run of this project that
   * had no first prompt (#15521). Callers filter by `payload.id` themselves.
   */
  onFirstPrompt: (callback: (data: TerminalFirstPromptPayload) => void): (() => void) =>
    window.electron.terminal.onFirstPrompt(callback),

  /**
   * Listen for an agent run of this project taking a new title, as the host
   * observed it (#18369). Callers filter by `payload.id` themselves.
   */
  onObservedTitle: (callback: (data: TerminalObservedTitlePayload) => void): (() => void) =>
    window.electron.terminal.onObservedTitle(callback),

  /**
   * Listen for a pane's pending terminal notices: whether an agent in it is
   * waiting to hear about other terminals, and where its next line stands.
   * Sent only to the owning project's views. Callers filter by `terminalId`.
   */
  onNotifyState: (callback: (data: PaneNotifyState) => void): (() => void) =>
    window.electron.terminal.onNotifyState(callback),

  /**
   * Listen for terminal reliability metrics (pause-start/end, suspend,
   * pending-bytes-gauge, throughput-rate, pause-duration-gauge,
   * queue-depth-gauge, data-loss-count). Emitted by the host's
   * `ResourceGovernor` tick and the queue managers' pause/resume paths.
   */
  onReliabilityMetric: (
    callback: (data: TerminalReliabilityMetricPayload) => void
  ): (() => void) => {
    return window.electron.terminal.onReliabilityMetric(callback);
  },

  /**
   * Listen for backend crash events.
   */
  onBackendCrashed: (
    callback: (data: {
      crashType: string;
      code: number | null;
      signal: string | null;
      timestamp: number;
    }) => void
  ): (() => void) => {
    return window.electron.terminal.onBackendCrashed(callback);
  },

  /**
   * Listen for backend recovering events (during auto-restart backoff).
   */
  onBackendRecovering: (
    callback: (data: {
      crashType: string;
      code: number | null;
      signal: string | null;
      timestamp: number;
    }) => void
  ): (() => void) => {
    return window.electron.terminal.onBackendRecovering(callback);
  },

  /**
   * Listen for backend ready events (after crash recovery).
   */
  onBackendReady: (callback: () => void): (() => void) => {
    return window.electron.terminal.onBackendReady(callback);
  },

  /**
   * Listen for spawn result events (success or failure).
   * This is emitted for every spawn attempt with the result.
   */
  onSpawnResult: (callback: (id: string, result: SpawnResult) => void): (() => void) => {
    return window.electron.terminal.onSpawnResult(callback);
  },

  onReduceScrollback: (callback: (data: { targetLines: number }) => void): (() => void) => {
    return window.electron.terminal.onReduceScrollback(callback);
  },

  onRestoreScrollback: (callback: (data: { terminalIds: string[] }) => void): (() => void) => {
    return window.electron.terminal.onRestoreScrollback(callback);
  },

  restartService: (): Promise<void> => {
    return window.electron.terminal.restartService();
  },

  /** Main's current terminal-host memory pause snapshot (#12375). */
  getHostMemoryPause: (): Promise<HostMemoryPauseSnapshot> => {
    return window.electron.terminal.getHostMemoryPause();
  },

  /**
   * Listen for terminal-host memory pause changes. Main pushes only to each
   * window's active view, so pair this with `getHostMemoryPause`.
   */
  onHostMemoryPause: (callback: (snapshot: HostMemoryPauseSnapshot) => void): (() => void) => {
    return window.electron.terminal.onHostMemoryPause(callback);
  },
} as const;
