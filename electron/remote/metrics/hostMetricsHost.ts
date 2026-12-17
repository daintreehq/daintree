import type {
  HostFleetTargetList,
  HostLinkActivity,
  HostWorktreeReport,
  RemoteProcessInventory,
} from "../../../shared/types/ipc/hostMetrics.js";
import type { ProcessInventorySnapshot } from "../../../shared/types/processes.js";
import type { NotificationSettings } from "../../../shared/types/ipc/api.js";
import type { HostRestartImpact } from "../../../shared/types/ipc/remoteHosts.js";
import type { HostMetricsSummary } from "../../../shared/types/remoteHosts.js";
import type { AgentState } from "../../../shared/types/agent.js";
import { isScheduledQuietNow } from "../../../shared/utils/quietHours.js";
import { Lane } from "../link/frames.js";
import { ControlKind, type LinkClientInfo } from "../link/messages.js";
import type { LinkSession } from "../link/session.js";
import { elapsedSince, stampNow, type ElapsedStamp } from "../link/elapsed.js";
import { EmptyPayloadSchema } from "../host/linkMethods.js";
import type { FleetCaller } from "./hostOps.js";
import { WorktreeChangeWatch } from "./worktreeChanges.js";
import { boundProcessInventory } from "./processInventoryWire.js";
import {
  MAX_METRICS_ID_CHARS,
  MAX_RESTART_SHELLS,
  AgentUsageDemandSchema,
  MetricsLinkMethod,
  SubmitFleetPayloadSchema,
  type AgentStopChangePayload,
  type AgentWaitingPayload,
  type AttentionPayload,
} from "./linkMethods.js";
import { agentWaitingOf } from "./agentWaiting.js";
import { agentStopChangeOf, type AgentStopChange } from "./agentStops.js";
import { createLogger } from "../../utils/logger.js";
import { createKeyedLogLimiter } from "../../utils/keyedLogLimiter.js";
import type { TerminalInputWriter } from "../../../shared/types/terminalInputWriter.js";

const logger = createLogger("main:hostMetricsHost");
const logLimiter = createKeyedLogLimiter();

/** The slice of the host server this needs: every attached session, now and later. */
export interface MetricsSessionContext {
  session: LinkSession;
  client: LinkClientInfo;
  /** This host's own id for the session; fleet submits are authorized by it. */
  sessionId: string;
}

export interface MetricsSessionSource {
  readonly sessions: ReadonlyArray<MetricsSessionContext>;
  onSession(listener: (ctx: MetricsSessionContext) => void): () => void;
}

export interface MetricsHostDeps {
  loop: {
    subscribe(listener: (summary: HostMetricsSummary) => void): () => void;
    latest(): HostMetricsSummary | null;
    /** How old a summary is by this host's own clocks; null when it can't say. */
    ageOf?(summary: HostMetricsSummary): number | null;
  };
  /**
   * Wants this host's agent usage readings (#17318) for as long as it samples
   * for a Shell that tracks usage, so its summaries carry them; returns the release.
   */
  watchAgentUsage?(): () => void;
  /**
   * Whether this host's own usage tracking switch is on (#17981). Off, it reads
   * usage for no Shell and sends none. Absent reads as on.
   */
  agentUsageTracking?(): boolean;
  /** Told when this host's own switch changes. */
  onAgentUsageTrackingChanged?(listener: () => void): () => void;
  listFleetTargets(): Promise<HostFleetTargetList>;
  submitFleet(
    terminalId: string,
    text: string,
    caller: FleetCaller,
    opId: string | null,
    writer?: TerminalInputWriter
  ): Promise<void>;
  listWorktrees(): Promise<HostWorktreeReport>;
  /** This host's terminals and running operations: what a restart would end here. */
  restartTerminals(): Promise<LocalRestartTerminals>;
  /**
   * Told when something the worktree list shows may have changed: a worktree
   * came, went or moved branch, or an agent's state did. Called freely; the
   * list is read again and compared before any Shell hears about it.
   */
  onWorktreesMaybeChanged(listener: () => void): () => void;
  /** How long a burst of those is gathered; the default outside tests. */
  worktreesChangedDelayMs?: number;
  /**
   * Told when which projects are registered here changed (added, removed,
   * moved, renamed): what a Shell's match of its project against this host
   * depends on. Agent activity never calls it.
   */
  onProjectsChanged(listener: () => void): () => void;
  /**
   * Told when one of this host's agents starts waiting, or its waiting reason
   * changes while it waits (#16188).
   */
  onAgentWaiting(listener: (payload: WaitingEvent) => void): () => void;
  /**
   * Whether this host's own route takes a wait it is about to send to one of
   * its project lanes (#18343), asked once a Shell will hear it: a yes is
   * marked on the wait, and promises it back should no lane take it. Absent, none is.
   */
  heldForLane?(seen: AgentWaitingPayload): boolean;
  /** Told of a wait the route said a lane holds and then handed back (#18343). */
  onWaitHandedBack?(listener: (seen: AgentWaitingPayload) => void): () => void;
  /**
   * Told when one of this host's agents stops, or a stop it reported no
   * longer stands (#17933).
   */
  onAgentStopChanges(listener: (change: AgentStopChange) => void): () => void;
  /**
   * Whether this host takes work from other machines' assistants: only then
   * are its agents' waits sent for their watches, as their directory is read.
   */
  acceptsRemoteControl(): boolean;
  /**
   * This host's own notification settings under `projectId`'s overrides,
   * which decide only for a Shell that never sent its own choices (one from
   * before #14701).
   */
  notificationSettings(
    projectId: string | null
  ): Pick<
    NotificationSettings,
    | "enabled"
    | "waitingEnabled"
    | "quietHoursEnabled"
    | "quietHoursStartMin"
    | "quietHoursEndMin"
    | "quietHoursWeekdays"
  >;
  /** Whether the Shell decides which of this host's agents alert it, by its own settings. */
  shellDecides(clientId: string): boolean;
  now(): number;
  /** This machine's clocks, dating agents' stops against each link's start; the real ones by default. */
  clock?(): ElapsedStamp;
}

