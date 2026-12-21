// @vitest-environment jsdom
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { useFleetArmingStore } from "@/store/fleetArmingStore";
import { useFleetFailureStore } from "@/store/fleetFailureStore";
import { useFleetBroadcastProgressStore } from "@/store/fleetBroadcastProgressStore";
import { useFleetResolutionPreviewStore } from "@/store/fleetResolutionPreviewStore";
import {
  useFleetTargetOverridesStore,
  __resetFleetTargetOverridesStoreForTesting,
  subscribeFleetTargetOverridesPruning,
} from "@/store/fleetTargetOverridesStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { useFleetRunStore } from "@/store/fleetRunStore";
import { usePanelStore } from "@/store/panelStore";
import type { PtyPanelData } from "@shared/types/panel";

const submitMock = vi.fn<(id: string, text: string) => Promise<void>>();
const submitWithImagesMock = vi.fn<(id: string, text: string, paths: string[]) => Promise<void>>();
// Lets a test stand in for the armed-set and eligibility reads at dispatch.
const targetReads = vi.hoisted(() => ({
  resolve: null as null | ((actual: () => string[]) => string[]),
  filterEligible: null as null | ((ids: string[]) => string[]),
}));

vi.mock("../fleetBroadcast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fleetBroadcast")>();
  return {
    ...actual,
    resolveFleetBroadcastTargetIds: () =>
      targetReads.resolve
        ? targetReads.resolve(actual.resolveFleetBroadcastTargetIds)
        : actual.resolveFleetBroadcastTargetIds(),
  };
});

vi.mock("../fleetExecution", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fleetExecution")>();
  return {
    ...actual,
    filterEligibleIds: (ids: string[]) =>
      targetReads.filterEligible ? targetReads.filterEligible(ids) : actual.filterEligibleIds(ids),
  };
});

vi.mock("@/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/clients")>();
  return {
    ...actual,
    terminalClient: {
      ...actual.terminalClient,
      submit: (id: string, text: string) => submitMock(id, text),
      submitWithImages: (id: string, text: string, paths: string[]) =>
        submitWithImagesMock(id, text, paths),
    },
  };
});

import {
  cancelActiveBroadcast,
  runManagedFleetBroadcast,
  sendDraftToFleet,
  tryFleetBroadcastFromEditor,
} from "../fleetEnterBroadcast";
import { crossHostTargetKey } from "../crossHostFleet";

function makeAgent(id: string): PtyPanelData {
  return {
    id,
    title: id,
    kind: "terminal",
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    detectedAgentId: "claude",
    worktreeId: "wt-1",
    projectId: "proj-1",
    location: "grid",
    agentState: "idle",
    hasPty: true,
  } as PtyPanelData;
}

function arm(ids: string[]): void {
  const panelsById: Record<string, PtyPanelData> = {};
  for (const id of ids) panelsById[id] = makeAgent(id);
  usePanelStore.setState({ panelsById, panelIds: ids });
  useFleetArmingStore.getState().armIds(ids);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  targetReads.resolve = null;
  targetReads.filterEligible = null;
  submitMock.mockReset();
  submitMock.mockResolvedValue(undefined);
  submitWithImagesMock.mockReset();
  submitWithImagesMock.mockResolvedValue(undefined);
  useFleetArmingStore.setState({
    armedIds: new Set<string>(),
    armOrder: [],
    armOrderById: {},
    lastArmedId: null,
  });
  usePanelStore.setState({ panelsById: {}, panelIds: [] });
  useFleetFailureStore.getState().clear();
  useFleetBroadcastProgressStore.setState({
    completed: 0,
    total: 0,
    failed: 0,
    isActive: false,
    cancelled: false,
  });
  useFleetResolutionPreviewStore.getState().clear();
  __resetFleetTargetOverridesStoreForTesting();
  useFleetRunStore.getState()._reset();
  useAnnouncerStore.setState({ polite: null, assertive: null, nextId: 1 });
  Object.assign(window, {
    electron: {
      notification: {
        playUiEvent: vi.fn().mockResolvedValue(undefined),
      },
      // The broadcast path records the run via runHistory.append (fire-and-forget).
      runHistory: {
        append: vi.fn().mockResolvedValue(undefined),
      },
    },
  });
});

describe("tryFleetBroadcastFromEditor — a11y announcements", () => {
  it("announces 'Broadcast sent to N terminals' on full success (plural)", async () => {
    arm(["a", "b", "c"]);
    const onSent = vi.fn();
    const consumed = tryFleetBroadcastFromEditor("a", "hello", onSent);
    expect(consumed).toBe(true);
    await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Broadcast sent to 3 terminals");
    expect(onSent).toHaveBeenCalled();
  });

  it("announces partial failure with success/failure split (permanent → unreachable)", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "c") throw new Error("EPIPE");
    });
    arm(["a", "b", "c"]);
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Broadcast sent to 2 — 1 unreachable");
  });

  it("announces transient-only failures as 'N failed' (retry chip is the recovery)", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "c") throw new Error("ENOSPC: disk full");
    });
    arm(["a", "b", "c"]);
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Broadcast sent to 2 — 1 failed");
  });

  it("announces skipped count in batched-cancel path when preempted batches never fire", async () => {
    // FLEET_LARGE_PASTE_BATCH_SIZE is 5. 12 targets with a 120-KB payload
    // triggers the batched path. Cancel after the first batch settles so
    // the remaining 7 are skipped.
    const ids = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const agents = ids.map((id) => makeAgent(id));
    const panelsById: Record<string, PtyPanelData> = {};
    for (const a of agents) panelsById[a.id] = a;
    usePanelStore.setState({ panelsById, panelIds: ids });
    useFleetArmingStore.getState().armIds(ids);

    let batchCount = 0;
    const origAdvance = useFleetBroadcastProgressStore.getState().advance;
    useFleetBroadcastProgressStore.setState({
      advance: (b, f) => {
        batchCount += 1;
        origAdvance(b, f);
        if (batchCount === 1) cancelActiveBroadcast();
      },
    });
    try {
      // Large payload fires immediately (no confirmation); the batched
      // path + cancel produce skippedCount>0.
      tryFleetBroadcastFromEditor(ids[0]!, "x".repeat(120_000), vi.fn());
      for (let i = 0; i < 20; i += 1) await flush();
      expect(useAnnouncerStore.getState().polite?.msg).toBe(
        "Broadcast cancelled — 5 sent, 7 terminals skipped"
      );
      // The announcement is a cancelled run's feedback channel.
      expect(window.electron.notification.playUiEvent).not.toHaveBeenCalled();
    } finally {
      useFleetBroadcastProgressStore.setState({ advance: origAdvance });
    }
  });

  it("announces mixed-kind failure split as 'N retryable, M unreachable'", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "c") throw new Error("ENOSPC: disk full");
      if (id === "d") throw new Error("EPIPE");
    });
    arm(["a", "b", "c", "d"]);
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe(
      "Broadcast sent to 2 — 1 retryable, 1 unreachable"
    );
  });

  it("announces partial cancel with split when permanent failures occurred", async () => {
    // Cancel after a non-batched fan-out where one target rejected with
    // EPIPE: result arrives with cancelled: true, successCount: 1,
    // permanentlyFailedIds: 1. User needs to see both numbers AND the
    // unreachable distinction so they know the dead target was disarmed.
    arm(["a", "b"]);
    const pending: Array<() => void> = [];
    submitMock.mockImplementation(
      (_id: string) =>
        new Promise<void>((resolve, reject) => {
          if (pending.length === 0) {
            // First call resolves cleanly.
            pending.push(() => resolve());
          } else {
            pending.push(() => reject(new Error("EPIPE")));
          }
        })
    );
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    while (pending.length < 2) await flush();
    cancelActiveBroadcast();
    for (const fn of pending) fn();
    pending.length = 0;
    for (let i = 0; i < 10; i += 1) await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe(
      "Broadcast cancelled — 1 sent, 1 unreachable"
    );
  });
});

