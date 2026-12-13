import { describe, expect, it } from "vitest";
import {
  auditVerbatimArgKeys,
  projectAuditArgs,
  projectAuditResult,
  projectRelayedAuditArgs,
} from "../auditResultProjection.js";
import { summarizeMcpArgs, summarizeMcpResult } from "../../../../shared/utils/mcpArgsSummary.js";

const TOOL = "terminal.readLastMessageOwned";
const PROSE = "PROSE-SENTINEL the agent's private hand-off";
const QUESTION = "QUESTION-SENTINEL which database?";

const OK_RESULT = {
  status: "ok",
  provider: "claude",
  message: {
    id: "msg_1",
    text: PROSE,
    truncated: false,
    recordedAt: 1,
    stopReason: "end_turn",
    nextCursor: "CURSOR-SENTINEL",
  },
  unansweredToolUses: [
    { id: "toolu_q", name: "AskUserQuestion", input: { questions: [{ question: QUESTION }] } },
    { id: "toolu_b", name: "Bash" },
  ],
  newerRecordsFollow: false,
  fileUpdatedAt: 1,
};

describe("projectAuditResult — terminal.readLastMessageOwned (#12479)", () => {
  it("keeps the shape of a reply and none of its content", () => {
    const projected = projectAuditResult(TOOL, OK_RESULT);

    expect(projected).toEqual({
      status: "ok",
      provider: "claude",
      messageChars: PROSE.length,
      unansweredToolNames: ["AskUserQuestion", "Bash"],
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("SENTINEL");
    expect(serialized).not.toContain("msg_1");
  });

  it("keeps an unavailable result's reason", () => {
    expect(projectAuditResult(TOOL, { status: "unavailable", reason: "store-unknown" })).toEqual({
      status: "unavailable",
      reason: "store-unknown",
    });
  });

  it("reports a reply with no text as no characters rather than zero", () => {
    const projected = projectAuditResult(TOOL, { ...OK_RESULT, message: null });

    expect(projected).toMatchObject({ messageChars: null });
  });

  // A projection that fell back to the raw value on an unexpected shape would
  // put the text straight back in the moment the shape drifted.
  it("reduces a result of any other shape to a marker, never the raw value", () => {
    for (const odd of [PROSE, null, [PROSE], { text: PROSE }, { status: "weird", text: PROSE }]) {
      expect(projectAuditResult(TOOL, odd)).toEqual({ status: "unrecognized" });
    }
    expect(
      projectAuditResult(TOOL, { status: "unavailable", reason: PROSE, detail: PROSE })
    ).toEqual({ status: "unavailable", reason: null });
    expect(
      JSON.stringify(
        projectAuditResult(TOOL, {
          ...OK_RESULT,
          provider: PROSE,
          unansweredToolUses: [{ name: 42, input: PROSE }, PROSE],
        })
      )
    ).not.toContain("SENTINEL");
  });

  it("passes every other tool's result through unchanged", () => {
    const result = { text: PROSE };

    expect(projectAuditResult("terminal.getOutput", result)).toBe(result);
    // A lookup table that inherited from Object would treat these as tools.
    expect(projectAuditResult("constructor", result)).toBe(result);
    expect(projectAuditResult("__proto__", result)).toBe(result);
  });
});

describe("projectAuditResult — handback carriers (#12488)", () => {
  const HANDBACK_TEXT = "HANDBACK-SENTINEL fixed the auth bug";
  const handback = {
    message: HANDBACK_TEXT,
    report: "needs-you",
    observedAt: 1_700_000_000_000,
    submissionToken: "tok-1",
    truncated: false,
  };
  const reduced = {
    messageChars: HANDBACK_TEXT.length,
    // Which marker the agent printed is its shape, not its words (#16190).
    report: "needs-you",
    observedAt: 1_700_000_000_000,
    submissionToken: "tok-1",
    truncated: false,
  };

  it("reduces the handback on each status row and keeps everything else", () => {
    const result = {
      terminals: [
        { terminalId: "t1", agentState: "waiting", lastHandback: handback },
        { terminalId: "t2", agentState: "working" },
      ],
      source: "renderer",
      unavailableFields: [],
    };

    const projected = projectAuditResult("terminal.getStatus", result);

    expect(projected).toEqual({
      terminals: [
        { terminalId: "t1", agentState: "waiting", lastHandback: reduced },
        { terminalId: "t2", agentState: "working" },
      ],
      source: "renderer",
      unavailableFields: [],
    });
    expect(JSON.stringify(projected)).not.toContain("SENTINEL");
  });

  it("reduces a submission's captured output to its shape and keeps the record (#16210)", () => {
    const answer = "SENTINEL the answer the worker wrote";
    const projected = projectAuditResult("terminal.getStatus", {
      terminals: [
        {
          terminalId: "t1",
          submission: {
            token: "tok-1",
            phase: "pty_written",
            at: 5,
            output: { text: answer, truncated: true, state: "capturing" },
          },
        },
        { terminalId: "t2", submission: { token: "tok-1", phase: "unknown" } },
      ],
      source: "pty",
    });

    expect(projected).toEqual({
      terminals: [
        {
          terminalId: "t1",
          submission: {
            token: "tok-1",
            phase: "pty_written",
            at: 5,
            output: { textChars: answer.length, truncated: true, state: "capturing" },
          },
        },
        { terminalId: "t2", submission: { token: "tok-1", phase: "unknown" } },
      ],
      source: "pty",
    });
    expect(JSON.stringify(projected)).not.toContain("SENTINEL");
  });

  it("reduces the handback on a single wait and on each batched row", () => {
    const single = projectAuditResult("terminal.waitUntilIdle", {
      terminalId: "t1",
      busyState: "idle",
      trackingState: "tracked",
      timedOut: false,
      lastHandback: handback,
    });
    const batch = projectAuditResult("terminal.waitUntilIdleBatch", {
      mode: "first",
      results: [{ terminalId: "t1", settled: true, lastHandback: handback }],
      settledTerminalIds: ["t1"],
      timedOut: false,
    });

    expect(single).toMatchObject({ terminalId: "t1", lastHandback: reduced });
    expect(batch).toMatchObject({ results: [{ terminalId: "t1", lastHandback: reduced }] });
    expect(JSON.stringify([single, batch])).not.toContain("SENTINEL");
  });

  it("keeps a done report as done", () => {
    const projected = projectAuditResult("terminal.waitUntilIdle", {
      terminalId: "t1",
      lastHandback: { ...handback, report: "done" },
    });

    expect(projected).toMatchObject({ lastHandback: { ...reduced, report: "done" } });
  });

  it("records no report it doesn't recognise", () => {
    const projected = projectAuditResult("terminal.waitUntilIdle", {
      terminalId: "t1",
      lastHandback: { message: null, report: "HANDBACK-SENTINEL", observedAt: 5, truncated: false },
    });

    expect(projected).toMatchObject({ lastHandback: { report: undefined } });
    expect(JSON.stringify(projected)).not.toContain("SENTINEL");
  });

  it("records a bare handback as having no message", () => {
    const projected = projectAuditResult("terminal.waitUntilIdle", {
      terminalId: "t1",
      lastHandback: { message: null, observedAt: 5, truncated: false },
    });

    expect(projected).toEqual({
      terminalId: "t1",
      lastHandback: {
        messageChars: null,
        observedAt: 5,
        submissionToken: undefined,
        truncated: false,
      },
    });
  });

  it("leaves a result without a handback untouched", () => {
    const result = {
      terminalId: "t1",
      busyState: "idle",
      trackingState: "tracked",
      timedOut: false,
    };
    expect(projectAuditResult("terminal.waitUntilIdle", result)).toEqual(result);
  });
});

describe("another assistant's reply read off its screen (#13496)", () => {
  it("keeps its source and size, never its words", () => {
    const projected = projectAuditResult(TOOL, {
      status: "observed",
      source: "handback",
      text: PROSE,
      truncated: false,
    });
    expect(projected).toEqual({
      status: "observed",
      source: "handback",
      textChars: PROSE.length,
      truncated: false,
    });
    expect(JSON.stringify(summarizeMcpResult(projected))).not.toContain("PROSE-SENTINEL");
  });

  it("drops a source it doesn't know", () => {
    expect(
      projectAuditResult(TOOL, { status: "observed", source: PROSE, text: "x" })
    ).toMatchObject({ source: null, textChars: 1 });
  });
});

describe("host.list audit projection (#13493)", () => {
  it("names hosts by id and counts their projects, never naming one", () => {
    const projected = projectAuditResult("host.list", {
      hosts: [
        {
          hostId: "studio",
          name: "Greg's studio",
          projects: [{ projectId: "p-1", name: "PROJECT-SENTINEL" }],
          projectInventory: { complete: false, nextCursor: "CURSOR-SENTINEL" },
        },
        { hostId: "laptop", name: "laptop", projects: null, projectInventory: null },
        { hostId: "mini", name: "mini", projects: [], projectInventory: { complete: true } },
      ],
    });
    expect(projected).toEqual({
      hostCount: 3,
      hostIds: ["studio", "laptop", "mini"],
      projectCounts: [1, null, 0],
      projectsComplete: [false, null, true],
    });
    expect(JSON.stringify(projected)).not.toContain("PROJECT-SENTINEL");
    expect(JSON.stringify(projected)).not.toContain("CURSOR-SENTINEL");
  });

  it("records that a call searched or paged, never what it searched for (#14457)", () => {
    const projected = projectAuditArgs("host.list", {
      hostId: "studio",
      projectQuery: "QUERY-SENTINEL",
      projectCursor: "CURSOR-SENTINEL",
    });
    expect(projected).toEqual({
      includeAgents: false,
      projectId: null,
      hostId: "studio",
      projectQuery: true,
      projectCursor: true,
      sampleLocalLoad: false,
    });
    expect(projectAuditArgs("host.list", { hostId: "local", sampleLocalLoad: true })).toMatchObject(
      { hostId: "local", sampleLocalLoad: true }
    );
  });
});

describe("plugin.capturePanel audit projection (#13384)", () => {
  it("records the capture's size and message count, never the pixels or the messages", () => {
    const data = Buffer.from("PIXEL-SENTINEL").toString("base64");
    const projected = projectAuditResult("plugin.capturePanel", {
      panelId: "p1",
      pluginId: "acme.dashboard",
      image: { mimeType: "image/png", data, width: 300, height: 200 },
      consoleScope: "plugin",
      consoleMessages: [{ level: "error", message: "MESSAGE-SENTINEL" }],
    });

    expect(projected).toEqual({
      width: 300,
      height: 200,
      imageBytes: Buffer.byteLength(data, "base64"),
      consoleMessageCount: 1,
    });
    const audited = JSON.stringify(summarizeMcpResult(projected));
    expect(audited).not.toContain(data);
    expect(audited).not.toContain("MESSAGE-SENTINEL");
  });

  it("reduces a result of another shape to a marker", () => {
    expect(projectAuditResult("plugin.capturePanel", { pngBase64: "x" })).toEqual({
      status: "unrecognized",
    });
  });
});

describe("project.runCommand audit entries keep the command, never its output (#13495)", () => {
  const OUTPUT = "OUTPUT-SENTINEL token=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const COMMAND = "git -C /repo/worktrees/feature-a log --oneline -20 --decorate --no-color";
  const scrub = (value: string) => value;

  it("keeps a command longer than the inline limit whole in the summary", () => {
    const summary = summarizeMcpArgs(
      projectAuditArgs("project.runCommand", {
        projectId: "proj-1",
        command: COMMAND,
        cwd: "/repo",
        stray: "x".repeat(80),
      }),
      scrub,
      auditVerbatimArgKeys("project.runCommand")
    );

    expect(COMMAND.length).toBeGreaterThan(50);
    expect(JSON.parse(summary)).toEqual({
      projectId: "proj-1",
      command: COMMAND,
      cwd: "/repo",
      timeoutMs: null,
    });
  });

  it("records how a run ended and how much it printed, never what", () => {
    const projected = projectAuditResult("project.runCommand", {
      projectId: "proj-1",
      cwd: "/repo",
      exitCode: 1,
      signalName: null,
      durationMs: 42,
      timedOut: false,
      aborted: false,
      output: OUTPUT,
      outputTruncated: true,
    });

    expect(JSON.stringify(projected)).not.toContain("SENTINEL");
    expect(summarizeMcpResult(projected)).not.toContain("SENTINEL");
    expect(projected).toEqual({
      exitCode: 1,
      signalName: null,
      timedOut: false,
      aborted: false,
      durationMs: 42,
      outputChars: OUTPUT.length,
      outputTruncated: true,
    });
  });

  it("reduces a result of another shape to a marker", () => {
    expect(projectAuditResult("project.runCommand", OUTPUT)).toEqual({ status: "unrecognized" });
  });

  it("keeps every other tool's long strings collapsed", () => {
    expect(auditVerbatimArgKeys("terminal.sendCommand")).toBeUndefined();
  });
});

describe("host.call audit projection (#13493)", () => {
  const CALL_ID = "8f14e45f-ceea-467a-9b2c-5a1f6a2b9c11";

  it("keeps the host, tool and callId, and the tool's own arguments flat, never short prompts", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "studio-01",
      projectId: "not a uuid",
      tool: "agent.launch",
      callId: CALL_ID,
      args: { agentId: "claude", prompt: "rm -rf now", notify: false },
    });

    expect(projected).toEqual({
      hostId: "studio-01",
      projectId: null,
      tool: "agent.launch",
      callId: CALL_ID,
      newCallId: null,
      "args.agentId": "claude",
      "args.prompt": "<string: 10 chars>",
      "args.notify": false,
    });
    expect(summarizeMcpArgs(projected)).not.toContain("rm -rf");
  });

  it("keeps the caller's own id for a first send, so its resend reads as the same call (#14240)", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "studio-01",
      tool: "terminal.sendCommandOwned",
      newCallId: CALL_ID,
      args: {},
    }) as Record<string, unknown>;

    expect(projected).toMatchObject({ callId: null, newCallId: CALL_ID });
  });

  it("marks a throwaway target, and keeps what it types to its length (#14444)", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "studio-01",
      throwaway: true,
      tool: "throwaway.sendCommand",
      args: { runId: "run-1", command: "/usage" },
    }) as Record<string, unknown>;

    expect(projected).toMatchObject({
      hostId: "studio-01",
      projectId: null,
      throwaway: true,
      tool: "throwaway.sendCommand",
      "args.runId": "run-1",
      "args.command": "<string: 6 chars>",
    });
    expect(JSON.stringify(projected)).not.toContain("/usage");
  });

  it("applies the relayed tool's own projection, and keeps what it names to its length", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "studio-01",
      tool: "project.runCommand",
      args: { projectId: "p", command: "COMMAND-SENTINEL", timeoutMs: 5, extra: "dropped" },
    }) as Record<string, unknown>;

    expect(projected["args.command"]).toBe(`<string: ${"COMMAND-SENTINEL".length} chars>`);
    expect(projected["args.timeoutMs"]).toBe(5);
    expect(Object.hasOwn(projected, "args.extra")).toBe(false);
    expect(JSON.stringify(projected)).not.toContain("COMMAND-SENTINEL");
  });

  it("keeps a plugin tool call to its plugin, tool and argument names (#18254)", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "local",
      tool: "plugin.callTool",
      args: {
        pluginInstanceId: "acme.ledger",
        tool: "lookup",
        arguments: { id: "VALUE-SENTINEL", note: "more" },
      },
    }) as Record<string, unknown>;

    expect(projected).toMatchObject({
      tool: "plugin.callTool",
      "args.pluginInstanceId": "acme.ledger",
      "args.tool": "lookup",
      "args.argumentNames": "id, note",
    });
    expect(JSON.stringify(projected)).not.toContain("VALUE-SENTINEL");

    const unnamed = projectAuditArgs("host.call", {
      hostId: "local",
      tool: "plugin.callTool",
      args: { pluginInstanceId: "say hello to the team", tool: "two words", arguments: "x" },
    }) as Record<string, unknown>;
    expect(unnamed).toMatchObject({
      "args.pluginInstanceId": null,
      "args.tool": null,
      "args.argumentNames": null,
    });
  });

  it("keeps a plugin tool list to its plugin, page and argument names, however malformed (#18256)", () => {
    const projected = projectAuditArgs("host.call", {
      hostId: "studio-01",
      tool: "plugin.tools",
      args: { pluginInstanceId: "acme.ledger", cursor: "12" },
    }) as Record<string, unknown>;
    expect(projected).toMatchObject({
      "args.pluginInstanceId": "acme.ledger",
      "args.cursor": "12",
      "args.argumentNames": "pluginInstanceId, cursor",
    });

    const malformed = projectAuditArgs("host.call", {
      hostId: "studio-01",
      tool: "plugin.tools",
      args: { cursor: "VALUE-SENTINEL", customer: "OTHER-SENTINEL" },
    }) as Record<string, unknown>;
    expect(malformed).toMatchObject({
      "args.cursor": null,
      "args.argumentNames": "cursor, customer",
    });
    expect(JSON.stringify(malformed)).not.toContain("SENTINEL");
    // Only a plugin instance key's shape is kept, a project's own included.
    for (const [given, kept] of [
      ["jane@example.com", null],
      ["jdoe", null],
      [
        `project__${"a".repeat(64)}__installed__acme.ledger`,
        `project__${"a".repeat(64)}__installed__acme.ledger`,
      ],
    ]) {
      expect(
        projectAuditArgs("host.call", {
          hostId: "studio-01",
          tool: "plugin.tools",
          args: { pluginInstanceId: given },
        })
      ).toMatchObject({ "args.pluginInstanceId": kept });
    }
    // The host's own record of the list reads the same projection.
    expect(
      JSON.stringify(
        projectAuditArgs("plugin.tools", { cursor: "VALUE-SENTINEL", customer: "OTHER-SENTINEL" })
      )
    ).not.toContain("SENTINEL");
  });

  it("drops a tool name that isn't one, and never projects a relay of a relay", () => {
    expect(
      projectAuditArgs("host.call", {
        hostId: "studio-01",
        tool: "say hello to the team",
        args: { prompt: "x" },
      })
    ).toEqual({ hostId: "studio-01", projectId: null, tool: null, callId: null, newCallId: null });
    expect(
      projectAuditArgs("host.call", {
        hostId: "studio-01",
        tool: "host.call",
        args: { tool: "agent.launch", args: { prompt: "nested" } },
      })
    ).toEqual({
      hostId: "studio-01",
      projectId: null,
      tool: "host.call",
      callId: null,
      newCallId: null,
    });
  });

  it("keeps nothing anyone wrote when the host audits a call relayed to it, however short", () => {
    const projected = projectRelayedAuditArgs("agent.launch", {
      agentId: "claude",
      prompt: "fix it",
      notify: false,
    });

    expect(projected).toEqual({
      agentId: "claude",
      prompt: "<string: 6 chars>",
      notify: false,
    });
    expect(
      projectRelayedAuditArgs("agent.launch", { systemPrompt: "be terse", title: "Fix login" })
    ).toEqual({ systemPrompt: "<string: 8 chars>", title: "<string: 9 chars>" });
    expect(projectRelayedAuditArgs("terminal.sendKeys", { choose: "2" })).toEqual({
      choose: "<string: 1 chars>",
    });
    // A tool with a projection of its own keeps it, and its text to its length.
    expect(
      projectRelayedAuditArgs("project.runCommand", { projectId: "p", command: "ls", extra: "x" })
    ).toEqual({ projectId: "p", command: "<string: 2 chars>", cwd: null, timeoutMs: null });
  });

  it("records only the outcome, callId and whether the tool failed, never its result", () => {
    const projected = projectAuditResult("host.call", {
      outcome: "ok",
      detail: null,
      retryAfterMs: null,
      callId: CALL_ID,
      result: { isError: false, structured: { output: "OUTPUT-SENTINEL" }, text: null },
    });

    expect(projected).toEqual({ outcome: "ok", callId: CALL_ID, isError: false });
    expect(JSON.stringify(summarizeMcpResult(projected))).not.toContain("OUTPUT-SENTINEL");
    expect(projectAuditResult("host.call", "nope")).toEqual({ status: "unrecognized" });
  });
});