/** What a restart ends on this machine, before the attached Shells are added. */
export type LocalRestartTerminals = Omit<
  NonNullable<HostRestartImpact["detail"]>,
  "otherShells" | "shellIds"
>;

/** A waiting agent before this host's policy has been applied. */
export type WaitingEvent = Omit<AttentionPayload, "quiet" | "projectId"> & {
  projectId: string | null;
  previousState: AgentState;
  /** What a Shell's agent watches are sent of it. */
  seen: AgentWaitingPayload;
};

/** Only an agent that stopped working pages a person: a reason refined while it waits never does. */
function announcesToPeople(event: WaitingEvent): boolean {
  return event.previousState === "working" || event.previousState === "directing";
}

/**
 * One machine's verdict on a waiting agent from its own settings: not
 * announced at all with waiting notifications off, quiet (inbox only) during
 * its quiet hours. A Shell judges each host's agents by its own (#14701); a
 * host judges for a Shell from before that, which can't.
 */
export function waitingPolicy(
  settings: ReturnType<MetricsHostDeps["notificationSettings"]>,
  now: Date
): "silent" | "quiet" | "announce" {
  if (settings.enabled === false || settings.waitingEnabled === false) return "silent";
  return isScheduledQuietNow(settings, now) ? "quiet" : "announce";
}

/** This host's own verdict; one it can't read announces nothing. */
function hostWaitingPolicy(
  deps: Pick<MetricsHostDeps, "notificationSettings">,
  projectId: string | null,
  now: number
): ReturnType<typeof waitingPolicy> {
  try {
    return waitingPolicy(deps.notificationSettings(projectId), new Date(now));
  } catch (error) {
    const suppressedCount = logLimiter.take("read-notification-settings");
    if (suppressedCount !== null) {
      logger.warn("Couldn't read notification settings", { error, suppressedCount });
    }
    return "silent";
  }
}

/** One reminder per agent per window and Shell: a flapping FSM must not page a Shell repeatedly. */
export const ATTENTION_COOLDOWN_MS = 60_000;

function postSummary(
  session: LinkSession,
  summary: HostMetricsSummary,
  loop: MetricsHostDeps["loop"],
  withUsage: boolean
): void {
  if (!session.isOpen) return;
  // Stamped as it is posted, so a cached sample handed to a new Shell carries its real age (#14462).
  const timing = { sampleAgeMs: loop.ageOf?.(summary) ?? null, afterPing: session.peerPingNonce };
  // A Shell that doesn't track usage, or a host that doesn't, gets none (#17981).
  const { agentUsage: _agentUsage, ...withoutUsage } = summary;
  try {
    // A full queue drops this frame; the next one follows in a few seconds.
    session.post({
      lane: Lane.CONTROL,
      kind: ControlKind.HOST_SUMMARY,
      body: { ...(withUsage ? summary : withoutUsage), timing },
    });
  } catch (error) {
    const suppressedCount = logLimiter.take("post-summary");
    if (suppressedCount !== null) {
      logger.warn("Couldn't post a summary", { error, suppressedCount });
    }
  }
}

