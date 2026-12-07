import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MAX_ASSISTANT_SLOTS } from "../../../../shared/config/assistantSlots.js";
import {
  AGENT_DIRECTORY_BYTES_MAX,
  type AgentDirectory,
} from "../../../../shared/types/agentDirectory.js";
import { buildToolError } from "../../../services/mcp-server/shared.js";
import { buildToolCallResult } from "../../../services/mcp-server/toolCallResult.js";
import { decodeValue, encodeValue } from "../../link/encoding.js";
import type { LinkSession } from "../../link/session.js";
import type { MetricsSessionContext } from "../../metrics/hostMetricsHost.js";
import {
  installHostMcpRelay,
  projectRelayResult,
  relayCallerOf,
  THROWAWAY_SHELL_GONE_GRACE_MS,
  type HostMcpRelayDeps,
  type RelayMcpSession,
  type RelayMcpSessionSpec,
} from "../hostMcpRelay.js";
import {
  AssistantLinkMethod,
  MAX_RELAY_NOTICE_STATUS_CALLS,
  MAX_RELAY_RESULT_BYTES,
  ThrowawayCallAnswerSchema,
  ThrowawayCallPayloadSchema,
  type McpCallPayload,
} from "../linkMethods.js";
import type { RelayedNotice } from "../../../services/mcp-server/terminalNotify.js";
import { MAX_CARRIED_DEPTH } from "../mcpRelayExecutor.js";
import { MAX_RELAY_NOTICES_PER_SENDER } from "../relayNoticeOutbox.js";
import { RELAY_MAX_PENDING_CANCELS } from "../relayCallLedger.js";
import { SenderSessions } from "../senderSessions.js";
import type { HostThrowawayExecutor } from "../throwawayRelay.js";

interface FakeLink {
  ctx: MetricsSessionContext;
  call(payload: Partial<McpCallPayload>): Promise<unknown>;
  /** What the Shell asks over the link with any other method. */
  ask(method: string, payload: unknown): Promise<unknown>;
  /** What this host called on the Shell over the link. */
  sent: Array<{ method: string; payload: unknown }>;
}

function fakeLink(sessionId: string): FakeLink {
  const handlers = new Map<string, (payload: unknown) => unknown>();
  const sent: FakeLink["sent"] = [];
  const session = {
    isOpen: true,
    call: async (method: string, payload: unknown) => {
      sent.push({ method, payload });
      return null;
    },
    registerCallHandler: (
      method: string,
      schema: { parse(v: unknown): unknown },
      handler: (p: unknown) => unknown
    ) => {
      handlers.set(method, (payload) => handler(schema.parse(payload)));
    },
  } as unknown as LinkSession;
  return {
    sent,
    ask: async (method, payload) => handlers.get(method)!(payload),
    ctx: {
      session,
      sessionId,
      client: { clientName: "greg-mbp" },
    } as unknown as MetricsSessionContext,
    call: async (payload) =>
      handlers.get(AssistantLinkMethod.MCP_CALL)!({
        helpSessionId: "help-1",
        projectId: "project-1",
        tier: "core",
        callId: "call-1",
        resend: false,
        tool: "terminal.list",
        args: {},
        runMs: 90_000,
        ...payload,
      }),
  };
}

interface FakeMcpSession extends RelayMcpSession {
  spec: RelayMcpSessionSpec;
  closed: boolean;
  calls: Array<{
    tool: string;
    args: Record<string, unknown>;
    timeoutMs: number;
    callId: string;
    signal?: AbortSignal;
  }>;
}

/** The relay over links already attached, each with the sender it proved (null: none). */
function harness(
  links: Array<[sessionId: string, senderId: string | null]>,
  overrides: Partial<HostMcpRelayDeps> = {},
  answer: () => Promise<CallToolResult> = async () => ({ content: [{ type: "text", text: "ok" }] })
) {
  const senders = new SenderSessions();
  const fakes = links.map(([sessionId, senderId]) => {
    const link = fakeLink(sessionId);
    if (senderId !== null) senders.bind(link.ctx.session, senderId);
    return link;
  });
  const opened: FakeMcpSession[] = [];
  let expire: (info: { sessionId: string }) => void = () => {};
  let detach: (info: { sessionId: string }) => void = () => {};
  const sessions = fakes.map((link) => link.ctx);
  let onSession: (ctx: MetricsSessionContext) => void = () => {};
  const relay = installHostMcpRelay(
    {
      sessions,
      onSession: (listener) => {
        onSession = listener;
        return () => {};
      },
      onSessionDetached: (listener) => {
        detach = listener;
        return () => {};
      },
      onSessionExpired: (listener) => {
        expire = listener;
        return () => {};
      },
    },
    {
      senders: () => senders,
      acceptsRemoteControl: () => true,
      hasProject: async () => true,
      openSession: async (spec) => {
        const session: FakeMcpSession = {
          spec,
          closed: false,
          calls: [],
          isOpen: () => !session.closed,
          callTool: async (tool, args, options) => {
            session.calls.push({ tool, args, ...options });
            return answer();
          },
          close: () => {
            session.closed = true;
          },
        };
        opened.push(session);
        return session;
      },
      ...overrides,
    }
  );
  /** A link that attaches later, as a Shell's next session does. */
  const attach = (sessionId: string, senderId: string | null): FakeLink => {
    const link = fakeLink(sessionId);
    if (senderId !== null) senders.bind(link.ctx.session, senderId, sessionId);
    fakes.push(link);
    sessions.push(link.ctx);
    onSession(link.ctx);
    return link;
  };
  return {
    relay,
    opened,
    links: fakes,
    attach,
    // A dropped link leaves the server's sessions, though it may still resume.
    detach: (sessionId: string) => {
      const index = sessions.findIndex((ctx) => ctx.sessionId === sessionId);
      if (index >= 0) sessions.splice(index, 1);
      detach({ sessionId });
    },
    // A link expires once its transport is long gone.
    expire: (sessionId: string) => {
      for (const link of fakes) {
        if (link.ctx.sessionId === sessionId) {
          (link.ctx.session as unknown as { isOpen: boolean }).isOpen = false;
        }
      }
      expire({ sessionId });
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("installHostMcpRelay", () => {
  it("refuses a link session that never proved a sender", async () => {
    const { links, relay } = harness([["link-1", null]]);
    await expect(links[0]!.call({})).rejects.toMatchObject({ code: "PERMISSION" });
    relay.dispose();
  });

  it("runs the tool in a session opened for the sender, help session, project and tier", async () => {
    // A still clock: admitting the call takes none of its run (#15699).
    const { links, opened, relay } = harness([["link-1", "sender-a"]], { now: () => 1_000 });
    const answer = await links[0]!.call({ tool: "terminal.list", args: { owned: true } });

    expect(answer).toEqual({
      status: "done",
      result: { isError: false, structured: null, text: "ok" },
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.spec).toEqual({
      linkSessionId: "link-1",
      senderId: "sender-a",
      helpSessionId: "help-1",
      projectId: "project-1",
      tier: "core",
      shellName: "greg-mbp",
      stillAccepted: expect.any(Function),
      deliverNotices: expect.any(Function),
      requestApproval: expect.any(Function),
    });
    expect(opened[0]!.calls).toEqual([
      {
        tool: "terminal.list",
        args: { owned: true },
        timeoutMs: 90_000,
        callId: "call-1",
        // The call's own stop, which a cancel from its Shell pulls (#17985).
        signal: expect.any(AbortSignal),
      },
    ]);
    relay.dispose();
  });

  it("marks a session opened by GLOBAL_MCP_CALL as the global Assistant's, and MCP_CALL's as not (#14545)", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    const base = {
      helpSessionId: "help-g",
      projectId: "project-1",
      tier: "core",
      callId: "call-g",
      resend: false,
      tool: "terminal.list",
      args: {},
      runMs: 90_000,
    };
    await links[0]!.ask(AssistantLinkMethod.GLOBAL_MCP_CALL, base);
    await links[0]!.call({ helpSessionId: "help-p", callId: "call-p" });

    expect(opened.map((session) => [session.spec.helpSessionId, session.spec.global])).toEqual([
      ["help-g", true],
      ["help-p", undefined],
    ]);
    // The caller the host's MCP server admits each as.
    expect(opened.map((session) => relayCallerOf(session.spec).global)).toEqual([true, undefined]);
    relay.dispose();
  });

  it("admits a CONVERSATION_MCP_CALL as its sender's, naming the conversation and the global mark (#17919)", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    const base = {
      helpSessionId: "help-g",
      projectId: "project-1",
      tier: "core",
      callId: "call-g",
      resend: false,
      tool: "terminal.list",
      args: {},
      runMs: 90_000,
    };
    await links[0]!.ask(AssistantLinkMethod.CONVERSATION_MCP_CALL, {
      ...base,
      conversationId: "conv-1",
      global: true,
    });
    await links[0]!.ask(AssistantLinkMethod.CONVERSATION_MCP_CALL, {
      ...base,
      helpSessionId: "help-p",
      callId: "call-p",
      conversationId: "conv-2",
    });

    expect(
      opened.map((session) => {
        const caller = relayCallerOf(session.spec);
        return [caller.senderId, caller.helpSessionId, caller.conversationId, caller.global];
      })
    ).toEqual([
      ["sender-a", "help-g", "conv-1", true],
      ["sender-a", "help-p", "conv-2", undefined],
    ]);
    // The older methods carry no conversation: their payload check refuses one.
    await expect(
      links[0]!.ask(AssistantLinkMethod.MCP_CALL, { ...base, callId: "c3", conversationId: "x" })
    ).rejects.toThrow();
    expect(opened).toHaveLength(2);
    relay.dispose();
  });

  it("keeps a global and an ordinary session apart under one help session, reusing each (#14545)", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    const send = (global: boolean, callId: string) =>
      global
        ? links[0]!.ask(AssistantLinkMethod.GLOBAL_MCP_CALL, {
            helpSessionId: "help-1",
            projectId: "project-1",
            tier: "core",
            callId,
            resend: false,
            tool: "terminal.list",
            args: {},
            runMs: 90_000,
          })
        : links[0]!.call({ callId });
    await send(false, "c1");
    await send(true, "c2");
    await send(false, "c3");
    await send(true, "c4");

    expect(
      opened.map((session) => [session.spec.global, session.calls.map((call) => call.callId)])
    ).toEqual([
      [undefined, ["c1", "c3"]],
      [true, ["c2", "c4"]],
    ]);
    relay.dispose();
  });

  it("refuses a payload that names itself global, so nothing but the method can (#14545)", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    await expect(links[0]!.call({ global: true } as Partial<McpCallPayload>)).rejects.toThrow();
    expect(opened).toEqual([]);
    relay.dispose();
  });

  it("never runs a call twice when its answer was lost and it is sent again", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    const payload = { callId: "launch-1", tool: "agent.launch", args: { agentId: "claude" } };
    const first = await links[0]!.call(payload);
    const resend = await links[0]!.call({ ...payload, resend: true });

    expect(resend).toEqual(first);
    expect(opened[0]!.calls).toHaveLength(1);
    relay.dispose();
  });

  it("answers unknown for a resend it holds no record of, and conflict for a reused id", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);

    await expect(links[0]!.call({ callId: "lost", resend: true })).resolves.toEqual({
      status: "unknown",
    });
    await links[0]!.call({ callId: "used", args: { a: 1 } });
    await expect(links[0]!.call({ callId: "used", args: { a: 2 } })).resolves.toEqual({
      status: "conflict",
    });
    expect(opened.flatMap((session) => session.calls)).toHaveLength(1);
    relay.dispose();
  });

  it("follows a call across the Shell's links by its sender, not the link it came on", async () => {
    const { links, opened, relay } = harness([
      ["link-1", "sender-a"],
      ["link-2", "sender-a"],
    ]);
    await links[0]!.call({ callId: "launch-1" });
    await links[1]!.call({ callId: "launch-1", resend: true });

    expect(opened.flatMap((session) => session.calls)).toHaveLength(1);
    relay.dispose();
  });

  it("keeps two Shells' call ids apart", async () => {
    const { links, opened, relay } = harness([
      ["link-1", "sender-a"],
      ["link-2", "sender-b"],
    ]);
    await links[0]!.call({ callId: "same" });
    await expect(links[1]!.call({ callId: "same", resend: true })).resolves.toEqual({
      status: "unknown",
    });
    expect(opened.flatMap((session) => session.calls)).toHaveLength(1);
    relay.dispose();
  });

  it("refuses before anything runs while this host's own setting is off", async () => {
    const openSession = vi.fn();
    const { links, relay } = harness([["link-1", "sender-a"]], {
      acceptsRemoteControl: () => false,
      openSession,
    });
    await expect(links[0]!.call({})).resolves.toEqual({ status: "refused", reason: "control-off" });
    expect(openSession).not.toHaveBeenCalled();
    relay.dispose();
  });

  it("refuses a project the host doesn't have, and a server that is off", async () => {
    const missing = harness([["link-1", "sender-a"]], { hasProject: async () => false });
    await expect(missing.links[0]!.call({})).resolves.toEqual({
      status: "refused",
      reason: "no-project",
    });
    missing.relay.dispose();

    const off = harness([["link-1", "sender-a"]], { openSession: async () => null });
    await expect(off.links[0]!.call({})).resolves.toEqual({
      status: "refused",
      reason: "server-off",
    });
    off.relay.dispose();
  });

  it("answers a tool that throws as that tool's error, kept for its resend", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {}, async () => {
      throw new Error("Request timed out");
    });
    const answer = await links[0]!.call({ callId: "slow" });

    expect(answer).toEqual({
      status: "done",
      result: {
        isError: true,
        structured: null,
        text: JSON.stringify({ code: "EXECUTION_ERROR", message: "Request timed out" }),
      },
    });
    await expect(links[0]!.call({ callId: "slow", resend: true })).resolves.toEqual(answer);
    expect(opened[0]!.calls).toHaveLength(1);
    relay.dispose();
  });

  it("keeps one session per principal, project and tier, and closes them all on dispose", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    await links[0]!.call({ callId: "c1" });
    await links[0]!.call({ callId: "c2" });
    await links[0]!.call({ callId: "c3", helpSessionId: "help-2" });
    await links[0]!.call({ callId: "c4", tier: "full" });

    expect(opened).toHaveLength(3);
    expect(opened[0]!.calls).toHaveLength(2);
    relay.dispose();
    expect(opened.every((session) => session.closed)).toBe(true);
  });

  it("closes an unused session once idle, and opens a fresh one for the next call", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {
      now: () => clock,
      idleMs: 1_000,
    });
    await links[0]!.call({ callId: "c1" });
    clock = 5_000;
    vi.advanceTimersByTime(60_000);
    expect(opened[0]!.closed).toBe(true);

    await links[0]!.call({ callId: "c2" });
    expect(opened).toHaveLength(2);
    relay.dispose();
  });

  it("closes a link's sessions once it can't be resumed, after a call still running settles", async () => {
    let finish!: (result: CallToolResult) => void;
    const { links, opened, relay, expire } = harness(
      [["link-1", "sender-a"]],
      {},
      () => new Promise<CallToolResult>((resolve) => (finish = resolve))
    );
    const call = links[0]!.call({ callId: "slow" });
    await vi.waitFor(() => expect(opened[0]?.calls).toHaveLength(1));
    expire("link-1");
    expect(opened[0]!.closed).toBe(false);

    finish({ content: [{ type: "text", text: "done" }] });
    await expect(call).resolves.toMatchObject({ status: "done" });
    expect(opened[0]!.closed).toBe(true);
    relay.dispose();
  });
});

