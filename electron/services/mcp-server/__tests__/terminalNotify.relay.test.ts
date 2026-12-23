import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTIFY_NOT_ELIGIBLE,
  NOTIFY_TARGET_UNAVAILABLE,
  TerminalNotifyService,
  createNoticeHold,
  formatHostNoticeLine,
  formatHostNoticesLostLine,
  relayNoticePane,
  relayNotifyKey,
  type FiredNotice,
  type LaneWake,
  type LaneWakeOutcome,
  type NotifyStateChange,
  type NotifyTerminalInfo,
  type OwnPane,
  type RelayNoticeRoute,
  type RelayedNotice,
  type TerminalNotifyPtyClient,
} from "../terminalNotify.js";
import {
  NOTIFY_COALESCE_MS,
  NOTIFY_TARGET_SETTLE_MS,
  type PaneNotifyState,
} from "../../../../shared/types/terminalNotify.js";

const PROJECT = "project-1";
const OTHER_PROJECT = "project-2";
const PRINCIPAL = "relay\u0000sender-1\u0000help-1";

class FakePtyClient implements TerminalNotifyPtyClient {
  terminals = new Map<string, NotifyTerminalInfo>();
  submitted: Array<{ id: string; text: string }> = [];
  reads: string[] = [];
  screenReads = 0;

  async getTerminalAsync(id: string, submissionToken?: string) {
    this.reads.push(id);
    const info = this.terminals.get(id);
    if (info === undefined) return null;
    if (submissionToken === undefined) return { ...info };
    return {
      ...info,
      submission: { token: submissionToken, phase: "pty_written" as const, at: Date.now() },
    };
  }

  submit(id: string, text: string) {
    this.submitted.push({ id, text });
  }

  withdrawGuardedSubmission() {}

  async getSerializedStateAsync() {
    this.screenReads++;
    return { data: "secret screen text\n" };
  }

  on() {}
  off() {}
}

function working(projectId = PROJECT): NotifyTerminalInfo {
  return { projectId, agentState: "working", detectedAgentId: "claude", hasPty: true };
}

function setup() {
  const client = new FakePtyClient();
  const stateListeners = new Set<(payload: NotifyStateChange) => void>();
  const killListeners = new Set<(terminalId: string) => void>();
  const published: PaneNotifyState[] = [];
  const service = new TerminalNotifyService({
    getPtyClient: () => client,
    onStateChanged: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    onKilled: (listener) => {
      killListeners.add(listener);
      return () => killListeners.delete(listener);
    },
    onTrashed: () => () => {},
    isEnabled: () => true,
    publish: (_projectId, state) => published.push(state),
  });
  client.terminals.set("t-a", working());
  client.terminals.set("t-b", working());
  client.terminals.set("t-far", working(OTHER_PROJECT));
  const delivered: RelayedNotice[][] = [];
  const route = (overrides: Partial<RelayNoticeRoute> = {}): RelayNoticeRoute => ({
    projectId: PROJECT,
    helpSessionId: "help-1",
    callId: "call-1",
    deliver: (notices) => delivered.push([...notices]),
    ...overrides,
  });
  const pane = (overrides: Partial<RelayNoticeRoute> = {}): OwnPane =>
    relayNoticePane(PRINCIPAL, route(overrides));
  const settle = (terminalId: string) => {
    for (const listener of [...stateListeners]) {
      listener({
        terminalId,
        state: "waiting",
        previousState: "working",
        waitingReason: "prompt",
        timestamp: Date.now(),
      });
    }
  };
  const kill = (terminalId: string) => {
    for (const listener of [...killListeners]) listener(terminalId);
  };
  return { client, service, published, delivered, pane, settle, kill };
}

const flushNotice = () =>
  vi.advanceTimersByTimeAsync(NOTIFY_TARGET_SETTLE_MS + NOTIFY_COALESCE_MS + 100);

