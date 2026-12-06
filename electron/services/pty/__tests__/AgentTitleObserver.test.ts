import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentTitleObserver,
  OBSERVED_TITLE_DEBOUNCE_MS,
  WAITING_TITLE_HYSTERESIS_MS,
  type TitleState,
} from "../AgentTitleObserver.js";
import { MAX_OBSERVED_TITLE_LENGTH } from "../../../../shared/utils/isUselessTitle.js";
import { getEffectiveAgentConfig } from "../../../../shared/config/agentRegistry.js";

function setup(initialAgent: string | null = "gemini") {
  let agent: string | undefined = initialAgent ?? undefined;
  let incarnation = 0;
  const titles: string[] = [];
  const states: TitleState[] = [];
  const observer = new AgentTitleObserver({
    liveRun: () => (agent === undefined ? undefined : { agentId: agent, incarnation }),
    publishTitle: (title) => titles.push(title),
    reportState: (state) => states.push(state),
  });
  return {
    observer,
    titles,
    states,
    setAgent: (next: string | undefined) => {
      agent = next;
    },
    relaunch: () => {
      incarnation += 1;
    },
  };
}

const patterns = getEffectiveAgentConfig("gemini")?.detection?.titleStatePatterns;
const WORKING = `${patterns?.working[0]} Reading files`;
const WAITING = `${patterns?.waiting[0]} Ready`;

describe("AgentTitleObserver (#18369)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads Gemini's title patterns from the registry, and Claude has none", () => {
    expect(patterns?.working.length).toBeGreaterThan(0);
    expect(patterns?.waiting.length).toBeGreaterThan(0);
    expect(getEffectiveAgentConfig("claude")?.detection?.titleStatePatterns).toBeUndefined();
  });

  it("publishes the last title of a burst once it has stood, normalized", () => {
    const { observer, titles } = setup("claude");
    observer.observe("  first  ");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS - 1);
    observer.observe("  Fix the login flow  ");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS - 1);
    expect(titles).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(titles).toEqual(["Fix the login flow"]);

    observer.observe("x".repeat(MAX_OBSERVED_TITLE_LENGTH + 10));
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles[1]).toHaveLength(MAX_OBSERVED_TITLE_LENGTH);
  });

  it("skips useless titles and repeats of the label it already published", () => {
    const { observer, titles } = setup("claude");
    observer.observe("Fix the login flow");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    observer.observe("Fix the login flow");
    observer.observe("   ");
    observer.observe("~/repo$");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual(["Fix the login flow"]);
  });

  it("observes nothing while no agent runs", () => {
    const { observer, titles, states } = setup(null);
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS + WAITING_TITLE_HYSTERESIS_MS);
    expect(titles).toEqual([]);
    expect(states).toEqual([]);
  });

  it("reports working at once, and waiting only once it has stood", () => {
    const { observer, states } = setup();
    observer.observe(WORKING);
    expect(states).toEqual(["working"]);
    observer.observe(WORKING);
    expect(states).toEqual(["working"]);

    observer.observe(WAITING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS - 1);
    expect(states).toEqual(["working"]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual(["working", "waiting"]);
  });

  it("drops a waiting title that a working or unmatched one follows before it stands", () => {
    const { observer, states } = setup();
    observer.observe(WAITING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS - 1);
    observer.observe(WORKING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS);
    expect(states).toEqual(["working"]);

    observer.observe(WAITING);
    observer.observe("gemini - some other title");
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS);
    expect(states).toEqual(["working"]);
  });

  it("restarts the hold for each waiting title", () => {
    const { observer, states } = setup();
    observer.observe(WAITING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS - 1);
    observer.observe(WAITING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS - 1);
    expect(states).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(states).toEqual(["waiting"]);
  });

  it("reports no state for an agent without title patterns", () => {
    const { observer, states } = setup("claude");
    observer.observe(WORKING);
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS);
    expect(states).toEqual([]);
  });

  it("starts a new agent from nothing, and never lets the last agent's timers speak for it", () => {
    const { observer, titles, states, setAgent } = setup();
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual([WORKING]);

    observer.observe(WAITING);
    setAgent("qwen");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS + WAITING_TITLE_HYSTERESIS_MS);
    expect(titles).toEqual([WORKING]);
    expect(states).toEqual(["working"]);

    // Its first title is news even when it matches the last agent's.
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual([WORKING, WORKING]);
    expect(states).toEqual(["working", "working"]);
  });

  it("starts a relaunch of the same agent from nothing, and drops the last run's pending wait", () => {
    const { observer, titles, states, relaunch } = setup();
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    observer.observe(WAITING);
    relaunch();
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS);
    expect(states).toEqual(["working"]);

    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual([WORKING, WORKING]);
    expect(states).toEqual(["working", "working"]);
  });

  it("forgets an ended run, so the same agent back in the pane starts from nothing", () => {
    const { observer, titles, states } = setup();
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    observer.observe(WAITING);
    observer.runEnded();
    vi.advanceTimersByTime(WAITING_TITLE_HYSTERESIS_MS);
    expect(states).toEqual(["working"]);

    observer.identityChanged();
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual([WORKING]);
    observer.observe(WORKING);
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual([WORKING, WORKING]);
    expect(states).toEqual(["working", "working"]);
  });

  it("gives a run detection confirms its label back, once it has stood", () => {
    const { observer, titles } = setup("claude");
    observer.observe("Fix the login flow");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);

    observer.identityChanged();
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS - 1);
    expect(titles).toEqual(["Fix the login flow"]);
    vi.advanceTimersByTime(1);
    expect(titles).toEqual(["Fix the login flow", "Fix the login flow"]);
  });

  it("gives another agent's run nothing of the last one's label", () => {
    const { observer, titles, setAgent } = setup("claude");
    observer.observe("Fix the login flow");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);

    setAgent("codex");
    observer.identityChanged();
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual(["Fix the login flow"]);
  });

  it("keeps the label in force when the title returns to it before a newer one stands", () => {
    const { observer, titles } = setup("claude");
    observer.observe("Fix the login flow");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);

    observer.observe("Run the tests");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS - 1);
    observer.observe("Fix the login flow");
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual(["Fix the login flow"]);

    // Nothing of the abandoned title is left to come back with the label.
    observer.identityChanged();
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS);
    expect(titles).toEqual(["Fix the login flow", "Fix the login flow"]);
  });

  it("publishes nothing pending once disposed", () => {
    const { observer, titles, states } = setup();
    observer.observe(WAITING);
    observer.dispose();
    vi.advanceTimersByTime(OBSERVED_TITLE_DEBOUNCE_MS + WAITING_TITLE_HYSTERESIS_MS);
    observer.observe(WORKING);
    expect(titles).toEqual([]);
    expect(states).toEqual([]);
  });
});
