/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { createHash } from "crypto";
import { Readable } from "node:stream";

function serviceNameFor(projectPath: string): string {
  const safeName = projectPath
    .split("/")
    .pop()!
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .slice(0, 40);
  const pathHash = createHash("sha1").update(projectPath).digest("hex").slice(0, 8);
  return `daintree-workspace-host:${safeName}-${pathHash}`;
}

const { forkMock, mockChildren, loggerCalls, ingestedLogs, appMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require("events") as typeof import("events");
  const forkMock = vi.fn();
  const mockChildren: any[] = [];
  const loggerCalls: {
    level: "info" | "warn";
    message: string;
    context?: Record<string, unknown>;
  }[] = [];
  const ingestedLogs: unknown[] = [];
  const appEmitter = new EventEmitter();
  const appMock = Object.assign(appEmitter, {
    getPath: vi.fn(() => "/tmp/userData"),
  });
  return { forkMock, mockChildren, loggerCalls, ingestedLogs, appMock };
});

class MockUtilityChild extends EventEmitter {
  stdout: Readable;
  stderr: Readable;
  postMessage = vi.fn();
  kill = vi.fn(() => true);
  // Above any pid Linux or macOS hands out: a dispose backstop that outlives its
  // test sends a real signal, and a small pid can belong to a live process.
  pid = 99_999_999;

  constructor() {
    super();
    this.stdout = new Readable({ read() {} });
    this.stderr = new Readable({ read() {} });
    mockChildren.push(this);
  }
}

vi.mock("electron", () => ({
  utilityProcess: {
    fork: forkMock,
  },
  app: appMock,
  UtilityProcess: class {},
  MessagePortMain: class {},
}));

vi.mock("../github/GitHubAuth.js", () => ({
  GitHubAuth: {
    getToken: vi.fn(() => null),
  },
}));

vi.mock("../../utils/logger.js", () => ({
  createLogger: (name: string) => ({
    name,
    debug: vi.fn(),
    info: (message: string, context?: Record<string, unknown>) =>
      loggerCalls.push({ level: "info", message, context }),
    warn: (message: string, context?: Record<string, unknown>) =>
      loggerCalls.push({ level: "warn", message, context }),
    error: vi.fn(),
  }),
  ingestHostLogEvent: (event: unknown) => ingestedLogs.push(event),
}));

async function loadModule(): Promise<typeof import("../WorkspaceHostProcess.js")> {
  return await import("../WorkspaceHostProcess.js");
}

describe("WorkspaceHostProcess", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    loggerCalls.length = 0;
    ingestedLogs.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forks the utility process with stdio:"pipe" to isolate from main process\'s fd 2 (regression guard for #5588)', async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    expect(forkMock).toHaveBeenCalledTimes(1);
    const options = forkMock.mock.calls[0][2];
    expect(options.stdio).toBe("pipe");

    host.dispose();
  });

  it("forks with a V8 heap cap without dropping the diagnostic execArgv flags", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const execArgv: string[] = forkMock.mock.calls[0][2].execArgv;
    const heapCapArg = execArgv.find((arg) => /^--max-old-space-size=\d+$/.test(arg));
    expect(heapCapArg).toBeDefined();
    // The cap must stay at or above the OOM-mitigation floor (#10729) — 256 MB
    // was too tight for large multi-worktree projects and let the host OOM-loop.
    const heapCapMb = Number(heapCapArg!.split("=")[1]);
    expect(heapCapMb).toBeGreaterThanOrEqual(512);
    expect(execArgv.some((arg) => arg.startsWith("--diagnostic-dir="))).toBe(true);
    expect(execArgv).toContain("--report-exclude-env");

    host.dispose();
  });

  it("forwards stdout lines via logger.info with [WorkspaceHost] prefix", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stdout.emit("data", Buffer.from("hello world\n"));

    const infoMessages = loggerCalls.filter((c) => c.level === "info").map((c) => c.message);
    expect(infoMessages).toContain("[WorkspaceHost] hello world");

    host.dispose();
  });

  it("forwards stderr lines via logger.warn", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stderr.emit("data", Buffer.from("boom!\n"));

    const warnMessages = loggerCalls.filter((c) => c.level === "warn").map((c) => c.message);
    expect(warnMessages).toContain("[WorkspaceHost] boom!");

    host.dispose();
  });

  it("reassembles lines split across chunks and only emits once complete", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stdout.emit("data", Buffer.from("partial"));
    const afterFirstChunk = loggerCalls.filter((c) =>
      c.message.startsWith("[WorkspaceHost]")
    ).length;
    expect(afterFirstChunk).toBe(0);

    child.stdout.emit("data", Buffer.from(" line\n"));
    const infoMessages = loggerCalls.filter((c) => c.level === "info").map((c) => c.message);
    expect(infoMessages).toContain("[WorkspaceHost] partial line");

    host.dispose();
  });

  it("flushes partial (unterminated) line buffer on host exit", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stderr.emit("data", Buffer.from("partial crash trace"));

    const beforeExit = loggerCalls.filter((c) => c.message.startsWith("[WorkspaceHost]")).length;
    expect(beforeExit).toBe(0);

    child.emit("exit", 137);
    const warnMessages = loggerCalls.filter((c) => c.level === "warn").map((c) => c.message);
    expect(warnMessages).toContain("[WorkspaceHost] partial crash trace");

    host.dispose();
  });

  it("does not throw when Readable streams emit 'error' events (post-exit pipe I/O)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    // Without an "error" listener Node would throw; we've added a silencer.
    expect(() => child.stdout.emit("error", new Error("pipe gone"))).not.toThrow();
    expect(() => child.stderr.emit("error", new Error("pipe gone"))).not.toThrow();

    host.dispose();
  });

  describe("structured host log events (#12544)", () => {
    const logEvent = {
      type: "log" as const,
      timestamp: 1_700_000_000_000,
      level: "info" as const,
      source: "workspace-host:Topology",
      message: "PR detected for worktree",
      contextJson: '{"worktree":"feature/x"}',
    };

    function makeHost(WorkspaceHostProcess: any) {
      const host = new WorkspaceHostProcess("/tmp/project", {
        maxRestartAttempts: 3,
        healthCheckIntervalMs: 30000,
      } as any);
      host.waitForReady().catch(() => {});
      return host;
    }

    it("mirrors the entry through the logger's ingest path exactly once", async () => {
      const { WorkspaceHostProcess } = await loadModule();
      const host = makeHost(WorkspaceHostProcess);
      const hostEvents: unknown[] = [];
      host.on("host-event", (event: unknown) => hostEvents.push(event));

      mockChildren[0].emit("message", logEvent);

      expect(ingestedLogs).toEqual([logEvent]);
      // A log must not reach the plugin bus, the broker, or the domain relay —
      // and must not be re-logged, which is what produced the second record.
      expect(hostEvents).toHaveLength(0);
      expect(loggerCalls).toHaveLength(0);

      host.dispose();
    });

    it("keeps delivering log events after dispose", async () => {
      const { WorkspaceHostProcess } = await loadModule();
      const host = makeHost(WorkspaceHostProcess);

      host.dispose();
      mockChildren[0].emit("message", logEvent);

      // Handled ahead of the isDisposed guard: a host's teardown logs are the
      // ones most worth keeping.
      expect(ingestedLogs).toEqual([logEvent]);
    });
  });

  it("captures the final partial line when the pipe closes after exit", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    // 'exit' fires before the pipes drain, so the tail of a native crash
    // trace lands after the exit-time flush has already run.
    child.emit("exit", 139);
    child.stderr.emit("data", Buffer.from("FATAL ERROR: unterminated tail"));
    child.stderr.emit("close");

    const warnMessages = loggerCalls.filter((c) => c.level === "warn").map((c) => c.message);
    expect(warnMessages).toContain("[WorkspaceHost] FATAL ERROR: unterminated tail");

    host.dispose();
  });

  it("does not split one stream's partial line when the other closes", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stderr.emit("data", Buffer.from("FATAL ERROR: out of mem"));
    child.stdout.emit("close");
    child.stderr.emit("data", Buffer.from("ory\n"));

    const warnMessages = loggerCalls.filter((c) => c.level === "warn").map((c) => c.message);
    // A close on the other pipe must not truncate this one mid-line.
    expect(warnMessages).toContain("[WorkspaceHost] FATAL ERROR: out of memory");
    expect(warnMessages).not.toContain("[WorkspaceHost] FATAL ERROR: out of mem");

    host.dispose();
  });

  it("flushes a tail exactly once across exit and both stream closes", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stderr.emit("data", Buffer.from("crash tail"));
    child.emit("exit", 1);
    child.stdout.emit("close");
    child.stderr.emit("close");

    const matching = loggerCalls.filter((c) => c.message === "[WorkspaceHost] crash tail");
    expect(matching).toHaveLength(1);

    host.dispose();
  });

  it("keeps a dead child's tail and a successor's partial line apart", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const firstChild = mockChildren[0] as MockUtilityChild;
    firstChild.emit("exit", 1);

    // manualRestart forks synchronously, bypassing the backoff timer.
    host.manualRestart();
    host.waitForReady().catch(() => {});
    const secondChild = mockChildren[1] as MockUtilityChild;
    secondChild.stdout.emit("data", Buffer.from("successor partial"));

    // The dead pipe delivers its crash tail only now, with a replacement
    // already running — the ordering that makes this hard.
    firstChild.stderr.emit("data", Buffer.from("FATAL: dying child tail"));
    firstChild.stderr.emit("close");

    const messages = loggerCalls.map((c) => c.message);
    // The old child's diagnostics must not be dropped just because a
    // successor exists...
    expect(messages.filter((m) => m === "[WorkspaceHost] FATAL: dying child tail")).toHaveLength(1);
    // ...and must not consume the successor's still-incomplete line.
    expect(messages).not.toContain("[WorkspaceHost] successor partial");

    secondChild.stdout.emit("data", Buffer.from(" line\n"));
    expect(loggerCalls.map((c) => c.message)).toContain("[WorkspaceHost] successor partial line");

    host.dispose();
  });

  it("keeps repeated raw lines repeated, including ones shaped like log prefixes", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.stdout.emit("data", Buffer.from("[INFO] [workspace-host:default] retrying\n"));
    child.stdout.emit("data", Buffer.from("[INFO] [workspace-host:default] retrying\n"));

    // Nothing classifies stdout by its text — the fix removes structured
    // entries from the stream rather than filtering them out of it, so a line
    // that merely looks like one is still forwarded, twice.
    const repeats = loggerCalls.filter(
      (c) => c.message === "[WorkspaceHost] [INFO] [workspace-host:default] retrying"
    );
    expect(repeats).toHaveLength(2);

    host.dispose();
  });

  it("routes inotify-limit-reached as host-event (spontaneous event)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "inotify-limit-reached" });

    expect(onHostEvent).toHaveBeenCalledWith({ type: "inotify-limit-reached" });

    host.dispose();
  });

  it("keeps a fatal host error for the exit report of this host only", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const { fatalErrorNotes } = await import("../childProcessExitReport.js");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "error", error: "Serialization failed" });
    expect(fatalErrorNotes.consume(serviceNameFor("/tmp/project"))).toBeUndefined();

    child.emit("message", { type: "error", error: "block timeout reached", fatal: true });
    expect(fatalErrorNotes.consume(serviceNameFor("/tmp/other"))).toBeUndefined();
    expect(fatalErrorNotes.consume(serviceNameFor("/tmp/project"))).toBe("block timeout reached");

    host.dispose();
  });

  it("routes emfile-limit-reached as host-event (spontaneous event)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "emfile-limit-reached" });

    expect(onHostEvent).toHaveBeenCalledWith({ type: "emfile-limit-reached" });

    host.dispose();
  });

  it("routes watcher-recovered as host-event (spontaneous event)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "watcher-recovered" });

    expect(onHostEvent).toHaveBeenCalledWith({ type: "watcher-recovered" });

    host.dispose();
  });

  it("routes switch-status-timing as host-event with payload intact (#12461)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const event = {
      type: "switch-status-timing",
      switchId: "switch-1",
      rendererAppliedAt: 2_000,
      rendererStatusCount: 1,
      host: {
        loadStartedAt: 100,
        enumeratedAt: 200,
        firstSnapshotAt: 210,
        firstStatusAt: [1_900],
        monitorCount: 1,
      },
    };
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", event);

    expect(onHostEvent).toHaveBeenCalledWith(event);

    host.dispose();
  });

  it("relays worktree-activated verbatim when silent — suppression is the router's job (#10778)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const event = {
      type: "worktree-activated",
      worktreeId: "wt-2",
      epoch: "epoch-2",
      seq: 8,
      silent: true,
    };
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", event);

    // The relay must not interpret or strip `silent`; it passes through so the
    // WorkspaceHostEventRouter can decide suppression downstream.
    expect(onHostEvent).toHaveBeenCalledWith(event);
    expect(onHostEvent.mock.calls[0][0].silent).toBe(true);

    host.dispose();
  });

  it("relays worktree-prune-retained as host-event (#12790)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const event = {
      type: "worktree-prune-retained",
      entries: [
        { adminDir: "/tmp/project/.git/worktrees/wt", worktreePath: "/tmp/wt", loss: "kept" },
      ],
    };
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", event);

    expect(onHostEvent).toHaveBeenCalledWith(event);

    host.dispose();
  });

  it("routes lifecycle-setup-error as host-event with details (#10778)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);

    const event = {
      type: "lifecycle-setup-error",
      worktreeId: "wt-3",
      message: "Setup failed",
      details: "ENOENT: missing hook script",
    };
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", event);

    expect(onHostEvent).toHaveBeenCalledWith(event);

    host.dispose();
  });

  it.each([
    {
      type: "fetch-auth-failure-confirmed",
      reason: "auth-failed",
      repoName: "project",
      remote: "origin",
    },
    {
      type: "worktree-create-progress",
      path: "/tmp/project-worktrees/feature",
      progress: { stage: "checkout", percent: 42 },
    },
  ])("swallows $type — no host-event, no Unknown-event warn (#10778)", async (event) => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const onHostEvent = vi.fn();
    host.on("host-event", onHostEvent);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", event);

    // Renderer-only event (delivered via DIRECT_RENDERER_EVENTS): it must not be
    // relayed as host-event, and must not trip the default "Unknown event" warn.
    expect(onHostEvent).not.toHaveBeenCalled();
    const unknownWarns = warnSpy.mock.calls.filter((c) => String(c[0]).includes("Unknown event"));
    expect(unknownWarns).toHaveLength(0);

    host.dispose();
  });
});

