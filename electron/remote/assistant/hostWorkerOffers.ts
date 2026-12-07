import {
  GLOBAL_ASSISTANT_ID,
  GLOBAL_ASSISTANT_SLOT,
} from "../../../shared/config/globalAssistant.js";
import { resolveMcpDriveTarget } from "../../services/mcp-server/driveTarget.js";
import { relayOwnershipPrincipal } from "../../services/mcp-server/resourceOwnership.js";
import {
  LANE_WAKE_LONGEST_PENDING_MS,
  relayNotifyKey,
  type LaneWakeCheck,
  type LaneWakeOutcome,
} from "../../services/mcp-server/terminalNotify.js";
import { AppError } from "../../utils/errorTypes.js";
import { createLogger } from "../../utils/logger.js";
import type { LinkSession } from "../link/session.js";
import type { MetricsSessionContext, MetricsSessionSource } from "../metrics/hostMetricsHost.js";
import {
  AssistantLinkMethod,
  MAX_WORKER_REVOKE_OFFERS,
  WORKER_GRANT_HOLD_MS,
  WorkerClaimPayloadSchema,
  WorkerEnrollPayloadSchema,
  WorkerOfferAnswerSchema,
  WorkerResultPayloadSchema,
  type WorkerClaimAnswer,
  type WorkerCoordinator,
  type WorkerOfferAgent,
  type WorkerOfferPayload,
  type WorkerResultPayload,
} from "./linkMethods.js";
import type { SenderSessions } from "./senderSessions.js";
import type { RouteReceiver, RouteWake } from "./workerWaitRoute.js";

const logger = createLogger("main:HostWorkerOffers");

declare module "../runtime.js" {
  interface RemoteServices {
    hostWorkerOffers: HostWorkerOffers;
  }
}

/** How often offers not yet claimed are looked at again: a lane starting or a lease moving raises no event here. */
export const WORKER_OFFER_RECHECK_MS = 5_000;
/** How long an offer may wait for its Shell, past which it is taken back: its line's own limit, and a margin. */
const OFFER_MAX_PENDING_MS = LANE_WAKE_LONGEST_PENDING_MS + 60_000;
const CALL_TIMEOUT_MS = 15_000;

/** Who drives a project, read without telling the lease anything. */
export type WorkerOfferDriver =
  | { kind: "vacant" }
  | { kind: "link"; linkSessionId: string }
  /** One of this host's own windows, or a holder the lease keeps a place for. */
  | { kind: "here-or-away" };

/** Who drives a project by the drive lease, read without telling it a change is coming. */
export function workerOfferDriverOf(projectId: string): WorkerOfferDriver {
  const target = resolveMcpDriveTarget(projectId);
  if (target === null || target.state === "vacant") return { kind: "vacant" };
  const endpoint = target.state === "live" ? target.endpoint : null;
  return endpoint?.kind === "remote-view" && endpoint.linkSessionId !== undefined
    ? { kind: "link", linkSessionId: endpoint.linkSessionId }
    : { kind: "here-or-away" };
}

export interface HostWorkerOffersDeps {
  server: MetricsSessionSource & {
    onSessionDetached?(listener: (info: { sessionId: string }) => void): () => void;
    onSessionExpired(listener: (info: { sessionId: string }) => void): () => void;
  };
  /** Read at each use: the sender each session proved. */
  senders(): Pick<SenderSessions, "senderOf" | "senderOfSessionId"> | undefined;
  /** This host's "accept remote control" setting. */
  acceptsRemoteControl(): boolean;
  driver(projectId: string): WorkerOfferDriver;
  now?: () => number;
  recheckMs?: number;
  grantHoldMs?: number;
  callTimeoutMs?: number;
}

interface Enrollment {
  senderId: string;
  /** Null once withdrawn, kept so an older enrollment arriving late can't revive it. */
  coordinator: WorkerCoordinator | null;
  instance: string;
  revision: number;
  linkSessionId: string;
}

interface Offer {
  id: string;
  senderId: string;
  /** The route's run key for the Shell it went to. */
  receiverKey: string;
  wake: RouteWake;
  offeredAt: number;
  /** The live grant: its claim number, the rows it reserved, and its hold; absent while only offered. */
  grant?: { claim: number; agents: WorkerOfferAgent[]; timer: ReturnType<typeof setTimeout> };
  /** Claim numbers below this were already answered: one arriving late changes nothing. */
  nextClaim: number;
}

function noSender(): AppError {
  return new AppError({
    code: "PERMISSION",
    message: "This session hasn't authenticated an assistant sender",
  });
}