function stripHostId<T extends { hostId: string }>(entry: T): Omit<T, "hostId"> {
  const { hostId: _hostId, ...rest } = entry;
  return rest;
}

/**
 * Host side of the overview and fleet features. Every attached Shell gets
 * this host's summary each sample, whether or not it shows any of its
 * projects, and can list its agents and worktrees and submit fleet prompts.
 * Agents that start waiting are announced to every Shell; each Shell decides
 * whether its user opted in to hearing about this host.
 */
export function installHostMetricsHostWith(
  server: MetricsSessionSource,
  deps: MetricsHostDeps
): () => void {
  const wired = new WeakSet<LinkSession>();
  const lastAttention = new Map<string, number>();
  /** Per session, whether its Shell tracks usage, as its calls say. */
  const usageWanted = new WeakMap<LinkSession, boolean>();
  const hostTracks = (): boolean => deps.agentUsageTracking?.() ?? true;
  const sendsUsage = (session: LinkSession): boolean =>
    hostTracks() && usageWanted.get(session) !== false;

  // Read only while some Shell is attached, and told only when what it shows moved.
  const worktrees = new WorktreeChangeWatch({
    list: deps.listWorktrees,
    delayMs: deps.worktreesChangedDelayMs,
    active: () => server.sessions.some((ctx) => ctx.session.isOpen),
    changed: () => {
      for (const ctx of server.sessions) {
        if (!ctx.session.isOpen) continue;
        ctx.session.call(MetricsLinkMethod.WORKTREES_CHANGED, null).catch(() => {
          // A Shell that can't take it now reads the list when it next shows it.
        });
      }
    },
  });
  const listWorktrees = async () => {
    const report = await deps.listWorktrees();
    worktrees.heard(report);
    return report;
  };

  const wire = ({ session, sessionId, client }: MetricsSessionContext): void => {
    if (wired.has(session)) return;
    wired.add(session);
    // A Shell from before #17981 can't say, and has always had usage. One that
    // can says again as its session opens, and nothing is read or sent for it
    // until then: it may have turned tracking off since its HELLO.
    usageWanted.set(session, client.agentUsage === undefined);
    session.registerCallHandler(
      MetricsLinkMethod.AGENT_USAGE_DEMAND,
      AgentUsageDemandSchema,
      ({ enabled }) => {
        usageWanted.set(session, enabled);
        reconcileUsage();
        return null;
      }
    );
    session.onClose(() => reconcileUsage());
    session.registerCallHandler(
      MetricsLinkMethod.LIST_FLEET_TARGETS,
      EmptyPayloadSchema,
      async () => {
        const { targets, complete } = await deps.listFleetTargets();
        return { targets: targets.map(stripHostId), complete };
      }
    );
    session.registerCallHandler(
      MetricsLinkMethod.SUBMIT_FLEET,
      SubmitFleetPayloadSchema,
      async ({ terminalId, text, opId, writer }) => {
        await deps.submitFleet(
          terminalId,
          text,
          { kind: "remote", sessionId },
          opId ?? null,
          writer
        );
        return null;
      }
    );
    // An older Shell asks only for the worktrees it can show.
    session.registerCallHandler(MetricsLinkMethod.LIST_WORKTREES, EmptyPayloadSchema, async () =>
      (await listWorktrees()).entries.map(stripHostId)
    );
    session.registerCallHandler(
      MetricsLinkMethod.LIST_WORKTREE_REPORT,
      EmptyPayloadSchema,
      async () => {
        const { entries, unread } = await listWorktrees();
        return { entries: entries.map(stripHostId), unread };
      }
    );
    session.registerCallHandler(
      MetricsLinkMethod.RESTART_IMPACT,
      EmptyPayloadSchema,
      async (): Promise<HostRestartImpact> => {
        const local = await deps.restartTerminals();
        // Every other Shell attached now loses its session with the restart.
        const others = new Map<string, string>();
        for (const other of server.sessions) {
          if (!other.session.isOpen || other.client.clientId === client.clientId) continue;
          if (others.size >= MAX_RESTART_SHELLS) break;
          others.set(other.client.clientId, other.client.clientName);
        }
        return {
          detail: { ...local, otherShells: [...others.values()], shellIds: [...others.keys()] },
          agents: null,
        };
      }
    );
    const latest = deps.loop.latest();
    if (latest) postSummary(session, latest, deps.loop, sendsUsage(session));
  };

  for (const ctx of server.sessions) wire(ctx);
  const offSession = server.onSession((ctx) => {
    wire(ctx);
    ensureLoop();
  });

  const offWorktrees = deps.onWorktreesMaybeChanged(() => worktrees.poke());
  const offProjects = deps.onProjectsChanged(() => {
    for (const ctx of server.sessions) {
      if (!ctx.session.isOpen) continue;
      ctx.session.call(MetricsLinkMethod.PROJECTS_CHANGED, null).catch(() => {
        // A Shell that can't take it now asks again when it next matches a project here.
      });
    }
  });

  // Sample only while some Shell is attached; the loop stops itself when the last one leaves.
  let offLoop: (() => void) | null = null;
  let releaseUsage: (() => void) | null = null;
  let disposed = false;
  /**
   * A host watched only through its Shells' summaries reads its own quota on
   * its own clock: while it samples, its own switch is on, and an attached
   * Shell tracks usage (#17981).
   */
  const reconcileUsage = (): void => {
    const wanted =
      !disposed &&
      offLoop !== null &&
      hostTracks() &&
      server.sessions.some((ctx) => ctx.session.isOpen && usageWanted.get(ctx.session) !== false);
    if (wanted && releaseUsage === null) {
      releaseUsage = deps.watchAgentUsage?.() ?? null;
    } else if (!wanted && releaseUsage !== null) {
      const release = releaseUsage;
      releaseUsage = null;
      release();
    }
  };
  const stopLoop = (): void => {
    offLoop?.();
    offLoop = null;
    reconcileUsage();
  };
  const ensureLoop = (): void => {
    if (!offLoop) {
      offLoop = deps.loop.subscribe((summary) => {
        const sessions = server.sessions.filter((ctx) => ctx.session.isOpen);
        if (sessions.length === 0) {
          stopLoop();
          return;
        }
        for (const ctx of sessions) {
          postSummary(ctx.session, summary, deps.loop, sendsUsage(ctx.session));
        }
        // A project closed or removed fires none of the worktree events; the
        // sample tick catches it, and the signature keeps it from saying more.
        worktrees.poke();
      });
    }
    reconcileUsage();
  };
  if (server.sessions.length > 0) ensureLoop();
  const offTracking = deps.onAgentUsageTrackingChanged?.(reconcileUsage) ?? (() => {});

  const offWaiting = deps.onAgentWaiting((event) => {
    // Sent first, so a Shell hears it before the same transition's attention.
    if (deps.acceptsRemoteControl()) {
      let seen: AgentWaitingPayload | null = null;
      for (const ctx of server.sessions) {
        if (!ctx.session.isOpen) continue;
        seen ??=
          deps.heldForLane?.(event.seen) === true ? { ...event.seen, heldFor: "lane" } : event.seen;
        ctx.session.call(MetricsLinkMethod.AGENT_WAITING, seen).catch(() => {
          // A Shell from before it, or one that can't take it now: no watch there was told.
        });
      }
    }
    if (!announcesToPeople(event)) return;
    const now = deps.now();
    // Read once, and only for a Shell that leaves the verdict to this host.
    let hostPolicy: ReturnType<typeof waitingPolicy> | undefined;
    for (const ctx of server.sessions) {
      if (!ctx.session.isOpen) continue;
      // Per Shell: one this host held an agent back from isn't then held
      // back by the reminder another Shell was sent.
      const key = `${ctx.client.clientId}\0${event.terminalId}`;
      const last = lastAttention.get(key);
      if (last !== undefined && now - last < ATTENTION_COOLDOWN_MS) continue;
      let quiet = false;
      if (!deps.shellDecides(ctx.client.clientId)) {
        hostPolicy ??= hostWaitingPolicy(deps, event.projectId, now);
        if (hostPolicy === "silent") continue;
        quiet = hostPolicy === "quiet";
      }
      lastAttention.set(key, now);
      const payload: AttentionPayload = {
        kind: event.kind,
        terminalId: event.terminalId,
        projectId: event.projectId,
        projectName: event.projectName,
        agentName: event.agentName,
        quiet,
      };
      ctx.session.call(MetricsLinkMethod.ATTENTION, payload).catch(() => {
        // A Shell that can't take it now has nothing to retry: the agent's state is on screen.
      });
    }
    if (lastAttention.size > 1000) {
      for (const [key, at] of lastAttention) {
        if (now - at >= ATTENTION_COOLDOWN_MS) lastAttention.delete(key);
      }
    }
  });

  // What the route promised a lane here and no one took goes to every Shell's watches (#18343).
  const offHandedBack =
    deps.onWaitHandedBack?.((seen) => {
      if (!deps.acceptsRemoteControl()) return;
      for (const ctx of server.sessions) {
        if (!ctx.session.isOpen) continue;
        ctx.session.call(MetricsLinkMethod.AGENT_WAIT_HANDED_BACK, seen).catch(() => {
          // A Shell from before it left nothing to a lane, so nothing there is owed.
        });
      }
    }) ?? (() => {});

  // Only to a Shell that said it reads them, and once: a Shell whose link is
  // down when an agent stops never hears of it, rather than hearing late, nor
  // on the link that comes up after: a stop older than the link was seen while
  // there was none. Ages, not times, are compared, so a clock stepped back
  // can't make a fresh stop look older than its link.
  const offStops = deps.onAgentStopChanges((change) => {
    const at = (deps.clock ?? stampNow)();
    const ageMs = Math.max(0, at.wall - change.seenAt);
    for (const ctx of server.sessions) {
      if (!ctx.session.isOpen || ctx.client.agentStopChanges !== true) continue;
      if (change.stopped && ageMs > elapsedSince(ctx.session.startedAt, at)) continue;
      const payload: AgentStopChangePayload = {
        ...change,
        ageMs,
        afterPing: ctx.session.peerPingNonce,
      };
      ctx.session.call(MetricsLinkMethod.AGENT_STOP_CHANGED, payload).catch(() => {
        // Nothing to retry: sent again later, it would be late.
      });
    }
  });

  return () => {
    offSession();
    offTracking();
    stopLoop();
    disposed = true;
    offWaiting();
    offHandedBack();
    offStops();
    offWorktrees();
    offProjects();
    worktrees.dispose();
  };
}