describe("relayed notices (#13500)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("arms with no pane of this machine's, and hands the observation to its route", async () => {
    const h = setup();
    const pane = h.pane();
    expect(await h.service.whenIdle(pane, { terminalId: "t-a", note: "build" })).toEqual({
      armed: true,
      terminalId: "t-a",
    });
    expect(h.client.reads).not.toContain(pane.terminalId);

    const settledAt = Date.now();
    h.settle("t-a");
    await flushNotice();

    expect(h.delivered).toEqual([
      [
        {
          helpSessionId: "help-1",
          callId: "call-1",
          terminalId: "t-a",
          observation: {
            kind: "state",
            state: "waiting",
            waitingReason: "prompt",
            handback: false,
          },
          lastTransitionAt: settledAt,
        },
      ],
    ]);
    // Nothing typed here, no chrome for a pane that isn't here, and no screen read.
    expect(h.client.submitted).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.client.screenReads).toBe(0);
    expect(h.service.getPaneState(pane.terminalId)).toBeNull();
  });

  it("relays a close with null, since no transition matches it (#15726)", async () => {
    const h = setup();
    // Its record holds a transition, which is not the close's.
    h.client.terminals.set("t-a", { ...working(), lastStateChange: Date.now() - 90_000 });
    await h.service.whenIdle(h.pane(), { terminalId: "t-a" });
    h.kill("t-a");
    await flushNotice();
    expect(h.delivered.flat()).toEqual([
      {
        helpSessionId: "help-1",
        callId: "call-1",
        terminalId: "t-a",
        observation: { kind: "closed" },
        lastTransitionAt: null,
      },
    ]);
  });

  it("keeps a relayed notice to its session's project", async () => {
    const h = setup();
    await expect(h.service.whenIdle(h.pane(), { terminalId: "t-far" })).rejects.toMatchObject({
      code: NOTIFY_TARGET_UNAVAILABLE,
    });
  });

  it("arms nothing for a relayed call it can't pin to a run", async () => {
    const h = setup();
    await expect(
      h.service.whenIdle(h.pane({ callId: undefined }), { terminalId: "t-a" })
    ).rejects.toMatchObject({ code: NOTIFY_NOT_ELIGIBLE });
  });

  it("follows a relayed launch to the terminal it reports, quoting nothing", async () => {
    const h = setup();
    const pending = await h.service.prepareLaunch(h.pane({ callId: "call-launch" }), {
      replyLines: 40,
    });
    h.client.terminals.set("t-new", working());
    pending.complete({ launched: true, terminalId: "t-new" });

    h.settle("t-new");
    await flushNotice();

    expect(h.delivered.flat()).toEqual([
      expect.objectContaining({ callId: "call-launch", terminalId: "t-new" }),
    ]);
    expect(h.client.screenReads).toBe(0);
  });

  it("holds a relayed notice while its call's reply wait runs", async () => {
    const h = setup();
    const answered = createNoticeHold();
    const pane = h.pane();
    const send = await h.service.prepareSend(pane, "t-a", { hold: answered });
    send.complete({ submissionToken: "tok-1" });
    await vi.advanceTimersByTimeAsync(100);
    h.settle("t-a");
    await flushNotice();
    expect(h.delivered).toEqual([]);

    // The wait ran out, so the notice is the hub's only word of the end.
    h.service.releaseHold(pane, answered, false);
    await vi.advanceTimersByTimeAsync(NOTIFY_COALESCE_MS + 100);
    expect(h.delivered.flat()).toEqual([expect.objectContaining({ terminalId: "t-a" })]);
  });

  it("drops a held notice the reply wait answered", async () => {
    const h = setup();
    const hold = createNoticeHold();
    const pane = h.pane();
    const send = await h.service.prepareSend(pane, "t-a", { hold });
    send.complete({ submissionToken: "tok-1" });
    await vi.advanceTimersByTimeAsync(100);
    h.settle("t-a");
    await flushNotice();

    h.service.releaseHold(pane, hold, true);
    await vi.advanceTimersByTimeAsync(NOTIFY_COALESCE_MS + 100);
    expect(h.delivered).toEqual([]);
  });

  it("revokes a relay principal's notices with its authority", async () => {
    const h = setup();
    await h.service.whenIdle(h.pane(), { terminalId: "t-a" });
    h.service.revokeOwner(relayNotifyKey(PRINCIPAL));
    h.settle("t-a");
    await flushNotice();
    expect(h.delivered).toEqual([]);
  });

  it("arms nothing for a launch whose relay principal was revoked while it ran", async () => {
    const h = setup();
    const pending = await h.service.prepareLaunch(h.pane());
    h.service.revokeOwner(relayNotifyKey(PRINCIPAL));
    h.client.terminals.set("t-new", working());
    pending.complete({ launched: true, terminalId: "t-new" });

    h.settle("t-new");
    await flushNotice();
    expect(h.delivered).toEqual([]);
  });

  it("hands every call's notices to its relay principal's current route (#13930)", async () => {
    const h = setup();
    const delivered: string[] = [];
    // Each call's route is the one its own session hands in; the principal is the same.
    await h.service.whenIdle(
      h.pane({ callId: "call-1", deliver: (n) => delivered.push(...n.map((x) => x.callId)) }),
      { terminalId: "t-a" }
    );
    await h.service.whenIdle(
      h.pane({ callId: "call-2", deliver: (n) => delivered.push(...n.map((x) => x.callId)) }),
      { terminalId: "t-b" }
    );

    h.settle("t-a");
    h.settle("t-b");
    await flushNotice();
    expect(delivered.sort()).toEqual(["call-1", "call-2"]);
  });

  it("names every call a withdrawn send could still give a notice back to (#18554)", async () => {
    const h = setup();
    const key = relayNotifyKey(PRINCIPAL);
    const sends = [];
    for (const callId of ["call-1", "call-2", "call-3"]) {
      sends.push(await h.service.prepareSend(h.pane({ callId }), "t-a"));
    }
    expect([...h.service.relayCallsWatching(key)].sort()).toEqual(["call-1", "call-2", "call-3"]);
    sends[1]!.cancel();
    expect([...h.service.relayCallsWatching(key)].sort()).toEqual(["call-1", "call-3"]);
    sends[2]!.cancel();
    expect([...h.service.relayCallsWatching(key)]).toEqual(["call-1"]);
  });

  it("names the calls a relay principal still has notices armed or waiting for (#13930)", async () => {
    const h = setup();
    const key = relayNotifyKey(PRINCIPAL);
    await h.service.whenIdle(h.pane({ callId: "call-1" }), { terminalId: "t-a" });
    await h.service.whenIdle(h.pane({ callId: "call-2" }), { terminalId: "t-b" });
    expect([...h.service.relayCallsWatching(key)].sort()).toEqual(["call-1", "call-2"]);

    h.settle("t-a");
    await flushNotice();
    expect(h.delivered.flat().map((notice) => notice.callId)).toEqual(["call-1"]);
    expect([...h.service.relayCallsWatching(key)]).toEqual(["call-2"]);

    // A launch is watched from before it reports its terminal.
    const launch = await h.service.prepareLaunch(h.pane({ callId: "call-launch" }));
    expect([...h.service.relayCallsWatching(key)].sort()).toEqual(["call-2", "call-launch"]);
    launch.complete({ launched: false });
    expect([...h.service.relayCallsWatching(key)]).toEqual(["call-2"]);

    h.service.revokeOwner(key);
    expect([...h.service.relayCallsWatching(key)]).toEqual([]);
    expect([...h.service.relayCallsWatching(relayNotifyKey("someone-else"))]).toEqual([]);
  });
});

