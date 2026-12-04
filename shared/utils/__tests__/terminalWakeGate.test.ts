import { describe, expect, it, vi } from "vitest";

vi.mock("../../config/agentRegistry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/agentRegistry.js")>();
  return {
    ...actual,
    getEffectiveAgentConfig: (id: string) =>
      id === "lineless"
        ? { capabilities: { noInputLineWhileWorking: true } }
        : actual.getEffectiveAgentConfig(id),
  };
});

import {
  ASSISTANT_SEND_GATE,
  EXACT_PROMPT_GATE,
  choiceDialogRefusalMessage,
  composerSendHoldCause,
  decisionGateOptionsFor,
  evaluateWakeGate,
  isAtChoiceDialog,
  isAtTrustPrompt,
  wakeGateOptionsFor,
  type WakeGateSnapshot,
} from "../terminalWakeGate.js";

const AT_PROMPT: WakeGateSnapshot = {
  agentState: "waiting",
  waitingReason: "prompt",
  lastStateChange: 1_000,
  detectedAgentId: "claude",
  hasPty: true,
};

describe("evaluateWakeGate (#12491)", () => {
  it("admits an agent waiting at a prompt with nothing typed since", () => {
    expect(evaluateWakeGate(AT_PROMPT)).toEqual({ kind: "ready" });
    expect(evaluateWakeGate({ ...AT_PROMPT, lastTypedInputAt: 999 })).toEqual({ kind: "ready" });
  });

  it("holds while the agent works", () => {
    expect(evaluateWakeGate({ ...AT_PROMPT, agentState: "working" })).toEqual({
      kind: "hold",
      reason: "working",
    });
  });

  it("holds while the composer may hold typing, however long ago it was", () => {
    expect(evaluateWakeGate({ ...AT_PROMPT, lastTypedInputAt: 1_000 })).toEqual({
      kind: "hold",
      reason: "typing",
    });
  });

  it.each(["approval", "question", "error"] as const)("blocks at %s", (reason) => {
    expect(evaluateWakeGate({ ...AT_PROMPT, waitingReason: reason })).toEqual({
      kind: "blocked",
      reason,
    });
  });

  it.each<[string, Partial<WakeGateSnapshot>]>([
    ["idle, which may be a bare shell", { agentState: "idle" }],
    ["completed", { agentState: "completed" }],
    ["exited", { agentState: "exited" }],
    ["waiting with no classified reason", { waitingReason: undefined }],
    ["waiting with no settle time", { lastStateChange: undefined }],
    ["with no state reading at all", { agentState: undefined }],
  ])("fails closed when the agent is %s", (_label, patch) => {
    expect(evaluateWakeGate({ ...AT_PROMPT, ...patch })).toEqual({
      kind: "blocked",
      reason: "not-at-prompt",
    });
  });

  it.each<[string, Partial<WakeGateSnapshot>]>([
    ["no agent detected", { detectedAgentId: undefined }],
    ["an exited process", { isExited: true }],
    ["no pty", { hasPty: false }],
    ["a pane closed to the trash", { isTrashed: true }],
    ["a pane whose agent is being quit", { isClosing: true }],
  ])("blocks with %s", (_label, patch) => {
    expect(evaluateWakeGate({ ...AT_PROMPT, ...patch })).toEqual({
      kind: "blocked",
      reason: "no-agent",
    });
  });

  describe("acceptQuestion (#14475)", () => {
    const AT_QUESTION: WakeGateSnapshot = { ...AT_PROMPT, waitingReason: "question" };

    it("admits a question asked in prose as the agent's prompt", () => {
      expect(evaluateWakeGate(AT_QUESTION, { acceptQuestion: true })).toEqual({ kind: "ready" });
      expect(evaluateWakeGate(AT_QUESTION, ASSISTANT_SEND_GATE)).toEqual({ kind: "ready" });
    });

    it("still holds a draft typed since the question settled", () => {
      expect(
        evaluateWakeGate({ ...AT_QUESTION, lastTypedInputAt: 1_000 }, ASSISTANT_SEND_GATE)
      ).toEqual({ kind: "hold", reason: "typing" });
    });

    it("still fails closed on a question with no settle time", () => {
      expect(
        evaluateWakeGate({ ...AT_QUESTION, lastStateChange: undefined }, ASSISTANT_SEND_GATE)
      ).toEqual({ kind: "blocked", reason: "not-at-prompt" });
    });

    it.each(["approval", "error"] as const)("still blocks at %s", (reason) => {
      expect(
        evaluateWakeGate({ ...AT_PROMPT, waitingReason: reason }, ASSISTANT_SEND_GATE)
      ).toEqual({ kind: "blocked", reason });
    });

    it("never takes a turn in progress", () => {
      expect(
        evaluateWakeGate({ ...AT_QUESTION, agentState: "working" }, ASSISTANT_SEND_GATE)
      ).toEqual({ kind: "hold", reason: "working" });
    });
  });
});

