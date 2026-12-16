import {
  globalAssistantSessionNumber,
  type GlobalAssistantSlot,
} from "../../shared/config/globalAssistantSessions.js";
import type { AgentState, WaitingReason } from "../../shared/types/agent.js";
import type { HelpAssistantCoordinatorUsageLimit } from "../../shared/types/ipc/api.js";
import type { MainProcessToastPayload } from "../../shared/types/ipc/maps.js";

/**
 * What the offer's button carries: the session it hands from and the one it
 * hands to, each with the run it had then, so a click once either has moved
 * on hands nothing over.
 */
export interface HandCoordinationOffer {
  from: GlobalAssistantSlot;
  to: GlobalAssistantSlot;
  fromSession: string;
  toSession: string;
}

/** How often a coordinator still at a stop is looked at again, for what changed unheard. */
export const RECHECK_MS = 15_000;
/**
 * How long a session is watched before it can take the work: past the pty
 * host's settle (3 s) before it reports a stop already on screen, with room
 * for the report to arrive.
 */
export const WATCHED_BEFORE_SUCCESSION_MS = 10_000;

type Run = { slot: GlobalAssistantSlot; sessionId: string; terminalId: string };
type RunRef = { sessionId: string; terminalId: string };

/** A stop the pty host reported: which process, and which sighting in it. */
export interface GlobalAssistantLimitStop {
  terminalId: string;
  run: string;
  seq: number;
}

export interface GlobalAssistantUsageLimitDeps {
  /** Every global session's confirmed run. */
  runs(): Run[];
  /** Ask the pty host to report this terminal's settled usage-limit stops. */
  armStopReports(terminalId: string): void;
  /**
   * Whether the pane still shows `stop`, read off its screen now (the report's
   * locator can find an older banner above a newer error); null when the
   * screen couldn't be read just now.
   */
  stopShown(stop: GlobalAssistantLimitStop): Promise<boolean | null>;
  now(): number;
  /** Call `fn` every `ms` until the answer is called. */
  every(ms: number, fn: () => void): () => void;
  coordinatorSlot(): GlobalAssistantSlot;
  successorSlot(
    slot: GlobalAssistantSlot,
    usable: (run: RunRef) => boolean
  ): GlobalAssistantSlot | null;
  /** The person's choice as it stands now. */
  behavior(): HelpAssistantCoordinatorUsageLimit;
  handOver(
    slot: GlobalAssistantSlot,
    sessionId: string,
    stillStopped: () => boolean,
    usable: (run: RunRef) => boolean
  ): Promise<GlobalAssistantSlot | null>;
  /** Show a notice; whether any view took it. */
  notify(toast: MainProcessToastPayload): Promise<boolean>;
  /** A session's run started, ended or settled, or coordination moved. */
  onRunsChanged(listener: () => void): () => void;
  /** A terminal's agent settled at a usage-limit stop (the pty host's `codex-limit-stopped`). */
  onLimitStopped(listener: (stop: GlobalAssistantLimitStop) => void): () => void;
  onStateChanged(
    listener: (change: {
      terminalId: string;
      state: AgentState;
      waitingReason?: WaitingReason;
    }) => void
  ): () => void;
  /**
   * A PTY the pty host lost (`started` false) or started again: a lost one
   * is armed again only once its new process has started, unarmed.
   */
  onProcessChanged(listener: (terminalId: string, started: boolean) => void): () => void;
}

interface Watched {
  /** The stop it is at now, until its agent works or exits, or its process changes. */
  stopped: GlobalAssistantLimitStop | null;
  /** The last stop this process reported, so the same sighting is never a second stop. */
  last: GlobalAssistantLimitStop | null;
  /** The stop its screen was last read to show; cleared by a read that didn't. */
  shown: string | null;
  /**
   * The stop was taken back from `last` on an error, not reported: a read
   * that says no of it forgets it, since that error was another one.
   */
  reinstated: boolean;
  exited: boolean;
}

