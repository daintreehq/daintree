import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { CHANNELS } from "../../../ipc/channels.js";

const { mockIpcMain, mockWebContentsRegistry, mockProjectViews, mockWindowForWebContents } =
  vi.hoisted(() => {
    class IpcMainMock {
      private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      on(event: string, listener: (...args: unknown[]) => void): this {
        const set = this.listeners.get(event) ?? new Set();
        set.add(listener);
        this.listeners.set(event, set);
        return this;
      }
      removeListener(event: string, listener: (...args: unknown[]) => void): this {
        this.listeners.get(event)?.delete(listener);
        return this;
      }
      emit(event: string, ...args: unknown[]): boolean {
        const set = this.listeners.get(event);
        if (!set) return false;
        for (const fn of set) fn(...args);
        return set.size > 0;
      }
      removeAllListeners(): this {
        this.listeners.clear();
        return this;
      }
    }
    return {
      mockIpcMain: new IpcMainMock(),
      mockWebContentsRegistry: new Map<number, unknown>(),
      // workspaceId -> the live views registered for it (#11789). Drives
      // `getWebContentsForProject`, which is the only thing the workspace route
      // consults — deliberately, since it reads the registry without attaching,
      // thawing, focusing, or switching anything.
      mockProjectViews: new Map<string, unknown[]>(),
      // webContents id -> the window that holds it (#12315). Only the reveal
      // route reads this, and it reads it twice: once to hop from a holder to
      // its window's active view, and once after the dispatch to raise the
      // window the switch actually ran in.
      mockWindowForWebContents: new Map<number, unknown>(),
    };
  });

vi.mock("electron", () => ({
  ipcMain: mockIpcMain,
  webContents: {
    fromId: (id: number) => mockWebContentsRegistry.get(id),
  },
}));

vi.mock("../../../window/windowRef.js", () => ({
  getProjectViewManager: () => null,
}));

vi.mock("../../../window/webContentsRegistry.js", () => ({
  getProjectForWebContents: () => null,
  getWebContentsForProject: (projectId: string) => mockProjectViews.get(projectId) ?? [],
  getWindowForWebContents: (wc: { id: number }) => mockWindowForWebContents.get(wc.id) ?? null,
}));

// Mocked so the routed paths' thaw is observable and so the real CDP helper
// doesn't warn its way through every test against a WebContents fake with no
// `debugger`. Every view counts as frozen unless a test says otherwise, so the
// routed paths keep taking the thaw.
vi.mock("../../../utils/webContentsLifecycle.js", () => ({
  isWebContentsFrozen: vi.fn(() => true),
  unfreezeWebContents: vi.fn().mockResolvedValue(undefined),
}));

import {
  createRendererBridge,
  DispatchNotSentError,
  SessionBindingError,
  WorkspaceBindingError,
  McpRouteBindingError,
  RemoteHostWindowOnlyError,
} from "../rendererBridge.js";
import { registerRemoteService } from "../../../remote/runtime.js";
import { isWebContentsFrozen, unfreezeWebContents } from "../../../utils/webContentsLifecycle.js";
import { WorkspaceViewLeaseRegistry } from "../workspaceViewLease.js";
import type { RoutedViewWorktreePort } from "../worktreeViewPort.js";
import type { PendingRequest, DispatchEnvelope } from "../shared.js";
import {
  buildMcpErrorPayload,
  DISPATCH_NOT_SENT_CODE,
  MCP_DISPATCH_TIMEOUT_MS,
  RETRIABLE_ERROR_CODES,
} from "../shared.js";
import {
  MCP_CONFIRM_DECISION_MS,
  MCP_CONFIRM_HOLD_GRACE_MS,
  MCP_CONFIRM_QUEUE_HOLD_MS,
  MCP_REMOTE_CONFIRM_MARGIN_MS,
  MCP_REMOTE_DISPATCH_TIMEOUT_MS,
} from "../../../../shared/config/mcpConfirmWindow.js";
import type { ActionManifestEntry } from "../../../../shared/types/actions.js";

/**
 * Drain the microtask chain a routed send awaits before it reaches
 * `webContents.send` (#11790). A routed operation thaws its target first — a
 * real await — so a test that answers as the renderer would before that
 * settles clears the pending entry, and the send then (correctly) never
 * happens. A macrotask hop drains the whole chain regardless of its length.
 */
const flushThaw = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface FakeWebContents {
  id: number;
  isDestroyed: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  triggerDestroyed: () => void;
  /** Live count of registered "destroyed" listeners (after cleanup removals). */
  destroyedListenerCount: () => number;
}

function makeWebContents(
  id: number,
  options?: { onSend?: (channel: string, payload: any) => void }
): FakeWebContents {
  const destroyedListeners = new Set<() => void>();
  const wc: FakeWebContents = {
    id,
    isDestroyed: vi.fn(() => false),
    send: vi.fn((channel: string, payload: unknown) => {
      options?.onSend?.(channel, payload);
    }),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === "destroyed") destroyedListeners.add(listener);
    }),
    removeListener: vi.fn((event: string, listener: () => void) => {
      if (event === "destroyed") destroyedListeners.delete(listener);
    }),
    triggerDestroyed: () => {
      const listeners = Array.from(destroyedListeners);
      destroyedListeners.clear();
      for (const l of listeners) l();
    },
    destroyedListenerCount: () => destroyedListeners.size,
  };
  return wc;
}

describe("rendererBridge — per-session pinned dispatch (#7002)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
    bridge = createRendererBridge(pendingManifests, pendingDispatches, () => null);
    bridge.setupListeners([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requestManifestForWebContents routes to the pinned WebContents and never writes the shared cache", async () => {
    const wcA = makeWebContents(101);
    const wcB = makeWebContents(202);
    mockWebContentsRegistry.set(101, wcA);
    mockWebContentsRegistry.set(202, wcB);

    expect(bridge.getCachedManifest()).toBeNull();

    // Hook send to reply with a manifest tagged by id, so we can assert routing.
    wcA.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
          { sender: { id: 101 } },
          {
            requestId: payload.requestId,
            manifest: [{ id: "from-A" }],
          }
        );
      });
    });

    const manifest = await bridge.requestManifestForWebContents(101);
    expect(manifest).toEqual([{ id: "from-A" }]);
    // Pinned helpers must NOT touch the shared cache — caching window A's
    // manifest and serving it to a session pinned to window B would re-leak.
    expect(bridge.getCachedManifest()).toBeNull();
    expect(wcA.send).toHaveBeenCalledTimes(1);
    expect(wcB.send).not.toHaveBeenCalled();
  });

  it("dispatchActionForWebContents routes to the pinned WebContents — never the other window", async () => {
    const wcA = makeWebContents(301);
    const wcB = makeWebContents(302);
    mockWebContentsRegistry.set(301, wcA);
    mockWebContentsRegistry.set(302, wcB);

    wcA.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 301 } },
          {
            requestId: payload.requestId,
            result: { ok: true, result: "from-A" },
          }
        );
      });
    });

    const envelope = await bridge.dispatchActionForWebContents(301, "actions.list", {}, false);
    expect(envelope.result).toEqual({ ok: true, result: "from-A" });
    expect(wcA.send).toHaveBeenCalledTimes(1);
    expect(wcB.send).not.toHaveBeenCalled();
  });

  it("threads the bound ActionContext into the pinned dispatch IPC payload (#8317)", async () => {
    const wc = makeWebContents(701);
    mockWebContentsRegistry.set(701, wc);

    let sentPayload: { requestId: string; context?: unknown } | undefined;
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sentPayload = payload as { requestId: string; context?: unknown };
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 701 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    const boundContext = { focusedWorktreeId: "wt-1", focusedTerminalId: "term-9" };
    await bridge.dispatchActionForWebContents(701, "terminal.inject", {}, false, boundContext);

    expect(sentPayload?.context).toEqual(boundContext);
  });

  it("tells the renderer why a pinned dispatch is pre-confirmed, and only when it is (#12874)", async () => {
    const wc = makeWebContents(703);
    mockWebContentsRegistry.set(703, wc);

    const sent: Array<{ confirmed?: boolean; authorization?: unknown }> = [];
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sent.push(payload as { confirmed?: boolean; authorization?: unknown });
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 703 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    await bridge.dispatchActionForWebContents(703, "worktree.delete", {}, true, undefined, "help", {
      authorization: "skip-preference",
    });
    await bridge.dispatchActionForWebContents(
      703,
      "worktree.delete",
      {},
      false,
      undefined,
      "help",
      { authorization: "skip-preference" }
    );

    expect(sent[0]).toMatchObject({ confirmed: true, authorization: "skip-preference" });
    expect(sent[1]).not.toHaveProperty("authorization");
  });

  // #17917: the view settles the condition; main believes the run unasked only
  // from the view it offered one, and never beside a dialog's decision.
  describe("a condition the pane's view settles (#17917)", () => {
    function answering(
      wc: FakeWebContents,
      reply: Record<string, unknown>,
      sent: Array<Record<string, unknown>>
    ): void {
      wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
        if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
        sent.push(payload as Record<string, unknown>);
        queueMicrotask(() => {
          mockIpcMain.emit(
            CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
            { sender: { id: wc.id } },
            { requestId: payload.requestId, result: { ok: true, result: "ok" }, ...reply }
          );
        });
      });
    }

    it("sends the condition on an unconfirmed dispatch alone, and believes the run it reports", async () => {
      const wc = makeWebContents(705);
      mockWebContentsRegistry.set(705, wc);
      const sent: Array<Record<string, unknown>> = [];
      answering(wc, { authorization: "skip-preference" }, sent);
      const condition = { confirmationCondition: "next-own-fallback" as const };

      const ran = await bridge.dispatchActionForWebContents(
        705,
        "terminal.restartOnPreset",
        {},
        false,
        undefined,
        "help",
        condition
      );
      await bridge.dispatchActionForWebContents(
        705,
        "terminal.restartOnPreset",
        {},
        true,
        undefined,
        "help",
        condition
      );
      await bridge.dispatchActionForWebContents(
        705,
        "terminal.restartOnPreset",
        {},
        false,
        undefined,
        "help",
        { ...condition, approvalOnly: true }
      );

      expect(sent[0]).toMatchObject({
        confirmed: false,
        confirmationCondition: "next-own-fallback",
      });
      expect(sent[1]).not.toHaveProperty("confirmationCondition");
      expect(sent[2]).not.toHaveProperty("confirmationCondition");
      expect(ran.authorization).toBe("skip-preference");
    });

    it("believes no run unasked from a view it offered nothing, or beside a decision", async () => {
      const wc = makeWebContents(706);
      mockWebContentsRegistry.set(706, wc);
      const sent: Array<Record<string, unknown>> = [];
      answering(wc, { authorization: "skip-preference" }, sent);

      const unoffered = await bridge.dispatchActionForWebContents(
        706,
        "terminal.restartOnPreset",
        {},
        false,
        undefined,
        "help"
      );
      expect(unoffered.authorization).toBeUndefined();

      answering(wc, { authorization: "skip-preference", confirmationDecision: "approved" }, sent);
      const decided = await bridge.dispatchActionForWebContents(
        706,
        "terminal.restartOnPreset",
        {},
        false,
        undefined,
        "help",
        { confirmationCondition: "next-own-fallback" }
      );
      expect(decided.authorization).toBeUndefined();
      expect(decided.confirmationDecision).toBe("approved");
    });
  });

  it("threads a host's approval options into the pinned dispatch payload", async () => {
    const wc = makeWebContents(703);
    mockWebContentsRegistry.set(703, wc);

    let sentPayload: Record<string, unknown> | undefined;
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sentPayload = payload as Record<string, unknown>;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 703 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    await bridge.dispatchActionForWebContents(703, "git.push", {}, false, undefined, "external", {
      offerSessionApproval: true,
    });

    expect(sentPayload?.offerSessionApproval).toBe(true);
    expect(sentPayload).not.toHaveProperty("approvalOnly");
  });

  it("names the requester to the local view, and only when main identified one (#14992)", async () => {
    const wc = makeWebContents(704);
    mockWebContentsRegistry.set(704, wc);

    const sent: Array<Record<string, unknown>> = [];
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sent.push(payload as Record<string, unknown>);
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 704 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    const requester = { kind: "assistant" as const, helpSessionId: "help-1" };
    await bridge.dispatchActionForWebContents(704, "terminal.close", {}, false, undefined, "help", {
      approvalOnly: true,
      approvalReason: "protected-close",
      requester,
    });
    await bridge.dispatchActionForWebContents(704, "terminal.close", {}, false, undefined, "help");

    expect(sent[0]?.requester).toEqual(requester);
    expect(sent[1]).not.toHaveProperty("requester");
  });

  describe("the hand-over offer (#16752)", () => {
    const offer = { label: "Delete a worktree it created", detail: "Only a clean one" };

    function answerWith(id: number, reply: Record<string, unknown>) {
      const wc = makeWebContents(id);
      mockWebContentsRegistry.set(id, wc);
      const sent: Array<Record<string, unknown>> = [];
      wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
        if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
        sent.push(payload as Record<string, unknown>);
        queueMicrotask(() => {
          mockIpcMain.emit(
            CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
            { sender: { id } },
            { requestId: payload.requestId, result: { ok: true, result: null }, ...reply }
          );
        });
      });
      return sent;
    }

    it("sends the offer to the local view and reports the hand-over beside its approval", async () => {
      const sent = answerWith(711, { confirmationDecision: "approved", approvalScope: "delegate" });
      const envelope = await bridge.dispatchActionForWebContents(
        711,
        "worktree.delete",
        {},
        false,
        undefined,
        "help",
        { delegationOffer: offer }
      );
      expect(sent[0]?.delegationOffer).toEqual(offer);
      expect(envelope).toMatchObject({
        confirmationDecision: "approved",
        approvalScope: "delegate",
      });
    });

    it("tells the offer's owner once, when the approval is claimed before the action runs", async () => {
      const wc = makeWebContents(714);
      mockWebContentsRegistry.set(714, wc);
      const onDelegationApproved = vi.fn();
      const promise = bridge.dispatchActionForWebContents(
        714,
        "worktree.delete",
        {},
        false,
        undefined,
        "help",
        { delegationOffer: offer, onDelegationApproved }
      );
      await Promise.resolve();
      const [requestId] = [...pendingDispatches.keys()];
      expect(bridge.holdDispatch(714, requestId!, "shown").held).toBe(true);
      expect(onDelegationApproved).not.toHaveBeenCalled();
      expect(bridge.holdDispatch(714, requestId!, "approved").held).toBe(true);
      expect(onDelegationApproved).toHaveBeenCalledTimes(1);

      mockIpcMain.emit(
        CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
        { sender: { id: 714 } },
        {
          requestId,
          result: { ok: true, result: null },
          confirmationDecision: "approved",
          approvalScope: "delegate",
        }
      );
      await promise;
      expect(onDelegationApproved).toHaveBeenCalledTimes(1);
    });

    it.each([
      [{ confirmationDecision: "approved" }, 1],
      [{ confirmationDecision: "rejected", approvalScope: "delegate" }, 0],
      [{ confirmationDecision: "timeout" }, 0],
    ])("tells the owner with an answer %o that nothing claimed first", async (reply, calls) => {
      answerWith(715, reply);
      const onDelegationApproved = vi.fn();
      await bridge.dispatchActionForWebContents(
        715,
        "worktree.delete",
        {},
        false,
        undefined,
        "help",
        { delegationOffer: offer, onDelegationApproved }
      );
      expect(onDelegationApproved).toHaveBeenCalledTimes(calls);
    });

    it("drops a hand-over the view claims on a request it was never offered", async () => {
      const sent = answerWith(712, { confirmationDecision: "approved", approvalScope: "delegate" });
      const envelope = await bridge.dispatchActionForWebContents(
        712,
        "worktree.delete",
        {},
        false,
        undefined,
        "help"
      );
      expect(sent[0]).not.toHaveProperty("delegationOffer");
      expect(envelope.confirmationDecision).toBe("approved");
      expect(envelope).not.toHaveProperty("approvalScope");
    });

    it.each([
      { confirmationDecision: "rejected", approvalScope: "delegate" },
      { confirmationDecision: "timeout", approvalScope: "delegate" },
      { approvalScope: "delegate" },
      { confirmationDecision: "approved" },
      { confirmationDecision: "approved", approvalScope: "session" },
    ])("reports no hand-over for an offered request answered %o", async (reply) => {
      answerWith(713, reply);
      const envelope = await bridge.dispatchActionForWebContents(
        713,
        "worktree.delete",
        {},
        false,
        undefined,
        "help",
        { delegationOffer: offer }
      );
      expect(envelope.approvalScope).not.toBe("delegate");
    });
  });

  it("threads the session's authenticated origin into the dispatch IPC payload (#11808)", async () => {
    const wc = makeWebContents(901);
    mockWebContentsRegistry.set(901, wc);

    const sentOrigins: unknown[] = [];
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sentOrigins.push((payload as { sessionOrigin?: unknown }).sessionOrigin);
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 901 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    await bridge.dispatchActionForWebContents(901, "agent.launch", {}, false, undefined, "help");
    // Omitted entirely — a WebContents route proves where to send, not who owns
    // the session, so only HttpLifecycle can positively establish that this is
    // one of Daintree's own surfaces. Everything else lands as external.
    await bridge.dispatchActionForWebContents(901, "agent.launch", {}, false);

    expect(sentOrigins).toEqual(["help", "external"]);
  });

  it("fails closed when the pinned view has been destroyed (#7002 — never silently re-routes)", async () => {
    // No entry for id=999 → webContents.fromId returns undefined.
    await expect(bridge.requestManifestForWebContents(999)).rejects.toBeInstanceOf(
      SessionBindingError
    );
    await expect(bridge.requestManifestForWebContents(999)).rejects.toThrow(/Do not retry/);
    await expect(
      bridge.dispatchActionForWebContents(999, "actions.list", {}, false)
    ).rejects.toBeInstanceOf(SessionBindingError);
    await expect(
      bridge.dispatchActionForWebContents(999, "actions.list", {}, false)
    ).rejects.toThrow(/Do not retry/);
  });

  it("fails closed when the pinned view exists but reports isDestroyed", async () => {
    const wc = makeWebContents(404);
    wc.isDestroyed.mockReturnValue(true);
    mockWebContentsRegistry.set(404, wc);

    await expect(bridge.requestManifestForWebContents(404)).rejects.toBeInstanceOf(
      SessionBindingError
    );
    await expect(bridge.requestManifestForWebContents(404)).rejects.toThrow(/Do not retry/);
    await expect(
      bridge.dispatchActionForWebContents(404, "actions.list", {}, false)
    ).rejects.toBeInstanceOf(SessionBindingError);
    await expect(
      bridge.dispatchActionForWebContents(404, "actions.list", {}, false)
    ).rejects.toThrow(/Do not retry/);
    // Must not have attempted to send to a destroyed view.
    expect(wc.send).not.toHaveBeenCalled();
  });

  it("rejects pending pinned dispatch when the pinned view emits 'destroyed' mid-flight", async () => {
    const wc = makeWebContents(505);
    mockWebContentsRegistry.set(505, wc);

    // Send accepts but never replies — we'll trigger destroyed manually.
    const promise = bridge.dispatchActionForWebContents(505, "actions.list", {}, false);
    // Yield so the dispatch helper has registered the destroyed listener.
    await Promise.resolve();
    wc.triggerDestroyed();

    // Same classification as a view already gone before the send (#11790):
    // "destroyed a moment later" is still the route dying, so it must not
    // degrade to an opaque retriable EXECUTION_ERROR.
    await expect(promise).rejects.toBeInstanceOf(SessionBindingError);
    await expect(promise).rejects.toThrow(/Do not retry/);
  });

  // A workflow with more than ten calls in flight to one view (parallel waits
  // and notices) tripped Node's MaxListeners warning when every request added
  // its own `destroyed` listener.
  it("shares one destroyed listener across many in-flight dispatches, and rejects them all", async () => {
    const wc = makeWebContents(506);
    mockWebContentsRegistry.set(506, wc);

    const promises = Array.from({ length: 12 }, () =>
      bridge.dispatchActionForWebContents(506, "actions.list", {}, false)
    );
    for (const p of promises) p.catch(() => {});
    await Promise.resolve();

    expect(wc.destroyedListenerCount()).toBe(1);
    wc.triggerDestroyed();
    for (const p of promises) {
      await expect(p).rejects.toBeInstanceOf(SessionBindingError);
    }
  });

  it("drops the shared destroyed listener once the last in-flight dispatch settles", async () => {
    const wc = makeWebContents(507, {
      onSend: (channel, payload) => {
        if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
        queueMicrotask(() =>
          mockIpcMain.emit(
            CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
            { sender: { id: 507 } },
            { requestId: payload.requestId, result: { ok: true, result: null } }
          )
        );
      },
    });
    mockWebContentsRegistry.set(507, wc);

    await Promise.all(
      Array.from({ length: 3 }, () =>
        bridge.dispatchActionForWebContents(507, "actions.list", {}, false)
      )
    );

    expect(wc.destroyedListenerCount()).toBe(0);
  });
});