// ── BrokerError contract tests ──

describe("WorkspaceHostProcess BrokerError contract", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    loggerCalls.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sendWithResponse rejects with APP_SHUTDOWN when disposed", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});
    host.dispose();

    await expect(
      host.sendWithResponse({ type: "refresh" as any, requestId: "r1" })
    ).rejects.toMatchObject({
      code: "APP_SHUTDOWN",
      message: "WorkspaceHostProcess disposed",
      projectScopeId: "/tmp/project",
    });
  });

  it("sendWithResponse rejects with HOST_EXITED when child is null", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Kill the child so it's null but not disposed
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("exit", 1);

    await expect(
      host.sendWithResponse({ type: "refresh" as any, requestId: "r2" })
    ).rejects.toMatchObject({
      code: "HOST_EXITED",
      projectScopeId: "/tmp/project",
    });

    host.dispose();
  });

  it("timeout rejects with BrokerError TIMEOUT", async () => {
    vi.useFakeTimers();
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    const promise = host.sendWithResponse(
      { type: "refresh" as any, requestId: "timeout-test" },
      5000
    );

    vi.advanceTimersByTime(5000);

    await expect(promise).rejects.toMatchObject({
      code: "TIMEOUT",
      projectScopeId: "/tmp/project",
    });

    host.dispose();
    vi.useRealTimers();
  });

  it("resolves an active-worktree-id reply to the request that asked for it (#17069)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    const promise = host.sendWithResponse<{ worktreeId: string | null }>({
      type: "get-active-worktree-id",
      requestId: "active-id",
    });
    child.emit("message", {
      type: "active-worktree-id",
      requestId: "active-id",
      worktreeId: "wt-b",
    });

    await expect(promise).resolves.toMatchObject({ worktreeId: "wt-b" });
    host.dispose();
  });

  it("exit handler rejects pending requests with BrokerError HOST_EXITED", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 1,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    const promise = host.sendWithResponse({
      type: "refresh" as any,
      requestId: "exit-test",
    });

    child.emit("exit", 1);

    await expect(promise).rejects.toMatchObject({
      code: "HOST_EXITED",
      message: "Workspace Host crashed",
      projectScopeId: "/tmp/project",
    });

    host.dispose();
  });

  it("pauseHealthCheck clears the health-check interval", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    host.pauseHealthCheck();
    expect((host as any).healthCheckInterval).toBeNull();

    host.dispose();
  });

  it("dispose rejects pending requests with APP_SHUTDOWN BrokerError", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    const promise = host.sendWithResponse({
      type: "refresh" as any,
      requestId: "dispose-test",
    });

    host.dispose();

    await expect(promise).rejects.toMatchObject({
      code: "APP_SHUTDOWN",
      projectScopeId: "/tmp/project",
    });
  });

  it("ready reject carries APP_SHUTDOWN when disposed before ready", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);

    const readyPromise = host.waitForReady();
    host.dispose();

    await expect(readyPromise).rejects.toMatchObject({
      code: "APP_SHUTDOWN",
    });
  });

  // #11069 — the dispose backstop used to call Electron's `UtilityProcess.kill()`,
  // whose `base::EnsureProcessTerminated` blocks the calling thread (main) for up
  // to 2s on macOS while it waits for the child to die. Against a host that traps
  // SIGTERM without exiting that wait ran to the full timeout, freezing window
  // input routing and dropping clicks a second after "Free memory".
  describe("dispose force-kill backstop (#11069)", () => {
    async function disposeWedgedHost() {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

      const { WorkspaceHostProcess } = await loadModule();
      const host = new WorkspaceHostProcess("/tmp/project", {
        maxRestartAttempts: 3,
        healthCheckIntervalMs: 30000,
      } as any);
      host.waitForReady().catch(() => {});

      const child = mockChildren[0] as MockUtilityChild;
      child.emit("message", { type: "ready" });

      return { host, child, killSpy };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("signals a wedged host with a non-blocking SIGKILL instead of the main-thread-blocking child.kill()", async () => {
      const { host, child, killSpy } = await disposeWedgedHost();

      host.dispose();
      expect(child.postMessage).toHaveBeenCalledWith({ type: "dispose" });
      // Cooperative window: nothing is signalled while the host still has a
      // chance to exit on its own.
      expect(killSpy).not.toHaveBeenCalled();

      // The host never exits — the backstop fires.
      vi.runOnlyPendingTimers();

      expect(killSpy).toHaveBeenCalledWith(child.pid, "SIGKILL");
      expect(child.kill).not.toHaveBeenCalled();
    });

    it("leaves the child reference to the exit event, which alone proves the process died", async () => {
      const { host, child, killSpy } = await disposeWedgedHost();

      host.dispose();
      vi.runOnlyPendingTimers();
      expect(killSpy).toHaveBeenCalledTimes(1);

      // Signalling is a request, not proof of death: the wrapper must still be
      // holding the child so the `exit` handler can run its teardown.
      expect((host as any).child).toBe(child);
      child.emit("exit", 0);
      expect((host as any).child).toBeNull();
    });

    it("retires the backstop when the host exits cooperatively, signalling nothing", async () => {
      const { host, child, killSpy } = await disposeWedgedHost();

      host.dispose();
      // The host honours the dispose message and exits before the deadline.
      child.emit("exit", 0);
      vi.runOnlyPendingTimers();

      expect(killSpy).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect((host as any).disposeTimer).toBeNull();
    });

    it("does not restart a host that exits after dispose", async () => {
      const { host, child } = await disposeWedgedHost();

      host.dispose();
      child.emit("exit", 0);
      vi.runOnlyPendingTimers();

      expect(forkMock).toHaveBeenCalledTimes(1);
    });

    // #12460 — half of all disposals ended in this SIGKILL, and nothing in the
    // log said how long they took or what the host was doing when it died.
    describe("dispose acknowledgement and outcome logging (#12460)", () => {
      const settledAck = {
        type: "disposed",
        elapsedMs: 42,
        settled: true,
        pending: { parcelSubscriptions: 0, parcelLifecycleOps: 0 },
      } as const;
      let clock = 0;

      beforeEach(() => {
        clock = 0;
        vi.spyOn(performance, "now").mockImplementation(() => clock);
      });

      function advance(ms: number): void {
        clock += ms;
        vi.advanceTimersByTime(ms);
      }

      const exitLog = () => loggerCalls.find((c) => c.message.includes("Exited with code"));

      it("retires the backstop when the host acks, and logs the disposal as ack", async () => {
        const { host, child, killSpy } = await disposeWedgedHost();

        host.dispose("idle-grace");
        advance(1_200);
        child.emit("message", settledAck);
        // Past the original 1.5s deadline: only a cleared backstop stays quiet.
        advance(400);
        expect(killSpy).not.toHaveBeenCalled();

        child.emit("exit", 0);
        vi.runOnlyPendingTimers();
        expect(killSpy).not.toHaveBeenCalled();
        expect((host as any).disposeTimer).toBeNull();
        expect(exitLog()?.level).toBe("info");
        expect(exitLog()?.context).toEqual({
          outcome: "ack",
          durationMs: 1_600,
          ackMs: 1_200,
          exitCode: 0,
          reason: "idle-grace",
          lastPhase: "disposed",
          hostElapsedMs: 42,
          settled: true,
          pending: settledAck.pending,
        });
      });

      it("still kills a silent host and logs what it last reported", async () => {
        const { host, child, killSpy } = await disposeWedgedHost();

        host.dispose("warm-cap");
        child.emit("message", {
          type: "dispose-progress",
          phase: "settling",
          elapsedMs: 12,
          pending: { parcelSubscriptions: 3, parcelLifecycleOps: 2 },
        });

        advance(1_499);
        expect(killSpy).not.toHaveBeenCalled();
        advance(1);
        expect(killSpy).toHaveBeenCalledTimes(1);
        expect(killSpy).toHaveBeenCalledWith(child.pid, "SIGKILL");
        expect(child.kill).not.toHaveBeenCalled();

        const killLog = loggerCalls.find((c) => c.message.includes("sent SIGKILL"));
        expect(killLog?.level).toBe("warn");
        expect(killLog?.context).toMatchObject({
          reason: "warm-cap",
          killReason: "no-ack",
          lastPhase: "settling",
          hostElapsedMs: 12,
          pending: { parcelSubscriptions: 3, parcelLifecycleOps: 2 },
        });

        // A report racing the kill cannot rewrite why the host died.
        child.emit("message", settledAck);
        advance(50);
        child.emit("exit", 0);
        expect(exitLog()?.context).toMatchObject({
          outcome: "kill",
          killReason: "no-ack",
          durationMs: 1_550,
          lastPhase: "settling",
        });
      });

      it("kills a host that acks but never exits, once the post-ack grace runs out", async () => {
        const { host, child, killSpy } = await disposeWedgedHost();

        host.dispose();
        advance(1_200);
        child.emit("message", { ...settledAck, settled: false });

        // The original 1.5s mark passes quietly; the grace runs from the ack.
        advance(499);
        expect(killSpy).not.toHaveBeenCalled();
        advance(1);
        expect(killSpy).toHaveBeenCalledTimes(1);

        child.emit("exit", 0);
        expect(exitLog()?.context).toMatchObject({
          outcome: "kill",
          killReason: "no-exit-after-ack",
          settled: false,
        });
      });

      it("does not let a repeated ack stretch the post-ack grace", async () => {
        const { host, child, killSpy } = await disposeWedgedHost();

        host.dispose();
        advance(100);
        child.emit("message", settledAck);
        advance(400);
        child.emit("message", { ...settledAck, elapsedMs: 999 });
        advance(100);

        expect(killSpy).toHaveBeenCalledTimes(1);
        child.emit("exit", 0);
        expect(exitLog()?.context).toMatchObject({ ackMs: 100, hostElapsedMs: 42 });
      });

      it("logs an exit with no ack as exit, with the last phase the host reached", async () => {
        const { host, child } = await disposeWedgedHost();

        host.dispose();
        child.emit("message", {
          type: "dispose-progress",
          phase: "disposing-services",
          elapsedMs: 0,
          pending: { parcelSubscriptions: 5, parcelLifecycleOps: 0 },
        });
        advance(300);
        child.emit("exit", 0);

        expect(exitLog()?.level).toBe("info");
        expect(exitLog()?.context).toMatchObject({
          outcome: "exit",
          durationMs: 300,
          reason: "unspecified",
          lastPhase: "disposing-services",
        });
      });

      it("ignores teardown reports from a host that was never asked to dispose", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const { host, child } = await disposeWedgedHost();

        try {
          child.emit("message", settledAck);
          expect((host as any).disposeTrace).toBeNull();
          expect((host as any).disposeTimer).toBeNull();
          expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("Unknown event"))).toBe(
            false
          );
          expect(errorSpy).not.toHaveBeenCalled();
        } finally {
          host.dispose();
        }
      });
    });

    it("swallows the ESRCH race where the child exits between the pid read and the signal", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const esrch = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw esrch;
      });

      const { WorkspaceHostProcess } = await loadModule();
      const host = new WorkspaceHostProcess("/tmp/project", {
        maxRestartAttempts: 3,
        healthCheckIntervalMs: 30000,
      } as any);
      host.waitForReady().catch(() => {});
      (mockChildren[0] as MockUtilityChild).emit("message", { type: "ready" });

      host.dispose();
      expect(() => vi.runOnlyPendingTimers()).not.toThrow();

      const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(warnings.some((w) => w.includes("Failed to kill host during dispose"))).toBe(false);
    });
  });

  it("restart delay has random jitter (full-jitter parity with PtyHostLifecycle)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "Date"] });
    // Mock Math.random to control jitter
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);

    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });
    child.emit("exit", 1);

    // After one crash: crashTimestamps.length=1, cap = min(1000*2^1, 10000) = 2000
    // delay = 100 + 0.5 * (2000 - 100) = 100 + 950 = 1050
    const restartSpy = vi.fn();
    host.on("restarted", restartSpy);

    // Flush the setImmediate that defers crash classification
    await vi.advanceTimersByTimeAsync(0);
    // Then advance through the restart delay
    await vi.advanceTimersByTimeAsync(1050);
    expect(restartSpy).toHaveBeenCalledTimes(1);

    // Auto-restart created a new readyPromise; swallow its rejection on dispose
    host.waitForReady().catch(() => {});
    randomSpy.mockRestore();
    host.dispose();
    vi.useRealTimers();
  });

  it("auto-restart does not emit 'restarted' when fork fails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "Date"] });
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    // Cause fork to fail on the next attempt
    forkMock.mockImplementation(() => {
      throw new Error("fork failed");
    });

    const restartSpy = vi.fn();
    const crashSpy = vi.fn();
    host.on("restarted", restartSpy);
    host.on("host-crash", crashSpy);

    child.emit("exit", 1);

    // Flush setImmediate then advance past the restart delay
    await vi.advanceTimersByTimeAsync(0);
    const cap = Math.min(1000 * Math.pow(2, 1), 10000); // 2000
    await vi.advanceTimersByTimeAsync(cap + 100);

    expect(restartSpy).not.toHaveBeenCalled();
    expect(crashSpy).toHaveBeenCalled();

    host.waitForReady().catch(() => {});
    host.dispose();
    vi.useRealTimers();
  });

  it("duplicate-ID guard clears old timeout before overwriting", async () => {
    vi.useFakeTimers();
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    // Register first request with a short timeout (100ms)
    const firstPromise = host.sendWithResponse(
      { type: "refresh" as any, requestId: "timer-test" },
      100
    );

    // Register duplicate — should clear old 100ms timeout
    const secondPromise = host.sendWithResponse(
      { type: "refresh" as any, requestId: "timer-test" },
      10000
    );

    // Advance past the first timeout — if not cleared, it would have rejected
    vi.advanceTimersByTime(150);

    // First promise was already rejected by duplicate guard (synchronous)
    await expect(firstPromise).rejects.toThrow("Duplicate request ID: timer-test");

    // Second promise is still pending (not timed out)
    // Resolve it to clean up
    child.emit("message", { type: "refresh-result", requestId: "timer-test" });
    await secondPromise;

    host.dispose();
    vi.useRealTimers();
  });
});

