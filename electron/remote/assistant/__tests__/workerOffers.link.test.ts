// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaneWake, NotifyTerminalInfo } from "../../../services/mcp-server/terminalNotify.js";
import type { LinkSession } from "../../link/session.js";
import { makeTempDir, openSessionPair, removeTempDir } from "../../link/__tests__/linkTestUtils.js";
import type { MetricsSessionContext } from "../../metrics/hostMetricsHost.js";
import type { OpenRun } from "../HostCallRuntime.js";
import { HostControlLinkClient } from "../HostControlLinkClient.js";
import { installAssistantSenderHostWith } from "../hostSenders.js";
import { HostWorkerOffers, onHostWorkerReceiversChanged } from "../hostWorkerOffers.js";
import { AssistantLinkMethod } from "../linkMethods.js";
import { SenderSessions } from "../senderSessions.js";
import { ShellWorkerOffers } from "../shellWorkerOffers.js";
import { WorkerWaitRoute, type RouteHeard } from "../workerWaitRoute.js";

/**
 * A host's standing route reaching a linked Shell's coordinator (#18343)
 * across a real link: the Shell's enrollment, the host's offer, the claim
 * made when the coordinator's prompt is free, and the grant it is typed
 * under. Only each side's notice line is a stand-in.
 */

const HOST_ID = "studio";
const CREDENTIAL = "C".repeat(43);
const COORDINATOR_RUN: OpenRun = {
  projectId: "__global__",
  slot: 0,
  sessionId: "g-1",
  terminalId: "pane-g",
  launchGeneration: 4,
};
const AT_PROMPT: NotifyTerminalInfo = {
  detectedAgentId: "claude",
  agentState: "waiting",
  waitingReason: "prompt",
  lastStateChange: 1_000,
  hasPty: true,
};

let dir: string;
let links: { host: LinkSession; client: LinkSession };
const teardowns: Array<() => void> = [];

function hostSource(session: LinkSession) {
  const ctx = {
    session,
    sessionId: "link-1",
    client: { clientName: "greg-mbp" },
  } as unknown as MetricsSessionContext;
  return { sessions: [ctx], onSession: () => () => {}, onSessionExpired: () => () => {} };
}

/** The Shell's side as `install` builds it, its coordinator's notice line a list. */
function startShell(coordinator: OpenRun | null = COORDINATOR_RUN): {
  client: HostControlLinkClient;
  wakes: LaneWake[];
} {
  const wakes: LaneWake[] = [];
  // eslint-disable-next-line prefer-const -- the client reads the receiver built after it
  let receiver: ShellWorkerOffers;
  const client = new HostControlLinkClient({
    credential: () => CREDENTIAL,
    session: async () => links.client,
    openSession: () => links.client,
    onSessionOpened: (listener) => {
      listener(HOST_ID, links.client);
      return () => {};
    },
    workerOfferReceiver: () => receiver,
  });
  receiver = new ShellWorkerOffers({
    coordinator: () => coordinator,
    hosts: () => [HOST_ID],
    controlEnabled: () => true,
    hostName: () => "studio-01",
    watchCovers: () => null,
    stoppedSince: () => false,
    queueNotice: (_lane, wake) => wakes.push(wake),
    link: () => client,
  });
  client.start();
  teardowns.push(() => {
    client.dispose();
    receiver.dispose();
  });
  return { client, wakes };
}

beforeEach(async () => {
  dir = await makeTempDir();
  links = await openSessionPair(dir);
});

afterEach(async () => {
  for (const teardown of teardowns.splice(0).reverse()) teardown();
  links.host.close("test");
  links.client.close("test");
  await removeTempDir(dir);
});