describe("rendererBridge — per-WebContents manifest cache (#9887)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
    bridge = createRendererBridge(pendingManifests, pendingDispatches, () => null);
    bridge.setupListeners([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Wires `wc.send` to reply with a fixed manifest after a microtask, capturing
   * each requestId so a test can choose to reply manually instead. Returns the
   * list of captured requestIds (in send order).
   */
  function autoReplyManifest(
    wc: FakeWebContents,
    manifest: ActionManifestEntry[],
    options?: { manual?: boolean }
  ): string[] {
    const requestIds: string[] = [];
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) return;
      requestIds.push(payload.requestId);
      if (options?.manual) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
          { sender: { id: wc.id } },
          { requestId: payload.requestId, manifest }
        );
      });
    });
    return requestIds;
  }

  it("coalesces concurrent requestManifestForWebContents calls onto one IPC send", async () => {
    const wc = makeWebContents(111);
    mockWebContentsRegistry.set(111, wc);
    autoReplyManifest(wc, [{ id: "a" }] as ActionManifestEntry[]);

    const [m1, m2] = await Promise.all([
      bridge.requestManifestForWebContents(111),
      bridge.requestManifestForWebContents(111),
    ]);

    expect(m1).toEqual([{ id: "a" }]);
    expect(m2).toEqual([{ id: "a" }]);
    // Singleflight: the second concurrent caller rode the first fetch.
    expect(wc.send).toHaveBeenCalledTimes(1);
  });

  it("populates the per-WebContents cache and isolates it per id — never crossing windows", async () => {
    const wcA = makeWebContents(121);
    const wcB = makeWebContents(122);
    mockWebContentsRegistry.set(121, wcA);
    mockWebContentsRegistry.set(122, wcB);
    autoReplyManifest(wcA, [{ id: "from-A" }] as ActionManifestEntry[]);
    autoReplyManifest(wcB, [{ id: "from-B" }] as ActionManifestEntry[]);

    expect(bridge.getCachedManifestForWebContents(121)).toBeNull();

    await bridge.requestManifestForWebContents(121);
    await bridge.requestManifestForWebContents(122);

    // Each id reads only its own window's manifest.
    expect(bridge.getCachedManifestForWebContents(121)).toEqual([{ id: "from-A" }]);
    expect(bridge.getCachedManifestForWebContents(122)).toEqual([{ id: "from-B" }]);
    // The shared cache is never written by the pinned path.
    expect(bridge.getCachedManifest()).toBeNull();
  });

  it("always fetches fresh — a warm cache never short-circuits a new request (tools/list freshness)", async () => {
    const wc = makeWebContents(131);
    mockWebContentsRegistry.set(131, wc);
    let serial = 0;
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) return;
      const value = `v${++serial}`;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
          { sender: { id: 131 } },
          { requestId: payload.requestId, manifest: [{ id: value }] }
        );
      });
    });

    const first = await bridge.requestManifestForWebContents(131);
    const second = await bridge.requestManifestForWebContents(131);

    // A resolved cache must NOT be returned — each sequential call re-fetches,
    // so runtime action-set changes (plugin enable/disable) stay reflected.
    expect(first).toEqual([{ id: "v1" }]);
    expect(second).toEqual([{ id: "v2" }]);
    expect(wc.send).toHaveBeenCalledTimes(2);
    // The cache reflects the latest fetch for the lookup hot path.
    expect(bridge.getCachedManifestForWebContents(131)).toEqual([{ id: "v2" }]);
  });

  it("evicts the cached manifest when the pinned WebContents is destroyed", async () => {
    const wc = makeWebContents(141);
    mockWebContentsRegistry.set(141, wc);
    autoReplyManifest(wc, [{ id: "live" }] as ActionManifestEntry[]);

    await bridge.requestManifestForWebContents(141);
    expect(bridge.getCachedManifestForWebContents(141)).toEqual([{ id: "live" }]);

    wc.triggerDestroyed();

    expect(bridge.getCachedManifestForWebContents(141)).toBeNull();
  });

  it("resurrection guard: a fetch that resolves after clearCache does not repopulate the cache", async () => {
    const wc = makeWebContents(161);
    mockWebContentsRegistry.set(161, wc);
    // Manual mode: capture the requestId, reply only when we choose.
    const requestIds = autoReplyManifest(wc, [{ id: "stale" }] as ActionManifestEntry[], {
      manual: true,
    });

    // Kick off a fetch that stays in flight. The routed paths thaw before they
    // send (#11790), so the request only reaches the renderer a chain of
    // microtasks later.
    const inflight = bridge.requestManifestForWebContents(161);
    await flushThaw();
    expect(requestIds).toHaveLength(1);

    // The server clears all caches (stop/restart) while the fetch is pending.
    bridge.clearCache();

    // The original fetch now resolves late.
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 161 } },
      { requestId: requestIds[0], manifest: [{ id: "stale" }] }
    );
    await inflight;

    // The late resolve must NOT repopulate the cleared cache.
    expect(bridge.getCachedManifestForWebContents(161)).toBeNull();
  });

  it("registers the teardown-eviction listener only once across repeated fetches", async () => {
    const wc = makeWebContents(171);
    mockWebContentsRegistry.set(171, wc);
    autoReplyManifest(wc, [{ id: "x" }] as ActionManifestEntry[]);

    // Three sequential fetches: each per-request destroyed listener is cleaned
    // up on resolve, so only the single per-WebContents eviction listener
    // should remain — the wired-id guard must not register a second one.
    await bridge.requestManifestForWebContents(171);
    await bridge.requestManifestForWebContents(171);
    await bridge.requestManifestForWebContents(171);

    expect(wc.destroyedListenerCount()).toBe(1);
  });

  it("rejects and caches nothing when the pinned view is destroyed mid-flight", async () => {
    const wc = makeWebContents(181);
    mockWebContentsRegistry.set(181, wc);
    // Manual mode: the fetch stays in flight until we act.
    autoReplyManifest(wc, [{ id: "never" }] as ActionManifestEntry[], { manual: true });

    const inflight = bridge.requestManifestForWebContents(181);
    await Promise.resolve();
    wc.triggerDestroyed();

    await expect(inflight).rejects.toBeInstanceOf(SessionBindingError);
    expect(bridge.getCachedManifestForWebContents(181)).toBeNull();
  });

  it("after clearCache, a fresh fetch repopulates the cache with the new manifest", async () => {
    const wc = makeWebContents(191);
    mockWebContentsRegistry.set(191, wc);
    autoReplyManifest(wc, [{ id: "first" }] as ActionManifestEntry[]);

    await bridge.requestManifestForWebContents(191);
    bridge.clearCache();
    expect(bridge.getCachedManifestForWebContents(191)).toBeNull();

    // A legitimate subsequent fetch must still succeed and populate the cache —
    // the resurrection guard only blocks stale writes, not new ones.
    autoReplyManifest(wc, [{ id: "second" }] as ActionManifestEntry[]);
    await bridge.requestManifestForWebContents(191);

    expect(bridge.getCachedManifestForWebContents(191)).toEqual([{ id: "second" }]);
  });
});

