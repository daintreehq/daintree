import {
  HOST_WATCH_AGENTS_MAX,
  HOST_WATCH_DEFAULT_WAITING_REASONS,
} from "../../../shared/types/hostControl.js";
import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import { LOCAL_HOST_ID } from "../../../shared/types/remoteHosts.js";
import { NOTIFY_TARGET_SETTLE_MS } from "../../../shared/types/terminalNotify.js";
import {
  LANE_WAKE_LONGEST_PENDING_MS,
  type LaneWake,
  type LaneWakeCheck,
  type LaneWakeOutcome,
} from "../../services/mcp-server/terminalNotify.js";
import type { WorkerSignal, WorkerSignalAgent } from "../../services/mcp-server/noticeFormat.js";
import { createLogger } from "../../utils/logger.js";
import type { AgentWaitingHeard } from "../metrics/agentWaiting.js";
import type { AgentWaitingPayload } from "../metrics/linkMethods.js";
import type { OpenRun } from "./HostCallRuntime.js";

const logger = createLogger("main:WorkerWaitRoute");

declare module "../runtime.js" {
  interface RemoteServices {
    workerWaitRoute: Pick<WorkerWaitRoute, "holdForLane">;
  }
}

const handedBackListeners = new Set<(wait: AgentWaitingPayload) => void>();

/**
 * Hear the waits this machine's route said one of its project lanes would
 * hear and then couldn't tell anyone (#18343), for linked Shells' watches.
 */
export function onWorkerWaitHandedBack(listener: (wait: AgentWaitingPayload) => void): () => void {
  handedBackListeners.add(listener);
  return () => {
    handedBackListeners.delete(listener);
  };
}

export function handWorkerWaitBack(wait: AgentWaitingPayload): void {
  for (const listener of [...handedBackListeners]) {
    try {
      listener(wait);
    } catch (error) {
      logger.warn("A handed-back wait's listener threw", { error });
    }
  }
}

/**
 * How long a wait holds before it is told: past a requested notice's own
 * settle, so one that covers the same wait has fired, or is settling, by then.
 */
export const WORKER_WAIT_SETTLE_MS = NOTIFY_TARGET_SETTLE_MS + 500;
/** How soon a wait another notice may still tell is looked at again. */
export const WORKER_WAIT_PENDING_RECHECK_MS = 5_000;
/** How soon a line its receiver couldn't take is offered to it again. */
export const WORKER_WAIT_RETRY_MS = 30_000;
/** Lines one wait is offered on before it is given up. */
export const WORKER_WAIT_ATTEMPTS_MAX = 3;
/** How long another notice that may still tell a wait holds it back; past this it goes out anyway. */
export const WORKER_WAIT_PENDING_MAX_MS = 10 * 60_000;
/** Waits remembered at once; past this the oldest not on a line is forgotten. */
const EPISODES_MAX = 512;
/** How long after a question is asked Decisions may not list it yet: only past this does an unlisted one count as closed. */
export const WORKER_ASK_LISTED_MS = 10_000;

/** What a worker's wait is told for: an approval, a question, or a stop on an error (#18343). */
const WORKER_REASONS: ReadonlySet<string> = new Set([
  ...HOST_WATCH_DEFAULT_WAITING_REASONS,
  "error",
]);
/** What a project lane's own wait is told to the coordinator for (#18343). */
const LANE_REASONS: ReadonlySet<string> = new Set(HOST_WATCH_DEFAULT_WAITING_REASONS);

/**
 * What another notice says of a wait: `told` once its line went out,
 * `pending` while it may still tell it, `pending-here` when that is a line
 * of the receiver's own pane, null when it won't.
 */
export type WaitCoverage = "told" | "pending" | "pending-here" | null;

/**
 * A wait already open when the route started, as this machine's directory
 * read it; with `working`, an agent working then, `seenAt` when it started.
 */
export interface OpenWait {
  terminalId: string;
  projectId: string;
  incarnation: number | null;
  waitingReason: AgentWaitingHeard["waitingReason"];
  approvalKind?: AgentWaitingHeard["approvalKind"];
  seenAt: number | null;
  working?: true;
}

/**
 * One agent's state as the route hears it: a wait, or a turn's end at `idle`
 * or `completed` (#18343), which carries no reason.
 */
export interface RouteHeard extends AgentWaitingHeard {
  /** Where a turn ended when not at a wait. */
  stoppedAs?: "idle" | "completed";
  /** It left `working` for this: a turn ended here, not a pane that opened at its prompt. */
  fromWorking?: boolean;
}

