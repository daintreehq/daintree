import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ActivityMonitor } from "../ActivityMonitor.js";
import { showsLiveRequest } from "../pty/WaitingReasonClassifier.js";

const RULE = "─".repeat(48);
const TRANSCRIPT = ["⏺ Update(src/app.ts)", "  ⎿  Updated src/app.ts with 3 additions", ""];

// Claude Code 2.1.348 while a request waits on the API (#18516), as the
// issue's pane drew it, with and without a message queued behind it.
const BANNER_QUEUED = [
  ...TRANSCRIPT,
  "  Queued · ctrl+x ctrl+s to send now",
  "✻ Waiting for API response · will retry in 28m · check your network",
  RULE,
  "❯ Press up to edit queued messages",
  RULE,
  "  esc to interrupt · ← 3 agents",
];
const BANNER_EMPTY = [
  ...TRANSCRIPT,
  "✻ Waiting for API response · will retry in 27m · check your network",
  "",
  RULE,
  "❯ ",
  RULE,
  "  esc to interrupt",
];
const PROMPT = [
  ...TRANSCRIPT,
  "⏺ Done. The edit is in place.",
  "",
  RULE,
  "❯ ",
  RULE,
  "  ? for shortcuts",
];
// A turn that ended with the banner still above the box: the hint under it is gone.
const ENDED_UNDER_BANNER = [
  ...TRANSCRIPT,
  "✻ Waiting for API response · will retry in 27m · check your network",
  RULE,
  "❯ ",
  RULE,
  "  ? for shortcuts",
];
// The same words higher up, with the live box under other rows.
const BANNER_IN_SCROLLBACK = [
  "✻ Waiting for API response · will retry in 28m · check your network",
  ...TRANSCRIPT,
  "⏺ Done. The edit is in place.",
  "",
  RULE,
  "❯ ",
  RULE,
  "  ? for shortcuts",
];
const BANNER_ABOVE_WORKING_ROW = [
  "✻ Waiting for API response · will retry in 28m · check your network",
  ...TRANSCRIPT,
  "✻ Thinking… (12s · ↓ 2.1k tokens)",
  RULE,
  "❯ ",
  RULE,
  "  esc to interrupt",
];
// A permission dialog in the box's place.
const APPROVAL = [
  ...TRANSCRIPT,
  "✻ Waiting for API response · will retry in 28m · check your network",
  RULE,
  " Do you want to make this edit to app.ts?",
  " ❯ 1. Yes",
  "   2. No",
  "",
  " Esc to cancel",
];

describe("showsLiveRequest (#18516)", () => {
  it("reads Claude Code's API wait banner over its live input box, queued input or not", () => {
    expect(showsLiveRequest(BANNER_QUEUED, "claude")).toBe(true);
    expect(showsLiveRequest(BANNER_EMPTY, "claude")).toBe(true);
    expect(
      showsLiveRequest(
        ["\x1b[2m" + BANNER_EMPTY[3] + "\x1b[0m", ...BANNER_EMPTY.slice(4)],
        "claude"
      )
    ).toBe(true);
  });

  it("reads no request in flight once the interrupt hint is gone, or the banner isn't above the box", () => {
    expect(showsLiveRequest(PROMPT, "claude")).toBe(false);
    expect(showsLiveRequest(ENDED_UNDER_BANNER, "claude")).toBe(false);
    expect(showsLiveRequest(BANNER_IN_SCROLLBACK, "claude")).toBe(false);
    expect(showsLiveRequest(BANNER_ABOVE_WORKING_ROW, "claude")).toBe(false);
    expect(showsLiveRequest(APPROVAL, "claude")).toBe(false);
  });

  it("is Claude Code's alone", () => {
    expect(showsLiveRequest(BANNER_QUEUED, "codex")).toBe(false);
    expect(showsLiveRequest(BANNER_QUEUED, undefined)).toBe(false);
  });
});

const monitors: ActivityMonitor[] = [];