describe("rendererBridge — requesting-bearer identity passthrough (#9157)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Builds a bridge whose active-project resolver returns `wc`, exercising the
   * unpinned `dispatchAction` path (external/api-key clients) — the only path
   * that carries `callerInfo`.
   */
  function makeActiveBridge(wc: FakeWebContents) {
    const contexts = [
      {
        browserWindow: { isDestroyed: () => false },
        services: {
          projectViewManager: {
            getActiveView: () => ({ webContents: wc }),
            // Present but empty, so these tests exercise the real "no workspace
            // registered" path rather than a missing-method error path.
            getWorkspaceRefForWebContents: () => null,
          },
        },
      },
    ];
    const registry = {
      all: () => contexts,
      focusOrder: () => contexts,
      getByWebContentsId: (id: number) => (id === wc.id ? contexts[0] : undefined),
    };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => registry as never
    );
    bridge.setupListeners([]);
    return bridge;
  }

  it("includes callerInfo in the unpinned dispatch IPC payload when provided", async () => {
    const wc = makeWebContents(801);
    const bridge = makeActiveBridge(wc);

    let sentPayload: { requestId: string; callerInfo?: unknown } | undefined;
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sentPayload = payload as { requestId: string; callerInfo?: unknown };
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 801 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    const callerInfo = { token4LastChars: "1234", userAgent: "Claude Code" };
    await bridge.dispatchAction("terminal.kill", {}, false, callerInfo);

    expect(sentPayload?.callerInfo).toEqual(callerInfo);
  });

  it("defaults the unpinned dispatch payload to an external origin (#11808)", async () => {
    const wc = makeWebContents(804);
    const bridge = makeActiveBridge(wc);

    let sentPayload: { requestId: string; sessionOrigin?: unknown } | undefined;
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      sentPayload = payload as { requestId: string; sessionOrigin?: unknown };
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: 804 } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });

    // Unlike `callerInfo`, which is legitimately absent, origin is never
    // absent — a caller that forgets it gets the least-privileged answer
    // rather than an undefined the renderer would have to interpret.
    await bridge.dispatchAction("actions.list", {}, false);

    expect(sentPayload?.sessionOrigin).toBe("external");
  });
});

describe("rendererBridge — unpinned routing follows focus order (#11536)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  interface FakeContextOptions {
    windowDestroyed?: boolean;
    /** Whether Electron reports this window focused right now, as opposed to its place in focus history. */
    windowFocused?: boolean;
    /** Omitted entirely for a window with no active project view. */
    activeWebContents?: FakeWebContents | null;
    workspaceRef?: {
      kind: "project" | "scratch";
      workspaceId: string;
      workspacePath: string;
    } | null;
    /** Simulates a host whose manager predates getWorkspaceRefForWebContents. */
    omitWorkspaceRefAccessor?: boolean;
    /** Simulates a torn-down view whose accessor throws rather than returning. */
    throwFromWorkspaceRefAccessor?: boolean;
    /** Simulates the window lookup itself throwing, before any accessor call. */
    throwFromServices?: boolean;
  }

  function makeContext(options: FakeContextOptions) {
    const {
      windowDestroyed = false,
      windowFocused = false,
      activeWebContents = null,
      workspaceRef = null,
    } = options;
    const getActiveView = () => (activeWebContents ? { webContents: activeWebContents } : null);
    // Spied so a test can assert the lookup happened per-sender at response
    // time, rather than eagerly at send time.
    const getWorkspaceRefForWebContents = vi.fn((id: number) => {
      if (options.throwFromWorkspaceRefAccessor) throw new Error("view torn down");
      return workspaceRef && activeWebContents && activeWebContents.id === id ? workspaceRef : null;
    });
    const projectViewManager = options.omitWorkspaceRefAccessor
      ? { getActiveView }
      : { getActiveView, getWorkspaceRefForWebContents };
    // Routing reads `projectViewManager` first, then response-time resolution
    // reads it again. Throwing only on the later reads models a window torn
    // down mid-dispatch, without breaking the routing that must happen first.
    let serviceReads = 0;
    const services = options.throwFromServices
      ? {
          get projectViewManager() {
            serviceReads += 1;
            if (serviceReads > 1) throw new Error("window torn down");
            return projectViewManager;
          },
        }
      : { projectViewManager };
    return {
      browserWindow: { isDestroyed: () => windowDestroyed, isFocused: () => windowFocused },
      services,
      activeWebContentsId: activeWebContents?.id ?? null,
      /** Test-only handle on the spy — production reads it via `services`. */
      workspaceRefSpy: getWorkspaceRefForWebContents,
    };
  }

  /**
   * Registry double whose `all()` and `focusOrder()` deliberately disagree, so a
   * test that passes under either ordering proves nothing. `focusOrder` reads a
   * mutable ref to model focus moving between calls.
   */
  function makeRegistry(
    registrationOrder: ReturnType<typeof makeContext>[],
    focusRef: { current: ReturnType<typeof makeContext>[] }
  ) {
    return {
      all: () => registrationOrder,
      focusOrder: () => focusRef.current,
      getByWebContentsId: (id: number) =>
        registrationOrder.find((ctx) => ctx.activeWebContentsId === id),
    };
  }

  /** Auto-replies to a dispatch request as `wc`, so the promise settles. */
  function autoRespond(wc: FakeWebContents, senderId = wc.id) {
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: senderId } },
          { requestId: payload.requestId, result: { ok: true, result: "ok" } }
        );
      });
    });
  }

  describe("windows on a remote host (#13285)", () => {
    let unregister: (() => void) | null = null;

    function onHost(hostByView: Record<number, string>) {
      unregister = registerRemoteService("windowHosts", {
        windowHost: () => "local",
        viewHost: (id: number) => hostByView[id] ?? "local",
        hostName: (hostId: string) => (hostId === "h-1" ? "studio-01" : null),
        switchWindowToLocal: vi.fn(),
        openHostProjectInNewWindow: vi.fn(),
      } as never);
    }

    afterEach(() => {
      unregister?.();
      unregister = null;
    });

    it("passes over a focused window on a host for the next local one", async () => {
      const wcRemote = makeWebContents(941);
      const wcLocal = makeWebContents(942);
      const ctxRemote = makeContext({ activeWebContents: wcRemote });
      const ctxLocal = makeContext({ activeWebContents: wcLocal });
      autoRespond(wcRemote);
      autoRespond(wcLocal);
      onHost({ 941: "h-1" });

      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry([ctxLocal, ctxRemote], { current: [ctxRemote, ctxLocal] }) as never
      );
      bridge.setupListeners([]);

      await bridge.dispatchAction("actions.list", {}, false);

      expect(wcLocal.send).toHaveBeenCalled();
      expect(wcRemote.send).not.toHaveBeenCalled();
    });

    it("refuses, naming the host, when every window is on a host", async () => {
      const wcRemote = makeWebContents(951);
      const ctxRemote = makeContext({ activeWebContents: wcRemote });
      autoRespond(wcRemote);
      onHost({ 951: "h-1" });

      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry([ctxRemote], { current: [ctxRemote] }) as never
      );
      bridge.setupListeners([]);

      const failure = await bridge.dispatchAction("actions.list", {}, false).then(
        () => null,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(RemoteHostWindowOnlyError);
      expect((failure as Error).message).toContain("studio-01");
      expect(wcRemote.send).not.toHaveBeenCalled();
    });
  });

  it("re-resolves focus on every call, so a mid-session focus change retargets", async () => {
    const wcA = makeWebContents(911);
    const wcB = makeWebContents(912);
    const ctxA = makeContext({ activeWebContents: wcA });
    const ctxB = makeContext({ activeWebContents: wcB });
    autoRespond(wcA);
    autoRespond(wcB);

    const focusRef = { current: [ctxB, ctxA] };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxA, ctxB], focusRef) as never
    );
    bridge.setupListeners([]);

    await bridge.dispatchAction("actions.list", {}, false);
    expect(wcB.send).toHaveBeenCalledTimes(1);
    expect(wcA.send).not.toHaveBeenCalled();

    // User switches windows between calls.
    focusRef.current = [ctxA, ctxB];
    await bridge.dispatchAction("actions.list", {}, false);
    expect(wcA.send).toHaveBeenCalledTimes(1);
    expect(wcB.send).toHaveBeenCalledTimes(1);
  });

  it("prefers the window Electron reports focused over a stale head of focus history (#13667)", async () => {
    const wcA = makeWebContents(961);
    const wcB = makeWebContents(962);
    const ctxA = makeContext({ activeWebContents: wcA, windowFocused: true });
    const ctxB = makeContext({ activeWebContents: wcB });
    autoRespond(wcA);
    autoRespond(wcB);

    // History still leads with B although A holds focus: the window a second
    // approval raced into, right after the first one in A was cancelled.
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxB, ctxA], { current: [ctxB, ctxA] }) as never
    );
    bridge.setupListeners([]);

    await bridge.dispatchAction("worktree.delete", { worktreeId: "/repos/a-wt" }, false);
    await bridge.dispatchAction("worktree.delete", { worktreeId: "/repos/a-wt" }, false);

    expect(wcA.send).toHaveBeenCalledTimes(2);
    expect(wcB.send).not.toHaveBeenCalled();
  });

  it("falls back to focus history when no window is focused, or the focused one has no live view", async () => {
    const wcFocusedDead = makeWebContents(971);
    wcFocusedDead.isDestroyed.mockReturnValue(true);
    const wcHead = makeWebContents(972);
    const wcTail = makeWebContents(973);
    const ctxFocusedDead = makeContext({ activeWebContents: wcFocusedDead, windowFocused: true });
    const ctxHead = makeContext({ activeWebContents: wcHead });
    const ctxTail = makeContext({ activeWebContents: wcTail });
    autoRespond(wcHead);
    autoRespond(wcTail);

    const registry = { current: makeRegistry([ctxTail, ctxHead], { current: [ctxHead, ctxTail] }) };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => registry.current as never
    );
    bridge.setupListeners([]);

    await bridge.dispatchAction("actions.list", {}, false);
    expect(wcHead.send).toHaveBeenCalledTimes(1);
    expect(wcTail.send).not.toHaveBeenCalled();

    registry.current = makeRegistry([ctxFocusedDead, ctxTail, ctxHead], {
      current: [ctxHead, ctxTail, ctxFocusedDead],
    });
    await bridge.dispatchAction("actions.list", {}, false);
    expect(wcHead.send).toHaveBeenCalledTimes(2);
    expect(wcTail.send).not.toHaveBeenCalled();
    expect(wcFocusedDead.send).not.toHaveBeenCalled();
  });

  it("skips destroyed windows and view-less windows ahead of a live one in focus order", async () => {
    const wcLive = makeWebContents(921);
    const wcInDestroyedWindow = makeWebContents(922);
    const wcDestroyedView = makeWebContents(923);
    wcDestroyedView.isDestroyed.mockReturnValue(true);
    autoRespond(wcLive);

    const ctxDestroyedWindow = makeContext({
      windowDestroyed: true,
      activeWebContents: wcInDestroyedWindow,
    });
    const ctxNoView = makeContext({ activeWebContents: null });
    const ctxDestroyedView = makeContext({ activeWebContents: wcDestroyedView });
    const ctxLive = makeContext({ activeWebContents: wcLive });

    const focusRef = {
      current: [ctxDestroyedWindow, ctxNoView, ctxDestroyedView, ctxLive],
    };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxLive], focusRef) as never
    );
    bridge.setupListeners([]);

    await bridge.dispatchAction("actions.list", {}, false);

    expect(wcLive.send).toHaveBeenCalled();
    expect(wcInDestroyedWindow.send).not.toHaveBeenCalled();
    expect(wcDestroyedView.send).not.toHaveBeenCalled();
  });

  it("manifest requests follow focus order too", async () => {
    const wcFirst = makeWebContents(931);
    const wcFocused = makeWebContents(932);
    const ctxFirst = makeContext({ activeWebContents: wcFirst });
    const ctxFocused = makeContext({ activeWebContents: wcFocused });
    wcFocused.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
          { sender: { id: 932 } },
          { requestId: payload.requestId, manifest: [] }
        );
      });
    });

    const focusRef = { current: [ctxFocused, ctxFirst] };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxFirst, ctxFocused], focusRef) as never
    );
    bridge.setupListeners([]);

    await bridge.requestManifest();

    expect(wcFocused.send).toHaveBeenCalled();
    expect(wcFirst.send).not.toHaveBeenCalled();
  });

  it("stamps the dispatched workspace on the envelope, resolved from the responding sender", async () => {
    const wcA = makeWebContents(941);
    const wcB = makeWebContents(942);
    const refA = { kind: "project" as const, workspaceId: "proj-a", workspacePath: "/repos/a" };
    // A scratch is a legitimate target and carries no Project row, so the
    // stamp has to say so rather than labelling it a project.
    const refB = { kind: "scratch" as const, workspaceId: "scr-b", workspacePath: "/scratch/b" };
    const ctxA = makeContext({ activeWebContents: wcA, workspaceRef: refA });
    const ctxB = makeContext({ activeWebContents: wcB, workspaceRef: refB });
    autoRespond(wcA);
    autoRespond(wcB);

    const focusRef = { current: [ctxB, ctxA] };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxA, ctxB], focusRef) as never
    );
    bridge.setupListeners([]);

    const focusedEnvelope = await bridge.dispatchAction("actions.list", {}, false);
    expect(focusedEnvelope.dispatchedWorkspace).toEqual(refB);

    // Focus moves — the stamp must follow the window the call actually hit.
    focusRef.current = [ctxA, ctxB];
    const retargetedEnvelope = await bridge.dispatchAction("actions.list", {}, false);
    expect(retargetedEnvelope.dispatchedWorkspace).toEqual(refA);
  });

  it("resolves the workspace at response time, from the responding sender — not at send time", async () => {
    // Guards the seam: resolving when the request is SENT, or from whatever is
    // focused when the response arrives, would both pass the tests above.
    // Here two dispatches are in flight at once and settle in reverse order,
    // with focus moved in between — only per-sender, response-time resolution
    // gives each its own workspace.
    const wcA = makeWebContents(971);
    const wcB = makeWebContents(972);
    const refA = { kind: "project" as const, workspaceId: "proj-a", workspacePath: "/repos/a" };
    const refB = { kind: "project" as const, workspaceId: "proj-b", workspacePath: "/repos/b" };
    const ctxA = makeContext({ activeWebContents: wcA, workspaceRef: refA });
    const ctxB = makeContext({ activeWebContents: wcB, workspaceRef: refB });

    const pending: Array<{ id: number; requestId: string }> = [];
    for (const [wc, id] of [
      [wcB, 972],
      [wcA, 971],
    ] as const) {
      wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
        if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
        pending.push({ id, requestId: payload.requestId });
      });
    }

    const focusRef = { current: [ctxB, ctxA] };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctxA, ctxB], focusRef) as never
    );
    bridge.setupListeners([]);

    // First call targets B (focused). Its response is deliberately withheld.
    const bCall = bridge.dispatchAction("actions.list", {}, false);
    // Focus moves; the second call targets A while B is still in flight.
    focusRef.current = [ctxA, ctxB];
    const aCall = bridge.dispatchAction("actions.list", {}, false);

    expect(pending).toHaveLength(2);
    const bRequest = pending[0];
    const aRequest = pending[1];
    expect(bRequest.id).toBe(972);
    expect(aRequest.id).toBe(971);

    // A spoofed response from the wrong sender must be ignored outright.
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 971 } },
      { requestId: bRequest.requestId, result: { ok: true, result: "spoofed" } }
    );
    expect(ctxB.workspaceRefSpy).not.toHaveBeenCalled();
    expect(ctxA.workspaceRefSpy).not.toHaveBeenCalled();

    // Settle in reverse order: A (sent last) first, then B.
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 971 } },
      { requestId: aRequest.requestId, result: { ok: true, result: "from-a" } }
    );
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 972 } },
      { requestId: bRequest.requestId, result: { ok: true, result: "from-b" } }
    );

    // Each envelope reports its OWN sender's workspace, despite the focus
    // change and the out-of-order settlement.
    await expect(aCall).resolves.toMatchObject({
      result: { ok: true, result: "from-a" },
      dispatchedWorkspace: refA,
    });
    await expect(bCall).resolves.toMatchObject({
      result: { ok: true, result: "from-b" },
      dispatchedWorkspace: refB,
    });
  });

  it("omits dispatchedWorkspace when the sender has no registered workspace", async () => {
    const wc = makeWebContents(951);
    const ctx = makeContext({ activeWebContents: wc, workspaceRef: null });
    autoRespond(wc);

    const focusRef = { current: [ctx] };
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => makeRegistry([ctx], focusRef) as never
    );
    bridge.setupListeners([]);

    const envelope = await bridge.dispatchAction("actions.list", {}, false);

    expect(envelope.result).toEqual({ ok: true, result: "ok" });
    expect(envelope.dispatchedWorkspace).toBeUndefined();
    expect("dispatchedWorkspace" in envelope).toBe(false);
  });

  it("omits the stamp, without logging, when the host manager has no accessor", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const wc = makeWebContents(961);
      const ctx = makeContext({ activeWebContents: wc, omitWorkspaceRefAccessor: true });
      autoRespond(wc);

      const focusRef = { current: [ctx] };
      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry([ctx], focusRef) as never
      );
      bridge.setupListeners([]);

      const envelope = await bridge.dispatchAction("actions.list", {}, false);

      expect(envelope.result).toEqual({ ok: true, result: "ok" });
      expect(envelope.dispatchedWorkspace).toBeUndefined();
      // An older/partial manager is an expected shape, not a failure.
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("settles the action and warns once when the workspace accessor throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const wc = makeWebContents(981);
      const ctx = makeContext({ activeWebContents: wc, throwFromWorkspaceRefAccessor: true });
      autoRespond(wc);

      const focusRef = { current: [ctx] };
      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry([ctx], focusRef) as never
      );
      bridge.setupListeners([]);

      // The action must still complete — identity is decoration, and the
      // pending entry's timer is already cleared by the time this runs, so an
      // escaping throw would strand the promise instead of losing the stamp.
      const first = await bridge.dispatchAction("actions.list", {}, false);
      expect(first.result).toEqual({ ok: true, result: "ok" });
      expect(first.dispatchedWorkspace).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);

      // Latched: a persistently broken lookup must not log on every dispatch.
      const second = await bridge.dispatchAction("actions.list", {}, false);
      expect(second.result).toEqual({ ok: true, result: "ok" });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("settles the action when the window lookup itself throws mid-dispatch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const wc = makeWebContents(991);
      // The window is torn down between routing and the response, so reading
      // `services.projectViewManager` throws — outside any accessor call.
      const ctx = makeContext({ activeWebContents: wc, throwFromServices: true });
      autoRespond(wc);

      const focusRef = { current: [ctx] };
      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry([ctx], focusRef) as never
      );
      bridge.setupListeners([]);

      const envelope = await bridge.dispatchAction("actions.list", {}, false);

      expect(envelope.result).toEqual({ ok: true, result: "ok" });
      expect(envelope.dispatchedWorkspace).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  describe("manifest request coalescing", () => {
    /** Holds each manifest request until the test answers it. */
    function holdManifests(wc: FakeWebContents) {
      const requestIds: string[] = [];
      wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
        if (channel === CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST) {
          requestIds.push(payload.requestId);
        }
      });
      return {
        requestIds,
        answer: (requestId: string, manifest: unknown[]) =>
          mockIpcMain.emit(
            CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
            { sender: { id: wc.id } },
            { requestId, manifest }
          ),
      };
    }

    function bridgeFor(focusRef: { current: ReturnType<typeof makeContext>[] }) {
      const bridge = createRendererBridge(
        pendingManifests,
        pendingDispatches,
        () => makeRegistry(focusRef.current, focusRef) as never
      );
      bridge.setupListeners([]);
      return bridge;
    }

    it("sends one request for concurrent callers targeting the same view", async () => {
      const wc = makeWebContents(951);
      const held = holdManifests(wc);
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const calls = [bridge.requestManifest(), bridge.requestManifest(), bridge.requestManifest()];
      expect(held.requestIds).toHaveLength(1);

      const manifest = [{ id: "actions.list" }];
      held.answer(held.requestIds[0], manifest);
      const results = await Promise.all(calls);

      for (const result of results) expect(result).toEqual(manifest);
      expect(bridge.getCachedManifest()).toEqual(manifest);
    });

    it("fetches fresh once the in-flight request has settled", async () => {
      const wc = makeWebContents(952);
      const held = holdManifests(wc);
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const first = bridge.requestManifest();
      held.answer(held.requestIds[0], [{ id: "a" }]);
      await first;

      const second = bridge.requestManifest();
      expect(held.requestIds).toHaveLength(2);
      held.answer(held.requestIds[1], [{ id: "b" }]);
      expect(await second).toEqual([{ id: "b" }]);
    });

    it("does not answer a caller from the view that was focused before it", async () => {
      const wcA = makeWebContents(953);
      const wcB = makeWebContents(954);
      const heldA = holdManifests(wcA);
      const heldB = holdManifests(wcB);
      const ctxA = makeContext({ activeWebContents: wcA });
      const ctxB = makeContext({ activeWebContents: wcB });
      const focusRef = { current: [ctxA, ctxB] };
      const bridge = bridgeFor(focusRef);

      const fromA = bridge.requestManifest();
      focusRef.current = [ctxB, ctxA];
      const fromB = bridge.requestManifest();

      expect(heldA.requestIds).toHaveLength(1);
      expect(heldB.requestIds).toHaveLength(1);
      heldA.answer(heldA.requestIds[0], [{ id: "a" }]);
      heldB.answer(heldB.requestIds[0], [{ id: "b" }]);
      expect(await fromA).toEqual([{ id: "a" }]);
      expect(await fromB).toEqual([{ id: "b" }]);
    });

    it("rejects every coalesced caller when the view is destroyed mid-flight", async () => {
      const wc = makeWebContents(955);
      const held = holdManifests(wc);
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const calls = [bridge.requestManifest(), bridge.requestManifest()];
      expect(held.requestIds).toHaveLength(1);
      wc.isDestroyed.mockReturnValue(true);
      wc.triggerDestroyed();
      for (const call of calls) {
        await expect(call).rejects.toThrow("MCP renderer bridge destroyed");
      }
    });

    it("retries the same view after a failed request instead of rejoining it", async () => {
      const wc = makeWebContents(956);
      const held = holdManifests(wc);
      const send = wc.send.getMockImplementation()!;
      wc.send.mockImplementationOnce(() => {
        throw new Error("ipc closed");
      });
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      await expect(bridge.requestManifest()).rejects.toThrow("ipc closed");

      wc.send.mockImplementation(send);
      const retry = bridge.requestManifest();
      expect(held.requestIds).toHaveLength(1);
      held.answer(held.requestIds[0], [{ id: "a" }]);
      expect(await retry).toEqual([{ id: "a" }]);
    });

    it("does not hand a same-turn caller another caller's send failure", async () => {
      const wc = makeWebContents(959);
      const held = holdManifests(wc);
      const send = wc.send.getMockImplementation()!;
      wc.send.mockImplementationOnce(() => {
        throw new Error("ipc closed");
      });
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const failed = bridge.requestManifest();
      wc.send.mockImplementation(send);
      const next = bridge.requestManifest();

      await expect(failed).rejects.toThrow("ipc closed");
      expect(held.requestIds).toHaveLength(1);
      held.answer(held.requestIds[0], [{ id: "a" }]);
      expect(await next).toEqual([{ id: "a" }]);
    });

    it("gives a late joiner its own full deadline", async () => {
      vi.useFakeTimers();
      const wc = makeWebContents(957);
      const held = holdManifests(wc);
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const early = bridge.requestManifest();
      const earlyOutcome = early.then(
        () => "resolved",
        (err: Error) => err.message
      );
      await vi.advanceTimersByTimeAsync(4_900);
      const late = bridge.requestManifest();
      expect(held.requestIds).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(200);
      expect(await earlyOutcome).toBe("Manifest request timed out");

      held.answer(held.requestIds[0], [{ id: "a" }]);
      expect(await late).toEqual([{ id: "a" }]);
      expect(pendingManifests.size).toBe(0);
    });

    it("still times out a late joiner on its own clock", async () => {
      vi.useFakeTimers();
      const wc = makeWebContents(958);
      holdManifests(wc);
      const bridge = bridgeFor({ current: [makeContext({ activeWebContents: wc })] });

      const early = bridge.requestManifest().catch((err: Error) => err.message);
      await vi.advanceTimersByTimeAsync(3_000);
      const late = bridge.requestManifest().catch((err: Error) => err.message);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(await early).toBe("Manifest request timed out");
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await late).toBe("Manifest request timed out");
      expect(pendingManifests.size).toBe(0);
    });

    it("rejects without a request when no view is reachable", async () => {
      const bridge = bridgeFor({ current: [] });
      await expect(bridge.requestManifest()).rejects.toThrow();
      await expect(bridge.requestManifest()).rejects.toThrow();
    });
  });
});