/** A question a worker put to the person through Decisions (#18343): who asked and when, never what. */
export interface WorkerAsk {
  questionId: string;
  terminalId: string;
  projectId: string;
  launchGeneration: number;
  askedAt: number;
  /** Whether Decisions still lists it open for its pane; undefined while it can't say. */
  stillOpen?: () => boolean | undefined;
}

/**
 * Who hears a signal: an Assistant run on this machine, or a controlling
 * Shell's coordinator (#18343), reached over that Shell's link. A Shell's
 * terminal id is the relay notice pane of the coordinator's relayed calls, so
 * a notice one of them asked for here counts as the receiver's own.
 */
export type RouteReceiver = OpenRun & {
  shell?: { senderId: string; helpSessionId: string };
};

/** A route line as its writer takes it. */
export interface RouteWake extends LaneWake {
  /**
   * What the line names now, each with what it counts from on this machine's
   * clock: when its wait turned actionable, its turn ended, or it was asked.
   */
  rows(): ReadonlyArray<{ agent: WorkerSignalAgent; since: number }>;
  /**
   * Puts back on the line, still queued, what `beforeType` reserved but its
   * writer then didn't type (#18343): a Shell's grant that lapsed unused.
   */
  unreserve(): void;
}

export interface WorkerWaitRouteDeps {
  /**
   * This machine's agents' state changes: `heard` when one waits or ends a
   * turn, null when it is anything else, with `workingAt` when it started
   * working and `ended` when its agent exited or its pane went to the trash.
   * Subscribed for the route's whole life.
   */
  observe(
    listener: (
      terminalId: string,
      heard: RouteHeard | null,
      workingAt?: number,
      ended?: boolean
    ) => void
  ): () => void;
  /** Questions workers put to the person from now on (#18343). Absent, none is told. */
  observeAsks?(listener: (ask: WorkerAsk) => void): () => void;
  /** Waits open now, read once at the start, for those that began before it listened. */
  readOpenWaits?(): Promise<readonly OpenWait[]>;
  /** One of the assistants' own panes, project or global: never a worker. */
  isAssistantTerminal(terminalId: string): boolean;
  /**
   * The project whose lane, running here as this machine's own, this
   * Assistant pane is (#18343); null for the global Assistant's panes and
   * any other.
   */
  laneOf(terminalId: string): string | null;
  /** The terminal's live PTY generation; null once it has none. */
  liveGeneration(terminalId: string): number | null;
  /** Who hears a project's workers now: its lowest running lane, else the global coordinator. */
  receiverFor(projectId: string): RouteReceiver | null;
  /** The global coordinator that hears a project lane's own waits (#18343). */
  coordinator(projectId: string): RouteReceiver | null;
  /**
   * Whether an Assistant launched this exact run, rather than the person or
   * another agent (#18343): the PTY launch, and the agent run inside it where known.
   */
  launchedByAssistant(
    terminalId: string,
    launchGeneration: number,
    agentIncarnation: number | null
  ): boolean;
  /**
   * What a pane's requested notice says of the wait that turned actionable at
   * `since`, `receiverPane` being the pane that would hear it from the route;
   * with `turn`, of the end of the turn that began at `since` (#18343).
   */
  coveredByNotice(
    terminalId: string,
    since: number,
    receiverPane: string,
    turn?: boolean
  ): WaitCoverage;
  /** What an agent watch the receiver armed itself says of that wait: always its own pane's. */
  coveredByWatch(run: RouteReceiver, terminalId: string, since: number): WaitCoverage;
  /** Whether the person stopped the receiver pane's notices at or after `since`. */
  receiverStopped(run: RouteReceiver, since: number): boolean;
  queueNotice(
    lane: { helpSessionId: string; terminalId: string; projectId: string },
    wake: RouteWake,
    receiver: RouteReceiver
  ): void;
  /**
   * A wait linked Shells' watches were told a project lane here holds, which
   * no lane or coordinator here could then take (#18343): it goes to those
   * watches as a wait of their own. Absent, nothing is handed back.
   */
  handBack?(wait: AgentWaitingPayload): void;
  now(): number;
  newId(): string;
}

