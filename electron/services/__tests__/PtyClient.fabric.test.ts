import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { EventEmitter } from "events";
import os from "os";

vi.mock("electron", () => ({
  utilityProcess: {
    fork: vi.fn(),
  },
  dialog: {
    showMessageBox: vi.fn().mockResolvedValue({ response: 0 }),
  },
  app: {
    getPath: vi.fn().mockReturnValue("/mock/user/data"),
    on: vi.fn(),
    off: vi.fn(),
  },
}));

vi.mock("../TrashedPidTracker.js", () => ({
  getTrashedPidTracker: () => ({
    removeTrashed: vi.fn(),
    persistTrashed: vi.fn().mockResolvedValue(undefined),
    clearAll: vi.fn(),
  }),
}));

const crashReap = vi.hoisted(() => ({
  attachTerminal: vi.fn(),
  detachTerminal: vi.fn(),
}));

vi.mock("../TerminalCrashReapService.js", () => ({
  terminalCrashReapService: crashReap,
}));

// Pass-through by default (nothing to claim); individual tests hand back a
// claim and hold its reap open to exercise the restart/migration barrier.
const lineage = vi.hoisted(() => ({
  claim: vi.fn((_userData: string, _service?: string): string | null => null),
  reap: vi.fn((_claimed: string): Promise<void> => Promise.resolve()),
}));

// The Windows orphan kill after a host crash; only reached with a faked platform.
const windowsTreeKill = vi.hoisted(() =>
  vi.fn((_targets: unknown, _options: unknown) => Promise.resolve([] as unknown[]))
);

interface MockUtilityProcess extends EventEmitter {
  postMessage: Mock;
  kill: Mock;
  stdout: EventEmitter;
  stderr: EventEmitter;
}

interface ForkedShard {
  child: MockUtilityProcess;
  serviceName: string;
  execArgv: string[];
  env: Record<string, string>;
}

