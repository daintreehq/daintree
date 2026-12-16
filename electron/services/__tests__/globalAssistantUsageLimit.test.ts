import { describe, expect, it } from "vitest";
import {
  RECHECK_MS,
  WATCHED_BEFORE_SUCCESSION_MS,
  watchGlobalAssistantUsageLimits,
  type GlobalAssistantLimitStop,
  type GlobalAssistantUsageLimitDeps,
} from "../globalAssistantUsageLimit.js";
import type { GlobalAssistantSlot } from "../../../shared/config/globalAssistantSessions.js";
import type { AgentState, WaitingReason } from "../../../shared/types/agent.js";
import type { MainProcessToastPayload } from "../../../shared/types/ipc/maps.js";
import type { HelpAssistantCoordinatorUsageLimit } from "../../../shared/types/ipc/api.js";

type RunRef = { sessionId: string; terminalId: string };

/** Three sessions, each running on `t-<slot>` as `s-<slot>`, Session 1 coordinating. */
function harness(
  behavior: HelpAssistantCoordinatorUsageLimit = "hand-over",
  { failArming }: { failArming?: string } = {}
) {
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
    /** The registry refuses the move, as it does while a session starts or stops. */
    refuse: false,
    /** Terminals whose screen no longer shows the stop they reported. */
    hidden: new Set<string>(),
    /** Holds every screen check until released. */
    screenGate: null as Promise<void> | null,
    /** Terminals whose screen can't be read just now. */
    unreadable: new Set<string>(),
    /** A terminal whose arming throws. */
    failArming,
    now: 0,
    /** Whether any window is open to take a notice. */
    windows: true,
  };
  const toasts: MainProcessToastPayload[] = [];
  const handOvers: Array<{ slot: GlobalAssistantSlot; sessionId: string }> = [];
  const armed: string[] = [];
  const checked: GlobalAssistantLimitStop[] = [];
  const listeners = {
    runs: null as (() => void) | null,
    stopped: null as ((stop: GlobalAssistantLimitStop) => void) | null,
    state: null as
      | ((change: { terminalId: string; state: AgentState; waitingReason?: WaitingReason }) => void)
      | null,
    process: null as ((terminalId: string, started: boolean) => void) | null,
    timer: null as (() => void) | null,
  };

  const successorSlot = (slot: GlobalAssistantSlot, usable: (run: RunRef) => boolean) =>
    ([0, 1, 2] as const).find((at) => {
      const run = runs.get(at);
      return at !== slot && run !== undefined && usable(run);
    }) ?? null;

  const deps: GlobalAssistantUsageLimitDeps = {
    runs: () => [...runs].map(([slot, run]) => ({ slot, ...run })),
    armStopReports: (terminalId) => {
      if (terminalId === state.failArming) throw new Error("pty host gone");
      armed.push(terminalId);
    },
    stopShown: async (shown) => {
      checked.push(shown);
      await state.screenGate;
      if (state.unreadable.has(shown.terminalId)) return null;
      return !state.hidden.has(shown.terminalId);
    },
    every: (ms, fn) => {
      expect(ms).toBe(RECHECK_MS);
      listeners.timer = fn;
      return () => (listeners.timer = null);
    },
    now: () => state.now,
    coordinatorSlot: () => state.coordinator,
    successorSlot,
    behavior: () => state.behavior,
    handOver: async (slot, sessionId, stillStopped, usable) => {
      await state.gate;
      if (state.refuse) throw new Error("A global assistant session is starting or stopping.");
      if (state.coordinator !== slot || runs.get(slot)?.sessionId !== sessionId) return null;
      if (!stillStopped()) return null;
      const to = successorSlot(slot, usable);
      if (to === null) return null;
      handOvers.push({ slot, sessionId });
      state.coordinator = to;
      return to;
    },
    notify: async (toast) => {
      if (!state.windows) return false;
      toasts.push(toast);
      return true;
    },
    onRunsChanged: (listener) => {
      listeners.runs = listener;
      return () => (listeners.runs = null);
    },
    onLimitStopped: (listener) => {
      listeners.stopped = listener;
      return () => (listeners.stopped = null);
    },
    onStateChanged: (listener) => {
      listeners.state = listener;
      return () => (listeners.state = null);
    },
    onProcessChanged: (listener) => {
      listeners.process = listener;
      return () => (listeners.process = null);
    },
  };
  const watch = watchGlobalAssistantUsageLimits(deps);
  // Long enough watched to take the work.
  state.now = WATCHED_BEFORE_SUCCESSION_MS;
  return {
    runs,
    state,
    toasts,
    handOvers,
    armed,
    checked,
    stop: () => watch.dispose(),
    isLimited: (terminalId: string) => watch.isLimited(terminalId),
    mayTakeOver: (terminalId: string) => watch.mayTakeOver(terminalId),
    stillLimited: (terminalId: string) => watch.stillLimited(terminalId),
    limitStop: (terminalId: string, seq = 1, run = "r1") =>
      listeners.stopped?.({ terminalId, run, seq }),
    agent: (terminalId: string, agentState: AgentState, waitingReason?: WaitingReason) =>
      listeners.state?.({
        terminalId,
        state: agentState,
        ...(waitingReason ? { waitingReason } : {}),
      }),
    runsChanged: () => listeners.runs?.(),
    processChanged: (terminalId: string, started = true) =>
      listeners.process?.(terminalId, started),
    /** The periodic look. */
    tick: () => listeners.timer?.(),
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

const offerOf = (toast: MainProcessToastPayload | undefined): unknown => {
  const offer = toast?.coordinatorHandover;
  return offer ? { from: offer.from, to: offer.to } : null;
};

describe("watchGlobalAssistantUsageLimits (#18510)", () => {
  it("arms every running session's terminal once, a new run's too, and a respawned process again", () => {
    const h = harness();
    expect(h.armed).toEqual(["t-0", "t-1", "t-2"]);
    h.runsChanged();
    expect(h.armed).toHaveLength(3);
    h.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    h.runsChanged();
    expect(h.armed.at(-1)).toBe("t-1b");
    h.processChanged("t-0");
    expect(h.armed.at(-1)).toBe("t-0");
    expect(h.armed).toHaveLength(5);
  });

  it("hands coordination to the next session when the coordinator stops at a usage limit", async () => {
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
    const offer = h.toasts[0]!;
    expect(offer).toMatchObject({
      type: "warning",
      title: "Session 1 stopped at a usage limit",
    });
    expect(offer.action).toBeUndefined();
    // A toast the person sees, never an inbox-only row.
    expect(offer.priority).toBeUndefined();
    expect(offerOf(offer)).toEqual({ from: 0, to: 1 });
  });

  it("acts on nothing once the screen no longer shows the stop reported", async () => {
    for (const behavior of ["hand-over", "ask"] as const) {
      const h = harness(behavior);
      h.state.hidden.add("t-0");
      h.limitStop("t-0", 4, "r9");
      await h.settle();
      h.tick();
      await h.settle();
      // Read at every look, and never acted on while it reads as not shown.
      expect(h.checked).toEqual(Array(2).fill({ terminalId: "t-0", run: "r9", seq: 4 }));
      expect(h.isLimited("t-0")).toBe(false);
      expect(h.handOvers).toEqual([]);
      expect(h.toasts).toEqual([]);
      expect(h.state.coordinator).toBe(0);
    }
  });

  it("keeps a stop a read said no of, and acts once a later look shows it", async () => {
    const h = harness("hand-over");
    h.state.hidden.add("t-0");
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(0);
    // A repaint, say, that its readers took for no stop.
    h.state.hidden.clear();
    h.tick();
    await h.settle();
    expect(h.state.coordinator).toBe(1);
  });

  it("reads a screen it couldn't read again at the next look, and acts then", async () => {
    const h = harness("hand-over");
    h.state.unreadable.add("t-0");
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(0);
    h.state.unreadable.clear();
    h.tick();
    await h.settle();
    expect(h.state.coordinator).toBe(1);
  });

  it("hands on again when the session handed the work retries into its own limit's banner", async () => {
    const h = harness("hand-over");
    h.limitStop("t-1");
    h.agent("t-1", "working");
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(1);
    // Its retry ends on the banner it reported before: no new report comes.
    h.agent("t-1", "waiting", "error");
    await h.settle();
    expect(h.state.coordinator).toBe(2);
  });

  it("offers the next session once the one offered stops at its own limit", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
    h.limitStop("t-1");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });
    // The same offer is never made twice.
    h.tick();
    await h.settle();
    expect(h.toasts).toHaveLength(2);
  });

  it("offers a session once it has been watched long enough, at a later look", async () => {
    const h = harness("ask");
    h.runs.delete(2);
    h.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    h.runsChanged();
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toEqual([]);
    h.state.now += WATCHED_BEFORE_SUCCESSION_MS;
    h.tick();
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("offers the runs it was made for, so a click once either moved on hands nothing over", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts[0]!.coordinatorHandover).toEqual({
      from: 0,
      to: 1,
      fromSession: "s-0",
      toSession: "s-1",
    });
  });

  it("keeps a standby's reported stop as reported, never reading its screen", async () => {
    const h = harness("ask");
    h.limitStop("t-1");
    h.state.hidden.add("t-1");
    h.limitStop("t-0");
    await h.settle();
    expect(h.checked.map((stop) => stop.terminalId)).toEqual(["t-0"]);
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });
  });

  it("keeps a session whose stop read as gone out of the work until its agent works again", async () => {
    const h = harness("ask");
    h.state.hidden.add("t-1");
    h.limitStop("t-1");
    h.state.coordinator = 1;
    h.limitStop("t-1", 2);
    await h.settle();
    expect(h.toasts).toEqual([]);
    h.state.coordinator = 0;
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });
    h.agent("t-1", "working");
    h.runs.delete(2);
    await h.settle();
    h.tick();
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("forgets a stop taken back on an error once a read says no of it, so its session can take work", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.agent("t-0", "working");
    // An unrelated error later, with no limit banner on screen.
    h.state.hidden.add("t-0");
    h.agent("t-0", "waiting", "error");
    await h.settle();
    expect(h.mayTakeOver("t-0")).toBe(true);
    h.state.coordinator = 1;
    h.limitStop("t-1");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 1, to: 0 });
  });

  it("reads a standby's stop taken back on an error before choosing, and hands it the work once that reads as gone", async () => {
    const h = harness("hand-over");
    h.runs.delete(2);
    h.limitStop("t-1");
    h.agent("t-1", "working");
    h.state.hidden.add("t-1");
    h.agent("t-1", "waiting", "error");
    await h.settle();
    expect(h.mayTakeOver("t-1")).toBe(false);
    h.limitStop("t-0");
    await h.settle();
    // The standby read first, so the coordinator's own read is the last before the move.
    expect(h.checked.map((stop) => stop.terminalId)).toEqual(["t-1", "t-0"]);
    expect(h.state.coordinator).toBe(1);
  });

  it("keeps a standby's reported stop through a read, so a no there never hands it the work", async () => {
    const h = harness("ask");
    h.runs.delete(2);
    h.limitStop("t-1");
    h.state.hidden.add("t-1");
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toEqual([]);
    expect(h.checked.map((stop) => stop.terminalId)).toEqual(["t-0"]);
  });

  it("moves nothing once the stop's confirmation is gone while the hand-over waits", async () => {
    const h = harness("hand-over");
    let release!: () => void;
    h.state.gate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.state.hidden.add("t-0");
    expect(await h.stillLimited("t-0")).toBe(false);
    release();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.state.coordinator).toBe(0);
    // Nor offers on the read that no longer holds.
    expect(h.toasts).toEqual([]);
  });

  it("makes an offer no window took again once one can take it", async () => {
    const h = harness("ask");
    h.state.windows = false;
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toEqual([]);
    h.state.windows = true;
    h.tick();
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
    h.tick();
    await h.settle();
    expect(h.toasts).toHaveLength(1);
  });

  it("keeps checking the stop it has when the same sighting is reported again", async () => {
    const h = harness("ask");
    let release!: () => void;
    h.state.screenGate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.limitStop("t-0");
    release();
    await h.settle();
    expect(h.toasts).toHaveLength(1);
  });

  it("watches the others when arming one fails, never hands it the work, and arms it again", async () => {
    const h = harness("hand-over", { failArming: "t-1" });
    expect(h.armed).toEqual(["t-0", "t-2"]);
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(2);
    h.runsChanged();
    expect(h.armed).toEqual(["t-0", "t-2"]);
    h.state.failArming = undefined;
    h.runsChanged();
    expect(h.armed).toEqual(["t-0", "t-2", "t-1"]);
  });

  it("never hands the work to a session watched too briefly to have reported its own stop", async () => {
    const h = harness("ask");
    h.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    h.runsChanged();
    h.state.now += WATCHED_BEFORE_SUCCESSION_MS - 1;
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });

    // One not yet watched at all is no successor either.
    const fresh = harness("ask");
    fresh.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    fresh.runs.delete(2);
    fresh.limitStop("t-0");
    await fresh.settle();
    expect(fresh.toasts).toEqual([]);

    // Watched long enough, it is.
    const settled = harness("ask");
    settled.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    settled.runsChanged();
    settled.state.now += WATCHED_BEFORE_SUCCESSION_MS;
    settled.limitStop("t-0");
    await settled.settle();
    expect(offerOf(settled.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("never offers a session whose arming failed", async () => {
    const h = harness("ask", { failArming: "t-1" });
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });
  });

  it("acts on nothing when the agent works again while its screen is read", async () => {
    const h = harness("ask");
    let release!: () => void;
    h.state.screenGate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.agent("t-0", "working");
    release();
    await h.settle();
    expect(h.toasts).toEqual([]);
  });

  it("offers the hand-over instead when the registry refuses the move now", async () => {
    const h = harness("hand-over");
    h.state.refuse = true;
    h.limitStop("t-0");
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(offerOf(h.toasts[0])).toEqual({ from: 0, to: 1 });
  });

  it("offers nothing once the person moved coordination before the move", async () => {
    const h = harness("hand-over");
    h.limitStop("t-0");
    h.state.coordinator = 2;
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

  it("ignores a stop on a terminal no session runs on", async () => {
    const h = harness("hand-over");
    h.limitStop("t-9");
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.toasts).toEqual([]);
  });

  it("acts once per stop: the same report again is never a second stop, a new one is", async () => {
    const h = harness("ask");
    h.limitStop("t-0", 1);
    await h.settle();
    h.limitStop("t-0", 1);
    await h.settle();
    expect(h.toasts).toHaveLength(1);
    h.agent("t-0", "working");
    h.limitStop("t-0", 2);
    await h.settle();
    expect(h.toasts).toHaveLength(2);
    expect(h.toasts[1]!.historyId).not.toBe(h.toasts[0]!.historyId);
    // A new process's first sighting is a new stop, though its count starts again.
    h.agent("t-0", "working");
    h.limitStop("t-0", 2, "r2");
    await h.settle();
    expect(h.toasts).toHaveLength(3);
  });

  it("skips a successor stopped at its own limit, until it works again", async () => {
    const h = harness("hand-over");
    h.limitStop("t-1");
    await h.settle();
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(2);

    const again = harness("hand-over");
    again.limitStop("t-1");
    again.agent("t-1", "working");
    again.limitStop("t-0");
    await again.settle();
    expect(again.state.coordinator).toBe(1);
  });

  it("skips a successor that retried into an error after its limit, though no new stop was reported", async () => {
    const h = harness("ask");
    h.limitStop("t-1");
    h.agent("t-1", "working");
    h.agent("t-1", "waiting", "error");
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 2 });

    // An error with no limit behind it never rules a session out.
    const fresh = harness("ask");
    fresh.agent("t-1", "waiting", "error");
    fresh.limitStop("t-0");
    await fresh.settle();
    expect(offerOf(fresh.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("skips a successor whose agent has exited, leaving its shell", async () => {
    const h = harness("ask");
    h.agent("t-1", "exited");
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts[0])).toEqual({ from: 0, to: 2 });
  });

  it("does nothing when every other session is stopped too", async () => {
    const h = harness("ask");
    h.limitStop("t-1");
    h.limitStop("t-2");
    await h.settle();
    h.limitStop("t-0");
    await h.settle();
    expect(h.toasts).toEqual([]);
  });

  it("moves nothing, and offers nothing, once the agent works again while the hand-over waits", async () => {
    const h = harness("hand-over");
    let release!: () => void;
    h.state.gate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.agent("t-0", "working");
    release();
    await h.settle();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.state.coordinator).toBe(0);
    expect(h.toasts).toEqual([]);
  });

  it("moves nothing for a run replaced on the same terminal while the hand-over waits", async () => {
    const h = harness("hand-over");
    let release!: () => void;
    h.state.gate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.runs.set(0, { sessionId: "s-0b", terminalId: "t-0" });
    release();
    await h.settle();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.toasts).toEqual([]);
  });

  it("forgets a stop when its process is replaced", async () => {
    const h = harness("ask");
    h.limitStop("t-1");
    expect(h.mayTakeOver("t-1")).toBe(false);
    h.processChanged("t-1");
    // Its stop forgotten, though the new process isn't watched long enough yet.
    expect(h.mayTakeOver("t-1")).toBe(false);
    h.state.now += WATCHED_BEFORE_SUCCESSION_MS;
    expect(h.mayTakeOver("t-1")).toBe(true);
    h.limitStop("t-0");
    await h.settle();
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("reads the screen again before acting, so a stop since gone from it is never acted on", async () => {
    const h = harness("ask");
    h.runs.delete(2);
    h.runs.set(1, { sessionId: "s-1b", terminalId: "t-1b" });
    h.runsChanged();
    h.limitStop("t-0");
    await h.settle();
    expect(h.isLimited("t-0")).toBe(true);
    // The banner gives way to something else while the agent stays put.
    h.state.hidden.add("t-0");
    h.state.now += WATCHED_BEFORE_SUCCESSION_MS;
    h.tick();
    await h.settle();
    expect(h.toasts).toEqual([]);
    expect(h.isLimited("t-0")).toBe(false);
  });

  it("counts a session limited for an offer only while its screen was last read to show the stop", async () => {
    const h = harness("ask");
    h.state.unreadable.add("t-0");
    h.limitStop("t-0");
    await h.settle();
    // Reported, but not yet read: an old offer is no reason to move the work.
    expect(h.isLimited("t-0")).toBe(false);
    h.state.unreadable.clear();
    h.tick();
    await h.settle();
    expect(h.isLimited("t-0")).toBe(true);
  });

  it("files each offer as its own row, so a newer offer retires the older one's button", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.limitStop("t-1");
    await h.settle();
    expect(h.toasts).toHaveLength(2);
    expect(h.toasts[1]!.historyId).not.toBe(h.toasts[0]!.historyId);
    expect(h.toasts[1]!.replaceKey).toBe(h.toasts[0]!.replaceKey);
  });

  it("files an offer made again as a new row, never the one archived before", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    h.limitStop("t-1");
    await h.settle();
    h.agent("t-1", "working");
    await h.settle();
    expect(h.toasts.map(offerOf)).toEqual([
      { from: 0, to: 1 },
      { from: 0, to: 2 },
      { from: 0, to: 1 },
    ]);
    expect(new Set(h.toasts.map((toast) => toast.historyId)).size).toBe(3);
  });

  it("reads the screen again when asked whether a session is still limited", async () => {
    const h = harness("ask");
    h.limitStop("t-0");
    await h.settle();
    expect(await h.stillLimited("t-0")).toBe(true);
    // Unread now: no, and unconfirmed until a read shows it again; the stop stays.
    h.state.unreadable.add("t-0");
    expect(await h.stillLimited("t-0")).toBe(false);
    expect(h.isLimited("t-0")).toBe(false);
    h.state.unreadable.clear();
    expect(await h.stillLimited("t-0")).toBe(true);
    h.state.hidden.add("t-0");
    expect(await h.stillLimited("t-0")).toBe(false);
    expect(h.isLimited("t-0")).toBe(false);
    expect(await h.stillLimited("t-1")).toBe(false);
  });

  it("moves nothing once the person chose to be asked while the hand-over waited, and offers instead", async () => {
    const h = harness("hand-over");
    let release!: () => void;
    h.state.gate = new Promise((resolve) => (release = resolve));
    h.limitStop("t-0");
    await h.settle();
    h.state.behavior = "ask";
    release();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.state.coordinator).toBe(0);
    expect(offerOf(h.toasts.at(-1))).toEqual({ from: 0, to: 1 });
  });

  it("never arms or hands work to a lost process until its new one has started", async () => {
    const h = harness("hand-over");
    h.processChanged("t-1", false);
    expect(h.armed).toEqual(["t-0", "t-1", "t-2"]);
    h.state.now += WATCHED_BEFORE_SUCCESSION_MS;
    h.limitStop("t-0");
    await h.settle();
    expect(h.state.coordinator).toBe(2);
    h.processChanged("t-1", true);
    expect(h.armed.at(-1)).toBe("t-1");
  });

  it("hears nothing once stopped", async () => {
    const h = harness("hand-over");
    h.stop();
    h.limitStop("t-0");
    h.runsChanged();
    h.processChanged("t-0");
    h.tick();
    await h.settle();
    expect(h.handOvers).toEqual([]);
    expect(h.armed).toHaveLength(3);
  });
});