/** One stretch of waiting or one stop by one run, or one question asked, told at most once. */
interface Episode {
  /** Its terminal's id, or for a question asked, the question's own key. */
  key: string;
  terminalId: string;
  projectId: string;
  /** A worker's state, a project lane's own (#18343), or a question a worker asked (#18343). */
  source: "worker" | "lane" | "ask";
  /**
   * The turn it ended, when it opened as the agent left `working`: when that
   * turn was seen starting, if it was, and when it ended (#18343).
   */
  turn?: { startedAt: number | null; endedAt: number };
  /**
   * When it was first seen on an approval or a question: what another notice
   * must have told for it to count, so one that reported a plain prompt doesn't.
   */
  actionableAt: number | null;
  /** When what it is told as now has held long enough: reset each time that changes. */
  settleAt?: number;
  latest: RouteHeard;
  /** When it is next looked at; null while nothing is due. */
  dueAt: number | null;
  /**
   * `queued` on a line not yet typed, `typing` once its line is being
   * written, `done` once told or given up.
   */
  told: "none" | "queued" | "typing" | "done";
  /** No Assistant heard its project when it was due: the next one seen starting looks again. */
  unreceived?: true;
  /** For a question asked: whether Decisions still lists it open. */
  stillOpen?: () => boolean | undefined;
  /** Lines it was offered on that didn't reach their receiver. */
  attempts: number;
  /** Receivers whose notices the person stopped since it turned actionable: never offered it again. */
  stoppedBy: Set<string>;
  /** The receiver the last of those was for, and when it may be offered to it again. */
  failedTo?: { key: string; retryAt: number };
  /**
   * Linked Shells were told a project lane here holds it, so their watches
   * leave it be (#18343): handed back to them if nobody here can take it.
   */
  heldForLane?: true;
  /** Nobody here took it once: never said to be a lane's again, so a later arm names it. */
  handedBack?: true;
}

function runKey(run: OpenRun): string {
  return `${run.sessionId}\u0000${run.terminalId}\u0000${run.launchGeneration}`;
}

/** The same worker run: the PTY launch and, where both name it, the agent inside it. */
function sameRun(episode: Episode, heard: AgentWaitingHeard): boolean {
  const was = episode.latest;
  if (was.incarnation !== heard.incarnation) return false;
  return (
    was.agentIncarnation === null ||
    heard.agentIncarnation === null ||
    was.agentIncarnation === heard.agentIncarnation
  );
}

function reasonIn(reasons: ReadonlySet<string>, heard: RouteHeard): boolean {
  return (
    heard.stoppedAs === undefined &&
    heard.waitingReason !== null &&
    reasons.has(heard.waitingReason)
  );
}

/** Where a turn ends that isn't a wait anyone must answer: idle, completed, or back at its prompt. */
function endsTurn(heard: RouteHeard): boolean {
  return (
    heard.stoppedAs !== undefined ||
    heard.waitingReason === null ||
    heard.waitingReason === "prompt"
  );
}

/** What an episode is told as now, or null while it is nothing a receiver hears. */
function signalOf(episode: Episode): WorkerSignal | null {
  const heard = episode.latest;
  switch (episode.source) {
    case "ask":
      return "ask";
    case "lane":
      return reasonIn(LANE_REASONS, heard) ? "lane" : null;
    case "worker":
      if (reasonIn(WORKER_REASONS, heard)) return "wait";
      return episode.turn !== undefined && endsTurn(heard) ? "finish" : null;
  }
}

/**
 * Another line will tell it: one in the receiver's own pane for as long as
 * that takes, since it reaches the receiver whenever the route's would, and
 * one in another pane only for a while.
 */
function heldBack(notice: WaitCoverage, watch: WaitCoverage, waited: number): boolean {
  if (notice === "pending-here" || watch === "pending" || watch === "pending-here") return true;
  return notice === "pending" && waited < WORKER_WAIT_PENDING_MAX_MS;
}

function agentOf(episode: Episode): WorkerSignalAgent {
  const heard = episode.latest;
  return {
    hostId: LOCAL_HOST_ID,
    projectId: episode.projectId,
    worktreeId: heard.worktreeId,
    terminalId: episode.terminalId,
    incarnation: heard.incarnation,
    agentIncarnation: heard.agentIncarnation,
    waitingReason: heard.waitingReason,
    ...(heard.waitingReason === "approval" && heard.approvalKind !== undefined
      ? { approvalKind: heard.approvalKind }
      : {}),
    seenAt: heard.seenAt,
    ...(heard.stoppedAs !== undefined ? { stoppedAs: heard.stoppedAs } : {}),
  };
}

/**
 * A project's workers' signals, told unasked to the Assistant that hears the
 * project (#18279): its lowest-numbered running lane, else the global
 * coordinator, else nobody until one starts. Starting an Assistant is the
 * opt-in. One notice per wait on an approval, a question or an error, none
 * for a wait a pane's requested notice or the receiver's own watch tells.
 *
 * Above that (#18343): a project lane's own approvals and questions go to the
 * coordinator; a turn's end of a worker an Assistant launched goes to its
 * project's receiver when no notice reported it; and a question a worker put
 * to the person goes there too, alongside the person and never in their
 * place. Any of them nobody hears yet waits for the next Assistant, while the
 * worker is still where it was seen. This machine's agents only, though on
 * a host the coordinator may be a linked Shell's, offered the line through
 * `HostWorkerOffers`.
 */