describe("tryFleetBroadcastFromEditor — permanent failure auto-disarm (#8706)", () => {
  it("does NOT record a failure chip for permanently-failed targets (would auto-dismiss anyway)", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "dead") throw new Error("EPIPE");
    });
    arm(["alive", "dead"]);
    tryFleetBroadcastFromEditor("alive", "hello", vi.fn());
    await flush();
    // The dead target was disarmed; no transient chip should exist for it.
    expect(useFleetFailureStore.getState().failedIds.has("dead")).toBe(false);
    // No payload retained either — transient set is empty, so there's
    // nothing for the retry chip to fire on.
    expect(useFleetFailureStore.getState().payload).toBe(null);
  });

  it("records a failure chip for transient errors and leaves arming intact", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "slow") throw new Error("ENOSPC: disk full");
    });
    arm(["alive", "slow"]);
    tryFleetBroadcastFromEditor("alive", "hello", vi.fn());
    await flush();
    // Transient → chip recorded so user can retry, arming unchanged.
    expect(useFleetFailureStore.getState().failedIds.has("slow")).toBe(true);
    expect(useFleetFailureStore.getState().payload).toBe("hello");
    expect(useFleetArmingStore.getState().armedIds.has("slow")).toBe(true);
  });

  it("announces mixed-kind failure with zero successful sends", async () => {
    // No fulfilled targets, both kinds rejected — the announcement still
    // needs the split so the user can tell which targets were auto-disarmed
    // from which still appear as retryable chips.
    submitMock.mockImplementation(async (id) => {
      if (id === "perm") throw new Error("EPIPE");
      if (id === "tran") throw new Error("ENOSPC");
    });
    arm(["perm", "tran"]);
    tryFleetBroadcastFromEditor("perm", "hello", vi.fn());
    await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toBe(
      "Broadcast not confirmed — 1 retryable, 1 unreachable"
    );
  });

  it("splits a mixed run: disarms permanent, records transient, keeps fulfilled clean", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "dead") throw new Error("EPIPE");
      if (id === "slow") throw new Error("ENOSPC");
    });
    arm(["alive", "dead", "slow"]);
    tryFleetBroadcastFromEditor("alive", "hello", vi.fn());
    await flush();

    // Permanent → disarmed, no chip.
    expect(useFleetArmingStore.getState().armedIds.has("dead")).toBe(false);
    expect(useFleetFailureStore.getState().failedIds.has("dead")).toBe(false);

    // Transient → still armed, chip recorded for retry.
    expect(useFleetArmingStore.getState().armedIds.has("slow")).toBe(true);
    expect(useFleetFailureStore.getState().failedIds.has("slow")).toBe(true);

    // Fulfilled → still armed, no chip.
    expect(useFleetArmingStore.getState().armedIds.has("alive")).toBe(true);
    expect(useFleetFailureStore.getState().failedIds.has("alive")).toBe(false);
  });
});

