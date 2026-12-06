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

export interface AgentTitleObserverHost {
  /** The agent running in the terminal now, or undefined for none. */
  liveAgentId(): string | undefined;
  /** The run's label changed to `title`, already normalized. */
  publishTitle(title: string): void;
  /** The agent's title says it is working or waiting (`titleStatePatterns`). */
  reportState(state: TitleState): void;
}

/**
 * Reads an agent's OSC titles as the host mirror parses them (#18369). The
 * host is the only observer of a terminal's titles, so the label and the
 * title-driven state don't depend on whether any view parses the output: a
 * cached view of an unshown project gets none of it.
 */
export class AgentTitleObserver {
  private agentId: string | undefined;
  private lastPublished: string | undefined;
  private pendingTitle: string | undefined;
  private titleTimer: ReturnType<typeof setTimeout> | undefined;
  private lastState: TitleState | undefined;
  private waitingTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly host: AgentTitleObserverHost) {}

  observe(title: string): void {
    if (this.disposed) return;
    const agentId = this.host.liveAgentId();
    // A different agent, or none, starts from nothing: its first title is
    // news even when it matches the last one's.
    if (agentId !== this.agentId) {
      this.cancelTimers();
      this.lastPublished = undefined;
      this.lastState = undefined;
      this.agentId = agentId;
    }
    if (agentId === undefined) return;
    this.observeLabel(title);
    this.observeState(agentId, title);
  }

  /** The terminal is gone: nothing pending is published. */
  dispose(): void {
    this.disposed = true;
    this.cancelTimers();
  }

  private observeLabel(title: string): void {
    const normalized = normalizeObservedTitle(title);
    if (!normalized || isUselessTitle(normalized)) return;
    if (normalized === this.lastPublished) return;
    this.pendingTitle = normalized;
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

  /** A timer set for one agent never speaks for the next. */
  private stillObserving(): boolean {
    return !this.disposed && this.agentId !== undefined && this.host.liveAgentId() === this.agentId;
  }

  private cancelWaiting(): void {
    if (this.waitingTimer !== undefined) clearTimeout(this.waitingTimer);
    this.waitingTimer = undefined;
  }

  private cancelTimers(): void {
    if (this.titleTimer !== undefined) clearTimeout(this.titleTimer);
    this.titleTimer = undefined;
    this.pendingTitle = undefined;
    this.cancelWaiting();
  }
}