export class WorkerWaitRoute {
  /** Each run's current wait or stop by terminal, and each question asked by its own key. */
  private readonly episodes = new Map<string, Episode>();
  /** When each worker was last seen starting to work: the turn a stop ends. */
  private readonly workingSince = new Map<string, number>();
  /** While the first read of open waits runs: every terminal heard meanwhile, which it skips. */
  private seeding: Set<string> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null;
  private unsubscribeAsks: (() => void) | null;
  private disposed = false;

  constructor(private readonly deps: WorkerWaitRouteDeps) {
    this.unsubscribe = deps.observe((terminalId, heard, workingAt, ended) =>
      this.onChange(terminalId, heard, workingAt, ended)
    );
    this.unsubscribeAsks = deps.observeAsks?.((ask) => this.onAsk(ask)) ?? null;
    void this.seed();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeAsks?.();
    this.unsubscribeAsks = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.episodes.clear();
    this.workingSince.clear();
    this.seeding = null;
  }

  /** Waits open before it listened, unless their terminal was heard meanwhile. */
  private async seed(): Promise<void> {
    const read = this.deps.readOpenWaits;
    if (read === undefined) return;
    const touched = new Set<string>();
    this.seeding = touched;
    let open: readonly OpenWait[];
    try {
      open = await read();
    } catch (error) {
      logger.debug("Couldn't read the waits already open", { error });
      return;
    } finally {
      if (this.seeding === touched) this.seeding = null;
    }
    if (this.disposed) return;
    for (const wait of open) {
      if (wait.working === true) {
        this.seedTurn(wait, touched.has(wait.terminalId));
        continue;
      }
      if (touched.has(wait.terminalId) || this.episodes.has(wait.terminalId)) continue;
      this.onChange(wait.terminalId, {
        source: "event",
        terminalId: wait.terminalId,
        projectId: wait.projectId,
        worktreeId: null,
        incarnation: wait.incarnation,
        agentIncarnation: null,
        waitingReason: wait.waitingReason,
        ...(wait.approvalKind !== undefined ? { approvalKind: wait.approvalKind } : {}),
        refined: false,
        seenAt: wait.seenAt,
      });
    }
  }

  /**
   * The turn an agent working at the start is in, so a requested notice of
   * that turn's end still counts: also for a stop heard while the read ran.
   */
  private seedTurn(wait: OpenWait, touched: boolean): void {
    // A start heard since is the later one.
    if (wait.seenAt === null || this.workingSince.has(wait.terminalId)) return;
    const episode = this.episodes.get(wait.terminalId);
    const turn = episode?.turn;
    if (episode !== undefined && turn !== undefined) {
      if (
        turn.startedAt === null &&
        episode.latest.incarnation === wait.incarnation &&
        wait.seenAt <= turn.endedAt
      ) {
        turn.startedAt = wait.seenAt;
      }
      return;
    }
    if (!touched) keepNewest(this.workingSince, wait.terminalId, wait.seenAt);
  }

  /** Whoever hears a project may have changed with nobody's state changing, as at a hand-over. */
  receiversChanged(): void {
    if (!this.disposed) this.lookAgainUnreceived();
  }

  /**
   * Whether this worker's wait on an approval, a question or an error, in
   * the run `incarnation` names, goes to one of its project's lanes here
   * (#18343): a linked Shell's watch naming no project is told so and leaves
   * it be. Saying yes is a promise: should no lane or coordinator here take
   * it after all, it is handed back to those watches.
   */
  holdForLane(terminalId: string, incarnation: number | null): boolean {
    if (this.disposed) return false;
    const episode = this.episodes.get(terminalId);
    if (episode === undefined || episode.source !== "worker" || signalOf(episode) !== "wait") {
      return false;
    }
    const was = episode.latest.incarnation;
    if (incarnation !== null && was !== null && incarnation !== was) return false;
    if (episode.handedBack === true || !this.open(episode)) return false;
    const run = this.deps.receiverFor(episode.projectId);
    if (run === null || run.shell !== undefined || isGlobalAssistantId(run.projectId)) return false;
    episode.heldForLane = true;
    return true;
  }