describe("host.ensureProject audit (#14140)", () => {
  it("records where it stands, never a host's paths or the questions' words", () => {
    const result = projectAuditResult("host.ensureProject", {
      outcome: "ok",
      detail: null,
      retryAfterMs: null,
      hostId: "studio-01",
      answer: {
        status: "question",
        questions: [
          {
            reason: "multiple_copies",
            detail: "PROSE-SENTINEL",
            accept: null,
            copies: [
              { path: "/PATH-SENTINEL", name: "app", registered: true, matchedBy: "remote-url" },
            ],
          },
        ],
      },
    });
    const args = projectAuditArgs("host.ensureProject", {
      hostId: "studio-01",
      worktree: true,
      worktreePath: "/PATH-SENTINEL/wt",
      copy: "/PATH-SENTINEL",
      accept: ["unpushed"],
    });

    expect(result).toEqual({
      outcome: "ok",
      hostId: "studio-01",
      status: "question",
      projectId: null,
      how: null,
      questions: ["multiple_copies"],
    });
    expect(args).toEqual({
      hostId: "studio-01",
      worktree: true,
      worktreePath: "<path>",
      copy: "<path>",
      accept: "unpushed",
    });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditArgs("host.ensureProject", { hostId: "h", copy: "new" })).toMatchObject({
      copy: "new",
    });
    // A call refused for its arguments is audited too, keeping only answers the schema names.
    expect(
      projectAuditArgs("host.ensureProject", {
        hostId: "h",
        accept: ["unpushed", "/srv/PATH-SENTINEL", 3],
      })
    ).toMatchObject({ accept: "unpushed" });
  });
});

