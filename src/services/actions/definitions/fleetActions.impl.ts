// The fleet actions' run bodies, loaded on first dispatch by `runFleetAction` in
// fleetActions.ts, which keeps the metadata every view registers at boot (#14272).
// Nothing here may import fleetActions.ts at runtime.
import type { ActionContext, ActionSource } from "@shared/types/actions";
import { usePanelStore } from "@/store/panelStore";
import { userCloseCommit } from "@/services/terminal/panelCloseHistory";
import { isForegroundDispatch } from "./dispatchSource";
import {
  useFleetArmingStore,
  isFleetArmEligible,
  isFleetInterruptAgentEligible,
  isFleetRestartAgentEligible,
  isFleetWaitingAgentEligible,
  type FleetArmStatePreset,
} from "@/store/fleetArmingStore";
import { useFleetFailureStore } from "@/store/fleetFailureStore";
import { useFleetRunStore, summarizeFleetRun } from "@/store/fleetRunStore";
import {
  useFleetPendingActionStore,
  type FleetPendingActionKind,
} from "@/store/fleetPendingActionStore";
import { useFleetScopeFlagStore } from "@/store/fleetScopeFlagStore";
import { useWorktreeSelectionStore } from "@/store/worktreeStore";
import { useProjectStore } from "@/store/projectStore";
import { useProjectSettingsStore } from "@/store/projectSettingsStore";
import { projectClient, terminalClient } from "@/clients";
import { filterEligibleIds } from "@/components/Fleet/fleetExecution";
import { needsCrossHostResendConfirmation } from "@/components/Fleet/crossHostFleet";
import { runManagedFleetBroadcast } from "@/components/Fleet/fleetEnterBroadcast";
import { getNarrowPanel } from "@/store/slices/panelRegistry/selectors";
import { notify } from "@/lib/notify";
import { positionOf, reinsert } from "@/lib/undoToast";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { supportsSessionIdAssignment } from "@shared/types";
import type { FleetSavedScope, ProjectSettings } from "@shared/types";
import { isPtyPanel, type PtyPanelData } from "@shared/types/panel";
import { idArgSchema, saveNamedFleetSchema, type SaveNamedFleetArgs } from "./fleetActionArgs";
import { resolveSavedScopeIds } from "./fleetSavedScope";
import { asBroadcast } from "@/services/terminal/dispatchInputWriter";

const FLEET_USAGE_HISTORY_CAP = 20;

interface ArmedSnapshot {
  terminalTargets: PtyPanelData[];
  waitingAgentTargets: PtyPanelData[];
  interruptAgentTargets: PtyPanelData[];
  restartAgentTargets: PtyPanelData[];
}

/**
 * Snapshot of the armed fleet at dispatch time. Exited/trashed/backgrounded
 * terminals are silently dropped — the armed set can drift while the user
 * composes it. Always re-read `useFleetArmingStore.getState()` and
 * `usePanelStore.getState()` inside action run() bodies (not in a closure
 * captured above) so the filter reflects state at execution, not bind time.
 */
function snapshotArmed(): ArmedSnapshot {
  const armedIds = useFleetArmingStore.getState().armedIds;
  const terminalTargets: PtyPanelData[] = [];
  const waitingAgentTargets: PtyPanelData[] = [];
  const interruptAgentTargets: PtyPanelData[] = [];
  const restartAgentTargets: PtyPanelData[] = [];
  if (armedIds.size === 0) {
    return { terminalTargets, waitingAgentTargets, interruptAgentTargets, restartAgentTargets };
  }
  const { panelsById } = usePanelStore.getState();
  for (const id of armedIds) {
    const t = getNarrowPanel(panelsById, id);
    if (!isFleetArmEligible(t)) continue;
    terminalTargets.push(t);
    if (isFleetWaitingAgentEligible(t)) waitingAgentTargets.push(t);
    if (isFleetInterruptAgentEligible(t)) interruptAgentTargets.push(t);
    if (isFleetRestartAgentEligible(t)) restartAgentTargets.push(t);
  }
  return { terminalTargets, waitingAgentTargets, interruptAgentTargets, restartAgentTargets };
}