  private onChange(
    terminalId: string,
    heard: RouteHeard | null,
    workingAt?: number,
    ended?: boolean
  ): void {
    if (this.disposed) return;
    this.seeding?.add(terminalId);
    if (this.deps.isAssistantTerminal(terminalId)) {
      // An Assistant stirring may be one starting: waits nobody heard look again.
      this.lookAgainUnreceived();
      // Only a project lane's own wait is told, and only to the coordinator above it.
      const project = heard === null ? null : this.deps.laneOf(terminalId);
      if (heard === null || project === null) {
        if (this.episodes.delete(terminalId)) this.schedule();
        return;
      }
      this.hear(terminalId, project, "lane", heard);
      return;
    }
    if (heard === null) {
      if (workingAt !== undefined) keepNewest(this.workingSince, terminalId, workingAt);
      let dropped = this.episodes.delete(terminalId);
      // A question stays to be told while the run that asked it lives, working or not.
      if (ended === true) {
        for (const [key, episode] of this.episodes) {
          if (episode.source !== "ask" || episode.terminalId !== terminalId) continue;
          this.episodes.delete(key);
          dropped = true;
        }
      }
      if (dropped) this.schedule();
      return;
    }
    if (heard.projectId === null) return;
    this.hear(terminalId, heard.projectId, "worker", heard);
  }

  private hear(
    terminalId: string,
    projectId: string,
    source: "worker" | "lane",
    heard: RouteHeard
  ): void {
    const now = this.deps.now();
    let episode = this.episodes.get(terminalId);
    // A wait entered afresh, or by another run in the same pane, is a new one. A turn's end
    // stays one stop through what it settles into, as `completed` does into its prompt.
    if (
      episode !== undefined &&
      (episode.source !== source ||
        !sameRun(episode, heard) ||
        (!heard.refined && (episode.turn === undefined || heard.fromWorking === true)))
    ) {
      this.episodes.delete(terminalId);
      episode = undefined;
    }
    const before = episode === undefined ? null : signalOf(episode);
    if (episode === undefined) {
      episode = {
        key: terminalId,
        terminalId,
        projectId,
        source,
        actionableAt: null,
        latest: heard,
        dueAt: null,
        told: "none",
        attempts: 0,
        stoppedBy: new Set(),
      };
      if (source === "worker" && heard.fromWorking === true) {
        episode.turn = {
          startedAt: this.workingSince.get(terminalId) ?? null,
          endedAt: heard.seenAt ?? now,
        };
      }
      this.remember(episode);
    } else {
      episode.latest = heard;
    }
    const signal = signalOf(episode);
    if (signal !== null && signal !== before) episode.settleAt = now + WORKER_WAIT_SETTLE_MS;
    if (signal === "wait" || signal === "lane") {
      // A prompt that becomes a question starts its settle then, as does a stop that does.
      const first = episode.actionableAt === null;
      episode.actionableAt ??= heard.seenAt ?? now;
      if (
        episode.told === "none" &&
        episode.unreceived !== true &&
        (episode.dueAt === null || first)
      ) {
        episode.dueAt = now + WORKER_WAIT_SETTLE_MS;
      }
    } else if (
      signal === "finish" &&
      episode.told === "none" &&
      episode.unreceived !== true &&
      episode.dueAt === null
    ) {
      episode.dueAt = episode.settleAt ?? now + WORKER_WAIT_SETTLE_MS;
    }
    this.schedule();
  }

  /** A question a worker asked the person: told to whoever hears its project now, alongside the person. */
  private onAsk(ask: WorkerAsk): void {
    if (this.disposed || this.deps.isAssistantTerminal(ask.terminalId)) return;
    const key = `ask\u0000${ask.questionId}`;
    if (this.episodes.has(key)) return;
    this.remember({
      key,
      terminalId: ask.terminalId,
      projectId: ask.projectId,
      source: "ask",
      actionableAt: ask.askedAt,
      latest: {
        source: "event",
        terminalId: ask.terminalId,
        projectId: ask.projectId,
        worktreeId: null,
        incarnation: ask.launchGeneration,
        agentIncarnation: null,
        waitingReason: null,
        refined: false,
        seenAt: ask.askedAt,
      },
      dueAt: this.deps.now(),
      told: "none",
      attempts: 0,
      stoppedBy: new Set(),
      ...(ask.stillOpen !== undefined ? { stillOpen: ask.stillOpen } : {}),
    });
    this.schedule();
  }

  private lookAgainUnreceived(): void {
    let any = false;
    const now = this.deps.now();
    for (const episode of this.episodes.values()) {
      if (episode.unreceived !== true) continue;
      delete episode.unreceived;
      episode.dueAt = now;
      any = true;
    }
    if (any) this.schedule();
  }