describe("host.settings audit (#14167)", () => {
  it("records the hosts, settings and outcomes, never a value, name, detail or ticket", () => {
    const result = projectAuditResult("host.settings", {
      outcome: "ok",
      detail: "PROSE-SENTINEL",
      retryAfterMs: null,
      ticket: "TICKET-SENTINEL",
      hosts: [
        {
          hostId: "studio-01",
          name: "NAME-SENTINEL",
          outcome: "conflict",
          detail: "PROSE-SENTINEL",
          settings: [
            {
              key: "agentDefaults.defaultAgent",
              value: "VALUE-SENTINEL",
              proposed: "VALUE-SENTINEL",
            },
            { key: "KEY-SENTINEL", value: 1 },
          ],
        },
      ],
    });
    const args = projectAuditArgs("host.settings", {
      operation: "preview",
      hostIds: ["studio-01"],
      patch: { "agentDefaults.defaultAgent": "VALUE-SENTINEL", "KEY-SENTINEL": true },
      ticket: "TICKET-SENTINEL",
    });

    expect(result).toEqual({
      outcome: "ok",
      ticketed: true,
      hosts: [{ hostId: "studio-01", outcome: "conflict", keys: ["agentDefaults.defaultAgent"] }],
    });
    expect(args).toMatchObject({
      operation: "preview",
      keys: ["agentDefaults.defaultAgent"],
      ticketed: true,
    });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditResult("host.settings", "nope")).toEqual({ status: "unrecognized" });
  });
});