function parseConfirmed(args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  const { confirmed } = args as { confirmed?: unknown };
  return confirmed === true;
}

/**
 * Panes whose conversation a restart really does throw away.
 *
 * Agents Daintree assigns an id to carry one from launch and are RESUMED by it
 * across a restart, so counting them would warn about a loss that never happens
 * — and would do it for panes opened seconds ago (#11782).
 */
function countSessionLoss(targets: PtyPanelData[]): number {
  return targets.filter(
    (t) => Boolean(t.agentSessionId) && !supportsSessionIdAssignment(t.launchAgentId)
  ).length;
}

function requestConfirmation(kind: FleetPendingActionKind, targets: PtyPanelData[]): void {
  useFleetPendingActionStore.getState().request({
    kind,
    targetCount: targets.length,
    sessionLossCount: countSessionLoss(targets),
  });
}

/**
 * Who asked for the trash the fleet bar is confirming. The confirmation clears
 * itself and re-dispatches as the person who confirmed, but a close an agent
 * asked for stays the agent's: it isn't the person's to undo (#17107).
 */
let stagedTrashSource: ActionSource | undefined;

/**
 * Module-level re-entrancy flag for `fleet.retryFailures`. A fast double-
 * click on the banner's "Retry failed" button would otherwise dispatch
 * two concurrent broadcasts against the same target set; for payloads
 * ending in `\r` that double-executes the command in every pane.
 */
let retryInFlight = false;

function clearPendingIf(kind: FleetPendingActionKind): void {
  const pending = useFleetPendingActionStore.getState().pending;
  if (pending && pending.kind === kind) {
    useFleetPendingActionStore.getState().clear();
  }
}