describe("rendererBridge — workspace-bound routing (#11789)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    mockProjectViews.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
    bridge = createRendererBridge(pendingManifests, pendingDispatches, () => null);
    bridge.setupListeners([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function registerView(workspaceId: string, id: number): FakeWebContents {
    const wc = makeWebContents(id);
    mockWebContentsRegistry.set(id, wc);
    mockProjectViews.set(workspaceId, [...(mockProjectViews.get(workspaceId) ?? []), wc]);
    return wc;
  }

  /** Settle whichever dispatch the bridge just sent, as the renderer would. */
  async function settleDispatch(): Promise<void> {
    await flushThaw();
    const [requestId] = [...pendingDispatches.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: pendingDispatches.get(requestId!)!.webContentsId } },
      { requestId, result: { ok: true, result: "done" } }
    );
  }

  it("dispatches to the view that owns the workspace", async () => {
    const wc = registerView("ws-a", 101);
    registerView("ws-b", 202);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await settleDispatch();
    await promise;

    expect(wc.send).toHaveBeenCalledWith(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST,
      expect.objectContaining({ actionId: "terminal.list" })
    );
    expect((mockWebContentsRegistry.get(202) as FakeWebContents).send).not.toHaveBeenCalled();
  });

  it("forwards a supplied origin, and defaults to external without one (#11808)", async () => {
    const wc = registerView("ws-a", 101);

    // Workspace binding is refused for pinned bearers today, so this route only
    // ever sees external sessions — but httpLifecycle threads origin here
    // anyway rather than leaning on the default. That is a forward-compat
    // claim, so it gets asserted rather than just commented.
    const promiseOne = bridge.dispatchActionForWorkspace(
      "ws-a",
      "terminal.list",
      {},
      false,
      "help"
    );
    await settleDispatch();
    await promiseOne;

    const promiseTwo = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await settleDispatch();
    await promiseTwo;

    const origins = wc.send.mock.calls
      .filter(([channel]) => channel === CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST)
      .map(([, payload]) => (payload as { sessionOrigin?: unknown }).sessionOrigin);

    expect(origins).toEqual(["help", "external"]);
  });

  it("follows the workspace to a replacement view rather than dying with the old one", async () => {
    // A WebContents id lives and dies with one view; the workspace id outlives
    // it. Binding to the id would leave the session permanently gone even after
    // its workspace came back — which is why the route re-resolves per call.
    registerView("ws-a", 101);
    mockProjectViews.set("ws-a", []);
    mockWebContentsRegistry.delete(101);

    await expect(
      bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false)
    ).rejects.toBeInstanceOf(WorkspaceBindingError);

    const replacement = registerView("ws-a", 303);
    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await settleDispatch();
    await promise;

    expect(replacement.send).toHaveBeenCalled();
  });

  it("fails closed when the workspace has no live view, never falling back to another", async () => {
    registerView("ws-b", 202);

    await expect(
      bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false)
    ).rejects.toMatchObject({ code: "SESSION_BINDING_GONE", reason: "not-found" });
    expect((mockWebContentsRegistry.get(202) as FakeWebContents).send).not.toHaveBeenCalled();
  });

  it("fails closed when the workspace has more than one live view", async () => {
    // Two views own the workspace, so "the" target is undefined. Guessing here
    // would reintroduce exactly the ambiguity the binding removes.
    registerView("ws-a", 101);
    registerView("ws-a", 102);

    await expect(
      bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false)
    ).rejects.toMatchObject({ code: "SESSION_BINDING_GONE", reason: "ambiguous" });
  });

  it("reports both binding failures as one route-error family", async () => {
    // `sessionServer` narrows on the base class, so both must be caught by it
    // or a workspace failure would surface as an opaque EXECUTION_ERROR.
    await expect(bridge.requestManifestForWorkspace("ws-a")).rejects.toBeInstanceOf(
      McpRouteBindingError
    );
    expect(new SessionBindingError(1)).toBeInstanceOf(McpRouteBindingError);
  });

  it("reads the bound workspace's cached manifest, and nothing when it can't resolve one", async () => {
    registerView("ws-a", 101);
    const promise = bridge.requestManifestForWorkspace("ws-a");
    const [requestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId, manifest: [{ id: "terminal.list" }] }
    );
    await promise;

    expect(bridge.getCachedManifestForWorkspace("ws-a")).toEqual([{ id: "terminal.list" }]);
    // An unresolvable workspace must not silently fall through to the shared
    // cache — that would serve another workspace's tool surface.
    expect(bridge.getCachedManifestForWorkspace("ws-missing")).toBeNull();
  });

  it("resolveWorkspaceBinding refuses unknown and ambiguous workspaces", () => {
    registerView("ws-dup", 101);
    registerView("ws-dup", 102);

    expect(() => bridge.resolveWorkspaceBinding("ws-missing")).toThrow(WorkspaceBindingError);
    expect(() => bridge.resolveWorkspaceBinding("ws-dup")).toThrow(/more than one/);
  });

  it("resolveWorkspaceBinding returns the requested id even with no workspace-ref accessor", () => {
    // `getProjectViewManager` is mocked to null here, so the descriptive fields
    // are unresolvable — losing a label must never cost a working binding.
    registerView("ws-a", 101);
    expect(bridge.resolveWorkspaceBinding("ws-a")).toEqual({ workspaceId: "ws-a" });
  });

  describe("agent-pane dispatch options (#12486)", () => {
    function sentDispatches(wc: FakeWebContents) {
      return wc.send.mock.calls
        .filter(([channel]) => channel === CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST)
        .map(([, payload]) => payload as Record<string, unknown>);
    }

    it("replays the launch context, which an external session never sends", async () => {
      const wc = registerView("ws-a", 101);
      const launchContext = { projectId: "ws-a", activeWorktreeId: "wt-7" };

      const paneCall = bridge.dispatchActionForWorkspace(
        "ws-a",
        "worktree.getCurrent",
        {},
        false,
        "external",
        { contextOverride: launchContext }
      );
      await settleDispatch();
      await paneCall;

      const externalCall = bridge.dispatchActionForWorkspace(
        "ws-a",
        "worktree.getCurrent",
        {},
        false
      );
      await settleDispatch();
      await externalCall;

      const [pane, external] = sentDispatches(wc);
      expect(pane!.context).toEqual(launchContext);
      expect(external!.context).toBeUndefined();
    });

    it("prefers the launch view when its workspace is open in two views", async () => {
      // Without a preference this is `ambiguous` and every call fails. The
      // pane's own view is a named target, not a focus-order guess.
      registerView("ws-a", 101);
      const launchView = registerView("ws-a", 102);

      const promise = bridge.dispatchActionForWorkspace(
        "ws-a",
        "terminal.list",
        {},
        false,
        "external",
        { preferredWebContentsId: 102 }
      );
      await settleDispatch();
      await promise;

      expect(sentDispatches(launchView)).toHaveLength(1);
      expect(sentDispatches(mockWebContentsRegistry.get(101) as FakeWebContents)).toHaveLength(0);
    });

    it("ignores a preferred view that is not one of the workspace's views", async () => {
      // A launch view that now belongs to another workspace — or was never one
      // of this workspace's — must not pull the call across the boundary.
      const own = registerView("ws-a", 101);
      const other = registerView("ws-b", 202);

      const promise = bridge.dispatchActionForWorkspace(
        "ws-a",
        "terminal.list",
        {},
        false,
        "external",
        { preferredWebContentsId: 202 }
      );
      await settleDispatch();
      await promise;

      expect(sentDispatches(own)).toHaveLength(1);
      expect(sentDispatches(other)).toHaveLength(0);
    });

    it("falls back to the workspace's replacement view once the launch view is gone", async () => {
      // Eviction destroys the launch view and a cold start registers a new id.
      // The pane's PTY survived, so its session must too — the preference
      // simply stops matching and the workspace route takes over.
      registerView("ws-a", 101);
      mockProjectViews.set("ws-a", []);
      mockWebContentsRegistry.delete(101);

      await expect(
        bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false, "external", {
          preferredWebContentsId: 101,
        })
      ).rejects.toMatchObject({ code: "SESSION_BINDING_GONE", retriable: true });

      const replacement = registerView("ws-a", 303);
      const promise = bridge.dispatchActionForWorkspace(
        "ws-a",
        "terminal.list",
        {},
        false,
        "external",
        { preferredWebContentsId: 101 }
      );
      await settleDispatch();
      await promise;

      expect(sentDispatches(replacement)).toHaveLength(1);
    });

    it("still fails as ambiguous when the launch view is gone and two views remain", async () => {
      registerView("ws-a", 101);
      registerView("ws-a", 102);

      await expect(
        bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false, "external", {
          preferredWebContentsId: 999,
        })
      ).rejects.toMatchObject({ code: "SESSION_BINDING_GONE", reason: "ambiguous" });
    });

    it("resolves the manifest and its warm cache through the launch view too", async () => {
      registerView("ws-a", 101);
      registerView("ws-a", 102);

      const promise = bridge.requestManifestForWorkspace("ws-a", 102);
      const [requestId] = [...pendingManifests.keys()];
      expect(pendingManifests.get(requestId!)!.webContentsId).toBe(102);
      mockIpcMain.emit(
        CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
        { sender: { id: 102 } },
        { requestId, manifest: [{ id: "terminal.list" }] }
      );
      await promise;

      expect(bridge.getCachedManifestForWorkspace("ws-a", 102)).toEqual([{ id: "terminal.list" }]);
      // Same workspace, no preference: still ambiguous, still no shared cache.
      expect(bridge.getCachedManifestForWorkspace("ws-a")).toBeNull();
    });
  });
});