/**
 * Answer every attached Shell's `LINK_ACTIVITY`: what this host saw happen to
 * its links, who drives each project, and who is attached. Installed apart
 * from the summaries because what it reads exists only once the listener has
 * its leases and sessions wired.
 */
export function installLinkActivityHost(
  server: MetricsSessionSource,
  read: () => HostLinkActivity
): () => void {
  const wired = new WeakSet<LinkSession>();
  const wire = ({ session }: MetricsSessionContext): void => {
    if (wired.has(session)) return;
    wired.add(session);
    session.registerCallHandler(MetricsLinkMethod.LINK_ACTIVITY, EmptyPayloadSchema, read);
  };
  for (const ctx of server.sessions) wire(ctx);
  return server.onSession(wire);
}

/**
 * Answer every attached Shell's `PROCESS_INVENTORY` with this host's
 * processes, read afresh for each call and bounded for the link. A summary-only
 * session gets it too: no view needs to be bound. Nothing here ends a process.
 */
export function installProcessInventoryHost(
  server: MetricsSessionSource,
  read: () => Promise<ProcessInventorySnapshot>
): () => void {
  const wired = new WeakSet<LinkSession>();
  const wire = ({ session }: MetricsSessionContext): void => {
    if (wired.has(session)) return;
    wired.add(session);
    session.registerCallHandler(
      MetricsLinkMethod.PROCESS_INVENTORY,
      EmptyPayloadSchema,
      async (): Promise<RemoteProcessInventory> => boundProcessInventory(await read())
    );
  };
  for (const ctx of server.sessions) wire(ctx);
  return server.onSession(wire);
}