describe("tryFleetBroadcastFromEditor — fires immediately without confirmation (#9722)", () => {
  it("fans a destructive draft out to every armed target with no confirm step", async () => {
    arm(["a", "b", "c"]);
    const consumed = tryFleetBroadcastFromEditor("a", "rm -rf /tmp", vi.fn());
    expect(consumed).toBe(true);
    await flush();
    await flush();

    const submittedIds = submitMock.mock.calls.map((call) => call[0]).sort();
    expect(submittedIds).toEqual(["a", "b", "c"]);
  });

  it("fires the ribbon commit flash on a successful broadcast", async () => {
    arm(["a", "b"]);
    const before = useFleetArmingStore.getState().broadcastSignal;
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();
    expect(useFleetArmingStore.getState().broadcastSignal).toBe(before + 1);
  });

  it("does NOT fire the ribbon commit flash on a partial failure", async () => {
    // Symmetric guard for the noteBroadcastCommit placement: it lives in the
    // full-success branch only, so a run with any failure must not flash.
    submitMock.mockImplementation(async (id) => {
      if (id === "c") throw new Error("ENOSPC: disk full");
    });
    arm(["a", "b", "c"]);
    const before = useFleetArmingStore.getState().broadcastSignal;
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();
    expect(useFleetArmingStore.getState().broadcastSignal).toBe(before);
  });

  it("plays the delivery sound only when a target took the draft", async () => {
    arm(["a", "b", "c"]);
    submitMock.mockImplementation(async (id) => {
      if (id !== "a") throw new Error("ENOSPC: disk full");
    });
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();
    expect(window.electron.notification.playUiEvent).toHaveBeenCalledWith("context-injected");
  });

  it("plays no sound and does not flash when every target rejected", async () => {
    submitMock.mockRejectedValue(new Error("ENOSPC: disk full"));
    arm(["a", "b"]);
    const before = useFleetArmingStore.getState().broadcastSignal;
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();
    expect(window.electron.notification.playUiEvent).not.toHaveBeenCalled();
    expect(useFleetArmingStore.getState().broadcastSignal).toBe(before);
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Broadcast not confirmed — 2 failed");
  });

  it("returns false so the caller does its own submit when every armed pane is ineligible", async () => {
    arm(["a", "b"]);
    // Both armed panes are trashed → resolveFleetBroadcastTargetIds yields
    // no eligible targets, so the fleet path declines and the caller falls
    // back to its normal single-pane submit.
    usePanelStore.setState({
      panelsById: {
        a: { ...makeAgent("a"), location: "trash" } as PtyPanelData,
        b: { ...makeAgent("b"), location: "trash" } as PtyPanelData,
      },
      panelIds: ["a", "b"],
    });
    const before = useFleetArmingStore.getState().broadcastSignal;
    const consumed = tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    expect(consumed).toBe(false);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
    expect(useFleetArmingStore.getState().broadcastSignal).toBe(before);
  });

  it("drops targets that became ineligible between Enter-press and dispatch", async () => {
    arm(["a", "b", "c"]);
    // Pane B is trashed before the async dispatch re-checks eligibility.
    usePanelStore.setState({
      panelsById: {
        a: makeAgent("a"),
        b: { ...makeAgent("b"), location: "trash" } as PtyPanelData,
        c: makeAgent("c"),
      },
      panelIds: ["a", "b", "c"],
    });

    tryFleetBroadcastFromEditor("a", "rm -rf /tmp", vi.fn());
    await flush();
    await flush();

    const submittedIds = submitMock.mock.calls.map((call) => call[0]).sort();
    expect(submittedIds).toEqual(["a", "c"]);
  });
});

describe("tryFleetBroadcastFromEditor — the composer lets go only of a delivered draft (#14946)", () => {
  it("reports delivery when part of the fleet took the draft", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "b") throw new Error("EPIPE");
      if (id === "c") throw new Error("ENOSPC: disk full");
    });
    arm(["a", "b", "c"]);
    const onDelivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    await flush();
    expect(onDelivered).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft when every target was unreachable and got disarmed", async () => {
    submitMock.mockRejectedValue(new Error("EPIPE"));
    arm(["a", "b"]);
    const onDelivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    await flush();
    expect(useFleetArmingStore.getState().armedIds.size).toBe(0);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it("keeps the draft beside the retry banner when every target failed transiently", async () => {
    submitMock.mockRejectedValue(new Error("ENOSPC: disk full"));
    arm(["a", "b"]);
    const onDelivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    await flush();
    expect(onDelivered).not.toHaveBeenCalled();
    const failure = useFleetFailureStore.getState();
    expect(failure.payload).toBe("hello");
    expect([...failure.failedIds].sort()).toEqual(["a", "b"]);
  });

  it("keeps the draft when a cancel lands and nothing reached the fleet", async () => {
    arm(["a", "b"]);
    const pending: Array<() => void> = [];
    submitMock.mockImplementation(
      () => new Promise<void>((_resolve, reject) => pending.push(() => reject(new Error("EPIPE"))))
    );
    const onDelivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    try {
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      cancelActiveBroadcast();
    } finally {
      for (const fn of pending.splice(0)) fn();
    }
    for (let i = 0; i < 10; i += 1) await flush();
    expect(useAnnouncerStore.getState().polite?.msg).toMatch(/Broadcast cancelled/);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it("leaves the cleanup to a newer Enter that pre-empted the send", async () => {
    // The older run still reached its targets, but the composer has since
    // sent again: its draft is the newer send's to clear, not the older's.
    arm(["a", "b"]);
    const pending: Array<() => void> = [];
    submitMock.mockImplementation(() => new Promise<void>((resolve) => pending.push(resolve)));
    const first = vi.fn();
    const second = vi.fn();
    try {
      tryFleetBroadcastFromEditor("a", "hello", first);
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      tryFleetBroadcastFromEditor("a", "hello again", second);
      await vi.waitFor(() => expect(pending).toHaveLength(4));
    } finally {
      for (const resolve of pending.splice(0)) resolve();
    }
    for (let i = 0; i < 10; i += 1) await flush();
    expect(submitMock).toHaveBeenCalledWith("a", "hello");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft when every target dropped out of the fleet before dispatch", async () => {
    arm(["a", "b"]);
    // Enter sees the fleet; by the dispatch-time re-read it has gone.
    let reads = 0;
    targetReads.resolve = (actual) => (reads++ === 0 ? actual() : []);
    const onDelivered = vi.fn();
    expect(tryFleetBroadcastFromEditor("a", "hello", onDelivered)).toBe(true);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
    expect(useAnnouncerStore.getState().polite?.msg).toMatch(/no eligible targets/i);
    expect(onDelivered).not.toHaveBeenCalled();
  });

  it("keeps the draft when no target can take the draft at dispatch", async () => {
    arm(["a", "b"]);
    targetReads.filterEligible = () => [];
    const onDelivered = vi.fn();
    expect(tryFleetBroadcastFromEditor("a", "hello", onDelivered)).toBe(true);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
    expect(onDelivered).not.toHaveBeenCalled();
  });
});

describe("tryFleetBroadcastFromEditor — a send on its way holds a cached view (#18161)", () => {
  beforeEach(async () => {
    // Counted across the whole view: a send an earlier test left waiting isn't this one's.
    const { _resetComposerSendsForTesting } = await import("@/lib/composerSendsInFlight");
    _resetComposerSendsForTesting();
  });

  it("counts as a composer send until delivery has cleared the draft", async () => {
    const { composerSendsInFlight } = await import("@/lib/composerSendsInFlight");
    const landings: Array<() => void> = [];
    submitMock.mockImplementation(() => new Promise<void>((resolve) => landings.push(resolve)));
    arm(["a", "b"]);
    let inFlightAtDelivery: boolean | null = null;
    tryFleetBroadcastFromEditor("a", "hello", () => {
      inFlightAtDelivery = composerSendsInFlight();
    });

    expect(composerSendsInFlight()).toBe(true);
    await vi.waitFor(() => expect(landings).toHaveLength(2));
    for (const land of landings) land();
    await vi.waitFor(() => expect(composerSendsInFlight()).toBe(false));
    expect(inFlightAtDelivery).toBe(true);
  });

  it("settles when no target remains at dispatch", async () => {
    const { composerSendsInFlight } = await import("@/lib/composerSendsInFlight");
    arm(["a", "b"]);
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    useFleetArmingStore.setState({ armedIds: new Set<string>(), armOrder: [], armOrderById: {} });

    await flush();
    expect(composerSendsInFlight()).toBe(false);
  });
});