// ── Sliding-window crash guard (regression #8553) ──

describe("WorkspaceHostProcess crash window", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    loggerCalls.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("emits host-crash on three crashes within the window (with intervening ready)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // Crash 1 — ready then crash
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_001);
    expect((host as any).crashTimestamps).toHaveLength(1);
    expect(crashSpy).not.toHaveBeenCalled();

    // Crash 2 — ready then crash again (regression: this used to reset
    // crashTimestamps to zero via the `ready` case)
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_001);
    expect((host as any).crashTimestamps).toHaveLength(2);
    expect(crashSpy).not.toHaveBeenCalled();

    // Crash 3 — threshold reached, no further restart, host-crash emitted
    const child3 = mockChildren[2] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child3.emit("message", { type: "ready" });
    child3.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(3);
    expect(crashSpy).toHaveBeenCalledWith(1);

    host.dispose();
  });

  it("crash window persists through long quiet intervals (regression #8683)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(1);

    // Auto-restart fires and host comes up
    host.waitForReady().catch(() => {});
    await vi.advanceTimersByTimeAsync(2_001);
    const child2 = mockChildren[1] as MockUtilityChild;
    child2.emit("message", { type: "ready" });

    // 10 minutes of clean running — the crash entry must persist (there
    // is no proactive reset timer any more).
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect((host as any).crashTimestamps).toHaveLength(1);

    host.dispose();
  });

  it("crashes spread beyond the window decay out", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Crash 1
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(1);

    // Restart fires; advance well past the 30-min window (31 minutes)
    host.waitForReady().catch(() => {});
    await vi.advanceTimersByTimeAsync(2_001);
    const child2 = mockChildren[1] as MockUtilityChild;
    child2.emit("message", { type: "ready" });
    await vi.advanceTimersByTimeAsync(31 * 60_000);

    // A subsequent crash gets a fresh budget — the lazy filter at
    // crash-record-time drops the stale entry.
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(1);

    host.dispose();
  });

  it("slow flap of 6-minute-cadence crashes trips host-crash (regression #8683)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // Crash 1
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(1);

    // Wait 6 minutes (just outside the prior 5-min rapid window), then crash
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(2);
    expect(crashSpy).not.toHaveBeenCalled();

    // Another 6 minutes, then crash 3 — threshold reached
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const child3 = mockChildren[2] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child3.emit("message", { type: "ready" });
    child3.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(3);
    expect(crashSpy).toHaveBeenCalledWith(1);

    host.dispose();
  });

  it("slow OOM loop trips host-crash even when the burst window never holds 3 crashes (#10729)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // Crash 1 at t=0
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // Crash 2 at t=12min (gap 12min < 20min interval → consecutive short #1)
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(crashSpy).not.toHaveBeenCalled();

    // Crash 3 at t=30min (gap 18min < 20min → consecutive short #2 → trips).
    // The burst window has decayed crash 1 out (30min ≥ 30min window) so it
    // holds only 2 timestamps and would NOT trip — the interval detector does.
    await vi.advanceTimersByTimeAsync(18 * 60_000);
    const child3 = mockChildren[2] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child3.emit("message", { type: "ready" });
    child3.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    expect((host as any).crashTimestamps).toHaveLength(2); // burst guard alone would not trip
    expect((host as any).consecutiveShortCrashIntervals).toBeGreaterThanOrEqual(2);
    expect(crashSpy).toHaveBeenCalledWith(1);

    // Behavioral guard: once the slow loop trips host-crash, the host must give
    // up — no further auto-restart fork is scheduled (otherwise it would keep
    // looping in "Reconnecting…", the exact #10729 symptom).
    const forksAtTrip = forkMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(11_000); // past RESTART_CAP_MAX_MS
    expect(forkMock.mock.calls.length).toBe(forksAtTrip);

    host.dispose();
  });

  it("exactly OOM_LOOP_INTERVAL_MS apart does not increment the counter (boundary contract)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Crash 1 at t=0
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // Crash 2 exactly 20min later. The detector uses strict `<`, so a gap equal
    // to the interval is treated as "not a short interval" and resets the
    // counter. Documenting the boundary so a future `<`→`<=` change is a
    // deliberate, test-visible decision rather than a silent surprise.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    expect((host as any).consecutiveShortCrashIntervals).toBe(0);

    host.dispose();
  });

  it("a long gap between crashes resets the slow-OOM interval counter", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // Crash 1 at t=0
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // Crash 2 at t=12min (gap 12min < 20min → counter goes to 1)
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).consecutiveShortCrashIntervals).toBe(1);

    // Crash 3 at t=37min (gap 25min > 20min → counter resets to 0, no trip)
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    const child3 = mockChildren[2] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child3.emit("message", { type: "ready" });
    child3.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    expect((host as any).consecutiveShortCrashIntervals).toBe(0);
    expect(crashSpy).not.toHaveBeenCalled();

    host.dispose();
  });

  it("ready does NOT reset the slow-OOM interval state", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Crash 1 at t=0
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // Crash 2 at t=6min (gap 6min < 20min → counter goes to 1)
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).consecutiveShortCrashIntervals).toBe(1);

    // Restart comes up clean — `ready` must NOT wipe the interval state, or a
    // crash-ready-crash-ready loop would never accumulate (mirrors #8553).
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    const child3 = mockChildren[2] as MockUtilityChild;
    child3.emit("message", { type: "ready" });

    expect((host as any).consecutiveShortCrashIntervals).toBe(1);
    expect((host as any).previousCrashAt).not.toBeNull();

    host.dispose();
  });

  it("manualRestart clears the slow-OOM interval state", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Two short-interval crashes → counter at 1, child null (restart pending)
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_001);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).consecutiveShortCrashIntervals).toBe(1);
    expect((host as any).child).toBeNull();

    host.manualRestart();
    expect((host as any).consecutiveShortCrashIntervals).toBe(0);
    expect((host as any).previousCrashAt).toBeNull();

    host.dispose();
  });

  it("manualRestart clears the crash window so a fresh budget is given", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Two rapid crashes — short of the threshold
    const child1 = mockChildren[0] as MockUtilityChild;
    child1.emit("message", { type: "ready" });
    child1.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_001);
    const child2 = mockChildren[1] as MockUtilityChild;
    host.waitForReady().catch(() => {});
    child2.emit("message", { type: "ready" });
    child2.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    expect((host as any).crashTimestamps).toHaveLength(2);
    expect((host as any).child).toBeNull();

    // User intervenes with manualRestart — clears window + pending stability timer
    host.manualRestart();
    host.waitForReady().catch(() => {});
    expect((host as any).crashTimestamps).toHaveLength(0);
    expect((host as any).restartTimer).toBeNull();

    host.dispose();
  });

  it("child-process-gone with matching serviceName captures reason", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    // Simulate Electron 37-41 race: child-process-gone arrives BEFORE exit
    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Utility",
        name: serviceNameFor("/tmp/project"),
        reason: "oom",
        exitCode: 137,
      } as Electron.Details
    );

    // The handler should have captured the reason
    expect((host as any).pendingChildProcessGoneReason).toEqual({
      reason: "oom",
      exitCode: 137,
    });

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // To trigger host-crash on first exit, fill the crash window
    (host as any).crashTimestamps = [Date.now() - 1000, Date.now() - 500];

    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);

    // host-crash uses the authoritative exitCode 137, not the exit event's 1
    expect(crashSpy).toHaveBeenCalledWith(137);

    host.dispose();
  });

  it("uses child-process-gone reason when it arrives AFTER exit (named Electron 37-41 race)", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    const crashSpy = vi.fn();
    host.on("host-crash", crashSpy);

    // Pre-fill the crash window so the next crash trips the cap.
    (host as any).crashTimestamps = [Date.now() - 1000, Date.now() - 500];

    // Exit fires first — sync teardown runs, but the deferred restart
    // decision has NOT executed yet (setImmediate is queued).
    child.emit("exit", 1);

    // The authoritative reason arrives between exit and the setImmediate.
    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Utility",
        name: serviceNameFor("/tmp/project"),
        reason: "oom",
        exitCode: 137,
      } as Electron.Details
    );

    // Flush setImmediate — the deferred handler must now consume the
    // late-arriving reason instead of the exit-event's code.
    await vi.advanceTimersByTimeAsync(0);

    expect(crashSpy).toHaveBeenCalledWith(137);

    host.dispose();
  });

  describe("unexpected exit log", () => {
    const exitWarn = () =>
      loggerCalls.find((c) => c.message.includes("] Host process ") && c.level === "warn");

    async function readyHost() {
      const { WorkspaceHostProcess } = await loadModule();
      const host = new WorkspaceHostProcess("/tmp/project", {
        maxRestartAttempts: 3,
        healthCheckIntervalMs: 30000,
      } as any);
      host.waitForReady().catch(() => {});
      const child = mockChildren[0] as MockUtilityChild;
      child.emit("message", { type: "ready" });
      return { host, child };
    }

    it("describes an external SIGTERM that arrives after a clean-looking exit code", async () => {
      const { host, child } = await readyHost();

      child.emit("exit", 0);
      // Nothing logs until the authoritative reason has had its tick.
      expect(exitWarn()).toBeUndefined();
      appMock.emit(
        "child-process-gone",
        {} as Electron.Event,
        {
          type: "Utility",
          name: serviceNameFor("/tmp/project"),
          reason: "killed",
          exitCode: 15,
        } as Electron.Details
      );
      await vi.advanceTimersByTimeAsync(0);

      const log = exitWarn();
      expect(log?.message).toContain(process.platform === "win32" ? "exit code 15" : "SIGTERM");
      expect(log?.message).toContain("from outside the process");
      expect(log?.context).toMatchObject({ reason: "killed", exitCode: 15 });
      expect(loggerCalls.some((c) => c.message.includes("Restarting in"))).toBe(true);

      host.dispose();
    });

    it("falls back to the exit code when no reason arrives", async () => {
      const { host, child } = await readyHost();

      child.emit("exit", 3);
      await vi.advanceTimersByTimeAsync(0);

      expect(exitWarn()?.message).toContain("exited with code 3 (no reason reported)");
      expect(exitWarn()?.context).toMatchObject({ reason: null, exitCode: 3 });

      host.dispose();
    });

    it("still records the exit when a dispose lands during the defer", async () => {
      const { host, child } = await readyHost();

      child.emit("exit", 1);
      host.dispose();
      await vi.advanceTimersByTimeAsync(0);

      expect(exitWarn()?.message).toContain("exited with code 1");
      expect(exitWarn()?.context).toMatchObject({ disposedDuringDefer: true });
    });
  });

  it("child-process-gone with non-matching serviceName is ignored", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Utility",
        name: serviceNameFor("/tmp/some-other-project"),
        reason: "oom",
        exitCode: 137,
      } as Electron.Details
    );

    expect((host as any).pendingChildProcessGoneReason).toBeNull();

    host.dispose();
  });

  it("child-process-gone with non-Utility type is ignored", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Tab",
        name: serviceNameFor("/tmp/project"),
        reason: "crashed",
        exitCode: 1,
      } as unknown as Electron.Details
    );

    expect((host as any).pendingChildProcessGoneReason).toBeNull();

    host.dispose();
  });

  it("same-basename projects do not cross-attribute crash reasons", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const hostA = new WorkspaceHostProcess("/workspaces/a/api", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    hostA.waitForReady().catch(() => {});
    const hostB = new WorkspaceHostProcess("/workspaces/b/api", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    hostB.waitForReady().catch(() => {});

    // The service names must be distinct despite identical basename.
    expect(serviceNameFor("/workspaces/a/api")).not.toBe(serviceNameFor("/workspaces/b/api"));

    // A gone event for hostA only — hostB must NOT capture it.
    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Utility",
        name: serviceNameFor("/workspaces/a/api"),
        reason: "oom",
        exitCode: 137,
      } as Electron.Details
    );

    expect((hostA as any).pendingChildProcessGoneReason).toEqual({
      reason: "oom",
      exitCode: 137,
    });
    expect((hostB as any).pendingChildProcessGoneReason).toBeNull();

    hostA.dispose();
    hostB.dispose();
  });

  it("does NOT fork a fourth time after the crash threshold is reached", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    // Crash 1 → restart
    mockChildren[0].emit("message", { type: "ready" });
    mockChildren[0].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(forkMock).toHaveBeenCalledTimes(2);

    // Crash 2 → restart
    host.waitForReady().catch(() => {});
    mockChildren[1].emit("message", { type: "ready" });
    mockChildren[1].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_001);
    expect(forkMock).toHaveBeenCalledTimes(3);

    // Crash 3 → threshold tripped, NO further fork
    host.waitForReady().catch(() => {});
    mockChildren[2].emit("message", { type: "ready" });
    mockChildren[2].emit("exit", 1);
    await vi.advanceTimersByTimeAsync(0);
    // Advance well past any possible restart-delay cap to prove no timer fires.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(forkMock).toHaveBeenCalledTimes(3);

    host.dispose();
  });

  it("dispose removes the child-process-gone listener", async () => {
    const { WorkspaceHostProcess } = await loadModule();
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});

    expect(appMock.listenerCount("child-process-gone")).toBe(1);

    host.dispose();

    expect(appMock.listenerCount("child-process-gone")).toBe(0);
  });
});

