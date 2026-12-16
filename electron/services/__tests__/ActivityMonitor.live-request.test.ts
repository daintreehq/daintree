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
// A permission dialog in the box's place, as Claude Code draws it.
const APPROVAL_ROWS = [
  " Do you want to make this edit to app.ts?",
  " ❯ 1. Yes",
  "   2. Yes, allow all edits during this session (shift+tab)",
  "   3. No, and tell Claude what to do differently (esc)",
];
const APPROVAL = [
  ...TRANSCRIPT,
  "✻ Waiting for API response · will retry in 28m · check your network",
  RULE,
  ...APPROVAL_ROWS,
];
// That dialog drawn under a frame whose box still carried the hint.
const APPROVAL_UNDER_OLD_FRAME = [...BANNER_EMPTY, ...APPROVAL_ROWS];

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

  it("reads the banner wrapped by a narrow pane, under queued input or over status rows under the box", () => {
    expect(
      showsLiveRequest(
        [
          ...TRANSCRIPT,
          "  Queued · ctrl+x ctrl+s to send now",
          "✻ Waiting for API response · will retry in",
          "28m · check your network",
          RULE,
          "❯\u00a0",
          RULE,
          "  ⏵⏵ accept edits on (shift+tab to cycle)",
          "  esc to interrupt",
        ],
        "claude"
      )
    ).toBe(true);
  });

  it("reads the banner past two blank spacers, over a few footer rows", () => {
    const [box, footer] = [BANNER_EMPTY.slice(5, 8), BANNER_EMPTY[8]!];
    const banner = BANNER_EMPTY[3]!;
    expect(showsLiveRequest([...TRANSCRIPT, banner, "", "", ...box, footer], "claude")).toBe(true);
    expect(showsLiveRequest([...TRANSCRIPT, banner, "", "", "", ...box, footer], "claude")).toBe(
      false
    );
    const status = ["  ⏵⏵ accept edits on", "  main · ~/repo", "  Opus · 41% context"];
    expect(showsLiveRequest([...TRANSCRIPT, banner, ...box, footer, ...status], "claude")).toBe(
      true
    );
  });

  it("reads the hint over Claude Code's task checklist under the box", () => {
    expect(
      showsLiveRequest(
        [
          ...BANNER_EMPTY,
          "",
          "  3 tasks (1 done, 2 open)",
          "  ✔ Read the config",
          "  ◻ Update the parser",
          "  ◻ Run the tests",
        ],
        "claude"
      )
    ).toBe(true);
  });

  it("reads a box of several rows, blank or indented, and no box with unindented rows in it", () => {
    const tail = BANNER_EMPTY.slice(-2);
    const head = BANNER_EMPTY.slice(0, -2);
    expect(showsLiveRequest([...head, "  second line of a draft", "", ...tail], "claude")).toBe(
      true
    );
    expect(showsLiveRequest([...head, "⏺ Read 2 files", ...tail], "claude")).toBe(false);
  });

  it("reads no box without its top border, its prompt row or its bottom border", () => {
    const noTop = BANNER_EMPTY.map((row, i) => (i === 5 ? "" : row));
    const noGlyph = BANNER_EMPTY.map((row, i) => (i === 6 ? "> " : row));
    const noBottom = BANNER_EMPTY.filter((_, i) => i !== 7);
    expect(showsLiveRequest(noTop, "claude")).toBe(false);
    expect(showsLiveRequest(noGlyph, "claude")).toBe(false);
    expect(showsLiveRequest(noBottom, "claude")).toBe(false);
  });

  it("reads no request in flight from the hint drawn anywhere but under the box", () => {
    expect(
      showsLiveRequest(
        [
          "  esc to interrupt",
          ...TRANSCRIPT,
          "✻ Waiting for API response · will retry in 27m · check your network",
          RULE,
          "❯\u00a0",
          RULE,
          "  ? for shortcuts",
        ],
        "claude"
      )
    ).toBe(false);
  });

  it("reads the last box only: an old live frame above a settled one is history", () => {
    expect(showsLiveRequest([...BANNER_EMPTY, ...PROMPT], "claude")).toBe(false);
    expect(showsLiveRequest(APPROVAL_UNDER_OLD_FRAME, "claude")).toBe(false);
  });

  it("reads no status above a box at the top of the screen", () => {
    expect(showsLiveRequest(BANNER_EMPTY.slice(5), "claude")).toBe(false);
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

function calls(onStateChange: ReturnType<typeof vi.fn>): Call[] {
  return onStateChange.mock.calls as Call[];
}

function settles(onStateChange: ReturnType<typeof vi.fn>) {
  return calls(onStateChange).filter(([, , state]) => state === "idle" || state === "completed");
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
        vi.advanceTimersByTime(60_000);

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
    vi.advanceTimersByTime(60_000);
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
    expect(settles(onStateChange)).toEqual([
      ["resumed", 1000, "idle", expect.objectContaining({ waitingReason: "prompt" })],
    ]);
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

  for (const [name, screen] of [
    ["drawn in the box's place", APPROVAL],
    ["drawn under an old frame's box", APPROVAL_UNDER_OLD_FRAME],
  ] as const) {
    it(`settles on a real permission dialog ${name}`, () => {
      const { monitor, onStateChange, draw } = startPane("approval");

      draw(screen);
      vi.advanceTimersByTime(20_000);

      expect(monitor.getState()).toBe("idle");
      expect(settles(onStateChange)).toEqual([
        ["approval", 1000, "idle", expect.objectContaining({ waitingReason: "approval" })],
      ]);
    });
  }

  // Claude Code's completion line right above the banner, inside the completion scan.
  const COMPLETED_UNDER_BANNER = ["✻ Cooked for 12s", ...BANNER_QUEUED.slice(-5)];

  it("keeps a completion line in view from settling the pane while the banner is up", () => {
    const { monitor, onStateChange, draw } = startPane("completion");

    draw(COMPLETED_UNDER_BANNER);
    vi.advanceTimersByTime(60_000);

    expect(monitor.getState()).toBe("busy");
    expect(settles(onStateChange)).toEqual([]);
  });

  it("completes on the same completion line once the interrupt hint is gone", () => {
    const { onStateChange, draw } = startPane("completion-control");

    draw([...COMPLETED_UNDER_BANNER.slice(0, -1), "  ? for shortcuts"]);
    vi.advanceTimersByTime(20_000);

    expect(settles(onStateChange).map(([, , state]) => state)).toContain("completed");
  });

  it("takes back a completion when the banner comes into view during its hold", () => {
    const { monitor, onStateChange, draw } = startPane("completion-hold");
    const finished = ["✻ Cooked for 12s", RULE, "❯\u00a0", RULE, "  ? for shortcuts"];

    draw(finished);
    for (let t = 0; t < 30_000 && settles(onStateChange).length === 0; t += 50) {
      vi.advanceTimersByTime(50);
    }
    expect(settles(onStateChange).map(([, , state]) => state)).toEqual(["completed"]);
    onStateChange.mockClear();

    draw(COMPLETED_UNDER_BANNER);
    vi.advanceTimersByTime(60_000);

    expect(monitor.getState()).toBe("busy");
    expect(calls(onStateChange)).toEqual([
      [
        "completion-hold",
        1000,
        "busy",
        { trigger: "pattern", patternConfidence: expect.any(Number) },
      ],
    ]);
  });

  it("moves a settled pane back to working when the banner appears", () => {
    const { monitor, onStateChange, draw } = startPane("reopen");
    draw(PROMPT);
    vi.advanceTimersByTime(20_000);
    expect(monitor.getState()).toBe("idle");
    onStateChange.mockClear();

    draw(BANNER_EMPTY);
    vi.advanceTimersByTime(60_000);

    expect(monitor.getState()).toBe("busy");
    expect(calls(onStateChange)).toEqual([
      ["reopen", 1000, "busy", expect.objectContaining({ trigger: "pattern" })],
    ]);
  });
});
