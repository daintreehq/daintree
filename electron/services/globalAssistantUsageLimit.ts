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

/** How often a screen check spoiled by a repaint is asked again, and how long apart. */
const SHOWN_ATTEMPTS = 3;
const SHOWN_RETRY_MS = 2_000;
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
   * Whether the pane still shows `stop`, read off its screen now: the report's
   * locator can find an older banner above a newer error.
   */
  stopShown(stop: GlobalAssistantLimitStop): Promise<boolean>;
  delay(ms: number): Promise<void>;
  now(): number;
  coordinatorSlot(): GlobalAssistantSlot;
  successorSlot(
    slot: GlobalAssistantSlot,
    usable: (run: RunRef) => boolean
  ): GlobalAssistantSlot | null;
  behavior(): Promise<HelpAssistantCoordinatorUsageLimit>;
  handOver(
    slot: GlobalAssistantSlot,
    sessionId: string,
    stillStopped: () => boolean,
    usable: (run: RunRef) => boolean
  ): Promise<GlobalAssistantSlot | null>;
  notify(toast: MainProcessToastPayload): void;
  /** A session's run started, ended or settled. */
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
  /** A PTY the pty host lost or started again: its new process starts unarmed. */
  onProcessChanged(listener: (terminalId: string) => void): () => void;
}

interface Watched {
  /** The stop it is at now, until its agent works again. */
  stopped: GlobalAssistantLimitStop | null;
  /** The last stop reported, so its report coming again is never a second stop. */
  acted: string | null;
  exited: boolean;
  /** Stopped at a limit since this process started, and settled on an error now. */
  erroredAfterLimit: boolean;
}

const sessionName = (slot: GlobalAssistantSlot) => `Session ${globalAssistantSessionNumber(slot)}`;
const stopKey = (stop: GlobalAssistantLimitStop) => `${stop.run}:${stop.seq}`;

export interface GlobalAssistantUsageLimitWatch {
  dispose(): void;
  /** Whether the terminal's session is at a usage limit, as far as its reports say. */
  isLimited(terminalId: string): boolean;
}

/**
 * Watch every global session's run for a stop on a usage limit (#18510), and
 * when the one that coordinates stops, do what the person chose once in
 * Settings: hand coordination on, or offer to. The stop is the one the pty
 * host already reads for continuation at a limit's reset (Claude Code and
 * Codex): its own reading of the agent's limit banner, settled with the agent
 * not working, reported once per sighting. A run's terminal is armed for
 * those reports while it runs; nothing continues it. The stop lasts until its
 * agent works again.
 */