describe("a host's notice on the Shell's line (#13500)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const HUB = "hub-pane";
  const HUB_PANE: OwnPane = { key: "help\u0000hub-1", terminalId: HUB };

  function hostWake(id: string, hostName: string, notice: FiredNotice) {
    const outcomes: LaneWakeOutcome[] = [];
    const wake: LaneWake = {
      id,
      kind: "notice",
      hostNotice: { hostName, notice },
      recheck: () => ({ kind: "ready" }),
      beforeType: () => true,
      report: (outcome) => outcomes.push(outcome),
    };
    return { wake, outcomes };
  }

  const stopped = (terminalId: string): FiredNotice => ({
    terminalId,
    observation: { kind: "state", state: "waiting", waitingReason: "prompt", handback: false },
  });

  it("types it through the hub's guarded line, naming the host", async () => {
    const h = setup();
    h.client.terminals.set(HUB, {
      projectId: PROJECT,
      agentState: "waiting",
      waitingReason: "prompt",
      lastStateChange: Date.now() - 60_000,
      detectedAgentId: "claude",
      hasPty: true,
    });
    const first = hostWake("n-1", "studio-01", stopped("t-x"));
    const second = hostWake("n-2", "studio-01", stopped("t-y"));
    h.service.enqueueWake(HUB_PANE, PROJECT, first.wake);
    h.service.enqueueWake(HUB_PANE, PROJECT, second.wake);
    await vi.advanceTimersByTimeAsync(NOTIFY_COALESCE_MS + 600);

    expect(h.client.submitted).toEqual([
      {
        id: HUB,
        text: formatHostNoticeLine("studio-01", [stopped("t-x"), stopped("t-y")]),
      },
    ]);
    expect(h.client.submitted[0]!.text).toContain('on host "studio-01"');
    expect(first.outcomes).toEqual([{ kind: "delivered" }]);
  });

  it("types a notice held in the wake queue with the transition it arrived with (#15726)", async () => {
    const h = setup();
    const AT = Date.now() - 90_000;
    // The hub is mid-turn in a CLI not known to queue input, so the wake waits for its prompt.
    h.client.terminals.set(HUB, {
      ...working(),
      detectedAgentId: "gemini",
      lastStateChange: Date.now() - 30_000,
    });
    const held = hostWake("n-1", "studio-01", { ...stopped("t-x"), lastTransitionAt: AT });
    h.service.enqueueWake(HUB_PANE, PROJECT, held.wake);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(h.client.submitted).toEqual([]);

    h.client.terminals.set(HUB, {
      projectId: PROJECT,
      agentState: "waiting",
      waitingReason: "prompt",
      lastStateChange: Date.now() - 5_000,
      detectedAgentId: "gemini",
      hasPty: true,
    });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(h.client.submitted.map((s) => s.text)).toEqual([
      `Daintree: on host "studio-01", terminal t-x stopped working, now waiting at its prompt (lastTransitionAt ${AT}). Check it with terminal.getStatus through host.call, whose lastTransitionAt is on the same host clock.`,
    ]);
    expect(held.outcomes).toEqual([
      expect.objectContaining({ kind: "held" }),
      { kind: "delivered" },
    ]);
  });

  it("tells the hub a host no longer holds its notices, naming the host and terminals (#13930)", async () => {
    const h = setup();
    h.client.terminals.set(HUB, {
      projectId: PROJECT,
      agentState: "waiting",
      waitingReason: "prompt",
      lastStateChange: Date.now() - 60_000,
      detectedAgentId: "claude",
      hasPty: true,
    });
    const outcomes: LaneWakeOutcome[] = [];
    h.service.enqueueWake(HUB_PANE, PROJECT, {
      id: "lost-1",
      kind: "lost",
      lostNotices: { hostName: "studio-01", terminalIds: ["t-x", "t-y"] },
      recheck: () => ({ kind: "ready" }),
      beforeType: () => true,
      report: (outcome) => outcomes.push(outcome),
    });
    await vi.advanceTimersByTimeAsync(NOTIFY_COALESCE_MS + 600);

    expect(h.client.submitted).toEqual([
      { id: HUB, text: formatHostNoticesLostLine("studio-01", ["t-x", "t-y"]) },
    ]);
    expect(outcomes).toEqual([{ kind: "delivered" }]);
  });
});