const sessionName = (slot: GlobalAssistantSlot) => `Session ${globalAssistantSessionNumber(slot)}`;
const stopKey = (stop: GlobalAssistantLimitStop) => `${stop.terminalId}:${stop.run}:${stop.seq}`;

export interface GlobalAssistantUsageLimitWatch {
  dispose(): void;
  /** Whether the terminal's session is at a stop its screen was last read to show. */
  isLimited(terminalId: string): boolean;
  /** Whether the terminal's session could take the work now. */
  mayTakeOver(terminalId: string): boolean;
  /**
   * Read the terminal's screen now: whether it still shows the stop recorded
   * for it. An unread screen answers false too.
   */
  stillLimited(terminalId: string): Promise<boolean>;
}

/**
 * Watch every global session's run for a stop on a usage limit (#18510), and
 * while the one that coordinates is at one, do what the person chose once in
 * Settings: hand coordination on, or offer to. The stop is the one the pty
 * host already reads for continuation at a limit's reset (Claude Code and
 * Codex): its own reading of the agent's limit banner, settled with the agent
 * not working, reported once per sighting. A run's terminal is armed for
 * those reports while it runs; nothing continues it.
 *
 * It is judged again whenever anything it reads changes, and every
 * {@link RECHECK_MS} while the coordinator is still at its stop, so a
 * moment it couldn't act in (no successor yet, a screen it couldn't read, a
 * session handed the work at its own limit) is never the last word.
 */