describe("installHostMcpRelay races and retention", () => {
  it("closes a session opened for a link that ended while its call was being admitted", async () => {
    let admit!: (found: boolean) => void;
    const { links, opened, relay, expire } = harness([["link-1", "sender-a"]], {
      hasProject: () => new Promise<boolean>((resolve) => (admit = resolve)),
    });
    const call = links[0]!.call({ callId: "late" });
    await vi.waitFor(() => expect(admit).toBeTypeOf("function"));
    expire("link-1");
    admit(true);

    await expect(call).resolves.toMatchObject({ status: "done" });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.closed).toBe(true);
    relay.dispose();
  });

  it("leaves no unhandled rejection when a session still opening fails after teardown", async () => {
    let fail!: (error: Error) => void;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { links, relay } = harness([["link-1", "sender-a"]], {
        openSession: () => new Promise<RelayMcpSession | null>((_, reject) => (fail = reject)),
      });
      const call = links[0]!.call({ callId: "c1" });
      await vi.waitFor(() => expect(fail).toBeTypeOf("function"));
      relay.dispose();
      fail(new Error("server stopped"));

      await expect(call).resolves.toEqual({ status: "refused", reason: "server-off" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("retires a help session's hold here once unused for a day, never one with a session open", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const retirePrincipal = vi.fn();
    const { links, relay } = harness([["link-1", "sender-a"]], {
      now: () => clock,
      idleMs: 60 * 60_000,
      retirePrincipal,
    });
    await links[0]!.call({ callId: "c1", helpSessionId: "old" });
    clock = 25 * 60 * 60_000;
    await links[0]!.call({ callId: "c2", helpSessionId: "fresh" });
    vi.advanceTimersByTime(60_000);

    expect(retirePrincipal).toHaveBeenCalledWith("sender-a", "old");
    expect(retirePrincipal).not.toHaveBeenCalledWith("sender-a", "fresh");
    relay.dispose();
  });

  it("never retires a principal while its call still runs, however old or crowded", async () => {
    vi.useFakeTimers();
    let clock = 0;
    let finish!: (result: CallToolResult) => void;
    let first = true;
    const retirePrincipal = vi.fn();
    const { links, opened, relay, expire } = harness(
      [["link-1", "sender-a"]],
      { now: () => clock, idleMs: 60 * 60_000, retirePrincipal },
      () => {
        if (!first) return Promise.resolve({ content: [{ type: "text", text: "ok" }] });
        first = false;
        return new Promise<CallToolResult>((resolve) => (finish = resolve));
      }
    );
    const slow = links[0]!.call({ callId: "slow", helpSessionId: "busy" });
    await vi.waitFor(() => expect(opened[0]?.calls).toHaveLength(1));
    // Its link ends while it runs, so its session is no longer cached as live.
    expire("link-1");
    for (let i = 0; i < 64; i++) {
      await links[0]!.call({ callId: `c${i}`, helpSessionId: `other-${i}` });
      opened.at(-1)!.close();
    }
    clock = 25 * 60 * 60_000;
    vi.advanceTimersByTime(60_000);

    expect(retirePrincipal).not.toHaveBeenCalledWith("sender-a", "busy");
    finish({ content: [{ type: "text", text: "done" }] });
    await slow;
    relay.dispose();
  });

  it("holds a sender to its bound on the sweep too, once its sessions close", async () => {
    vi.useFakeTimers();
    const retirePrincipal = vi.fn();
    const { links, opened, relay } = harness([["link-1", "sender-a"]], { retirePrincipal });
    for (let i = 0; i < 65; i++) {
      await links[0]!.call({ callId: `c${i}`, helpSessionId: `help-${i}` });
    }
    // Every one had a session open when it was added, so none could go then.
    expect(retirePrincipal).not.toHaveBeenCalled();
    for (const session of opened) session.close();
    vi.advanceTimersByTime(60_000);

    expect(retirePrincipal).toHaveBeenCalledTimes(1);
    expect(retirePrincipal).toHaveBeenCalledWith("sender-a", "help-0");
    relay.dispose();
  });

  it("gives up every hold it tracks when the relay goes, since nothing would retire them later", async () => {
    const retirePrincipal = vi.fn();
    const { links, relay } = harness([["link-1", "sender-a"]], { retirePrincipal });
    await links[0]!.call({ callId: "c1", helpSessionId: "help-1" });
    relay.dispose();
    expect(retirePrincipal).toHaveBeenCalledWith("sender-a", "help-1");
  });

  it("retires the least recent help sessions past a sender's bound", async () => {
    const retirePrincipal = vi.fn();
    const { links, opened, relay } = harness([["link-1", "sender-a"]], { retirePrincipal });
    for (let i = 0; i < 65; i++) {
      await links[0]!.call({ callId: `c${i}`, helpSessionId: `help-${i}` });
      // Each closed once used, as the idle sweep would, so its hold may go.
      opened.at(-1)!.close();
    }

    expect(retirePrincipal).toHaveBeenCalledTimes(1);
    expect(retirePrincipal).toHaveBeenCalledWith("sender-a", "help-0");
    relay.dispose();
  });
});

describe("projectRelayResult", () => {
  it("fits a cut result as it is carried, escaping and all", () => {
    const escaping = '"\\\n'.repeat(MAX_RELAY_RESULT_BYTES);
    const projected = projectRelayResult({ content: [{ type: "text", text: escaping }] });

    expect(Buffer.byteLength(JSON.stringify(projected), "utf8")).toBeLessThanOrEqual(
      MAX_RELAY_RESULT_BYTES
    );
    expect(projected.text).toMatch(/^\[The host's result was cut to fit/);
  });

  it("carries the structured half when there is one, else the text", () => {
    expect(
      projectRelayResult({
        content: [{ type: "text", text: '{"a":1}' }],
        structuredContent: { a: 1 },
      })
    ).toEqual({ isError: false, structured: { a: 1 }, text: null });
    expect(
      projectRelayResult({
        content: [
          { type: "text", text: "line one" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        isError: true,
      })
    ).toEqual({ isError: true, structured: null, text: "line one\n[image content omitted]" });
  });

  it("carries a JSON object answered as text in its structured half, as a schema'd tool's", () => {
    expect(
      projectRelayResult({ content: [{ type: "text", text: '{"commands":[],"n":1}' }] })
    ).toEqual({ isError: false, structured: { commands: [], n: 1 }, text: null });
  });

  it("keeps as text whatever isn't a lone JSON object, and every error", () => {
    const asText = (text: string, extra: Partial<CallToolResult> = {}) =>
      projectRelayResult({ content: [{ type: "text", text }], ...extra });

    expect(asText("OK")).toEqual({ isError: false, structured: null, text: "OK" });
    expect(asText("[1,2]")).toEqual({ isError: false, structured: null, text: "[1,2]" });
    expect(asText("null")).toEqual({ isError: false, structured: null, text: "null" });
    expect(asText('"{}"')).toEqual({ isError: false, structured: null, text: '"{}"' });
    expect(asText("{not json")).toEqual({ isError: false, structured: null, text: "{not json" });
    const error = '{"code":"NOT_FOUND","message":"No such terminal"}';
    expect(asText(error, { isError: true })).toEqual({
      isError: true,
      structured: null,
      text: error,
    });
    // A note after the result, a JSON object split across blocks, or a result
    // the host's server already cut, stays as it came.
    expect(
      projectRelayResult({
        content: [
          { type: "text", text: '{"terminalId":"t-1"}' },
          { type: "text", text: "Owned for this session." },
        ],
      })
    ).toEqual({
      isError: false,
      structured: null,
      text: '{"terminalId":"t-1"}\nOwned for this session.',
    });
    expect(
      projectRelayResult({
        content: [
          { type: "text", text: '{"a":' },
          { type: "text", text: "1}" },
        ],
      })
    ).toEqual({ isError: false, structured: null, text: '{"a":\n1}' });
    const serverCut = buildToolCallResult({ items: "x".repeat(60 * 1024) });
    const [cutBlock] = serverCut.content;
    if (cutBlock?.type !== "text") throw new Error("expected a text block");
    expect(() => JSON.parse(cutBlock.text) as unknown).toThrow();
    expect(projectRelayResult(serverCut)).toEqual({
      isError: false,
      structured: null,
      text: cutBlock.text,
    });
  });

  it("prefers the structured half to a text that disagrees with it", () => {
    expect(
      projectRelayResult({
        content: [{ type: "text", text: '{"a":2}' }],
        structuredContent: { a: 1 },
      })
    ).toEqual({ isError: false, structured: { a: 1 }, text: null });
  });

  it("carries an object as deep as the link encodes in a whole answer, and a deeper one as text", () => {
    const nested = (depth: number) => `${'{"a":'.repeat(depth)}1${"}".repeat(depth)}`;
    const deepest = nested(MAX_CARRIED_DEPTH);
    const projected = projectRelayResult({ content: [{ type: "text", text: deepest }] });
    expect(projected).toEqual({ isError: false, structured: JSON.parse(deepest), text: null });
    // As the link carries the answer back: a call result, its envelope, the answer.
    const frame = {
      requestId: 1,
      envelope: {
        __daintreeIpcEnvelope: true,
        ok: true,
        data: { status: "done", result: projected },
      },
    };
    expect(decodeValue(encodeValue(frame))).toEqual(frame);

    const deeper = nested(MAX_CARRIED_DEPTH + 1);
    expect(projectRelayResult({ content: [{ type: "text", text: deeper }] })).toEqual({
      isError: false,
      structured: null,
      text: deeper,
    });
    expect(
      projectRelayResult({
        content: [{ type: "text", text: deeper }],
        structuredContent: JSON.parse(deeper) as Record<string, unknown>,
      })
    ).toEqual({ isError: false, structured: null, text: deeper });
  });

  it("carries as text an object with a key the link can't encode or the Shell would drop", () => {
    for (const text of ['{"ok":{"__proto__":{"polluted":true}}}', '{"ok":{"\\ud800":1}}']) {
      expect(projectRelayResult({ content: [{ type: "text", text }] })).toEqual({
        isError: false,
        structured: null,
        text,
      });
      expect(
        projectRelayResult({
          content: [{ type: "text", text }],
          structuredContent: JSON.parse(text) as Record<string, unknown>,
        })
      ).toEqual({ isError: false, structured: null, text });
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("cuts a result too large to carry, saying the call ran", () => {
    const big = "x".repeat(MAX_RELAY_RESULT_BYTES * 2);
    const projected = projectRelayResult({ content: [{ type: "text", text: big }] });

    expect(projected.structured).toBeNull();
    expect(projected.text).toMatch(
      /^\[The host's result was cut to fit: \d+ of \d+ bytes shown\. The call ran/
    );
    expect(Buffer.byteLength(JSON.stringify(projected), "utf8")).toBeLessThanOrEqual(
      MAX_RELAY_RESULT_BYTES
    );
  });

  it("cuts a JSON object answered as text that is too large to carry, as text with its notice", () => {
    // Spaced out, so the cut shows the object as it was carried rather than the text as it came.
    const big = `{ "items" : [ "${"x".repeat(MAX_RELAY_RESULT_BYTES * 2)}" ] }`;
    const projected = projectRelayResult({ content: [{ type: "text", text: big }] });

    expect(projected.structured).toBeNull();
    expect(projected.text).toMatch(
      /^\[The host's result was cut to fit: \d+ of \d+ bytes shown\. The call ran[^\n]*\n\{"items":\["x/
    );
    expect(Buffer.byteLength(JSON.stringify(projected), "utf8")).toBeLessThanOrEqual(
      MAX_RELAY_RESULT_BYTES
    );
  });
});

describe("installHostMcpRelay results of tools with no output schema (#15730)", () => {
  // What the host's MCP server answers for an action whose manifest entry has
  // no output schema: its result as compact JSON text, with no structured content.
  const noSchemaAnswer = (value: unknown) => async () => {
    const result = buildToolCallResult(value);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(value) }]);
    return result;
  };

  it.each([
    [
      "worktree.createWithRecipe",
      {
        worktreeId: "wt-1",
        worktreePath: "/repo-worktrees/feature-x",
        branch: "feature/x",
        requestedBranch: "feature/x",
        effectiveBranch: "feature/x",
        recipeLaunched: true,
        spawnedTerminalCount: 1,
        spawnedTerminalIds: ["t-1"],
        failedTerminalCount: 0,
        setupState: { status: "running" },
        assignedToSelf: false,
        assignedUsername: null,
        assignmentError: null,
      },
    ],
    [
      "slashCommands.list",
      {
        commands: [
          {
            id: "/review",
            label: "/review",
            description: "Review the diff",
            scope: "project",
            agentId: "claude",
          },
        ],
      },
    ],
  ])("answers %s in its structured half", async (tool, value) => {
    const { links, relay } = harness([["link-1", "sender-a"]], {}, noSchemaAnswer(value));

    await expect(links[0]!.call({ tool, args: {} })).resolves.toEqual({
      status: "done",
      result: { isError: false, structured: value, text: null },
    });
    relay.dispose();
  });

  it("still answers a tool's refusal in its text half", async () => {
    const refusal = buildToolError({ code: "NOT_FOUND", message: "No such worktree" });
    const [block] = refusal.content;
    if (block?.type !== "text") throw new Error("expected a text block");
    const { links, relay } = harness([["link-1", "sender-a"]], {}, async () => refusal);

    await expect(links[0]!.call({ tool: "worktree.createWithRecipe" })).resolves.toEqual({
      status: "done",
      result: { isError: true, structured: null, text: block.text },
    });
    relay.dispose();
  });
});

describe("installHostMcpRelay notices (#13500)", () => {
  const notice = (callId = "call-1"): RelayedNotice => ({
    helpSessionId: "help-1",
    callId,
    terminalId: "t-1",
    observation: { kind: "closed" },
    lastTransitionAt: null,
  });
  const notifyCall = { tool: "terminal.notifyWhenIdle", args: { terminalId: "t-1" } };
  const status = (link: FakeLink, calls: Array<{ helpSessionId: string; callId: string }>) =>
    link.ask(AssistantLinkMethod.RELAY_NOTICE_STATUS, { calls });

  it("carries a session's notices back to the sender that made the call, never another Shell", async () => {
    const { links, opened, relay } = harness([
      ["link-1", "sender-a"],
      ["link-2", "sender-b"],
    ]);
    await links[0]!.call({});
    opened[0]!.spec.deliverNotices([notice()]);

    await vi.waitFor(() => expect(links[0]!.sent).toHaveLength(1));
    expect(links[0]!.sent[0]).toMatchObject({
      method: AssistantLinkMethod.RELAY_NOTICES,
      payload: { notices: [expect.objectContaining({ callId: "call-1", terminalId: "t-1" })] },
    });
    expect(links[1]!.sent).toEqual([]);
    relay.dispose();
  });

  it("carries what an expired link's call armed over the Shell's next session (#13930)", async () => {
    const { links, opened, relay, expire, attach } = harness([["link-1", "sender-a"]]);
    await links[0]!.call(notifyCall);
    expire("link-1");
    const next = attach("link-2", "sender-a");
    opened[0]!.spec.deliverNotices([notice()]);

    await vi.waitFor(() => expect(next.sent).toHaveLength(1));
    expect(next.sent[0]).toMatchObject({
      method: AssistantLinkMethod.RELAY_NOTICES,
      payload: { notices: [expect.objectContaining({ callId: "call-1", terminalId: "t-1" })] },
    });
    expect(opened[0]!.closed).toBe(true);
    relay.dispose();
  });

  it("holds them for a new session until it proves the sender, then sends them as it asks", async () => {
    const senders = new SenderSessions();
    const { links, opened, relay, expire, attach } = harness([["link-1", "sender-a"]], {
      senders: () => senders,
    });
    senders.bind(links[0]!.ctx.session, "sender-a", "link-1");
    await links[0]!.call(notifyCall);
    expire("link-1");
    senders.forgetSessionId("link-1");
    const next = attach("link-2", null);
    opened[0]!.spec.deliverNotices([notice()]);
    await Promise.resolve();
    expect(next.sent).toEqual([]);
    await expect(
      status(next, [{ helpSessionId: "help-1", callId: "call-1" }])
    ).rejects.toMatchObject({ code: "PERMISSION" });

    senders.bind(next.ctx.session, "sender-a", "link-2");
    await status(next, [{ helpSessionId: "help-1", callId: "call-1" }]);
    await vi.waitFor(() =>
      expect(next.sent.map((sent) => sent.method)).toEqual([AssistantLinkMethod.RELAY_NOTICES])
    );
    relay.dispose();
  });

  it("says which calls it still watches, which are settled, and which it has no record of", async () => {
    let watching: ReadonlySet<string> = new Set(["call-1"]);
    const { links, relay } = harness([["link-1", "sender-a"]], {
      watchingNoticeCalls: (senderId, helpSessionId) =>
        senderId === "sender-a" && helpSessionId === "help-1" ? watching : new Set(),
    });
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    await links[0]!.call({ ...notifyCall, callId: "call-2" });
    await links[0]!.call({ tool: "terminal.list", callId: "call-3" });
    // A resend of a call this host never ran arms nothing here.
    await links[0]!.call({ ...notifyCall, callId: "call-4", resend: true });

    expect(
      await status(links[0]!, [
        { helpSessionId: "help-1", callId: "call-1" },
        { helpSessionId: "help-1", callId: "call-2" },
        { helpSessionId: "help-1", callId: "call-3" },
        { helpSessionId: "help-1", callId: "call-4" },
        { helpSessionId: "help-2", callId: "call-1" },
      ])
    ).toEqual({
      calls: [
        { helpSessionId: "help-1", callId: "call-1", status: "watching" },
        { helpSessionId: "help-1", callId: "call-2", status: "settled" },
        { helpSessionId: "help-1", callId: "call-3", status: "unknown" },
        { helpSessionId: "help-1", callId: "call-4", status: "unknown" },
        { helpSessionId: "help-2", callId: "call-1", status: "unknown" },
      ],
    });

    watching = new Set();
    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-1" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-1", status: "settled" }],
    });
    relay.dispose();
  });

  it("counts a notice still on its way, or one it can't read, as watched", async () => {
    const { links, relay } = harness([["link-1", "sender-a"]], {
      watchingNoticeCalls: () => {
        throw new Error("service down");
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-1" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-1", status: "watching" }],
    });
    warn.mockRestore();
    relay.dispose();

    const unanswered = harness([["link-1", "sender-a"]]);
    (unanswered.links[0]!.ctx.session as unknown as { call: unknown }).call = () =>
      new Promise(() => {});
    await unanswered.links[0]!.call({ ...notifyCall, callId: "call-1" });
    unanswered.opened[0]!.spec.deliverNotices([notice("call-1")]);
    expect(
      await status(unanswered.links[0]!, [{ helpSessionId: "help-1", callId: "call-1" }])
    ).toEqual({ calls: [{ helpSessionId: "help-1", callId: "call-1", status: "watching" }] });
    unanswered.relay.dispose();
  });

  it("answers for a watch still armed even once it has no record of the call", async () => {
    const { links, relay } = harness([["link-1", "sender-a"]], {
      watchingNoticeCalls: () => new Set(["call-x"]),
    });
    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-x" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-x", status: "watching" }],
    });
    relay.dispose();
  });

  it("keeps no record of a call it refused, so refusals never crowd out one it holds", async () => {
    const { links, relay } = harness([["link-1", "sender-a"]], {
      hasProject: async (projectId) => projectId === "project-1",
    });
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    for (let i = 0; i < MAX_RELAY_NOTICE_STATUS_CALLS; i++) {
      await links[0]!.call({ ...notifyCall, callId: `refused-${i}`, projectId: "nope" });
    }
    expect(
      await status(links[0]!, [
        { helpSessionId: "help-1", callId: "call-1" },
        { helpSessionId: "help-1", callId: "refused-0" },
      ])
    ).toEqual({
      calls: [
        { helpSessionId: "help-1", callId: "call-1", status: "settled" },
        { helpSessionId: "help-1", callId: "refused-0", status: "unknown" },
      ],
    });
    relay.dispose();
  });

  it("lets no refusal crowd out a call it holds, even with its records full", async () => {
    const { links, relay } = harness([["link-1", "sender-a"]], {
      hasProject: async (projectId) => projectId === "project-1",
    });
    for (let i = 0; i < MAX_RELAY_NOTICE_STATUS_CALLS; i++) {
      await links[0]!.call({ ...notifyCall, callId: `call-${i}` });
    }
    await links[0]!.call({ ...notifyCall, callId: "refused", projectId: "nope" });
    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-0" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-0", status: "settled" }],
    });
    relay.dispose();
  });

  it("counts a notice that left for its Shell while it read the notice service as watched", async () => {
    let handOff: () => void = () => {};
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {
      watchingNoticeCalls: async () => {
        handOff();
        return new Set();
      },
    });
    // The Shell hasn't answered the notices yet, so they still wait here.
    (links[0]!.ctx.session as unknown as { call: unknown }).call = () => new Promise(() => {});
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    handOff = () => opened[0]!.spec.deliverNotices([notice("call-1")]);
    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-1" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-1", status: "watching" }],
    });
    relay.dispose();
  });

  it("says a call whose notice was crowded out before its Shell took it is gone", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);
    (links[0]!.ctx.session as unknown as { call: unknown }).call = () => new Promise(() => {});
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    await links[0]!.call({ ...notifyCall, callId: "call-2" });
    opened[0]!.spec.deliverNotices([
      notice("call-1"),
      ...Array.from({ length: MAX_RELAY_NOTICES_PER_SENDER }, () => notice("call-2")),
    ]);
    expect(
      await status(links[0]!, [
        { helpSessionId: "help-1", callId: "call-1" },
        { helpSessionId: "help-1", callId: "call-2" },
      ])
    ).toEqual({
      calls: [
        { helpSessionId: "help-1", callId: "call-1", status: "unknown" },
        { helpSessionId: "help-1", callId: "call-2", status: "watching" },
      ],
    });
    relay.dispose();
  });

  it("forgets a retired principal's calls, so its Shell hears their notices are gone", async () => {
    vi.useFakeTimers();
    let clock = 0;
    const { links, relay } = harness([["link-1", "sender-a"]], {
      now: () => clock,
      idleMs: 60 * 60_000,
      retirePrincipal: () => {},
    });
    await links[0]!.call({ ...notifyCall, callId: "call-1" });
    clock = 25 * 60 * 60_000;
    vi.advanceTimersByTime(60_000);

    expect(await status(links[0]!, [{ helpSessionId: "help-1", callId: "call-1" }])).toEqual({
      calls: [{ helpSessionId: "help-1", callId: "call-1", status: "unknown" }],
    });
    relay.dispose();
  });
});