describe("tryFleetBroadcastFromEditor — locked panes (#14964)", () => {
  function lock(id: string, isInputLocked: boolean): void {
    usePanelStore.setState((s) => ({
      panelsById: { ...s.panelsById, [id]: { ...makeAgent(id), isInputLocked } as PtyPanelData },
    }));
  }

  it("submits to every armed peer except a locked one, which stays armed", async () => {
    arm(["a", "b", "c"]);
    lock("b", true);

    expect(tryFleetBroadcastFromEditor("a", "hello", vi.fn())).toBe(true);
    await flush();
    await flush();

    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "c"]);
    expect(useFleetArmingStore.getState().armedIds.has("b")).toBe(true);
  });

  it("makes a pane a recipient again once it's unlocked while still armed", async () => {
    arm(["a", "b", "c"]);
    lock("b", true);
    tryFleetBroadcastFromEditor("a", "first", vi.fn());
    await flush();
    await flush();
    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "c"]);

    submitMock.mockClear();
    lock("b", false);
    expect(tryFleetBroadcastFromEditor("a", "second", vi.fn())).toBe(true);
    await flush();
    await flush();

    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "b", "c"]);
  });

  it("sends only to the origin when its only peer is locked, honouring its skip", async () => {
    arm(["a", "b"]);
    lock("b", true);

    expect(tryFleetBroadcastFromEditor("a", "hello", vi.fn())).toBe(true);
    await flush();
    await flush();
    expect(submitMock.mock.calls.map((call) => call[0])).toEqual(["a"]);

    submitMock.mockClear();
    useFleetTargetOverridesStore.getState().setSkipped("a", true);
    expect(tryFleetBroadcastFromEditor("a", "hello", vi.fn())).toBe(true);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("leaves a locked pane out of the ribbon's own send and restores it once unlocked", async () => {
    arm(["a", "b", "c"]);
    lock("c", true);

    expect(await sendDraftToFleet("hello")).toBe(true);
    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "b"]);

    submitMock.mockClear();
    lock("c", false);
    expect(await sendDraftToFleet("hello")).toBe(true);
    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "b", "c"]);

    submitMock.mockClear();
    lock("b", true);
    lock("c", true);
    expect(await sendDraftToFleet("hello")).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("sends the ribbon's text untouched and refuses whitespace-only input", async () => {
    arm(["a", "b"]);

    expect(await sendDraftToFleet("    indented()\n")).toBe(true);
    expect(submitMock.mock.calls.map((call) => call[1])).toEqual([
      "    indented()\n",
      "    indented()\n",
    ]);

    submitMock.mockClear();
    expect(await sendDraftToFleet(" \n\t ")).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("keeps the failure dot of a pane locked while a large broadcast runs", async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `p${i}`);
    arm(ids);
    const lateId = ids[6]!;
    useFleetFailureStore.getState().recordFailure("earlier", [lateId]);
    submitMock.mockImplementation(async (id) => {
      if (id === ids[0]) lock(lateId, true);
    });

    expect(await sendDraftToFleet("x".repeat(120_000))).toBe(true);

    expect(submitMock.mock.calls.map((call) => call[0])).not.toContain(lateId);
    expect(useFleetFailureStore.getState().failedIds.has(lateId)).toBe(true);
  });

  it("never fans out from a locked origin", async () => {
    arm(["a", "b", "c"]);
    lock("a", true);

    expect(tryFleetBroadcastFromEditor("a", "hello", vi.fn())).toBe(false);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
  });
});

describe("cancelActiveBroadcast", () => {
  it("aborts the in-flight controller so the run finalizes as cancelled", async () => {
    arm(["a", "b", "c"]);

    // Hold each submit open until we explicitly resolve it. Cancelling
    // while submits are parked guarantees the executor sees signal.aborted
    // when the non-batched allSettled finally resolves.
    const pending: Array<() => void> = [];
    submitMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          pending.push(resolve);
        })
    );

    const onSent = vi.fn();
    const consumed = tryFleetBroadcastFromEditor("a", "hello", onSent);
    expect(consumed).toBe(true);

    // Yield until the submits are in-flight.
    while (pending.length === 0) await flush();

    cancelActiveBroadcast();
    expect(useFleetBroadcastProgressStore.getState().cancelled).toBe(true);

    // Resolve the parked submits so allSettled completes; the executor
    // then evaluates signal.aborted and returns a cancelled result.
    for (const resolve of pending) resolve();
    pending.length = 0;
    for (let i = 0; i < 10; i += 1) await flush();

    expect(useFleetBroadcastProgressStore.getState().isActive).toBe(false);
    expect(useAnnouncerStore.getState().polite?.msg).toMatch(/Broadcast cancelled/);
    expect(onSent).toHaveBeenCalled();
  });
});

