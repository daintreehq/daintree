import { create } from "zustand";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import type { FleetSentListener } from "@/components/Fleet/fleetExecution";

/**
 * Records the targets that rejected the most recent fleet broadcast plus
 * the payload that should be replayed by "Retry failed". Lives outside
 * `useFleetArmingStore` so failure clearance and arm/disarm are independent
 * — a user can keep typing into the fleet while a failure pill remains
 * visible until they either retry or acknowledge it.
 *
 * The store is intentionally renderer-only (no persistence). Failures are
 * about a single in-flight broadcast; carrying them across reloads would
 * surface stale state for an action the user already moved past.
 *
 * `confirmPendingPaste` in FleetArmingRibbon is the active caller. Fleet
 * input is routed through hybrid-input broadcast or direct xterm raw-input
 * broadcast. Both paths re-resolve the live fleet before writing.
 */
export interface FleetFailureSnapshot {
  /** Per-target ids that rejected the broadcast. */
  failedIds: Set<string>;
  /** The draft as typed, recipe variables unfilled, for a retry to resolve for each target again. */
  payload: string | null;
  /**
   * How many targets of the SAME broadcast failed permanently and were
   * auto-disarmed. Snapshotted here (not read live from the run store) so the
   * banner never pairs this broadcast's retryable failures with another run's
   * disarm count — the failure surface stays internally consistent even after
   * the supervised run is superseded or dismissed (#10930).
   */
  disarmedCount: number;
  /** The composer's image chips the broadcast carried, attached again on retry. */
  imagePaths: readonly string[];
  /**
   * The failed targets' own edits, and only those: a target with none gets
   * `payload` resolved again, so a retry sends each what it was sent, not an
   * image or a token its edit took out.
   */
  perTargetOverrides: Readonly<Record<string, string>>;
  /** Told what a retry delivers, as the broadcast it replays was: its composer's prompt history. */
  onSent: FleetSentListener | null;
}

/** What a replayable failure carries beside its payload. */
export interface FleetFailureReplay {
  imagePaths?: readonly string[];
  perTargetOverrides?: Readonly<Record<string, string>>;
  onSent?: FleetSentListener;
}

interface FleetFailureState extends FleetFailureSnapshot {
  recordFailure: (
    payload: string | null,
    failedIds: Iterable<string>,
    disarmedCount?: number,
    replay?: FleetFailureReplay
  ) => void;
  /** Drop a single pane from the failure set (e.g. when retry succeeds). */
  dismissId: (id: string) => void;
  /** Clear everything (user acknowledged, fleet cleared, etc.). */
  clear: () => void;
}

const EMPTY_SET: Set<string> = new Set();
const NO_IMAGES: readonly string[] = [];
const NO_OVERRIDES: Readonly<Record<string, string>> = {};
const EMPTY_FAILURE: FleetFailureSnapshot = {
  failedIds: EMPTY_SET,
  payload: null,
  disarmedCount: 0,
  imagePaths: NO_IMAGES,
  perTargetOverrides: NO_OVERRIDES,
  onSent: null,
};

export const useFleetFailureStore = create<FleetFailureState>((set) => ({
  ...EMPTY_FAILURE,
  recordFailure: (payload, failedIds, disarmedCount = 0, replay) => {
    const ids = new Set(failedIds);
    if (ids.size === 0) {
      set(EMPTY_FAILURE);
      return;
    }
    const overrides: Record<string, string> = {};
    for (const [id, text] of Object.entries(replay?.perTargetOverrides ?? {})) {
      if (ids.has(id)) overrides[id] = text;
    }
    set({
      failedIds: ids,
      payload,
      disarmedCount,
      imagePaths: replay?.imagePaths?.length ? [...replay.imagePaths] : NO_IMAGES,
      perTargetOverrides: Object.keys(overrides).length > 0 ? overrides : NO_OVERRIDES,
      onSent: replay?.onSent ?? null,
    });
  },
  dismissId: (id) =>
    set((s) => {
      if (!s.failedIds.has(id)) return {};
      const next = new Set(s.failedIds);
      next.delete(id);
      if (next.size === 0) return EMPTY_FAILURE;
      if (!Object.hasOwn(s.perTargetOverrides, id)) return { failedIds: next };
      const { [id]: _dismissed, ...overrides } = s.perTargetOverrides;
      return { failedIds: next, perTargetOverrides: overrides };
    }),
  clear: () => set(EMPTY_FAILURE),
}));

/**
 * Auto-clear the failure set when the underlying fleet is cleared. A
 * persistent failure dot on a pane the user just disarmed would be confusing
 * — the action context is gone. We only watch for fleet *drain* (size → 0)
 * to avoid wiping failures when the user is just toggling individual panes.
 *
 * Registered by `initStoreOrchestrator()` so the subscription is scoped to
 * the renderer lifecycle (HMR-safe via the orchestrator's `DisposableStore`)
 * rather than module evaluation. The previous module-scope registration used
 * a `globalThis` flag to dedupe across re-evaluations, but that mishandled
 * HMR teardown — moving the subscription under the orchestrator's idempotent
 * `init`/`destroy` cycle is the canonical pattern (#9923).
 */

/** Drop failure records for panes that are no longer in the armed set. */
function reconcileFleetFailures(currentArmed: Set<string>): void {
  const failed = useFleetFailureStore.getState().failedIds;
  if (failed.size === 0) return;
  // Whole fleet drained — clear everything in one shot to avoid the
  // per-id loop below thrashing the store on every removed pane.
  if (currentArmed.size === 0) {
    useFleetFailureStore.getState().clear();
    return;
  }
  // Per-pane removal — drop the failure record for any pane that's
  // no longer armed. Disarming a pane (manual or via auto-prune of
  // trashed/exited terminals) means the user has moved on; a stale
  // red dot would just create cleanup work.
  for (const id of failed) {
    if (!currentArmed.has(id)) {
      useFleetFailureStore.getState().dismissId(id);
    }
  }
}

export function subscribeFleetFailureAutoClear(): () => void {
  // Initial reconciliation pass: catch up on any armed-set change that
  // happened while the subscription was torn down (orchestrator destroy →
  // mutate → re-init, or HMR). The original module-scope subscription never
  // tore down, so it caught every change; the orchestrator-scoped version
  // can miss a drain or partial disarm during the torn-down window. This
  // pass recovers that invariant on re-registration — mirrors the initial
  // pass in `subscribeFleetArmingPanelPruning` (#9923).
  // Agents on other hosts are fleet members too: their failures clear as a
  // pane's do, and toggling a pane must not drop them.
  const members = (state: ReturnType<typeof useFleetArmingStore.getState>): Set<string> => {
    if (state.crossHostTargets.length === 0) return state.armedIds;
    const all = new Set(state.armedIds);
    for (const target of state.crossHostTargets) all.add(target.key);
    return all;
  };
  const initial = useFleetArmingStore.getState();
  reconcileFleetFailures(members(initial));

  let prevArmed = initial.armedIds;
  let prevCrossHost = initial.crossHostTargets;
  return useFleetArmingStore.subscribe((state) => {
    if (prevArmed === state.armedIds && prevCrossHost === state.crossHostTargets) return;
    prevArmed = state.armedIds;
    prevCrossHost = state.crossHostTargets;
    reconcileFleetFailures(members(state));
  });
}