/** Wire the real sampler, fleet and worktree reads and agent-state events into a host server. */
export async function installHostMetricsHost(
  server: MetricsSessionSource,
  acceptsRemoteControl: () => boolean
): Promise<() => void> {
  const [
    { getLocalSummaryLoop },
    ops,
    { events },
    { projectStore },
    { getPtyClient, getRunAttentionServiceRef },
    registry,
    { agentNotificationService },
    { getAgentUsageWatch },
    { isAgentUsageTrackingEnabled, onAgentUsageTrackingChanged },
    { getRemoteService },
    { onWorkerWaitHandedBack },
  ] = await Promise.all([
    import("./localLoop.js"),
    import("./hostOps.js"),
    import("../../services/events.js"),
    import("../../services/ProjectStore.js"),
    import("../../window/serviceRefs.js"),
    import("../../../shared/config/agentRegistry.js"),
    import("../../services/AgentNotificationService.js"),
    import("../../services/agentUsage/AgentUsageWatch.js"),
    import("../../services/agentUsage/AgentUsageTracking.js"),
    import("../runtime.js"),
    import("../assistant/workerWaitRoute.js"),
  ]);
  return installHostMetricsHostWith(server, {
    loop: getLocalSummaryLoop(),
    watchAgentUsage: () => getAgentUsageWatch().acquire(),
    agentUsageTracking: isAgentUsageTrackingEnabled,
    onAgentUsageTrackingChanged: (listener) => onAgentUsageTrackingChanged(() => listener()),
    listFleetTargets: ops.listLocalFleetTargets,
    submitFleet: ops.submitLocalFleet,
    listWorktrees: ops.listLocalWorktrees,
    restartTerminals: ops.listLocalRestartTerminals,
    onWorktreesMaybeChanged: ops.onLocalWorktreesMaybeChanged,
    onProjectsChanged: ops.onLocalProjectsChanged,
    onAgentWaiting(listener) {
      let listening = true;
      const off = events.on("agent:state-changed", (payload) => {
        const seen = agentWaitingOf(payload, getPtyClient());
        if (seen === null) return;
        const projectId = seen.projectId;
        const project = projectId ? projectStore.getProjectById(projectId) : null;
        const agentName = payload.agentId
          ? (registry.getAgentConfig(payload.agentId)?.name ?? payload.agentId)
          : null;
        const event: WaitingEvent = {
          kind: "waiting",
          terminalId: seen.terminalId,
          projectId,
          projectName: project?.name ?? null,
          agentName,
          previousState: payload.previousState,
          seen,
        };
        // Once every listener of this change ran, so the route has heard the wait it may hold (#18343).
        queueMicrotask(() => {
          if (listening) listener(event);
        });
      });
      return () => {
        listening = false;
        off();
      };
    },
    heldForLane: (seen) =>
      getRemoteService("workerWaitRoute")?.holdForLane(seen.terminalId, seen.incarnation) === true,
    onWaitHandedBack: onWorkerWaitHandedBack,
    onAgentStopChanges(listener) {
      const projectOf = (id: string) => getPtyClient()?.getTerminalProjectId(id) ?? null;
      const facts = {
        getTerminalProjectId: projectOf,
        putAside: (id: string) => {
          const attention = getRunAttentionServiceRef();
          return (
            attention !== null &&
            (attention.getParkRecord(id) !== undefined || attention.isSnoozed(id))
          );
        },
      };
      // Put aside after its stop was sent: the stop no longer stands, and lifting it brings none back.
      const withdraw = (terminalId: string, seenAt: number) => {
        if (terminalId.length > MAX_METRICS_ID_CHARS) return;
        const projectId = projectOf(terminalId);
        listener({
          terminalId,
          projectId:
            projectId !== null && projectId.length <= MAX_METRICS_ID_CHARS ? projectId : null,
          stopped: false,
          state: null,
          seenAt,
        });
      };
      const offs = [
        events.on("agent:state-changed", (payload) => {
          const change = agentStopChangeOf(payload, facts);
          if (change !== null) listener(change);
        }),
        events.on("terminal:park-changed", (payload) => {
          if (payload.parked) withdraw(payload.id, payload.timestamp);
        }),
        events.on("terminal:snooze-changed", (payload) => {
          if (payload.snoozed) withdraw(payload.id, payload.timestamp);
        }),
      ];
      return () => {
        for (const off of offs) off();
      };
    },
    notificationSettings: (projectId) => projectStore.getEffectiveNotificationSettings(projectId),
    shellDecides: (clientId) => agentNotificationService.hasShellPolicy(clientId),
    acceptsRemoteControl,
    now: Date.now,
  });
}