export const fleetActionRuns = {
  "fleet.accept": async (_args: unknown, ctx: ActionContext) => {
    const snap = snapshotArmed();
    if (snap.waitingAgentTargets.length === 0) return;
    await Promise.allSettled(
      snap.waitingAgentTargets.map((t) => {
        try {
          // Write literal "y\r" so CLI prompts like "Continue? [y/N]"
          // receive an explicit affirmative rather than the default.
          terminalClient.write(t.id, "y\r", asBroadcast(ctx?.inputWriter));
          return Promise.resolve();
        } catch (error) {
          return Promise.reject(error);
        }
      })
    );
  },
  "fleet.reject": async (args: unknown, ctx: ActionContext) => {
    const snap = snapshotArmed();
    if (snap.waitingAgentTargets.length === 0) return;
    const confirmed = parseConfirmed(args);
    if (!confirmed && snap.waitingAgentTargets.length >= 5) {
      useFleetPendingActionStore.getState().request({
        kind: "reject",
        targetCount: snap.waitingAgentTargets.length,
        sessionLossCount: countSessionLoss(snap.waitingAgentTargets),
      });
      return;
    }
    clearPendingIf("reject");
    await Promise.allSettled(
      snap.waitingAgentTargets.map((t) => {
        try {
          terminalClient.write(t.id, "n\r", asBroadcast(ctx?.inputWriter));
          return Promise.resolve();
        } catch (error) {
          return Promise.reject(error);
        }
      })
    );
  },
  "fleet.interrupt": async (args: unknown, ctx: ActionContext) => {
    const snap = snapshotArmed();
    // Double-Escape is only meaningful for agents that are actually
    // mid-work — completed/exited/idle get filtered out at dispatch.
    const targets = snap.interruptAgentTargets;
    if (targets.length === 0) return;
    const confirmed = parseConfirmed(args);
    if (!confirmed && targets.length >= 3) {
      useFleetPendingActionStore.getState().request({
        kind: "interrupt",
        targetCount: targets.length,
        sessionLossCount: countSessionLoss(targets),
      });
      return;
    }
    clearPendingIf("interrupt");
    terminalClient.batchDoubleEscape(
      targets.map((t) => t.id),
      asBroadcast(ctx?.inputWriter)
    );
  },
  "fleet.restart": async (args: unknown, _ctx: ActionContext) => {
    const snap = snapshotArmed();
    const targets = snap.restartAgentTargets;
    if (targets.length === 0) return;
    const confirmed = parseConfirmed(args);
    if (!confirmed) {
      requestConfirmation("restart", targets);
      return;
    }
    clearPendingIf("restart");
    const ids = new Set(targets.map((t) => t.id));
    await usePanelStore.getState().bulkRestartSet(ids);
  },
  "fleet.kill": async (args: unknown, _ctx: ActionContext) => {
    const snap = snapshotArmed();
    const targets = snap.terminalTargets;
    if (targets.length === 0) return;
    const confirmed = parseConfirmed(args);
    if (!confirmed) {
      requestConfirmation("kill", targets);
      return;
    }
    clearPendingIf("kill");
    const ids = new Set(targets.map((t) => t.id));
    usePanelStore.getState().bulkKillSet(ids);
    useFleetArmingStore.getState().clear();
  },
  "fleet.trash": async (args: unknown, ctx: ActionContext) => {
    const snap = snapshotArmed();
    const targets = snap.terminalTargets;
    if (targets.length === 0) return;
    const confirmed = parseConfirmed(args);
    if (!confirmed && targets.length >= 5) {
      stagedTrashSource = ctx.dispatchSource;
      requestConfirmation("trash", targets);
      return;
    }
    // Only the person's own confirmation stands in for the staged request.
    const source =
      confirmed && isForegroundDispatch(ctx.dispatchSource) && stagedTrashSource !== undefined
        ? stagedTrashSource
        : ctx.dispatchSource;
    stagedTrashSource = undefined;
    clearPendingIf("trash");
    const ids = new Set(targets.map((t) => t.id));
    userCloseCommit(source, [...ids], () => usePanelStore.getState().bulkTrashSet(ids))();
    useFleetArmingStore.getState().clear();
  },
  "fleet.scope.enter": async (_args: unknown, _ctx: ActionContext) => {
    const flag = useFleetScopeFlagStore.getState();
    if (!flag.isHydrated || flag.mode !== "scoped") return;
    useWorktreeSelectionStore.getState().enterFleetScope();
  },
  "fleet.scope.exit": async (_args: unknown, _ctx: ActionContext) => {
    const flag = useFleetScopeFlagStore.getState();
    if (!flag.isHydrated || flag.mode !== "scoped") return;
    // Read the live token synchronously at dispatch time and pass it
    // through. `exitFleetScope` re-validates it against the store before any
    // async work, so a scope torn down between this read and the call is a
    // structural no-op rather than a misfired restore.
    const token = useWorktreeSelectionStore.getState()._fleetScopeToken;
    if (token === null) return;
    useWorktreeSelectionStore.getState().exitFleetScope(token);
  },
  "fleet.retryFailures": async (_args: unknown, ctx: ActionContext) => {
    // Re-entrancy guard: a fast double-click on "Retry failed" would
    // otherwise dispatch two concurrent broadcasts against the same
    // target set before either's dismissId loop runs — for command-
    // terminating payloads (`"make deploy\r"`) that double-executes
    // the command.
    if (retryInFlight) return;
    const { failedIds, payload, imagePaths, perTargetOverrides, onSent } =
      useFleetFailureStore.getState();
    if (payload == null || failedIds.size === 0) return;
    // Snapshot once — `failedIds` mutates as dismissId fires inside the loop.
    const targets = Array.from(failedIds);
    // What each target was sent: its own edit where it had one, so a retry
    // doesn't hand it an image or a token that edit took out.
    const textFor = (id: string) => perTargetOverrides[id] ?? payload;
    // `payload` is the draft as typed, recipe variables unfilled. Only a real
    // edit goes back as an override: handing the draft to a target as one
    // would skip its variables, and it would get `{{branch_name}}` literally.
    const hasOwnText = (id: string) => Object.hasOwn(perTargetOverrides, id);
    // Re-check eligibility at dispatch time: a pane that died or was trashed
    // since the failure was recorded must not receive bytes. The primary
    // broadcast gates this in its caller (tryFleetBroadcastFromEditor), not
    // inside executeFleetBroadcast — so the retry path owns the filter too.
    // Another host's agent whose first send is too old for the host to still
    // hold its record could get the prompt twice: it stays failed until the
    // person confirms sending again from the banner.
    const awaitingConfirmation = new Set(
      targets.filter((id) => needsCrossHostResendConfirmation(id, textFor(id)))
    );
    const eligibleTargets = filterEligibleIds(targets).filter(
      (id) => !awaitingConfirmation.has(id)
    );
    if (eligibleTargets.length === 0) return;
    retryInFlight = true;
    try {
      // The draft is resolved per target again, against the worktree it is in
      // now, as the first send did; only a target's own edit stands in for it.
      // `runManagedFleetBroadcast` runs it through the shared single-flight
      // controller so the retry gains batching, progress, and a working ribbon
      // Cancel button just like the primary Enter path. The images go again
      // too, attached wherever that text still names them.
      const retryOverrides = Object.fromEntries(
        eligibleTargets.filter(hasOwnText).map((id) => [id, perTargetOverrides[id]!])
      );
      const result = await runManagedFleetBroadcast(
        payload,
        eligibleTargets,
        Object.keys(retryOverrides).length > 0 ? retryOverrides : undefined,
        {
          isRetry: true,
          imagePaths,
          ...(onSent && { onSent }),
          writer: asBroadcast(ctx?.inputWriter),
        }
      );
      // Permanent failures (dead PTYs) auto-disarm so a future retry doesn't
      // keep firing into the same dead pipes. The retry chip clears for them
      // too — the user already saw them once; surfacing the same id again
      // after we've stopped including it in broadcasts would be noise.
      if (result.permanentlyFailedIds.length > 0) {
        const arming = useFleetArmingStore.getState();
        for (const id of result.permanentlyFailedIds) {
          arming.disarmId(id);
          useFleetFailureStore.getState().dismissId(id);
        }
      }
      const stillFailed = new Set(result.transientlyFailedIds);
      // A failed pane that's locked now, before the retry or while it ran, was
      // left out rather than retried: its failure stays so it can be retried
      // once it's unlocked. One that left the fleet was left out for good, so
      // its failure goes rather than leaving a Retry that never reaches it.
      // Another host's agent is armed beside this view's panes, not in
      // `armedIds`, and one a cancel kept from its batch still needs its Retry.
      const sent = new Set(result.perTarget.map((t) => t.terminalId));
      const { panelsById } = usePanelStore.getState();
      const { armedIds, crossHostTargets } = useFleetArmingStore.getState();
      const isStillTarget = (id: string) =>
        crossHostTargets.some((t) => t.key === id) ||
        (armedIds.has(id) && isFleetArmEligible(getNarrowPanel(panelsById, id)));
      for (const id of targets) {
        if (!sent.has(id) && isStillTarget(id)) continue;
        if (!stillFailed.has(id) && !awaitingConfirmation.has(id)) {
          useFleetFailureStore.getState().dismissId(id);
        }
      }
    } finally {
      retryInFlight = false;
    }
  },
  "fleet.armMatchingFilter": async (args: unknown, _ctx: ActionContext) => {
    const worktreeIds = (args as { worktreeIds?: string[] } | undefined)?.worktreeIds ?? [];
    useFleetArmingStore.getState().armMatchingFilter(worktreeIds);
  },
  "fleet.armFocused": async (_args: unknown, _ctx: ActionContext) => {
    const focusedId = usePanelStore.getState().focusedId;
    if (!focusedId) return;
    const terminal = getNarrowPanel(usePanelStore.getState().panelsById, focusedId);
    if (!isFleetArmEligible(terminal)) return;
    useFleetArmingStore.getState().toggleId(focusedId);
  },
  "fleet.armAll": async (args: unknown, _ctx: ActionContext) => {
    const { scope } = (args as { scope?: "current" | "all" }) ?? {};
    useFleetArmingStore.getState().armAll(scope ?? "current");
  },
  "fleet.saveNamedFleet": async (args: unknown, _ctx: ActionContext) => {
    const parsed = saveNamedFleetSchema.parse(args);
    const name = parsed.name.trim();
    if (name.length === 0) return;
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!projectId) return;
    // Capture the snapshot's terminal IDs BEFORE the IPC round-trip so a
    // user changing the armed set during the await doesn't end up saving a
    // different selection than the one they clicked Save on.
    const newScope = buildSavedScope(parsed);
    if (!newScope) return;
    try {
      // Capture the pre-append snapshot so a failed save can roll the
      // in-memory append back — otherwise the dropdown would show a
      // phantom fleet the user can't recall across restarts.
      const previousSettings =
        useProjectSettingsStore.getState().projectId === projectId
          ? useProjectSettingsStore.getState().settings
          : null;
      // Append atomically against the in-memory store so a near-simultaneous
      // recall's lastUsedAt stamp is not clobbered. The naive
      // getSettings-read-then-save pattern dropped concurrent stamps when
      // recall's fire-and-forget save landed after our await. Falls back to
      // an IPC read only when the in-memory store hasn't been hydrated for
      // this project (cold-start case).
      const nextSettings = await appendFleetScopeInMemory(projectId, newScope);
      if (useProjectStore.getState().currentProject?.id !== projectId) return;
      try {
        await projectClient.saveSettings(projectId, nextSettings);
      } catch (saveError) {
        // Roll back the in-memory append so the user doesn't see a row
        // that won't be on disk after a reload.
        if (previousSettings && useProjectSettingsStore.getState().projectId === projectId) {
          useProjectSettingsStore.setState({ settings: previousSettings });
        }
        throw saveError;
      }
      // In-memory was already updated by `appendFleetScopeInMemory` (which
      // also runs the detectedRunners filter inside `setSettings`). Do NOT
      // call `setSettings(nextSettings)` here — that would overwrite a
      // concurrent recall's stamp that landed on the in-memory store
      // between the append and the await above.
    } catch (error) {
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({
        type: "error",
        title: "Couldn't save fleet",
        message: formatErrorMessage(error, "Couldn't save the fleet to project settings"),
        duration: 5000,
      });
    }
  },
  "fleet.recallNamedFleet": async (args: unknown, _ctx: ActionContext) => {
    const { id } = idArgSchema.parse(args);
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!projectId) return;
    try {
      // Read the scope from the in-memory store first so two near-simultaneous
      // recalls see a consistent snapshot, and so the subsequent stamp lands
      // on a write that the concurrent caller can't have clobbered before
      // reading. Falls back to a one-shot IPC read on cold start.
      const scope = await findFleetScope(projectId, id);
      if (!scope) return;
      applySavedScope(scope);

      const now = Date.now();
      stampFleetUsageInMemory(projectId, id, now);
    } catch (error) {
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({
        type: "error",
        title: "Couldn't recall fleet",
        message: formatErrorMessage(error, "Couldn't read project settings to recall the fleet"),
        duration: 5000,
      });
    }
  },
  "fleet.getRunStatus": async (_args: unknown, _ctx: ActionContext) => {
    const run = useFleetRunStore.getState().run;
    const armedCount = useFleetArmingStore.getState().armedIds.size;
    if (run === null) return { run: null, armedCount };
    const { panelsById } = usePanelStore.getState();
    return {
      run: {
        runId: run.runId,
        status: run.status,
        isRetry: run.isRetry,
        draftPreview: run.draftPreview,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        counts: summarizeFleetRun(run),
        targets: run.targets.map((t) => {
          // lastCheckResult is read live from the panel registry rather than
          // snapshotted into the run store — panels remain the single source
          // of terminal truth; the run store only owns run lifecycle fields.
          const panel = getNarrowPanel(panelsById, t.terminalId);
          return {
            terminalId: t.terminalId,
            title: t.title,
            worktreeId: t.worktreeId,
            submission: t.submission,
            failureKind: t.failureKind,
            failureReason: t.failureReason,
            agentState: t.agentState,
            waitingReason: t.waitingReason,
            exitCode: t.exitCode ?? null,
            settled: t.settled,
            gone: t.gone,
            lastCheckResult: panel && isPtyPanel(panel) ? panel.lastCheckResult : undefined,
          };
        }),
      },
      armedCount,
    };
  },
  "fleet.deleteNamedFleet": async (args: unknown, _ctx: ActionContext) => {
    const { id } = idArgSchema.parse(args);
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!projectId) return;
    try {
      const settingsState = useProjectSettingsStore.getState();
      const inMemory = settingsState.projectId === projectId ? settingsState.settings : null;
      const inMemoryScopes = inMemory?.fleetSavedScopes ?? [];
      if (inMemory && inMemoryScopes.some((s) => s.id === id)) {
        // Optimistic path: the scope is present in the hydrated store (the
        // dropdown that triggers delete is rendered from it). Remove it in
        // memory first, persist in the background, and on failure put back
        // only that scope, so an edit made while the save was in flight stays.
        const removed = inMemoryScopes.find((s) => s.id === id)!;
        const position = positionOf(inMemoryScopes, id);
        const nextSettings = {
          ...inMemory,
          fleetSavedScopes: inMemoryScopes.filter((s) => s.id !== id),
        };
        settingsState.setSettings(nextSettings);
        try {
          await projectClient.saveSettings(projectId, nextSettings);
        } catch (saveError) {
          const latest = useProjectSettingsStore.getState();
          if (latest.projectId === projectId && latest.settings) {
            useProjectSettingsStore.setState({
              settings: {
                ...latest.settings,
                fleetSavedScopes: reinsert(
                  latest.settings.fleetSavedScopes ?? [],
                  removed,
                  position
                ),
              },
            });
          }
          throw saveError;
        }
        return;
      }

      // Cold/stale path: store unhydrated, or out of sync with the scope being
      // deleted — read authoritative settings from disk, persist, then hydrate
      // the in-memory store. Mirrors findFleetScope.
      const current = await projectClient.getSettings(projectId);
      if (useProjectStore.getState().currentProject?.id !== projectId) return;
      const existing = current.fleetSavedScopes ?? [];
      const next = existing.filter((s) => s.id !== id);
      if (next.length === existing.length) return;
      const nextSettings = { ...current, fleetSavedScopes: next };
      await projectClient.saveSettings(projectId, nextSettings);
      if (useProjectStore.getState().currentProject?.id !== projectId) return;
      useProjectSettingsStore.setState({ projectId, settings: nextSettings });
    } catch (error) {
      // eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok
      notify({
        type: "error",
        title: "Couldn't delete fleet",
        message: formatErrorMessage(error, "Couldn't update project settings"),
        duration: 5000,
      });
    }
  },
} satisfies Record<string, (args: unknown, ctx: ActionContext) => Promise<unknown>>;