describe("a host's worker signals over a real link (#18343)", () => {
  it("reach the Shell's coordinator when no Assistant on the host hears them, typed once under a grant", async () => {
    const senders = new SenderSessions();
    const source = hostSource(links.host);
    teardowns.push(installAssistantSenderHostWith(source, { senders }));
    const offers = new HostWorkerOffers({
      server: source,
      senders: () => senders,
      acceptsRemoteControl: () => true,
      driver: () => ({ kind: "vacant" }),
    });
    let listener: ((terminalId: string, heard: RouteHeard | null) => void) | null = null;
    const route = new WorkerWaitRoute({
      observe: (next) => {
        listener = next;
        return () => {};
      },
      isAssistantTerminal: () => false,
      laneOf: () => null,
      liveGeneration: () => 3,
      receiverFor: (projectId) => offers.receiverFor(projectId),
      coordinator: (projectId) => offers.receiverFor(projectId),
      launchedByAssistant: () => true,
      coveredByNotice: () => null,
      coveredByWatch: () => null,
      receiverStopped: (run, since) => offers.stoppedSince(run, since),
      queueNotice: (_lane, wake, receiver) => offers.offer(receiver, wake),
      now: () => Date.now(),
      newId: () => "00000000-0000-4000-8000-000000000001",
    });
    const offChanged = onHostWorkerReceiversChanged(() => route.receiversChanged());
    teardowns.push(() => {
      offChanged();
      route.dispose();
      offers.dispose();
    });

    const { client, wakes } = startShell();
    await vi.waitFor(() => expect(offers.receiverFor("proj-1")?.shell?.helpSessionId).toBe("g-1"));

    listener!("w1", {
      source: "event",
      terminalId: "w1",
      projectId: "proj-1",
      worktreeId: null,
      incarnation: 3,
      agentIncarnation: 0,
      waitingReason: "approval",
      refined: false,
      seenAt: Date.now(),
    });
    await vi.waitFor(() => expect(wakes).toHaveLength(1), { timeout: 6_000 });
    const [wake] = wakes;
    expect(wake!.workerWaits).toMatchObject({
      hostName: "studio-01",
      agents: [{ hostId: HOST_ID, terminalId: "w1", waitingReason: "approval" }],
    });

    // The prompt is free: the line claims it and is typed once the grant arrives.
    expect(wake!.recheck(AT_PROMPT).kind).toBe("held");
    await vi.waitFor(() => expect(wake!.recheck(AT_PROMPT)).toEqual({ kind: "ready" }));
    expect(wake!.beforeType()).toBe(true);
    wake!.report({ kind: "delivered" });

    // Told: the host holds nothing more of it for anyone.
    await vi.waitFor(async () =>
      expect(
        await client.claimWorkerOffer(HOST_ID, {
          offerId: "ww-00000000-0000-4000-8000-000000000001",
          claim: 9,
        })
      ).toEqual({ status: "withdrawn" })
    );
  }, 15_000);

  it("tells a host on each new session that nothing coordinates here, withdrawing what it kept", async () => {
    const senders = new SenderSessions();
    const source = hostSource(links.host);
    teardowns.push(installAssistantSenderHostWith(source, { senders }));
    const offers = new HostWorkerOffers({
      server: source,
      senders: () => senders,
      acceptsRemoteControl: () => true,
      driver: () => ({ kind: "vacant" }),
    });
    teardowns.push(() => offers.dispose());
    const first = startShell();
    await vi.waitFor(() => expect(offers.receiverFor("proj-1")).not.toBeNull());
    first.client.dispose();
    // The same Shell back on a session the host resumed, its coordinator gone meanwhile.
    startShell(null);
    await vi.waitFor(() => expect(offers.receiverFor("proj-1")).toBeNull());
  });

  it("asks a host from before this once per session, and nothing after", async () => {
    const senders = new SenderSessions();
    teardowns.push(installAssistantSenderHostWith(hostSource(links.host), { senders }));
    const calls = vi.spyOn(links.client, "call");
    const { client } = startShell();
    const enrollAt = () =>
      calls.mock.calls.findIndex(([method]) => method === AssistantLinkMethod.WORKER_ENROLL);
    await vi.waitFor(() => expect(enrollAt()).toBeGreaterThanOrEqual(0));
    // The host's refusal is in before the Shell is asked to say more.
    await (calls.mock.results[enrollAt()]!.value as Promise<unknown>).catch(() => {});
    await Promise.resolve();
    await client.enrollWorkers(HOST_ID, null);
    await client.enrollWorkers(HOST_ID, null, true);
    await client.enrollWorkers(HOST_ID, {
      helpSessionId: "g-2",
      terminalId: "pane-g",
      launchGeneration: 5,
    });
    expect(
      calls.mock.calls.filter(([method]) => method === AssistantLinkMethod.WORKER_ENROLL)
    ).toHaveLength(1);
  });
});