function monitorConfigsSentTo(child: MockUtilityChild): unknown[] {
  return child.postMessage.mock.calls
    .map(([msg]) => msg as { type?: string; config?: unknown })
    .filter((msg) => msg?.type === "update-monitor-config")
    .map((msg) => msg.config);
}

function policiesSentTo(child: MockUtilityChild): unknown[] {
  return child.postMessage.mock.calls
    .map(([msg]) => msg as { type?: string; policy?: unknown })
    .filter((msg) => msg?.type === "set-workspace-power-policy")
    .map((msg) => msg.policy);
}

const DEEP_POLICY = {
  statusAllowed: false,
  backgroundWorkAllowed: false,
  attenuated: true,
};

describe("WorkspaceHostProcess — monitor-config relay", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createHost() {
    const { WorkspaceHostProcess } = await import("../WorkspaceHostProcess.js");
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});
    return host;
  }

  it("replays nothing on ready when no config was ever pushed", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    child.emit("message", { type: "ready" });

    expect(monitorConfigsSentTo(child)).toEqual([]);
    host.dispose();
  });

  it("caches a config pushed before ready and replays it on ready", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    host.updateMonitorConfig({ pollIntervalActive: 4000, pollIntervalBackground: 20000 });
    expect(monitorConfigsSentTo(child)).toEqual([]);

    child.emit("message", { type: "ready" });
    expect(monitorConfigsSentTo(child)).toEqual([
      { pollIntervalActive: 4000, pollIntervalBackground: 20000 },
    ]);
    host.dispose();
  });

  it("merges partial pushes and replays the merged config to the NEW child after restart", async () => {
    const host = await createHost();
    const firstChild = mockChildren[0] as MockUtilityChild;

    firstChild.emit("message", { type: "ready" });
    host.updateMonitorConfig({
      pollIntervalActive: 4000,
      pollIntervalBackground: 20000,
      backgroundGitWatcherCap: 6,
    });
    // A later partial push (focus throttle) must not erase the earlier fields.
    host.updateMonitorConfig({ pollIntervalActive: 20000, pollIntervalBackground: 100000 });

    firstChild.emit("exit", 1);
    host.manualRestart();
    expect(mockChildren).toHaveLength(2);
    const secondChild = mockChildren[1] as MockUtilityChild;

    secondChild.emit("message", { type: "ready" });

    expect(monitorConfigsSentTo(secondChild)).toEqual([
      {
        pollIntervalActive: 20000,
        pollIntervalBackground: 100000,
        backgroundGitWatcherCap: 6,
      },
    ]);
    host.dispose();
  });

  it("replays the workspace power policy to the NEW child after restart", async () => {
    const host = await createHost();
    const firstChild = mockChildren[0] as MockUtilityChild;
    firstChild.emit("message", { type: "ready" });

    // Screen locked, say. Without the replay a host that crashes and restarts
    // behind that lock comes back watching and fetching at full permission,
    // and stays there until the next policy change happens to fire.
    host.setWorkspacePowerPolicy(DEEP_POLICY, true);
    expect(policiesSentTo(firstChild)).toEqual([DEEP_POLICY]);

    firstChild.emit("exit", 1);
    host.manualRestart();
    const secondChild = mockChildren[1] as MockUtilityChild;
    secondChild.emit("message", { type: "ready" });

    expect(policiesSentTo(secondChild)).toEqual([DEEP_POLICY]);
    host.dispose();
  });

  it("caches an undelivered policy so a dormant host restarts holding it", async () => {
    const host = await createHost();
    const firstChild = mockChildren[0] as MockUtilityChild;
    firstChild.emit("message", { type: "ready" });

    // A grant skipped for this host (dormant, kept behind a cached view) is
    // still the policy in force — the restart has to honour it.
    host.setWorkspacePowerPolicy(DEEP_POLICY, false);
    expect(policiesSentTo(firstChild)).toEqual([]);

    firstChild.emit("exit", 1);
    host.manualRestart();
    const secondChild = mockChildren[1] as MockUtilityChild;
    secondChild.emit("message", { type: "ready" });

    expect(policiesSentTo(secondChild)).toEqual([DEEP_POLICY]);
    host.dispose();
  });
});

