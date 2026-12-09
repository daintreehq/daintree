import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import { isUselessTitle, normalizeObservedTitle } from "../../../shared/utils/isUselessTitle.js";

/** How long an agent's title must stand before it becomes the run's label. */
export const OBSERVED_TITLE_DEBOUNCE_MS = 150;
/**
 * How long a title saying the agent waits must stand before it counts: a
 * working title right behind it, as an agent flickers between tool calls,
 * cancels it.
 */
export const WAITING_TITLE_HYSTERESIS_MS = 250;

export type TitleState = "working" | "waiting";

/** One agent run in a terminal: a relaunch of the same agent is another. */
export interface ObservedRun {
  agentId: string;
  incarnation: number;
}

export interface AgentTitleObserverHost {
  /** The agent run live in the terminal now, or undefined for none. */
  liveRun(): ObservedRun | undefined;
  /** The run's label changed to `title`, already normalized. */
  publishTitle(title: string): void;
  /** The agent's title says it is working or waiting (`titleStatePatterns`). */
  reportState(state: TitleState): void;
}

function sameRun(a: ObservedRun | undefined, b: ObservedRun | undefined): boolean {
  return a === b || (!!a && !!b && a.agentId === b.agentId && a.incarnation === b.incarnation);
}

/**
 * Reads an agent's OSC titles as the host mirror parses them (#18369). The
 * host is the only observer of a terminal's titles, so the label and the
 * title-driven state don't depend on whether any view parses the output: a
 * cached view of an unshown project gets none of it.
 */
export class AgentTitleObserver {
  private run: ObservedRun | undefined;
  private lastPublished: string | undefined;
  private pendingTitle: string | undefined;
  private titleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastState: TitleState | undefined;
  private waitingTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly host: AgentTitleObserverHost) {}

  observe(title: string): void {
    if (this.disposed) return;
    const run = this.host.liveRun();
    if (!sameRun(run, this.run)) this.startRun(run);
    if (run === undefined) return;
    this.observeLabel(title);
    this.observeState(run.agentId, title);
  }

  /**
   * Detection changed the terminal's identity and dropped its label. Detection
   * confirming the run already observed, such as a launched agent's, gives it
   * its label back, since the agent may never repeat its title; any other run
   * starts from nothing.
   */
  identityChanged(): void {
    if (this.disposed) return;
    const run = this.host.liveRun();
    if (!sameRun(run, this.run)) {
      this.startRun(run);
      return;
    }
    const label = this.pendingTitle ?? this.lastPublished;
    this.lastPublished = undefined;
    if (label !== undefined) this.schedulePublish(label);
  }

  /** The agent left the terminal: whatever runs next starts from nothing. */
  runEnded(): void {
    if (!this.disposed) this.startRun(undefined);
  }

  /** The terminal is gone: nothing pending is published. */
  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
  }

  /** A new run's first title is news even when it matches the last run's. */
  private startRun(run: ObservedRun | undefined): void {
    this.cancelTimers();
    this.lastPublished = undefined;
    this.lastState = undefined;
    this.run = run;
  }

  private observeLabel(title: string): void {
    const normalized = normalizeObservedTitle(title);
    if (!normalized || isUselessTitle(normalized)) return;
    if (normalized === this.lastPublished) {
      // Back to the label in force before a newer one stood: that one is stale.
      this.cancelPublish();
      return;
    }
    this.schedulePublish(normalized);
  }

  private schedulePublish(title: string): void {
    this.pendingTitle = title;
    if (this.titleTimer !== undefined) clearTimeout(this.titleTimer);
    this.titleTimer = setTimeout(() => {
      this.titleTimer = undefined;
      const pending = this.pendingTitle;
      this.pendingTitle = undefined;
      if (!pending || pending === this.lastPublished || !this.stillObserving()) return;
      this.lastPublished = pending;
      this.host.publishTitle(pending);
    }, OBSERVED_TITLE_DEBOUNCE_MS);
  }

  private observeState(agentId: string, title: string): void {
    const patterns = getEffectiveAgentConfig(agentId)?.detection?.titleStatePatterns;
    if (!patterns) return;
    let matched: TitleState | undefined;
    if (patterns.working.some((pattern) => title.includes(pattern))) matched = "working";
    else if (patterns.waiting.some((pattern) => title.includes(pattern))) matched = "waiting";

    // Any title restarts the hold on a waiting one, and only another waiting
    // title starts it again.
    this.cancelWaiting();
    if (matched === "working") {
      this.report("working");
    } else if (matched === "waiting") {
      this.waitingTimer = setTimeout(() => {
        this.waitingTimer = undefined;
        if (this.stillObserving()) this.report("waiting");
      }, WAITING_TITLE_HYSTERESIS_MS);
    }
  }

  private report(state: TitleState): void {
    if (this.lastState === state) return;
    this.lastState = state;
    this.host.reportState(state);
  }

  /** A timer set for one run never speaks for the next. */
  private stillObserving(): boolean {
    return !this.disposed && this.run !== undefined && sameRun(this.host.liveRun(), this.run);
  }

  private cancelPublish(): void {
    if (this.titleTimer !== undefined) clearTimeout(this.titleTimer);
    this.titleTimer = undefined;
    this.pendingTitle = undefined;
  }

  private cancelWaiting(): void {
    if (this.waitingTimer !== undefined) clearTimeout(this.waitingTimer);
    this.waitingTimer = undefined;
  }

  private cancelTimers(): void {
    this.cancelPublish();
    this.cancelWaiting();
  }
}
