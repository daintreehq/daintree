import type { MessagePort } from "node:worker_threads";
import { SharedRingBuffer } from "../../../shared/utils/SharedRingBuffer.js";
import {
  POOL_ENV_EMPTY_HASH,
  carriesPoolStrippedEnv,
  computePoolEnvHash,
} from "../../services/pty/ptyPoolEnvHash.js";
import { markPerformance } from "../../utils/performance.js";
import { PortBatcher, type PortBatcherFailedBatch } from "../index.js";
import type { PtyHostDriveLease } from "../../../shared/types/pty-host.js";
import { terminalInputWriterOf } from "../../../shared/utils/terminalInputWriter.js";
import type { HandlerMap, HostContext } from "./types.js";
import { createTypingNotifier } from "../typingNotice.js";

function batchDataToString(data: Uint8Array): string {
  return Buffer.from(data).toString("utf8");
}

/** The lease a remote endpoint's bridge checked a message against, when it stamped one. */
function leaseStamp(portMsg: { leaseId?: unknown }): number | undefined {
  return Number.isSafeInteger(portMsg.leaseId) ? (portMsg.leaseId as number) : undefined;
}

function isDriveLease(value: unknown): value is PtyHostDriveLease {
  if (!value || typeof value !== "object") return false;
  const lease = value as Record<string, unknown>;
  return (
    typeof lease.projectId === "string" &&
    lease.projectId !== "" &&
    Number.isSafeInteger(lease.leaseId) &&
    (lease.holderConnection === null || Number.isSafeInteger(lease.holderConnection))
  );
}

/**
 * Replace `target` with `projectIds`, or leave it untouched when the payload
 * is not a list of project ids. Indexed rather than `.some()`, which skips
 * holes: a sparse array like `["a", <hole>]` would pass and then insert
 * `undefined` into the set.
 */
function replaceProjectSet(target: Set<string>, projectIds: unknown, type: string): void {
  const malformed =
    !Array.isArray(projectIds) ||
    projectIds.length !== Object.keys(projectIds).length ||
    projectIds.some((projectId) => typeof projectId !== "string" || !projectId);
  if (malformed) {
    console.warn(`[PtyHost] ${type} payload is not a list of project ids, ignoring`);
    return;
  }
  target.clear();
  for (const projectId of projectIds as string[]) target.add(projectId);
}

// Reply owners name port connections in a terminal's reply ledger.
let lastReplyOwner = 0;
function allocateReplyOwner(): number {
  lastReplyOwner += 1;
  return lastReplyOwner;
}

const MAX_SETTLED_PAIRS = 4096;

/** Flat `[start, end, ...]` stream ranges from a renderer, or undefined if malformed. */
function readStreamRanges(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length % 2 !== 0 || value.length > MAX_SETTLED_PAIRS * 2) {
    return undefined;
  }
  for (let i = 0; i < value.length; i += 2) {
    const start: unknown = value[i];
    const end: unknown = value[i + 1];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
    if ((start as number) < 0 || (end as number) < (start as number)) return undefined;
  }
  return value as number[];
}