function startPane(id: string, pollingIntervalMs?: number) {
  const onStateChange = vi.fn();
  let visible = ["booting"];
  const monitor = new ActivityMonitor(id, 1000, onStateChange, {
    agentId: "claude",
    completionPatterns: [/[✢✳✶✻✽●]\s+\w+\s+for\s+\d/],
    pollingIntervalMs,
    getVisibleLines: (n) => visible.slice(-n),
    getCursorLine: () => visible.at(-1) ?? null,
    initialState: "idle",
    skipInitialStateEmit: true,
  });
  monitors.push(monitor);
  monitor.startPolling();
  const draw = (lines: string[]) => {
    visible = lines;
    monitor.onData("\x1b[H redraw");
  };
  for (let i = 1; i <= 4; i++) {
    vi.advanceTimersByTime(650);
    draw([...TRANSCRIPT, `✻ Thinking… (${i}s · esc to interrupt)`, RULE, "❯ ", RULE]);
    vi.advanceTimersByTime(50);
  }
  expect(monitor.getState()).toBe("busy");
  onStateChange.mockClear();
  return { monitor, onStateChange, draw };
}

type Call = [string, number, string, Record<string, unknown> | undefined];

function settles(onStateChange: ReturnType<typeof vi.fn>) {
  return (onStateChange.mock.calls as Call[]).filter(
    ([, , state]) => state === "idle" || state === "completed"
  );
}

describe("ActivityMonitor and a Claude Code request waiting on the API (#18516)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    for (const monitor of monitors.splice(0)) monitor.dispose();
    vi.useRealTimers();
    vi.clearAllTimers();
    vi.restoreAllMocks();
  });

  for (const pollingIntervalMs of [50, 500]) {
    for (const [layout, screen] of [
      ["queued input", BANNER_QUEUED],
      ["an empty box", BANNER_EMPTY],
    ] as const) {
      it(`stays working through a minute of an unchanged banner over ${layout} (poll ${pollingIntervalMs}ms)`, () => {
        const { monitor, onStateChange, draw } = startPane(
          `banner-${pollingIntervalMs}`,
          pollingIntervalMs
        );

        draw(screen);
        vi.advanceTimersByTime(58_000);

        expect(monitor.getState()).toBe("busy");
        expect(settles(onStateChange)).toEqual([]);
        expect(
          (onStateChange.mock.calls as Call[]).filter(([, , , m]) => m?.workingDialog !== undefined)
        ).toEqual([]);
      });
    }
  }

  it("stays working while output resumes, then settles at the prompt once the turn ends", () => {
    const { monitor, onStateChange, draw } = startPane("resumed");

    draw(BANNER_QUEUED);
    vi.advanceTimersByTime(58_000);
    for (let i = 1; i <= 4; i++) {
      draw([
        ...TRANSCRIPT,
        `⏺ Write(src/app.ts) line ${i}`,
        `✻ Thinking… (${i}s · esc to interrupt)`,
        RULE,
        "❯ ",
        RULE,
      ]);
      vi.advanceTimersByTime(700);
    }
    expect(settles(onStateChange)).toEqual([]);

    draw(PROMPT);
    vi.advanceTimersByTime(20_000);

    expect(monitor.getState()).toBe("idle");
    expect(settles(onStateChange)).toHaveLength(1);
  });

  it("settles a turn that ended with the banner still above the box", () => {
    const { monitor, draw } = startPane("ended");

    draw(ENDED_UNDER_BANNER);
    vi.advanceTimersByTime(20_000);

    expect(monitor.getState()).toBe("idle");
  });

  it("settles when the banner's words are only in scrollback", () => {
    const { monitor, draw } = startPane("scrollback");

    draw(BANNER_IN_SCROLLBACK);
    vi.advanceTimersByTime(20_000);

    expect(monitor.getState()).toBe("idle");
  });

  it("settles on a real permission dialog drawn under the banner", () => {
    const { monitor, draw } = startPane("approval");

    draw(APPROVAL);
    vi.advanceTimersByTime(20_000);

    expect(monitor.getState()).toBe("idle");
  });

  it("keeps a completion line in view from settling the pane while the banner is up", () => {
    const { monitor, onStateChange, draw } = startPane("completion");

    draw(["✻ Cooked for 12s", ...BANNER_EMPTY.slice(3)]);
    vi.advanceTimersByTime(58_000);

    expect(monitor.getState()).toBe("busy");
    expect(settles(onStateChange)).toEqual([]);
  });

  it("moves a settled pane back to working when the banner appears", () => {
    const { monitor, draw } = startPane("reopen");
    draw(PROMPT);
    vi.advanceTimersByTime(20_000);
    expect(monitor.getState()).toBe("idle");

    draw(BANNER_EMPTY);
    vi.advanceTimersByTime(3_000);

    expect(monitor.getState()).toBe("busy");
  });
});
