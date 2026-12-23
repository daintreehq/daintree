import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordPromptInput,
  stampPromptInput,
} from "../../../../shared/utils/terminalInputProvenance.js";
import {
  QUEUED_SEND_APPEND_MAX_BYTES,
  QUEUED_SEND_APPEND_MAX_PARTS,
} from "../../../../shared/types/queuedSend.js";
import { appendHandbackInstruction } from "../../../../shared/utils/handback.js";
import type {
  LaneWake,
  NotifyTerminalInfo,
  OwnPane,
  PendingNotify,
} from "../../mcp-server/terminalNotify.js";
import {
  HoldRefusedError,
  WorkerSteerQueue,
  type HeldRunIdentity,
  type HoldSteerRequest,
} from "../WorkerSteerQueue.js";

const PROJECT = "proj-1";
const WORKER = "term-worker";
const OWNER = "principal\u0000relay\u0000shell-1\u0000help-1";
const OTHER = "principal\u0000relay\u0000shell-1\u0000help-2";

describe("WorkerSteerQueue (#16187)", () => {
  let now: number;
  let generation: number | null;
  let projectOf: string | null;
  let wakes: Array<{ pane: OwnPane; projectId: string; wake: LaneWake }>;
  let enqueue: (pane: OwnPane, projectId: string, wake: LaneWake) => void;
  let tokens: number;
  let queue: WorkerSteerQueue;

  const atPrompt = (extra: Partial<NotifyTerminalInfo> = {}): NotifyTerminalInfo => ({
    projectId: PROJECT,
    detectedAgentId: "claude",
    agentState: "waiting",
    waitingReason: "prompt",
    lastStateChange: 5_000,
    hasPty: true,
    agentIncarnation: 2,
    agentSessionId: "sess-1",
    launchGeneration: 4,
    ...extra,
  });

  const request = (extra: Partial<HoldSteerRequest> = {}): HoldSteerRequest => ({
    principal: OWNER,
    projectId: PROJECT,
    terminalId: WORKER,
    generation: 4,
    run: { agentIncarnation: 2, agentSessionId: "sess-1" },
    text: "[stamped] Rebase onto develop",
    promptAsWritten: "Rebase onto develop",
    ttlSeconds: 1_800,
    authorize: () => null,
    isWriting: () => false,
    ...extra,
  });

  const lastWake = (): LaneWake => wakes.at(-1)!.wake;

  beforeEach(() => {
    now = 1_000;
    generation = 4;
    projectOf = PROJECT;
    wakes = [];
    tokens = 0;
    enqueue = (pane, projectId, wake) => wakes.push({ pane, projectId, wake });
    queue = new WorkerSteerQueue({
      enqueueWake: (pane, projectId, wake) => enqueue(pane, projectId, wake),
      paneFor: (terminalId) => ({ key: `pane\u0000worker-principal`, terminalId }),
      getLiveGeneration: () => generation,
      getTerminalProjectId: () => projectOf,
      now: () => now,
      newToken: () => `tok-${++tokens}`,
    });
  });

  it("queues a steer wake on the worker's own notice line, carrying its prompt and lifetime", () => {
    const held = queue.hold(request({ handbackCode: "hb-1", ttlSeconds: 600 }));

    expect(held).toEqual({ queuedSendToken: "tok-1", expiresAt: 601_000 });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.pane).toEqual({ key: "pane\u0000worker-principal", terminalId: WORKER });
    expect(wakes[0]!.projectId).toBe(PROJECT);
    expect(lastWake()).toMatchObject({
      id: "tok-1",
      kind: "steer",
      steer: {
        text: "[stamped] Rebase onto develop",
        promptAsWritten: "Rebase onto develop",
        handbackCode: "hb-1",
        principal: OWNER,
      },
      // The line may hold it as long as any prompt may wait; its own time is `expiresAt`.
      maxPendingMs: 3_600_000,
    });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({
      status: "queued",
      queuedAt: 1_000,
      expiresAt: 601_000,
      waitingOn: "working",
    });
  });

  it("drops one held for an agent another has taken the PTY from, and keeps it for that agent (#18172)", () => {
    queue.hold(
      request({ run: { agentIncarnation: 2, agentSessionId: "sess-1", agentId: "claude" } })
    );

    expect(lastWake().recheck(atPrompt())).toEqual({ kind: "ready" });
    expect(lastWake().recheck(atPrompt({ detectedAgentId: "codex" }))).toEqual({
      kind: "unavailable",
      reason: "restarted",
    });
  });

  it("reports what a send held at an approval waits on, not a turn (#18172)", () => {
    queue.hold(request({ waitingOn: "approval" }));

    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "queued", waitingOn: "approval" });
  });

  it("holds while the worker works, at a question or an approval, and goes at its exact prompt", () => {
    queue.hold(request());
    const wake = lastWake();

    expect(wake.recheck(atPrompt({ agentState: "working" }))).toEqual({
      kind: "held",
      reason: "working",
    });
    expect(wake.recheck(atPrompt({ waitingReason: "question" }))).toEqual({
      kind: "held",
      reason: "question",
    });
    expect(wake.recheck(atPrompt({ waitingReason: "approval" }))).toEqual({
      kind: "held",
      reason: "approval",
    });
    expect(queue.status(OWNER, "tok-1")?.waitingOn).toBe("approval");
    expect(wake.recheck(atPrompt())).toEqual({ kind: "ready" });
  });

  it("waits while a live steer writes to the worker", () => {
    let writing = true;
    queue.hold(request({ isWriting: () => writing }));

    expect(lastWake().recheck(atPrompt())).toEqual({ kind: "held", reason: "writing" });
    writing = false;
    expect(lastWake().recheck(atPrompt())).toEqual({ kind: "ready" });
  });

  it("drops on someone else's prompt-capable input since it was held, never on its own sender's", () => {
    const run: HeldRunIdentity = { agentIncarnation: 2, agentSessionId: "sess-1" };
    stampPromptInput(run, 900);
    queue.hold(request({ run }));
    const wake = lastWake();

    // What was typed before it was held is the baseline, and its sender's own keys pass.
    const info = atPrompt({ unheldPromptInput: { lastForeignPromptInputAt: 900 } });
    recordPromptInput(info, 1_100, OWNER);
    expect(wake.recheck(info)).toEqual({ kind: "ready" });

    recordPromptInput(info, 1_200);
    expect(wake.recheck(info)).toEqual({ kind: "unavailable", reason: "typed" });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "typed" });
  });

  it("drops another assistant's keys as someone else's", () => {
    queue.hold(request());
    const info = atPrompt();
    recordPromptInput(info, 1_100, OTHER);

    expect(lastWake().recheck(info)).toEqual({ kind: "unavailable", reason: "typed" });
  });

  it.each([
    [
      "a new launch generation",
      () => {
        generation = 5;
      },
      atPrompt(),
      "restarted",
    ],
    ["a new agent incarnation", () => {}, atPrompt({ agentIncarnation: 3 }), "restarted"],
    ["a changed agent session", () => {}, atPrompt({ agentSessionId: "sess-2" }), "restarted"],
    ["another worktree", () => {}, atPrompt({ worktreeId: "wt-2" }), "restarted"],
    ["an exit", () => {}, atPrompt({ isExited: true }), "target-gone"],
    ["the trash", () => {}, atPrompt({ isTrashed: true }), "target-gone"],
    [
      "another project",
      () => {
        projectOf = "proj-2";
      },
      atPrompt(),
      "target-gone",
    ],
  ] as const)("drops on %s", (_label, change, info, reason) => {
    queue.hold(request());
    change();

    expect(lastWake().recheck(info)).toEqual({ kind: "unavailable", reason });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason });
  });

  it("drops once its time runs out, when rechecked first", () => {
    queue.hold(request({ ttlSeconds: 60 }));
    now = 61_000;

    expect(lastWake().recheck(atPrompt())).toEqual({ kind: "unavailable", reason: "expired" });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "expired" });
  });

  it("drops once its time runs out, when read first", () => {
    queue.hold(request({ ttlSeconds: 60 }));
    now = 61_000;

    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "expired" });
    expect(lastWake().beforeType()).toBe(false);
  });

  it("asks its deferred authority right before the line, dropping it unwritten when refused", () => {
    let refusal: { code: string; message: string } | null = null;
    queue.hold(request({ authorize: () => refusal }));
    refusal = { code: "DRIVEN_ELSEWHERE", message: "driven elsewhere" };

    expect(lastWake().beforeType()).toBe(false);
    expect(queue.status(OWNER, "tok-1")).toMatchObject({
      status: "dropped",
      reason: "not-allowed",
    });
  });

  it("reports delivered with the host's write and completes the notice with the line's token", () => {
    const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
    queue.hold(request({ takeNotice: () => notice }));
    const wake = lastWake();

    expect(wake.beforeType()).toBe(true);
    now = 9_000;
    wake.report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-1" });

    expect(queue.status(OWNER, "tok-1")).toMatchObject({
      status: "delivered",
      submissionToken: "line-1",
      endedAt: 9_000,
    });
    expect(notice.complete).toHaveBeenCalledWith({ submissionToken: "line-1" });
    expect(notice.cancel).not.toHaveBeenCalled();
  });

  it("reports a line the host never confirmed as unconfirmed, and its notice goes", () => {
    const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
    queue.hold(request({ takeNotice: () => notice }));
    lastWake().beforeType();
    lastWake().report({ kind: "ambiguous", reason: "unconfirmed" });

    expect(queue.status(OWNER, "tok-1")?.status).toBe("unconfirmed");
    expect(notice.cancel).toHaveBeenCalledOnce();
    expect(notice.complete).not.toHaveBeenCalled();
  });

  it("reads an engine expiry or stop as dropped", () => {
    queue.hold(request({ ttlSeconds: 3_600 }));
    now += 3_600_000;
    lastWake().report({ kind: "unavailable", reason: "expired" });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "expired" });

    queue.hold(request());
    lastWake().report({ kind: "unavailable", reason: "stopped" });
    expect(queue.status(OWNER, "tok-2")).toMatchObject({ status: "dropped", reason: "stopped" });
  });

  it("keeps one held prompt per sender and worker: a newer one supersedes the older", () => {
    const first: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
    queue.hold(request({ takeNotice: () => first }));
    const firstWake = lastWake();

    const second = queue.hold(request({ text: "second" }));

    expect(second.supersededTokens).toEqual(["tok-1"]);
    expect(queue.status(OWNER, "tok-1")).toMatchObject({
      status: "superseded",
      supersededBy: "tok-2",
    });
    expect(first.cancel).toHaveBeenCalledOnce();
    // Its wake leaves the line at its next check, untyped.
    expect(firstWake.recheck(atPrompt())).toMatchObject({ kind: "unavailable" });
    expect(firstWake.beforeType()).toBe(false);
    expect(queue.status(OWNER, "tok-2")?.status).toBe("queued");
  });

  it("leaves another sender's held prompt to the same worker alone", () => {
    queue.hold(request());
    const other = queue.hold(request({ principal: OTHER }));

    expect(other.supersededTokens).toBeUndefined();
    expect(queue.status(OWNER, "tok-1")?.status).toBe("queued");
    expect(queue.status(OTHER, "tok-2")?.status).toBe("queued");
  });

  it("still types another sender's held prompt after one lands, but not after a person's (#18554)", () => {
    queue.hold(request());
    const first = lastWake();
    queue.hold(request({ principal: OTHER }));
    const second = lastWake();

    const info = atPrompt();
    expect(first.beforeType()).toBe(true);
    first.report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-1" });
    recordPromptInput(info, 1_100, OWNER, true);
    expect(second.recheck(info)).toEqual({ kind: "ready" });

    expect(second.beforeType()).toBe(true);
    second.report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-2" });
    expect(queue.status(OWNER, "tok-1")).toMatchObject({ submissionToken: "line-1" });
    expect(queue.status(OTHER, "tok-2")).toMatchObject({ submissionToken: "line-2" });

    // A person's prompt between the two, even one that hides behind the next held line.
    queue.hold(request({ principal: OTHER }));
    const third = lastWake();
    recordPromptInput(info, 1_200);
    recordPromptInput(info, 1_300, OWNER, true);
    expect(third.recheck(info)).toEqual({ kind: "unavailable", reason: "typed" });
    expect(queue.status(OTHER, "tok-3")).toMatchObject({ status: "dropped", reason: "typed" });
  });

  describe("an append (#18554)", () => {
    const deliver = (wake: LaneWake, submissionToken = "line-1") => {
      expect(wake.beforeType()).toBe(true);
      const steer = wake.steer;
      wake.report({ kind: "delivered" }, { phase: "pty_written", submissionToken });
      return { steer };
    };

    it("types both in order as one prompt, and tells each token", () => {
      queue.hold(request({ text: "[a] first", promptAsWritten: "first", ttlSeconds: 60 }));
      now = 2_000;
      const second = queue.hold(
        request({ text: "[a] second", promptAsWritten: "second", append: true })
      );

      expect(second).toMatchObject({ queuedSendToken: "tok-2", appendedToTokens: ["tok-1"] });
      expect(second.supersededTokens).toBeUndefined();
      expect(queue.status(OWNER, "tok-1")?.status).toBe("queued");
      // One wake types them, so neither lands twice and they keep the first one's place in
      // line; it lasts as long as any prompt may, each ending at its own time before that.
      expect(wakes).toHaveLength(1);
      expect(lastWake().maxPendingMs).toBeGreaterThanOrEqual(second.expiresAt - 2_000);
      expect(lastWake().recheck(atPrompt())).toEqual({ kind: "ready" });
      expect(deliver(lastWake()).steer).toEqual({
        text: "[a] first\n\n[a] second",
        promptAsWritten: "first\n\nsecond",
        principal: OWNER,
      });
      for (const token of ["tok-1", "tok-2"]) {
        expect(queue.status(OWNER, token)).toMatchObject({
          status: "delivered",
          submissionToken: "line-1",
        });
      }
    });

    it("gets a new wake for what still has time when the line's own time ends", () => {
      queue.hold(request({ text: "first" }));
      const old = lastWake();
      now += 600_000;
      queue.hold(request({ text: "second", ttlSeconds: 3_600, append: true }));
      expect(wakes).toHaveLength(1);

      now += 3_000_000;
      old.report({ kind: "unavailable", reason: "expired" });
      expect(queue.status(OWNER, "tok-1")).toMatchObject({ reason: "expired" });
      expect(queue.status(OWNER, "tok-2")?.status).toBe("queued");
      expect(wakes).toHaveLength(2);
      expect(old.recheck(atPrompt()).kind).toBe("unavailable");
      expect(old.beforeType()).toBe(false);
      old.report({ kind: "unavailable", reason: "superseded" });
      expect(lastWake().recheck(atPrompt())).toEqual({ kind: "ready" });
      expect(deliver(lastWake()).steer?.text).toBe("second");
    });

    it("drops what still has time when the line won't take a new wake", () => {
      queue.hold(request());
      now += 600_000;
      queue.hold(request({ ttlSeconds: 3_600, append: true }));
      now += 3_000_000;
      enqueue = () => {
        throw new Error("no line");
      };
      lastWake().report({ kind: "unavailable", reason: "expired" });
      expect(queue.status(OWNER, "tok-2")).toMatchObject({ status: "dropped", reason: "stopped" });
      expect(queue.holds(WORKER)).toBe(false);
    });

    it("types one prompt whatever line breaks a part ends in", () => {
      queue.hold(request({ text: "first\n\n" }));
      queue.hold(request({ text: "second\r\n\n", append: true }));
      expect(deliver(lastWake()).steer?.text).toBe("first\n\nsecond");
    });

    it.each<[string, Partial<HoldSteerRequest>]>([
      ["incarnation", { run: { agentIncarnation: 3, agentSessionId: "sess-1" } }],
      ["session", { run: { agentIncarnation: 2, agentSessionId: "sess-2" } }],
      ["worktree", { run: { agentIncarnation: 2, agentSessionId: "sess-1", worktreeId: "wt-2" } }],
      ["agent", { run: { agentIncarnation: 2, agentSessionId: "sess-1", agentId: "codex" } }],
      ["generation", { generation: 5 }],
    ])("joins and counts nothing held for another %s", (_what, moved) => {
      const run = { agentIncarnation: 2, agentSessionId: "sess-1", agentId: "claude" };
      for (let n = 0; n < QUEUED_SEND_APPEND_MAX_PARTS; n += 1) {
        queue.hold(request({ run, append: true }));
      }
      generation = moved.generation ?? 4;
      const held = queue.hold(request({ ...moved, append: true }));
      expect(held.appendedToTokens).toBeUndefined();
      expect(queue.status(OWNER, "tok-1")).toMatchObject({ reason: "restarted" });
      expect(queue.status(OWNER, "tok-9")?.status).toBe("queued");
    });

    it("keeps nothing of a prompt that ended, however many come and go", () => {
      queue.hold(request({ text: "first" }));
      for (let n = 0; n < 3 * QUEUED_SEND_APPEND_MAX_PARTS; n += 1) {
        const { queuedSendToken } = queue.hold(request({ text: "gone", append: true }));
        queue.cancel(OWNER, WORKER, queuedSendToken);
      }
      const last = queue.hold(request({ text: "last", append: true }));
      expect(last.appendedToTokens).toEqual(["tok-1"]);
      expect(deliver(lastWake()).steer?.text).toBe("first\n\nlast");
    });

    it("tells every notice of the line, and that it asks for a handback", () => {
      const notices = [0, 1].map((): PendingNotify => ({ complete: vi.fn(), cancel: vi.fn() }));
      queue.hold(
        request({
          text: appendHandbackInstruction("first", "aaaaaa", "run"),
          handbackCode: "aaaaaa",
          takeNotice: () => notices[0]!,
        })
      );
      queue.hold(request({ text: "second", append: true, takeNotice: () => notices[1]! }));
      deliver(lastWake());
      for (const notice of notices) {
        expect(notice.complete).toHaveBeenCalledExactlyOnceWith({
          submissionToken: "line-1",
          handback: true,
        });
      }
    });

    it("holds it alone when its sender holds nothing there", () => {
      queue.hold(request({ principal: OTHER }));
      const held = queue.hold(request({ text: "alone", append: true }));

      expect(held.appendedToTokens).toBeUndefined();
      expect(deliver(lastWake()).steer?.text).toBe("alone");
      expect(queue.status(OTHER, "tok-1")?.status).toBe("queued");
    });

    it("asks for one handback, last, when any of them did", () => {
      const withCode = (text: string, code: string) => ({
        text: appendHandbackInstruction(text, code, "run"),
        handbackCode: code,
        promptAsWritten: text,
      });
      queue.hold(request(withCode("first", "aaaaaa")));
      queue.hold(request({ ...withCode("second", "bbbbbb"), append: true }));
      queue.hold(request({ text: "third", promptAsWritten: "third", append: true }));

      expect(deliver(lastWake()).steer).toEqual({
        text: appendHandbackInstruction("first\n\nsecond\n\nthird", "bbbbbb", "run"),
        promptAsWritten: "first\n\nsecond\n\nthird",
        handbackCode: "bbbbbb",
        principal: OWNER,
      });
    });

    it("withdraws, expires and refuses each on its own, typing the rest", () => {
      const refusal = { code: "NOPE", message: "no" };
      queue.hold(request({ text: "expires", ttlSeconds: 60 }));
      queue.hold(request({ text: "cancelled", append: true }));
      queue.hold(request({ text: "refused", append: true, authorize: () => refusal }));
      queue.hold(request({ text: "goes", append: true }));

      expect(queue.cancel(OWNER, WORKER, "tok-2")?.cancelled).toBe(true);
      now += 61_000;
      expect(lastWake().recheck(atPrompt())).toEqual({ kind: "ready" });
      expect(deliver(lastWake()).steer?.text).toBe("goes");
      expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "expired" });
      expect(queue.status(OWNER, "tok-3")).toMatchObject({
        status: "dropped",
        reason: "not-allowed",
      });
      expect(queue.status(OWNER, "tok-4")?.status).toBe("delivered");
    });

    it("is replaced whole by a later send that doesn't append", () => {
      queue.hold(request());
      queue.hold(request({ append: true }));
      const third = queue.hold(request({ text: "third" }));

      expect(third.supersededTokens).toEqual(["tok-1", "tok-2"]);
      expect(queue.status(OWNER, "tok-1")).toMatchObject({
        status: "superseded",
        supersededBy: "tok-3",
      });
      expect(queue.status(OWNER, "tok-2")).toMatchObject({
        status: "superseded",
        supersededBy: "tok-3",
      });
      expect(deliver(lastWake()).steer?.text).toBe("third");
    });

    it("starts a new one behind a prompt already going to the terminal", () => {
      queue.hold(request());
      const first = lastWake();
      expect(first.beforeType()).toBe(true);
      expect(queue.holds(WORKER)).toBe(false);

      const second = queue.hold(request({ text: "second", append: true }));
      expect(second.appendedToTokens).toBeUndefined();
      first.report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-1" });

      expect(queue.status(OWNER, "tok-1")?.status).toBe("delivered");
      expect(queue.holds(WORKER)).toBe(true);
      expect(queue.holds("another-terminal")).toBe(false);
      expect(deliver(lastWake(), "line-2").steer?.text).toBe("second");
    });

    it("never joins one that input since has already overtaken", () => {
      queue.hold(request());
      const run: HeldRunIdentity = { agentIncarnation: 2, agentSessionId: "sess-1" };
      stampPromptInput(run, 1_500);
      const second = queue.hold(request({ run, text: "second", append: true }));

      expect(second.appendedToTokens).toBeUndefined();
      expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "typed" });
      expect(deliver(lastWake()).steer?.text).toBe("second");
    });

    it("leaves what is held as it was when the count or the size refuses it", () => {
      const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
      queue.hold(request({ text: "first", takeNotice: () => notice }));
      const wake = lastWake();
      now += 600_000;
      const take = vi.fn();

      // Bytes, not characters: half as many of these pass the cap.
      const big = "é".repeat(QUEUED_SEND_APPEND_MAX_BYTES / 2);
      expect(() => queue.hold(request({ text: big, append: true, takeNotice: take }))).toThrow(
        /64 KB.*tok-1/
      );
      expect(queue.status(OWNER, "tok-2")).toBeNull();
      expect(take).not.toHaveBeenCalled();
      expect(notice.cancel).not.toHaveBeenCalled();
      // The wake it had still types it.
      expect(wake.recheck(atPrompt())).toEqual({ kind: "ready" });

      for (let n = 1; n < QUEUED_SEND_APPEND_MAX_PARTS; n += 1) {
        queue.hold(request({ text: "more", append: true }));
      }
      expect(() => queue.hold(request({ append: true }))).toThrow(/most one prompt joins/);
      expect(deliver(lastWake()).steer?.text).toMatch(/^first(\n\nmore){7}$/);
      expect(notice.complete).toHaveBeenCalledWith({ submissionToken: "line-1" });
    });

    it("tells the pane once when the line lands: by its notices, else by one follow-up", () => {
      const written = vi.fn();
      queue.hold(request({ onWritten: written }));
      queue.hold(request({ onWritten: written, append: true }));
      deliver(lastWake());
      expect(written).toHaveBeenCalledOnce();

      const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
      queue.hold(request({ onWritten: written, takeNotice: () => notice }));
      queue.hold(request({ onWritten: written, append: true }));
      deliver(lastWake(), "line-2");
      expect(notice.complete).toHaveBeenCalledWith({ submissionToken: "line-2" });
      expect(written).toHaveBeenCalledOnce();
    });

    it("leaves them all unconfirmed when the host never said, and drops them all with the session", () => {
      queue.hold(request());
      queue.hold(request({ append: true }));
      lastWake().beforeType();
      lastWake().report({ kind: "ambiguous", reason: "unconfirmed" });
      expect(queue.status(OWNER, "tok-1")?.status).toBe("unconfirmed");
      expect(queue.status(OWNER, "tok-2")?.status).toBe("unconfirmed");

      const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
      queue.hold(request());
      queue.hold(request({ append: true, takeNotice: () => notice }));
      queue.revokePrincipal(OWNER);
      expect(notice.cancel).toHaveBeenCalledOnce();
      expect(queue.status(OWNER, "tok-3")).toMatchObject({
        status: "dropped",
        reason: "session-gone",
      });
      expect(queue.status(OWNER, "tok-4")).toMatchObject({
        status: "dropped",
        reason: "session-gone",
      });
      expect(lastWake().beforeType()).toBe(false);
    });
  });

  it("refuses when the worker's line can't take it, leaving the older held prompt in place", () => {
    queue.hold(request());
    enqueue = (_pane, _projectId, wake) => wake.report({ kind: "unavailable", reason: "capacity" });

    expect(() => queue.hold(request())).toThrow(HoldRefusedError);
    expect(queue.status(OWNER, "tok-1")?.status).toBe("queued");
    expect(queue.status(OWNER, "tok-2")).toBeNull();
  });

  it("refuses one the engine drops at once, never handing back a token", () => {
    generation = 9;
    enqueue = (pane, projectId, wake) => {
      wakes.push({ pane, projectId, wake });
      wake.recheck();
    };
    const take = vi.fn();

    expect(() => queue.hold(request({ takeNotice: take }))).toThrow(/restarted/);
    expect(take).not.toHaveBeenCalled();
    expect(lastWake().beforeType()).toBe(false);
  });

  it("cancels only for its own sender, and only while it hasn't reached the line", () => {
    const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
    queue.hold(request({ takeNotice: () => notice }));

    expect(queue.cancel(OTHER, WORKER, "tok-1")).toBeNull();
    expect(queue.cancel(OWNER, "term-other", "tok-1")).toBeNull();
    expect(queue.status(OTHER, "tok-1")).toBeNull();
    expect(queue.cancel(OWNER, WORKER, "tok-1")).toMatchObject({
      cancelled: true,
      record: { status: "cancelled" },
    });
    expect(notice.cancel).toHaveBeenCalledOnce();
    expect(lastWake().beforeType()).toBe(false);

    queue.hold(request());
    lastWake().beforeType();
    expect(queue.cancel(OWNER, WORKER, "tok-2")).toMatchObject({
      cancelled: false,
      record: { status: "queued" },
    });
  });

  it("refuses anything new from a session whose end was fenced, and only that session", () => {
    queue.revokePrincipal(OWNER, { fence: true });

    expect(() => queue.hold(request())).toThrow(/session that sent it has ended/);
    expect(wakes).toEqual([]);
    expect(queue.hold(request({ principal: OTHER })).queuedSendToken).toBe("tok-1");
  });

  it("tells the caller its line was written when no notice follows it, and only then", () => {
    const onWritten = vi.fn();
    queue.hold(request({ onWritten }));
    lastWake().beforeType();
    expect(onWritten).not.toHaveBeenCalled();

    lastWake().report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-1" });
    expect(onWritten).toHaveBeenCalledOnce();

    const notice: PendingNotify = { complete: vi.fn(), cancel: vi.fn() };
    const quiet = vi.fn();
    queue.hold(request({ onWritten: quiet, takeNotice: () => notice }));
    lastWake().beforeType();
    lastWake().report({ kind: "delivered" }, { phase: "pty_written", submissionToken: "line-2" });
    expect(quiet).not.toHaveBeenCalled();
    expect(notice.complete).toHaveBeenCalledWith({ submissionToken: "line-2" });

    const dropped = vi.fn();
    queue.hold(request({ onWritten: dropped }));
    queue.cancel(OWNER, WORKER, "tok-3");
    expect(dropped).not.toHaveBeenCalled();
  });

  it("drops what an ended session held, and nothing another session holds", () => {
    queue.hold(request());
    queue.hold(request({ principal: OTHER }));

    queue.revokePrincipal(OWNER);

    expect(queue.status(OWNER, "tok-1")).toMatchObject({
      status: "dropped",
      reason: "session-gone",
    });
    expect(queue.status(OTHER, "tok-2")?.status).toBe("queued");
    expect(wakes[0]!.wake.beforeType()).toBe(false);
  });

  it("refuses to hold anything once disposed, and drops what it held", () => {
    queue.hold(request());
    queue.dispose();

    expect(queue.status(OWNER, "tok-1")).toMatchObject({ status: "dropped", reason: "stopped" });
    expect(() => queue.hold(request())).toThrow(HoldRefusedError);
  });

  it("clamps the time a caller asks for to the bounds", () => {
    expect(queue.hold(request({ ttlSeconds: 5 })).expiresAt).toBe(61_000);
    expect(queue.hold(request({ ttlSeconds: 99_999, principal: OTHER })).expiresAt).toBe(3_601_000);
  });
});