describe("rendererBridge — thaw and eviction lease for routed operations (#11790)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let leases: WorkspaceViewLeaseRegistry;
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    mockProjectViews.clear();
    vi.mocked(unfreezeWebContents).mockClear();
    vi.mocked(unfreezeWebContents).mockResolvedValue(undefined);
    pendingManifests = new Map();
    pendingDispatches = new Map();
    leases = new WorkspaceViewLeaseRegistry();
    bridge = createRendererBridge(pendingManifests, pendingDispatches, () => null, leases);
    bridge.setupListeners([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function registerView(workspaceId: string, id: number): FakeWebContents {
    const wc = makeWebContents(id);
    mockWebContentsRegistry.set(id, wc);
    mockProjectViews.set(workspaceId, [...(mockProjectViews.get(workspaceId) ?? []), wc]);
    return wc;
  }

  function settlePendingDispatch(webContentsId: number): void {
    const [requestId] = [...pendingDispatches.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: webContentsId } },
      { requestId, result: { ok: true, result: "done" } }
    );
  }

  it("waits for the thaw to RESOLVE before the dispatch IPC, not merely to start", async () => {
    // The whole defect: a CDP-frozen renderer cannot run JS, so the dispatch
    // sits in Mojo unanswered until the 30s bridge deadline. Issuing the thaw
    // and sending in the same turn would not fix it — the send has to be
    // downstream of the thaw completing.
    const wc = registerView("ws-a", 101);
    let completeThaw: () => void = () => {};
    vi.mocked(unfreezeWebContents).mockReturnValue(
      new Promise<void>((resolve) => {
        completeThaw = resolve;
      })
    );

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();

    expect(vi.mocked(unfreezeWebContents)).toHaveBeenCalledWith(wc);
    expect(wc.send).not.toHaveBeenCalled();

    completeThaw();
    await flushThaw();

    expect(wc.send).toHaveBeenCalledWith(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST,
      expect.objectContaining({ actionId: "terminal.list" })
    );

    settlePendingDispatch(101);
    await promise;
  });

  it("sends a routed dispatch and manifest request in the same turn to a view never frozen (#17036)", async () => {
    vi.mocked(isWebContentsFrozen).mockReturnValue(false);
    try {
      const wc = registerView("ws-a", 101);

      const dispatched = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
      const listed = bridge.requestManifestForWorkspace("ws-a");

      expect(vi.mocked(unfreezeWebContents)).not.toHaveBeenCalled();
      expect(wc.send).toHaveBeenCalledWith(
        CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST,
        expect.objectContaining({ actionId: "terminal.list" })
      );
      expect(wc.send).toHaveBeenCalledWith(
        CHANNELS.MCP_SERVER_GET_MANIFEST_REQUEST,
        expect.objectContaining({ requestId: expect.any(String) })
      );

      settlePendingDispatch(101);
      const [requestId] = [...pendingManifests.keys()];
      mockIpcMain.emit(
        CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
        { sender: { id: 101 } },
        { requestId, manifest: [] }
      );
      await Promise.all([dispatched, listed]);
    } finally {
      vi.mocked(isWebContentsFrozen).mockReturnValue(true);
    }
  });

  it("thaws a pinned view too — a help session's view is an ordinary cached view", async () => {
    const wc = makeWebContents(505);
    mockWebContentsRegistry.set(505, wc);

    const promise = bridge.dispatchActionForWebContents(505, "actions.list", {}, false);
    await flushThaw();

    expect(vi.mocked(unfreezeWebContents)).toHaveBeenCalledWith(wc);

    settlePendingDispatch(505);
    await promise;
  });

  it("thaws before the manifest IPC as well — tools/list has the shorter deadline", async () => {
    const wc = registerView("ws-a", 101);

    const promise = bridge.requestManifestForWorkspace("ws-a");
    await flushThaw();

    expect(vi.mocked(unfreezeWebContents)).toHaveBeenCalledWith(wc);

    const [requestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId, manifest: [] }
    );
    await promise;
  });

  it("does not thaw or lease the unpinned focused-window path, even with a live target", async () => {
    // That path resolves the ACTIVE view, which is never frozen and never an
    // eviction candidate. Thawing it would spend a CDP round trip per tool
    // call for nothing. The target must actually resolve, or an implementation
    // that thaws every resolved active view would pass this too.
    const activeWc = makeWebContents(707);
    const registryBridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () =>
        ({
          focusOrder: () => [
            {
              browserWindow: { isDestroyed: () => false },
              services: {
                projectViewManager: { getActiveView: () => ({ webContents: activeWc }) },
              },
            },
          ],
        }) as never,
      leases
    );
    registryBridge.setupListeners([]);

    const promise = registryBridge.dispatchAction("actions.list", {}, false);
    await flushThaw();

    expect(activeWc.send).toHaveBeenCalled();
    expect(vi.mocked(unfreezeWebContents)).not.toHaveBeenCalled();
    expect(leases.has(707)).toBe(false);

    settlePendingDispatch(707);
    await promise;
  });

  it("holds a lease for the life of the dispatch and releases it on the response", async () => {
    registerView("ws-a", 101);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    // Taken synchronously, before the thaw round trip — an eviction pass
    // landing inside that window would otherwise destroy the view we just
    // resolved.
    expect(leases.has(101)).toBe(true);

    await flushThaw();
    expect(leases.has(101)).toBe(true);

    settlePendingDispatch(101);
    await promise;

    expect(leases.has(101)).toBe(false);
  });

  it("releases the lease when the dispatch times out", async () => {
    vi.useFakeTimers();
    registerView("ws-a", 101);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const assertion = expect(promise).rejects.toThrow(/Action dispatch timed out/);
    expect(leases.has(101)).toBe(true);

    await vi.advanceTimersByTimeAsync(31_000);
    await assertion;

    // A leaked lease would pin the view for the rest of the session, quietly
    // recreating the permanent eviction floor this design avoids.
    expect(leases.has(101)).toBe(false);
  });

  it("names the unreachable workspace in the timeout message", async () => {
    vi.useFakeTimers();
    registerView("ws-a", 101);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const assertion = expect(promise).rejects.toThrow(
      /Action dispatch timed out: terminal\.list.*workspace ws-a.*30s/
    );
    await vi.advanceTimersByTimeAsync(31_000);
    await assertion;
  });

  it("releases the lease when the view is destroyed mid-dispatch", async () => {
    const wc = registerView("ws-a", 101);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    expect(leases.has(101)).toBe(true);

    wc.triggerDestroyed();

    await expect(promise).rejects.toBeInstanceOf(WorkspaceBindingError);
    expect(leases.has(101)).toBe(false);
  });

  it("reports a view destroyed mid-dispatch as a workspace route loss, not a dead pin", async () => {
    // "Do not retry" is right for a help session whose window closed, and wrong
    // for a workspace binding: the workspace id outlives the view, so reopening
    // it makes the very same call work.
    const wc = registerView("ws-a", 101);
    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    wc.triggerDestroyed();

    await expect(promise).rejects.toMatchObject({
      code: "SESSION_BINDING_GONE",
      reason: "not-found",
    });
    await expect(promise).rejects.toThrow(/Reopen that workspace and retry/);
  });

  it("reports a workspace manifest fetch destroyed mid-flight as a workspace route loss", async () => {
    const wc = registerView("ws-a", 101);
    const promise = bridge.requestManifestForWorkspace("ws-a");
    wc.triggerDestroyed();

    await expect(promise).rejects.toBeInstanceOf(WorkspaceBindingError);
    await expect(promise).rejects.toThrow(/Reopen that workspace and retry/);
  });

  it("releases the lease when the send throws", async () => {
    const wc = registerView("ws-a", 101);
    wc.send.mockImplementation(() => {
      throw new Error("send blew up");
    });

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    // `normalizeError` passes a real Error straight through, so the renderer's
    // own failure is what surfaces — the fallback text is for non-Error throws.
    await expect(promise).rejects.toThrow(/send blew up/);
    expect(leases.has(101)).toBe(false);
  });

  it("keeps the view leased until the last of several concurrent dispatches settles", async () => {
    registerView("ws-a", 101);

    const first = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const second = bridge.dispatchActionForWorkspace("ws-a", "worktree.list", {}, false);
    await flushThaw();

    const [firstId, secondId] = [...pendingDispatches.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 101 } },
      { requestId: firstId, result: { ok: true, result: "one" } }
    );
    await first;
    expect(leases.has(101)).toBe(true);

    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 101 } },
      { requestId: secondId, result: { ok: true, result: "two" } }
    );
    await second;
    expect(leases.has(101)).toBe(false);
  });

  it("takes no lease when the target cannot be resolved at all", async () => {
    await expect(
      bridge.dispatchActionForWorkspace("ws-missing", "terminal.list", {}, false)
    ).rejects.toBeInstanceOf(WorkspaceBindingError);
    expect(vi.mocked(unfreezeWebContents)).not.toHaveBeenCalled();
  });

  it("does not send after a deadline that fired while the thaw was outstanding", async () => {
    vi.useFakeTimers();
    const wc = registerView("ws-a", 101);
    // A thaw that never settles until we let it — the window in which the
    // request can time out underneath.
    let releaseThaw: () => void = () => {};
    vi.mocked(unfreezeWebContents).mockReturnValue(
      new Promise<void>((resolve) => {
        releaseThaw = resolve;
      })
    );

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const assertion = expect(promise).rejects.toThrow(/Action dispatch timed out/);
    await vi.advanceTimersByTimeAsync(31_000);
    await assertion;

    releaseThaw();
    await vi.advanceTimersByTimeAsync(0);

    // Sending now would emit an IPC for a requestId nothing is waiting on.
    expect(wc.send).not.toHaveBeenCalled();
    expect(leases.has(101)).toBe(false);
  });

  it("still sends when the thaw itself fails — a hiccup must not guarantee a timeout", async () => {
    const wc = registerView("ws-a", 101);
    vi.mocked(unfreezeWebContents).mockRejectedValue(new Error("CDP exploded"));

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();

    expect(wc.send).toHaveBeenCalled();

    settlePendingDispatch(101);
    await promise;
  });

  it("still dispatches when built without a lease registry, taking no lease", async () => {
    // Differential against the leased bridge on the same workspace, so the
    // "no lease" half is pinned to the missing registry rather than being
    // trivially true of an object nothing writes to.
    const wc = registerView("ws-bare", 909);

    const leasedRun = bridge.dispatchActionForWorkspace("ws-bare", "terminal.list", {}, false);
    await flushThaw();
    expect(leases.has(909)).toBe(true);
    settlePendingDispatch(909);
    await leasedRun;
    expect(leases.has(909)).toBe(false);

    const bare = createRendererBridge(pendingManifests, pendingDispatches, () => null);
    bare.setupListeners([]);
    wc.send.mockClear();

    const bareRun = bare.dispatchActionForWorkspace("ws-bare", "terminal.list", {}, false);
    await flushThaw();

    // Same call, same target, no registry: dispatch still works and the thaw
    // still happens — only the lease is absent.
    expect(wc.send).toHaveBeenCalled();
    expect(vi.mocked(unfreezeWebContents)).toHaveBeenCalledWith(wc);
    expect(leases.has(909)).toBe(false);

    settlePendingDispatch(909);
    await bareRun;
  });

  it("keeps the lease when a spoofed sender answers, and releases it on the real response", async () => {
    // The mismatch branch deliberately leaves the pending entry alone so the
    // legitimate renderer can still answer. Releasing the lease there would let
    // any wrong-sender message expose the view mid-call.
    const wc = registerView("ws-a", 101);
    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();

    const [requestId] = [...pendingDispatches.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: 999 } },
      { requestId, result: { ok: true, result: "spoofed" } }
    );

    expect(leases.has(101)).toBe(true);
    expect(pendingDispatches.has(requestId)).toBe(true);

    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: wc.id } },
      { requestId, result: { ok: true, result: "real" } }
    );
    const envelope = await promise;

    expect(envelope.result).toEqual({ ok: true, result: "real" });
    expect(leases.has(101)).toBe(false);
  });

  it("releases the lease when server teardown rejects the pending request", async () => {
    // What HttpLifecycle does on stop and on unexpected close: it reaches into
    // the pending maps and settles them itself, so the release has to ride the
    // pending entry's own cleanup rather than the bridge's normal paths.
    registerView("ws-a", 101);
    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const assertion = expect(promise).rejects.toThrow(/MCP server stopped/);
    expect(leases.has(101)).toBe(true);

    for (const [id, pending] of pendingDispatches) {
      clearTimeout(pending.timer);
      pending.destroyedCleanup?.();
      pending.reject(new Error("MCP server stopped"));
      pendingDispatches.delete(id);
    }
    await assertion;

    expect(leases.has(101)).toBe(false);
  });

  it("holds and releases a lease around a workspace manifest fetch", async () => {
    registerView("ws-a", 101);

    const promise = bridge.requestManifestForWorkspace("ws-a");
    expect(leases.has(101)).toBe(true);
    await flushThaw();

    const [requestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId, manifest: [] }
    );
    await promise;

    expect(leases.has(101)).toBe(false);
  });

  it("releases the manifest lease when the 5s deadline fires", async () => {
    vi.useFakeTimers();
    registerView("ws-a", 101);

    const promise = bridge.requestManifestForWorkspace("ws-a");
    const assertion = expect(promise).rejects.toThrow(/Manifest request timed out/);
    expect(leases.has(101)).toBe(true);

    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;

    expect(leases.has(101)).toBe(false);
  });

  it("releases the manifest lease when the view is destroyed mid-fetch", async () => {
    const wc = registerView("ws-a", 101);

    const promise = bridge.requestManifestForWorkspace("ws-a");
    expect(leases.has(101)).toBe(true);
    wc.triggerDestroyed();

    await expect(promise).rejects.toBeInstanceOf(WorkspaceBindingError);
    expect(leases.has(101)).toBe(false);
  });

  it("coalesced manifest callers share one lease, released once the shared fetch settles", async () => {
    // Singleflight: the lease covers the fetch, not the caller, so a joiner
    // must neither add a second reference nor be left unprotected.
    registerView("ws-a", 101);

    const first = bridge.requestManifestForWorkspace("ws-a");
    const second = bridge.requestManifestForWorkspace("ws-a");
    await flushThaw();

    expect(pendingManifests.size).toBe(1);
    expect(leases.has(101)).toBe(true);

    const [requestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId, manifest: [{ id: "terminal.list" }] }
    );
    await Promise.all([first, second]);

    expect(leases.has(101)).toBe(false);
  });

  it("releases the manifest lease even when clearCache drops the singleflight mid-fetch", async () => {
    registerView("ws-a", 101);

    const promise = bridge.requestManifestForWorkspace("ws-a");
    await flushThaw();
    // Drops the inflight/cache bookkeeping but not the pending request itself.
    bridge.clearCache();

    const [requestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId, manifest: [] }
    );
    await promise;

    expect(leases.has(101)).toBe(false);
  });
});