describe("decisionGateOptionsFor (#16282)", () => {
  const WORKING: WakeGateSnapshot = { ...AT_PROMPT, agentState: "working" };

  it("takes a CLI that queues input mid-turn, and any agent at a prose question", () => {
    expect(evaluateWakeGate(WORKING, decisionGateOptionsFor("claude"))).toEqual({ kind: "ready" });
    for (const agentId of ["claude", "gemini"]) {
      expect(
        evaluateWakeGate(
          { ...AT_PROMPT, detectedAgentId: agentId, waitingReason: "question" },
          decisionGateOptionsFor(agentId)
        )
      ).toEqual({ kind: "ready" });
    }
  });

  it("takes an Antigravity notice or answer mid-turn, which agy queues (#18333)", () => {
    const working = { ...WORKING, detectedAgentId: "antigravity" };
    expect(evaluateWakeGate(working, wakeGateOptionsFor("antigravity"))).toEqual({ kind: "ready" });
    expect(evaluateWakeGate(working, decisionGateOptionsFor("antigravity"))).toEqual({
      kind: "ready",
    });
    expect(
      evaluateWakeGate({ ...working, promptUnseen: true }, decisionGateOptionsFor("antigravity"))
    ).toEqual({ kind: "hold", reason: "working" });
    expect(
      evaluateWakeGate(
        { ...working, lastTypedInputAt: 1_001 },
        decisionGateOptionsFor("antigravity")
      )
    ).toEqual({ kind: "hold", reason: "typing" });
    expect(evaluateWakeGate(working, ASSISTANT_SEND_GATE)).toEqual({
      kind: "hold",
      reason: "working",
    });
  });

  it("holds a CLI that can't queue input until its prompt", () => {
    expect(
      evaluateWakeGate({ ...WORKING, detectedAgentId: "gemini" }, decisionGateOptionsFor("gemini"))
    ).toEqual({ kind: "hold", reason: "working" });
  });

  it("holds on a draft in the hybrid input or the CLI's line, at the prompt and mid-turn", () => {
    const options = decisionGateOptionsFor("claude");
    for (const snapshot of [AT_PROMPT, WORKING]) {
      expect(evaluateWakeGate({ ...snapshot, hasComposerDraft: true }, options)).toEqual({
        kind: "hold",
        reason: "typing",
      });
      expect(evaluateWakeGate({ ...snapshot, lastTypedInputAt: 1_001 }, options)).toEqual({
        kind: "hold",
        reason: "typing",
      });
    }
  });

  it("still blocks at a selector or an error, whatever the composer holds", () => {
    const options = decisionGateOptionsFor("claude");
    for (const reason of ["approval", "error"] as const) {
      expect(
        evaluateWakeGate({ ...AT_PROMPT, waitingReason: reason, hasComposerDraft: true }, options)
      ).toEqual({ kind: "blocked", reason });
    }
  });

  it("never queues behind a run's startup, before it has been seen at its prompt (#18014)", () => {
    const starting = { ...WORKING, promptUnseen: true };
    for (const agentId of ["claude", "codex"]) {
      const options = decisionGateOptionsFor(agentId);
      expect(evaluateWakeGate({ ...starting, detectedAgentId: agentId }, options)).toEqual({
        kind: "hold",
        reason: "working",
      });
      // The same run in a turn after its prompt has been seen queues as before.
      expect(evaluateWakeGate({ ...WORKING, detectedAgentId: agentId }, options)).toEqual({
        kind: "ready",
      });
    }
    expect(
      evaluateWakeGate(starting, { ...decisionGateOptionsFor("claude"), acceptWorking: true })
    ).toEqual({ kind: "hold", reason: "working" });
  });

  it("never takes a prompt read before the run began as its prompt (#18014)", () => {
    // An agent that took over the pty keeps its predecessor's reading until it settles.
    const inherited = { ...AT_PROMPT, promptUnseen: true };
    for (const options of [
      {},
      EXACT_PROMPT_GATE,
      ASSISTANT_SEND_GATE,
      decisionGateOptionsFor("claude"),
    ]) {
      expect(evaluateWakeGate(inherited, options)).toEqual({
        kind: "blocked",
        reason: "not-at-prompt",
      });
    }
    expect(
      evaluateWakeGate(
        { ...inherited, waitingReason: "question" },
        decisionGateOptionsFor("claude")
      )
    ).toEqual({ kind: "blocked", reason: "not-at-prompt" });
  });

  it("leaves every other gate blind to the hybrid input", () => {
    const draft = { ...AT_PROMPT, hasComposerDraft: true };
    expect(evaluateWakeGate(draft)).toEqual({ kind: "ready" });
    expect(evaluateWakeGate(draft, ASSISTANT_SEND_GATE)).toEqual({ kind: "ready" });
    expect(evaluateWakeGate(draft, EXACT_PROMPT_GATE)).toEqual({ kind: "ready" });
  });
});

