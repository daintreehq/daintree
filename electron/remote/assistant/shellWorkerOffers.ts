import type { HostId } from "../../../shared/types/remoteHosts.js";
import { evaluateWakeGate, wakeGateOptionsFor } from "../../../shared/utils/terminalWakeGate.js";
import {
  LANE_WAKE_LONGEST_PENDING_MS,
  type LaneWake,
  type LaneWakeCheck,
  type LaneWakeOutcome,
  type NotifyTerminalInfo,
} from "../../services/mcp-server/terminalNotify.js";
import type { WorkerSignalAgent } from "../../services/mcp-server/noticeFormat.js";
import { createLogger } from "../../utils/logger.js";
import type { OpenRun } from "./HostCallRuntime.js";
import type { WorkerOfferReceiver } from "./HostControlLinkClient.js";
import {
  WORKER_GRANT_HOLD_MS,
  type WorkerClaimAnswer,
  type WorkerClaimPayload,
  type WorkerCoordinator,
  type WorkerOfferAgent,
  type WorkerOfferAnswer,
  type WorkerOfferPayload,
  type WorkerResultOutcome,
  type WorkerResultPayload,
  type WorkerRevokePayload,
} from "./linkMethods.js";

const logger = createLogger("main:ShellWorkerOffers");

/**
 * How long a grant may be typed under once it arrives: past the notice
 * line's next look at a held line, and never past half the host's hold on
 * it, counted from when the claim was sent.
 */
export const WORKER_GRANT_MS = 15_000;
/** Tries at telling a host what became of its line, a few seconds apart. */
const RESULT_TRIES = 3;
const RESULT_RETRY_MS = 5_000;
/**
 * Lines one host may have on the coordinator's notice line at once: a
 * quarter of it, so its own lines and the person's answers always find room.
 * More are held here, off the line, until one of that host's leaves it.
 */
export const MAX_HOST_OFFERS_QUEUED = 8;
/** Offers one host may have here in all; past it one is refused, and retried as a full line's is. */
export const MAX_HOST_OFFERS_HELD = 64;
/** How often each host is told again which run coordinates here, if that changed unseen. */
export const WORKER_ENROLL_RECHECK_MS = 30_000;
/** How often each host is told it again regardless, mending whatever it may have heard out of order. */
export const WORKER_ENROLL_REFRESH_MS = 5 * 60_000;

export interface ShellWorkerOffersDeps {
  /** The global Assistant coordinating here now, running; null when none does. */
  coordinator(): OpenRun | null;
  /** The hosts this Shell knows. */
  hosts(): readonly HostId[];
  /** The person's "assistant control" switch for a host. */
  controlEnabled(hostId: HostId): boolean;
  hostName(hostId: HostId): string;
  /** What the coordinator's own agent watches say of a host's wait since `since`, on the host's clock. */
  watchCovers(
    run: OpenRun,
    hostId: HostId,
    terminalId: string,
    since: number
  ): "told" | "pending" | null;
  /** Whether the person stopped a pane's notices at or after `since`. */
  stoppedSince(terminalId: string, since: number): boolean;
  queueNotice(
    lane: { helpSessionId: string; terminalId: string; projectId: string },
    wake: LaneWake
  ): void;
  link(): {
    enrollWorkers(
      hostId: HostId,
      coordinator: WorkerCoordinator | null,
      refresh?: boolean
    ): Promise<void>;
    claimWorkerOffer(hostId: HostId, payload: WorkerClaimPayload): Promise<WorkerClaimAnswer>;
    reportWorkerOffer(hostId: HostId, payload: WorkerResultPayload): Promise<void>;
  } | null;
  now?: () => number;
  grantMs?: number;
  resultRetryMs?: number;
  enrollRecheckMs?: number;
}

interface ShellOffer {
  key: string;
  hostId: HostId;
  offerId: string;
  signal: WorkerOfferPayload["signal"];
  agents: readonly WorkerOfferAgent[];
  /** The coordinator it was queued for. */
  run: OpenRun;
  /** On the coordinator's notice line; false while held here for room on it. */
  onLine: boolean;
  receivedAt: number;
  wake: LaneWake;
  /** Claims sent so far; the next is numbered one past it. */
  claims: number;
  claiming: boolean;
  grant: {
    claim: number;
    until: number;
    agents: readonly WorkerOfferAgent[];
    timer: ReturnType<typeof setTimeout>;
  } | null;
  /** The last recheck found it ready to type under its grant. */
  armed: boolean;
  /** Rows the coordinator's own watches already told, left off its line. */
  watched: ReadonlySet<string>;
  typing: boolean;
  revoked: boolean;
  covered: boolean;
  done: boolean;
}

