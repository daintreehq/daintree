import { describe, it, expect, vi, afterEach } from "vitest";
import { stubProcessKillForFile } from "../../../__tests__/helpers/processKillGuard.js";
import type { IPty } from "node-pty";
import { TerminalProcess } from "../TerminalProcess.js";
import { AnalysisWorkerPool, type WorkerLike } from "../analysis/AnalysisWorkerPool.js";
import type { SpawnContext } from "../terminalSpawn.js";
import type { HostToWorkerMessage, WorkerToHostMessage } from "../analysisWorkerProtocol.js";

vi.mock("../../../utils/windowsTreeKill.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../utils/windowsTreeKill.js")>()),
  killWindowsProcessTrees: vi.fn(async () => []),
  killWindowsProcessTreesSync: vi.fn(() => []),
}));

vi.mock("node-pty", () => {
  return { spawn: vi.fn() };
});

class FakeWorker implements WorkerLike {
  posted: HostToWorkerMessage[] = [];
  private listeners = new Map<string, Array<(arg: never) => void>>();

  postMessage(msg: unknown): void {
    this.posted.push(msg as HostToWorkerMessage);
  }

  on(event: string, cb: (arg: never) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  unref(): void {}

  emit(event: "message", msg: WorkerToHostMessage): void {
    for (const cb of this.listeners.get(event) ?? []) {
      (cb as (a: unknown) => void)(msg);
    }
  }
}

function createMockPty(write: (data: string) => void = () => {}): IPty {
  const pty: Partial<IPty> = {
    pid: 123,
    cols: 80,
    rows: 24,
    write,
    resize: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
  };
  return pty as IPty;
}

function createWorkerModeTerminal(
  options: {
    write?: (data: string) => void;
    launchAgentId?: string;
    onObservedTitle?: (id: string, title: string) => void;
  } = {}
) {
  const workers: FakeWorker[] = [];
  const pool = new AnalysisWorkerPool(1, () => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  });
  const agentStateService = {
    handleActivityState: vi.fn(),
    updateAgentState: vi.fn(),
    transitionState: vi.fn(),
  };
  const ctx: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };
  const terminal = new TerminalProcess(
    "t1",
    {
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      kind: "terminal" as const,
      launchAgentId: options.launchAgentId,
    },
    { emitData: () => {}, onExit: () => {}, onObservedTitle: options.onObservedTitle },
    {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      agentStateService: agentStateService as any,
      ptyPool: null,
      processTreeCache: null,
      analysisWorkerPool: pool,
    },
    ctx,
    createMockPty(options.write)
  );
  return { terminal, worker: workers[0], agentStateService, pool };
}

// Mock ptys carry made-up PIDs that belong to real processes on the machine
// running the suite; every kill path below must land on a stub (#14418). The
// stub outlives ProcessTreeKiller's 500ms SIGKILL escalation.
stubProcessKillForFile(600);