describe("tryFleetBroadcastFromEditor — per-target overrides and skips (#8691)", () => {
  it("threads payload overrides into executeFleetBroadcast", async () => {
    arm(["a", "b", "c"]);
    useFleetTargetOverridesStore.getState().setPayloadOverride("b", "custom for b");

    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();

    expect(submitMock).toHaveBeenCalledWith("a", "hello");
    expect(submitMock).toHaveBeenCalledWith("b", "custom for b");
    expect(submitMock).toHaveBeenCalledWith("c", "hello");
  });

  it("excludes skipped targets from the broadcast", async () => {
    arm(["a", "b", "c"]);
    useFleetTargetOverridesStore.getState().setSkipped("c", true);

    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();

    expect(submitMock).toHaveBeenCalledWith("a", "hello");
    expect(submitMock).toHaveBeenCalledWith("b", "hello");
    expect(submitMock).not.toHaveBeenCalledWith("c", expect.anything());
  });

  it("returns true and skips dispatch when every armed target is skipped", async () => {
    arm(["a", "b"]);
    useFleetTargetOverridesStore.getState().setSkipped("a", true);
    useFleetTargetOverridesStore.getState().setSkipped("b", true);
    const onDelivered = vi.fn();
    const consumed = tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    expect(consumed).toBe(true);
    await flush();
    expect(submitMock).not.toHaveBeenCalled();
    // Nothing went out, so the composer keeps the draft (#14946).
    expect(onDelivered).not.toHaveBeenCalled();
    expect(useAnnouncerStore.getState().polite?.msg).toMatch(/all targets/i);
  });

  it("submits the snapshot — overrides cleared mid-send are ignored", async () => {
    // Regression (#8691, #9722): the broadcast snapshots overrides at
    // Enter-press time. A popover-close effect that clears the overrides
    // store while the async fan-out is in flight must not change what the
    // user already committed — the snapshot is the source of truth.
    arm(["a", "b", "c"]);
    useFleetTargetOverridesStore.getState().setPayloadOverride("b", "reviewed");
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());

    // Simulate the popover-close clear racing the in-flight broadcast.
    useFleetTargetOverridesStore.getState().clear();

    await flush();
    await flush();

    // The submission must use the snapshot ("reviewed"), not the cleared
    // live store ("hello" — the default).
    expect(submitMock).toHaveBeenCalledWith("b", "reviewed");
  });

  describe("edits made for the next draft while a send is out (#17518)", () => {
    /** Holds every submit until released: the oldest `count`, or the newest. */
    function holdSubmits(): {
      held: () => number;
      release: (count: number) => void;
      releaseNewest: (count: number) => void;
    } {
      const pending: Array<() => void> = [];
      submitMock.mockImplementation(() => new Promise<void>((resolve) => pending.push(resolve)));
      return {
        held: () => pending.length,
        release: (count) => {
          for (const resolve of pending.splice(0, count)) resolve();
        },
        releaseNewest: (count) => {
          for (const resolve of pending.splice(-count)) resolve();
        },
      };
    }

    async function settle(): Promise<void> {
      for (let i = 0; i < 10; i += 1) await flush();
    }

    /** Sends the next draft with every submit landing at once, and returns who got what. */
    async function sendNext(): Promise<Array<[string, string]>> {
      submitMock.mockReset();
      submitMock.mockResolvedValue(undefined);
      tryFleetBroadcastFromEditor("a", "next", vi.fn());
      await settle();
      return submitMock.mock.calls.map(([id, text]) => [id, text]);
    }

    it("keeps a new edit to a recipient the send already rewrote", async () => {
      arm(["a", "b"]);
      const submits = holdSubmits();
      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "for this send");
      const delivered = vi.fn();
      tryFleetBroadcastFromEditor("a", "hello", delivered);
      await vi.waitFor(() => expect(submits.held()).toBe(2));

      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "for the next send");
      submits.release(2);
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));

      expect(submitMock).toHaveBeenCalledWith("b", "for this send");
      expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({
        b: "for the next send",
      });
      expect(await sendNext()).toContainEqual(["b", "for the next send"]);
    });

    it("keeps a recipient excluded while the send is out, and consumes the send's own edits", async () => {
      arm(["a", "b", "c"]);
      const submits = holdSubmits();
      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "for this send");
      const delivered = vi.fn();
      tryFleetBroadcastFromEditor("a", "hello", delivered);
      await vi.waitFor(() => expect(submits.held()).toBe(3));

      useFleetTargetOverridesStore.getState().setSkipped("c", true);
      submits.release(3);
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));

      expect(submitMock).toHaveBeenCalledWith("c", "hello");
      const state = useFleetTargetOverridesStore.getState();
      expect([...state.skippedIds]).toEqual(["c"]);
      expect(state.payloadOverrides).toEqual({});
      expect(await sendNext()).toEqual([
        ["a", "next"],
        ["b", "next"],
      ]);
    });

    it("keeps a recipient excluded again after being let back in while the send is out", async () => {
      arm(["a", "b", "c"]);
      const submits = holdSubmits();
      useFleetTargetOverridesStore.getState().setSkipped("c", true);
      const delivered = vi.fn();
      tryFleetBroadcastFromEditor("a", "hello", delivered);
      await vi.waitFor(() => expect(submits.held()).toBe(2));

      useFleetTargetOverridesStore.getState().setSkipped("c", false);
      useFleetTargetOverridesStore.getState().setSkipped("c", true);
      submits.release(2);
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));

      expect(submitMock).not.toHaveBeenCalledWith("c", "hello");
      expect(useFleetTargetOverridesStore.getState().skippedIds.has("c")).toBe(true);
      expect((await sendNext()).map(([id]) => id)).toEqual(["a", "b"]);
    });

    it("keeps an edit made after a newer send settled when the older one settles last", async () => {
      arm(["a", "b"]);
      const submits = holdSubmits();
      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "shared");
      tryFleetBroadcastFromEditor("a", "first", vi.fn());
      await vi.waitFor(() => expect(submits.held()).toBe(2));
      const newerDelivered = vi.fn();
      tryFleetBroadcastFromEditor("a", "second", newerDelivered);
      await vi.waitFor(() => expect(submits.held()).toBe(4));

      // The newer send settles first and lets go of the edit both sends took.
      submits.releaseNewest(2);
      await vi.waitFor(() => expect(newerDelivered).toHaveBeenCalledTimes(1));
      expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({});

      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "shared");
      submits.release(2);
      // The pre-empted send reports itself cancelled just before it consumes.
      await vi.waitFor(() =>
        expect(useAnnouncerStore.getState().polite?.msg).toMatch(/^Broadcast cancelled/)
      );

      expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({ b: "shared" });
    });

    it("lets an older send settling first consume what it took while a newer one is out", async () => {
      arm(["a", "b"]);
      const submits = holdSubmits();
      useFleetTargetOverridesStore.getState().setPayloadOverride("b", "shared");
      tryFleetBroadcastFromEditor("a", "first", vi.fn());
      await vi.waitFor(() => expect(submits.held()).toBe(2));
      const newerDelivered = vi.fn();
      tryFleetBroadcastFromEditor("a", "second", newerDelivered);
      await vi.waitFor(() => expect(submits.held()).toBe(4));
      expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({ b: "shared" });

      submits.release(2);
      await vi.waitFor(() =>
        expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({})
      );
      // The newer send already holds its own copy of the edit.
      expect(submitMock.mock.calls.filter(([id]) => id === "b")).toEqual([
        ["b", "shared"],
        ["b", "shared"],
      ]);
      submits.release(2);
      await vi.waitFor(() => expect(newerDelivered).toHaveBeenCalledTimes(1));
    });
  });

  it("consumes the send's overrides and exclusions once it settles", async () => {
    arm(["a", "b", "c"]);
    const pending: Array<() => void> = [];
    submitMock.mockImplementation(() => new Promise<void>((resolve) => pending.push(resolve)));
    useFleetTargetOverridesStore.getState().setPayloadOverride("b", "x");
    useFleetTargetOverridesStore.getState().setSkipped("c", true);
    const delivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", delivered);
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    expect(submitMock).toHaveBeenCalledWith("b", "x");
    expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({ b: "x" });
    expect([...useFleetTargetOverridesStore.getState().skippedIds]).toEqual(["c"]);

    // One write landing doesn't settle the send.
    pending.shift()!();
    for (let i = 0; i < 10; i += 1) await flush();
    expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({ b: "x" });
    expect([...useFleetTargetOverridesStore.getState().skippedIds]).toEqual(["c"]);

    for (const resolve of pending.splice(0)) resolve();
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));
    expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({});
    expect(useFleetTargetOverridesStore.getState().skippedIds.size).toBe(0);
  });

  it("clears overrides but keeps the draft when all initial targets are skipped", () => {
    arm(["a", "b"]);
    useFleetTargetOverridesStore.getState().setPayloadOverride("a", "x");
    useFleetTargetOverridesStore.getState().setSkipped("a", true);
    useFleetTargetOverridesStore.getState().setSkipped("b", true);
    const onDelivered = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onDelivered);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(useFleetTargetOverridesStore.getState().payloadOverrides).toEqual({});
    expect(useFleetTargetOverridesStore.getState().skippedIds.size).toBe(0);
  });

  it("fans out cleanly with a stale override left for a disarmed terminal", async () => {
    // A user could leave a stale override for a terminal that later
    // disarmed — it must not affect the broadcast to the remaining fleet.
    useFleetTargetOverridesStore.getState().setPayloadOverride("ghost", "stale");
    arm(["a", "b"]);
    const onSent = vi.fn();
    tryFleetBroadcastFromEditor("a", "hello", onSent);
    await flush();
    expect(submitMock).toHaveBeenCalledTimes(2);
    expect(onSent).toHaveBeenCalled();
  });

  it("re-includes a disarmed-then-rearmed pane once pruning is wired (#9973)", async () => {
    // Exact regression: skip "b", disarm it while the drafting popover is
    // open, then re-arm it before Enter. Without the pruning subscription the
    // stale `skippedIds` entry survives and the snapshot at Enter-press
    // silently excludes "b" forever. With pruning wired, disarm clears the
    // skip so the re-armed pane receives the broadcast.
    arm(["a", "b"]);
    const unsub = subscribeFleetTargetOverridesPruning();
    try {
      useFleetTargetOverridesStore.getState().setSkipped("b", true);
      useFleetArmingStore.getState().disarmId("b");
      useFleetArmingStore.getState().armId("b");

      expect(useFleetTargetOverridesStore.getState().skippedIds.has("b")).toBe(false);

      tryFleetBroadcastFromEditor("a", "hello", vi.fn());
      await flush();
      await flush();

      expect(submitMock).toHaveBeenCalledWith("a", "hello");
      expect(submitMock).toHaveBeenCalledWith("b", "hello");
    } finally {
      unsub();
    }
  });
});