function runKey(run: OpenRun): string {
  return `${run.sessionId}\u0000${run.terminalId}\u0000${run.launchGeneration}`;
}

function laneOf(run: OpenRun): { helpSessionId: string; terminalId: string; projectId: string } {
  return { helpSessionId: run.sessionId, terminalId: run.terminalId, projectId: run.projectId };
}

function sameCoordinator(run: OpenRun, coordinator: WorkerCoordinator): boolean {
  return (
    run.sessionId === coordinator.helpSessionId &&
    run.terminalId === coordinator.terminalId &&
    run.launchGeneration === coordinator.launchGeneration
  );
}

/** A host's row, as this Shell names its agents. */
function agentOn(hostId: HostId, row: WorkerOfferAgent): WorkerSignalAgent {
  const { since: _since, ...agent } = row;
  return { ...agent, hostId };
}

/**
 * The Shell's side of a host's standing-route fallback (#18343): it tells
 * each host it links to which run coordinates here, and puts the lines a
 * host offers that coordinator on its notice line. A line is typed only
 * under a grant the host gives just before: when the notice line finds the
 * coordinator's prompt free, the line claims it, and holds until the grant
 * arrives. A grant lapses unused after a while, and the host may then take
 * the line back, as it does once a lane of its own hears those workers.
 */
export class ShellWorkerOffers implements WorkerOfferReceiver {
  private readonly offers = new Map<string, ShellOffer>();
  private readonly now: () => number;
  private readonly grantMs: number;
  private readonly resultRetryMs: number;
  /** A run confirmed with no event of its own, or a send that failed, is told on the next pass. */
  private readonly enrollTimer: ReturnType<typeof setInterval>;
  private refreshedAt: number;
  private disposed = false;