function throttleMultipliersSentTo(child: MockUtilityChild): number[] {
  return child.postMessage.mock.calls
    .map(([msg]) => msg as { type?: string; multiplier?: number })
    .filter((msg) => msg?.type === "apply-fetch-throttle")
    .map((msg) => msg.multiplier as number);
}

describe("WorkspaceHostProcess — fetch-throttle relay", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createHost() {
    const { WorkspaceHostProcess } = await import("../WorkspaceHostProcess.js");
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    // Swallow the ready-promise rejection that fires on dispose before ready
    host.waitForReady().catch(() => {});
    return host;
  }

  it("replays the default multiplier on ready when none was relayed", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    child.emit("message", { type: "ready" });

    expect(throttleMultipliersSentTo(child)).toEqual([1]);
    host.dispose();
  });

  it("caches a multiplier relayed before ready and replays it on ready", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    host.relayFetchThrottle(3);
    // Not initialized yet — the value is cached, nothing is sent.
    expect(throttleMultipliersSentTo(child)).toEqual([]);

    child.emit("message", { type: "ready" });
    expect(throttleMultipliersSentTo(child)).toEqual([3]);
    host.dispose();
  });

  it("sends immediately once initialized and replays the latest value on every subsequent ready", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    child.emit("message", { type: "ready" });
    host.relayFetchThrottle(5);
    expect(throttleMultipliersSentTo(child)).toEqual([1, 5]);

    // A host restart re-runs the ready handshake — the cached multiplier must
    // be replayed so the restarted host doesn't run unthrottled.
    child.emit("message", { type: "ready" });
    expect(throttleMultipliersSentTo(child)).toEqual([1, 5, 5]);
    host.dispose();
  });

  it("replays the cached multiplier to the NEW child after a real restart", async () => {
    const host = await createHost();
    const firstChild = mockChildren[0] as MockUtilityChild;

    firstChild.emit("message", { type: "ready" });
    host.relayFetchThrottle(7);

    // Crash the host, then restart — a fresh child process is forked.
    firstChild.emit("exit", 1);
    host.manualRestart();
    expect(mockChildren).toHaveLength(2);
    const secondChild = mockChildren[1] as MockUtilityChild;

    secondChild.emit("message", { type: "ready" });

    // The replay must reach the new child, not the dead one.
    expect(throttleMultipliersSentTo(secondChild)).toEqual([7]);
    expect(throttleMultipliersSentTo(firstChild)).toEqual([1, 7]);
    host.dispose();
  });
});