describe("installHostMcpRelay approvals (#13501)", () => {
  it("puts a call's confirmation to the Shell over the link it came in on, about that call", async () => {
    const { links, opened, relay } = harness([
      ["link-1", "a".repeat(64)],
      ["link-2", "b".repeat(64)],
    ]);
    await links[0]!.call({ projectId: "project-1", helpSessionId: "help-1" });
    const spec = opened[0]!.spec;

    // The Shell's answer here is a stub's null: nothing approved.
    const decision = await spec.requestApproval({
      callId: "call-1",
      actionId: "worktree.delete",
      args: { worktreeId: "/wt/feature" },
      lines: ["No uncommitted changes."],
    });

    expect(decision).toEqual({ decision: "unavailable" });
    expect(links[1]!.sent).toEqual([]);
    expect(links[0]!.sent).toEqual([
      {
        // Asked the timed way first, saying how long it waits (#15699).
        method: AssistantLinkMethod.RELAY_APPROVE_TIMED,
        payload: expect.objectContaining({
          helpSessionId: "help-1",
          callId: "call-1",
          projectId: "project-1",
          actionId: "worktree.delete",
          args: { worktreeId: "/wt/feature" },
          holdBudgetMs: expect.any(Number),
        }),
      },
    ]);
    relay.dispose();
  });
});

