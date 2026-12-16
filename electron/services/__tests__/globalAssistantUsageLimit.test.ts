import { describe, expect, it } from "vitest";
import {
  HAND_COORDINATION_TOAST_CHANNEL,
  LIMIT_BANNER_REPORT_GAP_MS,
  watchGlobalAssistantUsageLimits,
  type GlobalAssistantStateChange,
  type GlobalAssistantUsageLimitDeps,
} from "../globalAssistantUsageLimit.js";
import type { GlobalAssistantSlot } from "../../../shared/config/globalAssistantSessions.js";
import type { MainProcessToastPayload } from "../../../shared/types/ipc/maps.js";
import type { HelpAssistantCoordinatorUsageLimit } from "../../../shared/types/ipc/api.js";

type RunRef = { sessionId: string; terminalId: string };

/** Three sessions, each running on `t-<slot>` as `s-<slot>`, Session 1 coordinating. */
function harness(behavior: HelpAssistantCoordinatorUsageLimit = "hand-over") {
  const runs = new Map<GlobalAssistantSlot, RunRef>([
    [0, { sessionId: "s-0", terminalId: "t-0" }],
    [1, { sessionId: "s-1", terminalId: "t-1" }],
    [2, { sessionId: "s-2", terminalId: "t-2" }],
  ]);
  const state = {
    coordinator: 0 as GlobalAssistantSlot,
    behavior,
    /** Holds every hand-over until released, so a change can land while it waits. */
    gate: null as Promise<void> | null,
    now: 1_000_000,
  };
  const toasts: MainProcessToastPayload[] = [];
  const handOvers: Array<{ slot: GlobalAssistantSlot; sessionId: string }> = [];
  let banner: ((terminalId: string) => void) | null = null;
  let changed: ((change: GlobalAssistantStateChange) => void) | null = null;
  let lost: ((terminalId: string) => void) | null = null;

  const successorSlot = (slot: GlobalAssistantSlot, usable: (run: RunRef) => boolean) =>
    ([0, 1, 2] as const).find((at) => {
      const run = runs.get(at);
      return at !== slot && run !== undefined && usable(run);
    }) ?? null;

  const deps: GlobalAssistantUsageLimitDeps = {
    sessionForTerminal: (terminalId) => {
      for (const [slot, run] of runs) {
        if (run.terminalId === terminalId) return { slot, sessionId: run.sessionId };
      }
      return null;
    },
    coordinatorSlot: () => state.coordinator,
    successorSlot,
    behavior: async () => state.behavior,
    handOver: async (slot, sessionId, stillLimited, usable) => {
      await state.gate;
      if (state.coordinator !== slot || runs.get(slot)?.sessionId !== sessionId) return null;
      if (!stillLimited()) return null;
      const to = successorSlot(slot, usable);
      if (to === null) return null;
      handOvers.push({ slot, sessionId });
      state.coordinator = to;
      return to;
    },
    notify: (toast) => toasts.push(toast),
    onRateLimitObserved: (listener) => {
      banner = listener;
      return () => (banner = null);
    },
    onStateChanged: (listener) => {
      changed = listener;
      return () => (changed = null);
    },
    onIncarnationLost: (listener) => {
      lost = listener;
      return () => (lost = null);
    },
    now: () => state.now,
  };
  const stop = watchGlobalAssistantUsageLimits(deps);
  const limitStop = (terminalId: string) => {
    banner?.(terminalId);
    changed?.({ terminalId, state: "waiting", trigger: "output", waitingReason: "error" });
  };
  return {
    runs,
    state,
    toasts,
    handOvers,
    stop,
    limitStop,
    banner: (terminalId: string) => banner?.(terminalId),
    change: (c: GlobalAssistantStateChange) => changed?.(c),
    lose: (terminalId: string) => lost?.(terminalId),
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

describe("watchGlobalAssistantUsageLimits (#18510)", () => {
  it("hands coordination to the next session when the coordinator stops on a usage limit", async () => {
    const h = harness("hand-over");
    h.limitStop("t-0");
    await h.settle();
    expect(h.handOvers).toEqual([{ slot: 0, sessionId: "s-0" }]);
    expect(h.state.coordinator).toBe(1);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toMatchObject({ type: "info", priority: "low" });
    expect(h.toasts[0]!.message).toContain("Session 2 now coordinates");
  });

  it("offers the hand-over, naming both sessions, when the person chose to be asked", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.state.coordinator).toBe(0);
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0]).toMatchObject({
      type: "warning",
      title: "Session 1 hit a usage limit",
      action: {
        label: "Hand to Session 2",
        ipcChannel: HAND_COORDINATION_TOAST_CHANNEL,
        data: "1",
      },
    });
  });

  it("reads the stop in either order, banner after the error wait too", async () => {
    const h = harness("hand-over");
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    await h.settle();
    expect(h.handOvers).toEqual([]);
    h.banner("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(1);
  });

  it("never acts on an error wait with no limit banner, such as an auth failure", async () => {
    const h = harness("hand-over");
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    h.banner("t-9");
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.toasts).toEqual([]);
  });

  it("leaves a session that doesn't coordinate alone", async () => {
    const h = harness("ask");
    h.limitStop("t-1");
    await h.settle();
    expect(h.toasts).toEqual([]);
    expect(h.state.coordinator).toBe(0);
  });

  it("acts once per stop: a repaint or a flap of the agent's state is not a second stop", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.banner("t-0");
    h.change({ terminalId: "t-0", state: "working", trigger: "output" });
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    await h.settle();
    expect(h.toasts).toHaveLength(1);
  });

  it("counts a new stop once the run takes a new turn from input", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.state.now += LIMIT_BANNER_REPORT_GAP_MS;
    h.change({ terminalId: "t-0", state: "working", trigger: "input" });
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    await h.settle();
    expect(h.toasts).toHaveLength(1);
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toHaveLength(2);
  });

  it("counts a retry that hits the same limit before the pane can report its banner again", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.state.now += LIMIT_BANNER_REPORT_GAP_MS - 1;
    h.change({ terminalId: "t-0", state: "working", trigger: "input" });
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    await h.settle();
    expect(h.toasts).toHaveLength(2);
  });

  it("forgets a sighting when the pty host loses the PTY, so a recovered run starts clean", async () => {
    const h = harness("hand-over");
    h.banner("t-0");
    h.lose("t-0");
    h.change({ terminalId: "t-0", state: "waiting", trigger: "output", waitingReason: "error" });
    await h.settle();
    expect(h.handOvers).toEqual([]);
  });

  it("skips a successor that is stopped on its own limit", async () => {
    const h = harness("hand-over");
    h.limitStop("t-1");
    await h.settle();
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(2);
  });

  it("does nothing when no other session can take over", async () => {
    const h = harness("ask");
    h.runs.delete(1);
    h.runs.delete(2);
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toEqual([]);
  });

  it("moves nothing when the run starts working again while the hand-over waits", async () => {
    const h = harness("hand-over");
    let release!: () => void;
    h.state.gate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.state.now += LIMIT_BANNER_REPORT_GAP_MS;
    h.change({ terminalId: "t-0", state: "working", trigger: "input" });
    release();
    await h.settle();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.state.coordinator).toBe(0);
    // No longer stopped, so nothing is offered either.
    expect(h.toasts).toEqual([]);
  });

  it("hears nothing once stopped", async () => {
    const h = harness("hand-over");
    h.stop();
    h.limitStop("t-0");
    await h.settle();
    expect(h.handOvers).toEqual([]);
  });
});
