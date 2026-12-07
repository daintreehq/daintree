/**
 * Terminal event handlers - forwards events to renderer.
 */

import { CHANNELS } from "../../channels.js";
import { isHostSignInTerminalId } from "../../../../shared/config/terminalScreenPersistence.js";
import {
  broadcastToProjectRenderers,
  broadcastToLocalRenderersExcept,
  broadcastToProjectRenderersExcept,
  broadcastToRenderer,
  broadcastSlicedToProjectRenderers,
} from "../../utils.js";
import { resolveLiveWebContents } from "../../../window/webContentsRegistry.js";
import { logInfo, logWarn } from "../../../utils/logger.js";
import { events, type DaintreeEventMap } from "../../../services/events.js";
import { mcpPaneConfigService } from "../../../services/McpPaneConfigService.js";
import { forgetPluginToolsLaunch } from "../../../services/pluginAgentMcp/agentLaunchRecords.js";
import { getMcpServerServiceRef, getRunAttentionServiceRef } from "../../../window/serviceRefs.js";
import { peekDriveLeaseService } from "../../../services/DriveLeaseService.js";
import {
  acceptCapturedAgentSession,
  acceptObservedAgentSession,
  releaseSupersededCapturedSession,
} from "../../../services/pty/agentSessionCapturePersistence.js";
import type {
  SpawnResult,
  TerminalResizeResult,
  BroadcastWriteResultPayload,
  FdGrowthPayload,
  TerminalSubmitStatusPayload,
  TerminalReliabilityMetricPayload,
  TerminalResourceBatchPayload,
} from "../../../../shared/types/pty-host.js";
import type { PtyDataRouting } from "../../../services/pty/types.js";
import { CodexLiveSessionAttribution } from "../../../services/codex/CodexLiveSessionAttribution.js";
import { deliverFirstPrompt } from "../../../services/pty/firstPromptDelivery.js";
import { normalizeObservedTitle } from "../../../../shared/utils/isUselessTitle.js";
import type { TerminalFirstPrompt } from "../../../../shared/types/panel.js";
import { isCleaningUp } from "../../../lifecycle/shutdownCoordinator.js";
import {
  setSpawnConfirmationTimeoutHandler,
  settleSpawnConfirmation,
} from "./spawnConfirmation.js";
import type { HandlerDependencies } from "../../types.js";
import { spanEnd, spanStart } from "../../../utils/stallAttribution.js";

/**
 * Hands each project view the pause-duration entries and clears for its own
 * terminals, in one envelope: an older renderer reads each envelope as its
 * project's whole snapshot. Held samples repeat every tick, so a frozen view
 * may skip them; a tick that clears anything reaches frozen views too, since
 * nothing says a clear twice.
 */
function relayPauseDurationGauge(
  payload: TerminalReliabilityMetricPayload,
  projectOf: (terminalId: string) => string | null
): void {
  const { perTerminalHeld, clearedTerminalIds, ...envelope } = payload;
  const entries: Record<string, number | null> = {};
  for (const entry of perTerminalHeld ?? []) entries[entry.terminalId] = entry.heldDurationMs;
  for (const terminalId of clearedTerminalIds ?? []) entries[terminalId] = null;
  broadcastSlicedToProjectRenderers(
    CHANNELS.EVENTS_PUSH,
    entries,
    projectOf,
    (slice) => {
      const held: Array<{ terminalId: string; heldDurationMs: number }> = [];
      const cleared: string[] = [];
      for (const [terminalId, heldDurationMs] of Object.entries(slice)) {
        if (heldDurationMs === null) cleared.push(terminalId);
        else held.push({ terminalId, heldDurationMs });
      }
      return {
        name: "terminal:reliability-metric",
        payload: {
          ...envelope,
          perTerminalHeld: held,
          ...(cleared.length > 0 ? { clearedTerminalIds: cleared } : {}),
        },
      };
    },
    { includeFrozenViews: (clearedTerminalIds?.length ?? 0) > 0, ownersOnly: true }
  );
}