describe("tryFleetBroadcastFromEditor — supervised run integration (#10930)", () => {
  it("records a supervised run and appends run history once it settles", async () => {
    // makeAgent seeds agentState "idle", so every sent target settles on the
    // immediate post-submission reconcile — the run finalizes as completed
    // and the durable history append fires without a watcher subscription.
    arm(["a", "b"]);
    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await flush();
    await flush();

    const run = useFleetRunStore.getState().run!;
    expect(run.status).toBe("completed");
    expect(run.targets.map((t) => t.submission)).toEqual(["sent", "sent"]);

    const appendMock = window.electron.runHistory.append as ReturnType<typeof vi.fn>;
    expect(appendMock).toHaveBeenCalledTimes(1);
    const record = appendMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(record).toMatchObject({
      kind: "fleet",
      status: "completed",
      runId: run.runId,
      draftPreview: "hello",
      targetCount: 2,
      successCount: 2,
      failureCount: 0,
      cancelled: false,
    });
  });

  it("classifies submission failures on the run's targets", async () => {
    submitMock.mockImplementation(async (id) => {
      if (id === "dead") throw new Error("EPIPE");
      if (id === "slow") throw new Error("ENOSPC");
    });
    arm(["alive", "dead", "slow"]);
    tryFleetBroadcastFromEditor("alive", "hello", vi.fn());
    await flush();
    await flush();

    const run = useFleetRunStore.getState().run!;
    const byId = new Map(run.targets.map((t) => [t.terminalId, t]));
    expect(byId.get("alive")!.submission).toBe("sent");
    expect(byId.get("dead")!.failureKind).toBe("permanent");
    expect(byId.get("slow")!.failureKind).toBe("transient");
  });

  it("finalizes the run as cancelled with skipped targets on mid-run cancel", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `t${i}`);
    const agents = ids.map((id) => makeAgent(id));
    const panelsById: Record<string, PtyPanelData> = {};
    for (const a of agents) panelsById[a.id] = a;
    usePanelStore.setState({ panelsById, panelIds: ids });
    useFleetArmingStore.getState().armIds(ids);

    let batchCount = 0;
    const origAdvance = useFleetBroadcastProgressStore.getState().advance;
    useFleetBroadcastProgressStore.setState({
      advance: (b, f) => {
        batchCount += 1;
        origAdvance(b, f);
        if (batchCount === 1) cancelActiveBroadcast();
      },
    });
    try {
      tryFleetBroadcastFromEditor(ids[0]!, "x".repeat(120_000), vi.fn());
      for (let i = 0; i < 20; i += 1) await flush();

      const run = useFleetRunStore.getState().run!;
      expect(run.status).toBe("cancelled");
      const skipped = run.targets.filter((t) => t.submission === "skipped");
      expect(skipped).toHaveLength(7);
      const record = (window.electron.runHistory.append as ReturnType<typeof vi.fn>).mock
        .calls[0]![0] as Record<string, unknown>;
      expect(record.status).toBe("cancelled");
      expect(record.cancelled).toBe(true);
    } finally {
      useFleetBroadcastProgressStore.setState({ advance: origAdvance });
    }
  });
});

