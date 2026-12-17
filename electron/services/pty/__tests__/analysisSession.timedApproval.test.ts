import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import { AgentStateService } from "../AgentStateService.js";
import { events } from "../../events.js";
import type { TerminalInfo } from "../types.js";
import type { WorkerToHostMessage } from "../analysisWorkerProtocol.js";
import { getSubmitEnterDelay } from "../terminalInput.js";

const COLS = 120;
const ROWS = 40;
const RULE = "─".repeat(COLS);
const HISTORY = ["● The parser now handles empty input, and its tests pass.", ""];
/** A session long enough to fill the pane, so the live area sits at its bottom. */
const FILLED_HISTORY = Array.from(
  { length: ROWS * 2 },
  (_, i) => `  ⎿  Read src/parser/part${i}.ts`
);
const COMMAND = "preview the sample document";

/** Claude Code's live area at its input row. */
function promptArea(draft = ""): string[] {
  return [RULE, `❯ ${draft}`, RULE, "  ? for shortcuts"];
}

/**
 * An Ink renderer: the history is written once, and each live-area frame
 * erases the one before it, prints any new transcript lines where it stood,
 * and redraws below them, scrolling the pane as they fill it.
 */
function inkRenderer(history: string[]) {
  let drawn: number | undefined;
  return (lines: string[], printed: string[] = []): string => {
    const lead = [...(drawn === undefined ? history : []), ...printed]
      .map((line) => `${line}\r\n`)
      .join("");
    const erase = !drawn ? "" : "\x1b[2K\x1b[1A".repeat(drawn - 1) + "\x1b[2K\x1b[G";
    drawn = lines.length;
    return `\x1b[?2026h${erase}${lead}${lines.join("\r\n")}\x1b[?2026l`;
  };
}

/** A Claude pane already published as waiting at its empty input row. */
function settledInfo(): TerminalInfo {
  return {
    id: "timed-approval",
    cwd: "/repo",
    shell: "/bin/zsh",
    spawnedAt: 1,
    analysisEnabled: true,
    lastInputTime: 0,
    lastOutputTime: 0,
    lastCheckTime: 0,
    agentIncarnation: 0,
    restartCount: 0,
    launchAgentId: "claude",
    detectedAgentId: "claude",
    agentState: "waiting",
    waitingReason: "prompt",
    lastStateChange: 0,
    ptyProcess: {} as never,
    semanticBuffer: [],
  } as unknown as TerminalInfo;
}

const sessions: AnalysisSession[] = [];
const unsubscribers: Array<() => void> = [];