describe("rendererBridge — worktree port for a cached routed view (#13348)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let leases: WorkspaceViewLeaseRegistry;
  let worktreePort: {
    prepare: Mock<RoutedViewWorktreePort["prepare"]>;
    release: Mock<RoutedViewWorktreePort["release"]>;
  };
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    mockProjectViews.clear();
    vi.mocked(unfreezeWebContents).mockClear();
    vi.mocked(unfreezeWebContents).mockResolvedValue(undefined);
    pendingManifests = new Map();
    pendingDispatches = new Map();
    leases = new WorkspaceViewLeaseRegistry();
    worktreePort = {
      prepare: vi.fn<RoutedViewWorktreePort["prepare"]>().mockResolvedValue(true),
      release: vi.fn<RoutedViewWorktreePort["release"]>(),
    };
    bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => null,
      leases,
      worktreePort
    );
    bridge.setupListeners([]);
  });

  function registerView(workspaceId: string, id: number): FakeWebContents {
    const wc = makeWebContents(id);
    mockWebContentsRegistry.set(id, wc);
    mockProjectViews.set(workspaceId, [...(mockProjectViews.get(workspaceId) ?? []), wc]);
    return wc;
  }

  function settleDispatch(webContentsId: number, requestId: string): void {
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
      { sender: { id: webContentsId } },
      { requestId, result: { ok: true, result: "done" } }
    );
  }

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("sends the dispatch only after the thawed view's worktree port is ready", async () => {
    // The incident: the action ran against a store whose port closed when the
    // view was cached, so a worktree created moments earlier was "not found".
    const wc = registerView("ws-a", 101);
    const thaw = deferred<void>();
    vi.mocked(unfreezeWebContents).mockReturnValue(thaw.promise);
    const ready = deferred<boolean>();
    worktreePort.prepare.mockReturnValue(ready.promise);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "agent.launch", {}, false);
    await flushThaw();
    // Not before the thaw: a frozen renderer cannot confirm a port.
    expect(worktreePort.prepare).not.toHaveBeenCalled();

    thaw.resolve();
    await flushThaw();
    expect(worktreePort.prepare).toHaveBeenCalledWith(wc, undefined);
    expect(wc.send).not.toHaveBeenCalled();

    ready.resolve(true);
    await flushThaw();
    expect(wc.send).toHaveBeenCalledWith(
      CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST,
      expect.objectContaining({ actionId: "agent.launch" })
    );

    settleDispatch(101, [...pendingDispatches.keys()][0]);
    await promise;
  });

  it.each([
    ["could not be restored", () => Promise.resolve(false)],
    ["rejected", () => Promise.reject(new Error("broker gone"))],
    [
      "threw synchronously",
      () => {
        throw new Error("broker gone");
      },
    ],
  ])("still dispatches when the port %s", async (_label, outcome) => {
    // Most actions never read the worktree store; refusing them over a port
    // they do not need would turn a degraded view into a dead one.
    const wc = registerView("ws-a", 101);
    worktreePort.prepare.mockImplementation(outcome);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();

    expect(wc.send).toHaveBeenCalledTimes(1);
    settleDispatch(101, [...pendingDispatches.keys()][0]);
    await promise;
  });

  it("never sends a request that settled while the port was being restored", async () => {
    const wc = registerView("ws-a", 101);
    const ready = deferred<boolean>();
    worktreePort.prepare.mockReturnValue(ready.promise);

    const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();
    expect(worktreePort.prepare).toHaveBeenCalled();

    wc.triggerDestroyed();
    await expect(promise).rejects.toBeInstanceOf(WorkspaceBindingError);

    ready.resolve(true);
    await flushThaw();
    expect(wc.send).not.toHaveBeenCalled();
  });

  it("releases the port, and never sends, when the deadline passes while it is restored", async () => {
    vi.useFakeTimers();
    try {
      const wc = registerView("ws-a", 101);
      const ready = deferred<boolean>();
      worktreePort.prepare.mockReturnValue(ready.promise);

      const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
      const outcome = promise.catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(0);
      expect(worktreePort.prepare).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS);
      expect(await outcome).toBeInstanceOf(Error);
      expect(pendingDispatches.size).toBe(0);
      expect(leases.has(101)).toBe(false);
      expect(worktreePort.release).toHaveBeenCalledWith(101);

      ready.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(wc.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers the caller even when closing the port throws", async () => {
    registerView("ws-a", 101);
    worktreePort.release.mockImplementation(() => {
      throw new Error("broker gone");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const promise = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
      await flushThaw();
      settleDispatch(101, [...pendingDispatches.keys()][0]);

      await expect(promise).resolves.toMatchObject({ result: { ok: true } });
      expect(leases.has(101)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("manages no port without a lease registry to say when the view is idle", async () => {
    const wc = registerView("ws-a", 101);
    const unleased = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => null,
      undefined,
      worktreePort
    );
    unleased.setupListeners([]);

    const promise = unleased.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    await flushThaw();
    expect(wc.send).toHaveBeenCalledTimes(1);
    settleDispatch(101, [...pendingDispatches.keys()][0]);
    await promise;

    expect(worktreePort.prepare).not.toHaveBeenCalled();
    expect(worktreePort.release).not.toHaveBeenCalled();
  });

  it("closes the port only when the view's last routed request settles", async () => {
    registerView("ws-a", 101);

    const first = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const second = bridge.dispatchActionForWorkspace("ws-a", "worktree.list", {}, false);
    await flushThaw();
    const [firstId, secondId] = [...pendingDispatches.keys()];

    settleDispatch(101, firstId);
    await first;
    // The second request is still reading the store this port feeds.
    expect(worktreePort.release).not.toHaveBeenCalled();

    settleDispatch(101, secondId);
    await second;
    expect(worktreePort.release).toHaveBeenCalledTimes(1);
    expect(worktreePort.release).toHaveBeenCalledWith(101);
  });

  it("restores nothing for a manifest request, but counts it toward the last release", async () => {
    // tools/list reads the action registry, not the worktree store. It can
    // still be the last request out after a dispatch restored the port.
    registerView("ws-a", 101);

    const dispatch = bridge.dispatchActionForWorkspace("ws-a", "terminal.list", {}, false);
    const manifest = bridge.requestManifestForWorkspace("ws-a");
    await flushThaw();
    expect(worktreePort.prepare).toHaveBeenCalledTimes(1);

    settleDispatch(101, [...pendingDispatches.keys()][0]);
    await dispatch;
    expect(worktreePort.release).not.toHaveBeenCalled();

    const [manifestId] = [...pendingManifests.keys()];
    mockIpcMain.emit(
      CHANNELS.MCP_SERVER_GET_MANIFEST_RESPONSE,
      { sender: { id: 101 } },
      { requestId: manifestId, manifest: [] }
    );
    await manifest;
    expect(worktreePort.release).toHaveBeenCalledWith(101);
  });

  it("leaves the unpinned focused-window path alone", async () => {
    // The active view's port belongs to activation, and it is never cached.
    const activeWc = makeWebContents(707);
    const registryBridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () =>
        ({
          focusOrder: () => [
            {
              browserWindow: { isDestroyed: () => false },
              services: {
                projectViewManager: { getActiveView: () => ({ webContents: activeWc }) },
              },
            },
          ],
        }) as never,
      leases,
      worktreePort
    );
    registryBridge.setupListeners([]);

    const promise = registryBridge.dispatchAction("actions.list", {}, false);
    await flushThaw();
    settleDispatch(707, [...pendingDispatches.keys()][0]);
    await promise;

    expect(worktreePort.prepare).not.toHaveBeenCalled();
    expect(worktreePort.release).not.toHaveBeenCalled();
  });
});

describe("binding error retriability (#12082)", () => {
  it("cannot answer retriability from the code alone", () => {
    // The premise the instance-level flag exists for. Both failures report the
    // same code and need opposite answers, so anything keyed on the code —
    // `RETRIABLE_ERROR_CODES` included — is structurally unable to tell them
    // apart, and adding the code to that set would have made a destroyed pin
    // retriable too.
    expect(new WorkspaceBindingError("ws", "not-found").code).toBe(new SessionBindingError(7).code);
    expect(RETRIABLE_ERROR_CODES.has(new SessionBindingError(7).code)).toBe(false);
  });

  it.each([
    ["a workspace with no live view", () => new WorkspaceBindingError("ws", "not-found"), true],
    ["a workspace open in two views", () => new WorkspaceBindingError("ws", "ambiguous"), true],
    ["a destroyed pinned view", () => new SessionBindingError(7), false],
  ])("reports %s on the wire", (_label, make, retriable) => {
    // Asserted through `buildMcpErrorPayload` rather than off the class field:
    // what matters is the value a client actually receives, and the payload
    // builder is where a code-keyed default could still override it.
    const err = make();
    expect(
      buildMcpErrorPayload({ code: err.code, message: err.message, retriable: err.retriable })
        .retriable
    ).toBe(retriable);
  });
});

describe("rendererBridge — reveal routing and window raise (#12315)", () => {
  let pendingManifests: Map<string, PendingRequest<ActionManifestEntry[]>>;
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  /** Every raise call across every window, in the order they happened. */
  let raiseLog: string[];

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    mockProjectViews.clear();
    mockWindowForWebContents.clear();
    pendingManifests = new Map();
    pendingDispatches = new Map();
    raiseLog = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  interface FakeWindow {
    id: number;
    isDestroyed: () => boolean;
    isMinimized: () => boolean;
    restore: ReturnType<typeof vi.fn>;
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    /** Test-only: model the window going away mid-dispatch. */
    markDestroyed: () => void;
  }

  function makeWindow(
    id: number,
    options: { destroyed?: boolean; minimized?: boolean; showThrows?: boolean } = {}
  ): FakeWindow {
    let destroyed = options.destroyed === true;
    return {
      id,
      isDestroyed: () => destroyed,
      isMinimized: () => options.minimized === true,
      restore: vi.fn(() => {
        raiseLog.push(`${id}:restore`);
      }),
      show: vi.fn(() => {
        raiseLog.push(`${id}:show`);
        if (options.showThrows) throw new Error("window gone");
      }),
      focus: vi.fn(() => {
        raiseLog.push(`${id}:focus`);
      }),
      markDestroyed: () => {
        destroyed = true;
      },
    };
  }

  /**
   * Registry double for both halves of a reveal: `getByWindowId` is the
   * holder → active-view hop, `focusOrder` is the no-holder fallback. They
   * read the same mutable list, so a test can move focus mid-dispatch.
   */
  function makeRegistry(entriesRef: {
    current: Array<{ window: FakeWindow; activeWebContents: FakeWebContents | null }>;
  }) {
    const contexts = () =>
      entriesRef.current.map(({ window, activeWebContents }) => ({
        windowId: window.id,
        browserWindow: window,
        services: {
          projectViewManager: {
            getActiveView: () => (activeWebContents ? { webContents: activeWebContents } : null),
          },
        },
      }));
    return {
      all: () => contexts(),
      focusOrder: () => contexts(),
      getByWindowId: (id: number) => contexts().find((ctx) => ctx.windowId === id),
      getByWebContentsId: () => undefined,
    };
  }

  /** Makes `wc` reachable to the pinned dispatch route, and to the window lookup. */
  function register(wc: FakeWebContents, win?: FakeWindow): void {
    mockWebContentsRegistry.set(wc.id, wc);
    if (win) mockWindowForWebContents.set(wc.id, win);
  }

  /** Answers a dispatch request as `wc`, optionally after a mid-flight change. */
  function respondWith(
    wc: FakeWebContents,
    result: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } },
    beforeRespond?: () => void
  ): void {
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      queueMicrotask(() => {
        beforeRespond?.();
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: wc.id } },
          { requestId: payload.requestId, result }
        );
      });
    });
  }

  function makeBridge(registry: ReturnType<typeof makeRegistry>) {
    const bridge = createRendererBridge(
      pendingManifests,
      pendingDispatches,
      () => registry as never
    );
    bridge.setupListeners([]);
    return bridge;
  }

  it("runs the reveal in the holder window's active view, not in the holder", async () => {
    const holder = makeWebContents(3001);
    const active = makeWebContents(3002);
    const elsewhere = makeWebContents(3003);
    const holderWindow = makeWindow(1);
    const otherWindow = makeWindow(2);
    register(holder, holderWindow);
    register(active, holderWindow);
    register(elsewhere, otherWindow);
    respondWith(active, { ok: true, result: "opened" });
    // The workspace's own view is cached in window 1, which currently shows a
    // different project; window 2 is the focused one.
    mockProjectViews.set("ws-owned", [holder]);
    const entries = {
      current: [
        { window: otherWindow, activeWebContents: elsewhere },
        { window: holderWindow, activeWebContents: active },
      ],
    };
    const bridge = makeBridge(makeRegistry(entries));

    const { envelope, raised } = await bridge.revealOwnedRun(
      "ws-owned",
      "pilot.openRun",
      { runId: "t1" },
      false,
      "help"
    );

    expect(active.send).toHaveBeenCalledTimes(1);
    expect(holder.send).not.toHaveBeenCalled();
    expect(elsewhere.send).not.toHaveBeenCalled();
    expect(envelope.result).toEqual({ ok: true, result: "opened" });
    expect(raised).toBe(true);
    expect(raiseLog).toEqual(["1:show", "1:focus"]);
    expect(otherWindow.show).not.toHaveBeenCalled();
    // Provenance survives the reveal route — an external client's call must not
    // reach the renderer stamped as the assistant's.
    expect(active.send.mock.calls[0][1]).toMatchObject({ sessionOrigin: "help" });
  });

  it("reveals through an agent pane's launch view when its workspace is open in two windows (#12486)", async () => {
    // The pane's runs live in the view it dispatches into — its launch view —
    // so the reveal must switch that window, not the first holder's.
    const firstHolder = makeWebContents(3101);
    const launchView = makeWebContents(3102);
    const firstWindow = makeWindow(1);
    const launchWindow = makeWindow(2);
    register(firstHolder, firstWindow);
    register(launchView, launchWindow);
    respondWith(launchView, { ok: true, result: "opened" });
    mockProjectViews.set("ws-owned", [firstHolder, launchView]);
    const entries = {
      current: [
        { window: firstWindow, activeWebContents: firstHolder },
        { window: launchWindow, activeWebContents: launchView },
      ],
    };
    const bridge = makeBridge(makeRegistry(entries));

    const { raised } = await bridge.revealOwnedRun(
      "ws-owned",
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external",
      3102
    );

    expect(launchView.send).toHaveBeenCalledTimes(1);
    expect(firstHolder.send).not.toHaveBeenCalled();
    expect(raised).toBe(true);
    expect(raiseLog).toEqual(["2:show", "2:focus"]);
  });

  it.each([
    ["no workspace at all", undefined],
    ["a workspace no view holds", "ws-nowhere"],
  ])("falls back to the active view for %s", async (_label, workspaceId) => {
    const active = makeWebContents(3011);
    const win = makeWindow(1);
    register(active, win);
    respondWith(active, { ok: true, result: "opened" });
    const bridge = makeBridge(
      makeRegistry({ current: [{ window: win, activeWebContents: active }] })
    );

    const { raised } = await bridge.revealOwnedRun(
      workspaceId,
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(active.send).toHaveBeenCalledTimes(1);
    expect(raised).toBe(true);
  });

  it("skips holders whose window is gone or unknown and takes the next live one", async () => {
    const orphanHolder = makeWebContents(3021);
    const deadHolder = makeWebContents(3022);
    const liveHolder = makeWebContents(3023);
    const active = makeWebContents(3024);
    const deadWindow = makeWindow(1, { destroyed: true });
    const liveWindow = makeWindow(2);
    // No window mapping at all for the first holder.
    register(orphanHolder);
    register(deadHolder, deadWindow);
    register(liveHolder, liveWindow);
    register(active, liveWindow);
    respondWith(active, { ok: true, result: "opened" });
    mockProjectViews.set("ws-owned", [orphanHolder, deadHolder, liveHolder]);
    const bridge = makeBridge(
      makeRegistry({
        current: [
          { window: deadWindow, activeWebContents: null },
          { window: liveWindow, activeWebContents: active },
        ],
      })
    );

    const { raised } = await bridge.revealOwnedRun(
      "ws-owned",
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(active.send).toHaveBeenCalledTimes(1);
    expect(raised).toBe(true);
    expect(raiseLog).toEqual(["2:show", "2:focus"]);
  });

  it("skips a holder whose window shows no project view", async () => {
    const emptyHolder = makeWebContents(3031);
    const liveHolder = makeWebContents(3032);
    const active = makeWebContents(3033);
    const emptyWindow = makeWindow(1);
    const liveWindow = makeWindow(2);
    register(emptyHolder, emptyWindow);
    register(liveHolder, liveWindow);
    register(active, liveWindow);
    respondWith(active, { ok: true, result: "opened" });
    mockProjectViews.set("ws-owned", [emptyHolder, liveHolder]);
    const bridge = makeBridge(
      makeRegistry({
        current: [
          { window: emptyWindow, activeWebContents: null },
          { window: liveWindow, activeWebContents: active },
        ],
      })
    );

    await bridge.revealOwnedRun("ws-owned", "pilot.openRun", { runId: "t1" }, false, "external");

    expect(active.send).toHaveBeenCalledTimes(1);
  });

  it("raises the window it dispatched into, not the one focused when the dispatch returned", async () => {
    const holder = makeWebContents(3041);
    const active = makeWebContents(3042);
    const latecomer = makeWebContents(3043);
    const revealWindow = makeWindow(1);
    const stolenFocusWindow = makeWindow(2);
    register(holder, revealWindow);
    register(active, revealWindow);
    register(latecomer, stolenFocusWindow);
    mockProjectViews.set("ws-owned", [holder]);
    const entries = {
      current: [
        { window: revealWindow, activeWebContents: active },
        { window: stolenFocusWindow, activeWebContents: latecomer },
      ],
    };
    // The user focuses the other window, and the workspace's holder moves with
    // it, while the switch is in flight. Re-resolving after the await would
    // raise window 2 and report a reveal that never happened there.
    respondWith(active, { ok: true, result: "opened" }, () => {
      entries.current = [entries.current[1], entries.current[0]];
      mockProjectViews.set("ws-owned", [latecomer]);
    });
    const bridge = makeBridge(makeRegistry(entries));

    const { raised } = await bridge.revealOwnedRun(
      "ws-owned",
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(raised).toBe(true);
    expect(raiseLog).toEqual(["1:show", "1:focus"]);
    expect(stolenFocusWindow.show).not.toHaveBeenCalled();
  });

  it("leaves every window alone when the dispatch itself failed", async () => {
    const active = makeWebContents(3051);
    const win = makeWindow(1);
    register(active, win);
    respondWith(active, {
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "run is gone" },
    });
    const bridge = makeBridge(
      makeRegistry({ current: [{ window: win, activeWebContents: active }] })
    );

    const { envelope, raised } = await bridge.revealOwnedRun(
      undefined,
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(envelope.result.ok).toBe(false);
    expect(raised).toBe(false);
    expect(raiseLog).toEqual([]);
  });

  it("reports raised:false when the window it switched is gone by the time it returns", async () => {
    const active = makeWebContents(3061);
    const win = makeWindow(1);
    register(active, win);
    respondWith(active, { ok: true, result: "opened" }, () => win.markDestroyed());
    const bridge = makeBridge(
      makeRegistry({ current: [{ window: win, activeWebContents: active }] })
    );

    const { envelope, raised } = await bridge.revealOwnedRun(
      undefined,
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(envelope.result.ok).toBe(true);
    expect(raised).toBe(false);
    expect(raiseLog).toEqual([]);
  });

  it("reports raised:false when raising throws, without failing the dispatch", async () => {
    const active = makeWebContents(3071);
    const win = makeWindow(1, { showThrows: true });
    register(active, win);
    respondWith(active, { ok: true, result: "opened" });
    const bridge = makeBridge(
      makeRegistry({ current: [{ window: win, activeWebContents: active }] })
    );

    const { envelope, raised } = await bridge.revealOwnedRun(
      undefined,
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(envelope.result.ok).toBe(true);
    expect(raised).toBe(false);
    expect(win.focus).not.toHaveBeenCalled();
  });

  it("restores a minimized window before showing and focusing it", async () => {
    const active = makeWebContents(3081);
    const win = makeWindow(1, { minimized: true });
    register(active, win);
    respondWith(active, { ok: true, result: "opened" });
    const bridge = makeBridge(
      makeRegistry({ current: [{ window: win, activeWebContents: active }] })
    );

    const { raised } = await bridge.revealOwnedRun(
      undefined,
      "pilot.openRun",
      { runId: "t1" },
      false,
      "external"
    );

    expect(raised).toBe(true);
    expect(raiseLog).toEqual(["1:restore", "1:show", "1:focus"]);
  });
});

describe("rendererBridge — terminal in another project (#13120)", () => {
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;

  const inOtherProject = {
    ok: false,
    error: {
      code: "TERMINAL_IN_OTHER_PROJECT",
      message: 'terminal.close: terminal "t1" is not in this project',
      details: {
        actionId: "terminal.close",
        terminalId: "t1",
        projectId: "proj-b",
        viewResident: false,
      },
    },
  };

  function replyWith(wc: FakeWebContents, result: unknown): void {
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel !== CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) return;
      queueMicrotask(() => {
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id: wc.id } },
          { requestId: payload.requestId, result }
        );
      });
    });
  }

  beforeEach(() => {
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingDispatches = new Map();
  });

  it("collapses the code into the ordinary miss for a routed (pinned) session", async () => {
    const wc = makeWebContents(1301);
    mockWebContentsRegistry.set(1301, wc);
    const bridge = createRendererBridge(new Map(), pendingDispatches, () => null);
    bridge.setupListeners([]);
    replyWith(wc, inOtherProject);

    const envelope = await bridge.dispatchActionForWebContents(1301, "terminal.close", {
      terminalId: "t1",
    });

    expect(envelope.result.ok).toBe(false);
    if (envelope.result.ok) return;
    expect(envelope.result.error.code).toBe("EXECUTION_ERROR");
    expect(envelope.result.error.message).toBe(
      'terminal.close: no panel with id "t1" — pass an `id` from the terminal listing.'
    );
    expect(JSON.stringify(envelope.result)).not.toContain("proj-b");
  });

  it("passes the code and its details through for an unrouted session", async () => {
    const wc = makeWebContents(1302);
    const contexts = [
      {
        browserWindow: { isDestroyed: () => false },
        services: {
          projectViewManager: {
            getActiveView: () => ({ webContents: wc }),
            getWorkspaceRefForWebContents: () => null,
          },
        },
      },
    ];
    const registry = {
      all: () => contexts,
      focusOrder: () => contexts,
      getByWebContentsId: (id: number) => (id === wc.id ? contexts[0] : undefined),
    };
    const bridge = createRendererBridge(new Map(), pendingDispatches, () => registry as never);
    bridge.setupListeners([]);
    replyWith(wc, inOtherProject);

    const envelope = await bridge.dispatchAction("terminal.close", { terminalId: "t1" }, false);

    expect(envelope.result).toEqual(inOtherProject);
    // Retrying from the same view cannot reach another project's panel.
    expect(RETRIABLE_ERROR_CODES.has("TERMINAL_IN_OTHER_PROJECT")).toBe(false);
  });
});