function statusGatesSentTo(child: MockUtilityChild): string[] {
  return child.postMessage.mock.calls
    .map(([message]) => message as { type?: string; gate?: string })
    .filter((message) => message?.type === "set-status-download-gate")
    .map((message) => message.gate as string);
}

describe("WorkspaceHostProcess status download gate", () => {
  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    appMock.removeAllListeners();
    forkMock.mockImplementation(() => new MockUtilityChild());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function createHost() {
    const { WorkspaceHostProcess } = await import("../WorkspaceHostProcess.js");
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: 30000,
    } as any);
    host.waitForReady().catch(() => {});
    return host;
  }

  it("sends nothing for a gate that's always been open", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    child.emit("message", { type: "ready" });

    expect(statusGatesSentTo(child)).toEqual([]);
    host.dispose();
  });

  it("delivers a gate closed before ready ahead of anything that could start a pass", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;

    host.setStatusDownloadGate("pending");
    expect(statusGatesSentTo(child)).toEqual([]);

    child.emit("message", { type: "ready" });
    expect(statusGatesSentTo(child)).toEqual(["pending"]);
    host.dispose();
  });

  it("sends only real changes once running", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });

    host.setStatusDownloadGate("held");
    host.setStatusDownloadGate("held");
    host.setStatusDownloadGate("open");

    expect(statusGatesSentTo(child)).toEqual(["held", "open"]);
    host.dispose();
  });

  it("replays a closed gate to the new child after a crash restart", async () => {
    const host = await createHost();
    const firstChild = mockChildren[0] as MockUtilityChild;
    firstChild.emit("message", { type: "ready" });
    host.setStatusDownloadGate("held");

    firstChild.emit("exit", 1);
    host.manualRestart();
    const secondChild = mockChildren[1] as MockUtilityChild;
    secondChild.emit("message", { type: "ready" });

    expect(statusGatesSentTo(secondChild)).toEqual(["held"]);
    host.dispose();
  });

  it("runs dispose callbacks once, on dispose and not on a crash", async () => {
    const host = await createHost();
    const child = mockChildren[0] as MockUtilityChild;
    const disposed = vi.fn();
    host.onDispose(disposed);
    child.emit("message", { type: "ready" });

    child.emit("exit", 1);
    expect(disposed).not.toHaveBeenCalled();

    host.dispose();
    host.dispose();
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});

