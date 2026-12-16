import {
  globalAssistantSessionNumber,
  type GlobalAssistantSlot,
} from "../../shared/config/globalAssistantSessions.js";
import type { AgentState, WaitingReason } from "../../shared/types/agent.js";
import type { HelpAssistantCoordinatorUsageLimit } from "../../shared/types/ipc/api.js";
import type { MainProcessToastPayload } from "../../shared/types/ipc/maps.js";

/** The channel the person's own panel handover goes through, which the toast's button calls. */
export const HAND_COORDINATION_TOAST_CHANNEL = "help:global-assistant-set-coordinator";

type RunRef = { sessionId: string; terminalId: string };

/**
 * How long a pane holds back a second `agent:rate-limit-observed` after one
 * (`RATE_LIMIT_OBSERVATION_COOLDOWN_MS` in `TerminalProcess`): a banner seen
 * again sooner goes unreported, so a sighting this fresh still stands for a
 * new turn that hits the same limit.
 */
export const LIMIT_BANNER_REPORT_GAP_MS = 60_000;

export interface GlobalAssistantStateChange {
  terminalId: string;
  state: AgentState;
  trigger: string;
  waitingReason?: WaitingReason;
  terminalClosing?: true;
}

export interface GlobalAssistantUsageLimitDeps {
  /** The global session whose confirmed run is on this terminal, or null. */
  sessionForTerminal(terminalId: string): { slot: GlobalAssistantSlot; sessionId: string } | null;
  coordinatorSlot(): GlobalAssistantSlot;
  successorSlot(
    slot: GlobalAssistantSlot,
    usable: (run: RunRef) => boolean
  ): GlobalAssistantSlot | null;
  behavior(): Promise<HelpAssistantCoordinatorUsageLimit>;
  handOver(
    slot: GlobalAssistantSlot,
    sessionId: string,
    stillLimited: () => boolean,
    usable: (run: RunRef) => boolean
  ): Promise<GlobalAssistantSlot | null>;
  notify(toast: MainProcessToastPayload): void;
  onRateLimitObserved(listener: (terminalId: string) => void): () => void;
  onStateChanged(listener: (change: GlobalAssistantStateChange) => void): () => void;
  /** A PTY the pty host lost: one started again under its id is a new run of the agent. */
  onIncarnationLost(listener: (terminalId: string) => void): () => void;
  now(): number;
}

interface Sighting {
  /** When a depletion banner was last reported, while it still counts. */
  bannerAt: number | null;
  /** This stop was acted on; only a new turn from input lets another count. */
  acted: boolean;
  state?: AgentState;
  waitingReason?: WaitingReason;
}

const sessionName = (slot: GlobalAssistantSlot) => `Session ${globalAssistantSessionNumber(slot)}`;

/**
 * Watch every global session's run for a stop on a usage limit (#18510), and
 * when the one that coordinates is seen stopped, do what the person chose
 * once in Settings: hand coordination on, or offer to. A stop is a limit
 * banner sighted on the pane together with its agent settled waiting on an
 * error, observed in either order. The banner counts until the run takes a
 * new turn from input, unless it was reported too recently for a sighting of
 * it again to be reported, so a repaint is never a second stop and a retry
 * that hits the same limit is. Each stop is acted on once, when it begins.
 * Answers the unsubscribe.
 */
export function watchGlobalAssistantUsageLimits(deps: GlobalAssistantUsageLimitDeps): () => void {
  const sightings = new Map<string, Sighting>();

  const limited = (terminalId: string): boolean => {
    const seen = sightings.get(terminalId);
    return seen?.bannerAt != null && seen.state === "waiting" && seen.waitingReason === "error";
  };
  const usable = (run: RunRef) => !limited(run.terminalId);

  const update = (terminalId: string, change: (seen: Sighting) => void): void => {
    // Only the runs of global sessions are kept, and only while they run.
    for (const known of sightings.keys()) {
      if (known !== terminalId && deps.sessionForTerminal(known) === null) sightings.delete(known);
    }
    const session = deps.sessionForTerminal(terminalId);
    if (session === null) {
      sightings.delete(terminalId);
      return;
    }
    const seen = sightings.get(terminalId) ?? { bannerAt: null, acted: false };
    sightings.set(terminalId, seen);
    change(seen);
    if (seen.acted || !limited(terminalId)) return;
    seen.acted = true;
    void stopped(terminalId, session.slot, session.sessionId);
  };

  const stillLimited = (terminalId: string, sessionId: string) => () =>
    limited(terminalId) && deps.sessionForTerminal(terminalId)?.sessionId === sessionId;

  const stopped = async (
    terminalId: string,
    slot: GlobalAssistantSlot,
    sessionId: string
  ): Promise<void> => {
    if (deps.coordinatorSlot() !== slot) return;
    const holds = stillLimited(terminalId, sessionId);
    try {
      if ((await deps.behavior()) === "hand-over") {
        const to = await deps.handOver(slot, sessionId, holds, usable);
        if (to !== null) {
          deps.notify({
            type: "info",
            title: "Coordination handed over",
            message: `${sessionName(slot)} hit a usage limit, so ${sessionName(to)} now coordinates the workers. ${sessionName(slot)}'s conversation stays open.`,
            priority: "low",
            replaceKey: `global-assistant-usage-limit:${slot}`,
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
    if (to === null) return;
    deps.notify({
      type: "warning",
      title: `${sessionName(slot)} hit a usage limit`,
      message: `It still coordinates the workers but can't act on them until its limit resets. Hand coordination to ${sessionName(to)} to keep them going.`,
      action: {
        label: `Hand to ${sessionName(to)}`,
        ipcChannel: HAND_COORDINATION_TOAST_CHANNEL,
        data: String(to),
      },
      replaceKey: `global-assistant-usage-limit:${slot}`,
    });
  };

  const offBanner = deps.onRateLimitObserved((terminalId) =>
    update(terminalId, (seen) => {
      seen.bannerAt = deps.now();
    })
  );
  const offState = deps.onStateChanged((change) => {
    if (change.terminalClosing === true) {
      sightings.delete(change.terminalId);
      return;
    }
    update(change.terminalId, (seen) => {
      if (change.state === "working" && change.trigger === "input") {
        seen.acted = false;
        if (seen.bannerAt !== null && deps.now() - seen.bannerAt >= LIMIT_BANNER_REPORT_GAP_MS) {
          seen.bannerAt = null;
        }
      }
      seen.state = change.state;
      seen.waitingReason = change.waitingReason;
    });
  });
  const offLost = deps.onIncarnationLost((terminalId) => sightings.delete(terminalId));
  return () => {
    offBanner();
    offState();
    offLost();
    sightings.clear();
  };
}