describe("isAtChoiceDialog (#16209)", () => {
  const AT_DIALOG: WakeGateSnapshot = { ...AT_PROMPT, waitingReason: "approval" };

  it("is true only for a live agent waiting on a choice", () => {
    expect(isAtChoiceDialog(AT_DIALOG)).toBe(true);
    expect(isAtChoiceDialog(AT_PROMPT)).toBe(false);
    expect(isAtChoiceDialog({ ...AT_PROMPT, waitingReason: "question" })).toBe(false);
    expect(isAtChoiceDialog({ ...AT_DIALOG, agentState: "working" })).toBe(false);
  });

  it("never holds a shell or a pane whose agent has gone", () => {
    expect(isAtChoiceDialog({ ...AT_DIALOG, detectedAgentId: undefined })).toBe(false);
    expect(isAtChoiceDialog({ ...AT_DIALOG, isExited: true })).toBe(false);
    expect(isAtChoiceDialog({ ...AT_DIALOG, hasPty: false })).toBe(false);
  });
});

describe("a folder-trust prompt (#18170)", () => {
  const AT_TRUST: WakeGateSnapshot = {
    ...AT_PROMPT,
    waitingReason: "approval",
    approvalKind: "trust",
  };

  it("is a choice dialog the gate refuses like any approval", () => {
    expect(isAtTrustPrompt(AT_TRUST)).toBe(true);
    expect(isAtChoiceDialog(AT_TRUST)).toBe(true);
    expect(evaluateWakeGate(AT_TRUST, ASSISTANT_SEND_GATE)).toEqual({
      kind: "blocked",
      reason: "approval",
    });
  });

  it("is only a live agent's approval wait that named it", () => {
    expect(isAtTrustPrompt({ ...AT_TRUST, approvalKind: undefined })).toBe(false);
    expect(isAtTrustPrompt({ ...AT_TRUST, waitingReason: "prompt" })).toBe(false);
    expect(isAtTrustPrompt({ ...AT_TRUST, agentState: "working" })).toBe(false);
    expect(isAtTrustPrompt({ ...AT_TRUST, isExited: true })).toBe(false);
  });

  it("refuses a send there in its own words, never as a dialog to answer with keys", () => {
    const trust = choiceDialogRefusalMessage("t-1", AT_TRUST);
    const dialog = choiceDialogRefusalMessage("t-1", { ...AT_TRUST, approvalKind: undefined });
    expect(trust).toContain("folder-trust prompt");
    expect(trust).toContain("Nothing was sent.");
    expect(trust).not.toContain("Read its screen and answer it with keys.");
    expect(dialog).toContain("Read its screen and answer it with keys.");
    expect(dialog).not.toContain("folder-trust");
  });
});