describe("TerminalProcess worker-mode analysis events", () => {
  it("allocates no local mirror and reads the visible screen as empty", () => {
    const { terminal } = createWorkerModeTerminal();
    const internals = terminal as unknown as { analysis: { kind: string } };

    expect(internals.analysis.kind).toBe("worker");
    expect(terminal.getInfo().headlessTerminal).toBeUndefined();
    expect(terminal.getInfo().serializeAddon).toBeUndefined();
    expect(terminal.getVisibleActivityLines(10)).toEqual([]);
    expect(terminal.getVisibleActivitySnapshot(10)).toMatchObject({ length: 0 });
    terminal.dispose();
  });

  it("writes the worker mirror's reply only for a chunk no answering view was handed (#18367)", () => {
    const write = vi.fn<(data: string) => void>();
    const { terminal, worker } = createWorkerModeTerminal({ write });
    const spawnedAt = terminal.getInfo().spawnedAt;
    const candidate = (data: string, replyTag?: number, epoch = 0): WorkerToHostMessage => ({
      type: "reply-candidate",
      terminalId: "t1",
      data,
      epoch,
      spawnedAt,
      replyTag,
    });
    terminal.grantReplies(0, 10, 1);
    terminal.settleReplies(1, [0, 10]);

    worker.emit("message", candidate("\x1b[1;1R", 10));
    worker.emit("message", candidate("\x1b[2;1R", 20));
    worker.emit("message", candidate("\x1b[3;1R"));
    worker.emit("message", candidate("\x1b[4;1R", 30, 1));

    expect(write.mock.calls).toEqual([["\x1b[2;1R"]]);
    terminal.dispose();
  });

  it("labels the run from the worker mirror's titles, and none from an earlier feed or pty (#18369)", () => {
    vi.useFakeTimers();
    try {
      const onObservedTitle = vi.fn<(id: string, title: string) => void>();
      const { terminal, worker } = createWorkerModeTerminal({
        launchAgentId: "claude",
        onObservedTitle,
      });
      const spawnedAt = terminal.getInfo().spawnedAt;
      const title = (text: string, epoch = 0, at = spawnedAt): WorkerToHostMessage => ({
        type: "title",
        terminalId: "t1",
        title: text,
        epoch,
        spawnedAt: at,
      });

      worker.emit("message", title("From the replaced feed", 1));
      worker.emit("message", title("From the last pty", 0, spawnedAt - 1));
      vi.advanceTimersByTime(1_000);
      expect(onObservedTitle).not.toHaveBeenCalled();

      worker.emit("message", title("Fix the login flow"));
      vi.advanceTimersByTime(1_000);
      expect(onObservedTitle.mock.calls).toEqual([["t1", "Fix the login flow"]]);
      expect(terminal.getInfo().lastObservedTitle).toBe("Fix the login flow");
      terminal.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a stale waiting-timeout from an old monitor generation", () => {
    const { terminal, worker, agentStateService } = createWorkerModeTerminal();
    const spawnedAt = terminal.getInfo().spawnedAt;

    worker.emit("message", {
      type: "waiting-timeout",
      terminalId: "t1",
      spawnedAt: spawnedAt - 1,
    });
    expect(agentStateService.updateAgentState).not.toHaveBeenCalled();

    worker.emit("message", { type: "waiting-timeout", terminalId: "t1", spawnedAt });
    expect(agentStateService.updateAgentState).toHaveBeenCalledTimes(1);
    expect(agentStateService.updateAgentState).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      { type: "watchdog-timeout" },
      "timeout",
      0.6
    );
  });

  it("rejects stale activity-state with the same session guard", () => {
    const { terminal, worker, agentStateService } = createWorkerModeTerminal();
    const spawnedAt = terminal.getInfo().spawnedAt;

    worker.emit("message", {
      type: "activity-state",
      terminalId: "t1",
      spawnedAt: spawnedAt - 1,
      state: "busy",
      metadata: { trigger: "output" },
    });
    expect(agentStateService.handleActivityState).not.toHaveBeenCalled();

    worker.emit("message", {
      type: "activity-state",
      terminalId: "t1",
      spawnedAt,
      state: "busy",
      metadata: { trigger: "output" },
    });
    expect(agentStateService.handleActivityState).toHaveBeenCalledTimes(1);
  });
});

describe("TerminalProcess mirror geometry divergence (#11719)", () => {
  function memorySample(cols: number, rows: number, replayInFlight = false): WorkerToHostMessage {
    return {
      type: "memory-sample",
      heapUsedBytes: 1,
      externalBytes: 1,
      sessionCount: 1,
      sessions: [{ terminalId: "t1", bufferLines: 10, cols, rows, replayInFlight }],
      sampledAt: 1,
    };
  }

  function geometryMessages(worker: FakeWorker) {
    return worker.posted.filter((m) => m.type === "resize" || m.type === "ensure-geometry");
  }

  it("re-asserts the grid when the PTY is already at the requested size", () => {
    const { terminal, worker } = createWorkerModeTerminal();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // The mock PTY is 80x24, so this takes the "unchanged" branch — the only
    // branch a re-assertion of the current size ever reaches.
    expect(terminal.resize(80, 24).outcome).toBe("unchanged");
    // Nothing has said the mirror drifted, so no worker traffic is generated.
    expect(geometryMessages(worker)).toHaveLength(0);

    // The worker reports a mirror on a different grid.
    worker.emit("message", memorySample(120, 40));
    expect(geometryMessages(worker)).toHaveLength(1);

    // And a later re-assertion is still able to repair, rather than being
    // short-circuited by the PTY dims already matching.
    expect(terminal.resize(80, 24).outcome).toBe("unchanged");
    expect(geometryMessages(worker).length).toBeGreaterThan(1);
    warn.mockRestore();
  });

  it("logs a divergence once per episode and clears it on agreement", () => {
    const { worker } = createWorkerModeTerminal();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const divergenceWarnings = () =>
      warn.mock.calls.filter((call) => String(call[0]).includes("Mirror grid diverged")).length;

    worker.emit("message", memorySample(120, 40));
    expect(divergenceWarnings()).toBe(1);
    const logged = String(warn.mock.calls[warn.mock.calls.length - 1]![0]);
    // Both grids in one line: the whole point is settling the next report from
    // a user's log rather than from code archaeology.
    expect(logged).toContain("120x40");
    expect(logged).toContain("80x24");

    // The check rides the sample cadence, so an unchanged split must not
    // re-log on every tick.
    worker.emit("message", memorySample(120, 40));
    expect(divergenceWarnings()).toBe(1);

    // Converged: the episode closes...
    worker.emit("message", memorySample(80, 24));
    expect(divergenceWarnings()).toBe(1);

    // ...and a fresh split is a fresh episode.
    worker.emit("message", memorySample(120, 40));
    expect(divergenceWarnings()).toBe(2);
    warn.mockRestore();
  });

  it("keeps retrying the repair while a split persists, unlike the log", () => {
    const { worker } = createWorkerModeTerminal();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Deduping the repair alongside the log would re-seal the divergence: the
    // first repair's post can be dropped, and nothing else re-drives it.
    worker.emit("message", memorySample(120, 40));
    worker.emit("message", memorySample(120, 40));
    worker.emit("message", memorySample(120, 40));

    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes("Mirror grid diverged"))
    ).toHaveLength(1);
    expect(geometryMessages(worker).length).toBeGreaterThan(1);
    warn.mockRestore();
  });

  it("does not report a mirror parked by a session replay", () => {
    const { worker } = createWorkerModeTerminal();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // A replay deliberately parks the mirror on the snapshot's capture grid
    // (#11552), so disagreement here is healthy. Crying wolf would make the
    // log useless for the thing it exists to settle.
    worker.emit("message", memorySample(40, 12, true));

    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes("Mirror grid diverged"))
    ).toHaveLength(0);
    expect(geometryMessages(worker)).toHaveLength(0);
  });

  it("reports a rows-only split, which a cols-only check would miss", () => {
    const { worker } = createWorkerModeTerminal();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Columns agree; rows do not. Cols-only diagnostics would call this healthy
    // even though cursor addressing and full-screen TUIs are already corrupt.
    worker.emit("message", memorySample(80, 40));
    expect(
      warn.mock.calls.filter((call) => String(call[0]).includes("Mirror grid diverged")).length
    ).toBe(1);
    warn.mockRestore();
  });
});