describe("throwaway calls on a host that doesn't run them yet (#14444)", () => {
  const THROWAWAY = {
    helpSessionId: "help-1",
    tier: "core",
    callId: "call-1",
    resend: false,
    call: { tool: "throwaway.launch", args: { agentId: "claude" } },
    runMs: 90_000,
  };

  it("tells an authenticated sender they are off, touching no project or session", async () => {
    const hasProject = vi.fn(async () => true);
    const { links, opened, relay } = harness([["link-1", "sender-a"]], { hasProject });
    await expect(links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, THROWAWAY)).resolves.toEqual({
      status: "refused",
      reason: "throwaway-off",
    });
    expect(hasProject).not.toHaveBeenCalled();
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("answers control-off while the person refuses remote control, and nothing to a stranger", async () => {
    const off = harness([["link-1", "sender-a"]], { acceptsRemoteControl: () => false });
    await expect(off.links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, THROWAWAY)).resolves.toEqual(
      { status: "refused", reason: "control-off" }
    );
    off.relay.dispose();
    const stranger = harness([["link-1", null]]);
    await expect(
      stranger.links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, THROWAWAY)
    ).rejects.toMatchObject({ code: "PERMISSION" });
    stranger.relay.dispose();
  });

  it("carries no project, and a newer host's unknown refusal reads as turned off", () => {
    expect(ThrowawayCallPayloadSchema.safeParse(THROWAWAY).success).toBe(true);
    expect(
      ThrowawayCallPayloadSchema.safeParse({ ...THROWAWAY, projectId: "project-1" }).success
    ).toBe(false);
    expect(
      ThrowawayCallPayloadSchema.safeParse({
        ...THROWAWAY,
        call: { tool: "terminal.list", args: {} },
      }).success
    ).toBe(false);
    expect(ThrowawayCallAnswerSchema.parse({ status: "refused", reason: "busy" })).toEqual({
      status: "refused",
      reason: "throwaway-off",
    });
    // Every reason this Shell knows keeps its own meaning.
    for (const reason of ["control-off", "throwaway-off", "expiry-unsupported"]) {
      expect(ThrowawayCallAnswerSchema.parse({ status: "refused", reason })).toEqual({
        status: "refused",
        reason,
      });
    }
    const run = {
      runId: "run-1",
      agentId: "claude",
      startedAt: 1_000,
      ageMs: 0,
      timeLimitMs: null,
      expiresAt: null,
      state: "running",
      endedAt: null,
      endReason: null,
    };
    for (const answer of [
      { status: "done", result: { tool: "throwaway.launch", run } },
      { status: "failed", reason: "not-found" },
      { status: "unknown" },
      { status: "conflict" },
    ]) {
      expect(ThrowawayCallAnswerSchema.parse(answer)).toEqual(answer);
    }
    expect(ThrowawayCallAnswerSchema.safeParse({ status: "failed", reason: "busy" }).success).toBe(
      false
    );
  });
});