export type FleetActionRunId = keyof typeof fleetActionRuns;

/**
 * Build the persisted scope object. For snapshots without an explicit terminalIds
 * argument, we read armOrder live so the UI doesn't have to pass IDs around — but
 * if the caller did pass an empty array on purpose we still honor it (zero-pane
 * snapshot is allowed; recall will arm nothing).
 */
function buildSavedScope(args: SaveNamedFleetArgs): FleetSavedScope | null {
  const id = generateScopeId();
  const createdAt = Date.now();
  const name = args.name.trim();
  if (args.kind === "snapshot") {
    const terminalIds =
      args.terminalIds !== undefined
        ? [...args.terminalIds]
        : [...useFleetArmingStore.getState().armOrder];
    return { kind: "snapshot", id, name, terminalIds, createdAt };
  }
  return {
    kind: "predicate",
    id,
    name,
    scope: args.scope,
    stateFilter: args.stateFilter,
    createdAt,
  };
}

function applySavedScope(scope: FleetSavedScope): void {
  const fleet = useFleetArmingStore.getState();
  if (scope.kind === "snapshot") {
    fleet.armIds(resolveSavedScopeIds(scope));
    return;
  }
  if (scope.stateFilter === "all") {
    fleet.armAll(scope.scope);
    return;
  }
  fleet.armByState(scope.stateFilter as FleetArmStatePreset, scope.scope, false);
}