describe("host.watch audit (#14463)", () => {
  it("records which watches and where each stands, never the note, name, detail or figures", () => {
    const watch = {
      watchId: "hw-0b7a1c2e-0000-4000-8000-000000000001",
      hostId: "studio-01",
      hostName: "NAME-SENTINEL",
      condition: {
        connection: null,
        memoryAvailableBytesAtLeast: 1,
        cpuIdleCoresAtLeast: null,
        memoryPressureAtMost: null,
      },
      note: "NOTE-SENTINEL",
      armedAt: 1,
      expiresAt: 2,
      status: "fired",
      endedAt: 2,
      lostReason: null,
      observed: {
        observedAt: 2,
        link: "connected",
        lastSeenAt: 2,
        load: { temperatureZone: "ZONE-SENTINEL" },
      },
      delivery: "held",
    };
    const result = projectAuditResult("host.watch", {
      outcome: "ok",
      detail: "PROSE-SENTINEL",
      retryAfterMs: null,
      armed: false,
      watches: [watch, { status: "STATUS-SENTINEL" }],
      observed: { link: "connected", load: { temperatureZone: "ZONE-SENTINEL" } },
    });
    const args = projectAuditArgs("host.watch", {
      operation: "arm",
      hostId: "studio-01",
      memoryAvailableBytesAtLeast: 1,
      note: "NOTE-SENTINEL",
    });

    expect(result).toMatchObject({
      outcome: "ok",
      armed: false,
      watches: [
        {
          watchId: "hw-0b7a1c2e-0000-4000-8000-000000000001",
          hostId: "studio-01",
          on: "capacity",
          status: "fired",
          delivery: "held",
        },
        { watchId: null, status: null },
      ],
    });
    expect(args).toMatchObject({ operation: "arm", memoryAvailableBytesAtLeast: 1, noted: true });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditResult("host.watch", "nope")).toEqual({ status: "unrecognized" });
    expect(
      JSON.stringify(projectAuditArgs("host.watch", { note: "NOTE-SENTINEL", operation: 5 }))
    ).not.toContain("SENTINEL");
  });

  it("records an agent watch as one, never who it named waiting or where (#16188)", () => {
    const result = projectAuditResult("host.watch", {
      outcome: "ok",
      detail: null,
      retryAfterMs: null,
      armed: true,
      watches: [
        {
          watchId: "hw-0b7a1c2e-0000-4000-8000-000000000002",
          hostId: null,
          hostName: null,
          condition: {
            connection: null,
            memoryAvailableBytesAtLeast: null,
            cpuIdleCoresAtLeast: null,
            memoryPressureAtMost: null,
            agentsWaiting: { waitingReasons: ["approval"], projectId: "PROJECT-SENTINEL" },
          },
          status: "armed",
          lostReason: null,
          delivery: "none",
        },
      ],
      observed: null,
      agents: {
        matches: [{ terminalId: "TERMINAL-SENTINEL", worktreeId: "/PATH-SENTINEL" }],
        omitted: 0,
        hosts: [{ hostId: "studio", name: "NAME-SENTINEL", hears: "events" }],
      },
    });
    const args = projectAuditArgs("host.watch", {
      operation: "arm",
      agentsWaiting: true,
      waitingReasons: ["approval", "REASON-SENTINEL", "any"],
      projectId: "p1",
      note: "NOTE-SENTINEL",
    });

    expect(result).toMatchObject({ watches: [{ hostId: null, on: "agents", status: "armed" }] });
    expect(args).toMatchObject({
      operation: "arm",
      agentsWaiting: true,
      waitingReasons: ["approval", "any"],
      projectId: "p1",
      noted: true,
    });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
  });
});