describe("tryFleetBroadcastFromEditor — context tokens (#14953)", () => {
  it("hands every agent, the one typed in included, its own diff instead of the token", async () => {
    arm(["a", "b", "c"]);
    for (const id of ["a", "b", "c"]) {
      usePanelStore.setState((state) => ({
        panelsById: { ...state.panelsById, [id]: { ...makeAgent(id), cwd: `/wt/${id}` } },
      }));
    }
    const getWorkingDiff = vi.fn(async (cwd: string) => `diff --git ${cwd}`);
    Object.assign(window.electron, { git: { getWorkingDiff } });

    const onSent = vi.fn();
    expect(tryFleetBroadcastFromEditor("a", "Review @diff", onSent)).toBe(true);
    await vi.waitFor(() => expect(submitMock).toHaveBeenCalledTimes(3));

    const sent = new Map(submitMock.mock.calls.map(([id, payload]) => [id, payload]));
    for (const id of ["a", "b", "c"]) {
      expect(sent.get(id)).toContain(`diff --git /wt/${id}`);
      expect(sent.get(id)).not.toContain("@diff");
    }
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
  });
});

describe("tryFleetBroadcastFromEditor — image chips (#15600)", () => {
  const IMAGE = "/tmp/daintree/shot.png";

  it("keeps the images, and each failed pane's own text, for the retry", async () => {
    arm(["a", "b", "c"]);
    submitWithImagesMock.mockRejectedValue(new Error("ENOSPC: disk full"));
    submitMock.mockRejectedValue(new Error("ENOSPC: disk full"));
    useFleetTargetOverridesStore.getState().setPayloadOverride("b", "described in words");
    const images = [IMAGE];

    expect(tryFleetBroadcastFromEditor("a", `see ${IMAGE}`, vi.fn(), undefined, images)).toBe(true);
    // What the composer reads afterwards can't change what this send carries.
    images.length = 0;
    await vi.waitFor(() => expect(useFleetFailureStore.getState().failedIds.size).toBe(3));

    expect(submitWithImagesMock.mock.calls.map(([id, , paths]) => [id, paths]).sort()).toEqual([
      ["a", [IMAGE]],
      ["c", [IMAGE]],
    ]);
    expect(submitMock.mock.calls).toEqual([["b", "described in words"]]);
    const failure = useFleetFailureStore.getState();
    expect(failure.payload).toBe(`see ${IMAGE}`);
    expect(failure.imagePaths).toEqual([IMAGE]);
    expect(failure.perTargetOverrides).toEqual({ b: "described in words" });
  });

  it("replaces an earlier failure's images with a text-only send's nothing", async () => {
    arm(["a", "b"]);
    useFleetFailureStore.getState().recordFailure(`see ${IMAGE}`, ["a"], 0, {
      imagePaths: [IMAGE],
    });
    submitMock.mockRejectedValue(new Error("ENOSPC: disk full"));

    expect(tryFleetBroadcastFromEditor("a", "plain words", vi.fn())).toBe(true);
    await vi.waitFor(() => expect(useFleetFailureStore.getState().payload).toBe("plain words"));
    expect(useFleetFailureStore.getState().imagePaths).toEqual([]);
  });
});