describe("throwaway calls on a host that runs them (#14446)", () => {
  const RUN = {
    runId: "run-1",
    agentId: "claude",
    startedAt: 1_000,
    ageMs: 0,
    timeLimitMs: null,
    expiresAt: null,
    state: "running" as const,
    endedAt: null,
    endReason: null,
  };
  const LAUNCH = {
    helpSessionId: "help-1",
    tier: "core",
    callId: "call-1",
    resend: false,
    call: { tool: "throwaway.launch", args: { agentId: "claude" } },
    runMs: 90_000,
  };

  it("runs them for the proven sender and help session, opening no project session", async () => {
    const hasProject = vi.fn(async () => true);
    const run = vi.fn(async () => ({
      status: "done" as const,
      result: { tool: "throwaway.launch" as const, run: RUN },
    }));
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {
      hasProject,
      throwawayRuns: () => ({ run, endOwner: vi.fn() }),
    });
    await expect(links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH)).resolves.toEqual({
      status: "done",
      result: { tool: "throwaway.launch", run: RUN },
    });
    expect(run).toHaveBeenCalledWith(
      { senderId: "sender-a", helpSessionId: "help-1" },
      LAUNCH.call,
      { callId: "call-1", timeoutMs: 90_000 }
    );
    expect(hasProject).not.toHaveBeenCalled();
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("answers a resend over the Shell's next session from the first send, launching once", async () => {
    const run = vi.fn(async () => ({
      status: "done" as const,
      result: { tool: "throwaway.launch" as const, run: RUN },
    }));
    const { links, attach, relay } = harness([["link-1", "sender-a"]], {
      throwawayRuns: () => ({ run, endOwner: vi.fn() }),
    });
    const first = await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    const next = attach("link-2", "sender-a");
    await expect(
      next.ask(AssistantLinkMethod.THROWAWAY_CALL, { ...LAUNCH, resend: true })
    ).resolves.toEqual(first);
    // Another Shell's sender under the same id is its own call: no record to resend.
    const other = attach("link-3", "sender-b");
    await expect(
      other.ask(AssistantLinkMethod.THROWAWAY_CALL, { ...LAUNCH, resend: true })
    ).resolves.toEqual({ status: "unknown" });
    expect(run).toHaveBeenCalledTimes(1);
    await other.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith(
      { senderId: "sender-b", helpSessionId: "help-1" },
      LAUNCH.call,
      expect.anything()
    );
    relay.dispose();
  });

  it("refuses them while the person refuses remote control, before the executor is read", async () => {
    const throwawayRuns = vi.fn(() => ({ run: vi.fn(), endOwner: vi.fn() }));
    const { links, relay } = harness([["link-1", "sender-a"]], {
      acceptsRemoteControl: () => false,
      throwawayRuns,
    });
    await expect(links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH)).resolves.toEqual({
      status: "refused",
      reason: "control-off",
    });
    expect(throwawayRuns).not.toHaveBeenCalled();
    relay.dispose();
  });
});

describe("throwaway runs of an owner that is gone (#14447)", () => {
  const LAUNCH = {
    helpSessionId: "help-1",
    tier: "core",
    callId: "call-1",
    resend: false,
    call: { tool: "throwaway.launch", args: { agentId: "claude" } },
    runMs: 90_000,
  };

  function withRuns(links: Array<[string, string | null]>) {
    const endOwner = vi.fn<HostThrowawayExecutor["endOwner"]>();
    const run = vi.fn<HostThrowawayExecutor["run"]>(async () => ({
      status: "failed",
      reason: "launch-failed",
    }));
    return { endOwner, ...harness(links, { throwawayRuns: () => ({ run, endOwner }) }) };
  }

  it("closes one help session's runs when its Shell says it ended, for the proven sender only", async () => {
    const { links, endOwner, relay } = withRuns([
      ["link-1", "sender-a"],
      ["link-2", null],
    ]);
    await expect(
      links[0]!.ask(AssistantLinkMethod.THROWAWAY_RELEASE, { helpSessionId: "help-1" })
    ).resolves.toEqual({});
    expect(endOwner).toHaveBeenCalledWith(
      { senderId: "sender-a", helpSessionId: "help-1" },
      "session-ended"
    );
    await expect(
      links[1]!.ask(AssistantLinkMethod.THROWAWAY_RELEASE, { helpSessionId: "help-1" })
    ).rejects.toMatchObject({ code: "PERMISSION" });
    expect(endOwner).toHaveBeenCalledTimes(1);
    relay.dispose();
  });

  it("drops what an ended help session held for its workers, for the proven sender only (#16187)", async () => {
    const endHeldSends = vi.fn();
    const { links, relay } = harness(
      [
        ["link-1", "sender-a"],
        ["link-2", null],
      ],
      { endHeldSends }
    );
    await expect(
      links[0]!.ask(AssistantLinkMethod.THROWAWAY_RELEASE, { helpSessionId: "help-1" })
    ).resolves.toEqual({});
    expect(endHeldSends).toHaveBeenCalledWith("sender-a", "help-1");
    await expect(
      links[1]!.ask(AssistantLinkMethod.THROWAWAY_RELEASE, { helpSessionId: "help-1" })
    ).rejects.toMatchObject({ code: "PERMISSION" });
    expect(endHeldSends).toHaveBeenCalledTimes(1);
    relay.dispose();
  });

  it("closes a sender's runs once its last link has been gone past the grace", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach } = withRuns([["link-1", "sender-a"]]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    detach("link-1");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS - 1);
    expect(endOwner).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(endOwner).toHaveBeenCalledWith({ senderId: "sender-a" }, "shell-gone");
    relay.dispose();
  });

  it("keeps a sender's runs while another of its links is open, or one comes back in time", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach, attach } = withRuns([
      ["link-1", "sender-a"],
      ["link-2", "sender-a"],
    ]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    detach("link-1");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS);
    expect(endOwner).not.toHaveBeenCalled();

    await links[1]!.ask(AssistantLinkMethod.THROWAWAY_CALL, { ...LAUNCH, callId: "call-2" });
    detach("link-2");
    attach("link-3", "sender-a");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS);
    expect(endOwner).not.toHaveBeenCalled();
    relay.dispose();
  });

  it("counts a last link that never made a throwaway call", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach } = withRuns([
      ["link-1", "sender-a"],
      ["link-2", "sender-a"],
    ]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    detach("link-1");
    detach("link-2");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS);
    expect(endOwner).toHaveBeenCalledWith({ senderId: "sender-a" }, "shell-gone");
    relay.dispose();
  });

  it("still names the sender of a link whose resumed transport dropped before proving it", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach, attach } = withRuns([["link-1", "sender-a"]]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    // A new transport takes the link over, then both go before it authenticates.
    attach("link-1", null);
    detach("link-1");
    detach("link-1");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS);
    expect(endOwner).toHaveBeenCalledWith({ senderId: "sender-a" }, "shell-gone");
    relay.dispose();
  });

  it("gives each last link gone the whole grace, however recently another went", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach, attach } = withRuns([["link-1", "sender-a"]]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    detach("link-1");
    await vi.advanceTimersByTimeAsync(10_000);
    // Back without a throwaway call, then gone again.
    attach("link-2", "sender-a");
    await vi.advanceTimersByTimeAsync(10_000);
    detach("link-2");
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS - 1);
    expect(endOwner).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(endOwner).toHaveBeenCalledTimes(1);
    relay.dispose();
  });

  it("closes them at once when the Shell's last link expires, even after its sender was forgotten", async () => {
    const { links, endOwner, relay, expire } = withRuns([
      ["link-1", "sender-a"],
      ["link-2", "sender-b"],
    ]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    expire("link-2");
    expect(endOwner).not.toHaveBeenCalledWith({ senderId: "sender-a" }, "shell-gone");
    expire("link-1");
    expect(endOwner).toHaveBeenCalledWith({ senderId: "sender-a" }, "shell-gone");
    relay.dispose();
  });

  it("arms nothing once disposed", async () => {
    vi.useFakeTimers();
    const { links, endOwner, relay, detach } = withRuns([["link-1", "sender-a"]]);
    await links[0]!.ask(AssistantLinkMethod.THROWAWAY_CALL, LAUNCH);
    detach("link-1");
    relay.dispose();
    await vi.advanceTimersByTimeAsync(THROWAWAY_SHELL_GONE_GRACE_MS);
    expect(endOwner).not.toHaveBeenCalled();
  });
});