describe("host.watch audit on plugins' notifications (#18154)", () => {
  const id = "0b7a1c2e-0000-4000-8000-000000000003";
  const summary = {
    notificationId: id,
    pluginId: "PLUGIN-SENTINEL",
    pluginName: "NAME-SENTINEL",
    projectId: "p1",
    dedupeKey: "KEY-SENTINEL",
    severity: "warning",
    createdAt: 1,
  };

  it("records which notifications were handed over or read, never their words, key or plugin", () => {
    const armed = projectAuditResult("host.watch", {
      outcome: "ok",
      detail: null,
      retryAfterMs: null,
      armed: true,
      watches: [
        {
          watchId: "hw-0b7a1c2e-0000-4000-8000-000000000002",
          hostId: "local",
          hostName: "HOST-SENTINEL",
          condition: {
            connection: null,
            memoryAvailableBytesAtLeast: null,
            cpuIdleCoresAtLeast: null,
            memoryPressureAtMost: null,
            agentsWaiting: null,
            pluginNotifications: { projectId: "p1", pluginId: "PLUGIN-SENTINEL" },
          },
          note: "NOTE-SENTINEL",
          status: "armed",
          lostReason: null,
          delivery: "none",
        },
      ],
      observed: null,
      notifications: { matches: [summary, { notificationId: "ID-SENTINEL" }], omitted: 2 },
    });
    const read = projectAuditResult("host.watch", {
      outcome: "ok",
      detail: null,
      retryAfterMs: null,
      armed: false,
      watches: [],
      observed: null,
      notification: { ...summary, title: "TITLE-SENTINEL", body: "BODY-SENTINEL" },
    });
    const args = projectAuditArgs("host.watch", {
      operation: "arm",
      pluginNotifications: true,
      pluginId: "PLUGIN-SENTINEL",
      projectId: "p1",
      note: "NOTE-SENTINEL",
    });
    const readArgs = projectAuditArgs("host.watch", { operation: "read", notificationId: id });
    const badRead = projectAuditArgs("host.watch", {
      operation: "read",
      notificationId: "ID-SENTINEL",
    });

    expect(armed).toMatchObject({
      watches: [{ hostId: "local", on: "plugins", status: "armed" }],
      notificationIds: [id, null],
      omittedNotifications: 2,
      read: null,
    });
    expect(read).toMatchObject({ read: id, notificationIds: null });
    expect(args).toMatchObject({ operation: "arm", pluginNotifications: true, pluginNamed: true });
    expect(readArgs).toMatchObject({ operation: "read", notificationId: id });
    expect(badRead).toMatchObject({ notificationId: null });
    const audited = JSON.stringify(
      [armed, read, args, readArgs, badRead].map((value) => [
        summarizeMcpResult(value),
        summarizeMcpArgs(value),
      ])
    );
    expect(audited).not.toContain("SENTINEL");
  });
});

