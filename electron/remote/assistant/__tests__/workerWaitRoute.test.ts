import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import { HOST_WATCH_AGENTS_MAX } from "../../../../shared/types/hostControl.js";
import type { LaneWake } from "../../../services/mcp-server/terminalNotify.js";
import type { AgentWaitingPayload } from "../../metrics/linkMethods.js";
import { formatWorkerWaitLine } from "../../../services/mcp-server/noticeFormat.js";
import type { OpenRun } from "../HostCallRuntime.js";
import {
  WORKER_ASK_LISTED_MS,
  WORKER_WAIT_ATTEMPTS_MAX,
  WORKER_WAIT_PENDING_MAX_MS,
  WORKER_WAIT_PENDING_RECHECK_MS,
  WORKER_WAIT_RETRY_MS,
  WORKER_WAIT_SETTLE_MS,
  WorkerWaitRoute,
  type OpenWait,
  type RouteHeard,
  type RouteReceiver,
  type WaitCoverage,
  type WorkerAsk,
} from "../workerWaitRoute.js";

function lane(projectId: string, slot: number, sessionId = `${projectId}-${slot}`): OpenRun {
  return { projectId, slot, sessionId, terminalId: `pane-${sessionId}`, launchGeneration: 1 };
}

const GLOBAL = lane(GLOBAL_ASSISTANT_ID, 0, "global");
/** A linked Shell's coordinator, as the route offers it a project (#18343). */
const shellRun = lane(GLOBAL_ASSISTANT_ID, 0, "shell-g");

function heard(terminalId: string, overrides: Partial<RouteHeard> = {}): RouteHeard {
  return {
    source: "event",
    terminalId,
    projectId: "proj-1",
    worktreeId: "/work/app",
    incarnation: 3,
    agentIncarnation: 0,
    waitingReason: "question",
    refined: false,
    seenAt: 1_000,
    ...overrides,
  };
}