describe("a Shell listing this host's agents (#14455)", () => {
  const DIRECTORY = {
    coverage: "ok" as const,
    observedAt: 7,
    complete: true,
    omitted: 0,
    entries: [
      {
        state: "live" as const,
        role: "worker" as const,
        subject: {
          hostId: "local",
          scope: { kind: "project" as const, projectId: "project-1" },
          terminalId: "t-1",
          incarnation: 3,
        },
        agentId: "claude",
        agentState: "idle" as const,
        waitingReason: null,
        since: null,
        label: null,
        attached: null,
        handback: null,
      },
    ],
  };

  it("answers with its own directory, filtered by the project the Shell names", async () => {
    const readAgents = vi.fn(async () => DIRECTORY);
    const openSession = vi.fn();
    const { links, relay } = harness([["link-1", "sender-a"]], { readAgents, openSession });
    // It says it sends its agents' waits, which an older host's answer never does (#16188).
    await expect(
      links[0]!.ask(AssistantLinkMethod.AGENTS, { projectId: "project-1" })
    ).resolves.toEqual({ status: "done", directory: DIRECTORY, waitingEvents: true });
    expect(readAgents).toHaveBeenCalledWith({ projectId: "project-1" });
    // Listing opens no MCP session, and so takes no tier, grant or ownership.
    expect(openSession).not.toHaveBeenCalled();
    relay.dispose();
  });

  it("sends a Shell no lane higher than its build names, counting the rest (#16218)", async () => {
    const assistant = (lane: number) => ({
      ...DIRECTORY.entries[0]!,
      role: "assistant" as const,
      subject: { ...DIRECTORY.entries[0]!.subject, terminalId: `lane-${lane}`, lane },
      attached: true,
    });
    const kept = {
      state: "resumable" as const,
      role: "assistant" as const,
      hostId: "local",
      scope: { kind: "project" as const, projectId: "project-1" },
      lane: 5,
      agentId: "codex",
      capturedAt: 1,
    };
    const wide = {
      ...DIRECTORY,
      omitted: 1,
      entries: [DIRECTORY.entries[0]!, assistant(2), assistant(3), kept],
    };
    const { links, relay } = harness([["link-1", "sender-a"]], { readAgents: async () => wide });

    // A Shell that doesn't say reads three lanes, and refuses an answer naming a fourth.
    const legacy = (await links[0]!.ask(AssistantLinkMethod.AGENTS, {})) as {
      directory: AgentDirectory;
    };
    expect(legacy.directory.entries).toEqual([DIRECTORY.entries[0], assistant(2)]);
    expect(legacy.directory.omitted).toBe(3);

    (links[0]!.ctx.client as { assistantSlots?: number }).assistantSlots = MAX_ASSISTANT_SLOTS;
    await expect(links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toMatchObject({
      directory: wide,
    });
    relay.dispose();
  });

  it("names the waiting workers its route takes to a lane here, of those it sends (#18343)", async () => {
    const worker = (terminalId: string, agentState: "waiting" | "idle", incarnation = 3) => ({
      ...DIRECTORY.entries[0]!,
      subject: { ...DIRECTORY.entries[0]!.subject, terminalId, incarnation },
      agentState,
      waitingReason: agentState === "waiting" ? ("approval" as const) : null,
    });
    const lead = {
      ...worker("lane-0", "waiting"),
      role: "assistant" as const,
      subject: { ...worker("lane-0", "waiting").subject, lane: 0 },
    };
    const read = {
      ...DIRECTORY,
      entries: [
        worker("t-held", "waiting", 4),
        worker("t-free", "waiting"),
        worker("t-idle", "idle"),
        lead,
      ],
    };
    const asked: string[] = [];
    const heldForLane = vi.fn((terminalId: string, incarnation: number) => {
      asked.push(`${terminalId}@${incarnation}`);
      return terminalId !== "t-free";
    });
    const { links, relay } = harness([["link-1", "sender-a"]], {
      readAgents: async () => read,
      heldForLane,
    });
    await expect(links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "done",
      directory: read,
      waitingEvents: true,
      heldForLane: [{ terminalId: "t-held", incarnation: 4 }],
    });
    // Only waiting workers are asked of: a lane's own wait never goes to a lane.
    expect(asked).toEqual(["t-held@4", "t-free@3"]);

    // Nothing held, nothing named.
    heldForLane.mockReturnValue(false);
    await expect(links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "done",
      directory: read,
      waitingEvents: true,
    });
    relay.dispose();
  });

  it("reads nothing for a session that proved no sender", async () => {
    const readAgents = vi.fn(async () => DIRECTORY);
    const { links, relay } = harness([["link-1", null]], { readAgents });
    await expect(links[0]!.ask(AssistantLinkMethod.AGENTS, {})).rejects.toMatchObject({
      code: "PERMISSION",
    });
    expect(readAgents).not.toHaveBeenCalled();
    relay.dispose();
  });

  it("refuses without reading while this host's own setting is off, or once it goes off", async () => {
    const readAgents = vi.fn(async () => DIRECTORY);
    const off = harness([["link-1", "sender-a"]], {
      readAgents,
      acceptsRemoteControl: () => false,
    });
    await expect(off.links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "refused",
      reason: "control-off",
    });
    expect(readAgents).not.toHaveBeenCalled();
    off.relay.dispose();

    let accepts = true;
    const revoked = harness([["link-1", "sender-a"]], {
      acceptsRemoteControl: () => accepts,
      readAgents: async () => {
        accepts = false;
        return DIRECTORY;
      },
    });
    await expect(revoked.links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "refused",
      reason: "control-off",
    });
    revoked.relay.dispose();
  });

  it("is unsupported without a directory, and unreachable when its read throws", async () => {
    const none = harness([["link-1", "sender-a"]]);
    await expect(none.links[0]!.ask(AssistantLinkMethod.AGENTS, {})).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    none.relay.dispose();

    const broken = harness([["link-1", "sender-a"]], {
      readAgents: async () => {
        throw new Error("boom");
      },
    });
    await expect(broken.links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "done",
      directory: {
        coverage: "unreachable",
        observedAt: null,
        complete: false,
        omitted: 0,
        entries: [],
      },
      waitingEvents: true,
    });
    broken.relay.dispose();
  });

  it("keeps a stale or partial read as it is, and cuts one too large to send", async () => {
    const stale = { ...DIRECTORY, coverage: "stale" as const, complete: false, omitted: 2 };
    const partial = harness([["link-1", "sender-a"]], { readAgents: async () => stale });
    await expect(partial.links[0]!.ask(AssistantLinkMethod.AGENTS, {})).resolves.toEqual({
      status: "done",
      directory: stale,
      waitingEvents: true,
    });
    partial.relay.dispose();

    const entry = DIRECTORY.entries[0]!;
    const many = {
      ...DIRECTORY,
      entries: Array.from({ length: 256 }, (_, index) => ({
        ...entry,
        subject: { ...entry.subject, terminalId: `t-${index}` },
        label: "x".repeat(120),
      })),
    };
    const big = harness([["link-1", "sender-a"]], { readAgents: async () => many });
    const answer = (await big.links[0]!.ask(AssistantLinkMethod.AGENTS, {})) as {
      directory: { omitted: number; entries: unknown[] };
    };
    expect(answer.directory.omitted).toBeGreaterThan(0);
    expect(answer.directory.omitted + answer.directory.entries.length).toBe(256);
    expect(new TextEncoder().encode(JSON.stringify(answer.directory)).length).toBeLessThanOrEqual(
      AGENT_DIRECTORY_BYTES_MAX
    );
    big.relay.dispose();
  });
});