  private remember(episode: Episode): void {
    this.episodes.set(episode.key, episode);
    if (this.episodes.size <= EPISODES_MAX) return;
    // A wait on a line keeps its place: forgetting it would drop the line's word of it.
    for (const [key, old] of this.episodes) {
      if (this.episodes.size <= EPISODES_MAX) break;
      if (old.told === "queued" || old.told === "typing" || old === episode) continue;
      // Forgotten here before anyone heard it: Shells' watches told a lane would get it.
      if (old.told === "none") this.handBack(old);
      this.episodes.delete(key);
    }
  }

  /**
   * Still the wait it was: nothing replaced it, its pane runs the same launch,
   * a project lane's own is still a running lane's, and a question asked is
   * still open once Decisions has had time to list it.
   */
  private open(episode: Episode): boolean {
    if (this.episodes.get(episode.key) !== episode) return false;
    if (episode.source === "lane" && this.deps.laneOf(episode.terminalId) === null) return false;
    if (
      episode.source === "ask" &&
      this.deps.now() - (episode.actionableAt ?? 0) >= WORKER_ASK_LISTED_MS &&
      episode.stillOpen?.() === false
    ) {
      return false;
    }
    const generation = this.deps.liveGeneration(episode.terminalId);
    return (
      generation !== null &&
      (episode.latest.incarnation === null || episode.latest.incarnation === generation)
    );
  }

  /** Who hears it now: the coordinator for a project lane's own wait, else its project's receiver. */
  private receiverOf(episode: Episode): RouteReceiver | null {
    return episode.source === "lane"
      ? this.deps.coordinator(episode.projectId)
      : this.deps.receiverFor(episode.projectId);
  }

  /** What it counts from: when a wait turned actionable, when a turn ended, when a question was asked. */
  private sinceOf(episode: Episode, now: number): number {
    return episode.turn !== undefined && episode.actionableAt === null
      ? episode.turn.endedAt
      : (episode.actionableAt ?? now);
  }

  /** What a requested notice and the receiver's own watch say of it; nothing of a question asked. */
  private coverage(
    episode: Episode,
    signal: WorkerSignal,
    run: OpenRun,
    now: number
  ): { notice: WaitCoverage; watch: WaitCoverage } {
    if (signal === "ask") return { notice: null, watch: null };
    const since = this.sinceOf(episode, now);
    const turn = signal === "finish" ? episode.turn : undefined;
    return {
      notice:
        turn !== undefined
          ? this.deps.coveredByNotice(
              episode.terminalId,
              turn.startedAt ?? turn.endedAt,
              run.terminalId,
              true
            )
          : this.deps.coveredByNotice(episode.terminalId, since, run.terminalId),
      watch: this.deps.coveredByWatch(run, episode.terminalId, since),
    };
  }

  private flush(): void {
    if (this.disposed) return;
    const now = this.deps.now();
    const batches = new Map<
      string,
      { run: RouteReceiver; signal: WorkerSignal; episodes: Episode[] }
    >();
    for (const episode of this.episodes.values()) {
      if (episode.dueAt === null || episode.dueAt > now) continue;
      episode.dueAt = null;
      const signal = signalOf(episode);
      if (episode.told !== "none" || signal === null) continue;
      if (!this.open(episode)) {
        // A question answered, withdrawn or gone with its run has nothing left to tell.
        if (episode.source === "ask" && this.episodes.get(episode.key) === episode) {
          this.episodes.delete(episode.key);
        }
        continue;
      }
      // Whatever brought it here, a catch-up or a retry, what it is now holds its settle first.
      if (episode.settleAt !== undefined && episode.settleAt > now) {
        episode.dueAt = episode.settleAt;
        continue;
      }
      // A turn whose start the first read may still name waits for it, so its notice counts.
      if (signal === "finish" && episode.turn?.startedAt === null && this.seeding !== null) {
        episode.dueAt = now + WORKER_WAIT_PENDING_RECHECK_MS;
        continue;
      }
      const generation = this.deps.liveGeneration(episode.terminalId);
      if (
        signal === "finish" &&
        (generation === null ||
          !this.deps.launchedByAssistant(
            episode.terminalId,
            generation,
            episode.latest.agentIncarnation
          ))
      ) {
        // A worker the person started tells nobody when it stops: that would cost a lane a turn each time.
        this.close(episode, signal);
        continue;
      }
      const run = this.receiverOf(episode);
      if (run === null || run.terminalId === episode.terminalId) {
        episode.unreceived = true;
        this.handBack(episode);
        continue;
      }
      const key = runKey(run);
      const since = this.sinceOf(episode, now);
      // The person's Stop on a receiver is never undone: the next one is looked for when one starts.
      if (episode.stoppedBy.has(key) || this.deps.receiverStopped(run, since)) {
        episode.stoppedBy.add(key);
        episode.unreceived = true;
        // The person's Stop is for that lane: Shells' watches that left it to the lane hear it.
        this.handBack(episode);
        continue;
      }
      if (episode.failedTo?.key === key && now < episode.failedTo.retryAt) {
        episode.dueAt = episode.failedTo.retryAt;
        continue;
      }
      const { notice, watch } = this.coverage(episode, signal, run, now);
      if (notice === "told" || watch === "told") {
        this.close(episode, signal);
        continue;
      }
      if (heldBack(notice, watch, now - since)) {
        episode.dueAt = now + WORKER_WAIT_PENDING_RECHECK_MS;
        continue;
      }
      const batchKey = `${key}\u0000${signal}`;
      const batch = batches.get(batchKey) ?? { run, signal, episodes: [] };
      batch.episodes.push(episode);
      batches.set(batchKey, batch);
    }
    for (const { run, signal, episodes } of batches.values()) {
      // Every one a line tells is named on it.
      for (let at = 0; at < episodes.length; at += HOST_WATCH_AGENTS_MAX) {
        this.tell(run, signal, episodes.slice(at, at + HOST_WATCH_AGENTS_MAX));
      }
    }
    this.schedule();
  }

