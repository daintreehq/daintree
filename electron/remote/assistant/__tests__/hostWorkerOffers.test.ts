import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { LaneWake } from "../../../services/mcp-server/terminalNotify.js";
import type { LinkSession } from "../../link/session.js";
import type { MetricsSessionContext } from "../../metrics/hostMetricsHost.js";
import type { OpenRun } from "../HostCallRuntime.js";
import {
  HostWorkerOffers,
  WORKER_OFFER_RECHECK_MS,
  onHostWorkerReceiversChanged,
  type WorkerOfferDriver,
} from "../hostWorkerOffers.js";
import {
  AssistantLinkMethod,
  WORKER_GRANT_HOLD_MS,
  type WorkerClaimAnswer,
  type WorkerOfferPayload,
} from "../linkMethods.js";
import {
  WORKER_WAIT_RETRY_MS,
  WORKER_WAIT_SETTLE_MS,
  WorkerWaitRoute,
  type RouteHeard,
} from "../workerWaitRoute.js";

const COORDINATOR = { helpSessionId: "g-1", terminalId: "shell-pane-g", launchGeneration: 4 };

/** One link session to the host, as a Shell proved it, answering what the host sends it. */
class FakeLink {
  readonly handlers = new Map<string, (payload: unknown) => unknown>();
  readonly sent: Array<{ method: string; payload: unknown }> = [];
  isOpen = true;
  /** What the Shell answers an offer with; a rejection, when it can't be reached. */
  offerAnswer: () => Promise<unknown> = async () => ({ queued: true });
  readonly session: LinkSession;

  constructor() {
    this.session = {
      registerCallHandler: (
        method: string,
        schema: z.ZodType,
        handler: (p: unknown) => unknown
      ) => {
        this.handlers.set(method, (payload) => handler(schema.parse(payload)));
        return () => {};
      },
      call: async (method: string, payload: unknown) => {
        this.sent.push({ method, payload });
        if (method === AssistantLinkMethod.WORKER_OFFER) return this.offerAnswer();
        return null;
      },
    } as unknown as LinkSession;
    Object.defineProperty(this.session, "isOpen", { get: () => this.isOpen });
  }

  handle(method: string, payload: unknown): unknown {
    const handler = this.handlers.get(method);
    if (handler === undefined) throw new Error(`no handler for ${method}`);
    return handler(payload);
  }

  offers(): WorkerOfferPayload[] {
    return this.sent
      .filter((entry) => entry.method === AssistantLinkMethod.WORKER_OFFER)
      .map((entry) => entry.payload as WorkerOfferPayload);
  }

  revoked(): string[] {
    return this.sent
      .filter((entry) => entry.method === AssistantLinkMethod.WORKER_REVOKE)
      .flatMap((entry) => (entry.payload as { offerIds: string[] }).offerIds);
  }
}

function heard(terminalId: string, overrides: Partial<RouteHeard> = {}): RouteHeard {
  return {
    source: "event",
    terminalId,
    projectId: "proj-1",
    worktreeId: null,
    incarnation: 3,
    agentIncarnation: 0,
    waitingReason: "approval",
    refined: false,
    seenAt: 9_000,
    ...overrides,
  };
}