/**
 * Locate a saved scope in the in-memory project-settings store, falling
 * back to a one-shot IPC read when the store hasn't been hydrated for the
 * active project (cold-start case — the dropdown that triggers recall is
 * itself gated on the store being loaded, so this branch is rare).
 */
async function findFleetScope(projectId: string, scopeId: string): Promise<FleetSavedScope | null> {
  const store = useProjectSettingsStore.getState();
  if (store.projectId === projectId && store.settings) {
    return (store.settings.fleetSavedScopes ?? []).find((s) => s.id === scopeId) ?? null;
  }
  const current = await projectClient.getSettings(projectId);
  if (useProjectStore.getState().currentProject?.id !== projectId) return null;
  // Hydrate the in-memory store so subsequent operations (the stamp below)
  // can use the in-memory path. The project-switch check above guarantees
  // we just fetched the right project's settings, so it's safe to write.
  useProjectSettingsStore.setState({
    projectId,
    settings: current,
  });
  return (current.fleetSavedScopes ?? []).find((s) => s.id === scopeId) ?? null;
}

/**
 * Append a new scope to the in-memory project-settings store atomically,
 * returning the full settings object the caller should persist. Operates
 * on the freshest in-memory snapshot via `setState((state) => ...)` so
 * a concurrent recall's `lastUsedAt` stamp on a different scope is not
 * clobbered. On cold start (in-memory store unhydrated) does an IPC read
 * to fetch the current fleetSavedScopes from disk — this loses the
 * in-memory race guarantee, but the dropdown that triggers the action
 * requires a loaded store to be visible, so in practice this branch is
 * rare. Throws when the project switches mid-IPC; the caller's catch
 * surfaces the error to the user.
 */
