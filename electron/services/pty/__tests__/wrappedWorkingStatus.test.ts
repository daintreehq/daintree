import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisSession } from "../analysis/AnalysisSession.js";
import { InThreadAnalysisBackend } from "../analysis/InThreadAnalysisBackend.js";
import type { TerminalInfo } from "../types.js";

const STATUS = "✽ Refactoring the terminal identity module… (esc to interrupt · 15s)";
const COLS = STATUS.indexOf("rrupt");
// Tall enough that the bottom rows alone never show the status.
const ROWS = 40;

type ActivityListener = (state: string, trigger: string | undefined) => void;

interface Harness {
  feed(data: string): void;
  startMonitor(): void;
  dispose(): void;
}

function sessionHarness(onActivity: ActivityListener): Harness {
  const session = new AnalysisSession(
    {
      terminalId: "wrapped-status",
      cols: COLS,
      rows: ROWS,
      scrollback: 100,
      restore: false,
      spawnedAt: 1,
      epoch: 1,
    },
    (message) => {
      if (message.type === "activity-state") onActivity(message.state, message.metadata?.trigger);
    }
  );
  return {
    feed: (data) => session.feedChunk(data, { agentLive: true }),
    startMonitor: () =>
      session.startMonitor({
        agentId: "claude",
        initialState: "idle",
        skipInitialStateEmit: true,
        hasProcessValidator: false,
      }),
    dispose: () => session.free(),
  };
}

function inThreadHarness(onActivity: ActivityListener): Harness {
  const backend = new InThreadAnalysisBackend({
    terminalId: "wrapped-status",
    terminalInfo: {
      id: "wrapped-status",
      spawnedAt: 1,
      contentEpoch: 0,
      ptyProcess: { pid: 0 },
    } as unknown as TerminalInfo,
    cols: COLS,
    rows: ROWS,
    scrollback: 100,
    restore: false,
    processTreeCache: null,
    isAgentLive: () => true,
    onActivityState: (_spawnedAt, state, metadata) => onActivity(state, metadata?.trigger),
    onWaitingTimeout: () => {},
    onBootComplete: () => {},
    onViewport: () => {},
    onOutputPromotion: () => {},
  });
  return {
    feed: (data) => backend.feedChunk(data, { agentLive: true }),
    startMonitor: () =>
      backend.startMonitor({ agentId: "claude", initialState: "idle", skipInitialStateEmit: true }),
    dispose: () => {
      backend.stopMonitor();
      backend.flushOutputProgressSample();
      backend.release();
    },
  };
}

describe.each([
  ["AnalysisSession", sessionHarness],
  ["InThreadAnalysisBackend", inThreadHarness],
])("%s reading a status split over two rows (#18566)", (_name, makeHarness) => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Only digits on another row change once the monitor runs, so the status is
  // never in the raw stream it sees and has to be read off the screen.
  async function activityFor(status: string): Promise<ReturnType<typeof vi.fn<ActivityListener>>> {
    const onActivity = vi.fn<ActivityListener>();
    const harness = makeHarness(onActivity);
    harness.feed(`older output\r\n${status}\r\ntokens 0`);
    await vi.advanceTimersByTimeAsync(100);
    harness.startMonitor();
    await vi.advanceTimersByTimeAsync(3000);
    for (let tick = 1; tick <= 6; tick++) {
      harness.feed(`\x1b[4;8H${tick}`);
      await vi.advanceTimersByTimeAsync(1000);
    }
    harness.dispose();
    return onActivity;
  }

  it("reports work when the terminal wrapped it", async () => {
    expect(await activityFor(STATUS)).toHaveBeenCalledWith("busy", "pattern");
  });

  it("reports no work when the program broke it", async () => {
    const broken = `${STATUS.slice(0, COLS)}\r\n${STATUS.slice(COLS)}`;
    expect(await activityFor(broken)).not.toHaveBeenCalledWith("busy", expect.anything());
  });
});