  /** One line for one receiver, pinned to it: a wait that moves to another goes to that one. */
  private tell(run: RouteReceiver, signal: WorkerSignal, episodes: Episode[]): void {
    const key = runKey(run);
    let pending = [...episodes];
    for (const episode of pending) episode.told = "queued";
    const global = isGlobalAssistantId(run.projectId);
    const waits = (): NonNullable<LaneWake["workerWaits"]> => ({
      agents: pending.map(agentOf),
      global,
      ...(signal !== "wait" ? { signal } : {}),
    });
    const wake: RouteWake = {
      id: `ww-${this.deps.newId()}`,
      kind: "worker-wait",
      workerWaits: waits(),
      rows: () => {
        const now = this.deps.now();
        return pending.map((episode) => ({
          agent: agentOf(episode),
          since: this.sinceOf(episode, now),
        }));
      },
      maxPendingMs: LANE_WAKE_LONGEST_PENDING_MS,
      recheck: (): LaneWakeCheck => {
        if (this.disposed) return { kind: "unavailable", reason: "relaunched" };
        pending = this.keep(key, signal, pending);
        wake.workerWaits = waits();
        return pending.length > 0 ? { kind: "ready" } : { kind: "unavailable", reason: "moved-on" };
      },
      // A false here ends the wake unreported, so `keep` already let go of what it dropped.
      beforeType: () => {
        if (this.disposed) return false;
        pending = this.keep(key, signal, pending);
        wake.workerWaits = waits();
        if (pending.length === 0) return false;
        for (const episode of pending) episode.told = "typing";
        return true;
      },
      unreserve: () => {
        if (this.disposed) return;
        for (const episode of pending) if (episode.told === "typing") episode.told = "queued";
      },
      report: (outcome: LaneWakeOutcome) => {
        if (outcome.kind === "held") return;
        if (outcome.kind === "unavailable") {
          // Never written, even once typing began (the host refused it at admission).
          for (const episode of pending) this.release(episode, key, signal);
          this.schedule();
        } else {
          // Delivered, or perhaps written: never told twice.
          for (const episode of pending) {
            if (episode.told !== "typing") continue;
            // A Shell that may never have had it, its link gone: the others' watches skipped it.
            if (outcome.kind === "ambiguous" && run.shell !== undefined) this.handBack(episode);
            this.close(episode, signal);
          }
        }
        pending = [];
      },
    };
    try {
      this.deps.queueNotice(
        { helpSessionId: run.sessionId, terminalId: run.terminalId, projectId: run.projectId },
        wake,
        run
      );
    } catch (error) {
      logger.warn("Couldn't queue a worker wait's notice", { error });
      for (const episode of pending) this.release(episode, key, signal);
    }
  }