describe("a Shell reading this host's agents' status (#16191)", () => {
  /** A token and a key, each in a shape the redactor knows. */
  const GITHUB_TOKEN = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2";
  const API_KEY = "sk-proj-" + "abcdefghijklmnopqrstu";

  const statusAnswer = (terminalId: string): CallToolResult => {
    const result = {
      terminals: [
        {
          terminalId,
          agentId: "claude",
          agentState: "waiting",
          waitingReason: "prompt",
          lastTransitionAt: 10,
          lastTypedInputAt: 4,
          agentIncarnation: 2,
          lastHandback: {
            message: `pushed with ${API_KEY}`,
            observedAt: 9,
            truncated: false,
          },
          recentOutput: `export GITHUB_TOKEN=${GITHUB_TOKEN}\n❯ approve?`,
        },
      ],
      source: "pty",
      unavailableFields: ["armed", "lastCheckResult", "exitCode"],
    };
    return buildToolCallResult(result, { structuredContent: result });
  };

  const payload = (overrides: Record<string, unknown> = {}) => ({
    helpSessionId: "help-1",
    tier: "core",
    projects: [
      { projectId: "project-1", terminalIds: ["t-1"] },
      { projectId: "project-2", terminalIds: ["t-2"] },
    ],
    includeOutput: { lines: 10, stripAnsi: true },
    runMs: 5_000,
    ...overrides,
  });

  const LIVE = {
    state: "live" as const,
    agentId: "claude",
    agentState: "idle" as const,
    waitingReason: null,
    since: null,
    label: null,
    attached: null,
    handback: null,
  };
  const live = (terminalId: string, projectId: string, role: "worker" | "assistant") => ({
    ...LIVE,
    role,
    subject: {
      hostId: "local",
      scope: { kind: "project" as const, projectId },
      terminalId,
      incarnation: 1,
    },
  });

  it("reads each project in its own bound session in one exchange, and redacts what the screens showed", async () => {
    const answers = [statusAnswer("t-1"), statusAnswer("t-2")];
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {}, async () =>
      answers.shift()!
    );
    const answer = await links[0]!.ask(AssistantLinkMethod.STATUS, payload({ global: true }));

    expect(opened.map((session) => session.spec.projectId).sort()).toEqual([
      "project-1",
      "project-2",
    ]);
    for (const session of opened) {
      // Admitted for the Shell's sender and help session, as its global Assistant.
      expect(session.spec).toMatchObject({
        linkSessionId: "link-1",
        senderId: "sender-a",
        helpSessionId: "help-1",
        tier: "core",
        global: true,
      });
      expect(session.calls).toHaveLength(1);
      expect(session.calls[0]).toMatchObject({
        tool: "terminal.getStatus",
        args: {
          terminalIds: [session.spec.projectId === "project-1" ? "t-1" : "t-2"],
          includeOutput: { lines: 10, stripAnsi: true },
        },
      });
    }
    const text = JSON.stringify(answer);
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(text).not.toContain(API_KEY);
    expect(answer).toMatchObject({
      status: "done",
      projects: [
        {
          status: "done",
          projectId: "project-1",
          complete: true,
          omitted: 0,
          result: {
            source: "pty",
            terminals: [
              {
                terminalId: "t-1",
                agentState: "waiting",
                lastTypedInputAt: 4,
                agentIncarnation: 2,
                lastHandback: { message: "pushed with [redacted]", observedAt: 9 },
                recentOutput: "export GITHUB_TOKEN=[redacted]\n❯ approve?",
              },
            ],
          },
        },
        { status: "done", projectId: "project-2" },
      ],
    });
    // What crossed the link is the redacted answer, and it encodes whole.
    expect(JSON.stringify(decodeValue(encodeValue(answer)))).not.toContain(GITHUB_TOKEN);
    relay.dispose();
  });

  it("opens the session a later call reuses, so its notices and approvals still reach the Shell", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {}, async () =>
      statusAnswer("t-1")
    );
    await links[0]!.ask(
      AssistantLinkMethod.STATUS,
      payload({ global: true, projects: [{ projectId: "project-1", terminalIds: ["t-1"] }] })
    );
    await links[0]!.ask(AssistantLinkMethod.GLOBAL_MCP_CALL, {
      helpSessionId: "help-1",
      projectId: "project-1",
      tier: "core",
      callId: "call-1",
      resend: false,
      tool: "terminal.list",
      args: {},
      runMs: 90_000,
    });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.calls.map((call) => call.tool)).toEqual([
      "terminal.getStatus",
      "terminal.list",
    ]);
    // The session the read opened carries the call's notices and questions back over its link.
    const spec = opened[0]!.spec;
    spec.deliverNotices([
      {
        helpSessionId: "help-1",
        callId: "call-1",
        terminalId: "t-1",
        observation: { kind: "closed" },
        lastTransitionAt: null,
      },
    ]);
    await vi.waitFor(() =>
      expect(links[0]!.sent.map((sent) => sent.method)).toContain(AssistantLinkMethod.RELAY_NOTICES)
    );
    await spec.requestApproval({
      callId: "call-1",
      actionId: "worktree.delete",
      args: { worktreeId: "/wt/feature" },
      lines: ["No uncommitted changes."],
    });
    expect(links[0]!.sent.map((sent) => sent.method)).toContain(
      AssistantLinkMethod.RELAY_APPROVE_TIMED
    );
    expect(
      links[0]!.sent.find((sent) => sent.method === AssistantLinkMethod.RELAY_APPROVE_TIMED)
    ).toMatchObject({ payload: { helpSessionId: "help-1", projectId: "project-1" } });
    relay.dispose();
  });

  it("names a project's agents from its own directory when no terminals are named", async () => {
    const readAgents = vi.fn(async () => ({
      coverage: "ok" as const,
      observedAt: 7,
      complete: true,
      omitted: 0,
      entries: [
        live("t-a", "project-1", "worker"),
        live("t-b", "project-1", "assistant"),
        live("t-c", "project-9", "worker"),
      ],
    }));
    const { links, opened, relay } = harness([["link-1", "sender-a"]], { readAgents }, async () => {
      const answer = statusAnswer("t-a");
      const result = answer.structuredContent as { terminals: Array<{ terminalId: string }> };
      result.terminals.push({ ...result.terminals[0]!, terminalId: "t-b" });
      return buildToolCallResult(result, { structuredContent: result });
    });
    const answer = await links[0]!.ask(
      AssistantLinkMethod.STATUS,
      payload({ projects: [{ projectId: "project-1" }, { projectId: "project-2" }] })
    );
    expect(readAgents).toHaveBeenCalledWith({ projectId: "project-1" });
    // project-2 lists no agents of its own: it is answered whole, with nothing to read.
    expect(opened.map((session) => session.spec.projectId)).toEqual(["project-1"]);
    expect(opened[0]!.calls[0]!.args).toMatchObject({ terminalIds: ["t-a", "t-b"] });
    expect(answer).toMatchObject({
      status: "done",
      projects: [
        {
          status: "done",
          projectId: "project-1",
          complete: true,
          result: { terminals: [{ terminalId: "t-a" }, { terminalId: "t-b" }] },
        },
        { status: "done", projectId: "project-2", result: null, complete: true, omitted: 0 },
      ],
    });
    relay.dispose();
  });

  it("says a project's agents couldn't be listed, and a partial list is no whole one", async () => {
    const none = harness([["link-1", "sender-a"]]);
    await expect(
      none.links[0]!.ask(
        AssistantLinkMethod.STATUS,
        payload({ projects: [{ projectId: "project-1" }] })
      )
    ).resolves.toEqual({
      status: "done",
      projects: [{ status: "failed", projectId: "project-1", reason: "agents-unsupported" }],
    });
    expect(none.opened).toHaveLength(0);
    none.relay.dispose();

    // A project this host doesn't have is never one with no agents.
    const readAgents = vi.fn(async () => ({
      coverage: "ok" as const,
      observedAt: 7,
      complete: true,
      omitted: 0,
      entries: [],
    }));
    const gone = harness([["link-1", "sender-a"]], {
      readAgents,
      hasProject: async () => false,
    });
    await expect(
      gone.links[0]!.ask(
        AssistantLinkMethod.STATUS,
        payload({ projects: [{ projectId: "project-1" }] })
      )
    ).resolves.toEqual({
      status: "done",
      projects: [{ status: "refused", projectId: "project-1", reason: "no-project" }],
    });
    expect(readAgents).not.toHaveBeenCalled();
    gone.relay.dispose();

    const stale = harness(
      [["link-1", "sender-a"]],
      {
        readAgents: async () => ({
          coverage: "stale" as const,
          observedAt: 7,
          complete: false,
          omitted: 3,
          entries: [live("t-a", "project-1", "worker")],
        }),
      },
      async () => statusAnswer("t-a")
    );
    await expect(
      stale.links[0]!.ask(
        AssistantLinkMethod.STATUS,
        payload({ projects: [{ projectId: "project-1" }] })
      )
    ).resolves.toMatchObject({
      projects: [{ status: "done", projectId: "project-1", complete: false, omitted: 3 }],
    });
    stale.relay.dispose();
  });

  it("refuses without reading while this host's own setting is off, or once it goes off", async () => {
    const off = harness([["link-1", "sender-a"]], { acceptsRemoteControl: () => false });
    await expect(off.links[0]!.ask(AssistantLinkMethod.STATUS, payload())).resolves.toEqual({
      status: "refused",
      reason: "control-off",
    });
    expect(off.opened).toHaveLength(0);
    off.relay.dispose();

    let consent = true;
    const revoked = harness(
      [["link-1", "sender-a"]],
      { acceptsRemoteControl: () => consent },
      async () => {
        consent = false;
        return statusAnswer("t-1");
      }
    );
    await expect(revoked.links[0]!.ask(AssistantLinkMethod.STATUS, payload())).resolves.toEqual({
      status: "refused",
      reason: "control-off",
    });
    revoked.relay.dispose();
  });

  it("reads nothing for a session that proved no sender", async () => {
    const { links, opened, relay } = harness([["link-1", null]]);
    await expect(links[0]!.ask(AssistantLinkMethod.STATUS, payload())).rejects.toMatchObject({
      code: "PERMISSION",
    });
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("answers each project for itself: missing, an error, not a status, or out of time", async () => {
    const answers: Array<() => Promise<CallToolResult>> = [
      async () => buildToolError({ code: "TIER_NOT_PERMITTED", message: "no" }),
      async () => ({ content: [{ type: "text", text: "not a status" }] }),
      () => new Promise<CallToolResult>(() => {}),
    ];
    const { links, relay } = harness(
      [["link-1", "sender-a"]],
      { hasProject: async (projectId) => projectId !== "project-0" },
      () => answers.shift()!()
    );
    const answer = await links[0]!.ask(
      AssistantLinkMethod.STATUS,
      payload({
        projects: [
          { projectId: "project-0", terminalIds: ["t-0"] },
          { projectId: "project-1", terminalIds: ["t-1"] },
          { projectId: "project-2", terminalIds: ["t-2"] },
          { projectId: "project-3", terminalIds: ["t-3"] },
        ],
        runMs: 500,
      })
    );
    expect(answer).toEqual({
      status: "done",
      projects: [
        { status: "refused", projectId: "project-0", reason: "no-project" },
        { status: "failed", projectId: "project-1", reason: "tool-error" },
        { status: "failed", projectId: "project-2", reason: "unreadable" },
        { status: "failed", projectId: "project-3", reason: "timeout" },
      ],
    });
    relay.dispose();
  });

  it("sends every tail as each project read it: the Shell shares the room out, not the host", async () => {
    const tail = "z".repeat(40_000);
    const { links, relay } = harness([["link-1", "sender-a"]], {}, async () => {
      const result = {
        terminals: [
          { terminalId: "t-1", agentId: "claude", agentState: "working", recentOutput: tail },
        ],
        source: "pty",
        unavailableFields: [],
      };
      return buildToolCallResult(result, { structuredContent: result });
    });
    const answer = (await links[0]!.ask(
      AssistantLinkMethod.STATUS,
      payload({
        projects: Array.from({ length: 6 }, (_, index) => ({
          projectId: `project-${index}`,
          terminalIds: ["t-1"],
        })),
      })
    )) as { projects: Array<{ result: { terminals: Array<{ recentOutput: string }> } }> };
    // Well past one relayed call's answer, and every tail whole.
    expect(JSON.stringify(answer).length).toBeGreaterThan(MAX_RELAY_RESULT_BYTES);
    for (const project of answer.projects) {
      expect(project.result.terminals[0]!.recentOutput).toBe(tail);
    }
    relay.dispose();
  });

  it("keeps no record of a read: the same project read twice runs twice", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {}, async () =>
      statusAnswer("t-1")
    );
    const once = payload({ projects: [{ projectId: "project-1", terminalIds: ["t-1"] }] });
    await links[0]!.ask(AssistantLinkMethod.STATUS, once);
    await links[0]!.ask(AssistantLinkMethod.STATUS, once);
    expect(opened).toHaveLength(1);
    const [first, second] = opened[0]!.calls;
    expect(second).toBeDefined();
    expect(first!.callId).not.toBe(second!.callId);
    relay.dispose();
  });
});