describe("host.bringBack audit (#16170)", () => {
  it("records how the attempt ended and what it did, never ssh's words or the host's network", () => {
    const result = projectAuditResult("host.bringBack", {
      outcome: "ok",
      detail: "PROSE-SENTINEL",
      retryAfterMs: null,
      answer: {
        status: "not_wakeable",
        wake: "not_on_lan",
        reached: false,
        startRequested: false,
        observed: "ssh: connect to host OBSERVED-SENTINEL port 22: Operation timed out",
        elapsedMs: 10_250,
      },
    });
    expect(result).toEqual({
      outcome: "ok",
      status: "not_wakeable",
      wake: "not_on_lan",
      reached: false,
      startRequested: false,
      elapsedMs: 10_250,
    });
    const args = projectAuditArgs("host.bringBack", { hostId: "studio-01", extra: "ARG-SENTINEL" });
    expect(args).toEqual({ hostId: "studio-01" });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditResult("host.bringBack", "nope")).toEqual({ status: "unrecognized" });
    expect(
      projectAuditResult("host.bringBack", { outcome: "ok", answer: { status: "STATUS-SENTINEL" } })
    ).toMatchObject({ status: null, wake: null });
  });
});

describe("host.startAgentSignIn audit (#18197)", () => {
  it("records the host, the agent id and what became of it, never anything typed or shown", () => {
    const result = projectAuditResult("host.startAgentSignIn", {
      outcome: "ok",
      detail: "PROSE-SENTINEL",
      retryAfterMs: null,
      code: "CODE-SENTINEL",
    });
    expect(result).toEqual({ outcome: "ok" });
    const args = projectAuditArgs("host.startAgentSignIn", {
      hostId: "studio-01",
      agentId: "codex",
      token: "TOKEN-SENTINEL",
    });
    expect(args).toEqual({ hostId: "studio-01", agentId: "codex" });
    // An id-shaped code passed by mistake is no agent the registry knows.
    for (const agentId of ["AGENT SENTINEL", "ABCD-EFGH", "wdjb-mjht"]) {
      expect(projectAuditArgs("host.startAgentSignIn", { hostId: "studio-01", agentId })).toEqual({
        hostId: "studio-01",
        agentId: null,
      });
    }
    expect(
      projectAuditArgs("host.startAgentSignIn", { hostId: "studio 01 SENTINEL", agentId: "codex" })
    ).toEqual({ hostId: null, agentId: "codex" });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditResult("host.startAgentSignIn", "nope")).toEqual({ status: "unrecognized" });
    expect(projectAuditResult("host.startAgentSignIn", { outcome: "OUTCOME-SENTINEL" })).toEqual({
      outcome: null,
    });
    expect(projectAuditResult("host.startAgentSignIn", { outcome: "expired" })).toEqual({
      outcome: "expired",
    });
  });
});