export function registerTerminalEventHandlers(deps: HandlerDependencies): () => void {
  const { ptyClient } = deps;
  if (!ptyClient) {
    return () => {};
  }
  const handlers: Array<() => void> = [];

  // PTY data/exit/error events. `terminal:data` stays on its dedicated channel
  // (high-frequency binary — keeping it off the event bus avoids envelope overhead
  // and JSON/base64 churn; see lessons #4899/#4862/#4639). Project-scoped: only
  // the owning project's views host a panel for the terminal, and its cached
  // views must get every byte the host sends. (A project no window shows gets
  // none of its plain terminals' output and a budget of its agents'; panes
  // that missed output repaint from the host snapshot when their view returns,
  // signalled by a `hidden-view-skip` status.)
  const relayPtyData = (
    id: string,
    data: string | Uint8Array,
    routing?: PtyDataRouting,
    streamEnd?: number
  ) => {
    // An agent CLI's sign-in (#18196) reaches only its dialog, through the
    // watch on Main's mirror: no window, here or on a Shell, is sent its codes,
    // not even once it is killed and has no project to scope it.
    if (isHostSignInTerminalId(id)) return;
    // Omitted rather than sent as a trailing `undefined` when the host had no
    // offset, so the wire shape of an unfenced chunk is unchanged.
    // The host's ownership of the chunk's queries rides after the offset it
    // is measured against (#18367).
    const offsetArg =
      streamEnd === undefined ? [] : routing?.hostAnswers ? [streamEnd, "host"] : [streamEnd];
    // Recovery for one view whose port threw mid-flush (#12557). Every other
    // destination already has these bytes, so this goes to that view alone — a
    // re-broadcast would double-deliver to the siblings that took it on their
    // own ports and to the port-less views the supplementary fallback already
    // fed. The host names the view by the identity Main gave it at connect
    // time, so a project switch completing in between cannot redirect it.
    if (routing?.portRecoveryWebContentsId !== undefined) {
      const holder = resolveLiveWebContents(routing.portRecoveryWebContentsId);
      if (!holder) return;
      try {
        holder.send(CHANNELS.TERMINAL_DATA, id, data, ...offsetArg);
      } catch {
        // Renderer disposed mid-send; the port teardown already ran.
      }
      return;
    }

    // The host only sends this list when it deliberately kept the fallback open
    // for a view its MessagePort routing cannot reach (#12557). These views
    // already have the chunk; every other view of the project — cached and
    // mid-handoff ones included — still needs it. The ids are the recipients
    // the host actually wrote to, so no re-derivation can go stale here.
    const delivered = routing?.portDeliveredWebContentsIds;
    const exclude = delivered && delivered.length > 0 ? new Set(delivered) : null;
    const projectId = ptyClient.getTerminalProjectId(id);
    if (projectId === null && ptyClient.isUnplacedTerminal(id)) {
      broadcastToLocalRenderersExcept(exclude, CHANNELS.TERMINAL_DATA, id, data, ...offsetArg);
      return;
    }
    broadcastToProjectRenderersExcept(
      projectId,
      exclude,
      CHANNELS.TERMINAL_DATA,
      id,
      data,
      ...offsetArg
    );
  };
  const handlePtyData = (
    id: string,
    data: string | Uint8Array,
    routing?: PtyDataRouting,
    streamEnd?: number
  ) => {
    const startedAt = spanStart();
    try {
      relayPtyData(id, data, routing, streamEnd);
    } finally {
      spanEnd(startedAt, "terminal", "data-relay");
    }
  };
  ptyClient.on("data", handlePtyData);
  handlers.push(() => ptyClient.off("data", handlePtyData));

  const handlePtyExit = (
    id: string,
    exitCode: number,
    _signal?: number,
    preserveSession?: boolean
  ) => {
    // The shell and project views have separate renderer restart guards. An
    // intentional restart must be suppressed here before it reaches either
    // view, even when its exit arrives before the replacement is registered.
    const forRestart = ptyClient.consumeRestartExitSuppression(id);
    // Best-effort: revoke any per-pane MCP token + delete the managed config
    // file. Idempotent — no-ops if no pane config was minted for this terminal.
    mcpPaneConfigService.revokePaneConfig(id).catch((err) => {
      console.error("[MCP] Failed to revoke pane config on exit:", err);
    });
    forgetPluginToolsLaunch(id);
    // A hand-over ends with the terminal that was handed over (#12490). The
    // orchestrator's side ends with its bearer, which the revocation above
    // covers. Unloaded means nothing was ever handed over.
    getMcpServerServiceRef()?.handleTerminalExit(id);
    if (forRestart) return;
    // After the restart check: a restart keeps the id alive, so runs parked on
    // it still wait for it rather than resurfacing as if it had closed.
    getRunAttentionServiceRef()?.handleTerminalExit(id);
    broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
      name: "terminal:exit",
      payload: preserveSession ? [id, exitCode, { preserveSession: true }] : [id, exitCode],
    });
  };
  ptyClient.on("exit", handlePtyExit);
  handlers.push(() => ptyClient.off("exit", handlePtyExit));

  const handlePtyError = (id: string, error: string) => {
    broadcastToRenderer(CHANNELS.TERMINAL_ERROR, id, error);
  };
  ptyClient.on("error", handlePtyError);
  handlers.push(() => ptyClient.off("error", handlePtyError));

  // Submit-lane status (#11875). Project-scoped for the same reason as
  // `terminal:status` below: only views of the owning project host a panel for
  // this terminal, so don't pay a clone + IPC task per unrelated view.
  const handleSubmitStatus = (payload: TerminalSubmitStatusPayload) => {
    broadcastToProjectRenderers(ptyClient.getTerminalProjectId(payload.id), CHANNELS.EVENTS_PUSH, {
      name: "terminal:submit-status",
      payload,
    });
  };
  ptyClient.on("submit-status", handleSubmitStatus);
  handlers.push(() => ptyClient.off("submit-status", handleSubmitStatus));

  // An agent's run retitled, as the host read it from the output (#18369).
  // The record already has it; the owning project's views, cached ones
  // included, label the pane from it, since none of them parses titles.
  const handleObservedTitle = (id: string, rawTitle: string) => {
    const title = normalizeObservedTitle(rawTitle);
    if (typeof id !== "string" || !id || !title) return;
    events.emit("terminal:observed-title-changed", { id, timestamp: Date.now() });
    const push = { name: "terminal:observed-title", payload: { id, title } };
    const projectId = ptyClient.getTerminalProjectId(id);
    // Unplaced, or already gone from Main: no remote view is bound to it, and
    // the unscoped fallback would show its task to every Shell.
    if (projectId === null) {
      broadcastToLocalRenderersExcept(null, CHANNELS.EVENTS_PUSH, push);
      return;
    }
    broadcastToProjectRenderers(projectId, CHANNELS.EVENTS_PUSH, push);
  };
  ptyClient.on("observed-title", handleObservedTitle);
  handlers.push(() => ptyClient.off("observed-title", handleObservedTitle));

  // The first send written to a run with no first prompt (#15521), with the
  // project of the run that took it.
  const handleFirstPrompt = (
    id: string,
    firstPrompt: TerminalFirstPrompt,
    projectId: string | undefined
  ) => {
    if (projectId) deliverFirstPrompt(projectId, id, firstPrompt);
  };
  ptyClient.on("first-prompt", handleFirstPrompt);
  handlers.push(() => ptyClient.off("first-prompt", handleFirstPrompt));

  // Spawn result events (success or failure)
  const handleSpawnResult = (id: string, result: SpawnResult) => {
    settleSpawnConfirmation(id);
    // A hand-over is of one process (#12490): a later launch under the id, or
    // the handed-over launch failing to start, ends it.
    getMcpServerServiceRef()?.handleTerminalSpawnResult(id, result);
    if (result.success) {
      // A confirmed relaunch may supersede a session a natural exit left on
      // the pane (#12433); a refused one leaves the running process's id alone.
      releaseSupersededCapturedSession(id, result.launchGeneration);
      // A restart can leave the saved layout as it was, so no save tells the
      // project's watchers; this does.
      const projectId = ptyClient.getTerminalProjectId(id);
      if (projectId) peekDriveLeaseService()?.notifyPanelsChanged(projectId);
    } else {
      // Async pty-host spawn rejection (PENDING_SPAWNS_CAPPED, bad shell path,
      // etc.) doesn't throw from ptyClient.spawn(). Revoke any minted pane
      // config so the token doesn't outlive the never-running PTY.
      mcpPaneConfigService.revokePaneConfig(id).catch((err) => {
        console.error("[MCP] Failed to revoke pane config on spawn failure:", err);
      });
      forgetPluginToolsLaunch(id);
    }
    broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
      name: "terminal:spawn-result",
      payload: [id, result],
    });
  };
  ptyClient.on("spawn-result", handleSpawnResult);
  handlers.push(() => ptyClient.off("spawn-result", handleSpawnResult));

  // No answer from the host at all (#12754). Same renderer event as a real
  // rejection so the pane gets the spawn-error banner, but deliberately not
  // routed through handleSpawnResult: the spawn may still land, so nothing
  // main-side may act on it as a final failure.
  handlers.push(
    setSpawnConfirmationTimeoutHandler((id, error) => {
      logWarn("[TerminalSpawn] pty-host has not confirmed spawn", { id, error: error.message });
      const result: SpawnResult = { success: false, id, error };
      broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
        name: "terminal:spawn-result",
        payload: [id, result],
      });
    })
  );

  // Geometry the PTY actually holds after a resize. The renderer compares it
  // against its own xterm grid to detect a split the two sides cannot otherwise
  // see (#11641). Already generation-filtered by the router. Project-scoped for
  // the same reason as `terminal:status` below — only views of the owning
  // project host panels for the terminal, and every other view drops the echo
  // in `recordPtyResizeResult` after paying for the clone.
  const handleResizeResult = (id: string, result: TerminalResizeResult) => {
    broadcastToProjectRenderers(ptyClient.getTerminalProjectId(id), CHANNELS.EVENTS_PUSH, {
      name: "terminal:resize-result",
      payload: [id, result],
    });
  };
  ptyClient.on("resize-result", handleResizeResult);
  handlers.push(() => ptyClient.off("resize-result", handleResizeResult));

  // Terminal status for flow control visibility. Per-terminal pulses are
  // inherently project-scoped — only views of the owning project host panels
  // for the terminal, so don't pay a clone + IPC task per unrelated view.
  const handleTerminalStatus = (payload: {
    id: string;
    status: string;
    bufferUtilization?: number;
    pauseDuration?: number;
    droppedBytes?: number;
    timestamp: number;
  }) => {
    broadcastToProjectRenderers(
      ptyClient.getTerminalProjectId(payload.id),
      CHANNELS.TERMINAL_STATUS,
      payload
    );
  };
  ptyClient.on("terminal-status", handleTerminalStatus);
  handlers.push(() => ptyClient.off("terminal-status", handleTerminalStatus));

  // Per-target results from a fleet broadcast write. Drives the failure chip
  // and auto-disarm of dead-pipe targets in the renderer. A fleet is armed
  // from one project view, so only that project's views can act on a result.
  // Entries Main can no longer attribute (killed mid-write) go to every view
  // on their own, so no foreign view records a live target's failure that its
  // later, project-scoped recovery would never reach.
  const handleBroadcastWriteResult = (payload: BroadcastWriteResultPayload) => {
    const byProject = new Map<string | null, BroadcastWriteResultPayload["results"]>();
    for (const result of payload.results) {
      const projectId = ptyClient.getTerminalProjectId(result.id);
      const group = byProject.get(projectId);
      if (group) group.push(result);
      else byProject.set(projectId, [result]);
    }
    // A null project falls back to every view inside broadcastToProjectRenderers.
    for (const [projectId, results] of byProject) {
      broadcastToProjectRenderers(projectId, CHANNELS.TERMINAL_BROADCAST_WRITE_RESULT, { results });
    }
  };
  ptyClient.on("broadcast-write-result", handleBroadcastWriteResult);
  handlers.push(() => ptyClient.off("broadcast-write-result", handleBroadcastWriteResult));

  // Agent lifecycle events (agent:state-changed, agent:all-clear, agent:detected,
  // agent:exited, agent:fallback-triggered) are relayed by `registerEventsHandlers`
  // via the multiplexed events:push channel. Emitters continue to publish on
  // `TypedEventBus` (`events.emit(...)`); do not duplicate relays here.

  // Artifact events
  const unsubArtifactDetected = events.on("artifact:detected", (payload: unknown) => {
    broadcastToRenderer(CHANNELS.ARTIFACT_DETECTED, payload);
  });
  handlers.push(unsubArtifactDetected);

  // Resource metrics (batched from pty-host). Each pty-host shard sends its own
  // batch, covering only its terminals; each project view gets only its own
  // terminals, and nothing when the batch has none. Cached views still get
  // their slice: their memory-leak detector watches their terminals in the
  // background.
  const handleResourceMetrics = (metrics: TerminalResourceBatchPayload, timestamp: number) => {
    broadcastSlicedToProjectRenderers(
      CHANNELS.TERMINAL_RESOURCE_METRICS,
      metrics,
      (id) => ptyClient.getTerminalProjectId(id),
      (slice) => ({ metrics: slice, timestamp })
    );
  };
  ptyClient.on("resource-metrics", handleResourceMetrics);
  handlers.push(() => ptyClient.off("resource-metrics", handleResourceMetrics));

  // FD growth — the pty-host already emits once per episode transition, so
  // this writes exactly one record each. It is logged here, not relayed: every
  // project view is its own renderer, and a renderer-side log line repeated
  // once per open view (#12520).
  const handleFdGrowth = (payload: FdGrowthPayload) => {
    const message = formatFdGrowth(payload);
    if (payload.state === "elevated") {
      logWarn(message, { ...payload });
    } else {
      logInfo(message, { ...payload });
    }
  };
  ptyClient.on("fd-growth", handleFdGrowth);
  handlers.push(() => ptyClient.off("fd-growth", handleFdGrowth));

  // Backpressure/suspend transitions. The only consumer is the owning pane's
  // stall watchdog, so it goes to that project's views like terminal:status.
  // A pause-duration gauge is one shard's batch under the synthetic
  // "resource-governor" id, so each of its entries goes to its own terminal's
  // project instead (#17575).
  const unsubReliabilityMetric = events.on(
    "terminal:reliability-metric",
    (payload: TerminalReliabilityMetricPayload) => {
      if (payload.metricType === "pause-duration-gauge") {
        relayPauseDurationGauge(payload, (id) => ptyClient.getTerminalProjectId(id));
        return;
      }
      broadcastToProjectRenderers(
        ptyClient.getTerminalProjectId(payload.terminalId),
        CHANNELS.EVENTS_PUSH,
        { name: "terminal:reliability-metric", payload }
      );
    }
  );
  handlers.push(unsubReliabilityMetric);

  // Terminal activity — per-terminal headline updates, project-scoped like
  // the status pulses above.
  const unsubTerminalActivity = events.on(
    "terminal:activity",
    (payload: DaintreeEventMap["terminal:activity"]) => {
      broadcastToProjectRenderers(
        ptyClient.getTerminalProjectId(payload.terminalId),
        CHANNELS.TERMINAL_ACTIVITY,
        payload
      );
    }
  );
  handlers.push(unsubTerminalActivity);

  // Terminal trash/restore
  const unsubTerminalTrashed = events.on(
    "terminal:trashed",
    (payload: { id: string; expiresAt: number }) => {
      broadcastToRenderer(CHANNELS.TERMINAL_TRASHED, payload);
    }
  );
  handlers.push(unsubTerminalTrashed);

  const unsubTerminalRestored = events.on("terminal:restored", (payload: { id: string }) => {
    broadcastToRenderer(CHANNELS.TERMINAL_RESTORED, payload);
  });
  handlers.push(unsubTerminalRestored);

  // Resume records captured by the pty-host (trash expiry, natural agent
  // exit, `/quit` demotion). Main is the single writer of both the journal and
  // the saved pane — the pty-host writing either itself would race main's own
  // close-path writes (two processes, two write queues, one file). Accepted
  // synchronously so a quit can drain what is already in flight (#12433).
  const unsubSessionCaptured = events.on(
    "agent-session:captured",
    (payload: DaintreeEventMap["agent-session:captured"]) => {
      acceptCapturedAgentSession(payload);
    }
  );
  handlers.push(unsubSessionCaptured);

  // The conversation a run's own argv resumes (#15994): a run the user started
  // by hand, which neither capture names if it ends mid-turn.
  const unsubSessionObserved = events.on(
    "agent-session:observed",
    (payload: DaintreeEventMap["agent-session:observed"]) => {
      void acceptObservedAgentSession(payload);
    }
  );
  handlers.push(unsubSessionObserved);

  // The same saved-pane id, learned while a Codex run is still going rather
  // than as it ends (#15268), so a quit or crash that skips both captures above
  // doesn't lose it.
  const liveCodexAttribution = new CodexLiveSessionAttribution({
    ptyClient,
    isQuitting: isCleaningUp,
  });
  handlers.push(() => liveCodexAttribution.dispose());

  return () => handlers.forEach((cleanup) => cleanup());
}