  /**
   * What a line still carries for its receiver: one that ended drops out, one
   * a requested notice or the receiver's watch told meanwhile is done, one
   * that another line is about to tell waits for it as `flush` would, one
   * that is something else now goes as that once it has held, and one whose
   * receiver changed goes to the new one.
   */
  private keep(key: string, signal: WorkerSignal, pending: Episode[]): Episode[] {
    const kept: Episode[] = [];
    let moved = false;
    const now = this.deps.now();
    for (const episode of pending) {
      if (episode.told !== "queued") continue;
      if (!this.open(episode)) {
        // Its pane runs another launch now: whatever it waits on is a new wait.
        if (this.episodes.get(episode.key) === episode) this.episodes.delete(episode.key);
        continue;
      }
      const as = signalOf(episode);
      if (as === null) {
        // Back at a plain prompt: it waits to become actionable again.
        episode.told = "none";
        episode.dueAt = null;
        continue;
      }
      // Something else now, or something else and back since it was queued: it holds that settle.
      if (as !== signal || (episode.settleAt !== undefined && episode.settleAt > now)) {
        episode.told = "none";
        episode.dueAt = Math.max(now, episode.settleAt ?? now);
        moved = true;
        continue;
      }
      const run = this.receiverOf(episode);
      if (run === null || runKey(run) !== key) {
        episode.told = "none";
        episode.dueAt = now;
        moved = true;
        continue;
      }
      // Told meanwhile by a line the route didn't type, or about to be: not told twice.
      const { notice, watch } = this.coverage(episode, signal, run, now);
      if (notice === "told" || watch === "told") {
        this.close(episode, signal);
        continue;
      }
      if (heldBack(notice, watch, now - this.sinceOf(episode, now))) {
        episode.told = "none";
        episode.dueAt = now + WORKER_WAIT_PENDING_RECHECK_MS;
        moved = true;
        continue;
      }
      kept.push(episode);
    }
    if (moved) this.schedule();
    return kept;
  }

  /** A line that never reached its receiver: offered again, to it only after a while, a few times. */
  private release(episode: Episode, failedTo: string, signal: WorkerSignal): void {
    if (episode.told !== "queued" && episode.told !== "typing") return;
    episode.attempts += 1;
    if (episode.attempts >= WORKER_WAIT_ATTEMPTS_MAX) {
      this.handBack(episode);
      this.close(episode, signal);
      return;
    }
    const now = this.deps.now();
    episode.told = "none";
    episode.failedTo = { key: failedTo, retryAt: now + WORKER_WAIT_RETRY_MS };
    if (this.open(episode)) episode.dueAt = now;
  }

  /**
   * A wait linked Shells were told a lane here holds, which nobody here can
   * take now: their watches hear it as their own, once (#18343).
   */
  private handBack(episode: Episode): void {
    // Whatever it is now, a prompt or a turn's end: what it turns into again is no lane's.
    episode.handedBack = true;
    if (episode.heldForLane !== true) return;
    delete episode.heldForLane;
    const handBack = this.deps.handBack;
    if (handBack === undefined || signalOf(episode) !== "wait" || !this.open(episode)) return;
    const heard = episode.latest;
    try {
      handBack({
        terminalId: episode.terminalId,
        projectId: episode.projectId,
        worktreeId: heard.worktreeId,
        incarnation: heard.incarnation,
        agentIncarnation: heard.agentIncarnation,
        waitingReason: heard.waitingReason,
        ...(heard.waitingReason === "approval" && heard.approvalKind !== undefined
          ? { approvalKind: heard.approvalKind }
          : {}),
        refined: false,
        seenAt: heard.seenAt ?? episode.actionableAt ?? this.deps.now(),
      });
    } catch (error) {
      logger.warn("Couldn't hand a held wait back", { error });
    }
  }

  /**
   * Nothing more to tell of what it was told as. A turn's end lets go of its
   * turn instead, so a wait the same stop turns into is still told: one it
   * turned into already, even while the stop's line was written, once it holds.
   */
  private close(episode: Episode, signal: WorkerSignal): void {
    if (signal !== "finish") {
      episode.told = "done";
      return;
    }
    delete episode.turn;
    delete episode.failedTo;
    delete episode.unreceived;
    episode.told = "none";
    episode.attempts = 0;
    if (signalOf(episode) === null) {
      episode.dueAt = null;
      return;
    }
    episode.dueAt = Math.max(this.deps.now(), episode.settleAt ?? 0);
    this.schedule();
  }

  /** One timer, to the next wait due; none while nothing is. */
  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed) return;
    let next = Number.POSITIVE_INFINITY;
    for (const episode of this.episodes.values()) {
      if (episode.dueAt !== null) next = Math.min(next, episode.dueAt);
    }
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.flush();
      },
      Math.max(0, next - this.deps.now())
    );
    this.timer.unref?.();
  }
}

/** Insert as newest, dropping the oldest once the map holds too many. */
function keepNewest<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > EPISODES_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