describe("WorkerWaitRoute (#18279)", () => {
  let listener:
    | ((terminalId: string, heard: RouteHeard | null, workingAt?: number, ended?: boolean) => void)
    | null;
  let askListener: ((ask: WorkerAsk) => void) | null;
  let receivers: Map<string, RouteReceiver>;
  let globalRun: OpenRun | null;
  let generations: Map<string, number>;
  let assistants: Set<string>;
  /** Assistant panes that are a project's running lane here, by the project each is. */
  let lanes: Map<string, string>;
  /** Workers an Assistant launched, and the agent run each provenance read was asked of. */
  let launched: Set<string>;
  let launchedRuns: Array<number | null>;
  /** What requested notices say, by terminal, and the `since` each was asked with. */
  let notices: Map<string, WaitCoverage>;
  let noticeSince: number[];
  /** Whether each notice read asked of a turn's end rather than a wait. */
  let noticeTurns: boolean[];
  /** What the receiver's watches say, by session and terminal. */
  let watches: Map<string, WaitCoverage>;
  /** Sessions whose panes the person stopped. */
  let stopped: Set<string>;
  let queued: Array<{ lane: { helpSessionId: string }; wake: LaneWake }>;
  let openWaits: Promise<readonly OpenWait[]> | undefined;
  /** Waits promised to a lane here and handed back to Shells' watches. */
  let handedBack: AgentWaitingPayload[];
  let ids: number;
  let route: WorkerWaitRoute;

  const make = () =>
    new WorkerWaitRoute({
      observe: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
      observeAsks: (next) => {
        askListener = next;
        return () => {
          askListener = null;
        };
      },
      ...(openWaits !== undefined ? { readOpenWaits: () => openWaits! } : {}),
      isAssistantTerminal: (terminalId) => assistants.has(terminalId),
      laneOf: (terminalId) => lanes.get(terminalId) ?? null,
      liveGeneration: (terminalId) => generations.get(terminalId) ?? null,
      receiverFor: (projectId) => receivers.get(projectId) ?? globalRun,
      coordinator: () => globalRun,
      launchedByAssistant: (terminalId, _generation, agentIncarnation) => {
        launchedRuns.push(agentIncarnation);
        return launched.has(terminalId);
      },
      coveredByNotice: (terminalId, since, _receiverPane, turn) => {
        noticeSince.push(since);
        noticeTurns.push(turn === true);
        return notices.get(terminalId) ?? null;
      },
      coveredByWatch: (run, terminalId) => watches.get(`${run.sessionId}:${terminalId}`) ?? null,
      receiverStopped: (run) => stopped.has(run.sessionId),
      queueNotice: (target, wake) => queued.push({ lane: target, wake }),
      handBack: (wait) => handedBack.push(wait),
      now: () => Date.now(),
      newId: () => `id-${++ids}`,
    });

  const hear = (terminalId: string, overrides: Partial<RouteHeard> = {}) =>
    listener?.(terminalId, heard(terminalId, overrides));
  /** The worker starts a turn at `at`, and ends it as `overrides` say after it. */
  const work = (terminalId: string, at: number) => listener?.(terminalId, null, at);
  const stop = (terminalId: string, overrides: Partial<RouteHeard> = {}) =>
    hear(terminalId, { waitingReason: "prompt", fromWorking: true, seenAt: 9_000, ...overrides });
  const ask = (terminalId: string, questionId: string, overrides: Partial<WorkerAsk> = {}) =>
    askListener?.({
      questionId,
      terminalId,
      projectId: "proj-1",
      launchGeneration: 3,
      askedAt: 9_500,
      ...overrides,
    });
  const signal = (entry: { wake: LaneWake } | undefined) => entry?.wake.workerWaits?.signal;
  const settle = () => vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS);
  const names = (entry: { wake: LaneWake } | undefined) =>
    entry?.wake.workerWaits?.agents.map((agent) => agent.terminalId);
  const typed = (entry: { wake: LaneWake }) => {
    expect(entry.wake.recheck()).toEqual({ kind: "ready" });
    expect(entry.wake.beforeType()).toBe(true);
    entry.wake.report({ kind: "delivered" });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    listener = null;
    askListener = null;
    receivers = new Map();
    globalRun = null;
    generations = new Map(Array.from({ length: 12 }, (_, i) => [`w${i + 1}`, 3]));
    assistants = new Set(["lead-pane"]);
    lanes = new Map();
    launched = new Set();
    launchedRuns = [];
    notices = new Map();
    noticeSince = [];
    noticeTurns = [];
    watches = new Map();
    stopped = new Set();
    queued = [];
    openWaits = undefined;
    handedBack = [];
    ids = 0;
    route = make();
  });

  afterEach(() => {
    route.dispose();
    vi.useRealTimers();
  });

  it("tells the project's lowest running lane once its settle holds", () => {
    receivers.set("proj-1", lane("proj-1", 2));
    hear("w1");
    vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
    expect(queued).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(queued).toHaveLength(1);
    expect(queued[0].lane.helpSessionId).toBe("proj-1-2");
    expect(queued[0].wake.kind).toBe("worker-wait");
    expect(names(queued[0])).toEqual(["w1"]);
    expect(queued[0].wake.workerWaits?.global).toBe(false);
  });

  it("falls back to the global coordinator, naming the tool it reads with", () => {
    globalRun = GLOBAL;
    hear("w2");
    settle();
    expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global"]);
    const waits = queued[0].wake.workerWaits!;
    expect(waits.global).toBe(true);
    expect(formatWorkerWaitLine(waits.agents, waits.global)).toContain("host.status on local");
  });

  it("holds a wait nobody hears until an Assistant is seen starting", () => {
    hear("w1");
    settle();
    vi.advanceTimersByTime(60_000);
    expect(queued).toHaveLength(0);
    receivers.set("proj-1", lane("proj-1", 0));
    listener?.("lead-pane", null);
    vi.advanceTimersByTime(0);
    expect(names(queued[0])).toEqual(["w1"]);
  });

  it("tells one wait once, through its refinements, and a later wait again", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1", { waitingReason: "approval" });
    settle();
    typed(queued[0]);
    hear("w1", { waitingReason: "question", refined: true });
    settle();
    expect(queued).toHaveLength(1);
    listener?.("w1", null);
    hear("w1", { seenAt: 9_000 });
    settle();
    expect(queued).toHaveLength(2);
  });

  it("tells a prompt only once it becomes a question, counting coverage from then", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1", { waitingReason: "prompt", seenAt: 1_000 });
    settle();
    expect(queued).toHaveLength(0);
    hear("w1", { waitingReason: "question", refined: true, seenAt: 4_000 });
    settle();
    expect(queued).toHaveLength(1);
    expect(noticeSince).toEqual([4_000]);
    hear("w2");
    listener?.("w2", null);
    settle();
    expect(queued).toHaveLength(1);
  });

  it("never tells an assistant's own pane, a wait with no project, or one in the trash", () => {
    globalRun = GLOBAL;
    hear("lead-pane");
    hear("w2", { projectId: null });
    hear("w3");
    listener?.("w3", null);
    settle();
    expect(queued).toHaveLength(0);
  });

  it("leaves a wait another notice told, and looks again at one it may still tell", () => {
    const lead = lane("proj-1", 0);
    receivers.set("proj-1", lead);
    notices.set("w1", "told");
    watches.set(`${lead.sessionId}:w2`, "told");
    notices.set("w3", "pending");
    watches.set(`${lead.sessionId}:w4`, "pending");
    for (const id of ["w1", "w2", "w3", "w4", "w5"]) hear(id);
    settle();
    expect(queued.map(names)).toEqual([["w5"]]);

    // The requested notice went out; the watch's line was withdrawn before typing.
    notices.set("w3", "told");
    watches.set(`${lead.sessionId}:w4`, null);
    vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS);
    expect(queued.map(names)).toEqual([["w5"], ["w4"]]);
  });

  it("tells a wait anyway once another pane's notice has only promised it for too long", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    notices.set("w1", "pending");
    notices.set("w2", "pending-here");
    vi.setSystemTime(1_000);
    hear("w1", { seenAt: 1_000 });
    hear("w2", { seenAt: 1_000 });
    vi.advanceTimersByTime(WORKER_WAIT_PENDING_MAX_MS - WORKER_WAIT_PENDING_RECHECK_MS);
    expect(queued).toHaveLength(0);
    vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS * 2);
    // One the receiver's own pane will hear never goes out twice into it.
    expect(queued.map(names)).toEqual([["w1"]]);
  });

  it("never undoes the person's Stop on a receiver, even after another receiver fails it", () => {
    const first = lane("proj-1", 0);
    receivers.set("proj-1", first);
    hear("w1");
    settle();
    stopped.add(first.sessionId);
    queued[0].wake.report({ kind: "unavailable", reason: "stopped" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS * 3);
    listener?.("lead-pane", null);
    vi.advanceTimersByTime(0);
    expect(queued).toHaveLength(1);

    receivers.set("proj-1", lane("proj-1", 1));
    listener?.("lead-pane", null);
    vi.advanceTimersByTime(0);
    expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["proj-1-0", "proj-1-1"]);
    // That one goes too, and the stopped one is what's left; the Stop still holds.
    stopped.delete(first.sessionId);
    receivers.set("proj-1", first);
    queued[1].wake.report({ kind: "unavailable", reason: "relaunched" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS * 3);
    listener?.("lead-pane", null);
    vi.advanceTimersByTime(0);
    expect(queued).toHaveLength(2);
  });

  it("never offers a wait to a receiver the person stopped while another notice held it", () => {
    const lead = lane("proj-1", 0);
    receivers.set("proj-1", lead);
    notices.set("w1", "pending-here");
    hear("w1");
    settle();
    // Stop cleared the receiver's own requested notice.
    stopped.add(lead.sessionId);
    notices.delete("w1");
    vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS);
    expect(queued).toHaveLength(0);
  });

  it("offers a line stopped by anything but the person again later, as any refusal", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1");
    settle();
    // Daintree control turned off and on again: the same run hears it after the wait.
    queued[0].wake.report({ kind: "unavailable", reason: "stopped" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
    expect(queued).toHaveLength(2);
  });

  it("gathers the waits that settle together into lines per receiver, naming every one", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    globalRun = GLOBAL;
    const many = Array.from({ length: HOST_WATCH_AGENTS_MAX + 1 }, (_, i) => `w${i + 1}`);
    for (const id of many) hear(id);
    hear("w12", { projectId: "proj-2" });
    settle();
    expect(queued.map((entry) => [entry.lane.helpSessionId, names(entry)])).toEqual([
      ["proj-1-0", many.slice(0, HOST_WATCH_AGENTS_MAX)],
      ["proj-1-0", many.slice(HOST_WATCH_AGENTS_MAX)],
      ["global", ["w12"]],
    ]);
  });

  it("moves a queued wait to the project's own lane when one starts before it is typed", () => {
    globalRun = GLOBAL;
    hear("w1");
    hear("w3", { projectId: "proj-2" });
    settle();
    expect(queued).toHaveLength(1);
    receivers.set("proj-1", lane("proj-1", 1));
    expect(queued[0].wake.recheck()).toEqual({ kind: "ready" });
    expect(names(queued[0])).toEqual(["w3"]);
    vi.advanceTimersByTime(0);
    expect(queued).toHaveLength(2);
    expect(queued[1].lane.helpSessionId).toBe("proj-1-1");
    expect(names(queued[1])).toEqual(["w1"]);
  });

  it("drops a queued wait back at a plain prompt, and tells it if it asks again", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1", { waitingReason: "approval" });
    hear("w2");
    settle();
    hear("w1", { waitingReason: "prompt", refined: true });
    expect(queued[0].wake.beforeType()).toBe(true);
    expect(names(queued[0])).toEqual(["w2"]);
    hear("w1", { waitingReason: "question", refined: true });
    settle();
    expect(names(queued[1])).toEqual(["w1"]);
  });

  it("offers a line its receiver couldn't take to the next at once, and to it again later, a few times", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1");
    settle();
    queued[0].wake.report({ kind: "unavailable", reason: "capacity" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS - 1);
    expect(queued).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(queued).toHaveLength(2);

    receivers.set("proj-1", lane("proj-1", 1));
    queued[1].wake.report({ kind: "unavailable", reason: "relaunched" });
    vi.advanceTimersByTime(0);
    expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual([
      "proj-1-0",
      "proj-1-0",
      "proj-1-1",
    ]);
    expect(queued).toHaveLength(WORKER_WAIT_ATTEMPTS_MAX);
    queued[2].wake.report({ kind: "unavailable", reason: "capacity" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS * 2);
    expect(queued).toHaveLength(WORKER_WAIT_ATTEMPTS_MAX);
  });

  it("offers again a line the host refused at admission, but never one perhaps written", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    receivers.set("proj-2", lane("proj-2", 0));
    hear("w1");
    hear("w2", { projectId: "proj-2" });
    settle();
    const [first, second] = queued;
    expect(first.wake.beforeType()).toBe(true);
    expect(second.wake.beforeType()).toBe(true);
    first.wake.report({ kind: "unavailable", reason: "line-refused" });
    second.wake.report({ kind: "ambiguous", reason: "unconfirmed" });
    vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
    expect(queued.slice(2).map(names)).toEqual([["w1"]]);
  });

  it("types nothing for a wait whose pane was relaunched before its line", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1");
    settle();
    generations.set("w1", 4);
    expect(queued[0].wake.recheck()).toEqual({ kind: "unavailable", reason: "moved-on" });
    expect(queued[0].wake.beforeType()).toBe(false);
  });

  it("tells a wait already open when it started, unless its terminal was heard meanwhile", async () => {
    route.dispose();
    let resolve!: (waits: readonly OpenWait[]) => void;
    openWaits = new Promise((done) => (resolve = done));
    route = make();
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w2", { waitingReason: "prompt" });
    // Back at work while the read ran: its row is stale.
    listener?.("w3", null);
    const row = (terminalId: string): OpenWait => ({
      terminalId,
      projectId: "proj-1",
      incarnation: 3,
      waitingReason: "question",
      seenAt: null,
    });
    resolve([row("w1"), row("w2"), row("w3")]);
    await vi.advanceTimersByTimeAsync(WORKER_WAIT_SETTLE_MS);
    expect(queued.map(names)).toEqual([["w1"]]);
  });

  it("holds no timer while nothing is due, and nothing once disposed", () => {
    expect(vi.getTimerCount()).toBe(0);
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1");
    expect(vi.getTimerCount()).toBe(1);
    route.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(listener).toBeNull();
  });

  it("formats the line as observations, naming each worker and where", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1", { waitingReason: "approval", approvalKind: "trust" });
    settle();
    const line = formatWorkerWaitLine(queued[0].wake.workerWaits?.agents ?? []);
    expect(line).toContain("terminal w1 on this machine (project proj-1, worktree /work/app");
    expect(line).toContain("folder-trust prompt");
    expect(line).toContain("Sent unasked");
    expect(line).toContain("terminal.getStatus");
  });
  describe("a project lane's own waits (#18343)", () => {
    beforeEach(() => {
      for (const pane of ["lane-2", "lane-3", "global-pane"]) {
        assistants.add(pane);
        generations.set(pane, 3);
      }
      lanes.set("lane-2", "proj-1");
      lanes.set("lane-3", "proj-2");
      // The lane is its own project's receiver: its waits still go above it.
      receivers.set("proj-1", { ...lane("proj-1", 2), terminalId: "lane-2" });
    });

    it("tells the coordinator, and only it, of a lane's approval or question", () => {
      globalRun = GLOBAL;
      hear("lane-2", { waitingReason: "approval" });
      hear("lane-3", { waitingReason: "question", projectId: "proj-2" });
      settle();
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global"]);
      expect(names(queued[0])).toEqual(["lane-2", "lane-3"]);
      expect(queued[0].wake.workerWaits?.agents.map((agent) => agent.projectId)).toEqual([
        "proj-1",
        "proj-2",
      ]);
      expect(signal(queued[0])).toBe("lane");
      const waits = queued[0].wake.workerWaits!;
      const line = formatWorkerWaitLine(waits.agents, waits.global, waits.signal);
      expect(line).toContain("2 project Assistants start waiting");
      expect(line).toContain("host.status on local");
    });

    it("tells nothing of a lane's error, its plain prompt, or the global Assistant's own wait", () => {
      globalRun = GLOBAL;
      hear("lane-2", { waitingReason: "error" });
      settle();
      hear("lane-2", { waitingReason: "prompt", fromWorking: true });
      settle();
      hear("global-pane", { waitingReason: "question" });
      settle();
      expect(queued).toHaveLength(0);
    });

    it("lets go of a lane's wait once it works again, and holds one until a coordinator runs", () => {
      globalRun = GLOBAL;
      hear("lane-2");
      listener?.("lane-2", null, 9_000);
      settle();
      expect(queued).toHaveLength(0);

      globalRun = null;
      hear("lane-2", { seenAt: 9_500 });
      settle();
      expect(queued).toHaveLength(0);
      globalRun = GLOBAL;
      listener?.("global-pane", null);
      vi.advanceTimersByTime(0);
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global"]);
    });

    it("drops a lane's queued wait once that lane is ending", () => {
      globalRun = GLOBAL;
      hear("lane-2");
      settle();
      lanes.delete("lane-2");
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      expect(queued).toHaveLength(1);
    });

    it("follows a coordinator hand-over before its line is typed", () => {
      globalRun = GLOBAL;
      hear("lane-2");
      settle();
      globalRun = lane(GLOBAL_ASSISTANT_ID, 1, "global-1");
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(0);
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global", "global-1"]);
    });
  });

  it("tells a worker's stop on an error with its approvals and questions (#18343)", () => {
    receivers.set("proj-1", lane("proj-1", 0));
    hear("w1", { waitingReason: "error" });
    settle();
    expect(names(queued[0])).toEqual(["w1"]);
    expect(signal(queued[0])).toBeUndefined();
    const line = formatWorkerWaitLine(queued[0].wake.workerWaits!.agents);
    expect(line).toContain("waiting on an error");
  });

  describe("an Assistant-launched worker's turn end (#18343)", () => {
    beforeEach(() => {
      receivers.set("proj-1", lane("proj-1", 0));
      launched.add("w1");
    });

    it("tells its project's receiver once the stop holds, counting notices from the turn's start", () => {
      work("w1", 5_000);
      stop("w1");
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
      expect(queued).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(names(queued[0])).toEqual(["w1"]);
      expect(signal(queued[0])).toBe("finish");
      expect(noticeSince).toEqual([5_000]);
      expect(noticeTurns).toEqual([true]);
      const waits = queued[0].wake.workerWaits!;
      expect(formatWorkerWaitLine(waits.agents, waits.global, waits.signal)).toContain(
        "stopped working and was seen waiting on its prompt"
      );
    });

    it("tells a turn that ended idle or completed, saying where it stopped", () => {
      launched.add("w2");
      stop("w1", { waitingReason: null, stoppedAs: "idle" });
      stop("w2", { waitingReason: null, stoppedAs: "completed" });
      settle();
      const waits = queued[0].wake.workerWaits!;
      expect(waits.agents.map((agent) => agent.stoppedAs)).toEqual(["idle", "completed"]);
      const line = formatWorkerWaitLine(waits.agents, waits.global, waits.signal);
      expect(line).toContain("stopped working and went idle");
      expect(line).toContain("stopped working and went completed");
      expect(line).toContain("2 workers Assistants launched stop");
      expect(launchedRuns).toEqual([0, 0]);
    });

    it("keeps one stop as `completed` settles into its prompt, on the stop's own settle", () => {
      stop("w1", { waitingReason: null, stoppedAs: "completed" });
      vi.advanceTimersByTime(500);
      // The monitor's follow-up: a fresh transition out of `completed`, not out of `working`.
      hear("w1", { waitingReason: "prompt", seenAt: 9_500 });
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 501);
      expect(queued).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(queued.map(signal)).toEqual(["finish"]);
      expect(noticeSince).toEqual([9_000]);
      // Told as last seen: back at its prompt.
      expect(queued[0].wake.workerWaits?.agents[0]).toMatchObject({ waitingReason: "prompt" });
      expect(queued[0].wake.workerWaits?.agents[0]).not.toHaveProperty("stoppedAs");
    });

    it("counts a turn already running when it started from when the directory saw it begin", async () => {
      route.dispose();
      let resolve!: (waits: readonly OpenWait[]) => void;
      openWaits = new Promise((done) => (resolve = done));
      route = make();
      launched.add("w2");
      const working = (terminalId: string, seenAt: number): OpenWait => ({
        terminalId,
        projectId: "proj-1",
        incarnation: 3,
        waitingReason: null,
        seenAt,
        working: true,
      });
      // w2 stops while the read runs; w1 stops after it.
      stop("w2", { seenAt: 9_000 });
      resolve([working("w1", 4_000), working("w2", 3_000)]);
      await vi.advanceTimersByTimeAsync(0);
      stop("w1", { seenAt: 9_100 });
      await vi.advanceTimersByTimeAsync(WORKER_WAIT_SETTLE_MS);
      expect(queued.map(names)).toEqual([["w2", "w1"]]);
      expect(noticeSince).toEqual([3_000, 4_000]);
    });

    it("asks after the run that stopped, so a CLI started by hand later is its own", () => {
      stop("w1", { agentIncarnation: 2 });
      settle();
      expect(launchedRuns).toEqual([2]);
    });

    it("falls back to the coordinator when the project runs no lane", () => {
      receivers.clear();
      globalRun = GLOBAL;
      stop("w1");
      settle();
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global"]);
      expect(signal(queued[0])).toBe("finish");
    });

    it("tells nothing of a worker the person launched, a pane that opened at its prompt, or work resumed", () => {
      launched.delete("w1");
      stop("w1");
      launched.add("w2");
      hear("w2", { waitingReason: "prompt" });
      launched.add("w3");
      stop("w3");
      work("w3", 9_100);
      settle();
      expect(queued).toHaveLength(0);
    });

    it("leaves a turn a requested notice told, and holds one it may still tell", () => {
      launched.add("w2");
      notices.set("w1", "told");
      notices.set("w2", "pending-here");
      stop("w1");
      stop("w2");
      settle();
      expect(queued).toHaveLength(0);
      notices.set("w2", null);
      vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS);
      expect(names(queued[0])).toEqual(["w2"]);
    });

    it("drops a queued turn end a requested notice told before it was typed", () => {
      stop("w1");
      settle();
      notices.set("w1", "told");
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      expect(queued).toHaveLength(1);
    });

    it("holds a queued line back while another line is about to tell the same stop", () => {
      receivers.clear();
      globalRun = GLOBAL;
      launched.add("w2");
      stop("w1");
      hear("w2", { waitingReason: "approval" });
      settle();
      expect(queued.map(signal)).toEqual(["finish", undefined]);
      // The receiver's own watch is about to say one; another pane may say the other.
      watches.set("global:w1", "pending");
      notices.set("w2", "pending");
      expect(queued[0].wake.beforeType()).toBe(false);
      expect(queued[1].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS);
      expect(queued).toHaveLength(2);
      // Neither said it after all: both go out again, once.
      watches.clear();
      notices.clear();
      vi.advanceTimersByTime(WORKER_WAIT_PENDING_RECHECK_MS);
      expect(queued.slice(2).map(names)).toEqual([["w1"], ["w2"]]);
    });

    it("tells the question a stop becomes as a wait, and a question after a told stop too", () => {
      stop("w1");
      hear("w1", { waitingReason: "question", refined: true, seenAt: 9_200 });
      settle();
      expect(queued.map(signal)).toEqual([undefined]);

      // A stop told first, then refined into a question without working again.
      launched.add("w2");
      stop("w2", { seenAt: 9_300 });
      settle();
      typed(queued[1]);
      hear("w2", { waitingReason: "question", refined: true, seenAt: 9_400 });
      settle();
      expect(queued.map(signal)).toEqual([undefined, "finish", undefined]);
      expect(names(queued[2])).toEqual(["w2"]);
    });

    it("holds a queued stop that became a question and a prompt again for a fresh settle", () => {
      stop("w1");
      settle();
      hear("w1", { waitingReason: "question", refined: true });
      hear("w1", { waitingReason: "prompt", refined: true });
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
      expect(queued).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(queued.map(signal)).toEqual(["finish", "finish"]);
    });

    it("holds a stop whose turn start the first read may still name until the read is in", async () => {
      route.dispose();
      let resolve!: (waits: readonly OpenWait[]) => void;
      openWaits = new Promise((done) => (resolve = done));
      route = make();
      stop("w1", { seenAt: 9_000 });
      await vi.advanceTimersByTimeAsync(WORKER_WAIT_SETTLE_MS + WORKER_WAIT_PENDING_RECHECK_MS);
      expect(queued).toHaveLength(0);
      resolve([
        {
          terminalId: "w1",
          projectId: "proj-1",
          incarnation: 3,
          waitingReason: null,
          seenAt: 4_000,
          working: true,
        },
      ]);
      await vi.advanceTimersByTimeAsync(WORKER_WAIT_PENDING_RECHECK_MS);
      expect(queued.map(names)).toEqual([["w1"]]);
      expect(noticeSince).toEqual([4_000]);
    });

    it("moves a queued stop that became a question to a wait line once the question holds", () => {
      stop("w1");
      settle();
      hear("w1", { waitingReason: "question", refined: true });
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
      expect(queued.map(signal)).toEqual(["finish"]);
      vi.advanceTimersByTime(1);
      expect(queued.map(signal)).toEqual(["finish", undefined]);
    });

    it("tells a question the stop became while the stop's line was being written", () => {
      stop("w1");
      settle();
      expect(queued[0].wake.recheck()).toEqual({ kind: "ready" });
      expect(queued[0].wake.beforeType()).toBe(true);
      hear("w1", { waitingReason: "question", refined: true });
      queued[0].wake.report({ kind: "delivered" });
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
      expect(queued.map(signal)).toEqual(["finish"]);
      vi.advanceTimersByTime(1);
      expect(queued.map(signal)).toEqual(["finish", undefined]);
      expect(names(queued[1])).toEqual(["w1"]);
    });

    it("holds a question a stop nobody heard became to its own settle when an Assistant starts", () => {
      receivers.clear();
      stop("w1");
      settle();
      hear("w1", { waitingReason: "question", refined: true });
      receivers.set("proj-1", lane("proj-1", 0));
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS - 1);
      expect(queued).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(queued.map(signal)).toEqual([undefined]);
    });

    it("offers a stop nobody heard to the next Assistant while the worker still sits there", () => {
      launched.add("w2");
      receivers.clear();
      stop("w1");
      stop("w2");
      settle();
      expect(queued).toHaveLength(0);
      work("w2", 9_800);
      receivers.set("proj-1", lane("proj-1", 0));
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w1"]]);
      expect(signal(queued[0])).toBe("finish");
      typed(queued[0]);
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(WORKER_WAIT_SETTLE_MS);
      expect(queued).toHaveLength(1);
    });

    it("offers a stop nobody heard when a hand-over brings a coordinator, with nobody stirring", () => {
      receivers.clear();
      stop("w1");
      settle();
      globalRun = GLOBAL;
      vi.advanceTimersByTime(60_000);
      expect(queued).toHaveLength(0);
      route.receiversChanged();
      vi.advanceTimersByTime(0);
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global"]);
    });
  });

  describe("a worker's question to the person (#18343)", () => {
    it("tells its project's receiver at once, once per question, naming nothing of it", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      ask("w1", "q-1");
      ask("w1", "q-1");
      ask("w1", "q-2", { askedAt: 9_600 });
      vi.advanceTimersByTime(0);
      expect(queued).toHaveLength(1);
      expect(signal(queued[0])).toBe("ask");
      expect(names(queued[0])).toEqual(["w1", "w1"]);
      const waits = queued[0].wake.workerWaits!;
      const line = formatWorkerWaitLine(waits.agents, waits.global, waits.signal);
      expect(line).toContain("asked the person through Decisions");
      expect(line).toContain("the question is the person's to answer");
    });

    it("keeps a question through the asker's own state changes, and drops it with its run", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      ask("w1", "q-1");
      work("w1", 9_700);
      vi.advanceTimersByTime(0);
      expect(queued).toHaveLength(1);
      generations.set("w1", 4);
      expect(queued[0].wake.beforeType()).toBe(false);

      // The agent quits to its shell, or the pane goes to the trash, before the line is typed.
      ask("w2", "q-2");
      ask("w2", "q-3");
      ask("w3", "q-4");
      vi.advanceTimersByTime(0);
      expect(queued.slice(1).map(names)).toEqual([["w2", "w2", "w3"]]);
      listener?.("w2", null, undefined, true);
      expect(queued[1].wake.beforeType()).toBe(true);
      expect(queued[1].wake.workerWaits?.agents.map((agent) => agent.terminalId)).toEqual(["w3"]);
    });

    it("offers a question nobody heard later only while Decisions still lists it open", () => {
      const open = new Set(["q-1"]);
      const listed = (questionId: string) => () => open.has(questionId);
      ask("w1", "q-1", { stillOpen: listed("q-1") });
      ask("w2", "q-2", { stillOpen: listed("q-2") });
      ask("w3", "q-3", { stillOpen: () => undefined });
      vi.advanceTimersByTime(0);
      expect(queued).toHaveLength(0);
      // Its asker working on or stopping says nothing of the question; Decisions does.
      work("w1", 9_600);
      stop("w2");
      vi.advanceTimersByTime(WORKER_ASK_LISTED_MS);
      receivers.set("proj-1", lane("proj-1", 0));
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w1", "w3"]]);
    });

    it("tells a question at once though Decisions hasn't listed it yet, and drops a queued one closed since", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      let open = false;
      ask("w1", "q-1", { stillOpen: () => open });
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w1"]]);
      open = true;
      vi.advanceTimersByTime(WORKER_ASK_LISTED_MS);
      expect(queued[0].wake.recheck()).toEqual({ kind: "ready" });
      // Answered while its line waited on a busy receiver.
      open = false;
      expect(queued[0].wake.beforeType()).toBe(false);
      vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      expect(queued).toHaveLength(1);
    });

    it("tells a question asked while nobody heard its project to the next Assistant, not after its run ended", () => {
      ask("w1", "q-1");
      ask("w2", "q-2");
      vi.advanceTimersByTime(0);
      expect(queued).toHaveLength(0);
      listener?.("w2", null, undefined, true);
      receivers.set("proj-1", lane("proj-1", 0));
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w1"]]);
      expect(signal(queued[0])).toBe("ask");
    });

    it("tells a question whatever a notice or watch said of the pane, and none from an Assistant", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      generations.set("lead-pane", 3);
      notices.set("w1", "pending-here");
      watches.set("proj-1-0:w1", "pending");
      notices.set("w2", "told");
      watches.set("proj-1-0:w2", "told");
      ask("w2", "q-3");
      ask("w1", "q-1");
      ask("lead-pane", "q-2");
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w2", "w1"]]);
      expect(noticeSince).toEqual([]);
    });
  });

  describe("holding a worker's wait for a lane, for linked Shells' watches (#18343)", () => {
    it("promises a worker's approval, question or error a running lane hears, and nothing else", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      receivers.set("proj-3", { ...GLOBAL, shell: { senderId: "shell-1", helpSessionId: "g" } });
      globalRun = GLOBAL;
      hear("w1", { waitingReason: "approval" });
      hear("w2", { waitingReason: "prompt" });
      hear("w3", { projectId: "proj-2" });
      hear("w4", { projectId: "proj-3", waitingReason: "error" });
      hear("w5", { waitingReason: "error" });
      hear("w6");
      generations.set("lead-pane", 3);
      lanes.set("lead-pane", "proj-1");
      hear("lead-pane", { waitingReason: "approval" });

      expect(route.holdForLane("w1", 3)).toBe(true);
      expect(route.holdForLane("w5", null)).toBe(true);
      expect(route.holdForLane("w6", 3)).toBe(true);
      // Another run in the same pane, a plain prompt, a coordinator's, a Shell's, a lane's own.
      expect(route.holdForLane("w1", 4)).toBe(false);
      expect(route.holdForLane("w2", 3)).toBe(false);
      expect(route.holdForLane("w3", 3)).toBe(false);
      expect(route.holdForLane("w4", 3)).toBe(false);
      expect(route.holdForLane("lead-pane", 3)).toBe(false);
      expect(route.holdForLane("w9", 3)).toBe(false);
      generations.delete("w5");
      expect(route.holdForLane("w5", 3)).toBe(false);

      settle();
      for (const entry of queued) typed(entry);
      vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      expect(handedBack).toEqual([]);
    });

    it("hands a promised wait back once when its lane ends and nothing else here hears it", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      hear("w1", { waitingReason: "approval", approvalKind: "trust" });
      hear("w2", { waitingReason: "approval" });
      expect(route.holdForLane("w1", 3)).toBe(true);
      receivers.delete("proj-1");
      settle();
      expect(queued).toHaveLength(0);
      expect(handedBack).toEqual([
        {
          terminalId: "w1",
          projectId: "proj-1",
          worktreeId: "/work/app",
          incarnation: 3,
          agentIncarnation: 0,
          waitingReason: "approval",
          approvalKind: "trust",
          refined: false,
          seenAt: 1_000,
        },
      ]);
      // A lane starting later is told it; the watches already were, and aren't again.
      receivers.set("proj-1", lane("proj-1", 1));
      // Nor is one nobody took though nobody promised it: the watches heard it themselves.
      expect(route.holdForLane("w2", 3)).toBe(false);
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(0);
      expect(queued.map(names)).toEqual([["w1", "w2"]]);
      queued[0].wake.report({ kind: "unavailable", reason: "relaunched" });
      receivers.delete("proj-1");
      vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      expect(handedBack.map((wait) => wait.terminalId)).toEqual(["w1"]);
      receivers.set("proj-1", lane("proj-1", 2));
      expect(route.holdForLane("w1", 3)).toBe(false);
    });

    it("leaves a promised wait to the coordinator or Shell that hears the project once its lane ends", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      receivers.set("proj-2", lane("proj-2", 0));
      hear("w1");
      hear("w2", { projectId: "proj-2" });
      expect(route.holdForLane("w1", 3)).toBe(true);
      expect(route.holdForLane("w2", 3)).toBe(true);
      receivers.delete("proj-1");
      globalRun = GLOBAL;
      receivers.set("proj-2", { ...shellRun, shell: { senderId: "shell-1", helpSessionId: "g" } });
      settle();
      expect(queued.map((entry) => entry.lane.helpSessionId)).toEqual(["global", "shell-g"]);
      for (const entry of queued) typed(entry);
      expect(handedBack).toEqual([]);
    });

    it("hands back a promised wait a Shell's offer may never have reached, never one a lane's may have", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      receivers.set("proj-2", lane("proj-2", 0));
      hear("w1");
      hear("w2", { projectId: "proj-2" });
      expect(route.holdForLane("w1", 3)).toBe(true);
      expect(route.holdForLane("w2", 3)).toBe(true);
      // w1's lane ended, and a linked Shell's coordinator drives its project.
      receivers.set("proj-1", { ...shellRun, shell: { senderId: "shell-1", helpSessionId: "g" } });
      settle();
      expect(queued).toHaveLength(2);
      for (const entry of queued) {
        expect(entry.wake.recheck()).toEqual({ kind: "ready" });
        expect(entry.wake.beforeType()).toBe(true);
        entry.wake.report({ kind: "ambiguous", reason: "no-ack" });
      }
      expect(handedBack.map((wait) => wait.terminalId)).toEqual(["w1"]);
      expect(route.holdForLane("w1", 3)).toBe(false);
      expect(route.holdForLane("w2", 3)).toBe(true);
    });

    it("hands back a promised wait once the person stops its lane, and promises it no more", () => {
      const lead = lane("proj-1", 0);
      receivers.set("proj-1", lead);
      hear("w1");
      expect(route.holdForLane("w1", 3)).toBe(true);
      stopped.add(lead.sessionId);
      settle();
      expect(queued).toHaveLength(0);
      expect(handedBack.map((wait) => wait.terminalId)).toEqual(["w1"]);
      expect(route.holdForLane("w1", 3)).toBe(false);
      // Looked at again while the Stop holds: once is all.
      listener?.("lead-pane", null);
      vi.advanceTimersByTime(0);
      expect(handedBack).toHaveLength(1);
    });

    it("promises no more a wait whose last line was refused while it sat at a plain prompt", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      hear("w1", { waitingReason: "approval" });
      expect(route.holdForLane("w1", 3)).toBe(true);
      settle();
      for (let attempt = 1; attempt < WORKER_WAIT_ATTEMPTS_MAX; attempt += 1) {
        queued.at(-1)!.wake.report({ kind: "unavailable", reason: "capacity" });
        vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      }
      const last = queued.at(-1)!;
      expect(last.wake.recheck()).toEqual({ kind: "ready" });
      expect(last.wake.beforeType()).toBe(true);
      hear("w1", { waitingReason: "prompt", refined: true });
      last.wake.report({ kind: "unavailable", reason: "capacity" });
      // A plain prompt has nothing to hand back; asking again, it is no lane's.
      expect(handedBack).toEqual([]);
      hear("w1", { refined: true });
      expect(route.holdForLane("w1", 3)).toBe(false);
    });

    it("hands back a promised wait whose lines ran out of attempts, and none its lane was told", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      hear("w1");
      hear("w2", { projectId: "proj-2" });
      receivers.set("proj-2", lane("proj-2", 0));
      expect(route.holdForLane("w1", 3)).toBe(true);
      expect(route.holdForLane("w2", 3)).toBe(true);
      settle();
      const forW2 = queued.find((entry) => names(entry)?.includes("w2"))!;
      typed(forW2);
      for (let attempt = 0; attempt < WORKER_WAIT_ATTEMPTS_MAX; attempt += 1) {
        const line = queued.filter((entry) => names(entry)?.includes("w1")).at(-1)!;
        expect(handedBack).toEqual([]);
        line.wake.report({ kind: "unavailable", reason: "capacity" });
        vi.advanceTimersByTime(WORKER_WAIT_RETRY_MS);
      }
      expect(handedBack.map((wait) => wait.terminalId)).toEqual(["w1"]);
      // Its lane still runs, but never took it: a later read must name it, not promise it again.
      expect(route.holdForLane("w1", 3)).toBe(false);
      expect(route.holdForLane("w2", 3)).toBe(true);
    });

    it("hands back a promised wait it forgets to make room, and never one it never promised", () => {
      receivers.set("proj-1", lane("proj-1", 0));
      hear("w1");
      expect(route.holdForLane("w1", 3)).toBe(true);
      hear("w2", { projectId: "proj-9" });
      for (let n = 0; n < 600; n += 1) {
        generations.set(`x${n}`, 3);
        hear(`x${n}`, { waitingReason: "prompt" });
      }
      expect(handedBack.map((wait) => wait.terminalId)).toEqual(["w1"]);
    });
  });
});
