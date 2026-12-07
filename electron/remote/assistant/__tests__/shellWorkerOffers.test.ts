import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneWake, NotifyTerminalInfo } from "../../../services/mcp-server/terminalNotify.js";
import { formatWorkerWaitLine } from "../../../services/mcp-server/noticeFormat.js";
import type { OpenRun } from "../HostCallRuntime.js";
import type {
  WorkerClaimAnswer,
  WorkerClaimPayload,
  WorkerCoordinator,
  WorkerOfferPayload,
  WorkerResultPayload,
} from "../linkMethods.js";
import {
  MAX_HOST_OFFERS_HELD,
  MAX_HOST_OFFERS_QUEUED,
  ShellWorkerOffers,
  WORKER_ENROLL_RECHECK_MS,
  WORKER_ENROLL_REFRESH_MS,
  WORKER_GRANT_MS,
} from "../shellWorkerOffers.js";

const HOST = "studio";
const RUN: OpenRun = {
  projectId: "__global__",
  slot: 0,
  sessionId: "g-1",
  terminalId: "pane-g",
  launchGeneration: 4,
};
const COORDINATOR: WorkerCoordinator = {
  helpSessionId: "g-1",
  terminalId: "pane-g",
  launchGeneration: 4,
};
/** The coordinator's pane at its prompt, as a delivery attempt reads it. */
const AT_PROMPT: NotifyTerminalInfo = {
  detectedAgentId: "claude",
  agentState: "waiting",
  waitingReason: "prompt",
  lastStateChange: 1_000,
  hasPty: true,
};

function offer(overrides: Partial<WorkerOfferPayload> = {}): WorkerOfferPayload {
  return {
    offerId: "ww-1",
    coordinator: COORDINATOR,
    signal: "wait",
    agents: [
      {
        projectId: "proj-1",
        worktreeId: null,
        terminalId: "w1",
        incarnation: 3,
        agentIncarnation: 0,
        waitingReason: "approval",
        seenAt: 9_000,
        since: 9_000,
      },
    ],
    ...overrides,
  };
}