describe("a send in progress when its fleet changes (#15560)", () => {
  const originalAdvance = useFleetBroadcastProgressStore.getState().advance;

  afterEach(() => {
    useFleetBroadcastProgressStore.setState({ advance: originalAdvance });
    useFleetArmingStore.setState({ crossHostTargets: [] });
  });

  /** Arms panes with their own worktrees and holds each `@diff` read until released. */
  function armHoldingDiffs(ids: string[]): { requested: () => number; release: () => void } {
    arm(ids);
    usePanelStore.setState((state) => ({
      panelsById: Object.fromEntries(
        ids.map((id) => [id, { ...state.panelsById[id]!, cwd: `/wt/${id}` }])
      ),
    }));
    const waiting: Array<() => void> = [];
    const getWorkingDiff = vi.fn(
      (cwd: string) => new Promise<string>((resolve) => waiting.push(() => resolve(`diff ${cwd}`)))
    );
    Object.assign(window.electron, { git: { getWorkingDiff } });
    return {
      requested: () => waiting.length,
      release: () => {
        for (const answer of waiting.splice(0)) answer();
      },
    };
  }

  function afterFirstBatch(change: () => void): void {
    let batches = 0;
    useFleetBroadcastProgressStore.setState({
      advance: (size, failures) => {
        originalAdvance(size, failures);
        batches += 1;
        if (batches === 1) change();
      },
    });
  }

  it("withdraws the send when the fleet is exited while its context is read", async () => {
    const diffs = armHoldingDiffs(["a", "b"]);
    const onSent = vi.fn();
    expect(tryFleetBroadcastFromEditor("a", "Review @diff", onSent)).toBe(true);
    await vi.waitFor(() => expect(diffs.requested()).toBe(2));

    useFleetArmingStore.getState().clear();
    expect(useFleetBroadcastProgressStore.getState().cancelled).toBe(true);
    diffs.release();

    await vi.waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe(
        "Broadcast cancelled — 2 terminals skipped"
      )
    );
    expect(submitMock).not.toHaveBeenCalled();
    expect(onSent).not.toHaveBeenCalled();
  });

  it("plays no sound and does not flash when every target stopped taking sends before dispatch", async () => {
    const diffs = armHoldingDiffs(["a", "b"]);
    const before = useFleetArmingStore.getState().broadcastSignal;
    expect(tryFleetBroadcastFromEditor("a", "Review @diff", vi.fn())).toBe(true);
    await vi.waitFor(() => expect(diffs.requested()).toBe(2));

    usePanelStore.setState((state) => ({
      panelsById: Object.fromEntries(
        ["a", "b"].map((id) => [id, { ...state.panelsById[id]!, hasPty: false }])
      ),
    }));
    diffs.release();

    await vi.waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe(
        "Broadcast not sent — 2 terminals skipped"
      )
    );
    expect(submitMock).not.toHaveBeenCalled();
    expect(window.electron.notification.playUiEvent).not.toHaveBeenCalled();
    expect(useFleetArmingStore.getState().broadcastSignal).toBe(before);
  });

  it("stops the batches still to go when the fleet's panes are trashed, as Cancel does", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `t${i}`);
    arm(ids);
    afterFirstBatch(() => {
      usePanelStore.setState((state) => ({
        panelsById: Object.fromEntries(
          Object.entries(state.panelsById).map(([id, panel]) => [
            id,
            { ...panel, location: "trash" },
          ])
        ),
      }));
      useFleetArmingStore.getState().clear();
    });

    const result = await runManagedFleetBroadcast("x".repeat(120_000), ids);

    expect(result.cancelled).toBe(true);
    expect(result.successCount).toBe(5);
    expect(result.failureCount).toBe(0);
    expect(result.skippedCount).toBe(7);
    expect(submitMock.mock.calls.map((call) => call[0])).toEqual(ids.slice(0, 5));
    expect(useFleetBroadcastProgressStore.getState()).toMatchObject({
      isActive: false,
      cancelled: true,
    });
  });

  it("keeps sending to the rest when one pane is disarmed, and says it was skipped", async () => {
    const diffs = armHoldingDiffs(["a", "b", "c"]);
    const onSent = vi.fn();
    tryFleetBroadcastFromEditor("a", "Review @diff", onSent);
    await vi.waitFor(() => expect(diffs.requested()).toBe(3));

    useFleetArmingStore.getState().disarmId("c");
    diffs.release();

    await vi.waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe(
        "Broadcast sent to 2 terminals, 1 terminal skipped"
      )
    );
    expect(submitMock.mock.calls.map((call) => call[0]).sort()).toEqual(["a", "b"]);
    expect(useFleetBroadcastProgressStore.getState().cancelled).toBe(false);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it("keeps sending to an agent on another host when the last pane here leaves", async () => {
    const remote = crossHostTargetKey("host-2", "r1");
    const diffs = armHoldingDiffs(["a"]);
    useFleetArmingStore.setState({
      crossHostTargets: [
        { key: remote, hostId: "host-2", hostName: "Studio", terminalId: "r1", title: "r1" },
      ],
    });
    const submitFleet = vi.fn().mockResolvedValue(undefined);
    Object.assign(window.electron, { hostMetrics: { submitFleet } });

    const sending = runManagedFleetBroadcast("Review @diff", ["a", remote], { [remote]: "hello" });
    await vi.waitFor(() => expect(diffs.requested()).toBe(1));
    useFleetArmingStore.getState().disarmId("a");
    diffs.release();
    const result = await sending;

    expect(result.cancelled).toBe(false);
    expect(result.skippedCount).toBe(1);
    expect(submitMock).not.toHaveBeenCalled();
    expect(submitFleet).toHaveBeenCalledWith(
      expect.objectContaining({ terminalId: "r1", text: "hello" })
    );
  });

  it("withdraws a send whose fleet is already empty when it starts", async () => {
    arm(["a", "b"]);
    useFleetArmingStore.getState().clear();

    const result = await runManagedFleetBroadcast("hello", ["a", "b"]);

    expect(result.cancelled).toBe(true);
    expect(result.skippedCount).toBe(2);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("doesn't keep a retryable failure for a pane disarmed while its submit was out", async () => {
    arm(["a", "b", "c"]);
    let refuse!: () => void;
    submitMock.mockImplementation((id) =>
      id === "c"
        ? new Promise<void>((_resolve, reject) => {
            refuse = () => reject(new Error("ENOSPC: disk full"));
          })
        : Promise.resolve()
    );

    tryFleetBroadcastFromEditor("a", "hello", vi.fn());
    await vi.waitFor(() => expect(submitMock).toHaveBeenCalledTimes(3));
    useFleetArmingStore.getState().disarmId("c");
    refuse();

    await vi.waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe("Broadcast sent to 2 — 1 failed")
    );
    expect(useFleetFailureStore.getState().failedIds.size).toBe(0);
  });

  it("says how many were skipped beside the ones that failed", async () => {
    const diffs = armHoldingDiffs(["a", "b", "c"]);
    submitMock.mockImplementation(async (id) => {
      if (id === "b") throw new Error("ENOSPC: disk full");
    });
    tryFleetBroadcastFromEditor("a", "Review @diff", vi.fn());
    await vi.waitFor(() => expect(diffs.requested()).toBe(3));

    useFleetArmingStore.getState().disarmId("c");
    diffs.release();

    await vi.waitFor(() =>
      expect(useAnnouncerStore.getState().polite?.msg).toBe(
        "Broadcast sent to 1 — 1 failed, 1 terminal skipped"
      )
    );
    expect([...useFleetFailureStore.getState().failedIds]).toEqual(["b"]);
  });

  describe("how long it watches the fleet", () => {
    /** How many of the arming store's subscriptions are live. */
    function countSubscriptions(): () => number {
      const subscribe = useFleetArmingStore.subscribe;
      let live = 0;
      vi.spyOn(useFleetArmingStore, "subscribe").mockImplementation((listener) => {
        const unsubscribe = subscribe(listener);
        live += 1;
        let done = false;
        return () => {
          if (!done) live -= 1;
          done = true;
          unsubscribe();
        };
      });
      return () => live;
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("stops once the send has gone out", async () => {
      arm(["a", "b"]);
      const live = countSubscriptions();
      const sending = runManagedFleetBroadcast("hello", ["a", "b"]);
      expect(live()).toBe(1);

      expect((await sending).successCount).toBe(2);

      expect(live()).toBe(0);
    });

    it("stops as soon as the send is cancelled, before its submits settle", async () => {
      arm(["a", "b"]);
      const inFlight: Array<() => void> = [];
      submitMock.mockImplementation(() => new Promise<void>((resolve) => inFlight.push(resolve)));
      const live = countSubscriptions();
      const sending = runManagedFleetBroadcast("hello", ["a", "b"]);
      expect(inFlight).toHaveLength(2);

      cancelActiveBroadcast();
      expect(live()).toBe(0);

      for (const land of inFlight.splice(0)) land();
      expect((await sending).cancelled).toBe(true);
    });
  });
});