describe("composerSendHoldCause (#16872)", () => {
  const WORKING: WakeGateSnapshot = { ...AT_PROMPT, agentState: "working" };
  const AT_DIALOG: WakeGateSnapshot = { ...AT_PROMPT, waitingReason: "approval" };

  it("holds at a choice dialog, whatever the CLI", () => {
    expect(composerSendHoldCause(AT_DIALOG)).toBe("choice-dialog");
    expect(composerSendHoldCause({ ...AT_DIALOG, detectedAgentId: "antigravity" })).toBe(
      "choice-dialog"
    );
  });

  it("holds mid-turn only for a CLI known to take down its input line", () => {
    expect(composerSendHoldCause({ ...WORKING, detectedAgentId: "lineless" })).toBe(
      "no-input-line"
    );
    for (const agentId of ["claude", "codex", "antigravity", "gemini", "unknown-cli"]) {
      expect(composerSendHoldCause({ ...WORKING, detectedAgentId: agentId })).toBeNull();
    }
  });

  it("sends at once at a prompt, a prose question, an error, idle, and in a shell", () => {
    expect(composerSendHoldCause(AT_PROMPT)).toBeNull();
    expect(composerSendHoldCause({ ...AT_PROMPT, waitingReason: "question" })).toBeNull();
    expect(composerSendHoldCause({ ...AT_PROMPT, waitingReason: "error" })).toBeNull();
    expect(composerSendHoldCause({ ...AT_PROMPT, agentState: "idle" })).toBeNull();
    expect(composerSendHoldCause({ ...AT_DIALOG, detectedAgentId: undefined })).toBeNull();
  });

  it("sends at once to a pane gone or going", () => {
    for (const snapshot of [AT_DIALOG, { ...WORKING, detectedAgentId: "lineless" }]) {
      expect(composerSendHoldCause({ ...snapshot, hasPty: false })).toBeNull();
      expect(composerSendHoldCause({ ...snapshot, isExited: true })).toBeNull();
      expect(composerSendHoldCause({ ...snapshot, isTrashed: true })).toBeNull();
      expect(composerSendHoldCause({ ...snapshot, isClosing: true })).toBeNull();
    }
  });
});

describe("a menu over a running turn (#18167)", () => {
  // A Codex pane mid-turn, seen at its prompt before: a CLI that queues a line.
  const WORKING: WakeGateSnapshot = {
    ...AT_PROMPT,
    agentState: "working",
    waitingReason: undefined,
    detectedAgentId: "codex",
  };
  const UNDER_MENU: WakeGateSnapshot = { ...WORKING, workingDialogVisible: true };

  it("holds every send the turn would otherwise queue", () => {
    const queued = wakeGateOptionsFor("codex");
    expect(evaluateWakeGate(WORKING, queued)).toEqual({ kind: "ready" });
    expect(evaluateWakeGate(UNDER_MENU, queued)).toEqual({ kind: "hold", reason: "working" });
    expect(evaluateWakeGate(UNDER_MENU, decisionGateOptionsFor("codex"))).toEqual({
      kind: "hold",
      reason: "working",
    });
  });

  it("holds the person's composer send and refuses a guarded line", () => {
    expect(composerSendHoldCause(WORKING)).toBeNull();
    expect(composerSendHoldCause(UNDER_MENU)).toBe("choice-dialog");
    expect(isAtChoiceDialog(UNDER_MENU)).toBe(true);
  });

  it("counts only while the agent is working in a live pane", () => {
    expect(isAtChoiceDialog({ ...UNDER_MENU, agentState: "waiting" })).toBe(false);
    expect(isAtChoiceDialog({ ...UNDER_MENU, isExited: true })).toBe(false);
    expect(isAtChoiceDialog({ ...UNDER_MENU, hasPty: false })).toBe(false);
    expect(isAtChoiceDialog({ ...UNDER_MENU, detectedAgentId: undefined })).toBe(false);
    expect(composerSendHoldCause({ ...UNDER_MENU, isClosing: true })).toBeNull();
  });

  it("never asks for an answer the menu doesn't need", () => {
    const menu = choiceDialogRefusalMessage("codex-1", UNDER_MENU);
    const dialog = choiceDialogRefusalMessage("codex-1", {
      ...AT_PROMPT,
      waitingReason: "approval",
    });
    expect(menu).not.toBe(dialog);
    expect(menu).not.toMatch(/answer it/i);
    expect(dialog).toBe(choiceDialogRefusalMessage("codex-1"));
  });
});