describe("ShellWorkerOffers (#18343)", () => {
  let coordinator: OpenRun | null;
  let control: boolean;
  let watches: Map<string, "told" | "pending">;
  let stopped: boolean;
  let queued: LaneWake[];
  let claims: WorkerClaimPayload[];
  let claimAnswer: (payload: WorkerClaimPayload) => Promise<WorkerClaimAnswer>;
  let results: WorkerResultPayload[];
  let enrolled: Array<{
    hostId: string;
    coordinator: WorkerCoordinator | null;
    refresh?: boolean;
  }>;
  let offers: ShellWorkerOffers;

  const granted = (payload: WorkerClaimPayload): Promise<WorkerClaimAnswer> =>
    Promise.resolve({ status: "granted", claim: payload.claim, agents: offer().agents });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    coordinator = RUN;
    control = true;
    watches = new Map();
    stopped = false;
    queued = [];
    claims = [];
    claimAnswer = granted;
    results = [];
    enrolled = [];
    offers = new ShellWorkerOffers({
      coordinator: () => coordinator,
      hosts: () => [HOST],
      controlEnabled: () => control,
      hostName: () => "studio-01",
      watchCovers: (_run, _hostId, terminalId) => watches.get(terminalId) ?? null,
      stoppedSince: () => stopped,
      queueNotice: (_lane, wake) => queued.push(wake),
      link: () => ({
        enrollWorkers: async (hostId, next, refresh) => {
          enrolled.push({ hostId, coordinator: next, ...(refresh ? { refresh } : {}) });
        },
        claimWorkerOffer: async (_hostId, payload) => {
          claims.push(payload);
          return claimAnswer(payload);
        },
        reportWorkerOffer: async (_hostId, payload) => {
          results.push(payload);
        },
      }),
    });
  });

  afterEach(() => {
    offers.dispose();
    vi.useRealTimers();
  });

  /** The coordinator's notice line finding its prompt free, as its writer does. */
  const attempt = (wake: LaneWake) => wake.recheck(AT_PROMPT);

  it("never types an offered line without the host's grant", async () => {
    expect(offers.receiveOffer(HOST, offer())).toEqual({ queued: true });
    const [wake] = queued;
    expect(wake!.recheck()).toEqual({ kind: "held", reason: "host-grant" });
    expect(wake!.beforeType()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "unavailable" }]);
  });

  it("claims when the prompt is free, then types the granted rows and says so", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    // Between attempts it only waits.
    expect(wake!.recheck()).toEqual({ kind: "held", reason: "host-grant" });
    expect(claims).toEqual([]);
    expect(attempt(wake!).kind).toBe("held");
    expect(claims).toEqual([{ offerId: "ww-1", claim: 1 }]);
    // One claim at a time.
    attempt(wake!);
    expect(claims).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(attempt(wake!)).toEqual({ kind: "ready" });
    expect(wake!.workerWaits).toMatchObject({
      global: true,
      hostName: "studio-01",
      agents: [{ hostId: HOST, terminalId: "w1", waitingReason: "approval" }],
    });
    const line = formatWorkerWaitLine(
      wake!.workerWaits!.agents,
      wake!.workerWaits!.global,
      wake!.workerWaits!.signal,
      wake!.workerWaits!.hostName
    );
    expect(line).toContain('on host "studio-01"');
    expect(line).toContain("host.status on that host");
    expect(wake!.beforeType()).toBe(true);
    wake!.report({ kind: "delivered" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "delivered" }]);
  });

  it("gives a lapsed grant back, and claims again under the next number", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(WORKER_GRANT_MS);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "unused", claim: 1 }]);
    expect(attempt(wake!).kind).toBe("held");
    expect(claims.map((claim) => claim.claim)).toEqual([1, 2]);
  });

  it("lets a line the host withdrew go untyped and unreported", async () => {
    claimAnswer = async () => ({ status: "withdrawn" });
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    const check = attempt(wake!);
    expect(check.kind).toBe("unavailable");
    wake!.report(check as Extract<typeof check, { kind: "unavailable" }>);
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([]);
  });

  it("drops a revoked line without a word back", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    offers.receiveRevoke(HOST, { offerIds: ["ww-1"] });
    expect(attempt(wake!)).toEqual({ kind: "unavailable", reason: "withdrawn" });
    wake!.report({ kind: "unavailable", reason: "withdrawn" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([]);
    expect(claims).toEqual([]);
  });

  it("refuses a line for a coordinator that isn't the one running here, or with control off", () => {
    for (const other of [
      { ...COORDINATOR, launchGeneration: 3 },
      { ...COORDINATOR, launchGeneration: 5 },
      { ...COORDINATOR, helpSessionId: "g-2" },
      { ...COORDINATOR, terminalId: "pane-h" },
    ]) {
      expect(offers.receiveOffer(HOST, offer({ coordinator: other }))).toEqual({ queued: false });
    }
    control = false;
    expect(offers.receiveOffer(HOST, offer())).toEqual({ queued: false });
    coordinator = null;
    control = true;
    expect(offers.receiveOffer(HOST, offer())).toEqual({ queued: false });
    expect(queued).toEqual([]);
  });

  it("ends a line whose coordinator relaunched, telling the host it went untyped", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    coordinator = { ...RUN, launchGeneration: 5 };
    expect(attempt(wake!)).toEqual({ kind: "unavailable", reason: "relaunched" });
    wake!.report({ kind: "unavailable", reason: "relaunched" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "unavailable" }]);
  });

  it("tells the host when the coordinator's own watch already told every row", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    watches.set("w1", "pending");
    expect(attempt(wake!)).toEqual({ kind: "held", reason: "watch" });
    watches.set("w1", "told");
    expect(attempt(wake!)).toEqual({ kind: "unavailable", reason: "covered" });
    wake!.report({ kind: "unavailable", reason: "covered" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "covered" }]);
  });

  it("leaves rows its watch told off a line that still names others", async () => {
    const two = offer({
      agents: [offer().agents[0]!, { ...offer().agents[0]!, terminalId: "w2" }],
    });
    claimAnswer = async (payload) => ({
      status: "granted",
      claim: payload.claim,
      agents: two.agents,
    });
    offers.receiveOffer(HOST, two);
    const [wake] = queued;
    watches.set("w1", "told");
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt(wake!)).toEqual({ kind: "ready" });
    expect(wake!.workerWaits?.agents.map((agent) => agent.terminalId)).toEqual(["w2"]);
  });

  it("says the person stopped the coordinator's notices when that ended the line", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    stopped = true;
    wake!.report({ kind: "unavailable", reason: "stopped" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "stopped" }]);
  });

  it("types only the rows the host granted, not those it offered", async () => {
    const second = { ...offer().agents[0]!, terminalId: "w2" };
    claimAnswer = async (payload) => ({
      status: "granted",
      claim: payload.claim,
      agents: [second],
    });
    offers.receiveOffer(HOST, offer({ agents: [offer().agents[0]!, second] }));
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt(wake!)).toEqual({ kind: "ready" });
    expect(wake!.workerWaits?.agents.map((agent) => agent.terminalId)).toEqual(["w2"]);
  });

  it("still types under a grant that was slow to arrive", async () => {
    claimAnswer = (payload) =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ status: "granted", claim: payload.claim, agents: offer().agents }),
          WORKER_GRANT_MS - 1_000
        )
      );
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(WORKER_GRANT_MS - 1_000);
    // The notice line's next look at a held line, a sweep and a settle later.
    await vi.advanceTimersByTimeAsync(7_000);
    expect(attempt(wake!)).toEqual({ kind: "ready" });
    expect(wake!.beforeType()).toBe(true);
    expect(results).toEqual([]);
  });

  it("gives back a claim whose answer was lost, in case the host granted it", async () => {
    claimAnswer = async () => {
      throw new Error("link down");
    };
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "unused", claim: 1 }]);
  });

  it("never types under a grant that ran out while the line was being readied", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt(wake!)).toEqual({ kind: "ready" });
    // The process stood still past the grant: its timer hasn't run.
    vi.setSystemTime(Date.now() + WORKER_GRANT_MS);
    expect(wake!.beforeType()).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([{ offerId: "ww-1", outcome: "unavailable" }]);
  });

  it("leaves room on the coordinator's line whatever one host offers, holding the rest", async () => {
    for (let n = 0; n <= MAX_HOST_OFFERS_QUEUED; n++) {
      expect(offers.receiveOffer(HOST, offer({ offerId: `ww-${n}` }))).toEqual({ queued: true });
    }
    expect(queued).toHaveLength(MAX_HOST_OFFERS_QUEUED);
    // Another host's line still goes on.
    offers.receiveOffer("lab", offer());
    expect(queued).toHaveLength(MAX_HOST_OFFERS_QUEUED + 1);
    // One of the first host's leaves the line: the one it held takes its place.
    offers.receiveRevoke(HOST, { offerIds: ["ww-0"] });
    const check = attempt(queued[0]!);
    queued[0]!.report(check as Extract<typeof check, { kind: "unavailable" }>);
    expect(queued.at(-1)!.id).toBe(`ho-ww-${MAX_HOST_OFFERS_QUEUED}`);
    expect(queued).toHaveLength(MAX_HOST_OFFERS_QUEUED + 2);
  });

  it("never puts a held line on after the person's Stop ended the ones before it", async () => {
    for (let n = 0; n <= MAX_HOST_OFFERS_QUEUED; n++) {
      offers.receiveOffer(HOST, offer({ offerId: `ww-${n}` }));
    }
    stopped = true;
    queued[0]!.report({ kind: "unavailable", reason: "stopped" });
    await vi.advanceTimersByTimeAsync(0);
    expect(queued).toHaveLength(MAX_HOST_OFFERS_QUEUED);
    expect(results).toEqual([
      { offerId: "ww-0", outcome: "stopped" },
      { offerId: `ww-${MAX_HOST_OFFERS_QUEUED}`, outcome: "stopped" },
    ]);
  });

  it("drops the offers a host let go of when its link dropped, keeping one under its grant", async () => {
    offers.receiveOffer(HOST, offer({ offerId: "ww-a" }));
    offers.receiveOffer(HOST, offer({ offerId: "ww-b" }));
    const [granted, unclaimed] = queued;
    attempt(granted!);
    await vi.advanceTimersByTimeAsync(0);
    offers.sessionOpened(HOST);
    expect(attempt(granted!)).toEqual({ kind: "ready" });
    expect(attempt(unclaimed!)).toEqual({ kind: "unavailable", reason: "withdrawn" });
    unclaimed!.report({ kind: "unavailable", reason: "withdrawn" });
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([]);
  });

  it("refuses a host's offers past what it may have held here, and drops a held one it takes back", () => {
    for (let n = 0; n < MAX_HOST_OFFERS_HELD; n++) {
      expect(offers.receiveOffer(HOST, offer({ offerId: `ww-${n}` }))).toEqual({ queued: true });
    }
    expect(offers.receiveOffer(HOST, offer({ offerId: "ww-x" }))).toEqual({ queued: false });
    offers.receiveRevoke(HOST, { offerIds: [`ww-${MAX_HOST_OFFERS_HELD - 1}`] });
    expect(offers.receiveOffer(HOST, offer({ offerId: "ww-x" }))).toEqual({ queued: true });
    expect(queued).toHaveLength(MAX_HOST_OFFERS_QUEUED);
  });

  it("tells each host again now and then even when nothing changed", async () => {
    offers.reconcile();
    await vi.advanceTimersByTimeAsync(WORKER_ENROLL_REFRESH_MS);
    expect(enrolled.at(-1)).toEqual({ hostId: HOST, coordinator: COORDINATOR, refresh: true });
    expect(enrolled.filter((entry) => entry.refresh)).toHaveLength(1);
  });

  it("lets no line it queued be typed once it is gone", async () => {
    offers.receiveOffer(HOST, offer());
    const [wake] = queued;
    attempt(wake!);
    await vi.advanceTimersByTimeAsync(0);
    offers.receiveOffer(HOST, offer({ offerId: "ww-2" }));
    offers.dispose();
    for (const queuedWake of queued) {
      expect(attempt(queuedWake).kind).toBe("unavailable");
      expect(queuedWake.beforeType()).toBe(false);
    }
  });

  it("revokes only the host's own offer of that id", () => {
    offers.receiveOffer(HOST, offer());
    offers.receiveOffer("lab", offer());
    const [mine, theirs] = queued;
    offers.receiveRevoke("lab", { offerIds: ["ww-1"] });
    expect(attempt(mine!).kind).toBe("held");
    expect(attempt(theirs!).kind).toBe("unavailable");
  });

  it("tells each host again in a while, for a coordinator that changed unseen", async () => {
    offers.reconcile();
    coordinator = { ...RUN, launchGeneration: 5 };
    await vi.advanceTimersByTimeAsync(WORKER_ENROLL_RECHECK_MS);
    expect(enrolled.at(-1)).toEqual({
      hostId: HOST,
      coordinator: { ...COORDINATOR, launchGeneration: 5 },
    });
  });

  it("tells each host which run coordinates, and none with control off", () => {
    offers.reconcile();
    expect(enrolled).toEqual([{ hostId: HOST, coordinator: COORDINATOR }]);
    control = false;
    offers.reconcile();
    expect(enrolled.at(-1)).toEqual({ hostId: HOST, coordinator: null });
  });
});
