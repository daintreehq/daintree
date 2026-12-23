import { describe, expect, it, vi } from "vitest";
import { createTerminalIOHandlers } from "../terminalIO.js";
import type { HostContext } from "../types.js";

describe("submit (#15521)", () => {
  function setup() {
    const ptyManager = { submit: vi.fn() };
    const handler = createTerminalIOHandlers({
      ptyManager,
      sendEvent: vi.fn(),
    } as unknown as HostContext).submit!;
    return { ptyManager, handler };
  }

  it("hands the first-prompt candidate to the terminal with the submission", () => {
    const { ptyManager, handler } = setup();

    handler({
      type: "submit",
      id: "t1",
      text: "Fix the login bug",
      firstPrompt: { text: "Fix the login bug", truncated: true },
    });

    expect(ptyManager.submit).toHaveBeenCalledWith(
      "t1",
      "Fix the login bug",
      undefined,
      undefined,
      undefined,
      undefined,
      { text: "Fix the login bug", truncated: true },
      undefined,
      undefined,
      undefined,
      undefined
    );
  });

  it("passes a notice line's guard on with a probe of the pty's paused reads (#18300)", () => {
    const ptyManager = { submit: vi.fn() };
    const coordinator = { isReadPaused: true, readsResumedAt: null as number | null };
    const handler = createTerminalIOHandlers({
      ptyManager,
      sendEvent: vi.fn(),
      getPauseCoordinator: (id: string) => (id === "t1" ? coordinator : undefined),
    } as unknown as HostContext).submit!;

    handler({ type: "submit", id: "t1", text: "go", guard: "settled-prompt-notice" });
    handler({ type: "submit", id: "t1", text: "go", guard: "settled-prompt" });

    const [notice, plain] = ptyManager.submit.mock.calls;
    expect(notice![4]).toBe("settled-prompt-notice");
    expect(plain![9]).toBeUndefined();
    const readsPaused = notice![9] as () => boolean;
    expect(readsPaused()).toBe(true);
    coordinator.isReadPaused = false;
    coordinator.readsResumedAt = Date.now();
    // Resumed too recently for the mirror to have caught up.
    expect(readsPaused()).toBe(true);
    coordinator.readsResumedAt = Date.now() - 60_000;
    expect(readsPaused()).toBe(false);
  });

  it("passes the choice-dialog guard on, and drops one it doesn't know (#16209)", () => {
    const { ptyManager, handler } = setup();

    handler({ type: "submit", id: "t1", text: "go", guard: "no-choice-dialog" });
    handler({ type: "submit", id: "t1", text: "go", guard: "no-dialog" as never });

    expect(ptyManager.submit.mock.calls.map((call) => call[4])).toEqual([
      "no-choice-dialog",
      undefined,
    ]);
  });

  it("passes on who sent a line, and nobody for a sender it can't read (#18528)", () => {
    const { ptyManager, handler } = setup();
    const writer = { source: "plugin", principal: "acme" } as const;

    handler({ type: "submit", id: "t1", text: "go", writer });
    handler({ type: "submit", id: "t1", text: "go", writer: { source: "human" } as never });

    expect(ptyManager.submit.mock.calls.map((call) => call[10])).toEqual([writer, undefined]);
  });

  it("passes on whose prompt a line carries, only as a string (#16187)", () => {
    const { ptyManager, handler } = setup();

    handler({ type: "submit", id: "t1", text: "go", promptOwner: "principal-a" });
    handler({ type: "submit", id: "t1", text: "go" });
    handler({ type: "submit", id: "t1", text: "go", promptOwner: 7 as never });

    expect(ptyManager.submit.mock.calls.map((call) => call[8])).toEqual([
      "principal-a",
      undefined,
      undefined,
    ]);
  });

  it("passes the run instruction on only with a code (#16171)", () => {
    const { ptyManager, handler } = setup();

    handler({
      type: "submit",
      id: "t1",
      text: "go",
      handbackCode: "k7f3qa",
      handbackInstruction: "run",
    });
    handler({ type: "submit", id: "t1", text: "go", handbackInstruction: "run" });
    handler({
      type: "submit",
      id: "t1",
      text: "go",
      handbackCode: "k7f3qa",
      handbackInstruction: "other" as never,
    });

    expect(ptyManager.submit.mock.calls.map((call) => call[7])).toEqual([
      "run",
      undefined,
      undefined,
    ]);
  });

  it("drops a candidate that isn't one", () => {
    const { ptyManager, handler } = setup();

    handler({ type: "submit", id: "t1", text: "go" });
    handler({
      type: "submit",
      id: "t1",
      text: "go",
      firstPrompt: { text: 42, truncated: "yes" } as never,
    });

    for (const call of ptyManager.submit.mock.calls) expect(call[6]).toBeUndefined();
  });
});