export function watchGlobalAssistantUsageLimits(
  deps: GlobalAssistantUsageLimitDeps
): GlobalAssistantUsageLimitWatch {
  const watched = new Map<string, Watched>();
  /** When each terminal was armed: only one armed a while can have reported its stop. */
  const armedAt = new Map<string, number>();
  /** Terminals whose arming threw, warned about once. */
  const armFailed = new Set<string>();

  const runFor = (terminalId: string) =>
    deps.runs().find((run) => run.terminalId === terminalId) ?? null;
  const seenFor = (terminalId: string): Watched => {
    const seen = watched.get(terminalId) ?? {
      stopped: null,
      acted: null,
      exited: false,
      erroredAfterLimit: false,
    };
    watched.set(terminalId, seen);
    return seen;
  };
  /**
   * A session is handed the work only once any stop it was already at has had
   * time to be heard: one armed just now, or whose arming failed, never is.
   * Missing one costs an offer the panel still gives; taking a limited one
   * would stall the workers again.
   */
  const usable = (run: RunRef) => {
    const at = armedAt.get(run.terminalId);
    if (at === undefined || deps.now() - at < WATCHED_BEFORE_SUCCESSION_MS) return false;
    const seen = watched.get(run.terminalId);
    return seen === undefined || (seen.stopped === null && !seen.exited && !seen.erroredAfterLimit);
  };

  /**
   * Whether `stop` is still on its pane's screen. A report outlives a repaint
   * by its same sighting, which spoils a read, so a no is asked again a few
   * times while the stop is still the one recorded. A stop found gone is
   * forgotten, so its session counts again. Only the coordinator's own stop
   * is read again: a standby's stays as reported, since a read that only
   * failed would otherwise hand the work to a session still at its limit.
   */
  const confirmStop = async (stop: GlobalAssistantLimitStop): Promise<boolean> => {
    const recorded = () => watched.get(stop.terminalId)?.stopped === stop;
    for (let attempt = 0; attempt < SHOWN_ATTEMPTS && recorded(); attempt++) {
      if (attempt > 0) await deps.delay(SHOWN_RETRY_MS);
      if (!recorded()) return false;
      try {
        if (await deps.stopShown(stop)) return recorded();
      } catch {
        // A failed read says nothing either way: ask again.
      }
    }
    const seen = watched.get(stop.terminalId);
    if (seen?.stopped === stop) seen.stopped = null;
    return false;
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
    for (const terminalId of live) {
      if (armedAt.has(terminalId)) continue;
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

  const act = async (run: Run, stop: GlobalAssistantLimitStop): Promise<void> => {
    const { slot, sessionId, terminalId } = run;
    if (deps.coordinatorSlot() !== slot) return;
    const holds = () =>
      watched.get(terminalId)?.stopped === stop && runFor(terminalId)?.sessionId === sessionId;
    const replaceKey = `global-assistant-usage-limit:${slot}`;
    const historyId = `global-assistant-usage-limit:${stopKey(stop)}`;
    // The report's locator can find an older banner above a newer error.
    if (!(await confirmStop(stop))) return;
    let behavior: HelpAssistantCoordinatorUsageLimit;
    try {
      behavior = await deps.behavior();
    } catch (err) {
      console.warn("[GlobalAssistant] The usage-limit setting couldn't be read:", err);
      behavior = "ask";
    }
    if (!holds() || deps.coordinatorSlot() !== slot) return;
    try {
      if (behavior === "hand-over") {
        const to = await deps.handOver(slot, sessionId, holds, usable);
        if (to !== null) {
          deps.notify({
            type: "info",
            title: "Coordination handed over",
            message: `${sessionName(slot)} stopped at a usage limit, so ${sessionName(to)} now coordinates the workers. ${sessionName(slot)}'s conversation stays open.`,
            priority: "low",
            replaceKey,
            historyId,
          });
          return;
        }
      }
    } catch (err) {
      console.warn("[GlobalAssistant] Handing coordination on from a limited session failed:", err);
    }
    // Asked, or the hand-over couldn't happen now: the person decides.
    if (!holds() || deps.coordinatorSlot() !== slot) return;
    const to = deps.successorSlot(slot, usable);
    const toRun = to === null ? null : deps.runs().find((candidate) => candidate.slot === to);
    if (to === null || !toRun) return;
    const offer: HandCoordinationOffer = {
      from: slot,
      to,
      fromSession: sessionId,
      toSession: toRun.sessionId,
    };
    deps.notify({
      type: "warning",
      title: `${sessionName(slot)} stopped at a usage limit`,
      message: `It still coordinates the workers, so they wait on it. Hand coordination to ${sessionName(to)} to keep them going.`,
      coordinatorHandover: offer,
      replaceKey,
      historyId,
    });
  };

  const offRuns = deps.onRunsChanged(sync);
  const offStopped = deps.onLimitStopped((stop) => {
    const run = runFor(stop.terminalId);
    if (run === null) return;
    const seen = seenFor(stop.terminalId);
    // The same sighting again keeps the stop already recorded, which a
    // check still running holds on to.
    if (seen.acted === stopKey(stop)) return;
    seen.stopped = stop;
    seen.acted = stopKey(stop);
    void act(run, stop);
  });
  const offState = deps.onStateChanged(({ terminalId, state, waitingReason }) => {
    if (runFor(terminalId) === null) return;
    const seen = seenFor(terminalId);
    seen.exited = state === "exited";
    if (state === "working" || state === "exited") seen.stopped = null;
    // A retry into the same limit may show the same banner, which the pty
    // host reads as the stop it already reported: never hand work to it.
    seen.erroredAfterLimit =
      seen.acted !== null && state === "waiting" && waitingReason === "error";
  });
  const offProcess = deps.onProcessChanged((terminalId) => {
    watched.delete(terminalId);
    armedAt.delete(terminalId);
    sync();
  });
  sync();
  return {
    dispose: () => {
      offRuns();
      offStopped();
      offState();
      offProcess();
      watched.clear();
      armedAt.clear();
      armFailed.clear();
    },
    isLimited: (terminalId) => {
      const seen = watched.get(terminalId);
      return seen !== undefined && (seen.stopped !== null || seen.erroredAfterLimit);
    },
  };
}