/** A worker-side Claude pane, idle at its input row, whose activity reaches a real AgentStateService. */
async function claudePaneAtPrompt(pollingIntervalMs: number, history = HISTORY) {
  const info = settledInfo();
  const service = new AgentStateService();
  const session = new AnalysisSession(
    {
      terminalId: info.id,
      cols: COLS,
      rows: ROWS,
      scrollback: 1000,
      restore: false,
      spawnedAt: info.spawnedAt,
      epoch: 1,
    },
    (message: WorkerToHostMessage) => {
      if (message.type === "activity-state") {
        service.handleActivityState(info, message.state, message.metadata);
      }
    }
  );
  sessions.push(session);
  const render = inkRenderer(history);
  const draw = (lines: string[], printed?: string[]) =>
    session.feedChunk(render(lines, printed), { agentLive: true, agentState: info.agentState });
  const published = () => ({ agentState: info.agentState, waitingReason: info.waitingReason });

  draw(promptArea());
  await vi.advanceTimersByTimeAsync(100);
  session.startMonitor({
    agentId: "claude",
    initialState: "idle",
    skipInitialStateEmit: true,
    hasProcessValidator: false,
    pollingIntervalMs,
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(published()).toEqual({ agentState: "waiting", waitingReason: "prompt" });
  return { info, session, draw, published };
}

type Pane = Awaited<ReturnType<typeof claudePaneAtPrompt>>;

/**
 * As `terminal.sendCommand` delivers it on an idle lane: the submission noted at
 * enqueue and again as it runs, one body write, then Enter after the submit delay.
 */
async function sendCommand(pane: Pane) {
  pane.session.notifySubmission();
  pane.session.notifySubmission();
  pane.session.notifyInput(COMMAND);
  expect(pane.published().agentState).toBe("working");
  await vi.advanceTimersByTimeAsync(5);
  pane.draw(promptArea(COMMAND));
  await vi.advanceTimersByTimeAsync(getSubmitEnterDelay(pane.info) - 5);
  pane.session.notifyInput("\r");
}

afterEach(() => {
  while (sessions.length) sessions.pop()?.free();
  while (unsubscribers.length) unsubscribers.pop()?.();
  vi.useRealTimers();
});

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/**
 * Claude Code 2.1.348's permission request with its expiry countdown, drawn in
 * place of the input row and redrawn once a second as the clock runs (#18515).
 */
function permissionArea(secondsLeft: number, selected: 1 | 2 = 1): string[] {
  return [
    RULE,
    " Permission request",
    " Preview a sample document",
    ` Claude Code will automatically block this request in ${clock(secondsLeft)}`,
    "",
    " Do you want to proceed?",
    selected === 1 ? " ❯ 1. Yes" : "   1. Yes",
    selected === 2 ? " ❯ 2. No" : "   2. No",
    "",
    " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  ];
}

/** Claude Code's working line: a spinner and an elapsed clock, redrawn once a second. */
function workingArea(elapsed: number): string[] {
  const spinner = ["✻", "✽", "✶", "✳", "✢", "·"][elapsed % 6];
  return [
    `${spinner} Previewing… (${elapsed}s · esc to interrupt)`,
    "",
    RULE,
    "❯ ",
    RULE,
    "  ? for shortcuts",
  ];
}

describe("Claude Code's timed permission request (#18515)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 16, 3, 0));
  });

  /** Every published change from here on, as [state, waitingReason]. */
  function recordChanges(): Array<[string, string | undefined]> {
    const changes: Array<[string, string | undefined]> = [];
    unsubscribers.push(
      events.on("agent:state-changed", (payload) =>
        changes.push([payload.state, payload.waitingReason])
      )
    );
    return changes;
  }

  /** A working turn that opens the request; returns the seconds left on its clock. */
  async function openRequest(pane: Pane): Promise<{ drawnAt: number; tick: () => Promise<void> }> {
    await sendCommand(pane);
    for (let s = 0; s < 4; s++) {
      pane.draw(workingArea(s));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(pane.published().agentState).toBe("working");
    let secondsLeft = 65;
    pane.draw(permissionArea(secondsLeft));
    return {
      drawnAt: Date.now(),
      tick: async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        pane.draw(permissionArea(--secondsLeft));
      },
    };
  }

  it.each([50, 500])(
    "publishes an approval wait while the expiry countdown ticks, then the prompt it expires to (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // The clock runs on to 0:00 without moving the reading.
      for (let s = 10; s < 65; s++) {
        await request.tick();
        await vi.advanceTimersByTimeAsync(pollingIntervalMs);
        expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
      }

      // 0:00 redrawn as the request closes, then Claude Code blocks it and
      // draws its input row again.
      await vi.advanceTimersByTimeAsync(300);
      for (let i = 0; i < 3; i++) pane.draw(permissionArea(0));
      await vi.advanceTimersByTimeAsync(700);
      pane.draw(["  ⎿  Permission request timed out", "", ...promptArea()]);
      // Redrawn once more as it settles: the countdown's bytes are not work.
      await vi.advanceTimersByTimeAsync(550);
      pane.draw(["  ⎿  Permission request timed out", "", ...promptArea()]);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "prompt" });
      expect(changes).toEqual([
        ["working", undefined],
        ["waiting", "approval"],
        ["waiting", "prompt"],
      ]);
    }
  );

  it.each([50, 500])(
    "reads the turn as working again once the request gives way to work (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // Answered elsewhere: the menu closes and the turn runs on in one burst.
      pane.draw(workingArea(14));
      for (let s = 15; s < 20; s++) {
        await vi.advanceTimersByTimeAsync(1_000);
        pane.draw(workingArea(s));
      }
      await vi.advanceTimersByTimeAsync(pollingIntervalMs);
      expect(pane.published()).toEqual({ agentState: "working", waitingReason: undefined });
    }
  );

  it.each([50, 500])(
    "keeps a working line with an elapsed clock reading as working (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      await sendCommand(pane);
      for (let s = 0; s < 70; s++) {
        pane.draw(workingArea(s));
        await vi.advanceTimersByTimeAsync(1_000);
        if (s >= 4) expect(pane.published().agentState).toBe("working");
      }
      expect(changes).toEqual([["working", undefined]]);
    }
  );

  it.each([50, 500])(
    "keeps working while copies of the request scroll past in output (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      await sendCommand(pane);
      // Once the pane is full, each copy scrolls it by exactly one copy, so
      // the screen differs from the one before only in its clocks.
      for (let s = 0; s < 30; s++) {
        pane.draw([], permissionArea(65 - s));
        await vi.advanceTimersByTimeAsync(1_000);
        expect(pane.published().agentState).toBe("working");
      }
      expect(changes).toEqual([["working", undefined]]);
    }
  );

  it.each([50, 500])(
    "keeps working while a working line's clock runs above the request's text (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      await sendCommand(pane);
      // The spinner holds its glyph, so only the elapsed clock moves.
      for (let s = 0; s < 30; s++) {
        pane.draw([`✻ Previewing… (${clock(s)})`, "", ...permissionArea(65).slice(1)]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(pane.published().agentState).toBe("working");
      }
      expect(changes).toEqual([["working", undefined]]);
    }
  );

  it.each([50, 500])(
    "keeps working while only a progress clock runs above the input row (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      await sendCommand(pane);
      for (let s = 0; s < 30; s++) {
        pane.draw([
          `  Downloading the sample document, ${clock(65 - s)} remaining`,
          ...promptArea(),
        ]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(pane.published().agentState).toBe("working");
      }
      expect(changes).toEqual([["working", undefined]]);
    }
  );

  it.each([50, 500])(
    "reads a request that opens on an idle pane as an approval wait (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const changes = recordChanges();
      // A clock running a little fast, so the pane never goes a second without a byte.
      pane.draw(permissionArea(65));
      for (let s = 1; s <= 11; s++) {
        await vi.advanceTimersByTimeAsync(900);
        pane.draw(permissionArea(65 - s));
      }
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
      expect(changes).toEqual([["waiting", "approval"]]);
    }
  );

  it.each([50, 500])(
    "reads a request drawn while a finished turn's completion is held as an approval wait (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs, FILLED_HISTORY);
      const changes = recordChanges();
      await sendCommand(pane);
      for (let s = 0; s < 4; s++) {
        pane.draw(workingArea(s));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      // The turn's completion line, then the request while that settle is held.
      pane.draw(["✻ Worked for 4s", "", ...promptArea()]);
      const shownAt = Date.now();
      while (!changes.some(([state]) => state === "completed") && Date.now() - shownAt < 4_000) {
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(changes.map(([state]) => state)).toEqual(["working", "completed"]);
      let secondsLeft = 65;
      pane.draw(["✻ Worked for 4s", ...permissionArea(secondsLeft)]);
      const drawnAt = Date.now();
      while (Date.now() - drawnAt < 10_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        pane.draw(["✻ Worked for 4s", ...permissionArea(--secondsLeft)]);
      }
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
    }
  );

  it.each([50, 500])(
    "holds the approval wait through a burst that only moves the clock (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // The tick drawn three times at once: enough bytes to fill the floor.
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 3; i++) pane.draw(permissionArea(54));
      await vi.advanceTimersByTimeAsync(1_000);
      pane.draw(permissionArea(53));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
    }
  );

  it.each([50, 500])(
    "reads a burst of output that comes with a tick as work (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // One chunk moves the clock and prints output above the request, and a
      // second follows at once: together they fill the byte floor while the
      // clock is moving. Only the clock moves after them.
      await vi.advanceTimersByTimeAsync(1_000);
      const output = (from: number) =>
        Array.from({ length: 6 }, (_, i) => `  ⎿  Read src/parser/part${from + i}.ts`);
      pane.draw(permissionArea(54), output(0));
      pane.draw(permissionArea(54), output(6));
      await vi.advanceTimersByTimeAsync(pollingIntervalMs + 300);
      expect(pane.published()).toEqual({ agentState: "working", waitingReason: undefined });
    }
  );

  it.each([50, 500])(
    "settles while the request is restyled between ticks (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      let secondsLeft = 65;
      const restyled = () =>
        permissionArea(secondsLeft).map((row) =>
          row.includes("❯ 1. Yes") ? `\x1b[36m${row}\x1b[39m` : row
        );
      await sendCommand(pane);
      for (let s = 0; s < 4; s++) {
        pane.draw(workingArea(s));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      pane.draw(permissionArea(secondsLeft));
      const drawnAt = Date.now();
      while (Date.now() - drawnAt < 10_000) {
        await vi.advanceTimersByTimeAsync(500);
        pane.draw(restyled());
        await vi.advanceTimersByTimeAsync(500);
        pane.draw(permissionArea(--secondsLeft));
      }
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
    }
  );

  it.each([50, 500])(
    "reads a byte stream as work again once the clock has stopped (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // The clock stops; three seconds on, the same frame is written over and
      // over, which only the byte floor reads.
      await vi.advanceTimersByTimeAsync(3_000);
      for (let i = 0; i < 20; i++) {
        pane.draw(permissionArea(55));
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(pane.published()).toEqual({ agentState: "working", waitingReason: undefined });
    }
  );

  it.each([50, 500])(
    "holds the approval wait when the person moves the selection after a redraw burst (%i ms polling)",
    async (pollingIntervalMs) => {
      const pane = await claudePaneAtPrompt(pollingIntervalMs);
      const request = await openRequest(pane);
      while (Date.now() - request.drawnAt < 10_000) await request.tick();
      expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });

      // Redraws enough to fill the byte floor, then Down moves the highlight.
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 3; i++) pane.draw(permissionArea(54));
      pane.session.notifyInput("\x1b[B");
      await vi.advanceTimersByTimeAsync(5);
      pane.draw(permissionArea(54, 2));
      for (let s = 53; s > 48; s--) {
        await vi.advanceTimersByTimeAsync(1_000);
        pane.draw(permissionArea(s, 2));
        expect(pane.published()).toEqual({ agentState: "waiting", waitingReason: "approval" });
      }
    }
  );
});