describe("submit guards (#16015)", () => {
  function setup() {
    const ptyManager = { submit: vi.fn() };
    const handler = createTerminalIOHandlers({
      ptyManager,
      sendEvent: vi.fn(),
    } as unknown as HostContext).submit!;
    return { ptyManager, handler };
  }

  it("passes an exact guard on with only its run fields, and makes a malformed one refuse", () => {
    const { ptyManager, handler } = setup();
    const send = (guard: unknown) =>
      handler({ type: "submit", id: "t1", text: "answer", guard: guard as never });

    send({ kind: "settled-prompt-exact", agentIncarnation: 2, agentSessionId: "s-1", extra: 1 });
    send({ kind: "settled-prompt-exact" });
    send({ kind: "settled-prompt-exact", agentIncarnation: "2" });
    send({ kind: "settled-prompt-exact", agentIncarnation: 1, agentSessionId: 7 });
    send({ kind: "anything-goes" });
    send("settled-prompt-strict");
    // A Decisions answer's allowances (#16282) cross only as `true`.
    send({ kind: "settled-prompt-exact", acceptWorking: true, acceptQuestion: true });
    send({ kind: "settled-prompt-exact", acceptWorking: "yes" });
    send({ kind: "settled-prompt-exact", acceptQuestion: false });
    // An update's observation pin (#17908) crosses only as a finite number.
    send({ kind: "settled-prompt-exact", agentIncarnation: 2, updateObservedAt: 900 });
    send({ kind: "settled-prompt-exact", updateObservedAt: 1_763_500_000_123 });
    send({ kind: "settled-prompt-exact", updateObservedAt: "900" });
    send({ kind: "settled-prompt-exact", updateObservedAt: Number.NaN });
    send({ kind: "settled-prompt-exact", updateObservedAt: Number.POSITIVE_INFINITY });
    send({ kind: "settled-prompt-exact", updateObservedAt: Number.NEGATIVE_INFINITY });
    // The agent kind main read (#18116) crosses only as a non-empty string.
    send({ kind: "settled-prompt-exact", agentIncarnation: 2, agentId: "claude" });
    send({ kind: "settled-prompt-exact", agentId: "acme-agent" });
    send({ kind: "settled-prompt-exact", agentId: "" });
    send({ kind: "settled-prompt-exact", agentId: 7 });
    send({ kind: "settled-prompt-exact", agentId: null });
    // That the line was held (#18554) crosses only as `true`.
    send({ kind: "settled-prompt-exact", heldPrompt: true });
    send({ kind: "settled-prompt-exact", heldPrompt: 1 });

    const refusing = { kind: "settled-prompt-exact", agentIncarnation: -1 };
    expect(ptyManager.submit.mock.calls.map((call) => call[4])).toEqual([
      { kind: "settled-prompt-exact", agentIncarnation: 2, agentSessionId: "s-1" },
      { kind: "settled-prompt-exact" },
      refusing,
      refusing,
      refusing,
      "settled-prompt-strict",
      { kind: "settled-prompt-exact", acceptWorking: true, acceptQuestion: true },
      refusing,
      refusing,
      { kind: "settled-prompt-exact", agentIncarnation: 2, updateObservedAt: 900 },
      { kind: "settled-prompt-exact", updateObservedAt: 1_763_500_000_123 },
      refusing,
      refusing,
      refusing,
      refusing,
      { kind: "settled-prompt-exact", agentIncarnation: 2, agentId: "claude" },
      { kind: "settled-prompt-exact", agentId: "acme-agent" },
      refusing,
      refusing,
      refusing,
      { kind: "settled-prompt-exact", heldPrompt: true },
      refusing,
    ]);
  });
});