describe("host.status audit (#16191)", () => {
  it("records which projects were read and how each went, never a screen, handback or check", () => {
    const result = projectAuditResult("host.status", {
      hosts: [{ hostId: "studio-01", coverage: "ok" }],
      targets: [
        {
          hostId: "studio-01",
          projectId: "a3f9c2",
          outcome: "ok",
          detail: "DETAIL-SENTINEL",
          retryAfterMs: null,
          source: "pty",
          unavailableFields: [],
          complete: true,
          omitted: 2,
        },
        { hostId: "studio-01", projectId: "PROJECT SENTINEL with words", outcome: "WEIRD" },
      ],
      terminals: [
        {
          terminalId: "t-1",
          agentId: "claude",
          agentState: "waiting",
          recentOutput: "SCREEN-SENTINEL",
          lastHandback: { message: "HANDBACK-SENTINEL", observedAt: 1, truncated: false },
          lastCheckResult: {
            command: "COMMAND-SENTINEL",
            passed: false,
            ranAt: 1,
            failureSummary: "CHECK-SENTINEL",
            truncated: false,
          },
          error: "ERROR-SENTINEL",
          hostId: "studio-01",
          projectId: "a3f9c2",
        },
      ],
    });
    expect(result).toEqual({
      hosts: [{ hostId: "studio-01", coverage: "ok" }],
      targets: [
        { hostId: "studio-01", projectId: "a3f9c2", outcome: "ok", omitted: 2 },
        { hostId: "studio-01", projectId: null, outcome: null, omitted: null },
      ],
      terminalCount: 1,
    });
    const args = projectAuditArgs("host.status", {
      targets: [
        { hostId: "studio-01", projectId: "a3f9c2", terminalIds: ["ID-SENTINEL", "t-2"] },
        { hostId: "mini", projectId: "b4" },
      ],
      includeOutput: { lines: 5 },
      note: "ARG-SENTINEL",
    });
    expect(args).toEqual({
      targets: [
        { hostId: "studio-01", projectId: "a3f9c2", terminalCount: 2 },
        { hostId: "mini", projectId: "b4", terminalCount: null },
      ],
      includeOutput: true,
    });
    const audited = JSON.stringify([summarizeMcpResult(result), summarizeMcpArgs(args)]);
    expect(audited).not.toContain("SENTINEL");
    expect(projectAuditResult("host.status", "nope")).toEqual({ status: "unrecognized" });
  });
});

describe("projectAuditResult — terminal.applyClaudeUpdateOwned (#17908)", () => {
  const REFUSAL =
    "Can't restart this session here. Its folder, /Users/FOLDER-SENTINEL, can't be found.";

  it("keeps whether a refusal was seen, never its words", () => {
    const projected = projectAuditResult("terminal.applyClaudeUpdateOwned", {
      terminalId: "3f0c2a4e-1111-4222-8333-444455556666",
      status: "sent",
      refusal: REFUSAL,
      output: "read",
      message: "typed",
    });

    expect(projected).toEqual({
      terminalId: "3f0c2a4e-1111-4222-8333-444455556666",
      status: "sent",
      reason: null,
      refusalSeen: true,
      output: "read",
    });
    expect(JSON.stringify(summarizeMcpResult(projected))).not.toContain("FOLDER-SENTINEL");
  });

  it("keeps why an unsent request stopped", () => {
    expect(
      projectAuditResult("terminal.applyClaudeUpdateOwned", {
        terminalId: "t",
        status: "not-sent",
        reason: "typed",
        message: "Someone typed.",
      })
    ).toEqual({
      terminalId: null,
      status: "not-sent",
      reason: "typed",
      refusalSeen: false,
      output: null,
    });
  });
});