function runKeyOf(run: RouteReceiver): string {
  return `${run.sessionId}\u0000${run.terminalId}\u0000${run.launchGeneration}`;
}

function wireAgents(wake: RouteWake): WorkerOfferAgent[] {
  return wake.rows().map(({ agent, since }) => {
    const { hostId: _host, ...rest } = agent;
    return { ...rest, since };
  });
}

function recheckOf(wake: RouteWake): LaneWakeCheck {
  try {
    return wake.recheck();
  } catch (error) {
    logger.warn("Rechecking an offered line failed", { error });
    return { kind: "unavailable", reason: "recheck-failed" };
  }
}

function reportTo(wake: RouteWake, outcome: LaneWakeOutcome): void {
  try {
    wake.report(outcome);
  } catch (error) {
    logger.warn("Reporting an offered line's outcome failed", { error });
  }
}

const receiverListeners = new Set<() => void>();

/** Hear that the Shells this host may offer its workers' signals to changed (#18343). */
export function onHostWorkerReceiversChanged(listener: () => void): () => void {
  receiverListeners.add(listener);
  return () => {
    receiverListeners.delete(listener);
  };
}

function receiversChanged(): void {
  for (const listener of [...receiverListeners]) {
    try {
      listener();
    } catch (error) {
      logger.warn("A worker receiver listener threw", { error });
    }
  }
}

/**
 * A controlling Shell's coordinator as this host's standing route's fallback
 * (#18343): a project here with no Assistant of its own, and every project
 * lane's own wait, go to the global Assistant coordinating on a Shell linked
 * here when this host runs none. A Shell enrolls its coordinator; the route
 * offers it a line; the Shell claims the line just before typing it, and the
 * host grants only what it still holds for that Shell, reserved until the
 * Shell says what came of it. An offer not yet claimed is taken back as soon
 * as its waits go elsewhere, as when a lane starts here. A grant whose result
 * never comes back may have been typed, so it counts as told.
 */