export function createConnectionHandlers(ctx: HostContext): HandlerMap {
  const {
    ptyManager,
    rendererConnections,
    terminalWorkerConnections,
    windowProjectMap,
    fallbackEligibleProjects,
    frozenViewProjects,
    cachedViewProjects,
    windowFocusedTerminalMap,
    disconnectWindow,
    disconnectTerminalWorkerPort,
    recomputeActivityTiers,
    createPortQueueManager,
    createTerminalWorkerPortQueueManager,
    sendEvent,
    ipcQueueManager,
  } = ctx;

  // A project coming back on screen after no window showed it. Its output now
  // reaches the shown view on that view's port, and whatever its IPC ledger
  // still holds was charged by copies to cached views that may never ack it
  // (frozen, evicted, or repainted from a snapshot). Left in place, the next
  // background stretch would start from a full queue (#16497). Acks still on
  // their way clamp at zero.
  const showProjectInWindow = (windowId: number, projectId: string | null): void => {
    const shownBefore = projectId !== null && [...windowProjectMap.values()].includes(projectId);
    windowProjectMap.set(windowId, projectId);
    if (projectId === null || shownBefore) return;
    for (const id of ptyManager.getTerminalsForProject(projectId)) {
      // A held pause keeps its safety timer, which clears the ledger itself
      // and reports the resume; clearing here would release it silently.
      if (ipcQueueManager.isPaused(id)) continue;
      ipcQueueManager.clearQueue(id);
    }
  };

  return {
    "connect-port": (msg, ports) => {
      const windowId: number | undefined = msg.windowId;
      if (typeof windowId !== "number") {
        console.warn("[PtyHost] connect-port missing windowId, ignoring");
        return;
      }

      if (!ports || ports.length === 0) {
        console.warn("[PtyHost] connect-port message received but no ports provided");
        return;
      }

      const receivedPort = ports[0] as MessagePort;
      // Opaque to the host — it only ever echoes this back so Main can address
      // the exact view that read a chunk off this port (#12557).
      const holderWebContentsId: number | undefined =
        typeof msg.holderWebContentsId === "number" ? msg.holderWebContentsId : undefined;
      const existing = rendererConnections.get(windowId);

      // Duplicate port check
      if (existing?.port === receivedPort) {
        try {
          receivedPort.start();
        } catch {
          // ignore
        }
        console.log(
          `[PtyHost] MessagePort already connected for window ${windowId}, ignoring duplicate`
        );
        return;
      }

      // Replace existing connection for this window
      if (existing) {
        disconnectWindow(windowId, "port-replace");
      }
      // A port that closed under this window's view without word of a crash:
      // the view is alive and connecting again, so what it was posted is its own.
      ctx.settleClosedReplyOwner(windowId);

      const perWindowQueueManager = createPortQueueManager(windowId);
      // The ledger's name for this connection's view (#18367). A local view
      // settles what it was granted in its acks. A remote endpoint's bridge
      // takes the batch for a client that answers as it always has, so it is
      // settled as it is posted.
      const replyOwner = allocateReplyOwner();
      const settlesInAcks = windowId >= 0;
      const perWindowBatcher = new PortBatcher({
        portQueueManager: perWindowQueueManager,
        getFocusedTerminalId: () => windowFocusedTerminalMap.get(windowId) ?? null,
        postMessage: (id, data, bytes, streamEnd, answered) => {
          // Structured-clone the chunk — no transfer list. This port is
          // Electron's utility-process MessagePortMain, whose postMessage
          // transfer array accepts MessagePortMain entries only: passing an
          // ArrayBuffer throws "Port at index 0 is not a valid port", and the
          // onError fallback then tears down the healthy port, severing the
          // window's terminal stream. The zero-copy transfer attempt was
          // never exercised before terminals carried a resolved projectId
          // (the project filter kept this path dormant), so the clone here
          // is the proven behaviour.
          if (answered === undefined) {
            receivedPort.postMessage({ type: "data", id, data, bytes, streamEnd });
          } else if (settlesInAcks) {
            receivedPort.postMessage({ type: "data", id, data, bytes, streamEnd, answered });
          } else {
            receivedPort.postMessage({ type: "data", id, data, bytes, streamEnd });
            if (answered.length > 0) ptyManager.settleReplies(id, replyOwner, answered);
          }
        },
        onError: (error: unknown, failedBatches: PortBatcherFailedBatch[]) => {
          console.warn(
            `[PtyHost] Port postMessage failed for window ${windowId}; falling back to IPC and disconnecting the port:`,
            error
          );
          // The view gets these off the IPC path, where it can settle no grant,
          // so what it was granted goes back to the host with the rest of what
          // never reached it (#18367).
          const unposted: Array<{ id: string; answered: number[] }> = [];
          for (const batch of failedBatches) {
            if (batch.bytes <= 0) continue;
            if (batch.answered && batch.answered.length > 0) {
              unposted.push({ id: batch.id, answered: batch.answered });
            }
            // Addressed to this view alone (#12557). Everyone else already
            // has these bytes: sibling windows took them on their own ports,
            // and port-less views took them from the supplementary IPC
            // fallback that this window's acceptance kept open. Addressed by
            // the holder's identity rather than its window, so a switch
            // completing before Main routes this cannot redirect it.
            sendEvent({
              type: "data",
              id: batch.id,
              data: batchDataToString(batch.data),
              portRecoveryWebContentsId: holderWebContentsId,
              streamEnd: batch.streamEnd,
              hostAnswers: true,
            });
          }
          disconnectWindow(windowId, "postMessage-error", { unposted });
        },
      });
      receivedPort.start();
      console.log(
        `[PtyHost] MessagePort received from Main for window ${windowId}, starting listener...`
      );

      const noteTypedInput = createTypingNotifier(sendEvent);

      const handler = (event: MessageEvent) => {
        const portMsg = event?.data ? event.data : event;

        if (!portMsg || typeof portMsg !== "object") {
          console.warn("[PtyHost] Invalid MessagePort message:", portMsg);
          return;
        }

        try {
          if (
            portMsg.type === "write" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.data === "string"
          ) {
            if (!ptyManager.mayDriveFrom(portMsg.id, windowId, leaseStamp(portMsg))) return;
            ptyManager.write(
              portMsg.id,
              portMsg.data,
              portMsg.traceId,
              undefined,
              terminalInputWriterOf(portMsg.writer)
            );
            noteTypedInput(portMsg.id, portMsg.data);
            // PERF-120 T2 attribution mark (no-op unless DAINTREE_PERF_CAPTURE):
            // paired with terminal_interactive_echo_dispatched to expose the
            // host-internal slice of the keystroke round trip.
            markPerformance("terminal_port_input_written", {
              terminalId: portMsg.id,
              bytes: portMsg.data.length,
            });
          } else if (
            portMsg.type === "resize" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.cols === "number" &&
            typeof portMsg.rows === "number"
          ) {
            if (!ptyManager.mayDriveFrom(portMsg.id, windowId, leaseStamp(portMsg))) return;
            ptyManager.resize(portMsg.id, portMsg.cols, portMsg.rows, "renderer-message-port");
          } else if (
            portMsg.type === "ack" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.bytes === "number"
          ) {
            perWindowQueueManager.removeBytes(portMsg.id, portMsg.bytes);
            perWindowQueueManager.tryResume(portMsg.id);
            // What the view did with the grants in the batches it acks: kept
            // the queries it answered, gave back the rest (#18367).
            const settled = readStreamRanges(portMsg.settled);
            if (settlesInAcks && settled) {
              ptyManager.settleReplies(
                portMsg.id,
                replyOwner,
                settled,
                readStreamRanges(portMsg.returned) ?? []
              );
            }
          } else if (portMsg.type === "worker-ingest-engage" && typeof portMsg.id === "string") {
            const workerConn = terminalWorkerConnections.get(windowId)?.get(portMsg.id);
            if (workerConn) {
              workerConn.engaged = true;
              // The engaged marker must land FIFO behind the final
              // window-routed chunk — flush what the window batcher still
              // holds for this terminal before posting it.
              perWindowBatcher.flushTerminal(portMsg.id);
              receivedPort.postMessage({ type: "worker-ingest-engaged", id: portMsg.id });
            } else {
              // No dedicated port connected — never engage. The renderer's
              // engage timeout falls the terminal back to the main-thread path.
              console.warn(
                `[PtyHost] worker-ingest-engage without a dedicated port for terminal ${portMsg.id} (window ${windowId})`
              );
            }
          } else if (
            portMsg.type === "serialize-fence" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.requestId === "number"
          ) {
            // A remote endpoint's reset needs a snapshot and a stream position
            // that agree exactly. Flush what the batcher holds and post the
            // fence FIFO behind it, then start the serialize in the same turn:
            // the mirror is fed in the same step output reaches the batcher,
            // so every byte before the fence is in the snapshot and every
            // byte after it is not.
            const { id, requestId } = portMsg;
            // Only a remote endpoint's synthetic connection (a negative id) ever
            // resets, and only for terminals of the project it is scoped to. A
            // local renderer port has no business asking for another window's
            // snapshot; the bridge times out an unanswered fence on its own.
            const connectionProject = windowId < 0 ? windowProjectMap.get(windowId) : undefined;
            if (!connectionProject || ptyManager.getTerminal(id)?.projectId !== connectionProject) {
              console.warn(
                `[PtyHost] Ignoring serialize-fence for terminal ${id} on connection ${windowId}`
              );
              return;
            }
            perWindowBatcher.flushTerminal(id);
            receivedPort.postMessage({ type: "serialize-fence", id, requestId });
            const answer = (state: unknown) => {
              try {
                receivedPort.postMessage({ type: "serialized-state", id, requestId, state });
              } catch {
                // Port closed meanwhile; the bridge abandons the fence with it.
              }
            };
            ptyManager.getSerializedStateAsync(id).then(answer, (error: unknown) => {
              console.error(`[PtyHost] Failed to serialize terminal ${id} for a fence:`, error);
              answer(null);
            });
          } else if (portMsg.type === "client-presence" && typeof portMsg.present === "boolean") {
            // Only a remote endpoint's bridge knows whether its client reads.
            const current = rendererConnections.get(windowId);
            if (windowId < 0 && current?.port === receivedPort) {
              current.clientAway = !portMsg.present;
            }
          } else if (
            portMsg.type === "worker-ingest-release" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.drainId === "number"
          ) {
            const workerConn = terminalWorkerConnections.get(windowId)?.get(portMsg.id);
            if (workerConn) {
              workerConn.engaged = false;
              // Sentinel rides the dedicated port FIFO behind the final
              // worker-routed chunk (dedicated batcher flushed first).
              workerConn.batcher.flushTerminal(portMsg.id);
              try {
                workerConn.port.postMessage({
                  type: "ingest-detached",
                  drainId: portMsg.drainId,
                });
              } catch {
                // Dedicated port closing — the worker's port-close signal
                // drives the renderer's fallback instead.
              }
            }
          } else {
            console.warn("[PtyHost] Unknown or invalid MessagePort message type:", portMsg.type);
          }
        } catch (error) {
          console.error("[PtyHost] Error handling MessagePort message:", error);
        }
      };

      receivedPort.on("message", handler);

      const closeHandler = () => {
        // Guard: only disconnect if this port is still the active one for this window
        const current = rendererConnections.get(windowId);
        if (current?.port === receivedPort) {
          disconnectWindow(windowId, "port-close");
        }
      };
      receivedPort.on("close", closeHandler);

      rendererConnections.set(windowId, {
        port: receivedPort,
        handler,
        closeHandler,
        portQueueManager: perWindowQueueManager,
        batcher: perWindowBatcher,
        holderWebContentsId,
        clientAway: windowId < 0,
        replyOwner,
      });
      console.log(`[PtyHost] MessagePort listener installed for window ${windowId}`);
    },

    // Dedicated worker-ingest port for one (window, terminal) pair (issue
    // #10960). Mirrors connect-port's queue/batcher machinery at per-terminal
    // scope; starts disengaged — routing flips only on the renderer's
    // worker-ingest-engage, once the far end is already attached to the worker.
    "connect-terminal-port": (msg, ports) => {
      const windowId: number | undefined = msg.windowId;
      const terminalId: string | undefined = msg.id;
      if (typeof windowId !== "number" || typeof terminalId !== "string") {
        console.warn("[PtyHost] connect-terminal-port missing windowId/id, ignoring");
        return;
      }
      if (!ports || ports.length === 0) {
        console.warn("[PtyHost] connect-terminal-port message received but no ports provided");
        return;
      }

      const receivedPort = ports[0] as MessagePort;
      const existing = terminalWorkerConnections.get(windowId)?.get(terminalId);
      if (existing?.port === receivedPort) {
        try {
          receivedPort.start();
        } catch {
          // ignore
        }
        return;
      }
      if (existing) {
        disconnectTerminalWorkerPort(windowId, terminalId, "port-replace");
      }

      const queueManager = createTerminalWorkerPortQueueManager(windowId, terminalId);
      const batcher = new PortBatcher({
        portQueueManager: queueManager,
        // A worker-ingested terminal is BACKGROUND-tier by definition — no
        // focused-terminal acceleration on this port.
        getFocusedTerminalId: () => null,
        postMessage: (id, data, bytes) => {
          // Structured clone, no transfer list — same MessagePortMain
          // constraint as the per-window batcher above.
          receivedPort.postMessage({ type: "data", id, data, bytes });
        },
        onError: (error: unknown, failedBatches: PortBatcherFailedBatch[]) => {
          console.warn(
            `[PtyHost] Worker-ingest port postMessage failed for terminal ${terminalId} (window ${windowId}); falling back to IPC and disconnecting:`,
            error
          );
          for (const batch of failedBatches) {
            if (batch.bytes <= 0) continue;
            // Same single-recipient recovery as the window port above: the
            // engaged worker belongs to the window's port-holding view, so it
            // is addressed by that same identity.
            sendEvent({
              type: "data",
              id: batch.id,
              data: batchDataToString(batch.data),
              portRecoveryWebContentsId: rendererConnections.get(windowId)?.holderWebContentsId,
              streamEnd: batch.streamEnd,
              // An engaged worker is granted nothing, so the host answers it (#18367).
              hostAnswers: true,
            });
          }
          disconnectTerminalWorkerPort(windowId, terminalId, "postMessage-error");
        },
      });
      receivedPort.start();

      const handler = (event: MessageEvent) => {
        const portMsg = event?.data ? event.data : event;
        if (!portMsg || typeof portMsg !== "object") return;
        try {
          // The worker only ever acks on this port (after the authority
          // parses the chunk) — writes/resizes stay on the window port.
          if (
            portMsg.type === "ack" &&
            typeof portMsg.id === "string" &&
            typeof portMsg.bytes === "number"
          ) {
            queueManager.removeBytes(portMsg.id, portMsg.bytes);
            queueManager.tryResume(portMsg.id);
          }
        } catch (error) {
          console.error("[PtyHost] Error handling worker-ingest port message:", error);
        }
      };
      receivedPort.on("message", handler);

      const closeHandler = () => {
        const current = terminalWorkerConnections.get(windowId)?.get(terminalId);
        if (current?.port === receivedPort) {
          disconnectTerminalWorkerPort(windowId, terminalId, "port-close");
        }
      };
      receivedPort.on("close", closeHandler);

      let perWindow = terminalWorkerConnections.get(windowId);
      if (!perWindow) {
        perWindow = new Map();
        terminalWorkerConnections.set(windowId, perWindow);
      }
      perWindow.set(terminalId, {
        port: receivedPort,
        handler,
        closeHandler,
        portQueueManager: queueManager,
        batcher,
        engaged: false,
      });
    },

    "disconnect-terminal-port": (msg) => {
      if (typeof msg.windowId !== "number" || typeof msg.id !== "string") return;
      disconnectTerminalWorkerPort(msg.windowId, msg.id, "explicit-disconnect");
    },

    "set-focused-terminal": (msg) => {
      // Per-window focused terminal id from the renderer. Read by this window's
      // PortQueueManager (aggregate-pause exemption + resume-first) and
      // PortBatcher (flush-first). Keyed by windowId — never global — so each
      // WebContentsView/project view keeps its own focus.
      windowFocusedTerminalMap.set(msg.windowId, msg.id);
    },

    // Authoritative replace, never a merge: Main recomputes the whole set from
    // its view registry whenever a view or a port holder changes, so a stale
    // entry here would keep the IPC fallback open for a project whose every
    // view now holds a port — a permanent double-path for its output.
    "set-fallback-eligible-projects": (msg) => {
      // Validated in full BEFORE the set is touched. Clearing first and
      // filtering as we go would let a malformed payload erase the current
      // protection and reopen the starvation — the one direction this message
      // must never fail in. An empty array is legitimate and still clears.
      replaceProjectSet(fallbackEligibleProjects, msg.projectIds, msg.type);
    },

    // Authoritative replace, like the eligible set. A malformed payload keeps
    // the current set: a stale entry only skips copies a frozen view could not
    // have read, and the pane repaints from the host mirror when it returns.
    "set-frozen-view-projects": (msg) => {
      replaceProjectSet(frozenViewProjects, msg.projectIds, msg.type);
    },

    // Authoritative replace, like the frozen set. A malformed payload keeps the
    // current set: a stale entry only skips copies for a project no window
    // shows, and its panes repaint from the host mirror when they return.
    "set-cached-view-projects": (msg) => {
      replaceProjectSet(cachedViewProjects, msg.projectIds, msg.type);
    },

    // Authoritative replace from Main's drive lease; validated before it is applied.
    "set-drive-leases": (msg) => {
      const leases: unknown = msg.leases;
      if (
        !Array.isArray(leases) ||
        leases.length !== Object.keys(leases).length ||
        !leases.every(isDriveLease)
      ) {
        console.warn("[PtyHost] set-drive-leases payload is not a list of drive leases");
        return;
      }
      ptyManager.setDriveLeases(leases);
    },

    "set-input-observed": (msg) => {
      ptyManager.setInputObserved(msg.observed === true);
    },

    "disconnect-port": (msg) => {
      disconnectWindow(msg.windowId, "explicit-disconnect");
    },

    "renderer-gone": (msg) => {
      if (typeof msg.windowId !== "number" || typeof msg.webContentsId !== "number") return;
      ctx.rendererGone(msg.windowId, msg.webContentsId);
    },

    // FUTURE_SAB: This handler is unreachable in production — the only caller
    // is the adversarial test suite. SharedArrayBuffer is unsupported in
    // Electron UtilityProcess, so PtyClient.getSharedBuffers() returns empty
    // arrays and the init-buffers message is never sent outside tests.
    "init-buffers": (msg) => {
      const visualOk =
        Array.isArray(msg.visualBuffers) &&
        msg.visualBuffers.every((b: unknown) => b instanceof SharedArrayBuffer);
      const analysisOk = msg.analysisBuffer instanceof SharedArrayBuffer;
      const signalOk = msg.visualSignalBuffer instanceof SharedArrayBuffer;

      if (visualOk) {
        ctx.visualBuffers = msg.visualBuffers.map(
          (buf: SharedArrayBuffer) => new SharedRingBuffer(buf)
        );
        ptyManager.setSabMode(true);
      } else {
        console.warn("[PtyHost] init-buffers: visualBuffers missing or invalid (IPC mode)");
      }

      if (signalOk) {
        ctx.visualSignalView = new Int32Array(msg.visualSignalBuffer);
      } else {
        console.warn("[PtyHost] init-buffers: visualSignalBuffer missing or invalid");
      }

      if (analysisOk) {
        ctx.analysisBuffer = new SharedRingBuffer(msg.analysisBuffer);
      } else {
        console.warn("[PtyHost] init-buffers: analysisBuffer is not SharedArrayBuffer");
      }

      console.log(
        `[PtyHost] Buffers initialized: visual=${
          visualOk ? `${ctx.visualBuffers.length} shards` : "IPC"
        } signal=${signalOk ? "SAB" : "disabled"} analysis=${
          analysisOk ? "SAB" : "disabled"
        } sabMode=${ptyManager.isSabMode()}`
      );
    },

    "set-active-project": (msg) => {
      showProjectInWindow(msg.windowId, msg.projectId);
      recomputeActivityTiers(msg.projectId);
      const pool = ctx.ptyPool;
      if (!msg.projectPath && pool && ctx.initialPoolWarmDeferred) {
        // The boot-time homedir warm was deferred for a project restore that
        // fell through (e.g. the saved project no longer exists) — run it now
        // at the pool's default cwd (still homedir).
        ctx.initialPoolWarmDeferred = false;
        pool.warmPool().catch((err) => {
          console.error("[PtyHost] Deferred pool warm failed:", err);
        });
      }
      if (msg.projectPath && pool) {
        ctx.initialPoolWarmDeferred = false;
        // Bound the warm set to what the pool can hold alongside the root entry
        // without LRU-evicting the entries we just warmed. The root drain/refill
        // takes poolSize slots; each panel cwd takes up to poolSize more. Cap
        // the distinct panel cwds so root + panels never exceed maxEntries —
        // otherwise warming a low-priority cwd would evict the oldest entry,
        // which is the high-priority (active-worktree) cwd warmed first (#9774).
        const maxPanelKeys = Math.max(
          0,
          Math.floor(pool.getMaxEntries() / pool.getMaxPoolSize()) - 1
        );
        const panelCwds = (msg.panelCwds ?? []).slice(0, maxPanelKeys);
        // Compute the envHash here (not in Main) so the warm key is guaranteed
        // to match the `acquireByKey` lookup at spawn time — the same
        // `computePoolEnvHash` over the same merged env produces both (#9810).
        // When `projectEnv` is null/empty, `computePoolEnvHash` collapses to
        // POOL_ENV_EMPTY_HASH and the warm path is identical to the pre-#9810
        // behaviour.
        const projectEnvHash = computePoolEnvHash(msg.projectEnv ?? undefined);
        const warmCallerEnv =
          projectEnvHash === POOL_ENV_EMPTY_HASH ? undefined : (msg.projectEnv ?? undefined);
        pool
          .drainAndRefill(msg.projectPath)
          .then(() => {
            // Warm the restored panels' own cwds AFTER the root drain/refill
            // resolves. drainAndRefill bumps the drain epoch synchronously and
            // clears stale entries; warming here (not before) guarantees these
            // entries are tagged with the current epoch and survive (#9774).
            // warmForKey is idempotent, per-key capacity-capped, and circuit-
            // broken, so stale/deleted worktree paths self-limit.
            // A project env carrying a secret-named variable makes every
            // launch that uses it pool-ineligible (`carriesPoolStrippedEnv`),
            // so shells warmed for its key would never be taken.
            if (carriesPoolStrippedEnv(msg.projectEnv ?? undefined)) return;
            for (const cwd of panelCwds) {
              pool.warmForKey(cwd, warmCallerEnv, projectEnvHash);
            }
          })
          .catch((err) => {
            console.error("[PtyHost] drainAndRefill failed:", err);
          });
      }
    },

    "project-switch": (msg) => {
      showProjectInWindow(msg.windowId, msg.projectId);
      recomputeActivityTiers(msg.projectId);
      const pool = ctx.ptyPool;
      if (!msg.projectPath && pool && ctx.initialPoolWarmDeferred) {
        // Restart replay can carry a switch context with no recorded path —
        // consume the deferral so the pool doesn't stay cold indefinitely.
        ctx.initialPoolWarmDeferred = false;
        pool.warmPool().catch((err) => {
          console.error("[PtyHost] Deferred pool warm failed:", err);
        });
      }
      if (msg.projectPath && pool) {
        ctx.initialPoolWarmDeferred = false;
        pool.drainAndRefill(msg.projectPath).catch((err) => {
          console.error("[PtyHost] drainAndRefill failed:", err);
        });
      }
    },
  };
}