export function watchGlobalAssistantUsageLimits(
  deps: GlobalAssistantUsageLimitDeps
): GlobalAssistantUsageLimitWatch {
  const watched = new Map<string, Watched>();
  /** When each terminal was armed: only one armed a while can have reported its stop. */
  const armedAt = new Map<string, number>();
  /** Terminals whose arming threw, warned about once. */
  const armFailed = new Set<string>();
  /** Terminals whose process the pty host lost, until a new one starts. */
  const lost = new Set<string>();
  /** Stops coordination was already handed on from. */
  const handedFrom = new Set<string>();
  /** The offer last made, so the same one is never made twice. */
  let offered: string | null = null;
  /** Offers made, so each is a row of its own, never one archived before. */
  let offers = 0;
  let disposed = false;

  const runFor = (terminalId: string) =>
    deps.runs().find((run) => run.terminalId === terminalId) ?? null;
  const seenFor = (terminalId: string): Watched => {
    const seen = watched.get(terminalId) ?? {
      stopped: null,
      last: null,
      shown: null,
      reinstated: false,
      exited: false,
    };
    watched.set(terminalId, seen);
    return seen;
  };
  /**
   * A session is handed the work only once any stop it was already at has had
   * time to be heard: one armed just now, or whose arming failed, never is.
   */
  const usable = (run: Pick<RunRef, "terminalId">) => {
    const at = armedAt.get(run.terminalId);
    if (at === undefined || deps.now() - at < WATCHED_BEFORE_SUCCESSION_MS) return false;
    const seen = watched.get(run.terminalId);
    return seen === undefined || (seen.stopped === null && !seen.exited);
  };

  const chosen = (): HelpAssistantCoordinatorUsageLimit => {
    try {
      return deps.behavior();
    } catch (err) {
      console.warn("[GlobalAssistant] The usage-limit setting couldn't be read:", err);
      return "ask";
    }
  };

  /**
   * A read that didn't show the stop: it is no longer confirmed. A reported
   * stop stays, since a repaint or a screen its readers don't know can say
   * no of one still there; one only reinstated on an error goes on a no.
   */
  const unconfirm = (seen: Watched, shown: boolean | null): void => {
    seen.shown = null;
    if (shown === false && seen.reinstated) seen.stopped = null;
  };

  /**
   * Read the screens of the other sessions whose stop was only taken back on
   * an error, before one is chosen to take the work: a no there was another
   * error, and that session can take the work again.
   */
  const readReinstated = async (except: string): Promise<void> => {
    for (const [terminalId, seen] of [...watched]) {
      const stop = seen.stopped;
      if (terminalId === except || !stop || !seen.reinstated) continue;
      let shown: boolean | null;
      try {
        shown = await deps.stopShown(stop);
      } catch {
        shown = null;
      }
      if (watched.get(terminalId) === seen && seen.stopped === stop) unconfirm(seen, shown);
    }
  };

  const sync = (): void => {
    const live = new Set(deps.runs().map((run) => run.terminalId));
    for (const terminalId of [...watched.keys()]) {
      if (!live.has(terminalId)) watched.delete(terminalId);
    }
    for (const terminalId of [...armedAt.keys()]) {
      if (!live.has(terminalId)) armedAt.delete(terminalId);
    }
    for (const terminalId of [...armFailed]) {
      if (!live.has(terminalId)) armFailed.delete(terminalId);
    }
    for (const terminalId of [...lost]) {
      if (!live.has(terminalId)) lost.delete(terminalId);
    }
    for (const terminalId of live) {
      if (armedAt.has(terminalId) || lost.has(terminalId)) continue;
      try {
        deps.armStopReports(terminalId);
        armedAt.set(terminalId, deps.now());
        armFailed.delete(terminalId);
      } catch (err) {
        // Asked again at the next sync; until then it never takes the work.
        if (!armFailed.has(terminalId)) {
          console.warn("[GlobalAssistant] A session's limit stops couldn't be watched:", err);
        }
        armFailed.add(terminalId);
      }
    }
  };

  const judgeOnce = async (): Promise<void> => {
    const slot = deps.coordinatorSlot();
    const run = deps.runs().find((candidate) => candidate.slot === slot);
    if (!run) return;
    const seen = watched.get(run.terminalId);
    const stop = seen?.stopped;
    if (!seen || !stop) return;
    const key = stopKey(stop);
    if (handedFrom.has(key)) return;
    const holds = () =>
      deps.coordinatorSlot() === slot &&
      watched.get(run.terminalId)?.stopped === stop &&
      runFor(run.terminalId)?.sessionId === run.sessionId;
    // The others first, so the coordinator's own read is the last before acting.
    await readReinstated(run.terminalId);
    if (!holds()) return;
    // Read again before every act: the screen can move on without the agent
    // working, and a read made before is no read of now. Only a yes acts; a
    // no forgets nothing, since a repaint or a screen its readers don't know
    // can say no of a stop still there, and the next look reads it again.
    let shown: boolean | null;
    try {
      shown = await deps.stopShown(stop);
    } catch {
      shown = null;
    }
    if (!holds()) return;
    if (shown !== true) {
      unconfirm(seen, shown);
      return;
    }
    seen.shown = key;
    const confirmed = () => holds() && watched.get(run.terminalId)?.shown === key;
    const replaceKey = `global-assistant-usage-limit:${slot}`;
    if (chosen() === "hand-over") {
      // Asked again at the move: the choice changed to Ask, or the stop no
      // longer confirmed on screen, moves nothing.
      const handing = () => confirmed() && chosen() === "hand-over";
      try {
        const to = await deps.handOver(slot, run.sessionId, handing, usable);
        if (to !== null) {
          handedFrom.add(key);
          void deps.notify({
            type: "info",
            title: "Coordination handed over",
            message: `${sessionName(slot)} stopped at a usage limit, so ${sessionName(to)} now coordinates the workers. ${sessionName(slot)}'s conversation stays open.`,
            priority: "low",
            replaceKey,
            historyId: `global-assistant-usage-limit:${key}`,
          });
          return;
        }
      } catch (err) {
        console.warn(
          "[GlobalAssistant] Handing coordination on from a limited session failed:",
          err
        );
      }
      if (!confirmed()) return;
    }
    // Asked, or the hand-over couldn't happen now: the person decides.
    const to = deps.successorSlot(slot, usable);
    const toRun = to === null ? null : deps.runs().find((candidate) => candidate.slot === to);
    if (to === null || !toRun) return;
    const offerKey = `${key}>${toRun.sessionId}`;
    if (offered === offerKey) return;
    offered = offerKey;
    offers++;
    const madeAt = offers;
    const offer: HandCoordinationOffer = {
      from: slot,
      to,
      fromSession: run.sessionId,
      toSession: toRun.sessionId,
    };
    const delivered = await deps.notify({
      type: "warning",
      title: `${sessionName(slot)} stopped at a usage limit`,
      message: `It still coordinates the workers, so they wait on it. Hand coordination to ${sessionName(to)} to keep them going.`,
      coordinatorHandover: offer,
      replaceKey,
      // One row per offer, so a newer one retires the older one's button.
      historyId: `global-assistant-usage-limit:${offerKey}#${madeAt}`,
    });
    // No window took it (all closed): made again once one can.
    if (!delivered && offered === offerKey && offers === madeAt) offered = null;
  };

  // One judgement at a time; a change heard meanwhile is judged after it.
  let judging = false;
  let judgeAgain = false;
  const judge = (): void => {
    if (disposed) return;
    if (judging) {
      judgeAgain = true;
      return;
    }
    judging = true;
    void (async () => {
      try {
        do {
          judgeAgain = false;
          await judgeOnce();
        } while (judgeAgain && !disposed);
      } catch (err) {
        console.warn("[GlobalAssistant] Judging a usage-limit stop failed:", err);
      } finally {
        judging = false;
      }
    })();
  };

  const offRuns = deps.onRunsChanged(() => {
    sync();
    judge();
  });
  const offStopped = deps.onLimitStopped((stop) => {
    if (runFor(stop.terminalId) === null) return;
    const seen = seenFor(stop.terminalId);
    if (seen.last !== null && stopKey(seen.last) === stopKey(stop)) return;
    seen.last = stop;
    seen.stopped = stop;
    seen.reinstated = false;
    judge();
  });
  const offState = deps.onStateChanged(({ terminalId, state, waitingReason }) => {
    if (runFor(terminalId) === null) return;
    const seen = seenFor(terminalId);
    seen.exited = state === "exited";
    if (state === "working" || state === "exited") seen.stopped = null;
    // A retry into the same limit shows the same banner, which the pty host
    // reads as the sighting it already reported: it is that stop again.
    if (state === "waiting" && waitingReason === "error" && seen.last && !seen.stopped) {
      seen.stopped = seen.last;
      seen.shown = null;
      seen.reinstated = true;
    }
    judge();
  });
  const offProcess = deps.onProcessChanged((terminalId, started) => {
    watched.delete(terminalId);
    armedAt.delete(terminalId);
    if (started) lost.delete(terminalId);
    else lost.add(terminalId);
    sync();
    judge();
  });
  const offTimer = deps.every(RECHECK_MS, judge);
  sync();
  return {
    dispose: () => {
      disposed = true;
      offRuns();
      offStopped();
      offState();
      offProcess();
      offTimer();
      watched.clear();
      armedAt.clear();
      armFailed.clear();
      lost.clear();
      handedFrom.clear();
    },
    isLimited: (terminalId) => {
      const stop = watched.get(terminalId)?.stopped;
      return stop != null && watched.get(terminalId)?.shown === stopKey(stop);
    },
    mayTakeOver: (terminalId) => usable({ terminalId }),
    stillLimited: async (terminalId) => {
      const stop = watched.get(terminalId)?.stopped;
      if (!stop) return false;
      let shown: boolean | null;
      try {
        shown = await deps.stopShown(stop);
      } catch {
        shown = null;
      }
      const seen = watched.get(terminalId);
      if (seen?.stopped !== stop) return false;
      if (shown !== true) {
        unconfirm(seen, shown);
        return false;
      }
      seen.shown = stopKey(stop);
      return true;
    },
  };
}