function createMockChild(): MockUtilityProcess {
  return Object.assign(new EventEmitter(), {
    postMessage: vi.fn(),
    kill: vi.fn(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}

function createMockPort() {
  return {
    close: vi.fn(),
    start: vi.fn(),
    on: vi.fn(),
    postMessage: vi.fn(),
  };
}

function messagesOfType(child: MockUtilityProcess, type: string): Record<string, unknown>[] {
  return child.postMessage.mock.calls
    .map((call: unknown[]) => call[0] as Record<string, unknown>)
    .filter((msg) => msg?.type === type);
}

/**
 * PTY fabric (DAINTREE_PTY_FABRIC) — per-project host shards behind the
 * PtyClient facade. These tests drive the fabric through the public API with
 * the flag forced on via config and assert the routing/aggregation/lifecycle
 * invariants the sharding must re-provide: per-project placement, port
 * routing + reroute, crash isolation (scoped orphan cleanup), crash-loop
 * migration to the default shard, idle retirement, cap overflow, and
 * OR-aggregated host signals.
 */
describe("PtyClient fabric", () => {
  let forks: ForkedShard[];
  let failNextFork: boolean;
  let PtyClientClass: typeof import("../PtyClient.js").PtyClient;
  let pluginProcessTools: typeof import("../../../shared/config/pluginProcessToolRegistry.js");
  let fabricConfig: typeof import("../pty/fabricConfig.js");
  let inventoryPrefetch: typeof import("../terminalInventoryPrefetch.js");

  beforeEach(async () => {
    forks = [];
    failNextFork = false;

    vi.resetModules();
    vi.doMock("electron", () => ({
      utilityProcess: {
        fork: vi.fn((_path: string, _args: string[], opts: Record<string, unknown>) => {
          if (failNextFork) {
            failNextFork = false;
            throw new Error("simulated fork failure");
          }
          const child = createMockChild();
          forks.push({
            child,
            serviceName: opts.serviceName as string,
            execArgv: (opts.execArgv as string[]) ?? [],
            env: (opts.env as Record<string, string>) ?? {},
          });
          return child;
        }),
      },
      dialog: {
        showMessageBox: vi.fn().mockResolvedValue({ response: 0 }),
      },
      app: {
        getPath: vi.fn().mockReturnValue("/mock/user/data"),
        on: vi.fn(),
        off: vi.fn(),
      },
    }));
    vi.doMock("../TrashedPidTracker.js", () => ({
      getTrashedPidTracker: () => ({
        removeTrashed: vi.fn(),
        persistTrashed: vi.fn().mockResolvedValue(undefined),
        clearAll: vi.fn(),
      }),
    }));

    lineage.claim.mockReset().mockReturnValue(null);
    lineage.reap.mockReset().mockResolvedValue(undefined);
    vi.doMock("../TerminalLineageLedger.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../TerminalLineageLedger.js")>()),
      claimShardLineageFile: lineage.claim,
      reapClaimedLineageFile: lineage.reap,
    }));
    windowsTreeKill.mockReset().mockResolvedValue([]);
    vi.doMock("../../utils/windowsTreeKill.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../utils/windowsTreeKill.js")>()),
      killWindowsProcessTrees: windowsTreeKill,
    }));

    PtyClientClass = (await import("../PtyClient.js")).PtyClient;
    fabricConfig = await import("../pty/fabricConfig.js");
    // Must come from the post-`resetModules` graph: a static top-level import
    // would be a different module instance than the one PtyClient reads, so
    // registrations here would be invisible to the code under test.
    pluginProcessTools = await import("../../../shared/config/pluginProcessToolRegistry.js");
    inventoryPrefetch = await import("../terminalInventoryPrefetch.js");

    // Install after imports: fake timers can stall module re-execution (#11661).
    vi.useFakeTimers();
  });

  afterEach(() => {
    // Clears the prefetch sweep's fake timer while fake timers are still installed.
    inventoryPrefetch._resetTerminalInventoryPrefetchForTests();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  const shardByService = (match: (name: string) => boolean): ForkedShard => {
    const found = forks.find((f) => match(f.serviceName));
    if (!found)
      throw new Error(
        `no fork matching predicate; forks: ${forks.map((f) => f.serviceName).join(", ")}`
      );
    return found;
  };

  const defaultShard = () => shardByService((n) => n === "daintree-pty-host");
  const projectShard = (projectId: string) =>
    shardByService((n) => n.startsWith(`daintree-pty-host:${projectId.slice(0, 16)}-`));

  const createFabricClient = (opts?: { maxProjectShards?: number }) => {
    // Pin the shard cap: the production fallback derives it from os.cpus(),
    // which is 1 on 3-vCPU CI runners and would collapse project shards.
    const client = new PtyClientClass({ fabric: true, maxProjectShards: 4, ...opts });
    defaultShard().child.emit("message", { type: "ready" });
    return client;
  };

  describe("flag off (singleton parity)", () => {
    it("keeps a single host with the legacy service name regardless of projectIds", () => {
      const client = new PtyClientClass({ fabric: false });
      defaultShard().child.emit("message", { type: "ready" });

      client.spawn("t1", { cwd: "/tmp", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24, projectId: "project-b" });

      expect(forks).toHaveLength(1);
      expect(forks[0].serviceName).toBe("daintree-pty-host");
      expect(messagesOfType(forks[0].child, "spawn")).toHaveLength(2);
      client.dispose();
    });

    it.each([
      [4, 512],
      [8, 512],
      [16, 512],
      [32, 1024],
      [64, 2048],
      [256, 2048],
    ])(
      "RAM-scales the single host's heap on a %i GB machine to %i MB and mirrors it into the governor env",
      (totalMemGb, expectedMb) => {
        const totalmem = vi.spyOn(os, "totalmem").mockReturnValue(totalMemGb * 1024 ** 3);
        try {
          const client = new PtyClientClass({ fabric: false });
          expect(forks).toHaveLength(1);
          expect(forks[0].execArgv).toContain(`--max-old-space-size=${expectedMb}`);
          expect(forks[0].env.DAINTREE_PTY_HEAP_BUDGET_MB).toBe(String(expectedMb));
          client.dispose();
        } finally {
          totalmem.mockRestore();
        }
      }
    );
  });

  describe("dispose (#13167)", () => {
    it("waits for every shard's host to exit before settling", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shards = [defaultShard(), projectShard("project-a")];

      let settled = false;
      client.dispose();
      void client.waitForHostsExited().then(() => {
        settled = true;
      });
      for (const shard of shards) {
        expect(messagesOfType(shard.child, "dispose")).toHaveLength(1);
      }

      await vi.advanceTimersByTimeAsync(1_500);
      expect(settled).toBe(false);

      shards[0].child.emit("exit", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);

      shards[1].child.emit("exit", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
    });

    it("also waits for a shard still retiring when quit begins", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const retiring = projectShard("project-a");
      retiring.child.emit("message", { type: "ready" });
      retiring.child.emit("message", { type: "exit", id: "t1", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(retiring.child, "dispose")).toHaveLength(1);

      let exitedOnTheirOwn: boolean | null = null;
      client.dispose();
      void client.waitForHostsExited().then((result) => {
        exitedOnTheirOwn = result;
      });
      defaultShard().child.emit("exit", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(exitedOnTheirOwn).toBeNull();

      retiring.child.emit("exit", 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(exitedOnTheirOwn).toBe(true);
    });
  });

  describe("placement", () => {
    it("gives each project its own shard and routes terminal ops to the owner", () => {
      const client = createFabricClient();

      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });

      expect(forks).toHaveLength(3);
      const shardA = projectShard("project-a");
      const shardB = projectShard("project-b");
      // On-demand project shards deliver their queued spawn on first ready; the
      // pre-ready send is gated so it isn't delivered twice (once queued, once
      // by the first-ready replay).
      shardA.child.emit("message", { type: "ready" });
      shardB.child.emit("message", { type: "ready" });
      expect(shardA.serviceName).not.toBe(shardB.serviceName);
      expect(messagesOfType(shardA.child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      expect(messagesOfType(shardB.child, "spawn").map((m) => m.id)).toEqual(["t2"]);

      client.write("t1", "echo hi\r");
      client.write("t2", "ls\r");
      expect(messagesOfType(shardA.child, "write").map((m) => m.id)).toEqual(["t1"]);
      expect(messagesOfType(shardB.child, "write").map((m) => m.id)).toEqual(["t2"]);

      // Unknown ids fall back to the default shard.
      client.write("t-unknown", "x");
      expect(messagesOfType(defaultShard().child, "write").map((m) => m.id)).toEqual(["t-unknown"]);
      client.dispose();
    });

    it("keeps projectless terminals on the default shard", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/tmp", cols: 80, rows: 24 });
      expect(forks).toHaveLength(1);
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("keeps a host's throwaway runs on the default shard, taking no project's slot (#14445)", () => {
      const client = createFabricClient();
      client.spawn("daintree-throwaway-1", {
        cwd: "/tmp",
        cols: 80,
        rows: 24,
        projectId: "daintree:host-throwaway",
      });
      expect(forks).toHaveLength(1);
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual([
        "daintree-throwaway-1",
      ]);
      client.dispose();
    });

    it("groups fleet broadcast writes per owning shard", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t3", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });

      client.broadcastWrite(["t1", "t2", "t3"], "hello");

      const shardA = projectShard("project-a");
      const shardB = projectShard("project-b");
      expect(messagesOfType(shardA.child, "broadcast-write")).toEqual([
        { type: "broadcast-write", ids: ["t1", "t2"], data: "hello", reportSuccess: false },
      ]);
      expect(messagesOfType(shardB.child, "broadcast-write")).toEqual([
        { type: "broadcast-write", ids: ["t3"], data: "hello", reportSuccess: false },
      ]);
      expect(messagesOfType(defaultShard().child, "broadcast-write")).toHaveLength(0);
      client.dispose();
    });

    it("reports answers from every input path and every shard on the one client", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      projectShard("project-a").child.emit("message", { type: "ready" });
      const answers: unknown[] = [];
      client.on("terminal-input", (id: string, notice: unknown) => answers.push([id, notice]));

      client.write("t1", "hello");
      client.write("t1", "\x1b\r");
      client.write("t1", "\r");
      client.sendKey("t1", "escape");
      client.submit("t2", "go");
      client.submit("t2", "wake", undefined, undefined, "settled-prompt");
      client.broadcastWrite(["t1", "t2"], "y");
      client.batchDoubleEscape(["t2"]);
      projectShard("project-a").child.emit("message", {
        type: "terminal-input",
        id: "t1",
        answer: "submit",
      });

      expect(answers).toEqual([
        ["t1", { answer: "submit" }],
        ["t1", { answer: "key" }],
        ["t2", { answer: "submit" }],
        ["t1", { answer: "key" }],
        ["t2", { answer: "key" }],
        ["t2", { answer: "key" }],
        ["t1", { answer: "submit" }],
      ]);
      client.dispose();
    });

    it("routes kill-by-project to the owning shard and resolves its broker response", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.killByProject("project-a");
      const request = messagesOfType(shardA.child, "kill-by-project")[0];
      expect(request).toBeDefined();
      expect(messagesOfType(defaultShard().child, "kill-by-project")).toHaveLength(0);

      shardA.child.emit("message", {
        type: "kill-by-project-result",
        requestId: request.requestId,
        killed: 1,
      });
      await expect(promise).resolves.toBe(1);
      client.dispose();
    });

    // #17776: restore reads every record in one request instead of one per id.
    it("reads a project's terminal records from its owning shard in a single request", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getProjectTerminalsAsync("project-a");
      const requests = messagesOfType(shardA.child, "get-project-terminals");
      expect(requests).toHaveLength(1);
      expect(requests[0].projectId).toBe("project-a");
      expect(messagesOfType(defaultShard().child, "get-project-terminals")).toHaveLength(0);
      expect(messagesOfType(shardA.child, "get-terminal")).toHaveLength(0);

      const records = [
        { id: "t2", projectId: "project-a", kind: "terminal" },
        { id: "t1", projectId: "project-a", kind: "terminal" },
      ];
      shardA.child.emit("message", {
        type: "project-terminals",
        requestId: requests[0].requestId,
        terminals: records,
      });
      await expect(promise).resolves.toEqual(records);
      client.dispose();
    });

    it.each([
      [1, false],
      [32, false],
      [64, false],
      [1, true],
      [32, true],
      [64, true],
    ])(
      "restores %i panes with one inventory request and reply (prefetch hit: %s)",
      async (count, prefetchHit) => {
        const prefetch = inventoryPrefetch;
        const client = createFabricClient();
        const ids = Array.from({ length: count }, (_, i) => `t${count - i}`);
        for (const id of ids) {
          client.spawn(id, { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        }
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });
        client.spawn("b1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
        projectShard("project-b").child.emit("message", { type: "ready" });

        let inventory: Promise<{ id: string }[]>;
        if (prefetchHit) {
          void prefetch.prefetchTerminalInventory("project-a", (id) =>
            prefetch.buildTerminalInventory(client, id)
          );
          inventory = prefetch.consumeTerminalInventoryPrefetch("project-a")!;
        } else {
          expect(prefetch.consumeTerminalInventoryPrefetch("project-a")).toBeNull();
          inventory = prefetch.buildTerminalInventory(client, "project-a");
        }
        const [request] = messagesOfType(shardA.child, "get-project-terminals");
        shardA.child.emit("message", {
          type: "project-terminals",
          requestId: request.requestId,
          terminals: ids.map((id) => ({ id, projectId: "project-a", kind: "terminal" })),
        });
        expect((await inventory).map((t) => t.id)).toEqual(ids);

        const sent = (type: string) =>
          forks.reduce((n, fork) => n + messagesOfType(fork.child, type).length, 0);
        expect(forks).toHaveLength(3);
        expect(sent("get-project-terminals")).toBe(1);
        expect(sent("get-terminals-for-project")).toBe(0);
        expect(sent("get-terminal")).toBe(0);
        client.dispose();
      }
    );

    it("restores a mixed host reply: live grid kept, exited kept without one, dev-preview and assistant left out", async () => {
      const client = createFabricClient();
      for (const id of ["live", "dp", "exited", "assistant"]) {
        client.spawn(id, { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      }
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const inventory = inventoryPrefetch.buildTerminalInventory(client, "project-a");
      const [request] = messagesOfType(shardA.child, "get-project-terminals");
      const base = { projectId: "project-a", kind: "terminal" };
      shardA.child.emit("message", {
        type: "project-terminals",
        requestId: request.requestId,
        terminals: [
          { ...base, id: "live", hasPty: true, ptyCols: 203, ptyRows: 51 },
          { ...base, id: "dp", kind: "dev-preview", hasPty: true },
          { ...base, id: "exited", hasPty: false, isExited: true },
          { ...base, id: "assistant", hasPty: true, isAssistantTerminal: true },
        ],
      });

      const [live, exited, ...rest] = await inventory;
      expect(rest).toEqual([]);
      expect(live).toMatchObject({ id: "live", projectId: "project-a", ptyCols: 203, ptyRows: 51 });
      expect(exited).toMatchObject({ id: "exited", projectId: "project-a", hasPty: false });
      expect(exited?.ptyCols).toBeUndefined();
      expect(exited?.ptyRows).toBeUndefined();
      client.dispose();
    });

    it("drops a preserved record whose id respawned in another project, and keeps one its shard still owns (#16811)", async () => {
      const client = createFabricClient();
      for (const id of ["t1", "t2", "t4"]) {
        client.spawn(id, { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      }
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      client.spawn("t3", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardB = projectShard("project-b");
      shardB.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      shardA.child.emit("message", { type: "exit", id: "t4", exitCode: 0, preserved: true });
      client.spawn("t1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });

      const promise = client.getProjectTerminalsAsync("project-a");
      const [request] = messagesOfType(shardA.child, "get-project-terminals");
      const live = { id: "t2", projectId: "project-a", kind: "terminal", hasPty: true };
      const preserved = { id: "t4", projectId: "project-a", kind: "terminal", hasPty: false };
      shardA.child.emit("message", {
        type: "project-terminals",
        requestId: request.requestId,
        terminals: [
          { id: "t1", projectId: "project-a", kind: "terminal", hasPty: false },
          live,
          preserved,
        ],
      });
      // The moved id is read where it lives now, as a per-id read would.
      await vi.waitFor(() => expect(messagesOfType(shardB.child, "get-terminal")).toHaveLength(1));
      const [read] = messagesOfType(shardB.child, "get-terminal");
      expect(read.id).toBe("t1");
      shardB.child.emit("message", {
        type: "terminal-info",
        requestId: read.requestId,
        terminal: { id: "t1", projectId: "project-b", kind: "terminal", hasPty: true },
      });

      await expect(promise).resolves.toEqual([live, preserved]);
      client.dispose();
    });

    it("reads a record whose id moved to the project's own shard mid-read from its new owner", async () => {
      // The default shard infers the project for a projectless record; before
      // its reply lands, the id respawns on the project's newly created shard.
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24 });
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24 });
      defaultShard().child.emit("message", { type: "ready" });
      defaultShard().child.emit("message", {
        type: "exit",
        id: "t1",
        exitCode: 0,
        preserved: true,
      });

      const promise = client.getProjectTerminalsAsync("project-a");
      const [request] = messagesOfType(defaultShard().child, "get-project-terminals");
      const stayed = { id: "t2", projectId: "project-a", kind: "terminal", hasPty: true };
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      defaultShard().child.emit("message", {
        type: "project-terminals",
        requestId: request.requestId,
        terminals: [
          // The registry stamps the project it inferred onto the record.
          { id: "t1", projectId: "project-a", kind: "terminal", hasPty: false },
          stayed,
        ],
      });
      await vi.waitFor(() => expect(messagesOfType(shardA.child, "get-terminal")).toHaveLength(1));
      const [read] = messagesOfType(shardA.child, "get-terminal");
      const current = { id: "t1", projectId: "project-a", kind: "terminal", hasPty: true };
      shardA.child.emit("message", {
        type: "terminal-info",
        requestId: read.requestId,
        terminal: current,
      });

      await expect(promise).resolves.toEqual([current, stayed]);
      client.dispose();
    });

    it("drops a moved id whose owner now holds a projectless record", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      defaultShard().child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      client.spawn("t1", { cwd: "/b", cols: 80, rows: 24 });

      const promise = client.getProjectTerminalsAsync("project-a");
      const [request] = messagesOfType(shardA.child, "get-project-terminals");
      shardA.child.emit("message", {
        type: "project-terminals",
        requestId: request.requestId,
        terminals: [{ id: "t1", projectId: "project-a", kind: "terminal", hasPty: false }],
      });
      await vi.waitFor(() =>
        expect(messagesOfType(defaultShard().child, "get-terminal")).toHaveLength(1)
      );
      const [read] = messagesOfType(defaultShard().child, "get-terminal");
      defaultShard().child.emit("message", {
        type: "terminal-info",
        requestId: read.requestId,
        terminal: { id: "t1", kind: "terminal", hasPty: true },
      });

      await expect(promise).resolves.toEqual([]);
      client.dispose();
    });

    it("resolves an empty project inventory when a live shard never answers", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getProjectTerminalsAsync("project-a");
      await vi.advanceTimersByTimeAsync(5_001);

      await expect(promise).resolves.toEqual([]);
      client.dispose();
    });

    it("keeps the id-only project read on the owning shard", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getTerminalsForProjectAsync("project-a");
      const [request] = messagesOfType(shardA.child, "get-terminals-for-project");
      expect(request.projectId).toBe("project-a");
      shardA.child.emit("message", {
        type: "terminals-for-project",
        requestId: request.requestId,
        terminalIds: ["t2", "t1"],
      });
      await expect(promise).resolves.toEqual(["t2", "t1"]);
      client.dispose();
    });

    it("resolves an empty project inventory when the owning shard goes away mid-read", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getProjectTerminalsAsync("project-a");
      shardA.child.emit("exit", 1);

      await expect(promise).resolves.toEqual([]);
      client.dispose();
    });

    // The dev preview cancels revival work on this announcement (#13170): the
    // exits that follow the kill arrive too late to stop a queued respawn.
    it("announces a project-wide kill before sending either kill request", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const sentAtAnnouncement: number[] = [];
      client.on("project-kill-requested", (projectId: string) => {
        expect(projectId).toBe("project-a");
        sentAtAnnouncement.push(
          messagesOfType(shardA.child, "kill-by-project").length +
            messagesOfType(shardA.child, "graceful-kill-by-project").length
        );
      });

      void client.killByProject("project-a");
      void client.gracefulKillByProjectConfirmed("project-a");

      expect(sentAtAnnouncement).toEqual([0, 1]);
      client.dispose();
    });

    it("pins projects beyond the shard cap to the default shard", () => {
      const client = createFabricClient({ maxProjectShards: 1 });
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });

      expect(forks).toHaveLength(2); // default + project-a only
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t2"]);

      // Placement is sticky: subsequent per-project ops for the overflow
      // project stay on the default shard.
      client.killByProject("project-b");
      expect(messagesOfType(defaultShard().child, "kill-by-project")).toHaveLength(1);
      client.dispose();
    });

    it.each([
      [32, 1024],
      [64, 2048],
    ])(
      "RAM-scales the default and project shard heaps alike on a %i GB machine to %i MB",
      (totalMemGb, expectedMb) => {
        const totalmem = vi.spyOn(os, "totalmem").mockReturnValue(totalMemGb * 1024 ** 3);
        try {
          const client = createFabricClient();
          client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });

          for (const shard of [defaultShard(), projectShard("project-a")]) {
            expect(shard.execArgv).toContain(`--max-old-space-size=${expectedMb}`);
            expect(shard.env.DAINTREE_PTY_HEAP_BUDGET_MB).toBe(String(expectedMb));
          }
          client.dispose();
        } finally {
          totalmem.mockRestore();
        }
      }
    );

    it.each([
      [true, 768, 768],
      [true, 0, 256],
      [false, 768, 768],
      [false, 0, 256],
    ])(
      "with fabric=%s, a memoryLimitMb of %i overrides the 64 GB budget and forks at %i MB",
      (fabric, memoryLimitMb, expectedMb) => {
        const totalmem = vi.spyOn(os, "totalmem").mockReturnValue(64 * 1024 ** 3);
        try {
          const client = new PtyClientClass({ fabric, maxProjectShards: 4, memoryLimitMb });
          defaultShard().child.emit("message", { type: "ready" });
          client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });

          expect(forks).toHaveLength(fabric ? 2 : 1);
          for (const shard of forks) {
            expect(shard.execArgv).toContain(`--max-old-space-size=${expectedMb}`);
            expect(shard.env.DAINTREE_PTY_HEAP_BUDGET_MB).toBe(String(expectedMb));
          }
          client.dispose();
        } finally {
          totalmem.mockRestore();
        }
      }
    );
  });

  describe("shard ready replay", () => {
    it("replays owned spawns and cached host-wide config on a project shard's first ready", () => {
      const client = createFabricClient();
      client.setResourceProfile("efficiency" as never);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      shardA.child.emit("message", { type: "ready" });

      expect(messagesOfType(shardA.child, "set-log-level-overrides")).toHaveLength(1);
      expect(messagesOfType(shardA.child, "set-plugin-agent-registry")).toHaveLength(1);
      expect(messagesOfType(shardA.child, "set-plugin-process-tool-registry")).toHaveLength(1);
      expect(messagesOfType(shardA.child, "set-resource-profile")).toHaveLength(1);
      // The pre-ready spawn send was dropped by the real host; ready replays it.
      expect(messagesOfType(shardA.child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      // Only this shard's terminals replay — never siblings'.
      client.dispose();
    });

    it("fans a plugin process-tool sync out to every ready shard, carrying live content (#11613)", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const defaultChild = defaultShard().child;
      defaultChild.emit("message", { type: "ready" });
      shardA.child.postMessage.mockClear();
      defaultChild.postMessage.mockClear();

      try {
        pluginProcessTools.registerPluginProcessTools("acme.tools", [
          { command: "acme-cli", iconId: "sparkles" },
        ]);
        client.syncPluginProcessToolRegistry();

        // Every ready shard gets it — a per-project shard is not covered by the
        // default shard's copy — and the payload reflects the registry at call
        // time rather than an empty or cached snapshot.
        for (const child of [shardA.child, defaultChild]) {
          const sent = messagesOfType(child, "set-plugin-process-tool-registry");
          expect(sent).toHaveLength(1);
          expect(sent[0].registry).toEqual({ "acme-cli": "sparkles" });
        }
      } finally {
        pluginProcessTools.clearPluginProcessToolRegistryForTests();
        client.dispose();
      }
    });

    it("mirrors the process-tool registry before replaying spawns (#11613)", () => {
      // Ordering is the contract: a terminal replayed onto a restarted host must
      // resolve its tab icon from the first process-tree poll, so the registry
      // has to land before the spawn, not after.
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      shardA.child.emit("message", { type: "ready" });

      const types = shardA.child.postMessage.mock.calls.map(
        (call: unknown[]) => (call[0] as Record<string, unknown>)?.type
      );
      expect(types).toContain("set-plugin-process-tool-registry");
      expect(types).toContain("spawn");
      expect(types.indexOf("set-plugin-process-tool-registry")).toBeLessThan(
        types.indexOf("spawn")
      );
      client.dispose();
    });
  });

  describe("crash isolation", () => {
    it.skipIf(process.platform === "win32")(
      "scopes orphan-PID cleanup to the crashed shard's terminals",
      async () => {
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        try {
          const client = createFabricClient();
          client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
          client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24 });
          const shardA = projectShard("project-a");
          shardA.child.emit("message", { type: "ready" });
          shardA.child.emit("message", { type: "terminal-pid", id: "t1", pid: 11111 });
          defaultShard().child.emit("message", { type: "terminal-pid", id: "t2", pid: 22222 });

          shardA.child.emit("exit", 1);
          await vi.advanceTimersByTimeAsync(0);

          const killedPids = killSpy.mock.calls.map((c) => c[0]);
          expect(killedPids).toContain(-11111);
          expect(killedPids).not.toContain(-22222);
          expect(killedPids).not.toContain(22222);
          // The crashed host's exits will never arrive, so its terminals are
          // released from the crash reaper here; the sibling's stay tracked.
          const detached = crashReap.detachTerminal.mock.calls.map((c) => c[0]);
          expect(detached).toContain("t1");
          expect(detached).not.toContain("t2");
          client.dispose();
        } finally {
          killSpy.mockRestore();
        }
      }
    );

    it("on Windows, tree-kills the crashed shard's orphans in the background and restarts after", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const original = Object.getOwnPropertyDescriptor(process, "platform")!;
      let treesGone: (value: unknown[]) => void = () => {};
      windowsTreeKill.mockImplementationOnce(
        () => new Promise<unknown[]>((resolve) => (treesGone = resolve))
      );
      try {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24 });
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });
        shardA.child.emit("message", { type: "terminal-pid", id: "t1", pid: 11111 });
        shardA.child.emit("message", {
          type: "terminal-identity",
          id: "t1",
          pid: 11111,
          startTime: 1_760_256_000_123_456,
        });
        defaultShard().child.emit("message", { type: "terminal-pid", id: "t2", pid: 22222 });
        const forkCountBefore = forks.length;

        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        shardA.child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);

        expect(windowsTreeKill).toHaveBeenCalledTimes(1);
        expect(windowsTreeKill).toHaveBeenCalledWith(
          [{ pid: 11111, startTime: 1_760_256_000_123_456 }],
          { timeoutMs: 3000 }
        );
        // The dead host no longer pins these PIDs: no bare-PID kill, ever.
        expect(killSpy).not.toHaveBeenCalled();
        // The replacement host waits for the old trees, as it does for the lineage reap.
        expect(forks.length).toBe(forkCountBefore);

        treesGone([]);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(forks.length).toBe(forkCountBefore + 1);
        client.dispose();
      } finally {
        Object.defineProperty(process, "platform", original);
        killSpy.mockRestore();
      }
    });

    it("on Windows, passes each shell's reported identity to the crash cleanup", async () => {
      const original = Object.getOwnPropertyDescriptor(process, "platform")!;
      try {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });
        shardA.child.emit("message", { type: "terminal-pid", id: "t1", pid: 11111 });
        shardA.child.emit("message", { type: "terminal-pid", id: "t2", pid: 11112 });
        shardA.child.emit("message", {
          type: "terminal-identity",
          id: "t1",
          pid: 11111,
          startTime: 1_760_256_000_123_456,
        });
        // An identity for a PID the terminal no longer has is stale.
        shardA.child.emit("message", {
          type: "terminal-identity",
          id: "t2",
          pid: 99999,
          startTime: 1_760_256_000_999_999,
        });

        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        shardA.child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(0);

        // A shell whose PID was taken over since the crash is refused by the
        // helper; one with no identity is never walked by bare PID — its
        // pseudoconsole died with the host and the Job Object holds the rest.
        expect(windowsTreeKill).toHaveBeenCalledWith(
          [{ pid: 11111, startTime: 1_760_256_000_123_456 }],
          { timeoutMs: 3000 }
        );
        client.dispose();
      } finally {
        Object.defineProperty(process, "platform", original);
      }
    });

    it("on Windows, finishes the tree kills a disposing host handed over, and quit waits for them", async () => {
      const original = Object.getOwnPropertyDescriptor(process, "platform")!;
      let treesGone: (value: unknown[]) => void = () => {};
      windowsTreeKill.mockImplementationOnce(
        () => new Promise<unknown[]>((resolve) => (treesGone = resolve))
      );
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const client = createFabricClient();
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        client.dispose();
        let exited: boolean | null = null;
        void client.waitForHostsExited().then((value) => (exited = value));

        // The handoff comes from a host already disposing: its shard is retired.
        const roots = [{ pid: 33333, startTime: 1_760_256_000_123_456 }];
        defaultShard().child.emit("message", { type: "tree-kill-handoff", roots });
        defaultShard().child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(0);

        expect(windowsTreeKill).toHaveBeenCalledWith(roots, { timeoutMs: 3000 });
        expect(exited).toBeNull();

        treesGone([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(exited).toBe(false);
      } finally {
        Object.defineProperty(process, "platform", original);
        warnSpy.mockRestore();
      }
    });

    it("registers every terminal with the crash reaper and releases it on exit (#13176)", async () => {
      crashReap.attachTerminal.mockClear();
      crashReap.detachTerminal.mockClear();
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24 });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "terminal-pid", id: "t1", pid: 11111 });
      defaultShard().child.emit("message", { type: "terminal-pid", id: "t2", pid: 22222 });

      expect(crashReap.attachTerminal).toHaveBeenCalledWith("t1", 11111, expect.any(Number));
      expect(crashReap.attachTerminal).toHaveBeenCalledWith("t2", 22222, expect.any(Number));

      const generation = crashReap.attachTerminal.mock.calls.find((c) => c[0] === "t1")?.[2];
      shardA.child.emit("message", {
        type: "exit",
        id: "t1",
        exitCode: 0,
        launchGeneration: generation,
      });
      expect(crashReap.detachTerminal).toHaveBeenCalledWith("t1", generation);
      expect(crashReap.detachTerminal).not.toHaveBeenCalledWith("t2", expect.anything());
      client.dispose();
    });

    it("respawns only the crashed shard's terminals on its restarted host", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24 });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const defaultChild = defaultShard().child;
      defaultChild.postMessage.mockClear();
      const forkCountBefore = forks.length;

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(forks.length).toBe(forkCountBefore + 1);
      const restarted = forks[forks.length - 1];
      expect(restarted.serviceName).toBe(shardA.serviceName);
      restarted.child.emit("message", { type: "ready" });

      const respawns = messagesOfType(restarted.child, "spawn");
      expect(respawns.map((m) => m.id)).toEqual(["t1"]);
      // A restarted host is a fresh process with an empty plugin registry, so
      // the mirror has to be replayed here too — and before the respawn, or the
      // recovered terminal resolves its icon against an empty map. The
      // first-ready test can't catch a restart-only regression.
      const restartedTypes = restarted.child.postMessage.mock.calls.map(
        (call: unknown[]) => (call[0] as Record<string, unknown>)?.type
      );
      expect(restartedTypes).toContain("set-plugin-process-tool-registry");
      expect(restartedTypes.indexOf("set-plugin-process-tool-registry")).toBeLessThan(
        restartedTypes.indexOf("spawn")
      );
      // The respawn is a NEW incarnation.
      expect(
        (respawns[0].options as { launchGeneration?: number }).launchGeneration
      ).toBeGreaterThan(1);
      // The healthy default shard saw no respawn traffic.
      expect(messagesOfType(defaultChild, "spawn")).toHaveLength(0);
      client.dispose();
    });

    it("sends a move to the owning shard only, and refuses a foreign project's", async () => {
      // The crash-replay specs below prove only the cache. Without this one, a
      // fix that mutated the cache but never sent would leave the live record —
      // the thing the palette actually reads — stale until a host crash.
      const client = createFabricClient();
      client.spawn("t1", {
        cwd: "/a",
        cols: 80,
        rows: 24,
        projectId: "project-a",
        worktreeId: "/repo",
      });
      client.spawn("t2", { cwd: "/tmp", cols: 80, rows: 24 });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const defaultChild = defaultShard().child;
      shardA.child.postMessage.mockClear();
      defaultChild.postMessage.mockClear();

      client.updateWorktreeId("t1", "/repo/.worktrees/feature", "project-a");

      const sent = messagesOfType(shardA.child, "update-worktree-id");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        id: "t1",
        worktreeId: "/repo/.worktrees/feature",
        expectedProjectId: "project-a",
      });
      expect(messagesOfType(defaultChild, "update-worktree-id")).toHaveLength(0);

      // A sender on another project must not reach into this run's replay cache,
      // or a refused live write would still come true on the next crash respawn.
      client.updateWorktreeId("t1", "/elsewhere", "project-b");

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      const restarted = forks[forks.length - 1];
      restarted.child.emit("message", { type: "ready" });
      const respawns = messagesOfType(restarted.child, "spawn");
      expect((respawns[0].options as { worktreeId?: string }).worktreeId).toBe(
        "/repo/.worktrees/feature"
      );
      client.dispose();
    });

    it("respawns with no worktree at all after an explicit clear", async () => {
      // The clear has to delete the cached key, not blank it: a replay carrying
      // `worktreeId: ""` would re-file the run under a worktree named "".
      const client = createFabricClient();
      client.spawn("t1", {
        cwd: "/a",
        cols: 80,
        rows: 24,
        projectId: "project-a",
        worktreeId: "/repo/.worktrees/old",
      });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      client.updateWorktreeId("t1", null, "project-a");

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      const restarted = forks[forks.length - 1];
      restarted.child.emit("message", { type: "ready" });

      const respawns = messagesOfType(restarted.child, "spawn");
      expect(respawns[0].options as Record<string, unknown>).not.toHaveProperty("worktreeId");
      client.dispose();
    });

    it.each([
      [
        "deploy (#16023)",
        "daintree-decisions-deploy-1",
        "npx --yes @daintreehq/decisions-cli@0.1.0 deploy --name n --bucket n",
      ],
      [
        "removal (#16202)",
        "daintree-decisions-remove-1",
        "npx --yes @daintreehq/decisions-cli@0.3.0 remove https://relay.example.workers.dev",
      ],
    ])(
      "never replays a Decisions relay %s after a crash, and reports it lost",
      async (_label, deploy, command) => {
        const client = createFabricClient();
        const lost: string[] = [];
        client.on("terminal-lost", (id: string) => lost.push(id));
        client.spawn(deploy, {
          cwd: "/home/me",
          cols: 80,
          rows: 24,
          projectId: "project-a",
          command,
        });
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });
        // The first launch runs it once.
        expect(messagesOfType(shardA.child, "spawn").map((m) => m.id)).toEqual([deploy, "t1"]);

        shardA.child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);
        const restarted = forks[forks.length - 1];
        restarted.child.emit("message", { type: "ready" });

        expect(messagesOfType(restarted.child, "spawn").map((m) => m.id)).toEqual(["t1"]);
        expect(lost).toEqual([deploy]);
        client.dispose();
      }
    );

    it("leaves a Decisions relay deploy behind when its shard's terminals migrate (#16023)", async () => {
      const client = createFabricClient();
      client.spawn("daintree-decisions-deploy-1", {
        cwd: "/home/me",
        cols: 80,
        rows: 24,
        projectId: "project-a",
        command: "npx --yes @daintreehq/decisions-cli@0.1.0 deploy --name n --bucket n",
      });
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      projectShard("project-a").child.emit("message", { type: "ready" });

      for (let i = 0; i < 3; i++) {
        const shardChild = forks[forks.length - 1].child;
        shardChild.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("migrates a crash-looping project shard's terminals to the default shard without a global host-crash", async () => {
      const client = createFabricClient();
      const hostCrash = vi.fn();
      client.on("host-crash", hostCrash);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      projectShard("project-a").child.emit("message", { type: "ready" });

      // Three crashes inside the window exhaust the shard's restart budget.
      for (let i = 0; i < 3; i++) {
        const shardChild = forks[forks.length - 1].child;
        shardChild.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      expect(hostCrash).not.toHaveBeenCalled();
      const migrated = messagesOfType(defaultShard().child, "spawn");
      expect(migrated.map((m) => m.id)).toEqual(["t1"]);

      // The project is pinned to the default shard for the session.
      const forkCount = forks.length;
      client.spawn("t3", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      expect(forks.length).toBe(forkCount);
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1", "t3"]);
      client.dispose();
    });

    it("does not restart a crashed shard until its lineage reap finishes", async () => {
      // The restarted host replays every terminal on ready; forking before the
      // reap would run a fresh copy beside a survivor it has not killed (#13166).
      let releaseReap!: () => void;
      lineage.claim.mockReturnValueOnce("/mock/user/data/pty-lineage-a.json.reaping-1");
      lineage.reap.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseReap = resolve;
        })
      );
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const forkCountBefore = forks.length;

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(lineage.claim).toHaveBeenCalledWith("/mock/user/data", shardA.serviceName);
      expect(lineage.reap).toHaveBeenCalledTimes(1);
      expect(forks.length).toBe(forkCountBefore);

      releaseReap();
      await vi.advanceTimersByTimeAsync(0);

      expect(forks.length).toBe(forkCountBefore + 1);
      const restarted = forks[forks.length - 1];
      restarted.child.emit("message", { type: "ready" });
      expect(messagesOfType(restarted.child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("waits for the final crash's lineage reap before migrating to the default shard", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      projectShard("project-a").child.emit("message", { type: "ready" });

      for (let i = 0; i < 2; i++) {
        forks[forks.length - 1].child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      let releaseReap!: () => void;
      lineage.claim.mockReturnValueOnce("/mock/user/data/pty-lineage-a.json.reaping-3");
      lineage.reap.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseReap = resolve;
        })
      );
      forks[forks.length - 1].child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(messagesOfType(defaultShard().child, "spawn")).toEqual([]);

      releaseReap();
      await vi.advanceTimersByTimeAsync(0);

      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("still emits host-crash when the default shard exhausts its restart budget", async () => {
      const client = createFabricClient();
      const hostCrash = vi.fn();
      client.on("host-crash", hostCrash);

      for (let i = 0; i < 3; i++) {
        const child = forks[forks.length - 1].child;
        child.emit("exit", 1);
        await vi.advanceTimersByTimeAsync(15_000);
      }

      expect(hostCrash).toHaveBeenCalledTimes(1);
      client.dispose();
    });
  });

  describe("pause-duration gauge ownership (#17575)", () => {
    const gaugeEvent = (held: string[], cleared?: string[]) => ({
      type: "terminal-reliability-metric",
      payload: {
        terminalId: "resource-governor",
        metricType: "pause-duration-gauge",
        timestamp: 1,
        perTerminalHeld: held.map((terminalId) => ({ terminalId, heldDurationMs: 1000 })),
        ...(cleared ? { clearedTerminalIds: cleared } : {}),
      },
    });

    // From the post-`resetModules` graph, the bus PtyClient emits on.
    const collectGauges = async () => {
      const { events } = await import("../events.js");
      const seen: Array<{ held: string[]; cleared: string[] | undefined }> = [];
      events.on("terminal:reliability-metric", (payload) => {
        if (payload.metricType !== "pause-duration-gauge") return;
        seen.push({
          held: (payload.perTerminalHeld ?? []).map((entry) => entry.terminalId),
          cleared: payload.clearedTerminalIds,
        });
      });
      return seen;
    };

    it("drops a former shard's word on a terminal that moved, keeps the new owner's", async () => {
      const seen = await collectGauges();
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardB = projectShard("project-b");
      shardB.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      client.spawn("t1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });

      shardA.child.emit("message", gaugeEvent([], ["t1"]));
      shardB.child.emit("message", gaugeEvent(["t1", "t2"]));

      expect(seen).toEqual([{ held: ["t1", "t2"], cleared: undefined }]);
      client.dispose();
    });

    it("clears every live terminal a crashed shard owned, and none of a sibling's", async () => {
      const seen = await collectGauges();
      const client = createFabricClient();
      client.spawn("t0", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("t3", { cwd: "/tmp", cols: 80, rows: 24 });
      client.spawn("t4", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      // Exited but kept on the shard: its own exit already cleared it.
      shardA.child.emit("message", { type: "exit", id: "t0", exitCode: 0, preserved: true });
      // Killed, with the exit the crash swallows still to come.
      client.kill("t4");

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(0);

      expect(seen).toEqual([{ held: [], cleared: ["t1", "t2", "t4"] }]);
      client.dispose();
    });
  });

  describe("window port routing", () => {
    it("routes a window's port to its active project's shard and disconnects the previous shard", () => {
      const client = createFabricClient();
      const refresh = vi.fn();
      client.setPortRefreshCallback(refresh);

      // No context yet: the port lands on the default shard.
      const portA = createMockPort();
      client.connectMessagePort(1, portA as never);
      expect(messagesOfType(defaultShard().child, "connect-port")).toHaveLength(1);
      client.noteRendererGone(1, 100);
      expect(messagesOfType(defaultShard().child, "renderer-gone")).toEqual([
        { type: "renderer-gone", windowId: 1, webContentsId: 100 },
      ]);

      // Activating a project on another shard triggers a targeted re-mint.
      client.setActiveProject(1, "project-a", "/projects/a");
      expect(refresh).toHaveBeenCalledWith(1);

      const shardA = projectShard("project-a");
      const portB = createMockPort();
      client.connectMessagePort(1, portB as never);
      // Old shard is told to drop its per-window connection state...
      expect(messagesOfType(defaultShard().child, "disconnect-port")).toEqual([
        { type: "disconnect-port", windowId: 1 },
      ]);
      // ...and the new port lands on the owning shard.
      const connect = shardA.child.postMessage.mock.calls.find(
        (c: unknown[]) => (c[0] as { type?: string }).type === "connect-port"
      );
      expect(connect).toBeDefined();
      expect(connect?.[1]).toEqual([portB]);

      // Focus routing follows the port.
      shardA.child.postMessage.mockClear();
      client.setFocusedTerminal(1, "t1");
      expect(messagesOfType(shardA.child, "set-focused-terminal")).toEqual([
        { type: "set-focused-terminal", windowId: 1, id: "t1" },
      ]);

      // So does word of a dead view, which only the port's shard can act on (#18367).
      client.noteRendererGone(1, 101);
      expect(messagesOfType(shardA.child, "renderer-gone")).toEqual([
        { type: "renderer-gone", windowId: 1, webContentsId: 101 },
      ]);
      expect(messagesOfType(defaultShard().child, "renderer-gone")).toHaveLength(1);
      client.dispose();
    });

    it("scopes a remote endpoint's synthetic connection to its project's shard", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.postMessage.mockClear();

      client.registerAuxConnectionContext(-5, "project-a");
      client.connectMessagePort(-5, createMockPort() as never, -5);

      expect(messagesOfType(shardA.child, "connect-port")).toEqual([
        { type: "connect-port", windowId: -5, holderWebContentsId: -5 },
      ]);
      expect(messagesOfType(shardA.child, "set-active-project")).toEqual([
        { type: "set-active-project", windowId: -5, projectId: "project-a" },
      ]);
      // The active project the window paths track is not the endpoint's to move.
      expect(client.getActiveProjectId()).toBeNull();
      client.dispose();
    });

    it("refreshes a synthetic connection through its own callback after its shard crashes", async () => {
      const client = createFabricClient();
      const windowRefresh = vi.fn();
      const endpointRefresh = vi.fn();
      client.setPortRefreshCallback(windowRefresh);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      client.registerAuxConnectionContext(-5, "project-a");
      client.setAuxConnectionRefresh(-5, endpointRefresh);
      client.connectMessagePort(-5, createMockPort() as never, -5);

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      const restarted = forks[forks.length - 1];
      restarted.child.emit("message", { type: "ready" });

      expect(endpointRefresh).toHaveBeenCalledTimes(1);
      expect(windowRefresh).not.toHaveBeenCalled();

      // Unregistered, the id falls back to the window callback like any other.
      client.setAuxConnectionRefresh(-5, null);
      client.connectMessagePort(-5, createMockPort() as never, -5);
      restarted.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      forks[forks.length - 1].child.emit("message", { type: "ready" });
      expect(endpointRefresh).toHaveBeenCalledTimes(1);
      expect(windowRefresh).toHaveBeenCalledWith(-5);
      client.dispose();
    });

    it("sends the pool-warming projectPath only to the owning shard on context resync", () => {
      const client = createFabricClient();
      client.setActiveProject(1, "project-a", "/projects/a");
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      // First ready resyncs window contexts (pre-ready sends were dropped).
      shardA.child.emit("message", { type: "ready" });
      expect(messagesOfType(shardA.child, "set-active-project")).toEqual([
        {
          type: "set-active-project",
          windowId: 1,
          projectId: "project-a",
          projectPath: "/projects/a",
        },
      ]);

      // A sibling shard restarting must NOT warm its pool to project-a's path.
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardB = projectShard("project-b");
      shardB.child.postMessage.mockClear();
      shardB.child.emit("message", { type: "ready" });
      const contextsOnB = messagesOfType(shardB.child, "set-active-project");
      expect(contextsOnB).toEqual([
        { type: "set-active-project", windowId: 1, projectId: "project-a" },
      ]);
      client.dispose();
    });
  });

  describe("idle retirement", () => {
    it("retires a project shard once its last terminal exits and no window shows the project", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);

      // Retirement disposes the shard: the host is asked to dispose and exits.
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
      shardA.child.emit("exit", 0);

      // A later spawn for the project gets a fresh shard.
      const forkCount = forks.length;
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      expect(forks.length).toBe(forkCount + 1);
      client.dispose();
    });

    it("keeps a retired host's late exit off its same-key replacement", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const retiring = projectShard("project-a");
        retiring.child.emit("message", { type: "ready" });
        retiring.child.emit("message", { type: "exit", id: "t1", exitCode: 0 });
        await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);

        client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const replacement = forks[forks.length - 1];
        expect(replacement.serviceName).toBe(retiring.serviceName);
        replacement.child.emit("message", { type: "ready" });
        replacement.child.emit("message", { type: "terminal-pid", id: "t2", pid: 33333 });

        // The force-kill backstop lands after the replacement is live. Same
        // ledger path, same owner key — the cleanup must leave both alone.
        retiring.child.emit("exit", 137);
        await vi.advanceTimersByTimeAsync(0);

        expect(lineage.claim).not.toHaveBeenCalled();
        expect(killSpy.mock.calls.map((c) => c[0])).not.toContain(-33333);
        client.dispose();
      } finally {
        killSpy.mockRestore();
      }
    });

    it("does not retire a shard while a window still shows its project", async () => {
      const client = createFabricClient();
      client.setActiveProject(1, "project-a", "/projects/a");
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS * 3);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);
      client.dispose();
    });

    const READ_TYPES = [
      "get-serialized-state",
      "get-terminal-info",
      "get-terminal",
      "replay-history",
    ];

    const readPreserved = (client: InstanceType<typeof PtyClientClass>, id: string) => {
      void client.getSerializedStateAsync(id);
      void client.getTerminalInfo(id);
      void client.getTerminalAsync(id);
      void client.replayHistoryAsync(id);
    };

    it("keeps a preserved exit routed to its shard until the pane is killed (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);

      readPreserved(client, "t1");
      for (const type of READ_TYPES) {
        expect(messagesOfType(shardA.child, type).map((m) => m.id)).toEqual(["t1"]);
        expect(messagesOfType(defaultShard().child, type)).toHaveLength(0);
      }

      client.kill("t1");
      expect(messagesOfType(shardA.child, "kill").map((m) => m.id)).toEqual(["t1"]);
      expect(messagesOfType(defaultShard().child, "kill")).toHaveLength(0);

      // The kill removed the preserved entry, so nothing routes to it any more.
      readPreserved(client, "t1");
      for (const type of READ_TYPES) {
        expect(messagesOfType(shardA.child, type)).toHaveLength(1);
        expect(messagesOfType(defaultShard().child, type).map((m) => m.id)).toEqual(["t1"]);
      }
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
      client.dispose();
    });

    it("calls a terminal gone only once it ended with nothing of it kept (#18577)", () => {
      const client = createFabricClient();
      const launch = (id: string) =>
        client.spawn(id, { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      for (const id of ["gone-trashed", "gone-kept", "gone-ended", "gone-killed"]) launch(id);
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const exit = (id: string, extra = {}) =>
        shardA.child.emit("message", { type: "exit", id, exitCode: 0, ...extra });

      client.trash("gone-trashed");
      exit("gone-kept", { preserved: true });
      exit("gone-ended");
      client.kill("gone-killed");
      exit("gone-killed");
      launch("gone-failed");
      shardA.child.emit("message", {
        type: "spawn-result",
        id: "gone-failed",
        result: { success: false, id: "gone-failed", error: { code: "ENOENT", message: "no" } },
      });

      expect(client.isTerminalGone("gone-trashed")).toBe(false);
      expect(client.isTerminalGone("gone-kept")).toBe(false);
      expect(client.isTerminalGone("gone-ended")).toBe(true);
      expect(client.isTerminalGone("gone-killed")).toBe(true);
      expect(client.isTerminalGone("gone-failed")).toBe(true);
      expect(client.isTerminalGone("never-launched")).toBe(false);

      client.kill("gone-kept");
      expect(client.isTerminalGone("gone-kept")).toBe(true);
      launch("gone-ended");
      expect(client.isTerminalGone("gone-ended")).toBe(false);
      client.dispose();
    });

    it("releases a preserved exit's shard once its host reports the entry removed (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      // Only the shard holding the entry can say it is gone.
      defaultShard().child.emit("message", { type: "terminal-removed", id: "t1" });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);

      shardA.child.emit("message", { type: "terminal-removed", id: "t1" });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
      client.dispose();
    });

    it("keeps a preserved exit's owner when another shard reports an exit for the id (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });

      defaultShard().child.emit("message", { type: "exit", id: "t1", exitCode: 1 });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);

      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);
      readPreserved(client, "t1");
      expect(messagesOfType(shardA.child, "get-serialized-state").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("keeps a same-id respawn's routing when the replaced preserved entry's removal lands (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });

      // The host replaces the preserved entry with the respawn, removing it first.
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      shardA.child.emit("message", { type: "terminal-removed", id: "t1" });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);

      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);
      client.write("t1", "ls\r");
      expect(messagesOfType(shardA.child, "write").map((m) => m.id)).toEqual(["t1"]);
      client.dispose();
    });

    it("retires the old shard when a preserved id respawns on another project's shard (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      client.spawn("t2", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardB = projectShard("project-b");
      shardB.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });

      client.spawn("t1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);

      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
      expect(messagesOfType(shardB.child, "dispose")).toHaveLength(0);
      client.dispose();
    });

    it("keeps the shard until its host reports the entry removed when a kill races a preserved exit (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      // The pane's kill leaves main while the natural exit is already in flight.
      client.kill("t1");
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(0);

      // The host's kill then finds the exited entry and removes it.
      shardA.child.emit("message", { type: "terminal-removed", id: "t1" });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
      client.dispose();
    });

    it("retires a restarted shard whose only owners were preserved entries lost in the crash (#16811)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0, preserved: true });
      const forkCountBefore = forks.length;

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(forks.length).toBe(forkCountBefore + 1);
      const restarted = forks[forks.length - 1];
      restarted.child.emit("message", { type: "ready" });

      expect(messagesOfType(restarted.child, "spawn")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(restarted.child, "dispose")).toHaveLength(1);
      client.dispose();
    });
  });

  describe("aggregated host signals", () => {
    it("ORs host-throttled across shards and only forwards aggregate edges", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const events: boolean[] = [];
      client.on("host-throttled", (payload: { isThrottled: boolean }) => {
        events.push(payload.isThrottled);
      });

      shardA.child.emit("message", { type: "host-throttled", isThrottled: true, timestamp: 1 });
      defaultShard().child.emit("message", {
        type: "host-throttled",
        isThrottled: true,
        timestamp: 2,
      });
      // Shard A releasing must not clear the aggregate while main still holds.
      shardA.child.emit("message", { type: "host-throttled", isThrottled: false, timestamp: 3 });
      defaultShard().child.emit("message", {
        type: "host-throttled",
        isThrottled: false,
        timestamp: 4,
      });

      expect(events).toEqual([true, false]);
      client.dispose();
    });

    it("ORs host-memory-warning across shards", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const events: boolean[] = [];
      client.on("host-memory-warning", (payload: { isWarning: boolean }) => {
        events.push(payload.isWarning);
      });

      shardA.child.emit("message", {
        type: "host-memory-warning",
        isWarning: true,
        utilizationPercent: 80,
        timestamp: 1,
      });
      defaultShard().child.emit("message", {
        type: "host-memory-warning",
        isWarning: false,
        utilizationPercent: 10,
        timestamp: 2,
      });
      shardA.child.emit("message", {
        type: "host-memory-warning",
        isWarning: false,
        utilizationPercent: 20,
        timestamp: 3,
      });

      expect(events).toEqual([true, false]);
      client.dispose();
    });

    it("reads the memory pause per shard, so a sibling's hold can't hide a forced resume", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      type Snapshot = { active: boolean; paused: boolean; stalled: boolean };
      const snapshots: Snapshot[] = [];
      client.on("host-memory-pause-changed", (snapshot: Snapshot) => {
        snapshots.push(snapshot);
      });

      shardA.child.emit("message", {
        type: "host-memory-warning",
        isWarning: true,
        utilizationPercent: 96,
        timestamp: 1,
      });
      shardA.child.emit("message", { type: "host-throttled", isThrottled: true, timestamp: 2 });
      defaultShard().child.emit("message", {
        type: "host-throttled",
        isThrottled: true,
        timestamp: 3,
      });
      // Shard A hits its pause bound still warning. Main still holds, so the
      // aggregate never flips and this transition never leaves the aggregator.
      shardA.child.emit("message", {
        type: "host-throttled",
        isThrottled: false,
        forced: true,
        timestamp: 4,
      });
      defaultShard().child.emit("message", {
        type: "host-throttled",
        isThrottled: false,
        forced: false,
        timestamp: 5,
      });

      expect(client.getHostMemoryPause()).toEqual({ active: true, paused: false, stalled: false });
      expect(snapshots).toEqual([
        { active: true, paused: true, stalled: false },
        { active: true, paused: false, stalled: false },
      ]);
      client.dispose();
    });

    it("publishes the release when a paused shard's host exits", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      type Snapshot = { active: boolean; paused: boolean; stalled: boolean };
      const snapshots: Snapshot[] = [];
      client.on("host-memory-pause-changed", (snapshot: Snapshot) => {
        snapshots.push(snapshot);
      });

      shardA.child.emit("message", { type: "host-throttled", isThrottled: true, timestamp: 1 });
      expect(client.getHostMemoryPause().active).toBe(true);

      shardA.child.emit("exit", 1);

      expect(snapshots.at(-1)).toEqual({ active: false, paused: false, stalled: false });
      expect(client.getHostMemoryPause()).toEqual({ active: false, paused: false, stalled: false });
      client.dispose();
    });

    it("keeps a replacement shard's memory pause when the retired shard's exit lands late", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const retired = projectShard("project-a");
      retired.child.emit("message", { type: "ready" });

      retired.child.emit("message", { type: "exit", id: "t1", exitCode: 0 });
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS + 1);
      expect(messagesOfType(retired.child, "dispose")).toHaveLength(1);

      // Same project, same shard key, new process — up before the old one's
      // exit has arrived.
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const replacement = forks.at(-1)!;
      expect(replacement).not.toBe(retired);
      replacement.child.emit("message", { type: "ready" });
      replacement.child.emit("message", {
        type: "host-throttled",
        isThrottled: true,
        timestamp: 1,
      });
      expect(client.getHostMemoryPause().active).toBe(true);

      retired.child.emit("exit", 0);

      expect(client.getHostMemoryPause()).toEqual({ active: true, paused: true, stalled: false });
      client.dispose();
    });
  });

  describe("semantic search scope (#17516)", () => {
    const twoProjects = () => {
      const client = createFabricClient();
      client.spawn("a1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("a2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("a3", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("b1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardA = projectShard("project-a");
      const shardB = projectShard("project-b");
      shardA.child.emit("message", { type: "ready" });
      shardB.child.emit("message", { type: "ready" });
      return { client, shardA, shardB };
    };

    it("asks only the owning shard, for only the requested terminals", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.searchSemanticBuffersAsync("done", false, ["a1", "a2"]);

      const requests = messagesOfType(shardA.child, "search-semantic-buffers");
      expect(requests).toEqual([
        expect.objectContaining({ query: "done", isRegex: false, terminalIds: ["a1", "a2"] }),
      ]);
      expect(messagesOfType(shardB.child, "search-semantic-buffers")).toHaveLength(0);
      expect(messagesOfType(defaultShard().child, "search-semantic-buffers")).toHaveLength(0);

      const matches = [
        { terminalId: "a1", line: "build done", matchStart: 6, matchEnd: 10 },
        { terminalId: "a2", line: "tests done", matchStart: 6, matchEnd: 10 },
      ];
      shardA.child.emit("message", {
        type: "semantic-search-result",
        requestId: requests[0].requestId,
        matches,
      });
      await expect(promise).resolves.toEqual({ matches, complete: true });
      client.dispose();
    });

    it("splits a scope that spans projects into one request per owning shard", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.searchSemanticBuffersAsync("done", false, ["b1", "a1", "a3"]);

      const requestsA = messagesOfType(shardA.child, "search-semantic-buffers");
      const requestsB = messagesOfType(shardB.child, "search-semantic-buffers");
      expect(requestsA).toEqual([expect.objectContaining({ terminalIds: ["a1", "a3"] })]);
      expect(requestsB).toEqual([expect.objectContaining({ terminalIds: ["b1"] })]);
      const [requestA] = requestsA;
      const [requestB] = requestsB;
      expect(messagesOfType(defaultShard().child, "search-semantic-buffers")).toHaveLength(0);

      const fromA = { terminalId: "a3", line: "a done", matchStart: 2, matchEnd: 6 };
      const fromB = { terminalId: "b1", line: "b done", matchStart: 2, matchEnd: 6 };
      shardA.child.emit("message", {
        type: "semantic-search-result",
        requestId: requestA.requestId,
        matches: [fromA],
      });
      shardB.child.emit("message", {
        type: "semantic-search-result",
        requestId: requestB.requestId,
        matches: [fromB],
      });
      const { matches: merged, complete } = await promise;
      expect(merged).toHaveLength(2);
      expect(merged).toEqual(expect.arrayContaining([fromA, fromB]));
      expect(complete).toBe(true);
      client.dispose();
    });

    it("sends nothing for an empty scope", async () => {
      const { client, shardA, shardB } = twoProjects();

      await expect(client.searchSemanticBuffersAsync("done", false, [])).resolves.toEqual({
        matches: [],
        complete: true,
      });

      for (const child of [shardA.child, shardB.child, defaultShard().child]) {
        expect(messagesOfType(child, "search-semantic-buffers")).toHaveLength(0);
      }
      client.dispose();
    });

    it("skips a shard that is not ready, as the unscoped fan-out does, and says so", async () => {
      const client = createFabricClient();
      client.spawn("a1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      client.spawn("b1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      projectShard("project-a").child.emit("message", { type: "ready" });

      const promise = client.searchSemanticBuffersAsync("done", false, ["a1", "b1"]);

      const requests = messagesOfType(projectShard("project-a").child, "search-semantic-buffers");
      expect(requests).toEqual([expect.objectContaining({ terminalIds: ["a1"] })]);
      expect(messagesOfType(projectShard("project-b").child, "search-semantic-buffers")).toEqual(
        []
      );
      projectShard("project-a").child.emit("message", {
        type: "semantic-search-result",
        requestId: requests[0].requestId,
        matches: [],
      });
      // b1's output went unsearched, so no match there is not evidence of none.
      await expect(promise).resolves.toEqual({ matches: [], complete: false });
      client.dispose();
    });

    it("still scans every ready shard when no scope is given", () => {
      const { client, shardA, shardB } = twoProjects();

      void client.searchSemanticBuffersAsync("done", false);

      for (const child of [shardA.child, shardB.child, defaultShard().child]) {
        const [request] = messagesOfType(child, "search-semantic-buffers");
        expect(request).toBeDefined();
        expect(request).not.toHaveProperty("terminalIds");
      }
      client.dispose();
    });
  });

  describe("status field lookup (#17809)", () => {
    const REQUEST = "get-terminal-status-fields";
    // Under the client's pending-spawn cap, with room for project-b's terminal.
    const LARGE = 240;
    const answer = (
      child: MockUtilityProcess,
      request: Record<string, unknown>,
      terminals: Array<Record<string, unknown>>
    ) => {
      child.emit("message", {
        type: "terminal-status-fields",
        requestId: request.requestId,
        terminals,
      });
    };
    const settled = <T>(promise: Promise<T>) => {
      const state: { done: boolean; error?: unknown } = { done: false };
      promise.then(
        () => {
          state.done = true;
        },
        (error: unknown) => {
          state.done = true;
          state.error = error ?? new Error("rejected");
        }
      );
      return state;
    };

    const twoProjects = (opts: { readyB?: boolean } = {}) => {
      const client = createFabricClient();
      for (let i = 0; i < LARGE; i++) {
        client.spawn(`a${i}`, { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      }
      client.spawn("b1", { cwd: "/b", cols: 80, rows: 24, projectId: "project-b" });
      const shardA = projectShard("project-a");
      const shardB = projectShard("project-b");
      shardA.child.emit("message", { type: "ready" });
      if (opts.readyB !== false) shardB.child.emit("message", { type: "ready" });
      return { client, shardA, shardB };
    };

    it("reads a large selection on one shard with a single request", async () => {
      const { client, shardA, shardB } = twoProjects();
      const ids = Array.from({ length: LARGE }, (_, i) => `a${i}`);

      const promise = client.getTerminalStatusFieldsAsync(ids);

      const requests = messagesOfType(shardA.child, REQUEST);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ ids });
      expect(requests[0]).not.toHaveProperty("submissionToken");
      expect(messagesOfType(shardB.child, REQUEST)).toHaveLength(0);
      expect(messagesOfType(defaultShard().child, REQUEST)).toHaveLength(0);
      expect(messagesOfType(shardA.child, "get-terminal")).toHaveLength(0);

      answer(
        shardA.child,
        requests[0],
        ids.map((id) => ({ id, projectId: "project-a", lastOutputChangeAt: 9 }))
      );
      const fields = await promise;
      expect(fields.size).toBe(LARGE);
      expect(fields.get(`a${LARGE - 1}`)).toEqual({
        id: `a${LARGE - 1}`,
        projectId: "project-a",
        lastOutputChangeAt: 9,
      });
      client.dispose();
    });

    it("splits a mixed selection into one request per owning shard, unknown ids to the default", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.getTerminalStatusFieldsAsync(["b1", "a1", "t-unknown", "a2"], "tok-1");

      const [requestA, ...extraA] = messagesOfType(shardA.child, REQUEST);
      const [requestB, ...extraB] = messagesOfType(shardB.child, REQUEST);
      const [requestDefault, ...extraDefault] = messagesOfType(defaultShard().child, REQUEST);
      expect([extraA, extraB, extraDefault]).toEqual([[], [], []]);
      expect(requestA).toMatchObject({ ids: ["a1", "a2"], submissionToken: "tok-1" });
      expect(requestB).toMatchObject({ ids: ["b1"], submissionToken: "tok-1" });
      expect(requestDefault).toMatchObject({ ids: ["t-unknown"], submissionToken: "tok-1" });

      // No shard is also asked for full records.
      for (const child of [shardA.child, shardB.child, defaultShard().child]) {
        expect(messagesOfType(child, "get-terminal")).toHaveLength(0);
      }

      const recordA = { token: "tok-1", phase: "pty_written", at: 7 };
      const recordB = { token: "tok-1", phase: "accepted", at: 11 };
      answer(shardA.child, requestA, [
        { id: "a1", projectId: "project-a", submission: recordA },
        // The shard's answer for an id with no record for the token.
        { id: "a2", projectId: "project-a" },
      ]);
      answer(shardB.child, requestB, [{ id: "b1", projectId: "project-b", submission: recordB }]);
      // The default shard holds no such terminal and leaves it out.
      answer(defaultShard().child, requestDefault, []);

      const fields = await promise;
      expect([...fields.keys()].sort()).toEqual(["a1", "a2", "b1"]);
      expect(fields.get("a1")?.submission).toEqual(recordA);
      expect(fields.get("a2")?.submission).toBeUndefined();
      expect(fields.get("b1")?.submission).toEqual(recordB);
      client.dispose();
    });

    it("asks once per id however often it is repeated", async () => {
      const { client, shardA } = twoProjects();

      void client.getTerminalStatusFieldsAsync(["a1", "a1", "a2", "a1"]);

      const requests = messagesOfType(shardA.child, REQUEST);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ ids: ["a1", "a2"] });
      client.dispose();
    });

    it("keeps the answering shard's fields when another shard goes away mid-request", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);

      const [requestA] = messagesOfType(shardA.child, REQUEST);
      expect(messagesOfType(shardB.child, REQUEST)).toHaveLength(1);
      answer(shardA.child, requestA, [{ id: "a1", projectId: "project-a" }]);
      shardB.child.emit("exit", 1);

      // b1 went unread, so it is missing rather than present and empty.
      const fields = await promise;
      expect([...fields.keys()]).toEqual(["a1"]);
      client.dispose();
    });

    it("keeps a sibling's fields when a ready shard never answers", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);
      const state = settled(promise);

      const [requestA] = messagesOfType(shardA.child, REQUEST);
      answer(shardA.child, requestA, [{ id: "a1", projectId: "project-a" }]);
      expect(messagesOfType(shardB.child, REQUEST)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(state.done).toBe(false);

      // The shard broker's own deadline; the silent shard costs only its ids.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(state).toEqual({ done: true });
      expect([...(await promise).keys()]).toEqual(["a1"]);
      client.dispose();
    });

    it("skips a shard still booting without waiting out the deadline", async () => {
      const { client, shardA, shardB } = twoProjects({ readyB: false });

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);
      const state = settled(promise);

      expect(messagesOfType(shardB.child, REQUEST)).toHaveLength(0);
      const [requestA] = messagesOfType(shardA.child, REQUEST);
      answer(shardA.child, requestA, [{ id: "a1", projectId: "project-a" }]);
      await vi.advanceTimersByTimeAsync(0);

      expect(state.done).toBe(true);
      expect([...(await promise).keys()]).toEqual(["a1"]);
      client.dispose();
    });

    it("skips a shard that is already down without waiting out the deadline", async () => {
      const { client, shardA, shardB } = twoProjects();
      shardB.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(0);
      const postsToB = messagesOfType(shardB.child, REQUEST).length;

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);
      const state = settled(promise);

      const [requestA] = messagesOfType(shardA.child, REQUEST);
      answer(shardA.child, requestA, [{ id: "a1", projectId: "project-a" }]);
      await vi.advanceTimersByTimeAsync(0);

      expect(state.done).toBe(true);
      expect(messagesOfType(shardB.child, REQUEST)).toHaveLength(postsToB);
      expect([...(await promise).keys()]).toEqual(["a1"]);
      client.dispose();
    });

    it("never lets one shard answer for a terminal another shard was asked about", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);

      const [requestA] = messagesOfType(shardA.child, REQUEST);
      const [requestB] = messagesOfType(shardB.child, REQUEST);
      answer(shardB.child, requestB, [
        { id: "b1", projectId: "project-b", lastOutputChangeAt: 100 },
      ]);
      // A plausible row for b1 from the wrong shard, arriving last.
      answer(shardA.child, requestA, [
        { id: "a1", projectId: "project-a" },
        { id: "b1", projectId: "project-b", lastOutputChangeAt: 999 },
      ]);

      const fields = await promise;
      expect(fields.get("b1")?.lastOutputChangeAt).toBe(100);
      expect([...fields.keys()].sort()).toEqual(["a1", "b1"]);
      client.dispose();
    });

    it("leaves a terminal unread when only the wrong shard reports it", async () => {
      const { client, shardA, shardB } = twoProjects();

      const promise = client.getTerminalStatusFieldsAsync(["a1", "b1"]);

      const [requestA] = messagesOfType(shardA.child, REQUEST);
      const [requestB] = messagesOfType(shardB.child, REQUEST);
      answer(shardA.child, requestA, [
        { id: "a1", projectId: "project-a" },
        { id: "b1", projectId: "project-b", lastOutputChangeAt: 999 },
      ]);
      answer(shardB.child, requestB, []);

      expect([...(await promise).keys()]).toEqual(["a1"]);
      client.dispose();
    });

    it("asks nothing of a retired shard whose host has yet to exit", async () => {
      const { client } = twoProjects();
      client.dispose();
      const before = messagesOfType(defaultShard().child, REQUEST).length;

      const promise = client.getTerminalStatusFieldsAsync(["t-unknown"]);
      const state = settled(promise);
      await vi.advanceTimersByTimeAsync(0);

      expect(state).toEqual({ done: true });
      expect(messagesOfType(defaultShard().child, REQUEST)).toHaveLength(before);
      await expect(promise).resolves.toEqual(new Map());
    });

    it("sends nothing for an empty selection", async () => {
      const { client, shardA, shardB } = twoProjects();

      await expect(client.getTerminalStatusFieldsAsync([])).resolves.toEqual(new Map());

      for (const child of [shardA.child, shardB.child, defaultShard().child]) {
        expect(messagesOfType(child, REQUEST)).toHaveLength(0);
      }
      client.dispose();
    });
  });

  describe("cross-shard aggregation", () => {
    it("merges memory rollups across shards", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getMemoryRollup();
      const defaultReq = messagesOfType(defaultShard().child, "get-memory-rollup")[0];
      const shardAReq = messagesOfType(shardA.child, "get-memory-rollup")[0];
      expect(defaultReq).toBeDefined();
      expect(shardAReq).toBeDefined();

      defaultShard().child.emit("message", {
        type: "memory-rollup",
        requestId: defaultReq.requestId,
        rollup: {
          byProject: [
            { projectId: null, terminalCount: 1, processCount: 2, memoryKb: 100, topProcesses: [] },
          ],
          totalMemoryKb: 100,
          totalProcessCount: 2,
          terminalCount: 1,
          available: true,
          sampledAt: 10,
        },
      });
      shardA.child.emit("message", {
        type: "memory-rollup",
        requestId: shardAReq.requestId,
        rollup: {
          byProject: [
            {
              projectId: "project-a",
              terminalCount: 2,
              processCount: 5,
              memoryKb: 900,
              topProcesses: [],
            },
          ],
          totalMemoryKb: 900,
          totalProcessCount: 5,
          terminalCount: 2,
          available: true,
          sampledAt: 20,
        },
      });

      const merged = await promise;
      expect(merged.totalMemoryKb).toBe(1000);
      expect(merged.totalProcessCount).toBe(7);
      expect(merged.terminalCount).toBe(3);
      expect(merged.available).toBe(true);
      expect(merged.sampledAt).toBe(20);
      expect(merged.byProject).toHaveLength(2);
      client.dispose();
    });

    it("merges flow-control snapshots with a worst-shard governor view and per-shard breakdown", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getFlowControlSnapshotAsync();
      const mkSnapshot = (over: Record<string, unknown>) => ({
        timestamp: 1,
        terminals: [],
        queueDepth: [],
        totalPendingBytes: 0,
        stats: { pauseCount: 0, resumeCount: 0, suspendCount: 0, forceResumeCount: 0 },
        resourceGovernor: {
          isThrottling: false,
          isWarning: false,
          activeProfile: "balanced",
          smoothedUtilizationPercent: null,
          throttleDurationMs: 0,
        },
        eventLoop: null,
        ...over,
      });
      const defaultReq = messagesOfType(defaultShard().child, "get-flow-control-snapshot")[0];
      const shardAReq = messagesOfType(shardA.child, "get-flow-control-snapshot")[0];
      defaultShard().child.emit("message", {
        type: "flow-control-snapshot",
        requestId: defaultReq.requestId,
        snapshot: mkSnapshot({
          totalPendingBytes: 10,
          eventLoop: { p99Ms: 5, maxMs: 9, utilization: 0.2 },
        }),
      });
      shardA.child.emit("message", {
        type: "flow-control-snapshot",
        requestId: shardAReq.requestId,
        snapshot: mkSnapshot({
          totalPendingBytes: 90,
          resourceGovernor: {
            isThrottling: true,
            isWarning: true,
            activeProfile: "balanced",
            smoothedUtilizationPercent: 88,
            throttleDurationMs: 1200,
          },
          eventLoop: { p99Ms: 42, maxMs: 60, utilization: 0.9 },
        }),
      });

      const merged = await promise;
      expect(merged.totalPendingBytes).toBe(100);
      expect(merged.resourceGovernor.isThrottling).toBe(true);
      expect(merged.resourceGovernor.smoothedUtilizationPercent).toBe(88);
      expect(merged.eventLoop?.p99Ms).toBe(42);
      expect(merged.shards).toHaveLength(2);
      expect(merged.shards?.map((s) => s.shardKey).sort()).toEqual(["main", "project-a"]);
      client.dispose();
    });

    it("concatenates get-all-terminals across shards", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getAllTerminalsAsync();
      const defaultReq = messagesOfType(defaultShard().child, "get-all-terminals")[0];
      const shardAReq = messagesOfType(shardA.child, "get-all-terminals")[0];
      defaultShard().child.emit("message", {
        type: "all-terminals",
        requestId: defaultReq.requestId,
        terminals: [{ id: "t0", cwd: "/", spawnedAt: 1 }],
      });
      shardA.child.emit("message", {
        type: "all-terminals",
        requestId: shardAReq.requestId,
        terminals: [{ id: "t1", cwd: "/a", spawnedAt: 2 }],
      });

      const all = await promise;
      expect(all.map((t) => t.id).sort()).toEqual(["t0", "t1"]);
      client.dispose();
    });

    it("reports a terminal read that skipped a booting shard as degraded", async () => {
      // The booting shard's terminals are missing from the answer; a caller
      // that reads "complete" as "nothing else is running" must not get it.
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      // Deliberately never ready.

      const promise = client.getAllTerminalsWithCompletenessAsync();
      const defaultReq = messagesOfType(defaultShard().child, "get-all-terminals")[0];
      defaultShard().child.emit("message", {
        type: "all-terminals",
        requestId: defaultReq.requestId,
        terminals: [{ id: "t0", cwd: "/", spawnedAt: 1 }],
      });

      expect(messagesOfType(shardA.child, "get-all-terminals")).toHaveLength(0);
      const snapshot = await promise;
      expect(snapshot.terminals.map((t) => t.id)).toEqual(["t0"]);
      expect(snapshot).toMatchObject({ degraded: true, shardsTotal: 2, shardsFailed: 1 });
      client.dispose();
    });

    it("asks no host that hasn't announced ready when the read must vouch for itself", async () => {
      // Flag off: the lone host is the fallback target even before it is ready,
      // and an answer from it may predate its terminals' replay.
      const client = new PtyClientClass({ fabric: false });

      const snapshot = await client.getAllTerminalsWithCompletenessAsync({ readyOnly: true });

      expect(messagesOfType(defaultShard().child, "get-all-terminals")).toHaveLength(0);
      expect(snapshot).toEqual({ terminals: [], degraded: true, shardsTotal: 1, shardsFailed: 1 });

      // Without the option the same host is still asked, as every other caller expects.
      const legacy = client.getAllTerminalsWithCompletenessAsync();
      const req = messagesOfType(defaultShard().child, "get-all-terminals")[0];
      defaultShard().child.emit("message", {
        type: "all-terminals",
        requestId: req.requestId,
        terminals: [],
      });
      await expect(legacy).resolves.toMatchObject({ degraded: false, shardsFailed: 0 });
      client.dispose();
    });

    it("counts a host that replies without a terminal list as failed, not empty", async () => {
      const client = createFabricClient();

      const promise = client.getAllTerminalsWithCompletenessAsync({ readyOnly: true });
      const req = messagesOfType(defaultShard().child, "get-all-terminals")[0];
      defaultShard().child.emit("message", { type: "all-terminals", requestId: req.requestId });

      await expect(promise).resolves.toEqual({
        terminals: [],
        degraded: true,
        shardsTotal: 1,
        shardsFailed: 1,
      });
      client.dispose();
    });

    it("keeps a ready host's terminals and counts a booting one as failed in a ready-only read", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      // Deliberately never ready.

      const promise = client.getAllTerminalsWithCompletenessAsync({ readyOnly: true });
      const defaultReq = messagesOfType(defaultShard().child, "get-all-terminals")[0];
      defaultShard().child.emit("message", {
        type: "all-terminals",
        requestId: defaultReq.requestId,
        terminals: [{ id: "t0", cwd: "/", spawnedAt: 1 }],
      });

      expect(messagesOfType(shardA.child, "get-all-terminals")).toHaveLength(0);
      const snapshot = await promise;
      expect(snapshot.terminals.map((t) => t.id)).toEqual(["t0"]);
      expect(snapshot).toMatchObject({ degraded: true, shardsTotal: 2, shardsFailed: 1 });
      client.dispose();
    });

    describe("semantic buffer search (#17517)", () => {
      const match = (terminalId: string) => ({
        terminalId,
        line: "token here",
        matchStart: 0,
        matchEnd: 5,
      });

      it("reports a search every shard answered as complete", async () => {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });

        const promise = client.searchSemanticBuffersAsync("token", false);
        const defaultReq = messagesOfType(defaultShard().child, "search-semantic-buffers")[0];
        const shardAReq = messagesOfType(shardA.child, "search-semantic-buffers")[0];
        defaultShard().child.emit("message", {
          type: "semantic-search-result",
          requestId: defaultReq.requestId,
          matches: [match("t0")],
        });
        shardA.child.emit("message", {
          type: "semantic-search-result",
          requestId: shardAReq.requestId,
          matches: [match("t1")],
        });

        const result = await promise;
        expect(result.complete).toBe(true);
        expect(result.matches.map((m) => m.terminalId).sort()).toEqual(["t0", "t1"]);
        client.dispose();
      });

      it("does not let a host that hasn't announced ready vouch for a complete search", async () => {
        // Flag off: the lone host is the fallback target even before it is ready,
        // and an answer from it may predate its terminals' replay.
        const client = new PtyClientClass({ fabric: false });

        const promise = client.searchSemanticBuffersAsync("token", false);
        const req = messagesOfType(defaultShard().child, "search-semantic-buffers")[0];
        defaultShard().child.emit("message", {
          type: "semantic-search-result",
          requestId: req.requestId,
          matches: [],
        });

        await expect(promise).resolves.toEqual({ matches: [], complete: false });
        client.dispose();
      });

      it("keeps the answering shard's matches but reports a shard that went away as incomplete", async () => {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const shardA = projectShard("project-a");
        shardA.child.emit("message", { type: "ready" });

        const promise = client.searchSemanticBuffersAsync("token", false);
        const defaultReq = messagesOfType(defaultShard().child, "search-semantic-buffers")[0];
        expect(messagesOfType(shardA.child, "search-semantic-buffers")).toHaveLength(1);
        defaultShard().child.emit("message", {
          type: "semantic-search-result",
          requestId: defaultReq.requestId,
          matches: [match("t0")],
        });
        shardA.child.emit("exit", 1);

        await expect(promise).resolves.toEqual({ matches: [match("t0")], complete: false });
        client.dispose();
      });

      it("counts a shard that was never asked because it is still booting as unsearched", async () => {
        const client = createFabricClient();
        client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
        const shardA = projectShard("project-a");
        // Deliberately never ready.

        const promise = client.searchSemanticBuffersAsync("token", false);
        const defaultReq = messagesOfType(defaultShard().child, "search-semantic-buffers")[0];
        defaultShard().child.emit("message", {
          type: "semantic-search-result",
          requestId: defaultReq.requestId,
          matches: [],
        });

        expect(messagesOfType(shardA.child, "search-semantic-buffers")).toHaveLength(0);
        await expect(promise).resolves.toEqual({ matches: [], complete: false });
        client.dispose();
      });
    });

    // #13501: a fleet read must not take an unanswered inventory for an empty one.
    it("lets a strict caller tell an unanswered project inventory from an empty one", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const tolerant = client.getTerminalsForProjectAsync("project-a");
      const strict = client.getTerminalsForProjectAsync("project-a", { strict: true });
      shardA.child.emit("exit", 1);

      await expect(tolerant).resolves.toEqual([]);
      await expect(strict).rejects.toBeInstanceOf(Error);
      client.dispose();
    });
  });

  describe("fallback-eligible projects (#12557)", () => {
    it("does not replay an empty set to a fresh shard", () => {
      // Nothing is eligible, and a shard boots with an empty set already.
      const client = createFabricClient();
      client.setFallbackEligibleProjects([]);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      shardA.child.emit("message", { type: "ready" });

      expect(messagesOfType(shardA.child, "set-fallback-eligible-projects")).toHaveLength(0);
      client.dispose();
    });

    it("replays the drive lease table to a fresh shard", () => {
      const client = createFabricClient();
      const leases = [{ projectId: "project-a", leaseId: 2, holderConnection: -5 }];
      client.setDriveLeases(leases);
      expect(messagesOfType(defaultShard().child, "set-drive-leases")).toEqual([
        { type: "set-drive-leases", leases },
      ]);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      shardA.child.emit("message", { type: "ready" });

      expect(messagesOfType(shardA.child, "set-drive-leases")).toEqual([
        { type: "set-drive-leases", leases },
      ]);
      client.dispose();
    });

    it("sends the cached-view set to every shard and replays the latest to a fresh one (#18365)", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      client.setCachedViewProjects(["project-a"]);
      client.setCachedViewProjects(["project-b"]);
      for (const child of [defaultShard().child, shardA.child]) {
        expect(messagesOfType(child, "set-cached-view-projects")).toEqual([
          { type: "set-cached-view-projects", projectIds: ["project-a"] },
          { type: "set-cached-view-projects", projectIds: ["project-b"] },
        ]);
      }

      client.spawn("t2", { cwd: "/c", cols: 80, rows: 24, projectId: "project-c" });
      const shardC = projectShard("project-c");
      shardC.child.postMessage.mockClear();
      shardC.child.emit("message", { type: "ready" });
      expect(messagesOfType(shardC.child, "set-cached-view-projects")).toEqual([
        { type: "set-cached-view-projects", projectIds: ["project-b"] },
      ]);

      // A shard boots empty, so an empty latest set is not replayed.
      client.setCachedViewProjects([]);
      client.spawn("t3", { cwd: "/d", cols: 80, rows: 24, projectId: "project-d" });
      const shardD = projectShard("project-d");
      shardD.child.postMessage.mockClear();
      shardD.child.emit("message", { type: "ready" });
      expect(messagesOfType(shardD.child, "set-cached-view-projects")).toHaveLength(0);
      client.dispose();
    });

    it("replays the LATEST set, not every update", () => {
      const client = createFabricClient();
      client.setFallbackEligibleProjects(["project-a"]);
      client.setFallbackEligibleProjects(["project-b"]);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.postMessage.mockClear();

      shardA.child.emit("message", { type: "ready" });

      expect(messagesOfType(shardA.child, "set-fallback-eligible-projects")).toEqual([
        { type: "set-fallback-eligible-projects", projectIds: ["project-b"] },
      ]);
      client.dispose();
    });
  });

  describe("fan-out control messages", () => {
    it("sends pause-all/resume-all and trim-state to every shard", () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      // trim-state is an RPC now, so it fans out over ready shards (as
      // get-memory-rollup and get-all-terminals do) — a shard that cannot
      // reply yet would only contribute a timeout.
      shardA.child.emit("message", { type: "ready" });

      client.pauseAll();
      client.resumeAll();
      client.setFallbackEligibleProjects(["project-a"]);
      void client.trimState(1000, "idle-only").catch(() => {});

      for (const child of [defaultShard().child, shardA.child]) {
        expect(messagesOfType(child, "pause-all")).toHaveLength(1);
        expect(messagesOfType(child, "resume-all")).toHaveLength(1);
        // A project's terminals can live on any shard, so a shard that does not
        // host the port-less view's project must still learn the set — else it
        // suppresses the fallback for a terminal it does own (#12557).
        expect(messagesOfType(child, "set-fallback-eligible-projects")).toEqual([
          { type: "set-fallback-eligible-projects", projectIds: ["project-a"] },
        ]);
        const trims = messagesOfType(child, "trim-state");
        expect(trims).toHaveLength(1);
        expect(trims[0]).toEqual({
          type: "trim-state",
          targetLines: 1000,
          scope: "idle-only",
          requestId: expect.any(String),
        });
      }
      client.dispose();
    });

    it("sums trim-state counts across shards (#11674)", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.trimState(500, "idle-only");
      const defaultReq = messagesOfType(defaultShard().child, "trim-state")[0];
      const shardAReq = messagesOfType(shardA.child, "trim-state")[0];
      defaultShard().child.emit("message", {
        type: "trim-state-result",
        requestId: defaultReq.requestId,
        result: { trimmed: 1, skipped: 2 },
      });
      shardA.child.emit("message", {
        type: "trim-state-result",
        requestId: shardAReq.requestId,
        result: { trimmed: 3, skipped: 4 },
      });

      expect(await promise).toEqual({
        trimmed: 4,
        skipped: 6,
        shardsTotal: 2,
        shardsFailed: 0,
      });
      client.dispose();
    });

    it("keeps a responding shard's counts when a sibling never answers", async () => {
      // A silent shard must surface as shardsFailed, not fold into `skipped` —
      // an incomplete fan-out read as "nothing was eligible" is the same class
      // of unfalsifiable signal #11674 is about.
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.trimState(500, "idle-only");
      const defaultReq = messagesOfType(defaultShard().child, "trim-state")[0];
      defaultShard().child.emit("message", {
        type: "trim-state-result",
        requestId: defaultReq.requestId,
        result: { trimmed: 5, skipped: 1 },
      });

      // Just past the shard broker's 5s default request deadline — advancing
      // further would drive unrelated shard timers for no added coverage.
      await vi.advanceTimersByTimeAsync(6_000);

      expect(await promise).toEqual({
        trimmed: 5,
        skipped: 1,
        shardsTotal: 2,
        shardsFailed: 1,
      });
      client.dispose();
    });

    it("counts an unreachable shard against the total instead of dropping it", async () => {
      // A shard still booting cannot be sent to, but excluding it from the
      // denominator would report a complete fan-out that never happened.
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      // Deliberately never ready.

      const promise = client.trimState(500, "idle-only");
      const defaultReq = messagesOfType(defaultShard().child, "trim-state")[0];
      defaultShard().child.emit("message", {
        type: "trim-state-result",
        requestId: defaultReq.requestId,
        result: { trimmed: 2, skipped: 0 },
      });

      expect(messagesOfType(shardA.child, "trim-state")).toHaveLength(0);
      expect(await promise).toEqual({
        trimmed: 2,
        skipped: 0,
        shardsTotal: 2,
        shardsFailed: 1,
      });
      client.dispose();
    });
  });

  describe("quit-time capture barrier (#12433)", () => {
    it("asks every shard to deliver, and hears each capture before the reply", async () => {
      const { events } = await import("../events.js");
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      const seen: string[] = [];
      const off = events.on("agent-session:captured", (payload) => {
        seen.push(payload.terminalId);
      });

      const promise = client.finishAgentSessionCaptures(750).then((result) => {
        seen.push("finished");
        return result;
      });
      const defaultReq = messagesOfType(defaultShard().child, "finish-session-captures")[0];
      const shardAReq = messagesOfType(shardA.child, "finish-session-captures")[0];
      expect(defaultReq).toEqual({
        type: "finish-session-captures",
        requestId: expect.any(String),
        budgetMs: 750,
      });
      defaultShard().child.emit("message", {
        type: "session-captures-finished",
        requestId: defaultReq.requestId,
        result: { complete: true, pending: 0 },
      });
      // One shard answering is not the barrier: the other still owes captures.
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([]);

      // The host sends its last capture, then its acknowledgement, on one port.
      shardA.child.emit("message", {
        type: "agent-session-captured",
        terminalId: "t1",
        launchGeneration: 1,
        boundary: "exit",
        record: {
          sessionId: "synthetic",
          agentId: "codex",
          worktreeId: null,
          title: null,
          projectId: "project-a",
        },
      });
      shardA.child.emit("message", {
        type: "session-captures-finished",
        requestId: shardAReq.requestId,
        result: { complete: true, pending: 0 },
      });

      expect(await promise).toEqual({ complete: true, pending: 0 });
      expect(seen).toEqual(["t1", "finished"]);
      off();
      client.dispose();
    });

    it("reports incomplete for a shard it cannot ask, even when the rest finished", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      // Deliberately never ready.

      const promise = client.finishAgentSessionCaptures(750);
      const defaultReq = messagesOfType(defaultShard().child, "finish-session-captures")[0];
      defaultShard().child.emit("message", {
        type: "session-captures-finished",
        requestId: defaultReq.requestId,
        result: { complete: true, pending: 0 },
      });

      expect(messagesOfType(shardA.child, "finish-session-captures")).toHaveLength(0);
      expect(await promise).toEqual({ complete: false, pending: 0 });
      client.dispose();
    });

    it("carries a shard's own shortfall through", async () => {
      const client = createFabricClient();

      const promise = client.finishAgentSessionCaptures(750);
      const defaultReq = messagesOfType(defaultShard().child, "finish-session-captures")[0];
      defaultShard().child.emit("message", {
        type: "session-captures-finished",
        requestId: defaultReq.requestId,
        result: { complete: false, pending: 2 },
      });

      expect(await promise).toEqual({ complete: false, pending: 2 });
      client.dispose();
    });

    it("never rejects when a shard stops answering", async () => {
      const client = createFabricClient();

      const promise = client.finishAgentSessionCaptures(750);
      await vi.advanceTimersByTimeAsync(1_250);

      expect(await promise).toEqual({ complete: false, pending: 0 });
      client.dispose();
    });
  });

  describe("failure containment hardening", () => {
    it("migrates to the default shard when a project shard's fork fails, without a global host-crash", async () => {
      const client = createFabricClient();
      const hostCrash = vi.fn();
      client.on("host-crash", hostCrash);

      failNextFork = true;
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      // Fork threw synchronously; the containment defers one tick so the
      // in-flight spawn registration lands before migration replays it.
      await vi.advanceTimersByTimeAsync(0);

      expect(hostCrash).not.toHaveBeenCalled();
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1"]);

      // The project is pinned to the default shard — no refork attempts.
      const forkCount = forks.length;
      client.spawn("t2", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      expect(forks.length).toBe(forkCount);
      expect(messagesOfType(defaultShard().child, "spawn").map((m) => m.id)).toEqual(["t1", "t2"]);
      client.dispose();
    });

    it("still emits host-crash when the default shard's fork fails", () => {
      const hostCrash = vi.fn();
      failNextFork = true;
      const client = new PtyClientClass({ fabric: true });
      client.on("host-crash", hostCrash);
      // Constructor fork already failed; a manual re-fork failure emits too.
      failNextFork = true;
      client.manualRestart();
      expect(hostCrash).toHaveBeenCalledWith(-1);
      client.dispose();
    });

    it("does not broadcast host-crash-details for a project shard crash, only for the default shard", async () => {
      const client = createFabricClient();
      const crashDetails = vi.fn();
      client.on("host-crash-details", crashDetails);
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      shardA.child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(crashDetails).not.toHaveBeenCalled();

      defaultShard().child.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(crashDetails).toHaveBeenCalledTimes(1);
      client.dispose();
    });

    it("marks a merged memory rollup unavailable when a shard fails to report", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.getMemoryRollup();
      const shardAReq = messagesOfType(shardA.child, "get-memory-rollup")[0];
      shardA.child.emit("message", {
        type: "memory-rollup",
        requestId: shardAReq.requestId,
        rollup: {
          byProject: [
            {
              projectId: "project-a",
              terminalCount: 1,
              processCount: 1,
              memoryKb: 500,
              topProcesses: [],
            },
          ],
          totalMemoryKb: 500,
          totalProcessCount: 1,
          terminalCount: 1,
          available: true,
          sampledAt: 5,
        },
      });
      // The default shard never answers — its broker request times out.
      await vi.advanceTimersByTimeAsync(5_001);

      const rollup = await promise;
      expect(rollup.totalMemoryKb).toBe(500);
      expect(rollup.available).toBe(false);
      client.dispose();
    });

    it("routes graceful-kill-by-project to the owning shard", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });

      const promise = client.gracefulKillByProject("project-a");
      const request = messagesOfType(shardA.child, "graceful-kill-by-project")[0];
      expect(request).toBeDefined();
      expect(messagesOfType(defaultShard().child, "graceful-kill-by-project")).toHaveLength(0);

      shardA.child.emit("message", {
        type: "graceful-kill-by-project-result",
        requestId: request.requestId,
        results: [{ id: "t1", agentSessionId: "sess-1" }],
      });
      await expect(promise).resolves.toEqual([{ id: "t1", agentSessionId: "sess-1" }]);
      client.dispose();
    });

    it("dispose during a pending retirement timer neither throws nor revives the shard", async () => {
      const client = createFabricClient();
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      shardA.child.emit("message", { type: "exit", id: "t1", exitCode: 0 });

      client.dispose();
      await vi.advanceTimersByTimeAsync(fabricConfig.PTY_SHARD_IDLE_LINGER_MS * 2);
      // Dispose already sent the shard its dispose message; the retirement
      // timer must not fire a second teardown after dispose cleared it.
      expect(messagesOfType(shardA.child, "dispose")).toHaveLength(1);
    });

    it("project switch ping-pong reuses the existing shards", () => {
      const client = createFabricClient();
      client.setActiveProject(1, "project-a", "/a");
      client.setActiveProject(1, "project-b", "/b");
      const forkCount = forks.length;
      client.setActiveProject(1, "project-a", "/a");
      client.setActiveProject(1, "project-b", "/b");
      expect(forks.length).toBe(forkCount);
      client.dispose();
    });

    it("supports deferStart with the fabric: shards fork on start() and replay owned spawns", () => {
      const client = new PtyClientClass({ fabric: true, deferStart: true });
      client.spawn("t1", { cwd: "/a", cols: 80, rows: 24, projectId: "project-a" });
      expect(forks).toHaveLength(0);

      client.start();
      expect(forks).toHaveLength(2);
      const shardA = projectShard("project-a");
      shardA.child.emit("message", { type: "ready" });
      expect(messagesOfType(shardA.child, "spawn").map((m) => m.id)).toEqual(["t1"]);
      expect(messagesOfType(defaultShard().child, "spawn")).toHaveLength(0);
      client.dispose();
    });

    it("disconnectMessagePort drops a pending port before it was ever delivered", () => {
      const client = new PtyClientClass({ fabric: true, deferStart: true });
      const port = createMockPort();
      client.connectMessagePort(7, port as never);
      client.disconnectMessagePort(7);

      client.start();
      defaultShard().child.emit("message", { type: "ready" });
      expect(messagesOfType(defaultShard().child, "connect-port")).toHaveLength(0);
      client.dispose();
    });
  });
});
