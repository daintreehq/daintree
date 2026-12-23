import { forgetFreshAttempt } from "@/store/slices/panelRegistry/freshAttempts";
import type { TerminalStatusPayload } from "@shared/types";
import {
  HIDDEN_VIEW_SKIP_REASON,
  type TerminalReliabilityMetricPayload,
} from "@shared/types/pty-host";
import { isPtyPanel } from "@shared/types/panel";
import { presetLaunchContent } from "@shared/utils/agentPresetLaunchConsent";
import { fallbackHopApproved } from "@/services/plugin/pluginPresetLaunchApprovals";
import { terminalRegistryController } from "@/controllers";
import { peek as peekTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { useResourceMonitoringStore } from "@/store/resourceMonitoringStore";
import { isAgentTerminal } from "@/utils/terminalType";
import { logInfo, logError } from "@/utils/logger";
import { isTerminalRestarting } from "@/store/restartExitSuppression";
import { usePanelStore, type PanelGridState } from "@/store/panelStore";
import { saveNormalized } from "@/store/slices/panelRegistry/persistence";
import {
  deferPersistToBatchEnd,
  isHydrationBatchActive,
} from "@/store/slices/panelRegistry/hydrationBatch";
import { useUIStore } from "@/store/uiStore";
import { takeSettledRestoreFocus } from "@/services/terminal/settledRestores";

/**
 * Panes this view brought back for Canopy before the host said so: the host's
 * restored event for each is an echo of that, not news of another restore.
 */
const canopyRestores = new Set<string>();

/** An overlay (Canopy, a dialog, a palette) holds the keyboard in this view. */
function overlayHoldsKeyboard(): boolean {
  return useUIStore.getState().overlayStack.length > 0;
}

function persistExit(): void {
  if (isHydrationBatchActive()) {
    deferPersistToBatchEnd();
    return;
  }
  const { panelsById, panelIds } = usePanelStore.getState();
  saveNormalized(panelsById, panelIds);
}
import {
  enqueueFlowStatusUpdate,
  enqueueHeldDurationUpdate,
  clearHeldDuration,
  cancelTerminalFlowState,
} from "@/store/panelStatusBuffer";
import { DisposableStore, toDisposable } from "@/utils/disposable";
import { getMergedPresets } from "@/config/agents";
import { supportsConversationKeepingSwitch } from "@shared/types/agentSettings";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { notify } from "@/lib/notify";
import { actionService } from "@/services/ActionService";
import type { AgentFallbackReason } from "@shared/types/ipc/agent";

/**
 * Per-terminal reentrancy guard for fallback activations. A single slow exit
 * can produce duplicate `agent:fallback-triggered` events if respawn races
 * with cleanup — we ignore re-entries for the same terminalId until the
 * activation resolves.
 */
const fallbackInFlight = new Set<string>();

export async function handleFallbackTriggered(data: {
  terminalId: string;
  agentId: string;
  fromPresetId: string;
  originalPresetId?: string;
  reason: AgentFallbackReason;
}): Promise<void> {
  const { terminalId, agentId, fromPresetId, reason } = data;
  if (fallbackInFlight.has(terminalId)) return;

  const _panelRaw = usePanelStore.getState().panelsById[terminalId];
  if (!_panelRaw || !isPtyPanel(_panelRaw)) return;
  const panel = _panelRaw;
  if (panel.isRestarting) return;
  // Held for recovery (#12434): nothing is running there to fall over from.
  if (panel.restoreRecovery) return;

  // Drop stale duplicate events: if the panel has already advanced past the
  // preset this event refers to, the exit was from a now-replaced process
  // and advancing the chain again would skip a preset.
  if (panel.agentPresetId !== fromPresetId) return;

  fallbackInFlight.add(terminalId);

  const originalPresetId = panel.originalPresetId ?? data.originalPresetId ?? fromPresetId;

  // Resolve the original preset's fallbacks[] chain from the agent settings store
  // (renderer-local mirror of user settings; no IPC needed here).
  const agentSettings = useAgentSettingsStore.getState().settings;
  const entry = agentSettings?.agents?.[agentId] ?? {};
  const ccrPresets = useCcrPresetsStore.getState().ccrPresetsByAgent[agentId];
  const projectPresets = useProjectPresetsStore.getState().presetsByAgent[agentId];
  const mergedPresets = getMergedPresets(agentId, entry.customPresets, ccrPresets, projectPresets);
  const originalPreset = mergedPresets.find((p) => p.id === originalPresetId);

  const chain = originalPreset?.fallbacks ?? [];
  const currentIndex = panel.fallbackChainIndex ?? 0;
  const nextPresetId = chain[currentIndex];
  // A rate limit is the user's to see unless they opted in on their own preset
  // (#14370): a hop ends a live conversation, which a team-shared project file
  // can't agree to for them. Nothing is said otherwise, or once the chain runs
  // out, because the pane's rate-limit chip already shows the limit.
  let keepConversation = false;
  if (reason === "rate-limit") {
    // Resolved like any other preset (sanitized, first id wins), from the
    // user's own presets alone.
    const ownOriginal = getMergedPresets(agentId, entry.customPresets, [], []).find(
      (p) => p.id === originalPresetId
    );
    const optedIn = ownOriginal?.fallbackOnRateLimit === true;
    if (!optedIn || !nextPresetId) {
      fallbackInFlight.delete(terminalId);
      return;
    }
    // The same consent boundary for keeping the conversation (#16045).
    keepConversation =
      ownOriginal?.keepConversationOnRateLimit === true &&
      supportsConversationKeepingSwitch(agentId);
  }

  const fromPreset = mergedPresets.find((p) => p.id === fromPresetId);
  const fromName = fromPreset?.name ?? fromPresetId;

  // Pair the fallback error/success notifications so a later "switched to
  // fallback preset" success archives the prior error from the inbox instead
  // of leaving a stale "unavailable" row behind.
  const fallbackSupersedeKey = `terminal.${terminalId}.fallback`;
  const fallbackAddress = {
    panelId: terminalId,
    ...(panel.worktreeId ? { worktreeId: panel.worktreeId } : {}),
  };

  if (!nextPresetId) {
    // Chain exhausted: surface a single error notification. No respawn.
    const isExhausted = chain.length > 0;
    notify({
      type: "error",
      priority: "high",
      title: isExhausted ? "Fallback chain exhausted" : `${fromName} unavailable`,
      message: isExhausted
        ? `All fallback presets were tried. Configure fallback presets or restart the terminal manually.`
        : reason === "auth"
          ? `${fromName} couldn't sign in. Configure fallbacks in Settings to auto-recover.`
          : `${fromName} provider is unreachable. Configure fallbacks in Settings to auto-recover.`,
      duration: 12000,
      supersedeKey: fallbackSupersedeKey,
      context: { ...fallbackAddress },
      action: {
        label: "Open agent settings",
        actionId: "app.settings.openTab",
        actionArgs: { tab: "agents" },
        onClick: () => {
          void actionService.dispatch(
            "app.settings.openTab",
            { tab: "agents" },
            { source: "user" }
          );
        },
      },
    });
    fallbackInFlight.delete(terminalId);
    return;
  }

  const nextPreset = mergedPresets.find((p) => p.id === nextPresetId);
  if (!nextPreset) {
    notify({
      type: "error",
      priority: "high",
      title: "Fallback preset missing",
      message: `Preset "${nextPresetId}" is no longer configured. Check fallback settings or restart the terminal.`,
      duration: 12000,
      supersedeKey: fallbackSupersedeKey,
      context: { ...fallbackAddress },
      action: {
        label: "Open agent settings",
        actionId: "app.settings.openTab",
        actionArgs: { tab: "agents" },
        onClick: () => {
          void actionService.dispatch(
            "app.settings.openTab",
            { tab: "agents" },
            { source: "user" }
          );
        },
      },
    });
    fallbackInFlight.delete(terminalId);
    return;
  }

  // A pane a plugin launched on an approved preset hops only to a fallback the
  // person approved with it, as it was then (#16324).
  if (!fallbackHopApproved(terminalId, nextPresetId, presetLaunchContent(nextPreset))) {
    notify({
      type: "error",
      priority: "high",
      title: "Fallback preset changed",
      message: `"${nextPreset.name}" changed after the plugin's launch on ${fromName} was approved, so the terminal didn't switch to it. Restart the terminal to continue.`,
      duration: 12000,
      supersedeKey: fallbackSupersedeKey,
      context: { ...fallbackAddress },
      action: {
        label: "Open agent settings",
        actionId: "app.settings.openTab",
        actionArgs: { tab: "agents" },
        onClick: () => {
          void actionService.dispatch(
            "app.settings.openTab",
            { tab: "agents" },
            { source: "user" }
          );
        },
      },
    });
    fallbackInFlight.delete(terminalId);
    return;
  }

  try {
    logInfo("[TerminalStore] Activating fallback preset", {
      terminalId,
      agentId,
      fromPresetId,
      toPresetId: nextPresetId,
      reason,
    });

    const activate = usePanelStore.getState().activateFallbackPreset;
    const result = keepConversation
      ? await activate(terminalId, nextPresetId, originalPresetId, { keepConversation: true })
      : await activate(terminalId, nextPresetId, originalPresetId);

    if (result.success) {
      notify({
        type: "info",
        // "high" so the user sees the toast — direct addNotification with
        // priority:"low" used to show one; notify() routes "low" to inbox-only.
        priority: "high",
        title: "Switched to fallback preset",
        message:
          reason === "auth"
            ? `${fromName} authentication failed — now running "${nextPreset.name}".`
            : reason === "rate-limit"
              ? result.resumedSessionId
                ? `${fromName} hit its usage limit — now reopening this conversation on "${nextPreset.name}".`
                : `${fromName} hit its usage limit — now running "${nextPreset.name}" in a new conversation.`
              : `${fromName} unreachable — now running "${nextPreset.name}".`,
        supersedeKey: fallbackSupersedeKey,
        context: { ...fallbackAddress },
      });
    } else {
      // A spawn failure lands on the panel as `restartError`, which the pane
      // shows inline; a precondition refusal leaves nothing on screen.
      const after = usePanelStore.getState().panelsById[terminalId];
      const shownInline = Boolean(after && isPtyPanel(after) && after.restartError);
      notify({
        type: "error",
        priority: "high",
        title: "Fallback activation failed",
        message: `Could not switch to "${nextPreset.name}": ${result.error ?? "unknown error"}`,
        duration: 12000,
        supersedeKey: fallbackSupersedeKey,
        context: { eventKind: "agent", ...fallbackAddress },
        suppressWhenOriginVisible: shownInline,
        action: {
          label: "Send diagnostics",
          actionId: "diagnostics.openReview",
          actionArgs: { scope: { source: "terminal.fallbackActivationFailed" } },
          onClick: () => {
            void actionService.dispatch(
              "diagnostics.openReview",
              { scope: { source: "terminal.fallbackActivationFailed" } },
              { source: "user" }
            );
          },
        },
      });
    }
  } finally {
    fallbackInFlight.delete(terminalId);
  }
}

export function setupLifecycleListeners(): DisposableStore {
  const d = new DisposableStore();

  d.add(toDisposable(() => fallbackInFlight.clear()));

  d.add(
    toDisposable(
      terminalRegistryController.onFallbackTriggered((data) => {
        void handleFallbackTriggered(data).catch((err) => {
          logError("[TerminalStore] Unhandled error in fallback listener", err, {
            terminalId: data.terminalId,
          });
          fallbackInFlight.delete(data.terminalId);
        });
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onTrashed((data: { id: string; expiresAt: number }) => {
        const { id, expiresAt } = data;
        const state = usePanelStore.getState();
        const terminal = state.panelsById[id];
        const originalLocation: "dock" | "grid" = terminal?.location === "dock" ? "dock" : "grid";
        state.markAsTrashed(id, expiresAt, originalLocation);

        const updates: Partial<PanelGridState> = {};
        if (state.focusedId === id) {
          const activeWt = useWorktreeSelectionStore.getState().activeWorktreeId ?? undefined;
          const gridTerminals = state.panelIds
            .map((tid) => state.panelsById[tid])
            .filter(
              (t) =>
                t &&
                t.id !== id &&
                t.location === "grid" &&
                (t.worktreeId ?? undefined) === activeWt
            );
          updates.focusedId = gridTerminals[0]?.id ?? null;
          updates.previousFocusedId = null;
        } else if (state.previousFocusedId === id) {
          updates.previousFocusedId = null;
        }
        if (state.maximizedId === id) {
          // Backend-driven trash (e.g. PTY-host TTL) arrives here, not via
          // the `trashPanel`/`trashPanelGroup` wrappers, so this listener
          // owns the trio-clear on its own. Drop target and snapshot too —
          // a dangling `maximizeTarget` would mislabel the next
          // `TerminalContextMenu` render and stall the post-restore
          // `toggleMaximize` (#9935).
          updates.maximizedId = null;
          updates.maximizeTarget = null;
          updates.preMaximizeLayout = null;
        }
        if (state.activeDockTerminalId === id) {
          updates.activeDockTerminalId = null;
        }
        if (Object.keys(updates).length > 0) {
          usePanelStore.setState(updates);
        }
      })
    )
  );

  // Canopy trashed a terminal this view holds. The host's own trashed event is
  // dropped for a pane that isn't in the trash already (see `markAsTrashed`),
  // so the pane takes the path closing it in place would — minus the host
  // trash, which main has done: sent again, it would re-trash a terminal an
  // Undo elsewhere restored in between.
  const onCanopyTrash = window.electron?.canopy?.onTrashRequested;
  // The focus a Canopy trash put off until the panel closes: one at a time.
  let deferredFocus: (() => void) | null = null;
  d.add(toDisposable(() => deferredFocus?.()));
  if (onCanopyTrash) {
    d.add(
      toDisposable(
        onCanopyTrash(({ runId }) => {
          const state = usePanelStore.getState();
          const panel = state.panelsById[runId];
          if (!panel || panel.location === "trash") return;
          const heldFocus = state.focusedId === runId && overlayHoldsKeyboard();
          state.trashPanel(runId, { hostTrashed: true });
          // Canopy is in front of the grid: the pane picked to take the trashed
          // one's focus must not take the keyboard from behind it. It takes it
          // once the panel — and anything else holding the keyboard — closes.
          const fallback = usePanelStore.getState().focusedId;
          if (!heldFocus || fallback === null) return;
          usePanelStore.setState({ focusedId: null });
          deferredFocus?.();
          const stop = useUIStore.subscribe((ui) => {
            if (ui.overlayStack.length > 0) return;
            stop();
            deferredFocus = null;
            const now = usePanelStore.getState();
            if (now.focusedId !== null) return;
            // The pane picked may itself have been trashed meanwhile.
            const live = (id: string) => {
              const panel = now.panelsById[id];
              return panel !== undefined && panel.location === "grid";
            };
            const target = live(fallback) ? fallback : now.panelIds.find(live);
            if (target !== undefined) usePanelStore.setState({ focusedId: target });
          });
          deferredFocus = stop;
        })
      )
    );
  }

  // Canopy took back its trash of a terminal this view holds: main has
  // restored it on the host, so the pane comes back from the trash without a
  // second host restore, which could undo a trash another window made since.
  const onCanopyRestore = window.electron?.canopy?.onRestoreRequested;
  if (onCanopyRestore) {
    d.add(
      toDisposable(
        onCanopyRestore(({ runId }) => {
          const panel = usePanelStore.getState().panelsById[runId];
          if (!panel || panel.location !== "trash") return;
          canopyRestores.add(runId);
          usePanelStore.getState().restoreTerminal(runId, undefined, {
            hostRestored: true,
            // Canopy is in front of the grid here: the pane must not take the
            // keyboard from behind it.
            keepFocus: overlayHoldsKeyboard(),
          });
        })
      )
    );
  }

  // Canopy removed a trashed terminal this view holds for good: the pane goes
  // as the dock trash's own Remove takes it, the process ended by that kill so
  // its session is kept for resuming as any close keeps it.
  const onCanopyRemove = window.electron?.canopy?.onRemoveRequested;
  if (onCanopyRemove) {
    d.add(
      toDisposable(
        onCanopyRemove(({ runId }) => {
          const panel = usePanelStore.getState().panelsById[runId];
          if (!panel || panel.location !== "trash") return;
          usePanelStore.getState().removePanel(runId);
        })
      )
    );
  }

  // Canopy renamed a terminal this view holds: the pane takes it as the user's
  // own rename here would, user-locked — or, for an empty title, back to the
  // default this view works out for it.
  const onCanopyRename = window.electron?.canopy?.onRenameRequested;
  if (onCanopyRename) {
    d.add(
      toDisposable(
        onCanopyRename(({ runId, title }) => {
          if (!usePanelStore.getState().panelsById[runId]) return;
          usePanelStore.getState().updateTitle(runId, title, "user");
        })
      )
    );
  }

  d.add(
    toDisposable(
      terminalRegistryController.onRestored((data: { id: string }) => {
        const { id } = data;
        // The host's word on a restore Canopy already applied here: if the
        // pane has been trashed again since, that newer trash stands.
        if (
          canopyRestores.delete(id) &&
          usePanelStore.getState().panelsById[id]?.location === "trash"
        ) {
          return;
        }
        usePanelStore.getState().markAsRestored(id);
        const {
          focusedId: previousFocusedId,
          activeDockTerminalId,
          panelsById,
        } = usePanelStore.getState();
        // Only clear the open dock popover when the restored terminal IS the
        // one displayed in it AND it did not land back in the dock. A terminal
        // restored INTO the dock must keep the popover open so focus and the
        // visible panel agree (#9938); a restore that lands elsewhere must not
        // silently dismiss an unrelated dock session the user is typing into
        // (#8368).
        const clearsActiveDock = activeDockTerminalId === id && panelsById[id]?.location !== "dock";
        // An undone close already put focus where it belongs (#17107).
        const focusSettled = takeSettledRestoreFocus(id);
        // A restore made from inside an overlay (Canopy's Undo) leaves focus
        // where it is: focusing the pane would send the keys behind the overlay.
        if (focusSettled || overlayHoldsKeyboard()) {
          if (clearsActiveDock) usePanelStore.setState({ activeDockTerminalId: null });
          return;
        }
        usePanelStore.setState({
          focusedId: id,
          ...(clearsActiveDock && { activeDockTerminalId: null }),
          ...(previousFocusedId !== id && { previousFocusedId }),
        });
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onExit((id, exitCode, context) => {
        // Check synchronous restart guard FIRST - this handles the race condition where
        // the store's isRestarting flag hasn't propagated yet during bulk restarts
        if (isTerminalRestarting(id)) {
          return;
        }

        const state = usePanelStore.getState();
        const _terminalRaw = state.panelsById[id];

        if (!_terminalRaw || !isPtyPanel(_terminalRaw)) return;
        const terminal = _terminalRaw;

        // Also check store flag for safety (handles edge cases)
        if (terminal.isRestarting) {
          return;
        }

        // Clean up resource metrics for exited terminal
        useResourceMonitoringStore.getState().removePanel(id);

        // Drop any buffered flow-status/held-duration patches for this terminal
        // before committing the clear below, so a pending RAF flush can't
        // resurrect a stale "paused" pill on the just-exited panel (#9899).
        cancelTerminalFlowState(id);

        const sessionPreservingExit = context?.preserveSession === true;

        // Store exit code and clear the flow state on the terminal before
        // applying exit behavior. Flow status must not outlive the PTY process
        // that owned the pause — clear it atomically with the exit-code write so
        // the paused pill and derived runtime status reset on exit (#9899).
        usePanelStore.setState((s) => {
          const existing = s.panelsById[id];
          if (!existing) return s;
          return {
            panelsById: {
              ...s.panelsById,
              [id]: {
                ...existing,
                exitCode,
                sessionPreservingExit: sessionPreservingExit || undefined,
                flowStatus: undefined,
                flowStatusTimestamp: undefined,
                heldDurationMs: undefined,
                // The run that showed the footer ended with its process, even
                // one whose host died before it could say so (#17905).
                updateInstalled: undefined,
              },
            },
          };
        });

        state.setRuntimeStatus(id, "exited");

        // A kept pane shows this exit from now on, so the layout records it
        // (#15941): a reload brings the exit back rather than a new process.
        // A trashed or removed pane saves itself on the way out.
        if (!sessionPreservingExit) persistExit();

        // If already trashed, this is TTL expiry cleanup - permanently remove
        if (terminal.location === "trash") {
          state.removePanel(id);
          return;
        }

        // Remove-on-exit panels (e.g. the help-panel assistant) are bound to a
        // transient UI surface — on any exit, remove rather than preserve
        // so they don't linger in the dock as "exited" agents.
        if (terminal.removeOnExit === true) {
          state.removePanel(id);
          return;
        }

        // Sleep, hibernation, idle close and quit end the project's processes
        // and restore its layout on reopen. A signal-killed shell reports code
        // 0, so without this it would be trashed like one the user typed `exit`
        // in, and drop out of the layout that is saved mid-teardown (#13841).
        if (sessionPreservingExit) {
          return;
        }

        // Non-zero exit codes always preserve terminal for debugging, regardless of exitBehavior
        // This ensures failures are visible for review
        if (exitCode !== 0) {
          return;
        }

        // Respect explicit exitBehavior if set (only honored on successful exit)
        if (terminal.exitBehavior === "remove") {
          state.removePanel(id);
          return;
        }

        if (terminal.exitBehavior === "trash") {
          state.trashPanel(id);
          return;
        }

        if (terminal.exitBehavior === "keep" || terminal.exitBehavior === "restart") {
          // "keep": preserve terminal for review
          // "restart": preserve terminal; TerminalPane triggers the restart via its exit effect
          // Note: non-zero exits are already preserved above, so this only matters for exit code 0
          return;
        }

        // exitBehavior undefined - use default behavior based on terminal type
        // Preserve successfully completed agent terminals to enable reboot and output review.
        // Also preserve plain terminals that ran an agent mid-session (runtime detection);
        // everDetectedAgent is sticky in the PTY host so it survives past the inner agent exit.
        if (isAgentTerminal(terminal) || terminal.everDetectedAgent === true) {
          return;
        }

        // Auto-trash non-agent terminals on exit (preserves history for review, consistent with manual close)
        state.trashPanel(id);
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onStatus((data: TerminalStatusPayload) => {
        const { id, status, timestamp, droppedBytes } = data;
        // data-loss is a transient pulse, not a durable flow state. Inject a
        // visible discontinuity marker into the xterm buffer and return —
        // never persist via updateFlowStatus or the runtime status would
        // freeze on "data-loss" forever.
        if (status === "data-loss") {
          // Output skipped while no window showed this project is still in
          // the host mirror: the pane repaints from it, with no marker.
          if (data.reason === HIDDEN_VIEW_SKIP_REASON) {
            peekTerminalService()?.noteHiddenOutputSkipped(id);
            return;
          }
          peekTerminalService()?.injectDataLossMarker(id, droppedBytes ?? 0);
          return;
        }
        // FUTURE_SAB: `suspended` and `paused-user` are excluded from
        // `PersistableFlowStatus` (see #9900 / `shared/types/panel.ts`).
        // `suspended` is only emitted by the disabled SAB transport path
        // (`BackpressureManager.suspendVisualStream`,
        // `electron/pty-host/backpressure.ts:277`); `paused-user` has no
        // producer. Drop both at the listener boundary so the buffer
        // (typed `PersistableFlowStatus`) is never asked to persist a
        // skeleton value. When the SAB transport is revived, remove this
        // guard, restore the suspended wake branch below, and re-widen
        // the formatter/component prop types — see the // FUTURE_SAB:
        // markers in `useAccessibilityAnnouncements.ts` and
        // `TerminalStatusSlot.tsx`.
        if (status === "suspended" || status === "paused-user") {
          return;
        }
        enqueueFlowStatusUpdate(id, status, timestamp);
        // FUTURE_SAB: the suspended wake branch was removed in #9900.
        // The producer (`suspendVisualStream`) is unreachable in production,
        // so waking on its emission would only ever fire in adversarial
        // tests. If the SAB transport is revived and `suspended` becomes
        // a real status again, re-add `|| status === "suspended"` here
        // and remove the early-return guard above.
        // EXPERIMENT (hibernation removal, Codex review fix — Finding 2): do NOT
        // auto-force-resume on `paused-backpressure`. `terminalClient.forceResume`
        // routes to the host `force-resume` handler →
        // `PtyPauseCoordinator.forceReleaseAll()`, which drops EVERY hold
        // (resource-governor, system-sleep) — far too broad for an automatic
        // path. A backpressure pause is released by flow control itself: as the
        // live renderer drains and acks bytes, the host's `acknowledge-data`
        // handler runs `ipcQueueManager.tryResume` / the port-queue resume, which
        // release only the backpressure-family token (`ipc-queue` /
        // `port-queue-*`) once the queue falls below its low watermark (see
        // electron/pty-host/ipcQueue.ts, portQueue.ts). Background panes now
        // stream live (Finding 1), so they keep draining and self-resume; a
        // frozen/LRU-evicted view stays paused only until it returns and drains —
        // the documented experiment scope. The user-initiated force-resume action
        // remains the deliberate all-token escape hatch. Landed in `eb9cd64a7`
        // (#10807).
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onReliabilityMetric(
        (payload: TerminalReliabilityMetricPayload) => {
          // `pause-end` and `suspend` are the canonical resume signals —
          // clear the held-duration gauge for the terminal so a stale
          // value doesn't outlive the actual pause. `pause-duration-gauge`
          // drives the held-duration tooltip body and names the terminals
          // that left it. Other metric types (queue-depth-gauge,
          // data-loss-count, ipc-cap-drop, pending-bytes-gauge,
          // throughput-rate) are host-side telemetry sinks — observable
          // via the host log stream and ignored here. In particular,
          // `ipc-cap-drop` (a chunk dropped at the IPC queue's hard cap)
          // must NOT clear the gauge: the terminal is still paused when
          // the drop fires (#9902).
          //
          // FUTURE_SAB: the `suspend` arm is the symmetric companion of the
          // `suspended` `flowStatus` dropped in the onStatus boundary above.
          // `suspendVisualStream` emits BOTH the `suspended` status and the
          // `suspend` reliability metric (see `electron/pty-host/backpressure.ts:309+`).
          // The flow-status half is now dropped at the listener boundary
          // (#9900) but the metric half is still routed through
          // `clearHeldDuration`. In production the SAB transport path is
          // disabled so neither half can fire; the asymmetry is a forward-
          // looking breadcrumb for the migration author. When the SAB
          // transport is revived, EITHER drop the `suspend` metric arm
          // alongside the `suspended` status, OR gate it on the same
          // source/buffer the flow-status boundary uses, so the held-
          // duration gauge and the pill stay in lockstep.
          if (payload.metricType === "pause-end" || payload.metricType === "suspend") {
            const terminal = usePanelStore.getState().panelsById[payload.terminalId];
            if (terminal && isPtyPanel(terminal)) {
              // Always enqueue the clear — the buffer's null-wins
              // semantics correctly handle the cross-frame race where a
              // non-null `pause-duration-gauge` patch was enqueued but
              // hasn't been flushed yet. Skipping the enqueue based on
              // the committed (post-flush) `heldDurationMs` would let
              // the buffered non-null value resurrect after the
              // terminal resumed. The fold's same-value skip makes a
              // redundant enqueue cheap when nothing is buffered.
              clearHeldDuration(payload.terminalId);
            }
            return;
          }
          if (payload.metricType !== "pause-duration-gauge") return;

          // Each PTY shard reports only its own paused terminals, so a terminal
          // missing from one batch may simply belong to another shard; only
          // the host that reported it names it in `clearedTerminalIds` once it
          // resumes (#17575). A clear always enqueues, as for `pause-end`.
          const panelsById = usePanelStore.getState().panelsById;
          for (const entry of payload.perTerminalHeld ?? []) {
            const terminal = panelsById[entry.terminalId];
            if (!terminal || !isPtyPanel(terminal)) continue;
            enqueueHeldDurationUpdate(entry.terminalId, entry.heldDurationMs);
          }
          for (const terminalId of payload.clearedTerminalIds ?? []) {
            const terminal = panelsById[terminalId];
            if (!terminal || !isPtyPanel(terminal)) continue;
            clearHeldDuration(terminalId);
          }
        }
      )
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onSpawnResult((id, result) => {
        if (!result.success) {
          if (result.error) {
            logError(`Spawn failed for terminal ${id}`, undefined, { error: result.error });
            usePanelStore.getState().setSpawnError(id, result.error);
          } else {
            // Spawn failed but no error details provided - set generic error
            logError(`Spawn failed for terminal ${id} with no error details`);
            usePanelStore.getState().setSpawnError(id, {
              code: "UNKNOWN",
              message: "Failed to start terminal process",
            });
          }
        } else {
          forgetFreshAttempt(id);
          // Spawn succeeded - clear any previous spawn error
          const _spawnTerminal = usePanelStore.getState().panelsById[id];
          if (_spawnTerminal && isPtyPanel(_spawnTerminal) && _spawnTerminal.spawnError) {
            usePanelStore.getState().clearSpawnError(id);
          }
        }
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onReduceScrollback(({ targetLines }) => {
        peekTerminalService()?.reduceScrollbackHidden(targetLines);
      })
    )
  );

  d.add(
    toDisposable(
      terminalRegistryController.onRestoreScrollback(({ terminalIds }) => {
        for (const id of terminalIds) {
          peekTerminalService()?.restoreScrollback(id);
        }
      })
    )
  );

  return d;
}
