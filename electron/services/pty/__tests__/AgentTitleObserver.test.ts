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
  const titles: string[] = [];
  const states: TitleState[] = [];
  const observer = new AgentTitleObserver({
    liveAgentId: () => agent,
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