async function appendFleetScopeInMemory(
  projectId: string,
  newScope: FleetSavedScope
): Promise<ProjectSettings> {
  const store = useProjectSettingsStore.getState();
  if (store.projectId === projectId && store.settings) {
    let next: ProjectSettings | null = null;
    useProjectSettingsStore.setState((state) => {
      if (!state.settings) return {};
      const merged = [...(state.settings.fleetSavedScopes ?? []), newScope];
      next = { ...state.settings, fleetSavedScopes: merged };
      return { settings: next };
    });
    if (next) return next;
  }
  const current = await projectClient.getSettings(projectId);
  if (useProjectStore.getState().currentProject?.id !== projectId) {
    throw new Error("Project switched mid-IPC");
  }
  const merged = [...(current.fleetSavedScopes ?? []), newScope];
  const nextSettings = { ...current, fleetSavedScopes: merged };
  useProjectSettingsStore.setState({
    projectId,
    settings: nextSettings,
  });
  return nextSettings;
}

/**
 * Stamp `lastUsedAt` and append to `usageHistory` (capped) on a single
 * scope, atomically against the in-memory store. The persist call reads
 * the freshest in-memory snapshot, so any other in-flight append (a
 * concurrent save) is preserved in the persisted history rather than
 * dropped. Persist is fire-and-forget: the in-memory store is the source
 * of truth for the UI, and the next project switch / save reconciles disk.
 */
function stampFleetUsageInMemory(projectId: string, scopeId: string, now: number): void {
  let snapshot: ProjectSettings | null = null;
  useProjectSettingsStore.setState((state) => {
    if (!state.settings || state.projectId !== projectId) return {};
    const nextScopes = (state.settings.fleetSavedScopes ?? []).map((s) => {
      if (s.id !== scopeId) return s;
      return {
        ...s,
        lastUsedAt: now,
        usageHistory: [...(s.usageHistory ?? []), now].slice(-FLEET_USAGE_HISTORY_CAP),
      };
    });
    snapshot = { ...state.settings, fleetSavedScopes: nextScopes };
    return { settings: snapshot };
  });
  if (snapshot) {
    projectClient.saveSettings(projectId, snapshot).catch((err) => {
      console.warn("Failed to persist fleet recency stamp:", err);
    });
  }
}

function generateScopeId(): string {
  return crypto.randomUUID();
}