export class HostWorkerOffers {
  private readonly enrollments = new Map<string, Enrollment>();
  private readonly offers = new Map<string, Offer>();
  /** When the person stopped each Shell coordinator's notices, by run key, on this host's clock. */
  private readonly stoppedAt = new Map<string, number>();
  private readonly wired = new WeakSet<LinkSession>();
  private readonly now: () => number;
  private readonly recheckMs: number;
  private readonly grantHoldMs: number;
  private readonly timeoutMs: number;
  private readonly offs: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly deps: HostWorkerOffersDeps) {
    this.now = deps.now ?? Date.now;
    this.recheckMs = deps.recheckMs ?? WORKER_OFFER_RECHECK_MS;
    this.grantHoldMs = deps.grantHoldMs ?? WORKER_GRANT_HOLD_MS;
    this.timeoutMs = deps.callTimeoutMs ?? CALL_TIMEOUT_MS;
    for (const ctx of deps.server.sessions) this.wire(ctx);
    this.offs.push(
      deps.server.onSession((ctx) => {
        this.wire(ctx);
        this.changed();
      })
    );
    if (deps.server.onSessionDetached) {
      this.offs.push(deps.server.onSessionDetached(() => this.changed()));
    }
    this.offs.push(
      deps.server.onSessionExpired(({ sessionId }) => {
        // Withdrawn, its revision kept against one arriving late on another link.
        for (const enrollment of this.enrollments.values()) {
          if (enrollment.linkSessionId === sessionId) enrollment.coordinator = null;
        }
        this.changed();
      })
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const offer of this.offers.values()) {
      if (offer.grant !== undefined) clearTimeout(offer.grant.timer);
      // Its Shell may still type a granted line; one only offered was never typed.
      reportTo(
        offer.wake,
        offer.grant !== undefined
          ? { kind: "ambiguous", reason: "disposed" }
          : { kind: "unavailable", reason: "disposed" }
      );
    }
    this.offers.clear();
    this.enrollments.clear();
    receiversChanged();
  }

  /** Who drives a project, or whether a Shell may be reached, may have moved with no event of this one's. */
  refresh(): void {
    this.changed();
  }

  /**
   * The Shell coordinator that hears `projectId` when nothing on this host
   * does: the one whose view drives the project, else, while nobody drives
   * it, the enrolled Shell first by sender. A project one of this host's own
   * windows drives, or whose driver is away inside the lease's reservation,
   * goes to no Shell.
   */
  receiverFor(projectId: string): RouteReceiver | null {
    if (this.disposed || this.enrollments.size === 0 || !this.deps.acceptsRemoteControl()) {
      return null;
    }
    const driver = this.deps.driver(projectId);
    const hears = (
      enrollment: Enrollment | undefined
    ): enrollment is Enrollment & {
      coordinator: WorkerCoordinator;
    } =>
      enrollment !== undefined &&
      enrollment.coordinator !== null &&
      this.linked(enrollment.senderId);
    if (driver.kind === "link") {
      const senderId = this.senderOfLink(driver.linkSessionId);
      const enrollment = senderId === undefined ? undefined : this.enrollments.get(senderId);
      return hears(enrollment) ? this.runOf(enrollment.senderId, enrollment.coordinator) : null;
    }
    if (driver.kind !== "vacant") return null;
    for (const enrollment of [...this.enrollments.values()].sort((a, b) =>
      a.senderId < b.senderId ? -1 : a.senderId > b.senderId ? 1 : 0
    )) {
      if (hears(enrollment)) return this.runOf(enrollment.senderId, enrollment.coordinator);
    }
    return null;
  }

  /** Whether the person stopped that Shell coordinator's notices at or after `since`. */
  stoppedSince(run: RouteReceiver, since: number): boolean {
    const at = this.stoppedAt.get(runKeyOf(run));
    return at !== undefined && at >= since;
  }

  /** A route line for a Shell's coordinator: offered to it, and held here until claimed. */
  offer(run: RouteReceiver, wake: RouteWake): void {
    const shell = run.shell;
    if (this.disposed || shell === undefined) {
      reportTo(wake, { kind: "unavailable", reason: "relaunched" });
      return;
    }
    const coordinator = this.enrollments.get(shell.senderId)?.coordinator ?? null;
    // Enrolled anew since the route chose it: another receiver, whose line this isn't.
    if (
      coordinator === null ||
      runKeyOf(this.runOf(shell.senderId, coordinator)) !== runKeyOf(run)
    ) {
      reportTo(wake, { kind: "unavailable", reason: "relaunched" });
      return;
    }
    const signal = wake.workerWaits?.signal ?? "wait";
    const agents = wireAgents(wake);
    if (agents.length === 0 || this.offers.has(wake.id)) {
      reportTo(wake, { kind: "unavailable", reason: "moved-on" });
      return;
    }
    const offer: Offer = {
      id: wake.id,
      senderId: shell.senderId,
      receiverKey: runKeyOf(run),
      wake,
      offeredAt: this.now(),
      nextClaim: 1,
    };
    this.offers.set(offer.id, offer);
    this.schedule();
    const session = this.sessionFor(shell.senderId);
    if (session === null) {
      this.takeBack(offer, "link-down");
      return;
    }
    const payload: WorkerOfferPayload = {
      offerId: offer.id,
      coordinator,
      signal,
      agents,
    };
    session.call(AssistantLinkMethod.WORKER_OFFER, payload, { timeoutMs: this.timeoutMs }).then(
      (answer) => {
        const parsed = WorkerOfferAnswerSchema.safeParse(answer);
        if (!parsed.success || !parsed.data.queued) this.takeBack(offer, "refused");
      },
      // Maybe queued there: a claim for an offer taken back here is answered withdrawn.
      () => this.takeBack(offer, "link-down")
    );
  }

  private wire({ session, sessionId }: MetricsSessionContext): void {
    if (this.wired.has(session)) return;
    this.wired.add(session);
    session.registerCallHandler(
      AssistantLinkMethod.WORKER_ENROLL,
      WorkerEnrollPayloadSchema,
      ({ instance, revision, coordinator }) => {
        const senderId = this.requireSender(session);
        const known = this.enrollments.get(senderId);
        // Later from the same run of the Shell wins, on whichever link; another run is newer.
        if (known !== undefined && known.instance === instance) {
          if (revision <= known.revision) return null;
          // Told again as it stood, on the same link: nothing moved.
          if (
            known.linkSessionId === sessionId &&
            JSON.stringify(known.coordinator) === JSON.stringify(coordinator)
          ) {
            known.revision = revision;
            return null;
          }
        }
        this.enrollments.set(senderId, {
          senderId,
          coordinator,
          instance,
          revision,
          linkSessionId: sessionId,
        });
        this.changed();
        return null;
      }
    );
    session.registerCallHandler(
      AssistantLinkMethod.WORKER_CLAIM,
      WorkerClaimPayloadSchema,
      ({ offerId, claim }) => this.claim(this.requireSender(session), offerId, claim)
    );
    session.registerCallHandler(
      AssistantLinkMethod.WORKER_RESULT,
      WorkerResultPayloadSchema,
      (payload) => {
        this.result(this.requireSender(session), payload);
        return null;
      }
    );
  }

  private requireSender(session: LinkSession): string {
    if (this.disposed) throw noSender();
    const senderId = this.deps.senders()?.senderOf(session);
    if (!senderId) throw noSender();
    return senderId;
  }

  /**
   * The Shell's coordinator is free to type the offer's line. A claim made
   * while a grant is live says that grant went untyped: the Shell claims
   * only while it holds none it could type under.
   */
  private claim(senderId: string, offerId: string, claim: number): WorkerClaimAnswer {
    const offer = this.offers.get(offerId);
    if (offer === undefined || offer.senderId !== senderId) return { status: "withdrawn" };
    if (claim < offer.nextClaim) {
      // The same claim again, its answer lost on the way: the same grant, reserved once.
      const grant = offer.grant;
      return grant?.claim === claim
        ? { status: "granted", claim, agents: grant.agents }
        : { status: "withdrawn" };
    }
    offer.nextClaim = claim + 1;
    if (offer.grant !== undefined) this.ungrant(offer);
    const check = recheckOf(offer.wake);
    // Reported meanwhile by a change the recheck itself set off.
    if (this.offers.get(offer.id) !== offer) return { status: "withdrawn" };
    if (check.kind !== "ready") {
      this.offers.delete(offer.id);
      reportTo(offer.wake, check);
      this.schedule();
      return { status: "withdrawn" };
    }
    let reserved: boolean;
    try {
      reserved = offer.wake.beforeType();
    } catch (error) {
      logger.warn("Reserving an offered line failed", { error });
      if (this.offers.get(offer.id) === offer) {
        this.offers.delete(offer.id);
        reportTo(offer.wake, { kind: "unavailable", reason: "reserve-failed" });
        this.schedule();
      }
      return { status: "withdrawn" };
    }
    if (this.offers.get(offer.id) !== offer) return { status: "withdrawn" };
    const agents = reserved ? wireAgents(offer.wake) : [];
    if (agents.length === 0) {
      this.offers.delete(offer.id);
      if (reserved) reportTo(offer.wake, { kind: "unavailable", reason: "moved-on" });
      this.schedule();
      return { status: "withdrawn" };
    }
    const timer = setTimeout(() => {
      if (this.offers.get(offer.id) !== offer || offer.grant?.timer !== timer) return;
      // No result and no fresh claim: its line may have been typed.
      this.offers.delete(offer.id);
      reportTo(offer.wake, { kind: "ambiguous", reason: "no-result" });
      this.schedule();
    }, this.grantHoldMs);
    timer.unref?.();
    offer.grant = { claim, agents, timer };
    this.schedule();
    return { status: "granted", claim, agents };
  }

  private result(senderId: string, { offerId, outcome, claim }: WorkerResultPayload): void {
    const offer = this.offers.get(offerId);
    if (offer === undefined || offer.senderId !== senderId) return;
    switch (outcome) {
      case "unused":
        // Only the grant it names: a later one may be being typed now.
        if (offer.grant !== undefined && offer.grant.claim === claim) {
          this.ungrant(offer);
          this.schedule();
        }
        return;
      case "delivered":
      case "ambiguous":
      case "covered":
        this.told(offer, outcome === "ambiguous" ? "ambiguous" : "delivered");
        return;
      case "stopped": {
        // The Stop came after the Shell took this offer, so after it was sent: a
        // wait seen later than that is never taken for one the person stopped.
        const at = this.stoppedAt.get(offer.receiverKey);
        if (at === undefined || offer.offeredAt > at) {
          this.stoppedAt.set(offer.receiverKey, offer.offeredAt);
        }
        this.takeBack(offer, "stopped");
        return;
      }
      case "unavailable":
        this.takeBack(offer, "shell-dropped");
        return;
    }
  }

  /** Told, by its line or the coordinator's own watch: reserved first if it was only offered. */
  private told(offer: Offer, kind: "delivered" | "ambiguous"): void {
    let reserved = offer.grant !== undefined;
    if (offer.grant !== undefined) clearTimeout(offer.grant.timer);
    else {
      try {
        reserved = offer.wake.beforeType();
      } catch (error) {
        logger.warn("Reserving a told line failed", { error });
        if (this.offers.get(offer.id) === offer) {
          this.offers.delete(offer.id);
          reportTo(offer.wake, { kind: "unavailable", reason: "reserve-failed" });
          this.schedule();
        }
        return;
      }
    }
    if (this.offers.get(offer.id) !== offer) return;
    this.offers.delete(offer.id);
    // Unreserved, all of it went elsewhere meanwhile, and the route already let go of it.
    if (reserved) {
      reportTo(offer.wake, kind === "delivered" ? { kind } : { kind, reason: "unconfirmed" });
    }
    this.schedule();
  }

  private ungrant(offer: Offer): void {
    if (offer.grant === undefined) return;
    clearTimeout(offer.grant.timer);
    delete offer.grant;
    offer.wake.unreserve();
  }

  /**
   * Untyped, and the Shell holds it no longer, or never got it: whatever of
   * it now goes elsewhere moves there unspent, and the rest is retried as a
   * line its receiver couldn't take.
   */
  private takeBack(offer: Offer, reason: string): void {
    if (this.offers.get(offer.id) !== offer) return;
    // A grant from a claim answered meanwhile is the Shell's to report on,
    // whatever the offer call itself came back with.
    if ((reason === "link-down" || reason === "refused") && offer.grant !== undefined) return;
    this.offers.delete(offer.id);
    this.ungrant(offer);
    const check = recheckOf(offer.wake);
    reportTo(offer.wake, check.kind === "unavailable" ? check : { kind: "unavailable", reason });
    this.schedule();
  }

  /** Offers not yet claimed whose waits went elsewhere, or that waited too long, come back. */
  private sweep(): void {
    if (this.disposed) return;
    const now = this.now();
    const revoked = new Map<string, string[]>();
    for (const offer of [...this.offers.values()]) {
      if (offer.grant !== undefined) continue;
      const check: LaneWakeCheck =
        now - offer.offeredAt >= OFFER_MAX_PENDING_MS
          ? { kind: "unavailable", reason: "expired" }
          : recheckOf(offer.wake);
      if (check.kind !== "unavailable" || this.offers.get(offer.id) !== offer) continue;
      this.offers.delete(offer.id);
      reportTo(offer.wake, check);
      revoked.set(offer.senderId, [...(revoked.get(offer.senderId) ?? []), offer.id]);
    }
    for (const [senderId, offerIds] of revoked) this.revoke(senderId, offerIds);
    this.schedule();
  }

  /** Best effort: a claim for one taken back is answered withdrawn anyway. */
  private revoke(senderId: string, offerIds: readonly string[]): void {
    const session = this.sessionFor(senderId);
    if (session === null) return;
    for (let at = 0; at < offerIds.length; at += MAX_WORKER_REVOKE_OFFERS) {
      session
        .call(
          AssistantLinkMethod.WORKER_REVOKE,
          { offerIds: offerIds.slice(at, at + MAX_WORKER_REVOKE_OFFERS) },
          { timeoutMs: this.timeoutMs }
        )
        .catch(() => {});
    }
  }

  private changed(): void {
    if (this.disposed) return;
    this.sweep();
    receiversChanged();
  }

  /** One timer, while any offer waits unclaimed; one already armed keeps its time. */
  private schedule(): void {
    let waiting = false;
    for (const offer of this.offers.values()) if (offer.grant === undefined) waiting = true;
    if (this.disposed || !waiting) {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
      return;
    }
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sweep();
    }, this.recheckMs);
    this.timer.unref?.();
  }

  private runOf(senderId: string, coordinator: WorkerCoordinator): RouteReceiver {
    return {
      projectId: GLOBAL_ASSISTANT_ID,
      slot: GLOBAL_ASSISTANT_SLOT,
      // The Shell's run as it enrolled it, so a relaunch there is another receiver here.
      sessionId: `shell\u0000${senderId}\u0000${coordinator.helpSessionId}\u0000${coordinator.terminalId}`,
      // The pane its relayed calls arm notices on here, so one of those counts as its own.
      terminalId: relayNotifyKey(relayOwnershipPrincipal(senderId, coordinator.helpSessionId)),
      launchGeneration: coordinator.launchGeneration,
      shell: { senderId, helpSessionId: coordinator.helpSessionId },
    };
  }

  private linked(senderId: string): boolean {
    return this.sessionFor(senderId) !== null;
  }

  private senderOfLink(linkSessionId: string): string | undefined {
    const senders = this.deps.senders();
    const ctx = this.deps.server.sessions.find((entry) => entry.sessionId === linkSessionId);
    return (
      (ctx === undefined ? undefined : senders?.senderOf(ctx.session)) ??
      senders?.senderOfSessionId(linkSessionId)
    );
  }

  /** An open session that proved `senderId`. */
  private sessionFor(senderId: string): LinkSession | null {
    const senders = this.deps.senders();
    if (senders === undefined) return null;
    for (const ctx of this.deps.server.sessions) {
      if (!ctx.session.isOpen) continue;
      const proved = senders.senderOf(ctx.session) ?? senders.senderOfSessionId(ctx.sessionId);
      if (proved === senderId) return ctx.session;
    }
    return null;
  }
}