  constructor(private readonly deps: ShellWorkerOffersDeps) {
    this.now = deps.now ?? Date.now;
    this.grantMs = deps.grantMs ?? WORKER_GRANT_MS;
    this.resultRetryMs = deps.resultRetryMs ?? RESULT_RETRY_MS;
    this.refreshedAt = this.now();
    this.enrollTimer = setInterval(() => {
      const refresh = this.now() - this.refreshedAt >= WORKER_ENROLL_REFRESH_MS;
      if (refresh) this.refreshedAt = this.now();
      this.reconcile(refresh);
    }, deps.enrollRecheckMs ?? WORKER_ENROLL_RECHECK_MS);
    this.enrollTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.enrollTimer);
    // Queued lines stay on the notice line until it looks again: none may be typed now.
    for (const offer of this.offers.values()) {
      if (offer.grant !== null) clearTimeout(offer.grant.timer);
      offer.grant = null;
      offer.done = true;
    }
    this.offers.clear();
  }

  /** Tells each host linked now which run coordinates here, if that changed or `refresh` asks. */
  reconcile(refresh = false): void {
    if (this.disposed) return;
    let hosts: readonly HostId[];
    try {
      hosts = this.deps.hosts();
    } catch (error) {
      logger.warn("Couldn't read the hosts to enroll with", { error });
      return;
    }
    for (const hostId of hosts) this.enroll(hostId, refresh);
  }

  sessionOpened(hostId: HostId): void {
    if (this.disposed) return;
    // The host let go of every unclaimed offer when the link before this one dropped.
    for (const offer of [...this.offers.values()]) {
      if (offer.hostId !== hostId || offer.grant !== null || offer.typing) continue;
      offer.revoked = true;
      if (!offer.onLine) this.finish(offer, null);
    }
    this.enroll(hostId);
  }

  receiveOffer(hostId: HostId, payload: WorkerOfferPayload): WorkerOfferAnswer {
    const run = this.deps.coordinator();
    if (
      this.disposed ||
      run === null ||
      !sameCoordinator(run, payload.coordinator) ||
      !this.deps.controlEnabled(hostId)
    ) {
      return { queued: false };
    }
    const key = `${hostId}\u0000${payload.offerId}`;
    if (this.offers.has(key)) return { queued: true };
    let onLine = 0;
    let held = 0;
    for (const queued of this.offers.values()) {
      if (queued.hostId !== hostId) continue;
      if (queued.onLine) onLine++;
      else held++;
    }
    if (onLine + held >= MAX_HOST_OFFERS_HELD) return { queued: false };
    const wake: LaneWake = {
      id: `ho-${payload.offerId}`,
      kind: "worker-wait",
      maxPendingMs: LANE_WAKE_LONGEST_PENDING_MS,
      recheck: (info) => this.recheck(offer, info),
      beforeType: () => this.beforeType(offer),
      report: (outcome) => this.report(offer, outcome),
    };
    const offer: ShellOffer = {
      key,
      hostId,
      offerId: payload.offerId,
      signal: payload.signal,
      agents: payload.agents,
      run,
      onLine: false,
      receivedAt: this.now(),
      wake,
      claims: 0,
      claiming: false,
      grant: null,
      armed: false,
      watched: new Set(),
      typing: false,
      revoked: false,
      covered: false,
      done: false,
    };
    wake.workerWaits = this.waitsOf(offer, payload.agents);
    this.offers.set(key, offer);
    if (onLine >= MAX_HOST_OFFERS_QUEUED) return { queued: true };
    offer.onLine = true;
    try {
      this.deps.queueNotice(laneOf(run), offer.wake);
    } catch (error) {
      logger.warn("Couldn't queue a host's worker line", { error });
      this.offers.delete(key);
      return { queued: false };
    }
    return { queued: true };
  }

  receiveRevoke(hostId: HostId, { offerIds }: WorkerRevokePayload): null {
    for (const offerId of offerIds) {
      const offer = this.offers.get(`${hostId}\u0000${offerId}`);
      // A line already being typed went out under its grant.
      if (offer === undefined || offer.typing) continue;
      offer.revoked = true;
      if (!offer.onLine) this.finish(offer, null);
    }
    return null;
  }

  /** Never throws: it runs inside other listeners, whose own work must go on. */
  private enroll(hostId: HostId, refresh = false): void {
    try {
      const link = this.deps.link();
      if (link === null) return;
      const run = this.deps.controlEnabled(hostId) ? this.deps.coordinator() : null;
      const coordinator =
        run === null
          ? null
          : {
              helpSessionId: run.sessionId,
              terminalId: run.terminalId,
              launchGeneration: run.launchGeneration,
            };
      link.enrollWorkers(hostId, coordinator, refresh).catch(() => {});
    } catch (error) {
      logger.warn("Couldn't tell a host which run coordinates here", { hostId, error });
    }
  }

  private waitsOf(
    offer: ShellOffer,
    rows: readonly WorkerOfferAgent[]
  ): NonNullable<LaneWake["workerWaits"]> {
    return {
      agents: rows
        .filter((row) => !offer.watched.has(row.terminalId))
        .map((row) => agentOn(offer.hostId, row)),
      global: true,
      ...(offer.signal !== "wait" ? { signal: offer.signal } : {}),
      hostName: this.deps.hostName(offer.hostId),
    };
  }

  /**
   * Ready only under a live grant. Without one, a delivery attempt that
   * finds the coordinator's prompt free claims it, and the line holds until
   * the grant arrives; the notice line comes back to it on its next sweep.
   */
  private recheck(offer: ShellOffer, info?: NotifyTerminalInfo): LaneWakeCheck {
    offer.armed = false;
    if (offer.done || offer.revoked) return { kind: "unavailable", reason: "withdrawn" };
    const run = this.deps.coordinator();
    if (run === null || runKey(run) !== runKey(offer.run)) {
      return { kind: "unavailable", reason: "relaunched" };
    }
    if (!this.deps.controlEnabled(offer.hostId)) {
      return { kind: "unavailable", reason: "control-off" };
    }
    const rows = offer.grant?.agents ?? offer.agents;
    if (offer.signal !== "ask") {
      const watched = new Set<string>();
      let pending = false;
      for (const row of rows) {
        const said = this.deps.watchCovers(run, offer.hostId, row.terminalId, row.since);
        if (said === "told") watched.add(row.terminalId);
        else if (said === "pending") pending = true;
      }
      if (watched.size === rows.length) {
        offer.covered = true;
        return { kind: "unavailable", reason: "covered" };
      }
      // Its watch is about to tell some of it: the line waits for that, as a standing route's does.
      if (pending) return { kind: "held", reason: "watch" };
      offer.watched = watched;
    }
    const grant = offer.grant;
    if (grant !== null && this.now() < grant.until) {
      offer.wake.workerWaits = this.waitsOf(offer, grant.agents);
      offer.armed = true;
      return { kind: "ready" };
    }
    if (
      info !== undefined &&
      !offer.claiming &&
      evaluateWakeGate(info, wakeGateOptionsFor(info.detectedAgentId)).kind === "ready"
    ) {
      void this.claim(offer);
    }
    return { kind: "held", reason: "host-grant" };
  }

  private async claim(offer: ShellOffer): Promise<void> {
    const link = this.deps.link();
    if (link === null) return;
    offer.claiming = true;
    const claim = ++offer.claims;
    const sentAt = this.now();
    let answer: WorkerClaimAnswer | null = null;
    try {
      answer = await link.claimWorkerOffer(offer.hostId, { offerId: offer.offerId, claim });
    } catch (error) {
      logger.debug("Couldn't claim a host's worker line", { hostId: offer.hostId, error });
    } finally {
      offer.claiming = false;
    }
    if (this.offers.get(offer.key) !== offer || offer.done) return;
    if (answer === null) {
      // The host may have granted it with the answer lost: it goes untyped under that claim.
      this.tell(offer, "unused", claim);
      return;
    }
    if (answer.status === "withdrawn") {
      offer.revoked = true;
      return;
    }
    if (answer.claim !== claim) return;
    const until = Math.min(this.now() + this.grantMs, sentAt + WORKER_GRANT_HOLD_MS / 2);
    if (offer.grant !== null) clearTimeout(offer.grant.timer);
    const timer = setTimeout(
      () => {
        if (offer.grant?.timer !== timer || offer.typing || offer.done) return;
        offer.grant = null;
        offer.armed = false;
        // Untyped: the host may take it back until this coordinator's prompt is free again.
        this.tell(offer, "unused", claim);
      },
      Math.max(0, until - this.now())
    );
    timer.unref?.();
    offer.grant = { claim, until, agents: answer.agents, timer };
  }

  private beforeType(offer: ShellOffer): boolean {
    if (
      !offer.armed ||
      offer.grant === null ||
      this.now() >= offer.grant.until ||
      offer.done ||
      offer.revoked
    ) {
      // Off the line for good with no report: the host hears it ended untyped.
      this.finish(offer, offer.revoked ? null : "unavailable");
      return false;
    }
    clearTimeout(offer.grant.timer);
    offer.typing = true;
    offer.armed = false;
    return true;
  }

  private report(offer: ShellOffer, outcome: LaneWakeOutcome): void {
    if (outcome.kind === "held") return;
    if (offer.typing) {
      this.finish(offer, outcome.kind === "unavailable" ? "unavailable" : outcome.kind);
      return;
    }
    if (offer.revoked) {
      this.finish(offer, null);
      return;
    }
    if (offer.covered) {
      this.finish(offer, "covered");
      return;
    }
    // The person's Stop on the coordinator's pane ends its lines: not offered to it again.
    this.finish(
      offer,
      this.deps.stoppedSince(offer.run.terminalId, offer.receivedAt) ? "stopped" : "unavailable"
    );
  }

  private finish(offer: ShellOffer, outcome: WorkerResultOutcome | null): void {
    if (offer.done) return;
    offer.done = true;
    if (offer.grant !== null) clearTimeout(offer.grant.timer);
    offer.grant = null;
    if (this.offers.get(offer.key) === offer) this.offers.delete(offer.key);
    if (outcome !== null) this.tell(offer, outcome);
    if (offer.onLine) this.promote(offer.hostId);
  }

  /** One of a host's lines left the notice line: the first it has held here takes its place. */
  private promote(hostId: HostId): void {
    if (this.disposed) return;
    for (const next of this.offers.values()) {
      if (next.hostId !== hostId || next.onLine) continue;
      // The person's Stop that ended the line it waited behind ends it too.
      if (this.deps.stoppedSince(next.run.terminalId, next.receivedAt)) {
        this.finish(next, "stopped");
        continue;
      }
      next.onLine = true;
      try {
        this.deps.queueNotice(laneOf(next.run), next.wake);
      } catch (error) {
        logger.warn("Couldn't queue a host's worker line", { error });
        // Its own end puts the next one on.
        this.finish(next, "unavailable");
      }
      return;
    }
  }

  /** Best effort: a host that never hears takes an unclaimed line back, and counts a granted one as told. */
  private tell(offer: ShellOffer, outcome: WorkerResultOutcome, claim?: number, tries = 1): void {
    const link = this.deps.link();
    if (link === null || this.disposed) return;
    const payload: WorkerResultPayload = {
      offerId: offer.offerId,
      outcome,
      ...(claim !== undefined ? { claim } : {}),
    };
    link.reportWorkerOffer(offer.hostId, payload).catch((error: unknown) => {
      if (tries >= RESULT_TRIES || this.disposed) {
        logger.debug("Couldn't tell a host what became of its worker line", { error });
        return;
      }
      // A lapse already overtaken by a newer claim says nothing any more.
      if (outcome === "unused" && (offer.done || offer.claims !== claim)) return;
      const timer = setTimeout(
        () => this.tell(offer, outcome, claim, tries + 1),
        this.resultRetryMs
      );
      timer.unref?.();
    });
  }
}