function formatFdGrowth(payload: FdGrowthPayload): string {
  const owners =
    `${payload.terminals} terminals, ${payload.pooledPtys} pooled PTYs, ` +
    `${payload.pluginPtys} plugin PTYs, ${payload.analysisWorkers} analysis workers`;
  // The configured cadence, not a measured spacing: the monitor guarantees the
  // samples were consecutive, not that they were evenly spread — the level can
  // change mid-streak, and pressure overrides it outright.
  const span =
    `for ${payload.sustainedSamples} samples at the current ` +
    `${Math.round(payload.sampleIntervalMs / 1000)}s sample interval`;
  const counts =
    `${payload.fdCount} open descriptors, ${payload.expectedFds} expected for ${owners}; ` +
    `growth ${payload.growth} over the post-restore baseline of ${payload.baselineFds}`;

  if (payload.state === "recovered") {
    // An episode outlives a clock stepped backwards, which would otherwise
    // date its recovery before it started.
    const elapsedMs = payload.timestamp - payload.episodeStartedAt;
    const since = elapsedMs >= 0 ? `, ${Math.round(elapsedMs / 60000)} min after it rose` : "";
    return (
      `[TerminalDiagnostics] pty-host ${payload.hostPid} FD count back near baseline: ` +
      `${counts} ${span}${since}.`
    );
  }

  const types = payload.descriptorTypes
    ? Object.entries(payload.descriptorTypes)
        .filter(([, count]) => count > 0)
        .map(([type, count]) => `${type} ${count}`)
        .join(", ")
    : "";
  return (
    `[TerminalDiagnostics] pty-host ${payload.hostPid} FD count elevated: ` +
    `${counts} ${span}.` +
    (types ? ` Descriptor types: ${types}.` : "")
  );
}