describe("WorkspaceHostProcess heartbeat kills under memory pressure (#18295)", () => {
  const HEALTH_CHECK_MS = 10_000;
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    forkMock.mockReset();
    mockChildren.length = 0;
    loggerCalls.length = 0;
    appMock.removeAllListeners();
    // Hosts disposed by earlier suites keep real 1.5s dispose backstops that
    // SIGKILL their children, all on one pid, after those tests end. On a slow runner
    // they land here, so each child gets its own pid and only kills sent to it
    // are counted.
    let nextPid = 10_000;
    forkMock.mockImplementation(() => {
      const child = new MockUtilityChild();
      child.pid = nextPid++;
      return child;
    });
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "Date",
      ],
    });
    killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function setup() {
    const { WorkspaceHostProcess } = await loadModule();
    const watchdogPressure = await import("../watchdogMemoryPressure.js");
    const activePressure = await import("../activeMemoryPressure.js");
    const host = new WorkspaceHostProcess("/tmp/project", {
      maxRestartAttempts: 3,
      healthCheckIntervalMs: HEALTH_CHECK_MS,
    } as any);
    host.waitForReady().catch(() => {});
    const crashSpy = vi.fn();
    const restartedSpy = vi.fn();
    host.on("host-crash", crashSpy);
    host.on("restarted", restartedSpy);

    /** One monitor sample, as `SystemMemoryPressureMonitor` records it. */
    const sample = (pressure: { watchdog: boolean | null; active: boolean | null }) => {
      watchdogPressure.recordWatchdogMemoryPressure(pressure.watchdog, Date.now());
      activePressure.recordActiveMemoryPressure(pressure.active, Date.now());
    };
    /** A sample whose probe started at `at`, as the monitor stamps it. */
    const sampleStartedAt = (active: boolean, at: number) =>
      activePressure.recordActiveMemoryPressure(active, at);
    const underPressure = () => sample({ watchdog: true, active: true });
    const clear = () => sample({ watchdog: false, active: false });

    /** The newest child becomes ready, stops answering, and is killed by the watchdog. */
    const hangUntilWatchdogKill = async (beforeKill?: () => void) => {
      const child = mockChildren[mockChildren.length - 1] as MockUtilityChild;
      child.emit("message", { type: "ready" });
      const killsOfChild = () => killSpy.mock.calls.filter(([pid]: unknown[]) => pid === child.pid);
      await vi.advanceTimersByTimeAsync(3 * HEALTH_CHECK_MS);
      beforeKill?.();
      await vi.advanceTimersByTimeAsync(HEALTH_CHECK_MS);
      expect(killsOfChild()).toEqual([[child.pid, "SIGKILL"]]);
      child.emit("exit", 0);
      appMock.emit(
        "child-process-gone",
        {} as Electron.Event,
        {
          type: "Utility",
          name: serviceNameFor("/tmp/project"),
          reason: "killed",
          exitCode: 9,
        } as Electron.Details
      );
      await vi.advanceTimersByTimeAsync(0);
    };

    /** Lets an in-budget restart fork its replacement. */
    const awaitRestart = async () => {
      const forks = forkMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_001);
      expect(forkMock.mock.calls.length).toBe(forks + 1);
    };

    const giveUpLog = () =>
      loggerCalls.filter((c) => c.message.includes("Max restart attempts reached")).at(-1);
    const retryLog = () =>
      loggerCalls.filter((c) => c.message.includes("Memory pressure has cleared")).at(-1);
    const logged = (text: string) => loggerCalls.some((c) => c.message.includes(text));

    return {
      host,
      crashSpy,
      restartedSpy,
      sample,
      sampleStartedAt,
      underPressure,
      clear,
      hangUntilWatchdogKill,
      awaitRestart,
      giveUpLog,
      retryLog,
      logged,
    };
  }

  /** Samples at the monitor's cadence; the first lands a minute after now. */
  async function samplesEveryMinute(record: () => void, count: number) {
    for (let i = 0; i < count; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      record();
    }
    await vi.advanceTimersByTimeAsync(30_000);
  }

  async function killThreeTimes(t: Awaited<ReturnType<typeof setup>>, beforeKill: () => void) {
    await t.hangUntilWatchdogKill(beforeKill);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(beforeKill);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(beforeKill);
  }

  it("logs the watchdog kill through the file logger with how long the host went unanswered", async () => {
    const t = await setup();
    const child = mockChildren[0] as MockUtilityChild;

    await t.hangUntilWatchdogKill();

    const killLog = loggerCalls.find((c) => c.message.includes("Watchdog: unresponsive"));
    expect(killLog?.level).toBe("warn");
    expect(killLog?.context).toMatchObject({
      pid: child.pid,
      unresponsiveMs: 3 * HEALTH_CHECK_MS,
    });
    t.host.dispose();
  });

  it("gives up after kills under pressure without calling them OOM, and retries once the pressure clears", async () => {
    const t = await setup();

    await killThreeTimes(t, t.underPressure);

    expect(t.crashSpy).toHaveBeenCalledTimes(1);
    const giveUp = t.giveUpLog();
    expect(giveUp?.message).not.toContain("likely OOM");
    expect(giveUp?.message).toContain("watchdog kill under memory pressure");
    expect(giveUp?.message).toContain("giving up until memory pressure clears");

    // Pressure persists: nothing restarts, however long it lasts.
    const forksAtGiveUp = forkMock.mock.calls.length;
    const restartsAtGiveUp = t.restartedSpy.mock.calls.length;
    for (let i = 0; i < 10; i++) {
      t.underPressure();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    // One clear sample is not enough; the same sample read twice is still one.
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    t.clear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);
    expect(t.restartedSpy).toHaveBeenCalledTimes(restartsAtGiveUp + 1);
    expect(t.retryLog()?.message).toContain("watchdog kill under memory pressure");

    t.host.dispose();
  });

  it("a pressure sample between two clear ones starts the clear run over", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    t.underPressure();
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("does not retry on stale or undecided readings", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    // Undecided samples (a failed probe) and then no samples at all.
    for (let i = 0; i < 5; i++) {
      t.sample({ watchdog: null, active: null });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    expect(t.retryLog()).toBeUndefined();

    t.host.dispose();
  });

  it("old swap occupancy at the kill is not pressure: only the active reading counts", async () => {
    const t = await setup();
    // A Mac carrying an old episode's swap: the watchdog reading is elevated,
    // nothing is actively pressing, and the host truly hangs.
    const oldSwap = () => t.sample({ watchdog: true, active: false });
    await killThreeTimes(t, oldSwap);
    expect(t.giveUpLog()?.message).toMatch(/last was a watchdog kill\)\), giving up$/);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await samplesEveryMinute(oldSwap, 10);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    expect(t.logged("No memory pressure around the watchdog kill; staying given up")).toBe(true);

    t.host.dispose();
  });

  it("old swap occupancy alone does not hold back the retry", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    // A Mac still carrying the episode's swap: the watchdog reading stays
    // elevated, but nothing is actively pressing.
    await vi.advanceTimersByTimeAsync(60_000);
    t.sample({ watchdog: true, active: false });
    await vi.advanceTimersByTimeAsync(60_000);
    t.sample({ watchdog: true, active: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("a give-up soon after a retry backs off, and a hang on the recovered machine stays given up", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const restartsAtGiveUp = t.restartedSpy.mock.calls.length;

    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.restartedSpy).toHaveBeenCalledTimes(restartsAtGiveUp + 1);

    await t.hangUntilWatchdogKill(t.underPressure);
    expect(t.crashSpy).toHaveBeenCalledTimes(2);
    const forksAtSecondGiveUp = forkMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(forkMock.mock.calls.length).toBe(forksAtSecondGiveUp);

    // Given up again within the crash window of the last recovery: two clears
    // are not enough until the back-off has passed.
    const { PRESSURE_RECOVERY_BACKOFF_BASE_MS } = await loadModule();
    const secondGiveUpAt = Date.now() - 11_000;
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtSecondGiveUp);
    await vi.advanceTimersByTimeAsync(
      secondGiveUpAt + PRESSURE_RECOVERY_BACKOFF_BASE_MS - Date.now() - 1
    );
    expect(forkMock.mock.calls.length).toBe(forksAtSecondGiveUp);
    t.clear();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(forkMock.mock.calls.length).toBe(forksAtSecondGiveUp + 1);
    expect(t.restartedSpy).toHaveBeenCalledTimes(restartsAtGiveUp + 2);
    expect(t.retryLog()?.context).toMatchObject({ backoffMs: PRESSURE_RECOVERY_BACKOFF_BASE_MS });

    // A hang on the recovered machine ends automatic recovery, though the
    // pressure before the recovery is still inside the crash window.
    await t.hangUntilWatchdogKill(t.clear);
    expect(t.crashSpy).toHaveBeenCalledTimes(3);
    expect(t.giveUpLog()?.message).toMatch(/giving up$/);
    const forksAtFinalGiveUp = forkMock.mock.calls.length;
    await samplesEveryMinute(t.clear, 20);
    expect(forkMock.mock.calls.length).toBe(forksAtFinalGiveUp);

    t.host.dispose();
  });

  it("gives up for good after watchdog kills on a healthy machine, without calling them OOM", async () => {
    const t = await setup();

    await killThreeTimes(t, t.clear);

    expect(t.crashSpy).toHaveBeenCalledTimes(1);
    const giveUp = t.giveUpLog();
    expect(giveUp?.message).not.toContain("likely OOM");
    expect(giveUp?.message).toContain("last was a watchdog kill)");
    expect(giveUp?.message).toMatch(/giving up$/);

    const forksAtGiveUp = forkMock.mock.calls.length;
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      t.clear();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    expect(t.retryLog()).toBeUndefined();

    t.host.dispose();
  });

  it("a crash the watchdog did not cause is not retried, even under pressure", async () => {
    const t = await setup();
    t.underPressure();

    for (let i = 0; i < 3; i++) {
      const child = mockChildren[mockChildren.length - 1] as MockUtilityChild;
      child.emit("message", { type: "ready" });
      child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(0);
      if (i < 2) await t.awaitRestart();
    }

    expect(t.crashSpy).toHaveBeenCalledTimes(1);
    expect(t.giveUpLog()?.message).toMatch(/giving up$/);
    const forksAtGiveUp = forkMock.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      t.clear();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    t.host.dispose();
  });

  it("a manual restart while waiting cancels the retry", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    t.host.manualRestart();
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);
    expect((t.host as any).pressureRecoveryTimer).toBeNull();

    // The replacement is running: the old timer must not fork a second host
    // beside it once the pressure clears.
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);
    t.host.dispose();
  });

  it("dispose while waiting leaves nothing to fire", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    t.host.dispose();
    expect((t.host as any).pressureRecoveryTimer).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    expect(t.retryLog()).toBeUndefined();
  });

  it("counts only clear samples taken after the give-up", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    // Stamped the same millisecond as the give-up: not after it.
    t.clear();
    await samplesEveryMinute(t.clear, 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    await samplesEveryMinute(t.clear, 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("an undecided sample between two clear ones starts the clear run over", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await samplesEveryMinute(t.clear, 1);
    await samplesEveryMinute(() => t.sample({ watchdog: null, active: null }), 1);
    await samplesEveryMinute(t.clear, 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    await samplesEveryMinute(t.clear, 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("two clear samples either side of a sleep are not consecutive", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await samplesEveryMinute(t.clear, 1);
    // Asleep: no timer runs while the wall clock moves on.
    vi.setSystemTime(Date.now() + 20 * 60_000);
    t.clear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    await samplesEveryMinute(t.clear, 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("retries a give-up whose pressure first shows in the sample after the kill", async () => {
    const t = await setup();
    // Samples minutes apart: the episode began after the last one.
    await killThreeTimes(t, t.clear);
    expect(t.giveUpLog()?.message).toMatch(/giving up$/);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await samplesEveryMinute(t.underPressure, 1);
    expect(t.logged("Memory pressure reported around the watchdog kill")).toBe(true);
    await samplesEveryMinute(t.underPressure, 3);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);
    expect(t.retryLog()).toBeDefined();

    t.host.dispose();
  });

  it("stays given up when no sample follows the kill", async () => {
    const t = await setup();
    await killThreeTimes(t, t.clear);
    const forksAtGiveUp = forkMock.mock.calls.length;

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.logged("No memory pressure around the watchdog kill; staying given up")).toBe(true);
    // A late pressure sample no longer revives it.
    await samplesEveryMinute(t.underPressure, 1);
    await samplesEveryMinute(t.clear, 3);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);
    expect((t.host as any).pressureRecoveryTimer).toBeNull();

    t.host.dispose();
  });

  it("names and retries a pressure kill that trips the burst guard alone", async () => {
    const t = await setup();
    // Kills at about 0, 21 and 22 minutes: three in the 30-minute window, but
    // only one gap under the slow-loop interval.
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(t.underPressure);

    expect(t.crashSpy).toHaveBeenCalledTimes(1);
    expect(t.giveUpLog()?.message).toContain(
      "3 crashes in 30min — last was a watchdog kill under memory pressure), giving up until memory pressure clears"
    );
    const forksAtGiveUp = forkMock.mock.calls.length;
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("an external exit after watchdog kills is not taken for one", async () => {
    const t = await setup();
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();

    const child = mockChildren[mockChildren.length - 1] as MockUtilityChild;
    child.emit("message", { type: "ready" });
    t.underPressure();
    child.emit("exit", 0);
    appMock.emit(
      "child-process-gone",
      {} as Electron.Event,
      {
        type: "Utility",
        name: serviceNameFor("/tmp/project"),
        reason: "killed",
        exitCode: 9,
      } as Electron.Details
    );
    await vi.advanceTimersByTimeAsync(0);

    expect(t.crashSpy).toHaveBeenCalledTimes(1);
    expect(t.giveUpLog()?.message).not.toContain("watchdog kill");
    expect((t.host as any).pressureRecoveryTimer).toBeNull();

    t.host.dispose();
  });

  it("a kill the watchdog could not deliver is not recorded as one", async () => {
    const t = await setup();
    killSpy.mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    const child = mockChildren[0] as MockUtilityChild;
    child.emit("message", { type: "ready" });
    t.underPressure();
    await vi.advanceTimersByTimeAsync(4 * HEALTH_CHECK_MS);
    expect(killSpy).toHaveBeenCalledWith(child.pid, "SIGKILL");
    expect((t.host as any).watchdogKill).toBeNull();

    t.host.dispose();
  });

  it("a recovery whose fork fails waits for the next clearance instead of giving up for good", async () => {
    const t = await setup();
    await killThreeTimes(t, t.underPressure);
    const forksAtGiveUp = forkMock.mock.calls.length;

    forkMock.mockImplementationOnce(() => {
      throw new Error("spawn EAGAIN");
    });
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);
    expect((t.host as any).pressureRecoveryTimer).not.toBeNull();

    const { PRESSURE_RECOVERY_BACKOFF_BASE_MS } = await loadModule();
    await samplesEveryMinute(t.clear, PRESSURE_RECOVERY_BACKOFF_BASE_MS / 60_000 + 1);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 2);
    expect(mockChildren).toHaveLength(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("confirms from a sample begun before the kill but published after it", async () => {
    const t = await setup();
    await killThreeTimes(t, t.clear);
    const killedAt = Date.now();
    const forksAtGiveUp = forkMock.mock.calls.length;

    // Its probe started 2s before the kill, after the clear one the kill saw.
    t.sampleStartedAt(true, killedAt - 2_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.logged("Memory pressure reported around the watchdog kill")).toBe(true);
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("counts pressure seen at an earlier kill in the same crash loop", async () => {
    const t = await setup();
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(t.underPressure);
    await t.awaitRestart();
    // A clear sample lands just before the last kill.
    await t.hangUntilWatchdogKill(t.clear);

    expect(t.giveUpLog()?.message).toContain("giving up until memory pressure clears");
    const forksAtGiveUp = forkMock.mock.calls.length;
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("does not take pressure sampled long after the kill (a sleep) for the kill's cause", async () => {
    const t = await setup();
    await killThreeTimes(t, t.clear);
    const killedAt = Date.now();
    const forksAtGiveUp = forkMock.mock.calls.length;

    // Asleep before the first poll; the machine wakes into unrelated pressure.
    vi.setSystemTime(killedAt + 20 * 60_000);
    t.underPressure();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.logged("No memory pressure around the watchdog kill; staying given up")).toBe(true);
    await samplesEveryMinute(t.clear, 3);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp);

    t.host.dispose();
  });

  it("a clear sample after the kill does not veto pressure reported later in the window", async () => {
    const t = await setup();
    await killThreeTimes(t, t.clear);
    const forksAtGiveUp = forkMock.mock.calls.length;

    // Its probe began just before the kill and found nothing.
    t.sampleStartedAt(false, Date.now() - 2_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.logged("staying given up")).toBe(false);
    await samplesEveryMinute(t.underPressure, 1);
    expect(t.logged("Memory pressure reported around the watchdog kill")).toBe(true);
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });

  it("pressure published after an earlier kill still counts once a clear sample replaces it", async () => {
    const t = await setup();
    await t.hangUntilWatchdogKill(t.clear);
    t.underPressure();
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(t.clear);
    await t.awaitRestart();
    await t.hangUntilWatchdogKill(t.clear);

    expect(t.giveUpLog()?.message).toContain("giving up until memory pressure clears");
    const forksAtGiveUp = forkMock.mock.calls.length;
    await samplesEveryMinute(t.clear, 2);
    expect(forkMock.mock.calls.length).toBe(forksAtGiveUp + 1);

    t.host.dispose();
  });
});