describe("installHostMcpRelay cancels (#17985)", () => {
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  /** A tool that runs until its request is aborted, as the SDK's wait ends on a cancel. */
  function stoppableTool() {
    const reached = deferred<AbortSignal>();
    const finish = deferred<CallToolResult>();
    const callTool = vi.fn(
      (_tool: string, _args: Record<string, unknown>, options: { signal?: AbortSignal }) =>
        new Promise<CallToolResult>((resolve, reject) => {
          reached.resolve(options.signal!);
          options.signal?.addEventListener("abort", () => reject(new Error("Request aborted")), {
            once: true,
          });
          void finish.promise.then(resolve);
        })
    );
    const openSession: HostMcpRelayDeps["openSession"] = async () => ({
      isOpen: () => true,
      callTool,
      close: () => {},
    });
    return { reached: reached.promise, finish: finish.resolve, callTool, openSession };
  }

  const cancel = (link: FakeLink, payload: { helpSessionId?: string; callId?: string } = {}) =>
    link.ask(AssistantLinkMethod.MCP_CANCEL, {
      helpSessionId: "help-1",
      callId: "call-1",
      ...payload,
    });

  it("stops a running call's tool when its Shell cancels it, and answers a resend the same", async () => {
    const tool = stoppableTool();
    const { links, relay } = harness([["link-1", "sender-a"]], { openSession: tool.openSession });
    const answer = links[0]!.call({});
    const signal = await tool.reached;

    await expect(cancel(links[0]!)).resolves.toEqual({});
    expect(signal.aborted).toBe(true);
    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "after" });
    // A second cancel is harmless, and the call's record stands for its resend.
    await expect(cancel(links[0]!)).resolves.toEqual({});
    await expect(links[0]!.call({ resend: true })).resolves.toEqual({
      status: "cancelled",
      dispatch: "after",
    });
    expect(tool.callTool).toHaveBeenCalledTimes(1);
    relay.dispose();
  });

  it("takes the cancel over another session the same sender proved", async () => {
    const tool = stoppableTool();
    const { links, relay } = harness(
      [
        ["link-1", "sender-a"],
        ["link-2", "sender-a"],
      ],
      { openSession: tool.openSession }
    );
    const answer = links[0]!.call({});
    const signal = await tool.reached;

    await cancel(links[1]!);
    expect(signal.aborted).toBe(true);
    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "after" });
    relay.dispose();
  });

  it("never lets another sender or another help session stop a call", async () => {
    const tool = stoppableTool();
    const { links, relay } = harness(
      [
        ["link-1", "sender-a"],
        ["link-2", "sender-b"],
      ],
      { openSession: tool.openSession }
    );
    const answer = links[0]!.call({});
    const signal = await tool.reached;

    await expect(cancel(links[1]!)).resolves.toEqual({});
    await expect(cancel(links[0]!, { helpSessionId: "help-2" })).resolves.toEqual({});
    expect(signal.aborted).toBe(false);
    tool.finish({ content: [{ type: "text", text: "ok" }] });
    await expect(answer).resolves.toEqual({
      status: "done",
      result: { isError: false, structured: null, text: "ok" },
    });
    relay.dispose();
  });

  it("refuses a cancel from a link that proved no sender", async () => {
    const { links, relay } = harness([["link-1", null]]);
    await expect(cancel(links[0]!)).rejects.toMatchObject({ code: "PERMISSION" });
    relay.dispose();
  });

  it("runs nothing of a call whose cancel arrived before it", async () => {
    const { links, opened, relay } = harness([["link-1", "sender-a"]]);

    await expect(cancel(links[0]!)).resolves.toEqual({});
    await expect(links[0]!.call({})).resolves.toEqual({ status: "cancelled", dispatch: "before" });
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("stops a call cancelled while it is still being admitted, before its tool", async () => {
    const project = deferred<boolean>();
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {
      hasProject: () => project.promise,
    });
    const answer = links[0]!.call({});
    await cancel(links[0]!);
    project.resolve(true);

    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "before" });
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("stops a call cancelled while its session opens, leaving that session to the next call", async () => {
    const opening = deferred();
    const entered = deferred();
    const calls: string[] = [];
    let opens = 0;
    const { links, relay } = harness([["link-1", "sender-a"]], {
      openSession: async () => {
        opens += 1;
        entered.resolve();
        await opening.promise;
        return {
          isOpen: () => true,
          callTool: async (_tool, _args, options) => {
            calls.push(options.callId);
            return { content: [{ type: "text", text: "ok" }] };
          },
          close: () => {},
        };
      },
    });
    const answer = links[0]!.call({});
    // Past admission, and opening its session, when the cancel comes.
    await entered.promise;
    await cancel(links[0]!);
    opening.resolve();

    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "before" });
    await expect(links[0]!.call({ callId: "call-2" })).resolves.toMatchObject({ status: "done" });
    expect(calls).toEqual(["call-2"]);
    // The next call took the session the cancelled one opened.
    expect(opens).toBe(1);
    relay.dispose();
  });

  it("answers a call cancelled while admitted as cancelled, whatever admission then found", async () => {
    const project = deferred<boolean>();
    const { links, opened, relay } = harness([["link-1", "sender-a"]], {
      hasProject: () => project.promise,
    });
    const answer = links[0]!.call({});
    await cancel(links[0]!);
    project.resolve(false);

    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "before" });
    await expect(links[0]!.call({ resend: true })).resolves.toEqual({
      status: "cancelled",
      dispatch: "before",
    });
    expect(opened).toHaveLength(0);
    relay.dispose();
  });

  it("refuses an early cancel past what one sender may have waiting, still stopping a running call", async () => {
    const tool = stoppableTool();
    const { links, relay } = harness([["link-1", "sender-a"]], { openSession: tool.openSession });
    const answer = links[0]!.call({ callId: "running" });
    const signal = await tool.reached;
    for (let index = 0; index < RELAY_MAX_PENDING_CANCELS; index += 1) {
      await cancel(links[0]!, { callId: `early-${index}` });
    }

    await expect(cancel(links[0]!, { callId: "one-more" })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    await cancel(links[0]!, { callId: "running" });
    expect(signal.aborted).toBe(true);
    await expect(answer).resolves.toEqual({ status: "cancelled", dispatch: "after" });
    relay.dispose();
  });
});