describe("TerminalProcess worker-mode output progress (#12428)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const viewport = (lines: string[]): WorkerToHostMessage => ({
    type: "viewport",
    terminalId: "t1",
    lines,
    cursorLine: null,
    bracketedPasteMode: false,
  });

  it("stamps the record from the worker's viewport digest", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000);
    const { terminal, worker } = createWorkerModeTerminal();
    expect(terminal.getPublicState().lastOutputChangeAt).toBeUndefined();

    worker.emit("message", viewport(["● Done.", "✻ Thinking… (2s · esc to interrupt)"]));
    expect(terminal.getPublicState().lastOutputChangeAt).toBe(10_000);
    expect(terminal.getInfo().lastOutputChangeAt).toBe(10_000);

    // Only the footer moved.
    vi.setSystemTime(20_000);
    worker.emit("message", viewport(["● Done.", "✽ Thinking… (12s · esc to interrupt)"]));
    expect(terminal.getPublicState().lastOutputChangeAt).toBe(10_000);

    vi.setSystemTime(30_000);
    worker.emit(
      "message",
      viewport(["● Done.", "● Next step.", "✶ Thinking… (22s · esc to interrupt)"])
    );
    expect(terminal.getPublicState().lastOutputChangeAt).toBe(30_000);
  });

  it("re-baselines on the digest that follows a resize instead of stamping it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(10_000);
    const { terminal, worker } = createWorkerModeTerminal();
    worker.emit("message", viewport(["a line long enough to wrap"]));

    terminal.resize(120, 40);
    vi.setSystemTime(10_300);
    worker.emit("message", viewport(["a line long", "enough to wrap"]));

    expect(terminal.getPublicState().lastOutputChangeAt).toBe(10_000);
  });
});

describe("TerminalProcess worker-mode bracketed paste (#15629)", () => {
  const viewport = (bracketedPasteMode: boolean): WorkerToHostMessage => ({
    type: "viewport",
    terminalId: "t1",
    lines: ["❯ "],
    cursorLine: "❯ ",
    bracketedPasteMode,
  });

  it("reports the mode the worker's mirror last parsed", () => {
    const { terminal, worker } = createWorkerModeTerminal();
    expect(terminal.isBracketedPasteMode()).toBe(false);

    worker.emit("message", viewport(true));
    expect(terminal.isBracketedPasteMode()).toBe(true);

    worker.emit("message", viewport(false));
    expect(terminal.isBracketedPasteMode()).toBe(false);
    terminal.dispose();
  });

  it("forgets the mode once the analysis slot is released", () => {
    const { terminal, worker } = createWorkerModeTerminal();
    worker.emit("message", viewport(true));

    terminal.dispose();

    expect(terminal.isBracketedPasteMode()).toBe(false);
  });
});