describe("rendererBridge — holding a confirm-gated dispatch open (#14989)", () => {
  let pendingDispatches: Map<string, PendingRequest<DispatchEnvelope>>;
  let bridge: ReturnType<typeof createRendererBridge>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockIpcMain.removeAllListeners();
    mockWebContentsRegistry.clear();
    pendingDispatches = new Map();
    bridge = createRendererBridge(new Map(), pendingDispatches, () => null);
    bridge.setupListeners([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function startDispatch(
    id: number,
    approval?: Parameters<typeof bridge.dispatchActionForWebContents>[6]
  ) {
    const wc = makeWebContents(id);
    mockWebContentsRegistry.set(id, wc);
    let requestId = "";
    wc.send.mockImplementation((channel: string, payload: { requestId: string }) => {
      if (channel === CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) requestId = payload.requestId;
    });
    let outcome: DispatchEnvelope | Error | undefined;
    void bridge
      .dispatchActionForWebContents(
        id,
        "worktree.delete",
        {},
        false,
        undefined,
        "external",
        approval
      )
      .then(
        (envelope) => {
          outcome = envelope;
        },
        (err: Error) => {
          outcome = err;
        }
      );
    // A pinned dispatch thaws its view before it sends.
    await vi.advanceTimersByTimeAsync(0);
    return {
      requestId: () => requestId,
      outcome: () => outcome,
      respond: (result: unknown) =>
        mockIpcMain.emit(
          CHANNELS.MCP_SERVER_DISPATCH_ACTION_RESPONSE,
          { sender: { id } },
          { requestId, result, confirmationDecision: "approved" }
        ),
    };
  }

  it("keeps a call open while its prompt waits, then grants a full window once it is shown", async () => {
    const call = await startDispatch(801);
    expect(bridge.holdDispatch(801, call.requestId(), "queued")).toEqual({
      held: true,
      remainingMs: MCP_CONFIRM_QUEUE_HOLD_MS,
    });

    await vi.advanceTimersByTimeAsync(100_000);
    expect(call.outcome()).toBeUndefined();
    expect(bridge.holdDispatch(801, call.requestId(), "shown")).toEqual({
      held: true,
      remainingMs: MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS,
    });

    await vi.advanceTimersByTimeAsync(MCP_CONFIRM_DECISION_MS);
    expect(bridge.holdDispatch(801, call.requestId(), "approved")).toEqual({
      held: true,
      remainingMs: MCP_DISPATCH_TIMEOUT_MS,
    });
    call.respond({ ok: true, result: "deleted" });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.outcome()).toMatchObject({ result: { ok: true, result: "deleted" } });
  });

  it("tells the view the deadline it set, capped by whoever times the call (#15648)", async () => {
    const wc = makeWebContents(820);
    mockWebContentsRegistry.set(820, wc);
    const sent: unknown[] = [];
    wc.send.mockImplementation((channel: string, payload: { dispatchDeadlineAt?: unknown }) => {
      if (channel === CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST) {
        sent.push(payload.dispatchDeadlineAt);
      }
    });
    const startedAt = Date.now();
    const holdUntil = startedAt + 9_000;
    // The first call's view takes 20s to thaw: main's clock ran the whole time.
    vi.mocked(unfreezeWebContents).mockReturnValueOnce(
      new Promise<void>((resolve) => setTimeout(resolve, 20_000))
    );

    const calls = [
      bridge.dispatchActionForWebContents(820, "worktree.delete", {}, false, undefined, "external"),
      bridge.dispatchActionForWebContents(
        820,
        "worktree.delete",
        {},
        false,
        undefined,
        "external",
        { holdUntil }
      ),
    ].map((call) => call.catch((err: unknown) => err));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(sent).toEqual([holdUntil, startedAt + MCP_DISPATCH_TIMEOUT_MS]);
    await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS);
    await Promise.all(calls);
  });

  it("gives an accepted approval the run budget and no more", async () => {
    const call = await startDispatch(808);
    bridge.holdDispatch(808, call.requestId(), "shown");
    await vi.advanceTimersByTimeAsync(MCP_CONFIRM_DECISION_MS);
    bridge.holdDispatch(808, call.requestId(), "approved");

    // Past the shown deadline it replaced, still inside the run.
    await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS - 1);
    expect(call.outcome()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(call.outcome()).toBeInstanceOf(Error);
  });

  it("answers a call whose prompt ran out as the confirmation timeout it is", async () => {
    const call = await startDispatch(802);
    bridge.holdDispatch(802, call.requestId(), "queued");
    bridge.holdDispatch(802, call.requestId(), "shown");

    await vi.advanceTimersByTimeAsync(MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS);

    expect(call.outcome()).toEqual({
      result: {
        ok: false,
        error: { code: "CONFIRMATION_TIMEOUT", message: expect.stringContaining("Nothing ran") },
      },
      confirmationDecision: "timeout",
    });
    expect(pendingDispatches.size).toBe(0);
  });

  it("refuses an approval claimed past the deadline even before its timer has fired", async () => {
    const call = await startDispatch(803);
    bridge.holdDispatch(803, call.requestId(), "shown");

    vi.setSystemTime(Date.now() + MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS);

    expect(bridge.holdDispatch(803, call.requestId(), "approved")).toEqual({ held: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
    // The approval that follows lands on nothing.
    call.respond({ ok: true, result: "deleted" });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
  });

  it("lets only the view it was sent to hold a call", async () => {
    const call = await startDispatch(804);

    expect(bridge.holdDispatch(805, call.requestId(), "queued")).toEqual({ held: false });
    expect(bridge.holdDispatch(804, "not-a-request", "queued")).toEqual({ held: false });

    await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS);
    expect(call.outcome()).toBeInstanceOf(Error);
  });

  it("never renews a phase or moves one back", async () => {
    const call = await startDispatch(806);
    bridge.holdDispatch(806, call.requestId(), "shown");
    await vi.advanceTimersByTimeAsync(60_000);

    const window = MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS;
    expect(bridge.holdDispatch(806, call.requestId(), "shown")).toEqual({
      held: true,
      remainingMs: window - 60_000,
    });
    expect(bridge.holdDispatch(806, call.requestId(), "queued")).toEqual({
      held: true,
      remainingMs: window - 60_000,
    });
  });

  it("holds a host's dispatch no longer than the host's own deadline", async () => {
    const call = await startDispatch(807, { fixedDeadline: true });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(bridge.holdDispatch(807, call.requestId(), "queued")).toEqual({
      held: true,
      remainingMs: MCP_DISPATCH_TIMEOUT_MS - 10_000,
    });
    expect(bridge.holdDispatch(807, call.requestId(), "shown")).toEqual({
      held: true,
      remainingMs: MCP_DISPATCH_TIMEOUT_MS - 10_000,
    });

    await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS - 10_000);
    expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
  });

  describe("inside the budget a host gave it (#15699)", () => {
    // What a Shell holds for a current host: its whole wait, less the trip back.
    const hostHoldUntil = () =>
      Date.now() + MCP_REMOTE_DISPATCH_TIMEOUT_MS - MCP_REMOTE_CONFIRM_MARGIN_MS;

    it("gives a host's dispatch the full windows, so an approval a minute after it shows runs", async () => {
      const call = await startDispatch(811, { holdUntil: hostHoldUntil() });
      expect(bridge.holdDispatch(811, call.requestId(), "queued")).toEqual({
        held: true,
        remainingMs: MCP_CONFIRM_QUEUE_HOLD_MS,
      });

      // Queued behind another prompt for most of its queue hold, then shown.
      await vi.advanceTimersByTimeAsync(100_000);
      expect(bridge.holdDispatch(811, call.requestId(), "shown")).toEqual({
        held: true,
        remainingMs: MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS,
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(call.outcome()).toBeUndefined();
      expect(bridge.holdDispatch(811, call.requestId(), "approved")).toEqual({
        held: true,
        remainingMs: MCP_DISPATCH_TIMEOUT_MS,
      });
      call.respond({ ok: true, result: "deleted" });
      await vi.advanceTimersByTimeAsync(0);
      expect(call.outcome()).toMatchObject({ result: { ok: true, result: "deleted" } });
    });

    it("answers one never shown as the confirmation timeout, inside the host's wait", async () => {
      const holdUntil = hostHoldUntil();
      const call = await startDispatch(812, { holdUntil });
      bridge.holdDispatch(812, call.requestId(), "queued");

      await vi.advanceTimersByTimeAsync(MCP_CONFIRM_QUEUE_HOLD_MS);

      expect(call.outcome()).toEqual({
        result: {
          ok: false,
          error: {
            code: "CONFIRMATION_TIMEOUT",
            message: expect.stringContaining("reached the screen"),
          },
        },
        confirmationDecision: "timeout",
      });
      expect(Date.now()).toBeLessThanOrEqual(holdUntil);
    });

    it("answers one shown at its latest and never answered as the confirmation timeout, inside the host's wait", async () => {
      const holdUntil = hostHoldUntil();
      const call = await startDispatch(813, { holdUntil });
      // Each phase reported as late as it may be: the longest a confirmation holds.
      await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS - 1);
      bridge.holdDispatch(813, call.requestId(), "queued");
      await vi.advanceTimersByTimeAsync(MCP_CONFIRM_QUEUE_HOLD_MS - 1);
      bridge.holdDispatch(813, call.requestId(), "shown");

      await vi.advanceTimersByTimeAsync(MCP_CONFIRM_DECISION_MS + MCP_CONFIRM_HOLD_GRACE_MS);

      expect(call.outcome()).toEqual({
        result: {
          ok: false,
          error: { code: "CONFIRMATION_TIMEOUT", message: expect.stringContaining("Nothing ran") },
        },
        confirmationDecision: "timeout",
      });
      expect(Date.now()).toBeLessThanOrEqual(holdUntil);
    });

    it("never holds a phase past the budget, and refuses an approval after it", async () => {
      const holdUntil = Date.now() + 100_000;
      const call = await startDispatch(814, { holdUntil });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(bridge.holdDispatch(814, call.requestId(), "shown")).toEqual({
        held: true,
        remainingMs: 90_000,
      });

      vi.setSystemTime(holdUntil);
      expect(bridge.holdDispatch(814, call.requestId(), "approved")).toEqual({ held: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
      call.respond({ ok: true, result: "deleted" });
      await vi.advanceTimersByTimeAsync(0);
      expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
    });

    it("gives an approval near the budget's end only what is left of it", async () => {
      const holdUntil = Date.now() + 100_000;
      const call = await startDispatch(815, { holdUntil });
      bridge.holdDispatch(815, call.requestId(), "shown");
      await vi.advanceTimersByTimeAsync(90_000);

      expect(bridge.holdDispatch(815, call.requestId(), "approved")).toEqual({
        held: true,
        remainingMs: 10_000,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(call.outcome()).toBeInstanceOf(Error);
    });

    it("still ends a dispatch that never asks at the plain deadline", async () => {
      const call = await startDispatch(816, { holdUntil: hostHoldUntil() });

      await vi.advanceTimersByTimeAsync(MCP_DISPATCH_TIMEOUT_MS - 1);
      expect(call.outcome()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(call.outcome()).toBeInstanceOf(Error);
    });

    it("ends a dispatch that never reports a phase at a budget shorter than the plain deadline", async () => {
      const call = await startDispatch(819, { holdUntil: Date.now() + 5_000 });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(call.outcome()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(call.outcome()).toBeInstanceOf(Error);
      // Nothing it claims afterwards revives it.
      expect(bridge.holdDispatch(819, call.requestId(), "approved")).toEqual({ held: false });
    });

    it("ends at the budget when it is shorter than the plain deadline", async () => {
      const call = await startDispatch(817, { holdUntil: Date.now() + 5_000 });
      bridge.holdDispatch(817, call.requestId(), "queued");

      await vi.advanceTimersByTimeAsync(5_000);
      expect(call.outcome()).toMatchObject({ confirmationDecision: "timeout" });
    });

    it("sends nothing once the budget has already run out", async () => {
      const wc = makeWebContents(818);
      mockWebContentsRegistry.set(818, wc);

      await expect(
        bridge.dispatchActionForWebContents(
          818,
          "worktree.delete",
          {},
          false,
          undefined,
          "external",
          {
            holdUntil: Date.now(),
          }
        )
      ).rejects.toThrow(/timed out/);
      // Typed as never sent (#18468), so a reader can tell the clock refused it.
      await expect(
        bridge.dispatchActionForWebContents(
          818,
          "worktree.delete",
          {},
          false,
          undefined,
          "external",
          {
            holdUntil: Date.now() - 1,
          }
        )
      ).rejects.toSatisfy(
        (err) => err instanceof DispatchNotSentError && err.code === DISPATCH_NOT_SENT_CODE
      );
      expect(wc.send).not.toHaveBeenCalledWith(
        CHANNELS.MCP_SERVER_DISPATCH_ACTION_REQUEST,
        expect.anything()
      );
      expect(pendingDispatches.size).toBe(0);
    });
  });
});