describe("HostWorkerOffers (#18343)", () => {
  let links: Map<string, FakeLink>;
  let contexts: MetricsSessionContext[];
  let senders: Map<LinkSession, string>;
  let accepts: boolean;
  let drivers: Map<string, WorkerOfferDriver>;
  let hostLanes: Map<string, OpenRun>;
  let lanePanes: Map<string, string>;
  let generations: Map<string, number>;
  let localLines: LaneWake[];
  let listener: ((terminalId: string, heard: RouteHeard | null) => void) | null;
  let offers: HostWorkerOffers;
  let route: WorkerWaitRoute;
  let offChanged: () => void;
  let ids: number;

  const connect = (linkSessionId: string, senderId: string): FakeLink => {
    const link = new FakeLink();
    links.set(linkSessionId, link);
    senders.set(link.session, senderId);
    const ctx = {
      session: link.session,
      sessionId: linkSessionId,
      client: { clientName: "shell" },
    } as unknown as MetricsSessionContext;
    contexts.push(ctx);
    sessionListener?.(ctx);
    return link;
  };
  let sessionListener: ((ctx: MetricsSessionContext) => void) | null;
  let expiredListener: ((info: { sessionId: string }) => void) | null;

  const enroll = (
    link: FakeLink,
    revision = 1,
    coordinator: typeof COORDINATOR | null = COORDINATOR,
    instance = "run-1"
  ) => link.handle(AssistantLinkMethod.WORKER_ENROLL, { instance, revision, coordinator });
  const startLane = (projectId = "proj-1") =>
    hostLanes.set(projectId, {
      projectId,
      slot: 0,
      sessionId: `lane-${projectId}`,
      terminalId: "lane-pane",
      launchGeneration: 7,
    });
  const claim = (link: FakeLink, offerId: string, number = 1) =>
    link.handle(AssistantLinkMethod.WORKER_CLAIM, { offerId, claim: number }) as WorkerClaimAnswer;
  const result = (link: FakeLink, offerId: string, outcome: string, number?: number) =>
    link.handle(AssistantLinkMethod.WORKER_RESULT, {
      offerId,
      outcome,
      ...(number !== undefined ? { claim: number } : {}),
    });
  const hear = (terminalId: string, overrides: Partial<RouteHeard> = {}) =>
    listener?.(terminalId, heard(terminalId, overrides));
  const settle = () => vi.advanceTimersByTimeAsync(WORKER_WAIT_SETTLE_MS);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    links = new Map();
    contexts = [];
    senders = new Map();
    accepts = true;
    drivers = new Map();
    hostLanes = new Map();
    lanePanes = new Map();
    generations = new Map([
      ["w1", 3],
      ["w2", 3],
      ["lane-pane", 7],
    ]);
    localLines = [];
    listener = null;
    sessionListener = null;
    expiredListener = null;
    ids = 0;
    offers = new HostWorkerOffers({
      server: {
        get sessions() {
          return contexts;
        },
        onSession: (next) => {
          sessionListener = next;
          return () => {};
        },
        onSessionExpired: (next) => {
          expiredListener = next;
          return () => {};
        },
      },
      senders: () => ({
        senderOf: (session) => senders.get(session),
        senderOfSessionId: () => undefined,
      }),
      acceptsRemoteControl: () => accepts,
      driver: (projectId) => drivers.get(projectId) ?? { kind: "vacant" },
    });
    route = new WorkerWaitRoute({
      observe: (next) => {
        listener = next;
        return () => {};
      },
      isAssistantTerminal: (terminalId) => lanePanes.has(terminalId),
      laneOf: (terminalId) => lanePanes.get(terminalId) ?? null,
      liveGeneration: (terminalId) => generations.get(terminalId) ?? null,
      receiverFor: (projectId) => hostLanes.get(projectId) ?? offers.receiverFor(projectId),
      coordinator: (projectId) => offers.receiverFor(projectId),
      launchedByAssistant: () => true,
      coveredByNotice: () => null,
      coveredByWatch: () => null,
      receiverStopped: (run, since) =>
        run.shell !== undefined ? offers.stoppedSince(run, since) : false,
      queueNotice: (_lane, wake, receiver) => {
        if (receiver.shell !== undefined) offers.offer(receiver, wake);
        else localLines.push(wake);
      },
      now: () => Date.now(),
      newId: () => `id-${++ids}`,
    });
    offChanged = onHostWorkerReceiversChanged(() => route.receiversChanged());
  });

  afterEach(() => {
    offChanged();
    route.dispose();
    offers.dispose();
    vi.useRealTimers();
  });

  it("offers a worker whose project runs no Assistant here to the Shell's coordinator, typed only under its grant", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();

    const [offer] = shell.offers();
    expect(offer).toMatchObject({
      coordinator: COORDINATOR,
      signal: "wait",
      agents: [{ terminalId: "w1", projectId: "proj-1", waitingReason: "approval", since: 9_000 }],
    });
    expect(offer!.agents[0]).not.toHaveProperty("hostId");

    const granted = claim(shell, offer!.offerId);
    expect(granted).toMatchObject({ status: "granted", claim: 1, agents: [{ terminalId: "w1" }] });
    result(shell, offer!.offerId, "delivered");
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS * 4);
    expect(shell.offers()).toHaveLength(1);
    expect(localLines).toEqual([]);
  });

  it("holds a wait for the next Shell to enroll when none is linked", async () => {
    hear("w1");
    await settle();
    const shell = connect("link-a", "shell-a");
    expect(shell.offers()).toEqual([]);
    enroll(shell);
    await vi.advanceTimersByTimeAsync(0);
    expect(shell.offers().map((offer) => offer.agents[0]!.terminalId)).toEqual(["w1"]);
  });

  it.each(["approval", "question"] as const)(
    "offers a project lane's own %s to the coordinator above it",
    async (waitingReason) => {
      const shell = connect("link-a", "shell-a");
      enroll(shell);
      lanePanes.set("lane-pane", "proj-1");
      hear("lane-pane", { waitingReason, incarnation: 7 });
      await settle();
      expect(shell.offers()).toMatchObject([
        { signal: "lane", agents: [{ terminalId: "lane-pane", waitingReason }] },
      ]);
    }
  );

  it("never grants one Shell's offer to another, even on its live claim number", async () => {
    const a = connect("link-a", "shell-a");
    const b = connect("link-b", "shell-b");
    enroll(a);
    hear("w1");
    await settle();
    const [offer] = a.offers();
    expect(claim(a, offer!.offerId, 1).status).toBe("granted");
    expect(claim(b, offer!.offerId, 1)).toEqual({ status: "withdrawn" });
    expect(claim(b, offer!.offerId, 2)).toEqual({ status: "withdrawn" });
    // Nor does its word on the line count.
    result(b, offer!.offerId, "unused", 1);
    result(b, offer!.offerId, "stopped");
    result(b, offer!.offerId, "delivered");
    expect(claim(a, offer!.offerId, 1).status).toBe("granted");
    startLane();
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS + 1);
    expect(localLines).toEqual([]);
  });

  it("keeps a grant even when the Shell's answer to the offer itself comes back a refusal", async () => {
    const shell = connect("link-a", "shell-a");
    let answer: (value: unknown) => void = () => {};
    shell.offerAnswer = () => new Promise((resolve) => (answer = resolve));
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    expect(claim(shell, offer!.offerId).status).toBe("granted");
    answer({ queued: false });
    startLane();
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS + 1);
    expect(localLines).toEqual([]);
    expect(shell.revoked()).toEqual([]);
  });

  it("answers a repeated claim with the rows it granted, whatever the wait read since", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    const first = claim(shell, offer!.offerId, 1);
    hear("w1", { waitingReason: "question", refined: true, seenAt: 9_500 });
    expect(claim(shell, offer!.offerId, 1)).toEqual(first);
  });

  it("looks again at an unclaimed offer on time, however busy another offer keeps it", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    vi.setSystemTime(Date.now() + 1_000);
    hear("w2", { projectId: "proj-2", seenAt: Date.now() });
    await settle();
    const [first, second] = shell.offers();
    expect(second!.agents[0]!.terminalId).toBe("w2");
    startLane("proj-1");
    // A claim and its lapse every two seconds on the other offer.
    for (let n = 1; n <= 4; n++) {
      expect(claim(shell, second!.offerId, n).status).toBe("granted");
      result(shell, second!.offerId, "unused", n);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(shell.revoked()).toEqual([first!.offerId]);
  });

  it("takes the person's Stop for waits offered before it, never for one seen after the offer went out", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    vi.setSystemTime(Date.now() + 3_000);
    hear("w2", { seenAt: Date.now() });
    await vi.advanceTimersByTimeAsync(1_000);
    result(shell, offer!.offerId, "stopped");
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS * 4);
    const told = shell.offers().flatMap((entry) => entry.agents.map((agent) => agent.terminalId));
    expect(told).toEqual(["w1", "w2"]);
  });

  it("takes an unclaimed offer back when a lane starts here, and refuses the late claim", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();

    hostLanes.set("proj-1", {
      projectId: "proj-1",
      slot: 0,
      sessionId: "lane-0",
      terminalId: "lane-pane",
      launchGeneration: 7,
    });
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS);
    // The route sends what moved on its next turn.
    await vi.advanceTimersByTimeAsync(1);

    expect(shell.revoked()).toEqual([offer!.offerId]);
    expect(localLines.map((wake) => wake.workerWaits?.agents[0]?.terminalId)).toEqual(["w1"]);
    expect(claim(shell, offer!.offerId)).toEqual({ status: "withdrawn" });
  });

  it("keeps a granted line its Shell's while it may be typed there, even once a lane starts", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    expect(claim(shell, offer!.offerId).status).toBe("granted");

    hostLanes.set("proj-1", {
      projectId: "proj-1",
      slot: 0,
      sessionId: "lane-0",
      terminalId: "lane-pane",
      launchGeneration: 7,
    });
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS * 3);
    expect(localLines).toEqual([]);
    expect(shell.revoked()).toEqual([]);

    result(shell, offer!.offerId, "delivered");
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS * 4);
    expect(localLines).toEqual([]);
  });

  it("lets a lapsed grant be taken back, but never on an older claim's late word", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    expect(claim(shell, offer!.offerId, 1).status).toBe("granted");
    // A second claim says the first grant went untyped.
    expect(claim(shell, offer!.offerId, 2)).toMatchObject({ status: "granted", claim: 2 });
    // Claim 1's lapse arriving now says nothing of grant 2.
    result(shell, offer!.offerId, "unused", 1);

    hostLanes.set("proj-1", {
      projectId: "proj-1",
      slot: 0,
      sessionId: "lane-0",
      terminalId: "lane-pane",
      launchGeneration: 7,
    });
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS);
    expect(localLines).toEqual([]);

    result(shell, offer!.offerId, "unused", 2);
    await vi.advanceTimersByTimeAsync(WORKER_OFFER_RECHECK_MS + 1);
    expect(shell.revoked()).toEqual([offer!.offerId]);
    expect(localLines.map((wake) => wake.workerWaits?.agents[0]?.terminalId)).toEqual(["w1"]);
  });

  it("re-answers a claim whose grant was lost on the way, without reserving it twice", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    const first = claim(shell, offer!.offerId, 1);
    expect(claim(shell, offer!.offerId, 1)).toEqual(first);
    result(shell, offer!.offerId, "delivered");
    expect(claim(shell, offer!.offerId, 3)).toEqual({ status: "withdrawn" });
  });

  it("counts a grant whose result never comes as told", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    claim(shell, offer!.offerId);
    await vi.advanceTimersByTimeAsync(WORKER_GRANT_HOLD_MS + WORKER_WAIT_RETRY_MS * 4);
    expect(shell.offers()).toHaveLength(1);
    expect(claim(shell, offer!.offerId, 2)).toEqual({ status: "withdrawn" });
  });

  it("offers a line the Shell refused again later, and a lapsed one never twice at once", async () => {
    const shell = connect("link-a", "shell-a");
    shell.offerAnswer = async () => ({ queued: false });
    enroll(shell);
    hear("w1");
    await settle();
    expect(shell.offers()).toHaveLength(1);
    shell.offerAnswer = async () => ({ queued: true });
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS);
    expect(shell.offers()).toHaveLength(2);
  });

  it("never offers a wait again to a coordinator whose notices the person stopped", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    result(shell, offer!.offerId, "stopped");
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS * 4);
    expect(shell.offers()).toHaveLength(1);

    // A wait that began after the stop is a new one.
    vi.setSystemTime(Date.now() + 1_000);
    hear("w2", { seenAt: Date.now() });
    await settle();
    expect(shell.offers().map((entry) => entry.agents[0]!.terminalId)).toEqual(["w1", "w2"]);
  });

  it("closes a wait the coordinator's own watch told", async () => {
    const shell = connect("link-a", "shell-a");
    enroll(shell);
    hear("w1");
    await settle();
    const [offer] = shell.offers();
    result(shell, offer!.offerId, "covered");
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_RETRY_MS * 4);
    expect(shell.offers()).toHaveLength(1);
  });

  describe("which Shell hears a project", () => {
    it("is the one whose view drives it, while it is linked", () => {
      const a = connect("link-a", "shell-a");
      const b = connect("link-b", "shell-b");
      enroll(a);
      enroll(b, 1, { ...COORDINATOR, helpSessionId: "g-b" });
      drivers.set("proj-1", { kind: "link", linkSessionId: "link-b" });
      expect(offers.receiverFor("proj-1")?.shell).toEqual({
        senderId: "shell-b",
        helpSessionId: "g-b",
      });
      b.isOpen = false;
      expect(offers.receiverFor("proj-1")).toBeNull();
    });

    it("is none while a window here drives it or its driver is away", () => {
      enroll(connect("link-a", "shell-a"));
      drivers.set("proj-1", { kind: "here-or-away" });
      expect(offers.receiverFor("proj-1")).toBeNull();
    });

    it("is the first linked Shell by sender while nobody drives it", () => {
      const b = connect("link-b", "shell-b");
      const a = connect("link-a", "shell-a");
      enroll(b, 1, { ...COORDINATOR, helpSessionId: "g-b" });
      enroll(a);
      expect(offers.receiverFor("proj-1")?.shell?.senderId).toBe("shell-a");
      a.isOpen = false;
      expect(offers.receiverFor("proj-1")?.shell?.senderId).toBe("shell-b");
    });

    it("is none while this host accepts no remote control", () => {
      enroll(connect("link-a", "shell-a"));
      accepts = false;
      expect(offers.receiverFor("proj-1")).toBeNull();
    });

    it("is another receiver once the Shell's coordinator relaunches, and none once it withdraws", () => {
      const a = connect("link-a", "shell-a");
      enroll(a);
      const before = offers.receiverFor("proj-1")!;
      enroll(a, 2, { ...COORDINATOR, launchGeneration: 5 });
      const after = offers.receiverFor("proj-1")!;
      expect(after.launchGeneration).toBe(5);
      expect(after).not.toEqual(before);
      // An older enrollment arriving late changes nothing, nor one as old.
      enroll(a, 1, COORDINATOR);
      enroll(a, 2, COORDINATOR);
      expect(offers.receiverFor("proj-1")!.launchGeneration).toBe(5);
      enroll(a, 3, null);
      expect(offers.receiverFor("proj-1")).toBeNull();
      // Withdrawn stays withdrawn against a late one, on this link or another.
      enroll(a, 2, COORDINATOR);
      const again = connect("link-a2", "shell-a");
      enroll(again, 2, COORDINATOR);
      expect(offers.receiverFor("proj-1")).toBeNull();
      // A new run of that Shell counts from its own first enrollment.
      enroll(again, 1, { ...COORDINATOR, launchGeneration: 9 }, "run-2");
      expect(offers.receiverFor("proj-1")!.launchGeneration).toBe(9);
    });

    it("moves nothing when a Shell tells it again what it already knew", () => {
      let changes = 0;
      const off = onHostWorkerReceiversChanged(() => changes++);
      const a = connect("link-a", "shell-a");
      enroll(a, 1);
      const settled = changes;
      enroll(a, 2);
      expect(changes).toBe(settled);
      enroll(a, 3, { ...COORDINATOR, launchGeneration: 5 });
      expect(changes).toBe(settled + 1);
      // The repeat still counted: an older change arriving late is ignored.
      enroll(a, 2, COORDINATOR);
      expect(offers.receiverFor("proj-1")!.launchGeneration).toBe(5);
      off();
    });

    it("forgets a Shell whose link expired, but not how far its enrollments got", () => {
      const a = connect("link-a", "shell-a");
      enroll(a, 3);
      expiredListener?.({ sessionId: "link-a" });
      expect(offers.receiverFor("proj-1")).toBeNull();
      const b = connect("link-b", "shell-a");
      enroll(b, 2);
      expect(offers.receiverFor("proj-1")).toBeNull();
      enroll(b, 4);
      expect(offers.receiverFor("proj-1")?.shell?.senderId).toBe("shell-a");
    });

    it("hears nothing from a session that proved no sender", async () => {
      const shell = connect("link-a", "shell-a");
      enroll(shell);
      hear("w1");
      await settle();
      const [offer] = shell.offers();
      senders.delete(shell.session);
      expect(() => enroll(shell, 2, null)).toThrow(/authenticated/);
      expect(() => claim(shell, offer!.offerId)).toThrow(/authenticated/);
      expect(() => result(shell, offer!.offerId, "delivered")).toThrow(/authenticated/);
    });
  });
});
